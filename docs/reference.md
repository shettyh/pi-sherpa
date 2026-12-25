# pi-sherpa Command, Tool & Configuration Reference

This reference covers how `pi-sherpa` runs autonomous hill-climbing and software optimization in Pi, the 3 `/sherpa` slash commands and chat workflows, the interactive below-editor widget and `pi-troop` coexistence rules, model configuration, statistical gating and anti-cheat verification, orchestrator tools, smart landing and safe undo, headless `pi -p` operation, and local storage.

---

## How an Optimization Run Works

**Your main Pi window stays the orchestrator, while a deterministic in-process controller (`SherpaController`) owns the optimization loop with zero main-LLM wakeups per iteration.** Pi keeps all normal editing and shell tools at all times, and `pi-sherpa` adds zero context tokens or UI chrome when idle.

1. **Phase 0: Measurability Gate & 15-Second Brief (`sherpa_scout`):**
   - **Ambiguity check:** If `<goal>` is broad (e.g., *"optimize my app"*), `sherpa-scout` inspects the repository and returns a compact numbered pick-list of measurable targets with detected baselines before drafting a harness.
   - **Harness discovery or drafting:** `sherpa-scout` locates an existing benchmark/eval command or drafts a single parameterized ephemeral harness under `.pi/sherpa/bench.<ext>` (git-excluded) supporting `--seed` / `--scale` and emitting `METRIC <name>=<val>`, optional `DIAG <phase>=<ms>`, and optional `ORACLE_HASH` / `ORACLE_VALUE` lines.
   - **Baseline calibration (0 climber tokens):** `EvalGate.calibrateBaseline` runs `fullTestCommand` once, then runs 1 unmeasured warmup + 5 measured baseline trials (with Quiet-CPU pre-flight for `hardware_sensitive` metrics), computing median, MAD, robust CV, median trial duration, golden oracle digest/value (verified deterministic across all trials), and median phase diagnostics.
   - **Measurability refusal:** If baseline tests fail, baseline `CV > 4%` (`hardware_sensitive`), the benchmark relies on unstable external network/I/O, the baseline oracle is non-deterministic, or negative samples occur, `pi-sherpa` refuses to start the loop (0 climber tokens spent) and returns a diagnostic listing the exact blockers.
   - **15-second Brief:** When measurable, `pi-sherpa` presents a 6-line confirmation Brief (Command, Baseline ± MAD / CV / min detectable gain, Workload, Oracle + full tests + held-out status, Editable/Locked scope, Stop rules) and waits for confirmation before calling `sherpa_start`.

2. **Two Warm Equal-Length Worktree Slots (`slot-a` & `slot-b`):**
   - Instead of spawning parallel build worktrees that contend for CPU/RAM and skew timings, `WorktreeSlotPool` pins exactly two reusable detached worktrees with equal-length paths:
     - `.pi/sherpa/slots/a` — current **incumbent winner** SHA.
     - `.pi/sherpa/slots/b` — reset to incumbent before each **candidate** edit and evaluation.
   - **Allowlist cache hygiene:** Every slot reset aborts lingering git operations, runs `git reset --hard <sha>`, hashes all lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `go.sum`, `uv.lock`, `poetry.lock`) to invalidate dependency caches whenever lockfiles change, runs `git clean -ffdx` preserving only allowlisted dependency directories (default `["node_modules", ".venv", "venv"]`), wipes nested `.cache` directories inside preserved dep dirs (up to depth 2), sweeps compiled/incremental artifacts (`dist/`, `build/`, `__pycache__/`, `.cache/`, `*.tsbuildinfo`, `*.pyc`, `*.sqlite-wal`, `*.sqlite-shm`), and bumps `mtime`/`atime` (`utimes`) on changed tracked files to prevent same-second 1s timestamp staleness.

3. **Multi-Fidelity Fast-Fail Eval Gate (`EvalGate`):**
   - Candidates flow through 6 controller-owned stages (fast failures exit before expensive checks):
     1. **Layer 1 Integrity + Diff-Hunk Dedupe** (0 LLM tokens)
     2. **Smoke Check** (optional `smokeCommand`, shared compute lock)
     3. **Stage 1 Fast Screen** (1 warmup/slot + 1 rolling warm `AB` pair against `slot-a`)
     4. **Full Correctness Gate** (`fullTestCommand`, shared compute lock)
     5. **Stage 2 Counterbalanced Paired A/B Confirmation** (`K = 6` pairs, auto-extending to `K = 10` on borderline CIs, under Quiet-CPU stability protection)
     6. **External Held-Out Seed Verification & Layer 2 `sherpa-verifier` Audit** (on `> 20%` anomalous jumps and final landing)

4. **Greedy + Diagnostic Escalation (`fast` → `deep`) & Prompt-Cached Field Notes:**
   - **Default budget (`DEFAULT_RUN_BUDGET`):** `30m` (`1_800_000` ms), `$5.00`, `30` attempts, `fastStallLimit = 3`, `deepStallLimit = 2`.
   - **State machine (`src/search-policy.ts`):** Starts on greedy `fast` climbing (consuming optional Iter-0 `roadmap` hints). After `3` consecutive non-improving `fast` attempts, escalates to `deep`. A `deep` climber (or optional `sherpa-advisor`, consulted when `models.advisor` is set and `deepStalls > 0`) may queue up to `2` orthogonal follow-up hypotheses for focused `fast` runs before counting as a deep stall. Any accepted win resets both `fastStalls` and `deepStalls` to `0`, clears queued follow-ups, and returns to `fast`. Hitting `deepStallLimit` (`2`) triggers early-stop finalization.
   - **Budget exhaustion checkpoint:** By default (`budgetExhaustedPolicy: "pause"`), reaching `maxBudgetUsd` pauses the run as a human checkpoint (`pauseReason: "budget_exhausted"`) and wakes Pi once so you can add budget and resume, inspect, or land. Reaching `maxWallClockMs`, `maxAttempts`, or `deepStallLimit` proceeds directly to finalization.
   - **Prompt caching & failure-typed ledger (`src/field-notes.ts`):** Every fresh `sherpa-climber` receives a **byte-identical immutable static prefix** (goal, scope, eval contract, baseline architecture summary, Iter-0 roadmap, atomic hypothesis schema — never leaking `heldoutConfigPath` or dynamic metrics) followed by bounded dynamic Field Notes (`<= 12,000` chars; Base-Camp phase diagnostics `<= 1,600` chars captured only on promoted winners) containing:
     - **Proven Wins** — 1-line summary of kept optimizations.
     - **(A) Valid Regressions** — Built & passed tests, but slower/flat or exceeded RSS → avoid repeating `(hotspot, mechanism)`.
     - **(B) Build/Test Failures** — Compile, syntax, test, oracle, or timeout failures → **explicitly eligible to retry** once the recorded bug is fixed.
     - **(C) Noise / Inconclusive** — Positive delta within the noise floor or unstable host.
     - **(D) Rejected (Anti-Cheat)** — Forbidden shortcuts blocked by Layer 1, held-out, or `sherpa-verifier`.
   - **Atomic hypothesis + micro-fix contract:** Climbers commit to one atomic hypothesis (`targetHotspot`, `singleMechanism`, `expectedDelta`, `rationale`) and get 1–2 quick internal smoke/build micro-fix turns inside `slot-b` before exiting cleanly for authoritative controller evaluation.

5. **Automatic Simplify & Prove, Morning Report & Smart Landing:**
   - When the loop finishes with a winner (`incumbentSha !== baseSha`), the controller enters `verifying_final` and automatically runs a 1-shot `deep` **Simplify & Prove** pass on the squashed `base..winner` diff to remove dead or superseded code.
   - The simplified candidate is proved via dep-only clean-build resets + paired A/B against the pre-simplification winner (accepted when it does not regress: `ci95High >= 0` and `relativeDelta >= -max(0.01, noiseFloor)`), then verified against `base` via **clean build + full test suite + paired A/B + external held-out seed + final read-only `sherpa-verifier` audit**.
   - If simplification regresses or fails verification, the controller automatically falls back to clean-build verification of the pre-simplification winner (and, if needed, the remaining top-3 retained checkpoints).
   - **Morning Report:** Presents **1 recommended merge-ready winner** with exact 95% CI, sign-flip `p`, pair count `K`, verification badges, and any alternate checkpoints tucked into a single 1-line footnote (`say "compare" to inspect ...`). On 0%-gain runs, surfaces baseline phase breakdown, disproved hypotheses, build/test failures, rejected shortcuts, and structural unlock notes.

---

## Slash Commands (`/sherpa`) & Chat Workflows

`pi-sherpa` exposes **3 commands and 0 flags**. Typing `/sherpa ` offers tab completions for `models` and `stop`.

| Command | Behavior |
| --- | --- |
| `/sherpa <goal>` | When idle: sends `<goal>` to Pi's main window to run Phase 0 scouting and calibration. When a run is actively `running` or `verifying_final`: queues `<goal>` **directly into SQLite as a steering note (0 LLM tokens)** for the very next climber iteration. When `paused`: forwards `<goal>` into chat (`deliverAs: "steer"`) so commands like `"add $5 and resume"` work seamlessly. Multi-word text starting with `models` or `stop` parses as a goal. Bare `/sherpa` shows active status or a 3-line usage hint. |
| `/sherpa models` | Opens the unified model picker overlay saved to `~/.pi/agent/sherpa.json` (select-dialog wizard in non-TUI UI modes; formatted summary in headless mode). |
| `/sherpa stop` | Deterministic **0-LLM kill switch** (never invokes the main LLM): cancels active subagent & eval process group, cleans temporary worktree slots, preserves base & best checkpoint Git refs, and dismisses the widget. |

### Natural-Language Chat Workflows

Everything beyond the 3 slash commands happens naturally in chat:

- **Inspect & compare:** *"show status"*, *"show top runs"*, *"compare winner with run 4"*, *"show the diff"*, *"show the hypothesis ledger"*, *"show the brief"* → `sherpa_inspect`.
- **Land:** *"land"* → `sherpa_control(action="apply")` (3-tier smart landing).
- **Land + keep benchmark:** *"land + keep bench"* → `sherpa_control(action="apply", keepBench=true)` (lands winning code and commits the calibrated ephemeral harness into `bench/sherpa-<slug>.<ext>` or an explicit `benchDestPath`).
- **Safe undo:** *"undo"* or *"undo last sherpa landing"* → `sherpa_control(action="undo")` (4-check safe revert).
- **Live steering:** *"focus on allocations, don't change public types"* (or `/sherpa focus on allocations`) → `sherpa_control(action="steer", message=...)`.
- **Budget / cap top-ups:** *"add $5 and resume"* or *"add 10 more runs and resume"* → `sherpa_control(action="resume", addBudgetUsd=5)` (human-initiated turns only).

---

## Interactive Below-Editor Widget & `pi-troop` Coexistence

While a run is active or warm, `pi-sherpa` mounts a focusable widget below Pi's editor under widget key `"pi-sherpa"` without replacing Pi's editor or disturbing prompt history.

### Collapsed & Expanded Views

- **Collapsed mode (strictly `<= 4` lines):**
  ```text
  ▲ Sherpa (query planner) · best -29.4% (142ms → 100ms) ▂▃▄▅▆▇ · run 9/30 · $1.42/$5.00 · Alt+S
    ● trying  run #9 [fast]  pre-size hash join buckets
    ✓ winner  run #6  100.4ms (-29.4%, 95% CI [-31.2%, -27.5%], p=0.031)
  ```
  - Line 1 automatically adapts width on narrow terminals; the Unicode sparkline (`▁▂▃▄▅▆▇█`) normalizes across both `"lower"` and `"higher"` directions so taller bars always mean improvement.
  - Line 2 displays live plain-engineering state (`trying`, `verifying`, `waiting for quiet CPU`, `paused`, `completed`, `stopped`, `failed`, `scouting`, `awaiting approval`), current eval stage (`integrity check`, `smoke test`, `fast screen`, `full tests`, `paired A/B`, `held-out seed`, `anti-cheat audit`), active hypothesis/action, and pending steer count.
  - Line 3 shows the latest verified winner with 95% CI and sign-flip `p`.
  - Line 4 (when needed, capped at 4 lines total) surfaces persistent attention banners (`error`, `budget cap reached`, `paused`, `anti-cheat blocked`, `verifier warning`, or `landed on review branch`).
- **Expanded mode (`MAX_EXPANDED_ROWS = 10` visible rows, scrollable):** Lists the active `live` attempt row, retained `winner` and `runner-up` checkpoints, and up to `15` recent ledger attempts (newest first), or a `run overview` row before the first attempt starts.
- **Detail / Stream Overlay (`SherpaDetailOverlayComponent`):** Opens a centered `96% × 94%` scrollable pane showing per-attempt live stream entries (buffered up to `200` entries per attempt), checkpoint Git ref / diff summary / hotspot diagnostics, or full attempt hypothesis + paired A/B stats + verifier findings. Includes a bottom `> ` bar to queue steering notes directly into SQLite (`0 LLM tokens`) while the run is non-terminal (read-only once terminal).

### Navigation & Controls

| Action | Keys / Mouse |
| --- | --- |
| Focus / toggle expanded widget from main editor | `Alt+S` anytime (even with draft text), left-click the collapsed widget header, OR `↓` / macOS `Option+S` (`ß`) **only** when the widget is mounted with selectable rows, no overlay/autocomplete is open, and the main editor is focused & strictly empty |
| Move selection in expanded widget | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` |
| Open detail / live stream overlay | `Enter` on selected row, or left-click any item row in expanded mode |
| Return to main editor from expanded widget | `↑` at row 0, `Esc`, `Alt+S`, `ß`, left-click header, or **type any normal printable character** (immediately returns focus to the editor and forwards the keystroke without dropping it) |
| Scroll inside detail / stream overlay | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` (when command bar is empty), or mouse wheel |
| Switch between live / checkpoints / attempts in overlay | `←` / `→` (when command bar is empty) |
| Queue steering note from overlay | Type a message in the bottom `> ` bar and press `Enter` (non-terminal runs only) |
| Close overlay and return to editor | `Esc`, or type `/back` or `/main` in the bottom bar |

### SQLite `/reload` Recovery & Hydration

- On `session_shutdown` / `/reload`, `pi-sherpa` **never** calls `controller.stop()` — it disposes the runner and closes SQLite cleanly so persisted runs survive reloads.
- On `session_start`, `pi-sherpa` subscribes to `subagents:rpc:v1:ready` and retries transient `pi-subagents` load-order races with `[250ms, 1000ms]` backoff, opens any active run from `.pi/sherpa/<runId>/state.sqlite`, marks interrupted `running`/`evaluating` attempts as `aborted` (preserving spent USD and releasing unconsumed steering notes), resets `slot-a` and `slot-b` to `incumbentSha`, reconstructs `SearchPolicyState`, hydrates the widget immediately with full sparkline, checkpoints, and attempts (`hydrateFromSnapshot`), and auto-resumes `running`/`verifying_final` runs (keeping `paused` runs paused with a notification).

### `pi-troop` Coexistence Guarantees

1. **Aggressive idle dismissal:** Once a run completes or fails, the first unrelated user chat prompt automatically dismisses the `"pi-sherpa"` widget, detaches `onTerminalInput`, and clears warm context (`0` tokens when idle) so `↓` is never starved for `pi-troop`.
2. **Strict `↓` & macOS `ß` guard (`shouldEnterSherpaWidgetOnTerminalInput`):** Consumes `↓` and `ß` **only** when `"pi-sherpa"` is mounted, has selectable rows, no overlay or autocomplete is open, the widget is not already focused, the main editor holds focus, and `editorText === ""`. Never intercepts `ß` while typing or when unmounted.
3. **Never binds `Alt+↓` (`alt+down`):** Explicitly rejected so it never collides with Pi's `app.models.reorderDown`.
4. **Active `.pi/troop/` mutual exclusion:** `sherpa_start`, `sherpa_control(action="resume")`, `sherpa_control(action="apply")`, and controller auto-resume inspect `<repoRoot>/.pi/troop/` (`active.lock`/`.lock`, `active.json`, and per-run `state.sqlite`/`state.json`/`run.json`) and refuse to start, resume, or land while a non-terminal `pi-troop` wave is active.
5. **No `FleetRunsPublisher` in v0.1:** Avoids duplicate FleetView rows alongside `pi-troop`.

---

## Model Configuration & Role Matrix

By default (`{}` or missing `~/.pi/agent/sherpa.json`), **all standard roles (`scout`, `verifier`, `climber`) inherit your active Pi session model**, while optional **`advisor` defaults to `off`** (zero extra calls, cost, or prompts unless explicitly set).

### File Format (`~/.pi/agent/sherpa.json`)

```json
{
  "models": {
    "scout": "anthropic/claude-haiku-4-5",
    "verifier": "anthropic/claude-opus-4-6:high",
    "climber": {
      "fast": "anthropic/claude-sonnet-4-5",
      "deep": "anthropic/claude-opus-4-6:high"
    },
    "advisor": "anthropic/claude-opus-4-6:high"
  }
}
```

- **Allowed top-level keys:** `models` (and optional `$schema`). Unknown keys, slots, or climber tiers are strictly rejected.
- **Minimal atomic persistence:** Writes atomically via a sibling temp file + rename (`0o700` directory, `0o600` file). Clearing a slot omits it; `{ "climber": { "default": "p/m" } }` collapses to `"climber": "p/m"`; an empty `models` object collapses to `{}`.
- **Model specs & thinking suffixes:** Values use `provider/model` or `provider/model:<thinking>` where `<thinking>` is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Colons inside model tags are preserved (e.g., `ollama/qwen2.5:32b` vs. `ollama/qwen2.5:32b:high`). Standalone `:thinking` or bare thinking levels without an explicit model ID are rejected.
- **Graceful inheritance chain (never silently downgrades `deep` to `fast`):**
  - `scout` → `models.scout ?? models.default ?? <session>`
  - `verifier` → `models.verifier ?? models.default ?? <session>`
  - `climber("fast")` → `models.climber.fast ?? models.climber.default ?? models.default ?? <session>`
  - `climber("deep")` → `models.climber.deep ?? models.climber.default ?? models.default ?? <session>`
  - `advisor` → `models.advisor` **only** (**default `off`** — never inherits `models.default` or `<session>`; `"inherit"` is rejected; use `"off"` or clear it to disable)

### Managing Models with `/sherpa models`

Run `/sherpa models` to open the overlay picker (`80% × 85%`):

- **8 slots:** `Default (all roles)`, `Scout`, `Verifier`, `Climber (default)`, `Climber (fast)`, `Climber (deep)`, `Advisor (off by default)`, and `Reset all to inherit`.
- **Main list controls:** `Enter`/`Space` (or click) opens the model picker; `r` adjusts reasoning on an explicitly overridden reasoning-capable slot; `Backspace` clears back to `inherit` (or `off` for Advisor); `Esc` / `Ctrl+C` closes.
- **Model picker controls:** Type to filter available models (`Ctrl+U` or `Esc` clears filter; `Esc` again returns), select `Custom provider/model...` to enter an explicit spec, or choose `Inherit (clear override)` / `Off (disabled)`.
- **1-keypress reasoning picker:** Selecting a reasoning-capable model offers quick hotkeys: `[d]` `default`, `[o]` `off`, `[i]` `minimal`, `[l]` `low`, `[m]` `medium`, `[h]` `high`, `[x]` `xhigh`, `[a]` `max`. Non-reasoning models save immediately.
- **Fallbacks:** Non-TUI UI modes (e.g., RPC without `ctx.ui.custom`) run a `ctx.ui.select` wizard; headless (`!ctx.hasUI`) prints a formatted summary via `ctx.ui.notify`.

### Subagent Role Matrix

`pi-sherpa` uses **`pi-subagents` foreground delegation** (`prompt-template:subagent:request`, `context: "fresh"`, `intercomBridge: { mode: "off" }`, `result: { kind: "structured", schema }`) rather than detached RPC (`subagents:rpc:v1:request`), guaranteeing zero main-LLM wakeups per iteration. Extension tools, commands, and hooks immediately early-return when `PI_SUBAGENT_CHILD === "1"`.

| Role | Tools | Execution Bounds | Purpose |
| --- | --- | --- | --- |
| `sherpa-scout` | `read`, `grep`, `find`, `ls`, `write` (scoped strictly to `.pi/sherpa/bench.<ext>` in Phase 0) | `toolBudget: { soft: 20, hard: 25 }`, `timeoutMs: 5m` | Repo inspection, ambiguity check, harness discovery/drafting, oracle recommendation, Iter-0 roadmap |
| `sherpa-climber` (`fast` / `deep`) | `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | `timeoutMs: 10m`, `stallTimeoutMs: 2m` (**never** receives `toolBudget` — programmatically stripped so edits cannot halt mid-write) | Implements 1 atomic hypothesis + 1–2 micro-fix turns inside `slot-b`, or 1-shot Simplify & Prove |
| `sherpa-verifier` | `read`, `grep`, `find`, `ls` | `toolBudget: { soft: 15, hard: 20 }`, `timeoutMs: 5m` | Fresh-context read-only anti-cheat & correctness audit on `> 20%` jumps and final landing |
| `sherpa-advisor` (default `off`) | `read`, `grep`, `find`, `ls` | `toolBudget: { soft: 15, hard: 20 }`, `timeoutMs: 5m` | Optional stronger-model plateau diagnosis when `deep` stalls (`deepStalls > 0`) |

### Environment Variables

| Variable | Description |
| --- | --- |
| `PI_SHERPA_GLOBAL_CONFIG` | Path to an alternate `sherpa.json` file overriding `~/.pi/agent/sherpa.json` (useful in CI or benchmarks). |
| `PI_SHERPA_NOTIFY` | Set to `0`, `false`, `off`, or `no` to disable local OS desktop notifications. |
| `CI` | Any non-empty value other than `0` / `false` automatically disables local OS notifications. |
| `PI_SUBAGENT_CHILD` | Set to `1` by `pi-subagents` inside child subagents; causes `pi-sherpa` to skip orchestrator command/tool/hook registration and suppress OS notifications. |

---

## Statistical Gating, Oracles, Held-Out Verification & Anti-Cheat

### Compute Serialization & Hardened Process Runner

- **Writer-priority RWLock (`LocalComputeLock`):** Builds and tests acquire shared leases; `hardware_sensitive` benchmark trials acquire an exclusive lease (draining in-flight shared jobs cleanly — never `SIGSTOP`). Strictly `deterministic` metrics bypass the exclusive lock.
- **Process-group isolation:** Every command spawns in its own POSIX process group (`detached: true`). Adaptive per-trial timeouts use `max(30_000 ms, ceil(4 × baselineTrialMs))` (test timeout default `120_000 ms`). On timeout or abort, the entire process group receives `SIGTERM`, a `2s` grace period, and `SIGKILL` across `-pid`.
- **OS QoS & normalized peak RSS:** On macOS, `hardware_sensitive` trials run under `/usr/sbin/taskpolicy -t 0 -l 0` when available. Peak memory is captured via `/usr/bin/time -l` (macOS, bytes) or `/usr/bin/time -v` (Linux, KiB × 1024) and normalized into bytes for `guardrails.maxRssBytes`.

### Counterbalanced Paired A/B Statistics (`src/stats.ts`)

- **Stage 1 fast screen:** 1 unmeasured warmup per slot + 1 rolling warm `AB` pair against `slot-a` (never compared against cold Phase 0). Fails fast if `relativeDelta < -max(2%, 2 × baselineCv)`.
- **Stage 2 confirmation:** 1 unmeasured warmup per slot + `K = 6` pairs with randomized balanced ordering (`3 AB` + `3 BA`). If the 95% CI clears `0` but straddles the noise floor (`0 < ci95Low < noiseFloor <= ci95High`), automatically appends `4` balanced pairs (`K = 10`, total `5 AB` + `5 BA`).
- **Direction-aligned log-ratio:**
  - `direction = "lower"`: $d_i = \ln(A_i / B_i)$
  - `direction = "higher"`: $d_i = \ln(B_i / A_i)$
  - Positive $d_i$ always means candidate `B` improved over incumbent `A`.
- **Acceptance criteria (all must hold):**
  1. Two-sided 95% paired Student-$t$ confidence interval lower bound `ci95Low > 0` (mapped to relative scale $e^x - 1$).
  2. Exact two-sided paired sign-flip permutation `p < 0.05` (exact $2^K$ enumeration for $K \le 16$: at $K = 6$, all-positive gives $p = 2/64 = 0.03125$; deterministic Monte Carlo for $K > 16$).
  3. Point relative improvement $e^{\bar{d}} - 1 \ge \text{noiseFloor} = \max(0.01,\ 1.5 \times \text{CV}_{\text{session}})$.
  4. Typed oracle passes on every trial and peak RSS $\le$ `guardrails.maxRssBytes` (when set).

### Metric Extractors & Typed Oracles

- **Metric extraction (`contract.metric.extract`):**
  - `"metric_line"` — parses the last `METRIC <name>=<val>` line from stdout (falling back to stderr).
  - `"wall_clock_ms"` — uses measured process wall-clock duration in milliseconds.
  - `{ regex: string }` — extracts capture group 1 as a finite number.
- **Phase diagnostics:** `DIAG <phase>=<ms>` lines on stdout are aggregated by median across trials.

| Oracle Mode | Protocol & Verification |
| --- | --- |
| `exact-hash` | Accepts explicit `ORACLE_HASH <hex>` (8–128 hex chars), or `ORACLE_VALUE <json>` (recursively key-sorted canonical JSON → SHA-256), or fallback canonical JSON / sorted non-control stdout lines → SHA-256 compared against baseline `goldenDigest`. |
| `numeric-tol` | Compares finite numeric scalar or array from `ORACLE_VALUE <json>` (or JSON stdout) against baseline `goldenValue` within `|actual - expected| <= absoluteTolerance + relativeTolerance * |expected|` (defaults: `rtol = 1e-6`, `atol = 1e-9` if neither is set; rejects `NaN`/`Infinity`). |
| `tests-only` | Requires exit code `0` on every trial plus passing `fullTestCommand`. |

### Stability-Based Quiet-CPU Watchdog

- **Pre-flight check:** For `hardware_sensitive` metrics, samples host CPU via `os.cpus()` deltas over `200ms`. If busy load `> 25%`, emits `waiting for quiet CPU` (and a `quiet_cpu` scrollback milestone) and backs off exponentially: `10s → 20s → 40s` (hard cap `3` retries).
- **Within-session stability check:** After each paired A/B batch, checks `withinSessionCv <= 4%` and paired log-ratio robust spread `<= 6%` (sharing the 3-retry backoff budget). **Never compares against frozen cold Phase 0 latency**, preventing thermal-throttling deadlocks. If still unstable after 3 retries, discards the attempt as `failureType: "noise"`.

### External Held-Out Verification & Anti-Cheat Layers

1. **Layer 1 Deterministic Integrity Gate (every attempt, 0 LLM tokens):**
   - Rejects empty diffs, edits to `lockedPaths`, on-disk `lockedFileHashes` SHA-256 mismatches, edits outside `editablePaths`, dependency manifest/lockfile changes (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, lockfiles, etc.) unless `guardrails.allowNewDependencies === true`, git submodules, symlinks escaping the worktree or targeting `lockedPaths`, and duplicate canonical `diffHunkHash`es already evaluated in SQLite.
2. **External Held-Out Seed Verification:**
   - Stored outside the workspace at `~/.pi/agent/sherpa/sessions/<runId>/heldout.json` (`0o700` dir / `0o600` file, enforced outside `repoRoot` via `isPathOutsideRepo`, never exposed in climber prompts).
   - Substitutes/appends `--seed` / `--scale` / `extraArgs` (or runs custom `command` + `env`) across paired held-out trials (default `2` pairs for `hardware_sensitive`, `1` for `deterministic`).
   - Runs automatically on anomalous single-step gains (`> 20%`) and on final landing verification (`forceHeldout: true`).
   - Marks `rejected_cheat` if the held-out oracle fails, produces negative metrics, or an anomalous `> 20%` train gain vanishes on held-out (`< 1%`); discards as regression if held-out regresses (`< -2%`).
3. **Layer 2 Fresh-Context Verifier (`sherpa-verifier`):**
   - Strictly read-only audit triggered on `> 20%` single-step jumps and final landing verification.
   - Audits for cross-call memoization, dropped validation/error handling, numeric precision loss, concurrency races, and public API breakage; returns `{ verdict: "approve" | "flag_warning" | "reject_cheat", reason, findings? }`. Rejections are persisted to the ledger's `(D) Rejected (Anti-Cheat)` section.

---

## Orchestrator Tools

`pi-sherpa` registers **4 tools** in your main Pi session (never inside spawned subagents). Pi invokes these automatically during conversation.

### 1. `sherpa_scout` (Phase 0 Discovery, Calibration & Measurability Gate)

Runs `sherpa-scout`, executes deterministic baseline calibration (`EvalGate.calibrateBaseline`), enforces the Measurability Gate (`assessMeasurability`), and returns either an ambiguity pick-list, a measurability refusal diagnostic, or a calibrated `EvalContract` + 15-second Brief ready for user confirmation.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `goal` | `string` | Yes | Plain-English optimization goal (min length 1). |
| `selectedTargetId` | `string` | No | Target ID selected by the user from a prior ambiguity pick-list. |
| `evalCommand` | `string` | No | Explicit benchmark/eval command override. |
| `smokeCommand` | `string` | No | Explicit fast build/smoke check command override. |
| `fullTestCommand` | `string` | No | Explicit full correctness test suite command override. |
| `editablePaths` | `string[]` | No | Repo-relative editable paths or globs. |
| `lockedPaths` | `string[]` | No | Repo-relative locked paths or globs. |
| `metric` | `ScoutMetricOverride` | No | Explicit metric parser spec: `{ name, unit, direction: "lower" \| "higher", kind: "hardware_sensitive" \| "deterministic", extractMode: "metric_line" \| "wall_clock_ms" \| "regex", extractRegex? }`. |
| `oracle` | `OracleSpec` | No | Explicit oracle spec: `{ mode: "exact-hash" \| "numeric-tol" \| "tests-only", relativeTolerance?, absoluteTolerance? }`. |
| `cacheAllowlist` | `string[]` | No | Dependency directories preserved across slot resets (default `["node_modules", ".venv", "venv"]`). |
| `maxRssBytes` | `number` | No | Optional peak RSS guardrail in bytes (`> 0`). |
| `allowNewDependencies` | `boolean` | No | Allow dependency manifest/lockfile changes (default `false`). |
| `budget` | `BudgetOverrides` | No | Optional `{ maxWallClockMs?, maxBudgetUsd?, maxAttempts?, fastStallLimit?, deepStallLimit? }`. |
| `hasUnstableExternalDependency` | `boolean` | No | Set `true` if the benchmark relies on unstable external network/I/O (triggers Measurability Gate refusal). |
| `skipScoutAgent` | `boolean` | No | Skip spawning `sherpa-scout` when `evalCommand`, `fullTestCommand`, and `metric` are already explicitly provided. |

### 2. `sherpa_start` (Validate Contract & Start Autonomous Loop)

Validates the approved `EvalContract` and `CalibrationResult`, checks mutual exclusion against active `.pi/troop/` waves and existing active `pi-sherpa` runs, computes and verifies on-disk `lockedFileHashes`, writes any external `heldoutConfig` outside `repoRoot`, and starts `SherpaController`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `goal` | `string` | Yes | Plain-English optimization goal (min length 1). |
| `contract` | `EvalContract` | Yes | Approved contract: `{ evalCommand, smokeCommand?, fullTestCommand, metric: { name, unit, direction, kind, extract }, oracle, editablePaths, lockedPaths, lockedFileHashes?, heldoutConfigPath?, cacheAllowlist?, guardrails?: { maxRssBytes?, allowNewDependencies? }, ephemeralHarnessPath? }`. |
| `calibration` | `CalibrationResult` | Yes | Baseline calibration stats: `{ samples (min 1), median, mad, cv, trialDurationMs, goldenDigest?, phaseDiagnostics?, warning? }`. |
| `budget` | `BudgetOverrides` | No | Optional `{ maxWallClockMs?, maxBudgetUsd?, maxAttempts?, fastStallLimit?, deepStallLimit? }` (defaults: `30m`, `$5.00`, `30`, `3`, `2`). |
| `heldoutConfig` | `HeldoutConfig` | No | Optional `{ seed?, scale?, extraArgs?, command?, env?, goldenDigest?, pairCount? }` written outside the repo to `~/.pi/agent/sherpa/sessions/<runId>/heldout.json`. |
| `baselineArchitectureSummary` | `string` | No | Static Phase 0 architecture summary embedded into the prompt-cached prefix (inherited from cached scout brief if omitted). |
| `roadmap` | `string[]` | No | Static Iter-0 optimization directions (inherited from cached scout brief if omitted). |
| `goldenValue` | `unknown` | No | Baseline numeric oracle golden value for `numeric-tol` (inherited from cached scout brief if omitted). |
| `wait` | `boolean` | No | Block until settled and return the Morning Report. Defaults to `false` in interactive TUI and `true` in headless `pi -p` (`!ctx.hasUI`). Respects `AbortSignal` (detaches while run continues in background). |

### 3. `sherpa_inspect` (Read-Only Run Inspection)

Annotated with `readOnlyHint: true`. Queries the active or most recent run (and cached Phase 0 brief for `action="brief"`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"status" \| "ledger" \| "attempt" \| "diff" \| "logs" \| "brief"` | Yes | Read-only view to return. |
| `attemptId` | `integer` (`>= 1`) | No | Required for `action="attempt"`; optional for `action="diff"` to inspect `parentSha..candidateSha` instead of `base..winner` (patches truncated at `16,000` chars). |
| `limit` | `integer` (`1..200`) | No | Maximum entries for `action="logs"` (default `20`) or `action="ledger"` (default `50` per section). |

### 4. `sherpa_control` (Run Lifecycle Mutations)

Controls pause, resume, steering, landing (`apply`), safe revert (`undo`), and stop.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"pause" \| "resume" \| "steer" \| "apply" \| "undo" \| "stop"` | Yes | Lifecycle mutation to perform. |
| `message` | `string` | No | Plain-English steering note (required for `action="steer"`) or optional pause reason (`action="pause"`). |
| `keepBench` | `boolean` | No | For `action="apply"`: copy `ephemeralHarnessPath` into the repository and commit it alongside the winning code. |
| `benchSlug` | `string` | No | Optional slug for the kept benchmark path (`bench/sherpa-<slug>.<ext>`). |
| `benchDestPath` | `string` | No | Optional explicit repo-relative destination path when `keepBench=true`. |
| `targetSha` | `string` | No | Optional specific checkpoint SHA to land instead of the incumbent winner. |
| `fallbackBranchName` | `string` | No | Optional custom Tier 3 review branch name if direct landing falls back (default `sherpa/result-<runId>`). |
| `addBudgetUsd` | `number` (`> 0`) | No | For `action="resume"` (**human-initiated turns ONLY**): add USD to `maxBudgetUsd`. |
| `maxBudgetUsd` | `number` (`> 0`) | No | For `action="resume"` (**human-initiated turns ONLY**): set absolute `maxBudgetUsd` ceiling. |
| `maxAttempts` | `integer` (`>= 1`) | No | For `action="resume"` (**human-initiated turns ONLY**): set absolute `maxAttempts` ceiling. |
| `addAttempts` | `integer` (`>= 1`) | No | For `action="resume"` (**human-initiated turns ONLY**): add attempts to `maxAttempts`. |
| `maxWallClockMs` | `integer` (`>= 1`) | No | For `action="resume"` (**human-initiated turns ONLY**): set absolute `maxWallClockMs` ceiling. |
| `addWallClockMs` | `integer` (`>= 1`) | No | For `action="resume"` (**human-initiated turns ONLY**): add milliseconds to `maxWallClockMs`. |
| `wait` | `boolean` | No | For `action="resume"`: block until settled. Defaults to `false` in interactive TUI and `true` in headless `pi -p` (`!ctx.hasUI`). |

#### Autonomous Turn Budget Guard (`isAutonomousTurn`)

To prevent unattended wakeups or headless runs from self-raising spend or run limits:

- Turn origin (`"user"` vs. `"autonomous"`) is tracked across `before_agent_start`, `message_start`, and `agent_end` hooks (with session-branch fallback scanning for `pi-sherpa-wakeup` custom messages, and failing closed to autonomous when `!ctx.hasUI`).
- `sherpa_control` captures `isAutonomousTurn(ctx)` **synchronously before any `await`** so an asynchronous wakeup arriving mid-call cannot misclassify a user-initiated turn.
- On autonomous turns, `sherpa_control(action="resume")` strictly **refuses** any call modifying `addBudgetUsd`, `maxBudgetUsd`, `maxAttempts`, `addAttempts`, `maxWallClockMs`, or `addWallClockMs` (`humanDecisionRequired: true, refusedReason: "autonomous_budget_raise_forbidden"`), and refuses to auto-resume a `budget_exhausted` human checkpoint (`refusedReason: "human_checkpoint_requires_user"`).

---

## Smart Landing, Safe Undo, Notifications & Headless Mode

### 3-Tier Smart Landing (`landWinner`) & `keepBench`

Refuses direct mutation (falling straight to Tier 3) if a git `merge`/`cherry-pick`/`revert`/`rebase` is already in progress, `HEAD` is detached, or staged index edits exist. Otherwise lands in three non-destructive tiers:

1. **Tier 1 (`ff` — fast-forward):** When `HEAD` is still an ancestor of `targetSha` and no unstaged tracked edits overlap the winning diff, runs `git merge --ff-only`.
2. **Tier 2 (`merge` — clean 3-way merge):** When the branch moved forward and tracked files are clean, runs `git merge --no-edit`. On conflict, immediately aborts (`git merge --abort` / `git reset --merge`) without touching working files and falls through to Tier 3.
3. **Tier 3 (`branch` — review branch fallback):** Creates `sherpa/result-<runId>` (or `fallbackBranchName`, appending `-2`..`-20` on collision) pointing to `targetSha`, leaving your working tree and index untouched.

When `keepBench: true` on a Tier 1 or Tier 2 landing, `pi-sherpa` copies the calibrated ephemeral harness to `benchDestPath` or `bench/sherpa-<slug>.<ext>` (de-colliding with `-2`..`-20` unless identical) and commits it cleanly (`chore(sherpa): keep benchmark harness (<file>)`).

### 4-Check Safe Undo (`undoLanding`)

Reverting a directly landed run (`git reset --merge <preApplyHeadSha>`) succeeds **only** when all four checks pass:

1. **Not already undone** (`undoneAt` unset) and actually landed directly via Tier 1 or Tier 2 (Tier 3 review branches are not direct landings).
2. **Same checked-out branch** (`targetBranch`), not detached `HEAD`.
3. **No stacked commits** above `landedSha` (`HEAD === landedSha`).
4. **Clean working tree** — no in-progress git operations, no staged/unstaged tracked edits, and no untracked files outside `.pi/sherpa/` and `.pi/troop/`.

If any check fails, undo refuses safely and returns the exact `manualRevertCommand` (`git revert <pre>..<landed>`, `git revert -m 1 <landed>`, or `git revert <merge>..<landed> && git revert -m 1 <merge>` when a Tier 2 merge was followed by a `keepBench` commit).

### Scrollback Milestones, Wakeups & Local OS Notifications

- **Zero-token scrollback milestones (`pi-sherpa-milestone`):** Emitted via `pi.appendEntry` and strictly filtered to major lifecycle transitions (`MAJOR_MILESTONE_KINDS`: `start`, `calibration_ready`, `new_winner`, `escalate_deep`, `quiet_cpu`, `simplify_start`, `finalize`, `landed`, `paused`, `stopped`, `failed`). Routine attempt discards never spam scrollback.
- **Wakeups (`pi-sherpa-wakeup`):** Delivered via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` **only** on terminal `completed`/`failed` or human checkpoint pauses (such as `budget_exhausted`). Rendered as a compact scrollback banner, deduplicated per run, and strictly suppressed during `wait: true` or `!ctx.hasUI`.
- **Local OS notifications (`src/extension/notify.ts`):** Fired alongside interactive wakeups using non-blocking `execFile` (`5s` timeout, `child.unref()`) with strict argv separation (zero shell interpolation, zero AppleScript string injection):
  - **macOS:** `osascript` static `on run argv` template with `-- <title> <body> [subtitle]`.
  - **Linux:** `notify-send -- <title> <body>`.
  - Silently no-ops when `PI_SHERPA_NOTIFY` is `0`/`false`/`off`/`no`, in headless mode (`!ctx.hasUI`), in CI (`CI` set), inside subagent children (`PI_SUBAGENT_CHILD=1`), on unsupported platforms, or if the notification binary is absent.

### Headless (`pi -p`) Operation

- Pass your optimization goal directly as the `pi -p` prompt (not `/sherpa <goal>`).
- `sherpa_start` and `sherpa_control(action="resume")` default `wait` to `true` when `!ctx.hasUI`, blocking cleanly until settled and returning the Morning Report markdown directly (supporting `AbortSignal`).
- Async `pi-sherpa-wakeup` follow-ups and local OS notifications are suppressed in headless mode, and autonomous budget-cap modifications on `resume` are blocked.

---

## Storage, Git Refs & Requirements

### Filesystem & Git Layout

- **User model config:** `~/.pi/agent/sherpa.json` (`0o600`, overridable via `PI_SHERPA_GLOBAL_CONFIG`).
- **External held-out configs (outside repo):** `~/.pi/agent/sherpa/sessions/<runId>/heldout.json` (`0o700` dir / `0o600` file).
- **Per-repo run state (auto-added to `.git/info/exclude`):**
  - `<repoRoot>/.pi/sherpa/<runId>/state.sqlite` — `node:sqlite` WAL database storing `runs`, `checkpoints`, `attempts`, `trials`, and `steering_notes`.
  - `<repoRoot>/.pi/sherpa/slots/a/` and `<repoRoot>/.pi/sherpa/slots/b/` — equal-length warm worktree slots (plus `.lockhash-a` / `.lockhash-b` lockfile hash stamps).
  - `<repoRoot>/.pi/sherpa/bench.<ext>` — ephemeral parameterized benchmark harness (when auto-drafted in Phase 0).
- **Git refs:**
  - `refs/sherpa/<runId>/base` — pinned starting commit SHA.
  - `refs/sherpa/<runId>/cp-<attemptId>` — top-3 retained winning checkpoints (`DEFAULT_TOP_CHECKPOINTS_LIMIT = 3`).
  - `sherpa/result-<runId>` — non-destructive Tier 3 fallback review branch.

### Requirements & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi `>= 1.9.0`**, and **`pi-subagents >= 0.90.0`**.
- Requires a Git repository; commits in `slot-b` use `--no-verify` with fallback git identity (`pi-sherpa <pi-sherpa@local>`) when repo git identity is unset.
- Never locks out Pi's built-in tools or replaces Pi's editor component.
- Active runs survive `/reload` automatically via SQLite recovery.
