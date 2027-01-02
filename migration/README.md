# Blood migration baseline

Use `make migration-status` for a summary or `python3 scripts/blood-migration-counter.py --json` for machine-readable counts. Run from a checkout that contains the frozen commit (a shallow checkout must fetch it).

`blood-baseline.json` fixes the denominator at 145 legacy runtime files and 79,928 nonblank lines, including comments: the TypeScript CLI entrypoint, non-test TypeScript under its `src/`, and Rust under `crates/*/src/`. The majority target is 39,965 LOC. Tests, standalone scripts, other services, SQL, and Bend proofs are outside this denominator.

Update only statuses as work merges; paths, inclusive source line ranges, and LOC refer to the frozen commit. An unsplit file counts as one slice. Use `remaining` for work still to do, `shadow-only` for a parallel implementation that has not taken over, `blocked` for work that cannot proceed, and `retired` only once Blood is authoritative for the slice, the relevant checks pass, and its legacy implementation is gone. The headline remaining LOC includes shadow-only and blocked work. File counts show files with at least one matching slice, so a partially retired file can appear in more than one category.

The separate current-runtime report reads committed `HEAD`, not the working tree. It reports added paths, Git-detected moves within the runtime, missing baseline paths, and paths with changed LOC. Those changes do not alter the baseline or grant retirement credit.

The isolated package in `blood/` is not part of the runtime or deploy. Run `make blood-check blood-test blood-build` using the root `.blood-version` pin. The root `.tla-blood-version` pin is for the separate model-checker workflow; this package does not fetch or build that checker.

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

## Money, candles and risk (shadow only)

Run `make blood-parity` against [PR #503's frozen fixtures](https://github.com/irfndi/NeuraTrade/pull/503). To use a separate fixture checkout, set `PARITY_FIXTURES_DIR` to its `fixtures/money-risk-parity` directory. The runner compares all three domains against the TypeScript column, including the rows where Rust disagrees; neither legacy implementation is changed. `make blood-test` runs the seeded properties without requiring the fixtures.

- **Money:** `Money` stores signed integer micro-USDT, with Rust's saturating whole-unit constructor and truncating cent display. The separate decimal API uses the locked Blood decimal package for TS half-away rounding and explicit number conversion. It accepts exact finite decimal strings within a 96-bit mantissa and scales 0–28; unrepresentable input fails rather than rounding silently. It does not claim parity with arbitrary Decimal.js values outside that envelope.
- **Candles:** `Panel` stably sorts by timestamp and retains the original micro prices. Only the TS-compatible observation round-trips them through binary64. The TS `i64-price-extrema` fixture turns `i64::MAX` into `i64::MAX + 1`; the exact panel does not. TS money number round-trips likewise lose micros on large balances. These conversions are not suitable for exact ledger state.
- **Risk:** The pure approval uses TS live defaults, hard-denies upon throughput violations, skips an absent leverage cap input, and uses strict drawdown and inclusive realized-loss boundaries (including the zero-limit policy). It denies nonpositive day starts. The percentage comparisons for drawdown and daily realized loss use widened integer cross-products with no intermediate division. The floor, position, notional, minimum orderable, and window fee-share checks reproduce the TS binary64 comparisons; that arithmetic is not a guarantee of exact threshold behavior. A realized-loss cap alone does not catch an unrealized equity loss, and omitting leverage does not prove that the venue leverage is within limits.

## Paper fill simulation (shadow only)

Run `make blood-paper-fill-parity`. It checks `fixtures/paper-fill-parity/scenarios.json` and then runs the seeded differential fuzz range in `PAPER_FILL_FUZZ_SEEDS` (default `0:100`) against the production TypeScript spot engine and an in-memory SQLite ledger. The fixture inputs drive controlled partial entry and close-fill evidence, gap fallback prices, scale-outs, fees, signal exits, open positions, and long/short stop or take-profit exits.

The Blood module is offline and shadow-only. It mirrors the shared spot/futures paper fill decisions and accounting: exit priority, gap-aware fallback fill prices, explicit close-fill price and fee evidence, partial scale-out sizing, realized PnL percentage, entry/exit fee deduction, and scaled-out position updates. It deliberately excludes ledger I/O, persistence transactions, venue adapters, sizing, leverage policy, ladder, and grid logic. The baseline slices marked `shadow-only` are therefore narrow arithmetic and decision ranges inside `engine.ts`, `futures-engine.ts`, and `repository.ts`; the surrounding integration glue remains `remaining`.
