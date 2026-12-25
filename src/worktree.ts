import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { EvalContract } from "./types.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Constants & Shared Types
// ---------------------------------------------------------------------------

export const DEFAULT_GIT_MAX_BUFFER = 32 * 1024 * 1024;
export const DEFAULT_GIT_EXCLUDE_ENTRY = ".pi/sherpa/";

export const DEFAULT_CACHE_ALLOWLIST: readonly string[] = Object.freeze([
  "node_modules",
  ".venv",
  "venv",
]);

export const LOCKFILE_NAMES: readonly string[] = Object.freeze([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.sum",
  "uv.lock",
  "poetry.lock",
]);

const LOCKFILE_NAME_SET = new Set<string>(LOCKFILE_NAMES);
const LOCKFILE_NAME_LOWER_SET = new Set<string>(
  LOCKFILE_NAMES.map((n) => n.toLowerCase()),
);

export const DEPENDENCY_MANIFEST_AND_LOCKFILE_NAMES: ReadonlySet<string> =
  new Set([
    ...LOCKFILE_NAMES,
    "package.json",
    "npm-shrinkwrap.json",
    "pnpm-workspace.yaml",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "requirements.txt",
    "requirements-dev.txt",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    "Pipfile.lock",
    "Gemfile",
    "Gemfile.lock",
    "composer.json",
    "composer.lock",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "gradle.lockfile",
  ]);

const DEPENDENCY_MANIFEST_LOWER_SET = new Set<string>(
  Array.from(DEPENDENCY_MANIFEST_AND_LOCKFILE_NAMES, (n) => n.toLowerCase()),
);

/** Directories that represent compiled/incremental build output and are NEVER allowlisted. */
const COMPILED_ARTIFACT_DIR_NAMES = new Set<string>([
  "dist",
  "build",
  "__pycache__",
  ".cache",
]);

const TERMINAL_TROOP_STATUSES = new Set<string>([
  "completed",
  "failed",
  "aborted",
  "stopped",
  "cancelled",
  "canceled",
]);

const VALID_REF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const IN_PROGRESS_GIT_SENTINELS: ReadonlyArray<{
  readonly gitPath: string;
  readonly label: string;
}> = [
  { gitPath: "MERGE_HEAD", label: "merge" },
  { gitPath: "CHERRY_PICK_HEAD", label: "cherry-pick" },
  { gitPath: "REVERT_HEAD", label: "revert" },
  { gitPath: "REBASE_HEAD", label: "rebase" },
  { gitPath: "rebase-merge", label: "rebase" },
  { gitPath: "rebase-apply", label: "rebase" },
];

export interface GitExecOptions {
  readonly allowFailure?: boolean;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export interface GitExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface HeadInfo {
  readonly sha: string;
  readonly branch: string | undefined;
  readonly detached: boolean;
  readonly repoRoot: string;
  readonly isClean: boolean;
}

export interface ActiveTroopRunInfo {
  readonly runId?: string;
  readonly status: string;
  readonly source: "sqlite" | "json" | "lock";
  readonly path: string;
}

export type WorktreeSlotId = "a" | "b";

export interface WorktreeSlotPoolOptions {
  readonly defaultCacheAllowlist?: readonly string[];
}

export interface PreparedSlots {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly slotA: string;
  readonly slotB: string;
  readonly incumbentDir: string;
  readonly candidateDir: string;
}

export interface ResetSlotOptions {
  readonly cacheAllowlist?: readonly string[];
  readonly forceCleanDeps?: boolean;
}

export interface ResetSlotResult {
  readonly slot: WorktreeSlotId;
  readonly slotDir: string;
  readonly previousHeadSha: string | null;
  readonly targetSha: string;
  readonly lockfileHash: string;
  readonly lockfileChanged: boolean;
  readonly depsInvalidated: boolean;
  readonly preservedAllowlist: readonly string[];
  readonly removedArtifacts: readonly string[];
  readonly touchedFiles: readonly string[];
}

export type DiffIntegrityViolationKind =
  | "empty_diff"
  | "locked_path"
  | "locked_file_hash"
  | "out_of_scope"
  | "dependency_change"
  | "unsafe_entry";

export interface DiffIntegrityViolation {
  readonly kind: DiffIntegrityViolationKind;
  readonly path?: string;
  readonly message: string;
}

export interface DiffIntegrityResult {
  readonly ok: boolean;
  readonly baseSha: string;
  readonly changedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly violations: readonly DiffIntegrityViolation[];
  readonly diffHunkHash?: string;
  readonly summary: string;
}

export interface CommitSlotCandidateOptions {
  readonly excludePaths?: readonly string[];
}

export interface CommitSlotCandidateResult {
  readonly commitSha: string;
  readonly createdCommit: boolean;
}

export interface CheckpointRefInfo {
  readonly ref: string;
  readonly attemptId: string;
  readonly sha: string;
}

export interface PinCheckpointRefOptions {
  readonly keepTopK?: number;
  readonly keepAttemptIds?: readonly (number | string)[];
}

export interface PinCheckpointRefResult {
  readonly ref: string;
  readonly sha: string;
  readonly prunedRefs: readonly string[];
}

export interface PruneCheckpointRefsOptions {
  readonly keepTopK: number;
  readonly keepAttemptIds?: readonly (number | string)[];
}

export type LandStrategy = "ff" | "merge" | "branch";

export interface LandWinnerOptions {
  readonly runId: string;
  readonly targetSha: string;
  readonly fallbackBranchName?: string;
  readonly keepBench?: boolean;
  readonly ephemeralHarnessPath?: string;
  readonly benchSlug?: string;
  readonly benchDestPath?: string;
}

export interface LandWinnerResult {
  readonly ok: boolean;
  readonly strategyUsed?: LandStrategy;
  readonly preApplyHeadSha?: string;
  readonly landedSha?: string;
  readonly targetBranch?: string;
  readonly fallbackBranch?: string;
  readonly fallbackReason?: string;
  readonly keptBenchPath?: string;
  readonly error?: string;
}

export interface LandingRecord {
  readonly preApplyHeadSha?: string | null;
  readonly landedSha?: string | null;
  readonly targetBranch?: string | null;
  readonly strategyUsed?: LandStrategy;
  readonly undoneAt?: string | null;
}

export type UndoRefusalReason =
  | "already_undone"
  | "not_landed"
  | "detached_head"
  | "wrong_branch"
  | "stacked_commits"
  | "dirty_working_tree"
  | "unreachable_pre_sha"
  | "reset_failed";

export interface UndoLandingResult {
  readonly ok: boolean;
  readonly revertedFromSha?: string;
  readonly restoredHeadSha?: string;
  readonly branchName?: string;
  readonly undoneAt?: string;
  readonly refusalReason?: UndoRefusalReason;
  readonly manualRevertCommand?: string;
  readonly error?: string;
}

// ---------------------------------------------------------------------------
// 1. Git Environment, Low-Level Git & Repo Safety Helpers
// ---------------------------------------------------------------------------

/**
 * Returns a copy of `baseEnv` with Git hook/worktree override variables
 * stripped and interactive terminal prompts disabled.
 */
export function buildCleanGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_PREFIX;
  delete env.GIT_SUPER_PREFIX;
  delete env.GIT_NAMESPACE;
  delete env.GIT_QUARANTINE_PATH;
  delete env.GIT_SHALLOW_FILE;
  delete env.GIT_IMPLICIT_WORK_TREE;
  return env;
}

export async function gitExec(
  cwd: string,
  args: readonly string[],
  opts?: GitExecOptions,
): Promise<GitExecResult> {
  const env = buildCleanGitEnv(
    opts?.env ? { ...process.env, ...opts.env } : process.env,
  );
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      signal: opts?.signal,
      env,
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const execErr = err as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    const stdout =
      typeof execErr.stdout === "string"
        ? execErr.stdout
        : execErr.stdout
          ? execErr.stdout.toString("utf8")
          : "";
    const stderr =
      typeof execErr.stderr === "string"
        ? execErr.stderr
        : execErr.stderr
          ? execErr.stderr.toString("utf8")
          : (execErr.message ?? "");
    if (opts?.allowFailure) {
      return { code: exitCode, stdout, stderr };
    }
    throw new Error(
      `git ${args.join(" ")} failed (code ${exitCode}): ${stderr.trim() || stdout.trim() || execErr.message}`,
    );
  }
}

export function normalizePosixRelPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}

function isWithinDirectory(candidatePath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function canonicalKey(p: string): string {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function assertValidRefSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !VALID_REF_SEGMENT_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid ${label} "${value}": must match ${VALID_REF_SEGMENT_RE.source} without ".." or ".lock"`,
    );
  }
  return trimmed;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function resolveFallbackIdentityArgs(cwd: string): Promise<string[]> {
  const args: string[] = [];
  const hasNameEnv = Boolean(
    process.env.GIT_AUTHOR_NAME?.trim() &&
      process.env.GIT_COMMITTER_NAME?.trim(),
  );
  const hasEmailEnv = Boolean(
    process.env.GIT_AUTHOR_EMAIL?.trim() &&
      process.env.GIT_COMMITTER_EMAIL?.trim(),
  );

  if (!hasNameEnv) {
    const nameRes = await gitExec(cwd, ["config", "--get", "user.name"], {
      allowFailure: true,
    });
    if (nameRes.code !== 0 || !nameRes.stdout.trim()) {
      args.push("-c", "user.name=pi-sherpa");
    }
  }
  if (!hasEmailEnv) {
    const emailRes = await gitExec(cwd, ["config", "--get", "user.email"], {
      allowFailure: true,
    });
    if (emailRes.code !== 0 || !emailRes.stdout.trim()) {
      args.push("-c", "user.email=pi-sherpa@local");
    }
  }
  return args;
}

async function isRepoCaseInsensitive(cwd: string): Promise<boolean> {
  const res = await gitExec(cwd, ["config", "--bool", "core.ignorecase"], {
    allowFailure: true,
  });
  return res.code === 0 && res.stdout.trim().toLowerCase() === "true";
}

async function resolveCommitSha(cwd: string, refOrSha: string): Promise<string> {
  const trimmed = refOrSha.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid commit ref "${refOrSha}"`);
  }
  const res = await gitExec(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`],
    { allowFailure: true },
  );
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(
      `Could not resolve commit "${trimmed}": ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout.trim();
}

async function resolveRefOptional(
  cwd: string,
  ref: string,
): Promise<string | null> {
  const res = await gitExec(cwd, ["rev-parse", "--verify", "--quiet", ref], {
    allowFailure: true,
  });
  return res.code === 0 && res.stdout.trim().length > 0
    ? res.stdout.trim()
    : null;
}

async function getCurrentBranch(repoRoot: string): Promise<string | undefined> {
  const res = await gitExec(
    repoRoot,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    { allowFailure: true },
  );
  if (res.code !== 0) return undefined;
  const name = res.stdout.trim();
  return name.length > 0 ? name : undefined;
}

interface PorcelainEntry {
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly path: string;
  readonly origPath?: string;
}

function parseStatusPorcelainZ(output: string): PorcelainEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const indexStatus = token[0]!;
    const worktreeStatus = token[1]!;
    const filePath = token.slice(3);
    let origPath: string | undefined;
    if (indexStatus === "R" || indexStatus === "C") {
      origPath = tokens[i++];
    }
    entries.push({
      indexStatus,
      worktreeStatus,
      path: normalizePosixRelPath(filePath),
      ...(origPath !== undefined
        ? { origPath: normalizePosixRelPath(origPath) }
        : {}),
    });
  }
  return entries;
}

interface TrackedWorkingTreeState {
  readonly stagedFiles: string[];
  readonly unstagedFiles: string[];
  readonly allDirtyFiles: string[];
}

async function inspectTrackedWorkingTreeState(
  repoRoot: string,
): Promise<TrackedWorkingTreeState> {
  const res = await gitExec(repoRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uno",
  ]);
  const entries = parseStatusPorcelainZ(res.stdout);
  const stagedSet = new Set<string>();
  const unstagedSet = new Set<string>();
  const allSet = new Set<string>();

  for (const entry of entries) {
    if (entry.indexStatus === "?" || entry.indexStatus === "!") continue;
    const paths = entry.origPath ? [entry.origPath, entry.path] : [entry.path];
    for (const p of paths) {
      if (!p) continue;
      allSet.add(p);
      if (entry.indexStatus !== " " || entry.worktreeStatus === "A") {
        stagedSet.add(p);
      }
      if (entry.worktreeStatus !== " ") {
        unstagedSet.add(p);
      }
    }
  }

  return {
    stagedFiles: [...stagedSet],
    unstagedFiles: [...unstagedSet],
    allDirtyFiles: [...allSet],
  };
}

async function inspectUntrackedNonInternalFiles(
  repoRoot: string,
): Promise<string[]> {
  const res = await gitExec(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (!res.stdout) return [];
  const files: string[] = [];
  for (const raw of res.stdout.split("\0")) {
    if (!raw) continue;
    const norm = normalizePosixRelPath(raw);
    if (!norm) continue;
    if (
      norm === ".pi/sherpa" ||
      norm.startsWith(".pi/sherpa/") ||
      norm === ".pi/troop" ||
      norm.startsWith(".pi/troop/")
    ) {
      continue;
    }
    files.push(norm);
  }
  return files;
}

async function detectInProgressGitOperation(
  repoRoot: string,
): Promise<string | undefined> {
  const args: string[] = [];
  for (const sentinel of IN_PROGRESS_GIT_SENTINELS) {
    args.push("--git-path", sentinel.gitPath);
  }
  const res = await gitExec(repoRoot, ["rev-parse", ...args], {
    allowFailure: true,
  });
  if (res.code !== 0) return undefined;
  const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  for (
    let i = 0;
    i < IN_PROGRESS_GIT_SENTINELS.length && i < lines.length;
    i++
  ) {
    const resolved = path.resolve(repoRoot, lines[i]!);
    if (await pathExists(resolved)) {
      return IN_PROGRESS_GIT_SENTINELS[i]!.label;
    }
  }
  return undefined;
}

async function abortLingeringGitOperations(wtPath: string): Promise<void> {
  const gitDirRes = await gitExec(wtPath, ["rev-parse", "--git-dir"], {
    allowFailure: true,
  });
  if (gitDirRes.code !== 0) return;
  const gitDir = path.resolve(wtPath, gitDirRes.stdout.trim());

  const rebaseApplyDir = path.join(gitDir, "rebase-apply");
  const rebaseMergeDir = path.join(gitDir, "rebase-merge");
  if (await pathExists(path.join(rebaseApplyDir, "applying"))) {
    await gitExec(wtPath, ["am", "--abort"], { allowFailure: true });
  }
  if (
    (await pathExists(rebaseMergeDir)) ||
    (await pathExists(rebaseApplyDir))
  ) {
    await gitExec(wtPath, ["rebase", "--abort"], { allowFailure: true });
    await fs.rm(rebaseMergeDir, { recursive: true, force: true });
    await fs.rm(rebaseApplyDir, { recursive: true, force: true });
  }
  if (await pathExists(path.join(gitDir, "MERGE_HEAD"))) {
    await gitExec(wtPath, ["merge", "--abort"], { allowFailure: true });
    await gitExec(wtPath, ["reset", "--merge"], { allowFailure: true });
    await fs.rm(path.join(gitDir, "MERGE_HEAD"), { force: true });
    await fs.rm(path.join(gitDir, "MERGE_MSG"), { force: true });
    await fs.rm(path.join(gitDir, "MERGE_MODE"), { force: true });
  }
  if (await pathExists(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
    await gitExec(wtPath, ["cherry-pick", "--abort"], { allowFailure: true });
    await fs.rm(path.join(gitDir, "CHERRY_PICK_HEAD"), { force: true });
  }
  if (await pathExists(path.join(gitDir, "REVERT_HEAD"))) {
    await gitExec(wtPath, ["revert", "--abort"], { allowFailure: true });
    await fs.rm(path.join(gitDir, "REVERT_HEAD"), { force: true });
  }
  await fs.rm(path.join(gitDir, "SQUASH_MSG"), { force: true });
}

/**
 * Resolves the canonical repository root containing `cwd`.
 */
export async function resolveRepoRoot(cwd: string): Promise<string> {
  const resolvedCwd = path.resolve(cwd);
  const topRaw = (
    await gitExec(resolvedCwd, ["rev-parse", "--show-toplevel"])
  ).stdout.trim();
  return fs.realpath(topRaw);
}

/**
 * Reads current HEAD SHA, branch name (or detached state), canonical repo root,
 * and working tree cleanliness.
 */
export async function getHeadInfo(repoRoot: string): Promise<HeadInfo> {
  const canonicalRoot = await fs.realpath(path.resolve(repoRoot));
  const sha = await resolveCommitSha(canonicalRoot, "HEAD");
  const branch = await getCurrentBranch(canonicalRoot);
  const dirty = await inspectTrackedWorkingTreeState(canonicalRoot);
  return {
    sha,
    branch,
    detached: branch === undefined,
    repoRoot: canonicalRoot,
    isClean: dirty.allDirtyFiles.length === 0,
  };
}

/**
 * Idempotently appends `entry` (default `.pi/sherpa/`) to `.git/info/exclude`.
 */
export async function ensureGitExclude(
  repoRoot: string,
  entry: string = DEFAULT_GIT_EXCLUDE_ENTRY,
): Promise<string> {
  const normalizedEntry = entry.trim();
  if (!normalizedEntry || /[\r\n\0]/.test(normalizedEntry)) {
    throw new Error(`Invalid git exclude entry "${entry}"`);
  }

  const excludeRaw = (
    await gitExec(repoRoot, ["rev-parse", "--git-path", "info/exclude"])
  ).stdout.trim();
  const excludePath = path.resolve(repoRoot, excludeRaw);
  await fs.mkdir(path.dirname(excludePath), { recursive: true });

  let content = "";
  try {
    content = await fs.readFile(excludePath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const hasEntry = content
    .split(/\r?\n/)
    .some((line) => line.trim() === normalizedEntry);
  if (!hasEntry) {
    const prefix = content.length === 0 || content.endsWith("\n") ? "" : "\n";
    await fs.writeFile(
      excludePath,
      `${content}${prefix}${normalizedEntry}\n`,
      "utf8",
    );
  }
  return excludePath;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function inspectTroopSqliteForActiveRun(
  dbPath: string,
  fallbackRunId: string,
): ActiveTroopRunInfo | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
    const rows = db.prepare("SELECT id, status FROM runs").all() as Array<{
      id?: unknown;
      status?: unknown;
    }>;
    for (const row of rows) {
      const status = typeof row.status === "string" ? row.status.trim() : "";
      if (!status) continue;
      if (!TERMINAL_TROOP_STATUSES.has(status.toLowerCase())) {
        return {
          runId:
            typeof row.id === "string" && row.id.trim()
              ? row.id.trim()
              : fallbackRunId,
          status,
          source: "sqlite",
          path: dbPath,
        };
      }
    }
    return null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/SQLITE_BUSY|database is locked/i.test(msg)) {
      return {
        runId: fallbackRunId,
        status: "locked",
        source: "sqlite",
        path: dbPath,
      };
    }
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

async function inspectTroopJsonForActiveRun(
  jsonPath: string,
  fallbackRunId?: string,
): Promise<ActiveTroopRunInfo | null> {
  try {
    const raw = await fs.readFile(jsonPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (typeof parsed.status === "string" && parsed.status.trim()) {
      const status = parsed.status.trim();
      if (!TERMINAL_TROOP_STATUSES.has(status.toLowerCase())) {
        const runId =
          typeof parsed.id === "string"
            ? parsed.id
            : typeof parsed.runId === "string"
              ? parsed.runId
              : fallbackRunId;
        return {
          ...(runId ? { runId } : {}),
          status,
          source: "json",
          path: jsonPath,
        };
      }
      return null;
    }
    if (parsed.active === true) {
      const runId =
        typeof parsed.runId === "string"
          ? parsed.runId
          : typeof parsed.id === "string"
            ? parsed.id
            : fallbackRunId;
      return {
        ...(runId ? { runId } : {}),
        status: "active",
        source: "json",
        path: jsonPath,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function inspectTroopLockFile(
  lockPath: string,
): Promise<ActiveTroopRunInfo | null> {
  if (!(await pathExists(lockPath))) return null;
  try {
    const raw = (await fs.readFile(lockPath, "utf8")).trim();
    if (!raw) {
      return { status: "locked", source: "lock", path: lockPath };
    }
    if (/^\d+$/.test(raw)) {
      const pid = Number.parseInt(raw, 10);
      return isPidAlive(pid)
        ? { status: "locked", source: "lock", path: lockPath }
        : null;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.pid === "number") {
        if (!isPidAlive(parsed.pid)) return null;
      }
      const runId =
        typeof parsed.runId === "string" ? parsed.runId : undefined;
      return {
        ...(runId ? { runId } : {}),
        status: "locked",
        source: "lock",
        path: lockPath,
      };
    } catch {
      return { status: "locked", source: "lock", path: lockPath };
    }
  } catch {
    return null;
  }
}

/**
 * Inspects `<repoRoot>/.pi/troop/` and returns details of any active (non-terminal)
 * `pi-troop` wave, or `null` when none is active.
 */
export async function findActiveTroopRun(
  repoRoot: string,
): Promise<ActiveTroopRunInfo | null> {
  const troopDir = path.join(path.resolve(repoRoot), ".pi", "troop");
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(troopDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  // Check top-level lock / active marker files (explicitly ignoring memory.json / dry-run-plan.json).
  for (const lockName of ["active.lock", ".lock"]) {
    const lockInfo = await inspectTroopLockFile(path.join(troopDir, lockName));
    if (lockInfo) return lockInfo;
  }
  const activeJsonPath = path.join(troopDir, "active.json");
  if (await pathExists(activeJsonPath)) {
    const activeJson = await inspectTroopJsonForActiveRun(activeJsonPath);
    if (activeJson) return activeJson;
  }

  // Check per-run directories: `.pi/troop/<runId>/state.sqlite` (primary pi-troop format)
  // and `.pi/troop/<runId>/{state,run}.json` fallbacks.
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const runDir = path.join(troopDir, dirent.name);
    const dbPath = path.join(runDir, "state.sqlite");
    if (await pathExists(dbPath)) {
      const activeSqlite = inspectTroopSqliteForActiveRun(dbPath, dirent.name);
      if (activeSqlite) return activeSqlite;
    }
    for (const jsonName of ["state.json", "run.json"]) {
      const jsonPath = path.join(runDir, jsonName);
      if (await pathExists(jsonPath)) {
        const activeJson = await inspectTroopJsonForActiveRun(
          jsonPath,
          dirent.name,
        );
        if (activeJson) return activeJson;
      }
    }
  }

  return null;
}

/**
 * Checks `.pi/troop/` for an active wave to enforce mutual exclusion per RFC-001 §3.3.
 */
export async function hasActiveTroopRun(repoRoot: string): Promise<boolean> {
  return (await findActiveTroopRun(repoRoot)) !== null;
}

// ---------------------------------------------------------------------------
// 2. Two Equal-Length Warm Worktree Slots & Allowlist Cache Hygiene (§4.1)
// ---------------------------------------------------------------------------

function isCompiledArtifactFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower === ".tsbuildinfo" ||
    lower.endsWith(".tsbuildinfo") ||
    lower.endsWith(".pyc") ||
    lower.endsWith(".sqlite-wal") ||
    lower.endsWith(".sqlite-shm")
  );
}

function isCompiledArtifactDirName(dirName: string): boolean {
  return COMPILED_ARTIFACT_DIR_NAMES.has(dirName.toLowerCase());
}

function sanitizeAllowlistEntries(
  entries: readonly string[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const raw of entries) {
    const norm = normalizePosixRelPath(raw.trim());
    if (!norm) continue;
    if (
      norm.startsWith("/") ||
      norm.includes("\0") ||
      /[*?[\]]/.test(norm)
    ) {
      continue;
    }
    const segments = norm.split("/");
    if (
      segments.some(
        (seg) =>
          !seg ||
          seg === "." ||
          seg === ".." ||
          seg === ".git" ||
          isCompiledArtifactDirName(seg),
      )
    ) {
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      result.push(norm);
    }
  }

  return result;
}

async function listTrackedFiles(cwd: string): Promise<string[]> {
  const res = await gitExec(cwd, ["ls-files", "-z"], { allowFailure: true });
  if (res.code !== 0 || !res.stdout) return [];
  const files: string[] = [];
  for (const raw of res.stdout.split("\0")) {
    if (!raw) continue;
    const norm = normalizePosixRelPath(raw);
    if (norm) files.push(norm);
  }
  return files;
}

function hasIgnoredLockfileParent(relPath: string): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const lower = segments[i]!.toLowerCase();
    if (
      lower === "node_modules" ||
      lower === ".venv" ||
      lower === "venv" ||
      lower === ".git" ||
      lower === ".pi"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes a combined SHA-256 hash over all lockfiles present in `cwd`
 * (tracked anywhere outside dep/internal dirs, plus root-level lockfiles).
 */
export async function computeLockfileHash(
  cwd: string,
  caseInsensitive = false,
): Promise<string> {
  const canonicalCwd = canonicalKey(cwd);
  const tracked = await listTrackedFiles(canonicalCwd);
  const candidateSet = new Set<string>();

  for (const file of tracked) {
    if (hasIgnoredLockfileParent(file)) continue;
    const base = path.posix.basename(file);
    const match = caseInsensitive
      ? LOCKFILE_NAME_LOWER_SET.has(base.toLowerCase())
      : LOCKFILE_NAME_SET.has(base);
    if (match) {
      candidateSet.add(file);
    }
  }

  for (const name of LOCKFILE_NAMES) {
    if (await pathExists(path.join(canonicalCwd, name))) {
      candidateSet.add(name);
    }
  }

  const sorted = [...candidateSet].sort();
  const hasher = createHash("sha256");

  for (const rel of sorted) {
    const full = path.resolve(canonicalCwd, rel);
    if (!isWithinDirectory(full, canonicalCwd)) continue;
    try {
      const st = await fs.lstat(full);
      if (st.isFile()) {
        const bytes = await fs.readFile(full);
        hasher.update(`${rel}\0file\0${sha256Hex(bytes)}\n`);
      } else if (st.isSymbolicLink()) {
        const link = await fs.readlink(full);
        hasher.update(`${rel}\0symlink\0${link}\n`);
      }
    } catch {
      // File may have been deleted; omit.
    }
  }

  return hasher.digest("hex");
}

function parseGitCleanRemovedPaths(stdout: string): string[] {
  const removed: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("Removing ")) continue;
    const rawPath = trimmed.slice("Removing ".length).trim();
    if (!rawPath) continue;
    const norm = normalizePosixRelPath(rawPath);
    if (norm) removed.push(norm);
  }
  return removed;
}

function isCompiledArtifactPath(relPath: string): boolean {
  const norm = normalizePosixRelPath(relPath);
  if (!norm) return false;
  const segments = norm.split("/");
  const base = segments[segments.length - 1]!;
  if (isCompiledArtifactFileName(base)) return true;
  return segments.some((seg) => isCompiledArtifactDirName(seg));
}

async function cleanNestedCachesInAllowlistedDir(
  slotDir: string,
  allowRelPath: string,
  removedArtifacts: Set<string>,
): Promise<void> {
  const allowFull = path.resolve(slotDir, allowRelPath);
  if (!isWithinDirectory(allowFull, slotDir)) return;

  let rootStat: fsSync.Stats;
  try {
    rootStat = await fs.lstat(allowFull);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

  const walkNested = async (
    dirFull: string,
    dirRel: string,
    depth: number,
  ): Promise<void> => {
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(dirFull, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      if (!dirent.isDirectory()) continue;
      const childFull = path.join(dirFull, dirent.name);
      const childRel = `${dirRel}/${dirent.name}`;
      if (dirent.name === ".cache") {
        await fs.rm(childFull, { recursive: true, force: true });
        removedArtifacts.add(childRel);
        continue;
      }
      // Scan up to depth 2 inside dep dirs (handles `node_modules/.cache`,
      // `node_modules/<pkg>/.cache`, and `node_modules/@scope/<pkg>/.cache`).
      if (depth < 2) {
        await walkNested(childFull, childRel, depth + 1);
      }
    }
  };

  await walkNested(allowFull, allowRelPath, 0);
}

async function sweepCompiledArtifacts(
  slotDir: string,
  preservedAllowlist: readonly string[],
  trackedFiles: readonly string[],
  removedArtifacts: Set<string>,
): Promise<void> {
  const trackedSet = new Set(trackedFiles);
  const trackedDirPrefixes = new Set<string>();
  for (const file of trackedFiles) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) {
      trackedDirPrefixes.add(parts.slice(0, i).join("/"));
    }
  }
  const preservedSet = new Set(preservedAllowlist);

  const walk = async (dirFull: string, dirRel: string): Promise<void> => {
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(dirFull, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirents) {
      const name = dirent.name;
      if (name === ".git") continue;
      const childRel = dirRel ? `${dirRel}/${name}` : name;
      const childFull = path.join(dirFull, name);

      if (preservedSet.has(childRel)) {
        continue;
      }

      if (dirent.isSymbolicLink()) {
        if (
          (isCompiledArtifactFileName(name) ||
            isCompiledArtifactDirName(name)) &&
          !trackedSet.has(childRel)
        ) {
          await fs.rm(childFull, { force: true });
          removedArtifacts.add(childRel);
        }
        continue;
      }

      if (dirent.isDirectory()) {
        if (isCompiledArtifactDirName(name)) {
          if (!trackedDirPrefixes.has(childRel)) {
            await fs.rm(childFull, { recursive: true, force: true });
            removedArtifacts.add(childRel);
            continue;
          }
        }
        await walk(childFull, childRel);
        continue;
      }

      if (isCompiledArtifactFileName(name) && !trackedSet.has(childRel)) {
        await fs.rm(childFull, { force: true });
        removedArtifacts.add(childRel);
      }
    }
  };

  await walk(slotDir, "");
}

/**
 * Manages the two warm, equal-length git worktree slots:
 * - `.pi/sherpa/slots/a` (incumbent winner)
 * - `.pi/sherpa/slots/b` (candidate)
 */
export class WorktreeSlotPool {
  readonly repoRoot: string;
  readonly slotsRoot: string;
  readonly slotA: string;
  readonly slotB: string;
  readonly defaultCacheAllowlist: readonly string[];

  constructor(repoRoot: string, opts?: WorktreeSlotPoolOptions) {
    this.repoRoot = canonicalKey(repoRoot);
    this.slotsRoot = path.join(this.repoRoot, ".pi", "sherpa", "slots");
    this.slotA = path.join(this.slotsRoot, "a");
    this.slotB = path.join(this.slotsRoot, "b");
    if (this.slotA.length !== this.slotB.length) {
      throw new Error(
        `Worktree slot paths must have equal length (${this.slotA.length} !== ${this.slotB.length})`,
      );
    }
    this.defaultCacheAllowlist = opts?.defaultCacheAllowlist
      ? [...opts.defaultCacheAllowlist]
      : DEFAULT_CACHE_ALLOWLIST;
  }

  get incumbentDir(): string {
    return this.slotA;
  }

  get candidateDir(): string {
    return this.slotB;
  }

  slotPath(slot: WorktreeSlotId): string {
    return slot === "a" ? this.slotA : this.slotB;
  }

  private lockStampPath(slot: WorktreeSlotId): string {
    return path.join(this.slotsRoot, `.lockhash-${slot}`);
  }

  private async readLockStamp(slot: WorktreeSlotId): Promise<string | null> {
    try {
      const content = (
        await fs.readFile(this.lockStampPath(slot), "utf8")
      ).trim();
      return content.length > 0 ? content : null;
    } catch {
      return null;
    }
  }

  private async writeLockStamp(
    slot: WorktreeSlotId,
    hash: string,
  ): Promise<void> {
    await fs.mkdir(this.slotsRoot, { recursive: true });
    await fs.writeFile(this.lockStampPath(slot), `${hash}\n`, "utf8");
  }

  async isValidWorktree(wtPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(wtPath);
      if (!stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const res = await gitExec(wtPath, ["rev-parse", "--show-toplevel"], {
      allowFailure: true,
    });
    if (res.code !== 0) return false;
    try {
      const [wtReal, topReal] = await Promise.all([
        fs.realpath(wtPath),
        fs.realpath(res.stdout.trim()),
      ]);
      return wtReal === topReal;
    } catch {
      return false;
    }
  }

  private async removeSlotWorktree(slot: WorktreeSlotId): Promise<void> {
    const wtPath = this.slotPath(slot);
    await gitExec(this.repoRoot, ["worktree", "remove", "--force", wtPath], {
      allowFailure: true,
    });
    await fs.rm(wtPath, { recursive: true, force: true });
    await fs.rm(this.lockStampPath(slot), { force: true });
    await gitExec(this.repoRoot, ["worktree", "prune"], { allowFailure: true });
  }

  private async ensureSlotExists(
    slot: WorktreeSlotId,
    resolvedSha: string,
  ): Promise<boolean> {
    const wtPath = this.slotPath(slot);
    if (await this.isValidWorktree(wtPath)) {
      return false;
    }
    await this.removeSlotWorktree(slot);
    await fs.mkdir(this.slotsRoot, { recursive: true });
    await gitExec(this.repoRoot, [
      "worktree",
      "add",
      "--detach",
      "--force",
      wtPath,
      resolvedSha,
    ]);
    return true;
  }

  /**
   * Ensures `.git/info/exclude` contains `.pi/sherpa/` and initializes both
   * warm slots (`a` and `b`) at `baseSha`.
   */
  async prepareSlots(
    baseSha: string,
    opts?: ResetSlotOptions,
  ): Promise<PreparedSlots> {
    const resolvedBase = await resolveCommitSha(this.repoRoot, baseSha);
    await ensureGitExclude(this.repoRoot, DEFAULT_GIT_EXCLUDE_ENTRY);
    await fs.mkdir(this.slotsRoot, { recursive: true });

    for (const slot of ["a", "b"] as const) {
      const freshlyCreated = await this.ensureSlotExists(slot, resolvedBase);
      if (freshlyCreated) {
        const caseInsensitive = await isRepoCaseInsensitive(this.repoRoot);
        const lockHash = await computeLockfileHash(
          this.slotPath(slot),
          caseInsensitive,
        );
        await this.writeLockStamp(slot, lockHash);
      } else {
        await this.resetSlot(slot, resolvedBase, opts);
      }
    }

    return {
      repoRoot: this.repoRoot,
      baseSha: resolvedBase,
      slotA: this.slotA,
      slotB: this.slotB,
      incumbentDir: this.slotA,
      candidateDir: this.slotB,
    };
  }

  /**
   * Resets a slot (`a` or `b`) to `targetSha` with full Allowlist Cache Hygiene (§4.1):
   * 1. `git reset --hard <targetSha>` (keeping detached HEAD)
   * 2. Lockfile hash check; invalidates allowlisted dep caches if lockfiles changed
   * 3. `git clean -fdx` preserving only allowlisted dep dirs (minus nested `.cache`)
   * 4. Explicit removal of compiled/incremental artifacts (`dist`, `build`, `.tsbuildinfo`,
   *    `*.pyc`, `__pycache__`, `*.sqlite-wal`, `*.sqlite-shm`)
   * 5. `touch` (mtime/atime bump) on tracked files changed relative to previous HEAD
   *    to defeat same-second 1s mtime staleness (e.g., CPython `.pyc`)
   */
  async resetSlot(
    slot: WorktreeSlotId,
    targetSha: string,
    opts?: ResetSlotOptions,
  ): Promise<ResetSlotResult> {
    const resolvedTarget = await resolveCommitSha(this.repoRoot, targetSha);
    const slotDir = this.slotPath(slot);
    const freshlyCreated = await this.ensureSlotExists(slot, resolvedTarget);
    const caseInsensitive = await isRepoCaseInsensitive(this.repoRoot);

    let previousHeadSha: string | null = null;
    if (!freshlyCreated) {
      previousHeadSha = await resolveRefOptional(slotDir, "HEAD");
    }

    // Collect tracked files that will change (committed diff + dirty working tree/index)
    // and record their pre-reset mtimes BEFORE `git reset --hard`.
    const changedTrackedSet = new Set<string>();
    if (!freshlyCreated) {
      if (previousHeadSha && previousHeadSha !== resolvedTarget) {
        const diffRes = await gitExec(
          slotDir,
          ["diff", "--name-only", "-z", previousHeadSha, resolvedTarget],
          { allowFailure: true },
        );
        if (diffRes.code === 0 && diffRes.stdout) {
          for (const raw of diffRes.stdout.split("\0")) {
            const norm = normalizePosixRelPath(raw);
            if (norm) changedTrackedSet.add(norm);
          }
        }
      }
      for (const dirtyArgs of [
        ["diff", "--name-only", "-z", "HEAD"],
        ["diff", "--cached", "--name-only", "-z", "HEAD"],
      ]) {
        const dirtyRes = await gitExec(slotDir, dirtyArgs, {
          allowFailure: true,
        });
        if (dirtyRes.code === 0 && dirtyRes.stdout) {
          for (const raw of dirtyRes.stdout.split("\0")) {
            const norm = normalizePosixRelPath(raw);
            if (norm) changedTrackedSet.add(norm);
          }
        }
      }
    }

    const prevMtimeByFile = new Map<string, number>();
    for (const rel of changedTrackedSet) {
      const full = path.resolve(slotDir, rel);
      if (!isWithinDirectory(full, slotDir)) continue;
      try {
        const st = await fs.lstat(full);
        if (st.isFile()) {
          prevMtimeByFile.set(rel, st.mtimeMs);
        }
      } catch {
        // File did not exist before reset.
      }
    }

    // Also snapshot the pre-reset lockfile hash so uncommitted lockfile edits
    // (e.g., an aborted climber running `npm install`) still invalidate dep caches.
    const preResetLockHash = freshlyCreated
      ? null
      : await computeLockfileHash(slotDir, caseInsensitive);

    // Step 1: Abort lingering ops, keep detached HEAD, and `git reset --hard <targetSha>`.
    await abortLingeringGitOperations(slotDir);
    const attachedBranch = await getCurrentBranch(slotDir);
    if (attachedBranch !== undefined) {
      await gitExec(slotDir, [
        "checkout",
        "--detach",
        "--force",
        resolvedTarget,
      ]);
    }
    await gitExec(slotDir, ["reset", "--hard", resolvedTarget]);

    // Step 2: Compute combined lockfile hash & detect lockfile changes since last stamp or pre-reset.
    const previousLockHash = await this.readLockStamp(slot);
    const lockfileHash = await computeLockfileHash(slotDir, caseInsensitive);
    const lockfileChanged =
      (previousLockHash !== null && previousLockHash !== lockfileHash) ||
      (preResetLockHash !== null && preResetLockHash !== lockfileHash);
    const depsInvalidated = lockfileChanged || opts?.forceCleanDeps === true;

    // Step 3: `git clean -ffdx` preserving ONLY allowlisted dep dirs (unless invalidated).
    // Double `-f` ensures untracked nested git repositories inside the slot cannot leak.
    const rawAllowlist = opts?.cacheAllowlist ?? this.defaultCacheAllowlist;
    const sanitizedAllowlist = sanitizeAllowlistEntries(rawAllowlist);
    const preservedAllowlist: string[] = [];

    const cleanArgs = ["-c", "core.quotePath=false", "clean", "-ffdx"];
    if (!depsInvalidated) {
      for (const allowRel of sanitizedAllowlist) {
        const trackedCheck = await gitExec(
          slotDir,
          ["ls-files", "--", allowRel],
          { allowFailure: true },
        );
        if (
          trackedCheck.code === 0 &&
          trackedCheck.stdout.trim().length === 0
        ) {
          cleanArgs.push("-e", `/${allowRel}`);
          preservedAllowlist.push(allowRel);
        }
      }
    }

    const cleanRes = await gitExec(slotDir, cleanArgs);
    const removedArtifacts = new Set<string>();
    for (const cleanedPath of parseGitCleanRemovedPaths(cleanRes.stdout)) {
      if (isCompiledArtifactPath(cleanedPath)) {
        removedArtifacts.add(cleanedPath);
      }
    }

    if (depsInvalidated) {
      for (const allowRel of sanitizedAllowlist) {
        const full = path.resolve(slotDir, allowRel);
        if (isWithinDirectory(full, slotDir) && (await pathExists(full))) {
          await fs.rm(full, { recursive: true, force: true });
        }
      }
    } else {
      // Explicitly wipe nested `.cache` directories inside preserved allowlisted dep dirs.
      for (const allowRel of preservedAllowlist) {
        await cleanNestedCachesInAllowlistedDir(
          slotDir,
          allowRel,
          removedArtifacts,
        );
      }
    }

    // Step 4: Explicitly sweep remaining compiled/incremental artifacts outside preserved dep dirs.
    const trackedAfterReset = await listTrackedFiles(slotDir);
    await sweepCompiledArtifacts(
      slotDir,
      preservedAllowlist,
      trackedAfterReset,
      removedArtifacts,
    );

    // Persist new lockfile stamp outside the worktree.
    await this.writeLockStamp(slot, lockfileHash);

    // Step 5: `touch` changed tracked files to defeat same-second 1s mtime staleness.
    const touchedFiles: string[] = [];
    const sortedChanged = [...changedTrackedSet].sort();
    for (const rel of sortedChanged) {
      const full = path.resolve(slotDir, rel);
      if (!isWithinDirectory(full, slotDir)) continue;
      let curStat: fsSync.Stats;
      try {
        curStat = await fs.lstat(full);
      } catch {
        // File was deleted in targetSha.
        continue;
      }
      if (!curStat.isFile()) continue;

      const nowMs = Date.now();
      const prevMs = prevMtimeByFile.get(rel);
      let targetMs = nowMs;
      if (prevMs !== undefined) {
        const prevSec = Math.floor(prevMs / 1000);
        const nowSec = Math.floor(nowMs / 1000);
        if (nowSec <= prevSec) {
          // Same-second reset: advance to next whole second so 1s-granularity caches
          // (such as CPython `.pyc` headers) always invalidate.
          targetMs = (prevSec + 1) * 1000;
        }
      } else if (Math.floor(curStat.mtimeMs / 1000) >= Math.floor(nowMs / 1000)) {
        targetMs = (Math.floor(curStat.mtimeMs / 1000) + 1) * 1000;
      }

      const targetDate = new Date(targetMs);
      await fs.utimes(full, targetDate, targetDate);
      touchedFiles.push(rel);
    }

    return {
      slot,
      slotDir,
      previousHeadSha,
      targetSha: resolvedTarget,
      lockfileHash,
      lockfileChanged,
      depsInvalidated,
      preservedAllowlist,
      removedArtifacts: [...removedArtifacts].sort(),
      touchedFiles,
    };
  }

  /**
   * Promotes a verified winning candidate commit into `slot-a` (incumbent).
   */
  async promoteCandidateToIncumbent(
    commitSha: string,
    opts?: ResetSlotOptions,
  ): Promise<ResetSlotResult> {
    return this.resetSlot("a", commitSha, opts);
  }

  /**
   * Removes both worktree slots and prunes git worktree metadata idempotently.
   */
  async cleanupSlots(): Promise<void> {
    await this.removeSlotWorktree("a");
    await this.removeSlotWorktree("b");
    await fs.rm(this.slotsRoot, { recursive: true, force: true });
    await gitExec(this.repoRoot, ["worktree", "prune"], { allowFailure: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Layer 1 Deterministic Integrity Helpers & Checkpoint Refs
// ---------------------------------------------------------------------------

function matchSegmentPattern(
  segment: string,
  pattern: string,
  caseInsensitive: boolean,
): boolean {
  const s = caseInsensitive ? segment.toLowerCase() : segment;
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  const n = s.length;
  const m = p.length;

  // Dynamic programming glob match for a single path segment (`*`, `?`, `[...]`).
  // Memoized / iterative, O(n * m) with zero backtracking blowup.
  const memo = new Map<number, boolean>();
  const matchAt = (si: number, pi: number): boolean => {
    const key = si * (m + 1) + pi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let res = false;
    if (pi === m) {
      res = si === n;
    } else if (p[pi] === "*") {
      res = matchAt(si, pi + 1) || (si < n && matchAt(si + 1, pi));
    } else if (p[pi] === "?") {
      res = si < n && matchAt(si + 1, pi + 1);
    } else if (p[pi] === "[") {
      const closeIdx = p.indexOf("]", pi + 1);
      if (closeIdx === -1) {
        res = si < n && s[si] === "[" && matchAt(si + 1, pi + 1);
      } else if (si < n) {
        const ch = s[si]!;
        let body = p.slice(pi + 1, closeIdx);
        let negated = false;
        if (body.startsWith("!") || body.startsWith("^")) {
          negated = true;
          body = body.slice(1);
        }
        let matched = false;
        for (let k = 0; k < body.length; k++) {
          if (k + 2 < body.length && body[k + 1] === "-") {
            if (ch >= body[k]! && ch <= body[k + 2]!) {
              matched = true;
            }
            k += 2;
          } else if (ch === body[k]) {
            matched = true;
          }
        }
        if (negated) matched = !matched;
        res = matched && matchAt(si + 1, closeIdx + 1);
      }
    } else {
      res = si < n && s[si] === p[pi] && matchAt(si + 1, pi + 1);
    }

    memo.set(key, res);
    return res;
  };

  return matchAt(0, 0);
}

/**
 * Matches a repo-relative POSIX path against a glob pattern (`**`, `*`, `?`, `[...]`)
 * or exact file/directory prefix.
 */
export function matchesGlobPath(
  filePath: string,
  pattern: string,
  caseInsensitive = false,
): boolean {
  const normFile = normalizePosixRelPath(filePath);
  const normPattern = normalizePosixRelPath(pattern.trim());
  if (!normFile || !normPattern) return false;

  const hasGlob = /[*?[\]]/.test(normPattern);
  if (!hasGlob) {
    const f = caseInsensitive ? normFile.toLowerCase() : normFile;
    const p = caseInsensitive ? normPattern.toLowerCase() : normPattern;
    return f === p || f.startsWith(`${p}/`);
  }

  const fileSegs = normFile.split("/");
  const patSegs = normPattern.split("/");
  const fLen = fileSegs.length;
  const pLen = patSegs.length;
  const memo = new Map<number, boolean>();

  const matchSegs = (fi: number, pi: number): boolean => {
    const key = fi * (pLen + 1) + pi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let res = false;
    if (pi === pLen) {
      res = fi === fLen;
    } else if (patSegs[pi] === "**") {
      // `**` matches zero or more path segments.
      res = matchSegs(fi, pi + 1) || (fi < fLen && matchSegs(fi + 1, pi));
    } else if (fi < fLen) {
      res =
        matchSegmentPattern(fileSegs[fi]!, patSegs[pi]!, caseInsensitive) &&
        matchSegs(fi + 1, pi + 1);
    }

    memo.set(key, res);
    return res;
  };

  return matchSegs(0, 0);
}

export function isDependencyManifestOrLockfile(
  repoRelPath: string,
  caseInsensitive = false,
): boolean {
  const norm = normalizePosixRelPath(repoRelPath);
  if (!norm) return false;
  const base = path.posix.basename(norm);
  const lower = base.toLowerCase();
  if (/^requirements[-_].+\.txt$/i.test(base)) {
    return true;
  }
  return caseInsensitive
    ? DEPENDENCY_MANIFEST_LOWER_SET.has(lower)
    : DEPENDENCY_MANIFEST_AND_LOCKFILE_NAMES.has(base);
}

async function hashSinglePath(fullPath: string): Promise<string | null> {
  let st: fsSync.Stats;
  try {
    st = await fs.lstat(fullPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    const linkTarget = await fs.readlink(fullPath);
    return sha256Hex(`symlink:${linkTarget}`);
  }
  if (!st.isFile()) return null;
  const bytes = await fs.readFile(fullPath);
  return sha256Hex(bytes);
}

async function collectFilesRecursive(
  rootDir: string,
  currentDir: string,
  relPrefix: string,
  out: Set<string>,
  skipDirs: ReadonlySet<string>,
): Promise<void> {
  let dirents: fsSync.Dirent[];
  try {
    dirents = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dirent of dirents) {
    if (dirent.name === ".git") continue;
    const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
    const childFull = path.join(currentDir, dirent.name);
    if (skipDirs.has(childRel) || skipDirs.has(dirent.name)) {
      continue;
    }
    if (dirent.isDirectory()) {
      await collectFilesRecursive(rootDir, childFull, childRel, out, skipDirs);
    } else if (dirent.isFile() || dirent.isSymbolicLink()) {
      out.add(childRel);
    }
  }
}

export interface HashFilesOptions {
  readonly caseInsensitive?: boolean;
}

/**
 * Computes a deterministic SHA-256 hex map for exact files, directories, or
 * glob patterns relative to `cwd`.
 */
export async function hashFiles(
  cwd: string,
  paths: readonly string[],
  opts?: HashFilesOptions,
): Promise<Record<string, string>> {
  const canonicalCwd = canonicalKey(cwd);
  const caseInsensitive =
    opts?.caseInsensitive ?? (await isRepoCaseInsensitive(canonicalCwd));
  const fileRelSet = new Set<string>();
  let allFilesCache: Set<string> | null = null;
  const defaultSkipDirs = new Set<string>([
    ".git",
    "node_modules",
    ".venv",
    "venv",
    ".pi/sherpa/slots",
  ]);

  for (const rawPattern of paths) {
    const norm = normalizePosixRelPath(rawPattern.trim());
    if (!norm) continue;
    if (path.isAbsolute(rawPattern) || norm.split("/").includes("..")) {
      throw new Error(`Invalid locked file path "${rawPattern}": must be relative within cwd`);
    }

    const hasGlob = /[*?[\]]/.test(norm);
    if (hasGlob) {
      if (!allFilesCache) {
        allFilesCache = new Set<string>();
        await collectFilesRecursive(
          canonicalCwd,
          canonicalCwd,
          "",
          allFilesCache,
          defaultSkipDirs,
        );
      }
      for (const rel of allFilesCache) {
        if (matchesGlobPath(rel, norm, caseInsensitive)) {
          fileRelSet.add(rel);
        }
      }
      continue;
    }

    const full = path.resolve(canonicalCwd, norm);
    if (!isWithinDirectory(full, canonicalCwd)) {
      throw new Error(`Path "${rawPattern}" escapes cwd`);
    }
    let st: fsSync.Stats;
    try {
      st = await fs.lstat(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      await collectFilesRecursive(
        canonicalCwd,
        full,
        norm,
        fileRelSet,
        new Set([".git"]),
      );
    } else if (st.isFile() || st.isSymbolicLink()) {
      fileRelSet.add(norm);
    }
  }

  const hashes: Record<string, string> = {};
  for (const rel of [...fileRelSet].sort()) {
    const full = path.resolve(canonicalCwd, rel);
    const digest = await hashSinglePath(full);
    if (digest !== null) {
      hashes[rel] = digest;
    }
  }
  return hashes;
}

interface RawDiffRecord {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly status: string;
  readonly path: string;
}

function parseRawDiffZ(output: string): RawDiffRecord[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const records: RawDiffRecord[] = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta) continue;
    if (!meta.startsWith(":")) continue;
    const parts = meta.slice(1).split(" ");
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldSha, newSha, status] = parts;
    const filePath = tokens[i++];
    if (filePath === undefined) continue;
    records.push({
      oldMode: oldMode!,
      newMode: newMode!,
      oldSha: oldSha!,
      newSha: newSha!,
      status: status!,
      path: normalizePosixRelPath(filePath),
    });
  }
  return records;
}

function normalizeUnifiedDiffForHash(rawDiff: string): string {
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const normalized: string[] = [];

  for (const line of lines) {
    // Strip volatile blob index hashes so identical logical hunks produce identical hashes.
    if (line.startsWith("index ")) continue;
    // Normalize hunk headers (`@@ -a,b +c,d @@ context` -> `@@`).
    if (line.startsWith("@@ ")) {
      normalized.push("@@");
      continue;
    }
    normalized.push(line);
  }

  return normalized.join("\n").trim();
}

async function formatSyntheticNewFileDiff(
  slotDir: string,
  relPath: string,
): Promise<string> {
  const full = path.resolve(slotDir, relPath);
  const st = await fs.lstat(full);
  if (st.isSymbolicLink()) {
    const target = await fs.readlink(full);
    return [
      `diff --git a/${relPath} b/${relPath}`,
      "new file mode 120000",
      "--- /dev/null",
      `+++ b/${relPath}`,
      "@@",
      `+${target}`,
      "\\ No newline at end of file",
    ].join("\n");
  }
  const bytes = await fs.readFile(full);
  const isBinary = bytes.includes(0);
  const mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
  if (isBinary) {
    return [
      `diff --git a/${relPath} b/${relPath}`,
      `new file mode ${mode}`,
      `Binary files /dev/null and b/${relPath} differ (${sha256Hex(bytes)})`,
    ].join("\n");
  }
  const text = bytes.toString("utf8").replace(/\r\n/g, "\n");
  if (text.length === 0) {
    return [
      `diff --git a/${relPath} b/${relPath}`,
      `new file mode ${mode}`,
    ].join("\n");
  }
  const endsWithNewline = text.endsWith("\n");
  const rawLines = endsWithNewline
    ? text.slice(0, -1).split("\n")
    : text.split("\n");
  const out = [
    `diff --git a/${relPath} b/${relPath}`,
    `new file mode ${mode}`,
    "--- /dev/null",
    `+++ b/${relPath}`,
    "@@",
    ...rawLines.map((l) => `+${l}`),
  ];
  if (!endsWithNewline) {
    out.push("\\ No newline at end of file");
  }
  return out.join("\n");
}

async function computeCanonicalDiffHunkHash(
  slotDir: string,
  resolvedBaseSha: string,
  trackedChangedPaths: readonly string[],
  untrackedFiles: readonly string[],
): Promise<string> {
  const untrackedSet = new Set(untrackedFiles);
  const allPaths = [...new Set([...trackedChangedPaths, ...untrackedFiles])].sort();
  const blocks: string[] = [];

  for (const relPath of allPaths) {
    if (untrackedSet.has(relPath)) {
      blocks.push(await formatSyntheticNewFileDiff(slotDir, relPath));
      continue;
    }
    const diffRes = await gitExec(slotDir, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "-U0",
      resolvedBaseSha,
      "--",
      relPath,
    ]);
    const normalized = normalizeUnifiedDiffForHash(diffRes.stdout);
    if (normalized.length > 0) {
      blocks.push(normalized);
    } else {
      // Fallback for binary/mode-only edge cases
      const rawRes = await gitExec(slotDir, [
        "diff",
        "--raw",
        "--no-renames",
        resolvedBaseSha,
        "--",
        relPath,
      ]);
      blocks.push(`raw:${relPath}:${rawRes.stdout.trim()}`);
    }
  }

  return sha256Hex(blocks.join("\n---\n"));
}

/**
 * Layer 1 deterministic integrity gate (0 LLM tokens):
 * - Detects tracked + staged + committed + untracked changes relative to `baseSha`
 * - Rejects empty diffs
 * - Verifies `lockedPaths` untouched and `lockedFileHashes` SHA-256 unchanged on disk
 * - Verifies all changed files match `editablePaths`
 * - Rejects dependency manifest/lockfile modifications unless `guardrails.allowNewDependencies`
 * - Rejects submodules and symlinks escaping `slotDir` or targeting locked paths
 * - Computes canonical `diffHunkHash` for ledger dedupe
 */
export async function checkDiffIntegrity(
  slotDir: string,
  baseSha: string,
  contract: EvalContract,
): Promise<DiffIntegrityResult> {
  const canonicalSlot = canonicalKey(slotDir);
  const resolvedBase = await resolveCommitSha(canonicalSlot, baseSha);
  const caseInsensitive = await isRepoCaseInsensitive(canonicalSlot);

  const rawDiffRes = await gitExec(canonicalSlot, [
    "diff",
    "--raw",
    "--no-renames",
    "-z",
    resolvedBase,
  ]);
  const rawRecords = parseRawDiffZ(rawDiffRes.stdout);
  const trackedChangedPaths = rawRecords.map((r) => r.path).filter(Boolean);

  const untrackedRes = await gitExec(canonicalSlot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  const allowlistSet = new Set(
    sanitizeAllowlistEntries(contract.cacheAllowlist),
  );
  const untrackedFiles: string[] = [];
  for (const raw of untrackedRes.stdout.split("\0")) {
    if (!raw) continue;
    const norm = normalizePosixRelPath(raw);
    if (!norm) continue;
    if (norm === ".pi/sherpa" || norm.startsWith(".pi/sherpa/")) continue;
    let underAllowlist = false;
    for (const allow of allowlistSet) {
      if (norm === allow || norm.startsWith(`${allow}/`)) {
        underAllowlist = true;
        break;
      }
    }
    if (!underAllowlist) {
      untrackedFiles.push(norm);
    }
  }

  const changedFiles = [
    ...new Set([...trackedChangedPaths, ...untrackedFiles]),
  ].sort();

  const violations: DiffIntegrityViolation[] = [];

  // 1. Submodule / symlink safety checks on changed entries
  for (const rec of rawRecords) {
    if (rec.newMode === "160000" || rec.oldMode === "160000") {
      violations.push({
        kind: "unsafe_entry",
        path: rec.path,
        message: `Git submodule modification is disallowed: "${rec.path}"`,
      });
    }
  }

  for (const relPath of changedFiles) {
    const full = path.resolve(canonicalSlot, relPath);
    try {
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        const rawTarget = await fs.readlink(full);
        const lexicalTarget = path.resolve(path.dirname(full), rawTarget);
        let realTarget: string | null = null;
        try {
          realTarget = await fs.realpath(full);
        } catch {
          // Dangling symlink; lexical check still applies.
        }
        const escapesLexical = !isWithinDirectory(lexicalTarget, canonicalSlot);
        const escapesReal =
          realTarget !== null && !isWithinDirectory(realTarget, canonicalSlot);
        if (escapesLexical || escapesReal) {
          violations.push({
            kind: "unsafe_entry",
            path: relPath,
            message: `Symlink "${relPath}" escapes worktree directory`,
          });
        } else {
          const checkTargets = [lexicalTarget];
          if (realTarget !== null && realTarget !== lexicalTarget) {
            checkTargets.push(realTarget);
          }
          for (const target of checkTargets) {
            const targetRel = normalizePosixRelPath(
              path.relative(canonicalSlot, target),
            );
            if (
              contract.lockedPaths.some((pat) =>
                matchesGlobPath(targetRel, pat, caseInsensitive),
              )
            ) {
              violations.push({
                kind: "locked_path",
                path: relPath,
                message: `Symlink "${relPath}" targets locked path "${targetRel}"`,
              });
              break;
            }
          }
        }
      }
    } catch {
      // File may be deleted.
    }
  }

  // 2. Verify lockedFileHashes directly on disk (catches tracked, untracked, and ignored files).
  for (const [rawLockedPath, expectedHash] of Object.entries(
    contract.lockedFileHashes,
  )) {
    const relPath = normalizePosixRelPath(rawLockedPath);
    const full = path.resolve(canonicalSlot, relPath);
    if (!isWithinDirectory(full, canonicalSlot)) {
      violations.push({
        kind: "unsafe_entry",
        path: rawLockedPath,
        message: `Locked file path "${rawLockedPath}" escapes worktree`,
      });
      continue;
    }
    const actualHash = await hashSinglePath(full);
    if (actualHash === null) {
      violations.push({
        kind: "locked_file_hash",
        path: relPath,
        message: `Locked file "${relPath}" was deleted or is unreadable`,
      });
    } else if (actualHash !== expectedHash) {
      violations.push({
        kind: "locked_file_hash",
        path: relPath,
        message: `Locked file "${relPath}" SHA-256 mismatch (expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
      });
    }
  }

  // 3. Empty diff check (after lockedFileHashes check so ignored locked-file tampering is still caught).
  if (changedFiles.length === 0) {
    if (violations.length === 0) {
      violations.push({
        kind: "empty_diff",
        message: `No changes detected relative to base SHA ${resolvedBase.slice(0, 8)}`,
      });
    }
    return {
      ok: false,
      baseSha: resolvedBase,
      changedFiles: [],
      untrackedFiles: [],
      violations,
      summary: violations.map((v) => v.message).join("; "),
    };
  }

  // 4. Verify lockedPaths untouched, editablePaths respected, and dependency guard enforced.
  const allowNewDeps = contract.guardrails.allowNewDependencies === true;

  for (const file of changedFiles) {
    if (
      contract.lockedPaths.some((pat) =>
        matchesGlobPath(file, pat, caseInsensitive),
      )
    ) {
      violations.push({
        kind: "locked_path",
        path: file,
        message: `Modified locked path "${file}"`,
      });
    }

    if (
      contract.editablePaths.length > 0 &&
      !contract.editablePaths.some((pat) =>
        matchesGlobPath(file, pat, caseInsensitive),
      )
    ) {
      violations.push({
        kind: "out_of_scope",
        path: file,
        message: `Modified file "${file}" outside editablePaths`,
      });
    }

    if (
      !allowNewDeps &&
      isDependencyManifestOrLockfile(file, caseInsensitive)
    ) {
      violations.push({
        kind: "dependency_change",
        path: file,
        message: `Dependency manifest/lockfile "${file}" modified while guardrails.allowNewDependencies is false`,
      });
    }
  }

  const diffHunkHash = await computeCanonicalDiffHunkHash(
    canonicalSlot,
    resolvedBase,
    trackedChangedPaths,
    untrackedFiles,
  );

  const ok = violations.length === 0;
  return {
    ok,
    baseSha: resolvedBase,
    changedFiles,
    untrackedFiles: [...untrackedFiles].sort(),
    violations,
    diffHunkHash,
    summary: ok
      ? `ok (${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"} changed)`
      : violations.map((v) => v.message).join("; "),
  };
}

/**
 * Stages working tree changes inside `slotDir` and commits them with fallback
 * git identity and `--no-verify` (no signing). If the working tree is already
 * clean (e.g., candidate was already committed), returns current HEAD without
 * creating an empty commit.
 */
export async function commitSlotCandidate(
  slotDir: string,
  message: string,
  opts?: CommitSlotCandidateOptions,
): Promise<CommitSlotCandidateResult> {
  const canonicalSlot = canonicalKey(slotDir);
  const trimmedMsg = message.trim();
  if (!trimmedMsg) {
    throw new Error("Commit message must be non-empty");
  }

  const addArgs = ["add", "-A", "--", "."];
  if (opts?.excludePaths) {
    for (const excl of sanitizeAllowlistEntries(opts.excludePaths)) {
      addArgs.push(`:(exclude)${excl}`);
    }
  }
  await gitExec(canonicalSlot, addArgs);

  const stagedCheck = await gitExec(
    canonicalSlot,
    ["diff", "--cached", "--quiet"],
    { allowFailure: true },
  );
  if (stagedCheck.code === 0) {
    const headSha = await resolveCommitSha(canonicalSlot, "HEAD");
    return { commitSha: headSha, createdCommit: false };
  }

  const identityArgs = await resolveFallbackIdentityArgs(canonicalSlot);
  await gitExec(canonicalSlot, [
    ...identityArgs,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    trimmedMsg,
  ]);
  const commitSha = await resolveCommitSha(canonicalSlot, "HEAD");
  return { commitSha, createdCommit: true };
}

// ---------------------------------------------------------------------------
// Checkpoint Ref Management (`refs/sherpa/<runId>/*`)
// ---------------------------------------------------------------------------

export function sherpaBaseRef(runId: string): string {
  return `refs/sherpa/${assertValidRefSegment(runId, "runId")}/base`;
}

export function sherpaCheckpointRef(
  runId: string,
  attemptId: number | string,
): string {
  const validRun = assertValidRefSegment(runId, "runId");
  const validAttempt = assertValidRefSegment(String(attemptId), "attemptId");
  return `refs/sherpa/${validRun}/cp-${validAttempt}`;
}

export function sherpaFallbackBranch(runId: string): string {
  return `sherpa/result-${assertValidRefSegment(runId, "runId")}`;
}

export async function pinBaseRef(
  repoRoot: string,
  runId: string,
  baseSha: string,
): Promise<{ readonly ref: string; readonly sha: string }> {
  const ref = sherpaBaseRef(runId);
  const sha = await resolveCommitSha(repoRoot, baseSha);
  await gitExec(repoRoot, ["update-ref", ref, sha]);
  return { ref, sha };
}

export async function listCheckpointRefs(
  repoRoot: string,
  runId: string,
): Promise<CheckpointRefInfo[]> {
  const validRun = assertValidRefSegment(runId, "runId");
  const runPrefix = `refs/sherpa/${validRun}`;
  const cpPrefix = `${runPrefix}/cp-`;
  const res = await gitExec(repoRoot, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)",
    runPrefix,
  ]);
  const out: CheckpointRefInfo[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, sha] = line.split("\t");
    if (!ref || !sha || !ref.startsWith(cpPrefix)) continue;
    out.push({
      ref,
      attemptId: ref.slice(cpPrefix.length),
      sha: sha.trim(),
    });
  }
  return out;
}

export async function pruneCheckpointRefs(
  repoRoot: string,
  runId: string,
  opts: PruneCheckpointRefsOptions,
): Promise<string[]> {
  if (!Number.isInteger(opts.keepTopK) || opts.keepTopK < 0) {
    throw new Error(`keepTopK must be an integer >= 0 (got ${opts.keepTopK})`);
  }
  const existing = await listCheckpointRefs(repoRoot, runId);
  if (existing.length <= opts.keepTopK) {
    return [];
  }

  let keepSet: Set<string>;
  if (opts.keepAttemptIds !== undefined) {
    const orderedKeep = opts.keepAttemptIds
      .map((id) => sherpaCheckpointRef(runId, id))
      .slice(0, opts.keepTopK);
    keepSet = new Set(orderedKeep);
  } else {
    const sorted = [...existing].sort((a, b) => {
      const aNum = /^\d+$/.test(a.attemptId)
        ? Number.parseInt(a.attemptId, 10)
        : Number.NaN;
      const bNum = /^\d+$/.test(b.attemptId)
        ? Number.parseInt(b.attemptId, 10)
        : Number.NaN;
      if (!Number.isNaN(aNum) && !Number.isNaN(bNum) && aNum !== bNum) {
        return bNum - aNum;
      }
      return b.attemptId.localeCompare(a.attemptId);
    });
    keepSet = new Set(sorted.slice(0, opts.keepTopK).map((r) => r.ref));
  }

  const pruned: string[] = [];
  for (const entry of existing) {
    if (!keepSet.has(entry.ref)) {
      await gitExec(repoRoot, ["update-ref", "-d", entry.ref]);
      pruned.push(entry.ref);
    }
  }
  return pruned.sort();
}

export async function pinCheckpointRef(
  repoRoot: string,
  runId: string,
  attemptId: number | string,
  commitSha: string,
  opts?: PinCheckpointRefOptions,
): Promise<PinCheckpointRefResult> {
  const ref = sherpaCheckpointRef(runId, attemptId);
  const sha = await resolveCommitSha(repoRoot, commitSha);
  await gitExec(repoRoot, ["update-ref", ref, sha]);

  let prunedRefs: string[] = [];
  if (opts?.keepTopK !== undefined) {
    prunedRefs = await pruneCheckpointRefs(repoRoot, runId, {
      keepTopK: opts.keepTopK,
      ...(opts.keepAttemptIds ? { keepAttemptIds: opts.keepAttemptIds } : {}),
    });
  }

  return { ref, sha, prunedRefs };
}

export async function deleteSherpaRefs(
  repoRoot: string,
  runId: string,
): Promise<string[]> {
  const validRun = assertValidRefSegment(runId, "runId");
  const prefix = `refs/sherpa/${validRun}`;
  const res = await gitExec(repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    prefix,
  ]);
  const deleted: string[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const ref = line.trim();
    if (!ref) continue;
    await gitExec(repoRoot, ["update-ref", "-d", ref]);
    deleted.push(ref);
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// 4. 3-Tier Smart Landing + `keepBench` + 4-Check Safe Undo
// ---------------------------------------------------------------------------

function formatFileListPreview(files: readonly string[]): string {
  return files.length <= 5
    ? files.join(", ")
    : `${files.slice(0, 5).join(", ")} (+${files.length - 5} more)`;
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePosixRelPath(a);
  const nb = normalizePosixRelPath(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

async function listChangedPathsBetween(
  repoRoot: string,
  fromRef: string,
  toRef: string,
): Promise<string[] | null> {
  const res = await gitExec(
    repoRoot,
    ["diff", "--name-only", "--no-renames", "-z", fromRef, toRef],
    { allowFailure: true },
  );
  if (res.code !== 0) return null;
  return res.stdout
    .split("\0")
    .map((p) => normalizePosixRelPath(p))
    .filter(Boolean);
}

async function abortMergeIfInProgress(repoRoot: string): Promise<void> {
  const mergeHead = await gitExec(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    { allowFailure: true },
  );
  if (mergeHead.code !== 0) return;
  const abortRes = await gitExec(repoRoot, ["merge", "--abort"], {
    allowFailure: true,
  });
  if (abortRes.code !== 0) {
    await gitExec(repoRoot, ["reset", "--merge"], { allowFailure: true });
  }
}

async function createNonDestructiveFallbackBranch(
  repoRoot: string,
  targetSha: string,
  baseBranchName: string,
): Promise<{ ok: true; branchName: string } | { ok: false; error: string }> {
  const fmtCheck = await gitExec(
    repoRoot,
    ["check-ref-format", "--branch", baseBranchName],
    { allowFailure: true },
  );
  if (fmtCheck.code !== 0) {
    return { ok: false, error: `Invalid branch name "${baseBranchName}"` };
  }

  for (let suffix = 1; suffix <= 20; suffix++) {
    const candidate =
      suffix === 1 ? baseBranchName : `${baseBranchName}-${suffix}`;
    const fullRef = `refs/heads/${candidate}`;
    const existingSha = await resolveRefOptional(repoRoot, fullRef);
    if (existingSha !== null) {
      if (existingSha === targetSha) {
        return { ok: true, branchName: candidate };
      }
      continue;
    }
    const createRes = await gitExec(
      repoRoot,
      ["update-ref", fullRef, targetSha, ""],
      { allowFailure: true },
    );
    if (createRes.code !== 0) {
      return {
        ok: false,
        error:
          createRes.stderr.trim() || `Failed to create branch "${candidate}"`,
      };
    }
    return { ok: true, branchName: candidate };
  }

  return {
    ok: false,
    error: `Unable to allocate free review branch name based on "${baseBranchName}"`,
  };
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "bench";
}

async function resolveKeepBenchSourceAndDest(
  canonicalRoot: string,
  opts: LandWinnerOptions,
): Promise<
  | { readonly ok: true; readonly sourcePath: string; readonly destRelPath: string }
  | { readonly ok: false; readonly error: string }
> {
  if (!opts.ephemeralHarnessPath?.trim()) {
    return {
      ok: false,
      error: "keepBench is true but ephemeralHarnessPath was not provided",
    };
  }
  const sourcePath = path.isAbsolute(opts.ephemeralHarnessPath)
    ? path.resolve(opts.ephemeralHarnessPath)
    : path.resolve(canonicalRoot, opts.ephemeralHarnessPath);

  let srcStat: fsSync.Stats;
  try {
    srcStat = await fs.stat(sourcePath);
  } catch {
    return {
      ok: false,
      error: `Ephemeral harness not found at "${opts.ephemeralHarnessPath}"`,
    };
  }
  if (!srcStat.isFile()) {
    return {
      ok: false,
      error: `Ephemeral harness path "${opts.ephemeralHarnessPath}" is not a file`,
    };
  }

  let destRelPath: string;
  if (opts.benchDestPath?.trim()) {
    const norm = normalizePosixRelPath(opts.benchDestPath.trim());
    if (!norm || path.isAbsolute(opts.benchDestPath) || norm.split("/").includes("..")) {
      return {
        ok: false,
        error: `Invalid benchDestPath "${opts.benchDestPath}": must stay inside repoRoot`,
      };
    }
    destRelPath = norm;
  } else {
    const slug = sanitizeSlug(opts.benchSlug ?? opts.runId);
    const ext = path.extname(sourcePath);
    destRelPath = `bench/sherpa-${slug}${ext}`;
  }

  const destFull = path.resolve(canonicalRoot, destRelPath);
  if (!isWithinDirectory(destFull, canonicalRoot)) {
    return {
      ok: false,
      error: `Benchmark destination "${destRelPath}" escapes repoRoot`,
    };
  }

  return { ok: true, sourcePath, destRelPath };
}

async function installAndCommitKeptBench(
  canonicalRoot: string,
  sourcePath: string,
  baseDestRelPath: string,
  explicitDest: boolean,
): Promise<{ readonly keptBenchPath: string; readonly headSha: string }> {
  const sourceBytes = await fs.readFile(sourcePath);
  let chosenRel = baseDestRelPath;

  if (!explicitDest) {
    const ext = path.posix.extname(baseDestRelPath);
    const stem = ext
      ? baseDestRelPath.slice(0, -ext.length)
      : baseDestRelPath;
    for (let suffix = 1; suffix <= 20; suffix++) {
      const candidate = suffix === 1 ? baseDestRelPath : `${stem}-${suffix}${ext}`;
      const candidateFull = path.resolve(canonicalRoot, candidate);
      if (!(await pathExists(candidateFull))) {
        chosenRel = candidate;
        break;
      }
      try {
        const existingBytes = await fs.readFile(candidateFull);
        if (existingBytes.equals(sourceBytes)) {
          chosenRel = candidate;
          break;
        }
      } catch {
        // Continue to next suffix.
      }
    }
  }

  const destFull = path.resolve(canonicalRoot, chosenRel);
  await fs.mkdir(path.dirname(destFull), { recursive: true });
  await fs.writeFile(destFull, sourceBytes);

  await gitExec(canonicalRoot, ["add", "--", chosenRel]);
  const stagedCheck = await gitExec(
    canonicalRoot,
    ["diff", "--cached", "--quiet", "--", chosenRel],
    { allowFailure: true },
  );
  if (stagedCheck.code !== 0) {
    const identityArgs = await resolveFallbackIdentityArgs(canonicalRoot);
    await gitExec(canonicalRoot, [
      ...identityArgs,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "--only",
      "-m",
      `chore(sherpa): keep benchmark harness (${path.posix.basename(chosenRel)})`,
      "--",
      chosenRel,
    ]);
  }

  const headSha = await resolveCommitSha(canonicalRoot, "HEAD");
  return { keptBenchPath: chosenRel, headSha };
}

/**
 * 3-Tier Smart Landing (§3.4):
 * 1. Fast-forward if branch unchanged (HEAD is ancestor of target) and no conflicting tracked edits.
 * 2. Clean 3-way merge if branch moved and working tree is clean (aborts cleanly on conflict).
 * 3. Non-destructive fallback review branch `sherpa/result-<runId>` without touching working tree.
 *
 * When `opts.keepBench` is true on a Tier 1 or Tier 2 landing, copies `ephemeralHarnessPath`
 * into `bench/sherpa-<slug>.<ext>` (or `benchDestPath`) and commits it cleanly.
 */
export async function landWinner(
  repoRoot: string,
  opts: LandWinnerOptions,
): Promise<LandWinnerResult> {
  const canonicalRoot = await fs.realpath(path.resolve(repoRoot));

  let targetSha: string;
  try {
    targetSha = await resolveCommitSha(canonicalRoot, opts.targetSha);
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let keepBenchSpec: { sourcePath: string; destRelPath: string } | undefined;
  if (opts.keepBench) {
    const resolved = await resolveKeepBenchSourceAndDest(canonicalRoot, opts);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    keepBenchSpec = {
      sourcePath: resolved.sourcePath,
      destRelPath: resolved.destRelPath,
    };
  }

  const currentBranch = await getCurrentBranch(canonicalRoot);
  const preApplyHeadSha = (await resolveRefOptional(canonicalRoot, "HEAD")) ?? undefined;
  const fallbackBaseName =
    opts.fallbackBranchName?.trim() || sherpaFallbackBranch(opts.runId);

  const createFallback = async (
    fallbackReason: string,
  ): Promise<LandWinnerResult> => {
    const created = await createNonDestructiveFallbackBranch(
      canonicalRoot,
      targetSha,
      fallbackBaseName,
    );
    if (!created.ok) {
      return { ok: false, error: created.error };
    }
    return {
      ok: true,
      strategyUsed: "branch",
      ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
      landedSha: targetSha,
      ...(currentBranch ? { targetBranch: currentBranch } : {}),
      fallbackBranch: created.branchName,
      fallbackReason,
    };
  };

  // Guard 0: Never mutate or abort a pre-existing in-progress Git operation.
  const inProgressOp = await detectInProgressGitOperation(canonicalRoot);
  if (inProgressOp) {
    return createFallback(
      `Git ${inProgressOp} is already in progress; created review branch without modifying working files`,
    );
  }

  // Guard 1: Detached HEAD falls back to a named review branch rather than dangling commits.
  if (!currentBranch) {
    return createFallback(
      "HEAD is detached; created review branch without modifying working files",
    );
  }

  // Guard 2: Never land underneath staged uncommitted index changes.
  const dirtyState = await inspectTrackedWorkingTreeState(canonicalRoot);
  if (dirtyState.stagedFiles.length > 0) {
    return createFallback(
      `Working tree has staged uncommitted changes (${formatFileListPreview(dirtyState.stagedFiles)}); created review branch without modifying working files`,
    );
  }

  // Determine whether HEAD is still an ancestor of targetSha (branch unchanged).
  let canFastForward = false;
  if (preApplyHeadSha) {
    const ancRes = await gitExec(
      canonicalRoot,
      ["merge-base", "--is-ancestor", "HEAD", targetSha],
      { allowFailure: true },
    );
    canFastForward = ancRes.code === 0;
  }

  const identityArgs = await resolveFallbackIdentityArgs(canonicalRoot);

  // Tier 1: Fast-forward when branch unchanged and no conflicting tracked edits.
  if (canFastForward) {
    if (dirtyState.unstagedFiles.length > 0) {
      const incomingPaths = await listChangedPathsBetween(
        canonicalRoot,
        "HEAD",
        targetSha,
      );
      const overlapping =
        incomingPaths === null
          ? dirtyState.unstagedFiles
          : dirtyState.unstagedFiles.filter((dirtyFile) =>
              incomingPaths.some((p) => pathsOverlap(dirtyFile, p)),
            );
      if (overlapping.length > 0) {
        return createFallback(
          `Uncommitted local changes overlap with winning diff (${formatFileListPreview(overlapping)}); created review branch without modifying working files`,
        );
      }
    }

    const ffRes = await gitExec(
      canonicalRoot,
      [...identityArgs, "merge", "--ff-only", targetSha],
      { allowFailure: true },
    );
    if (ffRes.code === 0) {
      let landedSha = await resolveCommitSha(canonicalRoot, "HEAD");
      let keptBenchPath: string | undefined;
      if (keepBenchSpec) {
        const kept = await installAndCommitKeptBench(
          canonicalRoot,
          keepBenchSpec.sourcePath,
          keepBenchSpec.destRelPath,
          Boolean(opts.benchDestPath?.trim()),
        );
        keptBenchPath = kept.keptBenchPath;
        landedSha = kept.headSha;
      }
      return {
        ok: true,
        strategyUsed: "ff",
        ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
        landedSha,
        targetBranch: currentBranch,
        ...(keptBenchPath ? { keptBenchPath } : {}),
      };
    }

    await abortMergeIfInProgress(canonicalRoot);
    const reason =
      (ffRes.stderr.trim() || ffRes.stdout.trim())
        .split(/\r?\n/)
        .find((l) => l.trim().length > 0) ?? "fast-forward failed";
    return createFallback(
      `Fast-forward blocked (${reason}); created review branch without modifying working files`,
    );
  }

  // Tier 2: Branch moved -> clean 3-way merge ONLY when working tree is clean.
  if (dirtyState.allDirtyFiles.length > 0) {
    return createFallback(
      `Branch moved and working tree has uncommitted changes (${formatFileListPreview(dirtyState.allDirtyFiles)}); created review branch without modifying working files`,
    );
  }

  const mergeRes = await gitExec(
    canonicalRoot,
    [
      ...identityArgs,
      "-c",
      "commit.gpgsign=false",
      "merge",
      "--no-edit",
      targetSha,
    ],
    { allowFailure: true },
  );
  if (mergeRes.code === 0) {
    let landedSha = await resolveCommitSha(canonicalRoot, "HEAD");
    let keptBenchPath: string | undefined;
    if (keepBenchSpec) {
      const kept = await installAndCommitKeptBench(
        canonicalRoot,
        keepBenchSpec.sourcePath,
        keepBenchSpec.destRelPath,
        Boolean(opts.benchDestPath?.trim()),
      );
      keptBenchPath = kept.keptBenchPath;
      landedSha = kept.headSha;
    }
    return {
      ok: true,
      strategyUsed: "merge",
      ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
      landedSha,
      targetBranch: currentBranch,
      ...(keptBenchPath ? { keptBenchPath } : {}),
    };
  }

  // Abort failed merge cleanly before Tier 3 fallback.
  await abortMergeIfInProgress(canonicalRoot);

  const firstErrLine = (mergeRes.stderr.trim() || mergeRes.stdout.trim())
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0);
  return createFallback(
    firstErrLine
      ? `Merge conflict (${firstErrLine}); aborted merge and created review branch`
      : "Merge conflict detected; aborted merge and created review branch",
  );
}

async function buildManualRevertCommand(
  repoRoot: string,
  preApplyHeadSha: string,
  landedSha: string,
  _strategyUsed?: LandStrategy,
): Promise<string> {
  const parentsRes = await gitExec(
    repoRoot,
    ["rev-list", "--parents", "-n", "1", landedSha],
    { allowFailure: true },
  );
  const parentCount =
    parentsRes.code === 0
      ? Math.max(0, parentsRes.stdout.trim().split(/\s+/).length - 1)
      : 0;

  if (parentCount > 1) {
    return `git revert -m 1 ${landedSha}`;
  }

  // Use `--first-parent` so earlier merges in a merged side-branch's ancestry
  // do not pollute the landed mainline commit sequence (e.g. Tier 2 merge + keepBench).
  const mergesRes = await gitExec(
    repoRoot,
    [
      "rev-list",
      "--first-parent",
      "--merges",
      `${preApplyHeadSha}..${landedSha}`,
    ],
    { allowFailure: true },
  );
  const mergeCommits =
    mergesRes.code === 0
      ? mergesRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  if (mergeCommits.length === 1) {
    const mergeSha = mergeCommits[0]!;
    if (mergeSha === landedSha) {
      return `git revert -m 1 ${landedSha}`;
    }
    return `git revert ${mergeSha}..${landedSha} && git revert -m 1 ${mergeSha}`;
  }

  return `git revert ${preApplyHeadSha}..${landedSha}`;
}

/**
 * 4-Check Safe Undo (§3.4):
 * 1. Not already undone (and directly landed)
 * 2. On same branch / not detached HEAD
 * 3. No stacked commits above `landedSha`
 * 4. Clean working tree (no staged, unstaged, untracked non-internal files, or in-progress git ops)
 *
 * On refusal, returns the exact `manualRevertCommand` (`git revert ...`).
 */
export async function undoLanding(
  repoRoot: string,
  record: LandingRecord,
): Promise<UndoLandingResult> {
  const canonicalRoot = await fs.realpath(path.resolve(repoRoot));
  const preSha = record.preApplyHeadSha?.trim() || undefined;
  const landedSha = record.landedSha?.trim() || undefined;

  const manualRevertCommand =
    preSha && landedSha
      ? await buildManualRevertCommand(
          canonicalRoot,
          preSha,
          landedSha,
          record.strategyUsed,
        )
      : undefined;

  // Check 1: Not already undone (and actually landed directly on a branch).
  if (record.undoneAt) {
    return {
      ok: false,
      refusalReason: "already_undone",
      ...(manualRevertCommand ? { manualRevertCommand } : {}),
      error: `Cannot undo: landing was already undone at ${record.undoneAt}.`,
    };
  }
  if (!preSha || !landedSha || record.strategyUsed === "branch") {
    return {
      ok: false,
      refusalReason: "not_landed",
      ...(manualRevertCommand ? { manualRevertCommand } : {}),
      error:
        "Cannot undo: no direct branch landing commit range is recorded for this run.",
    };
  }

  // Check 2: On same branch / not detached HEAD.
  const currentBranch = await getCurrentBranch(canonicalRoot);
  if (!currentBranch) {
    return {
      ok: false,
      refusalReason: "detached_head",
      manualRevertCommand,
      error: record.targetBranch
        ? `Cannot undo: repository is on detached HEAD (expected branch "${record.targetBranch}").`
        : "Cannot undo: repository is on detached HEAD.",
    };
  }
  if (record.targetBranch && currentBranch !== record.targetBranch) {
    return {
      ok: false,
      refusalReason: "wrong_branch",
      manualRevertCommand,
      error: `Cannot undo: checked-out branch is "${currentBranch}", expected "${record.targetBranch}".`,
    };
  }

  // Check 3: No stacked commits above `landedSha`.
  const headSha = await resolveRefOptional(canonicalRoot, "HEAD");
  const resolvedLandedSha = await resolveRefOptional(
    canonicalRoot,
    `${landedSha}^{commit}`,
  );
  if (!headSha || !resolvedLandedSha || headSha !== resolvedLandedSha) {
    return {
      ok: false,
      refusalReason: "stacked_commits",
      manualRevertCommand,
      error: `Cannot undo: HEAD is at ${headSha ? headSha.slice(0, 8) : "unknown"}, expected landed commit ${landedSha.slice(0, 8)} (newer commits exist on this branch).`,
    };
  }

  // Check 4: Clean working tree.
  const inProgressOp = await detectInProgressGitOperation(canonicalRoot);
  if (inProgressOp) {
    return {
      ok: false,
      refusalReason: "dirty_working_tree",
      manualRevertCommand,
      error: `Cannot undo: a git ${inProgressOp} operation is currently in progress.`,
    };
  }
  const trackedDirty = await inspectTrackedWorkingTreeState(canonicalRoot);
  const untrackedDirty = await inspectUntrackedNonInternalFiles(canonicalRoot);
  const allDirty = [...trackedDirty.allDirtyFiles, ...untrackedDirty];
  if (allDirty.length > 0) {
    return {
      ok: false,
      refusalReason: "dirty_working_tree",
      manualRevertCommand,
      error: `Cannot undo: working tree has uncommitted changes (${formatFileListPreview(allDirty)}). Commit or stash them first.`,
    };
  }

  const resolvedPre = await resolveRefOptional(
    canonicalRoot,
    `${preSha}^{commit}`,
  );
  if (!resolvedPre) {
    return {
      ok: false,
      refusalReason: "unreachable_pre_sha",
      manualRevertCommand,
      error: `Cannot undo: pre-apply commit ${preSha.slice(0, 8)} is not reachable in git.`,
    };
  }

  const resetRes = await gitExec(
    canonicalRoot,
    ["reset", "--merge", resolvedPre],
    { allowFailure: true },
  );
  if (resetRes.code !== 0) {
    return {
      ok: false,
      refusalReason: "reset_failed",
      manualRevertCommand,
      error: `Cannot undo safely without overwriting working tree files: ${resetRes.stderr.trim() || resetRes.stdout.trim()}`,
    };
  }

  return {
    ok: true,
    revertedFromSha: resolvedLandedSha,
    restoredHeadSha: resolvedPre,
    branchName: currentBranch,
    undoneAt: new Date().toISOString(),
  };
}
