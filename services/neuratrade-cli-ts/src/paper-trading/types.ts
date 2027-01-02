import { Decimal, money } from "../utils/money.js";
import type { Money } from "../utils/money.js";

/**
 * Exchange contract size constraints used to make paper/live order sizes
 * orderable (for example Bitget minTradeNum/quantityPrecision or Bybit
 * minOrderQty/qtyStep). Populated by the CLI from the selected venue on the
 * live path; tests provide them directly. Absent => legacy sizing (no step
 * rounding, flat 5 USDT floor).
 */
export interface ContractSizeSpec {
  /** Minimum order quantity in base/contract units. */
  readonly minQty: number;
  /** Quantity step (0 = no step rounding). */
  readonly qtyStep: number;
  /** Minimum notional in quote units. */
  readonly minTradeUSDT: number;
}

/**
 * Round a raw order qty to an exchange-orderable size.
 *
 * Venues reject sizes that are not a multiple of the contract's quantity step
 * or below the minimum quantity. The qty is rounded UP to the step (a raw qty
 * below one step, e.g. 0.000077 BTC, is unorderable as-is), then raised to
 * minQty. If the up-rounded size would breach the notional `cap` but a
 * down-rounded step multiple >= minQty fits, that is used instead — equally
 * orderable and keeps the allocation budget (rounding 0.000386 BTC up to
 * 0.0004 would push a $25 allocation to $25.92; 0.0003 stays in budget).
 */
export function orderableQty(
  rawQty: Decimal,
  spec: ContractSizeSpec,
  entryPrice: Decimal,
  cap: Decimal,
): Decimal {
  if (rawQty.lessThanOrEqualTo(0)) return rawQty;
  let qty = rawQty;
  if (spec.qtyStep > 0) {
    const step = money(spec.qtyStep);
    const up = qty.div(step).ceil().times(step);
    qty = up.times(entryPrice).lessThanOrEqualTo(cap)
      ? up
      : qty.div(step).floor().times(step);
  }
  if (qty.lessThan(money(spec.minQty))) qty = money(spec.minQty);
  return qty;
}

export type PaperPositionSide = "long" | "short";

export interface PaperPosition {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: PaperPositionSide;
  readonly entryPrice: Money;
  readonly size: Money;
  readonly stopLoss: Money;
  readonly takeProfit: Money;
  readonly openedAt: Date;
  readonly signalId: string;
  readonly capitalAtEntry?: Money;
  /** Leverage the position was actually opened at (futures engines; sizing
   *  may lift leverage above the config value). Persisted so reduce-only
   *  closes send the open leverage, not the config value. */
  readonly leverage?: number;
  readonly scaledOut: boolean;
  readonly scaleOutPrice: Money;
}

export interface PaperTrade {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: PaperPositionSide;
  readonly entryPrice: Money;
  readonly exitPrice: Money;
  readonly size: Money;
  readonly pnl: Money;
  readonly pnlPct: Money;
  readonly exitReason: "signal" | "stop_loss" | "take_profit" | "scale_out";
  readonly openedAt: Date;
  readonly closedAt: Date;
}

export interface PaperPortfolio {
  readonly capital: Money;
  readonly peakCapital: Money;
  readonly position: PaperPosition | null;
}

export type GridPaperPositionSide = "long" | "short";

export interface GridPaperState {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  /**
   * Config-level starting capital the state was seeded under (options.initialCapital).
   * Optional for legacy states persisted before this field existed — those match
   * on the remaining config only. New states always set it, so two soaks with
   * different capital (btc-candidate 50 vs challenge-10 10) never share a row.
   */
  readonly initialCapital?: number;
  readonly capital: Money;
  readonly peakCapital: Money;
  readonly paused: number;
  readonly side: GridPaperPositionSide | null;
  readonly entryPrice: Money;
  readonly entryOrderId?: string;
  readonly entryClientOid?: string;
  readonly entryFilledQty?: Money;
  readonly entryFee?: Money;
  readonly entryFillSource?: "simulated" | "live" | "adopted";
  readonly strategyConfigFingerprint?: string;
  readonly cohortId?: string;
  readonly candidateLockAt?: Date;
  readonly datasetCutoffAt?: Date;
  readonly entryOpenedAt?: Date;
  readonly executionEnvironment?:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly feePct: number;
  readonly slippageBps: number;
  readonly trendFilterPeriod: number;
  readonly maxPositionPct: number;
  readonly maxDrawdownPct: number;
  readonly maxDailyLossPct?: number;
  readonly leverage: number;
  readonly killed: boolean;
  /** Timestamp of the last processed candle; used in replay mode to avoid reprocessing bars. */
  readonly lastTimestamp: Date | null;
  readonly updatedAt: Date;
}

export interface GridPaperTrade {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: GridPaperPositionSide;
  readonly entryPrice: Money;
  readonly exitPrice: Money;
  readonly capitalBefore: Money;
  readonly capitalAfter: Money;
  readonly pnlPct: Money;
  readonly exitReason: "target" | "stop" | "liquidation";
  readonly openedAt: Date;
  readonly closedAt: Date;
  /** Wall-clock booking/risk instant, separate from the deterministic fill
   *  timestamp `closedAt`. Replay closes book "now" while their fill timestamp
   *  is historical, so day-scoped risk reads key on this when present. */
  readonly bookedAt?: Date;
  readonly fillSource?: "simulated" | "live";
  readonly entryOrderId?: string;
  readonly entryClientOid?: string;
  readonly exitOrderId?: string;
  readonly exitClientOid?: string;
  readonly entryFilledQty?: Money;
  readonly exitFilledQty?: Money;
  readonly entryFee?: Money;
  readonly exitFee?: Money;
  readonly realizedPnlPct?: Money;
  readonly strategyConfigFingerprint?: string;
  readonly cohortId?: string;
  readonly candidateLockAt?: Date;
  readonly datasetCutoffAt?: Date;
  readonly entryOpenedAt?: Date;
  readonly executionEnvironment?:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
}

/**
 * Durable close record for the incremental ladder paper engine. Ladder state
 * is intentionally compact, but its history must remain queryable so paper
 * readiness uses trade-level expectancy and exit-reason evidence rather than
 * only the current capital balance.
 */
export interface LadderPaperTrade {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: "long" | "short";
  readonly rungIndex: number;
  readonly entryPrice: Money;
  readonly exitPrice: Money;
  readonly capitalBefore: Money;
  readonly capitalAfter: Money;
  readonly pnl: Money;
  readonly pnlPct: Money;
  readonly exitReason: "target" | "stop" | "liquidation" | "max_hold";
  readonly openedAt: Date;
  readonly closedAt: Date;
  /**
   * Whether this close may START/restart the post-loss pause (review
   * 6315959838 #5): boundary/liquidation/position stops stamped by
   * `applyLadderRiskExit` carry `true`; an account-drawdown exit (same
   * `"stop"` reason, `pauseAfterLoss: false` in the model) carries
   * `false`. Persisted in the recovery payload so replay restores a
   * loss pause only for eligible closes — inferring from the reason
   * alone restarted the pause for drawdown exits. Absent on legacy
   * rows/payloads (replay falls back to the reason+loss rule).
   */
  readonly pauseEligible?: boolean;
  /**
   * Exchange fill evidence for a LIVE rung (mirrors GridPaperTrade). Undefined
   * for simulated paper fills — those have no venue order behind them.
   */
  readonly fillSource?: "simulated" | "live";
  readonly entryOrderId?: string;
  readonly exitOrderId?: string;
  readonly entryFilledQty?: Money;
  readonly exitFilledQty?: Money;
  readonly entryFee?: Money;
  readonly exitFee?: Money;
  /** Readiness provenance (mirrors GridPaperTrade); undefined on legacy rows. */
  readonly strategyConfigFingerprint?: string;
  readonly cohortId?: string;
  readonly candidateLockAt?: Date;
  readonly datasetCutoffAt?: Date;
  readonly entryOpenedAt?: Date;
  readonly executionEnvironment?:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
}

/**
 * One symbol's cash partition inside a multi-symbol ladder paper portfolio.
 * Each partition is bounded by its allocated capital, so a watchlist cannot
 * accidentally multiply a $50 account into N independent $50 accounts.
 */
export interface LadderPaperPortfolioMember {
  readonly portfolioId: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly allocatedCapital: Money;
  readonly capital: Money;
  readonly equity: Money;
  readonly unrealizedPnl: Money;
  readonly active: boolean;
  readonly updatedAt: Date;
}

/** Aggregated realized and mark-to-market state for a ladder portfolio. */
export interface LadderPaperPortfolioSummary {
  readonly portfolioId: string;
  readonly exchange: string;
  readonly timeframe: string;
  readonly initialCapital: Money;
  readonly capital: Money;
  readonly equity: Money;
  readonly peakEquity: Money;
  readonly unrealizedPnl: Money;
  readonly activeSymbols: number;
  readonly updatedAt: Date;
}

/** One rung of the multi-level ladder grid paper engine. */
export interface LadderPaperRungState {
  readonly rungIndex: number;
  readonly side: "long" | "short";
  /** Entry level (pre-slippage), in price units. */
  readonly level: number;
  /** Grid step in price units for this rung's ladder. */
  readonly step: number;
  readonly filled: boolean;
  readonly entryPrice: number;
  /** Window-relative bar index of the fill (backtest bookkeeping). */
  readonly entryBar: number;
  /** Absolute fill time in ms epoch — the live max-hold clock. */
  readonly entryTimestamp: number;
  /**
   * Exchange-confirmed (or simulated) filled quantity in base units.
   * Persisted at entry so the close sends the ENTRY size, not a size
   * re-derived from capital that rebalancing/compounding has since moved
   * (over/under-closing corrupts the position and the ledger).
   */
  readonly filledQty?: number;
  /**
   * Exact confirmed quantity as Decimal text (review 6316236166): the
   * numeric `filledQty` above is rounded to 8dp for display/legacy
   * paths, so a confirmed `0.250000004` would reload as `0.25` and a
   * rounded close request would book the rung closed with dust held.
   * Persisted verbatim (never through a number) so a checkpoint reload
   * sizes the close request and the full-fill comparison from the
   * exact held quantity.
   */
  readonly filledQtyExact?: string;
  /**
   * Venue quantity STILL HELD after confirmed partial exit(s), exact
   * Decimal text (review 6317119584 #1). Separate from the original
   * held `filledQtyExact` above: a partial close fill (0.25 of
   * 0.250000004 held) is retained durably with the remainder
   * (`0.000000004`) here, the next close request and its full-fill
   * comparison size against this remainder, and the rung closes only
   * when it reaches zero. Absent = nothing partially exited yet, so
   * the full held quantity is still open.
   */
  readonly remainingQtyExact?: string;
  /**
   * Cumulative venue-confirmed partial-exit quantity already taken
   * from this rung (review 6317119584 #1), exact Decimal text. The
   * completing close books ONE cumulative trade: entry/exit filled
   * quantities include this quantity, not just the final fill.
   */
  readonly partialExitQtyExact?: string;
  /**
   * Cumulative confirmed PnL component of the partial exits already
   * taken (review 6317119584 #1): Σ(priceDelta × filledQty − exitFee)
   * over every partial fill, EXCLUDING the entry fee (charged once,
   * in the completing trade). Exact Decimal text, may be negative.
   */
  readonly partialExitComponentExact?: string;
  /**
   * Cumulative exit fees charged by the partial fills already taken
   * (review 6317119584 #1), exact Decimal text, so the completing
   * trade's exit fee is cumulative too.
   */
  readonly partialExitFeeExact?: string;
  /**
   * Outstanding venue close order that produced the latest partial
   * exit (review 6319523445 #2), exact Decimal text for its cumulative
   * snapshot. Bybit limit closes are GTC: the original order can fill
   * its remainder after the partial checkpoint, so the next attempt
   * must fetch/reconcile THIS order's final cumulative fill (and
   * cancel it while resting) before submitting a replacement close
   * for the remainder. Absent = no close order is outstanding.
   */
  readonly partialCloseOrderId?: string;
  /** Cumulative filled quantity of `partialCloseOrderId` at snapshot. */
  readonly partialCloseOrderQtyExact?: string;
  /** Cumulative notional (`avgPrice * cumQty`) of that order at snapshot. */
  readonly partialCloseOrderNotionalExact?: string;
  /** Cumulative fee of that order at snapshot. */
  readonly partialCloseOrderFeeExact?: string;
  /**
   * Timestamp (ms epoch) of the candle that triggered the partial
   * close order above (review 6319523445 #2). Persisted with the
   * other partial-order fields so standalone reconciliation can
   * stamp its synthetic close with THIS order's own trigger candle
   * instead of the oldest pending exit-only marker, which may
   * belong to an unrelated earlier close (wrong `closedAt`, wrong
   * UTC day for daily-loss accounting). Absent on pre-#2
   * checkpoints (legacy rows keep the marker fallback).
   */
  readonly partialCloseTriggerTimestamp?: number;
  /**
   * Original exit reason of `partialCloseOrderId` (review 6322651496
   * #2): persisted with the outstanding order so a later completion
   * books the reason that actually triggered the order — a losing
   * `max_hold` completion must not be restated as a `stop`. Absent on
   * pre-fix checkpoints (legacy rows keep the stop fallback).
   */
  readonly partialCloseReason?: "target" | "stop" | "liquidation" | "max_hold";
  /**
   * Whether the original exit was eligible to start the post-loss
   * pause (review 6322651496 #2): the stamped risk-exit closes only.
   * Persisted with the outstanding order so completion/recovery can
   * tell a pausing boundary stop from a non-pausing account-drawdown
   * stop or max-hold exit. Absent on pre-fix checkpoints.
   */
  readonly partialClosePauseEligible?: boolean;
  /**
   * Venue evidence for a LIVE fill: `entryPrice`/`filledQty` above carry the
   * CONFIRMED values from this order, and the absolute quote-currency fee it
   * charged. Absent for simulated fills (no venue order exists).
   */
  readonly entryFillSource?: "live";
  readonly entryOrderId?: string;
  readonly entryFee?: Money;
  /**
   * Venue bracket (TP/SL via setTradingStop) not yet confirmed for this
   * retained fill (review 6311103299): set when the confirmed entry is
   * persisted BEFORE bracket attachment, cleared only after the venue
   * accepts setTradingStop. A restart retries attachment for the
   * still-held rung instead of skipping it as already-filled.
   */
  readonly bracketPending?: boolean;
  /**
   * Exact TP/SL prices first submitted with the venue bracket
   * (review 6311517190 #2). Persisted with the entry checkpoint at the
   * first attempt so a retry resends the same prices instead of
   * recomputing them from the confirmed fill price.
   */
  readonly bracketTakeProfit?: number;
  readonly bracketStopLoss?: number;
  /**
   * Position fraction (0..1 of capital for the whole ladder) in force when
   * this rung FILLED. Held-rung realized/unrealized PnL sizes from this
   * persisted value, never from the CURRENT maxPositionPct cap — a later
   * cap of 0 (stale rebalance plan) must not zero a held rung's PnL.
   * Absent on legacy rungs filled before this field existed (callers fall
   * back to the current options fraction).
   */
  readonly positionFraction?: number;
}

/**
 * Persistent runtime state of the incremental ladder grid paper engine: the
 * open rung ladders per side, base anchors, and running capital. Advanced one
 * candle per iteration and persisted as JSON in `ladder_paper_state`.
 */
export interface LadderPaperState {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  /** Config-level starting capital the state was seeded under. */
  readonly initialCapital: number;
  readonly capital: Money;
  readonly peakCapital: Money;
  readonly totalWins: number;
  readonly totalLosses: number;
  readonly longRungs: readonly LadderPaperRungState[];
  readonly shortRungs: readonly LadderPaperRungState[];
  readonly longBase: number;
  readonly shortBase: number;
  readonly paused: number;
  /** Ladder config fingerprint for provenance mismatch detection. */
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly rungs: number;
  readonly targetRatio: number;
  readonly onlyWithTrend: boolean;
  readonly chopGateAdxThreshold: number;
  /** Max hold bars when the time-based exit is enabled (0 = disabled). */
  readonly maxHoldBars: number;
  /** Stop distance as a multiple of the grid step (0 = legacy ladder boundary). */
  readonly stopRatio?: number;
  /** True when same-candle entry/target ambiguity is resolved conservatively. */
  readonly conservativeIntrabar: boolean;
  /** Timestamp of the last processed candle (replay bookkeeping). */
  readonly lastTimestamp: Date | null;
  readonly updatedAt: Date;
  /**
   * Reseed generation (0 = original seeding). Incremented when a flat
   * config-mismatch reseed replaces this state with fresh capital while
   * historical trades are retained: pool-snapshot derivation must only
   * count PnL booked under the CURRENT generation, or pre-reseed gains
   * would be added to the reset balance. Absent on legacy rows (= 0).
   */
  readonly stateGeneration?: number;
  /** ISO timestamp when the current generation was seeded. */
  readonly generationStartedAt?: string;
  /**
   * Monotonic checkpoint revision (review 6314892115 #5/#6): assigned by
   * the repository on every upsert (stored revision + 1), never from the
   * wall clock. Recovery merges compare revisions — not `updatedAt` — so
   * same-millisecond writes cannot drop a later confirmed entry, and a
   * replay write preserves the checkpoint revision it merged onto.
   * Absent on legacy rows (= 0).
   */
  readonly checkpointRevision?: number;
  /** Exit-only restrictions for recovered candles (reviews 6312368739
   *  #7, 6312860851 #6): epoch-ms timestamps of EVERY candle partially
   *  consumed by a confirmed-close replay whose cursor stayed
   *  pre-candle. A catch-up iteration can confirm closes on several
   *  candles before stopping, so a single last-write-wins marker would
   *  lose all but the last restriction. Persisted with the replayed
   *  state so the restrictions survive failures between replay and each
   *  candle's commit; each timestamp is removed only when a commit
   *  actually processes that candle. */
  readonly exitOnlyCandles?: readonly number[];
  /**
   * Candle timestamps whose carried pause bar was already consumed by a
   * recovery replay booking (review 6315242773 #3): two recovery rows
   * for the same candle must consume ONE bar between them (a normal
   * commit decrements once per processed paused bar), so replay checks
   * this set before decrementing again. Written in the same booking
   * transaction as the replayed state; pruned once the cursor passes
   * the candle.
   */
  readonly pauseConsumedCandles?: readonly number[];
}

/**
 * Durable close record for the Flow Ignition engine.
 *
 * The flow engine used to keep no trade history at all: `flow_trade_state`
 * held the open position and its `capital` was never updated, so every risk
 * check evaluated the untouched opening configuration and the daily-loss
 * limit could not see flow PnL (state-machines.md RISK-03). One row per
 * closed flow trade makes realized PnL and the trade count observable.
 */
export interface FlowTradeRecord {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: "LONG" | "SHORT";
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly qty: number;
  readonly capitalBefore: number;
  readonly capitalAfter: number;
  readonly pnl: number;
  readonly pnlPct: number;
  readonly exitReason: "stop" | "emergency" | "time";
  readonly openedAt: Date;
  readonly closedAt: Date;
  /**
   * Exact Decimal strings for the monetary fields (PR #490 re-review
   * finding 14): the REAL columns above are display/compat mirrors; every
   * risk read prefers these TEXT columns so sub-cent PnL (e.g. -0.000000004)
   * is not rounded to zero before the ledger sees it. Absent on legacy
   * records — the repository falls back to the number's string form.
   */
  readonly entryPriceDecimal?: string;
  readonly exitPriceDecimal?: string;
  readonly qtyDecimal?: string;
  readonly capitalBeforeDecimal?: string;
  readonly capitalAfterDecimal?: string;
  readonly pnlDecimal?: string;
  readonly pnlPctDecimal?: string;
  /** Confirmed venue close order identity (recovery/reconciliation). */
  readonly exitOrderId?: string;
}
