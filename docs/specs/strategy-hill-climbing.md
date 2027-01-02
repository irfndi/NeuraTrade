# Strategy hill-climbing harness

## 1. Scope and state

The harness searches for strategies that can grow starting capital `X` toward target capital `XXXXX` by testing, tuning, combining, and staging them. The target is a planning endpoint, not a return promise or an instruction to fund or trade an account. This design extends the [profile contract](connection-profiles.md) and uses the [CLI/MCP/ACP operation boundary](../superpowers/specs/cli-mcp-acp-interface-design.md). New implementation goes in Blood. Coordinate with the Neura-Migration Engineer on ports and parity verification; this work does not edit `src/cli` or exchange adapters, place orders, manage credentials, or alter operator risk policies.

Keep three states separate:

| State | Meaning |
| --- | --- |
| **Research incumbent** | Best retained confirm result. A guard-failing seed may improve on score while the incumbent also fails; after a guard pass, never replace the incumbent with a failing candidate. This state cannot change an active profile. |
| **Claimed champion** | A guard-passing incumbent that meets claim bars and passes chronological walk-forward, the frozen holdout, and the selection-bias check. A claim is evidence, not deployment authority. |
| **Deployment promotion** | An authorized one-step advancement of the exact claimed strategy: `paper → testnet → micro_live → scaled_live`. It requires readiness and, for live tiers, current real-money evidence and explicit operator approval. |

Capital tiers (`seed → growth → scale` in the default ladder) respond to equity and drawdown. They do not advance deployment, which responds to evidence and authorization. Reaching the target or changing tiers never raises a local risk cap.

## 2. Units, bounds, and comparators

Use the profile schema's decimal-string money wire format and signed integer micro-USDT `Money` internally (1 USDT = 1,000,000 units). Use checked wide intermediates for sums and ratios. Rate thresholds use integer basis points (`100 bp = 1%`); ratio fields such as `stop_ratio_x100` or `min_profit_factor_x100` encode `100 × ratio`. Convert fraction metrics to bp by multiplying by 10,000 and percentage-point metrics by multiplying by 100. Compare the unrounded value to the integer threshold (cross-multiply where possible); never round displayed metrics into a pass. Non-finite ranking scores and undefined or non-finite claim statistics fail closed. The readiness profit-factor convention is separate: positive profits with no losses can yield `+∞`; missing/undefined evidence must not be represented as that case.

| Decision | Canonical Blood comparison | Legacy reconciliation |
| --- | --- | --- |
| Screen | Finite score and, if a screen incumbent exists, `score > incumbent_screen_score - 0.0025`. Compare unrounded log-return scores within the same phase. | TS uses a strict floor; Bend's finite-range proxy only serves as an oracle on its documented domain. |
| `keep_guards` | Log return and expectancy must be strictly positive and `>=` their configured minima; win rate and trades per symbol-month are `>=` minima; median drawdown is `<=` its cap. | TS keep log return is strictly `> 0`; TS keep `expectancyPct > 0.0002` means `> 0.02 bp`, and Bend checks `> 0 bp`. The profile's portable defaults, `1 bp` log return and `2 bp` expectancy, are intentionally stricter. |
| `claim_bars` | Inclusive `>=` minima, inclusive `<=` drawdown cap; keep guards must still pass. | TS/Bend log return `>= 0.08` is `>= 800 bp`; claim `expectancyPct >= 0.001` means `>= 0.1 bp`, not the profile's `10 bp`. Use the profile thresholds, not the legacy literals. |

The [ladder template](../../templates/profiles/default-ladder-hillclimb.toml) is authoritative for portable defaults. In order `min_median_log_return_bp`, `min_win_rate_bp`, `max_median_drawdown_bp`, `min_trades_per_sym_month`, `min_expectancy_bp`, its keep values are `(1, 5200, 1200, 4, 2)` and claim values are `(800, 5500, 1100, 4, 10)`. Reject claim configurations that loosen any corresponding keep threshold.

`hill_climb.mutable_knobs` is a whitelist of typed `{ min, max, step }` entries: `rungs`, `grid_step_bp`, `grid_max_grids`, `grid_pause_after_loss_bars`, `stop_ratio_x100`, `target_ratio_x100`, `max_hold_bars`, `chop_gate_adx`. Require integer `min <= max` and `step > 0`. A typed, in-bounds seed can be off-lattice (e.g. `target_ratio_x100 = 195`). A changed value must be on the lattice `min + k × step` for integer `k >= 0`, not exceeding `max`; unchanged seed values need not be snapped. Generators step or snap within that lattice, breaking equal-distance ties toward the lower value. The validator rejects external out-of-bounds, off-lattice, unknown, or non-whitelisted changes before any backtest. Non-mutable profile params stay pinned even on hard restart.

## 3. Search and evidence

Pin `DatasetProvenance { venue, source_timeframe, panel_timeframe, symbols, first_bar_ms, last_bar_ms, bar_count_by_symbol, content_hash }` at run creation. Canonically order symbols and bars, validate strictly increasing timestamps, and hash the exact normalized inputs, including any historical funding data used. Also pin engine/profile versions, fees/slippage, fold boundaries, holdout bounds, and PRNG algorithm/version and seed. An incompatible pin cannot reuse an incumbent score or resume a run. Test decisions and replay with fixed pins; wall-clock stops affect how much work runs, not the score returned for a completed evaluation.

1. **`screen`**: Generate bounded weighted one- or multi-knob perturbations, with occasional hard restarts of the mutable subset. The runner takes a seed from `.Rand` only if omitted, persists it, and feeds a deterministic PRNG to the pure search. Screen and confirm use only the selection prefix. Start with the existing `PHASE_GEOM` for the 15m ladder evaluator: 672-bar screen windows, 2,880-bar confirm windows, 96-bar stride. No score or incomplete/insufficient evidence cannot pass.
2. **`confirm`**: Compare median log return for the same pinned phase; when scores tie within the legacy `1e-9` tolerance, prefer lower drawdown, then higher expectancy at equal drawdown. Confirm always evaluates keep guards. Record rejected candidates too; only a kept, guard-passing candidate meeting claim bars can proceed.
3. **`walk_forward`**: Use predeclared chronological folds inside the selection prefix. In each fold, fit or select using training bars only, freeze the result, then score strictly later test bars. A candidate already selected using the full prefix cannot retrospectively count those folds as unbiased; generate each fold's selection with the same pinned recipe restricted to its training slice. Pin a positive minimum number of complete folds and require strictly more than half of the test windows profitable net of costs (the existing walk-forward recommendation). Empty or insufficient folds cannot qualify.
4. **`holdout`**: Freeze a trailing range before search (legacy ladder: last 2,880 × 15m bars). Neither selection nor walk-forward can read it. Freeze the confirm cohort and select the run's finalist before opening the holdout; a failure ends the claim attempt rather than feeding back into selection. Test the exact finalist against keep and claim thresholds on that range. Atomically consume at most one attempt per candidate and holdout snapshot, keyed by effective strategy content and snapshot identity, not worker or run ID. Resume can read a committed verdict, not re-run it; a consumed attempt with no committed verdict is inconclusive. Keep the result in a separate promotion record.
5. **`deflated_sharpe`**: For the same pinned confirm cohort, use the evaluated candidate's Sharpe, skewness, kurtosis, observation count and the distribution of comparable trial Sharpes, including discarded confirms. Follow `src/scalping/deflated-sharpe.ts` in the TypeScript CLI as the numerical oracle; default to the raw comparable trial count, not the count of winners. Do not substitute ranking score for Sharpe or include holdout in the cohort. Require the existing `robust` classification (`DSR >= 0.95`); missing, insufficient or invalid diagnostics block a claim.

The profile-scoped runner persists `ledger.jsonl` (each candidate, pins, phase verdicts, costs, and stop reasons), `champion.json` (current research incumbent), and `claimed.json` (immutable claim evidence for the current generation). Serialize compare-and-replace and profile writes; evaluations run outside the write lock. On claim, a comment-preserving TOML edit may record the champion on the paper research profile and increment `hill_climb.lineage_generation` once. Do not overwrite active testnet/live parameters, deployment stage, `connections/`, `risk/`, or `live_trading_enabled`. For YAML sources persist evidence and propose the profile diff, rather than rewriting YAML with the TOML editor. A checkpoint ties the claim, artifact revisions, and profile generation together; retrying a write must not double-increment or publish a partial claim.

## 4. Combining and staging strategies

- **Capital-allocation sleeves:** `family = "composite"` and `strategy.steps[].allocation_pct` partition one account budget and sum to exactly 100%. Allocate integer money without exceeding the total; break rounding remainder ties by declared step order. Evaluate `when` only with data available at the decision bar. An inactive sleeve keeps its allocation uncommitted, rather than increasing other sleeves' risk. The [signal ensemble](../../templates/profiles/default-signal-ensemble.yaml) illustrates 50% trend, 30% reversion and 20% funding carry.
- **Signal-level weighted vote:** Treat `Vote::Long`/`Vote::Short` as contributions to direction totals with nonnegative `weight_bp`; abstention adds nothing. The greater positive total wins; tie or silence means no entry. This follows `bend/sleeves.bend` for direction and `crates/nt-grid/src/sleeves.rs::combine_votes` for totals. Vote weights do not allocate capital, and winning a vote does not bypass sizing or execution guards.

`[[hill_climb.stages]]` is an ordered, contiguous ladder of nonempty `[min_equity_usdt, max_equity_usdt)` bands covering `[start_capital_usdt, target_capital_usdt)`. A shared boundary belongs to the higher tier; below the first band, halt advancement and new entries, and at target mark the plan complete without increasing exposure. Each stage inherits the parent strategy unless it supplies an optional `strategy_profile_id` (a data-only strategy selection, not a different connection or cap). Clamp each stage hint to both the resolved profile's effective limit and `LocalRiskPolicy` via `min`, and enforce aggregate connection limits.

Evaluate tiers at portfolio rebalance checkpoints; do not increase exposure mid-rebalance. On equity below the active minimum, step down to the eligible tier; on drawdown reaching the current tier's effective drawdown cap, block entries and demote at least one tier (halt at the bottom). For upward hysteresis require equity in or above the next band and drawdown below the effective cap of both the current and proposed tier at two consecutive checkpoints; reset the pending step on any failed observation, and advance at most one tier per checkpoint. Drawdown uses the pinned portfolio high-water equity, not a peak reset on demotion; demotion does not clear a risk latch. If rebalancing is disabled, do not auto-advance tiers; protective halts still apply.

**Deployment gates.** Advance only the exact claimed strategy with current evidence, never skip a stage, and never infer a live transition from changes to equity, capital tier, or profile knobs. Feed `evaluateReadiness` the main backtest result with explicit OOS and Monte Carlo evidence:

| Gate | Evidence and defaults |
| --- | --- |
| G1a | Main: trades per in-sample month `>=20` at 5m, `>=10` otherwise unless configured. |
| G1b | OOS: trades `>=10`. |
| G2a–c | Main: win rate `>=5000 bp`, profit factor `>=130 x100`, net expectancy strictly `>0` even though the template omits that floor. |
| G3a–b | OOS: net return `>=0 bp`, max drawdown `<=1500 bp`. |
| G3c–d | Monte Carlo: p95 max drawdown `<=2000 bp`, ruin probability `<=500 bp`. |
| G4 | Main: average duration `<=4 h`. |

Use the profile thresholds where present, with the existing CLI's 20% OOS and 200 Monte Carlo iterations as defaults. Require the claim's OOS bars separately. Both live tiers additionally require a current passing `real-money-readiness/v2` manifest for the exact candidate/cohort and explicit operator approval of that step. Live execution still requires mainnet, explicit live mode, local live enablement, and all applicable pre-trade guards, circuit breakers and kill switches. Hill-climb itself cannot place an order or clear any latch.

## 5. Blood packages and typed operations

| Package | Contract |
| --- | --- |
| `nt_hill_climb_core` (`caps=[]`) | Pure bounds, mutation given RNG state, evaluation orchestration over pinned values, evidence comparisons, allocation, and stage decisions. Uses schema types from `nt_config_schema` and pure Blood engine/risk ports. |
| `nt_hill_climb_runner` (`[.Fs, .Clock, .Rand, .Net]`) | Resolves config via `nt_config_io`, pins local or read-only historical data, enforces deadlines, persists artifacts, and hosts a cancellable, resumable run. No order credentials or private trade endpoints. |

The following are wire types, independent of transport. Records use the named fields below; `?T` is optional, IDs and artifact references are opaque strings, and clocks serialize as UTC timestamps.

```text
ResearchMode = backtest | paper | testnet
RunState = queued | running | paused | stopping | stopped | completed | failed
Phase = screen | confirm | walk_forward | holdout | deflated_sharpe
RunBudget = { max_trials: u32, max_compute_ms: u64 }
RunProgress = { trials_started: u32, trials_finished: u32, compute_ms: u64 }
HillClimbStartRequest = { connection_id, profile_id, mode: ResearchMode,
                          budget: RunBudget, seed: ?u64 }
HillClimbStatusRequest = { connection_id, profile_id, run_id }
HillClimbStopRequest = { connection_id, profile_id, run_id }
HillClimbStatusResult = { connection_id, profile_id, run_id, state: RunState,
                          phase: ?Phase, budget: RunBudget, progress: RunProgress,
                          incumbent_ref: ?ArtifactRef, claim_ref: ?ArtifactRef,
                          stop_reason: ?StopReason }
HillClimbStartResult = { run: HillClimbStatusResult, seed: u64,
                         dataset: DatasetProvenance }
HillClimbStopResult = { run: HillClimbStatusResult }
StopReason = operator_stop | budget_exhausted | claimed | evidence_rejected
           | evaluation_failure
ErrorCategory = usage | auth | risk_gate | venue | state | internal
HillClimbError = { code: ErrorCode, category: ErrorCategory, message: str,
                   retryable: bool, details: ErrorDetails }
ErrorCode = invalid_request | profile_not_found | unauthorized | run_not_found
          | run_conflict | snapshot_unavailable | provenance_mismatch
          | promotion_blocked | storage_failure
ErrorDetails = { field: ?str, run_id: ?str, failed_gates: ?list<str> }
```

`strategy.hill_climb.start` resolves and validates pins, accepts positive budgets within operator limits, and returns the run ID. Only one writer run per connection/profile may be active. `status` is read-only; `stop` is idempotent for the same authorized run, stops admitting trials immediately, and returns stopping or a terminal snapshot. Validate the bound connection/profile and caller on every operation. Exhaustion is a terminal status, not an implicit claim. Charge attempted trials at admission; charge elapsed active compute against a monotonic deadline across phases and resumes, bound concurrent work by the shared budget, and interrupt workers at the deadline. Do not publish unfinished work as a complete result. CLI `strategy hill-climb {start|status|stop}` and MCP `nt_hill_climb_{start,status,stop}` use these same results/errors.

**ACP v1.** `session.create` binds `connection_id`, `profile_id`, `mode`, `budget` and `risk_policy_id`; `session.prompt`/`session.step` drive the run. `session.cancel` quiesces and checkpoints; `session.resume` restores the same pins, RNG state, consumed holdouts and remaining budget; `session.close` ends the session and cannot restart a terminal run. Emit ordered events with `session_id`, `run_id`, monotonic `seq`, and a discriminated payload:

| Event | Payload |
| --- | --- |
| `metric_tick` | `phase`, `progress`; selection metrics only |
| `candidate_evaluated` | `candidate_id`, `phase`, `verdict`, `artifact_ref`; no holdout values fed back into search |
| `champion_promoted_paper` | `claim_ref`, `lineage_generation` after the paper update |
| `risk_guard_tripped` | `gate_id`, `tier`, `reason_code` |
| `artifact_written` | `artifact_ref`, `kind`, `revision` |
| `approval_required` | `approval_id`, `action`, `from_stage`, `to_stage`, `claim_ref`, `evidence_ref`, `expires_at` |

For live promotion, pause and accept a typed operator-authenticated `{ approval_id, decision: approve | deny, reason }` through `session.step`. Bind the challenge to session, profile, policy revision, exact evidence, and requested transition; make it single-use. Recheck current policy, evidence, approval and state immediately before advancing. Denial, expiry, replay, or stale evidence cannot advance; cancellation invalidates pending approval. Risk-cap changes and clearing risk latches remain separate privileged operations under #499's checkpoint rules; no hill-climb tool gains that authority.

## 6. Verification

Use integration and E2E fixtures rather than new per-helper unit suites. Reference the [parity corpus](../parity-corpus/README.md) (#498) by stable scenario and capability IDs:

| Scenario / capability | Oracle |
| --- | --- |
| `promotion-screen` / `research-search-promotion` | TS loop and compiled Bend screen vectors, including exact floor and non-finite scores; guard failure cannot replace a promotable incumbent. Keep explicit boundary fixtures for the intentional legacy/profile threshold differences. |
| `chronological-holdout` / `out-of-sample-validation` | Independent timestamp splits; change test data and assert unchanged in-fold selection; reject empty/insufficient data and test consumed holdout across resume. |
| `grid-frozen-trades` / `deterministic-replay` | Frozen TS CSV and Rust parity example, ordered normalized trades and no fills on empty input. |
| `ladder-seed-and-exit` / `grid-ladder` | Bend ladder fixtures and Rust parity example for seed, boundary stop/pause and no new rung on drawdown. |
| `ladder-split-run` / `restart-and-resume` | Same normalized events and ending equity as uninterrupted run; no duplicate fill when refeeding the boundary bar. |
| `mode-separation` / `paper-demo-live-modes` | Stub venue endpoints: no paper routing to private endpoints and no live submit with stale, missing or denied approval/evidence. Never place real orders in verification. |

Run equivalent fixtures through CLI JSON, MCP stdio, and the ACP event stream and compare canonical typed results and error envelopes. Run `blood test --fuzz` on bound/lattice and off-lattice seed rules, tier boundaries and cap dominance, composite sums/rounding, and non-finite scores or missing evidence. With `irfndi/tla-blood`, model no live promotion without G1–G4, live readiness and matching approval; at-most-once holdout consumption across restarts; local cap dominance; and chronological non-leakage (selection invariant under held-out bar changes). Add modeled guard-safe selection and clamping laws to `LAWS.bend` / `PROOF.bend`; run `bend PROOF.bend`. In Lean, prove the fixed-width micro-USDT/bp arithmetic, allocation conservation, guard-safe selection and clamping implications, including overflow boundaries. Check these claims against Blood boundary fixtures rather than treating TS/Bend floating-point behavior as exact fixed-point arithmetic.

## 7. Rollout

1. **After migration PRs 1–3:** land the pure `nt_hill_climb_core` decisions on the pinned Blood money/risk foundation. Add shared parity/fuzz oracles and TLA+/Bend/Lean obligations; keep the executable evaluator behind the Blood strategy ports.
2. **After the strategy/paper engine slices (PRs 4–8):** land `nt_hill_climb_runner` and `nt_config_io` integration. Prove deterministic replay, resumable budgets and staged paper/testnet evidence before changing any deployed profile behavior.
3. **With the interface workstream and migration PR 9:** wire CLI/MCP/ACP to the shared Blood operations. Enable research/paper first; live promotion remains disabled until the readiness, approval, parity and safety checks pass and the migration owner coordinates any CLI or adapter change.
