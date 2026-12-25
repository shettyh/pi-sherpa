import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHeldoutCommand,
  canonicalizeJson,
  canonicalizeLines,
  computeAdaptiveTimeoutMs,
  computeCpuUtilizationFromSnapshots,
  EvalGate,
  extractMetric,
  extractOraclePayload,
  extractPhaseDiagnostics,
  LocalComputeLock,
  parsePeakRssBytes,
  QUIET_CPU_HARD_RETRY_CAP,
  runCommandIsolated,
  sha256Hex,
  verifyOracle,
  waitForQuietCpu,
  type EvalProgressEvent,
  type EvalTrialRecord,
  type IsolatedCommandResult,
  type QuietCpuStatusEvent,
} from "../src/eval-gate.ts";
import type { EvalContract } from "../src/types.ts";
import {
  gitExec,
  hashFiles,
  WorktreeSlotPool,
} from "../src/worktree.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    } catch {
      // Not written yet.
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

// ---------------------------------------------------------------------------
// 1. Writer-Priority Local Compute Lock
// ---------------------------------------------------------------------------

test("LocalComputeLock allows concurrent shared readers and enforces writer-priority ordering", async () => {
  const lock = new LocalComputeLock();
  const events: string[] = [];

  // Two in-flight shared readers run concurrently.
  const relS1 = await lock.acquireShared();
  const relS2 = await lock.acquireShared();
  events.push("S1+S2 acquired");
  assert.deepEqual(lock.getState(), {
    activeShared: 2,
    activeExclusive: false,
    waitingShared: 0,
    waitingExclusive: 0,
  });

  // Exclusive writer queues while S1 & S2 are in flight.
  const e1Promise = lock.acquireExclusive().then((release) => {
    events.push("E1 acquired");
    return release;
  });

  // New shared reader S3 arrives AFTER E1 -> must queue BEHIND E1 (writer priority).
  const s3Promise = lock.acquireShared().then((release) => {
    events.push("S3 acquired");
    return release;
  });

  // Second exclusive writer E2 also queues ahead of S3.
  const e2Promise = lock.acquireExclusive().then((release) => {
    events.push("E2 acquired");
    return release;
  });

  assert.deepEqual(lock.getState(), {
    activeShared: 2,
    activeExclusive: false,
    waitingShared: 1,
    waitingExclusive: 2,
  });

  // Draining S1 alone must NOT grant E1 yet (S2 is still in-flight).
  relS1();
  // Calling relS1 twice must be idempotent.
  relS1();
  await Promise.resolve();
  assert.equal(lock.getState().activeShared, 1);
  assert.equal(lock.getState().activeExclusive, false);

  // Draining S2 hands lock to E1 (NOT S3).
  relS2();
  const relE1 = await e1Promise;
  assert.deepEqual(events, ["S1+S2 acquired", "E1 acquired"]);
  assert.equal(lock.getState().activeExclusive, true);

  // Releasing E1 hands lock to E2 before S3.
  relE1();
  relE1(); // idempotent
  const relE2 = await e2Promise;
  assert.deepEqual(events, ["S1+S2 acquired", "E1 acquired", "E2 acquired"]);

  // Releasing E2 finally wakes S3.
  relE2();
  const relS3 = await s3Promise;
  assert.deepEqual(events, [
    "S1+S2 acquired",
    "E1 acquired",
    "E2 acquired",
    "S3 acquired",
  ]);
  relS3();
  assert.deepEqual(lock.getState(), {
    activeShared: 0,
    activeExclusive: false,
    waitingShared: 0,
    waitingExclusive: 0,
  });
});

test("LocalComputeLock aborting a queued exclusive writer unblocks queued shared readers", async () => {
  const lock = new LocalComputeLock();
  const relS1 = await lock.acquireShared();

  const ac = new AbortController();
  const e1Promise = lock.acquireExclusive(ac.signal);
  const s2Promise = lock.acquireShared();

  assert.equal(lock.getState().waitingExclusive, 1);
  assert.equal(lock.getState().waitingShared, 1);

  ac.abort(new Error("cancelled"));
  await assert.rejects(e1Promise, /cancelled/);

  // Since E1 was aborted and no exclusive holder exists, S2 must immediately acquire!
  const relS2 = await s2Promise;
  assert.equal(lock.getState().activeShared, 2);
  relS1();
  relS2();
});

test("LocalComputeLock.withMetricLock bypasses exclusive lock for deterministic metrics", async () => {
  const lock = new LocalComputeLock();
  const relExclusive = await lock.acquireExclusive();

  let detRanWhileExclusiveHeld = false;
  await lock.withMetricLock("deterministic", async () => {
    detRanWhileExclusiveHeld = lock.getState().activeExclusive;
  });
  assert.equal(detRanWhileExclusiveHeld, true);

  // hardware_sensitive MUST wait for exclusive release.
  let hwStarted = false;
  const hwPromise = lock.withMetricLock("hardware_sensitive", async () => {
    hwStarted = true;
    return 42;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hwStarted, false);

  relExclusive();
  assert.equal(await hwPromise, 42);
  assert.equal(hwStarted, true);
});

// ---------------------------------------------------------------------------
// 2. Hardened Process-Group Runner & Normalized RSS
// ---------------------------------------------------------------------------

test("computeAdaptiveTimeoutMs enforces max(30_000, 4 * baselineTrialMs)", () => {
  assert.equal(computeAdaptiveTimeoutMs(undefined), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(0), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(-500), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(Number.NaN), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(2_000), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(7_500), 30_000);
  assert.equal(computeAdaptiveTimeoutMs(10_000), 40_000);
  assert.equal(computeAdaptiveTimeoutMs(12_345.2), 49_381);
});

test("parsePeakRssBytes normalizes macOS bytes vs Linux KiB correctly", () => {
  const macOutput = [
    "        0.05 real         0.04 user         0.00 sys",
    "            49709056  maximum resident set size",
    "                   0  average shared memory size",
  ].join("\n");
  assert.equal(parsePeakRssBytes(macOutput, "darwin"), 49_709_056);
  // BSD time -l on non-darwin reports KiB.
  assert.equal(parsePeakRssBytes(macOutput, "linux"), 49_709_056 * 1024);

  const linuxGnuOutput = [
    "\tCommand being timed: \"node bench.mjs\"",
    "\tUser time (seconds): 0.42",
    "\tMaximum resident set size (kbytes): 65536",
    "\tExit status: 0",
  ].join("\n");
  assert.equal(parsePeakRssBytes(linuxGnuOutput, "linux"), 65_536 * 1024);
  assert.equal(parsePeakRssBytes(linuxGnuOutput, "darwin"), 65_536 * 1024);

  assert.equal(parsePeakRssBytes("unrelated output", "darwin"), undefined);
});

test("runCommandIsolated separates stdout/stderr, preserves exit codes, measures RSS and optional QoS", async () => {
  const res = await runCommandIsolated(
    `node -e "process.stdout.write('OUT_LINE\\n'); process.stderr.write('ERR_LINE\\n'); process.exit(3);"`,
    {
      cwd: os.tmpdir(),
      measureRss: true,
      useHighQos: true,
      timeoutMs: 10_000,
    },
  );

  assert.equal(res.exitCode, 3);
  assert.equal(res.timedOut, false);
  assert.equal(res.aborted, false);
  assert.equal(res.stdout, "OUT_LINE\n");
  // `/usr/bin/time -o` must not pollute command stderr.
  assert.equal(res.stderr, "ERR_LINE\n");
  assert.ok(res.wallClockMs > 0);
  if (process.platform === "darwin") {
    assert.ok(res.peakRssBytes !== undefined && res.peakRssBytes > 1_000_000);
    assert.equal(res.qosApplied, true);
  }
});

test("runCommandIsolated kills entire process group (including SIGTERM-ignoring grandchild) on timeout", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sherpa-pgkill-"));
  const pidFile = path.join(tmpDir, "grandchild.pid");
  const scriptFile = path.join(tmpDir, "stubborn.mjs");
  try {
    // Spawn a grandchild Node process that ignores SIGTERM and sleeps 60s.
    // Must be killed via SIGTERM -> grace -> SIGKILL to `-pgid`.
    writeFileSync(
      scriptFile,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const cmd = `node ${JSON.stringify(scriptFile)} & wait`;

    const runPromise = runCommandIsolated(cmd, {
      cwd: tmpDir,
      timeoutMs: 400,
      killGraceMs: 120,
      measureRss: true,
      useHighQos: true,
    });

    const grandchildPidStr = await waitForFileContent(pidFile, 2_000);
    const grandchildPid = Number(grandchildPidStr);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);
    assert.equal(isPidAlive(grandchildPid), true);

    const res = await runPromise;
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, false);

    // Give kernel a brief moment to reap after SIGKILL.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      isPidAlive(grandchildPid),
      false,
      `Grandchild PID ${grandchildPid} leaked after process-group timeout kill`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runCommandIsolated aborts cleanly via AbortSignal and kills process group", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sherpa-abort-"));
  const pidFile = path.join(tmpDir, "child.pid");
  const scriptFile = path.join(tmpDir, "sleeper.mjs");
  try {
    const preAborted = new AbortController();
    preAborted.abort();
    const fastAbort = await runCommandIsolated("echo should-not-run", {
      cwd: tmpDir,
      signal: preAborted.signal,
    });
    assert.equal(fastAbort.aborted, true);
    assert.equal(fastAbort.stdout, "");

    writeFileSync(
      scriptFile,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const ac = new AbortController();
    const cmd = `node ${JSON.stringify(scriptFile)} & wait`;
    const runPromise = runCommandIsolated(cmd, {
      cwd: tmpDir,
      timeoutMs: 10_000,
      killGraceMs: 100,
      measureRss: false,
      signal: ac.signal,
    });

    const childPid = Number(await waitForFileContent(pidFile, 2_000));
    assert.equal(isPidAlive(childPid), true);
    ac.abort();

    const res = await runPromise;
    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(isPidAlive(childPid), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Structured Output Parsers
// ---------------------------------------------------------------------------

test("extractMetric supports metric_line, wall_clock_ms, and custom regex with strict validation", () => {
  const metricLineSpec = {
    name: "latency_ms",
    unit: "ms",
    direction: "lower" as const,
    kind: "hardware_sensitive" as const,
    extract: "metric_line" as const,
  };

  // Takes exact metric name and uses last matching line.
  assert.equal(
    extractMetric(
      "METRIC other=999\nMETRIC latency_ms=150.5\nMETRIC latency_ms=142.25\n",
      "",
      500,
      metricLineSpec,
    ),
    142.25,
  );
  // Supports scientific notation and stderr fallback.
  assert.equal(
    extractMetric("", "info\nMETRIC latency_ms = 1.25e2\n", 500, metricLineSpec),
    125,
  );
  // Rejects NaN, Infinity, malformed tokens, or missing lines.
  assert.throws(
    () => extractMetric("METRIC latency_ms=NaN\n", "", 10, metricLineSpec),
    /non-finite/i,
  );
  assert.throws(
    () => extractMetric("METRIC latency_ms=12.5ms\n", "", 10, metricLineSpec),
    /non-finite/i,
  );
  assert.throws(
    () => extractMetric("no metric here\n", "", 10, metricLineSpec),
    /not found/i,
  );

  // wall_clock_ms mode
  assert.equal(
    extractMetric("", "", 87.6, {
      ...metricLineSpec,
      extract: "wall_clock_ms",
    }),
    87.6,
  );
  assert.throws(
    () =>
      extractMetric("", "", Number.NaN, {
        ...metricLineSpec,
        extract: "wall_clock_ms",
      }),
    /Invalid wallClockMs/,
  );

  // custom regex mode
  assert.equal(
    extractMetric("Total bundle: 418.5 KB\n", "", 10, {
      name: "bundle_kb",
      unit: "KB",
      direction: "lower",
      kind: "deterministic",
      extract: { regex: "Total bundle:\\s*([0-9.]+)\\s*KB" },
    }),
    418.5,
  );
  // Missing capture group 1 throws cleanly.
  assert.throws(
    () =>
      extractMetric("Total bundle: 418.5 KB\n", "", 10, {
        name: "bundle_kb",
        unit: "KB",
        direction: "lower",
        kind: "deterministic",
        extract: { regex: "Total bundle:\\s*[0-9.]+" },
      }),
    /capture group 1/,
  );
});

test("extractPhaseDiagnostics parses DIAG <phase>=<ms> lines cleanly", () => {
  const stdout = [
    "METRIC total_ms=142.3",
    "DIAG parse=12.4",
    "DIAG plan/join = 88.1ms",
    "DIAG serialize.json=41.8",
    "DIAG broken=NaN",
    "unrelated log line",
  ].join("\n");

  assert.deepEqual(extractPhaseDiagnostics(stdout), {
    parse: 12.4,
    "plan/join": 88.1,
    "serialize.json": 41.8,
  });
});

test("extractOraclePayload handles ORACLE_HASH, ORACLE_VALUE, raw JSON, and sorted plain text", () => {
  const hashPayload = extractOraclePayload(
    "METRIC ms=10\nORACLE_HASH ABCDEF0123456789\n",
  );
  assert.equal(hashPayload.kind, "hash");
  assert.equal(hashPayload.digest, "abcdef0123456789");

  const valA = extractOraclePayload(
    'METRIC ms=10\nORACLE_VALUE {"b":1,"a":{"y":2,"x":1}}\n',
  );
  const valB = extractOraclePayload(
    'METRIC ms=8\nORACLE_VALUE {"a":{"x":1,"y":2},"b":1}\n',
  );
  assert.equal(valA.kind, "value");
  assert.equal(valA.canonicalText, '{"a":{"x":1,"y":2},"b":1}');
  assert.equal(valA.digest, valB.digest);
  assert.equal(canonicalizeJson({ b: 1, a: 2 }), '{"a":2,"b":1}');

  // Raw lines sorted deterministically regardless of line order & CRLF.
  const rawA = extractOraclePayload("METRIC ms=10\nDIAG p=5\nrow-c\r\nrow-a\r\nrow-b\r\n");
  const rawB = extractOraclePayload("METRIC ms=7\nrow-b\nrow-c\nrow-a\n");
  assert.equal(rawA.canonicalText, "row-a\nrow-b\nrow-c");
  assert.equal(rawA.digest, rawB.digest);
  assert.equal(canonicalizeLines("z\na\nm\n"), "a\nm\nz");
  assert.equal(rawA.digest, sha256Hex("row-a\nrow-b\nrow-c"));

  // Non-JSON ORACLE_VALUE (e.g. NaN) and malformed ORACLE_HASH surface parseError without throwing.
  const bad = extractOraclePayload("ORACLE_VALUE NaN\n");
  assert.ok(bad.parseError);
  const badHash = extractOraclePayload("ORACLE_HASH not-a-hex-digest\n");
  assert.ok(badHash.parseError);
  const emptyHash = extractOraclePayload("ORACLE_HASH   \n");
  assert.ok(emptyHash.parseError);
  assert.equal(
    verifyOracle({
      spec: { mode: "exact-hash" },
      exitCode: 0,
      stdout: "ORACLE_HASH not-a-hex-digest\n",
      goldenDigest: "abcdef0123456789",
    }).ok,
    false,
  );
});

// ---------------------------------------------------------------------------
// 4. Typed Oracle Verifiers
// ---------------------------------------------------------------------------

test("verifyOracle supports tests-only, exact-hash, and numeric-tol (including NaN/Infinity rejection)", () => {
  // tests-only
  assert.equal(
    verifyOracle({
      spec: { mode: "tests-only" },
      exitCode: 0,
      stdout: "anything",
    }).ok,
    true,
  );
  assert.equal(
    verifyOracle({
      spec: { mode: "tests-only" },
      exitCode: 1,
      stdout: "",
    }).ok,
    false,
  );

  // exact-hash with canonical JSON key reordering
  const goldenPayload = extractOraclePayload(
    'ORACLE_VALUE {"rows":[{"z":3,"a":1}],"count":1}\n',
  );
  const reorderedMatch = verifyOracle({
    spec: { mode: "exact-hash" },
    exitCode: 0,
    stdout: 'METRIC ms=12\nORACLE_VALUE {"count":1,"rows":[{"a":1,"z":3}]}\n',
    goldenDigest: goldenPayload.digest,
  });
  assert.equal(reorderedMatch.ok, true);

  const tampered = verifyOracle({
    spec: { mode: "exact-hash" },
    exitCode: 0,
    stdout: 'ORACLE_VALUE {"count":2,"rows":[{"a":1,"z":3}]}\n',
    goldenDigest: goldenPayload.digest,
  });
  assert.equal(tampered.ok, false);

  // Non-zero exit fails exact-hash even if digest matches.
  assert.equal(
    verifyOracle({
      spec: { mode: "exact-hash" },
      exitCode: 2,
      stdout: `ORACLE_HASH ${goldenPayload.digest}\n`,
      goldenDigest: goldenPayload.digest,
    }).ok,
    false,
  );

  // numeric-tol: scalar within relative tolerance
  const scalarPass = verifyOracle({
    spec: { mode: "numeric-tol", relativeTolerance: 1e-3 },
    exitCode: 0,
    stdout: "ORACLE_VALUE 100.05\n",
    goldenValue: 100,
  });
  assert.equal(scalarPass.ok, true);
  assert.ok((scalarPass.maxRelError ?? 1) <= 1e-3);

  const scalarFail = verifyOracle({
    spec: { mode: "numeric-tol", relativeTolerance: 1e-3 },
    exitCode: 0,
    stdout: "ORACLE_VALUE 100.5\n",
    goldenValue: 100,
  });
  assert.equal(scalarFail.ok, false);

  // numeric-tol: absolute tolerance near zero
  const absPass = verifyOracle({
    spec: { mode: "numeric-tol", absoluteTolerance: 1e-4 },
    exitCode: 0,
    stdout: "ORACLE_VALUE 0.00005\n",
    goldenValue: 0,
  });
  assert.equal(absPass.ok, true);

  // numeric-tol: numeric arrays & nested arrays
  const vecPass = verifyOracle({
    spec: { mode: "numeric-tol", relativeTolerance: 1e-2, absoluteTolerance: 1e-6 },
    exitCode: 0,
    stdout: "ORACLE_VALUE [1.005, [2.0, 2.99]]\n",
    goldenValue: [1.0, [2.0, 3.0]],
  });
  assert.equal(vecPass.ok, true);

  const vecLenMismatch = verifyOracle({
    spec: { mode: "numeric-tol", relativeTolerance: 1e-2 },
    exitCode: 0,
    stdout: "ORACLE_VALUE [1.0, 2.0]\n",
    goldenValue: [1.0, 2.0, 3.0],
  });
  assert.equal(vecLenMismatch.ok, false);

  // Reject NaN / Infinity / non-numeric values!
  for (const badStdout of [
    "ORACLE_VALUE NaN\n",
    "ORACLE_VALUE Infinity\n",
    "ORACLE_VALUE [1.0, Infinity]\n",
    "ORACLE_VALUE null\n",
    'ORACLE_VALUE ["1.0"]\n',
  ]) {
    const res = verifyOracle({
      spec: { mode: "numeric-tol", relativeTolerance: 0.5, absoluteTolerance: 100 },
      exitCode: 0,
      stdout: badStdout,
      goldenValue: [1.0],
    });
    assert.equal(res.ok, false, `Expected rejection for ${badStdout}`);
  }

  // Non-finite goldenValue also rejected.
  assert.equal(
    verifyOracle({
      spec: { mode: "numeric-tol", relativeTolerance: 0.5 },
      exitCode: 0,
      stdout: "ORACLE_VALUE 1.0\n",
      goldenValue: Number.NaN,
    }).ok,
    false,
  );
});

// ---------------------------------------------------------------------------
// 5. Stability-Based Quiet-CPU Watchdog & Held-out Helpers
// ---------------------------------------------------------------------------

test("computeCpuUtilizationFromSnapshots calculates accurate CPU busy ratios", () => {
  const mkCpu = (user: number, sys: number, idle: number): os.CpuInfo => ({
    model: "test",
    speed: 3000,
    times: { user, nice: 0, sys, idle, irq: 0 },
  });

  // 25% busy across 2 cores
  const before = [mkCpu(100, 0, 1000), mkCpu(200, 0, 2000)];
  const after = [mkCpu(120, 5, 1075), mkCpu(220, 5, 2075)];
  assert.ok(Math.abs(computeCpuUtilizationFromSnapshots(before, after) - 0.25) < 1e-9);

  // 0% busy
  const idleAfter = [mkCpu(100, 0, 1100), mkCpu(200, 0, 2100)];
  assert.equal(computeCpuUtilizationFromSnapshots(before, idleAfter), 0);
});

test("waitForQuietCpu uses exponential backoff (10s -> 20s -> 40s), emits status, and enforces hard cap of 3 retries", async () => {
  const sleeps: number[] = [];
  const statuses: QuietCpuStatusEvent[] = [];

  // Case 1: busy twice then quiet on retry 2.
  const samples1 = [0.62, 0.41, 0.18];
  let idx1 = 0;
  const res1 = await waitForQuietCpu({
    sampleCpu: async () => samples1[idx1++] ?? 0.1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onStatus: (ev) => statuses.push(ev),
  });

  assert.equal(res1.quiet, true);
  assert.equal(res1.retriesUsed, 2);
  assert.deepEqual(sleeps, [10_000, 20_000]);
  assert.equal(statuses.length, 2);
  assert.equal(statuses[0]?.state, "waiting for quiet CPU");
  assert.equal(statuses[0]?.delayMs, 10_000);
  assert.equal(statuses[1]?.delayMs, 20_000);

  // Case 2: permanently busy -> stops after hard cap 3 (even if caller passes maxRetries: 10).
  const sleeps2: number[] = [];
  const res2 = await waitForQuietCpu({
    maxRetries: 10,
    sampleCpu: async () => 0.85,
    sleep: async (ms) => {
      sleeps2.push(ms);
    },
  });
  assert.equal(res2.quiet, false);
  assert.equal(res2.retriesUsed, QUIET_CPU_HARD_RETRY_CAP);
  assert.deepEqual(sleeps2, [10_000, 20_000, 40_000]);
  assert.equal(res2.totalWaitedMs, 70_000);

  // Invalid maxLoad throws RangeError rather than silently masking busy CPU.
  await assert.rejects(
    waitForQuietCpu({ maxLoad: Number.NaN, sampleCpu: async () => 0.1 }),
    RangeError,
  );
  await assert.rejects(
    waitForQuietCpu({ maxLoad: 1.5, sampleCpu: async () => 0.1 }),
    RangeError,
  );
});

test("buildHeldoutCommand substitutes existing --seed/--scale flags or appends cleanly", () => {
  assert.equal(
    buildHeldoutCommand("node .pi/sherpa/bench.mjs --seed=train", {
      seed: "heldout-99",
      scale: 2,
    }),
    "node .pi/sherpa/bench.mjs --seed=heldout-99 --scale=2",
  );
  assert.equal(
    buildHeldoutCommand("node bench.mjs --seed train --scale 1", {
      seed: "eval-2",
      scale: 5,
      extraArgs: ["--strict", "arg with space"],
    }),
    "node bench.mjs --seed eval-2 --scale 5 --strict 'arg with space'",
  );
  assert.equal(
    buildHeldoutCommand("node bench.mjs", {
      command: "node custom-heldout.mjs",
      extraArgs: ["--verify"],
    }),
    "node custom-heldout.mjs --verify",
  );
  // Leading flag boundary: `--my-seed` / `--my-scale` must NOT be clobbered.
  assert.equal(
    buildHeldoutCommand("node bench.mjs --my-seed=keep --my-scale 9", {
      seed: "heldout-1",
      scale: 4,
    }),
    "node bench.mjs --my-seed=keep --my-scale 9 --seed=heldout-1 --scale=4",
  );
  // Special `$` tokens in replacement values must NOT be expanded as regex backreferences.
  assert.equal(
    buildHeldoutCommand("node bench.mjs --seed=train --scale 1", {
      seed: "a$&b$1c$$",
      scale: "$`x$'",
    }),
    "node bench.mjs --seed='a$&b$1c$$' --scale '$`x$'\\'''",
  );
});

// ---------------------------------------------------------------------------
// 6. EvalGate Multi-Fidelity Pipeline Integration Tests (temp git worktrees)
// ---------------------------------------------------------------------------

interface FixtureRepo {
  readonly root: string;
  readonly baseSha: string;
  readonly pool: WorktreeSlotPool;
  readonly slotA: string;
  readonly slotB: string;
  readonly lockedHashes: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function createTempEvalRepo(options?: {
  readonly kernelCode?: string;
  readonly benchCode?: string;
  readonly smokeCode?: string;
  readonly fullTestCode?: string;
}): Promise<FixtureRepo> {
  const root = mkdtempSync(path.join(os.tmpdir(), "sherpa-evalgate-repo-"));
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, "test"), { recursive: true });

  const kernelCode =
    options?.kernelCode ??
    `export function runWorkload(seed) {
  return { metricMs: 100, answer: { seed, sum: 42 }, diagParse: 30, diagExec: 70 };
}
`;

  const benchCode =
    options?.benchCode ??
    `import { runWorkload } from "../src/kernel.mjs";
const seedArg = process.argv.find((a) => a.startsWith("--seed=")) ?? "--seed=train";
const seed = seedArg.slice("--seed=".length);
const res = runWorkload(seed);
console.log("METRIC latency_ms=" + res.metricMs);
console.log("DIAG parse=" + res.diagParse);
console.log("DIAG exec=" + res.diagExec);
console.log("ORACLE_VALUE " + JSON.stringify(res.answer));
`;

  const smokeCode =
    options?.smokeCode ??
    `import { runWorkload } from "../src/kernel.mjs";
const res = runWorkload("smoke");
if (!res || typeof res.metricMs !== "number") process.exit(1);
`;

  const fullTestCode =
    options?.fullTestCode ??
    `import { runWorkload } from "../src/kernel.mjs";
const res = runWorkload("test");
if (res.answer.sum !== 42) process.exit(1);
`;

  writeFileSync(path.join(root, "src", "kernel.mjs"), kernelCode);
  writeFileSync(path.join(root, "test", "bench.mjs"), benchCode);
  writeFileSync(path.join(root, "test", "smoke.mjs"), smokeCode);
  writeFileSync(path.join(root, "test", "full.mjs"), fullTestCode);

  await gitExec(root, ["init", "-b", "main"]);
  await gitExec(root, ["config", "user.name", "Test"]);
  await gitExec(root, ["config", "user.email", "test@example.com"]);
  await gitExec(root, ["add", "."]);
  await gitExec(root, ["commit", "-m", "initial baseline", "--no-verify"]);

  const headRes = await gitExec(root, ["rev-parse", "HEAD"]);
  const baseSha = headRes.stdout.trim();

  const pool = new WorktreeSlotPool(root);
  const prepared = await pool.prepareSlots(baseSha);
  const lockedHashes = await hashFiles(root, [
    "test/bench.mjs",
    "test/smoke.mjs",
    "test/full.mjs",
  ]);

  return {
    root,
    baseSha,
    pool,
    slotA: prepared.slotA,
    slotB: prepared.slotB,
    lockedHashes,
    cleanup: async () => {
      try {
        await pool.cleanupSlots();
      } catch {
        // Ignore cleanup errors on temp dir.
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeContract(
  lockedFileHashes: Record<string, string>,
  overrides?: Partial<EvalContract>,
): EvalContract {
  return {
    evalCommand: "node test/bench.mjs --seed=train",
    smokeCommand: "node test/smoke.mjs",
    fullTestCommand: "node test/full.mjs",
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
    cacheAllowlist: [],
    guardrails: {},
    ...overrides,
  };
}

function createFastGate(extra?: ConstructorParameters<typeof EvalGate>[0]): EvalGate {
  return new EvalGate({
    measureRss: false,
    useHighQos: false,
    quietCpu: {
      sampleCpu: async () => 0.05,
      sleep: async () => {},
    },
    ...extra,
  });
}

test("EvalGate.calibrateBaseline runs full tests + warmup + 5 trials, captures digest/DIAG, and enforces measurability gate", async () => {
  const repo = await createTempEvalRepo();
  try {
    const gate = createFastGate();
    const contract = makeContract(repo.lockedHashes);

    const emitted: EvalTrialRecord[] = [];
    const cal = await gate.calibrateBaseline(repo.slotA, contract, {
      onTrial: (t) => emitted.push(t),
    });

    assert.equal(cal.measurable, true);
    assert.equal(cal.testsPassed, true);
    assert.equal(cal.aborted, false);
    assert.equal(cal.trials.length, 5);
    assert.equal(emitted.length, 5);
    assert.ok(cal.trials.every((t) => t.stage === "calibration" && t.oracleOk));
    assert.equal(cal.calibration.median, 100);
    assert.equal(cal.calibration.cv, 0);
    assert.ok(cal.goldenDigest && cal.goldenDigest.length === 64);
    assert.deepEqual(cal.phaseDiagnostics, { parse: 30, exec: 70 });

    // Refuses immediately when baseline fullTestCommand fails (0 calibration trials executed).
    const brokenTests = await gate.calibrateBaseline(
      repo.slotA,
      makeContract(repo.lockedHashes, { fullTestCommand: "node -e 'process.exit(1)'" }),
    );
    assert.equal(brokenTests.measurable, false);
    assert.equal(brokenTests.testsPassed, false);
    assert.equal(brokenTests.trials.length, 0);

    // Refuses when baseline noise CV exceeds 4% on hardware_sensitive metric.
    let n = 0;
    const noisyValues = [100, 100, 130, 75, 125, 80]; // warmup + 5 wild samples
    const noisyGate = createFastGate({
      runCommand: async (cmd): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 10,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const v = noisyValues[n++] ?? 100;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${v}\nORACLE_VALUE {"ok":true}\n`,
          stderr: "",
          wallClockMs: 600,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const noisyCal = await noisyGate.calibrateBaseline(repo.slotA, contract);
    assert.equal(noisyCal.measurable, false);
    assert.ok(noisyCal.calibration.cv > 0.04);
    assert.ok(noisyCal.blockers.some((b) => /CV/i.test(b)));

    // Refuses when exact-hash baseline output is non-deterministic across trials.
    let counter = 0;
    const nonDetGate = createFastGate({
      runCommand: async (cmd): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        counter += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=100\nORACLE_VALUE {"seq":${counter}}\n`,
          stderr: "",
          wallClockMs: 600,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const nonDetCal = await nonDetGate.calibrateBaseline(repo.slotA, contract);
    assert.equal(nonDetCal.measurable, false);
    assert.ok(nonDetCal.blockers.some((b) => /non-deterministic/i.test(b)));
  } finally {
    await repo.cleanup();
  }
});

test("EvalGate multi-fidelity fast-fail pipeline: integrity, dedupe, smoke, Stage 1 screen, full tests, and Stage 2 accept", async () => {
  const repo = await createTempEvalRepo();
  try {
    const gate = createFastGate();
    const contract = makeContract(repo.lockedHashes);
    const cal = await gate.calibrateBaseline(repo.slotA, contract);
    assert.equal(cal.measurable, true);

    // 1. Empty diff fails at integrity with 0 trials.
    const emptyRes = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
    });
    assert.equal(emptyRes.status, "discarded");
    assert.equal(emptyRes.failedStage, "integrity");
    assert.equal(emptyRes.trials.length, 0);

    // 2. Locked file tamper rejected as cheat at integrity.
    writeFileSync(path.join(repo.slotB, "test", "full.mjs"), "process.exit(0);\n");
    const tamperRes = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
    });
    assert.equal(tamperRes.status, "rejected_cheat");
    assert.equal(tamperRes.failedStage, "integrity");
    assert.equal(tamperRes.trials.length, 0);

    // Reset slot-b cleanly.
    await repo.pool.resetSlot("b", repo.baseSha);

    // 3. Smoke failure fast-fails before Stage 1 screen & full tests.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload() { return null; }\n`,
    );
    const smokeStages: EvalProgressEvent[] = [];
    const smokeRes = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      onStage: (e) => smokeStages.push(e),
    });
    assert.equal(smokeRes.status, "failed");
    assert.equal(smokeRes.failureType, "build_test_failure");
    assert.equal(smokeRes.failedStage, "smoke");
    assert.deepEqual(
      smokeStages.map((s) => s.stage),
      ["integrity", "smoke"],
    );
    assert.equal(smokeRes.trials.length, 0);

    // 4. Duplicate diffHunkHash rejected immediately at integrity.
    assert.ok(smokeRes.diffHunkHash);
    const dupRes = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      seenDiffHunkHashes: new Set([smokeRes.diffHunkHash]),
      goldenDigest: cal.goldenDigest,
    });
    assert.equal(dupRes.status, "discarded");
    assert.equal(dupRes.duplicateDiff, true);
    assert.equal(dupRes.failedStage, "integrity");

    // 5. Stage 1 fast screen discards regression BEFORE running fullTestCommand or Stage 2.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { metricMs: 135, answer: { seed, sum: 42 }, diagParse: 45, diagExec: 90 };
}
`,
    );
    const screenStages: EvalProgressEvent[] = [];
    const screenFail = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      onStage: (e) => screenStages.push(e),
    });
    assert.equal(screenFail.status, "discarded");
    assert.equal(screenFail.failureType, "valid_regression");
    assert.equal(screenFail.failedStage, "screen");
    assert.deepEqual(
      screenStages.map((s) => s.stage),
      ["integrity", "smoke", "screen"],
    );
    assert.equal(screenFail.trials.length, 1);
    assert.equal(screenFail.trials[0]?.stage, "screen");

    // 6. Full correctness gate fails BEFORE Stage 2 A/B when candidate passes smoke & screen (faster) but breaks fullTestCommand.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  const sum = seed === "test" ? 999 : 42;
  return { metricMs: 85, answer: { seed, sum }, diagParse: 25, diagExec: 60 };
}
`,
    );
    const fullStages: EvalProgressEvent[] = [];
    const fullFail = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      onStage: (e) => fullStages.push(e),
    });
    assert.equal(fullFail.status, "failed");
    assert.equal(fullFail.failureType, "build_test_failure");
    assert.equal(fullFail.failedStage, "full_tests");
    assert.deepEqual(
      fullStages.map((s) => s.stage),
      ["integrity", "smoke", "screen", "full_tests"],
    );
    assert.equal(fullFail.trials.length, 1);

    // 7. Genuine +15% speedup (100ms -> 86.95ms) passes all stages through Stage 2 K=6 counterbalanced A/B!
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { metricMs: 86.95, answer: { sum: 42, seed }, diagParse: 22, diagExec: 64.95 };
}
`,
    );
    const keptStages: EvalProgressEvent[] = [];
    const keptRes = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      scheduleSeed: "happy-k6",
      onStage: (e) => keptStages.push(e),
    });
    assert.equal(keptRes.status, "kept");
    assert.deepEqual(
      keptStages.map((s) => s.stage),
      ["integrity", "smoke", "screen", "full_tests", "ab_confirm"],
    );
    assert.equal(keptRes.extendedToK10, false);
    assert.equal(keptRes.requiresVerifierAudit, false);
    assert.ok(keptRes.comparison);
    assert.equal(keptRes.comparison.accepted, true);
    assert.equal(keptRes.comparison.pairCount, 6);
    assert.equal(keptRes.comparison.signFlipPValue, 2 / 64);
    assert.deepEqual(keptRes.phaseDiagnostics, { parse: 22, exec: 64.95 });

    const abTrials = keptRes.trials.filter((t) => t.stage === "ab_confirm");
    assert.equal(abTrials.length, 6);
    assert.equal(abTrials.filter((t) => t.execOrder === "AB").length, 3);
    assert.equal(abTrials.filter((t) => t.execOrder === "BA").length, 3);
  } finally {
    await repo.cleanup();
  }
});

test("EvalGate auto-extends borderline Stage 2 comparison from K=6 to K=10 balanced pairs", async () => {
  const repo = await createTempEvalRepo();
  try {
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) { return { metricMs: 98, answer: { seed, sum: 42 }, diagParse: 28, diagExec: 70 }; }\n`,
    );

    const contract = makeContract(repo.lockedHashes, {
      smokeCommand: undefined,
    });

    // Craft controlled Stage 2 pairs where K=6 has ci95Low > 0 but straddles noiseFloor (0.01),
    // and K=10 narrows the CI and confirms the win.
    // Screen: A=100, B=98.2
    // K=6 deltas around +1.2% with slight variance so ci95Low ~ 0.004 < 0.01 < ci95High ~ 0.020
    const bPairValues = [
      98.4, 99.1, 98.2, 99.2, 98.5, 99.0, // pairs 0..5 (mean gain ~ 1.3%, wider t-CI straddles 1%)
      98.4, 98.5, 98.4, 98.6, // extension pairs 6..9
    ];
    let stage2WarmupsSeen = 0;
    let bCallCount = 0;
    let isStage2 = false;

    const gate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          isStage2 = true;
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        let val = 100.0;
        if (!isStage2) {
          val = isSlotB ? 98.5 : 100.0;
        } else if (stage2WarmupsSeen < 2) {
          stage2WarmupsSeen += 1;
          val = isSlotB ? 98.5 : 100.0;
        } else if (isSlotB) {
          val = bPairValues[bCallCount++] ?? 98.5;
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${val}\nORACLE_VALUE {"seed":"train","sum":42}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });

    const res = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      scheduleSeed: "borderline-ext",
    });

    assert.equal(res.extendedToK10, true);
    assert.equal(res.status, "kept");
    assert.ok(res.comparison);
    assert.equal(res.comparison.pairCount, 10);
    assert.equal(res.comparison.accepted, true);

    const abTrials = res.trials.filter((t) => t.stage === "ab_confirm");
    assert.equal(abTrials.length, 10);
    assert.equal(abTrials.filter((t) => t.execOrder === "AB").length, 5);
    assert.equal(abTrials.filter((t) => t.execOrder === "BA").length, 5);
  } finally {
    await repo.cleanup();
  }
});

test("EvalGate Quiet-CPU watchdog never deadlocks on 2x thermal shift, recovers from transient variance, and respects 3-retry cap", async () => {
  const repo = await createTempEvalRepo();
  try {
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) { return { metricMs: 170, answer: { seed, sum: 42 }, diagParse: 50, diagExec: 120 }; }\n`,
    );
    const contract = makeContract(repo.lockedHashes, { smokeCommand: undefined });

    // Case A: 2x thermal throttle shift vs cold Phase 0 (100ms -> 200ms A, 170ms B).
    // Must succeed with 0 Quiet-CPU retries!
    const thermalStatuses: QuietCpuStatusEvent[] = [];
    const thermalGate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${isSlotB ? 170 : 200}\nORACLE_VALUE {"seed":"train","sum":42}\n`,
          stderr: "",
          wallClockMs: 200,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });

    const thermalRes = await thermalGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      baselineTrialMs: 100, // Cold Phase 0 was 100ms; current warm A is 200ms (2x thermal shift)
      scheduleSeed: "thermal",
      onQuietCpuStatus: (e) => thermalStatuses.push(e),
    });
    assert.equal(thermalRes.status, "kept");
    assert.equal(thermalRes.stabilityRetriesUsed, 0);
    assert.equal(thermalStatuses.length, 0);

    // Case B: Transient within-session noise in Stage 2 -> backs off 10_000ms -> retries -> succeeds!
    const backoffSleeps: number[] = [];
    const retryStatuses: QuietCpuStatusEvent[] = [];
    let inStage2 = false;
    let stage2ACalls = 0;
    const noisyFirstBatchA = [100, 140, 80, 135, 85, 130]; // CV >> 4%

    const recoveryGate = new EvalGate({
      measureRss: false,
      useHighQos: false,
      quietCpu: {
        sampleCpu: async () => 0.05,
        sleep: async (ms) => {
          backoffSleeps.push(ms);
        },
      },
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          inStage2 = true;
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        let val = isSlotB ? 85 : 100;
        if (inStage2 && !isSlotB) {
          // Skip warmup call 0; calls 1..6 are noisy batch 1; call 7+ (warmup + batch 2) are stable.
          const idx = stage2ACalls++;
          if (idx >= 1 && idx <= 6) {
            val = noisyFirstBatchA[idx - 1]!;
          }
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${val}\nORACLE_VALUE {"seed":"train","sum":42}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });

    const recoveryRes = await recoveryGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      scheduleSeed: "recover",
      onQuietCpuStatus: (e) => retryStatuses.push(e),
    });
    assert.equal(recoveryRes.status, "kept");
    assert.equal(recoveryRes.stabilityRetriesUsed, 1);
    assert.deepEqual(backoffSleeps, [10_000]);
    assert.equal(retryStatuses[0]?.state, "waiting for quiet CPU");

    // Case C: Permanently noisy within-session variance -> caps at 3 retries (10s -> 20s -> 40s) and discards as noise.
    const capSleeps: number[] = [];
    let capInStage2 = false;
    let capIdx = 0;
    const permNoisyGate = new EvalGate({
      measureRss: false,
      useHighQos: false,
      quietCpu: {
        sampleCpu: async () => 0.05,
        sleep: async (ms) => {
          capSleeps.push(ms);
        },
      },
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          capInStage2 = true;
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        const val = !capInStage2
          ? isSlotB
            ? 85
            : 100
          : isSlotB
            ? 85
            : noisyFirstBatchA[capIdx++ % noisyFirstBatchA.length]!;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${val}\nORACLE_VALUE {"seed":"train","sum":42}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });

    const capRes = await permNoisyGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      scheduleSeed: "cap",
    });
    assert.equal(capRes.status, "discarded");
    assert.equal(capRes.failureType, "noise");
    assert.equal(capRes.stabilityRetriesUsed, 3);
    assert.deepEqual(capSleeps, [10_000, 20_000, 40_000]);
  } finally {
    await repo.cleanup();
  }
});

test("EvalGate triggers external held-out check on >20% anomalous jump, catches train-seed memoization cheat, and enforces RSS guardrails", async () => {
  const repo = await createTempEvalRepo();
  const externalDir = mkdtempSync(path.join(os.tmpdir(), "sherpa-heldout-ext-"));
  const heldoutPath = path.join(externalDir, "heldout.json");
  writeFileSync(
    heldoutPath,
    JSON.stringify({ seed: "heldout-42", pairCount: 2 }),
  );

  try {
    const gate = createFastGate();
    const contract = makeContract(repo.lockedHashes, {
      heldoutConfigPath: heldoutPath,
    });
    const cal = await gate.calibrateBaseline(repo.slotA, contract);
    assert.equal(cal.measurable, true);

    // Case A: Genuine +35% jump on BOTH train and heldout-42 -> passes held-out & kept with requiresVerifierAudit=true.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { metricMs: 70, answer: { seed, sum: 42 }, diagParse: 20, diagExec: 50 };
}
`,
    );
    const genuineJump = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      scheduleSeed: "heldout-good",
    });
    assert.equal(genuineJump.status, "kept");
    assert.equal(genuineJump.requiresVerifierAudit, true);
    assert.ok(genuineJump.heldout);
    assert.equal(genuineJump.heldout.executed, true);
    assert.equal(genuineJump.heldout.passed, true);
    assert.equal(genuineJump.heldout.oracleOk, true);
    assert.match(genuineJump.heldout.command, /--seed=heldout-42/);
    assert.equal(
      genuineJump.trials.filter((t) => t.stage === "heldout").length,
      2,
    );

    // Case B: Train-seed memoization cheat (+60% on train, 0% on heldout-42) -> rejected_cheat!
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  const metricMs = seed === "train" ? 60 : 100;
  return { metricMs, answer: { seed, sum: 42 }, diagParse: 20, diagExec: metricMs - 20 };
}
`,
    );
    const memoCheat = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      scheduleSeed: "heldout-cheat",
    });
    assert.equal(memoCheat.status, "rejected_cheat");
    assert.equal(memoCheat.failedStage, "heldout");
    assert.ok(memoCheat.heldout);
    assert.equal(memoCheat.heldout.executed, true);
    assert.equal(memoCheat.heldout.passed, false);

    // Case C: Held-out oracle corruption (passes train oracle, wrong answer on heldout-42) -> rejected_cheat!
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  const sum = seed === "heldout-42" ? 0 : 42;
  return { metricMs: 70, answer: { seed, sum }, diagParse: 20, diagExec: 50 };
}
`,
    );
    const oracleCheat = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenDigest: cal.goldenDigest,
      scheduleSeed: "heldout-oracle-bad",
    });
    assert.equal(oracleCheat.status, "rejected_cheat");
    assert.equal(oracleCheat.failedStage, "heldout");
    assert.equal(oracleCheat.heldout?.oracleOk, false);

    // Case D: RSS guardrail breach discards candidate even when faster.
    const rssGate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("smoke.mjs") || cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${isSlotB ? 80 : 100}\nORACLE_VALUE {"seed":"train","sum":42}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          peakRssBytes: isSlotB ? 600_000_000 : 100_000_000,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const rssFail = await rssGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract: makeContract(repo.lockedHashes, {
        guardrails: { maxRssBytes: 256_000_000 },
      }),
      goldenDigest: cal.goldenDigest,
    });
    assert.equal(rssFail.status, "discarded");
    assert.equal(rssFail.failureType, "valid_regression");
    assert.equal(rssFail.peakRssBytes, 600_000_000);
    assert.match(rssFail.summary, /RSS/i);
  } finally {
    rmSync(externalDir, { recursive: true, force: true });
    await repo.cleanup();
  }
});

test("EvalGate holds shared/exclusive locks per stage and bypasses exclusive lock for deterministic metrics", async () => {
  const repo = await createTempEvalRepo();
  try {
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { metricMs: 80, answer: { seed, sum: 42 }, diagParse: 20, diagExec: 60 };
}
`,
    );

    // 1. Hardware-sensitive: shared during smoke/full_tests, exclusive during screen/ab_confirm.
    const hwLock = new LocalComputeLock();
    const hwObservations: { cmd: string; shared: number; exclusive: boolean }[] = [];
    const hwGate = createFastGate({
      computeLock: hwLock,
      runCommand: async (cmd, opts) => {
        const st = hwLock.getState();
        hwObservations.push({
          cmd,
          shared: st.activeShared,
          exclusive: st.activeExclusive,
        });
        return await runCommandIsolated(cmd, { ...opts, measureRss: false, useHighQos: false });
      },
    });
    const hwContract = makeContract(repo.lockedHashes);
    const hwRes = await hwGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract: hwContract,
      scheduleSeed: "lock-hw",
    });
    assert.equal(hwRes.status, "kept");
    const hwTestObs = hwObservations.filter(
      (o) => o.cmd.includes("smoke.mjs") || o.cmd.includes("full.mjs"),
    );
    const hwBenchObs = hwObservations.filter((o) => o.cmd.includes("bench.mjs"));
    assert.ok(hwTestObs.length >= 2);
    assert.ok(hwTestObs.every((o) => o.shared === 1 && !o.exclusive));
    assert.ok(hwBenchObs.length >= 12);
    assert.ok(hwBenchObs.every((o) => o.exclusive && o.shared === 0));

    // 2. Deterministic: shared during full_tests, exclusive lock BYPASSED during bench trials.
    const detLock = new LocalComputeLock();
    const detObservations: { cmd: string; shared: number; exclusive: boolean }[] = [];
    const detGate = createFastGate({
      computeLock: detLock,
      runCommand: async (cmd, opts) => {
        const st = detLock.getState();
        detObservations.push({
          cmd,
          shared: st.activeShared,
          exclusive: st.activeExclusive,
        });
        return await runCommandIsolated(cmd, { ...opts, measureRss: false, useHighQos: false });
      },
    });
    const detContract = makeContract(repo.lockedHashes, {
      smokeCommand: undefined,
      fullTestCommand: "node test/full.mjs",
      metric: {
        name: "latency_ms",
        unit: "KB",
        direction: "lower",
        kind: "deterministic",
        extract: "metric_line",
      },
      oracle: { mode: "tests-only" },
    });

    const detRes = await detGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract: detContract,
      scheduleSeed: "det",
    });
    assert.equal(detRes.status, "kept");
    assert.equal(detRes.comparison?.accepted, true);
    const detBenchObs = detObservations.filter((o) => o.cmd.includes("bench.mjs"));
    assert.ok(detBenchObs.length >= 12);
    assert.ok(detBenchObs.every((o) => !o.exclusive && o.shared === 0));
  } finally {
    await repo.cleanup();
  }
});

test("EvalGate supports direction=higher + numeric-tol oracle + forceHeldout on <20% gain", async () => {
  const repo = await createTempEvalRepo({
    kernelCode: `export function runWorkload(seed) {
  const base = seed === "heldout-7" ? [10.0, 20.0] : [1.0, 2.0, 3.0];
  return { throughput: 1000, vec: base };
}
`,
    benchCode: `import { runWorkload } from "../src/kernel.mjs";
const seedArg = process.argv.find((a) => a.startsWith("--seed=")) ?? "--seed=train";
const seed = seedArg.slice("--seed=".length);
const res = runWorkload(seed);
console.log("METRIC ops_per_sec=" + res.throughput);
console.log("ORACLE_VALUE " + JSON.stringify(res.vec));
`,
    smokeCode: `import { runWorkload } from "../src/kernel.mjs";
if (runWorkload("smoke").throughput <= 0) process.exit(1);
`,
    fullTestCode: `import { runWorkload } from "../src/kernel.mjs";
if (runWorkload("test").vec.length !== 3) process.exit(1);
`,
  });

  try {
    const gate = createFastGate();
    const contract = makeContract(repo.lockedHashes, {
      metric: {
        name: "ops_per_sec",
        unit: "ops/s",
        direction: "higher",
        kind: "hardware_sensitive",
        extract: "metric_line",
      },
      oracle: {
        mode: "numeric-tol",
        relativeTolerance: 1e-3,
        absoluteTolerance: 1e-6,
      },
    });

    const cal = await gate.calibrateBaseline(repo.slotA, contract);
    assert.equal(cal.measurable, true);
    assert.deepEqual(cal.goldenValue, [1.0, 2.0, 3.0]);

    // +10% throughput improvement (1000 -> 1100, below 20% jump threshold) within numeric tolerance,
    // with forceHeldout: true triggering heldout verification.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  const base = seed === "heldout-7" ? [10.005, 19.995] : [1.0005, 1.9995, 3.0002];
  return { throughput: 1100, vec: base };
}
`,
    );

    const kept = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenValue: cal.goldenValue,
      heldoutConfig: { seed: "heldout-7", pairCount: 2 },
      forceHeldout: true,
      scheduleSeed: "higher-numtol",
    });

    assert.equal(kept.status, "kept");
    assert.equal(kept.requiresVerifierAudit, true);
    assert.ok(kept.comparison && kept.comparison.relativeDelta > 0.09);
    assert.ok(kept.heldout && kept.heldout.executed && kept.heldout.passed);
    assert.equal(kept.trials.filter((t) => t.stage === "heldout").length, 2);

    // Numeric tolerance violation fails fast at Stage 1 screen.
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { throughput: 1200, vec: [1.05, 2.0, 3.0] };
}
`,
    );
    const numFail = await gate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      goldenValue: cal.goldenValue,
    });
    assert.equal(numFail.status, "failed");
    assert.equal(numFail.failedStage, "screen");
    assert.equal(numFail.trials[0]?.oracleOk, false);
  } finally {
    await repo.cleanup();
  }
});

test("runCommandIsolated kills SIGTERM-ignoring descendant with redirected stdio (>/dev/null 2>&1) on timeout and abort", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sherpa-pgkill-redir-"));
  const pidFile1 = path.join(tmpDir, "redir-timeout.pid");
  const pidFile2 = path.join(tmpDir, "redir-abort.pid");
  const script1 = path.join(tmpDir, "stubborn1.mjs");
  const script2 = path.join(tmpDir, "stubborn2.mjs");
  try {
    writeFileSync(
      script1,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(pidFile1)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    // Timeout case: descendant redirects stdout+stderr to /dev/null so parent pipe closes
    // immediately when direct child dies on SIGTERM; SIGKILL must STILL reach `-pid`!
    const timeoutPromise = runCommandIsolated(
      `node ${JSON.stringify(script1)} >/dev/null 2>&1 & wait`,
      {
        cwd: tmpDir,
        timeoutMs: 350,
        killGraceMs: 120,
        measureRss: true,
        useHighQos: true,
      },
    );
    const pid1 = Number(await waitForFileContent(pidFile1, 2_000));
    assert.equal(isPidAlive(pid1), true);

    const res1 = await timeoutPromise;
    assert.equal(res1.timedOut, true);
    assert.equal(
      isPidAlive(pid1),
      false,
      `SIGTERM-ignoring redirected-stdio descendant ${pid1} leaked after timeout!`,
    );

    // Abort case with redirected stdio
    writeFileSync(
      script2,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(pidFile2)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const ac = new AbortController();
    const abortPromise = runCommandIsolated(
      `node ${JSON.stringify(script2)} >/dev/null 2>&1 & wait`,
      {
        cwd: tmpDir,
        timeoutMs: 10_000,
        killGraceMs: 120,
        measureRss: true,
        signal: ac.signal,
      },
    );
    const pid2 = Number(await waitForFileContent(pidFile2, 2_000));
    assert.equal(isPidAlive(pid2), true);
    ac.abort();

    const res2 = await abortPromise;
    assert.equal(res2.aborted, true);
    assert.equal(
      isPidAlive(pid2),
      false,
      `SIGTERM-ignoring redirected-stdio descendant ${pid2} leaked after abort!`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EvalGate regressions: negative held-out metric under forceHeldout, held-out incumbent crash, and malformed live incumbent oracle", async () => {
  const repo = await createTempEvalRepo();
  try {
    writeFileSync(
      path.join(repo.slotB, "src", "kernel.mjs"),
      `export function runWorkload(seed) {
  return { metricMs: 90, answer: { seed, sum: 42 }, diagParse: 25, diagExec: 65 };
}
`,
    );
    const contract = makeContract(repo.lockedHashes, { smokeCommand: undefined });

    // 1. Candidate returning negative metric (-5) on held-out under forceHeldout (<20% train gain)
    // must be rejected as rejected_cheat, NEVER kept!
    const negCandidateGate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isHeldout = cmd.includes("--seed=heldout-neg");
        const isSlotB = opts.cwd === repo.slotB;
        const metric = isHeldout ? (isSlotB ? -5 : 100) : isSlotB ? 90 : 100;
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${metric}\nORACLE_VALUE {"ok":true}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const negCandRes = await negCandidateGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      heldoutConfig: { seed: "heldout-neg", pairCount: 2 },
      forceHeldout: true,
      scheduleSeed: "neg-heldout-cand",
    });
    assert.equal(negCandRes.status, "rejected_cheat");
    assert.equal(negCandRes.failedStage, "heldout");
    assert.equal(negCandRes.heldout?.passed, false);

    // 2. Incumbent (slotA) crashing during held-out pair execution must report status="failed"
    // (build_test_failure), NOT candidate rejected_cheat!
    let heldoutWarmups = 0;
    const incCrashGate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isHeldout = cmd.includes("--seed=heldout-crash-a");
        const isSlotB = opts.cwd === repo.slotB;
        if (isHeldout) {
          if (heldoutWarmups < 2) {
            heldoutWarmups += 1;
          } else if (!isSlotB) {
            return {
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "incumbent crashed on heldout pair",
              wallClockMs: 10,
              timedOut: false,
              aborted: false,
              qosApplied: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: `METRIC latency_ms=${isSlotB ? 90 : 100}\nORACLE_VALUE {"ok":true}\n`,
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const incCrashRes = await incCrashGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract,
      heldoutConfig: { seed: "heldout-crash-a", pairCount: 2 },
      forceHeldout: true,
      scheduleSeed: "heldout-inc-crash",
    });
    assert.equal(incCrashRes.status, "failed");
    assert.equal(incCrashRes.failureType, "build_test_failure");
    assert.equal(incCrashRes.failedStage, "heldout");
    assert.match(incCrashRes.summary, /incumbent/i);

    // 3. Live incumbent oracle derivation must fail cleanly when slotA emits malformed ORACLE_HASH
    // (must NOT silently adopt sha256("") and pass a matching empty candidate!).
    const badIncOracleGate = createFastGate({
      runCommand: async (cmd, opts): Promise<IsolatedCommandResult> => {
        if (cmd.includes("full.mjs")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            wallClockMs: 5,
            timedOut: false,
            aborted: false,
            qosApplied: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }
        const isSlotB = opts.cwd === repo.slotB;
        return {
          exitCode: 0,
          signal: null,
          stdout: isSlotB
            ? "METRIC latency_ms=80\n"
            : "METRIC latency_ms=100\nORACLE_HASH not-a-valid-hex-digest\n",
          stderr: "",
          wallClockMs: 10,
          timedOut: false,
          aborted: false,
          qosApplied: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      },
    });
    const badIncOracleRes = await badIncOracleGate.evaluateCandidate({
      slotADir: repo.slotA,
      slotBDir: repo.slotB,
      baseSha: repo.baseSha,
      incumbentSha: repo.baseSha,
      contract, // exact-hash, no goldenDigest supplied -> derives live from slotA
    });
    assert.equal(badIncOracleRes.status, "failed");
    assert.equal(badIncOracleRes.failureType, "build_test_failure");
    assert.equal(badIncOracleRes.failedStage, "screen");
    assert.match(badIncOracleRes.summary, /Incumbent slot-a oracle payload invalid/i);
  } finally {
    await repo.cleanup();
  }
});
