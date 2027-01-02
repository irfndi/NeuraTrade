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

## Paper ledger writer (stage 7)

`PaperLedgerWriter` bounds the paper grid writer contract to two ledger
keys, two candidate writers, and two stable fill identities per ledger.
Different ledgers may have different owners at the same time. The global
halt latches for the run and survives a crash. A crash releases ownership
and loses prepared input and the applied view, but not the ordered
committed effects or a retained confirmation. A new owner reconstructs
the committed view from the same inputs; a retained confirmation can
still be booked once while halted because it is evidence of an earlier
fill, not a new fill. The model checks exclusive ownership per key,
at-most-once booking and application, preservation of the committed view
on restart, and no new fill evidence after halt.

In the TypeScript grid path, the state key is (exchange, symbol,
timeframe). `recordGridExit` in
[`repository.ts`](../../services/neuratrade-cli-ts/src/paper-trading/repository.ts#L5076-L5125)
books the exit and post-exit state in one SQLite transaction; given a
recovery ID, an existing trade ID skips both writes and consumes the
recovery row. The grid iteration
[replays retained exits before the halt guard](../../services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts#L2404-L2461).
Unlike the model, TS reloads a persisted state snapshot rather than
folding an event log. The model represents fill effects by their ordered
IDs, not amounts, positions, or market execution. It does not cover
recovery when a venue confirmation never reached durable storage, or any
exchange reconciliation.

The passing model is a gate for the intended stage 7 contract, not proof
of TS conformance. SQLite serializes writes but does not give a process
exclusive ownership across the grid state's
[load](../../services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts#L518-L529)
and later booking. Two processes can evaluate the same state; the
[time/random trade ID](../../services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts#L149-L151)
only deduplicates a replay that keeps the saved ID, not independent
calculations of the same logical fill. The model also requires halt to
gate new fills at booking. In TS the
[paper halt guard](../../services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts#L615-L635)
blocks flat entries but lets an open, not-locally-killed paper position
reach the [exit evaluation](../../services/neuratrade-cli-ts/src/paper-trading/grid-engine.ts#L2717-L2729);
the pre-bar check is not part of the ledger transaction.

Run the same advisory CI checks from the repository root:

```sh
tla-blood verification/tla/PaperLedgerWriter.tla
tla-blood verification/tla/PaperLedgerWriter.tla --cfg verification/tla/PaperLedgerWriterBrokenOwnership.cfg
tla-blood verification/tla/PaperLedgerWriter.tla --cfg verification/tla/PaperLedgerWriterBrokenReplay.cfg
```

The real model must exit 0. The two broken configurations keep the same
invariants and must exit 12: admitting a second owner violates
`SingleWriter`, and applying a booked fill again on restart violates
`NoDuplicateFill`.

## Hill-climb promotion and stage ladder

`HillClimbPromotion` models the product-side state machine of
[`docs/specs/strategy-hill-climbing.md`](../../docs/specs/strategy-hill-climbing.md)
and `blood/src/hill_climb_core.blood`: the champion promotion write protocol
and the capital-stage ladder checkpoint (`evaluate_checkpoint`).

The promotion side abstracts the compare-and-swap on
`hill_climb.lineage_generation` from `apply_promotion` and the profile
preservation contract of `promotion_preserves_profile`. A claim is prepared
against the generation the writer read, committed once, and may be retried
when the write response is lost; the generation guard rejects the retry of
an already committed write instead of double-incrementing. Claim evidence
(walk-forward, holdout, deflated Sharpe) is assumed, not modeled. The write
itself is abstracted to the local risk policy and live-enablement bit;
connections, deployment stage, and capital are not modeled because the
preservation contract treats them identically.

The ladder side mirrors the checkpoint over a three-tier seed/growth/scale
ladder in small integer units: completion before the high-water update, the
below-floor halt, drawdown demotion to the eligible tier on the pinned high
water, equity demotion, and upward hysteresis of two consecutive qualifying
checkpoints with at most one tier per checkpoint. Amounts, fees, portfolio
composition, and rebalancing mechanics are not modeled; equity is an
unconstrained small integer input per checkpoint.

The checked invariants include: a promotion never enables live trading and
never loosens the local risk caps, `lineage_generation` is monotonic and a
single claim never bumps it twice under retries, entries stay latched once
blocked, completion is terminal and never raises the tier, demotion steps
down at least one tier on breach (halt at the bottom tier only), advancement
never skips a tier and requires hysteresis, rebalancing enabled, and equity
in the next band.

Run the advisory checks from the repository root:

```sh
tla-blood verification/tla/HillClimbPromotion.tla
tla-blood verification/tla/HillClimbPromotion.tla --cfg verification/tla/HillClimbPromotionBrokenWrite.cfg
tla-blood verification/tla/HillClimbPromotion.tla --cfg verification/tla/HillClimbPromotionBrokenRetry.cfg
tla-blood verification/tla/HillClimbPromotion.tla --cfg verification/tla/HillClimbPromotionBrokenHysteresis.cfg
```

The real model must exit 0. The three broken configurations keep the same
invariants and must exit 12: a promotion write reaching outside
`lineage_generation` violates `PromotionNeverEnablesLive`, an unguarded
retry violates `NoDoubleIncrement`, and single-checkpoint advancement
violates `HysteresisTwoPasses`.
