# Blood migration baseline

Use `make migration-status` for a summary or `python3 scripts/blood-migration-counter.py --json` for machine-readable counts. Run from a checkout that contains the frozen commit (a shallow checkout must fetch it).

`blood-baseline.json` fixes the denominator at 145 legacy runtime files and 79,928 nonblank lines, including comments: the TypeScript CLI entrypoint, non-test TypeScript under its `src/`, and Rust under `crates/*/src/`. The majority target is 39,965 LOC. Tests, standalone scripts, other services, SQL, and Bend proofs are outside this denominator.

Update only statuses as work merges; paths, inclusive source line ranges, and LOC refer to the frozen commit. An unsplit file counts as one slice. Use `remaining` for work still to do, `shadow-only` for a parallel implementation that has not taken over, `blocked` for work that cannot proceed, and `retired` only once Blood is authoritative for the slice, the relevant checks pass, and its legacy implementation is gone. The headline remaining LOC includes shadow-only and blocked work. File counts show files with at least one matching slice, so a partially retired file can appear in more than one category.

The separate current-runtime report reads committed `HEAD`, not the working tree. It reports added paths, Git-detected moves within the runtime, missing baseline paths, and paths with changed LOC. Those changes do not alter the baseline or grant retirement credit.

Blood is authoritative for the first retired runtime slice: the frozen TypeScript LOC for `src/scalping/deflated-sharpe.ts` and `src/scalping/performance-metrics.ts`. Those files are now thin Bun adapters that validate inputs and marshal arrays across the production `bun:ffi` boundary; the mathematical implementations live in `blood/src/deflated_sharpe.blood` and `blood/src/performance_metrics.blood`. The normal CLI startup path resolves and validates the pinned shared library before dispatching commands, and the production runtime image copies it beside the compiled CLI. `scripts/check-blood-import-boundary.py` remains enforced in CI and allows only the startup readiness check plus these explicitly cut-over adapters to import `src/blood`. The production boundary is the function-specific Blood C ABI loaded through `bun:ffi`; this covers Bun/native Linux packaging only. Cloudflare Workers cannot load `bun:ffi` or the Linux ELF library. Worker paths do not import the retired research-math modules; worker paths that import the TypeScript indicators and symbol statistics remain on the pure TypeScript implementations until a separate wasm32 bridge is designed and built. The packaged Linux artifact is built through the `.zig-version`-pinned hermetic `zig cc` driver (`scripts/zig/blood-cc-zig.sh`), while `scripts/install-blood-toolchain.sh` and `scripts/blood-toolchain-pins.txt` pin the Blood release archive hashes. Run `make blood-check blood-test blood-build` using the root `.blood-version` pin. The root `.tla-blood-version` pin is for the separate model-checker workflow; this package does not fetch or build that checker.

Blood is also authoritative for the frozen TypeScript LOC for `src/risk/guards.ts`. The remaining TypeScript file keeps the public Effect service/types, mode defaults, and presentation formatting; the pre-trade decision logic lives in the production wire evaluator in `blood/src/risk.blood`. `src/blood/risk-guard.ts` marshals a JSON byte frame through `neuratrade_blood_evaluate_risk`, transporting drawdown/daily-loss monetary inputs and percent caps as exact decimal strings rather than lossy floats. Those exact strings are authoritative for percent boundaries; their f64 mirrors intentionally remain only for legacy non-percent arithmetic and display, so precision divergence is explicit rather than a consistency error. Blood returns ordered, internally tagged violation facts whose fields are specific to each kind (no sentinel payload fields); the adapter validates that literal union and formats those facts with the legacy JavaScript/Decimal.js message semantics. Exact decimal arithmetic uses Blood's 96-bit decimal envelope (scale 0–28); unrepresentable exact inputs fail closed instead of rounding silently, and malformed bridge input or startup load failure prevents approval rather than bypassing the guard; operational bridge failure is a typed `BloodBridgeError` in the guard error channel, distinct from an ordinary `RiskError` denial. The live-grid CLI surface is covered by the startup-failure e2e check.

Blood is also authoritative for the frozen TypeScript LOC for `src/scalping/market-filter.ts` and `src/scalping/exit-engine.ts`. The remaining TypeScript files are public adapters. Hot-path market-filter and RSI-exit decisions use fixed typed-array/scalar exports (`neuratrade_blood_evaluate_scalping_market` and `neuratrade_blood_check_rsi_exit`) rather than per-bar JSON documents; trailing candle arithmetic and all pass/fail threshold decisions execute in Blood, while causal indicator values remain TypeScript input preparation. Lower-frequency exit-level and ATR-calibration requests use validated JSON byte frames through `neuratrade_blood_evaluate_scalping` because they carry variable-length candle windows and are not evaluated for every markerless backtest bar. The higher-timeframe relation transports an explicit equality fact so strict fast-is-below-slow semantics are not collapsed into a boolean. The causal-series RSI branch in the backtester uses the same Blood decision export rather than a TypeScript duplicate. Non-finite or non-integer direct ABI inputs fail closed instead of being silently coerced through JSON.

## Order-book depth parsing (shadow only)

The order-book shadow port in `blood/src/orderbook.blood` covers only pure Binance, Bitget, and Bybit depth-payload parsing/normalization and shared depth-level validation. It performs no network access and is not called by the product. `make blood-orderbook-parity` checks the frozen TypeScript goldens in `fixtures/orderbook-parity/`, compares Blood output differentially against the offline TypeScript oracle, and runs a seeded malformed-payload sweep that must fail closed.

## Shadow grid replay

Run `make blood-grid-parity` against `fixtures/parity/grid-parity.json`. Set
`GRID_PARITY_FIXTURE` to use another copy, or pass its path as a positional
argument via `GRID_PARITY_ARGS`. With the CLI's locked Bun dependencies installed,
`make blood-grid-parity GRID_PARITY_ARGS='--fuzz-seeds 20270102:128'` also checks
generated candle paths against the actual offline TypeScript engine.
The Blood replay properties can also be repeated with
`cd blood && blood test --seeds 20270102:128` on the pinned toolchain.

The oracle is TypeScript: Blood compares the ordered fills, modeled fees and
capital ledger, final position and cursor, and pause/kill state without numerical
tolerance. In particular, short entry slippage divides by the slippage factor,
position size compounds with capital, and close accounting uses the modeled
return rather than Rust's cash ledger. The separate integer-micro rung-crossing
signal mirrors `nt-grid::evaluate`.

The grid counter entries cover the shadow paper decisions and offline replay
within those frozen slices; they do not mark any legacy code retired or claim
coverage of live orders, contract sizing, reconciliation, database recovery,
funding feeds, or Rust resume/risk-ledger state. Nothing wires this module into
the CLI, deployment, or order placement.

## Money, candles and risk shadow parity

Run `make blood-parity` against [PR #503's frozen fixtures](https://github.com/irfndi/NeuraTrade/pull/503). To use a separate fixture checkout, set `PARITY_FIXTURES_DIR` to its `fixtures/money-risk-parity` directory. The runner compares all three domains against the TypeScript column, including the rows where Rust disagrees; neither legacy implementation is changed. `make blood-test` runs the seeded properties without requiring the fixtures.

- **Money:** `Money` stores signed integer micro-USDT, with Rust's saturating whole-unit constructor and truncating cent display. The separate decimal API uses the locked Blood decimal package for TS half-away rounding and explicit number conversion. It accepts exact finite decimal strings within a 96-bit mantissa and scales 0–28; unrepresentable input fails rather than rounding silently. It does not claim parity with arbitrary Decimal.js values outside that envelope.
- **Candles:** `Panel` stably sorts by timestamp and stores exact decimal prices and volumes rather than rounding venue input to micros. The frozen parity fixtures still supply legacy integer micros, which the harness converts exactly into decimals before observation. Only the TS-compatible observation round-trips them through binary64. That legacy helper is restricted to micro-exact decimal inputs and deliberately reproduces TS's integer-to-binary64 conversion, including precision loss above 2^53. The TS `i64-price-extrema` fixture turns `i64::MAX` into `i64::MAX + 1`; the exact panel does not. TS money number round-trips likewise lose micros on large balances. These conversions are not suitable for exact ledger state.
- **Risk shadow replay:** The integer-micro parity oracle uses TS live defaults, hard-denies upon throughput violations, skips an absent leverage cap input, and uses strict drawdown and inclusive realized-loss boundaries (including the zero-limit policy). It denies nonpositive day starts. The percentage comparisons for drawdown and daily realized loss use widened integer cross-products with no intermediate division. The floor, position, notional, minimum orderable, and window fee-share checks reproduce the TS binary64 comparisons; that arithmetic is not a guarantee of exact threshold behavior. A realized-loss cap alone does not catch an unrealized equity loss, and omitting leverage does not prove that the venue leverage is within limits. This oracle remains separate from the production exact-decimal wire evaluator described above.

## Paper fill simulation (shadow only)

Run `make blood-paper-fill-parity`. It checks `fixtures/paper-fill-parity/scenarios.json` and then runs the seeded differential fuzz range in `PAPER_FILL_FUZZ_SEEDS` (default `0:100`) against the production TypeScript spot engine and an in-memory SQLite ledger. The fixture inputs drive controlled partial entry and close-fill evidence, gap fallback prices, scale-outs, fees, signal exits, open positions, and long/short stop or take-profit exits.

The Blood module is offline and shadow-only. It mirrors the shared spot/futures paper fill decisions and accounting: exit priority, gap-aware fallback fill prices, explicit close-fill price and fee evidence, partial scale-out sizing, realized PnL percentage, entry/exit fee deduction, and scaled-out position updates. It deliberately excludes ledger I/O, persistence transactions, venue adapters, sizing, leverage policy, ladder, and grid logic. The baseline slices marked `shadow-only` are therefore narrow arithmetic and decision ranges inside `engine.ts`, `futures-engine.ts`, and `repository.ts`; the surrounding integration glue remains `remaining`.

## Shadow ladder replay

Run `make blood-ladder-parity` against `fixtures/parity/ladder-parity.json`.
Set `LADDER_PARITY_FIXTURE` to use another copy, or pass its path as a
positional argument via `LADDER_PARITY_ARGS`. With the CLI's locked Bun
dependencies installed, `make blood-ladder-parity
LADDER_PARITY_ARGS='--fuzz-seeds 20270102:128'` also checks generated candle
paths against the offline TypeScript ladder engine through
`services/neuratrade-cli-ts/scripts/blood-ladder-oracle.ts`.

The oracle drives the pure TypeScript `advanceLadderBar` state machine and the
Blood replay mirrors it field for field: rung arming and fills, target/stop/
liquidation/max-hold exits, per-position drawdown exits, funding accrued at
close for whole 8h intervals, the `maxNotionalPct` sizing cap, maintenance-
margin liquidation pricing, and SMA trend filtering (including warmup bars,
where an NaN trend skips the bar unless entries are blocked). Inputs carry the
ladder config and sizing knobs explicitly, including `trend_filter_period`,
`funding_rate_pct8h`, `max_position_drawdown_pct`, `maintenance_margin_rate`
and `max_notional_pct` (`< 0` means no cap). Candle volume is required, not
defaulted.

The ledger `fee` is not a booked debit: both engines model fees inside the
closed rung's return. The harness reconstructs that capital impact as
`capital_before * clamp(max_position_pct, 0, 100) * max(1, leverage) *
fee_bps / (max(1, floor(rungs)) * 1_000_000)`, with zero fee on liquidation,
so the clamps are applied exactly like the TypeScript engine.

Exact Decimal.js parity is only claimed inside Blood's fixed-scale envelope:
nonzero monetary values must be at least `1e-9` and below `1e20`. The checker
rejects inputs or observations outside that envelope instead of comparing them
silently, rejects duplicate JSON keys, bounds `first_bar_index` (<= 4096),
candle counts and integer config fields, and applies a subprocess timeout.
The shadow module remains isolated from the runtime, deploy, and order paths.
