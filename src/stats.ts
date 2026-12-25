import type {
  CalibrationResult,
  MetricDirection,
  MetricKind,
  PairedComparisonResult,
} from "./types.ts";

/** Normal consistency factor for MAD: 1 / Phi^-1(0.75). */
const MAD_NORMAL_CONSISTENCY = 1.482602218505602;
/** Normal consistency factor for mean absolute deviation: sqrt(pi / 2). */
const MEAN_AD_NORMAL_CONSISTENCY = 1.2533141373155001;
/** Relative threshold for treating a median as near-zero cancellation noise. */
const NEAR_ZERO_MEDIAN_REL_EPS = 1e-12;
/** Positive floor factor relative to minimum positive value when handling exact zeros. */
const ZERO_LOG_FLOOR_FACTOR = 1e-6;
/** Exact enumeration limit for paired sign-flip permutation test (2^16 = 65,536). */
const EXACT_SIGN_FLIP_MAX_PAIRS = 16;

export const DEFAULT_CALIBRATION_MAX_CV = 0.04;
export const DEFAULT_SWEET_SPOT_MIN_MS = 500;
export const DEFAULT_SWEET_SPOT_MAX_MS = 3_000;
export const DEFAULT_PAIR_COUNT = 6;
export const DEFAULT_EXTENDED_PAIR_COUNT = 10;
export const DEFAULT_EXTENSION_PAIRS = 4;
export const DEFAULT_ALPHA = 0.05;
export const DEFAULT_MIN_NOISE_FLOOR = 0.01;
export const DEFAULT_NOISE_FLOOR_CV_MULTIPLIER = 1.5;
export const DEFAULT_STAGE1_MIN_REGRESSION_MARGIN = 0.02;
export const DEFAULT_STABILITY_MAX_CV = 0.04;
export const DEFAULT_STABILITY_MAX_LOG_RATIO_SPREAD = 0.06;
export const DEFAULT_STABILITY_MAX_EXTERNAL_CPU = 0.25;

/**
 * Exact two-sided 95% (alpha = 0.05, upper-tail p = 0.975) Student-t critical values
 * indexed by degrees of freedom df = 1..30 (index 0 unused).
 */
const T_CRITICAL_95_TWO_SIDED: readonly number[] = [
  Number.NaN,
  /* df= 1 */ 12.706204736175,
  /* df= 2 */ 4.302652729749,
  /* df= 3 */ 3.182446305284,
  /* df= 4 */ 2.776445105198,
  /* df= 5 */ 2.570581835636,
  /* df= 6 */ 2.446911851145,
  /* df= 7 */ 2.364624251593,
  /* df= 8 */ 2.306004135204,
  /* df= 9 */ 2.262157162798,
  /* df=10 */ 2.228138851986,
  /* df=11 */ 2.200985160092,
  /* df=12 */ 2.178812829667,
  /* df=13 */ 2.160368656463,
  /* df=14 */ 2.144786687918,
  /* df=15 */ 2.131449545560,
  /* df=16 */ 2.119905299221,
  /* df=17 */ 2.109815577833,
  /* df=18 */ 2.100922040241,
  /* df=19 */ 2.093024054408,
  /* df=20 */ 2.085963447266,
  /* df=21 */ 2.079613844728,
  /* df=22 */ 2.073873067904,
  /* df=23 */ 2.068657610419,
  /* df=24 */ 2.063898561628,
  /* df=25 */ 2.059538552753,
  /* df=26 */ 2.055529438643,
  /* df=27 */ 2.051830516480,
  /* df=28 */ 2.048407141795,
  /* df=29 */ 2.045229642133,
  /* df=30 */ 2.042272456301,
];

export type PairOrder = "AB" | "BA";

export interface PairedSample {
  readonly a: number;
  readonly b: number;
}

export interface ComputeCalibrationInput {
  readonly samples: readonly number[];
  readonly trialDurationsMs: readonly number[];
}

export interface CalibrationStats {
  readonly samples: readonly number[];
  readonly median: number;
  readonly mad: number;
  /** Robust coefficient of variation as a dimensionless fraction (e.g. 0.009 for 0.9%). */
  readonly cv: number;
  /** Robust coefficient of variation as a percentage (cv * 100). */
  readonly cvPercent: number;
  readonly meanTrialDurationMs: number;
  readonly medianTrialDurationMs: number;
}

export interface MeasurabilityThresholds {
  /** Maximum allowed baseline CV fraction for hardware_sensitive metrics. Default: 0.04 (4%). */
  readonly maxHardwareSensitiveCv?: number;
  /** Lower bound of trial duration sweet spot in ms. Default: 500. */
  readonly minSweetSpotDurationMs?: number;
  /** Upper bound of trial duration sweet spot in ms. Default: 3000. */
  readonly maxSweetSpotDurationMs?: number;
  /** Minimum number of calibration samples required. Default: 3 (hardware_sensitive) / 1 (deterministic). */
  readonly minSamples?: number;
}

export interface AssessMeasurabilityInput {
  readonly samples: readonly number[];
  readonly trialDurationsMs: readonly number[];
  readonly metricKind: MetricKind;
  readonly testsPassed: boolean;
  readonly goldenDigest?: string;
  readonly phaseDiagnostics?: Readonly<Record<string, number>>;
  /** Set true if scouting/calibration detected unstable external network/I/O dependencies. */
  readonly hasUnstableExternalDependency?: boolean;
  readonly thresholds?: MeasurabilityThresholds;
}

export interface MeasurabilityAssessment {
  readonly measurable: boolean;
  readonly calibration: CalibrationResult;
  readonly stats: CalibrationStats;
  /** Hard blockers refusing to start the optimization loop. */
  readonly blockers: readonly string[];
  /** Non-fatal warnings (e.g. trial duration outside the 0.5-3s sweet spot). */
  readonly warnings: readonly string[];
  /** Minimum detectable relative gain at this calibration noise level: max(0.01, 1.5 * cv). */
  readonly minDetectableGain: number;
}

export interface PairedScheduleOptions {
  /** Number of pairs to generate when creating a fresh schedule. Default: 6. */
  readonly pairCount?: number;
  /** Deterministic seed for reproducible shuffling (tests); unseeded uses Math.random(). */
  readonly seed?: number | string;
  /** Existing schedule to extend (preserves prefix verbatim). */
  readonly existingSchedule?: readonly PairOrder[];
  /** Number of balanced pairs to append to existingSchedule. Default: 4. */
  readonly extendBy?: number;
}

export interface PairedComparisonOptions {
  /** Two-sided significance level for paired t-CI and sign-flip test. Default: 0.05. */
  readonly alpha?: number;
  /** Minimum absolute noise floor fraction. Default: 0.01 (1%). */
  readonly minNoiseFloor?: number;
  /** Multiplier applied to withinSessionCv in noise floor. Default: 1.5. */
  readonly noiseFloorCvMultiplier?: number;
  /** Optional explicit override for withinSessionCv (defaults to robustCv of A samples). */
  readonly withinSessionCvOverride?: number;
  /** Monte Carlo permutation iterations used only when K > 16. Default: 10000. */
  readonly monteCarloPermutations?: number;
  /** Optional seed for Monte Carlo permutations when K > 16. */
  readonly seed?: number | string;
}

export interface BorderlineOptions {
  /** Pair count ceiling beyond which auto-extension stops. Default: 10. */
  readonly maxPairCount?: number;
}

export interface Stage1ScreenOptions {
  /** Explicit maximum tolerated regression fraction (positive number). */
  readonly maxRegressionMargin?: number;
  /** Optional baseline or rolling CV fraction used when maxRegressionMargin is omitted. */
  readonly baselineCv?: number;
  /** Multiplier on baselineCv for default margin max(0.02, cvMultiplier * baselineCv). Default: 2. */
  readonly cvMultiplier?: number;
}

export interface Stage1ScreenResult {
  readonly pass: boolean;
  readonly logRatio: number;
  /** Direction-aligned relative improvement exp(logRatio) - 1 (positive means B improved over A). */
  readonly relativeDelta: number;
  /** Maximum tolerated regression fraction before fast-failing. */
  readonly margin: number;
  readonly reason: string;
}

export interface SessionStabilityThresholds {
  /** Maximum short-term within-session CV of A (fraction). Default: 0.04 (4%). */
  readonly maxWithinSessionCv?: number;
  /** Maximum robust dispersion of paired log-ratios d_i. Default: 0.06. */
  readonly maxLogRatioSpread?: number;
  /** Maximum non-sherpa host CPU utilization fraction in [0, 1]. Default: 0.25 (25%). */
  readonly maxExternalCpuLoad?: number;
}

export interface AssessSessionStabilityInput {
  /** Within-session incumbent A measurements (never compared against cold Phase 0). */
  readonly samplesA: readonly number[];
  /** Optional paired log-ratios d_i from the current session. */
  readonly logRatios?: readonly number[];
  /** Optional non-sherpa external host CPU load fraction in [0, 1]. */
  readonly externalCpuLoad?: number;
  readonly thresholds?: SessionStabilityThresholds;
}

export interface SessionStabilityAssessment {
  readonly stable: boolean;
  /** Robust within-session CV of A (fraction). */
  readonly withinSessionCv: number;
  /** Robust spread of paired log-ratios d_i, when logRatios were provided. */
  readonly logRatioSpread?: number;
  /** Echoed external CPU load fraction, when provided. */
  readonly externalCpuLoad?: number;
  /** Non-empty instability reasons when stable === false. */
  readonly reasons: readonly string[];
}

function assertFiniteNumbers(values: readonly number[], name: string, requireNonEmpty = true): void {
  if (requireNonEmpty && values.length === 0) {
    throw new RangeError(`${name} must not be empty.`);
  }
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) {
      throw new RangeError(`${name}[${i}] must be a finite number (got ${String(values[i])}).`);
    }
  }
}

export function mean(values: readonly number[]): number {
  assertFiniteNumbers(values, "values");
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
  }
  return sum / values.length;
}

export function median(values: readonly number[]): number {
  assertFiniteNumbers(values, "values");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mad(values: readonly number[], center?: number): number {
  assertFiniteNumbers(values, "values");
  if (center !== undefined && !Number.isFinite(center)) {
    throw new RangeError(`center must be a finite number (got ${String(center)}).`);
  }
  const med = center ?? median(values);
  const absDevs = new Array<number>(values.length);
  for (let i = 0; i < values.length; i++) {
    absDevs[i] = Math.abs(values[i]! - med);
  }
  return median(absDevs);
}

/**
 * Robust scale estimator: 1.4826 * MAD, falling back to 1.2533 * meanAD only when
 * MAD === 0 on non-constant (e.g. tied/quantized) samples so dispersion is not masked.
 */
function robustScale(values: readonly number[], center?: number): number {
  if (values.length < 2) {
    return 0;
  }
  const med = center ?? median(values);
  const rawMad = mad(values, med);
  if (rawMad > 0) {
    return MAD_NORMAL_CONSISTENCY * rawMad;
  }
  let absDevSum = 0;
  for (let i = 0; i < values.length; i++) {
    absDevSum += Math.abs(values[i]! - med);
  }
  const meanAd = absDevSum / values.length;
  if (meanAd === 0) {
    return 0;
  }
  return MEAN_AD_NORMAL_CONSISTENCY * meanAd;
}

/**
 * Computes robust CV as a finite non-negative fraction (e.g. 0.009 for 0.9%).
 * Safely handles exact-zero and near-zero cancellation medians without returning NaN/Infinity.
 */
export function robustCv(values: readonly number[]): number {
  assertFiniteNumbers(values, "values");
  if (values.length < 2) {
    return 0;
  }
  const med = median(values);
  const sigma = robustScale(values, med);
  if (sigma === 0) {
    return 0;
  }

  let maxAbs = 0;
  let absSum = 0;
  for (let i = 0; i < values.length; i++) {
    const av = Math.abs(values[i]!);
    if (av > maxAbs) {
      maxAbs = av;
    }
    absSum += av;
  }

  const absMedian = Math.abs(med);
  if (absMedian > NEAR_ZERO_MEDIAN_REL_EPS * maxAbs && absMedian > 0) {
    return sigma / absMedian;
  }

  const absMean = absSum / values.length;
  if (absMean === 0) {
    return 0;
  }
  return sigma / absMean;
}

function sampleStdDev(values: readonly number[], avg: number): number {
  if (values.length < 2) {
    return 0;
  }
  let sqSum = 0;
  for (let i = 0; i < values.length; i++) {
    const diff = values[i]! - avg;
    sqSum += diff * diff;
  }
  return Math.sqrt(sqSum / (values.length - 1));
}

function safeExpMinus1(x: number): number {
  // Guard against floating-point overflow into Infinity (which breaks JSON serialization).
  if (x >= 700) {
    return Math.exp(700) - 1;
  }
  if (x <= -700) {
    return -1;
  }
  return Math.expm1(x);
}

/** Lanczos log-gamma approximation accurate to ~15 digits for z > 0. */
function logGamma(z: number): number {
  const coeffs = [
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < coeffs.length; i++) {
    x += coeffs[i]! / (zm1 + i + 1);
  }
  const t = zm1 + coeffs.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Modified Lentz continued fraction for regularized incomplete beta I_x(a, b). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIter = 200;
  const eps = 3e-14;
  const fpMin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;

  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;

  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) {
      break;
    }
  }
  return h;
}

function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

function studentTTwoSidedTailProb(tAbs: number, df: number): number {
  const x = df / (df + tAbs * tAbs);
  return regularizedIncompleteBeta(df / 2, 0.5, x);
}

/**
 * Peter John Acklam's rational approximation to the standard normal inverse CDF.
 * Relative error < 1.15e-9 across (0, 1).
 */
function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    throw new RangeError(`Probability p must lie strictly in (0, 1) (got ${p}).`);
  }
  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.383577518672690e2,
    -3.066479806614716e1,
    2.506628277459239e0,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838e0,
    -2.549732539343734e0,
    4.374664141464968e0,
    2.938163982698783e0,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996e0,
    3.754408661907416e0,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  );
}

/**
 * Exact two-sided Student-t critical value t_{1 - alpha/2, df}.
 * Uses exact lookup table for df = 1..30 at alpha = 0.05, exact CDF inversion for
 * custom alpha at df <= 30, and Cornish-Fisher normal approximation for df > 30.
 */
export function studentTCriticalValue(df: number, alpha = DEFAULT_ALPHA): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`Degrees of freedom df must be a positive integer (got ${df}).`);
  }
  if (!(alpha > 0 && alpha < 1)) {
    throw new RangeError(`Significance level alpha must lie strictly in (0, 1) (got ${alpha}).`);
  }

  if (df <= 30 && Math.abs(alpha - 0.05) <= 1e-12) {
    return T_CRITICAL_95_TWO_SIDED[df]!;
  }

  if (df > 30) {
    const z = normalQuantile(1 - alpha / 2);
    const invDf = 1 / df;
    const z2 = z * z;
    const z3 = z2 * z;
    const z5 = z3 * z2;
    const z7 = z5 * z2;
    return (
      z +
      ((z3 + z) / 4) * invDf +
      ((5 * z5 + 16 * z3 + 3 * z) / 96) * invDf * invDf +
      ((3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / 384) * invDf * invDf * invDf
    );
  }

  // Exact bisection on two-sided Student-t tail probability for df <= 30 with custom alpha.
  let lo = 0;
  let hi = 1;
  while (studentTTwoSidedTailProb(hi, df) > alpha) {
    hi *= 2;
  }
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (studentTTwoSidedTailProb(mid, df) > alpha) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

function hashSeed(seed: number | string): number {
  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) {
      throw new RangeError(`Seed must be a finite number (got ${seed}).`);
    }
    let h = Math.imul(Math.trunc(seed) ^ 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hashNumbersSeed(values: readonly number[]): number {
  const buf = new ArrayBuffer(8);
  const f64 = new Float64Array(buf);
  const u32 = new Uint32Array(buf);
  let h = 2166136261;
  for (let i = 0; i < values.length; i++) {
    f64[0] = values[i]!;
    h ^= u32[0]!;
    h = Math.imul(h, 16777619);
    h ^= u32[1]!;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createPrng(seed?: number | string, salt = 0): () => number {
  if (seed === undefined) {
    return () => Math.random();
  }
  let state = (hashSeed(seed) ^ Math.imul(salt + 1, 0x9e3779b9)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Computes calibration summary statistics (median, MAD, robust CV, trial duration).
 */
export function computeCalibration(input: ComputeCalibrationInput): CalibrationStats {
  assertFiniteNumbers(input.samples, "samples");
  assertFiniteNumbers(input.trialDurationsMs, "trialDurationsMs");
  for (let i = 0; i < input.trialDurationsMs.length; i++) {
    if (input.trialDurationsMs[i]! < 0) {
      throw new RangeError(
        `trialDurationsMs[${i}] must be non-negative (got ${input.trialDurationsMs[i]}).`,
      );
    }
  }

  const samplesCopy = [...input.samples];
  const med = median(samplesCopy);
  const rawMad = mad(samplesCopy, med);
  const cv = robustCv(samplesCopy);

  return {
    samples: samplesCopy,
    median: med,
    mad: rawMad,
    cv,
    cvPercent: cv * 100,
    meanTrialDurationMs: mean(input.trialDurationsMs),
    medianTrialDurationMs: median(input.trialDurationsMs),
  };
}

export function computeNoiseFloor(
  withinSessionCv: number,
  options?: {
    readonly minNoiseFloor?: number;
    readonly noiseFloorCvMultiplier?: number;
  },
): number {
  if (!Number.isFinite(withinSessionCv) || withinSessionCv < 0) {
    throw new RangeError(
      `withinSessionCv must be a finite non-negative number (got ${withinSessionCv}).`,
    );
  }
  const minNoiseFloor = options?.minNoiseFloor ?? DEFAULT_MIN_NOISE_FLOOR;
  const multiplier = options?.noiseFloorCvMultiplier ?? DEFAULT_NOISE_FLOOR_CV_MULTIPLIER;
  if (!Number.isFinite(minNoiseFloor) || minNoiseFloor < 0) {
    throw new RangeError(`minNoiseFloor must be finite and >= 0 (got ${minNoiseFloor}).`);
  }
  if (!Number.isFinite(multiplier) || multiplier < 0) {
    throw new RangeError(`noiseFloorCvMultiplier must be finite and >= 0 (got ${multiplier}).`);
  }
  return Math.max(minNoiseFloor, multiplier * withinSessionCv);
}

/**
 * Evaluates Phase 0 measurability gate per RFC-001 §3.2:
 * - Blocks on failing baseline tests
 * - Blocks on baseline CV > 4% (configurable) for hardware_sensitive metrics
 * - Blocks on unstable external network/I/O dependencies
 * - Warns when median trial duration falls outside the 0.5-3.0s sweet spot
 * - Produces a `CalibrationResult` matching `src/types.ts`
 */
export function assessMeasurability(input: AssessMeasurabilityInput): MeasurabilityAssessment {
  const maxCv = input.thresholds?.maxHardwareSensitiveCv ?? DEFAULT_CALIBRATION_MAX_CV;
  const minSweetSpotMs = input.thresholds?.minSweetSpotDurationMs ?? DEFAULT_SWEET_SPOT_MIN_MS;
  const maxSweetSpotMs = input.thresholds?.maxSweetSpotDurationMs ?? DEFAULT_SWEET_SPOT_MAX_MS;
  const defaultMinSamples = input.metricKind === "deterministic" ? 1 : 3;
  const minSamples = input.thresholds?.minSamples ?? defaultMinSamples;

  if (!Number.isFinite(maxCv) || maxCv < 0) {
    throw new RangeError(`maxHardwareSensitiveCv must be finite and >= 0 (got ${maxCv}).`);
  }
  if (!Number.isFinite(minSweetSpotMs) || minSweetSpotMs < 0) {
    throw new RangeError(
      `minSweetSpotDurationMs must be finite and >= 0 (got ${minSweetSpotMs}).`,
    );
  }
  if (!Number.isFinite(maxSweetSpotMs) || maxSweetSpotMs < minSweetSpotMs) {
    throw new RangeError(
      `maxSweetSpotDurationMs (${maxSweetSpotMs}) must be >= minSweetSpotDurationMs (${minSweetSpotMs}).`,
    );
  }
  if (!Number.isInteger(minSamples) || minSamples < 1) {
    throw new RangeError(`minSamples must be a positive integer (got ${minSamples}).`);
  }
  assertFiniteNumbers(input.trialDurationsMs, "trialDurationsMs", false);
  for (let i = 0; i < input.trialDurationsMs.length; i++) {
    if (input.trialDurationsMs[i]! < 0) {
      throw new RangeError(
        `trialDurationsMs[${i}] must be non-negative (got ${input.trialDurationsMs[i]}).`,
      );
    }
  }

  const blockers: string[] = [];
  const warnings: string[] = [];

  if (!input.testsPassed) {
    blockers.push("Baseline correctness tests failed; fix failing tests before optimizing.");
  }

  if (input.hasUnstableExternalDependency) {
    blockers.push(
      "Benchmark depends on unstable external network/I/O; provide a deterministic local fixture.",
    );
  }

  let stats: CalibrationStats;
  if (input.samples.length === 0) {
    stats = {
      samples: [],
      median: 0,
      mad: 0,
      cv: 0,
      cvPercent: 0,
      meanTrialDurationMs:
        input.trialDurationsMs.length > 0 ? mean(input.trialDurationsMs) : 0,
      medianTrialDurationMs:
        input.trialDurationsMs.length > 0 ? median(input.trialDurationsMs) : 0,
    };
    blockers.push("Baseline calibration produced no metric samples.");
  } else {
    const durations =
      input.trialDurationsMs.length > 0 ? input.trialDurationsMs : [0];
    stats = computeCalibration({
      samples: input.samples,
      trialDurationsMs: durations,
    });

    if (input.samples.some((v) => v < 0)) {
      blockers.push(
        "Baseline calibration contained negative sample(s); paired log-ratio evaluation requires non-negative metrics.",
      );
    }

    if (input.samples.length < minSamples) {
      blockers.push(
        `Insufficient calibration samples (${input.samples.length} < ${minSamples} required).`,
      );
    }

    if (input.metricKind === "hardware_sensitive" && stats.cv > maxCv) {
      blockers.push(
        `Baseline noise CV ${(stats.cv * 100).toFixed(2)}% exceeds maximum threshold ${(maxCv * 100).toFixed(1)}% for hardware_sensitive metrics.`,
      );
    } else if (input.metricKind === "deterministic" && stats.cv > 0) {
      warnings.push(
        `Deterministic metric exhibited non-zero calibration CV (${(stats.cv * 100).toFixed(2)}%).`,
      );
    }

    if (input.trialDurationsMs.length > 0) {
      if (stats.medianTrialDurationMs < minSweetSpotMs) {
        warnings.push(
          `Median trial duration (${stats.medianTrialDurationMs.toFixed(0)}ms) is below the ${minSweetSpotMs}-${maxSweetSpotMs}ms sweet spot; startup/JIT jitter may inflate noise.`,
        );
      } else if (stats.medianTrialDurationMs > maxSweetSpotMs) {
        warnings.push(
          `Median trial duration (${stats.medianTrialDurationMs.toFixed(0)}ms) exceeds the ${minSweetSpotMs}-${maxSweetSpotMs}ms sweet spot; paired A/B confirmation may be slow.`,
        );
      }
    }
  }

  const calibration: CalibrationResult = {
    samples: stats.samples,
    median: stats.median,
    mad: stats.mad,
    cv: stats.cv,
    trialDurationMs: stats.medianTrialDurationMs,
    ...(input.goldenDigest !== undefined ? { goldenDigest: input.goldenDigest } : {}),
    ...(input.phaseDiagnostics !== undefined
      ? { phaseDiagnostics: input.phaseDiagnostics }
      : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };

  return {
    measurable: blockers.length === 0,
    calibration,
    stats,
    blockers,
    warnings,
    minDetectableGain: computeNoiseFloor(stats.cv),
  };
}

/**
 * Generates a counterbalanced randomized AB/BA pair execution schedule.
 * - Default K=6 yields 3 AB + 3 BA in shuffled order.
 * - Pass `existingSchedule` + `extendBy` (default 4) to extend K=6 -> K=10 while
 *   preserving the initial prefix verbatim and appending balanced pairs (e.g. 2 AB + 2 BA).
 */
export function generatePairedSchedule(options?: PairedScheduleOptions): PairOrder[] {
  const existing = options?.existingSchedule;
  const salt = existing ? existing.length : 0;
  const rng = createPrng(options?.seed, salt);

  const shuffle = (items: PairOrder[]): PairOrder[] => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = items[i]!;
      items[i] = items[j]!;
      items[j] = tmp;
    }
    return items;
  };

  if (existing !== undefined) {
    const extendBy = options?.extendBy ?? DEFAULT_EXTENSION_PAIRS;
    if (!Number.isInteger(extendBy) || extendBy < 1) {
      throw new RangeError(`extendBy must be a positive integer (got ${extendBy}).`);
    }
    let existingAb = 0;
    for (let i = 0; i < existing.length; i++) {
      const order = existing[i];
      if (order !== "AB" && order !== "BA") {
        throw new RangeError(`existingSchedule[${i}] must be "AB" or "BA".`);
      }
      if (order === "AB") {
        existingAb++;
      }
    }
    const total = existing.length + extendBy;
    const targetTotalAb =
      total % 2 === 0 ? total / 2 : Math.floor(total / 2) + (rng() < 0.5 ? 1 : 0);
    const neededAb = Math.max(0, Math.min(extendBy, targetTotalAb - existingAb));
    const neededBa = extendBy - neededAb;

    const suffix: PairOrder[] = [];
    for (let i = 0; i < neededAb; i++) suffix.push("AB");
    for (let i = 0; i < neededBa; i++) suffix.push("BA");
    shuffle(suffix);
    return [...existing, ...suffix];
  }

  const pairCount = options?.pairCount ?? DEFAULT_PAIR_COUNT;
  if (!Number.isInteger(pairCount) || pairCount < 1) {
    throw new RangeError(`pairCount must be a positive integer (got ${pairCount}).`);
  }
  const abCount =
    pairCount % 2 === 0 ? pairCount / 2 : Math.floor(pairCount / 2) + (rng() < 0.5 ? 1 : 0);
  const baCount = pairCount - abCount;

  const schedule: PairOrder[] = [];
  for (let i = 0; i < abCount; i++) schedule.push("AB");
  for (let i = 0; i < baCount; i++) schedule.push("BA");
  return shuffle(schedule);
}

/**
 * Exact two-sided paired sign-flip permutation p-value.
 * - For K <= 16: exact enumeration over all 2^K sign assignments (exploiting symmetry
 *   T(-s) = T(s) to evaluate 2^(K-1) leaves). At K=6 with all-positive diffs, yields exact
 *   2 / 64 = 0.03125.
 * - For K > 16: deterministic Monte Carlo permutation with Phipson-Smyth (count+1)/(B+1).
 */
export function exactSignFlipPValue(
  diffs: readonly number[],
  options?: {
    readonly monteCarloPermutations?: number;
    readonly seed?: number | string;
  },
): number {
  assertFiniteNumbers(diffs, "diffs");
  const k = diffs.length;

  let obsSum = 0;
  let sumAbs = 0;
  for (let i = 0; i < k; i++) {
    obsSum += diffs[i]!;
    sumAbs += Math.abs(diffs[i]!);
  }
  const obsAbs = Math.abs(obsSum);
  if (sumAbs === 0 || obsAbs <= 1e-12 * sumAbs) {
    return 1;
  }

  // Relative tie tolerance protects exact mathematical ties from 1-ULP IEEE-754 summation drift
  // while preserving scale invariance for arbitrarily tiny values.
  const threshold = obsAbs - 1e-12 * sumAbs;

  if (k <= EXACT_SIGN_FLIP_MAX_PAIRS) {
    let extremeHalfCount = 0;
    const dfs = (idx: number, runningSum: number): void => {
      if (idx === k) {
        if (Math.abs(runningSum) >= threshold) {
          extremeHalfCount++;
        }
        return;
      }
      const val = diffs[idx]!;
      dfs(idx + 1, runningSum + val);
      dfs(idx + 1, runningSum - val);
    };

    // Fix s_0 = +1; by symmetry T(-s) = T(s), extremeCount / 2^k === extremeHalfCount / 2^(k-1).
    dfs(1, diffs[0]!);
    const halfTotal = 2 ** (k - 1);
    return extremeHalfCount / halfTotal;
  }

  const iterations = options?.monteCarloPermutations ?? 10_000;
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError(
      `monteCarloPermutations must be a positive integer (got ${iterations}).`,
    );
  }
  const seed = options?.seed ?? hashNumbersSeed(diffs);
  const rng = createPrng(seed, k);
  let extremeCount = 0;
  for (let iter = 0; iter < iterations; iter++) {
    let sum = 0;
    for (let i = 0; i < k; i++) {
      sum += rng() < 0.5 ? diffs[i]! : -diffs[i]!;
    }
    if (Math.abs(sum) >= threshold) {
      extremeCount++;
    }
  }
  return (extremeCount + 1) / (iterations + 1);
}

function computeSafeLogRatio(
  a: number,
  b: number,
  direction: MetricDirection,
  zeroFloor: number,
): number {
  if (a === b) {
    return 0;
  }
  const safeA = a === 0 ? zeroFloor : a;
  const safeB = b === 0 ? zeroFloor : b;
  return direction === "lower" ? Math.log(safeA / safeB) : Math.log(safeB / safeA);
}

function findPositiveZeroFloor(pairs: readonly PairedSample[]): number {
  let minPositive = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pairs.length; i++) {
    const { a, b } = pairs[i]!;
    if (a > 0 && a < minPositive) minPositive = a;
    if (b > 0 && b < minPositive) minPositive = b;
  }
  if (!Number.isFinite(minPositive)) {
    return 1e-9;
  }
  const floor = minPositive * ZERO_LOG_FLOOR_FACTOR;
  return floor > 0 ? floor : Number.MIN_VALUE;
}

/**
 * Evaluates counterbalanced paired A/B measurements per RFC-001 §4.4:
 * - Direction-aligned log-ratios: d_i = ln(A_i/B_i) for "lower", ln(B_i/A_i) for "higher".
 * - Positive values always mean candidate B improved over incumbent A.
 * - Exact two-sided (1 - alpha) paired Student-t CI mapped to relative improvement scale
 *   (exp(x) - 1) so ci95Low, relativeDelta, ci95High, and noiseFloor share identical units.
 * - Exact two-sided paired sign-flip permutation p-value (exact 2^K for K <= 16).
 * - Acceptance requires ALL three:
 *   1. ci95Low > 0
 *   2. signFlipPValue < alpha (default 0.05)
 *   3. relativeDelta = exp(mean_d) - 1 >= max(0.01, 1.5 * withinSessionCv)
 */
export function evaluatePairedComparison(
  pairs: readonly PairedSample[],
  direction: MetricDirection,
  options?: PairedComparisonOptions,
): PairedComparisonResult {
  if (pairs.length === 0) {
    throw new RangeError("At least 1 paired sample is required.");
  }

  const alpha = options?.alpha ?? DEFAULT_ALPHA;
  if (!(alpha > 0 && alpha < 1)) {
    throw new RangeError(`Significance level alpha must lie strictly in (0, 1) (got ${alpha}).`);
  }

  const aValues = new Array<number>(pairs.length);
  const bValues = new Array<number>(pairs.length);
  let hasNegative = false;

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]!;
    if (!Number.isFinite(pair.a) || !Number.isFinite(pair.b)) {
      throw new RangeError(
        `pairs[${i}] must contain finite numbers (got a=${pair.a}, b=${pair.b}).`,
      );
    }
    aValues[i] = pair.a;
    bValues[i] = pair.b;
    if (pair.a < 0 || pair.b < 0) {
      hasNegative = true;
    }
  }

  const medianA = median(aValues);
  const medianB = median(bValues);
  const withinSessionCv = options?.withinSessionCvOverride ?? robustCv(aValues);
  const noiseFloor = computeNoiseFloor(withinSessionCv, {
    minNoiseFloor: options?.minNoiseFloor,
    noiseFloorCvMultiplier: options?.noiseFloorCvMultiplier,
  });

  if (hasNegative) {
    return {
      pairCount: pairs.length,
      logRatios: [],
      medianA,
      medianB,
      relativeDelta: 0,
      ci95Low: 0,
      ci95High: 0,
      signFlipPValue: 1,
      noiseFloor,
      withinSessionCv,
      accepted: false,
      reason:
        "Rejected: negative measurement(s) encountered; paired log-ratio evaluation requires non-negative values.",
    };
  }

  const zeroFloor = findPositiveZeroFloor(pairs);
  const logRatios = new Array<number>(pairs.length);
  for (let i = 0; i < pairs.length; i++) {
    logRatios[i] = computeSafeLogRatio(pairs[i]!.a, pairs[i]!.b, direction, zeroFloor);
  }

  const meanD = mean(logRatios);
  const relativeDelta = safeExpMinus1(meanD);
  const signFlipPValue = exactSignFlipPValue(logRatios, {
    monteCarloPermutations: options?.monteCarloPermutations,
    seed: options?.seed,
  });

  if (pairs.length < 2) {
    return {
      pairCount: pairs.length,
      logRatios,
      medianA,
      medianB,
      relativeDelta,
      ci95Low: Math.min(0, relativeDelta),
      ci95High: Math.max(0, relativeDelta),
      signFlipPValue,
      noiseFloor,
      withinSessionCv,
      accepted: false,
      reason:
        "Rejected: insufficient pairs (need at least 2 pairs for paired t-CI and 6 pairs for exact sign-flip p < 0.05).",
    };
  }

  const sd = sampleStdDev(logRatios, meanD);
  const se = sd / Math.sqrt(pairs.length);
  const tCrit = studentTCriticalValue(pairs.length - 1, alpha);
  const margin = tCrit * se;

  const ci95Low = safeExpMinus1(meanD - margin);
  const ci95High = safeExpMinus1(meanD + margin);

  const ciClearsZero = ci95Low > 0;
  const pPasses = signFlipPValue < alpha;
  const clearsNoiseFloor = relativeDelta + 1e-12 >= noiseFloor;
  const accepted = ciClearsZero && pPasses && clearsNoiseFloor;

  let reason: string;
  if (accepted) {
    reason = `Accepted: +${(relativeDelta * 100).toFixed(2)}% (95% CI [+${(ci95Low * 100).toFixed(2)}%, +${(ci95High * 100).toFixed(2)}%], p=${signFlipPValue.toFixed(5)}, noise floor ${(noiseFloor * 100).toFixed(2)}%).`;
  } else {
    const failures: string[] = [];
    if (!ciClearsZero) {
      failures.push(`95% CI lower bound (${(ci95Low * 100).toFixed(2)}%) does not clear 0`);
    }
    if (!pPasses) {
      failures.push(`sign-flip p=${signFlipPValue.toFixed(5)} >= ${alpha}`);
    }
    if (!clearsNoiseFloor) {
      failures.push(
        `point delta (${(relativeDelta * 100).toFixed(2)}%) below noise floor (${(noiseFloor * 100).toFixed(2)}%)`,
      );
    }
    reason = `Rejected: ${failures.join("; ")}.`;
  }

  return {
    pairCount: pairs.length,
    logRatios,
    medianA,
    medianB,
    relativeDelta,
    ci95Low,
    ci95High,
    signFlipPValue,
    noiseFloor,
    withinSessionCv,
    accepted,
    reason,
  };
}

/**
 * Returns true when a paired comparison is borderline per RFC-001 §4.4:
 * the 95% CI clears 0 but straddles the noise floor (ci95Low > 0 && ci95Low < noiseFloor <= ci95High),
 * and pairCount has not yet reached maxPairCount (default K=10).
 */
export function isBorderlineComparison(
  result: PairedComparisonResult,
  options?: BorderlineOptions,
): boolean {
  const maxPairCount = options?.maxPairCount ?? DEFAULT_EXTENDED_PAIR_COUNT;
  if (result.pairCount >= maxPairCount) {
    return false;
  }
  return (
    result.ci95Low > 0 &&
    result.ci95Low < result.noiseFloor &&
    result.ci95High + 1e-12 >= result.noiseFloor
  );
}

/**
 * Stage 1 fast 1-pair screen against rolling warm slot-a (RFC-001 §4.3).
 * Discards candidate B immediately if it regresses beyond the screening margin
 * relative to the fresh warm measurement A (never compared to frozen cold Phase 0).
 */
export function checkStage1Screen(
  pair: PairedSample,
  direction: MetricDirection,
  options?: Stage1ScreenOptions,
): Stage1ScreenResult {
  if (!Number.isFinite(pair.a) || !Number.isFinite(pair.b)) {
    throw new RangeError(
      `Stage 1 pair must contain finite numbers (got a=${pair.a}, b=${pair.b}).`,
    );
  }

  const margin =
    options?.maxRegressionMargin !== undefined
      ? options.maxRegressionMargin
      : Math.max(
          DEFAULT_STAGE1_MIN_REGRESSION_MARGIN,
          (options?.cvMultiplier ?? 2) * (options?.baselineCv ?? 0),
        );

  if (!Number.isFinite(margin) || margin < 0) {
    throw new RangeError(`Screening margin must be finite and >= 0 (got ${margin}).`);
  }

  if (pair.a < 0 || pair.b < 0) {
    return {
      pass: false,
      logRatio: 0,
      relativeDelta: 0,
      margin,
      reason: "Stage 1 rejected: negative measurement encountered.",
    };
  }

  const zeroFloor = findPositiveZeroFloor([pair]);
  const logRatio = computeSafeLogRatio(pair.a, pair.b, direction, zeroFloor);
  const relativeDelta = safeExpMinus1(logRatio);
  const pass = relativeDelta + 1e-12 >= -margin;

  return {
    pass,
    logRatio,
    relativeDelta,
    margin,
    reason: pass
      ? `Stage 1 passed: ${(relativeDelta * 100).toFixed(2)}% within -${(margin * 100).toFixed(2)}% screen margin.`
      : `Stage 1 failed: ${(relativeDelta * 100).toFixed(2)}% regressed beyond -${(margin * 100).toFixed(2)}% screen margin.`,
  };
}

/**
 * Stability watchdog evaluation per RFC-001 §4.4:
 * Evaluates short-term within-session variance of A (and optionally paired log-ratios d_i
 * and non-sherpa host CPU load). By design, never compares absolute latency against cold Phase 0,
 * preventing thermal-throttling deadlocks.
 */
export function assessSessionStability(
  input: AssessSessionStabilityInput,
): SessionStabilityAssessment {
  assertFiniteNumbers(input.samplesA, "samplesA", false);
  if (input.logRatios !== undefined) {
    assertFiniteNumbers(input.logRatios, "logRatios", false);
  }
  if (
    input.externalCpuLoad !== undefined &&
    (!Number.isFinite(input.externalCpuLoad) || input.externalCpuLoad < 0)
  ) {
    throw new RangeError(
      `externalCpuLoad must be a finite non-negative fraction (got ${input.externalCpuLoad}).`,
    );
  }

  const maxCv = input.thresholds?.maxWithinSessionCv ?? DEFAULT_STABILITY_MAX_CV;
  const maxLogRatioSpread =
    input.thresholds?.maxLogRatioSpread ?? DEFAULT_STABILITY_MAX_LOG_RATIO_SPREAD;
  const maxExternalCpuLoad =
    input.thresholds?.maxExternalCpuLoad ?? DEFAULT_STABILITY_MAX_EXTERNAL_CPU;

  if (!Number.isFinite(maxCv) || maxCv < 0) {
    throw new RangeError(`maxWithinSessionCv must be finite and >= 0 (got ${maxCv}).`);
  }
  if (!Number.isFinite(maxLogRatioSpread) || maxLogRatioSpread < 0) {
    throw new RangeError(
      `maxLogRatioSpread must be finite and >= 0 (got ${maxLogRatioSpread}).`,
    );
  }
  if (!Number.isFinite(maxExternalCpuLoad) || maxExternalCpuLoad < 0) {
    throw new RangeError(
      `maxExternalCpuLoad must be finite and >= 0 (got ${maxExternalCpuLoad}).`,
    );
  }

  const withinSessionCv = input.samplesA.length >= 2 ? robustCv(input.samplesA) : 0;
  const logRatioSpread =
    input.logRatios !== undefined
      ? input.logRatios.length >= 2
        ? robustScale(input.logRatios)
        : 0
      : undefined;

  const reasons: string[] = [];

  if (withinSessionCv > maxCv) {
    reasons.push(
      `Within-session CV of A (${(withinSessionCv * 100).toFixed(2)}%) exceeds stability threshold (${(maxCv * 100).toFixed(1)}%).`,
    );
  }
  if (logRatioSpread !== undefined && logRatioSpread > maxLogRatioSpread) {
    reasons.push(
      `Paired log-ratio spread (${(logRatioSpread * 100).toFixed(2)}%) exceeds stability threshold (${(maxLogRatioSpread * 100).toFixed(1)}%).`,
    );
  }
  if (input.externalCpuLoad !== undefined && input.externalCpuLoad > maxExternalCpuLoad) {
    reasons.push(
      `External host CPU load (${(input.externalCpuLoad * 100).toFixed(1)}%) exceeds threshold (${(maxExternalCpuLoad * 100).toFixed(1)}%).`,
    );
  }

  return {
    stable: reasons.length === 0,
    withinSessionCv,
    ...(logRatioSpread !== undefined ? { logRatioSpread } : {}),
    ...(input.externalCpuLoad !== undefined ? { externalCpuLoad: input.externalCpuLoad } : {}),
    reasons,
  };
}
