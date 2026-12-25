# pi-sherpa

Autonomous, statistically rigorous **hill-climbing and general software optimization** extension for [Pi](https://pi.dev). Point Pi at a measurable code optimization goal — latency, throughput, memory footprint, bundle size, build/test speed, kernels, or deterministic eval scores — approve a calibrated 15-second brief, and walk away while `pi-sherpa` iteratively optimizes, proves, and lands a clean diff.

## Install

```bash
pi install npm:pi-subagents
pi install npm:pi-sherpa
```

Or try for one session:

```bash
pi -e npm:pi-subagents -e npm:pi-sherpa
```

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

## Usage

In any Git repo inside Pi, run `/sherpa <goal>` or describe an optimization target in chat:

```text
/sherpa Speed up the JSON query planner without changing output
```

- **Measurability gate & 15-second Brief** — Discovers existing benchmarks or drafts a parameterized ephemeral harness, validates baseline tests and measurement noise (`CV <= 4%`), refuses unmeasurable targets before burning climber tokens, and confirms one compact brief.
- **Statistically rigorous hill-climbing** — Runs two equal-length warm worktree slots (`slot-a` incumbent, `slot-b` candidate) through a multi-fidelity Eval Gate with counterbalanced paired `AB`/`BA` log-ratio statistics, noise-floor gating, and a quiet-CPU watchdog — with zero main-chat wakeups per iteration.
- **Anti-reward-hacking built in** — Enforces locked-file SHA-256 hashes, dependency guards, typed correctness oracles (`exact-hash`, `numeric-tol`, `tests-only`), out-of-workspace held-out seeds, and fresh-context verifier audits on `> 20%` jumps and final landing.
- **Auto Simplify & Prove + smart landing** — Automatically consolidates `base..winner`, re-proves on a clean build + full tests + held-out seed, and lands via natural chat (`"land"`, `"land + keep bench"`, or 4-check safe `"undo"`).
- **Live sparkline widget & `pi-troop` coexistence** — Press `Alt+S` (or `↓` when the editor is empty) to inspect live attempts, checkpoints, and streams, or steer mid-run; coexists safely alongside [`pi-troop`](https://github.com/shettyh/pi-troop).
- **Zero-config models** — Inherits your active Pi session model by default; override per role (`Default`, `Scout`, `Verifier`, `Climber` `default`/`fast`/`deep`, and optional `Advisor` off by default) via `/sherpa models`.

## Commands

3 commands, 0 flags — everything else happens naturally in chat:

| Command | Description |
| --- | --- |
| `/sherpa <goal>` | Scout & calibrate a new optimization run, or steer the active run in plain English (0 LLM tokens while running). Bare `/sherpa` shows active status or usage. |
| `/sherpa models` | Configure models for `Default`, `Scout`, `Verifier`, `Climber` (`default` / `fast` / `deep`), and optional `Advisor` (off by default) in `~/.pi/agent/sherpa.json`. |
| `/sherpa stop` | Deterministic 0-LLM kill switch — aborts active climbers and eval process groups, cleans temporary worktrees, and preserves the best checkpoint ref. |

See the **[Reference](docs/reference.md)** for full lifecycle details, widget controls, statistical gating, anti-cheat layers, model config, orchestrator tools, and storage, and **[RFC-001: v0.1 Architecture](docs/rfc-001-v0.1-architecture.md)** for design rationale.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

Synthetic benchmark suite: [`bench/README.md`](bench/README.md).

## License

[Apache License, Version 2.0](LICENSE)
