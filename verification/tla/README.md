# Risk approval and halts

The model explores a single grid position and a single breaker pool. It
abstracts the native approval seal and hard limits into a risk decision
(`crates/nt-risk/src/lib.rs`, `crates/nt-execution/src/lib.rs`). In particular,
`approve_full` can mint a seal while returning throughput notes that halt
new entries. It combines that contract with the TypeScript grid engine's
entry gates: an open daily-loss breaker, the global kill switch, and the
local drawdown latch (`services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts`
and `src/risk/` in the same service). The breaker and drawdown latch do not
gate normal position exits; the global kill switch does. The drawdown latch
can clear only on a flat check with the global switch disengaged and the
drawdown below its limit.

Amounts, thresholds, persistence, exchange reconciliation, and asynchronous
interleavings inside a grid check are not modeled. This checks the bounded
safety model, not conformance of the Rust or TypeScript implementation.

The advisory workflow builds the checker at `.tla-blood-version` with
`.blood-version`. With that binary on `PATH`, run both checks from the
repository root:

```sh
tla-blood verification/tla/RiskApproval.tla
tla-blood verification/tla/RiskApproval.tla --cfg verification/tla/RiskApprovalBrokenKillSwitch.cfg
```

The first run exits 0. The second disables just the entry's kill-switch guard
and keeps the same invariants; it must show `NoEntryWithEngagedKillSwitch`
violated and exit 12.
