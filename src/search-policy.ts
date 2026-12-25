import {
  DEFAULT_RUN_BUDGET,
  type AttemptRecord,
  type AttemptStatus,
  type BudgetUsage,
  type ClimberTier,
  type FailureType,
  type PairedComparisonResult,
  type RunBudget,
} from "./types.ts";

/** Maximum orthogonal follow-up hypotheses that `deep` / `advisor` may queue (RFC-001 §5.1). */
export const MAX_QUEUED_FOLLOWUPS = 2;

/** Single-step relative improvement threshold triggering deep anti-cheat audit (RFC-001 §5.4). */
export const ANOMALOUS_JUMP_THRESHOLD = 0.20;

export type SearchPolicyMode = "fast" | "deep" | "queued_followup";

export type FinalizeReason =
  | "budget_exhausted"
  | "wall_clock_exhausted"
  | "max_attempts_reached"
  | "stalled_out";

export interface SearchPolicyState {
  readonly mode: SearchPolicyMode;
  readonly fastStalls: number;
  readonly deepStalls: number;
  /** Up to 2 orthogonal follow-up hypotheses queued by `deep` or `advisor`. */
  readonly queuedHypotheses: readonly string[];
  /** Optional Iter-0 roadmap optimization directions. */
  readonly roadmap?: readonly string[];
  /** Index into `roadmap` for the next unused direction during `fast` ascent. */
  readonly roadmapCursor?: number;
}

export type SearchDecision =
  | {
      readonly kind: "run_climber";
      readonly tier: ClimberTier;
      readonly assignedHint?: string;
      readonly consultAdvisor?: boolean;
    }
  | {
      readonly kind: "finalize";
      readonly reason: FinalizeReason;
      readonly runSimplifyAndProve: boolean;
    };

export interface DecideNextActionOptions {
  /** Whether an optional `sherpa-advisor` model is configured (i.e. not `"off"` / undefined). */
  readonly advisorEnabled?: boolean;
}

export interface SearchAttemptOutcome {
  readonly tier: ClimberTier;
  readonly status: AttemptStatus;
  /**
   * Optional orthogonal follow-up hypotheses proposed by a `deep` climber
   * (capped strictly at `MAX_QUEUED_FOLLOWUPS` = 2). Ignored on accepted wins
   * or `rejected_cheat` outcomes.
   */
  readonly followupHypotheses?: readonly string[];
}

export interface DeepVerifierTriggerInput {
  /** Relative improvement over incumbent (e.g. `0.25` for +25% gain). */
  readonly relativeGain: number;
  /** True during final landing verification prior to presenting/applying winner. */
  readonly isFinalLanding: boolean;
  /** Optional threshold override; defaults to `ANOMALOUS_JUMP_THRESHOLD` (0.20). */
  readonly anomalousJumpThreshold?: number;
}

export interface FailureClassificationInput {
  /** Optional pre-classified failure type (e.g. from `EvalGate`). */
  readonly failureType?: FailureType;
  /** Attempt status, if available. */
  readonly status?: AttemptStatus;
  /** Pipeline stage that failed, if available. */
  readonly failedStage?: string;
  readonly buildPassed?: boolean;
  readonly smokePassed?: boolean;
  readonly testsPassed?: boolean;
  readonly oraclePassed?: boolean;
  readonly timedOut?: boolean;
  readonly rssExceeded?: boolean;
  readonly stabilityAborted?: boolean;
  readonly stage1Screen?: {
    readonly pass: boolean;
    readonly relativeDelta?: number;
  };
  readonly comparison?: Pick<
    PairedComparisonResult,
    "accepted" | "relativeDelta" | "ci95Low" | "ci95High" | "signFlipPValue" | "noiseFloor" | "reason"
  >;
  readonly reason?: string;
  readonly summary?: string;
}

const NOISE_REASON_PATTERN =
  /\b(noise|noisy|inconclusive|quiet cpu|stability|within noise floor|statistically insignificant|borderline)\b/i;

const BUILD_TEST_REASON_PATTERN =
  /\b(build|compile|compiler|syntax|typecheck|tsc|test|tests|assert|assertion|crash|crashed|exception|timeout|timed out|oracle|exit code|exit=|failed to|integrity|locked|dependency|dependencies|empty diff|duplicate diff)\b/i;

const REGRESSION_REASON_PATTERN =
  /\b(regress|regression|slower|worse|flat|rss|memory limit|exceeded max rss|stage 1 screen)\b/i;

const BUILD_TEST_FAILED_STAGES = new Set<string>([
  "integrity",
  "build",
  "smoke",
  "full_tests",
  "climber",
]);

/**
 * Sanitize, deduplicate (case-insensitively), and strictly cap queued follow-up
 * hypotheses at `MAX_QUEUED_FOLLOWUPS` (2).
 */
export function normalizeFollowupHypotheses(
  hypotheses: readonly string[] | undefined,
  maxCount: number = MAX_QUEUED_FOLLOWUPS,
): readonly string[] {
  if (!hypotheses || hypotheses.length === 0) {
    return [];
  }
  const limit = Math.max(0, Math.min(maxCount, MAX_QUEUED_FOLLOWUPS));
  if (limit === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of hypotheses) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim().replace(/\s+/g, " ");
    if (trimmed.length === 0) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
    if (result.length >= limit) {
      break;
    }
  }
  return result;
}

/**
 * Create the initial deterministic search policy state starting on `fast` greedy ascent.
 */
export function createInitialSearchPolicyState(
  roadmap?: readonly string[],
): SearchPolicyState {
  const cleanedRoadmap = roadmap
    ?.map((item) => item.trim())
    .filter((item) => item.length > 0);

  return {
    mode: "fast",
    fastStalls: 0,
    deepStalls: 0,
    queuedHypotheses: [],
    ...(cleanedRoadmap && cleanedRoadmap.length > 0
      ? { roadmap: cleanedRoadmap, roadmapCursor: 0 }
      : {}),
  };
}

/**
 * Queue up to 2 orthogonal follow-up hypotheses (e.g. from `deep` climber or `sherpa-advisor`)
 * for focused `fast` runs before counting a deep escalation as stalled.
 */
export function enqueueFollowupHypotheses(
  state: SearchPolicyState,
  hypotheses: readonly string[],
): SearchPolicyState {
  const queued = normalizeFollowupHypotheses(hypotheses);
  if (queued.length === 0) {
    return state;
  }
  return {
    ...state,
    mode: "queued_followup",
    queuedHypotheses: queued,
  };
}

/**
 * Pure deterministic policy decision for Greedy + Diagnostic Escalation (RFC-001 §5.1).
 *
 * Priority order:
 * 1. Hard budget caps (`wall_clock_exhausted`, `budget_exhausted`, `max_attempts_reached`)
 * 2. Deep stall limit early-stop (`stalled_out`)
 * 3. Queued focused follow-ups (`tier: "fast"` with `assignedHint`)
 * 4. Deep escalation (`tier: "deep"`, optional `consultAdvisor` when `deepStalls > 0`)
 * 5. Default greedy `fast` ascent (with next unused `roadmap` hint if present)
 */
export function decideNextAction(
  state: SearchPolicyState,
  budget: RunBudget,
  usage: BudgetUsage,
  hasWinner: boolean,
  options?: DecideNextActionOptions,
): SearchDecision {
  const maxWallClockMs = budget.maxWallClockMs ?? DEFAULT_RUN_BUDGET.maxWallClockMs;
  const maxBudgetUsd = budget.maxBudgetUsd ?? DEFAULT_RUN_BUDGET.maxBudgetUsd;
  const maxAttempts = budget.maxAttempts ?? DEFAULT_RUN_BUDGET.maxAttempts;
  const fastStallLimit = budget.fastStallLimit ?? DEFAULT_RUN_BUDGET.fastStallLimit;
  const deepStallLimit = budget.deepStallLimit ?? DEFAULT_RUN_BUDGET.deepStallLimit;

  if (usage.elapsedMs >= maxWallClockMs) {
    return {
      kind: "finalize",
      reason: "wall_clock_exhausted",
      runSimplifyAndProve: Boolean(hasWinner),
    };
  }

  if (usage.spentUsd >= maxBudgetUsd) {
    return {
      kind: "finalize",
      reason: "budget_exhausted",
      runSimplifyAndProve: Boolean(hasWinner),
    };
  }

  if (usage.attemptsUsed >= maxAttempts) {
    return {
      kind: "finalize",
      reason: "max_attempts_reached",
      runSimplifyAndProve: Boolean(hasWinner),
    };
  }

  if (state.deepStalls >= deepStallLimit) {
    return {
      kind: "finalize",
      reason: "stalled_out",
      runSimplifyAndProve: Boolean(hasWinner),
    };
  }

  const normalizedQueued = normalizeFollowupHypotheses(state.queuedHypotheses);
  if (normalizedQueued.length > 0) {
    return {
      kind: "run_climber",
      tier: "fast",
      assignedHint: normalizedQueued[0],
      consultAdvisor: false,
    };
  }

  if (state.mode === "deep" || state.fastStalls >= fastStallLimit) {
    return {
      kind: "run_climber",
      tier: "deep",
      consultAdvisor: Boolean(options?.advisorEnabled && state.deepStalls > 0),
    };
  }

  const roadmap = state.roadmap;
  const cursor = state.roadmapCursor ?? 0;
  const roadmapHint =
    roadmap && cursor >= 0 && cursor < roadmap.length
      ? roadmap[cursor]?.trim()
      : undefined;

  return {
    kind: "run_climber",
    tier: "fast",
    ...(roadmapHint && roadmapHint.length > 0 ? { assignedHint: roadmapHint } : {}),
    consultAdvisor: false,
  };
}

/**
 * Pure deterministic state transition after a climber attempt completes.
 *
 * - `"aborted" | "running" | "evaluating"`: no state change (safe for crash/`/reload` recovery).
 * - `"kept"`: resets `fastStalls = 0` and `deepStalls = 0`, clears follow-up queue, returns to `"fast"`.
 * - `"discarded" | "failed" | "rejected_cheat"`:
 *   - While draining `queuedHypotheses`: consumes head; if queue empties without a win,
 *     counts as a `deepStall` (when escalated from deep) or `fastStall` (otherwise).
 *   - On `deep`: if non-cheat and follow-up hypotheses are provided, queues up to 2 for
 *     focused `fast` runs before counting as stalled; otherwise increments `deepStalls`.
 *   - On `fast`: increments `fastStalls` and escalates to `"deep"` when `fastStalls >= fastStallLimit`.
 */
export function recordAttemptOutcome(
  state: SearchPolicyState,
  outcome: SearchAttemptOutcome,
  budget: RunBudget = DEFAULT_RUN_BUDGET,
): SearchPolicyState {
  const fastStallLimit = budget.fastStallLimit ?? DEFAULT_RUN_BUDGET.fastStallLimit;

  if (
    outcome.status === "aborted" ||
    outcome.status === "running" ||
    outcome.status === "evaluating"
  ) {
    return state;
  }

  const hadRoadmap = state.roadmap !== undefined && state.roadmap.length > 0;
  const currentCursor = state.roadmapCursor ?? 0;
  const normalizedQueued = normalizeFollowupHypotheses(state.queuedHypotheses);
  const usedRoadmapHint =
    state.mode === "fast" &&
    normalizedQueued.length === 0 &&
    outcome.tier === "fast" &&
    hadRoadmap &&
    currentCursor < (state.roadmap?.length ?? 0);

  const nextCursor = usedRoadmapHint ? currentCursor + 1 : currentCursor;
  const roadmapFields = hadRoadmap
    ? { roadmap: state.roadmap, roadmapCursor: nextCursor }
    : {};

  // Any accepted win resets both stall counters, clears pending follow-ups, and returns to fast.
  if (outcome.status === "kept") {
    return {
      mode: "fast",
      fastStalls: 0,
      deepStalls: 0,
      queuedHypotheses: [],
      ...roadmapFields,
    };
  }

  // Draining queued follow-up hypotheses from deep/advisor before counting as stalled.
  if (normalizedQueued.length > 0 && outcome.tier === "fast") {
    const remaining = normalizedQueued.slice(1);
    if (remaining.length > 0) {
      return {
        mode: "queued_followup",
        fastStalls: state.fastStalls,
        deepStalls: state.deepStalls,
        queuedHypotheses: remaining,
        ...roadmapFields,
      };
    }

    // All queued follow-ups failed without producing a win.
    if (state.fastStalls >= fastStallLimit) {
      return {
        mode: "deep",
        fastStalls: state.fastStalls,
        deepStalls: state.deepStalls + 1,
        queuedHypotheses: [],
        ...roadmapFields,
      };
    }

    const nextFastStalls = state.fastStalls + 1;
    return {
      mode: nextFastStalls >= fastStallLimit ? "deep" : "fast",
      fastStalls: nextFastStalls,
      deepStalls: state.deepStalls,
      queuedHypotheses: [],
      ...roadmapFields,
    };
  }

  // Deep tier non-improving outcome.
  if (outcome.tier === "deep") {
    if (outcome.status !== "rejected_cheat") {
      const followups = normalizeFollowupHypotheses(outcome.followupHypotheses);
      if (followups.length > 0) {
        return {
          mode: "queued_followup",
          fastStalls: state.fastStalls,
          deepStalls: state.deepStalls,
          queuedHypotheses: followups,
          ...roadmapFields,
        };
      }
    }

    return {
      mode: "deep",
      fastStalls: state.fastStalls,
      deepStalls: state.deepStalls + 1,
      queuedHypotheses: [],
      ...roadmapFields,
    };
  }

  // Default fast tier non-improving outcome.
  const nextFastStalls = state.fastStalls + 1;
  return {
    mode: nextFastStalls >= fastStallLimit ? "deep" : "fast",
    fastStalls: nextFastStalls,
    deepStalls: state.deepStalls,
    queuedHypotheses: [],
    ...roadmapFields,
  };
}

/**
 * Reconstruct deterministic `SearchPolicyState` from persisted SQLite attempt records
 * (used on crash / `/reload` recovery).
 */
export function reconstructSearchPolicyState(
  attempts: readonly (Pick<AttemptRecord, "id" | "tier" | "status"> & {
    readonly followupHypotheses?: readonly string[];
  })[],
  budget: RunBudget = DEFAULT_RUN_BUDGET,
  roadmap?: readonly string[],
): SearchPolicyState {
  const ordered = [...attempts].sort((a, b) => a.id - b.id);
  let state = createInitialSearchPolicyState(roadmap);
  for (const attempt of ordered) {
    state = recordAttemptOutcome(
      state,
      {
        tier: attempt.tier,
        status: attempt.status,
        ...(attempt.followupHypotheses !== undefined
          ? { followupHypotheses: attempt.followupHypotheses }
          : {}),
      },
      budget,
    );
  }
  return state;
}

/**
 * Tiered anti-cheat verifier gate (RFC-001 §5.4).
 *
 * Returns `true` ONLY for anomalous single-step jumps (`relativeGain > 0.20`)
 * or final landing verification (`isFinalLanding === true`).
 */
export function shouldRunDeepVerifier(input: DeepVerifierTriggerInput): boolean {
  if (input.isFinalLanding === true) {
    return true;
  }
  const threshold = input.anomalousJumpThreshold ?? ANOMALOUS_JUMP_THRESHOLD;
  if (!Number.isFinite(input.relativeGain) || !Number.isFinite(threshold)) {
    return false;
  }
  return input.relativeGain > threshold;
}

/**
 * Deterministically classify non-accepted attempt outcomes into:
 * - `"valid_regression"`: built & passed tests/oracle, but slower/flat or violated RSS guardrail
 * - `"build_test_failure"`: compile/syntax/test/oracle/integrity failure, crash, or timeout
 * - `"noise"`: positive point estimate within noise floor / statistically inconclusive / noisy host
 */
export function classifyFailureType(
  outcome: FailureClassificationInput,
): FailureType {
  if (
    outcome.buildPassed === false ||
    outcome.smokePassed === false ||
    outcome.testsPassed === false ||
    outcome.oraclePassed === false ||
    outcome.timedOut === true
  ) {
    return "build_test_failure";
  }

  if (outcome.rssExceeded === true) {
    return "valid_regression";
  }

  if (outcome.stabilityAborted === true) {
    return "noise";
  }

  if (
    outcome.failedStage !== undefined &&
    BUILD_TEST_FAILED_STAGES.has(outcome.failedStage)
  ) {
    return "build_test_failure";
  }

  if (outcome.comparison !== undefined && !outcome.comparison.accepted) {
    if (!Number.isFinite(outcome.comparison.relativeDelta)) {
      return "build_test_failure";
    }
    return outcome.comparison.relativeDelta <= 0 ? "valid_regression" : "noise";
  }

  if (outcome.stage1Screen !== undefined && !outcome.stage1Screen.pass) {
    return "valid_regression";
  }

  if (
    outcome.failureType === "valid_regression" ||
    outcome.failureType === "build_test_failure" ||
    outcome.failureType === "noise"
  ) {
    return outcome.failureType;
  }

  if (outcome.status === "failed") {
    return "build_test_failure";
  }

  const text = `${outcome.reason ?? ""} ${outcome.summary ?? ""}`.trim();
  if (text.length > 0) {
    if (NOISE_REASON_PATTERN.test(text)) {
      return "noise";
    }
    if (BUILD_TEST_REASON_PATTERN.test(text)) {
      return "build_test_failure";
    }
    if (REGRESSION_REASON_PATTERN.test(text)) {
      return "valid_regression";
    }
  }

  if (outcome.status === "discarded") {
    return "valid_regression";
  }

  return "build_test_failure";
}
