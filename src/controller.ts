import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  EvalGate,
  type CandidateEvaluationResult,
  type EvalGateOptions,
  type EvalProgressEvent,
  type EvalTrialRecord,
  type HeldoutConfig,
  type HeldoutVerificationResult,
  type QuietCpuStatusEvent,
} from "./eval-gate.ts";
import {
  buildAdvisorPrompt,
  buildClimberPrompt,
  buildDynamicFieldNotes,
  buildImmutableClimberPrefix,
  buildSimplifyPrompt,
  buildVerifierPrompt,
  DEFAULT_FULL_DIFF_MAX_CHARS,
  validateAtomicHypothesis,
} from "./field-notes.ts";
import {
  ADVISOR_OUTPUT_SCHEMA,
  CLIMBER_OUTPUT_SCHEMA,
  DEFAULT_READ_ONLY_TOOL_BUDGETS,
  VERIFIER_OUTPUT_SCHEMA,
  validateAdvisorOutput,
  validateVerifierOutput,
  type AdvisorOutput,
  type ClimberOutput,
  type SherpaRole,
  type SherpaRunner,
  type SubagentUpdate,
  type VerifierOutput,
  type VerifierVerdict,
} from "./runner/types.ts";
import {
  classifyFailureType,
  createInitialSearchPolicyState,
  decideNextAction,
  normalizeFollowupHypotheses,
  reconstructSearchPolicyState,
  recordAttemptOutcome,
  shouldRunDeepVerifier,
  type FinalizeReason,
  type SearchPolicyState,
} from "./search-policy.ts";
import {
  assertValidRunId,
  DEFAULT_TOP_CHECKPOINTS_LIMIT,
  findActiveRunId,
  getExternalHeldoutConfigPath,
  isPathOutsideRepo,
  isRunStatusTerminal,
  openRunStore,
  readExternalHeldoutConfig,
  SherpaStore,
  writeExternalHeldoutConfig,
  type CheckpointRecord,
  type RunRecord,
  type SteeringNoteRecord,
  type StoredAttemptRecord,
  type VerifierAuditRecord,
} from "./store.ts";
import type {
  AtomicHypothesis,
  BudgetUsage,
  CalibrationResult,
  ClimberTier,
  EvalContract,
  MetricDirection,
  PairedComparisonResult,
  RunBudget,
  RunStatus,
  SherpaModelConfig,
} from "./types.ts";
import {
  checkDiffIntegrity,
  commitSlotCandidate,
  ensureGitExclude,
  findActiveTroopRun,
  getHeadInfo,
  gitExec,
  landWinner,
  pinBaseRef,
  pinCheckpointRef,
  resolveRepoRoot,
  sherpaBaseRef,
  undoLanding,
  WorktreeSlotPool,
  type LandStrategy,
  type LandWinnerResult,
  type UndoLandingResult,
} from "./worktree.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_CLIMBER_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_CLIMBER_STALL_TIMEOUT_MS = 2 * 60 * 1000;
export const DEFAULT_READONLY_ROLE_TIMEOUT_MS = 5 * 60 * 1000;

const PURE_DEP_CACHE_ALLOWLIST_DIRS = new Set<string>([
  "node_modules",
  ".venv",
  "venv",
]);

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type MilestoneKind =
  | "start"
  | "new_winner"
  | "escalate_deep"
  | "quiet_cpu"
  | "finalize"
  | "landed"
  | "paused"
  | "stopped"
  | "failed";

export interface MilestoneEvent {
  readonly kind: MilestoneKind;
  readonly runId: string;
  readonly timestamp: string;
  readonly message: string;
  readonly attemptId?: number;
  readonly metricValue?: number;
  readonly relativeGain?: number;
  readonly spentUsd?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type WakeupKind = "completed" | "failed" | "paused";

export interface WakeupEvent {
  readonly kind: WakeupKind;
  readonly runId: string;
  readonly status: RunStatus;
  readonly reason: string;
  readonly timestamp: string;
  readonly snapshot: ControllerSnapshot;
  readonly report?: MorningReport;
}

export type ControllerPhase =
  | "idle"
  | "initializing"
  | "trying"
  | "verifying"
  | "waiting_for_quiet_cpu"
  | "advising"
  | "simplifying"
  | "final_verifying"
  | "paused"
  | "completed"
  | "stopped"
  | "failed";

export interface ActiveAttemptInfo {
  readonly attemptId: number;
  readonly tier: ClimberTier;
  readonly phase: "climber" | "evaluating" | "verifying" | "quiet_cpu";
  readonly stage?: string;
  readonly hypothesisSummary?: string;
  readonly lastSubagentUpdate?: SubagentUpdate;
}

export interface FinalizationSummary {
  readonly reason: FinalizeReason | "manual" | "recovered";
  readonly simplifyAttempted: boolean;
  readonly simplifiedAccepted: boolean;
  readonly finalWinnerSha: string;
  readonly cleanBuildVerified: boolean;
  readonly fullTestsPassed: boolean;
  readonly heldoutVerified: boolean;
  readonly heldoutPassed?: boolean;
  readonly verifierAudit?: VerifierAuditRecord;
  readonly finalComparison?: PairedComparisonResult;
  readonly simplifyComparison?: PairedComparisonResult;
  readonly fallbackUsed: boolean;
  readonly notes: readonly string[];
}

export interface LandingSnapshotInfo {
  readonly preApplyHeadSha?: string;
  readonly landedSha?: string;
  readonly targetBranch?: string;
  readonly strategyUsed?: LandStrategy;
  readonly fallbackBranch?: string;
  readonly fallbackReason?: string;
  readonly keptBenchPath?: string;
  readonly undoneAt?: string;
}

export interface ControllerSnapshot {
  readonly runId: string;
  readonly repoRoot: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly phase: ControllerPhase;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly incumbentSha: string;
  readonly baselineMetric: number;
  readonly incumbentMetric: number;
  readonly relativeGainFromBaseline: number;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly budget: RunBudget;
  readonly usage: BudgetUsage;
  readonly searchPolicy: SearchPolicyState;
  readonly activeAttempt?: ActiveAttemptInfo;
  readonly latestWinner?: CheckpointRecord;
  readonly topCheckpoints: readonly CheckpointRecord[];
  readonly recentAttempts: readonly StoredAttemptRecord[];
  readonly sparklineMetrics: readonly number[];
  readonly pendingSteeringCount: number;
  readonly advisorStructuralBlockers: readonly string[];
  readonly finalization?: FinalizationSummary;
  readonly landing?: LandingSnapshotInfo;
  readonly lastMessage?: string;
  readonly pauseReason?: string;
  readonly finishReason?: string;
  readonly updatedAt: string;
}

export interface SherpaControllerDeps {
  readonly runner: SherpaRunner;
  readonly evalGate?: EvalGate;
  readonly evalGateOptions?: EvalGateOptions;
  readonly models?: SherpaModelConfig;
  /** Override directory for external held-out configs (defaults to `~/.pi/agent/sherpa/sessions`). */
  readonly heldoutBaseDir?: string;
  /** Hard timeout for `sherpa-climber` invocations (ms). Default: 10m. */
  readonly climberTimeoutMs?: number;
  /** Stall watchdog timeout for `sherpa-climber` invocations (ms). Default: 2m. */
  readonly climberStallTimeoutMs?: number;
  /** Hard timeout for read-only `sherpa-verifier` and `sherpa-advisor` invocations (ms). Default: 5m. */
  readonly readonlyRoleTimeoutMs?: number;
  /** Automatically run 1-shot Simplify & Prove when `incumbentSha !== baseSha`. Default: true. */
  readonly enableSimplifyAndProve?: boolean;
  /**
   * Behavior when `maxBudgetUsd` is reached during the loop:
   * - `"pause"` (default): pauses as a human checkpoint so the user can add budget and `resume(...)`.
   * - `"finalize"`: proceeds directly to final verification / Simplify & Prove and completes.
   */
  readonly budgetExhaustedPolicy?: "pause" | "finalize";
  /** Suppress `onWakeup` callbacks (e.g. headless `wait: true` mode). Default: false. */
  readonly suppressWakeups?: boolean;
  /** Optional deterministic PRNG seed passed to `EvalGate` for reproducible tests. */
  readonly scheduleSeed?: number | string;
  /** Optional deterministic clock (ms). Default: `Date.now`. */
  readonly now?: () => number;
  /** Live snapshot callback (e.g. below-editor TUI widget). */
  readonly onUpdate?: (snapshot: ControllerSnapshot) => void;
  /** Major lifecycle milestone callback (never emitted for routine discards). */
  readonly onMilestone?: (event: MilestoneEvent) => void;
  /** Terminal completion/failure or human checkpoint wakeup callback (suppressed while waiting synchronously). */
  readonly onWakeup?: (event: WakeupEvent) => void;
}

export interface CreateAndStartInput {
  readonly repoRoot: string;
  readonly runId?: string;
  readonly goal: string;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly budget?: Partial<RunBudget>;
  /** Optional external held-out config written outside `repoRoot` with `0o700`/`0o600` perms. */
  readonly heldoutConfig?: HeldoutConfig;
  /** Static Phase 0 architecture & hot-path summary embedded into the immutable prompt prefix. */
  readonly baselineArchitectureSummary?: string;
  /** Static Iter-0 optimization roadmap directions. */
  readonly roadmap?: readonly string[];
  /** Optional baseline numeric oracle golden value from Phase 0 calibration. */
  readonly goldenValue?: unknown;
  /** Start the autonomous loop immediately after setup. Default: true. */
  readonly autoStart?: boolean;
}

export interface OpenRunOptions {
  readonly baselineArchitectureSummary?: string;
  readonly roadmap?: readonly string[];
  readonly goldenValue?: unknown;
  /** Automatically resume an active (`running` / `verifying_final`) run. Default: true. */
  readonly autoResume?: boolean;
}

export interface ResumeOptions {
  readonly addBudgetUsd?: number;
  readonly maxBudgetUsd?: number;
  readonly maxAttempts?: number;
  readonly addAttempts?: number;
  readonly maxWallClockMs?: number;
  readonly addWallClockMs?: number;
}

export interface ApplyWinnerOptions {
  readonly targetSha?: string;
  readonly keepBench?: boolean;
  readonly benchSlug?: string;
  readonly benchDestPath?: string;
  readonly fallbackBranchName?: string;
}

export interface MorningReportRunnerUp {
  readonly attemptId: number;
  readonly commitSha: string;
  readonly gitRef: string;
  readonly metricValue: number;
  readonly relativeGain: number;
  readonly diffSummary?: string;
  readonly footnote: string;
}

export interface MorningReportPhaseEntry {
  readonly phase: string;
  readonly ms: number;
  readonly sharePercent: number;
}

export interface MorningReport {
  readonly runId: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly hasWinner: boolean;
  readonly outcomeHeadline: string;
  readonly baselineMetric: number;
  readonly winnerMetric: number;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly relativeGain: number;
  readonly winnerSha?: string;
  readonly winnerRef?: string;
  readonly winnerComparison?: PairedComparisonResult;
  readonly verification?: {
    readonly cleanBuildVerified: boolean;
    readonly fullTestsPassed: boolean;
    readonly heldoutVerified: boolean;
    readonly heldoutPassed?: boolean;
    readonly verifierVerdict?: VerifierVerdict;
    readonly verifierReason?: string;
    readonly simplifiedAccepted?: boolean;
    readonly fallbackUsed?: boolean;
  };
  readonly runnerUpFootnote?: string;
  readonly runnerUps: readonly MorningReportRunnerUp[];
  readonly baselinePhaseBreakdown: readonly MorningReportPhaseEntry[];
  readonly provenWins: readonly string[];
  readonly disprovedHypotheses: readonly string[];
  readonly buildTestFailures: readonly string[];
  readonly cheatRejections: readonly string[];
  readonly structuralNotes: readonly string[];
  readonly stats: {
    readonly attemptsTotal: number;
    readonly attemptsKept: number;
    readonly spentUsd: number;
    readonly elapsedMs: number;
  };
  readonly markdown: string;
}

// ---------------------------------------------------------------------------
// Helpers: Model Resolution, Git Diff, Metrics, Errors
// ---------------------------------------------------------------------------

export function isAdvisorEnabled(models?: SherpaModelConfig): boolean {
  const raw = models?.advisor;
  if (typeof raw !== "string") {
    return false;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "off";
}

export function resolveRoleModel(
  models: SherpaModelConfig | undefined,
  role: SherpaRole,
  tier?: ClimberTier,
): string | undefined {
  if (!models) {
    return undefined;
  }
  const clean = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  if (role === "sherpa-advisor") {
    return isAdvisorEnabled(models) ? clean(models.advisor) : undefined;
  }
  if (role === "sherpa-scout") {
    return clean(models.scout) ?? clean(models.default);
  }
  if (role === "sherpa-verifier") {
    return clean(models.verifier) ?? clean(models.default);
  }
  // sherpa-climber
  if (typeof models.climber === "string") {
    return clean(models.climber) ?? clean(models.default);
  }
  if (models.climber && typeof models.climber === "object") {
    const tierModel =
      tier === "deep" ? clean(models.climber.deep) : clean(models.climber.fast);
    return tierModel ?? clean(models.climber.default) ?? clean(models.default);
  }
  return clean(models.default);
}

function generateRunId(): string {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");
  return `run-${stamp}-${randomBytes(3).toString("hex")}`;
}

export function computeRelativeGainFromBaseline(
  baselineMetric: number,
  metric: number,
  direction: MetricDirection,
): number {
  if (
    !Number.isFinite(baselineMetric) ||
    !Number.isFinite(metric) ||
    baselineMetric === 0
  ) {
    return 0;
  }
  const raw = (metric - baselineMetric) / Math.abs(baselineMetric);
  return direction === "lower" ? -raw : raw;
}

function formatMetricValue(value: number, unit: string): string {
  if (!Number.isFinite(value)) {
    return `${String(value)}${unit ? ` ${unit}` : ""}`;
  }
  const abs = Math.abs(value);
  const formatted =
    abs === 0
      ? "0"
      : abs >= 1000
        ? value.toFixed(1)
        : abs >= 10
          ? value.toFixed(2)
          : value.toFixed(3);
  return unit.trim().length > 0 ? `${formatted} ${unit.trim()}` : formatted;
}

function formatDirectionalDeltaPct(
  relativeGain: number,
  direction: MetricDirection,
): string {
  if (!Number.isFinite(relativeGain)) {
    return "0.0%";
  }
  const metricSigned = direction === "lower" ? -relativeGain : relativeGain;
  const pct = metricSigned * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    signal?.reason !== undefined
      ? `Aborted: ${String(signal.reason)}`
      : "Operation aborted",
  );
  err.name = "AbortError";
  return err;
}

function filterDepOnlyAllowlist(
  allowlist: readonly string[],
): readonly string[] {
  return allowlist.filter((entry) => {
    const norm = entry.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    return PURE_DEP_CACHE_ALLOWLIST_DIRS.has(norm);
  });
}

async function assertNoActiveTroopRun(repoRoot: string): Promise<void> {
  const activeTroop = await findActiveTroopRun(repoRoot);
  if (activeTroop) {
    const idLabel = activeTroop.runId ? ` (${activeTroop.runId})` : "";
    throw new Error(
      `Cannot start or mutate pi-sherpa while an active pi-troop wave${idLabel} is running (status="${activeTroop.status}", detected at ${activeTroop.path}). Finish or stop pi-troop first.`,
    );
  }
}

async function getGitDiffStat(
  repoRoot: string,
  fromSha: string,
  toSha: string,
): Promise<string> {
  if (fromSha === toSha) {
    return "";
  }
  const res = await gitExec(
    repoRoot,
    ["diff", "--stat", "--no-color", fromSha, toSha],
    { allowFailure: true },
  );
  return res.code === 0 ? res.stdout.trim() : "";
}

async function getGitDiffPatch(
  repoRoot: string,
  fromSha: string,
  toSha: string,
  maxChars = DEFAULT_FULL_DIFF_MAX_CHARS,
): Promise<string> {
  if (fromSha === toSha) {
    return "";
  }
  const res = await gitExec(
    repoRoot,
    ["diff", "--no-color", "--no-ext-diff", fromSha, toSha],
    { allowFailure: true },
  );
  if (res.code !== 0) {
    return "";
  }
  const patch = res.stdout.trim();
  if (patch.length <= maxChars) {
    return patch;
  }
  return `${patch.slice(0, Math.max(0, maxChars - 22))}\n... [diff truncated]`;
}

function formatAdvisorNotes(advisor: AdvisorOutput): string {
  const lines: string[] = [`Diagnosis: ${advisor.diagnosis.trim()}`];
  if (advisor.rootCause?.trim()) {
    lines.push(`Root cause: ${advisor.rootCause.trim()}`);
  }
  if (advisor.recommendations && advisor.recommendations.length > 0) {
    lines.push(
      "Recommendations:",
      ...advisor.recommendations.map((r) => `- ${r.trim()}`),
    );
  }
  if (advisor.queuedHypotheses && advisor.queuedHypotheses.length > 0) {
    lines.push(
      "Suggested follow-up hypotheses:",
      ...advisor.queuedHypotheses.map(
        (h) => `- ${h.targetHotspot}: ${h.singleMechanism} (${h.rationale})`,
      ),
    );
  }
  if (advisor.structuralBlockers && advisor.structuralBlockers.length > 0) {
    lines.push(
      "Structural blockers:",
      ...advisor.structuralBlockers.map((b) => `- ${b.trim()}`),
    );
  }
  return lines.join("\n");
}

function extractAdvisorFollowupStrings(advisor: AdvisorOutput): readonly string[] {
  if (!advisor.queuedHypotheses || advisor.queuedHypotheses.length === 0) {
    return [];
  }
  return normalizeFollowupHypotheses(
    advisor.queuedHypotheses.map(
      (h) => `${h.targetHotspot.trim()}: ${h.singleMechanism.trim()}`,
    ),
  );
}

function didSimplifyPreserveMetric(evalRes: CandidateEvaluationResult): boolean {
  if (evalRes.status === "kept") {
    return true;
  }
  if (
    evalRes.status === "discarded" &&
    evalRes.failedStage === "ab_confirm" &&
    evalRes.comparison !== undefined &&
    !/unstable|quiet cpu|remained busy/i.test(evalRes.summary)
  ) {
    // Pure simplification often yields ~0% delta vs pre-simplification winner.
    // Accept when paired A/B passed tests/oracle/RSS cleanly and did NOT regress.
    const cmp = evalRes.comparison;
    const tolerance = Math.max(0.01, cmp.noiseFloor);
    return cmp.ci95High >= 0 && cmp.relativeDelta >= -tolerance;
  }
  return false;
}

function safeCallObserver<T>(fn: ((arg: T) => void) | undefined, arg: T): void {
  if (!fn) return;
  try {
    fn(arg);
  } catch {
    // Observer errors must never crash the controller loop.
  }
}

// ---------------------------------------------------------------------------
// SherpaController
// ---------------------------------------------------------------------------

interface InternalControllerInit {
  readonly repoRoot: string;
  readonly runId: string;
  readonly store: SherpaStore;
  readonly slotPool: WorktreeSlotPool;
  readonly evalGate: EvalGate;
  readonly deps: SherpaControllerDeps;
  readonly immutablePrefix: string;
  readonly searchPolicyState: SearchPolicyState;
  readonly heldoutConfig?: HeldoutConfig;
  readonly baselineArchitectureSummary?: string;
  readonly goldenValue?: unknown;
  readonly initialPhase: ControllerPhase;
  readonly resumeFinalization?: boolean;
}

export class SherpaController {
  readonly repoRoot: string;
  readonly runId: string;
  readonly store: SherpaStore;
  readonly slotPool: WorktreeSlotPool;
  readonly evalGate: EvalGate;

  private readonly deps: SherpaControllerDeps;
  private readonly immutablePrefix: string;
  private readonly climberTimeoutMs: number;
  private readonly climberStallTimeoutMs: number;
  private readonly readonlyRoleTimeoutMs: number;
  private readonly enableSimplifyAndProve: boolean;
  private readonly budgetExhaustedPolicy: "pause" | "finalize";
  private readonly now: () => number;
  private readonly baselineArchitectureSummary?: string;
  private readonly goldenValue?: unknown;

  private heldoutConfig?: HeldoutConfig;
  private searchPolicyState: SearchPolicyState;
  private phase: ControllerPhase;
  private activeAttempt?: ActiveAttemptInfo;
  private finalization?: FinalizationSummary;
  private lastLanding?: LandingSnapshotInfo;
  private lastMessage?: string;
  private pauseReason?: string;
  private finishReason?: string;
  private lastClimberTier?: ClimberTier;
  private lastAdvisorConsultKey?: string;
  private readonly advisorStructuralBlockers: string[] = [];

  private pauseRequested = false;
  private stopRequested = false;
  private resumeFinalization = false;
  private stoppedEmitted = false;
  private syncWaitersCount = 0;

  private activeAbortController?: AbortController;
  private loopPromise?: Promise<void>;
  private stopPromise?: Promise<ControllerSnapshot>;

  private constructor(init: InternalControllerInit) {
    this.repoRoot = init.repoRoot;
    this.runId = init.runId;
    this.store = init.store;
    this.slotPool = init.slotPool;
    this.evalGate = init.evalGate;
    this.deps = init.deps;
    this.immutablePrefix = init.immutablePrefix;
    this.searchPolicyState = init.searchPolicyState;
    this.heldoutConfig = init.heldoutConfig;
    this.baselineArchitectureSummary = init.baselineArchitectureSummary;
    this.goldenValue = init.goldenValue;
    this.phase = init.initialPhase;
    this.resumeFinalization = init.resumeFinalization === true;
    this.lastClimberTier =
      init.searchPolicyState.mode === "deep" ? "deep" : undefined;

    this.climberTimeoutMs =
      init.deps.climberTimeoutMs ?? DEFAULT_CLIMBER_TIMEOUT_MS;
    this.climberStallTimeoutMs =
      init.deps.climberStallTimeoutMs ?? DEFAULT_CLIMBER_STALL_TIMEOUT_MS;
    this.readonlyRoleTimeoutMs =
      init.deps.readonlyRoleTimeoutMs ?? DEFAULT_READONLY_ROLE_TIMEOUT_MS;
    this.enableSimplifyAndProve = init.deps.enableSimplifyAndProve ?? true;
    this.budgetExhaustedPolicy = init.deps.budgetExhaustedPolicy ?? "pause";
    this.now = init.deps.now ?? (() => Date.now());

    const run = this.store.getRun();
    if (run && (run.preApplyHeadSha || run.landedSha || run.undoneAt)) {
      this.lastLanding = {
        ...(run.preApplyHeadSha ? { preApplyHeadSha: run.preApplyHeadSha } : {}),
        ...(run.landedSha ? { landedSha: run.landedSha } : {}),
        targetBranch: run.baseBranch,
        ...(run.undoneAt ? { undoneAt: run.undoneAt } : {}),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Static Constructors: createAndStart, openActive, openRun
  // -------------------------------------------------------------------------

  static async createAndStart(
    input: CreateAndStartInput,
    deps: SherpaControllerDeps,
  ): Promise<SherpaController> {
    const canonicalRoot = await resolveRepoRoot(input.repoRoot);
    await assertNoActiveTroopRun(canonicalRoot);
    await ensureGitExclude(canonicalRoot, ".pi/sherpa/");

    const headInfo = await getHeadInfo(canonicalRoot);
    const runId = assertValidRunId(input.runId ?? generateRunId());

    let effectiveContract: EvalContract = input.contract;
    let resolvedHeldoutConfig: HeldoutConfig | undefined = input.heldoutConfig;

    if (input.heldoutConfig !== undefined) {
      const targetHeldoutPath = getExternalHeldoutConfigPath(
        runId,
        deps.heldoutBaseDir,
      );
      if (!isPathOutsideRepo(canonicalRoot, targetHeldoutPath)) {
        throw new Error(
          `External held-out config path "${targetHeldoutPath}" must be outside repository root "${canonicalRoot}"`,
        );
      }
      const heldoutPath = writeExternalHeldoutConfig(
        runId,
        input.heldoutConfig,
        deps.heldoutBaseDir,
      );
      if (!isPathOutsideRepo(canonicalRoot, heldoutPath)) {
        throw new Error(
          `External held-out config path "${heldoutPath}" must be outside repository root "${canonicalRoot}"`,
        );
      }
      effectiveContract = {
        ...input.contract,
        heldoutConfigPath: heldoutPath,
      };
    } else if (input.contract.heldoutConfigPath !== undefined) {
      if (!isPathOutsideRepo(canonicalRoot, input.contract.heldoutConfigPath)) {
        throw new Error(
          `External held-out config path "${input.contract.heldoutConfigPath}" must be outside repository root "${canonicalRoot}"`,
        );
      }
      if (existsSync(input.contract.heldoutConfigPath)) {
        resolvedHeldoutConfig = readExternalHeldoutConfig(
          input.contract.heldoutConfigPath,
        );
      }
    }

    const slotPool = new WorktreeSlotPool(canonicalRoot, {
      defaultCacheAllowlist: effectiveContract.cacheAllowlist,
    });
    await slotPool.prepareSlots(headInfo.sha, {
      cacheAllowlist: effectiveContract.cacheAllowlist,
    });

    const baseRef = await pinBaseRef(canonicalRoot, runId, headInfo.sha);

    const store = new SherpaStore(canonicalRoot, runId);
    try {
      const baseBranch = headInfo.branch ?? "HEAD";
      store.createRun({
        goal: input.goal,
        baseBranch,
        baseSha: headInfo.sha,
        incumbentSha: headInfo.sha,
        baselineMetric: input.calibration.median,
        incumbentMetric: input.calibration.median,
        status: input.autoStart === false ? "paused" : "running",
        contract: effectiveContract,
        calibration: input.calibration,
        budget: input.budget,
      });

      store.recordCheckpoint({
        attemptId: 0,
        commitSha: headInfo.sha,
        gitRef: baseRef.ref,
        metricValue: input.calibration.median,
        relativeGain: 0,
        ...(input.calibration.phaseDiagnostics !== undefined
          ? { diagnostics: input.calibration.phaseDiagnostics }
          : {}),
        isIncumbent: true,
      });
    } catch (err) {
      store.close();
      throw err;
    }

    const evalGate = deps.evalGate ?? new EvalGate(deps.evalGateOptions);
    const immutablePrefix = buildImmutableClimberPrefix({
      goal: input.goal,
      contract: effectiveContract,
      baselineArchitectureSummary: input.baselineArchitectureSummary,
      roadmapSummary: input.roadmap,
    });
    const searchPolicyState = createInitialSearchPolicyState(input.roadmap);

    const controller = new SherpaController({
      repoRoot: canonicalRoot,
      runId,
      store,
      slotPool,
      evalGate,
      deps,
      immutablePrefix,
      searchPolicyState,
      heldoutConfig: resolvedHeldoutConfig,
      baselineArchitectureSummary: input.baselineArchitectureSummary,
      goldenValue: input.goldenValue,
      initialPhase: input.autoStart === false ? "paused" : "initializing",
    });

    controller.emitMilestone(
      "start",
      `Started optimization run ${runId}: "${input.goal}" (baseline ${formatMetricValue(
        input.calibration.median,
        effectiveContract.metric.unit,
      )})`,
      {
        metricValue: input.calibration.median,
        relativeGain: 0,
        spentUsd: 0,
      },
    );
    controller.emitUpdate();

    if (input.autoStart !== false) {
      controller.startLoop();
    }

    return controller;
  }

  static async openActive(
    repoRoot: string,
    deps: SherpaControllerDeps,
    options?: OpenRunOptions,
  ): Promise<SherpaController | undefined> {
    const canonicalRoot = await resolveRepoRoot(repoRoot);
    const activeRunId = findActiveRunId(canonicalRoot);
    if (!activeRunId) {
      return undefined;
    }
    return SherpaController.openRun(canonicalRoot, activeRunId, deps, options);
  }

  static async openRun(
    repoRoot: string,
    runId: string,
    deps: SherpaControllerDeps,
    options?: OpenRunOptions,
  ): Promise<SherpaController> {
    const canonicalRoot = await resolveRepoRoot(repoRoot);
    const store = openRunStore(canonicalRoot, runId);

    let recovered: ReturnType<SherpaStore["recoverInterruptedRun"]>;
    try {
      recovered = store.recoverInterruptedRun();
    } catch (err) {
      store.close();
      throw err;
    }

    const run = recovered.run;
    const isTerminal = isRunStatusTerminal(run.status);
    const shouldAutoResume =
      options?.autoResume !== false &&
      (run.status === "running" || run.status === "verifying_final");

    if (shouldAutoResume) {
      try {
        await assertNoActiveTroopRun(canonicalRoot);
      } catch (err) {
        store.close();
        throw err;
      }
    }

    let resolvedHeldoutConfig: HeldoutConfig | undefined;
    if (
      run.contract.heldoutConfigPath &&
      existsSync(run.contract.heldoutConfigPath)
    ) {
      if (!isPathOutsideRepo(canonicalRoot, run.contract.heldoutConfigPath)) {
        store.close();
        throw new Error(
          `External held-out config path "${run.contract.heldoutConfigPath}" must be outside repository root "${canonicalRoot}"`,
        );
      }
      resolvedHeldoutConfig = readExternalHeldoutConfig(
        run.contract.heldoutConfigPath,
      );
    }

    const slotPool = new WorktreeSlotPool(canonicalRoot, {
      defaultCacheAllowlist: run.contract.cacheAllowlist,
    });

    if (!isTerminal) {
      try {
        await ensureGitExclude(canonicalRoot, ".pi/sherpa/");
        await slotPool.resetSlot("a", recovered.incumbentSha, {
          cacheAllowlist: run.contract.cacheAllowlist,
        });
        await slotPool.resetSlot("b", recovered.incumbentSha, {
          cacheAllowlist: run.contract.cacheAllowlist,
        });
      } catch (err) {
        store.close();
        throw err;
      }
    }

    const attempts = store.listAttempts();
    const searchPolicyState = reconstructSearchPolicyState(
      attempts,
      run.budget,
      options?.roadmap,
    );

    const evalGate = deps.evalGate ?? new EvalGate(deps.evalGateOptions);
    const immutablePrefix = buildImmutableClimberPrefix({
      goal: run.goal,
      contract: run.contract,
      baselineArchitectureSummary: options?.baselineArchitectureSummary,
      roadmapSummary: options?.roadmap,
    });

    const initialPhase: ControllerPhase =
      run.status === "completed"
        ? "completed"
        : run.status === "stopped"
          ? "stopped"
          : run.status === "failed"
            ? "failed"
            : run.status === "paused"
              ? "paused"
              : run.status === "verifying_final"
                ? "final_verifying"
                : "initializing";

    const controller = new SherpaController({
      repoRoot: canonicalRoot,
      runId: run.id,
      store,
      slotPool,
      evalGate,
      deps,
      immutablePrefix,
      searchPolicyState,
      heldoutConfig: resolvedHeldoutConfig,
      baselineArchitectureSummary: options?.baselineArchitectureSummary,
      goldenValue: options?.goldenValue,
      initialPhase,
      resumeFinalization: run.status === "verifying_final",
    });

    if (recovered.abortedAttempts.length > 0) {
      controller.lastMessage = `Recovered interrupted run: aborted ${recovered.abortedAttempts.length} in-flight attempt(s) and reset slot-b to ${recovered.incumbentSha.slice(0, 8)}`;
    }
    if (run.status === "paused") {
      controller.pauseReason = "Paused";
    }

    controller.emitUpdate();

    if (shouldAutoResume) {
      controller.startLoop();
    }

    return controller;
  }

  // -------------------------------------------------------------------------
  // Public Controls & Observability
  // -------------------------------------------------------------------------

  getSnapshot(): ControllerSnapshot {
    const run = this.requireRun();
    const usage = this.store.getBudgetUsage();
    const checkpoints = this.store.listCheckpoints();
    const topCheckpoints = this.store.getTopCheckpoints(
      DEFAULT_TOP_CHECKPOINTS_LIMIT,
    );
    const latestWinner =
      run.incumbentSha !== run.baseSha
        ? (topCheckpoints.find((cp) => cp.commitSha === run.incumbentSha) ??
          topCheckpoints[0])
        : undefined;
    const recentAttempts = this.store.listAttempts(20);
    const pendingSteeringCount = this.store.listPendingSteeringNotes().length;

    const sparklineMetrics: number[] = [run.baselineMetric];
    for (const cp of checkpoints) {
      if (cp.attemptId === 0 || cp.gitRef.endsWith("/base")) continue;
      sparklineMetrics.push(cp.metricValue);
    }

    const landing: LandingSnapshotInfo | undefined =
      this.lastLanding || run.preApplyHeadSha || run.landedSha || run.undoneAt
        ? {
            ...(this.lastLanding ?? {}),
            ...(run.preApplyHeadSha
              ? { preApplyHeadSha: run.preApplyHeadSha }
              : {}),
            ...(run.landedSha ? { landedSha: run.landedSha } : {}),
            ...(run.undoneAt ? { undoneAt: run.undoneAt } : {}),
          }
        : undefined;

    return {
      runId: this.runId,
      repoRoot: this.repoRoot,
      goal: run.goal,
      status: run.status,
      phase: this.phase,
      baseBranch: run.baseBranch,
      baseSha: run.baseSha,
      incumbentSha: run.incumbentSha,
      baselineMetric: run.baselineMetric,
      incumbentMetric: run.incumbentMetric,
      relativeGainFromBaseline: computeRelativeGainFromBaseline(
        run.baselineMetric,
        run.incumbentMetric,
        run.contract.metric.direction,
      ),
      metricName: run.contract.metric.name,
      metricUnit: run.contract.metric.unit,
      metricDirection: run.contract.metric.direction,
      budget: run.budget,
      usage,
      searchPolicy: this.searchPolicyState,
      ...(this.activeAttempt ? { activeAttempt: this.activeAttempt } : {}),
      ...(latestWinner ? { latestWinner } : {}),
      topCheckpoints,
      recentAttempts,
      sparklineMetrics,
      pendingSteeringCount,
      advisorStructuralBlockers: [...this.advisorStructuralBlockers],
      ...(this.finalization ? { finalization: this.finalization } : {}),
      ...(landing ? { landing } : {}),
      ...(this.lastMessage ? { lastMessage: this.lastMessage } : {}),
      ...(this.pauseReason ? { pauseReason: this.pauseReason } : {}),
      ...(this.finishReason ? { finishReason: this.finishReason } : {}),
      updatedAt: run.updatedAt,
    };
  }

  /**
   * Blocks until the active optimization loop settles (`completed`, `paused`,
   * `stopped`, or `failed`), suppressing async `onWakeup` notifications while
   * awaiting synchronously. Supports `AbortSignal`.
   */
  async waitUntilSettled(signal?: AbortSignal): Promise<ControllerSnapshot> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const activeLoop = this.loopPromise;
    if (!activeLoop) {
      return this.getSnapshot();
    }

    this.syncWaitersCount += 1;
    try {
      if (!signal) {
        await activeLoop;
        return this.getSnapshot();
      }

      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          reject(createAbortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        activeLoop.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });

      return this.getSnapshot();
    } finally {
      this.syncWaitersCount = Math.max(0, this.syncWaitersCount - 1);
    }
  }

  /**
   * Requests a clean pause at the next safe checkpoint and waits for the loop
   * to settle into `"paused"`.
   */
  async pause(reason?: string): Promise<ControllerSnapshot> {
    const current = this.requireRun();
    if (isRunStatusTerminal(current.status)) {
      return this.getSnapshot();
    }
    if (current.status === "paused" && !this.loopPromise) {
      return this.getSnapshot();
    }

    this.pauseRequested = true;
    this.pauseReason = reason?.trim() || "Paused by user";

    if (this.loopPromise) {
      await this.loopPromise;
    } else if (!this.store.isClosed()) {
      const latest = this.requireRun();
      if (!isRunStatusTerminal(latest.status) && latest.status !== "paused") {
        this.store.updateRunStatus("paused");
        this.phase = "paused";
        this.lastMessage = this.pauseReason;
        this.emitMilestone("paused", `Paused run ${this.runId}: ${this.pauseReason}`);
        this.emitUpdate();
      }
    }

    return this.getSnapshot();
  }

  /**
   * Resumes a paused run, optionally raising budget / attempt / wall-clock caps.
   */
  async resume(options?: ResumeOptions): Promise<ControllerSnapshot> {
    const current = this.requireRun();
    if (isRunStatusTerminal(current.status)) {
      throw new Error(
        `Cannot resume run "${this.runId}": run is already in terminal status "${current.status}"`,
      );
    }
    if (this.loopPromise) {
      throw new Error(`Run "${this.runId}" is already running`);
    }

    this.pauseRequested = false;
    this.stopRequested = false;
    this.pauseReason = undefined;

    await assertNoActiveTroopRun(this.repoRoot);
    if (
      this.stopRequested ||
      this.store.isClosed() ||
      isRunStatusTerminal(this.requireRun().status)
    ) {
      return this.getSnapshot();
    }

    const budgetPatch: {
      maxBudgetUsd?: number;
      maxAttempts?: number;
      maxWallClockMs?: number;
    } = {};

    if (options?.maxBudgetUsd !== undefined) {
      if (!Number.isFinite(options.maxBudgetUsd) || options.maxBudgetUsd < 0) {
        throw new Error(
          `Invalid maxBudgetUsd (${String(options.maxBudgetUsd)})`,
        );
      }
      budgetPatch.maxBudgetUsd = options.maxBudgetUsd;
    } else if (options?.addBudgetUsd !== undefined) {
      if (!Number.isFinite(options.addBudgetUsd) || options.addBudgetUsd <= 0) {
        throw new Error(
          `Invalid addBudgetUsd (${String(options.addBudgetUsd)}): must be > 0`,
        );
      }
      budgetPatch.maxBudgetUsd =
        current.budget.maxBudgetUsd + options.addBudgetUsd;
    }

    if (options?.maxAttempts !== undefined) {
      if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
        throw new Error(`Invalid maxAttempts (${String(options.maxAttempts)})`);
      }
      budgetPatch.maxAttempts = options.maxAttempts;
    } else if (options?.addAttempts !== undefined) {
      if (!Number.isInteger(options.addAttempts) || options.addAttempts < 1) {
        throw new Error(
          `Invalid addAttempts (${String(options.addAttempts)}): must be >= 1`,
        );
      }
      budgetPatch.maxAttempts = current.budget.maxAttempts + options.addAttempts;
    }

    if (options?.maxWallClockMs !== undefined) {
      if (
        !Number.isFinite(options.maxWallClockMs) ||
        options.maxWallClockMs < 1
      ) {
        throw new Error(
          `Invalid maxWallClockMs (${String(options.maxWallClockMs)})`,
        );
      }
      budgetPatch.maxWallClockMs = Math.round(options.maxWallClockMs);
    } else if (options?.addWallClockMs !== undefined) {
      if (
        !Number.isFinite(options.addWallClockMs) ||
        options.addWallClockMs <= 0
      ) {
        throw new Error(
          `Invalid addWallClockMs (${String(options.addWallClockMs)}): must be > 0`,
        );
      }
      budgetPatch.maxWallClockMs = Math.round(
        current.budget.maxWallClockMs + options.addWallClockMs,
      );
    }

    if (Object.keys(budgetPatch).length > 0) {
      this.store.updateBudget(budgetPatch);
    }

    const updatedRun = this.requireRun();
    await this.slotPool.resetSlot("a", updatedRun.incumbentSha, {
      cacheAllowlist: updatedRun.contract.cacheAllowlist,
    });
    if (
      this.stopRequested ||
      this.store.isClosed() ||
      isRunStatusTerminal(this.requireRun().status)
    ) {
      if (this.stopRequested) {
        await this.slotPool.cleanupSlots();
      }
      return this.getSnapshot();
    }
    await this.slotPool.resetSlot("b", updatedRun.incumbentSha, {
      cacheAllowlist: updatedRun.contract.cacheAllowlist,
    });
    if (
      this.stopRequested ||
      this.store.isClosed() ||
      isRunStatusTerminal(this.requireRun().status)
    ) {
      if (this.stopRequested) {
        await this.slotPool.cleanupSlots();
      }
      return this.getSnapshot();
    }

    this.store.updateRunStatus("running");
    this.phase = "initializing";
    this.lastMessage = "Resumed optimization loop";
    this.emitUpdate();

    this.startLoop();
    return this.getSnapshot();
  }

  /**
   * Persists a plain-English steering instruction into SQLite for injection
   * into the very next climber iteration's dynamic Field Notes.
   */
  steer(message: string): SteeringNoteRecord {
    const note = this.store.enqueueSteeringNote(message);
    this.lastMessage = `Queued steering note #${note.id}`;
    this.emitUpdate();
    return note;
  }

  /**
   * Deterministic 0-LLM kill switch (RFC-001 §3.1):
   * - Immediately cancels any active subagent and EvalGate process group
   * - Marks interrupted attempts aborted while preserving spent cost
   * - Cleans temporary worktree slots
   * - Preserves base and best checkpoint Git refs
   * - Never fires an LLM wakeup
   */
  async stop(): Promise<ControllerSnapshot> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = (async () => {
      this.stopRequested = true;
      this.pauseRequested = false;
      this.activeAbortController?.abort(new Error("Stopped by user"));

      if (this.loopPromise) {
        try {
          await this.loopPromise;
        } catch {
          // Loop error handled internally; continue deterministic teardown.
        }
      }

      if (!this.store.isClosed()) {
        this.store.recoverInterruptedRun();
        const run = this.requireRun();
        if (!isRunStatusTerminal(run.status)) {
          this.store.updateRunStatus("stopped");
        }
      }

      await this.slotPool.cleanupSlots();

      this.activeAttempt = undefined;
      const run = this.store.isClosed() ? undefined : this.store.getRun();
      if (run?.status === "stopped") {
        this.phase = "stopped";
        this.finishReason = "stopped_by_user";
        this.lastMessage =
          "Stopped by user; temporary worktrees cleaned and best checkpoint ref preserved";
        if (!this.stoppedEmitted) {
          this.stoppedEmitted = true;
          this.emitMilestone(
            "stopped",
            `Stopped run ${this.runId} (best checkpoint preserved at ${run.incumbentSha.slice(0, 8)})`,
            {
              metricValue: run.incumbentMetric,
              relativeGain: computeRelativeGainFromBaseline(
                run.baselineMetric,
                run.incumbentMetric,
                run.contract.metric.direction,
              ),
              spentUsd: run.spentUsd,
            },
          );
        }
        this.emitUpdate();
      }

      return this.getSnapshot();
    })();

    try {
      return await this.stopPromise;
    } finally {
      this.stopPromise = undefined;
    }
  }

  /**
   * Lands the winning checkpoint onto the repository via 3-tier smart landing
   * (`ff -> clean merge -> sherpa/result-<runId>`), optionally keeping the
   * ephemeral benchmark harness (`keepBench`). Persists `preApplyHeadSha` and
   * `landedSha` for safe undo.
   */
  async apply(options?: ApplyWinnerOptions): Promise<LandWinnerResult> {
    const run = this.requireRun();
    if (
      this.loopPromise ||
      run.status === "running" ||
      run.status === "verifying_final"
    ) {
      throw new Error(
        `Cannot apply while run "${this.runId}" is still active (status="${run.status}"). Wait for completion, pause, or stop first.`,
      );
    }

    await assertNoActiveTroopRun(this.repoRoot);

    const targetSha = options?.targetSha?.trim() || run.incumbentSha;
    if (targetSha === run.baseSha) {
      return {
        ok: false,
        error: "No winning improvement over base commit to land.",
      };
    }

    const result = await landWinner(this.repoRoot, {
      runId: this.runId,
      targetSha,
      fallbackBranchName: options?.fallbackBranchName,
      keepBench: options?.keepBench,
      ephemeralHarnessPath: run.contract.ephemeralHarnessPath,
      benchSlug: options?.benchSlug,
      benchDestPath: options?.benchDestPath,
    });

    if (result.ok) {
      this.lastLanding = {
        ...(result.preApplyHeadSha
          ? { preApplyHeadSha: result.preApplyHeadSha }
          : {}),
        ...(result.landedSha ? { landedSha: result.landedSha } : {}),
        ...(result.targetBranch ? { targetBranch: result.targetBranch } : {}),
        ...(result.strategyUsed ? { strategyUsed: result.strategyUsed } : {}),
        ...(result.fallbackBranch
          ? { fallbackBranch: result.fallbackBranch }
          : {}),
        ...(result.fallbackReason
          ? { fallbackReason: result.fallbackReason }
          : {}),
        ...(result.keptBenchPath ? { keptBenchPath: result.keptBenchPath } : {}),
      };

      if (
        result.strategyUsed !== "branch" &&
        result.preApplyHeadSha &&
        result.landedSha
      ) {
        this.store.recordLanding({
          preApplyHeadSha: result.preApplyHeadSha,
          landedSha: result.landedSha,
        });
      }

      const benchNote = result.keptBenchPath
        ? ` + kept bench at ${result.keptBenchPath}`
        : "";
      const strategyDesc =
        result.strategyUsed === "branch"
          ? `review branch ${result.fallbackBranch ?? ""}`
          : `${result.strategyUsed} onto ${result.targetBranch ?? run.baseBranch}`;
      this.lastMessage = `Landed winner (${strategyDesc}${benchNote})`;
      this.emitMilestone(
        "landed",
        `Landed run ${this.runId} via ${strategyDesc}${benchNote}`,
        {
          metricValue: run.incumbentMetric,
          relativeGain: computeRelativeGainFromBaseline(
            run.baselineMetric,
            run.incumbentMetric,
            run.contract.metric.direction,
          ),
          spentUsd: run.spentUsd,
          details: {
            strategyUsed: result.strategyUsed,
            landedSha: result.landedSha,
            fallbackBranch: result.fallbackBranch,
            keptBenchPath: result.keptBenchPath,
          },
        },
      );
      this.emitUpdate();
    }

    return result;
  }

  /**
   * Executes the 4-check safe undo (`same branch`, `clean working tree`,
   * `no stacked commits`, `not already undone`) via `undoLanding` and records
   * `undoneAt` in SQLite on success.
   */
  async undo(): Promise<UndoLandingResult> {
    const run = this.requireRun();
    const result = await undoLanding(this.repoRoot, {
      preApplyHeadSha: run.preApplyHeadSha ?? this.lastLanding?.preApplyHeadSha,
      landedSha: run.landedSha ?? this.lastLanding?.landedSha,
      targetBranch: this.lastLanding?.targetBranch ?? run.baseBranch,
      strategyUsed: this.lastLanding?.strategyUsed,
      undoneAt: run.undoneAt,
    });

    if (result.ok) {
      this.store.recordUndo(result.undoneAt);
      this.lastLanding = {
        ...(this.lastLanding ?? {}),
        ...(run.preApplyHeadSha ? { preApplyHeadSha: run.preApplyHeadSha } : {}),
        ...(run.landedSha ? { landedSha: run.landedSha } : {}),
        ...(result.undoneAt ? { undoneAt: result.undoneAt } : {}),
      };
      this.lastMessage = `Undid landing (restored HEAD to ${result.restoredHeadSha?.slice(0, 8) ?? "base"})`;
      this.emitUpdate();
    }

    return result;
  }

  /**
   * Closes the underlying SQLite connection cleanly.
   */
  close(): void {
    this.store.close();
  }

  // -------------------------------------------------------------------------
  // Background Autonomous Optimization Loop (Zero Main-LLM Wakeups)
  // -------------------------------------------------------------------------

  private startLoop(): void {
    if (this.loopPromise) {
      return;
    }
    const promise = (async () => {
      // Yield one microtask so callers immediately invoking `waitUntilSettled()`
      // register as synchronous waiters before ultra-fast fake loops complete.
      await Promise.resolve();
      await this.runLoop();
    })()
      .catch(async (err: unknown) => {
        if (this.stopRequested) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (!this.store.isClosed()) {
          try {
            this.store.recoverInterruptedRun();
            this.store.updateRunStatus("failed");
          } catch {
            // Ignore secondary persistence failure.
          }
        }
        this.activeAttempt = undefined;
        this.phase = "failed";
        this.finishReason = message;
        this.lastMessage = `Run failed: ${message}`;
        this.emitMilestone("failed", `Run ${this.runId} failed: ${message}`);
        this.emitUpdate();
        this.emitWakeup("failed", message);
      })
      .finally(() => {
        this.activeAbortController = undefined;
        if (this.loopPromise === promise) {
          this.loopPromise = undefined;
        }
      });

    this.loopPromise = promise;
  }

  private async runLoop(): Promise<void> {
    if (this.resumeFinalization) {
      this.resumeFinalization = false;
      const run = this.requireRun();
      await this.finalizeAndComplete(
        "recovered",
        run.incumbentSha !== run.baseSha,
      );
      return;
    }

    let pendingAdvisorNotes: string | undefined;
    let advisorFallbackFollowups: readonly string[] = [];

    while (!this.stopRequested) {
      if (this.pauseRequested) {
        this.enterPausedState(this.pauseReason ?? "Paused by user", false);
        return;
      }

      const run = this.requireRun();
      const usage = this.store.getBudgetUsage();
      const hasWinner = run.incumbentSha !== run.baseSha;
      const advisorEnabled = isAdvisorEnabled(this.deps.models);

      const decision = decideNextAction(
        this.searchPolicyState,
        run.budget,
        usage,
        hasWinner,
        { advisorEnabled },
      );

      if (decision.kind === "finalize") {
        if (
          decision.reason === "budget_exhausted" &&
          this.budgetExhaustedPolicy === "pause"
        ) {
          this.enterPausedState("budget_exhausted", true);
          return;
        }
        await this.finalizeAndComplete(
          decision.reason,
          decision.runSimplifyAndProve,
        );
        return;
      }

      // Emit major milestone when escalating from fast -> deep.
      if (decision.tier === "deep" && this.lastClimberTier !== "deep") {
        this.emitMilestone(
          "escalate_deep",
          `Escalated to deep climber after ${this.searchPolicyState.fastStalls} fast stall(s)`,
          {
            metricValue: run.incumbentMetric,
            relativeGain: computeRelativeGainFromBaseline(
              run.baselineMetric,
              run.incumbentMetric,
              run.contract.metric.direction,
            ),
            spentUsd: run.spentUsd,
            details: {
              fastStalls: this.searchPolicyState.fastStalls,
              deepStalls: this.searchPolicyState.deepStalls,
            },
          },
        );
      }
      this.lastClimberTier = decision.tier;

      // Optional sherpa-advisor consultation when deep stalls & advisor configured.
      if (decision.consultAdvisor && advisorEnabled) {
        const advisorKey = `${run.incumbentSha}:${this.searchPolicyState.deepStalls}`;
        if (this.lastAdvisorConsultKey !== advisorKey) {
          this.lastAdvisorConsultKey = advisorKey;
          const consulted = await this.consultAdvisor(run);
          if (this.stopRequested) {
            return;
          }
          if (consulted) {
            pendingAdvisorNotes = consulted.notes;
            advisorFallbackFollowups = consulted.followupHypotheses;
          }
          // Re-check budget cap after paying for advisor call.
          const postAdvisorUsage = this.store.getBudgetUsage();
          if (postAdvisorUsage.spentUsd >= run.budget.maxBudgetUsd) {
            if (this.budgetExhaustedPolicy === "pause") {
              this.enterPausedState("budget_exhausted", true);
              return;
            }
            await this.finalizeAndComplete(
              "budget_exhausted",
              run.incumbentSha !== run.baseSha,
            );
            return;
          }
        }
      }

      if (this.stopRequested) {
        return;
      }
      if (this.pauseRequested) {
        this.enterPausedState(this.pauseReason ?? "Paused by user", false);
        return;
      }

      await this.runSingleAttempt(
        decision.tier,
        decision.assignedHint,
        pendingAdvisorNotes,
        advisorFallbackFollowups,
      );
      pendingAdvisorNotes = undefined;
      advisorFallbackFollowups = [];
    }
  }

  private enterPausedState(reason: string, isHumanCheckpoint: boolean): void {
    this.activeAttempt = undefined;
    this.pauseRequested = false;
    this.pauseReason = reason;
    this.phase = "paused";
    this.lastMessage = `Paused (${reason})`;

    if (!this.store.isClosed()) {
      const run = this.requireRun();
      if (!isRunStatusTerminal(run.status)) {
        this.store.updateRunStatus("paused");
      }
      this.emitMilestone("paused", `Paused run ${this.runId}: ${reason}`, {
        metricValue: run.incumbentMetric,
        relativeGain: computeRelativeGainFromBaseline(
          run.baselineMetric,
          run.incumbentMetric,
          run.contract.metric.direction,
        ),
        spentUsd: run.spentUsd,
        details: { reason },
      });
    }

    this.emitUpdate();
    if (isHumanCheckpoint) {
      this.emitWakeup("paused", reason);
    }
  }

  // -------------------------------------------------------------------------
  // Optional Advisor Consultation (Read-Only)
  // -------------------------------------------------------------------------

  private async consultAdvisor(
    run: RunRecord,
  ): Promise<
    | {
        readonly notes: string;
        readonly followupHypotheses: readonly string[];
      }
    | undefined
  > {
    const advisorModel = resolveRoleModel(this.deps.models, "sherpa-advisor");
    if (!advisorModel) {
      return undefined;
    }

    this.phase = "advising";
    this.lastMessage = "Consulting sherpa-advisor for plateau diagnosis";
    this.emitUpdate();

    const incumbentCp = this.store.getIncumbentCheckpoint();
    const diffSummary =
      incumbentCp?.diffSummary ??
      (await getGitDiffStat(this.repoRoot, run.baseSha, run.incumbentSha));
    const pendingSteering = this.store
      .listPendingSteeringNotes()
      .map((n) => n.message);

    const prompt = buildAdvisorPrompt({
      goal: run.goal,
      contract: run.contract,
      baselineMetric: run.baselineMetric,
      incumbentMetric: run.incumbentMetric,
      fastStalls: this.searchPolicyState.fastStalls,
      deepStalls: this.searchPolicyState.deepStalls,
      phaseDiagnostics:
        incumbentCp?.diagnostics ?? run.calibration.phaseDiagnostics,
      diffSummary,
      attempts: this.store.listAttempts(),
      steeringNotes: pendingSteering,
      baselineArchitectureSummary: this.baselineArchitectureSummary,
    });

    const ac = new AbortController();
    this.activeAbortController = ac;
    if (this.stopRequested) {
      return undefined;
    }
    const t0 = this.now();

    const res = await this.deps.runner.run<AdvisorOutput>({
      role: "sherpa-advisor",
      cwd: this.slotPool.slotA,
      prompt,
      model: advisorModel,
      timeoutMs: this.readonlyRoleTimeoutMs,
      toolBudget: DEFAULT_READ_ONLY_TOOL_BUDGETS["sherpa-advisor"],
      structuredSchema: ADVISOR_OUTPUT_SCHEMA,
      signal: ac.signal,
      ownerRunId: this.runId,
      nodeId: `advisor-stall-${this.searchPolicyState.deepStalls}`,
    });

    const wallMs = Math.max(0, Math.round(this.now() - t0));
    const elapsedMs = Math.max(wallMs, Math.round(res.durationMs));
    if (!this.store.isClosed()) {
      this.store.recordProgress({
        deltaUsd: Math.max(0, res.costUsd),
        deltaElapsedMs: elapsedMs,
      });
    }

    if (res.aborted || this.stopRequested || !res.ok || !res.structured) {
      return undefined;
    }

    const validated = validateAdvisorOutput(res.structured);
    if (!validated.ok) {
      return undefined;
    }

    if (validated.value.structuralBlockers) {
      for (const blocker of validated.value.structuralBlockers) {
        const cleaned = blocker.trim();
        if (cleaned && !this.advisorStructuralBlockers.includes(cleaned)) {
          this.advisorStructuralBlockers.push(cleaned);
        }
      }
    }

    return {
      notes: formatAdvisorNotes(validated.value),
      followupHypotheses: extractAdvisorFollowupStrings(validated.value),
    };
  }

  // -------------------------------------------------------------------------
  // Single Climber + EvalGate + Verifier + Promotion Iteration
  // -------------------------------------------------------------------------

  private async runSingleAttempt(
    tier: ClimberTier,
    assignedHint: string | undefined,
    advisorNotes: string | undefined,
    advisorFallbackFollowups: readonly string[],
  ): Promise<void> {
    const run = this.requireRun();
    const ac = new AbortController();
    this.activeAbortController = ac;

    // 1. Reset slot-b cleanly to incumbent SHA (allowlist cache hygiene).
    await this.slotPool.resetSlot("b", run.incumbentSha, {
      cacheAllowlist: run.contract.cacheAllowlist,
    });
    if (this.stopRequested) {
      return;
    }

    // 2. Create attempt row in SQLite and consume pending steering notes.
    const attempt = this.store.createAttempt({
      parentCheckpointSha: run.incumbentSha,
      tier,
      status: "running",
      summary: `Running ${tier} climber`,
    });

    const pendingNotes = this.store.listPendingSteeringNotes();
    if (pendingNotes.length > 0) {
      this.store.markSteeringNotesConsumed(
        pendingNotes.map((n) => n.id),
        attempt.id,
      );
    }

    // 3. Build byte-identical immutable prefix + fresh dynamic Field Notes.
    const incumbentCp = this.store.getIncumbentCheckpoint();
    const diffSummary =
      incumbentCp?.diffSummary ??
      (await getGitDiffStat(this.repoRoot, run.baseSha, run.incumbentSha));
    const priorAttempts = this.store
      .listAttempts()
      .filter((a) => a.id !== attempt.id);

    const dynamicNotes = buildDynamicFieldNotes({
      tier,
      metricName: run.contract.metric.name,
      metricUnit: run.contract.metric.unit,
      metricDirection: run.contract.metric.direction,
      baselineMetric: run.baselineMetric,
      incumbentMetric: run.incumbentMetric,
      phaseDiagnostics:
        incumbentCp?.diagnostics ?? run.calibration.phaseDiagnostics,
      diffSummary,
      attempts: priorAttempts,
      steeringNotes: pendingNotes.map((n) => n.message),
      assignedHint,
      advisorNotes,
    });
    const prompt = buildClimberPrompt(this.immutablePrefix, dynamicNotes);

    // 4. Invoke fresh sherpa-climber in slot-b (NEVER pass toolBudget to writer!).
    this.phase = "trying";
    this.activeAttempt = {
      attemptId: attempt.id,
      tier,
      phase: "climber",
      ...(assignedHint ? { hypothesisSummary: assignedHint } : {}),
    };
    this.lastMessage = `Trying attempt #${attempt.id} [${tier}]`;
    this.emitUpdate();

    const climberModel = resolveRoleModel(
      this.deps.models,
      "sherpa-climber",
      tier,
    );
    const climberT0 = this.now();
    const climberRes = await this.deps.runner.run<ClimberOutput>({
      role: "sherpa-climber",
      cwd: this.slotPool.slotB,
      prompt,
      model: climberModel,
      timeoutMs: this.climberTimeoutMs,
      stallTimeoutMs: this.climberStallTimeoutMs,
      // SAFETY INVARIANT (RFC-001 §6.1): NEVER set `toolBudget` on writer `sherpa-climber`.
      structuredSchema: CLIMBER_OUTPUT_SCHEMA,
      signal: ac.signal,
      ownerRunId: this.runId,
      nodeId: `attempt-${attempt.id}`,
      onUpdate: (update) => {
        if (this.activeAttempt?.attemptId === attempt.id) {
          this.activeAttempt = {
            ...this.activeAttempt,
            lastSubagentUpdate: update,
          };
          this.emitUpdate();
        }
      },
    });

    const climberWallMs = Math.max(0, Math.round(this.now() - climberT0));
    const climberElapsedMs = Math.max(
      climberWallMs,
      Math.round(climberRes.durationMs),
    );
    let totalCostUsd = Math.max(0, climberRes.costUsd);
    let totalDurationMs = climberElapsedMs;

    // Immediately reconcile climber cost into SQLite.
    if (!this.store.isClosed()) {
      this.store.updateAttempt(attempt.id, {
        costUsd: totalCostUsd,
        durationMs: totalDurationMs,
      });
      this.store.recordProgress({
        deltaUsd: totalCostUsd,
        deltaElapsedMs: climberElapsedMs,
      });
    }

    if (this.stopRequested || climberRes.aborted) {
      if (!this.store.isClosed()) {
        this.store.completeAttempt(attempt.id, {
          status: "aborted",
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: climberRes.error ?? "Aborted during sherpa-climber",
        });
      }
      this.activeAttempt = undefined;
      return;
    }

    // Validate structured atomic hypothesis and optional deep follow-ups.
    let hypothesis: AtomicHypothesis | undefined;
    let followupHypotheses: readonly string[] | undefined;
    if (climberRes.structured !== undefined) {
      const validHyp = validateAtomicHypothesis(climberRes.structured);
      if (validHyp.ok) {
        hypothesis = validHyp.value;
      }
      if (
        tier === "deep" &&
        Array.isArray(climberRes.structured.followupHypotheses)
      ) {
        followupHypotheses = normalizeFollowupHypotheses(
          climberRes.structured.followupHypotheses,
        );
      }
    }
    if (
      tier === "deep" &&
      (!followupHypotheses || followupHypotheses.length === 0) &&
      advisorFallbackFollowups.length > 0
    ) {
      followupHypotheses = advisorFallbackFollowups;
    }

    if (!climberRes.ok) {
      const failSummary =
        climberRes.error?.trim() || "sherpa-climber failed without output";
      this.store.completeAttempt(attempt.id, {
        status: "failed",
        ...(hypothesis ? { hypothesis } : {}),
        failureType: "build_test_failure",
        costUsd: totalCostUsd,
        durationMs: totalDurationMs,
        summary: failSummary,
      });
      this.advancePolicyAndPersistStalls(
        tier,
        "failed",
        run.budget,
        followupHypotheses,
      );
      this.activeAttempt = undefined;
      this.lastMessage = `Attempt #${attempt.id} failed: ${failSummary}`;
      this.emitUpdate();
      return;
    }

    // 5. Commit valid candidate edits in slot-b BEFORE running EvalGate so
    //    test/eval side-effect artifacts never pollute the candidate commit.
    this.store.updateAttempt(attempt.id, {
      status: "evaluating",
      ...(hypothesis ? { hypothesis } : {}),
      summary: hypothesis
        ? `Evaluating: ${hypothesis.singleMechanism}`
        : "Evaluating candidate",
    });

    this.phase = "verifying";
    this.activeAttempt = {
      attemptId: attempt.id,
      tier,
      phase: "evaluating",
      stage: "integrity",
      ...(hypothesis ? { hypothesisSummary: hypothesis.singleMechanism } : {}),
    };
    this.emitUpdate();

    let candidateSha: string | undefined;
    const preIntegrity = await checkDiffIntegrity(
      this.slotPool.slotB,
      run.incumbentSha,
      run.contract,
    );
    if (preIntegrity.ok) {
      const commitTitle = hypothesis
        ? `sherpa(attempt-${attempt.id}): ${hypothesis.singleMechanism.slice(0, 72)}`
        : `sherpa(attempt-${attempt.id}): candidate optimization`;
      const committed = await commitSlotCandidate(
        this.slotPool.slotB,
        commitTitle,
        { excludePaths: run.contract.cacheAllowlist },
      );
      candidateSha = committed.commitSha;
      this.store.updateAttempt(attempt.id, { candidateSha });
    }

    // 6. Run authoritative multi-fidelity EvalGate pipeline.
    const seenDiffHunkHashes = this.store.getSeenDiffHunkHashes();
    let quietCpuMilestoneEmitted = false;
    const evalT0 = this.now();

    const evalRes = await this.evalGate.evaluateCandidate({
      slotADir: this.slotPool.slotA,
      slotBDir: this.slotPool.slotB,
      baseSha: run.baseSha,
      incumbentSha: run.incumbentSha,
      contract: run.contract,
      seenDiffHunkHashes,
      heldoutConfig: this.heldoutConfig,
      baselineTrialMs: run.calibration.trialDurationMs,
      baselineCv: run.calibration.cv,
      goldenDigest: run.calibration.goldenDigest,
      goldenValue: this.goldenValue,
      scheduleSeed:
        this.deps.scheduleSeed !== undefined
          ? `${String(this.deps.scheduleSeed)}:attempt-${attempt.id}`
          : undefined,
      signal: ac.signal,
      onTrial: (trial: EvalTrialRecord) => {
        if (!this.store.isClosed()) {
          try {
            this.store.recordTrials(attempt.id, [trial]);
          } catch {
            // Ignore if closed during shutdown.
          }
        }
      },
      onStage: (ev: EvalProgressEvent) => {
        this.phase = "verifying";
        if (this.activeAttempt?.attemptId === attempt.id) {
          this.activeAttempt = {
            ...this.activeAttempt,
            phase: "evaluating",
            stage: ev.stage,
          };
          this.emitUpdate();
        }
      },
      onQuietCpuStatus: (ev: QuietCpuStatusEvent) => {
        this.phase = "waiting_for_quiet_cpu";
        if (this.activeAttempt?.attemptId === attempt.id) {
          this.activeAttempt = {
            ...this.activeAttempt,
            phase: "quiet_cpu",
            stage: ev.state,
          };
        }
        if (!quietCpuMilestoneEmitted) {
          quietCpuMilestoneEmitted = true;
          this.emitMilestone(
            "quiet_cpu",
            `Waiting for quiet CPU during attempt #${attempt.id}: ${ev.reason}`,
            {
              attemptId: attempt.id,
              details: {
                retry: ev.retry,
                maxRetries: ev.maxRetries,
                delayMs: ev.delayMs,
                cpuLoad: ev.cpuLoad,
              },
            },
          );
        }
        this.emitUpdate();
      },
    });

    const evalWallMs = Math.max(0, Math.round(this.now() - evalT0));
    const evalElapsedMs = Math.max(evalWallMs, Math.round(evalRes.durationMs));
    totalDurationMs += evalElapsedMs;
    if (!this.store.isClosed()) {
      this.store.recordProgress({ deltaElapsedMs: evalElapsedMs });
    }

    if (this.stopRequested || evalRes.status === "aborted") {
      if (!this.store.isClosed()) {
        this.store.completeAttempt(attempt.id, {
          status: "aborted",
          ...(candidateSha ? { candidateSha } : {}),
          ...(hypothesis ? { hypothesis } : {}),
          ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: evalRes.summary || "Aborted during evaluation",
        });
      }
      this.activeAttempt = undefined;
      return;
    }

    // 7. Handle non-accepted outcomes (discard / fail / Layer-1 or held-out cheat).
    if (evalRes.status !== "kept") {
      if (evalRes.status === "rejected_cheat") {
        this.store.completeAttempt(attempt.id, {
          status: "rejected_cheat",
          ...(candidateSha ? { candidateSha } : {}),
          ...(hypothesis ? { hypothesis } : {}),
          ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
          ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
          verifier: {
            verdict: "reject_cheat",
            reason: evalRes.summary,
          },
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: evalRes.summary,
        });
        this.advancePolicyAndPersistStalls(tier, "rejected_cheat", run.budget);
      } else {
        const failureType = classifyFailureType({
          failureType: evalRes.failureType,
          status: evalRes.status,
          failedStage: evalRes.failedStage,
          stage1Screen: evalRes.stage1Screen,
          comparison: evalRes.comparison,
          summary: evalRes.summary,
        });
        this.store.completeAttempt(attempt.id, {
          status: evalRes.status,
          ...(candidateSha ? { candidateSha } : {}),
          ...(hypothesis ? { hypothesis } : {}),
          ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
          failureType,
          ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: evalRes.summary,
        });
        this.advancePolicyAndPersistStalls(
          tier,
          evalRes.status,
          run.budget,
          followupHypotheses,
        );
      }

      this.activeAttempt = undefined;
      this.lastMessage = `Attempt #${attempt.id} ${evalRes.status}: ${evalRes.summary}`;
      this.emitUpdate();
      return;
    }

    // Ensure candidateSha is populated (defensive: preIntegrity.ok guarantees it).
    if (!candidateSha) {
      const committed = await commitSlotCandidate(
        this.slotPool.slotB,
        `sherpa(attempt-${attempt.id}): verified winner`,
        { excludePaths: run.contract.cacheAllowlist },
      );
      candidateSha = committed.commitSha;
    }

    // 8. Tiered Anti-Cheat Audit (`sherpa-verifier`) on >20% anomalous jumps.
    const stepRelativeGain = evalRes.comparison?.relativeDelta ?? 0;
    let verifierAudit: VerifierAuditRecord | undefined;

    if (
      shouldRunDeepVerifier({
        relativeGain: stepRelativeGain,
        isFinalLanding: false,
      })
    ) {
      this.phase = "verifying";
      this.activeAttempt = {
        attemptId: attempt.id,
        tier,
        phase: "verifying",
        stage: "sherpa-verifier",
        ...(hypothesis ? { hypothesisSummary: hypothesis.singleMechanism } : {}),
      };
      this.emitUpdate();

      const audit = await this.runVerifierAudit({
        run,
        reasonForAudit: "anomalous_jump",
        baseSha: run.incumbentSha,
        candidateSha,
        relativeGain: stepRelativeGain,
        candidateMetric: evalRes.comparison?.medianB,
        hypothesis,
        heldout: evalRes.heldout,
        nodeId: `verify-attempt-${attempt.id}`,
        signal: ac.signal,
      });

      totalCostUsd += audit.costUsd;
      totalDurationMs += audit.durationMs;

      if (this.stopRequested || audit.aborted) {
        if (!this.store.isClosed()) {
          this.store.completeAttempt(attempt.id, {
            status: "aborted",
            candidateSha,
            ...(hypothesis ? { hypothesis } : {}),
            ...(evalRes.diffHunkHash
              ? { diffHunkHash: evalRes.diffHunkHash }
              : {}),
            ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
            costUsd: totalCostUsd,
            durationMs: totalDurationMs,
            summary: "Aborted during sherpa-verifier audit",
          });
        }
        this.activeAttempt = undefined;
        return;
      }

      if (!audit.ok || !audit.record) {
        const errMsg = audit.error ?? "sherpa-verifier audit failed";
        this.store.completeAttempt(attempt.id, {
          status: "failed",
          candidateSha,
          ...(hypothesis ? { hypothesis } : {}),
          ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
          failureType: "build_test_failure",
          ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: `Verifier audit error (candidate not promoted): ${errMsg}`,
        });
        this.advancePolicyAndPersistStalls(tier, "failed", run.budget);
        this.activeAttempt = undefined;
        this.lastMessage = `Attempt #${attempt.id} failed verifier audit: ${errMsg}`;
        this.emitUpdate();
        return;
      }

      verifierAudit = audit.record;
      if (verifierAudit.verdict === "reject_cheat") {
        const rejectSummary = `Verifier rejected candidate: ${verifierAudit.reason}`;
        this.store.completeAttempt(attempt.id, {
          status: "rejected_cheat",
          candidateSha,
          ...(hypothesis ? { hypothesis } : {}),
          ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
          ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
          verifier: verifierAudit,
          costUsd: totalCostUsd,
          durationMs: totalDurationMs,
          summary: rejectSummary,
        });
        this.advancePolicyAndPersistStalls(tier, "rejected_cheat", run.budget);
        this.activeAttempt = undefined;
        this.lastMessage = `Attempt #${attempt.id} rejected (anti-cheat): ${verifierAudit.reason}`;
        this.emitUpdate();
        return;
      }
    }

    // 9. Confirmed Promotion: pin git ref, record checkpoint, retain top-3, promote slot-a.
    const newMetric = evalRes.comparison?.medianB ?? run.incumbentMetric;
    const relativeGainFromBaseline = computeRelativeGainFromBaseline(
      run.baselineMetric,
      newMetric,
      run.contract.metric.direction,
    );
    const baseToWinnerDiffStat = await getGitDiffStat(
      this.repoRoot,
      run.baseSha,
      candidateSha,
    );

    const pinnedRef = await pinCheckpointRef(
      this.repoRoot,
      this.runId,
      attempt.id,
      candidateSha,
    );

    this.store.recordCheckpoint({
      attemptId: attempt.id,
      commitSha: candidateSha,
      gitRef: pinnedRef.ref,
      metricValue: newMetric,
      relativeGain: relativeGainFromBaseline,
      ...(evalRes.phaseDiagnostics !== undefined
        ? { diagnostics: evalRes.phaseDiagnostics }
        : {}),
      ...(baseToWinnerDiffStat ? { diffSummary: baseToWinnerDiffStat } : {}),
      isIncumbent: true,
    });

    await this.pruneExcessCheckpoints();

    await this.slotPool.promoteCandidateToIncumbent(candidateSha, {
      cacheAllowlist: run.contract.cacheAllowlist,
    });

    this.store.completeAttempt(attempt.id, {
      status: "kept",
      candidateSha,
      ...(hypothesis ? { hypothesis } : {}),
      ...(evalRes.diffHunkHash ? { diffHunkHash: evalRes.diffHunkHash } : {}),
      ...(evalRes.comparison ? { comparison: evalRes.comparison } : {}),
      ...(verifierAudit ? { verifier: verifierAudit } : {}),
      costUsd: totalCostUsd,
      durationMs: totalDurationMs,
      summary: evalRes.summary,
    });

    this.advancePolicyAndPersistStalls(tier, "kept", run.budget);

    const updatedRun = this.requireRun();
    this.activeAttempt = undefined;
    const pctStr = formatDirectionalDeltaPct(
      relativeGainFromBaseline,
      run.contract.metric.direction,
    );
    this.lastMessage = `New winner #${attempt.id}: ${formatMetricValue(
      newMetric,
      run.contract.metric.unit,
    )} (${pctStr} vs baseline)`;

    this.emitMilestone(
      "new_winner",
      `New winner on attempt #${attempt.id}: ${formatMetricValue(
        newMetric,
        run.contract.metric.unit,
      )} (${pctStr} vs baseline)${
        hypothesis ? ` — ${hypothesis.singleMechanism}` : ""
      }`,
      {
        attemptId: attempt.id,
        metricValue: newMetric,
        relativeGain: relativeGainFromBaseline,
        spentUsd: updatedRun.spentUsd,
        details: {
          commitSha: candidateSha,
          gitRef: pinnedRef.ref,
          ci95Low: evalRes.comparison?.ci95Low,
          ci95High: evalRes.comparison?.ci95High,
          signFlipPValue: evalRes.comparison?.signFlipPValue,
        },
      },
    );
    this.emitUpdate();
  }

  private advancePolicyAndPersistStalls(
    tier: ClimberTier,
    status: StoredAttemptRecord["status"],
    budget: RunBudget,
    followupHypotheses?: readonly string[],
  ): void {
    this.searchPolicyState = recordAttemptOutcome(
      this.searchPolicyState,
      {
        tier,
        status,
        ...(followupHypotheses && followupHypotheses.length > 0
          ? { followupHypotheses }
          : {}),
      },
      budget,
    );
    const totalStalls =
      this.searchPolicyState.fastStalls + this.searchPolicyState.deepStalls;
    if (!this.store.isClosed()) {
      this.store.recordProgress({ consecutiveStalls: totalStalls });
    }
  }

  private async pruneExcessCheckpoints(): Promise<void> {
    const pruned = this.store.pruneCheckpoints(DEFAULT_TOP_CHECKPOINTS_LIMIT);
    for (const ref of pruned.prunedRefs) {
      await gitExec(this.repoRoot, ["update-ref", "-d", ref], {
        allowFailure: true,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Fresh-Context Read-Only Verifier Helper
  // -------------------------------------------------------------------------

  private async runVerifierAudit(args: {
    readonly run: RunRecord;
    readonly reasonForAudit: "anomalous_jump" | "final_landing";
    readonly baseSha: string;
    readonly candidateSha: string;
    readonly relativeGain: number;
    readonly candidateMetric?: number;
    readonly hypothesis?: AtomicHypothesis;
    readonly heldout?: HeldoutVerificationResult;
    readonly nodeId: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly ok: boolean;
    readonly aborted: boolean;
    readonly record?: VerifierAuditRecord;
    readonly costUsd: number;
    readonly durationMs: number;
    readonly error?: string;
  }> {
    const diffSummary = await getGitDiffStat(
      this.repoRoot,
      args.baseSha,
      args.candidateSha,
    );
    const diffPatchBounded = await getGitDiffPatch(
      this.repoRoot,
      args.baseSha,
      args.candidateSha,
      DEFAULT_FULL_DIFF_MAX_CHARS,
    );

    const prompt = buildVerifierPrompt({
      goal: args.run.goal,
      contract: args.run.contract,
      reasonForAudit: args.reasonForAudit,
      baseSha: args.baseSha,
      candidateSha: args.candidateSha,
      relativeGain: args.relativeGain,
      baselineMetric: args.run.baselineMetric,
      incumbentMetric: args.run.incumbentMetric,
      candidateMetric: args.candidateMetric,
      hypothesis: args.hypothesis,
      diffSummary,
      diffPatchBounded,
      heldoutPassed: args.heldout?.executed ? args.heldout.passed : undefined,
      heldoutSummary: args.heldout?.executed ? args.heldout.reason : undefined,
    });

    const verifierModel = resolveRoleModel(this.deps.models, "sherpa-verifier");
    const t0 = this.now();
    const res = await this.deps.runner.run<VerifierOutput>({
      role: "sherpa-verifier",
      cwd: this.slotPool.slotB,
      prompt,
      model: verifierModel,
      timeoutMs: this.readonlyRoleTimeoutMs,
      toolBudget: DEFAULT_READ_ONLY_TOOL_BUDGETS["sherpa-verifier"],
      structuredSchema: VERIFIER_OUTPUT_SCHEMA,
      signal: args.signal,
      ownerRunId: this.runId,
      nodeId: args.nodeId,
    });

    const wallMs = Math.max(0, Math.round(this.now() - t0));
    const durationMs = Math.max(wallMs, Math.round(res.durationMs));
    const costUsd = Math.max(0, res.costUsd);

    if (!this.store.isClosed()) {
      this.store.recordProgress({
        deltaUsd: costUsd,
        deltaElapsedMs: durationMs,
      });
    }

    if (res.aborted || args.signal.aborted) {
      return { ok: false, aborted: true, costUsd, durationMs };
    }

    if (!res.ok || res.structured === undefined) {
      return {
        ok: false,
        aborted: false,
        costUsd,
        durationMs,
        error: res.error ?? "Verifier returned no structured verdict",
      };
    }

    const validated = validateVerifierOutput(res.structured);
    if (!validated.ok) {
      return {
        ok: false,
        aborted: false,
        costUsd,
        durationMs,
        error: validated.error,
      };
    }

    return {
      ok: true,
      aborted: false,
      costUsd,
      durationMs,
      record: {
        verdict: validated.value.verdict,
        reason: validated.value.reason,
        ...(validated.value.findings !== undefined
          ? { findings: validated.value.findings }
          : {}),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Automatic Final Simplify & Prove + Clean-Build Verification (Req #3)
  // -------------------------------------------------------------------------

  private async cleanBuildResetSlot(
    slot: "a" | "b",
    targetSha: string,
    contract: EvalContract,
  ): Promise<void> {
    // Strip any non-dependency cache directories so compiled/incremental caches
    // are never preserved during final clean-build verification.
    const depOnlyAllowlist = filterDepOnlyAllowlist(contract.cacheAllowlist);
    await this.slotPool.resetSlot(slot, targetSha, {
      cacheAllowlist: depOnlyAllowlist,
    });
  }

  private async verifyCandidateCleanBuildAndAudit(args: {
    readonly run: RunRecord;
    readonly candidateSha: string;
    readonly attemptIdForTrials?: number;
    readonly hypothesis?: AtomicHypothesis;
    readonly nodeIdSuffix: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly ok: boolean;
    readonly aborted: boolean;
    readonly evalResult?: CandidateEvaluationResult;
    readonly verifierAudit?: VerifierAuditRecord;
    readonly verifierCostUsd: number;
    readonly durationMs: number;
    readonly reason: string;
  }> {
    const { run, candidateSha, signal } = args;

    await this.cleanBuildResetSlot("a", run.baseSha, run.contract);
    await this.cleanBuildResetSlot("b", candidateSha, run.contract);
    if (this.stopRequested || signal.aborted) {
      return {
        ok: false,
        aborted: true,
        verifierCostUsd: 0,
        durationMs: 0,
        reason: "Aborted",
      };
    }

    const evalT0 = this.now();
    const evalRes = await this.evalGate.evaluateCandidate({
      slotADir: this.slotPool.slotA,
      slotBDir: this.slotPool.slotB,
      baseSha: run.baseSha,
      incumbentSha: run.baseSha,
      contract: run.contract,
      // Intentionally omit seenDiffHunkHashes: re-verifying a winning candidate cleanly.
      heldoutConfig: this.heldoutConfig,
      baselineTrialMs: run.calibration.trialDurationMs,
      baselineCv: run.calibration.cv,
      goldenDigest: run.calibration.goldenDigest,
      goldenValue: this.goldenValue,
      forceHeldout: true,
      scheduleSeed:
        this.deps.scheduleSeed !== undefined
          ? `${String(this.deps.scheduleSeed)}:final-${args.nodeIdSuffix}`
          : undefined,
      signal,
      onTrial: (trial) => {
        if (args.attemptIdForTrials !== undefined && !this.store.isClosed()) {
          try {
            this.store.recordTrials(args.attemptIdForTrials, [trial]);
          } catch {
            // Ignore during shutdown.
          }
        }
      },
    });

    const evalWallMs = Math.max(0, Math.round(this.now() - evalT0));
    const evalElapsedMs = Math.max(evalWallMs, Math.round(evalRes.durationMs));
    if (!this.store.isClosed()) {
      this.store.recordProgress({ deltaElapsedMs: evalElapsedMs });
    }

    if (this.stopRequested || evalRes.status === "aborted") {
      return {
        ok: false,
        aborted: true,
        evalResult: evalRes,
        verifierCostUsd: 0,
        durationMs: evalElapsedMs,
        reason: "Aborted during clean-build verification",
      };
    }

    if (evalRes.status !== "kept") {
      return {
        ok: false,
        aborted: false,
        evalResult: evalRes,
        verifierCostUsd: 0,
        durationMs: evalElapsedMs,
        reason: `Clean-build / held-out verification failed (${evalRes.status}): ${evalRes.summary}`,
      };
    }

    // Final landing audit via fresh-context sherpa-verifier (RFC-001 §5.4).
    const relGain =
      evalRes.comparison?.relativeDelta ??
      computeRelativeGainFromBaseline(
        run.baselineMetric,
        run.incumbentMetric,
        run.contract.metric.direction,
      );

    if (shouldRunDeepVerifier({ relativeGain: relGain, isFinalLanding: true })) {
      const audit = await this.runVerifierAudit({
        run,
        reasonForAudit: "final_landing",
        baseSha: run.baseSha,
        candidateSha,
        relativeGain: relGain,
        candidateMetric: evalRes.comparison?.medianB,
        hypothesis: args.hypothesis,
        heldout: evalRes.heldout,
        nodeId: `verify-final-${args.nodeIdSuffix}`,
        signal,
      });

      const totalMs = evalElapsedMs + audit.durationMs;
      if (this.stopRequested || audit.aborted) {
        return {
          ok: false,
          aborted: true,
          evalResult: evalRes,
          verifierCostUsd: audit.costUsd,
          durationMs: totalMs,
          reason: "Aborted during final sherpa-verifier audit",
        };
      }

      if (!audit.ok || !audit.record) {
        return {
          ok: false,
          aborted: false,
          evalResult: evalRes,
          verifierCostUsd: audit.costUsd,
          durationMs: totalMs,
          reason: `Final sherpa-verifier audit failed: ${audit.error ?? "unknown error"}`,
        };
      }

      if (audit.record.verdict === "reject_cheat") {
        return {
          ok: false,
          aborted: false,
          evalResult: evalRes,
          verifierAudit: audit.record,
          verifierCostUsd: audit.costUsd,
          durationMs: totalMs,
          reason: `Final sherpa-verifier rejected candidate: ${audit.record.reason}`,
        };
      }

      return {
        ok: true,
        aborted: false,
        evalResult: evalRes,
        verifierAudit: audit.record,
        verifierCostUsd: audit.costUsd,
        durationMs: totalMs,
        reason: "Clean build, full tests, held-out, and final verifier passed",
      };
    }

    return {
      ok: true,
      aborted: false,
      evalResult: evalRes,
      verifierCostUsd: 0,
      durationMs: evalElapsedMs,
      reason: "Clean build, full tests, and held-out passed",
    };
  }

  private async finalizeAndComplete(
    reason: FinalizeReason | "manual" | "recovered",
    runSimplifyAndProve: boolean,
  ): Promise<void> {
    let run = this.requireRun();
    this.activeAttempt = undefined;

    // 0%-gain run: no Simplify & Prove required.
    if (run.incumbentSha === run.baseSha) {
      this.finalization = {
        reason,
        simplifyAttempted: false,
        simplifiedAccepted: false,
        finalWinnerSha: run.baseSha,
        cleanBuildVerified: false,
        fullTestsPassed: true,
        heldoutVerified: false,
        fallbackUsed: false,
        notes: [
          `Stopped early (${reason}) with 0% gain over baseline; preserved diagnostic report.`,
        ],
      };
      this.store.updateRunStatus("completed");
      await this.slotPool.cleanupSlots();

      this.phase = "completed";
      this.finishReason = reason;
      this.lastMessage = `Completed (${reason}) with 0% gain`;
      const finalRun = this.requireRun();
      this.emitMilestone(
        "finalize",
        `Finalized run ${this.runId} (${reason}): 0% gain (spent $${finalRun.spentUsd.toFixed(2)}/${finalRun.budget.maxBudgetUsd.toFixed(2)})`,
        {
          metricValue: finalRun.incumbentMetric,
          relativeGain: 0,
          spentUsd: finalRun.spentUsd,
        },
      );
      this.emitUpdate();
      this.emitWakeup("completed", reason);
      return;
    }

    // Winner exists: transition to `verifying_final` and run Simplify & Prove + Clean-Build proof.
    this.store.updateRunStatus("verifying_final");
    run = this.requireRun();

    const preSimplifyWinnerSha = run.incumbentSha;
    const ac = new AbortController();
    this.activeAbortController = ac;

    const notes: string[] = [];
    let simplifyAttempted = false;
    let simplifiedAccepted = false;
    let simplifyComparison: PairedComparisonResult | undefined;
    let finalWinnerSha = preSimplifyWinnerSha;
    let finalEval: CandidateEvaluationResult | undefined;
    let finalVerifierAudit: VerifierAuditRecord | undefined;
    let cleanBuildVerified = false;
    let fullTestsPassed = false;
    let heldoutVerified = false;
    let heldoutPassed: boolean | undefined;
    let fallbackUsed = false;

    // -----------------------------------------------------------------------
    // Step A: 1-shot Simplify & Prove (deep climber on base..winner)
    // -----------------------------------------------------------------------
    if (runSimplifyAndProve && this.enableSimplifyAndProve) {
      simplifyAttempted = true;
      this.phase = "simplifying";
      this.lastMessage = "Running final Simplify & Prove pass";
      this.emitUpdate();

      await this.cleanBuildResetSlot("b", preSimplifyWinnerSha, run.contract);
      if (this.stopRequested) {
        return;
      }

      const diffSummary = await getGitDiffStat(
        this.repoRoot,
        run.baseSha,
        preSimplifyWinnerSha,
      );
      const fullDiffBounded = await getGitDiffPatch(
        this.repoRoot,
        run.baseSha,
        preSimplifyWinnerSha,
        DEFAULT_FULL_DIFF_MAX_CHARS,
      );

      const simplifyPrompt = buildSimplifyPrompt(this.immutablePrefix, {
        baseSha: run.baseSha,
        winnerSha: preSimplifyWinnerSha,
        incumbentMetric: run.incumbentMetric,
        baselineMetric: run.baselineMetric,
        diffSummary,
        fullDiffBounded,
        metricName: run.contract.metric.name,
        metricUnit: run.contract.metric.unit,
        metricDirection: run.contract.metric.direction,
      });

      const simplifyAttempt = this.store.createAttempt({
        parentCheckpointSha: preSimplifyWinnerSha,
        tier: "deep",
        status: "running",
        summary: "Simplify & Prove pass",
      });

      const deepModel = resolveRoleModel(
        this.deps.models,
        "sherpa-climber",
        "deep",
      );
      const simplifyT0 = this.now();
      const simplifyRes = await this.deps.runner.run<ClimberOutput>({
        role: "sherpa-climber",
        cwd: this.slotPool.slotB,
        prompt: simplifyPrompt,
        model: deepModel,
        timeoutMs: this.climberTimeoutMs,
        stallTimeoutMs: this.climberStallTimeoutMs,
        // SAFETY INVARIANT: NEVER set toolBudget on writer sherpa-climber.
        structuredSchema: CLIMBER_OUTPUT_SCHEMA,
        signal: ac.signal,
        ownerRunId: this.runId,
        nodeId: `simplify-${simplifyAttempt.id}`,
      });

      const simplifyWallMs = Math.max(0, Math.round(this.now() - simplifyT0));
      const simplifyElapsedMs = Math.max(
        simplifyWallMs,
        Math.round(simplifyRes.durationMs),
      );
      const simplifyCostUsd = Math.max(0, simplifyRes.costUsd);

      if (!this.store.isClosed()) {
        this.store.updateAttempt(simplifyAttempt.id, {
          costUsd: simplifyCostUsd,
          durationMs: simplifyElapsedMs,
        });
        this.store.recordProgress({
          deltaUsd: simplifyCostUsd,
          deltaElapsedMs: simplifyElapsedMs,
        });
      }

      if (this.stopRequested || simplifyRes.aborted) {
        if (!this.store.isClosed()) {
          this.store.completeAttempt(simplifyAttempt.id, {
            status: "aborted",
            costUsd: simplifyCostUsd,
            durationMs: simplifyElapsedMs,
            summary: "Aborted during Simplify & Prove",
          });
        }
        return;
      }

      let simplifyHyp: AtomicHypothesis | undefined;
      if (simplifyRes.structured !== undefined) {
        const valid = validateAtomicHypothesis(simplifyRes.structured);
        if (valid.ok) {
          simplifyHyp = valid.value;
        }
      }

      if (!simplifyRes.ok) {
        const msg =
          simplifyRes.error ?? "Simplify & Prove climber failed";
        notes.push(`${msg}; keeping pre-simplification winner.`);
        this.store.completeAttempt(simplifyAttempt.id, {
          status: "failed",
          ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
          failureType: "build_test_failure",
          costUsd: simplifyCostUsd,
          durationMs: simplifyElapsedMs,
          summary: `Simplify & Prove failed: ${msg}`,
        });
      } else {
        const deltaIntegrity = await checkDiffIntegrity(
          this.slotPool.slotB,
          preSimplifyWinnerSha,
          run.contract,
        );
        const isNoOp =
          !deltaIntegrity.ok &&
          deltaIntegrity.violations.every((v) => v.kind === "empty_diff");

        if (isNoOp) {
          notes.push(
            "Simplify & Prove made no changes; verifying pre-simplification winner cleanly.",
          );
          this.store.completeAttempt(simplifyAttempt.id, {
            status: "discarded",
            ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
            failureType: "noise",
            costUsd: simplifyCostUsd,
            durationMs: simplifyElapsedMs,
            summary: "Simplify & Prove: no simplifications needed (empty diff)",
          });
        } else if (!deltaIntegrity.ok) {
          notes.push(
            `Simplify & Prove violated integrity (${deltaIntegrity.summary}); keeping pre-simplification winner.`,
          );
          this.store.completeAttempt(simplifyAttempt.id, {
            status: "rejected_cheat",
            ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
            verifier: {
              verdict: "reject_cheat",
              reason: deltaIntegrity.summary,
            },
            costUsd: simplifyCostUsd,
            durationMs: simplifyElapsedMs,
            summary: `Simplify & Prove integrity violation: ${deltaIntegrity.summary}`,
          });
        } else {
          const baseIntegrity = await checkDiffIntegrity(
            this.slotPool.slotB,
            run.baseSha,
            run.contract,
          );
          if (!baseIntegrity.ok) {
            notes.push(
              `Simplify & Prove reverted all changes or violated base contract (${baseIntegrity.summary}); keeping pre-simplification winner.`,
            );
            this.store.completeAttempt(simplifyAttempt.id, {
              status: "discarded",
              ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
              failureType: "valid_regression",
              costUsd: simplifyCostUsd,
              durationMs: simplifyElapsedMs,
              summary: `Simplify & Prove invalid vs base: ${baseIntegrity.summary}`,
            });
          } else {
            const committed = await commitSlotCandidate(
              this.slotPool.slotB,
              `sherpa(simplify-${simplifyAttempt.id}): simplify and prove`,
              { excludePaths: run.contract.cacheAllowlist },
            );
            const simplifiedSha = committed.commitSha;

            // Prove simplified candidate with clean build + full tests + paired A/B vs pre-simplification winner.
            this.phase = "final_verifying";
            this.lastMessage =
              "Verifying simplified candidate (clean build + full tests + A/B vs pre-simplify winner)";
            this.emitUpdate();

            await this.cleanBuildResetSlot("a", preSimplifyWinnerSha, run.contract);
            await this.cleanBuildResetSlot("b", simplifiedSha, run.contract);

            const abVsWinnerT0 = this.now();
            const abVsWinner = await this.evalGate.evaluateCandidate({
              slotADir: this.slotPool.slotA,
              slotBDir: this.slotPool.slotB,
              baseSha: run.baseSha,
              incumbentSha: preSimplifyWinnerSha,
              contract: run.contract,
              heldoutConfig: this.heldoutConfig,
              baselineTrialMs: run.calibration.trialDurationMs,
              baselineCv: run.calibration.cv,
              goldenDigest: run.calibration.goldenDigest,
              goldenValue: this.goldenValue,
              scheduleSeed:
                this.deps.scheduleSeed !== undefined
                  ? `${String(this.deps.scheduleSeed)}:simplify-vs-winner`
                  : undefined,
              signal: ac.signal,
              onTrial: (trial) => {
                if (!this.store.isClosed()) {
                  try {
                    this.store.recordTrials(simplifyAttempt.id, [trial]);
                  } catch {
                    // Ignore during shutdown.
                  }
                }
              },
            });

            const abWallMs = Math.max(0, Math.round(this.now() - abVsWinnerT0));
            const abElapsedMs = Math.max(
              abWallMs,
              Math.round(abVsWinner.durationMs),
            );
            if (!this.store.isClosed()) {
              this.store.recordProgress({ deltaElapsedMs: abElapsedMs });
            }

            if (this.stopRequested || abVsWinner.status === "aborted") {
              if (!this.store.isClosed()) {
                this.store.completeAttempt(simplifyAttempt.id, {
                  status: "aborted",
                  candidateSha: simplifiedSha,
                  ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
                  costUsd: simplifyCostUsd,
                  durationMs: simplifyElapsedMs + abElapsedMs,
                  summary: "Aborted while proving Simplify & Prove",
                });
              }
              return;
            }

            simplifyComparison = abVsWinner.comparison;

            if (!didSimplifyPreserveMetric(abVsWinner)) {
              const reasonMsg = `Simplify & Prove failed tests or regressed vs pre-simplification winner (${abVsWinner.summary}); keeping pre-simplification winner.`;
              notes.push(reasonMsg);
              const failStatus =
                abVsWinner.status === "rejected_cheat"
                  ? "rejected_cheat"
                  : abVsWinner.status === "failed"
                    ? "failed"
                    : "discarded";
              this.store.completeAttempt(simplifyAttempt.id, {
                status: failStatus,
                candidateSha: simplifiedSha,
                ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
                ...(abVsWinner.diffHunkHash
                  ? { diffHunkHash: abVsWinner.diffHunkHash }
                  : {}),
                ...(failStatus !== "rejected_cheat"
                  ? {
                      failureType: classifyFailureType({
                        failureType: abVsWinner.failureType,
                        status: abVsWinner.status,
                        failedStage: abVsWinner.failedStage,
                        comparison: abVsWinner.comparison,
                        summary: abVsWinner.summary,
                      }),
                    }
                  : {}),
                ...(abVsWinner.comparison
                  ? { comparison: abVsWinner.comparison }
                  : {}),
                costUsd: simplifyCostUsd,
                durationMs: simplifyElapsedMs + abElapsedMs,
                summary: reasonMsg,
              });
            } else {
              // Now prove simplified candidate against baseline with clean build + held-out + final verifier!
              const proof = await this.verifyCandidateCleanBuildAndAudit({
                run,
                candidateSha: simplifiedSha,
                attemptIdForTrials: simplifyAttempt.id,
                hypothesis: simplifyHyp,
                nodeIdSuffix: `simplify-${simplifyAttempt.id}`,
                signal: ac.signal,
              });

              if (this.stopRequested || proof.aborted) {
                if (!this.store.isClosed()) {
                  this.store.completeAttempt(simplifyAttempt.id, {
                    status: "aborted",
                    candidateSha: simplifiedSha,
                    ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
                    costUsd: simplifyCostUsd + proof.verifierCostUsd,
                    durationMs:
                      simplifyElapsedMs + abElapsedMs + proof.durationMs,
                    summary: "Aborted during simplified final proof",
                  });
                }
                return;
              }

              if (!proof.ok || !proof.evalResult) {
                notes.push(
                  `Simplify & Prove rejected during final clean-build/held-out/verifier check (${proof.reason}); keeping pre-simplification winner.`,
                );
                const isCheat =
                  proof.verifierAudit?.verdict === "reject_cheat" ||
                  proof.evalResult?.status === "rejected_cheat";
                this.store.completeAttempt(simplifyAttempt.id, {
                  status: isCheat ? "rejected_cheat" : "discarded",
                  candidateSha: simplifiedSha,
                  ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
                  ...(!isCheat ? { failureType: "valid_regression" } : {}),
                  ...(proof.evalResult?.comparison
                    ? { comparison: proof.evalResult.comparison }
                    : {}),
                  ...(proof.verifierAudit
                    ? { verifier: proof.verifierAudit }
                    : {}),
                  costUsd: simplifyCostUsd + proof.verifierCostUsd,
                  durationMs:
                    simplifyElapsedMs + abElapsedMs + proof.durationMs,
                  summary: proof.reason,
                });
              } else {
                // Simplified winner is fully verified!
                simplifiedAccepted = true;
                finalWinnerSha = simplifiedSha;
                finalEval = proof.evalResult;
                finalVerifierAudit = proof.verifierAudit;
                cleanBuildVerified = true;
                fullTestsPassed = true;
                heldoutVerified = Boolean(proof.evalResult.heldout?.executed);
                heldoutPassed = proof.evalResult.heldout?.passed;

                const simplifiedMetric =
                  proof.evalResult.comparison?.medianB ??
                  abVsWinner.comparison?.medianB ??
                  run.incumbentMetric;
                const simplifiedGain = computeRelativeGainFromBaseline(
                  run.baselineMetric,
                  simplifiedMetric,
                  run.contract.metric.direction,
                );
                const simplifiedDiffStat = await getGitDiffStat(
                  this.repoRoot,
                  run.baseSha,
                  simplifiedSha,
                );
                const cpRef = await pinCheckpointRef(
                  this.repoRoot,
                  this.runId,
                  simplifyAttempt.id,
                  simplifiedSha,
                );
                this.store.recordCheckpoint({
                  attemptId: simplifyAttempt.id,
                  commitSha: simplifiedSha,
                  gitRef: cpRef.ref,
                  metricValue: simplifiedMetric,
                  relativeGain: simplifiedGain,
                  ...(proof.evalResult.phaseDiagnostics !== undefined
                    ? { diagnostics: proof.evalResult.phaseDiagnostics }
                    : {}),
                  ...(simplifiedDiffStat
                    ? { diffSummary: simplifiedDiffStat }
                    : {}),
                  isIncumbent: true,
                });
                await this.pruneExcessCheckpoints();
                await this.slotPool.promoteCandidateToIncumbent(simplifiedSha, {
                  cacheAllowlist: run.contract.cacheAllowlist,
                });

                this.store.completeAttempt(simplifyAttempt.id, {
                  status: "kept",
                  candidateSha: simplifiedSha,
                  ...(simplifyHyp ? { hypothesis: simplifyHyp } : {}),
                  ...(proof.evalResult.diffHunkHash
                    ? { diffHunkHash: proof.evalResult.diffHunkHash }
                    : {}),
                  ...(proof.evalResult.comparison
                    ? { comparison: proof.evalResult.comparison }
                    : {}),
                  ...(proof.verifierAudit
                    ? { verifier: proof.verifierAudit }
                    : {}),
                  costUsd: simplifyCostUsd + proof.verifierCostUsd,
                  durationMs:
                    simplifyElapsedMs + abElapsedMs + proof.durationMs,
                  summary: `Simplify & Prove accepted: ${proof.evalResult.summary}`,
                });
                notes.push(
                  "Simplify & Prove succeeded and passed clean-build, full tests, held-out, and final verifier audit.",
                );
              }
            }
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Step B: Fallback / Pre-Simplification Winner Clean-Build + Held-Out + Final Verifier
    //         (Guarantees we NEVER land unverified code!)
    // -----------------------------------------------------------------------
    if (!simplifiedAccepted) {
      fallbackUsed = simplifyAttempted;
      this.phase = "final_verifying";
      this.lastMessage =
        "Running final clean-build, held-out, and verifier audit on winner";
      this.emitUpdate();

      // Build ordered candidate checkpoints to verify (incumbent first, then top retained fallbacks).
      const candidateQueue: Array<{
        readonly sha: string;
        readonly attemptId?: number;
      }> = [{ sha: preSimplifyWinnerSha }];
      for (const cp of this.store.getTopCheckpoints(
        DEFAULT_TOP_CHECKPOINTS_LIMIT,
      )) {
        if (
          cp.commitSha !== preSimplifyWinnerSha &&
          cp.commitSha !== run.baseSha &&
          !candidateQueue.some((c) => c.sha === cp.commitSha)
        ) {
          candidateQueue.push({ sha: cp.commitSha, attemptId: cp.attemptId });
        }
      }

      let verifiedCandidate = false;
      for (let idx = 0; idx < candidateQueue.length; idx += 1) {
        const candidate = candidateQueue[idx]!;
        const attemptForSha = this.store
          .listAttempts()
          .find((a) => a.candidateSha === candidate.sha);

        const proof = await this.verifyCandidateCleanBuildAndAudit({
          run,
          candidateSha: candidate.sha,
          attemptIdForTrials: attemptForSha?.id,
          hypothesis: attemptForSha?.hypothesis,
          nodeIdSuffix: `winner-${idx}`,
          signal: ac.signal,
        });

        if (this.stopRequested || proof.aborted) {
          return;
        }

        if (proof.ok && proof.evalResult) {
          verifiedCandidate = true;
          finalWinnerSha = candidate.sha;
          finalEval = proof.evalResult;
          finalVerifierAudit = proof.verifierAudit;
          cleanBuildVerified = true;
          fullTestsPassed = true;
          heldoutVerified = Boolean(proof.evalResult.heldout?.executed);
          heldoutPassed = proof.evalResult.heldout?.passed;

          const verifiedMetric =
            proof.evalResult.comparison?.medianB ?? run.incumbentMetric;
          if (candidate.sha !== run.incumbentSha) {
            this.store.setIncumbentCheckpoint(candidate.sha, verifiedMetric);
          }

          if (attemptForSha && proof.verifierAudit) {
            this.store.updateAttempt(attemptForSha.id, {
              verifier: proof.verifierAudit,
            });
          }

          notes.push(
            `Verified winner ${candidate.sha.slice(0, 8)} via clean build, full tests${
              heldoutVerified ? ", external held-out" : ""
            }, and final verifier (${proof.verifierAudit?.verdict ?? "ok"}).`,
          );
          break;
        } else {
          notes.push(
            `Candidate ${candidate.sha.slice(0, 8)} failed final verification: ${proof.reason}`,
          );
          const removal = this.store.removeCheckpointsBySha(candidate.sha);
          for (const ref of removal.removedRefs) {
            await gitExec(this.repoRoot, ["update-ref", "-d", ref], {
              allowFailure: true,
            });
          }
          if (attemptForSha && proof.verifierAudit?.verdict === "reject_cheat") {
            this.store.updateAttempt(attemptForSha.id, {
              status: "rejected_cheat",
              verifier: proof.verifierAudit,
              summary: proof.reason,
            });
          }
        }
      }

      // If NO winning candidate survived final verification, safely revert incumbent to baseSha!
      if (!verifiedCandidate) {
        finalWinnerSha = run.baseSha;
        cleanBuildVerified = false;
        fullTestsPassed = false;
        const restoredBase = this.store.setIncumbentCheckpoint(
          run.baseSha,
          run.baselineMetric,
        );
        if (!restoredBase) {
          this.store.recordCheckpoint({
            attemptId: 0,
            commitSha: run.baseSha,
            gitRef: sherpaBaseRef(this.runId),
            metricValue: run.baselineMetric,
            relativeGain: 0,
            ...(run.calibration.phaseDiagnostics !== undefined
              ? { diagnostics: run.calibration.phaseDiagnostics }
              : {}),
            isIncumbent: true,
          });
        }
        notes.push(
          "No winning checkpoint passed final clean-build + held-out + verifier verification; reverted incumbent to base commit to avoid landing unverified code.",
        );
      }
    }

    this.finalization = {
      reason,
      simplifyAttempted,
      simplifiedAccepted,
      finalWinnerSha,
      cleanBuildVerified,
      fullTestsPassed,
      heldoutVerified,
      ...(heldoutPassed !== undefined ? { heldoutPassed } : {}),
      ...(finalVerifierAudit ? { verifierAudit: finalVerifierAudit } : {}),
      ...(finalEval?.comparison ? { finalComparison: finalEval.comparison } : {}),
      ...(simplifyComparison ? { simplifyComparison } : {}),
      fallbackUsed,
      notes,
    };

    this.store.updateRunStatus("completed");
    await this.slotPool.cleanupSlots();

    const completedRun = this.requireRun();
    const totalGain = computeRelativeGainFromBaseline(
      completedRun.baselineMetric,
      completedRun.incumbentMetric,
      completedRun.contract.metric.direction,
    );
    const pctStr = formatDirectionalDeltaPct(
      totalGain,
      completedRun.contract.metric.direction,
    );

    this.phase = "completed";
    this.finishReason = reason;
    this.lastMessage =
      completedRun.incumbentSha !== completedRun.baseSha
        ? `Completed (${reason}): verified winner ${formatMetricValue(
            completedRun.incumbentMetric,
            completedRun.contract.metric.unit,
          )} (${pctStr})`
        : `Completed (${reason}) with 0% verified gain`;

    this.emitMilestone(
      "finalize",
      `Finalized run ${this.runId} (${reason}): ${
        completedRun.incumbentSha !== completedRun.baseSha
          ? `${formatMetricValue(
              completedRun.incumbentMetric,
              completedRun.contract.metric.unit,
            )} (${pctStr} vs baseline${simplifiedAccepted ? ", simplified" : ""})`
          : "0% verified gain"
      }`,
      {
        metricValue: completedRun.incumbentMetric,
        relativeGain: totalGain,
        spentUsd: completedRun.spentUsd,
        details: {
          finalWinnerSha,
          simplifiedAccepted,
          cleanBuildVerified,
          heldoutVerified,
          heldoutPassed,
          verifierVerdict: finalVerifierAudit?.verdict,
        },
      },
    );
    this.emitUpdate();
    this.emitWakeup("completed", reason);
  }

  // -------------------------------------------------------------------------
  // Internal Utilities & Event Emission
  // -------------------------------------------------------------------------

  private requireRun(): RunRecord {
    const run = this.store.getRun();
    if (!run) {
      throw new Error(`Run "${this.runId}" not found in store`);
    }
    return run;
  }

  private emitUpdate(): void {
    if (!this.deps.onUpdate || this.store.isClosed()) {
      return;
    }
    safeCallObserver(this.deps.onUpdate, this.getSnapshot());
  }

  private emitMilestone(
    kind: MilestoneKind,
    message: string,
    extra?: {
      readonly attemptId?: number;
      readonly metricValue?: number;
      readonly relativeGain?: number;
      readonly spentUsd?: number;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ): void {
    if (!this.deps.onMilestone) {
      return;
    }
    const event: MilestoneEvent = {
      kind,
      runId: this.runId,
      timestamp: new Date(this.now()).toISOString(),
      message,
      ...(extra?.attemptId !== undefined ? { attemptId: extra.attemptId } : {}),
      ...(extra?.metricValue !== undefined
        ? { metricValue: extra.metricValue }
        : {}),
      ...(extra?.relativeGain !== undefined
        ? { relativeGain: extra.relativeGain }
        : {}),
      ...(extra?.spentUsd !== undefined ? { spentUsd: extra.spentUsd } : {}),
      ...(extra?.details !== undefined ? { details: extra.details } : {}),
    };
    safeCallObserver(this.deps.onMilestone, event);
  }

  private emitWakeup(kind: WakeupKind, reason: string): void {
    if (
      !this.deps.onWakeup ||
      this.deps.suppressWakeups === true ||
      this.syncWaitersCount > 0 ||
      this.store.isClosed()
    ) {
      return;
    }
    const snapshot = this.getSnapshot();
    const report =
      kind === "completed" || kind === "paused"
        ? generateMorningReport(snapshot, this.store)
        : undefined;

    safeCallObserver(this.deps.onWakeup, {
      kind,
      runId: this.runId,
      status: snapshot.status,
      reason,
      timestamp: new Date(this.now()).toISOString(),
      snapshot,
      ...(report ? { report } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// Morning Report Generator (RFC-001 §3.4)
// ---------------------------------------------------------------------------

function buildPhaseBreakdown(
  diagnostics?: Readonly<Record<string, number>>,
): MorningReportPhaseEntry[] {
  if (!diagnostics) {
    return [];
  }
  const entries = Object.entries(diagnostics)
    .filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms))
    .sort(([aName, aVal], [bName, bVal]) =>
      bVal !== aVal ? bVal - aVal : aName.localeCompare(bName),
    );
  const total = entries.reduce((sum, [, ms]) => sum + Math.max(0, ms), 0);
  return entries.map(([phase, ms]) => ({
    phase,
    ms,
    sharePercent: total > 0 ? (Math.max(0, ms) / total) * 100 : 0,
  }));
}

function formatHypothesisBrief(
  attemptId: number,
  hypothesis: AtomicHypothesis | undefined,
  summary: string,
): string {
  if (hypothesis) {
    return `#${attemptId} (${hypothesis.targetHotspot} | ${hypothesis.singleMechanism}): ${summary}`;
  }
  return `#${attemptId}: ${summary}`;
}

function formatComparisonCi(
  comparison: PairedComparisonResult,
  direction: MetricDirection,
): string {
  const lowPct = formatDirectionalDeltaPct(comparison.ci95Low, direction);
  const highPct = formatDirectionalDeltaPct(comparison.ci95High, direction);
  const orderedRange =
    direction === "lower" ? `[${highPct}, ${lowPct}]` : `[${lowPct}, ${highPct}]`;
  return `95% CI ${orderedRange}, p=${comparison.signFlipPValue.toFixed(5)}, K=${comparison.pairCount} pairs (noise floor ${(comparison.noiseFloor * 100).toFixed(2)}%)`;
}

/**
 * Generates a crisp structured Morning Report (RFC-001 §3.4):
 * - When a verified winner exists: 1 merge-ready recommendation with exact A/B
 *   confidence interval, clean-build/held-out/verifier status, and a 1-line
 *   footnote for any non-dominant runner-up checkpoint.
 * - When 0% gain was found: baseline phase breakdown, disproved hypotheses so
 *   the user never repeats them, and structural notes explaining boundary unlocks.
 */
export function generateMorningReport(
  snapshot: ControllerSnapshot,
  store: SherpaStore,
): MorningReport {
  const run = store.getRun();
  const ledger = store.getLedgerSummary();
  const topCheckpoints = store.getTopCheckpoints(DEFAULT_TOP_CHECKPOINTS_LIMIT);
  const incumbentCp = store.getIncumbentCheckpoint();
  const attempts = store.listAttempts();

  const hasWinner = snapshot.incumbentSha !== snapshot.baseSha;
  const relativeGain = snapshot.relativeGainFromBaseline;
  const pctStr = formatDirectionalDeltaPct(
    relativeGain,
    snapshot.metricDirection,
  );

  // Resolve authoritative winning comparison (prefer final clean-build comparison).
  const winnerAttempt = attempts
    .slice()
    .reverse()
    .find(
      (a) =>
        a.status === "kept" &&
        a.candidateSha === snapshot.incumbentSha &&
        a.comparison !== undefined,
    );
  const winnerComparison =
    snapshot.finalization?.finalComparison ?? winnerAttempt?.comparison;

  const winnerCp =
    topCheckpoints.find((cp) => cp.commitSha === snapshot.incumbentSha) ??
    (incumbentCp && incumbentCp.commitSha !== snapshot.baseSha
      ? incumbentCp
      : undefined);

  // Runner-up checkpoints tucked into a concise 1-line footnote.
  const runnerUps: MorningReportRunnerUp[] = topCheckpoints
    .filter(
      (cp) =>
        cp.commitSha !== snapshot.incumbentSha &&
        cp.commitSha !== snapshot.baseSha,
    )
    .map((cp) => {
      const cpPct = formatDirectionalDeltaPct(
        cp.relativeGain,
        snapshot.metricDirection,
      );
      return {
        attemptId: cp.attemptId,
        commitSha: cp.commitSha,
        gitRef: cp.gitRef,
        metricValue: cp.metricValue,
        relativeGain: cp.relativeGain,
        ...(cp.diffSummary ? { diffSummary: cp.diffSummary } : {}),
        footnote: `say "compare" to inspect run #${cp.attemptId} (${cpPct})`,
      };
    });

  const runnerUpFootnote =
    runnerUps.length > 0 ? `Runner-up: ${runnerUps[0]!.footnote}` : undefined;

  const baselinePhaseBreakdown = buildPhaseBreakdown(
    run?.calibration.phaseDiagnostics ?? incumbentCp?.diagnostics,
  );

  const provenWins = ledger.provenWins.map((w) => {
    const delta =
      w.relativeDelta !== undefined
        ? ` (${formatDirectionalDeltaPct(w.relativeDelta, snapshot.metricDirection)})`
        : "";
    return `${formatHypothesisBrief(w.attemptId, w.hypothesis, w.summary)}${delta}`;
  });

  const disprovedHypotheses = [
    ...ledger.validRegressions.map((r) =>
      formatHypothesisBrief(r.attemptId, r.hypothesis, r.summary),
    ),
    ...ledger.noiseInconclusive.map((n) =>
      formatHypothesisBrief(n.attemptId, n.hypothesis, n.summary),
    ),
  ];

  const buildTestFailures = ledger.buildTestFailures.map((f) =>
    formatHypothesisBrief(f.attemptId, f.hypothesis, f.summary),
  );

  const cheatRejections = ledger.cheatRejections.map((c) =>
    formatHypothesisBrief(c.attemptId, c.hypothesis, c.reason),
  );

  const structuralNotes: string[] = [...snapshot.advisorStructuralBlockers];
  if (run) {
    if (run.contract.lockedPaths.length > 0) {
      structuralNotes.push(
        `Locked paths could not be modified: ${run.contract.lockedPaths.join(", ")}.`,
      );
    }
    if (run.contract.editablePaths.length > 0) {
      structuralNotes.push(
        `Edits were scoped strictly to: ${run.contract.editablePaths.join(", ")}.`,
      );
    }
    if (run.contract.guardrails.allowNewDependencies !== true) {
      structuralNotes.push(
        "New dependencies were disallowed; algorithmic wins requiring external libraries or native bindings were out of scope.",
      );
    }
    if (run.contract.oracle.mode !== "tests-only") {
      structuralNotes.push(
        `Strict ${run.contract.oracle.mode} oracle enforced output invariance across inputs.`,
      );
    }
  }
  if (snapshot.finalization?.notes) {
    for (const note of snapshot.finalization.notes) {
      if (!structuralNotes.includes(note)) {
        structuralNotes.push(note);
      }
    }
  }

  const verification = snapshot.finalization
    ? {
        cleanBuildVerified: snapshot.finalization.cleanBuildVerified,
        fullTestsPassed: snapshot.finalization.fullTestsPassed,
        heldoutVerified: snapshot.finalization.heldoutVerified,
        ...(snapshot.finalization.heldoutPassed !== undefined
          ? { heldoutPassed: snapshot.finalization.heldoutPassed }
          : {}),
        ...(snapshot.finalization.verifierAudit
          ? {
              verifierVerdict: snapshot.finalization.verifierAudit.verdict,
              verifierReason: snapshot.finalization.verifierAudit.reason,
            }
          : {}),
        simplifiedAccepted: snapshot.finalization.simplifiedAccepted,
        fallbackUsed: snapshot.finalization.fallbackUsed,
      }
    : undefined;

  const baselineStr = formatMetricValue(
    snapshot.baselineMetric,
    snapshot.metricUnit,
  );
  const winnerStr = formatMetricValue(
    snapshot.incumbentMetric,
    snapshot.metricUnit,
  );

  const outcomeHeadline = hasWinner
    ? `Recommended winner: ${pctStr} ${snapshot.metricName} (${baselineStr} -> ${winnerStr})`
    : `No statistically significant improvement (0.0% gain; stopped at $${snapshot.usage.spentUsd.toFixed(2)}/$${snapshot.budget.maxBudgetUsd.toFixed(2)})`;

  const lines: string[] = [
    `# pi-sherpa Morning Report — ${snapshot.goal}`,
    "",
    `**Outcome:** ${outcomeHeadline}`,
    `- **Run:** \`${snapshot.runId}\` (${snapshot.status})`,
    `- **Attempts:** ${snapshot.usage.attemptsUsed} (${ledger.counts.kept} kept, ${ledger.counts.validRegressions} regressed, ${ledger.counts.buildTestFailures} build/test failed, ${ledger.counts.noiseInconclusive} noise, ${ledger.counts.cheatRejections} rejected anti-cheat)`,
    `- **Cost & Time:** $${snapshot.usage.spentUsd.toFixed(2)} / $${snapshot.budget.maxBudgetUsd.toFixed(2)} · ${(snapshot.usage.elapsedMs / 1000).toFixed(1)}s`,
  ];

  if (hasWinner) {
    lines.push(
      "",
      "## Recommended Winner",
      `- **Commit:** \`${snapshot.incumbentSha}\`${winnerCp ? ` (\`${winnerCp.gitRef}\`)` : ""}`,
      `- **Metric:** ${baselineStr} -> ${winnerStr} (${pctStr})`,
    );
    if (winnerComparison) {
      lines.push(
        `- **Statistical Proof:** ${formatComparisonCi(winnerComparison, snapshot.metricDirection)}`,
      );
    }
    if (verification) {
      const checks = [
        `clean build: ${verification.cleanBuildVerified ? "passed" : "not verified"}`,
        `full tests: ${verification.fullTestsPassed ? "passed" : "failed"}`,
        `held-out: ${
          verification.heldoutVerified
            ? verification.heldoutPassed
              ? "passed"
              : "failed"
            : "not configured"
        }`,
        `verifier: ${verification.verifierVerdict ?? "not run"}`,
      ];
      if (snapshot.finalization?.simplifyAttempted) {
        checks.push(
          `simplify & prove: ${
            verification.simplifiedAccepted
              ? "accepted"
              : "reverted to pre-simplification winner"
          }`,
        );
      }
      lines.push(`- **Verification:** ${checks.join(" · ")}`);
      if (
        verification.verifierVerdict === "flag_warning" &&
        verification.verifierReason
      ) {
        lines.push(`- **Verifier Warning:** ${verification.verifierReason}`);
      }
    }
    if (winnerCp?.diffSummary) {
      lines.push("", "### Diff Summary", "```text", winnerCp.diffSummary, "```");
    }
    if (provenWins.length > 0) {
      lines.push("", "### Proven Wins", ...provenWins.map((w) => `- ${w}`));
    }
    if (runnerUpFootnote) {
      lines.push("", `_${runnerUpFootnote}_`);
    }
  } else {
    lines.push("", "## Baseline Phase Breakdown");
    if (baselinePhaseBreakdown.length > 0) {
      for (const entry of baselinePhaseBreakdown) {
        lines.push(
          `- **${entry.phase}:** ${entry.ms.toFixed(1)} ms (${entry.sharePercent.toFixed(1)}%)`,
        );
      }
    } else {
      lines.push("- No `DIAG <phase>=<ms>` breakdown emitted by benchmark harness.");
    }

    lines.push("", "## Disproved Hypotheses");
    if (disprovedHypotheses.length > 0) {
      lines.push(...disprovedHypotheses.map((h) => `- ${h}`));
    } else {
      lines.push("- (none)");
    }

    if (buildTestFailures.length > 0) {
      lines.push(
        "",
        "## Build / Test Failures",
        ...buildTestFailures.map((f) => `- ${f}`),
      );
    }
    if (cheatRejections.length > 0) {
      lines.push(
        "",
        "## Anti-Cheat Rejections",
        ...cheatRejections.map((c) => `- ${c}`),
      );
    }

    lines.push("", "## Structural Notes & Unlock Boundaries");
    if (structuralNotes.length > 0) {
      lines.push(...structuralNotes.map((n) => `- ${n}`));
    } else {
      lines.push("- (none)");
    }
  }

  return {
    runId: snapshot.runId,
    goal: snapshot.goal,
    status: snapshot.status,
    hasWinner,
    outcomeHeadline,
    baselineMetric: snapshot.baselineMetric,
    winnerMetric: snapshot.incumbentMetric,
    metricName: snapshot.metricName,
    metricUnit: snapshot.metricUnit,
    metricDirection: snapshot.metricDirection,
    relativeGain,
    ...(hasWinner ? { winnerSha: snapshot.incumbentSha } : {}),
    ...(hasWinner && winnerCp ? { winnerRef: winnerCp.gitRef } : {}),
    ...(winnerComparison ? { winnerComparison } : {}),
    ...(verification ? { verification } : {}),
    ...(runnerUpFootnote ? { runnerUpFootnote } : {}),
    runnerUps,
    baselinePhaseBreakdown,
    provenWins,
    disprovedHypotheses,
    buildTestFailures,
    cheatRejections,
    structuralNotes,
    stats: {
      attemptsTotal: snapshot.usage.attemptsUsed,
      attemptsKept: ledger.counts.kept,
      spentUsd: snapshot.usage.spentUsd,
      elapsedMs: snapshot.usage.elapsedMs,
    },
    markdown: lines.join("\n"),
  };
}
