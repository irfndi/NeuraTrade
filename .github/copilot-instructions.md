# GitHub Copilot Instructions for NeuraTrade

> **Source of truth:** the root `AGENTS.md`, the scoped `AGENTS.md` nearest your change, and the `Makefile` (`make help`). This file is a summary — when it disagrees with those, they win. The Go backend was removed on 2026-08-10 (Makefile line 2): there is no Go code, no Go lint/security CI jobs, and no separate backend server in this repo.

## Project Overview

NeuraTrade is a multi-service crypto trading platform:

- `services/neuratrade-cli-ts/` — Bun + Effect-TS gateway CLI (`effect@4.1.0`): scalping/paper/grid engines, market-data gateways, rule registry, pre-trade risk guards, Cloudflare Worker via alchemy.
- `services/telegram-service/` — Bun (`effect@4.0.5`): grammY bot (polling/webhook) + Hono HTTP + gRPC delivery.
- `services/ccxt/` — docs-only (single `AGENTS.md`, no code).
- `services/timesfm-forecast/` — Python 3.12/uv research-only forecasting sidecar; advisory only, never places orders.
- `crates/` — Rust workspace (`nt-cli`, `nt-risk`, `nt-execution`, `nt-ledger`, `nt-market`, `nt-grid`, `nt-ladder`).
- `bend/` + `LAWS.bend` / `PROOF.bend` — Bend kernels and law/proof gate.
- `protos/` — `ccxt_service.proto`, `telegram_service.proto`.

## Build, Test, and Lint Commands

Run from the repo root; the Makefile is canonical (`make help` lists targets). Quality gates fail in CI if `bun` is missing (locally they skip with a warning; `ALLOW_SKIP=1` forces a CI skip) and fail if a service directory is missing.

```bash
make services-setup   # bun install --frozen-lockfile in both Bun services
make fmt              # oxfmt (both Bun services)
make fmt-check        # oxfmt --check (CI-safe)
make lint             # oxlint (both Bun services)
make typecheck        # tsc --noEmit (both Bun services)
make test             # bun test in both Bun services (test-cli-ts + test-frontend)
make build-ts         # typecheck + compile -> bin/neuratrade-ts
make logs-ts          # tail $NEURATRADE_HOME/logs/gateway.log (default ~/.neuratrade)
make native-check     # Rust: cargo fmt --check, clippy -D warnings, example checks
bend PROOF.bend       # Bend gate; must print "laws hold" (run before committing Bend/Rust changes)
```

Go-era Make targets that are no longer in the Makefile do not exist — do not invent them; check `make help`. Service-local scripts live in each service's `package.json` (e.g. `bun run deploy:cf` in `neuratrade-cli-ts`); the TimesFM sidecar uses `uv run pytest` / `uv run ruff check .` per its README.

## CI/CD Pipeline

Workflows live in `.github/workflows/` (see root `AGENTS.md` § CI WORKFLOWS for the full table):

- `validation.yml` — Bun fmt-check/lint/typecheck/build, `bun test` in both services, `scripts/bun-audit-gate.sh` (high/critical).
- `autofix.yml` — oxfmt/oxlint --fix + shfmt on same-repo PRs, auto-commits as `autofix-ci[bot]`.
- `native.yml` — Rust fmt/clippy/tests + Bend gate + zig cross-build, on `crates/**`/`bend/**` changes.
- `bend-verdict.yml` — weekly Lean-kernel recheck (`bend PROOF.bend --verdict`).
- `test-ccxt-native.yml` — frozen installs + `make test` on push.

Before a PR: `make fmt-check lint typecheck test` (plus `make native-check` and `bend PROOF.bend` when `crates/` or `bend/` changed).

## Coding Style & Conventions

- **TypeScript (Bun services):** Effect v4 idioms in the CLI (`Context.Service`, `Result`, core-`effect` platform services — no `@effect/cli`, no v3 `@effect/platform`); format/lint with `oxfmt`/`oxlint` via the Make targets above. See `services/neuratrade-cli-ts/AGENTS.md`.
- **Money math:** never float arithmetic for monetary values. In the TS CLI use `decimal.js` via `src/utils/money.ts`; in Rust follow each crate's existing numeric types.
- **Risk:** live execution goes through the TS pre-trade guards (`services/neuratrade-cli-ts/src/risk/guards.ts`); live spot execution is disabled. Never bypass the guards.
- **Secrets:** never commit secrets, `.env`, or API keys; never log them. Bun services gate admin endpoints on `ADMIN_API_KEY` (disabled when unset). Only the backend/CLI owns exchange credentials — Telegram never sees API keys.
- **Config:** no hardcoded tunables — use `NEURATRADE_*` env vars.
- **Generated code:** do not hand-edit generated proto bindings (regenerate from `protos/`); do not resurrect deleted Go paths.
- **Shell commands:** prefix with `rtk` per `RTK.md` (e.g. `rtk git status`).

## Testing Guidelines

- `bun test`, co-located `*.test.ts`, plus `tests/integration/` and `tests/e2e/` in the CLI; Rust via `cargo test --workspace` (in `native.yml`). Targeted: `make test-cli-ts`, `make test-frontend`, or `cd services/<svc> && bun test <path>`.
- New test files are opt-in: do not create them unless explicitly requested (root `AGENTS.md` § WORKING PRINCIPLES).
- Prefer E2E verification with a repeatable artifact for complex features.
- CLI coverage thresholds live in `services/neuratrade-cli-ts/bunfig.toml`.

## Commit & Pull Request Guidelines

- Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`); reference `bd` issue IDs in commit bodies.
- **bd (beads) is the only task tracker** — no markdown TODO lists. `bd ready` / `bd show` / `bd update` / `bd create "..." --deps discovered-from:<id>` / `bd close <id> --reason "..."` (after gates pass).
- Work in a worktrunk worktree (`wt switch --create <branch>`), never `git worktree add`.
- PRs must include: summary, rationale, test evidence (gate output), and doc updates where behavior changed. Ensure CI passes before requesting review.

## Quick Reference

- Main CLI entrypoint: `services/neuratrade-cli-ts/index.ts`; commands: `src/cli/`
- Telegram entrypoint: `services/telegram-service/index.ts`
- Rust workspace: `crates/Cargo.toml`; box build: `scripts/zig/zig-build.sh`
- Bend gate: `bend PROOF.bend` (laws in `LAWS.bend`)
- Makefile: `make help`
- Scoped guides: `services/neuratrade-cli-ts/AGENTS.md`, `services/telegram-service/AGENTS.md`, `services/ccxt/AGENTS.md`, `services/timesfm-forecast/README.md`
