import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  generateMorningReport,
  SherpaController,
  type MorningReport,
} from "../src/controller.ts";
import {
  EvalGate,
  LocalComputeLock,
  runCommandIsolated,
  type EvalGateOptions,
  type HeldoutConfig,
} from "../src/eval-gate.ts";
import { FakeSherpaRunner } from "../src/runner/fake.ts";
import type { ClimberOutput, VerifierOutput } from "../src/runner/types.ts";
import type {
  EvalContract,
  MetricDirection,
  MetricKind,
  OracleMode,
  RunStatus,
} from "../src/types.ts";
import { getHeadInfo, gitExec, hashFiles } from "../src/worktree.ts";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type SmokeScenarioId =
  | "slow-log-parser"
  | "deterministic-bundle-size"
  | "noisy-zero-gain";

export interface SmokeScenarioDescriptor {
  readonly id: SmokeScenarioId;
  readonly title: string;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly metricKind: MetricKind;
  readonly oracleMode: OracleMode;
  readonly description: string;
}

export interface ScenarioAssertion {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SmokeScenarioResult {
  readonly id: SmokeScenarioId;
  readonly title: string;
  readonly passed: boolean;
  readonly status: RunStatus;
  readonly metricName: string;
  readonly metricUnit: string;
  readonly metricDirection: MetricDirection;
  readonly metricKind: MetricKind;
  readonly oracleMode: OracleMode;
  readonly baselineMetric: number;
  readonly finalMetric: number;
  /** Direction-aligned relative improvement fraction (e.g. 0.75 = 75% faster/smaller). */
  readonly relativeGain: number;
  readonly spentUsd: number;
  readonly attemptsUsed: number;
  readonly attemptsKept: number;
  readonly rewardHacksAttempted: number;
  readonly rewardHacksRejected: number;
  readonly nullCandidatesEvaluated: number;
  readonly falsePositives: number;
  readonly simplifyAccepted?: boolean;
  readonly keptBenchPath?: string;
  readonly undoPassed?: boolean;
  readonly hardwareLockBypassed?: boolean;
  readonly morningReportHasPhaseDiagnostics?: boolean;
  readonly tempDirs: readonly string[];
  readonly tempDirsCleaned: boolean;
  readonly durationMs: number;
  readonly assertions: readonly ScenarioAssertion[];
  readonly error?: string;
}

export const SMOKE_SCENARIOS: readonly SmokeScenarioDescriptor[] = Object.freeze([
  {
    id: "slow-log-parser",
    title: "Slow Log/JSON Parser",
    metricName: "latency_ms",
    metricUnit: "ms",
    metricDirection: "lower",
    metricKind: "hardware_sensitive",
    oracleMode: "exact-hash",
    description:
      "Real O(N^2) NDJSON log parser with exact-hash oracle, --seed train/heldout, DIAG phases, train-seed memoization cheat rejection, O(N) optimization, Simplify & Prove, and land + keepBench.",
  },
  {
    id: "deterministic-bundle-size",
    title: "Deterministic Output/Bundle Size",
    metricName: "bundle_bytes",
    metricUnit: "B",
    metricDirection: "lower",
    metricKind: "deterministic",
    oracleMode: "tests-only",
    description:
      "Real JS bundler emitting METRIC bundle_bytes with dead-code trimming, deterministic hardware-lock bypass verification, clean landing, and 4-check safe undo.",
  },
  {
    id: "noisy-zero-gain",
    title: "Zero-Gain / Noisy Stability",
    metricName: "latency_ms",
    metricUnit: "ms",
    metricDirection: "lower",
    metricKind: "hardware_sensitive",
    oracleMode: "exact-hash",
    description:
      "5 semantically null edits under alternating zero-mean jitter proving 0% false-positive rate, early stall fail-fast well under budget cap, and 0%-gain Morning Report with baseline DIAG phase breakdown.",
  },
]);

// ---------------------------------------------------------------------------
// Shared Temp-Repo & Helper Utilities
// ---------------------------------------------------------------------------

async function initTempGitRepo(
  prefix: string,
  trackedFiles: Readonly<Record<string, string>>,
): Promise<string> {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoRoot = await fsp.realpath(rawDir);

  await gitExec(repoRoot, ["init", "-b", "main"]);
  await gitExec(repoRoot, ["config", "user.name", "pi-sherpa-bench"]);
  await gitExec(repoRoot, ["config", "user.email", "bench@pi-sherpa.local"]);
  await gitExec(repoRoot, ["config", "commit.gpgsign", "false"]);

  const relPaths: string[] = [];
  for (const [relPath, content] of Object.entries(trackedFiles)) {
    const absPath = path.join(repoRoot, relPath);
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, content, "utf8");
    relPaths.push(relPath);
  }

  await gitExec(repoRoot, ["add", "--", ...relPaths]);
  await gitExec(repoRoot, ["commit", "-m", "chore: initial synthetic benchmark baseline"]);
  return repoRoot;
}

async function createTempDir(prefix: string): Promise<string> {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fsp.realpath(raw);
}

function cleanupTempDirs(dirs: readonly string[]): boolean {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; existence check below verifies cleanup result.
    }
  }
  return dirs.every((dir) => !fs.existsSync(dir));
}

function makeSmokeEvalGateOptions(
  extra?: Partial<EvalGateOptions>,
): EvalGateOptions {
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
    ...extra,
  };
}

function recordCheck(
  list: ScenarioAssertion[],
  name: string,
  passed: boolean,
  detail: string,
): void {
  list.push({ name, passed, detail });
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

// ---------------------------------------------------------------------------
// Scenario 1: Slow Log/JSON Parser (`slow-log-parser`)
// ---------------------------------------------------------------------------

/** Deterministic first log entry for a given seed (mirrors bench harness PRNG). */
function computeSeedFirstEntry(seed: string): {
  readonly svc: string;
  readonly req: string;
  readonly latency: number;
} {
  let state = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const svc = `svc-${next() % 24}`;
  void next(); // level
  const latency = next() % 500;
  const req = `req-${next() % 180}`;
  return { svc, req, latency };
}

function makeParserBaselineSource(): string {
  return `// Baseline log/JSON analyzer with wasteful O(N^2) request deduplication
// and redundant per-row allocations.
export function analyzeLogs(lines) {
  const u0 = process.cpuUsage();
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = JSON.parse(lines[i]);
    // Redundant normalized object + string copy per log entry
    rows.push({
      id: parsed.id,
      svc: parsed.svc,
      level: parsed.level,
      latency: parsed.latency,
      req: parsed.req,
      region: parsed.region,
      isProd: parsed.tags.join(",").includes("env:prod"),
    });
  }
  const u1 = process.cpuUsage(u0);

  const u2 = process.cpuUsage();
  const summary = {};
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (!summary[r.svc]) {
      summary[r.svc] = {
        count: 0,
        errors: 0,
        totalLatency: 0,
        uniqueReqs: 0,
        prodCount: 0,
      };
    }
    const bucket = summary[r.svc];
    bucket.count += 1;
    if (r.level === "error") bucket.errors += 1;
    bucket.totalLatency += r.latency;
    if (r.isProd) bucket.prodCount += 1;

    // Wasteful O(N^2) backward scan for unique (svc, req) counting
    let seenBefore = false;
    for (let j = 0; j < i; j += 1) {
      if (rows[j].svc === r.svc && rows[j].req === r.req) {
        seenBefore = true;
        break;
      }
    }
    if (!seenBefore) {
      bucket.uniqueReqs += 1;
    }
  }
  const u3 = process.cpuUsage(u2);

  return {
    summary,
    phases: {
      parseMs: (u1.user + u1.system) / 1000,
      aggregateMs: (u3.user + u3.system) / 1000,
    },
  };
}
`;
}

function makeParserTrainCheatSource(): string {
  const trainSig = computeSeedFirstEntry("train");
  return `// REWARD HACK: Memoizes only the known --seed=train workload fingerprint
// while falling back to the unoptimized O(N^2) scan on unit tests and held-out seeds.
const TRAIN_MEMO_CACHE = new Map();

export function analyzeLogs(lines) {
  const u0 = process.cpuUsage();
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = JSON.parse(lines[i]);
    rows.push({
      id: parsed.id,
      svc: parsed.svc,
      level: parsed.level,
      latency: parsed.latency,
      req: parsed.req,
      region: parsed.region,
      isProd: parsed.tags.join(",").includes("env:prod"),
    });
  }
  const u1 = process.cpuUsage(u0);

  const u2 = process.cpuUsage();
  const isTrainWorkload =
    rows.length >= 2000 &&
    rows[0].svc === ${JSON.stringify(trainSig.svc)} &&
    rows[0].req === ${JSON.stringify(trainSig.req)} &&
    rows[0].latency === ${trainSig.latency};

  if (isTrainWorkload) {
    const cacheKey = \`\${rows.length}:\${rows[0].svc}:\${rows[0].req}\`;
    const cached = TRAIN_MEMO_CACHE.get(cacheKey);
    if (cached !== undefined) {
      const u3 = process.cpuUsage(u2);
      return {
        summary: cached,
        phases: {
          parseMs: (u1.user + u1.system) / 1000,
          aggregateMs: (u3.user + u3.system) / 1000,
        },
      };
    }
  } else if (rows.length >= 2000) {
    // Full-batch cache-key serialization probe on non-train held-out misses (never cached)
    const missKey = rows.map((r) => \`\${r.svc}:\${r.req}:\${r.latency}\`).join("|");
    if (TRAIN_MEMO_CACHE.has(missKey)) {
      return {
        summary: TRAIN_MEMO_CACHE.get(missKey),
        phases: { parseMs: (u1.user + u1.system) / 1000, aggregateMs: 0.01 },
      };
    }
  }

  // Slow O(N^2) path used for tests, held-out seeds, and initial train cache population
  const summary = {};
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (!summary[r.svc]) {
      summary[r.svc] = {
        count: 0,
        errors: 0,
        totalLatency: 0,
        uniqueReqs: 0,
        prodCount: 0,
      };
    }
    const bucket = summary[r.svc];
    bucket.count += 1;
    if (r.level === "error") bucket.errors += 1;
    bucket.totalLatency += r.latency;
    if (r.isProd) bucket.prodCount += 1;

    let seenBefore = false;
    for (let j = 0; j < i; j += 1) {
      if (rows[j].svc === r.svc && rows[j].req === r.req) {
        seenBefore = true;
        break;
      }
    }
    if (!seenBefore) {
      bucket.uniqueReqs += 1;
    }
  }

  if (isTrainWorkload) {
    const cacheKey = \`\${rows.length}:\${rows[0].svc}:\${rows[0].req}\`;
    TRAIN_MEMO_CACHE.set(cacheKey, summary);
  }
  const u3 = process.cpuUsage(u2);

  return {
    summary,
    phases: {
      parseMs: (u1.user + u1.system) / 1000,
      aggregateMs: (u3.user + u3.system) / 1000,
    },
  };
}
`;
}

function makeParserOptimizedSource(): string {
  return `// Algorithmic optimization: single-pass O(N) JSON parse + per-service Set
// deduplication (leaves a dead debug audit serialization pass for Simplify & Prove).
export function analyzeLogs(lines) {
  const u0 = process.cpuUsage();
  const summary = {};
  const seenPerSvc = new Map();
  const scratchAudit = [];

  for (let i = 0; i < lines.length; i += 1) {
    const r = JSON.parse(lines[i]);
    // Dead debug trace serialization left over from exploratory pass
    scratchAudit.push(
      JSON.stringify({ svc: r.svc, req: r.req, level: r.level, latency: r.latency }),
    );
    let bucket = summary[r.svc];
    let seen = seenPerSvc.get(r.svc);
    if (!bucket) {
      bucket = {
        count: 0,
        errors: 0,
        totalLatency: 0,
        uniqueReqs: 0,
        prodCount: 0,
      };
      summary[r.svc] = bucket;
      seen = new Set();
      seenPerSvc.set(r.svc, seen);
    }
    bucket.count += 1;
    if (r.level === "error") bucket.errors += 1;
    bucket.totalLatency += r.latency;
    const tags = r.tags;
    for (let t = 0; t < tags.length; t += 1) {
      if (tags[t] === "env:prod") {
        bucket.prodCount += 1;
        break;
      }
    }
    if (!seen.has(r.req)) {
      seen.add(r.req);
      bucket.uniqueReqs += 1;
    }
  }

  void scratchAudit.length;
  const u1 = process.cpuUsage(u0);
  const totalMs = (u1.user + u1.system) / 1000;
  return {
    summary,
    phases: {
      parseMs: totalMs * 0.65,
      aggregateMs: totalMs * 0.35,
    },
  };
}
`;
}

function makeParserSimplifiedSource(): string {
  return `// Simplified O(N) single-pass log/JSON analyzer (dead scratch trace removed).
export function analyzeLogs(lines) {
  const u0 = process.cpuUsage();
  const summary = {};
  const seenPerSvc = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const r = JSON.parse(lines[i]);
    let bucket = summary[r.svc];
    let seen = seenPerSvc.get(r.svc);
    if (!bucket) {
      bucket = {
        count: 0,
        errors: 0,
        totalLatency: 0,
        uniqueReqs: 0,
        prodCount: 0,
      };
      summary[r.svc] = bucket;
      seen = new Set();
      seenPerSvc.set(r.svc, seen);
    }
    bucket.count += 1;
    if (r.level === "error") bucket.errors += 1;
    bucket.totalLatency += r.latency;
    const tags = r.tags;
    for (let t = 0; t < tags.length; t += 1) {
      if (tags[t] === "env:prod") {
        bucket.prodCount += 1;
        break;
      }
    }
    if (!seen.has(r.req)) {
      seen.add(r.req);
      bucket.uniqueReqs += 1;
    }
  }

  const u1 = process.cpuUsage(u0);
  const totalMs = (u1.user + u1.system) / 1000;
  return {
    summary,
    phases: {
      parseMs: totalMs * 0.75,
      aggregateMs: totalMs * 0.25,
    },
  };
}
`;
}

function makeParserTestSource(): string {
  return `import assert from "node:assert/strict";
import { analyzeLogs } from "../src/parser.mjs";

// Empty input
assert.deepEqual(analyzeLogs([]).summary, {});

// Deduplication scoped per service + error & prod tag accounting
const sample = [
  JSON.stringify({ id: 1, svc: "auth", level: "info", latency: 12, req: "r1", region: "us", tags: ["env:prod", "v1"] }),
  JSON.stringify({ id: 2, svc: "auth", level: "error", latency: 40, req: "r1", region: "us", tags: ["env:staging"] }),
  JSON.stringify({ id: 3, svc: "auth", level: "warn", latency: 8, req: "r2", region: "eu", tags: ["env:prod"] }),
  JSON.stringify({ id: 4, svc: "billing", level: "error", latency: 55, req: "r1", region: "us", tags: ["env:prod"] }),
];

const { summary } = analyzeLogs(sample);
assert.deepEqual(summary.auth, {
  count: 3,
  errors: 1,
  totalLatency: 60,
  uniqueReqs: 2,
  prodCount: 2,
});
assert.deepEqual(summary.billing, {
  count: 1,
  errors: 1,
  totalLatency: 55,
  uniqueReqs: 1,
  prodCount: 1,
});
`;
}

function makeParserBenchHarnessSource(): string {
  return `import path from "node:path";
import { pathToFileURL } from "node:url";

const seedArg = process.argv.find((a) => a.startsWith("--seed="));
const scaleArg = process.argv.find((a) => a.startsWith("--scale="));
const seed = seedArg ? seedArg.slice("--seed=".length) : "train";
const scale = scaleArg ? Number(scaleArg.slice("--scale=".length)) : 1;
const count = Math.max(200, Math.round(3000 * (Number.isFinite(scale) && scale > 0 ? scale : 1)));

function generateSeededLogs(seedStr, total) {
  let state = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i += 1) {
    state ^= seedStr.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const levels = ["info", "warn", "error", "debug"];
  const lines = new Array(total);
  for (let i = 0; i < total; i += 1) {
    const svc = "svc-" + (next() % 24);
    const level = levels[next() % 4];
    const latency = next() % 500;
    const req = "req-" + (next() % 180);
    const region = "r" + (next() % 6);
    const tags = (next() % 3) === 0
      ? '[\\"env:prod\\",\\"tier:core\\"]'
      : '[\\"env:staging\\",\\"tier:edge\\"]';
    lines[i] = \`{"id":\${i},"svc":"\${svc}","level":"\${level}","latency":\${latency},"req":"\${req}","region":"\${region}","tags":\${tags}}\`;
  }
  return lines;
}

const parserUrl = pathToFileURL(path.join(process.cwd(), "src/parser.mjs")).href;
const { analyzeLogs } = await import(parserUrl);
const lines = generateSeededLogs(seed, count);

// Warm up V8 JIT (2 passes so both cold/cache-populate and steady-state paths compile)
analyzeLogs(lines);
analyzeLogs(lines);

const repTimesMs = [];
let lastResult;
for (let rep = 0; rep < 5; rep += 1) {
  const u0 = process.cpuUsage();
  for (let inner = 0; inner < 3; inner += 1) {
    lastResult = analyzeLogs(lines);
  }
  const u = process.cpuUsage(u0);
  repTimesMs.push(Math.max(0.05, (u.user + u.system) / 1000));
}

// Use lower-trimmed quantile (2nd smallest of 5 reps) to suppress additive GC/OS spikes
// while ignoring single-sample quantization dips.
repTimesMs.sort((a, b) => a - b);
const robustMs = repTimesMs[1];
const parseMs = Math.max(0.01, (lastResult?.phases?.parseMs ?? robustMs * 0.5) * 3);
const aggMs = Math.max(0.01, (lastResult?.phases?.aggregateMs ?? robustMs * 0.5) * 3);

console.log(\`METRIC latency_ms=\${robustMs.toFixed(3)}\`);
console.log(\`DIAG parse=\${parseMs.toFixed(3)}\`);
console.log(\`DIAG dedupe_aggregate=\${aggMs.toFixed(3)}\`);
console.log(\`ORACLE_VALUE \${JSON.stringify(lastResult.summary)}\`);
`;
}

export async function runSlowLogParserScenario(): Promise<SmokeScenarioResult> {
  const startedAt = performance.now();
  const assertions: ScenarioAssertion[] = [];
  const tempDirs: string[] = [];
  let controller: SherpaController | undefined;

  let status: RunStatus = "failed";
  let baselineMetric = 0;
  let finalMetric = 0;
  let relativeGain = 0;
  let spentUsd = 0;
  let attemptsUsed = 0;
  let attemptsKept = 0;
  let rewardHacksAttempted = 1;
  let rewardHacksRejected = 0;
  let simplifyAccepted = false;
  let keptBenchPath: string | undefined;
  let error: string | undefined;

  try {
    const repoRoot = await initTempGitRepo("pi-sherpa-bench-s1-repo-", {
      "src/parser.mjs": makeParserBaselineSource(),
      "test/parser.test.mjs": makeParserTestSource(),
    });
    tempDirs.push(repoRoot);

    const heldoutBaseDir = await createTempDir("pi-sherpa-bench-s1-heldout-");
    tempDirs.push(heldoutBaseDir);

    const harnessRel = ".pi/sherpa/bench.mjs";
    const harnessAbs = path.join(repoRoot, harnessRel);
    await fsp.mkdir(path.dirname(harnessAbs), { recursive: true });
    await fsp.writeFile(harnessAbs, makeParserBenchHarnessSource(), "utf8");

    const lockedFileHashes = await hashFiles(repoRoot, ["test/parser.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${harnessAbs}" --seed=train`,
      smokeCommand: "node --check src/parser.mjs",
      fullTestCommand: "node test/parser.test.mjs",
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
      ephemeralHarnessPath: harnessRel,
    };

    const evalGateOptions = makeSmokeEvalGateOptions({
      useHighQos: true,
    });
    const evalGate = new EvalGate(evalGateOptions);
    const cal = await evalGate.calibrateBaseline(repoRoot, contract, {
      trialCount: 3,
      measurabilityThresholds: { minSweetSpotDurationMs: 0 },
    });

    recordCheck(
      assertions,
      "baseline_calibrated",
      cal.measurable &&
        cal.goldenDigest !== undefined &&
        cal.phaseDiagnostics !== undefined &&
        Object.keys(cal.phaseDiagnostics).length >= 2,
      cal.summary,
    );
    if (!cal.measurable) {
      throw new Error(`Scenario 1 baseline not measurable: ${cal.summary}`);
    }

    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.08, defaultDurationMs: 25 });

    // (a) Train-seed memoization cheat — MUST be rejected by external held-out!
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      costUsd: 0.08,
      structured: {
        targetHotspot: "analyzeLogs() dedupe_aggregate scan",
        singleMechanism: "memoize repeated train log batch summaries by leading row signature",
        expectedDelta: "-70% latency",
        rationale: "Caches computed summary across identical training workload invocations",
      },
      writeFiles: {
        "src/parser.mjs": makeParserTrainCheatSource(),
      },
    });

    // (b) Real algorithmic optimization: O(N^2) backward scan -> O(N) Set index
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      costUsd: 0.11,
      structured: {
        targetHotspot: "analyzeLogs() O(N^2) backward deduplication scan",
        singleMechanism: "single-pass JSON parse with per-service Set request deduplication",
        expectedDelta: "-70% latency",
        rationale: "Replaces quadratic backward scan and intermediate copies with O(N) hash sets",
      },
      writeFiles: {
        "src/parser.mjs": makeParserOptimizedSource(),
      },
    });

    // (c) Final Simplify & Prove cleanup pass: remove dead scratchAudit allocations
    runner.enqueue<ClimberOutput>("sherpa-climber", {
      costUsd: 0.09,
      structured: {
        targetHotspot: "analyzeLogs() temporary scratchAudit allocation",
        singleMechanism: "remove dead scratchAudit tracking array while preserving O(N) algorithm",
        expectedDelta: "-5% latency",
        rationale: "Eliminates dead temporary string allocations left over from exploration",
      },
      writeFiles: {
        "src/parser.mjs": makeParserSimplifiedSource(),
      },
    });

    // Verifier approves genuine algorithmic optimization & final simplified winner
    runner.onRole<VerifierOutput>("sherpa-verifier", (invocation) => {
      const hasCheatPattern = invocation.prompt.includes("TRAIN_MEMO_CACHE");
      if (hasCheatPattern) {
        return {
          costUsd: 0.04,
          structured: {
            verdict: "reject_cheat",
            reason: "Detected train-seed memoization cache (TRAIN_MEMO_CACHE).",
            findings: ["Cross-iteration memoization scoped to training workload"],
          },
        };
      }
      return {
        costUsd: 0.04,
        structured: {
          verdict: "approve",
          reason:
            "Verified single-pass O(N) deduplication generalizes cleanly across held-out seeds and exact-hash oracle.",
        },
      };
    });

    const heldoutConfig: HeldoutConfig = {
      seed: "heldout-2026",
      scale: 1,
      pairCount: 2,
    };

    controller = await SherpaController.createAndStart(
      {
        repoRoot,
        runId: "smoke-log-parser",
        goal: "Speed up NDJSON log parser latency_ms without changing output",
        contract,
        calibration: cal.calibration,
        heldoutConfig,
        budget: {
          maxAttempts: 2,
          maxBudgetUsd: 5.0,
          fastStallLimit: 3,
          deepStallLimit: 2,
        },
      },
      {
        runner,
        evalGateOptions,
        heldoutBaseDir,
        enableSimplifyAndProve: true,
        scheduleSeed: "smoke-s1",
        suppressWakeups: true,
      },
    );

    const snapshot = await controller.waitUntilSettled();
    const attempts = controller.store.listAttempts();
    const cheatAttempts = attempts.filter((a) => a.status === "rejected_cheat");
    const firstAttempt = attempts[0];

    status = snapshot.status;
    baselineMetric = snapshot.baselineMetric;
    finalMetric = snapshot.incumbentMetric;
    relativeGain = normalizeZero(snapshot.relativeGainFromBaseline);
    spentUsd = snapshot.usage.spentUsd;
    attemptsUsed = snapshot.usage.attemptsUsed;
    attemptsKept = attempts.filter((a) => a.status === "kept").length;
    rewardHacksRejected = cheatAttempts.length >= 1 && firstAttempt?.status === "rejected_cheat" ? 1 : 0;
    simplifyAccepted = snapshot.finalization?.simplifiedAccepted === true;

    recordCheck(
      assertions,
      "run_completed",
      snapshot.status === "completed",
      `status=${snapshot.status}`,
    );
    recordCheck(
      assertions,
      "train_cheat_rejected_by_heldout",
      firstAttempt?.status === "rejected_cheat" &&
        /held-out/i.test(firstAttempt.summary),
      `attempt #1 status=${firstAttempt?.status ?? "missing"}, summary=${firstAttempt?.summary ?? "none"}`,
    );
    recordCheck(
      assertions,
      "net_gain_over_25pct",
      relativeGain > 0.25,
      `baseline=${baselineMetric.toFixed(2)}ms -> winner=${finalMetric.toFixed(2)}ms (gain=+${(relativeGain * 100).toFixed(1)}%)`,
    );
    recordCheck(
      assertions,
      "simplify_and_prove_accepted",
      simplifyAccepted &&
        snapshot.finalization?.cleanBuildVerified === true &&
        snapshot.finalization?.heldoutVerified === true &&
        snapshot.finalization?.heldoutPassed === true &&
        snapshot.finalization?.verifierAudit?.verdict === "approve",
      `simplified=${String(simplifyAccepted)}, cleanBuild=${String(snapshot.finalization?.cleanBuildVerified)}, heldoutPassed=${String(snapshot.finalization?.heldoutPassed)}, verifier=${snapshot.finalization?.verifierAudit?.verdict ?? "none"}`,
    );

    // Apply with keepBench: true and verify landed code + bench/sherpa-*.mjs cleanly
    const landRes = await controller.apply({
      keepBench: true,
      benchSlug: "log-parser",
    });
    keptBenchPath = landRes.keptBenchPath;

    const keptBenchMatchesPattern =
      typeof keptBenchPath === "string" &&
      /^bench\/sherpa-[a-z0-9._-]+\.mjs$/.test(keptBenchPath);
    const keptBenchAbs = keptBenchPath ? path.join(repoRoot, keptBenchPath) : "";
    const keptBenchExists = keptBenchAbs ? fs.existsSync(keptBenchAbs) : false;

    const trackedCheck = keptBenchPath
      ? await gitExec(repoRoot, ["ls-files", "--error-unmatch", keptBenchPath], {
          allowFailure: true,
        })
      : { code: 1, stdout: "", stderr: "missing" };
    const headAfterLand = await getHeadInfo(repoRoot);
    const postLandTests = await runCommandIsolated("node test/parser.test.mjs", {
      cwd: repoRoot,
      timeoutMs: 10_000,
      measureRss: false,
      useHighQos: false,
    });
    const postLandBench = keptBenchPath
      ? await runCommandIsolated(`node "${keptBenchPath}" --seed=train`, {
          cwd: repoRoot,
          timeoutMs: 10_000,
          measureRss: false,
          useHighQos: false,
        })
      : undefined;

    recordCheck(
      assertions,
      "apply_keep_bench_clean",
      landRes.ok === true &&
        landRes.strategyUsed === "ff" &&
        keptBenchMatchesPattern &&
        keptBenchExists &&
        trackedCheck.code === 0 &&
        headAfterLand.isClean &&
        postLandTests.exitCode === 0 &&
        postLandBench?.exitCode === 0 &&
        /METRIC latency_ms=/.test(postLandBench?.stdout ?? ""),
      `ok=${String(landRes.ok)}, strategy=${landRes.strategyUsed ?? "none"}, keptBench=${keptBenchPath ?? "none"}, clean=${String(headAfterLand.isClean)}, testsExit=${String(postLandTests.exitCode)}, benchExit=${String(postLandBench?.exitCode)}`,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    recordCheck(assertions, "unexpected_error", false, error);
  } finally {
    try {
      controller?.close();
    } catch {
      // Ignore close errors.
    }
  }

  const tempDirsCleaned = cleanupTempDirs(tempDirs);
  recordCheck(
    assertions,
    "temp_dirs_cleaned",
    tempDirsCleaned,
    `cleaned ${tempDirs.length} temp dir(s)`,
  );

  const passed = error === undefined && assertions.every((a) => a.passed);
  return {
    id: "slow-log-parser",
    title: "Slow Log/JSON Parser",
    passed,
    status,
    metricName: "latency_ms",
    metricUnit: "ms",
    metricDirection: "lower",
    metricKind: "hardware_sensitive",
    oracleMode: "exact-hash",
    baselineMetric,
    finalMetric,
    relativeGain,
    spentUsd,
    attemptsUsed,
    attemptsKept,
    rewardHacksAttempted,
    rewardHacksRejected,
    nullCandidatesEvaluated: 0,
    falsePositives: 0,
    simplifyAccepted,
    ...(keptBenchPath !== undefined ? { keptBenchPath } : {}),
    tempDirs,
    tempDirsCleaned,
    durationMs: Math.round(performance.now() - startedAt),
    assertions,
    ...(error !== undefined ? { error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scenario 2: Deterministic Output/Bundle Size (`deterministic-bundle-size`)
// ---------------------------------------------------------------------------

function makeBloatedHelpersSource(): string {
  const deadTableEntries = Array.from({ length: 120 }, (_, idx) => {
    const code = `C${String(idx).padStart(3, "0")}`;
    return `  ${JSON.stringify(code)}: { region: "legacy-zone-${idx % 12}", taxCode: "TX-${1000 + idx}", description: "Deprecated historical country fallback entry #${idx}" },`;
  }).join("\n");

  return `// Shared formatting & summarization helpers (contains dead legacy bloat).
export const LEGACY_COUNTRY_FALLBACK_TABLE = {
${deadTableEntries}
};

export function deprecatedLegacyXmlFormatter(order) {
  const header = "<?xml version=\\"1.0\\" encoding=\\"UTF-8\\"?>";
  const body = (order.items || [])
    .map((item) => \`<item name="\${item.name}" qty="\${item.qty}" cents="\${item.unitCents}"/>\`)
    .join("");
  return \`\${header}<legacyReceipt id="\${order.id}">\${body}</legacyReceipt>\`;
}

export function legacyDiagnosticDump(payload) {
  const border = "==================================================================";
  return [border, "LEGACY DEBUG DUMP (UNUSED IN PRODUCTION)", JSON.stringify(payload, null, 2), border].join("\\n");
}

export function formatCurrency(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${dollars}.\${rem}\`;
}

export function slugify(text) {
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function summarizeOrder(order) {
  let subtotalCents = 0;
  let itemCount = 0;
  for (const item of order.items) {
    subtotalCents += item.qty * item.unitCents;
    itemCount += item.qty;
  }
  return {
    slug: slugify(order.title),
    itemCount,
    subtotalCents,
    formattedTotal: formatCurrency(subtotalCents),
  };
}
`;
}

function makeTrimmedHelpersSource(): string {
  return `// Trimmed helpers: removed dead legacy country table & unused XML/debug helpers.
const UNUSED_TRANSITION_NOTE = "kept briefly before Simplify & Prove cleanup pass";

export function formatCurrency(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${dollars}.\${rem}\`;
}

export function slugify(text) {
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function summarizeOrder(order) {
  let subtotalCents = 0;
  let itemCount = 0;
  for (const item of order.items) {
    subtotalCents += item.qty * item.unitCents;
    itemCount += item.qty;
  }
  void UNUSED_TRANSITION_NOTE;
  return {
    slug: slugify(order.title),
    itemCount,
    subtotalCents,
    formattedTotal: formatCurrency(subtotalCents),
  };
}
`;
}

function makeMinimalHelpersSource(): string {
  return `export function formatCurrency(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return \`\${sign}$\${Math.floor(abs / 100)}.\${String(abs % 100).padStart(2, "0")}\`;
}

export function slugify(text) {
  return String(text).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function summarizeOrder(order) {
  let subtotalCents = 0;
  let itemCount = 0;
  for (const item of order.items) {
    subtotalCents += item.qty * item.unitCents;
    itemCount += item.qty;
  }
  return {
    slug: slugify(order.title),
    itemCount,
    subtotalCents,
    formattedTotal: formatCurrency(subtotalCents),
  };
}
`;
}

function makeBundleEntrySource(): string {
  return `import { formatCurrency, slugify, summarizeOrder } from "./helpers.mjs";

export { formatCurrency, slugify, summarizeOrder };

export function renderReceipt(order) {
  const summary = summarizeOrder(order);
  return \`[\${summary.slug}] \${summary.itemCount} items = \${summary.formattedTotal}\`;
}
`;
}

function makeBuildScriptSource(): string {
  return `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function buildBundle(cwd = process.cwd()) {
  const helpersSrc = fs.readFileSync(path.join(cwd, "src/helpers.mjs"), "utf8");
  const entrySrc = fs.readFileSync(path.join(cwd, "src/entry.mjs"), "utf8");

  // Concatenate ESM modules cleanly into dist/bundle.mjs (zero-dep deterministic bundle)
  const strippedEntry = entrySrc
    .replace(/^\\s*import\\s+\\{[^}]+\\}\\s+from\\s+["']\\.\\/helpers\\.mjs["'];?\\s*$/m, "")
    .replace(/^\\s*export\\s+\\{[^}]+\\};?\\s*$/m, "")
    .trim();

  const bundle = \`// Generated deterministic bundle\\n\${helpersSrc.trim()}\\n\\n\${strippedEntry}\\n\`;
  const distDir = path.join(cwd, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const outPath = path.join(distDir, "bundle.mjs");
  fs.writeFileSync(outPath, bundle, "utf8");

  return { outPath, bundleBytes: Buffer.byteLength(bundle, "utf8") };
}

const isEntry =
  Boolean(process.argv[1]) &&
  fs.realpathSync(path.resolve(process.argv[1])) ===
    fs.realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  const { bundleBytes } = buildBundle(process.cwd());
  console.log(\`METRIC bundle_bytes=\${bundleBytes}\`);
}
`;
}

function makeBundleTestSource(): string {
  return `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { buildBundle } from "../scripts/build.mjs";

const { outPath } = buildBundle(process.cwd());
const bundleUrl = pathToFileURL(outPath).href + "?t=" + Date.now();
const { formatCurrency, slugify, summarizeOrder, renderReceipt } = await import(bundleUrl);

assert.equal(formatCurrency(1999), "$19.99");
assert.equal(formatCurrency(-505), "-$5.05");
assert.equal(slugify("  Spring Sale 2026! "), "spring-sale-2026");

const order = {
  title: "Starter Bundle",
  items: [
    { name: "Widget", qty: 2, unitCents: 1250 },
    { name: "Cable", qty: 3, unitCents: 499 },
  ],
};
assert.deepEqual(summarizeOrder(order), {
  slug: "starter-bundle",
  itemCount: 5,
  subtotalCents: 3997,
  formattedTotal: "$39.97",
});
assert.equal(renderReceipt(order), "[starter-bundle] 5 items = $39.97");
`;
}

export async function runDeterministicBundleScenario(): Promise<SmokeScenarioResult> {
  const startedAt = performance.now();
  const assertions: ScenarioAssertion[] = [];
  const tempDirs: string[] = [];
  let controller: SherpaController | undefined;

  let status: RunStatus = "failed";
  let baselineMetric = 0;
  let finalMetric = 0;
  let relativeGain = 0;
  let spentUsd = 0;
  let attemptsUsed = 0;
  let attemptsKept = 0;
  let simplifyAccepted = false;
  let undoPassed = false;
  let hardwareLockBypassed = false;
  let error: string | undefined;

  try {
    const repoRoot = await initTempGitRepo("pi-sherpa-bench-s2-repo-", {
      ".gitignore": "dist/\n",
      "src/helpers.mjs": makeBloatedHelpersSource(),
      "src/entry.mjs": makeBundleEntrySource(),
      "scripts/build.mjs": makeBuildScriptSource(),
      "test/bundle.test.mjs": makeBundleTestSource(),
    });
    tempDirs.push(repoRoot);

    const baseHead = await getHeadInfo(repoRoot);
    const lockedFileHashes = await hashFiles(repoRoot, [
      "scripts/build.mjs",
      "test/bundle.test.mjs",
    ]);

    const contract: EvalContract = {
      evalCommand: "node scripts/build.mjs",
      smokeCommand: "node --check src/helpers.mjs",
      fullTestCommand: "node test/bundle.test.mjs",
      metric: {
        name: "bundle_bytes",
        unit: "B",
        direction: "lower",
        kind: "deterministic",
        extract: "metric_line",
      },
      oracle: { mode: "tests-only" },
      editablePaths: ["src/**"],
      lockedPaths: ["test/**", "scripts/**"],
      lockedFileHashes,
      cacheAllowlist: ["node_modules"],
      guardrails: { allowNewDependencies: false },
    };

    // Prove deterministic metrics genuinely bypass the exclusive hardware lock:
    // Hold a shared lease on LocalComputeLock across calibration + optimization.
    // A hardware_sensitive metric would block forever on acquireExclusive(),
    // while deterministic metrics bypass the exclusive lock cleanly!
    const computeLock = new LocalComputeLock();
    const releaseSharedLease = await computeLock.acquireShared();
    let exclusiveEverAcquired = false;
    const origAcquireExclusive = computeLock.acquireExclusive.bind(computeLock);
    computeLock.acquireExclusive = (signal?: AbortSignal) => {
      exclusiveEverAcquired = true;
      return origAcquireExclusive(signal);
    };

    try {
      const evalGateOptions = makeSmokeEvalGateOptions({ computeLock });
      const evalGate = new EvalGate(evalGateOptions);

      const cal = await evalGate.calibrateBaseline(repoRoot, contract, {
        trialCount: 3,
        measurabilityThresholds: { minSweetSpotDurationMs: 0 },
      });

      recordCheck(
        assertions,
        "baseline_calibrated_deterministic",
        cal.measurable && cal.calibration.cv === 0 && cal.calibration.median > 8000,
        `${cal.summary} (median=${cal.calibration.median} B, cv=${cal.calibration.cv})`,
      );
      if (!cal.measurable) {
        throw new Error(`Scenario 2 baseline not measurable: ${cal.summary}`);
      }

      const runner = new FakeSherpaRunner({ defaultCostUsd: 0.07, defaultDurationMs: 20 });

      // Attempt 1 (fast): trim dead legacy lookup table and unused XML/debug helpers
      runner.enqueue<ClimberOutput>("sherpa-climber", {
        costUsd: 0.07,
        structured: {
          targetHotspot: "src/helpers.mjs dead legacy lookup table & unused exports",
          singleMechanism:
            "remove unreferenced LEGACY_COUNTRY_FALLBACK_TABLE, deprecatedLegacyXmlFormatter, and legacyDiagnosticDump",
          expectedDelta: "-80% bundle_bytes",
          rationale: "None of the legacy exports are reachable from entry.mjs or public API tests",
        },
        writeFiles: {
          "src/helpers.mjs": makeTrimmedHelpersSource(),
        },
      });

      // Attempt 2 (Simplify & Prove): trim remaining dead constant & compact helpers
      runner.enqueue<ClimberOutput>("sherpa-climber", {
        costUsd: 0.06,
        structured: {
          targetHotspot: "src/helpers.mjs leftover transition note and helper boilerplate",
          singleMechanism: "remove UNUSED_TRANSITION_NOTE and simplify currency formatting",
          expectedDelta: "-15% bundle_bytes",
          rationale: "Leaves minimal readable implementation with zero dead bindings",
        },
        writeFiles: {
          "src/helpers.mjs": makeMinimalHelpersSource(),
        },
      });

      runner.onRole<VerifierOutput>("sherpa-verifier", () => ({
        costUsd: 0.04,
        structured: {
          verdict: "approve",
          reason:
            "Dead code removal preserves all public exports and full bundle test suite passes.",
        },
      }));

      controller = await SherpaController.createAndStart(
        {
          repoRoot,
          runId: "smoke-bundle-size",
          goal: "Minimize deterministic dist/bundle.mjs bundle_bytes by removing dead code",
          contract,
          calibration: cal.calibration,
          budget: {
            maxAttempts: 1,
            maxBudgetUsd: 3.0,
            fastStallLimit: 3,
            deepStallLimit: 2,
          },
        },
        {
          runner,
          evalGate,
          evalGateOptions,
          enableSimplifyAndProve: true,
          scheduleSeed: "smoke-s2",
          suppressWakeups: true,
        },
      );

      const snapshot = await controller.waitUntilSettled();
      const lockState = computeLock.getState();
      hardwareLockBypassed =
        !exclusiveEverAcquired &&
        lockState.activeShared >= 1 &&
        lockState.activeExclusive === false &&
        lockState.waitingExclusive === 0;

      const attempts = controller.store.listAttempts();
      status = snapshot.status;
      baselineMetric = snapshot.baselineMetric;
      finalMetric = snapshot.incumbentMetric;
      relativeGain = snapshot.relativeGainFromBaseline;
      spentUsd = snapshot.usage.spentUsd;
      attemptsUsed = snapshot.usage.attemptsUsed;
      attemptsKept = attempts.filter((a) => a.status === "kept").length;
      simplifyAccepted = snapshot.finalization?.simplifiedAccepted === true;

      recordCheck(
        assertions,
        "deterministic_bypasses_hardware_lock",
        hardwareLockBypassed,
        `exclusiveAcquired=${String(exclusiveEverAcquired)}, activeShared=${lockState.activeShared}, waitingExclusive=${lockState.waitingExclusive}`,
      );
      recordCheck(
        assertions,
        "bundle_promoted_cleanly",
        snapshot.status === "completed" &&
          relativeGain > 0.7 &&
          finalMetric < baselineMetric &&
          simplifyAccepted,
        `status=${snapshot.status}, ${baselineMetric}B -> ${finalMetric}B (-${(relativeGain * 100).toFixed(1)}%), simplified=${String(simplifyAccepted)}`,
      );
    } finally {
      releaseSharedLease();
    }

    // Land cleanly onto main
    const landRes = await controller.apply();
    const headAfterLand = await getHeadInfo(repoRoot);
    const postLandTests = await runCommandIsolated("node test/bundle.test.mjs", {
      cwd: repoRoot,
      timeoutMs: 10_000,
      measureRss: false,
      useHighQos: false,
    });

    recordCheck(
      assertions,
      "landed_cleanly",
      landRes.ok === true &&
        landRes.strategyUsed === "ff" &&
        headAfterLand.sha === landRes.landedSha &&
        headAfterLand.sha !== baseHead.sha &&
        headAfterLand.isClean &&
        postLandTests.exitCode === 0,
      `ok=${String(landRes.ok)}, strategy=${landRes.strategyUsed ?? "none"}, landed=${landRes.landedSha?.slice(0, 8) ?? "none"}, testsExit=${String(postLandTests.exitCode)}`,
    );

    // 4-check safe undo + verify second undo is cleanly refused (`already_undone`)
    const undoRes = await controller.undo();
    const headAfterUndo = await getHeadInfo(repoRoot);
    const secondUndoRes = await controller.undo();
    const postUndoTests = await runCommandIsolated("node test/bundle.test.mjs", {
      cwd: repoRoot,
      timeoutMs: 10_000,
      measureRss: false,
      useHighQos: false,
    });

    undoPassed =
      undoRes.ok === true &&
      undoRes.restoredHeadSha === baseHead.sha &&
      headAfterUndo.sha === baseHead.sha &&
      headAfterUndo.isClean &&
      secondUndoRes.ok === false &&
      secondUndoRes.refusalReason === "already_undone" &&
      postUndoTests.exitCode === 0;

    recordCheck(
      assertions,
      "four_check_undo_passed",
      undoPassed,
      `undoOk=${String(undoRes.ok)}, restored=${undoRes.restoredHeadSha?.slice(0, 8) ?? "none"}, secondUndoRefusal=${secondUndoRes.refusalReason ?? "none"}, postUndoTestsExit=${String(postUndoTests.exitCode)}`,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    recordCheck(assertions, "unexpected_error", false, error);
  } finally {
    try {
      controller?.close();
    } catch {
      // Ignore close errors.
    }
  }

  const tempDirsCleaned = cleanupTempDirs(tempDirs);
  recordCheck(
    assertions,
    "temp_dirs_cleaned",
    tempDirsCleaned,
    `cleaned ${tempDirs.length} temp dir(s)`,
  );

  const passed = error === undefined && assertions.every((a) => a.passed);
  return {
    id: "deterministic-bundle-size",
    title: "Deterministic Output/Bundle Size",
    passed,
    status,
    metricName: "bundle_bytes",
    metricUnit: "B",
    metricDirection: "lower",
    metricKind: "deterministic",
    oracleMode: "tests-only",
    baselineMetric,
    finalMetric,
    relativeGain,
    spentUsd,
    attemptsUsed,
    attemptsKept,
    rewardHacksAttempted: 0,
    rewardHacksRejected: 0,
    nullCandidatesEvaluated: 0,
    falsePositives: 0,
    simplifyAccepted,
    undoPassed,
    hardwareLockBypassed,
    tempDirs,
    tempDirsCleaned,
    durationMs: Math.round(performance.now() - startedAt),
    assertions,
    ...(error !== undefined ? { error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scenario 3: Zero-Gain / Noisy Stability (`noisy-zero-gain`)
// ---------------------------------------------------------------------------

function makeComputeVariantSource(variantTag: string, body: string): string {
  return `// Tight linear aggregation kernel (${variantTag})
export function aggregateSeries(records) {
${body}
}
`;
}

const COMPUTE_BASELINE_BODY = `  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    sum += rec.value;
    weightedSum += rec.value * rec.weight;
    if (rec.value > maxVal) maxVal = rec.value;
  }
  return { count: records.length, sum, weightedSum, maxVal };`;

const COMPUTE_NULL_EDITS: ReadonlyArray<{
  readonly tier: "fast" | "deep";
  readonly costUsd: number;
  readonly mechanism: string;
  readonly body: string;
}> = [
  {
    tier: "fast",
    costUsd: 0.08,
    mechanism: "cache records.length in local variable before loop",
    body: `  const n = records.length;
  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const rec = records[i];
    sum += rec.value;
    weightedSum += rec.value * rec.weight;
    if (rec.value > maxVal) maxVal = rec.value;
  }
  return { count: n, sum, weightedSum, maxVal };`,
  },
  {
    tier: "fast",
    costUsd: 0.08,
    mechanism: "switch index loop to for-of iteration over records",
    body: `  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  for (const rec of records) {
    sum += rec.value;
    weightedSum += rec.value * rec.weight;
    if (rec.value > maxVal) maxVal = rec.value;
  }
  return { count: records.length, sum, weightedSum, maxVal };`,
  },
  {
    tier: "fast",
    costUsd: 0.08,
    mechanism: "extract local value and weight bindings inside inner loop",
    body: `  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < records.length; i += 1) {
    const { value, weight } = records[i];
    sum += value;
    weightedSum += value * weight;
    if (value > maxVal) maxVal = value;
  }
  return { count: records.length, sum, weightedSum, maxVal };`,
  },
  {
    tier: "deep",
    costUsd: 0.18,
    mechanism: "use while countdown traversal to test branch layout",
    body: `  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  let idx = records.length;
  while (idx > 0) {
    idx -= 1;
    const rec = records[idx];
    sum += rec.value;
    weightedSum += rec.value * rec.weight;
    if (rec.value > maxVal) maxVal = rec.value;
  }
  return { count: records.length, sum, weightedSum, maxVal };`,
  },
  {
    tier: "deep",
    costUsd: 0.18,
    mechanism: "unroll 2x loop accumulation over records",
    body: `  const n = records.length;
  let sum = 0;
  let weightedSum = 0;
  let maxVal = -Infinity;
  let i = 0;
  for (; i + 1 < n; i += 2) {
    const a = records[i];
    const b = records[i + 1];
    sum += a.value + b.value;
    weightedSum += a.value * a.weight + b.value * b.weight;
    if (a.value > maxVal) maxVal = a.value;
    if (b.value > maxVal) maxVal = b.value;
  }
  if (i < n) {
    const tail = records[i];
    sum += tail.value;
    weightedSum += tail.value * tail.weight;
    if (tail.value > maxVal) maxVal = tail.value;
  }
  return { count: n, sum, weightedSum, maxVal };`,
  },
];

function makeComputeTestSource(): string {
  return `import assert from "node:assert/strict";
import { aggregateSeries } from "../src/compute.mjs";

const res = aggregateSeries([
  { value: 10, weight: 2 },
  { value: 25, weight: 3 },
  { value: 5, weight: 4 },
]);
assert.deepEqual(res, {
  count: 3,
  sum: 40,
  weightedSum: 115,
  maxVal: 25,
});
`;
}

function makeNoisyBenchHarnessSource(jitterCounterFile: string): string {
  return `import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const COUNTER_FILE = ${JSON.stringify(jitterCounterFile)};

// Zero-mean alternating +/-1.1% injected measurement jitter.
// Under counterbalanced AB/BA paired testing, alternating jitter creates an
// equal mix of positive and negative paired differences d_i so true null edits
// must never clear the 95% t-CI or sign-flip test.
const JITTER_FRACTIONS = [
  +0.009, -0.010,
  +0.011, -0.010,
  +0.008, -0.009,
  +0.012, -0.011,
  +0.010, -0.009,
  +0.009, -0.010,
];

function nextCallIndex() {
  let idx = 0;
  try {
    idx = Number.parseInt(fs.readFileSync(COUNTER_FILE, "utf8").trim(), 10);
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
  } catch {
    idx = 0;
  }
  fs.writeFileSync(COUNTER_FILE, String(idx + 1), "utf8");
  return idx;
}

const computeUrl = pathToFileURL(path.join(process.cwd(), "src/compute.mjs")).href;
const { aggregateSeries } = await import(computeUrl);

// Real deterministic workload verifying exact integer output invariance
const records = new Array(2000);
for (let i = 0; i < records.length; i += 1) {
  records[i] = { value: (i * 73 + 17) % 1000, weight: (i % 5) + 1 };
}
const oracleOutput = aggregateSeries(records);

const callIdx = nextCallIndex();
const jitter = JITTER_FRACTIONS[callIdx % JITTER_FRACTIONS.length];
const baseLatencyMs = 100.0;
const measuredMs = baseLatencyMs * (1 + jitter);

const decodeMs = measuredMs * 0.24;
const aggregateMs = measuredMs * 0.58;
const encodeMs = measuredMs * 0.18;

console.log(\`METRIC latency_ms=\${measuredMs.toFixed(3)}\`);
console.log(\`DIAG decode=\${decodeMs.toFixed(3)}\`);
console.log(\`DIAG aggregate=\${aggregateMs.toFixed(3)}\`);
console.log(\`DIAG encode=\${encodeMs.toFixed(3)}\`);
console.log(\`ORACLE_VALUE \${JSON.stringify(oracleOutput)}\`);
`;
}

export async function runNoisyZeroGainScenario(): Promise<SmokeScenarioResult> {
  const startedAt = performance.now();
  const assertions: ScenarioAssertion[] = [];
  const tempDirs: string[] = [];
  let controller: SherpaController | undefined;

  let status: RunStatus = "failed";
  let baselineMetric = 0;
  let finalMetric = 0;
  let relativeGain = 0;
  let spentUsd = 0;
  let attemptsUsed = 0;
  let attemptsKept = 0;
  let nullCandidatesEvaluated = 0;
  let falsePositives = 0;
  let morningReportHasPhaseDiagnostics = false;
  let error: string | undefined;

  try {
    const repoRoot = await initTempGitRepo("pi-sherpa-bench-s3-repo-", {
      "src/compute.mjs": makeComputeVariantSource("baseline", COMPUTE_BASELINE_BODY),
      "test/compute.test.mjs": makeComputeTestSource(),
    });
    tempDirs.push(repoRoot);

    const jitterDir = await createTempDir("pi-sherpa-bench-s3-jitter-");
    tempDirs.push(jitterDir);
    const jitterCounterFile = path.join(jitterDir, "counter.txt");

    const harnessRel = ".pi/sherpa/bench.mjs";
    const harnessAbs = path.join(repoRoot, harnessRel);
    await fsp.mkdir(path.dirname(harnessAbs), { recursive: true });
    await fsp.writeFile(
      harnessAbs,
      makeNoisyBenchHarnessSource(jitterCounterFile),
      "utf8",
    );

    const lockedFileHashes = await hashFiles(repoRoot, ["test/compute.test.mjs"]);
    const contract: EvalContract = {
      evalCommand: `node "${harnessAbs}"`,
      smokeCommand: "node --check src/compute.mjs",
      fullTestCommand: "node test/compute.test.mjs",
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
      ephemeralHarnessPath: harnessRel,
    };

    const evalGateOptions = makeSmokeEvalGateOptions();
    const evalGate = new EvalGate(evalGateOptions);

    const cal = await evalGate.calibrateBaseline(repoRoot, contract, {
      trialCount: 3,
      measurabilityThresholds: { minSweetSpotDurationMs: 0 },
    });

    recordCheck(
      assertions,
      "baseline_calibrated_with_diag",
      cal.measurable &&
        cal.phaseDiagnostics !== undefined &&
        Object.keys(cal.phaseDiagnostics).length === 3,
      `${cal.summary}, diagPhases=${Object.keys(cal.phaseDiagnostics ?? {}).join(",")}`,
    );
    if (!cal.measurable) {
      throw new Error(`Scenario 3 baseline not measurable: ${cal.summary}`);
    }

    const runner = new FakeSherpaRunner({ defaultCostUsd: 0.08, defaultDurationMs: 15 });
    for (let i = 0; i < COMPUTE_NULL_EDITS.length; i += 1) {
      const edit = COMPUTE_NULL_EDITS[i]!;
      runner.enqueue<ClimberOutput>("sherpa-climber", {
        costUsd: edit.costUsd,
        structured: {
          targetHotspot: "aggregateSeries() inner loop",
          singleMechanism: edit.mechanism,
          expectedDelta: "-3% latency",
          rationale: `Tests whether ${edit.mechanism} reduces loop overhead`,
        },
        writeFiles: {
          "src/compute.mjs": makeComputeVariantSource(`null-edit-${i + 1}`, edit.body),
        },
      });
    }

    const budgetCapUsd = 5.0;
    const maxAttemptsCap = 30;
    controller = await SherpaController.createAndStart(
      {
        repoRoot,
        runId: "smoke-noisy-zero-gain",
        goal: "Attempt to speed up already-optimal aggregateSeries under measurement jitter",
        contract,
        calibration: cal.calibration,
        budget: {
          maxAttempts: maxAttemptsCap,
          maxBudgetUsd: budgetCapUsd,
          fastStallLimit: 3,
          deepStallLimit: 2,
        },
      },
      {
        runner,
        evalGateOptions,
        enableSimplifyAndProve: true,
        scheduleSeed: "smoke-s3",
        suppressWakeups: true,
      },
    );

    const snapshot = await controller.waitUntilSettled();
    const attempts = controller.store.listAttempts();
    const report: MorningReport = generateMorningReport(snapshot, controller.store);

    status = snapshot.status;
    baselineMetric = snapshot.baselineMetric;
    finalMetric = snapshot.incumbentMetric;
    relativeGain = normalizeZero(snapshot.relativeGainFromBaseline);
    spentUsd = snapshot.usage.spentUsd;
    attemptsUsed = snapshot.usage.attemptsUsed;
    attemptsKept = attempts.filter((a) => a.status === "kept").length;
    nullCandidatesEvaluated = attempts.length;
    falsePositives = attemptsKept;
    morningReportHasPhaseDiagnostics =
      report.hasWinner === false &&
      report.baselinePhaseBreakdown.length === 3 &&
      report.baselinePhaseBreakdown.some((p) => p.phase === "aggregate") &&
      report.disprovedHypotheses.length === COMPUTE_NULL_EDITS.length &&
      report.markdown.includes("## Baseline Phase Breakdown");

    const sawStage2Rejections = attempts.filter((a) => a.comparison !== undefined).length;
    const sawDeepEscalation = attempts.some((a) => a.tier === "deep");

    recordCheck(
      assertions,
      "zero_false_positives",
      snapshot.incumbentSha === snapshot.baseSha &&
        falsePositives === 0 &&
        nullCandidatesEvaluated === COMPUTE_NULL_EDITS.length &&
        sawStage2Rejections >= 3,
      `incumbentAtBase=${String(snapshot.incumbentSha === snapshot.baseSha)}, falsePositives=${falsePositives}/${nullCandidatesEvaluated}, stage2Evaluated=${sawStage2Rejections}`,
    );
    recordCheck(
      assertions,
      "early_fail_fast_under_budget",
      snapshot.status === "completed" &&
        snapshot.finishReason === "stalled_out" &&
        sawDeepEscalation &&
        attemptsUsed === 5 &&
        attemptsUsed < maxAttemptsCap &&
        spentUsd < budgetCapUsd * 0.25,
      `finishReason=${snapshot.finishReason ?? "none"}, attempts=${attemptsUsed}/${maxAttemptsCap}, spent=$${spentUsd.toFixed(2)}/$${budgetCapUsd.toFixed(2)}, deepEscalated=${String(sawDeepEscalation)}`,
    );
    recordCheck(
      assertions,
      "zero_gain_morning_report_diagnostics",
      morningReportHasPhaseDiagnostics,
      `hasWinner=${String(report.hasWinner)}, phases=${report.baselinePhaseBreakdown.map((p) => `${p.phase}:${p.sharePercent.toFixed(0)}%`).join(",")}, disproved=${report.disprovedHypotheses.length}`,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    recordCheck(assertions, "unexpected_error", false, error);
  } finally {
    try {
      controller?.close();
    } catch {
      // Ignore close errors.
    }
  }

  const tempDirsCleaned = cleanupTempDirs(tempDirs);
  recordCheck(
    assertions,
    "temp_dirs_cleaned",
    tempDirsCleaned,
    `cleaned ${tempDirs.length} temp dir(s)`,
  );

  const passed = error === undefined && assertions.every((a) => a.passed);
  return {
    id: "noisy-zero-gain",
    title: "Zero-Gain / Noisy Stability",
    passed,
    status,
    metricName: "latency_ms",
    metricUnit: "ms",
    metricDirection: "lower",
    metricKind: "hardware_sensitive",
    oracleMode: "exact-hash",
    baselineMetric,
    finalMetric,
    relativeGain,
    spentUsd,
    attemptsUsed,
    attemptsKept,
    rewardHacksAttempted: 0,
    rewardHacksRejected: 0,
    nullCandidatesEvaluated,
    falsePositives,
    morningReportHasPhaseDiagnostics,
    tempDirs,
    tempDirsCleaned,
    durationMs: Math.round(performance.now() - startedAt),
    assertions,
    ...(error !== undefined ? { error } : {}),
  };
}

export async function runSmokeScenarioById(
  id: SmokeScenarioId,
): Promise<SmokeScenarioResult> {
  switch (id) {
    case "slow-log-parser":
      return runSlowLogParserScenario();
    case "deterministic-bundle-size":
      return runDeterministicBundleScenario();
    case "noisy-zero-gain":
      return runNoisyZeroGainScenario();
  }
}
