import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { isAdvisorEnabled, resolveRoleModel } from "../src/controller.ts";
import {
  SHERPA_MODELS_OVERLAY_SLOTS,
  SherpaModelsOverlayComponent,
  formatOverlaySlotValue,
  getAvailableModels,
  getSessionModelLabel,
  handleModelsCommand,
  isModelReasoningCapable,
  type ModelsCommandOptions,
} from "../src/extension/models-ui.ts";
import { parseModelAndThinking } from "../src/runner/pi-subagents.ts";
import type { SherpaUserConfig } from "../src/types.ts";
import {
  VALID_THINKING_LEVELS,
  formatSherpaModelsSummary,
  getClimberDefaultModelSpec,
  getClimberTierModelSpec,
  getSherpaConfigValue,
  isValidThinkingLevel,
  loadSherpaUserConfig,
  parseModelSpec,
  resolveRoleModels,
  resolveSherpaConfigPath,
  saveSherpaUserConfig,
  setSherpaConfigKey,
  toSherpaRoleModelSpecs,
  unsetSherpaConfigKey,
  validateSherpaUserConfig,
} from "../src/user-config.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pi-sherpa-config-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. Config Path Resolution & Atomic Load / Save Minimalism
// ---------------------------------------------------------------------------

describe("sherpa user-config path resolution & atomic load/save", () => {
  it("resolves ~/.pi/agent/sherpa.json by default and honors PI_SHERPA_GLOBAL_CONFIG", () => {
    const fakeHome = makeTempDir("home-");

    assert.equal(
      resolveSherpaConfigPath({}, fakeHome),
      path.join(fakeHome, ".pi", "agent", "sherpa.json"),
    );
    assert.equal(
      resolveSherpaConfigPath({ HOME: fakeHome }),
      path.join(fakeHome, ".pi", "agent", "sherpa.json"),
    );

    const customPath = path.join(fakeHome, "custom", "my-sherpa.json");
    assert.equal(
      resolveSherpaConfigPath(
        { HOME: fakeHome, PI_SHERPA_GLOBAL_CONFIG: `  ${customPath}  ` },
      ),
      path.resolve(customPath),
    );
  });

  it("returns {} when absent, creates 0o700 dir and 0o600 file atomically, and strips redundant fields", () => {
    const root = makeTempDir("atomic-");
    const nestedDir = path.join(root, "private-agent");
    const cfgPath = path.join(nestedDir, "sherpa.json");
    const env: NodeJS.ProcessEnv = { PI_SHERPA_GLOBAL_CONFIG: cfgPath };

    assert.deepEqual(loadSherpaUserConfig(env), {});

    const saved = saveSherpaUserConfig(
      {
        models: {
          default: "anthropic/claude-sonnet-4:HIGH",
          scout: "inherit",
          verifier: "none",
          climber: {
            default: "openai/gpt-5:Medium",
            fast: "inherit",
            deep: undefined,
          },
          advisor: "off",
        },
      },
      env,
    );
    assert.equal(saved, cfgPath);
    assert.equal(fs.existsSync(cfgPath), true);

    // No temp files left behind
    const entries = fs.readdirSync(nestedDir);
    assert.deepEqual(entries, ["sherpa.json"]);

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(nestedDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }

    // Strips inherit/none/off and collapses single-default climber object to compact string
    const rawDisk = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(rawDisk, {
      models: {
        default: "anthropic/claude-sonnet-4:high",
        climber: "openai/gpt-5:medium",
      },
    });
    assert.deepEqual(loadSherpaUserConfig(env), rawDisk);

    // Saving empty/all-inherited/advisor-off collapses cleanly to {}
    saveSherpaUserConfig(
      {
        models: {
          default: "inherit",
          climber: {},
          advisor: "off",
        },
      },
      env,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, "utf8")), {});
    assert.deepEqual(loadSherpaUserConfig(env), {});
  });

  it("throws descriptive errors on malformed JSON, non-objects, and unknown keys/slots/tiers", () => {
    const dir = makeTempDir("malformed-");
    const cfgPath = path.join(dir, "sherpa.json");
    const env: NodeJS.ProcessEnv = { PI_SHERPA_GLOBAL_CONFIG: cfgPath };

    fs.writeFileSync(cfgPath, "{ broken", "utf8");
    assert.throws(
      () => loadSherpaUserConfig(env),
      /Malformed JSON in sherpa config/,
    );

    fs.writeFileSync(cfgPath, "[]", "utf8");
    assert.throws(
      () => loadSherpaUserConfig(env),
      /Sherpa config must be a JSON object/,
    );

    assert.throws(
      () => validateSherpaUserConfig({ modles: { default: "openai/gpt-5" } }),
      /Unknown config key "modles"/,
    );
    assert.throws(
      () => validateSherpaUserConfig({ models: "openai/gpt-5" }),
      /Invalid "models": expected an object/,
    );
    assert.throws(
      () => validateSherpaUserConfig({ models: { planner: "openai/gpt-5" } }),
      /Unknown model slot "planner"/,
    );
    assert.throws(
      () =>
        validateSherpaUserConfig({
          models: { climber: { turbo: "openai/gpt-5" } },
        }),
      /Unknown climber tier "turbo"/,
    );
    assert.throws(
      () => validateSherpaUserConfig({ models: { climber: 42 } }),
      /Invalid "models\.climber"/,
    );
    assert.throws(
      () => validateSherpaUserConfig({ models: { default: "" } }),
      /Invalid "models\.default"/,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Model Spec Validation (including standalone :thinking rejection)
// ---------------------------------------------------------------------------

describe("model spec validation & standalone :thinking rejection", () => {
  it("accepts provider/model, provider/model:<level> for all 7 levels, and preserves colon model tags", () => {
    assert.deepEqual(parseModelSpec("anthropic/claude-sonnet-4"), {
      model: "anthropic/claude-sonnet-4",
      canonical: "anthropic/claude-sonnet-4",
    });

    for (const level of VALID_THINKING_LEVELS) {
      assert.equal(isValidThinkingLevel(level), true);
      assert.equal(isValidThinkingLevel(level.toUpperCase()), true);
      assert.deepEqual(
        parseModelSpec(`openai/gpt-5:${level.toUpperCase()}`),
        {
          model: "openai/gpt-5",
          thinking: level,
          canonical: `openai/gpt-5:${level}`,
        },
      );
    }
    assert.equal(isValidThinkingLevel("turbo"), false);

    // Colon tags inside model names (e.g. ollama) + nested provider paths
    assert.deepEqual(parseModelSpec("ollama/qwen2.5:32b"), {
      model: "ollama/qwen2.5:32b",
      canonical: "ollama/qwen2.5:32b",
    });
    assert.deepEqual(parseModelSpec("ollama/qwen2.5:32b:xhigh"), {
      model: "ollama/qwen2.5:32b",
      thinking: "xhigh",
      canonical: "ollama/qwen2.5:32b:xhigh",
    });
    assert.deepEqual(
      parseModelSpec("openrouter/anthropic/claude-sonnet-4:max"),
      {
        model: "openrouter/anthropic/claude-sonnet-4",
        thinking: "max",
        canonical: "openrouter/anthropic/claude-sonnet-4:max",
      },
    );

    assert.deepEqual(parseModelSpec("inherit"), { clear: true });
    assert.deepEqual(parseModelSpec("NONE"), { clear: true });
    assert.deepEqual(parseModelSpec("off", { allowAdvisorOff: true }), {
      clear: true,
    });
    assert.deepEqual(parseModelSpec("none", { allowAdvisorOff: true }), {
      clear: true,
    });
  });

  it("strictly rejects standalone :level, bare thinking levels, malformed specs, and inherit on advisor", () => {
    const rejectedSpecs = [
      "",
      "   ",
      ":off",
      ":minimal",
      ":low",
      ":medium",
      ":high",
      ":xhigh",
      ":max",
      ":unknown",
      "high",
      "medium",
      "low",
      "xhigh",
      "minimal",
      "max",
      "inherit:high",
      "none:low",
      "off:medium",
      "openai/gpt-5:",
      "openai/",
      "/gpt-5",
      "openai//gpt-5",
      "openai/gpt 5",
      "openai/gpt-5\nhigh",
    ];

    for (const bad of rejectedSpecs) {
      assert.throws(
        () => parseModelSpec(bad),
        Error,
        `expected parseModelSpec(${JSON.stringify(bad)}) to throw`,
      );
      assert.throws(() => validateSherpaUserConfig({ models: { default: bad } }));
      assert.throws(() => validateSherpaUserConfig({ models: { scout: bad } }));
      assert.throws(() => validateSherpaUserConfig({ models: { verifier: bad } }));
      assert.throws(() => validateSherpaUserConfig({ models: { climber: bad } }));
      assert.throws(() =>
        validateSherpaUserConfig({ models: { climber: { default: bad } } }),
      );
      assert.throws(() =>
        validateSherpaUserConfig({ models: { climber: { fast: bad } } }),
      );
      assert.throws(() =>
        validateSherpaUserConfig({ models: { climber: { deep: bad } } }),
      );
      assert.throws(() => validateSherpaUserConfig({ models: { advisor: bad } }));
    }

    // "off" is rejected on non-advisor slots
    assert.throws(() => parseModelSpec("off"), /requires an explicit model ID/);
    assert.throws(() => validateSherpaUserConfig({ models: { default: "off" } }));

    // "inherit" is strictly rejected on advisor
    assert.throws(
      () => parseModelSpec("inherit", { allowAdvisorOff: true }),
      /cannot inherit/i,
    );
    assert.throws(
      () => validateSherpaUserConfig({ models: { advisor: "inherit" } }),
      /cannot inherit/i,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Climber String vs Object Forms & Key Mutations
// ---------------------------------------------------------------------------

describe("climber string vs object forms & key mutations", () => {
  it("promotes climber string <-> object cleanly and stays minimal on unset", () => {
    let cfg: SherpaUserConfig = {};

    cfg = setSherpaConfigKey(cfg, "climber.default", "anthropic/claude-sonnet-4:medium");
    assert.deepEqual(cfg, {
      models: { climber: "anthropic/claude-sonnet-4:medium" },
    });
    assert.equal(getClimberDefaultModelSpec(cfg.models?.climber), "anthropic/claude-sonnet-4:medium");
    assert.equal(getClimberTierModelSpec(cfg.models?.climber, "fast"), undefined);
    assert.equal(getClimberTierModelSpec(cfg.models?.climber, "deep"), undefined);

    // Adding fast tier promotes string to object preserving default
    cfg = setSherpaConfigKey(cfg, "climber.fast", "anthropic/claude-haiku-4:low");
    cfg = setSherpaConfigKey(cfg, "climber.deep", "anthropic/claude-opus-4:high");
    assert.deepEqual(cfg, {
      models: {
        climber: {
          default: "anthropic/claude-sonnet-4:medium",
          fast: "anthropic/claude-haiku-4:low",
          deep: "anthropic/claude-opus-4:high",
        },
      },
    });
    assert.equal(getSherpaConfigValue(cfg, "climber.default"), "anthropic/claude-sonnet-4:medium");
    assert.equal(getSherpaConfigValue(cfg, "climber.fast"), "anthropic/claude-haiku-4:low");
    assert.equal(getSherpaConfigValue(cfg, "climber.deep"), "anthropic/claude-opus-4:high");

    // Unsetting tiers collapses { default } back to a plain string
    cfg = unsetSherpaConfigKey(cfg, "climber.fast");
    cfg = unsetSherpaConfigKey(cfg, "climber.deep");
    assert.deepEqual(cfg, {
      models: { climber: "anthropic/claude-sonnet-4:medium" },
    });

    // Setting only fast without default stores { fast }
    cfg = unsetSherpaConfigKey(cfg, "climber.default");
    assert.deepEqual(cfg, {});
    cfg = setSherpaConfigKey(cfg, "climber.fast", "anthropic/claude-haiku-4");
    assert.deepEqual(cfg, {
      models: { climber: { fast: "anthropic/claude-haiku-4" } },
    });

    // Advisor sets and clears to off (omitted)
    cfg = setSherpaConfigKey(cfg, "advisor", "openai/o3:HIGH");
    assert.equal(getSherpaConfigValue(cfg, "advisor"), "openai/o3:high");
    cfg = setSherpaConfigKey(cfg, "advisor", "off");
    assert.equal(getSherpaConfigValue(cfg, "advisor"), undefined);
    assert.equal("advisor" in (cfg.models ?? {}), false);
  });
});

// ---------------------------------------------------------------------------
// 4. Graceful Inheritance Chain & SherpaRoleModelSpecs Conversion
// ---------------------------------------------------------------------------

describe("resolveRoleModels & toSherpaRoleModelSpecs inheritance chain", () => {
  it("inherits sessionModel for all standard roles while keeping advisor strictly off", () => {
    const resolved = resolveRoleModels({}, "anthropic/claude-sonnet-4:medium");
    assert.deepEqual(resolved.scout, {
      spec: "anthropic/claude-sonnet-4:medium",
      model: "anthropic/claude-sonnet-4",
      thinking: "medium",
      source: "session",
    });
    assert.deepEqual(resolved.verifier, resolved.scout);
    assert.deepEqual(resolved.climber.default, resolved.scout);
    assert.deepEqual(resolved.forClimber("fast"), resolved.scout);
    assert.deepEqual(resolved.forClimber("deep"), resolved.scout);
    assert.equal(resolved.advisor, undefined);
    assert.equal(resolved.forRole("sherpa-advisor"), undefined);

    // Without sessionModel either -> all undefined
    const bare = resolveRoleModels({});
    assert.equal(bare.scout, undefined);
    assert.equal(bare.verifier, undefined);
    assert.equal(bare.forClimber("fast"), undefined);
    assert.equal(bare.forClimber("deep"), undefined);
    assert.equal(bare.advisor, undefined);
  });

  it("never lets advisor inherit models.default or sessionModel, and enables advisor only when explicitly configured", () => {
    const withDefaultOnly = resolveRoleModels(
      { models: { default: "openai/gpt-5:high" } },
      "anthropic/claude-sonnet-4",
    );
    assert.equal(withDefaultOnly.scout?.spec, "openai/gpt-5:high");
    assert.equal(withDefaultOnly.verifier?.spec, "openai/gpt-5:high");
    assert.equal(withDefaultOnly.forClimber("fast")?.spec, "openai/gpt-5:high");
    assert.equal(withDefaultOnly.forClimber("deep")?.spec, "openai/gpt-5:high");
    assert.equal(withDefaultOnly.advisor, undefined);

    const specsOff = toSherpaRoleModelSpecs(
      { models: { default: "openai/gpt-5:high", advisor: "off" } },
      "anthropic/claude-sonnet-4",
    );
    assert.equal(specsOff.advisorEnabled, false);
    assert.equal(specsOff.roles["sherpa-advisor"], undefined);
    assert.equal(isAdvisorEnabled(specsOff.controllerModels), false);
    assert.equal(resolveRoleModel(specsOff.controllerModels, "sherpa-advisor"), undefined);

    const specsOn = toSherpaRoleModelSpecs(
      {
        models: {
          default: "openai/gpt-5:medium",
          advisor: "anthropic/claude-opus-4:xhigh",
        },
      },
      "anthropic/claude-sonnet-4",
    );
    assert.equal(specsOn.advisorEnabled, true);
    assert.deepEqual(specsOn.roles["sherpa-advisor"], {
      spec: "anthropic/claude-opus-4:xhigh",
      model: "anthropic/claude-opus-4",
      thinking: "xhigh",
    });
    assert.equal(isAdvisorEnabled(specsOn.controllerModels), true);
    assert.equal(
      resolveRoleModel(specsOn.controllerModels, "sherpa-advisor"),
      "anthropic/claude-opus-4:xhigh",
    );
  });

  it("resolves climber fast/deep independently and NEVER silently downgrades deep to fast", () => {
    // Case A: only climber.fast set, fallback to sessionModel
    const fastOnlySession = resolveRoleModels(
      { models: { climber: { fast: "anthropic/claude-haiku-4:low" } } },
      "anthropic/claude-sonnet-4",
    );
    assert.equal(fastOnlySession.forClimber("fast")?.spec, "anthropic/claude-haiku-4:low");
    assert.equal(fastOnlySession.forClimber("fast")?.source, "climber.tier");
    assert.equal(fastOnlySession.forClimber("deep")?.spec, "anthropic/claude-sonnet-4");
    assert.equal(fastOnlySession.forClimber("deep")?.source, "session");

    // Case B: climber.fast + models.default -> deep inherits models.default (NOT fast)
    const fastAndDefault = resolveRoleModels(
      {
        models: {
          default: "openai/gpt-5:medium",
          climber: { fast: "anthropic/claude-haiku-4" },
        },
      },
      "anthropic/claude-sonnet-4",
    );
    assert.equal(fastAndDefault.forClimber("fast")?.spec, "anthropic/claude-haiku-4");
    assert.equal(fastAndDefault.forClimber("deep")?.spec, "openai/gpt-5:medium");
    assert.equal(fastAndDefault.forClimber("deep")?.source, "default");

    // Case C: climber.default + climber.fast + models.default -> deep inherits climber.default (NOT fast)
    const fastAndClimberDefault = resolveRoleModels(
      {
        models: {
          default: "openai/gpt-5",
          climber: {
            default: "anthropic/claude-sonnet-4:medium",
            fast: "anthropic/claude-haiku-4",
          },
        },
      },
      "google/gemini-2.5-pro",
    );
    assert.equal(fastAndClimberDefault.forClimber("fast")?.spec, "anthropic/claude-haiku-4");
    assert.equal(
      fastAndClimberDefault.forClimber("deep")?.spec,
      "anthropic/claude-sonnet-4:medium",
    );
    assert.equal(fastAndClimberDefault.forClimber("deep")?.source, "climber.default");

    // Case D: climber string form applies to both fast and deep
    const climberString = resolveRoleModels(
      {
        models: {
          default: "openai/gpt-5",
          climber: "anthropic/claude-sonnet-4:high",
        },
      },
    );
    assert.equal(climberString.forClimber("fast")?.spec, "anthropic/claude-sonnet-4:high");
    assert.equal(climberString.forClimber("deep")?.spec, "anthropic/claude-sonnet-4:high");
    assert.equal(climberString.forClimber("deep")?.source, "climber.default");
  });

  it("produces SherpaRoleModelSpecs consistent with src/controller.ts and src/runner/pi-subagents.ts", () => {
    const cfg: SherpaUserConfig = {
      models: {
        default: "openai/gpt-5:medium",
        scout: "anthropic/claude-haiku-4",
        verifier: "openai/gpt-5:xhigh",
        climber: {
          default: "anthropic/claude-sonnet-4:medium",
          fast: "anthropic/claude-haiku-4:low",
          deep: "anthropic/claude-opus-4:high",
        },
        advisor: "openai/o3:max",
      },
    };

    const specs = toSherpaRoleModelSpecs(cfg, "google/gemini-2.5-pro");
    assert.equal(specs.advisorEnabled, true);

    // Cross-check every role against controller.resolveRoleModel + pi-subagents.parseModelAndThinking
    const checks: Array<{
      role: "sherpa-scout" | "sherpa-verifier" | "sherpa-climber" | "sherpa-advisor";
      tier?: "fast" | "deep";
      expectedSpec: string;
      expectedModel: string;
      expectedThinking?: string;
    }> = [
      {
        role: "sherpa-scout",
        expectedSpec: "anthropic/claude-haiku-4",
        expectedModel: "anthropic/claude-haiku-4",
      },
      {
        role: "sherpa-verifier",
        expectedSpec: "openai/gpt-5:xhigh",
        expectedModel: "openai/gpt-5",
        expectedThinking: "xhigh",
      },
      {
        role: "sherpa-climber",
        tier: "fast",
        expectedSpec: "anthropic/claude-haiku-4:low",
        expectedModel: "anthropic/claude-haiku-4",
        expectedThinking: "low",
      },
      {
        role: "sherpa-climber",
        tier: "deep",
        expectedSpec: "anthropic/claude-opus-4:high",
        expectedModel: "anthropic/claude-opus-4",
        expectedThinking: "high",
      },
      {
        role: "sherpa-advisor",
        expectedSpec: "openai/o3:max",
        expectedModel: "openai/o3",
        expectedThinking: "max",
      },
    ];

    for (const c of checks) {
      const ctrlRaw = resolveRoleModel(specs.controllerModels, c.role, c.tier);
      assert.equal(ctrlRaw, c.expectedSpec);
      const parsed = parseModelAndThinking(ctrlRaw);
      assert.equal(parsed.model, c.expectedModel);
      assert.equal(parsed.thinking, c.expectedThinking);

      const roleEntry =
        c.role === "sherpa-climber"
          ? specs.roles["sherpa-climber"][c.tier!]
          : specs.roles[c.role];
      assert.equal(roleEntry?.spec, c.expectedSpec);
      assert.equal(roleEntry?.model, c.expectedModel);
      assert.equal(roleEntry?.thinking, c.expectedThinking);
    }

    // Empty config without sessionModel leaves controllerModels empty so pi-subagents inherits session
    const emptySpecs = toSherpaRoleModelSpecs({});
    assert.deepEqual(emptySpecs.controllerModels, {});
    assert.equal(emptySpecs.advisorEnabled, false);
    assert.equal(emptySpecs.roles["sherpa-scout"], undefined);
    assert.equal(emptySpecs.roles["sherpa-climber"].fast, undefined);
    assert.equal(emptySpecs.roles["sherpa-climber"].deep, undefined);
  });

  it("formats a clear human-readable models summary", () => {
    const text = formatSherpaModelsSummary(
      {
        models: {
          climber: { fast: "anthropic/claude-haiku-4" },
        },
      },
      "anthropic/claude-sonnet-4",
      "/tmp/sherpa.json",
    );
    assert.match(text, /pi-sherpa models \(\/tmp\/sherpa\.json\)/);
    assert.match(text, /Default \(all roles\):\s+inherit \(anthropic\/claude-sonnet-4\)/);
    assert.match(text, /Climber \(fast\):\s+anthropic\/claude-haiku-4/);
    assert.match(text, /Climber \(deep\):\s+inherit \(anthropic\/claude-sonnet-4\)/);
    assert.match(text, /Advisor:\s+off/);
  });
});

// ---------------------------------------------------------------------------
// 5. /sherpa models Interactive Overlay & Fallback Tests
// ---------------------------------------------------------------------------

describe("/sherpa models overlay UI & non-UI fallback", () => {
  it("renders all 8 slots, exact box geometry, filtering, reasoning hotkeys, r shortcut, Backspace clear, Advisor off, and Esc close", () => {
    const dir = makeTempDir("overlay-");
    const cfgPath = path.join(dir, "sherpa.json");
    const configOpts: ModelsCommandOptions = {
      env: { PI_SHERPA_GLOBAL_CONFIG: cfgPath },
    };
    let closed = false;
    let renderCount = 0;

    const overlay = new SherpaModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
        { id: "openai/o3", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      configOpts,
      theme: {
        fg: (_token, text) => `\x1b[36m${text}\x1b[0m`,
        bold: (text) => `\x1b[1m${text}\x1b[22m`,
      },
      onRequestRender: () => {
        renderCount++;
      },
      onClose: () => {
        closed = true;
      },
    });

    const assertBoxGeometry = (lines: string[], width: number) => {
      assert.ok(lines.length >= 6);
      assert.match(lines[0]!, /┌─ .*pi-sherpa Models.*─+┐/);
      assert.match(lines[lines.length - 1]!, /└─+┘/);
      for (const line of lines) {
        assert.equal(
          visibleWidth(line),
          width,
          `expected visibleWidth=${width}, got ${visibleWidth(line)}: ${JSON.stringify(line)}`,
        );
      }
    };

    for (const width of [40, 72, 100]) {
      assertBoxGeometry(overlay.render(width), width);
    }

    const initial = overlay.render(100).join("\n");
    assert.match(initial, /Default \(all roles\)/);
    assert.match(initial, /Scout/);
    assert.match(initial, /Verifier/);
    assert.match(initial, /Climber \(default\)/);
    assert.match(initial, /Climber \(fast\)/);
    assert.match(initial, /Climber \(deep\)/);
    assert.match(initial, /Advisor \(off by default\)/);
    assert.match(initial, /Reset all to inherit/);
    assert.match(initial, /inherit \(anthropic\/claude-sonnet-4\)/);
    assert.match(initial, /Advisor \(off by default\)\s+.*off/);
    assert.doesNotMatch(initial, /\[r reasoning\]/);
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Pressing 'r' on inherited Default slot is a no-op
    overlay.handleInput("r");
    assert.equal(overlay.getActiveSubViewKind(), "none");

    // Row 1: Scout -> pick non-reasoning haiku (saves immediately without reasoning picker)
    overlay.handleInput("\x1b[B"); // Scout
    assert.equal(overlay.getSelectedSlot().id, "scout");
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "model_picker");
    // Type-to-filter for "haiku"
    for (const ch of "haiku") overlay.handleInput(ch);
    assert.match(overlay.render(80).join("\n"), /Filter:.*haiku/);
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "none");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.scout,
      "anthropic/claude-haiku-4",
    );
    // Non-reasoning model still hides [r reasoning]
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Row 2: Verifier -> filter "opus", choose reasoning-capable opus, pick 'h' (high)
    overlay.handleInput("\x1b[B"); // Verifier
    assert.equal(overlay.getSelectedSlot().id, "verifier");
    overlay.handleInput(" "); // Space opens picker too
    for (const ch of "opus") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "reasoning_picker");
    assertBoxGeometry(overlay.render(80), 80);
    overlay.handleInput("h");
    assert.equal(overlay.getActiveSubViewKind(), "none");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.verifier,
      "anthropic/claude-opus-4:high",
    );
    assert.equal(overlay.canEditReasoningForSelectedSlot(), true);
    assert.match(overlay.render(100).join("\n"), /\[r reasoning\]/);

    // Press 'r' on Verifier to change reasoning -> 'x' (xhigh)
    overlay.handleInput("r");
    assert.equal(overlay.getActiveSubViewKind(), "reasoning_picker");
    overlay.handleInput("x");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.verifier,
      "anthropic/claude-opus-4:xhigh",
    );

    // Backspace clears Verifier back to inherit
    overlay.handleInput("\x7f");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.verifier,
      undefined,
    );
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Row 3: Climber (default) -> set opus:medium, check Climber (fast) & (deep) show inherit → Climber
    overlay.handleInput("\x1b[B"); // Climber (default)
    assert.equal(overlay.getSelectedSlot().id, "climber.default");
    overlay.handleInput("\r");
    // Test filter Backspace + Esc clear filter behavior
    overlay.handleInput("z");
    overlay.handleInput("z");
    assert.match(overlay.render(80).join("\n"), /No matching models/);
    overlay.handleInput("\x7f"); // deletes one 'z'
    overlay.handleInput("\x1b"); // Esc clears remaining filter instead of closing picker
    assert.equal(overlay.getActiveSubViewKind(), "model_picker");
    for (const ch of "opus") overlay.handleInput(ch);
    overlay.handleInput("\r");
    overlay.handleInput("m");
    assert.match(
      overlay.render(100).join("\n"),
      /inherit → Climber \(anthropic\/claude-opus-4:medium\)/,
    );

    // Row 4: Climber (fast) -> set haiku; Row 5: Climber (deep) STILL inherits Climber (default), NOT fast!
    overlay.handleInput("\x1b[B"); // Climber (fast)
    assert.equal(overlay.getSelectedSlot().id, "climber.fast");
    overlay.handleInput("\r");
    for (const ch of "haiku") overlay.handleInput(ch);
    overlay.handleInput("\r");
    const deepSlot = SHERPA_MODELS_OVERLAY_SLOTS.find(
      (s) => s.id === "climber.deep",
    )!;
    assert.equal(
      formatOverlaySlotValue(
        loadSherpaUserConfig(configOpts.env),
        deepSlot,
        "anthropic/claude-sonnet-4",
      ),
      "inherit → Climber (anthropic/claude-opus-4:medium)",
    );

    // Row 6: Advisor (off by default)
    overlay.handleInput("\x1b[B"); // Climber (deep)
    overlay.handleInput("\x1b[B"); // Advisor
    assert.equal(overlay.getSelectedSlot().id, "advisor");
    const advisorView = overlay.render(100).join("\n");
    assert.match(advisorView, /\[Backspace off\]/);
    assert.doesNotMatch(advisorView, /\[Backspace inherit\]/);

    // Advisor picker shows "Off (disabled)" (NEVER "Inherit") and custom input rejects "inherit"
    overlay.handleInput("\r");
    const advisorPicker = overlay.render(100).join("\n");
    assert.match(advisorPicker, /Off \(disabled\)/);
    assert.doesNotMatch(advisorPicker, /Inherit \(clear override\)/);
    overlay.handleInput("\x1b[B"); // Custom provider/model...
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "custom_input");
    for (const ch of "inherit") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.match(overlay.render(100).join("\n"), /cannot inherit/i);
    assert.equal(loadSherpaUserConfig(configOpts.env).models?.advisor, undefined);

    // Cancel custom input, pick openai/o3 with 'a' (max)
    overlay.handleInput("\x1b");
    overlay.handleInput("\r");
    for (const ch of "o3") overlay.handleInput(ch);
    overlay.handleInput("\r");
    overlay.handleInput("a");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.advisor,
      "openai/o3:max",
    );

    // Backspace clears Advisor back to off
    overlay.handleInput("\x7f");
    assert.equal(loadSherpaUserConfig(configOpts.env).models?.advisor, undefined);

    // Row 7: Reset all to inherit
    overlay.handleInput("\x1b[B");
    assert.equal(overlay.getSelectedSlot().id, "reset");
    overlay.handleInput("\r");
    assert.deepEqual(loadSherpaUserConfig(configOpts.env), {});

    // Esc closes overlay
    overlay.handleInput("\x1b");
    assert.equal(closed, true);
    assert.ok(renderCount > 0);
  });

  it("validates custom input (:high rejection, reasoning prompt, direct :level save) and Esc cancel from reasoning picker", () => {
    const dir = makeTempDir("overlay-custom-");
    const cfgPath = path.join(dir, "sherpa.json");
    const configOpts: ModelsCommandOptions = {
      env: { PI_SHERPA_GLOBAL_CONFIG: cfgPath },
    };

    const overlay = new SherpaModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-opus-4", reasoning: true },
        { id: "anthropic/claude-haiku-4", reasoning: false },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      configOpts,
      onClose: () => {},
    });

    // Open Default -> Custom input
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B"); // Custom provider/model...
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "custom_input");

    // Standalone :high is rejected inline without saving
    for (const ch of ":high") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "custom_input");
    assert.match(overlay.render(100).join("\n"), /missing model ID/i);
    assert.deepEqual(loadSherpaUserConfig(configOpts.env), {});

    // Cancel custom input, reopen, enter reasoning-capable model without level -> opens reasoning picker
    overlay.handleInput("\x1b");
    assert.equal(overlay.getActiveSubViewKind(), "none");
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    for (const ch of "anthropic/claude-opus-4") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "reasoning_picker");

    // Esc from reasoning picker cancels without saving
    overlay.handleInput("\x1b");
    assert.equal(overlay.getActiveSubViewKind(), "none");
    assert.deepEqual(loadSherpaUserConfig(configOpts.env), {});

    // Custom input with explicit :level saves directly without reasoning picker
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    for (const ch of "anthropic/claude-opus-4:low") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.equal(overlay.getActiveSubViewKind(), "none");
    assert.equal(
      loadSherpaUserConfig(configOpts.env).models?.default,
      "anthropic/claude-opus-4:low",
    );
  });

  it("handles mouse y-offsets accurately and ignores out-of-bounds chrome clicks", () => {
    const dir = makeTempDir("mouse-");
    const cfgPath = path.join(dir, "sherpa.json");
    const configOpts: ModelsCommandOptions = {
      env: { PI_SHERPA_GLOBAL_CONFIG: cfgPath },
    };

    const overlay = new SherpaModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      configOpts,
      onClose: () => {},
    });

    // Chrome rows y=0,1,2 must not open picker
    for (const y of [0, 1, 2]) {
      assert.equal(
        overlay.handleMouse({ type: "click", button: "left", x: 5, y } as never),
        undefined,
      );
    }
    assert.equal(overlay.getActiveSubViewKind(), "none");

    // y=4 is row 1 (Scout) after 3 header lines
    overlay.handleMouse({ type: "press", button: "left", x: 5, y: 4 } as never);
    const res = overlay.handleMouse({
      type: "click",
      button: "left",
      x: 5,
      y: 4,
    } as never);
    assert.equal(res?.handled, true);
    assert.equal(overlay.getSelectedSlot().id, "scout");
    assert.equal(overlay.getActiveSubViewKind(), "model_picker");
  });

  it("extracts session model and available models safely from ExtensionContext", () => {
    assert.equal(
      getSessionModelLabel({ model: { provider: "anthropic", id: "claude-sonnet-4" } }),
      "anthropic/claude-sonnet-4",
    );
    assert.equal(
      getSessionModelLabel({ model: "openai/gpt-5" }),
      "openai/gpt-5",
    );
    assert.equal(getSessionModelLabel({}), undefined);

    const models = getAvailableModels({
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-haiku-4", reasoning: false },
          { provider: "anthropic", id: "claude-opus-4", reasoning: true },
          { provider: "anthropic", id: "claude-opus-4", reasoning: true }, // deduped
          "openai/gpt-5",
        ],
      },
    });
    assert.deepEqual(models, [
      { id: "anthropic/claude-haiku-4", reasoning: false },
      { id: "anthropic/claude-opus-4", reasoning: true },
      { id: "openai/gpt-5" },
    ]);
    assert.equal(isModelReasoningCapable("anthropic/claude-haiku-4", models), false);
    assert.equal(isModelReasoningCapable("anthropic/claude-opus-4", models), true);
    assert.equal(isModelReasoningCapable("custom/unknown-model", models), true);
  });

  it("provides graceful text fallback when !ctx.hasUI, overlay in TUI, and select wizard in RPC mode", async () => {
    const dir = makeTempDir("handle-cmd-");
    const cfgPath = path.join(dir, "sherpa.json");
    const opts: ModelsCommandOptions = {
      env: { PI_SHERPA_GLOBAL_CONFIG: cfgPath },
    };
    saveSherpaUserConfig(
      { models: { default: "openai/gpt-5:medium" } },
      opts.env,
    );

    // 1. Headless (!ctx.hasUI) -> text fallback
    const notices: Array<{ msg: string; level: string }> = [];
    const headlessCtx = {
      hasUI: false,
      mode: "print",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      ui: {
        notify: (msg: string, level: string) => notices.push({ msg, level }),
        custom: async () => {
          throw new Error("must not call custom when !hasUI");
        },
        select: async () => {
          throw new Error("must not call select when !hasUI");
        },
      },
    } as unknown as ExtensionContext;

    const textRes = await handleModelsCommand(headlessCtx, opts);
    assert.equal(textRes.mode, "text");
    assert.equal(textRes.configPath, cfgPath);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.level, "info");
    assert.match(notices[0]!.msg, /Default \(all roles\):\s+openai\/gpt-5:medium/);
    assert.match(notices[0]!.msg, /Advisor:\s+off/);
    assert.match(notices[0]!.msg, /requires a TUI session/);

    // 2. TUI mode -> ctx.ui.custom({ overlay: true })
    let sawOverlay = false;
    const tuiCtx = {
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-opus-4", reasoning: true },
        ],
      },
      ui: {
        custom: async (
          factory: (
            tui: { requestRender: () => void },
            theme: Record<string, unknown>,
            kb: unknown,
            done: (v: void) => void,
          ) => SherpaModelsOverlayComponent,
          customOpts?: { overlay?: boolean },
        ) => {
          sawOverlay = customOpts?.overlay === true;
          let doneCalled = false;
          const comp = factory(
            { requestRender: () => {} },
            {},
            {},
            () => {
              doneCalled = true;
            },
          );
          comp.handleInput("\x1b");
          assert.equal(doneCalled, true);
        },
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    const tuiRes = await handleModelsCommand(tuiCtx, opts);
    assert.equal(tuiRes.mode, "overlay");
    assert.equal(sawOverlay, true);

    // 3. RPC / select fallback -> sets Advisor, cancels Verifier reasoning without saving, and exits cleanly
    const answers: Array<string | undefined> = [
      "Advisor (off by default): off",
      "anthropic/claude-opus-4",
      "high",
      "Verifier: inherit (openai/gpt-5:medium)",
      "anthropic/claude-opus-4",
      undefined, // cancel reasoning -> must NOT save verifier
      "Done",
    ];
    let idx = 0;
    const rpcCtx = {
      hasUI: true,
      mode: "rpc",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-opus-4", reasoning: true },
        ],
      },
      ui: {
        select: async () => answers[idx++],
        input: async () => undefined,
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    const rpcRes = await handleModelsCommand(rpcCtx, opts);
    assert.equal(rpcRes.mode, "select");
    const afterRpc = loadSherpaUserConfig(opts.env);
    assert.equal(afterRpc.models?.advisor, "anthropic/claude-opus-4:high");
    assert.equal(afterRpc.models?.verifier, undefined);

    // 4. Malformed config in headless mode notifies error cleanly without throwing
    fs.writeFileSync(cfgPath, "{ bad json", "utf8");
    const errNotices: Array<{ msg: string; level: string }> = [];
    const errCtx = {
      hasUI: false,
      mode: "print",
      ui: {
        notify: (msg: string, level: string) => errNotices.push({ msg, level }),
      },
    } as unknown as ExtensionContext;
    const errRes = await handleModelsCommand(errCtx, opts);
    assert.equal(errRes.mode, "text");
    assert.equal(errNotices.length, 1);
    assert.equal(errNotices[0]!.level, "error");
    assert.match(errNotices[0]!.msg, /Failed to load pi-sherpa models/);
  });
});
