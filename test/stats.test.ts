import assert from "node:assert/strict";
import test from "node:test";
import {
  assessMeasurability,
  assessSessionStability,
  checkStage1Screen,
  computeCalibration,
  computeNoiseFloor,
  DEFAULT_CALIBRATION_MAX_CV,
  DEFAULT_PAIR_COUNT,
  evaluatePairedComparison,
  exactSignFlipPValue,
  generatePairedSchedule,
  isBorderlineComparison,
  mad,
  mean,
  median,
  robustCv,
  studentTCriticalValue,
  type PairedSample,
} from "../src/stats.ts";

/** Deterministic Box-Muller normal generator for synthetic distribution tests. */
function makeSeededNormal(seed: number): () => number {
  let state = seed >>> 0;
  const uniform = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u1 = Math.max(1e-12, uniform());
    const u2 = uniform();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

test("median, mean, mad, and robustCv handle normal, outlier, quantized, and zero/near-zero inputs", () => {
  const input = [102, 98, 100, 101, 99];
  const snapshot = [...input];

  assert.equal(median(input), 100);
  assert.deepEqual(input, snapshot, "median must not mutate caller array");
  assert.equal(median([10, 20, 30, 40]), 25);
  assert.equal(mean(input), 100);
  assert.equal(mad(input), 1);

  // Exact MAD-based robust CV: 1.4826022... * 1 / 100
  assert.ok(Math.abs(robustCv(input) - 0.01482602218505602) < 1e-12);

  // Outlier resistance: single 5x GC spike does not explode robust CV.
  const withOutlier = [100.0, 100.4, 99.6, 100.2, 500.0];
  assert.ok(robustCv(withOutlier) < 0.01, `expected robust CV < 1%, got ${robustCv(withOutlier)}`);

  // Tied/quantized data where MAD === 0 but dispersion is real (40% of samples spike +20%).
  const quantizedNoisy = [100, 100, 100, 120, 120];
  assert.equal(mad(quantizedNoisy), 0);
  assert.ok(robustCv(quantizedNoisy) > 0.08, "MAD=0 fallback should expose real dispersion");

  // Constant arrays (including all zeros) have exact 0 CV.
  assert.equal(robustCv([100, 100, 100, 100, 100]), 0);
  assert.equal(robustCv([0, 0, 0, 0, 0]), 0);
  assert.equal(robustCv([42]), 0);

  // Zero and near-zero cancellation medians stay finite and positive (JSON-safe).
  for (const edge of [
    [0, 0, 0, 1, 2],
    [-1, 0, 1],
    [-1, 1e-16, 1],
  ]) {
    const cv = robustCv(edge);
    assert.ok(Number.isFinite(cv) && cv > 0.5, `expected finite large CV, got ${cv}`);
  }

  // Scale invariance for tiny positive values.
  const tiny = [1e-15, 2e-15, 3e-15, 4e-15, 5e-15];
  assert.ok(Math.abs(robustCv(tiny) - (1.482602218505602 * 1) / 3) < 1e-12);

  // Invalid inputs throw RangeError.
  assert.throws(() => median([]), RangeError);
  assert.throws(() => robustCv([1, Number.NaN, 2]), RangeError);
  assert.throws(() => mean([1, Number.POSITIVE_INFINITY]), RangeError);
});

test("studentTCriticalValue matches exact table for df=1..30, custom alpha, and Cornish-Fisher for df>30", () => {
  // Exact analytical values for df=1 and df=2 at alpha=0.05.
  assert.ok(Math.abs(studentTCriticalValue(1) - Math.tan(0.475 * Math.PI)) < 1e-11);
  assert.ok(
    Math.abs(studentTCriticalValue(2) - (Math.SQRT2 * 0.475) / Math.sqrt(0.975 * 0.025)) < 1e-11,
  );
  // Key df values for K=6 (df=5), K=10 (df=9), and df=30.
  assert.ok(Math.abs(studentTCriticalValue(5) - 2.570581835636) < 1e-10);
  assert.ok(Math.abs(studentTCriticalValue(9) - 2.262157162798) < 1e-10);
  assert.ok(Math.abs(studentTCriticalValue(30) - 2.042272456301) < 1e-10);

  // Monotonically decreasing from df=1 through df=1000 toward z_0.975 = 1.9599639845...
  let prev = studentTCriticalValue(1);
  for (const df of [2, 3, 5, 9, 15, 30, 31, 50, 100, 1000, 1_000_000]) {
    const cur = studentTCriticalValue(df);
    assert.ok(cur < prev, `expected tCrit(${df})=${cur} < prev=${prev}`);
    prev = cur;
  }
  assert.ok(Math.abs(studentTCriticalValue(1_000_000) - 1.95996398454) < 1e-5);
  assert.ok(Math.abs(studentTCriticalValue(31) - 2.039513446396) < 1e-5);

  // Custom alpha=0.01: df=5 is 4.03214298..., df=100 is 2.62589052...
  assert.ok(Math.abs(studentTCriticalValue(5, 0.01) - 4.032142983555) < 1e-8);
  assert.ok(Math.abs(studentTCriticalValue(100, 0.01) - 2.625890521) < 1e-5);

  assert.throws(() => studentTCriticalValue(0), RangeError);
  assert.throws(() => studentTCriticalValue(2.5), RangeError);
  assert.throws(() => studentTCriticalValue(5, 0), RangeError);
  assert.throws(() => studentTCriticalValue(5, 1), RangeError);
});

test("exactSignFlipPValue computes exact 2^K enumeration for K<=16 and deterministic MC for K>16", () => {
  // K=6 all-positive -> exact 2 / 64 = 0.03125.
  assert.equal(exactSignFlipPValue([0.05, 0.06, 0.04, 0.07, 0.05, 0.06]), 2 / 64);
  assert.equal(exactSignFlipPValue([0.05, 0.06, 0.04, 0.07, 0.05, 0.06]), 0.03125);

  // Two-sided symmetry: all-negative also gives exact 2 / 64 = 0.03125.
  assert.equal(exactSignFlipPValue([-0.05, -0.06, -0.04, -0.07, -0.05, -0.06]), 0.03125);

  // K=6 with 5 positive and 1 zero -> 4 / 64 = 0.0625 regardless of zero position.
  assert.equal(exactSignFlipPValue([0.1, 0.1, 0.1, 0.1, 0.1, 0]), 4 / 64);
  assert.equal(exactSignFlipPValue([0, 0.1, 0.1, 0.1, 0.1, 0.1]), 4 / 64);

  // Floating-point tie sensitivity: [0.2, 0.1, 0.1, 0.1, 0.1, -0.1] has exact p = 12/64 = 0.1875.
  assert.equal(exactSignFlipPValue([0.2, 0.1, 0.1, 0.1, 0.1, -0.1]), 12 / 64);

  // K=10 exact enumeration.
  assert.equal(
    exactSignFlipPValue([0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05]),
    2 / 1024,
  );
  assert.equal(
    exactSignFlipPValue([0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, -0.01]),
    4 / 1024,
  );

  // Scale invariance for arbitrarily tiny positive values (sumAbs < 1e-12).
  assert.equal(exactSignFlipPValue([1e-16, 1e-16, 1e-16, 1e-16, 1e-16, 1e-16]), 2 / 64);

  // K=16 exact enumeration (2^16 = 65536).
  const k16 = Array.from({ length: 16 }, (_, i) => 0.02 + i * 0.001);
  assert.equal(exactSignFlipPValue(k16), 2 / 65536);

  // Exact zeros and floating-point cancelling sums return 1.
  assert.equal(exactSignFlipPValue([0, 0, 0, 0, 0, 0]), 1);
  assert.equal(exactSignFlipPValue([0.1, 0.2, -0.3]), 1);

  // K=20 (>16) deterministic Monte Carlo fallback.
  const k20Pos = Array.from({ length: 20 }, () => 0.05);
  const p1 = exactSignFlipPValue(k20Pos);
  const p2 = exactSignFlipPValue(k20Pos);
  assert.equal(p1, p2, "K>16 Monte Carlo must be deterministic for identical inputs");
  assert.ok(p1 < 0.001, `expected tiny p-value for 20 positive pairs, got ${p1}`);

  const k20Null = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.02));
  assert.equal(exactSignFlipPValue(k20Null), 1);
});

test("computeCalibration and assessMeasurability enforce RFC-001 Phase 0 measurability gate", () => {
  const cleanSamples = [142.3, 141.4, 143.1, 142.0, 142.9];
  const cleanDurations = [1180, 1210, 1200, 1195, 1220];

  const stats = computeCalibration({
    samples: cleanSamples,
    trialDurationsMs: cleanDurations,
  });
  assert.equal(stats.median, 142.3);
  assert.ok(Math.abs(stats.mad - 0.6) < 1e-12);
  assert.ok(stats.cv < DEFAULT_CALIBRATION_MAX_CV);
  assert.ok(Math.abs(stats.cvPercent - stats.cv * 100) < 1e-12);
  assert.equal(stats.medianTrialDurationMs, 1200);
  assert.equal(stats.meanTrialDurationMs, 1201);

  const ok = assessMeasurability({
    samples: cleanSamples,
    trialDurationsMs: cleanDurations,
    metricKind: "hardware_sensitive",
    testsPassed: true,
    goldenDigest: "sha256:abc123",
    phaseDiagnostics: { parse: 45.2, join: 97.1 },
  });
  assert.equal(ok.measurable, true);
  assert.deepEqual(ok.blockers, []);
  assert.deepEqual(ok.warnings, []);
  assert.equal(ok.calibration.median, 142.3);
  assert.equal(ok.calibration.trialDurationMs, 1200);
  assert.equal(ok.calibration.goldenDigest, "sha256:abc123");
  assert.deepEqual(ok.calibration.phaseDiagnostics, { parse: 45.2, join: 97.1 });
  assert.equal(ok.calibration.warning, undefined);
  assert.equal(ok.minDetectableGain, computeNoiseFloor(stats.cv));
  assert.doesNotThrow(() => JSON.stringify(ok.calibration));

  // Fails measurability when baseline tests fail (even with no benchmark samples yet).
  const failedTests = assessMeasurability({
    samples: [],
    trialDurationsMs: [],
    metricKind: "hardware_sensitive",
    testsPassed: false,
  });
  assert.equal(failedTests.measurable, false);
  assert.ok(failedTests.blockers.some((b) => /tests failed/i.test(b)));

  // Fails measurability when CV > 4% on hardware_sensitive metric.
  const noisy = assessMeasurability({
    samples: [100, 112, 91, 108, 94],
    trialDurationsMs: [1000, 1010, 990, 1005, 995],
    metricKind: "hardware_sensitive",
    testsPassed: true,
  });
  assert.equal(noisy.measurable, false);
  assert.ok(noisy.stats.cv > 0.04);
  assert.ok(noisy.blockers.some((b) => /CV/i.test(b)));

  // Configurable CV threshold allows relaxed check when explicitly configured.
  const relaxed = assessMeasurability({
    samples: [100, 105, 95, 104, 96],
    trialDurationsMs: [1000, 1000, 1000, 1000, 1000],
    metricKind: "hardware_sensitive",
    testsPassed: true,
    thresholds: { maxHardwareSensitiveCv: 0.1 },
  });
  assert.equal(relaxed.measurable, true);

  // Deterministic metric passes cleanly with 0 CV and is not blocked by hardware CV gate.
  const deterministic = assessMeasurability({
    samples: [418_000, 418_000, 418_000],
    trialDurationsMs: [900, 910, 905],
    metricKind: "deterministic",
    testsPassed: true,
  });
  assert.equal(deterministic.measurable, true);
  assert.equal(deterministic.calibration.cv, 0);

  // Negative calibration samples block Phase 0 measurability (log-ratios require non-negative metrics).
  const negativeSamples = assessMeasurability({
    samples: [-5, -5, -5, -5, -5],
    trialDurationsMs: cleanDurations,
    metricKind: "hardware_sensitive",
    testsPassed: true,
  });
  assert.equal(negativeSamples.measurable, false);
  assert.ok(negativeSamples.blockers.some((b) => /negative/i.test(b)));

  // Unstable external dependency blocks loop start.
  const extDep = assessMeasurability({
    samples: cleanSamples,
    trialDurationsMs: cleanDurations,
    metricKind: "hardware_sensitive",
    testsPassed: true,
    hasUnstableExternalDependency: true,
  });
  assert.equal(extDep.measurable, false);
  assert.ok(extDep.blockers.some((b) => /external/i.test(b)));

  // Trial duration warnings outside 0.5-3s sweet spot do not block measurable targets.
  const tooFast = assessMeasurability({
    samples: cleanSamples,
    trialDurationsMs: [120, 115, 130, 118, 125],
    metricKind: "hardware_sensitive",
    testsPassed: true,
  });
  assert.equal(tooFast.measurable, true);
  assert.equal(tooFast.warnings.length, 1);
  assert.match(tooFast.calibration.warning ?? "", /below/i);

  const tooSlow = assessMeasurability({
    samples: cleanSamples,
    trialDurationsMs: [4500, 4600, 4400, 4550, 4520],
    metricKind: "hardware_sensitive",
    testsPassed: true,
  });
  assert.equal(tooSlow.measurable, true);
  assert.equal(tooSlow.warnings.length, 1);
  assert.match(tooSlow.calibration.warning ?? "", /exceeds/i);
});

test("generatePairedSchedule creates balanced randomized AB/BA schedules and extends K=6 -> K=10", () => {
  const defaultSched = generatePairedSchedule({ seed: 42 });
  assert.equal(defaultSched.length, DEFAULT_PAIR_COUNT);
  assert.equal(defaultSched.filter((x) => x === "AB").length, 3);
  assert.equal(defaultSched.filter((x) => x === "BA").length, 3);

  // Deterministic reproducibility for integer and string seeds.
  assert.deepEqual(generatePairedSchedule({ seed: 42 }), defaultSched);
  assert.deepEqual(
    generatePairedSchedule({ seed: "sherpa-run-1" }),
    generatePairedSchedule({ seed: "sherpa-run-1" }),
  );

  // Unbiased shuffling across seeds produces diverse permutations.
  const uniquePerms = new Set<string>();
  let abFirstCount = 0;
  for (let s = 0; s < 500; s++) {
    const sched = generatePairedSchedule({ seed: s });
    assert.equal(sched.filter((x) => x === "AB").length, 3);
    uniquePerms.add(sched.join(","));
    if (sched[0] === "AB") abFirstCount++;
  }
  assert.equal(uniquePerms.size, 20, "all C(6,3)=20 balanced permutations should be reachable");
  assert.ok(abFirstCount > 200 && abFirstCount < 300, `expected ~50% AB first, got ${abFirstCount}`);

  // Extending K=6 -> K=10 preserves prefix verbatim and adds 2 AB + 2 BA.
  const extended = generatePairedSchedule({
    existingSchedule: defaultSched,
    extendBy: 4,
    seed: 42,
  });
  assert.equal(extended.length, 10);
  assert.deepEqual(extended.slice(0, 6), defaultSched);
  const added = extended.slice(6);
  assert.equal(added.length, 4);
  assert.equal(added.filter((x) => x === "AB").length, 2);
  assert.equal(added.filter((x) => x === "BA").length, 2);
  assert.equal(extended.filter((x) => x === "AB").length, 5);
  assert.equal(extended.filter((x) => x === "BA").length, 5);

  // Extending an odd imbalanced prefix rebalances the combined total.
  const rebalanced = generatePairedSchedule({
    existingSchedule: ["AB", "AB", "BA"],
    extendBy: 3,
    seed: 7,
  });
  assert.equal(rebalanced.length, 6);
  assert.deepEqual(rebalanced.slice(0, 3), ["AB", "AB", "BA"]);
  assert.equal(rebalanced.filter((x) => x === "AB").length, 3);
  assert.equal(rebalanced.filter((x) => x === "BA").length, 3);

  assert.throws(() => generatePairedSchedule({ pairCount: 0 }), RangeError);
  assert.throws(
    () => generatePairedSchedule({ existingSchedule: defaultSched, extendBy: 0 }),
    RangeError,
  );
});

test("evaluatePairedComparison handles both lower and higher directions and exact K=6 p=0.03125", () => {
  // Direction: "lower" (latency, B faster than A by ~10%).
  const lowerWin: PairedSample[] = [
    { a: 100.2, b: 90.8 },
    { a: 100.8, b: 91.2 },
    { a: 99.6, b: 90.3 },
    { a: 100.5, b: 91.5 },
    { a: 99.9, b: 90.6 },
    { a: 100.1, b: 91.0 },
  ];
  const resLower = evaluatePairedComparison(lowerWin, "lower");
  assert.equal(resLower.pairCount, 6);
  assert.equal(resLower.signFlipPValue, 0.03125);
  assert.ok(resLower.relativeDelta > 0.09 && resLower.relativeDelta < 0.11);
  assert.ok(resLower.ci95Low > 0);
  assert.ok(resLower.ci95Low <= resLower.relativeDelta);
  assert.ok(resLower.relativeDelta <= resLower.ci95High);
  assert.ok(resLower.relativeDelta >= resLower.noiseFloor);
  assert.equal(resLower.accepted, true);
  assert.equal(isBorderlineComparison(resLower), false);

  // Direction: "lower" regression (B slower than A by ~10%) -> rejected despite p=0.03125.
  const lowerRegress = lowerWin.map(({ a, b }) => ({ a: b, b: a }));
  const resLowerReg = evaluatePairedComparison(lowerRegress, "lower");
  assert.equal(resLowerReg.signFlipPValue, 0.03125);
  assert.ok(resLowerReg.relativeDelta < 0);
  assert.ok(resLowerReg.ci95Low < 0);
  assert.equal(resLowerReg.accepted, false);
  assert.equal(isBorderlineComparison(resLowerReg), false);

  // Direction: "higher" (throughput, B higher than A by ~12%).
  const higherWin: PairedSample[] = [
    { a: 1000, b: 1120 },
    { a: 1005, b: 1124 },
    { a: 995, b: 1116 },
    { a: 1002, b: 1125 },
    { a: 998, b: 1118 },
    { a: 1001, b: 1121 },
  ];
  const resHigher = evaluatePairedComparison(higherWin, "higher");
  assert.equal(resHigher.signFlipPValue, 0.03125);
  assert.ok(resHigher.relativeDelta > 0.11 && resHigher.relativeDelta < 0.13);
  assert.ok(resHigher.ci95Low > 0);
  assert.equal(resHigher.accepted, true);

  // Direction: "higher" regression (B lower than A) -> rejected.
  const higherReg = higherWin.map(({ a, b }) => ({ a: b, b: a }));
  const resHigherReg = evaluatePairedComparison(higherReg, "higher");
  assert.ok(resHigherReg.relativeDelta < 0);
  assert.equal(resHigherReg.accepted, false);

  // Rejects tiny improvement below noise floor (0.5% < 1% floor) even with p=0.03125 and CI > 0.
  const belowFloor: PairedSample[] = [
    { a: 100.0, b: 99.5 },
    { a: 100.1, b: 99.6 },
    { a: 99.9, b: 99.4 },
    { a: 100.2, b: 99.7 },
    { a: 99.8, b: 99.3 },
    { a: 100.0, b: 99.5 },
  ];
  const resBelowFloor = evaluatePairedComparison(belowFloor, "lower");
  assert.equal(resBelowFloor.signFlipPValue, 0.03125);
  assert.ok(resBelowFloor.ci95Low > 0);
  assert.ok(resBelowFloor.relativeDelta < resBelowFloor.noiseFloor);
  assert.equal(resBelowFloor.accepted, false);
  assert.equal(isBorderlineComparison(resBelowFloor), false);

  // Rejects when 1.5 * withinSessionCv raises noise floor above 1% (e.g. ~2.5% gain < ~3.7% floor).
  const elevatedCvPairs: PairedSample[] = [
    { a: 100.0, b: 97.6 },
    { a: 102.5, b: 100.0 },
    { a: 97.5, b: 95.1 },
    { a: 103.0, b: 100.5 },
    { a: 97.0, b: 94.6 },
    { a: 100.0, b: 97.5 },
  ];
  const resElevatedCv = evaluatePairedComparison(elevatedCvPairs, "lower");
  assert.equal(resElevatedCv.signFlipPValue, 0.03125);
  assert.ok(resElevatedCv.ci95Low > 0);
  assert.ok(resElevatedCv.withinSessionCv > 0.02);
  assert.ok(resElevatedCv.noiseFloor > 0.03);
  assert.ok(resElevatedCv.relativeDelta > 0.02 && resElevatedCv.relativeDelta < resElevatedCv.noiseFloor);
  assert.equal(resElevatedCv.accepted, false);

  // K=5 cannot pass exact two-sided sign-flip p < 0.05 (min p = 2/32 = 0.0625).
  const resK5 = evaluatePairedComparison(lowerWin.slice(0, 5), "lower");
  assert.equal(resK5.signFlipPValue, 0.0625);
  assert.equal(resK5.accepted, false);
});

test("isBorderlineComparison triggers K=6 -> K=10 extension and resolves cleanly at K=10", () => {
  // K=6 pairs with modest ~1.2% gain and moderate pair spread -> CI clears 0 but straddles 1% noise floor.
  const firstSix: PairedSample[] = [
    { a: 100.0, b: 99.5 }, // +0.50%
    { a: 100.2, b: 98.4 }, // +1.83%
    { a: 99.9, b: 99.2 }, // +0.71%
    { a: 100.1, b: 98.3 }, // +1.83%
    { a: 100.0, b: 99.0 }, // +1.01%
    { a: 100.1, b: 98.6 }, // +1.52%
  ];
  const r6 = evaluatePairedComparison(firstSix, "lower");
  assert.ok(r6.ci95Low > 0, `expected ci95Low > 0, got ${r6.ci95Low}`);
  assert.ok(r6.ci95Low < r6.noiseFloor, `expected ci95Low < noiseFloor`);
  assert.ok(r6.ci95High >= r6.noiseFloor, `expected ci95High >= noiseFloor`);
  assert.equal(isBorderlineComparison(r6), true);

  // Auto-extend with +4 strong pairs -> K=10 confirms win and stops extending.
  const nextFourWin: PairedSample[] = [
    { a: 100.0, b: 98.4 },
    { a: 100.1, b: 98.5 },
    { a: 99.9, b: 98.3 },
    { a: 100.0, b: 98.4 },
  ];
  const r10Win = evaluatePairedComparison([...firstSix, ...nextFourWin], "lower");
  assert.equal(r10Win.pairCount, 10);
  assert.equal(r10Win.signFlipPValue, 2 / 1024);
  assert.equal(r10Win.accepted, true);
  assert.equal(isBorderlineComparison(r10Win), false, "must not extend past maxPairCount=10");

  // Auto-extend with +4 flat/regressing pairs -> K=10 rejects and stops extending.
  const nextFourFlat: PairedSample[] = [
    { a: 100.0, b: 100.3 },
    { a: 100.1, b: 100.2 },
    { a: 99.9, b: 100.1 },
    { a: 100.0, b: 100.4 },
  ];
  const r10Lose = evaluatePairedComparison([...firstSix, ...nextFourFlat], "lower");
  assert.equal(r10Lose.pairCount, 10);
  assert.equal(r10Lose.accepted, false);
  assert.equal(isBorderlineComparison(r10Lose), false);

  // CI crossing 0 is NOT borderline (RFC: "straddles noise floor but not 0").
  const crossesZero: PairedSample[] = [
    { a: 100, b: 98 },
    { a: 100, b: 101 },
    { a: 100, b: 97 },
    { a: 100, b: 102 },
    { a: 100, b: 98 },
    { a: 100, b: 99 },
  ];
  const rCross = evaluatePairedComparison(crossesZero, "lower");
  assert.ok(rCross.ci95Low <= 0);
  assert.equal(isBorderlineComparison(rCross), false);
});

test("thermal-drift cancellation under pairing beats unpaired comparison and never deadlocks watchdog", () => {
  // 1) Within-session linear thermal ramp (+5% drift across 6 pairs) + 5% true speedup.
  const driftingPairs: PairedSample[] = [
    { a: 100.0, b: 95.2 },
    { a: 101.0, b: 96.1 },
    { a: 102.0, b: 97.2 },
    { a: 103.0, b: 98.0 },
    { a: 104.0, b: 99.1 },
    { a: 105.0, b: 99.9 },
  ];
  const paired = evaluatePairedComparison(driftingPairs, "lower");
  assert.equal(paired.signFlipPValue, 0.03125);
  assert.ok(paired.ci95Low > 0.045, `paired CI should be tight around +5%, got low=${paired.ci95Low}`);
  assert.equal(paired.accepted, true);

  // Contrast: an unpaired t-statistic on the same raw arrays is drowned by thermal drift variance.
  const rawA = driftingPairs.map((p) => p.a);
  const rawB = driftingPairs.map((p) => p.b);
  const unpairedMeanDiff = mean(rawA) - mean(rawB);
  const varA = rawA.reduce((s, x) => s + (x - mean(rawA)) ** 2, 0) / (rawA.length - 1);
  const varB = rawB.reduce((s, x) => s + (x - mean(rawB)) ** 2, 0) / (rawB.length - 1);
  const unpairedSe = Math.sqrt(varA / rawA.length + varB / rawB.length);
  const unpairedLower95 = unpairedMeanDiff - studentTCriticalValue(10) * unpairedSe;
  assert.ok(
    unpairedLower95 < paired.ci95Low * mean(rawA) * 0.6,
    "paired estimator must have dramatically tighter uncertainty than unpaired under thermal drift",
  );

  // 2) Heavy between-session thermal throttling: cold Phase 0 was 100ms, now warm session is 140ms (+40% hotter!).
  // Candidate B at ~129ms is 29% SLOWER than cold Phase 0, yet +8.5% FASTER than rolling warm A.
  const throttledPairs: PairedSample[] = [
    { a: 140.2, b: 129.1 },
    { a: 139.8, b: 128.9 },
    { a: 140.5, b: 129.5 },
    { a: 139.9, b: 128.7 },
    { a: 140.1, b: 129.2 },
    { a: 140.3, b: 129.3 },
  ];
  const throttledRes = evaluatePairedComparison(throttledPairs, "lower");
  assert.equal(throttledRes.accepted, true);
  assert.ok(throttledRes.relativeDelta > 0.08);

  // Stability watchdog checks only within-session variance (never cold Phase 0) -> stable!
  const stability = assessSessionStability({
    samplesA: throttledPairs.map((p) => p.a),
    logRatios: throttledRes.logRatios,
    externalCpuLoad: 0.08,
  });
  assert.equal(stability.stable, true);
  assert.deepEqual(stability.reasons, []);
});

test("synthetic normal and skewed distributions maintain low false-positive rate and high power", () => {
  const randn = makeSeededNormal(2026);

  // Normal null (A and B drawn from identical N(100, 1.5^2)) across 200 trials: FP rate <= 5%.
  let normalFalsePositives = 0;
  for (let trial = 0; trial < 200; trial++) {
    const pairs: PairedSample[] = [];
    for (let i = 0; i < 6; i++) {
      pairs.push({
        a: 100 + 1.5 * randn(),
        b: 100 + 1.5 * randn(),
      });
    }
    if (evaluatePairedComparison(pairs, "lower").accepted) {
      normalFalsePositives++;
    }
  }
  assert.ok(
    normalFalsePositives <= 10,
    `expected <= 5% false positives under null, got ${normalFalsePositives}/200`,
  );

  // Right-skewed log-normal distribution (common in latency benchmarks): true 10% speedup detected reliably.
  let skewedDetections = 0;
  for (let trial = 0; trial < 100; trial++) {
    const pairs: PairedSample[] = [];
    for (let i = 0; i < 6; i++) {
      // Shared pair load factor + skewed per-trial jitter.
      const shared = Math.exp(0.03 * randn());
      const a = 100 * shared * Math.exp(0.015 * randn());
      const b = (100 / 1.1) * shared * Math.exp(0.015 * randn());
      pairs.push({ a, b });
    }
    if (evaluatePairedComparison(pairs, "lower").accepted) {
      skewedDetections++;
    }
  }
  assert.ok(
    skewedDetections >= 90,
    `expected >= 90% detection power for 10% log-normal speedup, got ${skewedDetections}/100`,
  );
});

test("evaluatePairedComparison handles zero, non-positive, single-pair, and deterministic edge cases safely", () => {
  // Deterministic 0-byte reduction (e.g. eliminated heap allocations from 100 bytes -> 0 bytes).
  const toZero: PairedSample[] = Array.from({ length: 6 }, () => ({ a: 100, b: 0 }));
  const resToZero = evaluatePairedComparison(toZero, "lower");
  assert.equal(resToZero.accepted, true);
  assert.ok(Number.isFinite(resToZero.relativeDelta) && resToZero.relativeDelta > 1);
  assert.ok(Number.isFinite(resToZero.ci95Low) && resToZero.ci95Low > 0);
  assert.doesNotThrow(() => JSON.stringify(resToZero));

  // Deterministic 0 -> 0 no-op.
  const zeroZero: PairedSample[] = Array.from({ length: 6 }, () => ({ a: 0, b: 0 }));
  const resZeroZero = evaluatePairedComparison(zeroZero, "lower");
  assert.equal(resZeroZero.accepted, false);
  assert.equal(resZeroZero.relativeDelta, 0);
  assert.equal(resZeroZero.signFlipPValue, 1);

  // Regression from 0 -> 10 bytes ("lower").
  const fromZeroRegress: PairedSample[] = Array.from({ length: 6 }, () => ({ a: 0, b: 10 }));
  const resFromZero = evaluatePairedComparison(fromZeroRegress, "lower");
  assert.equal(resFromZero.accepted, false);
  assert.ok(resFromZero.relativeDelta < 0);

  // Score improved from 0 -> 50 ("higher").
  const higherFromZero: PairedSample[] = Array.from({ length: 6 }, () => ({ a: 0, b: 50 }));
  const resHigherFromZero = evaluatePairedComparison(higherFromZero, "higher");
  assert.equal(resHigherFromZero.accepted, true);

  // Negative sentinel guard: broken benchmark returning -1ms MUST NEVER be accepted as faster.
  const negativeBug: PairedSample[] = Array.from({ length: 6 }, () => ({ a: 100, b: -1 }));
  const resNeg = evaluatePairedComparison(negativeBug, "lower");
  assert.equal(resNeg.accepted, false);
  assert.match(resNeg.reason, /negative/i);
  assert.ok(Number.isFinite(resNeg.relativeDelta) && Number.isFinite(resNeg.ci95Low));

  // Single pair (K=1) safely rejected with finite bounds and not borderline.
  const resSingle = evaluatePairedComparison([{ a: 100, b: 80 }], "lower");
  assert.equal(resSingle.accepted, false);
  assert.equal(resSingle.signFlipPValue, 1);
  assert.ok(resSingle.ci95Low <= 0);
  assert.equal(isBorderlineComparison(resSingle), false);

  // Empty / non-finite throws RangeError.
  assert.throws(() => evaluatePairedComparison([], "lower"), RangeError);
  assert.throws(() => evaluatePairedComparison([{ a: 100, b: Number.NaN }], "lower"), RangeError);
});

test("checkStage1Screen filters clear regressions against rolling warm A while tolerating noise", () => {
  // Lower is better: clear win passes.
  const win = checkStage1Screen({ a: 135, b: 125 }, "lower");
  assert.equal(win.pass, true);
  assert.ok(win.relativeDelta > 0.07);

  // Tiny regression within 2% default margin passes to full evaluation.
  const smallJitter = checkStage1Screen({ a: 100, b: 101.2 }, "lower");
  assert.equal(smallJitter.pass, true);

  // Clear regression beyond 2% margin fast-fails immediately.
  const clearRegress = checkStage1Screen({ a: 100, b: 106 }, "lower");
  assert.equal(clearRegress.pass, false);

  // Higher is better: drop > 2% fails, gain passes.
  assert.equal(checkStage1Screen({ a: 100, b: 95 }, "higher").pass, false);
  assert.equal(checkStage1Screen({ a: 100, b: 105 }, "higher").pass, true);

  // Scales screening tolerance with baselineCv (2 * 0.03 = 6% margin).
  assert.equal(
    checkStage1Screen({ a: 100, b: 104 }, "lower", { baselineCv: 0.03 }).pass,
    true,
  );
  assert.equal(
    checkStage1Screen({ a: 100, b: 108 }, "lower", { baselineCv: 0.03 }).pass,
    false,
  );

  // Handles zero and negative inputs safely.
  assert.equal(checkStage1Screen({ a: 50, b: 0 }, "lower").pass, true);
  assert.equal(checkStage1Screen({ a: 0, b: 50 }, "lower").pass, false);
  assert.equal(checkStage1Screen({ a: 0, b: 0 }, "lower").pass, true);
  assert.equal(checkStage1Screen({ a: 100, b: -5 }, "lower").pass, false);
});

test("assessSessionStability flags high within-session CV, noisy d_i spread, and external CPU load", () => {
  // High within-session CV of A (> 4%).
  const noisyA = assessSessionStability({
    samplesA: [100, 114, 92, 111, 95, 108],
  });
  assert.equal(noisyA.stable, false);
  assert.ok(noisyA.withinSessionCv > 0.04);
  assert.ok(noisyA.reasons.some((r) => /CV/i.test(r)));

  // Flat A (0% CV) but wild paired log-ratio spread (noisy B).
  const noisyDiffs = assessSessionStability({
    samplesA: [100, 100, 100, 100, 100, 100],
    logRatios: [0.12, -0.09, 0.14, -0.07, 0.11, -0.08],
  });
  assert.equal(noisyDiffs.stable, false);
  assert.equal(noisyDiffs.withinSessionCv, 0);
  assert.ok((noisyDiffs.logRatioSpread ?? 0) > 0.06);
  assert.ok(noisyDiffs.reasons.some((r) => /log-ratio/i.test(r)));

  // External host CPU load > 25%.
  const busyCpu = assessSessionStability({
    samplesA: [100.1, 100.2, 99.9, 100.0, 100.3, 99.8],
    externalCpuLoad: 0.35,
  });
  assert.equal(busyCpu.stable, false);
  assert.ok(busyCpu.reasons.some((r) => /CPU/i.test(r)));

  // Sparse inputs (< 2 samples) remain safe and stable when CPU is quiet.
  const sparse = assessSessionStability({
    samplesA: [100],
    logRatios: [0.05],
    externalCpuLoad: 0.05,
  });
  assert.equal(sparse.stable, true);
  assert.equal(sparse.withinSessionCv, 0);
  assert.equal(sparse.logRatioSpread, 0);

  // Invalid NaN / negative / infinite stability thresholds throw RangeError rather than masking instability.
  assert.throws(
    () =>
      assessSessionStability({
        samplesA: [100, 120, 90, 115],
        thresholds: { maxWithinSessionCv: Number.NaN },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      assessSessionStability({
        samplesA: [100, 100],
        logRatios: [0.2, -0.2],
        thresholds: { maxLogRatioSpread: -0.01 },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      assessSessionStability({
        samplesA: [100, 100],
        externalCpuLoad: 0.5,
        thresholds: { maxExternalCpuLoad: Number.POSITIVE_INFINITY },
      }),
    RangeError,
  );
});
