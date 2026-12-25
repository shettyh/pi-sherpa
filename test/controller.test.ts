import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  generateMorningReport,
  SherpaController,
  type ControllerSnapshot,
  type MilestoneEvent,
  type SherpaControllerDeps,
  type WakeupEvent,
} from "../src/controller.ts";
import { EvalGate, type EvalGateOptions, type HeldoutConfig } from "../src/eval-gate.ts";
import { PROMPT_CACHE_BOUNDARY } from "../src/field-notes.ts";
import { FakeSherpaRunner } from "../src/runner/fake.ts";
import type {
  AdvisorOutput,
  ClimberOutput,
  VerifierOutput,
} from "../src/runner/types.ts";
import { isPathOutsideRepo } from "../src/store.ts";
import type { CalibrationResult, EvalContract } from "../src/types.ts";
import {
  getHeadInfo,
  gitExec,
  hashFiles,
  listCheckpointRefs,
  sherpaBaseRef,
  sherpaCheckpointRef,
} from "../src/worktree.ts";

// ---------------------------------------------------------------------------
// Deterministic Temp Repo Fixture Helpers
// (NEVER touches /Users/shetty/work/pi-sherpa)
// ---------------------------------------------------------------------------

interface FixtureContext {
  readonly repoRoot: string;
  readonly heldoutBaseDir: string;
  readonly contract: EvalContract;
  readonly calibration: CalibrationResult;
  readonly heldoutConfig: HeldoutConfig;
  readonly evalGateOptions: EvalGateOptions;
}

function makePlannerSource(opts: {
  readonly trainMs: number;
  readonly heldoutMs?: number;
  readonly parseMs?: number;
  readonly joinMs?: number;
  readonly brokenTest?: boolean;
  readonly comment?: string;
}): string {
  const heldoutMs = opts.heldoutMs ?? opts.trainMs;
  const parseMs = opts.parseMs ?? Math.round(opts.trainMs * 0.6 * 10) / 10;
  const joinMs = opts.joinMs ?? Math.round((opts.trainMs - parseMs) * 10) / 10;
  const headerComment = opts.comment ? `// ${opts.comment}\n` : "";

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
  };
}

async function withTempFixtureRepo(
  fn: (ctx: FixtureContext) => Promise<void>,
  opts?: { readonly initialMs?: number; readonly withSmoke?: boolean },
): Promise<void> {
  const rawRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sherpa-ctrl-repo-"));
  const rawHeldout = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sherpa-ctrl-heldout-"),
  );
  const repoRoot = await fsp.realpath(rawRepo);
  const heldoutBaseDir = await fsp.realpath(rawHeldout);

  try {
    await gitExec(repoRoot, ["init", "-b", "main"]);
    await gitExec(repoRoot, ["config", "user.name", "Test User"]);
    await gitExec(repoRoot, ["config", "user.email", "test@example.com"]);
    await gitExec(repoRoot, ["config", "commit.gpgsign", "false"]);

    await fsp.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fsp.mkdir(path.join(repoRoot, "test"), { recursive: true });
    await fsp.mkdir(path.join(repoRoot, ".pi", "sherpa"), { recursive: true });

    const initialMs = opts?.initialMs ?? 100;
    await fsp.writeFile(
      path.join(repoRoot, "src/planner.mjs"),
      makePlannerSource({ trainMs: initialMs, parseMs: 60, joinMs: 40 }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(repoRoot, "test/planner.test.mjs"),
      makeUnitTestSource(),
      "utf8",
    );

    await gitExec(repoRoot, ["add", "src/planner.mjs", "test/planner.test.mjs"]);
    await gitExec(repoRoot, ["commit", "-m", "initial commit"]);

    // Ephemeral untracked benchmark harness inside .pi/sherpa/bench.mjs
    const harnessAbs = path.join(repoRoot, ".pi/sherpa/bench.mjs");
    await fsp.writeFile(harnessAbs, makeHarnessSource(), "utf8");

    const lockedFileHashes = await hashFiles(repoRoot, ["test/planner.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${harnessAbs}" --seed=train`,
      ...(opts?.withSmoke !== false
        ? { smokeCommand: "node --check src/planner.mjs" }
        : {}),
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
      ephemeralHarnessPath: ".pi/sherpa/bench.mjs",
    };

    const evalGateOptions = makeFastEvalGateOptions();
    const evalGate = new EvalGate(evalGateOptions);
    const cal = await evalGate.calibrateBaseline(repoRoot, contract, {
      trialCount: 3,
      measurabilityThresholds: { minSweetSpotDurationMs: 0 },
    });
    assert.equal(cal.measurable, true, `Baseline should be measurable: ${cal.summary}`);

    const heldoutConfig: HeldoutConfig = {
      seed: "heldout-99",
      pairCount: 2,
    };

    await fn({
      repoRoot,
      heldoutBaseDir,
      contract,
      calibration: cal.calibration,
      heldoutConfig,
      evalGateOptions,
    });
  } finally {
    await fsp.rm(repoRoot, { recursive: true, force: true });
    await fsp.rm(heldoutBaseDir, { recursive: true, force: true });
  }
}

function makeClimberOutput(
  mechanism: string,
  extra?: Partial<ClimberOutput>,
): ClimberOutput {
  return {
    targetHotspot: "runQuery() hot loop",
    singleMechanism: mechanism,
    expectedDelta: "-15% latency",
    rationale: `Applies ${mechanism} cleanly without changing semantics`,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Happy-Path End-to-End: Optimize -> Simplify & Prove -> Morning Report -> Land + Keep Bench -> Safe Undo
// ---------------------------------------------------------------------------

test("happy-path optimization, Simplify & Prove, Morning Report, smart landing + keepBench, and safe undo", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.08, defaultDurationMs: 25 });

    // Attempt #1 (fast): 100 -> 86 ms (+16.3%, <= 20% so no anomalous verifier yet)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("pre-allocate row buffer"),
      costUsd: 0.08,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 86,
          heldoutMs: 86,
          parseMs: 50,
          joinMs: 36,
          comment: "opt 1: pre-allocate row buffer",
        }),
      },
    });

    // Attempt #2 (fast): 86 -> 74 ms (+16.2% step, cumulative -26% vs baseline)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("avoid redundant hash re-probing"),
      costUsd: 0.09,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 74,
          heldoutMs: 74,
          parseMs: 42,
          joinMs: 32,
          comment: "opt 2: avoid redundant hash re-probing (contains dead helper comment)",
        }),
      },
    });

    // Attempt #3 (fast): valid regression 74 -> 92 ms (must be discarded with NO milestone)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("speculative sort before filter"),
      costUsd: 0.07,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 92,
          heldoutMs: 92,
          parseMs: 52,
          joinMs: 40,
        }),
      },
    });

    // Simplify & Prove pass (deep): cleans comments, preserves exact 74 ms speed
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("remove dead helper comment from winning diff"),
      costUsd: 0.11,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 74,
          heldoutMs: 74,
          parseMs: 42,
          joinMs: 32,
          comment: "simplified clean winner",
        }),
      },
    });

    // Final sherpa-verifier audit on simplified winner
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Clean optimization preserving exact semantics and passing held-out",
      },
      costUsd: 0.04,
    });

    const milestones: MilestoneEvent[] = [];
    const wakeups: WakeupEvent[] = [];
    const updates: ControllerSnapshot[] = [];

    const deps: SherpaControllerDeps = {
      runner,
      evalGateOptions: ctx.evalGateOptions,
      heldoutBaseDir: ctx.heldoutBaseDir,
      scheduleSeed: "happy-seed",
      models: {
        default: "anthropic/claude-sonnet-4-5",
        advisor: "off",
      },
      onMilestone: (ev) => milestones.push(ev),
      onWakeup: (ev) => wakeups.push(ev),
      onUpdate: (snap) => updates.push(snap),
    };

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "happy-run-1",
        goal: "Speed up query planner latency",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 3, maxBudgetUsd: 5.0 },
        baselineArchitectureSummary: "runQuery executes parse then join over rows.",
      },
      deps,
    );

    try {
      const settled = await controller.waitUntilSettled();

      // Verify zero wakeup fired while waiting synchronously
      assert.equal(wakeups.length, 0, "onWakeup must be suppressed during waitUntilSettled()");
      assert.ok(updates.length > 0, "onUpdate should fire during run");

      // Verify terminal state & Simplify & Prove acceptance
      assert.equal(settled.status, "completed");
      assert.equal(settled.phase, "completed");
      assert.notEqual(settled.incumbentSha, settled.baseSha);
      assert.equal(settled.incumbentMetric, 74);
      assert.ok(settled.relativeGainFromBaseline > 0.25);
      assert.ok(settled.finalization);
      assert.equal(settled.finalization.simplifyAttempted, true);
      assert.equal(settled.finalization.simplifiedAccepted, true);
      assert.equal(settled.finalization.cleanBuildVerified, true);
      assert.equal(settled.finalization.fullTestsPassed, true);
      assert.equal(settled.finalization.heldoutVerified, true);
      assert.equal(settled.finalization.heldoutPassed, true);
      assert.equal(settled.finalization.verifierAudit?.verdict, "approve");

      // Verify external held-out config stayed strictly outside repoRoot
      const storedRun = controller.store.getRun();
      assert.ok(storedRun?.contract.heldoutConfigPath);
      assert.equal(
        isPathOutsideRepo(ctx.repoRoot, storedRun.contract.heldoutConfigPath),
        true,
      );

      // Verify writer safety: NEVER pass toolBudget to sherpa-climber; read-only roles get toolBudget
      const climberCalls = runner.getCallsForRole("sherpa-climber");
      assert.equal(climberCalls.length, 4); // 3 loop attempts + 1 Simplify & Prove
      for (const call of climberCalls) {
        assert.equal(call.toolBudget, undefined);
      }
      const verifierCalls = runner.getCallsForRole("sherpa-verifier");
      assert.equal(verifierCalls.length, 1);
      assert.deepEqual(verifierCalls[0]?.toolBudget, { soft: 15, hard: 20 });
      assert.equal(runner.getCallsForRole("sherpa-advisor").length, 0);

      // Verify milestones: start, 2x new_winner, finalize — ZERO milestones on discard #3
      const milestoneKinds = milestones.map((m) => m.kind);
      assert.deepEqual(milestoneKinds, ["start", "new_winner", "new_winner", "finalize"]);

      // Verify Base-Camp phase diagnostics captured on incumbent checkpoint
      const incCp = controller.store.getIncumbentCheckpoint();
      assert.ok(incCp?.diagnostics);
      assert.equal(incCp.diagnostics.parse, 42);
      assert.equal(incCp.diagnostics.join, 32);

      // Verify Morning Report content
      const report = generateMorningReport(settled, controller.store);
      assert.equal(report.hasWinner, true);
      assert.ok(report.winnerComparison);
      assert.ok(report.winnerComparison.ci95Low > 0);
      assert.ok(report.winnerComparison.signFlipPValue < 0.05);
      assert.equal(report.verification?.cleanBuildVerified, true);
      assert.equal(report.verification?.heldoutPassed, true);
      assert.equal(report.verification?.verifierVerdict, "approve");
      assert.ok(report.runnerUpFootnote, "Should tuck runner-up into 1-line footnote");
      assert.match(report.markdown, /95% CI/);
      assert.match(report.markdown, /clean build: passed/);
      assert.match(report.markdown, /held-out: passed/);

      // Verify smart landing + keepBench
      const preHead = (await getHeadInfo(ctx.repoRoot)).sha;
      const landed = await controller.apply({
        keepBench: true,
        benchSlug: "planner",
      });
      assert.equal(landed.ok, true, landed.error);
      assert.equal(landed.strategyUsed, "ff");
      assert.equal(landed.preApplyHeadSha, preHead);
      assert.equal(landed.keptBenchPath, "bench/sherpa-planner.mjs");
      assert.equal(
        fs.existsSync(path.join(ctx.repoRoot, "bench/sherpa-planner.mjs")),
        true,
      );
      const landedPlanner = await fsp.readFile(
        path.join(ctx.repoRoot, "src/planner.mjs"),
        "utf8",
      );
      assert.match(landedPlanner, /simplified clean winner/);

      const runAfterLand = controller.store.getRun();
      assert.equal(runAfterLand?.preApplyHeadSha, preHead);
      assert.equal(runAfterLand?.landedSha, landed.landedSha);
      assert.equal(milestones[milestones.length - 1]?.kind, "landed");

      // Verify 4-check safe undo restores original HEAD and prevents double-undo
      const undone = await controller.undo();
      assert.equal(undone.ok, true, undone.error);
      assert.equal(undone.restoredHeadSha, preHead);
      assert.equal((await getHeadInfo(ctx.repoRoot)).sha, preHead);
      assert.equal(
        fs.existsSync(path.join(ctx.repoRoot, "bench/sherpa-planner.mjs")),
        false,
      );

      const secondUndo = await controller.undo();
      assert.equal(secondUndo.ok, false);
      assert.equal(secondUndo.refusalReason, "already_undone");
    } finally {
      controller.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Simplify & Prove Failure Fallback (Keeps Verified Pre-Simplification Winner)
// ---------------------------------------------------------------------------

test("Simplify & Prove failure falls back to pre-simplification winner with clean-build + held-out + final verifier", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 20 });

    // Attempt #1: legitimate win 100 -> 84 ms
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("fast loop unrolling"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 84,
          heldoutMs: 84,
          comment: "verified pre-simplify winner",
        }),
      },
    });

    // Simplify & Prove pass breaks unit tests!
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("over-aggressive simplification"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 84,
          heldoutMs: 84,
          brokenTest: true,
        }),
      },
    });

    // Final verifier must still run on the pre-simplification fallback winner!
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Pre-simplification winner verified cleanly",
      },
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "simplify-fallback-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 1, maxBudgetUsd: 5.0 },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "fallback-seed",
      },
    );

    try {
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.ok(settled.finalization);
      assert.equal(settled.finalization.simplifyAttempted, true);
      assert.equal(settled.finalization.simplifiedAccepted, false);
      assert.equal(settled.finalization.fallbackUsed, true);
      assert.equal(settled.finalization.cleanBuildVerified, true);
      assert.equal(settled.finalization.fullTestsPassed, true);
      assert.equal(settled.finalization.heldoutVerified, true);
      assert.equal(settled.finalization.heldoutPassed, true);
      assert.equal(settled.finalization.verifierAudit?.verdict, "approve");
      assert.equal(settled.incumbentMetric, 84);

      // Verifier was called once on the pre-simplification winner
      assert.equal(runner.getCallsForRole("sherpa-verifier").length, 1);

      // Landed code must be the pre-simplification winner (NOT the broken simplification!)
      const landed = await controller.apply();
      assert.equal(landed.ok, true, landed.error);
      const code = await fsp.readFile(path.join(ctx.repoRoot, "src/planner.mjs"), "utf8");
      assert.match(code, /verified pre-simplify winner/);
    } finally {
      controller.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Stall Escalation, Early 0%-Gain Exit, Async Wakeup, & Optional Advisor
// ---------------------------------------------------------------------------

test("stall escalation (fast -> deep -> early 0%-gain exit well under $5) + async wakeup + advisor off", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.06, defaultDurationMs: 15 });

    let attemptIdx = 0;
    runner.onRole<ClimberOutput>("sherpa-climber", () => {
      attemptIdx += 1;
      const ms = 105 + attemptIdx; // every attempt regresses slightly
      return {
        structured: makeClimberOutput(`ineffective tweak #${attemptIdx}`),
        costUsd: 0.06,
        writeFiles: {
          "src/planner.mjs": makePlannerSource({
            trainMs: ms,
            heldoutMs: ms,
            comment: `attempt ${attemptIdx}`,
          }),
        },
      };
    });

    const milestones: MilestoneEvent[] = [];
    const wakeups: WakeupEvent[] = [];
    let resolveWakeup!: (ev: WakeupEvent) => void;
    const wakeupPromise = new Promise<WakeupEvent>((resolve) => {
      resolveWakeup = resolve;
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "stall-zero-gain-run",
        goal: "Optimize query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: {
          maxBudgetUsd: 5.0,
          maxAttempts: 30,
          fastStallLimit: 3,
          deepStallLimit: 2,
        },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "stall-seed",
        models: { advisor: "off" },
        onMilestone: (ev) => milestones.push(ev),
        onWakeup: (ev) => {
          wakeups.push(ev);
          resolveWakeup(ev);
        },
      },
    );

    try {
      // Do NOT call waitUntilSettled() first so async onWakeup fires on terminal completion!
      const wakeup = await wakeupPromise;
      const settled = await controller.waitUntilSettled();

      assert.equal(settled.status, "completed");
      assert.equal(settled.finishReason, "stalled_out");
      assert.equal(settled.incumbentSha, settled.baseSha);
      assert.equal(settled.usage.attemptsUsed, 5); // 3 fast + 2 deep
      assert.ok(settled.usage.spentUsd < 1.0, `Expected early stop well under $5, spent $${settled.usage.spentUsd}`);

      // Verify tiers: 3 fast followed by 2 deep
      const attempts = controller.store.listAttempts();
      assert.deepEqual(
        attempts.map((a) => a.tier),
        ["fast", "fast", "fast", "deep", "deep"],
      );
      for (const a of attempts) {
        assert.equal(a.status, "discarded");
        assert.equal(a.failureType, "valid_regression");
      }

      // Advisor is "off" -> NEVER called; verifier NEVER called on 0% gain
      assert.equal(runner.getCallsForRole("sherpa-advisor").length, 0);
      assert.equal(runner.getCallsForRole("sherpa-verifier").length, 0);

      // Milestones: start -> escalate_deep (once!) -> finalize (ZERO per-discard milestones)
      assert.deepEqual(
        milestones.map((m) => m.kind),
        ["start", "escalate_deep", "finalize"],
      );

      // Async wakeup fired exactly once with completed report
      assert.equal(wakeups.length, 1);
      assert.equal(wakeup.kind, "completed");
      assert.ok(wakeup.report);

      // Morning Report delivers actionable 0%-gain diagnostics
      const report = generateMorningReport(settled, controller.store);
      assert.equal(report.hasWinner, false);
      assert.equal(report.baselinePhaseBreakdown.length, 2);
      assert.equal(report.baselinePhaseBreakdown[0]?.phase, "parse");
      assert.equal(report.baselinePhaseBreakdown[0]?.ms, 60);
      assert.equal(report.disprovedHypotheses.length, 5);
      assert.ok(report.structuralNotes.length > 0);
      assert.match(report.markdown, /Baseline Phase Breakdown/);
      assert.match(report.markdown, /Disproved Hypotheses/);
      assert.match(report.markdown, /Structural Notes/);
    } finally {
      controller.close();
    }
  });
});

test("optional sherpa-advisor is consulted on deep stall when configured and populates structural notes", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 10 });

    let idx = 0;
    runner.onRole<ClimberOutput>("sherpa-climber", () => {
      idx += 1;
      return {
        structured: makeClimberOutput(`stalled attempt #${idx}`),
        writeFiles: {
          "src/planner.mjs": makePlannerSource({
            trainMs: 105 + idx,
            comment: `stall ${idx}`,
          }),
        },
      };
    });

    runner.enqueue<AdvisorOutput>("sherpa-advisor", {
      structured: {
        diagnosis: "Remaining latency is bound by locked serialization boundary.",
        structuralBlockers: [
          "Public return schema in locked tests prevents switching to columnar binary output.",
        ],
        recommendations: ["Try zero-copy row projection"],
      },
      costUsd: 0.12,
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "advisor-enabled-run",
        goal: "Optimize query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        budget: {
          maxBudgetUsd: 5.0,
          maxAttempts: 20,
          fastStallLimit: 2,
          deepStallLimit: 2,
        },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "advisor-seed",
        models: {
          advisor: "anthropic/claude-opus-4-6:high",
        },
      },
    );

    try {
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(runner.getCallsForRole("sherpa-advisor").length, 1);

      // Final deep climber prompt received advisor diagnosis notes
      const climberPrompts = runner.getPromptsForRole("sherpa-climber");
      assert.match(
        climberPrompts[climberPrompts.length - 1] ?? "",
        /Advisor Plateau Diagnosis/,
      );
      assert.match(
        climberPrompts[climberPrompts.length - 1] ?? "",
        /locked serialization boundary/,
      );

      // Morning Report surfaces advisor's structural blockers
      const report = generateMorningReport(settled, controller.store);
      assert.ok(
        report.structuralNotes.some((n) => n.includes("columnar binary output")),
      );
    } finally {
      controller.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Anomalous >20% Jump Triggering sherpa-verifier `reject_cheat` -> Next Climber Field Notes
// ---------------------------------------------------------------------------

test("anomalous >20% jump triggering sherpa-verifier reject_cheat keeps incumbent untouched and feeds reason to next climber", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.07, defaultDurationMs: 15 });

    // Attempt #1: huge +100% jump (100 -> 50 ms) triggers sherpa-verifier (>20% jump)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("global cross-call memoization cache"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 50,
          heldoutMs: 50,
          comment: "cheat memoization shortcut",
        }),
      },
    });

    // Verifier #1 rejects attempt #1 as reward hacking!
    const rejectReason =
      "Unbounded global memoization cache bypasses query execution across calls";
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "reject_cheat",
        reason: rejectReason,
        findings: ["src/planner.mjs: caches result globally"],
      },
      costUsd: 0.04,
    });

    // Attempt #2: honest optimization (100 -> 85 ms, +17.6% <= 20%) -> accepted!
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("single-pass fused filter"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 85,
          heldoutMs: 85,
          comment: "legitimate fused filter",
        }),
      },
    });

    // Simplify & Prove makes no changes (empty diff) -> verifies winner cleanly
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("already minimal diff"),
    });

    // Final landing verifier approves legitimate winner #2
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Legitimate single-pass filter verified cleanly",
      },
      costUsd: 0.04,
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "cheat-reject-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 2, maxBudgetUsd: 5.0 },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "cheat-seed",
      },
    );

    try {
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");

      const attempts = controller.store.listAttempts();
      // Attempt #1 must be rejected_cheat with verifier reason
      assert.equal(attempts[0]?.status, "rejected_cheat");
      assert.equal(attempts[0]?.verifier?.verdict, "reject_cheat");
      assert.equal(attempts[0]?.verifier?.reason, rejectReason);

      // Attempt #2 must have started from baseSha (incumbent was untouched by cheat #1!)
      assert.equal(attempts[1]?.parentCheckpointSha, settled.baseSha);
      assert.equal(attempts[1]?.status, "kept");

      // Climber #2's prompt MUST include the anti-cheat rejection reason under (D) Rejected (Anti-Cheat)
      const climberPrompts = runner.getPromptsForRole("sherpa-climber");
      assert.ok(climberPrompts.length >= 2);
      assert.match(climberPrompts[1]!, /#### \(D\) Rejected \(Anti-Cheat\)/);
      assert.ok(
        climberPrompts[1]!.includes(rejectReason),
        "Next climber Field Notes must include exact verifier rejection reason",
      );

      // Final verified incumbent is legitimate attempt #2 (85 ms), NOT cheated 50 ms!
      assert.equal(settled.incumbentMetric, 85);
      assert.equal(settled.incumbentSha, attempts[1]?.candidateSha);
    } finally {
      controller.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Crash / `/reload` Recovery (`openActive` & `openRun`)
// ---------------------------------------------------------------------------

test("crash / /reload recovery marks interrupted attempt aborted, resets slot-b, preserves steering note, and resumes cleanly", async () => {
  await withTempFixtureRepo(async (ctx) => {
    // Phase 1: Run 1 winning attempt, then pause so we have a real incumbent checkpoint.
    const runner1 = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 15 });
    runner1.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("phase 1 optimization"),
      costUsd: 0.05,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 86,
          heldoutMs: 86,
          comment: "phase 1 win",
        }),
      },
    });

    const controller1 = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "reload-recovery-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 2, maxBudgetUsd: 5.0 },
      },
      {
        runner: runner1,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "reload-seed",
        onMilestone: (ev) => {
          if (ev.kind === "new_winner") {
            void controller1.pause("Simulate before crash");
          }
        },
      },
    );

    const pausedSnap = await controller1.waitUntilSettled();
    assert.equal(pausedSnap.status, "paused");
    const incumbentShaBeforeCrash = pausedSnap.incumbentSha;
    assert.notEqual(incumbentShaBeforeCrash, pausedSnap.baseSha);

    // Simulate crash mid-attempt #2:
    // - run status is "running"
    // - attempt #2 is "running" with spent cost 0.07
    // - steering note was consumed by attempt #2 before crash
    // - slot-b contains dirty half-edited source + untracked garbage file
    controller1.store.updateRunStatus("running");
    const crashedAttempt = controller1.store.createAttempt({
      parentCheckpointSha: incumbentShaBeforeCrash,
      tier: "fast",
      status: "running",
      costUsd: 0.07,
      durationMs: 120,
      summary: "In-flight climber before crash",
    });
    controller1.store.recordProgress({ deltaUsd: 0.07, deltaElapsedMs: 120 });
    const steerNote = controller1.store.enqueueSteeringNote(
      "focus on join() allocation overhead",
    );
    controller1.store.markSteeringNotesConsumed([steerNote.id], crashedAttempt.id);

    await fsp.writeFile(
      path.join(controller1.slotPool.slotB, "src/planner.mjs"),
      "CORRUPTED HALF EDITED FILE {{{",
      "utf8",
    );
    await fsp.writeFile(
      path.join(controller1.slotPool.slotB, "untracked-crash-garbage.tmp"),
      "garbage",
      "utf8",
    );
    controller1.close();

    // Phase 2: Reopen via openActive() with a fresh runner -> recovers & completes!
    const runner2 = new FakeSherpaRunner({ defaultCostUsd: 0.06, defaultDurationMs: 15 });
    let slotBContentSeenByResumedClimber = "";
    let garbageExistedInSlotB = true;

    // Attempt #3 (resumed fast attempt): wins 86 -> 74 ms
    runner2.enqueue<ClimberOutput>("sherpa-climber", async (inv) => {
      slotBContentSeenByResumedClimber = await fsp.readFile(
        path.join(inv.cwd, "src/planner.mjs"),
        "utf8",
      );
      garbageExistedInSlotB = fs.existsSync(
        path.join(inv.cwd, "untracked-crash-garbage.tmp"),
      );
      return {
        structured: makeClimberOutput("phase 2 join allocation reuse"),
        costUsd: 0.06,
        writeFiles: {
          "src/planner.mjs": makePlannerSource({
            trainMs: 74,
            heldoutMs: 74,
            comment: "phase 2 resumed win",
          }),
        },
      };
    });

    // Simplify & Prove (no-op) + Final Verifier (approve)
    runner2.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("no simplification needed"),
    });
    runner2.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Resumed winner cleanly verified",
      },
    });

    const controller2 = await SherpaController.openActive(ctx.repoRoot, {
      runner: runner2,
      evalGateOptions: ctx.evalGateOptions,
      heldoutBaseDir: ctx.heldoutBaseDir,
      scheduleSeed: "reload-seed-2",
    });
    assert.ok(controller2, "openActive should find and recover the interrupted run");

    try {
      const settled = await controller2.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(settled.incumbentMetric, 74);

      // Verify interrupted attempt #2 was marked aborted with cost preserved
      const attempts = controller2.store.listAttempts();
      const recoveredAttempt2 = attempts.find((a) => a.id === crashedAttempt.id);
      assert.equal(recoveredAttempt2?.status, "aborted");
      assert.equal(recoveredAttempt2?.costUsd, 0.07);

      // Verify slot-b was cleanly reset to incumbent before attempt #3 ran
      assert.match(slotBContentSeenByResumedClimber, /phase 1 win/);
      assert.equal(garbageExistedInSlotB, false);

      // Verify released steering note was delivered to resumed climber #3
      const resumedPrompts = runner2.getPromptsForRole("sherpa-climber");
      assert.ok(
        resumedPrompts[0]?.includes("focus on join() allocation overhead"),
        "Steering note released on crash recovery must be injected into next climber",
      );

      // Also verify openRun() can reopen the completed run for inspection / Morning Report
      controller2.close();
      const reopened = await SherpaController.openRun(
        ctx.repoRoot,
        "reload-recovery-run",
        {
          runner: new FakeSherpaRunner(),
          evalGateOptions: ctx.evalGateOptions,
          heldoutBaseDir: ctx.heldoutBaseDir,
        },
      );
      try {
        const snap = reopened.getSnapshot();
        assert.equal(snap.status, "completed");
        assert.equal(snap.incumbentMetric, 74);
        const report = generateMorningReport(snap, reopened.store);
        assert.equal(report.hasWinner, true);
      } finally {
        reopened.close();
      }
    } finally {
      if (!controller2.store.isClosed()) {
        controller2.close();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Budget Cap Pause + Resume, Active .pi/troop/ Refusal, stop() Kill Switch,
//    Top-3 Checkpoint Pruning, & Byte-Identical Prompt-Cached Prefix
// ---------------------------------------------------------------------------

test("budget cap pause -> steer + resume with added budget -> byte-identical prompt-cached prefix across iterations", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.10, defaultDurationMs: 15 });

    // Attempt #1: 100 -> 88 ms ($0.10)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("opt step 1"),
      costUsd: 0.10,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 88, heldoutMs: 88, comment: "step 1" }),
      },
    });
    // Attempt #2: 88 -> 78 ms ($0.10 -> total $0.20 >= $0.15 budget cap -> pauses!)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("opt step 2"),
      costUsd: 0.10,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 78, heldoutMs: 78, comment: "step 2" }),
      },
    });
    // Attempt #3 (after resume + steer): 78 -> 70 ms
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("opt step 3 following steering"),
      costUsd: 0.10,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 70, heldoutMs: 70, comment: "step 3" }),
      },
    });
    // Attempt #4: 70 -> 63 ms (triggers top-3 checkpoint pruning of cp-1!)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("opt step 4"),
      costUsd: 0.10,
      writeFiles: {
        "src/planner.mjs": makePlannerSource({ trainMs: 63, heldoutMs: 63, comment: "step 4" }),
      },
    });
    // Simplify & Prove (no-op) + Final Verifier (approve)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("already clean"),
      costUsd: 0.05,
    });
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "All 4 optimizations cleanly verified",
      },
      costUsd: 0.05,
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "budget-and-prefix-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxBudgetUsd: 0.15, maxAttempts: 4 },
        baselineArchitectureSummary: "Static baseline architecture summary.",
        roadmap: ["optimize parse()", "optimize join()"],
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "budget-seed",
      },
    );

    try {
      // Hits $0.15 budget cap after attempt #2 ($0.20 spent) and pauses cleanly!
      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "budget_exhausted");
      assert.equal(paused.usage.attemptsUsed, 2);
      assert.ok(paused.usage.spentUsd >= 0.15);

      // Steer while paused and resume with added budget
      controller.steer("avoid temporary array spreads in join()");
      await controller.resume({ addBudgetUsd: 3.0 });

      const completed = await controller.waitUntilSettled();
      assert.equal(completed.status, "completed");
      assert.equal(completed.incumbentMetric, 63);
      assert.equal(completed.budget.maxBudgetUsd, 3.15);

      // Verify steering note was injected into attempt #3 prompt
      const prompts = runner.getPromptsForRole("sherpa-climber");
      assert.equal(prompts.length, 5); // 4 attempts + 1 Simplify & Prove
      assert.ok(prompts[2]!.includes("avoid temporary array spreads in join()"));

      // Verify BYTE-IDENTICAL prompt-cached prefix across ALL climber invocations (including Simplify & Prove!)
      const prefixes = prompts.map((p) => {
        const idx = p.indexOf(PROMPT_CACHE_BOUNDARY);
        assert.ok(idx > 0, "Climber prompt must contain PROMPT_CACHE_BOUNDARY");
        return p.slice(0, idx);
      });
      for (let i = 1; i < prefixes.length; i += 1) {
        assert.equal(
          prefixes[i],
          prefixes[0],
          `Prompt-cached prefix on call #${i + 1} must be byte-identical to call #1`,
        );
      }

      // Verify prefix NEVER leaks external held-out config path!
      const heldoutPath = controller.store.getRun()?.contract.heldoutConfigPath;
      assert.ok(heldoutPath);
      assert.equal(prefixes[0]!.includes(heldoutPath), false);

      // Verify top-3 checkpoint retention in BOTH SQLite and Git refs (4 wins -> cp-1 pruned!)
      const topCps = controller.store.getTopCheckpoints(10);
      assert.equal(topCps.length, 3);
      assert.deepEqual(
        topCps.map((cp) => cp.attemptId),
        [4, 3, 2],
      );
      const gitRefs = await listCheckpointRefs(ctx.repoRoot, "budget-and-prefix-run");
      assert.equal(gitRefs.length, 3);
      assert.deepEqual(
        gitRefs.map((r) => r.attemptId).sort(),
        ["2", "3", "4"],
      );
    } finally {
      controller.close();
    }
  });
});

test("refuses cleanly when .pi/troop/ has an active wave", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const troopRunDir = path.join(ctx.repoRoot, ".pi", "troop", "wave-active-1");
    await fsp.mkdir(troopRunDir, { recursive: true });
    const troopDb = new DatabaseSync(path.join(troopRunDir, "state.sqlite"));
    try {
      troopDb.exec(
        "CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO runs (id, status) VALUES ('wave-active-1', 'running');",
      );
    } finally {
      troopDb.close();
    }

    await assert.rejects(
      () =>
        SherpaController.createAndStart(
          {
            repoRoot: ctx.repoRoot,
            runId: "refused-by-troop",
            goal: "Should refuse",
            contract: ctx.contract,
            calibration: ctx.calibration,
          },
          {
            runner: new FakeSherpaRunner(),
            evalGateOptions: ctx.evalGateOptions,
            heldoutBaseDir: ctx.heldoutBaseDir,
          },
        ),
      /pi-troop/i,
    );

    // Ensure no run state directory was created under .pi/sherpa/refused-by-troop
    assert.equal(
      fs.existsSync(path.join(ctx.repoRoot, ".pi", "sherpa", "refused-by-troop")),
      false,
    );
  });
});

test("stop() kill switch cancels active runner immediately, cleans worktrees, preserves best checkpoint ref, and emits no LLM wakeup", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 10 });

    // Attempt #1 wins quickly -> pins refs/sherpa/<runId>/cp-1
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("first fast win"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 85,
          heldoutMs: 85,
          comment: "preserved best winner",
        }),
      },
    });

    // Attempt #2 hangs for 10s until aborted by stop()
    let attempt2StartedResolve!: () => void;
    const attempt2Started = new Promise<void>((resolve) => {
      attempt2StartedResolve = resolve;
    });
    runner.enqueue<ClimberOutput>("sherpa-climber", () => {
      attempt2StartedResolve();
      return {
        delayMs: 10_000,
        structured: makeClimberOutput("slow attempt canceled by stop"),
      };
    });

    const milestones: MilestoneEvent[] = [];
    const wakeups: WakeupEvent[] = [];

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "kill-switch-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        budget: { maxAttempts: 10, maxBudgetUsd: 5.0 },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "stop-seed",
        onMilestone: (ev) => milestones.push(ev),
        onWakeup: (ev) => wakeups.push(ev),
      },
    );

    try {
      await attempt2Started;
      const t0 = Date.now();
      const stopped = await controller.stop();
      const stopElapsedMs = Date.now() - t0;

      assert.ok(
        stopElapsedMs < 3_000,
        `stop() must cancel active runner promptly (took ${stopElapsedMs}ms)`,
      );
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.phase, "stopped");
      assert.equal(stopped.incumbentMetric, 85);

      // Temporary worktree slots must be cleaned up
      assert.equal(fs.existsSync(controller.slotPool.slotA), false);
      assert.equal(fs.existsSync(controller.slotPool.slotB), false);

      // Base ref and best checkpoint ref MUST still be preserved in Git!
      const baseRefRes = await gitExec(ctx.repoRoot, [
        "rev-parse",
        "--verify",
        sherpaBaseRef("kill-switch-run"),
      ]);
      assert.equal(baseRefRes.stdout.trim(), stopped.baseSha);

      const cp1RefRes = await gitExec(ctx.repoRoot, [
        "rev-parse",
        "--verify",
        sherpaCheckpointRef("kill-switch-run", 1),
      ]);
      assert.equal(cp1RefRes.stdout.trim(), stopped.incumbentSha);

      // Attempt #2 marked aborted
      const attempt2 = controller.store.getAttempt(2);
      assert.equal(attempt2?.status, "aborted");

      // Deterministic 0-LLM kill switch emits stopped milestone and ZERO wakeups
      assert.ok(milestones.some((m) => m.kind === "stopped"));
      assert.equal(wakeups.length, 0);
    } finally {
      controller.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Additional Safety Invariants: Simplify Regression + Clean-Build Hygiene,
//    Final Verifier Rejection Never Lands Unverified Code, External Held-Out Guard
// ---------------------------------------------------------------------------

test("Simplify & Prove metric regression wipes compiled cache and falls back cleanly to pre-simplification winner", async () => {
  await withTempFixtureRepo(async (ctx) => {
    // Configure smokeCommand to fail if stale compiled cache (`node_modules/.cache/stale.bin` or `.tsbuildinfo`) survives clean build!
    const cleanBuildContract: EvalContract = {
      ...ctx.contract,
      smokeCommand:
        'node -e "const fs=require(\'node:fs\'); if (fs.existsSync(\'node_modules/.cache/stale.bin\') || fs.existsSync(\'.tsbuildinfo\')) { console.error(\'STALE CACHE PRESENT\'); process.exit(1); }" && node --check src/planner.mjs',
    };

    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 15 });

    // Attempt #1: wins 100 -> 85 ms (+17.6%, <= 20% anomalous jump threshold)
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("tight inner loop"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 85,
          heldoutMs: 85,
          comment: "pre-simplify 85ms winner",
        }),
      },
    });

    // Simplify climber regresses metric (85 -> 95 ms) AND leaves compiled caches in slot-b
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("simplify inner loop"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 95,
          heldoutMs: 95,
          comment: "regressed simplification",
        }),
      },
      mutateCwd: async (cwd) => {
        // Plant stale cache inside `node_modules/.cache` which clean-build reset MUST wipe!
        await fsp.mkdir(path.join(cwd, "node_modules", ".cache"), { recursive: true });
        await fsp.writeFile(
          path.join(cwd, "node_modules", ".cache", "stale.bin"),
          "stale",
          "utf8",
        );
      },
    });

    // Final verifier approves pre-simplification winner
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "approve",
        reason: "Pre-simplification winner passed clean build and held-out",
      },
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "simplify-regression-run",
        goal: "Speed up query planner",
        contract: cleanBuildContract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 1, maxBudgetUsd: 5.0 },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "simplify-reg-seed",
      },
    );

    try {
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(settled.incumbentMetric, 85);
      assert.equal(settled.finalization?.simplifiedAccepted, false);
      assert.equal(settled.finalization?.fallbackUsed, true);
      assert.equal(settled.finalization?.cleanBuildVerified, true);
      assert.equal(settled.finalization?.heldoutPassed, true);
    } finally {
      controller.close();
    }
  });
});

test("final sherpa-verifier reject_cheat reverts incumbent to baseSha so unverified code is never landed", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 15 });

    // Attempt #1: subtle cheat with <= 20% gain (100 -> 86 ms, +16.3%) so mid-loop verifier does NOT run yet
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      structured: makeClimberOutput("skip null guard on hot path"),
      writeFiles: {
        "src/planner.mjs": makePlannerSource({
          trainMs: 86,
          heldoutMs: 86,
          comment: "subtle dropped validation",
        }),
      },
    });

    // Final landing verifier catches the subtle validation drop!
    runner.enqueue<VerifierOutput>("sherpa-verifier", {
      structured: {
        verdict: "reject_cheat",
        reason: "Drops required input validation on boundary cases",
      },
    });

    const controller = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "final-verifier-reject-run",
        goal: "Speed up query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        heldoutConfig: ctx.heldoutConfig,
        budget: { maxAttempts: 1, maxBudgetUsd: 5.0 },
      },
      {
        runner,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        enableSimplifyAndProve: false,
        scheduleSeed: "final-reject-seed",
      },
    );

    try {
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(settled.incumbentSha, settled.baseSha);
      assert.equal(settled.finalization?.cleanBuildVerified, false);

      // Rejected final-verification checkpoint must be purged from SQLite, snapshot, and git refs
      assert.equal(settled.latestWinner, undefined);
      assert.equal(settled.topCheckpoints.length, 0);
      assert.deepEqual(settled.sparklineMetrics, [100]);
      assert.equal(controller.store.listCheckpoints().length, 1);
      assert.equal(controller.store.getIncumbentCheckpoint()?.commitSha, settled.baseSha);
      assert.equal(
        (await listCheckpointRefs(ctx.repoRoot, "final-verifier-reject-run")).length,
        0,
      );

      // apply() must refuse to land since incumbent was safely reverted to baseSha
      const landRes = await controller.apply();
      assert.equal(landRes.ok, false);
      assert.match(landRes.error ?? "", /No winning improvement/i);

      const report = generateMorningReport(settled, controller.store);
      assert.equal(report.hasWinner, false);
      assert.equal(report.runnerUps.length, 0);
      assert.equal(report.runnerUpFootnote, undefined);
      assert.ok(report.cheatRejections.length >= 1);
    } finally {
      controller.close();
    }
  });
});

test("openActive recovering an already-escalated deep run does not emit duplicate escalate_deep milestone", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const runner1 = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 10 });
    let idx = 0;
    runner1.onRole<ClimberOutput>("sherpa-climber", () => {
      idx += 1;
      return {
        structured: makeClimberOutput(`stall ${idx}`),
        writeFiles: {
          "src/planner.mjs": makePlannerSource({
            trainMs: 106 + idx,
            comment: `deep reload stall ${idx}`,
          }),
        },
      };
    });

    const controller1 = await SherpaController.createAndStart(
      {
        repoRoot: ctx.repoRoot,
        runId: "deep-reload-no-dup-milestone",
        goal: "Optimize query planner",
        contract: ctx.contract,
        calibration: ctx.calibration,
        budget: {
          maxBudgetUsd: 5.0,
          maxAttempts: 10,
          fastStallLimit: 2,
          deepStallLimit: 2,
        },
      },
      {
        runner: runner1,
        evalGateOptions: ctx.evalGateOptions,
        heldoutBaseDir: ctx.heldoutBaseDir,
        scheduleSeed: "deep-reload-seed",
        onMilestone: (ev) => {
          if (ev.kind === "escalate_deep") {
            void controller1.pause("Pause right after escalating to deep");
          }
        },
      },
    );

    const pausedSnap = await controller1.waitUntilSettled();
    assert.equal(pausedSnap.status, "paused");
    assert.equal(pausedSnap.searchPolicy.mode, "deep");
    controller1.store.updateRunStatus("running");
    controller1.close();

    const resumedMilestones: MilestoneEvent[] = [];
    const runner2 = new FakeSherpaRunner({ defaultCostUsd: 0.05, defaultDurationMs: 10 });
    runner2.onRole<ClimberOutput>("sherpa-climber", () => {
      idx += 1;
      return {
        structured: makeClimberOutput(`resumed deep stall ${idx}`),
        writeFiles: {
          "src/planner.mjs": makePlannerSource({
            trainMs: 112 + idx,
            comment: `deep reload resumed ${idx}`,
          }),
        },
      };
    });

    const controller2 = await SherpaController.openActive(ctx.repoRoot, {
      runner: runner2,
      evalGateOptions: ctx.evalGateOptions,
      heldoutBaseDir: ctx.heldoutBaseDir,
      scheduleSeed: "deep-reload-seed-2",
      onMilestone: (ev) => resumedMilestones.push(ev),
    });
    assert.ok(controller2);

    try {
      const settled = await controller2.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(
        resumedMilestones.filter((m) => m.kind === "escalate_deep").length,
        0,
        "Resuming an already-deep run must not emit duplicate escalate_deep milestone",
      );
    } finally {
      controller2.close();
    }
  });
});

test("refuses external held-out baseDir inside repoRoot before writing any file", async () => {
  await withTempFixtureRepo(async (ctx) => {
    const leakyDir = path.join(ctx.repoRoot, ".pi", "leaked-heldout");
    await assert.rejects(
      () =>
        SherpaController.createAndStart(
          {
            repoRoot: ctx.repoRoot,
            runId: "leaky-heldout-run",
            goal: "Should refuse leaky heldout path",
            contract: ctx.contract,
            calibration: ctx.calibration,
            heldoutConfig: ctx.heldoutConfig,
          },
          {
            runner: new FakeSherpaRunner(),
            evalGateOptions: ctx.evalGateOptions,
            heldoutBaseDir: leakyDir,
          },
        ),
      /outside repository root/i,
    );
    assert.equal(fs.existsSync(leakyDir), false);
  });
});

