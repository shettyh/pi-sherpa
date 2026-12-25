import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { formatUsageText, parseSherpaCommand } from "../src/cli.ts";
import {
  SherpaController,
  type ControllerSnapshot,
  type CreateAndStartInput,
  type OpenRunOptions,
  type SherpaControllerDeps,
} from "../src/controller.ts";
import type { EvalGateOptions } from "../src/eval-gate.ts";
import {
  getSessionModelLabel,
  handleModelsCommand,
  type HandleModelsCommandResult,
  type ModelsCommandOptions,
} from "../src/extension/models-ui.ts";
import type {
  LocalOsNotificationInput,
  LocalOsNotificationOptions,
  LocalOsNotificationResult,
} from "../src/extension/notify.ts";
import {
  SHERPA_WAKEUP_MESSAGE_TYPE,
  SherpaWakeupCoordinator,
  emitSherpaMilestone,
  registerSherpaScrollbackRenderers,
} from "../src/extension/scrollback.ts";
import {
  formatSherpaStatusReport,
  registerSherpaOrchestratorHooksAndTools,
  type CachedScoutBrief,
} from "../src/extension/tools.ts";
import { SherpaWidgetController } from "../src/extension/widget.ts";
import {
  PiSubagentsRunner,
  registerSherpaRuntimeRoles,
  type RuntimeRolesRegistrationResult,
} from "../src/runner/pi-subagents.ts";
import type { PiLike, SherpaRunner } from "../src/runner/types.ts";
import { isRunStatusTerminal, listRuns } from "../src/store.ts";
import {
  loadSherpaUserConfig,
  toSherpaRoleModelSpecs,
  type SherpaRoleModelSpecs,
} from "../src/user-config.ts";
import { resolveRepoRoot as defaultResolveRepoRootAsync } from "../src/worktree.ts";

// ---------------------------------------------------------------------------
// Constants & Public Extension Dependency Injection Types
// ---------------------------------------------------------------------------

export const SUBAGENT_RPC_READY_EVENT = "subagents:rpc:v1:ready";

const DEFAULT_SESSION_START_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

const SHERPA_SUBCOMMAND_COMPLETIONS = [
  {
    name: "models",
    description: "Configure pi-sherpa role models (~/.pi/agent/sherpa.json)",
  },
  {
    name: "stop",
    description: "Deterministic 0-LLM kill switch (abort run & clean worktrees)",
  },
] as const;

export interface PiSherpaExtensionDeps {
  resolveRepoRoot(cwd: string): Promise<string | null> | string | null;
  registerRoles(pi: PiLike): RuntimeRolesRegistrationResult;
  createRunner(pi: PiLike): SherpaRunner;
  createAndStart(
    input: CreateAndStartInput,
    deps: SherpaControllerDeps,
  ): Promise<SherpaController>;
  openActive(
    repoRoot: string,
    deps: SherpaControllerDeps,
    options?: OpenRunOptions,
  ): Promise<SherpaController | undefined>;
  openRun(
    repoRoot: string,
    runId: string,
    deps: SherpaControllerDeps,
    options?: OpenRunOptions,
  ): Promise<SherpaController>;
  handleModelsCommand(
    ctx: ExtensionContext,
    opts?: ModelsCommandOptions,
  ): Promise<HandleModelsCommandResult>;
  readonly evalGateOptions?: EvalGateOptions;
  readonly heldoutBaseDir?: string;
  readonly enableSimplifyAndProve?: boolean;
  readonly budgetExhaustedPolicy?: "pause" | "finalize";
  readonly scheduleSeed?: number | string;
  readonly enableOsNotify?: boolean;
  readonly osNotify?: (
    input: LocalOsNotificationInput,
    opts?: LocalOsNotificationOptions,
  ) => LocalOsNotificationResult | void;
  readonly osNotifyOptions?: Omit<LocalOsNotificationOptions, "hasUI">;
  readonly sessionStartRetryDelaysMs?: readonly number[];
}

export interface PiSherpaExtensionOptions extends Partial<PiSherpaExtensionDeps> {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly deps?: Partial<PiSherpaExtensionDeps>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTransientSessionStartError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (
      code === "no_active_session" ||
      code === "rpc_unavailable" ||
      code === "not_ready"
    ) {
      return true;
    }
  }
  const msg = formatError(err).toLowerCase();
  return (
    msg.includes("no active extension context") ||
    msg.includes("no_active_session") ||
    msg.includes("subagent rpc") ||
    msg.includes("pi-subagents did not handle") ||
    (msg.includes("pi-subagents") && msg.includes("not ready"))
  );
}

async function resolveRepoRootSafe(cwd: string): Promise<string | null> {
  try {
    return await defaultResolveRepoRootAsync(cwd);
  } catch {
    return null;
  }
}

function createDefaultDeps(): PiSherpaExtensionDeps {
  return {
    resolveRepoRoot: resolveRepoRootSafe,
    registerRoles: (pi) => registerSherpaRuntimeRoles(pi),
    createRunner: (pi) => new PiSubagentsRunner(pi),
    createAndStart: (input, deps) => SherpaController.createAndStart(input, deps),
    openActive: (repoRoot, deps, options) =>
      SherpaController.openActive(repoRoot, deps, options),
    openRun: (repoRoot, runId, deps, options) =>
      SherpaController.openRun(repoRoot, runId, deps, options),
    handleModelsCommand: (ctx, opts) => handleModelsCommand(ctx, opts),
    enableOsNotify: true,
  };
}

function buildGoalScoutPrompt(goal: string): string {
  return [
    `Use pi-sherpa to scout and calibrate an optimization run for this goal: ${goal}`,
    "",
    "- Call `sherpa_scout` first to inspect the repo, check ambiguity, run Phase 0 baseline calibration, and enforce the Measurability Gate.",
    "- If the goal is ambiguous, present the compact numbered target pick-list and wait for the user's selection.",
    "- If baseline calibration fails the Measurability Gate, present the diagnostic blockers clearly and do NOT start a run.",
    "- If calibrated and measurable, present the 15-second Brief cleanly and wait for user confirmation before calling `sherpa_start`.",
  ].join("\n");
}

function buildActiveRunSteerPrompt(
  instruction: string,
  snapshot: ControllerSnapshot,
): string {
  const statusLabel =
    snapshot.status === "paused" && snapshot.pauseReason
      ? `paused (${snapshot.pauseReason})`
      : snapshot.status;
  return [
    `Apply this user instruction to the active pi-sherpa run (${snapshot.runId}, status: ${statusLabel}, goal: "${snapshot.goal}"):`,
    "",
    instruction,
    "",
    "Use `sherpa_control` (e.g. `steer`, `resume`, `pause`, `apply`, `undo`, or `stop`) or `sherpa_inspect` rather than starting a brand-new run.",
  ].join("\n");
}

function inferTurnOriginFromSessionBranch(
  ctx: ExtensionContext,
): "user" | "autonomous" | undefined {
  try {
    const branch = (
      ctx.sessionManager as unknown as {
        getBranch?: () => ReadonlyArray<{
          type?: string;
          customType?: string;
          message?: { role?: string };
        }>;
      }
    )?.getBranch?.();
    if (!Array.isArray(branch)) return undefined;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (!entry) continue;
      if (
        entry.type === "custom_message" &&
        entry.customType === SHERPA_WAKEUP_MESSAGE_TYPE
      ) {
        return "autonomous";
      }
      if (entry.type === "message" && entry.message?.role === "user") {
        return "user";
      }
    }
  } catch {
    // Ignore sessionManager inspection errors in lightweight test mocks.
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Extension Factory
// ---------------------------------------------------------------------------

export function createPiSherpaExtension(options: PiSherpaExtensionOptions = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir;
  const {
    env: _envOpt,
    homeDir: _homeOpt,
    deps: nestedDeps,
    ...flatDeps
  } = options;
  const hasCustomRegisterRoles = Boolean(
    flatDeps.registerRoles || nestedDeps?.registerRoles,
  );
  const hasCustomCreateRunner = Boolean(
    flatDeps.createRunner || nestedDeps?.createRunner,
  );
  const deps: PiSherpaExtensionDeps = {
    ...createDefaultDeps(),
    ...flatDeps,
    ...nestedDeps,
  };

  return function piSherpaExtension(pi: ExtensionAPI): void {
    // Never register orchestrator commands/tools/hooks inside spawned subagents.
    if (env.PI_SUBAGENT_CHILD === "1") {
      return;
    }

    const piLike = pi as unknown as PiLike;
    const hasEventBus = Boolean(
      piLike.events &&
        typeof piLike.events.on === "function" &&
        typeof piLike.events.emit === "function",
    );

    // 1. Register zero-token milestone & completion wakeup scrollback renderers.
    registerSherpaScrollbackRenderers(pi);

    // 2. Mutable session-scoped state.
    let rolesReg: RuntimeRolesRegistrationResult | null = null;
    let runner: SherpaRunner | null = null;
    let controller: SherpaController | null = null;
    let warmSnapshot: ControllerSnapshot | null = null;
    let lastBrief: CachedScoutBrief | null = null;
    let activeCtx: ExtensionContext | null = null;
    let activeTurnOrigin: "user" | "autonomous" | undefined;
    let unsubscribeRpcReady: (() => void) | null = null;
    let sessionGeneration = 0;
    let pendingStartupReconcile: {
      readonly ctx: ExtensionContext;
      readonly repoRoot: string | null;
      readonly attempt: number;
      timer: ReturnType<typeof setTimeout> | null;
      inFlight: boolean;
      readonly sessionGen: number;
    } | null = null;

    const wakeupCoordinator = new SherpaWakeupCoordinator(pi, {
      enableOsNotify: deps.enableOsNotify ?? true,
      ...(deps.osNotify ? { osNotify: deps.osNotify } : {}),
      ...(deps.osNotifyOptions ? { osNotifyOptions: deps.osNotifyOptions } : {}),
    });

    const widgetController = new SherpaWidgetController({
      onSteer: async (message: string) => {
        if (!controller) {
          return { ok: false, detail: "No active run" };
        }
        const snap = controller.getSnapshot();
        if (isRunStatusTerminal(snap.status)) {
          return { ok: false, detail: `Run already ${snap.status}` };
        }
        try {
          const note = controller.steer(message);
          const nextSnap = controller.getSnapshot();
          warmSnapshot = nextSnap;
          widgetController.update(nextSnap, activeCtx);
          return { ok: true, detail: `note #${note.id} queued` };
        } catch (err) {
          return { ok: false, detail: formatError(err) };
        }
      },
    });

    // Register ONLY `Alt+S` shortcut (never `Alt+Down`, see RFC-001 §3.3).
    widgetController.registerShortcuts(pi);

    function resolveModelsForCtx(
      ctx: ExtensionContext | null | undefined,
    ): SherpaRoleModelSpecs {
      const sessionModel = ctx ? getSessionModelLabel(ctx) : undefined;
      try {
        const userConfig = loadSherpaUserConfig(env, homeDir);
        return toSherpaRoleModelSpecs(userConfig, sessionModel);
      } catch {
        return toSherpaRoleModelSpecs({}, sessionModel);
      }
    }

    function clearPendingStartupReconcile(): void {
      if (pendingStartupReconcile?.timer) {
        clearTimeout(pendingStartupReconcile.timer);
        pendingStartupReconcile.timer = null;
      }
      pendingStartupReconcile = null;
    }

    function tryRegisterRoles(): RuntimeRolesRegistrationResult | null {
      if (rolesReg?.ok) return rolesReg;
      if (rolesReg) {
        try {
          rolesReg.dispose();
        } catch {
          // Ignore prior failed registration cleanup.
        }
        rolesReg = null;
      }
      if (!hasEventBus && !hasCustomRegisterRoles) {
        return null;
      }
      try {
        rolesReg = deps.registerRoles(piLike);
      } catch (err) {
        rolesReg = {
          ok: false,
          dispose() {},
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
      return rolesReg;
    }

    function ensureRpcReadySubscription(): void {
      if (unsubscribeRpcReady || !hasEventBus) return;
      unsubscribeRpcReady = piLike.events.on(SUBAGENT_RPC_READY_EVENT, () => {
        tryRegisterRoles();
        triggerPendingStartupReconcile();
      });
    }

    // Subscribe immediately so pi-sherpa retries role registration if loaded before pi-subagents.
    ensureRpcReadySubscription();

    function ensureSessionServices(ctx: ExtensionContext): void {
      activeCtx = ctx;
      ensureRpcReadySubscription();
      tryRegisterRoles();
      if (!runner) {
        if (hasEventBus || hasCustomCreateRunner) {
          runner = deps.createRunner(piLike);
        }
      }
    }

    function makeControllerDeps(
      ctx: ExtensionContext,
    ): SherpaControllerDeps {
      if (!runner) {
        throw new Error(
          rolesReg?.error?.message ??
            "pi-sherpa subagent runner is unavailable",
        );
      }
      const boundGen = sessionGeneration;
      const models = resolveModelsForCtx(ctx).controllerModels;
      return {
        runner,
        models,
        ...(deps.evalGateOptions
          ? { evalGateOptions: deps.evalGateOptions }
          : {}),
        ...(deps.heldoutBaseDir ? { heldoutBaseDir: deps.heldoutBaseDir } : {}),
        ...(deps.enableSimplifyAndProve !== undefined
          ? { enableSimplifyAndProve: deps.enableSimplifyAndProve }
          : {}),
        ...(deps.budgetExhaustedPolicy !== undefined
          ? { budgetExhaustedPolicy: deps.budgetExhaustedPolicy }
          : {}),
        ...(deps.scheduleSeed !== undefined
          ? { scheduleSeed: deps.scheduleSeed }
          : {}),
        onUpdate: (snapshot) => {
          if (boundGen !== sessionGeneration) return;
          warmSnapshot = snapshot;
          if (snapshot.status === "stopped") {
            widgetController.dismiss(activeCtx);
          } else {
            widgetController.update(snapshot, activeCtx);
          }
        },
        onMilestone: (event) => {
          if (boundGen !== sessionGeneration) return;
          emitSherpaMilestone(pi, event);
        },
        onWakeup: (event) => {
          if (boundGen !== sessionGeneration) return;
          wakeupCoordinator.deliverWakeup(event, activeCtx);
        },
      };
    }

    function hydrateWidgetFromController(
      ctrl: SherpaController,
      ctx: ExtensionContext | null,
    ): ControllerSnapshot {
      const snap = ctrl.getSnapshot();
      warmSnapshot = snap;
      if (snap.status === "stopped") {
        widgetController.dismiss(ctx);
        return snap;
      }
      const attempts = ctrl.store.isClosed()
        ? snap.recentAttempts
        : ctrl.store.listAttempts();
      const checkpoints = ctrl.store.isClosed()
        ? snap.topCheckpoints
        : ctrl.store.listCheckpoints();
      widgetController.hydrateFromSnapshot(snap, attempts, checkpoints, ctx);
      return snap;
    }

    function clearControllerAndWarmState(ctx: ExtensionContext | null): void {
      const prev = controller;
      controller = null;
      warmSnapshot = null;
      if (prev) {
        try {
          prev.close();
        } catch {
          // Ignore close errors.
        }
      }
      widgetController.dismiss(ctx ?? activeCtx);
    }

    async function teardownSession(ctx?: ExtensionContext | null): Promise<void> {
      sessionGeneration += 1;
      clearPendingStartupReconcile();
      const uiCtx = ctx ?? activeCtx;

      // IMPORTANT: on `/reload` / `session_shutdown`, NEVER call `controller.stop()`
      // (which would abort the persisted run and remove worktrees). Dispose runner
      // and close SQLite cleanly so the next `session_start` recovers from SQLite!
      if (runner) {
        try {
          runner.dispose?.();
        } catch {
          // Ignore runner dispose errors.
        }
        runner = null;
      }
      if (controller) {
        try {
          controller.close();
        } catch {
          // Ignore store close errors.
        }
        controller = null;
      }
      if (rolesReg) {
        try {
          rolesReg.dispose();
        } catch {
          // Ignore role dispose errors.
        }
        rolesReg = null;
      }

      widgetController.dispose(uiCtx);
      wakeupCoordinator.reset();
      warmSnapshot = null;
      lastBrief = null;
      activeTurnOrigin = undefined;
      activeCtx = null;
    }

    async function ensureController(
      ctx: ExtensionContext,
      opts?: {
        readonly allowTerminal?: boolean;
        readonly autoResume?: boolean;
        readonly silent?: boolean;
      },
    ): Promise<SherpaController | null> {
      activeCtx = ctx;
      if (controller && !controller.store.isClosed()) {
        const snap = controller.getSnapshot();
        if (!opts?.allowTerminal && isRunStatusTerminal(snap.status)) {
          return null;
        }
        return controller;
      }

      const boundGen = sessionGeneration;
      ensureSessionServices(ctx);
      const repoRoot = await deps.resolveRepoRoot(ctx.cwd);
      if (boundGen !== sessionGeneration) {
        return null;
      }
      if (!repoRoot || !runner) {
        if (!opts?.silent && ctx.ui?.notify) {
          ctx.ui.notify(
            "No active pi-sherpa run (not inside a Git repository).",
            "warning",
          );
        }
        return null;
      }

      const controllerDeps = makeControllerDeps(ctx);
      const openOpts: OpenRunOptions = {
        autoResume: opts?.autoResume ?? false,
      };
      let opened = await deps.openActive(repoRoot, controllerDeps, openOpts);
      if (boundGen !== sessionGeneration) {
        opened?.close();
        return null;
      }
      if (!opened && opts?.allowTerminal) {
        const runs = listRuns(repoRoot);
        if (runs.length > 0) {
          opened = await deps.openRun(
            repoRoot,
            runs[0]!.id,
            controllerDeps,
            openOpts,
          );
          if (boundGen !== sessionGeneration) {
            opened?.close();
            return null;
          }
        }
      }
      if (!opened) {
        if (!opts?.silent && ctx.ui?.notify) {
          ctx.ui.notify("pi-sherpa: no active optimization run.", "info");
        }
        return null;
      }

      clearPendingStartupReconcile();
      controller = opened;
      const snap = hydrateWidgetFromController(opened, ctx);
      if (isRunStatusTerminal(snap.status)) {
        wakeupCoordinator.markTerminalHandled(snap.runId);
      }
      return opened;
    }

    function scheduleStartupRetry(
      ctx: ExtensionContext,
      repoRoot: string | null,
      attempt: number,
      sessionGen: number,
    ): boolean {
      const retryDelays =
        deps.sessionStartRetryDelaysMs ?? DEFAULT_SESSION_START_RETRY_DELAYS_MS;
      if (attempt >= retryDelays.length) {
        return false;
      }
      const delayMs = retryDelays[attempt]!;
      clearPendingStartupReconcile();
      const timer = setTimeout(() => {
        triggerPendingStartupReconcile();
      }, delayMs);
      timer.unref?.();
      pendingStartupReconcile = {
        ctx,
        repoRoot,
        attempt: attempt + 1,
        timer,
        inFlight: false,
        sessionGen,
      };
      return true;
    }

    function triggerPendingStartupReconcile(): void {
      const pending = pendingStartupReconcile;
      if (!pending || pending.inFlight) return;
      if (
        pending.sessionGen !== sessionGeneration ||
        activeCtx !== pending.ctx
      ) {
        clearPendingStartupReconcile();
        return;
      }
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      pending.inFlight = true;
      void reconcileSessionOnStart(
        pending.ctx,
        pending.repoRoot,
        pending.attempt,
        pending.sessionGen,
      );
    }

    async function reconcileSessionOnStart(
      ctx: ExtensionContext,
      initialRepoRoot: string | null,
      attempt: number,
      sessionGen: number,
    ): Promise<void> {
      const isStale = () =>
        sessionGen !== sessionGeneration || activeCtx !== ctx;

      if (isStale()) {
        clearPendingStartupReconcile();
        return;
      }

      ensureSessionServices(ctx);

      // If role registration failed due to a transient `no_active_session` /
      // `pi-subagents` load-order race, back off and retry cleanly.
      if (rolesReg && !rolesReg.ok) {
        if (
          isTransientSessionStartError(rolesReg.error) &&
          scheduleStartupRetry(ctx, initialRepoRoot, attempt, sessionGen)
        ) {
          return;
        }
      }

      if (controller && !controller.store.isClosed()) {
        clearPendingStartupReconcile();
        return;
      }

      const repoRoot =
        initialRepoRoot ?? (await deps.resolveRepoRoot(ctx.cwd));
      if (isStale() || !repoRoot || !runner) {
        clearPendingStartupReconcile();
        return;
      }

      const rolesAvailable = !rolesReg || rolesReg.ok;

      try {
        const opened = await deps.openActive(repoRoot, makeControllerDeps(ctx), {
          autoResume: rolesAvailable,
        });
        if (isStale()) {
          opened?.close();
          clearPendingStartupReconcile();
          return;
        }
        clearPendingStartupReconcile();
        if (opened) {
          controller = opened;
          const snap = hydrateWidgetFromController(opened, ctx);
          if (isRunStatusTerminal(snap.status)) {
            wakeupCoordinator.markTerminalHandled(snap.runId);
          } else if (snap.status === "paused") {
            ctx.ui?.notify?.(
              `Recovered pi-sherpa run ${snap.runId} (paused). Ask Pi to resume or run /sherpa stop.`,
              "info",
            );
          }
        }
      } catch (err) {
        if (isStale()) {
          clearPendingStartupReconcile();
          return;
        }
        if (
          isTransientSessionStartError(err) &&
          scheduleStartupRetry(ctx, repoRoot, attempt, sessionGen)
        ) {
          return;
        }
        clearPendingStartupReconcile();
        ctx.ui?.notify?.(
          `pi-sherpa failed to recover active run: ${formatError(err)}`,
          "error",
        );
      }
    }

    async function startNewRun(
      ctx: ExtensionContext,
      input: CreateAndStartInput,
    ): Promise<SherpaController> {
      activeCtx = ctx;
      ensureSessionServices(ctx);
      if (!runner) {
        throw new Error(
          rolesReg?.error?.message ??
            "pi-subagents runtime roles unavailable",
        );
      }
      if (rolesReg && !rolesReg.ok) {
        throw new Error(
          rolesReg.error?.message ??
            "pi-subagents runtime roles unavailable",
        );
      }

      if (controller && !controller.store.isClosed()) {
        const prevSnap = controller.getSnapshot();
        if (!isRunStatusTerminal(prevSnap.status)) {
          throw new Error(
            `Active pi-sherpa run "${prevSnap.runId}" (${prevSnap.status}) already exists in this repository.`,
          );
        }
        clearControllerAndWarmState(ctx);
      } else if (warmSnapshot) {
        warmSnapshot = null;
        widgetController.dismiss(ctx);
      }

      const boundGen = sessionGeneration;
      const started = await deps.createAndStart(input, makeControllerDeps(ctx));
      if (boundGen !== sessionGeneration) {
        started.close();
        throw new Error("Session shut down while starting pi-sherpa run");
      }
      clearPendingStartupReconcile();
      controller = started;
      hydrateWidgetFromController(started, ctx);
      return started;
    }

    // 3. Register the 4 orchestrator tools + `before_agent_start` / `message_start` / `agent_end` hooks.
    registerSherpaOrchestratorHooksAndTools(pi, {
      env,
      resolveRepoRoot: (cwd) => deps.resolveRepoRoot(cwd),
      ensureRunner: (ctx) => {
        ensureSessionServices(ctx);
        if (!runner) {
          return {
            runner: null,
            rolesError:
              rolesReg?.error?.message ??
              "pi-subagents runtime roles unavailable",
          };
        }
        if (rolesReg && !rolesReg.ok) {
          return {
            runner: null,
            rolesError:
              rolesReg.error?.message ??
              "pi-subagents runtime roles unavailable",
          };
        }
        return { runner };
      },
      resolveModels: (ctx) => resolveModelsForCtx(ctx),
      getEvalGateOptions: () => deps.evalGateOptions,
      getHeldoutBaseDir: () => deps.heldoutBaseDir,
      getActiveOrWarmSnapshot: () => {
        if (controller && !controller.store.isClosed()) {
          try {
            warmSnapshot = controller.getSnapshot();
            return warmSnapshot;
          } catch {
            return warmSnapshot;
          }
        }
        return warmSnapshot;
      },
      getController: (ctx, opts) =>
        ensureController(ctx, { ...opts, silent: true }),
      startRun: startNewRun,
      suppressWakeupForRunId: (runId) =>
        wakeupCoordinator.suppressWakeupForRunId(runId),
      clearPauseDedupe: (runId) => wakeupCoordinator.clearPauseDedupe(runId),
      getLastBrief: () => lastBrief,
      setLastBrief: (brief) => {
        lastBrief = brief;
      },
      recordTurnOrigin: (origin) => {
        activeTurnOrigin = origin;
      },
      resetTurnOrigin: () => {
        activeTurnOrigin = undefined;
      },
      isAutonomousTurn: (ctx) => {
        if (!ctx.hasUI) return true;
        if (activeTurnOrigin !== undefined) {
          return activeTurnOrigin === "autonomous";
        }
        return inferTurnOriginFromSessionBranch(ctx) === "autonomous";
      },
      clearIfIdle: (ctx, promptText) => {
        const dismissed = widgetController.clearIfIdle(ctx, promptText);
        if (dismissed) {
          if (controller && !controller.store.isClosed()) {
            try {
              const st = controller.getSnapshot().status;
              if (isRunStatusTerminal(st)) {
                controller.close();
                controller = null;
              }
            } catch {
              controller = null;
            }
          }
          warmSnapshot = null;
        }
        return dismissed;
      },
      refreshWidget: (ctx, snapshot) => {
        warmSnapshot = snapshot;
        if (!snapshot || snapshot.status === "stopped") {
          widgetController.dismiss(ctx);
        } else {
          widgetController.update(snapshot, ctx);
        }
      },
      clearController: (ctx) => {
        clearControllerAndWarmState(ctx);
      },
      emitCalibrationMilestone: (goal, message, extra) => {
        emitSherpaMilestone(pi, {
          kind: "calibration_ready",
          runId: "phase0",
          message: `${goal}: ${message}`,
          ...(extra?.metricValue !== undefined
            ? { metricValue: extra.metricValue }
            : {}),
          ...(extra?.spentUsd !== undefined ? { spentUsd: extra.spentUsd } : {}),
          ...(extra?.details ? { details: extra.details } : {}),
        });
      },
    });

    // 4. Session lifecycle hooks (`/reload` recovery + clean teardown).
    if (typeof pi.on === "function") {
      pi.on("session_start", async (_event, ctx: ExtensionContext) => {
        if (activeCtx !== null) {
          await teardownSession(activeCtx);
        }
        sessionGeneration += 1;
        const currentGen = sessionGeneration;
        activeCtx = ctx;
        widgetController.attachTerminalInput(ctx);
        await reconcileSessionOnStart(ctx, null, 0, currentGen);
      });

      pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
        if (unsubscribeRpcReady) {
          try {
            unsubscribeRpcReady();
          } catch {
            // Ignore unsubscribe errors.
          }
          unsubscribeRpcReady = null;
        }
        await teardownSession(ctx);
      });
    }

    // 5. `/sherpa` slash command (3 commands, 0 flags — RFC-001 §3.1).
    pi.registerCommand("sherpa", {
      description:
        "Autonomous hill-climbing & software optimization (/sherpa <goal>, /sherpa models, /sherpa stop)",
      getArgumentCompletions(argumentPrefix: string) {
        if (/\s/.test(argumentPrefix.trimStart())) {
          return null;
        }
        const prefix = argumentPrefix.trim().toLowerCase();
        return SHERPA_SUBCOMMAND_COMPLETIONS.filter((spec) =>
          spec.name.startsWith(prefix),
        ).map((spec) => ({
          value: spec.name,
          label: spec.name,
          description: spec.description,
        }));
      },
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        activeCtx = ctx;
        const parsed = parseSherpaCommand(args);

        switch (parsed.kind) {
          case "status": {
            try {
              const activeCtrl = await ensureController(ctx, {
                allowTerminal: false,
                autoResume: false,
                silent: true,
              });
              if (activeCtrl) {
                const snap = hydrateWidgetFromController(activeCtrl, ctx);
                ctx.ui.notify(formatSherpaStatusReport(snap), "info");
              } else {
                ctx.ui.notify(formatUsageText(), "info");
              }
            } catch (err) {
              ctx.ui.notify(`pi-sherpa error: ${formatError(err)}`, "error");
            }
            return;
          }

          case "models": {
            try {
              await deps.handleModelsCommand(ctx, {
                env,
                ...(homeDir !== undefined ? { homeDir } : {}),
              });
            } catch (err) {
              ctx.ui.notify(
                `pi-sherpa models error: ${formatError(err)}`,
                "error",
              );
            }
            return;
          }

          case "stop": {
            // DETERMINISTIC 0-LLM KILL SWITCH (RFC-001 §3.1):
            // Never calls pi.sendUserMessage / pi.sendMessage.
            try {
              const activeCtrl = await ensureController(ctx, {
                allowTerminal: false,
                autoResume: false,
                silent: true,
              });
              if (!activeCtrl) {
                if (warmSnapshot || widgetController.isMounted()) {
                  clearControllerAndWarmState(ctx);
                  ctx.ui.notify("Cleared recent pi-sherpa run state.", "info");
                } else {
                  ctx.ui.notify("pi-sherpa: no active optimization run.", "info");
                }
                return;
              }
              const stoppedSnap = await activeCtrl.stop();
              clearControllerAndWarmState(ctx);
              ctx.ui.notify(
                `Stopped pi-sherpa run ${stoppedSnap.runId}; temporary worktrees cleaned and best checkpoint ${stoppedSnap.incumbentSha.slice(0, 8)} preserved.`,
                "warning",
              );
            } catch (err) {
              ctx.ui.notify(`pi-sherpa stop error: ${formatError(err)}`, "error");
            }
            return;
          }

          case "goal": {
            try {
              const activeCtrl = await ensureController(ctx, {
                allowTerminal: false,
                autoResume: false,
                silent: true,
              });

              if (activeCtrl) {
                const snap = activeCtrl.getSnapshot();
                // For actively running optimization loops, steer directly into SQLite (0 LLM tokens!).
                if (
                  snap.status === "running" ||
                  snap.status === "verifying_final"
                ) {
                  const note = activeCtrl.steer(parsed.goal);
                  const updatedSnap = activeCtrl.getSnapshot();
                  warmSnapshot = updatedSnap;
                  widgetController.update(updatedSnap, ctx);
                  ctx.ui.notify(
                    `Queued steering note #${note.id} for run ${updatedSnap.runId}: "${parsed.goal}"`,
                    "info",
                  );
                  return;
                }

                // For paused runs, forward into chat with active context (so e.g. "add $5 and resume"
                // works seamlessly), falling back to direct steering if sendUserMessage is unavailable.
                if (ctx.hasUI && typeof pi.sendUserMessage === "function") {
                  pi.sendUserMessage(
                    buildActiveRunSteerPrompt(parsed.goal, snap),
                    { deliverAs: "steer" },
                  );
                } else {
                  const note = activeCtrl.steer(parsed.goal);
                  const updatedSnap = activeCtrl.getSnapshot();
                  warmSnapshot = updatedSnap;
                  widgetController.update(updatedSnap, ctx);
                  ctx.ui.notify(
                    `Queued steering note #${note.id} for paused run ${updatedSnap.runId}.`,
                    "info",
                  );
                }
                return;
              }

              if (!ctx.hasUI) {
                ctx.ui.notify(
                  "In headless mode, pass your optimization goal directly as the `pi -p` prompt instead of `/sherpa <goal>`.",
                  "error",
                );
                return;
              }

              if (typeof pi.sendUserMessage === "function") {
                pi.sendUserMessage(buildGoalScoutPrompt(parsed.goal), {
                  deliverAs: "followUp",
                });
              } else {
                ctx.ui.notify(
                  "pi.sendUserMessage is unavailable in this Pi runtime; send your optimization goal directly in chat.",
                  "error",
                );
              }
            } catch (err) {
              ctx.ui.notify(`pi-sherpa error: ${formatError(err)}`, "error");
            }
            return;
          }
        }
      },
    });
  };
}

export default createPiSherpaExtension();
