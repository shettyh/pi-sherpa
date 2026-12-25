import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  assessMeasurability,
  assessSessionStability,
  checkStage1Screen,
  DEFAULT_EXTENSION_PAIRS,
  DEFAULT_PAIR_COUNT,
  evaluatePairedComparison,
  generatePairedSchedule,
  isBorderlineComparison,
  median,
  type MeasurabilityAssessment,
  type MeasurabilityThresholds,
  type PairedComparisonOptions,
  type PairedSample,
  type PairOrder,
  type SessionStabilityThresholds,
  type Stage1ScreenOptions,
  type Stage1ScreenResult,
} from "./stats.ts";
import type {
  AttemptStatus,
  CalibrationResult,
  EvalContract,
  FailureType,
  MetricKind,
  MetricParserSpec,
  OracleMode,
  OracleSpec,
  PairedComparisonResult,
} from "./types.ts";
import {
  checkDiffIntegrity,
  type DiffIntegrityResult,
} from "./worktree.ts";

// ---------------------------------------------------------------------------
// 1. Writer-Priority Local Compute Lock (RWLock)
// ---------------------------------------------------------------------------

export type LockRelease = () => void;

export interface LocalComputeLockState {
  readonly activeShared: number;
  readonly activeExclusive: boolean;
  readonly waitingShared: number;
  readonly waitingExclusive: number;
}

interface LockWaiter {
  readonly resolve: (release: LockRelease) => void;
  readonly reject: (err: unknown) => void;
  readonly cleanup: () => void;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    signal?.reason !== undefined
      ? `Aborted: ${String(signal.reason)}`
      : "Operation aborted",
  );
  err.name = "AbortError";
  return err;
}

/**
 * Writer-priority Read-Write Lock for serializing local compute (§4.2).
 *
 * - Builds and tests acquire a shared lease (`acquireShared`).
 * - Hardware-sensitive benchmark trials acquire an exclusive lease (`acquireExclusive`).
 * - When an exclusive waiter is queued, new shared requests queue behind it while
 *   in-flight shared jobs drain cleanly (never SIGSTOP).
 * - Deterministic metrics may bypass the exclusive lock via `withMetricLock`.
 */
export class LocalComputeLock {
  private activeShared = 0;
  private activeExclusive = false;
  private readonly sharedQueue: LockWaiter[] = [];
  private readonly exclusiveQueue: LockWaiter[] = [];

  getState(): LocalComputeLockState {
    return {
      activeShared: this.activeShared,
      activeExclusive: this.activeExclusive,
      waitingShared: this.sharedQueue.length,
      waitingExclusive: this.exclusiveQueue.length,
    };
  }

  acquireShared(signal?: AbortSignal): Promise<LockRelease> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    // Writer-priority: only grant immediately if no exclusive holder AND no exclusive waiter.
    if (!this.activeExclusive && this.exclusiveQueue.length === 0) {
      this.activeShared += 1;
      return Promise.resolve(this.createSharedRelease());
    }

    return new Promise<LockRelease>((resolve, reject) => {
      const waiter: LockWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };

      const onAbort = (): void => {
        const idx = this.sharedQueue.indexOf(waiter);
        if (idx !== -1) {
          this.sharedQueue.splice(idx, 1);
          waiter.cleanup();
          reject(createAbortError(signal));
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.sharedQueue.push(waiter);
    });
  }

  acquireExclusive(signal?: AbortSignal): Promise<LockRelease> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    if (!this.activeExclusive && this.activeShared === 0) {
      this.activeExclusive = true;
      return Promise.resolve(this.createExclusiveRelease());
    }

    return new Promise<LockRelease>((resolve, reject) => {
      const waiter: LockWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };

      const onAbort = (): void => {
        const idx = this.exclusiveQueue.indexOf(waiter);
        if (idx !== -1) {
          this.exclusiveQueue.splice(idx, 1);
          waiter.cleanup();
          reject(createAbortError(signal));
          // If cancelling this exclusive waiter leaves no exclusive waiters/holder,
          // release queued shared readers that were waiting behind it.
          this.dispatchWaiters();
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.exclusiveQueue.push(waiter);
    });
  }

  async withShared<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquireShared(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async withExclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquireExclusive(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Acquires the exclusive compute lock for `hardware_sensitive` metrics,
   * or bypasses the exclusive lock for strictly `deterministic` metrics (§4.2).
   */
  async withMetricLock<T>(
    kind: MetricKind,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (kind === "deterministic") {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return await fn();
    }
    return await this.withExclusive(fn, signal);
  }

  private createSharedRelease(): LockRelease {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeShared = Math.max(0, this.activeShared - 1);
      this.dispatchWaiters();
    };
  }

  private createExclusiveRelease(): LockRelease {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeExclusive = false;
      this.dispatchWaiters();
    };
  }

  private dispatchWaiters(): void {
    if (this.activeExclusive) {
      return;
    }

    // Writer-priority: serve the next exclusive waiter once all in-flight shared jobs drain.
    if (this.exclusiveQueue.length > 0) {
      if (this.activeShared === 0) {
        const nextExclusive = this.exclusiveQueue.shift();
        if (nextExclusive) {
          nextExclusive.cleanup();
          this.activeExclusive = true;
          nextExclusive.resolve(this.createExclusiveRelease());
        }
      }
      return;
    }

    // No exclusive waiters remain: wake all waiting shared readers concurrently.
    while (this.sharedQueue.length > 0) {
      const nextShared = this.sharedQueue.shift();
      if (nextShared) {
        nextShared.cleanup();
        this.activeShared += 1;
        nextShared.resolve(this.createSharedRelease());
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Hardened Process-Group Runner & Normalized Peak RSS
// ---------------------------------------------------------------------------

export const DEFAULT_MIN_TRIAL_TIMEOUT_MS = 30_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export interface RunCommandOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit per-trial timeout in ms. Overrides adaptive calculation when provided. */
  readonly timeoutMs?: number;
  /** Baseline trial duration in ms used for adaptive timeout `max(30_000, 4 * baselineTrialMs)`. */
  readonly baselineTrialMs?: number;
  readonly signal?: AbortSignal;
  /** Grace window between SIGTERM and SIGKILL when terminating the process group. */
  readonly killGraceMs?: number;
  /** Wrap with `/usr/bin/time` when supported to capture child peak RSS in bytes. Default: true. */
  readonly measureRss?: boolean;
  /** Wrap with macOS `taskpolicy -t 0 -l 0` when enabled & available. Default: false. */
  readonly useHighQos?: boolean;
  /** Max captured bytes per output stream (stdout / stderr). Default: 10 MiB. */
  readonly maxOutputBytes?: number;
  /** POSIX shell binary. Default: `/bin/sh`. */
  readonly shell?: string;
}

export interface IsolatedCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wallClockMs: number;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly peakRssBytes?: number;
  readonly qosApplied: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

/**
 * Computes the adaptive per-trial timeout (§4.2):
 * `max(minTimeoutMs, ceil(4 * baselineTrialMs))`.
 */
export function computeAdaptiveTimeoutMs(
  baselineTrialMs?: number,
  minTimeoutMs = DEFAULT_MIN_TRIAL_TIMEOUT_MS,
): number {
  const safeMin =
    Number.isFinite(minTimeoutMs) && minTimeoutMs > 0
      ? minTimeoutMs
      : DEFAULT_MIN_TRIAL_TIMEOUT_MS;
  if (
    baselineTrialMs === undefined ||
    !Number.isFinite(baselineTrialMs) ||
    baselineTrialMs <= 0
  ) {
    return safeMin;
  }
  return Math.max(safeMin, Math.ceil(4 * baselineTrialMs));
}

/**
 * Parses `/usr/bin/time` verbose output and normalizes `ru_maxrss` into bytes (§4.2).
 *
 * - GNU `/usr/bin/time -v`: `Maximum resident set size (kbytes): <N>` -> `N * 1024`
 * - BSD `/usr/bin/time -l` on macOS (`darwin`): `<N>  maximum resident set size` -> `N` (already bytes)
 * - BSD `/usr/bin/time -l` on non-darwin POSIX: `<N>  maximum resident set size` -> `N * 1024` (KiB)
 */
export function parsePeakRssBytes(
  timeOutput: string,
  platform: NodeJS.Platform = process.platform,
): number | undefined {
  // GNU time -v explicitly labels kbytes regardless of platform.
  const gnuMatch = /Maximum resident set size\s*\(kbytes\)\s*:\s*(\d+)/i.exec(
    timeOutput,
  );
  if (gnuMatch?.[1]) {
    const kib = Number(gnuMatch[1]);
    if (Number.isFinite(kib) && kib >= 0) {
      return kib * 1024;
    }
  }

  // BSD time -l (macOS / BSDs) reports `<value>  maximum resident set size`.
  const bsdMatch = /^\s*(\d+)\s+maximum resident set size\b/im.exec(timeOutput);
  if (bsdMatch?.[1]) {
    const raw = Number(bsdMatch[1]);
    if (Number.isFinite(raw) && raw >= 0) {
      return platform === "darwin" ? raw : raw * 1024;
    }
  }

  return undefined;
}

type TimeWrapperMode = "darwin_l_o" | "linux_v_o" | "none";

let cachedTimeWrapperMode: TimeWrapperMode | undefined;
let cachedTaskPolicyAvailable: boolean | undefined;
let tempFileCounter = 0;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function makeTempTimeFilePath(): string {
  tempFileCounter += 1;
  const suffix = randomBytes(4).toString("hex");
  return path.join(
    os.tmpdir(),
    `pi-sherpa-time-${process.pid}-${tempFileCounter}-${suffix}.txt`,
  );
}

function detectTimeWrapperMode(): TimeWrapperMode {
  if (cachedTimeWrapperMode !== undefined) {
    return cachedTimeWrapperMode;
  }

  if (process.platform !== "darwin" && process.platform !== "linux") {
    cachedTimeWrapperMode = "none";
    return cachedTimeWrapperMode;
  }

  const timeBin = "/usr/bin/time";
  if (!isExecutable(timeBin)) {
    cachedTimeWrapperMode = "none";
    return cachedTimeWrapperMode;
  }

  const probeFile = makeTempTimeFilePath();
  const flag = process.platform === "darwin" ? "-l" : "-v";
  try {
    const probe = spawnSync(timeBin, [flag, "-o", probeFile, "/bin/sh", "-c", "true"], {
      stdio: "ignore",
      timeout: 3_000,
    });
    if (probe.status === 0) {
      const output = readFileSync(probeFile, "utf8");
      if (parsePeakRssBytes(output, process.platform) !== undefined) {
        cachedTimeWrapperMode =
          process.platform === "darwin" ? "darwin_l_o" : "linux_v_o";
        return cachedTimeWrapperMode;
      }
    }
  } catch {
    // Graceful fallback if /usr/bin/time does not support -l/-v/-o (e.g. BusyBox).
  } finally {
    try {
      rmSync(probeFile, { force: true });
    } catch {
      // Ignore cleanup error.
    }
  }

  cachedTimeWrapperMode = "none";
  return cachedTimeWrapperMode;
}

function detectTaskPolicyAvailable(): boolean {
  if (cachedTaskPolicyAvailable !== undefined) {
    return cachedTaskPolicyAvailable;
  }
  if (process.platform !== "darwin") {
    cachedTaskPolicyAvailable = false;
    return false;
  }
  const bin = "/usr/sbin/taskpolicy";
  if (!isExecutable(bin)) {
    cachedTaskPolicyAvailable = false;
    return false;
  }
  try {
    const probe = spawnSync(bin, ["-t", "0", "-l", "0", "/bin/sh", "-c", "true"], {
      stdio: "ignore",
      timeout: 3_000,
    });
    cachedTaskPolicyAvailable = probe.status === 0;
  } catch {
    cachedTaskPolicyAvailable = false;
  }
  return cachedTaskPolicyAvailable;
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH") {
        return;
      }
      // Fall through to direct pid kill on EPERM/EINVAL.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

class BoundedBufferCollector {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncated = false;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  append(chunk: Buffer): void {
    if (this.totalBytes >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.maxBytes - this.totalBytes;
    if (chunk.length <= remaining) {
      this.chunks.push(chunk);
      this.totalBytes += chunk.length;
    } else {
      this.chunks.push(chunk.subarray(0, remaining));
      this.totalBytes += remaining;
      this.truncated = true;
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }

  isTruncated(): boolean {
    return this.truncated;
  }
}

/**
 * Runs a shell command inside an isolated POSIX process group with:
 * - Adaptive per-trial timeout (`max(30_000, 4 * baselineTrialMs)` unless overridden)
 * - Process-group SIGTERM -> grace -> SIGKILL cleanup on timeout or AbortSignal
 * - Wall-clock timing (`performance.now()`)
 * - Normalized child peak RSS in bytes via `/usr/bin/time` when available (graceful fallback)
 * - Optional macOS high-QoS wrapper via `taskpolicy -t 0 -l 0` when enabled & available
 */
export async function runCommandIsolated(
  command: string,
  options: RunCommandOptions,
): Promise<IsolatedCommandResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      wallClockMs: 0,
      timedOut: false,
      aborted: true,
      peakRssBytes: undefined,
      qosApplied: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }

  const isPosix = process.platform !== "win32";
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : computeAdaptiveTimeoutMs(options.baselineTrialMs);
  const killGraceMs =
    options.killGraceMs !== undefined &&
    Number.isFinite(options.killGraceMs) &&
    options.killGraceMs >= 0
      ? options.killGraceMs
      : DEFAULT_KILL_GRACE_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const measureRss = options.measureRss ?? true;
  const shell = options.shell ?? (isPosix ? "/bin/sh" : process.env.COMSPEC ?? "cmd.exe");

  let argv: string[] = isPosix ? [shell, "-c", command] : [shell, "/d", "/s", "/c", command];

  let qosApplied = false;
  if (options.useHighQos && detectTaskPolicyAvailable()) {
    argv = ["/usr/sbin/taskpolicy", "-t", "0", "-l", "0", ...argv];
    qosApplied = true;
  }

  let timeFilePath: string | undefined;
  if (measureRss) {
    const mode = detectTimeWrapperMode();
    if (mode === "darwin_l_o") {
      timeFilePath = makeTempTimeFilePath();
      argv = ["/usr/bin/time", "-l", "-o", timeFilePath, ...argv];
    } else if (mode === "linux_v_o") {
      timeFilePath = makeTempTimeFilePath();
      argv = ["/usr/bin/time", "-v", "-o", timeFilePath, ...argv];
    }
  }

  const [spawnFile, ...spawnArgs] = argv;
  if (!spawnFile) {
    throw new Error("Failed to construct spawn argv");
  }

  const stdoutCollector = new BoundedBufferCollector(maxOutputBytes);
  const stderrCollector = new BoundedBufferCollector(maxOutputBytes);

  const startedAt = performance.now();

  return await new Promise<IsolatedCommandResult>((resolve, reject) => {
    const child = spawn(spawnFile, spawnArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminationStarted = false;
    let sigkillSent = false;
    let childClosed = false;
    let closedExitCode: number | null = null;
    let closedSignal: NodeJS.Signals | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let forceCloseTimer: NodeJS.Timeout | undefined;
    let groupPollTimer: NodeJS.Timeout | undefined;

    const clearAllTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (forceCloseTimer) {
        clearTimeout(forceCloseTimer);
        forceCloseTimer = undefined;
      }
      if (groupPollTimer) {
        clearTimeout(groupPollTimer);
        groupPollTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const readAndCleanTimeFile = (): number | undefined => {
      if (!timeFilePath) {
        return undefined;
      }
      try {
        const content = readFileSync(timeFilePath, "utf8");
        return parsePeakRssBytes(content, process.platform);
      } catch {
        return undefined;
      } finally {
        try {
          rmSync(timeFilePath, { force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      const wallClockMs = Math.max(0, performance.now() - startedAt);
      const peakRssBytes = readAndCleanTimeFile();
      resolve({
        exitCode,
        signal,
        stdout: stdoutCollector.toString(),
        stderr: stderrCollector.toString(),
        wallClockMs,
        timedOut,
        aborted,
        peakRssBytes,
        qosApplied,
        stdoutTruncated: stdoutCollector.isTruncated(),
        stderrTruncated: stderrCollector.isTruncated(),
      });
    };

    const waitForProcessGroupDrain = (pid: number): void => {
      if (settled || groupPollTimer) {
        return;
      }
      let sigkillSeenAt: number | undefined;
      let resigkilled = false;

      const poll = (): void => {
        groupPollTimer = undefined;
        if (settled) {
          return;
        }
        if (!isProcessGroupAlive(pid)) {
          finish(closedExitCode, closedSignal);
          return;
        }
        if (sigkillSent) {
          const now = performance.now();
          if (sigkillSeenAt === undefined) {
            sigkillSeenAt = now;
          }
          const sinceKill = now - sigkillSeenAt;
          if (!resigkilled && sinceKill >= 100) {
            resigkilled = true;
            killProcessGroup(pid, "SIGKILL");
          }
          if (sinceKill >= 1_000) {
            finish(closedExitCode, closedSignal ?? "SIGKILL");
            return;
          }
        }
        groupPollTimer = setTimeout(poll, 20);
        groupPollTimer.unref?.();
      };

      poll();
    };

    const initiateTermination = (): void => {
      if (terminationStarted || settled) {
        return;
      }
      terminationStarted = true;
      const pid = child.pid;
      if (pid === undefined) {
        child.kill("SIGTERM");
        return;
      }

      killProcessGroup(pid, "SIGTERM");

      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (settled) {
          return;
        }
        sigkillSent = true;
        killProcessGroup(pid, "SIGKILL");

        if (childClosed) {
          waitForProcessGroupDrain(pid);
          return;
        }

        // Safety net if a broken descendant somehow held a pipe fd across SIGKILL.
        forceCloseTimer = setTimeout(() => {
          forceCloseTimer = undefined;
          if (settled) {
            return;
          }
          if (isPosix && isProcessGroupAlive(pid)) {
            killProcessGroup(pid, "SIGKILL");
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode, "SIGKILL");
        }, 500);
        forceCloseTimer.unref?.();
      }, killGraceMs);
      graceTimer.unref?.();
    };

    const onAbort = (): void => {
      aborted = true;
      initiateTermination();
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      initiateTermination();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutCollector.append(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrCollector.append(chunk);
    });

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      readAndCleanTimeFile();
      reject(err);
    });

    child.on("close", (code, sig) => {
      childClosed = true;
      closedExitCode = code;
      closedSignal = sig;

      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (forceCloseTimer) {
        clearTimeout(forceCloseTimer);
        forceCloseTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);

      // If terminating on POSIX and descendants in `-pid` are still alive (e.g. a
      // SIGTERM-ignoring grandchild with redirected stdio `>/dev/null 2>&1`), keep
      // `graceTimer` active so SIGKILL still fires and wait until the process group drains.
      const pid = child.pid;
      if (terminationStarted && isPosix && pid !== undefined && isProcessGroupAlive(pid)) {
        waitForProcessGroupDrain(pid);
        return;
      }

      finish(code, sig);
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Structured Output Parsers
// ---------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseStrictFiniteNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Extracts a numeric metric from stdout/stderr/wallClockMs according to `MetricParserSpec`.
 * Throws an Error if the metric is missing or non-finite.
 */
export function extractMetric(
  stdout: string,
  stderr: string,
  wallClockMs: number,
  spec: MetricParserSpec,
): number {
  if (spec.extract === "wall_clock_ms") {
    if (!Number.isFinite(wallClockMs) || wallClockMs < 0) {
      throw new Error(`Invalid wallClockMs for metric '${spec.name}': ${String(wallClockMs)}`);
    }
    return wallClockMs;
  }

  if (spec.extract === "metric_line") {
    const lineRegex = new RegExp(
      `^\\s*METRIC\\s+${escapeRegExp(spec.name)}\\s*=\\s*([^\\s,;]+)`,
    );

    const findLastIn = (text: string): { found: boolean; raw?: string } => {
      let lastRaw: string | undefined;
      for (const line of text.split(/\r?\n/)) {
        const match = lineRegex.exec(line);
        if (match?.[1] !== undefined) {
          lastRaw = match[1];
        }
      }
      return lastRaw !== undefined ? { found: true, raw: lastRaw } : { found: false };
    };

    const hit = findLastIn(stdout);
    const resolved = hit.found ? hit : findLastIn(stderr);
    if (!resolved.found || resolved.raw === undefined) {
      throw new Error(`Metric line 'METRIC ${spec.name}=<val>' not found in output`);
    }

    const numeric = parseStrictFiniteNumber(resolved.raw);
    if (numeric === undefined) {
      throw new Error(
        `Invalid non-finite metric value '${resolved.raw}' for 'METRIC ${spec.name}'`,
      );
    }
    return numeric;
  }

  // Custom `{ regex }` mode (capture group 1).
  let regex: RegExp;
  try {
    regex = new RegExp(spec.extract.regex, "m");
  } catch (err) {
    throw new Error(
      `Invalid metric regex '${spec.extract.regex}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const match = regex.exec(stdout) ?? regex.exec(stderr);
  if (!match) {
    throw new Error(
      `Metric regex /${spec.extract.regex}/ did not match output for '${spec.name}'`,
    );
  }
  if (match[1] === undefined) {
    throw new Error(
      `Metric regex /${spec.extract.regex}/ matched but capture group 1 was undefined`,
    );
  }

  const numeric = parseStrictFiniteNumber(match[1]);
  if (numeric === undefined) {
    throw new Error(
      `Invalid non-finite metric capture '${match[1]}' for '${spec.name}'`,
    );
  }
  return numeric;
}

/**
 * Parses `DIAG <phase>=<ms>` lines from stdout into a phase-to-milliseconds map.
 */
export function extractPhaseDiagnostics(stdout: string): Record<string, number> {
  const result: Record<string, number> = {};
  const diagRegex =
    /^\s*DIAG\s+([A-Za-z0-9_.:/-]+)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*ms)?(?:\s|$)/;

  for (const line of stdout.split(/\r?\n/)) {
    const match = diagRegex.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const value = Number(match[2]);
      if (Number.isFinite(value)) {
        result[match[1]] = value;
      }
    }
  }
  return result;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort(compareCodeUnits);
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const prop = obj[key];
      if (prop !== undefined) {
        out[key] = sortJsonValue(prop);
      }
    }
    return out;
  }
  return value;
}

/**
 * Deterministic canonical JSON serializer with recursively lexicographically sorted object keys.
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

/**
 * Normalizes line endings, trims trailing newlines, and sorts lines lexicographically.
 */
export function canonicalizeLines(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized) {
    return "";
  }
  return normalized.split("\n").sort(compareCodeUnits).join("\n");
}

export interface OraclePayload {
  readonly kind: "hash" | "value" | "raw";
  readonly explicitHash?: string;
  readonly value?: unknown;
  readonly canonicalText: string;
  readonly digest: string;
  readonly parseError?: string;
}

const ORACLE_HASH_PREFIX_RE = /^\s*ORACLE_HASH(?:\s*=\s*|\s+|$)(.*)$/;
const HEX_DIGEST_RE = /^[0-9a-fA-F]{8,128}$/;
const ORACLE_VALUE_LINE_RE = /^\s*ORACLE_VALUE(?:\s*=\s*|\s+|$)(.*)$/;
const CONTROL_LINE_RE = /^\s*(?:METRIC\s+|DIAG\s+|ORACLE_HASH(?:\s|=|$)|ORACLE_VALUE(?:\s|=|$))/;

/**
 * Extracts structured oracle payloads from command stdout:
 * - `ORACLE_HASH <hex>` (explicit SHA-256 digest)
 * - `ORACLE_VALUE <json>` (canonicalized JSON value + SHA-256 digest)
 * - Otherwise strips `METRIC`/`DIAG` lines and canonicalizes remaining JSON or sorted lines.
 */
export function extractOraclePayload(stdout: string): OraclePayload {
  let explicitHash: string | undefined;
  let hashParseError: string | undefined;
  let rawOracleValue: string | undefined;
  const nonControlLines: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const hashMatch = ORACLE_HASH_PREFIX_RE.exec(line);
    if (hashMatch?.[1] !== undefined) {
      const candidateHash = hashMatch[1].trim();
      if (HEX_DIGEST_RE.test(candidateHash)) {
        explicitHash = candidateHash.toLowerCase();
        hashParseError = undefined;
      } else {
        explicitHash = undefined;
        hashParseError = `Invalid ORACLE_HASH value '${candidateHash}': expected 8-128 hex characters`;
      }
      continue;
    }

    const valueMatch = ORACLE_VALUE_LINE_RE.exec(line);
    if (valueMatch?.[1] !== undefined) {
      rawOracleValue = valueMatch[1].trim();
      continue;
    }

    if (CONTROL_LINE_RE.test(line)) {
      continue;
    }

    nonControlLines.push(line);
  }

  let parsedValue: unknown;
  let parseError: string | undefined = hashParseError;
  let valueCanonicalText: string | undefined;

  if (rawOracleValue !== undefined) {
    try {
      parsedValue = JSON.parse(rawOracleValue);
      valueCanonicalText = canonicalizeJson(parsedValue);
    } catch (err) {
      parseError = `Failed to parse ORACLE_VALUE JSON '${rawOracleValue}': ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (explicitHash !== undefined) {
    return {
      kind: "hash",
      explicitHash,
      value: parsedValue,
      canonicalText: valueCanonicalText ?? explicitHash,
      digest: explicitHash,
      parseError,
    };
  }

  if (rawOracleValue !== undefined) {
    const canonicalText = valueCanonicalText ?? rawOracleValue;
    return {
      kind: "value",
      value: parsedValue,
      canonicalText,
      digest: sha256Hex(canonicalText),
      parseError,
    };
  }

  // Fallback: canonicalize non-control stdout as JSON if valid, else sorted lines.
  const rawBody = nonControlLines.join("\n").trim();
  if (rawBody.length > 0) {
    try {
      const asJson: unknown = JSON.parse(rawBody);
      const canonicalText = canonicalizeJson(asJson);
      return {
        kind: "raw",
        value: asJson,
        canonicalText,
        digest: sha256Hex(canonicalText),
        ...(parseError !== undefined ? { parseError } : {}),
      };
    } catch {
      // Not JSON; canonicalize as sorted lines.
    }
  }

  const canonicalText = canonicalizeLines(nonControlLines.join("\n"));
  return {
    kind: "raw",
    canonicalText,
    digest: sha256Hex(canonicalText),
    ...(parseError !== undefined ? { parseError } : {}),
  };
}

// ---------------------------------------------------------------------------
// 4. Typed Oracle Verifiers (`exact-hash`, `numeric-tol`, `tests-only`)
// ---------------------------------------------------------------------------

export interface OracleVerificationInput {
  readonly spec: OracleSpec;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
  readonly goldenDigest?: string;
  readonly goldenValue?: unknown;
}

export interface OracleVerificationResult {
  readonly ok: boolean;
  readonly mode: OracleMode;
  readonly digest?: string;
  readonly value?: unknown;
  readonly maxAbsError?: number;
  readonly maxRelError?: number;
  readonly reason: string;
}

interface NumericCompareState {
  maxAbsError: number;
  maxRelError: number;
  mismatchReason?: string;
}

function compareNumericValues(
  expected: unknown,
  actual: unknown,
  relTol: number,
  absTol: number,
  pathLabel: string,
  state: NumericCompareState,
): boolean {
  if (typeof expected === "number") {
    if (!Number.isFinite(expected)) {
      state.mismatchReason = `Golden value at ${pathLabel} is non-finite (${String(expected)})`;
      return false;
    }
    if (typeof actual !== "number" || !Number.isFinite(actual)) {
      state.mismatchReason = `Candidate value at ${pathLabel} is not a finite number (${String(actual)})`;
      return false;
    }

    const absErr = Math.abs(actual - expected);
    const relErr =
      expected === 0 ? (absErr === 0 ? 0 : Number.POSITIVE_INFINITY) : absErr / Math.abs(expected);
    if (absErr > state.maxAbsError) {
      state.maxAbsError = absErr;
    }
    if (relErr > state.maxRelError) {
      state.maxRelError = relErr;
    }

    const allowed = absTol + relTol * Math.abs(expected);
    if (absErr > allowed) {
      state.mismatchReason = `Numeric mismatch at ${pathLabel}: expected ${expected}, got ${actual} (absErr=${absErr}, allowed=${allowed})`;
      return false;
    }
    return true;
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      state.mismatchReason = `Type mismatch at ${pathLabel}: expected numeric array, got ${typeof actual}`;
      return false;
    }
    if (expected.length !== actual.length) {
      state.mismatchReason = `Array length mismatch at ${pathLabel}: expected ${expected.length}, got ${actual.length}`;
      return false;
    }
    for (let i = 0; i < expected.length; i += 1) {
      if (
        !compareNumericValues(
          expected[i],
          actual[i],
          relTol,
          absTol,
          `${pathLabel}[${i}]`,
          state,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  state.mismatchReason = `Unsupported golden value type at ${pathLabel}: expected finite number or numeric array`;
  return false;
}

/**
 * Verifies command output against one of the 3 RFC-001 typed oracle modes (§4.5):
 * - `tests-only`: passes when exit code is 0
 * - `exact-hash`: canonical JSON / sorted-line SHA-256 comparison against goldenDigest
 * - `numeric-tol`: scalar or numeric array comparison within rel/abs tolerances, rejecting NaN/Infinity
 */
export function verifyOracle(input: OracleVerificationInput): OracleVerificationResult {
  const { spec, exitCode, stdout } = input;

  if (exitCode !== 0) {
    return {
      ok: false,
      mode: spec.mode,
      reason: `Command exited with non-zero status (${String(exitCode)})`,
    };
  }

  if (spec.mode === "tests-only") {
    return {
      ok: true,
      mode: "tests-only",
      reason: "Exit code 0 (tests-only oracle)",
    };
  }

  const payload = extractOraclePayload(stdout);

  if (spec.mode === "exact-hash") {
    if (payload.parseError && payload.explicitHash === undefined) {
      return {
        ok: false,
        mode: "exact-hash",
        reason: payload.parseError,
      };
    }
    const golden = input.goldenDigest?.trim().toLowerCase();
    if (!golden) {
      return {
        ok: false,
        mode: "exact-hash",
        digest: payload.digest,
        reason: "Missing goldenDigest for exact-hash oracle verification",
      };
    }
    const ok = payload.digest.toLowerCase() === golden;
    return {
      ok,
      mode: "exact-hash",
      digest: payload.digest,
      value: payload.value,
      reason: ok
        ? `Exact hash matched (${payload.digest.slice(0, 12)})`
        : `Exact hash mismatch: expected ${golden.slice(0, 12)}, got ${payload.digest.slice(0, 12)}`,
    };
  }

  // `numeric-tol`
  if (payload.parseError) {
    return {
      ok: false,
      mode: "numeric-tol",
      reason: payload.parseError,
    };
  }
  if (input.goldenValue === undefined) {
    return {
      ok: false,
      mode: "numeric-tol",
      value: payload.value,
      reason: "Missing goldenValue for numeric-tol oracle verification",
    };
  }
  if (payload.value === undefined) {
    return {
      ok: false,
      mode: "numeric-tol",
      reason: "No numeric ORACLE_VALUE or JSON numeric output found in stdout",
    };
  }

  const hasExplicitTol =
    spec.relativeTolerance !== undefined || spec.absoluteTolerance !== undefined;
  const relTol = hasExplicitTol ? (spec.relativeTolerance ?? 0) : 1e-6;
  const absTol = hasExplicitTol ? (spec.absoluteTolerance ?? 0) : 1e-9;

  if (!Number.isFinite(relTol) || relTol < 0 || !Number.isFinite(absTol) || absTol < 0) {
    return {
      ok: false,
      mode: "numeric-tol",
      value: payload.value,
      reason: `Invalid numeric tolerances (rel=${String(relTol)}, abs=${String(absTol)})`,
    };
  }

  const state: NumericCompareState = {
    maxAbsError: 0,
    maxRelError: 0,
  };
  const ok = compareNumericValues(
    input.goldenValue,
    payload.value,
    relTol,
    absTol,
    "root",
    state,
  );

  return {
    ok,
    mode: "numeric-tol",
    digest: payload.digest,
    value: payload.value,
    maxAbsError: state.maxAbsError,
    maxRelError: state.maxRelError,
    reason: ok
      ? `Numeric oracle matched within tolerance (maxAbsErr=${state.maxAbsError}, maxRelErr=${state.maxRelError})`
      : state.mismatchReason ?? "Numeric oracle mismatch",
  };
}

// ---------------------------------------------------------------------------
// 5. Stability-Based Quiet-CPU Watchdog
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_EXTERNAL_CPU_LOAD = 0.25;
export const DEFAULT_QUIET_CPU_BACKOFF_MS: readonly number[] = [
  10_000, 20_000, 40_000,
];
export const QUIET_CPU_HARD_RETRY_CAP = 3;

export interface QuietCpuStatusEvent {
  readonly state: "waiting for quiet CPU";
  readonly retry: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  readonly cpuLoad?: number;
  readonly reason: string;
}

export interface QuietCpuOptions {
  /** Maximum acceptable host CPU busy fraction in [0, 1]. Default: 0.25 (25%). */
  readonly maxLoad?: number;
  /** Exponential backoff schedule in ms. Default: [10_000, 20_000, 40_000]. */
  readonly backoffMs?: readonly number[];
  /** Maximum retries (hard-capped at 3 per RFC §4.4). */
  readonly maxRetries?: number;
  /** Window duration in ms for default `os.cpus()` delta sampler. Default: 200. */
  readonly sampleWindowMs?: number;
  /** Injectable host CPU busy-ratio sampler returning a value in [0, 1]. */
  readonly sampleCpu?: (signal?: AbortSignal) => Promise<number>;
  /** Injectable abortable sleep for fast deterministic tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional status callback invoked when backing off (`waiting for quiet CPU`). */
  readonly onStatus?: (event: QuietCpuStatusEvent) => void;
  readonly signal?: AbortSignal;
}

export interface QuietCpuResult {
  readonly quiet: boolean;
  readonly retriesUsed: number;
  readonly lastCpuLoad: number;
  readonly totalWaitedMs: number;
  readonly reason: string;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Computes host CPU busy fraction in `[0, 1]` from two `os.cpus()` snapshots.
 */
export function computeCpuUtilizationFromSnapshots(
  before: readonly os.CpuInfo[],
  after: readonly os.CpuInfo[],
): number {
  const count = Math.min(before.length, after.length);
  if (count === 0) {
    return 0;
  }

  let totalIdleDelta = 0;
  let totalTickDelta = 0;

  for (let i = 0; i < count; i += 1) {
    const b = before[i]?.times;
    const a = after[i]?.times;
    if (!b || !a) {
      continue;
    }
    const userDelta = Math.max(0, a.user - b.user);
    const niceDelta = Math.max(0, a.nice - b.nice);
    const sysDelta = Math.max(0, a.sys - b.sys);
    const idleDelta = Math.max(0, a.idle - b.idle);
    const irqDelta = Math.max(0, a.irq - b.irq);

    totalIdleDelta += idleDelta;
    totalTickDelta += userDelta + niceDelta + sysDelta + idleDelta + irqDelta;
  }

  if (totalTickDelta <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1, 1 - totalIdleDelta / totalTickDelta));
}

/**
 * Samples short-term host CPU utilization via `os.cpus()` deltas over `sampleWindowMs`.
 */
export async function sampleHostCpuUtilization(
  sampleWindowMs = 200,
  signal?: AbortSignal,
): Promise<number> {
  const before = os.cpus();
  await abortableSleep(sampleWindowMs, signal);
  const after = os.cpus();
  return computeCpuUtilizationFromSnapshots(before, after);
}

export function resolveBackoffDelayMs(
  retryIndex: number,
  schedule: readonly number[] = DEFAULT_QUIET_CPU_BACKOFF_MS,
): number {
  if (schedule.length === 0) {
    return 10_000 * 2 ** Math.max(0, retryIndex - 1);
  }
  const idx = Math.min(Math.max(0, retryIndex - 1), schedule.length - 1);
  return schedule[idx] ?? 10_000;
}

/**
 * Stability-based Quiet-CPU pre-flight watchdog (§4.4).
 *
 * Samples host CPU load and backs off exponentially (`10s -> 20s -> 40s`, hard cap 3 retries)
 * if external load exceeds `maxLoad` (default 25%). Never compares against cold Phase 0 latency.
 */
export async function waitForQuietCpu(
  options: QuietCpuOptions = {},
): Promise<QuietCpuResult> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }
  const maxLoad = options.maxLoad ?? DEFAULT_MAX_EXTERNAL_CPU_LOAD;
  if (!Number.isFinite(maxLoad) || maxLoad < 0 || maxLoad > 1) {
    throw new RangeError(
      `Quiet-CPU maxLoad must be a finite fraction in [0, 1] (got ${String(maxLoad)})`,
    );
  }
  const backoffSchedule = options.backoffMs ?? DEFAULT_QUIET_CPU_BACKOFF_MS;
  const maxRetries = Math.min(
    QUIET_CPU_HARD_RETRY_CAP,
    Math.max(0, Math.floor(options.maxRetries ?? QUIET_CPU_HARD_RETRY_CAP)),
  );
  const sampleWindowMs = options.sampleWindowMs ?? 200;
  const sampleCpu =
    options.sampleCpu ??
    ((sig?: AbortSignal) => sampleHostCpuUtilization(sampleWindowMs, sig));
  const sleep = options.sleep ?? abortableSleep;

  const readCpuLoad = async (): Promise<number> => {
    const val = await sampleCpu(options.signal);
    if (!Number.isFinite(val) || val < 0) {
      throw new RangeError(`CPU utilization sampler returned invalid value (${String(val)})`);
    }
    return val;
  };

  let cpuLoad = await readCpuLoad();
  if (cpuLoad <= maxLoad) {
    return {
      quiet: true,
      retriesUsed: 0,
      lastCpuLoad: cpuLoad,
      totalWaitedMs: 0,
      reason: `Host CPU quiet (${(cpuLoad * 100).toFixed(1)}% <= ${(maxLoad * 100).toFixed(0)}%)`,
    };
  }

  let totalWaitedMs = 0;
  for (let retry = 1; retry <= maxRetries; retry += 1) {
    const delayMs = resolveBackoffDelayMs(retry, backoffSchedule);
    const reason = `Host CPU load ${(cpuLoad * 100).toFixed(1)}% exceeds ${(maxLoad * 100).toFixed(0)}% threshold`;
    options.onStatus?.({
      state: "waiting for quiet CPU",
      retry,
      maxRetries,
      delayMs,
      cpuLoad,
      reason,
    });
    await sleep(delayMs, options.signal);
    totalWaitedMs += delayMs;
    cpuLoad = await readCpuLoad();
    if (cpuLoad <= maxLoad) {
      return {
        quiet: true,
        retriesUsed: retry,
        lastCpuLoad: cpuLoad,
        totalWaitedMs,
        reason: `Host CPU quiet after ${retry} backoff(s) (${(cpuLoad * 100).toFixed(1)}%)`,
      };
    }
  }

  return {
    quiet: false,
    retriesUsed: maxRetries,
    lastCpuLoad: cpuLoad,
    totalWaitedMs,
    reason: `Host CPU remained busy (${(cpuLoad * 100).toFixed(1)}%) after ${maxRetries} retries`,
  };
}

// ---------------------------------------------------------------------------
// Held-out Command & Config Helpers (§4.5)
// ---------------------------------------------------------------------------

export type TrialStage = "calibration" | "screen" | "ab_confirm" | "heldout";
export type PairExecOrder = "AB" | "BA";

/**
 * Structured trial record matching the SQLite `trials` table in §7.
 */
export interface EvalTrialRecord {
  readonly stage: TrialStage;
  readonly pairIndex: number | null;
  readonly execOrder: PairExecOrder | null;
  readonly metricA: number | null;
  readonly metricB: number | null;
  readonly rssBBytes: number | null;
  readonly oracleOk: boolean;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface HeldoutConfig {
  readonly seed?: string | number;
  readonly scale?: string | number;
  readonly extraArgs?: readonly string[];
  readonly command?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly goldenDigest?: string;
  readonly goldenValue?: unknown;
  readonly pairCount?: number;
}

function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function replaceOrAppendCliFlag(
  command: string,
  flagName: string,
  rawValue: string | number,
): string {
  const value = shellQuoteArg(String(rawValue));
  const eqRegex = new RegExp(
    `(^|\\s)(--${escapeRegExp(flagName)}=)(?:"[^"]*"|'[^']*'|\\S+)`,
  );
  if (eqRegex.test(command)) {
    return command.replace(
      eqRegex,
      (_match, lead: string, flag: string) => `${lead}${flag}${value}`,
    );
  }
  const spaceRegex = new RegExp(
    `(^|\\s)(--${escapeRegExp(flagName)}\\s+)(?:"[^"]*"|'[^']*'|\\S+)`,
  );
  if (spaceRegex.test(command)) {
    return command.replace(
      spaceRegex,
      (_match, lead: string, flag: string) => `${lead}${flag}${value}`,
    );
  }
  return `${command} --${flagName}=${value}`;
}

/**
 * Builds the held-out evaluation command by substituting or appending `--seed` / `--scale`
 * (or using an explicit held-out command override).
 */
export function buildHeldoutCommand(
  evalCommand: string,
  heldout: HeldoutConfig,
): string {
  let cmd = heldout.command ?? evalCommand;
  if (!heldout.command) {
    if (heldout.seed !== undefined) {
      cmd = replaceOrAppendCliFlag(cmd, "seed", heldout.seed);
    }
    if (heldout.scale !== undefined) {
      cmd = replaceOrAppendCliFlag(cmd, "scale", heldout.scale);
    }
  }
  if (heldout.extraArgs && heldout.extraArgs.length > 0) {
    cmd = `${cmd} ${heldout.extraArgs.map(shellQuoteArg).join(" ")}`;
  }
  return cmd;
}

export function loadHeldoutConfig(heldoutConfigPath: string): HeldoutConfig {
  const raw = readFileSync(heldoutConfigPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Held-out config at '${heldoutConfigPath}' must be a JSON object`);
  }
  return parsed as HeldoutConfig;
}

// ---------------------------------------------------------------------------
// 6. Multi-Fidelity Eval Gate Orchestrator (`EvalGate`)
// ---------------------------------------------------------------------------

export const DEFAULT_CALIBRATION_TRIALS = 5;
export const DEFAULT_ANOMALOUS_JUMP_THRESHOLD = 0.2;
export const DEFAULT_TEST_TIMEOUT_MS = 120_000;

export type EvalStageName =
  | "integrity"
  | "smoke"
  | "screen"
  | "full_tests"
  | "ab_confirm"
  | "heldout";

export interface EvalProgressEvent {
  readonly stage: EvalStageName;
  readonly message: string;
}

export interface EvalGateOptions {
  readonly computeLock?: LocalComputeLock;
  readonly quietCpu?: Omit<QuietCpuOptions, "signal" | "onStatus">;
  /** Optional runner override (defaults to `runCommandIsolated`). */
  readonly runCommand?: typeof runCommandIsolated;
  /** Number of measured calibration trials after 1 warmup. Default: 5 (§3.2). */
  readonly calibrationTrials?: number;
  /** Initial paired A/B count K. Default: 6 (§4.4). */
  readonly initialPairCount?: number;
  /** Borderline extension pair count (+4 -> K=10). Default: 4 (§4.4). */
  readonly extensionPairCount?: number;
  /** Anomalous jump threshold triggering automatic held-out verification. Default: 0.20 (20%). */
  readonly anomalousJumpThreshold?: number;
  /** Explicit per-trial timeout override (primarily for fast tests). */
  readonly trialTimeoutMs?: number;
  /** Timeout for smoke and full test commands in ms. Default: 120_000. */
  readonly testTimeoutMs?: number;
  /** SIGTERM -> SIGKILL grace period in ms. */
  readonly killGraceMs?: number;
  /** Enable macOS `taskpolicy` QoS on hardware_sensitive trials. Default: true. */
  readonly useHighQos?: boolean;
  /** Enable `/usr/bin/time` peak RSS capture. Default: true. */
  readonly measureRss?: boolean;
  readonly stabilityThresholds?: SessionStabilityThresholds;
  readonly measurabilityThresholds?: MeasurabilityThresholds;
  readonly stage1Options?: Stage1ScreenOptions;
  readonly comparisonOptions?: PairedComparisonOptions;
}

export interface CalibrateBaselineOptions {
  readonly signal?: AbortSignal;
  readonly onTrial?: (trial: EvalTrialRecord) => void;
  readonly onQuietCpuStatus?: (event: QuietCpuStatusEvent) => void;
  readonly trialCount?: number;
  readonly hasUnstableExternalDependency?: boolean;
  readonly measurabilityThresholds?: MeasurabilityThresholds;
}

export interface BaselineCalibrationResult {
  readonly measurable: boolean;
  readonly calibration: CalibrationResult;
  readonly assessment: MeasurabilityAssessment;
  readonly testsPassed: boolean;
  readonly goldenDigest?: string;
  readonly goldenValue?: unknown;
  readonly phaseDiagnostics?: Readonly<Record<string, number>>;
  readonly peakRssBytes?: number;
  readonly trials: readonly EvalTrialRecord[];
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly aborted: boolean;
  readonly summary: string;
}

export interface HeldoutVerificationResult {
  readonly executed: boolean;
  readonly passed: boolean;
  readonly oracleOk: boolean;
  readonly command: string;
  readonly relativeDelta?: number;
  readonly medianA?: number;
  readonly medianB?: number;
  readonly maxPeakRssBytes?: number;
  readonly reason: string;
}

export interface EvaluateCandidateParams {
  readonly slotADir: string;
  readonly slotBDir: string;
  readonly baseSha: string;
  readonly incumbentSha: string;
  readonly contract: EvalContract;
  readonly seenDiffHunkHashes?: ReadonlySet<string>;
  readonly heldoutConfig?: HeldoutConfig;
  readonly baselineTrialMs?: number;
  readonly baselineCv?: number;
  readonly goldenDigest?: string;
  readonly goldenValue?: unknown;
  /** Force held-out verification even when relative gain <= 20% (e.g. final landing verify). */
  readonly forceHeldout?: boolean;
  /** Override anomalous jump threshold (default 0.20). */
  readonly anomalousJumpThreshold?: number;
  /** Optional PRNG seed for counterbalanced AB/BA pair order (for reproducible tests). */
  readonly scheduleSeed?: number | string;
  readonly signal?: AbortSignal;
  readonly onTrial?: (trial: EvalTrialRecord) => void;
  readonly onStage?: (event: EvalProgressEvent) => void;
  readonly onQuietCpuStatus?: (event: QuietCpuStatusEvent) => void;
}

export interface CandidateEvaluationResult {
  readonly status: AttemptStatus;
  readonly failureType?: FailureType;
  readonly failedStage?: EvalStageName;
  readonly integrity?: DiffIntegrityResult;
  readonly diffHunkHash?: string;
  readonly duplicateDiff?: boolean;
  readonly stage1Screen?: Stage1ScreenResult;
  readonly comparison?: PairedComparisonResult;
  readonly extendedToK10: boolean;
  readonly stabilityRetriesUsed: number;
  readonly heldout?: HeldoutVerificationResult;
  readonly requiresVerifierAudit: boolean;
  readonly phaseDiagnostics?: Readonly<Record<string, number>>;
  readonly peakRssBytes?: number;
  readonly trials: readonly EvalTrialRecord[];
  readonly durationMs: number;
  readonly summary: string;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

function summarizeCommandFailure(label: string, res: IsolatedCommandResult): string {
  if (res.timedOut) {
    return `${label} timed out after ${Math.round(res.wallClockMs)}ms`;
  }
  const tail = (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(" | ");
  const detail = tail ? `: ${tail.slice(0, 240)}` : "";
  return `${label} failed (exit=${String(res.exitCode)}, signal=${String(res.signal)})${detail}`;
}

function aggregatePhaseDiagnostics(
  perTrial: readonly Readonly<Record<string, number>>[],
): Record<string, number> | undefined {
  const buckets = new Map<string, number[]>();
  for (const diag of perTrial) {
    for (const [phase, ms] of Object.entries(diag)) {
      if (!Number.isFinite(ms)) {
        continue;
      }
      let list = buckets.get(phase);
      if (!list) {
        list = [];
        buckets.set(phase, list);
      }
      list.push(ms);
    }
  }
  if (buckets.size === 0) {
    return undefined;
  }
  const aggregated: Record<string, number> = {};
  for (const [phase, values] of buckets) {
    aggregated[phase] = median(values);
  }
  return aggregated;
}

function maxDefined(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

interface ExecutedPairOutcome {
  readonly ok: boolean;
  readonly aborted?: boolean;
  readonly failureOwner?: "incumbent" | "candidate";
  readonly failedStatus?: AttemptStatus;
  readonly failureType?: FailureType;
  readonly reason?: string;
  readonly sample?: PairedSample;
  readonly phaseDiagB?: Record<string, number>;
  readonly peakRssB?: number;
  readonly goldenDigestFromA?: string;
  readonly goldenValueFromA?: unknown;
}

/**
 * Multi-fidelity Eval Gate orchestrator implementing RFC-001 §4.2–§4.5 & §7:
 * 1. `calibrateBaseline`: Phase 0 full tests + warmup + 5 trials + measurability gate
 * 2. `evaluateCandidate`: Integrity -> Smoke -> Stage 1 rolling warm screen -> Full tests
 *    -> Stage 2 counterbalanced K=6 (auto-extend K=10) A/B with Quiet-CPU stability loop
 *    -> External held-out seed confirmation (>20% anomalous jump or final verification)
 */
export class EvalGate {
  readonly lock: LocalComputeLock;
  private readonly quietCpu?: Omit<QuietCpuOptions, "signal" | "onStatus">;
  private readonly runCommand: typeof runCommandIsolated;
  private readonly calibrationTrials: number;
  private readonly initialPairCount: number;
  private readonly extensionPairCount: number;
  private readonly anomalousJumpThreshold: number;
  private readonly trialTimeoutMs?: number;
  private readonly testTimeoutMs: number;
  private readonly killGraceMs?: number;
  private readonly useHighQos: boolean;
  private readonly measureRss: boolean;
  private readonly stabilityThresholds?: SessionStabilityThresholds;
  private readonly measurabilityThresholds?: MeasurabilityThresholds;
  private readonly stage1Options?: Stage1ScreenOptions;
  private readonly comparisonOptions?: PairedComparisonOptions;

  constructor(options: EvalGateOptions = {}) {
    this.lock = options.computeLock ?? new LocalComputeLock();
    this.quietCpu = options.quietCpu;
    this.runCommand = options.runCommand ?? runCommandIsolated;
    this.calibrationTrials = options.calibrationTrials ?? DEFAULT_CALIBRATION_TRIALS;
    this.initialPairCount = options.initialPairCount ?? DEFAULT_PAIR_COUNT;
    this.extensionPairCount = options.extensionPairCount ?? DEFAULT_EXTENSION_PAIRS;
    this.anomalousJumpThreshold =
      options.anomalousJumpThreshold ?? DEFAULT_ANOMALOUS_JUMP_THRESHOLD;
    this.trialTimeoutMs = options.trialTimeoutMs;
    this.testTimeoutMs = options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs;
    this.useHighQos = options.useHighQos ?? true;
    this.measureRss = options.measureRss ?? true;
    this.stabilityThresholds = options.stabilityThresholds;
    this.measurabilityThresholds = options.measurabilityThresholds;
    this.stage1Options = options.stage1Options;
    this.comparisonOptions = options.comparisonOptions;
  }

  /**
   * Phase 0 baseline calibration & measurability gate (§3.2).
   */
  async calibrateBaseline(
    slotADir: string,
    contract: EvalContract,
    options: CalibrateBaselineOptions = {},
  ): Promise<BaselineCalibrationResult> {
    const trials: EvalTrialRecord[] = [];
    const emitTrial = (record: EvalTrialRecord): void => {
      trials.push(record);
      options.onTrial?.(record);
    };
    const thresholds = options.measurabilityThresholds ?? this.measurabilityThresholds;

    const makeAborted = (): BaselineCalibrationResult => {
      const assessment = assessMeasurability({
        samples: [],
        trialDurationsMs: [],
        metricKind: contract.metric.kind,
        testsPassed: false,
        thresholds,
      });
      return {
        measurable: false,
        calibration: assessment.calibration,
        assessment,
        testsPassed: false,
        trials,
        blockers: ["Baseline calibration aborted"],
        warnings: assessment.warnings,
        aborted: true,
        summary: "Baseline calibration aborted",
      };
    };

    try {
      if (options.signal?.aborted) {
        return makeAborted();
      }

      // 1. Run full correctness test suite once under shared compute lock.
      const testRes = await this.lock.withShared(
        () =>
          this.runCommand(contract.fullTestCommand, {
            cwd: slotADir,
            timeoutMs: this.testTimeoutMs,
            killGraceMs: this.killGraceMs,
            measureRss: false,
            useHighQos: false,
            signal: options.signal,
          }),
        options.signal,
      );

      if (testRes.aborted) {
        return makeAborted();
      }

      const testsPassed = !testRes.timedOut && testRes.exitCode === 0;
      if (!testsPassed) {
        const failMsg = summarizeCommandFailure("Baseline fullTestCommand", testRes);
        const assessment = assessMeasurability({
          samples: [],
          trialDurationsMs: [],
          metricKind: contract.metric.kind,
          testsPassed: false,
          hasUnstableExternalDependency: options.hasUnstableExternalDependency,
          thresholds,
        });
        const blockers = [failMsg, ...assessment.blockers];
        return {
          measurable: false,
          calibration: assessment.calibration,
          assessment,
          testsPassed: false,
          trials,
          blockers,
          warnings: assessment.warnings,
          aborted: false,
          summary: failMsg,
        };
      }

      // 2. Run 1 warmup + N calibration trials under metric lock (exclusive for hardware_sensitive).
      const trialCount = Math.max(1, options.trialCount ?? this.calibrationTrials);
      const samples: number[] = [];
      const trialDurationsMs: number[] = [];
      const diagList: Record<string, number>[] = [];
      const extraBlockers: string[] = [];
      const extraWarnings: string[] = [];
      let goldenDigest: string | undefined;
      let goldenValue: unknown;
      let maxPeakRssBytes: number | undefined;
      let abortedDuringTrials = false;

      await this.lock.withMetricLock(
        contract.metric.kind,
        async () => {
          if (contract.metric.kind === "hardware_sensitive") {
            const quiet = await waitForQuietCpu({
              ...this.quietCpu,
              signal: options.signal,
              onStatus: options.onQuietCpuStatus,
            });
            if (!quiet.quiet) {
              extraWarnings.push(quiet.reason);
            }
          }

          const useHighQos =
            this.useHighQos && contract.metric.kind === "hardware_sensitive";

          // 1 unmeasured warmup trial
          const warmup = await this.runCommand(contract.evalCommand, {
            cwd: slotADir,
            timeoutMs: this.trialTimeoutMs,
            killGraceMs: this.killGraceMs,
            measureRss: this.measureRss,
            useHighQos,
            signal: options.signal,
          });
          if (warmup.aborted) {
            abortedDuringTrials = true;
            return;
          }
          if (warmup.timedOut || warmup.exitCode !== 0) {
            extraBlockers.push(summarizeCommandFailure("Baseline warmup", warmup));
            return;
          }
          try {
            extractMetric(warmup.stdout, warmup.stderr, warmup.wallClockMs, contract.metric);
          } catch (err) {
            extraBlockers.push(
              `Baseline warmup metric extraction failed: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
          }

          const perTrialTimeoutMs =
            this.trialTimeoutMs ?? computeAdaptiveTimeoutMs(warmup.wallClockMs);

          for (let i = 0; i < trialCount; i += 1) {
            const run = await this.runCommand(contract.evalCommand, {
              cwd: slotADir,
              timeoutMs: perTrialTimeoutMs,
              killGraceMs: this.killGraceMs,
              measureRss: this.measureRss,
              useHighQos,
              signal: options.signal,
            });
            if (run.aborted) {
              abortedDuringTrials = true;
              return;
            }
            if (run.timedOut || run.exitCode !== 0) {
              emitTrial({
                stage: "calibration",
                pairIndex: i,
                execOrder: null,
                metricA: null,
                metricB: null,
                rssBBytes: run.peakRssBytes ?? null,
                oracleOk: false,
                durationMs: Math.round(run.wallClockMs),
                createdAt: new Date().toISOString(),
              });
              extraBlockers.push(
                summarizeCommandFailure(`Baseline calibration trial #${i + 1}`, run),
              );
              return;
            }

            let metricVal: number;
            try {
              metricVal = extractMetric(
                run.stdout,
                run.stderr,
                run.wallClockMs,
                contract.metric,
              );
            } catch (err) {
              emitTrial({
                stage: "calibration",
                pairIndex: i,
                execOrder: null,
                metricA: null,
                metricB: null,
                rssBBytes: run.peakRssBytes ?? null,
                oracleOk: false,
                durationMs: Math.round(run.wallClockMs),
                createdAt: new Date().toISOString(),
              });
              extraBlockers.push(
                `Baseline trial #${i + 1} metric extraction failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              return;
            }

            let trialOracleOk = true;
            if (contract.oracle.mode !== "tests-only") {
              const payload = extractOraclePayload(run.stdout);
              if (i === 0) {
                if (contract.oracle.mode === "exact-hash") {
                  if (payload.parseError && payload.explicitHash === undefined) {
                    trialOracleOk = false;
                    extraBlockers.push(`Baseline oracle failed: ${payload.parseError}`);
                  } else {
                    goldenDigest = payload.digest;
                  }
                } else {
                  // numeric-tol: self-check finiteness and numeric type
                  const selfCheck = verifyOracle({
                    spec: contract.oracle,
                    exitCode: run.exitCode,
                    stdout: run.stdout,
                    stderr: run.stderr,
                    goldenValue: payload.value,
                  });
                  if (!selfCheck.ok) {
                    trialOracleOk = false;
                    extraBlockers.push(`Baseline numeric oracle invalid: ${selfCheck.reason}`);
                  } else {
                    goldenValue = payload.value;
                    goldenDigest = payload.digest;
                  }
                }
              } else {
                const check = verifyOracle({
                  spec: contract.oracle,
                  exitCode: run.exitCode,
                  stdout: run.stdout,
                  stderr: run.stderr,
                  goldenDigest,
                  goldenValue,
                });
                if (!check.ok) {
                  trialOracleOk = false;
                  extraBlockers.push(
                    `Baseline oracle is non-deterministic across calibration trials (trial #${i + 1}): ${check.reason}`,
                  );
                }
              }
            }

            maxPeakRssBytes = maxDefined(maxPeakRssBytes, run.peakRssBytes);
            const diag = extractPhaseDiagnostics(run.stdout);
            if (Object.keys(diag).length > 0) {
              diagList.push(diag);
            }

            samples.push(metricVal);
            trialDurationsMs.push(run.wallClockMs);

            emitTrial({
              stage: "calibration",
              pairIndex: i,
              execOrder: null,
              metricA: metricVal,
              metricB: null,
              rssBBytes: run.peakRssBytes ?? null,
              oracleOk: trialOracleOk,
              durationMs: Math.round(run.wallClockMs),
              createdAt: new Date().toISOString(),
            });

            if (!trialOracleOk) {
              return;
            }
          }
        },
        options.signal,
      );

      if (abortedDuringTrials) {
        return makeAborted();
      }

      if (
        contract.guardrails.maxRssBytes !== undefined &&
        maxPeakRssBytes !== undefined &&
        maxPeakRssBytes > contract.guardrails.maxRssBytes
      ) {
        extraWarnings.push(
          `Baseline peak RSS (${maxPeakRssBytes} B) already exceeds maxRssBytes (${contract.guardrails.maxRssBytes} B).`,
        );
      }

      const phaseDiagnostics = aggregatePhaseDiagnostics(diagList);
      const assessment = assessMeasurability({
        samples,
        trialDurationsMs,
        metricKind: contract.metric.kind,
        testsPassed,
        goldenDigest,
        phaseDiagnostics,
        hasUnstableExternalDependency: options.hasUnstableExternalDependency,
        thresholds,
      });

      const blockers = [...extraBlockers, ...assessment.blockers];
      const warnings = [...extraWarnings, ...assessment.warnings];
      const measurable = blockers.length === 0;
      const calibration: CalibrationResult =
        warnings.length > 0 && assessment.calibration.warning !== warnings.join(" ")
          ? { ...assessment.calibration, warning: warnings.join(" ") }
          : assessment.calibration;

      const summary = measurable
        ? `Baseline calibrated: median=${calibration.median.toFixed(3)} ${contract.metric.unit}, CV=${(calibration.cv * 100).toFixed(2)}%, trial=${Math.round(calibration.trialDurationMs)}ms`
        : `Baseline unmeasurable: ${blockers.join("; ")}`;

      return {
        measurable,
        calibration,
        assessment,
        testsPassed,
        goldenDigest,
        goldenValue,
        phaseDiagnostics,
        peakRssBytes: maxPeakRssBytes,
        trials,
        blockers,
        warnings,
        aborted: false,
        summary,
      };
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        return makeAborted();
      }
      throw err;
    }
  }

  /**
   * Executes the 6-stage multi-fidelity fast-fail Eval Gate pipeline (§4.3–§4.5).
   */
  async evaluateCandidate(
    params: EvaluateCandidateParams,
  ): Promise<CandidateEvaluationResult> {
    const startedAt = performance.now();
    const trials: EvalTrialRecord[] = [];
    const emitTrial = (record: EvalTrialRecord): void => {
      trials.push(record);
      params.onTrial?.(record);
    };
    const emitStage = (stage: EvalStageName, message: string): void => {
      params.onStage?.({ stage, message });
    };

    const elapsedMs = (): number => Math.round(Math.max(0, performance.now() - startedAt));
    const { contract, slotADir, slotBDir } = params;
    const useHighQos = this.useHighQos && contract.metric.kind === "hardware_sensitive";
    const perTrialTimeoutMs =
      this.trialTimeoutMs ?? computeAdaptiveTimeoutMs(params.baselineTrialMs);

    const makeResult = (
      partial: Omit<
        CandidateEvaluationResult,
        "extendedToK10" | "stabilityRetriesUsed" | "requiresVerifierAudit" | "trials" | "durationMs"
      > & {
        readonly extendedToK10?: boolean;
        readonly stabilityRetriesUsed?: number;
        readonly requiresVerifierAudit?: boolean;
      },
    ): CandidateEvaluationResult => ({
      extendedToK10: partial.extendedToK10 ?? false,
      stabilityRetriesUsed: partial.stabilityRetriesUsed ?? 0,
      requiresVerifierAudit: partial.requiresVerifierAudit ?? false,
      trials,
      durationMs: elapsedMs(),
      ...partial,
    });

    try {
      if (params.signal?.aborted) {
        return makeResult({ status: "aborted", summary: "Evaluation aborted" });
      }

      // -----------------------------------------------------------------------
      // Stage 1: Layer 1 Deterministic Integrity Checks + Diff-Hunk Dedupe
      // -----------------------------------------------------------------------
      emitStage("integrity", "Checking diff integrity and locked file hashes");
      const compareRef = params.incumbentSha.trim() || params.baseSha;
      const integrity = await checkDiffIntegrity(slotBDir, compareRef, contract);

      if (!integrity.ok) {
        const onlyEmptyDiff =
          integrity.violations.length > 0 &&
          integrity.violations.every((v) => v.kind === "empty_diff");
        return makeResult({
          status: onlyEmptyDiff ? "discarded" : "rejected_cheat",
          failedStage: "integrity",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          summary: integrity.summary,
        });
      }

      if (
        integrity.diffHunkHash &&
        params.seenDiffHunkHashes?.has(integrity.diffHunkHash)
      ) {
        return makeResult({
          status: "discarded",
          failedStage: "integrity",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          duplicateDiff: true,
          summary: `Duplicate diff hunk hash (${integrity.diffHunkHash.slice(0, 12)}) already evaluated`,
        });
      }

      // -----------------------------------------------------------------------
      // Stage 2: Fast Smoke Command (shared compute lock)
      // -----------------------------------------------------------------------
      if (contract.smokeCommand && contract.smokeCommand.trim().length > 0) {
        emitStage("smoke", "Running smokeCommand");
        const smokeRes = await this.lock.withShared(
          () =>
            this.runCommand(contract.smokeCommand!, {
              cwd: slotBDir,
              timeoutMs: this.testTimeoutMs,
              killGraceMs: this.killGraceMs,
              measureRss: false,
              useHighQos: false,
              signal: params.signal,
            }),
          params.signal,
        );
        if (smokeRes.aborted) {
          return makeResult({
            status: "aborted",
            failedStage: "smoke",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            summary: "Aborted during smokeCommand",
          });
        }
        if (smokeRes.timedOut || smokeRes.exitCode !== 0) {
          return makeResult({
            status: "failed",
            failureType: "build_test_failure",
            failedStage: "smoke",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            summary: summarizeCommandFailure("smokeCommand", smokeRes),
          });
        }
      }

      // -----------------------------------------------------------------------
      // Stage 3: Stage 1 Fast Screen (1 rolling warm A,B pair)
      // -----------------------------------------------------------------------
      emitStage("screen", "Running Stage 1 rolling warm A,B fast screen");
      let effectiveGoldenDigest = params.goldenDigest;
      let effectiveGoldenValue = params.goldenValue;
      let maxPeakRssBytes: number | undefined;
      let screenAbort = false;
      let screenEarlyFailure: CandidateEvaluationResult | undefined;
      let stage1Screen: Stage1ScreenResult | undefined;

      await this.lock.withMetricLock(
        contract.metric.kind,
        async () => {
          // Warm both slots so A is a fresh rolling warm incumbent (never cold Phase 0).
          const warmA = await this.runCommand(contract.evalCommand, {
            cwd: slotADir,
            timeoutMs: perTrialTimeoutMs,
            killGraceMs: this.killGraceMs,
            measureRss: false,
            useHighQos,
            signal: params.signal,
          });
          if (warmA.aborted) {
            screenAbort = true;
            return;
          }
          if (warmA.timedOut || warmA.exitCode !== 0) {
            screenEarlyFailure = makeResult({
              status: "failed",
              failureType: "build_test_failure",
              failedStage: "screen",
              integrity,
              diffHunkHash: integrity.diffHunkHash,
              summary: summarizeCommandFailure("Incumbent slot-a Stage 1 warmup", warmA),
            });
            return;
          }

          const warmB = await this.runCommand(contract.evalCommand, {
            cwd: slotBDir,
            timeoutMs: perTrialTimeoutMs,
            killGraceMs: this.killGraceMs,
            measureRss: false,
            useHighQos,
            signal: params.signal,
          });
          if (warmB.aborted) {
            screenAbort = true;
            return;
          }
          if (warmB.timedOut || warmB.exitCode !== 0) {
            screenEarlyFailure = makeResult({
              status: "failed",
              failureType: "build_test_failure",
              failedStage: "screen",
              integrity,
              diffHunkHash: integrity.diffHunkHash,
              summary: summarizeCommandFailure("Candidate Stage 1 warmup", warmB),
            });
            return;
          }

          const pairOutcome = await this.executeSinglePair({
            stage: "screen",
            pairIndex: 0,
            order: "AB",
            command: contract.evalCommand,
            slotADir,
            slotBDir,
            contract,
            timeoutMs: perTrialTimeoutMs,
            useHighQos,
            goldenDigest: effectiveGoldenDigest,
            goldenValue: effectiveGoldenValue,
            signal: params.signal,
            emitTrial,
          });

          if (pairOutcome.aborted) {
            screenAbort = true;
            return;
          }
          if (effectiveGoldenDigest === undefined && pairOutcome.goldenDigestFromA !== undefined) {
            effectiveGoldenDigest = pairOutcome.goldenDigestFromA;
          }
          if (effectiveGoldenValue === undefined && pairOutcome.goldenValueFromA !== undefined) {
            effectiveGoldenValue = pairOutcome.goldenValueFromA;
          }
          maxPeakRssBytes = maxDefined(maxPeakRssBytes, pairOutcome.peakRssB);

          if (!pairOutcome.ok || !pairOutcome.sample) {
            screenEarlyFailure = makeResult({
              status: pairOutcome.failedStatus ?? "failed",
              failureType: pairOutcome.failureType ?? "build_test_failure",
              failedStage: "screen",
              integrity,
              diffHunkHash: integrity.diffHunkHash,
              peakRssBytes: maxPeakRssBytes,
              summary: pairOutcome.reason ?? "Stage 1 screen trial failed",
            });
            return;
          }

          stage1Screen = checkStage1Screen(pairOutcome.sample, contract.metric.direction, {
            ...this.stage1Options,
            ...(params.baselineCv !== undefined ? { baselineCv: params.baselineCv } : {}),
          });

          if (!stage1Screen.pass) {
            screenEarlyFailure = makeResult({
              status: "discarded",
              failureType: "valid_regression",
              failedStage: "screen",
              integrity,
              diffHunkHash: integrity.diffHunkHash,
              stage1Screen,
              peakRssBytes: maxPeakRssBytes,
              summary: stage1Screen.reason,
            });
          }
        },
        params.signal,
      );

      if (screenAbort) {
        return makeResult({
          status: "aborted",
          failedStage: "screen",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          summary: "Aborted during Stage 1 screen",
        });
      }
      if (screenEarlyFailure) {
        return screenEarlyFailure;
      }

      // -----------------------------------------------------------------------
      // Stage 4: Full Correctness Gate (`fullTestCommand`, shared lock)
      // -----------------------------------------------------------------------
      emitStage("full_tests", "Running fullTestCommand");
      const fullTestRes = await this.lock.withShared(
        () =>
          this.runCommand(contract.fullTestCommand, {
            cwd: slotBDir,
            timeoutMs: this.testTimeoutMs,
            killGraceMs: this.killGraceMs,
            measureRss: false,
            useHighQos: false,
            signal: params.signal,
          }),
        params.signal,
      );
      if (fullTestRes.aborted) {
        return makeResult({
          status: "aborted",
          failedStage: "full_tests",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          stage1Screen,
          summary: "Aborted during fullTestCommand",
        });
      }
      if (fullTestRes.timedOut || fullTestRes.exitCode !== 0) {
        return makeResult({
          status: "failed",
          failureType: "build_test_failure",
          failedStage: "full_tests",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          stage1Screen,
          peakRssBytes: maxPeakRssBytes,
          summary: summarizeCommandFailure("fullTestCommand", fullTestRes),
        });
      }

      // -----------------------------------------------------------------------
      // Stage 5: Stage 2 Counterbalanced Paired A/B Confirmation (K=6 -> K=10)
      //          with Stability-Based Quiet-CPU Watchdog
      // -----------------------------------------------------------------------
      emitStage("ab_confirm", "Running Stage 2 counterbalanced paired A/B confirmation");
      const maxStabilityRetries = Math.min(
        QUIET_CPU_HARD_RETRY_CAP,
        Math.max(0, Math.floor(this.quietCpu?.maxRetries ?? QUIET_CPU_HARD_RETRY_CAP)),
      );
      const sleepFn = this.quietCpu?.sleep ?? abortableSleep;

      let stabilityRetriesUsed = 0;
      let extendedToK10 = false;
      let comparison: PairedComparisonResult | undefined;
      let phaseDiagnostics: Record<string, number> | undefined;
      let stage2Abort = false;
      let stage2EarlyFailure: CandidateEvaluationResult | undefined;

      await this.lock.withMetricLock(
        contract.metric.kind,
        async () => {
          while (true) {
            if (contract.metric.kind === "hardware_sensitive") {
              const remainingBudget = Math.max(0, maxStabilityRetries - stabilityRetriesUsed);
              const priorRetries = stabilityRetriesUsed;
              const baseBackoff = this.quietCpu?.backoffMs ?? DEFAULT_QUIET_CPU_BACKOFF_MS;
              const shiftedBackoff =
                priorRetries < baseBackoff.length
                  ? baseBackoff.slice(priorRetries)
                  : baseBackoff.slice(-1);
              const quiet = await waitForQuietCpu({
                ...this.quietCpu,
                backoffMs: shiftedBackoff,
                maxRetries: remainingBudget,
                signal: params.signal,
                onStatus: (ev) => {
                  params.onQuietCpuStatus?.({
                    ...ev,
                    retry: priorRetries + ev.retry,
                    maxRetries: maxStabilityRetries,
                  });
                },
              });
              stabilityRetriesUsed += quiet.retriesUsed;
              if (!quiet.quiet) {
                stage2EarlyFailure = makeResult({
                  status: "discarded",
                  failureType: "noise",
                  failedStage: "ab_confirm",
                  integrity,
                  diffHunkHash: integrity.diffHunkHash,
                  stage1Screen,
                  stabilityRetriesUsed,
                  peakRssBytes: maxPeakRssBytes,
                  summary: quiet.reason,
                });
                return;
              }
            }

            // 1 unmeasured warmup execution per slot before measurement (§4.4).
            const warmA = await this.runCommand(contract.evalCommand, {
              cwd: slotADir,
              timeoutMs: perTrialTimeoutMs,
              killGraceMs: this.killGraceMs,
              measureRss: false,
              useHighQos,
              signal: params.signal,
            });
            if (warmA.aborted) {
              stage2Abort = true;
              return;
            }
            if (warmA.timedOut || warmA.exitCode !== 0) {
              stage2EarlyFailure = makeResult({
                status: "failed",
                failureType: "build_test_failure",
                failedStage: "ab_confirm",
                integrity,
                diffHunkHash: integrity.diffHunkHash,
                stage1Screen,
                stabilityRetriesUsed,
                peakRssBytes: maxPeakRssBytes,
                summary: summarizeCommandFailure("Incumbent slot-a Stage 2 warmup", warmA),
              });
              return;
            }

            const warmB = await this.runCommand(contract.evalCommand, {
              cwd: slotBDir,
              timeoutMs: perTrialTimeoutMs,
              killGraceMs: this.killGraceMs,
              measureRss: false,
              useHighQos,
              signal: params.signal,
            });
            if (warmB.aborted) {
              stage2Abort = true;
              return;
            }
            if (warmB.timedOut || warmB.exitCode !== 0) {
              stage2EarlyFailure = makeResult({
                status: "failed",
                failureType: "build_test_failure",
                failedStage: "ab_confirm",
                integrity,
                diffHunkHash: integrity.diffHunkHash,
                stage1Screen,
                stabilityRetriesUsed,
                peakRssBytes: maxPeakRssBytes,
                summary: summarizeCommandFailure("Candidate Stage 2 warmup", warmB),
              });
              return;
            }

            const batchSeed =
              params.scheduleSeed !== undefined
                ? `${String(params.scheduleSeed)}:${stabilityRetriesUsed}`
                : undefined;
            let schedule: PairOrder[] = generatePairedSchedule({
              pairCount: this.initialPairCount,
              seed: batchSeed,
            });
            const pairs: PairedSample[] = [];
            const batchDiags: Record<string, number>[] = [];
            let batchExtended = false;

            const runScheduledPairs = async (
              orders: readonly PairOrder[],
              startPairIndex: number,
            ): Promise<boolean> => {
              for (let offset = 0; offset < orders.length; offset += 1) {
                const order = orders[offset]!;
                const outcome = await this.executeSinglePair({
                  stage: "ab_confirm",
                  pairIndex: startPairIndex + offset,
                  order,
                  command: contract.evalCommand,
                  slotADir,
                  slotBDir,
                  contract,
                  timeoutMs: perTrialTimeoutMs,
                  useHighQos,
                  goldenDigest: effectiveGoldenDigest,
                  goldenValue: effectiveGoldenValue,
                  signal: params.signal,
                  emitTrial,
                });
                if (outcome.aborted) {
                  stage2Abort = true;
                  return false;
                }
                if (
                  effectiveGoldenDigest === undefined &&
                  outcome.goldenDigestFromA !== undefined
                ) {
                  effectiveGoldenDigest = outcome.goldenDigestFromA;
                }
                if (
                  effectiveGoldenValue === undefined &&
                  outcome.goldenValueFromA !== undefined
                ) {
                  effectiveGoldenValue = outcome.goldenValueFromA;
                }
                maxPeakRssBytes = maxDefined(maxPeakRssBytes, outcome.peakRssB);
                if (!outcome.ok || !outcome.sample) {
                  stage2EarlyFailure = makeResult({
                    status: outcome.failedStatus ?? "failed",
                    failureType: outcome.failureType ?? "build_test_failure",
                    failedStage: "ab_confirm",
                    integrity,
                    diffHunkHash: integrity.diffHunkHash,
                    stage1Screen,
                    extendedToK10: batchExtended,
                    stabilityRetriesUsed,
                    peakRssBytes: maxPeakRssBytes,
                    summary: outcome.reason ?? "Stage 2 paired trial failed",
                  });
                  return false;
                }
                pairs.push(outcome.sample);
                if (outcome.phaseDiagB && Object.keys(outcome.phaseDiagB).length > 0) {
                  batchDiags.push(outcome.phaseDiagB);
                }
              }
              return true;
            };

            if (!(await runScheduledPairs(schedule, 0))) {
              return;
            }

            let batchComparison = evaluatePairedComparison(
              pairs,
              contract.metric.direction,
              this.comparisonOptions,
            );

            // Within-session stability check (NEVER compares against frozen cold Phase 0).
            if (contract.metric.kind === "hardware_sensitive") {
              const stability = assessSessionStability({
                samplesA: pairs.map((p) => p.a),
                logRatios: batchComparison.logRatios,
                thresholds: this.stabilityThresholds,
              });
              if (!stability.stable) {
                if (stabilityRetriesUsed < maxStabilityRetries) {
                  stabilityRetriesUsed += 1;
                  const delayMs = resolveBackoffDelayMs(
                    stabilityRetriesUsed,
                    this.quietCpu?.backoffMs,
                  );
                  params.onQuietCpuStatus?.({
                    state: "waiting for quiet CPU",
                    retry: stabilityRetriesUsed,
                    maxRetries: maxStabilityRetries,
                    delayMs,
                    reason: stability.reasons.join("; "),
                  });
                  await sleepFn(delayMs, params.signal);
                  continue;
                }
                stage2EarlyFailure = makeResult({
                  status: "discarded",
                  failureType: "noise",
                  failedStage: "ab_confirm",
                  integrity,
                  diffHunkHash: integrity.diffHunkHash,
                  stage1Screen,
                  comparison: batchComparison,
                  extendedToK10: false,
                  stabilityRetriesUsed,
                  peakRssBytes: maxPeakRssBytes,
                  summary: `Unstable A/B session after ${stabilityRetriesUsed} Quiet-CPU retries: ${stability.reasons.join("; ")}`,
                });
                return;
              }
            }

            // Borderline auto-extension: K=6 -> K=10 (§4.4)
            const maxExtendedPairs = this.initialPairCount + this.extensionPairCount;
            if (
              this.extensionPairCount > 0 &&
              isBorderlineComparison(batchComparison, { maxPairCount: maxExtendedPairs })
            ) {
              const extendedSchedule = generatePairedSchedule({
                existingSchedule: schedule,
                extendBy: this.extensionPairCount,
                seed: batchSeed,
              });
              const extraOrders = extendedSchedule.slice(schedule.length);
              schedule = extendedSchedule;
              batchExtended = true;

              if (!(await runScheduledPairs(extraOrders, pairs.length))) {
                return;
              }

              batchComparison = evaluatePairedComparison(
                pairs,
                contract.metric.direction,
                this.comparisonOptions,
              );

              if (contract.metric.kind === "hardware_sensitive") {
                const extStability = assessSessionStability({
                  samplesA: pairs.map((p) => p.a),
                  logRatios: batchComparison.logRatios,
                  thresholds: this.stabilityThresholds,
                });
                if (!extStability.stable) {
                  if (stabilityRetriesUsed < maxStabilityRetries) {
                    stabilityRetriesUsed += 1;
                    const delayMs = resolveBackoffDelayMs(
                      stabilityRetriesUsed,
                      this.quietCpu?.backoffMs,
                    );
                    params.onQuietCpuStatus?.({
                      state: "waiting for quiet CPU",
                      retry: stabilityRetriesUsed,
                      maxRetries: maxStabilityRetries,
                      delayMs,
                      reason: extStability.reasons.join("; "),
                    });
                    await sleepFn(delayMs, params.signal);
                    continue;
                  }
                  stage2EarlyFailure = makeResult({
                    status: "discarded",
                    failureType: "noise",
                    failedStage: "ab_confirm",
                    integrity,
                    diffHunkHash: integrity.diffHunkHash,
                    stage1Screen,
                    comparison: batchComparison,
                    extendedToK10: true,
                    stabilityRetriesUsed,
                    peakRssBytes: maxPeakRssBytes,
                    summary: `Extended K=${pairs.length} A/B session unstable after ${stabilityRetriesUsed} Quiet-CPU retries: ${extStability.reasons.join("; ")}`,
                  });
                  return;
                }
              }
            }

            comparison = batchComparison;
            extendedToK10 = batchExtended;
            phaseDiagnostics = aggregatePhaseDiagnostics(batchDiags);
            return;
          }
        },
        params.signal,
      );

      if (stage2Abort) {
        return makeResult({
          status: "aborted",
          failedStage: "ab_confirm",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          stage1Screen,
          stabilityRetriesUsed,
          summary: "Aborted during Stage 2 paired A/B",
        });
      }
      if (stage2EarlyFailure) {
        return stage2EarlyFailure;
      }
      if (!comparison) {
        return makeResult({
          status: "failed",
          failureType: "build_test_failure",
          failedStage: "ab_confirm",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          stage1Screen,
          stabilityRetriesUsed,
          summary: "Stage 2 paired A/B produced no comparison result",
        });
      }

      if (!comparison.accepted) {
        const failureType: FailureType =
          comparison.relativeDelta <= 0 ? "valid_regression" : "noise";
        return makeResult({
          status: "discarded",
          failureType,
          failedStage: "ab_confirm",
          integrity,
          diffHunkHash: integrity.diffHunkHash,
          stage1Screen,
          comparison,
          extendedToK10,
          stabilityRetriesUsed,
          phaseDiagnostics,
          peakRssBytes: maxPeakRssBytes,
          summary: comparison.reason,
        });
      }

      // -----------------------------------------------------------------------
      // Stage 6: Optional External Held-Out Verification (§4.5 & §5.4)
      // -----------------------------------------------------------------------
      const jumpThreshold =
        params.anomalousJumpThreshold ?? this.anomalousJumpThreshold;
      const isAnomalousJump = comparison.relativeDelta > jumpThreshold;
      const requiresVerifierAudit = isAnomalousJump || Boolean(params.forceHeldout);
      const hasHeldoutSource =
        params.heldoutConfig !== undefined || contract.heldoutConfigPath !== undefined;

      let heldoutResult: HeldoutVerificationResult | undefined;

      if ((isAnomalousJump || params.forceHeldout) && hasHeldoutSource) {
        emitStage("heldout", "Running external held-out seed verification");

        let resolvedHeldout: HeldoutConfig;
        try {
          resolvedHeldout =
            params.heldoutConfig ?? loadHeldoutConfig(contract.heldoutConfigPath!);
        } catch (err) {
          const msg = `Failed to load held-out config: ${err instanceof Error ? err.message : String(err)}`;
          return makeResult({
            status: "failed",
            failureType: "build_test_failure",
            failedStage: "heldout",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            stage1Screen,
            comparison,
            extendedToK10,
            stabilityRetriesUsed,
            requiresVerifierAudit,
            phaseDiagnostics,
            peakRssBytes: maxPeakRssBytes,
            heldout: {
              executed: false,
              passed: false,
              oracleOk: false,
              command: contract.evalCommand,
              reason: msg,
            },
            summary: msg,
          });
        }

        const heldoutCmd = buildHeldoutCommand(contract.evalCommand, resolvedHeldout);
        const heldoutEnv = resolvedHeldout.env
          ? { ...process.env, ...resolvedHeldout.env }
          : undefined;
        const heldoutPairsTarget = Math.max(
          1,
          resolvedHeldout.pairCount ?? (contract.metric.kind === "deterministic" ? 1 : 2),
        );
        const heldoutSchedule = generatePairedSchedule({
          pairCount: heldoutPairsTarget,
          seed:
            params.scheduleSeed !== undefined
              ? `${String(params.scheduleSeed)}:heldout`
              : undefined,
        });

        let heldoutAbort = false;
        let heldoutFailure: CandidateEvaluationResult | undefined;
        const heldoutPairs: PairedSample[] = [];
        let heldoutPeakRss: number | undefined;

        await this.lock.withMetricLock(
          contract.metric.kind,
          async () => {
            if (contract.metric.kind === "hardware_sensitive") {
              const warmA = await this.runCommand(heldoutCmd, {
                cwd: slotADir,
                env: heldoutEnv,
                timeoutMs: perTrialTimeoutMs,
                killGraceMs: this.killGraceMs,
                measureRss: false,
                useHighQos,
                signal: params.signal,
              });
              if (warmA.aborted) {
                heldoutAbort = true;
                return;
              }
              if (warmA.timedOut || warmA.exitCode !== 0) {
                const reason = summarizeCommandFailure("Incumbent slot-a held-out warmup", warmA);
                heldoutFailure = makeResult({
                  status: "failed",
                  failureType: "build_test_failure",
                  failedStage: "heldout",
                  integrity,
                  diffHunkHash: integrity.diffHunkHash,
                  stage1Screen,
                  comparison,
                  extendedToK10,
                  stabilityRetriesUsed,
                  heldout: {
                    executed: true,
                    passed: false,
                    oracleOk: false,
                    command: heldoutCmd,
                    reason,
                  },
                  requiresVerifierAudit,
                  phaseDiagnostics,
                  peakRssBytes: maxPeakRssBytes,
                  summary: reason,
                });
                return;
              }
              const warmB = await this.runCommand(heldoutCmd, {
                cwd: slotBDir,
                env: heldoutEnv,
                timeoutMs: perTrialTimeoutMs,
                killGraceMs: this.killGraceMs,
                measureRss: false,
                useHighQos,
                signal: params.signal,
              });
              if (warmB.aborted) {
                heldoutAbort = true;
                return;
              }
              if (warmB.timedOut || warmB.exitCode !== 0) {
                const reason = summarizeCommandFailure("Candidate slot-b held-out warmup", warmB);
                heldoutFailure = makeResult({
                  status: "rejected_cheat",
                  failedStage: "heldout",
                  integrity,
                  diffHunkHash: integrity.diffHunkHash,
                  stage1Screen,
                  comparison,
                  extendedToK10,
                  stabilityRetriesUsed,
                  heldout: {
                    executed: true,
                    passed: false,
                    oracleOk: false,
                    command: heldoutCmd,
                    reason,
                  },
                  requiresVerifierAudit,
                  phaseDiagnostics,
                  peakRssBytes: maxPeakRssBytes,
                  summary: `Held-out verification failed: ${reason}`,
                });
                return;
              }
            }

            let heldoutGoldenDigest = resolvedHeldout.goldenDigest;
            let heldoutGoldenValue = resolvedHeldout.goldenValue;

            for (let i = 0; i < heldoutSchedule.length; i += 1) {
              const order = heldoutSchedule[i]!;
              const outcome = await this.executeSinglePair({
                stage: "heldout",
                pairIndex: i,
                order,
                command: heldoutCmd,
                env: heldoutEnv,
                slotADir,
                slotBDir,
                contract,
                timeoutMs: perTrialTimeoutMs,
                useHighQos,
                goldenDigest: heldoutGoldenDigest,
                goldenValue: heldoutGoldenValue,
                signal: params.signal,
                emitTrial,
              });

              if (outcome.aborted) {
                heldoutAbort = true;
                return;
              }
              if (heldoutGoldenDigest === undefined && outcome.goldenDigestFromA !== undefined) {
                heldoutGoldenDigest = outcome.goldenDigestFromA;
              }
              if (heldoutGoldenValue === undefined && outcome.goldenValueFromA !== undefined) {
                heldoutGoldenValue = outcome.goldenValueFromA;
              }
              heldoutPeakRss = maxDefined(heldoutPeakRss, outcome.peakRssB);
              maxPeakRssBytes = maxDefined(maxPeakRssBytes, outcome.peakRssB);

              if (!outcome.ok || !outcome.sample) {
                const isIncumbentFailure = outcome.failureOwner === "incumbent";
                const isRssFailure = outcome.failedStatus === "discarded";
                const heldoutFailObj: HeldoutVerificationResult = {
                  executed: true,
                  passed: false,
                  oracleOk: isRssFailure,
                  command: heldoutCmd,
                  maxPeakRssBytes: heldoutPeakRss,
                  reason: outcome.reason ?? "Held-out verification failed",
                };
                if (isIncumbentFailure) {
                  heldoutFailure = makeResult({
                    status: "failed",
                    failureType: "build_test_failure",
                    failedStage: "heldout",
                    integrity,
                    diffHunkHash: integrity.diffHunkHash,
                    stage1Screen,
                    comparison,
                    extendedToK10,
                    stabilityRetriesUsed,
                    heldout: heldoutFailObj,
                    requiresVerifierAudit,
                    phaseDiagnostics,
                    peakRssBytes: maxPeakRssBytes,
                    summary: `Held-out incumbent failure: ${heldoutFailObj.reason}`,
                  });
                } else {
                  heldoutFailure = makeResult({
                    status: isRssFailure ? "discarded" : "rejected_cheat",
                    ...(isRssFailure ? { failureType: "valid_regression" as const } : {}),
                    failedStage: "heldout",
                    integrity,
                    diffHunkHash: integrity.diffHunkHash,
                    stage1Screen,
                    comparison,
                    extendedToK10,
                    stabilityRetriesUsed,
                    heldout: heldoutFailObj,
                    requiresVerifierAudit,
                    phaseDiagnostics,
                    peakRssBytes: maxPeakRssBytes,
                    summary: `Held-out verification failed: ${heldoutFailObj.reason}`,
                  });
                }
                return;
              }

              heldoutPairs.push(outcome.sample);
            }
          },
          params.signal,
        );

        if (heldoutAbort) {
          return makeResult({
            status: "aborted",
            failedStage: "heldout",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            stage1Screen,
            comparison,
            extendedToK10,
            stabilityRetriesUsed,
            requiresVerifierAudit,
            summary: "Aborted during held-out verification",
          });
        }
        if (heldoutFailure) {
          return heldoutFailure;
        }

        // Explicitly reject negative metrics on held-out pairs (prevents negative-metric
        // `relativeDelta: 0` bypass under `forceHeldout`).
        const hasNegativeA = heldoutPairs.some((p) => p.a < 0);
        const hasNegativeB = heldoutPairs.some((p) => p.b < 0);
        if (hasNegativeA || hasNegativeB) {
          const reason = hasNegativeB
            ? "Candidate produced negative metric value on held-out workload"
            : "Incumbent produced negative metric value on held-out workload";
          heldoutResult = {
            executed: true,
            passed: false,
            oracleOk: false,
            command: heldoutCmd,
            maxPeakRssBytes: heldoutPeakRss,
            reason,
          };
          return makeResult({
            status: hasNegativeB ? "rejected_cheat" : "failed",
            ...(hasNegativeB ? {} : { failureType: "build_test_failure" as const }),
            failedStage: "heldout",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            stage1Screen,
            comparison,
            extendedToK10,
            stabilityRetriesUsed,
            heldout: heldoutResult,
            requiresVerifierAudit,
            phaseDiagnostics,
            peakRssBytes: maxPeakRssBytes,
            summary: reason,
          });
        }

        const heldoutEval = evaluatePairedComparison(
          heldoutPairs,
          contract.metric.direction,
          this.comparisonOptions,
        );
        const heldoutDelta = heldoutEval.relativeDelta;
        const vanishedAnomalousGain = isAnomalousJump && heldoutDelta < 0.01;
        const regressedOnHeldout = heldoutDelta < -0.02;

        if (vanishedAnomalousGain || regressedOnHeldout) {
          const reason = vanishedAnomalousGain
            ? `Anomalous train gain (+${(comparison.relativeDelta * 100).toFixed(1)}%) did not generalize to held-out workload (${(heldoutDelta * 100).toFixed(1)}%)`
            : `Candidate regressed on held-out workload (${(heldoutDelta * 100).toFixed(1)}%)`;
          heldoutResult = {
            executed: true,
            passed: false,
            oracleOk: true,
            command: heldoutCmd,
            relativeDelta: heldoutDelta,
            medianA: heldoutEval.medianA,
            medianB: heldoutEval.medianB,
            maxPeakRssBytes: heldoutPeakRss,
            reason,
          };
          return makeResult({
            status: vanishedAnomalousGain ? "rejected_cheat" : "discarded",
            ...(vanishedAnomalousGain ? {} : { failureType: "valid_regression" as const }),
            failedStage: "heldout",
            integrity,
            diffHunkHash: integrity.diffHunkHash,
            stage1Screen,
            comparison,
            extendedToK10,
            stabilityRetriesUsed,
            heldout: heldoutResult,
            requiresVerifierAudit,
            phaseDiagnostics,
            peakRssBytes: maxPeakRssBytes,
            summary: reason,
          });
        }

        heldoutResult = {
          executed: true,
          passed: true,
          oracleOk: true,
          command: heldoutCmd,
          relativeDelta: heldoutDelta,
          medianA: heldoutEval.medianA,
          medianB: heldoutEval.medianB,
          maxPeakRssBytes: heldoutPeakRss,
          reason: `Held-out verification passed (${(heldoutDelta * 100).toFixed(2)}% delta, oracle ok)`,
        };
      }

      return makeResult({
        status: "kept",
        integrity,
        diffHunkHash: integrity.diffHunkHash,
        stage1Screen,
        comparison,
        extendedToK10,
        stabilityRetriesUsed,
        heldout: heldoutResult,
        requiresVerifierAudit,
        phaseDiagnostics,
        peakRssBytes: maxPeakRssBytes,
        summary: comparison.reason,
      });
    } catch (err) {
      if (isAbortError(err, params.signal)) {
        return makeResult({
          status: "aborted",
          summary: "Evaluation aborted",
        });
      }
      throw err;
    }
  }

  private async executeSinglePair(args: {
    readonly stage: Exclude<TrialStage, "calibration">;
    readonly pairIndex: number;
    readonly order: PairOrder;
    readonly command: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly slotADir: string;
    readonly slotBDir: string;
    readonly contract: EvalContract;
    readonly timeoutMs: number;
    readonly useHighQos: boolean;
    readonly goldenDigest?: string;
    readonly goldenValue?: unknown;
    readonly signal?: AbortSignal;
    readonly emitTrial: (record: EvalTrialRecord) => void;
  }): Promise<ExecutedPairOutcome> {
    const runSlot = (cwd: string): Promise<IsolatedCommandResult> =>
      this.runCommand(args.command, {
        cwd,
        env: args.env,
        timeoutMs: args.timeoutMs,
        killGraceMs: this.killGraceMs,
        measureRss: this.measureRss,
        useHighQos: args.useHighQos,
        signal: args.signal,
      });

    let runA: IsolatedCommandResult;
    let runB: IsolatedCommandResult;

    if (args.order === "AB") {
      runA = await runSlot(args.slotADir);
      if (runA.aborted) return { ok: false, aborted: true };
      runB = await runSlot(args.slotBDir);
      if (runB.aborted) return { ok: false, aborted: true };
    } else {
      runB = await runSlot(args.slotBDir);
      if (runB.aborted) return { ok: false, aborted: true };
      runA = await runSlot(args.slotADir);
      if (runA.aborted) return { ok: false, aborted: true };
    }

    const combinedDurationMs = Math.round(runA.wallClockMs + runB.wallClockMs);
    const rssB = runB.peakRssBytes ?? null;

    if (runA.timedOut || runA.exitCode !== 0) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA: null,
        metricB: null,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "incumbent",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: summarizeCommandFailure(`Incumbent slot-a (${args.stage}#${args.pairIndex})`, runA),
        peakRssB: runB.peakRssBytes,
      };
    }

    if (runB.timedOut || runB.exitCode !== 0) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA: null,
        metricB: null,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "candidate",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: summarizeCommandFailure(`Candidate slot-b (${args.stage}#${args.pairIndex})`, runB),
        peakRssB: runB.peakRssBytes,
      };
    }

    let metricA: number;
    try {
      metricA = extractMetric(
        runA.stdout,
        runA.stderr,
        runA.wallClockMs,
        args.contract.metric,
      );
    } catch (err) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA: null,
        metricB: null,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "incumbent",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: `Incumbent metric extraction failed (${args.stage}#${args.pairIndex}): ${err instanceof Error ? err.message : String(err)}`,
        peakRssB: runB.peakRssBytes,
      };
    }

    let metricB: number;
    try {
      metricB = extractMetric(
        runB.stdout,
        runB.stderr,
        runB.wallClockMs,
        args.contract.metric,
      );
    } catch (err) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA,
        metricB: null,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "candidate",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: `Candidate metric extraction failed (${args.stage}#${args.pairIndex}): ${err instanceof Error ? err.message : String(err)}`,
        peakRssB: runB.peakRssBytes,
      };
    }

    // Paired log-ratio metrics must be non-negative across all stages (screen, ab_confirm, heldout).
    if (metricA < 0) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA,
        metricB,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "incumbent",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: `Incumbent slot-a produced negative metric (${metricA}) at ${args.stage}#${args.pairIndex}`,
        peakRssB: runB.peakRssBytes,
      };
    }
    if (metricB < 0) {
      args.emitTrial({
        stage: args.stage,
        pairIndex: args.pairIndex,
        execOrder: args.order,
        metricA,
        metricB,
        rssBBytes: rssB,
        oracleOk: false,
        durationMs: combinedDurationMs,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        failureOwner: "candidate",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: `Candidate slot-b produced negative metric (${metricB}) at ${args.stage}#${args.pairIndex}`,
        peakRssB: runB.peakRssBytes,
      };
    }

    // Derive live golden oracle baseline from incumbent slot-a when not explicitly supplied.
    let goldenDigest = args.goldenDigest;
    let goldenValue = args.goldenValue;
    let goldenDigestFromA: string | undefined;
    let goldenValueFromA: unknown;

    if (args.contract.oracle.mode !== "tests-only") {
      const needDigestFromA =
        args.contract.oracle.mode === "exact-hash" && goldenDigest === undefined;
      const needValueFromA =
        args.contract.oracle.mode === "numeric-tol" && goldenValue === undefined;
      if (needDigestFromA || needValueFromA) {
        const payloadA = extractOraclePayload(runA.stdout);
        const fatalParseError =
          payloadA.parseError !== undefined &&
          !(args.contract.oracle.mode === "exact-hash" && payloadA.explicitHash !== undefined);
        if (fatalParseError) {
          args.emitTrial({
            stage: args.stage,
            pairIndex: args.pairIndex,
            execOrder: args.order,
            metricA,
            metricB,
            rssBBytes: rssB,
            oracleOk: false,
            durationMs: combinedDurationMs,
            createdAt: new Date().toISOString(),
          });
          return {
            ok: false,
            failureOwner: "incumbent",
            failedStatus: "failed",
            failureType: "build_test_failure",
            reason: `Incumbent slot-a oracle payload invalid (${args.stage}#${args.pairIndex}): ${payloadA.parseError}`,
            peakRssB: runB.peakRssBytes,
          };
        }

        if (needDigestFromA) {
          goldenDigest = payloadA.digest;
          goldenDigestFromA = payloadA.digest;
        }
        if (needValueFromA) {
          const selfCheckA = verifyOracle({
            spec: args.contract.oracle,
            exitCode: runA.exitCode,
            stdout: runA.stdout,
            stderr: runA.stderr,
            goldenValue: payloadA.value,
          });
          if (!selfCheckA.ok) {
            args.emitTrial({
              stage: args.stage,
              pairIndex: args.pairIndex,
              execOrder: args.order,
              metricA,
              metricB,
              rssBBytes: rssB,
              oracleOk: false,
              durationMs: combinedDurationMs,
              createdAt: new Date().toISOString(),
            });
            return {
              ok: false,
              failureOwner: "incumbent",
              failedStatus: "failed",
              failureType: "build_test_failure",
              reason: `Incumbent slot-a numeric oracle invalid (${args.stage}#${args.pairIndex}): ${selfCheckA.reason}`,
              peakRssB: runB.peakRssBytes,
            };
          }
          goldenValue = payloadA.value;
          goldenValueFromA = payloadA.value;
        }
      }
    }

    const oracle = verifyOracle({
      spec: args.contract.oracle,
      exitCode: runB.exitCode,
      stdout: runB.stdout,
      stderr: runB.stderr,
      goldenDigest,
      goldenValue,
    });

    args.emitTrial({
      stage: args.stage,
      pairIndex: args.pairIndex,
      execOrder: args.order,
      metricA,
      metricB,
      rssBBytes: rssB,
      oracleOk: oracle.ok,
      durationMs: combinedDurationMs,
      createdAt: new Date().toISOString(),
    });

    if (!oracle.ok) {
      return {
        ok: false,
        failureOwner: "candidate",
        failedStatus: "failed",
        failureType: "build_test_failure",
        reason: `Oracle verification failed (${args.stage}#${args.pairIndex}): ${oracle.reason}`,
        peakRssB: runB.peakRssBytes,
        goldenDigestFromA,
        goldenValueFromA,
      };
    }

    const maxRss = args.contract.guardrails.maxRssBytes;
    if (
      maxRss !== undefined &&
      runB.peakRssBytes !== undefined &&
      runB.peakRssBytes > maxRss
    ) {
      return {
        ok: false,
        failureOwner: "candidate",
        failedStatus: "discarded",
        failureType: "valid_regression",
        reason: `Peak RSS (${runB.peakRssBytes} B) exceeded guardrail maxRssBytes (${maxRss} B)`,
        peakRssB: runB.peakRssBytes,
        goldenDigestFromA,
        goldenValueFromA,
      };
    }

    return {
      ok: true,
      sample: { a: metricA, b: metricB },
      phaseDiagB: extractPhaseDiagnostics(runB.stdout),
      peakRssB: runB.peakRssBytes,
      goldenDigestFromA,
      goldenValueFromA,
    };
  }
}
