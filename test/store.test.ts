import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import { loadHeldoutConfig } from "../src/eval-gate.ts";
import {
  assertValidRunId,
  DEFAULT_BUSY_TIMEOUT_MS,
  deleteExternalHeldoutConfig,
  findActiveRunId,
  getDefaultHeldoutSessionsDir,
  getExternalHeldoutConfigPath,
  getRunDbPath,
  getSherpaDir,
  isPathOutsideRepo,
  isRunStatusTerminal,
  listRuns,
  openRunStore,
  readExternalHeldoutConfig,
  SherpaStore,
  writeExternalHeldoutConfig,
  type CreateRunInput,
  type HeldoutConfig,
  type TrialInput,
} from "../src/store.ts";
import {
  DEFAULT_RUN_BUDGET,
  type AtomicHypothesis,
  type CalibrationResult,
  type EvalContract,
  type MetricDirection,
  type PairedComparisonResult,
} from "../src/types.ts";

// ---------------------------------------------------------------------------
// Test Fixtures
// ---------------------------------------------------------------------------

function makeTempDir(prefix = "pi-sherpa-store-test-"): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeContract(direction: MetricDirection = "lower"): EvalContract {
  return {
    evalCommand: "node .pi/sherpa/bench.mjs --seed=train",
    smokeCommand: "npm run typecheck",
    fullTestCommand: "npm test",
    metric: {
      name: "latency_ms",
      unit: "ms",
      direction,
      kind: "hardware_sensitive",
      extract: "metric_line",
    },
    oracle: {
      mode: "exact-hash",
    },
    editablePaths: ["src/planner/**"],
    lockedPaths: ["test/**", "package.json"],
    lockedFileHashes: {
      "package.json": "abc123def456",
    },
    cacheAllowlist: ["node_modules"],
    guardrails: {
      maxRssBytes: 512 * 1024 * 1024,
      allowNewDependencies: false,
    },
    ephemeralHarnessPath: ".pi/sherpa/bench.mjs",
  };
}

function makeCalibration(): CalibrationResult {
  return {
    samples: [141.5, 142.3, 143.1, 142.0, 142.8],
    median: 142.3,
    mad: 0.5,
    cv: 0.0052,
    trialDurationMs: 1200,
    goldenDigest: "sha256-golden-digest",
    phaseDiagnostics: {
      parse: 38.4,
      plan: 64.2,
      execute: 39.7,
    },
  };
}

function makeRunInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    goal: "Speed up JSON query planner",
    baseBranch: "main",
    baseSha: "1111111111111111111111111111111111111111",
    baselineMetric: 142.3,
    contract: makeContract(),
    calibration: makeCalibration(),
    ...overrides,
  };
}

function makeHypothesis(
  targetHotspot = "join bucket allocation",
  singleMechanism = "pre-size hash buckets",
): AtomicHypothesis {
  return {
    targetHotspot,
    singleMechanism,
    expectedDelta: "-12% latency",
    rationale: "avoids repeated rehashing on 50k rows",
  };
}

function makeComparison(
  relativeDelta: number,
  accepted: boolean,
): PairedComparisonResult {
  return {
    pairCount: 6,
    logRatios: [0.12, 0.13, 0.11, 0.12, 0.14, 0.12],
    medianA: 142.3,
    medianB: 142.3 / (1 + relativeDelta),
    relativeDelta,
    ci95Low: accepted ? 0.09 : -0.02,
    ci95High: accepted ? 0.15 : 0.03,
    signFlipPValue: accepted ? 0.03125 : 0.5,
    noiseFloor: 0.015,
    withinSessionCv: 0.009,
    accepted,
    reason: accepted ? "statistically significant improvement" : "within noise floor",
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SherpaStore schema, PRAGMAs, and validation", () => {
  it("creates exact RFC-001 §7 5-table schema, indexes, and SQLite PRAGMAs", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-schema-1");
      assert.equal(
        store.dbPath,
        path.join(tmp, ".pi", "sherpa", "run-schema-1", "state.sqlite"),
      );
      store.close();

      const rawDb = new DatabaseSync(store.dbPath);
      try {
        const journalMode = (
          rawDb.prepare("PRAGMA journal_mode;").get() as { journal_mode: string }
        ).journal_mode;
        assert.equal(journalMode.toLowerCase(), "wal");

        const tables = (
          rawDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        assert.deepEqual(tables, [
          "attempts",
          "checkpoints",
          "runs",
          "steering_notes",
          "trials",
        ]);

        const getCols = (table: string): string[] =>
          (
            rawDb.prepare(`PRAGMA table_info(${table});`).all() as Array<{
              name: string;
            }>
          ).map((c) => c.name);

        assert.deepEqual(getCols("runs"), [
          "id",
          "goal",
          "base_branch",
          "base_sha",
          "incumbent_sha",
          "incumbent_metric",
          "baseline_metric",
          "status",
          "contract_json",
          "calibration_json",
          "budget_json",
          "spent_usd",
          "elapsed_ms",
          "consecutive_stalls",
          "pre_apply_head_sha",
          "landed_sha",
          "undone_at",
          "created_at",
          "updated_at",
        ]);

        assert.deepEqual(getCols("checkpoints"), [
          "id",
          "run_id",
          "attempt_id",
          "commit_sha",
          "git_ref",
          "metric_value",
          "relative_gain",
          "diagnostics_json",
          "diff_summary",
          "is_incumbent",
          "created_at",
        ]);

        assert.deepEqual(getCols("attempts"), [
          "id",
          "run_id",
          "parent_sha",
          "candidate_sha",
          "tier",
          "hypothesis_json",
          "diff_hunk_hash",
          "status",
          "failure_type",
          "comparison_json",
          "verifier_json",
          "cost_usd",
          "duration_ms",
          "summary",
          "created_at",
        ]);

        assert.deepEqual(getCols("trials"), [
          "id",
          "attempt_id",
          "stage",
          "pair_index",
          "exec_order",
          "metric_a",
          "metric_b",
          "rss_b_bytes",
          "oracle_ok",
          "duration_ms",
          "created_at",
        ]);

        assert.deepEqual(getCols("steering_notes"), [
          "id",
          "run_id",
          "message",
          "consumed_by_attempt",
          "created_at",
        ]);

        const indexes = (
          rawDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        assert.ok(indexes.includes("idx_checkpoints_run_id"));
        assert.ok(indexes.includes("idx_attempts_run_id"));
        assert.ok(indexes.includes("idx_trials_attempt_id"));
        assert.ok(indexes.includes("idx_steering_notes_run_id"));
      } finally {
        rawDb.close();
      }

      // Verify busy_timeout & foreign_keys are active on live SherpaStore connections.
      const reopened = openRunStore(tmp, "run-schema-1");
      try {
        const db = (reopened as unknown as { db: DatabaseSync }).db;
        const fk = (
          db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number }
        ).foreign_keys;
        const timeout = (
          db.prepare("PRAGMA busy_timeout;").get() as { timeout: number }
        ).timeout;
        assert.equal(fk, 1);
        assert.equal(timeout, DEFAULT_BUSY_TIMEOUT_MS);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates run IDs and rejects traversal or reserved names", () => {
    assert.equal(assertValidRunId("run-2026_01.a"), "run-2026_01.a");
    for (const bad of [
      "",
      " ",
      "../escape",
      "a/b",
      "run..1",
      "run.lock",
      "slots",
      "-leading-dash",
      "run with spaces",
    ]) {
      assert.throws(() => assertValidRunId(bad), /Invalid runId/);
    }
    assert.equal(isRunStatusTerminal("completed"), true);
    assert.equal(isRunStatusTerminal("stopped"), true);
    assert.equal(isRunStatusTerminal("failed"), true);
    assert.equal(isRunStatusTerminal("running"), false);
    assert.equal(isRunStatusTerminal("paused"), false);
    assert.equal(isRunStatusTerminal("verifying_final"), false);
  });
});

describe("Run lifecycle, WAL persistence across close/reopen, and discovery", () => {
  it("persists run state, budget updates, progress increments across close/reopen", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-persist-1");
      assert.equal(store.getRun(), undefined);

      const created = store.createRun(
        makeRunInput({
          budget: { maxBudgetUsd: 7.5, maxAttempts: 25 },
          createdAt: "2026-12-25T10:00:00.000Z",
        }),
      );
      assert.equal(created.id, "run-persist-1");
      assert.equal(created.status, "running");
      assert.equal(created.incumbentSha, created.baseSha);
      assert.equal(created.incumbentMetric, 142.3);
      assert.equal(created.budget.maxBudgetUsd, 7.5);
      assert.equal(created.budget.maxAttempts, 25);
      assert.equal(
        created.budget.fastStallLimit,
        DEFAULT_RUN_BUDGET.fastStallLimit,
      );

      // Duplicate createRun must fail.
      assert.throws(() => store.createRun(makeRunInput()), /already exists/);
      // Invalid numeric inputs are rejected cleanly.
      assert.throws(
        () => store.recordProgress({ deltaUsd: -0.5 }),
        /must be >= 0/,
      );
      assert.throws(
        () => store.recordProgress({ deltaElapsedMs: Number.NaN }),
        /finite number/,
      );
      assert.throws(
        () => store.recordProgress({ consecutiveStalls: -1 }),
        /non-negative integer/,
      );
      assert.throws(
        () => store.updateBudget({ maxAttempts: 0 }),
        /positive integer/,
      );

      store.updateRunStatus("paused");
      store.updateBudget({ maxBudgetUsd: 12.0, deepStallLimit: 3 });
      store.recordProgress({
        deltaUsd: 0.45,
        deltaElapsedMs: 12_345,
        consecutiveStalls: 2,
      });
      store.recordProgress({
        deltaUsd: 0.55,
        deltaElapsedMs: 7_655,
        consecutiveStalls: 0,
        incumbentSha: "2222222222222222222222222222222222222222",
        incumbentMetric: 118.4,
      });

      store.close();
      assert.equal(store.isClosed(), true);
      // Idempotent close.
      store.close();
      assert.throws(() => store.getRun(), /already closed/);

      // Reopen via openRunStore and verify WAL persistence.
      const reopened = SherpaStore.openRunStore(tmp, "run-persist-1");
      try {
        const loaded = reopened.getRun();
        assert.ok(loaded);
        assert.equal(loaded.status, "paused");
        assert.equal(loaded.budget.maxBudgetUsd, 12.0);
        assert.equal(loaded.budget.deepStallLimit, 3);
        assert.ok(Math.abs(loaded.spentUsd - 1.0) < 1e-9);
        assert.equal(loaded.elapsedMs, 20_000);
        assert.equal(loaded.consecutiveStalls, 0);
        assert.equal(
          loaded.incumbentSha,
          "2222222222222222222222222222222222222222",
        );
        assert.equal(loaded.incumbentMetric, 118.4);
        assert.deepEqual(loaded.contract, makeContract());
        assert.deepEqual(loaded.calibration, makeCalibration());

        const usage = reopened.getBudgetUsage();
        assert.deepEqual(usage, {
          elapsedMs: 20_000,
          spentUsd: 1.0,
          attemptsUsed: 0,
          consecutiveStalls: 0,
        });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("discovers runs with listRuns & findActiveRunId while ignoring slots/corrupt dirs and live WAL writers", () => {
    const tmp = makeTempDir();
    try {
      assert.deepEqual(listRuns(tmp), []);
      assert.equal(findActiveRunId(tmp), undefined);
      assert.throws(() => openRunStore(tmp, "missing-run"), /not found/);

      // Create .pi/sherpa/slots/ and a bogus dir and file to ensure discovery skips them.
      mkdirSync(path.join(getSherpaDir(tmp), "slots", "a"), { recursive: true });
      mkdirSync(path.join(getSherpaDir(tmp), "corrupt-run"), { recursive: true });
      writeFileSync(
        path.join(getSherpaDir(tmp), "corrupt-run", "state.sqlite"),
        "not-a-sqlite-db",
      );
      writeFileSync(path.join(getSherpaDir(tmp), "bench.mjs"), "// harness");

      const s1 = new SherpaStore(tmp, "run-01");
      s1.createRun(
        makeRunInput({
          status: "completed",
          createdAt: "2026-12-25T08:00:00.000Z",
        }),
      );
      s1.close();

      const s2 = new SherpaStore(tmp, "run-02");
      s2.createRun(
        makeRunInput({
          status: "paused",
          createdAt: "2026-12-25T09:00:00.000Z",
        }),
      );
      s2.close();

      // Keep s3 open in WAL mode while running listRuns & findActiveRunId!
      const s3 = new SherpaStore(tmp, "run-03");
      try {
        s3.createRun(
          makeRunInput({
            status: "running",
            createdAt: "2026-12-25T10:00:00.000Z",
          }),
        );
        s3.recordProgress({ deltaUsd: 0.25, deltaElapsedMs: 500 });

        const runs = SherpaStore.listRuns(tmp);
        assert.deepEqual(
          runs.map((r) => r.id),
          ["run-03", "run-02", "run-01"],
        );
        assert.equal(runs[0].spentUsd, 0.25);

        // Active run prefers "running" over "paused" and ignores "completed".
        assert.equal(SherpaStore.findActiveRunId(tmp), "run-03");

        // Mark run-03 stopped -> run-02 (paused) becomes the active run.
        s3.updateRunStatus("stopped");
        assert.equal(findActiveRunId(tmp), "run-02");
      } finally {
        s3.close();
      }

      // Mark run-02 failed -> no active runs left.
      const s2Reopened = openRunStore(tmp, "run-02");
      s2Reopened.updateRunStatus("failed");
      s2Reopened.close();
      assert.equal(findActiveRunId(tmp), undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Crash and /reload recovery (recoverInterruptedRun)", () => {
  it("aborts in-flight running/evaluating attempts preserving cost & duration, releases steering notes, and returns incumbent SHA", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-recover-1");
      const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const winSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

      store.createRun(makeRunInput({ baseSha, baselineMetric: 200 }));
      store.recordCheckpoint({
        attemptId: 0,
        commitSha: baseSha,
        gitRef: "refs/sherpa/run-recover-1/base",
        metricValue: 200,
        relativeGain: 0,
      });

      // Attempt 1: kept winner (with its own consumed steering note that must stay consumed).
      const keptNote = store.enqueueSteeringNote("hoist loop invariants first");
      const a1 = store.createAttempt({
        parentCheckpointSha: baseSha,
        tier: "fast",
        hypothesis: makeHypothesis("loop", "hoist invariant"),
      });
      store.markSteeringNotesConsumed([keptNote.id], a1.id);
      store.completeAttempt(a1.id, {
        status: "kept",
        candidateSha: winSha,
        diffHunkHash: "hash-win-1",
        comparison: makeComparison(0.2, true),
        costUsd: 0.15,
        durationMs: 4500,
        summary: "hoisted invariant -> -20%",
      });
      store.recordCheckpoint({
        attemptId: a1.id,
        commitSha: winSha,
        gitRef: `refs/sherpa/run-recover-1/cp-${a1.id}`,
        metricValue: 166.7,
        relativeGain: 0.2,
      });
      store.recordProgress({
        deltaUsd: 0.15,
        deltaElapsedMs: 4500,
        consecutiveStalls: 0,
      });

      // Steering note consumed by attempt 2 (which will crash mid-evaluating).
      const note1 = store.enqueueSteeringNote("focus on allocation hotspots");
      const note2 = store.enqueueSteeringNote("avoid changing public API");

      // Attempt 2: reached `evaluating` with committed cost/duration + diffHunkHash.
      const a2 = store.createAttempt({
        parentCheckpointSha: winSha,
        tier: "fast",
        status: "running",
      });
      store.markSteeringNotesConsumed([note1.id], a2.id);
      store.updateAttempt(a2.id, {
        status: "evaluating",
        candidateSha: "cccccccccccccccccccccccccccccccccccccccc",
        diffHunkHash: "hash-interrupted-2",
        costUsd: 0.19,
        durationMs: 6200,
        summary: "evaluating scratch buffer reuse",
      });
      store.recordProgress({ deltaUsd: 0.19, deltaElapsedMs: 6200 });

      // Attempt 3: still `running` with partial committed cost.
      const a3 = store.createAttempt({
        parentCheckpointSha: winSha,
        tier: "deep",
        status: "running",
        costUsd: 0.07,
        durationMs: 1800,
        summary: "",
      });

      // Simulate abrupt close / `/reload`.
      store.close();

      const recoveredStore = openRunStore(tmp, "run-recover-1");
      try {
        const rec = recoveredStore.recoverInterruptedRun();
        assert.equal(rec.hadInterruptedWork, true);
        assert.equal(rec.incumbentSha, winSha);
        assert.equal(rec.incumbentMetric, 166.7);
        assert.equal(rec.incumbentCheckpoint?.commitSha, winSha);
        assert.deepEqual(
          rec.abortedAttempts.map((a) => a.id),
          [a2.id, a3.id],
        );

        // Verify cost_usd & duration_ms were strictly preserved on aborted attempts.
        const recA2 = recoveredStore.getAttempt(a2.id);
        const recA3 = recoveredStore.getAttempt(a3.id);
        assert.equal(recA2?.status, "aborted");
        assert.equal(recA2?.costUsd, 0.19);
        assert.equal(recA2?.durationMs, 6200);
        assert.match(recA2?.summary ?? "", /aborted on recovery/);

        assert.equal(recA3?.status, "aborted");
        assert.equal(recA3?.costUsd, 0.07);
        assert.equal(recA3?.durationMs, 1800);
        assert.match(recA3?.summary ?? "", /Aborted during crash/);

        // Attempt 1 remains untouched.
        assert.equal(recoveredStore.getAttempt(a1.id)?.status, "kept");

        // Run spent_usd & elapsed_ms preserved, and aborted attempts don't consume attemptsUsed.
        assert.ok(Math.abs(rec.run.spentUsd - 0.34) < 1e-9);
        assert.equal(rec.run.elapsedMs, 10_700);
        assert.equal(recoveredStore.getBudgetUsage().attemptsUsed, 1);

        // Steering note consumed by aborted attempt 2 was released back to pending,
        // while the note consumed by completed attempt 1 remains consumed!
        assert.deepEqual(rec.releasedSteeringNoteIds, [note1.id]);
        assert.deepEqual(
          recoveredStore.listPendingSteeringNotes().map((n) => n.id),
          [note1.id, note2.id],
        );
        const allNotes = recoveredStore.listSteeringNotes();
        assert.equal(
          allNotes.find((n) => n.id === keptNote.id)?.consumedByAttempt,
          a1.id,
        );

        // Aborted attempt's diff hunk hash is NOT added to seen hashes (may be retried).
        const seen = recoveredStore.getSeenDiffHunkHashes();
        assert.equal(seen.has("hash-win-1"), true);
        assert.equal(seen.has("hash-interrupted-2"), false);

        // Recovery is idempotent when called again.
        const rec2 = recoveredStore.recoverInterruptedRun();
        assert.equal(rec2.hadInterruptedWork, false);
        assert.deepEqual(rec2.abortedAttempts, []);
        assert.deepEqual(rec2.releasedSteeringNoteIds, []);
      } finally {
        recoveredStore.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Checkpoints, top-3 ranking, and pruning", () => {
  it("tracks incumbent, ranks top-3 best-first, preserves base ref and incumbent on prune", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-cp-lower");
      try {
        store.createRun(makeRunInput({ baselineMetric: 100 }));

        // Base checkpoint (attemptId = 0) must never be pruned.
        const baseCp = store.recordCheckpoint({
          attemptId: 0,
          commitSha: "sha-base",
          gitRef: "refs/sherpa/run-cp-lower/base",
          metricValue: 100,
          relativeGain: 0,
          diagnostics: { parse: 40, exec: 60 },
        });
        assert.equal(baseCp.isIncumbent, true);

        // Record 5 winning checkpoints.
        const specs = [
          { attemptId: 1, sha: "sha-1", metric: 92, gain: 0.087 },
          { attemptId: 2, sha: "sha-2", metric: 80, gain: 0.25 },
          { attemptId: 3, sha: "sha-3", metric: 85, gain: 0.176 },
          { attemptId: 4, sha: "sha-4", metric: 70, gain: 0.429 },
          { attemptId: 5, sha: "sha-5", metric: 75, gain: 0.333 },
        ];
        for (const sp of specs) {
          store.recordCheckpoint({
            attemptId: sp.attemptId,
            commitSha: sp.sha,
            gitRef: `refs/sherpa/run-cp-lower/cp-${sp.attemptId}`,
            metricValue: sp.metric,
            relativeGain: sp.gain,
            diffSummary: `attempt ${sp.attemptId} diff`,
            diagnostics: { parse: sp.metric * 0.4, exec: sp.metric * 0.6 },
          });
        }

        // Only latest incumbent checkpoint should have isIncumbent=true.
        const allBefore = store.listCheckpoints();
        assert.equal(allBefore.length, 6);
        assert.equal(
          allBefore.filter((c) => c.isIncumbent).length,
          1,
        );
        const incumbent = store.getIncumbentCheckpoint();
        assert.equal(incumbent?.attemptId, 5);
        assert.equal(store.getRun()?.incumbentSha, "sha-5");
        assert.equal(store.getRun()?.incumbentMetric, 75);

        // Read-only getTopCheckpoints(3) returns best 3 candidate checkpoints (4, 5, 2).
        const top3 = store.getTopCheckpoints(3);
        assert.deepEqual(
          top3.map((c) => c.attemptId),
          [4, 5, 2],
        );
        // Verify getTopCheckpoints did not mutate DB.
        assert.equal(store.listCheckpoints().length, 6);

        // Prune to top 3 -> retains 4, 5, 2 (plus base 0 untouched), prunes 3 & 1.
        const pruned = store.pruneCheckpoints(3);
        assert.deepEqual(
          pruned.retained.map((c) => c.attemptId),
          [4, 5, 2],
        );
        assert.deepEqual(
          pruned.pruned.map((c) => c.attemptId),
          [3, 1],
        );
        assert.deepEqual(pruned.prunedRefs, [
          "refs/sherpa/run-cp-lower/cp-3",
          "refs/sherpa/run-cp-lower/cp-1",
        ]);
        // Base checkpoint is still present and its ref was NOT pruned.
        const remaining = store.listCheckpoints();
        assert.deepEqual(
          remaining.map((c) => c.attemptId),
          [0, 2, 4, 5],
        );
        assert.equal(
          pruned.prunedRefs.includes("refs/sherpa/run-cp-lower/base"),
          false,
        );

        // Edge case: Simplify & Prove promotes a slightly lower-gain simplified incumbent.
        // Pruning to top-3 must STILL preserve the current incumbent!
        store.recordCheckpoint({
          attemptId: 6,
          commitSha: "sha-6-simplified",
          gitRef: "refs/sherpa/run-cp-lower/cp-6",
          metricValue: 82,
          relativeGain: 0.22,
          isIncumbent: true,
        });
        const pruned2 = store.pruneCheckpoints(3);
        assert.deepEqual(
          pruned2.retained.map((c) => c.attemptId),
          [4, 5, 6],
        );
        assert.deepEqual(pruned2.prunedRefs, ["refs/sherpa/run-cp-lower/cp-2"]);
        assert.equal(store.getIncumbentCheckpoint()?.attemptId, 6);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ranks checkpoints properly for higher-is-better metrics", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-cp-higher");
      try {
        store.createRun(
          makeRunInput({
            baselineMetric: 1000,
            contract: makeContract("higher"),
          }),
        );
        store.recordCheckpoint({
          attemptId: 1,
          commitSha: "sha-1",
          gitRef: "refs/sherpa/run-cp-higher/cp-1",
          metricValue: 1100,
          relativeGain: 0.1,
        });
        store.recordCheckpoint({
          attemptId: 2,
          commitSha: "sha-2",
          gitRef: "refs/sherpa/run-cp-higher/cp-2",
          metricValue: 1450,
          relativeGain: 0.45,
        });
        store.recordCheckpoint({
          attemptId: 3,
          commitSha: "sha-3",
          gitRef: "refs/sherpa/run-cp-higher/cp-3",
          metricValue: 1250,
          relativeGain: 0.25,
        });

        const top2 = store.getTopCheckpoints(2);
        assert.deepEqual(
          top2.map((c) => c.attemptId),
          [2, 3],
        );
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("removes rejected checkpoints by SHA (never deleting base) and switches incumbent without duplicates", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-cp-reject");
      try {
        store.createRun(makeRunInput({ baseSha: "sha-base", baselineMetric: 100 }));

        const baseCp = store.recordCheckpoint({
          attemptId: 0,
          commitSha: "sha-base",
          gitRef: "refs/sherpa/run-cp-reject/base",
          metricValue: 100,
          relativeGain: 0,
        });
        const win1 = store.recordCheckpoint({
          attemptId: 1,
          commitSha: "sha-win-1",
          gitRef: "refs/sherpa/run-cp-reject/cp-1",
          metricValue: 85,
          relativeGain: 0.176,
        });
        const cheatWin = store.recordCheckpoint({
          attemptId: 2,
          commitSha: "sha-cheat-2",
          gitRef: "refs/sherpa/run-cp-reject/cp-2",
          metricValue: 50,
          relativeGain: 1.0,
        });
        // Also record a non-base checkpoint sharing sha-base to confirm base is preserved while non-base is removed.
        store.recordCheckpoint({
          attemptId: 3,
          commitSha: "sha-base",
          gitRef: "refs/sherpa/run-cp-reject/cp-3",
          metricValue: 100,
          relativeGain: 0,
          isIncumbent: false,
        });

        assert.equal(store.getIncumbentCheckpoint()?.id, cheatWin.id);

        // Remove rejected cheat checkpoint by SHA.
        const removedCheat = store.removeCheckpointsBySha("sha-cheat-2");
        assert.deepEqual(
          removedCheat.removed.map((c) => c.attemptId),
          [2],
        );
        assert.deepEqual(removedCheat.removedRefs, [
          "refs/sherpa/run-cp-reject/cp-2",
        ]);
        assert.equal(
          store.getTopCheckpoints(3).some((c) => c.commitSha === "sha-cheat-2"),
          false,
        );

        // Fallback incumbent to runner-up sha-win-1 with updated clean-build metric (no duplicate row).
        const countBeforeFallback = store.listCheckpoints().length;
        const switchedToWin1 = store.setIncumbentCheckpoint("sha-win-1", 86.2);
        assert.ok(switchedToWin1);
        assert.equal(switchedToWin1.id, win1.id);
        assert.equal(switchedToWin1.isIncumbent, true);
        assert.equal(switchedToWin1.metricValue, 86.2);
        assert.equal(store.listCheckpoints().length, countBeforeFallback);
        assert.equal(store.getIncumbentCheckpoint()?.id, win1.id);
        assert.equal(store.getRun()?.incumbentSha, "sha-win-1");
        assert.equal(store.getRun()?.incumbentMetric, 86.2);

        // Removing sha-base removes non-base cp-3 but NEVER removes base checkpoint (attemptId = 0).
        const removedBaseNonBase = store.removeCheckpointsBySha("sha-base");
        assert.deepEqual(
          removedBaseNonBase.removed.map((c) => c.attemptId),
          [3],
        );
        assert.deepEqual(removedBaseNonBase.removedRefs, [
          "refs/sherpa/run-cp-reject/cp-3",
        ]);
        assert.equal(
          store.listCheckpoints().some((c) => c.id === baseCp.id),
          true,
        );
        // Calling again on sha-base is a safe no-op.
        const removedBaseAgain = store.removeCheckpointsBySha("sha-base");
        assert.deepEqual(removedBaseAgain, { removed: [], removedRefs: [] });

        // Setting incumbent to nonexistent SHA returns undefined and preserves current incumbent.
        assert.equal(store.setIncumbentCheckpoint("sha-missing"), undefined);
        assert.equal(store.getIncumbentCheckpoint()?.id, win1.id);
        assert.equal(store.getRun()?.incumbentSha, "sha-win-1");

        // Remove win1 and revert incumbent all the way back to base checkpoint without duplicate row.
        const removedWin1 = store.removeCheckpointsBySha("sha-win-1");
        assert.deepEqual(removedWin1.removedRefs, [
          "refs/sherpa/run-cp-reject/cp-1",
        ]);
        const revertedToBase = store.setIncumbentCheckpoint("sha-base");
        assert.ok(revertedToBase);
        assert.equal(revertedToBase.id, baseCp.id);
        assert.equal(revertedToBase.isIncumbent, true);
        assert.equal(revertedToBase.metricValue, 100);
        assert.equal(store.listCheckpoints().length, 1);
        assert.equal(store.getTopCheckpoints(3).length, 0);
        assert.equal(store.getRun()?.incumbentSha, "sha-base");
        assert.equal(store.getRun()?.incumbentMetric, 100);

        // Invalid metricValue on setIncumbentCheckpoint throws cleanly.
        assert.throws(
          () => store.setIncumbentCheckpoint("sha-base", Number.NaN),
          /finite number/,
        );
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Attempts, trials, seen diff hunk hashes, and failure-typed ledger", () => {
  it("records and lists trials across all stages and builds accurate LedgerSummary", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-ledger-1");
      try {
        const baseSha = "1111111111111111111111111111111111111111";
        store.createRun(makeRunInput({ baseSha }));

        // 1. Proven win + trials
        const aWin = store.createAttempt({
          parentCheckpointSha: baseSha,
          tier: "fast",
          hypothesis: makeHypothesis("parser", "reuse byte buffer"),
        });
        const trialInputs: TrialInput[] = [
          {
            stage: "screen",
            pairIndex: 0,
            execOrder: "AB",
            metricA: 142.0,
            metricB: 120.5,
            rssBBytes: 64 * 1024 * 1024,
            oracleOk: true,
            durationMs: 1180,
          },
          {
            stage: "ab_confirm",
            pairIndex: 1,
            execOrder: "BA",
            metricA: 141.8,
            metricB: 121.0,
            rssBBytes: 65 * 1024 * 1024,
            oracleOk: true,
            durationMs: 1205,
          },
          {
            stage: "heldout",
            pairIndex: null,
            execOrder: null,
            metricA: 290.0,
            metricB: 245.0,
            rssBBytes: null,
            oracleOk: true,
            durationMs: 2400,
          },
        ];
        const insertedTrials = store.recordTrials(aWin.id, trialInputs);
        assert.equal(insertedTrials.length, 3);
        const listedTrials = store.listTrials(aWin.id);
        assert.equal(listedTrials.length, 3);
        assert.equal(listedTrials[0].stage, "screen");
        assert.equal(listedTrials[0].execOrder, "AB");
        assert.equal(listedTrials[0].rssBBytes, 64 * 1024 * 1024);
        assert.equal(listedTrials[2].stage, "heldout");
        assert.equal(listedTrials[2].pairIndex, null);
        assert.equal(listedTrials[2].execOrder, null);
        assert.equal(listedTrials[2].rssBBytes, null);

        // Recording trials for nonexistent attempt must fail cleanly.
        assert.throws(
          () => store.recordTrials(9999, trialInputs),
          /does not exist/,
        );
        // Empty trials batch is a no-op.
        assert.deepEqual(store.recordTrials(aWin.id, []), []);

        store.completeAttempt(aWin.id, {
          status: "kept",
          candidateSha: "win-sha-1",
          diffHunkHash: "hunk-1",
          comparison: makeComparison(0.18, true),
          costUsd: 0.12,
          durationMs: 5000,
          summary: "reused scratch buffer -> -18%",
        });

        // 2. Valid regression discard
        const aReg = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
          hypothesis: makeHypothesis("join", "switch to sorted merge"),
        });
        store.completeAttempt(aReg.id, {
          status: "discarded",
          candidateSha: "reg-sha-2",
          diffHunkHash: "hunk-2",
          failureType: "valid_regression",
          comparison: makeComparison(-0.08, false),
          costUsd: 0.11,
          durationMs: 4100,
          summary: "sorted merge was 8% slower",
        });

        // 3. Build/test failure
        const aFail = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
          hypothesis: makeHypothesis("cache", "inline small array"),
        });
        store.completeAttempt(aFail.id, {
          status: "failed",
          diffHunkHash: "hunk-3",
          failureType: "build_test_failure",
          costUsd: 0.09,
          durationMs: 2200,
          summary: "TypeError in test/planner.test.ts:42",
        });

        // 4. Noise / inconclusive
        const aNoise = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
          hypothesis: makeHypothesis("loop", "micro-unroll inner loop"),
        });
        store.completeAttempt(aNoise.id, {
          status: "discarded",
          diffHunkHash: "hunk-4",
          failureType: "noise",
          comparison: makeComparison(0.004, false),
          costUsd: 0.1,
          durationMs: 3900,
          summary: "+0.4% within noise floor",
        });

        // 5. Anti-cheat rejection
        const aCheat = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "deep",
          hypothesis: makeHypothesis("planner", "memoize full query results"),
        });
        store.completeAttempt(aCheat.id, {
          status: "rejected_cheat",
          candidateSha: "cheat-sha-5",
          diffHunkHash: "hunk-5",
          verifier: {
            verdict: "reject_cheat",
            reason: "Cross-iteration global Map memoizes benchmark inputs",
            findings: ["Added module-level cache keyed by query string"],
          },
          costUsd: 0.25,
          durationMs: 6500,
          summary: "rejected by verifier for cross-call memoization",
        });

        // 6. Aborted attempt (excluded from seen hashes & ledger failure buckets)
        const aAborted = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
          diffHunkHash: "hunk-aborted",
        });
        store.completeAttempt(aAborted.id, {
          status: "aborted",
          summary: "aborted by /reload",
        });

        // listAttempts(limit) returns latest N in chronological order.
        const latest2 = store.listAttempts(2);
        assert.deepEqual(
          latest2.map((a) => a.id),
          [aCheat.id, aAborted.id],
        );
        assert.deepEqual(store.listAttempts(0), []);

        // Seen diff hunk hashes: completed attempts only, excluding aborted.
        const seen = store.getSeenDiffHunkHashes();
        assert.deepEqual(
          [...seen].sort(),
          ["hunk-1", "hunk-2", "hunk-3", "hunk-4", "hunk-5"],
        );

        // Ledger summary splits all categories cleanly.
        const ledger = store.getLedgerSummary();
        assert.equal(ledger.provenWins.length, 1);
        assert.equal(ledger.provenWins[0].attemptId, aWin.id);
        assert.equal(ledger.provenWins[0].relativeDelta, 0.18);

        assert.equal(ledger.validRegressions.length, 1);
        assert.equal(ledger.validRegressions[0].attemptId, aReg.id);

        assert.equal(ledger.buildTestFailures.length, 1);
        assert.equal(ledger.buildTestFailures[0].attemptId, aFail.id);

        assert.equal(ledger.noiseInconclusive.length, 1);
        assert.equal(ledger.noiseInconclusive[0].attemptId, aNoise.id);

        assert.equal(ledger.cheatRejections.length, 1);
        assert.equal(ledger.cheatRejections[0].attemptId, aCheat.id);
        assert.equal(
          ledger.cheatRejections[0].reason,
          "Cross-iteration global Map memoizes benchmark inputs",
        );
        assert.deepEqual(ledger.cheatRejections[0].findings, [
          "Added module-level cache keyed by query string",
        ]);

        assert.deepEqual(ledger.counts, {
          total: 6,
          kept: 1,
          validRegressions: 1,
          buildTestFailures: 1,
          noiseInconclusive: 1,
          cheatRejections: 1,
          aborted: 1,
        });

        // Fallback bucketing when failureType is omitted on failed/discarded attempts.
        const aFailNoType = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
        });
        store.completeAttempt(aFailNoType.id, {
          status: "failed",
          summary: "build crashed without explicit failureType",
        });
        const aDiscNeg = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
        });
        store.completeAttempt(aDiscNeg.id, {
          status: "discarded",
          comparison: makeComparison(-0.05, false),
          summary: "slower without explicit failureType",
        });
        const aDiscFlat = store.createAttempt({
          parentCheckpointSha: "win-sha-1",
          tier: "fast",
        });
        store.completeAttempt(aDiscFlat.id, {
          status: "discarded",
          comparison: makeComparison(0.002, false),
          summary: "inconclusive without explicit failureType",
        });

        const ledger2 = store.getLedgerSummary();
        assert.equal(ledger2.buildTestFailures.length, 2);
        assert.equal(ledger2.validRegressions.length, 2);
        assert.equal(ledger2.noiseInconclusive.length, 2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Steering notes queue", () => {
  it("enqueues, lists pending FIFO, and consumes idempotently", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-steer-1");
      try {
        store.createRun(makeRunInput());
        assert.throws(() => store.enqueueSteeringNote("   "), /non-empty/);

        const n1 = store.enqueueSteeringNote("  focus on allocations  ");
        const n2 = store.enqueueSteeringNote("do not alter exported signatures");
        const n3 = store.enqueueSteeringNote("prefer typed arrays");

        assert.equal(n1.message, "focus on allocations");
        assert.equal(n1.consumedByAttempt, undefined);

        assert.deepEqual(
          store.listPendingSteeringNotes().map((n) => n.id),
          [n1.id, n2.id, n3.id],
        );

        const changed = store.markSteeringNotesConsumed([n1.id, n2.id], 4);
        assert.equal(changed, 2);

        // Second mark is idempotent (already consumed).
        assert.equal(store.markSteeringNotesConsumed([n1.id, n2.id], 5), 0);
        assert.equal(store.markSteeringNotesConsumed([], 5), 0);

        const pending = store.listPendingSteeringNotes();
        assert.deepEqual(
          pending.map((n) => n.id),
          [n3.id],
        );

        const all = store.listSteeringNotes();
        assert.equal(all.length, 3);
        assert.equal(all[0].consumedByAttempt, 4);
        assert.equal(all[1].consumedByAttempt, 4);
        assert.equal(all[2].consumedByAttempt, undefined);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Landing and undo persistence", () => {
  it("records landing, enforces undo invariants, persists across reopen, and allows re-landing", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-land-1");
      store.createRun(makeRunInput());

      // Cannot undo before landing.
      assert.throws(() => store.recordUndo(), /no landing has been recorded/);

      const landed = store.recordLanding({
        preApplyHeadSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        landedSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      });
      assert.equal(
        landed.preApplyHeadSha,
        "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      );
      assert.equal(
        landed.landedSha,
        "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      );
      assert.equal(landed.undoneAt, undefined);

      const undoneTs = "2026-12-25T12:34:56.000Z";
      const undone = store.recordUndo(undoneTs);
      assert.equal(undone.undoneAt, undoneTs);

      // Cannot undo twice.
      assert.throws(() => store.recordUndo(), /already undone/);
      store.close();

      // Reopen and verify persistence.
      const reopened = openRunStore(tmp, "run-land-1");
      try {
        const persisted = reopened.getRun();
        assert.equal(
          persisted?.preApplyHeadSha,
          "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        );
        assert.equal(
          persisted?.landedSha,
          "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        );
        assert.equal(persisted?.undoneAt, undoneTs);

        // Explicit re-landing clears undoneAt.
        const relanded = reopened.recordLanding({
          preApplyHeadSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
          landedSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
        });
        assert.equal(relanded.undoneAt, undefined);
        assert.equal(
          relanded.landedSha,
          "cccc3333cccc3333cccc3333cccc3333cccc3333",
        );
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("External held-out session config helpers", () => {
  it("writes outside repo with 0o700 dir and 0o600 file permissions and round-trips cleanly", () => {
    const tmp = makeTempDir();
    try {
      const repoDir = path.join(tmp, "repo");
      const sessionsBase = path.join(tmp, "external-sessions");
      mkdirSync(repoDir, { recursive: true });

      // Pre-create session dir with overly permissive 0o755 to ensure write tightens it to 0o700.
      const preSessionDir = path.join(sessionsBase, "run-heldout-1");
      mkdirSync(preSessionDir, { recursive: true });
      chmodSync(preSessionDir, 0o755);

      const config: HeldoutConfig = {
        seed: "heldout-9917",
        scale: 75_000,
        extraArgs: ["--verify-strict"],
        env: { SHERPA_HELDOUT: "1" },
        goldenDigest: "deadbeefcafe",
        pairCount: 6,
      };

      const writtenPath = writeExternalHeldoutConfig(
        "run-heldout-1",
        config,
        sessionsBase,
      );
      assert.equal(
        writtenPath,
        getExternalHeldoutConfigPath("run-heldout-1", sessionsBase),
      );
      assert.equal(isPathOutsideRepo(repoDir, writtenPath), true);
      assert.equal(isPathOutsideRepo(repoDir, repoDir), false);
      assert.equal(isPathOutsideRepo(repoDir, path.join(repoDir, "src")), false);
      // In-repo filenames/dirs starting with `..` (e.g. `..foo` or `..heldout.json`) are NOT outside the repo!
      assert.equal(
        isPathOutsideRepo(repoDir, path.join(repoDir, "..foo")),
        false,
      );
      assert.equal(
        isPathOutsideRepo(repoDir, path.join(repoDir, "..heldout.json")),
        false,
      );
      assert.equal(
        isPathOutsideRepo(repoDir, path.join(repoDir, "..foo", "nested.json")),
        false,
      );
      assert.equal(isPathOutsideRepo(repoDir, path.dirname(repoDir)), true);

      // Symlinked repoRoot and external symlink pointing back into repo must canonicalize properly.
      const repoLink = path.join(tmp, "repo-symlink");
      symlinkSync(repoDir, repoLink);
      assert.equal(
        isPathOutsideRepo(repoLink, path.join(repoDir, "src", "file.ts")),
        false,
      );
      assert.equal(
        isPathOutsideRepo(repoDir, path.join(repoLink, "heldout.json")),
        false,
      );
      assert.equal(
        isPathOutsideRepo(repoLink, path.join(repoDir, "..foo")),
        false,
      );
      assert.equal(isPathOutsideRepo(repoLink, writtenPath), true);

      // Verify default path targets ~/.pi/agent/sherpa/sessions/<runId>/heldout.json.
      assert.equal(
        getDefaultHeldoutSessionsDir(),
        path.join(os.homedir(), ".pi", "agent", "sherpa", "sessions"),
      );
      assert.equal(
        getExternalHeldoutConfigPath("run-xyz"),
        path.join(
          os.homedir(),
          ".pi",
          "agent",
          "sherpa",
          "sessions",
          "run-xyz",
          "heldout.json",
        ),
      );

      // Verify POSIX permissions: 0o700 on session dir and 0o600 on heldout.json.
      const dirMode = statSync(path.dirname(writtenPath)).mode & 0o777;
      const fileMode = statSync(writtenPath).mode & 0o777;
      assert.equal(
        dirMode,
        0o700,
        `expected 0o700 session dir, got 0o${dirMode.toString(8)}`,
      );
      assert.equal(
        fileMode,
        0o600,
        `expected 0o600 heldout.json, got 0o${fileMode.toString(8)}`,
      );

      // Round-trip via both readExternalHeldoutConfig and eval-gate's loadHeldoutConfig.
      const loaded = readExternalHeldoutConfig(writtenPath);
      assert.deepEqual(loaded, config);
      assert.deepEqual(loadHeldoutConfig(writtenPath), config);

      // Validation errors.
      assert.throws(
        () => writeExternalHeldoutConfig("../bad", config, sessionsBase),
        /Invalid runId/,
      );
      assert.throws(
        () =>
          writeExternalHeldoutConfig(
            "run-heldout-1",
            { pairCount: 0 } as HeldoutConfig,
            sessionsBase,
          ),
        /pairCount/,
      );
      const badJsonPath = path.join(tmp, "bad.json");
      writeFileSync(badJsonPath, "[]");
      assert.throws(
        () => readExternalHeldoutConfig(badJsonPath),
        /must be a JSON object/,
      );

      // Overwriting an existing loose-permission heldout.json atomically tightens it to 0o600.
      chmodSync(writtenPath, 0o644);
      const updatedConfig: HeldoutConfig = { ...config, seed: "heldout-9918" };
      writeExternalHeldoutConfig("run-heldout-1", updatedConfig, sessionsBase);
      assert.equal(statSync(writtenPath).mode & 0o777, 0o600);
      assert.deepEqual(readExternalHeldoutConfig(writtenPath), updatedConfig);

      // Cleanup helper.
      assert.equal(deleteExternalHeldoutConfig("run-heldout-1", sessionsBase), true);
      assert.equal(existsSync(writtenPath), false);
      assert.equal(deleteExternalHeldoutConfig("run-heldout-1", sessionsBase), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Transaction atomicity, savepoints, and concurrent BEGIN IMMEDIATE safety", () => {
  it("rolls back failed transactions and isolates nested savepoints", () => {
    const tmp = makeTempDir();
    try {
      const store = new SherpaStore(tmp, "run-tx-1");
      try {
        store.createRun(makeRunInput());

        // Failed top-level transaction rolls back completely.
        assert.throws(() => {
          store.withTransaction(() => {
            store.enqueueSteeringNote("should roll back");
            store.recordProgress({ deltaUsd: 1.5, deltaElapsedMs: 1000 });
            throw new Error("boom");
          });
        }, /boom/);

        assert.equal(store.listPendingSteeringNotes().length, 0);
        assert.equal(store.getRun()?.spentUsd, 0);

        // Nested savepoint rolls back inner error while keeping outer writes.
        store.withTransaction(() => {
          store.enqueueSteeringNote("outer kept");
          assert.throws(() => {
            store.withTransaction(() => {
              store.enqueueSteeringNote("inner rolled back");
              throw new Error("inner fail");
            });
          }, /inner fail/);
          store.recordProgress({ deltaUsd: 0.5, deltaElapsedMs: 250 });
        });

        assert.deepEqual(
          store.listPendingSteeringNotes().map((n) => n.message),
          ["outer kept"],
        );
        assert.equal(store.getRun()?.spentUsd, 0.5);
        assert.equal(store.getRun()?.elapsedMs, 250);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles concurrent multi-thread BEGIN IMMEDIATE writes without SQLITE_BUSY loss", async () => {
    const tmp = makeTempDir();
    try {
      const runId = "run-concurrent-1";
      const store = new SherpaStore(tmp, runId);
      store.createRun(makeRunInput());
      const dbPath = getRunDbPath(tmp, runId);
      assert.equal(existsSync(dbPath), true);

      const iterationsPerWorker = 40;
      const workerCount = 3;

      const workerScript = `
        const { parentPort, workerData } = require("node:worker_threads");
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(workerData.dbPath);
        db.exec("PRAGMA busy_timeout = 5000;");
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA foreign_keys = ON;");
        const updateRun = db.prepare(
          "UPDATE runs SET spent_usd = spent_usd + ?, elapsed_ms = elapsed_ms + ?, updated_at = ? WHERE id = ?"
        );
        const insertNote = db.prepare(
          "INSERT INTO steering_notes (run_id, message, consumed_by_attempt, created_at) VALUES (?, ?, NULL, ?)"
        );
        for (let i = 0; i < workerData.iterations; i++) {
          db.exec("BEGIN IMMEDIATE");
          try {
            const now = new Date().toISOString();
            updateRun.run(0.01, 10, now, workerData.runId);
            insertNote.run(workerData.runId, "w" + workerData.workerId + "-" + i, now);
            db.exec("COMMIT");
          } catch (err) {
            try { db.exec("ROLLBACK"); } catch {}
            throw err;
          }
        }
        db.close();
        parentPort.postMessage("ok");
      `;

      const workers = Array.from({ length: workerCount }, (_, workerId) => {
        return new Promise<string>((resolve, reject) => {
          const w = new Worker(workerScript, {
            eval: true,
            workerData: {
              dbPath,
              runId,
              workerId,
              iterations: iterationsPerWorker,
            },
          });
          w.once("message", (msg) => resolve(String(msg)));
          w.once("error", reject);
          w.once("exit", (code) => {
            if (code !== 0) {
              reject(new Error(`Worker ${workerId} exited with code ${code}`));
            }
          });
        });
      });

      // Concurrently write from the main thread via SherpaStore.withTransaction.
      for (let i = 0; i < iterationsPerWorker; i++) {
        store.withTransaction(() => {
          store.recordProgress({ deltaUsd: 0.01, deltaElapsedMs: 10 });
          store.enqueueSteeringNote(`main-${i}`);
        });
      }

      const results = await Promise.all(workers);
      assert.deepEqual(results, Array(workerCount).fill("ok"));

      const totalOps = (workerCount + 1) * iterationsPerWorker;
      const run = store.getRun();
      assert.ok(run);
      assert.ok(
        Math.abs(run.spentUsd - totalOps * 0.01) < 1e-6,
        `expected spentUsd=${totalOps * 0.01}, got ${run.spentUsd}`,
      );
      assert.equal(run.elapsedMs, totalOps * 10);
      assert.equal(store.listPendingSteeringNotes().length, totalOps);

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
