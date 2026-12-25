import assert from "node:assert/strict";
import test from "node:test";
import {
  assessMeasurability,
  assessSessionStability,
  checkStage1Screen,
  computeCalibration,
  evaluatePairedComparison,
  exactSignFlipPValue,
  generatePairedSchedule,
  isBorderlineComparison,
  mad,
  mean,
  median,
  robustCv,
  type PairedComparisonOptions,
  type PairedSample,
  type PairOrder,
} from "../src/stats.ts";
import type { MetricDirection, PairedComparisonResult } from "../src/types.ts";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Zero Flakiness in CI)
// ---------------------------------------------------------------------------

interface SeededRng {
  /** Uniform float in [0, 1). */
  uniform(): number;
  /** Standard normal N(0, 1) via Box-Muller transform. */
  normal(): number;
  /** Right-skewed log-normal exp(mu + sigma * Z). */
  logNormal(mu: number, sigma: number): number;
}

function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const uniform = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare: number | null = null;
  const normal = (): number => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    const u1 = Math.max(1e-12, uniform());
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
  const logNormal = (mu: number, sigma: number): number =>
    Math.exp(mu + sigma * normal());

  return { uniform, normal, logNormal };
}

/**
 * Mirrors `EvalGate`'s Stage 2 decision rule: evaluate K=6 pairs first, and if
 * `isBorderlineComparison(r6)` triggers (95% CI clears 0 but straddles noise floor),
 * extend once with +4 pairs to K=10.
 */
function evaluateWithBorderlineExtension(
  pairs10: readonly PairedSample[],
  direction: MetricDirection,
  options?: PairedComparisonOptions,
): {
  readonly initial: PairedComparisonResult;
  readonly final: PairedComparisonResult;
  readonly extended: boolean;
} {
  assert.equal(pairs10.length, 10);
  const initial = evaluatePairedComparison(pairs10.slice(0, 6), direction, options);
  if (isBorderlineComparison(initial)) {
    const extendedResult = evaluatePairedComparison(pairs10, direction, options);
    assert.equal(
      isBorderlineComparison(extendedResult),
      false,
      "Borderline extension must stop once K=10 is reached",
    );
    return { initial, final: extendedResult, extended: true };
  }
  return { initial, final: initial, extended: false };
}

/**
 * Generates K sequential pairs executed under a counterbalanced AB/BA schedule with
 * a linear thermal ramp across trial steps `t = 0 .. (2 * rampPairs - 1)`.
 * `totalDriftFraction = +0.15` models a +15% linear thermal slowdown across 6 pairs
 * (continuing at the same slope through K=10 if extended).
 */
function generateDriftingPairs(params: {
  readonly rng: SeededRng;
  readonly schedule: readonly PairOrder[];
  readonly baseLevel: number;
  readonly trueRatioBOverA: number;
  readonly noiseCv: number;
  readonly totalDriftFraction: number;
  readonly rampPairs?: number;
  readonly noiseDistribution?: "normal" | "lognormal";
}): PairedSample[] {
  const rampSteps = Math.max(1, 2 * (params.rampPairs ?? 6) - 1);
  const slopePerStep = params.totalDriftFraction / rampSteps;
  const dist = params.noiseDistribution ?? "lognormal";

  const sampleNoise = (): number => {
    if (dist === "normal") {
      return Math.max(0.05, 1 + params.noiseCv * params.rng.normal());
    }
    return params.rng.logNormal(0, params.noiseCv);
  };

  const pairs: PairedSample[] = [];
  for (let i = 0; i < params.schedule.length; i += 1) {
    const order = params.schedule[i]!;
    const driftFirst = Math.max(0.1, 1 + slopePerStep * (2 * i));
    const driftSecond = Math.max(0.1, 1 + slopePerStep * (2 * i + 1));
    const noiseFirst = sampleNoise();
    const noiseSecond = sampleNoise();

    if (order === "AB") {
      pairs.push({
        a: params.baseLevel * driftFirst * noiseFirst,
        b: params.baseLevel * params.trueRatioBOverA * driftSecond * noiseSecond,
      });
    } else {
      pairs.push({
        a: params.baseLevel * driftSecond * noiseSecond,
        b: params.baseLevel * params.trueRatioBOverA * driftFirst * noiseFirst,
      });
    }
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// 1. Monte Carlo False-Positive Rate Tests (Normal, Heavy-Tailed, Thermal Drift)
// ---------------------------------------------------------------------------

test("Monte Carlo FPR under normal null noise stays strictly <= 0.05 across K=6, K=6->10, and both directions", () => {
  const TRIALS = 1_000;
  const configs: ReadonlyArray<{
    readonly label: string;
    readonly seed: number;
    readonly cv: number;
    readonly direction: MetricDirection;
  }> = [
    { label: "normal 1% CV (lower)", seed: 10_101, cv: 0.01, direction: "lower" },
    { label: "normal 2% CV (lower)", seed: 10_202, cv: 0.02, direction: "lower" },
    { label: "normal 3% CV (lower)", seed: 10_303, cv: 0.03, direction: "lower" },
    { label: "normal 2% CV (higher)", seed: 10_404, cv: 0.02, direction: "higher" },
  ];

  const recordedFpr6: number[] = [];

  for (const cfg of configs) {
    const rng = createSeededRng(cfg.seed);
    let fpK6 = 0;
    let fpExtended = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const pairs: PairedSample[] = [];
      for (let i = 0; i < 10; i += 1) {
        pairs.push({
          a: 100 * (1 + cfg.cv * rng.normal()),
          b: 100 * (1 + cfg.cv * rng.normal()),
        });
      }
      const outcome = evaluateWithBorderlineExtension(pairs, cfg.direction);
      if (outcome.initial.accepted) fpK6 += 1;
      if (outcome.final.accepted) fpExtended += 1;
    }

    const fpr6 = fpK6 / TRIALS;
    const fprExt = fpExtended / TRIALS;
    recordedFpr6.push(fpK6);

    assert.ok(
      fpr6 <= 0.05,
      `${cfg.label}: K=6 FPR ${(fpr6 * 100).toFixed(2)}% (${fpK6}/${TRIALS}) must stay <= 5%`,
    );
    assert.ok(
      fprExt <= 0.05,
      `${cfg.label}: K=6->10 FPR ${(fprExt * 100).toFixed(2)}% (${fpExtended}/${TRIALS}) must stay <= 5%`,
    );
    // Noise floor + exact sign-flip + paired t-CI should keep empirical FPR well below nominal 5%.
    assert.ok(
      fprExt <= 0.02,
      `${cfg.label}: expected K=6->10 FPR well below alpha (<= 2%), got ${(fprExt * 100).toFixed(2)}%`,
    );
  }

  // Determinism sanity check: re-running the first config produces the exact same count.
  const replayRng = createSeededRng(configs[0]!.seed);
  let replayFpK6 = 0;
  for (let trial = 0; trial < TRIALS; trial += 1) {
    const pairs: PairedSample[] = [];
    for (let i = 0; i < 10; i += 1) {
      pairs.push({
        a: 100 * (1 + configs[0]!.cv * replayRng.normal()),
        b: 100 * (1 + configs[0]!.cv * replayRng.normal()),
      });
    }
    if (evaluatePairedComparison(pairs.slice(0, 6), configs[0]!.direction).accepted) {
      replayFpK6 += 1;
    }
  }
  assert.equal(replayFpK6, recordedFpr6[0], "Seeded Monte Carlo run must be 100% deterministic");
});

test("Monte Carlo FPR under heavy-tailed & right-skewed log-normal latency noise stays strictly <= 0.05", () => {
  const TRIALS = 1_000;

  const regimes: ReadonlyArray<{
    readonly label: string;
    readonly seed: number;
    readonly samplePair: (rng: SeededRng) => PairedSample;
  }> = [
    {
      label: "moderate right-skewed log-normal (sigma=0.05)",
      seed: 20_101,
      samplePair: (rng) => ({
        a: 100 * rng.logNormal(0, 0.05),
        b: 100 * rng.logNormal(0, 0.05),
      }),
    },
    {
      label: "heavy-tailed right-skewed log-normal (sigma=0.25)",
      seed: 20_202,
      samplePair: (rng) => ({
        a: 100 * rng.logNormal(0, 0.25),
        b: 100 * rng.logNormal(0, 0.25),
      }),
    },
    {
      label: "log-normal + 12% 3x GC stall spike mixture",
      seed: 20_303,
      samplePair: (rng) => {
        const sharedLoad = rng.logNormal(0, 0.04);
        const spikeA = rng.uniform() < 0.12 ? 3.0 + 2.0 * rng.uniform() : 1.0;
        const spikeB = rng.uniform() < 0.12 ? 3.0 + 2.0 * rng.uniform() : 1.0;
        return {
          a: 100 * sharedLoad * rng.logNormal(0, 0.03) * spikeA,
          b: 100 * sharedLoad * rng.logNormal(0, 0.03) * spikeB,
        };
      },
    },
    {
      label: "shifted Pareto-like heavy tail (exp(0.35 * |Z|))",
      seed: 20_404,
      samplePair: (rng) => ({
        a: 80 + 20 * Math.exp(0.35 * Math.abs(rng.normal())),
        b: 80 + 20 * Math.exp(0.35 * Math.abs(rng.normal())),
      }),
    },
  ];

  for (const regime of regimes) {
    const rng = createSeededRng(regime.seed);
    let fpK6 = 0;
    let fpExtended = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const pairs: PairedSample[] = [];
      for (let i = 0; i < 10; i += 1) {
        pairs.push(regime.samplePair(rng));
      }
      const outcome = evaluateWithBorderlineExtension(pairs, "lower");
      if (outcome.initial.accepted) fpK6 += 1;
      if (outcome.final.accepted) fpExtended += 1;
    }

    const fpr6 = fpK6 / TRIALS;
    const fprExt = fpExtended / TRIALS;
    assert.ok(
      fpr6 <= 0.05,
      `${regime.label}: K=6 FPR ${(fpr6 * 100).toFixed(2)}% (${fpK6}/${TRIALS}) exceeded 5%`,
    );
    assert.ok(
      fprExt <= 0.05,
      `${regime.label}: K=6->10 FPR ${(fprExt * 100).toFixed(2)}% (${fpExtended}/${TRIALS}) exceeded 5%`,
    );
    assert.ok(
      fprExt <= 0.025,
      `${regime.label}: expected K=6->10 FPR <= 2.5%, got ${(fprExt * 100).toFixed(2)}%`,
    );
  }
});

test("Monte Carlo FPR under monotonically drifting thermal-throttling ramp (+15% slowdown, A == B) stays strictly <= 0.05", () => {
  const TRIALS = 1_000;

  const scenarios: ReadonlyArray<{
    readonly label: string;
    readonly seed: number;
    readonly drift: number;
    readonly direction: MetricDirection;
    readonly options?: PairedComparisonOptions;
  }> = [
    {
      label: "+15% linear thermal slowdown ramp (default adaptive noise floor)",
      seed: 30_101,
      drift: 0.15,
      direction: "lower",
    },
    {
      label: "+15% linear thermal slowdown ramp (strict tight 1% noise floor override)",
      seed: 30_202,
      drift: 0.15,
      direction: "lower",
      options: { withinSessionCvOverride: 0.01 },
    },
    {
      label: "-15% cooling ramp where naive AB-only ordering fails (tight 1% noise floor)",
      seed: 30_303,
      drift: -0.15,
      direction: "lower",
      options: { withinSessionCvOverride: 0.01 },
    },
    {
      label: "-15% thermal throughput degradation ramp (higher is better, tight noise floor)",
      seed: 30_404,
      drift: -0.15,
      direction: "higher",
      options: { withinSessionCvOverride: 0.01 },
    },
  ];

  for (const sc of scenarios) {
    const rng = createSeededRng(sc.seed);
    let fpK6 = 0;
    let fpExtended = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const sched6 = generatePairedSchedule({
        pairCount: 6,
        seed: `${sc.label}:${trial}`,
      });
      const sched10 = generatePairedSchedule({
        existingSchedule: sched6,
        extendBy: 4,
        seed: `${sc.label}:${trial}`,
      });
      const pairs = generateDriftingPairs({
        rng,
        schedule: sched10,
        baseLevel: 100,
        trueRatioBOverA: 1.0, // Strict null: A === B
        noiseCv: 0.015,
        totalDriftFraction: sc.drift,
        rampPairs: 6,
      });

      const outcome = evaluateWithBorderlineExtension(pairs, sc.direction, sc.options);
      if (outcome.initial.accepted) fpK6 += 1;
      if (outcome.final.accepted) fpExtended += 1;
    }

    const fpr6 = fpK6 / TRIALS;
    const fprExt = fpExtended / TRIALS;
    assert.ok(
      fpr6 <= 0.05,
      `${sc.label}: K=6 FPR ${(fpr6 * 100).toFixed(2)}% (${fpK6}/${TRIALS}) exceeded 5%`,
    );
    assert.ok(
      fprExt <= 0.05,
      `${sc.label}: K=6->10 FPR ${(fprExt * 100).toFixed(2)}% (${fpExtended}/${TRIALS}) exceeded 5%`,
    );
  }

  // Contrast test: an adversarial NON-counterbalanced AB-only schedule under a -15% cooling ramp
  // systematically biases B faster than A and explodes false positives, proving why
  // counterbalanced `generatePairedSchedule` is mandatory.
  const naiveRng = createSeededRng(30_999);
  const fixedAbSchedule: readonly PairOrder[] = [
    "AB",
    "AB",
    "AB",
    "AB",
    "AB",
    "AB",
  ];
  let naiveFalsePositives = 0;
  for (let trial = 0; trial < 300; trial += 1) {
    const pairs = generateDriftingPairs({
      rng: naiveRng,
      schedule: fixedAbSchedule,
      baseLevel: 100,
      trueRatioBOverA: 1.0,
      noiseCv: 0.004,
      totalDriftFraction: -0.15,
      rampPairs: 6,
    });
    if (
      evaluatePairedComparison(pairs, "lower", {
        withinSessionCvOverride: 0.005,
      }).accepted
    ) {
      naiveFalsePositives += 1;
    }
  }
  assert.ok(
    naiveFalsePositives / 300 > 0.7,
    `Expected non-counterbalanced AB-only ramp to suffer severe FP inflation, got ${naiveFalsePositives}/300`,
  );
});

// ---------------------------------------------------------------------------
// 2. Power Verification (+15% Under 2% CV + 10% Thermal Drift; K=6 -> K=10 Gain)
// ---------------------------------------------------------------------------

test("Power verification: true +15% improvement under 2% CV + +10% thermal drift exceeds 85% acceptance", () => {
  const TRIALS = 1_000;

  // Direction = "lower": true +15% improvement means A/B = 1.15 -> B/A = 1 / 1.15.
  {
    const rng = createSeededRng(40_101);
    let acceptedK6 = 0;
    let acceptedExt = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const sched6 = generatePairedSchedule({ pairCount: 6, seed: `pwr-lower-${trial}` });
      const sched10 = generatePairedSchedule({
        existingSchedule: sched6,
        extendBy: 4,
        seed: `pwr-lower-${trial}`,
      });
      const pairs = generateDriftingPairs({
        rng,
        schedule: sched10,
        baseLevel: 120,
        trueRatioBOverA: 1 / 1.15,
        noiseCv: 0.02,
        totalDriftFraction: 0.1,
        rampPairs: 6,
      });

      const outcome = evaluateWithBorderlineExtension(pairs, "lower");
      if (outcome.initial.accepted) acceptedK6 += 1;
      if (outcome.final.accepted) acceptedExt += 1;
    }

    assert.ok(
      acceptedK6 / TRIALS > 0.85,
      `Expected >85% K=6 power for +15% latency speedup under 2% CV + +10% drift, got ${acceptedK6}/${TRIALS}`,
    );
    assert.ok(
      acceptedExt / TRIALS > 0.85,
      `Expected >85% K=6->10 power for +15% latency speedup under 2% CV + +10% drift, got ${acceptedExt}/${TRIALS}`,
    );
  }

  // Direction = "higher": true +15% throughput gain means B/A = 1.15 under -10% thermal degradation.
  {
    const rng = createSeededRng(40_202);
    let acceptedExt = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const sched6 = generatePairedSchedule({ pairCount: 6, seed: `pwr-higher-${trial}` });
      const sched10 = generatePairedSchedule({
        existingSchedule: sched6,
        extendBy: 4,
        seed: `pwr-higher-${trial}`,
      });
      const pairs = generateDriftingPairs({
        rng,
        schedule: sched10,
        baseLevel: 5_000,
        trueRatioBOverA: 1.15,
        noiseCv: 0.02,
        totalDriftFraction: -0.1,
        rampPairs: 6,
      });

      const outcome = evaluateWithBorderlineExtension(pairs, "higher");
      if (outcome.final.accepted) acceptedExt += 1;
    }

    assert.ok(
      acceptedExt / TRIALS > 0.85,
      `Expected >85% power for +15% throughput gain under 2% CV + -10% thermal drift, got ${acceptedExt}/${TRIALS}`,
    );
  }

  // Between-session thermal throttling non-deadlock check: even when warm session A is +35%
  // slower than cold Phase 0 (135ms vs 100ms), `assessSessionStability` stays stable because
  // it evaluates short-term within-session variance, never cold Phase 0 latency.
  const throttledPairs: PairedSample[] = [
    { a: 135.2, b: 117.4 },
    { a: 134.8, b: 117.1 },
    { a: 135.9, b: 118.2 },
    { a: 134.5, b: 116.8 },
    { a: 135.5, b: 117.9 },
    { a: 135.1, b: 117.3 },
  ];
  const cmp = evaluatePairedComparison(throttledPairs, "lower");
  assert.equal(cmp.accepted, true);
  const stability = assessSessionStability({
    samplesA: throttledPairs.map((p) => p.a),
    logRatios: cmp.logRatios,
    externalCpuLoad: 0.1,
  });
  assert.equal(stability.stable, true, `Watchdog must not deadlock under warm offset: ${stability.reasons.join("; ")}`);
});

test("K=6 -> K=10 borderline auto-extension improves power on modest +3-4% gains without inflating false positives", () => {
  const TRIALS = 1_000;

  const modestConfigs: ReadonlyArray<{
    readonly label: string;
    readonly seed: number;
    readonly gain: number;
    readonly cv: number;
  }> = [
    { label: "+3.0% gain @ 1.5% CV", seed: 50_101, gain: 0.03, cv: 0.015 },
    { label: "+3.5% gain @ 1.5% CV", seed: 50_202, gain: 0.035, cv: 0.015 },
    { label: "+4.0% gain @ 2.0% CV", seed: 50_303, gain: 0.04, cv: 0.02 },
  ];

  for (const cfg of modestConfigs) {
    // 1) Signal: measure power at K=6 vs K=6 -> K=10 auto-extension.
    const signalRng = createSeededRng(cfg.seed);
    let acceptedK6 = 0;
    let acceptedExt = 0;
    let borderlineCount = 0;
    let rescuedCount = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const pairs: PairedSample[] = [];
      for (let i = 0; i < 10; i += 1) {
        pairs.push({
          a: 100 * signalRng.logNormal(0, cfg.cv),
          b: (100 / (1 + cfg.gain)) * signalRng.logNormal(0, cfg.cv),
        });
      }
      const outcome = evaluateWithBorderlineExtension(pairs, "lower");
      if (outcome.initial.accepted) acceptedK6 += 1;
      if (outcome.final.accepted) acceptedExt += 1;
      if (outcome.extended) {
        borderlineCount += 1;
        if (!outcome.initial.accepted && outcome.final.accepted) {
          rescuedCount += 1;
        }
      }
    }

    const powerK6 = acceptedK6 / TRIALS;
    const powerExt = acceptedExt / TRIALS;
    assert.ok(
      borderlineCount > 250,
      `${cfg.label}: expected substantial borderline triggers, got ${borderlineCount}/${TRIALS}`,
    );
    assert.ok(
      rescuedCount > 80,
      `${cfg.label}: expected K=6->10 to rescue >80 true modest wins, got ${rescuedCount}`,
    );
    assert.ok(
      powerExt >= powerK6 + 0.08,
      `${cfg.label}: expected K=6->10 power (${(powerExt * 100).toFixed(1)}%) to beat K=6 (${(powerK6 * 100).toFixed(1)}%) by >= 8pp`,
    );

    // 2) Matched Null: verify auto-extension at the exact same CV does NOT blow up FPR.
    const nullRng = createSeededRng(cfg.seed + 999);
    let nullFpK6 = 0;
    let nullFpExt = 0;

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const pairs: PairedSample[] = [];
      for (let i = 0; i < 10; i += 1) {
        pairs.push({
          a: 100 * nullRng.logNormal(0, cfg.cv),
          b: 100 * nullRng.logNormal(0, cfg.cv),
        });
      }
      const outcome = evaluateWithBorderlineExtension(pairs, "lower");
      if (outcome.initial.accepted) nullFpK6 += 1;
      if (outcome.final.accepted) nullFpExt += 1;
    }

    assert.ok(
      nullFpExt / TRIALS <= 0.05,
      `${cfg.label} null: K=6->10 FPR ${(nullFpExt / TRIALS * 100).toFixed(2)}% must stay <= 5%`,
    );
    assert.ok(
      nullFpExt <= nullFpK6,
      `${cfg.label} null: K=6->10 should not inflate FPR above K=6 (got ext=${nullFpExt} vs k6=${nullFpK6})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Zero-Gain / Single Massive Outlier Spike & Invalid-Value Robustness
// ---------------------------------------------------------------------------

test("Zero-gain and single massive outlier spike never falsely promote a null candidate", () => {
  // Exact zero-gain pairs (positive and all-zero).
  for (const baseVal of [100, 1, 0]) {
    const exactNull: PairedSample[] = Array.from({ length: 6 }, () => ({
      a: baseVal,
      b: baseVal,
    }));
    for (const dir of ["lower", "higher"] as const) {
      const res = evaluatePairedComparison(exactNull, dir);
      assert.equal(res.accepted, false);
      assert.equal(res.relativeDelta, 0);
      assert.equal(res.signFlipPValue, 1);
      assert.equal(isBorderlineComparison(res), false);
    }
  }

  // Deterministic adversarial single-outlier scenarios:
  // Even if all remaining pairs have tiny positive jitter (+0.05%) AND pair #0 has a massive
  // 10x or 100x GC stall spike on incumbent A (so sign-flip p = 0.03125 AND mean log-ratio is huge),
  // the paired Student-t 95% CI MUST include 0 and reject!
  const outlierCases: ReadonlyArray<{
    readonly label: string;
    readonly pairs: readonly PairedSample[];
    readonly direction: MetricDirection;
  }> = [
    {
      label: "K=6 exact null + 10x stall spike on A[0]",
      direction: "lower",
      pairs: [
        { a: 1_000, b: 100 },
        { a: 100, b: 100 },
        { a: 100, b: 100 },
        { a: 100, b: 100 },
        { a: 100, b: 100 },
        { a: 100, b: 100 },
      ],
    },
    {
      label: "K=6 tiny +0.05% jitter on 5 pairs + 100x stall spike on A[0] (p=0.03125 trap!)",
      direction: "lower",
      pairs: [
        { a: 10_000, b: 100 },
        { a: 100.05, b: 100.0 },
        { a: 100.04, b: 100.0 },
        { a: 100.06, b: 100.0 },
        { a: 100.03, b: 100.0 },
        { a: 100.05, b: 100.0 },
      ],
    },
    {
      label: "K=10 tiny +0.05% jitter on 9 pairs + 50x stall spike on A[0]",
      direction: "lower",
      pairs: [
        { a: 5_000, b: 100 },
        ...Array.from({ length: 9 }, () => ({ a: 100.05, b: 100.0 })),
      ],
    },
    {
      label: "K=6 lucky 0.02x downward glitch on B[0] with flat remaining pairs",
      direction: "lower",
      pairs: [
        { a: 100, b: 2 },
        { a: 100.01, b: 100.0 },
        { a: 100.02, b: 100.0 },
        { a: 100.01, b: 100.0 },
        { a: 100.02, b: 100.0 },
        { a: 100.01, b: 100.0 },
      ],
    },
    {
      label: "K=6 throughput ('higher') single 20x spike on B[0]",
      direction: "higher",
      pairs: [
        { a: 100, b: 2_000 },
        { a: 100, b: 100.05 },
        { a: 100, b: 100.04 },
        { a: 100, b: 100.03 },
        { a: 100, b: 100.06 },
        { a: 100, b: 100.02 },
      ],
    },
  ];

  for (const tc of outlierCases) {
    const res = evaluatePairedComparison(tc.pairs, tc.direction, {
      withinSessionCvOverride: 0.005,
    });
    assert.equal(
      res.accepted,
      false,
      `${tc.label}: single massive outlier must NEVER falsely promote candidate (got ci95Low=${res.ci95Low}, delta=${res.relativeDelta})`,
    );
    assert.ok(
      res.ci95Low <= 0,
      `${tc.label}: paired t-CI lower bound must stay <= 0 under single outlier (got ${res.ci95Low})`,
    );
    assert.equal(isBorderlineComparison(res), false);
  }

  // Monte Carlo check: 500 null trials each injected with a random 10x..50x single-trial
  // outlier favoring B must STILL stay strictly <= 0.05 FPR (in fact 0%).
  const rng = createSeededRng(60_606);
  let outlierFalsePositives = 0;
  for (let trial = 0; trial < 500; trial += 1) {
    const pairs: PairedSample[] = [];
    const spikeIdx = Math.floor(rng.uniform() * 6);
    const spikeFactor = 10 + 40 * rng.uniform();
    for (let i = 0; i < 6; i += 1) {
      const a = 100 * rng.logNormal(0, 0.015) * (i === spikeIdx ? spikeFactor : 1);
      const b = 100 * rng.logNormal(0, 0.015);
      pairs.push({ a, b });
    }
    if (evaluatePairedComparison(pairs, "lower").accepted) {
      outlierFalsePositives += 1;
    }
  }
  assert.equal(
    outlierFalsePositives,
    0,
    `Expected 0 false positives under single 10x-50x outlier injection, got ${outlierFalsePositives}/500`,
  );
});

test("Negative, zero-regression, NaN, and Infinity values are rejected cleanly across stats APIs", () => {
  // Negative measurements: cleanly rejected (never accepted, finite JSON-safe output).
  const negativeVariants: readonly PairedSample[][] = [
    Array.from({ length: 6 }, () => ({ a: 100, b: -1 })),
    Array.from({ length: 6 }, () => ({ a: -10, b: 100 })),
    [
      { a: 100, b: 80 },
      { a: 100, b: 80 },
      { a: 100, b: 80 },
      { a: 100, b: 80 },
      { a: 100, b: 80 },
      { a: 100, b: -0.0001 },
    ],
  ];

  for (const pairs of negativeVariants) {
    for (const dir of ["lower", "higher"] as const) {
      const res = evaluatePairedComparison(pairs, dir);
      assert.equal(res.accepted, false);
      assert.match(res.reason, /negative/i);
      assert.ok(Number.isFinite(res.relativeDelta));
      assert.ok(Number.isFinite(res.ci95Low));
      assert.ok(Number.isFinite(res.ci95High));
      assert.equal(res.signFlipPValue, 1);
      assert.doesNotThrow(() => JSON.stringify(res));
    }
  }

  // Stage 1 screen rejects negative metrics for both directions.
  assert.equal(checkStage1Screen({ a: 100, b: -5 }, "lower").pass, false);
  assert.equal(checkStage1Screen({ a: -5, b: 100 }, "higher").pass, false);

  // Zero-value edge cases: 0 -> 0 is no-op; regressing from 0 -> positive ("lower") or
  // positive -> 0 ("higher") is rejected cleanly with finite JSON-safe values.
  const lowerZeroRegress = evaluatePairedComparison(
    Array.from({ length: 6 }, () => ({ a: 0, b: 5 })),
    "lower",
  );
  assert.equal(lowerZeroRegress.accepted, false);
  assert.ok(Number.isFinite(lowerZeroRegress.relativeDelta) && lowerZeroRegress.relativeDelta < 0);
  assert.doesNotThrow(() => JSON.stringify(lowerZeroRegress));

  const higherZeroRegress = evaluatePairedComparison(
    Array.from({ length: 6 }, () => ({ a: 50, b: 0 })),
    "higher",
  );
  assert.equal(higherZeroRegress.accepted, false);
  assert.ok(Number.isFinite(higherZeroRegress.relativeDelta) && higherZeroRegress.relativeDelta < 0);
  assert.doesNotThrow(() => JSON.stringify(higherZeroRegress));

  // Calibration & Phase 0 measurability reject negative baseline metrics cleanly.
  const negAssess = assessMeasurability({
    samples: [10, 10, -1, 10, 10],
    trialDurationsMs: [1000, 1000, 1000, 1000, 1000],
    metricKind: "hardware_sensitive",
    testsPassed: true,
  });
  assert.equal(negAssess.measurable, false);
  assert.ok(negAssess.blockers.some((b) => /negative/i.test(b)));

  // NaN / +/-Infinity / empty inputs throw RangeError cleanly across every entry point.
  const nonFinite = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const bad of nonFinite) {
    assert.throws(
      () => evaluatePairedComparison([{ a: 100, b: bad }], "lower"),
      RangeError,
    );
    assert.throws(
      () => evaluatePairedComparison([{ a: bad, b: 100 }], "lower"),
      RangeError,
    );
    assert.throws(() => checkStage1Screen({ a: 100, b: bad }, "lower"), RangeError);
    assert.throws(() => checkStage1Screen({ a: bad, b: 100 }, "higher"), RangeError);
    assert.throws(() => exactSignFlipPValue([0.1, bad, 0.2]), RangeError);
    assert.throws(() => median([1, bad, 2]), RangeError);
    assert.throws(() => mean([1, bad, 2]), RangeError);
    assert.throws(() => mad([1, bad, 2]), RangeError);
    assert.throws(() => robustCv([1, bad, 2]), RangeError);
    assert.throws(
      () =>
        computeCalibration({
          samples: [100, bad, 101],
          trialDurationsMs: [1000, 1000, 1000],
        }),
      RangeError,
    );
    assert.throws(
      () =>
        assessMeasurability({
          samples: [100, bad, 101],
          trialDurationsMs: [1000, 1000, 1000],
          metricKind: "hardware_sensitive",
          testsPassed: true,
        }),
      RangeError,
    );
    assert.throws(
      () =>
        assessSessionStability({
          samplesA: [100, bad, 101],
        }),
      RangeError,
    );
    assert.throws(
      () =>
        assessSessionStability({
          samplesA: [100, 100, 100],
          externalCpuLoad: bad,
        }),
      RangeError,
    );
  }

  assert.throws(() => evaluatePairedComparison([], "lower"), RangeError);
  assert.throws(() => exactSignFlipPValue([]), RangeError);
});
