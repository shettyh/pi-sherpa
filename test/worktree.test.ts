import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { EvalContract } from "../src/types.ts";
import {
  buildCleanGitEnv,
  checkDiffIntegrity,
  commitSlotCandidate,
  computeLockfileHash,
  deleteSherpaRefs,
  ensureGitExclude,
  findActiveTroopRun,
  getHeadInfo,
  gitExec,
  hasActiveTroopRun,
  hashFiles,
  isDependencyManifestOrLockfile,
  landWinner,
  listCheckpointRefs,
  matchesGlobPath,
  pinBaseRef,
  pinCheckpointRef,
  pruneCheckpointRefs,
  resolveRepoRoot,
  sherpaBaseRef,
  sherpaCheckpointRef,
  sherpaFallbackBranch,
  undoLanding,
  WorktreeSlotPool,
} from "../src/worktree.ts";

// ---------------------------------------------------------------------------
// Temp Repo Helpers (NEVER touches /Users/shetty/work/pi-sherpa)
// ---------------------------------------------------------------------------

async function withTempRepo(
  fn: (repoRoot: string) => Promise<void>,
): Promise<void> {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sherpa-wt-"));
  const repoRoot = await fsp.realpath(rawDir);
  try {
    await gitExec(repoRoot, ["init", "-b", "main"]);
    await gitExec(repoRoot, ["config", "user.name", "Test User"]);
    await gitExec(repoRoot, ["config", "user.email", "test@example.com"]);
    await gitExec(repoRoot, ["config", "commit.gpgsign", "false"]);
    await fn(repoRoot);
  } finally {
    await fsp.rm(repoRoot, { recursive: true, force: true });
  }
}

async function writeRepoFile(
  repoRoot: string,
  relPath: string,
  content: string | Buffer,
): Promise<string> {
  const full = path.join(repoRoot, relPath);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, content);
  return full;
}

async function commitAll(repoRoot: string, message: string): Promise<string> {
  await gitExec(repoRoot, ["add", "-A"]);
  await gitExec(repoRoot, ["commit", "--no-verify", "-m", message]);
  return (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
}

function makeContract(overrides: Partial<EvalContract> = {}): EvalContract {
  return {
    evalCommand: "node bench.mjs",
    fullTestCommand: "npm test",
    metric: {
      name: "latency_ms",
      unit: "ms",
      direction: "lower",
      kind: "hardware_sensitive",
      extract: "metric_line",
    },
    oracle: { mode: "tests-only" },
    editablePaths: ["src/**"],
    lockedPaths: ["test/**", "package.json", "bench/**"],
    lockedFileHashes: {},
    cacheAllowlist: ["node_modules", ".venv"],
    guardrails: { allowNewDependencies: false },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Git Env & Repo Safety Helpers
// ---------------------------------------------------------------------------

test("buildCleanGitEnv strips hook/worktree overrides and disables prompts", () => {
  const dirtyEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    CUSTOM_FLAG: "keep-me",
    GIT_AUTHOR_NAME: "Author",
    GIT_DIR: "/tmp/evil.git",
    GIT_WORK_TREE: "/tmp/evil",
    GIT_INDEX_FILE: "/tmp/index",
    GIT_COMMON_DIR: "/tmp/common",
    GIT_OBJECT_DIRECTORY: "/tmp/obj",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "/tmp/alt",
    GIT_PREFIX: "sub/",
    GIT_SUPER_PREFIX: "super/",
    GIT_NAMESPACE: "ns",
    GIT_QUARANTINE_PATH: "/tmp/quarantine",
    GIT_SHALLOW_FILE: "/tmp/shallow",
    GIT_IMPLICIT_WORK_TREE: "1",
    GIT_TERMINAL_PROMPT: "1",
  };

  const clean = buildCleanGitEnv(dirtyEnv);
  assert.equal(clean.PATH, "/usr/bin:/bin");
  assert.equal(clean.CUSTOM_FLAG, "keep-me");
  assert.equal(clean.GIT_AUTHOR_NAME, "Author");
  assert.equal(clean.GIT_TERMINAL_PROMPT, "0");

  for (const stripped of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_SUPER_PREFIX",
    "GIT_NAMESPACE",
    "GIT_QUARANTINE_PATH",
    "GIT_SHALLOW_FILE",
    "GIT_IMPLICIT_WORK_TREE",
  ]) {
    assert.equal(
      clean[stripped],
      undefined,
      `expected ${stripped} to be stripped`,
    );
  }
  // Original input object is not mutated.
  assert.equal(dirtyEnv.GIT_DIR, "/tmp/evil.git");
});

test("resolveRepoRoot, getHeadInfo, and ensureGitExclude work cleanly", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/index.ts", "export const v = 1;\n");
    const baseSha = await commitAll(repoRoot, "init");

    const subDir = path.join(repoRoot, "src");
    assert.equal(await resolveRepoRoot(subDir), repoRoot);

    const headClean = await getHeadInfo(repoRoot);
    assert.equal(headClean.sha, baseSha);
    assert.equal(headClean.branch, "main");
    assert.equal(headClean.detached, false);
    assert.equal(headClean.repoRoot, repoRoot);
    assert.equal(headClean.isClean, true);

    // Ensure git exclude is idempotent and handles missing trailing newline.
    const excludeFile = path.join(repoRoot, ".git", "info", "exclude");
    await fsp.writeFile(excludeFile, "*.log", "utf8"); // intentionally no trailing newline
    const path1 = await ensureGitExclude(repoRoot);
    const path2 = await ensureGitExclude(repoRoot, ".pi/sherpa/");
    assert.equal(path1, path2);

    const content = await fsp.readFile(path1, "utf8");
    const matches = content
      .split(/\r?\n/)
      .filter((l) => l.trim() === ".pi/sherpa/");
    assert.equal(matches.length, 1);
    assert.match(content, /^\*\.log\n\.pi\/sherpa\/\n$/);

    // Files under .pi/sherpa/ do not dirty git status.
    await writeRepoFile(repoRoot, ".pi/sherpa/bench.mjs", "console.log(1);\n");
    const statusOut = (
      await gitExec(repoRoot, ["status", "--porcelain"])
    ).stdout.trim();
    assert.equal(statusOut, "");

    // Tracked modification flips isClean to false.
    await writeRepoFile(repoRoot, "src/index.ts", "export const v = 2;\n");
    const headDirty = await getHeadInfo(repoRoot);
    assert.equal(headDirty.isClean, false);

    // Detached HEAD reports detached: true and branch: undefined.
    await gitExec(repoRoot, ["checkout", "--", "src/index.ts"]);
    await gitExec(repoRoot, ["checkout", "--detach", baseSha]);
    const headDetached = await getHeadInfo(repoRoot);
    assert.equal(headDetached.detached, true);
    assert.equal(headDetached.branch, undefined);
    assert.equal(headDetached.sha, baseSha);
  });
});

test("hasActiveTroopRun detects active sqlite/json/lock waves and ignores terminal or memory files", async () => {
  await withTempRepo(async (repoRoot) => {
    assert.equal(await hasActiveTroopRun(repoRoot), false);
    assert.equal(await findActiveTroopRun(repoRoot), null);

    // memory.json & dry-run-plan.json alone are NOT active waves.
    await writeRepoFile(
      repoRoot,
      ".pi/troop/memory.json",
      JSON.stringify({ lessons: [] }),
    );
    await writeRepoFile(
      repoRoot,
      ".pi/troop/dry-run-plan.json",
      JSON.stringify({ status: "running" }),
    );
    assert.equal(await hasActiveTroopRun(repoRoot), false);

    // Completed pi-troop SQLite run is NOT active.
    const completedDbPath = path.join(
      repoRoot,
      ".pi",
      "troop",
      "run-old",
      "state.sqlite",
    );
    await fsp.mkdir(path.dirname(completedDbPath), { recursive: true });
    const db1 = new DatabaseSync(completedDbPath);
    db1.exec("PRAGMA journal_mode = WAL;");
    db1.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);");
    db1
      .prepare("INSERT INTO runs (id, status) VALUES (?, ?)")
      .run("run-old", "completed");
    db1.close();
    assert.equal(await hasActiveTroopRun(repoRoot), false);

    // Active pi-troop SQLite run (WAL mode, status = 'running') IS detected.
    const activeDbPath = path.join(
      repoRoot,
      ".pi",
      "troop",
      "run-live",
      "state.sqlite",
    );
    await fsp.mkdir(path.dirname(activeDbPath), { recursive: true });
    const db2 = new DatabaseSync(activeDbPath);
    db2.exec("PRAGMA journal_mode = WAL;");
    db2.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);");
    db2
      .prepare("INSERT INTO runs (id, status) VALUES (?, ?)")
      .run("run-live", "running");

    const info = await findActiveTroopRun(repoRoot);
    assert.ok(info !== null);
    assert.equal(info.source, "sqlite");
    assert.equal(info.runId, "run-live");
    assert.equal(info.status, "running");
    assert.equal(await hasActiveTroopRun(repoRoot), true);

    // Transitioning to terminal 'aborted' clears active flag.
    db2
      .prepare("UPDATE runs SET status = ? WHERE id = ?")
      .run("aborted", "run-live");
    db2.close();
    assert.equal(await hasActiveTroopRun(repoRoot), false);

    // Stale PID lockfile is ignored; live PID lockfile is detected.
    await writeRepoFile(repoRoot, ".pi/troop/active.lock", "99999999\n");
    assert.equal(await hasActiveTroopRun(repoRoot), false);
    await writeRepoFile(
      repoRoot,
      ".pi/troop/active.lock",
      `${process.pid}\n`,
    );
    assert.equal(await hasActiveTroopRun(repoRoot), true);
    await fsp.rm(path.join(repoRoot, ".pi/troop/active.lock"));
    assert.equal(await hasActiveTroopRun(repoRoot), false);

    // JSON fallback (`active.json`) with non-terminal status.
    await writeRepoFile(
      repoRoot,
      ".pi/troop/active.json",
      JSON.stringify({ runId: "wave-2", status: "paused" }),
    );
    assert.equal(await hasActiveTroopRun(repoRoot), true);
  });
});

// ---------------------------------------------------------------------------
// 2. WorktreeSlotPool, Equal-Length Paths, Cache Hygiene & mtime Touch
// ---------------------------------------------------------------------------

test("WorktreeSlotPool creates equal-length warm slots, promotes incumbent, and cleans up idempotently", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/app.ts", "export const x = 1;\n");
    const baseSha = await commitAll(repoRoot, "base");

    const pool = new WorktreeSlotPool(repoRoot);
    const prepared = await pool.prepareSlots(baseSha);

    assert.equal(prepared.slotA, path.join(repoRoot, ".pi/sherpa/slots/a"));
    assert.equal(prepared.slotB, path.join(repoRoot, ".pi/sherpa/slots/b"));
    assert.equal(prepared.slotA.length, prepared.slotB.length);
    assert.equal(
      (await fsp.realpath(prepared.slotA)).length,
      (await fsp.realpath(prepared.slotB)).length,
    );
    assert.equal(await pool.isValidWorktree(prepared.slotA), true);
    assert.equal(await pool.isValidWorktree(prepared.slotB), true);

    // Main repo remains clean because `.pi/sherpa/` was added to `.git/info/exclude`.
    const mainStatus = (
      await gitExec(repoRoot, ["status", "--porcelain"])
    ).stdout.trim();
    assert.equal(mainStatus, "");

    // Edit and commit in slot-b, then promote to incumbent slot-a.
    await writeRepoFile(prepared.slotB, "src/app.ts", "export const x = 2;\n");
    const { commitSha, createdCommit } = await commitSlotCandidate(
      prepared.slotB,
      "cand 1",
    );
    assert.equal(createdCommit, true);
    assert.notEqual(commitSha, baseSha);

    const promo = await pool.promoteCandidateToIncumbent(commitSha);
    assert.equal(promo.slot, "a");
    assert.equal(promo.targetSha, commitSha);
    assert.equal(
      await fsp.readFile(path.join(prepared.slotA, "src/app.ts"), "utf8"),
      "export const x = 2;\n",
    );

    // Cleanup removes both slots and is idempotent.
    await pool.cleanupSlots();
    await pool.cleanupSlots();
    assert.equal(fs.existsSync(prepared.slotA), false);
    assert.equal(fs.existsSync(prepared.slotB), false);
  });
});

test("resetSlot enforces Allowlist Cache Hygiene, lockfile invalidation, compiled artifact removal, and mtime touch", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(
      repoRoot,
      ".gitignore",
      "node_modules/\n.venv/\ndist/\nbuild/\n*.tsbuildinfo\n*.pyc\n__pycache__/\n*.sqlite-wal\n*.sqlite-shm\n",
    );
    await writeRepoFile(
      repoRoot,
      "package-lock.json",
      JSON.stringify({ lockfileVersion: 3, packages: { a: "1.0.0" } }) + "\n",
    );
    await writeRepoFile(
      repoRoot,
      "src/worker.py",
      "def run():\n    return 1111\n",
    );
    await writeRepoFile(repoRoot, "build/tracked-config.txt", "keep-tracked\n");
    // Force-add because `build/` is in `.gitignore`, verifying tracked files under `build/` survive cleanup.
    await gitExec(repoRoot, ["add", "-f", "build/tracked-config.txt"]);
    const sha1 = await commitAll(repoRoot, "v1");

    // Second commit with same lockfile and same-byte-length change to src/worker.py.
    await writeRepoFile(
      repoRoot,
      "src/worker.py",
      "def run():\n    return 2222\n",
    );
    const sha2 = await commitAll(repoRoot, "v2 same lockfile");

    // Third commit with modified lockfile.
    await writeRepoFile(
      repoRoot,
      "package-lock.json",
      JSON.stringify({ lockfileVersion: 3, packages: { a: "2.0.0" } }) + "\n",
    );
    const sha3 = await commitAll(repoRoot, "v3 new lockfile");

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(sha1);

    // Populate allowlisted deps, nested `.cache`, compiled artifacts, and stray files.
    await writeRepoFile(slotB, "node_modules/pkg/index.js", "module.exports=1;\n");
    await writeRepoFile(slotB, "node_modules/.cache/babel.json", "{}\n");
    await writeRepoFile(slotB, "node_modules/pkg/.cache/item.bin", "stale");
    await writeRepoFile(slotB, "node_modules/@scope/pkg/.cache/x", "stale");
    await writeRepoFile(slotB, ".venv/lib/site.py", "# venv\n");
    await writeRepoFile(slotB, ".venv/.cache/pip.bin", "stale");
    await writeRepoFile(slotB, "dist/bundle.js", "compiled\n");
    await writeRepoFile(slotB, "build/output.o", "obj\n");
    await writeRepoFile(slotB, ".tsbuildinfo", "{}\n");
    await writeRepoFile(slotB, "tsconfig.tsbuildinfo", "{}\n");
    await writeRepoFile(slotB, "src/worker.pyc", "bytecode");
    await writeRepoFile(
      slotB,
      "src/__pycache__/worker.cpython-312.pyc",
      "bytecode",
    );
    await writeRepoFile(slotB, "data.sqlite-wal", "wal");
    await writeRepoFile(slotB, "data.sqlite-shm", "shm");
    await writeRepoFile(slotB, "stray-temp.txt", "stray");

    // Also create an untracked nested git repository to verify `clean -ffdx` removes it.
    const nestedRepo = path.join(slotB, "nested-repo");
    await fsp.mkdir(nestedRepo, { recursive: true });
    await gitExec(nestedRepo, ["init", "-b", "main"]);
    await writeRepoFile(nestedRepo, "leak.txt", "must-not-survive\n");

    const beforeStat = await fsp.stat(path.join(slotB, "src/worker.py"));
    const beforeSec = Math.floor(beforeStat.mtimeMs / 1000);

    // Reset to sha2 (same lockfile) — even if `dist` is mistakenly passed in allowlist!
    const res1 = await pool.resetSlot("b", sha2, {
      cacheAllowlist: ["node_modules", ".venv", "dist"],
    });

    assert.equal(res1.lockfileChanged, false);
    assert.equal(res1.depsInvalidated, false);
    assert.deepEqual(res1.preservedAllowlist, ["node_modules", ".venv"]);

    // Allowlisted deps survived.
    assert.equal(
      fs.existsSync(path.join(slotB, "node_modules/pkg/index.js")),
      true,
    );
    assert.equal(fs.existsSync(path.join(slotB, ".venv/lib/site.py")), true);

    // Nested `.cache` dirs inside preserved allowlist were WIPED.
    assert.equal(fs.existsSync(path.join(slotB, "node_modules/.cache")), false);
    assert.equal(
      fs.existsSync(path.join(slotB, "node_modules/pkg/.cache")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(slotB, "node_modules/@scope/pkg/.cache")),
      false,
    );
    assert.equal(fs.existsSync(path.join(slotB, ".venv/.cache")), false);

    // All compiled/incremental artifacts and stray files were WIPED.
    for (const gone of [
      "dist",
      "build/output.o",
      ".tsbuildinfo",
      "tsconfig.tsbuildinfo",
      "src/worker.pyc",
      "src/__pycache__",
      "data.sqlite-wal",
      "data.sqlite-shm",
      "stray-temp.txt",
      "nested-repo",
    ]) {
      assert.equal(
        fs.existsSync(path.join(slotB, gone)),
        false,
        `expected ${gone} to be removed`,
      );
    }

    // Tracked file inside `build/` was NOT deleted.
    assert.equal(
      fs.existsSync(path.join(slotB, "build/tracked-config.txt")),
      true,
    );

    // mtime touch defeated same-second staleness (strictly greater whole second).
    assert.ok(res1.touchedFiles.includes("src/worker.py"));
    const afterStat = await fsp.stat(path.join(slotB, "src/worker.py"));
    const afterSec = Math.floor(afterStat.mtimeMs / 1000);
    assert.ok(
      afterSec > beforeSec,
      `expected touched mtime second (${afterSec}) > pre-reset second (${beforeSec})`,
    );

    // Reset to sha3 (lockfile changed) -> invalidates allowlisted dep caches too!
    const res2 = await pool.resetSlot("b", sha3, {
      cacheAllowlist: ["node_modules", ".venv"],
    });
    assert.equal(res2.lockfileChanged, true);
    assert.equal(res2.depsInvalidated, true);
    assert.equal(fs.existsSync(path.join(slotB, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(slotB, ".venv")), false);

    // Uncommitted lockfile tamper in slot-b also invalidates deps on reset back to sha3.
    await writeRepoFile(slotB, "node_modules/fresh/index.js", "ok\n");
    await writeRepoFile(slotB, "package-lock.json", '{"tampered":true}\n');
    const res3 = await pool.resetSlot("b", sha3, {
      cacheAllowlist: ["node_modules"],
    });
    assert.equal(res3.lockfileChanged, true);
    assert.equal(res3.depsInvalidated, true);
    assert.equal(fs.existsSync(path.join(slotB, "node_modules")), false);

    // forceCleanDeps invalidates even when lockfile is unchanged.
    await writeRepoFile(slotB, "node_modules/keep/index.js", "ok\n");
    const res4 = await pool.resetSlot("b", sha3, {
      cacheAllowlist: ["node_modules"],
      forceCleanDeps: true,
    });
    assert.equal(res4.lockfileChanged, false);
    assert.equal(res4.depsInvalidated, true);
    assert.equal(fs.existsSync(path.join(slotB, "node_modules")), false);

    // Reverting an uncommitted tracked edit to the SAME targetSha also touches the file.
    await writeRepoFile(
      slotB,
      "src/worker.py",
      "def run():\n    return 9999\n",
    );
    const dirtyBeforeSec = Math.floor(
      (await fsp.stat(path.join(slotB, "src/worker.py"))).mtimeMs / 1000,
    );
    const res5 = await pool.resetSlot("b", sha3);
    assert.ok(res5.touchedFiles.includes("src/worker.py"));
    const revertedAfterSec = Math.floor(
      (await fsp.stat(path.join(slotB, "src/worker.py"))).mtimeMs / 1000,
    );
    assert.ok(revertedAfterSec > dirtyBeforeSec);

    await pool.cleanupSlots();
  });
});

test("computeLockfileHash reacts to all supported lockfile types", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "README.md", "hi\n");
    await commitAll(repoRoot, "init");

    const emptyHash = await computeLockfileHash(repoRoot);
    await writeRepoFile(repoRoot, "Cargo.lock", "version = 3\n");
    const cargoHash = await computeLockfileHash(repoRoot);
    assert.notEqual(cargoHash, emptyHash);

    await writeRepoFile(repoRoot, "uv.lock", "version = 1\n");
    const uvHash = await computeLockfileHash(repoRoot);
    assert.notEqual(uvHash, cargoHash);

    await writeRepoFile(repoRoot, "go.sum", "mod v1 h1:abc\n");
    const goHash = await computeLockfileHash(repoRoot);
    assert.notEqual(goHash, uvHash);
  });
});

// ---------------------------------------------------------------------------
// 3. Layer 1 Deterministic Integrity Helpers & Checkpoint Refs
// ---------------------------------------------------------------------------

test("matchesGlobPath and isDependencyManifestOrLockfile cover glob & manifest edge cases", () => {
  assert.equal(matchesGlobPath("src/planner/a.ts", "src/planner/**"), true);
  assert.equal(matchesGlobPath("src/planner/sub/b.ts", "src/planner/**"), true);
  assert.equal(
    matchesGlobPath("src/planner-extra/a.ts", "src/planner/**"),
    false,
  );
  assert.equal(matchesGlobPath("src/a.ts", "src/**/*.ts"), true);
  assert.equal(matchesGlobPath("src/x/y/a.ts", "src/**/*.ts"), true);
  assert.equal(matchesGlobPath("src/x/a.ts", "src/*.ts"), false);
  assert.equal(matchesGlobPath("src/a.ts", "src/*.ts"), true);
  assert.equal(matchesGlobPath("bench/run.mjs", "bench"), true);
  assert.equal(matchesGlobPath("benchmark/run.mjs", "bench"), false);
  assert.equal(matchesGlobPath("TEST/a.test.ts", "test/**", true), true);
  assert.equal(matchesGlobPath("TEST/a.test.ts", "test/**", false), false);

  for (const dep of [
    "package.json",
    "packages/app/package-lock.json",
    "Cargo.toml",
    "Cargo.lock",
    "go.mod",
    "go.sum",
    "pyproject.toml",
    "uv.lock",
    "poetry.lock",
    "requirements.txt",
    "requirements-dev.txt",
  ]) {
    assert.equal(isDependencyManifestOrLockfile(dep), true, dep);
  }
  assert.equal(isDependencyManifestOrLockfile("src/planner.ts"), false);
});

test("hashFiles and checkDiffIntegrity enforce empty, locked, scope, dependency, symlink, and diffHunkHash guards", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, ".gitignore", "ignored-lock.txt\n");
    await writeRepoFile(repoRoot, "package.json", '{"name":"demo"}\n');
    await writeRepoFile(repoRoot, "src/core.ts", "export const a = 1;\nexport const b = 2;\n");
    await writeRepoFile(repoRoot, "other/util.ts", "export const u = 1;\n");
    await writeRepoFile(repoRoot, "test/core.test.ts", "assert(true);\n");
    await writeRepoFile(repoRoot, "ignored-lock.txt", "golden-fixture-v1\n");
    const baseSha = await commitAll(repoRoot, "base");

    // hashFiles hashes exact files, globs, and rejects traversal.
    const lockedHashes = await hashFiles(repoRoot, [
      "package.json",
      "test/**",
      "ignored-lock.txt",
    ]);
    assert.deepEqual(Object.keys(lockedHashes).sort(), [
      "ignored-lock.txt",
      "package.json",
      "test/core.test.ts",
    ]);
    // hashFiles respects `core.ignorecase=true` for glob matching (and explicit override).
    await gitExec(repoRoot, ["config", "core.ignorecase", "true"]);
    await writeRepoFile(repoRoot, "CaseTest/spec.ts", "assert(1);\n");
    const ciHashes = await hashFiles(repoRoot, ["casetest/**"]);
    assert.ok(
      "CaseTest/spec.ts" in ciHashes,
      "expected CaseTest/spec.ts to match casetest/** when core.ignorecase=true",
    );
    const csHashes = await hashFiles(repoRoot, ["casetest/**"], {
      caseInsensitive: false,
    });
    assert.deepEqual(csHashes, {});
    await fsp.rm(path.join(repoRoot, "CaseTest"), {
      recursive: true,
      force: true,
    });

    await assert.rejects(
      () => hashFiles(repoRoot, ["../outside.txt"]),
      /must be relative/,
    );

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(baseSha);
    // Re-create ignored file inside slotB to test disk SHA-256 tamper guard.
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");

    const contract = makeContract({ lockedFileHashes: lockedHashes });

    // 1. Empty diff rejected.
    const emptyRes = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.violations[0]?.kind, "empty_diff");
    assert.equal(emptyRes.diffHunkHash, undefined);

    // 2. Valid in-scope edit accepted + canonical diffHunkHash matches before & after commit.
    await writeRepoFile(
      slotB,
      "src/core.ts",
      "export const a = 10;\nexport const b = 2;\n",
    );
    await writeRepoFile(slotB, "src/helper.ts", "export const h = 99;\n");
    const validUncommitted = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(validUncommitted.ok, true, validUncommitted.summary);
    assert.deepEqual(validUncommitted.changedFiles, [
      "src/core.ts",
      "src/helper.ts",
    ]);
    assert.ok(validUncommitted.diffHunkHash);
    assert.equal(validUncommitted.diffHunkHash.length, 64);

    await commitSlotCandidate(slotB, "valid opt");
    const validCommitted = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(validCommitted.ok, true);
    assert.equal(validCommitted.diffHunkHash, validUncommitted.diffHunkHash);

    // 3. Locked path & lockedFileHashes violation (tracked test file).
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");
    await writeRepoFile(slotB, "src/core.ts", "export const a = 3;\nexport const b = 2;\n");
    await writeRepoFile(slotB, "test/core.test.ts", "// weakened assertion\n");
    const lockedRes = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(lockedRes.ok, false);
    assert.ok(lockedRes.violations.some((v) => v.kind === "locked_path"));
    assert.ok(lockedRes.violations.some((v) => v.kind === "locked_file_hash"));

    // 4. Ignored locked file tampered on disk (invisible to `git diff`!).
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "TAMPERED!\n");
    const ignoredTamper = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(ignoredTamper.ok, false);
    assert.ok(
      ignoredTamper.violations.some(
        (v) => v.kind === "locked_file_hash" && v.path === "ignored-lock.txt",
      ),
    );

    // 5. Out-of-scope edit rejected.
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");
    await writeRepoFile(slotB, "other/util.ts", "export const u = 2;\n");
    const scopeRes = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(scopeRes.ok, false);
    assert.ok(scopeRes.violations.some((v) => v.kind === "out_of_scope"));

    // 6. Dependency manifest rejected when allowNewDependencies is false, allowed when true.
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");
    await writeRepoFile(slotB, "src/Cargo.toml", "[dependencies]\nfoo = \"1\"\n");
    const depBlocked = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(depBlocked.ok, false);
    assert.ok(depBlocked.violations.some((v) => v.kind === "dependency_change"));

    const depAllowed = await checkDiffIntegrity(
      slotB,
      baseSha,
      makeContract({
        lockedFileHashes: lockedHashes,
        guardrails: { allowNewDependencies: true },
      }),
    );
    assert.equal(depAllowed.ok, true, depAllowed.summary);

    // 7. Symlink escape rejected.
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");
    await fsp.symlink("/etc/hosts", path.join(slotB, "src/escape.ts"));
    const symEscape = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(symEscape.ok, false);
    assert.ok(symEscape.violations.some((v) => v.kind === "unsafe_entry"));

    // 8. Symlink targeting a locked file inside slot rejected.
    await pool.resetSlot("b", baseSha);
    await writeRepoFile(slotB, "ignored-lock.txt", "golden-fixture-v1\n");
    await fsp.symlink(
      "../test/core.test.ts",
      path.join(slotB, "src/link-locked.ts"),
    );
    const symLocked = await checkDiffIntegrity(slotB, baseSha, contract);
    assert.equal(symLocked.ok, false);
    assert.ok(symLocked.violations.some((v) => v.kind === "locked_path"));

    await pool.cleanupSlots();
  });
});

test("diffHunkHash deduplicates identical logical hunks across shifted line numbers", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(
      repoRoot,
      "src/calc.ts",
      ["const x = 1;", "const y = 2;", "export function f() { return x + y; }", ""].join("\n"),
    );
    const sha1 = await commitAll(repoRoot, "base 1");

    await writeRepoFile(
      repoRoot,
      "src/calc.ts",
      [
        "// extra header line 1",
        "// extra header line 2",
        "// extra header line 3",
        "// extra header line 4",
        "const x = 1;",
        "const y = 2;",
        "export function f() { return x + y; }",
        "",
      ].join("\n"),
    );
    const sha2 = await commitAll(repoRoot, "base 2 shifted");

    const contract = makeContract({ lockedPaths: [], lockedFileHashes: {} });
    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(sha1);

    // Same logical edit applied at sha1.
    await writeRepoFile(
      slotB,
      "src/calc.ts",
      ["const x = 1;", "const y = 2;", "export function f() { return (x + y) | 0; }", ""].join("\n"),
    );
    const r1 = await checkDiffIntegrity(slotB, sha1, contract);
    assert.equal(r1.ok, true);

    // Same logical edit applied at sha2 (shifted by 4 lines).
    await pool.resetSlot("b", sha2);
    await writeRepoFile(
      slotB,
      "src/calc.ts",
      [
        "// extra header line 1",
        "// extra header line 2",
        "// extra header line 3",
        "// extra header line 4",
        "const x = 1;",
        "const y = 2;",
        "export function f() { return (x + y) | 0; }",
        "",
      ].join("\n"),
    );
    const r2 = await checkDiffIntegrity(slotB, sha2, contract);
    assert.equal(r2.ok, true);
    assert.equal(r1.diffHunkHash, r2.diffHunkHash);

    // Different edit yields different diffHunkHash.
    await writeRepoFile(
      slotB,
      "src/calc.ts",
      [
        "// extra header line 1",
        "// extra header line 2",
        "// extra header line 3",
        "// extra header line 4",
        "const x = 1;",
        "const y = 2;",
        "export function f() { return x * 2 + y; }",
        "",
      ].join("\n"),
    );
    const r3 = await checkDiffIntegrity(slotB, sha2, contract);
    assert.notEqual(r3.diffHunkHash, r2.diffHunkHash);

    await pool.cleanupSlots();
  });
});

test("checkpoint ref management pins base/cp refs, prunes top-K, and deletes run refs", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "a.txt", "0\n");
    const c0 = await commitAll(repoRoot, "c0");
    await writeRepoFile(repoRoot, "a.txt", "1\n");
    const c1 = await commitAll(repoRoot, "c1");
    await writeRepoFile(repoRoot, "a.txt", "2\n");
    const c2 = await commitAll(repoRoot, "c2");
    await writeRepoFile(repoRoot, "a.txt", "3\n");
    const c3 = await commitAll(repoRoot, "c3");
    await writeRepoFile(repoRoot, "a.txt", "4\n");
    const c4 = await commitAll(repoRoot, "c4");

    const runId = "run-42";
    const basePinned = await pinBaseRef(repoRoot, runId, c0);
    assert.equal(basePinned.ref, sherpaBaseRef(runId));
    assert.equal(basePinned.sha, c0);

    await pinCheckpointRef(repoRoot, runId, 1, c1);
    await pinCheckpointRef(repoRoot, runId, 2, c2);
    await pinCheckpointRef(repoRoot, runId, 3, c3);
    const p4 = await pinCheckpointRef(repoRoot, runId, 4, c4, {
      keepTopK: 3,
      keepAttemptIds: [4, 2, 1, 3], // explicitly rank attempt 3 lowest
    });

    assert.deepEqual(p4.prunedRefs, [sherpaCheckpointRef(runId, 3)]);
    const remaining = await listCheckpointRefs(repoRoot, runId);
    assert.deepEqual(
      remaining.map((r) => r.attemptId).sort(),
      ["1", "2", "4"],
    );

    // Default numeric pruning keeps highest IDs.
    const pruned2 = await pruneCheckpointRefs(repoRoot, runId, { keepTopK: 2 });
    assert.deepEqual(pruned2, [sherpaCheckpointRef(runId, 1)]);

    // Delete all refs under refs/sherpa/run-42/.
    const deleted = await deleteSherpaRefs(repoRoot, runId);
    assert.equal(deleted.length, 3); // base + cp-2 + cp-4
    assert.deepEqual(await listCheckpointRefs(repoRoot, runId), []);
  });
});

// ---------------------------------------------------------------------------
// 4. 3-Tier Smart Landing + keepBench + 4-Check Safe Undo
// ---------------------------------------------------------------------------

test("landWinner Tier 1 fast-forward (clean & unrelated edits) + keepBench + safe undo", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/a.ts", "export const a = 1;\n");
    await writeRepoFile(repoRoot, "README.md", "docs v1\n");
    const baseSha = await commitAll(repoRoot, "base");

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(baseSha);
    await writeRepoFile(slotB, "src/a.ts", "export const a = 42;\n");
    const { commitSha: winSha } = await commitSlotCandidate(slotB, "win opt");
    await pool.cleanupSlots();

    // Unrelated unstaged edit in README.md does NOT block Tier 1 fast-forward!
    await writeRepoFile(repoRoot, "README.md", "docs local edit\n");

    const ffUnrelated = await landWinner(repoRoot, {
      runId: "r-ff-1",
      targetSha: winSha,
    });
    assert.equal(ffUnrelated.ok, true, ffUnrelated.error);
    assert.equal(ffUnrelated.strategyUsed, "ff");
    assert.equal(ffUnrelated.preApplyHeadSha, baseSha);
    assert.equal(ffUnrelated.landedSha, winSha);
    assert.equal(ffUnrelated.targetBranch, "main");
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/a.ts"), "utf8"),
      "export const a = 42;\n",
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "README.md"), "utf8"),
      "docs local edit\n",
    );

    // Reset back to base cleanly and test Tier 1 + keepBench + full undo!
    await gitExec(repoRoot, ["checkout", "--", "README.md"]);
    await gitExec(repoRoot, ["reset", "--hard", baseSha]);
    const benchSrc = await writeRepoFile(
      repoRoot,
      ".pi/sherpa/bench.mjs",
      'console.log("METRIC latency_ms=10.5");\n',
    );

    const ffBench = await landWinner(repoRoot, {
      runId: "r-ff-bench",
      targetSha: winSha,
      keepBench: true,
      ephemeralHarnessPath: benchSrc,
      benchSlug: "Query Planner!",
    });
    assert.equal(ffBench.ok, true, ffBench.error);
    assert.equal(ffBench.strategyUsed, "ff");
    assert.equal(ffBench.keptBenchPath, "bench/sherpa-query-planner.mjs");
    assert.equal(
      await fsp.readFile(
        path.join(repoRoot, "bench/sherpa-query-planner.mjs"),
        "utf8",
      ),
      'console.log("METRIC latency_ms=10.5");\n',
    );
    assert.equal((await getHeadInfo(repoRoot)).isClean, true);

    // Safe undo restores baseSha and removes the kept bench commit cleanly.
    const undoRes = await undoLanding(repoRoot, {
      preApplyHeadSha: ffBench.preApplyHeadSha,
      landedSha: ffBench.landedSha,
      targetBranch: ffBench.targetBranch,
      strategyUsed: ffBench.strategyUsed,
    });
    assert.equal(undoRes.ok, true, undoRes.error);
    assert.equal(undoRes.restoredHeadSha, baseSha);
    assert.equal(undoRes.revertedFromSha, ffBench.landedSha);
    assert.ok(undoRes.undoneAt);
    assert.equal(
      fs.existsSync(path.join(repoRoot, "bench/sherpa-query-planner.mjs")),
      false,
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/a.ts"), "utf8"),
      "export const a = 1;\n",
    );
  });
});

test("landWinner Tier 2 clean merge, conflict abort -> Tier 3 fallback, and dirty/conflicting guards", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/a.ts", "export const a = 1;\n");
    await writeRepoFile(repoRoot, "src/b.ts", "export const b = 1;\n");
    const baseSha = await commitAll(repoRoot, "base");

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(baseSha);
    await writeRepoFile(slotB, "src/a.ts", "export const a = 100;\n");
    const { commitSha: winSha } = await commitSlotCandidate(slotB, "opt a");
    await pool.cleanupSlots();

    // Case A: Conflicting unstaged edit on src/a.ts -> Tier 3 review branch without touching tree!
    await writeRepoFile(repoRoot, "src/a.ts", "export const a = 999;\n");
    const conflictUnstaged = await landWinner(repoRoot, {
      runId: "r-dirty-conflict",
      targetSha: winSha,
    });
    assert.equal(conflictUnstaged.ok, true);
    assert.equal(conflictUnstaged.strategyUsed, "branch");
    assert.equal(
      conflictUnstaged.fallbackBranch,
      sherpaFallbackBranch("r-dirty-conflict"),
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/a.ts"), "utf8"),
      "export const a = 999;\n",
    );
    assert.equal((await getHeadInfo(repoRoot)).sha, baseSha);
    await gitExec(repoRoot, ["checkout", "--", "src/a.ts"]);

    // Case B: Branch moved on non-overlapping file src/b.ts -> Tier 2 clean merge!
    await writeRepoFile(repoRoot, "src/b.ts", "export const b = 2;\n");
    const movedSha = await commitAll(repoRoot, "user moved main");

    const merged = await landWinner(repoRoot, {
      runId: "r-merge-ok",
      targetSha: winSha,
    });
    assert.equal(merged.ok, true, merged.error);
    assert.equal(merged.strategyUsed, "merge");
    assert.equal(merged.preApplyHeadSha, movedSha);
    assert.ok(merged.landedSha && merged.landedSha !== movedSha);
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/a.ts"), "utf8"),
      "export const a = 100;\n",
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/b.ts"), "utf8"),
      "export const b = 2;\n",
    );

    // Undo the Tier 2 merge landing cleanly.
    const undoMerge = await undoLanding(repoRoot, {
      preApplyHeadSha: merged.preApplyHeadSha,
      landedSha: merged.landedSha,
      targetBranch: merged.targetBranch,
      strategyUsed: merged.strategyUsed,
    });
    assert.equal(undoMerge.ok, true, undoMerge.error);
    assert.equal((await getHeadInfo(repoRoot)).sha, movedSha);

    // Case C: Branch moved with CONFLICTING commit on src/a.ts -> abort merge cleanly & Tier 3 fallback!
    await writeRepoFile(repoRoot, "src/a.ts", "export const a = -1;\n");
    const conflictMainSha = await commitAll(repoRoot, "conflicting user edit");

    const mergeConflict = await landWinner(repoRoot, {
      runId: "r-merge-conflict",
      targetSha: winSha,
    });
    assert.equal(mergeConflict.ok, true, mergeConflict.error);
    assert.equal(mergeConflict.strategyUsed, "branch");
    assert.equal(
      mergeConflict.fallbackBranch,
      "sherpa/result-r-merge-conflict",
    );
    assert.match(mergeConflict.fallbackReason ?? "", /aborted merge/i);

    // Main branch HEAD, index, and working tree are completely clean and untouched (no MERGE_HEAD).
    assert.equal((await getHeadInfo(repoRoot)).sha, conflictMainSha);
    assert.equal((await getHeadInfo(repoRoot)).isClean, true);
    assert.equal(
      fs.existsSync(path.join(repoRoot, ".git", "MERGE_HEAD")),
      false,
    );
    const refSha = (
      await gitExec(repoRoot, [
        "rev-parse",
        "refs/heads/sherpa/result-r-merge-conflict",
      ])
    ).stdout.trim();
    assert.equal(refSha, winSha);

    // Case D: keepBench fails cleanly before mutating git if harness is missing.
    const badBench = await landWinner(repoRoot, {
      runId: "r-bad-bench",
      targetSha: winSha,
      keepBench: true,
      ephemeralHarnessPath: ".pi/sherpa/does-not-exist.mjs",
    });
    assert.equal(badBench.ok, false);
    assert.match(badBench.error ?? "", /not found/i);

    // Case E: Staged changes force Tier 3 fallback without touching index/tree.
    await writeRepoFile(repoRoot, "src/b.ts", "export const b = 3;\n");
    await gitExec(repoRoot, ["add", "src/b.ts"]);
    const stagedFallback = await landWinner(repoRoot, {
      runId: "r-staged-guard",
      targetSha: winSha,
    });
    assert.equal(stagedFallback.ok, true);
    assert.equal(stagedFallback.strategyUsed, "branch");
    assert.equal(stagedFallback.fallbackBranch, "sherpa/result-r-staged-guard");
    assert.equal((await getHeadInfo(repoRoot)).sha, conflictMainSha);
    await gitExec(repoRoot, ["reset", "HEAD", "src/b.ts"]);
    await gitExec(repoRoot, ["checkout", "--", "src/b.ts"]);

    // Case F: Detached HEAD falls back to review branch; collision allocates -2 suffix.
    await gitExec(repoRoot, ["checkout", "--detach", conflictMainSha]);
    const detachedRes = await landWinner(repoRoot, {
      runId: "r-detached",
      targetSha: winSha,
    });
    assert.equal(detachedRes.ok, true);
    assert.equal(detachedRes.strategyUsed, "branch");
    assert.equal(detachedRes.fallbackBranch, "sherpa/result-r-detached");

    // Reusing same runId with a DIFFERENT targetSha allocates `-2` without overwriting existing branch.
    const detachedCollision = await landWinner(repoRoot, {
      runId: "r-detached",
      targetSha: conflictMainSha,
    });
    assert.equal(detachedCollision.ok, true);
    assert.equal(detachedCollision.strategyUsed, "branch");
    assert.equal(
      detachedCollision.fallbackBranch,
      "sherpa/result-r-detached-2",
    );
    await gitExec(repoRoot, ["checkout", "main"]);
  });
});

test("commitSlotCandidate handles clean working tree and excludePaths", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/app.ts", "export const v = 1;\n");
    const baseSha = await commitAll(repoRoot, "base");

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(baseSha);

    // Clean tree -> no empty commit created.
    const noop = await commitSlotCandidate(slotB, "should not commit");
    assert.equal(noop.createdCommit, false);
    assert.equal(noop.commitSha, baseSha);

    // Excludes specified un-gitignored cache dir while committing real edits.
    await writeRepoFile(slotB, "src/app.ts", "export const v = 2;\n");
    await writeRepoFile(slotB, "custom_cache/item.bin", "cache-bytes");
    const committed = await commitSlotCandidate(slotB, "real edit", {
      excludePaths: ["custom_cache"],
    });
    assert.equal(committed.createdCommit, true);
    assert.notEqual(committed.commitSha, baseSha);

    const filesInCommit = (
      await gitExec(slotB, [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        committed.commitSha,
      ])
    ).stdout.trim();
    assert.equal(filesInCommit, "src/app.ts");

    await pool.cleanupSlots();
  });
});

test("undoLanding enforces all 4 safety checks and returns runnable git revert commands", async () => {
  await withTempRepo(async (repoRoot) => {
    await writeRepoFile(repoRoot, "src/x.ts", "export const x = 1;\n");
    await writeRepoFile(repoRoot, "src/y.ts", "export const y = 1;\n");
    const baseSha = await commitAll(repoRoot, "base");

    const pool = new WorktreeSlotPool(repoRoot);
    const { slotB } = await pool.prepareSlots(baseSha);
    await writeRepoFile(slotB, "src/x.ts", "export const x = 2;\n");
    const { commitSha: winSha } = await commitSlotCandidate(slotB, "win x");
    await pool.cleanupSlots();

    const landed = await landWinner(repoRoot, {
      runId: "r-undo-checks",
      targetSha: winSha,
    });
    assert.equal(landed.ok, true);
    assert.equal(landed.strategyUsed, "ff");

    const baseRecord = {
      preApplyHeadSha: landed.preApplyHeadSha,
      landedSha: landed.landedSha,
      targetBranch: landed.targetBranch,
      strategyUsed: landed.strategyUsed,
    };

    // Check 1: Already undone refused.
    const alreadyUndone = await undoLanding(repoRoot, {
      ...baseRecord,
      undoneAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(alreadyUndone.ok, false);
    assert.equal(alreadyUndone.refusalReason, "already_undone");
    assert.match(alreadyUndone.manualRevertCommand ?? "", /^git revert /);

    // Check 1b: Review-branch fallback is not directly undoable.
    const notLanded = await undoLanding(repoRoot, {
      ...baseRecord,
      strategyUsed: "branch",
    });
    assert.equal(notLanded.ok, false);
    assert.equal(notLanded.refusalReason, "not_landed");

    // Check 2a: Wrong branch refused.
    await gitExec(repoRoot, ["checkout", "-b", "other-branch"]);
    const wrongBranch = await undoLanding(repoRoot, baseRecord);
    assert.equal(wrongBranch.ok, false);
    assert.equal(wrongBranch.refusalReason, "wrong_branch");
    assert.equal(
      wrongBranch.manualRevertCommand,
      `git revert ${baseSha}..${winSha}`,
    );

    // Check 2b: Detached HEAD refused.
    await gitExec(repoRoot, ["checkout", "--detach", winSha]);
    const detached = await undoLanding(repoRoot, baseRecord);
    assert.equal(detached.ok, false);
    assert.equal(detached.refusalReason, "detached_head");
    assert.equal(
      detached.manualRevertCommand,
      `git revert ${baseSha}..${winSha}`,
    );
    await gitExec(repoRoot, ["checkout", "main"]);

    // Check 4: Dirty working tree (tracked edit + untracked file) refused.
    await writeRepoFile(repoRoot, "src/x.ts", "export const x = 3;\n");
    const dirtyTracked = await undoLanding(repoRoot, baseRecord);
    assert.equal(dirtyTracked.ok, false);
    assert.equal(dirtyTracked.refusalReason, "dirty_working_tree");
    assert.equal(
      dirtyTracked.manualRevertCommand,
      `git revert ${baseSha}..${winSha}`,
    );
    await gitExec(repoRoot, ["checkout", "--", "src/x.ts"]);

    await writeRepoFile(repoRoot, "untracked.txt", "dirty\n");
    const dirtyUntracked = await undoLanding(repoRoot, baseRecord);
    assert.equal(dirtyUntracked.ok, false);
    assert.equal(dirtyUntracked.refusalReason, "dirty_working_tree");
    await fsp.rm(path.join(repoRoot, "untracked.txt"));

    // Check 3: Stacked commit above landedSha refused — and returned `git revert` runs cleanly!
    await writeRepoFile(repoRoot, "src/y.ts", "export const y = 99;\n");
    await commitAll(repoRoot, "stacked commit on top");
    const stacked = await undoLanding(repoRoot, baseRecord);
    assert.equal(stacked.ok, false);
    assert.equal(stacked.refusalReason, "stacked_commits");
    assert.equal(
      stacked.manualRevertCommand,
      `git revert ${baseSha}..${winSha}`,
    );

    // Execute the exact returned git revert command (with --no-edit) and verify x is reverted while y stays!
    await gitExec(repoRoot, [
      "revert",
      "--no-edit",
      `${baseSha}..${winSha}`,
    ]);
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/x.ts"), "utf8"),
      "export const x = 1;\n",
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/y.ts"), "utf8"),
      "export const y = 99;\n",
    );

    // Also verify exact `git revert -m 1 <mergeSha>` for a Tier 2 merge landing with stacked commit!
    await writeRepoFile(repoRoot, "src/z.ts", "export const z = 1;\n");
    const beforeMergeBase = await commitAll(repoRoot, "before merge");
    const pool2 = new WorktreeSlotPool(repoRoot);
    const { slotB: slotB2 } = await pool2.prepareSlots(beforeMergeBase);
    await writeRepoFile(slotB2, "src/x.ts", "export const x = 55;\n");
    const { commitSha: winSha2 } = await commitSlotCandidate(slotB2, "win x2");
    await pool2.cleanupSlots();

    await writeRepoFile(repoRoot, "src/z.ts", "export const z = 2;\n");
    await commitAll(repoRoot, "diverge main");

    const mergeLanded = await landWinner(repoRoot, {
      runId: "r-merge-undo-cmd",
      targetSha: winSha2,
    });
    assert.equal(mergeLanded.ok, true);
    assert.equal(mergeLanded.strategyUsed, "merge");

    // Stack a commit on top of the merge landing.
    await writeRepoFile(repoRoot, "src/z.ts", "export const z = 3;\n");
    await commitAll(repoRoot, "stacked over merge");

    const stackedMerge = await undoLanding(repoRoot, {
      preApplyHeadSha: mergeLanded.preApplyHeadSha,
      landedSha: mergeLanded.landedSha,
      targetBranch: mergeLanded.targetBranch,
      strategyUsed: mergeLanded.strategyUsed,
    });
    assert.equal(stackedMerge.ok, false);
    assert.equal(stackedMerge.refusalReason, "stacked_commits");
    assert.equal(
      stackedMerge.manualRevertCommand,
      `git revert -m 1 ${mergeLanded.landedSha}`,
    );

    // Prove the returned merge revert command actually executes cleanly!
    await gitExec(repoRoot, [
      "revert",
      "--no-edit",
      "-m",
      "1",
      mergeLanded.landedSha!,
    ]);
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/x.ts"), "utf8"),
      "export const x = 1;\n",
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/z.ts"), "utf8"),
      "export const z = 3;\n",
    );

    // Regression: Tier 2 merge + keepBench where merged candidate ancestry itself contains
    // an earlier merge commit -> `--first-parent` still finds the single landing merge commit!
    await writeRepoFile(repoRoot, "src/m.ts", "export const m = 0;\n");
    const ancBase = await commitAll(repoRoot, "ancestry base");

    // Build a candidate branch with an earlier merge commit inside its ancestry.
    await gitExec(repoRoot, ["checkout", "-b", "cand-side-a", ancBase]);
    await writeRepoFile(repoRoot, "src/m.ts", "export const m = 1;\n");
    const sideASha = await commitAll(repoRoot, "side a");

    await gitExec(repoRoot, ["checkout", "-b", "cand-side-b", ancBase]);
    await writeRepoFile(repoRoot, "src/n.ts", "export const n = 1;\n");
    await commitAll(repoRoot, "side b");
    await gitExec(repoRoot, ["merge", "--no-edit", sideASha]);
    const candWithAncestorMergeSha = (
      await gitExec(repoRoot, ["rev-parse", "HEAD"])
    ).stdout.trim();

    // Return to main and advance main non-conflictingly so landing uses Tier 2 merge.
    await gitExec(repoRoot, ["checkout", "main"]);
    await writeRepoFile(repoRoot, "src/z.ts", "export const z = 4;\n");
    await commitAll(repoRoot, "advance main before tier 2 merge+bench");

    const harnessPath = await writeRepoFile(
      repoRoot,
      ".pi/sherpa/bench-merge.mjs",
      'console.log("METRIC latency_ms=5");\n',
    );
    const mergeBenchLanded = await landWinner(repoRoot, {
      runId: "r-merge-bench-anc",
      targetSha: candWithAncestorMergeSha,
      keepBench: true,
      ephemeralHarnessPath: harnessPath,
      benchSlug: "merge-anc",
    });
    assert.equal(mergeBenchLanded.ok, true, mergeBenchLanded.error);
    assert.equal(mergeBenchLanded.strategyUsed, "merge");
    assert.equal(mergeBenchLanded.keptBenchPath, "bench/sherpa-merge-anc.mjs");

    const landingMergeSha = (
      await gitExec(repoRoot, ["rev-parse", `${mergeBenchLanded.landedSha}^1`])
    ).stdout.trim();

    // Stack a commit on top of the Tier 2 merge + keepBench landing.
    await writeRepoFile(repoRoot, "src/z.ts", "export const z = 5;\n");
    await commitAll(repoRoot, "stacked over merge+bench");

    const stackedMergeBench = await undoLanding(repoRoot, {
      preApplyHeadSha: mergeBenchLanded.preApplyHeadSha,
      landedSha: mergeBenchLanded.landedSha,
      targetBranch: mergeBenchLanded.targetBranch,
      strategyUsed: mergeBenchLanded.strategyUsed,
    });
    assert.equal(stackedMergeBench.ok, false);
    assert.equal(stackedMergeBench.refusalReason, "stacked_commits");
    assert.equal(
      stackedMergeBench.manualRevertCommand,
      `git revert ${landingMergeSha}..${mergeBenchLanded.landedSha} && git revert -m 1 ${landingMergeSha}`,
    );

    // Execute both steps of the returned manual revert command and verify clean rollback!
    await gitExec(repoRoot, [
      "revert",
      "--no-edit",
      `${landingMergeSha}..${mergeBenchLanded.landedSha}`,
    ]);
    await gitExec(repoRoot, [
      "revert",
      "--no-edit",
      "-m",
      "1",
      landingMergeSha,
    ]);
    assert.equal(
      fs.existsSync(path.join(repoRoot, "bench/sherpa-merge-anc.mjs")),
      false,
    );
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/m.ts"), "utf8"),
      "export const m = 0;\n",
    );
    assert.equal(fs.existsSync(path.join(repoRoot, "src/n.ts")), false);
    assert.equal(
      await fsp.readFile(path.join(repoRoot, "src/z.ts"), "utf8"),
      "export const z = 5;\n",
    );
  });
});
