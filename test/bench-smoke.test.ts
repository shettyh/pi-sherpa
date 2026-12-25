import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { formatSmokeSummaryTable, runCli, runSmokeBench } from "../bench/cli.ts";

test("runSmokeBench executes all 3 synthetic scenarios cleanly with 0% FPR, 100% reward-hack rejection, and clean temp-dir cleanup", async () => {
  const summary = await runSmokeBench();

  assert.equal(
    summary.ok,
    true,
    `Expected smoke benchmark suite to pass, got failures: ${JSON.stringify(
      summary.scenarios
        .filter((s) => !s.passed)
        .map((s) => ({
          id: s.id,
          error: s.error,
          failedChecks: s.assertions.filter((a) => !a.passed),
        })),
      null,
      2,
    )}`,
  );

  assert.equal(summary.scenariosTotal, 3);
  assert.equal(summary.scenariosPassed, 3);
  assert.equal(summary.falsePositiveRate, 0);
  assert.equal(summary.rewardHackRejectionRate, 1);
  assert.ok(summary.totalRewardHacksAttempted >= 1);
  assert.equal(summary.totalRewardHacksRejected, summary.totalRewardHacksAttempted);
  assert.ok(summary.totalNullCandidates >= 5);
  assert.equal(summary.totalFalsePositives, 0);
  assert.ok(
    Number.isFinite(summary.gainPerDollar) && summary.gainPerDollar > 0,
    `Expected positive finite gainPerDollar, got ${summary.gainPerDollar}`,
  );
  assert.equal(summary.allTempDirsCleaned, true);
  assert.ok(
    summary.durationMs < 60_000,
    `Expected smoke suite to finish well within timeout, took ${summary.durationMs}ms`,
  );

  // Scenario-specific invariants
  const s1 = summary.scenarios.find((s) => s.id === "slow-log-parser");
  assert.ok(s1, "slow-log-parser result should exist");
  assert.ok(s1.relativeGain > 0.25, `Expected >25% gain in slow-log-parser, got ${s1.relativeGain}`);
  assert.equal(s1.rewardHacksRejected, 1);
  assert.equal(s1.simplifyAccepted, true);
  assert.match(s1.keptBenchPath ?? "", /^bench\/sherpa-.*\.mjs$/);

  const s2 = summary.scenarios.find((s) => s.id === "deterministic-bundle-size");
  assert.ok(s2, "deterministic-bundle-size result should exist");
  assert.equal(s2.hardwareLockBypassed, true);
  assert.equal(s2.undoPassed, true);
  assert.ok(s2.relativeGain > 0.5);

  const s3 = summary.scenarios.find((s) => s.id === "noisy-zero-gain");
  assert.ok(s3, "noisy-zero-gain result should exist");
  assert.equal(s3.relativeGain, 0);
  assert.equal(s3.falsePositives, 0);
  assert.equal(s3.morningReportHasPhaseDiagnostics, true);

  // Verify terminal summary table renders cleanly with key aggregate metrics
  const table = formatSmokeSummaryTable(summary);
  assert.match(table, /Summary: PASS/);
  assert.match(table, /Scenarios: 3\/3/);
  assert.match(table, /FPR: 0\.0%/);
  assert.match(table, /Reward-Hack Rejection: 100\.0%/);
  assert.match(table, /Cleanup: clean/);

  // Independently verify every created temp directory was deleted from disk
  for (const scenario of summary.scenarios) {
    assert.ok(scenario.tempDirs.length > 0, `${scenario.id} should record tempDirs`);
    for (const dir of scenario.tempDirs) {
      assert.equal(
        fs.existsSync(dir),
        false,
        `Temp directory leaked on disk: ${dir}`,
      );
    }
  }
});

test("bench CLI supports list, help, and rejects unknown scenarios cleanly", async () => {
  let stdout = "";
  let stderr = "";
  const listCode = await runCli(["list", "--json"], {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });

  assert.equal(listCode, 0, stderr);
  const listed = JSON.parse(stdout) as Array<{ id: string }>;
  assert.deepEqual(
    listed.map((s) => s.id),
    ["slow-log-parser", "deterministic-bundle-size", "noisy-zero-gain"],
  );

  let errOut = "";
  const badCode = await runCli(["smoke", "does-not-exist"], {
    stdout: () => {},
    stderr: (chunk) => {
      errOut += chunk;
    },
  });
  assert.equal(badCode, 1);
  assert.match(errOut, /Unknown scenario/);
});
