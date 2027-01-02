# Connection & Profile Configuration Specification

> **Scope:** Product-level configuration, connection/profile/risk-policy data model, default templates, secret hygiene, and hill-climbing lifecycle for NeuraTrade on Blood (`anomalyco/blood`).
> **Migration alignment:** Coordinates with the 9-PR Blood migration plan (PR #1 isolated Blood build/test target, PR #2 `tla-blood` CI, PR #3 fixed-point `Money` + risk caps separate from strategy config, PR #9 live adapters with optional `builder_code` / `broker_id`). This spec and `templates/` stay clear of `src/cli`, adapters, and `workspace.blood`; the upcoming `nt_config` implementation will be written in Blood on top of PR #1.

---

## 1. Design Principles

1. **Three-way separation: Connections vs. Local Risk Caps vs. Strategy Profiles.**
   - **Connection** (`connections/<id>.toml`): *where* and *how* NeuraTrade talks to a venue or wallet (CEX API, Perp DEX, or on-chain wallet signer + RPC, plus optional `builder_code` / `broker_id` attribution). Local-only, holds secret references, **never exported**.
   - **Local Risk Policy** (`risk/<id>.toml`): operator-owned hard risk caps (`live_trading_enabled`, `max_position_size_pct`, `max_daily_loss_pct`, `max_drawdown_pct`, `max_leverage`, `allowed_symbols`, `kill_switch_scope`). Local-only, **never imported from external/marketplace profiles**, and **never loosened** by strategy profiles or CLI flags.
   - **Profile** (`profiles/<id>.{toml,yaml}`): *what* to trade, *how much* capital to allocate, *which* strategy/ensemble and hill-climbing schedule to run, plus optional `[strategy_risk]` hints that are strictly **clamped** by the bound local risk policy (`effective = min(local_cap, profile_hint)`). Holds **zero secrets** and is safe to share, version-pin, and list on a future marketplace.
2. **Strictly data-only & version-pinned profiles.**
   - Profiles are pure declarative data (built-in strategy templates + causal `when` condition gates). Executable rule modules (`--rule-module` JS/TS/native code paths) are **forbidden** in profiles so imported/marketplace configs cannot execute arbitrary code.
   - Every profile pins `schema_version`, `profile_version`, and `engine_version` (SemVer range) so strategy semantics are reproducible across releases.
3. **One Connection → Many Profiles (1:N).**
   - A single CEX account, Perp DEX subaccount, or on-chain wallet can host multiple concurrent profiles (e.g., `btc-grid-paper`, `eth-ladder-hillclimb`, `sol-ensemble`).
   - Each profile owns an isolated capital partition (`capital.allocated_usdt`), strategy state, and SQLite ledger namespace, bounded by connection-level aggregate limits (`max_total_capital_usdt`, `max_concurrent_profiles`, `rate_limit_rps`).
4. **Fail-closed defaults & integer fixed-point money.**
   - Every shipped template defaults to `mode = "paper"` and `live_trading_enabled = false`.
   - Matching `crates/nt-risk` and Blood migration PR #3, monetary values decode into integer micro-USDT (`1 USDT = 1_000_000`, `Money(i64)`) and rates/fees into basis points (`bp`, `100 bp = 1%`) or whole-percent integers. No `f64` in risk, sizing, or fee math.
5. **TOML canonical, YAML 1.2.2 supported.**
   - **TOML** is canonical because Blood ships first-party `toml` (`[pure]`, comment-preserving edits for automated hill-climbing updates) and `config` (`[Env, Fs]`, `.env` + TOML with secrets kept out of errors).
   - **YAML 1.2.2** is supported for load/import/export via Blood's first-party `yaml` package. Both decode into the exact same Blood structs (`@derive(std.Json, std.JsonSchema)`) consumed by CLI, MCP, and ACP.

---

## 2. Directory Layout & Precedence

### 2.1 Repository Defaults (Immutable Templates)

Shipped in git; never mutated at runtime:

```text
templates/
├── connections/
│   ├── cex-bitget-futures.toml
│   ├── dex-hyperliquid.toml
│   └── wallet-evm-spot.toml
├── risk/
│   └── default-local-risk.toml
└── profiles/
    ├── default-grid-paper.toml
    ├── default-ladder-hillclimb.toml
    └── default-signal-ensemble.yaml
```

### 2.2 Operator Home (`$NEURATRADE_HOME`, default `~/.neuratrade`)

Operator-owned live/research configs, never committed to git:

```text
$NEURATRADE_HOME/
├── neuratrade.toml            # Global runtime settings (DB path, telemetry, kill-switch DB)
├── .env                       # Optional local env overrides (0600 permissions)
├── connections/
│   ├── bitget-main.toml
│   ├── hl-wallet-1.toml
│   └── arb-vault.toml
├── risk/
│   ├── default-local-risk.toml
│   └── micro-live-risk.toml
├── profiles/
│   ├── btc-grid-paper.toml
│   ├── eth-ladder-climb.toml
│   └── sol-ensemble.yaml
└── state/
    ├── kill-switch.db         # Global + per-connection + per-profile fail-closed kill switch
    └── profiles/<profile_id>/ # Isolated SQLite ledger, checkpoints, hill-climb lineage
```

### 2.3 Resolution Precedence (Highest → Lowest)

1. **Hard local risk boundary** (`$NEURATRADE_HOME/risk/<risk_policy>.toml`): always clamps `[strategy_risk]`, `[hill_climb.stages]`, and CLI overrides — cannot be loosened by any profile or flag.
2. Explicit CLI / MCP / ACP invocation arguments (non-risk operational parameters only).
3. Process environment variables (`NEURATRADE_*`, secret values via `secret_ref`).
4. Operator profile file (`$NEURATRADE_HOME/profiles/<id>.{toml,yaml}`).
5. Connection defaults (`$NEURATRADE_HOME/connections/<connection_id>.{toml,yaml}` `[defaults]` block).
6. Referenced base template (`extends = "templates/profiles/<name>.toml"`, acyclic chain, max depth 3).
7. Hardcoded fail-closed engine defaults (`mode = "paper"`, `live_trading_enabled = false`, conservative live risk caps).

---

## 3. Schema Specification

### 3.1 Connection Schema (`schema_version = 1`)

Targets `cex`, `perp_dex`, or `wallet`.

| Section / Field | Type | Required | Description |
| --- | --- | --- | --- |
| `schema_version` | `u16` | yes | Must be `1`. |
| `id` | `str` (`[a-z0-9][a-z0-9_-]{1,63}`) | yes | Unique connection identifier referenced by profiles. |
| `kind` | `"cex" \| "perp_dex" \| "wallet"` | yes | Venue category. |
| `venue` | `str` | yes | Adapter slug: e.g. `bitget-futures`, `bybit-futures`, `binance`, `hyperliquid`, `dydx`, `gmx`, `drift`, `uniswap-v3`, `jupiter`. |
| `network` | `"mainnet" \| "testnet" \| "sandbox" \| "local"` | yes | Target network; `testnet`/`sandbox` default. |
| `enabled` | `bool` | no (default `true`) | Disabling halts all profiles bound to this connection. |
| `[auth]` | table | yes | Secret references only (see §4). Never raw keys. |
| `[chain]` | table | for `perp_dex` / `wallet` | `chain_id`, `rpc_url_ref`, `ws_url_ref`, `wallet_address_ref`, `gas_limit_gwei`, `max_slippage_bps`. |
| `[limits]` | table | yes | Aggregate bounds across all attached profiles: `max_total_capital_usdt`, `max_concurrent_profiles`, `rate_limit_rps`, `max_open_orders`. |
| `[fees]` | table | yes | Venue fee schedule in basis points: `taker_fee_bp`, `maker_fee_bp`, `default_slippage_bp`, `funding_interval_hours`. |
| `[defaults]` | table | no | Default `product_type`, `margin_mode`, `leverage`, `timeframe` inherited by child profiles. |
| `[attribution]` | table | no | Optional venue attribution for live adapters (PR #9): `broker_id` (CEX) or `builder_code` + `builder_fee_bp` (Perp DEX / router). Plain public identifiers, never secrets. |

### 3.2 Local Risk Policy Schema (`schema_version = 1`)

Stored separately under `$NEURATRADE_HOME/risk/<id>.toml` (never inside portable profiles).

| Field | Type | Description |
| --- | --- | --- |
| `schema_version` | `u16` | Must be `1`. |
| `id` | `str` | Policy identifier referenced by `profile.risk_policy`. |
| `live_trading_enabled` | `bool` | Fail-closed default `false`. |
| `[caps]` | table | Hard upper bounds matching `crates/nt-risk` & `src/risk/guards.ts`: `min_capital_usdt`, `max_position_size_pct`, `max_notional_pct`, `max_daily_loss_pct`, `max_drawdown_pct`, `max_trades_per_day`, `max_trades_per_window`, `max_window_fee_share_bp`, `max_leverage`, `allowed_symbols`, `allowed_product_types`, `kill_switch_scope` (`"global" \| "connection" \| "profile"`). |

### 3.3 Profile Schema (`schema_version = 1`)

Strictly data-only, version-pinned, zero secrets.

| Section / Field | Type | Required | Description |
| --- | --- | --- | --- |
| `schema_version` | `u16` | yes | Must be `1`. |
| `id` | `str` (`[a-z0-9][a-z0-9_-]{1,63}`) | yes | Unique profile identifier. |
| `name` | `str` | yes | Human-readable label. |
| `profile_version` | `str` (SemVer) | yes | Version pin for this profile definition. |
| `engine_version` | `str` (SemVer req) | yes | Compatible NeuraTrade engine version range (e.g. `">=0.1.0 <1.0.0"`). |
| `extends` | `str` | no | Optional base template path. |
| `connection` | `str` | yes | Connection `id` (or `"simulated"`). |
| `risk_policy` | `str` | yes | Local risk policy `id` (defaults to `"default-local-risk"`). |
| `mode` | `"paper" \| "testnet" \| "live"` | yes | Defaults to `"paper"`. `"live"` requires `risk_policy.live_trading_enabled = true` AND `connection.network = "mainnet"`. |
| `[capital]` | table | yes | `allocated_usdt` (decimal string → micro-USDT `Money`), `rebalance_hours` (`0` disables), `compound_profits` (`bool`). |
| `[universe]` | table | yes | `symbols`, `product_type`, `timeframe`, optional `symbol_weights` (missing weights split equally), optional `symbol_overrides` (matching `BTC/USDT` ↔ `BTC/USDT:USDT`). |
| `[strategy_risk]` | table | no | Portable risk hints (`target_position_size_pct`, `target_daily_loss_pct`, `target_drawdown_pct`, `target_leverage`). Effective limits are always `min(local_risk_cap, strategy_risk_hint)`. |
| `[strategy]` | table | yes | Data-only strategy spec: `family` (`"grid" \| "ladder" \| "signal" \| "rules" \| "composite"`), `template` (built-in library name), `params`, `rules` (built-in registry ids + causal `when` gates; no executable module paths), `steps` (for `composite` multi-strategy sleeves with `allocation_pct` summing to `100`). |
| `[hill_climb]` | table | no | Capital-growth & strategy optimization config (see §5). |
| `[marketplace]` | table | no | Portable publishing/copytrade metadata (see §6). |

---

## 4. Secret Hygiene & Wallet Signers

Plaintext secrets in TOML/YAML files are a **hard validation error**.

| Scheme | Example | Resolution |
| --- | --- | --- |
| `env:<VAR>` | `env:BITGET_API_KEY` | Read from process env / `$NEURATRADE_HOME/.env` into `std.Redacted<str>`. |
| `file:<PATH>` | `file:/run/secrets/hl_key` | Read trimmed UTF-8 file; refuse if POSIX group/other readable (`mode & 0o077 != 0`). |
| `kms:<URI>` | `kms:aws:arn:aws:kms:...` | External KMS signing/decryption (no private key enters NeuraTrade memory). |
| `wallet_signer:<KIND>:<ID>` | `wallet_signer:hardware:ledger-0` | Hardware wallet, MPC/Turnkey, or external local signer socket (`wallet_signer:ipc:/run/signer.sock`). |

- Blood's `config` package and `std.Redacted<T>` keep secrets out of parse errors, logs, telemetry, and MCP/ACP responses.
- A static secret-pattern check rejects inline hex private keys (`0x[0-9a-fA-F]{64}`), seed phrases, or unprefixed values under `[auth]`.
- `neuratrade profile export` strips `connection` and `risk_policy` bindings (replacing with placeholders) and verifies zero secret references and zero executable module paths before emitting.

---

## 5. Multi-Strategy & Hill-Climbing (`X → XXXXX`) Lifecycle

Supports climbing from starting capital `X` to target capital `XXXXX` by testing, tuning, and combining strategies across capital tiers:

- **`[[hill_climb.stages]]`**: Capital-tier ladder (`min_equity_usdt`..`max_equity_usdt`) specifying strategy references and target sizing/drawdown hints as equity grows (all clamped by `risk_policy` caps).
- **`[hill_climb.mutable_knobs]`**: Explicit `{ min, max, step }` bounds matching `autoresearch/knobs.ts` (`rungs`, `grid_step_bp`, `grid_max_grids`, `grid_pause_after_loss_bars`, `stop_ratio_x100`, `target_ratio_x100`, `max_hold_bars`, `chop_gate_adx`). Mutations outside bounds are rejected before backtesting.
- **`[hill_climb.keep_guards]` & `[hill_climb.claim_bars]`**: Encode `autoresearch/goals.ts` v2 thresholds in basis points.
- **`[hill_climb.readiness]`**: Encode G1–G4 thresholds from `src/scalping/readiness.ts`.
- **Promotion Gate Invariant**: A profile advances `paper → testnet → micro_live → scaled_live` only when G1–G4 and `claim_bars` pass on out-of-sample data AND, for live tiers, explicit operator approval is recorded. Automated champion updates use Blood's comment-preserving `toml` editor and increment `lineage_generation`.

---

## 6. Marketplace & Copytrade Portability

```toml
[marketplace]
publishable = false
slug = "neuratrade/default-grid-paper"
version = "0.1.0"
license = "MIT"
author = "neuratrade"
copytrade_mode = "disabled" # disabled | signal_only | mirror
provenance_sha256 = ""
```

- **Data-only & zero-secret enforcement**: Validator refuses `publishable = true` if the profile contains any `secret_ref`, connection endpoint, wallet address, local risk override, or executable module reference.
- **Reproducible provenance**: `provenance_sha256` hashes the canonical JSON projection (`std.json.encode`) of `profile_version`, `engine_version`, `[universe]`, `[strategy_risk]`, `[strategy]`, and `[hill_climb]`.

---

## 7. Blood Package Contract (Aligned with Migration Plan)

Implemented in pure Blood on top of Migration PR #1 (never colliding with `src/cli` or exchange adapters):

| Blood Package | Capabilities (`caps`) | First-Party Deps | Responsibility |
| --- | --- | --- | --- |
| `nt_config_schema` | `[]` (pure) | `toml`, `yaml` | Typed structs/enums (`ConnectionConfig`, `LocalRiskPolicy`, `ProfileConfig`, `EffectiveProfile`, `Money`, `Attribution`), `@derive(std.Json, std.JsonSchema)`, TOML/YAML decode & comment-preserving TOML encode, risk clamping (`min(local_cap, hint)`), version-pin & data-only validation, secret-leak rejection. |
| `nt_config_io` | `[.Fs, .Env]` | `nt_config_schema`, `config` | Load `$NEURATRADE_HOME`, resolve `extends` chains, enforce POSIX permissions on `file:` refs, populate `std.Redacted<str>`, validate cross-profile connection capital sums. |

### 7.1 CLI / MCP / ACP Surface Contract

- **CLI**: `neuratrade connection list|validate|test`, `neuratrade risk validate`, `neuratrade profile list|validate|resolve|init --template <name>|export|diff`.
- **MCP / ACP**: Exposes `config.schema` (from `@derive(std.JsonSchema)`), `profile.resolve`, `profile.validate`, and `profile.propose_mutation` (bounded by `[hill_climb.mutable_knobs]`, never mutating `connections/`, `risk/`, or `live_trading_enabled`).

---

## 8. Verification Plan (Near-Zero Unit Tests)

1. **Integration (`blood test` with `std.sys.MemFs`)**:
   - Load all 7 files in `templates/` (TOML + YAML) and assert identical canonical JSON projection for equivalent TOML/YAML profiles.
   - Risk clamping check: assert a profile requesting `target_leverage = 20` or `target_drawdown_pct = 50` is clamped to `risk_policy` caps (`3` and `5`), and cannot enable `live_trading_enabled`.
   - Multi-profile connection check: N profiles bound to 1 connection succeed when `sum(allocated_usdt) <= max_total_capital_usdt` and fail closed when exceeded by 1 micro-USDT.
   - Secret redaction & data-only check: canary secret never leaks into errors/JSON/exports; executable module fields fail validation.
2. **E2E Smoke**:
   - Run the compiled Blood CLI validator against every file in `templates/` in CI; fail if any template drifts from the schema.
3. **Fuzzing (`blood test --fuzz`)**:
   - Fuzz TOML & YAML inputs into `nt_config_schema` parser, risk clamper, and secret-leak detector.
4. **TLA+ Model Checking (`irfndi/tla-blood`, extending Migration PR #2)**:
   - `SafetyNoLiveWithoutGate`: no mainnet order unless `mode == "live" /\ risk_policy.live_trading_enabled /\ ~KillSwitchEngaged /\ ReadinessPassed`.
   - `SafetyRiskClampMonotonic`: effective risk limits never exceed `risk_policy.caps`.
   - `SafetyCapitalPartition`: for every connection `c`, `Sum({p.allocated : p in ActiveProfiles(c)}) <= c.max_total_capital`.
   - `SafetyPromotionMonotonic`: promotion `paper -> testnet -> micro_live -> scaled_live` cannot skip readiness or operator approval.
5. **Formal Proofs (Lean / Bend)**:
   - Prove micro-USDT `Money` partition sums and clamped risk-limit comparisons never overflow or silently round below a limit.
