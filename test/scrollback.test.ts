import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ControllerSnapshot,
  MilestoneEvent,
  MorningReport,
  WakeupEvent,
} from "../src/controller.ts";
import {
  buildLocalOsNotificationCommand,
  isCiEnvironment,
  sanitizeNotificationText,
  sendLocalOsNotification,
  type LocalOsNotificationInput,
  type OsNotifyRunner,
} from "../src/extension/notify.ts";
import {
  MAJOR_MILESTONE_KINDS,
  SHERPA_MILESTONE_ENTRY_TYPE,
  SHERPA_WAKEUP_MESSAGE_TYPE,
  SherpaWakeupCoordinator,
  buildWakeupMessageContent,
  buildWakeupOsNotification,
  emitSherpaMilestone,
  formatEphemeralActiveContext,
  formatMorningReportMarkdown,
  formatRunBrief,
  isMajorMilestoneKind,
  isWakeupEligibleEvent,
  registerSherpaScrollbackRenderers,
  renderSherpaMilestoneLines,
  renderSherpaWakeupLines,
  type SherpaMilestoneEntryData,
  type SherpaMilestoneEvent,
  type SherpaScrollbackComponent,
  type SherpaScrollbackThemeLike,
  type SherpaWakeupDetails,
} from "../src/extension/scrollback.ts";
import {
  DEFAULT_RUN_BUDGET,
  type CalibrationResult,
  type EvalContract,
  type PairedComparisonResult,
} from "../src/types.ts";

// ---------------------------------------------------------------------------
// Test Fixtures
// ---------------------------------------------------------------------------

function makeContract(overrides?: Partial<EvalContract>): EvalContract {
  return {
    evalCommand: "node .pi/sherpa/bench.mjs --seed=train",
    smokeCommand: "npm run typecheck",
    fullTestCommand: "npm test",
    metric: {
      name: "query_latency",
      unit: "ms",
      direction: "lower",
      kind: "hardware_sensitive",
      extract: "metric_line",
    },
    oracle: {
      mode: "exact-hash",
    },
    editablePaths: ["src/planner/**"],
    lockedPaths: ["test/**", "package.json"],
    lockedFileHashes: { "package.json": "abc123" },
    heldoutConfigPath: "/tmp/external-heldout/run-1/heldout.json",
    cacheAllowlist: ["node_modules"],
    guardrails: { allowNewDependencies: false },
    ephemeralHarnessPath: ".pi/sherpa/bench.mjs",
    ...overrides,
  };
}

function makeCalibration(
  overrides?: Partial<CalibrationResult>,
): CalibrationResult {
  return {
    samples: [141.0, 142.3, 143.6, 141.8, 142.9],
    median: 142.3,
    mad: 1.3,
    cv: 0.009,
    trialDurationMs: 1200,
    goldenDigest: "sha256:deadbeef",
    phaseDiagnostics: {
      scan: 28.0,
      filter: 41.2,
      join: 73.1,
    },
    ...overrides,
  };
}

function makeComparison(
  overrides?: Partial<PairedComparisonResult>,
): PairedComparisonResult {
  return {
    pairCount: 6,
    logRatios: [0.34, 0.35, 0.33, 0.36, 0.34, 0.35],
    medianA: 142.3,
    medianB: 100.4,
    relativeDelta: 0.294,
    ci95Low: 0.275,
    ci95High: 0.312,
    signFlipPValue: 0.03125,
    noiseFloor: 0.015,
    withinSessionCv: 0.009,
    accepted: true,
    reason: "Statistically significant improvement",
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<ControllerSnapshot>,
): ControllerSnapshot {
  return {
    runId: "run-20261225-001",
    repoRoot: "/tmp/repo",
    goal: "Speed up JSON query planner",
    status: "running",
    phase: "trying",
    baseBranch: "main",
    baseSha: "1111111111111111111111111111111111111111",
    incumbentSha: "2222222222222222222222222222222222222222",
    baselineMetric: 142.3,
    incumbentMetric: 100.4,
    relativeGainFromBaseline: 0.2944,
    metricName: "query_latency",
    metricUnit: "ms",
    metricDirection: "lower",
    budget: { ...DEFAULT_RUN_BUDGET },
    usage: {
      elapsedMs: 185_000,
      spentUsd: 1.42,
      attemptsUsed: 9,
      consecutiveStalls: 0,
    },
    searchPolicy: {
      mode: "fast",
      fastStalls: 0,
      deepStalls: 0,
      queuedHypotheses: [],
    },
    topCheckpoints: [],
    recentAttempts: [],
    sparklineMetrics: [142.3, 128.0, 100.4],
    pendingSteeringCount: 0,
    advisorStructuralBlockers: [],
    updatedAt: "2026-12-25T20:00:00.000Z",
    ...overrides,
  };
}

function makeWinnerReport(overrides?: Partial<MorningReport>): MorningReport {
  return {
    runId: "run-20261225-001",
    goal: "Speed up JSON query planner",
    status: "completed",
    hasWinner: true,
    outcomeHeadline:
      "Recommended winner: -29.4% query_latency (142.3 ms -> 100.4 ms)",
    baselineMetric: 142.3,
    winnerMetric: 100.4,
    metricName: "query_latency",
    metricUnit: "ms",
    metricDirection: "lower",
    relativeGain: 0.2944,
    winnerSha: "2222222222222222222222222222222222222222",
    winnerRef: "refs/sherpa/run-20261225-001/cp-6",
    winnerComparison: makeComparison(),
    verification: {
      cleanBuildVerified: true,
      fullTestsPassed: true,
      heldoutVerified: true,
      heldoutPassed: true,
      verifierVerdict: "approve",
      simplifiedAccepted: true,
      fallbackUsed: false,
    },
    runnerUpFootnote: 'Runner-up: say "compare" to inspect run #4 (-24.0%)',
    runnerUps: [
      {
        attemptId: 4,
        commitSha: "3333333333333333333333333333333333333333",
        gitRef: "refs/sherpa/run-20261225-001/cp-4",
        metricValue: 108.1,
        relativeGain: 0.24,
        diffSummary: "1 file changed, 18 insertions(+)",
        footnote: 'say "compare" to inspect run #4 (-24.0%)',
      },
    ],
    baselinePhaseBreakdown: [
      { phase: "join", ms: 73.1, sharePercent: 51.4 },
      { phase: "filter", ms: 41.2, sharePercent: 29.0 },
      { phase: "scan", ms: 28.0, sharePercent: 19.7 },
    ],
    provenWins: [
      "#2 (hashJoin | pre-size hash buckets): -16.1%",
      "#6 (filterLoop | hoist predicate checks): -13.3%",
    ],
    disprovedHypotheses: [],
    buildTestFailures: [],
    cheatRejections: [],
    structuralNotes: [],
    stats: {
      attemptsTotal: 12,
      attemptsKept: 2,
      spentUsd: 1.85,
      elapsedMs: 245_000,
    },
    markdown: "",
    ...overrides,
  };
}

function makeZeroGainReport(overrides?: Partial<MorningReport>): MorningReport {
  return {
    runId: "run-20261225-002",
    goal: "Speed up SHA-256 wrapper",
    status: "completed",
    hasWinner: false,
    outcomeHeadline:
      "No statistically significant improvement (0.0% gain; stopped at $1.12/$5.00)",
    baselineMetric: 88.5,
    winnerMetric: 88.5,
    metricName: "hash_latency",
    metricUnit: "ms",
    metricDirection: "lower",
    relativeGain: 0,
    runnerUps: [],
    baselinePhaseBreakdown: [
      { phase: "native_crypto", ms: 84.0, sharePercent: 94.9 },
      { phase: "js_marshal", ms: 4.5, sharePercent: 5.1 },
    ],
    provenWins: [],
    disprovedHypotheses: [
      "#1 (js_marshal | chunk pooling): within noise floor (+0.2%)",
      "#2 (js_marshal | Buffer.allocUnsafe): regressed -0.8%",
    ],
    buildTestFailures: [
      "#3 (native_crypto | worker threads): typecheck failed on SharedArrayBuffer",
    ],
    cheatRejections: [
      "#4 (hash | memoize input digest): rejected cross-call caching",
    ],
    structuralNotes: [
      "95% of runtime is inside OpenSSL native bindings; JS-only edits cannot exceed ~5% speedup.",
      "Locked paths could not be modified: test/**, package.json.",
    ],
    stats: {
      attemptsTotal: 5,
      attemptsKept: 0,
      spentUsd: 1.12,
      elapsedMs: 92_000,
    },
    markdown: "",
    ...overrides,
  };
}

function makeWakeupEvent(overrides?: Partial<WakeupEvent>): WakeupEvent {
  const snapshot = makeSnapshot({
    status: "completed",
    phase: "completed",
  });
  return {
    kind: "completed",
    runId: snapshot.runId,
    status: "completed",
    reason: "fast_and_deep_stalled",
    timestamp: "2026-12-25T20:10:00.000Z",
    snapshot,
    report: makeWinnerReport(),
    ...overrides,
  };
}

function createMockPi() {
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{
    message: {
      customType: string;
      content: unknown;
      display: boolean;
      details?: unknown;
    };
    options?: {
      triggerTurn?: boolean;
      deliverAs?: "steer" | "followUp" | "nextTurn";
    };
  }> = [];
  const entryRenderers = new Map<
    string,
    (
      entry: { data?: unknown },
      options: { expanded: boolean },
      theme: unknown,
    ) => SherpaScrollbackComponent | undefined
  >();
  const messageRenderers = new Map<
    string,
    (
      message: { details?: unknown; content?: unknown },
      options: { expanded: boolean },
      theme: unknown,
    ) => SherpaScrollbackComponent | undefined
  >();

  const pi = {
    appendEntry<T = unknown>(customType: string, data?: T): void {
      appendedEntries.push({ customType, data });
    },
    sendMessage<T = unknown>(
      message: {
        customType: string;
        content: unknown;
        display: boolean;
        details?: T;
      },
      options?: {
        triggerTurn?: boolean;
        deliverAs?: "steer" | "followUp" | "nextTurn";
      },
    ): void {
      sentMessages.push({ message, options });
    },
    registerEntryRenderer<T = unknown>(
      customType: string,
      renderer: (
        entry: { data?: T },
        options: { expanded: boolean },
        theme: unknown,
      ) => SherpaScrollbackComponent | undefined,
    ): void {
      entryRenderers.set(
        customType,
        renderer as (
          entry: { data?: unknown },
          options: { expanded: boolean },
          theme: unknown,
        ) => SherpaScrollbackComponent | undefined,
      );
    },
    registerMessageRenderer<T = unknown>(
      customType: string,
      renderer: (
        message: { details?: T; content?: unknown },
        options: { expanded: boolean },
        theme: unknown,
      ) => SherpaScrollbackComponent | undefined,
    ): void {
      messageRenderers.set(
        customType,
        renderer as (
          message: { details?: unknown; content?: unknown },
          options: { expanded: boolean },
          theme: unknown,
        ) => SherpaScrollbackComponent | undefined,
      );
    },
  };

  return {
    pi,
    appendedEntries,
    sentMessages,
    entryRenderers,
    messageRenderers,
  };
}

// ---------------------------------------------------------------------------
// 1. Milestones & Scrollback Renderers
// ---------------------------------------------------------------------------

describe("pi-sherpa scrollback milestones & renderers", () => {
  it("exports expected entry & message constants", () => {
    assert.equal(SHERPA_MILESTONE_ENTRY_TYPE, "pi-sherpa-milestone");
    assert.equal(SHERPA_WAKEUP_MESSAGE_TYPE, "pi-sherpa-wakeup");
  });

  it("emits zero-token appendEntry ONLY for the 11 major transitions and never calls sendMessage", () => {
    const { pi, appendedEntries, sentMessages } = createMockPi();

    assert.equal(MAJOR_MILESTONE_KINDS.length, 11);
    for (const kind of MAJOR_MILESTONE_KINDS) {
      assert.equal(isMajorMilestoneKind(kind), true);
      const ok = emitSherpaMilestone(pi, {
        kind,
        runId: "run-1",
        message: `Transition: ${kind}`,
        attemptId: 3,
        spentUsd: 0.45,
      });
      assert.equal(ok, true, `expected ${kind} to emit`);
    }

    assert.equal(appendedEntries.length, 11);
    assert.equal(sentMessages.length, 0);
    for (let i = 0; i < MAJOR_MILESTONE_KINDS.length; i++) {
      const entry = appendedEntries[i]!;
      assert.equal(entry.customType, SHERPA_MILESTONE_ENTRY_TYPE);
      const data = entry.data as SherpaMilestoneEntryData;
      assert.equal(data.kind, MAJOR_MILESTONE_KINDS[i]);
      assert.equal(data.runId, "run-1");
      assert.ok(typeof data.timestamp === "string" && data.timestamp.length > 0);
    }

    // Controller MilestoneEvent type is directly assignable without conversion.
    const ctrlEvent: MilestoneEvent = {
      kind: "new_winner",
      runId: "run-ctrl",
      timestamp: "2026-12-25T20:00:00.000Z",
      message: "New winner on attempt #4: 100.4 ms (-29.4%)",
      attemptId: 4,
      metricValue: 100.4,
      relativeGain: 0.294,
      spentUsd: 0.9,
    };
    assert.equal(emitSherpaMilestone(pi, ctrlEvent), true);
    assert.equal(appendedEntries.length, 12);
    assert.equal(sentMessages.length, 0);
  });

  it("strictly filters out routine discards and unknown kinds (no scrollback spam)", () => {
    const { pi, appendedEntries } = createMockPi();

    const disallowed = [
      "discard",
      "discarded",
      "attempt_discarded",
      "trying",
      "verifying",
      "progress",
      "",
      null,
      undefined,
    ];

    for (const badKind of disallowed) {
      assert.equal(isMajorMilestoneKind(badKind), false);
      const ok = emitSherpaMilestone(pi, {
        kind: badKind as SherpaMilestoneEvent["kind"],
        runId: "run-1",
        message: "Attempt discarded",
      });
      assert.equal(ok, false);
    }

    assert.equal(appendedEntries.length, 0);
  });

  it("registers milestone entry renderer & wakeup message renderer with clean width clamping and ANSI sanitization", () => {
    const { pi, entryRenderers, messageRenderers } = createMockPi();
    registerSherpaScrollbackRenderers(pi as never);

    assert.equal(entryRenderers.has(SHERPA_MILESTONE_ENTRY_TYPE), true);
    assert.equal(messageRenderers.has(SHERPA_WAKEUP_MESSAGE_TYPE), true);

    const milestoneRenderer = entryRenderers.get(SHERPA_MILESTONE_ENTRY_TYPE)!;
    const wakeupRenderer = messageRenderers.get(SHERPA_WAKEUP_MESSAGE_TYPE)!;

    // Invalid or non-major milestone entry returns undefined.
    assert.equal(
      milestoneRenderer(
        { data: { kind: "discarded", message: "nope" } },
        { expanded: false },
        undefined,
      ),
      undefined,
    );

    // Collapsed milestone is strictly 1 line, stripped of raw ANSI escapes, and fits width.
    const dirtyData: SherpaMilestoneEntryData = {
      kind: "new_winner",
      runId: "run-42",
      message:
        "\x1b[31mNew winner\x1b[0m\nwith   extra\twhitespace and a very long description that must clip cleanly",
      detail: "95% CI [-31.2%, -27.5%], p=0.031",
      attemptId: 6,
      spentUsd: 1.42,
      timestamp: "2026-12-25T20:00:00.000Z",
    };

    const collapsedComp = milestoneRenderer(
      { data: dirtyData },
      { expanded: false },
      undefined,
    );
    assert.ok(collapsedComp);
    for (const width of [20, 48, 100]) {
      const lines = collapsedComp.render(width);
      assert.equal(lines.length, 1, `collapsed width=${width} must be 1 line`);
      assert.ok(lines[0]!.length <= width, `line exceeded width=${width}: ${lines[0]}`);
      assert.equal(lines[0]!.includes("\x1b"), false);
      assert.equal(lines[0]!.includes("\n"), false);
    }

    // Expanded milestone includes detail & run/attempt/cost metadata.
    const expandedComp = milestoneRenderer(
      { data: dirtyData },
      { expanded: true },
      undefined,
    );
    assert.ok(expandedComp);
    const expandedLines = expandedComp.render(90);
    assert.equal(expandedLines.length, 3);
    assert.match(expandedLines[0]!, /\[sherpa\]/);
    assert.match(expandedLines[1]!, /95% CI/);
    assert.match(expandedLines[2]!, /run run-42 .*attempt #6 .*\$1\.42/);

    // Wakeup renderer never returns undefined even if details are missing.
    const fallbackWakeupComp = wakeupRenderer(
      { details: undefined },
      { expanded: false },
      undefined,
    );
    assert.ok(fallbackWakeupComp);
    assert.equal(fallbackWakeupComp.render(80).length, 1);

    // Wakeup renderer formats completed winner, 0%-gain, paused, and failed cleanly.
    const themeCalls: string[] = [];
    const mockTheme: SherpaScrollbackThemeLike = {
      fg(tone, text) {
        themeCalls.push(tone);
        return text;
      },
      bold(text) {
        return text;
      },
    };

    const completedDetails: SherpaWakeupDetails = {
      kind: "completed",
      runId: "run-9",
      goal: "Optimize planner",
      status: "completed",
      reason: "stalled",
      hasWinner: true,
      baselineMetric: 142.3,
      incumbentMetric: 100.4,
      metricName: "latency",
      metricUnit: "ms",
      metricDirection: "lower",
      relativeGain: 0.2944,
      attemptsUsed: 10,
      maxAttempts: 30,
      spentUsd: 1.5,
      maxBudgetUsd: 5.0,
      elapsedMs: 120_000,
      timestamp: "2026-12-25T20:05:00.000Z",
    };

    const wakeupComp = wakeupRenderer(
      { details: completedDetails },
      { expanded: true },
      mockTheme,
    );
    assert.ok(wakeupComp);
    const wakeupLines = wakeupComp.render(100);
    assert.equal(wakeupLines.length, 4);
    assert.match(wakeupLines[0]!, /✓ \[sherpa\] Run run-9 completed · -29\.4%/);
    assert.match(wakeupLines[1]!, /Goal: Optimize planner/);
    assert.match(wakeupLines[2]!, /10\/30 runs · \$1\.50\/\$5\.00/);
    assert.ok(themeCalls.includes("success"));

    const pausedLines = renderSherpaWakeupLines(
      { ...completedDetails, kind: "paused", status: "paused", reason: "budget_exhausted" },
      80,
      false,
    );
    assert.equal(pausedLines.length, 1);
    assert.match(pausedLines[0]!, /⏸ \[sherpa\] Run run-9 paused \(budget_exhausted\)/);

    const failedLines = renderSherpaWakeupLines(
      { ...completedDetails, kind: "failed", status: "failed", reason: "crash" },
      80,
      false,
    );
    assert.equal(failedLines.length, 1);
    assert.match(failedLines[0]!, /✗ \[sherpa\] Run run-9 failed/);

    // Narrow & invalid width checks on renderSherpaMilestoneLines directly.
    const tinyLines = renderSherpaMilestoneLines(dirtyData, 12, false);
    assert.equal(tinyLines.length, 1);
    assert.ok(tinyLines[0]!.length <= 12);

    const nanWidthLines = renderSherpaMilestoneLines(dirtyData, Number.NaN, false);
    assert.equal(nanWidthLines.length, 1);
    assert.ok(nanWidthLines[0]!.length <= 80);
  });
});

// ---------------------------------------------------------------------------
// 2. SherpaWakeupCoordinator (suppression, eligibility, deduplication)
// ---------------------------------------------------------------------------

describe("SherpaWakeupCoordinator", () => {
  it("delivers followUp triggerTurn wakeup on terminal completion with Morning Report", () => {
    const { pi, sentMessages } = createMockPi();
    const coordinator = new SherpaWakeupCoordinator(pi);
    const event = makeWakeupEvent();

    const delivered = coordinator.deliverWakeup(event, { hasUI: true });
    assert.equal(delivered, true);
    assert.equal(sentMessages.length, 1);

    const call = sentMessages[0]!;
    assert.equal(call.message.customType, SHERPA_WAKEUP_MESSAGE_TYPE);
    assert.equal(call.message.display, true);
    assert.deepEqual(call.options, {
      triggerTurn: true,
      deliverAs: "followUp",
    });

    const content = String(call.message.content);
    assert.match(content, /\[PI-SHERPA EVENT: COMPLETED\]/);
    assert.match(content, /Recommended winner/);
    assert.match(content, /land \+ keep bench/);
    assert.equal((call.message.details as SherpaWakeupDetails).runId, event.runId);
  });

  it("strictly suppresses wakeups when headless (!hasUI or null ctx)", () => {
    const { pi, sentMessages } = createMockPi();
    const coordinator = new SherpaWakeupCoordinator(pi);
    const event = makeWakeupEvent();

    assert.equal(coordinator.deliverWakeup(event, null), false);
    assert.equal(coordinator.deliverWakeup(event, undefined), false);
    assert.equal(coordinator.deliverWakeup(event, { hasUI: false }), false);
    assert.equal(sentMessages.length, 0);

    // Suppression did not burn the dedupe key: interactive UI can still receive it.
    assert.equal(coordinator.deliverWakeup(event, { hasUI: true }), true);
    assert.equal(sentMessages.length, 1);
  });

  it("strictly suppresses wakeups during ref-counted suppressWakeupForRunId (sync wait: true)", () => {
    const { pi, sentMessages } = createMockPi();
    const coordinator = new SherpaWakeupCoordinator(pi);

    const runA = makeWakeupEvent({
      runId: "run-A",
      snapshot: makeSnapshot({ runId: "run-A", status: "completed", phase: "completed" }),
    });
    const runB = makeWakeupEvent({
      runId: "run-B",
      snapshot: makeSnapshot({ runId: "run-B", status: "completed", phase: "completed" }),
    });

    const release1 = coordinator.suppressWakeupForRunId("run-A");
    const release2 = coordinator.suppressWakeupForRunId("run-A");
    assert.equal(coordinator.isWakeupSuppressed("run-A"), true);
    assert.equal(coordinator.isWakeupSuppressed("run-B"), false);

    // run-A is suppressed, run-B is unaffected.
    assert.equal(coordinator.deliverWakeup(runA, { hasUI: true }), false);
    assert.equal(coordinator.deliverWakeup(runB, { hasUI: true }), true);
    assert.equal(sentMessages.length, 1);

    // Double-calling release1 is idempotent and does not prematurely lift release2.
    release1();
    release1();
    assert.equal(coordinator.isWakeupSuppressed("run-A"), true);
    assert.equal(coordinator.deliverWakeup(runA, { hasUI: true }), false);

    // Releasing second guard lifts suppression.
    release2();
    assert.equal(coordinator.isWakeupSuppressed("run-A"), false);
    assert.equal(coordinator.deliverWakeup(runA, { hasUI: true }), true);
    assert.equal(sentMessages.length, 2);
  });

  it("deduplicates repeated terminal events and supports markTerminalHandled for /reload", () => {
    const { pi, sentMessages } = createMockPi();
    const coordinator = new SherpaWakeupCoordinator(pi);
    const completed = makeWakeupEvent({ kind: "completed" });
    const strayFailed = makeWakeupEvent({
      kind: "failed",
      status: "failed",
      reason: "late error",
    });

    assert.equal(coordinator.deliverWakeup(completed, { hasUI: true }), true);
    // Duplicate completed event is suppressed.
    assert.equal(coordinator.deliverWakeup(completed, { hasUI: true }), false);
    // Stray second terminal event for same runId is also suppressed.
    assert.equal(coordinator.deliverWakeup(strayFailed, { hasUI: true }), false);
    assert.equal(sentMessages.length, 1);

    // Historical run marked handled on /reload does not replay wakeup.
    const historical = makeWakeupEvent({
      runId: "run-old",
      snapshot: makeSnapshot({ runId: "run-old", status: "completed", phase: "completed" }),
    });
    coordinator.markTerminalHandled("run-old", "completed");
    assert.equal(coordinator.deliverWakeup(historical, { hasUI: true }), false);
    assert.equal(sentMessages.length, 1);

    // clearRun allows fresh delivery if explicitly cleared.
    coordinator.clearRun("run-old");
    assert.equal(coordinator.deliverWakeup(historical, { hasUI: true }), true);
    assert.equal(sentMessages.length, 2);
  });

  it("allows budget exhaustion / human checkpoints, blocks routine user pauses, and handles resume cleanly", () => {
    const { pi, sentMessages } = createMockPi();
    const coordinator = new SherpaWakeupCoordinator(pi);

    // Routine user/recovered pauses are NOT wakeup-eligible.
    for (const routineReason of ["user", "Paused by user", "paused_by_user", "recovered", ""]) {
      const ev = makeWakeupEvent({
        kind: "paused",
        status: "paused",
        reason: routineReason,
        snapshot: makeSnapshot({ status: "paused", phase: "paused", pauseReason: routineReason }),
      });
      assert.equal(isWakeupEligibleEvent(ev), false);
      assert.equal(coordinator.deliverWakeup(ev, { hasUI: true }), false);
    }

    // Stopped / invalid runtime kinds are NOT wakeup-eligible (0-LLM /sherpa stop).
    assert.equal(
      isWakeupEligibleEvent(
        makeWakeupEvent({ kind: "stopped" as WakeupEvent["kind"], status: "stopped" }),
      ),
      false,
    );
    assert.equal(sentMessages.length, 0);

    // Budget exhaustion checkpoint DOES trigger wakeup and warns against autonomous cap raises.
    const budgetPause1 = makeWakeupEvent({
      kind: "paused",
      status: "paused",
      reason: "budget_exhausted",
      snapshot: makeSnapshot({
        status: "paused",
        phase: "paused",
        pauseReason: "budget_exhausted",
        budget: { ...DEFAULT_RUN_BUDGET, maxBudgetUsd: 5.0 },
        usage: { elapsedMs: 60_000, spentUsd: 5.02, attemptsUsed: 10, consecutiveStalls: 1 },
      }),
    });
    assert.equal(coordinator.deliverWakeup(budgetPause1, { hasUI: true }), true);
    // Exact duplicate pause event is deduped.
    assert.equal(coordinator.deliverWakeup(budgetPause1, { hasUI: true }), false);
    assert.equal(sentMessages.length, 1);
    assert.match(
      String(sentMessages[0]!.message.content),
      /Do NOT attempt to raise budget\/attempt\/time caps autonomously/,
    );

    // After user raises cap and runs more attempts, a second budget exhaustion delivers.
    coordinator.clearPauseDedupe(budgetPause1.runId);
    const budgetPause2 = makeWakeupEvent({
      kind: "paused",
      status: "paused",
      reason: "budget_exhausted",
      snapshot: makeSnapshot({
        status: "paused",
        phase: "paused",
        pauseReason: "budget_exhausted",
        budget: { ...DEFAULT_RUN_BUDGET, maxBudgetUsd: 10.0 },
        usage: { elapsedMs: 120_000, spentUsd: 10.05, attemptsUsed: 20, consecutiveStalls: 0 },
      }),
    });
    assert.equal(coordinator.deliverWakeup(budgetPause2, { hasUI: true }), true);
    assert.equal(sentMessages.length, 2);
  });

  it("triggers optional OS notification hook only when wakeup actually delivers", () => {
    const { pi } = createMockPi();
    const notifications: LocalOsNotificationInput[] = [];
    const coordinator = new SherpaWakeupCoordinator(pi, {
      osNotify: (input) => {
        notifications.push(input);
      },
    });

    const event = makeWakeupEvent();
    const release = coordinator.suppressWakeupForRunId(event.runId);

    // Suppressed -> no OS notify.
    assert.equal(coordinator.deliverWakeup(event, { hasUI: true }), false);
    assert.equal(notifications.length, 0);

    // Headless -> no OS notify.
    release();
    assert.equal(coordinator.deliverWakeup(event, { hasUI: false }), false);
    assert.equal(notifications.length, 0);

    // Delivered -> fires once; duplicate does not refire.
    assert.equal(coordinator.deliverWakeup(event, { hasUI: true }), true);
    assert.equal(coordinator.deliverWakeup(event, { hasUI: true }), false);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!.title, /pi-sherpa complete/);
    assert.match(notifications[0]!.body, /-29\.4%/);

    // Also verify buildWakeupOsNotification on failed & paused events.
    const failedNotif = buildWakeupOsNotification(
      makeWakeupEvent({ kind: "failed", status: "failed", reason: "harness crashed" }),
    );
    assert.match(failedNotif.title, /pi-sherpa failed/);
    assert.match(failedNotif.body, /harness crashed/);

    const wakeupText = buildWakeupMessageContent(
      makeWakeupEvent({ kind: "failed", status: "failed", reason: "harness crashed", report: undefined }),
    );
    assert.match(wakeupText, /\[PI-SHERPA EVENT: FAILED\]/);
    assert.match(wakeupText, /harness crashed/);

    // Built-in enableOsNotify + osNotifyOptions runner integration (no real OS popup).
    const runnerCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const builtInNotifyCoord = new SherpaWakeupCoordinator(pi, {
      enableOsNotify: true,
      osNotifyOptions: {
        platform: "darwin",
        env: {},
        runner: (cmd, args) => {
          runnerCalls.push({ cmd, args });
        },
      },
    });
    assert.equal(
      builtInNotifyCoord.deliverWakeup(makeWakeupEvent({ runId: "run-os-1" }), {
        hasUI: true,
      }),
      true,
    );
    assert.equal(runnerCalls.length, 1);
    assert.equal(runnerCalls[0]!.cmd, "osascript");
    assert.ok(runnerCalls[0]!.args.includes("--"));
  });
});

// ---------------------------------------------------------------------------
// 3. Brief Formatter (RFC-001 §3.2)
// ---------------------------------------------------------------------------

describe("formatRunBrief (RFC-001 §3.2)", () => {
  it("renders the crisp 15-second 6-line Brief with all required fields", () => {
    const brief = formatRunBrief({
      goal: "Speed up JSON query planner",
      contract: makeContract(),
      calibration: makeCalibration(),
      workloadSummary: "50k-row filter+join across 3 query shapes",
      minDetectableGain: 0.015,
    });

    const lines = brief.split("\n");
    assert.equal(lines.length, 8); // Title + 6 brief fields + action hint
    assert.equal(lines[0], "pi-sherpa Brief — Speed up JSON query planner");
    assert.match(
      lines[1]!,
      /^  Command:\s+node \.pi\/sherpa\/bench\.mjs --seed=train\s+\(1\.2s\/trial · target: 0\.5–3s\)$/,
    );
    assert.match(
      lines[2]!,
      /^  Baseline:\s+142\.3 ms ± 1\.3 ms \(CV 0\.9% · min detectable gain: 1\.5%\)$/,
    );
    assert.match(
      lines[3]!,
      /^  Workload:\s+50k-row filter\+join across 3 query shapes\s+\[v\] view harness$/,
    );
    assert.match(
      lines[4]!,
      /^  Oracle:\s+exact-hash \(canonicalized\) \+ npm test \+ held-out seed \(external\)$/,
    );
    assert.match(
      lines[5]!,
      /^  Scope:\s+editable: src\/planner\/\*\*\s+\|\s+locked: test\/\*\*, package\.json, bench$/,
    );
    assert.match(
      lines[6]!,
      /^  Stop rules:\s+30m · \$5\.00 · 30 runs · early-stop on 3 fast \+ 2 deep stalls$/,
    );
    assert.match(lines[7]!, /\[Enter\] Start\s+\[e\] Edit in chat\s+\[Esc\] Cancel/);
  });

  it("handles deterministic metrics, numeric-tol oracle, custom budgets, and optional action hint", () => {
    const brief = formatRunBrief({
      goal: "Shrink client bundle",
      contract: makeContract({
        evalCommand: "npm run build:measure",
        fullTestCommand: "npm run test:ci",
        metric: {
          name: "bundle_kb",
          unit: "KB",
          direction: "lower",
          kind: "deterministic",
          extract: "metric_line",
        },
        oracle: {
          mode: "numeric-tol",
          relativeTolerance: 1e-4,
          absoluteTolerance: 1e-6,
        },
        heldoutConfigPath: undefined,
        ephemeralHarnessPath: undefined,
      }),
      calibration: makeCalibration({
        median: 418.0,
        mad: 0,
        cv: 0,
        trialDurationMs: 4200,
        warning: "Trial duration exceeds 3s sweet spot.",
      }),
      budget: {
        maxWallClockMs: 60 * 60 * 1000,
        maxBudgetUsd: 12.5,
        maxAttempts: 50,
        fastStallLimit: 4,
        deepStallLimit: 3,
      },
      includeActionHint: false,
    });

    assert.match(brief, /\(deterministic\)/);
    assert.match(brief, /min detectable gain: 1\.0%/);
    assert.match(brief, /\[v\] view harness/);
    assert.match(brief, /numeric-tol \(rtol=0\.0001, atol=0\.000001\)/);
    assert.match(brief, /held-out: none/);
    assert.match(
      brief,
      /1h · \$12\.50 · 50 runs · early-stop on 4 fast \+ 3 deep stalls/,
    );
    assert.match(brief, /Warning:\s+Trial duration exceeds 3s sweet spot\./);
    assert.doesNotMatch(brief, /\[Enter\] Start/);
  });
});

// ---------------------------------------------------------------------------
// 4. Morning Report Chat Formatter (RFC-001 §3.4)
// ---------------------------------------------------------------------------

describe("formatMorningReportMarkdown (RFC-001 §3.4)", () => {
  it("renders winner Morning Report with 95% CI, 1-line alternate footnote, and land / land + keep bench prompt", () => {
    const md = formatMorningReportMarkdown(makeWinnerReport());

    assert.match(md, /### pi-sherpa Morning Report — Speed up JSON query planner/);
    assert.match(
      md,
      /\*\*Recommended winner:\*\* -29\.4% query_latency \(142\.3 ms → 100\.4 ms, 95% CI \[-31\.2%, -27\.5%\], p=0\.03125, K=6\)/,
    );
    assert.match(md, /clean build ✓ · full tests ✓ · held-out ✓ · verifier approve · simplified ✓/);
    // Alternates tucked strictly into a single 1-line footnote.
    const alternateLines = md
      .split("\n")
      .filter((line) => line.includes("Alternate:"));
    assert.equal(alternateLines.length, 1);
    assert.match(alternateLines[0]!, /^_Alternate: say "compare" to inspect run #4 \(-24\.0%\)\._$/);
    // Landing options present.
    assert.match(md, /"land"/);
    assert.match(md, /"land \+ keep bench"/);
  });

  it("formats higher-is-better winner CI orientation and already-landed state properly", () => {
    const md = formatMorningReportMarkdown(
      makeWinnerReport({
        metricName: "throughput",
        metricUnit: "ops/s",
        metricDirection: "higher",
        baselineMetric: 1000,
        winnerMetric: 1320,
        relativeGain: 0.32,
        winnerComparison: makeComparison({
          relativeDelta: 0.32,
          ci95Low: 0.28,
          ci95High: 0.36,
        }),
        verification: {
          cleanBuildVerified: true,
          fullTestsPassed: true,
          heldoutVerified: false,
          verifierVerdict: "flag_warning",
          verifierReason: "Watch peak memory on large batches",
        },
      }),
      {
        landing: {
          landedSha: "2222222222222222222222222222222222222222",
          targetBranch: "main",
          strategyUsed: "ff",
          keptBenchPath: "bench/sherpa-planner.mjs",
        },
      },
    );

    assert.match(md, /\+32\.0% throughput \(1000\.0 ops\/s → 1320\.0 ops\/s, 95% CI \[\+28\.0%, \+36\.0%\]/);
    assert.match(md, /Verifier note: Watch peak memory on large batches/);
    assert.match(md, /Landed on `main` \(benchmark saved to `bench\/sherpa-planner\.mjs`\)\. Reply \*\*"undo"\*\*/);

    const fallbackBranchMd = formatMorningReportMarkdown(makeWinnerReport(), {
      landing: {
        strategyUsed: "branch",
        fallbackBranch: "sherpa/result-run-1",
      },
    });
    assert.match(
      fallbackBranchMd,
      /Saved on review branch `sherpa\/result-run-1`\. Inspect or merge when ready\./,
    );
    assert.doesNotMatch(fallbackBranchMd, /"undo"/);
  });

  it("renders valuable 0%-gain diagnostic report with phase breakdown, disproved hypotheses, and structural notes", () => {
    const md = formatMorningReportMarkdown(makeZeroGainReport());

    assert.match(md, /\*\*Outcome:\*\* 0\.0% verified gain/);
    assert.match(md, /\*\*Baseline Phase Breakdown:\*\*/);
    assert.match(md, /\*\*native_crypto:\*\* 84\.0 ms \(94\.9%\)/);
    assert.match(md, /\*\*js_marshal:\*\* 4\.5 ms \(5\.1%\)/);
    assert.match(md, /\*\*Disproved Hypotheses:\*\*/);
    assert.match(md, /chunk pooling/);
    assert.match(md, /Buffer\.allocUnsafe/);
    assert.match(md, /\*\*Build \/ Test Failures/);
    assert.match(md, /SharedArrayBuffer/);
    assert.match(md, /\*\*Rejected Shortcuts \(anti-cheat\):\*\*/);
    assert.match(md, /memoize input digest/);
    assert.match(md, /\*\*Structural Notes:\*\*/);
    assert.match(md, /OpenSSL native bindings/);
    assert.doesNotMatch(md, /reply \*\*"land"\*\*/i);
  });
});

// ---------------------------------------------------------------------------
// 5. Ephemeral Active Context (0 Tokens When Idle)
// ---------------------------------------------------------------------------

describe("formatEphemeralActiveContext", () => {
  it("strictly returns null when idle (null, undefined, phase=idle, status=stopped)", () => {
    assert.equal(formatEphemeralActiveContext(null), null);
    assert.equal(formatEphemeralActiveContext(undefined), null);
    assert.equal(
      formatEphemeralActiveContext(makeSnapshot({ phase: "idle" })),
      null,
    );
    assert.equal(
      formatEphemeralActiveContext(
        makeSnapshot({ status: "stopped", phase: "stopped" }),
      ),
      null,
    );
  });

  it("returns ultra-compact live context while active or paused", () => {
    const activeCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "running",
        phase: "trying",
        pendingSteeringCount: 1,
        activeAttempt: {
          attemptId: 9,
          tier: "fast",
          phase: "climber",
          hypothesisSummary: "pre-size hash join buckets",
        },
      }),
    );

    assert.ok(activeCtx !== null);
    assert.match(activeCtx, /^\[PI-SHERPA ACTIVE RUN\]/);
    assert.match(activeCtx, /run-20261225-001/);
    assert.match(activeCtx, /142\.3 ms → 100\.4 ms \(-29\.4%\)/);
    assert.match(activeCtx, /run #9 \[fast\] climber — pre-size hash join buckets/);
    assert.match(activeCtx, /Pending steering notes: 1/);
    assert.ok(activeCtx.split("\n").length <= 7);

    const pausedCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "paused",
        phase: "paused",
        pauseReason: "budget_exhausted",
        activeAttempt: undefined,
      }),
    );
    assert.ok(pausedCtx !== null);
    assert.match(pausedCtx, /paused \(budget_exhausted\)/);
    assert.match(pausedCtx, /only user-initiated turns may raise budget\/attempt caps/);
  });

  it("returns concise warm context for completed and failed runs", () => {
    const completedCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "completed",
        phase: "completed",
      }),
    );
    assert.ok(completedCtx !== null);
    assert.match(completedCtx, /^\[PI-SHERPA RECENT RUN\]/);
    assert.match(completedCtx, /unapplied — land via sherpa_control/);

    // Tier-3 review-branch fallback sets BOTH landedSha AND fallbackBranch:
    // must report `saved on <fallbackBranch>` (NOT `landed on <branch> (undo...)`).
    const fallbackBranchCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "completed",
        phase: "completed",
        landing: {
          strategyUsed: "branch",
          landedSha: "2222222222222222222222222222222222222222",
          targetBranch: "main",
          fallbackBranch: "sherpa/result-1",
        },
      }),
    );
    assert.ok(fallbackBranchCtx !== null);
    assert.match(fallbackBranchCtx, /saved on sherpa\/result-1/);
    assert.doesNotMatch(fallbackBranchCtx, /landed on main/);
    assert.doesNotMatch(fallbackBranchCtx, /undo via sherpa_control/);

    // Direct ff/merge landing reports landed + undo.
    const landedCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "completed",
        phase: "completed",
        landing: {
          strategyUsed: "ff",
          landedSha: "2222222222222222222222222222222222222222",
          targetBranch: "main",
        },
      }),
    );
    assert.ok(landedCtx !== null);
    assert.match(landedCtx, /landed on main \(undo via sherpa_control\)/);

    const failedCtx = formatEphemeralActiveContext(
      makeSnapshot({
        status: "failed",
        phase: "failed",
        finishReason: "worktree lock error",
      }),
    );
    assert.ok(failedCtx !== null);
    assert.match(failedCtx, /^\[PI-SHERPA RECENT RUN\]/);
    assert.match(failedCtx, /Diagnostic: worktree lock error/);
  });
});

// ---------------------------------------------------------------------------
// 6. Local OS Notifications (Shell/AppleScript Safety & Guards)
// ---------------------------------------------------------------------------

describe("sendLocalOsNotification & argv safety", () => {
  it("passes macOS osascript payloads strictly via argv after `--` (zero AppleScript/shell injection)", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const runner: OsNotifyRunner = (command, args) => {
      calls.push({ command, args });
    };

    const maliciousTitle =
      '-e "do shell script \\"rm -rf /\\"" `whoami` $(id) $HOME \x1b[31mred\x1b[0m\nnext\0line';
    const maliciousBody =
      'Winner "quoted" \'single\' `echo PWNED` $(touch /tmp/x) \\backslash; | & \r\nline2';

    const res = sendLocalOsNotification(
      { title: maliciousTitle, body: maliciousBody, subtitle: 'sub "quote"\nline' },
      {
        hasUI: true,
        env: {},
        platform: "darwin",
        runner,
      },
    );

    await res.done;
    assert.equal(res.dispatched, true);
    assert.equal(calls.length, 1);

    const { command, args } = calls[0]!;
    assert.equal(command, "osascript");

    const sepIdx = args.indexOf("--");
    assert.ok(sepIdx > 0, "osascript args must include `--` separator");

    const scriptArgs = args.slice(0, sepIdx);
    const payloadArgs = args.slice(sepIdx + 1);

    // Script code must be strictly static AppleScript referencing argv items — NEVER untrusted text!
    const joinedScript = scriptArgs.join(" ");
    assert.match(joinedScript, /on run argv/);
    assert.match(joinedScript, /item 1 of argv/);
    assert.match(joinedScript, /item 2 of argv/);
    assert.match(joinedScript, /item 3 of argv/);
    assert.equal(joinedScript.includes("whoami"), false);
    assert.equal(joinedScript.includes("PWNED"), false);
    assert.equal(joinedScript.includes("rm -rf"), false);

    // Untrusted text lives strictly in positional argv after `--`, with newlines/NUL/ANSI cleaned.
    assert.equal(payloadArgs.length, 3);
    for (const arg of payloadArgs) {
      assert.equal(arg.includes("\n"), false);
      assert.equal(arg.includes("\r"), false);
      assert.equal(arg.includes("\0"), false);
      assert.equal(arg.includes("\x1b"), false);
    }
    assert.ok(payloadArgs[0]!.includes("`whoami`"));
    assert.ok(payloadArgs[0]!.includes("$(id)"));
    assert.ok(payloadArgs[1]!.includes('"quoted"'));
    assert.ok(payloadArgs[1]!.includes("`echo PWNED`"));
    assert.ok(payloadArgs[1]!.includes("$(touch /tmp/x)"));
    assert.ok(payloadArgs[2]!.includes('sub "quote" line'));
  });

  it("passes Linux notify-send payloads strictly after `--` (blocks flag & shell injection)", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const runner: OsNotifyRunner = (command, args) => {
      calls.push({ command, args });
    };

    const res = sendLocalOsNotification(
      {
        title: "--urgency=critical `id` $(uname)",
        body: 'Completed "fast"\nwith \\slash & $(echo NO)',
      },
      {
        hasUI: true,
        env: {},
        platform: "linux",
        runner,
      },
    );

    await res.done;
    assert.equal(res.dispatched, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "notify-send");
    assert.equal(calls[0]!.args[0], "--");
    assert.equal(calls[0]!.args.length, 3);
    assert.equal(calls[0]!.args[1], "--urgency=critical `id` $(uname)");
    assert.equal(
      calls[0]!.args[2],
      'Completed "fast" with \\slash & $(echo NO)',
    );
  });

  it("silently no-ops when headless, in CI, disabled, subagent child, unsupported platform, or empty", () => {
    let called = 0;
    const runner: OsNotifyRunner = () => {
      called += 1;
    };

    const headless = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      { hasUI: false, env: {}, platform: "darwin", runner },
    );
    assert.equal(headless.dispatched, false);
    assert.equal(headless.skippedReason, "headless");

    const inCiTrue = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      { hasUI: true, env: { CI: "true" }, platform: "darwin", runner },
    );
    assert.equal(inCiTrue.dispatched, false);
    assert.equal(inCiTrue.skippedReason, "ci");

    const inCiOne = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      { hasUI: true, env: { CI: "1" }, platform: "linux", runner },
    );
    assert.equal(inCiOne.dispatched, false);
    assert.equal(inCiOne.skippedReason, "ci");

    assert.equal(isCiEnvironment({ CI: "false" }), false);
    assert.equal(isCiEnvironment({ CI: "0" }), false);
    assert.equal(isCiEnvironment({}), false);
    assert.equal(isCiEnvironment({ CI: "true" }), true);

    const disabledOpt = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      { hasUI: true, enabled: false, env: {}, platform: "darwin", runner },
    );
    assert.equal(disabledOpt.dispatched, false);
    assert.equal(disabledOpt.skippedReason, "disabled");

    const disabledEnv = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      {
        hasUI: true,
        env: { PI_SHERPA_NOTIFY: "off" },
        platform: "darwin",
        runner,
      },
    );
    assert.equal(disabledEnv.dispatched, false);
    assert.equal(disabledEnv.skippedReason, "disabled");

    const subagent = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      {
        hasUI: true,
        env: { PI_SUBAGENT_CHILD: "1" },
        platform: "darwin",
        runner,
      },
    );
    assert.equal(subagent.dispatched, false);
    assert.equal(subagent.skippedReason, "subagent_child");

    const unsupported = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      { hasUI: true, env: {}, platform: "win32", runner },
    );
    assert.equal(unsupported.dispatched, false);
    assert.equal(unsupported.skippedReason, "unsupported_platform");
    assert.equal(
      buildLocalOsNotificationCommand({ title: "Done", body: "Win" }, "win32"),
      null,
    );

    const empty = sendLocalOsNotification(
      { title: "  \n\t ", body: "\x1b[0m" },
      { hasUI: true, env: {}, platform: "darwin", runner },
    );
    assert.equal(empty.dispatched, false);
    assert.equal(empty.skippedReason, "empty_content");

    assert.equal(called, 0);
  });

  it("swallows sync throws and async ENOENT rejections from runner without leaking errors", async () => {
    const syncThrow = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      {
        hasUI: true,
        env: {},
        platform: "darwin",
        runner: () => {
          throw new Error("spawn ENOENT");
        },
      },
    );
    assert.equal(syncThrow.dispatched, false);
    assert.equal(syncThrow.skippedReason, "runner_error");
    await syncThrow.done;

    const asyncReject = sendLocalOsNotification(
      { title: "Done", body: "Win" },
      {
        hasUI: true,
        env: {},
        platform: "linux",
        runner: async () => {
          const err = new Error("notify-send not found") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      },
    );
    assert.equal(asyncReject.dispatched, true);
    await assert.doesNotReject(asyncReject.done);

    // sanitizeNotificationText length clamping check.
    const clipped = sanitizeNotificationText("a".repeat(50), 10);
    assert.equal(clipped.length, 10);
    assert.ok(clipped.endsWith("…"));
  });
});
