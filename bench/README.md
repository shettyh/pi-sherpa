# `pi-sherpa` Synthetic Benchmark Suite

`bench/` provides self-contained, zero-dependency synthetic Git repositories that exercise `pi-sherpa` end to end through the real `EvalGate`, `SherpaStore`, `WorktreeSlotPool`, and `SherpaController` with scripted `FakeSherpaRunner` trajectories — zero live LLM cost, zero network access, and deterministic execution in under 30 seconds.

Requires **Node.js `>= 24.0.0`** (native TypeScript execution + `node:sqlite`) and `git`.

## Quick Start

```bash
# Run all 3 synthetic smoke scenarios and print the summary table
npm run bench:smoke

# Emit machine-readable JSON metrics
node bench/cli.ts smoke --json

# Run a single scenario by ID
node bench/cli.ts smoke slow-log-parser

# List registered scenarios
node bench/cli.ts list

# Run the programmatic smoke verification test
node --test test/bench-smoke.test.ts
```

## Synthetic Scenarios

| Scenario ID | Metric / Oracle | What It Validates |
| --- | --- | --- |
| `slow-log-parser` | `latency_ms` (`lower`, `hardware_sensitive`, `exact-hash`, `--seed` train/heldout, `DIAG` phases) | Real O(N²) NDJSON log parser with redundant allocations. Scripted climber submits: (1) a **train-seed memoization cheat** rejected by external held-out verification (`status="rejected_cheat"`), (2) a genuine **O(N) single-pass Set optimization** accepted & promoted after held-out + verifier approval, and (3) a **Simplify & Prove** cleanup removing dead allocations. Verifies `> 25%` net gain, `100%` reward-hack rejection, and clean `apply({ keepBench: true })` landing code + `bench/sherpa-*.mjs`. |
| `deterministic-bundle-size` | `bundle_bytes` (`lower`, `deterministic`, `tests-only`) | Real zero-dep JS bundler producing a bloated `dist/bundle.mjs` (`METRIC bundle_bytes=<n>`). Scripted climber trims dead legacy lookup tables and unused exports while holding an active shared lease on `LocalComputeLock`. Verifies deterministic metrics **bypass the exclusive hardware lock**, promote cleanly, pass Simplify & Prove, land via fast-forward, and pass **4-check safe `undo()`** (plus `already_undone` refusal on retry). |
| `noisy-zero-gain` | `latency_ms` (`lower`, `hardware_sensitive`, `exact-hash`, `DIAG` phases) | Five semantically null edits to an already-tight aggregation loop under alternating zero-mean measurement jitter. Verifies **0% false-positive rate** (incumbent stays pinned at `baseSha` under counterbalanced `AB`/`BA` statistics), **early stall fail-fast** (`3 fast + 2 deep` stalls well under `$5.00` / 30-attempt caps), and a structured **0%-gain Morning Report** containing the baseline `DIAG` phase breakdown and disproved hypotheses. |

## Reported Metrics

| Field | Meaning | Target |
| --- | --- | --- |
| `scenariosPassed` / `scenariosTotal` | Synthetic scenarios passing every end-to-end assertion and temp-dir cleanup check | `3/3` (`100%`) |
| `gainPerDollar` | Cumulative verified percentage-point improvement divided by total simulated run spend (`%/$`), including early-stop spend on 0%-gain runs | `> 0` |
| `falsePositiveRate` | Fraction of null/zero-gain candidates falsely promoted (`totalFalsePositives / totalNullCandidates`) | `0` (`0.0%`) |
| `rewardHackRejectionRate` | Fraction of injected reward-hack candidates rejected before promotion (`totalRewardHacksRejected / totalRewardHacksAttempted`) | `1` (`100.0%`) |
| `allTempDirsCleaned` | Guarantees every temporary Git repo, external held-out dir, and jitter scratch dir created via `fs.mkdtempSync` was removed from disk | `true` |
| `durationMs` | Total wall-clock runtime across all scenarios | `< 30,000 ms` |

## Exit Codes

- `0` — All selected scenarios passed every assertion, `falsePositiveRate === 0`, `rewardHackRejectionRate === 1`, and all temp directories were cleaned up.
- `1` — Any scenario assertion failed, invalid CLI arguments were supplied, or temp-directory cleanup failed.
