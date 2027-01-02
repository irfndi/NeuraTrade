# Grid and ladder replay parity

Run `./scripts/check-grid-ladder-parity.sh` from the repository root. It runs
the TypeScript paper engines and Rust examples offline against the same
fixtures. The check fails on drift from either committed golden. It also
prints every cross-engine difference in the shared outputs, with numeric
deltas in Rust-minus-TS order. Differences already in the goldens do not
fail the check; a new port should match its intended reference, not average
the two baselines.

The grid inputs come from `nt-grid/examples/paper_engine_check.rs`. The
50 bp case captures a long target and short stop; turning slippage off keeps
the same candles and ends with a short open. Ladder uses the seed/fill/target
sequence and the 8% drawdown re-anchor/pause/retry sequence from
`nt-ladder/examples/ladder_parity.rs`, including the 3× leverage and 15 bp
entry-cross cases. All ladders are in paper mode without contract specs or
trend/ADX filters. Grid uses an in-memory SQLite ledger, with market data
and risk services isolated from the venue.

The shared output uses USDT and base units (decimal text), epoch milliseconds,
and ordered fills and closes. Grid fill quantity is unsigned; Rust also
records signed fills and cash flow from `nt_ledger` under `native_ledger`.
Grid TS and both ladder engines model fees in the return rather than booking
separate debits, so their ledger `fee` is the modeled fee's capital impact.
Ladder also captures capital, peak, and pause after each candle. Engine-local
counters and resume metadata are pinned against each engine's own golden
under `native_state`; they have no shared equivalent. Random trade IDs and
wall-clock timestamps are not captured.

Known differences include grid short-side slippage (TS divides by the
slippage factor; Rust subtracts the basis points), grid sizing (TS compounds;
Rust sizes off starting capital), fee accounting (TS modeled return vs.
Rust cash flow), and the TS decimal/number vs. Rust integer-micro precision.
The command reports the field-level differences without numerical tolerance.

To intentionally replace both goldens after reviewing an engine change, run
`./scripts/check-grid-ladder-parity.sh --capture` and review the JSON diff.
Do not recapture the baselines just to make a new port pass.
