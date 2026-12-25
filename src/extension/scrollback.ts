import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  ControllerSnapshot,
  LandingSnapshotInfo,
  MilestoneEvent,
  MilestoneKind,
  MorningReport,
  WakeupEvent,
  WakeupKind,
} from "../controller.ts";
import {
  DEFAULT_RUN_BUDGET,
  type CalibrationResult,
  type EvalContract,
  type MetricDirection,
  type PairedComparisonResult,
  type RunBudget,
  type RunStatus,
} from "../types.ts";
import {
  sendLocalOsNotification,
  type LocalOsNotificationInput,
  type LocalOsNotificationOptions,
  type LocalOsNotificationResult,
} from "./notify.ts";

// ---------------------------------------------------------------------------
// Entry & Message Type Constants
// ---------------------------------------------------------------------------

export const SHERPA_MILESTONE_ENTRY_TYPE = "pi-sherpa-milestone";
export const SHERPA_WAKEUP_MESSAGE_TYPE = "pi-sherpa-wakeup";

/**
 * Exhaustive list of major lifecycle transitions allowed to emit zero-token
 * scrollback entries via `pi.appendEntry`. Routine attempt discards are
 * intentionally excluded so scrollback never gets spammed.
 */
export const MAJOR_MILESTONE_KINDS = [
  "start",
  "calibration_ready",
  "new_winner",
  "escalate_deep",
  "quiet_cpu",
  "simplify_start",
  "finalize",
  "landed",
  "paused",
  "stopped",
  "failed",
] as const;

export type SherpaMilestoneKind = (typeof MAJOR_MILESTONE_KINDS)[number];

const MAJOR_MILESTONE_KIND_SET: ReadonlySet<string> = new Set<string>(
  MAJOR_MILESTONE_KINDS,
);

const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "scouting",
  "awaiting_approval",
  "running",
  "verifying_final",
  "paused",
]);

const WARM_TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "completed",
  "failed",
]);

const TERMINAL_ESCAPE_REGEX =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|[\x90\x98\x9d-\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

// Compile-time check ensuring every controller `MilestoneKind` is accepted.
type _AssertControllerMilestoneSubset =
  MilestoneKind extends SherpaMilestoneKind ? true : never;
const _ASSERT_MILESTONE_SUBSET: _AssertControllerMilestoneSubset = true;
void _ASSERT_MILESTONE_SUBSET;

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type SherpaScrollbackThemeTone =
  | "accent"
  | "success"
  | "warning"
  | "error"
  | "muted"
  | "dim"
  | "text";

export interface SherpaScrollbackThemeLike {
  fg?: (token: SherpaScrollbackThemeTone, text: string) => string;
  bold?: (text: string) => string;
}

export interface SherpaScrollbackComponent {
  render(width: number): string[];
  invalidate(): void;
}

export type SherpaMilestoneEvent =
  | MilestoneEvent
  | {
      readonly kind: SherpaMilestoneKind;
      readonly runId: string;
      readonly message: string;
      readonly timestamp?: string;
      readonly detail?: string;
      readonly attemptId?: number;
      readonly metricValue?: number;
      readonly relativeGain?: number;
      readonly spentUsd?: number;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export interface SherpaMilestoneEntryData {
  readonly kind: SherpaMilestoneKind;
  readonly runId: string;
  readonly message: string;
  readonly timestamp: string;
  readonly detail?: string;
  readonly attemptId?: number;
  readonly metricValue?: number;
  readonly relativeGain?: number;
  readonly spentUsd?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SherpaWakeupDetails {
  readonly kind: WakeupKind;
  readonly runId: string;
  readonly goal: string;
  readonly status: RunStatus;
  readonly reason: string;
  readonly hasWinner: boolean;
  readonly baselineMetric: number;
  readonly incumbentMetric: number;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly relativeGain: number;
  readonly attemptsUsed: number;
  readonly maxAttempts: number;
  readonly spentUsd: number;
  readonly maxBudgetUsd: number;
  readonly elapsedMs: number;
  readonly timestamp: string;
}

export type SherpaWakeupContextLike = Pick<ExtensionContext, "hasUI">;

export interface SherpaWakeupCoordinatorOptions {
  /**
   * When `true`, also dispatch a local OS notification via `sendLocalOsNotification`
   * whenever an interactive wakeup is delivered. Default: `false`.
   */
  readonly enableOsNotify?: boolean;
  /** Custom OS notification hook (overrides `sendLocalOsNotification`). */
  readonly osNotify?: (
    input: LocalOsNotificationInput,
    opts?: LocalOsNotificationOptions,
  ) => LocalOsNotificationResult | void;
  /** Additional options forwarded to `sendLocalOsNotification` (e.g. injectable runner in tests). */
  readonly osNotifyOptions?: Omit<LocalOsNotificationOptions, "hasUI">;
}

export interface RunBriefInput {
  readonly goal: string;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly budget?: Partial<RunBudget>;
  /** Concise human-readable summary of the benchmark workload. */
  readonly workloadSummary?: string;
  /**
   * Minimum detectable relative gain as a fraction (e.g. `0.015` for `1.5%`).
   * Defaults to `max(0.01, 1.5 * calibration.cv)`.
   */
  readonly minDetectableGain?: number;
  /**
   * Whether an external held-out seed/config is active.
   * Defaults to `Boolean(contract.heldoutConfigPath)`.
   */
  readonly hasExternalHeldout?: boolean;
  /** Whether to append the `[Enter] Start   [e] Edit in chat   [Esc] Cancel` footer. Default: `true`. */
  readonly includeActionHint?: boolean;
}

export interface FormatMorningReportOptions {
  /** Whether an ephemeral harness exists for `land + keep bench`. Default: `true`. */
  readonly hasEphemeralBench?: boolean;
  /** Optional landing metadata if the winner has already been landed or reverted. */
  readonly landing?: LandingSnapshotInfo;
}

// ---------------------------------------------------------------------------
// Formatting & Sanitization Helpers (Zero External Dependencies)
// ---------------------------------------------------------------------------

function stripTerminalEscapes(raw: string): string {
  if (!raw.includes("\x1b") && !/[\x90\x98\x9b\x9d-\x9f]/.test(raw)) {
    return raw;
  }
  return raw.replace(TERMINAL_ESCAPE_REGEX, "");
}

function sanitizeInline(raw: string): string {
  return stripTerminalEscapes(raw)
    .replace(CONTROL_CHAR_REGEX, "")
    .replace(/[\r\n\t\u2028\u2029\s]+/g, " ")
    .trim();
}

function clipText(raw: string, maxWidth: number): string {
  const clean = sanitizeInline(raw);
  const limit = Math.max(1, Math.floor(maxWidth));
  if (clean.length <= limit) {
    return clean;
  }
  if (limit === 1) {
    return "…";
  }
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

function styleFg(
  theme: SherpaScrollbackThemeLike | undefined,
  token: SherpaScrollbackThemeTone,
  text: string,
): string {
  if (!text) return "";
  if (typeof theme?.fg === "function") {
    try {
      return theme.fg(token, text);
    } catch {
      return text;
    }
  }
  return text;
}

function styleBold(
  theme: SherpaScrollbackThemeLike | undefined,
  text: string,
): string {
  if (!text) return "";
  if (typeof theme?.bold === "function") {
    try {
      return theme.bold(text);
    } catch {
      return text;
    }
  }
  return text;
}

function trimNumericDecimals(fixed: string, minDecimals: number): string {
  const dot = fixed.indexOf(".");
  if (dot < 0) return fixed;
  let end = fixed.length;
  while (end > dot + 1 + minDecimals && fixed[end - 1] === "0") {
    end -= 1;
  }
  return fixed.slice(0, end);
}

function formatMetricNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return trimNumericDecimals(value.toFixed(2), 1);
  if (abs >= 0.01) return trimNumericDecimals(value.toFixed(3), 2);
  return value.toExponential(2);
}

function formatMetricWithUnit(value: number, unit: string): string {
  const num = formatMetricNumber(value);
  const cleanUnit = unit.trim();
  return cleanUnit.length > 0 ? `${num} ${cleanUnit}` : num;
}

function formatDirectionalDeltaPct(
  relativeGain: number,
  direction: MetricDirection,
): string {
  if (!Number.isFinite(relativeGain) || relativeGain === 0) {
    return "0.0%";
  }
  const metricSigned = direction === "lower" ? -relativeGain : relativeGain;
  const pct = metricSigned * 100;
  if (Math.abs(pct) < 0.05) {
    return "0.0%";
  }
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function formatComparisonCiRange(
  comparison: PairedComparisonResult,
  direction: MetricDirection,
): string {
  const lowPct = formatDirectionalDeltaPct(comparison.ci95Low, direction);
  const highPct = formatDirectionalDeltaPct(comparison.ci95High, direction);
  return direction === "lower"
    ? `[${highPct}, ${lowPct}]`
    : `[${lowPct}, ${highPct}]`;
}

function formatPValue(p: number): string {
  if (!Number.isFinite(p)) return "n/a";
  if (p < 0.0001) return "<0.0001";
  return p.toFixed(5).replace(/0+$/, "").replace(/\.$/, "");
}

function formatCompactDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  if (ms < 1_000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSec = ms / 1_000;
  if (totalSec < 60) {
    return `${totalSec >= 10 ? totalSec.toFixed(0) : totalSec.toFixed(1)}s`;
  }
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) {
    return `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    return "$0.00";
  }
  return `$${amount.toFixed(2)}`;
}

function shortSha(sha: string | undefined): string {
  if (!sha) return "unknown";
  return sha.trim().slice(0, 8);
}

function formatPathList(
  paths: readonly string[],
  maxItems = 5,
  emptyFallback = "(none)",
): string {
  const cleaned = paths.map((p) => sanitizeInline(p)).filter(Boolean);
  if (cleaned.length === 0) {
    return emptyFallback;
  }
  if (cleaned.length <= maxItems) {
    return cleaned.join(", ");
  }
  return `${cleaned.slice(0, maxItems).join(", ")}, +${cleaned.length - maxItems} more`;
}

function formatOracleSummary(contract: EvalContract): string {
  const { oracle } = contract;
  if (oracle.mode === "exact-hash") {
    return "exact-hash (canonicalized)";
  }
  if (oracle.mode === "numeric-tol") {
    const tolParts: string[] = [];
    if (
      typeof oracle.relativeTolerance === "number" &&
      Number.isFinite(oracle.relativeTolerance)
    ) {
      tolParts.push(`rtol=${oracle.relativeTolerance}`);
    }
    if (
      typeof oracle.absoluteTolerance === "number" &&
      Number.isFinite(oracle.absoluteTolerance)
    ) {
      tolParts.push(`atol=${oracle.absoluteTolerance}`);
    }
    return tolParts.length > 0
      ? `numeric-tol (${tolParts.join(", ")})`
      : "numeric-tol";
  }
  return "tests-only";
}

function defaultMilestoneMessage(kind: SherpaMilestoneKind): string {
  switch (kind) {
    case "start":
      return "Optimization run started";
    case "calibration_ready":
      return "Baseline calibration complete";
    case "new_winner":
      return "New verified winner promoted";
    case "escalate_deep":
      return "Escalated to deep climber";
    case "quiet_cpu":
      return "Waiting for quiet CPU";
    case "simplify_start":
      return "Starting final Simplify & Prove pass";
    case "finalize":
      return "Final verification complete";
    case "landed":
      return "Winner landed";
    case "paused":
      return "Run paused";
    case "stopped":
      return "Run stopped";
    case "failed":
      return "Run failed";
  }
}

function milestoneGlyphAndTone(kind: SherpaMilestoneKind): {
  readonly glyph: string;
  readonly tone: SherpaScrollbackThemeTone;
} {
  switch (kind) {
    case "start":
    case "calibration_ready":
    case "escalate_deep":
    case "simplify_start":
      return { glyph: "◆", tone: "accent" };
    case "new_winner":
    case "finalize":
    case "landed":
      return { glyph: "✓", tone: "success" };
    case "quiet_cpu":
      return { glyph: "⚠", tone: "warning" };
    case "paused":
      return { glyph: "⏸", tone: "warning" };
    case "stopped":
      return { glyph: "■", tone: "muted" };
    case "failed":
      return { glyph: "✗", tone: "error" };
  }
}

function isRoutineNonCheckpointPauseReason(reason: string | undefined): boolean {
  if (!reason) return true;
  const norm = reason.trim().toLowerCase();
  if (!norm) return true;
  return (
    norm === "user" ||
    norm === "paused by user" ||
    norm === "paused_by_user" ||
    norm === "manual" ||
    norm === "recovered"
  );
}

// ---------------------------------------------------------------------------
// Major Milestone Guard & Zero-Token Scrollback Entries
// ---------------------------------------------------------------------------

/**
 * Type guard verifying that `kind` is one of the 11 major lifecycle transitions
 * allowed in scrollback (strictly rejecting routine attempt discards).
 */
export function isMajorMilestoneKind(
  kind: unknown,
): kind is SherpaMilestoneKind {
  return typeof kind === "string" && MAJOR_MILESTONE_KIND_SET.has(kind);
}

/**
 * Emits a zero-token scrollback entry via `pi.appendEntry(SHERPA_MILESTONE_ENTRY_TYPE, ...)`.
 * Strictly filters to major transitions — routine discards or unknown kinds return `false`
 * without calling `pi.appendEntry`.
 */
export function emitSherpaMilestone(
  pi: Pick<ExtensionAPI, "appendEntry">,
  event: SherpaMilestoneEvent,
): boolean {
  if (!event || !isMajorMilestoneKind(event.kind)) {
    return false;
  }
  if (typeof pi?.appendEntry !== "function") {
    return false;
  }

  const cleanMessage =
    typeof event.message === "string" && sanitizeInline(event.message).length > 0
      ? sanitizeInline(event.message)
      : defaultMilestoneMessage(event.kind);

  const rawDetail =
    "detail" in event && typeof event.detail === "string"
      ? sanitizeInline(event.detail)
      : undefined;

  const payload: SherpaMilestoneEntryData = {
    kind: event.kind,
    runId: sanitizeInline(event.runId || "unknown"),
    message: cleanMessage,
    timestamp:
      typeof event.timestamp === "string" && event.timestamp.trim().length > 0
        ? event.timestamp
        : new Date().toISOString(),
    ...(rawDetail ? { detail: rawDetail } : {}),
    ...(event.attemptId !== undefined ? { attemptId: event.attemptId } : {}),
    ...(event.metricValue !== undefined
      ? { metricValue: event.metricValue }
      : {}),
    ...(event.relativeGain !== undefined
      ? { relativeGain: event.relativeGain }
      : {}),
    ...(event.spentUsd !== undefined ? { spentUsd: event.spentUsd } : {}),
    ...(event.details !== undefined ? { details: event.details } : {}),
  };

  try {
    pi.appendEntry(SHERPA_MILESTONE_ENTRY_TYPE, payload);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Custom Scrollback Renderers (Entry + Wakeup Message)
// ---------------------------------------------------------------------------

/**
 * Renders a concise, plain-engineering scrollback line for a major milestone.
 * Collapsed mode is strictly a single line clipped to `width`.
 */
export function renderSherpaMilestoneLines(
  data: SherpaMilestoneEntryData,
  width: number,
  expanded: boolean,
  theme?: SherpaScrollbackThemeLike,
): string[] {
  const safeKind: SherpaMilestoneKind = isMajorMilestoneKind(data.kind)
    ? data.kind
    : "start";
  const { glyph, tone } = milestoneGlyphAndTone(safeKind);
  const prefixPlain = `${glyph} [sherpa]`;
  const safeWidth = Math.max(
    4,
    Math.floor(Number.isFinite(width) && width > 0 ? width : 80),
  );
  const rawMessage = data.message || defaultMilestoneMessage(safeKind);
  let headerLine: string;
  if (safeWidth <= prefixPlain.length + 1) {
    headerLine = styleFg(
      theme,
      tone,
      clipText(`${prefixPlain} ${rawMessage}`, safeWidth),
    );
  } else {
    const badge = styleFg(theme, tone, prefixPlain);
    const msgBudget = safeWidth - prefixPlain.length - 1;
    const headline = clipText(rawMessage, msgBudget);
    headerLine = `${badge} ${styleBold(theme, headline)}`;
  }
  const lines: string[] = [headerLine];

  if (expanded) {
    const detailWidth = Math.max(4, safeWidth - 2);
    if (data.detail && data.detail.trim().length > 0) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(data.detail, detailWidth))}`,
      );
    }
    const metaParts: string[] = [];
    if (data.runId) metaParts.push(`run ${sanitizeInline(data.runId)}`);
    if (data.attemptId !== undefined) metaParts.push(`attempt #${data.attemptId}`);
    if (data.spentUsd !== undefined && Number.isFinite(data.spentUsd)) {
      metaParts.push(formatUsd(data.spentUsd));
    }
    if (metaParts.length > 0) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(metaParts.join(" · "), detailWidth))}`,
      );
    }
  }

  return lines;
}

/**
 * Renders a compact scrollback banner for a `pi-sherpa-wakeup` follow-up message
 * so Pi never dumps the full raw wakeup prompt into a default box.
 */
export function renderSherpaWakeupLines(
  details: SherpaWakeupDetails | undefined,
  width: number,
  expanded: boolean,
  theme?: SherpaScrollbackThemeLike,
): string[] {
  const safeWidth = Math.max(
    4,
    Math.floor(Number.isFinite(width) && width > 0 ? width : 80),
  );
  let glyph = "◆";
  let tone: SherpaScrollbackThemeTone = "accent";
  let headlineText = "Optimization update — summarizing results";

  if (details) {
    const runLabel = sanitizeInline(details.runId);
    if (details.kind === "completed") {
      glyph = "✓";
      tone = "success";
      if (details.hasWinner) {
        const delta = formatDirectionalDeltaPct(
          details.relativeGain,
          details.metricDirection,
        );
        const baseStr = formatMetricWithUnit(
          details.baselineMetric,
          details.metricUnit,
        );
        const bestStr = formatMetricWithUnit(
          details.incumbentMetric,
          details.metricUnit,
        );
        headlineText = `Run ${runLabel} completed · ${delta} (${baseStr} → ${bestStr})`;
      } else {
        headlineText = `Run ${runLabel} completed · 0.0% gain (diagnostic report ready)`;
      }
    } else if (details.kind === "paused") {
      glyph = "⏸";
      tone = "warning";
      const reason = sanitizeInline(details.reason || "checkpoint");
      headlineText = `Run ${runLabel} paused (${reason}) — awaiting decision`;
    } else if (details.kind === "failed") {
      glyph = "✗";
      tone = "error";
      headlineText = `Run ${runLabel} failed — summarizing diagnostics`;
    }
  }

  const prefixPlain = `${glyph} [sherpa]`;
  let headerLine: string;
  if (safeWidth <= prefixPlain.length + 1) {
    headerLine = styleFg(
      theme,
      tone,
      clipText(`${prefixPlain} ${headlineText}`, safeWidth),
    );
  } else {
    const badge = styleFg(theme, tone, prefixPlain);
    const headlineBudget = safeWidth - prefixPlain.length - 1;
    headerLine = `${badge} ${styleBold(theme, clipText(headlineText, headlineBudget))}`;
  }
  const lines: string[] = [headerLine];

  if (expanded && details) {
    const detailWidth = Math.max(4, safeWidth - 2);
    lines.push(
      `  ${styleFg(theme, "muted", clipText(`Goal: ${details.goal}`, detailWidth))}`,
    );
    lines.push(
      `  ${styleFg(
        theme,
        "muted",
        clipText(
          `Progress: ${details.attemptsUsed}/${details.maxAttempts} runs · ${formatUsd(details.spentUsd)}/${formatUsd(details.maxBudgetUsd)} · ${formatCompactDurationMs(details.elapsedMs)}`,
          detailWidth,
        ),
      )}`,
    );
    if (details.reason && details.reason.trim().length > 0) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(`Reason: ${details.reason}`, detailWidth))}`,
      );
    }
  }

  return lines;
}

/**
 * Registers Pi scrollback renderers for both zero-token `pi-sherpa-milestone`
 * custom entries and `pi-sherpa-wakeup` custom messages.
 */
export function registerSherpaScrollbackRenderers(
  pi: Pick<ExtensionAPI, "registerEntryRenderer" | "registerMessageRenderer">,
): void {
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<SherpaMilestoneEntryData>(
      SHERPA_MILESTONE_ENTRY_TYPE,
      (entry, options, theme) => {
        const data = entry.data;
        if (
          !data ||
          !isMajorMilestoneKind(data.kind) ||
          typeof data.message !== "string"
        ) {
          return undefined;
        }
        const component: SherpaScrollbackComponent = {
          render(width: number) {
            return renderSherpaMilestoneLines(
              data,
              width,
              options.expanded,
              theme as unknown as SherpaScrollbackThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer<SherpaWakeupDetails>(
      SHERPA_WAKEUP_MESSAGE_TYPE,
      (message, options, theme) => {
        // Always return a compact banner component when display: true so Pi
        // never dumps raw wakeup prompt text into a default message box.
        const component: SherpaScrollbackComponent = {
          render(width: number) {
            return renderSherpaWakeupLines(
              message.details,
              width,
              options.expanded,
              theme as unknown as SherpaScrollbackThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }
}

// ---------------------------------------------------------------------------
// 15-Second Brief Formatter (RFC-001 §3.2)
// ---------------------------------------------------------------------------

/**
 * Renders the crisp 15-second 6-line Phase 0 confirmation Brief from RFC-001 §3.2:
 * Command, Baseline (± noise + CV + min detectable gain), Workload (`[v] view harness`),
 * Oracle (+ full tests + external held-out), Editable/Locked Scope, and Stop rules.
 */
export function formatRunBrief(input: RunBriefInput): string {
  const { goal, contract, calibration } = input;
  const budget: RunBudget = {
    ...DEFAULT_RUN_BUDGET,
    ...input.budget,
  };

  const cleanGoal = sanitizeInline(goal) || "Optimization run";
  const cleanCmd = sanitizeInline(contract.evalCommand);

  let trialNote: string;
  if (contract.metric.kind === "deterministic") {
    trialNote = "deterministic";
  } else if (
    Number.isFinite(calibration.trialDurationMs) &&
    calibration.trialDurationMs > 0
  ) {
    trialNote = `${formatCompactDurationMs(calibration.trialDurationMs)}/trial · target: 0.5–3s`;
  } else {
    trialNote = "target: 0.5–3s/trial";
  }

  const unit = contract.metric.unit.trim();
  const medianStr = formatMetricWithUnit(calibration.median, unit);
  const madStr = formatMetricWithUnit(calibration.mad, unit);
  const cvPct = `${(Math.max(0, calibration.cv) * 100).toFixed(1)}%`;
  const minGainFraction =
    typeof input.minDetectableGain === "number" &&
    Number.isFinite(input.minDetectableGain)
      ? Math.max(0, input.minDetectableGain)
      : Math.max(0.01, 1.5 * Math.max(0, calibration.cv));
  const minGainPct = `${(minGainFraction * 100).toFixed(1)}%`;

  const workloadText =
    input.workloadSummary && sanitizeInline(input.workloadSummary).length > 0
      ? sanitizeInline(input.workloadSummary)
      : `${contract.metric.direction === "lower" ? "minimize" : "maximize"} ${sanitizeInline(contract.metric.name)}`;

  const oracleParts: string[] = [formatOracleSummary(contract)];
  const fullTestCmd = sanitizeInline(contract.fullTestCommand);
  if (fullTestCmd) {
    oracleParts.push(fullTestCmd);
  }
  const hasExternalHeldout =
    input.hasExternalHeldout ?? Boolean(contract.heldoutConfigPath);
  oracleParts.push(
    hasExternalHeldout ? "held-out seed (external)" : "held-out: none",
  );

  const lockedDisplay = [...contract.lockedPaths];
  if (
    contract.ephemeralHarnessPath &&
    !lockedDisplay.includes(contract.ephemeralHarnessPath) &&
    !lockedDisplay.includes("bench")
  ) {
    lockedDisplay.push("bench");
  }

  const editableStr = formatPathList(
    contract.editablePaths,
    5,
    "(none specified)",
  );
  const lockedStr = formatPathList(lockedDisplay, 5, "(none)");

  const stopRuleLine = [
    formatCompactDurationMs(budget.maxWallClockMs),
    formatUsd(budget.maxBudgetUsd),
    `${budget.maxAttempts} runs`,
    `early-stop on ${budget.fastStallLimit} fast + ${budget.deepStallLimit} deep stalls`,
  ].join(" · ");

  const lines: string[] = [
    `pi-sherpa Brief — ${cleanGoal}`,
    `  Command:    ${cleanCmd}  (${trialNote})`,
    `  Baseline:   ${medianStr} ± ${madStr} (CV ${cvPct} · min detectable gain: ${minGainPct})`,
    `  Workload:   ${workloadText}  [v] view harness`,
    `  Oracle:     ${oracleParts.join(" + ")}`,
    `  Scope:      editable: ${editableStr}  |  locked: ${lockedStr}`,
    `  Stop rules: ${stopRuleLine}`,
  ];

  if (calibration.warning && sanitizeInline(calibration.warning).length > 0) {
    lines.push(`  Warning:    ${sanitizeInline(calibration.warning)}`);
  }

  if (input.includeActionHint !== false) {
    lines.push("  [Enter] Start   [e] Edit in chat   [Esc] Cancel");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Morning Report Chat Formatter (RFC-001 §3.4)
// ---------------------------------------------------------------------------

/**
 * Formats a concise chat Morning Report from a structured `MorningReport`:
 * - With a verified winner: 1 clear recommended winner with exact 95% CI,
 *   verification badges, alternates tucked into a single 1-line footnote,
 *   and clear `land` / `land + keep bench` next-step prompt.
 * - With 0% verified gain: valuable diagnostic summary with baseline phase
 *   breakdown, disproved hypotheses, and structural unlock notes.
 */
export function formatMorningReportMarkdown(
  report: MorningReport,
  options: FormatMorningReportOptions = {},
): string {
  const goal = sanitizeInline(report.goal) || "Optimization run";
  const baseStr = formatMetricWithUnit(report.baselineMetric, report.metricUnit);
  const winnerStr = formatMetricWithUnit(report.winnerMetric, report.metricUnit);
  const deltaStr = formatDirectionalDeltaPct(
    report.relativeGain,
    report.metricDirection,
  );
  const spentStr = formatUsd(report.stats.spentUsd);
  const elapsedStr = formatCompactDurationMs(report.stats.elapsedMs);

  const lines: string[] = [`### pi-sherpa Morning Report — ${goal}`, ""];

  if (report.hasWinner) {
    const ciPart = report.winnerComparison
      ? `, 95% CI ${formatComparisonCiRange(
          report.winnerComparison,
          report.metricDirection,
        )}, p=${formatPValue(report.winnerComparison.signFlipPValue)}, K=${report.winnerComparison.pairCount}`
      : "";

    lines.push(
      `**Recommended winner:** ${deltaStr} ${sanitizeInline(report.metricName)} (${baseStr} → ${winnerStr}${ciPart})`,
    );

    const refPart = report.winnerRef ? ` (\`${report.winnerRef}\`)` : "";
    lines.push(
      `**Checkpoint:** \`${shortSha(report.winnerSha)}\`${refPart} · ${report.stats.attemptsTotal} runs (${report.stats.attemptsKept} kept) · ${spentStr} · ${elapsedStr}`,
    );

    if (report.verification) {
      const v = report.verification;
      const checks: string[] = [
        `clean build ${v.cleanBuildVerified ? "✓" : "✗"}`,
        `full tests ${v.fullTestsPassed ? "✓" : "✗"}`,
        `held-out ${
          v.heldoutVerified ? (v.heldoutPassed ? "✓" : "✗") : "n/a"
        }`,
      ];
      if (v.verifierVerdict) {
        checks.push(`verifier ${v.verifierVerdict}`);
      }
      if (v.simplifiedAccepted) {
        checks.push("simplified ✓");
      }
      lines.push(`**Verified:** ${checks.join(" · ")}`);
      if (v.verifierVerdict === "flag_warning" && v.verifierReason) {
        lines.push(`> Verifier note: ${sanitizeInline(v.verifierReason)}`);
      }
    }

    if (report.provenWins.length > 0) {
      lines.push("", "**Key changes:**");
      for (const win of report.provenWins.slice(0, 5)) {
        lines.push(`- ${sanitizeInline(win)}`);
      }
      if (report.provenWins.length > 5) {
        lines.push(`- _+${report.provenWins.length - 5} more kept changes_`);
      }
    }

    // Alternates tucked into a strict 1-line footnote (never a multi-camp menu).
    const footnote = buildRunnerUpFootnoteLine(report);
    if (footnote) {
      lines.push("", `_${footnote}_`);
    }

    // Landing prompt (or landed/fallback-branch status if already applied).
    const landing = options.landing;
    if (
      (landing?.strategyUsed === "branch" || Boolean(landing?.fallbackBranch)) &&
      !landing?.undoneAt
    ) {
      const branch = landing?.fallbackBranch ?? "sherpa/result";
      const benchPart = landing?.keptBenchPath
        ? ` (benchmark saved to \`${landing.keptBenchPath}\`)`
        : "";
      lines.push(
        "",
        `Saved on review branch \`${branch}\`${benchPart}. Inspect or merge when ready.`,
      );
    } else if (landing?.landedSha && !landing.undoneAt) {
      const target = `\`${landing.targetBranch ?? "current branch"}\``;
      const benchPart = landing.keptBenchPath
        ? ` (benchmark saved to \`${landing.keptBenchPath}\`)`
        : "";
      lines.push(
        "",
        `Landed on ${target}${benchPart}. Reply **"undo"** to revert safely.`,
      );
    } else if (options.hasEphemeralBench === false) {
      lines.push(
        "",
        `Next: reply **"land"** to apply this winner to your branch (or **"land + keep bench"** to save the benchmark harness too).`,
      );
    } else {
      lines.push(
        "",
        `Next: reply **"land"** to apply this winner, or **"land + keep bench"** to apply and keep the calibrated benchmark harness.`,
      );
    }

    return lines.join("\n");
  }

  // 0%-gain diagnostic report (RFC-001 §3.4)
  lines.push(
    `**Outcome:** 0.0% verified gain (baseline ${baseStr} unchanged · ${report.stats.attemptsTotal} runs · ${spentStr} · ${elapsedStr})`,
  );

  lines.push("", "**Baseline Phase Breakdown:**");
  if (report.baselinePhaseBreakdown.length > 0) {
    for (const entry of report.baselinePhaseBreakdown) {
      lines.push(
        `- **${sanitizeInline(entry.phase)}:** ${entry.ms.toFixed(1)} ms (${entry.sharePercent.toFixed(1)}%)`,
      );
    }
  } else {
    lines.push(
      "- No phase breakdown (`DIAG <phase>=<ms>`) was emitted by the benchmark harness.",
    );
  }

  lines.push("", "**Disproved Hypotheses:**");
  if (report.disprovedHypotheses.length > 0) {
    for (const hyp of report.disprovedHypotheses) {
      lines.push(`- ${sanitizeInline(hyp)}`);
    }
  } else {
    lines.push("- None recorded.");
  }

  if (report.buildTestFailures.length > 0) {
    lines.push("", "**Build / Test Failures (eligible to retry):**");
    for (const failure of report.buildTestFailures.slice(0, 5)) {
      lines.push(`- ${sanitizeInline(failure)}`);
    }
  }

  if (report.cheatRejections.length > 0) {
    lines.push("", "**Rejected Shortcuts (anti-cheat):**");
    for (const rejection of report.cheatRejections.slice(0, 5)) {
      lines.push(`- ${sanitizeInline(rejection)}`);
    }
  }

  lines.push("", "**Structural Notes:**");
  if (report.structuralNotes.length > 0) {
    for (const note of report.structuralNotes) {
      lines.push(`- ${sanitizeInline(note)}`);
    }
  } else {
    lines.push("- No structural blockers recorded.");
  }

  lines.push(
    "",
    "Next: widen editable scope, relax a structural boundary, or steer a new direction to run again.",
  );

  return lines.join("\n");
}

function buildRunnerUpFootnoteLine(report: MorningReport): string | undefined {
  if (report.runnerUps.length > 0) {
    const items = report.runnerUps.slice(0, 3).map((ru) => {
      const pct = formatDirectionalDeltaPct(
        ru.relativeGain,
        report.metricDirection,
      );
      return `run #${ru.attemptId} (${pct})`;
    });
    const extra =
      report.runnerUps.length > 3 ? ` +${report.runnerUps.length - 3} more` : "";
    return `Alternate: say "compare" to inspect ${items.join(", ")}${extra}.`;
  }
  if (report.runnerUpFootnote && sanitizeInline(report.runnerUpFootnote)) {
    return sanitizeInline(report.runnerUpFootnote);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Ephemeral Live Context for `before_agent_start` (0 Tokens When Idle)
// ---------------------------------------------------------------------------

/**
 * Builds an ultra-compact ephemeral system-prompt context block for
 * `before_agent_start` ONLY while a run is active or warm.
 *
 * Returns `null` when idle (`null`/`undefined`, `phase === "idle"`, or
 * `status === "stopped"`) so idle overhead is strictly 0 tokens.
 */
export function formatEphemeralActiveContext(
  snapshot: ControllerSnapshot | null | undefined,
): string | null {
  if (!snapshot) {
    return null;
  }
  if (snapshot.phase === "idle" || snapshot.status === "stopped") {
    return null;
  }

  const isActive = ACTIVE_RUN_STATUSES.has(snapshot.status);
  const isWarmRecent = WARM_TERMINAL_STATUSES.has(snapshot.status);
  if (!isActive && !isWarmRecent) {
    return null;
  }

  const goal = sanitizeInline(snapshot.goal);
  const baseStr = formatMetricWithUnit(
    snapshot.baselineMetric,
    snapshot.metricUnit,
  );
  const incumbentStr = formatMetricWithUnit(
    snapshot.incumbentMetric,
    snapshot.metricUnit,
  );
  const deltaStr = formatDirectionalDeltaPct(
    snapshot.relativeGainFromBaseline,
    snapshot.metricDirection,
  );
  const hasWinner = snapshot.incumbentSha !== snapshot.baseSha;

  if (isActive) {
    const statusLabel =
      snapshot.status === "paused" && snapshot.pauseReason
        ? `paused (${sanitizeInline(snapshot.pauseReason)})`
        : `${snapshot.status} (${snapshot.phase})`;

    const lines: string[] = [
      "[PI-SHERPA ACTIVE RUN]",
      `Run: ${snapshot.runId} | Status: ${statusLabel} | Goal: ${goal}`,
      `Metric (${sanitizeInline(snapshot.metricName)}): ${baseStr} → ${incumbentStr} (${deltaStr}) | Runs: ${snapshot.usage.attemptsUsed}/${snapshot.budget.maxAttempts} | Budget: ${formatUsd(snapshot.usage.spentUsd)}/${formatUsd(snapshot.budget.maxBudgetUsd)}`,
    ];

    if (snapshot.activeAttempt) {
      const a = snapshot.activeAttempt;
      const hyp = a.hypothesisSummary
        ? ` — ${clipText(a.hypothesisSummary, 100)}`
        : "";
      lines.push(
        `Current: run #${a.attemptId} [${a.tier}] ${a.phase}${a.stage ? `:${a.stage}` : ""}${hyp}`,
      );
    } else if (snapshot.status === "paused") {
      lines.push(
        "Paused checkpoint: only user-initiated turns may raise budget/attempt caps on resume.",
      );
    }

    if (snapshot.pendingSteeringCount > 0) {
      lines.push(`Pending steering notes: ${snapshot.pendingSteeringCount}`);
    }

    lines.push(
      "Use `sherpa_inspect` to inspect ledger/diffs or `sherpa_control` to steer/pause/resume/stop.",
    );
    return lines.join("\n");
  }

  // Warm recent terminal run (`completed` or `failed`)
  const lines: string[] = [
    "[PI-SHERPA RECENT RUN]",
    `Run: ${snapshot.runId} | Status: ${snapshot.status} | Goal: ${goal}`,
  ];

  if (snapshot.status === "completed") {
    if (hasWinner) {
      const landing = snapshot.landing;
      const landStatus = landing?.undoneAt
        ? "landing reverted (winner checkpoint still available)"
        : landing?.strategyUsed === "branch" || landing?.fallbackBranch
          ? `saved on ${landing.fallbackBranch ?? "review branch"}`
          : landing?.landedSha
            ? `landed on ${landing.targetBranch ?? "branch"} (undo via sherpa_control)`
            : 'unapplied — land via sherpa_control(action="apply", keepBench?)';
      lines.push(
        `Winner: ${baseStr} → ${incumbentStr} (${deltaStr}, ${shortSha(snapshot.incumbentSha)}) | ${landStatus}`,
      );
    } else {
      lines.push(
        `Result: 0.0% verified gain (${snapshot.usage.attemptsUsed} runs, ${formatUsd(snapshot.usage.spentUsd)}).`,
      );
    }
  } else {
    const errReason = snapshot.finishReason || snapshot.lastMessage || "failed";
    lines.push(`Diagnostic: ${clipText(errReason, 180)}`);
  }

  lines.push(
    "Direct tools remain unlocked; use `sherpa_inspect` or `sherpa_control` if the user asks about this run.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Wakeup Eligibility, Payloads & Coordinator
// ---------------------------------------------------------------------------

/**
 * Returns `true` only when `event` represents a terminal completion/failure,
 * budget exhaustion, or genuine human checkpoint pause (never routine user
 * pauses or stopped/in-progress states).
 */
export function isWakeupEligibleEvent(event: WakeupEvent | null | undefined): boolean {
  if (!event || typeof event.runId !== "string" || !event.runId.trim()) {
    return false;
  }
  if (event.status === "stopped") {
    return false;
  }
  if (event.kind === "completed" || event.kind === "failed") {
    return true;
  }
  if (event.kind === "paused") {
    return !isRoutineNonCheckpointPauseReason(event.reason);
  }
  return false;
}

export function buildWakeupDetails(event: WakeupEvent): SherpaWakeupDetails {
  const { snapshot } = event;
  return {
    kind: event.kind,
    runId: event.runId,
    goal: sanitizeInline(snapshot.goal),
    status: event.status,
    reason: sanitizeInline(event.reason),
    hasWinner: snapshot.incumbentSha !== snapshot.baseSha,
    baselineMetric: snapshot.baselineMetric,
    incumbentMetric: snapshot.incumbentMetric,
    metricName: sanitizeInline(snapshot.metricName),
    metricUnit: snapshot.metricUnit,
    metricDirection: snapshot.metricDirection,
    relativeGain: snapshot.relativeGainFromBaseline,
    attemptsUsed: snapshot.usage.attemptsUsed,
    maxAttempts: snapshot.budget.maxAttempts,
    spentUsd: snapshot.usage.spentUsd,
    maxBudgetUsd: snapshot.budget.maxBudgetUsd,
    elapsedMs: snapshot.usage.elapsedMs,
    timestamp: event.timestamp,
  };
}

export function buildWakeupOsNotification(
  event: WakeupEvent,
): LocalOsNotificationInput {
  const { snapshot } = event;
  const goal = sanitizeInline(snapshot.goal) || event.runId;
  const hasWinner = snapshot.incumbentSha !== snapshot.baseSha;
  const delta = formatDirectionalDeltaPct(
    snapshot.relativeGainFromBaseline,
    snapshot.metricDirection,
  );

  if (event.kind === "completed") {
    return {
      title: `pi-sherpa complete: ${goal}`,
      body: hasWinner
        ? `Winner ${delta} (${formatMetricWithUnit(snapshot.baselineMetric, snapshot.metricUnit)} → ${formatMetricWithUnit(snapshot.incumbentMetric, snapshot.metricUnit)}) · ready to land`
        : `Finished with 0.0% verified gain (${snapshot.usage.attemptsUsed} runs, ${formatUsd(snapshot.usage.spentUsd)}) · diagnostic report ready`,
    };
  }

  if (event.kind === "paused") {
    return {
      title: `pi-sherpa paused: ${goal}`,
      body: `Checkpoint (${sanitizeInline(event.reason || "decision needed")}) after ${snapshot.usage.attemptsUsed} runs (${formatUsd(snapshot.usage.spentUsd)})`,
    };
  }

  return {
    title: `pi-sherpa failed: ${goal}`,
    body: sanitizeInline(event.reason || snapshot.lastMessage || "Optimization run failed"),
  };
}

export function buildWakeupMessageContent(event: WakeupEvent): string {
  const { snapshot, report } = event;
  const lines: string[] = [
    `[PI-SHERPA EVENT: ${event.kind.toUpperCase()}]`,
    `Run: ${event.runId} | Status: ${event.status} | Reason: ${sanitizeInline(event.reason || event.kind)}`,
    `Goal: ${sanitizeInline(snapshot.goal)}`,
    `Progress: ${snapshot.usage.attemptsUsed}/${snapshot.budget.maxAttempts} runs | Budget: ${formatUsd(snapshot.usage.spentUsd)}/${formatUsd(snapshot.budget.maxBudgetUsd)} | Elapsed: ${formatCompactDurationMs(snapshot.usage.elapsedMs)}`,
  ];

  if (report) {
    lines.push("", formatMorningReportMarkdown(report, {
      ...(snapshot.landing ? { landing: snapshot.landing } : {}),
    }));
  } else if (event.kind === "failed") {
    lines.push(
      `Diagnostic: ${sanitizeInline(event.reason || snapshot.finishReason || snapshot.lastMessage || "Unknown error")}`,
    );
  }

  lines.push("");
  if (event.kind === "completed") {
    lines.push(
      'INSTRUCTION: Present this Morning Report concisely to the user in plain engineering English. If a verified winner exists, clearly offer "land" or "land + keep bench" (without exposing internal tool names). If 0% gain, highlight the phase breakdown, disproved hypotheses, and structural unlock boundaries.',
    );
  } else if (event.kind === "paused") {
    lines.push(
      "INSTRUCTION (HUMAN CHECKPOINT): Explain concisely why the run paused (e.g. budget ceiling reached) and ask the user how to proceed (e.g. add budget and resume, steer, inspect, or land the current best checkpoint). Do NOT attempt to raise budget/attempt/time caps autonomously.",
    );
  } else {
    lines.push(
      "INSTRUCTION: Briefly explain in plain English why the optimization run failed, highlight any preserved best checkpoint if present, and suggest clear next steps.",
    );
  }

  return lines.join("\n");
}

/**
 * Coordinates main-LLM follow-up wakeups (`pi-sherpa-wakeup`) for terminal
 * completion/failure, budget exhaustion, and human checkpoints:
 * - Strictly suppressed when `!ctx?.hasUI` (headless `pi -p`).
 * - Strictly suppressed while `suppressWakeupForRunId(runId)` is held (e.g. synchronous `wait: true`).
 * - Deduplicates repeated terminal events for the same `(runId, kind)` and
 *   repeated identical pause checkpoints until resumed.
 */
export class SherpaWakeupCoordinator {
  private readonly pi: Pick<ExtensionAPI, "sendMessage">;
  private readonly enableOsNotify: boolean;
  private readonly osNotifyFn?: (
    input: LocalOsNotificationInput,
    opts?: LocalOsNotificationOptions,
  ) => LocalOsNotificationResult | void;
  private readonly osNotifyOptions?: Omit<LocalOsNotificationOptions, "hasUI">;

  private readonly suppressedWakeupCounts = new Map<string, number>();
  private readonly handledTerminalKeys = new Set<string>();
  private readonly handledTerminalRunIds = new Set<string>();
  private readonly handledPauseKeys = new Set<string>();

  constructor(
    pi: Pick<ExtensionAPI, "sendMessage">,
    options: SherpaWakeupCoordinatorOptions = {},
  ) {
    this.pi = pi;
    this.enableOsNotify = Boolean(options.enableOsNotify || options.osNotify);
    this.osNotifyFn = options.osNotify;
    this.osNotifyOptions = options.osNotifyOptions;
  }

  /**
   * Ref-counted suppression guard for a `runId` (used during synchronous
   * `wait: true` calls so `pi.sendMessage` does not fire an extra wakeup turn).
   * Calling the returned release function multiple times is safe and idempotent.
   */
  suppressWakeupForRunId(runId: string): () => void {
    const prev = this.suppressedWakeupCounts.get(runId) ?? 0;
    this.suppressedWakeupCounts.set(runId, prev + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.suppressedWakeupCounts.get(runId) ?? 0;
      if (cur <= 1) {
        this.suppressedWakeupCounts.delete(runId);
      } else {
        this.suppressedWakeupCounts.set(runId, cur - 1);
      }
    };
  }

  isWakeupSuppressed(runId: string): boolean {
    return (this.suppressedWakeupCounts.get(runId) ?? 0) > 0;
  }

  /**
   * Marks a run's terminal wakeup as already handled (e.g. when hydrating an
   * already-completed historical run on `/reload` so old wakeups never replay).
   */
  markTerminalHandled(runId: string, kind?: "completed" | "failed"): void {
    this.handledTerminalRunIds.add(runId);
    if (kind) {
      this.handledTerminalKeys.add(`${runId}:${kind}`);
    } else {
      this.handledTerminalKeys.add(`${runId}:completed`);
      this.handledTerminalKeys.add(`${runId}:failed`);
    }
  }

  /**
   * Clears pause-checkpoint deduplication for `runId` when a run is resumed,
   * allowing a future budget exhaustion or human checkpoint pause to wake again.
   */
  clearPauseDedupe(runId: string): void {
    const prefix = `${runId}:paused:`;
    for (const key of this.handledPauseKeys) {
      if (key.startsWith(prefix)) {
        this.handledPauseKeys.delete(key);
      }
    }
  }

  /** Clears deduplication and suppression tracking for a single `runId`. */
  clearRun(runId: string): void {
    this.suppressedWakeupCounts.delete(runId);
    this.handledTerminalRunIds.delete(runId);
    this.handledTerminalKeys.delete(`${runId}:completed`);
    this.handledTerminalKeys.delete(`${runId}:failed`);
    this.clearPauseDedupe(runId);
  }

  /** Resets all deduplication and suppression state (e.g. on session switch). */
  reset(): void {
    this.suppressedWakeupCounts.clear();
    this.handledTerminalKeys.clear();
    this.handledTerminalRunIds.clear();
    this.handledPauseKeys.clear();
  }

  /**
   * Delivers a follow-up wakeup message to Pi's main window via `pi.sendMessage`
   * (`triggerTurn: true, deliverAs: "followUp"`).
   *
   * Returns `true` if a wakeup message was actually delivered, or `false` if
   * suppressed (`!hasUI`, `suppressWakeupForRunId`), ineligible, or deduplicated.
   */
  deliverWakeup(
    event: WakeupEvent,
    ctx: SherpaWakeupContextLike | null | undefined,
  ): boolean {
    if (!isWakeupEligibleEvent(event)) {
      return false;
    }

    // Headless guard: never wake main LLM without an interactive UI.
    if (!ctx || !ctx.hasUI) {
      return false;
    }

    // Synchronous wait guard (e.g. `wait: true`).
    if (this.isWakeupSuppressed(event.runId)) {
      return false;
    }

    if (typeof this.pi?.sendMessage !== "function") {
      return false;
    }

    const isTerminal = event.kind === "completed" || event.kind === "failed";
    const terminalKey = `${event.runId}:${event.kind}`;
    const pauseKey = `${event.runId}:paused:${sanitizeInline(event.reason).toLowerCase()}:${event.snapshot.usage.attemptsUsed}:${event.snapshot.budget.maxBudgetUsd}`;

    if (isTerminal) {
      if (
        this.handledTerminalKeys.has(terminalKey) ||
        this.handledTerminalRunIds.has(event.runId)
      ) {
        return false;
      }
    } else if (this.handledPauseKeys.has(pauseKey)) {
      return false;
    }

    const content = buildWakeupMessageContent(event);
    const details = buildWakeupDetails(event);

    try {
      this.pi.sendMessage(
        {
          customType: SHERPA_WAKEUP_MESSAGE_TYPE,
          content,
          display: true,
          details,
        },
        {
          triggerTurn: true,
          deliverAs: "followUp",
        },
      );
    } catch {
      return false;
    }

    if (isTerminal) {
      this.handledTerminalKeys.add(terminalKey);
      this.handledTerminalRunIds.add(event.runId);
    } else {
      this.handledPauseKeys.add(pauseKey);
    }

    if (this.enableOsNotify) {
      const notifyPayload = buildWakeupOsNotification(event);
      const notifyOpts: LocalOsNotificationOptions = {
        ...this.osNotifyOptions,
        hasUI: true,
      };
      try {
        if (this.osNotifyFn) {
          this.osNotifyFn(notifyPayload, notifyOpts);
        } else {
          sendLocalOsNotification(notifyPayload, notifyOpts);
        }
      } catch {
        // OS notifications are strictly best-effort and must never fail wakeup delivery.
      }
    }

    return true;
  }
}
