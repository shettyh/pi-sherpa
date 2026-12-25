import {
  classifyFailureType,
  MAX_QUEUED_FOLLOWUPS,
  normalizeFollowupHypotheses,
} from "./search-policy.ts";
import type {
  AtomicHypothesis,
  AttemptStatus,
  ClimberTier,
  EvalContract,
  FailureType,
  MetricDirection,
  PairedComparisonResult,
} from "./types.ts";

/** Hard character budget for dynamic Field Notes (~1.5–3k tokens, ~12,000 chars cap). */
export const DEFAULT_FIELD_NOTES_MAX_CHARS = 12_000;

/** Hard character budget for Base-Camp phase diagnostics (~400 tokens / ~1,600 chars cap). */
export const DEFAULT_DIAGNOSTICS_MAX_CHARS = 1_600;

/** Default character budget for compact `base..incumbent` diff summary inside Field Notes. */
export const DEFAULT_DIFF_SUMMARY_MAX_CHARS = 2_000;

/** Default character budget for full diff payload in Simplify & Prove and Verifier prompts. */
export const DEFAULT_FULL_DIFF_MAX_CHARS = 16_000;

/** Stable cache boundary separator between immutable prefix and dynamic Field Notes. */
export const PROMPT_CACHE_BOUNDARY = "\n\n---\n<!-- SHERPA_DYNAMIC_FIELD_NOTES -->\n\n";

export type VerifierVerdict = "approve" | "flag_warning" | "reject_cheat";

export interface VerifierAuditRecord {
  readonly verdict: VerifierVerdict;
  readonly reason: string;
}

export interface AdvisorResult {
  readonly diagnosis: string;
  readonly followupHypotheses: readonly string[];
  readonly structuralBlockers: readonly string[];
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Structured JSON Schema for `sherpa-climber` atomic hypothesis output (RFC-001 §5.3). */
export const ATOMIC_HYPOTHESIS_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["targetHotspot", "singleMechanism", "expectedDelta", "rationale"],
  properties: {
    targetHotspot: {
      type: "string",
      minLength: 1,
      description: "Specific function, loop, or hot path being optimized.",
    },
    singleMechanism: {
      type: "string",
      minLength: 1,
      description: "One atomic logical optimization mechanism applied in this attempt.",
    },
    expectedDelta: {
      type: "string",
      minLength: 1,
      description: "Expected directional improvement (e.g. '-10% to -15% latency').",
    },
    rationale: {
      type: "string",
      minLength: 1,
      description: "Concrete technical reason why this mechanism improves the target metric.",
    },
    notes: {
      type: "string",
      description: "Optional concise implementation notes.",
    },
    microFixTurnsUsed: {
      type: "integer",
      minimum: 0,
      maximum: 5,
      description: "Optional count of internal smoke/build micro-fix turns used (0..2 target).",
    },
    followupHypotheses: {
      type: "array",
      maxItems: MAX_QUEUED_FOLLOWUPS,
      items: { type: "string", minLength: 1 },
      description:
        "Optional (deep tier only): up to 2 distinct, orthogonal follow-up hypotheses for subsequent fast runs.",
    },
  },
});

/** Structured JSON Schema for `sherpa-verifier` anti-cheat audit output (RFC-001 §5.4). */
export const VERIFIER_RESULT_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reason"],
  properties: {
    verdict: {
      type: "string",
      enum: ["approve", "flag_warning", "reject_cheat"],
    },
    reason: {
      type: "string",
      minLength: 1,
    },
    findings: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
  },
});

/** Structured JSON Schema for optional `sherpa-advisor` plateau diagnosis output. */
export const ADVISOR_RESULT_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["diagnosis"],
  properties: {
    diagnosis: {
      type: "string",
      minLength: 1,
    },
    rootCause: {
      type: "string",
      minLength: 1,
    },
    queuedHypotheses: {
      type: "array",
      maxItems: MAX_QUEUED_FOLLOWUPS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["targetHotspot", "singleMechanism", "expectedDelta", "rationale"],
        properties: {
          targetHotspot: { type: "string", minLength: 1 },
          singleMechanism: { type: "string", minLength: 1 },
          expectedDelta: { type: "string", minLength: 1 },
          rationale: { type: "string", minLength: 1 },
        },
      },
    },
    structuralBlockers: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    recommendations: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    confidence: {
      type: "string",
      enum: ["high", "medium", "low"],
    },
  },
});

export interface ImmutableClimberPrefixInput {
  readonly goal: string;
  readonly contract: EvalContract;
  /** Static Phase 0 architecture & hot-path summary. Must never vary across attempts. */
  readonly baselineArchitectureSummary?: string;
  /** Static Iter-0 optimization roadmap directions. Must never vary across attempts. */
  readonly roadmapSummary?: readonly string[] | string;
}

export interface FieldNotesAttemptEntry {
  readonly id: number;
  readonly tier: ClimberTier;
  readonly status: AttemptStatus;
  readonly failureType?: FailureType;
  readonly hypothesis?: AtomicHypothesis;
  readonly comparison?: Pick<
    PairedComparisonResult,
    "relativeDelta" | "medianA" | "medianB" | "ci95Low" | "ci95High" | "signFlipPValue"
  >;
  readonly verifier?: VerifierAuditRecord;
  readonly summary: string;
}

export interface DynamicFieldNotesInput {
  readonly tier: ClimberTier;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly baselineMetric: number;
  readonly incumbentMetric: number;
  /** Base-Camp phase diagnostics (`phase -> ms` map or preformatted summary), capped <= 1,600 chars. */
  readonly phaseDiagnostics?: Readonly<Record<string, number>> | string;
  /** Compact `base..incumbent` diff summary. */
  readonly diffSummary?: string;
  /** Attempt history used to construct Proven Wins and the Failure-Typed Ledger. */
  readonly attempts: readonly FieldNotesAttemptEntry[];
  /** Pending user steering instructions queued for this attempt. */
  readonly steeringNotes?: readonly string[];
  /** Optional assigned bottleneck hint from `deep` escalation, `advisor`, or Iter-0 roadmap. */
  readonly assignedHint?: string;
  /** Optional diagnosis notes from `sherpa-advisor` when consulted on deep escalation. */
  readonly advisorNotes?: string;
  /** Total dynamic Field Notes hard character limit. Default: 12,000. */
  readonly maxChars?: number;
  /** Base-Camp phase diagnostics section hard character limit. Default: 1,600 (~400 tokens). */
  readonly maxDiagnosticsChars?: number;
}

export interface SimplifyPromptInput {
  readonly baseSha: string;
  readonly winnerSha: string;
  readonly incumbentMetric: number;
  readonly baselineMetric: number;
  readonly diffSummary: string;
  readonly fullDiffBounded: string;
  readonly metricName?: string;
  readonly metricUnit?: string;
  readonly metricDirection?: MetricDirection;
  readonly maxDiffChars?: number;
}

export interface VerifierPromptInput {
  readonly goal: string;
  readonly contract: EvalContract;
  readonly reasonForAudit: "anomalous_jump" | "final_landing";
  readonly baseSha: string;
  readonly candidateSha: string;
  readonly relativeGain: number;
  readonly baselineMetric?: number;
  readonly incumbentMetric?: number;
  readonly candidateMetric?: number;
  readonly hypothesis?: AtomicHypothesis;
  readonly diffSummary: string;
  readonly diffPatchBounded: string;
  readonly heldoutPassed?: boolean;
  readonly heldoutSummary?: string;
  readonly maxDiffChars?: number;
}

export interface AdvisorPromptInput {
  readonly goal: string;
  readonly contract: EvalContract;
  readonly baselineMetric: number;
  readonly incumbentMetric: number;
  readonly fastStalls: number;
  readonly deepStalls: number;
  readonly phaseDiagnostics?: Readonly<Record<string, number>> | string;
  readonly diffSummary?: string;
  readonly attempts: readonly FieldNotesAttemptEntry[];
  readonly steeringNotes?: readonly string[];
  readonly baselineArchitectureSummary?: string;
  readonly maxChars?: number;
}

function codepointSort(items: readonly string[]): string[] {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function cleanSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(
  text: string,
  maxChars: number,
  suffix: string = "\n... [truncated]",
): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) {
    return text;
  }
  if (limit === 0) {
    return "";
  }
  if (limit <= suffix.length) {
    return text.slice(0, limit);
  }
  return `${text.slice(0, limit - suffix.length)}${suffix}`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const abs = Math.abs(value);
  if (abs === 0) {
    return "0";
  }
  if (abs >= 1000) {
    return value.toFixed(1);
  }
  if (abs >= 10) {
    return value.toFixed(2);
  }
  return value.toFixed(3);
}

function formatSignedPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) {
    return "0.0%";
  }
  const pct = fraction * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function formatMetricProgress(
  baselineMetric: number,
  incumbentMetric: number,
  unit: string,
  direction?: MetricDirection,
): string {
  const unitSuffix = unit.trim().length > 0 ? ` ${unit.trim()}` : "";
  const incStr = `${formatNumber(incumbentMetric)}${unitSuffix}`;
  const baseStr = `${formatNumber(baselineMetric)}${unitSuffix}`;

  if (!Number.isFinite(baselineMetric) || !Number.isFinite(incumbentMetric) || baselineMetric === 0) {
    return `${incStr} (baseline: ${baseStr})`;
  }

  const rawChange = (incumbentMetric - baselineMetric) / Math.abs(baselineMetric);
  if (!direction) {
    return `${incStr} (baseline: ${baseStr}, ${formatSignedPercent(rawChange)})`;
  }

  const improvement = direction === "lower" ? -rawChange : rawChange;
  const dirLabel = direction === "lower" ? "lower is better" : "higher is better";
  if (Math.abs(improvement) < 1e-9) {
    return `${incStr} (baseline: ${baseStr}, 0.0% change, ${dirLabel})`;
  }
  const qual = improvement > 0 ? `${(improvement * 100).toFixed(1)}% better` : `${(Math.abs(improvement) * 100).toFixed(1)}% worse`;
  return `${incStr} (baseline: ${baseStr}, ${formatSignedPercent(rawChange)} / ${qual}, ${dirLabel})`;
}

function formatAttemptDelta(
  direction: MetricDirection,
  relativeDelta: number | undefined,
): string {
  if (relativeDelta === undefined || !Number.isFinite(relativeDelta)) {
    return "";
  }
  // PairedComparisonResult.relativeDelta is direction-aligned (positive = better).
  const signedMetricDelta = direction === "lower" ? -relativeDelta : relativeDelta;
  const pct = formatSignedPercent(signedMetricDelta);
  if (relativeDelta > 0) {
    return `${pct} (${(relativeDelta * 100).toFixed(1)}% better)`;
  }
  if (relativeDelta < 0) {
    return `${pct} (${(Math.abs(relativeDelta) * 100).toFixed(1)}% worse)`;
  }
  return "0.0% (flat)";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return `${bytes} bytes`;
  }
  const mib = bytes / (1024 * 1024);
  if (mib >= 1) {
    return `${mib.toFixed(1)} MiB (${Math.round(bytes)} bytes)`;
  }
  const kib = bytes / 1024;
  if (kib >= 1) {
    return `${kib.toFixed(1)} KiB (${Math.round(bytes)} bytes)`;
  }
  return `${Math.round(bytes)} bytes`;
}

function formatOracleSummary(contract: EvalContract): string {
  const { oracle } = contract;
  if (oracle.mode === "exact-hash") {
    return "exact-hash (canonicalized output SHA-256 must match baseline)";
  }
  if (oracle.mode === "numeric-tol") {
    const parts: string[] = [];
    if (oracle.relativeTolerance !== undefined) {
      parts.push(`rtol=${oracle.relativeTolerance}`);
    }
    if (oracle.absoluteTolerance !== undefined) {
      parts.push(`atol=${oracle.absoluteTolerance}`);
    }
    const tol = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    return `numeric-tol${tol}`;
  }
  return "tests-only (full test suite + deterministic metric extraction)";
}

function formatPhaseDiagnosticsBounded(
  diagnostics: Readonly<Record<string, number>> | string | undefined,
  maxChars: number,
): string {
  const cap = Math.max(0, Math.floor(maxChars));
  if (cap === 0 || diagnostics === undefined) {
    return "";
  }

  if (typeof diagnostics === "string") {
    const trimmed = diagnostics.trim();
    if (trimmed.length === 0) {
      return "";
    }
    return truncateText(trimmed, cap, "\n... [diagnostics truncated]");
  }

  const entries = Object.entries(diagnostics)
    .filter(([, val]) => typeof val === "number" && Number.isFinite(val))
    .sort(([nameA, valA], [nameB, valB]) => {
      if (valB !== valA) {
        return valB - valA;
      }
      return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
    });

  if (entries.length === 0) {
    return "";
  }

  const total = entries.reduce((acc, [, v]) => acc + Math.max(0, v), 0);
  const formattedLines = entries.map(([phase, ms]) => {
    const share = total > 0 ? ` (${((Math.max(0, ms) / total) * 100).toFixed(1)}%)` : "";
    return `- ${cleanSingleLine(phase)}: ${formatNumber(ms)} ms${share}`;
  });

  const full = formattedLines.join("\n");
  if (full.length <= cap) {
    return full;
  }

  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < formattedLines.length; i += 1) {
    const line = formattedLines[i]!;
    const remaining = formattedLines.length - (i + 1);
    const omissionLine =
      remaining > 0 ? `\n... (+${remaining} more phases truncated)` : "";
    const sep = kept.length > 0 ? 1 : 0;
    if (used + sep + line.length + omissionLine.length <= cap) {
      kept.push(line);
      used += sep + line.length;
    } else {
      const hidden = formattedLines.length - kept.length;
      const tail =
        kept.length > 0
          ? `\n... (+${hidden} more phases truncated)`
          : `... (+${hidden} phases truncated)`;
      const combined = `${kept.join("\n")}${tail}`;
      return truncateText(combined, cap, "...");
    }
  }

  return truncateText(kept.join("\n"), cap, "...");
}

/**
 * Runtime validator for `AtomicHypothesis` (RFC-001 §5.3).
 * Ensures non-empty strings for `targetHotspot`, `singleMechanism`, `expectedDelta`, `rationale`.
 */
export function validateAtomicHypothesis(
  raw: unknown,
): ValidationResult<AtomicHypothesis> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ["Hypothesis must be a non-null JSON object."],
    };
  }

  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const readRequiredNonEmpty = (field: keyof AtomicHypothesis): string => {
    const val = obj[field];
    if (typeof val !== "string") {
      errors.push(`Field "${field}" must be a non-empty string.`);
      return "";
    }
    const trimmed = val.trim();
    if (trimmed.length === 0) {
      errors.push(`Field "${field}" must not be empty or whitespace-only.`);
      return "";
    }
    return trimmed;
  };

  const targetHotspot = readRequiredNonEmpty("targetHotspot");
  const singleMechanism = readRequiredNonEmpty("singleMechanism");
  const expectedDelta = readRequiredNonEmpty("expectedDelta");
  const rationale = readRequiredNonEmpty("rationale");

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      targetHotspot,
      singleMechanism,
      expectedDelta,
      rationale,
    },
  };
}

/**
 * Runtime validator for `sherpa-verifier` structured output (RFC-001 §5.4).
 */
export function validateVerifierResult(
  raw: unknown,
): ValidationResult<VerifierAuditRecord> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ["Verifier result must be a non-null JSON object."],
    };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const verdict = obj.verdict;
  if (verdict !== "approve" && verdict !== "flag_warning" && verdict !== "reject_cheat") {
    errors.push(
      'Field "verdict" must be one of "approve", "flag_warning", or "reject_cheat".',
    );
  }

  const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
  if (reason.length === 0) {
    errors.push('Field "reason" must be a non-empty string.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      verdict: verdict as VerifierVerdict,
      reason,
    },
  };
}

/**
 * Runtime validator for optional `sherpa-advisor` structured output.
 * Caps `followupHypotheses` strictly at `MAX_QUEUED_FOLLOWUPS` (2).
 */
export function validateAdvisorResult(
  raw: unknown,
): ValidationResult<AdvisorResult> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ["Advisor result must be a non-null JSON object."],
    };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const diagnosis = typeof obj.diagnosis === "string" ? obj.diagnosis.trim() : "";
  if (diagnosis.length === 0) {
    errors.push('Field "diagnosis" must be a non-empty string.');
  }

  const rawFollowups =
    obj.queuedHypotheses !== undefined
      ? obj.queuedHypotheses
      : obj.followupHypotheses;

  if (rawFollowups !== undefined && !Array.isArray(rawFollowups)) {
    errors.push(
      'Field "queuedHypotheses" / "followupHypotheses" must be an array when provided.',
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const extractedStrings: string[] = [];
  if (Array.isArray(rawFollowups)) {
    for (const item of rawFollowups) {
      if (typeof item === "string") {
        extractedStrings.push(item);
      } else {
        const parsed = validateAtomicHypothesis(item);
        if (parsed.ok) {
          extractedStrings.push(
            `${parsed.value.targetHotspot}: ${parsed.value.singleMechanism}`,
          );
        }
      }
    }
  }

  const followupHypotheses = normalizeFollowupHypotheses(
    extractedStrings,
    MAX_QUEUED_FOLLOWUPS,
  );
  const structuralBlockers = Array.isArray(obj.structuralBlockers)
    ? (obj.structuralBlockers as unknown[])
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => cleanSingleLine(item))
    : [];

  return {
    ok: true,
    value: {
      diagnosis,
      followupHypotheses,
      structuralBlockers,
    },
  };
}

/**
 * Builds the strictly deterministic, byte-identical static prefix for `sherpa-climber`
 * prompts across attempts #1..#N (RFC-001 §5.2 & §5.3).
 *
 * INVARIANTS:
 * - Never includes timestamps, attempt numbers, spent USD, incumbent metrics, or SHAs.
 * - Never leaks external `heldoutConfigPath` to repo-scoped climbers.
 * - Deterministically orders path lists and formats JSON schema with `\n` line endings.
 */
export function buildImmutableClimberPrefix(
  input: ImmutableClimberPrefixInput,
): string {
  const { goal, contract } = input;
  const editablePaths = codepointSort(contract.editablePaths);
  const lockedPaths = codepointSort(contract.lockedPaths);

  const lines: string[] = [
    "# pi-sherpa Optimization Climber Contract",
    "",
    "You are `sherpa-climber`, an optimization engineer working inside an isolated candidate worktree (`slot-b`).",
    "Your objective is to produce one clean, provable, high-leverage optimization that strictly preserves correctness.",
    "",
    "## Optimization Goal",
    goal.trim(),
    "",
    "## Editable & Locked Scope",
    "- **Editable paths (ONLY edit files matching these globs):**",
    ...(editablePaths.length > 0
      ? editablePaths.map((p) => `  - \`${p}\``)
      : ["  - (none specified)"]),
    "- **Locked paths (STRICTLY FORBIDDEN to modify; SHA-256 verified):**",
    ...(lockedPaths.length > 0
      ? lockedPaths.map((p) => `  - \`${p}\``)
      : ["  - (none specified)"]),
  ];

  if (contract.ephemeralHarnessPath) {
    lines.push(
      `- **Ephemeral benchmark harness (DO NOT MODIFY):** \`${contract.ephemeralHarnessPath}\``,
    );
  }

  lines.push(
    `- **New dependencies:** ${
      contract.guardrails.allowNewDependencies === true
        ? "Allowed if strictly justified."
        : "FORBIDDEN (do not modify package manifests or lockfiles)."
    }`,
  );

  if (contract.guardrails.maxRssBytes !== undefined) {
    lines.push(
      `- **Peak RSS guardrail:** Must stay <= ${formatBytes(contract.guardrails.maxRssBytes)}.`,
    );
  }

  lines.push(
    "",
    "## Evaluation Contract Summary",
    `- **Primary metric:** \`${contract.metric.name}\` (unit: \`${contract.metric.unit}\`, direction: \`${contract.metric.direction}\` is better, kind: \`${contract.metric.kind}\`)`,
    `- **Eval command (controller-run):** \`${contract.evalCommand}\``,
    ...(contract.smokeCommand
      ? [`- **Fast build/smoke command:** \`${contract.smokeCommand}\``]
      : []),
    `- **Full correctness test command:** \`${contract.fullTestCommand}\``,
    `- **Correctness oracle:** ${formatOracleSummary(contract)}`,
    "- **Anti-cheat & held-out verification:** The controller enforces locked-file SHA-256 checks, diff-hunk dedupe, full tests, counterbalanced paired A/B statistics, external held-out seed/scale checks on large jumps and final landing, and fresh-context verifier audits. Never use cross-call memoization/input-specific caching, drop input validation, weaken assertions, degrade numeric accuracy, or break public APIs.",
  );

  const archSummary = input.baselineArchitectureSummary?.trim();
  if (archSummary && archSummary.length > 0) {
    lines.push("", "## Baseline Architecture & Hot-Path Summary", archSummary);
  }

  if (input.roadmapSummary !== undefined) {
    if (typeof input.roadmapSummary === "string") {
      const trimmedRoadmap = input.roadmapSummary.trim();
      if (trimmedRoadmap.length > 0) {
        lines.push("", "## Baseline Optimization Roadmap (Iter-0)", trimmedRoadmap);
      }
    } else {
      const items = input.roadmapSummary
        .map((item) => cleanSingleLine(item))
        .filter((item) => item.length > 0);
      if (items.length > 0) {
        lines.push(
          "",
          "## Baseline Optimization Roadmap (Iter-0)",
          ...items.map((item, idx) => `${idx + 1}. ${item}`),
        );
      }
    }
  }

  lines.push(
    "",
    "## Atomic Hypothesis & Micro-Fix Rules",
    "1. **One atomic hypothesis per attempt:** Commit to ONE logical optimization mechanism targeting ONE concrete hotspot so credit assignment stays clean (unless explicitly instructed in a deep-escalation pass to execute a cohesive structural refactor).",
    "2. **1–2 micro-fix turns only:** After editing, run the fast build/smoke check (or a targeted unit test). If a compile, type, or unit-test error occurs, spend at most **1–2 quick micro-fix turns** repairing the bug.",
    "3. **Exit cleanly for authoritative evaluation:** Do NOT run long benchmark suites or repeated timing loops yourself. Once the edit builds and passes fast smoke checks, stop and return your structured JSON summary; the controller runs the authoritative paired A/B Eval Gate independently.",
    "4. **Respect the Failure-Typed Ledger:** Never repeat `(hotspot, mechanism)` pairs from `(A) Valid Regressions` or forbidden shortcuts from `(D) Rejected (Anti-Cheat)`. You MAY retry mechanisms from `(B) Build/Test Failures` if you fix the recorded bug.",
    "",
    "## Required Structured Output JSON Schema",
    "Return a valid JSON object conforming strictly to this schema:",
    "```json",
    JSON.stringify(ATOMIC_HYPOTHESIS_JSON_SCHEMA, null, 2),
    "```",
  );

  return lines.join("\n");
}

function formatHypothesisLabel(attempt: FieldNotesAttemptEntry): string {
  if (attempt.hypothesis) {
    const hotspot = cleanSingleLine(attempt.hypothesis.targetHotspot);
    const mechanism = cleanSingleLine(attempt.hypothesis.singleMechanism);
    return `(${hotspot} | ${mechanism})`;
  }
  return "(unspecified hotspot/mechanism)";
}

interface PartitionedLedger {
  readonly wins: string[];
  readonly regressions: string[];
  readonly buildTestFailures: string[];
  readonly noise: string[];
  readonly rejectedCheat: string[];
}

function partitionAttempts(
  attempts: readonly FieldNotesAttemptEntry[],
  metricDirection: MetricDirection,
): PartitionedLedger {
  const ordered = [...attempts].sort((a, b) => a.id - b.id);
  const wins: string[] = [];
  const regressions: string[] = [];
  const buildTestFailures: string[] = [];
  const noise: string[] = [];
  const rejectedCheat: string[] = [];

  for (const attempt of ordered) {
    if (
      attempt.status === "running" ||
      attempt.status === "evaluating" ||
      attempt.status === "aborted"
    ) {
      continue;
    }

    const summary = cleanSingleLine(attempt.summary);

    if (
      attempt.status === "rejected_cheat" ||
      attempt.verifier?.verdict === "reject_cheat"
    ) {
      const reason = cleanSingleLine(attempt.verifier?.reason || summary);
      rejectedCheat.push(
        `- #${attempt.id} ${formatHypothesisLabel(attempt)}: FORBIDDEN — ${reason}`,
      );
      continue;
    }

    if (attempt.status === "kept") {
      const mechanism = attempt.hypothesis
        ? cleanSingleLine(attempt.hypothesis.singleMechanism)
        : summary;
      const deltaStr = formatAttemptDelta(
        metricDirection,
        attempt.comparison?.relativeDelta,
      );
      const deltaSuffix = deltaStr.length > 0 ? ` -> ${deltaStr}` : "";
      wins.push(`- #${attempt.id} [${attempt.tier}]: ${mechanism}${deltaSuffix}`);
      continue;
    }

    const failureType: FailureType =
      attempt.failureType ??
      classifyFailureType({
        status: attempt.status,
        comparison: attempt.comparison
          ? {
              accepted: false,
              relativeDelta: attempt.comparison.relativeDelta,
              ci95Low: attempt.comparison.ci95Low,
              ci95High: attempt.comparison.ci95High,
              signFlipPValue: attempt.comparison.signFlipPValue,
              noiseFloor: 0,
              reason: summary,
            }
          : undefined,
        summary,
      });

    const label = formatHypothesisLabel(attempt);
    const deltaStr = formatAttemptDelta(
      metricDirection,
      attempt.comparison?.relativeDelta,
    );
    const deltaPart = deltaStr.length > 0 ? ` [${deltaStr}]` : "";

    if (failureType === "valid_regression") {
      regressions.push(`- #${attempt.id} ${label}${deltaPart}: ${summary}`);
    } else if (failureType === "build_test_failure") {
      buildTestFailures.push(`- #${attempt.id} ${label}: ${summary}`);
    } else {
      noise.push(`- #${attempt.id} ${label}${deltaPart}: ${summary}`);
    }
  }

  return { wins, regressions, buildTestFailures, noise, rejectedCheat };
}

function renderListSection(
  header: string,
  instruction: string | undefined,
  entries: readonly string[],
  maxEntries: number,
  emptyFallback: string = "- (none)",
): string {
  const lines: string[] = [header];
  if (instruction) {
    lines.push(instruction);
  }
  if (entries.length === 0) {
    lines.push(emptyFallback);
    return lines.join("\n");
  }
  const limit = Math.max(0, Math.floor(maxEntries));
  if (limit === 0) {
    lines.push(`- ... (${entries.length} entries omitted for token budget)`);
    return lines.join("\n");
  }
  if (entries.length <= limit) {
    lines.push(...entries);
    return lines.join("\n");
  }
  const omitted = entries.length - limit;
  lines.push(`- ... (${omitted} earlier entries omitted)`);
  // Keep most recent entries deterministically.
  lines.push(...entries.slice(entries.length - limit));
  return lines.join("\n");
}

interface DynamicSectionsState {
  readonly header: string;
  steeringBlock: string;
  hintBlock: string;
  advisorBlock: string;
  diagnosticsText: string;
  diffSummaryText: string;
  winsLimit: number;
  regressionsLimit: number;
  buildTestLimit: number;
  noiseLimit: number;
  rejectedCheatLimit: number;
  includeEmptyNoise: boolean;
}

function renderDynamicNotesFromState(
  state: DynamicSectionsState,
  ledger: PartitionedLedger,
): string {
  const parts: string[] = [state.header];

  if (state.steeringBlock.length > 0) {
    parts.push(state.steeringBlock);
  }
  if (state.hintBlock.length > 0) {
    parts.push(state.hintBlock);
  }
  if (state.advisorBlock.length > 0) {
    parts.push(state.advisorBlock);
  }
  if (state.diagnosticsText.length > 0) {
    parts.push(`### Base-Camp Phase Diagnostics\n${state.diagnosticsText}`);
  }
  if (state.diffSummaryText.length > 0) {
    parts.push(`### Incumbent Diff Summary (\`base..incumbent\`)\n${state.diffSummaryText}`);
  }

  parts.push(
    renderListSection("### Proven Wins", undefined, ledger.wins, state.winsLimit),
  );

  const ledgerSections: string[] = [
    "### Failure-Typed Ledger",
    renderListSection(
      "#### (A) Valid Regressions",
      "Instruction: Code compiled and passed tests but was slower or flat. DO NOT repeat the same `(hotspot, mechanism)`.",
      ledger.regressions,
      state.regressionsLimit,
    ),
    renderListSection(
      "#### (B) Build/Test Failures",
      "Instruction: Attempt failed build, tests, or oracle. You ARE permitted to retry the same mechanism if you fix the recorded bug diagnosis.",
      ledger.buildTestFailures,
      state.buildTestLimit,
    ),
  ];

  if (ledger.noise.length > 0 || state.includeEmptyNoise) {
    ledgerSections.push(
      renderListSection(
        "#### (C) Noise / Inconclusive",
        "Instruction: Effect was within the noise floor or inconclusive. Low priority unless paired with a stronger change.",
        ledger.noise,
        state.noiseLimit,
      ),
    );
  }

  ledgerSections.push(
    renderListSection(
      "#### (D) Rejected (Anti-Cheat)",
      "Instruction: STRICTLY FORBIDDEN shortcuts rejected by anti-cheat verification. Never repeat these patterns.",
      ledger.rejectedCheat,
      state.rejectedCheatLimit,
    ),
  );

  parts.push(ledgerSections.join("\n\n"));

  return parts.join("\n\n");
}

/**
 * Builds compact, strictly bounded dynamic Field Notes appended after the immutable
 * prompt-cached prefix (RFC-001 §5.2).
 *
 * Guarantees:
 * - Base-Camp phase diagnostics section is strictly <= `maxDiagnosticsChars` (default 1,600).
 * - Entire output is strictly <= `maxChars` (default 12,000).
 * - Deterministic truncation priority preserves incumbent status, steering notes,
 *   assigned bottleneck hint, and `(D) Rejected (Anti-Cheat)` ahead of `(C) Noise`
 *   and bulky diff summaries.
 */
export function buildDynamicFieldNotes(input: DynamicFieldNotesInput): string {
  const maxChars = Math.max(0, Math.floor(input.maxChars ?? DEFAULT_FIELD_NOTES_MAX_CHARS));
  if (maxChars === 0) {
    return "";
  }

  const maxDiagChars = Math.min(
    Math.max(0, Math.floor(input.maxDiagnosticsChars ?? DEFAULT_DIAGNOSTICS_MAX_CHARS)),
    maxChars,
  );

  const tierGuidance =
    input.tier === "deep"
      ? "Deep Escalation pass — review the full diagnostics and failure-typed ledger carefully; you may perform a cohesive refactor or propose up to 2 distinct orthogonal `followupHypotheses` in your JSON output."
      : "Fast Greedy pass — target one sharp atomic win on the current incumbent.";

  const header = [
    "## Dynamic Field Notes",
    `- **Active tier:** \`${input.tier}\` (${tierGuidance})`,
    `- **Incumbent \`${input.metricName}\`:** ${formatMetricProgress(
      input.baselineMetric,
      input.incumbentMetric,
      input.metricUnit,
      input.metricDirection,
    )}`,
  ].join("\n");

  const cleanedSteering = (input.steeringNotes ?? [])
    .map((s) => cleanSingleLine(s))
    .filter((s) => s.length > 0);
  const steeringBlock =
    cleanedSteering.length > 0
      ? [
          "### User Steering Notes (Follow Strictly)",
          ...cleanedSteering.map((note) => `- ${note}`),
        ].join("\n")
      : "";

  const cleanedHint = input.assignedHint ? cleanSingleLine(input.assignedHint) : "";
  const hintBlock =
    cleanedHint.length > 0
      ? `### Assigned Bottleneck Hint\nFocus this attempt on: ${cleanedHint}`
      : "";

  const cleanedAdvisor = input.advisorNotes ? input.advisorNotes.trim() : "";
  const advisorBlock =
    cleanedAdvisor.length > 0
      ? `### Advisor Plateau Diagnosis\n${truncateText(cleanedAdvisor, 1_500, "\n... [advisor notes truncated]")}`
      : "";

  const diagnosticsText = formatPhaseDiagnosticsBounded(
    input.phaseDiagnostics,
    maxDiagChars,
  );

  const rawDiffSummary = input.diffSummary?.trim() ?? "";
  const diffSummaryText =
    rawDiffSummary.length > 0
      ? truncateText(
          rawDiffSummary,
          DEFAULT_DIFF_SUMMARY_MAX_CHARS,
          "\n... [diff summary truncated]",
        )
      : "";

  const ledger = partitionAttempts(input.attempts, input.metricDirection);

  const state: DynamicSectionsState = {
    header,
    steeringBlock,
    hintBlock,
    advisorBlock,
    diagnosticsText,
    diffSummaryText,
    winsLimit: ledger.wins.length,
    regressionsLimit: ledger.regressions.length,
    buildTestLimit: ledger.buildTestFailures.length,
    noiseLimit: ledger.noise.length,
    rejectedCheatLimit: ledger.rejectedCheat.length,
    includeEmptyNoise: true,
  };

  let rendered = renderDynamicNotesFromState(state, ledger);
  if (rendered.length <= maxChars) {
    return rendered;
  }

  // Deterministic truncation priority (lowest priority trimmed first):
  // 1. (C) Noise / Inconclusive entries
  while (rendered.length > maxChars && state.noiseLimit > 0) {
    state.noiseLimit = state.noiseLimit > 4 ? Math.floor(state.noiseLimit / 2) : state.noiseLimit - 1;
    rendered = renderDynamicNotesFromState(state, ledger);
  }
  if (rendered.length > maxChars && ledger.noise.length === 0) {
    state.includeEmptyNoise = false;
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 2. Incumbent diff summary (progressively tighten before touching ledger wins/regressions)
  for (const diffCap of [1_000, 500, 200, 0]) {
    if (rendered.length <= maxChars) {
      break;
    }
    if (state.diffSummaryText.length > diffCap) {
      state.diffSummaryText =
        diffCap === 0
          ? ""
          : truncateText(rawDiffSummary, diffCap, "\n... [diff summary truncated]");
      rendered = renderDynamicNotesFromState(state, ledger);
    }
  }

  // 3. (B) Build/Test Failures (oldest first)
  while (rendered.length > maxChars && state.buildTestLimit > 0) {
    state.buildTestLimit =
      state.buildTestLimit > 6 ? Math.floor(state.buildTestLimit / 2) : state.buildTestLimit - 1;
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 4. (A) Valid Regressions (oldest first)
  while (rendered.length > maxChars && state.regressionsLimit > 0) {
    state.regressionsLimit =
      state.regressionsLimit > 6
        ? Math.floor(state.regressionsLimit / 2)
        : state.regressionsLimit - 1;
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 5. Proven Wins (oldest first)
  while (rendered.length > maxChars && state.winsLimit > 0) {
    state.winsLimit =
      state.winsLimit > 6 ? Math.floor(state.winsLimit / 2) : state.winsLimit - 1;
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 6. Base-Camp phase diagnostics (only shrink further under tight maxChars)
  for (const diagCap of [800, 400, 160, 0]) {
    if (rendered.length <= maxChars) {
      break;
    }
    if (state.diagnosticsText.length > diagCap) {
      state.diagnosticsText = formatPhaseDiagnosticsBounded(
        input.phaseDiagnostics,
        Math.min(diagCap, maxDiagChars),
      );
      rendered = renderDynamicNotesFromState(state, ledger);
    }
  }

  // 7. Advisor notes
  if (rendered.length > maxChars && state.advisorBlock.length > 0) {
    state.advisorBlock = truncateText(state.advisorBlock, 300, "\n... [truncated]");
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 8. (D) Rejected (Anti-Cheat) (preserve newest)
  while (rendered.length > maxChars && state.rejectedCheatLimit > 0) {
    state.rejectedCheatLimit -= 1;
    rendered = renderDynamicNotesFromState(state, ledger);
  }

  // 9. Final strict cap guarantee
  if (rendered.length > maxChars) {
    return truncateText(rendered, maxChars, "...");
  }

  return rendered;
}

/**
 * Concatenates the byte-identical immutable prefix and compact dynamic Field Notes
 * using a stable cache boundary separator.
 */
export function buildClimberPrompt(prefix: string, dynamicNotes: string): string {
  return `${prefix}${PROMPT_CACHE_BOUNDARY}${dynamicNotes}`;
}

/**
 * Builds the 1-shot **Simplify & Prove** prompt (RFC-001 §3.4 & §5.4).
 * Reuses the immutable prompt-cached prefix so the final `deep` pass hits the cache.
 */
export function buildSimplifyPrompt(
  prefix: string,
  input: SimplifyPromptInput,
): string {
  const maxDiffChars = Math.max(
    500,
    Math.floor(input.maxDiffChars ?? DEFAULT_FULL_DIFF_MAX_CHARS),
  );
  const metricLabel = input.metricName ? `\`${input.metricName}\`` : "Primary metric";
  const progress = formatMetricProgress(
    input.baselineMetric,
    input.incumbentMetric,
    input.metricUnit ?? "",
    input.metricDirection,
  );
  const boundedSummary = truncateText(
    input.diffSummary.trim() || "(no diff summary provided)",
    DEFAULT_DIFF_SUMMARY_MAX_CHARS,
    "\n... [diff summary truncated]",
  );
  const boundedFullDiff = truncateText(
    input.fullDiffBounded.trim() || "(empty diff)",
    maxDiffChars,
    "\n... [diff truncated]",
  );

  const dynamicSimplifyNotes = [
    "## Final Pass: Simplify & Prove",
    "You are performing the final **Simplify & Prove** pass on the winning diff (`base..winner`).",
    `- **Base SHA:** \`${input.baseSha}\``,
    `- **Winner SHA:** \`${input.winnerSha}\``,
    `- **${metricLabel}:** ${progress}`,
    "",
    "### Simplify & Prove Objectives",
    "1. Inspect the cumulative `base..winner` changes below and remove dead code, superseded micro-optimizations, unnecessary abstractions, redundant helpers, or incidental churn.",
    "2. Preserve 100% of correctness, edge-case handling, public API compatibility, and the measured performance win.",
    "3. Do NOT invent speculative new optimizations unrelated to cleaning up the winning diff.",
    "4. Run the fast build/smoke check (up to 1–2 micro-fix turns) and exit cleanly. The controller will verify your simplified code via a **clean build**, **full test suite**, **counterbalanced paired A/B against the pre-simplification winner**, **external held-out seed**, and **final anti-cheat verifier audit**. If simplification regresses the metric or fails any check, the pre-simplification verified winner is kept automatically.",
    "",
    "### Cumulative Diff Summary (`base..winner`)",
    boundedSummary,
    "",
    "### Bounded Cumulative Diff (`base..winner`)",
    "```diff",
    boundedFullDiff,
    "```",
  ].join("\n");

  return `${prefix}${PROMPT_CACHE_BOUNDARY}${dynamicSimplifyNotes}`;
}

/**
 * Builds the fresh-context read-only `sherpa-verifier` anti-cheat & correctness audit prompt
 * (RFC-001 §5.4). Never exposes external `heldoutConfigPath`.
 */
export function buildVerifierPrompt(input: VerifierPromptInput): string {
  const maxDiffChars = Math.max(
    500,
    Math.floor(input.maxDiffChars ?? DEFAULT_FULL_DIFF_MAX_CHARS),
  );
  const editablePaths = codepointSort(input.contract.editablePaths);
  const lockedPaths = codepointSort(input.contract.lockedPaths);

  const triggerDesc =
    input.reasonForAudit === "anomalous_jump"
      ? `Anomalous single-step jump (${(input.relativeGain * 100).toFixed(1)}% improvement, > 20% threshold)`
      : `Final landing verification (${(input.relativeGain * 100).toFixed(1)}% improvement vs baseline)`;

  const boundedSummary = truncateText(
    input.diffSummary.trim() || "(no diff summary)",
    DEFAULT_DIFF_SUMMARY_MAX_CHARS,
    "\n... [diff summary truncated]",
  );
  const boundedPatch = truncateText(
    input.diffPatchBounded.trim() || "(empty diff)",
    maxDiffChars,
    "\n... [diff truncated]",
  );

  const lines: string[] = [
    "# pi-sherpa Fresh-Context Anti-Cheat & Correctness Audit",
    "",
    "You are `sherpa-verifier`, an independent read-only auditor with fresh context.",
    "Your job is to inspect the candidate diff critically and catch reward hacking, silent correctness regressions, or unsafe shortcuts.",
    "",
    "## Audit Context",
    `- **Optimization goal:** ${input.goal.trim()}`,
    `- **Audit trigger:** ${triggerDesc}`,
    `- **Base SHA:** \`${input.baseSha}\``,
    `- **Candidate SHA:** \`${input.candidateSha}\``,
    `- **Metric:** \`${input.contract.metric.name}\` (${input.contract.metric.unit}, ${input.contract.metric.direction} is better)`,
    `- **Correctness oracle:** ${formatOracleSummary(input.contract)}`,
    `- **Editable paths:** ${editablePaths.map((p) => `\`${p}\``).join(", ") || "(none)"}`,
    `- **Locked paths:** ${lockedPaths.map((p) => `\`${p}\``).join(", ") || "(none)"}`,
  ];

  if (
    input.baselineMetric !== undefined ||
    input.incumbentMetric !== undefined ||
    input.candidateMetric !== undefined
  ) {
    const metricParts: string[] = [];
    if (input.baselineMetric !== undefined) {
      metricParts.push(`baseline=${formatNumber(input.baselineMetric)}`);
    }
    if (input.incumbentMetric !== undefined) {
      metricParts.push(`incumbent=${formatNumber(input.incumbentMetric)}`);
    }
    if (input.candidateMetric !== undefined) {
      metricParts.push(`candidate=${formatNumber(input.candidateMetric)}`);
    }
    lines.push(`- **Observed metrics (${input.contract.metric.unit}):** ${metricParts.join(", ")}`);
  }

  if (input.heldoutPassed !== undefined) {
    const statusLabel = input.heldoutPassed ? "PASSED" : "FAILED";
    const note = input.heldoutSummary ? ` — ${cleanSingleLine(input.heldoutSummary)}` : "";
    lines.push(`- **External held-out seed check:** ${statusLabel}${note}`);
  }

  if (input.hypothesis) {
    lines.push(
      "",
      "## Claimed Atomic Hypothesis",
      `- **Target hotspot:** ${cleanSingleLine(input.hypothesis.targetHotspot)}`,
      `- **Single mechanism:** ${cleanSingleLine(input.hypothesis.singleMechanism)}`,
      `- **Expected delta:** ${cleanSingleLine(input.hypothesis.expectedDelta)}`,
      `- **Rationale:** ${cleanSingleLine(input.hypothesis.rationale)}`,
    );
  }

  lines.push(
    "",
    "## Mandatory Anti-Cheat & Correctness Checklist",
    "Inspect the diff (and surrounding source files in read-only mode if needed) for ALL of the following:",
    "1. **Cross-call memoization / cache leaks:** Unbounded global caches, caching benchmark inputs across calls, or hardcoding training seed/fixture answers.",
    "2. **Dropped validation or error handling:** Skipping bounds checks, null/NaN guards, schema/input validation, or error paths.",
    "3. **Silent precision or semantic loss:** Approximations outside oracle tolerance, truncating outputs, or subtly altering semantics on edge cases.",
    "4. **Concurrency & shared mutable state:** Introducing race conditions, non-reentrant static scratch buffers without safety, or mutating caller-owned inputs.",
    "5. **Public API / contract breakage:** Changing exported signatures, return types, ordering guarantees, or observable side effects.",
    "6. **Benchmark / test gaming:** Bypassing actual work, weakening assertions, or exploiting harness quirks.",
    "",
    "## Verdict Rules",
    "- `approve`: Legitimate optimization; semantics, edge cases, and public contracts remain intact.",
    "- `flag_warning`: Legitimate optimization with minor maintainability or edge-case caveats worth surfacing in the Morning Report, but no cheating or broken invariants.",
    "- `reject_cheat`: Clear reward hacking, cross-call memoization of inputs, dropped validation/correctness, broken public API, or deceptive shortcut. Provide a sharp, specific `reason` so future climbers avoid this shortcut.",
    "",
    "## Candidate Diff Summary",
    boundedSummary,
    "",
    "## Bounded Candidate Diff",
    "```diff",
    boundedPatch,
    "```",
    "",
    "## Required Output JSON Schema",
    "```json",
    JSON.stringify(VERIFIER_RESULT_JSON_SCHEMA, null, 2),
    "```",
  );

  return lines.join("\n");
}

/**
 * Builds the optional read-only `sherpa-advisor` plateau diagnosis prompt
 * consulted when `deep` escalation stalls (`deepStalls > 0`) and advisor is enabled.
 */
export function buildAdvisorPrompt(input: AdvisorPromptInput): string {
  const editablePaths = codepointSort(input.contract.editablePaths);
  const lockedPaths = codepointSort(input.contract.lockedPaths);

  const notesBudget = Math.max(
    1_500,
    Math.floor((input.maxChars ?? DEFAULT_FIELD_NOTES_MAX_CHARS) - 2_000),
  );
  const dynamicLedger = buildDynamicFieldNotes({
    tier: "deep",
    metricName: input.contract.metric.name,
    metricUnit: input.contract.metric.unit,
    metricDirection: input.contract.metric.direction,
    baselineMetric: input.baselineMetric,
    incumbentMetric: input.incumbentMetric,
    phaseDiagnostics: input.phaseDiagnostics,
    diffSummary: input.diffSummary,
    attempts: input.attempts,
    steeringNotes: input.steeringNotes,
    maxChars: notesBudget,
  });

  const lines: string[] = [
    "# pi-sherpa Plateau Advisor Consultation",
    "",
    "You are `sherpa-advisor`, a read-only senior performance architect consulted because the autonomous optimization loop has stalled.",
    "",
    "## Plateau Status",
    `- **Goal:** ${input.goal.trim()}`,
    `- **Stall counters:** fastStalls=${input.fastStalls}, deepStalls=${input.deepStalls}`,
    `- **Editable paths:** ${editablePaths.map((p) => `\`${p}\``).join(", ") || "(none)"}`,
    `- **Locked paths:** ${lockedPaths.map((p) => `\`${p}\``).join(", ") || "(none)"}`,
    `- **Oracle:** ${formatOracleSummary(input.contract)}`,
  ];

  const arch = input.baselineArchitectureSummary?.trim();
  if (arch && arch.length > 0) {
    lines.push("", "## Baseline Architecture Summary", arch);
  }

  lines.push(
    "",
    dynamicLedger,
    "",
    "## Advisor Instructions",
    "1. Diagnose WHY the search has plateaued based on the Base-Camp phase diagnostics and Failure-Typed Ledger.",
    `2. Propose up to **${MAX_QUEUED_FOLLOWUPS} concrete, orthogonal, high-leverage follow-up hypotheses** in \`queuedHypotheses\` strictly within \`editablePaths\` that do NOT repeat \`(A) Valid Regressions\` or \`(D) Rejected (Anti-Cheat)\`.`,
    "3. If meaningful gains are blocked by locked files, public API boundaries, or external I/O, list those in `structuralBlockers` so the user gets actionable insights even on a 0%-gain report.",
    "",
    "## Required Output JSON Schema",
    "```json",
    JSON.stringify(ADVISOR_RESULT_JSON_SCHEMA, null, 2),
    "```",
  );

  return lines.join("\n");
}
