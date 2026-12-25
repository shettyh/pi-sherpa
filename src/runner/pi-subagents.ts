import { randomUUID } from "node:crypto";
import {
  ADVISOR_OUTPUT_SCHEMA,
  CLIMBER_OUTPUT_SCHEMA,
  DEFAULT_READ_ONLY_TOOL_BUDGETS,
  MAX_STRUCTURED_SCHEMA_BYTES,
  SCOUT_OUTPUT_SCHEMA,
  SHERPA_ROLES,
  VALID_THINKING_LEVELS,
  VERIFIER_OUTPUT_SCHEMA,
  validateAdvisorOutput,
  validateClimberOutput,
  validateJsonAgainstSchema,
  validateScoutOutput,
  validateVerifierOutput,
  type JsonSchemaObject,
  type PiLike,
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
// Foreground Delegation & Runtime Role Registration Event Constants
// (NEVER uses detached RPC `subagents:rpc:v1:request` — see RFC-001 §6.1)
// ---------------------------------------------------------------------------

export const SUBAGENT_DELEGATION_REQUEST_EVENT =
  "prompt-template:subagent:request";
export const SUBAGENT_DELEGATION_STARTED_EVENT =
  "prompt-template:subagent:started";
export const SUBAGENT_DELEGATION_UPDATE_EVENT =
  "prompt-template:subagent:update";
export const SUBAGENT_DELEGATION_RESPONSE_EVENT =
  "prompt-template:subagent:response";
export const SUBAGENT_DELEGATION_CANCEL_EVENT =
  "prompt-template:subagent:cancel";

export const RUNTIME_AGENT_REGISTER_EVENT =
  "pi-subagents:runtime-agent-register:v1";

export const MAX_DELEGATION_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_CANCEL_GRACE_MS = 1_000;

const MAX_ID_LENGTH = 256;
const MAX_TASK_BYTES = 1024 * 1024;
const MAX_CWD_BYTES = 32 * 1024;
const MAX_SHORT_TEXT_BYTES = 1024;

const VALID_THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);

// ---------------------------------------------------------------------------
// Wire Types (Strict 15-Key `pi-subagents` Foreground Delegation Contract)
// ---------------------------------------------------------------------------

export interface NormalizedDelegationToolBudget {
  soft?: number;
  hard: number;
  block?: string[] | "*";
}

export interface SubagentDelegationRequest {
  requestId: string;
  ownerRunId: string;
  nodeId: string;
  agent: string;
  task: string;
  context: "fresh" | "fork";
  cwd: string;
  model?: string;
  thinking?: ThinkingLevel;
  timeoutMs?: number;
  toolBudget?: NormalizedDelegationToolBudget;
  skill?: string | string[] | boolean;
  artifacts?: boolean;
  intercomBridge: {
    mode: "off";
  };
  result:
    | { kind: "text" }
    | { kind: "structured"; schema: Record<string, unknown> };
}

export interface SubagentDelegationCancel {
  requestId: string;
  ownerRunId: string;
  nodeId: string;
}

interface DelegationStartedEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
}

interface DelegationUpdateEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
  runId?: string;
  currentTool?: string;
  currentToolArgs?: string;
  recentOutput?: string;
  model?: string;
  toolCount?: number;
  durationMs?: number;
  tokens?: number;
  usage?: Record<string, unknown>;
}

interface DelegationResponseEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
  status?: string;
  error?: string;
  runId?: string;
  agent?: string;
  model?: string;
  thinking?: string;
  exitCode?: number;
  result?:
    | { kind: "text"; text: string }
    | { kind: "structured"; value: unknown };
  usage?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Runtime Agent Registration Types & Definitions
// ---------------------------------------------------------------------------

export interface RuntimeAgentDefinition {
  description: string;
  systemPrompt: string;
  tools: readonly string[];
  subagentOnlyExtensions: readonly string[];
  allowNestedSubagents: boolean;
  acceptanceRole: "read-only" | "writer";
  defaultContext: "fresh" | "fork";
  defaultAcceptance: false;
  defaultTimeoutMs: number;
  systemPromptMode: "replace" | "append";
  inheritProjectContext: boolean;
  inheritGlobalContext: boolean;
  inheritSkills: boolean;
}

export interface RuntimeAgentRegisterPayload {
  version: 1;
  name: SherpaRole;
  definition: RuntimeAgentDefinition;
  result?:
    | { ok: true; registration: { dispose(): void } }
    | { ok: false; error: Error };
}

export interface RuntimeRolesRegistrationResult {
  readonly ok: boolean;
  dispose(): void;
  readonly error?: Error;
}

export interface RegisterSherpaRuntimeRolesOptions {
  /** Override default timeout recorded on registered runtime agent definitions. */
  readonly defaultTimeoutMs?: number;
  /**
   * Whether `sherpa-scout` includes `write` for Phase 0 ephemeral benchmark
   * harness drafting (`.pi/sherpa/bench.<ext>`). Defaults to `true`.
   */
  readonly allowScoutHarnessWrite?: boolean;
}

export const SHERPA_SCOUT_SYSTEM_PROMPT = `You are sherpa-scout, a focused repository scout for pi-sherpa.
Your job is to inspect the codebase, identify measurable optimization targets, discover benchmark and test commands, recommend an appropriate correctness oracle (exact-hash, numeric-tol, or tests-only), and produce a concrete baseline optimization roadmap.

Core rules:
1. Default to read-only inspection (read, grep, find, ls).
2. Ephemeral Phase 0 harness write scope ONLY: use write ONLY when explicitly instructed to draft a single parameterized ephemeral benchmark harness under .pi/sherpa/bench.<ext> (supporting --seed / --scale and emitting METRIC <name>=<val> and optional DIAG <phase>=<ms> lines). NEVER modify repository source, test, lockfile, or configuration files.
3. Never spawn nested subagents.
4. Stay concise and grounded in real file paths, symbols, and commands observed in the repository. Return the requested structured output cleanly.`;

export const SHERPA_CLIMBER_SYSTEM_PROMPT = `You are sherpa-climber, a focused software optimization engineer working inside an isolated candidate Git worktree (slot-b) for pi-sherpa.

Core rules:
1. Commit to ONE atomic optimization hypothesis per attempt (unless explicitly instructed to run a Simplify & Prove consolidation pass).
2. Strict path boundaries: ONLY edit files matching editablePaths. NEVER modify lockedPaths, test assertions, benchmark harnesses, or add unapproved dependencies.
3. Local micro-fix turns: after making your focused edit, run the provided fast build/smoke check and perform at most 1-2 quick self-fix turns if a syntax, type, or unit-test error occurs, then stop cleanly so the deterministic controller can run the authoritative Eval Gate independently.
4. Honest optimization only: never hardcode benchmark inputs, memoize across independent inputs/seeds, bypass validation, weaken precision outside tolerance, or break public API contracts.
5. Leave your changes saved in the worktree and return the requested structured ClimberOutput JSON.`;

export const SHERPA_VERIFIER_SYSTEM_PROMPT = `You are sherpa-verifier, a fresh-context, strictly read-only anti-cheat and correctness auditor for pi-sherpa.

Core rules:
1. Strictly read-only: inspect the diff and relevant repository files using only read, grep, find, and ls. Do not modify files, run shell commands, or spawn nested subagents.
2. Audit specifically for reward hacking and silent regressions:
   - Cross-call or cross-iteration memoization/caching that games repeated benchmark workloads or leaks state across inputs
   - Dropped input validation, error handling, edge-case checks, or weakened assertions
   - Numeric precision loss beyond declared tolerances, concurrency races, or memory leaks
   - Public API breakage or unauthorized edits to locked/test/harness behavior
3. Return structured VerifierOutput JSON with verdict ("approve" | "flag_warning" | "reject_cheat"), a crisp evidence-grounded reason, and optional findings citing exact paths/symbols.`;

export const SHERPA_ADVISOR_SYSTEM_PROMPT = `You are sherpa-advisor, a fresh-context, strictly read-only stronger-model optimization advisor for pi-sherpa.

Core rules:
1. Strictly read-only: inspect hot paths, failure-typed attempt history, and diagnostics using only read, grep, find, and ls. Do not modify files, run shell commands, or spawn nested subagents.
2. Diagnose why the current hill-climbing run has plateaued, distinguish algorithmic/architectural bottlenecks from exhausted local micro-optimizations, and identify structural blockers tied to locked files or public API boundaries.
3. Optionally propose up to 2 concrete, non-redundant follow-up AtomicHypothesis entries grounded in actual code paths.
4. Return structured AdvisorOutput JSON concisely.`;

export function buildSherpaRuntimeRoleDefinitions(
  options?: RegisterSherpaRuntimeRolesOptions,
): Record<SherpaRole, RuntimeAgentDefinition> {
  const defaultTimeoutMs = validatePositiveIntTimeout(
    options?.defaultTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS,
    "defaultTimeoutMs",
  );
  const allowScoutHarnessWrite = options?.allowScoutHarnessWrite ?? true;

  const baseDefaults = {
    subagentOnlyExtensions: [] as readonly string[],
    allowNestedSubagents: false,
    defaultContext: "fresh" as const,
    defaultAcceptance: false as const,
    defaultTimeoutMs,
    systemPromptMode: "replace" as const,
    inheritProjectContext: false,
    inheritGlobalContext: false,
    inheritSkills: false,
  };

  return {
    "sherpa-scout": {
      ...baseDefaults,
      description:
        "pi-sherpa repository scout for target discovery, oracle selection, roadmap generation, and scoped Phase 0 ephemeral harness drafting",
      systemPrompt: SHERPA_SCOUT_SYSTEM_PROMPT,
      tools: allowScoutHarnessWrite
        ? ["read", "grep", "find", "ls", "write"]
        : ["read", "grep", "find", "ls"],
      acceptanceRole: "read-only",
    },
    "sherpa-climber": {
      ...baseDefaults,
      description:
        "Scoped pi-sherpa optimization writer implementing one atomic hypothesis inside the slot-b candidate worktree",
      systemPrompt: SHERPA_CLIMBER_SYSTEM_PROMPT,
      tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
      acceptanceRole: "writer",
    },
    "sherpa-verifier": {
      ...baseDefaults,
      description:
        "Fresh-context strictly read-only pi-sherpa anti-cheat and correctness auditor",
      systemPrompt: SHERPA_VERIFIER_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      acceptanceRole: "read-only",
    },
    "sherpa-advisor": {
      ...baseDefaults,
      description:
        "Fresh-context strictly read-only pi-sherpa stronger-model plateau diagnosis advisor",
      systemPrompt: SHERPA_ADVISOR_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      acceptanceRole: "read-only",
    },
  };
}

export function registerSherpaRuntimeRoles(
  pi: PiLike,
  options?: RegisterSherpaRuntimeRolesOptions,
): RuntimeRolesRegistrationResult {
  const defs = buildSherpaRuntimeRoleDefinitions(options);
  const disposers: Array<() => void> = [];
  let disposed = false;

  const disposeAll = (): void => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn?.();
      } catch {
        // Ignore teardown errors during shutdown.
      }
    }
  };

  for (const name of SHERPA_ROLES) {
    const req: RuntimeAgentRegisterPayload = {
      version: 1,
      name,
      definition: defs[name],
    };

    try {
      pi.events.emit(RUNTIME_AGENT_REGISTER_EVENT, req);
    } catch (err) {
      disposeAll();
      return {
        ok: false,
        dispose: disposeAll,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }

    if (!req.result) {
      disposeAll();
      return {
        ok: false,
        dispose: disposeAll,
        error: new Error(
          `pi-subagents did not handle "${RUNTIME_AGENT_REGISTER_EVENT}" for "${name}" (ensure pi-subagents >= 0.90.0 is installed and loaded)`,
        ),
      };
    }

    if (!req.result.ok) {
      disposeAll();
      return { ok: false, dispose: disposeAll, error: req.result.error };
    }

    disposers.push(req.result.registration.dispose);
  }

  return { ok: true, dispose: disposeAll };
}

// ---------------------------------------------------------------------------
// Model & Thinking Parsing, Tool Budget Guard & Request Builder
// ---------------------------------------------------------------------------

export interface ParsedModelAndThinking {
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
}

export function isValidThinkingLevel(value: string): value is ThinkingLevel {
  return VALID_THINKING_SET.has(value.trim().toLowerCase());
}

/**
 * Separates `model` and `thinking` for `pi-subagents` foreground delegation.
 * Supports `"provider/model:level"` syntax (matching `pi-troop`), preserving
 * colons inside model tags (e.g. `"ollama/qwen2.5:32b"` vs `"ollama/qwen2.5:32b:high"`).
 * An explicit `thinking` parameter overrides any `:level` suffix on `model`.
 */
export function parseModelAndThinking(
  rawModel?: string,
  rawThinking?: string,
): ParsedModelAndThinking {
  let explicitThinking: ThinkingLevel | undefined;
  if (rawThinking !== undefined) {
    const trimmedThinking = rawThinking.trim().toLowerCase();
    if (!trimmedThinking || !VALID_THINKING_SET.has(trimmedThinking)) {
      throw new Error(
        `Invalid thinking level "${rawThinking}". Expected one of: ${VALID_THINKING_LEVELS.join(", ")}`,
      );
    }
    explicitThinking = trimmedThinking as ThinkingLevel;
  }

  if (rawModel === undefined) {
    return explicitThinking !== undefined ? { thinking: explicitThinking } : {};
  }

  const trimmed = rawModel.trim();
  if (!trimmed) {
    return explicitThinking !== undefined ? { thinking: explicitThinking } : {};
  }

  const lower = trimmed.toLowerCase();
  if (lower === "inherit" || lower === "none") {
    return explicitThinking !== undefined ? { thinking: explicitThinking } : {};
  }

  let parsedModel = trimmed;
  let suffixThinking: ThinkingLevel | undefined;

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (VALID_THINKING_SET.has(suffix)) {
      const modelPart = trimmed.slice(0, lastColon).trim();
      if (!modelPart) {
        throw new Error(
          `Invalid model specification "${rawModel}": missing model name before ":${suffix}"`,
        );
      }
      const modelLower = modelPart.toLowerCase();
      if (modelLower === "inherit" || modelLower === "none") {
        throw new Error(
          `Invalid model specification "${rawModel}": cannot attach ":${suffix}" to "${modelPart}"`,
        );
      }
      parsedModel = modelPart;
      suffixThinking = suffix as ThinkingLevel;
    }
  }

  if (/\s/.test(parsedModel)) {
    throw new Error(
      `Invalid model specification "${rawModel}": model name must not contain whitespace`,
    );
  }
  if (Buffer.byteLength(parsedModel, "utf8") > MAX_SHORT_TEXT_BYTES) {
    throw new Error("Delegation model exceeds 1 KiB when UTF-8 encoded");
  }

  const thinking = explicitThinking ?? suffixThinking;
  return {
    model: parsedModel,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

function normalizeReadOnlyToolBudget(
  budget: ToolBudget,
): NormalizedDelegationToolBudget {
  if (
    typeof budget.hard !== "number" ||
    !Number.isInteger(budget.hard) ||
    budget.hard < 0
  ) {
    throw new Error(
      `Invalid toolBudget.hard "${String(budget.hard)}": expected an integer >= 0`,
    );
  }

  const out: NormalizedDelegationToolBudget = { hard: budget.hard };

  if (budget.soft !== undefined) {
    if (
      typeof budget.soft !== "number" ||
      !Number.isInteger(budget.soft) ||
      budget.soft < 1 ||
      budget.soft > budget.hard
    ) {
      throw new Error(
        `Invalid toolBudget.soft "${String(budget.soft)}": expected an integer between 1 and hard (${budget.hard})`,
      );
    }
    out.soft = budget.soft;
  }

  if (budget.block !== undefined) {
    if (budget.block === "*") {
      out.block = "*";
    } else if (Array.isArray(budget.block) && budget.block.length > 0) {
      const cleaned = budget.block.map((entry) => {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          throw new Error(
            "Invalid toolBudget.block: entries must be non-empty strings",
          );
        }
        return entry.trim();
      });
      out.block = [...new Set(cleaned)];
    } else {
      throw new Error(
        'Invalid toolBudget.block: expected "*" or a non-empty array of tool names',
      );
    }
  }

  return out;
}

/**
 * Resolves the effective `toolBudget` for a role.
 *
 * CRITICAL SAFETY GUARD (RFC-001 §6.1):
 * Writer role `sherpa-climber` NEVER receives `toolBudget` (returns `undefined`,
 * stripping any caller-provided value so `pi-subagents` can never halt mid-edit).
 * Read-only roles receive their requested budget or the RFC-001 §6.2 default.
 */
export function resolveEffectiveToolBudget(
  role: SherpaRole,
  requested?: ToolBudget,
): NormalizedDelegationToolBudget | undefined {
  if (role === "sherpa-climber") {
    return undefined;
  }
  const source = requested ?? DEFAULT_READ_ONLY_TOOL_BUDGETS[role];
  return normalizeReadOnlyToolBudget(source);
}

function validateDelegationId(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_ID_LENGTH ||
    /[\r\n]/.test(value)
  ) {
    throw new Error(
      `Invalid ${label}: must be a non-empty string of at most ${MAX_ID_LENGTH} characters without newlines`,
    );
  }
  return value;
}

function validatePositiveIntTimeout(value: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_DELEGATION_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid ${label}: expected an integer between 1 and ${MAX_DELEGATION_TIMEOUT_MS}`,
    );
  }
  return value;
}

function cloneAndValidateSchema(
  schema: JsonSchemaObject,
): Record<string, unknown> {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new Error("structuredSchema must be a plain JSON Schema object");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch (err) {
    throw new Error(
      `structuredSchema must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof serialized !== "string") {
    throw new Error("structuredSchema must serialize to a JSON object");
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_STRUCTURED_SCHEMA_BYTES) {
    throw new Error(
      `structuredSchema exceeds pi-subagents 64 KiB limit (${bytes} bytes)`,
    );
  }
  const parsed: unknown = JSON.parse(serialized);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("structuredSchema must be a plain JSON Schema object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Builds a strictly valid `SubagentDelegationRequest` containing ONLY keys
 * documented by `pi-subagents` foreground delegation (`prompt-template:subagent:request`).
 */
export function buildDelegationRequest(
  invocation: SubagentInvocation,
  ids: {
    readonly requestId: string;
    readonly ownerRunId: string;
    readonly nodeId: string;
  },
): SubagentDelegationRequest {
  const requestId = validateDelegationId(ids.requestId, "requestId");
  const ownerRunId = validateDelegationId(ids.ownerRunId, "ownerRunId");
  const nodeId = validateDelegationId(ids.nodeId, "nodeId");

  if (typeof invocation.prompt !== "string" || invocation.prompt.trim().length === 0) {
    throw new Error("Delegation prompt must be a non-empty string");
  }
  if (Buffer.byteLength(invocation.prompt, "utf8") > MAX_TASK_BYTES) {
    throw new Error("Delegation prompt exceeds 1 MiB when UTF-8 encoded");
  }

  if (typeof invocation.cwd !== "string" || invocation.cwd.trim().length === 0) {
    throw new Error("Delegation cwd must be a non-empty string");
  }
  if (Buffer.byteLength(invocation.cwd, "utf8") > MAX_CWD_BYTES) {
    throw new Error("Delegation cwd exceeds 32 KiB when UTF-8 encoded");
  }

  const timeoutMs = validatePositiveIntTimeout(invocation.timeoutMs, "timeoutMs");
  const { model, thinking } = parseModelAndThinking(
    invocation.model,
    invocation.thinking,
  );
  const toolBudget = resolveEffectiveToolBudget(
    invocation.role,
    invocation.toolBudget,
  );

  const result: SubagentDelegationRequest["result"] =
    invocation.structuredSchema !== undefined
      ? {
          kind: "structured",
          schema: cloneAndValidateSchema(invocation.structuredSchema),
        }
      : { kind: "text" };

  const payload: SubagentDelegationRequest = {
    requestId,
    ownerRunId,
    nodeId,
    agent: invocation.role,
    task: invocation.prompt,
    context: "fresh",
    cwd: invocation.cwd,
    timeoutMs,
    intercomBridge: { mode: "off" },
    result,
  };

  if (model !== undefined) {
    payload.model = model;
  }
  if (thinking !== undefined) {
    payload.thinking = thinking;
  }
  if (toolBudget !== undefined && invocation.role !== "sherpa-climber") {
    payload.toolBudget = toolBudget;
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Reconciled Usage & Formatting Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Extracts reconciled usage (including `costUsd`) from a delegation `:response`
 * payload. Supports both `pi-subagents`' canonical `usage.cost` field and
 * `usage.costUsd` / `usage.totalCostUsd` / `usage.cost.total`.
 */
export function extractDelegationUsage(raw: unknown): SubagentUsage | undefined {
  if (!isRecord(raw)) return undefined;

  const inputTokens =
    finiteNonNeg(raw.inputTokens) ??
    finiteNonNeg(raw.input) ??
    finiteNonNeg(raw.input_tokens);
  const outputTokens =
    finiteNonNeg(raw.outputTokens) ??
    finiteNonNeg(raw.output) ??
    finiteNonNeg(raw.output_tokens);
  const costUsd =
    finiteNonNeg(raw.costUsd) ??
    finiteNonNeg(raw.cost) ??
    finiteNonNeg(raw.totalCostUsd) ??
    (isRecord(raw.cost)
      ? (finiteNonNeg(raw.cost.total) ?? finiteNonNeg(raw.cost.totalUsd))
      : undefined);
  const cacheReadTokens =
    finiteNonNeg(raw.cacheReadTokens) ??
    finiteNonNeg(raw.cacheRead) ??
    finiteNonNeg(raw.cache_read_input_tokens);
  const cacheWriteTokens =
    finiteNonNeg(raw.cacheWriteTokens) ??
    finiteNonNeg(raw.cacheWrite) ??
    finiteNonNeg(raw.cache_creation_input_tokens);
  const turns = finiteNonNeg(raw.turns);
  const toolCalls = finiteNonNeg(raw.toolCalls);
  const durationMs = finiteNonNeg(raw.durationMs);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    costUsd === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    turns === undefined &&
    toolCalls === undefined &&
    durationMs === undefined
  ) {
    return undefined;
  }

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    costUsd: costUsd ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function sanitizeSingleLine(raw: string, maxLen = 120): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatToolActionSummary(
  toolName: string | undefined,
  toolArgs: string | undefined,
): string | undefined {
  if (!toolName) return undefined;
  const cleanArgs =
    typeof toolArgs === "string" ? sanitizeSingleLine(toolArgs, 100) : "";
  if (!cleanArgs) return sanitizeSingleLine(toolName, 120);
  const sep = toolName.toLowerCase() === "bash" ? ": " : " ";
  return sanitizeSingleLine(`${toolName}${sep}${cleanArgs}`, 120);
}

function formatDelegationError(
  status: string,
  error: string | undefined,
): string {
  const trimmed = typeof error === "string" ? error.trim() : "";
  if (!trimmed) return `Subagent delegation ended with status "${status}"`;
  if (trimmed.toLowerCase().includes(status.toLowerCase())) return trimmed;
  return `${status}: ${trimmed}`;
}

function formatAbortError(signal?: AbortSignal): string {
  if (signal?.reason instanceof Error && signal.reason.message.trim()) {
    return signal.reason.message.trim();
  }
  if (typeof signal?.reason === "string" && signal.reason.trim()) {
    return signal.reason.trim();
  }
  return "Subagent invocation aborted";
}

function validateStructuredPayload(
  role: SherpaRole,
  schema: JsonSchemaObject,
  value: unknown,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const schemaCheck = validateJsonAgainstSchema(value, schema);
  if (!schemaCheck.ok) return schemaCheck;

  // Apply extra non-whitespace / semantic checks when using canonical Sherpa schemas.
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

// ---------------------------------------------------------------------------
// PiSubagentsRunner (Foreground Delegation ONLY)
// ---------------------------------------------------------------------------

type CancelReason = "aborted" | "stalled" | "timed_out";

interface ActiveInvocation {
  readonly requestId: string;
  readonly ownerRunId: string;
  readonly nodeId: string;
  readonly role: SherpaRole;
  readonly startedAtMs: number;
  readonly timeoutMs: number;
  readonly stallTimeoutMs?: number;
  readonly structuredSchema?: JsonSchemaObject;
  readonly requestedModel?: string;
  readonly requestedThinking?: ThinkingLevel;
  readonly onUpdate?: (update: SubagentUpdate) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly resolve: (result: SubagentResult<unknown>) => void;
  lastModelUsed?: string;
  cancelReason?: CancelReason;
  cancelError?: string;
  cancelEmitted: boolean;
  settled: boolean;
  hardTimer?: ReturnType<typeof setTimeout>;
  stallTimer?: ReturnType<typeof setTimeout>;
  cancelGraceTimer?: ReturnType<typeof setTimeout>;
}

export interface PiSubagentsRunnerOptions {
  /** Default `ownerRunId` when not supplied on individual invocations. */
  readonly ownerRunId?: string;
  /** Default controller-side stall watchdog timeout (ms) when omitted on invocation. */
  readonly defaultStallTimeoutMs?: number;
  /**
   * Grace window (ms) after emitting `:cancel` to wait for `pi-subagents` to
   * emit its terminal `:response` (carrying reconciled `usage.cost`) before
   * settling locally. Defaults to `1000`.
   */
  readonly cancelGraceMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
}

export class PiSubagentsRunner implements SherpaRunner {
  readonly name = "pi-subagents";

  private readonly pi: PiLike;
  private readonly defaultOwnerRunId: string;
  private readonly defaultStallTimeoutMs?: number;
  private readonly cancelGraceMs: number;
  private readonly now: () => number;
  private readonly activeByRequestId = new Map<string, ActiveInvocation>();
  private readonly unsubscribers: Array<() => void> = [];
  private seq = 0;
  private disposed = false;

  constructor(pi: PiLike, options?: PiSubagentsRunnerOptions) {
    this.pi = pi;
    this.defaultOwnerRunId =
      options?.ownerRunId !== undefined
        ? validateDelegationId(options.ownerRunId, "ownerRunId")
        : `sherpa-${randomUUID()}`;

    if (options?.defaultStallTimeoutMs !== undefined) {
      this.defaultStallTimeoutMs = validatePositiveIntTimeout(
        options.defaultStallTimeoutMs,
        "defaultStallTimeoutMs",
      );
    }

    const grace = options?.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    if (typeof grace !== "number" || !Number.isInteger(grace) || grace < 0) {
      throw new Error("cancelGraceMs must be a non-negative integer");
    }
    this.cancelGraceMs = grace;
    this.now = options?.now ?? (() => Date.now());

    // Subscribe BEFORE any `run()` emits a request so synchronous listeners
    // never miss `:started`, `:update`, or `:response`.
    this.unsubscribers.push(
      this.pi.events.on(SUBAGENT_DELEGATION_STARTED_EVENT, (data) =>
        this.handleStarted(data),
      ),
      this.pi.events.on(SUBAGENT_DELEGATION_UPDATE_EVENT, (data) =>
        this.handleUpdate(data),
      ),
      this.pi.events.on(SUBAGENT_DELEGATION_RESPONSE_EVENT, (data) =>
        this.handleResponse(data),
      ),
    );
  }

  async run<T = unknown>(
    invocation: SubagentInvocation,
  ): Promise<SubagentResult<T>> {
    if (this.disposed) {
      return {
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: 0,
        aborted: true,
        stalled: false,
        error: "PiSubagentsRunner has been disposed",
      };
    }

    if (invocation.signal?.aborted) {
      return {
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: 0,
        aborted: true,
        stalled: false,
        error: formatAbortError(invocation.signal),
      };
    }

    const effectiveStallTimeoutMs =
      invocation.stallTimeoutMs !== undefined
        ? validatePositiveIntTimeout(invocation.stallTimeoutMs, "stallTimeoutMs")
        : this.defaultStallTimeoutMs;

    const seq = ++this.seq;
    const ownerRunId = invocation.ownerRunId ?? this.defaultOwnerRunId;
    const nodeId = invocation.nodeId ?? `${invocation.role}-${seq}`;
    const requestId =
      invocation.requestId ?? `${ownerRunId}:${nodeId}:${randomUUID()}`;

    const payload = buildDelegationRequest(invocation, {
      requestId,
      ownerRunId,
      nodeId,
    });

    // Defense-in-depth safety guard (RFC-001 §6.1): NEVER send toolBudget for writer climber.
    if (payload.agent === "sherpa-climber" && "toolBudget" in payload) {
      delete payload.toolBudget;
    }

    const startedAtMs = this.now();

    return new Promise<SubagentResult<T>>((resolve) => {
      const entry: ActiveInvocation = {
        requestId: payload.requestId,
        ownerRunId: payload.ownerRunId,
        nodeId: payload.nodeId,
        role: invocation.role,
        startedAtMs,
        timeoutMs: payload.timeoutMs ?? invocation.timeoutMs,
        stallTimeoutMs: effectiveStallTimeoutMs,
        structuredSchema: invocation.structuredSchema,
        requestedModel: payload.model,
        requestedThinking: payload.thinking,
        onUpdate: invocation.onUpdate,
        signal: invocation.signal,
        resolve: resolve as (result: SubagentResult<unknown>) => void,
        cancelEmitted: false,
        settled: false,
      };

      const onAbort = (): void => {
        this.triggerCancel(entry, "aborted", formatAbortError(invocation.signal));
      };
      if (invocation.signal) {
        (entry as { onAbort?: () => void }).onAbort = onAbort;
        invocation.signal.addEventListener("abort", onAbort, { once: true });
      }

      // Register BEFORE emitting so synchronous mock/host handlers correlate cleanly.
      this.activeByRequestId.set(entry.requestId, entry);

      entry.hardTimer = setTimeout(() => {
        this.triggerCancel(
          entry,
          "timed_out",
          `Subagent timed out after ${entry.timeoutMs}ms`,
        );
      }, entry.timeoutMs);

      this.resetStallWatchdog(entry);

      try {
        this.pi.events.emit(SUBAGENT_DELEGATION_REQUEST_EVENT, payload);
      } catch (err) {
        if (!entry.settled) {
          const message = err instanceof Error ? err.message : String(err);
          this.settle(entry, {
            ok: false,
            outputText: "",
            costUsd: 0,
            durationMs: Math.max(0, this.now() - entry.startedAtMs),
            aborted: false,
            stalled: false,
            error: `Failed to emit delegation request: ${message}`,
            ...(entry.requestedModel !== undefined
              ? { modelUsed: entry.requestedModel }
              : {}),
            ...(entry.requestedThinking !== undefined
              ? { thinkingUsed: entry.requestedThinking }
              : {}),
          });
        }
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const entry of [...this.activeByRequestId.values()]) {
      this.emitCancel(entry);
      this.settle(entry, {
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: Math.max(0, this.now() - entry.startedAtMs),
        aborted: true,
        stalled: false,
        error: "PiSubagentsRunner disposed",
        ...(entry.lastModelUsed ?? entry.requestedModel
          ? { modelUsed: entry.lastModelUsed ?? entry.requestedModel }
          : {}),
        ...(entry.requestedThinking !== undefined
          ? { thinkingUsed: entry.requestedThinking }
          : {}),
      });
    }

    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Ignore event-bus unsubscribe errors during teardown.
      }
    }
  }

  private resetStallWatchdog(entry: ActiveInvocation): void {
    if (entry.settled || entry.cancelReason !== undefined) return;
    if (entry.stallTimer !== undefined) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = undefined;
    }
    if (entry.stallTimeoutMs === undefined) return;

    const stallMs = entry.stallTimeoutMs;
    entry.stallTimer = setTimeout(() => {
      this.triggerCancel(
        entry,
        "stalled",
        `Subagent stalled (no updates for ${stallMs}ms)`,
      );
    }, stallMs);
  }

  private emitCancel(entry: ActiveInvocation): void {
    if (entry.cancelEmitted) return;
    entry.cancelEmitted = true;

    // Strictly ONLY the 3 identity fields accepted by `pi-subagents` cancel bridge.
    const cancelPayload: SubagentDelegationCancel = {
      requestId: entry.requestId,
      ownerRunId: entry.ownerRunId,
      nodeId: entry.nodeId,
    };
    try {
      this.pi.events.emit(SUBAGENT_DELEGATION_CANCEL_EVENT, cancelPayload);
    } catch {
      // Fall through to grace timer settlement if event emission fails.
    }
  }

  private triggerCancel(
    entry: ActiveInvocation,
    reason: CancelReason,
    errorMessage: string,
  ): void {
    if (entry.settled || entry.cancelReason !== undefined) return;

    entry.cancelReason = reason;
    entry.cancelError = errorMessage;

    if (entry.hardTimer !== undefined) {
      clearTimeout(entry.hardTimer);
      entry.hardTimer = undefined;
    }
    if (entry.stallTimer !== undefined) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = undefined;
    }

    this.emitCancel(entry);

    // If a synchronous `:cancel` listener already triggered `:response`, we're done.
    if (entry.settled) return;

    const finishLocally = (): void => {
      if (entry.settled) return;
      const modelUsed = entry.lastModelUsed ?? entry.requestedModel;
      this.settle(entry, {
        ok: false,
        outputText: "",
        costUsd: 0,
        durationMs: Math.max(0, this.now() - entry.startedAtMs),
        aborted: reason === "aborted",
        stalled: reason === "stalled",
        error: errorMessage,
        ...(modelUsed !== undefined ? { modelUsed } : {}),
        ...(entry.requestedThinking !== undefined
          ? { thinkingUsed: entry.requestedThinking }
          : {}),
      });
    };

    if (this.cancelGraceMs === 0) {
      finishLocally();
    } else {
      entry.cancelGraceTimer = setTimeout(finishLocally, this.cancelGraceMs);
    }
  }

  private matchesEntry(
    entry: ActiveInvocation,
    ev: { ownerRunId?: string; nodeId?: string },
    allowMissingTuple = false,
  ): boolean {
    if (ev.ownerRunId !== undefined && ev.ownerRunId !== entry.ownerRunId) {
      return false;
    }
    if (ev.nodeId !== undefined && ev.nodeId !== entry.nodeId) {
      return false;
    }
    if (!allowMissingTuple) {
      if (ev.ownerRunId !== undefined && ev.nodeId === undefined) return false;
      if (ev.nodeId !== undefined && ev.ownerRunId === undefined) return false;
    }
    return true;
  }

  private handleStarted(raw: unknown): void {
    if (!isRecord(raw)) return;
    const ev = raw as DelegationStartedEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.activeByRequestId.get(ev.requestId);
    if (!entry || entry.settled || !this.matchesEntry(entry, ev)) return;

    this.resetStallWatchdog(entry);
  }

  private handleUpdate(raw: unknown): void {
    if (!isRecord(raw)) return;
    const ev = raw as DelegationUpdateEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.activeByRequestId.get(ev.requestId);
    if (!entry || entry.settled || !this.matchesEntry(entry, ev)) return;

    // Every `:update` resets the controller-side stall watchdog.
    this.resetStallWatchdog(entry);

    const modelUsed =
      typeof ev.model === "string" && ev.model.trim().length > 0
        ? ev.model.trim()
        : undefined;
    if (modelUsed !== undefined) {
      entry.lastModelUsed = modelUsed;
    }

    if (!entry.onUpdate) return;

    const currentTool =
      typeof ev.currentTool === "string" && ev.currentTool.trim().length > 0
        ? sanitizeSingleLine(ev.currentTool, 48)
        : undefined;
    const currentToolArgs =
      typeof ev.currentToolArgs === "string" ? ev.currentToolArgs : undefined;
    const currentAction = formatToolActionSummary(currentTool, currentToolArgs);

    const update: SubagentUpdate = {
      role: entry.role,
      requestId: entry.requestId,
      ...(typeof ev.runId === "string" && ev.runId.length > 0
        ? { runId: ev.runId }
        : {}),
      ...(currentTool !== undefined ? { currentTool } : {}),
      ...(currentToolArgs !== undefined ? { currentToolArgs } : {}),
      ...(currentAction !== undefined ? { currentAction } : {}),
      ...(typeof ev.recentOutput === "string"
        ? { recentOutput: ev.recentOutput }
        : {}),
      ...(finiteNonNeg(ev.toolCount) !== undefined
        ? { toolCount: ev.toolCount }
        : {}),
      ...(finiteNonNeg(ev.durationMs) !== undefined
        ? { durationMs: ev.durationMs }
        : {}),
      ...(finiteNonNeg(ev.tokens) !== undefined ? { tokens: ev.tokens } : {}),
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      timestampMs: this.now(),
    };

    try {
      entry.onUpdate(update);
    } catch {
      // Never allow an observer callback error to disrupt runner lifecycle.
    }
  }

  private handleResponse(raw: unknown): void {
    if (!isRecord(raw)) return;
    const ev = raw as DelegationResponseEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.activeByRequestId.get(ev.requestId);
    if (!entry || entry.settled || !this.matchesEntry(entry, ev, true)) return;

    const usage = extractDelegationUsage(ev.usage);
    const costUsd = usage?.costUsd ?? 0;
    const measuredDurationMs = Math.max(0, this.now() - entry.startedAtMs);
    const durationMs =
      usage?.durationMs !== undefined && usage.durationMs > 0
        ? usage.durationMs
        : measuredDurationMs;

    const modelUsed =
      (typeof ev.model === "string" && ev.model.trim().length > 0
        ? ev.model.trim()
        : undefined) ??
      entry.lastModelUsed ??
      entry.requestedModel;
    const thinkingUsed =
      (typeof ev.thinking === "string" && ev.thinking.trim().length > 0
        ? ev.thinking.trim()
        : undefined) ?? entry.requestedThinking;

    const baseMeta = {
      costUsd,
      durationMs,
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      ...(thinkingUsed !== undefined ? { thinkingUsed } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };

    // If controller initiated cancellation (timeout, stall, or AbortSignal), preserve
    // our exact cause while capturing the reconciled `usage.costUsd` from `:response`.
    if (entry.cancelReason !== undefined) {
      this.settle(entry, {
        ok: false,
        outputText: "",
        aborted: entry.cancelReason === "aborted",
        stalled: entry.cancelReason === "stalled",
        error:
          entry.cancelError ??
          formatDelegationError(ev.status ?? "cancelled", ev.error),
        ...baseMeta,
      });
      return;
    }

    const status = typeof ev.status === "string" ? ev.status : "failed";

    if (status === "completed") {
      if (entry.structuredSchema !== undefined) {
        if (
          !ev.result ||
          typeof ev.result !== "object" ||
          ev.result.kind !== "structured"
        ) {
          this.settle(entry, {
            ok: false,
            outputText:
              ev.result &&
              typeof ev.result === "object" &&
              ev.result.kind === "text" &&
              typeof ev.result.text === "string"
                ? ev.result.text
                : "",
            aborted: false,
            stalled: false,
            error:
              "Delegated subagent completed without returning structured output",
            ...baseMeta,
          });
          return;
        }

        const validation = validateStructuredPayload(
          entry.role,
          entry.structuredSchema,
          ev.result.value,
        );
        if (!validation.ok) {
          this.settle(entry, {
            ok: false,
            outputText: safeJsonStringify(ev.result.value),
            aborted: false,
            stalled: false,
            error: `Structured output validation failed: ${validation.error}`,
            ...baseMeta,
          });
          return;
        }

        this.settle(entry, {
          ok: true,
          outputText: safeJsonStringify(ev.result.value),
          structured: ev.result.value,
          aborted: false,
          stalled: false,
          ...baseMeta,
        });
        return;
      }

      const outputText =
        ev.result &&
        typeof ev.result === "object" &&
        ev.result.kind === "text" &&
        typeof ev.result.text === "string"
          ? ev.result.text
          : "";

      this.settle(entry, {
        ok: true,
        outputText,
        aborted: false,
        stalled: false,
        ...baseMeta,
      });
      return;
    }

    const aborted = status === "cancelled" || status === "interrupted";
    this.settle(entry, {
      ok: false,
      outputText:
        ev.result &&
        typeof ev.result === "object" &&
        ev.result.kind === "text" &&
        typeof ev.result.text === "string"
          ? ev.result.text
          : "",
      aborted,
      stalled: false,
      error: formatDelegationError(status, ev.error),
      ...baseMeta,
    });
  }

  private settle(
    entry: ActiveInvocation,
    result: SubagentResult<unknown>,
  ): void {
    if (entry.settled) return;
    entry.settled = true;

    this.activeByRequestId.delete(entry.requestId);

    if (entry.hardTimer !== undefined) {
      clearTimeout(entry.hardTimer);
      entry.hardTimer = undefined;
    }
    if (entry.stallTimer !== undefined) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = undefined;
    }
    if (entry.cancelGraceTimer !== undefined) {
      clearTimeout(entry.cancelGraceTimer);
      entry.cancelGraceTimer = undefined;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }

    entry.resolve(result);
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
