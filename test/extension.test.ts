import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  SUBAGENT_RPC_READY_EVENT,
  createPiSherpaExtension,
} from "../extensions/index.ts";
import {
  SherpaController,
  type ControllerSnapshot,
} from "../src/controller.ts";
import type { EvalGateOptions } from "../src/eval-gate.ts";
import type { LocalOsNotificationInput } from "../src/extension/notify.ts";
import {
  SHERPA_MILESTONE_ENTRY_TYPE,
  SHERPA_WAKEUP_MESSAGE_TYPE,
} from "../src/extension/scrollback.ts";
import { SHERPA_WIDGET_KEY } from "../src/extension/widget.ts";
import { FakeSherpaRunner } from "../src/runner/fake.ts";
import type {
  ClimberOutput,
  ScoutOutput,
  VerifierOutput,
} from "../src/runner/types.ts";
import { SherpaStore, isPathOutsideRepo } from "../src/store.ts";
import {
  ORCHESTRATOR_TOOLS,
  type CalibrationResult,
  type EvalContract,
} from "../src/types.ts";
import { gitExec, hashFiles } from "../src/worktree.ts";

// ---------------------------------------------------------------------------
// Test Helpers: Fake Pi Host, Fake ExtensionContext, Temp Git Repo Fixtures
// ---------------------------------------------------------------------------

interface FakePiHarness {
  readonly pi: ExtensionAPI;
  readonly eventHandlers: Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >;
  readonly commands: Map<
    string,
    {
      readonly description?: string;
      readonly getArgumentCompletions?: (prefix: string) => unknown;
      readonly handler: (
        args: string,
        ctx: ExtensionCommandContext,
      ) => Promise<void>;
    }
  >;
  readonly tools: Map<string, ToolDefinition>;
  readonly shortcuts: Map<string, { handler: (ctx: ExtensionContext) => unknown }>;
  readonly entryRenderers: string[];
  readonly messageRenderers: string[];
  readonly appendedEntries: Array<{ customType: string; data: unknown }>;
  readonly sentMessages: Array<{ message: unknown; options?: unknown }>;
  readonly sentUserMessages: Array<{ content: string; options?: unknown }>;
  readonly busSubscriptions: Map<string, Array<(data: unknown) => void>>;
  emitEvent(
    name: string,
    ev: unknown,
    ctx: ExtensionContext,
  ): Promise<unknown>;
  emitBus(channel: string, data?: unknown): void;
  callTool(
    name: string,
    params: Record<string, unknown>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<{
    readonly text: string;
    readonly details: Record<string, unknown>;
    readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  }>;
  runCommand(
    name: string,
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void>;
}

function makeFakePi(): FakePiHarness {
  const eventHandlers = new Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >();
  const commands = new Map<
    string,
    {
      readonly description?: string;
      readonly getArgumentCompletions?: (prefix: string) => unknown;
      readonly handler: (
        args: string,
        ctx: ExtensionCommandContext,
      ) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition>();
  const shortcuts = new Map<
    string,
    { handler: (ctx: ExtensionContext) => unknown }
  >();
  const entryRenderers: string[] = [];
  const messageRenderers: string[] = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
  const sentUserMessages: Array<{ content: string; options?: unknown }> = [];
  const busSubscriptions = new Map<string, Array<(data: unknown) => void>>();

  const pi = {
    on(name: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
      const list = eventHandlers.get(name) ?? [];
      list.push(handler);
      eventHandlers.set(name, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerCommand(
      name: string,
      opts: {
        description?: string;
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      commands.set(name, opts);
    },
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerShortcut(
      key: string,
      opts: { handler: (ctx: ExtensionContext) => unknown },
    ) {
      shortcuts.set(key, opts);
    },
    registerEntryRenderer(customType: string) {
      entryRenderers.push(customType);
    },
    registerMessageRenderer(customType: string) {
      messageRenderers.push(customType);
    },
    appendEntry(customType: string, data: unknown) {
      appendedEntries.push({ customType, data });
    },
    sendMessage(message: unknown, options?: unknown) {
      sentMessages.push({ message, options });
    },
    sendUserMessage(content: string, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
    events: {
      emit(channel: string, data: unknown) {
        const handlers = busSubscriptions.get(channel) ?? [];
        for (const fn of [...handlers]) {
          fn(data);
        }
      },
      on(channel: string, handler: (data: unknown) => void) {
        const list = busSubscriptions.get(channel) ?? [];
        list.push(handler);
        busSubscriptions.set(channel, list);
        return () => {
          const idx = list.indexOf(handler);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    eventHandlers,
    commands,
    tools,
    shortcuts,
    entryRenderers,
    messageRenderers,
    appendedEntries,
    sentMessages,
    sentUserMessages,
    busSubscriptions,
    async emitEvent(name: string, ev: unknown, ctx: ExtensionContext) {
      let last: unknown;
      for (const h of eventHandlers.get(name) ?? []) {
        last = await h(ev, ctx);
      }
      return last;
    },
    emitBus(channel: string, data?: unknown) {
      pi.events.emit(channel, data);
    },
    async callTool(
      name: string,
      params: Record<string, unknown>,
      ctx: ExtensionContext,
      signal?: AbortSignal,
    ) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool "${name}" to be registered`);
      const res = await tool.execute(
        `call-${name}`,
        params,
        signal,
        undefined,
        ctx as never,
      );
      const text =
        res.content[0] && "text" in res.content[0] ? res.content[0].text : "";
      return {
        text,
        details: (res.details ?? {}) as Record<string, unknown>,
        content: res.content as ReadonlyArray<{
          readonly type: string;
          readonly text?: string;
        }>,
      };
    },
    async runCommand(
      name: string,
      args: string,
      ctx: ExtensionCommandContext,
    ) {
      const cmd = commands.get(name);
      assert.ok(cmd, `Expected command "${name}" to be registered`);
      await cmd.handler(args, ctx);
    },
  };
}

interface FakeUiRecord {
  readonly notifications: Array<{ message: string; type?: string }>;
  readonly widgetCalls: Array<{
    readonly key: string;
    readonly mounted: boolean;
    readonly placement?: string;
  }>;
  readonly mountedWidgets: Map<string, { render(width: number): string[] }>;
  readonly terminalInputHandlers: Set<(data: string) => unknown>;
  readonly ctx: ExtensionCommandContext;
}

function makeFakeCtx(opts: {
  readonly cwd: string;
  readonly hasUI?: boolean;
  readonly mode?: "tui" | "rpc" | "print";
  readonly model?: { provider: string; id: string };
  readonly branchEntries?: ReadonlyArray<Record<string, unknown>>;
}): FakeUiRecord {
  const hasUI = opts.hasUI ?? true;
  const mode = opts.mode ?? (hasUI ? "tui" : "print");
  const notifications: Array<{ message: string; type?: string }> = [];
  const widgetCalls: Array<{
    readonly key: string;
    readonly mounted: boolean;
    readonly placement?: string;
  }> = [];
  const mountedWidgets = new Map<string, { render(width: number): string[] }>();
  const terminalInputHandlers = new Set<(data: string) => unknown>();

  const fakeTui = {
    requestRender() {},
    setFocus() {},
    getFocusedComponent() {
      return null;
    },
    hasOverlay() {
      return false;
    },
  };

  const fakeTheme = {
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  };

  const ctx = {
    cwd: opts.cwd,
    hasUI,
    mode,
    model: opts.model ?? { provider: "anthropic", id: "claude-sonnet-4-5" },
    scopedModels: [],
    modelRegistry: { getAvailable: () => [] },
    sessionManager: {
      getBranch: () => opts.branchEntries ?? [],
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget(
        key: string,
        content: unknown,
        widgetOpts?: { placement?: string },
      ) {
        const mounted = content !== undefined;
        widgetCalls.push({
          key,
          mounted,
          ...(widgetOpts?.placement ? { placement: widgetOpts.placement } : {}),
        });
        if (!mounted) {
          mountedWidgets.delete(key);
        } else if (typeof content === "function") {
          const comp = (
            content as (
              tui: unknown,
              theme: unknown,
            ) => { render(width: number): string[] }
          )(fakeTui, fakeTheme);
          mountedWidgets.set(key, comp);
        }
      },
      setStatus() {},
      onTerminalInput(handler: (data: string) => unknown) {
        terminalInputHandlers.add(handler);
        return () => {
          terminalInputHandlers.delete(handler);
        };
      },
      getEditorText() {
        return "";
      },
      theme: fakeTheme,
    },
  } as unknown as ExtensionCommandContext;

  return {
    notifications,
    widgetCalls,
    mountedWidgets,
    terminalInputHandlers,
    ctx,
  };
}

function makePlannerSource(opts: {
  readonly trainMs: number;
  readonly heldoutMs?: number;
  readonly parseMs?: number;
  readonly joinMs?: number;
  readonly brokenTest?: boolean;
  readonly noisy?: boolean;
  readonly comment?: string;
}): string {
  const heldoutMs = opts.heldoutMs ?? opts.trainMs;
  const parseMs = opts.parseMs ?? Math.round(opts.trainMs * 0.6 * 10) / 10;
  const joinMs = opts.joinMs ?? Math.round((opts.trainMs - parseMs) * 10) / 10;
  const headerComment = opts.comment ? `// ${opts.comment}\n` : "";

  if (opts.noisy) {
    return `${headerComment}import fs from "node:fs";
import path from "node:path";
export function runQuery(seed) {
  const counterFile = path.join(process.cwd(), ".pi/sherpa/.noise-counter");
  let idx = 0;
  try { idx = Number(fs.readFileSync(counterFile, "utf8")) || 0; } catch {}
  try { fs.writeFileSync(counterFile, String(idx + 1), "utf8"); } catch {}
  const noisySamples = [60, 140, 80, 160, 70, 150, 90, 170];
  const latencyMs = noisySamples[idx % noisySamples.length];
  return {
    latencyMs,
    parseMs: latencyMs * 0.6,
    joinMs: latencyMs * 0.4,
    rows: [
      { id: 1, seed: String(seed), score: ${opts.brokenTest ? 999 : 42} },
      { id: 2, seed: String(seed), score: 84 },
    ],
  };
}
`;
  }

  return `${headerComment}export function runQuery(seed) {
  const isHeldout = String(seed).startsWith("heldout");
  const latencyMs = isHeldout ? ${heldoutMs} : ${opts.trainMs};
  const parseMs = ${parseMs};
  const joinMs = ${joinMs};
  const rows = [
    { id: 1, seed: String(seed), score: ${opts.brokenTest ? 999 : 42} },
    { id: 2, seed: String(seed), score: 84 },
  ];
  return { latencyMs, parseMs, joinMs, rows };
}
`;
}

function makeHarnessSource(): string {
  return `import path from "node:path";
import { pathToFileURL } from "node:url";

const seedArg = process.argv.find((a) => a.startsWith("--seed="));
const seed = seedArg ? seedArg.slice("--seed=".length) : "train";

const plannerUrl = pathToFileURL(path.join(process.cwd(), "src/planner.mjs")).href;
const { runQuery } = await import(plannerUrl);
const res = runQuery(seed);

console.log(\`METRIC latency_ms=\${res.latencyMs}\`);
console.log(\`DIAG parse=\${res.parseMs}\`);
console.log(\`DIAG join=\${res.joinMs}\`);
console.log(\`ORACLE_VALUE \${JSON.stringify(res.rows)}\`);
`;
}

function makeUnitTestSource(): string {
  return `import assert from "node:assert/strict";
import { runQuery } from "../src/planner.mjs";

const res = runQuery("unit-test");
assert.equal(res.rows.length, 2);
assert.equal(res.rows[0].score, 42);
assert.equal(res.rows[1].score, 84);
`;
}

function makeFastEvalGateOptions(): EvalGateOptions {
  return {
    quietCpu: {
      sampleCpu: async () => 0.05,
      sleep: async () => {},
      backoffMs: [1, 1, 1],
    },
    measureRss: false,
    useHighQos: false,
    trialTimeoutMs: 15_000,
    testTimeoutMs: 15_000,
    killGraceMs: 250,
    calibrationTrials: 3,
    measurabilityThresholds: {
      minSweetSpotDurationMs: 0,
    },
  };
}

interface TempRepoFixture {
  readonly repoRoot: string;
  readonly heldoutBaseDir: string;
  readonly configDir: string;
  readonly harnessAbs: string;
  readonly baseSha: string;
}

async function withTempRepo(
  fn: (fixture: TempRepoFixture) => Promise<void>,
  opts?: {
    readonly initialMs?: number;
    readonly brokenTest?: boolean;
    readonly noisy?: boolean;
  },
): Promise<void> {
  const rawRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sherpa-ext-repo-"));
  const rawHeldout = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sherpa-ext-heldout-"),
  );
  const rawConfig = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sherpa-ext-cfg-"),
  );
  const repoRoot = await fsp.realpath(rawRepo);
  const heldoutBaseDir = await fsp.realpath(rawHeldout);
  const configDir = await fsp.realpath(rawConfig);

  try {
    await gitExec(repoRoot, ["init", "-b", "main"]);
    await gitExec(repoRoot, ["config", "user.name", "Test User"]);
    await gitExec(repoRoot, ["config", "user.email", "test@example.com"]);
    await gitExec(repoRoot, ["config", "commit.gpgsign", "false"]);

    await fsp.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fsp.mkdir(path.join(repoRoot, "test"), { recursive: true });
    await fsp.mkdir(path.join(repoRoot, ".pi", "sherpa"), { recursive: true });

    await fsp.writeFile(
      path.join(repoRoot, "src/planner.mjs"),
      makePlannerSource({
        trainMs: opts?.initialMs ?? 100,
        parseMs: 60,
        joinMs: 40,
        brokenTest: opts?.brokenTest,
        noisy: opts?.noisy,
      }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(repoRoot, "test/planner.test.mjs"),
      makeUnitTestSource(),
      "utf8",
    );

    await gitExec(repoRoot, ["add", "src/planner.mjs", "test/planner.test.mjs"]);
    await gitExec(repoRoot, ["commit", "-m", "initial commit"]);
    const baseSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();

    const harnessAbs = path.join(repoRoot, ".pi/sherpa/bench.mjs");
    await fsp.writeFile(harnessAbs, makeHarnessSource(), "utf8");

    await fn({ repoRoot, heldoutBaseDir, configDir, harnessAbs, baseSha });
  } finally {
    await fsp.rm(repoRoot, { recursive: true, force: true });
    await fsp.rm(heldoutBaseDir, { recursive: true, force: true });
    await fsp.rm(configDir, { recursive: true, force: true });
  }
}

function makeScoutOutput(harnessRelOrAbs: string, overrides?: Partial<ScoutOutput>): ScoutOutput {
  return {
    summary: "50k-row query planner filter+join benchmark across 3 query shapes",
    ambiguous: false,
    evalCommand: `node ${harnessRelOrAbs} --seed=train`,
    smokeCommand: "node --check src/planner.mjs",
    fullTestCommand: "node test/planner.test.mjs",
    ephemeralHarnessPath: ".pi/sherpa/bench.mjs",
    metric: {
      name: "latency_ms",
      unit: "ms",
      direction: "lower",
      kind: "hardware_sensitive",
      extractMode: "metric_line",
    },
    oracleRecommendation: {
      mode: "exact-hash",
      rationale: "Deterministic row output canonicalized via ORACLE_VALUE",
    },
    editablePaths: ["src/**"],
    lockedPaths: ["test/**"],
    roadmap: [
      "Pre-allocate output row buffers",
      "Avoid redundant hash probing in join loop",
    ],
    ...overrides,
  };
}

function makeClimberOutput(mechanism: string): ClimberOutput {
  return {
    targetHotspot: "runQuery() hot loop",
    singleMechanism: mechanism,
    expectedDelta: "-15% latency",
    rationale: `Applies ${mechanism} without altering semantics`,
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 10_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// 1. PI_SUBAGENT_CHILD === "1" registers ZERO commands/tools/hooks/shortcuts/renderers
// ---------------------------------------------------------------------------

test("1. PI_SUBAGENT_CHILD === '1' registers zero commands, tools, hooks, shortcuts, or renderers", () => {
  const fakePi = makeFakePi();
  let rolesRegistered = 0;

  createPiSherpaExtension({
    env: { PI_SUBAGENT_CHILD: "1" },
    registerRoles: () => {
      rolesRegistered += 1;
      return { ok: true, dispose() {} };
    },
  })(fakePi.pi);

  assert.equal(fakePi.commands.size, 0);
  assert.equal(fakePi.tools.size, 0);
  assert.equal(fakePi.eventHandlers.size, 0);
  assert.equal(fakePi.shortcuts.size, 0);
  assert.equal(fakePi.entryRenderers.length, 0);
  assert.equal(fakePi.messageRenderers.length, 0);
  assert.equal(fakePi.busSubscriptions.size, 0);
  assert.equal(rolesRegistered, 0);
});

// ---------------------------------------------------------------------------
// 2. All 4 tools registered + end-to-end scout -> start -> inspect -> control flow
//    (including ambiguity pick-list, measurability refusals, heldout external config,
//     user-config role model resolution, apply + keepBench, and safe undo)
// ---------------------------------------------------------------------------

test("2. registers all 4 orchestrator tools and executes end-to-end sherpa_scout -> sherpa_start -> sherpa_inspect -> sherpa_control flow", async () => {
  await withTempRepo(async (fixture) => {
    const configPath = path.join(fixture.configDir, "sherpa.json");
    await fsp.writeFile(
      configPath,
      JSON.stringify(
        {
          models: {
            default: "anthropic/claude-sonnet-4-5",
            scout: "openai/gpt-5-mini:low",
            climber: {
              fast: "anthropic/claude-haiku-4-5",
              deep: "anthropic/claude-opus-4-1:high",
            },
            verifier: "openai/gpt-5:medium",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.06, defaultDurationMs: 15 });

    // (a) Ambiguous scout response first
    runner.enqueue<ScoutOutput>("sherpa-scout", {
      structured: {
        summary: "Found 3 distinct measurable optimization targets in this repository.",
        ambiguous: true,
        candidateTargets: [
          {
            id: "query-planner",
            label: "JSON query planner latency",
            baselineSummary: "100ms median",
            evalCommand: "node .pi/sherpa/bench.mjs --seed=train",
          },
          {
            id: "bundle-size",
            label: "Client bundle size",
            baselineSummary: "418KB",
          },
        ],
      },
      costUsd: 0.02,
    });

    // (b) Concrete scout response after selecting target
    runner.enqueue<ScoutOutput>("sherpa-scout", {
      structured: makeScoutOutput(".pi/sherpa/bench.mjs"),
      costUsd: 0.04,
    });

    // (c) Attempt #1 (fast): 100 -> 84ms (kept win!)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("pre-allocate row buffer"),
      costUsd: 0.08,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 84,
          heldoutMs: 84,
          parseMs: 48,
          joinMs: 36,
          comment: "opt 1: pre-allocate row buffer",
        }),
      },
    });

    // Final verifier approves the winner
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Clean pre-allocation; exact-hash and held-out seed verified.",
      },
      costUsd: 0.03,
    });

    const osNotifications: LocalOsNotificationInput[] = [];
    const fakePi = makeFakePi();

    createPiSherpaExtension({
      env: { PI_SHERPA_GLOBAL_CONFIG: configPath },
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      scheduleSeed: 42,
      enableOsNotify: true,
      osNotify: (input) => {
        osNotifications.push(input);
      },
    })(fakePi.pi);

    // Verify all 4 orchestrator tools + Alt+S shortcut (and NO alt+down) + renderers registered.
    for (const toolName of ORCHESTRATOR_TOOLS) {
      assert.ok(fakePi.tools.has(toolName), `Tool ${toolName} must be registered`);
    }
    assert.equal(fakePi.tools.size, 4);
    assert.ok(fakePi.shortcuts.has("alt+s"));
    assert.equal(fakePi.shortcuts.has("alt+down"), false);
    assert.ok(fakePi.entryRenderers.includes(SHERPA_MILESTONE_ENTRY_TYPE));
    assert.ok(fakePi.messageRenderers.includes(SHERPA_WAKEUP_MESSAGE_TYPE));

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);

    // Step 1: Vague goal -> ambiguity pick-list
    const ambigRes = await fakePi.callTool(
      "sherpa_scout",
      { goal: "Optimize my app" },
      ui.ctx,
    );
    assert.equal(ambigRes.details.status, "ambiguous");
    assert.match(ambigRes.text, /query-planner/);
    assert.match(ambigRes.text, /bundle-size/);

    // Verify scout role used configured model + thinking from sherpa.json!
    assert.equal(runner.getCallsForRole("sherpa-scout")[0]?.model, "openai/gpt-5-mini");
    assert.equal(runner.getCallsForRole("sherpa-scout")[0]?.thinking, "low");

    // Step 2: Narrowed goal -> Phase 0 calibration + 15-second Brief
    const scoutRes = await fakePi.callTool(
      "sherpa_scout",
      { goal: "Speed up JSON query planner", selectedTargetId: "query-planner" },
      ui.ctx,
    );
    assert.equal(scoutRes.details.ok, true);
    assert.equal(scoutRes.details.status, "ready");
    assert.match(scoutRes.text, /pi-sherpa Brief — Speed up JSON query planner/);
    assert.match(scoutRes.text, /Baseline:/);
    assert.match(scoutRes.text, /Oracle:/);

    const contract = scoutRes.details.contract as EvalContract;
    const calibration = scoutRes.details.calibration as CalibrationResult;
    assert.ok(
      contract.lockedFileHashes["test/planner.test.mjs"],
      "lockedFileHashes must include test/planner.test.mjs",
    );

    // Step 3: sherpa_inspect(action="brief") works immediately from cached scout brief
    const preBriefRes = await fakePi.callTool(
      "sherpa_inspect",
      { action: "brief" },
      ui.ctx,
    );
    assert.equal(preBriefRes.details.ok, true);
    assert.match(preBriefRes.text, /pi-sherpa Brief/);

    // Step 4: Tampered lockedFileHashes rejected by sherpa_start
    const tamperedRes = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Speed up JSON query planner",
        contract: {
          ...contract,
          lockedFileHashes: { "test/planner.test.mjs": "0".repeat(64) },
        },
        calibration,
      },
      ui.ctx,
    );
    assert.equal(tamperedRes.details.ok, false);
    assert.equal(tamperedRes.details.reason, "locked_file_hash_mismatch");

    // Step 5: Valid sherpa_start (interactive TUI defaults wait: false -> returns immediately!)
    const startRes = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Speed up JSON query planner",
        contract,
        calibration,
        budget: { maxAttempts: 1, maxBudgetUsd: 5 },
        heldoutConfig: { seed: "heldout-99", pairCount: 2 },
      },
      ui.ctx,
    );
    assert.equal(startRes.details.ok, true);
    assert.equal(startRes.details.detached, false);
    const runId = String(startRes.details.runId);
    assert.ok(runId.startsWith("run-"));

    // External held-out config must exist outside repoRoot!
    const expectedHeldoutPath = path.join(fixture.heldoutBaseDir, runId, "heldout.json");
    assert.equal(fs.existsSync(expectedHeldoutPath), true);
    assert.equal(isPathOutsideRepo(fixture.repoRoot, expectedHeldoutPath), true);

    // Wait for the background loop to complete and deliver wakeup + OS notification
    await waitUntil(() => fakePi.sentMessages.length > 0, 15_000);
    assert.equal(fakePi.sentMessages.length, 1);
    const wakeupMsg = fakePi.sentMessages[0]!.message as {
      customType: string;
      content: string;
    };
    assert.equal(wakeupMsg.customType, SHERPA_WAKEUP_MESSAGE_TYPE);
    assert.match(wakeupMsg.content, /Morning Report/);
    assert.equal(osNotifications.length, 1);
    assert.match(osNotifications[0]!.title, /pi-sherpa complete/);

    // Verify fast climber & verifier used role models from sherpa.json!
    assert.equal(
      runner.getCallsForRole("sherpa-climber")[0]?.model,
      "anthropic/claude-haiku-4-5",
    );
    assert.equal(
      runner.getCallsForRole("sherpa-verifier")[0]?.model,
      "openai/gpt-5",
    );
    assert.equal(
      runner.getCallsForRole("sherpa-verifier")[0]?.thinking,
      "medium",
    );

    // Verify zero-token milestones were emitted
    assert.ok(
      fakePi.appendedEntries.some(
        (e) => e.customType === SHERPA_MILESTONE_ENTRY_TYPE,
      ),
    );

    // Step 6: Exercise all sherpa_inspect actions (status, ledger, attempt, diff, logs, brief)
    const statusRes = await fakePi.callTool("sherpa_inspect", { action: "status" }, ui.ctx);
    assert.equal(statusRes.details.ok, true);
    assert.match(statusRes.text, /completed/);

    const ledgerRes = await fakePi.callTool("sherpa_inspect", { action: "ledger" }, ui.ctx);
    assert.equal(ledgerRes.details.ok, true);
    assert.match(ledgerRes.text, /Proven Wins/);
    assert.match(ledgerRes.text, /pre-allocate row buffer/);

    const attemptRes = await fakePi.callTool(
      "sherpa_inspect",
      { action: "attempt", attemptId: 1 },
      ui.ctx,
    );
    assert.equal(attemptRes.details.ok, true);
    assert.match(attemptRes.text, /Attempt #1/);
    assert.match(attemptRes.text, /Trials/);

    const diffRes = await fakePi.callTool("sherpa_inspect", { action: "diff" }, ui.ctx);
    assert.equal(diffRes.details.ok, true);
    assert.match(diffRes.text, /src\/planner\.mjs/);

    const attemptDiffRes = await fakePi.callTool(
      "sherpa_inspect",
      { action: "diff", attemptId: 1 },
      ui.ctx,
    );
    assert.equal(attemptDiffRes.details.ok, true);
    assert.match(attemptDiffRes.text, /attempt #1/);
    assert.match(attemptDiffRes.text, /src\/planner\.mjs/);

    const logsRes = await fakePi.callTool(
      "sherpa_inspect",
      { action: "logs", limit: 10 },
      ui.ctx,
    );
    assert.equal(logsRes.details.ok, true);
    assert.match(logsRes.text, /#1 \[fast\] kept/);

    const briefRes = await fakePi.callTool("sherpa_inspect", { action: "brief" }, ui.ctx);
    assert.equal(briefRes.details.ok, true);
    assert.match(briefRes.text, /pi-sherpa Brief/);

    // Step 7: sherpa_control(action="apply", keepBench=true) + sherpa_control(action="undo")
    const applyRes = await fakePi.callTool(
      "sherpa_control",
      { action: "apply", keepBench: true, benchSlug: "planner" },
      ui.ctx,
    );
    assert.equal(applyRes.details.ok, true);
    assert.match(applyRes.text, /Landed winner/);
    assert.equal(
      fs.existsSync(path.join(fixture.repoRoot, "bench/sherpa-planner.mjs")),
      true,
      "keepBench must copy calibrated harness into repo",
    );

    const headAfterApply = (
      await gitExec(fixture.repoRoot, ["rev-parse", "HEAD"])
    ).stdout.trim();
    assert.notEqual(headAfterApply, fixture.baseSha);

    const undoRes = await fakePi.callTool(
      "sherpa_control",
      { action: "undo" },
      ui.ctx,
    );
    assert.equal(undoRes.details.ok, true);
    assert.match(undoRes.text, /Safely reverted landing/);

    const headAfterUndo = (
      await gitExec(fixture.repoRoot, ["rev-parse", "HEAD"])
    ).stdout.trim();
    assert.equal(headAfterUndo, fixture.baseSha);

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 2b. Measurability Gate refusals in sherpa_scout (failing tests, CV > 4%, unstable I/O)
// ---------------------------------------------------------------------------

test("2b. sherpa_scout refuses unmeasurable targets (failing tests, CV > 4%, unstable external I/O)", async () => {
  // Case A: failing baseline tests
  await withTempRepo(
    async (fixture) => {
      const runner = new FakeSherpaRunner();
      runner.enqueue<ScoutOutput>("sherpa-scout", {
        structured: makeScoutOutput(fixture.harnessAbs),
      });
      const fakePi = makeFakePi();
      createPiSherpaExtension({
        env: {},
        registerRoles: () => ({ ok: true, dispose() {} }),
        createRunner: () => runner,
        evalGateOptions: makeFastEvalGateOptions(),
      })(fakePi.pi);

      const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
      const res = await fakePi.callTool(
        "sherpa_scout",
        { goal: "Speed up planner" },
        ui.ctx,
      );
      assert.equal(res.details.ok, false);
      assert.equal(res.details.status, "unmeasurable");
      assert.equal(res.details.testsPassed, false);
      assert.match(res.text, /Measurability Gate Refused/);
      await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
    },
    { brokenTest: true },
  );

  // Case B: noisy baseline (CV > 4%)
  await withTempRepo(
    async (fixture) => {
      const runner = new FakeSherpaRunner();
      runner.enqueue<ScoutOutput>("sherpa-scout", {
        structured: makeScoutOutput(fixture.harnessAbs),
      });
      const fakePi = makeFakePi();
      createPiSherpaExtension({
        env: {},
        registerRoles: () => ({ ok: true, dispose() {} }),
        createRunner: () => runner,
        evalGateOptions: makeFastEvalGateOptions(),
      })(fakePi.pi);

      const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
      const res = await fakePi.callTool(
        "sherpa_scout",
        { goal: "Speed up noisy planner" },
        ui.ctx,
      );
      assert.equal(res.details.ok, false);
      assert.equal(res.details.status, "unmeasurable");
      assert.match(res.text, /CV .* exceeds maximum threshold/i);
      await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
    },
    { noisy: true },
  );

  // Case C: unstable external network/I/O risk
  await withTempRepo(async (fixture) => {
    const runner = new FakeSherpaRunner();
    runner.enqueue<ScoutOutput>("sherpa-scout", {
      structured: makeScoutOutput(fixture.harnessAbs, {
        risks: ["Benchmark calls live external network API that cannot be stabilized"],
      }),
    });
    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    const res = await fakePi.callTool(
      "sherpa_scout",
      { goal: "Speed up external API call" },
      ui.ctx,
    );
    assert.equal(res.details.ok, false);
    assert.equal(res.details.status, "unmeasurable");
    assert.match(res.text, /unstable external/i);
    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 3. CRITICAL SECURITY GUARD: isAutonomousTurn strictly blocks cap raises on
//    resume during wakeup turns while allowing them on human-initiated turns
// ---------------------------------------------------------------------------

test("3. isAutonomousTurn blocks budget/attempt/wall-clock raises on resume during wakeup turns and allows them on user-initiated turns", async () => {
  await withTempRepo(async (fixture) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.25, defaultDurationMs: 10 });

    // Attempt 1 costs $1.10 >= maxBudgetUsd ($1.00) -> controller pauses on budget_exhausted!
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("first try"),
      costUsd: 1.1,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 100, comment: "no-op speed" }),
      },
    });
    // Attempt 2 after human raises budget -> improves 100 -> 82ms
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("fast path after budget raise"),
      costUsd: 0.1,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 82,
          heldoutMs: 82,
          comment: "opt after resume",
        }),
      },
    });
    runner.onRole<VerifierOutput>("sherpa-verifier", () => ({
      structured: { verdict: "approve", reason: "Clean optimization" },
      costUsd: 0.02,
    }));

    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      budgetExhaustedPolicy: "pause",
      scheduleSeed: 9,
      enableOsNotify: false,
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);

    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    const startRes = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Budget guard test",
        contract,
        calibration,
        budget: { maxBudgetUsd: 1.0, maxAttempts: 2 },
      },
      ui.ctx,
    );
    assert.equal(startRes.details.ok, true);

    // Wait until controller pauses on budget_exhausted and fires wakeup!
    await waitUntil(() => fakePi.sentMessages.length >= 1, 15_000);

    // Simulate autonomous wakeup turn via before_agent_start
    await fakePi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "custom",
        message: { role: "custom", customType: SHERPA_WAKEUP_MESSAGE_TYPE },
      },
      ui.ctx,
    );

    // All ceiling-raising variants MUST be strictly refused during autonomous wakeup turns!
    for (const forbiddenParams of [
      { action: "resume", addBudgetUsd: 5 },
      { action: "resume", maxBudgetUsd: 10 },
      { action: "resume", maxAttempts: 50 },
      { action: "resume", addAttempts: 10 },
      { action: "resume", maxWallClockMs: 3_600_000 },
      { action: "resume", addWallClockMs: 600_000 },
      { action: "resume" }, // bare resume on budget_exhausted human checkpoint also refused!
    ]) {
      const refused = await fakePi.callTool("sherpa_control", forbiddenParams, ui.ctx);
      assert.equal(refused.details.ok, false, `Must refuse ${JSON.stringify(forbiddenParams)}`);
      assert.equal(refused.details.humanDecisionRequired, true);
    }

    // Any other extension's `before_agent_start` custom wakeup MUST also fail closed as autonomous!
    await fakePi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "custom",
        message: { role: "custom", customType: "other-plugin-wakeup" },
      },
      ui.ctx,
    );
    const blockedOtherPlugin = await fakePi.callTool(
      "sherpa_control",
      { action: "resume", addBudgetUsd: 5 },
      ui.ctx,
    );
    assert.equal(blockedOtherPlugin.details.ok, false);
    assert.equal(blockedOtherPlugin.details.humanDecisionRequired, true);

    // Verify queued mid-stream wakeup via message_start also blocks after a user turn
    await fakePi.emitEvent(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "BASE", messageType: "user", prompt: "status?" },
      ui.ctx,
    );
    // Unrelated custom message must NOT flip origin to autonomous
    await fakePi.emitEvent(
      "message_start",
      {
        type: "message_start",
        message: { role: "custom", customType: "unrelated-plugin-banner" },
      },
      ui.ctx,
    );
    // Now a queued pi-sherpa-wakeup arrives mid-stream -> flips to autonomous
    await fakePi.emitEvent(
      "message_start",
      {
        type: "message_start",
        message: { role: "custom", customType: SHERPA_WAKEUP_MESSAGE_TYPE },
      },
      ui.ctx,
    );
    const blockedAfterMidStreamWakeup = await fakePi.callTool(
      "sherpa_control",
      { action: "resume", addBudgetUsd: 5 },
      ui.ctx,
    );
    assert.equal(blockedAfterMidStreamWakeup.details.ok, false);
    assert.equal(blockedAfterMidStreamWakeup.details.humanDecisionRequired, true);

    // Verify agent_end resets turn origin so autonomous state never bleeds into a later user turn
    await fakePi.emitEvent("agent_end", { type: "agent_end", messages: [] }, ui.ctx);

    // Also test sessionManager branch fallback when no turn-origin hook fired
    const branchCtx = makeFakeCtx({
      cwd: fixture.repoRoot,
      hasUI: true,
      branchEntries: [
        { type: "message", message: { role: "user" } },
        { type: "custom_message", customType: SHERPA_WAKEUP_MESSAGE_TYPE },
      ],
    });
    const blockedFromBranch = await fakePi.callTool(
      "sherpa_control",
      { action: "resume", maxBudgetUsd: 20 },
      branchCtx.ctx,
    );
    assert.equal(blockedFromBranch.details.ok, false);
    assert.equal(blockedFromBranch.details.humanDecisionRequired, true);

    // Human-initiated turn (`messageType: "user"`) MUST be allowed to raise budget & resume!
    await fakePi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "Add $5 and resume",
      },
      ui.ctx,
    );
    const allowedResume = await fakePi.callTool(
      "sherpa_control",
      { action: "resume", addBudgetUsd: 5, maxAttempts: 2, wait: true },
      ui.ctx,
    );
    assert.equal(allowedResume.details.ok, true);
    assert.equal(allowedResume.details.status, "completed");
    const snap = allowedResume.details.snapshot as ControllerSnapshot;
    assert.equal(snap.budget.maxBudgetUsd, 6.0);
    assert.equal(snap.incumbentMetric, 82);

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 4. Active .pi/troop/ run causes sherpa_start to refuse cleanly
// ---------------------------------------------------------------------------

test("4. active .pi/troop/ wave causes sherpa_start to refuse cleanly (terminal wave does not block)", async () => {
  await withTempRepo(async (fixture) => {
    const troopRunDir = path.join(fixture.repoRoot, ".pi/troop/wave-active-1");
    await fsp.mkdir(troopRunDir, { recursive: true });
    const dbPath = path.join(troopRunDir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
    db.prepare("INSERT INTO runs (id, status) VALUES (?, ?)").run("wave-active-1", "running");
    db.close();

    const runner = new FakeSherpaRunner();
    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      enableOsNotify: false,
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);

    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    const refused = await fakePi.callTool(
      "sherpa_start",
      { goal: "Speed up planner", contract, calibration },
      ui.ctx,
    );
    assert.equal(refused.details.ok, false);
    assert.equal(refused.details.reason, "active_troop_run");
    assert.match(refused.text, /pi-troop/i);

    // Once pi-troop wave finishes (`completed`), sherpa_start succeeds cleanly!
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("UPDATE runs SET status = ? WHERE id = ?").run("completed", "wave-active-1");
    db2.close();

    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("clean opt"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 85, comment: "after troop" }),
      },
    });
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: { verdict: "approve", reason: "ok" },
    });

    const allowed = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Speed up planner",
        contract,
        calibration,
        budget: { maxAttempts: 1 },
        wait: true,
      },
      ui.ctx,
    );
    assert.equal(allowed.details.ok, true);
    assert.equal(allowed.details.status, "completed");

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 5. /sherpa stop deterministically stops active run with 0 LLM calls;
//    also verifies bare /sherpa, /sherpa models, and /sherpa <goal>
// ---------------------------------------------------------------------------

test("5. /sherpa stop deterministically stops active run with 0 LLM calls; /sherpa commands route cleanly", async () => {
  await withTempRepo(async (fixture) => {
    const runner = new FakeSherpaRunner();
    let releaseSlowClimber: (() => void) | undefined;
    let climberStarted = false;

    runner.onRole<ClimberOutput>("sherpa-climber", async (_inv, ctx) => {
      climberStarted = true;
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        releaseSlowClimber = () => {
          ctx.signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
      return {
        ok: false,
        aborted: true,
        error: "Aborted by /sherpa stop",
      };
    });

    let modelsOverlayCalls = 0;
    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      enableOsNotify: false,
      handleModelsCommand: async () => {
        modelsOverlayCalls += 1;
        return { mode: "overlay", configPath: "/tmp/sherpa.json" };
      },
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);

    // (a) Bare /sherpa while idle -> usage text
    await fakePi.runCommand("sherpa", "", ui.ctx);
    assert.match(ui.notifications.at(-1)?.message ?? "", /\/sherpa <goal>/);

    // (b) /sherpa models -> opens models overlay handler
    await fakePi.runCommand("sherpa", "models", ui.ctx);
    assert.equal(modelsOverlayCalls, 1);

    // (c) /sherpa <goal> while idle -> forwards scout prompt to Pi main window
    await fakePi.runCommand("sherpa", "Speed up query planner", ui.ctx);
    assert.equal(fakePi.sentUserMessages.length, 1);
    assert.match(fakePi.sentUserMessages[0]!.content, /sherpa_scout/);
    assert.match(fakePi.sentUserMessages[0]!.content, /Speed up query planner/);

    // Reset recorded user messages before testing /sherpa stop (must be 0 LLM calls!)
    const userMsgsBeforeRun = fakePi.sentUserMessages.length;
    const msgsBeforeRun = fakePi.sentMessages.length;

    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    const startRes = await fakePi.callTool(
      "sherpa_start",
      { goal: "Long running opt", contract, calibration },
      ui.ctx,
    );
    const runId = String(startRes.details.runId);
    await waitUntil(() => climberStarted, 5_000);
    assert.equal(ui.mountedWidgets.has(SHERPA_WIDGET_KEY), true);

    // (d) /sherpa <instruction> while running -> queues steering directly in SQLite (0 LLM calls!)
    await fakePi.runCommand("sherpa", "Focus on allocations only", ui.ctx);
    assert.equal(fakePi.sentUserMessages.length, userMsgsBeforeRun);
    assert.match(ui.notifications.at(-1)?.message ?? "", /Queued steering note/);

    // (e) Bare /sherpa while active -> shows live status report
    await fakePi.runCommand("sherpa", "", ui.ctx);
    assert.match(ui.notifications.at(-1)?.message ?? "", new RegExp(runId));

    // (f) /sherpa stop -> deterministic 0-LLM kill switch!
    await fakePi.runCommand("sherpa", "stop", ui.ctx);
    releaseSlowClimber?.();

    assert.equal(fakePi.sentUserMessages.length, userMsgsBeforeRun, "/sherpa stop must trigger 0 user LLM turns");
    assert.equal(fakePi.sentMessages.length, msgsBeforeRun, "/sherpa stop must trigger 0 wakeup LLM turns");
    assert.equal(ui.mountedWidgets.has(SHERPA_WIDGET_KEY), false, "/sherpa stop must dismiss widget");
    assert.equal(
      fs.existsSync(path.join(fixture.repoRoot, ".pi/sherpa/slots/b")),
      false,
      "/sherpa stop must clean temporary worktrees",
    );

    // Verify persisted SQLite status is "stopped" and base checkpoint ref preserved
    const store = new SherpaStore(fixture.repoRoot, runId);
    try {
      assert.equal(store.getRun()?.status, "stopped");
      assert.equal(store.listSteeringNotes().length, 1);
    } finally {
      store.close();
    }

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 6. Headless pi -p (hasUI: false) defaults wait: true, suppresses wakeup,
//    blocks until settled, and returns Morning Report
// ---------------------------------------------------------------------------

test("6. headless pi -p (hasUI: false) defaults wait: true, suppresses wakeup/OS notify, blocks until settled, and returns Morning Report", async () => {
  await withTempRepo(async (fixture) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 15 });
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("inline fast lookup"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 78,
          heldoutMs: 78,
          parseMs: 44,
          joinMs: 34,
          comment: "headless opt",
        }),
      },
    });
    runner.onRole<VerifierOutput>("sherpa-verifier", () => ({
      structured: { verdict: "approve", reason: "Verified clean gain" },
      costUsd: 0.02,
    }));

    const osNotifications: LocalOsNotificationInput[] = [];
    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      scheduleSeed: 7,
      enableOsNotify: true,
      osNotify: (input) => {
        osNotifications.push(input);
      },
    })(fakePi.pi);

    const headless = makeFakeCtx({
      cwd: fixture.repoRoot,
      hasUI: false,
      mode: "print",
    });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, headless.ctx);

    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    // Omit `wait` -> must default to `true` when `!ctx.hasUI`!
    const res = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Headless planner speedup",
        contract,
        calibration,
        budget: { maxAttempts: 1 },
        heldoutConfig: { seed: "heldout-7", pairCount: 2 },
      },
      headless.ctx,
    );

    assert.equal(res.details.ok, true);
    assert.equal(res.details.detached, false);
    assert.equal(res.details.status, "completed");
    assert.ok(res.details.report, "Must return structured MorningReport");
    assert.match(res.text, /pi-sherpa Morning Report/);
    assert.match(res.text, /Recommended winner/);
    assert.equal(fakePi.sentMessages.length, 0, "Headless wait:true must suppress wakeup message");
    assert.equal(osNotifications.length, 0, "Headless mode must suppress OS notifications");

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, headless.ctx);
  });
});

// ---------------------------------------------------------------------------
// 7. /reload (session_start) recovery + transient no_active_session retry backoff,
//    SQLite widget hydration, unrelated chat clears warm widget, idle context = 0 tokens
// ---------------------------------------------------------------------------

test("7. /reload recovers active run with retry backoff and hydrates widget; unrelated prompt clears warm widget; idle before_agent_start injects 0 tokens", async () => {
  await withTempRepo(async (fixture) => {
    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    // Pre-create a persisted paused run on disk (simulating state surviving a /reload)
    const seedRunner = new FakeSherpaRunner();
    const seeded = await SherpaController.createAndStart(
      {
        repoRoot: fixture.repoRoot,
        runId: "run-reload-1",
        goal: "Reload recovery test",
        contract,
        calibration,
        budget: { maxAttempts: 2 },
        autoStart: false,
      },
      {
        runner: seedRunner,
        evalGateOptions: makeFastEvalGateOptions(),
        heldoutBaseDir: fixture.heldoutBaseDir,
      },
    );
    seeded.close();

    // First verify idle before_agent_start injects 0 tokens (returns undefined) on a clean repo
    const idlePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      resolveRepoRoot: () => null,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => new FakeSherpaRunner(),
    })(idlePi.pi);
    const idleUi = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    const idleHookRes = await idlePi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE_SYSTEM_PROMPT",
        messageType: "user",
        prompt: "What is 2 + 2?",
      },
      idleUi.ctx,
    );
    assert.equal(idleHookRes, undefined, "Idle before_agent_start must inject 0 tokens");

    // Now simulate /reload where first registerRoles fails with transient `no_active_session`
    // and succeeds on the retry backoff!
    let registerAttempts = 0;
    const reloadRunner = new FakeSherpaRunner({ defaultCostUsd: 0.04, defaultDurationMs: 10 });
    reloadRunner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("post-reload optimization"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 80, comment: "post reload opt" }),
      },
    });
    reloadRunner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: { verdict: "approve", reason: "clean" },
    });

    const reloadPi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => {
        registerAttempts += 1;
        if (registerAttempts === 1) {
          const err = new Error("no_active_session: pi-subagents not ready yet") as Error & {
            code?: string;
          };
          err.code = "no_active_session";
          return { ok: false, dispose() {}, error: err };
        }
        return { ok: true, dispose() {} };
      },
      createRunner: () => reloadRunner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      scheduleSeed: 11,
      enableOsNotify: false,
      sessionStartRetryDelaysMs: [20, 50],
    })(reloadPi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await reloadPi.emitEvent(
      "session_start",
      { type: "session_start", reason: "reload" },
      ui.ctx,
    );

    // Emit ready event / wait for backoff retry to recover run-reload-1 and hydrate widget!
    // (Test real timer-based backoff without manually emitting SUBAGENT_RPC_READY_EVENT)
    await waitUntil(() => ui.mountedWidgets.has(SHERPA_WIDGET_KEY), 5_000);
    assert.ok(registerAttempts >= 2, "Must retry transient no_active_session error via timer backoff");

    // Verify /sherpa <instruction> while paused forwards into chat with active run context
    await reloadPi.runCommand("sherpa", "Add $5 and focus on hash join", ui.ctx);
    assert.equal(reloadPi.sentUserMessages.length, 1);
    assert.match(reloadPi.sentUserMessages[0]!.content, /run-reload-1/);
    assert.match(reloadPi.sentUserMessages[0]!.content, /Add \$5 and focus on hash join/);

    // Also exercise sherpa_control(action="steer") directly on paused run
    const steerRes = await reloadPi.callTool(
      "sherpa_control",
      { action: "steer", message: "Prefer stack allocation over heap" },
      ui.ctx,
    );
    assert.equal(steerRes.details.ok, true);
    assert.equal(steerRes.details.pendingSteeringCount, 1);

    const widgetComp = ui.mountedWidgets.get(SHERPA_WIDGET_KEY)!;
    const rendered = widgetComp.render(120);
    assert.ok(rendered.length > 0 && rendered.length <= 4);
    assert.match(rendered.join("\n"), /Reload recovery test/);

    // Active (paused) run injects compact ephemeral context on before_agent_start
    const activeCtxRes = (await reloadPi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "Resume the run",
      },
      ui.ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.ok(activeCtxRes?.systemPrompt);
    assert.match(activeCtxRes.systemPrompt, /\[PI-SHERPA ACTIVE RUN\]/);
    assert.match(activeCtxRes.systemPrompt, /run-reload-1/);

    // Resume to completion (1 attempt -> completed with warm finished widget)
    const resumeRes = await reloadPi.callTool(
      "sherpa_control",
      { action: "resume", maxAttempts: 1, wait: true },
      ui.ctx,
    );
    assert.equal(resumeRes.details.ok, true);
    assert.equal(resumeRes.details.status, "completed");
    assert.equal(ui.mountedWidgets.has(SHERPA_WIDGET_KEY), true);

    // Related user prompt keeps the warm finished widget mounted & injects recent context
    const relatedCtxRes = (await reloadPi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "Can we land the sherpa winner?",
      },
      ui.ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.ok(relatedCtxRes?.systemPrompt);
    assert.match(relatedCtxRes.systemPrompt, /\[PI-SHERPA RECENT RUN\]/);
    assert.equal(ui.mountedWidgets.has(SHERPA_WIDGET_KEY), true);

    // Unrelated user prompt clears the warm finished widget (clearIfIdle) AND injects 0 tokens!
    const unrelatedCtxRes = await reloadPi.emitEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "Write a poem about autumn clouds",
      },
      ui.ctx,
    );
    assert.equal(unrelatedCtxRes, undefined, "Unrelated prompt after finished run must inject 0 tokens");
    assert.equal(
      ui.mountedWidgets.has(SHERPA_WIDGET_KEY),
      false,
      "Unrelated prompt must aggressively unmount finished warm widget",
    );
    assert.equal(
      ui.terminalInputHandlers.size,
      0,
      "Unmounted widget must detach onTerminalInput so pi-troop Down arrow is never starved",
    );

    await reloadPi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 8. SUBAGENT_RPC_READY_EVENT immediate retry + AbortSignal detach on wait:true
//    + sherpa_control(action="pause")
// ---------------------------------------------------------------------------

test("8. SUBAGENT_RPC_READY_EVENT triggers immediate retry; wait:true supports AbortSignal detach and sherpa_control pause", async () => {
  await withTempRepo(async (fixture) => {
    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    let climberStarted = false;
    let releaseClimber: (() => void) | undefined;
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.03, defaultDurationMs: 10 });
    runner.onRole<ClimberOutput>("sherpa-climber", async (_inv, ctx) => {
      climberStarted = true;
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        releaseClimber = () => {
          ctx.signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
      return {
        structured: makeClimberOutput("slow attempt finished"),
        writeFiles: {
          "src/planner.mjs": makePlannerSource({ trainMs: 100, comment: "slow noop" }),
        },
      };
    });

    let registerAttempts = 0;
    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => {
        registerAttempts += 1;
        if (registerAttempts === 1) {
          return {
            ok: false,
            dispose() {},
            error: new Error("pi-subagents did not handle registration"),
          };
        }
        return { ok: true, dispose() {} };
      },
      createRunner: () => runner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      enableOsNotify: false,
      sessionStartRetryDelaysMs: [60_000], // huge timer so only SUBAGENT_RPC_READY_EVENT fires immediately
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);
    assert.equal(registerAttempts, 1);

    // Emit SUBAGENT_RPC_READY_EVENT -> immediately retries role registration without waiting 60s!
    fakePi.emitBus(SUBAGENT_RPC_READY_EVENT, {});
    await waitUntil(() => registerAttempts >= 2, 2_000);

    // Start with wait:true + AbortSignal -> aborting detaches cleanly without stopping run!
    const ac = new AbortController();
    const waitPromise = fakePi.callTool(
      "sherpa_start",
      {
        goal: "Detachable wait test",
        contract,
        calibration,
        budget: { maxAttempts: 2 },
        wait: true,
      },
      ui.ctx,
      ac.signal,
    );

    await waitUntil(() => climberStarted, 5_000);
    ac.abort(new Error("user pressed Esc"));

    const detachRes = await waitPromise;
    assert.equal(detachRes.details.ok, true);
    assert.equal(detachRes.details.detached, true);
    assert.match(detachRes.text, /Detached from waiting/);

    // Now pause via sherpa_control(action="pause") and release the in-flight climber
    const pausePromise = fakePi.callTool(
      "sherpa_control",
      { action: "pause", message: "Checking metrics" },
      ui.ctx,
    );
    releaseClimber?.();
    const pauseRes = await pausePromise;
    assert.equal(pauseRes.details.ok, true);
    assert.equal(pauseRes.details.status, "paused");

    // Clean stop via sherpa_control(action="stop")
    const stopRes = await fakePi.callTool(
      "sherpa_control",
      { action: "stop" },
      ui.ctx,
    );
    assert.equal(stopRes.details.ok, true);
    assert.equal(stopRes.details.status, "stopped");

    await fakePi.emitEvent("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.ctx);
  });
});

// ---------------------------------------------------------------------------
// 9. session_shutdown during an active in-flight attempt suppresses stale
//    onMilestone / onUpdate / onWakeup callbacks (no spurious "failed" entries)
// ---------------------------------------------------------------------------

test("9. session_shutdown during an active in-flight attempt suppresses stale controller callbacks (zero spurious failed milestones)", async () => {
  await withTempRepo(async (fixture) => {
    const lockedFileHashes = await hashFiles(fixture.repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${fixture.harnessAbs}" --seed=train`,
      fullTestCommand: "node test/planner.test.mjs",
      metric: {
        name: "latency_ms",
        unit: "ms",
        direction: "lower",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: { mode: "exact-hash" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };
    const calibration: CalibrationResult = {
      samples: [100, 100, 100],
      median: 100,
      mad: 0,
      cv: 0,
      trialDurationMs: 50,
    };

    let climberStarted = false;
    let resolveInFlight!: () => void;
    const baseRunner = new FakeSherpaRunner({ defaultCostUsd: 0.03, defaultDurationMs: 10 });
    baseRunner.onRole<ClimberOutput>("sherpa-climber", async () => {
      climberStarted = true;
      await new Promise<void>((resolve) => {
        resolveInFlight = resolve;
      });
      // Simulate an in-flight runner failing after session_shutdown closed SQLite,
      // forcing SherpaController's runLoop() catch block to execute emitMilestone("failed").
      return {
        ok: false,
        aborted: false,
        error: "runner disposed during reload",
      };
    });

    const wrappedRunner = {
      name: "fake-reload-race",
      run: baseRunner.run.bind(baseRunner),
      dispose() {
        baseRunner.dispose();
        resolveInFlight?.();
      },
    };

    const fakePi = makeFakePi();
    createPiSherpaExtension({
      env: {},
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => wrappedRunner,
      evalGateOptions: makeFastEvalGateOptions(),
      heldoutBaseDir: fixture.heldoutBaseDir,
      enableSimplifyAndProve: false,
      enableOsNotify: false,
    })(fakePi.pi);

    const ui = makeFakeCtx({ cwd: fixture.repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", { type: "session_start", reason: "startup" }, ui.ctx);

    const startRes = await fakePi.callTool(
      "sherpa_start",
      {
        goal: "Reload teardown race test",
        contract,
        calibration,
        budget: { maxAttempts: 2 },
      },
      ui.ctx,
    );
    assert.equal(startRes.details.ok, true);
    await waitUntil(() => climberStarted, 5_000);

    const entriesBeforeShutdown = fakePi.appendedEntries.length;
    const wakeupsBeforeShutdown = fakePi.sentMessages.length;

    // Trigger session_shutdown while attempt is actively in-flight (like /reload)
    await fakePi.emitEvent(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      ui.ctx,
    );

    // Give the old runLoop() promise time to hit its catch block & attempt late callbacks
    await new Promise((r) => setTimeout(r, 150));

    const entriesAfterShutdown = fakePi.appendedEntries.slice(entriesBeforeShutdown);
    assert.equal(
      entriesAfterShutdown.length,
      0,
      `Expected 0 spurious milestones after session_shutdown, got: ${JSON.stringify(entriesAfterShutdown)}`,
    );
    assert.equal(
      fakePi.sentMessages.length,
      wakeupsBeforeShutdown,
      "Expected 0 late wakeup messages after session_shutdown",
    );
    assert.equal(
      ui.mountedWidgets.has(SHERPA_WIDGET_KEY),
      false,
      "Widget must remain unmounted after session_shutdown",
    );
  });
});

