import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  type OverlayHandle,
  ScrollView,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type {
  ActiveAttemptInfo,
  ControllerSnapshot,
} from "../controller.ts";
import type { SubagentUpdate } from "../runner/types.ts";
import type { CheckpointRecord, StoredAttemptRecord } from "../store.ts";
import type {
  AttemptStatus,
  MetricDirection,
  PairedComparisonResult,
  RunStatus,
} from "../types.ts";

// ---------------------------------------------------------------------------
// Constants & Shared Types
// ---------------------------------------------------------------------------

export const SHERPA_WIDGET_KEY = "pi-sherpa";
export const SHERPA_SHORTCUT_KEY = "alt+s";
export const MAX_COLLAPSED_LINES = 4;

const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const FLAT_SPARK_BLOCK = "▄";
const DEFAULT_WIDTH = 100;
const MAX_EXPANDED_ROWS = 10;
const MAX_STREAM_ENTRIES_PER_ATTEMPT = 200;
const MIN_OVERLAY_BODY_ROWS = 6;
const DEFAULT_TERM_ROWS = 30;
const OVERLAY_CHROME_ROWS = 6;

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "stopped",
  "failed",
]);

const TIGHT_UNITS: ReadonlySet<string> = new Set([
  "ms",
  "s",
  "us",
  "µs",
  "ns",
  "b",
  "kb",
  "mb",
  "gb",
  "tb",
  "kib",
  "mib",
  "gib",
  "%",
]);

export type WidgetThemeTone =
  | "accent"
  | "borderMuted"
  | "success"
  | "warning"
  | "error"
  | "muted"
  | "dim"
  | "text";

export interface MinimalWidgetThemeLike {
  readonly fg?: (token: WidgetThemeTone, text: string) => string;
  readonly bold?: (text: string) => string;
}

export interface TuiWithFocusIntrospection extends TUI {
  getFocusedComponent?: () => Component | null;
}

export interface EditorLikeComponent extends Component {
  getText: () => string;
  setText: (text: string) => void;
  isShowingAutocomplete?: () => boolean;
}

export interface SherpaTerminalInputGuardInput {
  readonly data: string;
  readonly widgetMounted: boolean;
  readonly hasSelectableRows: boolean;
  readonly hasOverlay: boolean;
  readonly widgetFocused: boolean;
  readonly editorText: string;
  readonly focusedComponent: Component | null | undefined;
}

export interface SherpaWidgetRenderOptions {
  readonly width?: number;
  readonly theme?: MinimalWidgetThemeLike;
  readonly attempts?: readonly StoredAttemptRecord[];
  readonly checkpoints?: readonly CheckpointRecord[];
}

export interface SherpaStreamEntry {
  readonly ts: string;
  readonly kind: "action" | "output" | "stage" | "steer" | "error" | "status";
  readonly text: string;
  readonly attemptId?: number;
}

export type SherpaInspectItemKind = "live" | "checkpoint" | "attempt" | "overview";

export interface SherpaInspectItem {
  readonly id: string;
  readonly kind: SherpaInspectItemKind;
  readonly label: string;
  readonly glyph: string;
  readonly tone: WidgetThemeTone;
  readonly secondary?: string;
  readonly badge?: string;
  readonly attemptId?: number;
  readonly checkpoint?: CheckpointRecord;
  readonly attempt?: StoredAttemptRecord;
}

export interface SherpaSteerResult {
  readonly ok: boolean;
  readonly detail?: string;
}

export type SherpaSteerCallback = (
  message: string,
) =>
  | void
  | boolean
  | SherpaSteerResult
  | Promise<void | boolean | SherpaSteerResult>;

export interface SherpaWidgetState {
  readonly snapshot: ControllerSnapshot | null;
  readonly attempts?: readonly StoredAttemptRecord[];
  readonly checkpoints?: readonly CheckpointRecord[];
  readonly streamByAttempt?: ReadonlyMap<number, readonly SherpaStreamEntry[]>;
  readonly globalStream?: readonly SherpaStreamEntry[];
}

export interface SherpaWidgetOptions {
  readonly tui?: TUI;
  readonly theme?: MinimalWidgetThemeLike;
  readonly onBeforeFocus?: () => void;
  readonly onSelectItem?: (item: SherpaInspectItem) => void;
  readonly onReturnToEditor?: (forwardInput?: string) => void;
}

export interface SherpaDetailOverlayOptions {
  readonly initialItemId: string;
  readonly getItems: () => readonly SherpaInspectItem[];
  readonly getSnapshot: () => ControllerSnapshot | null;
  readonly getAttempts: () => readonly StoredAttemptRecord[];
  readonly getCheckpoints: () => readonly CheckpointRecord[];
  readonly getStreamEntries: (attemptId?: number) => readonly SherpaStreamEntry[];
  readonly tui?: TUI;
  readonly theme?: MinimalWidgetThemeLike;
  readonly onSteer?: SherpaSteerCallback;
  readonly onRecordSteer?: (message: string, detail?: string) => void;
  readonly onClose: () => void;
}

export interface SherpaWidgetControllerOptions {
  readonly widgetKey?: string;
  readonly onSteer?: SherpaSteerCallback;
  readonly getNowMs?: () => number;
}

interface StyledSegment {
  readonly text: string;
  readonly tone?: WidgetThemeTone;
  readonly bold?: boolean;
  readonly separator?: boolean;
}

type RenderedRowTarget =
  | { readonly kind: "header" }
  | { readonly kind: "item"; readonly item: SherpaInspectItem; readonly index: number }
  | null;

// ---------------------------------------------------------------------------
// Terminal Escape Sanitization & Width Helpers
// ---------------------------------------------------------------------------

const C1_ESCAPE_REGEX = /[\x90\x98\x9b\x9d-\x9f]/;
const NON_SGR_CURSOR_CSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-FIL-ln-~]/g;
const EXTRA_TERMINAL_ESCAPE_REGEX =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|[\x90\x98\x9d-\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;

export function stripTerminalEscapes(raw: string): string {
  if (!raw.includes("\x1b") && !C1_ESCAPE_REGEX.test(raw)) {
    return raw;
  }
  const pre = raw.includes("\x1b[")
    ? raw.replace(NON_SGR_CURSOR_CSI_REGEX, "")
    : raw;
  const stripped = stripTerminalSequences(pre);
  if (!stripped.includes("\x1b") && !C1_ESCAPE_REGEX.test(stripped)) {
    return stripped;
  }
  return stripped.replace(EXTRA_TERMINAL_ESCAPE_REGEX, "");
}

export function measureVisibleWidth(raw: string): number {
  if (raw.length === 0) return 0;
  return visibleWidth(stripTerminalEscapes(raw));
}

function styleFg(
  theme: MinimalWidgetThemeLike | undefined,
  token: WidgetThemeTone,
  text: string,
): string {
  if (!text) return "";
  if (typeof theme?.fg === "function") {
    try {
      return theme.fg(token, text);
    } catch {
      if (token === "borderMuted") {
        try {
          return theme.fg("dim", text);
        } catch {
          return text;
        }
      }
      return text;
    }
  }
  return text;
}

function styleBold(
  theme: MinimalWidgetThemeLike | undefined,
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

function renderSegment(
  seg: StyledSegment,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  let out = seg.text;
  if (seg.bold) {
    out = styleBold(theme, out);
  }
  if (seg.tone) {
    out = styleFg(theme, seg.tone, out);
  }
  return out;
}

function sanitizeInline(raw: string): string {
  return replaceControlCharacters(stripTerminalEscapes(raw))
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeMultiline(raw: string): string[] {
  const normalized = stripTerminalEscapes(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n");
  const lines = normalized.split("\n").map((line) => {
    const expanded = line.replace(/\t/g, "  ");
    const leading = /^ */.exec(expanded)?.[0].length ?? 0;
    const indent = " ".repeat(Math.min(8, leading));
    const body = replaceControlCharacters(expanded.slice(leading)).trimEnd();
    return body.trim() ? `${indent}${body}` : "";
  });

  let start = 0;
  while (start < lines.length && lines[start] === "") start++;
  let end = lines.length;
  while (end > start && lines[end - 1] === "") end--;
  const sliced = lines.slice(start, end);
  return sliced.length > 0 ? sliced : [""];
}

function clipText(raw: string, maxCols: number): string {
  const clean = sanitizeInline(raw);
  const limit = Math.max(0, Math.floor(maxCols));
  if (limit === 0) return "";
  if (visibleWidth(clean) <= limit) return clean;
  if (limit === 1) return "…";
  const budget = limit - 1;
  const slice = sliceByColumn(clean, 0, budget, true);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > 0) {
    const wordPrefix = slice.slice(0, lastSpace).trimEnd();
    if (visibleWidth(wordPrefix) > Math.floor(budget * 0.65)) {
      return `${wordPrefix}…`;
    }
  }
  return `${slice.trimEnd()}…`;
}

function isSeparatorOrBlank(seg: StyledSegment): boolean {
  return Boolean(seg.separator) || seg.text.trim().length === 0;
}

function renderSegmentsClamped(
  segments: readonly StyledSegment[],
  maxWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const limit = Math.floor(maxWidth);
  if (!Number.isFinite(limit) || limit <= 0) return "";

  const accepted: Array<{ seg: StyledSegment; text: string; width: number }> = [];
  let used = 0;
  let clipped = false;

  const dropTrailingSeparators = () => {
    while (
      accepted.length > 0 &&
      (accepted[accepted.length - 1]!.seg.separator ||
        accepted[accepted.length - 1]!.text.trim().length === 0)
    ) {
      const removed = accepted.pop()!;
      used -= removed.width;
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg.text) continue;
    const segWidth = visibleWidth(seg.text);
    const remaining = limit - used;

    if (segWidth <= remaining) {
      accepted.push({ seg, text: seg.text, width: segWidth });
      used += segWidth;
      continue;
    }

    clipped = true;
    if (isSeparatorOrBlank(seg) || remaining <= 0) {
      dropTrailingSeparators();
      break;
    }

    const precededBySeparator =
      accepted.length > 0 && isSeparatorOrBlank(accepted[accepted.length - 1]!.seg);

    if (remaining === 1) {
      if (precededBySeparator) {
        dropTrailingSeparators();
      } else {
        accepted.push({ seg, text: "…", width: 1 });
        used += 1;
      }
      break;
    }

    const prefix = sliceByColumn(seg.text, 0, remaining - 1, true).trimEnd();
    if (prefix.length === 0) {
      if (precededBySeparator) {
        dropTrailingSeparators();
      } else {
        accepted.push({ seg, text: "…", width: 1 });
        used += 1;
      }
      break;
    }

    const clippedText = `${prefix}…`;
    const clippedWidth = visibleWidth(clippedText);
    accepted.push({ seg, text: clippedText, width: clippedWidth });
    used += clippedWidth;
    break;
  }

  if (clipped) {
    dropTrailingSeparators();
    if (accepted.length > 0) {
      const last = accepted[accepted.length - 1]!;
      const trimmed = last.text.trimEnd();
      if (trimmed.length === 0) {
        accepted.pop();
        dropTrailingSeparators();
      } else if (trimmed !== last.text) {
        last.text = trimmed;
        last.width = visibleWidth(trimmed);
      }
    }
    if (accepted.length === 0) {
      const firstContent = segments.find((s) => s.text && !isSeparatorOrBlank(s));
      return renderSegment(
        { ...(firstContent ?? { text: "…" }), text: "…" },
        theme,
      );
    }
  }

  return accepted
    .map((entry) => renderSegment({ ...entry.seg, text: entry.text }, theme))
    .join("");
}

function padOrClampToWidth(line: string, targetWidth: number): string {
  const limit = Math.max(0, Math.floor(targetWidth));
  if (limit === 0) return "";
  const vw = visibleWidth(line);
  if (vw === limit) return line;
  if (vw < limit) return `${line}${" ".repeat(limit - vw)}`;
  if (limit === 1) return "…";
  return `${sliceByColumn(line, 0, limit - 1, true)}…`;
}

// ---------------------------------------------------------------------------
// Sparkline Renderer (RFC-001 §3.3)
// ---------------------------------------------------------------------------

/**
 * Pure Unicode sparkline (`▁▂▃▄▅▆▇█`) encoding improvement trajectory across both
 * `"lower"` (lower is better -> taller bar) and `"higher"` (higher is better -> taller bar).
 * Handles empty, single-point, flat, non-finite, and arbitrarily long series.
 */
export function renderSparkline(
  values: readonly number[],
  direction: MetricDirection,
  maxWidth?: number,
): string {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) {
    return "";
  }

  let sampled: readonly number[] = clean;
  if (maxWidth !== undefined) {
    const limit = Math.floor(maxWidth);
    if (!Number.isFinite(limit) || limit <= 0) {
      return "";
    }
    if (clean.length > limit) {
      if (limit === 1) {
        sampled = [clean[clean.length - 1]!];
      } else {
        const downsampled: number[] = [];
        const lastIdx = clean.length - 1;
        for (let i = 0; i < limit; i++) {
          const idx = Math.round((i * lastIdx) / (limit - 1));
          downsampled.push(clean[idx]!);
        }
        sampled = downsampled;
      }
    }
  }

  if (sampled.length === 1) {
    return FLAT_SPARK_BLOCK;
  }

  let min = sampled[0]!;
  let max = sampled[0]!;
  for (let i = 1; i < sampled.length; i++) {
    const v = sampled[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }

  const span = max - min;
  const flatTol = Number.EPSILON * Math.max(1, Math.abs(min), Math.abs(max));
  if (span <= flatTol) {
    return FLAT_SPARK_BLOCK.repeat(sampled.length);
  }

  const maxBlockIdx = SPARK_BLOCKS.length - 1;
  let out = "";
  for (let i = 0; i < sampled.length; i++) {
    const v = sampled[i]!;
    const rawT = direction === "lower" ? (max - v) / span : (v - min) / span;
    const t = Math.max(0, Math.min(1, rawT));
    const idx = Math.min(maxBlockIdx, Math.max(0, Math.round(t * maxBlockIdx)));
    out += SPARK_BLOCKS[idx]!;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Formatting Helpers (Plain-Engineering Labels & Stats)
// ---------------------------------------------------------------------------

function trimNumericZeros(formatted: string): string {
  if (!formatted.includes(".")) return formatted;
  return formatted.replace(/\.?0+$/, "");
}

export function formatMetricCompact(value: number, unit: string): string {
  const cleanUnit = sanitizeInline(unit);
  if (!Number.isFinite(value)) {
    return cleanUnit ? `${String(value)} ${cleanUnit}` : String(value);
  }
  const abs = Math.abs(value);
  let numStr: string;
  if (abs === 0) {
    numStr = "0";
  } else if (abs >= 1000) {
    numStr = trimNumericZeros(value.toFixed(1));
  } else if (abs >= 10) {
    numStr = trimNumericZeros(value.toFixed(1));
  } else if (abs >= 1) {
    numStr = trimNumericZeros(value.toFixed(2));
  } else {
    numStr = trimNumericZeros(value.toFixed(3));
  }
  if (!cleanUnit) return numStr;
  if (TIGHT_UNITS.has(cleanUnit.toLowerCase())) {
    return `${numStr}${cleanUnit}`;
  }
  return `${numStr} ${cleanUnit}`;
}

export function formatDeltaPercent(
  relativeGain: number,
  direction: MetricDirection,
): string {
  if (!Number.isFinite(relativeGain) || Math.abs(relativeGain) < 1e-9) {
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

function formatSignedPercent(pct: number): string {
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.05) {
    return "0.0%";
  }
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatConfidenceInterval(
  comparison: PairedComparisonResult,
  direction: MetricDirection,
): string {
  const a =
    direction === "lower"
      ? -comparison.ci95High * 100
      : comparison.ci95Low * 100;
  const b =
    direction === "lower"
      ? -comparison.ci95Low * 100
      : comparison.ci95High * 100;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `95% CI [${formatSignedPercent(lo)}, ${formatSignedPercent(hi)}]`;
}

export function formatPValue(p: number): string {
  if (!Number.isFinite(p)) return "n/a";
  if (p < 0.001) return "<0.001";
  return p.toFixed(3);
}

function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) return "$0.00";
  return `$${amount.toFixed(2)}`;
}

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m${secs > 0 ? `${String(secs).padStart(2, "0")}s` : ""}`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h${String(remMins).padStart(2, "0")}m`;
}

function formatClock(iso: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  if (m) return m[1]!;
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(11, 19);
  }
  return "??:??:??";
}

function formatEvalStageLabel(stage: string | undefined): string | undefined {
  if (!stage) return undefined;
  switch (stage) {
    case "integrity":
      return "integrity check";
    case "smoke":
      return "smoke test";
    case "screen":
      return "fast screen";
    case "full_tests":
      return "full tests";
    case "ab_confirm":
      return "paired A/B";
    case "heldout":
      return "held-out seed";
    case "verifier":
      return "anti-cheat audit";
    default:
      return sanitizeInline(stage.replace(/_/g, " "));
  }
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function formatStateLabel(snapshot: ControllerSnapshot): string {
  if (snapshot.phase === "waiting_for_quiet_cpu") {
    return "waiting for quiet CPU";
  }
  if (snapshot.activeAttempt?.phase === "quiet_cpu") {
    return "waiting for quiet CPU";
  }
  if (
    snapshot.phase === "verifying" ||
    snapshot.phase === "final_verifying" ||
    snapshot.phase === "simplifying" ||
    snapshot.status === "verifying_final"
  ) {
    return "verifying";
  }
  if (snapshot.phase === "paused" || snapshot.status === "paused") {
    return "paused";
  }
  if (snapshot.phase === "completed" || snapshot.status === "completed") {
    return "completed";
  }
  if (snapshot.phase === "stopped" || snapshot.status === "stopped") {
    return "stopped";
  }
  if (snapshot.phase === "failed" || snapshot.status === "failed") {
    return "failed";
  }
  if (snapshot.status === "scouting") {
    return "scouting";
  }
  if (snapshot.status === "awaiting_approval") {
    return "awaiting approval";
  }
  return "trying";
}

export function formatAttemptStatusLabel(status: AttemptStatus): string {
  switch (status) {
    case "running":
      return "trying";
    case "evaluating":
      return "verifying";
    case "kept":
      return "kept";
    case "discarded":
      return "reverted";
    case "failed":
      return "failed";
    case "rejected_cheat":
      return "blocked";
    case "aborted":
      return "stopped";
  }
}

function attemptStatusGlyphAndTone(status: AttemptStatus): {
  readonly glyph: string;
  readonly tone: WidgetThemeTone;
} {
  switch (status) {
    case "running":
      return { glyph: "●", tone: "accent" };
    case "evaluating":
      return { glyph: "◆", tone: "accent" };
    case "kept":
      return { glyph: "✓", tone: "success" };
    case "discarded":
      return { glyph: "–", tone: "muted" };
    case "failed":
      return { glyph: "✗", tone: "error" };
    case "rejected_cheat":
      return { glyph: "⚠", tone: "warning" };
    case "aborted":
      return { glyph: "–", tone: "dim" };
  }
}

/**
 * Heuristic classifying whether a follow-up user chat prompt is still talking
 * about the recently finished Sherpa optimization run (e.g. landing, diffing,
 * comparing runner-ups, or undoing) versus moving on to unrelated chat.
 */
export function isSherpaRelatedPrompt(prompt: string): boolean {
  const clean = sanitizeInline(prompt).toLowerCase();
  if (!clean) return false;
  return /\b(sherpa|\/sherpa|land|keep bench|undo|winner|runner[- ]?up|checkpoint|attempt|compare|top runs|morning report|sparkline|resume|add \$?\d+|budget|held[- ]?out|benchmark|bench)\b/i.test(
    clean,
  );
}

// ---------------------------------------------------------------------------
// Coexistence & Terminal Input Guards (RFC-001 §3.3)
// ---------------------------------------------------------------------------

export function isMainEditorComponent(
  component: Component | null | undefined,
): component is EditorLikeComponent {
  if (!component || typeof component !== "object") return false;
  const candidate = component as Partial<EditorLikeComponent>;
  return (
    typeof candidate.getText === "function" &&
    typeof candidate.setText === "function"
  );
}

/**
 * Strict terminal-input guard for focusing the `"pi-sherpa"` below-editor widget.
 *
 * Coexistence invariants (RFC-001 §3.3):
 * - Accepts `↓` OR macOS `Option+S` (`ß`) ONLY when:
 *   1. The `"pi-sherpa"` widget is currently mounted and has selectable rows.
 *   2. No overlay/modal is open.
 *   3. The widget is not already focused.
 *   4. The main editor text is strictly empty (`""`).
 *   5. The focused component is the main editor (and not showing autocomplete).
 * - Explicitly NEVER matches `alt+down` (collides with Pi's `app.models.reorderDown`).
 * - Never consumes `ß` when unmounted or while typing text in the editor.
 */
export function shouldEnterSherpaWidgetOnTerminalInput(
  input: SherpaTerminalInputGuardInput,
): boolean {
  if (!input.data || isKeyRelease(input.data)) return false;
  // Explicitly forbid Alt+Down (collides with Pi's app.models.reorderDown).
  if (matchesKey(input.data, "alt+down") || input.data === "\x1b\x1b[B") {
    return false;
  }
  const isTriggerKey = matchesKey(input.data, "down") || input.data === "ß";
  if (!isTriggerKey) return false;
  if (!input.widgetMounted || !input.hasSelectableRows) return false;
  if (input.hasOverlay) return false;
  if (input.widgetFocused) return false;
  if (input.editorText.length > 0) return false;
  if (!isMainEditorComponent(input.focusedComponent)) return false;
  if (input.focusedComponent.isShowingAutocomplete?.()) return false;
  return true;
}

function isPlainPrintableInput(data: string): boolean {
  if (!data) return false;
  // Treat Option+S (`ß`) separately as widget toggle rather than forwarding it.
  if (data === "ß") return false;
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined && decoded.length > 0 && decoded !== "ß") {
    return true;
  }
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    return code >= 0x20 && code <= 0x7e;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Snapshot Helpers: Winner, Sparkline Series, Attention Banner
// ---------------------------------------------------------------------------

function resolveCheckpoints(
  snapshot: ControllerSnapshot,
  extraCheckpoints?: readonly CheckpointRecord[],
): readonly CheckpointRecord[] {
  const byKey = new Map<string, CheckpointRecord>();
  const set = (cp: CheckpointRecord) => {
    const key = `${cp.attemptId}:${cp.commitSha}`;
    byKey.set(key, cp);
  };
  if (extraCheckpoints) {
    for (const cp of extraCheckpoints) set(cp);
  }
  for (const cp of snapshot.topCheckpoints) set(cp);
  if (snapshot.latestWinner) set(snapshot.latestWinner);
  return [...byKey.values()];
}

function resolveAttempts(
  snapshot: ControllerSnapshot,
  extraAttempts?: readonly StoredAttemptRecord[],
): readonly StoredAttemptRecord[] {
  const byId = new Map<number, StoredAttemptRecord>();
  if (extraAttempts) {
    for (const att of extraAttempts) byId.set(att.id, att);
  }
  for (const att of snapshot.recentAttempts) {
    byId.set(att.id, att);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function resolveSparklineSeries(
  snapshot: ControllerSnapshot,
  checkpoints: readonly CheckpointRecord[],
): readonly number[] {
  const nonBaseSorted = checkpoints
    .filter((cp) => cp.attemptId > 0 && !cp.gitRef.endsWith("/base"))
    .sort((a, b) => a.attemptId - b.attemptId);

  const fromCheckpoints: number[] = [];
  if (Number.isFinite(snapshot.baselineMetric)) {
    fromCheckpoints.push(snapshot.baselineMetric);
  }
  for (const cp of nonBaseSorted) {
    if (Number.isFinite(cp.metricValue)) {
      fromCheckpoints.push(cp.metricValue);
    }
  }

  const fromSnapshot = snapshot.sparklineMetrics.filter((v) =>
    Number.isFinite(v),
  );
  if (fromCheckpoints.length > fromSnapshot.length) {
    return fromCheckpoints;
  }
  if (fromSnapshot.length > 0) {
    return fromSnapshot;
  }
  return Number.isFinite(snapshot.baselineMetric)
    ? [snapshot.baselineMetric]
    : [];
}

function resolveWinnerCheckpoint(
  snapshot: ControllerSnapshot,
  checkpoints: readonly CheckpointRecord[],
): CheckpointRecord | undefined {
  if (snapshot.latestWinner && snapshot.latestWinner.attemptId > 0) {
    return snapshot.latestWinner;
  }
  if (snapshot.incumbentSha === snapshot.baseSha) {
    return undefined;
  }
  const nonBase = checkpoints.filter(
    (cp) => cp.attemptId > 0 && !cp.gitRef.endsWith("/base"),
  );
  return (
    nonBase.find((cp) => cp.commitSha === snapshot.incumbentSha) ??
    nonBase.find((cp) => cp.isIncumbent) ??
    nonBase[0]
  );
}

function resolveWinnerComparison(
  snapshot: ControllerSnapshot,
  winner: CheckpointRecord,
  attempts: readonly StoredAttemptRecord[],
): PairedComparisonResult | undefined {
  if (
    snapshot.finalization?.finalComparison &&
    snapshot.finalization.finalWinnerSha === winner.commitSha
  ) {
    return snapshot.finalization.finalComparison;
  }
  const matched = attempts.find((a) => a.id === winner.attemptId);
  return matched?.comparison;
}

interface AttentionBanner {
  readonly glyph: string;
  readonly tone: WidgetThemeTone;
  readonly text: string;
}

function resolveAttentionBanner(
  snapshot: ControllerSnapshot,
  attempts: readonly StoredAttemptRecord[],
): AttentionBanner | undefined {
  if (snapshot.status === "failed" || snapshot.phase === "failed") {
    const detail = sanitizeInline(
      snapshot.finishReason ?? snapshot.lastMessage ?? "run failed",
    );
    return {
      glyph: "✗",
      tone: "error",
      text: `error: ${detail}`,
    };
  }

  if (snapshot.status === "paused" || snapshot.phase === "paused") {
    const rawReason = snapshot.pauseReason?.trim() ?? "";
    if (rawReason === "budget_exhausted" || /budget/i.test(rawReason)) {
      return {
        glyph: "⚠",
        tone: "warning",
        text: `budget cap reached (${formatUsdCompact(snapshot.usage.spentUsd)}/${formatUsdCompact(snapshot.budget.maxBudgetUsd)}) — raise budget in chat or /sherpa stop`,
      };
    }
    const label = sanitizeInline(rawReason || snapshot.lastMessage || "paused");
    return {
      glyph: "⚠",
      tone: "warning",
      text: `paused: ${label} — resume in chat or /sherpa stop`,
    };
  }

  if (snapshot.finalization?.verifierAudit?.verdict === "reject_cheat") {
    return {
      glyph: "⚠",
      tone: "warning",
      text: `anti-cheat blocked final winner: ${sanitizeInline(snapshot.finalization.verifierAudit.reason)}`,
    };
  }

  if (snapshot.finalization?.verifierAudit?.verdict === "flag_warning") {
    return {
      glyph: "⚠",
      tone: "warning",
      text: `verifier warning: ${sanitizeInline(snapshot.finalization.verifierAudit.reason)}`,
    };
  }

  // Surface recent anti-cheat rejection when the latest attempt was blocked.
  const latestAttempt = attempts[attempts.length - 1];
  if (
    latestAttempt &&
    (latestAttempt.status === "rejected_cheat" ||
      latestAttempt.verifier?.verdict === "reject_cheat")
  ) {
    const reason = sanitizeInline(
      latestAttempt.verifier?.reason ?? latestAttempt.summary ?? "cheat detected",
    );
    return {
      glyph: "⚠",
      tone: "warning",
      text: `anti-cheat blocked run #${latestAttempt.id}: ${reason}`,
    };
  }

  if (snapshot.landing?.fallbackBranch) {
    return {
      glyph: "⚠",
      tone: "warning",
      text: `landed on review branch ${sanitizeInline(snapshot.landing.fallbackBranch)} (merge manually)`,
    };
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Collapsed Widget Renderer (Strictly <= 4 lines, RFC-001 §3.3)
// ---------------------------------------------------------------------------

function resolveHeaderTone(snapshot: ControllerSnapshot): WidgetThemeTone {
  switch (snapshot.status) {
    case "failed":
      return "error";
    case "paused":
      return "warning";
    case "completed":
      return snapshot.landing?.fallbackBranch ? "warning" : "success";
    case "stopped":
      return "dim";
    default:
      return snapshot.phase === "waiting_for_quiet_cpu" ? "warning" : "accent";
  }
}

function buildLine1(
  snapshot: ControllerSnapshot,
  sparklineSeries: readonly number[],
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
  rightHintOverride?: string,
): string {
  const headerTone = resolveHeaderTone(snapshot);
  const deltaText = formatDeltaPercent(
    snapshot.relativeGainFromBaseline,
    snapshot.metricDirection,
  );
  const baseStr = formatMetricCompact(
    snapshot.baselineMetric,
    snapshot.metricUnit,
  );
  const bestStr = formatMetricCompact(
    snapshot.incumbentMetric,
    snapshot.metricUnit,
  );
  const runCountText = `run ${snapshot.usage.attemptsUsed}/${snapshot.budget.maxAttempts}`;
  const costText = `${formatUsdCompact(snapshot.usage.spentUsd)}/${formatUsdCompact(snapshot.budget.maxBudgetUsd)}`;
  const hintText = rightHintOverride ?? "Alt+S";

  const sparkMaxWidth = width >= 100 ? 10 : width >= 72 ? 6 : 4;
  const sparkText = renderSparkline(
    sparklineSeries,
    snapshot.metricDirection,
    sparkMaxWidth,
  );
  const gainTone: WidgetThemeTone =
    snapshot.relativeGainFromBaseline > 0
      ? "success"
      : snapshot.relativeGainFromBaseline < 0
        ? "error"
        : "muted";

  const goalRaw = sanitizeInline(snapshot.goal || snapshot.runId);

  // Build candidate Line 1 layouts from richest to compactest so every column
  // fits cleanly without clipping off essential telemetry on narrow terminals.
  const buildFullSegments = (goalBudget: number): StyledSegment[] => {
    const goalClipped = clipText(goalRaw, goalBudget);
    const segs: StyledSegment[] = [
      { text: "▲ ", tone: headerTone, bold: true },
      { text: `Sherpa (${goalClipped})`, bold: true },
      { text: " · ", tone: "dim", separator: true },
      { text: `best ${deltaText}`, tone: gainTone, bold: snapshot.relativeGainFromBaseline > 0 },
      { text: ` (${baseStr} → ${bestStr})`, tone: "muted" },
    ];
    if (sparkText) {
      segs.push({ text: " " });
      segs.push({ text: sparkText, tone: gainTone });
    }
    segs.push(
      { text: " · ", tone: "dim", separator: true },
      { text: runCountText, tone: "text" },
      { text: " · ", tone: "dim", separator: true },
      { text: costText, tone: "dim" },
      { text: " · ", tone: "dim", separator: true },
      { text: hintText, tone: "dim" },
    );
    return segs;
  };

  const segmentsWidth = (segs: readonly StyledSegment[]): number =>
    segs.reduce((acc, s) => acc + visibleWidth(s.text), 0);

  // Estimate fixed width of full layout minus the goal string.
  const fullProbe = buildFullSegments(1);
  const fixedFullCols = segmentsWidth(fullProbe) - 1;
  const availGoalFull = width - fixedFullCols;
  if (availGoalFull >= 6) {
    const goalBudget = Math.min(36, availGoalFull);
    return renderSegmentsClamped(buildFullSegments(goalBudget), width, theme);
  }

  // Medium layout: omit `(base → best)` parenthetical to preserve delta + sparkline + run + cost + Alt+S.
  const buildMediumSegments = (goalBudget: number): StyledSegment[] => {
    const goalClipped = clipText(goalRaw, goalBudget);
    const segs: StyledSegment[] = [
      { text: "▲ ", tone: headerTone, bold: true },
      { text: `Sherpa (${goalClipped})`, bold: true },
      { text: " · ", tone: "dim", separator: true },
      { text: `best ${deltaText}`, tone: gainTone },
    ];
    if (sparkText) {
      segs.push({ text: " " });
      segs.push({ text: sparkText, tone: gainTone });
    }
    segs.push(
      { text: " · ", tone: "dim", separator: true },
      { text: runCountText, tone: "text" },
      { text: " · ", tone: "dim", separator: true },
      { text: costText, tone: "dim" },
      { text: " · ", tone: "dim", separator: true },
      { text: hintText, tone: "dim" },
    );
    return segs;
  };

  const medProbe = buildMediumSegments(1);
  const availGoalMed = width - (segmentsWidth(medProbe) - 1);
  if (availGoalMed >= 5) {
    return renderSegmentsClamped(
      buildMediumSegments(Math.min(24, availGoalMed)),
      width,
      theme,
    );
  }

  // Compact narrow layout (< ~60 cols): keep brand, delta, sparkline, run count, Alt+S.
  const compactSegs: StyledSegment[] = [
    { text: "▲ ", tone: headerTone, bold: true },
    { text: `Sherpa (${clipText(goalRaw, Math.max(4, Math.floor(width * 0.22)))})`, bold: true },
    { text: " · ", tone: "dim", separator: true },
    { text: deltaText, tone: gainTone },
    ...(sparkText ? [{ text: " " }, { text: sparkText, tone: gainTone }] : []),
    { text: " · ", tone: "dim", separator: true },
    { text: `${snapshot.usage.attemptsUsed}/${snapshot.budget.maxAttempts}`, tone: "text" },
    { text: " · ", tone: "dim", separator: true },
    { text: hintText, tone: "dim" },
  ];
  return renderSegmentsClamped(compactSegs, width, theme);
}

function buildStateLine(
  snapshot: ControllerSnapshot,
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const stateLabel = formatStateLabel(snapshot);
  const active = snapshot.activeAttempt;

  let glyph = "●";
  let tone: WidgetThemeTone = "accent";
  switch (stateLabel) {
    case "verifying":
      glyph = "◆";
      tone = "accent";
      break;
    case "waiting for quiet CPU":
      glyph = "⧗";
      tone = "warning";
      break;
    case "paused":
      glyph = "⏸";
      tone = "warning";
      break;
    case "completed":
      glyph = "✓";
      tone = "success";
      break;
    case "stopped":
      glyph = "–";
      tone = "dim";
      break;
    case "failed":
      glyph = "✗";
      tone = "error";
      break;
    default:
      glyph = "●";
      tone = "accent";
      break;
  }

  const segs: StyledSegment[] = [
    { text: "  " },
    { text: glyph, tone },
    { text: " " },
    { text: stateLabel, tone, bold: true },
  ];

  const detailParts: string[] = [];

  if (
    active &&
    (stateLabel === "trying" ||
      stateLabel === "verifying" ||
      stateLabel === "waiting for quiet CPU")
  ) {
    segs.push({ text: "  ", separator: true });
    segs.push({ text: `run #${active.attemptId}`, tone: "text" });
    segs.push({ text: ` [${active.tier}]`, tone: "accent" });

    if (stateLabel === "verifying") {
      const stageLabel = formatEvalStageLabel(active.stage);
      if (stageLabel) detailParts.push(stageLabel);
    }
    if (active.hypothesisSummary) {
      detailParts.push(sanitizeInline(active.hypothesisSummary));
    } else if (active.lastSubagentUpdate?.currentAction) {
      detailParts.push(sanitizeInline(active.lastSubagentUpdate.currentAction));
    } else if (active.lastSubagentUpdate?.currentTool) {
      detailParts.push(`tool: ${sanitizeInline(active.lastSubagentUpdate.currentTool)}`);
    } else if (snapshot.lastMessage) {
      detailParts.push(sanitizeInline(snapshot.lastMessage));
    }
  } else if (snapshot.phase === "simplifying") {
    detailParts.push("simplify & prove final winner");
  } else if (snapshot.phase === "final_verifying" || snapshot.status === "verifying_final") {
    detailParts.push("clean build, full tests & held-out verification");
  } else if (snapshot.phase === "advising") {
    detailParts.push("advisor diagnosing plateau");
  } else if (stateLabel === "completed") {
    if (snapshot.landing?.undoneAt) {
      detailParts.push("landing undone");
    } else if (snapshot.landing?.fallbackBranch) {
      detailParts.push(`review branch ${sanitizeInline(snapshot.landing.fallbackBranch)}`);
    } else if (snapshot.landing?.landedSha) {
      const strat = snapshot.landing.strategyUsed ?? "landed";
      detailParts.push(
        snapshot.landing.keptBenchPath
          ? `landed (${strat}) + bench kept`
          : `landed (${strat})`,
      );
    } else if (snapshot.incumbentSha !== snapshot.baseSha) {
      detailParts.push('ready — say "land" or "compare" in chat');
    } else {
      detailParts.push(
        sanitizeInline(snapshot.finishReason ?? "finished with no measurable gain"),
      );
    }
  } else if (stateLabel === "paused") {
    const reason =
      snapshot.pauseReason === "budget_exhausted"
        ? "budget limit reached"
        : sanitizeInline(snapshot.pauseReason ?? snapshot.lastMessage ?? "paused by user");
    detailParts.push(reason);
  } else if (stateLabel === "stopped") {
    detailParts.push(
      sanitizeInline(snapshot.lastMessage ?? "stopped by user; best checkpoint preserved"),
    );
  } else if (stateLabel === "failed") {
    detailParts.push(
      sanitizeInline(snapshot.finishReason ?? snapshot.lastMessage ?? "optimization failed"),
    );
  } else if (snapshot.lastMessage) {
    detailParts.push(sanitizeInline(snapshot.lastMessage));
  }

  if (snapshot.pendingSteeringCount > 0 && !isTerminalRunStatus(snapshot.status)) {
    detailParts.push(
      `${snapshot.pendingSteeringCount} steer note${snapshot.pendingSteeringCount === 1 ? "" : "s"} queued`,
    );
  }

  if (detailParts.length > 0) {
    segs.push({ text: "  ", separator: true });
    segs.push({ text: detailParts.join(" · "), tone: "muted" });
  }

  return renderSegmentsClamped(segs, width, theme);
}

function buildWinnerLine(
  snapshot: ControllerSnapshot,
  winner: CheckpointRecord,
  comparison: PairedComparisonResult | undefined,
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const metricStr = formatMetricCompact(winner.metricValue, snapshot.metricUnit);
  const deltaStr = formatDeltaPercent(
    winner.relativeGain,
    snapshot.metricDirection,
  );
  let statsParen: string;
  if (comparison) {
    const ciStr = formatConfidenceInterval(comparison, snapshot.metricDirection);
    const pStr = formatPValue(comparison.signFlipPValue);
    statsParen = `(${deltaStr}, ${ciStr}, p=${pStr})`;
  } else {
    statsParen = `(${deltaStr})`;
  }

  const segs: StyledSegment[] = [
    { text: "  " },
    { text: "✓", tone: "success" },
    { text: " " },
    { text: "winner", tone: "success", bold: true },
    { text: "  ", separator: true },
    { text: `run #${winner.attemptId}`, tone: "text" },
    { text: "  ", separator: true },
    { text: metricStr, tone: "text", bold: true },
    { text: " " },
    { text: statsParen, tone: "muted" },
  ];

  return renderSegmentsClamped(segs, width, theme);
}

function buildAttentionLine(
  banner: AttentionBanner,
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const segs: StyledSegment[] = [
    { text: "  " },
    { text: banner.glyph, tone: banner.tone, bold: true },
    { text: " " },
    { text: banner.text, tone: banner.tone },
  ];
  return renderSegmentsClamped(segs, width, theme);
}

/**
 * Pure collapsed below-editor widget renderer (RFC-001 §3.3).
 *
 * Guarantees:
 * - Strictly `<= 4` lines (`0` when `snapshot` is `null`).
 * - Every line fits within `<= width` visible terminal columns.
 */
export function renderSherpaWidgetCollapsed(
  snapshot: ControllerSnapshot | null,
  options?: SherpaWidgetRenderOptions,
): string[] {
  if (!snapshot) return [];
  const rawWidth = options?.width ?? DEFAULT_WIDTH;
  if (!Number.isFinite(rawWidth)) return [];
  const width = Math.floor(rawWidth);
  if (width <= 0) return [];

  const theme = options?.theme;
  const checkpoints = resolveCheckpoints(snapshot, options?.checkpoints);
  const attempts = resolveAttempts(snapshot, options?.attempts);
  const sparklineSeries = resolveSparklineSeries(snapshot, checkpoints);
  const winner = resolveWinnerCheckpoint(snapshot, checkpoints);
  const attention = resolveAttentionBanner(snapshot, attempts);

  const lines: string[] = [
    buildLine1(snapshot, sparklineSeries, width, theme),
    buildStateLine(snapshot, width, theme),
  ];

  if (winner) {
    const comparison = resolveWinnerComparison(snapshot, winner, attempts);
    lines.push(buildWinnerLine(snapshot, winner, comparison, width, theme));
  }

  if (attention && lines.length < MAX_COLLAPSED_LINES) {
    lines.push(buildAttentionLine(attention, width, theme));
  }

  return lines.slice(0, MAX_COLLAPSED_LINES);
}

// ---------------------------------------------------------------------------
// Interactive Tree Item Builder
// ---------------------------------------------------------------------------

export function buildSherpaInspectItems(
  snapshot: ControllerSnapshot | null,
  attempts: readonly StoredAttemptRecord[],
  checkpoints: readonly CheckpointRecord[],
): SherpaInspectItem[] {
  if (!snapshot) return [];
  const items: SherpaInspectItem[] = [];
  const allAttempts = resolveAttempts(snapshot, attempts);
  const allCheckpoints = resolveCheckpoints(snapshot, checkpoints);
  const winner = resolveWinnerCheckpoint(snapshot, allCheckpoints);

  // 1. Active climber / evaluation live stream row.
  if (snapshot.activeAttempt) {
    const act: ActiveAttemptInfo = snapshot.activeAttempt;
    const stateLabel = formatStateLabel(snapshot);
    const glyph =
      stateLabel === "waiting for quiet CPU"
        ? "⧗"
        : stateLabel === "verifying"
          ? "◆"
          : "●";
    const tone: WidgetThemeTone =
      stateLabel === "waiting for quiet CPU" ? "warning" : "accent";
    const secondary = sanitizeInline(
      act.lastSubagentUpdate?.currentAction ??
        act.hypothesisSummary ??
        formatEvalStageLabel(act.stage) ??
        snapshot.lastMessage ??
        "working…",
    );
    const linkedAttempt = allAttempts.find((a) => a.id === act.attemptId);
    items.push({
      id: `live:${act.attemptId}`,
      kind: "live",
      label: `live  run #${act.attemptId} [${act.tier}] · ${stateLabel}`,
      glyph,
      tone,
      secondary,
      attemptId: act.attemptId,
      ...(linkedAttempt ? { attempt: linkedAttempt } : {}),
    });
  }

  // 2. Checkpoints (winner + runner-ups).
  const nonBaseCheckpoints = allCheckpoints
    .filter((cp) => cp.attemptId > 0 && !cp.gitRef.endsWith("/base"))
    .sort((a, b) => {
      const aIsWinner = winner && a.commitSha === winner.commitSha ? 1 : 0;
      const bIsWinner = winner && b.commitSha === winner.commitSha ? 1 : 0;
      if (aIsWinner !== bIsWinner) return bIsWinner - aIsWinner;
      return b.relativeGain - a.relativeGain;
    });

  for (const cp of nonBaseCheckpoints) {
    const isWinner = Boolean(winner && cp.commitSha === winner.commitSha);
    const metricStr = formatMetricCompact(cp.metricValue, snapshot.metricUnit);
    const deltaStr = formatDeltaPercent(cp.relativeGain, snapshot.metricDirection);
    const linkedAttempt = allAttempts.find((a) => a.id === cp.attemptId);
    const secondary = sanitizeInline(
      cp.diffSummary ??
        linkedAttempt?.hypothesis?.singleMechanism ??
        cp.commitSha.slice(0, 8),
    );
    items.push({
      id: `checkpoint:${cp.attemptId}`,
      kind: "checkpoint",
      label: `${isWinner ? "winner" : "runner-up"}  run #${cp.attemptId}  ${metricStr} (${deltaStr})`,
      glyph: isWinner ? "✓" : "◆",
      tone: isWinner ? "success" : "accent",
      secondary,
      attemptId: cp.attemptId,
      checkpoint: cp,
      ...(linkedAttempt ? { attempt: linkedAttempt } : {}),
    });
  }

  // 3. Recent attempt ledger (newest first, excluding active attempt already shown as live row).
  const activeAttemptId = snapshot.activeAttempt?.attemptId;
  const recentDescending = [...allAttempts]
    .filter((a) => a.id !== activeAttemptId)
    .reverse()
    .slice(0, 15);

  for (const att of recentDescending) {
    const { glyph, tone } = attemptStatusGlyphAndTone(att.status);
    const statusLabel = formatAttemptStatusLabel(att.status);
    const deltaPart = att.comparison
      ? ` (${formatDeltaPercent(att.comparison.relativeDelta, snapshot.metricDirection)})`
      : "";
    const secondary = sanitizeInline(
      att.hypothesis?.singleMechanism ?? att.summary ?? "",
    );
    items.push({
      id: `attempt:${att.id}`,
      kind: "attempt",
      label: `run #${att.id} [${att.tier}]  ${statusLabel}${deltaPart}`,
      glyph,
      tone,
      secondary,
      badge: att.costUsd > 0 ? formatUsdCompact(att.costUsd) : undefined,
      attemptId: att.id,
      attempt: att,
    });
  }

  // 4. Fallback overview item so fresh/empty runs remain inspectable & steerable.
  if (items.length === 0) {
    const stateLabel = formatStateLabel(snapshot);
    items.push({
      id: "overview",
      kind: "overview",
      label: `run overview · ${stateLabel}`,
      glyph: "▲",
      tone: resolveHeaderTone(snapshot),
      secondary: sanitizeInline(
        snapshot.lastMessage ??
          `baseline ${formatMetricCompact(snapshot.baselineMetric, snapshot.metricUnit)}`,
      ),
    });
  }

  return items;
}

// ---------------------------------------------------------------------------
// Stateful Below-Editor Widget Component (SherpaWidget)
// ---------------------------------------------------------------------------

export class SherpaWidget implements Component, Focusable {
  focused = false;

  private tui?: TUI;
  private theme?: MinimalWidgetThemeLike;
  private readonly onBeforeFocus?: () => void;
  private readonly onSelectItem?: (item: SherpaInspectItem) => void;
  private readonly onReturnToEditor?: (forwardInput?: string) => void;

  private snapshot: ControllerSnapshot | null = null;
  private attempts: readonly StoredAttemptRecord[] = [];
  private checkpoints: readonly CheckpointRecord[] = [];
  private cachedItems: SherpaInspectItem[] = [];
  private renderedTargets: RenderedRowTarget[] = [];
  private selectedIndex = 0;
  private scrollOffset = 0;

  constructor(opts?: SherpaWidgetOptions) {
    this.tui = opts?.tui;
    this.theme = opts?.theme;
    this.onBeforeFocus = opts?.onBeforeFocus;
    this.onSelectItem = opts?.onSelectItem;
    this.onReturnToEditor = opts?.onReturnToEditor;
  }

  bindHost(tui: TUI | undefined, theme: MinimalWidgetThemeLike | undefined): void {
    this.tui = tui;
    this.theme = theme;
  }

  update(state: SherpaWidgetState): void {
    this.snapshot = state.snapshot;
    this.attempts = state.attempts ?? state.snapshot?.recentAttempts ?? [];
    this.checkpoints = state.checkpoints ?? state.snapshot?.topCheckpoints ?? [];
    this.cachedItems = buildSherpaInspectItems(
      this.snapshot,
      this.attempts,
      this.checkpoints,
    );
    this.clampSelection();
    this.tui?.requestRender();
  }

  isEmpty(): boolean {
    return this.snapshot === null;
  }

  hasSelectableRows(): boolean {
    return this.cachedItems.length > 0;
  }

  getItems(): readonly SherpaInspectItem[] {
    return this.cachedItems;
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  getSelectedItem(): SherpaInspectItem | undefined {
    return this.cachedItems[this.selectedIndex];
  }

  enterFocus(index = 0): void {
    this.focused = true;
    this.cachedItems = buildSherpaInspectItems(
      this.snapshot,
      this.attempts,
      this.checkpoints,
    );
    this.selectedIndex = Math.max(
      0,
      Math.min(index, Math.max(0, this.cachedItems.length - 1)),
    );
    this.ensureSelectedVisible();
    this.tui?.requestRender();
  }

  invalidate(): void {
    // Re-computed dynamically per render.
  }

  dispose(): void {
    this.focused = false;
    this.renderedTargets = [];
  }

  private clampSelection(): void {
    if (this.cachedItems.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    if (this.selectedIndex >= this.cachedItems.length) {
      this.selectedIndex = this.cachedItems.length - 1;
    }
    if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
    this.ensureSelectedVisible();
  }

  private ensureSelectedVisible(): void {
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + MAX_EXPANDED_ROWS) {
      this.scrollOffset = Math.max(
        0,
        this.selectedIndex - MAX_EXPANDED_ROWS + 1,
      );
    }
  }

  handleInput(data: string): void {
    if (!data || isKeyRelease(data)) return;

    this.cachedItems = buildSherpaInspectItems(
      this.snapshot,
      this.attempts,
      this.checkpoints,
    );
    this.clampSelection();

    // Esc, Alt+S, or Option+S (`ß`) returns cleanly to the main editor without dropping characters.
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "alt+s") ||
      data === "ß"
    ) {
      this.focused = false;
      this.onReturnToEditor?.();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "down")) {
      if (this.cachedItems.length > 0) {
        this.selectedIndex = Math.min(
          this.cachedItems.length - 1,
          this.selectedIndex + 1,
        );
        this.ensureSelectedVisible();
        this.tui?.requestRender();
      }
      return;
    }

    if (matchesKey(data, "up")) {
      if (this.selectedIndex <= 0) {
        this.focused = false;
        this.onReturnToEditor?.();
        this.tui?.requestRender();
        return;
      }
      this.selectedIndex -= 1;
      this.ensureSelectedVisible();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "pageDown")) {
      if (this.cachedItems.length > 0) {
        this.selectedIndex = Math.min(
          this.cachedItems.length - 1,
          this.selectedIndex + Math.max(1, MAX_EXPANDED_ROWS - 1),
        );
        this.ensureSelectedVisible();
        this.tui?.requestRender();
      }
      return;
    }

    if (matchesKey(data, "pageUp")) {
      this.selectedIndex = Math.max(
        0,
        this.selectedIndex - Math.max(1, MAX_EXPANDED_ROWS - 1),
      );
      this.ensureSelectedVisible();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "home")) {
      this.selectedIndex = 0;
      this.ensureSelectedVisible();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "end")) {
      this.selectedIndex = Math.max(0, this.cachedItems.length - 1);
      this.ensureSelectedVisible();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      const current = this.cachedItems[this.selectedIndex];
      if (current) {
        this.onSelectItem?.(current);
      }
      return;
    }

    // Never trap the user: ANY normal printable character immediately returns focus
    // to the main editor and forwards the keystroke without dropping it.
    if (isPlainPrintableInput(data)) {
      this.focused = false;
      this.onReturnToEditor?.(data);
      this.tui?.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") {
      return undefined;
    }
    const target = this.renderedTargets[event.y];
    if (!target) return undefined;

    if (event.type === "press") {
      return { handled: true, render: false };
    }
    if (event.type !== "click") {
      return undefined;
    }

    if (target.kind === "header") {
      if (this.focused) {
        this.focused = false;
        this.onReturnToEditor?.();
        return { handled: true, render: true };
      }
      if (this.hasSelectableRows()) {
        this.onBeforeFocus?.();
        this.enterFocus(0);
        return { handled: true, focus: true, render: true };
      }
      return { handled: true };
    }

    if (target.kind === "item") {
      this.selectedIndex = target.index;
      this.ensureSelectedVisible();
      this.onSelectItem?.(target.item);
      return { handled: true, render: true };
    }

    return undefined;
  }

  private renderExpandedRow(
    item: SherpaInspectItem,
    selected: boolean,
    width: number,
  ): string {
    const cursor = selected ? "▸ " : "  ";
    const segs: StyledSegment[] = [
      { text: cursor, tone: selected ? "accent" : "dim", bold: selected },
      { text: item.glyph, tone: item.tone },
      { text: " " },
      {
        text: item.label,
        tone: selected ? "accent" : "text",
        bold: selected,
      },
    ];
    if (item.secondary) {
      segs.push({ text: "  ", separator: true });
      segs.push({ text: item.secondary, tone: selected ? "text" : "muted" });
    }
    if (item.badge) {
      segs.push({ text: " · ", tone: "dim", separator: true });
      segs.push({ text: item.badge, tone: "dim" });
    }
    return renderSegmentsClamped(segs, width, this.theme);
  }

  render(rawWidth: number): string[] {
    this.renderedTargets = [];
    if (!this.snapshot) return [];
    if (!Number.isFinite(rawWidth)) return [];
    const width = Math.floor(rawWidth);
    if (width <= 0) return [];

    this.cachedItems = buildSherpaInspectItems(
      this.snapshot,
      this.attempts,
      this.checkpoints,
    );
    this.clampSelection();

    // Collapsed mode: strictly <= 4 lines (RFC-001 §3.3).
    if (!this.focused) {
      const collapsed = renderSherpaWidgetCollapsed(this.snapshot, {
        width,
        theme: this.theme,
        attempts: this.attempts,
        checkpoints: this.checkpoints,
      });
      for (let i = 0; i < collapsed.length; i++) {
        this.renderedTargets.push(i === 0 ? { kind: "header" } : null);
      }
      return collapsed;
    }

    // Expanded interactive tree view.
    const checkpoints = resolveCheckpoints(this.snapshot, this.checkpoints);
    const attempts = resolveAttempts(this.snapshot, this.attempts);
    const sparkSeries = resolveSparklineSeries(this.snapshot, checkpoints);
    const attention = resolveAttentionBanner(this.snapshot, attempts);

    const lines: string[] = [];
    const hint =
      width >= 88
        ? "↑/↓ select · Enter open · Esc editor"
        : width >= 62
          ? "↑/↓ · Enter · Esc"
          : "Esc";
    lines.push(buildLine1(this.snapshot, sparkSeries, width, this.theme, hint));
    this.renderedTargets.push({ kind: "header" });

    if (attention) {
      lines.push(buildAttentionLine(attention, width, this.theme));
      this.renderedTargets.push(null);
    }

    const start = this.scrollOffset;
    const end = Math.min(this.cachedItems.length, start + MAX_EXPANDED_ROWS);

    if (start > 0) {
      lines.push(
        renderSegmentsClamped(
          [{ text: `  ↑ ${start} more above`, tone: "dim" }],
          width,
          this.theme,
        ),
      );
      this.renderedTargets.push(null);
    }

    for (let i = start; i < end; i++) {
      const item = this.cachedItems[i]!;
      lines.push(this.renderExpandedRow(item, i === this.selectedIndex, width));
      this.renderedTargets.push({ kind: "item", item, index: i });
    }

    const below = this.cachedItems.length - end;
    if (below > 0) {
      lines.push(
        renderSegmentsClamped(
          [{ text: `  ↓ ${below} more below`, tone: "dim" }],
          width,
          this.theme,
        ),
      );
      this.renderedTargets.push(null);
    }

    lines.push(styleFg(this.theme, "borderMuted", "─".repeat(width)));
    this.renderedTargets.push(null);

    return lines;
  }
}

// ---------------------------------------------------------------------------
// Detail / Stream Overlay Component (SherpaDetailOverlayComponent)
// ---------------------------------------------------------------------------

function pushWrappedField(
  out: string[],
  label: string,
  value: string,
  innerWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
  valueTone: WidgetThemeTone = "text",
  indent = "",
): void {
  const clean = sanitizeInline(value);
  if (!clean) return;
  const prefix = `${indent}${label}`;
  const prefixWidth = visibleWidth(prefix);
  const avail = Math.max(8, innerWidth - prefixWidth);
  const wrapped = wrapTextWithAnsi(clean, avail);
  const contIndent = " ".repeat(
    Math.min(prefixWidth, Math.max(2, Math.floor(innerWidth / 3))),
  );
  for (let i = 0; i < wrapped.length; i++) {
    const chunk = wrapped[i]!;
    if (i === 0) {
      out.push(
        `${indent}${styleFg(theme, "dim", label)}${styleFg(theme, valueTone, chunk)}`,
      );
    } else {
      out.push(`${contIndent}${styleFg(theme, valueTone, chunk)}`);
    }
  }
}

function pushWrappedStreamEntry(
  out: string[],
  entry: SherpaStreamEntry,
  innerWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): void {
  const clock = formatClock(entry.ts);
  let glyph = "│";
  let tone: WidgetThemeTone = "text";
  switch (entry.kind) {
    case "action":
      glyph = "▸";
      tone = "accent";
      break;
    case "stage":
      glyph = "◆";
      tone = "accent";
      break;
    case "steer":
      glyph = "⇢";
      tone = "warning";
      break;
    case "error":
      glyph = "✗";
      tone = "error";
      break;
    case "status":
      glyph = "·";
      tone = "muted";
      break;
    case "output":
    default:
      glyph = "│";
      tone = "text";
      break;
  }

  const prefixPlain = `${clock}  ${glyph} `;
  const prefixWidth = visibleWidth(prefixPlain);
  const textWidth = Math.max(8, innerWidth - prefixWidth);
  const indent = " ".repeat(prefixWidth);
  const logicalLines = sanitizeMultiline(entry.text);
  let emittedFirst = false;

  for (const logical of logicalLines) {
    const wrapped = logical ? wrapTextWithAnsi(logical, textWidth) : [""];
    for (const chunk of wrapped) {
      if (!emittedFirst) {
        emittedFirst = true;
        out.push(
          `${styleFg(theme, "dim", clock)}  ${styleFg(theme, tone, glyph)} ${styleFg(theme, tone, chunk || " ")}`,
        );
      } else {
        out.push(chunk ? `${indent}${styleFg(theme, tone, chunk)}` : indent);
      }
    }
  }
}

function renderComparisonLines(
  out: string[],
  comparison: PairedComparisonResult,
  snapshot: ControllerSnapshot,
  innerWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): void {
  const medA = formatMetricCompact(comparison.medianA, snapshot.metricUnit);
  const medB = formatMetricCompact(comparison.medianB, snapshot.metricUnit);
  const deltaStr = formatDeltaPercent(
    comparison.relativeDelta,
    snapshot.metricDirection,
  );
  const ciStr = formatConfidenceInterval(comparison, snapshot.metricDirection);
  const pStr = formatPValue(comparison.signFlipPValue);
  pushWrappedField(
    out,
    "Paired A/B: ",
    `K=${comparison.pairCount} · ${medA} → ${medB} (${deltaStr}, ${ciStr}, p=${pStr})`,
    innerWidth,
    theme,
    comparison.accepted ? "success" : "muted",
  );
  pushWrappedField(
    out,
    "Noise/CV: ",
    `CV ${(comparison.withinSessionCv * 100).toFixed(2)}% · floor ${(comparison.noiseFloor * 100).toFixed(2)}% · ${comparison.accepted ? "accepted" : "rejected"}`,
    innerWidth,
    theme,
    "dim",
  );
  if (comparison.reason) {
    pushWrappedField(out, "Stats note: ", comparison.reason, innerWidth, theme, "muted");
  }
}

function renderAttemptDetailLines(
  out: string[],
  attempt: StoredAttemptRecord,
  snapshot: ControllerSnapshot,
  innerWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): void {
  const statusLabel = formatAttemptStatusLabel(attempt.status);
  const { tone } = attemptStatusGlyphAndTone(attempt.status);
  pushWrappedField(
    out,
    "Attempt: ",
    `run #${attempt.id} [${attempt.tier}] · ${statusLabel}${attempt.failureType ? ` (${attempt.failureType})` : ""}`,
    innerWidth,
    theme,
    tone,
  );
  pushWrappedField(
    out,
    "Cost/Time: ",
    `${formatUsdCompact(attempt.costUsd)} · ${formatDurationCompact(attempt.durationMs)} · parent ${attempt.parentCheckpointSha.slice(0, 8)}${attempt.candidateSha ? ` → ${attempt.candidateSha.slice(0, 8)}` : ""}`,
    innerWidth,
    theme,
    "dim",
  );
  if (attempt.hypothesis) {
    pushWrappedField(
      out,
      "Hotspot: ",
      attempt.hypothesis.targetHotspot,
      innerWidth,
      theme,
      "text",
    );
    pushWrappedField(
      out,
      "Mechanism: ",
      attempt.hypothesis.singleMechanism,
      innerWidth,
      theme,
      "accent",
    );
    pushWrappedField(
      out,
      "Expected: ",
      attempt.hypothesis.expectedDelta,
      innerWidth,
      theme,
      "muted",
    );
    pushWrappedField(
      out,
      "Rationale: ",
      attempt.hypothesis.rationale,
      innerWidth,
      theme,
      "text",
    );
  }
  if (attempt.summary) {
    pushWrappedField(out, "Summary: ", attempt.summary, innerWidth, theme, "text");
  }
  if (attempt.comparison) {
    renderComparisonLines(out, attempt.comparison, snapshot, innerWidth, theme);
  }
  if (attempt.verifier) {
    const vTone: WidgetThemeTone =
      attempt.verifier.verdict === "approve"
        ? "success"
        : attempt.verifier.verdict === "flag_warning"
          ? "warning"
          : "error";
    pushWrappedField(
      out,
      "Verifier: ",
      `[${attempt.verifier.verdict}] ${attempt.verifier.reason}`,
      innerWidth,
      theme,
      vTone,
    );
    if (attempt.verifier.findings && attempt.verifier.findings.length > 0) {
      for (const finding of attempt.verifier.findings) {
        pushWrappedField(out, "  • ", finding, innerWidth, theme, vTone);
      }
    }
  }
}

export class SherpaDetailOverlayComponent implements Component, Focusable {
  focused = true;
  readonly capturesViewportInput = true;

  private readonly getItems: () => readonly SherpaInspectItem[];
  private readonly getSnapshot: () => ControllerSnapshot | null;
  private readonly getAttempts: () => readonly StoredAttemptRecord[];
  private readonly getCheckpoints: () => readonly CheckpointRecord[];
  private readonly getStreamEntries: (attemptId?: number) => readonly SherpaStreamEntry[];
  private readonly tui?: TUI;
  private readonly theme?: MinimalWidgetThemeLike;
  private readonly onSteer?: SherpaSteerCallback;
  private readonly onRecordSteer?: (message: string, detail?: string) => void;
  private readonly onClose: () => void;

  private currentItemId: string;
  private readonly contentComponent: Component;
  private readonly scrollView: ScrollView;
  private commandInput: Input;
  private currentPlaceholder: string;
  private statusNotice?: string;
  private closed = false;
  private initialScrollPositioned = false;

  constructor(opts: SherpaDetailOverlayOptions) {
    this.getItems = opts.getItems;
    this.getSnapshot = opts.getSnapshot;
    this.getAttempts = opts.getAttempts;
    this.getCheckpoints = opts.getCheckpoints;
    this.getStreamEntries = opts.getStreamEntries;
    this.tui = opts.tui;
    this.theme = opts.theme;
    this.onSteer = opts.onSteer;
    this.onRecordSteer = opts.onRecordSteer;
    this.onClose = opts.onClose;
    this.currentItemId = opts.initialItemId;

    this.contentComponent = {
      render: (width: number) => this.renderBodyLines(width),
      invalidate() {},
    };
    this.scrollView = new ScrollView(this.contentComponent, {
      follow: "end",
      scrollbar: "auto",
    });

    this.currentPlaceholder = this.resolvePlaceholder();
    this.commandInput = this.createCommandInput(this.currentPlaceholder);
  }

  private canSteerCurrentRun(): boolean {
    const snap = this.getSnapshot();
    if (!snap || typeof this.onSteer !== "function") return false;
    return !isTerminalRunStatus(snap.status);
  }

  private resolvePlaceholder(): string {
    const snap = this.getSnapshot();
    if (this.canSteerCurrentRun()) {
      return "Type a steering note for next attempt, or /back / Esc";
    }
    const status = snap ? formatStateLabel(snap) : "read-only";
    return `Read-only (${status}) · type /back or press Esc`;
  }

  private createCommandInput(placeholder: string): Input {
    const input = new Input({ prompt: "> ", placeholder });
    input.focused = this.focused;
    input.onEscape = () => {
      this.close();
    };
    input.onSubmit = (raw) => {
      void this.handleCommandSubmit(raw);
    };
    return input;
  }

  private syncPlaceholder(): void {
    const next = this.resolvePlaceholder();
    if (next === this.currentPlaceholder) return;
    const prevValue = this.commandInput.getValue();
    this.currentPlaceholder = next;
    this.commandInput = this.createCommandInput(next);
    if (prevValue) {
      this.commandInput.setValue(prevValue);
    }
  }

  getCurrentItemId(): string {
    return this.currentItemId;
  }

  getScrollTop(): number {
    return this.scrollView.scrollTop;
  }

  getStatusNotice(): string | undefined {
    return this.statusNotice;
  }

  requestClose(): void {
    this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  dispose(): void {
    this.closed = true;
  }

  invalidate(): void {
    this.scrollView.invalidate();
    this.commandInput.invalidate();
  }

  private cycleItem(delta: -1 | 1): void {
    const items = this.getItems();
    if (items.length <= 1) return;
    const idx = items.findIndex((i) => i.id === this.currentItemId);
    const nextIdx =
      idx === -1 ? 0 : (idx + delta + items.length) % items.length;
    const nextItem = items[nextIdx]!;
    this.currentItemId = nextItem.id;
    this.statusNotice = undefined;
    this.initialScrollPositioned = false;
    if (nextItem.kind === "live") {
      this.scrollView.scrollToEnd();
    } else {
      this.scrollView.scrollTo(0, { disableFollow: true });
    }
    this.tui?.requestRender();
  }

  private async handleCommandSubmit(raw: string): Promise<void> {
    const trimmed = raw.trim();
    this.commandInput.setValue("");
    if (!trimmed) {
      this.tui?.requestRender();
      return;
    }

    const lower = trimmed.toLowerCase();
    if (lower === "/back" || lower === "/main") {
      this.close();
      return;
    }

    if (this.canSteerCurrentRun() && this.onSteer) {
      this.statusNotice = "Queuing steering note…";
      this.tui?.requestRender();
      try {
        const res = await this.onSteer(trimmed);
        if (this.closed) return;
        const ok =
          res === undefined || res === true || (typeof res === "object" && res !== null && res.ok);
        const detail =
          typeof res === "object" && res !== null ? res.detail : undefined;
        if (ok) {
          this.onRecordSteer?.(trimmed, detail);
          this.statusNotice = detail
            ? `Steer queued (${sanitizeInline(detail)})`
            : "Steer queued for next attempt";
        } else {
          this.statusNotice = detail
            ? `Steer rejected: ${sanitizeInline(detail)}`
            : "Could not queue steering note";
        }
      } catch (err) {
        if (this.closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.statusNotice = `Steer error: ${sanitizeInline(msg)}`;
      }
      this.scrollView.scrollToEnd();
      this.tui?.requestRender();
      return;
    }

    this.statusNotice = "Read-only — type /back or press Esc to return";
    this.tui?.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed || !data || isKeyRelease(data)) return;

    if (matchesKey(data, "escape")) {
      this.close();
      return;
    }

    const pageStep = Math.max(4, this.scrollView.viewportHeight - 2);
    if (matchesKey(data, "up")) {
      this.scrollView.scrollBy(-1);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "down")) {
      this.scrollView.scrollBy(1);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollView.scrollBy(-pageStep);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollView.scrollBy(pageStep);
      this.tui?.requestRender();
      return;
    }

    const inputEmpty = this.commandInput.getValue().length === 0;
    if (inputEmpty) {
      if (matchesKey(data, "home")) {
        this.scrollView.scrollToStart();
        this.tui?.requestRender();
        return;
      }
      if (matchesKey(data, "end")) {
        this.scrollView.scrollToEnd();
        this.tui?.requestRender();
        return;
      }
      if (matchesKey(data, "left")) {
        this.cycleItem(-1);
        return;
      }
      if (matchesKey(data, "right")) {
        this.cycleItem(1);
        return;
      }
    }

    this.statusNotice = undefined;
    this.commandInput.focused = true;
    this.commandInput.handleInput(data);
    this.tui?.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel" && event.wheelDelta) {
      this.scrollView.scrollBy(event.wheelDelta);
      this.tui?.requestRender();
      return { handled: true, render: true };
    }
    return undefined;
  }

  private resolveSelectedItem(): SherpaInspectItem | undefined {
    const items = this.getItems();
    return items.find((i) => i.id === this.currentItemId) ?? items[0];
  }

  private renderBodyLines(innerWidth: number): string[] {
    const snap = this.getSnapshot();
    const out: string[] = [];
    if (!snap) {
      out.push(styleFg(this.theme, "dim", "No active Sherpa run state."));
      return out;
    }

    const item = this.resolveSelectedItem();
    const attempts = resolveAttempts(snap, this.getAttempts());
    const checkpoints = resolveCheckpoints(snap, this.getCheckpoints());
    const sparkSeries = resolveSparklineSeries(snap, checkpoints);
    const spark = renderSparkline(sparkSeries, snap.metricDirection, 16);

    if (item?.kind === "checkpoint" && item.checkpoint) {
      const cp = item.checkpoint;
      const linkedAttempt =
        item.attempt ?? attempts.find((a) => a.id === cp.attemptId);
      const isWinner = snap.latestWinner
        ? snap.latestWinner.commitSha === cp.commitSha
        : snap.incumbentSha === cp.commitSha && cp.commitSha !== snap.baseSha;

      out.push(
        styleBold(
          this.theme,
          styleFg(
            this.theme,
            isWinner ? "success" : "accent",
            `${isWinner ? "Winner" : "Runner-up"} Checkpoint · run #${cp.attemptId}`,
          ),
        ),
      );
      pushWrappedField(
        out,
        "Metric: ",
        `${formatMetricCompact(cp.metricValue, snap.metricUnit)} (${formatDeltaPercent(cp.relativeGain, snap.metricDirection)} vs baseline ${formatMetricCompact(snap.baselineMetric, snap.metricUnit)})`,
        innerWidth,
        this.theme,
        "success",
      );
      pushWrappedField(
        out,
        "Git ref: ",
        `${cp.gitRef} (${cp.commitSha.slice(0, 12)})`,
        innerWidth,
        this.theme,
        "muted",
      );
      if (cp.diffSummary) {
        pushWrappedField(out, "Diff: ", cp.diffSummary, innerWidth, this.theme, "text");
      }
      if (cp.diagnostics && Object.keys(cp.diagnostics).length > 0) {
        const diagEntries = Object.entries(cp.diagnostics)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}=${formatMetricCompact(v, "ms")}`)
          .join(" · ");
        pushWrappedField(out, "Hotspots: ", diagEntries, innerWidth, this.theme, "muted");
      }
      if (linkedAttempt) {
        out.push("");
        renderAttemptDetailLines(out, linkedAttempt, snap, innerWidth, this.theme);
      }
      return out;
    }

    if (item?.kind === "attempt" && item.attempt) {
      out.push(
        styleBold(
          this.theme,
          styleFg(this.theme, "accent", `Attempt Ledger · run #${item.attempt.id}`),
        ),
      );
      renderAttemptDetailLines(out, item.attempt, snap, innerWidth, this.theme);

      const streamEntries = this.getStreamEntries(item.attempt.id);
      if (streamEntries.length > 0) {
        out.push("");
        out.push(styleFg(this.theme, "borderMuted", "── Stream log ──"));
        for (const entry of streamEntries) {
          pushWrappedStreamEntry(out, entry, innerWidth, this.theme);
        }
      }
      return out;
    }

    if (item?.kind === "live") {
      const act = snap.activeAttempt;
      out.push(
        styleBold(
          this.theme,
          styleFg(
            this.theme,
            "accent",
            `Live Stream · run #${act?.attemptId ?? item.attemptId ?? "?"}${act ? ` [${act.tier}]` : ""} · ${formatStateLabel(snap)}`,
          ),
        ),
      );
      pushWrappedField(
        out,
        "Trajectory: ",
        `${formatMetricCompact(snap.baselineMetric, snap.metricUnit)} → ${formatMetricCompact(snap.incumbentMetric, snap.metricUnit)} (${formatDeltaPercent(snap.relativeGainFromBaseline, snap.metricDirection)})${spark ? ` ${spark}` : ""}`,
        innerWidth,
        this.theme,
        "text",
      );
      if (act?.hypothesisSummary) {
        pushWrappedField(
          out,
          "Hypothesis: ",
          act.hypothesisSummary,
          innerWidth,
          this.theme,
          "accent",
        );
      }
      if (act?.stage) {
        pushWrappedField(
          out,
          "Stage: ",
          formatEvalStageLabel(act.stage) ?? act.stage,
          innerWidth,
          this.theme,
          "muted",
        );
      }
      if (act?.lastSubagentUpdate?.modelUsed) {
        pushWrappedField(
          out,
          "Model: ",
          act.lastSubagentUpdate.modelUsed,
          innerWidth,
          this.theme,
          "dim",
        );
      }
      const linkedAttempt =
        item.attempt ??
        (act ? attempts.find((a) => a.id === act.attemptId) : undefined);
      if (linkedAttempt && !act?.hypothesisSummary && linkedAttempt.hypothesis) {
        renderAttemptDetailLines(out, linkedAttempt, snap, innerWidth, this.theme);
      }

      const entries = this.getStreamEntries(act?.attemptId ?? item.attemptId);
      out.push("");
      out.push(styleFg(this.theme, "borderMuted", "── Live stream ──"));
      if (entries.length > 0) {
        for (const entry of entries) {
          pushWrappedStreamEntry(out, entry, innerWidth, this.theme);
        }
      } else {
        const fallbackLine = sanitizeInline(
          act?.lastSubagentUpdate?.recentOutput ??
            act?.lastSubagentUpdate?.currentAction ??
            snap.lastMessage ??
            "Running active attempt…",
        );
        out.push(styleFg(this.theme, "muted", fallbackLine));
      }
      return out;
    }

    // Overview fallback
    out.push(
      styleBold(
        this.theme,
        styleFg(this.theme, "accent", `Sherpa Run Overview · ${snap.runId}`),
      ),
    );
    pushWrappedField(out, "Goal: ", snap.goal, innerWidth, this.theme, "text");
    pushWrappedField(
      out,
      "State: ",
      `${formatStateLabel(snap)} · branch ${snap.baseBranch} (${snap.baseSha.slice(0, 8)})`,
      innerWidth,
      this.theme,
      "muted",
    );
    pushWrappedField(
      out,
      "Metric: ",
      `${snap.metricName} (${snap.metricDirection}) · baseline ${formatMetricCompact(snap.baselineMetric, snap.metricUnit)} → incumbent ${formatMetricCompact(snap.incumbentMetric, snap.metricUnit)} (${formatDeltaPercent(snap.relativeGainFromBaseline, snap.metricDirection)})${spark ? ` ${spark}` : ""}`,
      innerWidth,
      this.theme,
      "text",
    );
    pushWrappedField(
      out,
      "Budget: ",
      `run ${snap.usage.attemptsUsed}/${snap.budget.maxAttempts} · ${formatUsdCompact(snap.usage.spentUsd)}/${formatUsdCompact(snap.budget.maxBudgetUsd)} · elapsed ${formatDurationCompact(snap.usage.elapsedMs)}`,
      innerWidth,
      this.theme,
      "dim",
    );
    if (snap.lastMessage) {
      pushWrappedField(out, "Last update: ", snap.lastMessage, innerWidth, this.theme, "muted");
    }

    const globalEntries = this.getStreamEntries();
    if (globalEntries.length > 0) {
      out.push("");
      out.push(styleFg(this.theme, "borderMuted", "── Activity ──"));
      for (const entry of globalEntries) {
        pushWrappedStreamEntry(out, entry, innerWidth, this.theme);
      }
    }
    return out;
  }

  private resolveBodyHeight(): number {
    const termRows =
      (this.tui?.terminal as { rows?: number; height?: number } | undefined)
        ?.rows ??
      (this.tui?.terminal as { rows?: number; height?: number } | undefined)
        ?.height ??
      DEFAULT_TERM_ROWS;
    const maxRows = Math.max(
      MIN_OVERLAY_BODY_ROWS + OVERLAY_CHROME_ROWS,
      Math.floor(termRows * 0.92),
    );
    return Math.max(MIN_OVERLAY_BODY_ROWS, maxRows - OVERLAY_CHROME_ROWS);
  }

  render(rawWidth: number): string[] {
    const width = Math.max(24, Math.floor(rawWidth));
    const innerWidth = Math.max(12, width - 4);
    const items = this.getItems();
    const item = this.resolveSelectedItem();
    const pos = item ? items.findIndex((i) => i.id === item.id) : -1;
    const counterText =
      items.length > 1 && pos >= 0 ? ` ${pos + 1}/${items.length} ` : "";
    const snap = this.getSnapshot();
    const titlePlain = item
      ? `${item.glyph} ${item.label}`
      : `▲ Sherpa${snap ? ` (${sanitizeInline(snap.goal)})` : ""}`;
    const headerMax = Math.max(10, width - 6 - visibleWidth(counterText));
    const clippedTitle = clipText(titlePlain, headerMax);
    const fillCount = Math.max(
      1,
      width - 5 - visibleWidth(clippedTitle) - visibleWidth(counterText),
    );

    const topBorder =
      styleFg(this.theme, "borderMuted", "┌─ ") +
      styleBold(this.theme, clippedTitle) +
      styleFg(this.theme, "borderMuted", ` ${"─".repeat(fillCount)}`) +
      (counterText ? styleFg(this.theme, "dim", counterText) : "") +
      styleFg(this.theme, "borderMuted", "┐");

    const bodyHeight = this.resolveBodyHeight();
    const allBodyLines = this.scrollView.render(innerWidth);
    this.scrollView.updateLayout(allBodyLines.length, bodyHeight, () => {
      this.tui?.requestRender();
    });
    if (!this.initialScrollPositioned) {
      this.initialScrollPositioned = true;
      if (item?.kind !== "live") {
        this.scrollView.scrollTo(0, { disableFollow: true });
      }
    }
    const visibleBody = allBodyLines.slice(
      this.scrollView.scrollTop,
      this.scrollView.scrollTop + bodyHeight,
    );

    const side = styleFg(this.theme, "borderMuted", "│");
    const lines: string[] = [padOrClampToWidth(topBorder, width)];
    for (let i = 0; i < bodyHeight; i++) {
      lines.push(
        `${side} ${padOrClampToWidth(visibleBody[i] ?? "", innerWidth)} ${side}`,
      );
    }

    lines.push(
      styleFg(this.theme, "borderMuted", `├${"─".repeat(Math.max(0, width - 2))}┤`),
    );

    this.syncPlaceholder();
    this.commandInput.focused = this.focused;
    const inputRow = this.commandInput.render(innerWidth)[0] ?? "> ";
    lines.push(`${side} ${padOrClampToWidth(inputRow, innerWidth)} ${side}`);

    const canSteer = this.canSteerCurrentRun();
    const defaultHint = canSteer
      ? "[Esc or /back] return · [Enter] steer · [←/→] switch · [↑/↓ PgUp/PgDn] scroll"
      : "[Esc or /back] return · [←/→] switch · [↑/↓ PgUp/PgDn] scroll";
    const footerText = this.statusNotice ?? defaultHint;
    const footerTone: WidgetThemeTone = this.statusNotice ? "warning" : "dim";
    lines.push(
      `${side} ${padOrClampToWidth(styleFg(this.theme, footerTone, footerText), innerWidth)} ${side}`,
    );

    lines.push(
      styleFg(this.theme, "borderMuted", `└${"─".repeat(Math.max(0, width - 2))}┘`),
    );

    return lines;
  }
}

// ---------------------------------------------------------------------------
// SherpaWidgetController (Lifecycle, Coexistence, Hydration, Overlay)
// ---------------------------------------------------------------------------

/**
 * Owns the `"pi-sherpa"` below-editor widget, `alt+s` shortcut registration,
 * coexistence-safe `onTerminalInput` (`↓` + macOS `ß` ONLY when mounted & editor empty),
 * SQLite `/reload` hydration, live stream buffering, and detail/steering overlay.
 *
 * Explicitly omits `alt+down` (Pi `app.models.reorderDown`) and `FleetRunsPublisher`.
 */
export class SherpaWidgetController {
  readonly widgetKey: string;

  private readonly getNowMs: () => number;
  private onSteer?: SherpaSteerCallback;

  private widget: SherpaWidget | null = null;
  private activeCtx: ExtensionContext | null = null;
  private mountedCtx: ExtensionContext | null = null;
  private terminalInputCtx: ExtensionContext | null = null;
  private unsubscribeTerminalInput: (() => void) | null = null;
  private tui: TuiWithFocusIntrospection | null = null;
  private savedEditor: Component | null = null;

  private snapshot: ControllerSnapshot | null = null;
  private attempts: readonly StoredAttemptRecord[] = [];
  private checkpoints: readonly CheckpointRecord[] = [];
  private readonly streamByAttempt = new Map<number, SherpaStreamEntry[]>();
  private readonly globalStream: SherpaStreamEntry[] = [];
  private lastSubagentSigByAttempt = new Map<number, string>();

  private activeOverlayHandle: OverlayHandle | null = null;
  private activeOverlayClose: (() => void) | null = null;
  private overlayOpen = false;

  constructor(options?: SherpaWidgetControllerOptions) {
    this.widgetKey = options?.widgetKey ?? SHERPA_WIDGET_KEY;
    this.onSteer = options?.onSteer;
    this.getNowMs = options?.getNowMs ?? (() => Date.now());
  }

  /**
   * Registers the `alt+s` shortcut cleanly on Pi.
   * NEVER registers `alt+down` (collides with Pi's `app.models.reorderDown`).
   */
  registerShortcuts(pi: Pick<ExtensionAPI, "registerShortcut">): void {
    if (typeof pi.registerShortcut !== "function") return;
    pi.registerShortcut(SHERPA_SHORTCUT_KEY, {
      description: "Focus or toggle the pi-sherpa optimization widget",
      handler: (ctx: ExtensionContext) => {
        this.activeCtx = ctx;
        this.focusFromShortcut(ctx);
      },
    });
  }

  setOnSteer(onSteer: SherpaSteerCallback | undefined): void {
    this.onSteer = onSteer;
  }

  private captureSavedEditorIfFocused(): void {
    const focused = this.tui?.getFocusedComponent?.();
    if (isMainEditorComponent(focused)) {
      this.savedEditor = focused;
    }
  }

  getWidget(): SherpaWidget {
    if (!this.widget) {
      this.widget = new SherpaWidget({
        onBeforeFocus: () => {
          this.captureSavedEditorIfFocused();
        },
        onSelectItem: (item) => {
          const ctx = this.mountedCtx ?? this.activeCtx;
          if (ctx) {
            void this.openDetailOverlay(ctx, item.id);
          }
        },
        onReturnToEditor: (forwardInput) => {
          this.restoreFocusToEditor(forwardInput);
        },
      });
    }
    return this.widget;
  }

  /**
   * Attaches the `onTerminalInput` listener for `↓` and macOS Option+S (`ß`).
   * Consumes input ONLY when `"pi-sherpa"` is mounted, editor is empty, and
   * main editor holds focus without an open overlay or autocomplete.
   */
  attachTerminalInput(ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    if (!ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function") return;
    if (this.unsubscribeTerminalInput && this.terminalInputCtx === ctx) return;
    this.detachTerminalInput();

    this.terminalInputCtx = ctx;
    this.unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
      const tui = this.tui;
      const widget = this.widget;
      const focused = tui?.getFocusedComponent?.();
      const activeUiCtx = this.mountedCtx ?? ctx;
      const editorText =
        typeof activeUiCtx.ui.getEditorText === "function"
          ? activeUiCtx.ui.getEditorText()
          : "";
      const shouldEnter = shouldEnterSherpaWidgetOnTerminalInput({
        data,
        widgetMounted: this.isMounted(),
        hasSelectableRows: Boolean(widget?.hasSelectableRows()),
        hasOverlay: Boolean(this.overlayOpen || tui?.hasOverlay?.()),
        widgetFocused: Boolean(widget?.focused),
        editorText,
        focusedComponent: focused,
      });
      if (!shouldEnter || !widget || !tui) {
        return undefined;
      }
      this.savedEditor = focused ?? null;
      widget.enterFocus(0);
      tui.setFocus(widget);
      tui.requestRender();
      return { consume: true };
    });
  }

  private detachTerminalInput(): void {
    if (this.unsubscribeTerminalInput) {
      try {
        this.unsubscribeTerminalInput();
      } catch {
        // Ignore prior unsubscribe errors.
      }
      this.unsubscribeTerminalInput = null;
    }
    this.terminalInputCtx = null;
  }

  private mountWidgetIfNeeded(ctx: ExtensionContext): void {
    if (!ctx.hasUI || typeof ctx.ui.setWidget !== "function") return;
    const widget = this.getWidget();
    this.attachTerminalInput(ctx);
    if (this.mountedCtx === ctx) {
      return;
    }
    this.mountedCtx = ctx;
    ctx.ui.setWidget(
      this.widgetKey,
      (tui, theme) => {
        this.tui = tui as TuiWithFocusIntrospection;
        widget.bindHost(tui, theme as unknown as MinimalWidgetThemeLike);
        return widget;
      },
      { placement: "belowEditor" },
    );
    if (typeof ctx.ui.setStatus === "function") {
      ctx.ui.setStatus(this.widgetKey, undefined);
    }
  }

  private unmountWidget(ctx: ExtensionContext | null): void {
    const targetCtx = ctx ?? this.mountedCtx ?? this.activeCtx;
    if (this.widget?.focused) {
      this.restoreFocusToEditor();
    }
    this.mountedCtx = null;
    this.detachTerminalInput();
    if (targetCtx?.hasUI && typeof targetCtx.ui.setWidget === "function") {
      targetCtx.ui.setWidget(this.widgetKey, undefined, {
        placement: "belowEditor",
      });
      if (typeof targetCtx.ui.setStatus === "function") {
        targetCtx.ui.setStatus(this.widgetKey, undefined);
      }
    }
  }

  private restoreFocusToEditor(forwardInput?: string): void {
    if (this.widget) {
      this.widget.focused = false;
    }
    const target = this.savedEditor;
    if (this.tui && target) {
      this.tui.setFocus(target);
      if (forwardInput && typeof target.handleInput === "function") {
        target.handleInput(forwardInput);
      }
      this.tui.requestRender();
    } else {
      this.tui?.requestRender();
    }
  }

  private pushStreamEntry(entry: SherpaStreamEntry): void {
    if (entry.attemptId !== undefined) {
      let list = this.streamByAttempt.get(entry.attemptId);
      if (!list) {
        list = [];
        this.streamByAttempt.set(entry.attemptId, list);
      }
      list.push(entry);
      if (list.length > MAX_STREAM_ENTRIES_PER_ATTEMPT) {
        list.splice(0, list.length - MAX_STREAM_ENTRIES_PER_ATTEMPT);
      }
    }
    this.globalStream.push(entry);
    if (this.globalStream.length > MAX_STREAM_ENTRIES_PER_ATTEMPT) {
      this.globalStream.splice(
        0,
        this.globalStream.length - MAX_STREAM_ENTRIES_PER_ATTEMPT,
      );
    }
  }

  /**
   * Appends a subagent streaming update into the per-attempt buffer (deduped).
   */
  recordSubagentUpdate(update: SubagentUpdate, attemptId?: number): void {
    const resolvedAttemptId =
      attemptId ?? this.snapshot?.activeAttempt?.attemptId;
    const text = sanitizeInline(
      update.currentAction ??
        (update.currentTool
          ? `${update.currentTool}${update.currentToolArgs ? ` ${update.currentToolArgs}` : ""}`
          : undefined) ??
        update.recentOutput ??
        "",
    );
    if (!text) return;

    const sig = `${update.timestampMs}:${update.currentTool ?? ""}:${text}`;
    if (resolvedAttemptId !== undefined) {
      if (this.lastSubagentSigByAttempt.get(resolvedAttemptId) === sig) {
        return;
      }
      this.lastSubagentSigByAttempt.set(resolvedAttemptId, sig);
    }

    const ts = new Date(
      Number.isFinite(update.timestampMs) ? update.timestampMs : this.getNowMs(),
    ).toISOString();
    this.pushStreamEntry({
      ts,
      kind: update.currentAction || update.currentTool ? "action" : "output",
      text,
      ...(resolvedAttemptId !== undefined ? { attemptId: resolvedAttemptId } : {}),
    });
    if (this.overlayOpen) {
      this.tui?.requestRender();
    }
  }

  private syncWidgetState(ctx: ExtensionContext | null): void {
    const targetCtx = ctx ?? this.mountedCtx ?? this.activeCtx;
    if (targetCtx) {
      this.activeCtx = targetCtx;
    }

    if (!this.snapshot) {
      this.getWidget().update({
        snapshot: null,
        attempts: [],
        checkpoints: [],
        streamByAttempt: this.streamByAttempt,
        globalStream: this.globalStream,
      });
      this.unmountWidget(targetCtx);
      return;
    }

    if (targetCtx?.hasUI) {
      this.mountWidgetIfNeeded(targetCtx);
    }

    this.getWidget().update({
      snapshot: this.snapshot,
      attempts: this.attempts,
      checkpoints: this.checkpoints,
      streamByAttempt: this.streamByAttempt,
      globalStream: this.globalStream,
    });
  }

  /**
   * Updates the widget from a live `ControllerSnapshot`. Passing `null` unmounts it.
   */
  update(
    snapshot: ControllerSnapshot | null,
    ctx?: ExtensionContext | null,
  ): void {
    if (!snapshot) {
      this.dismiss(ctx);
      return;
    }

    // Reset per-run stream buffers if switching to a brand-new runId.
    if (this.snapshot && this.snapshot.runId !== snapshot.runId) {
      this.streamByAttempt.clear();
      this.globalStream.length = 0;
      this.lastSubagentSigByAttempt.clear();
      this.attempts = [];
      this.checkpoints = [];
    }

    this.snapshot = snapshot;
    this.attempts = resolveAttempts(snapshot, this.attempts);
    this.checkpoints = resolveCheckpoints(snapshot);

    if (snapshot.activeAttempt?.lastSubagentUpdate) {
      this.recordSubagentUpdate(
        snapshot.activeAttempt.lastSubagentUpdate,
        snapshot.activeAttempt.attemptId,
      );
    }

    this.syncWidgetState(ctx ?? null);
  }

  /**
   * Convenience alias matching `pi-troop`'s `(ctx, snapshot)` parameter order.
   */
  refresh(
    ctx: ExtensionContext | null,
    snapshot: ControllerSnapshot | null,
  ): void {
    this.update(snapshot, ctx);
  }

  /**
   * Hydrates persisted SQLite run state immediately after `/reload` (RFC-001 §6.1, §8)
   * so sparkline, winner line, and every inspectable checkpoint/attempt render
   * immediately without empty placeholders.
   */
  hydrateFromSnapshot(
    snapshot: ControllerSnapshot,
    attempts?: readonly StoredAttemptRecord[],
    checkpoints?: readonly CheckpointRecord[],
    ctx?: ExtensionContext | null,
  ): void {
    this.streamByAttempt.clear();
    this.globalStream.length = 0;
    this.lastSubagentSigByAttempt.clear();

    const mergedAttempts = resolveAttempts(snapshot, attempts);
    const mergedCheckpoints = resolveCheckpoints(snapshot, checkpoints);
    const sparklineMetrics = resolveSparklineSeries(snapshot, mergedCheckpoints);
    const latestWinner = resolveWinnerCheckpoint(snapshot, mergedCheckpoints);

    const hydratedSnapshot: ControllerSnapshot = {
      ...snapshot,
      ...(latestWinner ? { latestWinner } : {}),
      topCheckpoints:
        mergedCheckpoints.length > 0 ? mergedCheckpoints : snapshot.topCheckpoints,
      recentAttempts:
        mergedAttempts.length > 0 ? mergedAttempts : snapshot.recentAttempts,
      sparklineMetrics,
    };

    this.snapshot = hydratedSnapshot;
    this.attempts = mergedAttempts;
    this.checkpoints = mergedCheckpoints;

    if (hydratedSnapshot.activeAttempt?.lastSubagentUpdate) {
      this.recordSubagentUpdate(
        hydratedSnapshot.activeAttempt.lastSubagentUpdate,
        hydratedSnapshot.activeAttempt.attemptId,
      );
    }

    this.syncWidgetState(ctx ?? null);
  }

  /**
   * Toggles focus into (or back out of) the expanded below-editor widget via `Alt+S`.
   */
  focusFromShortcut(ctx?: ExtensionContext | null): boolean {
    const targetCtx = ctx ?? this.mountedCtx ?? this.activeCtx;
    if (targetCtx && !targetCtx.hasUI) return false;
    const widget = this.widget;
    const tui = this.tui;
    if (!this.isMounted() || !widget || !tui || !widget.hasSelectableRows()) {
      return false;
    }
    if (this.overlayOpen || tui.hasOverlay?.()) {
      return false;
    }
    if (widget.focused) {
      this.restoreFocusToEditor();
      return true;
    }
    this.captureSavedEditorIfFocused();
    widget.enterFocus(0);
    tui.setFocus(widget);
    tui.requestRender();
    return true;
  }

  /**
   * Opens the read-only detail / live stream overlay (with steering input when active).
   */
  async openDetailOverlay(
    ctx: ExtensionContext,
    itemId?: string,
  ): Promise<boolean> {
    if (this.overlayOpen) return false;
    if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
      return false;
    }
    if (!this.snapshot) return false;

    this.captureSavedEditorIfFocused();
    const items = this.getInspectItems();
    const resolvedItemId = itemId ?? items[0]?.id ?? "overview";

    this.overlayOpen = true;
    try {
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => {
          const comp = new SherpaDetailOverlayComponent({
            initialItemId: resolvedItemId,
            getItems: () => this.getInspectItems(),
            getSnapshot: () => this.snapshot,
            getAttempts: () => this.attempts,
            getCheckpoints: () => this.checkpoints,
            getStreamEntries: (attemptId) => this.getStreamEntries(attemptId),
            tui,
            theme: theme as unknown as MinimalWidgetThemeLike,
            onSteer: this.onSteer,
            onRecordSteer: (message, detail) => {
              const activeId = this.snapshot?.activeAttempt?.attemptId;
              this.pushStreamEntry({
                ts: new Date(this.getNowMs()).toISOString(),
                kind: "steer",
                text: detail ? `${message} (${detail})` : message,
                ...(activeId !== undefined ? { attemptId: activeId } : {}),
              });
            },
            onClose: () => {
              done(undefined);
            },
          });
          this.activeOverlayClose = () => comp.requestClose();
          return comp;
        },
        {
          overlay: true,
          overlayOptions: {
            width: "96%",
            maxHeight: "94%",
            anchor: "center",
          },
          onHandle: (handle) => {
            this.activeOverlayHandle = handle;
          },
        },
      );
      return true;
    } finally {
      this.overlayOpen = false;
      this.activeOverlayHandle = null;
      this.activeOverlayClose = null;
      this.restoreFocusToEditor();
    }
  }

  private closeActiveOverlay(): void {
    const closeFn = this.activeOverlayClose;
    this.activeOverlayClose = null;
    if (closeFn) {
      try {
        closeFn();
      } catch {
        // Ignore overlay close errors.
      }
      this.activeOverlayHandle = null;
      this.overlayOpen = false;
      return;
    }
    if (this.activeOverlayHandle) {
      try {
        this.activeOverlayHandle.hide();
      } catch {
        // Ignore overlay hide errors.
      }
      this.activeOverlayHandle = null;
    }
    this.overlayOpen = false;
  }

  /**
   * Aggressively unmounts the `"pi-sherpa"` widget, closes any open overlay,
   * clears state, and detaches `onTerminalInput` so `↓` and `ß` are immediately free.
   */
  dismiss(ctx?: ExtensionContext | null): void {
    this.closeActiveOverlay();
    this.snapshot = null;
    this.attempts = [];
    this.checkpoints = [];
    this.streamByAttempt.clear();
    this.globalStream.length = 0;
    this.lastSubagentSigByAttempt.clear();
    if (this.widget) {
      this.widget.update({
        snapshot: null,
        attempts: [],
        checkpoints: [],
      });
    }
    this.unmountWidget(ctx ?? null);
  }

  /**
   * Unmounts a finished/idle widget once the run has terminated and the user
   * moves on to unrelated chat (`promptText` omitted dismisses any terminal run).
   * Returns `true` if the widget was dismissed, `false` if kept mounted.
   */
  clearIfIdle(
    ctx?: ExtensionContext | null,
    promptText?: string,
  ): boolean {
    if (!this.snapshot) {
      if (this.mountedCtx) {
        this.unmountWidget(ctx ?? null);
        return true;
      }
      return false;
    }
    if (!isTerminalRunStatus(this.snapshot.status)) {
      return false;
    }
    if (promptText !== undefined && isSherpaRelatedPrompt(promptText)) {
      return false;
    }
    this.dismiss(ctx);
    return true;
  }

  dispose(ctx?: ExtensionContext | null): void {
    this.dismiss(ctx);
    this.widget?.dispose();
    this.widget = null;
    this.tui = null;
    this.savedEditor = null;
    this.activeCtx = null;
  }

  // -------------------------------------------------------------------------
  // Introspection Helpers
  // -------------------------------------------------------------------------

  isMounted(): boolean {
    return Boolean(this.mountedCtx && this.widget && !this.widget.isEmpty());
  }

  isIdle(): boolean {
    return !this.snapshot || isTerminalRunStatus(this.snapshot.status);
  }

  isFocused(): boolean {
    return Boolean(this.widget?.focused);
  }

  isOverlayOpen(): boolean {
    return this.overlayOpen;
  }

  getSnapshot(): ControllerSnapshot | null {
    return this.snapshot;
  }

  getAttempts(): readonly StoredAttemptRecord[] {
    return this.attempts;
  }

  getCheckpoints(): readonly CheckpointRecord[] {
    return this.checkpoints;
  }

  getStreamEntries(attemptId?: number): readonly SherpaStreamEntry[] {
    if (attemptId !== undefined) {
      return this.streamByAttempt.get(attemptId) ?? [];
    }
    return this.globalStream;
  }

  getInspectItems(): readonly SherpaInspectItem[] {
    return buildSherpaInspectItems(this.snapshot, this.attempts, this.checkpoints);
  }

  renderCollapsed(
    width = DEFAULT_WIDTH,
    theme?: MinimalWidgetThemeLike,
  ): string[] {
    return renderSherpaWidgetCollapsed(this.snapshot, {
      width,
      theme,
      attempts: this.attempts,
      checkpoints: this.checkpoints,
    });
  }
}
