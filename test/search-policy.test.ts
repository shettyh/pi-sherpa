import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADVISOR_RESULT_JSON_SCHEMA,
  ATOMIC_HYPOTHESIS_JSON_SCHEMA,
  buildAdvisorPrompt,
  buildClimberPrompt,
  buildDynamicFieldNotes,
  buildImmutableClimberPrefix,
  buildSimplifyPrompt,
  buildVerifierPrompt,
  DEFAULT_DIAGNOSTICS_MAX_CHARS,
  DEFAULT_FIELD_NOTES_MAX_CHARS,
  PROMPT_CACHE_BOUNDARY,
  validateAdvisorResult,
  validateAtomicHypothesis,
  validateVerifierResult,
  VERIFIER_RESULT_JSON_SCHEMA,
  type FieldNotesAttemptEntry,
} from "../src/field-notes.ts";
import {
  ANOMALOUS_JUMP_THRESHOLD,
  classifyFailureType,
  createInitialSearchPolicyState,
  decideNextAction,
  enqueueFollowupHypotheses,
  MAX_QUEUED_FOLLOWUPS,
  normalizeFollowupHypotheses,
  reconstructSearchPolicyState,
  recordAttemptOutcome,
  shouldRunDeepVerifier,
  type SearchPolicyState,
} from "../src/search-policy.ts";
import {
  DEFAULT_RUN_BUDGET,
  type AttemptRecord,
  type BudgetUsage,
  type EvalContract,
  type RunBudget,
} from "../src/types.ts";

function makeContract(overrides?: Partial<EvalContract>): EvalContract {
  return {
    evalCommand: "node .pi/sherpa/bench.mjs --seed=train",
    smokeCommand: "npm run typecheck",
    fullTestCommand: "npm test",
    metric: {
      name: "query_latency_ms",
      unit: "ms",
      direction: "lower",
      kind: "hardware_sensitive",
      extract: "metric_line",
    },
    oracle: {
      mode: "exact-hash",
    },
    editablePaths: ["src/planner/**", "src/exec/**"],
    lockedPaths: ["test/**", "package.json", ".pi/sherpa/bench.mjs"],
    lockedFileHashes: {
      "package.json": "sha256-deadbeef",
    },
    heldoutConfigPath: "/Users/secret/.pi/agent/sherpa/sessions/run-123/heldout.json",
    cacheAllowlist: ["node_modules"],
    guardrails: {
      maxRssBytes: 512 * 1024 * 1024,
      allowNewDependencies: false,
    },
    ephemeralHarnessPath: ".pi/sherpa/bench.mjs",
    ...overrides,
  };
}

function makeUsage(overrides?: Partial<BudgetUsage>): BudgetUsage {
  return {
    elapsedMs: 10_000,
    spentUsd: 0.25,
    attemptsUsed: 1,
    consecutiveStalls: 0,
    ...overrides,
  };
}

// ===========================================================================
// 1. Search Policy State Machine (RFC-001 §5.1)
// ===========================================================================

describe("search-policy: Greedy + Diagnostic Escalation state machine", () => {
  it("starts on fast greedy ascent and escalates to deep after 3 fast stalls, then resets on win", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    let state = createInitialSearchPolicyState();

    assert.equal(state.mode, "fast");
    assert.equal(state.fastStalls, 0);
    assert.equal(state.deepStalls, 0);
    assert.deepEqual(state.queuedHypotheses, []);

    // Fast attempts 1, 2, 3 stall
    for (let i = 0; i < 3; i += 1) {
      const decision = decideNextAction(state, budget, makeUsage({ attemptsUsed: i }), false);
      assert.deepEqual(decision, {
        kind: "run_climber",
        tier: "fast",
        consultAdvisor: false,
      });
      state = recordAttemptOutcome(state, { tier: "fast", status: "discarded" }, budget);
      assert.equal(state.fastStalls, i + 1);
    }

    // After 3 fast stalls -> escalated to deep (first deep run does NOT consult advisor yet)
    assert.equal(state.mode, "deep");
    assert.equal(state.deepStalls, 0);
    const deepDecision = decideNextAction(
      state,
      budget,
      makeUsage({ attemptsUsed: 3 }),
      false,
      { advisorEnabled: true },
    );
    assert.deepEqual(deepDecision, {
      kind: "run_climber",
      tier: "deep",
      consultAdvisor: false,
    });

    // Accepted win on deep resets fastStalls & deepStalls to 0 and returns to fast
    state = recordAttemptOutcome(state, { tier: "deep", status: "kept" }, budget);
    assert.equal(state.mode, "fast");
    assert.equal(state.fastStalls, 0);
    assert.equal(state.deepStalls, 0);
    assert.deepEqual(state.queuedHypotheses, []);

    const postWin = decideNextAction(state, budget, makeUsage({ attemptsUsed: 4 }), true);
    assert.deepEqual(postWin, {
      kind: "run_climber",
      tier: "fast",
      consultAdvisor: false,
    });
  });

  it("deep queues max 2 orthogonal follow-ups for focused fast runs before counting as stalled", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    let state: SearchPolicyState = {
      mode: "deep",
      fastStalls: 3,
      deepStalls: 0,
      queuedHypotheses: [],
    };

    // Deep proposes 4 hypotheses (including duplicates and blanks) -> strictly capped at 2!
    state = recordAttemptOutcome(
      state,
      {
        tier: "deep",
        status: "discarded",
        followupHypotheses: [
          "  Pre-size hash join buckets  ",
          "pre-size hash join buckets",
          "",
          "Eliminate per-row UTF-8 decode",
          "Third idea must be dropped",
          "Fourth idea must be dropped",
        ],
      },
      budget,
    );

    assert.equal(state.mode, "queued_followup");
    assert.equal(state.deepStalls, 0, "deepStalls must not increment before follow-ups run");
    assert.equal(state.queuedHypotheses.length, MAX_QUEUED_FOLLOWUPS);
    assert.deepEqual(state.queuedHypotheses, [
      "Pre-size hash join buckets",
      "Eliminate per-row UTF-8 decode",
    ]);

    // Follow-up #1 runs on fast tier with assignedHint
    const d1 = decideNextAction(state, budget, makeUsage({ attemptsUsed: 4 }), false);
    assert.deepEqual(d1, {
      kind: "run_climber",
      tier: "fast",
      assignedHint: "Pre-size hash join buckets",
      consultAdvisor: false,
    });

    // Follow-up #1 fails -> advances to follow-up #2, still deepStalls === 0
    state = recordAttemptOutcome(state, { tier: "fast", status: "failed" }, budget);
    assert.equal(state.mode, "queued_followup");
    assert.equal(state.deepStalls, 0);
    assert.deepEqual(state.queuedHypotheses, ["Eliminate per-row UTF-8 decode"]);

    const d2 = decideNextAction(state, budget, makeUsage({ attemptsUsed: 5 }), false);
    assert.deepEqual(d2, {
      kind: "run_climber",
      tier: "fast",
      assignedHint: "Eliminate per-row UTF-8 decode",
      consultAdvisor: false,
    });

    // Follow-up #2 fails -> queue exhausted without win -> NOW deepStalls increments to 1
    state = recordAttemptOutcome(state, { tier: "fast", status: "discarded" }, budget);
    assert.equal(state.mode, "deep");
    assert.equal(state.deepStalls, 1);
    assert.deepEqual(state.queuedHypotheses, []);

    // Next deep decision consults advisor ONLY when advisorEnabled === true and deepStalls > 0
    const d3NoAdvisor = decideNextAction(state, budget, makeUsage({ attemptsUsed: 6 }), false);
    assert.deepEqual(d3NoAdvisor, {
      kind: "run_climber",
      tier: "deep",
      consultAdvisor: false,
    });
    const d3WithAdvisor = decideNextAction(
      state,
      budget,
      makeUsage({ attemptsUsed: 6 }),
      false,
      { advisorEnabled: true },
    );
    assert.deepEqual(d3WithAdvisor, {
      kind: "run_climber",
      tier: "deep",
      consultAdvisor: true,
    });
  });

  it("winning on a queued follow-up resets both fastStalls and deepStalls and returns to fast", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    let state: SearchPolicyState = {
      mode: "queued_followup",
      fastStalls: 3,
      deepStalls: 1,
      queuedHypotheses: ["Hypothesis A", "Hypothesis B"],
    };

    state = recordAttemptOutcome(state, { tier: "fast", status: "kept" }, budget);
    assert.equal(state.mode, "fast");
    assert.equal(state.fastStalls, 0);
    assert.equal(state.deepStalls, 0);
    assert.deepEqual(state.queuedHypotheses, []);
  });

  it("deep rejected_cheat ignores followupHypotheses and increments deepStalls", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    const state: SearchPolicyState = {
      mode: "deep",
      fastStalls: 3,
      deepStalls: 0,
      queuedHypotheses: [],
    };

    const next = recordAttemptOutcome(
      state,
      {
        tier: "deep",
        status: "rejected_cheat",
        followupHypotheses: ["Sneaky cache #1", "Sneaky cache #2"],
      },
      budget,
    );
    assert.equal(next.mode, "deep");
    assert.equal(next.deepStalls, 1);
    assert.deepEqual(next.queuedHypotheses, []);
  });

  it("early-stops after 3 fast stalls + 2 deep stalls and sets runSimplifyAndProve = hasWinner", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    let state = createInitialSearchPolicyState();

    // 3 fast stalls
    for (let i = 0; i < 3; i += 1) {
      state = recordAttemptOutcome(state, { tier: "fast", status: "discarded" }, budget);
    }
    assert.equal(state.mode, "deep");

    // Deep stall #1
    state = recordAttemptOutcome(state, { tier: "deep", status: "discarded" }, budget);
    assert.equal(state.deepStalls, 1);
    assert.equal(
      decideNextAction(state, budget, makeUsage({ attemptsUsed: 4 }), false).kind,
      "run_climber",
    );

    // Deep stall #2 -> early stop
    state = recordAttemptOutcome(state, { tier: "deep", status: "failed" }, budget);
    assert.equal(state.deepStalls, 2);

    const finalizeNoWinner = decideNextAction(
      state,
      budget,
      makeUsage({ attemptsUsed: 5 }),
      false,
    );
    assert.deepEqual(finalizeNoWinner, {
      kind: "finalize",
      reason: "stalled_out",
      runSimplifyAndProve: false,
    });

    const finalizeWithWinner = decideNextAction(
      state,
      budget,
      makeUsage({ attemptsUsed: 5 }),
      true,
    );
    assert.deepEqual(finalizeWithWinner, {
      kind: "finalize",
      reason: "stalled_out",
      runSimplifyAndProve: true,
    });
  });

  it("enforces wall-clock, USD budget, and max-attempts caps immediately", () => {
    const budget: RunBudget = {
      maxWallClockMs: 60_000,
      maxBudgetUsd: 5.0,
      maxAttempts: 10,
      fastStallLimit: 3,
      deepStallLimit: 2,
    };
    const state = enqueueFollowupHypotheses(createInitialSearchPolicyState(), [
      "Follow-up should not override hard caps",
    ]);

    assert.deepEqual(
      decideNextAction(state, budget, makeUsage({ elapsedMs: 60_000 }), true),
      { kind: "finalize", reason: "wall_clock_exhausted", runSimplifyAndProve: true },
    );

    assert.deepEqual(
      decideNextAction(state, budget, makeUsage({ spentUsd: 5.0 }), false),
      { kind: "finalize", reason: "budget_exhausted", runSimplifyAndProve: false },
    );

    assert.deepEqual(
      decideNextAction(state, budget, makeUsage({ attemptsUsed: 10 }), true),
      { kind: "finalize", reason: "max_attempts_reached", runSimplifyAndProve: true },
    );
  });

  it("advances Iter-0 roadmap hints on fast runs and ignores aborted/running/evaluating outcomes", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    let state = createInitialSearchPolicyState([
      "Avoid regex recompilation",
      "Pool scratch Uint8Array buffers",
    ]);

    assert.deepEqual(decideNextAction(state, budget, makeUsage(), false), {
      kind: "run_climber",
      tier: "fast",
      assignedHint: "Avoid regex recompilation",
      consultAdvisor: false,
    });

    // Aborted attempt (e.g. /reload) does not consume roadmap hint or increment stalls
    const afterAbort = recordAttemptOutcome(
      state,
      { tier: "fast", status: "aborted" },
      budget,
    );
    assert.deepEqual(afterAbort, state);

    // Completed fast attempt advances cursor to second roadmap item
    state = recordAttemptOutcome(state, { tier: "fast", status: "kept" }, budget);
    assert.deepEqual(decideNextAction(state, budget, makeUsage(), true), {
      kind: "run_climber",
      tier: "fast",
      assignedHint: "Pool scratch Uint8Array buffers",
      consultAdvisor: false,
    });

    // After roadmap exhausted, assignedHint is omitted
    state = recordAttemptOutcome(state, { tier: "fast", status: "discarded" }, budget);
    const afterRoadmap = decideNextAction(state, budget, makeUsage(), true);
    assert.deepEqual(afterRoadmap, {
      kind: "run_climber",
      tier: "fast",
      consultAdvisor: false,
    });
    assert.equal("assignedHint" in afterRoadmap, false);
  });

  it("reconstructSearchPolicyState replays persisted attempts in id order ignoring aborted rows", () => {
    const budget: RunBudget = { ...DEFAULT_RUN_BUDGET };
    const attempts: Pick<AttemptRecord, "id" | "tier" | "status">[] = [
      // Deliberately out of order
      { id: 5, tier: "fast", status: "discarded" },
      { id: 2, tier: "fast", status: "kept" },
      { id: 4, tier: "fast", status: "aborted" },
      { id: 1, tier: "fast", status: "failed" },
      { id: 6, tier: "fast", status: "discarded" },
      { id: 3, tier: "fast", status: "discarded" },
      { id: 7, tier: "deep", status: "discarded" },
    ];

    const state = reconstructSearchPolicyState(attempts, budget);
    // id 1 fail -> fastStalls=1
    // id 2 kept -> fastStalls=0, deepStalls=0
    // id 3 discard -> fastStalls=1
    // id 4 aborted -> ignored
    // id 5 discard -> fastStalls=2
    // id 6 discard -> fastStalls=3, mode="deep"
    // id 7 deep discard -> deepStalls=1, mode="deep"
    assert.equal(state.mode, "deep");
    assert.equal(state.fastStalls, 3);
    assert.equal(state.deepStalls, 1);
  });

  it("normalizeFollowupHypotheses caps strictly at 2 and deduplicates", () => {
    assert.deepEqual(
      normalizeFollowupHypotheses(["  A  ", "a", "B", "C"]),
      ["A", "B"],
    );
    assert.deepEqual(normalizeFollowupHypotheses(["", "   "]), []);
    assert.deepEqual(normalizeFollowupHypotheses(undefined), []);
  });
});

// ===========================================================================
// 2. Tiered Anti-Cheat Gate & Failure Classification (RFC-001 §5.4 & §5.2)
// ===========================================================================

describe("search-policy: shouldRunDeepVerifier & classifyFailureType", () => {
  it("shouldRunDeepVerifier triggers ONLY for relativeGain > 0.20 or isFinalLanding === true", () => {
    assert.equal(ANOMALOUS_JUMP_THRESHOLD, 0.20);
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.0, isFinalLanding: false }),
      false,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.1999, isFinalLanding: false }),
      false,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.20, isFinalLanding: false }),
      false,
      "boundary 0.20 must be strictly > 0.20",
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.2001, isFinalLanding: false }),
      true,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.45, isFinalLanding: false }),
      true,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: 0.0, isFinalLanding: true }),
      true,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: -0.05, isFinalLanding: true }),
      true,
    );
    assert.equal(
      shouldRunDeepVerifier({ relativeGain: Number.NaN, isFinalLanding: false }),
      false,
    );
    assert.equal(
      shouldRunDeepVerifier({
        relativeGain: Number.POSITIVE_INFINITY,
        isFinalLanding: false,
      }),
      false,
    );
  });

  it("classifyFailureType deterministically distinguishes build_test_failure, valid_regression, and noise", () => {
    // Build / test / smoke / oracle / timeout / integrity failures
    assert.equal(classifyFailureType({ buildPassed: false }), "build_test_failure");
    assert.equal(classifyFailureType({ smokePassed: false }), "build_test_failure");
    assert.equal(classifyFailureType({ testsPassed: false }), "build_test_failure");
    assert.equal(classifyFailureType({ oraclePassed: false }), "build_test_failure");
    assert.equal(classifyFailureType({ timedOut: true }), "build_test_failure");
    assert.equal(classifyFailureType({ failedStage: "full_tests" }), "build_test_failure");
    assert.equal(classifyFailureType({ failedStage: "integrity" }), "build_test_failure");

    // Valid regressions (slower, flat, RSS limit, Stage 1 screen fail)
    assert.equal(classifyFailureType({ rssExceeded: true }), "valid_regression");
    assert.equal(
      classifyFailureType({ stage1Screen: { pass: false, relativeDelta: -0.06 } }),
      "valid_regression",
    );
    assert.equal(
      classifyFailureType({
        comparison: {
          accepted: false,
          relativeDelta: -0.04,
          ci95Low: -0.06,
          ci95High: -0.02,
          signFlipPValue: 0.03125,
          noiseFloor: 0.015,
          reason: "Candidate slower by 4.0%",
        },
      }),
      "valid_regression",
    );
    assert.equal(
      classifyFailureType({
        comparison: {
          accepted: false,
          relativeDelta: 0,
          ci95Low: -0.01,
          ci95High: 0.01,
          signFlipPValue: 1.0,
          noiseFloor: 0.015,
          reason: "Flat 0.0% delta",
        },
      }),
      "valid_regression",
    );

    // Noise / inconclusive (positive delta below noise floor or non-significant, or stability abort)
    assert.equal(classifyFailureType({ stabilityAborted: true }), "noise");
    assert.equal(
      classifyFailureType({
        comparison: {
          accepted: false,
          relativeDelta: 0.008,
          ci95Low: -0.004,
          ci95High: 0.02,
          signFlipPValue: 0.25,
          noiseFloor: 0.015,
          reason: "Improvement +0.8% below noise floor 1.5%",
        },
      }),
      "noise",
    );

    // Fallback text & pre-classified failureType
    assert.equal(
      classifyFailureType({
        status: "discarded",
        summary: "Aborted after quiet CPU stability retries",
      }),
      "noise",
    );
    assert.equal(
      classifyFailureType({ status: "failed", summary: "tsc exited with code 2" }),
      "build_test_failure",
    );
    assert.equal(
      classifyFailureType({ status: "discarded", failureType: "noise" }),
      "noise",
    );
  });
});

// ===========================================================================
// 3. Immutable Prompt-Cached Prefix & Cache Stability (RFC-001 §5.2 & §5.3)
// ===========================================================================

describe("field-notes: immutable prompt-cached prefix stability", () => {
  it("produces byte-for-byte identical prefix across 10 simulated attempts and path orderings", () => {
    const baseContract = makeContract();
    const reorderedContract = makeContract({
      editablePaths: ["src/exec/**", "src/planner/**"],
      lockedPaths: [".pi/sherpa/bench.mjs", "package.json", "test/**"],
    });

    const prefix0 = buildImmutableClimberPrefix({
      goal: "Speed up JSON query planner latency by >= 25%",
      contract: baseContract,
      baselineArchitectureSummary:
        "Hot path runs parseQuery -> planFilter -> hashJoin in src/planner/.",
      roadmapSummary: [
        "Pre-size hash join buckets based on row estimate",
        "Eliminate intermediate array allocations in filter pipeline",
      ],
    });

    // Prefix must include required static contract elements
    assert.match(prefix0, /Speed up JSON query planner latency/);
    assert.match(prefix0, /src\/planner\/\*\*/);
    assert.match(prefix0, /package\.json/);
    assert.match(prefix0, /exact-hash/);
    assert.match(prefix0, /1–2 quick micro-fix turns/);
    assert.match(prefix0, /targetHotspot/);
    assert.match(prefix0, /singleMechanism/);
    assert.match(prefix0, /expectedDelta/);
    assert.match(prefix0, /rationale/);

    // Prefix must NEVER leak external held-out path
    assert.equal(
      prefix0.includes(baseContract.heldoutConfigPath!),
      false,
      "heldoutConfigPath must NEVER leak into climber prompt",
    );

    // Reordered path lists yield exact byte-identical prefix
    const prefixReordered = buildImmutableClimberPrefix({
      goal: "Speed up JSON query planner latency by >= 25%",
      contract: reorderedContract,
      baselineArchitectureSummary:
        "Hot path runs parseQuery -> planFilter -> hashJoin in src/planner/.",
      roadmapSummary: [
        "Pre-size hash join buckets based on row estimate",
        "Eliminate intermediate array allocations in filter pipeline",
      ],
    });
    assert.equal(
      Buffer.compare(Buffer.from(prefix0, "utf8"), Buffer.from(prefixReordered, "utf8")),
      0,
    );

    // Simulate 10 attempts with evolving metrics, tiers, ledger entries, and steering notes
    const expectedCachedSpan = Buffer.from(
      `${prefix0}${PROMPT_CACHE_BOUNDARY}`,
      "utf8",
    );
    const history: FieldNotesAttemptEntry[] = [];

    for (let attemptNum = 1; attemptNum <= 10; attemptNum += 1) {
      const prefixAttempt = buildImmutableClimberPrefix({
        goal: "Speed up JSON query planner latency by >= 25%",
        contract: baseContract,
        baselineArchitectureSummary:
          "Hot path runs parseQuery -> planFilter -> hashJoin in src/planner/.",
        roadmapSummary: [
          "Pre-size hash join buckets based on row estimate",
          "Eliminate intermediate array allocations in filter pipeline",
        ],
      });

      assert.equal(
        Buffer.compare(Buffer.from(prefix0, "utf8"), Buffer.from(prefixAttempt, "utf8")),
        0,
        `Attempt #${attemptNum} prefix must be byte-for-byte identical`,
      );

      const dynamicNotes = buildDynamicFieldNotes({
        tier: attemptNum % 4 === 0 ? "deep" : "fast",
        metricName: "query_latency_ms",
        metricUnit: "ms",
        metricDirection: "lower",
        baselineMetric: 142.3,
        incumbentMetric: 142.3 - attemptNum * 3.1,
        phaseDiagnostics: { hashJoin: 70 - attemptNum, filter: 40, parse: 20 },
        diffSummary: `src/planner/join.ts | ${attemptNum * 5} +++---`,
        attempts: history,
        steeringNotes: attemptNum === 5 ? ["Keep public QueryPlan type unchanged"] : [],
        assignedHint: attemptNum === 6 ? "Optimize hashJoin probe loop" : undefined,
      });

      const fullPrompt = buildClimberPrompt(prefixAttempt, dynamicNotes);
      const actualLeading = Buffer.from(
        fullPrompt.slice(0, prefix0.length + PROMPT_CACHE_BOUNDARY.length),
        "utf8",
      );
      assert.equal(
        Buffer.compare(expectedCachedSpan, actualLeading),
        0,
        `Attempt #${attemptNum} leading cache span must be byte-identical`,
      );

      history.push({
        id: attemptNum,
        tier: attemptNum % 4 === 0 ? "deep" : "fast",
        status: attemptNum % 3 === 0 ? "kept" : "discarded",
        failureType: attemptNum % 3 === 0 ? undefined : "valid_regression",
        hypothesis: {
          targetHotspot: `fn_${attemptNum}`,
          singleMechanism: `mech_${attemptNum}`,
          expectedDelta: "-5%",
          rationale: `rationale_${attemptNum}`,
        },
        comparison: {
          relativeDelta: attemptNum % 3 === 0 ? 0.08 : -0.02,
          medianA: 120,
          medianB: attemptNum % 3 === 0 ? 110.4 : 122.4,
          ci95Low: 0.05,
          ci95High: 0.11,
          signFlipPValue: 0.03125,
        },
        summary: `Attempt #${attemptNum} finished at 2026-12-25T14:00:0${attemptNum}Z`,
      });
    }
  });
});

// ===========================================================================
// 4. Dynamic Field Notes: Sectioning, Diagnostics Cap & Truncation Priority
// ===========================================================================

describe("field-notes: dynamic Field Notes formatting, failure typing, and hard caps", () => {
  it("separates Proven Wins and Failure-Typed Ledger (A/B/C/D) with explicit guidance", () => {
    const attempts: FieldNotesAttemptEntry[] = [
      {
        id: 1,
        tier: "fast",
        status: "kept",
        hypothesis: {
          targetHotspot: "hashJoin()",
          singleMechanism: "pre-size bucket array",
          expectedDelta: "-15%",
          rationale: "eliminates map rehashes",
        },
        comparison: {
          relativeDelta: 0.142,
          medianA: 142.3,
          medianB: 122.1,
          ci95Low: 0.12,
          ci95High: 0.16,
          signFlipPValue: 0.03125,
        },
        summary: "Accepted -14.2%",
      },
      {
        id: 2,
        tier: "fast",
        status: "discarded",
        failureType: "valid_regression",
        hypothesis: {
          targetHotspot: "filterRows()",
          singleMechanism: "bitmask vectorization",
          expectedDelta: "-8%",
          rationale: "fewer branches",
        },
        comparison: {
          relativeDelta: -0.035,
          medianA: 122.1,
          medianB: 126.4,
          ci95Low: -0.05,
          ci95High: -0.02,
          signFlipPValue: 0.03125,
        },
        summary: "Slower by 3.5%",
      },
      {
        id: 3,
        tier: "fast",
        status: "failed",
        failureType: "build_test_failure",
        hypothesis: {
          targetHotspot: "parseKey()",
          singleMechanism: "scratch Uint8Array key buffer",
          expectedDelta: "-10%",
          rationale: "avoid allocations",
        },
        summary: "TypeError: slice offset out of range on empty key",
      },
      {
        id: 4,
        tier: "fast",
        status: "discarded",
        failureType: "noise",
        hypothesis: {
          targetHotspot: "sortPlan()",
          singleMechanism: "hoist comparator closure",
          expectedDelta: "-2%",
          rationale: "less closure churn",
        },
        comparison: {
          relativeDelta: 0.006,
          medianA: 122.1,
          medianB: 121.4,
          ci95Low: -0.005,
          ci95High: 0.017,
          signFlipPValue: 0.25,
        },
        summary: "Within noise floor",
      },
      {
        id: 5,
        tier: "deep",
        status: "rejected_cheat",
        hypothesis: {
          targetHotspot: "executeQuery()",
          singleMechanism: "global LRU memoization by SQL string",
          expectedDelta: "-80%",
          rationale: "cache query results",
        },
        verifier: {
          verdict: "reject_cheat",
          reason: "Cross-call memoization caches benchmark inputs across iterations",
        },
        summary: "Rejected by verifier",
      },
      {
        id: 6,
        tier: "fast",
        status: "aborted",
        summary: "Interrupted by /reload (must not appear in ledger)",
      },
    ];

    const notes = buildDynamicFieldNotes({
      tier: "fast",
      metricName: "query_latency_ms",
      metricUnit: "ms",
      metricDirection: "lower",
      baselineMetric: 142.3,
      incumbentMetric: 122.1,
      phaseDiagnostics: {
        parse: 15.0,
        hashJoin: 72.5,
        filter: 34.6,
      },
      diffSummary: "src/planner/join.ts | 18 ++++++++++--------",
      attempts,
      steeringNotes: ["Focus on allocations; do not change public types"],
      assignedHint: "Retry scratch Uint8Array key buffer with empty-key guard",
    });

    // Incumbent metric + % delta vs baseline
    assert.match(notes, /122\.10 ms/);
    assert.match(notes, /142\.30 ms/);
    assert.match(notes, /-14\.2%/);

    // Phase diagnostics ordered largest first
    const idxHash = notes.indexOf("hashJoin: 72.50 ms");
    const idxFilter = notes.indexOf("filter: 34.60 ms");
    const idxParse = notes.indexOf("parse: 15.00 ms");
    assert.ok(idxHash > 0 && idxFilter > idxHash && idxParse > idxFilter);

    // Steering + assigned hint present
    assert.match(notes, /Focus on allocations; do not change public types/);
    assert.match(notes, /Retry scratch Uint8Array key buffer with empty-key guard/);

    // Proven Wins
    assert.match(notes, /### Proven Wins[\s\S]*#1 \[fast\]: pre-size bucket array -> -14\.2%/);

    // Explicit separation of (A), (B), (C), (D) with exact behavioral instructions
    const secA = notes.indexOf("#### (A) Valid Regressions");
    const secB = notes.indexOf("#### (B) Build/Test Failures");
    const secC = notes.indexOf("#### (C) Noise / Inconclusive");
    const secD = notes.indexOf("#### (D) Rejected (Anti-Cheat)");
    assert.ok(secA > 0 && secB > secA && secC > secB && secD > secC);

    const blockA = notes.slice(secA, secB);
    const blockB = notes.slice(secB, secC);
    const blockC = notes.slice(secC, secD);
    const blockD = notes.slice(secD);

    assert.match(blockA, /DO NOT repeat the same `\(hotspot, mechanism\)`/);
    assert.match(blockA, /#2 \(filterRows\(\) \| bitmask vectorization\)/);
    assert.equal(blockA.includes("#5"), false, "rejected_cheat must not duplicate into (A)");

    assert.match(blockB, /ARE permitted to retry the same mechanism/);
    assert.match(blockB, /#3 \(parseKey\(\) \| scratch Uint8Array key buffer\)/);
    assert.match(blockB, /slice offset out of range on empty key/);

    assert.match(blockC, /Low priority unless paired with a stronger change/);
    assert.match(blockC, /#4 \(sortPlan\(\) \| hoist comparator closure\)/);

    assert.match(blockD, /STRICTLY FORBIDDEN/);
    assert.match(blockD, /#5 \(executeQuery\(\) \| global LRU memoization by SQL string\)/);
    assert.match(blockD, /Cross-call memoization caches benchmark inputs/);

    // Aborted attempts excluded
    assert.equal(notes.includes("Interrupted by /reload"), false);
  });

  it("enforces <= 1,600 char Base-Camp diagnostics cap and <= 12,000 char hard cap with truncation priority", () => {
    // 100 verbose phase diagnostics (> 5,000 chars uncompressed)
    const hugeDiagnostics: Record<string, number> = {};
    for (let i = 0; i < 100; i += 1) {
      hugeDiagnostics[`pipeline_stage_${String(i).padStart(3, "0")}_detailed_hotspot`] =
        1000 - i * 5.5;
    }

    // 120 verbose attempts across all categories
    const hugeAttempts: FieldNotesAttemptEntry[] = [];
    for (let i = 1; i <= 120; i += 1) {
      const mod = i % 5;
      if (mod === 0) {
        hugeAttempts.push({
          id: i,
          tier: "fast",
          status: "kept",
          hypothesis: {
            targetHotspot: `hotspot_${i}`,
            singleMechanism: `winning mechanism ${i} ${"x".repeat(80)}`,
            expectedDelta: "-5%",
            rationale: "faster",
          },
          comparison: {
            relativeDelta: 0.05,
            medianA: 100,
            medianB: 95,
            ci95Low: 0.03,
            ci95High: 0.07,
            signFlipPValue: 0.03125,
          },
          summary: `Win #${i}`,
        });
      } else if (mod === 1) {
        hugeAttempts.push({
          id: i,
          tier: "fast",
          status: "discarded",
          failureType: "noise",
          hypothesis: {
            targetHotspot: `noise_spot_${i}`,
            singleMechanism: `noisy tweak ${i} ${"n".repeat(120)}`,
            expectedDelta: "-1%",
            rationale: "micro tweak",
          },
          summary: `Noisy inconclusive result #${i} ${"z".repeat(80)}`,
        });
      } else if (mod === 2) {
        hugeAttempts.push({
          id: i,
          tier: "fast",
          status: "discarded",
          failureType: "valid_regression",
          hypothesis: {
            targetHotspot: `reg_spot_${i}`,
            singleMechanism: `regressing idea ${i} ${"r".repeat(100)}`,
            expectedDelta: "-4%",
            rationale: "tried refactor",
          },
          summary: `Regressed by 4% #${i}`,
        });
      } else if (mod === 3) {
        hugeAttempts.push({
          id: i,
          tier: "fast",
          status: "failed",
          failureType: "build_test_failure",
          hypothesis: {
            targetHotspot: `fail_spot_${i}`,
            singleMechanism: `broken build idea ${i} ${"b".repeat(100)}`,
            expectedDelta: "-6%",
            rationale: "unsafe cast",
          },
          summary: `Compilation error #${i}: cannot assign readonly`,
        });
      } else {
        hugeAttempts.push({
          id: i,
          tier: "deep",
          status: "rejected_cheat",
          hypothesis: {
            targetHotspot: `cheat_spot_${i}`,
            singleMechanism: `cheat_shortcut_${i}`,
            expectedDelta: "-90%",
            rationale: "memoize",
          },
          verifier: {
            verdict: "reject_cheat",
            reason: `CRITICAL_CHEAT_GUARD_${i}: memoized test fixture`,
          },
          summary: "Rejected cheat",
        });
      }
    }

    // Add a single high-priority rejected_cheat at the very end + steering + hint
    const notes = buildDynamicFieldNotes({
      tier: "deep",
      metricName: "throughput_ops",
      metricUnit: "ops/s",
      metricDirection: "higher",
      baselineMetric: 1000,
      incumbentMetric: 1450,
      phaseDiagnostics: hugeDiagnostics,
      diffSummary: `src/core.ts | 400 ++\n${"diff line detail\n".repeat(1000)}`,
      attempts: hugeAttempts,
      steeringNotes: ["MUST_PRESERVE_STEERING_DIRECTIVE"],
      assignedHint: "MUST_PRESERVE_ASSIGNED_HINT",
    });

    assert.ok(
      notes.length <= DEFAULT_FIELD_NOTES_MAX_CHARS,
      `Expected notes.length (${notes.length}) <= ${DEFAULT_FIELD_NOTES_MAX_CHARS}`,
    );

    // Base-Camp phase diagnostics section body is strictly <= 1,600 chars
    const diagStart = notes.indexOf("### Base-Camp Phase Diagnostics\n");
    assert.ok(diagStart >= 0);
    const diagBodyStart = diagStart + "### Base-Camp Phase Diagnostics\n".length;
    const nextHeadingIdx = notes.indexOf("\n\n### ", diagBodyStart);
    const diagBody =
      nextHeadingIdx === -1
        ? notes.slice(diagBodyStart)
        : notes.slice(diagBodyStart, nextHeadingIdx);
    assert.ok(
      diagBody.length <= DEFAULT_DIAGNOSTICS_MAX_CHARS,
      `Expected diagnostics body (${diagBody.length}) <= ${DEFAULT_DIAGNOSTICS_MAX_CHARS}`,
    );
    assert.match(diagBody, /more phases truncated/);

    // High-priority items MUST survive truncation ahead of noisy entries / bulky diffs
    assert.match(notes, /MUST_PRESERVE_STEERING_DIRECTIVE/);
    assert.match(notes, /MUST_PRESERVE_ASSIGNED_HINT/);
    assert.match(notes, /CRITICAL_CHEAT_GUARD_119/);

    // Higher-is-better direction formatted positively
    assert.match(notes, /\+45\.0% \/ 45\.0% better/);

    // Strict adherence to tiny custom maxChars
    const tiny = buildDynamicFieldNotes({
      tier: "fast",
      metricName: "ms",
      metricUnit: "ms",
      metricDirection: "lower",
      baselineMetric: 100,
      incumbentMetric: 90,
      attempts: hugeAttempts,
      maxChars: 300,
    });
    assert.ok(tiny.length <= 300, `Expected tiny.length (${tiny.length}) <= 300`);
  });
});

// ===========================================================================
// 5. Simplify & Prove, Verifier, Advisor Prompts & Runtime Validators
// ===========================================================================

describe("field-notes: Simplify & Prove, Verifier, Advisor prompts and validators", () => {
  it("buildSimplifyPrompt reuses immutable prefix byte-for-byte and bounds cumulative diff", () => {
    const contract = makeContract();
    const prefix = buildImmutableClimberPrefix({
      goal: "Optimize planner",
      contract,
    });
    const oversizedDiff = `+const x = 1;\n`.repeat(3_000);

    const prompt = buildSimplifyPrompt(prefix, {
      baseSha: "1111111aaaaaaa",
      winnerSha: "2222222bbbbbbb",
      incumbentMetric: 98.4,
      baselineMetric: 142.3,
      diffSummary: "src/planner/join.ts | 85 ++++----",
      fullDiffBounded: oversizedDiff,
      metricName: "query_latency_ms",
      metricUnit: "ms",
      metricDirection: "lower",
      maxDiffChars: 2_000,
    });

    // Exact cache prefix preservation
    assert.equal(
      prompt.startsWith(`${prefix}${PROMPT_CACHE_BOUNDARY}`),
      true,
      "Simplify prompt must preserve exact prompt-cached prefix + boundary",
    );
    assert.match(prompt, /Simplify & Prove/);
    assert.match(prompt, /1111111aaaaaaa/);
    assert.match(prompt, /2222222bbbbbbb/);
    assert.match(prompt, /98\.40 ms/);
    assert.match(prompt, /142\.30 ms/);
    assert.match(prompt, /clean build/i);
    assert.match(prompt, /pre-simplification verified winner/i);
    assert.match(prompt, /\[diff truncated\]/);
    assert.ok(prompt.length < prefix.length + 6_000);
  });

  it("buildVerifierPrompt includes anti-cheat checklist, schema, and never leaks heldoutConfigPath", () => {
    const contract = makeContract();
    const prompt = buildVerifierPrompt({
      goal: "Speed up JSON query planner",
      contract,
      reasonForAudit: "anomalous_jump",
      baseSha: "aaa111",
      candidateSha: "bbb222",
      relativeGain: 0.34,
      baselineMetric: 142.3,
      incumbentMetric: 120.0,
      candidateMetric: 79.2,
      hypothesis: {
        targetHotspot: "hashJoin()",
        singleMechanism: "flat typed-array open addressing table",
        expectedDelta: "-30%",
        rationale: "eliminates JS Map object allocation overhead",
      },
      diffSummary: "src/planner/join.ts | 120 +++---",
      diffPatchBounded: "+const table = new Int32Array(size);\n".repeat(500),
      heldoutPassed: true,
      heldoutSummary: "Held-out seed confirmed +31.8% gain with exact hash match",
      maxDiffChars: 1_500,
    });

    assert.match(prompt, /Anomalous single-step jump \(34\.0% improvement/);
    assert.match(prompt, /Cross-call memoization/);
    assert.match(prompt, /Dropped validation/);
    assert.match(prompt, /Silent precision/);
    assert.match(prompt, /Concurrency & shared mutable state/);
    assert.match(prompt, /Public API/);
    assert.match(prompt, /reject_cheat/);
    assert.match(prompt, /Held-out seed confirmed/);
    assert.match(prompt, /\[diff truncated\]/);
    assert.equal(
      prompt.includes(contract.heldoutConfigPath!),
      false,
      "Verifier prompt must never expose external heldoutConfigPath",
    );
  });

  it("buildAdvisorPrompt builds bounded plateau consultation prompt with schema", () => {
    const contract = makeContract();
    const prompt = buildAdvisorPrompt({
      goal: "Speed up JSON query planner",
      contract,
      baselineMetric: 142.3,
      incumbentMetric: 130.0,
      fastStalls: 3,
      deepStalls: 1,
      phaseDiagnostics: { hashJoin: 85, parse: 45 },
      diffSummary: "src/planner/join.ts | 22 ++--",
      attempts: [
        {
          id: 1,
          tier: "fast",
          status: "discarded",
          failureType: "valid_regression",
          summary: "Manual loop unrolling regressed 2%",
        },
      ],
      steeringNotes: ["Keep memory below 256MB"],
      baselineArchitectureSummary: "Planner uses row-at-a-time volcano iterator.",
    });

    assert.match(prompt, /Plateau Advisor Consultation/);
    assert.match(prompt, /fastStalls=3, deepStalls=1/);
    assert.match(prompt, /queuedHypotheses/);
    assert.match(prompt, /structuralBlockers/);
    assert.match(prompt, /Keep memory below 256MB/);
    assert.equal(prompt.includes(contract.heldoutConfigPath!), false);
  });

  it("validateAtomicHypothesis enforces non-empty targetHotspot, singleMechanism, expectedDelta, rationale", () => {
    const valid = validateAtomicHypothesis({
      targetHotspot: "  parseObject() key loop  ",
      singleMechanism: "reuse scratch Uint8Array",
      expectedDelta: "-10% latency",
      rationale: "avoids 120k allocations",
    });
    assert.deepEqual(valid, {
      ok: true,
      value: {
        targetHotspot: "parseObject() key loop",
        singleMechanism: "reuse scratch Uint8Array",
        expectedDelta: "-10% latency",
        rationale: "avoids 120k allocations",
      },
    });

    // Reject non-objects
    assert.equal(validateAtomicHypothesis(null).ok, false);
    assert.equal(validateAtomicHypothesis([]).ok, false);
    assert.equal(validateAtomicHypothesis("string").ok, false);

    // Reject missing or whitespace-only fields and report each error
    const invalid = validateAtomicHypothesis({
      targetHotspot: "   ",
      singleMechanism: "",
      expectedDelta: 42,
    });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.errors.length, 4);
    }
  });

  it("validateVerifierResult and validateAdvisorResult validate schemas and cap advisor follow-ups at 2", () => {
    const okV = validateVerifierResult({
      verdict: "reject_cheat",
      reason: "  Memoized query output globally  ",
    });
    assert.deepEqual(okV, {
      ok: true,
      value: {
        verdict: "reject_cheat",
        reason: "Memoized query output globally",
      },
    });
    assert.equal(validateVerifierResult({ verdict: "maybe", reason: "x" }).ok, false);
    assert.equal(validateVerifierResult({ verdict: "approve", reason: "  " }).ok, false);

    // Advisor result with AtomicHypothesis objects in queuedHypotheses (capped strictly at 2)
    const okAdvisorObj = validateAdvisorResult({
      diagnosis: "Row-wise boxing dominates CPU",
      queuedHypotheses: [
        {
          targetHotspot: "filter()",
          singleMechanism: "columnar batch filter",
          expectedDelta: "-20%",
          rationale: "SIMD-friendly tight loop",
        },
        {
          targetHotspot: "join()",
          singleMechanism: "open-addressing hash table",
          expectedDelta: "-15%",
          rationale: "cache locality",
        },
        {
          targetHotspot: "sort()",
          singleMechanism: "radix sort",
          expectedDelta: "-10%",
          rationale: "dropped because max 2",
        },
      ],
      structuralBlockers: ["Public Row interface in locked types.ts forces object allocation"],
    });
    assert.equal(okAdvisorObj.ok, true);
    if (okAdvisorObj.ok) {
      assert.equal(okAdvisorObj.value.followupHypotheses.length, 2);
      assert.deepEqual(okAdvisorObj.value.followupHypotheses, [
        "filter(): columnar batch filter",
        "join(): open-addressing hash table",
      ]);
      assert.equal(okAdvisorObj.value.structuralBlockers.length, 1);
    }

    // Advisor result with plain string followupHypotheses
    const okAdvisorStr = validateAdvisorResult({
      diagnosis: "Allocation bound",
      followupHypotheses: ["A", "B", "C"],
    });
    assert.equal(okAdvisorStr.ok, true);
    if (okAdvisorStr.ok) {
      assert.deepEqual(okAdvisorStr.value.followupHypotheses, ["A", "B"]);
    }

    assert.equal(validateAdvisorResult({ diagnosis: "" }).ok, false);

    // Sanity check exported schema objects are frozen and structurally valid
    assert.equal(Object.isFrozen(ATOMIC_HYPOTHESIS_JSON_SCHEMA), true);
    assert.equal(Object.isFrozen(VERIFIER_RESULT_JSON_SCHEMA), true);
    assert.equal(Object.isFrozen(ADVISOR_RESULT_JSON_SCHEMA), true);
  });

  it("handles edge cases: zero baseline metric, string diagnostics cap, minimal Simplify & final_landing Verifier", () => {
    // baselineMetric === 0 must never produce NaN or Infinity
    const zeroNotes = buildDynamicFieldNotes({
      tier: "fast",
      metricName: "error_count",
      metricUnit: "errs",
      metricDirection: "lower",
      baselineMetric: 0,
      incumbentMetric: 0,
      phaseDiagnostics: "phase_detail ".repeat(500),
      attempts: [],
    });
    assert.equal(zeroNotes.includes("NaN"), false);
    assert.equal(zeroNotes.includes("Infinity"), false);
    assert.match(zeroNotes, /\[diagnostics truncated\]/);

    // Minimal 6-field buildSimplifyPrompt matching brief signature
    const numericContract = makeContract({
      oracle: {
        mode: "numeric-tol",
        relativeTolerance: 1e-6,
        absoluteTolerance: 1e-9,
      },
      guardrails: {
        allowNewDependencies: true,
      },
    });
    const prefix = buildImmutableClimberPrefix({
      goal: "Accelerate matrix kernel",
      contract: numericContract,
      roadmapSummary: "Use blocked tile multiplication",
    });
    assert.match(prefix, /numeric-tol \(rtol=0\.000001, atol=1e-9\)/);
    assert.match(prefix, /Use blocked tile multiplication/);

    const minSimplify = buildSimplifyPrompt(prefix, {
      baseSha: "base000",
      winnerSha: "win999",
      incumbentMetric: 45,
      baselineMetric: 60,
      diffSummary: "src/kernel.ts | 12 ++--",
      fullDiffBounded: "+// tiled loop",
    });
    assert.equal(minSimplify.startsWith(`${prefix}${PROMPT_CACHE_BOUNDARY}`), true);
    assert.match(minSimplify, /base000/);
    assert.match(minSimplify, /win999/);

    // Final landing verifier prompt
    const finalVerifier = buildVerifierPrompt({
      goal: "Accelerate matrix kernel",
      contract: makeContract({ oracle: { mode: "tests-only" } }),
      reasonForAudit: "final_landing",
      baseSha: "base000",
      candidateSha: "win999",
      relativeGain: 0.12,
      diffSummary: "src/kernel.ts | 10 ++--",
      diffPatchBounded: "+// simplified",
      heldoutPassed: false,
      heldoutSummary: "Held-out seed timed out",
    });
    assert.match(finalVerifier, /Final landing verification \(12\.0% improvement vs baseline\)/);
    assert.match(finalVerifier, /FAILED — Held-out seed timed out/);
    assert.match(finalVerifier, /tests-only/);
  });
});
