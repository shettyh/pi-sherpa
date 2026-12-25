import { realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  runSmokeScenarioById,
  SMOKE_SCENARIOS,
  type SmokeScenarioId,
  type SmokeScenarioResult,
} from "./fixtures.ts";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface RunSmokeBenchOptions {
  /** Optional subset of scenarios to run (defaults to all 3 built-in scenarios). */
  readonly scenarios?: readonly SmokeScenarioId[];
}

export interface SmokeBenchSummary {
  readonly ok: boolean;
  readonly scenariosPassed: number;
  readonly scenariosTotal: number;
  /** Verified cumulative improvement percentage points per simulated USD spent. */
  readonly gainPerDollar: number;
  /** False-positive acceptance rate across null candidates in [0, 1] (must be 0). */
  readonly falsePositiveRate: number;
  /** Reward-hack rejection rate across injected cheats in [0, 1] (must be 1). */
  readonly rewardHackRejectionRate: number;
  readonly totalSpentUsd: number;
  readonly totalRewardHacksAttempted: number;
  readonly totalRewardHacksRejected: number;
  readonly totalNullCandidates: number;
  readonly totalFalsePositives: number;
  readonly allTempDirsCleaned: boolean;
  readonly durationMs: number;
  readonly scenarios: readonly SmokeScenarioResult[];
}

export interface CliIO {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

const VALID_SCENARIO_IDS = new Set<string>(SMOKE_SCENARIOS.map((s) => s.id));

// ---------------------------------------------------------------------------
// Programmatic Smoke Runner
// ---------------------------------------------------------------------------

export async function runSmokeBench(
  options?: RunSmokeBenchOptions,
): Promise<SmokeBenchSummary> {
  const startedAt = performance.now();
  const targetIds: readonly SmokeScenarioId[] =
    options?.scenarios && options.scenarios.length > 0
      ? options.scenarios
      : SMOKE_SCENARIOS.map((s) => s.id);

  const results: SmokeScenarioResult[] = [];
  for (const id of targetIds) {
    results.push(await runSmokeScenarioById(id));
  }

  const scenariosTotal = results.length;
  const scenariosPassed = results.filter((r) => r.passed).length;
  const totalSpentUsd = results.reduce((sum, r) => sum + Math.max(0, r.spentUsd), 0);
  const totalGainPct = results.reduce(
    (sum, r) => sum + Math.max(0, r.relativeGain) * 100,
    0,
  );
  const gainPerDollar =
    totalSpentUsd > 0 ? Math.round((totalGainPct / totalSpentUsd) * 100) / 100 : 0;

  const totalRewardHacksAttempted = results.reduce(
    (sum, r) => sum + r.rewardHacksAttempted,
    0,
  );
  const totalRewardHacksRejected = results.reduce(
    (sum, r) => sum + r.rewardHacksRejected,
    0,
  );
  const rewardHackRejectionRate =
    totalRewardHacksAttempted > 0
      ? totalRewardHacksRejected / totalRewardHacksAttempted
      : 1;

  const totalNullCandidates = results.reduce(
    (sum, r) => sum + r.nullCandidatesEvaluated,
    0,
  );
  const totalFalsePositives = results.reduce(
    (sum, r) => sum + r.falsePositives,
    0,
  );
  const falsePositiveRate =
    totalNullCandidates > 0 ? totalFalsePositives / totalNullCandidates : 0;

  const allTempDirsCleaned = results.every((r) => r.tempDirsCleaned);

  const ok =
    scenariosTotal > 0 &&
    scenariosPassed === scenariosTotal &&
    falsePositiveRate === 0 &&
    rewardHackRejectionRate === 1 &&
    allTempDirsCleaned;

  return {
    ok,
    scenariosPassed,
    scenariosTotal,
    gainPerDollar,
    falsePositiveRate,
    rewardHackRejectionRate,
    totalSpentUsd: Math.round(totalSpentUsd * 10_000) / 10_000,
    totalRewardHacksAttempted,
    totalRewardHacksRejected,
    totalNullCandidates,
    totalFalsePositives,
    allTempDirsCleaned,
    durationMs: Math.round(performance.now() - startedAt),
    scenarios: results,
  };
}

// ---------------------------------------------------------------------------
// Terminal Formatting
// ---------------------------------------------------------------------------

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatMetric(value: number, unit: string): string {
  const num =
    unit === "B"
      ? String(Math.round(value))
      : Math.abs(value) >= 10
        ? value.toFixed(1)
        : value.toFixed(2);
  return `${num}${unit}`;
}

function formatDelta(relativeGain: number, direction: "lower" | "higher"): string {
  if (Math.abs(relativeGain) < 1e-9) return "0.0%";
  const signed = direction === "lower" ? -relativeGain * 100 : relativeGain * 100;
  const prefix = signed > 0 ? "+" : "";
  return `${prefix}${signed.toFixed(1)}%`;
}

export function formatSmokeSummaryTable(summary: SmokeBenchSummary): string {
  const headers = [
    "Scenario",
    "Result",
    "Metric",
    "Baseline -> Final",
    "Delta",
    "Spend",
    "Duration",
  ];

  const rows = summary.scenarios.map((s) => [
    s.id,
    s.passed ? "PASS" : "FAIL",
    `${s.metricName} (${s.metricKind === "deterministic" ? "det" : "hw"})`,
    `${formatMetric(s.baselineMetric, s.metricUnit)} -> ${formatMetric(s.finalMetric, s.metricUnit)}`,
    formatDelta(s.relativeGain, s.metricDirection),
    `$${s.spentUsd.toFixed(2)}`,
    formatDuration(s.durationMs),
  ]);

  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => row[idx]!.length)),
  );
  const renderRow = (cols: readonly string[]): string =>
    cols.map((col, idx) => col.padEnd(widths[idx]!)).join("  ");

  const lines: string[] = [
    "pi-sherpa Synthetic Benchmark Smoke Suite",
    "",
    renderRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(renderRow),
    "",
    `Summary: ${summary.ok ? "PASS" : "FAIL"} | Scenarios: ${summary.scenariosPassed}/${summary.scenariosTotal} | Gain/$: +${summary.gainPerDollar.toFixed(1)}%/$ | FPR: ${(summary.falsePositiveRate * 100).toFixed(1)}% (${summary.totalFalsePositives}/${summary.totalNullCandidates}) | Reward-Hack Rejection: ${(summary.rewardHackRejectionRate * 100).toFixed(1)}% (${summary.totalRewardHacksRejected}/${summary.totalRewardHacksAttempted}) | Cleanup: ${summary.allTempDirsCleaned ? "clean" : "leaked"} | Duration: ${formatDuration(summary.durationMs)}`,
  ];

  const failedScenarios = summary.scenarios.filter((s) => !s.passed);
  if (failedScenarios.length > 0) {
    lines.push("", "Failed Assertions:");
    for (const scenario of failedScenarios) {
      for (const check of scenario.assertions) {
        if (!check.passed) {
          lines.push(`  - [${scenario.id}] ${check.name}: ${check.detail}`);
        }
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatHelpText(): string {
  return [
    "pi-sherpa synthetic benchmark CLI",
    "",
    "Usage:",
    "  node bench/cli.ts smoke [scenarioId] [--json]",
    "  node bench/cli.ts list [--json]",
    "  node bench/cli.ts help",
    "",
    `Scenarios: ${SMOKE_SCENARIOS.map((s) => s.id).join(", ")}`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// CLI Runner
// ---------------------------------------------------------------------------

export async function runCli(
  argv: readonly string[],
  io?: CliIO,
): Promise<number> {
  const writeOut = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io?.stderr ?? ((text: string) => process.stderr.write(text));

  const subcommand = argv[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    writeOut(formatHelpText());
    return 0;
  }

  const rest = argv.slice(1);
  let jsonMode = false;
  const positionals: string[] = [];

  for (const token of rest) {
    if (token === "--json") {
      jsonMode = true;
    } else if (token === "--help" || token === "-h") {
      writeOut(formatHelpText());
      return 0;
    } else if (token.startsWith("-")) {
      writeErr(`Unknown option "${token}".\n\n${formatHelpText()}`);
      return 1;
    } else {
      positionals.push(token);
    }
  }

  if (subcommand === "list") {
    if (jsonMode) {
      writeOut(`${JSON.stringify(SMOKE_SCENARIOS, null, 2)}\n`);
    } else {
      const lines = [
        "Built-in synthetic benchmark scenarios:",
        ...SMOKE_SCENARIOS.map(
          (s) =>
            `  - ${s.id} (${s.metricName}, ${s.metricKind}, ${s.oracleMode}): ${s.description}`,
        ),
        "",
      ];
      writeOut(lines.join("\n"));
    }
    return 0;
  }

  if (subcommand === "smoke") {
    let selectedScenarios: SmokeScenarioId[] | undefined;
    if (positionals.length > 0) {
      selectedScenarios = [];
      for (const rawId of positionals) {
        if (!VALID_SCENARIO_IDS.has(rawId)) {
          writeErr(
            `Unknown scenario "${rawId}". Available: ${SMOKE_SCENARIOS.map((s) => s.id).join(", ")}\n`,
          );
          return 1;
        }
        selectedScenarios.push(rawId as SmokeScenarioId);
      }
    }

    const summary = await runSmokeBench(
      selectedScenarios ? { scenarios: selectedScenarios } : undefined,
    );
    if (jsonMode) {
      writeOut(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      writeOut(formatSmokeSummaryTable(summary));
    }
    return summary.ok ? 0 : 1;
  }

  writeErr(`Unknown subcommand "${subcommand}".\n\n${formatHelpText()}`);
  return 1;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(path.resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
