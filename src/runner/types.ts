import type {
  AtomicHypothesis,
  MetricDirection,
  MetricKind,
  OracleMode,
} from "../types.ts";

// ---------------------------------------------------------------------------
// Roles, Thinking Levels & Tool Budgets
// ---------------------------------------------------------------------------

export const SHERPA_ROLES = Object.freeze([
  "sherpa-scout",
  "sherpa-climber",
  "sherpa-verifier",
  "sherpa-advisor",
] as const);

export type SherpaRole = (typeof SHERPA_ROLES)[number];

export type SherpaReadOnlyRole = Exclude<SherpaRole, "sherpa-climber">;

export const VALID_THINKING_LEVELS = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);

export type ThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];

export interface ToolBudget {
  readonly soft?: number;
  readonly hard: number;
  readonly block?: readonly string[] | "*";
}

/**
 * Default tool budgets applied ONLY to read-only roles (RFC-001 §6.1, §6.2).
 * Writer role `sherpa-climber` MUST NEVER receive a `toolBudget`.
 */
export const DEFAULT_READ_ONLY_TOOL_BUDGETS: Readonly<
  Record<SherpaReadOnlyRole, ToolBudget>
> = Object.freeze({
  "sherpa-scout": Object.freeze({ soft: 20, hard: 25 }),
  "sherpa-verifier": Object.freeze({ soft: 15, hard: 20 }),
  "sherpa-advisor": Object.freeze({ soft: 15, hard: 20 }),
});

/** Maximum UTF-8 byte length accepted by `pi-subagents` for structured output schemas. */
export const MAX_STRUCTURED_SCHEMA_BYTES = 64 * 1024;

export type JsonSchemaObject = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------------------
// Minimal Pi Event Bus Interface (zero runtime dependency on Pi package)
// ---------------------------------------------------------------------------

export interface PiEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface PiLike {
  readonly events: PiEventBus;
}

// ---------------------------------------------------------------------------
// Subagent Invocation, Streaming Updates & Results
// ---------------------------------------------------------------------------

export interface SubagentUpdate {
  readonly role: SherpaRole;
  readonly requestId: string;
  readonly runId?: string;
  readonly currentTool?: string;
  readonly currentToolArgs?: string;
  readonly currentAction?: string;
  readonly recentOutput?: string;
  readonly toolCount?: number;
  readonly durationMs?: number;
  readonly tokens?: number;
  readonly modelUsed?: string;
  readonly timestampMs: number;
}

export interface SubagentInvocation {
  readonly role: SherpaRole;
  readonly cwd: string;
  readonly prompt: string;
  /** Model spec (`"provider/model"` or `"provider/model:thinking"`). */
  readonly model?: string;
  /** Explicit thinking level override. */
  readonly thinking?: ThinkingLevel;
  readonly timeoutMs: number;
  /** Controller-side stall watchdog timeout (ms); resets on every streaming `:update`. */
  readonly stallTimeoutMs?: number;
  /**
   * Optional tool budget override for read-only roles.
   * SAFETY GUARD (RFC-001 §6.1): NEVER passed to writer role `sherpa-climber`
   * (enforced programmatically — stripped before delegation dispatch).
   */
  readonly toolBudget?: ToolBudget;
  /** Plain JSON Schema object (`<= 64 KiB`) for `pi-subagents` structured output mode. */
  readonly structuredSchema?: JsonSchemaObject;
  readonly signal?: AbortSignal;
  readonly onUpdate?: (update: SubagentUpdate) => void;
  /** Optional delegation correlation IDs (auto-generated when omitted). */
  readonly ownerRunId?: string;
  readonly nodeId?: string;
  readonly requestId?: string;
}

export interface SubagentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd: number;
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
}

export interface SubagentResult<T = unknown> {
  readonly ok: boolean;
  readonly outputText: string;
  readonly structured?: T;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly aborted: boolean;
  readonly stalled: boolean;
  readonly error?: string;
  readonly modelUsed?: string;
  readonly thinkingUsed?: string;
  readonly usage?: SubagentUsage;
}

export interface SherpaRunner {
  readonly name: string;
  run<T = unknown>(invocation: SubagentInvocation): Promise<SubagentResult<T>>;
  dispose?(): void;
}

// ---------------------------------------------------------------------------
// Typed Structured Output Contracts
// ---------------------------------------------------------------------------

/** Structured output returned by `sherpa-climber` (RFC-001 §5.3). */
export interface ClimberOutput extends AtomicHypothesis {
  readonly notes?: string;
  readonly microFixTurnsUsed?: number;
  readonly followupHypotheses?: readonly string[];
}

export type VerifierVerdict = "approve" | "flag_warning" | "reject_cheat";

/** Structured output returned by `sherpa-verifier` (RFC-001 §5.4). */
export interface VerifierOutput {
  readonly verdict: VerifierVerdict;
  readonly reason: string;
  readonly findings?: readonly string[];
}

export interface ScoutCandidateTarget {
  readonly id: string;
  readonly label: string;
  readonly evalCommand?: string;
  readonly baselineSummary?: string;
  readonly metricName?: string;
  readonly unit?: string;
  readonly direction?: MetricDirection;
  readonly kind?: MetricKind;
}

export interface ScoutMetricRecommendation {
  readonly name: string;
  readonly unit: string;
  readonly direction: MetricDirection;
  readonly kind: MetricKind;
  readonly extractMode: "metric_line" | "wall_clock_ms" | "regex";
  readonly extractRegex?: string;
}

export interface ScoutOracleRecommendation {
  readonly mode: OracleMode;
  readonly rationale: string;
  readonly relativeTolerance?: number;
  readonly absoluteTolerance?: number;
}

/** Structured output returned by `sherpa-scout` (RFC-001 §3.2, §6.2). */
export interface ScoutOutput {
  readonly summary: string;
  readonly ambiguous?: boolean;
  readonly candidateTargets?: readonly ScoutCandidateTarget[];
  readonly evalCommand?: string;
  readonly smokeCommand?: string;
  readonly fullTestCommand?: string;
  readonly ephemeralHarnessPath?: string;
  readonly metric?: ScoutMetricRecommendation;
  readonly oracleRecommendation?: ScoutOracleRecommendation;
  readonly editablePaths?: readonly string[];
  readonly lockedPaths?: readonly string[];
  readonly roadmap?: readonly string[];
  readonly risks?: readonly string[];
}

export type AdvisorConfidence = "high" | "medium" | "low";

/** Structured output returned by `sherpa-advisor` (RFC-001 §5.1, §6.2). */
export interface AdvisorOutput {
  readonly diagnosis: string;
  readonly rootCause?: string;
  readonly queuedHypotheses?: readonly AtomicHypothesis[];
  readonly structuralBlockers?: readonly string[];
  readonly recommendations?: readonly string[];
  readonly confidence?: AdvisorConfidence;
}

// ---------------------------------------------------------------------------
// JSON Schema Definitions (plain JSON Schema objects, <= 64 KiB)
// ---------------------------------------------------------------------------

const ATOMIC_HYPOTHESIS_PROPERTIES = Object.freeze({
  targetHotspot: Object.freeze({ type: "string", minLength: 1 }),
  singleMechanism: Object.freeze({ type: "string", minLength: 1 }),
  expectedDelta: Object.freeze({ type: "string", minLength: 1 }),
  rationale: Object.freeze({ type: "string", minLength: 1 }),
});

const ATOMIC_HYPOTHESIS_SCHEMA: JsonSchemaObject = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["targetHotspot", "singleMechanism", "expectedDelta", "rationale"],
  properties: ATOMIC_HYPOTHESIS_PROPERTIES,
});

export const CLIMBER_OUTPUT_SCHEMA: JsonSchemaObject = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["targetHotspot", "singleMechanism", "expectedDelta", "rationale"],
  properties: Object.freeze({
    ...ATOMIC_HYPOTHESIS_PROPERTIES,
    notes: Object.freeze({ type: "string" }),
    microFixTurnsUsed: Object.freeze({
      type: "integer",
      minimum: 0,
      maximum: 5,
    }),
    followupHypotheses: Object.freeze({
      type: "array",
      maxItems: 2,
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
  }),
});

export const VERIFIER_OUTPUT_SCHEMA: JsonSchemaObject = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reason"],
  properties: Object.freeze({
    verdict: Object.freeze({
      type: "string",
      enum: ["approve", "flag_warning", "reject_cheat"],
    }),
    reason: Object.freeze({ type: "string", minLength: 1 }),
    findings: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
  }),
});

export const SCOUT_OUTPUT_SCHEMA: JsonSchemaObject = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["summary"],
  properties: Object.freeze({
    summary: Object.freeze({ type: "string", minLength: 1 }),
    ambiguous: Object.freeze({ type: "boolean" }),
    candidateTargets: Object.freeze({
      type: "array",
      items: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: ["id", "label"],
        properties: Object.freeze({
          id: Object.freeze({ type: "string", minLength: 1 }),
          label: Object.freeze({ type: "string", minLength: 1 }),
          evalCommand: Object.freeze({ type: "string", minLength: 1 }),
          baselineSummary: Object.freeze({ type: "string", minLength: 1 }),
          metricName: Object.freeze({ type: "string", minLength: 1 }),
          unit: Object.freeze({ type: "string", minLength: 1 }),
          direction: Object.freeze({
            type: "string",
            enum: ["lower", "higher"],
          }),
          kind: Object.freeze({
            type: "string",
            enum: ["hardware_sensitive", "deterministic"],
          }),
        }),
      }),
    }),
    evalCommand: Object.freeze({ type: "string", minLength: 1 }),
    smokeCommand: Object.freeze({ type: "string", minLength: 1 }),
    fullTestCommand: Object.freeze({ type: "string", minLength: 1 }),
    ephemeralHarnessPath: Object.freeze({ type: "string", minLength: 1 }),
    metric: Object.freeze({
      type: "object",
      additionalProperties: false,
      required: ["name", "unit", "direction", "kind", "extractMode"],
      properties: Object.freeze({
        name: Object.freeze({ type: "string", minLength: 1 }),
        unit: Object.freeze({ type: "string", minLength: 1 }),
        direction: Object.freeze({ type: "string", enum: ["lower", "higher"] }),
        kind: Object.freeze({
          type: "string",
          enum: ["hardware_sensitive", "deterministic"],
        }),
        extractMode: Object.freeze({
          type: "string",
          enum: ["metric_line", "wall_clock_ms", "regex"],
        }),
        extractRegex: Object.freeze({ type: "string", minLength: 1 }),
      }),
    }),
    oracleRecommendation: Object.freeze({
      type: "object",
      additionalProperties: false,
      required: ["mode", "rationale"],
      properties: Object.freeze({
        mode: Object.freeze({
          type: "string",
          enum: ["exact-hash", "numeric-tol", "tests-only"],
        }),
        rationale: Object.freeze({ type: "string", minLength: 1 }),
        relativeTolerance: Object.freeze({ type: "number", minimum: 0 }),
        absoluteTolerance: Object.freeze({ type: "number", minimum: 0 }),
      }),
    }),
    editablePaths: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
    lockedPaths: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
    roadmap: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
    risks: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
  }),
});

export const ADVISOR_OUTPUT_SCHEMA: JsonSchemaObject = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["diagnosis"],
  properties: Object.freeze({
    diagnosis: Object.freeze({ type: "string", minLength: 1 }),
    rootCause: Object.freeze({ type: "string", minLength: 1 }),
    queuedHypotheses: Object.freeze({
      type: "array",
      maxItems: 2,
      items: ATOMIC_HYPOTHESIS_SCHEMA,
    }),
    structuralBlockers: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
    recommendations: Object.freeze({
      type: "array",
      items: Object.freeze({ type: "string", minLength: 1 }),
    }),
    confidence: Object.freeze({
      type: "string",
      enum: ["high", "medium", "low"],
    }),
  }),
});

export const ROLE_OUTPUT_SCHEMAS: Readonly<Record<SherpaRole, JsonSchemaObject>> =
  Object.freeze({
    "sherpa-scout": SCOUT_OUTPUT_SCHEMA,
    "sherpa-climber": CLIMBER_OUTPUT_SCHEMA,
    "sherpa-verifier": VERIFIER_OUTPUT_SCHEMA,
    "sherpa-advisor": ADVISOR_OUTPUT_SCHEMA,
  });

// ---------------------------------------------------------------------------
// Zero-Dependency Structured Output & JSON Schema Validation
// ---------------------------------------------------------------------------

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return isPlainRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Validates a decoded JSON value against a plain JSON Schema object (draft-07/2020-12
 * subset covering `type`, `enum`, `const`, `minLength`, `maxLength`, `minimum`,
 * `maximum`, `required`, `properties`, `additionalProperties`, `items`, `minItems`,
 * and `maxItems`).
 */
export function validateJsonAgainstSchema(
  value: unknown,
  schema: JsonSchemaObject,
  path = "$",
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (!isPlainRecord(schema)) {
    return { ok: false, error: `${path}: schema must be a plain object` };
  }

  if ("const" in schema && !Object.is(value, schema.const)) {
    return {
      ok: false,
      error: `${path}: expected constant value ${JSON.stringify(schema.const)}`,
    };
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((entry) => Object.is(value, entry));
    if (!matched) {
      return {
        ok: false,
        error: `${path}: expected one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`,
      };
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === "string")
      : typeof schema.type === "string"
        ? [schema.type]
        : [];
    if (
      allowedTypes.length > 0 &&
      !allowedTypes.some((expected) => matchesJsonType(value, expected))
    ) {
      return {
        ok: false,
        error: `${path}: expected type ${allowedTypes.join(" | ")}`,
      };
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return {
        ok: false,
        error: `${path}: string length must be >= ${schema.minLength}`,
      };
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return {
        ok: false,
        error: `${path}: string length must be <= ${schema.maxLength}`,
      };
    }
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, error: `${path}: number must be finite` };
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return { ok: false, error: `${path}: must be >= ${schema.minimum}` };
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return { ok: false, error: `${path}: must be <= ${schema.maximum}` };
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return {
        ok: false,
        error: `${path}: array must contain at least ${schema.minItems} item(s)`,
      };
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return {
        ok: false,
        error: `${path}: array must contain at most ${schema.maxItems} item(s)`,
      };
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const res = validateJsonAgainstSchema(
          value[i],
          schema.items,
          `${path}[${i}]`,
        );
        if (!res.ok) return res;
      }
    }
  }

  if (isPlainRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
          return {
            ok: false,
            error: `${path}: missing required property "${reqKey}"`,
          };
        }
      }
    }

    const props = isPlainRecord(schema.properties)
      ? schema.properties
      : undefined;

    for (const [key, propVal] of Object.entries(value)) {
      if (props && Object.hasOwn(props, key)) {
        const propSchema = props[key];
        if (isPlainRecord(propSchema)) {
          const res = validateJsonAgainstSchema(
            propVal,
            propSchema,
            `${path}.${key}`,
          );
          if (!res.ok) return res;
        }
      } else if (schema.additionalProperties === false) {
        return {
          ok: false,
          error: `${path}: unexpected property "${key}"`,
        };
      } else if (isPlainRecord(schema.additionalProperties)) {
        const res = validateJsonAgainstSchema(
          propVal,
          schema.additionalProperties,
          `${path}.${key}`,
        );
        if (!res.ok) return res;
      }
    }
  }

  return { ok: true };
}

export function validateClimberOutput(
  value: unknown,
): ValidationResult<ClimberOutput> {
  const res = validateJsonAgainstSchema(value, CLIMBER_OUTPUT_SCHEMA);
  if (!res.ok) return res;
  const obj = value as ClimberOutput;
  if (
    !obj.targetHotspot.trim() ||
    !obj.singleMechanism.trim() ||
    !obj.expectedDelta.trim() ||
    !obj.rationale.trim()
  ) {
    return {
      ok: false,
      error: "ClimberOutput hypothesis fields must not be whitespace-only",
    };
  }
  if (obj.followupHypotheses?.some((entry) => !entry.trim())) {
    return {
      ok: false,
      error: "ClimberOutput.followupHypotheses entries must not be whitespace-only",
    };
  }
  return { ok: true, value: obj };
}

export function validateVerifierOutput(
  value: unknown,
): ValidationResult<VerifierOutput> {
  const res = validateJsonAgainstSchema(value, VERIFIER_OUTPUT_SCHEMA);
  if (!res.ok) return res;
  const obj = value as VerifierOutput;
  if (!obj.reason.trim()) {
    return { ok: false, error: "VerifierOutput.reason must not be whitespace-only" };
  }
  return { ok: true, value: obj };
}

export function validateScoutOutput(
  value: unknown,
): ValidationResult<ScoutOutput> {
  const res = validateJsonAgainstSchema(value, SCOUT_OUTPUT_SCHEMA);
  if (!res.ok) return res;
  const obj = value as ScoutOutput;
  if (!obj.summary.trim()) {
    return { ok: false, error: "ScoutOutput.summary must not be whitespace-only" };
  }
  if (obj.metric?.extractMode === "regex" && !obj.metric.extractRegex?.trim()) {
    return {
      ok: false,
      error:
        'ScoutOutput.metric.extractRegex is required when extractMode is "regex"',
    };
  }
  return { ok: true, value: obj };
}

export function validateAdvisorOutput(
  value: unknown,
): ValidationResult<AdvisorOutput> {
  const res = validateJsonAgainstSchema(value, ADVISOR_OUTPUT_SCHEMA);
  if (!res.ok) return res;
  const obj = value as AdvisorOutput;
  if (!obj.diagnosis.trim()) {
    return {
      ok: false,
      error: "AdvisorOutput.diagnosis must not be whitespace-only",
    };
  }
  return { ok: true, value: obj };
}

export function validateStructuredOutputForRole(
  role: SherpaRole,
  value: unknown,
): ValidationResult<ClimberOutput | VerifierOutput | ScoutOutput | AdvisorOutput> {
  switch (role) {
    case "sherpa-climber":
      return validateClimberOutput(value);
    case "sherpa-verifier":
      return validateVerifierOutput(value);
    case "sherpa-scout":
      return validateScoutOutput(value);
    case "sherpa-advisor":
      return validateAdvisorOutput(value);
  }
}
