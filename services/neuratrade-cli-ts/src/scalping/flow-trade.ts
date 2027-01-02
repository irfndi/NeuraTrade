/**
 * Flow Ignition — flow-v1 live trade engine (TESTNET execution validation).
 *
 * The signal is computed from MAINNET research data in the local DB (the same
 * candles/OI/funding the flow backtest consumes), while orders are routed
 * through the configured exchange adapter (bybit testnet creds for live
 * validation). One directional position per symbol at a time, with the same
 * risk discipline as the grid engines:
 *
 *   - kill switch + circuit breaker gates run BEFORE every action (engaged →
 *     hold, no entries, no exits); a live-position mismatch engages the kill
 *     switch and latches state.killed.
 *   - entries require a flow signal past the threshold; the position is
 *     stopped at entry ∓ 1.25×ATR15, exits on the hold-time grid, and has an
 *     emergency market close when |z_dOI| > 1.5 AND the OFI sign flips against
 *     entry (mirrors the backtest engine's exit rules exactly).
 *   - after +1R the stop moves to breakeven, then trails at 1.25×ATR15.
 *
 * State persists to flow_trade_state after every iteration, so a restart
 * resumes the open position instead of double-entering.
 */

import { Effect } from "effect";
import * as S from "effect/Schema";
import { Decimal, money, toNumber } from "../utils/money.js";
import type { ExchangeError } from "../exchange/adapter.js";
import type {
  FuturesExchangeAdapterService,
  FuturesMarginMode,
  FuturesOrderFill,
  FuturesPosition,
  FuturesProductType,
} from "../exchange/futures-adapter.js";
import type {
  MarketDataError,
  MarketDataGatewayService,
} from "../market-data/gateway.js";
import type {
  PaperTradingRepositoryError,
  PaperTradingRepositoryService,
} from "../paper-trading/repository.js";
import { flowPoolKey } from "../paper-trading/repository.js";
import type {
  ContractSizeSpec,
  FlowTradeRecord,
} from "../paper-trading/types.js";
import { orderableQty } from "../paper-trading/types.js";
import type { CandleLike } from "./types.js";
import type {
  CircuitBreakerError,
  CircuitBreakerService,
} from "../risk/circuit-breaker.js";
import type {
  KillSwitchError,
  KillSwitchService,
} from "../risk/kill-switch.js";
import type { RiskGuardFailure, RiskGuardService } from "../risk/guards.js";
import {
  ATR_STOP_MULT,
  BREAKEVEN_R,
  DEFAULT_EMERGENCY_OI_Z,
  DEFAULT_ENTRY_THRESHOLD,
  DEFAULT_FUNDING_Z_CAP,
  computeContexts,
  computeFlowSignal,
  defaultFlowBacktestOptions,
  type BarContext,
  type FlowFundingPoint,
  type FlowOiPoint,
  type FlowSignal,
  type FlowBacktestOptions,
} from "./flow-backtest.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FlowTradeSide = "LONG" | "SHORT";
export type FlowTradeStage = "initial" | "breakeven" | "trail";

/**
 * Persisted flow-trade state. side/entry fields are null while flat; the
 * UNIQUE(exchange, symbol) row means "one position per symbol at a time".
 */
export interface FlowTradeState {
  readonly exchange: string;
  readonly symbol: string;
  readonly side: FlowTradeSide | null;
  readonly entryPrice: number | null;
  readonly qty: number | null;
  readonly entryTime: number | null;
  /** Entry ∓ 1.25×ATR15, moved to breakeven then trailed after +1R. */
  readonly stopPrice: number | null;
  /** Favorable extreme since entry (high for LONG, low for SHORT). */
  readonly lastPeak: number | null;
  /** Epoch ms at which the time exit fires (entryTime + holdMinutes). */
  readonly exitAt: number | null;
  readonly orderId: string | null;
  readonly capital: number;
  /**
   * Account capital high-water mark (finding 6): persisted with every
   * close (recordFlowClose) and every state save, reloaded for the next
   * entry's drawdown guard. Seeded from configured capital ONLY for a
   * genuinely new account (freshFlowTradeState). Undefined on legacy rows.
   */
  readonly peakCapital?: number;
  /** Exact Decimal form of peakCapital when the engine holds one. */
  readonly peakCapitalDecimal?: string;
  /** Exact Decimal form of capital when known (finding 14). */
  readonly capitalDecimal?: string;
  /**
   * Cumulative CONFIRMED partial-close fill already taken from this
   * position (finding 7): qty closed so far + its exact Decimal PnL
   * (price move × filled qty − fees). The remaining tracked qty stays in
   * `qty`; the close finalizes once partial + remainder are booked.
   */
  readonly partialFilledQty?: number;
  readonly partialPnlDecimal?: string;
  /** ATR15 at entry (stop/trail distance anchor). */
  readonly atr: number | null;
  readonly stage: FlowTradeStage | null;
  /** Sign of the entry OFI (emergency exit compares the current sign). */
  readonly entryOfiSign: number | null;
  readonly lastPrice: number | null;
  /** Sticky kill latch: set by the engine, cleared only when flat + switch
   *  disengaged (grid-engine lifecycle). */
  readonly killed: boolean;
  readonly updatedAt: number;
}

export interface FlowTradeOptions {
  /** Data/exchange key the flow series and adapter orders use
   *  ("bybit-futures" for the mainnet recorder + testnet adapter). */
  readonly exchange: string;
  /** Wire symbol, e.g. "BTCUSDT". */
  readonly symbol: string;
  /** Candle timeframe the flow signal is computed on ("5m" matches the
   *  backtest default; "1m" is supported). */
  readonly timeframe: "1m" | "5m";
  readonly capital: number;
  /** Position size as % of capital (whole number, e.g. 10 = 10%). */
  readonly maxPositionSizePct: number;
  readonly leverage: number;
  readonly productType: FuturesProductType;
  readonly marginMode: FuturesMarginMode;
  /** Entry score threshold in z-units (default 1.0). */
  readonly threshold?: number;
  /** Time exit, in minutes. */
  readonly holdMinutes: number;
  readonly isLive: boolean;
  /** Exchange contract size spec; when present the qty is rounded to the
   *  orderable step (orderableQty) before the order is placed. */
  readonly contractSpecs?: ContractSizeSpec;
  /** Candle-history limit loaded for the signal. Defaults sized to cover the
   *  rolling-z lookback (Z_LOOKBACK windows): 2000×1m / 600×5m. */
  readonly historyLimit?: number;
}

export interface FlowTradeIterationResult {
  readonly action: "opened" | "closed" | "hold";
  readonly side: FlowTradeSide | null;
  readonly state: FlowTradeState;
  readonly note: string;
}

export type FlowTradeError =
  | ExchangeError
  | MarketDataError
  | PaperTradingRepositoryError
  | RiskGuardFailure
  | KillSwitchError
  | CircuitBreakerError;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fresh (flat) state for an exchange+symbol+capital configuration. */
export function freshFlowTradeState(
  opts: FlowTradeOptions,
  updatedAt: number,
): FlowTradeState {
  return {
    exchange: opts.exchange,
    symbol: opts.symbol,
    side: null,
    entryPrice: null,
    qty: null,
    entryTime: null,
    stopPrice: null,
    lastPeak: null,
    exitAt: null,
    orderId: null,
    capital: opts.capital,
    peakCapital: opts.capital,
    atr: null,
    stage: null,
    entryOfiSign: null,
    lastPrice: null,
    killed: false,
    updatedAt,
  };
}

function signalBacktestOptions(opts: FlowTradeOptions): FlowBacktestOptions {
  return {
    ...defaultFlowBacktestOptions,
    thresholds: {
      entry: opts.threshold ?? DEFAULT_ENTRY_THRESHOLD,
      funding: DEFAULT_FUNDING_Z_CAP,
      emergencyOiZ: DEFAULT_EMERGENCY_OI_Z,
    },
  };
}

const THREE_DAYS_MS = 3 * 86_400_000;

interface FlowGateResult {
  readonly state: FlowTradeState;
  readonly earlyResult?: FlowTradeIterationResult;
}

interface FlowMarketData {
  readonly candles: readonly CandleLike[];
  readonly oi: readonly FlowOiPoint[];
  readonly funding: readonly FlowFundingPoint[];
  readonly lastCtx: BarContext;
  readonly lastSignal?: FlowSignal;
  readonly price: number;
}

interface FlowMarketLoadResult {
  readonly market?: FlowMarketData;
  readonly earlyNote?: string;
}

function flowHoldResult(
  state: FlowTradeState,
  note: string,
): FlowTradeIterationResult {
  return { action: "hold", side: state.side, state, note };
}

function guardFlowState(
  repo: PaperTradingRepositoryService,
  killSwitch: KillSwitchService,
  circuitBreaker: CircuitBreakerService,
  state: FlowTradeState,
  now: number,
): Effect.Effect<
  FlowGateResult,
  PaperTradingRepositoryError | KillSwitchError | CircuitBreakerError
> {
  return Effect.gen(function* () {
    let nextState = state;
    if (nextState.killed && nextState.side === null) {
      if (!(yield* killSwitch.isEngaged())) {
        nextState = { ...nextState, killed: false, updatedAt: now };
        yield* repo.saveFlowTradeState(nextState);
      }
    }
    if (nextState.killed || (yield* killSwitch.isEngaged())) {
      const reason = yield* killSwitch
        .getReason()
        .pipe(Effect.orElseSucceed(() => "kill switch engaged"));
      return {
        state: nextState,
        earlyResult: flowHoldResult(
          nextState,
          `kill switch engaged: ${reason}`,
        ),
      };
    }
    if (yield* circuitBreaker.isOpen()) {
      const reason = yield* circuitBreaker
        .getReason()
        .pipe(Effect.orElseSucceed(() => "circuit breaker open"));
      return {
        state: nextState,
        earlyResult: flowHoldResult(
          nextState,
          `circuit breaker open: ${reason}`,
        ),
      };
    }
    return { state: nextState };
  });
}

function loadFlowMarketData(
  repo: PaperTradingRepositoryService,
  gateway: MarketDataGatewayService,
  opts: FlowTradeOptions,
  now: number,
): Effect.Effect<
  FlowMarketLoadResult,
  MarketDataError | PaperTradingRepositoryError
> {
  return Effect.gen(function* () {
    const historyLimit =
      opts.historyLimit ?? (opts.timeframe === "1m" ? 2000 : 600);
    const since = new Date(now - THREE_DAYS_MS);
    const candles = yield* gateway.fetchOHLCV(
      opts.exchange,
      opts.symbol,
      opts.timeframe,
      historyLimit,
    );
    if (candles.length === 0) {
      return {
        earlyNote: `no ${opts.timeframe} candles for ${opts.symbol} (run the flow recorder/fetch first)`,
      };
    }
    const oiRows = yield* repo.getOpenInterest(
      opts.symbol,
      opts.timeframe,
      since.getTime(),
    );
    const fundingRates = yield* gateway.fetchFundingRates(
      opts.exchange,
      opts.symbol,
      since,
      new Date(now),
    );
    const oi = oiRows.map((row) => ({
      ts: row.ts,
      oi: row.oi,
      oiValue: row.oiValue,
    }));
    const funding = fundingRates.map((row) => ({
      ts: row.timestamp.getTime(),
      fundingRate: row.fundingRate,
    }));
    const ctxs = computeContexts(candles, oi, funding);
    const lastCtx = ctxs[ctxs.length - 1];
    if (!lastCtx) return { earlyNote: "no bar context" };
    const signals = computeFlowSignal(
      candles,
      oi,
      funding,
      signalBacktestOptions(opts),
      opts.symbol,
    );
    return {
      market: {
        candles,
        oi,
        funding,
        lastCtx,
        lastSignal: signals[signals.length - 1],
        price: lastCtx.close,
      },
    };
  });
}

interface FlowEntryInput {
  readonly repo: PaperTradingRepositoryService;
  readonly adapter: FuturesExchangeAdapterService;
  readonly riskGuard: RiskGuardService;
  readonly opts: FlowTradeOptions;
  readonly state: FlowTradeState;
  readonly market: FlowMarketData;
  readonly now: number;
}

function openFlowTrade(
  input: FlowEntryInput,
): Effect.Effect<FlowTradeIterationResult, FlowTradeError> {
  return Effect.gen(function* () {
    const { repo, adapter, riskGuard, opts, state, market, now } = input;
    const signal = market.lastSignal;
    if (!signal || signal.side === "NONE") {
      const score = signal ? signal.score.toFixed(3) : "n/a";
      return flowHoldResult(
        { ...state, lastPrice: market.price, updatedAt: now },
        `no entry signal (score ${score})`,
      );
    }
    const side = signal.side;
    const atr = signal.atr15 > 0 ? signal.atr15 : market.lastCtx.atr15;
    if (atr <= 0 || market.price <= 0) {
      return flowHoldResult(state, "no entry: ATR15 or price unavailable");
    }

    // Real account state, not the configured opening constants: the guard used
    // to receive `opts.capital` for capital/peak/start-of-day, zero realized
    // PnL and zero trades, so every limit was evaluated against a fresh
    // account that never lost anything (state-machines.md RISK-03).
    // Exact persisted capital (1099.999999996 must not round to 1100):
    // the Decimal form is authoritative, the number is its display mirror.
    const accountCapitalDec =
      state.capitalDecimal !== undefined
        ? money(state.capitalDecimal)
        : money(state.capital);
    const accountCapital = toNumber(accountCapitalDec);
    // ONE captured UTC date for baseline, PnL and count (findings 8/11):
    // an iteration crossing midnight must not mix yesterday's baseline
    // with today's PnL. All three reads are scoped to THIS account's
    // pool (review 6312368739 #13): flow state is keyed by
    // (exchange, symbol), so the anchor and ledger must be too — a
    // second flow run's break-even close must never set this run's
    // opening balance.
    const iterationDate = new Date(now);
    const flowDailyPool = flowPoolKey(opts.exchange, opts.symbol);
    const startOfDayCapital = yield* repo.getStartOfDayCapital(
      iterationDate,
      accountCapitalDec,
      flowDailyPool,
    );
    // Fail closed (PR #490 finding 6): a failed history read must NOT
    // degrade to "0 losses / 0 trades" — that approved entries the guard
    // would have refused had the unavailable history been readable. The
    // repository error propagates (FlowTradeError includes it) and no order
    // is placed; zero is reported only by a successful empty read.
    const dailyRealizedPnl = yield* repo.getTodayRealizedPnl(
      iterationDate,
      flowDailyPool,
    );
    const tradesTodayCount = yield* repo.countTradesForDate(
      iterationDate,
      flowDailyPool,
    );

    // True persisted high-water mark (finding 6): 1000→1250→1100 must read
    // as a 12% drawdown. Seeded from configured capital only for a genuinely
    // new account (no persisted state row / no peak); a legacy row without
    // a peak falls back to its own capital, never to the config constant.
    // Compare EXACT values only (#14): the rounded numeric mirror of
    // capital (1000.000000006 -> 1000.00000001 via toNumber) must never
    // raise the persisted high-water mark above what was ever reached.
    // Numeric fields are fallbacks only when the exact form is absent.
    const previousPeakDec =
      state.peakCapitalDecimal !== undefined
        ? money(state.peakCapitalDecimal)
        : state.peakCapital !== undefined
          ? money(state.peakCapital)
          : accountCapitalDec;
    const peakDec = Decimal.max(previousPeakDec, accountCapitalDec);

    yield* riskGuard.check({
      isLive: opts.isLive,
      capital: accountCapital,
      peakCapital: toNumber(peakDec),
      capitalDecimal: accountCapitalDec,
      peakCapitalDecimal: peakDec,
      startOfDayCapital: toNumber(startOfDayCapital),
      dailyRealizedPnl: toNumber(dailyRealizedPnl),
      startOfDayCapitalDecimal: startOfDayCapital,
      dailyRealizedPnlDecimal: dailyRealizedPnl,
      tradesTodayCount,
      positionValue: accountCapital * (opts.maxPositionSizePct / 100),
      symbol: opts.symbol,
      side: side === "LONG" ? "buy" : "sell",
      leverage: opts.leverage,
      productType: opts.productType,
      minOrderableNotional:
        opts.contractSpecs === undefined
          ? undefined
          : Math.max(
              opts.contractSpecs.minTradeUSDT,
              opts.contractSpecs.minQty * market.price,
            ),
    });

    const allocation = accountCapitalDec.times(opts.maxPositionSizePct / 100);
    const rawQty = allocation.div(market.price);
    const sizedQty =
      opts.contractSpecs === undefined
        ? rawQty
        : orderableQty(
            rawQty,
            opts.contractSpecs,
            money(market.price),
            allocation,
          );
    if (toNumber(sizedQty) <= 0) {
      return flowHoldResult(state, "no entry: position size below the minimum");
    }

    yield* adapter.setPositionMode(opts.productType, "one_way");
    yield* adapter.setMarginMode(
      opts.symbol,
      opts.productType,
      opts.marginMode,
    );
    const fill = yield* adapter.placeOrder({
      symbol: opts.symbol,
      side: side === "LONG" ? "buy" : "sell",
      type: "market",
      size: sizedQty,
      price: money(market.price),
      productType: opts.productType,
      marginMode: opts.marginMode,
      leverage: opts.leverage,
    });
    const entryPrice =
      toNumber(fill.filledPrice) > 0
        ? toNumber(fill.filledPrice)
        : market.price;
    const filledQty =
      toNumber(fill.filledQty) > 0
        ? toNumber(fill.filledQty)
        : toNumber(sizedQty);
    const stopPrice =
      side === "LONG"
        ? entryPrice - ATR_STOP_MULT * atr
        : entryPrice + ATR_STOP_MULT * atr;
    const nextState: FlowTradeState = {
      ...freshFlowTradeState(opts, now),
      side,
      entryPrice,
      qty: filledQty,
      entryTime: now,
      stopPrice,
      lastPeak: entryPrice,
      exitAt: now + opts.holdMinutes * 60_000,
      orderId: fill.orderId,
      capital: accountCapital,
      // freshFlowTradeState above reseeds peak from config; restore the
      // persisted high-water mark so opening a position cannot erase it.
      peakCapital: toNumber(peakDec),
      peakCapitalDecimal: peakDec.toString(),
      capitalDecimal: accountCapitalDec.toString(),
      atr,
      stage: "initial",
      entryOfiSign:
        Math.sign(signal.zOfi) !== 0
          ? Math.sign(signal.zOfi)
          : Math.sign(signal.zReturn) || 1,
      lastPrice: entryPrice,
      updatedAt: now,
    };
    yield* repo.saveFlowTradeState(nextState);
    return {
      action: "opened",
      side,
      state: nextState,
      note: `opened ${side} @ ${entryPrice.toFixed(4)} qty ${filledQty} stop ${stopPrice.toFixed(4)} exit ${new Date(nextState.exitAt!).toISOString()}`,
    };
  });
}

interface FlowPositionInput {
  readonly repo: PaperTradingRepositoryService;
  readonly adapter: FuturesExchangeAdapterService;
  readonly killSwitch: KillSwitchService;
  readonly opts: FlowTradeOptions;
  readonly state: FlowTradeState;
  readonly market: FlowMarketData;
  readonly now: number;
}

function flowPositionSide(
  position: FuturesPosition | null,
): FlowTradeSide | null {
  if (position?.side === "long") return "LONG";
  if (position?.side === "short") return "SHORT";
  return null;
}

function guardFlowPosition(
  input: FlowPositionInput,
): Effect.Effect<FlowGateResult, FlowTradeError> {
  return Effect.gen(function* () {
    const { repo, adapter, killSwitch, opts, state, market, now } = input;
    const position = yield* adapter.getPosition(opts.symbol, opts.productType);
    const positionSide = flowPositionSide(position);
    const positionQty = position ? toNumber(position.quantity) : 0;
    if (position !== null && positionSide === state.side && positionQty > 0) {
      return { state };
    }

    const reason = `LIVE POSITION MISMATCH: state ${state.side} but exchange reports ${
      position === null
        ? "no position"
        : `${positionSide ?? "unknown"} qty ${positionQty}`
    }`;
    yield* killSwitch.engage(reason);
    const nextState = {
      ...state,
      killed: true,
      lastPrice: market.price,
      updatedAt: now,
    };
    yield* repo.saveFlowTradeState(nextState);
    return {
      state: nextState,
      earlyResult: flowHoldResult(nextState, `kill switch engaged: ${reason}`),
    };
  });
}

interface FlowTrailingResult {
  readonly stop: number;
  readonly stage: FlowTradeStage;
  readonly extreme: number;
}

function updateFlowTrailing(
  state: FlowTradeState,
  side: FlowTradeSide,
  price: number,
  entryPrice: number,
  atr: number,
): FlowTrailingResult {
  const riskDistance = ATR_STOP_MULT * atr;
  let stop = state.stopPrice!;
  let stage: FlowTradeStage = state.stage ?? "initial";
  let extreme = state.lastPeak ?? entryPrice;
  if (side === "LONG") {
    extreme = Math.max(extreme, price);
    if (extreme - entryPrice >= BREAKEVEN_R * riskDistance) {
      stage = stop === entryPrice ? stage : "breakeven";
      stop = Math.max(stop, entryPrice, extreme - riskDistance);
      if (stop > entryPrice) stage = "trail";
    }
  } else {
    extreme = Math.min(extreme, price);
    if (entryPrice - extreme >= BREAKEVEN_R * riskDistance) {
      stage = stop === entryPrice ? stage : "breakeven";
      stop = Math.min(stop, entryPrice, extreme + riskDistance);
      if (stop < entryPrice) stage = "trail";
    }
  }
  return { stop, stage, extreme };
}

type FlowExitReason = "stop" | "emergency" | "time";

function flowStopTriggered(
  side: FlowTradeSide,
  price: number,
  stop: number,
): boolean {
  return side === "LONG" ? price <= stop : price >= stop;
}

function flowEmergencyTriggered(
  lastCtx: BarContext,
  state: FlowTradeState,
): boolean {
  const ofiSign = Math.sign(lastCtx.ofiRaw);
  const entryOfiSign = state.entryOfiSign ?? 0;
  return (
    Math.abs(lastCtx.zOi) > DEFAULT_EMERGENCY_OI_Z &&
    ofiSign !== 0 &&
    entryOfiSign !== 0 &&
    ofiSign !== entryOfiSign
  );
}

function resolveFlowExit(
  side: FlowTradeSide,
  price: number,
  stop: number,
  lastCtx: BarContext,
  state: FlowTradeState,
  now: number,
): FlowExitReason | null {
  if (flowStopTriggered(side, price, stop)) return "stop";
  if (flowEmergencyTriggered(lastCtx, state)) return "emergency";
  if (now >= (state.exitAt ?? Number.POSITIVE_INFINITY)) return "time";
  return null;
}

/**
 * Retry the LOCAL flow-close commit (never a second venue order) with the
 * same trade id. Every failed attempt logs — silent retries are forbidden.
 */
function recordFlowCloseWithRetries(
  repo: PaperTradingRepositoryService,
  trade: FlowTradeRecord,
  exchange: string,
  symbol: string,
  peakDec: Decimal,
  recoveryId?: string,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = yield* repo
        .recordFlowClose(trade, exchange, symbol, peakDec, recoveryId)
        .pipe(Effect.result);
      if (saved._tag === "Success") return true;
      console.warn(
        `[flow] recordFlowClose ${trade.id} attempt ${attempt + 1} failed: ${
          saved.failure instanceof Error
            ? saved.failure.message
            : String(saved.failure)
        }`,
      );
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    return false;
  });
}

interface FlowRecoveryPayload {
  readonly kind: "close" | "partial";
  readonly trade: FlowTradeRecord;
  readonly heldState?: FlowTradeState;
  readonly peakCapitalDecimal?: string;
}

/**
 * Strict recovery-payload validation (finding 4): decode at the
 * boundary with a schema, then check the semantic invariants. A payload
 * that parses as JSON but lacks required fields/types fails closed as
 * unparseable (recovery row retained, kill switch engaged by the
 * caller) — never booked and deleted.
 */
const flowDecimalText = S.String.check(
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
const flowIsoTimestamp = S.String.check(
  S.makeFilter<string>((value) => !Number.isNaN(Date.parse(value)), {
    message: "must be an ISO timestamp",
  }),
);
const flowNonEmpty = S.String.check(S.isMinLength(1));
const flowNullableFinite = S.NullishOr(S.Finite);

const flowRecoveryTradeSchema = S.Struct({
  id: flowNonEmpty,
  exchange: flowNonEmpty,
  symbol: flowNonEmpty,
  timeframe: flowNonEmpty,
  side: S.String,
  entryPrice: S.Finite,
  exitPrice: S.Finite,
  qty: S.Finite,
  capitalBefore: S.Finite,
  capitalAfter: S.Finite,
  pnl: S.Finite,
  pnlPct: S.Finite,
  exitReason: S.String,
  openedAt: flowIsoTimestamp,
  closedAt: flowIsoTimestamp,
  entryPriceDecimal: S.optional(flowDecimalText),
  exitPriceDecimal: S.optional(flowDecimalText),
  qtyDecimal: S.optional(flowDecimalText),
  capitalBeforeDecimal: S.optional(flowDecimalText),
  capitalAfterDecimal: S.optional(flowDecimalText),
  pnlDecimal: S.optional(flowDecimalText),
  pnlPctDecimal: S.optional(flowDecimalText),
  exitOrderId: S.optional(S.String),
});

const flowRecoveryHeldStateSchema = S.Struct({
  exchange: flowNonEmpty,
  symbol: flowNonEmpty,
  side: S.NullishOr(S.String),
  entryPrice: flowNullableFinite,
  qty: flowNullableFinite,
  entryTime: flowNullableFinite,
  stopPrice: flowNullableFinite,
  lastPeak: flowNullableFinite,
  exitAt: flowNullableFinite,
  orderId: S.NullishOr(S.String),
  capital: S.Finite,
  peakCapital: S.optional(S.Finite),
  peakCapitalDecimal: S.optional(flowDecimalText),
  capitalDecimal: S.optional(flowDecimalText),
  partialFilledQty: S.optional(S.Finite),
  partialPnlDecimal: S.optional(flowDecimalText),
  atr: flowNullableFinite,
  stage: S.NullishOr(S.String),
  entryOfiSign: flowNullableFinite,
  lastPrice: flowNullableFinite,
  killed: S.Boolean,
  updatedAt: S.Finite,
});

const flowRecoverySchema = S.Struct({
  kind: S.Union([S.Literal("close"), S.Literal("partial")]),
  trade: flowRecoveryTradeSchema,
  heldState: S.optional(flowRecoveryHeldStateSchema),
  peakCapitalDecimal: S.optional(flowDecimalText),
});

type FlowRecoveryDecoded = typeof flowRecoverySchema.Type;

/** Fill-day attribution (finding 13): the adapter's fill timestamp
 *  (venue execution time where provided, else fill receipt time) —
 *  never the iteration-start clock, which can sit on the wrong side of
 *  UTC midnight. A missing/invalid timestamp falls back to receipt. */
function flowFillTimestamp(fill: FuturesOrderFill): Date {
  return !Number.isNaN(fill.timestamp.getTime()) ? fill.timestamp : new Date();
}

function flowRecoveryKeyMatches(
  exchange: string,
  symbol: string,
  expectedExchange?: string,
  expectedSymbol?: string,
): boolean {
  if (expectedExchange !== undefined && exchange !== expectedExchange) {
    return false;
  }
  return expectedSymbol === undefined || symbol === expectedSymbol;
}

function validFlowRecoveryTrade(
  t: FlowRecoveryDecoded["trade"],
  expectedExchange?: string,
  expectedSymbol?: string,
): boolean {
  if (t.side !== "LONG" && t.side !== "SHORT") return false;
  if (t.qty <= 0) return false;
  if (
    t.exitReason !== "stop" &&
    t.exitReason !== "emergency" &&
    t.exitReason !== "time"
  ) {
    return false;
  }
  // Binding (#15): the payload must belong to the account that owns the
  // recovery row — a structurally valid trade for another symbol must
  // never book here or flatten this symbol's position.
  return flowRecoveryKeyMatches(
    t.exchange,
    t.symbol,
    expectedExchange,
    expectedSymbol,
  );
}

function usableFlowProtection(value: number | null | undefined): boolean {
  return (
    value !== undefined && value !== null && Number.isFinite(value) && value > 0
  );
}

/**
 * Engine-generated zero stop (review 6309770193 #12/F): a LONG entry at
 * `entryPrice` with ATR15 `atr` gets stop = entry − 1.25×ATR at open
 * (flow-trade entry path), which is ≤ 0 when the ATR exceeds the price
 * and clamps to 0 in the persisted state. Such a zero stop is a real
 * engine state (the time exit still protects the remainder), so replay
 * accepts it ONLY when the derivation recomputes to ≤ 0 for LONG.
 * SHORT entries derive entry + 1.25×ATR > 0, so a zero SHORT stop is
 * never engine-generated and stays rejected, as are null/negative stops.
 */
function engineZeroFlowStop(held: FlowRecoveryDecoded["heldState"]): boolean {
  if (held === undefined || held.stopPrice !== 0) return false;
  if (held.side !== "LONG") return false;
  const entry = held.entryPrice;
  const atr = held.atr;
  return (
    entry !== undefined &&
    entry !== null &&
    Number.isFinite(entry) &&
    entry > 0 &&
    atr !== undefined &&
    atr !== null &&
    Number.isFinite(atr) &&
    atr > 0 &&
    entry - ATR_STOP_MULT * atr <= 0
  );
}

function validFlowRecoveryHeldState(
  decoded: FlowRecoveryDecoded,
  expectedExchange?: string,
  expectedSymbol?: string,
): boolean {
  const t = decoded.trade;
  const held = decoded.heldState;
  if (held === undefined) return false;
  if (held.exchange !== t.exchange || held.symbol !== t.symbol) return false;
  if (
    !flowRecoveryKeyMatches(
      held.exchange,
      held.symbol,
      expectedExchange,
      expectedSymbol,
    )
  ) {
    return false;
  }
  // Review 6309770193 #9/F: a partial recovery must leave a REAL
  // remainder — qty 0 is the "close" path's flat state, never a held
  // partial (booking qty 0 would consume the row while the venue may
  // still hold the remainder, and the next exit would send size 0).
  if (
    held.qty === undefined ||
    held.qty === null ||
    !Number.isFinite(held.qty) ||
    held.qty <= 0
  ) {
    return false;
  }
  if (held.side !== "LONG" && held.side !== "SHORT") return false;
  // Review 6309770193 #10/F: the held side must match the partial
  // trade's side — booking a SHORT snapshot for a LONG partial would
  // consume the row and strand the venue LONG behind a mismatch kill.
  if (held.side !== t.side) return false;
  // Review 6309770193 #11/F: the held entry price anchors the remainder's
  // PnL; a null/nonpositive entry would book the next fill at its exit
  // price and erase the loss. Require a positive finite entry price.
  if (!usableFlowProtection(held.entryPrice)) return false;
  // Held protection (#14): a remaining position needs a usable stop AND
  // exit deadline — a null stop never triggers and a null deadline
  // disables the time exit, stranding the venue position. The sole
  // exception is the engine-generated LONG zero stop above (#12/F).
  return (
    (usableFlowProtection(held.stopPrice) || engineZeroFlowStop(held)) &&
    usableFlowProtection(held.exitAt)
  );
}

function validFlowRecoverySemantics(
  decoded: FlowRecoveryDecoded,
  expectedExchange?: string,
  expectedSymbol?: string,
): boolean {
  if (
    !validFlowRecoveryTrade(decoded.trade, expectedExchange, expectedSymbol)
  ) {
    return false;
  }
  return (
    decoded.kind !== "partial" ||
    validFlowRecoveryHeldState(decoded, expectedExchange, expectedSymbol)
  );
}

function parseFlowRecoveryPayload(
  payload: string,
  expectedExchange?: string,
  expectedSymbol?: string,
): FlowRecoveryPayload | null {
  try {
    const decoded = S.decodeUnknownSync(flowRecoverySchema)(
      JSON.parse(payload) as unknown,
    );
    if (
      !validFlowRecoverySemantics(decoded, expectedExchange, expectedSymbol)
    ) {
      return null;
    }
    const held = decoded.heldState;
    return {
      kind: decoded.kind,
      trade: {
        ...decoded.trade,
        side: decoded.trade.side as FlowTradeRecord["side"],
        exitReason: decoded.trade.exitReason as FlowTradeRecord["exitReason"],
        openedAt: new Date(decoded.trade.openedAt),
        closedAt: new Date(decoded.trade.closedAt),
      },
      heldState:
        held === undefined
          ? undefined
          : {
              ...held,
              side: (held.side ?? null) as FlowTradeState["side"],
              entryPrice: held.entryPrice ?? null,
              qty: held.qty ?? null,
              entryTime: held.entryTime ?? null,
              stopPrice: held.stopPrice ?? null,
              lastPeak: held.lastPeak ?? null,
              exitAt: held.exitAt ?? null,
              orderId: held.orderId ?? null,
              atr: held.atr ?? null,
              stage: (held.stage ?? null) as FlowTradeState["stage"],
              entryOfiSign: held.entryOfiSign ?? null,
              lastPrice: held.lastPrice ?? null,
            },
      peakCapitalDecimal: decoded.peakCapitalDecimal,
    };
  } catch {
    return null;
  }
}

function recordFlowPartialFillWithRetries(
  repo: PaperTradingRepositoryService,
  trade: FlowTradeRecord,
  heldState: FlowTradeState,
  peakDec: Decimal,
  recoveryId?: string,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    if (repo.recordFlowPartialFill === undefined) return false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = yield* repo
        .recordFlowPartialFill(trade, heldState, peakDec, recoveryId)
        .pipe(Effect.result);
      if (saved._tag === "Success") return true;
      console.warn(
        `[flow] recordFlowPartialFill ${trade.id} attempt ${attempt + 1} failed: ${
          saved.failure instanceof Error
            ? saved.failure.message
            : String(saved.failure)
        }`,
      );
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    return false;
  });
}

/**
 * Replay persisted confirmed-close recoveries BEFORE any gate/mismatch
 * logic (finding 8): booking the fill locally is recovery, not new risk,
 * and must not be pre-empted by the position-mismatch kill switch. A
 * recovery that still cannot book stays persisted and fails the iteration
 * closed with its identity in the note.
 */
function recoverFlowConfirmedCloses(
  repo: PaperTradingRepositoryService,
  opts: FlowTradeOptions,
  state: FlowTradeState,
  now: number,
  killSwitch: KillSwitchService,
): Effect.Effect<FlowGateResult, FlowTradeError> {
  return Effect.gen(function* () {
    if (repo.listConfirmedCloseRecoveries === undefined) return { state };
    const recoveries = yield* repo.listConfirmedCloseRecoveries(
      "flow",
      opts.exchange,
      opts.symbol,
    );
    let nextState = state;
    for (const recovery of recoveries) {
      const parsed = parseFlowRecoveryPayload(
        recovery.payload,
        recovery.exchange,
        recovery.symbol,
      );
      if (parsed === null) {
        console.warn(
          `[flow] confirmed-close recovery ${recovery.id} payload is unparseable; failing closed until an operator clears it`,
        );
        // Loud failure (finding 4): a malformed payload latches the kill
        // switch and the row stays for inspection — never booked+deleted.
        yield* killSwitch.engage(
          `flow confirmed-close recovery ${recovery.id} is malformed; manual reconciliation required`,
        );
        return {
          state: nextState,
          earlyResult: flowHoldResult(
            nextState,
            `confirmed-close recovery ${recovery.id} is unparseable — manual reconciliation required`,
          ),
        };
      }
      const peakDec =
        parsed.peakCapitalDecimal !== undefined
          ? money(parsed.peakCapitalDecimal)
          : money(parsed.trade.capitalAfter);
      // Booking deletes the recovery row inside the same transaction
      // (keyed by recovery id): no crash window, no PK collision on replay.
      const booked =
        parsed.kind === "partial" && parsed.heldState !== undefined
          ? yield* recordFlowPartialFillWithRetries(
              repo,
              parsed.trade,
              parsed.heldState,
              peakDec,
              recovery.id,
            )
          : yield* recordFlowCloseWithRetries(
              repo,
              parsed.trade,
              opts.exchange,
              opts.symbol,
              peakDec,
              recovery.id,
            );
      if (!booked) {
        return {
          state: nextState,
          earlyResult: flowHoldResult(
            nextState,
            `confirmed close ${parsed.trade.id} (order ${parsed.trade.exitOrderId ?? "unknown"}) still cannot be booked; recovery ${recovery.id} retained`,
          ),
        };
      }
      nextState =
        (yield* repo.getFlowTradeState(opts.exchange, opts.symbol)) ??
        nextState;
    }
    return { state: { ...nextState, updatedAt: now } };
  });
}

interface FlowPartialArgs {
  readonly input: FlowPositionInput;
  readonly side: FlowTradeSide;
  readonly reason: FlowExitReason;
  readonly filledDec: Decimal;
  readonly fillPnlDec: Decimal;
  readonly priorPartialQtyDec: Decimal;
  readonly priorPartialPnlDec: Decimal;
  readonly entryPriceDec: Decimal;
  readonly exitPriceDec: Decimal;
  readonly exitPrice: number;
  readonly orderId: string;
  readonly remainderDec: Decimal;
  readonly requestedQty: number;
  /** Venue/fill receipt timestamp: the ledger entry and its daily anchor
   *  belong to the FILL's UTC day, not the iteration-start day. */
  readonly fillTimestamp: Date;
}

/** Book one confirmed partial fill as its own dated ledger entry in the
 *  same transaction that reduces tracked qty; on failure retain a
 *  recovery payload and latch the kill switch (never discard evidence). */
function bookFlowPartialFill(
  args: FlowPartialArgs,
): Effect.Effect<FlowTradeIterationResult, FlowTradeError> {
  return Effect.gen(function* () {
    const { input, side, reason, orderId } = args;
    const { repo, opts, now } = input;
    const {
      filledDec,
      fillPnlDec,
      priorPartialQtyDec,
      priorPartialPnlDec,
      entryPriceDec,
      exitPriceDec,
      exitPrice,
      remainderDec,
    } = args;
    // Book THIS fill immediately as its own dated ledger entry (own UTC
    // day, exact Decimal PnL) in the same transaction that reduces the
    // tracked qty. Legacy states carrying an unbooked partialPnlDecimal
    // (pre-ledger partials) fold that PnL into this entry and clear the
    // marker; new partials clear it because the ledger now holds it, so
    // the final close never double-counts.
    const capitalBeforeDec =
      input.state.capitalDecimal !== undefined
        ? money(input.state.capitalDecimal)
        : money(input.state.capital);
    const bookedPnlDec = fillPnlDec.plus(priorPartialPnlDec);
    const capitalAfterDec = capitalBeforeDec.plus(bookedPnlDec);
    const peakDec = Decimal.max(
      input.state.peakCapitalDecimal !== undefined
        ? money(input.state.peakCapitalDecimal)
        : money(input.state.peakCapital ?? toNumber(capitalBeforeDec)),
      capitalAfterDec,
    );
    const cumulativeDec = priorPartialQtyDec.plus(filledDec);
    const held: FlowTradeState = {
      ...input.state,
      qty: toNumber(remainderDec),
      capital: toNumber(capitalAfterDec),
      capitalDecimal: capitalAfterDec.toString(),
      peakCapital: toNumber(peakDec),
      peakCapitalDecimal: peakDec.toString(),
      partialFilledQty: toNumber(cumulativeDec),
      partialPnlDecimal: undefined,
      lastPrice: exitPrice,
      updatedAt: now,
    };
    const partialTrade: FlowTradeRecord = {
      id: `flow-trade-${now}-${Math.random().toString(36).slice(2, 8)}`,
      exchange: opts.exchange,
      symbol: opts.symbol,
      timeframe: opts.timeframe,
      side,
      entryPrice: input.state.entryPrice ?? exitPrice,
      exitPrice,
      qty: toNumber(filledDec),
      capitalBefore: toNumber(capitalBeforeDec),
      capitalAfter: toNumber(capitalAfterDec),
      pnl: toNumber(bookedPnlDec),
      pnlPct: capitalBeforeDec.greaterThan(0)
        ? toNumber(bookedPnlDec.div(capitalBeforeDec).times(100))
        : 0,
      exitReason: reason,
      openedAt: new Date(input.state.entryTime ?? args.fillTimestamp.getTime()),
      // The FILL's UTC day anchors this ledger entry (finding 13), not
      // the iteration-start day: a fill after midnight must land on the
      // new day or the next day's loss read omits it.
      closedAt: args.fillTimestamp,
      entryPriceDecimal: entryPriceDec.toString(),
      exitPriceDecimal: exitPriceDec.toString(),
      qtyDecimal: filledDec.toString(),
      capitalBeforeDecimal: capitalBeforeDec.toString(),
      capitalAfterDecimal: capitalAfterDec.toString(),
      pnlDecimal: bookedPnlDec.toString(),
      pnlPctDecimal: capitalBeforeDec.greaterThan(0)
        ? bookedPnlDec.div(capitalBeforeDec).times(100).toString()
        : "0",
      exitOrderId: orderId,
    };
    const booked = yield* recordFlowPartialFillWithRetries(
      repo,
      partialTrade,
      held,
      peakDec,
    );
    if (!booked) {
      // Fill evidence must not be discarded on a state-save failure:
      // retain it as a recovery payload (like confirmed closes) and
      // latch the kill switch so no further close uses the stale qty.
      const recoveryId = `flow-close:${partialTrade.id}`;
      const payload = JSON.stringify({
        kind: "partial",
        trade: {
          ...partialTrade,
          openedAt: partialTrade.openedAt.toISOString(),
          closedAt: partialTrade.closedAt.toISOString(),
        },
        heldState: held,
        peakCapitalDecimal: peakDec.toString(),
      });
      let recoverySaved = false;
      if (repo.saveConfirmedCloseRecovery !== undefined) {
        const saved = yield* repo
          .saveConfirmedCloseRecovery({
            id: recoveryId,
            engine: "flow",
            exchange: opts.exchange,
            symbol: opts.symbol,
            payload,
            createdAt: new Date(now).toISOString(),
          })
          .pipe(Effect.result);
        recoverySaved = saved._tag === "Success";
      }
      const killReason = `confirmed flow partial fill ${partialTrade.id} (venue order ${orderId}) could not be booked locally; recovery ${recoverySaved ? `saved as ${recoveryId}` : "NOT saved — manual reconciliation required"}`;
      yield* input.killSwitch.engage(killReason);
      // Persist the kill latch against the LAST BOOKED state (finding
      // 14): `held` carries the unbooked post-fill qty/capital, and
      // saving it would persist unreconciled PnL without a ledger row.
      // The proposed values live only in the recovery payload until the
      // booking transaction commits them together.
      const killedState = {
        ...input.state,
        killed: true,
        lastPrice: exitPrice,
        updatedAt: now,
      };
      yield* repo.saveFlowTradeState(killedState).pipe(Effect.ignore);
      return flowHoldResult(
        killedState,
        `KILL SWITCH ENGAGED: ${killReason}; partial fill unbooked`,
      );
    }
    return flowHoldResult(
      held,
      `partial close confirmed for ${side} (${reason}): filled ${filledDec.toString()} of ${args.requestedQty.toString()} @ ${exitPriceDec.toString()} (order ${orderId}); booked as ${partialTrade.id}, remainder ${remainderDec.toString()} still tracked`,
    );
  });
}

function closeFlowPosition(
  input: FlowPositionInput,
  side: FlowTradeSide,
  qty: number,
  price: number,
  reason: FlowExitReason,
): Effect.Effect<FlowTradeIterationResult, FlowTradeError> {
  return Effect.gen(function* () {
    const { repo, adapter, opts, now } = input;
    const close = yield* adapter.closePosition({
      symbol: opts.symbol,
      side: side === "LONG" ? "sell" : "buy",
      productType: opts.productType,
      marginMode: opts.marginMode,
      leverage: opts.leverage,
      size: money(qty),
    });
    // Book ONLY a venue-confirmed full close (PR #490 finding 7). The old
    // code null-checked the fill and then computed PnL from the SIGNAL
    // price, so a LONG entered at 100 closing at a venue 99 was booked at
    // the signal 101 as a profit — and getTodayRealizedPnl fed that fiction
    // to the daily-loss guard. An unconfirmed/partial close is NOT booked:
    // hold with the position still tracked so the next iteration retries
    // the exit instead of forgetting a live venue position.
    const unconfirmed = (
      detail: string,
    ): Effect.Effect<FlowTradeIterationResult, FlowTradeError> =>
      Effect.gen(function* () {
        const held = { ...input.state, lastPrice: price, updatedAt: now };
        yield* repo.saveFlowTradeState(held);
        return flowHoldResult(
          held,
          `close not confirmed for ${side} (${reason}): ${detail}; position NOT booked as closed`,
        );
      });
    if (close === null) {
      return yield* unconfirmed("venue returned no fill");
    }
    if (!close.filledQty.greaterThan(0)) {
      return yield* unconfirmed("venue filled qty 0");
    }
    if (!close.filledPrice.greaterThan(0)) {
      return yield* unconfirmed(
        `venue fill price ${close.filledPrice.toString()} is not positive`,
      );
    }
    const exitPriceDec = close.filledPrice;
    const exitPrice = toNumber(exitPriceDec);
    // Fill-day attribution (finding 13): see flowFillTimestamp.
    const fillTimestamp = flowFillTimestamp(close);
    const entryPrice = input.state.entryPrice ?? exitPrice;
    const entryPriceDec = money(entryPrice);
    const priceDiff =
      side === "LONG"
        ? exitPriceDec.minus(entryPriceDec)
        : entryPriceDec.minus(exitPriceDec);
    // Partial fills are CONFIRMED fills (finding 7): persist the filled
    // quantity + its exact PnL and keep tracking only the remainder, so the
    // next iteration retries the residual instead of re-requesting the full
    // tracked qty the venue already closed part of. (The old code saved the
    // original qty and discarded the fill; the venue then capped retries at
    // the remainder, which Flow rejected again, until a flat venue tripped
    // the mismatch kill switch with neither fill booked.)
    const requestedDec = money(qty);
    const filledDec = Decimal.min(close.filledQty, requestedDec);
    const fillPnlDec = priceDiff.times(filledDec).minus(close.fee);
    const priorPartialQtyDec = money(input.state.partialFilledQty ?? 0);
    const priorPartialPnlDec =
      input.state.partialPnlDecimal !== undefined
        ? money(input.state.partialPnlDecimal)
        : money(0);
    if (close.filledQty.lessThan(requestedDec)) {
      return yield* bookFlowPartialFill({
        input,
        side,
        reason,
        filledDec,
        fillPnlDec,
        priorPartialQtyDec,
        priorPartialPnlDec,
        entryPriceDec,
        exitPriceDec,
        exitPrice,
        orderId: close.orderId,
        remainderDec: requestedDec.minus(filledDec),
        requestedQty: qty,
        fillTimestamp,
      });
    }
    // Full close of the remainder: book THIS fill as its own dated entry.
    // Earlier partials were already booked (and advanced capital) when
    // they filled; only a legacy unbooked partialPnlDecimal folds in here.
    // All ledger amounts stay Decimal end-to-end; numbers are REAL mirrors.
    const pnlDec = priorPartialPnlDec.plus(fillPnlDec);
    const totalQtyDec = requestedDec;
    const capitalBeforeDec =
      input.state.capitalDecimal !== undefined
        ? money(input.state.capitalDecimal)
        : money(input.state.capital);
    const capitalAfterDec = capitalBeforeDec.plus(pnlDec);
    const peakDec = Decimal.max(
      input.state.peakCapitalDecimal !== undefined
        ? money(input.state.peakCapitalDecimal)
        : money(input.state.peakCapital ?? toNumber(capitalBeforeDec)),
      capitalAfterDec,
    );
    const note = `closed ${side} (${reason}) @ ${exitPrice.toFixed(4)} (venue fill, fee ${close.fee.toString()})`;
    // The exit is booked in the ledger, not just forgotten: flow PnL has to be
    // visible to the daily-loss limit and the trade count (state-machines.md
    // RISK-03). The row and the flat state (with capitalAfter + peak) commit
    // in one transaction (PR #490 finding 5).
    const trade: FlowTradeRecord = {
      id: `flow-trade-${now}-${Math.random().toString(36).slice(2, 8)}`,
      exchange: opts.exchange,
      symbol: opts.symbol,
      timeframe: opts.timeframe,
      side,
      entryPrice,
      exitPrice,
      qty: toNumber(totalQtyDec),
      capitalBefore: toNumber(capitalBeforeDec),
      capitalAfter: toNumber(capitalAfterDec),
      pnl: toNumber(pnlDec),
      pnlPct: capitalBeforeDec.greaterThan(0)
        ? toNumber(pnlDec.div(capitalBeforeDec).times(100))
        : 0,
      exitReason: reason,
      openedAt: new Date(input.state.entryTime ?? fillTimestamp.getTime()),
      // Fill's UTC day (finding 13): ledger row and daily anchor both
      // key off closedAt in the booking transaction.
      closedAt: fillTimestamp,
      entryPriceDecimal: entryPriceDec.toString(),
      exitPriceDecimal: exitPriceDec.toString(),
      qtyDecimal: totalQtyDec.toString(),
      capitalBeforeDecimal: capitalBeforeDec.toString(),
      capitalAfterDecimal: capitalAfterDec.toString(),
      pnlDecimal: pnlDec.toString(),
      pnlPctDecimal: capitalBeforeDec.greaterThan(0)
        ? pnlDec.div(capitalBeforeDec).times(100).toString()
        : "0",
      exitOrderId: close.orderId,
    };
    // Finding 8: a venue-confirmed close whose ledger write fails must stay
    // recoverable by order identity — retry the LOCAL commit (never a second
    // venue order), then persist a recovery payload, then kill-switch.
    const recorded = yield* recordFlowCloseWithRetries(
      repo,
      trade,
      opts.exchange,
      opts.symbol,
      peakDec,
    );
    if (!recorded) {
      const recoveryId = `flow-close:${trade.id}`;
      const payload = JSON.stringify({
        kind: "close",
        trade: {
          ...trade,
          openedAt: trade.openedAt.toISOString(),
          closedAt: trade.closedAt.toISOString(),
        },
        peakCapitalDecimal: peakDec.toString(),
      });
      let recoverySaved = false;
      if (repo.saveConfirmedCloseRecovery !== undefined) {
        const saved = yield* repo
          .saveConfirmedCloseRecovery({
            id: recoveryId,
            engine: "flow",
            exchange: opts.exchange,
            symbol: opts.symbol,
            payload,
            createdAt: new Date(now).toISOString(),
          })
          .pipe(Effect.result);
        recoverySaved = saved._tag === "Success";
        if (!recoverySaved) {
          console.warn(
            `[flow] confirmed close ${trade.id} (order ${close.orderId}) commit AND recovery save failed; manual reconciliation required`,
          );
        }
      }
      const killReason = `confirmed flow close ${trade.id} (venue order ${close.orderId}) could not be booked locally; recovery ${recoverySaved ? `saved as ${recoveryId}` : "NOT saved — manual reconciliation required"}`;
      yield* input.killSwitch.engage(killReason);
      const killedState = {
        ...input.state,
        killed: true,
        lastPrice: exitPrice,
        updatedAt: now,
      };
      yield* repo.saveFlowTradeState(killedState).pipe(Effect.ignore);
      return flowHoldResult(
        killedState,
        `KILL SWITCH ENGAGED: ${killReason}; PnL not yet booked`,
      );
    }
    const state = {
      ...freshFlowTradeState(opts, now),
      capital: toNumber(capitalAfterDec),
      capitalDecimal: capitalAfterDec.toString(),
      peakCapital: toNumber(peakDec),
      peakCapitalDecimal: peakDec.toString(),
      lastPrice: exitPrice,
      updatedAt: now,
    };
    return { action: "closed", side, state, note };
  });
}

function manageFlowPosition(
  input: FlowPositionInput,
): Effect.Effect<FlowTradeIterationResult, FlowTradeError> {
  return Effect.gen(function* () {
    const { repo, state, market, now } = input;
    const positionGuard = yield* guardFlowPosition(input);
    if (positionGuard.earlyResult) return positionGuard.earlyResult;
    if (state.side === null) return flowHoldResult(state, "no flow position");

    const side = state.side;
    const entryPrice = state.entryPrice!;
    const qty = state.qty!;
    const atr = state.atr ?? market.lastCtx.atr15;
    const trailing = updateFlowTrailing(
      state,
      side,
      market.price,
      entryPrice,
      atr,
    );
    const exitReason = resolveFlowExit(
      side,
      market.price,
      trailing.stop,
      market.lastCtx,
      state,
      now,
    );
    if (exitReason !== null) {
      return yield* closeFlowPosition(
        input,
        side,
        qty,
        market.price,
        exitReason,
      );
    }

    const nextState = {
      ...state,
      stopPrice: trailing.stop,
      stage: trailing.stage,
      lastPeak: trailing.extreme,
      lastPrice: market.price,
      updatedAt: now,
    };
    yield* repo.saveFlowTradeState(nextState);
    return flowHoldResult(
      nextState,
      `in ${side}: price ${market.price.toFixed(4)} stop ${trailing.stop.toFixed(4)} (${trailing.stage})`,
    );
  });
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * Run one flow-trade iteration for opts.symbol:
 *
 *  1. load persisted state;
 *  2. kill-switch / circuit-breaker gates (engaged → hold, no action);
 *  3. load the latest candles + OI + funding for the symbol from the DB;
 *  4. flat   → enter when the latest flow signal clears the threshold
 *              (size = capital × maxPositionSizePct / price, rounded to the
 *              adapter's step via contract-spec logic when available; stop =
 *              entry ∓ 1.25×ATR15; exitAt = entry + holdMinutes);
 *  5. filled → ATR stop (market close), time exit (market close),
 *              OFI-flip emergency (|z_dOI| > 1.5 ∧ OFI sign flipped → market
 *              close); after +1R trail at 1.25×ATR15;
 *  6. persist state after every iteration.
 */
export function iterateFlowTrade(
  repo: PaperTradingRepositoryService,
  gateway: MarketDataGatewayService,
  adapter: FuturesExchangeAdapterService,
  riskGuard: RiskGuardService,
  killSwitch: KillSwitchService,
  circuitBreaker: CircuitBreakerService,
  opts: FlowTradeOptions,
): Effect.Effect<FlowTradeIterationResult, FlowTradeError, never> {
  return Effect.gen(function* () {
    const now = Date.now();

    const loadedState =
      (yield* repo.getFlowTradeState(opts.exchange, opts.symbol)) ??
      freshFlowTradeState(opts, now);
    // Book any persisted confirmed-close recovery first (finding 8): it is a
    // local ledger repair for an already-confirmed fill, not new risk, and
    // the mismatch guard must not kill-switch over it again.
    const recovered = yield* recoverFlowConfirmedCloses(
      repo,
      opts,
      loadedState,
      now,
      killSwitch,
    );
    if (recovered.earlyResult) return recovered.earlyResult;
    const gate = yield* guardFlowState(
      repo,
      killSwitch,
      circuitBreaker,
      recovered.state,
      now,
    );
    if (gate.earlyResult) return gate.earlyResult;
    const state = gate.state;

    // The live engine reads the same recorded mainnet data as the backtest;
    // the exchange adapter is used only for orders and position checks.
    const marketResult = yield* loadFlowMarketData(repo, gateway, opts, now);
    if (marketResult.market === undefined) {
      return flowHoldResult(state, marketResult.earlyNote ?? "no market data");
    }
    const market = marketResult.market;

    // (c) Flat: enter on a signal that clears the threshold.
    if (state.side === null) {
      return yield* openFlowTrade({
        repo,
        adapter,
        riskGuard,
        opts,
        state,
        market,
        now,
      });
    }

    // (d) In a position: reconcile, trail, and apply the backtest exit order.
    return yield* manageFlowPosition({
      repo,
      adapter,
      killSwitch,
      opts,
      state,
      market,
      now,
    });
  });
}
