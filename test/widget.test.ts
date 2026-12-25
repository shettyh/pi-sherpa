import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { ControllerSnapshot } from "../src/controller.ts";
import {
  MAX_COLLAPSED_LINES,
  SHERPA_SHORTCUT_KEY,
  SHERPA_WIDGET_KEY,
  SherpaDetailOverlayComponent,
  SherpaWidget,
  SherpaWidgetController,
  buildSherpaInspectItems,
  formatAttemptStatusLabel,
  formatConfidenceInterval,
  formatDeltaPercent,
  formatMetricCompact,
  formatPValue,
  formatStateLabel,
  isSherpaRelatedPrompt,
  measureVisibleWidth,
  renderSherpaWidgetCollapsed,
  renderSparkline,
  shouldEnterSherpaWidgetOnTerminalInput,
  stripTerminalEscapes,
  type EditorLikeComponent,
  type MinimalWidgetThemeLike,
  type TuiWithFocusIntrospection,
} from "../src/extension/widget.ts";
import { createInitialSearchPolicyState } from "../src/search-policy.ts";
import {
  SherpaStore,
  type CheckpointRecord,
  type StoredAttemptRecord,
} from "../src/store.ts";
import {
  DEFAULT_RUN_BUDGET,
  type EvalContract,
  type PairedComparisonResult,
} from "../src/types.ts";

// ---------------------------------------------------------------------------
// Test Fixtures & Mock Pi TUI Harness
// ---------------------------------------------------------------------------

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
    reason: "Accepted: +29.40% (95% CI [+27.50%, +31.20%], p=0.03125)",
    ...overrides,
  };
}

function makeAttempt(
  overrides?: Partial<StoredAttemptRecord>,
): StoredAttemptRecord {
  return {
    id: 6,
    runId: "run-test-001",
    parentCheckpointSha: "1111111111111111111111111111111111111111",
    candidateSha: "2222222222222222222222222222222222222222",
    tier: "fast",
    hypothesis: {
      targetHotspot: "joinHashTable() bucket resize",
      singleMechanism: "pre-size hash join buckets from cardinality estimate",
      expectedDelta: "-15% to -30% latency",
      rationale: "avoids 4 full rehashes across 50k input rows",
    },
    status: "kept",
    comparison: makeComparison(),
    costUsd: 0.18,
    durationMs: 24_000,
    summary: "Pre-sized hash join buckets; -29.4% latency",
    createdAt: "2026-12-25T10:15:00.000Z",
    ...overrides,
  };
}

function makeCheckpoint(
  overrides?: Partial<CheckpointRecord>,
): CheckpointRecord {
  return {
    id: 2,
    runId: "run-test-001",
    attemptId: 6,
    commitSha: "2222222222222222222222222222222222222222",
    gitRef: "refs/sherpa/run-test-001/cp-6",
    metricValue: 100.4,
    relativeGain: 0.294,
    diagnostics: { parse: 28.2, plan: 14.1, join: 58.1 },
    diffSummary: "src/planner/join.ts | 18 +++++++---",
    isIncumbent: true,
    createdAt: "2026-12-25T10:15:30.000Z",
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<ControllerSnapshot>,
): ControllerSnapshot {
  const winner = makeCheckpoint();
  const winnerAttempt = makeAttempt();
  return {
    runId: "run-test-001",
    repoRoot: "/tmp/repo",
    goal: "query planner",
    status: "running",
    phase: "trying",
    baseBranch: "main",
    baseSha: "1111111111111111111111111111111111111111",
    incumbentSha: winner.commitSha,
    baselineMetric: 142.3,
    incumbentMetric: 100.4,
    relativeGainFromBaseline: 0.294,
    metricName: "latency",
    metricUnit: "ms",
    metricDirection: "lower",
    budget: { ...DEFAULT_RUN_BUDGET },
    usage: {
      elapsedMs: 120_000,
      spentUsd: 1.42,
      attemptsUsed: 9,
      consecutiveStalls: 0,
    },
    searchPolicy: createInitialSearchPolicyState(),
    activeAttempt: {
      attemptId: 9,
      tier: "fast",
      phase: "climber",
      hypothesisSummary: "pre-size hash join buckets",
    },
    latestWinner: winner,
    topCheckpoints: [winner],
    recentAttempts: [winnerAttempt],
    sparklineMetrics: [142.3, 134.0, 126.5, 118.2, 108.9, 100.4],
    pendingSteeringCount: 0,
    advisorStructuralBlockers: [],
    updatedAt: "2026-12-25T10:20:00.000Z",
    ...overrides,
  };
}

interface MockHarness {
  readonly ctx: ExtensionContext;
  readonly tui: TuiWithFocusIntrospection;
  readonly editor: EditorLikeComponent & {
    readonly receivedInputs: string[];
    autocompleteOpen: boolean;
  };
  readonly setWidgetCalls: Array<{
    key: string;
    mounted: boolean;
    placement?: string;
  }>;
  readonly terminalListeners: Set<TerminalInputHandler>;
  getMountedComponent(): Component | undefined;
  getFocused(): Component | null;
  setFocused(c: Component | null): void;
  setHasOverlay(v: boolean): void;
  getRenderCount(): number;
  dispatchTerminalInput(
    data: string,
  ): { consume?: boolean; data?: string } | undefined;
  getActiveOverlayComponent(): Component | undefined;
  closeActiveOverlayManually(): void;
}

function createMockHarness(opts?: {
  hasUI?: boolean;
  mode?: "tui" | "print";
  theme?: MinimalWidgetThemeLike;
}): MockHarness {
  const hasUI = opts?.hasUI ?? true;
  const mode = opts?.mode ?? "tui";
  let editorText = "";
  let focusedComponent: Component | null = null;
  let overlayFlag = false;
  let renderCount = 0;
  let mountedWidgetComponent: Component | undefined;
  let activeOverlayComponent: Component | undefined;
  let activeOverlayDone: (() => void) | undefined;

  const editor = {
    receivedInputs: [] as string[],
    autocompleteOpen: false,
    getText: () => editorText,
    setText: (next: string) => {
      editorText = next;
    },
    isShowingAutocomplete: () => editor.autocompleteOpen,
    handleInput: (data: string) => {
      editor.receivedInputs.push(data);
      editorText += data;
    },
    render: () => [editorText],
    invalidate: () => {},
  };
  focusedComponent = editor;

  const tui = {
    terminal: { rows: 24, columns: 100 },
    getFocusedComponent: () => focusedComponent,
    setFocus: (component: Component | null) => {
      focusedComponent = component;
    },
    hasOverlay: () => overlayFlag,
    requestRender: () => {
      renderCount += 1;
    },
  } as unknown as TuiWithFocusIntrospection;

  const setWidgetCalls: MockHarness["setWidgetCalls"] = [];
  const terminalListeners = new Set<TerminalInputHandler>();

  const ui = {
    setWidget: (
      key: string,
      content:
        | string[]
        | ((tuiArg: TUI, themeArg: unknown) => Component)
        | undefined,
      options?: { placement?: string },
    ) => {
      if (typeof content === "function") {
        mountedWidgetComponent = content(tui, opts?.theme);
        setWidgetCalls.push({
          key,
          mounted: true,
          placement: options?.placement,
        });
      } else if (content === undefined) {
        mountedWidgetComponent = undefined;
        setWidgetCalls.push({
          key,
          mounted: false,
          placement: options?.placement,
        });
      }
    },
    setStatus: () => {},
    onTerminalInput: (handler: TerminalInputHandler) => {
      terminalListeners.add(handler);
      return () => {
        terminalListeners.delete(handler);
      };
    },
    getEditorText: () => editorText,
    setEditorText: (next: string) => {
      editorText = next;
    },
    custom: async <T>(
      factory: (
        tuiArg: TUI,
        themeArg: unknown,
        kb: unknown,
        done: (res: T) => void,
      ) => Component,
      customOpts?: {
        overlay?: boolean;
        onHandle?: (handle: OverlayHandle) => void;
      },
    ): Promise<T> => {
      overlayFlag = true;
      return new Promise<T>((resolve) => {
        let settled = false;
        const done = (val: T) => {
          if (settled) return;
          settled = true;
          overlayFlag = false;
          activeOverlayComponent = undefined;
          activeOverlayDone = undefined;
          resolve(val);
        };
        activeOverlayDone = () => done(undefined as T);
        const comp = factory(tui, opts?.theme, {}, done);
        activeOverlayComponent = comp;
        customOpts?.onHandle?.({
          hide: () => done(undefined as T),
          setHidden: () => {},
          isHidden: () => !overlayFlag,
        } as unknown as OverlayHandle);
      });
    },
  };

  const ctx = {
    hasUI,
    mode,
    cwd: "/tmp/repo",
    ui,
  } as unknown as ExtensionContext;

  return {
    ctx,
    tui,
    editor,
    setWidgetCalls,
    terminalListeners,
    getMountedComponent: () => mountedWidgetComponent,
    getFocused: () => focusedComponent,
    setFocused: (c) => {
      focusedComponent = c;
    },
    setHasOverlay: (v) => {
      overlayFlag = v;
    },
    getRenderCount: () => renderCount,
    dispatchTerminalInput: (data) => {
      for (const listener of [...terminalListeners]) {
        const res = listener(data);
        if (res?.consume) return res;
      }
      return undefined;
    },
    getActiveOverlayComponent: () => activeOverlayComponent,
    closeActiveOverlayManually: () => activeOverlayDone?.(),
  };
}

// ---------------------------------------------------------------------------
// 1. Sparkline Tests
// ---------------------------------------------------------------------------

describe("renderSparkline", () => {
  it("handles empty, non-finite, single-point, and flat series cleanly", () => {
    assert.equal(renderSparkline([], "lower"), "");
    assert.equal(renderSparkline([], "higher"), "");
    assert.equal(renderSparkline([Number.NaN, Number.POSITIVE_INFINITY], "lower"), "");
    assert.equal(renderSparkline([142.3], "lower"), "▄");
    assert.equal(renderSparkline([142.3], "higher"), "▄");
    assert.equal(renderSparkline([100, 100, 100, 100], "lower"), "▄▄▄▄");
    assert.equal(renderSparkline([100, 100, 100], "higher"), "▄▄▄");
    assert.equal(renderSparkline([100, 90, 80], "lower", 0), "");
    assert.equal(renderSparkline([100, 90, 80], "lower", -2), "");
  });

  it("encodes improvement trajectory rising left-to-right for both lower and higher directions", () => {
    const blocks = "▁▂▃▄▅▆▇█";
    const blockIndices = (s: string) => [...s].map((ch) => blocks.indexOf(ch));

    // Lower is better: decreasing latency -> ascending bars (▁ -> █)
    const lowerImproved = renderSparkline([142, 130, 118, 100], "lower");
    const lowerIdx = blockIndices(lowerImproved);
    assert.equal(lowerImproved.length, 4);
    assert.equal(lowerIdx[0], 0);
    assert.equal(lowerIdx[lowerIdx.length - 1], 7);
    for (let i = 1; i < lowerIdx.length; i++) {
      assert.ok(lowerIdx[i]! >= lowerIdx[i - 1]!, `expected rising lower sparkline: ${lowerImproved}`);
    }

    // Higher is better: increasing throughput -> ascending bars (▁ -> █)
    const higherImproved = renderSparkline([100, 125, 160, 200], "higher");
    const higherIdx = blockIndices(higherImproved);
    assert.equal(higherImproved.length, 4);
    assert.equal(higherIdx[0], 0);
    assert.equal(higherIdx[higherIdx.length - 1], 7);
    for (let i = 1; i < higherIdx.length; i++) {
      assert.ok(higherIdx[i]! >= higherIdx[i - 1]!, `expected rising higher sparkline: ${higherImproved}`);
    }

    // Regressions fall left-to-right (█ -> ▁)
    const lowerRegressed = renderSparkline([100, 120, 140], "lower");
    assert.equal(lowerRegressed[0], "█");
    assert.equal(lowerRegressed[lowerRegressed.length - 1], "▁");

    const higherRegressed = renderSparkline([200, 150, 100], "higher");
    assert.equal(higherRegressed[0], "█");
    assert.equal(higherRegressed[higherRegressed.length - 1], "▁");
  });

  it("downsamples long series cleanly to maxWidth while preserving endpoints and trajectory", () => {
    const longSeries = Array.from({ length: 40 }, (_, i) => 200 - i * 3);
    const spark = renderSparkline(longSeries, "lower", 8);
    assert.equal(spark.length, 8);
    assert.equal(spark[0], "▁");
    assert.equal(spark[spark.length - 1], "█");

    const single = renderSparkline(longSeries, "lower", 1);
    assert.equal(single, "▄");

    // Works with negative numbers as well
    const negHigher = renderSparkline([-10, -5, -1], "higher");
    assert.equal(negHigher[0], "▁");
    assert.equal(negHigher[negHigher.length - 1], "█");
  });
});

// ---------------------------------------------------------------------------
// 2. Collapsed Render & Formatting Tests (Strictly <= 4 lines)
// ---------------------------------------------------------------------------

describe("renderSherpaWidgetCollapsed", () => {
  it("returns empty array for null snapshot or invalid widths", () => {
    assert.deepEqual(renderSherpaWidgetCollapsed(null), []);
    assert.deepEqual(renderSherpaWidgetCollapsed(makeSnapshot(), { width: 0 }), []);
    assert.deepEqual(renderSherpaWidgetCollapsed(makeSnapshot(), { width: -10 }), []);
    assert.deepEqual(renderSherpaWidgetCollapsed(makeSnapshot(), { width: Number.NaN }), []);
  });

  it("renders RFC-001 §3.3 3-line layout (header, state, winner with 95% CI & p-value)", () => {
    const snap = makeSnapshot();
    const lines = renderSherpaWidgetCollapsed(snap, { width: 120 });

    assert.equal(lines.length, 3);
    assert.ok(lines.length <= MAX_COLLAPSED_LINES);

    // Line 1: ▲ Sherpa (<goal>) · best <delta%> (<base> → <best>) <sparkline> · run N/M · $spent/$cap · Alt+S
    assert.match(lines[0]!, /^▲ Sherpa \(query planner\) · best -29\.4% \(142\.3ms → 100\.4ms\) [▁▂▃▄▅▆▇█]+ · run 9\/30 · \$1\.42\/\$5\.00 · Alt\+S$/);
    // Line 2: trying + run #9 [fast] + hypothesis
    assert.match(lines[1]!, /● trying\s+run #9 \[fast\]\s+pre-size hash join buckets/);
    // Line 3: winner + metric + delta% + 95% CI + p-value
    assert.match(lines[2]!, /✓ winner\s+run #6\s+100\.4ms \(-29\.4%, 95% CI \[-31\.2%, -27\.5%\], p=0\.031\)/);
  });

  it("formats higher-is-better delta and 95% CI with positive signs", () => {
    const higherCmp = makeComparison({
      medianA: 1000,
      medianB: 1350,
      relativeDelta: 0.35,
      ci95Low: 0.31,
      ci95High: 0.39,
      signFlipPValue: 0.0005,
    });
    const att = makeAttempt({ id: 4, comparison: higherCmp });
    const winner = makeCheckpoint({
      attemptId: 4,
      metricValue: 1350,
      relativeGain: 0.35,
    });
    const snap = makeSnapshot({
      goal: "JSON throughput",
      metricName: "throughput",
      metricUnit: "ops/s",
      metricDirection: "higher",
      baselineMetric: 1000,
      incumbentMetric: 1350,
      relativeGainFromBaseline: 0.35,
      latestWinner: winner,
      topCheckpoints: [winner],
      recentAttempts: [att],
      sparklineMetrics: [1000, 1150, 1350],
    });

    const lines = renderSherpaWidgetCollapsed(snap, { width: 130 });
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, /best \+35\.0% \(1000 ops\/s → 1350 ops\/s\)/);
    assert.match(lines[2]!, /1350 ops\/s \(\+35\.0%, 95% CI \[\+31\.0%, \+39\.0%\], p=<0\.001\)/);
  });

  it("never exceeds 4 collapsed lines and never overflows width across narrow & wide widths", () => {
    const blockedAttempt = makeAttempt({
      id: 9,
      status: "rejected_cheat",
      verifier: {
        verdict: "reject_cheat",
        reason: "Memoized output across benchmark seeds",
      },
    });
    const pausedWithWinnerAndBanner = makeSnapshot({
      goal: "Very long optimization goal description for a complex distributed query planner engine",
      status: "paused",
      phase: "paused",
      pauseReason: "budget_exhausted",
      activeAttempt: undefined,
      recentAttempts: [makeAttempt(), blockedAttempt],
    });

    const widths = [24, 32, 40, 50, 60, 72, 80, 100, 120, 180];
    for (const width of widths) {
      const lines = renderSherpaWidgetCollapsed(pausedWithWinnerAndBanner, { width });
      assert.ok(
        lines.length >= 1 && lines.length <= MAX_COLLAPSED_LINES,
        `width=${width} produced ${lines.length} lines (must be 1..4)`,
      );
      for (const line of lines) {
        const vw = measureVisibleWidth(line);
        assert.ok(
          vw <= width,
          `width=${width} line overflowed (${vw} cols): "${line}"`,
        );
      }
    }
  });

  it("omits winner line when no winner exists and renders optional Line 4 ONLY for alerts", () => {
    const noWinner = makeSnapshot({
      incumbentSha: "1111111111111111111111111111111111111111",
      incumbentMetric: 142.3,
      relativeGainFromBaseline: 0,
      latestWinner: undefined,
      topCheckpoints: [],
      recentAttempts: [],
      sparklineMetrics: [142.3],
    });
    const linesNoAlert = renderSherpaWidgetCollapsed(noWinner, { width: 110 });
    assert.equal(linesNoAlert.length, 2);
    assert.doesNotMatch(linesNoAlert.join("\n"), /✓ winner/);

    // Anti-cheat alert adds optional attention line (still <= 4)
    const cheatSnap = makeSnapshot({
      recentAttempts: [
        makeAttempt({ id: 6, status: "kept" }),
        makeAttempt({
          id: 9,
          status: "rejected_cheat",
          verifier: {
            verdict: "reject_cheat",
            reason: "cached seed output",
          },
        }),
      ],
    });
    const linesWithAlert = renderSherpaWidgetCollapsed(cheatSnap, { width: 120 });
    assert.equal(linesWithAlert.length, 4);
    assert.match(linesWithAlert[3]!, /⚠ anti-cheat blocked run #9: cached seed output/);

    // Failed run shows error attention banner
    const failedSnap = makeSnapshot({
      status: "failed",
      phase: "failed",
      activeAttempt: undefined,
      finishReason: "worktree git reset failed",
    });
    const linesFailed = renderSherpaWidgetCollapsed(failedSnap, { width: 120 });
    assert.equal(linesFailed.length, 4);
    assert.match(linesFailed[1]!, /✗ failed/);
    assert.match(linesFailed[3]!, /✗ error: worktree git reset failed/);
  });

  it("renders all plain-engineering states cleanly and sanitizes ANSI escapes", () => {
    assert.equal(
      formatStateLabel(makeSnapshot({ phase: "trying" })),
      "trying",
    );
    assert.equal(
      formatStateLabel(makeSnapshot({ phase: "verifying" })),
      "verifying",
    );
    assert.equal(
      formatStateLabel(makeSnapshot({ phase: "waiting_for_quiet_cpu" })),
      "waiting for quiet CPU",
    );
    assert.equal(
      formatStateLabel(makeSnapshot({ status: "paused", phase: "paused" })),
      "paused",
    );
    assert.equal(
      formatStateLabel(makeSnapshot({ status: "completed", phase: "completed" })),
      "completed",
    );
    assert.equal(
      formatStateLabel(makeSnapshot({ status: "stopped", phase: "stopped" })),
      "stopped",
    );

    // Ledger status labels
    assert.equal(formatAttemptStatusLabel("running"), "trying");
    assert.equal(formatAttemptStatusLabel("evaluating"), "verifying");
    assert.equal(formatAttemptStatusLabel("kept"), "kept");
    assert.equal(formatAttemptStatusLabel("discarded"), "reverted");
    assert.equal(formatAttemptStatusLabel("failed"), "failed");
    assert.equal(formatAttemptStatusLabel("rejected_cheat"), "blocked");

    // Verifying and quiet CPU lines render plain labels
    const quietLines = renderSherpaWidgetCollapsed(
      makeSnapshot({
        phase: "waiting_for_quiet_cpu",
        activeAttempt: {
          attemptId: 9,
          tier: "deep",
          phase: "quiet_cpu",
          hypothesisSummary: "wait for load < 25%",
        },
      }),
      { width: 120 },
    );
    assert.match(quietLines[1]!, /waiting for quiet CPU/);

    // ANSI escape injection in goal/hypothesis is stripped cleanly
    const dirtySnap = makeSnapshot({
      goal: "\x1b[31mspoof\x1b[0m\x1b]0;evil-title\x07planner",
      activeAttempt: {
        attemptId: 9,
        tier: "fast",
        phase: "climber",
        hypothesisSummary: "\x1b[2Jclean hypothesis",
      },
    });
    const cleanLines = renderSherpaWidgetCollapsed(dirtySnap, { width: 120 });
    for (const line of cleanLines) {
      assert.equal(line.includes("\x1b"), false);
    }
    assert.match(cleanLines[0]!, /Sherpa \(spoofplanner\)/);
    assert.match(cleanLines[1]!, /clean hypothesis/);

    // Formatting utilities sanity
    assert.equal(formatMetricCompact(142, "ms"), "142ms");
    assert.equal(formatMetricCompact(100.4, "ms"), "100.4ms");
    assert.equal(formatMetricCompact(1250, "ops/s"), "1250 ops/s");
    assert.equal(formatDeltaPercent(0.294, "lower"), "-29.4%");
    assert.equal(formatDeltaPercent(0.294, "higher"), "+29.4%");
    assert.equal(formatPValue(0.03125), "0.031");
    assert.equal(formatPValue(0.0001), "<0.001");
    assert.equal(
      formatConfidenceInterval(makeComparison(), "lower"),
      "95% CI [-31.2%, -27.5%]",
    );
    assert.equal(stripTerminalEscapes("\x1b[32mhi\x1b[0m"), "hi");

    // Theme stub resilience (including throwing fg)
    const flakyTheme: MinimalWidgetThemeLike = {
      fg(token, text) {
        if (token === "borderMuted") throw new Error("unsupported token");
        return `<${token}>${text}</${token}>`;
      },
      bold(text) {
        return `*${text}*`;
      },
    };
    const themed = renderSherpaWidgetCollapsed(makeSnapshot(), {
      width: 120,
      theme: flakyTheme,
    });
    assert.equal(themed.length, 3);
    assert.match(themed[0]!, /\*Sherpa \(query planner\)\*/);
  });
});

// ---------------------------------------------------------------------------
// 3. Coexistence Guards (pi-troop, alt+s / ß, NO alt+down, aggressive dismiss)
// ---------------------------------------------------------------------------

describe("pi-troop coexistence & keyboard shortcut guards", () => {
  it("registers ONLY alt+s and NEVER binds alt+down", () => {
    const controller = new SherpaWidgetController();
    const registered: string[] = [];
    const fakePi = {
      registerShortcut(shortcut: string) {
        registered.push(shortcut);
      },
    } as unknown as Pick<ExtensionAPI, "registerShortcut">;

    controller.registerShortcuts(fakePi);
    assert.deepEqual(registered, [SHERPA_SHORTCUT_KEY]);
    assert.equal(registered.includes("alt+down"), false);
  });

  it("rejects alt+down in shouldEnterSherpaWidgetOnTerminalInput even when mounted and editor is empty", () => {
    const harness = createMockHarness();
    const base = {
      widgetMounted: true,
      hasSelectableRows: true,
      hasOverlay: false,
      widgetFocused: false,
      editorText: "",
      focusedComponent: harness.editor,
    };

    assert.equal(
      shouldEnterSherpaWidgetOnTerminalInput({ ...base, data: "\x1b[1;3B" }),
      false,
    );
    assert.equal(
      shouldEnterSherpaWidgetOnTerminalInput({ ...base, data: "\x1b\x1b[B" }),
      false,
    );
    // Normal down arrow and macOS Option+S (`ß`) are accepted when all guards pass
    assert.equal(
      shouldEnterSherpaWidgetOnTerminalInput({ ...base, data: "\x1b[B" }),
      true,
    );
    assert.equal(
      shouldEnterSherpaWidgetOnTerminalInput({ ...base, data: "ß" }),
      true,
    );
  });

  it("accepts macOS Option+S (ß) ONLY when widget is mounted AND editor is empty; passes through otherwise", () => {
    const harness = createMockHarness();
    const controller = new SherpaWidgetController();

    // 1. Attached, NOT mounted -> `ß` and `↓` MUST pass through (undefined)
    controller.attachTerminalInput(harness.ctx);
    assert.equal(controller.isMounted(), false);
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    assert.equal(harness.dispatchTerminalInput("\x1b[B"), undefined);

    // 2. Mount active run under key "pi-sherpa" with belowEditor placement
    controller.update(makeSnapshot(), harness.ctx);
    assert.equal(controller.isMounted(), true);
    assert.deepEqual(harness.setWidgetCalls[0], {
      key: SHERPA_WIDGET_KEY,
      mounted: true,
      placement: "belowEditor",
    });

    // 3. Editor non-empty (e.g. typing German "Straße") -> `ß` MUST pass through!
    harness.editor.setText("Stra");
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    assert.equal(harness.dispatchTerminalInput("\x1b[B"), undefined);
    assert.equal(controller.isFocused(), false);

    // 4. Autocomplete open on empty editor -> MUST pass through!
    harness.editor.setText("");
    harness.editor.autocompleteOpen = true;
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    assert.equal(harness.dispatchTerminalInput("\x1b[B"), undefined);
    harness.editor.autocompleteOpen = false;

    // 5. Overlay open -> MUST pass through!
    harness.setHasOverlay(true);
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    harness.setHasOverlay(false);

    // 6. Focused component is not main editor -> MUST pass through!
    const modalDialog: Component = { render: () => ["dialog"], invalidate() {} };
    harness.setFocused(modalDialog);
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    harness.setFocused(harness.editor);

    // 7. Mounted + empty editor + main editor focused -> `ß` IS consumed and focuses widget!
    const consumed = harness.dispatchTerminalInput("ß");
    assert.deepEqual(consumed, { consume: true });
    assert.equal(controller.isFocused(), true);
    assert.equal(harness.getFocused(), controller.getWidget());

    // 8. Pressing `ß` while focused returns cleanly to editor WITHOUT inserting `ß`
    controller.getWidget().handleInput("ß");
    assert.equal(controller.isFocused(), false);
    assert.equal(harness.getFocused(), harness.editor);
    assert.equal(harness.editor.getText(), "");

    // 9. Dismiss unmounts aggressively -> `ß` and `↓` MUST pass through again!
    controller.dismiss(harness.ctx);
    assert.equal(controller.isMounted(), false);
    assert.equal(harness.terminalListeners.size, 0);
    assert.equal(harness.dispatchTerminalInput("ß"), undefined);
    assert.equal(harness.dispatchTerminalInput("\x1b[B"), undefined);
  });

  it("unmounts finished widget on unrelated prompt via clearIfIdle so ↓ is never starved for pi-troop", () => {
    const harness = createMockHarness();
    const controller = new SherpaWidgetController();

    // Active run: clearIfIdle MUST NOT dismiss even on unrelated prompt
    controller.update(makeSnapshot({ status: "running", phase: "trying" }), harness.ctx);
    assert.equal(controller.isIdle(), false);
    assert.equal(controller.clearIfIdle(harness.ctx, "fix the login CSS"), false);
    assert.equal(controller.isMounted(), true);

    // Finished run: Sherpa follow-up keeps it warm briefly
    controller.update(
      makeSnapshot({
        status: "completed",
        phase: "completed",
        activeAttempt: undefined,
      }),
      harness.ctx,
    );
    assert.equal(controller.isIdle(), true);
    assert.equal(isSherpaRelatedPrompt("land + keep bench"), true);
    assert.equal(isSherpaRelatedPrompt("fix the login CSS"), false);
    assert.equal(controller.clearIfIdle(harness.ctx, "land + keep bench"), false);
    assert.equal(controller.isMounted(), true);

    // Unrelated user prompt immediately unmounts widget and releases ↓
    assert.equal(controller.clearIfIdle(harness.ctx, "fix the login CSS"), true);
    assert.equal(controller.isMounted(), false);
    assert.equal(harness.getMountedComponent(), undefined);
    assert.equal(harness.dispatchTerminalInput("\x1b[B"), undefined);

    // Calling clearIfIdle without promptText unconditionally clears terminal runs
    controller.update(
      makeSnapshot({ status: "stopped", phase: "stopped", activeAttempt: undefined }),
      harness.ctx,
    );
    assert.equal(controller.isMounted(), true);
    assert.equal(controller.clearIfIdle(harness.ctx), true);
    assert.equal(controller.isMounted(), false);
  });
});

// ---------------------------------------------------------------------------
// 4. SQLite Hydration on `/reload`
// ---------------------------------------------------------------------------

describe("SQLite snapshot hydration on /reload", () => {
  it("immediately renders persisted run state, sparkline, winner stats, and inspectable details without empty placeholders", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-sherpa-widget-"));
    try {
      const contract: EvalContract = {
        evalCommand: "node bench.mjs",
        fullTestCommand: "npm test",
        metric: {
          name: "latency",
          unit: "ms",
          direction: "lower",
          kind: "hardware_sensitive",
          extract: "metric_line",
        },
        oracle: { mode: "exact-hash" },
        editablePaths: ["src/**"],
        lockedPaths: ["test/**"],
        lockedFileHashes: {},
        cacheAllowlist: ["node_modules"],
        guardrails: {},
      };

      const store = new SherpaStore(tmpDir, "run-reload-1");
      store.createRun({
        goal: "SQLite parser speed",
        baseBranch: "main",
        baseSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        baselineMetric: 200,
        status: "running",
        contract,
        calibration: {
          samples: [200, 199, 201, 200, 200],
          median: 200,
          mad: 0.5,
          cv: 0.005,
          trialDurationMs: 600,
        },
      });
      store.recordCheckpoint({
        attemptId: 0,
        commitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        gitRef: "refs/sherpa/run-reload-1/base",
        metricValue: 200,
        relativeGain: 0,
        isIncumbent: true,
      });

      // Attempt 1: kept runner-up
      const att1 = store.createAttempt({
        parentCheckpointSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        tier: "fast",
      });
      store.completeAttempt(att1.id, {
        status: "kept",
        candidateSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        hypothesis: {
          targetHotspot: "tokenize()",
          singleMechanism: "avoid per-token regex allocations",
          expectedDelta: "-15%",
          rationale: "ASCII charCode fast path",
        },
        comparison: makeComparison({
          medianA: 200,
          medianB: 170,
          relativeDelta: 0.15,
          ci95Low: 0.12,
          ci95High: 0.18,
          signFlipPValue: 0.03125,
        }),
        costUsd: 0.15,
        durationMs: 18_000,
        summary: "ASCII fast path -15%",
      });
      store.recordCheckpoint({
        attemptId: att1.id,
        commitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        gitRef: "refs/sherpa/run-reload-1/cp-1",
        metricValue: 170,
        relativeGain: 0.15,
        diffSummary: "src/lexer.ts | 22 ++++++++---",
        isIncumbent: true,
      });

      // Attempt 2: discarded regression
      const att2 = store.createAttempt({
        parentCheckpointSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        tier: "fast",
      });
      store.completeAttempt(att2.id, {
        status: "discarded",
        failureType: "valid_regression",
        hypothesis: {
          targetHotspot: "parseExpr()",
          singleMechanism: "flatten AST nodes into typed array",
          expectedDelta: "-10%",
          rationale: "reduce GC pressure",
        },
        costUsd: 0.12,
        durationMs: 15_000,
        summary: "Reverted: 3% slower due to indirection",
      });

      // Attempt 3: kept winner
      const att3 = store.createAttempt({
        parentCheckpointSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        tier: "deep",
      });
      store.completeAttempt(att3.id, {
        status: "kept",
        candidateSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
        hypothesis: {
          targetHotspot: "scanString()",
          singleMechanism: "SIMD-friendly indexOf quote scan",
          expectedDelta: "-25%",
          rationale: "jumps directly to next quote or backslash",
        },
        comparison: makeComparison({
          medianA: 170,
          medianB: 130,
          relativeDelta: 0.235,
          ci95Low: 0.21,
          ci95High: 0.26,
          signFlipPValue: 0.03125,
        }),
        costUsd: 0.31,
        durationMs: 32_000,
        summary: "indexOf quote scan -35% vs baseline",
      });
      store.recordCheckpoint({
        attemptId: att3.id,
        commitSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
        gitRef: "refs/sherpa/run-reload-1/cp-3",
        metricValue: 130,
        relativeGain: 0.35,
        diagnostics: { lex: 55, parse: 75 },
        diffSummary: "src/lexer.ts | 34 ++++++++++++----",
        isIncumbent: true,
      });
      store.recordProgress({ deltaUsd: 0.58, deltaElapsedMs: 65_000 });

      const persistedAttempts = store.listAttempts();
      const persistedCheckpoints = store.listCheckpoints();
      store.close();

      // Simulate fresh /reload snapshot with sparse topCheckpoints/sparklineMetrics
      const sparseSnap = makeSnapshot({
        runId: "run-reload-1",
        goal: "SQLite parser speed",
        baseSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        incumbentSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
        baselineMetric: 200,
        incumbentMetric: 130,
        relativeGainFromBaseline: 0.35,
        usage: {
          elapsedMs: 65_000,
          spentUsd: 0.58,
          attemptsUsed: 3,
          consecutiveStalls: 0,
        },
        activeAttempt: undefined,
        latestWinner: undefined,
        topCheckpoints: [],
        recentAttempts: [],
        sparklineMetrics: [200],
      });

      const harness = createMockHarness();
      const controller = new SherpaWidgetController();
      controller.hydrateFromSnapshot(
        sparseSnap,
        persistedAttempts,
        persistedCheckpoints,
        harness.ctx,
      );

      assert.equal(controller.isMounted(), true);

      // Collapsed view immediately renders sparkline (3 points: 200 -> 170 -> 130) & winner CI
      const collapsed = controller.renderCollapsed(130);
      assert.equal(collapsed.length, 3);
      assert.match(collapsed[0]!, /SQLite parser speed/);
      assert.match(collapsed[0]!, /best -35\.0% \(200ms → 130ms\) ▁[▂▃▄▅▆]█/);
      assert.match(collapsed[2]!, /✓ winner\s+run #3\s+130ms \(-35\.0%, 95% CI \[-26\.0%, -21\.0%\], p=0\.031\)/);

      // Inspectable items include winner, runner-up, and ledger attempts (kept + reverted)
      const items = controller.getInspectItems();
      assert.ok(items.some((i) => i.id === "checkpoint:3" && /winner/.test(i.label)));
      assert.ok(items.some((i) => i.id === "checkpoint:1" && /runner-up/.test(i.label)));
      assert.ok(items.some((i) => i.id === "attempt:2" && /reverted/.test(i.label)));

      // Detail overlay renders full persisted hypothesis, diff, diagnostics & stats (no empty placeholder)
      const overlay = new SherpaDetailOverlayComponent({
        initialItemId: "checkpoint:3",
        getItems: () => controller.getInspectItems(),
        getSnapshot: () => controller.getSnapshot(),
        getAttempts: () => controller.getAttempts(),
        getCheckpoints: () => controller.getCheckpoints(),
        getStreamEntries: (id) => controller.getStreamEntries(id),
        onClose: () => {},
      });
      const overlayText = overlay.render(100).join("\n");
      assert.match(overlayText, /Winner Checkpoint · run #3/);
      assert.match(overlayText, /SIMD-friendly indexOf quote scan/);
      assert.match(overlayText, /src\/lexer\.ts \| 34/);
      assert.match(overlayText, /parse=75ms · lex=55ms/);
      assert.match(overlayText, /Paired A\/B:/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Keyboard Navigation, Focus Return, Live Stream & Steering Overlay
// ---------------------------------------------------------------------------

describe("interactive keyboard navigation, detail overlay & steering", () => {
  it("returns focus cleanly on Esc, ↑ at row 0, and forwards normal characters without dropping keystrokes", () => {
    const harness = createMockHarness();
    const controller = new SherpaWidgetController();
    const snap = makeSnapshot({
      recentAttempts: [
        makeAttempt({ id: 5, status: "discarded", summary: "slower" }),
        makeAttempt({ id: 6, status: "kept" }),
      ],
    });
    controller.update(snap, harness.ctx);

    // Focus via Alt+S shortcut
    assert.equal(controller.focusFromShortcut(harness.ctx), true);
    assert.equal(controller.isFocused(), true);
    assert.equal(harness.getFocused(), controller.getWidget());

    const widget = controller.getWidget();
    const expandedLines = widget.render(100);
    assert.ok(expandedLines.length > 3);
    assert.match(expandedLines.join("\n"), /▸/);

    // Navigate down then back up
    assert.equal(widget.getSelectedIndex(), 0);
    widget.handleInput("\x1b[B"); // down
    assert.equal(widget.getSelectedIndex(), 1);
    widget.handleInput("\x1b[A"); // up -> row 0
    assert.equal(widget.getSelectedIndex(), 0);

    // ↑ at row 0 returns focus cleanly to editor
    widget.handleInput("\x1b[A");
    assert.equal(controller.isFocused(), false);
    assert.equal(harness.getFocused(), harness.editor);

    // Re-enter via ↓ on empty editor, then press Esc -> returns to editor
    assert.deepEqual(harness.dispatchTerminalInput("\x1b[B"), { consume: true });
    assert.equal(controller.isFocused(), true);
    widget.handleInput("\x1b");
    assert.equal(controller.isFocused(), false);
    assert.equal(harness.getFocused(), harness.editor);

    // Re-enter via Alt+S, then type normal characters ('j', 'f', '/') -> focus returns & keystroke forwarded!
    for (const ch of ["j", "f", "/"]) {
      harness.editor.setText("");
      harness.editor.receivedInputs.length = 0;
      assert.equal(controller.focusFromShortcut(harness.ctx), true);
      widget.handleInput(ch);
      assert.equal(controller.isFocused(), false);
      assert.equal(harness.getFocused(), harness.editor);
      assert.deepEqual(harness.editor.receivedInputs, [ch]);
      assert.equal(harness.editor.getText(), ch);
    }

    // Alt+S toggles back out if already focused
    harness.editor.setText("");
    assert.equal(controller.focusFromShortcut(harness.ctx), true);
    assert.equal(controller.isFocused(), true);
    assert.equal(controller.focusFromShortcut(harness.ctx), true);
    assert.equal(controller.isFocused(), false);
    assert.equal(harness.getFocused(), harness.editor);
  });

  it("opens detail/stream overlay on Enter, supports ↑/↓/PgUp/PgDn, Esc, /back, and forwards steering when active", async () => {
    const harness = createMockHarness();
    const steeredMessages: string[] = [];
    const controller = new SherpaWidgetController({
      onSteer: async (msg) => {
        steeredMessages.push(msg);
        return { ok: true, detail: "queued for next attempt" };
      },
      getNowMs: () => Date.parse("2026-12-25T10:21:00.000Z"),
    });

    const snap = makeSnapshot({
      activeAttempt: {
        attemptId: 9,
        tier: "fast",
        phase: "climber",
        hypothesisSummary: "pre-size hash join buckets",
        lastSubagentUpdate: {
          role: "sherpa-climber",
          requestId: "req-9",
          currentTool: "edit",
          currentAction: "editing src/planner/join.ts",
          timestampMs: Date.parse("2026-12-25T10:20:01.000Z"),
        },
      },
      recentAttempts: [
        makeAttempt({ id: 5, status: "failed", summary: "compile error" }),
        makeAttempt({ id: 6, status: "kept" }),
      ],
    });
    controller.update(snap, harness.ctx);

    // Emit additional live stream lines so body is tall enough to scroll
    for (let i = 0; i < 30; i++) {
      controller.recordSubagentUpdate(
        {
          role: "sherpa-climber",
          requestId: "req-9",
          currentAction: `benchmark step #${i + 1}: running micro-check`,
          timestampMs: Date.parse("2026-12-25T10:20:02.000Z") + i * 1000,
        },
        9,
      );
    }

    // Focus widget and press Enter on row 0 (live stream)
    assert.equal(controller.focusFromShortcut(harness.ctx), true);
    controller.getWidget().handleInput("\r");

    // Wait a tick for async openDetailOverlay to mount overlay component
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.isOverlayOpen(), true);

    const overlay = harness.getActiveOverlayComponent() as SherpaDetailOverlayComponent;
    assert.ok(overlay instanceof SherpaDetailOverlayComponent);

    const initialRender = overlay.render(96);
    // Header border displays active live item; body auto-follows end to latest stream line
    assert.match(initialRender[0]!, /live\s+run #9 \[fast\] · trying/);
    assert.ok(initialRender.some((l) => /benchmark step #30/.test(l)));

    // Scroll up with ↑ and PgUp, jump to Home (shows Live Stream header), then End / PgDn
    const scrollAtBottom = overlay.getScrollTop();
    assert.ok(scrollAtBottom > 0, `expected scrollable stream (scrollTop=${scrollAtBottom})`);

    overlay.handleInput("\x1b[A"); // up
    assert.equal(overlay.getScrollTop(), scrollAtBottom - 1);

    overlay.handleInput("\x1b[5~"); // PgUp
    const afterPgUp = overlay.getScrollTop();
    assert.ok(afterPgUp < scrollAtBottom - 1);

    overlay.handleInput("\x1b[H"); // Home -> jumps to top of body
    assert.equal(overlay.getScrollTop(), 0);
    assert.ok(overlay.render(96).some((l) => /Live Stream · run #9/.test(l)));

    overlay.handleInput("\x1b[6~"); // PgDn -> moves down from top
    assert.ok(overlay.getScrollTop() > 0);

    overlay.handleInput("\x1b[F"); // End -> jumps back to bottom
    assert.equal(overlay.getScrollTop(), scrollAtBottom);

    // Cycle to next item (winner checkpoint) with → and back with ←
    overlay.handleInput("\x1b[C");
    assert.equal(overlay.getCurrentItemId(), "checkpoint:6");
    assert.ok(overlay.render(96).some((l) => /Winner Checkpoint · run #6/.test(l)));
    overlay.handleInput("\x1b[D");
    assert.equal(overlay.getCurrentItemId(), "live:9");

    // Type a steering line and press Enter -> forwards to onSteer(msg)!
    const steerText = "focus on allocations, keep public types unchanged";
    for (const ch of steerText) {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(steeredMessages, [steerText]);
    assert.match(overlay.getStatusNotice() ?? "", /Steer queued/);
    assert.ok(
      controller.getStreamEntries(9).some((e) => e.kind === "steer" && e.text.includes(steerText)),
    );

    // Close overlay via `/back` + Enter
    for (const ch of "/back") {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    await new Promise((r) => setImmediate(r));

    assert.equal(controller.isOverlayOpen(), false);
    assert.equal(harness.getFocused(), harness.editor);

    // Re-open overlay and close via Esc
    const openPromise = controller.openDetailOverlay(harness.ctx, "attempt:5");
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.isOverlayOpen(), true);
    const secondOverlay = harness.getActiveOverlayComponent() as SherpaDetailOverlayComponent;
    secondOverlay.handleInput("\x1b"); // Esc
    const opened = await openPromise;
    assert.equal(opened, true);
    assert.equal(controller.isOverlayOpen(), false);
    assert.equal(harness.getFocused(), harness.editor);
  });

  it("blocks steering in detail overlay when run is terminal (read-only)", async () => {
    let steerCalls = 0;
    const completedSnap = makeSnapshot({
      status: "completed",
      phase: "completed",
      activeAttempt: undefined,
    });
    const items = buildSherpaInspectItems(
      completedSnap,
      completedSnap.recentAttempts,
      completedSnap.topCheckpoints,
    );
    let closed = false;
    const overlay = new SherpaDetailOverlayComponent({
      initialItemId: items[0]!.id,
      getItems: () => items,
      getSnapshot: () => completedSnap,
      getAttempts: () => completedSnap.recentAttempts,
      getCheckpoints: () => completedSnap.topCheckpoints,
      getStreamEntries: () => [],
      onSteer: () => {
        steerCalls += 1;
      },
      onClose: () => {
        closed = true;
      },
    });

    overlay.render(90);
    for (const ch of "try another idea") {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    await new Promise((r) => setImmediate(r));

    assert.equal(steerCalls, 0);
    assert.match(overlay.getStatusNotice() ?? "", /Read-only/);
    assert.equal(closed, false);

    // Esc still closes cleanly
    overlay.handleInput("\x1b");
    assert.equal(closed, true);
  });

  it("supports mouse click to expand/collapse header and open item once without double-firing on press+click", () => {
    const selected: string[] = [];
    const widget = new SherpaWidget({
      onSelectItem: (item) => selected.push(item.id),
    });
    widget.update({ snapshot: makeSnapshot() });
    widget.render(100);

    const makeMouse = (type: "press" | "click", y: number) =>
      ({
        type,
        button: "left",
        x: 5,
        y,
        screenX: 5,
        screenY: y,
        width: 100,
        height: 4,
        shift: false,
        alt: false,
        ctrl: false,
      }) as unknown as Parameters<SherpaWidget["handleMouse"]>[0];

    // Press on header consumes without toggling yet; click expands
    assert.deepEqual(widget.handleMouse(makeMouse("press", 0)), {
      handled: true,
      render: false,
    });
    assert.equal(widget.focused, false);

    assert.deepEqual(widget.handleMouse(makeMouse("click", 0)), {
      handled: true,
      focus: true,
      render: true,
    });
    assert.equal(widget.focused, true);

    // Render expanded rows and click first item (row index 1)
    widget.render(100);
    widget.handleMouse(makeMouse("press", 1));
    assert.equal(selected.length, 0);

    widget.handleMouse(makeMouse("click", 1));
    assert.deepEqual(selected, ["live:9"]);
  });

  it("handles headless contexts safely without mounting or throwing, and scrolls long expanded lists", async () => {
    const headless = createMockHarness({ hasUI: false, mode: "print" });
    const controller = new SherpaWidgetController();
    controller.attachTerminalInput(headless.ctx);
    controller.update(makeSnapshot(), headless.ctx);

    assert.equal(controller.isMounted(), false);
    assert.equal(headless.setWidgetCalls.length, 0);
    assert.equal(controller.focusFromShortcut(headless.ctx), false);
    assert.equal(await controller.openDetailOverlay(headless.ctx), false);

    // Long attempt list scrolls with overflow indicators in expanded SherpaWidget
    const manyAttempts = Array.from({ length: 14 }, (_, idx) =>
      makeAttempt({
        id: idx + 1,
        status: idx % 3 === 0 ? "kept" : idx % 3 === 1 ? "discarded" : "failed",
        summary: `attempt summary #${idx + 1}`,
      }),
    );
    const widget = new SherpaWidget();
    widget.update({
      snapshot: makeSnapshot({
        activeAttempt: undefined,
        recentAttempts: manyAttempts,
      }),
      attempts: manyAttempts,
    });
    widget.enterFocus(0);
    const topView = widget.render(100).join("\n");
    assert.match(topView, /↓ \d+ more below/);

    widget.handleInput("\x1b[F"); // End -> jumps to bottom
    const bottomView = widget.render(100).join("\n");
    assert.match(bottomView, /↑ \d+ more above/);

    widget.handleInput("\x1b[H"); // Home -> jumps back to top
    assert.equal(widget.getSelectedIndex(), 0);
  });

  it("updates superseded winner to runner-up and removes rolled-back checkpoints from inspect items & sparkline", () => {
    const harness = createMockHarness();
    const controller = new SherpaWidgetController();

    const baseSha = "1111111111111111111111111111111111111111";
    const cp1Sha = "2222222222222222222222222222222222222222";
    const cp3Sha = "3333333333333333333333333333333333333333";
    const cp4CheatSha = "4444444444444444444444444444444444444444";

    const cp1Initial = makeCheckpoint({
      id: 1,
      attemptId: 1,
      commitSha: cp1Sha,
      gitRef: "refs/sherpa/run-test-001/cp-1",
      metricValue: 120,
      relativeGain: 0.15,
      isIncumbent: true,
    });
    const att1 = makeAttempt({
      id: 1,
      candidateSha: cp1Sha,
      status: "kept",
      comparison: makeComparison({ medianA: 142, medianB: 120, relativeDelta: 0.15 }),
    });

    // 1. Attempt #1 is initial winner
    controller.update(
      makeSnapshot({
        baseSha,
        incumbentSha: cp1Sha,
        baselineMetric: 142,
        incumbentMetric: 120,
        relativeGainFromBaseline: 0.15,
        latestWinner: cp1Initial,
        topCheckpoints: [cp1Initial],
        recentAttempts: [att1],
        sparklineMetrics: [142, 120],
      }),
      harness.ctx,
    );

    // 2. Attempt #3 supersedes Attempt #1 -> cp1 becomes runner-up (isIncumbent: false)
    const cp1Demoted: CheckpointRecord = { ...cp1Initial, isIncumbent: false };
    const cp3Winner = makeCheckpoint({
      id: 3,
      attemptId: 3,
      commitSha: cp3Sha,
      gitRef: "refs/sherpa/run-test-001/cp-3",
      metricValue: 100,
      relativeGain: 0.296,
      isIncumbent: true,
    });
    const att3 = makeAttempt({
      id: 3,
      candidateSha: cp3Sha,
      status: "kept",
      comparison: makeComparison({ medianA: 120, medianB: 100, relativeDelta: 0.167 }),
    });

    controller.update(
      makeSnapshot({
        baseSha,
        incumbentSha: cp3Sha,
        baselineMetric: 142,
        incumbentMetric: 100,
        relativeGainFromBaseline: 0.296,
        latestWinner: cp3Winner,
        topCheckpoints: [cp3Winner, cp1Demoted],
        recentAttempts: [att1, att3],
        sparklineMetrics: [142, 120, 100],
      }),
      harness.ctx,
    );

    // Verify cp1 is now labeled Runner-up Checkpoint (NOT Winner Checkpoint) in overlay & inspect items
    const itemsAfterPromotion = controller.getInspectItems();
    const cp1Item = itemsAfterPromotion.find((i) => i.id === "checkpoint:1");
    const cp3Item = itemsAfterPromotion.find((i) => i.id === "checkpoint:3");
    assert.ok(cp1Item && /runner-up/.test(cp1Item.label));
    assert.ok(cp3Item && /winner/.test(cp3Item.label));

    const demotedOverlay = new SherpaDetailOverlayComponent({
      initialItemId: "checkpoint:1",
      getItems: () => controller.getInspectItems(),
      getSnapshot: () => controller.getSnapshot(),
      getAttempts: () => controller.getAttempts(),
      getCheckpoints: () => controller.getCheckpoints(),
      getStreamEntries: (id) => controller.getStreamEntries(id),
      onClose: () => {},
    });
    const demotedText = demotedOverlay.render(100).join("\n");
    assert.match(demotedText, /Runner-up Checkpoint · run #1/);
    assert.doesNotMatch(demotedText, /Winner Checkpoint · run #1/);

    const winnerOverlay = new SherpaDetailOverlayComponent({
      initialItemId: "checkpoint:3",
      getItems: () => controller.getInspectItems(),
      getSnapshot: () => controller.getSnapshot(),
      getAttempts: () => controller.getAttempts(),
      getCheckpoints: () => controller.getCheckpoints(),
      getStreamEntries: (id) => controller.getStreamEntries(id),
      onClose: () => {},
    });
    assert.match(winnerOverlay.render(100).join("\n"), /Winner Checkpoint · run #3/);

    // 3. Attempt #4 briefly promoted, then rejected/rolled back by final anti-cheat verifier
    const cp4Cheat = makeCheckpoint({
      id: 4,
      attemptId: 4,
      commitSha: cp4CheatSha,
      gitRef: "refs/sherpa/run-test-001/cp-4",
      metricValue: 40,
      relativeGain: 0.718,
      isIncumbent: true,
    });
    controller.update(
      makeSnapshot({
        baseSha,
        incumbentSha: cp4CheatSha,
        baselineMetric: 142,
        incumbentMetric: 40,
        relativeGainFromBaseline: 0.718,
        latestWinner: cp4Cheat,
        topCheckpoints: [cp4Cheat, { ...cp3Winner, isIncumbent: false }, cp1Demoted],
        recentAttempts: [att1, att3],
        sparklineMetrics: [142, 120, 100, 40],
      }),
      harness.ctx,
    );
    assert.ok(controller.getInspectItems().some((i) => i.id === "checkpoint:4"));
    const line1BeforeRollback = controller.renderCollapsed(130)[0]!;
    assert.ok(line1BeforeRollback.includes(renderSparkline([142, 120, 100, 40], "lower", 10)));

    // Roll back to cp3Winner with cp4Cheat removed from topCheckpoints & sparklineMetrics
    controller.update(
      makeSnapshot({
        baseSha,
        incumbentSha: cp3Sha,
        baselineMetric: 142,
        incumbentMetric: 100,
        relativeGainFromBaseline: 0.296,
        latestWinner: cp3Winner,
        topCheckpoints: [cp3Winner, cp1Demoted],
        recentAttempts: [
          att1,
          att3,
          makeAttempt({
            id: 4,
            candidateSha: cp4CheatSha,
            status: "rejected_cheat",
            verifier: {
              verdict: "reject_cheat",
              reason: "memoized output across benchmark seeds",
            },
          }),
        ],
        sparklineMetrics: [142, 120, 100],
      }),
      harness.ctx,
    );

    // Rolled-back checkpoint #4 must vanish from checkpoints, inspect items, and sparkline
    assert.equal(
      controller.getCheckpoints().some((cp) => cp.attemptId === 4),
      false,
    );
    assert.equal(
      controller.getInspectItems().some((i) => i.id === "checkpoint:4"),
      false,
    );
    const collapsedAfterRollback = controller.renderCollapsed(130);
    const expectedSpark3 = renderSparkline([142, 120, 100], "lower", 10);
    const staleSpark4 = renderSparkline([142, 120, 100, 40], "lower", 10);
    assert.equal(expectedSpark3.length, 3);
    assert.notEqual(expectedSpark3, staleSpark4);
    assert.ok(
      collapsedAfterRollback[0]!.includes(` ${expectedSpark3} `),
      `expected 3-point rolled-back sparkline "${expectedSpark3}" in "${collapsedAfterRollback[0]}"`,
    );
    assert.equal(collapsedAfterRollback[0]!.includes(staleSpark4), false);
  });
});
