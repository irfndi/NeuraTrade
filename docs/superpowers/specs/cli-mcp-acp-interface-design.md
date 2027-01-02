# NeuraTrade-on-Blood: CLI, MCP, and ACP Interface Design

## 1. Architecture: One Typed Core Contract, Three Thin Adapters

Every operator and agent action flows through a single typed operation boundary at the Blood port layer. CLI, MCP, and ACP are thin transport/presentation adapters over the same operations—no adapter scrapes another adapter's text output.

```text
  Human / Scripts          LLM Tool Clients          Autonomous Agent Clients
  (CLI: neuratrade)        (MCP: stdio / HTTP)       (ACP v1: sessions / streams)
         \                         |                          /
          +------------------------+-------------------------+
                                   v
                 +-----------------------------------+
                 |   Typed Operation Boundary (Blood) |
                 |  Request -> Policy/Risk Gate ->   |
                 |  Engine / Venue / Ledger -> Result |
                 +-----------------------------------+
```

### Shared Envelope & Conventions
- **Identifiers:** Every stateful command accepts opaque `connection_id` (DEX/CEX/wallet) and `profile_id` (strategy config) owned by the profiles/templates workstream. Risk caps are loaded from a separate risk policy, never merged into strategy parameters.
- **Money & Precision:** All monetary amounts, prices, and quantities are serialized as decimal strings (never JSON floats), preserving the `decimal.js` invariant from `services/neuratrade-cli-ts/src/utils/money.ts`. Monetary USDT amounts use fixed micro-USDT internally; prices, quantities, marks, and market-data volumes use scale-preserving exact decimals rather than micro rounding. `portfolio.summary.positions_value` is null whenever any position lacks a mark or has an exact value outside micro-USDT precision; `positions_value_complete` and `unvalued_position_count` make that incompleteness explicit, while exact-arithmetic range failures are typed `state` errors.
- **Execution Modes:** `read` | `backtest` | `paper` | `testnet` | `live`. Default is `read` or `paper`; `live` is never implicit.
- **Error Envelope:** Structured `{ code, category, message, retryable, details }` across all three interfaces (`category`: `usage` | `auth` | `risk_gate` | `venue` | `state` | `internal`). Usage/input failures are CLI exit 2 and MCP `isError:true`; a closed risk gate is CLI exit 1 and MCP `isError:true` while preserving the successful typed result envelope for the gate evaluation.
- **Advisory Isolation:** Research sidecars (e.g., TimesFM in `services/timesfm-forecast/`) are exposed only as optional advisory operations, never on the order-placement or risk-guard path.
- **Venue Attribution:** Order/execution requests carry optional `builder_code` / `broker_id` pass-through fields for venue adapters.

---

## 2. Domain Operations (Shared Across CLI, MCP, ACP)

Grouped into 6 namespaces, consolidating the current Bun CLI (`services/neuratrade-cli-ts/src/cli/`) and Rust shadow CLI (`crates/nt-cli/src/main.rs`):

| Namespace | Operations | Safety Tier |
|---|---|---|
| `system` | `status`, `health`, `doctor`, `gateway.{start,stop,status}` | Read / Local lifecycle |
| `profile` | `connection.{list,validate,test}`, `strategy.{list,show,validate,save}`, `risk.{show,validate}` | Read / Config write |
| `market` | `candles.fetch`, `universe.fetch`, `funding.fetch`, `snapshot`, `watchlist.list`, `forecast.advisory` | Read-only |
| `strategy` | `backtest`, `walk_forward`, `optimize`, `scan`, `paper_trade`, `soak`, `shadow`, `hill_climb.{start,status,stop}`, `parity_replay` | Compute / Paper |
| `risk` | `guards.status`, `readiness.check` (read-only evidence), `kill_switch.{status,trigger,clear}`, `circuit_breaker.{status,reset}`, `drawdown_latch.{status,clear}` | **Guarded / Privileged** |
| `trade` | `portfolio.summary`, `positions.list`, `orders.{list,status,place,cancel}`, `rebalance.preview`, `rebalance.execute`, `audit.logs` | Read / **Live Privileged** |

---

## 3. CLI Interface (`neuratrade`)

Replaces the fragmented Bun (`index.ts`) and Rust (`nt-cli`) trees with one consistent command surface.

### Global Flags
- `--json` — machine-readable JSON output (single object for request/response; NDJSON stream for long-running jobs).
- `--connection <id>` — target DEX/CEX/wallet connection profile.
- `--profile <id>` — target strategy profile.
- `--mode <paper|testnet|live>` — explicit execution mode (defaults to `paper` for trading commands).
- `--dry-run` — validate and simulate without submitting orders.
- `--yes` — skip interactive confirmation for non-privileged writes (never bypasses live safety gates).

### Command Tree (Consolidation Map)
- `neuratrade system {status|health|doctor}` and `neuratrade gateway {start [--supervised]|stop|status}`
- `neuratrade profile connection {list|validate|test}` / `neuratrade profile strategy {list|show|validate|save}` / `neuratrade profile risk {show|validate}`
- `neuratrade market {candles|universe|funding|snapshot|watchlist|forecast}`
- `neuratrade strategy {backtest|walk-forward|optimize|scan|paper|soak|shadow|hill-climb|parity-replay}`
  - Unifies `scalp *`, `flow-*`, `grid-universe-scan`, `nt-cli shadow`, `nt-cli ladder-shadow`, and `autoresearch` loop under one verb tree with `--engine <grid|ladder|flow|scalp>`.
- `neuratrade risk {status|readiness|kill-switch|circuit-breaker|drawdown-latch}`
  - `readiness` preserves the `real-money-readiness` contract: read-only versioned JSON evidence, never enables live trading.
- `neuratrade trade {portfolio|positions|orders|open|close|tpsl|rebalance|audit}`
  - Replaces venue-specific `bitget *` and `scalp trade *` with venue-agnostic commands scoped by `--connection <id>`.

### Exit Codes
- `0` — success / gate passed
- `1` — domain or risk gate failure (e.g., readiness fail, kill switch active, pre-trade guard rejected)
- `2` — usage, parse, config validation, or runtime error

---

## 4. MCP Interface (Model Context Protocol)

Exposes NeuraTrade to LLM clients (Claude, Devin, IDE agents) over **stdio** (local operator) and **Streamable HTTP** (remote/containerized, gated by bearer token / `ADMIN_API_KEY`).

### Primitives
1. **Tools (bounded actions):**
   - Read/Analysis (enabled by default): `nt_system_status`, `nt_market_snapshot`, `nt_portfolio_summary`, `nt_positions_list`, `nt_risk_status`, `nt_readiness_check`, `nt_strategy_backtest`, `nt_strategy_scan`, `nt_rebalance_preview`.
   - Paper/Research mutations (enabled in `paper` policy): `nt_profile_strategy_save`, `nt_strategy_paper_start`, `nt_strategy_soak_start`, `nt_hill_climb_start`, `nt_hill_climb_status`, `nt_hill_climb_stop`.
   - Privileged / Live (disabled by default; require explicit server policy flag `--allow-live-tools` AND per-call human approval / signed operator token): `nt_trade_order_place`, `nt_trade_order_cancel`, `nt_risk_kill_switch_trigger`, `nt_risk_circuit_breaker_reset`.
   - Note: `nt_risk_kill_switch_trigger` (emergency halt) can be allowed at a lower privilege than `clear`/live order placement (fail-safe bias).
2. **Resources (read-only URIs):**
   - `neuratrade://status/gateway`
   - `neuratrade://profiles/connections` and `neuratrade://profiles/strategies/{id}`
   - `neuratrade://risk/state` (kill switch, circuit breaker, drawdown latches)
   - `neuratrade://risk/readiness/{connection_id}` (latest readiness manifest)
   - `neuratrade://portfolio/{connection_id}`
   - `neuratrade://audit/recent`
3. **Prompts (reusable operator workflows):**
   - `triage_risk_halt` — inspect kill switch, circuit breaker, drawdown latch, and recent fills.
   - `evaluate_readiness` — run readiness check and summarize failing gates.
   - `compare_strategy_profiles` — compare backtest/soak metrics across candidate profiles.

---

## 5. ACP Interface (Agent Client Protocol v1)

MCP handles stateless/bounded tool calls; **ACP** handles stateful, multi-step, long-running agent sessions (e.g., hill-climbing a strategy from capital `X` to `XXXXX`, running a multi-hour soak, or coordinating multi-venue rebalancing).

### Session Model
- **Session Lifecycle:** `session.create` (binds `connection_id`, `profile_id`, `mode`, `budget`/`risk_policy_id`) -> `session.prompt` / `session.step` -> `session.cancel` / `session.resume` -> `session.close`.
- **Structured Event Stream:** Emits typed progress events (`metric_tick`, `candidate_evaluated`, `champion_promoted_paper`, `risk_guard_tripped`, `artifact_written`, `approval_required`) so human UIs and orchestrator agents can monitor without polling logs.
- **Human-in-the-Loop Checkpoints:** Any transition from `paper`/`testnet` to `live`, any risk-cap change, or any circuit-breaker/kill-switch clear emits an `approval_required` event and pauses the session until an explicit operator approval is returned.
- **Hill-Climbing Workflow (First-Class ACP Use Case):**
  - Wraps the `autoresearch` mutate -> screen -> confirm -> keep/discard loop (`services/neuratrade-cli-ts/autoresearch/loop.ts`).
  - Enforces hard compute/iteration budgets and persists every candidate artifact; promotion stops at `paper`/`testnet` champion unless a human approves live rollout.

---

## 6. Safety & Authorization Matrix

| Action Class | CLI | MCP | ACP |
|---|---|---|---|
| Read-only status, market data, readiness evidence | Always allowed | Always allowed | Always allowed |
| Backtest, scan, paper trade, soak, hill-climb | Allowed | Allowed (default policy) | Allowed (within session budget) |
| Emergency `kill_switch.trigger` | Allowed | Allowed (fail-safe) | Allowed (fail-safe) |
| `circuit_breaker.reset`, `kill_switch.clear`, `drawdown_latch.clear` | Explicit operator flag + audit reason | Disabled unless `--allow-privileged` + approval | Pauses at `approval_required` checkpoint |
| Live order placement / live promotion | `--mode live` + readiness manifest + pre-trade guards | Disabled unless `--allow-live-tools` + approval | Pauses at `approval_required` checkpoint |

---

## 7. Phased Rollout & Alignment with Neura's Blood PR Plan

Aligned with Neura-Migration Engineer's 9-PR plan (baseline `380ea172`, PRs 1–8 stay clear of interfaces; all new interface code written in Blood; coordinate before touching `src/cli` or exchange adapters in PR 9):
1. **Phase 1 — Core Operation Contract & Read-Only Surface (after PRs 1–3):** Define the typed Blood operation/result/error types over Neura's fixed-point money and pure risk-approval modules; wire read-only `system`, `market`, `risk.status`, `risk.readiness`, `trade.portfolio` across CLI (`--json`) and MCP (stdio).
2. **Phase 2 — Profile & Research/Paper Surface (after PRs 4–8):** Integrate the profiles/templates schema once landed; wire `profile.*`, `strategy.{backtest,scan,paper,soak,shadow}` in CLI + MCP over Neura's Blood paper engines.
3. **Phase 3 — ACP Session Runtime & Hill-Climbing:** Add ACP v1 session server in Blood wrapping bounded `hill_climb` and soak monitoring with `approval_required` checkpoints.
4. **Phase 4 — Privileged & Live Operations (with PR 9):** Coordinate with Neura before touching `src/cli` or live exchange adapters (which carry optional `builder_code` / `broker_id`); wire guarded `trade.*` and `risk.{reset,clear}` after readiness gates, audit logging, and `tla-blood` safety-gate proofs pass.

## 8. Verification Strategy (Near-Zero Unit Tests)

- **E2E Contract Tests:** Run identical operation fixtures through CLI (`--json`), MCP (stdio JSON-RPC), and ACP (session stream) and assert byte/schema parity on results and error envelopes.
- **Fuzzing:** Fuzz CLI argument parsing, MCP JSON-RPC frames, and ACP session messages to guarantee fail-closed behavior and no panics.
- **Formal Verification (TLA+ via `irfndi/tla-blood`):** Model the safety-gate and approval state machine (readiness -> approval -> pre-trade guard -> kill switch / circuit breaker) to prove no agent path can place a live order without passing all gates.
