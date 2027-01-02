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
