# pi-sherpa

Autonomous, statistically rigorous **hill-climbing and general software optimization** extension for [Pi](https://pi.dev). Give Pi a performance or efficiency goal, approve a calibrated brief, and walk away while `pi-sherpa` iteratively optimizes, verifies, and lands a clean, proven diff.

> **Status:** Architecture RFC & project scaffold (`v0.1` in design). See **[RFC-001: v0.1 Architecture](docs/rfc-001-v0.1-architecture.md)** for the full specification.

## Why pi-sherpa?

- **Zero-ceremony onboarding:** Discovers existing benchmarks/tests—or drafts a parameterized ephemeral harness—and runs baseline calibration + a measurability gate before burning optimization tokens.
- **Real statistical rigor:** Counterbalanced paired `AB`/`BA` benchmarking across two warm worktree slots (`slot-a` incumbent + `slot-b` candidate) with paired log-ratio confidence intervals, noise-floor gating, and a stability-based quiet-CPU guard.
- **Anti-reward-hacking built in:** Immutable eval/test hashes, typed correctness oracles (`exact-hash`, `numeric-tol`, `tests-only`), out-of-workspace held-out seeds, and tiered fresh-context verification.
- **Hands-free & token-efficient:** Deterministic in-process controller drives stateless fresh-context climbers via `pi-subagents` delegation with zero main-chat wakeups, prompt-cached prefixes, failure-typed ledgers, and automatic final **Simplify & Prove** cleanup.
- **Clean chat-first UX:** 3 commands, 0 flags—mirrors [pi-troop](https://github.com/shettyh/pi-troop) conventions and coexists safely alongside it.

## Planned Commands

3 commands, 0 flags — everything else happens naturally in chat:

| Command | Description |
| --- | --- |
| `/sherpa <goal>` | Scout & calibrate an optimization run, or steer the active run in plain English. Bare `/sherpa` shows status or usage. |
| `/sherpa models` | Configure models for `Default`, `Scout`, `Climber` (`fast` / `deep`), `Verifier`, and optional `Advisor` (off by default) in `~/.pi/agent/sherpa.json`. |
| `/sherpa stop` | Deterministic 0-LLM kill switch — aborts active probes, cleans temporary worktrees, and preserves the best checkpoint. |

## Architecture

Read the full specification in **[`docs/rfc-001-v0.1-architecture.md`](docs/rfc-001-v0.1-architecture.md)**.

## Development

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

```bash
npm install
npm run typecheck
npm test
```

## License

[Apache License, Version 2.0](LICENSE)
