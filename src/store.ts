import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  EvalTrialRecord,
  HeldoutConfig,
  PairExecOrder,
  TrialStage,
} from "./eval-gate.ts";
import {
  DEFAULT_RUN_BUDGET,
  type AtomicHypothesis,
  type AttemptRecord,
  type AttemptStatus,
  type BudgetUsage,
  type CalibrationResult,
  type ClimberTier,
  type EvalContract,
  type FailureType,
  type MetricDirection,
  type PairedComparisonResult,
  type RunBudget,
  type RunStatus,
} from "./types.ts";

export type {
  EvalTrialRecord,
  HeldoutConfig,
  PairExecOrder,
  TrialStage,
} from "./eval-gate.ts";

// ---------------------------------------------------------------------------
// Constants & Validation
// ---------------------------------------------------------------------------

export const VALID_RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_TOP_CHECKPOINTS_LIMIT = 3;

const RESERVED_RUN_IDS: ReadonlySet<string> = new Set(["slots"]);

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "stopped",
  "failed",
]);

const ACTIVE_STATUS_PRIORITY: Readonly<Record<RunStatus, number>> = {
  running: 5,
  verifying_final: 4,
  paused: 3,
  awaiting_approval: 2,
  scouting: 1,
  completed: 0,
  stopped: 0,
  failed: 0,
};

const VALID_RUN_STATUSES: ReadonlySet<string> = new Set<RunStatus>([
  "scouting",
  "awaiting_approval",
  "running",
  "verifying_final",
  "paused",
  "completed",
  "stopped",
  "failed",
]);

const VALID_ATTEMPT_STATUSES: ReadonlySet<string> = new Set<AttemptStatus>([
  "running",
  "evaluating",
  "kept",
  "discarded",
  "failed",
  "rejected_cheat",
  "aborted",
]);

const VALID_CLIMBER_TIERS: ReadonlySet<string> = new Set<ClimberTier>([
  "fast",
  "deep",
]);

const VALID_FAILURE_TYPES: ReadonlySet<string> = new Set<FailureType>([
  "valid_regression",
  "build_test_failure",
  "noise",
]);

const VALID_TRIAL_STAGES: ReadonlySet<string> = new Set<TrialStage>([
  "calibration",
  "screen",
  "ab_confirm",
  "heldout",
]);

const VALID_EXEC_ORDERS: ReadonlySet<string> = new Set<PairExecOrder>([
  "AB",
  "BA",
]);

const VALID_VERIFIER_VERDICTS: ReadonlySet<string> = new Set<VerifierVerdict>([
  "approve",
  "flag_warning",
  "reject_cheat",
]);

// ---------------------------------------------------------------------------
// SQLite Schema (RFC-001 §7)
// ---------------------------------------------------------------------------

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  incumbent_sha TEXT NOT NULL,
  incumbent_metric REAL NOT NULL,
  baseline_metric REAL NOT NULL,
  status TEXT NOT NULL,
  contract_json TEXT NOT NULL,
  calibration_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  spent_usd REAL NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  consecutive_stalls INTEGER NOT NULL DEFAULT 0,
  pre_apply_head_sha TEXT,
  landed_sha TEXT,
  undone_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  attempt_id INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  git_ref TEXT NOT NULL,
  metric_value REAL NOT NULL,
  relative_gain REAL NOT NULL,
  diagnostics_json TEXT,
  diff_summary TEXT,
  is_incumbent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_run_id
  ON checkpoints(run_id);

CREATE INDEX IF NOT EXISTS idx_checkpoints_run_incumbent
  ON checkpoints(run_id, is_incumbent);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_sha TEXT NOT NULL,
  candidate_sha TEXT,
  tier TEXT NOT NULL,
  hypothesis_json TEXT,
  diff_hunk_hash TEXT,
  status TEXT NOT NULL,
  failure_type TEXT,
  comparison_json TEXT,
  verifier_json TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_run_id
  ON attempts(run_id);

CREATE INDEX IF NOT EXISTS idx_attempts_run_status
  ON attempts(run_id, status);

CREATE INDEX IF NOT EXISTS idx_attempts_run_diff_hunk_hash
  ON attempts(run_id, diff_hunk_hash);

CREATE TABLE IF NOT EXISTS trials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id),
  stage TEXT NOT NULL,
  pair_index INTEGER,
  exec_order TEXT,
  metric_a REAL,
  metric_b REAL,
  rss_b_bytes INTEGER,
  oracle_ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trials_attempt_id
  ON trials(attempt_id);

CREATE TABLE IF NOT EXISTS steering_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  message TEXT NOT NULL,
  consumed_by_attempt INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_steering_notes_run_id
  ON steering_notes(run_id);

CREATE INDEX IF NOT EXISTS idx_steering_notes_run_pending
  ON steering_notes(run_id, consumed_by_attempt);
`;

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface RunRecord {
  readonly id: string;
  readonly goal: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly incumbentSha: string;
  readonly incumbentMetric: number;
  readonly baselineMetric: number;
  readonly status: RunStatus;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly budget: RunBudget;
  readonly spentUsd: number;
  readonly elapsedMs: number;
  readonly consecutiveStalls: number;
  readonly preApplyHeadSha?: string;
  readonly landedSha?: string;
  readonly undoneAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRunInput {
  readonly goal: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly incumbentSha?: string;
  readonly baselineMetric: number;
  readonly incumbentMetric?: number;
  readonly status?: RunStatus;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly budget?: Partial<RunBudget>;
  readonly createdAt?: string;
}

export interface RecordProgressInput {
  readonly deltaUsd?: number;
  readonly deltaElapsedMs?: number;
  readonly consecutiveStalls?: number;
  readonly incumbentSha?: string;
  readonly incumbentMetric?: number;
}

export interface RecordLandingInput {
  readonly preApplyHeadSha: string;
  readonly landedSha: string;
}

export interface CheckpointRecord {
  readonly id: number;
  readonly runId: string;
  readonly attemptId: number;
  readonly commitSha: string;
  readonly gitRef: string;
  readonly metricValue: number;
  readonly relativeGain: number;
  readonly diagnostics?: Readonly<Record<string, number>>;
  readonly diffSummary?: string;
  readonly isIncumbent: boolean;
  readonly createdAt: string;
}

export interface RecordCheckpointInput {
  readonly attemptId: number;
  readonly commitSha: string;
  readonly gitRef: string;
  readonly metricValue: number;
  readonly relativeGain: number;
  readonly diagnostics?: Readonly<Record<string, number>>;
  readonly diffSummary?: string;
  /** Defaults to `true`. When true, clears prior incumbent flags and updates `runs.incumbent_sha` / `incumbent_metric`. */
  readonly isIncumbent?: boolean;
  readonly createdAt?: string;
}

export interface TopCheckpointsOptions {
  /** Whether to include the base checkpoint (`attemptId === 0` or `gitRef` ending with `/base`). Defaults to `false`. */
  readonly includeBase?: boolean;
}

export interface PruneCheckpointsResult {
  readonly retained: readonly CheckpointRecord[];
  readonly pruned: readonly CheckpointRecord[];
  readonly prunedRefs: readonly string[];
}

export interface RemoveCheckpointsResult {
  readonly removed: readonly CheckpointRecord[];
  readonly removedRefs: readonly string[];
}

export type VerifierVerdict = "approve" | "flag_warning" | "reject_cheat";

export interface VerifierAuditRecord {
  readonly verdict: VerifierVerdict;
  readonly reason: string;
  readonly findings?: readonly string[];
}

export interface StoredAttemptRecord extends AttemptRecord {
  readonly verifier?: VerifierAuditRecord;
}

export interface CreateAttemptInput {
  readonly parentCheckpointSha: string;
  readonly tier: ClimberTier;
  readonly status?: AttemptStatus;
  readonly hypothesis?: AtomicHypothesis;
  readonly diffHunkHash?: string;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly createdAt?: string;
}

export interface UpdateAttemptInput {
  readonly status?: AttemptStatus;
  readonly candidateSha?: string;
  readonly hypothesis?: AtomicHypothesis;
  readonly diffHunkHash?: string;
  readonly failureType?: FailureType;
  readonly comparison?: PairedComparisonResult;
  readonly verifier?: VerifierAuditRecord;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly summary?: string;
}

export interface CompleteAttemptInput {
  readonly status: AttemptStatus;
  readonly candidateSha?: string;
  readonly hypothesis?: AtomicHypothesis;
  readonly diffHunkHash?: string;
  readonly failureType?: FailureType;
  readonly comparison?: PairedComparisonResult;
  readonly verifier?: VerifierAuditRecord;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly summary: string;
}

export interface TrialInput {
  readonly stage: TrialStage;
  readonly pairIndex?: number | null;
  readonly execOrder?: PairExecOrder | null;
  readonly metricA?: number | null;
  readonly metricB?: number | null;
  readonly rssBBytes?: number | null;
  readonly oracleOk: boolean;
  readonly durationMs: number;
  readonly createdAt?: string;
}

export interface StoredTrialRecord extends EvalTrialRecord {
  readonly id: number;
  readonly attemptId: number;
}

export interface SteeringNoteRecord {
  readonly id: number;
  readonly runId: string;
  readonly message: string;
  readonly consumedByAttempt?: number;
  readonly createdAt: string;
}

export interface RecoveredRunState {
  readonly run: RunRecord;
  readonly incumbentSha: string;
  readonly incumbentMetric: number;
  readonly incumbentCheckpoint?: CheckpointRecord;
  readonly abortedAttempts: readonly StoredAttemptRecord[];
  readonly releasedSteeringNoteIds: readonly number[];
  readonly hadInterruptedWork: boolean;
}

export interface LedgerWinEntry {
  readonly attemptId: number;
  readonly tier: ClimberTier;
  readonly candidateSha?: string;
  readonly hypothesis?: AtomicHypothesis;
  readonly relativeDelta?: number;
  readonly medianA?: number;
  readonly medianB?: number;
  readonly summary: string;
  readonly createdAt: string;
}

export interface LedgerFailureEntry {
  readonly attemptId: number;
  readonly tier: ClimberTier;
  readonly status: AttemptStatus;
  readonly failureType: FailureType;
  readonly hypothesis?: AtomicHypothesis;
  readonly relativeDelta?: number;
  readonly summary: string;
  readonly createdAt: string;
}

export interface LedgerCheatRejectionEntry {
  readonly attemptId: number;
  readonly tier: ClimberTier;
  readonly hypothesis?: AtomicHypothesis;
  readonly reason: string;
  readonly findings?: readonly string[];
  readonly summary: string;
  readonly createdAt: string;
}

export interface LedgerSummary {
  readonly provenWins: readonly LedgerWinEntry[];
  readonly validRegressions: readonly LedgerFailureEntry[];
  readonly buildTestFailures: readonly LedgerFailureEntry[];
  readonly noiseInconclusive: readonly LedgerFailureEntry[];
  readonly cheatRejections: readonly LedgerCheatRejectionEntry[];
  readonly counts: {
    readonly total: number;
    readonly kept: number;
    readonly validRegressions: number;
    readonly buildTestFailures: number;
    readonly noiseInconclusive: number;
    readonly cheatRejections: number;
    readonly aborted: number;
  };
}

// ---------------------------------------------------------------------------
// Internal SQLite Row Shapes
// ---------------------------------------------------------------------------

interface RunRow {
  id: string;
  goal: string;
  base_branch: string;
  base_sha: string;
  incumbent_sha: string;
  incumbent_metric: number;
  baseline_metric: number;
  status: string;
  contract_json: string;
  calibration_json: string;
  budget_json: string;
  spent_usd: number;
  elapsed_ms: number;
  consecutive_stalls: number;
  pre_apply_head_sha: string | null;
  landed_sha: string | null;
  undone_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CheckpointRow {
  id: number;
  run_id: string;
  attempt_id: number;
  commit_sha: string;
  git_ref: string;
  metric_value: number;
  relative_gain: number;
  diagnostics_json: string | null;
  diff_summary: string | null;
  is_incumbent: number;
  created_at: string;
}

interface AttemptRow {
  id: number;
  run_id: string;
  parent_sha: string;
  candidate_sha: string | null;
  tier: string;
  hypothesis_json: string | null;
  diff_hunk_hash: string | null;
  status: string;
  failure_type: string | null;
  comparison_json: string | null;
  verifier_json: string | null;
  cost_usd: number;
  duration_ms: number;
  summary: string;
  created_at: string;
}

interface TrialRow {
  id: number;
  attempt_id: number;
  stage: string;
  pair_index: number | null;
  exec_order: string | null;
  metric_a: number | null;
  metric_b: number | null;
  rss_b_bytes: number | null;
  oracle_ok: number;
  duration_ms: number;
  created_at: string;
}

interface SteeringNoteRow {
  id: number;
  run_id: string;
  message: string;
  consumed_by_attempt: number | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Path, ID & Validation Helpers
// ---------------------------------------------------------------------------

export function assertValidRunId(runId: string): string {
  if (typeof runId !== "string") {
    throw new Error("Invalid runId: must be a string");
  }
  const trimmed = runId.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== runId ||
    !VALID_RUN_ID_REGEX.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.endsWith(".lock") ||
    RESERVED_RUN_IDS.has(trimmed)
  ) {
    throw new Error(
      `Invalid runId "${runId}": must match ${VALID_RUN_ID_REGEX.source}, not contain "..", not end with ".lock", and not be reserved`,
    );
  }
  return trimmed;
}

export function isRunStatusTerminal(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function getSherpaDir(repoRoot: string): string {
  return path.join(repoRoot, ".pi", "sherpa");
}

export function getRunDir(repoRoot: string, runId: string): string {
  return path.join(getSherpaDir(repoRoot), assertValidRunId(runId));
}

export function getRunDbPath(repoRoot: string, runId: string): string {
  return path.join(getRunDir(repoRoot, runId), "state.sqlite");
}

export function getDefaultHeldoutSessionsDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "sherpa", "sessions");
}

export function getExternalHeldoutConfigPath(
  runId: string,
  baseDir?: string,
): string {
  const validRunId = assertValidRunId(runId);
  const root = baseDir ?? getDefaultHeldoutSessionsDir();
  return path.join(root, validRunId, "heldout.json");
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return trailing.length === 0
        ? real
        : path.join(real, ...trailing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isPathOutsideRepo(
  repoRoot: string,
  targetPath: string,
): boolean {
  const resolvedRepo = resolveCanonicalPath(repoRoot);
  const resolvedTarget = resolveCanonicalPath(targetPath);
  const rel = path.relative(resolvedRepo, resolvedTarget);
  if (rel === "") {
    return false;
  }
  return (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`);
  }
  return value;
}

function assertFiniteNumber(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}: must be a finite number`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, label: string): number {
  const num = assertFiniteNumber(value, label);
  if (num < 0) {
    throw new Error(`Invalid ${label}: must be >= 0 (received ${num})`);
  }
  return num;
}

function assertPositiveInteger(value: number, label: string): number {
  const num = assertFiniteNumber(value, label);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid ${label}: must be a positive integer (received ${num})`);
  }
  return num;
}

function assertNonNegativeInteger(value: number, label: string): number {
  const num = assertFiniteNumber(value, label);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(
      `Invalid ${label}: must be a non-negative integer (received ${num})`,
    );
  }
  return num;
}

function assertRunStatus(status: string): RunStatus {
  if (!VALID_RUN_STATUSES.has(status)) {
    throw new Error(`Invalid RunStatus "${status}"`);
  }
  return status as RunStatus;
}

function assertAttemptStatus(status: string): AttemptStatus {
  if (!VALID_ATTEMPT_STATUSES.has(status)) {
    throw new Error(`Invalid AttemptStatus "${status}"`);
  }
  return status as AttemptStatus;
}

function assertClimberTier(tier: string): ClimberTier {
  if (!VALID_CLIMBER_TIERS.has(tier)) {
    throw new Error(`Invalid ClimberTier "${tier}"`);
  }
  return tier as ClimberTier;
}

function assertFailureType(failureType: string): FailureType {
  if (!VALID_FAILURE_TYPES.has(failureType)) {
    throw new Error(`Invalid FailureType "${failureType}"`);
  }
  return failureType as FailureType;
}

function assertTrialStage(stage: string): TrialStage {
  if (!VALID_TRIAL_STAGES.has(stage)) {
    throw new Error(`Invalid TrialStage "${stage}"`);
  }
  return stage as TrialStage;
}

function assertExecOrder(execOrder: string): PairExecOrder {
  if (!VALID_EXEC_ORDERS.has(execOrder)) {
    throw new Error(`Invalid PairExecOrder "${execOrder}"`);
  }
  return execOrder as PairExecOrder;
}

function assertVerifierAudit(audit: VerifierAuditRecord): VerifierAuditRecord {
  if (!isPlainObject(audit)) {
    throw new Error("Invalid verifier audit: must be an object");
  }
  if (
    typeof audit.verdict !== "string" ||
    !VALID_VERIFIER_VERDICTS.has(audit.verdict)
  ) {
    throw new Error(`Invalid verifier verdict "${String(audit.verdict)}"`);
  }
  if (typeof audit.reason !== "string") {
    throw new Error("Invalid verifier reason: must be a string");
  }
  if (
    audit.findings !== undefined &&
    (!Array.isArray(audit.findings) ||
      !audit.findings.every((item) => typeof item === "string"))
  ) {
    throw new Error("Invalid verifier findings: must be a string array");
  }
  return audit;
}

function resolveBudget(
  base: RunBudget,
  patch?: Partial<RunBudget>,
): RunBudget {
  const merged: RunBudget = {
    maxWallClockMs: assertPositiveInteger(
      Math.round(patch?.maxWallClockMs ?? base.maxWallClockMs),
      "budget.maxWallClockMs",
    ),
    maxBudgetUsd: assertNonNegativeFinite(
      patch?.maxBudgetUsd ?? base.maxBudgetUsd,
      "budget.maxBudgetUsd",
    ),
    maxAttempts: assertPositiveInteger(
      patch?.maxAttempts ?? base.maxAttempts,
      "budget.maxAttempts",
    ),
    fastStallLimit: assertPositiveInteger(
      patch?.fastStallLimit ?? base.fastStallLimit,
      "budget.fastStallLimit",
    ),
    deepStallLimit: assertPositiveInteger(
      patch?.deepStallLimit ?? base.deepStallLimit,
      "budget.deepStallLimit",
    ),
  };
  return merged;
}

function parseJsonColumn<T>(raw: string, column: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Corrupted JSON in column "${column}" (${context}): ${detail}`,
    );
  }
}

function isBaseCheckpoint(cp: Pick<CheckpointRecord, "attemptId" | "gitRef">): boolean {
  return cp.attemptId === 0 || cp.gitRef.endsWith("/base");
}

function compareCheckpointsBestFirst(
  a: CheckpointRecord,
  b: CheckpointRecord,
  direction: MetricDirection,
): number {
  const gainDiff = b.relativeGain - a.relativeGain;
  if (Math.abs(gainDiff) > 1e-12) {
    return gainDiff > 0 ? 1 : -1;
  }
  const metricDiff =
    direction === "lower"
      ? a.metricValue - b.metricValue
      : b.metricValue - a.metricValue;
  if (Math.abs(metricDiff) > 1e-12) {
    return metricDiff > 0 ? 1 : -1;
  }
  if (a.isIncumbent !== b.isIncumbent) {
    return a.isIncumbent ? -1 : 1;
  }
  return b.id - a.id;
}

// ---------------------------------------------------------------------------
// Row Hydrators
// ---------------------------------------------------------------------------

function rowToRunRecord(row: RunRow): RunRecord {
  const ctx = `runs.id=${row.id}`;
  const run: RunRecord = {
    id: row.id,
    goal: row.goal,
    baseBranch: row.base_branch,
    baseSha: row.base_sha,
    incumbentSha: row.incumbent_sha,
    incumbentMetric: row.incumbent_metric,
    baselineMetric: row.baseline_metric,
    status: assertRunStatus(row.status),
    contract: parseJsonColumn<EvalContract>(row.contract_json, "contract_json", ctx),
    calibration: parseJsonColumn<CalibrationResult>(
      row.calibration_json,
      "calibration_json",
      ctx,
    ),
    budget: parseJsonColumn<RunBudget>(row.budget_json, "budget_json", ctx),
    spentUsd: row.spent_usd,
    elapsedMs: row.elapsed_ms,
    consecutiveStalls: row.consecutive_stalls,
    ...(row.pre_apply_head_sha !== null
      ? { preApplyHeadSha: row.pre_apply_head_sha }
      : {}),
    ...(row.landed_sha !== null ? { landedSha: row.landed_sha } : {}),
    ...(row.undone_at !== null ? { undoneAt: row.undone_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return run;
}

function rowToCheckpointRecord(row: CheckpointRow): CheckpointRecord {
  const ctx = `checkpoints.id=${row.id}`;
  return {
    id: Number(row.id),
    runId: row.run_id,
    attemptId: Number(row.attempt_id),
    commitSha: row.commit_sha,
    gitRef: row.git_ref,
    metricValue: row.metric_value,
    relativeGain: row.relative_gain,
    ...(row.diagnostics_json !== null
      ? {
          diagnostics: parseJsonColumn<Readonly<Record<string, number>>>(
            row.diagnostics_json,
            "diagnostics_json",
            ctx,
          ),
        }
      : {}),
    ...(row.diff_summary !== null ? { diffSummary: row.diff_summary } : {}),
    isIncumbent: row.is_incumbent !== 0,
    createdAt: row.created_at,
  };
}

function rowToAttemptRecord(row: AttemptRow): StoredAttemptRecord {
  const ctx = `attempts.id=${row.id}`;
  return {
    id: Number(row.id),
    runId: row.run_id,
    parentCheckpointSha: row.parent_sha,
    ...(row.candidate_sha !== null ? { candidateSha: row.candidate_sha } : {}),
    tier: assertClimberTier(row.tier),
    ...(row.hypothesis_json !== null
      ? {
          hypothesis: parseJsonColumn<AtomicHypothesis>(
            row.hypothesis_json,
            "hypothesis_json",
            ctx,
          ),
        }
      : {}),
    ...(row.diff_hunk_hash !== null ? { diffHunkHash: row.diff_hunk_hash } : {}),
    status: assertAttemptStatus(row.status),
    ...(row.failure_type !== null
      ? { failureType: assertFailureType(row.failure_type) }
      : {}),
    ...(row.comparison_json !== null
      ? {
          comparison: parseJsonColumn<PairedComparisonResult>(
            row.comparison_json,
            "comparison_json",
            ctx,
          ),
        }
      : {}),
    ...(row.verifier_json !== null
      ? {
          verifier: parseJsonColumn<VerifierAuditRecord>(
            row.verifier_json,
            "verifier_json",
            ctx,
          ),
        }
      : {}),
    costUsd: row.cost_usd,
    durationMs: Number(row.duration_ms),
    summary: row.summary,
    createdAt: row.created_at,
  };
}

function rowToTrialRecord(row: TrialRow): StoredTrialRecord {
  return {
    id: Number(row.id),
    attemptId: Number(row.attempt_id),
    stage: assertTrialStage(row.stage),
    pairIndex: row.pair_index !== null ? Number(row.pair_index) : null,
    execOrder: row.exec_order !== null ? assertExecOrder(row.exec_order) : null,
    metricA: row.metric_a,
    metricB: row.metric_b,
    rssBBytes: row.rss_b_bytes !== null ? Number(row.rss_b_bytes) : null,
    oracleOk: row.oracle_ok !== 0,
    durationMs: Number(row.duration_ms),
    createdAt: row.created_at,
  };
}

function rowToSteeringNoteRecord(row: SteeringNoteRow): SteeringNoteRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    message: row.message,
    ...(row.consumed_by_attempt !== null
      ? { consumedByAttempt: Number(row.consumed_by_attempt) }
      : {}),
    createdAt: row.created_at,
  };
}

// ---------------------------------------------------------------------------
// External Held-Out Session Config Helpers (RFC-001 §4.5 & §7)
// ---------------------------------------------------------------------------

function validateHeldoutConfig(
  raw: unknown,
  sourceLabel: string,
): HeldoutConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`Held-out config (${sourceLabel}) must be a JSON object`);
  }

  if (
    raw.seed !== undefined &&
    typeof raw.seed !== "string" &&
    !(typeof raw.seed === "number" && Number.isFinite(raw.seed))
  ) {
    throw new Error(
      `Held-out config (${sourceLabel}): "seed" must be a string or finite number`,
    );
  }
  if (
    raw.scale !== undefined &&
    typeof raw.scale !== "string" &&
    !(typeof raw.scale === "number" && Number.isFinite(raw.scale))
  ) {
    throw new Error(
      `Held-out config (${sourceLabel}): "scale" must be a string or finite number`,
    );
  }
  if (
    raw.extraArgs !== undefined &&
    (!Array.isArray(raw.extraArgs) ||
      !raw.extraArgs.every((arg) => typeof arg === "string"))
  ) {
    throw new Error(
      `Held-out config (${sourceLabel}): "extraArgs" must be an array of strings`,
    );
  }
  if (raw.command !== undefined && typeof raw.command !== "string") {
    throw new Error(
      `Held-out config (${sourceLabel}): "command" must be a string`,
    );
  }
  if (raw.env !== undefined) {
    if (
      !isPlainObject(raw.env) ||
      !Object.values(raw.env).every((val) => typeof val === "string")
    ) {
      throw new Error(
        `Held-out config (${sourceLabel}): "env" must be a string-to-string map`,
      );
    }
  }
  if (raw.goldenDigest !== undefined && typeof raw.goldenDigest !== "string") {
    throw new Error(
      `Held-out config (${sourceLabel}): "goldenDigest" must be a string`,
    );
  }
  if (
    raw.pairCount !== undefined &&
    (typeof raw.pairCount !== "number" ||
      !Number.isInteger(raw.pairCount) ||
      raw.pairCount < 1)
  ) {
    throw new Error(
      `Held-out config (${sourceLabel}): "pairCount" must be a positive integer`,
    );
  }

  return raw as HeldoutConfig;
}

/**
 * Writes the external held-out seed/scale config outside the repo at:
 * `<baseDir ?? ~/.pi/agent/sherpa/sessions>/<runId>/heldout.json`
 * enforcing `0o700` directory and `0o600` file permissions via atomic temp-file rename.
 */
export function writeExternalHeldoutConfig(
  runId: string,
  config: HeldoutConfig,
  baseDir?: string,
): string {
  const validRunId = assertValidRunId(runId);
  const validated = validateHeldoutConfig(config, `runId=${validRunId}`);

  const sessionsRoot = baseDir ?? getDefaultHeldoutSessionsDir();
  const sessionDir = path.join(sessionsRoot, validRunId);
  const filePath = path.join(sessionDir, "heldout.json");

  mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  // Explicitly tighten permissions regardless of process umask.
  chmodSync(sessionDir, 0o700);

  const tmpPath = path.join(
    sessionDir,
    `.heldout.json.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  const payload = `${JSON.stringify(validated, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp file cleanup failure.
    }
    throw err;
  }

  return filePath;
}

/**
 * Reads and validates an external held-out session config written by `writeExternalHeldoutConfig`.
 */
export function readExternalHeldoutConfig(filePath: string): HeldoutConfig {
  assertNonEmptyString(filePath, "filePath");
  const rawText = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in held-out config "${filePath}": ${detail}`);
  }
  return validateHeldoutConfig(parsed, filePath);
}

/**
 * Removes an external held-out session directory for `runId` if present.
 */
export function deleteExternalHeldoutConfig(
  runId: string,
  baseDir?: string,
): boolean {
  const filePath = getExternalHeldoutConfigPath(runId, baseDir);
  const sessionDir = path.dirname(filePath);
  if (!existsSync(sessionDir)) {
    return false;
  }
  rmSync(sessionDir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Static Discovery Helpers
// ---------------------------------------------------------------------------

/**
 * Discovers all persisted `pi-sherpa` runs under `<repoRoot>/.pi/sherpa/<runId>/state.sqlite`,
 * sorted newest first (`createdAt DESC`, then `id DESC`).
 */
export function listRuns(repoRoot: string): RunRecord[] {
  const sherpaDir = getSherpaDir(repoRoot);
  if (!existsSync(sherpaDir)) {
    return [];
  }

  const entries = readdirSync(sherpaDir, { withFileTypes: true });
  const runs: RunRecord[] = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    try {
      assertValidRunId(dirent.name);
    } catch {
      continue;
    }

    const dbPath = path.join(sherpaDir, dirent.name, "state.sqlite");
    if (!existsSync(dbPath)) continue;

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
      const row = db
        .prepare("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT 1")
        .get() as RunRow | undefined;
      if (row) {
        runs.push(rowToRunRecord(row));
      }
    } catch {
      // Ignore unreadable or half-initialized run directories during discovery.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  runs.sort((a, b) => {
    const cmp = b.createdAt.localeCompare(a.createdAt);
    return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
  });
  return runs;
}

/**
 * Finds the active (non-terminal) run ID under `repoRoot`, if any.
 * When multiple non-terminal runs exist, prefers active execution states
 * (`running` > `verifying_final` > `paused` > `awaiting_approval` > `scouting`),
 * then most recently updated.
 */
export function findActiveRunId(repoRoot: string): string | undefined {
  const active = listRuns(repoRoot).filter(
    (run) => !isRunStatusTerminal(run.status),
  );
  if (active.length === 0) {
    return undefined;
  }
  active.sort((a, b) => {
    const prioDiff =
      ACTIVE_STATUS_PRIORITY[b.status] - ACTIVE_STATUS_PRIORITY[a.status];
    if (prioDiff !== 0) return prioDiff;
    const updDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (updDiff !== 0) return updDiff;
    const crtDiff = b.createdAt.localeCompare(a.createdAt);
    if (crtDiff !== 0) return crtDiff;
    return b.id.localeCompare(a.id);
  });
  return active[0].id;
}

/**
 * Opens an existing `SherpaStore` for `(repoRoot, runId)`.
 * Throws if the database file does not exist.
 */
export function openRunStore(repoRoot: string, runId: string): SherpaStore {
  const validRunId = assertValidRunId(runId);
  const dbPath = getRunDbPath(repoRoot, validRunId);
  if (!existsSync(dbPath)) {
    throw new Error(
      `Sherpa run store not found for runId "${validRunId}" at ${dbPath}`,
    );
  }
  return new SherpaStore(repoRoot, validRunId);
}

// ---------------------------------------------------------------------------
// SherpaStore (node:sqlite WAL + BEGIN IMMEDIATE)
// ---------------------------------------------------------------------------

export class SherpaStore {
  readonly repoRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly dbPath: string;

  private readonly db: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  static listRuns(repoRoot: string): RunRecord[] {
    return listRuns(repoRoot);
  }

  static findActiveRunId(repoRoot: string): string | undefined {
    return findActiveRunId(repoRoot);
  }

  static openRunStore(repoRoot: string, runId: string): SherpaStore {
    return openRunStore(repoRoot, runId);
  }

  constructor(repoRoot: string, runId: string) {
    this.runId = assertValidRunId(runId);
    this.repoRoot = repoRoot;
    this.runDir = getRunDir(repoRoot, this.runId);
    this.dbPath = getRunDbPath(repoRoot, this.runId);

    mkdirSync(this.runDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`SherpaStore for run "${this.runId}" is already closed`);
    }
  }

  private requireRun(): RunRecord {
    const run = this.getRun();
    if (!run) {
      throw new Error(`Run "${this.runId}" does not exist in store`);
    }
    return run;
  }

  /**
   * Executes `fn` inside a `BEGIN IMMEDIATE` write transaction (using `SAVEPOINT`
   * for nested calls). Rolls back cleanly on error.
   */
  withTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Preserve original error.
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const savepoint = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Preserve original error.
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  // -------------------------------------------------------------------------
  // Run Lifecycle & Budget
  // -------------------------------------------------------------------------

  createRun(input: CreateRunInput): RunRecord {
    assertNonEmptyString(input.goal, "goal");
    assertNonEmptyString(input.baseBranch, "baseBranch");
    assertNonEmptyString(input.baseSha, "baseSha");
    const incumbentSha = assertNonEmptyString(
      input.incumbentSha ?? input.baseSha,
      "incumbentSha",
    );
    const baselineMetric = assertFiniteNumber(
      input.baselineMetric,
      "baselineMetric",
    );
    const incumbentMetric = assertFiniteNumber(
      input.incumbentMetric ?? baselineMetric,
      "incumbentMetric",
    );
    const status = assertRunStatus(input.status ?? "running");
    const budget = resolveBudget(DEFAULT_RUN_BUDGET, input.budget);
    const now = input.createdAt ?? new Date().toISOString();

    return this.withTransaction(() => {
      const existing = this.db
        .prepare("SELECT id FROM runs WHERE id = ?")
        .get(this.runId) as { id: string } | undefined;
      if (existing) {
        throw new Error(`Run "${this.runId}" already exists in store`);
      }

      this.db
        .prepare(
          `INSERT INTO runs (
            id, goal, base_branch, base_sha, incumbent_sha,
            incumbent_metric, baseline_metric, status,
            contract_json, calibration_json, budget_json,
            spent_usd, elapsed_ms, consecutive_stalls,
            pre_apply_head_sha, landed_sha, undone_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          this.runId,
          input.goal,
          input.baseBranch,
          input.baseSha,
          incumbentSha,
          incumbentMetric,
          baselineMetric,
          status,
          JSON.stringify(input.contract),
          JSON.stringify(input.calibration),
          JSON.stringify(budget),
          now,
          now,
        );

      return this.requireRun();
    });
  }

  getRun(): RunRecord | undefined {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(this.runId) as RunRow | undefined;
    return row ? rowToRunRecord(row) : undefined;
  }

  updateRunStatus(status: RunStatus): RunRecord {
    const validStatus = assertRunStatus(status);
    return this.withTransaction(() => {
      this.requireRun();
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
        .run(validStatus, now, this.runId);
      return this.requireRun();
    });
  }

  updateBudget(patch: Partial<RunBudget>): RunRecord {
    return this.withTransaction(() => {
      const current = this.requireRun();
      const nextBudget = resolveBudget(current.budget, patch);
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE runs SET budget_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(nextBudget), now, this.runId);
      return this.requireRun();
    });
  }

  recordProgress(input: RecordProgressInput): RunRecord {
    const deltaUsd =
      input.deltaUsd !== undefined
        ? assertNonNegativeFinite(input.deltaUsd, "deltaUsd")
        : 0;
    const deltaElapsedMs =
      input.deltaElapsedMs !== undefined
        ? Math.round(
            assertNonNegativeFinite(input.deltaElapsedMs, "deltaElapsedMs"),
          )
        : 0;
    const nextStalls =
      input.consecutiveStalls !== undefined
        ? assertNonNegativeInteger(input.consecutiveStalls, "consecutiveStalls")
        : undefined;
    const nextIncumbentSha =
      input.incumbentSha !== undefined
        ? assertNonEmptyString(input.incumbentSha, "incumbentSha")
        : undefined;
    const nextIncumbentMetric =
      input.incumbentMetric !== undefined
        ? assertFiniteNumber(input.incumbentMetric, "incumbentMetric")
        : undefined;

    return this.withTransaction(() => {
      const current = this.requireRun();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE runs SET
            spent_usd = spent_usd + ?,
            elapsed_ms = elapsed_ms + ?,
            consecutive_stalls = ?,
            incumbent_sha = ?,
            incumbent_metric = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          deltaUsd,
          deltaElapsedMs,
          nextStalls ?? current.consecutiveStalls,
          nextIncumbentSha ?? current.incumbentSha,
          nextIncumbentMetric ?? current.incumbentMetric,
          now,
          this.runId,
        );
      return this.requireRun();
    });
  }

  getBudgetUsage(): BudgetUsage {
    this.assertOpen();
    const run = this.requireRun();
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM attempts WHERE run_id = ? AND status != 'aborted'",
      )
      .get(this.runId) as { cnt: number };
    return {
      elapsedMs: run.elapsedMs,
      spentUsd: run.spentUsd,
      attemptsUsed: Number(row.cnt),
      consecutiveStalls: run.consecutiveStalls,
    };
  }

  // -------------------------------------------------------------------------
  // Crash / `/reload` Recovery (RFC-001 §6.1)
  // -------------------------------------------------------------------------

  /**
   * Recovers a run after crash or `/reload`:
   * - Marks any in-flight `running` or `evaluating` attempts as `aborted`,
   *   strictly preserving already committed `cost_usd` and `duration_ms`.
   * - Releases any steering notes that had been consumed by those aborted
   *   attempts so user instructions are not lost.
   * - Returns recovered run state + authoritative `incumbentSha` so
   *   `controller.ts` can reset `slot-b` and resume cleanly.
   */
  recoverInterruptedRun(): RecoveredRunState {
    return this.withTransaction(() => {
      const current = this.requireRun();
      const interruptedRows = this.db
        .prepare(
          `SELECT * FROM attempts
           WHERE run_id = ? AND status IN ('running', 'evaluating')
           ORDER BY id ASC`,
        )
        .all(this.runId) as unknown as AttemptRow[];

      const abortedAttempts: StoredAttemptRecord[] = [];
      const releasedSteeringNoteIds: number[] = [];

      if (interruptedRows.length > 0) {
        const updateAttemptStmt = this.db.prepare(
          `UPDATE attempts
           SET status = 'aborted', summary = ?
           WHERE id = ? AND run_id = ?`,
        );
        const selectConsumedNotesStmt = this.db.prepare(
          `SELECT id FROM steering_notes
           WHERE run_id = ? AND consumed_by_attempt = ?
           ORDER BY id ASC`,
        );
        const releaseNotesStmt = this.db.prepare(
          `UPDATE steering_notes
           SET consumed_by_attempt = NULL
           WHERE run_id = ? AND consumed_by_attempt = ?`,
        );

        for (const row of interruptedRows) {
          const attemptId = Number(row.id);
          const trimmedSummary = row.summary.trim();
          const nextSummary =
            trimmedSummary.length > 0
              ? `${trimmedSummary} [aborted on recovery]`
              : "Aborted during crash or /reload recovery";
          updateAttemptStmt.run(nextSummary, attemptId, this.runId);

          const noteRows = selectConsumedNotesStmt.all(
            this.runId,
            attemptId,
          ) as unknown as Array<{ id: number }>;
          if (noteRows.length > 0) {
            releaseNotesStmt.run(this.runId, attemptId);
            for (const nr of noteRows) {
              releasedSteeringNoteIds.push(Number(nr.id));
            }
          }

          const updated = this.getAttempt(attemptId);
          if (updated) {
            abortedAttempts.push(updated);
          }
        }

        const now = new Date().toISOString();
        this.db
          .prepare("UPDATE runs SET updated_at = ? WHERE id = ?")
          .run(now, this.runId);
      }

      const run = this.requireRun();
      const incumbentCheckpoint = this.getIncumbentCheckpoint();
      const incumbentSha = run.incumbentSha;
      const incumbentMetric = run.incumbentMetric;

      return {
        run,
        incumbentSha,
        incumbentMetric,
        ...(incumbentCheckpoint !== undefined ? { incumbentCheckpoint } : {}),
        abortedAttempts,
        releasedSteeringNoteIds,
        hadInterruptedWork: abortedAttempts.length > 0 || current.status === "verifying_final",
      };
    });
  }

  // -------------------------------------------------------------------------
  // Checkpoints & Top-K Retention
  // -------------------------------------------------------------------------

  recordCheckpoint(input: RecordCheckpointInput): CheckpointRecord {
    const attemptId = assertNonNegativeInteger(input.attemptId, "attemptId");
    const commitSha = assertNonEmptyString(input.commitSha, "commitSha");
    const gitRef = assertNonEmptyString(input.gitRef, "gitRef");
    const metricValue = assertFiniteNumber(input.metricValue, "metricValue");
    const relativeGain = assertFiniteNumber(input.relativeGain, "relativeGain");
    const isIncumbent = input.isIncumbent ?? true;
    const createdAt = input.createdAt ?? new Date().toISOString();

    return this.withTransaction(() => {
      this.requireRun();

      if (isIncumbent) {
        this.db
          .prepare(
            "UPDATE checkpoints SET is_incumbent = 0 WHERE run_id = ? AND is_incumbent != 0",
          )
          .run(this.runId);
      }

      const result = this.db
        .prepare(
          `INSERT INTO checkpoints (
            run_id, attempt_id, commit_sha, git_ref,
            metric_value, relative_gain, diagnostics_json,
            diff_summary, is_incumbent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.runId,
          attemptId,
          commitSha,
          gitRef,
          metricValue,
          relativeGain,
          input.diagnostics !== undefined
            ? JSON.stringify(input.diagnostics)
            : null,
          input.diffSummary ?? null,
          isIncumbent ? 1 : 0,
          createdAt,
        );

      if (isIncumbent) {
        const now = new Date().toISOString();
        this.db
          .prepare(
            `UPDATE runs
             SET incumbent_sha = ?, incumbent_metric = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(commitSha, metricValue, now, this.runId);
      }

      const id = Number(result.lastInsertRowid);
      const row = this.db
        .prepare("SELECT * FROM checkpoints WHERE id = ? AND run_id = ?")
        .get(id, this.runId) as CheckpointRow | undefined;
      if (!row) {
        throw new Error(`Failed to reload inserted checkpoint ${id}`);
      }
      return rowToCheckpointRecord(row);
    });
  }

  listCheckpoints(): CheckpointRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        "SELECT * FROM checkpoints WHERE run_id = ? ORDER BY id ASC",
      )
      .all(this.runId) as unknown as CheckpointRow[];
    return rows.map(rowToCheckpointRecord);
  }

  getIncumbentCheckpoint(): CheckpointRecord | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(
        `SELECT * FROM checkpoints
         WHERE run_id = ? AND is_incumbent = 1
         ORDER BY id DESC LIMIT 1`,
      )
      .get(this.runId) as CheckpointRow | undefined;
    return row ? rowToCheckpointRecord(row) : undefined;
  }

  /**
   * Returns the top `limit` (default 3) checkpoints ranked best-first.
   * Read-only; excludes base checkpoints (`attemptId === 0` or `gitRef` ending
   * in `/base`) unless `opts.includeBase === true`.
   */
  getTopCheckpoints(
    limit = DEFAULT_TOP_CHECKPOINTS_LIMIT,
    opts?: TopCheckpointsOptions,
  ): CheckpointRecord[] {
    this.assertOpen();
    const safeLimit = assertPositiveInteger(limit, "limit");
    const run = this.requireRun();
    const direction = run.contract.metric.direction;
    const includeBase = opts?.includeBase ?? false;

    const all = this.listCheckpoints();
    const eligible = includeBase
      ? all
      : all.filter((cp) => !isBaseCheckpoint(cp));

    eligible.sort((a, b) => compareCheckpointsBestFirst(a, b, direction));
    return eligible.slice(0, safeLimit);
  }

  /**
   * Enforces top-`keepLimit` (default 3) retention among winning candidate
   * checkpoints in SQLite and returns the pruned checkpoints and git refs so
   * `controller.ts` can delete obsolete `refs/sherpa/<runId>/cp-<id>` refs.
   *
   * Safety invariants:
   * - Base checkpoints (`attemptId === 0` or `gitRef` ending in `/base`) are
   *   never pruned.
   * - The current incumbent checkpoint (`isIncumbent === true`) is always
   *   retained within the `keepLimit` budget.
   */
  pruneCheckpoints(
    keepLimit = DEFAULT_TOP_CHECKPOINTS_LIMIT,
  ): PruneCheckpointsResult {
    const safeLimit = assertPositiveInteger(keepLimit, "keepLimit");

    return this.withTransaction(() => {
      const run = this.requireRun();
      const direction = run.contract.metric.direction;
      const all = this.listCheckpoints();

      const baseCheckpoints: CheckpointRecord[] = [];
      const candidateCheckpoints: CheckpointRecord[] = [];
      for (const cp of all) {
        if (isBaseCheckpoint(cp)) {
          baseCheckpoints.push(cp);
        } else {
          candidateCheckpoints.push(cp);
        }
      }

      candidateCheckpoints.sort((a, b) =>
        compareCheckpointsBestFirst(a, b, direction),
      );

      const retainedIds = new Set<number>();
      const incumbentCandidate = candidateCheckpoints.find(
        (cp) => cp.isIncumbent,
      );
      if (incumbentCandidate) {
        retainedIds.add(incumbentCandidate.id);
      }

      for (const cp of candidateCheckpoints) {
        if (retainedIds.size >= safeLimit) break;
        retainedIds.add(cp.id);
      }

      const retained = candidateCheckpoints.filter((cp) =>
        retainedIds.has(cp.id),
      );
      const pruned = candidateCheckpoints.filter(
        (cp) => !retainedIds.has(cp.id),
      );

      if (pruned.length > 0) {
        const deleteStmt = this.db.prepare(
          "DELETE FROM checkpoints WHERE id = ? AND run_id = ?",
        );
        for (const cp of pruned) {
          deleteStmt.run(cp.id, this.runId);
        }
      }

      const activeRefs = new Set<string>([
        ...baseCheckpoints.map((cp) => cp.gitRef),
        ...retained.map((cp) => cp.gitRef),
      ]);
      const prunedRefs: string[] = [];
      const seenPrunedRef = new Set<string>();
      for (const cp of pruned) {
        if (!activeRefs.has(cp.gitRef) && !seenPrunedRef.has(cp.gitRef)) {
          seenPrunedRef.add(cp.gitRef);
          prunedRefs.push(cp.gitRef);
        }
      }

      return { retained, pruned, prunedRefs };
    });
  }

  /**
   * Deletes all non-base checkpoints matching `commitSha` (e.g. a previously
   * promoted candidate rejected during final clean-build/held-out/verifier
   * audit) and returns the removed rows and git refs safe to delete.
   *
   * Safety invariants:
   * - Never deletes base checkpoints (`attemptId === 0` or `gitRef` ending in `/base`).
   * - Excludes from `removedRefs` any git ref still referenced by a retained or base checkpoint.
   */
  removeCheckpointsBySha(commitSha: string): RemoveCheckpointsResult {
    const validSha = assertNonEmptyString(commitSha, "commitSha");

    return this.withTransaction(() => {
      this.requireRun();
      const all = this.listCheckpoints();

      const removed: CheckpointRecord[] = [];
      const remaining: CheckpointRecord[] = [];
      for (const cp of all) {
        if (cp.commitSha === validSha && !isBaseCheckpoint(cp)) {
          removed.push(cp);
        } else {
          remaining.push(cp);
        }
      }

      if (removed.length > 0) {
        const deleteStmt = this.db.prepare(
          "DELETE FROM checkpoints WHERE id = ? AND run_id = ?",
        );
        for (const cp of removed) {
          deleteStmt.run(cp.id, this.runId);
        }
      }

      const activeRefs = new Set<string>(remaining.map((cp) => cp.gitRef));
      const removedRefs: string[] = [];
      const seenRemovedRef = new Set<string>();
      for (const cp of removed) {
        if (!activeRefs.has(cp.gitRef) && !seenRemovedRef.has(cp.gitRef)) {
          seenRemovedRef.add(cp.gitRef);
          removedRefs.push(cp.gitRef);
        }
      }

      return { removed, removedRefs };
    });
  }

  /**
   * Atomically switches the incumbent pointer to the latest existing checkpoint
   * matching `commitSha` (including the base checkpoint) without inserting a
   * duplicate row. Clears prior `is_incumbent` flags, optionally updates the
   * checkpoint's `metric_value`, and updates `runs.incumbent_sha` and
   * `runs.incumbent_metric`. Returns `undefined` without mutating state if no
   * matching checkpoint exists.
   */
  setIncumbentCheckpoint(
    commitSha: string,
    metricValue?: number,
  ): CheckpointRecord | undefined {
    const validSha = assertNonEmptyString(commitSha, "commitSha");
    const validMetric =
      metricValue !== undefined
        ? assertFiniteNumber(metricValue, "metricValue")
        : undefined;

    return this.withTransaction(() => {
      this.requireRun();
      const target = this.db
        .prepare(
          `SELECT * FROM checkpoints
           WHERE run_id = ? AND commit_sha = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(this.runId, validSha) as CheckpointRow | undefined;

      if (!target) {
        return undefined;
      }

      const nextMetric = validMetric ?? target.metric_value;
      const now = new Date().toISOString();

      this.db
        .prepare(
          "UPDATE checkpoints SET is_incumbent = 0 WHERE run_id = ? AND is_incumbent != 0",
        )
        .run(this.runId);

      this.db
        .prepare(
          `UPDATE checkpoints
           SET is_incumbent = 1, metric_value = ?
           WHERE id = ? AND run_id = ?`,
        )
        .run(nextMetric, target.id, this.runId);

      this.db
        .prepare(
          `UPDATE runs
           SET incumbent_sha = ?, incumbent_metric = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(validSha, nextMetric, now, this.runId);

      const updated = this.db
        .prepare("SELECT * FROM checkpoints WHERE id = ? AND run_id = ?")
        .get(target.id, this.runId) as CheckpointRow | undefined;
      if (!updated) {
        throw new Error(`Failed to reload updated checkpoint ${target.id}`);
      }
      return rowToCheckpointRecord(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Attempts & Trials
  // -------------------------------------------------------------------------

  createAttempt(input: CreateAttemptInput): StoredAttemptRecord {
    const parentSha = assertNonEmptyString(
      input.parentCheckpointSha,
      "parentCheckpointSha",
    );
    const tier = assertClimberTier(input.tier);
    const status = assertAttemptStatus(input.status ?? "running");
    const costUsd = assertNonNegativeFinite(input.costUsd ?? 0, "costUsd");
    const durationMs = Math.round(
      assertNonNegativeFinite(input.durationMs ?? 0, "durationMs"),
    );
    const summary = input.summary ?? "";
    const createdAt = input.createdAt ?? new Date().toISOString();

    return this.withTransaction(() => {
      this.requireRun();
      const result = this.db
        .prepare(
          `INSERT INTO attempts (
            run_id, parent_sha, candidate_sha, tier,
            hypothesis_json, diff_hunk_hash, status,
            failure_type, comparison_json, verifier_json,
            cost_usd, duration_ms, summary, created_at
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
        )
        .run(
          this.runId,
          parentSha,
          tier,
          input.hypothesis !== undefined
            ? JSON.stringify(input.hypothesis)
            : null,
          input.diffHunkHash ?? null,
          status,
          costUsd,
          durationMs,
          summary,
          createdAt,
        );

      const id = Number(result.lastInsertRowid);
      const created = this.getAttempt(id);
      if (!created) {
        throw new Error(`Failed to reload inserted attempt ${id}`);
      }
      return created;
    });
  }

  updateAttempt(
    attemptId: number,
    patch: UpdateAttemptInput,
  ): StoredAttemptRecord {
    const validId = assertPositiveInteger(attemptId, "attemptId");
    if (patch.status !== undefined) assertAttemptStatus(patch.status);
    if (patch.failureType !== undefined) assertFailureType(patch.failureType);
    if (patch.verifier !== undefined) assertVerifierAudit(patch.verifier);
    if (patch.costUsd !== undefined) {
      assertNonNegativeFinite(patch.costUsd, "costUsd");
    }
    if (patch.durationMs !== undefined) {
      assertNonNegativeFinite(patch.durationMs, "durationMs");
    }

    return this.withTransaction(() => {
      const existing = this.getAttempt(validId);
      if (!existing) {
        throw new Error(
          `Attempt ${validId} does not exist in run "${this.runId}"`,
        );
      }

      const nextStatus = patch.status ?? existing.status;
      const nextCandidateSha =
        patch.candidateSha !== undefined
          ? patch.candidateSha
          : existing.candidateSha;
      const nextHypothesis =
        patch.hypothesis !== undefined ? patch.hypothesis : existing.hypothesis;
      const nextDiffHunkHash =
        patch.diffHunkHash !== undefined
          ? patch.diffHunkHash
          : existing.diffHunkHash;
      const nextFailureType =
        patch.failureType !== undefined
          ? patch.failureType
          : existing.failureType;
      const nextComparison =
        patch.comparison !== undefined ? patch.comparison : existing.comparison;
      const nextVerifier =
        patch.verifier !== undefined ? patch.verifier : existing.verifier;
      const nextCostUsd =
        patch.costUsd !== undefined ? patch.costUsd : existing.costUsd;
      const nextDurationMs =
        patch.durationMs !== undefined
          ? Math.round(patch.durationMs)
          : existing.durationMs;
      const nextSummary =
        patch.summary !== undefined ? patch.summary : existing.summary;

      this.db
        .prepare(
          `UPDATE attempts SET
            candidate_sha = ?,
            hypothesis_json = ?,
            diff_hunk_hash = ?,
            status = ?,
            failure_type = ?,
            comparison_json = ?,
            verifier_json = ?,
            cost_usd = ?,
            duration_ms = ?,
            summary = ?
          WHERE id = ? AND run_id = ?`,
        )
        .run(
          nextCandidateSha ?? null,
          nextHypothesis !== undefined ? JSON.stringify(nextHypothesis) : null,
          nextDiffHunkHash ?? null,
          nextStatus,
          nextFailureType ?? null,
          nextComparison !== undefined ? JSON.stringify(nextComparison) : null,
          nextVerifier !== undefined ? JSON.stringify(nextVerifier) : null,
          nextCostUsd,
          nextDurationMs,
          nextSummary,
          validId,
          this.runId,
        );

      const updated = this.getAttempt(validId);
      if (!updated) {
        throw new Error(`Failed to reload updated attempt ${validId}`);
      }
      return updated;
    });
  }

  completeAttempt(
    attemptId: number,
    input: CompleteAttemptInput,
  ): StoredAttemptRecord {
    return this.updateAttempt(attemptId, input);
  }

  getAttempt(attemptId: number): StoredAttemptRecord | undefined {
    this.assertOpen();
    const validId = assertPositiveInteger(attemptId, "attemptId");
    const row = this.db
      .prepare("SELECT * FROM attempts WHERE id = ? AND run_id = ?")
      .get(validId, this.runId) as AttemptRow | undefined;
    return row ? rowToAttemptRecord(row) : undefined;
  }

  /**
   * Lists attempts for this run in chronological order (`id ASC`).
   * When `limit` is specified, returns the most recent `limit` attempts in
   * chronological order.
   */
  listAttempts(limit?: number): StoredAttemptRecord[] {
    this.assertOpen();
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
        return [];
      }
      const safeLimit = Math.floor(limit);
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM attempts WHERE run_id = ? ORDER BY id DESC LIMIT ?
           ) ORDER BY id ASC`,
        )
        .all(this.runId, safeLimit) as unknown as AttemptRow[];
      return rows.map(rowToAttemptRecord);
    }

    const rows = this.db
      .prepare("SELECT * FROM attempts WHERE run_id = ? ORDER BY id ASC")
      .all(this.runId) as unknown as AttemptRow[];
    return rows.map(rowToAttemptRecord);
  }

  recordTrials(
    attemptId: number,
    trials: readonly TrialInput[],
  ): StoredTrialRecord[] {
    const validAttemptId = assertPositiveInteger(attemptId, "attemptId");

    // Pre-validate before opening transaction.
    const prepared = trials.map((trial, idx) => {
      const stage = assertTrialStage(trial.stage);
      const pairIndex =
        trial.pairIndex !== undefined && trial.pairIndex !== null
          ? assertNonNegativeInteger(trial.pairIndex, `trials[${idx}].pairIndex`)
          : null;
      const execOrder =
        trial.execOrder !== undefined && trial.execOrder !== null
          ? assertExecOrder(trial.execOrder)
          : null;
      const metricA =
        trial.metricA !== undefined && trial.metricA !== null
          ? assertFiniteNumber(trial.metricA, `trials[${idx}].metricA`)
          : null;
      const metricB =
        trial.metricB !== undefined && trial.metricB !== null
          ? assertFiniteNumber(trial.metricB, `trials[${idx}].metricB`)
          : null;
      const rssBBytes =
        trial.rssBBytes !== undefined && trial.rssBBytes !== null
          ? Math.round(
              assertNonNegativeFinite(
                trial.rssBBytes,
                `trials[${idx}].rssBBytes`,
              ),
            )
          : null;
      const durationMs = Math.round(
        assertNonNegativeFinite(trial.durationMs, `trials[${idx}].durationMs`),
      );
      const createdAt = trial.createdAt ?? new Date().toISOString();
      return {
        stage,
        pairIndex,
        execOrder,
        metricA,
        metricB,
        rssBBytes,
        oracleOk: trial.oracleOk ? 1 : 0,
        durationMs,
        createdAt,
      };
    });

    return this.withTransaction(() => {
      const attempt = this.getAttempt(validAttemptId);
      if (!attempt) {
        throw new Error(
          `Attempt ${validAttemptId} does not exist in run "${this.runId}"`,
        );
      }

      if (prepared.length === 0) {
        return [];
      }

      const insertStmt = this.db.prepare(
        `INSERT INTO trials (
          attempt_id, stage, pair_index, exec_order,
          metric_a, metric_b, rss_b_bytes,
          oracle_ok, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const selectStmt = this.db.prepare("SELECT * FROM trials WHERE id = ?");

      const inserted: StoredTrialRecord[] = [];
      for (const item of prepared) {
        const res = insertStmt.run(
          validAttemptId,
          item.stage,
          item.pairIndex,
          item.execOrder,
          item.metricA,
          item.metricB,
          item.rssBBytes,
          item.oracleOk,
          item.durationMs,
          item.createdAt,
        );
        const row = selectStmt.get(Number(res.lastInsertRowid)) as
          | TrialRow
          | undefined;
        if (row) {
          inserted.push(rowToTrialRecord(row));
        }
      }
      return inserted;
    });
  }

  listTrials(attemptId: number): StoredTrialRecord[] {
    this.assertOpen();
    const validAttemptId = assertPositiveInteger(attemptId, "attemptId");
    const rows = this.db
      .prepare(
        `SELECT t.* FROM trials t
         JOIN attempts a ON a.id = t.attempt_id
         WHERE t.attempt_id = ? AND a.run_id = ?
         ORDER BY t.id ASC`,
      )
      .all(validAttemptId, this.runId) as unknown as TrialRow[];
    return rows.map(rowToTrialRecord);
  }

  // -------------------------------------------------------------------------
  // Search & Ledger Helpers (for src/field-notes.ts & EvalGate dedupe)
  // -------------------------------------------------------------------------

  /**
   * Returns all diff hunk hashes from completed attempts (`kept`, `discarded`,
   * `failed`, `rejected_cheat`) so duplicate edits are skipped. Excludes
   * in-flight (`running`, `evaluating`) and `aborted` attempts.
   */
  getSeenDiffHunkHashes(): Set<string> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT diff_hunk_hash FROM attempts
         WHERE run_id = ?
           AND diff_hunk_hash IS NOT NULL
           AND diff_hunk_hash != ''
           AND status NOT IN ('running', 'evaluating', 'aborted')`,
      )
      .all(this.runId) as unknown as Array<{ diff_hunk_hash: string }>;
    return new Set(rows.map((r) => r.diff_hunk_hash));
  }

  /**
   * Aggregates attempts into proven wins, failure-typed discards
   * (`valid_regression` | `build_test_failure` | `noise`), and anti-cheat
   * rejections for prompt-cached Field Notes (`src/field-notes.ts`).
   */
  getLedgerSummary(): LedgerSummary {
    const attempts = this.listAttempts();

    const provenWins: LedgerWinEntry[] = [];
    const validRegressions: LedgerFailureEntry[] = [];
    const buildTestFailures: LedgerFailureEntry[] = [];
    const noiseInconclusive: LedgerFailureEntry[] = [];
    const cheatRejections: LedgerCheatRejectionEntry[] = [];
    let abortedCount = 0;

    for (const attempt of attempts) {
      if (attempt.status === "running" || attempt.status === "evaluating") {
        continue;
      }
      if (attempt.status === "aborted") {
        abortedCount += 1;
        continue;
      }
      if (attempt.status === "kept") {
        provenWins.push({
          attemptId: attempt.id,
          tier: attempt.tier,
          ...(attempt.candidateSha !== undefined
            ? { candidateSha: attempt.candidateSha }
            : {}),
          ...(attempt.hypothesis !== undefined
            ? { hypothesis: attempt.hypothesis }
            : {}),
          ...(attempt.comparison !== undefined
            ? {
                relativeDelta: attempt.comparison.relativeDelta,
                medianA: attempt.comparison.medianA,
                medianB: attempt.comparison.medianB,
              }
            : {}),
          summary: attempt.summary,
          createdAt: attempt.createdAt,
        });
        continue;
      }
      if (attempt.status === "rejected_cheat") {
        cheatRejections.push({
          attemptId: attempt.id,
          tier: attempt.tier,
          ...(attempt.hypothesis !== undefined
            ? { hypothesis: attempt.hypothesis }
            : {}),
          reason: attempt.verifier?.reason ?? attempt.summary,
          ...(attempt.verifier?.findings !== undefined
            ? { findings: attempt.verifier.findings }
            : {}),
          summary: attempt.summary,
          createdAt: attempt.createdAt,
        });
        continue;
      }

      // Discarded or failed -> classify by explicit failureType, with safe fallback.
      const resolvedType: FailureType =
        attempt.failureType ??
        (attempt.status === "failed"
          ? "build_test_failure"
          : attempt.comparison !== undefined &&
              attempt.comparison.relativeDelta < 0
            ? "valid_regression"
            : "noise");

      const entry: LedgerFailureEntry = {
        attemptId: attempt.id,
        tier: attempt.tier,
        status: attempt.status,
        failureType: resolvedType,
        ...(attempt.hypothesis !== undefined
          ? { hypothesis: attempt.hypothesis }
          : {}),
        ...(attempt.comparison !== undefined
          ? { relativeDelta: attempt.comparison.relativeDelta }
          : {}),
        summary: attempt.summary,
        createdAt: attempt.createdAt,
      };

      if (resolvedType === "valid_regression") {
        validRegressions.push(entry);
      } else if (resolvedType === "build_test_failure") {
        buildTestFailures.push(entry);
      } else {
        noiseInconclusive.push(entry);
      }
    }

    return {
      provenWins,
      validRegressions,
      buildTestFailures,
      noiseInconclusive,
      cheatRejections,
      counts: {
        total: attempts.length,
        kept: provenWins.length,
        validRegressions: validRegressions.length,
        buildTestFailures: buildTestFailures.length,
        noiseInconclusive: noiseInconclusive.length,
        cheatRejections: cheatRejections.length,
        aborted: abortedCount,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Steering Notes Queue
  // -------------------------------------------------------------------------

  enqueueSteeringNote(
    message: string,
    createdAt?: string,
  ): SteeringNoteRecord {
    const trimmed = assertNonEmptyString(message, "message").trim();
    const ts = createdAt ?? new Date().toISOString();

    return this.withTransaction(() => {
      this.requireRun();
      const res = this.db
        .prepare(
          `INSERT INTO steering_notes (run_id, message, consumed_by_attempt, created_at)
           VALUES (?, ?, NULL, ?)`,
        )
        .run(this.runId, trimmed, ts);
      const id = Number(res.lastInsertRowid);
      const row = this.db
        .prepare("SELECT * FROM steering_notes WHERE id = ? AND run_id = ?")
        .get(id, this.runId) as SteeringNoteRow | undefined;
      if (!row) {
        throw new Error(`Failed to reload inserted steering note ${id}`);
      }
      return rowToSteeringNoteRecord(row);
    });
  }

  listPendingSteeringNotes(): SteeringNoteRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM steering_notes
         WHERE run_id = ? AND consumed_by_attempt IS NULL
         ORDER BY id ASC`,
      )
      .all(this.runId) as unknown as SteeringNoteRow[];
    return rows.map(rowToSteeringNoteRecord);
  }

  listSteeringNotes(): SteeringNoteRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        "SELECT * FROM steering_notes WHERE run_id = ? ORDER BY id ASC",
      )
      .all(this.runId) as unknown as SteeringNoteRow[];
    return rows.map(rowToSteeringNoteRecord);
  }

  markSteeringNotesConsumed(
    noteIds: readonly number[],
    attemptId: number,
  ): number {
    const validAttemptId = assertPositiveInteger(attemptId, "attemptId");
    if (noteIds.length === 0) {
      return 0;
    }
    const validIds = noteIds.map((id, idx) =>
      assertPositiveInteger(id, `noteIds[${idx}]`),
    );

    return this.withTransaction(() => {
      this.requireRun();
      const stmt = this.db.prepare(
        `UPDATE steering_notes
         SET consumed_by_attempt = ?
         WHERE id = ? AND run_id = ? AND consumed_by_attempt IS NULL`,
      );
      let updated = 0;
      for (const noteId of validIds) {
        const res = stmt.run(validAttemptId, noteId, this.runId);
        updated += Number(res.changes);
      }
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Landing & Undo Persistence
  // -------------------------------------------------------------------------

  recordLanding(input: RecordLandingInput): RunRecord {
    const preApplyHeadSha = assertNonEmptyString(
      input.preApplyHeadSha,
      "preApplyHeadSha",
    );
    const landedSha = assertNonEmptyString(input.landedSha, "landedSha");

    return this.withTransaction(() => {
      this.requireRun();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE runs
           SET pre_apply_head_sha = ?, landed_sha = ?, undone_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(preApplyHeadSha, landedSha, now, this.runId);
      return this.requireRun();
    });
  }

  recordUndo(undoneAt?: string): RunRecord {
    const ts =
      undoneAt !== undefined
        ? assertNonEmptyString(undoneAt, "undoneAt")
        : new Date().toISOString();

    return this.withTransaction(() => {
      const current = this.requireRun();
      if (!current.landedSha) {
        throw new Error(
          `Cannot record undo for run "${this.runId}": no landing has been recorded`,
        );
      }
      if (current.undoneAt) {
        throw new Error(
          `Landing for run "${this.runId}" was already undone at ${current.undoneAt}`,
        );
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE runs SET undone_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(ts, now, this.runId);
      return this.requireRun();
    });
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
