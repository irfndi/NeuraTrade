/**
 * Incremental (live-stepping) Ladder Grid paper-trading engine.
 *
 * The ladder backtest (`src/scalping/ladder-grid.ts`) replays a full candle
 * array from scratch. This engine persists the ladder's runtime state
 * (open rungs, base anchors, capital) and advances it ONE candle at a time,
 * per iteration — so the demo soak can trade a ladder config forward over
 * live candles without reprocessing history. It mirrors the backtest's
 * per-bar state machine (progressive rung arming, touch = fill, per-rung TP,
 * ladder stop boundary, pause-after-loss) so forward returns reproduce the
 * validated sweep.
 *
 * Paper fills are simulated (touch = fill, same fill model as the backtest).
 * When `isLive` is set, each bar's fill/close events are ALSO executed on the
 * exchange through FuturesExchangeAdapter (limit entry per rung, market close
 * per exit), gated by RiskGuard; the paper capital ledger stays the PnL
 * source of truth and the bar is rolled back if any live order fails.
 */

import { Effect, Option, Result } from "effect";
import * as S from "effect/Schema";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
  type FuturesProductType,
  type FuturesMarginMode,
  type FuturesOrderFill,
  type FuturesOrderSide,
  type FuturesOrderStatus,
} from "../exchange/futures-adapter.js";
import { ExchangeError } from "../exchange/adapter.js";
import {
  MarketDataError,
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../market-data/gateway.js";
import {
  RiskError,
  RiskGuard,
  type RiskGuardFailure,
  type RiskGuardService,
} from "../risk/guards.js";
import {
  CircuitBreaker,
  CircuitBreakerError,
  type CircuitBreakerService,
} from "../risk/circuit-breaker.js";
import {
  KillSwitch,
  KillSwitchError,
  type KillSwitchService,
} from "../risk/kill-switch.js";
import type { CandleLike } from "../scalping/types.js";
import { calculateSMA } from "../scalping/indicators.js";
import { makeCausalSymbolStats } from "../scalping/symbol-stats.js";
import { Decimal, money, toNumber, type Money } from "../utils/money.js";
import {
  PaperTradingRepository,
  PaperTradingRepositoryError,
  type BreakerNotificationPending,
  type PaperTradingRepositoryService,
} from "./repository.js";
import {
  type ContractSizeSpec,
  orderableQty,
  type LadderPaperRungState,
  type LadderPaperTrade,
  type LadderPaperState,
} from "./types.js";

export interface LadderPaperTradingOptions {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  /** Simultaneous rungs per side (>= 1). */
  readonly rungs: number;
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly feePct: number;
  readonly slippageBps: number;
  /**
   * Live-entry limit cross in bps (default 0 = opt-in; soak config sets 5
   * explicitly). Venue order crosses the rung touch (long bids above,
   * short asks below) so thin testnet books actually fill. Paper fee line
   * carries the same cross cost, so paper-vs-demo has zero divergence.
   */
  readonly liveEntryCrossBps?: number;
  /**
   * Opt-in market-type demo entries (testnet-only, default false = limit).
   * Thin testnet books leave crossed limits unfilled and the bar rolls back
   * (clever-cabin-85m); market-type skips price (fill at venue) so
   * opened-count-demo can go >0. Paper ledger keeps the theoretical fillPrice
   * either way — venue-type divergence is execution-only, logged per fill.
   */
  readonly demoLiveMarketEntries?: boolean;
  readonly initialCapital: number;
  readonly trendFilterPeriod: number;
  readonly leverage: number;
  readonly onlyWithTrend?: boolean;
  readonly targetRatio?: number;
  readonly chopGateAdxThreshold?: number;
  /**
   * When > 0, a filled rung is force-closed at the current close if it stays
   * open for more than this many bars (market exit, taker fee). Default 0
   * disables the time-based exit, matching the validated backtest model.
   */
  readonly maxHoldBars?: number;
  /** When > 0, step through the last N stored candles one per iteration. */
  readonly replayBars?: number;
  /**
   * Use warm-up candles only for indicators and process the newest candle.
   * Shadow/live starts must be forward-only; historical stepping is opt-in via
   * replayBars or the deterministic test harness.
   */
  readonly forwardOnly?: boolean;
  /**
   * When true, bar fill/close events are also executed on the exchange
   * through FuturesExchangeAdapter (live orders); the paper ledger stays the
   * PnL source of truth. Default false = paper-only.
   */
  readonly isLive?: boolean;
  readonly productType?: FuturesProductType;
  readonly marginMode?: FuturesMarginMode;
  /** Position size fraction for live sizing (mirrors the grid cap). */
  readonly maxPositionPct?: number;
  /**
   * Block NEW entries (seeding + unfilled-rung fills) while held-rung
   * exits still evaluate (review 6312080197 #1): the stale-rebalance-plan
   * signal, kept SEPARATE from maxPositionPct so a stale plan never
   * zeroes held-position sizing. ORed into the bar machine's
   * entriesBlocked alongside the breaker/drain guards.
   */
  readonly entriesBlocked?: boolean;
  /** Risk limit cap on dynamic leverage (default 10x). */
  readonly maxLeverage?: number;
  /**
   * When true, leverage is fully DYNAMIC: it is computed from the account
   * size + per-position budget (the accountScaledLeverageCap), ignoring any
   * static --leverage. When false/omitted, leverage is the minimum of the
   * static --leverage and the account-scaled cap.
   */
  readonly fullyDynamicLeverage?: boolean;
  /**
   * How to resolve a persisted state whose config no longer matches the
   * current options while rungs are open. Default "hold" refuses to trade
   * stale geometry (the ladder freezes until manually reset). "force-reseed"
   * closes open rungs at the current close and re-seeds fresh — used by the
   * ladder soak so a whitelist edit (e.g. a gridMaxGrids change) self-heals
   * instead of deadlocking a symbol with an unmanaged position.
   */
  readonly configMismatchAction?: "hold" | "force-reseed";
  /**
   * When > 0, an open rung whose UNREALIZED loss exceeds this percent of its
   * entry (a single leveraged position bleeding too much) is force-closed at
   * the current close before the ladder-stop boundary can take it out deeper.
   * 0 disables the per-position guard (default). Mirrors the account-level
   * maxDrawdownPct but scoped to one position.
   */
  readonly maxPositionDrawdownPct?: number;
  /**
   * Stop distance as a multiple of the grid step. When > 0, losses run
   * looser than wins, and a 2:1 skew is typical — e.g. stopRatio 2 with
   * targetRatio 4 (SL 2 steps, TP 4 steps) gives a 2R win / 1R loss trade.
   * When 0 (default), the legacy ladder boundary
   * `base ± step*(N+gridMaxGrids)` applies unchanged (backtest parity).
   */
  readonly stopRatio?: number;
  /** Avoid assuming that an OHLC candle hits a newly entered rung's target. */
  readonly conservativeIntrabar?: boolean;
  /** Maximum total position notional as a percentage of capital. */
  readonly maxNotionalPct?: number;
  /** Per-side taker fee for non-target exits; defaults to feePct. */
  readonly takerExitFeePct?: number;
  /**
   * Account-level realized drawdown kill: when the ledger's capital falls
   * this percent below its peak, new seeds are blocked and open rungs are
   * force-closed at the current close (0/undefined = disabled). Mirrors the
   * grid engine's realized-DD kill; --max-drawdown-pct feeds it.
   */
  readonly maxDrawdownPct?: number;
  /**
   * Funding cost accrued on open rung notional every 8h held, in percent of
   * notional per interval (signed: positive = longs pay). Default 0 = off.
   */
  readonly fundingRatePct8h?: number;
  /**
   * Maintenance-margin rate used by the liquidation price model (fraction of
   * notional, e.g. 0.005 = 0.5%). Default 0 keeps the legacy 1/L model.
   */
  readonly maintenanceMarginRate?: number;
  /** Exchange contract constraints for orderable live sizing. */
  readonly contractSpecs?: ContractSizeSpec;
  /**
   * Combined watchlist account capital (sum of the per-symbol cash
   * partitions, review 6309269704 #5). The scoped ladder PnL reads sum
   * EVERY partition's trades, so the daily-loss denominator and the
   * day anchor must be this combined capital — not one partition's
   * capitalBefore, which would double-count the loss percent. Unset
   * (single-symbol runs) = the partition IS the account.
   */
  readonly combinedDailyBaselineCapital?: Decimal | string | number;
  /**
   * Per-UTC-day combined opening cash, keyed by YYYY-MM-DD (review
   * 6310298142 #6): a catch-up batch spanning midnight must anchor each
   * day with ITS opening balance, not one scalar for every day. Days
   * absent here fall back to the scalar (first day) or a
   * repository-derived opening (previous anchor + booked PnL).
   * Decimal/string values stay exact — never round-tripped via Number.
   */
  readonly combinedDailyBaselineByDate?: ReadonlyMap<
    string,
    Decimal | string | number
  >;
  /**
   * Live combined-baseline resolver (review 6310696230): invoked at
   * close-commit time so the anchor reflects pool state AFTER any
   * sibling recovery replayed during this iteration — a value captured
   * when the options were built goes stale while members run
   * concurrently. Returns undefined when any member balance cannot be
   * verified (fail closed: no substituted allocation). Takes
   * precedence over the static fields above when set.
   */
  readonly combinedDailyBaselineProvider?: () => Effect.Effect<
    LadderCombinedBaseline | undefined,
    never,
    never
  >;
  /**
   * Daily-loss pool identity (review 6309770193 #1): the baseline anchor,
   * daily PnL and trade count are scoped HERE, not the shared "ladder"
   * pool, so two watchlists in one DB on the same UTC day never share an
   * anchor or PnL total. The CLI passes "ladder-wl:<portfolioId>" for
   * watchlists (member set encoded in the id — see repository
   * ladderPoolMembers). Unset (single-symbol runs) derives the
   * per-partition pool "ladder:<exchange>:<symbol>:<timeframe>".
   */
  readonly dailyLossPool?: string;
}

/** Milliseconds per candle for the given timeframe (default 15m). */
function timeframeMs(timeframe: string): number {
  const m = /^(\d+)([mhd])$/.exec(timeframe);
  if (!m) return 15 * 60 * 1000;
  const n = Number(m[1]);
  return m[2] === "h" ? n * 3600000 : m[2] === "d" ? n * 86400000 : n * 60000;
}

/** How long a symbol stays blocked after a "must agree to the Trading Terms"
 *  (110123/110125/110126) fill failure. The agreement is an exchange-UI action
 *  with no API, so the engine stops retrying for the cooldown. */
const AGREEMENT_BLOCK_MS = 6 * 60 * 60 * 1000;
const agreementBlockedUntil = new Map<string, number>();

/** A rung fill detected on one bar (level touched, entry at the level). */
export interface LadderFillEvent {
  readonly rungIndex: number;
  readonly side: "long" | "short";
  /** Post-slippage entry price used by the paper ledger. */
  readonly fillPrice: number;
  /** Raw grid level (pre-slippage). */
  readonly level: number;
  /** Grid step of the rung at fill time (review 6312080197 #5):
   *  unsent-fill restoration geometry when neither snapshot nor
   *  post-bar state still holds the rung. */
  readonly step?: number;
  /**
   * Orderable quantity in base units resolved at fill time (contract-step
   * rounded when specs are available). The live executor places THIS size
   * and the rung persists it so the close sends the entry size.
   */
  readonly qty: number;
  /** Bar timestamp at which this fill occurred (review 6312368739 #2):
   *  rung-lifetime identity — a close belongs to THIS fill lifetime iff
   *  its entryTimestamp equals this value, so an old rung and a newly
   *  seeded rung sharing side+index never collide in one catch-up batch. */
  readonly entryTimestamp?: number;
  /** Entry-time position fraction (review 6312368739 #4): persisted in
   *  the confirmed-entry checkpoint even when the model already closed
   *  the rung on the same candle. */
  readonly positionFraction?: number;
  /**
   * Paused-bar candidate fill (review 6314892115 #1/#2): in live mode a
   * bar inside a modeled loss pause emits the fill it WOULD have taken
   * without marking the rung filled or letting it move a held rung's
   * stop. `"provisional"` = the pause came from a modeled loss earlier
   * in this batch whose booked result is not known yet — dispatch
   * submits the candidate only when that loss settles as a
   * profit/exclusion. `"carried"` = the pause was already settled
   * (persisted counter / drawdown) — dispatch never submits it.
   */
  readonly candidateOrigin?: "provisional" | "carried";
  /**
   * The candidate ALSO marked its rung filled in the modeled state
   * (review 6315242773 #2): only when the side held no filled rung at
   * capture, so marking cannot move a held rung's stop/liquidation.
   * Later bars then evaluate this rung's exits in-model; a blocked
   * candidate's modeled closes are excluded at dispatch like any
   * unsent fill's, and the rung is restored armed. Absent/false =
   * capture-only (side had held rungs): its exits are unevaluated in
   * this batch, so the cursor must not advance past them (the caller
   * rolls back to this fill's bar with exit-only markers).
   */
  readonly candidateModeledFilled?: boolean;
}

/** A rung close detected on one bar (target / stop / liquidation / max-hold). */
export interface LadderCloseEvent {
  readonly rungIndex: number;
  readonly side: "long" | "short";
  readonly entryPrice: number;
  readonly exitPrice: number;
  // Mutable (like closedTimestamp below): the live executor
  // restamps a no-replacement completion to the ORIGINAL order's
  // reason before booking (review 6322993542 #3).
  reason: "target" | "stop" | "liquidation" | "max_hold";
  readonly capitalBefore: string;
  readonly capitalAfter: string;
  readonly pnl: string;
  readonly pnlPct: string;
  readonly entryTimestamp: number;
  closedTimestamp: number;
  /** The rung's persisted filledQty — the exact size the close must send. */
  readonly qty?: number;
  /** Exact Decimal text of the held quantity (review 6316236166):
   *  carried from the rung's `filledQtyExact` so a close modeled
   *  after a checkpoint reload sizes its venue request (and the
   *  full-fill comparison) from the exact held quantity, never the
   *  8dp-rounded `qty` number above. */
  readonly qtyExact?: string;
  /**
   * Cumulative partial-exit evidence carried from the rung (review
   * 6317119584 #1): when an earlier close attempt partially filled,
   * `qtyExact` above is the REMAINING quantity still held, and these
   * fields carry what already exited so the completing close books
   * cumulatively (quantities, PnL component, exit fees) instead of
   * only the final fill. Absent on a rung never partially exited.
   */
  readonly partialExitQtyExact?: string;
  readonly partialExitComponentExact?: string;
  readonly partialExitFeeExact?: string;
  /** Outstanding close order from the rung's partial checkpoint
   *  (review 6319523445 #2): reconciled before any replacement close
   *  is submitted, never silently re-sent against. */
  readonly partialCloseOrderId?: string;
  readonly partialCloseOrderQtyExact?: string;
  readonly partialCloseOrderNotionalExact?: string;
  readonly partialCloseOrderFeeExact?: string;
  /** Triggering candle of `partialCloseOrderId`, carried from the
   *  rung (review 6319523445 #2) so a later partial fill recorded
   *  from this close stamps its own candle. */
  readonly partialCloseTriggerTimestamp?: number;
  /** Original exit reason + pause eligibility of
   *  `partialCloseOrderId`, carried from the rung (review 6322651496
   *  #2) so a later partial fill recorded from this close re-persists
   *  the reason that triggered the outstanding order. */
  readonly partialCloseReason?: "target" | "stop" | "liquidation" | "max_hold";
  readonly partialClosePauseEligible?: boolean;
  /** Verified original-order delta carried into dispatch (review
   *  6320924732 #2): standalone reconciliation (or the executor's
   *  pre-sort resolution) already proved this delta, so the close
   *  step must not look the same terminal order up again — a second
   *  lookup failure would otherwise abort later independent exits.
   *  `null` means resolved with no delta past the checkpoint. */
  carriedReconciledDelta?: LadderReconciledPartialDelta | null;
  /** Inconclusive original-order lookup carried into dispatch
   *  (review 6320924732 #3): the close step goes pending on this
   *  reason without a replacement order and without aborting the
   *  remaining independent exits. */
  carriedReconcileFailure?: string;
  /**
   * Confirmed venue evidence for a LIVE rung. `entryFee`/`entryOrderId` are
   * carried from the rung (set when its entry fill was confirmed) so the
   * reconciliation can charge the fee the exchange actually took; the exit
   * fields are filled in by the live executor after the close confirms.
   */
  readonly entryFee?: Money;
  readonly entryOrderId?: string;
  readonly exitOrderId?: string;
  readonly exitFee?: Money;
  readonly exitFilledQty?: number;
  /** Exact Decimal text of the confirmed exit fill (review
   *  6316820236 minor): the numeric `exitFilledQty` above is a rounded
   *  display mirror; the ledger's exact quantity column must carry
   *  this text so a 0.250000004 fill never persists as 0.25. */
  readonly exitFilledQtyExact?: string;
  readonly fillSource?: "live";
  /** Entry-time position fraction carried from the rung (review
   *  6312080197 #1): model-close reconciliation sizes from this, not
   *  from the current options cap. */
  readonly positionFraction?: number;
  /** This modeled close is one of the risk-exit closes that set the
   *  post-loss pause (review 6312860851 #1). Mutable: stamped by
   *  applyLadderRiskExit after the closes land. Live reconciliation
   *  applies the new pause only when a RETAINED close carries the
   *  stamp — a guard-denied/definitively-rejected entry's modeled stop
   *  must never persist a pause for a position that never opened. */
  pauseAfterLoss?: boolean;
}

export interface LadderBarEvents {
  readonly fills: readonly LadderFillEvent[];
  readonly closes: readonly LadderCloseEvent[];
}

/** Mutable accumulator used while advancing a bar. */
interface MutableBarEvents {
  fills: LadderFillEvent[];
  closes: LadderCloseEvent[];
}

export interface LadderPaperIterationResult {
  readonly action: "opened" | "closed" | "hold";
  readonly capital: number;
  readonly peakCapital: number;
  /** Number of rungs currently open (filled, not yet closed). */
  readonly openRungs: number;
  /** Trades closed this iteration. */
  readonly closedThisIteration: number;
  /** Mark-to-market account equity when a candle was processed. */
  readonly equity?: number;
  /** Estimated unrealized PnL at the processed candle close. */
  readonly unrealizedPnl?: number;
  /** Price used for the mark-to-market estimate. */
  readonly markPrice?: number;
  /**
   * Explicit booking discriminator (review 6309269704 #10): "unbooked"
   * on every hold whose confirmed close is retained only in a recovery
   * payload — the CLI must skip portfolio writes for these results
   * instead of string-matching the note.
   */
  readonly bookingStatus?: "booked" | "unbooked";
  readonly note: string;
}

/** Resolved combined watchlist opening cash: scalar for the first day
 *  of a batch plus optional per-UTC-day values (review 6310696230). */
export interface LadderCombinedBaseline {
  readonly capital?: Decimal | string | number;
  readonly byDate?: ReadonlyMap<string, Decimal | string | number>;
}

interface ResolvedLadderBaselines {
  readonly capital?: Decimal;
  readonly byDate?: ReadonlyMap<string, Decimal>;
}

/**
 * Resolve the combined baseline AT COMMIT TIME (review 6310696230): the
 * provider (when configured) re-reads live member state now — after any
 * sibling recovery replayed during this concurrent iteration — instead
 * of a snapshot captured when the options were built. A provider
 * failure resolves to "unverified" (both fields undefined), never a
 * substituted allocation.
 */
function resolveLadderBaselines(
  options: LadderPaperTradingOptions,
): Effect.Effect<ResolvedLadderBaselines, never, never> {
  return Effect.gen(function* () {
    if (options.combinedDailyBaselineProvider !== undefined) {
      const provided = yield* options
        .combinedDailyBaselineProvider()
        .pipe(Effect.result);
      if (provided._tag === "Failure" || provided.success === undefined) {
        return {};
      }
      return {
        capital:
          provided.success.capital === undefined
            ? undefined
            : money(provided.success.capital),
        byDate: decimalBaselineMap(provided.success.byDate),
      };
    }
    return {
      capital:
        options.combinedDailyBaselineCapital === undefined
          ? undefined
          : money(options.combinedDailyBaselineCapital),
      byDate: decimalBaselineMap(options.combinedDailyBaselineByDate),
    };
  });
}

function decimalBaselineMap(
  map: ReadonlyMap<string, Decimal | string | number> | undefined,
): ReadonlyMap<string, Decimal> | undefined {
  if (map === undefined) return undefined;
  const byDate = new Map<string, Decimal>();
  for (const [dateKey, value] of map) byDate.set(dateKey, money(value));
  return byDate.size > 0 ? byDate : undefined;
}

/** Daily-loss pool for this partition (review 6309770193 #1). */
function ladderDailyLossPool(options: LadderPaperTradingOptions): string {
  return (
    options.dailyLossPool ??
    `ladder:${options.exchange}:${options.symbol}:${options.timeframe}`
  );
}

/** Internal mutable working state mirroring the backtest's loop variables. */
interface WorkingState {
  capital: Decimal;
  peak: Decimal;
  totalWins: number;
  totalLosses: number;
  longRungs: LadderPaperRungState[];
  shortRungs: LadderPaperRungState[];
  longBase: number;
  shortBase: number;
  paused: number;
  /**
   * Elapsed progression of the pause (review 6314892115 #1/#8): the
   * pre-existing pause counter decremented once per processed paused
   * bar and NEVER reset by a provisional live-mode modeled loss.
   * Pause reconciliation settles from this counter when no retained
   * close booked a loss — a provisional reset that the venue later
   * books as profit must leave the elapsed bars consumed.
   */
  pauseElapsed?: number;
  /**
   * Remaining provisional pause bars set by live-mode modeled loss
   * stamps in this batch (reviews 6314892115 #1/#2). While > 0, paused
   * bars emit candidate fills of origin "provisional"; a persisted
   * (carried) pause has this at 0. Cleared when the batch settles.
   */
  provisionalPaused?: number;
}

export function freshWorkingState(initialCapital: number): WorkingState {
  const c = money(initialCapital);
  return {
    capital: c,
    peak: c,
    totalWins: 0,
    totalLosses: 0,
    longRungs: [],
    shortRungs: [],
    longBase: 0,
    shortBase: 0,
    paused: 0,
    pauseElapsed: 0,
    provisionalPaused: 0,
  };
}

/** Model fee rates (as fractions of notional) for one ladder round trip. */
interface LadderFeeRates {
  readonly makerFee: number;
  readonly takerFee: number;
  readonly crossFee: number;
}

function ladderFeeRates(opts: LadderPaperTradingOptions): LadderFeeRates {
  return {
    makerFee: (opts.feePct ?? 0) / 100,
    takerFee: (opts.takerExitFeePct ?? opts.feePct ?? 0) / 100,
    // Live-entry cross accounting: demo venue orders cross the touch by
    // liveEntryCrossBps, so the paper fee line carries the same cross cost —
    // but ONLY when explicitly set. Default undefined = 0 (no divergence from
    // the validated backtest; parity tests opt in per symbol).
    crossFee: Math.max(0, opts.liveEntryCrossBps ?? 0) / 10000,
  };
}

/** Position fraction for a HELD rung's accounting (review 6312080197
 *  #1): the fraction persisted at FILL time wins over the current
 *  options cap, so a later cap change (stale-plan 0, rebalance) can
 *  never re-size — or zero — PnL for a position already open. Legacy
 *  rungs without the persisted fraction fall back to the options cap. */
function rungPositionFraction(
  r: LadderPaperRungState,
  opts: LadderPaperTradingOptions,
): number {
  if (r.positionFraction !== undefined && Number.isFinite(r.positionFraction)) {
    return Math.max(0, Math.min(1, r.positionFraction));
  }
  return Math.max(0, Math.min(1, (opts.maxPositionPct ?? 100) / 100));
}

/** Exact held quantity from its persisted Decimal text (review
 *  6316236166): undefined when absent/invalid/non-positive, so callers
 *  fall back to the numeric quantity exactly as before. */
function ladderExactQtyDecimal(exact: string | undefined): Decimal | undefined {
  if (exact === undefined) return undefined;
  try {
    const parsed = money(exact);
    return parsed.isFinite() && parsed.greaterThan(0) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Held quantity for a modeled close (review 6316236166): the rung's
 *  exact Decimal text wins over the rounded numeric `qty`, so a
 *  checkpoint-reloaded `0.250000004` never rounds to `0.25` on the
 *  close request or the partial-vs-full comparison. */
function ladderCloseQtyDecimal(close: LadderCloseEvent): Decimal {
  return (
    ladderExactQtyDecimal(close.qtyExact) ??
    (close.qty !== undefined && close.qty > 0 ? money(close.qty) : money(0))
  );
}

/** Signed exact Decimal from persisted text (review 6317119584 #1):
 *  partial-exit components/fees may be negative/zero, so the
 *  positive-only held-quantity parser above does not fit them.
 *  Absent/invalid text reads as zero. */
function ladderSignedDecimalOrZero(text: string | undefined): Decimal {
  if (text === undefined) return money(0);
  try {
    const parsed = money(text);
    return parsed.isFinite() ? parsed : money(0);
  } catch {
    return money(0);
  }
}

/** Cumulative partial-exit evidence already taken from a rung (review
 *  6317119584 #1): confirmed quantity, PnL component excluding the
 *  entry fee (partial exit fees already deducted), and exit fees.
 *  All zero for a rung never partially exited. */
interface LadderPriorPartialEvidence {
  readonly qty: Decimal;
  readonly component: Decimal;
  readonly fee: Decimal;
}

function ladderPriorPartialEvidence(source: {
  readonly partialExitQtyExact?: string;
  readonly partialExitComponentExact?: string;
  readonly partialExitFeeExact?: string;
}): LadderPriorPartialEvidence {
  return {
    qty: ladderExactQtyDecimal(source.partialExitQtyExact) ?? money(0),
    component: ladderSignedDecimalOrZero(source.partialExitComponentExact),
    fee: ladderSignedDecimalOrZero(source.partialExitFeeExact),
  };
}

/** Representable epoch-ms timestamp (review 6320924732 #6): finite,
 *  positive, and an exact valid Date round-trip — `8640000000000001`
 *  is finite and positive but produces an Invalid Date whose
 *  `toISOString()` throws during recovery serialization. */
function isRepresentableEpochMs(ts: number | undefined): ts is number {
  return (
    ts !== undefined &&
    Number.isFinite(ts) &&
    ts > 0 &&
    ts <= 8640000000000000 &&
    new Date(ts).getTime() === ts
  );
}

/** True when a rung still carries an unresolved partial exit (review
 *  6320349617 #4): a confirmed partial fill whose cumulative close has
 *  not committed yet — it names the outstanding venue close order, or
 *  it tracks a positive remainder against already-exited quantity.
 *  Partial PnL is not in capital until the cumulative close books, so
 *  any hold restoring such a rung is unbooked regardless of which
 *  sweep persisted the partial. */
function rungHasUnresolvedPartialExit(rung: LadderPaperRungState): boolean {
  if (!rung.filled) return false;
  if (
    rung.partialCloseOrderId !== undefined &&
    rung.partialCloseOrderId !== ""
  ) {
    return true;
  }
  const remaining = ladderExactQtyDecimal(rung.remainingQtyExact);
  return (
    remaining !== undefined &&
    remaining.greaterThan(0) &&
    ladderPriorPartialEvidence(rung).qty.greaterThan(0)
  );
}

function ladderRungsHaveUnresolvedPartialExit(
  rungs: readonly LadderPaperRungState[],
): boolean {
  return rungs.some(rungHasUnresolvedPartialExit);
}

function workingHasUnresolvedPartialExit(w: WorkingState): boolean {
  return (
    ladderRungsHaveUnresolvedPartialExit(w.longRungs) ||
    ladderRungsHaveUnresolvedPartialExit(w.shortRungs)
  );
}

function stateHasUnresolvedPartialExit(state: LadderPaperState): boolean {
  return (
    ladderRungsHaveUnresolvedPartialExit(state.longRungs) ||
    ladderRungsHaveUnresolvedPartialExit(state.shortRungs)
  );
}

/** Booking status of a plain rollback onto `w` (review 6320349617 #4):
 *  booked only when the rollback persisted AND the restored snapshot
 *  carries no unresolved partial exit. */
function ladderRolledBackBookingStatus(
  w: WorkingState,
  saved: boolean,
): "booked" | "unbooked" {
  return saved && !workingHasUnresolvedPartialExit(w) ? "booked" : "unbooked";
}

/** Booking status of a retained-entry hold (review 6320349617 #4):
 *  retained entries book, unless the retained snapshot still carries
 *  an unresolved partial exit from an earlier sweep. */
function ladderRetainedEntryBookingStatus(
  entryW: WorkingState,
): "booked" | "unbooked" {
  return workingHasUnresolvedPartialExit(entryW) ? "unbooked" : "booked";
}

/**
 * Quantity-weighted exit price over a cumulative close (review
 * 6319523445 #5): prior partial fills at their own prices plus this
 * fill, exact Decimal. The prior notional is recovered from the
 * stored component (Σ delta*qty − fees) instead of a second stored
 * field, which also covers checkpoints persisted before this review:
 * long Σexit*qty = component + fees + entry*qty; short mirrors.
 * A single-fill close (no prior) reports its fill price verbatim.
 */
function ladderWeightedExitPrice(
  side: "long" | "short",
  entryPrice: Decimal,
  prior: LadderPriorPartialEvidence,
  filledNowQty: Decimal,
  filledNowPrice: Decimal,
): Decimal {
  const totalQty = prior.qty.plus(filledNowQty);
  if (totalQty.lessThanOrEqualTo(0)) return filledNowPrice;
  const priorNotional =
    side === "long"
      ? prior.component.plus(prior.fee).plus(entryPrice.times(prior.qty))
      : entryPrice.times(prior.qty).minus(prior.component).minus(prior.fee);
  return priorNotional.plus(filledNowPrice.times(filledNowQty)).div(totalQty);
}

/** Close one rung at `exitPrice`, updating working capital (mirrors the
 *  backtest's closeRung, with Decimal money accounting) and recording the
 *  close event for the live executor.
 *
 *  `suppressModeledEffects` (review 6321531160 major): a close whose
 *  original-order lookup is still unresolved (pending) has NOT booked —
 *  its modeled PnL, funding leg, peak effect, and win/loss count must
 *  not enter the working capital/peak basis that later bars in the same
 *  model evaluate against, or a phantom pending loss can trip a
 *  dependent realized-drawdown exit on the other side (a venue order
 *  the later pending-loss exclusion cannot undo). The close event still
 *  emits (the rung still closes in-model and dispatches pending), with
 *  a zero-PnL chain link so every exclusion reversal downstream stays
 *  consistent. Independent price-driven exits (stops/targets) are
 *  unaffected: only the capital/peak bookkeeping is suppressed. */
function closeRung(
  w: WorkingState,
  r: LadderPaperRungState,
  exitPrice: number,
  reason: "target" | "stop" | "liquidation" | "max_hold",
  opts: LadderPaperTradingOptions,
  events: MutableBarEvents,
  closedAt: Date,
  suppressModeledEffects: boolean = false,
  // Verified terminal component (review 6321896208 #4): when the
  // original close order already proved this completion, the close
  // books its CONFIRMED cumulative component (+ funding, as final
  // booking computes it) instead of the theoretical modeled return,
  // so a dependent drawdown exit in this same model pass sees the
  // real economics. The win/loss count stays modeled — final live
  // reconciliation reclassifies it from the confirmed fill exactly
  // as on the normal dispatch path.
  verifiedTerminalComponent?: Decimal,
  // Original trigger time of the verified completion (review
  // 6322209334 #1): funding intervals count entry → ORIGINAL trigger,
  // never entry → the later candle that re-detects the stop in the
  // re-model — one extra 8h interval deducted there can move a
  // break-even verified fill across a drawdown limit its confirmed
  // booking (trigger-stamped) never breaches. Absent/unrepresentable
  // keeps the candle time.
  verifiedTriggerTimestamp?: number,
): void {
  const leverage = Math.max(1, opts.leverage ?? 1);
  const positionFraction = rungPositionFraction(r, opts);
  const N = Math.max(1, Math.floor(opts.rungs ?? 1));
  const sizePerRung = positionFraction / N;
  const { makerFee, takerFee, crossFee } = ladderFeeRates(opts);
  const targetFee = makerFee * 2 + crossFee;
  const stopFee = makerFee + takerFee + crossFee;
  const isLiquidation = reason === "liquidation";
  const fee = reason === "target" ? targetFee : stopFee;
  const pricePnl =
    r.side === "long"
      ? (exitPrice - r.entryPrice) / r.entryPrice
      : (r.entryPrice - exitPrice) / r.entryPrice;
  const net = pricePnl - fee;
  const leveragedReturn = isLiquidation ? -1 : net * leverage;
  const equityReturn = isLiquidation
    ? -sizePerRung
    : sizePerRung * leveragedReturn;
  const capitalBefore = w.capital;
  const funding = fundingCostForRung(
    r,
    capitalBefore,
    verifiedTerminalComponent !== undefined &&
      isRepresentableEpochMs(verifiedTriggerTimestamp)
      ? verifiedTriggerTimestamp
      : closedAt.getTime(),
    opts,
  );
  if (!suppressModeledEffects) {
    w.capital = Decimal.max(
      0,
      verifiedTerminalComponent !== undefined
        ? capitalBefore.plus(verifiedTerminalComponent).plus(funding)
        : capitalBefore.mul(1 + equityReturn).plus(funding),
    );
    if (w.peak.lessThan(w.capital)) w.peak = w.capital;
    if (isLiquidation || net < 0) {
      w.totalLosses += 1;
    } else {
      w.totalWins += 1;
    }
  }
  const pnl = w.capital.minus(capitalBefore);
  const remainingQty = ladderExactQtyDecimal(r.remainingQtyExact);
  events.closes.push({
    rungIndex: r.rungIndex,
    side: r.side,
    entryPrice: r.entryPrice,
    exitPrice,
    reason,
    capitalBefore: capitalBefore.toString(),
    capitalAfter: w.capital.toString(),
    pnl: pnl.toString(),
    pnlPct: capitalBefore.isZero()
      ? "0"
      : pnl.div(capitalBefore).times(100).toString(),
    entryTimestamp: r.entryTimestamp,
    closedTimestamp: closedAt.getTime(),
    // The rung's persisted HELD size — the live close must send exactly
    // it. After a confirmed partial exit (review 6317119584 #1) only
    // the REMAINING venue quantity is still held, so the request (and
    // the full-fill comparison against it) sizes from
    // `remainingQtyExact`; the original held quantity stays in
    // `filledQtyExact` for the cumulative booking.
    qty: remainingQty !== undefined ? toNumber(remainingQty) : r.filledQty,
    qtyExact: remainingQty?.toString() ?? r.filledQtyExact,
    partialExitQtyExact: r.partialExitQtyExact,
    partialExitComponentExact: r.partialExitComponentExact,
    partialExitFeeExact: r.partialExitFeeExact,
    partialCloseOrderId: r.partialCloseOrderId,
    partialCloseOrderQtyExact: r.partialCloseOrderQtyExact,
    partialCloseOrderNotionalExact: r.partialCloseOrderNotionalExact,
    partialCloseOrderFeeExact: r.partialCloseOrderFeeExact,
    partialCloseTriggerTimestamp: r.partialCloseTriggerTimestamp,
    partialCloseReason: r.partialCloseReason,
    partialClosePauseEligible: r.partialClosePauseEligible,
    entryFee: r.entryFee,
    entryOrderId: r.entryOrderId,
    positionFraction,
  });
}

function ladderTradeFromClose(
  options: LadderPaperTradingOptions,
  close: LadderCloseEvent,
): LadderPaperTrade {
  const closedAt = new Date(close.closedTimestamp);
  const openedAt = new Date(
    close.entryTimestamp > 0 ? close.entryTimestamp : close.closedTimestamp,
  );
  return {
    id: [
      "ladder-trade",
      options.exchange,
      options.symbol,
      options.timeframe,
      close.side,
      close.rungIndex,
      close.entryTimestamp,
      close.closedTimestamp,
    ].join(":"),
    exchange: options.exchange,
    symbol: options.symbol,
    timeframe: options.timeframe,
    side: close.side,
    rungIndex: close.rungIndex,
    entryPrice: money(close.entryPrice),
    exitPrice: money(close.exitPrice),
    capitalBefore: money(close.capitalBefore),
    capitalAfter: money(close.capitalAfter),
    pnl: money(close.pnl),
    pnlPct: money(close.pnlPct),
    exitReason: close.reason,
    openedAt,
    closedAt,
    // Pause eligibility (review 6315959838 #5): stamped risk-exit closes
    // are eligible; an unstamped stop/liquidation (account-drawdown
    // exit) is explicitly ineligible so recovery replay cannot restart
    // the pause for it. Non-risk closes carry no eligibility.
    pauseEligible:
      close.pauseAfterLoss === true
        ? true
        : close.reason === "stop" || close.reason === "liquidation"
          ? false
          : undefined,
    fillSource: close.fillSource,
    entryOrderId: close.entryOrderId,
    exitOrderId: close.exitOrderId,
    // Exact quantities reach the ledger unrounded (review 6316820236
    // minor): the exact Decimal text (matched qty / confirmed exit
    // fill) wins over the numeric mirrors, which round at 8dp.
    entryFilledQty:
      ladderExactQtyDecimal(close.qtyExact) ??
      (close.qty === undefined ? undefined : money(close.qty)),
    exitFilledQty:
      ladderExactQtyDecimal(close.exitFilledQtyExact) ??
      (close.exitFilledQty === undefined
        ? undefined
        : money(close.exitFilledQty)),
    entryFee: close.entryFee,
    exitFee: close.exitFee,
    strategyConfigFingerprint: ladderProvenance.fingerprint,
    cohortId: ladderProvenance.cohortId,
    candidateLockAt: ladderProvenance.lockedAt,
    datasetCutoffAt: ladderProvenance.lockedAt,
    entryOpenedAt: openedAt,
    executionEnvironment: ladderProvenance.executionEnvironment,
  };
}

/**
 * Readiness provenance for THIS process's ladder trades, set once by the CLI
 * when the soak starts (mirrors the grid engine's per-state fingerprint).
 * Trades recorded while this is unset are legacy rows without provenance.
 */
interface LadderTradeProvenance {
  fingerprint?: string;
  cohortId?: string;
  lockedAt?: Date;
  executionEnvironment?:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
}

const ladderProvenance: LadderTradeProvenance = {};

/** Install the readiness provenance stamped onto every ladder trade. */
export function setLadderTradeProvenance(provenance: {
  fingerprint: string;
  cohortId: string;
  lockedAt: Date;
  executionEnvironment:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
}): void {
  ladderProvenance.fingerprint = provenance.fingerprint;
  ladderProvenance.cohortId = provenance.cohortId;
  ladderProvenance.lockedAt = provenance.lockedAt;
  ladderProvenance.executionEnvironment = provenance.executionEnvironment;
}

function openRungCount(w: WorkingState): number {
  return (
    w.longRungs.filter((r) => r.filled).length +
    w.shortRungs.filter((r) => r.filled).length
  );
}

/** Estimate account-level unrealized PnL without mutating realized capital. */
function estimateUnrealizedPnl(
  w: WorkingState,
  markPrice: number,
  opts: LadderPaperTradingOptions,
): Decimal {
  if (!Number.isFinite(markPrice) || markPrice <= 0) return money(0);
  const leverage = Math.max(1, opts.leverage ?? 1);
  const rungCount = Math.max(1, Math.floor(opts.rungs ?? 1));
  const estimatedExitFee = (opts.takerExitFeePct ?? opts.feePct ?? 0) / 100;
  const openRungs = [...w.longRungs, ...w.shortRungs].filter(
    (r) => r.filled && r.entryPrice > 0,
  );
  let pnl = money(0);
  for (const rung of openRungs) {
    // Held-rung sizing is entry-time persisted (review 6312080197 #1):
    // a current cap of 0 must not zero unrealized PnL.
    const sizePerRung = rungPositionFraction(rung, opts) / rungCount;
    const priceReturn =
      rung.side === "long"
        ? (markPrice - rung.entryPrice) / rung.entryPrice
        : (rung.entryPrice - markPrice) / rung.entryPrice;
    const netReturn = priceReturn - estimatedExitFee;
    pnl = pnl.plus(w.capital.mul(sizePerRung).mul(netReturn).mul(leverage));
  }
  return pnl;
}

function liquidationPrice(
  side: "long" | "short",
  entryPrice: number,
  leverage: number,
  mmRate = 0,
): number {
  const l = Math.max(1, leverage);
  if (l <= 1) return 0;
  // Adverse move to liquidation = initial leverage distance minus the
  // maintenance-margin buffer the exchange holds (floored at 1% so a huge
  // mmRate can never produce a non-liquidating or inverted price).
  const move = Math.max(0.01, 1 / l - mmRate);
  return side === "long" ? entryPrice * (1 - move) : entryPrice * (1 + move);
}

/**
 * Funding accrued while a rung was open: notional x rate x whole-8h-intervals,
 * charged at close (longs pay a positive rate; shorts receive it). Charging at
 * close keeps the engine EXACTLY parity with the backtest's accounting.
 */
function fundingCostForRung(
  r: LadderPaperRungState,
  capitalBefore: Decimal,
  closedAtMs: number,
  opts: LadderPaperTradingOptions,
): Decimal {
  const ratePct = opts.fundingRatePct8h ?? 0;
  if (ratePct === 0 || r.entryTimestamp <= 0) return money(0);
  const intervals = Math.floor(
    (closedAtMs - r.entryTimestamp) / FUNDING_INTERVAL_MS,
  );
  if (intervals <= 0) return money(0);
  const positionFraction = rungPositionFraction(r, opts);
  const notional = capitalBefore
    .times(positionFraction)
    .times(Math.max(1, opts.leverage ?? 1))
    .div(Math.max(1, Math.floor(opts.rungs ?? 1)));
  const sign = r.side === "long" ? -1 : 1;
  return notional.times((ratePct / 100) * intervals).times(sign);
}

const FUNDING_INTERVAL_MS = 8 * 3_600_000;

/**
 * Account-level realized drawdown kill: true when capital has fallen
 * `maxDrawdownPct` percent below peak (0/undefined disables).
 */
function accountDrawdownBreached(
  w: WorkingState,
  opts: LadderPaperTradingOptions,
): boolean {
  const cap = opts.maxDrawdownPct ?? 0;
  if (cap <= 0 || cap >= 100) return false;
  if (w.peak.lessThanOrEqualTo(0)) return false;
  const ddPct = w.peak.minus(w.capital).div(w.peak).times(100);
  return ddPct.greaterThanOrEqualTo(cap);
}

interface LadderBarContext {
  readonly w: WorkingState;
  readonly candle: CandleLike;
  readonly barIndex: number;
  readonly opts: LadderPaperTradingOptions;
  readonly events: MutableBarEvents;
  readonly step: number;
  readonly slippage: number;
  readonly rungCount: number;
  readonly targetRatio: number;
  readonly leverage: number;
  readonly maxHoldBars: number;
  readonly millisecondsPerBar: number;
  readonly trend: number;
  readonly chopGateActive: boolean;
  readonly onlyWithTrend: boolean;
  /**
   * Circuit breaker open: block ALL new risk (seeding and fills of unfilled
   * rungs) while still evaluating exits for already-filled rungs
   * (PR #490 finding 2). Threaded through advanceLadderBar, not read from
   * the breaker service inside the pure bar machine, so backtests keep
   * their own entry policy.
   */
  readonly entriesBlocked: boolean;
  /**
   * Lifetimes of closes whose original-order lookup is unresolved
   * (review 6321531160 major): threaded only into the entries-blocked
   * re-model, where such a close's modeled capital/peak effects are
   * suppressed (see closeRung) so dependent realized-drawdown exits
   * evaluate on the booked basis. Absent in every other model pass.
   */
  readonly pendingCloseLifetimes?: readonly Pick<
    LadderCloseEvent,
    "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
  >[];
  /**
   * Verified terminal-close economics for the entries-blocked
   * re-model (review 6321896208 #4): a lifetime whose original close
   * order already PROVED a terminal completion carries its confirmed
   * cumulative PnL component (prior partials + reconciled delta −
   * entry fee − delta fee, funding excluded as in final booking) so
   * the re-model books that amount — in candle order — instead of
   * the theoretical modeled PnL when evaluating dependent
   * realized-drawdown exits. Unresolved closes stay suppressed via
   * pendingCloseLifetimes; price-driven exits are unaffected.
   */
  readonly verifiedTerminalCloses?: readonly LadderVerifiedTerminalClose[];
}

interface LadderVerifiedTerminalClose {
  readonly side: LadderCloseEvent["side"];
  readonly rungIndex: number;
  readonly entryOrderId?: string;
  readonly entryTimestamp: number;
  readonly component: Decimal;
  /** Original order's trigger candle (review 6322209334 #1): the
   *  re-model's funding for this completion counts intervals to
   *  THIS time, and the completion itself is applied on the first
   *  modeled candle at/after it (review 6322209334 #3). Undefined
   *  when the persisted stamp is missing/unrepresentable — funding
   *  then keeps the modeled candle time and no proactive
   *  application happens. */
  readonly triggerTimestamp?: number;
  /** Quantity-weighted exit price of the verified fill (prior
   *  partials + this delta), used only when the completion is
   *  applied proactively without a modeled close to carry one. */
  readonly exitPrice?: number;
  /** Original exit reason of the outstanding order (review
   *  6322651496 #2): the proactive completion books THIS reason, not
   *  a hardcoded `stop`. Undefined only on an incomplete snapshot,
   *  which applyDueVerifiedTerminalCloses never books (review
   *  6322993542 #2). */
  readonly exitReason?: LadderCloseEvent["reason"];
  /** Pause eligibility of the original exit (review 6322651496 #2):
   *  only a pausing risk exit restores a pause on completion.
   *  Undefined only on an incomplete snapshot (see exitReason). */
  readonly pauseEligible?: boolean;
}

/** Original-order reason + pause eligibility for a modeled close's
 *  verified completion (review 6322651496 #2): the outstanding
 *  order's snapshot stamped onto the modeled close (closeRung
 *  copies both fields from the rung). Review 6322993542 #2 removes
 *  the modeled-reason fallback: an incomplete snapshot yields
 *  undefined here and is never proactively booked. Extracted to
 *  keep the verified-close computation's branch count flat. */
function verifiedCloseEligibilityFromClose(
  close: LadderCloseEvent,
): Pick<LadderVerifiedTerminalClose, "exitReason" | "pauseEligible"> {
  return {
    exitReason: close.partialCloseReason,
    pauseEligible: close.partialClosePauseEligible,
  };
}

/** True when this rung's modeled close is an unresolved pending close
 *  in this model pass (review 6321531160 major). */
function rungCloseIsPending(
  ctx: LadderBarContext,
  rung: LadderPaperRungState,
): boolean {
  return (
    ctx.pendingCloseLifetimes?.some((pending) =>
      rungMatchesCloseLifetime(rung, pending),
    ) ?? false
  );
}

/** True when this rung's provenance includes a venue-proven terminal
 *  completion whose trigger candle is still in the future of this
 *  modeled candle (reviews 6322651496 #1, 6322993542 #1): the rung
 *  must stay modeled-open until the trigger candle — neither its
 *  verified economics nor an ordinary modeled exit may close it
 *  earlier, or a dependent exit on a later candle in the same batch
 *  can miss the capital effect entirely. */
function rungHasFutureVerifiedTerminalClose(
  ctx: LadderBarContext,
  rung: LadderPaperRungState,
): boolean {
  const verified = ctx.verifiedTerminalCloses?.find((candidate) =>
    rungMatchesCloseLifetime(rung, candidate),
  );
  return (
    verified !== undefined &&
    isRepresentableEpochMs(verified.triggerTimestamp) &&
    verified.triggerTimestamp > ctx.candle.timestamp.getTime()
  );
}

/** Verified terminal close for this rung in the re-model pass,
 *  when its completion is already venue-proven (review 6321896208
 *  #4): carries the confirmed component AND the original trigger
 *  time its funding must count to (review 6322209334 #1). */
function rungVerifiedTerminalClose(
  ctx: LadderBarContext,
  rung: LadderPaperRungState,
): LadderVerifiedTerminalClose | undefined {
  const verified = ctx.verifiedTerminalCloses?.find((candidate) =>
    rungMatchesCloseLifetime(rung, candidate),
  );
  // Trigger gate (review 6322651496 #1): the proactive path applies
  // a completion only on/after its trigger candle, but the ordinary
  // modeled paths below read the same list — a replay reaching an
  // earlier candle T1 for a rung whose completion triggers at T2
  // must evaluate T1's modeled exit WITHOUT the T2 economics (its
  // funding interval and capital effect included), or the short
  // ladder's drawdown check closes one candle early. A missing/
  // unrepresentable trigger keeps the legacy behavior (component
  // applies at the modeled close, funding to the modeled candle).
  // Review 6322993542 #1 extends the gate to the modeled exit
  // itself (see rungHasFutureVerifiedTerminalClose callers): the
  // ordinary stop/target/max-hold paths must also leave the rung
  // modeled-open until T2.
  if (rungHasFutureVerifiedTerminalClose(ctx, rung)) {
    return undefined;
  }
  return verified;
}

/** Apply proven terminal completions that come due on this candle
 *  BEFORE any side manages its exits (review 6322209334 #3): a
 *  verified loss must already be in working capital when a
 *  dependent realized-drawdown exit evaluates, even when the
 *  re-model does not independently emit a close for that rung
 *  (its stop no longer touches at the re-modeled geometry). Each
 *  due completion emits exactly once — here, at its original
 *  trigger timestamp, with its confirmed component and trigger
 *  funding — and its rung leaves working state, so the modeled
 *  paths and the post-model standalone replay find it already
 *  closed (the replay attaches the carried delta, no duplicate,
 *  no replacement order). Unresolved (pending) closes are never
 *  applied here, and price-driven exits for every other rung
 *  still evaluate normally below. A completion whose trigger
 *  candle precedes this window applies on the first modeled
 *  candle at/after it; one whose modeled close already fired on
 *  an earlier candle simply finds no rung left. */
function applyDueVerifiedTerminalCloses(ctx: LadderBarContext): void {
  const verifiedList = ctx.verifiedTerminalCloses;
  if (verifiedList === undefined || verifiedList.length === 0) return;
  const candleTs = ctx.candle.timestamp.getTime();
  const due = verifiedList
    .filter(
      (verified) =>
        isRepresentableEpochMs(verified.triggerTimestamp) &&
        verified.triggerTimestamp <= candleTs,
    )
    .sort(
      (a, b) =>
        (a.triggerTimestamp ?? 0) - (b.triggerTimestamp ?? 0) ||
        a.rungIndex - b.rungIndex,
    );
  for (const verified of due) {
    const triggerTimestamp = verified.triggerTimestamp;
    if (!isRepresentableEpochMs(triggerTimestamp)) continue;
    const rung = sideRungs(ctx.w, verified.side).find(
      (candidate) =>
        candidate.filled &&
        candidate.entryTimestamp <= candleTs &&
        rungMatchesCloseLifetime(candidate, verified),
    );
    if (rung === undefined) continue;
    if (rungCloseIsPending(ctx, rung)) continue;
    // Incomplete original-order snapshot (review 6322993542 #2):
    // a proven completion whose persisted reason/pause eligibility
    // is missing must never book as an invented pausing stop — the
    // rung stays held for reconciliation (the writer stamps both
    // fields for every outstanding order it persists).
    if (
      verified.exitReason === undefined ||
      verified.pauseEligible === undefined
    ) {
      continue;
    }
    closeRung(
      ctx.w,
      rung,
      verified.exitPrice ?? rung.entryPrice,
      // The ORIGINAL exit reason (review 6322651496 #2): a losing
      // max-hold completion books as max_hold, never a hardcoded stop.
      verified.exitReason,
      ctx.opts,
      ctx.events,
      new Date(triggerTimestamp),
      false,
      verified.component,
      triggerTimestamp,
    );
    // Mirror the standalone synthetic close (which the post-model
    // replay would have inserted for this completion): pause stamp
    // only when the original exit was pause-eligible (review
    // 6322651496 #2) — a boundary stop restores its pause, a losing
    // max-hold/target completion does not.
    const emitted = ctx.events.closes[ctx.events.closes.length - 1];
    if (emitted !== undefined && verified.pauseEligible) {
      emitted.pauseAfterLoss = true;
    }
    setSideRungs(
      ctx.w,
      verified.side,
      sideRungs(ctx.w, verified.side).filter((candidate) => candidate !== rung),
    );
  }
}

type LadderSide = "long" | "short";

interface LadderRiskExit {
  readonly closeRungs: readonly LadderPaperRungState[];
  readonly exitPrice: number;
  readonly reason: "stop" | "liquidation";
  readonly resetAll: boolean;
  readonly pauseAfterLoss: boolean;
}

function sideRungs(w: WorkingState, side: LadderSide): LadderPaperRungState[] {
  return side === "long" ? w.longRungs : w.shortRungs;
}

function setSideRungs(
  w: WorkingState,
  side: LadderSide,
  rungs: LadderPaperRungState[],
): void {
  if (side === "long") w.longRungs = rungs;
  else w.shortRungs = rungs;
}

function sideBase(w: WorkingState, side: LadderSide): number {
  return side === "long" ? w.longBase : w.shortBase;
}

function setSideBase(w: WorkingState, side: LadderSide, base: number): void {
  if (side === "long") w.longBase = base;
  else w.shortBase = base;
}

function buildSideRungs(
  side: LadderSide,
  base: number,
  step: number,
  rungCount: number,
): LadderPaperRungState[] {
  const rungs: LadderPaperRungState[] = [];
  for (let rungIndex = 1; rungIndex <= rungCount; rungIndex++) {
    rungs.push({
      rungIndex,
      side,
      level:
        side === "long" ? base - rungIndex * step : base + rungIndex * step,
      step,
      filled: false,
      entryPrice: 0,
      entryBar: 0,
      entryTimestamp: 0,
    });
  }
  return rungs;
}

function seedLadderSide(ctx: LadderBarContext, side: LadderSide): void {
  // Breaker open: no new ladders are armed. Existing armed rungs stay as
  // they are; fillLadderSide applies the same block to their fills.
  if (ctx.entriesBlocked) return;
  const { w, candle, opts } = ctx;
  const rungs = sideRungs(w, side);
  if (rungs.some((rung) => rung.filled)) return;
  // Keep armed rungs across flat bars: gates apply to the empty-seed only —
  // a blocked bar must NOT wipe armed rungs (clever-cabin-85m).
  if (rungs.length > 0) return;
  const trendAllows =
    !ctx.onlyWithTrend ||
    (ctx.trend !== null &&
      !isNaN(ctx.trend) &&
      (side === "long" ? candle.close > ctx.trend : candle.close < ctx.trend));
  const allowed =
    !accountDrawdownBreached(w, opts) && !ctx.chopGateActive && trendAllows;
  if (!allowed) {
    setSideRungs(w, side, []);
    setSideBase(w, side, 0);
    return;
  }
  setSideBase(w, side, candle.open);
  setSideRungs(
    w,
    side,
    buildSideRungs(side, candle.open, ctx.step, ctx.rungCount),
  );
}

function sideLevelTouched(
  side: LadderSide,
  candle: CandleLike,
  level: number,
): boolean {
  return side === "long" ? candle.low <= level : candle.high >= level;
}

function fillLadderSide(ctx: LadderBarContext, side: LadderSide): void {
  const { w, candle, opts, events } = ctx;
  const rungs = sideRungs(w, side);
  for (let index = 0; index < rungs.length; index++) {
    const rung = rungs[index];
    if (rung.filled) continue;
    const previousFilled = index === 0 || rungs[index - 1].filled;
    if (!previousFilled || !sideLevelTouched(side, candle, rung.level))
      continue;
    const fillPrice =
      side === "long" ? rung.level * ctx.slippage : rung.level / ctx.slippage;
    const sized = ladderRungQty(w.capital, opts, money(fillPrice));
    // Floor-unorderable: clean HOLD — don't mark filled, don't emit event.
    // Paper and live stay aligned; skipReason already explains the cap.
    if (sized.qty.lessThanOrEqualTo(0)) continue;
    rungs[index] = {
      ...rung,
      filled: true,
      entryPrice: fillPrice,
      entryBar: ctx.barIndex,
      entryTimestamp: candle.timestamp.getTime(),
      filledQty: sized.qty.greaterThan(0) ? toNumber(sized.qty) : undefined,
      filledQtyExact: sized.qty.greaterThan(0)
        ? sized.qty.toString()
        : undefined,
      // Entry-time sizing fraction (review 6312080197 #1): held-rung
      // PnL sizes from this forever, independent of later cap changes.
      positionFraction: Math.max(
        0,
        Math.min(1, (opts.maxPositionPct ?? 100) / 100),
      ),
    };
    events.fills.push({
      rungIndex: rung.rungIndex,
      side,
      fillPrice,
      level: rung.level,
      step: rung.step,
      qty: toNumber(sized.qty),
      entryTimestamp: candle.timestamp.getTime(),
      positionFraction: Math.max(
        0,
        Math.min(1, (opts.maxPositionPct ?? 100) / 100),
      ),
    });
  }
}

function sideStopBoundary(
  ctx: LadderBarContext,
  side: LadderSide,
  filled: readonly LadderPaperRungState[],
): number {
  const { opts, w } = ctx;
  const stopRatio = opts.stopRatio ?? 0;
  // Offsets use the STEP AT ENTRY, not the current bar's step. `ctx.step` is
  // recomputed each bar as open * gridStepPct/100, so a later bar at a
  // different price would silently move the stop (a drop to 95.8 turned a
  // legacy 96.0 boundary into 96.168). Kept identical to ladder-grid.ts or the
  // backtest/incremental parity tests diverge.
  const entryStep =
    filled[0] !== undefined && filled[0].step > 0 ? filled[0].step : ctx.step;
  if (stopRatio > 0) {
    const entries = filled.map((rung) => rung.entryPrice);
    // Anchor to the NEAREST filled rung, matching the documented contract
    // ("Step-relative stop distance from the nearest filled rung",
    // ladder-grid.ts). Anchoring to min/max (the DEEPEST rung) meant that once
    // rung 2 filled, rung 1 risked ~2.58 steps to make 1.95: an R:R the
    // strategy then had to overcome on most of its trades.
    return side === "long"
      ? Math.max(...entries) - entryStep * stopRatio
      : Math.min(...entries) + entryStep * stopRatio;
  }
  return side === "long"
    ? sideBase(w, side) - entryStep * (ctx.rungCount + opts.gridMaxGrids)
    : sideBase(w, side) + entryStep * (ctx.rungCount + opts.gridMaxGrids);
}

function sideLiquidationLevel(
  ctx: LadderBarContext,
  side: LadderSide,
  filled: readonly LadderPaperRungState[],
): number {
  const levels = filled
    .map((rung) =>
      liquidationPrice(
        side,
        rung.entryPrice,
        ctx.leverage,
        ctx.opts.maintenanceMarginRate ?? 0,
      ),
    )
    .filter((price) => price > 0);
  if (levels.length === 0) return 0;
  return side === "long" ? Math.max(...levels) : Math.min(...levels);
}

function sideExitPrice(
  side: LadderSide,
  price: number,
  slippageBps: number,
): number {
  return side === "long"
    ? price * (1 - slippageBps / 10000)
    : price * (1 + slippageBps / 10000);
}

function positionLossesBeyondLimit(
  side: LadderSide,
  filled: readonly LadderPaperRungState[],
  close: number,
  limit: number,
): LadderPaperRungState[] {
  return filled.filter((rung) => {
    if (rung.entryPrice <= 0) return false;
    const lossPct =
      side === "long"
        ? ((rung.entryPrice - close) / rung.entryPrice) * 100
        : ((close - rung.entryPrice) / rung.entryPrice) * 100;
    return lossPct > limit;
  });
}

function resolveLadderRiskExit(
  ctx: LadderBarContext,
  side: LadderSide,
  filled: readonly LadderPaperRungState[],
): LadderRiskExit | undefined {
  const { candle, opts } = ctx;
  const liquidation = sideLiquidationLevel(ctx, side, filled);
  const liquidationTouched =
    liquidation > 0 && sideLevelTouched(side, candle, liquidation);
  if (liquidationTouched) {
    return {
      closeRungs: filled,
      exitPrice: sideExitPrice(side, liquidation, opts.slippageBps),
      reason: "liquidation",
      resetAll: true,
      pauseAfterLoss: true,
    };
  }

  const boundary = sideStopBoundary(ctx, side, filled);
  // NOTE: no same-bar entry guard here, deliberately. The target path will not
  // close a rung on its entry bar (unless conservativeIntrabar is off) while
  // this stop will, which is asymmetric and biases results toward stop-outs.
  // Adding the symmetric guard was attempted and reverted: it changes which
  // trades exist, cascading into the golden backtest-vs-incremental parity
  // fixtures and several hand-built stop scenarios. That is a behavioural
  // change to the strategy, not a bug fix, so it needs its own PR with the
  // golden files regenerated and the change measured. Tracked separately.
  if (sideLevelTouched(side, candle, boundary)) {
    return {
      closeRungs: filled,
      exitPrice: sideExitPrice(side, boundary, opts.slippageBps),
      reason: "stop",
      resetAll: true,
      pauseAfterLoss: true,
    };
  }

  const maxPositionDrawdownPct = opts.maxPositionDrawdownPct ?? 0;
  if (maxPositionDrawdownPct > 0) {
    const killed = positionLossesBeyondLimit(
      side,
      filled,
      candle.close,
      maxPositionDrawdownPct,
    );
    if (killed.length > 0) {
      return {
        closeRungs: killed,
        exitPrice: sideExitPrice(side, candle.close, opts.slippageBps),
        reason: "stop",
        resetAll: false,
        pauseAfterLoss: true,
      };
    }
  }

  if (accountDrawdownBreached(ctx.w, opts)) {
    return {
      closeRungs: filled,
      exitPrice: sideExitPrice(side, candle.close, opts.slippageBps),
      reason: "stop",
      resetAll: true,
      pauseAfterLoss: false,
    };
  }
  return undefined;
}

function applyLadderRiskExit(
  ctx: LadderBarContext,
  side: LadderSide,
  filled: readonly LadderPaperRungState[],
  exit: LadderRiskExit,
): void {
  const { w, opts, events } = ctx;
  const closesBefore = events.closes.length;
  // Future-trigger completions stay modeled-open (review
  // 6322993542 #1): emitting no close for them here keeps their
  // (withheld) capital effects out of this candle and leaves the
  // rung for applyDueVerifiedTerminalCloses on its trigger candle,
  // where a dependent exit on the other side still evaluates
  // against the verified loss in the same batch.
  const deferred = exit.closeRungs.filter((rung) =>
    rungHasFutureVerifiedTerminalClose(ctx, rung),
  );
  for (const rung of exit.closeRungs) {
    if (deferred.includes(rung)) continue;
    const verified = rungVerifiedTerminalClose(ctx, rung);
    closeRung(
      w,
      rung,
      exit.exitPrice,
      exit.reason,
      opts,
      events,
      ctx.candle.timestamp,
      rungCloseIsPending(ctx, rung),
      verified?.component,
      verified?.triggerTimestamp,
    );
  }
  // Stamp the closes that triggered the pause (review 6312860851 #1) so
  // live reconciliation can tell a retained loss pause from one caused
  // only by an excluded (never-sent) entry's modeled stop.
  const applyLossPause = (): void => {
    if (!exit.pauseAfterLoss || opts.gridPauseAfterLossBars <= 0) return;
    // Capital-reduction rule (review 6313965046 #4): pause only when
    // this exit's closes reduced capital net of funding/fees — each
    // close's pnl already includes its funding leg — mirroring the
    // backtest's closeAll any-loss test. A stop that funding credit
    // turns profitable does not extend (or start) a pause in either
    // engine.
    //
    // Live mode diverges (review 6314283780 #2): the modeled PnL sign
    // cannot decide, because the venue fill may book a loss the model
    // estimated as a funding-flattered profit (modeled stop +2 funding
    // credit vs a venue fill 3 points through the stop). So in live mode
    // every risk-exit close is stamped ELIGIBLE and the modeled pause is
    // set (later bars in this batch must block entries in-model);
    // live reconciliation then keeps or reverts the pause from the
    // BOOKED net PnL (price + funding + fees) of retained closes.
    // Paper mode keeps the modeled-sign rule above (backtest parity:
    // the backtest's modeled fills ARE its venue).
    const reducesCapital = events.closes
      .slice(closesBefore)
      .some((close) => money(close.pnl).lessThan(0));
    if (opts.isLive !== true && !reducesCapital) return;
    for (let i = closesBefore; i < events.closes.length; i++) {
      events.closes[i]!.pauseAfterLoss = true;
    }
    // Live mode sets the modeled counter PROVISIONALLY (review
    // 6314892115 #1 superseding 6314609318 #1's counter suppression):
    // a modeled T1 stop must pause the MODELING of later bars in this
    // batch, or a modeled T2 fill at 99 moves the side stop (97) for a
    // held long whose real stop is 96 and dispatches a close the
    // settled state never signalled. Paused bars emit candidate fills
    // instead of real ones, so the T2 signal is not discarded: the
    // chronological executor submits a provisional candidate only
    // when the preceding close settles as profit/excluded, and blocks
    // it when the close books a loss. `pauseElapsed` is deliberately
    // NOT reset here (review 6314892115 #8): reconciliation settles
    // the counter from booked PnL against the elapsed progression.
    // Paper mode keeps setting the counter here (modeled fills ARE
    // its venue — backtest parity).
    w.paused = opts.gridPauseAfterLossBars;
    if (opts.isLive === true) {
      w.provisionalPaused = opts.gridPauseAfterLossBars;
    }
  };
  // Rungs filled AFTER this candle (review 6314609318 #5) are not part
  // of this exit's lifetime: a recovered snapshot can hold a later
  // replacement rung in state while the cursor re-evaluates the
  // earlier candle, and resetting the side must preserve it untouched.
  const preservedFuture = sideRungs(w, side).filter(
    (rung) =>
      rung.filled && rung.entryTimestamp > ctx.candle.timestamp.getTime(),
  );
  // Deferred future-trigger rungs survive a full-side reset too
  // (review 6322993542 #1) — only non-deferred closes leave state.
  const preserved = [
    ...preservedFuture,
    ...deferred.filter((rung) => !preservedFuture.includes(rung)),
  ].sort((a, b) => a.rungIndex - b.rungIndex);
  const resetSidePreservingFuture = (): void => {
    setSideRungs(w, side, [...preserved]);
    if (preserved.length === 0) setSideBase(w, side, 0);
  };
  if (exit.resetAll) {
    resetSidePreservingFuture();
    applyLossPause();
    return;
  }
  const survivors = filled.filter(
    (rung) => !exit.closeRungs.includes(rung) || deferred.includes(rung),
  );
  if (survivors.length === 0) {
    resetSidePreservingFuture();
    applyLossPause();
  } else {
    const merged = [...survivors];
    for (const rung of preserved) {
      if (!merged.includes(rung)) merged.push(rung);
    }
    merged.sort((a, b) => a.rungIndex - b.rungIndex);
    setSideRungs(w, side, merged);
  }
}

/**
 * Conservative-intrabar same-bar rule: a rung may not book a target on the
 * bar it was entered.
 *
 * Measures the entry with the ABSOLUTE fill clock (`entryTimestamp`, the same
 * clock max-hold uses), not the window-relative `entryBar`. The live loop
 * fetches a 2-candle window (`ladderRequiredCandles`), so every iteration's
 * current bar is index 1 and a fill stamps `entryBar 1`; the index rule
 * `entryBar < barIndex` is therefore false forever and live target exits are
 * structurally unreachable (2026-09-23 finding: 70 lifetime demo closes = 52
 * max_hold + 18 stop + 0 target). The index comparison stays as the fallback
 * for states persisted before `entryTimestamp` existed (value 0), where it is
 * still the only evidence available.
 */
function enteredOnCurrentBar(
  rung: LadderPaperRungState,
  currentBarTs: number,
  currentBarIndex: number,
): boolean {
  return rung.entryTimestamp > 0
    ? rung.entryTimestamp >= currentBarTs
    : rung.entryBar >= currentBarIndex;
}

/** Rungs that must not exit-evaluate on this candle: future-lifetime
 *  replacements (review 6314609318 #5) and rungs whose verified
 *  completion triggers on a later candle (review 6322993542 #1). */
function ladderRungExitDeferredOnCandle(
  ctx: LadderBarContext,
  rung: LadderPaperRungState,
): boolean {
  return (
    rung.entryTimestamp > ctx.candle.timestamp.getTime() ||
    rungHasFutureVerifiedTerminalClose(ctx, rung)
  );
}

function closeLadderTargets(ctx: LadderBarContext, side: LadderSide): void {
  const { w, candle, opts, events } = ctx;
  const rungs = sideRungs(w, side);
  const stillOpen: LadderPaperRungState[] = [];
  let anyFillClosed = false;
  for (const rung of rungs) {
    if (!rung.filled) {
      stillOpen.push(rung);
      continue;
    }
    // Deferred rung (ladderRungExitDeferredOnCandle): a
    // future-lifetime replacement did not exist on this bar, and a
    // future-trigger verified completion stays modeled-open until
    // its trigger candle — neither target nor max-hold evaluates.
    if (ladderRungExitDeferredOnCandle(ctx, rung)) {
      stillOpen.push(rung);
      continue;
    }
    const target =
      side === "long"
        ? rung.entryPrice + rung.step * ctx.targetRatio
        : rung.entryPrice - rung.step * ctx.targetRatio;
    const targetTouched =
      side === "long" ? candle.high >= target : candle.low <= target;
    const canCloseOnSameBar =
      (opts.conservativeIntrabar ?? true) === false ||
      !enteredOnCurrentBar(rung, candle.timestamp.getTime(), ctx.barIndex);
    if (targetTouched && canCloseOnSameBar) {
      const verified = rungVerifiedTerminalClose(ctx, rung);
      closeRung(
        w,
        rung,
        side === "long" ? target / ctx.slippage : target * ctx.slippage,
        "target",
        opts,
        events,
        candle.timestamp,
        rungCloseIsPending(ctx, rung),
        verified?.component,
        verified?.triggerTimestamp,
      );
      anyFillClosed = true;
      continue;
    }
    if (
      ctx.maxHoldBars > 0 &&
      rung.entryTimestamp > 0 &&
      candle.timestamp.getTime() - rung.entryTimestamp >=
        ctx.maxHoldBars * ctx.millisecondsPerBar
    ) {
      const verified = rungVerifiedTerminalClose(ctx, rung);
      closeRung(
        w,
        rung,
        sideExitPrice(side, candle.close, opts.slippageBps),
        "max_hold",
        opts,
        events,
        candle.timestamp,
        rungCloseIsPending(ctx, rung),
        verified?.component,
        verified?.triggerTimestamp,
      );
      anyFillClosed = true;
      continue;
    }
    stillOpen.push(rung);
  }
  setSideRungs(w, side, stillOpen);
  if (stillOpen.filter((rung) => rung.filled).length === 0 && anyFillClosed) {
    setSideRungs(w, side, []);
    setSideBase(w, side, 0);
  }
}

function manageLadderSide(ctx: LadderBarContext, side: LadderSide): void {
  if (sideRungs(ctx.w, side).length === 0) return;
  // Breaker open: unfilled rungs must not fill (new risk), but filled rungs
  // still take their stop/target/max-hold exits below (finding 2).
  if (!ctx.entriesBlocked) fillLadderSide(ctx, side);
  // Exit selection is lifetime-scoped (review 6314609318 #5): only
  // rungs filled at/before this candle may be risk-/target-exited on
  // it. A rung whose entryTimestamp is after the evaluated candle
  // (a later replacement preserved by recovery replay) is untouched
  // here and stays in state. entryTimestamp 0 (legacy rows) counts
  // as at/before every candle, and a rung filled THIS bar stamps
  // entryTimestamp == candle ts, so same-candle stops still fire.
  const filled = sideRungs(ctx.w, side)
    .filter((rung) => rung.filled)
    .filter((rung) => rung.entryTimestamp <= ctx.candle.timestamp.getTime());
  if (filled.length === 0) return;
  const riskExit = resolveLadderRiskExit(ctx, side, filled);
  if (riskExit) {
    applyLadderRiskExit(ctx, side, filled, riskExit);
    return;
  }
  closeLadderTargets(ctx, side);
}

function createLadderBarContext(
  w: WorkingState,
  candles: readonly CandleLike[],
  i: number,
  opts: LadderPaperTradingOptions,
  events: MutableBarEvents,
  trendSeries: readonly number[] | null,
  entriesBlocked: boolean = false,
  pendingCloseLifetimes?: LadderBarContext["pendingCloseLifetimes"],
  verifiedTerminalCloses?: LadderBarContext["verifiedTerminalCloses"],
  /** Shared causal-stats ADX accessor (batch callers build it once). */
  adxAt?: (barIndex: number) => number,
): LadderBarContext | undefined {
  const candle = candles[i];
  const trendFilterPeriod = Math.max(0, opts.trendFilterPeriod ?? 0);
  const trend =
    trendSeries !== null && trendSeries.length > i ? trendSeries[i] : NaN;
  // Warmup NaN trend skips the bar for ENTRIES, but a bar whose
  // entries are already blocked (breaker open / recovered exit-only
  // candle) must still evaluate held-rung exits (review 6313160180
  // #4): the trend only gates seeding, and seedLadderSide already
  // refuses a NaN trend. Skipping here would clear the recovered
  // candle's exit-only marker without ever checking its stop.
  if (
    trendFilterPeriod > 0 &&
    (trend === null || isNaN(trend)) &&
    !entriesBlocked
  ) {
    return undefined;
  }
  const chopGateThreshold = opts.chopGateAdxThreshold ?? 0;
  return {
    w,
    candle,
    barIndex: i,
    opts,
    events,
    step: candle.open * (opts.gridStepPct / 100),
    slippage: 1 + opts.slippageBps / 10000,
    rungCount: Math.max(1, Math.floor(opts.rungs ?? 1)),
    targetRatio: Math.max(0.001, opts.targetRatio ?? 1),
    leverage: Math.max(1, opts.leverage ?? 1),
    maxHoldBars: Math.max(0, Math.floor(opts.maxHoldBars ?? 0)),
    millisecondsPerBar: timeframeMs(opts.timeframe),
    trend,
    chopGateActive:
      chopGateThreshold > 0 &&
      (adxAt
        ? adxAt(i)
        : makeCausalSymbolStats(candles, opts.timeframe)(i).adx14) >=
        chopGateThreshold,
    onlyWithTrend: opts.onlyWithTrend ?? false,
    entriesBlocked,
    pendingCloseLifetimes,
    verifiedTerminalCloses,
  };
}

/**
 * Origin of one paused bar's candidates (reviews 6314892115 #1/#2,
 * 6315242773 #1): the CARRIED progression (`pauseElapsed`, decremented
 * once per processed paused bar and never reset by a provisional
 * stamp) is checked FIRST — when a carried bar still covers this
 * candle the candidate stays "carried" (never revived) even if a
 * provisional pause overlaps it. Only a candidate covered solely by
 * the provisional pause is revivable when its preceding close
 * settles as profit/excluded.
 */
function ladderCandidateOrigin(w: WorkingState): "provisional" | "carried" {
  if ((w.pauseElapsed ?? w.paused) > 0) return "carried";
  if ((w.provisionalPaused ?? 0) > 0) return "provisional";
  return "carried";
}

/** Virtual-seed candidates for a flat side on a paused bar (review
 *  6314892115 #1): mirror seedLadderSide's gates on the would-be seed
 *  geometry; undefined when a gate blocks the seed. */
function pausedVirtualSeedCandidates(
  ctx: LadderBarContext,
  side: LadderSide,
): LadderPaperRungState[] | undefined {
  const { w, candle, opts } = ctx;
  const trendAllows =
    !ctx.onlyWithTrend ||
    (ctx.trend !== null &&
      !isNaN(ctx.trend) &&
      (side === "long" ? candle.close > ctx.trend : candle.close < ctx.trend));
  if (accountDrawdownBreached(w, opts) || ctx.chopGateActive || !trendAllows) {
    return undefined;
  }
  return buildSideRungs(side, candle.open, ctx.step, ctx.rungCount);
}

/**
 * Paused-bar candidate capture (review 6314892115 #1): on a live paused
 * bar, record the fills the bar WOULD have taken (armed rungs touched,
 * or a fresh seed's rungs when the side is flat) WITHOUT marking any
 * rung filled — so a pause-blocked fill can never move a held rung's
 * stop in the model, while dispatch can still revive the signal when
 * the preceding modeled loss settles as a profit. Progressive arming
 * mirrors fillLadderSide (rung N needs rung N-1 filled or candidate).
 * Flat-side PROVISIONAL candidates additionally mark their rung filled
 * in-model (6315242773 #2) so later bars evaluate the revived rung's
 * exits; carried candidates stay capture-only (6315562428 #2) because
 * dispatch always rejects them and a phantom filled rung would
 * suppress the next candle's seed.
 */
function capturePausedCandidateFills(
  ctx: LadderBarContext,
  origin: "provisional" | "carried",
): void {
  for (const side of ["long", "short"] as const) {
    capturePausedSideCandidates(ctx, side, origin);
  }
}

/** One side of capturePausedCandidateFills (extracted for complexity). */
function capturePausedSideCandidates(
  ctx: LadderBarContext,
  side: LadderSide,
  origin: "provisional" | "carried",
): void {
  const { w, candle, opts, events } = ctx;
  let candidates = sideRungs(w, side);
  if (candidates.length === 0) {
    // Virtual seed (the side stopped out / reset before this bar).
    const virtual = pausedVirtualSeedCandidates(ctx, side);
    if (virtual === undefined) return;
    candidates = virtual;
  }
  // Flat-side marking (review 6315242773 #2): when the side holds NO
  // filled rung, marking a candidate filled in the model cannot move
  // a held rung's stop/liquidation (there is none on this side), and
  // later bars must evaluate the revived rung's exits in-model — a
  // capture-only candidate's T3 target close was never emitted and
  // the cursor advanced past it. With held rungs present the
  // candidate stays capture-only (the 6314892115 #1 stop-move guard)
  // and the live cursor guard defers its unevaluated exits instead.
  // CARRIED candidates never mark (review 6315562428 #2): dispatch
  // always rejects a carried candidate (its pause was already settled
  // before the batch), so installing it as a filled rung would plant
  // a phantom position in the model that suppresses the NEXT candle's
  // seed — a missed entry no post-dispatch restore can recover. The
  // carried candidate stays capture-only; the seeding logic keeps
  // seeing a flat side. Provisional candidates (revivable at
  // dispatch) keep the flat-side marking.
  const sideFlat = candidates.every((rung) => !rung.filled);
  const modeledFilled = sideFlat && origin === "provisional";
  const virtualSeed = sideRungs(w, side).length === 0;
  const modeledStamps = new Map<number, LadderPaperRungState>();
  let previousSatisfied = true;
  for (let index = 0; index < candidates.length; index++) {
    const rung = candidates[index]!;
    if (rung.filled) {
      previousSatisfied = true;
      continue;
    }
    if (!previousSatisfied || !sideLevelTouched(side, candle, rung.level)) {
      previousSatisfied = false;
      continue;
    }
    const fillPrice =
      side === "long" ? rung.level * ctx.slippage : rung.level / ctx.slippage;
    const sized = ladderRungQty(w.capital, opts, money(fillPrice));
    // Zero-qty rung is not orderable (review 6315242773 #6): deeper
    // rungs must not be emitted off its back — the ordinary fill
    // path requires the previous rung filled — so this rung does
    // not satisfy the next one.
    if (sized.qty.lessThanOrEqualTo(0)) {
      previousSatisfied = false;
      continue;
    }
    if (modeledFilled) {
      modeledStamps.set(rung.rungIndex, {
        ...rung,
        filled: true,
        entryPrice: fillPrice,
        entryBar: ctx.barIndex,
        entryTimestamp: candle.timestamp.getTime(),
        filledQty: toNumber(sized.qty),
        filledQtyExact: sized.qty.toString(),
        positionFraction: Math.max(
          0,
          Math.min(1, (opts.maxPositionPct ?? 100) / 100),
        ),
      });
    }
    const fillEvent: LadderFillEvent = {
      rungIndex: rung.rungIndex,
      side,
      fillPrice,
      level: rung.level,
      step: rung.step,
      qty: toNumber(sized.qty),
      entryTimestamp: candle.timestamp.getTime(),
      positionFraction: Math.max(
        0,
        Math.min(1, (opts.maxPositionPct ?? 100) / 100),
      ),
      candidateOrigin: origin,
    };
    if (modeledFilled) {
      Object.assign(fillEvent, { candidateModeledFilled: true });
    }
    events.fills.push(fillEvent);
    previousSatisfied = true;
  }
  if (modeledFilled && modeledStamps.size > 0) {
    setSideRungs(
      w,
      side,
      candidates.map((rung) => modeledStamps.get(rung.rungIndex) ?? rung),
    );
    if (virtualSeed) setSideBase(w, side, candle.open);
  }
}

/**
 * Advance the ladder by ONE candle (`candles[i]`). Mirrors the backtest's
 * per-bar loop: re-seed when flat, fill rungs progressively on touch, then
 * manage liquidation / ladder-stop / per-rung take-profits. Mutates `w` and
 * returns the bar's fill/close events for the live executor.
 */
export function advanceLadderBar(
  w: WorkingState,
  candles: readonly CandleLike[],
  i: number,
  opts: LadderPaperTradingOptions,
  trendSeries: readonly number[] | null = null,
  /**
   * Circuit breaker open: seeding and unfilled-rung fills are blocked for
   * this bar; exits of already-filled rungs still evaluate. Defaults false
   * so pure backtests (which have no breaker) are unchanged.
   */
  entriesBlocked: boolean = false,
  /**
   * This bar is a recovered exit-only candle being RE-evaluated after
   * replay booked its confirmed closes (review 6314609318 #4): the
   * candle already elapsed once, so re-evaluating it must not consume
   * another pause bar — a pause restored by replay (booked loss) or
   * carried from before the stop starts counting from the NEXT
   * candle. Held exits still evaluate below.
   */
  recoveredBar: boolean = false,
  /**
   * Unresolved pending-close lifetimes for the entries-blocked
   * re-model (review 6321531160 major): their modeled closes emit
   * with suppressed capital/peak effects. Absent = normal modeling.
   */
  pendingCloseLifetimes?: LadderBarContext["pendingCloseLifetimes"],
  /**
   * Verified terminal-close economics for the re-model (review
   * 6321896208 #4): proven completions book their confirmed component
   * in candle order. Absent = normal modeling.
   */
  verifiedTerminalCloses?: LadderBarContext["verifiedTerminalCloses"],
  /**
   * Shared causal-stats ADX accessor for batch modeling: building the
   * provider per bar cost O(bars × n) on replay/catch-up batches.
   */
  adxAt?: (barIndex: number) => number,
): LadderBarEvents {
  const fills: LadderFillEvent[] = [];
  const closes: LadderCloseEvent[] = [];
  const events: MutableBarEvents = { fills, closes };
  if (w.paused > 0) {
    // Origin of this pause bar (reviews 6314892115 #1/#2, 6315242773
    // #1): carried progression checked before the provisional window
    // — see ladderCandidateOrigin.
    const candidateOrigin = ladderCandidateOrigin(w);
    if (!recoveredBar) {
      w.paused = Math.max(0, w.paused - 1);
      w.pauseElapsed = Math.max(0, (w.pauseElapsed ?? w.paused) - 1);
      w.provisionalPaused = Math.max(0, (w.provisionalPaused ?? 0) - 1);
    }
    // Paused bars block ENTRIES only (review 6313160180 #3): held-rung
    // exits still evaluate, so a modeled loss pause from an entry the
    // venue later denies cannot skip a later candle's stop for a rung
    // that was already open. Seeding and fills stay blocked. In live
    // mode the would-be fills are captured as candidates BEFORE exits
    // are derived, from the rungs actually held at bar start (review
    // 6314892115 #1) — never on a recovered exit-only candle or a
    // breaker-blocked bar, whose entries must stay blocked regardless.
    const pauseContext = createLadderBarContext(
      w,
      candles,
      i,
      opts,
      events,
      trendSeries,
      true,
      pendingCloseLifetimes,
      verifiedTerminalCloses,
      adxAt,
    );
    if (pauseContext) {
      if (opts.isLive === true && !entriesBlocked && !recoveredBar) {
        capturePausedCandidateFills(pauseContext, candidateOrigin);
      }
      // Proven completions due on this candle book first (review
      // 6322209334 #3), so dependent drawdown exits on either side
      // evaluate against confirmed capital.
      applyDueVerifiedTerminalCloses(pauseContext);
      manageLadderSide(pauseContext, "long");
      manageLadderSide(pauseContext, "short");
    }
    return { fills, closes };
  }
  const context = createLadderBarContext(
    w,
    candles,
    i,
    opts,
    events,
    trendSeries,
    entriesBlocked,
    pendingCloseLifetimes,
    verifiedTerminalCloses,
    adxAt,
  );
  if (!context) return { fills, closes };
  // Drawdown-peak re-anchor: a flat account blocked by realized drawdown
  // can never trade its way back (no open rungs to recover with), so the
  // kill latched forever with no operator reset path (ENA shadow 2026-09-03:
  // a +2.64 book went permanently silent after an 8% peak-to-capital slide).
  // Re-anchor peak to capital while flat and take the post-loss pause
  // instead: permanent death becomes paused-then-retry. The per-bar pause
  // decrement above guarantees the pause expires; the chop gate still
  // applies every bar. Mirrored in runLadderGridBacktest (ladder-grid.ts).
  if (
    !w.longRungs.some((r) => r.filled) &&
    !w.shortRungs.some((r) => r.filled) &&
    accountDrawdownBreached(w, opts)
  ) {
    w.peak = w.capital;
    w.paused = Math.max(
      w.paused,
      Math.max(0, Math.floor(opts.gridPauseAfterLossBars ?? 24)),
    );
    // The drawdown pause is a settled model pause, not a provisional
    // loss reset: the elapsed progression carries it (6314892115 #8).
    w.pauseElapsed = Math.max(w.pauseElapsed ?? 0, w.paused);
  }

  // Proven terminal completions due on this candle book BEFORE
  // either side manages (review 6322209334 #3): a dependent
  // realized-drawdown exit must evaluate against capital that
  // already includes them, whether or not the model emits a
  // close for the completed rung itself.
  applyDueVerifiedTerminalCloses(context);

  // Re-seed long ladder while flat.
  seedLadderSide(context, "long");

  // Re-seed short ladder while flat.
  seedLadderSide(context, "short");

  // Manage LONG ladder.
  manageLadderSide(context, "long");

  // Manage SHORT ladder.
  manageLadderSide(context, "short");

  return { fills, closes };
}

export function freshLadderState(
  options: LadderPaperTradingOptions,
): LadderPaperState {
  return {
    exchange: options.exchange,
    symbol: options.symbol,
    timeframe: options.timeframe,
    initialCapital: options.initialCapital,
    capital: money(options.initialCapital),
    peakCapital: money(options.initialCapital),
    totalWins: 0,
    totalLosses: 0,
    longRungs: [],
    shortRungs: [],
    longBase: 0,
    shortBase: 0,
    paused: 0,
    gridStepPct: options.gridStepPct,
    gridMaxGrids: options.gridMaxGrids,
    gridPauseAfterLossBars: options.gridPauseAfterLossBars,
    rungs: options.rungs,
    targetRatio: options.targetRatio ?? 1,
    onlyWithTrend: options.onlyWithTrend ?? false,
    chopGateAdxThreshold: options.chopGateAdxThreshold ?? 0,
    maxHoldBars: Math.max(0, Math.floor(options.maxHoldBars ?? 0)),
    stopRatio: Math.max(0, options.stopRatio ?? 0),
    conservativeIntrabar: options.conservativeIntrabar ?? true,
    lastTimestamp: null,
    updatedAt: new Date(),
    stateGeneration: 0,
    generationStartedAt: new Date().toISOString(),
  };
}

function stateToWorking(state: LadderPaperState): WorkingState {
  return {
    capital: state.capital,
    peak: state.peakCapital,
    totalWins: state.totalWins,
    totalLosses: state.totalLosses,
    longRungs: [...state.longRungs],
    shortRungs: [...state.shortRungs],
    longBase: state.longBase,
    shortBase: state.shortBase,
    paused: state.paused,
    pauseElapsed: state.paused,
    provisionalPaused: 0,
  };
}

function workingToState(
  _options: LadderPaperTradingOptions,
  w: WorkingState,
  lastTimestamp: Date | null,
  previous: LadderPaperState,
): LadderPaperState {
  return {
    ...previous,
    capital: w.capital,
    peakCapital: w.peak,
    totalWins: w.totalWins,
    totalLosses: w.totalLosses,
    longRungs: w.longRungs,
    shortRungs: w.shortRungs,
    longBase: w.longBase,
    shortBase: w.shortBase,
    paused: w.paused,
    lastTimestamp,
    // Consumed-pause markers at/behind the new cursor are obsolete
    // (review 6315242773 #3): their recovery rows booked with the
    // state that carried the marker.
    pauseConsumedCandles: prunePauseConsumedCandles(
      previous.pauseConsumedCandles,
      lastTimestamp?.getTime(),
    ),
    updatedAt: new Date(),
  };
}

function matchesLadderIdentity(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
): boolean {
  return (
    state.exchange === options.exchange &&
    state.symbol === options.symbol &&
    state.timeframe === options.timeframe &&
    state.initialCapital === options.initialCapital
  );
}

function matchesLadderGridSettings(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
): boolean {
  return (
    state.gridStepPct === options.gridStepPct &&
    state.gridMaxGrids === options.gridMaxGrids &&
    state.gridPauseAfterLossBars === options.gridPauseAfterLossBars &&
    state.rungs === options.rungs &&
    state.targetRatio === (options.targetRatio ?? 1) &&
    state.onlyWithTrend === (options.onlyWithTrend ?? false) &&
    state.chopGateAdxThreshold === (options.chopGateAdxThreshold ?? 0)
  );
}
export function configMatchesLadderState(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
): boolean {
  return (
    matchesLadderIdentity(state, options) &&
    matchesLadderGridSettings(state, options) &&
    state.maxHoldBars === Math.max(0, Math.floor(options.maxHoldBars ?? 0)) &&
    Math.max(0, (state as { stopRatio?: number }).stopRatio ?? 0) ===
      Math.max(0, options.stopRatio ?? 0) &&
    (state.conservativeIntrabar ?? true) ===
      (options.conservativeIntrabar ?? true)
  );
}

/**
 * Deep-ish snapshot of the working state for the live rollback path (rung
 * arrays are copied; Decimal capital is immutable).
 */
function cloneWorking(w: WorkingState): WorkingState {
  return {
    capital: w.capital,
    peak: w.peak,
    totalWins: w.totalWins,
    totalLosses: w.totalLosses,
    longRungs: w.longRungs.map((r) => ({ ...r })),
    shortRungs: w.shortRungs.map((r) => ({ ...r })),
    longBase: w.longBase,
    shortBase: w.shortBase,
    paused: w.paused,
    pauseElapsed: w.pauseElapsed,
    provisionalPaused: w.provisionalPaused,
  };
}

/** Per-rung orderable size (one rung's share of the position cap). */
interface LadderRungSizeResult {
  readonly size: Money;
  readonly skipReason?: string;
}

function ladderRungSize(
  capital: Decimal,
  options: LadderPaperTradingOptions,
): LadderRungSizeResult {
  const rungs = Math.max(1, Math.floor(options.rungs ?? 1));
  const positionFraction = Math.max(
    0,
    Math.min(1, (options.maxPositionPct ?? 100) / 100),
  );
  const perRungAllocation = capital.times(positionFraction).div(rungs);
  // The fill price is unknown here (caller supplies it via the event); size
  // is re-derived per event using the event's fill price, so this returns the
  // allocation only. The caller divides by the fill price.
  return { size: perRungAllocation } satisfies LadderRungSizeResult;
}

/**
 * Account-scaled leverage cap: leverage should rise with account size so small
 * accounts stay conservative (a $100 account at 100x on BTC is reckless) while
 * larger accounts can run high leverage on a small slice of capital (a $25k
 * account can use 150x on a 5% position). The effective cap is
 * min(configuredMax, sizeTier) then discounted by the per-position budget
 * fraction — committing 50% of a small account at high leverage is absurd.
 * The per-contract ceiling is enforced by the adapter at order time.
 */
function accountScaledLeverageCap(
  capital: Decimal,
  perPositionBudget: number,
  configuredMax: number,
): number {
  const cap = Math.max(1, Math.floor(configuredMax) || 1);
  const budgetFrac = Math.max(0, Math.min(1, perPositionBudget));
  if (capital.lessThanOrEqualTo(0)) return 1;
  const dollar = toNumber(capital);
  // Risk tiers by account size (USDT). Small accounts stay VERY conservative
  // (a $100 account at 100x on BTC is reckless), scaling up only as capital
  // grows so a big account can use high leverage on a small slice:
  //   < 500    : 10x   (small account — low, sane leverage)
  //   < 5000   : 25x
  //   < 25000  : 50x
  //   >= 25000 : 150x  (big account can afford a kick on a small slice)
  const sizeCap =
    dollar < 500 ? 10 : dollar < 5000 ? 25 : dollar < 25000 ? 50 : 150;
  // Discount when a large fraction of capital is committed per position.
  const budgetFactor = budgetFrac <= 0.1 ? 1 : budgetFrac <= 0.25 ? 0.75 : 0.5;
  const effective = Math.floor(sizeCap * budgetFactor);
  return Math.max(1, Math.min(cap, effective));
}

/**
 * Deployed leverage: the multiplier actually applied to the per-rung margin
 * budget, so notional = marginBudget x leverage (growing PnL with exposure).
 * In FULLY dynamic mode it is the account-scaled cap itself (the engine
 * decides leverage from account size + budget, ignoring any fixed --leverage).
 * Otherwise it is the minimum of the requested leverage and the account-scaled
 * cap. It never drops below 1x, and the per-contract ceiling is enforced by
 * the adapter at order time.
 */
function dynamicLeverage(
  rawNotional: Decimal,
  perRungAllocation: Decimal,
  requestedLeverage: number,
  maxLeverage: number,
  fullyDynamic: boolean,
): number {
  const cap = Math.max(1, maxLeverage);
  if (fullyDynamic) {
    // Leverage sized purely from the account: deploy the account-scaled cap
    // (from capital + per-position budget), ignoring any fixed --leverage.
    // The min-orderable-floor raise is handled by the adapter at order time.
    return Math.max(1, cap);
  }
  const requested = Math.max(1, requestedLeverage);
  if (
    perRungAllocation.lessThanOrEqualTo(0) ||
    rawNotional.lessThanOrEqualTo(0)
  ) {
    return requested;
  }
  // Leverage needed so the full raw notional fits the per-rung margin budget.
  const needed = rawNotional.div(perRungAllocation);
  // Deploy at least enough to fit the floor (min-orderable), and up to the
  // requested leverage, bounded by the account-scaled cap.
  const leverage = Math.min(
    cap,
    Math.max(requested, Math.ceil(needed.toNumber())),
  );
  return leverage >= 1 ? leverage : 1;
}

/**
 * Orderable qty for one rung at `fillPrice`, contract-step rounded. Uses
 * DYNAMIC leverage so the full notional (from the per-rung budget) fits the
 * margin: returns the qty and the leverage that keeps margin <= the per-rung
 * allocation, bounded by the risk cap. When no contract spec is available the
 * raw notional is used at the requested leverage.
 */
interface LadderRungQtyResult {
  readonly qty: Money;
  readonly leverage: number;
  readonly skipReason?: string;
}

function ladderRungQty(
  capital: Decimal,
  options: LadderPaperTradingOptions,
  fillPrice: Decimal,
): LadderRungQtyResult {
  const perRungAllocation = ladderRungSize(capital, options).size;
  if (perRungAllocation.lessThanOrEqualTo(0)) {
    return {
      qty: money(0),
      leverage: Math.max(1, options.leverage ?? 1),
      skipReason: "per-rung allocation is zero",
    } satisfies LadderRungQtyResult;
  }
  if (fillPrice.lessThanOrEqualTo(0)) {
    return {
      qty: money(0),
      leverage: Math.max(1, options.leverage ?? 1),
      skipReason: "non-positive fill price",
    } satisfies LadderRungQtyResult;
  }
  const configuredMax = Math.max(1, Math.floor(options.maxLeverage ?? 10) || 1);
  // Account-scaled cap: rises with account size, discounted by the fraction of
  // capital committed per position. Small accounts stay low; a $25k+ account
  // can use high leverage on a small slice.
  const maxLeverage = accountScaledLeverageCap(
    capital,
    Math.max(0, (options.maxPositionPct ?? 100) / 100),
    configuredMax,
  );
  const spec = options.contractSpecs;
  const fullyDynamic = options.fullyDynamicLeverage === true;
  const marginSizedRaw = perRungAllocation.div(fillPrice);
  const notionalCapPct = options.maxNotionalPct;
  // Guard divides RAW notional by w.capital, so clamp the per-rung cap share
  // (100%/rungs) — a rung sized under it can never trip the book cap alone.
  const notionalSizedRaw =
    notionalCapPct === undefined
      ? marginSizedRaw
      : capital
          .times(Math.max(0, Math.min(100, notionalCapPct)) / 100)
          .div(Math.max(1, Math.floor(options.rungs ?? 1)))
          .div(fillPrice);
  const raw = Decimal.min(marginSizedRaw, notionalSizedRaw);
  if (spec === undefined) {
    const lev = dynamicLeverage(
      raw.times(fillPrice),
      perRungAllocation,
      options.leverage ?? 1,
      maxLeverage,
      fullyDynamic,
    );
    return {
      qty: Decimal.max(0, raw),
      leverage: lev,
    } satisfies LadderRungQtyResult;
  }
  // Min-raised qty can exceed the per-rung margin AFTER the cap (orderableQty
  // floors UP to minQty); the margin check below skips instead of sending it.
  const qty = orderableQty(raw, spec, fillPrice, perRungAllocation);
  const notional = qty.times(fillPrice);
  const leverage = dynamicLeverage(
    notional,
    perRungAllocation,
    options.leverage ?? 1,
    maxLeverage,
    fullyDynamic,
  );
  const margin = notional.div(leverage);
  if (margin.greaterThan(perRungAllocation)) {
    return {
      qty: money(0),
      leverage,
      skipReason: `min orderable notional ${notional.toFixed(2)} USDT requires margin ${margin.toFixed(2)} at ${leverage}x, exceeding the ${toNumber(perRungAllocation).toFixed(2)} USDT per-rung cap`,
    } satisfies LadderRungQtyResult;
  }
  // Min-raised qty can also exceed the notional cap share AFTER the clamp
  // (orderableQty floors UP to minQty); skip instead of tripping the guard.
  if (notionalCapPct !== undefined) {
    const notionalCapShare = capital
      .times(Math.max(0, Math.min(100, notionalCapPct)) / 100)
      .div(Math.max(1, Math.floor(options.rungs ?? 1)));
    if (notional.greaterThan(notionalCapShare)) {
      return {
        qty: money(0),
        leverage,
        skipReason: `min orderable notional ${notional.toFixed(2)} USDT exceeds the ${notionalCapShare.toFixed(2)} USDT notional cap share`,
      } satisfies LadderRungQtyResult;
    }
  }
  return { qty, leverage } satisfies LadderRungQtyResult;
}

/** A confirmed venue fill for one rung entry placed by the live executor. */
interface LadderLiveEntry {
  readonly side: LadderSide;
  readonly rungIndex: number;
  readonly fill: FuturesOrderFill;
  /** Fill lifetime identity (review 6312368739 #2): the bar timestamp
   *  the confirmed entry filled at, matched against a close's
   *  entryTimestamp so lifetimes sharing side+index never collide. */
  readonly entryTimestamp?: number;
  /** Entry-time position fraction from the fill event (#4). */
  readonly positionFraction?: number;
  /** Fill geometry (review 6314892115 #1): stamped onto the working
   *  state when a confirmed candidate's rung is not in the modeled
   *  post-bar state (it was paused-bar capture, not a modeled fill). */
  readonly level?: number;
  readonly step?: number;
  /** Paused-bar candidate origin of this fill, when revived. */
  readonly candidateOrigin?: "provisional" | "carried";
  /** Venue bracket attachment failed (review 6311517190 #4): the fill is
   *  retained with bracketPending set; software exits still evaluate. */
  readonly bracketPending?: boolean;
  readonly bracketTakeProfit?: number;
  readonly bracketStopLoss?: number;
}

/** A venue-confirmed close from THIS batch that is retained in
 *  recovery but not yet booked in the ledger (review 6314609318 #2):
 *  its exact booked PnL (Decimal) and close bar timestamp feed the
 *  next entry's risk guard in its own UTC day, without waiting for
 *  end-of-batch booking (which cannot unsend an admitted order). */
interface LadderPendingConfirmedClose {
  readonly pnl: Decimal;
  readonly closedAtTs: number;
}

/** Exact-Decimal total of pending closes in UTC days BEFORE `dayKey`
 *  (review 6315562428 #3): confirmed earlier in this catch-up batch
 *  but not yet booked, so booked cash still carries yesterday's PnL.
 *  Today's opening for the guard must include it (booked 100 with a
 *  retained -20 pre-midnight opens today at 80, not 100). */
function pendingConfirmedClosesBeforeDay(
  pending: readonly LadderPendingConfirmedClose[] | undefined,
  dayKey: string,
): Decimal {
  let pnl = money(0);
  for (const close of pending ?? []) {
    if (new Date(close.closedAtTs).toISOString().slice(0, 10) < dayKey) {
      pnl = pnl.plus(close.pnl);
    }
  }
  return pnl;
}

/** Exact-Decimal total + count of pending closes in one UTC day bucket. */
function pendingConfirmedClosesForDay(
  pending: readonly LadderPendingConfirmedClose[] | undefined,
  dayKey: string,
) {
  let pnl = money(0);
  let count = 0;
  for (const close of pending ?? []) {
    if (new Date(close.closedAtTs).toISOString().slice(0, 10) === dayKey) {
      pnl = pnl.plus(close.pnl);
      count += 1;
    }
  }
  return { pnl, count };
}

/** Persistence callback for a venue-confirmed close (see
 *  executeLadderLiveEvents for the incremental-recovery wiring). */
type LadderOnConfirmedExit = (
  close: LadderCloseEvent,
  fill: FuturesOrderFill,
  index: number,
  entries: readonly LadderLiveEntry[],
  excludedCloseIndexes: readonly number[],
  pendingCloseIndexes?: readonly number[],
) => Effect.Effect<
  void,
  ExchangeError | RiskGuardFailure | PaperTradingRepositoryError,
  never
>;

/** Persistence callback for a venue-confirmed PARTIAL close (review
 *  6317119584 #1): the fill is real but the rung is not closed, so the
 *  executor durably retains it (remaining quantity + cumulative
 *  partial-exit evidence on the rung) BEFORE the partial failure
 *  rolls the bar back. `requestedQty` is the exact quantity this
 *  attempt asked the venue for (the remaining held quantity). */
/** Quantity already filled by the PREVIOUS close order and reconciled
 *  from the venue before this attempt (review 6319523445 #2): folds
 *  into the cumulative partial evidence alongside `fill`. */
interface LadderReconciledPartialDelta {
  readonly qty: Decimal;
  readonly notional: Decimal;
  readonly fee: Decimal;
  readonly timestamp?: Date;
}

type LadderOnConfirmedPartialExit = (
  close: LadderCloseEvent,
  fill: FuturesOrderFill,
  requestedQty: Decimal,
  entries: readonly LadderLiveEntry[],
  reconciledDelta?: LadderReconciledPartialDelta,
) => Effect.Effect<
  void,
  | ExchangeError
  | RiskGuardFailure
  | PaperTradingRepositoryError
  | KillSwitchError,
  never
>;

/** Exact bracket prices submitted with a live entry (review 6311517190
 *  #2): computed from the theoretical fill price ONCE, persisted in the
 *  entry checkpoint, and resent verbatim on every retry. */
interface LadderLiveBracket {
  readonly takeProfit?: number;
  readonly stopLoss?: number;
}

/** Confirmed venue fills for one bar: entries plus index-aligned exits. */
interface LadderLiveBarFills {
  readonly entries: readonly LadderLiveEntry[];
  /**
   * Confirmed exit fills, index-aligned with the bar's close events. `null`
   * means the close was deliberately skipped (nothing orderable to send) and
   * the paper model stands for that rung.
   */
  readonly exits: readonly (FuturesOrderFill | null)[];
  /**
   * Close indexes whose rung was never sent to the venue because an
   * earlier entry's bracket attachment failed (review 6311806578 #2):
   * their modeled closes are EXCLUDED from live accounting — no booked
   * trade, no capital/win-loss effect — and the rung is restored
   * unfilled.
   */
  readonly excludedCloseIndexes?: readonly number[];
  /** Unfilled rung geometry to restore for excluded closes. */
  readonly excludedRungs?: readonly LadderPaperRungState[];
  /** Lifetime (bar timestamp) of each excluded fill, index-aligned
   *  with `excludedRungs` (review 6314892115 #4): restoration must
   *  never overwrite a later confirmed entry that reused the slot. */
  readonly excludedFillLifetimes?: readonly LadderExcludedFillLifetime[];
  /** Pre-bar side bases to restore alongside excluded rungs (review
   *  6312080197 #5): the bar's modeled stop may have cleared the side
   *  base to 0; a restored armed rung must keep its original base. */
  readonly excludedSideBases?: LadderExcludedSideBases;
}

/** Lifetime identity of one unsent fill (review 6314892115 #4). */
interface LadderExcludedFillLifetime {
  readonly side: LadderSide;
  readonly rungIndex: number;
  readonly entryTimestamp?: number;
}

/** Side bases carried for excluded-rung restoration (review
 *  6312080197 #5). Mutable during assembly inside the live executor;
 *  exposed read-only through LadderLiveBarFills. */
interface LadderExcludedSideBases {
  long?: number;
  short?: number;
}

/** Marker prefix on ExchangeErrors that PROVE no venue order filled
 *  (review 6312860851 #2): pre-submit rejections — zero size, leverage
 *  setup failure, or an adapter guard rejection such as insufficient
 *  margin returned BEFORE any order was submitted. The caller suppresses
 *  the entry (and its dependent modeled close) and continues to the
 *  held-rung close loop on the same candle instead of rolling the bar
 *  back, which would retry the same rejection forever and starve the
 *  exits. Anything post-submit or ambiguous (timeout, network, fill
 *  not reported) never carries the marker and keeps the rollback +
 *  reconciliation path. */
const DEFINITE_ENTRY_REJECTION_PREFIX = "ladder definite entry rejection";

/** Marker on the synthetic failure that DEFERS a batch at a confirmed
 *  revived candidate (review 6315959838 #2): the candidate's own fill
 *  candle was never exit-evaluated with the revived rung included, so
 *  no later-candle order modeled without it may execute first. The
 *  executor's failure path converts this into a hold — confirmed
 *  entries stay in their checkpoints (fill candle marked exit-only
 *  AT checkpoint time, #6) and confirmed exits stay in recovery rows
 *  — and the next iteration re-models the fill candle before any
 *  later candle, which then remains normally eligible. */
const REVIVED_DEFERRED_PREFIX = "ladder revived entry deferred";

/** Set entry leverage before submission; any failure is a definite
 *  rejection (nothing was sent yet) carrying the #2 marker. */
function setLadderEntryLeverage(
  adapter: FuturesExchangeAdapterService,
  options: LadderPaperTradingOptions,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
): Effect.Effect<void, ExchangeError, never> {
  return Effect.gen(function* () {
    const leverageSet = yield* adapter
      .setLeverage(options.symbol, productType, marginMode, leverage)
      .pipe(Effect.result);
    if (leverageSet._tag === "Failure") {
      return yield* Effect.fail(
        new ExchangeError(
          `${DEFINITE_ENTRY_REJECTION_PREFIX}: venue leverage setup rejected the entry before submission (${leverageSet.failure.reason})`,
        ),
      );
    }
  });
}

/** How an entry failure must be handled by the bar executor: a risk
 *  guard denial and a definite pre-submission rejection both suppress
 *  the entry (and its dependent close) then continue to held-rung
 *  exits; anything else (ambiguous fill status, checkpoint failure)
 *  aborts the bar for rollback/reconciliation. */
function ladderEntrySuppression(
  failure:
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
): "guard-denied" | "definite-rejection" | null {
  if (failure instanceof RiskError) return "guard-denied";
  if (
    failure instanceof ExchangeError &&
    failure.reason.startsWith(DEFINITE_ENTRY_REJECTION_PREFIX)
  ) {
    return "definite-rejection";
  }
  return null;
}

/**
 * Execute one bar's fill/close events on the exchange. Fills place limit
 * entries at the rung level (the bar already touched it, so they fill
 * immediately); closes market-close the rung's size. Any failure fails the
 * effect so the caller rolls the paper ledger back and retries next bar.
 *
 * Every path returns the venue's CONFIRMED fill so the caller can reconcile
 * the paper ledger to what actually traded instead of keeping the bar's
 * theoretical prices/fees (clever-cabin-u83).
 */
/** Day-opening fallback for the entry guard (review 6315242773 #7):
 *  the verified combined baseline when present, else the pre-batch
 *  BOOKED capital snapshot — never the post-modeling balance. */
function ladderOpeningFallback(
  resolvedBaseline: Decimal | undefined,
  openingCapitalFallback: Decimal | undefined,
  capital: Decimal,
): Decimal {
  if (resolvedBaseline !== undefined) return resolvedBaseline;
  if (openingCapitalFallback !== undefined) return openingCapitalFallback;
  return capital;
}

/**
 * Day-opening capital for one entry's risk guard (reviews
 * 6315562428 #3/#6), extracted from executeLadderFillLive:
 *
 * - Yesterday's confirmed closes ride into today's opening (#3):
 *   booked cash still includes their PnL (batch booking runs at
 *   iteration end), so every retained pre-today close (exact
 *   Decimal) folds into the opening fallback — current-day pending
 *   PnL stays on the loss side of the guard.
 * - Dated watchlist baseline wins over the scalar derivation
 *   whenever it carries today (#6, 6315959838 #3): the byDate value
 *   IS today's verified opening (the provider already subtracted
 *   booked PnL), so — stored anchor aside — it is used directly
 *   instead of feeding the scalar through the repository
 *   derivation. Supplying BOTH used to derive the day opening from
 *   the scalar (1000) while the first booked close anchored at the
 *   dated value (800), so the 2% guard admitted entries the dated
 *   opening forbids. The scalar path remains only when no dated
 *   opening is supplied for the day.
 */
function resolveLadderEntryStartOfDayCapital(
  repo: PaperTradingRepositoryService,
  iterationDate: Date,
  iterationDayKey: string,
  dailyPool: string,
  resolvedBaselines: ResolvedLadderBaselines,
  openingCapitalFallback: Decimal | undefined,
  pendingConfirmedCloses: readonly LadderPendingConfirmedClose[] | undefined,
  capital: Decimal,
): Effect.Effect<Decimal, PaperTradingRepositoryError, never> {
  return Effect.gen(function* () {
    const openingCapitalAdjusted =
      openingCapitalFallback === undefined
        ? undefined
        : openingCapitalFallback.plus(
            pendingConfirmedClosesBeforeDay(
              pendingConfirmedCloses,
              iterationDayKey,
            ),
          );
    const datedOpening = resolvedBaselines.byDate?.get(iterationDayKey);
    if (datedOpening !== undefined) {
      const anchored =
        repo.getAnchoredStartOfDayCapital === undefined
          ? null
          : yield* repo.getAnchoredStartOfDayCapital(iterationDate, dailyPool);
      return anchored ?? datedOpening;
    }
    return yield* repo.getStartOfDayCapital(
      iterationDate,
      ladderOpeningFallback(
        resolvedBaselines.capital,
        openingCapitalAdjusted,
        capital,
      ),
      dailyPool,
    );
  });
}

function executeLadderFillLive(
  fill: LadderFillEvent,
  w: WorkingState,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  riskGuard: RiskGuardService,
  repo: PaperTradingRepositoryService,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  gateway?: MarketDataGatewayService,
  onConfirmedEntry?: (
    fill: LadderFillEvent,
    confirmed: FuturesOrderFill,
    bracket?: LadderLiveBracket,
  ) => Effect.Effect<
    void,
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
    never
  >,
  onBracketAttached?: (
    fill: LadderFillEvent,
    confirmed: FuturesOrderFill,
  ) => Effect.Effect<
    void,
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
    never
  >,
  pendingConfirmedCloses?: readonly LadderPendingConfirmedClose[],
  /**
   * Pre-batch BOOKED capital (review 6315242773 #7): the day-opening
   * fallback for the pending-loss guard. `w.capital` here is the
   * post-modeling balance (a modeled T1 stop already deducted its
   * loss), so comparing the first pending loss of the day against it
   * shrinks the threshold (1.99 vs 99.45 at 2% rejects what 100
   * allows). The snapshot capital is booked cash before this batch;
   * with no stored anchor the repository derives the opening from it
   * minus the day's booked PnL.
   */
  openingCapitalFallback?: Decimal,
): Effect.Effect<
  {
    readonly fill: FuturesOrderFill;
    readonly bracketPending: boolean;
    readonly bracket?: LadderLiveBracket;
  },
  | ExchangeError
  | RiskGuardFailure
  | PaperTradingRepositoryError
  | KillSwitchError,
  never
> {
  return Effect.gen(function* () {
    const side: FuturesOrderSide = fill.side === "long" ? "buy" : "sell";
    const fillPrice = money(fill.fillPrice);
    // Place the size the rung was SIZED AT during the bar (fill.qty), not a
    // fresh derivation from the current working capital: the bar loop applies
    // every close before the live executor runs, so recomputing here sized the
    // entry off post-close capital (venue 0.005 vs ledger 0.2525) and every
    // close then came back partial. The rung persisted this qty, and the close
    // sends it back verbatim.
    const orderQty = money(fill.qty);
    if (orderQty.lessThanOrEqualTo(0)) {
      return yield* Effect.fail(
        new ExchangeError(
          `${DEFINITE_ENTRY_REJECTION_PREFIX}: ladder rung size unavailable: ${orderQty.toString()} (zero qty)`,
        ),
      );
    }
    const leverage = Math.max(
      1,
      ladderRungQty(w.capital, options, fillPrice).leverage,
    );
    // One date + this watchlist's pool for count, PnL and baseline alike
    // (findings 8/11, review 6309770193 #1): the ladder guard previously
    // read the aggregate (paper+grid+flow) against the ladder baseline
    // while its own ladder ledger was excluded from the total; the pool
    // is now per-watchlist so sibling watchlists never share the anchor
    // or the PnL either.
    const iterationDate = new Date();
    const dailyPool = ladderDailyLossPool(options);
    // Earlier confirmed closes in this batch (review 6314609318 #2):
    // chronological dispatch executes a T1 stop and retains it in
    // recovery BEFORE a T2 entry is submitted, but batch BOOKING runs
    // only at iteration end — reading just the ledger would show zero
    // loss/count and admit T2 past a breached daily limit. Fold the
    // retained closes into this guard read in their own UTC day (the
    // same day bucket the booked ledger would report), exact Decimal,
    // counted once here and never persisted — end-of-batch booking
    // records them exactly once in the ledger.
    const iterationDayKey = iterationDate.toISOString().slice(0, 10);
    const pendingToday = pendingConfirmedClosesForDay(
      pendingConfirmedCloses,
      iterationDayKey,
    );
    const pendingTodayPnl = pendingToday.pnl;
    const pendingTodayCount = pendingToday.count;
    const tradesTodayCount =
      (yield* repo.countTradesForDate(iterationDate, dailyPool)) +
      pendingTodayCount;
    // Fail closed (#4): a failed scoped PnL/count/baseline read aborts
    // the entry (the bar rolls back in the caller) — zero is only for a
    // successful read that reports no realized PnL. The iteration-level
    // pre-check (guardLadderIteration) normally catches this BEFORE the
    // bar loop so held-rung stops still execute this iteration (#3/C);
    // this remains the backstop for a read that breaks between the two.
    const todayPnl = (yield* repo.getTodayRealizedPnl(
      iterationDate,
      dailyPool,
    )).plus(pendingTodayPnl);
    const resolvedBaselines = yield* resolveLadderBaselines(options);
    const startOfDayCapitalDec = yield* resolveLadderEntryStartOfDayCapital(
      repo,
      iterationDate,
      iterationDayKey,
      dailyPool,
      resolvedBaselines,
      openingCapitalFallback,
      pendingConfirmedCloses,
      w.capital,
    );
    yield* riskGuard.check({
      isLive: true,
      capital: toNumber(w.capital),
      peakCapital: toNumber(w.peak),
      startOfDayCapital: toNumber(startOfDayCapitalDec),
      // Exact-Decimal daily-loss inputs (review 6314892115 #9): the
      // number mirrors round to 8dp, which turned a pending loss of
      // 1.999999996 on 100 into exactly 2 and tripped the inclusive
      // guard. The Decimal fields compare before any division; the
      // numbers stay as mirrors only.
      startOfDayCapitalDecimal: startOfDayCapitalDec,
      dailyRealizedPnl: toNumber(todayPnl),
      dailyRealizedPnlDecimal: todayPnl,
      tradesTodayCount,
      positionValue: toNumber(
        w.capital.times((options.maxPositionPct ?? 100) / 100).times(0.9999),
      ),
      notionalValue: toNumber(orderQty.times(fillPrice)),
      symbol: options.symbol,
      side,
      leverage,
      productType,
    });
    // Leverage setup runs BEFORE any order submission: its failure is a
    // definite rejection (nothing was sent), so the caller suppresses
    // this entry and still executes held-rung exits (#2).
    yield* setLadderEntryLeverage(
      adapter,
      options,
      productType,
      marginMode,
      leverage,
    );
    // Venue pricing off the LIVE book (2026-09-18: rung levels go stale on
    // 15m signals — probe showed venue 43bps off mark on a stranded sell).
    // Buy at ask, sell at bid, nudged by crossBps for marketability; falls
    // back to rung x cross when the book read fails. Paper ledger keeps
    // fillPrice (theoretical) — spread-only divergence, logged per fill.
    const venuePrice = yield* resolveLiveEntryVenuePrice(
      side,
      fillPrice,
      options,
      gateway,
    );
    // Market-type demo entries (opt-in, testnet-only): thin books leave even
    // crossed limits unfilled so the bar rolls back (clever-cabin-85m).
    // Price is ALWAYS passed: Bybit ignores it on Market (bybit-futures.ts
    // only sets order.price for limit), Bitget requires it even on market
    // (40020 when absent — reference only, fill comes from order detail).
    // Default stays limit. Paper ledger keeps fillPrice either way.
    const useMarket = options.demoLiveMarketEntries === true;
    const placed = yield* adapter
      .placeOrder({
        symbol: options.symbol,
        side,
        type: useMarket ? "market" : "limit",
        productType,
        marginMode,
        leverage,
        size: orderQty,
        price: venuePrice,
        reduceOnly: false,
      })
      .pipe(Effect.result);
    if (placed._tag === "Failure" || placed.success.filledQty === null) {
      const detail =
        placed._tag === "Failure"
          ? (placed.failure.reason ?? String(placed.failure))
          : "fill quantity not reported";
      // A pre-submission rejection (e.g. insufficient margin from the
      // adapter's guard) proves no order filled (#2): mark it definite
      // so the caller suppresses this entry and continues to held-rung
      // exits instead of retrying the same rejection every iteration.
      // Definiteness comes ONLY from the adapter's structured
      // rejectionKind (review 6313160180 #1) — never from error text: a
      // post-ack status lookup can forward text containing "invalid"
      // for an order that may have filled. Post-submit failures and
      // unreported quantities stay ambiguous (rollback path).
      if (
        placed._tag === "Failure" &&
        placed.failure.rejectionKind === "definite-pre-submission"
      ) {
        return yield* Effect.fail(
          new ExchangeError(
            `${DEFINITE_ENTRY_REJECTION_PREFIX}: ladder rung entry rejected before submission (${detail})`,
          ),
        );
      }
      return yield* Effect.fail(
        new ExchangeError(
          `ladder rung fill not confirmed (${detail}) — rolling the bar back`,
        ),
      );
    }
    const confirmed = placed.success;
    if (!confirmed.filledQty.greaterThan(0)) {
      return yield* Effect.fail(
        new ExchangeError(
          `ladder rung fill confirmed empty (0/${orderQty.toString()}) — rolling the bar back`,
        ),
      );
    }
    // Persist the confirmed entry BEFORE attaching venue stops (review
    // 6310696230): a crash during the setTradingStop wait must leave the
    // retained fill durable, so the retry reconciles the bracket and
    // never re-sends the entry order. The persisted rung carries
    // bracketPending (6311103299): cleared ONLY after the venue accepts
    // the bracket below — a crash or attachment failure leaves it set
    // for the restart retry instead of an unprotected open position.
    // Bracket prices are computed from the THEORETICAL fill price once,
    // BEFORE the checkpoint, and persisted with it (review 6311517190
    // #2): a retry resends these exact prices instead of recomputing
    // them from the confirmed venue price after a restart.
    const bracket =
      adapter.setTradingStop !== undefined
        ? liveBracketPrices(fill, fillPrice, options)
        : undefined;
    if (onConfirmedEntry !== undefined) {
      yield* onConfirmedEntry(fill, confirmed, bracket);
    }
    let bracketPending = false;
    const bracketLegs = bracketHasLeg(bracket) ? bracket : undefined;
    if (adapter.setTradingStop !== undefined && bracketLegs !== undefined) {
      const attached = yield* adapter
        .setTradingStop({
          symbol: options.symbol,
          productType,
          marginMode,
          side: fill.side,
          takeProfit: bracketLegMoney(bracketLegs.takeProfit),
          stopLoss: bracketLegMoney(bracketLegs.stopLoss),
        })
        .pipe(Effect.result);
      if (attached._tag === "Failure") {
        // Software exits stay available (review 6311517190 #4): the
        // retained entry stays durable with bracketPending set and its
        // persisted prices; the caller continues to stop evaluation
        // for this and every confirmed rung, blocks further entries,
        // and retries attachment next iteration — never re-sending
        // the entry order.
        bracketPending = true;
        yield* Effect.logWarning(
          `[ladder] venue bracket attachment failed for confirmed rung ${fill.side} ${fill.rungIndex} (entry order ${confirmed.orderId}); fill retained protected by software exits, bracket retry next iteration: ${ladderLiveFailureReason(attached.failure)}`,
        );
        return { fill: confirmed, bracketPending, bracket };
      }
    }
    if (onBracketAttached !== undefined) {
      yield* onBracketAttached(fill, confirmed);
    }
    return { fill: confirmed, bracketPending, bracket };
  });
}

/**
 * Market-close one rung and require the venue to confirm it.
 *
 * A null close fill fails the bar, which rolls the ledger back to
 * "rung still open" — the direction that matches the venue instead of
 * hiding a live position (clever-cabin-u83). A PARTIAL fill used to
 * fail the same way, discarding a real venue fill: the rollback lost
 * it (no ledger entry, no recovery), and the retry compared the
 * remainder fill against the ORIGINAL held quantity, so it could
 * never book (review 6317119584 #1). A partial fill now returns as
 * `partial` so the caller retains it durably (remaining quantity +
 * cumulative evidence) before rolling the bar back; the exact
 * filled-vs-requested comparison stays, so dust exits still cannot
 * book a rung closed.
 */
function executeLadderCloseLive(
  close: LadderCloseEvent,
  w: WorkingState,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
  /**
   * Confirmed held quantity as an exact Decimal (review 6315959838
   * #4): when the matched entry is in this batch it wins over the
   * modeled `close.qty` number — routing a confirmed
   * `0.250000004` through `toNumber` (8dp) sent a 0.25 request whose
   * full fill then misread as a complete close, booking the rung
   * closed with dust still held. The partial-vs-full confirmation
   * below compares against this Decimal, never the rounded request.
   */
  confirmedQty?: Decimal,
): Effect.Effect<
  | { readonly kind: "full"; readonly fill: FuturesOrderFill | null }
  | {
      readonly kind: "partial";
      readonly fill: FuturesOrderFill;
      readonly requestedQty: Decimal;
    },
  ExchangeError | RiskGuardFailure | PaperTradingRepositoryError,
  never
> {
  return Effect.gen(function* () {
    const side: FuturesOrderSide = close.side === "long" ? "sell" : "buy";
    const exitPrice = money(close.exitPrice);
    const closeQty =
      confirmedQty !== undefined && confirmedQty.greaterThan(0)
        ? confirmedQty
        : close.qty !== undefined && close.qty > 0
          ? money(close.qty)
          : ladderRungQty(w.capital, options, exitPrice).qty;
    // Nothing orderable to send: keep the paper model for this rung.
    if (closeQty.lessThanOrEqualTo(0)) return { kind: "full", fill: null };
    const result = yield* adapter
      .closePosition({
        symbol: options.symbol,
        side,
        productType,
        marginMode,
        leverage,
        size: closeQty,
        price: exitPrice,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure") return yield* Effect.fail(result.failure);
    const fill = result.success;
    if (fill === null || !fill.filledQty.greaterThan(0)) {
      return yield* Effect.fail(
        new ExchangeError(
          `ladder close not confirmed for ${close.side} rung ${close.rungIndex}: venue returned no fill for ${closeQty.toString()} — position may still be open, rolling the bar back`,
        ),
      );
    }
    if (fill.filledQty.lessThan(closeQty)) {
      return {
        kind: "partial",
        fill,
        requestedQty: closeQty,
      } as const;
    }
    return { kind: "full", fill } as const;
  });
}
/** Stamp the pending bracket marker (+ exact prices) onto the post-bar
 *  working rung so the booked next state carries it (review 6311517190
 *  #4). No-op unless the attachment failed; a rung the bar already
 *  closed theoretically is gone from `w` — its booked close removes
 *  the marker. */
function stampPendingBracketOnLiveRung(
  w: WorkingState,
  fill: LadderFillEvent,
  outcome: {
    readonly bracketPending: boolean;
    readonly bracket?: LadderLiveBracket;
  },
): void {
  if (!outcome.bracketPending) return;
  const list = fill.side === "long" ? w.longRungs : w.shortRungs;
  const at = list.findIndex((r) => r.rungIndex === fill.rungIndex);
  // Filled rungs only (review 6312368739 A8 fallout): after a same-bar
  // modeled close the side may have RESEEDED an armed rung at this
  // index — stamping the pending bracket onto that new lifetime
  // produces a recovery payload validation rejects (marker on an
  // unfilled rung) and would retry a bracket for a position that
  // never filled.
  if (at >= 0 && list[at]!.filled) {
    list[at] = {
      ...list[at],
      bracketPending: true,
      bracketTakeProfit: outcome.bracket?.takeProfit,
      bracketStopLoss: outcome.bracket?.stopLoss,
    };
  }
}

/** Armed-unfilled clone of a never-sent fill's ORIGINAL rung geometry
 *  (review 6312080197 #2/#5): prefer the PRE-BAR snapshot rung (armed
 *  original step/level), then the post-bar theoretical rung (seeded
 *  this bar), then the level-derived fallback. */
function ladderRestoredArmedRung(
  fill: LadderFillEvent,
  snapshot: WorkingState,
  w: WorkingState,
  options: LadderPaperTradingOptions,
): LadderPaperRungState {
  const fromSnapshot = sideRungs(snapshot, fill.side).find(
    (r) => r.rungIndex === fill.rungIndex,
  );
  const fromPostBar = sideRungs(w, fill.side).find(
    (r) => r.rungIndex === fill.rungIndex,
  );
  const source = fromSnapshot ?? fromPostBar;
  if (source === undefined) return ladderRestoredUnfilledRung(fill, options);
  return {
    ...source,
    filled: false,
    entryPrice: 0,
    entryBar: 0,
    entryTimestamp: 0,
    filledQty: undefined,
    filledQtyExact: undefined,
    remainingQtyExact: undefined,
    partialExitQtyExact: undefined,
    partialExitComponentExact: undefined,
    partialExitFeeExact: undefined,
    partialCloseOrderId: undefined,
    partialCloseOrderQtyExact: undefined,
    partialCloseOrderNotionalExact: undefined,
    partialCloseOrderFeeExact: undefined,
    partialCloseTriggerTimestamp: undefined,
    partialCloseReason: undefined,
    partialClosePauseEligible: undefined,
    entryFillSource: undefined,
    entryOrderId: undefined,
    entryFee: undefined,
    bracketPending: undefined,
    bracketTakeProfit: undefined,
    bracketStopLoss: undefined,
    positionFraction: undefined,
  };
}

/** Unfilled rung geometry restored for a never-sent fill (review
 *  6311806578 #2): seeded shape (entryPrice 0), step approximated from
 *  the level like the other geometry fallbacks. */
function ladderRestoredUnfilledRung(
  fill: LadderFillEvent,
  options: LadderPaperTradingOptions,
): LadderPaperRungState {
  return {
    rungIndex: fill.rungIndex,
    side: fill.side,
    level: fill.level,
    step: fill.step ?? fill.level * (options.gridStepPct / 100),
    filled: false,
    entryPrice: 0,
    entryBar: 0,
    entryTimestamp: 0,
  };
}

/** Restoration geometry for EVERY unsent fill (review 6312080197
 *  #2/#5): armed clones from the pre-bar snapshot (original
 *  step/level) plus each affected side's original base — snapshot
 *  base, else post-bar base, else derived from the restored rung. */
interface UnsentRestoreGeometry {
  readonly excludedRungs: LadderPaperRungState[];
  readonly excludedSideBases: LadderExcludedSideBases;
  readonly excludedFillLifetimes: LadderExcludedFillLifetime[];
}

function unsentRestoreGeometry(
  unsentFills: readonly LadderFillEvent[],
  snapshot: WorkingState,
  w: WorkingState,
  options: LadderPaperTradingOptions,
): UnsentRestoreGeometry {
  const excludedRungs = unsentFills.map((fill) =>
    ladderRestoredArmedRung(fill, snapshot, w, options),
  );
  const excludedFillLifetimes = unsentFills.map((fill) => ({
    side: fill.side,
    rungIndex: fill.rungIndex,
    entryTimestamp: fill.entryTimestamp,
  }));
  const excludedSideBases: LadderExcludedSideBases = {};
  for (const side of ["long", "short"] as const) {
    if (!unsentFills.some((fill) => fill.side === side)) continue;
    const restored = excludedRungs.find((r) => r.side === side);
    const derived =
      restored !== undefined
        ? side === "long"
          ? restored.level + restored.rungIndex * restored.step
          : restored.level - restored.rungIndex * restored.step
        : 0;
    const base =
      sideBase(snapshot, side) > 0
        ? sideBase(snapshot, side)
        : sideBase(w, side) > 0
          ? sideBase(w, side)
          : derived;
    if (base > 0) excludedSideBases[side] = base;
  }
  return { excludedRungs, excludedSideBases, excludedFillLifetimes };
}

/** Rung-lifetime identity (review 6312368739 #2): side+index alone
 *  collides when a catch-up batch closes an OLD long:1 on bar 1 and
 *  seeds/fills a NEW long:1 on bar 2 — the new fill's unsent key must
 *  never suppress the old position's venue exit. A fill and a close
 *  share a lifetime iff side+index match AND (the fill carries its
 *  bar timestamp) its entryTimestamp equals the close's. Fills
 *  without a timestamp (legacy/test fixtures) fall back to the old
 *  side+index match. */
function fillMatchesCloseLifetime(
  fill: LadderFillEvent,
  close: LadderCloseEvent,
): boolean {
  if (fill.side !== close.side || fill.rungIndex !== close.rungIndex) {
    return false;
  }
  if (fill.entryTimestamp === undefined) return true;
  return fill.entryTimestamp === close.entryTimestamp;
}

/** Rung-lifetime identity for a persisted/working rung vs a close
 *  (review 6312860851 #4): side+index alone collides when a catch-up
 *  batch closes an OLD rung and a NEW fill reseeds the same slot — the
 *  old exit's recovery bookkeeping must never remove the replacement.
 *  Order identity wins when both sides carry it; otherwise the
 *  entry-timestamp clock decides; legacy rungs with neither fall back
 *  to the index match. */
function rungMatchesCloseLifetime(
  rung: LadderPaperRungState,
  close: Pick<
    LadderCloseEvent,
    "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
  >,
): boolean {
  if (rung.side !== close.side || rung.rungIndex !== close.rungIndex) {
    return false;
  }
  if (close.entryOrderId !== undefined && rung.entryOrderId !== undefined) {
    return rung.entryOrderId === close.entryOrderId;
  }
  if (close.entryTimestamp > 0 && rung.entryTimestamp > 0) {
    return rung.entryTimestamp === close.entryTimestamp;
  }
  return true;
}

function entryMatchesCloseLifetime(
  entry: LadderLiveEntry,
  close: LadderCloseEvent,
): boolean {
  if (entry.side !== close.side || entry.rungIndex !== close.rungIndex) {
    return false;
  }
  if (close.entryOrderId !== undefined) {
    return entry.fill.orderId === close.entryOrderId;
  }
  if (entry.entryTimestamp === undefined) return true;
  return entry.entryTimestamp === close.entryTimestamp;
}

/** Close indexes whose rung was never sent (review 6312080197 #3):
 *  knowable before the close loop so incremental recovery can skip
 *  them exactly like final booking does. Matched by rung LIFETIME
 *  (#2), never by side+index alone. */
function upfrontExcludedCloseIndexes(
  closes: readonly LadderCloseEvent[],
  unsentFills: readonly LadderFillEvent[],
): number[] {
  const indexes: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (
      unsentFills.some((fill) => fillMatchesCloseLifetime(fill, closes[i]!))
    ) {
      indexes.push(i);
    }
  }
  return indexes;
}

/** Money for a bracket leg, undefined when the leg is omitted. */
function bracketLegMoney(
  value: number | undefined,
): ReturnType<typeof money> | undefined {
  return value === undefined ? undefined : money(value);
}

/** True when a generated/persisted bracket carries at least one leg
 *  worth sending to the venue (review 6312080197 #4). */
function bracketHasLeg(bracket: LadderLiveBracket | undefined): boolean {
  return (
    bracket !== undefined &&
    (bracket.takeProfit !== undefined || bracket.stopLoss !== undefined)
  );
}

/**
 * Reconcile the ORIGINAL partial-close order before any replacement
 * close is submitted (review 6319523445 #2). Bybit limit closes are
 * GTC and the adapter poll can return a positive fill while the order
 * is still PartiallyFilled: without this step the persisted remainder
 * could be re-submitted while the original order still rests, and the
 * new order (sized against the whole same-side venue position) could
 * fill against a SIBLING rung and book against this one.
 *
 * Returns the quantity the original order filled BEYOND the snapshot
 * taken at partial-checkpoint time (delta qty/notional/fee from its
 * final cumulative totals), or null when no order is outstanding, the
 * adapter settles orders synchronously (no lookup), or a TERMINAL
 * lookup proves zero additional fill. A resting order is cancelled
 * first and re-fetched so the delta is its FINAL cumulative fill;
 * anything still resting after that (or a lookup failure) fails the
 * close step, holding the bar — a replacement is never submitted
 * while the original order may still fill. A missing lookup result
 * is NOT terminal evidence (review 6320349617 #3): realtime/history
 * can lag a fill or cancellation, so "no record" also fails closed
 * and keeps the known order pending — only a terminal status (or a
 * cancel-confirmed final fetch) proves the cumulative fill a
 * replacement would be sized from. The delta is recomputable from
 * the venue on every retry (the order is terminal by then), so a
 * later failure in this attempt loses nothing.
 */
function reconcileOutstandingPartialClose(
  close: LadderCloseEvent,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
): Effect.Effect<LadderReconciledPartialDelta | null, ExchangeError, never> {
  return Effect.gen(function* () {
    if (close.partialCloseOrderId === undefined) return null;
    if (adapter.getOrder === undefined) return null;
    const orderId = close.partialCloseOrderId;
    const lookup = { symbol: options.symbol, orderId, productType };
    const snapshotQty =
      ladderExactQtyDecimal(close.partialCloseOrderQtyExact) ?? money(0);
    const snapshotNotional = ladderSignedDecimalOrZero(
      close.partialCloseOrderNotionalExact,
    );
    const snapshotFee = ladderSignedDecimalOrZero(
      close.partialCloseOrderFeeExact,
    );
    const fail = (detail: string) =>
      Effect.fail(
        new ExchangeError(
          `ladder close for ${close.side} rung ${close.rungIndex}: outstanding close order ${orderId} ${detail} — replacement close not submitted`,
        ),
      );
    let status: FuturesOrderStatus | null = yield* adapter
      .getOrder(lookup)
      .pipe(Effect.result)
      .pipe(
        Effect.flatMap((r) =>
          r._tag === "Success"
            ? Effect.succeed(r.success)
            : fail(`lookup failed (${ladderLiveFailureReason(r.failure)})`),
        ),
      );
    if (status !== null && status.resting) {
      if (adapter.cancelOrder === undefined) {
        return yield* fail(
          `still working (status=${status.status}) and this adapter cannot cancel it`,
        );
      }
      yield* adapter.cancelOrder(lookup).pipe(
        Effect.result,
        Effect.flatMap((r) =>
          r._tag === "Success"
            ? Effect.void
            : Effect.logWarning(
                `[ladder] cancel of outstanding close order ${orderId} failed (${ladderLiveFailureReason(r.failure)}); re-fetching its final state before any replacement close`,
              ),
        ),
      );
      status = yield* adapter
        .getOrder(lookup)
        .pipe(Effect.result)
        .pipe(
          Effect.flatMap((r) =>
            r._tag === "Success"
              ? Effect.succeed(r.success)
              : fail(
                  `post-cancel lookup failed (${ladderLiveFailureReason(r.failure)})`,
                ),
          ),
        );
      if (status !== null && status.resting) {
        return yield* fail(
          `still working after cancel attempt (status=${status.status})`,
        );
      }
    }
    if (status === null) {
      // No record in realtime + history is inconclusive, NOT zero
      // additional fill (review 6320349617 #3): venue lookups lag
      // fills and cancellations, so the known order may have filled
      // its remainder after the checkpoint. Keep it pending — hold
      // the bar and submit nothing until a terminal status (or a
      // cancel-confirmed final fetch) proves the cumulative fill.
      return yield* fail(
        `lookup returned no record, so its cumulative fill is unproven (realtime/history lag can hide a late fill)`,
      );
    }
    const cumNotional = status.filledPrice.times(status.filledQty);
    const deltaQty = status.filledQty.minus(snapshotQty);
    const deltaNotional = cumNotional.minus(snapshotNotional);
    const deltaFee = status.fee.minus(snapshotFee);
    if (
      deltaQty.lessThan(0) ||
      deltaNotional.lessThan(0) ||
      deltaFee.lessThan(0)
    ) {
      return yield* fail(
        `reconciled cumulative fill (qty=${status.filledQty.toString()} notional=${cumNotional.toString()} fee=${status.fee.toString()}) is behind its checkpoint snapshot (qty=${snapshotQty.toString()} notional=${snapshotNotional.toString()} fee=${snapshotFee.toString()})`,
      );
    }
    if (deltaQty.isZero()) return null;
    return {
      qty: deltaQty,
      notional: deltaNotional,
      fee: deltaFee,
      timestamp: status.timestamp,
    };
  });
}

/**
 * Combine a reconciled delta from the original close order with this
 * attempt's own fill into the single fill the booking paths consume
 * (prior partial evidence + this fill = cumulative). Prices combine
 * through total notional so component/PnL stay exact-Decimal.
 */
function combineReconciledFill(
  delta: LadderReconciledPartialDelta,
  deltaTimestamp: Date | undefined,
  fill: FuturesOrderFill,
  side: FuturesOrderSide,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  symbol: string,
  leverage: number,
): FuturesOrderFill {
  const totalQty = delta.qty.plus(fill.filledQty);
  const totalNotional = delta.notional.plus(
    fill.filledPrice.times(fill.filledQty),
  );
  return {
    orderId: fill.orderId,
    clientOid: fill.clientOid,
    symbol,
    side,
    productType,
    marginMode,
    filledQty: totalQty,
    filledPrice: totalQty.greaterThan(0)
      ? totalNotional.div(totalQty)
      : fill.filledPrice,
    fee: delta.fee.plus(fill.fee),
    timestamp: fill.timestamp ?? deltaTimestamp ?? new Date(),
    leverage,
  };
}

/** Cumulative partial-exit fields to persist for one confirmed
 *  partial fill (review 6319523445 #2): prior evidence plus any
 *  reconciled original-order delta plus this fill, with THIS fill's
 *  order snapshot as the new outstanding order. `requestedQty` is
 *  this attempt's exact requested quantity (already delta-adjusted
 *  by the close step), so the remainder stays exact. */
function ladderPartialFieldsAfterFill(
  close: LadderCloseEvent,
  rung: LadderPaperRungState,
  entryPrice: Decimal,
  fill: FuturesOrderFill,
  requestedQty: Decimal,
  reconciledDelta: LadderReconciledPartialDelta | undefined,
) {
  const prior = ladderPriorPartialEvidence(rung);
  const deltaQty = reconciledDelta?.qty ?? money(0);
  const deltaComponent =
    reconciledDelta === undefined
      ? money(0)
      : (close.side === "long"
          ? reconciledDelta.notional.minus(
              entryPrice.times(reconciledDelta.qty),
            )
          : entryPrice
              .times(reconciledDelta.qty)
              .minus(reconciledDelta.notional)
        ).minus(reconciledDelta.fee);
  const priceDelta =
    close.side === "long"
      ? fill.filledPrice.minus(entryPrice)
      : entryPrice.minus(fill.filledPrice);
  const componentNow = priceDelta.times(fill.filledQty).minus(fill.fee);
  return {
    remainingQtyExact: requestedQty.minus(fill.filledQty).toString(),
    partialExitQtyExact: prior.qty
      .plus(deltaQty)
      .plus(fill.filledQty)
      .toString(),
    partialExitComponentExact: prior.component
      .plus(deltaComponent)
      .plus(componentNow)
      .toString(),
    partialExitFeeExact: prior.fee
      .plus(reconciledDelta?.fee ?? money(0))
      .plus(fill.fee)
      .toString(),
    partialCloseOrderId: fill.orderId,
    partialCloseOrderQtyExact: fill.filledQty.toString(),
    partialCloseOrderNotionalExact: fill.filledPrice
      .times(fill.filledQty)
      .toString(),
    partialCloseOrderFeeExact: fill.fee.toString(),
    // This order's own triggering candle (review 6319523445 #2):
    // the modeled close's candle timestamp, persisted with the
    // order snapshot so standalone reconciliation stamps the
    // synthetic close with it instead of the oldest pending marker.
    partialCloseTriggerTimestamp: close.closedTimestamp,
    // Original reason + pause eligibility (review 6322651496 #2):
    // THIS fill's order was triggered by `close`, so it snapshots
    // close.reason and the close's stamped pause eligibility — a
    // later completion (proactive or synthetic) reuses both instead
    // of restating every completion as a pausing stop.
    partialCloseReason: close.reason,
    partialClosePauseEligible: close.pauseAfterLoss === true,
  };
}

/** Synthetic fill for the reconciled delta of the original close
 *  order (review 6319523445 #2): quantity/fee are the delta past the
 *  checkpoint snapshot, price its average. */
function ladderDeltaFill(
  close: LadderCloseEvent,
  delta: LadderReconciledPartialDelta,
  options: LadderPaperTradingOptions,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
): FuturesOrderFill {
  return {
    orderId: close.partialCloseOrderId ?? "",
    symbol: options.symbol,
    side: close.side === "long" ? "sell" : "buy",
    productType,
    marginMode,
    filledQty: delta.qty,
    filledPrice: delta.qty.greaterThan(0)
      ? delta.notional.div(delta.qty)
      : money(close.exitPrice),
    fee: delta.fee,
    timestamp: delta.timestamp ?? new Date(),
    leverage,
  };
}

/** How a close step proceeds after reconciliation (review
 *  6319523445 #2): submit the (possibly adjusted) remainder, book
 *  the delta alone when it covers the remainder, or fail closed. */
type LadderReconciledClosePlan =
  | {
      readonly kind: "proceed";
      readonly requestQty: Decimal | undefined;
      readonly delta: LadderReconciledPartialDelta | null;
      readonly deltaFill: FuturesOrderFill | null;
    }
  | { readonly kind: "complete"; readonly fill: FuturesOrderFill }
  | { readonly kind: "fail"; readonly reason: string };

function ladderReconciledClosePlan(
  close: LadderCloseEvent,
  confirmedQty: Decimal | undefined,
  delta: LadderReconciledPartialDelta | null,
  options: LadderPaperTradingOptions,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
): LadderReconciledClosePlan {
  if (delta === null) {
    return {
      kind: "proceed",
      requestQty: confirmedQty,
      delta,
      deltaFill: null,
    };
  }
  const deltaFill = ladderDeltaFill(
    close,
    delta,
    options,
    productType,
    marginMode,
    leverage,
  );
  const heldRemaining =
    confirmedQty !== undefined && confirmedQty.greaterThan(0)
      ? confirmedQty
      : close.qty !== undefined && close.qty > 0
        ? money(close.qty)
        : undefined;
  if (heldRemaining === undefined) {
    return {
      kind: "fail",
      reason: `ladder close for ${close.side} rung ${close.rungIndex}: reconciled original-order delta ${delta.qty.toString()} but the held remainder is unknown — replacement close not submitted`,
    };
  }
  const adjustedRemaining = heldRemaining.minus(delta.qty);
  if (adjustedRemaining.lessThan(0)) {
    return {
      kind: "fail",
      reason: `ladder close for ${close.side} rung ${close.rungIndex}: original close order ${close.partialCloseOrderId} reconciled ${delta.qty.toString()} beyond the persisted remainder ${heldRemaining.toString()} — replacement close not submitted, manual reconciliation required`,
    };
  }
  if (adjustedRemaining.isZero()) return { kind: "complete", fill: deltaFill };
  return { kind: "proceed", requestQty: adjustedRemaining, delta, deltaFill };
}

/** This attempt's fill with any reconciled delta folded in (review
 *  6319523445 #2), or the delta fill alone when the venue returned
 *  no new fill. */
function ladderFillWithDelta(
  close: LadderCloseEvent,
  delta: LadderReconciledPartialDelta | null,
  deltaFill: FuturesOrderFill | null,
  fill: FuturesOrderFill | null,
  options: LadderPaperTradingOptions,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
): FuturesOrderFill | null {
  if (delta === null) return fill;
  if (fill !== null) {
    return combineReconciledFill(
      delta,
      delta.timestamp,
      fill,
      close.side === "long" ? "sell" : "buy",
      productType,
      marginMode,
      options.symbol,
      leverage,
    );
  }
  return deltaFill;
}

/** Completeness of a persisted partial-close order snapshot
 *  (review 6322993542 #2): the writer
 *  (ladderPartialFieldsAfterFill) always stamps BOTH the reason and
 *  pause eligibility with any outstanding order it persists, and
 *  the merge base persisted no partial orders — so an outstanding
 *  order ID with either field missing is an incomplete snapshot
 *  that must stay pending for reconciliation, never book as an
 *  invented stop. Rungs with no outstanding order are valid
 *  without the stamp. */
function ladderPartialOrderMetaComplete(owner: {
  readonly partialCloseOrderId?: string;
  readonly partialCloseReason?: LadderPaperRungState["partialCloseReason"];
  readonly partialClosePauseEligible?: boolean;
}): boolean {
  return (
    owner.partialCloseOrderId === undefined ||
    (owner.partialCloseReason !== undefined &&
      owner.partialClosePauseEligible !== undefined)
  );
}

/** Synthetic close event for a persisted partial rung (review
 *  6320349617 #5): carries the rung's partial-exit evidence and
 *  outstanding-order snapshot exactly as a modeled close would, sized
 *  to the held remainder. `capitalBeforeModel` is the modeled capital
 *  chain value at the insertion point and the modeled PnL is zero
 *  (capitalAfter == capitalBefore): the rung was NOT modeled closed,
 *  so final live reconciliation must add the confirmed delta PnL on
 *  top of the modeled capital, never restate a modeled amount.
 *  Returns undefined for an incomplete outstanding-order snapshot
 *  (review 6322993542 #2) — callers hold the rung pending instead
 *  of booking an invented stop. */
function ladderCloseFromPartialRung(
  rung: LadderPaperRungState,
  options: LadderPaperTradingOptions,
  closedTimestamp: number,
  capitalBeforeModel: Decimal,
  exitPrice: number,
  remainingQty: Decimal,
): LadderCloseEvent | undefined {
  if (!ladderPartialOrderMetaComplete(rung)) return undefined;
  return {
    rungIndex: rung.rungIndex,
    side: rung.side,
    entryPrice: rung.entryPrice,
    exitPrice,
    // Original exit reason (review 6322651496 #2): the outstanding
    // order's own trigger reason from the rung snapshot. The stop
    // default below is reachable only for a rung with NO
    // outstanding order (meta-incomplete snapshots returned above).
    reason: rung.partialCloseReason ?? "stop",
    capitalBefore: capitalBeforeModel.toString(),
    capitalAfter: capitalBeforeModel.toString(),
    pnl: "0",
    pnlPct: "0",
    entryTimestamp: rung.entryTimestamp,
    closedTimestamp,
    qty: toNumber(remainingQty),
    qtyExact: remainingQty.toString(),
    partialExitQtyExact: rung.partialExitQtyExact,
    partialExitComponentExact: rung.partialExitComponentExact,
    partialExitFeeExact: rung.partialExitFeeExact,
    partialCloseOrderId: rung.partialCloseOrderId,
    partialCloseOrderQtyExact: rung.partialCloseOrderQtyExact,
    partialCloseOrderNotionalExact: rung.partialCloseOrderNotionalExact,
    partialCloseOrderFeeExact: rung.partialCloseOrderFeeExact,
    partialCloseTriggerTimestamp: rung.partialCloseTriggerTimestamp,
    partialCloseReason: rung.partialCloseReason,
    partialClosePauseEligible: rung.partialClosePauseEligible,
    entryFee: rung.entryFee,
    entryOrderId: rung.entryOrderId,
    positionFraction: rungPositionFraction(rung, options),
    // Pause stamp only when the original exit was pause-eligible
    // (review 6322651496 #2); the eligible default is reachable
    // only for a rung with NO outstanding order (see the guard).
    pauseAfterLoss: rung.partialClosePauseEligible ?? true,
  };
}

/** Held remainder of a partially exited rung (review 6320349617 #5):
 *  the persisted remainder text, or the original held quantity minus
 *  the already-exited partial quantity for legacy rows. */
function ladderPartialRemainingQty(
  rung: LadderPaperRungState,
): Decimal | undefined {
  const remaining = ladderExactQtyDecimal(rung.remainingQtyExact);
  if (remaining !== undefined) return remaining;
  const filledQty = ladderExactQtyDecimal(rung.filledQtyExact);
  const priorQty = ladderPriorPartialEvidence(rung).qty;
  return filledQty !== undefined && filledQty.greaterThan(priorQty)
    ? filledQty.minus(priorQty)
    : undefined;
}

/** Modeled-close branch of reconcileStandalonePartialRung (review
 *  6321197021 #2): reconcile the rung's outstanding order ONCE here
 *  and carry the evidence onto the modeled close, so its close step
 *  books (or completes with no replacement) without a second
 *  lookup, and so an entries-blocked re-model can replay the same
 *  outcome if this sourced modeled close disappears there. The
 *  working rung is NOT folded/removed here — the model already
 *  closed it; inconclusive, beyond-remainder, and undatable
 *  completions go pending exactly as pre-sort resolution would
 *  settle them, plus a hold note feeding the re-model gate
 *  (review 6321197021 #3). */
function reconcileModeledStandaloneRung(
  rung: LadderPaperRungState,
  modeledClose: LadderCloseEvent,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
): Effect.Effect<
  {
    readonly holdNote?: string;
    readonly terminalKind?: "fold" | "complete" | "clear" | "pending";
    readonly terminalDelta?: LadderReconciledPartialDelta | null;
    readonly terminalReason?: string;
  },
  never,
  never
> {
  return Effect.gen(function* () {
    const pending = (reason: string) => ({
      holdNote: `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} could not be reconciled before its candle commits (${reason}); modeled close held pending with pending marker and cursor unchanged, no replacement submitted`,
      terminalKind: "pending" as const,
      terminalReason: reason,
    });
    const reconciled = yield* reconcileOutstandingPartialClose(
      modeledClose,
      options,
      adapter,
      productType,
    ).pipe(Effect.result);
    if (reconciled._tag === "Failure") {
      const reason = ladderLiveFailureReason(reconciled.failure);
      modeledClose.carriedReconcileFailure = reason;
      return pending(reason);
    }
    const delta = reconciled.success;
    if (delta === null) {
      modeledClose.carriedReconciledDelta = null;
      return { terminalKind: "clear" as const, terminalDelta: null };
    }
    const held =
      ladderExactQtyDecimal(modeledClose.qtyExact) ??
      ladderPartialRemainingQty(rung);
    if (held === undefined) {
      const reason = `ladder close for ${rung.side} rung ${rung.rungIndex}: reconciled original-order delta ${delta.qty.toString()} but the held remainder is unknown — replacement close not submitted`;
      modeledClose.carriedReconcileFailure = reason;
      return pending(reason);
    }
    if (delta.qty.greaterThan(held)) {
      const reason = `ladder close for ${rung.side} rung ${rung.rungIndex}: original close order ${rung.partialCloseOrderId} reconciled ${delta.qty.toString()} beyond the persisted remainder ${held.toString()} — replacement close not submitted, manual reconciliation required`;
      modeledClose.carriedReconcileFailure = reason;
      return pending(reason);
    }
    if (delta.qty.equals(held)) {
      if (!isRepresentableEpochMs(modeledClose.partialCloseTriggerTimestamp)) {
        const reason = `ladder close for ${rung.side} rung ${rung.rungIndex}: original close order ${rung.partialCloseOrderId} completed the exit but its trigger timestamp is missing or not a representable date — close held pending for reconciliation, no replacement submitted`;
        modeledClose.carriedReconcileFailure = reason;
        return pending(reason);
      }
      modeledClose.carriedReconciledDelta = delta;
      return { terminalKind: "complete" as const, terminalDelta: delta };
    }
    modeledClose.carriedReconciledDelta = delta;
    return { terminalKind: "fold" as const, terminalDelta: delta };
  });
}

/** Pending outcome for an incomplete outstanding-order snapshot
 *  (review 6322993542 #2, extracted for complexity): the writer
 *  stamps reason + pause eligibility with every outstanding order,
 *  so a missing field means this snapshot can never book as the
 *  original exit — hold pending for reconciliation, in both the
 *  modeled-close and standalone branches, rather than defaulting
 *  to stop/pause-eligible. Undefined when the snapshot is complete. */
function incompletePartialMetaOutcome(
  rung: LadderPaperRungState,
  modeledClose: LadderCloseEvent | undefined,
):
  | {
      readonly holdNote: string;
      readonly terminalKind: "pending";
      readonly terminalReason: string;
    }
  | undefined {
  if (ladderPartialOrderMetaComplete(rung)) return undefined;
  const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} has incomplete partial-close metadata (partialCloseReason/partialClosePauseEligible) in persisted state — rung held pending for reconciliation with pending marker and cursor unchanged, no replacement submitted`;
  if (modeledClose !== undefined) {
    modeledClose.carriedReconcileFailure = holdNote;
  }
  return {
    holdNote,
    terminalKind: "pending" as const,
    terminalReason: holdNote,
  };
}

/** One rung of reconcileStandaloneOutstandingPartials (extracted for
 *  complexity): reconciles/folds/books this rung's outstanding order
 *  as documented there, or returns the hold note that blocks commit. */
function reconcileStandalonePartialRung(
  rung: LadderPaperRungState,
  options: LadderPaperTradingOptions,
  w: WorkingState,
  snapshot: WorkingState,
  closes: LadderCloseEvent[],
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
): Effect.Effect<
  {
    readonly holdNote?: string;
    readonly terminalKind?: "fold" | "complete" | "clear" | "pending";
    readonly terminalDelta?: LadderReconciledPartialDelta | null;
    readonly terminalReason?: string;
  },
  never,
  never
> {
  return Effect.gen(function* () {
    // A modeled close for this lifetime reconciles HERE, in every
    // model pass (review 6321197021 #2): the verified evidence is
    // carried onto the modeled close for its close step (the one
    // lookup, reused by pre-sort resolution), and the outcome is
    // recorded so an entries-blocked re-model can replay it — onto
    // a modeled close if one survives, or as a fold/synthetic if
    // the modeled close disappears there. Skipping on modeled-close
    // presence alone lost exactly that disappearing-close case.
    const modeledClose = closes.find((c) => rungMatchesCloseLifetime(rung, c));
    const incompleteMeta = incompletePartialMetaOutcome(rung, modeledClose);
    if (incompleteMeta !== undefined) return incompleteMeta;
    if (modeledClose !== undefined) {
      return yield* reconcileModeledStandaloneRung(
        rung,
        modeledClose,
        options,
        adapter,
        productType,
      );
    }
    // The retained order's OWN trigger stamp is the only date this
    // close may book on (reviews 6320924732 #1/#5/#6): a missing or
    // unrepresentable stamp stays pending for reconciliation —
    // never borrow the shared pending-marker set's oldest entry or
    // another order's candle, which can land on the wrong UTC day.
    // Rungs with no outstanding order never reach this loop.
    if (!isRepresentableEpochMs(rung.partialCloseTriggerTimestamp)) {
      const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} has no valid trigger timestamp in persisted state — rung held pending for reconciliation with pending marker and cursor unchanged`;
      return {
        holdNote,
        terminalKind: "pending" as const,
        terminalReason: holdNote,
      };
    }
    const remaining = ladderPartialRemainingQty(rung);
    if (remaining === undefined) {
      const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} has no usable held remainder in persisted state — rung held unbooked with pending marker and cursor unchanged, manual reconciliation required if this persists`;
      return {
        holdNote,
        terminalKind: "pending" as const,
        terminalReason: holdNote,
      };
    }
    // This order's OWN triggering candle (review 6319523445 #2),
    // validated representable above (review 6320924732 #5/#6).
    const syntheticClosedTimestamp = rung.partialCloseTriggerTimestamp;
    // Non-null: the incomplete-meta gate above already returned
    // pending for every snapshot ladderCloseFromPartialRung
    // refuses (review 6322993542 #2).
    const probe = ladderCloseFromPartialRung(
      rung,
      options,
      syntheticClosedTimestamp,
      snapshot.capital,
      rung.entryPrice,
      remaining,
    )!;
    const reconciled = yield* reconcileOutstandingPartialClose(
      probe,
      options,
      adapter,
      productType,
    ).pipe(Effect.result);
    if (reconciled._tag === "Failure") {
      const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} could not be reconciled before its candle commits (${ladderLiveFailureReason(reconciled.failure)}); rung held unbooked with pending marker and cursor unchanged`;
      return {
        holdNote,
        terminalKind: "pending" as const,
        terminalReason: holdNote,
      };
    }
    const delta = reconciled.success;
    if (delta !== null && delta.qty.greaterThan(remaining)) {
      const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} reconciled ${delta.qty.toString()} beyond the persisted remainder ${remaining.toString()} — rung held unbooked with pending marker and cursor unchanged, manual reconciliation required`;
      return {
        holdNote,
        terminalKind: "pending" as const,
        terminalReason: holdNote,
      };
    }
    const wList = sideRungs(w, rung.side);
    const wAt = wList.findIndex((r) => rungMatchesCloseLifetime(r, probe));
    if (wAt < 0 || !wList[wAt]!.filled) {
      const holdNote = `outstanding partial close order ${rung.partialCloseOrderId} for ${rung.side} rung ${rung.rungIndex} has no held rung left in the modeled state to reconcile onto — rung held unbooked with pending marker and cursor unchanged`;
      return {
        holdNote,
        terminalKind: "pending" as const,
        terminalReason: holdNote,
      };
    }
    const clearOrderHandle = {
      partialCloseOrderId: undefined,
      partialCloseOrderQtyExact: undefined,
      partialCloseOrderNotionalExact: undefined,
      partialCloseOrderFeeExact: undefined,
      partialCloseTriggerTimestamp: undefined,
      partialCloseReason: undefined,
      partialClosePauseEligible: undefined,
    };
    if (delta === null || delta.qty.isZero()) {
      wList[wAt] = { ...wList[wAt]!, ...clearOrderHandle };
      return { terminalKind: "clear" as const, terminalDelta: null };
    }
    if (delta.qty.lessThan(remaining)) {
      const entryPrice = money(rung.entryPrice);
      const deltaComponent = (
        rung.side === "long"
          ? delta.notional.minus(entryPrice.times(delta.qty))
          : entryPrice.times(delta.qty).minus(delta.notional)
      ).minus(delta.fee);
      const prior = ladderPriorPartialEvidence(rung);
      wList[wAt] = {
        ...wList[wAt]!,
        remainingQtyExact: remaining.minus(delta.qty).toString(),
        partialExitQtyExact: prior.qty.plus(delta.qty).toString(),
        partialExitComponentExact: prior.component
          .plus(deltaComponent)
          .toString(),
        partialExitFeeExact: prior.fee.plus(delta.fee).toString(),
        ...clearOrderHandle,
      };
      return { terminalKind: "fold" as const, terminalDelta: delta };
    }
    // The original order filled the whole remainder: book it as a
    // synthetic close through the ordinary completion path. The
    // verified terminal delta rides ON the synthetic close
    // (review 6320924732 #2), so the close step completes via the
    // confirmed-exit checkpoint callback with NO replacement order
    // and NO second lookup of the same terminal order.
    const closedTimestamp = syntheticClosedTimestamp;
    const insertIndex = closes.findIndex(
      (c) => c.closedTimestamp > closedTimestamp,
    );
    const at = insertIndex < 0 ? closes.length : insertIndex;
    const chainBefore =
      at > 0
        ? money(closes[at - 1]!.capitalAfter)
        : closes.length > 0
          ? money(closes[0]!.capitalBefore)
          : snapshot.capital;
    const weightedExit = ladderWeightedExitPrice(
      rung.side,
      money(rung.entryPrice),
      ladderPriorPartialEvidence(rung),
      delta.qty,
      delta.qty.greaterThan(0)
        ? delta.notional.div(delta.qty)
        : money(rung.entryPrice),
    );
    // Non-null: same incomplete-meta gate as the probe above.
    const syntheticBase = ladderCloseFromPartialRung(
      rung,
      options,
      closedTimestamp,
      chainBefore,
      toNumber(weightedExit),
      remaining,
    )!;
    const synthetic = {
      ...syntheticBase,
      carriedReconciledDelta: delta,
    };
    wList.splice(wAt, 1);
    closes.splice(at, 0, synthetic);
    return { terminalKind: "complete" as const, terminalDelta: delta };
  });
}

/** Reconcile outstanding partial-close orders that NO modeled close
 *  covers this iteration (review 6320349617 #5): when a sibling rung's
 *  close books first, the side stop recalculates from the remaining
 *  rungs and the pending candle can miss the new boundary — no close
 *  event is emitted for the partially closed rung, and the commit
 *  below would clear its exit-only marker while the venue order
 *  rests or fills unreconciled. Runs after modeling and BEFORE the
 *  live executor / commit, for every snapshot rung still naming an
 *  outstanding close order:
 *
 *  - lookup failure / no-record / still-resting: hold note for
 *    THAT rung — its candle must not commit and no replacement is
 *    submitted for it (the remainder exit decision stays with the
 *    modeled stop, unchanged), but other rungs still reconcile and
 *    independent modeled closes still dispatch in the caller
 *    (review 6319523445 additional);
 *  - terminal zero delta: the order is proven done at its checkpoint
 *    snapshot; clear its handle from the working rung and commit
 *    normally (the remainder stays held for a future modeled stop);
 *  - terminal partial delta: fold it into the working rung's
 *    cumulative partial evidence (remainder reduced, order handle
 *    cleared) and commit normally, submitting nothing;
 *  - terminal delta covering the whole remainder: the original
 *    order itself closed the rung — remove it from the working
 *    state and insert a synthetic close (zero modeled PnL, see
 *    ladderCloseFromPartialRung) at its candle's chronological
 *    position so the live executor books it cumulatively through
 *    the ordinary close-step completion path, with no replacement
 *    order submitted. (The synthetic reason is `stop`: the
 *    standalone path arises from side-stop recalculation after a
 *    sibling booking; a per-rung target partial re-triggers on the
 *    same candle and reconciles inside its modeled close instead.)
 *
 *  Folds ride only the in-memory working state: a later failure this
 *  iteration rolls back to the pre-bar snapshot and the next sweep
 *  recomputes the same terminal delta from the venue. Returns hold
 *  notes instead of failing so the caller can hold unbooked without
 *  persisting the unresolved rung (independent confirmed exits are
 *  retained by the live executor for booking/replay, as on any
 *  other rolled-back batch). */
/** One standalone rung's verified terminal delta (review
 *  6320924732 #2/#4): carried into dispatch — and into the
 *  entries-blocked re-model — so the order is never looked up a
 *  second time. */
interface LadderStandaloneTerminalOutcome {
  readonly rung: LadderPaperRungState;
  readonly kind: "fold" | "complete" | "clear" | "pending";
  readonly delta: LadderReconciledPartialDelta | null;
  /** Pending reason carried onto a re-modeled close (review
   *  6321197021 #2/#3): the close step goes pending on it with no
   *  second lookup and no replacement order. */
  readonly reason?: string;
}

function reconcileStandaloneOutstandingPartials(
  options: LadderPaperTradingOptions,
  w: WorkingState,
  snapshot: WorkingState,
  closes: LadderCloseEvent[],
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
): Effect.Effect<
  {
    readonly holdNote?: string;
    readonly outcomes: readonly LadderStandaloneTerminalOutcome[];
  },
  never,
  never
> {
  return Effect.gen(function* () {
    const outstanding = [...snapshot.longRungs, ...snapshot.shortRungs].filter(
      (r) => r.filled && r.partialCloseOrderId,
    );
    // Continue past an unreconcilable rung (review 6319523445
    // additional): its hold note is collected, but the remaining
    // outstanding rungs still fold/book through this pass. The
    // caller keeps the unresolved rung pending (marker + cursor
    // unchanged) while independent modeled closes dispatch below.
    const holdNotes: string[] = [];
    const outcomes: LadderStandaloneTerminalOutcome[] = [];
    for (const rung of outstanding) {
      const outcome = yield* reconcileStandalonePartialRung(
        rung,
        options,
        w,
        snapshot,
        closes,
        adapter,
        productType,
      );
      if (outcome.holdNote !== undefined) holdNotes.push(outcome.holdNote);
      if (outcome.terminalKind !== undefined) {
        outcomes.push({
          rung,
          kind: outcome.terminalKind,
          delta: outcome.terminalDelta ?? null,
          reason: outcome.terminalReason,
        });
      }
    }
    return holdNotes.length === 0
      ? { outcomes }
      : { outcomes, holdNote: holdNotes.join("; ") };
  });
}

/** Replay verified standalone terminal outcomes onto an
 *  entries-blocked re-model (review 6320924732 #4) without any
 *  second venue lookup: a modeled close covering the rung carries
 *  the delta into its close step; a completed rung with no modeled
 *  close gets its synthetic close re-inserted at the trigger
 *  candle's chronological position; a folded rung keeps the folded
 *  remainder in the working state. Unresolved rungs are untouched
 *  (still pending, no replacement sized from them). */
/** Lifetime identity between two closes (review 6321197021 #2):
 *  order identity wins, then the entry-timestamp clock, legacy
 *  closes with neither fall back to the slot match. */
function ladderClosesShareLifetime(
  a: LadderCloseEvent,
  b: LadderCloseEvent,
): boolean {
  if (a.side !== b.side || a.rungIndex !== b.rungIndex) return false;
  if (a.entryOrderId !== undefined && b.entryOrderId !== undefined) {
    return a.entryOrderId === b.entryOrderId;
  }
  if (a.entryTimestamp > 0 && b.entryTimestamp > 0) {
    return a.entryTimestamp === b.entryTimestamp;
  }
  return true;
}

/** Pre-sort evidence from the sourced pass rides onto any modeled
 *  close that survives the re-model (review 6321197021 #2/#3) —
 *  failures take precedence, exactly as the close step reads them —
 *  so dispatch never re-looks-up an order already proven here. */
function carryPresortEvidenceOntoCloses(
  evidenceCloses: readonly LadderCloseEvent[] | undefined,
  closes: LadderCloseEvent[],
): void {
  for (const evidence of evidenceCloses ?? []) {
    if (
      evidence.partialCloseOrderId === undefined ||
      (evidence.carriedReconcileFailure === undefined &&
        evidence.carriedReconciledDelta === undefined)
    ) {
      continue;
    }
    const target = closes.find((c) => ladderClosesShareLifetime(c, evidence));
    if (
      target === undefined ||
      target.carriedReconcileFailure !== undefined ||
      target.carriedReconciledDelta !== undefined
    ) {
      continue;
    }
    if (evidence.carriedReconcileFailure !== undefined) {
      target.carriedReconcileFailure = evidence.carriedReconcileFailure;
    } else {
      target.carriedReconciledDelta = evidence.carriedReconciledDelta;
    }
  }
}

function applyStandaloneTerminalOutcomes(
  outcomes: readonly LadderStandaloneTerminalOutcome[],
  options: LadderPaperTradingOptions,
  w: WorkingState,
  snapshot: WorkingState,
  closes: LadderCloseEvent[],
  evidenceCloses?: readonly LadderCloseEvent[],
): void {
  carryPresortEvidenceOntoCloses(evidenceCloses, closes);
  for (const outcome of outcomes) {
    applyOneStandaloneOutcome(outcome, options, w, snapshot, closes);
  }
}

function applyOneStandaloneOutcome(
  outcome: LadderStandaloneTerminalOutcome,
  options: LadderPaperTradingOptions,
  w: WorkingState,
  snapshot: WorkingState,
  closes: LadderCloseEvent[],
): void {
  const { rung, delta } = outcome;
  const modeled = closes.find((c) => rungMatchesCloseLifetime(rung, c));
  if (modeled !== undefined) {
    if (outcome.kind === "pending") {
      modeled.carriedReconcileFailure =
        outcome.reason ??
        `ladder close for ${rung.side} rung ${rung.rungIndex}: outstanding close order ${rung.partialCloseOrderId} held pending for reconciliation, no replacement submitted`;
    } else {
      modeled.carriedReconciledDelta = delta;
    }
    return;
  }
  // Pending with no modeled close in this pass: the rung stays
  // held in the working state (order handle intact) for the next
  // sweep — nothing to dispatch or fold here.
  if (outcome.kind === "pending") return;
  const remaining = ladderPartialRemainingQty(rung);
  if (remaining === undefined) return;
  const wList = sideRungs(w, rung.side);
  const wAt = wList.findIndex((r) =>
    rungMatchesCloseLifetime(r, {
      rungIndex: rung.rungIndex,
      side: rung.side,
      entryTimestamp: rung.entryTimestamp,
      entryOrderId: rung.entryOrderId,
    }),
  );
  if (wAt < 0 || !wList[wAt]!.filled) return;
  if (outcome.kind === "clear") {
    // Terminal zero-delta proof: clear the order handle in this
    // pass's working rung; the remainder stays held for a future
    // modeled stop and nothing dispatches for it here.
    wList[wAt] = {
      ...wList[wAt]!,
      partialCloseOrderId: undefined,
      partialCloseOrderQtyExact: undefined,
      partialCloseOrderNotionalExact: undefined,
      partialCloseOrderFeeExact: undefined,
      partialCloseTriggerTimestamp: undefined,
      partialCloseReason: undefined,
      partialClosePauseEligible: undefined,
    };
    return;
  }
  if (delta === null) return;
  if (outcome.kind === "fold") {
    const entryPrice = money(rung.entryPrice);
    const deltaComponent = (
      rung.side === "long"
        ? delta.notional.minus(entryPrice.times(delta.qty))
        : entryPrice.times(delta.qty).minus(delta.notional)
    ).minus(delta.fee);
    const prior = ladderPriorPartialEvidence(rung);
    wList[wAt] = {
      ...wList[wAt]!,
      remainingQtyExact: remaining.minus(delta.qty).toString(),
      partialExitQtyExact: prior.qty.plus(delta.qty).toString(),
      partialExitComponentExact: prior.component
        .plus(deltaComponent)
        .toString(),
      partialExitFeeExact: prior.fee.plus(delta.fee).toString(),
      partialCloseOrderId: undefined,
      partialCloseOrderQtyExact: undefined,
      partialCloseOrderNotionalExact: undefined,
      partialCloseOrderFeeExact: undefined,
      partialCloseTriggerTimestamp: undefined,
      partialCloseReason: undefined,
      partialClosePauseEligible: undefined,
    };
    return;
  }
  if (!isRepresentableEpochMs(rung.partialCloseTriggerTimestamp)) return;
  const closedTimestamp = rung.partialCloseTriggerTimestamp;
  const insertIndex = closes.findIndex(
    (c) => c.closedTimestamp > closedTimestamp,
  );
  const at = insertIndex < 0 ? closes.length : insertIndex;
  const chainBefore =
    at > 0
      ? money(closes[at - 1]!.capitalAfter)
      : closes.length > 0
        ? money(closes[0]!.capitalBefore)
        : snapshot.capital;
  const weightedExit = ladderWeightedExitPrice(
    rung.side,
    money(rung.entryPrice),
    ladderPriorPartialEvidence(rung),
    delta.qty,
    delta.qty.greaterThan(0)
      ? delta.notional.div(delta.qty)
      : money(rung.entryPrice),
  );
  const syntheticBase = ladderCloseFromPartialRung(
    rung,
    options,
    closedTimestamp,
    chainBefore,
    toNumber(weightedExit),
    remaining,
  );
  // Incomplete snapshot (review 6322993542 #2): no synthetic close
  // is inserted — the rung stays in working state for the next
  // reconciliation sweep instead of booking an invented stop.
  if (syntheticBase === undefined) return;
  const synthetic = {
    ...syntheticBase,
    carriedReconciledDelta: delta,
  };
  wList.splice(wAt, 1);
  closes.splice(at, 0, synthetic);
}

interface LadderStandaloneGateOutcome {
  /** Immediate hold (missing adapter: no dispatch is possible). */
  readonly holdResult: LadderPaperIterationResult | null;
  /**
   * Unresolved-rung note (review 6319523445 additional): the caller
   * still dispatches this iteration's independent modeled closes,
   * then holds unbooked without committing — the unresolved rung
   * stays pending (marker + cursor unchanged on disk) and any
   * independent confirmed exits are retained by the live executor
   * as recovery payloads for booking/replay, exactly as on a
   * partial-fill rollback. A missing lookup for rung X must not
   * abort dispatch of an unrelated rung's stop.
   */
  readonly unresolvedNote?: string;
  /** Per-order outcomes from this pass (review 6320924732 #2/#4,
   *  extended 6321197021 #2): every outstanding rung's verified
   *  fold/complete/clear delta — or its pending reason — replayed
   *  onto the entries-blocked re-model when an unresolved rung
   *  forces one, never re-looked-up. */
  readonly outcomes: readonly LadderStandaloneTerminalOutcome[];
}

/** Pre-commit gate for standalone outstanding partials (review
 *  6320349617 #5, extracted for complexity): in live mode with any
 *  snapshot rung still naming an outstanding close order, reconcile
 *  those orders now — a missing adapter holds immediately (no
 *  dispatch possible); an unreconcilable order defers to the
 *  caller's post-dispatch hold (see LadderStandaloneGateOutcome);
 *  terminal folds/synthetic closes ride the working state into the
 *  commit. */
function ladderStandalonePartialGate(
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  snapshot: WorkingState,
  closes: LadderCloseEvent[],
  services: LadderOptionalServices,
): Effect.Effect<LadderStandaloneGateOutcome, never, never> {
  return Effect.gen(function* () {
    if (options.isLive !== true) return { holdResult: null, outcomes: [] };
    const outstanding = [...snapshot.longRungs, ...snapshot.shortRungs].some(
      (r) => r.filled && r.partialCloseOrderId,
    );
    if (!outstanding) return { holdResult: null, outcomes: [] };
    if (Option.isNone(services.adapter)) {
      return {
        outcomes: [],
        holdResult: ladderHoldResult(
          state,
          "live ladder requested but FuturesExchangeAdapter not provided; outstanding partial close order not reconciled, rung held unbooked with pending marker and cursor unchanged",
          undefined,
          undefined,
          undefined,
          "unbooked",
        ),
      };
    }
    const standalone = yield* reconcileStandaloneOutstandingPartials(
      options,
      w,
      snapshot,
      closes,
      services.adapter.value,
      options.productType ?? "USDT-FUTURES",
    );
    return standalone.holdNote === undefined
      ? { holdResult: null, outcomes: standalone.outcomes }
      : {
          holdResult: null,
          unresolvedNote: standalone.holdNote,
          outcomes: standalone.outcomes,
        };
  });
}

/** Sweep-wide unresolved note (review 6321197021 #3, extracted for
 *  complexity): prove every sourced modeled close's outstanding
 *  delta pre-sort — carried standalone evidence reused verbatim,
 *  one lookup per order — and combine any pending outcome with the
 *  standalone note so it feeds the same entries-blocked re-model
 *  gate. Standalone reasons take precedence when both fired. */
function ladderPresortUnresolvedNote(
  options: LadderPaperTradingOptions,
  closes: readonly LadderCloseEvent[],
  fills: readonly LadderFillEvent[],
  services: LadderOptionalServices,
  standaloneNote: string | undefined,
): Effect.Effect<string | undefined, never, never> {
  return Effect.gen(function* () {
    const presortPendingReasons: string[] = [];
    if (options.isLive === true && Option.isSome(services.adapter)) {
      yield* resolveOutstandingCloseEvidence(
        closes,
        fills,
        options,
        services.adapter.value,
        options.productType ?? "USDT-FUTURES",
        options.marginMode ?? "isolated",
        Math.max(1, options.leverage ?? 1),
      );
      for (const close of closes) {
        if (close.carriedReconcileFailure !== undefined) {
          presortPendingReasons.push(close.carriedReconcileFailure);
        }
      }
    }
    return (
      standaloneNote ??
      (presortPendingReasons.length > 0
        ? presortPendingReasons.join("; ")
        : undefined)
    );
  });
}

/** Pre-sort resolution of outstanding original close orders
 *  (reviews 6320924732 #1/#2/#3): for every modeled close naming an
 *  outstanding order (and not dependent on a same-batch entry),
 *  prove its delta ONCE here — carried deltas from standalone
 *  reconciliation are reused verbatim, never re-looked-up. A delta
 *  covering the whole remainder resolves the close's timestamp to
 *  the ORIGINAL order's trigger candle before dispatch sorting, so
 *  the completed exit books on its trigger UTC day even when the
 *  modeled stop fired on a later candle; a replacement submission
 *  keeps the modeled candle. Inconclusive lookups and invalid
 *  trigger stamps ride as carried failures: the close step goes
 *  pending on them instead of aborting independent exits. */
function resolveOutstandingCloseEvidence(
  closes: readonly LadderCloseEvent[],
  fills: readonly LadderFillEvent[],
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    for (let closeIndex = 0; closeIndex < closes.length; closeIndex++) {
      const close = closes[closeIndex]!;
      if (close.partialCloseOrderId === undefined) continue;
      if (fills.some((fill) => fillMatchesCloseLifetime(fill, close))) {
        continue;
      }
      if (close.carriedReconcileFailure !== undefined) continue;
      if (close.carriedReconciledDelta === undefined) {
        const reconciled = yield* reconcileOutstandingPartialClose(
          close,
          options,
          adapter,
          productType,
        ).pipe(Effect.result);
        if (reconciled._tag === "Failure") {
          close.carriedReconcileFailure = ladderLiveFailureReason(
            reconciled.failure,
          );
          continue;
        }
        close.carriedReconciledDelta = reconciled.success;
      }
      const plan = ladderReconciledClosePlan(
        close,
        ladderExactQtyDecimal(close.qtyExact),
        close.carriedReconciledDelta,
        options,
        productType,
        marginMode,
        leverage,
      );
      if (plan.kind === "fail") {
        close.carriedReconcileFailure = plan.reason;
        continue;
      }
      if (plan.kind === "complete") {
        if (!isRepresentableEpochMs(close.partialCloseTriggerTimestamp)) {
          close.carriedReconcileFailure = `ladder close for ${close.side} rung ${close.rungIndex}: original close order ${close.partialCloseOrderId} completed the exit but its trigger timestamp is missing or not a representable date — close held pending for reconciliation, no replacement submitted`;
          continue;
        }
        // Resolve to the trigger candle BEFORE sorting — unless
        // that would reorder this close ahead of an earlier-index
        // close, which the recovery callback's index-prefix and
        // the modeled capital chain both forbid; the close step
        // then applies the same timestamp at booking instead.
        const triggerTs = close.partialCloseTriggerTimestamp;
        const prevTs =
          closeIndex > 0 ? closes[closeIndex - 1]!.closedTimestamp : 0;
        const nextTs =
          closeIndex + 1 < closes.length
            ? closes[closeIndex + 1]!.closedTimestamp
            : Number.POSITIVE_INFINITY;
        if (triggerTs >= prevTs && triggerTs <= nextTs) {
          close.closedTimestamp = triggerTs;
        }
      }
    }
  });
}

type LadderCloseStepOutcome =
  | { readonly kind: "excluded" }
  | { readonly kind: "model-kept" }
  | { readonly kind: "pending"; readonly reason: string }
  | { readonly kind: "executed"; readonly fill: FuturesOrderFill | null };

/** Original-order delta for one close step (extracted for
 *  complexity): a same-batch matched entry needs no reconciliation;
 *  carried evidence (standalone or pre-sort resolution) is reused
 *  verbatim; otherwise the venue lookup runs here and an
 *  inconclusive result goes pending instead of failing. */
function resolveLadderCloseDelta(
  close: LadderCloseEvent,
  hasMatchedEntry: boolean,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
): Effect.Effect<
  | {
      readonly kind: "delta";
      readonly delta: LadderReconciledPartialDelta | null;
    }
  | { readonly kind: "pending"; readonly reason: string },
  never,
  never
> {
  return Effect.gen(function* () {
    if (hasMatchedEntry) return { kind: "delta" as const, delta: null };
    if (close.carriedReconcileFailure !== undefined) {
      return {
        kind: "pending" as const,
        reason: close.carriedReconcileFailure,
      };
    }
    if (close.carriedReconciledDelta !== undefined) {
      return { kind: "delta" as const, delta: close.carriedReconciledDelta };
    }
    const reconciled = yield* reconcileOutstandingPartialClose(
      close,
      options,
      adapter,
      productType,
    ).pipe(Effect.result);
    if (reconciled._tag === "Failure") {
      return {
        kind: "pending" as const,
        reason: ladderLiveFailureReason(reconciled.failure),
      };
    }
    close.carriedReconciledDelta = reconciled.success;
    return { kind: "delta" as const, delta: reconciled.success };
  });
}

/** Trigger-candle resolution for a no-replacement completion
 *  (extracted for complexity): stamps the ORIGINAL order's trigger
 *  timestamp onto the close, or returns the fail-closed pending
 *  reason when that stamp is missing/unrepresentable. Closes with
 *  no outstanding order keep their modeled timestamp. */
function ladderCompletionTimestampFailure(
  close: LadderCloseEvent,
): string | undefined {
  if (close.partialCloseOrderId === undefined) return undefined;
  if (!isRepresentableEpochMs(close.partialCloseTriggerTimestamp)) {
    return `ladder close for ${close.side} rung ${close.rungIndex}: original close order ${close.partialCloseOrderId} completed the exit but its trigger timestamp is missing or not a representable date — close held pending for reconciliation, no replacement submitted`;
  }
  close.closedTimestamp = close.partialCloseTriggerTimestamp;
  return undefined;
}

/** One close step of the chronological live executor: dependency
 *  guards first, then the venue close + incremental checkpoint.
 *
 *  A close is only a real reduce-only order when the rung it reduces
 *  was actually filled. Rungs whose entry this bar skipped (qty 0,
 *  floor-unorderable) still produce a paper close event, and sending
 *  that close asks the venue to reduce a position that does not exist
 *  (Bitget 40020). A dependent close's fill step (fill ts <= close ts,
 *  entries win same-bar ties) has already run when this step executes,
 *  so its fill is confirmed or blocked by now — never still pending.
 *  These lifetime guards make the dependency explicit so reordering
 *  the steps cannot silently reintroduce it (state-machines.md
 *  RISK-05). */
function executeLadderCloseStep(
  closeIndex: number,
  close: LadderCloseEvent,
  fills: readonly LadderFillEvent[],
  orderableFills: readonly LadderFillEvent[],
  confirmedFills: ReadonlySet<LadderFillEvent>,
  blockedFills: ReadonlySet<LadderFillEvent>,
  entries: readonly LadderLiveEntry[],
  excludedSoFar: () => readonly number[],
  w: WorkingState,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  productType: FuturesProductType,
  marginMode: FuturesMarginMode,
  leverage: number,
  onConfirmedExit?: LadderOnConfirmedExit,
  onConfirmedPartialExit?: LadderOnConfirmedPartialExit,
  pendingSoFar: () => readonly number[] = () => [],
): Effect.Effect<
  LadderCloseStepOutcome,
  | ExchangeError
  | RiskGuardFailure
  | PaperTradingRepositoryError
  | KillSwitchError,
  never
> {
  return Effect.gen(function* () {
    if (
      orderableFills.some(
        (fill) =>
          fillMatchesCloseLifetime(fill, close) &&
          blockedFills.has(fill) &&
          !confirmedFills.has(fill),
      )
    ) {
      // Never sent to the venue (suppressed/bracket-blocked entry):
      // excluded from live accounting entirely (review 6311806578 #2);
      // the rung is restored unfilled in reconcile.
      return { kind: "excluded" } as const;
    }
    if (
      fills.some((fill) => fillMatchesCloseLifetime(fill, close)) &&
      !entries.some((entry) => entryMatchesCloseLifetime(entry, close))
    ) {
      // Ledger keeps the (zero-size) close; the venue gets no order.
      return { kind: "model-kept" } as const;
    }
    // Size the close from the CONFIRMED entry qty when this batch
    // holds the matched fill (review 6315562428 #1): a revived
    // candidate's modeled rung copies the REQUESTED qty, so a venue
    // partial fill (0.25 of 0.5 requested) modeled a close for 0.5 —
    // sending 0.5 against 0.25 held fills fully (venue caps to held)
    // yet read as partial and rolled the confirmed exit back. The
    // matched confirmed entry is the held quantity; the partial
    // check in executeLadderCloseLive runs against it.
    const matchedEntry = entries.find((entry) =>
      entryMatchesCloseLifetime(entry, close),
    );
    // Pass the confirmed quantity as a Decimal (review 6315959838
    // #4): never round it through `toNumber` into the modeled
    // `close.qty` number — the request AND the partial check in
    // executeLadderCloseLive must compare against the exact held
    // quantity (0.250000004 held vs a 0.25 request misbooks dust).
    // After a checkpoint reload there is no same-batch entry, so the
    // close's persisted exact text (review 6316236166) supplies it.
    const confirmedQty =
      matchedEntry !== undefined && matchedEntry.fill.filledQty.greaterThan(0)
        ? matchedEntry.fill.filledQty
        : ladderExactQtyDecimal(close.qtyExact);
    // Reconcile the ORIGINAL close order before submitting any
    // replacement (review 6319523445 #2): fetch its final cumulative
    // fill (cancelling it while it still rests), fold the delta past
    // the checkpoint snapshot into this attempt, and size the new
    // order to the exact unfilled remainder only. A delta covering
    // the whole remainder books cumulatively with NO new order.
    // The executor pre-resolves this evidence before sorting
    // (review 6320924732 #1/#2); standalone synthetic closes carry
    // it directly. An inconclusive lookup goes PENDING instead of
    // failing (review 6320924732 #3): this rung stays open with no
    // replacement, while independent held exits still dispatch.
    const deltaOutcome = yield* resolveLadderCloseDelta(
      close,
      matchedEntry !== undefined,
      options,
      adapter,
      productType,
    );
    if (deltaOutcome.kind === "pending") {
      return { kind: "pending", reason: deltaOutcome.reason } as const;
    }
    const plan = ladderReconciledClosePlan(
      close,
      confirmedQty,
      deltaOutcome.delta,
      options,
      productType,
      marginMode,
      leverage,
    );
    if (plan.kind === "fail") {
      return { kind: "pending", reason: plan.reason } as const;
    }
    if (plan.kind === "complete") {
      // No replacement is submitted, so the exit books on the
      // ORIGINAL order's trigger candle (review 6320924732 #1),
      // never the modeled candle that merely re-detected it. A
      // missing/unrepresentable trigger cannot date the trade:
      // pending, fail-closed (reviews 6320924732 #5/#6).
      const triggerFailure = ladderCompletionTimestampFailure(close);
      if (triggerFailure !== undefined) {
        return { kind: "pending", reason: triggerFailure } as const;
      }
      // No-replacement completions book the ORIGINAL order's reason
      // + pause eligibility (review 6322993542 #3), like the
      // synthetic path — never the retry candle's modeled reason
      // (a boundary stop whose retry touches target must not book
      // as a pauseless target). An incomplete snapshot (review
      // 6322993542 #2) stays pending instead of inventing either.
      // Replacement submissions below keep the retry close's own
      // reason/pause stamp.
      if (!ladderPartialOrderMetaComplete(close)) {
        return {
          kind: "pending",
          reason: `ladder close for ${close.side} rung ${close.rungIndex}: original close order ${close.partialCloseOrderId} completed the exit but its persisted partial-close metadata (reason/pause eligibility) is incomplete — close held pending for reconciliation, no replacement submitted`,
        } as const;
      }
      if (close.partialCloseReason !== undefined) {
        close.reason = close.partialCloseReason;
      }
      if (close.partialClosePauseEligible !== undefined) {
        close.pauseAfterLoss = close.partialClosePauseEligible;
      }
      if (onConfirmedExit !== undefined) {
        yield* onConfirmedExit(
          close,
          plan.fill,
          closeIndex,
          entries,
          excludedSoFar(),
          pendingSoFar(),
        );
      }
      return { kind: "executed", fill: plan.fill } as const;
    }
    const closeOutcomeLive = yield* executeLadderCloseLive(
      close,
      w,
      options,
      adapter,
      productType,
      marginMode,
      leverage,
      plan.requestQty,
    );
    if (closeOutcomeLive.kind === "partial") {
      // Retain the confirmed partial fill DURABLY before the failure
      // path rolls this bar back (review 6317119584 #1): the callback
      // persists the rung with its remaining quantity and cumulative
      // partial-exit evidence, so the retry requests only the
      // remainder and books cumulatively when it completes. The
      // partial check above compared against THIS attempt's
      // requested quantity (the held remainder), never the original
      // held quantity — a full remainder fill books.
      const remaining = closeOutcomeLive.requestedQty.minus(
        closeOutcomeLive.fill.filledQty,
      );
      if (onConfirmedPartialExit !== undefined) {
        yield* onConfirmedPartialExit(
          close,
          closeOutcomeLive.fill,
          closeOutcomeLive.requestedQty,
          entries,
          plan.delta ?? undefined,
        );
      }
      return yield* Effect.fail(
        new ExchangeError(
          `ladder close partial for ${close.side} rung ${close.rungIndex}: filled ${closeOutcomeLive.fill.filledQty.toString()} of ${closeOutcomeLive.requestedQty.toString()} — partial fill retained in persisted state (remainder ${remaining.toString()} still held), rolling the bar back so the ledger keeps the rung open with the remaining quantity`,
        ),
      );
    }
    // Fold any reconciled original-order delta into this attempt's
    // fill so every booking path sees prior + (delta + new) once.
    const confirmed = ladderFillWithDelta(
      close,
      plan.delta,
      plan.deltaFill,
      closeOutcomeLive.fill,
      options,
      productType,
      marginMode,
      leverage,
    );
    // Persist EACH confirmed rung exit incrementally, BEFORE the next
    // event is attempted (finding 4): a later failure must never
    // discard an earlier confirmed fill — the callback
    // recovery-persists it rung by rung, so even a crash mid-batch
    // leaves every confirmed exit bookable on the next iteration.
    if (confirmed !== null && onConfirmedExit !== undefined) {
      yield* onConfirmedExit(
        close,
        confirmed,
        closeIndex,
        entries,
        excludedSoFar(),
        pendingSoFar(),
      );
    }
    return { kind: "executed", fill: confirmed } as const;
  });
}

/**
 * Booked PnL of one settled close in chronological execution
 * (review 6314609318 #1/#2), mirroring final reconciliation's venue
 * economics: confirmed component + funding leg over the confirmed
 * capital chain (tracked through `cumulativeAdjustment`). Model-kept
 * closes (no venue fill) settle at their modeled PnL; closes whose
 * confirmed economics cannot be priced also keep the modeled PnL,
 * exactly as reconcileLiveLadderAccounting treats them.
 */
/** True when a fill's bar falls inside a booked-loss pause window
 *  (review 6314609318 #1): legacy fills without a bar timestamp are
 *  never window-blocked (they sort before every close anyway). */
function ladderEntryPauseBlocked(
  fill: LadderFillEvent,
  pauseBlockedUntilTs: number,
): boolean {
  return (
    fill.entryTimestamp !== undefined &&
    fill.entryTimestamp <= pauseBlockedUntilTs
  );
}

function settledCloseBookedPnl(
  close: LadderCloseEvent,
  exitFill: FuturesOrderFill | null,
  entries: readonly LadderLiveEntry[],
  options: LadderPaperTradingOptions,
  cumulativeAdjustment: { current: Decimal },
): Decimal {
  if (exitFill === null) return money(close.pnl);
  const entry = entries.find((e) => entryMatchesCloseLifetime(e, close));
  const entryPrice = entry ? entry.fill.filledPrice : money(close.entryPrice);
  const entryFee = entry ? entry.fill.fee : (close.entryFee ?? money(0));
  const entryQty = entry ? entry.fill.filledQty : ladderCloseQtyDecimal(close);
  if (
    !entryPrice.greaterThan(0) ||
    !entryQty.greaterThan(0) ||
    !exitFill.filledQty.greaterThan(0)
  ) {
    return money(close.pnl);
  }
  // Cumulative completion (review 6317119584 #1): a rung whose
  // earlier attempt partially exited books ONE trade over the
  // original held quantity — prior partial quantity/component/fees
  // (carried on the close, entry fee still excluded) plus this
  // completing fill. A same-batch entry's fill IS the original held
  // quantity, so no prior evidence can exist for it.
  const prior =
    entry !== undefined
      ? ladderPriorPartialEvidence({})
      : ladderPriorPartialEvidence(close);
  const filledNow = Decimal.min(entryQty, exitFill.filledQty);
  const priceDelta =
    close.side === "long"
      ? exitFill.filledPrice.minus(entryPrice)
      : entryPrice.minus(exitFill.filledPrice);
  const confirmedComponent = prior.component
    .plus(priceDelta.times(filledNow))
    .minus(entryFee)
    .minus(exitFill.fee);
  const capitalBeforeConfirmed = money(close.capitalBefore).plus(
    cumulativeAdjustment.current,
  );
  const capitalAfterConfirmed = Decimal.max(
    0,
    capitalBeforeConfirmed
      .plus(confirmedComponent)
      .plus(confirmedCloseFunding(close, options, capitalBeforeConfirmed)),
  );
  cumulativeAdjustment.current = capitalAfterConfirmed.minus(
    money(close.capitalAfter),
  );
  return capitalAfterConfirmed.minus(capitalBeforeConfirmed);
}

/** Processed-bar ordinal per timestamp (review 6314892115 #2). */
function ladderProcessedOrdinals(
  timestamps: readonly number[] | undefined,
): Map<number, number> {
  const ordinals = new Map<number, number>();
  for (const [ordinal, ts] of (timestamps ?? []).entries()) {
    if (!ordinals.has(ts)) ordinals.set(ts, ordinal);
  }
  return ordinals;
}

/** Booked-loss pause windows (review 6314892115 #2). */
interface LadderPauseWindows {
  readonly untilTs: number;
  readonly untilOrdinal: number;
}

/** Booked-loss pause windows after one settled close (6314892115 #2):
 *  both the processed-ordinal window and the legacy timestamp cutoff. */
function ladderPauseWindowsAfterBookedLoss(
  close: LadderCloseEvent,
  bookedPnl: Decimal,
  pauseBars: number,
  pauseFrameMs: number,
  ordinalByTs: ReadonlyMap<number, number>,
  current: LadderPauseWindows,
): LadderPauseWindows {
  if (
    close.pauseAfterLoss !== true ||
    pauseBars <= 0 ||
    !bookedPnl.lessThan(0)
  ) {
    return current;
  }
  const closeOrdinal = ordinalByTs.get(close.closedTimestamp);
  return {
    untilTs: Math.max(
      current.untilTs,
      close.closedTimestamp + pauseBars * pauseFrameMs,
    ),
    untilOrdinal:
      closeOrdinal === undefined
        ? current.untilOrdinal
        : Math.max(current.untilOrdinal, closeOrdinal + pauseBars),
  };
}

/**
 * Whether dispatch must suppress this fill under a booked-loss pause
 * (review 6314892115 #2): ordinal window when the fill's bar was
 * processed in this batch, timestamp cutoff for legacy fills.
 */
function ladderFillPauseBlockedByBookedLoss(
  fill: LadderFillEvent,
  ordinalByTs: ReadonlyMap<number, number>,
  untilOrdinal: number,
  untilTs: number,
): boolean {
  if (fill.entryTimestamp === undefined) {
    return ladderEntryPauseBlocked(fill, untilTs);
  }
  const ordinal = ordinalByTs.get(fill.entryTimestamp);
  return ordinal === undefined
    ? ladderEntryPauseBlocked(fill, untilTs)
    : ordinal <= untilOrdinal;
}

/** Whether this fill duplicates a slot's confirmed lifetime in the
 *  batch (review 6314892115 #1): same slot, different fill bar. */
function ladderFillSupersededByConfirmedSlot(
  fill: LadderFillEvent,
  confirmedSlotLifetimes: ReadonlyMap<string, number | undefined>,
): boolean {
  const key = `${fill.side}:${fill.rungIndex}`;
  return (
    confirmedSlotLifetimes.has(key) &&
    confirmedSlotLifetimes.get(key) !== fill.entryTimestamp
  );
}

/** Live-entry record built from one confirmed fill outcome. */
function ladderLiveEntryFromOutcome(
  fill: LadderFillEvent,
  confirmed: FuturesOrderFill,
  outcome: {
    readonly bracketPending: boolean;
    readonly bracket?: LadderLiveBracket;
  },
): LadderLiveEntry {
  return {
    side: fill.side,
    rungIndex: fill.rungIndex,
    fill: confirmed,
    entryTimestamp: fill.entryTimestamp,
    positionFraction: fill.positionFraction,
    level: fill.level,
    step: fill.step,
    candidateOrigin: fill.candidateOrigin,
    bracketPending: outcome.bracketPending ? true : undefined,
    bracketTakeProfit: outcome.bracketPending
      ? outcome.bracket?.takeProfit
      : undefined,
    bracketStopLoss: outcome.bracketPending
      ? outcome.bracket?.stopLoss
      : undefined,
  };
}

/** Mark a superseded duplicate fill (and its dependent modeled
 *  closes) so dispatch excludes them like a blocked fill's without
 *  restoring them as unsent geometry. Returns true when marked. */
function ladderMarkSupersededFill(
  fill: LadderFillEvent,
  confirmedSlotLifetimes: ReadonlyMap<string, number | undefined>,
  supersededFills: Set<LadderFillEvent>,
  closes: readonly LadderCloseEvent[],
  supersededCloseIndexes: Set<number>,
): boolean {
  if (!ladderFillSupersededByConfirmedSlot(fill, confirmedSlotLifetimes)) {
    return false;
  }
  supersededFills.add(fill);
  for (let i = 0; i < closes.length; i++) {
    if (fillMatchesCloseLifetime(fill, closes[i]!)) {
      supersededCloseIndexes.add(i);
    }
  }
  return true;
}

/** Release a slot's confirmed lifetime when its close settles. */
function ladderReleaseConfirmedSlot(
  confirmedSlotLifetimes: Map<string, number | undefined>,
  close: LadderCloseEvent,
): void {
  const key = `${close.side}:${close.rungIndex}`;
  if (confirmedSlotLifetimes.get(key) === close.entryTimestamp) {
    confirmedSlotLifetimes.delete(key);
  }
}

function executeLadderBarLive(
  fills: readonly LadderFillEvent[],
  closes: readonly LadderCloseEvent[],
  w: WorkingState,
  snapshot: WorkingState,
  options: LadderPaperTradingOptions,
  adapter: FuturesExchangeAdapterService,
  riskGuard: RiskGuardService,
  repo: PaperTradingRepositoryService,
  gateway?: MarketDataGatewayService,
  onConfirmedExit?: LadderOnConfirmedExit,
  onConfirmedPartialExit?: LadderOnConfirmedPartialExit,
  onConfirmedEntry?: (
    fill: LadderFillEvent,
    confirmed: FuturesOrderFill,
    bracket?: LadderLiveBracket,
  ) => Effect.Effect<
    void,
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
    never
  >,
  onBracketAttached?: (
    fill: LadderFillEvent,
    confirmed: FuturesOrderFill,
  ) => Effect.Effect<
    void,
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
    never
  >,
  processedBarTimestamps?: readonly number[],
): Effect.Effect<
  LadderLiveBarFills,
  | ExchangeError
  | RiskGuardFailure
  | PaperTradingRepositoryError
  | KillSwitchError,
  never
> {
  return Effect.gen(function* () {
    const productType = options.productType ?? "USDT-FUTURES";
    const marginMode = options.marginMode ?? "isolated";
    const leverage = Math.max(1, options.leverage ?? 1);
    // Floor-unorderable rungs (qty 0 skip from ladderRungQty) are a clean
    // HOLD: never send them to the venue, so no guard trip, no bar rollback.
    const orderableFills = fills.filter((fill) => fill.qty > 0);
    const entries: LadderLiveEntry[] = [];
    // Chronological execution (review 6314283780 #1): fills and closes
    // interleave by bar timestamp — an entry always precedes a
    // DEPENDENT close on the same bar (tie-break below), but a close
    // modeled on an EARLIER candle (a held rung's stop on a retained
    // exit-only candle T1) executes and checkpoints BEFORE a later
    // candle's entry (T5) is submitted, so an ambiguous later entry
    // can never strand the earlier exit unsent. Closes still run in
    // modeled order among themselves (closedTimestamps are
    // non-decreasing in the closes list), keeping the incremental
    // recovery callback's index assumptions intact. Legacy fills
    // without a bar timestamp sort first (old entries-first behavior).
    const confirmedFills = new Set<LadderFillEvent>();
    const blockedFills = new Set<LadderFillEvent>();
    let entriesBlocked = false;
    const blockRemainingEntries = (): void => {
      entriesBlocked = true;
      for (const fill of orderableFills) {
        if (!confirmedFills.has(fill)) blockedFills.add(fill);
      }
    };
    type LadderLiveStep =
      | { kind: "entry"; fill: LadderFillEvent; ts: number; seq: number }
      | { kind: "close"; closeIndex: number; ts: number; seq: number };
    // Prove every outstanding original order's delta ONCE, before
    // sorting (review 6320924732 #1/#2/#3): completions resolve to
    // their trigger candle, inconclusive lookups become per-close
    // pending reasons instead of aborting the whole dispatch.
    yield* resolveOutstandingCloseEvidence(
      closes,
      fills,
      options,
      adapter,
      productType,
      marginMode,
      leverage,
    );
    const steps: LadderLiveStep[] = [
      ...orderableFills.map((fill, seq): LadderLiveStep => ({
        kind: "entry",
        fill,
        ts: fill.entryTimestamp ?? Number.NEGATIVE_INFINITY,
        seq,
      })),
      ...closes.map((close, closeIndex): LadderLiveStep => ({
        kind: "close",
        closeIndex,
        ts: close.closedTimestamp,
        seq: closeIndex,
      })),
    ].sort((a, b) => {
      if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
      if (a.kind === b.kind) return a.seq - b.seq;
      return a.kind === "entry" ? -1 : 1;
    });
    const exits: (FuturesOrderFill | null)[] = closes.map(() => null);
    const excludedCloseIndexes: number[] = [];
    const supersededFills = new Set<LadderFillEvent>();
    const supersededCloseIndexes = new Set<number>();
    const confirmedSlotLifetimes = new Map<string, number | undefined>();
    // Booked-loss pause + pending-guard inputs (reviews 6314609318
    // #1/#2, 6314892115 #1/#2): the model pauses PROVISIONALLY in live
    // mode, so this executor settles the pause from BOOKED results as
    // each close confirms. A retained eligible close that books a
    // loss blocks entries on the next `pauseBars` PROCESSED bars
    // after it — counted by processed-bar ordinal, never by candle
    // timestamp distance, so a missing candle (T2 absent, T3 next)
    // gives the same decision in one catch-up call as across calls
    // (where the persisted counter blocks the first observed bar).
    // Held-rung exits keep executing; a profit-books stop never blocks
    // the later entry (provisional candidates revive). Every
    // executed/model-kept close also joins pendingConfirmedCloses
    // (exact Decimal booked PnL) so the next entry's risk guard sees
    // it before end-of-batch booking.
    const pauseFrameMs = timeframeMs(options.timeframe);
    const pauseBars = Math.max(
      0,
      Math.floor(options.gridPauseAfterLossBars ?? 0),
    );
    const processedOrdinalByTs = ladderProcessedOrdinals(
      processedBarTimestamps,
    );
    let pauseBlockedUntilTs = Number.NEGATIVE_INFINITY;
    let pauseBlockedUntilOrdinal = Number.NEGATIVE_INFINITY;
    const closeCumulativeAdjustment = { current: money(0) };
    const pendingConfirmedCloses: LadderPendingConfirmedClose[] = [];
    const noteSettledClose = (
      close: LadderCloseEvent,
      exitFill: FuturesOrderFill | null,
    ): void => {
      const bookedPnl = settledCloseBookedPnl(
        close,
        exitFill,
        entries,
        options,
        closeCumulativeAdjustment,
      );
      pendingConfirmedCloses.push({
        pnl: bookedPnl,
        closedAtTs: close.closedTimestamp,
      });
      const windows = ladderPauseWindowsAfterBookedLoss(
        close,
        bookedPnl,
        pauseBars,
        pauseFrameMs,
        processedOrdinalByTs,
        {
          untilTs: pauseBlockedUntilTs,
          untilOrdinal: pauseBlockedUntilOrdinal,
        },
      );
      pauseBlockedUntilTs = windows.untilTs;
      pauseBlockedUntilOrdinal = windows.untilOrdinal;
    };
    // Reverse one excluded modeled close from the pending capital
    // chain (review 6314892115 #6): the model already deducted its
    // PnL from every later close's capitalBefore, so without this
    // adjustment a later held close's funding (and the next entry's
    // guard) would size off the excluded loss. Mirrors final
    // reconciliation's exclusion removal; never joins pending PnL.
    const noteExcludedClose = (close: LadderCloseEvent): void => {
      closeCumulativeAdjustment.current =
        closeCumulativeAdjustment.current.minus(
          money(close.capitalAfter).minus(money(close.capitalBefore)),
        );
    };
    // Exclusions knowable at each point (review 6312080197 #3): a
    // dependent close's fill step always precedes it (fill ts <= close
    // ts, entries win ties), so by the time the close runs its fill is
    // confirmed or already blocked — the recovery callback receives
    // exactly the exclusions decided so far.
    const excludedSoFar = (): number[] =>
      upfrontExcludedCloseIndexes(
        closes,
        orderableFills.filter((fill) => blockedFills.has(fill)),
      );
    // Per-rung revived deferral (review 6316236166): a confirmed
    // capture-only candidate defers only steps OUTSIDE its own
    // candle. Remaining eligible entries from the SAME candle still
    // submit (subject to the same guard/pause/bracket checks below)
    // — stopping at the first revived fill dropped the second
    // same-candle entry forever once the checkpoint marked the
    // candle exit-only. Any close on/after the fill candle, and any
    // later-candle step, still defers before dispatch.
    const revivedDeferral: LadderRevivedDeferralState = {
      fromTs: undefined,
      fill: undefined,
    };
    const pendingCloseReasons: string[] = [];
    const pendingCloseIndexes: number[] = [];
    // Closes whose step already settled in this loop (review
    // 6321531160 minor): the failure flush below must never persist
    // a second recovery callback for one of these.
    const settledCloseIndexes = new Set<number>();
    // Settle one close step's outcome (extracted for complexity):
    // pending closes stay unsettled (no PnL/pause/slot release) and
    // block later entries; every other outcome settles exactly as
    // before and releases the slot's confirmed lifetime.
    const handleCloseOutcome = (
      closeOutcome: LadderCloseStepOutcome,
      closeIndex: number,
      close: LadderCloseEvent,
    ): void => {
      settledCloseIndexes.add(closeIndex);
      if (closeOutcome.kind === "pending") {
        pendingCloseReasons.push(closeOutcome.reason);
        pendingCloseIndexes.push(closeIndex);
        // Exclude the pending close's modeled PnL from later settled
        // closes' capital bases (review 6321197021 #1), mirroring the
        // recovery callback's partialCumulative reversal: the rung
        // stays open and unbooked, so its modeled loss must not ride
        // into a confirmed close's confirmed capital chain.
        noteExcludedClose(close);
        blockRemainingEntries();
        return;
      }
      if (closeOutcome.kind === "excluded") {
        excludedCloseIndexes.push(closeIndex);
        noteExcludedClose(close);
      } else if (closeOutcome.kind === "executed") {
        exits[closeIndex] = closeOutcome.fill;
        noteSettledClose(close, closeOutcome.fill);
      } else {
        // Model-kept close: books at modeled PnL, so it settles the
        // pause window and the next entry's guard exactly like a
        // confirmed close with that modeled result.
        noteSettledClose(close, null);
      }
      // The slot's confirmed lifetime ends with its close: a later
      // fill reusing the slot in this batch is a new entry, not a
      // duplicate of the confirmed one.
      ladderReleaseConfirmedSlot(confirmedSlotLifetimes, close);
    };
    // Persist already-proven terminal completions before a failure
    // rolls the bar back (review 6321531160 minor): the standalone /
    // pre-sort pass may have confirmed a later close's terminal
    // completion (carried delta covering the held remainder) while an
    // earlier-timestamp close's step is about to fail (e.g. venue no
    // fill). Without this, the loop exits before that later close
    // step runs its confirmed-exit callback, the rollback restores
    // its rung with the order handle, and booking stays blocked
    // until the earlier close fills — with no recovery row keeping
    // the proven completion durable. Mirrors the partial-fill
    // precedent (the partial callback fires immediately before its
    // failure): flush each unsettled terminal-complete close through
    // the same onConfirmedExit recovery path, in index order, with
    // the failed/unrun predecessors passed as pending so their rungs
    // stay open and their modeled PnL never books. Persisting here
    // (at the failure boundary, before rollback) rather than
    // pre-loop keeps the callback's index-prefix invariant intact:
    // no flushed close step can run afterwards in this batch.
    const flushConfirmedTerminalCompletions = (
      failedCloseIndex: number | undefined,
    ): Effect.Effect<
      void,
      | ExchangeError
      | RiskGuardFailure
      | PaperTradingRepositoryError
      | KillSwitchError,
      never
    > =>
      Effect.gen(function* () {
        if (onConfirmedExit === undefined) return;
        // Isolate attempts (review 6321896208 #6): a failed insert
        // for one proven completion must not exit the flush before
        // the remaining completions are attempted — each later
        // callback treats the failed predecessor as pending (rung
        // open, modeled PnL reversed, its unbooked effects excluded
        // from the later snapshot), so retaining it never books the
        // failed order. EVERY failure is preserved (review
        // 6322209334 #2) and replaces the original failure via
        // failAfterTerminalFlush — a single failure propagates
        // verbatim; several combine into one repository error
        // listing each, cause chained to the first.
        const flushFailures: Array<
          ExchangeError | RiskGuardFailure | PaperTradingRepositoryError
        > = [];
        for (let closeIndex = 0; closeIndex < closes.length; closeIndex++) {
          if (
            settledCloseIndexes.has(closeIndex) ||
            supersededCloseIndexes.has(closeIndex)
          ) {
            continue;
          }
          const close = closes[closeIndex]!;
          if (close.carriedReconcileFailure !== undefined) continue;
          const delta = close.carriedReconciledDelta;
          if (delta === undefined || delta === null) continue;
          const matchedEntry = entries.find((entry) =>
            entryMatchesCloseLifetime(entry, close),
          );
          // Same-batch matched entries resolve with a null delta in
          // the close step, and dependent closes of blocked fills or
          // unconfirmed modeled fills settle excluded/model-kept —
          // none of those is a proven terminal completion.
          if (matchedEntry !== undefined) continue;
          if (
            orderableFills.some(
              (fill) =>
                fillMatchesCloseLifetime(fill, close) &&
                blockedFills.has(fill) &&
                !confirmedFills.has(fill),
            )
          ) {
            continue;
          }
          if (fills.some((fill) => fillMatchesCloseLifetime(fill, close))) {
            continue;
          }
          const plan = ladderReconciledClosePlan(
            close,
            ladderExactQtyDecimal(close.qtyExact),
            delta,
            options,
            productType,
            marginMode,
            leverage,
          );
          if (plan.kind !== "complete") continue;
          if (ladderCompletionTimestampFailure(close) !== undefined) {
            continue;
          }
          const pending = new Set(pendingCloseIndexes);
          if (failedCloseIndex !== undefined) pending.add(failedCloseIndex);
          for (let i = 0; i < closeIndex; i++) {
            if (!settledCloseIndexes.has(i) && !supersededCloseIndexes.has(i)) {
              pending.add(i);
            }
          }
          const flushed = yield* onConfirmedExit(
            close,
            plan.fill,
            closeIndex,
            entries,
            excludedSoFar(),
            [...pending],
          ).pipe(Effect.result);
          if (flushed._tag === "Failure") {
            flushFailures.push(flushed.failure);
            continue;
          }
          settledCloseIndexes.add(closeIndex);
        }
        if (flushFailures.length === 1) {
          return yield* Effect.fail(flushFailures[0]!);
        }
        if (flushFailures.length > 1) {
          return yield* Effect.fail(
            new PaperTradingRepositoryError(
              flushFailures
                .map((failure) => ladderLiveFailureReason(failure))
                .join("; "),
              flushFailures[0],
            ),
          );
        }
      });
    // Flush, then fail with the ORIGINAL failure (extracted for
    // complexity): a flush failure is more severe (a proven
    // completion could not be retained) and replaces it.
    const failAfterTerminalFlush = (
      failedCloseIndex: number | undefined,
      failure:
        | ExchangeError
        | RiskGuardFailure
        | PaperTradingRepositoryError
        | KillSwitchError,
    ): Effect.Effect<
      never,
      | ExchangeError
      | RiskGuardFailure
      | PaperTradingRepositoryError
      | KillSwitchError,
      never
    > =>
      Effect.gen(function* () {
        const flushed = yield* flushConfirmedTerminalCompletions(
          failedCloseIndex,
        ).pipe(Effect.result);
        if (flushed._tag === "Failure") {
          return yield* Effect.fail(flushed.failure);
        }
        return yield* Effect.fail(failure);
      });
    for (const step of steps) {
      if (
        ladderRevivedDeferralBlocksStep(revivedDeferral, step.kind, step.ts)
      ) {
        // Persist proven terminal completions before this failure
        // rolls the bar back (review 6321531160 minor).
        return yield* failAfterTerminalFlush(
          undefined,
          ladderRevivedDeferralError(revivedDeferral),
        );
      }
      if (step.kind === "close") {
        const closeIndex = step.closeIndex;
        const close = closes[closeIndex]!;
        if (supersededCloseIndexes.has(closeIndex)) {
          // Dependent close of a superseded duplicate fill (review
          // 6314892115 #1): the slot's confirmed lifetime is the
          // revived candidate, never this modeled fill — exclude it
          // exactly like a blocked fill's close.
          excludedCloseIndexes.push(closeIndex);
          settledCloseIndexes.add(closeIndex);
          noteExcludedClose(close);
          continue;
        }
        const closeOutcomeEff = yield* executeLadderCloseStep(
          closeIndex,
          close,
          fills,
          orderableFills,
          confirmedFills,
          blockedFills,
          entries,
          excludedSoFar,
          w,
          options,
          adapter,
          productType,
          marginMode,
          leverage,
          onConfirmedExit,
          onConfirmedPartialExit,
          () => [...pendingCloseIndexes],
        ).pipe(Effect.result);
        if (closeOutcomeEff._tag === "Failure") {
          // An earlier close's failure (e.g. venue no fill) must not
          // strand a later close's already-proven terminal completion
          // behind the rollback (review 6321531160 minor): persist it
          // through the confirmed-exit recovery path first, with this
          // failed close pending (rung open, modeled PnL unbooked).
          return yield* failAfterTerminalFlush(
            closeIndex,
            closeOutcomeEff.failure,
          );
        }
        const closeOutcome = closeOutcomeEff.success;
        // Inconclusive lookups stay pending inside the handler
        // (review 6320924732 #3/#4) while independent held exits on
        // later steps still dispatch; the aggregate failure after
        // the loop holds the batch.
        handleCloseOutcome(closeOutcome, closeIndex, close);
        continue;
      }
      const fill = step.fill;
      if (entriesBlocked) {
        blockedFills.add(fill);
        continue;
      }
      // Carried-pause candidate (review 6314892115 #1/#2): the pause
      // covering this bar was already settled before the batch (the
      // persisted counter), so the candidate is never revived here —
      // exactly the decision the persisted counter makes on the next
      // bar of a later call.
      if (fill.candidateOrigin === "carried") {
        blockedFills.add(fill);
        continue;
      }
      // Booked-loss pause window, counted in PROCESSED bars (review
      // 6314892115 #2): an entry on a covered processed bar is never
      // submitted (its dependent close is excluded like any unsent
      // fill, and the rung is restored armed), but entries after the
      // window — and every held-rung exit on later bars — still
      // execute. Legacy fills without a processed ordinal fall back
      // to the timestamp cutoff.
      const pauseBlocked = ladderFillPauseBlockedByBookedLoss(
        fill,
        processedOrdinalByTs,
        pauseBlockedUntilOrdinal,
        pauseBlockedUntilTs,
      );
      if (pauseBlocked) {
        yield* Effect.logWarning(
          `[ladder] entry ${fill.side} rung ${fill.rungIndex} suppressed by booked-loss pause until ${new Date(pauseBlockedUntilTs).toISOString()}; entry suppressed, held-rung exits still execute`,
        );
        blockedFills.add(fill);
        continue;
      }
      // Superseded duplicate (review 6314892115 #1): the slot already
      // holds a confirmed lifetime from this batch (a revived
      // candidate, or an earlier fill whose modeled close has not
      // run), so submitting this fill would duplicate the venue
      // position. Its dependent modeled closes are excluded like a
      // blocked fill's; it is NOT restored as unsent geometry.
      const slotKey = `${fill.side}:${fill.rungIndex}`;
      if (
        ladderMarkSupersededFill(
          fill,
          confirmedSlotLifetimes,
          supersededFills,
          closes,
          supersededCloseIndexes,
        )
      ) {
        continue;
      }
      // The persistence callback runs INSIDE executeLadderFillLive,
      // right after the fill confirms and before venue stops attach
      // (review 6310696230): a later rung's failure — or a crash during
      // setTradingStop — must never discard an earlier venue fill.
      const outcomeEff = yield* executeLadderFillLive(
        fill,
        w,
        options,
        adapter,
        riskGuard,
        repo,
        productType,
        marginMode,
        gateway,
        onConfirmedEntry,
        onBracketAttached,
        pendingConfirmedCloses,
        snapshot.capital,
      ).pipe(Effect.result);
      if (outcomeEff._tag === "Failure") {
        // Guard denial (review 6312368739 #1) and definite pre-submission
        // rejection (#2: insufficient margin, leverage setup): suppress
        // this entry and its dependent modeled close, but do NOT abort
        // the bar — a held rung's stop in the same candle must still
        // execute below, and remaining fills stay unsent (restored
        // armed by the unsent-fill path). Ambiguous submissions (unknown
        // fill status) never classify as suppressible and keep the
        // rollback/reconciliation path.
        const suppression = ladderEntrySuppression(outcomeEff.failure);
        if (suppression === "guard-denied") {
          yield* Effect.logWarning(
            `[ladder] entry ${fill.side} rung ${fill.rungIndex} denied by risk guard (${ladderLiveFailureReason(outcomeEff.failure)}); entry suppressed, held-rung exits still execute`,
          );
          blockRemainingEntries();
          continue;
        }
        if (suppression === "definite-rejection") {
          yield* Effect.logWarning(
            `[ladder] entry ${fill.side} rung ${fill.rungIndex} definitively rejected (${ladderLiveFailureReason(outcomeEff.failure)}); entry suppressed, held-rung exits still execute`,
          );
          blockRemainingEntries();
          continue;
        }
        // Persist proven terminal completions before this failure
        // rolls the bar back (review 6321531160 minor).
        return yield* failAfterTerminalFlush(undefined, outcomeEff.failure);
      }
      const outcome = outcomeEff.success;
      const confirmed = outcome.fill;
      entries.push(ladderLiveEntryFromOutcome(fill, confirmed, outcome));
      confirmedFills.add(fill);
      confirmedSlotLifetimes.set(slotKey, fill.entryTimestamp);
      // Settle the revived entry's candle before any later-candle
      // order (review 6315959838 #2): a capture-only candidate
      // confirmed here opens a rung the modeled bars never carried,
      // so its fill candle's exits (both held stop and revived stop
      // together) were never evaluated. Dispatching the modeled
      // later-candle steps first would send them against the stale
      // model — the old long's T3 stop at its pre-revival boundary
      // before the T2 stop that closes both. Deferral is PER-RUNG
      // (review 6316236166): record this fill candle and keep
      // submitting its remaining eligible entries; the loop-top
      // guard fails before the first close on/after the candle or
      // later-candle step, and the end-of-loop guard below fails
      // when no such step remains. The failure path holds with
      // every confirmed same-candle entry checkpointed (fill candle
      // exit-only from checkpoint time, #6) and exits
      // recovery-retained, and the next iteration re-models the fill
      // candle first. Later candles stay eligible once it settles.
      ladderNoteRevivedDeferral(revivedDeferral, fill, closes);
      stampPendingBracketOnLiveRung(w, fill, outcome);
      if (outcome.bracketPending) {
        // STOP submitting entries after the first bracket failure
        // (review 6311806578 #2): the confirmed rung above still flows
        // through software exits below, but later rungs this bar are
        // never sent — sending another entry (whose own failure would
        // abort the bar) must not delay those exits. Unsent rungs stay
        // unfilled; their modeled closes are excluded in reconcile.
        blockRemainingEntries();
      }
    }
    // Pending original-order closes (review 6320924732 #3): every
    // independent exit this sweep could dispatch has now run (and
    // checkpointed); fail with the collected reasons so the caller
    // holds unbooked — pending rungs unsettled, cursor unadvanced.
    if (pendingCloseReasons.length > 0) {
      return yield* Effect.fail(
        new ExchangeError(pendingCloseReasons.join("; ")),
      );
    }
    // No later step triggered the deferral (the revived fill candle
    // was the batch tail): still defer per-rung so the confirmed
    // entries hold in their checkpoints with the fill candle
    // exit-only, exactly as the immediate stop did before review
    // 6316236166 let same-candle entries finish first.
    if (revivedDeferral.fromTs !== undefined) {
      return yield* Effect.fail(ladderRevivedDeferralError(revivedDeferral));
    }
    // Unsent fills are the orderable fills never confirmed (suppressed,
    // bracket-blocked, or skipped once entries blocked) — identity by
    // fill object, never reconstructed from side+index keys, which
    // collide across rung lifetimes (#2). EVERY unsent fill is restored
    // armed (review 6312080197 #2), not just fills with a modeled close:
    // with no modeled close the theoretical fill would otherwise commit
    // as filled and the next candle would skip its real entry (or later
    // send a reduce-only order for a position never opened). Geometry
    // comes from the pre-bar snapshot (#5); side bases likewise.
    //
    // EXCEPT capture-only paused-bar candidates (reviews 6315959838
    // #1 for carried, 6316236166 for provisional): they never changed
    // the model (no rung marked filled, no seed installed), so
    // restoring an armed rung for one would PLANT geometry the model
    // never had — a sweep ending on the blocked candle persisted
    // that rung even after the modeled stop cleared the side, and
    // the next candle then missed the fresh-seed entry it would
    // have taken modeled in one call (the stale provisional rung
    // suppressed the seed). Genuine model-changing unsent fills
    // (ordinary fills, flat-side provisional candidates marked
    // filled in-model) keep their armed restoration.
    const unsentFills = orderableFills.filter(
      (fill) =>
        !confirmedFills.has(fill) &&
        !supersededFills.has(fill) &&
        !(
          fill.candidateOrigin !== undefined &&
          fill.candidateModeledFilled !== true
        ),
    );
    const { excludedRungs, excludedSideBases, excludedFillLifetimes } =
      unsentRestoreGeometry(unsentFills, snapshot, w, options);
    return {
      entries,
      exits,
      excludedCloseIndexes,
      excludedRungs,
      excludedFillLifetimes,
      excludedSideBases,
    };
  });
}

interface LoadedLadderState {
  readonly state: LadderPaperState;
  readonly earlyResult?: LadderPaperIterationResult;
}

interface LadderOptionalServices {
  readonly killSwitch: Option.Option<KillSwitchService>;
  readonly circuitBreaker: Option.Option<CircuitBreakerService>;
  readonly adapter: Option.Option<FuturesExchangeAdapterService>;
  readonly riskGuard: Option.Option<RiskGuardService>;
  readonly gateway: Option.Option<MarketDataGatewayService>;
}

interface LadderStartIndex {
  readonly index?: number;
  readonly holdNote?: string;
}

function ladderHoldResult(
  state: LadderPaperState,
  note: string,
  w?: WorkingState,
  markPrice?: number,
  options?: LadderPaperTradingOptions,
  bookingStatus?: "booked" | "unbooked",
): LadderPaperIterationResult {
  const marked = w ?? stateToWorking(state);
  const result: LadderPaperIterationResult = {
    action: "hold",
    capital: toNumber(state.capital),
    peakCapital: toNumber(state.peakCapital),
    openRungs: openRungCount(marked),
    closedThisIteration: 0,
    // Derived from the state being held (review 6320349617 #4): a
    // snapshot carrying an unresolved partial exit — including one an
    // earlier sweep persisted — is unbooked until the cumulative
    // close commits, never booked by default. This covers the
    // missing-retained-candle hold, whose state is the loaded
    // snapshot itself.
    bookingStatus:
      bookingStatus ??
      (stateHasUnresolvedPartialExit(state) ? "unbooked" : "booked"),
    note,
  };
  if (markPrice === undefined || options === undefined) return result;
  const unrealizedPnl = estimateUnrealizedPnl(marked, markPrice, options);
  return {
    ...result,
    equity: toNumber(marked.capital.plus(unrealizedPnl)),
    unrealizedPnl: toNumber(unrealizedPnl),
    markPrice,
  };
}

function forceReseedLadderState(
  repo: PaperTradingRepositoryService,
  gateway: MarketDataGatewayService,
  options: LadderPaperTradingOptions,
  previous: LadderPaperState,
): Effect.Effect<LoadedLadderState, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    const candles = yield* gateway
      .fetchOHLCV(options.exchange, options.symbol, options.timeframe, 2)
      .pipe(Effect.result);
    const closePrice =
      candles._tag === "Success" && candles.success.length > 0
        ? candles.success[candles.success.length - 1].close
        : null;
    const closeTimestamp =
      candles._tag === "Success" && candles.success.length > 0
        ? candles.success[candles.success.length - 1].timestamp
        : new Date();
    // Force-reseed KEEPS the generation (review 6312080197 #8): its
    // force-close PnL is booked into the carried capital under the
    // same generation, unlike the flat fresh-capital reseed below.
    const keepGeneration = {
      stateGeneration: previous.stateGeneration ?? 0,
      generationStartedAt: previous.generationStartedAt,
    };
    if (closePrice === null || closePrice <= 0) {
      const state = { ...freshLadderState(options), ...keepGeneration };
      yield* repo.saveLadderState(state);
      return { state };
    }

    const w = stateToWorking(previous);
    const events: MutableBarEvents = { fills: [], closes: [] };
    for (const side of ["long", "short"] as const) {
      for (const rung of sideRungs(w, side)) {
        if (rung.filled) {
          closeRung(
            w,
            rung,
            closePrice,
            "max_hold",
            options,
            events,
            closeTimestamp,
          );
        }
      }
      setSideRungs(w, side, []);
    }
    w.longBase = 0;
    w.shortBase = 0;
    const state: LadderPaperState = {
      ...freshLadderState(options),
      ...keepGeneration,
      capital: w.capital,
      peakCapital: Decimal.max(w.peak, money(options.initialCapital)),
      totalWins: w.totalWins,
      totalLosses: w.totalLosses,
      lastTimestamp: previous.lastTimestamp,
    };
    if (events.closes.length === 0) {
      const freshState = { ...freshLadderState(options), ...keepGeneration };
      yield* repo.saveLadderState(freshState);
      return { state: freshState };
    }
    // One transaction (finding 3): the force-close rows, the re-seeded
    // state, the day anchor, and the pending breaker notification commit
    // together — a failure here leaves the stale ladder persisted so the
    // next load retries the mismatch instead of losing the closes. The
    // main loop's drain applies the pending notification to the breaker
    // later this same iteration (services load after loadLadderState).
    const trades = events.closes.map((close) =>
      ladderTradeFromClose(options, close),
    );
    // Same combined baseline + pool as the ordinary close path (review
    // 6309770193 #2/#6): a force-reseed close that is the day's first
    // close anchors the day with the combined opening cash, not this
    // partition's capitalBefore. The dated map rides along too
    // (review 6310696230) — scalar-only here anchored the force-close
    // day at the scalar before a normal close could use its dated value.
    const resolvedBaselines = yield* resolveLadderBaselines(options);
    yield* repo.recordLadderClose(
      state,
      trades,
      w.capital.minus(previous.capital),
      `ladder:${trades.map((t) => t.id).join("|")}`,
      undefined,
      resolvedBaselines.capital,
      ladderDailyLossPool(options),
      resolvedBaselines.byDate,
    );
    return {
      state,
      earlyResult: {
        action: "closed",
        capital: toNumber(state.capital),
        peakCapital: toNumber(state.peakCapital),
        openRungs: 0,
        closedThisIteration: events.closes.length,
        note: `config mismatch on open ladder — force-closed ${events.closes.length} stale rung(s) at ${closePrice}, re-seed next bar`,
      },
    };
  });
}

function loadLadderState(
  repo: PaperTradingRepositoryService,
  gateway: MarketDataGatewayService,
  options: LadderPaperTradingOptions,
): Effect.Effect<LoadedLadderState, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    const stored = yield* repo.getLadderState(
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    if (stored === null) {
      const state = freshLadderState(options);
      yield* repo.saveLadderState(state);
      return { state };
    }
    if (configMatchesLadderState(stored, options)) return { state: stored };
    if (isFlat(stored)) {
      // Flat reseed to FRESH capital (review 6312080197 #8): bump the
      // generation and stamp its start so pool-snapshot derivation
      // stops counting retained pre-reseed trades against the reset
      // balance. Historical rows stay for reporting only.
      const state: LadderPaperState = {
        ...freshLadderState(options),
        stateGeneration: (stored.stateGeneration ?? 0) + 1,
        generationStartedAt: new Date().toISOString(),
      };
      yield* repo.saveLadderState(state);
      return { state };
    }
    if (options.configMismatchAction === "force-reseed") {
      return yield* forceReseedLadderState(repo, gateway, options, stored);
    }
    return {
      state: stored,
      earlyResult: ladderHoldResult(
        stored,
        "config mismatch on open ladder (flat to re-seed)",
      ),
    };
  });
}

function resolveLadderStartIndex(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
  candles: readonly CandleLike[],
): LadderStartIndex {
  // Retained recovered exits first (review 6312860851 #5): a persisted
  // exit-only restriction means a candle was partially consumed by a
  // confirmed-close replay whose cursor stayed pre-candle. The pending
  // candle must be selected BEFORE the forward-only newest-candle rule
  // (and before replay-window slicing) — otherwise a newer candle that
  // does not touch the retained rung's stop would commit past it and
  // silently drop the unconfirmed exit. When the pending candle is not
  // in the fetched window, hold: never clear the marker or advance the
  // cursor past unresolved exit work. Clean starts (no pending marker)
  // keep the newest-candle rule below.
  const pendingMarkers = (state.exitOnlyCandles ?? [])
    .filter(
      (ts) =>
        Number.isFinite(ts) &&
        (state.lastTimestamp === null || ts > state.lastTimestamp.getTime()),
    )
    .sort((a, b) => a - b);
  if (pendingMarkers.length > 0) {
    const earliest = pendingMarkers[0]!;
    const pendingIndex = candles.findIndex(
      (candle) => candle.timestamp.getTime() === earliest,
    );
    return pendingIndex >= 0
      ? { index: pendingIndex }
      : {
          holdNote: `recovered candle ${new Date(earliest).toISOString()} unavailable in fetched window; retained exit pending`,
        };
  }
  const replayBars = options.replayBars ?? 0;
  if (replayBars > 0) {
    if (state.lastTimestamp === null) {
      return {
        index: Math.max(options.trendFilterPeriod, candles.length - replayBars),
      };
    }
    const nextIndex = candles.findIndex(
      (candle) => candle.timestamp.getTime() > state.lastTimestamp!.getTime(),
    );
    return nextIndex === -1
      ? { holdNote: "no new replay candle" }
      : { index: nextIndex };
  }
  if (state.lastTimestamp === null) {
    return {
      index:
        options.forwardOnly === true
          ? Math.max(0, candles.length - 1)
          : Math.max(1, options.trendFilterPeriod),
    };
  }
  const nextIndex = candles.findIndex(
    (candle) => candle.timestamp.getTime() > state.lastTimestamp!.getTime(),
  );
  return nextIndex === -1
    ? { holdNote: "no new candle" }
    : { index: nextIndex };
}

/** Merge candle groups by timestamp, oldest first (later groups win
 *  on duplicate timestamps — the targeted/page bars are at least as
 *  fresh as the initial window's copies of the same bar). */
function mergeLadderCandles(
  groups: ReadonlyArray<readonly CandleLike[]>,
): CandleLike[] {
  const byTs = new Map<number, CandleLike>();
  for (const group of groups) {
    for (const candle of group) {
      byTs.set(candle.timestamp.getTime(), candle);
    }
  }
  return [...byTs.values()].sort(
    (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
  );
}

/** The merged sequence truncated at the first timestamp gap after
 *  the pending retained candle, or undefined when the pending
 *  candle is absent. The cursor may only advance over this
 *  contiguous evaluated sequence (a later missing marker stays
 *  ahead of it). */
function contiguousLadderCandlesFromPending(
  merged: readonly CandleLike[],
  pendingTs: number,
  tfMs: number,
): CandleLike[] | undefined {
  const pendingIndex = merged.findIndex(
    (c) => c.timestamp.getTime() === pendingTs,
  );
  if (pendingIndex < 0) return undefined;
  let end = merged.length;
  for (let i = pendingIndex + 1; i < merged.length; i++) {
    const gap =
      merged[i]!.timestamp.getTime() - merged[i - 1]!.timestamp.getTime();
    if (gap !== tfMs) {
      end = i;
      break;
    }
  }
  return [...merged.slice(0, end)];
}

/** Page BACKWARD from the latest window with the Bybit end cursor
 *  (end = oldest merged bar, exclusive in the gateway) until the
 *  merged pages cover fetchStartMs — or history/a page runs out.
 *  A page adding nothing new, a short page, or the page cap ends
 *  the walk; the merged result is judged by the caller's
 *  pending/contiguity checks, never trusted blindly. */
function pageLadderBybitCandlesBackward(
  options: LadderPaperTradingOptions,
  gateway: MarketDataGatewayService,
  initial: readonly CandleLike[],
  fetchStartMs: number,
  cursorStartMs: number,
  totalBars: number,
): Effect.Effect<CandleLike[], MarketDataError> {
  return Effect.gen(function* () {
    const pageLimit = Math.min(1000, totalBars);
    let merged = mergeLadderCandles([initial]);
    let cursorMs = cursorStartMs;
    for (let page = 0; page < 1000; page++) {
      const fetched = yield* gateway.fetchOHLCV(
        options.exchange,
        options.symbol,
        options.timeframe,
        pageLimit,
        new Date(cursorMs),
      );
      if (fetched.length === 0) break;
      const before = merged.length;
      merged = mergeLadderCandles([merged, fetched]);
      if (merged.length === before) break;
      if (fetched.length < pageLimit) break;
      const oldest = merged[0]!.timestamp.getTime();
      if (oldest <= fetchStartMs) break;
      cursorMs = oldest;
    }
    return merged;
  });
}

/** Initial candle fetch plus the retained-candle targeted fetch
 *  (review 6313160180 #2): when the pending exit-only candle falls
 *  outside the latest window, fetch a window covering it plus its
 *  indicator warmup through the latest candle already seen. Cursor
 *  semantics differ per gateway (review 6313499252 #4): Binance and
 *  Bitget treat `startTime` as an inclusive window START, while the
 *  Bybit gateway sends it as `end` (a BACKWARD cursor paging older
 *  bars) — so a fetchStart before T1 can never contain T1 on Bybit.
 *  For Bybit, page BACKWARD from the latest window (end = latest
 *  + 1 bar) until the merged pages cover T1, its warmup, and every
 *  candle in between (review 6313965046 #1): replacing the latest
 *  window with a T1-ending page would skip the gap bars entirely,
 *  so a stop touched only inside the gap would never evaluate.
 *  Binance/Bitget keep the start-based fetch through the latest bar
 *  and merge it the same way. The merged sequence is truncated at
 *  the first timestamp gap after T1, so the cursor only ever
 *  advances over a contiguous evaluated sequence. If no fetch can
 *  supply T1, the hold stands — never advance past it. */
function fetchLadderCandlesAndStart(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
  gateway: MarketDataGatewayService,
): Effect.Effect<
  {
    readonly candles: ReadonlyArray<CandleLike>;
    readonly start: LadderStartIndex;
    /** True when the retained-candle fetch's contiguous cut dropped
     *  candles past the first gap (review 6314283780 #3): the returned
     *  window is a prefix of what the gateway offered, so a rollback
     *  must not treat processedThrough == last as untruncated. */
    readonly fetchTruncated: boolean;
  },
  MarketDataError
> {
  return Effect.gen(function* () {
    let candles: ReadonlyArray<CandleLike> = yield* gateway.fetchOHLCV(
      options.exchange,
      options.symbol,
      options.timeframe,
      ladderRequiredCandles(state, options),
    );
    if (candles.length === 0) {
      return {
        candles,
        start: { holdNote: "no candles" },
        fetchTruncated: false,
      };
    }
    let start = resolveLadderStartIndex(state, options, candles);
    let fetchTruncated = false;
    if (start.holdNote !== undefined) {
      const pendingTs = earliestPendingExitOnlyCandle(state);
      if (pendingTs !== undefined) {
        const tfMs = timeframeMs(options.timeframe);
        const warmupBars = ladderWarmupBars(options) + 1;
        const fetchStartMs = pendingTs - warmupBars * tfMs;
        const fetchStart = new Date(fetchStartMs);
        const lastTs = candles[candles.length - 1]!.timestamp.getTime();
        // Bybit's gateway cursor is an END boundary (see the doc
        // above): page backward from the latest window so the merged
        // pages cover the warmup, T1, and the whole gap through the
        // latest bar. Start-cursor gateways (Binance/Bitget) fetch
        // forward from fetchStart through the latest bar in one call.
        const bybitEndCursor = options.exchange
          .toLowerCase()
          .startsWith("bybit");
        const totalBars = Math.max(
          2,
          Math.ceil((lastTs - fetchStartMs) / tfMs) + 2,
        );
        let merged: ReadonlyArray<CandleLike>;
        if (bybitEndCursor) {
          merged = yield* pageLadderBybitCandlesBackward(
            options,
            gateway,
            candles,
            fetchStartMs,
            lastTs + tfMs,
            totalBars,
          );
        } else {
          const targeted = yield* gateway.fetchOHLCV(
            options.exchange,
            options.symbol,
            options.timeframe,
            totalBars,
            fetchStart,
          );
          merged = mergeLadderCandles([candles, targeted]);
        }
        const contiguous = contiguousLadderCandlesFromPending(
          merged,
          pendingTs,
          tfMs,
        );
        if (contiguous !== undefined) {
          fetchTruncated = contiguous.length < merged.length;
          candles = contiguous;
          start = resolveLadderStartIndex(state, options, candles);
        }
      }
    }
    return { candles, start, fetchTruncated };
  });
}

function loadLadderOptionalServices(): Effect.Effect<LadderOptionalServices> {
  return Effect.gen(function* () {
    return {
      killSwitch: yield* Effect.serviceOption(KillSwitch),
      circuitBreaker: yield* Effect.serviceOption(CircuitBreaker),
      adapter: yield* Effect.serviceOption(FuturesExchangeAdapter),
      riskGuard: yield* Effect.serviceOption(RiskGuard),
      gateway: yield* Effect.serviceOption(MarketDataGateway),
    };
  });
}

/**
 * Live-only safety guard: an orphaned venue position with no open rung is
 * closed, and any unconfirmed close holds the iteration instead of trading on
 * top of live exposure. Returns a hold result when the iteration must stop.
 */
function guardOrphanPosition(
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  services: LadderOptionalServices,
): Effect.Effect<LadderPaperIterationResult | null, never> {
  return Effect.gen(function* () {
    if (options.isLive !== true || Option.isNone(services.adapter)) return null;
    const productType = options.productType ?? "USDT-FUTURES";
    const realPosition = yield* services.adapter.value
      .getPosition(options.symbol, productType)
      .pipe(Effect.result);
    if (realPosition._tag === "Failure") return null;
    const position = realPosition.success;
    if (position === null || !(Number(position.quantity) > 0)) return null;
    if (openRungCount(w) !== 0) return null;

    const closed = yield* services.adapter.value
      .closePosition({
        symbol: options.symbol,
        side: position.side === "long" ? "sell" : "buy",
        productType,
        marginMode: options.marginMode ?? "isolated",
        leverage: Math.max(1, options.leverage ?? 1),
        size: position.quantity,
      })
      .pipe(Effect.result);
    const closeFailure = describeCloseFailure(closed, position.quantity);
    if (closeFailure === undefined) return null;
    return ladderHoldResult(
      state,
      `orphan position close not confirmed: ${closeFailure}`,
      w,
    );
  });
}

/** Why an orphan close is not confirmed, or undefined when it fully filled. */
function describeCloseFailure(
  closed: Result.Result<FuturesOrderFill | null, ExchangeError>,
  quantity: Decimal,
): string | undefined {
  if (Result.isFailure(closed)) return closed.failure.reason;
  if (closed.success === null) return "close returned no fill";
  if (!closed.success.filledQty.greaterThan(0)) {
    return `no confirmed fill for ${quantity.toString()}`;
  }
  if (!closed.success.filledQty.greaterThanOrEqualTo(quantity)) {
    return `partial close ${closed.success.filledQty.toString()} of ${quantity.toString()}`;
  }
  return undefined;
}

/**
 * entriesBlocked for the bar machine (#3/C): breaker/drain OR a failed
 * entry-read probe suppresses seeding/fills while held-rung exits
 * still evaluate and execute.
 */
function ladderEntriesBlocked(
  guard: LadderGuardResult,
  drainBlocked: boolean,
  bracketBlocked?: boolean,
): boolean {
  return (
    guard.breakerOpen ||
    drainBlocked ||
    bracketBlocked === true ||
    guard.entryReadFailure !== undefined
  );
}

interface LadderGuardResult {
  readonly early: LadderPaperIterationResult | null;
  readonly breakerOpen: boolean;
  /** Scoped daily PnL/count/baseline read failure (review 6309770193
   *  #3/C): new entries are blocked this iteration, but filled-rung
   *  exits still evaluate — the bar machine receives entriesBlocked
   *  instead of the executor aborting before any close is sent. */
  readonly entryReadFailure?: string;
}

/** Entry block reason when a watchlist pool's combined opening balance
 *  is unverified and no day anchor is stored (review 6310696230). */
function watchlistBaselineBlock(
  options: LadderPaperTradingOptions,
  repo: PaperTradingRepositoryService,
): Effect.Effect<string | undefined, never, never> {
  return Effect.gen(function* () {
    const pool = ladderDailyLossPool(options);
    if (!pool.startsWith("ladder-wl:")) return undefined;
    const resolved = yield* resolveLadderBaselines(options);
    const todayKey = new Date().toISOString().slice(0, 10);
    const hasTodayBaseline = resolved.byDate?.has(todayKey) ?? false;
    if (resolved.capital !== undefined || hasTodayBaseline) return undefined;
    const storedResult =
      repo.getAnchoredStartOfDayCapital === undefined
        ? null
        : yield* repo
            .getAnchoredStartOfDayCapital(new Date(), pool)
            .pipe(Effect.result);
    if (
      storedResult === null ||
      storedResult._tag === "Failure" ||
      storedResult.success === null
    ) {
      return "combined watchlist baseline unverified (a member booked balance is unreadable) — new entries blocked until verified";
    }
    return undefined;
  });
}

function guardLadderIteration(
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
): Effect.Effect<LadderGuardResult, CircuitBreakerError | KillSwitchError> {
  return Effect.gen(function* () {
    if (
      Option.isSome(services.killSwitch) &&
      (yield* services.killSwitch.value.isEngaged())
    ) {
      return {
        early: ladderHoldResult(state, "ladder held: kill switch engaged", w),
        breakerOpen: false,
      };
    }
    // Entry-read pre-check (#3/C): probe the same scoped count/PnL/
    // baseline reads the live fill guard performs, BEFORE the bar loop.
    // A failure blocks seeding/fills via entriesBlocked while held-rung
    // stops/targets still evaluate and execute this iteration — the
    // executor used to discover the failure mid-bar and abort before
    // any close, and the rollback then advanced the candle cursor past
    // the unprocessed stop.
    let entryReadFailure: string | undefined;
    if (options.isLive === true) {
      const probeDate = new Date();
      const dailyPool = ladderDailyLossPool(options);
      const countProbe = yield* repo
        .countTradesForDate(probeDate, dailyPool)
        .pipe(Effect.result);
      const pnlProbe = yield* repo
        .getTodayRealizedPnl(probeDate, dailyPool)
        .pipe(Effect.result);
      const resolvedBaseline = (yield* resolveLadderBaselines(options)).capital;
      const baselineProbe = yield* repo
        .getStartOfDayCapital(
          probeDate,
          resolvedBaseline ?? w.capital,
          dailyPool,
        )
        .pipe(Effect.result);
      for (const probe of [countProbe, pnlProbe, baselineProbe]) {
        if (probe._tag === "Failure") {
          entryReadFailure = probe.failure.reason;
          break;
        }
      }
    }
    // Watchlist baseline verification (review 6310696230): a
    // "ladder-wl:" pool with neither a verified combined opening
    // balance nor a stored day anchor must not admit new entries —
    // a close booked now would anchor the whole watchlist. Filled-rung
    // exits still evaluate via entriesBlocked (entryReadFailure).
    if (entryReadFailure === undefined) {
      entryReadFailure = yield* watchlistBaselineBlock(options, repo);
    }
    // Pool-scoped latch (review 6310298142 #7): only a trip booked
    // under THIS watchlist's pool blocks its entries; the kill switch
    // above stays global.
    // A failed isOpen read (e.g. the migration-stamp query, review
    // 6312080197 #9) fails closed for ENTRIES without aborting the
    // iteration: convert it to an entry block (breakerOpen +
    // entryReadFailure) so candle fetching and held-rung stop
    // evaluation still run this iteration, exactly like the
    // post-fetch re-read below. The stamp error stays visible in
    // entryReadFailure.
    let breakerOpen = false;
    if (Option.isSome(services.circuitBreaker)) {
      const latch = yield* services.circuitBreaker.value
        .isOpen(ladderDailyLossPool(options))
        .pipe(Effect.result);
      if (latch._tag === "Success") {
        breakerOpen = latch.success;
      } else {
        breakerOpen = true;
        entryReadFailure ??= latch.failure.reason;
      }
    }
    if (entryReadFailure !== undefined && openRungCount(w) === 0) {
      // Flat: nothing to manage, hold outright (entry fail-closed).
      return {
        early: ladderHoldResult(
          state,
          `ladder held: entry daily-risk read failed (${entryReadFailure}) — new entries blocked`,
          w,
        ),
        breakerOpen,
        entryReadFailure,
      };
    }
    if (breakerOpen && openRungCount(w) === 0) {
      // Flat: nothing to manage, so hold outright. With rungs open the
      // breakerOpen flag rides into advanceLadderBar instead (finding 2):
      // seeding/fills are blocked there, but filled-rung exits still run —
      // the same posture as the grid engine (state-machines.md RISK-02: a
      // daily loss limit must never keep a losing position open). The old
      // flat-only check let the whole bar through, fills included, whenever
      // any rung was open.
      return {
        early: ladderHoldResult(state, "ladder held: circuit breaker open", w),
        breakerOpen,
        entryReadFailure,
      };
    }
    if (options.isLive === true) {
      const blockedUntil = agreementBlockedUntil.get(options.symbol) ?? 0;
      if (blockedUntil > Date.now()) {
        return {
          early: ladderHoldResult(
            state,
            "symbol blocked: trading terms not accepted (110126) — sign the agreement in the exchange UI",
            w,
          ),
          breakerOpen,
          entryReadFailure,
        };
      }
    }
    const orphan = yield* guardOrphanPosition(options, state, w, services);
    return { early: orphan, breakerOpen, entryReadFailure };
  });
}

function rollbackWorkingState(
  target: WorkingState,
  snapshot: WorkingState,
): void {
  target.capital = snapshot.capital;
  target.peak = snapshot.peak;
  target.totalWins = snapshot.totalWins;
  target.totalLosses = snapshot.totalLosses;
  target.longRungs = snapshot.longRungs;
  target.shortRungs = snapshot.shortRungs;
  target.longBase = snapshot.longBase;
  target.shortBase = snapshot.shortBase;
  target.paused = snapshot.paused;
  target.pauseElapsed = snapshot.pauseElapsed;
  target.provisionalPaused = snapshot.provisionalPaused;
}

/**
 * Persist ladder state with retries, then engage the kill switch.
 *
 * A confirmed venue fill whose state write never lands leaves a real position
 * the ledger does not know about; the next bar cannot reconcile it and the
 * orphan guard only recovers the "no rungs" case (state-machines.md L8).
 * Mirrors the grid engine's saveGridStateWithRetry.
 */
/** Outcome of a checkpoint save attempt (review 6312860851 #11): the
 *  engagement leg is reported EXACTLY — a failed-to-persist engage (the
 *  in-process mirror stays engaged but a restart reads the disengaged
 *  row) or an uninstalled switch must never be reported as a successful
 *  "KILL SWITCH ENGAGED". */
type LadderStateSaveOutcome = {
  readonly saved: boolean;
  readonly killSwitchEngagement:
    | "engaged"
    | "engage-failed"
    | "unavailable"
    | "not-needed";
};

function saveLadderStateWithRetry(
  repo: PaperTradingRepositoryService,
  killSwitch: Option.Option<KillSwitchService>,
  state: LadderPaperState,
  failReason: string,
): Effect.Effect<LadderStateSaveOutcome, never> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = yield* repo.saveLadderState(state).pipe(Effect.result);
      if (saved._tag === "Success") {
        return { saved: true, killSwitchEngagement: "not-needed" } as const;
      }
      // Observable retries (review 6312368739 A7): never succeed silently
      // after failed checkpoint saves.
      yield* Effect.logWarning(
        `[ladder] state save attempt ${attempt + 1} failed (${failReason}): ${saved.failure instanceof Error ? saved.failure.message : String(saved.failure)}`,
      );
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    if (Option.isNone(killSwitch)) {
      return { saved: false, killSwitchEngagement: "unavailable" } as const;
    }
    const engaged = yield* killSwitch.value
      .engage(failReason)
      .pipe(Effect.result);
    if (engaged._tag === "Failure") {
      yield* Effect.logWarning(
        `[ladder] kill-switch engage FAILED to persist (${failReason}): ${ladderLiveFailureReason(engaged.failure)} — this process stays engaged in-memory, but a restart can read the disengaged row`,
      );
      return { saved: false, killSwitchEngagement: "engage-failed" } as const;
    }
    return { saved: false, killSwitchEngagement: "engaged" } as const;
  });
}

/** Report prefix for a failed checkpoint save (#11): "ENGAGED" only when
 *  engagement actually persisted. */
function killSwitchEngagementNote(
  engagement: LadderStateSaveOutcome["killSwitchEngagement"],
  reason: string,
): string {
  switch (engagement) {
    case "engaged":
      return `KILL SWITCH ENGAGED: ${reason}`;
    case "engage-failed":
      return `KILL SWITCH ENGAGE FAILED TO PERSIST: ${reason}; this process stays engaged in-memory, but a restart may read the switch as disengaged — manual reconciliation REQUIRED before trading resumes`;
    case "unavailable":
      return `NO KILL SWITCH INSTALLED (engagement unavailable): ${reason}`;
    case "not-needed":
      return reason;
  }
}

/**
 * Engagement note for an unretained confirmed exit (review
 * 6319523445 #6): a failed partial checkpoint already attempted
 * engagement inside saveLadderStateWithRetry and threaded its exact
 * outcome — report it verbatim. Only when no attempt was made
 * (recovery-insert path) does this engage, once, capturing
 * engage-failed distinctly from engaged. A persisted engagement
 * in ANY entry wins over the mixed case (review 6322651496 #3):
 * `engaged = 1` is already stored, so a later reason-update
 * failure must never be reported as disengaged — but one
 * idempotent re-engage persists the combined reason naming every
 * held order (review 6322993542 #5).
 */
function unretainedExitEngagementNote(
  services: LadderOptionalServices,
  exits: readonly UnretainedConfirmedExit[],
): Effect.Effect<string, KillSwitchError, never> {
  // Every unretained order is identified (review 6322209334 #2):
  // the singular wording is preserved for one exit; several list
  // each order id and recovery id so reconciliation never sees
  // only the last failure.
  const reason =
    exits.length === 1
      ? `confirmed ladder rung exit ${exits[0]!.orderId} could not be recovery-persisted (${exits[0]!.recoveryId}); manual reconciliation required`
      : `confirmed ladder rung exits ${exits.map((exit) => exit.orderId).join(", ")} could not be recovery-persisted (${exits.map((exit) => exit.recoveryId).join(", ")}); manual reconciliation required`;
  return Effect.gen(function* () {
    // A persisted engagement anywhere in the map is preserved
    // verbatim (review 6322651496 #3): the first successful engage
    // already set `engaged = 1` in the single kill-switch row, and a
    // later failed reason update (or a sibling exit that never
    // attempted engagement) cannot undo that write. Reporting
    // "engage failed" here would falsely warn that a restart may
    // read the switch disengaged.
    //
    // Combined reason (review 6322993542 #5): attempt one more
    // engage() with the combined reason naming EVERY held order —
    // KillSwitchSQLite.engage is a single idempotent UPDATE
    // (engaged=1, reason=?), so a second call when already engaged
    // only rewrites reason/updated_at. Its outcome never
    // downgrades the report: success persists the combined
    // reason; failure leaves the first persisted engagement (and
    // its earlier reason) in force, reported as ENGAGED with the
    // reason-update shortfall logged.
    if (exits.some((exit) => exit.killSwitchEngagement === "engaged")) {
      // Single-exit threaded engagements already stored a reason
      // naming that order — no reason update is owed.
      if (exits.length > 1 && Option.isSome(services.killSwitch)) {
        const reasonEngaged = yield* services.killSwitch.value
          .engage(reason)
          .pipe(Effect.result);
        if (reasonEngaged._tag === "Success") {
          yield* Effect.logWarning(
            `[ladder] kill-switch already engaged; combined reason persisted for ${exits.map((exit) => exit.orderId).join(", ")}`,
          );
        } else {
          yield* Effect.logWarning(
            `[ladder] kill-switch combined-reason update did NOT persist (${ladderLiveFailureReason(reasonEngaged.failure)}): the halt remains persisted (engaged=1 from the first engage) but the stored reason may name only the earlier order(s) — after restart getReason() can be incomplete; reporting ENGAGED, manual reconciliation required`,
          );
        }
      } else if (exits.length > 1) {
        yield* Effect.logWarning(
          `[ladder] kill-switch engagement already persisted (engaged=1) for ${exits.map((exit) => exit.orderId).join(", ")}; no kill switch installed to persist the combined reason — the stored restart reason may name only the earlier order(s); reporting ENGAGED, manual reconciliation required`,
        );
      }
      return killSwitchEngagementNote("engaged", reason);
    }
    // Threaded outcomes verbatim when EVERY exit already attempted
    // engagement: report the worst of them, never re-engage. A
    // failed-to-persist engage outranks unavailable, which
    // outranks a persisted engagement.
    if (exits.every((exit) => exit.killSwitchEngagement !== undefined)) {
      const threaded = exits.map((exit) => exit.killSwitchEngagement!);
      const worst = threaded.includes("engage-failed")
        ? "engage-failed"
        : threaded.includes("unavailable")
          ? "unavailable"
          : threaded.includes("engaged")
            ? "engaged"
            : "not-needed";
      return killSwitchEngagementNote(worst, reason);
    }
    if (Option.isNone(services.killSwitch)) {
      return killSwitchEngagementNote("unavailable", reason);
    }
    const engaged = yield* services.killSwitch.value
      .engage(reason)
      .pipe(Effect.result);
    return killSwitchEngagementNote(
      engaged._tag === "Success" ? "engaged" : "engage-failed",
      reason,
    );
  });
}

/**
 * Replay committed closes whose breaker notification never landed (crash or
 * write failure after recordLadderClose's transaction). Runs before the
 * guard reads isOpen, so a replayed loss is visible to this iteration's
 * entry block. Idempotent by notification id (PR #490 findings 1 and 3).
 */
function drainPendingLadderBreakerNotifications(
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  pool?: string,
): Effect.Effect<boolean, PaperTradingRepositoryError | CircuitBreakerError> {
  return Effect.gen(function* () {
    // FIFO, stop at first failure: returns entriesBlocked (true when a
    // notification remains pending or delivery/cleanup failed). The caller
    // must NOT abort on this: filled-rung exits still evaluate below.
    if (Option.isNone(services.circuitBreaker)) return false;
    // Pool-scoped drain (review 6311517190 #7): an unresolved loss in
    // ANOTHER pool must never block this pool's entries or strand its
    // ready rows. Finalize anchor-pending rows whose pool day has now
    // settled (6311103299 #3) BEFORE reading the queue, so retained
    // losses are stamped with their ledger-derived opening and
    // delivered in order. The drain also reconstructs a first deferred
    // day's opening from the cash+ledger snapshot when no earlier
    // anchor exists (review 6311517190 #5/#8) — provider recovery
    // alone delivers the retained row with no new close required.
    if (repo.resolveDeferredBreakerNotifications !== undefined) {
      yield* repo.resolveDeferredBreakerNotifications(pool).pipe(Effect.result);
    }
    const pending = yield* repo.listPendingBreakerNotifications(pool);
    for (const notification of pending) {
      if (notification.anchorPending === true) {
        // Unresolved opening balance: never deliver with a placeholder
        // capital, and never let a LATER row jump ahead of this retained
        // loss. Block entries; filled-rung exits still evaluate.
        yield* Effect.logWarning(
          `[ladder] breaker drain stopped at anchor-pending ${notification.id}; retained for anchor resolution, entries blocked, exits still evaluated`,
        );
        return true;
      }
      // Original UTC day, not today (finding 5).
      const applied = yield* services.circuitBreaker.value
        .recordTradeResult(
          notification.realizedPnl,
          notification.startOfDayCapital,
          notification.id,
          notification.date,
          notification.pool,
        )
        .pipe(Effect.result);
      if (applied._tag === "Failure") {
        yield* Effect.logWarning(
          `[ladder] breaker drain stopped at ${notification.id}; notification retained, entries blocked, exits still evaluated`,
        );
        return true;
      }
      const deleted = yield* repo
        .deleteBreakerNotification(notification.id)
        .pipe(Effect.result);
      if (deleted._tag === "Failure") {
        yield* Effect.logWarning(
          `[ladder] breaker notification ${notification.id} applied but cleanup failed; retained for next drain`,
        );
        return true;
      }
    }
    return false;
  });
}

/**
 * Persist the atomic ladder close (state + trade rows + day anchor + pending
 * breaker notification) with the same retry-then-kill posture as
 * saveLadderStateWithRetry. Safe to retry: the transaction either commits
 * whole or not at all, and the trade rows are INSERT OR IGNORE.
 */
function recordLadderCloseWithRetry(
  repo: PaperTradingRepositoryService,
  _killSwitch: Option.Option<KillSwitchService>,
  state: LadderPaperState,
  trades: readonly LadderPaperTrade[],
  breakerPnl: Decimal,
  notificationId: string,
  _failReason: string,
  recoveryId?: string | readonly string[],
  baselineCapital?: Decimal,
  pool?: string,
  baselineByDate?: ReadonlyMap<string, Decimal>,
): Effect.Effect<
  readonly BreakerNotificationPending[] | null,
  KillSwitchError
> {
  // Does NOT engage the kill switch: the caller first persists a recovery
  // payload for a venue-confirmed close, then engages. Engaging here would
  // latch the halt before the evidence was durable.
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = yield* repo
        .recordLadderClose(
          state,
          trades,
          breakerPnl,
          notificationId,
          recoveryId,
          baselineCapital,
          pool,
          baselineByDate,
        )
        .pipe(Effect.result);
      if (saved._tag === "Success") return saved.success;
      yield* Effect.logWarning(
        `[ladder] recordLadderClose ${notificationId} attempt ${attempt + 1} failed: ${
          saved.failure instanceof Error
            ? saved.failure.message
            : String(saved.failure)
        }`,
      );
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    return null;
  });
}

interface LadderRecoveryPayload {
  readonly state: LadderPaperState;
  readonly trades: readonly LadderPaperTrade[];
  readonly breakerPnl: Decimal;
  readonly notificationId: string;
  /**
   * The snapshot's pause counter is already SETTLED (post-batch,
   * bars elapsed accounted — review 6314892115 #10): replay preserves
   * it verbatim instead of restoring a fresh loss pause from the
   * trades. Only the completed-batch fallback payload carries this;
   * incremental per-rung payloads omit it. Legacy payloads without
   * the marker are classified by snapshot cursor (see
   * ladderPauseIsSettled).
   */
  readonly pauseSettled?: boolean;
  /**
   * Monotonic per-append snapshot sequence within one live-execution
   * batch (review 6321896208 #1): replay applies single-trade
   * snapshots in WRITE order, never in created_at/id order — two
   * flush inserts in the same millisecond carry successive balances
   * (96 then 93) and the later snapshot must win. Absent on legacy
   * payloads and the completed-batch fallback (which replays first
   * and covers its per-rung rows by trade id).
   */
  readonly snapshotSeq?: number;
  /** Dated combined opening-cash baseline captured at retain time
   *  (review 6309770193 #2/#8): replay must anchor the close's UTC day
   *  with THIS value, not a later day's recomputed sum. */
  readonly baselineCapital?: Decimal;
  /** Per-UTC-day opening balances captured at retain time (#6). */
  readonly baselineByDate?: ReadonlyMap<string, Decimal>;
  /** Per-watchlist daily-loss pool captured at retain time (#1). */
  readonly dailyLossPool?: string;
}

function serializeLadderRecovery(
  state: LadderPaperState,
  trades: readonly LadderPaperTrade[],
  breakerPnl: Decimal,
  notificationId: string,
  extras?: {
    readonly baselineCapital?: Decimal;
    readonly baselineByDate?: ReadonlyMap<string, Decimal>;
    readonly dailyLossPool?: string;
    readonly pauseSettled?: boolean;
    readonly snapshotSeq?: number;
  },
): string {
  return JSON.stringify({
    kind: "ladder-close",
    state: JSON.parse(JSON.stringify(state)) as unknown,
    trades: trades.map((t) => ({
      ...t,
      entryPrice: t.entryPrice.toString(),
      exitPrice: t.exitPrice.toString(),
      capitalBefore: t.capitalBefore.toString(),
      capitalAfter: t.capitalAfter.toString(),
      pnl: t.pnl.toString(),
      pnlPct: t.pnlPct.toString(),
      entryFilledQty: t.entryFilledQty?.toString(),
      exitFilledQty: t.exitFilledQty?.toString(),
      entryFee: t.entryFee?.toString(),
      exitFee: t.exitFee?.toString(),
      openedAt: t.openedAt.toISOString(),
      closedAt: t.closedAt.toISOString(),
      candidateLockAt: t.candidateLockAt?.toISOString(),
      datasetCutoffAt: t.datasetCutoffAt?.toISOString(),
      entryOpenedAt: t.entryOpenedAt?.toISOString(),
      // Pause eligibility rides the recovery payload (review
      // 6315959838 #5); `false` must survive serialization (only
      // `undefined` is dropped by JSON.stringify).
      pauseEligible: t.pauseEligible,
    })),
    breakerPnl: breakerPnl.toString(),
    notificationId,
    baselineCapital: extras?.baselineCapital?.toString(),
    baselineByDate:
      extras?.baselineByDate === undefined
        ? undefined
        : Object.fromEntries(
            [...extras.baselineByDate].map(([d, v]) => [d, v.toString()]),
          ),
    dailyLossPool: extras?.dailyLossPool,
    pauseSettled: extras?.pauseSettled,
    snapshotSeq: extras?.snapshotSeq,
  });
}

/**
 * Strict recovery-payload validation (finding 2/4): decode at the
 * boundary with a schema (a payload with the right `kind` but missing/
 * mistyped fields fails decode), then check the semantic invariants a
 * schema cannot express. Rejected payloads take the existing
 * manual-reconciliation path with the recovery row retained — never
 * booked and deleted, which would strand a live rung whose `filled`
 * flag is missing outside stop/target evaluation forever.
 */
const ladderDecimalText = S.String.check(
  S.makeFilter<string>(
    (value) => {
      try {
        return money(value).isFinite();
      } catch {
        return false;
      }
    },
    { message: "must be a finite decimal" },
  ),
);
const ladderIsoTimestamp = S.String.check(
  S.makeFilter<string>((value) => !Number.isNaN(Date.parse(value)), {
    message: "must be an ISO timestamp",
  }),
);
const ladderNonEmpty = S.String.check(S.isMinLength(1));

const ladderRecoveryRungSchema = S.Struct({
  rungIndex: S.Finite,
  side: S.Union([S.Literal("long"), S.Literal("short")]),
  level: S.Finite,
  step: S.Finite,
  filled: S.Boolean,
  entryPrice: S.Finite,
  entryBar: S.Finite,
  entryTimestamp: S.Finite,
  filledQty: S.optional(S.Finite),
  filledQtyExact: S.optional(ladderDecimalText),
  // Remaining quantity + cumulative partial-exit evidence (review
  // 6317119584 #1): serialized with the rung so a payload built after
  // a partial exit replays the remainder tracking verbatim.
  remainingQtyExact: S.optional(ladderDecimalText),
  partialExitQtyExact: S.optional(ladderDecimalText),
  partialExitComponentExact: S.optional(ladderDecimalText),
  partialExitFeeExact: S.optional(ladderDecimalText),
  // Outstanding partial-close order snapshot (review 6319523445 #2).
  partialCloseOrderId: S.optional(ladderNonEmpty),
  partialCloseOrderQtyExact: S.optional(ladderDecimalText),
  partialCloseOrderNotionalExact: S.optional(ladderDecimalText),
  partialCloseOrderFeeExact: S.optional(ladderDecimalText),
  // Triggering candle of the outstanding order (review 6319523445
  // #2): optional so legacy payloads (order snapshot without the
  // stamp) still decode; validated positive when present.
  partialCloseTriggerTimestamp: S.optional(S.Finite),
  // Original exit reason + pause eligibility (review 6322651496 #2):
  // optional so legacy payloads still decode; validated as a member
  // of the partial-evidence set below.
  partialCloseReason: S.optional(
    S.Union([
      S.Literal("target"),
      S.Literal("stop"),
      S.Literal("liquidation"),
      S.Literal("max_hold"),
    ]),
  ),
  partialClosePauseEligible: S.optional(S.Boolean),
  entryFillSource: S.optional(S.Literal("live")),
  entryOrderId: S.optional(S.String),
  entryFee: S.optional(ladderDecimalText),
  // Pending venue bracket marker + first-submitted prices (review
  // 6311806578 #3): serialized with the rung, must survive decode or a
  // replayed close booking wipes a surviving rung's retry marker.
  bracketPending: S.optional(S.Boolean),
  bracketTakeProfit: S.optional(S.Finite),
  bracketStopLoss: S.optional(S.Finite),
  positionFraction: S.optional(S.Finite),
});

const ladderRecoveryStateSchema = S.Struct({
  exchange: ladderNonEmpty,
  symbol: ladderNonEmpty,
  timeframe: ladderNonEmpty,
  initialCapital: S.Finite,
  capital: ladderDecimalText,
  peakCapital: ladderDecimalText,
  totalWins: S.Finite,
  totalLosses: S.Finite,
  longRungs: S.Array(ladderRecoveryRungSchema),
  shortRungs: S.Array(ladderRecoveryRungSchema),
  longBase: S.Finite,
  shortBase: S.Finite,
  paused: S.Finite,
  gridStepPct: S.Finite,
  gridMaxGrids: S.Finite,
  gridPauseAfterLossBars: S.Finite,
  rungs: S.Finite,
  targetRatio: S.Finite,
  onlyWithTrend: S.Boolean,
  chopGateAdxThreshold: S.Finite,
  maxHoldBars: S.Finite,
  stopRatio: S.optional(S.Finite),
  conservativeIntrabar: S.optional(S.Boolean),
  stateGeneration: S.optional(S.Finite),
  generationStartedAt: S.optional(S.String),
  checkpointRevision: S.optional(S.Finite),
  exitOnlyCandles: S.optional(S.Array(S.Finite)),
  pauseConsumedCandles: S.optional(S.Array(S.Finite)),
  lastTimestamp: S.NullishOr(ladderIsoTimestamp),
  updatedAt: ladderIsoTimestamp,
});

const ladderRecoveryTradeSchema = S.Struct({
  id: ladderNonEmpty,
  exchange: S.String,
  symbol: S.String,
  timeframe: S.String,
  side: S.Union([S.Literal("long"), S.Literal("short")]),
  rungIndex: S.Finite,
  entryPrice: ladderDecimalText,
  exitPrice: ladderDecimalText,
  capitalBefore: ladderDecimalText,
  capitalAfter: ladderDecimalText,
  pnl: ladderDecimalText,
  pnlPct: ladderDecimalText,
  exitReason: S.Union([
    S.Literal("target"),
    S.Literal("stop"),
    S.Literal("liquidation"),
    S.Literal("max_hold"),
  ]),
  openedAt: ladderIsoTimestamp,
  closedAt: ladderIsoTimestamp,
  pauseEligible: S.optional(S.Boolean),
  fillSource: S.optional(S.Union([S.Literal("simulated"), S.Literal("live")])),
  entryOrderId: S.optional(S.String),
  exitOrderId: S.optional(S.String),
  entryFilledQty: S.optional(ladderDecimalText),
  exitFilledQty: S.optional(ladderDecimalText),
  entryFee: S.optional(ladderDecimalText),
  exitFee: S.optional(ladderDecimalText),
  strategyConfigFingerprint: S.optional(S.String),
  cohortId: S.optional(S.String),
  candidateLockAt: S.optional(ladderIsoTimestamp),
  datasetCutoffAt: S.optional(ladderIsoTimestamp),
  entryOpenedAt: S.optional(ladderIsoTimestamp),
  executionEnvironment: S.optional(
    S.Union([
      S.Literal("bitget-demo"),
      S.Literal("bitget-live"),
      S.Literal("bybit-demo"),
      S.Literal("bybit-live"),
    ]),
  ),
});

const ladderRecoverySchema = S.Struct({
  kind: S.Literal("ladder-close"),
  state: ladderRecoveryStateSchema,
  trades: S.Array(ladderRecoveryTradeSchema),
  breakerPnl: ladderDecimalText,
  notificationId: ladderNonEmpty,
  baselineCapital: S.optional(ladderDecimalText),
  baselineByDate: S.optional(S.Record(S.String, ladderDecimalText)),
  dailyLossPool: S.optional(ladderNonEmpty),
  pauseSettled: S.optional(S.Boolean),
  snapshotSeq: S.optional(S.Finite),
});

type LadderRecoveryDecoded = typeof ladderRecoverySchema.Type;

function validLadderRecoveryNumbers(decoded: LadderRecoveryDecoded): boolean {
  const st = decoded.state;
  const nonNegativeInt = (v: number): boolean => Number.isInteger(v) && v >= 0;
  return (
    st.initialCapital > 0 &&
    st.gridStepPct > 0 &&
    st.rungs > 0 &&
    nonNegativeInt(st.totalWins) &&
    nonNegativeInt(st.totalLosses) &&
    nonNegativeInt(st.paused)
  );
}

/** Partial-exit quantity evidence for one recovery rung (reviews
 *  6317119584 #1, 6319523445 #4): when ANY partial-exit field is
 *  present the evidence must be complete and add up EXACTLY —
 *  `filledQtyExact == remainingQtyExact + partialExitQtyExact` in
 *  Decimal identity (10 != 6 + 7), component/fee present, fee
 *  non-negative, and the outstanding-order snapshot, when present,
 *  complete with its cumulative quantity inside the exited total.
 *  Untouched rungs (no partial fields) validate as before. Anything
 *  else is malformed: the payload is rejected fail-closed (row
 *  retained for manual reconciliation), never replay-preserved. */
/** Outstanding-order snapshot validation (review 6319523445 #2):
 *  all-or-nothing, positive quantities inside the cumulative exited
 *  total. Absent snapshot is valid (pre-#2 checkpoints). */
function validLadderRecoveryOrderSnapshot(
  rung: LadderRecoveryDecoded["state"]["longRungs"][number],
  partialQty: Decimal,
): boolean {
  const fields = [
    rung.partialCloseOrderId,
    rung.partialCloseOrderQtyExact,
    rung.partialCloseOrderNotionalExact,
    rung.partialCloseOrderFeeExact,
  ];
  if (fields.every((f) => f === undefined)) return true;
  if (fields.some((f) => f === undefined)) return false;
  const orderQty = money(rung.partialCloseOrderQtyExact!);
  const orderNotional = money(rung.partialCloseOrderNotionalExact!);
  const orderFee = money(rung.partialCloseOrderFeeExact!);
  if (!orderQty.greaterThan(0) || orderQty.greaterThan(partialQty)) {
    return false;
  }
  return !orderNotional.lessThan(0) && !orderFee.lessThan(0);
}

function validLadderRecoveryPartialQty(
  rung: LadderRecoveryDecoded["state"]["longRungs"][number],
  exactQty: Decimal | undefined,
): boolean {
  const partialFields = [
    rung.remainingQtyExact,
    rung.partialExitQtyExact,
    rung.partialExitComponentExact,
    rung.partialExitFeeExact,
    rung.partialCloseOrderId,
    rung.partialCloseOrderQtyExact,
    rung.partialCloseOrderNotionalExact,
    rung.partialCloseOrderFeeExact,
    rung.partialCloseTriggerTimestamp,
    rung.partialCloseReason,
    rung.partialClosePauseEligible,
  ];
  if (partialFields.every((f) => f === undefined)) return true;
  // Complete evidence: the original held quantity plus all four
  // cumulative fields must be present to prove the identity.
  const cumulativeFields = [
    exactQty,
    rung.remainingQtyExact,
    rung.partialExitQtyExact,
    rung.partialExitComponentExact,
    rung.partialExitFeeExact,
  ];
  if (cumulativeFields.some((f) => f === undefined)) return false;
  const remainingQty = money(rung.remainingQtyExact!);
  const partialQty = money(rung.partialExitQtyExact!);
  const partialFee = money(rung.partialExitFeeExact!);
  if (!remainingQty.greaterThan(0) || !partialQty.greaterThan(0)) return false;
  if (partialFee.lessThan(0)) return false;
  if (!remainingQty.plus(partialQty).equals(exactQty!)) return false;
  // Trigger stamp, when present, must be a representable epoch-ms
  // date (reviews 6319523445 #2, 6320924732 #6): finite/positive is
  // not enough — 8640000000000001 passes both yet yields an Invalid
  // Date that throws at recovery serialization. Absent stays valid
  // for legacy payloads; malformed fails closed BEFORE replay
  // installs the rung or consumes the recovery row.
  if (
    rung.partialCloseTriggerTimestamp !== undefined &&
    !isRepresentableEpochMs(rung.partialCloseTriggerTimestamp)
  ) {
    return false;
  }
  return validLadderRecoveryOrderSnapshot(rung, partialQty);
}

/** Quantity evidence for one recovery rung (review 6316236166):
 *  exact Decimal text, when present, is a positive held quantity
 *  stamped only on filled rungs and also satisfies the
 *  filled-evidence check when the rounded numeric quantity is 0. */
function validLadderRecoveryRungQty(
  rung: LadderRecoveryDecoded["state"]["longRungs"][number],
): boolean {
  const exactQty =
    rung.filledQtyExact === undefined ? undefined : money(rung.filledQtyExact);
  if (exactQty !== undefined && !exactQty.greaterThan(0)) return false;
  if (!validLadderRecoveryPartialQty(rung, exactQty)) return false;
  if (rung.filled) {
    // A filled rung must carry the evidence its exits are sized from.
    return (
      rung.entryPrice > 0 &&
      ((rung.filledQty !== undefined && rung.filledQty > 0) ||
        exactQty !== undefined)
    );
  }
  // Unfilled rungs carry no quantity/partial evidence at all (the
  // field list keeps this branch-count flat as fields are added).
  const evidenceAbsent = [
    rung.filledQtyExact,
    rung.remainingQtyExact,
    rung.partialExitQtyExact,
    rung.partialExitComponentExact,
    rung.partialExitFeeExact,
    rung.partialCloseOrderId,
    rung.partialCloseOrderQtyExact,
    rung.partialCloseOrderNotionalExact,
    rung.partialCloseOrderFeeExact,
    rung.partialCloseTriggerTimestamp,
    rung.partialCloseReason,
    rung.partialClosePauseEligible,
  ].every((f) => f === undefined);
  return (
    (rung.filledQty === undefined || rung.filledQty >= 0) && evidenceAbsent
  );
}

function validLadderRecoveryRung(
  rung: LadderRecoveryDecoded["state"]["longRungs"][number],
  side: "long" | "short",
): boolean {
  if (rung.side !== side) return false;
  if (!Number.isInteger(rung.rungIndex) || rung.rungIndex < 0) return false;
  if (rung.entryFillSource !== undefined && rung.entryFillSource !== "live") {
    return false;
  }
  // A pending-bracket marker is only meaningful on a filled rung (it is
  // stamped at the confirmed-entry checkpoint); bracket prices, when
  // present, must be positive finite levels. NO legacy exception
  // (review 6312368739 A6): a bracketPending marker does not prove a
  // nonpositive leg came from an older engine, and new checkpoints
  // already omit nonpositive legs at generation time. A persisted
  // negative leg is corruption and fails closed here; the retry path
  // (ladderBracketRetryPrices) independently drops invalid legs.
  if (rung.bracketPending === true && !rung.filled) return false;
  if (rung.bracketTakeProfit !== undefined && !(rung.bracketTakeProfit > 0)) {
    return false;
  }
  if (rung.bracketStopLoss !== undefined && !(rung.bracketStopLoss > 0)) {
    return false;
  }
  return validLadderRecoveryRungQty(rung);
}

function validLadderRecoveryTrades(decoded: LadderRecoveryDecoded): boolean {
  const st = decoded.state;
  if (decoded.trades.length === 0) return false;
  return decoded.trades.every(
    (t) =>
      t.exchange === st.exchange &&
      t.symbol === st.symbol &&
      t.timeframe === st.timeframe &&
      Number.isInteger(t.rungIndex) &&
      t.rungIndex >= 0,
  );
}

function validLadderRecoverySemantics(decoded: LadderRecoveryDecoded): boolean {
  return (
    (decoded.snapshotSeq === undefined ||
      (Number.isInteger(decoded.snapshotSeq) && decoded.snapshotSeq >= 0)) &&
    validLadderRecoveryNumbers(decoded) &&
    decoded.state.longRungs.every((r) => validLadderRecoveryRung(r, "long")) &&
    decoded.state.shortRungs.every((r) =>
      validLadderRecoveryRung(r, "short"),
    ) &&
    validLadderRecoveryTrades(decoded)
  );
}

function parseLadderRecovery(payload: string): LadderRecoveryPayload | null {
  try {
    const raw = S.decodeUnknownSync(ladderRecoverySchema)(
      JSON.parse(payload) as unknown,
    );
    if (!validLadderRecoverySemantics(raw)) return null;
    const rung = (r: LadderRecoveryDecoded["state"]["longRungs"][number]) => ({
      rungIndex: r.rungIndex,
      side: r.side,
      level: r.level,
      step: r.step,
      filled: r.filled,
      entryPrice: r.entryPrice,
      entryBar: r.entryBar,
      entryTimestamp: r.entryTimestamp,
      filledQty: r.filledQty,
      filledQtyExact: r.filledQtyExact,
      remainingQtyExact: r.remainingQtyExact,
      partialExitQtyExact: r.partialExitQtyExact,
      partialExitComponentExact: r.partialExitComponentExact,
      partialExitFeeExact: r.partialExitFeeExact,
      partialCloseOrderId: r.partialCloseOrderId,
      partialCloseOrderQtyExact: r.partialCloseOrderQtyExact,
      partialCloseOrderNotionalExact: r.partialCloseOrderNotionalExact,
      partialCloseOrderFeeExact: r.partialCloseOrderFeeExact,
      partialCloseTriggerTimestamp: r.partialCloseTriggerTimestamp,
      partialCloseReason: r.partialCloseReason,
      partialClosePauseEligible: r.partialClosePauseEligible,
      entryFillSource: r.entryFillSource,
      entryOrderId: r.entryOrderId,
      entryFee: r.entryFee === undefined ? undefined : money(r.entryFee),
      // Preserve the pending-bracket marker verbatim (review
      // 6311806578 #3): only a literal `true` marker survives, so a
      // recovered rung without one never triggers a retry.
      bracketPending: r.bracketPending === true ? true : undefined,
      bracketTakeProfit: r.bracketTakeProfit,
      bracketStopLoss: r.bracketStopLoss,
      positionFraction: r.positionFraction,
    });
    const dateOrUndef = (v: string | undefined) =>
      v === undefined ? undefined : new Date(v);
    const decOrUndef = (v: string | undefined) =>
      v === undefined ? undefined : money(v);
    const st = raw.state;
    return {
      state: {
        exchange: st.exchange,
        symbol: st.symbol,
        timeframe: st.timeframe,
        initialCapital: st.initialCapital,
        capital: money(st.capital),
        peakCapital: money(st.peakCapital),
        totalWins: st.totalWins,
        totalLosses: st.totalLosses,
        longRungs: st.longRungs.map(rung),
        shortRungs: st.shortRungs.map(rung),
        longBase: st.longBase,
        shortBase: st.shortBase,
        paused: st.paused,
        gridStepPct: st.gridStepPct,
        gridMaxGrids: st.gridMaxGrids,
        gridPauseAfterLossBars: st.gridPauseAfterLossBars,
        rungs: st.rungs,
        targetRatio: st.targetRatio,
        onlyWithTrend: st.onlyWithTrend,
        chopGateAdxThreshold: st.chopGateAdxThreshold,
        maxHoldBars: st.maxHoldBars,
        stopRatio: st.stopRatio,
        conservativeIntrabar: st.conservativeIntrabar ?? true,
        stateGeneration: st.stateGeneration,
        generationStartedAt: st.generationStartedAt,
        checkpointRevision: st.checkpointRevision,
        exitOnlyCandles: mergeLadderExitOnlyCandles(st.exitOnlyCandles),
        pauseConsumedCandles: mergeLadderExitOnlyCandles(
          st.pauseConsumedCandles,
        ),
        lastTimestamp: st.lastTimestamp ? new Date(st.lastTimestamp) : null,
        updatedAt: new Date(st.updatedAt),
      },
      trades: raw.trades.map((t) => ({
        id: t.id,
        exchange: t.exchange,
        symbol: t.symbol,
        timeframe: t.timeframe,
        side: t.side,
        rungIndex: t.rungIndex,
        entryPrice: money(t.entryPrice),
        exitPrice: money(t.exitPrice),
        capitalBefore: money(t.capitalBefore),
        capitalAfter: money(t.capitalAfter),
        pnl: money(t.pnl),
        pnlPct: money(t.pnlPct),
        exitReason: t.exitReason,
        openedAt: new Date(t.openedAt),
        closedAt: new Date(t.closedAt),
        pauseEligible: t.pauseEligible,
        fillSource: t.fillSource,
        entryOrderId: t.entryOrderId,
        exitOrderId: t.exitOrderId,
        entryFilledQty: decOrUndef(t.entryFilledQty),
        exitFilledQty: decOrUndef(t.exitFilledQty),
        entryFee: decOrUndef(t.entryFee),
        exitFee: decOrUndef(t.exitFee),
        strategyConfigFingerprint: t.strategyConfigFingerprint,
        cohortId: t.cohortId,
        candidateLockAt: dateOrUndef(t.candidateLockAt),
        datasetCutoffAt: dateOrUndef(t.datasetCutoffAt),
        entryOpenedAt: dateOrUndef(t.entryOpenedAt),
        executionEnvironment: t.executionEnvironment,
      })),
      breakerPnl: money(raw.breakerPnl),
      notificationId: raw.notificationId,
      pauseSettled: raw.pauseSettled === true ? true : undefined,
      snapshotSeq: raw.snapshotSeq,
      baselineCapital: decOrUndef(raw.baselineCapital),
      baselineByDate:
        raw.baselineByDate === undefined
          ? undefined
          : new Map(
              Object.entries(raw.baselineByDate).map(([d, v]) => [d, money(v)]),
            ),
      dailyLossPool: raw.dailyLossPool,
    };
  } catch {
    return null;
  }
}

/** Union of exit-only candle timestamps (reviews 6312860851 #3/#6):
 *  the decoded state's set (the decoder restores markers THERE, on
 *  `parsed.state` — never a top-level payload field) and any extra
 *  timestamps. Sorted, deduplicated, undefined when empty. Merging
 *  (never replacing) is what keeps a later T2 restriction alive when
 *  a retry replays an older T1 close. */
function mergeLadderExitOnlyCandles(
  candles: readonly number[] | undefined,
  extra?: Iterable<number>,
): readonly number[] | undefined {
  const set = new Set<number>();
  for (const ts of candles ?? []) {
    if (Number.isFinite(ts)) set.add(ts);
  }
  for (const ts of extra ?? []) {
    if (Number.isFinite(ts)) set.add(ts);
  }
  return set.size === 0 ? undefined : [...set].sort((a, b) => a - b);
}

/** Pause-consumed candles still ahead of `cursorTs` (review 6315242773
 *  #3): once a commit advances the cursor past a candle, its recovery
 *  rows are booked and consumed, so the marker is obsolete. */
function prunePauseConsumedCandles(
  candles: readonly number[] | undefined,
  cursorTs: number | null | undefined,
): readonly number[] | undefined {
  if (candles === undefined) return undefined;
  return mergeLadderExitOnlyCandles(
    candles.filter((ts) => cursorTs == null || ts > cursorTs),
  );
}

/** Two rungs are the same lifetime iff side+index match AND (order id
 *  when both carry it) their entry timestamps agree; legacy rungs
 *  with neither fall back to the slot match. */
function ladderRungsSameLifetime(
  a: LadderPaperRungState,
  b: LadderPaperRungState,
): boolean {
  if (a.side !== b.side || a.rungIndex !== b.rungIndex) return false;
  if (a.entryOrderId !== undefined && b.entryOrderId !== undefined) {
    return a.entryOrderId === b.entryOrderId;
  }
  if (a.entryTimestamp > 0 && b.entryTimestamp > 0) {
    return a.entryTimestamp === b.entryTimestamp;
  }
  return true;
}

/** The close-lifetime view of a recovery trade (its booked rung). */
function ladderTradeCloseLifetime(
  trade: LadderPaperTrade,
): Pick<
  LadderCloseEvent,
  "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
> {
  return {
    side: trade.side,
    rungIndex: trade.rungIndex,
    entryOrderId: trade.entryOrderId,
    entryTimestamp: trade.openedAt.getTime(),
  };
}

/** Overlay a NEWER canonical state's rungs onto snapshot rung lists
 *  (review 6314609318 #6): every current rung not closed by this
 *  payload's trades replaces/adds its snapshot slot by lifetime. */
function overlayNewerCanonicalRungs(
  snapshot: LadderPaperState,
  current: LadderPaperState,
  trades: readonly LadderPaperTrade[],
) {
  const longRungs: LadderPaperRungState[] = snapshot.longRungs.map((r) => ({
    ...r,
  }));
  const shortRungs: LadderPaperRungState[] = snapshot.shortRungs.map((r) => ({
    ...r,
  }));
  let longBase = snapshot.longBase;
  let shortBase = snapshot.shortBase;
  for (const side of ["long", "short"] as const) {
    const list = side === "long" ? longRungs : shortRungs;
    let overlaid = false;
    for (const rung of side === "long"
      ? current.longRungs
      : current.shortRungs) {
      if (
        trades.some((trade) =>
          rungMatchesCloseLifetime(rung, ladderTradeCloseLifetime(trade)),
        )
      ) {
        continue;
      }
      const at = list.findIndex((r) => r.rungIndex === rung.rungIndex);
      if (at < 0) {
        list.push({ ...rung });
        overlaid = true;
      } else {
        if (!ladderRungsSameLifetime(list[at]!, rung)) overlaid = true;
        list[at] = { ...rung };
      }
    }
    list.sort((a, b) => a.rungIndex - b.rungIndex);
    if (overlaid) {
      if (side === "long") longBase = current.longBase;
      else shortBase = current.shortBase;
    }
  }
  const lastTimestamp =
    current.lastTimestamp !== null &&
    (snapshot.lastTimestamp === null ||
      current.lastTimestamp.getTime() > snapshot.lastTimestamp.getTime())
      ? current.lastTimestamp
      : snapshot.lastTimestamp;
  return { longRungs, shortRungs, longBase, shortBase, lastTimestamp };
}

/**
 * Whether a recovery snapshot's pause is already settled (review
 * 6314892115 #10): explicit payload metadata wins; legacy payloads are
 * classified by cursor — an incremental per-rung snapshot always
 * carries the PRE-BAR cursor (strictly before its trade's candle),
 * while a completed snapshot's cursor has advanced to/ past its last
 * trade. Settled snapshots keep their counter verbatim; only
 * incremental ones restore a loss pause or consume a carried bar.
 */
function ladderPauseIsSettled(
  snapshot: LadderPaperState,
  trades: readonly LadderPaperTrade[],
  pauseSettled: boolean | undefined,
): boolean {
  if (pauseSettled !== undefined) return pauseSettled;
  if (snapshot.lastTimestamp === null || trades.length === 0) return false;
  const maxClosedAt = Math.max(
    ...trades.map((trade) => trade.closedAt.getTime()),
  );
  return snapshot.lastTimestamp.getTime() >= maxClosedAt;
}

/** Pause for a replayed payload (reviews 6314609318 #4, 6314892115
 *  #8/#10): a settled snapshot keeps its counter; an incremental
 *  snapshot whose trade BOOKED a stop/liquidation loss restores the
 *  configured duration (the recovered candle re-evaluation must not
 *  consume it); an incremental snapshot with no new loss pause
 *  consumes ONE carried pause bar here — the recovered candle
 *  elapsed once in the original model (its paused-bar decrement),
 *  and the re-evaluation's recoveredBar path skips a second
 *  decrement, so replay matches a normal commit (profitable stop on
 *  a carried pause of 2 ends at 1, not 2). Across payloads of one
 *  replay the current counter already carries earlier payloads'
 *  consumption, so it is the base — never re-maxed with the next
 *  snapshot's pre-batch counter. */
function ladderReplayPaused(
  snapshot: LadderPaperState,
  trades: readonly LadderPaperTrade[],
  options: LadderPaperTradingOptions,
  current: LadderPaperState | null,
  preserveCurrentPause: boolean,
  pauseSettled: boolean,
  alreadyConsumedCandles?: ReadonlySet<number>,
): number {
  if (pauseSettled) return snapshot.paused;
  // A qualifying LOSS restores the pause BEFORE the consumed-marker
  // skip (review 6315562428 #4): when a profitable sibling row for
  // the same candle replays first it stores paused:1 and marks the
  // candle consumed — the losing row second must still start the
  // configured pause, exactly like a normal booking. A second
  // profitable row still falls through to the marker skip below.
  const pauseDuration =
    options.gridPauseAfterLossBars > 0
      ? Math.floor(options.gridPauseAfterLossBars)
      : Math.max(0, Math.floor(snapshot.gridPauseAfterLossBars));
  // Pause ELIGIBILITY is persisted per close (review 6315959838 #5):
  // an account-drawdown exit shares the `"stop"` reason but normal
  // booking never starts a pause for it, so it must not restart one
  // here either — only its carried-bar consumption applies. A losing
  // boundary stop (`pauseEligible: true`) still restores the pause
  // even when a profitable sibling replayed first and marked the
  // candle consumed. Legacy payloads without the field fall back to
  // the reason+loss rule they were written under.
  const lossRestoresPause =
    pauseDuration > 0 &&
    trades.some(
      (trade) =>
        (trade.exitReason === "stop" || trade.exitReason === "liquidation") &&
        trade.pnl.lessThan(0) &&
        trade.pauseEligible !== false,
    );
  if (lossRestoresPause) return pauseDuration;
  // Once per recovered candle, not per close (review 6315242773 #3):
  // two recovery rows for one candle (two profitable stops on T1)
  // must consume ONE carried bar between them — replaying each row
  // decremented twice (2 -> 1 -> 0) and admitted T2 entries one bar
  // early. The consumed-candle set persisted with the previous
  // booking (same transaction) makes the second row a no-op: the
  // current counter already reflects the single consumption.
  const candleTss = [...new Set(trades.map((t) => t.closedAt.getTime()))];
  if (
    candleTss.length > 0 &&
    current !== null &&
    candleTss.every((ts) => alreadyConsumedCandles?.has(ts) === true)
  ) {
    return current.paused;
  }
  let paused =
    preserveCurrentPause && current !== null ? current.paused : snapshot.paused;
  if (paused > 0) paused -= 1;
  return paused;
}

/**
 * Merge one recovery payload onto the CURRENT canonical state
 * (reviews 6314609318 #4/#6). The snapshot is the state as of ITS
 * trade's booked prefix; it must never replace a newer canonical
 * state wholesale — a confirmed-entry checkpoint committed after
 * the payload was persisted (T2 entry after a retained T1 exit)
 * would otherwise vanish from ladder state while still open at the
 * venue. Merge rule:
 *
 * - Base is the snapshot (capital/counters/peak already carry this
 *   trade and its prefix; the recovered candle re-models the rest).
 * - When the current state is NEWER (higher checkpoint revision —
 *   an entry checkpoint, a bracket-marker clear, or an earlier
 *   payload of this same replay; wall-clock only as the legacy
 *   tiebreak — review 6314892115 #5), every current rung not closed by this
 *   payload's trades overlays the snapshot by rung lifetime: same
 *   slot + same lifetime prefer the current version (cleared
 *   bracket marker), a different lifetime in the slot (the T2
 *   replacement) replaces it, and a missing slot is added. That
 *   side's base follows the current state when any rung overlaid.
 * - Cursor never moves backward; exit-only markers union (snapshot
 *   + current + already-booked + this payload's candles).
 * - Pause (review 6314609318 #4): a stop/liquidation trade that
 *   BOOKED a net loss (trade.pnl < 0, funding/fees included)
 *   restores the configured pause duration instead of installing
 *   the payload's pre-iteration partial pause — the recovered
 *   candle re-evaluation does not consume it (advanceLadderBar's
 *   recoveredBar path), so later candles see the full pause.
 *   Profitable/excluded closes never start one. When an earlier
 *   payload of this same replay already booked a loss pause, it is
 *   preserved across later payloads of the replay.
 */
/**
 * Newer-canonical overlay for one replayed payload (review
 * 6314892115 #5/#6): newness by checkpoint revision, never wall
 * clock alone — a checkpoint and a payload written in the same
 * millisecond must still order correctly, and the merged state
 * carries the winning revision forward so the NEXT replay's merge
 * (and the repository guard) sees the entry checkpoint as newer
 * than its older snapshot too. Wall clock is the legacy tiebreak
 * when revisions are equal/absent.
 */
interface LadderRecoveryOverlayResult {
  readonly overlaid: ReturnType<typeof overlayNewerCanonicalRungs> | null;
  readonly checkpointRevision: number;
}

function ladderRecoveryOverlay(
  current: LadderPaperState | null,
  snapshot: LadderPaperState,
  trades: readonly LadderPaperTrade[],
): LadderRecoveryOverlayResult {
  const currentRevision = current?.checkpointRevision ?? 0;
  const snapshotRevision = snapshot.checkpointRevision ?? 0;
  const checkpointRevision = Math.max(currentRevision, snapshotRevision);
  if (current === null) {
    return { overlaid: null, checkpointRevision };
  }
  const identityMatches =
    current.exchange === snapshot.exchange &&
    current.symbol === snapshot.symbol &&
    current.timeframe === snapshot.timeframe;
  const currentNewer =
    identityMatches &&
    (currentRevision > snapshotRevision ||
      (currentRevision === snapshotRevision &&
        current.updatedAt.getTime() > snapshot.updatedAt.getTime()));
  return {
    overlaid: currentNewer
      ? overlayNewerCanonicalRungs(snapshot, current, trades)
      : null,
    checkpointRevision,
  };
}

/**
 * Consumed-pause candles for one replay merge (review 6315242773
 * #3): the already-consumed set from the current canonical state
 * (identity-matched only), and the merged set persisted with this
 * booking — union of snapshot + current, plus this payload's own
 * candle(s) for an UNSETTLED payload (recorded in the same booking
 * as its decrement/loss-restore so a sibling row for the same
 * candle cannot consume a second bar). Settled snapshots already
 * account for their elapsed bars and mark nothing.
 */
function ladderReplayPauseConsumed(
  snapshot: LadderPaperState,
  current: LadderPaperState | null,
  identityMatches: boolean,
  recoveredBarTss: readonly number[],
  pauseSettled: boolean,
  mergedLastTimestamp: Date | null,
) {
  const alreadyConsumedCandles = new Set(
    identityMatches && current !== null
      ? (current.pauseConsumedCandles ?? [])
      : [],
  );
  return {
    alreadyConsumedCandles,
    pauseConsumedCandles: prunePauseConsumedCandles(
      mergeLadderExitOnlyCandles(snapshot.pauseConsumedCandles, [
        ...alreadyConsumedCandles,
        ...(pauseSettled ? [] : recoveredBarTss),
      ]),
      mergedLastTimestamp?.getTime(),
    ),
  };
}

function mergeLadderRecoveryOntoCurrent(
  current: LadderPaperState | null,
  parsed: LadderRecoveryPayload,
  options: LadderPaperTradingOptions,
  alreadyBookedMarkers?: Iterable<number>,
  preserveCurrentPause = false,
): LadderPaperState {
  const snapshot = parsed.state;
  const identityMatches =
    current !== null &&
    current.exchange === snapshot.exchange &&
    current.symbol === snapshot.symbol &&
    current.timeframe === snapshot.timeframe;
  const { overlaid, checkpointRevision } = ladderRecoveryOverlay(
    current,
    snapshot,
    parsed.trades,
  );
  const recoveredBarTss = parsed.trades.map((trade) =>
    trade.closedAt.getTime(),
  );
  const pauseSettled = ladderPauseIsSettled(
    snapshot,
    parsed.trades,
    parsed.pauseSettled,
  );
  const mergedLastTimestamp = overlaid?.lastTimestamp ?? snapshot.lastTimestamp;
  const { alreadyConsumedCandles, pauseConsumedCandles } =
    ladderReplayPauseConsumed(
      snapshot,
      current,
      identityMatches,
      recoveredBarTss,
      pauseSettled,
      mergedLastTimestamp,
    );
  return {
    ...snapshot,
    longRungs: overlaid?.longRungs ?? snapshot.longRungs.map((r) => ({ ...r })),
    shortRungs:
      overlaid?.shortRungs ?? snapshot.shortRungs.map((r) => ({ ...r })),
    longBase: overlaid?.longBase ?? snapshot.longBase,
    shortBase: overlaid?.shortBase ?? snapshot.shortBase,
    lastTimestamp: overlaid?.lastTimestamp ?? snapshot.lastTimestamp,
    checkpointRevision,
    paused: ladderReplayPaused(
      snapshot,
      parsed.trades,
      options,
      current,
      preserveCurrentPause,
      pauseSettled,
      alreadyConsumedCandles,
    ),
    exitOnlyCandles: mergeLadderExitOnlyCandles(snapshot.exitOnlyCandles, [
      ...(identityMatches ? (current.exitOnlyCandles ?? []) : []),
      ...(alreadyBookedMarkers ?? []),
      ...recoveredBarTss,
    ]),
    // Consumed-pause candles (review 6315242773 #3): see
    // ladderReplayPauseConsumed.
    pauseConsumedCandles,
  };
}

/** Replay persisted venue-confirmed ladder closes locally (no venue order).
 *  Returns booked count, or a failure note to hold on (close unbooked).
 *
 *  Review 6309770193 #4/D: a COMPLETED batch recovery (multi-trade,
 *  notificationId carries "|") replays BEFORE its per-rung snapshots —
 *  the per-rung payloads hold pre-bar state (e.g. pause 0) while the
 *  batch holds the authoritative post-bar state (pause 3). Replaying
 *  per-rung rows first booked their trades, after which the batch row
 *  was consumed as already-booked without restoring its state. The
 *  batch transaction now also consumes every covered per-rung row;
 *  per-rung rows replay only when no completed batch covers them. */
/** Seed the replay's accumulated exit-only marker set from the
 *  restriction already persisted on disk (review 6312860851 #3/#6). */
function seedBookedExitOnlyMarkers(
  repo: PaperTradingRepositoryService,
  options: LadderPaperTradingOptions,
): Effect.Effect<Set<number>, PaperTradingRepositoryError, never> {
  return Effect.gen(function* () {
    const persisted = yield* repo.getLadderState(
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    return new Set(
      (persisted?.exitOnlyCandles ?? []).filter((ts) => Number.isFinite(ts)),
    );
  });
}

/** Accumulate one booked payload's decoded-state markers and recovered
 *  candle timestamps into the replay-wide exit-only set (#3/#6). */
function recordReplayedExitOnlyMarkers(
  markers: Set<number>,
  parsed: LadderRecoveryPayload,
  recoveredBarTimestamps: number[],
): void {
  for (const ts of parsed.state.exitOnlyCandles ?? []) markers.add(ts);
  for (const trade of parsed.trades) {
    recoveredBarTimestamps.push(trade.closedAt.getTime());
    markers.add(trade.closedAt.getTime());
  }
}

interface LadderRecoveryEntry {
  readonly id: string;
  readonly parsed: LadderRecoveryPayload;
}

/** A completed batch recovery (multi-trade, notificationId carries "|"). */
function ladderRecoveryIsBatch(entry: LadderRecoveryEntry): boolean {
  return (
    entry.parsed.trades.length > 1 || entry.parsed.notificationId.includes("|")
  );
}

/** Parse every recovery payload first (fail closed before booking
 *  anything): a malformed row anywhere latches the kill switch and is
 *  retained, exactly as the sequential replay behaved. */
function parseLadderRecoveryEntries(
  recoveries: ReadonlyArray<{
    readonly id: string;
    readonly payload: string;
  }>,
  killSwitch: Option.Option<KillSwitchService>,
): Effect.Effect<
  | { readonly entries: LadderRecoveryEntry[] }
  | { readonly failureNote: string },
  KillSwitchError,
  never
> {
  return Effect.gen(function* () {
    const entries: LadderRecoveryEntry[] = [];
    for (const recovery of recoveries) {
      const parsed = parseLadderRecovery(recovery.payload);
      if (parsed === null) {
        yield* Effect.logWarning(
          `[ladder] confirmed-close recovery ${recovery.id} is unparseable; failing closed`,
        );
        if (Option.isSome(killSwitch)) {
          yield* killSwitch.value.engage(
            `ladder confirmed-close recovery ${recovery.id} is malformed; manual reconciliation required`,
          );
        }
        return {
          failureNote: `confirmed-close recovery ${recovery.id} is unparseable — manual reconciliation required`,
        };
      }
      entries.push({ id: recovery.id, parsed });
    }
    return { entries };
  });
}

function replayLadderConfirmedCloseRecoveries(
  repo: PaperTradingRepositoryService,
  options: LadderPaperTradingOptions,
  services: LadderOptionalServices,
): Effect.Effect<
  {
    readonly booked: number;
    readonly failureNote?: string;
    /** Bar timestamps whose closes this replay booked (review
     *  6312080197 #6): those candles re-evaluate in exit-only mode —
     *  their incomplete exits retry, but no new entries are admitted
     *  from a candle already partially consumed. */
    readonly recoveredBarTimestamps?: readonly number[];
  },
  PaperTradingRepositoryError | KillSwitchError
> {
  return Effect.gen(function* () {
    if (repo.listConfirmedCloseRecoveries === undefined) return { booked: 0 };
    const recoveries = yield* repo.listConfirmedCloseRecoveries(
      "ladder",
      options.exchange,
      options.symbol,
    );
    const parsedEntries = yield* parseLadderRecoveryEntries(
      recoveries,
      services.killSwitch,
    );
    if ("failureNote" in parsedEntries) {
      return { booked: 0, failureNote: parsedEntries.failureNote };
    }
    const entries = parsedEntries.entries;
    // No recoveries to replay: skip the marker-seeding state read
    // (review 6313160180 #3) — an undecodable stored state must not
    // fail this iteration before the pending breaker drain.
    if (entries.length === 0) return { booked: 0 };
    // Single-trade snapshots replay in WRITE order (review
    // 6321896208 #1): the persisted snapshotSeq is monotonic per
    // append within a batch, so two inserts sharing a created_at
    // millisecond apply in the order their balances were written —
    // the final balance is the LAST snapshot's, never an earlier
    // one the repository's created_at/id tie-break would install
    // last (unpadded rung ids sort long:10 before long:2). Legacy
    // payloads without a sequence keep their listed order and sort
    // ahead of sequenced ones; the sort is stable by listed order.
    const orderedSingles = entries
      .filter((e) => !ladderRecoveryIsBatch(e))
      .map((entry, listedIndex) => ({ entry, listedIndex }))
      .sort((a, b) => {
        const seqA = a.entry.parsed.snapshotSeq ?? -1;
        const seqB = b.entry.parsed.snapshotSeq ?? -1;
        return seqA - seqB || a.listedIndex - b.listedIndex;
      })
      .map(({ entry }) => entry);
    const ordered = [
      ...entries.filter(ladderRecoveryIsBatch),
      ...orderedSingles,
    ];
    const replayFallbackBaselines = yield* resolveLadderBaselines(options);
    const consumed = new Set<string>();
    const recoveredBarTimestamps: number[] = [];
    // Exit-only markers accumulated across this replay (reviews
    // 6312860851 #3/#6): seeded from the restriction already persisted
    // on disk, then unioned with every booked payload's decoded-state
    // set and recovered candles. Each booking writes the WHOLE set, so
    // a later payload can never clobber an earlier candle's restriction
    // (or a pre-existing later marker) with its own snapshot.
    const bookedExitOnlyMarkers = yield* seedBookedExitOnlyMarkers(
      repo,
      options,
    );
    let booked = 0;
    for (const entry of ordered) {
      if (consumed.has(entry.id)) continue;
      const { parsed } = entry;
      // Timeframe ownership (finding 9 analogue): never write another
      // timeframe engine's snapshot into this engine's state row.
      if (parsed.state.timeframe !== options.timeframe) {
        yield* Effect.logWarning(
          `[ladder] confirmed-close recovery ${entry.id} belongs to timeframe ${parsed.state.timeframe}, not ${options.timeframe}; leaving it for its owner`,
        );
        continue;
      }
      // A completed batch consumes its covered per-rung rows in the same
      // transaction; compute coverage from the parsed trade-id sets.
      const coveredIds: string[] = [];
      if (ladderRecoveryIsBatch(entry)) {
        const batchTradeIds = new Set(parsed.trades.map((t) => t.id));
        for (const other of entries) {
          if (other.id === entry.id || ladderRecoveryIsBatch(other)) continue;
          if (
            other.parsed.trades.every((t) => batchTradeIds.has(t.id)) &&
            other.parsed.state.timeframe === options.timeframe
          ) {
            coveredIds.push(other.id);
          }
        }
      }
      // Persist the exit-only restrictions WITH the replayed state
      // (reviews 6312368739 #7, 6312860851 #3/#6): this booking deletes
      // the recovery row while the cursor stays pre-candle, so an OHLCV
      // failure later in this same iteration would otherwise lose the
      // restrictions and the next iteration could submit entries from a
      // recovered candle. The set is MERGED (decoded state's own
      // markers + everything booked earlier in this replay + this
      // payload's candles) — never replaced — and the main loop removes
      // each timestamp only when that candle commits.
      //
      // The booking state is the payload snapshot MERGED onto the
      // current canonical state (review 6314609318 #6; repository
      // re-applies the same guard inside the transaction): a
      // confirmed-entry checkpoint newer than this payload keeps its
      // rungs, and a booked-loss pause is restored from the trade
      // (#4). Current is re-read per payload so sequential replays
      // chain on the state the previous booking actually wrote.
      const currentCanonical = yield* repo.getLadderState(
        options.exchange,
        options.symbol,
        options.timeframe,
      );
      const committed = yield* recordLadderCloseWithRetry(
        repo,
        services.killSwitch,
        mergeLadderRecoveryOntoCurrent(
          currentCanonical,
          parsed,
          options,
          bookedExitOnlyMarkers,
          booked > 0,
        ),
        parsed.trades,
        parsed.breakerPnl,
        parsed.notificationId,
        "ladder confirmed close still cannot be booked",
        [entry.id, ...coveredIds],
        parsed.baselineCapital ?? replayFallbackBaselines.capital,
        parsed.dailyLossPool ?? ladderDailyLossPool(options),
        parsed.baselineByDate ?? replayFallbackBaselines.byDate,
      );
      if (committed === null) {
        if (Option.isSome(services.killSwitch)) {
          yield* services.killSwitch.value.engage(
            `confirmed ladder close ${entry.id} still cannot be booked; recovery retained`,
          );
        }
        return {
          booked: 0,
          failureNote: `confirmed ladder close ${entry.id} still cannot be booked; recovery retained, close unbooked — kill switch engaged`,
        };
      }
      for (const id of coveredIds) consumed.add(id);
      recordReplayedExitOnlyMarkers(
        bookedExitOnlyMarkers,
        parsed,
        recoveredBarTimestamps,
      );
      booked++;
    }
    return { booked, recoveredBarTimestamps };
  });
}

function ladderLiveFailureReason(
  failure:
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
): string {
  const violations = "violations" in failure ? failure.violations : [];
  const reason =
    failure._tag === "BloodBridgeError" ? failure.message : failure.reason;
  return `${reason}${violations.length > 0 ? `: ${violations.join("; ")}` : ""}`;
}

/** Funding accrued on one close, recomputed from the CLOSE EVENT's own
 *  entry-time fraction (review 6312368739 #3): confirmed booking is
 *  venue priceDelta x matchedQty - entryFee - exitFee PLUS this funding
 *  leg — never the modeled close PnL carried in the payload (whose
 *  liquidation cap and modeled fees diverge from the venue fill: model
 *  -50.10 vs venue -25 must book -25, not -24.90). */
function confirmedCloseFunding(
  close: LadderCloseEvent,
  options: LadderPaperTradingOptions,
  capitalBeforeConfirmed: Decimal,
): Decimal {
  const rungLike: LadderPaperRungState = {
    rungIndex: close.rungIndex,
    side: close.side,
    level: close.entryPrice,
    step: 0,
    filled: true,
    entryPrice: close.entryPrice,
    entryBar: 0,
    entryTimestamp: close.entryTimestamp,
    filledQty: close.qty,
    filledQtyExact: close.qtyExact,
    positionFraction: close.positionFraction,
  };
  // Confirmed capital chain (review 6312860851 #10): funding sizes off
  // the capital this close actually starts from in the confirmed
  // booking sequence, not the original modeled balance — when an
  // earlier close restated capital (modeled 100 vs confirmed 80), the
  // later close's funding must match what separate iterations would
  // charge.
  return fundingCostForRung(
    rungLike,
    capitalBeforeConfirmed,
    close.closedTimestamp,
    options,
  );
}

/**
 * Rewrite the bar's paper ledger to the venue's CONFIRMED fills.
 *
 * The bar state machine books theoretical fill/exit prices and a modelled fee
 * rate; the demo/live ledger must instead carry what the exchange reported —
 * the executed quantity, the real entry/exit price (with venue slippage), and
 * the real fees. Every close is restated against its confirmed exit fill
 * (`priceDelta x matchedQty - entryFee - exitFee`), the rung prices are
 * replaced by the confirmed entry fill so later targets/stops anchor on what
 * actually traded, and peak capital is recomputed from the confirmed closes
 * rather than the theoretical ones so an overstated paper close cannot inflate
 * the drawdown baseline. Rungs with no confirmed evidence (simulated fills,
 * legacy rows) keep the paper model untouched.
 */
/**
 * Overlay venue-confirmed entry fills onto the paper rungs, keyed by
 * side:rungIndex, and return the entries by that same key for close matching.
 */
function applyConfirmedEntries(
  w: WorkingState,
  live: LadderLiveBarFills,
  options: LadderPaperTradingOptions,
  closes?: readonly LadderCloseEvent[],
): readonly LadderLiveEntry[] {
  for (const entry of live.entries) {
    const rungs = entry.side === "long" ? w.longRungs : w.shortRungs;
    const bracketFields =
      entry.bracketPending === true
        ? {
            bracketPending: true as const,
            bracketTakeProfit: entry.bracketTakeProfit,
            bracketStopLoss: entry.bracketStopLoss,
          }
        : {};
    // Modeled fill of THIS lifetime first (reviews 6314892115 #1/#4,
    // 6315242773 #4): a timestamped entry stamps ONLY the rung whose
    // lifetime (entryTimestamp) equals its own — the slot-only fallback
    // copied a revived T2 order onto a T3 modeled rung (different
    // lifetime, kept T3's timestamp), corrupting max-hold on the next
    // iteration. Legacy entries without a timestamp keep the slot
    // stamp (their first branch already matches any filled rung).
    let index = rungs.findIndex(
      (rung) =>
        rung.rungIndex === entry.rungIndex &&
        rung.filled &&
        (entry.entryTimestamp === undefined ||
          rung.entryTimestamp === entry.entryTimestamp),
    );
    if (index >= 0) {
      const rung = rungs[index];
      rungs[index] = {
        ...rung,
        entryPrice: toNumber(entry.fill.filledPrice),
        filledQty: toNumber(entry.fill.filledQty),
        filledQtyExact: entry.fill.filledQty.toString(),
        entryOrderId: entry.fill.orderId,
        entryFee: entry.fill.fee,
        entryFillSource: "live",
        ...bracketFields,
      };
      continue;
    }
    stampRevivedConfirmedEntry(
      w,
      rungs,
      entry,
      live,
      options,
      bracketFields,
      closes,
    );
  }
  return live.entries;
}

/**
 * Revived-candidate stamping for applyConfirmedEntries (extracted
 * for complexity): modeled-close skip, suppress-modeled-slot
 * replacement, armed-slot stamp, and rung construction.
 */
/**
 * Replace a suppressed later modeled rung with the revived entry's
 * confirmed lifetime (review 6315242773 #4): no-op when the filled
 * rung belongs to ANOTHER confirmed entry in this batch.
 */
function replaceSuppressedModeledRung(
  rungs: LadderPaperRungState[],
  entry: LadderLiveEntry,
  live: LadderLiveBarFills,
  options: LadderPaperTradingOptions,
  bracketFields: {
    readonly bracketPending?: true;
    readonly bracketTakeProfit?: number;
    readonly bracketStopLoss?: number;
  },
  filledOther: number,
): void {
  const otherLifetime = rungs[filledOther]!.entryTimestamp;
  const belongsToConfirmedEntry = live.entries.some(
    (other) =>
      other !== entry &&
      other.side === entry.side &&
      other.rungIndex === entry.rungIndex &&
      other.entryTimestamp !== undefined &&
      other.entryTimestamp === otherLifetime,
  );
  if (belongsToConfirmedEntry) return;
  const stepOther =
    entry.step ??
    rungs[filledOther]!.step ??
    toNumber(entry.fill.filledPrice) * (options.gridStepPct / 100);
  rungs[filledOther] = {
    rungIndex: entry.rungIndex,
    side: entry.side,
    level: entry.level ?? rungs[filledOther]!.level,
    step: stepOther,
    entryBar: 0,
    filled: true,
    entryPrice: toNumber(entry.fill.filledPrice),
    entryTimestamp: entry.entryTimestamp ?? otherLifetime,
    filledQty: toNumber(entry.fill.filledQty),
    filledQtyExact: entry.fill.filledQty.toString(),
    entryFillSource: "live",
    entryOrderId: entry.fill.orderId,
    entryFee: entry.fill.fee,
    positionFraction:
      entry.positionFraction ?? (options.maxPositionPct ?? 100) / 100,
    ...bracketFields,
  };
}

function stampRevivedConfirmedEntry(
  w: WorkingState,
  rungs: LadderPaperRungState[],
  entry: LadderLiveEntry,
  live: LadderLiveBarFills,
  options: LadderPaperTradingOptions,
  bracketFields: {
    readonly bracketPending?: true;
    readonly bracketTakeProfit?: number;
    readonly bracketStopLoss?: number;
  },
  closes?: readonly LadderCloseEvent[],
): void {
  // This entry's lifetime already closed in the model (review
  // 6315242773 #4): its rung was modeled filled and removed by its
  // modeled close, so neither stamp another lifetime's rung nor
  // resurrect this one via the revived-construct path below — the
  // confirmed entry list still matches the close for booking.
  if (
    entry.entryTimestamp !== undefined &&
    (closes ?? []).some(
      (close) =>
        close.side === entry.side &&
        close.rungIndex === entry.rungIndex &&
        close.entryTimestamp === entry.entryTimestamp,
    )
  ) {
    return;
  }
  // Only a revived candidate stamps here: a modeled fill whose rung
  // already closed this batch is correctly absent from `w`.
  if (entry.candidateOrigin === undefined) return;
  // Revived candidate whose slot a LATER modeled fill occupies
  // (review 6315242773 #4): that modeled fill was suppressed at
  // dispatch (the revived order holds the slot), so the surviving
  // rung is THIS entry's lifetime — replace the modeled rung with
  // the confirmed geometry/timestamp instead of stamping the order
  // onto it under the wrong lifetime. A filled rung belonging to
  // ANOTHER confirmed entry in this batch is left untouched.
  const filledOther = rungs.findIndex(
    (rung) => rung.rungIndex === entry.rungIndex && rung.filled,
  );
  if (filledOther >= 0) {
    replaceSuppressedModeledRung(
      rungs,
      entry,
      live,
      options,
      bracketFields,
      filledOther,
    );
    return;
  }
  // Revived paused-bar candidate (review 6314892115 #1): the model
  // never marked this rung filled, so stamp the confirmed fill onto
  // the armed slot — or construct the rung (and its side geometry)
  // when the modeled side had already reset past it.
  const slot = rungs.findIndex(
    (rung) => rung.rungIndex === entry.rungIndex && !rung.filled,
  );
  const stampedFields = {
    filled: true as const,
    entryPrice: toNumber(entry.fill.filledPrice),
    entryTimestamp: entry.entryTimestamp ?? 0,
    filledQty: toNumber(entry.fill.filledQty),
    filledQtyExact: entry.fill.filledQty.toString(),
    entryFillSource: "live" as const,
    entryOrderId: entry.fill.orderId,
    entryFee: entry.fill.fee,
    positionFraction:
      entry.positionFraction ?? (options.maxPositionPct ?? 100) / 100,
    ...bracketFields,
  };
  if (slot >= 0) {
    rungs[slot] = {
      ...rungs[slot],
      ...stampedFields,
      // The confirmed entry's own lifetime wins (review 6315242773
      // #4): an armed slot's stale timestamp must never survive
      // onto the surviving rung.
      entryTimestamp: entry.entryTimestamp ?? rungs[slot]!.entryTimestamp,
    };
    return;
  }
  const step =
    entry.step ??
    toNumber(entry.fill.filledPrice) * (options.gridStepPct / 100);
  const level = entry.level ?? toNumber(entry.fill.filledPrice);
  if (sideBase(w, entry.side) === 0) {
    setSideBase(
      w,
      entry.side,
      entry.side === "long"
        ? level + entry.rungIndex * step
        : level - entry.rungIndex * step,
    );
  }
  rungs.push({
    rungIndex: entry.rungIndex,
    side: entry.side,
    level,
    step,
    entryBar: 0,
    ...stampedFields,
  });
  const rungCount = Math.max(1, Math.floor(options.rungs ?? 1));
  for (let rungIndex = 1; rungIndex <= rungCount; rungIndex++) {
    // Occupied indexes (the just-pushed confirmed rung first) skip —
    // never return: rung 2+ must still arm or the rebuilt side has a
    // confirmed rung with no ladder behind it (review 6315562428 #7).
    if (rungs.some((r) => r.rungIndex === rungIndex)) continue;
    rungs.push({
      rungIndex,
      side: entry.side,
      level:
        entry.side === "long"
          ? sideBase(w, entry.side) - rungIndex * step
          : sideBase(w, entry.side) + rungIndex * step,
      step,
      filled: false,
      entryPrice: 0,
      entryBar: 0,
      entryTimestamp: 0,
    });
  }
  rungs.sort((a, b) => a.rungIndex - b.rungIndex);
}

/**
 * Re-classify a close's win/loss against the CONFIRMED fill so expectancy
 * counts what the venue actually paid, not the theoretical close.
 */
function reclassifyConfirmedOutcome(
  w: WorkingState,
  close: LadderCloseEvent,
  options: LadderPaperTradingOptions,
  confirmedComponent: Decimal,
): void {
  const modelPricePnl =
    close.entryPrice > 0
      ? close.side === "long"
        ? (close.exitPrice - close.entryPrice) / close.entryPrice
        : (close.entryPrice - close.exitPrice) / close.entryPrice
      : 0;
  const { makerFee, takerFee, crossFee } = ladderFeeRates(options);
  const modelFee =
    close.reason === "target"
      ? makerFee * 2 + crossFee
      : makerFee + takerFee + crossFee;
  const modelLoss =
    close.reason === "liquidation" || modelPricePnl - modelFee < 0;
  const confirmedLoss = confirmedComponent.lessThan(0);
  if (modelLoss === confirmedLoss) return;
  if (confirmedLoss) {
    w.totalWins = Math.max(0, w.totalWins - 1);
    w.totalLosses += 1;
  } else {
    w.totalLosses = Math.max(0, w.totalLosses - 1);
    w.totalWins += 1;
  }
}

/** Undo one excluded modeled close (review 6311806578 #2): reverses its
 *  win/loss classification in `w` and returns its model PnL so the
 *  caller can subtract it from the cumulative adjustment, keeping every
 *  later confirmed close's capitalBefore chain exact. */
function excludeModeledCloseFromLive(
  w: WorkingState,
  close: LadderCloseEvent,
  options: LadderPaperTradingOptions,
): Decimal {
  const modelPricePnl =
    close.entryPrice > 0
      ? close.side === "long"
        ? (close.exitPrice - close.entryPrice) / close.entryPrice
        : (close.entryPrice - close.exitPrice) / close.entryPrice
      : 0;
  const { makerFee, takerFee, crossFee } = ladderFeeRates(options);
  const modelFee =
    close.reason === "target"
      ? makerFee * 2 + crossFee
      : makerFee + takerFee + crossFee;
  if (close.reason === "liquidation" || modelPricePnl - modelFee < 0) {
    w.totalLosses = Math.max(0, w.totalLosses - 1);
  } else {
    w.totalWins = Math.max(0, w.totalWins - 1);
  }
  return money(close.capitalAfter).minus(money(close.capitalBefore));
}

/** Restore never-sent rungs unfilled after exclusion (review
 *  6311806578 #2) so the next bar can fill them for real.
 *
 *  Review 6312080197 #2/#5: an unsent fill with NO modeled close is
 *  still present in `w` as a THEORETICAL fill — it must be replaced
 *  by the armed original, not left filled. And when the bar's modeled
 *  stop cleared the side (rungs [], base 0), restoring the rung must
 *  also restore the side base (pre-bar snapshot base, derived from
 *  the rung geometry as fallback) or the rung's next stop anchors on
 *  step-from-0. A side that still holds a filled rung is untouched:
 *  its base was never cleared. */
function restoreExcludedLiveRungs(
  w: WorkingState,
  live: LadderLiveBarFills,
): void {
  const excluded = live.excludedRungs ?? [];
  const lifetimes = live.excludedFillLifetimes ?? [];
  for (let i = 0; i < excluded.length; i++) {
    const rung = excluded[i]!;
    const list = rung.side === "long" ? w.longRungs : w.shortRungs;
    const at = list.findIndex((r) => r.rungIndex === rung.rungIndex);
    if (at >= 0) {
      if (list[at]!.filled && !rung.filled) {
        // Lifetime-scoped restore (review 6314892115 #4): an excluded
        // fill's armed clone may replace the slot ONLY when the
        // filled rung is that same lifetime (its entry timestamp is
        // the excluded fill's bar). A later confirmed entry that
        // reused the slot after the pause expired keeps its fill,
        // geometry and order identity untouched.
        const lifetimeTs = lifetimes[i]?.entryTimestamp;
        if (
          lifetimeTs !== undefined &&
          list[at]!.entryTimestamp !== lifetimeTs
        ) {
          continue;
        }
        list[at] = { ...rung };
      }
    } else {
      list.push({ ...rung });
      list.sort((a, b) => a.rungIndex - b.rungIndex);
    }
  }
  for (const side of ["long", "short"] as const) {
    const restored = excluded.filter((r) => r.side === side);
    if (restored.length === 0) continue;
    const list = side === "long" ? w.longRungs : w.shortRungs;
    if (list.some((r) => r.filled)) continue;
    const explicit = live.excludedSideBases?.[side];
    if (explicit !== undefined && explicit > 0) {
      setSideBase(w, side, explicit);
      continue;
    }
    if (sideBase(w, side) === 0) {
      const first = [...restored].sort((a, b) => a.rungIndex - b.rungIndex)[0]!;
      setSideBase(
        w,
        side,
        side === "long"
          ? first.level + first.rungIndex * first.step
          : first.level - first.rungIndex * first.step,
      );
    }
  }
}

/** Settle the modeled loss pause from BOOKED results (reviews
 *  6312860851 #1 + 6314283780 #2): the model stamps every live
 *  risk-exit close eligible (see applyLadderRiskExit), but only a
 *  RETAINED close whose booked net PnL — confirmed price delta plus
 *  funding leg minus entry/exit fees, i.e. the rewritten close pnl —
 *  is a loss may keep (or start) the pause. An excluded close
 *  (guard-denied/definitively rejected entry, never opened) never
 *  triggers it, and a retained stop the venue booked at a profit
 *  (funding credit exceeding a worse fill) leaves the counter at its
 *  pre-bar value instead of extending a phantom pause. Model-kept
 *  closes (no venue fill) book at their modeled pnl, so the modeled
 *  sign decides for them. No eligible close leaves the modeled pause
 *  progression (decrements, drawdown re-anchor) untouched. */
function reconcileLiveLossPause(
  w: WorkingState,
  options: LadderPaperTradingOptions,
  pausedBefore: number,
  closes: readonly LadderCloseEvent[],
  excluded: ReadonlySet<number>,
  processedBarTimestamps?: readonly number[],
): void {
  if (options.gridPauseAfterLossBars <= 0) return;
  // Pause progression is tracked separately from the provisional
  // loss reset (reviews 6314609318 #7, 6314892115 #1/#8): live
  // modeling DOES set `w.paused` provisionally for a stamped stop,
  // but `w.pauseElapsed` carries only the pre-existing progression
  // (decremented once per processed bar, never reset by the stamp).
  // When no retained eligible close BOOKED a loss (venue-profitable
  // stop or excluded-only triggers), the provisional reset vanishes
  // and the elapsed progression stands — a saved pause of 2 whose
  // stop candle books a profit ends at 1, exactly like a normal
  // commit. When a retained close did book a loss, the pause starts
  // at that close's bar: remaining = duration minus the PROCESSED
  // bars after it (timestamp gaps count once — review 6314892115
  // #2), never below the elapsed progression.
  const elapsed = w.pauseElapsed ?? pausedBefore;
  let lastRetainedLossTs: number | undefined;
  for (let index = 0; index < closes.length; index++) {
    const close = closes[index]!;
    if (close.pauseAfterLoss !== true) continue;
    if (!excluded.has(index) && money(close.pnl).lessThan(0)) {
      lastRetainedLossTs =
        lastRetainedLossTs === undefined
          ? close.closedTimestamp
          : Math.max(lastRetainedLossTs, close.closedTimestamp);
    }
  }
  w.provisionalPaused = 0;
  if (lastRetainedLossTs === undefined) {
    w.paused = elapsed;
    return;
  }
  const barsAfterLoss =
    processedBarTimestamps === undefined
      ? 0
      : processedBarTimestamps.filter((ts) => ts > lastRetainedLossTs).length;
  const remaining = Math.max(
    0,
    Math.floor(options.gridPauseAfterLossBars) - barsAfterLoss,
  );
  w.paused = Math.max(elapsed, remaining);
}

function reconcileLiveLadderAccounting(
  options: LadderPaperTradingOptions,
  w: WorkingState,
  closes: LadderCloseEvent[],
  live: LadderLiveBarFills,
  peakBefore: Decimal,
  pausedBefore: number,
  processedBarTimestamps?: readonly number[],
): void {
  const confirmedEntries = applyConfirmedEntries(w, live, options, closes);
  const confirmedCloses: Decimal[] = [];
  // Closes that keep the paper model (no venue fill to reconcile against)
  // still contribute their model capital to the peak floor below.
  const modelKeptCloses: Decimal[] = [];
  const excluded = new Set(live.excludedCloseIndexes ?? []);
  // The loss pause is settled from booked PnL after reconciliation
  // (reconcileLiveLossPause below): closes are rewritten in place
  // with confirmed results, so the decision must read the final pnls.
  let cumulative = money(0);
  for (let index = 0; index < closes.length; index++) {
    const close = closes[index];
    if (excluded.has(index)) {
      // Unsent rung (review 6311806578 #2): undo its modeled close so no
      // PnL from a never-opened position survives into booked state.
      cumulative = cumulative.minus(
        excludeModeledCloseFromLive(w, close, options),
      );
      continue;
    }
    const exit = live.exits[index] ?? null;
    if (exit === null) {
      modelKeptCloses.push(money(close.capitalAfter));
      continue;
    }
    const entry = confirmedEntries.find((e) =>
      entryMatchesCloseLifetime(e, close),
    );
    const entryPrice = entry ? entry.fill.filledPrice : money(close.entryPrice);
    const entryFee = entry ? entry.fill.fee : (close.entryFee ?? money(0));
    const entryQty = entry
      ? entry.fill.filledQty
      : ladderCloseQtyDecimal(close);
    if (
      !entryPrice.greaterThan(0) ||
      !entryQty.greaterThan(0) ||
      !exit.filledQty.greaterThan(0)
    ) {
      modelKeptCloses.push(money(close.capitalAfter));
      continue;
    }
    // Cumulative completion (review 6317119584 #1): prior partials
    // plus this completing fill book as ONE trade over the original
    // held quantity (see settledCloseBookedPnl).
    const prior =
      entry !== undefined
        ? ladderPriorPartialEvidence({})
        : ladderPriorPartialEvidence(close);
    const filledNow = Decimal.min(entryQty, exit.filledQty);
    const matchedQty = prior.qty.plus(filledNow);
    const priceDelta =
      close.side === "long"
        ? exit.filledPrice.minus(entryPrice)
        : entryPrice.minus(exit.filledPrice);
    const confirmedComponent = prior.component
      .plus(priceDelta.times(filledNow))
      .minus(entryFee)
      .minus(exit.fee);
    const capitalBeforeModel = money(close.capitalBefore);
    const capitalAfterModel = money(close.capitalAfter);
    const capitalBeforeConfirmed = capitalBeforeModel.plus(cumulative);
    // Venue economics ONLY (review 6312368739 #3): confirmed fill PnL
    // plus the separately-carried funding leg. The modeled close PnL
    // (liquidation cap, modeled fees) never enters a confirmed booking.
    const capitalAfterConfirmed = Decimal.max(
      0,
      capitalBeforeConfirmed
        .plus(confirmedComponent)
        .plus(confirmedCloseFunding(close, options, capitalBeforeConfirmed)),
    );
    cumulative = capitalAfterConfirmed.minus(capitalAfterModel);
    confirmedCloses.push(capitalAfterConfirmed);
    const pnl = capitalAfterConfirmed.minus(capitalBeforeConfirmed);
    reclassifyConfirmedOutcome(w, close, options, confirmedComponent);
    closes[index] = {
      ...close,
      entryPrice: toNumber(entryPrice),
      // Quantity-weighted over the full cumulative exit (review
      // 6319523445 #5): prior partials at their prices plus this fill,
      // never the last fill's price alone. Single-fill = fill price.
      exitPrice: toNumber(
        ladderWeightedExitPrice(
          close.side,
          entryPrice,
          prior,
          filledNow,
          exit.filledPrice,
        ),
      ),
      capitalBefore: capitalBeforeConfirmed.toString(),
      capitalAfter: capitalAfterConfirmed.toString(),
      pnl: pnl.toString(),
      pnlPct: capitalBeforeConfirmed.isZero()
        ? "0"
        : pnl.div(capitalBeforeConfirmed).times(100).toString(),
      qty: toNumber(matchedQty),
      // Exact matched qty + exit fill ride beside the numeric mirrors
      // (review 6316820236 minor) so the booked trade's exact columns
      // keep 0.250000004 instead of the rounded 0.25. After a partial
      // exit (6317119584 #1) both are CUMULATIVE over the original
      // held quantity, and the exit fee sums every partial fill.
      qtyExact: matchedQty.toString(),
      entryFee,
      entryOrderId: entry?.fill.orderId ?? close.entryOrderId,
      exitOrderId: exit.orderId,
      exitFee: prior.fee.plus(exit.fee),
      exitFilledQty: toNumber(matchedQty),
      exitFilledQtyExact: matchedQty.toString(),
      fillSource: "live",
    };
  }
  restoreExcludedLiveRungs(w, live);
  // Settle the pause from BOOKED net PnL: kept modeled pause only
  // when a retained eligible close booked a loss; otherwise the
  // pre-bar pause is restored (excluded-only triggers and
  // venue-profitable stops never persist a phantom pause).
  reconcileLiveLossPause(
    w,
    options,
    pausedBefore,
    closes,
    excluded,
    processedBarTimestamps,
  );
  if (confirmedCloses.length === 0 && excluded.size === 0) return;
  w.capital = Decimal.max(0, w.capital.plus(cumulative));
  w.peak = Decimal.max(
    peakBefore,
    w.capital,
    ...confirmedCloses,
    ...modelKeptCloses,
  );
}

/** Fill-candle timestamp of a confirmed entry whose exits this batch
 *  never evaluated (review 6315959838 #6): a capture-only revived
 *  candidate (not modeled filled, no modeled close for its lifetime).
 *  The confirmed-entry CHECKPOINT persists this candle exit-only at
 *  write time — not only on the later success path — so a process
 *  stop between the checkpoint and that path cannot let a restart
 *  commit past the fill candle (its stop check) unevaluated when the
 *  venue history lacks a candle for the timestamp. */
function ladderUnevaluatedRevivedFillTs(
  fill: LadderFillEvent,
  closes: readonly LadderCloseEvent[],
): number | undefined {
  if (fill.candidateOrigin === undefined) return undefined;
  if (fill.candidateModeledFilled === true) return undefined;
  if (fill.entryTimestamp === undefined) return undefined;
  if (closes.some((close) => fillMatchesCloseLifetime(fill, close))) {
    return undefined;
  }
  return fill.entryTimestamp;
}

/**
 * Live-bar outcome for the caller (review 6309269704 #7): on venue
 * success the per-rung recovery ids ride along so the caller's batch
 * booking transaction consumes them — they are never deleted before
 * that commit. On failure `holdResult` is the unbooked hold to return.
 */
/**
 * Earliest fill bar of a confirmed candidate whose exits this batch
 * never evaluated (reviews 6315242773 #2, 6315562428 #5): capture-only
 * candidates (not modeled filled, no modeled close for their
 * lifetime). The fill candle ITSELF counts (review 6315562428 #5):
 * the revived rung's own bar may already cross its new side stop,
 * and the capture-only model never checked it — requiring a later
 * bar dropped the stop entirely when the fill candle was the last
 * processed bar. Marked flat-side candidates and candidates with a
 * modeled close are fully evaluated in-batch.
 */
function ladderRevivedUnevaluatedFromTs(
  entries: readonly LadderLiveEntry[],
  fills: readonly LadderFillEvent[],
  closes: readonly LadderCloseEvent[],
): number | undefined {
  let earliest: number | undefined;
  for (const entry of entries) {
    if (entry.candidateOrigin === undefined) continue;
    if (entry.entryTimestamp === undefined) continue;
    const fill = fills.find(
      (f) =>
        f.side === entry.side &&
        f.rungIndex === entry.rungIndex &&
        f.entryTimestamp === entry.entryTimestamp,
    );
    if (fill?.candidateModeledFilled === true) continue;
    if (
      closes.some(
        (close) =>
          close.side === entry.side &&
          close.rungIndex === entry.rungIndex &&
          close.entryTimestamp === entry.entryTimestamp,
      )
    ) {
      continue;
    }
    earliest =
      earliest === undefined
        ? entry.entryTimestamp
        : Math.min(earliest, entry.entryTimestamp);
  }
  return earliest;
}

/** Per-rung revived deferral state for dispatch (review
 *  6316236166): the earliest unevaluated revived fill candle plus
 *  the first fill that opened it. Extracted from the live executor
 *  for complexity. */
interface LadderRevivedDeferralState {
  fromTs: number | undefined;
  fill: LadderFillEvent | undefined;
}

function ladderNoteRevivedDeferral(
  state: LadderRevivedDeferralState,
  fill: LadderFillEvent,
  closes: readonly LadderCloseEvent[],
): void {
  const ts = ladderUnevaluatedRevivedFillTs(fill, closes);
  if (ts === undefined) return;
  state.fromTs = state.fromTs === undefined ? ts : Math.min(state.fromTs, ts);
  state.fill ??= fill;
}

/** Whether dispatch must defer before this step: everything except
 *  an ENTRY on the revived fill candle itself (those still submit
 *  per-rung; closes on/after that candle and all later-candle
 *  steps defer until the candle settles). */
function ladderRevivedDeferralBlocksStep(
  state: LadderRevivedDeferralState,
  stepKind: "entry" | "close",
  stepTs: number,
): boolean {
  return (
    state.fromTs !== undefined &&
    !(stepKind === "entry" && stepTs === state.fromTs)
  );
}

function ladderRevivedDeferralError(
  state: LadderRevivedDeferralState,
): ExchangeError {
  return new ExchangeError(
    `${REVIVED_DEFERRED_PREFIX}: ${state.fill?.side} rung ${state.fill?.rungIndex} confirmed with unevaluated fill-candle exits — later-candle orders deferred until that candle settles`,
  );
}

/** Success outcome for the live executor, with the optional
 *  revived-unevaluated cursor bar attached only when present. */
function ladderLiveSuccessOutcome(
  recoveryIds: readonly string[],
  revivedUnevaluatedFromTs: number | undefined,
): LadderLiveOutcome {
  const outcome: LadderLiveOutcome = { recoveryIds: [...recoveryIds] };
  if (revivedUnevaluatedFromTs !== undefined) {
    Object.assign(outcome, { revivedUnevaluatedFromTs });
  }
  return outcome;
}

/** Checkpoint state with a pending revived fill candle (review
 *  6315959838 #6): merges the fill timestamp into exitOnlyCandles at
 *  checkpoint write time; unchanged state for ordinary fills. */
function ladderEntryStateWithRevivedMarker(
  entryState: LadderPaperState,
  fill: LadderFillEvent,
  closes: readonly LadderCloseEvent[],
): LadderPaperState {
  const revivedFillTs = ladderUnevaluatedRevivedFillTs(fill, closes);
  if (revivedFillTs === undefined) return entryState;
  return {
    ...entryState,
    exitOnlyCandles: mergeLadderExitOnlyCandles(entryState.exitOnlyCandles, [
      revivedFillTs,
    ]),
  };
}

/** Hold outcome for a retained PARTIAL close fill (review
 *  6317119584 #1), or null when no partial fill was persisted (or an
 *  earlier confirmed close is recovery-retained, in which case the
 *  caller's unbooked partial-outcome branch applies first): the
 *  partial checkpoint is ALREADY canonical (cursor unchanged), so
 *  the plain rollback below must never overwrite it with the
 *  pre-bar snapshot and lose the remainder tracking. */
function ladderPartialExitHoldOutcome(
  persistedPartialExitCount: number,
  partialAppliedThrough: number,
  entryW: WorkingState,
  snapshot: WorkingState,
  partialRecoveryIds: readonly string[],
  failureReason: string,
): LadderLiveOutcome | null {
  if (persistedPartialExitCount <= 0 || partialAppliedThrough >= 0) {
    return null;
  }
  return {
    recoveryIds: [...partialRecoveryIds],
    holdResult: {
      action: "hold",
      capital: toNumber(snapshot.capital),
      peakCapital: toNumber(snapshot.peak),
      openRungs: openRungCount(entryW),
      closedThisIteration: 0,
      // Unbooked (review 6319523445 #1): the checkpoint landed but the
      // confirmed partial PnL is NOT booked — no equity/unrealized on
      // this hold. The typed flag makes the watchlist caller skip
      // portfolio writes until the cumulative close commits.
      bookingStatus: "unbooked" as const,
      note: `live ladder execution failed (bar rolled back; ${persistedPartialExitCount} partial close fill(s) retained in persisted state with the remaining quantity tracked and the candle cursor unchanged, so the retry requests only the remainder and books cumulatively when it completes; close unbooked until the cumulative close commits): ${failureReason}`,
    },
  };
}

/** Hold outcome for a revived-entry deferral (review 6315959838
 *  #2) or a retained partial close (review 6317119584 #1), or null
 *  when neither was retained (in which case the ordinary rollback
 *  path applies). Extracted from the executor's failure handling
 *  for complexity. */
function ladderDeferredRevivedOutcome(
  failureReason: string,
  partialAppliedThrough: number,
  persistedEntryCount: number,
  entryW: WorkingState,
  snapshot: WorkingState,
  partialRecoveryIds: readonly string[],
  persistedPartialExitCount = 0,
): LadderLiveOutcome | null {
  if (!failureReason.startsWith(REVIVED_DEFERRED_PREFIX)) {
    return ladderPartialExitHoldOutcome(
      persistedPartialExitCount,
      partialAppliedThrough,
      entryW,
      snapshot,
      partialRecoveryIds,
      failureReason,
    );
  }
  if (partialAppliedThrough < 0 && persistedEntryCount <= 0) return null;
  return {
    recoveryIds: [...partialRecoveryIds],
    holdResult: {
      action: "hold",
      capital: toNumber(snapshot.capital),
      peakCapital: toNumber(snapshot.peak),
      openRungs: openRungCount(entryW),
      closedThisIteration: 0,
      bookingStatus:
        partialAppliedThrough >= 0 ||
        persistedPartialExitCount > 0 ||
        workingHasUnresolvedPartialExit(entryW)
          ? "unbooked"
          : "booked",
      note:
        `live ladder execution deferred at a revived entry (entry retained in checkpoint with its fill candle exit-only pending; ` +
        `later-candle orders deferred until that candle's exits settle` +
        (partialAppliedThrough >= 0
          ? `; ${partialRecoveryIds.length} confirmed rung exit(s) retained in recovery ${partialRecoveryIds.join(",")}, close unbooked`
          : "") +
        `): ${failureReason}`,
    },
  };
}

interface LadderLiveOutcome {
  readonly holdResult?: LadderPaperIterationResult;
  readonly recoveryIds: readonly string[];
  /**
   * Earliest bar whose revived-candidate exit was NOT evaluated in
   * this batch (reviews 6315242773 #2, 6315562428 #5): a capture-only
   * candidate (same-side held rungs kept it unfilled in the model)
   * confirmed at dispatch opens a position the modeled bars never
   * saw — including its OWN fill bar, whose low/high may already
   * cross the revived side's stop. The caller holds the cursor
   * BEFORE this bar and marks it and every later processed bar
   * exit-only, so the next iteration evaluates the revived rung's
   * exits (fill candle included) instead of advancing past them.
   * Marked (flat-side) candidates evaluated in-model and never
   * appear here.
   */
  readonly revivedUnevaluatedFromTs?: number;
}

/** A venue-confirmed exit that neither booking nor recovery retained. */
interface UnretainedConfirmedExit {
  readonly orderId: string;
  readonly recoveryId: string;
  /** Kill-switch engagement outcome already attempted by the failed
   *  checkpoint save (review 6319523445 #6): undefined while no
   *  attempt has been made, so the outer handler engages exactly
   *  once and never re-engages (or misreports ENGAGED) after one. */
  readonly killSwitchEngagement?: LadderStateSaveOutcome["killSwitchEngagement"];
}

/** Mutable per-order cells for unretained exits (assigned inside
 *  the onConfirmedExit closure). Keyed by exit order id, in first
 *  failure order (review 6322209334 #2): one failed recovery write
 *  must never overwrite another's record, and a later successful
 *  write clears ONLY its own order's entry — each pending record
 *  remains until ITS durable write succeeds. */
interface UnretainedConfirmedExitRef {
  readonly byOrderId: Map<string, UnretainedConfirmedExit>;
}

function recordUnretainedConfirmedExit(
  ref: UnretainedConfirmedExitRef,
  exit: UnretainedConfirmedExit,
): void {
  ref.byOrderId.set(exit.orderId, exit);
}

function clearUnretainedConfirmedExit(
  ref: UnretainedConfirmedExitRef,
  orderId: string,
  recoveryId: string,
): void {
  for (const [key, exit] of ref.byOrderId) {
    if (key === orderId || exit.recoveryId === recoveryId) {
      ref.byOrderId.delete(key);
    }
  }
}

/** A venue-confirmed entry that neither state nor recovery retained. */
interface UnretainedConfirmedEntry {
  readonly orderId: string;
  /** Kill-switch engagement outcome of the failed checkpoint (#11):
   *  undefined while the save is still in flight. */
  readonly killSwitchEngagement?: LadderStateSaveOutcome["killSwitchEngagement"];
}

/** Mutable cell for the unretained entry (assigned inside the onConfirmedEntry closure). */
interface UnretainedConfirmedEntryRef {
  current: UnretainedConfirmedEntry | null;
}

/** Overlay this bar's seeded ladder geometry (bases, armed rungs)
 *  from the post-bar working state onto a pre-bar snapshot, for the
 *  confirmed-entry persist (review 6310696230). Theoretical fills not
 *  yet confirmed stay armed-but-unfilled; snapshot-filled rungs stay
 *  filled even when the bar closed them theoretically (their venue
 *  close has not been sent yet).
 *
 *  The PAUSE deliberately stays pre-bar (review 6311103299 #5): if the
 *  same candle filled a rung AND triggered its model stop, copying the
 *  post-bar loss pause into the entry checkpoint would make the
 *  restart skip exit evaluation (advanceLadderBar returns early while
 *  paused) and then advance the candle cursor past the stop. The new
 *  pause applies only once the corresponding exit is actually booked —
 *  the replayed bar re-evaluates the stop with the pre-bar pause. */
function overlayEntryGeometry(
  entryW: WorkingState,
  w: WorkingState,
  fills: readonly LadderFillEvent[],
): void {
  const fillKeys = new Set(fills.map((f) => `${f.side}:${f.rungIndex}`));
  for (const side of ["long", "short"] as const) {
    if (sideBase(w, side) > 0) setSideBase(entryW, side, sideBase(w, side));
    for (const rung of sideRungs(w, side)) {
      const unsentTheoretical =
        rung.filled && fillKeys.has(`${side}:${rung.rungIndex}`);
      const merged = unsentTheoretical
        ? {
            ...rung,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: undefined,
            filledQtyExact: undefined,
            remainingQtyExact: undefined,
            partialExitQtyExact: undefined,
            partialExitComponentExact: undefined,
            partialExitFeeExact: undefined,
            partialCloseOrderId: undefined,
            partialCloseOrderQtyExact: undefined,
            partialCloseOrderNotionalExact: undefined,
            partialCloseOrderFeeExact: undefined,
            partialCloseTriggerTimestamp: undefined,
            partialCloseReason: undefined,
            partialClosePauseEligible: undefined,
            entryFillSource: undefined,
            entryOrderId: undefined,
            entryFee: undefined,
          }
        : { ...rung };
      const list = sideRungs(entryW, side);
      const at = list.findIndex((r) => r.rungIndex === rung.rungIndex);
      if (at >= 0) {
        if (!list[at]!.filled) list[at] = merged;
      } else {
        list.push(merged);
      }
    }
    sideRungs(entryW, side).sort((a, b) => a.rungIndex - b.rungIndex);
  }
  // entryW.paused intentionally retains the PRE-BAR value (snapshot
  // clone) — see the doc comment above (6311103299 #5).
}

/** Restore a side's base (and armed ladder) when both the pre-bar
 *  snapshot and post-bar state lost it — the bar seeded then reset
 *  the side. Derives base/step from the confirmed fill (review
 *  6310696230). */
function ensureEntrySideGeometry(
  entryW: WorkingState,
  w: WorkingState,
  fill: LadderFillEvent,
  options: LadderPaperTradingOptions,
): void {
  const theoretical = sideRungs(w, fill.side).find(
    (r) => r.rungIndex === fill.rungIndex && r.filled,
  );
  // Seed-generation replacement (review 6316820236 major): when the
  // fill candle seeded a NEW ladder and its own modeled stop already
  // cleared the post-bar base, the checkpoint cloned from the pre-batch
  // snapshot still carries the PREVIOUS ladder's nonzero base — and
  // the old early-return kept it (base 100 pairing with the new rung
  // at 110 put the stop at 92.3 instead of 102.3). The fill event's
  // level/step ARE the seed-time geometry, so derive the seed base
  // from them: a fill belonging to the snapshot ladder derives that
  // same base (no-op), while a new-seed fill derives a different one
  // and must replace base (and the armed ladder) wholesale. Only the
  // fill-carried step is trusted for this comparison — fallback steps
  // are too approximate to declare a generation change.
  if (sideBase(entryW, fill.side) !== 0) {
    if (fill.step === undefined) return;
    const derivedBase =
      fill.side === "long"
        ? fill.level + fill.rungIndex * fill.step
        : fill.level - fill.rungIndex * fill.step;
    const currentBase = sideBase(entryW, fill.side);
    const tolerance =
      1e-9 * Math.max(1, Math.abs(derivedBase), Math.abs(currentBase));
    if (Math.abs(derivedBase - currentBase) <= tolerance) return;
    // Future-lifetime guard: a rung filled AFTER this fill's candle
    // (a replacement recovery replay restored into the snapshot) is
    // not this seed's predecessor — never rebuild it away.
    if (
      fill.entryTimestamp !== undefined &&
      sideRungs(entryW, fill.side).some(
        (r) => r.filled && r.entryTimestamp > fill.entryTimestamp!,
      )
    ) {
      return;
    }
    setSideBase(entryW, fill.side, derivedBase);
    setSideRungs(
      entryW,
      fill.side,
      buildSideRungs(
        fill.side,
        derivedBase,
        fill.step,
        Math.max(1, Math.floor(options.rungs ?? 1)),
      ),
    );
    return;
  }
  // Step fallback chain (#5): the FILL EVENT's original step first —
  // when the model already removed the rung, theoretical is gone and
  // any rung-derived step would move the side base/stop boundary —
  // then theoretical rung, then any rung overlaid into entryW (the
  // other side seeded on the same candle shares the step), then the
  // level-derived approximation.
  const step =
    fill.step ??
    theoretical?.step ??
    sideRungs(entryW, fill.side)[0]?.step ??
    sideRungs(entryW, fill.side === "long" ? "short" : "long")[0]?.step ??
    fill.level * (options.gridStepPct / 100);
  const base =
    fill.side === "long"
      ? fill.level + fill.rungIndex * step
      : fill.level - fill.rungIndex * step;
  setSideBase(entryW, fill.side, base);
  if (sideRungs(entryW, fill.side).length === 0) {
    setSideRungs(
      entryW,
      fill.side,
      buildSideRungs(
        fill.side,
        base,
        step,
        Math.max(1, Math.floor(options.rungs ?? 1)),
      ),
    );
  }
}

/** Merge the confirmed-entry checkpoint geometry (bases + armed rungs)
 *  into the partial-close working state (review 6311103299 #6).
 *  Lifetimes already closed in the confirmed prefix are NEVER
 *  re-imported (review 6316820236 major): the geometry source is
 *  snapshot-based, so a rung closed on an earlier candle of this
 *  batch would otherwise be pushed back as filled and survive its
 *  own recovery replay. Only FILLED rungs are skipped — an armed
 *  rung reseeded in the same slot is new geometry, and a new fill
 *  stamped into the slot (different lifetime) is untouched. */
function mergeEntryGeometryIntoPartial(
  partialW: WorkingState,
  entryW: WorkingState,
  closedLifetimes?: readonly Pick<
    LadderCloseEvent,
    "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
  >[],
): void {
  // Build from the CONFIRMED ENTRY checkpoint geometry first
  // (review 6311103299 #6): bases + armed rungs seeded by this
  // bar live in entryW, not in the pre-bar snapshot partialW was
  // cloned from. Merging only the stamped fills lost a surviving
  // side's base/armed rungs (base 0 -> wrong default stop) when
  // replay upserted the recovery snapshot. Pre-close cash and
  // counters stay partialW's (pre-bar); pause stays pre-bar too.
  for (const side of ["long", "short"] as const) {
    if (sideBase(entryW, side) > 0) {
      setSideBase(partialW, side, sideBase(entryW, side));
    }
    const partialList = sideRungs(partialW, side);
    for (const entryRung of sideRungs(entryW, side)) {
      if (
        entryRung.filled &&
        closedLifetimes?.some((closed) =>
          rungMatchesCloseLifetime(entryRung, closed),
        )
      ) {
        continue;
      }
      const at = partialList.findIndex(
        (r) => r.rungIndex === entryRung.rungIndex,
      );
      if (at < 0) partialList.push({ ...entryRung });
      else if (!partialList[at]!.filled) {
        partialList[at] = { ...entryRung };
      }
    }
    partialList.sort((a, b) => a.rungIndex - b.rungIndex);
  }
}

/** Drop excluded modeled closes from the caller's booking list, in
 *  place and descending so earlier indexes stay valid (review
 *  6311806578 #2). Runs AFTER reconcile, whose index alignment refers
 *  to the pre-drop list. */
function dropExcludedLadderCloses(
  closes: LadderCloseEvent[],
  excludedIndexes: readonly number[] | undefined,
): void {
  const descending = [...(excludedIndexes ?? [])].sort((a, b) => b - a);
  for (const index of descending) {
    if (index >= 0 && index < closes.length) closes.splice(index, 1);
  }
}

/** Bracket marker fields for a partial-recovery stamped rung: present
 *  only when this bar's entry left the bracket pending (review
 *  6311806578 #3), so replaying a close cannot strand the surviving
 *  rung without its venue bracket retry. */
interface LadderPartialBracketFields {
  bracketPending?: boolean;
  bracketTakeProfit?: number;
  bracketStopLoss?: number;
}

function ladderPartialBracketFields(
  entry: LadderLiveEntry,
): LadderPartialBracketFields {
  const fields: LadderPartialBracketFields = {};
  if (entry.bracketPending === true) {
    fields.bracketPending = true;
    fields.bracketTakeProfit = entry.bracketTakeProfit;
    fields.bracketStopLoss = entry.bracketStopLoss;
  }
  return fields;
}

/** Stamped rung for a confirmed entry merged into partial recovery
 *  state (review 6312368739 #2/#4/#5): original fill step, entry-time
 *  fraction, bracket fields carried verbatim. */
function partialConfirmedEntryRung(
  entry: LadderLiveEntry,
  existing: LadderPaperRungState | undefined,
  fillEvent: LadderFillEvent | undefined,
  matchingClose: LadderCloseEvent | undefined,
  // Entry-price fallback when neither an existing rung nor a fill
  // event carries the level (the modeled close's entry price at
  // close-confirm time; the fill price at entry-confirm time).
  fallbackEntryPrice: number,
  options: LadderPaperTradingOptions,
  fallbackTimestamp: number,
  existingFraction: number | undefined,
): LadderPaperRungState {
  return {
    ...(existing ?? {
      rungIndex: entry.rungIndex,
      side: entry.side,
      level: fillEvent?.level ?? fallbackEntryPrice,
      // Original fill step (#5), not a price-derived step.
      step:
        fillEvent?.step ??
        (Math.abs(
          toNumber(entry.fill.filledPrice) -
            (fillEvent?.level ?? fallbackEntryPrice),
        ) ||
          fallbackEntryPrice * (options.gridStepPct / 100)),
      entryBar: 0,
      entryTimestamp: 0,
    }),
    filled: true,
    // Entry-time fraction (#4) through partial recovery too.
    positionFraction:
      entry.positionFraction ??
      fillEvent?.positionFraction ??
      existingFraction ??
      matchingClose?.positionFraction,
    entryPrice: toNumber(entry.fill.filledPrice),
    // Confirmed fill timestamp first (review 6313160180 #5): in a
    // catch-up batch the fallback is the BATCH's final candle, which
    // would stamp a T2 replacement entry with T3 and run its
    // max-hold exit one candle late after replay.
    entryTimestamp:
      entry.entryTimestamp ??
      matchingClose?.entryTimestamp ??
      fallbackTimestamp,
    filledQty: toNumber(entry.fill.filledQty),
    filledQtyExact: entry.fill.filledQty.toString(),
    // A fresh fill has no partial exit yet (review 6317119584 #1):
    // never inherit remainder/partial evidence from the slot.
    remainingQtyExact: undefined,
    partialExitQtyExact: undefined,
    partialExitComponentExact: undefined,
    partialExitFeeExact: undefined,
    partialCloseOrderId: undefined,
    partialCloseOrderQtyExact: undefined,
    partialCloseOrderNotionalExact: undefined,
    partialCloseOrderFeeExact: undefined,
    partialCloseTriggerTimestamp: undefined,
    partialCloseReason: undefined,
    partialClosePauseEligible: undefined,
    entryFillSource: "live",
    entryOrderId: entry.fill.orderId,
    entryFee: entry.fill.fee,
    // Carry a failed bracket attachment into the partial recovery
    // state (review 6311806578 #3): without the marker + prices,
    // replaying this close would strand the surviving rung without
    // its venue bracket retry.
    ...ladderPartialBracketFields(entry),
  };
}

/** Stamped rung for a confirmed-entry checkpoint (review 6312368739
 *  #4/#5): original fill step and entry-time fraction survive even
 *  when the post-bar model already closed the rung (theoretical
 *  fallback carries the fill event's own geometry). */
function confirmedEntryRung(
  fill: LadderFillEvent,
  confirmed: FuturesOrderFill,
  bracket: LadderLiveBracket | undefined,
  theoretical: LadderPaperRungState | undefined,
  matchingClose: LadderCloseEvent | undefined,
  options: LadderPaperTradingOptions,
  fallbackTimestamp: number,
): LadderPaperRungState {
  return {
    ...(theoretical ?? {
      rungIndex: fill.rungIndex,
      side: fill.side,
      level: fill.level,
      step: fill.step ?? fill.fillPrice * (options.gridStepPct / 100),
      entryBar: 0,
      entryTimestamp: matchingClose?.entryTimestamp ?? fallbackTimestamp,
    }),
    filled: true,
    entryPrice: toNumber(confirmed.filledPrice),
    // The fill event's own bar first (review 6314892115 #1): a revived
    // paused-bar candidate has no theoretical filled rung, and the
    // batch-final fallback would misstamp its lifetime by bars.
    entryTimestamp:
      fill.entryTimestamp ??
      theoretical?.entryTimestamp ??
      matchingClose?.entryTimestamp ??
      fallbackTimestamp,
    filledQty: toNumber(confirmed.filledQty),
    filledQtyExact: confirmed.filledQty.toString(),
    // Fresh fill: no partial exit yet (review 6317119584 #1) — clear
    // any remainder/partial evidence the theoretical spread carried.
    remainingQtyExact: undefined,
    partialExitQtyExact: undefined,
    partialExitComponentExact: undefined,
    partialExitFeeExact: undefined,
    partialCloseOrderId: undefined,
    partialCloseOrderQtyExact: undefined,
    partialCloseOrderNotionalExact: undefined,
    partialCloseOrderFeeExact: undefined,
    partialCloseTriggerTimestamp: undefined,
    partialCloseReason: undefined,
    partialClosePauseEligible: undefined,
    entryFillSource: "live",
    entryOrderId: confirmed.orderId,
    entryFee: confirmed.fee,
    // Entry-time fraction (#4): persisted even when the post-bar
    // model already closed this rung — a restart must size marked
    // PnL from the fraction in force at fill, not the current cap.
    positionFraction:
      fill.positionFraction ??
      theoretical?.positionFraction ??
      matchingClose?.positionFraction ??
      Math.max(0, Math.min(1, (options.maxPositionPct ?? 100) / 100)),
    // Bracket attaches AFTER this persist (6311103299 #4): the marker
    // survives a crash/failure during setTradingStop and drives the
    // restart retry; cleared only on venue accept. The EXACT prices
    // submitted first are persisted here too (review 6311517190 #2).
    bracketPending: true,
    bracketTakeProfit: bracket?.takeProfit,
    bracketStopLoss: bracket?.stopLoss,
  };
}

/** Cursor for the plain live-execution rollback: the pre-iteration
 *  cursor whenever the bar's stops were never (fully) processed — a
 *  repository read failure, any modeled close in the batch, or a
 *  truncated/incomplete window whose modeled prefix this rollback
 *  discards — else the last fetched candle. `windowTruncated` is the
 *  fetch/model-level completeness verdict (review 6314283780 #3):
 *  the contiguous fetch cut dropped later candles, or a pending
 *  exit-only marker was never evaluated — either way the cursor must
 *  stay before the earliest unprocessed marker even when
 *  processedThrough happens to equal the (cut) window's last candle. */
function ladderRollbackCursorTimestamp(
  state: LadderPaperState,
  last: CandleLike,
  processedThrough: CandleLike | undefined,
  hasCloses: boolean,
  failure:
    | ExchangeError
    | RiskGuardFailure
    | PaperTradingRepositoryError
    | KillSwitchError,
  windowTruncated = false,
): Date | null {
  const truncatedWindow =
    windowTruncated ||
    processedThrough?.timestamp.getTime() !== last.timestamp.getTime();
  return failure instanceof PaperTradingRepositoryError ||
    hasCloses ||
    truncatedWindow
    ? state.lastTimestamp
    : last.timestamp;
}

function executeLadderLiveEvents(
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  snapshot: WorkingState,
  fills: readonly LadderFillEvent[],
  closes: LadderCloseEvent[],
  last: CandleLike,
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  processedThrough?: CandleLike,
  windowTruncated?: boolean,
  processedBarTimestamps?: readonly number[],
  barGeometryByTs?: ReadonlyMap<number, WorkingState>,
): Effect.Effect<
  LadderLiveOutcome | null,
  PaperTradingRepositoryError | KillSwitchError
> {
  return Effect.gen(function* () {
    if (
      options.isLive !== true ||
      (fills.length === 0 && closes.length === 0)
    ) {
      return null;
    }
    if (Option.isNone(services.adapter) || Option.isNone(services.riskGuard)) {
      return {
        recoveryIds: [],
        holdResult: ladderHoldResult(
          state,
          "live ladder requested but FuturesExchangeAdapter/RiskGuard not provided",
        ),
      };
    }
    // Incremental per-rung exit persistence (finding 4): each confirmed
    // exit is recovery-persisted — with a cumulative partial state in
    // which ONLY the confirmed closes so far are removed — BEFORE the
    // next rung's exit is attempted. A later rung failure (or a crash)
    // therefore never discards an earlier confirmed fill, and the
    // unconfirmed rung stays open in the partial state.
    const partialW = cloneWorking(snapshot);
    // Lifetimes removed from partialW by confirmed/model-kept closes
    // in this batch (review 6316820236 major): geometry merges must
    // never re-import them from snapshot-based sources. Rolled back
    // together with partialW when a recovery persist fails.
    const partialClosedLifetimes: Array<
      Pick<
        LadderCloseEvent,
        "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
      >
    > = [];
    let partialCumulative = money(0);
    let partialAppliedThrough = -1;
    const partialRecoveryIds: string[] = [];
    // Per-append snapshot sequence (review 6321896208 #1): assigned
    // at each persist attempt so successful writes carry strictly
    // increasing sequences in write order, whatever their
    // created_at millisecond. Failed attempts leave gaps only.
    let recoverySnapshotSeq = 0;
    // Each recovery payload is persisted ONCE, at its own close, with
    // the partial state as of that trade's booked prefix (review
    // 6314609318 #3/#8): later entries/closes in this batch never
    // rewrite earlier payloads (no O(n^2) refresh, and no payload can
    // account for a later unbooked exit). A later confirmed entry
    // checkpoint is protected at replay time instead: replay merges
    // the retained exit onto the current canonical state by rung
    // lifetime (see mergeLadderRecoveryOntoCurrent), so an
    // unrefreshed payload can never overwrite the newer checkpoint.
    // Fill-bar geometry lookup (review 6316236166): the modeled
    // post-bar snapshot for a candle timestamp, or undefined for
    // legacy fills without one (callers fall back to `w`).
    const barGeometryForTs = (
      ts: number | undefined,
    ): WorkingState | undefined =>
      ts === undefined ? undefined : barGeometryByTs?.get(ts);
    // Recovery payloads merge geometry as of THEIR close's bar, not
    // the final batch state: a later candle's reseed (base/step)
    // must never ride into an earlier close's snapshot, where
    // replay would keep it over the newer entry checkpoint's base.
    // Merging is monotonic by bar timestamp — each payload keeps
    // the geometry prefix current at its own close.
    let partialGeometryMergedThroughTs = Number.NEGATIVE_INFINITY;
    const partialStampedEntryKeys = new Set<string>();
    const ensurePartialGeometryMerged = (throughTs?: number): void => {
      const ts = throughTs ?? Number.NEGATIVE_INFINITY;
      if (ts <= partialGeometryMergedThroughTs) return;
      partialGeometryMergedThroughTs = ts;
      const geometryW = barGeometryForTs(throughTs);
      if (geometryW === undefined) {
        mergeEntryGeometryIntoPartial(partialW, entryW, partialClosedLifetimes);
        return;
      }
      // Overlay onto the CURRENT partial state, not the pre-batch
      // snapshot (review 6316820236 major): cloning the snapshot
      // re-imported lifetimes this batch already closed (a T1 close
      // removed rung 1 from partialW; the T2 merge added it back).
      // Cloning partialW keeps the confirmed prefix intact while the
      // overlay still contributes this candle's bases/armed rungs,
      // and a new fill in a closed slot arrives via its own stamp.
      const barEntryW = cloneWorking(partialW);
      overlayEntryGeometry(barEntryW, geometryW, fills);
      mergeEntryGeometryIntoPartial(
        partialW,
        barEntryW,
        partialClosedLifetimes,
      );
    };
    // Stamp one confirmed entry into the partial state (lifetime
    // graft: reuse the slot's existing rung geometry only when it IS
    // this entry's lifetime — order id, else entry timestamp; a
    // different lifetime in the slot is a rung this batch closes
    // separately, and grafting onto it would overwrite its geometry
    // with the replacement's and lose the old position from the
    // partial snapshot). Incremental (review 6314283780 #1): entries
    // confirm interleaved with closes now, so each entry stamps
    // exactly once, whenever it is first observed — at its dependent
    // close, or at entry-confirm time for the recovery refresh.
    const stampEntryIntoPartial = (
      entry: LadderLiveEntry,
      fallbackEntryPrice: number,
    ): void => {
      const key = `${entry.side}:${entry.rungIndex}:${entry.fill.orderId}`;
      if (partialStampedEntryKeys.has(key)) return;
      partialStampedEntryKeys.add(key);
      ensurePartialGeometryMerged(entry.entryTimestamp);
      const fillEvent =
        fills.find(
          (f) =>
            f.side === entry.side &&
            f.rungIndex === entry.rungIndex &&
            f.entryTimestamp !== undefined &&
            entry.entryTimestamp !== undefined &&
            f.entryTimestamp === entry.entryTimestamp,
        ) ??
        fills.find(
          (f) => f.side === entry.side && f.rungIndex === entry.rungIndex,
        );
      const matchingClose = closes.find(
        (c) =>
          entryMatchesCloseLifetime(entry, c) ||
          (c.side === entry.side &&
            c.rungIndex === entry.rungIndex &&
            entry.entryTimestamp === undefined),
      );
      // Seed geometry for THIS fill's generation (review 6317119584
      // #2): the geometry merge above only contributes bases > 0
      // from the post-stop bar snapshot, where a ladder that seeded
      // AND stopped on its fill candle has its base cleared to 0 —
      // merging it kept the PREVIOUS ladder's base (100) in the
      // recovery payload while the entry checkpoint carried the new
      // seed base (110), so the retry evaluated the surviving rung
      // against the stale stop. Derive the base from the confirmed
      // fill's own level/step (the same derivation the entry
      // checkpoint applies) before stamping; closed lifetimes stay
      // filtered by the merge above and by removePartialRung.
      if (fillEvent !== undefined) {
        ensureEntrySideGeometry(
          partialW,
          barGeometryForTs(entry.entryTimestamp) ?? w,
          fillEvent,
          options,
        );
      }
      // Re-read the slot AFTER the geometry derivation: replacing a
      // generation rebuilds the side's rung list wholesale.
      const list =
        entry.side === "long" ? partialW.longRungs : partialW.shortRungs;
      const at = list.findIndex((r) => r.rungIndex === entry.rungIndex);
      const existing = at >= 0 ? list[at] : undefined;
      const existingIsThisLifetime =
        existing !== undefined &&
        (existing.entryOrderId !== undefined
          ? existing.entryOrderId === entry.fill.orderId
          : entry.entryTimestamp === undefined ||
            existing.entryTimestamp === 0 ||
            existing.entryTimestamp === entry.entryTimestamp);
      const stamped = partialConfirmedEntryRung(
        entry,
        existingIsThisLifetime ? existing : undefined,
        fillEvent,
        matchingClose,
        fallbackEntryPrice,
        options,
        last.timestamp.getTime(),
        existingIsThisLifetime ? existing?.positionFraction : undefined,
      );
      if (at >= 0) list[at] = stamped;
      else list.push(stamped);
    };
    // Persist (or refresh) one confirmed-close recovery payload from
    // the CURRENT partial state. The cursor stays PRE-BAR (review
    // 6311806578 #4 — see onConfirmedExit).
    const persistRecoveryPayload = (
      recoveryId: string,
      trade: LadderPaperTrade,
      notificationId: string,
    ): Effect.Effect<
      { saved: true } | { saved: false; reason: string },
      never,
      never
    > =>
      Effect.gen(function* () {
        if (repo.saveConfirmedCloseRecovery === undefined) {
          return {
            saved: false,
            reason: "saveConfirmedCloseRecovery not available",
          } as const;
        }
        const partialState = workingToState(
          options,
          partialW,
          state.lastTimestamp,
          state,
        );
        const exitBaselines = yield* resolveLadderBaselines(options);
        const saved = yield* repo
          .saveConfirmedCloseRecovery({
            id: recoveryId,
            engine: "ladder",
            exchange: options.exchange,
            symbol: options.symbol,
            payload: serializeLadderRecovery(
              partialState,
              [trade],
              trade.pnl,
              notificationId,
              {
                baselineCapital: exitBaselines.capital,
                baselineByDate: exitBaselines.byDate,
                dailyLossPool: ladderDailyLossPool(options),
                snapshotSeq: ++recoverySnapshotSeq,
              },
            ),
            createdAt: new Date().toISOString(),
          })
          .pipe(Effect.result);
        if (saved._tag === "Failure") {
          return {
            saved: false,
            reason:
              saved.failure instanceof Error
                ? saved.failure.message
                : String(saved.failure),
          } as const;
        }
        return { saved: true } as const;
      });
    // Review 6309269704 #6: a venue-confirmed exit whose recovery insert
    // FAILED is tracked separately from an unconfirmed close — neither
    // booking nor recovery retained it, so the kill switch must latch
    // with its order id instead of an ordinary rollback.
    const unretainedConfirmedExitRef: UnretainedConfirmedExitRef = {
      byOrderId: new Map(),
    };
    const removePartialRung = (close: LadderCloseEvent): void => {
      // Record the closed lifetime first (review 6316820236 major):
      // later geometry merges in this batch must not restore it.
      partialClosedLifetimes.push({
        side: close.side,
        rungIndex: close.rungIndex,
        entryOrderId: close.entryOrderId,
        entryTimestamp: close.entryTimestamp,
      });
      // Lifetime match (#4): only the rung THIS close belongs to is
      // removed — a replacement rung stamped into the same slot earlier
      // in this batch (newer entryTimestamp/orderId) survives the old
      // exit's recovery booking instead of being deleted by index.
      if (close.side === "long") {
        partialW.longRungs = partialW.longRungs.filter(
          (r) => !rungMatchesCloseLifetime(r, close),
        );
      } else {
        partialW.shortRungs = partialW.shortRungs.filter(
          (r) => !rungMatchesCloseLifetime(r, close),
        );
      }
    };
    const countPartialModelOutcome = (close: LadderCloseEvent): void => {
      const modelPricePnl =
        close.entryPrice > 0
          ? close.side === "long"
            ? (close.exitPrice - close.entryPrice) / close.entryPrice
            : (close.entryPrice - close.exitPrice) / close.entryPrice
          : 0;
      const { makerFee, takerFee, crossFee } = ladderFeeRates(options);
      const modelFee =
        close.reason === "target"
          ? makerFee * 2 + crossFee
          : makerFee + takerFee + crossFee;
      if (close.reason === "liquidation" || modelPricePnl - modelFee < 0) {
        partialW.totalLosses += 1;
      } else {
        partialW.totalWins += 1;
      }
    };
    const applyPartialClose = (
      close: LadderCloseEvent,
      fill: FuturesOrderFill,
      entries: readonly LadderLiveEntry[],
    ): LadderPaperTrade => {
      const entry = entries.find((e) => entryMatchesCloseLifetime(e, close));
      const entryPrice = entry
        ? entry.fill.filledPrice
        : money(close.entryPrice);
      const entryFee = entry ? entry.fill.fee : (close.entryFee ?? money(0));
      const entryQty = entry
        ? entry.fill.filledQty
        : ladderCloseQtyDecimal(close);
      // Cumulative completion (review 6317119584 #1): see
      // settledCloseBookedPnl — prior partials book in this one trade.
      const prior =
        entry !== undefined
          ? ladderPriorPartialEvidence({})
          : ladderPriorPartialEvidence(close);
      const filledNow = Decimal.min(entryQty, fill.filledQty);
      const matchedQty = prior.qty.plus(filledNow);
      const priceDelta =
        close.side === "long"
          ? fill.filledPrice.minus(entryPrice)
          : entryPrice.minus(fill.filledPrice);
      const confirmedComponent = prior.component
        .plus(priceDelta.times(filledNow))
        .minus(entryFee)
        .minus(fill.fee);
      const capitalBeforeModel = money(close.capitalBefore);
      const capitalAfterModel = money(close.capitalAfter);
      const capitalBeforeConfirmed = capitalBeforeModel.plus(partialCumulative);
      // Same venue-economics rule as final booking (#3): confirmed
      // component + funding leg, no modeled PnL carried in.
      const capitalAfterConfirmed = Decimal.max(
        0,
        capitalBeforeConfirmed
          .plus(confirmedComponent)
          .plus(confirmedCloseFunding(close, options, capitalBeforeConfirmed)),
      );
      partialCumulative = capitalAfterConfirmed.minus(capitalAfterModel);
      const pnl = capitalAfterConfirmed.minus(capitalBeforeConfirmed);
      removePartialRung(close);
      countPartialModelOutcome(close);
      reclassifyConfirmedOutcome(partialW, close, options, confirmedComponent);
      partialW.capital = capitalAfterConfirmed;
      partialW.peak = Decimal.max(partialW.peak, capitalAfterConfirmed);
      return ladderTradeFromClose(options, {
        ...close,
        entryPrice: toNumber(entryPrice),
        // Quantity-weighted cumulative exit price (review 6319523445
        // #5), mirroring final booking exactly.
        exitPrice: toNumber(
          ladderWeightedExitPrice(
            close.side,
            entryPrice,
            prior,
            filledNow,
            fill.filledPrice,
          ),
        ),
        capitalBefore: capitalBeforeConfirmed.toString(),
        capitalAfter: capitalAfterConfirmed.toString(),
        pnl: pnl.toString(),
        pnlPct: capitalBeforeConfirmed.isZero()
          ? "0"
          : pnl.div(capitalBeforeConfirmed).times(100).toString(),
        qty: toNumber(matchedQty),
        // Exact matched qty + exit fill (review 6316820236 minor):
        // the recovery payload's trade must carry the same unrounded
        // quantities final booking writes, or replay books 0.25.
        qtyExact: matchedQty.toString(),
        entryFee,
        entryOrderId: entry?.fill.orderId ?? close.entryOrderId,
        exitOrderId: fill.orderId,
        exitFee: prior.fee.plus(fill.fee),
        exitFilledQty: toNumber(matchedQty),
        exitFilledQtyExact: matchedQty.toString(),
        fillSource: "live",
      });
    };
    const onConfirmedExit = (
      close: LadderCloseEvent,
      fill: FuturesOrderFill,
      index: number,
      entries: readonly LadderLiveEntry[],
      excludedCloseIndexes: readonly number[],
      pendingCloseIndexes: readonly number[] = [],
    ): Effect.Effect<
      void,
      ExchangeError | RiskGuardFailure | PaperTradingRepositoryError,
      never
    > =>
      Effect.gen(function* () {
        ensurePartialGeometryMerged(close.closedTimestamp);
        for (const entry of entries) {
          stampEntryIntoPartial(entry, close.entryPrice);
        }
        // Materialize any model-kept (null-exit) closes before this one:
        // their rungs never reached the venue, so they close in the
        // partial state at model PnL and stay out of the recovery set.
        // Excluded UNSENT closes (review 6312080197 #3) are NOT
        // model-kept: their rung stays armed in the partial state, no
        // outcome is counted, no PnL lands — only the cumulative
        // adjustment subtracts their modeled PnL so later confirmed
        // closes keep an exact capitalBefore chain (mirrors the final
        // reconcile). Without this skip the incremental recovery
        // snapshot carried the unsent rung's PnL/win-loss with no
        // trade row after a crash+replay.
        // Snapshot the partial state first: if the recovery persist then
        // fails, this rung's close is rolled out of the partial state so
        // the canonical partial state never claims a close whose fill
        // evidence was not durably retained.
        const excludedSet = new Set(excludedCloseIndexes);
        const pendingSet = new Set(pendingCloseIndexes);
        for (let i = partialAppliedThrough + 1; i < index; i++) {
          const skipped = closes[i];
          if (excludedSet.has(i)) {
            partialCumulative = partialCumulative.minus(money(skipped.pnl));
            continue;
          }
          // Pending predecessor (review 6320924732 #3): its lookup
          // was inconclusive, so it is NOT model-kept — never
          // materialize it here. The rung stays filled/open in the
          // recovery snapshot (no PnL, no outcome counted) for the
          // next sweep's reconciliation. Its modeled PnL must still
          // leave the capital chain (review 6321197021 #1): reverse
          // it exactly like an excluded close, so a later confirmed
          // close books from capital that excludes the unbooked
          // pending loss instead of inheriting it with no trade row.
          if (pendingSet.has(i)) {
            partialCumulative = partialCumulative.minus(money(skipped.pnl));
            continue;
          }
          removePartialRung(skipped);
          countPartialModelOutcome(skipped);
          partialW.capital = Decimal.max(
            0,
            partialW.capital.plus(money(skipped.pnl)),
          );
        }
        // Snapshot AFTER the predecessor prefix, BEFORE this close
        // applies (review 6321896208 #2): if the recovery insert
        // then fails, rollback restores exactly this state — the
        // already-applied predecessors (partialAppliedThrough is
        // reset to index−1) stay applied ONCE, while this close's
        // own capital adjustment is rolled out. Restoring the
        // pre-loop cumulative instead would drop the pending/
        // excluded predecessor reversals the retry never re-applies;
        // not restoring it would apply this close's adjustment
        // twice on retry (one −4 trade booking 100 → 92).
        const beforeClose = cloneWorking(partialW);
        const closedLifetimesBeforeClose = [...partialClosedLifetimes];
        const partialCumulativeBeforeClose = partialCumulative;
        const trade = applyPartialClose(close, fill, entries);
        partialAppliedThrough = index;
        if (repo.saveConfirmedCloseRecovery === undefined) return;
        const notificationId = `ladder:${trade.id}`;
        const recoveryId = `ladder-close:${notificationId}`;
        // Cursor stays PRE-BAR (review 6311806578 #4): later closes this
        // bar may still be unconfirmed, and replaying this recovery must
        // leave the same candles eligible so the retained rung's stop
        // re-evaluates — the already-confirmed close above is gone from
        // the replayed state, so it is never re-sent. The batch booking
        // on full success writes the advanced cursor instead.
        const saved = yield* persistRecoveryPayload(
          recoveryId,
          trade,
          notificationId,
        );
        if (!saved.saved) {
          rollbackWorkingState(partialW, beforeClose);
          partialClosedLifetimes.length = 0;
          partialClosedLifetimes.push(...closedLifetimesBeforeClose);
          partialCumulative = partialCumulativeBeforeClose;
          partialAppliedThrough = index - 1;
          recordUnretainedConfirmedExit(unretainedConfirmedExitRef, {
            orderId: fill.orderId,
            recoveryId,
          });
          return yield* Effect.fail(
            new PaperTradingRepositoryError(
              `failed to persist ladder rung recovery ${recoveryId} for confirmed exit ${fill.orderId}: ${saved.reason}`,
            ),
          );
        }
        // The retry saved this exit (review 6321896208 #3): clear
        // ONLY its own unretained record so the outer handler no
        // longer reports it unbooked (or latches the kill switch
        // over a retained fill). Records for OTHER orders whose
        // writes still failed stay pending (review 6322209334 #2).
        clearUnretainedConfirmedExit(
          unretainedConfirmedExitRef,
          fill.orderId,
          recoveryId,
        );
        partialRecoveryIds.push(recoveryId);
      });
    // Incremental per-rung ENTRY persistence (review 6310298142 #3):
    // each confirmed entry fill is stamped onto a snapshot-based
    // working state (candle cursor NOT advanced) and persisted BEFORE
    // the next rung is attempted. A later rung failure therefore
    // cannot roll back an earlier venue fill; the retry loads the
    // retained rung as filled and never re-sends its order.
    //
    // The snapshot is PRE-BAR: overlay the ladder GEOMETRY seeded by
    // this bar's candles from `w` (long/short bases, every armed rung
    // — review 6310696230; pause stays pre-bar per 6311103299 #5) so
    // the persisted snapshot is the
    // complete post-seed ladder, not a lone filled rung in an empty
    // ladder. Theoretical fills not yet confirmed at the venue stay
    // ARMED BUT UNFILLED; snapshot-filled rungs this bar closed
    // theoretically stay filled (their venue close has not sent yet).
    // Capital/wins/losses stay snapshot values — no theoretical close
    // is booked by an entry persist.
    const entryW = cloneWorking(snapshot);
    overlayEntryGeometry(entryW, w, fills);
    let persistedEntryCount = 0;
    // Fill-bar entry checkpoints (review 6316236166): each confirmed
    // entry checkpoints the PRE-BATCH snapshot overlaid with geometry
    // from its OWN fill candle's modeled snapshot, then stamped with
    // every confirmed fill so far (each with its own bar's geometry).
    // Overlaying the final batch state instead let a later candle's
    // reseed (base/step) ride into an earlier revived fill's
    // checkpoint — the next iteration then evaluated the fill candle
    // against geometry from candles whose orders were never sent.
    const confirmedEntryStamps: Array<{
      readonly fill: LadderFillEvent;
      readonly confirmed: FuturesOrderFill;
      readonly bracket?: LadderLiveBracket;
    }> = [];
    // Venue-accepted brackets by confirmed order id (review
    // 6316820236 major): checkpoint REBUILDS restamp earlier fills
    // with bracketPending:true — an order whose bracket already
    // attached must stay cleared, or a later deferral retries an
    // accepted bracket (replacing the second rung's stored prices).
    // Only orders that actually failed attachment keep the marker.
    const attachedBracketOrderIds = new Set<string>();
    // Pending exit-only markers accumulated across EVERY confirmed
    // entry in this iteration (review 6316820236 major): each save
    // is a standalone row replace, so a later fill whose own stamp
    // adds no marker must not drop an earlier fill's marker — the
    // union rides every checkpoint and bracket-callback save, and
    // clears only when the batch commits past the candle.
    const accumulatedCheckpointMarkers = new Set<number>();
    const entryStateWithAccumulatedMarkers = (
      entryStateBase: LadderPaperState,
      fill: LadderFillEvent,
    ): LadderPaperState => {
      const ownTs = ladderUnevaluatedRevivedFillTs(fill, closes);
      if (ownTs !== undefined) accumulatedCheckpointMarkers.add(ownTs);
      const withOwn = ladderEntryStateWithRevivedMarker(
        entryStateBase,
        fill,
        closes,
      );
      if (accumulatedCheckpointMarkers.size === 0) return withOwn;
      return {
        ...withOwn,
        exitOnlyCandles: mergeLadderExitOnlyCandles(
          withOwn.exitOnlyCandles,
          accumulatedCheckpointMarkers,
        ),
      };
    };
    let entryCheckpointW: WorkingState | null = null;
    const stampConfirmedEntryInto = (
      targetW: WorkingState,
      stamp: {
        readonly fill: LadderFillEvent;
        readonly confirmed: FuturesOrderFill;
        readonly bracket?: LadderLiveBracket;
      },
    ): void => {
      const geometryW = barGeometryForTs(stamp.fill.entryTimestamp) ?? w;
      ensureEntrySideGeometry(targetW, geometryW, stamp.fill, options);
      const list = sideRungs(targetW, stamp.fill.side);
      const theoreticalCandidate = sideRungs(geometryW, stamp.fill.side).find(
        (r) => r.rungIndex === stamp.fill.rungIndex && r.filled,
      );
      const theoretical =
        theoreticalCandidate !== undefined &&
        (stamp.fill.entryTimestamp === undefined ||
          theoreticalCandidate.entryTimestamp === stamp.fill.entryTimestamp)
          ? theoreticalCandidate
          : undefined;
      const matchingClose = closes.find((c) =>
        fillMatchesCloseLifetime(stamp.fill, c),
      );
      const stamped0 = confirmedEntryRung(
        stamp.fill,
        stamp.confirmed,
        stamp.bracket,
        theoretical,
        matchingClose,
        options,
        last.timestamp.getTime(),
      );
      // Already-attached brackets stay cleared across rebuilds
      // (review 6316820236 major): restamping with the pending
      // marker would resurrect a bracket the venue accepted.
      const stamped = attachedBracketOrderIds.has(stamp.confirmed.orderId)
        ? {
            ...stamped0,
            bracketPending: undefined,
            bracketTakeProfit: undefined,
            bracketStopLoss: undefined,
          }
        : stamped0;
      const at = list.findIndex((r) => r.rungIndex === stamp.fill.rungIndex);
      if (at >= 0) list[at] = stamped;
      else list.push(stamped);
    };
    const buildEntryCheckpointW = (): WorkingState => {
      const checkpointW = cloneWorking(snapshot);
      const lastStamp = confirmedEntryStamps[confirmedEntryStamps.length - 1]!;
      const geometryW = barGeometryForTs(lastStamp.fill.entryTimestamp) ?? w;
      overlayEntryGeometry(checkpointW, geometryW, fills);
      for (const stamp of confirmedEntryStamps) {
        stampConfirmedEntryInto(checkpointW, stamp);
      }
      return checkpointW;
    };
    const unretainedEntryRef: UnretainedConfirmedEntryRef = {
      current: null,
    };
    const onConfirmedEntry = (
      fill: LadderFillEvent,
      confirmed: FuturesOrderFill,
      bracket?: LadderLiveBracket,
    ): Effect.Effect<
      void,
      | ExchangeError
      | RiskGuardFailure
      | PaperTradingRepositoryError
      | KillSwitchError,
      never
    > =>
      Effect.gen(function* () {
        const wList = fill.side === "long" ? w.longRungs : w.shortRungs;
        const theoretical = wList.find(
          (r) => r.rungIndex === fill.rungIndex && r.filled,
        );
        ensureEntrySideGeometry(entryW, w, fill, options);
        const list =
          fill.side === "long" ? entryW.longRungs : entryW.shortRungs;
        const matchingClose = closes.find((c) =>
          fillMatchesCloseLifetime(fill, c),
        );
        const stamped = confirmedEntryRung(
          fill,
          confirmed,
          bracket,
          theoretical,
          matchingClose,
          options,
          last.timestamp.getTime(),
        );
        const at = list.findIndex((r) => r.rungIndex === fill.rungIndex);
        if (at >= 0) list[at] = stamped;
        else list.push(stamped);
        confirmedEntryStamps.push({ fill, confirmed, bracket });
        entryCheckpointW = buildEntryCheckpointW();
        const entryStateBase = workingToState(
          options,
          entryCheckpointW,
          state.lastTimestamp,
          state,
        );
        // Exit-only marker AT CHECKPOINT TIME (review 6315959838 #6):
        // a revived capture-only entry's fill candle was never
        // exit-evaluated with the rung included, so the checkpoint
        // itself must pend it — a process stop before the success
        // path's marker write would otherwise let a restart whose
        // venue history lacks that candle commit the prefix past it
        // without ever checking the rung's stop.
        const entryState = entryStateWithAccumulatedMarkers(
          entryStateBase,
          fill,
        );
        // Record the unretained entry BEFORE the checkpoint/kill-switch
        // attempts (review 6312368739 #5): if all saves fail AND engage
        // itself fails, the caller must still identify this confirmed
        // order and bypass the ordinary rollback (which would advance
        // the cursor and report "booked"). Cleared only on a landed save.
        unretainedEntryRef.current = { orderId: confirmed.orderId };
        const saveOutcome = yield* saveLadderStateWithRetry(
          repo,
          services.killSwitch,
          entryState,
          `state save failed after a confirmed ladder entry ${confirmed.orderId}`,
        );
        if (!saveOutcome.saved) {
          // Record the EXACT engagement outcome (#11) so the caller's
          // report distinguishes engaged / engage-failed-to-persist /
          // no-switch-installed instead of claiming ENGAGED blindly.
          unretainedEntryRef.current = {
            orderId: confirmed.orderId,
            killSwitchEngagement: saveOutcome.killSwitchEngagement,
          };
          return yield* Effect.fail(
            new PaperTradingRepositoryError(
              `failed to persist ladder entry state for confirmed entry ${confirmed.orderId} (kill-switch engagement: ${saveOutcome.killSwitchEngagement})`,
            ),
          );
        }
        unretainedEntryRef.current = null;
        persistedEntryCount += 1;
        // No recovery refresh here (review 6314609318 #3/#6/#8): the
        // entry checkpoint just saved is the entry evidence, earlier
        // recovery payloads keep their own prefixes, and replay
        // merges a retained exit onto this checkpoint by rung
        // lifetime instead of replacing it wholesale. Later closes
        // in this batch still stamp this entry into partialW via
        // onConfirmedExit before their own payloads persist.
      });
    // Venue accepted the bracket (6311103299 #4): clear the pending
    // marker in the entry checkpoint AND the post-bar working state,
    // then re-persist the checkpoint (candle cursor still unadvanced)
    // so a crash cannot resurrect a bracket the venue already holds.
    const onBracketAttached = (
      fill: LadderFillEvent,
      confirmed: FuturesOrderFill,
    ): Effect.Effect<
      void,
      | ExchangeError
      | RiskGuardFailure
      | PaperTradingRepositoryError
      | KillSwitchError,
      never
    > =>
      Effect.gen(function* () {
        attachedBracketOrderIds.add(confirmed.orderId);
        for (const target of [
          entryW,
          w,
          ...(entryCheckpointW !== null ? [entryCheckpointW] : []),
        ]) {
          const list =
            fill.side === "long" ? target.longRungs : target.shortRungs;
          const at = list.findIndex((r) => r.rungIndex === fill.rungIndex);
          if (at >= 0) {
            list[at] = {
              ...list[at],
              bracketPending: undefined,
              bracketTakeProfit: undefined,
              bracketStopLoss: undefined,
            };
          }
        }
        // Same clear on the partial-state stamp of this entry
        // (identity-guarded: only the rung THIS fill stamped, never a
        // different lifetime sharing the slot).
        const partialList =
          fill.side === "long" ? partialW.longRungs : partialW.shortRungs;
        const partialAt = partialList.findIndex(
          (r) =>
            r.rungIndex === fill.rungIndex &&
            r.entryOrderId === confirmed.orderId,
        );
        if (partialAt >= 0) {
          partialList[partialAt] = {
            ...partialList[partialAt],
            bracketPending: undefined,
            bracketTakeProfit: undefined,
            bracketStopLoss: undefined,
          };
        }
        const entryStateBase = workingToState(
          options,
          entryCheckpointW ?? entryW,
          state.lastTimestamp,
          state,
        );
        // Keep the checkpoint-time exit-only markers (reviews
        // 6315959838 #6, 6316820236 major): this re-save must not
        // clobber pending revived fill candles persisted by
        // onConfirmedEntry — reuse the accumulated union, not just
        // this fill's own marker.
        const entryState = entryStateWithAccumulatedMarkers(
          entryStateBase,
          fill,
        );
        const saved = yield* repo
          .saveLadderState(entryState)
          .pipe(Effect.result);
        if (saved._tag === "Failure") {
          // Marker-save failure is NOT an unretained fill (review
          // 6311517190 #9): the entry checkpoint committed earlier and
          // the venue accepted the bracket, so the fill stays retained
          // and protected. Log the failed marker update and leave the
          // marker pending in the durable checkpoint for the next
          // iteration's retry (same persisted prices); only a failure
          // to save the fill itself (onConfirmedEntry) is unretained.
          yield* Effect.logWarning(
            `[ladder] bracket marker update failed for confirmed entry ${confirmed.orderId}; fill retained and venue-protected, marker retry next iteration: ${saved.failure instanceof Error ? saved.failure.message : String(saved.failure)}`,
          );
        }
        // No recovery refresh (review 6314609318 #8): earlier payloads
        // keep their own prefixes; the cleared partial stamp above
        // rides into the NEXT close's payload, and replay merging
        // preserves this checkpoint's cleared marker.
      });
    // Confirmed PARTIAL exit retention (review 6317119584 #1): the
    // venue filled part of this close, so before the partial failure
    // rolls the bar back, persist a checkpoint (pre-bar cursor,
    // snapshot capital) whose rung keeps the ORIGINAL held quantity
    // (`filledQtyExact`) plus the separate remaining quantity and
    // cumulative partial-exit evidence. The retry then requests only
    // the remainder, compares the fill against it, and books one
    // cumulative trade when the remainder reaches zero. The same
    // save persists this fill's venue order id + cumulative snapshot
    // (review 6319523445 #2, reconciled before any replacement) and
    // the triggering candle as pending exit-only work (#3). A failed
    // save leaves the fill unretained (kill-switch path), never a
    // silent rollback over a real venue fill.
    let persistedPartialExitCount = 0;
    const onConfirmedPartialExit: LadderOnConfirmedPartialExit = (
      close,
      fill,
      requestedQty,
      entries,
      reconciledDelta,
    ) =>
      Effect.gen(function* () {
        const recoveryId = `ladder-partial-close:${close.side}:${close.rungIndex}:${fill.orderId}`;
        const checkpointW = cloneWorking(snapshot);
        const geometryW = barGeometryForTs(close.closedTimestamp) ?? w;
        overlayEntryGeometry(checkpointW, geometryW, fills);
        for (const stamp of confirmedEntryStamps) {
          stampConfirmedEntryInto(checkpointW, stamp);
        }
        const list = sideRungs(checkpointW, close.side);
        const at = list.findIndex((r) => rungMatchesCloseLifetime(r, close));
        if (at < 0) {
          recordUnretainedConfirmedExit(unretainedConfirmedExitRef, {
            orderId: fill.orderId,
            recoveryId,
          });
          return yield* Effect.fail(
            new PaperTradingRepositoryError(
              `ladder partial close ${recoveryId} for confirmed exit ${fill.orderId} has no rung to retain the fill on`,
            ),
          );
        }
        const rung = list[at]!;
        const entry = entries.find((e) => entryMatchesCloseLifetime(e, close));
        const entryPrice =
          entry !== undefined
            ? entry.fill.filledPrice
            : money(rung.entryPrice > 0 ? rung.entryPrice : close.entryPrice);
        const partialFields = ladderPartialFieldsAfterFill(
          close,
          rung,
          entryPrice,
          fill,
          requestedQty,
          reconciledDelta,
        );
        list[at] = { ...rung, ...partialFields };
        // Mirror onto partialW: earlier confirmed closes this batch
        // are recovery-retained, and replay merges this newer
        // canonical checkpoint over their payloads by lifetime.
        const partialList = sideRungs(partialW, close.side);
        const partialAt = partialList.findIndex((r) =>
          rungMatchesCloseLifetime(r, close),
        );
        if (partialAt >= 0) {
          partialList[partialAt] = {
            ...partialList[partialAt],
            ...partialFields,
          };
        }
        const baseState = workingToState(
          options,
          checkpointW,
          state.lastTimestamp,
          state,
        );
        // The triggering candle stays PENDING exit work in this same
        // save (review 6319523445 #3): without the marker a fresh
        // forward-only restart selects the newest candle and commits
        // past this close's candle without re-evaluating the
        // remainder. It clears only when a later commit processes
        // the candle (remainingExitOnlyAfterCommit).
        accumulatedCheckpointMarkers.add(close.closedTimestamp);
        const checkpointState = {
          ...baseState,
          exitOnlyCandles: mergeLadderExitOnlyCandles(
            baseState.exitOnlyCandles,
            [...accumulatedCheckpointMarkers, close.closedTimestamp],
          ),
        };
        recordUnretainedConfirmedExit(unretainedConfirmedExitRef, {
          orderId: fill.orderId,
          recoveryId,
        });
        const saveOutcome = yield* saveLadderStateWithRetry(
          repo,
          services.killSwitch,
          checkpointState,
          `state save failed after a confirmed partial ladder close ${fill.orderId}`,
        );
        if (!saveOutcome.saved) {
          // Thread the checkpoint's OWN engagement outcome (review
          // 6319523445 #6): the outer handler reports it verbatim and
          // engages only when no attempt was made here.
          recordUnretainedConfirmedExit(unretainedConfirmedExitRef, {
            orderId: fill.orderId,
            recoveryId,
            killSwitchEngagement: saveOutcome.killSwitchEngagement,
          });
          return yield* Effect.fail(
            new PaperTradingRepositoryError(
              `failed to persist ladder partial close ${recoveryId} for confirmed exit ${fill.orderId} (kill-switch engagement: ${saveOutcome.killSwitchEngagement})`,
            ),
          );
        }
        // This order's checkpoint landed: clear only its record —
        // another order's failed write stays pending (review
        // 6322209334 #2).
        clearUnretainedConfirmedExit(
          unretainedConfirmedExitRef,
          fill.orderId,
          recoveryId,
        );
        persistedPartialExitCount += 1;
      });
    const outcome = yield* executeLadderBarLive(
      fills,
      closes,
      w,
      snapshot,
      options,
      services.adapter.value,
      services.riskGuard.value,
      repo,
      Option.isSome(services.gateway) ? services.gateway.value : undefined,
      onConfirmedExit,
      onConfirmedPartialExit,
      onConfirmedEntry,
      onBracketAttached,
      processedBarTimestamps,
    ).pipe(Effect.result);
    if (outcome._tag === "Success") {
      reconcileLiveLadderAccounting(
        options,
        w,
        closes,
        outcome.success,
        snapshot.peak,
        snapshot.paused,
        processedBarTimestamps,
      );
      // Unevaluated revived-candidate exits (review 6315242773 #2):
      // surface the earliest such fill bar so the caller holds the
      // cursor there (see ladderRevivedUnevaluatedFromTs).
      const revivedUnevaluatedFromTs = ladderRevivedUnevaluatedFromTs(
        outcome.success.entries,
        fills,
        closes,
      );
      // Drop excluded modeled closes from the caller's booking list
      // (review 6311806578 #2): unsent rungs book no trade.
      dropExcludedLadderCloses(closes, outcome.success.excludedCloseIndexes);
      // Review 6309269704 #7: per-rung recovery rows stay durable until
      // the caller's batch booking transaction commits — they ride
      // along in the outcome and recordLadderClose deletes them inside
      // that transaction. A crash before the booking therefore always
      // leaves replayable evidence of every confirmed exit.
      return ladderLiveSuccessOutcome(
        partialRecoveryIds,
        revivedUnevaluatedFromTs,
      );
    }
    const failureReason = ladderLiveFailureReason(outcome.failure);
    if (/11012[356]/.test(failureReason)) {
      agreementBlockedUntil.set(
        options.symbol,
        Date.now() + AGREEMENT_BLOCK_MS,
      );
    }
    const unretainedEntry = unretainedEntryRef.current;
    if (unretainedEntry !== null) {
      // Review 6310298142 #3 (entry analogue of #6-exit): a venue-
      // confirmed entry whose state persist failed is retained
      // NOWHERE — latch the switch with its order id for manual
      // reconciliation instead of an ordinary rollback that would
      // license a duplicate order on retry.
      // saveLadderStateWithRetry already attempted engagement with the
      // order id in its reason; engaging again would only overwrite it.
      // The report distinguishes the exact outcome (review 6312860851
      // #11): ENGAGED is claimed only when engagement persisted — a
      // failed-to-persist engage leaves the in-process mirror engaged
      // but a restart can read the disengaged row, and with no switch
      // installed nothing was engaged at all.
      const reason = `confirmed ladder rung entry ${unretainedEntry.orderId} could not be persisted; manual reconciliation required`;
      const engagementNote =
        unretainedEntry.killSwitchEngagement === undefined
          ? `KILL SWITCH ENGAGEMENT UNKNOWN: ${reason}`
          : killSwitchEngagementNote(
              unretainedEntry.killSwitchEngagement,
              reason,
            );
      return {
        recoveryIds: [...partialRecoveryIds],
        holdResult: {
          action: "hold",
          capital: toNumber(snapshot.capital),
          peakCapital: toNumber(snapshot.peak),
          openRungs: openRungCount(snapshot),
          closedThisIteration: 0,
          bookingStatus: "unbooked",
          note: `${engagementNote}; entry order ${unretainedEntry.orderId} unbooked until state commits (checkpoint/kill-switch failure: ${failureReason})`,
        },
      };
    }
    const unretainedConfirmedExits = [
      ...unretainedConfirmedExitRef.byOrderId.values(),
    ];
    if (unretainedConfirmedExits.length > 0) {
      // Review 6309269704 #6: a venue-confirmed exit whose recovery
      // insert failed is NOT an ordinary unconfirmed close. Neither
      // booking nor recovery retained the fill, so latch the switch
      // with its order id and write NO canonical state (the old rung
      // must not silently stay open with the candle advanced).
      // Review 6319523445 #6: engagement exactly once, outcome
      // threaded verbatim (see unretainedExitEngagementNote). Order
      // id + unbooked survive every outcome.
      const engagementNote = yield* unretainedExitEngagementNote(
        services,
        unretainedConfirmedExits,
      );
      // EVERY unretained order is named (review 6322209334 #2) —
      // singular wording preserved for one, each id listed for
      // several — with the preserved failure list appended so no
      // insert failure is dropped behind the first.
      const exitOrderList = unretainedConfirmedExits
        .map((exit) => exit.orderId)
        .join(", ");
      return {
        recoveryIds: [...partialRecoveryIds],
        holdResult: {
          action: "hold",
          capital: toNumber(snapshot.capital),
          peakCapital: toNumber(snapshot.peak),
          openRungs: openRungCount(snapshot),
          closedThisIteration: 0,
          bookingStatus: "unbooked",
          note: `${engagementNote}; exit order${unretainedConfirmedExits.length === 1 ? "" : "s"} ${exitOrderList} unbooked until recovery commits (failure: ${failureReason})`,
        },
      };
    }
    // Revived-entry deferral (review 6315959838 #2): dispatch stopped
    // the moment a capture-only candidate confirmed, BEFORE any
    // later-candle order modeled without the revived rung could send.
    // The entry is retained in its checkpoint with the fill candle
    // exit-only pending (#6) and every confirmed exit before it is
    // recovery-retained, so the next iteration re-models the fill
    // candle (revived rung included) and settles its exits before
    // the later candles — which stay normally eligible — execute.
    // Never falls through to the plain rollback below, which would
    // discard the confirmed revived entry from the ledger.
    const deferredOutcome = ladderDeferredRevivedOutcome(
      failureReason,
      partialAppliedThrough,
      persistedEntryCount,
      entryW,
      snapshot,
      partialRecoveryIds,
      persistedPartialExitCount,
    );
    if (deferredOutcome !== null) return deferredOutcome;
    if (partialAppliedThrough >= 0) {
      // At least one rung exit confirmed (and recovery-persisted) before
      // the failure. Review 6309269704 #9: the partial snapshot stays
      // ONLY in the recovery payloads — canonical state remains the
      // last-booked snapshot, so unbooked rung PnL never enters the
      // persisted ladder. The hold exposes last-booked capital and is
      // explicitly unbooked (#10) so the CLI skips portfolio writes.
      void partialW;
      return {
        recoveryIds: [...partialRecoveryIds],
        holdResult: {
          action: "hold",
          capital: toNumber(snapshot.capital),
          peakCapital: toNumber(snapshot.peak),
          openRungs: openRungCount(snapshot),
          closedThisIteration: 0,
          bookingStatus: "unbooked",
          note: `live ladder execution failed (bar rolled back; ${partialRecoveryIds.length} confirmed rung exit(s) retained in recovery ${partialRecoveryIds.join(",")}, unconfirmed rungs kept open in last-booked state; close unbooked): ${failureReason}`,
        },
      };
    }
    if (persistedEntryCount > 0) {
      // Review 6310298142 #3: entries confirmed AND persisted before
      // the failure are already the canonical state (cursor unchanged
      // — entryState kept the previous lastTimestamp). Do NOT roll
      // back over them: the retry replays the same candle with the
      // retained rungs filled (fillLadderSide skips filled rungs), so
      // no venue order is ever re-sent for a retained fill, while the
      // not-yet-sent rungs and held-rung exits still evaluate.
      return {
        recoveryIds: [...partialRecoveryIds],
        holdResult: {
          action: "hold",
          capital: toNumber(snapshot.capital),
          peakCapital: toNumber(snapshot.peak),
          openRungs: openRungCount(entryW),
          closedThisIteration: 0,
          // Retained entries book their (pre-partial) capital, but an
          // unresolved partial in the retained snapshot still makes
          // the hold unbooked (review 6320349617 #4).
          bookingStatus: ladderRetainedEntryBookingStatus(entryW),
          note: `live ladder execution failed (bar rolled back; ${persistedEntryCount} confirmed entr${persistedEntryCount === 1 ? "y" : "ies"} retained in persisted state with candle cursor unchanged, unconfirmed rungs kept open; retry replays retained fills without re-sending venue orders): ${failureReason}`,
        },
      };
    }
    rollbackWorkingState(w, cloneWorking(snapshot));
    // A repository read failure at the executor backstop (#3/C) must NOT
    // advance the candle cursor: the bar's stops were never processed,
    // so the next iteration reprocesses the same bar (the pre-check
    // above then blocks entries while the stops execute). The same
    // holds whenever this bar carried closes and failure reached this
    // plain rollback (no partial exit persisted, no entry retained):
    // advancing would skip the unexecuted held-rung stops forever —
    // including a recovered exit-only candle whose retrying close
    // returned no fill again (#6), which must stay eligible until the
    // venue confirms or the position is verified gone.
    // A truncated/incomplete window (modelLadderBars stopped before a
    // pending exit-only candle absent from the fetched window, so
    // processedThrough trails the last fetched candle — or the fetch's
    // contiguous cut made processedThrough EQUAL the cut window's last
    // candle while a later marker was never evaluated, review
    // 6314283780 #3) rolls back to the PRE-ITERATION cursor too
    // (review 6313965046 #2): the modeled prefix's effects are discarded
    // by this rollback, so committing even the prefix would skip
    // re-evaluating them — and committing the last fetched candle
    // would strand the missing marker behind the cursor forever. The
    // successful path still commits the processed prefix via
    // processedThrough in the caller.
    const rolledState = workingToState(
      options,
      w,
      ladderRollbackCursorTimestamp(
        state,
        last,
        processedThrough,
        closes.length > 0,
        outcome.failure,
        windowTruncated ?? false,
      ),
      state,
    );
    // Same durability rule as the success path: a rollback write that cannot
    // land must latch, not throw a bare error out of the iteration.
    const rolledOutcome = yield* saveLadderStateWithRetry(
      repo,
      services.killSwitch,
      rolledState,
      "state save failed after a rolled-back live ladder bar",
    );
    return {
      recoveryIds: [],
      holdResult: {
        action: "hold",
        capital: toNumber(w.capital),
        peakCapital: toNumber(w.peak),
        openRungs: openRungCount(w),
        closedThisIteration: 0,
        // Derived from the RESTORED snapshot (review 6320349617 #4):
        // this call may have persisted no partial itself while an
        // earlier sweep's checkpoint still carries one — a saved
        // rollback restoring that snapshot is still unbooked until
        // the cumulative close commits.
        bookingStatus: ladderRolledBackBookingStatus(w, rolledOutcome.saved),
        note: rolledOutcome.saved
          ? `live ladder execution failed (bar rolled back): ${failureReason}`
          : `${killSwitchEngagementNote(rolledOutcome.killSwitchEngagement, `live ladder failed (${failureReason}) and the rollback could not be persisted`)}`,
      },
    };
  });
}

/**
 * Venue entry price for a live rung fill: buy at ask / sell at bid off the
 * LIVE book, nudged by `liveEntryCrossBps` for marketability, falling back to
 * rung x cross when the book read fails (2026-09-18: rung levels go stale on
 * 15m signals — a stranded sell read 43bps off mark). Paper keeps the
 * theoretical fill price; this only sets the venue order price.
 */
function resolveLiveEntryVenuePrice(
  side: FuturesOrderSide,
  fillPrice: ReturnType<typeof money>,
  options: LadderPaperTradingOptions,
  gateway?: MarketDataGatewayService,
): Effect.Effect<ReturnType<typeof money>, never, never> {
  const crossBps = Math.max(0, options.liveEntryCrossBps ?? 0);
  const crossFactor =
    side === "buy" ? 1 + crossBps / 10000 : 1 - crossBps / 10000;
  const crossed = money(toNumber(fillPrice) * crossFactor);
  if (gateway === undefined) return Effect.succeed(crossed);
  return gateway.fetchTick(options.exchange, options.symbol).pipe(
    Effect.orElseSucceed(() => null),
    Effect.map((book) => {
      if (book === null) return crossed;
      const ref = side === "buy" ? (book.ask ?? 0) : (book.bid ?? 0);
      return Number.isFinite(ref) && ref > 0
        ? money(ref * crossFactor)
        : crossed;
    }),
  );
}

/** Target/stop bracket around a live rung entry (undefined stop when
 *  disabled). Legs the generation formula drives to a non-positive
 *  price (e.g. a 101x stop ratio, or a target ratio past zero) are
 *  OMITTED at the source (review 6312080197 #4): a negative stop must
 *  never be persisted into an entry checkpoint, where recovery
 *  validation would reject the whole close-recovery payload. */
function liveBracketPrices(
  fill: LadderFillEvent,
  fillPrice: ReturnType<typeof money>,
  options: LadderPaperTradingOptions,
) {
  const targetRatio = Math.max(0.001, options.targetRatio ?? 1);
  const stepAbs = toNumber(fillPrice) * (options.gridStepPct / 100);
  const direction = fill.side === "long" ? 1 : -1;
  const stopRatio = options.stopRatio ?? 0;
  const takeProfit = toNumber(fillPrice) + direction * stepAbs * targetRatio;
  const stopLoss =
    stopRatio > 0
      ? toNumber(fillPrice) - direction * stepAbs * stopRatio
      : undefined;
  return {
    takeProfit: takeProfit > 0 ? takeProfit : undefined,
    stopLoss: stopLoss !== undefined && stopLoss > 0 ? stopLoss : undefined,
  };
}

/** A flat iteration: nothing opened, filled or closed on this bar. */
function noSeedActivity(
  openBefore: number,
  openAfter: number,
  iterationFills: readonly LadderFillEvent[],
  closedThisIteration: number,
): boolean {
  return (
    openBefore === 0 &&
    openAfter === 0 &&
    iterationFills.length === 0 &&
    closedThisIteration === 0
  );
}

/** The bar's ADX, but only when the chop gate is armed (0 otherwise). */
function chopGateAdxAtLastBar(
  candles: readonly CandleLike[],
  options: LadderPaperTradingOptions,
): number {
  const threshold = options.chopGateAdxThreshold ?? 0;
  return threshold > 0
    ? makeCausalSymbolStats(candles, options.timeframe)(candles.length - 1)
        .adx14
    : 0;
}

function buildLadderIterationResult(
  state: LadderPaperState,
  w: WorkingState,
  options: LadderPaperTradingOptions,
  candles: readonly CandleLike[],
  startIndex: number,
  openBefore: number,
  closedThisIteration: number,
  iterationFills: readonly LadderFillEvent[],
): LadderPaperIterationResult {
  const openAfter = openRungCount(w);
  const last = candles[candles.length - 1];
  const unrealizedPnl = estimateUnrealizedPnl(w, last.close, options);
  const action: "opened" | "closed" | "hold" =
    closedThisIteration > 0
      ? "closed"
      : openAfter > openBefore
        ? "opened"
        : "hold";
  const chopGateThreshold = options.chopGateAdxThreshold ?? 0;
  const lastAdx = chopGateAdxAtLastBar(candles, options);
  const flat = noSeedActivity(
    openBefore,
    openAfter,
    iterationFills,
    closedThisIteration,
  );
  const seedsBlockedByChopGate =
    flat && chopGateThreshold > 0 && lastAdx >= chopGateThreshold;
  const ddKilled = accountDrawdownBreached(w, options);
  const trendNote =
    flat && (options.onlyWithTrend ?? false)
      ? `; seeds need trend (onlyWithTrend, period ${options.trendFilterPeriod ?? 0})`
      : "";
  return {
    action,
    capital: toNumber(state.capital),
    peakCapital: toNumber(state.peakCapital),
    openRungs: openAfter,
    closedThisIteration,
    // Derived from the POST-reconciliation state (review 6319523445
    // #1), as ladderHoldResult does: a terminal partial fold leaves
    // the saved rung with unresolved partial-exit evidence and no
    // trade row, so the iteration stays unbooked until the
    // cumulative close commits and clears that evidence. Omitting
    // it made the CLI count the member as booked and write its
    // capital/equity.
    bookingStatus: stateHasUnresolvedPartialExit(state) ? "unbooked" : "booked",
    equity: toNumber(w.capital.plus(unrealizedPnl)),
    unrealizedPnl: toNumber(unrealizedPnl),
    markPrice: last.close,
    note:
      `ladder iter over ${candles.length - startIndex} bars${options.isLive ? " [LIVE]" : ""}` +
      (seedsBlockedByChopGate
        ? `; seeds blocked by ADX gate (${lastAdx.toFixed(2)} >= ${chopGateThreshold})`
        : "") +
      (ddKilled
        ? `; ACCOUNT DRAWDOWN KILL active (max ${options.maxDrawdownPct ?? 0}% from peak — no new seeds)`
        : "") +
      trendNote,
  };
}

/** Warmup bars the indicator series need before the first processed
 *  candle (trend SMA period / ADX gate), shared by the initial fetch
 *  window and the retained-candle targeted fetch. */
function ladderWarmupBars(options: LadderPaperTradingOptions): number {
  const adxWarmup = (options.chopGateAdxThreshold ?? 0) > 0 ? 14 * 2 + 2 : 0;
  return Math.max(options.trendFilterPeriod + 1, adxWarmup) || 2;
}

function ladderRequiredCandles(
  state: LadderPaperState,
  options: LadderPaperTradingOptions,
): number {
  const replayBars = options.replayBars ?? 0;
  const tailWarmup = ladderWarmupBars(options);
  return replayBars > 0 && state.lastTimestamp === null
    ? replayBars + options.trendFilterPeriod + 5
    : Math.max(tailWarmup + 1, 2);
}

/** Earliest retained exit-only candle newer than the cursor, if any. */
function earliestPendingExitOnlyCandle(
  state: LadderPaperState,
): number | undefined {
  const pending = (state.exitOnlyCandles ?? [])
    .filter(
      (ts) =>
        Number.isFinite(ts) &&
        (state.lastTimestamp === null || ts > state.lastTimestamp.getTime()),
    )
    .sort((a, b) => a - b);
  return pending[0];
}

/** Retain a venue-confirmed ladder close as a recovery payload BEFORE the
 *  kill switch engages, then report it unbooked until a later iteration
 *  books it locally with no second venue order. */
function persistLadderFailedCloseRecovery(
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  options: LadderPaperTradingOptions,
  nextState: LadderPaperState,
  trades: readonly LadderPaperTrade[],
  breakerPnl: Decimal,
  notificationId: string,
  w: WorkingState,
  lastClose: number,
  bookedState: LadderPaperState,
): Effect.Effect<LadderPaperIterationResult, KillSwitchError> {
  return Effect.gen(function* () {
    const recoveryId = `ladder-close:${notificationId}`;
    let recoverySaved = false;
    const failedBaselines = yield* resolveLadderBaselines(options);
    if (repo.saveConfirmedCloseRecovery !== undefined) {
      const saved = yield* repo
        .saveConfirmedCloseRecovery({
          id: recoveryId,
          engine: "ladder",
          exchange: options.exchange,
          symbol: options.symbol,
          payload: serializeLadderRecovery(
            nextState,
            trades,
            breakerPnl,
            notificationId,
            {
              baselineCapital: failedBaselines.capital,
              baselineByDate: failedBaselines.byDate,
              dailyLossPool: ladderDailyLossPool(options),
              // Completed-batch payload (review 6314892115 #10): its
              // pause counter already reflects every elapsed bar.
              pauseSettled: true,
            },
          ),
          createdAt: new Date().toISOString(),
        })
        .pipe(Effect.result);
      recoverySaved = saved._tag === "Success";
    }
    const reason = `ladder close persistence failed after a confirmed fill (${trades.map((t) => t.exitOrderId ?? t.id).join(",")}); recovery ${recoverySaved ? `saved as ${recoveryId}` : "NOT saved — manual reconciliation required"}`;
    if (Option.isSome(services.killSwitch)) {
      yield* services.killSwitch.value.engage(reason);
    }
    // Expose the LAST BOOKED state (finding 3): the CLI persists result
    // capital/equity to the portfolio member, and the unbooked post-close
    // capital must never land there before the recovery commits. The
    // confirmed venue position stays visible only via the recovery row.
    void w;
    return ladderHoldResult(
      bookedState,
      `KILL SWITCH ENGAGED: ${reason}; close unbooked until recovery commits`,
      stateToWorking(bookedState),
      lastClose,
      options,
      "unbooked",
    );
  });
}

/** Immediate delivery of committed notifications ONLY when they are
 *  still at the head of the CURRENT pending queue, re-read here at
 *  delivery time (finding 5): this iteration's drain result is stale by
 *  delivery time — a concurrent run may have committed an earlier close
 *  while this iteration waited for candles, and applying this gain
 *  before that loss would leave the breaker closed past its limit.
 *  Never ahead of an earlier pending row; an empty queue means another
 *  run already drained these rows. Stop at the first failure; a cleanup
 *  failure retains the row (idempotent claim) without rejecting the
 *  booked close. */
function deliverLadderCommittedNotifications(
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  committed: readonly BreakerNotificationPending[],
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (Option.isNone(services.circuitBreaker)) return;
    for (const notification of committed) {
      // Pool-scoped head check (review 6311517190 #7/#12): the queue
      // head that matters is THIS pool's head — another pool's row can
      // never defer this pool's delivery, and `committed` is already
      // in persisted queue order so older resolved rows deliver first.
      const pending = yield* repo
        .listPendingBreakerNotifications(notification.pool)
        .pipe(Effect.result);
      if (pending._tag === "Failure") {
        yield* Effect.logWarning(
          `[ladder] breaker delivery for ${notification.id} deferred: pending queue re-read failed (commit order preserved)`,
        );
        return;
      }
      if (pending.success[0]?.id !== notification.id) {
        yield* Effect.logWarning(
          `[ladder] breaker delivery for ${notification.id} deferred behind earlier pending notifications (commit order preserved)`,
        );
        return;
      }
      const delivered = yield* services.circuitBreaker.value
        .recordTradeResult(
          notification.realizedPnl,
          notification.startOfDayCapital,
          notification.id,
          notification.date,
          notification.pool,
        )
        .pipe(Effect.result);
      if (delivered._tag === "Failure") {
        yield* Effect.logWarning(
          `[ladder] breaker delivery for ${notification.id} failed; pending retained for next drain`,
        );
        return;
      }
      const deleted = yield* repo
        .deleteBreakerNotification(notification.id)
        .pipe(Effect.result);
      if (deleted._tag === "Failure") {
        yield* Effect.logWarning(
          `[ladder] breaker notification ${notification.id} applied but cleanup failed; retained for next drain`,
        );
        return;
      }
    }
  });
}

/**
 * Retry venue bracket attachment for retained fills whose bracketPending
 * marker survived a crash/failure (review 6311103299 #4). Runs on the
 * loaded state BEFORE any bar advances — the filled-rung path would
 * otherwise skip these rungs forever, leaving the position open without
 * its exchange-side TP/SL. The entry order is never re-sent: only
 * setTradingStop, resending the prices persisted at first submission.
 * Runs BEFORE candle fetching (review 6311517190 #3) so an OHLCV outage
 * cannot starve it; a failure blocks further entries but never aborts
 * stop evaluation (#4) — success clears the markers and persists.
 */
/** Persist cleared bracket markers after a successful retained-bracket
 *  retry. ONE save attempt (review 6311806578 #6): a failure is a
 *  marker-cleanup failure, not an unretained fill — log it and let the
 *  caller keep the durable marker for the next retry (no kill latch,
 *  mirroring onBracketAttached). */
function persistClearedBracketMarkers(
  repo: PaperTradingRepositoryService,
  clearedState: LadderPaperState,
): Effect.Effect<boolean, never, never> {
  return Effect.gen(function* () {
    const persisted = yield* repo
      .saveLadderState(clearedState)
      .pipe(Effect.result);
    if (persisted._tag === "Failure") {
      yield* Effect.logWarning(
        `[ladder] bracket marker cleanup failed after retained attachment; marker kept for retry, entries blocked, software exits still evaluated: ${persisted.failure instanceof Error ? persisted.failure.message : String(persisted.failure)}`,
      );
      return false;
    }
    return true;
  });
}

/** Bracket prices for a retained-rung retry (review 6312080197 #4):
 *  persisted checkpoint legs verbatim, non-positive legacy legs
 *  dropped; rows without persisted legs derive from the confirmed
 *  entry price (generation-clamped at the source). */
function ladderBracketRetryPrices(
  rung: LadderPaperRungState,
  side: LadderSide,
  options: LadderPaperTradingOptions,
): LadderLiveBracket {
  const positiveLeg = (v: number | undefined): number | undefined =>
    v !== undefined && v > 0 ? v : undefined;
  if (
    rung.bracketTakeProfit !== undefined ||
    rung.bracketStopLoss !== undefined
  ) {
    return {
      takeProfit: positiveLeg(rung.bracketTakeProfit),
      stopLoss: positiveLeg(rung.bracketStopLoss),
    };
  }
  return liveBracketPrices(
    {
      rungIndex: rung.rungIndex,
      side,
      fillPrice: rung.entryPrice,
      level: rung.level,
      qty: rung.filledQty ?? 0,
    },
    money(rung.entryPrice),
    options,
  );
}

function retryPendingLadderBrackets(
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
): Effect.Effect<
  {
    readonly hold: LadderPaperIterationResult | null;
    readonly bracketBlocked: boolean;
  },
  PaperTradingRepositoryError | KillSwitchError
> {
  return Effect.gen(function* () {
    const none = { hold: null, bracketBlocked: false } as const;
    if (options.isLive !== true || Option.isNone(services.adapter)) {
      return none;
    }
    const pending: { side: LadderSide; rung: LadderPaperRungState }[] = [];
    for (const side of ["long", "short"] as const) {
      for (const rung of sideRungs(w, side)) {
        if (rung.filled && rung.bracketPending === true) {
          pending.push({ side, rung });
        }
      }
    }
    if (pending.length === 0) return none;
    const adapter = services.adapter.value;
    const productType = options.productType ?? "USDT-FUTURES";
    const marginMode = options.marginMode ?? "isolated";
    let bracketBlocked = false;
    let clearedAny = false;
    for (const { side, rung } of pending) {
      const prices = ladderBracketRetryPrices(rung, side, options);
      if (adapter.setTradingStop !== undefined && bracketHasLeg(prices)) {
        const attached = yield* adapter
          .setTradingStop({
            symbol: options.symbol,
            productType,
            marginMode,
            side,
            takeProfit: bracketLegMoney(prices.takeProfit),
            stopLoss: bracketLegMoney(prices.stopLoss),
          })
          .pipe(Effect.result);
        if (attached._tag === "Failure") {
          // Keep the marker, block further entries, but do NOT abort:
          // the caller still evaluates/executes software stops for
          // every confirmed rung this iteration (review 6311517190
          // #3/#4); the retry runs again next iteration.
          bracketBlocked = true;
          yield* Effect.logWarning(
            `[ladder] venue bracket attachment retry failed for retained rung ${side} ${rung.rungIndex} (entry order ${rung.entryOrderId ?? "unknown"}); entries blocked, software exits still evaluated, retry next iteration: ${ladderLiveFailureReason(attached.failure)}`,
          );
          continue;
        }
      }
      const list = sideRungs(w, side);
      const at = list.findIndex((r) => r.rungIndex === rung.rungIndex);
      if (at >= 0) {
        list[at] = {
          ...list[at],
          bracketPending: undefined,
          bracketTakeProfit: undefined,
          bracketStopLoss: undefined,
        };
      }
      clearedAny = true;
    }
    if (!clearedAny) return { hold: null, bracketBlocked };
    const clearedState = workingToState(options, w, state.lastTimestamp, state);
    // Marker cleanup failure is NOT an unretained fill (review
    // 6311806578 #6): the venue accepted the bracket; only the write
    // clearing the durable marker failed. Keep the marker for the next
    // iteration's retry, block new entries, and CONTINUE — returning a
    // hold here would skip this candle's software exits while only a
    // (possibly target-only) venue bracket covers the rung.
    const persisted = yield* persistClearedBracketMarkers(repo, clearedState);
    if (!persisted) return { hold: null, bracketBlocked: true };
    return { hold: null, bracketBlocked };
  });
}

/**
 * Run one paper-trading iteration: fetch candles, advance the ladder over any
 * candles newer than the last processed one, persist, and report.
 */
/** Post-fetch breaker re-read (review 6311806578 #5): a sibling can
 *  open this pool's breaker while OHLCV is in flight, so the pre-fetch
 *  guard result is stale by processing time. Returns the FRESH
 *  decision; a failed re-read fails closed (true). No breaker service
 *  → false (the guard already decided there is nothing to read). */
function refreshLadderBreakerAfterFetch(
  services: LadderOptionalServices,
  options: LadderPaperTradingOptions,
): Effect.Effect<boolean, never, never> {
  return Effect.gen(function* () {
    if (Option.isNone(services.circuitBreaker)) return false;
    const refreshed = yield* services.circuitBreaker.value
      .isOpen(ladderDailyLossPool(options))
      .pipe(Effect.result);
    if (refreshed._tag === "Success") return refreshed.success;
    yield* Effect.logWarning(
      `[ladder] post-fetch circuit breaker re-read failed; entries blocked fail-closed this iteration, exits still evaluated: ${refreshed.failure.reason}`,
    );
    return true;
  });
}

/** Read-only post-fetch pending-queue refresh (review 6312080197
 *  #7): true when the pool's breaker queue is non-empty (or unreadable
 *  — fail closed) at decision time. Delivery/resolution stays with
 *  the pre-fetch drain. Skipped entirely when NO breaker is installed
 *  (review 6312368739 #8): callers like ladder-live-smoke provide only
 *  repo+gateway, both delivery paths no-op without a breaker, and an
 *  unconditional queue read would block entries forever on rows no
 *  drainer can ever clear. */
function refreshPostFetchPendingBlocked(
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  options: LadderPaperTradingOptions,
): Effect.Effect<boolean, never, never> {
  if (Option.isNone(services.circuitBreaker)) {
    return Effect.succeed(false);
  }
  return repo
    .listPendingBreakerNotifications(ladderDailyLossPool(options))
    .pipe(
      Effect.result,
      Effect.map((pending) =>
        pending._tag === "Failure" ? true : pending.success.length > 0,
      ),
    );
}

/** Exit-only bar set for one iteration (reviews 6312080197 #6,
 *  6312860851 #6): this replay's recovered candles UNION the persisted
 *  restrictions from earlier iterations — several candles can pend. */
function ladderRecoveredBarSet(
  recoveredBarTimestamps: readonly number[] | undefined,
  state: LadderPaperState,
): Set<number> {
  return new Set([
    ...(recoveredBarTimestamps ?? []),
    ...(state.exitOnlyCandles ?? []),
  ]);
}

/**
 * Commit cursor + exit-only markers for this iteration (reviews
 * 6315242773 #2, 6315562428 #5): when a revived candidate's exits went
 * unevaluated (`revivedFromTs` set), hold the cursor BEFORE its fill
 * bar and mark the fill bar itself plus every later evaluated bar
 * exit-only — committing THROUGH the fill bar (the old behavior)
 * dropped the fill candle's own stop check for the confirmed rung,
 * and a marker at-or-behind the cursor is filtered out on the next
 * resolve. Otherwise commit through the last processed candle with
 * the usual remaining markers.
 */
function ladderCommitCursor(
  candles: readonly CandleLike[],
  processedThrough: CandleLike | undefined,
  liveResult: LadderLiveOutcome | null,
  remainingMarkers: readonly number[] | undefined,
  processedBarTimestamps: ReadonlySet<number>,
) {
  const revivedFromTs = liveResult?.revivedUnevaluatedFromTs;
  if (revivedFromTs === undefined) {
    return {
      commitThrough: processedThrough,
      exitOnlyCandles: remainingMarkers,
    };
  }
  const processedSorted = [...processedBarTimestamps].sort((a, b) => a - b);
  const beforeFillTs = [...processedSorted]
    .reverse()
    .find((ts) => ts < revivedFromTs);
  const commitThrough =
    beforeFillTs === undefined
      ? undefined
      : candles.find((c) => c.timestamp.getTime() === beforeFillTs);
  return {
    commitThrough,
    exitOnlyCandles: mergeLadderExitOnlyCandles([
      ...(remainingMarkers ?? []),
      ...processedSorted.filter((ts) => ts >= revivedFromTs),
      // The fill bar itself, even when it was not in the evaluated
      // set (e.g. warmup-skipped): its stop check must stay pending.
      revivedFromTs,
    ]),
  };
}

/** Restrictions still unresolved after this iteration's commit (#5/#6):
 *  a timestamp survives unless its candle was in the processed slice
 *  (or was already behind the pre-iteration cursor). A newer candle
 *  merely arriving never clears a pending recovered candle. */
function remainingExitOnlyAfterCommit(
  state: LadderPaperState,
  processedBarTimestamps: ReadonlySet<number>,
): readonly number[] | undefined {
  const cursorBefore = state.lastTimestamp?.getTime();
  const remaining = (state.exitOnlyCandles ?? []).filter(
    (ts) =>
      Number.isFinite(ts) &&
      (cursorBefore === undefined || ts > cursorBefore) &&
      !processedBarTimestamps.has(ts),
  );
  return remaining.length > 0
    ? [...remaining].sort((a, b) => a - b)
    : undefined;
}

/** True when `candle` is a bar whose closes this iteration's replay
 *  just booked (review 6312080197 #6) — exit-only evaluation. */
function isRecoveredBar(
  recoveredBarSet: ReadonlySet<number>,
  candle: CandleLike,
): boolean {
  return recoveredBarSet.has(candle.timestamp.getTime());
}

/** Model every candle from `startIndex` (no live execution here):
 *  collects fills/closes, the set of candles whose exits were
 *  ACTUALLY evaluated (review 6313160180 #4 — a bar skipped by
 *  indicator warmup never checked its held rungs' stops, so its
 *  exit-only marker must survive and the cursor must not advance
 *  past it), and the last fully processed candle. Paused bars DO
 *  evaluate exits — see advanceLadderBar. Stops before an
 *  unevaluable recovered candle, and before the first candle past
 *  a pending marker absent from the window (review 6313499252 #5):
 *  only the processed prefix commits, so the missing marker stays
 *  ahead of the cursor and eligible for the next fetch. */
function modelLadderBars(
  w: WorkingState,
  candles: ReadonlyArray<CandleLike>,
  startIndex: number,
  options: LadderPaperTradingOptions,
  trendSeries: readonly number[] | null,
  breakerOpen: boolean,
  recoveredBarSet: ReadonlySet<number>,
  cursorBeforeTs?: number,
  pendingCloseLifetimes?: LadderBarContext["pendingCloseLifetimes"],
  verifiedTerminalCloses?: LadderBarContext["verifiedTerminalCloses"],
) {
  const fills: LadderFillEvent[] = [];
  const closes: LadderCloseEvent[] = [];
  const evaluatedBarTimestamps = new Set<number>();
  // Post-bar working-state snapshot per modeled candle (review
  // 6316236166): entry checkpoints and recovery payloads overlay
  // geometry from the FILL candle's snapshot — never the final
  // batch state, whose later reseeds would rewrite an earlier
  // fill's base/step in its checkpoint.
  const barSnapshots = new Map<number, WorkingState>();
  let processedThrough: CandleLike | undefined;
  const trendPeriod = Math.max(0, options.trendFilterPeriod ?? 0);
  // Pending exit-only markers ahead of the pre-iteration cursor,
  // oldest first (review 6313499252 #5): modeling must stop BEFORE
  // the first candle past a missing marker, committing only the
  // processed prefix — otherwise the cursor advances past the
  // missing candle and its marker falls behind the cursor, never
  // to be retried even when the candle later becomes available.
  const pendingMarkers = [...recoveredBarSet]
    .filter(
      (ts) =>
        Number.isFinite(ts) &&
        (cursorBeforeTs === undefined || ts > cursorBeforeTs),
    )
    .sort((a, b) => a - b);
  let nextMarkerIndex = 0;
  // One causal-stats provider for the whole batch (chop gate only):
  // per-bar construction re-ran O(n) Wilder passes for every modeled bar.
  const chopGateThreshold = options.chopGateAdxThreshold ?? 0;
  const adxProvider =
    chopGateThreshold > 0
      ? makeCausalSymbolStats(candles, options.timeframe)
      : null;
  const adxAt = adxProvider
    ? (idx: number) => adxProvider(idx).adx14
    : undefined;
  for (let i = startIndex; i < candles.length; i++) {
    const candle = candles[i]!;
    const candleTs = candle.timestamp.getTime();
    if (
      nextMarkerIndex < pendingMarkers.length &&
      pendingMarkers[nextMarkerIndex]! < candleTs
    ) {
      // The earliest pending candle is absent from this window (a
      // present marker would have been consumed at its own bar, in
      // chronological order): stop here and keep it eligible.
      break;
    }
    if (pendingMarkers[nextMarkerIndex] === candleTs) nextMarkerIndex += 1;
    const recoveredBar = isRecoveredBar(recoveredBarSet, candle);
    const entriesBlockedForBar = breakerOpen || recoveredBar;
    const barEvents = advanceLadderBar(
      w,
      candles,
      i,
      options,
      trendSeries,
      entriesBlockedForBar,
      recoveredBar,
      pendingCloseLifetimes,
      verifiedTerminalCloses,
      adxAt,
    );
    const trendValue =
      trendSeries !== null && trendSeries.length > i ? trendSeries[i]! : NaN;
    const evaluated = !(
      trendPeriod > 0 &&
      Number.isNaN(trendValue) &&
      !entriesBlockedForBar
    );
    if (evaluated) evaluatedBarTimestamps.add(candle.timestamp.getTime());
    fills.push(...barEvents.fills);
    closes.push(...barEvents.closes);
    barSnapshots.set(candleTs, cloneWorking(w));
    if (recoveredBar && !evaluated) break;
    processedThrough = candle;
  }
  return {
    fills,
    closes,
    evaluatedBarTimestamps,
    processedThrough,
    barSnapshots,
  };
}

/** Post-fetch entry-block decision (review 6312080197 #1/#5/#7):
 *  fresh latch re-read, pending-queue refresh, the caller's
 *  stale-plan entriesBlocked flag, and the pre-fetch guard/drain/
 *  bracket blocks — ORed. Held exits evaluate regardless. */
function ladderPostFetchBreakerOpen(
  services: LadderOptionalServices,
  options: LadderPaperTradingOptions,
  guard: LadderGuardResult,
  postFetchBlocked: boolean,
  drainBlocked: boolean,
  bracketBlocked: boolean,
): Effect.Effect<boolean, never, never> {
  return Effect.gen(function* () {
    const breakerOpenNow =
      Option.isSome(services.circuitBreaker) || guard.breakerOpen
        ? yield* refreshLadderBreakerAfterFetch(services, options)
        : false;
    return (
      breakerOpenNow ||
      postFetchBlocked ||
      options.entriesBlocked === true ||
      ladderEntriesBlocked(guard, drainBlocked, bracketBlocked)
    );
  });
}

/** SMA trend series over the fetched closes when a trend filter is armed. */
function ladderTrendSeries(
  candles: readonly CandleLike[],
  options: LadderPaperTradingOptions,
): readonly number[] | null {
  const period = options.trendFilterPeriod ?? 0;
  if (period <= 0) return null;
  return calculateSMA(
    candles.map((ck) => ck.close),
    period,
  );
}

/** Book one iteration's closes (or persist the no-close state). Returns
 *  a hold result when booking could not commit; null when the caller
 *  should build the normal iteration result. */
function bookLadderIterationCloses(
  repo: PaperTradingRepositoryService,
  services: LadderOptionalServices,
  options: LadderPaperTradingOptions,
  state: LadderPaperState,
  w: WorkingState,
  snapshot: WorkingState,
  nextState: LadderPaperState,
  iterationCloses: readonly LadderCloseEvent[],
  liveRecoveryIds: readonly string[],
  lastClose: number,
): Effect.Effect<LadderPaperIterationResult | null, KillSwitchError, never> {
  return Effect.gen(function* () {
    if (iterationCloses.length > 0) {
      // ONE transaction: state + close rows + day anchor + pending breaker
      // notification (finding 3). The pre-fix order committed the advanced
      // state first, then the trade rows; a trade-write failure lost the
      // close accounting forever (state advanced past the candle, breaker
      // never notified) while the CLI caught the error and continued. Now
      // a failure rolls the whole bar back for replay, and the pending
      // notification makes the breaker apply recoverable and idempotent.
      const trades = iterationCloses.map((close) =>
        ladderTradeFromClose(options, close),
      );
      const breakerPnl = w.capital.minus(snapshot.capital);
      const notificationId = `ladder:${trades.map((t) => t.id).join("|")}`;
      const bookingBaselines = yield* resolveLadderBaselines(options);
      const committed = yield* recordLadderCloseWithRetry(
        repo,
        services.killSwitch,
        nextState,
        trades,
        breakerPnl,
        notificationId,
        "ladder close persistence failed after a confirmed fill",
        // Per-rung recovery rows are consumed inside THIS transaction
        // (#7) — until it commits they remain the replay evidence.
        liveRecoveryIds,
        bookingBaselines.capital,
        ladderDailyLossPool(options),
        bookingBaselines.byDate,
      );
      if (committed === null) {
        return yield* persistLadderFailedCloseRecovery(
          repo,
          services,
          options,
          nextState,
          trades,
          breakerPnl,
          notificationId,
          w,
          lastClose,
          state,
        );
      }
      yield* deliverLadderCommittedNotifications(repo, services, committed);
      return null;
    }
    const persistedOutcome = yield* saveLadderStateWithRetry(
      repo,
      services.killSwitch,
      nextState,
      "state save failed after a confirmed ladder fill",
    );
    if (!persistedOutcome.saved) {
      return ladderHoldResult(
        nextState,
        killSwitchEngagementNote(
          persistedOutcome.killSwitchEngagement,
          "ladder state save failed after a confirmed fill",
        ),
        w,
        lastClose,
        options,
        "unbooked",
      );
    }
    return null;
  });
}

/** Recovery ids carried by a live outcome, empty when there is none
 *  (extracted for complexity). */
function ladderLiveRecoveryIds(
  liveResult: LadderLiveOutcome | null,
): readonly string[] {
  return liveResult?.recoveryIds ?? [];
}

/** True when a pending exit-only marker ahead of the cursor was
 *  never evaluated in this batch (extracted for complexity). */
function ladderHasUnprocessedPendingMarker(
  recoveredBarSet: ReadonlySet<number>,
  cursorBeforeTs: number | undefined,
  evaluatedBarTimestamps: ReadonlySet<number>,
): boolean {
  return [...recoveredBarSet].some(
    (ts) =>
      Number.isFinite(ts) &&
      (cursorBeforeTs === undefined || ts > cursorBeforeTs) &&
      !evaluatedBarTimestamps.has(ts),
  );
}

interface LadderDispatchInputs {
  readonly w: WorkingState;
  readonly fills: readonly LadderFillEvent[];
  readonly closes: LadderCloseEvent[];
  readonly processedThrough: CandleLike | undefined;
  readonly barSnapshots: ReadonlyMap<number, WorkingState>;
}

/** Dispatch inputs for one iteration (extracted for complexity):
 *  with no unresolved standalone lookup, the original modeled batch
 *  dispatches as-is. With one (review 6320924732 #4), the sweep is
 *  RE-MODELED from the pre-bar snapshot with entries blocked on
 *  every bar and the verified terminal outcomes replayed onto it —
 *  held exits only, stops sized from rungs that actually opened. */
function ladderDispatchInputs(input: {
  readonly unresolved: boolean;
  readonly original: LadderDispatchInputs;
  readonly snapshot: WorkingState;
  readonly candles: ReadonlyArray<CandleLike>;
  readonly startIndex: number;
  readonly options: LadderPaperTradingOptions;
  readonly trendSeries: readonly number[] | null;
  readonly recoveredBarSet: ReadonlySet<number>;
  readonly cursorBeforeTs: number | undefined;
  readonly outcomes: readonly LadderStandaloneTerminalOutcome[];
  /** Sourced-pass closes carrying pre-sort evidence (review
   *  6321197021 #2/#3): replayed onto surviving re-modeled closes. */
  readonly presortCloses?: readonly LadderCloseEvent[];
}): LadderDispatchInputs {
  if (!input.unresolved) return input.original;
  const remodelW = cloneWorking(input.snapshot);
  // Pending losses stay out of the re-model's drawdown basis
  // (review 6321531160 major): every lifetime the sourced pass
  // already proved unresolved — standalone pending outcomes plus
  // pre-sort inconclusive closes — models its close with suppressed
  // capital/peak effects, so dependent realized-drawdown exits
  // cannot trigger on a loss that has not booked. Independent
  // stops/targets still evaluate and dispatch.
  const pendingCloseLifetimes: LadderBarContext["pendingCloseLifetimes"] = [
    ...input.outcomes
      .filter((outcome) => outcome.kind === "pending")
      .map((outcome) => ({
        side: outcome.rung.side,
        rungIndex: outcome.rung.rungIndex,
        entryOrderId: outcome.rung.entryOrderId,
        entryTimestamp: outcome.rung.entryTimestamp,
      })),
    ...(input.presortCloses ?? [])
      .filter((close) => close.carriedReconcileFailure !== undefined)
      .map((close) => ({
        side: close.side,
        rungIndex: close.rungIndex,
        entryOrderId: close.entryOrderId,
        entryTimestamp: close.entryTimestamp,
      })),
  ];
  // Verified terminal economics FIRST (review 6321896208 #4): a
  // completion the venue already proved books its confirmed
  // cumulative component in this re-model — in candle order, before
  // any dependent drawdown exit evaluates — instead of its
  // theoretical modeled PnL. A break-even verified fill therefore
  // cannot trip a drawdown exit its modeled stop price would have,
  // while a verified loss still can. Unresolved closes are absent
  // here (they stay suppressed above); folds are absent too (their
  // remainder still dispatches a replacement this batch).
  type LifetimePick = Pick<
    LadderCloseEvent,
    "side" | "rungIndex" | "entryOrderId" | "entryTimestamp"
  >;
  const lifetimesMatch = (a: LifetimePick, b: LifetimePick): boolean => {
    if (a.side !== b.side || a.rungIndex !== b.rungIndex) return false;
    if (a.entryOrderId !== undefined && b.entryOrderId !== undefined) {
      return a.entryOrderId === b.entryOrderId;
    }
    if (a.entryTimestamp > 0 && b.entryTimestamp > 0) {
      return a.entryTimestamp === b.entryTimestamp;
    }
    return true;
  };
  const verifiedComponentOf = (
    side: LadderCloseEvent["side"],
    entryPrice: Decimal,
    prior: LadderPriorPartialEvidence,
    entryFee: Decimal,
    filledNow: Decimal,
    delta: LadderReconciledPartialDelta,
  ): Decimal => {
    const averagePrice = delta.qty.greaterThan(0)
      ? delta.notional.div(delta.qty)
      : entryPrice;
    const priceDelta =
      side === "long"
        ? averagePrice.minus(entryPrice)
        : entryPrice.minus(averagePrice);
    return prior.component
      .plus(priceDelta.times(filledNow))
      .minus(entryFee)
      .minus(delta.fee);
  };
  const verifiedExitPriceOf = (
    side: LadderCloseEvent["side"],
    entryPrice: Decimal,
    prior: LadderPriorPartialEvidence,
    filledNow: Decimal,
    delta: LadderReconciledPartialDelta,
  ): number =>
    toNumber(
      ladderWeightedExitPrice(
        side,
        entryPrice,
        prior,
        filledNow,
        delta.qty.greaterThan(0) ? delta.notional.div(delta.qty) : entryPrice,
      ),
    );
  const computeVerifiedTerminalCloses = (): LadderVerifiedTerminalClose[] => {
    const verifiedTerminalCloses: LadderVerifiedTerminalClose[] = [];
    for (const outcome of input.outcomes) {
      if (outcome.kind !== "complete" || outcome.delta === null) continue;
      const { rung, delta } = outcome;
      if (!delta.qty.greaterThan(0)) continue;
      const remaining = ladderPartialRemainingQty(rung) ?? delta.qty;
      const filledNow = Decimal.min(remaining, delta.qty);
      const prior = ladderPriorPartialEvidence(rung);
      verifiedTerminalCloses.push({
        side: rung.side,
        rungIndex: rung.rungIndex,
        entryOrderId: rung.entryOrderId,
        entryTimestamp: rung.entryTimestamp,
        component: verifiedComponentOf(
          rung.side,
          money(rung.entryPrice),
          prior,
          rung.entryFee ?? money(0),
          filledNow,
          delta,
        ),
        // The ORIGINAL order's trigger candle (review 6322209334
        // #1/#3): funding counts to it, and the completion is due
        // on the first re-modeled candle at/after it.
        triggerTimestamp: rung.partialCloseTriggerTimestamp,
        // Original reason + pause eligibility (review 6322651496 #2):
        // carried so the proactive completion books/restores exactly
        // what the outstanding order triggered.
        exitReason: rung.partialCloseReason,
        pauseEligible: rung.partialClosePauseEligible,
        exitPrice: verifiedExitPriceOf(
          rung.side,
          money(rung.entryPrice),
          prior,
          filledNow,
          delta,
        ),
      });
    }
    for (const close of input.presortCloses ?? []) {
      const delta = close.carriedReconciledDelta;
      if (
        delta === undefined ||
        delta === null ||
        close.carriedReconcileFailure !== undefined ||
        !delta.qty.greaterThan(0)
      ) {
        continue;
      }
      if (
        verifiedTerminalCloses.some((verified) =>
          lifetimesMatch(verified, close),
        )
      ) {
        continue;
      }
      const plan = ladderReconciledClosePlan(
        close,
        ladderExactQtyDecimal(close.qtyExact),
        delta,
        input.options,
        input.options.productType ?? "USDT-FUTURES",
        input.options.marginMode ?? "isolated",
        Math.max(1, input.options.leverage ?? 1),
      );
      if (plan.kind !== "complete") continue;
      const filledNow = Decimal.min(ladderCloseQtyDecimal(close), delta.qty);
      const prior = ladderPriorPartialEvidence(close);
      verifiedTerminalCloses.push({
        side: close.side,
        rungIndex: close.rungIndex,
        entryOrderId: close.entryOrderId,
        entryTimestamp: close.entryTimestamp,
        component: verifiedComponentOf(
          close.side,
          money(close.entryPrice),
          prior,
          close.entryFee ?? money(0),
          filledNow,
          delta,
        ),
        triggerTimestamp: close.partialCloseTriggerTimestamp,
        // Original order's reason/eligibility (review 6322651496 #2).
        ...verifiedCloseEligibilityFromClose(close),
        exitPrice: verifiedExitPriceOf(
          close.side,
          money(close.entryPrice),
          prior,
          filledNow,
          delta,
        ),
      });
    }
    return verifiedTerminalCloses;
  };
  const verifiedTerminalCloses = computeVerifiedTerminalCloses();
  const remodel = modelLadderBars(
    remodelW,
    input.candles,
    input.startIndex,
    input.options,
    input.trendSeries,
    true,
    input.recoveredBarSet,
    input.cursorBeforeTs,
    pendingCloseLifetimes,
    verifiedTerminalCloses,
  );
  applyStandaloneTerminalOutcomes(
    input.outcomes,
    input.options,
    remodelW,
    input.snapshot,
    remodel.closes,
    input.presortCloses,
  );
  return {
    w: remodelW,
    fills: remodel.fills,
    closes: remodel.closes,
    processedThrough: remodel.processedThrough,
    barSnapshots: remodel.barSnapshots,
  };
}

/** Timestamps of every bar actually modeled in this batch
 *  (extracted for complexity): pause reconciliation counts bars
 *  elapsed after a booked-loss close from this list. */
function ladderProcessedBarTimestamps(
  candles: ReadonlyArray<CandleLike>,
  startIndex: number,
  processedThrough: CandleLike | undefined,
): number[] {
  const processedThroughIndex =
    processedThrough === undefined
      ? startIndex - 1
      : candles.indexOf(processedThrough);
  return candles
    .slice(startIndex, Math.max(startIndex, processedThroughIndex + 1))
    .map((c) => c.timestamp.getTime());
}

export function runLadderPaperTradingIteration(
  options: LadderPaperTradingOptions,
): Effect.Effect<
  LadderPaperIterationResult,
  | MarketDataError
  | PaperTradingRepositoryError
  | KillSwitchError
  | CircuitBreakerError,
  MarketDataGatewayService | PaperTradingRepositoryService
> {
  return Effect.gen(function* () {
    const repo = yield* PaperTradingRepository;
    const gateway = yield* MarketDataGateway;
    yield* repo.ensureTables();
    // Drain BEFORE any market-data early return (finding 10): a committed
    // close whose breaker apply failed already advanced the persisted
    // candle timestamp, so "no new candle" iterations used to skip the
    // drain forever and the breaker never saw the loss. Entry gating is
    // unchanged — entries still wait for a new candle below.
    const services = yield* loadLadderOptionalServices();
    // Replay retained venue-confirmed closes BEFORE the drain, so their
    // notifications are in the queue this iteration's drain sees; then ONE
    // ordered drain (before any load/market early return, finding 10)
    // whose failure blocks seeds/fills but never aborts filled-rung exit
    // evaluation below.
    const ladderRecovery = yield* replayLadderConfirmedCloseRecoveries(
      repo,
      options,
      services,
    );
    if (ladderRecovery.failureNote !== undefined) {
      const stored =
        (yield* repo.getLadderState(
          options.exchange,
          options.symbol,
          options.timeframe,
        )) ?? freshLadderState(options);
      return ladderHoldResult(
        stored,
        ladderRecovery.failureNote,
        undefined,
        undefined,
        undefined,
        "unbooked",
      );
    }
    const drainBlocked = yield* drainPendingLadderBreakerNotifications(
      repo,
      services,
      ladderDailyLossPool(options),
    ).pipe(Effect.orElseSucceed(() => true));
    const loaded = yield* loadLadderState(repo, gateway, options);
    if (loaded.earlyResult) return loaded.earlyResult;
    const state = loaded.state;
    const w = stateToWorking(state);

    const guard = yield* guardLadderIteration(
      options,
      state,
      w,
      repo,
      services,
    );
    if (guard.early) return guard.early;
    // Retained fills whose venue bracket never confirmed (6311103299
    // #4): retry attachment AFTER retained state is loaded and the
    // safety guard passed, but BEFORE candle fetching (review
    // 6311517190 #3) — an OHLCV outage must not starve the retry, and
    // the candle cursor stays unchanged. A failure blocks further
    // entries without aborting stop evaluation below (#4).
    const bracketRetry = yield* retryPendingLadderBrackets(
      options,
      state,
      w,
      repo,
      services,
    );
    if (bracketRetry.hold !== null) return bracketRetry.hold;
    const { candles, start, fetchTruncated } =
      yield* fetchLadderCandlesAndStart(state, options, gateway);
    if (start.holdNote) {
      return ladderHoldResult(
        state,
        start.holdNote,
        stateToWorking(state),
        candles[candles.length - 1]?.close,
        options,
      );
    }
    const startIndex = start.index ?? 0;

    // Refresh the breaker decision AFTER the candle fetch (review
    // 6311806578 #5): a sibling member can book a loss that opens this
    // pool's breaker while OHLCV is in flight — the pre-fetch guard
    // result is stale by processing time (in shadow mode no live entry
    // check re-reads it later). Bracket retry stays pre-fetch above.
    // Review 6312080197 #7: refresh the PENDING QUEUE too, not just
    // the latch — a sibling loss whose breaker delivery FAILED during
    // the wait leaves the latch closed but the loss queued. READ-ONLY
    // re-check (delivery/resolution stays with the pre-fetch drain):
    // any unresolved row for this pool blocks entries now; held-rung
    // exits still evaluate either way.
    const postFetchDrainBlocked = yield* refreshPostFetchPendingBlocked(
      repo,
      services,
      options,
    );
    const breakerOpen = yield* ladderPostFetchBreakerOpen(
      services,
      options,
      guard,
      postFetchDrainBlocked,
      drainBlocked,
      bracketRetry.bracketBlocked,
    );
    // Exit-only recovered bars (review 6312080197 #6): a candle whose
    // closes this iteration's replay just booked re-evaluates ONLY
    // exits — admitting entries from it could re-seed the same rung
    // and send a duplicate venue order. Newer bars keep normal entry
    // evaluation.
    // Persisted restrictions from an EARLIER iteration's replay (#7/#6)
    // join this iteration's recovered bars: the recovery rows were
    // consumed then, but the candles never committed, so each stays
    // exit-only until processing it commits below. The full SET rides
    // along — several candles can be pending.
    const recoveredBarSet = ladderRecoveredBarSet(
      ladderRecovery.recoveredBarTimestamps,
      state,
    );

    const trendSeries = ladderTrendSeries(candles, options);
    const openBefore = openRungCount(w);
    const snapshot = cloneWorking(w);
    const modeled = modelLadderBars(
      w,
      candles,
      startIndex,
      options,
      trendSeries,
      breakerOpen,
      recoveredBarSet,
      state.lastTimestamp?.getTime(),
    );
    const iterationFills = modeled.fills;
    const iterationCloses = modeled.closes;
    const evaluatedBarTimestamps = modeled.evaluatedBarTimestamps;
    const processedThrough = modeled.processedThrough;
    const last = candles[candles.length - 1];
    // Incomplete-window verdict for the rollback cursor (review
    // 6314283780 #3): the fetch's contiguous cut dropped later
    // candles, or a pending exit-only marker ahead of the cursor was
    // never evaluated in this batch. Either means processedThrough
    // equality with the window's last candle proves nothing — a
    // rollback must stay before the earliest unprocessed marker.
    const cursorBeforeTs = state.lastTimestamp?.getTime();
    const hasUnprocessedPendingMarker = ladderHasUnprocessedPendingMarker(
      recoveredBarSet,
      cursorBeforeTs,
      evaluatedBarTimestamps,
    );
    const windowTruncated = fetchTruncated || hasUnprocessedPendingMarker;
    // Every bar actually modeled in this batch (review 6314609318 #7):
    // pause reconciliation counts the bars elapsed after a booked-loss
    // close from this list, including bars that produced no closes.
    const processedBarTimestampsAll = ladderProcessedBarTimestamps(
      candles,
      startIndex,
      processedThrough,
    );

    // Standalone outstanding-partial reconciliation (review
    // 6320349617 #5): a rung whose partial close order is still
    // outstanding must be reconciled before this iteration commits
    // its candle — even when the recalculated stop no longer emits a
    // close for it. An unreconcilable order no longer aborts the
    // iteration before dispatch (review 6319523445 additional): no
    // replacement is submitted for THAT rung and its marker/cursor
    // stay unchanged on disk, but independent modeled closes still
    // dispatch below; the post-dispatch hold then returns unbooked
    // WITHOUT committing this batch, so confirmed independent exits
    // already retained as recovery payloads book on replay exactly
    // as after a partial-fill rollback. Terminal deltas fold into
    // the working state and a completed original order books
    // through a synthetic close inserted into iterationCloses for
    // the live executor below.
    const standalone = yield* ladderStandalonePartialGate(
      options,
      state,
      w,
      snapshot,
      iterationCloses,
      services,
    );
    if (standalone.holdResult !== null) return standalone.holdResult;

    // Pre-sort pending evidence feeds the SAME re-model gate (review
    // 6321197021 #3): proven before the dispatch decision, carried
    // onto the re-model below (and the original dispatch when
    // nothing is unresolved), one lookup per order.
    const unresolvedNote = yield* ladderPresortUnresolvedNote(
      options,
      iterationCloses,
      iterationFills,
      services,
      standalone.unresolvedNote,
    );

    // Unresolved lookup => exits only (review 6320924732 #4): the
    // sweep's modeled batch may contain NEW entries on later
    // candles, and dispatching it whole could send an entry before
    // the unbooked hold returns (its failure could even advance
    // the cursor past the pending candle). Re-model the sweep from
    // the pre-bar snapshot with entries blocked on every bar —
    // stops then calculate only from rungs that actually opened —
    // replay the verified standalone terminal outcomes onto it
    // (no second lookups), and dispatch only held exits. Filtering
    // the fill list alone would leave stops sized from rungs that
    // never opened.
    const dispatch = ladderDispatchInputs({
      unresolved: unresolvedNote !== undefined,
      original: {
        w,
        fills: iterationFills,
        closes: iterationCloses,
        processedThrough,
        barSnapshots: modeled.barSnapshots,
      },
      snapshot,
      candles,
      startIndex,
      options,
      trendSeries,
      recoveredBarSet,
      cursorBeforeTs: state.lastTimestamp?.getTime(),
      outcomes: standalone.outcomes,
      presortCloses: iterationCloses,
    });

    const liveResult = yield* executeLadderLiveEvents(
      options,
      state,
      dispatch.w,
      snapshot,
      dispatch.fills,
      dispatch.closes,
      last,
      repo,
      services,
      dispatch.processedThrough,
      windowTruncated,
      processedBarTimestampsAll,
      dispatch.barSnapshots,
    );
    if (liveResult?.holdResult) return liveResult.holdResult;
    // Post-dispatch standalone hold (review 6319523445 additional):
    // independent closes dispatched above are retained as recovery
    // payloads / entry checkpoints by the live executor, but this
    // batch does NOT commit — the unresolved rung keeps its pending
    // marker and cursor, and the result reports the loaded snapshot
    // unbooked so the CLI writes no capital for it.
    if (unresolvedNote !== undefined) {
      return ladderHoldResult(
        state,
        `${unresolvedNote}; independent confirmed exits dispatched this iteration are retained for booking/replay`,
        undefined,
        undefined,
        undefined,
        "unbooked",
      );
    }
    const liveRecoveryIds = ladderLiveRecoveryIds(liveResult);
    // Review 6312080197 #12: the reported count comes from the FINAL
    // booked close list — live execution drops excluded modeled
    // closes from iterationCloses in place, so its length now equals
    // the booked trades (unchanged in paper mode, where nothing is
    // dropped).
    let closedThisIteration = iterationCloses.length;

    // Clear each persisted exit-only restriction only once THIS
    // iteration's commit actually processes its candle (#7/#6/#5):
    // bookLadderIterationCloses below persists nextState atomically with
    // the closes, so a failure there leaves the marked state on disk
    // untouched for the next retry. A marker whose candle was not in
    // the processed slice (or was already behind the cursor) is never
    // cleared by a newer candle merely arriving.
    const processedBarTimestamps = evaluatedBarTimestamps;
    // Revived-candidate cursor guard (reviews 6315242773 #2,
    // 6315562428 #5): a capture-only candidate confirmed at dispatch
    // opened a position the modeled bars never saw — its fill bar
    // included — so its exits were never evaluated. Hold the cursor
    // BEFORE its fill bar and mark the fill bar and every later
    // evaluated bar exit-only — the next iteration re-evaluates
    // those candles' held exits (now including the revived rung)
    // without re-admitting entries or re-consuming pause bars, while
    // this iteration's confirmed closes still book below.
    const remainingMarkers = remainingExitOnlyAfterCommit(
      state,
      processedBarTimestamps,
    );
    const commit = ladderCommitCursor(
      candles,
      processedThrough,
      liveResult,
      remainingMarkers,
      processedBarTimestamps,
    );
    const nextState: LadderPaperState = {
      ...workingToState(
        options,
        w,
        commit.commitThrough?.timestamp ?? state.lastTimestamp,
        state,
      ),
      exitOnlyCandles: commit.exitOnlyCandles,
    };
    const bookingHold = yield* bookLadderIterationCloses(
      repo,
      services,
      options,
      state,
      w,
      snapshot,
      nextState,
      iterationCloses,
      liveRecoveryIds,
      last.close,
    );
    if (bookingHold !== null) return bookingHold;

    return buildLadderIterationResult(
      nextState,
      w,
      options,
      candles,
      startIndex,
      openBefore,
      closedThisIteration,
      iterationFills,
    );
  });
}

function isFlat(state: LadderPaperState): boolean {
  return (
    state.longRungs.filter((r) => r.filled).length === 0 &&
    state.shortRungs.filter((r) => r.filled).length === 0
  );
}
