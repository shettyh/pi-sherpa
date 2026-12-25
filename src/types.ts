export type MetricDirection = "lower" | "higher";

export type MetricKind = "hardware_sensitive" | "deterministic";

export type OracleMode = "exact-hash" | "numeric-tol" | "tests-only";

export type ClimberTier = "fast" | "deep";

export type FailureType = "valid_regression" | "build_test_failure" | "noise";

export type AttemptStatus =
  | "running"
  | "evaluating"
  | "kept"
  | "discarded"
  | "failed"
  | "rejected_cheat"
  | "aborted";

export type RunStatus =
  | "scouting"
  | "awaiting_approval"
  | "running"
  | "verifying_final"
  | "paused"
  | "completed"
  | "stopped"
  | "failed";

export interface MetricParserSpec {
  readonly name: string;
  readonly unit: string;
  readonly direction: MetricDirection;
  readonly kind: MetricKind;
  /** Regex with capture group 1 for numeric value, or "metric_line" for `METRIC <name>=<val>`. */
  readonly extract: "metric_line" | "wall_clock_ms" | { readonly regex: string };
}

export interface OracleSpec {
  readonly mode: OracleMode;
  readonly relativeTolerance?: number;
  readonly absoluteTolerance?: number;
}

export interface GuardrailSpec {
  readonly maxRssBytes?: number;
  readonly allowNewDependencies?: boolean;
}

export interface EvalContract {
  readonly evalCommand: string;
  readonly smokeCommand?: string;
  readonly fullTestCommand: string;
  readonly metric: MetricParserSpec;
  readonly oracle: OracleSpec;
  readonly editablePaths: readonly string[];
  readonly lockedPaths: readonly string[];
  readonly lockedFileHashes: Readonly<Record<string, string>>;
  /** Optional external held-out config path stored outside the workspace (~/.pi/agent/sherpa/sessions/<id>/). */
  readonly heldoutConfigPath?: string;
  readonly cacheAllowlist: readonly string[];
  readonly guardrails: GuardrailSpec;
  readonly ephemeralHarnessPath?: string;
}

export interface CalibrationResult {
  readonly samples: readonly number[];
  readonly median: number;
  readonly mad: number;
  readonly cv: number;
  readonly trialDurationMs: number;
  readonly goldenDigest?: string;
  readonly phaseDiagnostics?: Readonly<Record<string, number>>;
  readonly warning?: string;
}

export interface PairedComparisonResult {
  readonly pairCount: number;
  readonly logRatios: readonly number[];
  readonly medianA: number;
  readonly medianB: number;
  readonly relativeDelta: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly signFlipPValue: number;
  readonly noiseFloor: number;
  readonly withinSessionCv: number;
  readonly accepted: boolean;
  readonly reason: string;
}

export interface AtomicHypothesis {
  readonly targetHotspot: string;
  readonly singleMechanism: string;
  readonly expectedDelta: string;
  readonly rationale: string;
}

export interface RunBudget {
  readonly maxWallClockMs: number;
  readonly maxBudgetUsd: number;
  readonly maxAttempts: number;
  readonly fastStallLimit: number;
  readonly deepStallLimit: number;
}

export interface BudgetUsage {
  readonly elapsedMs: number;
  readonly spentUsd: number;
  readonly attemptsUsed: number;
  readonly consecutiveStalls: number;
}

export interface AttemptRecord {
  readonly id: number;
  readonly runId: string;
  readonly parentCheckpointSha: string;
  readonly candidateSha?: string;
  readonly tier: ClimberTier;
  readonly hypothesis?: AtomicHypothesis;
  readonly diffHunkHash?: string;
  readonly status: AttemptStatus;
  readonly failureType?: FailureType;
  readonly comparison?: PairedComparisonResult;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly summary: string;
  readonly createdAt: string;
}

export interface SherpaModelConfig {
  readonly default?: string;
  readonly scout?: string;
  readonly verifier?: string;
  readonly climber?:
    | string
    | {
        readonly default?: string;
        readonly fast?: string;
        readonly deep?: string;
      };
  readonly advisor?: string | "off";
}

export interface SherpaUserConfig {
  readonly models?: SherpaModelConfig;
}

export const DEFAULT_RUN_BUDGET: RunBudget = {
  maxWallClockMs: 30 * 60 * 1000,
  maxBudgetUsd: 5.0,
  maxAttempts: 30,
  fastStallLimit: 3,
  deepStallLimit: 2,
};

export const ORCHESTRATOR_TOOLS = [
  "sherpa_scout",
  "sherpa_start",
  "sherpa_inspect",
  "sherpa_control",
] as const;

export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOLS)[number];
