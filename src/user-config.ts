import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  VALID_THINKING_LEVELS,
  type SherpaRole,
  type ThinkingLevel,
} from "./runner/types.ts";
import type {
  ClimberTier,
  SherpaModelConfig,
  SherpaUserConfig,
} from "./types.ts";

export { VALID_THINKING_LEVELS, type ThinkingLevel };

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

export const SHERPA_MODEL_SLOTS = Object.freeze([
  "default",
  "scout",
  "verifier",
  "climber",
  "advisor",
] as const);
export type SherpaModelSlot = (typeof SHERPA_MODEL_SLOTS)[number];

export const CLIMBER_TIER_SLOTS = Object.freeze([
  "default",
  "fast",
  "deep",
] as const);
export type ClimberTierSlot = (typeof CLIMBER_TIER_SLOTS)[number];

export const SHERPA_CONFIG_KEYS = Object.freeze([
  "default",
  "scout",
  "verifier",
  "climber.default",
  "climber.fast",
  "climber.deep",
  "advisor",
] as const);
export type SherpaConfigKey = (typeof SHERPA_CONFIG_KEYS)[number];

export interface SherpaClimberTierModels {
  readonly default?: string;
  readonly fast?: string;
  readonly deep?: string;
}

export interface ParsedModelSpec {
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
  readonly clear?: boolean;
  readonly canonical?: string;
}

export type ModelResolutionSource =
  | "role"
  | "climber.tier"
  | "climber.default"
  | "default"
  | "session";

export interface ResolvedModelSpec {
  /** Canonical spec string (`"provider/model"` or `"provider/model:thinking"`). */
  readonly spec: string;
  /** Explicit model ID without trailing `:thinking` suffix (`SubagentInvocation.model`). */
  readonly model: string;
  /** Optional thinking level (`SubagentInvocation.thinking`), omitted when unset. */
  readonly thinking?: ThinkingLevel;
  /** Inheritance layer that supplied this effective model. */
  readonly source: ModelResolutionSource;
}

export interface ResolvedRoleModels {
  readonly scout?: ResolvedModelSpec;
  readonly verifier?: ResolvedModelSpec;
  readonly climber: {
    readonly default?: ResolvedModelSpec;
    readonly fast?: ResolvedModelSpec;
    readonly deep?: ResolvedModelSpec;
  };
  /**
   * Present ONLY when `models.advisor` is explicitly configured.
   * Defaults to `"off"` (`undefined`) and NEVER inherits `models.default` or `sessionModel`.
   */
  readonly advisor?: ResolvedModelSpec;
  /** Returns the resolved climber spec for `"fast"` or `"deep"` (never downgrades `deep` to `fast`). */
  forClimber(tier: ClimberTier): ResolvedModelSpec | undefined;
  /** Returns the resolved spec for any `SherpaRole` (with optional `ClimberTier`). */
  forRole(role: SherpaRole, tier?: ClimberTier): ResolvedModelSpec | undefined;
}

export interface RoleInvocationModelSpec {
  /** Canonical spec string (`"provider/model"` or `"provider/model:thinking"`). */
  readonly spec: string;
  /** Model ID without trailing `:thinking` suffix (`SubagentInvocation.model`). */
  readonly model: string;
  /** Optional thinking level (`SubagentInvocation.thinking`), omitted when unset. */
  readonly thinking?: ThinkingLevel;
}

export interface SherpaRoleModelSpecs {
  /** Normalized `SherpaModelConfig` ready to pass to `SherpaControllerDeps.models`. */
  readonly controllerModels: SherpaModelConfig;
  /** Pre-split `{ model, thinking? }` entries for direct `SherpaRunner.run()` calls. */
  readonly roles: {
    readonly "sherpa-scout"?: RoleInvocationModelSpec;
    readonly "sherpa-verifier"?: RoleInvocationModelSpec;
    readonly "sherpa-climber": {
      readonly fast?: RoleInvocationModelSpec;
      readonly deep?: RoleInvocationModelSpec;
    };
    readonly "sherpa-advisor"?: RoleInvocationModelSpec;
  };
  /** `true` iff `models.advisor` is explicitly configured (not unset / `"off"`). */
  readonly advisorEnabled: boolean;
}

const VALID_THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);
const MODEL_SLOT_SET = new Set<string>(SHERPA_MODEL_SLOTS);
const CLIMBER_TIER_SET = new Set<string>(CLIMBER_TIER_SLOTS);
const MAX_MODEL_SPEC_BYTES = 1024;

// ---------------------------------------------------------------------------
// Helpers & Path Resolution
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Resolves the user model configuration path:
 * `PI_SHERPA_GLOBAL_CONFIG` env override if non-empty, else `~/.pi/agent/sherpa.json`.
 */
export function resolveSherpaConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  const override = env.PI_SHERPA_GLOBAL_CONFIG?.trim();
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome =
    homeDir?.trim() ||
    (env !== process.env
      ? (env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir())
      : os.homedir());
  return path.join(resolvedHome, ".pi", "agent", "sherpa.json");
}

export function isValidThinkingLevel(value: string): value is ThinkingLevel {
  return VALID_THINKING_SET.has(value.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Model Spec Parsing & Validation
// ---------------------------------------------------------------------------

function assertValidModelId(modelPart: string, raw: string): void {
  if (!modelPart) {
    throw new Error(
      `Invalid model specification "${raw}": missing model ID`,
    );
  }
  if (/[\s\x00-\x1f\x7f]/.test(modelPart)) {
    throw new Error(
      `Invalid model specification "${raw}": model ID must not contain whitespace or control characters`,
    );
  }
  if (
    modelPart.startsWith(":") ||
    modelPart.endsWith(":") ||
    modelPart.startsWith("/") ||
    modelPart.endsWith("/") ||
    modelPart.includes("//")
  ) {
    throw new Error(
      `Invalid model specification "${raw}": expected "provider/model" or "provider/model:<thinking>"`,
    );
  }
  if (Buffer.byteLength(modelPart, "utf8") > MAX_MODEL_SPEC_BYTES) {
    throw new Error(
      `Invalid model specification "${raw}": exceeds ${MAX_MODEL_SPEC_BYTES} bytes`,
    );
  }
}

/**
 * Parses and validates a model specification (`"provider/model"` or `"provider/model:<level>"`),
 * preserving colons inside model tags (e.g. `"ollama/qwen2.5:32b"` vs `"ollama/qwen2.5:32b:high"`).
 * Strictly rejects standalone `":level"` or bare thinking levels without an explicit model ID.
 */
export function parseModelSpec(
  raw: string,
  opts?: { readonly allowAdvisorOff?: boolean },
): ParsedModelSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Model specification cannot be empty");
  }

  const lower = trimmed.toLowerCase();
  const allowAdvisorOff = opts?.allowAdvisorOff === true;

  if (allowAdvisorOff) {
    if (lower === "off" || lower === "none") {
      return { clear: true };
    }
    if (lower === "inherit") {
      throw new Error(
        'Advisor defaults to "off" and cannot inherit the default or session model (use "off" to disable, or specify "provider/model[:thinking]")',
      );
    }
  } else {
    if (lower === "inherit" || lower === "none") {
      return { clear: true };
    }
  }

  if (VALID_THINKING_SET.has(lower)) {
    throw new Error(
      `Invalid model specification "${raw}": thinking level "${lower}" requires an explicit model ID (provider/model:${lower})`,
    );
  }

  if (trimmed.startsWith(":")) {
    throw new Error(
      `Invalid model specification "${raw}": missing model ID before "${trimmed}"`,
    );
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (!suffix) {
      throw new Error(
        `Invalid model specification "${raw}": empty suffix after ":"`,
      );
    }
    if (VALID_THINKING_SET.has(suffix)) {
      const modelPart = trimmed.slice(0, lastColon).trim();
      if (!modelPart) {
        throw new Error(
          `Invalid model specification "${raw}": missing model ID before ":${suffix}"`,
        );
      }
      const modelLower = modelPart.toLowerCase();
      if (
        modelLower === "inherit" ||
        modelLower === "none" ||
        modelLower === "off"
      ) {
        throw new Error(
          `Invalid model specification "${raw}": cannot attach ":${suffix}" to "${modelPart}"`,
        );
      }
      assertValidModelId(modelPart, raw);
      const thinking = suffix as ThinkingLevel;
      return {
        model: modelPart,
        thinking,
        canonical: `${modelPart}:${thinking}`,
      };
    }
  }

  assertValidModelId(trimmed, raw);
  return {
    model: trimmed,
    canonical: trimmed,
  };
}

function normalizeSlotSpec(
  raw: unknown,
  fieldLabel: string,
  prefix: string,
  opts?: { readonly allowAdvisorOff?: boolean },
): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    const expected = opts?.allowAdvisorOff
      ? 'a non-empty model string ("provider/model[:thinking]") or "off"'
      : 'a non-empty model string ("provider/model[:thinking]")';
    throw new Error(`${prefix}Invalid ${fieldLabel}: expected ${expected}`);
  }
  let parsed: ParsedModelSpec;
  try {
    parsed = parseModelSpec(raw, opts);
  } catch (err) {
    throw new Error(
      `${prefix}Invalid ${fieldLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed.clear || !parsed.canonical) {
    return undefined;
  }
  return parsed.canonical;
}

function normalizeClimberConfig(
  raw: unknown,
  prefix: string,
): SherpaModelConfig["climber"] {
  if (typeof raw === "string") {
    return normalizeSlotSpec(raw, '"models.climber"', prefix);
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      `${prefix}Invalid "models.climber": expected a model string or an object with optional keys ${CLIMBER_TIER_SLOTS.join(", ")}`,
    );
  }

  const out: { default?: string; fast?: string; deep?: string } = {};
  for (const [tierKey, tierVal] of Object.entries(raw)) {
    if (!CLIMBER_TIER_SET.has(tierKey)) {
      throw new Error(
        `${prefix}Unknown climber tier "${tierKey}" in "models.climber". Expected one of: ${CLIMBER_TIER_SLOTS.join(", ")}`,
      );
    }
    if (tierVal === undefined) {
      continue;
    }
    const normalized = normalizeSlotSpec(
      tierVal,
      `"models.climber.${tierKey}"`,
      prefix,
    );
    if (normalized !== undefined) {
      out[tierKey as ClimberTierSlot] = normalized;
    }
  }

  const keys = Object.keys(out);
  if (keys.length === 0) {
    return undefined;
  }
  // Collapse single-default object form back to a compact string so sherpa.json stays minimal.
  if (keys.length === 1 && out.default !== undefined) {
    return out.default;
  }
  return out;
}

/**
 * Validates and minimizes a `SherpaUserConfig` object:
 * - Rejects unknown keys, invalid slots/tiers, and standalone `:thinking` specs.
 * - Strips empty/cleared (`inherit`/`none`/`off`) fields so `sherpa.json` stays minimal.
 * - Collapses `{ climber: { default: "p/m" } }` to `{ climber: "p/m" }` and empty `models` to `{}`.
 */
export function validateSherpaUserConfig(
  raw: unknown,
  sourceLabel?: string,
): SherpaUserConfig {
  const prefix = sourceLabel ? `${sourceLabel}: ` : "";
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}Sherpa config must be a JSON object`);
  }

  for (const key of Object.keys(raw)) {
    if (key === "$schema" || key === "models") {
      continue;
    }
    throw new Error(
      `${prefix}Unknown config key "${key}". Allowed keys: models`,
    );
  }

  if (raw.models === undefined) {
    return {};
  }

  if (!isPlainObject(raw.models)) {
    throw new Error(
      `${prefix}Invalid "models": expected an object with optional keys ${SHERPA_MODEL_SLOTS.join(", ")}`,
    );
  }

  const models: {
    default?: string;
    scout?: string;
    verifier?: string;
    climber?: SherpaModelConfig["climber"];
    advisor?: string;
  } = {};

  for (const [slot, val] of Object.entries(raw.models)) {
    if (!MODEL_SLOT_SET.has(slot)) {
      throw new Error(
        `${prefix}Unknown model slot "${slot}" in "models". Expected one of: ${SHERPA_MODEL_SLOTS.join(", ")}`,
      );
    }
    if (val === undefined) {
      continue;
    }
    if (slot === "climber") {
      const normalizedClimber = normalizeClimberConfig(val, prefix);
      if (normalizedClimber !== undefined) {
        models.climber = normalizedClimber;
      }
    } else if (slot === "advisor") {
      const normalizedAdvisor = normalizeSlotSpec(
        val,
        '"models.advisor"',
        prefix,
        { allowAdvisorOff: true },
      );
      if (normalizedAdvisor !== undefined) {
        models.advisor = normalizedAdvisor;
      }
    } else {
      const normalized = normalizeSlotSpec(val, `"models.${slot}"`, prefix);
      if (normalized !== undefined) {
        models[slot as "default" | "scout" | "verifier"] = normalized;
      }
    }
  }

  return Object.keys(models).length > 0 ? { models } : {};
}

// ---------------------------------------------------------------------------
// Load & Atomic Save
// ---------------------------------------------------------------------------

/**
 * Loads and validates `~/.pi/agent/sherpa.json` (or `PI_SHERPA_GLOBAL_CONFIG`).
 * Returns `{}` when the config file does not exist yet.
 */
export function loadSherpaUserConfig(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): SherpaUserConfig {
  const filePath = resolveSherpaConfigPath(env, homeDir);
  if (!fs.existsSync(filePath)) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    const label = err instanceof SyntaxError ? "Malformed JSON in" : "Failed to read";
    throw new Error(
      `${label} sherpa config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return validateSherpaUserConfig(parsed, `sherpa config (${filePath})`);
}

/**
 * Validates, minimizes, and atomically writes `sherpa.json` via a sibling temp file + rename.
 * Ensures newly created parent directories use `0o700` permissions and the config file uses `0o600`.
 */
export function saveSherpaUserConfig(
  config: SherpaUserConfig,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  const filePath = resolveSherpaConfigPath(env, homeDir);
  const normalized = validateSherpaUserConfig(
    config,
    `sherpa config (${filePath})`,
  );

  const dir = path.dirname(filePath);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirExisted && process.platform !== "win32") {
    fs.chmodSync(dir, 0o700);
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp file cleanup errors.
    }
    throw err;
  }

  return filePath;
}

// ---------------------------------------------------------------------------
// Config Accessors & Key Mutations
// ---------------------------------------------------------------------------

export function getClimberDefaultModelSpec(
  climber: SherpaModelConfig["climber"],
): string | undefined {
  if (typeof climber === "string") {
    const trimmed = climber.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const raw = climber?.default;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getClimberTierModelSpec(
  climber: SherpaModelConfig["climber"],
  tier: ClimberTier,
): string | undefined {
  if (!climber || typeof climber === "string") {
    return undefined;
  }
  const raw = climber[tier];
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getSherpaConfigValue(
  config: SherpaUserConfig,
  key: SherpaConfigKey,
): string | undefined {
  const models = config.models;
  if (!models) {
    return undefined;
  }
  switch (key) {
    case "default":
      return models.default;
    case "scout":
      return models.scout;
    case "verifier":
      return models.verifier;
    case "climber.default":
      return getClimberDefaultModelSpec(models.climber);
    case "climber.fast":
      return getClimberTierModelSpec(models.climber, "fast");
    case "climber.deep":
      return getClimberTierModelSpec(models.climber, "deep");
    case "advisor":
      return models.advisor && models.advisor.trim().toLowerCase() !== "off"
        ? models.advisor
        : undefined;
  }
}

function updateClimberSlot(
  current: SherpaModelConfig["climber"],
  tier: ClimberTierSlot,
  value: string | undefined,
): SherpaModelConfig["climber"] {
  const next: { default?: string; fast?: string; deep?: string } =
    typeof current === "string"
      ? { default: current }
      : current
        ? { ...current }
        : {};

  if (value === undefined) {
    delete next[tier];
  } else {
    next[tier] = value;
  }

  const keys = Object.keys(next);
  if (keys.length === 0) {
    return undefined;
  }
  if (keys.length === 1 && next.default !== undefined) {
    return next.default;
  }
  return next;
}

export function setSherpaConfigKey(
  config: SherpaUserConfig,
  key: SherpaConfigKey,
  rawValue: string,
): SherpaUserConfig {
  const normalized = normalizeSlotSpec(rawValue, `"${key}"`, "", {
    allowAdvisorOff: key === "advisor",
  });
  const base = validateSherpaUserConfig(config);
  const models: {
    default?: string;
    scout?: string;
    verifier?: string;
    climber?: SherpaModelConfig["climber"];
    advisor?: string;
  } = { ...base.models };

  switch (key) {
    case "default":
    case "scout":
    case "verifier":
    case "advisor":
      if (normalized === undefined) {
        delete models[key];
      } else {
        models[key] = normalized;
      }
      break;
    case "climber.default":
    case "climber.fast":
    case "climber.deep": {
      const tier = key.slice("climber.".length) as ClimberTierSlot;
      const nextClimber = updateClimberSlot(models.climber, tier, normalized);
      if (nextClimber === undefined) {
        delete models.climber;
      } else {
        models.climber = nextClimber;
      }
      break;
    }
  }

  return Object.keys(models).length > 0 ? { models } : {};
}

export function unsetSherpaConfigKey(
  config: SherpaUserConfig,
  key: SherpaConfigKey,
): SherpaUserConfig {
  const base = validateSherpaUserConfig(config);
  const models: {
    default?: string;
    scout?: string;
    verifier?: string;
    climber?: SherpaModelConfig["climber"];
    advisor?: string;
  } = { ...base.models };

  switch (key) {
    case "default":
    case "scout":
    case "verifier":
    case "advisor":
      delete models[key];
      break;
    case "climber.default":
    case "climber.fast":
    case "climber.deep": {
      const tier = key.slice("climber.".length) as ClimberTierSlot;
      const nextClimber = updateClimberSlot(models.climber, tier, undefined);
      if (nextClimber === undefined) {
        delete models.climber;
      } else {
        models.climber = nextClimber;
      }
      break;
    }
  }

  return Object.keys(models).length > 0 ? { models } : {};
}

// ---------------------------------------------------------------------------
// Graceful Role Model Inheritance & SherpaRoleModelSpecs Conversion
// ---------------------------------------------------------------------------

function makeResolvedModelSpec(
  rawSpec: string,
  source: ModelResolutionSource,
): ResolvedModelSpec | undefined {
  const parsed = parseModelSpec(rawSpec);
  if (parsed.clear || !parsed.model || !parsed.canonical) {
    return undefined;
  }
  return {
    spec: parsed.canonical,
    model: parsed.model,
    ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
    source,
  };
}

function parseOptionalSessionModel(
  sessionModel?: string,
): ResolvedModelSpec | undefined {
  if (sessionModel === undefined) {
    return undefined;
  }
  const trimmed = sessionModel.trim();
  if (!trimmed) {
    return undefined;
  }
  return makeResolvedModelSpec(trimmed, "session");
}

function toInvocationSpec(
  resolved: ResolvedModelSpec | undefined,
): RoleInvocationModelSpec | undefined {
  if (!resolved) {
    return undefined;
  }
  return {
    spec: resolved.spec,
    model: resolved.model,
    ...(resolved.thinking !== undefined ? { thinking: resolved.thinking } : {}),
  };
}

/**
 * Resolves effective role models using graceful inheritance:
 * - `scout`           -> `models.scout ?? models.default ?? sessionModel`
 * - `verifier`        -> `models.verifier ?? models.default ?? sessionModel`
 * - `climber("fast")` -> `models.climber.fast ?? models.climber.default ?? models.default ?? sessionModel`
 * - `climber("deep")` -> `models.climber.deep ?? models.climber.default ?? models.default ?? sessionModel`
 *   (NEVER silently downgrades `deep` to `fast`!)
 * - `advisor`         -> `models.advisor` ONLY (**default `"off"` / `undefined`** —
 *   NEVER inherits `models.default` or `sessionModel`!).
 */
export function resolveRoleModels(
  config?: SherpaUserConfig,
  sessionModel?: string,
): ResolvedRoleModels {
  const normalized = config ? validateSherpaUserConfig(config) : {};
  const models = normalized.models;
  const sessionSpec = parseOptionalSessionModel(sessionModel);

  const defaultSpec = models?.default
    ? makeResolvedModelSpec(models.default, "default")
    : undefined;
  const fallbackToDefaultOrSession = defaultSpec ?? sessionSpec;

  const scout = models?.scout
    ? makeResolvedModelSpec(models.scout, "role")
    : fallbackToDefaultOrSession;

  const verifier = models?.verifier
    ? makeResolvedModelSpec(models.verifier, "role")
    : fallbackToDefaultOrSession;

  const climberDefaultRaw = getClimberDefaultModelSpec(models?.climber);
  const climberDefault = climberDefaultRaw
    ? makeResolvedModelSpec(climberDefaultRaw, "climber.default")
    : fallbackToDefaultOrSession;

  const climberFastRaw = getClimberTierModelSpec(models?.climber, "fast");
  const climberFast = climberFastRaw
    ? makeResolvedModelSpec(climberFastRaw, "climber.tier")
    : climberDefault;

  const climberDeepRaw = getClimberTierModelSpec(models?.climber, "deep");
  const climberDeep = climberDeepRaw
    ? makeResolvedModelSpec(climberDeepRaw, "climber.tier")
    : climberDefault;

  // CRITICAL INVARIANT: Advisor NEVER inherits models.default or sessionModel.
  const advisor =
    models?.advisor && models.advisor.toLowerCase() !== "off"
      ? makeResolvedModelSpec(models.advisor, "role")
      : undefined;

  const climber = {
    ...(climberDefault !== undefined ? { default: climberDefault } : {}),
    ...(climberFast !== undefined ? { fast: climberFast } : {}),
    ...(climberDeep !== undefined ? { deep: climberDeep } : {}),
  };

  return {
    ...(scout !== undefined ? { scout } : {}),
    ...(verifier !== undefined ? { verifier } : {}),
    climber,
    ...(advisor !== undefined ? { advisor } : {}),
    forClimber(tier: ClimberTier): ResolvedModelSpec | undefined {
      return tier === "deep" ? climberDeep : climberFast;
    },
    forRole(
      role: SherpaRole,
      tier?: ClimberTier,
    ): ResolvedModelSpec | undefined {
      switch (role) {
        case "sherpa-scout":
          return scout;
        case "sherpa-verifier":
          return verifier;
        case "sherpa-climber":
          return tier === "deep"
            ? climberDeep
            : tier === "fast"
              ? climberFast
              : climberDefault;
        case "sherpa-advisor":
          return advisor;
      }
    },
  };
}

/**
 * Converts `SherpaUserConfig` (+ optional active Pi `sessionModel`) into
 * `SherpaRoleModelSpecs`, matching both `SherpaControllerDeps.models`
 * (`src/controller.ts`) and `SubagentInvocation` (`src/runner/types.ts`).
 */
export function toSherpaRoleModelSpecs(
  config?: SherpaUserConfig,
  sessionModel?: string,
): SherpaRoleModelSpecs {
  const normalized = config ? validateSherpaUserConfig(config) : {};
  const resolved = resolveRoleModels(normalized, sessionModel);
  const sessionSpec = parseOptionalSessionModel(sessionModel);

  const effectiveDefault = normalized.models?.default ?? sessionSpec?.spec;
  const controllerModels: SherpaModelConfig = {
    ...(effectiveDefault !== undefined ? { default: effectiveDefault } : {}),
    ...(normalized.models?.scout !== undefined
      ? { scout: normalized.models.scout }
      : {}),
    ...(normalized.models?.verifier !== undefined
      ? { verifier: normalized.models.verifier }
      : {}),
    ...(normalized.models?.climber !== undefined
      ? { climber: normalized.models.climber }
      : {}),
    ...(normalized.models?.advisor !== undefined
      ? { advisor: normalized.models.advisor }
      : {}),
  };

  const scoutRole = toInvocationSpec(resolved.scout);
  const verifierRole = toInvocationSpec(resolved.verifier);
  const fastRole = toInvocationSpec(resolved.climber.fast);
  const deepRole = toInvocationSpec(resolved.climber.deep);
  const advisorRole = toInvocationSpec(resolved.advisor);

  return {
    controllerModels,
    roles: {
      ...(scoutRole !== undefined ? { "sherpa-scout": scoutRole } : {}),
      ...(verifierRole !== undefined
        ? { "sherpa-verifier": verifierRole }
        : {}),
      "sherpa-climber": {
        ...(fastRole !== undefined ? { fast: fastRole } : {}),
        ...(deepRole !== undefined ? { deep: deepRole } : {}),
      },
      ...(advisorRole !== undefined ? { "sherpa-advisor": advisorRole } : {}),
    },
    advisorEnabled: advisorRole !== undefined,
  };
}

/**
 * Renders a concise, human-readable summary of effective role models for
 * headless / non-UI `/sherpa models` text fallback.
 */
export function formatSherpaModelsSummary(
  config: SherpaUserConfig,
  sessionModel?: string,
  configPath?: string,
): string {
  const normalized = validateSherpaUserConfig(config);
  const resolved = resolveRoleModels(normalized, sessionModel);
  const sessionText = sessionModel?.trim() || "session default";

  const describeInherited = (
    explicit: string | undefined,
    effective: ResolvedModelSpec | undefined,
  ): string => {
    if (explicit) return explicit;
    if (effective) {
      if (effective.source === "climber.default") {
        return `inherit → Climber (${effective.spec})`;
      }
      return `inherit (${effective.spec})`;
    }
    return `inherit (${sessionText})`;
  };

  const lines: string[] = [
    `pi-sherpa models${configPath ? ` (${configPath})` : ""}`,
    `  Default (all roles): ${
      normalized.models?.default ?? `inherit (${sessionText})`
    }`,
    `  Scout:               ${describeInherited(
      normalized.models?.scout,
      resolved.scout,
    )}`,
    `  Verifier:            ${describeInherited(
      normalized.models?.verifier,
      resolved.verifier,
    )}`,
    `  Climber (default):   ${describeInherited(
      getClimberDefaultModelSpec(normalized.models?.climber),
      resolved.climber.default,
    )}`,
    `  Climber (fast):      ${describeInherited(
      getClimberTierModelSpec(normalized.models?.climber, "fast"),
      resolved.climber.fast,
    )}`,
    `  Climber (deep):      ${describeInherited(
      getClimberTierModelSpec(normalized.models?.climber, "deep"),
      resolved.climber.deep,
    )}`,
    `  Advisor:             ${resolved.advisor ? resolved.advisor.spec : "off"}`,
  ];

  return lines.join("\n");
}
