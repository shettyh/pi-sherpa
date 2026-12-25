import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_READONLY_ROLE_TIMEOUT_MS,
  generateMorningReport,
  type ControllerSnapshot,
  type CreateAndStartInput,
  type MorningReport,
  type SherpaController,
} from "../controller.ts";
import {
  EvalGate,
  type BaselineCalibrationResult,
  type EvalGateOptions,
  type HeldoutConfig,
} from "../eval-gate.ts";
import {
  DEFAULT_READ_ONLY_TOOL_BUDGETS,
  SCOUT_OUTPUT_SCHEMA,
  type ScoutCandidateTarget,
  type ScoutMetricRecommendation,
  type ScoutOutput,
  type SherpaRunner,
} from "../runner/types.ts";
import {
  findActiveRunId,
  isPathOutsideRepo,
  isRunStatusTerminal,
  type StoredAttemptRecord,
} from "../store.ts";
import {
  DEFAULT_RUN_BUDGET,
  type CalibrationResult,
  type EvalContract,
  type MetricDirection,
  type MetricParserSpec,
  type OracleSpec,
  type RunBudget,
} from "../types.ts";
import type { SherpaRoleModelSpecs } from "../user-config.ts";
import {
  DEFAULT_CACHE_ALLOWLIST,
  ensureGitExclude,
  findActiveTroopRun,
  gitExec,
  hasActiveTroopRun,
  hashFiles,
  normalizePosixRelPath,
} from "../worktree.ts";
import {
  SHERPA_WAKEUP_MESSAGE_TYPE,
  formatEphemeralActiveContext,
  formatMorningReportMarkdown,
  formatRunBrief,
} from "./scrollback.ts";
import { isTerminalRunStatus } from "./widget.ts";

// ---------------------------------------------------------------------------
// Constants & Shared Types
// ---------------------------------------------------------------------------

const MAX_INSPECT_DIFF_PATCH_CHARS = 16_000;
const DEFAULT_INSPECT_LOGS_LIMIT = 20;
const MAX_INSPECT_LOGS_LIMIT = 200;

const UNSTABLE_EXTERNAL_RISK_RE =
  /\b(?:unstable|non-?deterministic|live)\s+(?:external|network|remote|internet|http|api|database|db|i\/o)\b|\bcannot\s+be\s+stabilized\b/i;

export interface CachedScoutBrief {
  readonly repoRoot: string;
  readonly goal: string;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly budget?: Partial<RunBudget>;
  readonly formatted: string;
  readonly goldenValue?: unknown;
  readonly roadmap?: readonly string[];
  readonly baselineArchitectureSummary?: string;
  readonly createdAt: string;
}

export interface SherpaOrchestratorHost {
  readonly env?: NodeJS.ProcessEnv;
  resolveRepoRoot(cwd: string): Promise<string | null> | string | null;
  ensureRunner(ctx: ExtensionContext): {
    readonly runner: SherpaRunner | null;
    readonly rolesError?: string;
  };
  resolveModels(ctx: ExtensionContext): SherpaRoleModelSpecs;
  getEvalGateOptions(): EvalGateOptions | undefined;
  getHeldoutBaseDir(): string | undefined;
  getActiveOrWarmSnapshot(): ControllerSnapshot | null;
  getController(
    ctx: ExtensionContext,
    opts?: { readonly allowTerminal?: boolean; readonly autoResume?: boolean },
  ): Promise<SherpaController | null>;
  startRun(
    ctx: ExtensionContext,
    input: CreateAndStartInput,
  ): Promise<SherpaController>;
  suppressWakeupForRunId(runId: string): () => void;
  clearPauseDedupe(runId: string): void;
  getLastBrief(): CachedScoutBrief | null;
  setLastBrief(brief: CachedScoutBrief | null): void;
  recordTurnOrigin(
    origin: "user" | "autonomous",
    ctx: ExtensionContext,
  ): void;
  resetTurnOrigin?(): void;
  isAutonomousTurn(ctx: ExtensionContext): boolean;
  clearIfIdle(ctx: ExtensionContext, promptText?: string): boolean;
  refreshWidget(
    ctx: ExtensionContext,
    snapshot: ControllerSnapshot | null,
  ): void;
  clearController(ctx: ExtensionContext): void;
  emitCalibrationMilestone?(
    goal: string,
    message: string,
    extra?: {
      readonly metricValue?: number;
      readonly spentUsd?: number;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ): void;
}

// ---------------------------------------------------------------------------
// Formatting & Validation Helpers
// ---------------------------------------------------------------------------

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === "AbortError";
}

function textResult<T>(text: string, details: T) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

export function generateSherpaRunId(): string {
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

function formatMetricCompact(value: number, unit: string): string {
  if (!Number.isFinite(value)) {
    return `${String(value)}${unit ? ` ${unit}` : ""}`;
  }
  const abs = Math.abs(value);
  const formatted =
    abs === 0
      ? "0"
      : abs >= 100
        ? value.toFixed(1)
        : abs >= 1
          ? value.toFixed(2)
          : value.toFixed(3);
  const cleanUnit = unit.trim();
  return cleanUnit ? `${formatted} ${cleanUnit}` : formatted;
}

function formatDeltaPct(
  relativeGain: number,
  direction: MetricDirection,
): string {
  if (!Number.isFinite(relativeGain) || relativeGain === 0) return "0.0%";
  const signed = direction === "lower" ? -relativeGain : relativeGain;
  const pct = signed * 100;
  if (Math.abs(pct) < 0.05) return "0.0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec >= 10 ? sec.toFixed(0) : sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  return `$${amount.toFixed(2)}`;
}

function shortSha(sha: string | undefined): string {
  if (!sha) return "(none)";
  return sha.trim().slice(0, 8);
}

/**
 * Formats a concise, plain-engineering status summary for `sherpa_inspect(action="status")`
 * and bare `/sherpa`.
 */
export function formatSherpaStatusReport(snapshot: ControllerSnapshot): string {
  const baseStr = formatMetricCompact(
    snapshot.baselineMetric,
    snapshot.metricUnit,
  );
  const bestStr = formatMetricCompact(
    snapshot.incumbentMetric,
    snapshot.metricUnit,
  );
  const deltaStr = formatDeltaPct(
    snapshot.relativeGainFromBaseline,
    snapshot.metricDirection,
  );
  const statusStr =
    snapshot.status === "paused" && snapshot.pauseReason
      ? `paused (${snapshot.pauseReason})`
      : `${snapshot.status} (${snapshot.phase})`;

  const lines: string[] = [
    `pi-sherpa — ${snapshot.goal}`,
    `  Run:       ${snapshot.runId} · ${statusStr}`,
    `  Metric:    ${snapshot.metricName}: ${baseStr} -> ${bestStr} (${deltaStr})`,
    `  Progress:  ${snapshot.usage.attemptsUsed}/${snapshot.budget.maxAttempts} runs · ${formatUsd(snapshot.usage.spentUsd)}/${formatUsd(snapshot.budget.maxBudgetUsd)} · ${formatDurationMs(snapshot.usage.elapsedMs)}/${formatDurationMs(snapshot.budget.maxWallClockMs)}`,
    `  Stalls:    fast ${snapshot.searchPolicy.fastStalls}/${snapshot.budget.fastStallLimit} · deep ${snapshot.searchPolicy.deepStalls}/${snapshot.budget.deepStallLimit} · mode ${snapshot.searchPolicy.mode}`,
    `  Base/Best: ${shortSha(snapshot.baseSha)} (${snapshot.baseBranch}) -> ${shortSha(snapshot.incumbentSha)}`,
  ];

  if (snapshot.activeAttempt) {
    const a = snapshot.activeAttempt;
    const detail =
      a.hypothesisSummary ??
      a.lastSubagentUpdate?.currentAction ??
      a.stage ??
      a.phase;
    lines.push(`  Active:    run #${a.attemptId} [${a.tier}] ${a.phase} — ${detail}`);
  }

  if (snapshot.latestWinner) {
    const w = snapshot.latestWinner;
    lines.push(
      `  Winner:    run #${w.attemptId} (${shortSha(w.commitSha)}, ${w.gitRef}) · ${formatMetricCompact(w.metricValue, snapshot.metricUnit)} (${formatDeltaPct(w.relativeGain, snapshot.metricDirection)})`,
    );
  }

  if (snapshot.pendingSteeringCount > 0) {
    lines.push(`  Steering:  ${snapshot.pendingSteeringCount} queued note(s)`);
  }

  if (snapshot.landing) {
    const l = snapshot.landing;
    if (l.undoneAt) {
      lines.push(`  Landing:   undone at ${l.undoneAt}`);
    } else if (l.strategyUsed === "branch" || l.fallbackBranch) {
      lines.push(
        `  Landing:   saved on review branch ${l.fallbackBranch ?? "sherpa/result"}${l.fallbackReason ? ` (${l.fallbackReason})` : ""}`,
      );
    } else if (l.landedSha) {
      lines.push(
        `  Landing:   applied (${l.strategyUsed ?? "ff"}) on ${l.targetBranch ?? snapshot.baseBranch} (${shortSha(l.preApplyHeadSha)}..${shortSha(l.landedSha)})${l.keptBenchPath ? ` + bench ${l.keptBenchPath}` : ""}`,
      );
    }
  }

  if (snapshot.lastMessage) {
    lines.push(`  Last:      ${snapshot.lastMessage}`);
  }

  return lines.join("\n");
}

function isInternalSherpaPath(rawPath: string): boolean {
  const norm = normalizePosixRelPath(rawPath);
  return norm === ".pi/sherpa" || norm.startsWith(".pi/sherpa/");
}

/**
 * Excludes `.pi/sherpa/**` ephemeral paths from lockedFileHashes because
 * `.pi/sherpa/` is git-excluded and does not exist inside `slot-a`/`slot-b` worktrees.
 */
function filterHashableLockedPaths(paths: readonly string[]): string[] {
  return paths
    .map((p) => normalizePosixRelPath(p.trim()))
    .filter((p) => p.length > 0 && !isInternalSherpaPath(p));
}

function shellQuoteIfNeeded(p: string): string {
  if (/^[A-Za-z0-9._/@%+=:,/-]+$/.test(p)) {
    return p;
  }
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * If an auto-drafted ephemeral harness path (e.g. `.pi/sherpa/bench.mjs`) is
 * referenced relatively inside `evalCommand` and exists in `repoRoot`, rewrite
 * that token to an absolute path so it resolves identically inside `slot-a` and `slot-b`.
 */
function resolveEphemeralHarnessCommand(
  repoRoot: string,
  evalCommand: string,
  ephemeralHarnessPath?: string,
): string {
  if (!ephemeralHarnessPath?.trim()) {
    return evalCommand;
  }
  const norm = normalizePosixRelPath(ephemeralHarnessPath.trim());
  if (!isInternalSherpaPath(norm)) {
    return evalCommand;
  }
  const absPath = path.resolve(repoRoot, norm);
  if (!existsSync(absPath)) {
    return evalCommand;
  }
  if (evalCommand.includes(absPath)) {
    return evalCommand;
  }
  const quotedAbs = shellQuoteIfNeeded(absPath);
  const re = new RegExp(
    `(^|\\s)(?:\\./)?${escapeRegExp(norm)}(?=$|\\s|["'])`,
    "g",
  );
  return evalCommand.replace(re, `$1${quotedAbs}`);
}

function scoutMetricToParserSpec(
  metric: ScoutMetricRecommendation,
): MetricParserSpec {
  if (metric.extractMode === "regex") {
    const regex = metric.extractRegex?.trim();
    if (!regex) {
      throw new Error(
        'Metric extractMode "regex" requires a non-empty extractRegex.',
      );
    }
    // Validate regex compiles.
    new RegExp(regex);
    return {
      name: metric.name.trim(),
      unit: metric.unit.trim(),
      direction: metric.direction,
      kind: metric.kind,
      extract: { regex },
    };
  }
  return {
    name: metric.name.trim(),
    unit: metric.unit.trim(),
    direction: metric.direction,
    kind: metric.kind,
    extract: metric.extractMode,
  };
}

function hasUnstableExternalRisk(risks: readonly string[] | undefined): boolean {
  if (!risks || risks.length === 0) return false;
  return risks.some((r) => UNSTABLE_EXTERNAL_RISK_RE.test(r));
}

function buildScoutPrompt(args: {
  readonly goal: string;
  readonly selectedTargetId?: string;
  readonly evalCommand?: string;
  readonly smokeCommand?: string;
  readonly fullTestCommand?: string;
  readonly editablePaths?: readonly string[];
  readonly lockedPaths?: readonly string[];
  readonly metric?: ScoutMetricRecommendation;
  readonly oracle?: OracleSpec;
}): string {
  const lines: string[] = [
    "# Phase 0 Optimization Scout & Harness Discovery",
    "",
    `Goal: ${args.goal.trim()}`,
  ];

  if (args.selectedTargetId?.trim()) {
    lines.push(`Selected target ID: ${args.selectedTargetId.trim()}`);
  }

  const hints: string[] = [];
  if (args.evalCommand) hints.push(`evalCommand: ${args.evalCommand}`);
  if (args.smokeCommand) hints.push(`smokeCommand: ${args.smokeCommand}`);
  if (args.fullTestCommand) hints.push(`fullTestCommand: ${args.fullTestCommand}`);
  if (args.editablePaths?.length) {
    hints.push(`editablePaths: ${args.editablePaths.join(", ")}`);
  }
  if (args.lockedPaths?.length) {
    hints.push(`lockedPaths: ${args.lockedPaths.join(", ")}`);
  }
  if (args.metric) {
    hints.push(`metric: ${JSON.stringify(args.metric)}`);
  }
  if (args.oracle) {
    hints.push(`oracle: ${JSON.stringify(args.oracle)}`);
  }
  if (hints.length > 0) {
    lines.push("", "User-provided constraints / overrides:", ...hints.map((h) => `- ${h}`));
  }

  lines.push(
    "",
    "Instructions:",
    "1. Inspect the repository (read-only) to understand the codebase, tests, and hot paths.",
    "2. Ambiguity check: if the goal is broad/vague (multiple distinct measurable targets) and no `selectedTargetId` or `evalCommand` was given, set `ambiguous: true` and return a concise `candidateTargets` list with detected baselines without drafting a harness.",
    "3. Otherwise, locate an existing benchmark/eval command OR draft a single parameterized ephemeral harness under `.pi/sherpa/bench.<ext>` (never tracked by Git) supporting `--seed` / `--scale` and emitting `METRIC <name>=<val>` (plus optional `DIAG <phase>=<ms>` lines and `ORACLE_VALUE <json>` when deterministic).",
    "4. Recommend `evalCommand`, `fullTestCommand`, optional `smokeCommand`, `metric`, `oracleRecommendation` (`exact-hash` | `numeric-tol` | `tests-only`), `editablePaths`, `lockedPaths`, a 3-5 step `roadmap`, and any `risks` (explicitly flag unstable live external network/I/O dependencies if present).",
    "5. Return valid `ScoutOutput` JSON.",
  );

  return lines.join("\n");
}

function formatAmbiguityPickList(
  goal: string,
  summary: string,
  targets: readonly ScoutCandidateTarget[],
): string {
  const lines: string[] = [
    `pi-sherpa Scout — Multiple measurable targets detected for "${goal}"`,
    "",
    summary,
    "",
  ];

  if (targets.length > 0) {
    lines.push("Select one target (or refine the goal) to calibrate:");
    targets.forEach((t, idx) => {
      const baseline = t.baselineSummary ? ` · ${t.baselineSummary}` : "";
      const cmd = t.evalCommand ? ` (\`${t.evalCommand}\`)` : "";
      lines.push(`  ${idx + 1}) [${t.id}] ${t.label}${baseline}${cmd}`);
    });
  } else {
    lines.push(
      "Clarify which specific latency, throughput, memory, bundle, or build metric to optimize, then re-run `sherpa_scout`.",
    );
  }

  lines.push(
    "",
    "Ask the user to pick one target and re-run `sherpa_scout` with `selectedTargetId` (or the narrowed goal).",
  );
  return lines.join("\n");
}

function formatMeasurabilityRefusal(
  goal: string,
  contract: EvalContract,
  calRes: BaselineCalibrationResult,
  risks?: readonly string[],
): string {
  const lines: string[] = [
    `pi-sherpa Measurability Gate Refused — "${goal}"`,
    "",
    "Optimization loop was NOT started (0 climber tokens spent) because baseline measurement did not meet safety thresholds:",
    "",
    "Blockers:",
    ...calRes.blockers.map((b) => `- ${b}`),
  ];

  if (calRes.calibration.samples.length > 0) {
    lines.push(
      "",
      "Measured baseline:",
      `- Metric (${contract.metric.name}): median ${formatMetricCompact(calRes.calibration.median, contract.metric.unit)} ± ${formatMetricCompact(calRes.calibration.mad, contract.metric.unit)} (CV ${(calRes.calibration.cv * 100).toFixed(2)}%, trial ${Math.round(calRes.calibration.trialDurationMs)}ms)`,
    );
  }

  if (calRes.warnings.length > 0) {
    lines.push("", "Warnings:", ...calRes.warnings.map((w) => `- ${w}`));
  }

  if (risks && risks.length > 0) {
    lines.push("", "Scout risks:", ...risks.map((r) => `- ${r}`));
  }

  lines.push(
    "",
    "Recommended next step: fix failing baseline tests, isolate external network/I/O behind a deterministic local fixture, or scale the benchmark workload into the 0.5–3.0s/trial sweet spot before retrying `sherpa_scout`.",
  );

  return lines.join("\n");
}

function validateEvalContractAndCalibration(
  repoRoot: string,
  contract: EvalContract,
  calibration: CalibrationResult,
): string | null {
  if (!contract.evalCommand?.trim()) {
    return "EvalContract.evalCommand must be a non-empty string.";
  }
  if (!contract.fullTestCommand?.trim()) {
    return "EvalContract.fullTestCommand must be a non-empty string.";
  }
  if (!contract.metric?.name?.trim()) {
    return "EvalContract.metric.name must be a non-empty string.";
  }
  if (
    contract.metric.direction !== "lower" &&
    contract.metric.direction !== "higher"
  ) {
    return `Invalid EvalContract.metric.direction "${String(contract.metric.direction)}".`;
  }
  if (
    contract.metric.kind !== "hardware_sensitive" &&
    contract.metric.kind !== "deterministic"
  ) {
    return `Invalid EvalContract.metric.kind "${String(contract.metric.kind)}".`;
  }
  if (
    contract.metric.extract !== "metric_line" &&
    contract.metric.extract !== "wall_clock_ms"
  ) {
    if (
      !contract.metric.extract ||
      typeof contract.metric.extract !== "object" ||
      typeof contract.metric.extract.regex !== "string" ||
      !contract.metric.extract.regex.trim()
    ) {
      return "EvalContract.metric.extract must be 'metric_line', 'wall_clock_ms', or { regex: string }.";
    }
    try {
      new RegExp(contract.metric.extract.regex);
    } catch (err) {
      return `Invalid EvalContract.metric.extract.regex: ${formatError(err)}`;
    }
  }
  if (
    contract.oracle?.mode !== "exact-hash" &&
    contract.oracle?.mode !== "numeric-tol" &&
    contract.oracle?.mode !== "tests-only"
  ) {
    return `Invalid EvalContract.oracle.mode "${String(contract.oracle?.mode)}".`;
  }
  if (
    contract.heldoutConfigPath &&
    !isPathOutsideRepo(repoRoot, contract.heldoutConfigPath)
  ) {
    return `EvalContract.heldoutConfigPath "${contract.heldoutConfigPath}" must be outside repository root "${repoRoot}".`;
  }
  if (!Array.isArray(calibration.samples) || calibration.samples.length === 0) {
    return "CalibrationResult.samples must contain at least one baseline sample.";
  }
  if (!Number.isFinite(calibration.median)) {
    return "CalibrationResult.median must be a finite number.";
  }
  if (!Number.isFinite(calibration.mad) || calibration.mad < 0) {
    return "CalibrationResult.mad must be a finite non-negative number.";
  }
  if (!Number.isFinite(calibration.cv) || calibration.cv < 0) {
    return "CalibrationResult.cv must be a finite non-negative number.";
  }
  if (
    !Number.isFinite(calibration.trialDurationMs) ||
    calibration.trialDurationMs < 0
  ) {
    return "CalibrationResult.trialDurationMs must be a finite non-negative number.";
  }
  return null;
}

function formatAttemptDetail(
  attempt: StoredAttemptRecord,
  ctrl: SherpaController,
): string {
  const snap = ctrl.getSnapshot();
  const trials = ctrl.store.listTrials(attempt.id);
  const lines: string[] = [
    `Attempt #${attempt.id} [${attempt.tier}] — ${attempt.status}${attempt.failureType ? ` (${attempt.failureType})` : ""}`,
    `  Parent SHA:    ${shortSha(attempt.parentCheckpointSha)}`,
    `  Candidate SHA: ${shortSha(attempt.candidateSha)}`,
    `  Cost / Time:   ${formatUsd(attempt.costUsd)} · ${formatDurationMs(attempt.durationMs)}`,
    `  Summary:       ${attempt.summary}`,
  ];

  if (attempt.hypothesis) {
    lines.push(
      `  Hotspot:       ${attempt.hypothesis.targetHotspot}`,
      `  Mechanism:     ${attempt.hypothesis.singleMechanism}`,
      `  Expected:      ${attempt.hypothesis.expectedDelta}`,
      `  Rationale:     ${attempt.hypothesis.rationale}`,
    );
  }

  if (attempt.comparison) {
    const c = attempt.comparison;
    const deltaStr = formatDeltaPct(c.relativeDelta, snap.metricDirection);
    const lowStr = formatDeltaPct(c.ci95Low, snap.metricDirection);
    const highStr = formatDeltaPct(c.ci95High, snap.metricDirection);
    const ciRange =
      snap.metricDirection === "lower"
        ? `[${highStr}, ${lowStr}]`
        : `[${lowStr}, ${highStr}]`;
    lines.push(
      `  Comparison:    ${formatMetricCompact(c.medianA, snap.metricUnit)} -> ${formatMetricCompact(c.medianB, snap.metricUnit)} (${deltaStr}, 95% CI ${ciRange}, p=${c.signFlipPValue.toFixed(5)}, K=${c.pairCount}, noiseFloor=${(c.noiseFloor * 100).toFixed(2)}%, accepted=${c.accepted})`,
    );
  }

  if (attempt.verifier) {
    lines.push(
      `  Verifier:      ${attempt.verifier.verdict} — ${attempt.verifier.reason}`,
    );
    if (attempt.verifier.findings?.length) {
      for (const f of attempt.verifier.findings) {
        lines.push(`    - ${f}`);
      }
    }
  }

  if (trials.length > 0) {
    lines.push(`  Trials (${trials.length}):`);
    for (const t of trials.slice(0, 30)) {
      const order = t.execOrder ? ` ${t.execOrder}` : "";
      const aVal =
        t.metricA !== null && t.metricA !== undefined
          ? `A=${t.metricA.toFixed(3)}`
          : "";
      const bVal =
        t.metricB !== null && t.metricB !== undefined
          ? `B=${t.metricB.toFixed(3)}`
          : "";
      const metrics = [aVal, bVal].filter(Boolean).join(" ");
      lines.push(
        `    - [${t.stage}${t.pairIndex !== null && t.pairIndex !== undefined ? `#${t.pairIndex}` : ""}${order}] ${metrics} oracle=${t.oracleOk ? "ok" : "FAIL"} (${t.durationMs}ms)`,
      );
    }
    if (trials.length > 30) {
      lines.push(`    - ... (+${trials.length - 30} more trials)`);
    }
  }

  return lines.join("\n");
}

function formatLedgerReport(ctrl: SherpaController, limit?: number): string {
  const snap = ctrl.getSnapshot();
  const ledger = ctrl.store.getLedgerSummary();
  const cap = limit !== undefined ? Math.min(Math.max(1, limit), MAX_INSPECT_LOGS_LIMIT) : 50;

  const lines: string[] = [
    `pi-sherpa Ledger — ${snap.runId} (${snap.goal})`,
    `Counts: ${ledger.counts.total} total · ${ledger.counts.kept} kept · ${ledger.counts.validRegressions} regressed · ${ledger.counts.buildTestFailures} build/test failed · ${ledger.counts.noiseInconclusive} noise · ${ledger.counts.cheatRejections} anti-cheat · ${ledger.counts.aborted} aborted`,
  ];

  const pushSection = (title: string, items: readonly string[]): void => {
    if (items.length === 0) return;
    lines.push("", `${title}:`);
    for (const item of items.slice(-cap)) {
      lines.push(`  - ${item}`);
    }
  };

  pushSection(
    "Proven Wins",
    ledger.provenWins.map((w) => {
      const delta =
        w.relativeDelta !== undefined
          ? ` (${formatDeltaPct(w.relativeDelta, snap.metricDirection)})`
          : "";
      const mech = w.hypothesis
        ? `${w.hypothesis.targetHotspot} | ${w.hypothesis.singleMechanism}`
        : w.summary;
      return `#${w.attemptId} [${w.tier}] ${mech}${delta}`;
    }),
  );

  pushSection(
    "Valid Regressions",
    ledger.validRegressions.map((r) => {
      const mech = r.hypothesis
        ? `${r.hypothesis.targetHotspot} | ${r.hypothesis.singleMechanism}: `
        : "";
      return `#${r.attemptId} [${r.tier}] ${mech}${r.summary}`;
    }),
  );

  pushSection(
    "Build / Test Failures (eligible to retry)",
    ledger.buildTestFailures.map((f) => {
      const mech = f.hypothesis ? `${f.hypothesis.singleMechanism}: ` : "";
      return `#${f.attemptId} [${f.tier}] ${mech}${f.summary}`;
    }),
  );

  pushSection(
    "Noise / Inconclusive",
    ledger.noiseInconclusive.map((n) => {
      const mech = n.hypothesis ? `${n.hypothesis.singleMechanism}: ` : "";
      return `#${n.attemptId} [${n.tier}] ${mech}${n.summary}`;
    }),
  );

  pushSection(
    "Anti-Cheat Rejections",
    ledger.cheatRejections.map((c) => {
      const mech = c.hypothesis ? `${c.hypothesis.singleMechanism}: ` : "";
      return `#${c.attemptId} [${c.tier}] ${mech}${c.reason}`;
    }),
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// TypeBox Parameter Schemas for the 4 Orchestrator Tools
// ---------------------------------------------------------------------------

const MetricDirectionSchema = Type.Union([
  Type.Literal("lower"),
  Type.Literal("higher"),
]);

const MetricKindSchema = Type.Union([
  Type.Literal("hardware_sensitive"),
  Type.Literal("deterministic"),
]);

const OracleModeSchema = Type.Union([
  Type.Literal("exact-hash"),
  Type.Literal("numeric-tol"),
  Type.Literal("tests-only"),
]);

const OracleSpecSchema = Type.Object({
  mode: OracleModeSchema,
  relativeTolerance: Type.Optional(Type.Number({ minimum: 0 })),
  absoluteTolerance: Type.Optional(Type.Number({ minimum: 0 })),
});

const BudgetOverridesSchema = Type.Object({
  maxWallClockMs: Type.Optional(Type.Integer({ minimum: 1 })),
  maxBudgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  maxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
  fastStallLimit: Type.Optional(Type.Integer({ minimum: 1 })),
  deepStallLimit: Type.Optional(Type.Integer({ minimum: 1 })),
});

const ScoutMetricOverrideSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  unit: Type.String(),
  direction: MetricDirectionSchema,
  kind: MetricKindSchema,
  extractMode: Type.Union([
    Type.Literal("metric_line"),
    Type.Literal("wall_clock_ms"),
    Type.Literal("regex"),
  ]),
  extractRegex: Type.Optional(Type.String({ minLength: 1 })),
});

const EvalContractSchema = Type.Object({
  evalCommand: Type.String({ minLength: 1 }),
  smokeCommand: Type.Optional(Type.String({ minLength: 1 })),
  fullTestCommand: Type.String({ minLength: 1 }),
  metric: Type.Object({
    name: Type.String({ minLength: 1 }),
    unit: Type.String(),
    direction: MetricDirectionSchema,
    kind: MetricKindSchema,
    extract: Type.Union([
      Type.Literal("metric_line"),
      Type.Literal("wall_clock_ms"),
      Type.Object({ regex: Type.String({ minLength: 1 }) }),
    ]),
  }),
  oracle: OracleSpecSchema,
  editablePaths: Type.Array(Type.String({ minLength: 1 })),
  lockedPaths: Type.Array(Type.String({ minLength: 1 })),
  lockedFileHashes: Type.Optional(Type.Record(Type.String(), Type.String())),
  heldoutConfigPath: Type.Optional(Type.String({ minLength: 1 })),
  cacheAllowlist: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  guardrails: Type.Optional(
    Type.Object({
      maxRssBytes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      allowNewDependencies: Type.Optional(Type.Boolean()),
    }),
  ),
  ephemeralHarnessPath: Type.Optional(Type.String({ minLength: 1 })),
});

const CalibrationResultSchema = Type.Object({
  samples: Type.Array(Type.Number(), { minItems: 1 }),
  median: Type.Number(),
  mad: Type.Number({ minimum: 0 }),
  cv: Type.Number({ minimum: 0 }),
  trialDurationMs: Type.Number({ minimum: 0 }),
  goldenDigest: Type.Optional(Type.String()),
  phaseDiagnostics: Type.Optional(Type.Record(Type.String(), Type.Number())),
  warning: Type.Optional(Type.String()),
});

const HeldoutConfigSchema = Type.Object({
  seed: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  scale: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  extraArgs: Type.Optional(Type.Array(Type.String())),
  command: Type.Optional(Type.String({ minLength: 1 })),
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  goldenDigest: Type.Optional(Type.String()),
  pairCount: Type.Optional(Type.Integer({ minimum: 1 })),
});

// ---------------------------------------------------------------------------
// Wait-Until-Settled & Morning Report Helper
// ---------------------------------------------------------------------------

async function awaitSettledAndBuildReport(
  host: SherpaOrchestratorHost,
  ctx: ExtensionContext,
  ctrl: SherpaController,
  signal: AbortSignal | undefined,
): Promise<{
  readonly detached: boolean;
  readonly snapshot: ControllerSnapshot;
  readonly report?: MorningReport;
  readonly text: string;
}> {
  if (signal?.aborted) {
    const snap = ctrl.getSnapshot();
    return {
      detached: true,
      snapshot: snap,
      text: `Detached from waiting on pi-sherpa run ${snap.runId} (status: ${snap.status}); optimization continues in the background.`,
    };
  }

  let finalSnap: ControllerSnapshot;
  try {
    finalSnap = await ctrl.waitUntilSettled(signal);
  } catch (err) {
    if (isAbortError(err, signal)) {
      const snap = ctrl.getSnapshot();
      return {
        detached: true,
        snapshot: snap,
        text: `Detached from waiting on pi-sherpa run ${snap.runId} (status: ${snap.status}); optimization continues in the background.`,
      };
    }
    throw err;
  }

  host.refreshWidget(ctx, finalSnap);

  if (!ctrl.store.isClosed()) {
    const run = ctrl.store.getRun();
    const report = generateMorningReport(finalSnap, ctrl.store);
    const md = formatMorningReportMarkdown(report, {
      hasEphemeralBench: Boolean(run?.contract.ephemeralHarnessPath),
      ...(finalSnap.landing ? { landing: finalSnap.landing } : {}),
    });
    return {
      detached: false,
      snapshot: finalSnap,
      report,
      text: md,
    };
  }

  return {
    detached: false,
    snapshot: finalSnap,
    text: formatSherpaStatusReport(finalSnap),
  };
}

// ---------------------------------------------------------------------------
// Hook & 4-Tool Registration Entrypoint
// ---------------------------------------------------------------------------

export function registerSherpaOrchestratorHooksAndTools(
  pi: ExtensionAPI,
  host: SherpaOrchestratorHost,
): void {
  const env = host.env ?? process.env;
  // Defense-in-depth: never register orchestrator tools/hooks inside spawned subagents.
  if (env.PI_SUBAGENT_CHILD === "1") {
    return;
  }

  // -------------------------------------------------------------------------
  // Lifecycle Hooks: Turn Origin Tracking + Ephemeral Context + Idle Widget Dismissal
  // -------------------------------------------------------------------------
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", (event, ctx) => {
      const rawEv = event as {
        messageType?: string;
        prompt?: string;
        message?: { customType?: string };
      };

      if (rawEv.messageType === "user") {
        host.recordTurnOrigin("user", ctx);
      } else if (rawEv.messageType === "custom") {
        // Fail closed: BeforeAgentStartCustomEvent only fires for extension-triggered
        // `pi.sendMessage(..., { triggerTurn: true })` autonomous turns, never human input.
        host.recordTurnOrigin("autonomous", ctx);
      }

      const snap = host.getActiveOrWarmSnapshot();

      // Dismiss finished warm widgets & context once the user moves on to unrelated chat
      // (ensures `pi-troop` `↓` is never starved and idle context is 0 tokens).
      if (
        snap &&
        isTerminalRunStatus(snap.status) &&
        rawEv.messageType === "user" &&
        typeof rawEv.prompt === "string" &&
        rawEv.prompt.trim().length > 0
      ) {
        const dismissed = host.clearIfIdle(ctx, rawEv.prompt);
        if (dismissed) {
          return undefined;
        }
      }

      const block = formatEphemeralActiveContext(host.getActiveOrWarmSnapshot());
      if (!block) {
        return undefined;
      }

      return {
        systemPrompt: `${event.systemPrompt}\n\n${block}`,
      };
    });

    // Track queued followUp/steer messages delivered mid-stream (where before_agent_start does not re-fire).
    pi.on("message_start", (event, ctx) => {
      const msg = (event as {
        message?: { role?: string; customType?: string };
      }).message;
      if (!msg) return;
      if (msg.role === "user") {
        host.recordTurnOrigin("user", ctx);
      } else if (
        msg.role === "custom" &&
        msg.customType === SHERPA_WAKEUP_MESSAGE_TYPE
      ) {
        host.recordTurnOrigin("autonomous", ctx);
      }
    });

    // Reset per-turn origin when an agent loop ends so a finished autonomous wakeup
    // can never bleed into a subsequent human-initiated turn.
    pi.on("agent_end", () => {
      host.resetTurnOrigin?.();
    });
  }

  if (typeof pi.registerTool !== "function") {
    return;
  }

  // -------------------------------------------------------------------------
  // 1. sherpa_scout
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "sherpa_scout",
    label: "Sherpa Scout",
    description:
      "Run Phase 0 discovery (`sherpa-scout`), baseline calibration (`EvalGate.calibrateBaseline`), and Measurability Gate (`assessMeasurability`). Returns an ambiguity pick-list when the goal is vague, a measurability refusal diagnostic when baseline tests fail or noise exceeds thresholds, or a calibrated EvalContract + 15-second Brief ready for user confirmation.",
    promptSnippet:
      "Scout the repo, calibrate baseline metrics, enforce the Measurability Gate, and prepare a 15-second pi-sherpa Brief before starting an optimization loop.",
    promptGuidelines: [
      "Always run `sherpa_scout` first and present the calibrated 15-second Brief (or ambiguity pick-list / measurability refusal) to the user before calling `sherpa_start`.",
    ],
    parameters: Type.Object({
      goal: Type.String({
        minLength: 1,
        description: "Plain-English optimization goal (e.g. 'Speed up JSON query planner').",
      }),
      selectedTargetId: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Target ID chosen by the user from a prior ambiguity pick-list.",
        }),
      ),
      evalCommand: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional explicit benchmark/eval command override.",
        }),
      ),
      smokeCommand: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional explicit fast build/smoke check command override.",
        }),
      ),
      fullTestCommand: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional explicit full correctness test suite command override.",
        }),
      ),
      editablePaths: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: "Optional repo-relative editable paths/globs.",
        }),
      ),
      lockedPaths: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: "Optional repo-relative locked paths/globs.",
        }),
      ),
      metric: Type.Optional(ScoutMetricOverrideSchema),
      oracle: Type.Optional(OracleSpecSchema),
      cacheAllowlist: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      maxRssBytes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      allowNewDependencies: Type.Optional(Type.Boolean()),
      budget: Type.Optional(BudgetOverridesSchema),
      hasUnstableExternalDependency: Type.Optional(
        Type.Boolean({
          description:
            "Set true if the benchmark relies on unstable external network/I/O that cannot be stabilized.",
        }),
      ),
      skipScoutAgent: Type.Optional(
        Type.Boolean({
          description:
            "Skip spawning sherpa-scout when evalCommand, fullTestCommand, and metric are already explicitly provided.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const repoRoot = await host.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        return textResult(
          "pi-sherpa requires a Git repository (could not resolve repository root from cwd).",
          { ok: false, status: "error", reason: "not_a_git_repo" },
        );
      }

      await ensureGitExclude(repoRoot, ".pi/sherpa/");

      const hasExplicitContractInputs = Boolean(
        params.evalCommand && params.fullTestCommand && params.metric,
      );
      const shouldRunScoutAgent = !(
        params.skipScoutAgent === true && hasExplicitContractInputs
      );

      let scoutOutput: ScoutOutput | undefined;
      let scoutCostUsd = 0;

      if (shouldRunScoutAgent) {
        const { runner, rolesError } = host.ensureRunner(ctx);
        if (!runner) {
          return textResult(
            rolesError ??
              "sherpa_scout cannot run: pi-subagents runtime roles are unavailable.",
            { ok: false, status: "error", reason: "runner_unavailable" },
          );
        }

        const roleModels = host.resolveModels(ctx);
        const scoutModelSpec = roleModels.roles["sherpa-scout"];
        const scoutPrompt = buildScoutPrompt({
          goal: params.goal,
          selectedTargetId: params.selectedTargetId,
          evalCommand: params.evalCommand,
          smokeCommand: params.smokeCommand,
          fullTestCommand: params.fullTestCommand,
          editablePaths: params.editablePaths,
          lockedPaths: params.lockedPaths,
          metric: params.metric,
          oracle: params.oracle,
        });

        const scoutRes = await runner.run<ScoutOutput>({
          role: "sherpa-scout",
          cwd: repoRoot,
          prompt: scoutPrompt,
          ...(scoutModelSpec ? { model: scoutModelSpec.model } : {}),
          ...(scoutModelSpec?.thinking
            ? { thinking: scoutModelSpec.thinking }
            : {}),
          timeoutMs: DEFAULT_READONLY_ROLE_TIMEOUT_MS,
          toolBudget: DEFAULT_READ_ONLY_TOOL_BUDGETS["sherpa-scout"],
          structuredSchema: SCOUT_OUTPUT_SCHEMA,
          signal,
          ownerRunId: `scout-${randomBytes(3).toString("hex")}`,
          nodeId: "phase0-scout",
        });

        scoutCostUsd = Math.max(0, scoutRes.costUsd);

        if (scoutRes.aborted || signal?.aborted) {
          return textResult("Phase 0 scouting aborted.", {
            ok: false,
            status: "aborted",
            goal: params.goal,
            scoutCostUsd,
          });
        }

        if (!scoutRes.ok || !scoutRes.structured) {
          return textResult(
            `Phase 0 scout failed: ${scoutRes.error ?? "sherpa-scout returned no structured output"}`,
            {
              ok: false,
              status: "scout_failed",
              goal: params.goal,
              error: scoutRes.error ?? "No structured scout output",
              scoutCostUsd,
            },
          );
        }

        scoutOutput = scoutRes.structured;

        // Branch 1: Ambiguity pick-list (goal is vague & no explicit evalCommand override).
        if (scoutOutput.ambiguous === true && !params.evalCommand) {
          const targets = scoutOutput.candidateTargets ?? [];
          const text = formatAmbiguityPickList(
            params.goal,
            scoutOutput.summary,
            targets,
          );
          return textResult(text, {
            ok: true,
            status: "ambiguous",
            goal: params.goal,
            summary: scoutOutput.summary,
            candidateTargets: targets,
            scoutCostUsd,
          });
        }
      }

      // Assemble candidate EvalContract from explicit overrides + scout output.
      const rawEvalCommand =
        params.evalCommand?.trim() ?? scoutOutput?.evalCommand?.trim();
      const fullTestCommand =
        params.fullTestCommand?.trim() ?? scoutOutput?.fullTestCommand?.trim();
      const smokeCommand =
        params.smokeCommand?.trim() ?? scoutOutput?.smokeCommand?.trim();
      const rawMetric = params.metric ?? scoutOutput?.metric;
      const ephemeralHarnessPath = scoutOutput?.ephemeralHarnessPath?.trim();

      if (!rawEvalCommand || !fullTestCommand || !rawMetric) {
        const missing: string[] = [];
        if (!rawEvalCommand) missing.push("evalCommand");
        if (!fullTestCommand) missing.push("fullTestCommand");
        if (!rawMetric) missing.push("metric");
        return textResult(
          `Phase 0 scout could not determine required contract field(s): ${missing.join(", ")}. Please clarify the benchmark/test command and retry \`sherpa_scout\`.`,
          {
            ok: false,
            status: "unmeasurable",
            goal: params.goal,
            blockers: [
              `Missing required contract field(s): ${missing.join(", ")}`,
            ],
            scoutSummary: scoutOutput?.summary,
            scoutCostUsd,
          },
        );
      }

      let metricSpec: MetricParserSpec;
      try {
        metricSpec = scoutMetricToParserSpec(rawMetric);
      } catch (err) {
        return textResult(
          `Invalid metric specification from scout: ${formatError(err)}`,
          {
            ok: false,
            status: "unmeasurable",
            goal: params.goal,
            blockers: [formatError(err)],
            scoutCostUsd,
          },
        );
      }

      const evalCommand = resolveEphemeralHarnessCommand(
        repoRoot,
        rawEvalCommand,
        ephemeralHarnessPath,
      );

      const oracleSpec: OracleSpec = params.oracle
        ? params.oracle
        : scoutOutput?.oracleRecommendation
          ? {
              mode: scoutOutput.oracleRecommendation.mode,
              ...(scoutOutput.oracleRecommendation.relativeTolerance !== undefined
                ? {
                    relativeTolerance:
                      scoutOutput.oracleRecommendation.relativeTolerance,
                  }
                : {}),
              ...(scoutOutput.oracleRecommendation.absoluteTolerance !== undefined
                ? {
                    absoluteTolerance:
                      scoutOutput.oracleRecommendation.absoluteTolerance,
                  }
                : {}),
            }
          : { mode: "tests-only" };

      const editablePaths = (
        params.editablePaths ??
        scoutOutput?.editablePaths ??
        []
      )
        .map((p) => p.trim())
        .filter(Boolean);
      const lockedPaths = (params.lockedPaths ?? scoutOutput?.lockedPaths ?? [])
        .map((p) => p.trim())
        .filter(Boolean);

      const lockedFileHashes = await hashFiles(
        repoRoot,
        filterHashableLockedPaths(lockedPaths),
      );

      const contract: EvalContract = {
        evalCommand,
        ...(smokeCommand ? { smokeCommand } : {}),
        fullTestCommand,
        metric: metricSpec,
        oracle: oracleSpec,
        editablePaths,
        lockedPaths,
        lockedFileHashes,
        cacheAllowlist:
          params.cacheAllowlist && params.cacheAllowlist.length > 0
            ? params.cacheAllowlist
            : [...DEFAULT_CACHE_ALLOWLIST],
        guardrails: {
          ...(params.maxRssBytes !== undefined
            ? { maxRssBytes: params.maxRssBytes }
            : {}),
          allowNewDependencies: params.allowNewDependencies === true,
        },
        ...(ephemeralHarnessPath ? { ephemeralHarnessPath } : {}),
      };

      const hasUnstableExternalDependency =
        params.hasUnstableExternalDependency === true ||
        hasUnstableExternalRisk(scoutOutput?.risks);

      // Phase 0 Deterministic Baseline Calibration + Measurability Gate
      const evalGate = new EvalGate(host.getEvalGateOptions());
      const calRes = await evalGate.calibrateBaseline(repoRoot, contract, {
        signal,
        hasUnstableExternalDependency,
      });

      if (calRes.aborted || signal?.aborted) {
        return textResult("Baseline calibration aborted.", {
          ok: false,
          status: "aborted",
          goal: params.goal,
          scoutCostUsd,
        });
      }

      // Branch 2: Measurability refusal diagnostic (tests failed, CV > 4%, unstable external I/O)
      if (!calRes.measurable) {
        const refusalText = formatMeasurabilityRefusal(
          params.goal,
          contract,
          calRes,
          scoutOutput?.risks,
        );
        return textResult(refusalText, {
          ok: false,
          status: "unmeasurable",
          goal: params.goal,
          contract,
          calibration: calRes.calibration,
          assessment: calRes.assessment,
          blockers: calRes.blockers,
          warnings: calRes.warnings,
          testsPassed: calRes.testsPassed,
          scoutCostUsd,
        });
      }

      // Branch 3: Calibrated EvalContract + 15-second Brief ready for user confirmation
      const briefText = formatRunBrief({
        goal: params.goal,
        contract,
        calibration: calRes.calibration,
        budget: params.budget,
        workloadSummary: scoutOutput?.summary,
        minDetectableGain: calRes.assessment.minDetectableGain,
        hasExternalHeldout: Boolean(contract.heldoutConfigPath),
      });

      host.setLastBrief({
        repoRoot,
        goal: params.goal,
        contract,
        calibration: calRes.calibration,
        budget: params.budget,
        formatted: briefText,
        ...(calRes.goldenValue !== undefined
          ? { goldenValue: calRes.goldenValue }
          : {}),
        ...(scoutOutput?.roadmap ? { roadmap: scoutOutput.roadmap } : {}),
        ...(scoutOutput?.summary
          ? { baselineArchitectureSummary: scoutOutput.summary }
          : {}),
        createdAt: new Date().toISOString(),
      });

      host.emitCalibrationMilestone?.(
        params.goal,
        `Baseline calibrated: ${formatMetricCompact(calRes.calibration.median, contract.metric.unit)} (CV ${(calRes.calibration.cv * 100).toFixed(1)}%) — Brief ready`,
        {
          metricValue: calRes.calibration.median,
          spentUsd: scoutCostUsd,
          details: {
            cv: calRes.calibration.cv,
            minDetectableGain: calRes.assessment.minDetectableGain,
          },
        },
      );

      const responseText = `${briefText}\n\nPresent this 15-second Brief to the user and wait for confirmation before calling \`sherpa_start\`.`;

      return textResult(responseText, {
        ok: true,
        status: "ready",
        goal: params.goal,
        contract,
        calibration: calRes.calibration,
        assessment: calRes.assessment,
        ...(calRes.goldenDigest ? { goldenDigest: calRes.goldenDigest } : {}),
        ...(calRes.goldenValue !== undefined
          ? { goldenValue: calRes.goldenValue }
          : {}),
        roadmap: scoutOutput?.roadmap ?? [],
        ...(scoutOutput?.summary
          ? { baselineArchitectureSummary: scoutOutput.summary }
          : {}),
        brief: briefText,
        warnings: calRes.warnings,
        scoutCostUsd,
      });
    },
  });

  // -------------------------------------------------------------------------
  // 2. sherpa_start
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "sherpa_start",
    label: "Sherpa Start",
    description:
      "Validate an approved EvalContract, verify no active pi-troop wave is running, compute/verify lockedFileHashes, write external held-out config if provided, and start the autonomous SherpaController loop. Returns immediately in interactive TUI (`wait: false`) and blocks until settled in headless `pi -p` (`wait: true`).",
    promptSnippet:
      "Start an autonomous pi-sherpa optimization loop from an approved EvalContract and baseline CalibrationResult.",
    promptGuidelines: [
      "Only call `sherpa_start` after `sherpa_scout` has passed the Measurability Gate and the user has confirmed the Brief (or in headless `pi -p` with an explicit user goal).",
    ],
    parameters: Type.Object({
      goal: Type.String({
        minLength: 1,
        description: "Plain-English optimization goal.",
      }),
      contract: EvalContractSchema,
      calibration: CalibrationResultSchema,
      budget: Type.Optional(BudgetOverridesSchema),
      heldoutConfig: Type.Optional(HeldoutConfigSchema),
      baselineArchitectureSummary: Type.Optional(Type.String()),
      roadmap: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      goldenValue: Type.Optional(Type.Unknown()),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "Block until the run settles and return the Morning Report. Defaults to false in interactive TUI and true in headless `pi -p` (`!ctx.hasUI`).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const repoRoot = await host.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        return textResult(
          "pi-sherpa requires a Git repository (could not resolve repository root from cwd).",
          { ok: false, reason: "not_a_git_repo" },
        );
      }

      // 1. Mutual exclusion check against active `.pi/troop/` waves (RFC-001 §3.3).
      if (await hasActiveTroopRun(repoRoot)) {
        const activeTroop = await findActiveTroopRun(repoRoot);
        const idPart = activeTroop?.runId ? ` (${activeTroop.runId})` : "";
        const statusPart = activeTroop?.status ?? "active";
        return textResult(
          `Cannot start pi-sherpa while an active pi-troop wave${idPart} is running (status="${statusPart}"). Finish or stop pi-troop before starting a sherpa optimization run.`,
          {
            ok: false,
            reason: "active_troop_run",
            activeTroop,
          },
        );
      }

      // 2. Prevent overlapping active pi-sherpa runs in the same repository.
      const existingSnap = host.getActiveOrWarmSnapshot();
      if (existingSnap && !isRunStatusTerminal(existingSnap.status)) {
        return textResult(
          `Active pi-sherpa run "${existingSnap.runId}" (${existingSnap.status}) is already running in this repository. Use \`sherpa_inspect\`, \`sherpa_control\`, or \`/sherpa stop\` first.`,
          {
            ok: false,
            reason: "active_run_exists",
            runId: existingSnap.runId,
            status: existingSnap.status,
          },
        );
      }
      const persistedActiveId = findActiveRunId(repoRoot);
      if (persistedActiveId) {
        return textResult(
          `Active pi-sherpa run "${persistedActiveId}" already exists on disk for this repository. Recover or stop it with \`/sherpa stop\` before starting a new run.`,
          {
            ok: false,
            reason: "active_run_exists",
            runId: persistedActiveId,
          },
        );
      }

      // 3. Assemble & validate EvalContract + CalibrationResult.
      const rawContract: EvalContract = {
        evalCommand: resolveEphemeralHarnessCommand(
          repoRoot,
          params.contract.evalCommand.trim(),
          params.contract.ephemeralHarnessPath,
        ),
        ...(params.contract.smokeCommand?.trim()
          ? { smokeCommand: params.contract.smokeCommand.trim() }
          : {}),
        fullTestCommand: params.contract.fullTestCommand.trim(),
        metric: params.contract.metric,
        oracle: params.contract.oracle,
        editablePaths: params.contract.editablePaths,
        lockedPaths: params.contract.lockedPaths,
        lockedFileHashes: params.contract.lockedFileHashes ?? {},
        ...(params.contract.heldoutConfigPath
          ? { heldoutConfigPath: params.contract.heldoutConfigPath }
          : {}),
        cacheAllowlist:
          params.contract.cacheAllowlist &&
          params.contract.cacheAllowlist.length > 0
            ? params.contract.cacheAllowlist
            : [...DEFAULT_CACHE_ALLOWLIST],
        guardrails: params.contract.guardrails ?? {
          allowNewDependencies: false,
        },
        ...(params.contract.ephemeralHarnessPath
          ? { ephemeralHarnessPath: params.contract.ephemeralHarnessPath }
          : {}),
      };

      const validationErr = validateEvalContractAndCalibration(
        repoRoot,
        rawContract,
        params.calibration,
      );
      if (validationErr) {
        return textResult(`Invalid EvalContract or CalibrationResult: ${validationErr}`, {
          ok: false,
          reason: "invalid_contract",
          error: validationErr,
        });
      }

      // 4. Compute & verify lockedFileHashes against disk.
      const hashableLockedPaths = filterHashableLockedPaths(
        rawContract.lockedPaths,
      );
      let diskHashes: Record<string, string>;
      try {
        diskHashes = await hashFiles(repoRoot, hashableLockedPaths);
      } catch (err) {
        return textResult(
          `Failed to compute lockedFileHashes: ${formatError(err)}`,
          {
            ok: false,
            reason: "invalid_locked_paths",
            error: formatError(err),
          },
        );
      }

      const providedHashes = params.contract.lockedFileHashes;
      const verifiedProvidedHashes: Record<string, string> = {};
      if (providedHashes && Object.keys(providedHashes).length > 0) {
        const providedEntries = Object.entries(providedHashes).filter(
          ([p]) => !isInternalSherpaPath(p),
        );
        if (providedEntries.length > 0) {
          let currentForProvided: Record<string, string>;
          try {
            currentForProvided = await hashFiles(
              repoRoot,
              providedEntries.map(([p]) => p),
            );
          } catch (err) {
            return textResult(
              `Invalid lockedFileHashes path: ${formatError(err)}`,
              {
                ok: false,
                reason: "invalid_locked_file_hashes",
                error: formatError(err),
              },
            );
          }
          for (const [rawPath, expectedHash] of providedEntries) {
            const normPath = normalizePosixRelPath(rawPath);
            const actualHash = currentForProvided[normPath];
            if (!actualHash || actualHash !== expectedHash) {
              return textResult(
                `Refused to start: locked file "${normPath}" changed or is missing since calibration (expected SHA-256 ${expectedHash.slice(0, 12)}, got ${actualHash ? actualHash.slice(0, 12) : "missing"}). Re-run \`sherpa_scout\` to recalibrate.`,
                {
                  ok: false,
                  reason: "locked_file_hash_mismatch",
                  path: normPath,
                },
              );
            }
            verifiedProvidedHashes[normPath] = expectedHash;
          }
        }
      }

      const effectiveContract: EvalContract = {
        ...rawContract,
        lockedFileHashes: {
          ...diskHashes,
          ...verifiedProvidedHashes,
        },
      };

      // Inherit cached scout metadata (goldenValue, roadmap, summary) if omitted.
      const cachedBrief = host.getLastBrief();
      const briefMatches =
        cachedBrief !== null &&
        cachedBrief.repoRoot === repoRoot &&
        cachedBrief.contract.evalCommand === effectiveContract.evalCommand;

      const runId = generateSherpaRunId();
      const shouldWait = params.wait ?? !ctx.hasUI;

      // Suppress async wakeups BEFORE starting controller so fast loops never race!
      const releaseWakeup = shouldWait
        ? host.suppressWakeupForRunId(runId)
        : null;

      try {
        const startInput: CreateAndStartInput = {
          repoRoot,
          runId,
          goal: params.goal.trim(),
          contract: effectiveContract,
          calibration: params.calibration,
          ...(params.budget ? { budget: params.budget } : {}),
          ...(params.heldoutConfig
            ? { heldoutConfig: params.heldoutConfig as HeldoutConfig }
            : {}),
          ...(params.baselineArchitectureSummary !== undefined
            ? { baselineArchitectureSummary: params.baselineArchitectureSummary }
            : briefMatches && cachedBrief.baselineArchitectureSummary
              ? {
                  baselineArchitectureSummary:
                    cachedBrief.baselineArchitectureSummary,
                }
              : {}),
          ...(params.roadmap !== undefined
            ? { roadmap: params.roadmap }
            : briefMatches && cachedBrief.roadmap
              ? { roadmap: cachedBrief.roadmap }
              : {}),
          ...(params.goldenValue !== undefined
            ? { goldenValue: params.goldenValue }
            : briefMatches && cachedBrief.goldenValue !== undefined
              ? { goldenValue: cachedBrief.goldenValue }
              : {}),
          autoStart: true,
        };

        const ctrl = await host.startRun(ctx, startInput);

        if (shouldWait) {
          const settled = await awaitSettledAndBuildReport(
            host,
            ctx,
            ctrl,
            signal,
          );
          return textResult(settled.text, {
            ok: true,
            runId: settled.snapshot.runId,
            status: settled.snapshot.status,
            detached: settled.detached,
            snapshot: settled.snapshot,
            ...(settled.report ? { report: settled.report } : {}),
          });
        }

        const snap = ctrl.getSnapshot();
        const budget = snap.budget;
        const text = [
          `Started pi-sherpa optimization run \`${snap.runId}\` — ${snap.goal}`,
          `Baseline: ${formatMetricCompact(snap.baselineMetric, snap.metricUnit)} | Stop rules: ${formatDurationMs(budget.maxWallClockMs)} · ${formatUsd(budget.maxBudgetUsd)} · ${budget.maxAttempts} runs`,
          "The deterministic controller is now climbing autonomously in the background (0 main-LLM wakeups per iteration). Use `sherpa_inspect` to check progress or `/sherpa stop` to abort immediately.",
        ].join("\n");

        return textResult(text, {
          ok: true,
          runId: snap.runId,
          status: snap.status,
          detached: false,
          baselineMetric: snap.baselineMetric,
          budget: snap.budget,
        });
      } finally {
        releaseWakeup?.();
      }
    },
  });

  // -------------------------------------------------------------------------
  // 3. sherpa_inspect (read-only)
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "sherpa_inspect",
    label: "Sherpa Inspect",
    description:
      "Read-only inspection of the active or most recent pi-sherpa optimization run: status, failure-typed ledger, individual attempt details + trials, checkpoint/attempt git diff, recent logs, or the 15-second Brief.",
    promptSnippet:
      "Inspect pi-sherpa run status, hypothesis ledger, attempt details, git diffs, logs, or the calibrated Brief.",
    annotations: {
      readOnlyHint: true,
    },
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("status"),
          Type.Literal("ledger"),
          Type.Literal("attempt"),
          Type.Literal("diff"),
          Type.Literal("logs"),
          Type.Literal("brief"),
        ],
        {
          description: "Inspection view to return.",
        },
      ),
      attemptId: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Attempt ID (required for action='attempt'; optional for action='diff' to inspect a specific attempt instead of base..winner).",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_INSPECT_LOGS_LIMIT,
          description:
            "Maximum entries for action='logs' or action='ledger' (default 20, max 200).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // `brief` works both for an active/recent run AND a cached Phase 0 scout brief.
      if (params.action === "brief") {
        const ctrl = await host.getController(ctx, {
          allowTerminal: true,
          autoResume: false,
        });
        if (ctrl && !ctrl.store.isClosed()) {
          const run = ctrl.store.getRun();
          if (run) {
            const brief = formatRunBrief({
              goal: run.goal,
              contract: run.contract,
              calibration: run.calibration,
              budget: run.budget,
              includeActionHint: false,
            });
            return textResult(brief, {
              ok: true,
              action: "brief",
              runId: run.id,
              contract: run.contract,
              calibration: run.calibration,
              budget: run.budget,
            });
          }
        }
        const cached = host.getLastBrief();
        if (cached) {
          return textResult(cached.formatted, {
            ok: true,
            action: "brief",
            goal: cached.goal,
            contract: cached.contract,
            calibration: cached.calibration,
            budget: cached.budget ?? DEFAULT_RUN_BUDGET,
          });
        }
        return textResult(
          "No active or scouted pi-sherpa brief found. Run `sherpa_scout` first.",
          { ok: false, action: "brief" },
        );
      }

      const ctrl = await host.getController(ctx, {
        allowTerminal: true,
        autoResume: false,
      });
      if (!ctrl || ctrl.store.isClosed()) {
        const warmSnap = host.getActiveOrWarmSnapshot();
        if (warmSnap && params.action === "status") {
          return textResult(formatSherpaStatusReport(warmSnap), {
            ok: true,
            action: "status",
            runId: warmSnap.runId,
            status: warmSnap.status,
            snapshot: warmSnap,
          });
        }
        return textResult("No active or recent pi-sherpa optimization run found.", {
          ok: false,
          action: params.action,
        });
      }

      const snap = ctrl.getSnapshot();

      switch (params.action) {
        case "status": {
          return textResult(formatSherpaStatusReport(snap), {
            ok: true,
            action: "status",
            runId: snap.runId,
            status: snap.status,
            snapshot: snap,
          });
        }

        case "ledger": {
          const ledger = ctrl.store.getLedgerSummary();
          const text = formatLedgerReport(ctrl, params.limit);
          return textResult(text, {
            ok: true,
            action: "ledger",
            runId: snap.runId,
            ledger,
          });
        }

        case "attempt": {
          if (params.attemptId === undefined) {
            return textResult(
              'sherpa_inspect(action="attempt") requires an integer attemptId.',
              { ok: false, action: "attempt", error: "missing_attempt_id" },
            );
          }
          const attempt = ctrl.store.getAttempt(params.attemptId);
          if (!attempt) {
            return textResult(
              `Attempt #${params.attemptId} not found in run ${snap.runId}.`,
              {
                ok: false,
                action: "attempt",
                runId: snap.runId,
                attemptId: params.attemptId,
              },
            );
          }
          const trials = ctrl.store.listTrials(attempt.id);
          return textResult(formatAttemptDetail(attempt, ctrl), {
            ok: true,
            action: "attempt",
            runId: snap.runId,
            attempt,
            trials,
          });
        }

        case "diff": {
          let fromSha = snap.baseSha;
          let toSha = snap.incumbentSha;
          let label = `base..winner (${shortSha(fromSha)}..${shortSha(toSha)})`;

          if (params.attemptId !== undefined) {
            const attempt = ctrl.store.getAttempt(params.attemptId);
            if (!attempt) {
              return textResult(
                `Attempt #${params.attemptId} not found in run ${snap.runId}.`,
                {
                  ok: false,
                  action: "diff",
                  runId: snap.runId,
                  attemptId: params.attemptId,
                },
              );
            }
            if (!attempt.candidateSha) {
              return textResult(
                `Attempt #${attempt.id} has no committed candidate SHA (status: ${attempt.status}).`,
                {
                  ok: false,
                  action: "diff",
                  runId: snap.runId,
                  attemptId: attempt.id,
                },
              );
            }
            fromSha = attempt.parentCheckpointSha;
            toSha = attempt.candidateSha;
            label = `attempt #${attempt.id} (${shortSha(fromSha)}..${shortSha(toSha)})`;
          }

          if (fromSha === toSha) {
            return textResult(
              `No diff for ${label} (incumbent is still at base commit ${shortSha(fromSha)}).`,
              {
                ok: true,
                action: "diff",
                runId: snap.runId,
                fromSha,
                toSha,
                empty: true,
              },
            );
          }

          const statRes = await gitExec(
            ctrl.repoRoot,
            ["diff", "--stat", "--no-color", fromSha, toSha],
            { allowFailure: true },
          );
          const patchRes = await gitExec(
            ctrl.repoRoot,
            ["diff", "--no-color", "--no-ext-diff", fromSha, toSha],
            { allowFailure: true },
          );
          const stat = statRes.code === 0 ? statRes.stdout.trim() : "";
          const rawPatch = patchRes.code === 0 ? patchRes.stdout.trim() : "";
          const truncated = rawPatch.length > MAX_INSPECT_DIFF_PATCH_CHARS;
          const patch = truncated
            ? `${rawPatch.slice(0, MAX_INSPECT_DIFF_PATCH_CHARS)}\n... [diff truncated]`
            : rawPatch;

          const sections: string[] = [`Diff for ${label}:`];
          if (stat) sections.push(stat);
          if (patch) sections.push(`\`\`\`diff\n${patch}\n\`\`\``);
          return textResult(sections.join("\n\n"), {
            ok: true,
            action: "diff",
            runId: snap.runId,
            fromSha,
            toSha,
            stat,
            truncated,
          });
        }

        case "logs": {
          const limit = Math.min(
            Math.max(1, params.limit ?? DEFAULT_INSPECT_LOGS_LIMIT),
            MAX_INSPECT_LOGS_LIMIT,
          );
          const attempts = ctrl.store.listAttempts(limit);
          const steeringNotes = ctrl.store.listSteeringNotes();
          const lines: string[] = [
            `pi-sherpa Logs — ${snap.runId} (last ${attempts.length} attempt(s))`,
          ];
          if (attempts.length === 0) {
            lines.push("  (no attempts recorded yet)");
          } else {
            for (const a of attempts) {
              const delta =
                a.comparison !== undefined
                  ? ` [${formatDeltaPct(a.comparison.relativeDelta, snap.metricDirection)}]`
                  : "";
              const hyp = a.hypothesis ? ` — ${a.hypothesis.singleMechanism}` : "";
              lines.push(
                `  #${a.id} [${a.tier}] ${a.status}${delta}${hyp} (${formatUsd(a.costUsd)}, ${formatDurationMs(a.durationMs)}) :: ${a.summary}`,
              );
            }
          }
          if (steeringNotes.length > 0) {
            lines.push("", "Steering notes:");
            for (const note of steeringNotes.slice(-limit)) {
              const state =
                note.consumedByAttempt !== undefined
                  ? `consumed by #${note.consumedByAttempt}`
                  : "pending";
              lines.push(`  - [#${note.id} ${state}] ${note.message}`);
            }
          }
          return textResult(lines.join("\n"), {
            ok: true,
            action: "logs",
            runId: snap.runId,
            attemptsCount: attempts.length,
            steeringNotesCount: steeringNotes.length,
            attempts,
            steeringNotes,
          });
        }
      }
    },
  });

  // -------------------------------------------------------------------------
  // 4. sherpa_control
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "sherpa_control",
    label: "Sherpa Control",
    description:
      "Control the active or recent pi-sherpa optimization lifecycle: pause, resume (optionally raising budget/attempt/time caps on human-initiated turns ONLY), steer (queue plain-English instruction), apply (smart landing with optional keepBench), undo (4-check safe revert), or stop.",
    promptSnippet:
      "Pause, resume, steer, land (apply), safely undo, or stop a pi-sherpa optimization run.",
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("pause"),
          Type.Literal("resume"),
          Type.Literal("steer"),
          Type.Literal("apply"),
          Type.Literal("undo"),
          Type.Literal("stop"),
        ],
        {
          description: "Lifecycle mutation to perform.",
        },
      ),
      message: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Plain-English steering instruction (required for action='steer') or optional pause reason (action='pause').",
        }),
      ),
      keepBench: Type.Optional(
        Type.Boolean({
          description:
            "For action='apply': copy the calibrated ephemeral benchmark harness into the repository alongside the winning code.",
        }),
      ),
      benchSlug: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional slug for the kept benchmark path (`bench/sherpa-<slug>.<ext>`).",
        }),
      ),
      benchDestPath: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional explicit repo-relative destination path when keepBench=true.",
        }),
      ),
      targetSha: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional specific checkpoint SHA to land instead of the incumbent winner.",
        }),
      ),
      fallbackBranchName: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional fallback review branch name if direct ff/merge conflicts.",
        }),
      ),
      addBudgetUsd: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description:
            "For action='resume' (human-initiated turns ONLY): add USD to maxBudgetUsd.",
        }),
      ),
      maxBudgetUsd: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description:
            "For action='resume' (human-initiated turns ONLY): set absolute maxBudgetUsd ceiling.",
        }),
      ),
      maxAttempts: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "For action='resume' (human-initiated turns ONLY): set absolute maxAttempts ceiling.",
        }),
      ),
      addAttempts: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "For action='resume' (human-initiated turns ONLY): add attempts to maxAttempts.",
        }),
      ),
      maxWallClockMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "For action='resume' (human-initiated turns ONLY): set absolute maxWallClockMs ceiling.",
        }),
      ),
      addWallClockMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "For action='resume' (human-initiated turns ONLY): add milliseconds to maxWallClockMs.",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "For action='resume': block until run settles. Defaults to false in interactive TUI and true in headless `pi -p`.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // CRITICAL SECURITY GUARD: capture turn origin synchronously BEFORE any await
      // so an async wakeup arriving mid-call cannot misclassify an operator-directed call.
      const isAutonomous = host.isAutonomousTurn(ctx);

      const allowTerminal =
        params.action === "apply" ||
        params.action === "undo" ||
        params.action === "stop";

      const ctrl = await host.getController(ctx, {
        allowTerminal,
        autoResume: false,
      });

      if (!ctrl) {
        if (params.action === "stop" && host.getActiveOrWarmSnapshot()) {
          host.clearController(ctx);
          return textResult("Cleared warm pi-sherpa run state.", {
            ok: true,
            action: "stop",
          });
        }
        return textResult(
          `No pi-sherpa optimization run available for action "${params.action}".`,
          { ok: false, action: params.action },
        );
      }

      switch (params.action) {
        case "pause": {
          const snap = await ctrl.pause(params.message?.trim() || "Paused by user");
          host.refreshWidget(ctx, snap);
          return textResult(
            `Paused pi-sherpa run \`${snap.runId}\`${snap.pauseReason ? ` (${snap.pauseReason})` : ""}.`,
            {
              ok: true,
              action: "pause",
              runId: snap.runId,
              status: snap.status,
              pauseReason: snap.pauseReason,
            },
          );
        }

        case "steer": {
          const msg = params.message?.trim();
          if (!msg) {
            return textResult(
              'sherpa_control(action="steer") requires a non-empty message.',
              { ok: false, action: "steer", error: "missing_message" },
            );
          }
          const note = ctrl.steer(msg);
          const snap = ctrl.getSnapshot();
          host.refreshWidget(ctx, snap);
          return textResult(
            `Queued steering note #${note.id} for run \`${snap.runId}\` (will inject into the next climber iteration's Field Notes).`,
            {
              ok: true,
              action: "steer",
              runId: snap.runId,
              noteId: note.id,
              pendingSteeringCount: snap.pendingSteeringCount,
            },
          );
        }

        case "resume": {
          const beforeSnap = ctrl.getSnapshot();
          const hasCapModification =
            params.addBudgetUsd !== undefined ||
            params.maxBudgetUsd !== undefined ||
            params.maxAttempts !== undefined ||
            params.addAttempts !== undefined ||
            params.maxWallClockMs !== undefined ||
            params.addWallClockMs !== undefined;

          // CRITICAL SECURITY GUARD (RFC-001 §6.3, matching pi-troop):
          // Autonomous wakeup turns MUST NEVER raise or modify budget, attempt, or
          // wall-clock ceilings, and cannot bypass human checkpoints like budget_exhausted.
          if (isAutonomous && hasCapModification) {
            return textResult(
              `Autonomous resume refused (humanDecisionRequired: true): raising or modifying budget, attempt, or wall-clock ceilings requires an explicit human-initiated turn. Present the current run budget (${formatUsd(beforeSnap.usage.spentUsd)}/${formatUsd(beforeSnap.budget.maxBudgetUsd)}, ${beforeSnap.usage.attemptsUsed}/${beforeSnap.budget.maxAttempts} runs) to the user and wait for their reply.`,
              {
                ok: false,
                humanDecisionRequired: true,
                refusedReason: "autonomous_budget_raise_forbidden",
                action: "resume",
                runId: beforeSnap.runId,
                pauseReason: beforeSnap.pauseReason,
              },
            );
          }

          if (
            isAutonomous &&
            beforeSnap.status === "paused" &&
            beforeSnap.pauseReason === "budget_exhausted"
          ) {
            return textResult(
              `Autonomous resume refused (humanDecisionRequired: true): run \`${beforeSnap.runId}\` paused on a human checkpoint (${beforeSnap.pauseReason}). Ask the user whether to add budget and resume or finalize now.`,
              {
                ok: false,
                humanDecisionRequired: true,
                refusedReason: "human_checkpoint_requires_user",
                action: "resume",
                runId: beforeSnap.runId,
                pauseReason: beforeSnap.pauseReason,
              },
            );
          }

          if (await hasActiveTroopRun(ctrl.repoRoot)) {
            const activeTroop = await findActiveTroopRun(ctrl.repoRoot);
            return textResult(
              `Cannot resume pi-sherpa run \`${beforeSnap.runId}\` while an active pi-troop wave is running. Finish or stop pi-troop first.`,
              {
                ok: false,
                action: "resume",
                reason: "active_troop_run",
                activeTroop,
              },
            );
          }

          const shouldWait = params.wait ?? !ctx.hasUI;
          const releaseWakeup = shouldWait
            ? host.suppressWakeupForRunId(beforeSnap.runId)
            : null;

          try {
            host.clearPauseDedupe(beforeSnap.runId);
            const resumedSnap = await ctrl.resume({
              ...(params.addBudgetUsd !== undefined
                ? { addBudgetUsd: params.addBudgetUsd }
                : {}),
              ...(params.maxBudgetUsd !== undefined
                ? { maxBudgetUsd: params.maxBudgetUsd }
                : {}),
              ...(params.maxAttempts !== undefined
                ? { maxAttempts: params.maxAttempts }
                : {}),
              ...(params.addAttempts !== undefined
                ? { addAttempts: params.addAttempts }
                : {}),
              ...(params.maxWallClockMs !== undefined
                ? { maxWallClockMs: params.maxWallClockMs }
                : {}),
              ...(params.addWallClockMs !== undefined
                ? { addWallClockMs: params.addWallClockMs }
                : {}),
            });
            host.refreshWidget(ctx, resumedSnap);

            if (shouldWait) {
              const settled = await awaitSettledAndBuildReport(
                host,
                ctx,
                ctrl,
                signal,
              );
              return textResult(settled.text, {
                ok: true,
                action: "resume",
                runId: settled.snapshot.runId,
                status: settled.snapshot.status,
                detached: settled.detached,
                snapshot: settled.snapshot,
                ...(settled.report ? { report: settled.report } : {}),
              });
            }

            return textResult(
              `Resumed pi-sherpa run \`${resumedSnap.runId}\` (budget ${formatUsd(resumedSnap.usage.spentUsd)}/${formatUsd(resumedSnap.budget.maxBudgetUsd)}, ${resumedSnap.usage.attemptsUsed}/${resumedSnap.budget.maxAttempts} runs, wall clock ${formatDurationMs(resumedSnap.budget.maxWallClockMs)}).`,
              {
                ok: true,
                action: "resume",
                runId: resumedSnap.runId,
                status: resumedSnap.status,
                budget: resumedSnap.budget,
              },
            );
          } finally {
            releaseWakeup?.();
          }
        }

        case "apply": {
          if (await hasActiveTroopRun(ctrl.repoRoot)) {
            const activeTroop = await findActiveTroopRun(ctrl.repoRoot);
            return textResult(
              "Cannot land pi-sherpa winner while an active pi-troop wave is running. Finish or stop pi-troop first.",
              {
                ok: false,
                action: "apply",
                reason: "active_troop_run",
                activeTroop,
              },
            );
          }

          const res = await ctrl.apply({
            ...(params.keepBench !== undefined
              ? { keepBench: params.keepBench }
              : {}),
            ...(params.benchSlug ? { benchSlug: params.benchSlug } : {}),
            ...(params.benchDestPath
              ? { benchDestPath: params.benchDestPath }
              : {}),
            ...(params.targetSha ? { targetSha: params.targetSha } : {}),
            ...(params.fallbackBranchName
              ? { fallbackBranchName: params.fallbackBranchName }
              : {}),
          });
          const afterSnap = ctrl.getSnapshot();
          host.refreshWidget(ctx, afterSnap);

          if (!res.ok) {
            return textResult(
              `Failed to land winner for run \`${afterSnap.runId}\`: ${res.error ?? "unknown error"}`,
              {
                ok: false,
                action: "apply",
                runId: afterSnap.runId,
                result: res,
              },
            );
          }

          const benchNote = res.keptBenchPath
            ? ` + kept benchmark harness at \`${res.keptBenchPath}\``
            : "";
          const summary =
            res.strategyUsed === "branch"
              ? `Saved winner on review branch \`${res.fallbackBranch ?? ""}\`${res.fallbackReason ? ` (${res.fallbackReason})` : ""}${benchNote}.`
              : `Landed winner on \`${res.targetBranch ?? afterSnap.baseBranch}\` via ${res.strategyUsed ?? "ff"} (${shortSha(res.preApplyHeadSha)}..${shortSha(res.landedSha)})${benchNote}. Ask to undo to revert safely.`;

          return textResult(summary, {
            ok: true,
            action: "apply",
            runId: afterSnap.runId,
            result: res,
          });
        }

        case "undo": {
          const res = await ctrl.undo();
          const afterSnap = ctrl.getSnapshot();
          host.refreshWidget(ctx, afterSnap);

          if (!res.ok) {
            const manual = res.manualRevertCommand
              ? ` Manual command: \`${res.manualRevertCommand}\``
              : "";
            return textResult(
              `Could not undo landing for run \`${afterSnap.runId}\`: ${res.error ?? "preconditions not met"}.${manual}`,
              {
                ok: false,
                action: "undo",
                runId: afterSnap.runId,
                result: res,
              },
            );
          }

          return textResult(
            `Safely reverted landing for run \`${afterSnap.runId}\` on \`${res.branchName ?? afterSnap.baseBranch}\` (${shortSha(res.revertedFromSha)} -> ${shortSha(res.restoredHeadSha)}).`,
            {
              ok: true,
              action: "undo",
              runId: afterSnap.runId,
              result: res,
            },
          );
        }

        case "stop": {
          const stoppedSnap = await ctrl.stop();
          ctrl.close();
          host.clearController(ctx);
          return textResult(
            `Stopped pi-sherpa run \`${stoppedSnap.runId}\`, cleaned temporary worktrees, and preserved best checkpoint \`${shortSha(stoppedSnap.incumbentSha)}\`.`,
            {
              ok: true,
              action: "stop",
              runId: stoppedSnap.runId,
              status: stoppedSnap.status,
              incumbentSha: stoppedSnap.incumbentSha,
            },
          );
        }
      }
    },
  });
}
