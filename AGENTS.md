# NeuraTrade — Agent Knowledge Base

> Read this first. It is intentionally short. It assumes you know TypeScript/Bun, the `make` command line, and the `bd` issue tracker. Anything you cannot verify here, grep/Read in the source of truth — the `Makefile` is the canonical command surface.

> **Shell commands**: this project uses [RTK](RTK.md) (Rust Token Killer). When executing shell commands, prefix them with `rtk` (e.g., `rtk git status`, `rtk bun test`) so output is token-efficient. If a command is not recognized by RTK it passes through unchanged.

## OVERVIEW

NeuraTrade is a multi-service crypto trading platform. The Go backend was removed on 2026-08-10 (Makefile line 2; archived at tag `backup/go-backend-2026-08-10`). There is no Go code, no separate backend server, and no actor pipeline left in the tree — do not document or resurrect them.

**Active tree:**

- `services/neuratrade-cli-ts/` — Bun + Effect-TS gateway CLI (`effect@4.2.2`, `@effect/platform-bun@4.2.2` in its `package.json`). Home of the scalping/paper-trading/grid engines, market-data gateways, rule registry, pre-trade risk guards, and the Cloudflare Worker scaffold via alchemy. pm2 configs (`ecosystem.*.config.cjs`) live here; `make champion-*` / `make autoresearch-parallel` start them.
- `services/telegram-service/` — Bun service (`effect@4.2.2` in its `package.json`): grammY bot (polling/webhook) + Hono HTTP + gRPC delivery (`grpc-server.ts`, generated bindings in `proto/`).
- `services/ccxt/` — **docs-only.** The directory contains only its `AGENTS.md`; there is no code, `package.json`, or build. Real exchange integration lives in `neuratrade-cli-ts` (`src/exchange/`, `src/market-data/`).
- `services/timesfm-forecast/` — Python 3.12 / uv research sidecar (TimesFM forecast). Research-only and advisory: isolated from order placement and risk decisions (its `README.md`). Managed with `uv`, not Bun.
- `crates/` — Rust workspace (`crates/Cargo.toml`): `nt-cli`, `nt-risk`, `nt-execution`, `nt-ledger`, `nt-market`, `nt-grid`, `nt-ladder`. Native gate is `make native-check`; the box binary is cross-built with zig (`make native-box`).
- `bend/` + `LAWS.bend` / `PROOF.bend` — Bend kernels (`grid.bend`, `guards.bend`, `search.bend`, `sleeves.bend`) and the law/proof pair. `bend PROOF.bend` is the gate (prints `laws hold`).
- `protos/` — Shared protobuf sources: `ccxt_service.proto`, `telegram_service.proto`.

## ARCHITECTURE — SAFETY INTENT

There is no actor pipeline any more. The live safety intent is in the TypeScript CLI: pre-trade risk guards in `services/neuratrade-cli-ts/src/risk/guards.ts` (drawdown, daily-loss, position-size limits), plus kill-switch/circuit-breaker in the same directory. See `services/neuratrade-cli-ts/AGENTS.md` (§ REAL-MONEY / RISK READINESS) for the details, including that live spot execution is disabled.

Money/PnL math in the TS CLI uses `decimal.js` via `src/utils/money.ts` — never float arithmetic for monetary values.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| **Active CLI** | `services/neuratrade-cli-ts/` | Entry: `index.ts`; commands: `src/cli/`. Run: `bun run index.ts <command>` (gateway `start\|stop\|status`, `market`, `scalp`, `bitget`, `rules`). |
| Cloudflare worker (alchemy) | `services/neuratrade-cli-ts/alchemy.run.ts` + `src/cloudflare/` | Scripts in its `package.json`: `deploy:cf`, `dev:cf`, `destroy:cf`, `logs:cf`, `tail:cf`. |
| Grid / paper-trading / scalping | `services/neuratrade-cli-ts/src/paper-trading/` + `src/scalping/` | `grid-engine.ts`, `grid-universe.ts`, readiness gates. |
| Market data gateways | `services/neuratrade-cli-ts/src/market-data/` | fetch-based bitget/binance/bybit (public API, no creds). |
| Pre-trade risk guards | `services/neuratrade-cli-ts/src/risk/` | `guards.ts`, `kill-switch.ts`, `circuit-breaker.ts`. |
| Telegram bot | `services/telegram-service/index.ts` | grammY polling/webhook + Hono HTTP + gRPC (`grpc-server.ts`). |
| TimesFM sidecar | `services/timesfm-forecast/README.md` | `uv sync --dev` / `uv run pytest` / `uv run ruff check .` per that README. |
| Rust native stack | `crates/` | Workspace members above; `make native-check` / `native-box` / `native-ship`. |
| Bend proofs | `LAWS.bend`, `PROOF.bend`, `bend/` | `bend PROOF.bend` before committing (see WORKING PRINCIPLES). |
| Proto sources | `protos/*.proto` | Generated bindings live under the consuming service (e.g. `services/telegram-service/proto/`); do not hand-edit generated bindings. |
| SQL schemas | `database/` | `sqlite_schema.sql` and dated `.sql` files; there is no migration target in the current Makefile. |
| Ops scripts | `scripts/` | `zig/zig-build.sh` (native cross-build), `bun-audit-gate.sh` (used by CI) — read the script before running it. |
| Recovery / scalping tunables | README "Recovery Tuning" section | `NEURATRADE_RECOVERY_*`, `NEURATRADE_SCALPING_*` env vars. |

## CONVENTIONS

- **Bun services gate admin endpoints on `ADMIN_API_KEY`.** When unset, admin endpoints are disabled (not just unauthorized) — see `services/telegram-service/index.ts`.
- **Backend is the only owner of exchange credentials.** Telegram never sees API keys.
- **Commit style:** Conventional Commits. Reference `bd` issue IDs in bodies.
- **Beads (bd) is the only task tracker.** Do not create markdown TODO lists. Use `bd ready`, `bd show`, `bd update`, `bd create`, `bd close`. See `bd prime` for full workflow.
- **Tests:** Bun tests (`bun test`), co-located `*.test.ts` plus `tests/integration/` and `tests/e2e/` in the CLI. The CLI's `bunfig.toml` sets coverage thresholds (80% lines/functions/statements, 70% branches). New test files are opt-in (see WORKING PRINCIPLES).

## ANTI-PATTERNS

- Documenting or resurrecting the deleted Go backend, or targets that no longer exist in the Makefile.
- Hand-editing generated proto bindings.
- Using float arithmetic for monetary values in TS domain logic — use `decimal.js` via `src/utils/money.ts` (Rust crates: follow each crate's existing numeric types).
- Bypassing the pre-trade risk guards (`src/risk/guards.ts`) for live execution paths.
- Silent retries without metrics/logging.
- Committing secrets, `.env`, or `*.db` files (already in `.gitignore`, but be explicit).
- Hardcoding tunables — use `NEURATRADE_*` env vars, not literal constants in code.
- Adding features to `services/ccxt/` — it is docs-only by design.

## COMMANDS

The Makefile is the canonical command surface (`make help` lists targets with descriptions). Go-era targets that are no longer in the Makefile do not exist — check `make help`, do not guess. Quality gates fail hard in CI if `bun` is missing (locally they skip with a warning; `ALLOW_SKIP=1` forces a skip in CI) and fail if a service directory is missing — see the comment at the top of the Makefile.

```bash
make services-setup   # bun install --frozen-lockfile in both Bun services (cli-ts-setup / telegram-setup individually)
make fmt              # oxfmt in telegram-service + neuratrade-cli-ts
make fmt-check        # oxfmt --check in both (CI-safe)
make lint             # oxlint in both
make typecheck        # tsc --noEmit in both
make test             # test-cli-ts + test-frontend (bun test in each service)
make test-cli-ts      # bun test in services/neuratrade-cli-ts
make test-frontend    # bun test in services/telegram-service
make build-ts         # typecheck + bun build --compile -> bin/neuratrade-ts
make logs-ts          # tail $NEURATRADE_HOME/logs/gateway.log (default ~/.neuratrade)
make autoresearch-test    # bun test autoresearch/ in the CLI
make autoresearch-once    # one confirm-phase evaluation (BUDGET_SEC/SYMBOLS/STEPS env)
make autoresearch-loop    # single-worker screen->confirm loop
make autoresearch-parallel # 4 pm2 autoresearch workers
make champion-paper   # pm2: paper-soak claimed champion knobs
make champion-demo    # pm2: Bybit testnet soak of champion knobs
make champion-soak    # pm2: both champion soaks
make native-check     # Rust: cargo fmt --check, clippy -D warnings, example checks (crates/)
make native-box       # zig cross-build of the box binary (release)
make native-ship      # prints the BOX_HOST deploy recipe (prints only, deploys nothing)
make all              # alias for typecheck
```

`NEURATRADE_HOME` defaults to `~/.neuratrade` (override with the env var); `make logs-ts` tails `logs/gateway.log` under it.

## CI WORKFLOWS (`.github/workflows/`)

| File | Triggers | What it does |
| --- | --- | --- |
| `validation.yml` | push/PR to main/develop/development (ignores `docs/**`, `**/*.md`), manual | Bun 1.5.0: `oxfmt@0.84.0 --check` + `effect-tsgo oxlint` + telegram build + CLI `tsc --noEmit` + CLI compile to `bin/neuratrade-ts`; `bun test` in both services; `scripts/bun-audit-gate.sh` (high/critical) for both. |
| `autofix.yml` | PR opened/synchronize/reopened (same-repo PRs only), manual | `oxfmt@0.84.0` + `effect-tsgo oxlint --fix` on both Bun services, `shfmt` on `*.sh`, auto-commits as `autofix-ci[bot]`. |
| `native.yml` | push/PR touching `crates/**`, `bend/**`, `LAWS.bend`, `PROOF.bend`, `scripts/zig/**`, `.zig-version`, or itself; manual | Rust fmt + clippy (`-D warnings`) + crate example checks + `cargo test --workspace` + grid parity vs frozen TS fixture; Bend gate (`bend PROOF.bend`) + kernel checksums; zig cross-build of `nt-cli`/`nt-search` artifacts. |
| `bend-verdict.yml` | Mondays 05:00 UTC, manual, push touching itself | Lean-kernel recheck: `bend PROOF.bend --verdict` must print `ALL PROOFS CHECK`. |
| `test-ccxt-native.yml` | push | Installs both Bun services (frozen lockfile), then `make test`. No exchange credentials needed. |

**Required secret for CI** (Telegram tests): `ADMIN_API_KEY`, `TELEGRAM_WEBHOOK_SECRET`. If missing, CI generates ephemeral values and logs a notice.

## SCOPED GUIDES

Read the one nearest to your change:

- `services/neuratrade-cli-ts/AGENTS.md` — active CLI: commands, readiness gates, risk guards, conventions
- `services/telegram-service/AGENTS.md` — Bun bot env vars + tests
- `services/ccxt/AGENTS.md` — docs-only stub (no code)
- `services/timesfm-forecast/README.md` — Python sidecar protocol + commands

## SESSION WORKFLOW (bd + landing the plane)

This project uses **bd (beads)** for ALL issue tracking. Do not use markdown TODOs.

### During the session

```bash
bd ready                            # Show unblocked work
bd show <id>                        # Read the issue + dependencies
bd update <id> --status in_progress # Claim atomically
bd create "..." -t task -p 2        # Discover new work; link with --deps discovered-from:<id>
```

When you find a bug or follow-up while implementing, create a linked issue immediately. Do not lose it in a scratch file.

### Closing work

Run the relevant gates (`make fmt-check lint typecheck test`, plus `make native-check` and `bend PROOF.bend` when you touched `crates/` or `bend/`), then close with the evidence in the issue/PR:

```bash
bd close <id> --reason "..."
```

### Ending the session — landing the plane

Work is **not complete** until `git push` succeeds and `bd` is synced.

```bash
git status                          # Review what changed
git add <files>                     # Stage intentionally; never -A
bd sync --from-main                 # Pull beads updates from main
git commit -m "..."                 # Conventional commit
git push                            # Must succeed
git status                          # MUST show "up to date with origin"
```

The push is the contract. "Ready to push" is not done. Use a worktrunk worktree (`wt switch --create <branch>`) for branch work — never `git worktree add`.

<!-- BEGIN BEADS INTEGRATION -->
## bd — quick reference

- `bd ready` / `bd blocked` — pick work
- `bd show <id>` — inspect + dependencies
- `bd update <id> --status in_progress` — claim
- `bd create "Title" -t bug|feature|task -p 0-4 --deps discovered-from:<id>` — link discovered work
- `bd close <id> --reason "..."` — only after the relevant gates above pass
- Priorities: `0` critical, `1` high, `2` medium (default), `3` low, `4` backlog
- All commands accept `--json` for programmatic use

See `README.md` for project docs and `bd prime` for full bd workflow.
<!-- END BEADS INTEGRATION -->

## WORKING PRINCIPLES

- Do not preserve backward compatibility. Remove obsolete paths instead of adding compatibility layers, fallbacks, or migrations.
- Choose the simplest implementation that fully meets the current requirements. Avoid speculative abstractions, configuration, and indirection.
- Grow the system in layers. Start from the smallest version that works end to end, and add each new capability on top of a product that already works. Never trade a working product for unfinished complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, well-maintained libraries when they reduce overall complexity or improve reliability. Do not reimplement common functionality without a clear reason.
- Lean on the dependencies already in the project before writing your own implementation or adding packages. Do not assume a library lacks a capability without checking its documentation and types.
- Make architectural decisions for the long term. Do not accept a stopgap that only works for now and is meant to be replaced later.
- New test files are opt-in. Do not create unit, integration, end-to-end, or spec files, or new test-only helpers/fixtures, unless the user explicitly requests their creation or approves it first. A request to implement, fix, test, or verify something does not by itself authorize new test files. Assume no by default; ask only when creating them has a concrete benefit, not as a routine step.
- Prefer running existing tests and direct browser/runtime checks without adding test files. Where test changes are in scope, exercise observable behavior rather than asserting source-code strings, implementation shapes, or that tests exist.
- Highly prefer E2E tests as the sole testing mechanism. Use them to verify complex features work. At the end of E2E tests, produce a verifiable and repeatable artifact.
- If you must test a system in isolation, FIRST write all the ways it could fail, THEN write the code.

When using Bend:
- run `bend guide` to learn it
- use `LAWS.bend` to keep important rules
- run `bend PROOF.bend` before committing
- parallelize the code whenever possible
