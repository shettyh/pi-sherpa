import fs from "node:fs/promises";
import path from "node:path";
import {
  parseModelAndThinking,
  resolveEffectiveToolBudget,
} from "./pi-subagents.ts";
import {
  ADVISOR_OUTPUT_SCHEMA,
  CLIMBER_OUTPUT_SCHEMA,
  SCOUT_OUTPUT_SCHEMA,
  VERIFIER_OUTPUT_SCHEMA,
  validateAdvisorOutput,
  validateClimberOutput,
  validateJsonAgainstSchema,
  validateScoutOutput,
  validateVerifierOutput,
  type SherpaRole,
  type SherpaRunner,
  type SubagentInvocation,
  type SubagentResult,
  type SubagentUpdate,
  type SubagentUsage,
  type ThinkingLevel,
  type ToolBudget,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Deterministic Fake Runner Types
// ---------------------------------------------------------------------------

export interface FakeUpdateTick {
  readonly currentTool?: string;
  readonly currentToolArgs?: string;
  readonly currentAction?: string;
  readonly recentOutput?: string;
  readonly toolCount?: number;
  readonly durationMs?: number;
  readonly tokens?: number;
  readonly modelUsed?: string;
}

export interface FakeScriptOutcome<T = unknown> {
  readonly ok?: boolean;
  readonly outputText?: string;
  readonly structured?: T;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly modelUsed?: string;
  readonly thinkingUsed?: string;
  readonly usage?: SubagentUsage;
  readonly aborted?: boolean;
  readonly stalled?: boolean;
  readonly timedOut?: boolean;
  readonly error?: string;
  /** Optional simulated async delay (ms); respects `invocation.signal`. */
  readonly delayMs?: number;
  /** Streaming `:update` ticks emitted before settling. */
  readonly updates?: readonly FakeUpdateTick[];
  /**
   * Declarative file mutations inside `invocation.cwd`.
   * Relative path -> UTF-8 contents to write (creating parent dirs), or `null` to delete.
   */
  readonly writeFiles?: Readonly<Record<string, string | null>>;
  /** Optional custom async side effect inside `invocation.cwd`. */
  readonly mutateCwd?: (
    cwd: string,
    invocation: SubagentInvocation,
  ) => void | Promise<void>;
}

export interface FakeHandlerContext {
  readonly callIndex: number;
  readonly roleCallIndex: number;
  readonly emitUpdate: (tick: FakeUpdateTick) => void;
  readonly signal?: AbortSignal;
}

export type FakeRoleHandler<T = unknown> = (
  invocation: SubagentInvocation,
  ctx: FakeHandlerContext,
) =>
  | FakeScriptOutcome<T>
  | SubagentResult<T>
  | Promise<FakeScriptOutcome<T> | SubagentResult<T>>;

export type FakeScriptEntry<T = unknown> =
  | FakeScriptOutcome<T>
  | FakeRoleHandler<T>;

export interface FakeRecordedCall {
  readonly callIndex: number;
  readonly roleCallIndex: number;
  readonly role: SherpaRole;
  readonly cwd: string;
  readonly prompt: string;
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
  /** Effective tool budget after enforcing RFC-001 §6.1 writer stripping. */
  readonly toolBudget?: ToolBudget;
  readonly invocation: SubagentInvocation;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly result: SubagentResult<unknown>;
}

export interface FakeSherpaRunnerOptions {
  /** Initial FIFO script queues per role. */
  readonly scripts?: Partial<Record<SherpaRole, readonly FakeScriptEntry[]>>;
  /** Persistent fallback handlers per role (used when a role's queue is empty). */
  readonly handlers?: Partial<Record<SherpaRole, FakeRoleHandler>>;
  /** Global fallback handler (used when neither queue nor per-role handler matches). */
  readonly defaultHandler?: FakeRoleHandler;
  /** Default deterministic costUsd for scripted calls that omit `costUsd`. Defaults to `0.05`. */
  readonly defaultCostUsd?: number;
  /** Default deterministic durationMs for scripted calls that omit `durationMs`. Defaults to `10`. */
  readonly defaultDurationMs?: number;
  /** Validate returned `structured` payloads against `invocation.structuredSchema`. Defaults to `true`. */
  readonly validateStructuredOutput?: boolean;
  /** Injectable deterministic clock. */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function resolvePathInsideCwd(cwd: string, relPath: string): string {
  const root = path.resolve(cwd);
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `FakeSherpaRunner writeFiles path "${relPath}" escapes cwd "${root}"`,
    );
  }
  return target;
}

async function applyWriteFiles(
  cwd: string,
  writeFiles: Readonly<Record<string, string | null>>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(writeFiles)) {
    const absPath = resolvePathInsideCwd(cwd, relPath);
    if (content === null) {
      await fs.rm(absPath, { force: true });
    } else {
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, content, "utf8");
    }
  }
}

function waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (delayMs <= 0) return Promise.resolve(Boolean(signal?.aborted));
  if (signal?.aborted) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, delayMs);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatAbortReason(signal?: AbortSignal): string {
  if (signal?.reason instanceof Error && signal.reason.message.trim()) {
    return signal.reason.message.trim();
  }
  if (typeof signal?.reason === "string" && signal.reason.trim()) {
    return signal.reason.trim();
  }
  return "Subagent invocation aborted";
}

function isFullSubagentResult(value: unknown): value is SubagentResult<unknown> {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.ok === "boolean" &&
    typeof obj.outputText === "string" &&
    typeof obj.costUsd === "number" &&
    typeof obj.durationMs === "number" &&
    typeof obj.aborted === "boolean" &&
    typeof obj.stalled === "boolean"
  );
}

// ---------------------------------------------------------------------------
// FakeSherpaRunner
// ---------------------------------------------------------------------------

export class FakeSherpaRunner implements SherpaRunner {
  readonly name = "fake";

  private readonly roleQueues = new Map<SherpaRole, FakeScriptEntry[]>();
  private readonly roleHandlers = new Map<SherpaRole, FakeRoleHandler>();
  private defaultHandler?: FakeRoleHandler;
  private readonly defaultCostUsd: number;
  private readonly defaultDurationMs: number;
  private readonly validateStructuredOutput: boolean;
  private readonly now: () => number;

  private readonly recordedCalls: FakeRecordedCall[] = [];
  private readonly roleCounts = new Map<SherpaRole, number>();
  private totalCalls = 0;
  private disposed = false;

  constructor(options?: FakeSherpaRunnerOptions) {
    this.defaultCostUsd = options?.defaultCostUsd ?? 0.05;
    this.defaultDurationMs = options?.defaultDurationMs ?? 10;
    this.validateStructuredOutput = options?.validateStructuredOutput ?? true;
    this.now = options?.now ?? (() => Date.now());
    this.defaultHandler = options?.defaultHandler;

    if (options?.scripts) {
      for (const [role, entries] of Object.entries(options.scripts)) {
        if (entries && entries.length > 0) {
          this.roleQueues.set(role as SherpaRole, [...entries]);
        }
      }
    }
    if (options?.handlers) {
      for (const [role, handler] of Object.entries(options.handlers)) {
        if (handler) {
          this.roleHandlers.set(role as SherpaRole, handler);
        }
      }
    }
  }

  /** Appends one or more scripted outcomes/handlers to a role's FIFO queue. */
  enqueue<T = unknown>(
    role: SherpaRole,
    ...entries: readonly FakeScriptEntry<T>[]
  ): this {
    const queue = this.roleQueues.get(role) ?? [];
    for (const entry of entries) {
      queue.push(entry as FakeScriptEntry);
    }
    this.roleQueues.set(role, queue);
    return this;
  }

  /** Sets (or replaces) the persistent fallback handler for a role. */
  onRole<T = unknown>(role: SherpaRole, handler: FakeRoleHandler<T>): this {
    this.roleHandlers.set(role, handler as FakeRoleHandler);
    return this;
  }

  /** Sets (or replaces) the global fallback handler for all roles. */
  onAny(handler: FakeRoleHandler): this {
    this.defaultHandler = handler;
    return this;
  }

  /** Full ordered call log (for assertions including prompt-prefix caching checks). */
  get calls(): readonly FakeRecordedCall[] {
    return this.recordedCalls;
  }

  getCallsForRole(role: SherpaRole): readonly FakeRecordedCall[] {
    return this.recordedCalls.filter((c) => c.role === role);
  }

  getPromptsForRole(role: SherpaRole): readonly string[] {
    return this.recordedCalls
      .filter((c) => c.role === role)
      .map((c) => c.prompt);
  }

  /** Clears recorded call history (and optionally queued scripts). */
  reset(options?: { readonly clearScripts?: boolean }): void {
    this.recordedCalls.length = 0;
    this.roleCounts.clear();
    this.totalCalls = 0;
    this.disposed = false;
    if (options?.clearScripts) {
      this.roleQueues.clear();
      this.roleHandlers.clear();
      this.defaultHandler = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  async run<T = unknown>(
    invocation: SubagentInvocation,
  ): Promise<SubagentResult<T>> {
    const startedAtMs = this.now();
    const callIndex = this.totalCalls++;
    const roleCallIndex = this.roleCounts.get(invocation.role) ?? 0;
    this.roleCounts.set(invocation.role, roleCallIndex + 1);

    const parsedModel = parseModelAndThinking(
      invocation.model,
      invocation.thinking,
    );
    const effectiveToolBudget = resolveEffectiveToolBudget(
      invocation.role,
      invocation.toolBudget,
    );
    const requestId =
      invocation.requestId ?? `fake-${invocation.role}-${callIndex}`;

    const recordAndReturn = (
      result: SubagentResult<unknown>,
    ): SubagentResult<T> => {
      const finishedAtMs = this.now();
      this.recordedCalls.push({
        callIndex,
        roleCallIndex,
        role: invocation.role,
        cwd: invocation.cwd,
        prompt: invocation.prompt,
        ...(parsedModel.model !== undefined ? { model: parsedModel.model } : {}),
        ...(parsedModel.thinking !== undefined
          ? { thinking: parsedModel.thinking }
          : {}),
        ...(effectiveToolBudget !== undefined
          ? { toolBudget: effectiveToolBudget }
          : {}),
        invocation,
        startedAtMs,
        finishedAtMs,
        result,
      });
      return result as SubagentResult<T>;
    };

    if (this.disposed) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: 0,
        aborted: true,
        stalled: false,
        error: "FakeSherpaRunner has been disposed",
        ...(parsedModel.model !== undefined
          ? { modelUsed: parsedModel.model }
          : {}),
        ...(parsedModel.thinking !== undefined
          ? { thinkingUsed: parsedModel.thinking }
          : {}),
      });
    }

    if (invocation.signal?.aborted) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: 0,
        aborted: true,
        stalled: false,
        error: formatAbortReason(invocation.signal),
        ...(parsedModel.model !== undefined
          ? { modelUsed: parsedModel.model }
          : {}),
        ...(parsedModel.thinking !== undefined
          ? { thinkingUsed: parsedModel.thinking }
          : {}),
      });
    }

    const emitUpdate = (tick: FakeUpdateTick): void => {
      if (!invocation.onUpdate) return;
      const update: SubagentUpdate = {
        role: invocation.role,
        requestId,
        ...(tick.currentTool !== undefined
          ? { currentTool: tick.currentTool }
          : {}),
        ...(tick.currentToolArgs !== undefined
          ? { currentToolArgs: tick.currentToolArgs }
          : {}),
        ...(tick.currentAction !== undefined
          ? { currentAction: tick.currentAction }
          : {}),
        ...(tick.recentOutput !== undefined
          ? { recentOutput: tick.recentOutput }
          : {}),
        ...(tick.toolCount !== undefined ? { toolCount: tick.toolCount } : {}),
        ...(tick.durationMs !== undefined
          ? { durationMs: tick.durationMs }
          : {}),
        ...(tick.tokens !== undefined ? { tokens: tick.tokens } : {}),
        ...(tick.modelUsed !== undefined ? { modelUsed: tick.modelUsed } : {}),
        timestampMs: this.now(),
      };
      try {
        invocation.onUpdate(update);
      } catch {
        // Never allow observer callback errors to break runner execution.
      }
    };

    const script = this.dequeueScript(invocation.role);
    if (!script) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: 0,
        aborted: false,
        stalled: false,
        error: `FakeSherpaRunner: no scripted response for ${invocation.role} (call #${roleCallIndex})`,
        ...(parsedModel.model !== undefined
          ? { modelUsed: parsedModel.model }
          : {}),
        ...(parsedModel.thinking !== undefined
          ? { thinkingUsed: parsedModel.thinking }
          : {}),
      });
    }

    let rawOutcome: FakeScriptOutcome<unknown> | SubagentResult<unknown>;
    try {
      rawOutcome =
        typeof script === "function"
          ? await script(invocation, {
              callIndex,
              roleCallIndex,
              emitUpdate,
              signal: invocation.signal,
            })
          : script;
    } catch (err) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: Math.max(0, this.now() - startedAtMs),
        aborted: false,
        stalled: false,
        error: err instanceof Error ? err.message : String(err),
        ...(parsedModel.model !== undefined
          ? { modelUsed: parsedModel.model }
          : {}),
        ...(parsedModel.thinking !== undefined
          ? { thinkingUsed: parsedModel.thinking }
          : {}),
      });
    }

    if (isFullSubagentResult(rawOutcome) && !hasScriptOnlyFields(rawOutcome)) {
      return recordAndReturn(rawOutcome);
    }

    const outcome = rawOutcome as FakeScriptOutcome<unknown>;

    if (outcome.updates) {
      for (const tick of outcome.updates) {
        if (invocation.signal?.aborted) break;
        emitUpdate(tick);
      }
    }

    if (outcome.delayMs !== undefined && outcome.delayMs > 0) {
      const abortedDuringDelay = await waitWithSignal(
        outcome.delayMs,
        invocation.signal,
      );
      if (abortedDuringDelay) {
        return recordAndReturn({
          ok: false,
          outputText: "",
          costUsd: outcome.costUsd ?? 0,
          durationMs: Math.max(0, this.now() - startedAtMs),
          aborted: true,
          stalled: false,
          error: formatAbortReason(invocation.signal),
          ...(outcome.modelUsed ?? parsedModel.model
            ? { modelUsed: outcome.modelUsed ?? parsedModel.model }
            : {}),
          ...(outcome.thinkingUsed ?? parsedModel.thinking
            ? { thinkingUsed: outcome.thinkingUsed ?? parsedModel.thinking }
            : {}),
        });
      }
    }

    if (invocation.signal?.aborted) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: outcome.costUsd ?? 0,
        durationMs: Math.max(0, this.now() - startedAtMs),
        aborted: true,
        stalled: false,
        error: formatAbortReason(invocation.signal),
        ...(outcome.modelUsed ?? parsedModel.model
          ? { modelUsed: outcome.modelUsed ?? parsedModel.model }
          : {}),
        ...(outcome.thinkingUsed ?? parsedModel.thinking
          ? { thinkingUsed: outcome.thinkingUsed ?? parsedModel.thinking }
          : {}),
      });
    }

    try {
      if (outcome.writeFiles) {
        await applyWriteFiles(invocation.cwd, outcome.writeFiles);
      }
      if (outcome.mutateCwd) {
        await outcome.mutateCwd(invocation.cwd, invocation);
      }
    } catch (err) {
      return recordAndReturn({
        ok: false,
        outputText: "",
        costUsd: outcome.costUsd ?? this.defaultCostUsd,
        durationMs: outcome.durationMs ?? this.defaultDurationMs,
        aborted: false,
        stalled: false,
        error: `FakeSherpaRunner mutation error: ${err instanceof Error ? err.message : String(err)}`,
        ...(outcome.modelUsed ?? parsedModel.model
          ? { modelUsed: outcome.modelUsed ?? parsedModel.model }
          : {}),
        ...(outcome.thinkingUsed ?? parsedModel.thinking
          ? { thinkingUsed: outcome.thinkingUsed ?? parsedModel.thinking }
          : {}),
      });
    }

    const aborted = outcome.aborted === true;
    const stalled = outcome.stalled === true;
    const timedOut = outcome.timedOut === true;
    const explicitFailure =
      outcome.ok === false ||
      aborted ||
      stalled ||
      timedOut ||
      outcome.error !== undefined;

    const costUsd = outcome.costUsd ?? (explicitFailure ? 0 : this.defaultCostUsd);
    const durationMs = outcome.durationMs ?? this.defaultDurationMs;
    const modelUsed = outcome.modelUsed ?? parsedModel.model;
    const thinkingUsed = outcome.thinkingUsed ?? parsedModel.thinking;

    const baseMeta = {
      costUsd,
      durationMs,
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      ...(thinkingUsed !== undefined ? { thinkingUsed } : {}),
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    };

    if (explicitFailure) {
      const error =
        outcome.error ??
        (stalled
          ? `Subagent stalled (no updates for ${invocation.stallTimeoutMs ?? invocation.timeoutMs}ms)`
          : timedOut
            ? `Subagent timed out after ${invocation.timeoutMs}ms`
            : aborted
              ? "Subagent invocation aborted"
              : "Scripted subagent failure");
      return recordAndReturn({
        ok: false,
        outputText: outcome.outputText ?? "",
        aborted,
        stalled,
        error,
        ...baseMeta,
      });
    }

    if (
      this.validateStructuredOutput &&
      invocation.structuredSchema !== undefined
    ) {
      if (outcome.structured === undefined) {
        return recordAndReturn({
          ok: false,
          outputText: outcome.outputText ?? "",
          aborted: false,
          stalled: false,
          error:
            "Structured output validation failed: scripted outcome omitted structured value",
          ...baseMeta,
        });
      }
      const check = validateStructuredForFake(
        invocation.role,
        invocation.structuredSchema,
        outcome.structured,
      );
      if (!check.ok) {
        return recordAndReturn({
          ok: false,
          outputText:
            outcome.outputText ?? JSON.stringify(outcome.structured) ?? "",
          aborted: false,
          stalled: false,
          error: `Structured output validation failed: ${check.error}`,
          ...baseMeta,
        });
      }
    }

    const outputText =
      outcome.outputText ??
      (outcome.structured !== undefined
        ? (JSON.stringify(outcome.structured) ?? "")
        : "");

    return recordAndReturn({
      ok: true,
      outputText,
      ...(outcome.structured !== undefined
        ? { structured: outcome.structured }
        : {}),
      aborted: false,
      stalled: false,
      ...baseMeta,
    });
  }

  private dequeueScript(role: SherpaRole): FakeScriptEntry | undefined {
    const queue = this.roleQueues.get(role);
    if (queue && queue.length > 0) {
      return queue.shift();
    }
    return this.roleHandlers.get(role) ?? this.defaultHandler;
  }
}

function validateStructuredForFake(
  role: SherpaRole,
  schema: NonNullable<SubagentInvocation["structuredSchema"]>,
  value: unknown,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const base = validateJsonAgainstSchema(value, schema);
  if (!base.ok) return base;
  if (schema === CLIMBER_OUTPUT_SCHEMA && role === "sherpa-climber") {
    const res = validateClimberOutput(value);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }
  if (schema === VERIFIER_OUTPUT_SCHEMA && role === "sherpa-verifier") {
    const res = validateVerifierOutput(value);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }
  if (schema === SCOUT_OUTPUT_SCHEMA && role === "sherpa-scout") {
    const res = validateScoutOutput(value);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }
  if (schema === ADVISOR_OUTPUT_SCHEMA && role === "sherpa-advisor") {
    const res = validateAdvisorOutput(value);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }
  return { ok: true };
}

function hasScriptOnlyFields(value: object): boolean {
  return (
    "delayMs" in value ||
    "updates" in value ||
    "writeFiles" in value ||
    "mutateCwd" in value ||
    "timedOut" in value
  );
}
