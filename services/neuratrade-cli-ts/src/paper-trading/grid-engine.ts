/**
 * Grid-scalp paper-trading engine.
 *
 * Persists state between iterations so the same market-neutral grid can be run
 * as a live shadow (one closed candle at a time) against stored or real-time
 * market data.
 */

import { Effect } from "effect";
import { createHash } from "node:crypto";
import type { Candle } from "../market-data/types.js";
import { makeCausalSymbolStats } from "../scalping/symbol-stats.js";
import {
  MarketDataError,
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../market-data/gateway.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
  type FuturesOrderFill,
  type FuturesPosition,
  type FuturesMarginMode,
  type FuturesProductType,
} from "../exchange/futures-adapter.js";
import { ExchangeError } from "../exchange/adapter.js";
import { Decimal, money, toNumber } from "../utils/money.js";
import {
  RiskGuard,
  type RiskGuardFailure,
  type RiskGuardService,
} from "../risk/guards.js";
import {
  KillSwitch,
  KillSwitchError,
  type KillSwitchService,
} from "../risk/kill-switch.js";
import {
  CircuitBreaker,
  CircuitBreakerError,
  type CircuitBreakerService,
} from "../risk/circuit-breaker.js";
import {
  isGridLedgerWriterBusy,
  PaperTradingRepository,
  PaperTradingRepositoryError,
  type BreakerNotificationPending,
  type ConfirmedCloseRecovery,
  type GridExitRecordResult,
  type PaperTradingRepositoryService,
} from "./repository.js";
import type {
  ContractSizeSpec,
  GridPaperPositionSide,
  GridPaperState,
  GridPaperTrade,
} from "./types.js";
import { orderableQty } from "./types.js";
import { reconcileLivePosition } from "./live-position-reconciliation.js";
import {
  DEFAULT_STRATEGY_MANIFEST,
  fingerprintStrategyManifest,
  type StrategyManifest,
} from "../scalping/real-money-readiness.js";

export interface GridPaperTradingOptions {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly feePct: number;
  readonly slippageBps: number;
  readonly trendFilterPeriod: number;
  readonly initialCapital: number;
  /** Max percentage of capital allocated to a single grid order (default 100). */
  readonly maxPositionPct: number;
  /** If set, stop trading when drawdown exceeds this percent (default 100 = disabled). */
  readonly maxDrawdownPct: number;
  /** Leverage multiplier. 1 = spot-style (no liquidation). */
  readonly leverage: number;
  /** Per-side TAKER fee (percent) for stop / liquidation exits; defaults to feePct. */
  readonly takerExitFeePct?: number;
  /**
   * Funding cost accrued on the open position every 8h held, in percent of
   * notional per interval (signed: positive = longs pay). Default 0 = off.
   */
  readonly fundingRatePct8h?: number;
  /**
   * Maintenance-margin rate (fraction of notional) in the liquidation model.
   * Default 0 keeps the legacy 1/L distance.
   */
  readonly maintenanceMarginRate?: number;
  /** When true, only enter long above the trend SMA and short below it. */
  readonly onlyWithTrend?: boolean;
  /** Target distance as a multiple of the grid step (default 1.0). */
  readonly targetRatio?: number;
  /**
   * Chop gate: when > 0, NEW entries are skipped while the causal ADX(14)
   * of the stored candle history is at or above this threshold. Matches the
   * backtest engine's gate so paper/live runs behave like the validated
   * backtests (bd clever-cabin-24h). 0/undefined disables.
   */
  readonly chopGateAdxThreshold?: number;
  /**
   * When > 0, replay the last N stored candles one per iteration instead of
   * always processing the latest candle. This turns the paper loop into a
   * deterministic shadow walk over historical bars.
   */
  readonly replayBars?: number;
  /** When true, place real orders via the FuturesExchangeAdapter. */
  readonly isLive?: boolean;
  /** Futures product type required for live orders. */
  readonly productType?: FuturesProductType;
  /** Futures margin mode required for live orders. */
  readonly marginMode?: FuturesMarginMode;
  readonly executionEnvironment?:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live";
  /** Exchange contract size constraints (minQty, qtyStep, minTradeUSDT) for
   *  this symbol, populated by the CLI from the selected venue on the live
   *  path and by tests directly. When set, entry sizing rounds the order
   *  qty UP to the size step, raises a sub-minimum qty to minQty, lifts
   *  leverage so the minimum orderable margin fits the allocation cap, and
   *  SKIPS the entry (never placing an unorderable or over-cap order) when
   *  the margin cannot fit even at max leverage. Absent => legacy sizing
   *  (no step rounding). */
  readonly contractSpecs?: ContractSizeSpec;
}

/** Funding interval in ms (perpetual funding settles every 8h). */
const FUNDING_INTERVAL_MS = 8 * 3_600_000;

export interface GridPaperTradingIterationResult {
  readonly action: "opened" | "closed" | "hold";
  readonly side: GridPaperState["side"];
  readonly capital: number;
  readonly peakCapital: number;
  readonly note: string;
}

function sma(
  candles: readonly Candle[],
  i: number,
  period: number,
): number | null {
  if (period < 1) return null;
  if (i < period - 1) return null;
  let sum = 0;
  for (let j = i - period + 1; j <= i; j++) sum += candles[j].close;
  return sum / period;
}

function fillIdentityPart(value: string | Decimal | undefined): string {
  return value === undefined ? "" : value.toString();
}

function entryEvidenceIdentityParts(
  evidence: GridFillEvidence | null,
): readonly string[] {
  if (evidence === null) return ["", "", "", ""];
  return [
    evidence.orderId,
    fillIdentityPart(evidence.clientOid),
    evidence.filledQty.toString(),
    evidence.fee.toString(),
  ];
}

function exitFillIdentityParts(
  fill: FuturesOrderFill | null,
): readonly string[] {
  if (fill === null) return ["", "", "", "", ""];
  return [
    fill.orderId,
    fillIdentityPart(fill.clientOid),
    fill.filledQty.toString(),
    fill.filledPrice.toString(),
    fill.fee.toString(),
  ];
}

/**
 * Stable identity of one logical close fill. It intentionally excludes wall
 * clock time, randomness, and accounting outputs (capitalAfter/PnL):
 * recomputing the same close after a crash must produce the same ledger row
 * id, while a different venue order or market input produces a different one.
 */
function makeGridCloseTradeId(
  input: GridCloseTradeInput,
  openedAt: Date,
  closedAt: Date,
): string {
  const identity = [
    "grid-close-v2",
    // Reset/replay generations get distinct id namespaces: an explicit reset
    // deletes the state row but keeps historical trades, so without this a
    // replayed close recomputed the same id as the previous generation.
    `gen:${input.generation}`,
    input.options.exchange,
    input.options.symbol,
    input.options.timeframe,
    fillIdentityPart(input.options.productType),
    fillIdentityPart(input.options.marginMode),
    input.side,
    input.exitReason,
    openedAt.toISOString(),
    closedAt.toISOString(),
    input.entryPrice.toString(),
    input.exitPrice.toString(),
    input.stateCapital.toString(),
    input.maxPositionPct.toString(),
    input.leverage.toString(),
    fillIdentityPart(input.state.entryFilledQty),
    ...entryEvidenceIdentityParts(input.entryEvidence),
    ...exitFillIdentityParts(input.exitFill),
  ];
  const digest = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
  return `grid-paper-${digest}`;
}

/**
 * Build the post-entry GridPaperState for a live position recorded from the
 * exchange rather than from a place-order fill (reconciliation adoption, or
 * adoption after a lost fill confirmation). Carries the same provenance
 * fields as a normal live entry so readiness-fingerprint checks and exit
 * rules keep working. entryFillSource "adopted" is accepted by the
 * reconciliation as a live-bound state.
 *
 * entryOrderId stays the "adopted" placeholder deliberately: the Bitget and
 * Bybit futures position endpoints do not expose the opening order's id on
 * the position record, so no real exchange order id exists for an adopted
 * position (FuturesPosition carries none). Provenance is auditable via
 * entryFillSource "adopted" + entryOpenedAt + strategyConfigFingerprint;
 * do NOT fabricate a pseudo-order id here — validators keying on
 * non-empty entryOrderId are knowingly satisfied by the placeholder.
 */
function adoptedGridState(
  state: GridPaperState,
  position: FuturesPosition,
  strategyFingerprint: string,
  executionEnvironment:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live",
  now: Date,
): GridPaperState {
  return {
    ...state,
    side: position.side,
    entryPrice: position.entryPrice,
    entryOrderId: "adopted",
    entryClientOid: undefined,
    entryFilledQty: position.quantity,
    entryFee: money(0),
    entryFillSource: "adopted",
    leverage: position.leverage,
    strategyConfigFingerprint: strategyFingerprint,
    cohortId: `grid-${strategyFingerprint.slice(0, 16)}`,
    candidateLockAt: now,
    datasetCutoffAt: now,
    entryOpenedAt: now,
    executionEnvironment,
    updatedAt: now,
  };
}

interface GridOrderSizing {
  readonly size: Decimal;
  readonly leverage: number;
  /** Set when the minimum orderable position cannot fit the allocation cap;
   *  the caller must skip the entry (never place an unorderable order). */
  readonly skipReason?: string;
}

function orderSizeContracts(
  capital: Decimal,
  maxPositionPct: number,
  entryPrice: Decimal,
  options?: {
    readonly leverage: number;
    readonly contractSpecs?: ContractSizeSpec;
  },
): GridOrderSizing {
  if (entryPrice.lessThanOrEqualTo(0)) {
    return { size: money(0), leverage: options?.leverage ?? 1 };
  }
  const allocation = capital.times(maxPositionPct / 100);
  const leverage = options?.leverage ?? 1;
  const spec = options?.contractSpecs;
  if (spec === undefined) {
    // Legacy sizing: allocation / price, no step rounding.
    return { size: Decimal.max(0, allocation.div(entryPrice)), leverage };
  }

  // Contract-aware orderability (live path): round the qty UP to the exchange
  // size step (0.000077 BTC at $64,795 would be unorderable; 0.0001 is not),
  // raise a sub-minimum qty to minQty, and lift leverage so the minimum
  // orderable margin fits the allocation cap, bounded by max leverage.
  const effectiveFloor = Decimal.max(
    money(spec.minTradeUSDT),
    money(spec.minQty).times(entryPrice),
  );
  const qty = orderableQty(
    allocation.div(entryPrice),
    spec,
    entryPrice,
    allocation,
  );
  const notional = qty.times(entryPrice);

  let raisedLeverage = leverage;
  if (notional.lessThan(effectiveFloor)) {
    const allocNum = toNumber(allocation);
    if (allocNum > 0) {
      raisedLeverage = Math.min(
        leverage,
        Math.max(1, Math.ceil(toNumber(effectiveFloor) / allocNum)),
      );
    }
  }

  // Never attempt an unorderable or over-cap order: if the minimum orderable
  // margin cannot fit the allocation cap even after the leverage raise, skip
  // the entry instead of sending an order the exchange will reject.
  const margin = notional.div(raisedLeverage);
  if (margin.greaterThan(allocation)) {
    return {
      size: money(0),
      leverage: raisedLeverage,
      skipReason: `min orderable notional ${notional.toFixed(2)} USDT requires margin ${margin.toFixed(2)} at ${raisedLeverage}x, exceeding the ${toNumber(allocation).toFixed(2)} USDT position cap`,
    };
  }
  return { size: qty, leverage: raisedLeverage };
}

function liquidationPrice(
  side: GridPaperPositionSide,
  entryPrice: Decimal,
  leverage: number,
  mmRate = 0,
): Decimal {
  const l = Math.max(1, leverage);
  if (l <= 1) return money(0);
  // Adverse move to liquidation = initial leverage distance minus the
  // maintenance-margin buffer (floored at 1% so a huge mmRate can never
  // produce a non-liquidating or inverted price).
  const move = Math.max(0.01, 1 / l - mmRate);
  return side === "long"
    ? entryPrice.times(1 - move)
    : entryPrice.times(1 + move);
}

function strategyManifestFor(
  options: GridPaperTradingOptions,
  executionEnvironment:
    | "bitget-demo"
    | "bitget-live"
    | "bybit-demo"
    | "bybit-live",
): StrategyManifest {
  return {
    ...DEFAULT_STRATEGY_MANIFEST,
    exchange: executionEnvironment,
    symbol: options.symbol,
    timeframe: options.timeframe,
    gridStepPct: options.gridStepPct.toString(),
    gridMaxGrids: options.gridMaxGrids.toString(),
    gridPauseAfterLossBars: options.gridPauseAfterLossBars.toString(),
    positionFraction: (options.maxPositionPct / 100).toString(),
    feePct: options.feePct.toString(),
    slippageBps: options.slippageBps.toString(),
    trendFilterPeriod: options.trendFilterPeriod.toString(),
    adxGate: (options.chopGateAdxThreshold ?? 0).toString(),
    targetRatio: (options.targetRatio ?? 1).toString(),
    onlyWithTrend: (options.onlyWithTrend ?? false).toString(),
    leverage: (options.leverage ?? 1).toString(),
    productType: options.productType ?? "USDT-FUTURES",
    // NOTE: capital is intentionally excluded from the persisted fingerprint.
    // The readiness gate compares the persisted strategy_config_fingerprint
    // against the capital-free candidate manifest (strategyManifestFor);
    // including capital here made every fingerprinted fill fail provenance
    // with "candidate fingerprint mismatch". Distinct-capital resume safety
    // is enforced explicitly below via state.initialCapital.
  };
}

function freshGridState(options: GridPaperTradingOptions): GridPaperState {
  return {
    exchange: options.exchange,
    symbol: options.symbol,
    timeframe: options.timeframe,
    initialCapital: options.initialCapital,
    capital: money(options.initialCapital),
    peakCapital: money(options.initialCapital),
    paused: 0,
    side: null,
    entryPrice: money(0),
    gridStepPct: options.gridStepPct,
    gridMaxGrids: options.gridMaxGrids,
    gridPauseAfterLossBars: options.gridPauseAfterLossBars,
    feePct: options.feePct,
    slippageBps: options.slippageBps,
    trendFilterPeriod: options.trendFilterPeriod,
    maxPositionPct: options.maxPositionPct,
    maxDrawdownPct: options.maxDrawdownPct,
    leverage: options.leverage ?? 1,
    killed: false,
    lastTimestamp: null,
    updatedAt: new Date(),
  };
}

function stateConfigMatchesOptions(
  state: GridPaperState,
  options: GridPaperTradingOptions,
): boolean {
  return (
    (state.initialCapital === undefined ||
      state.initialCapital === options.initialCapital) &&
    state.gridStepPct === options.gridStepPct &&
    state.gridMaxGrids === options.gridMaxGrids &&
    state.gridPauseAfterLossBars === options.gridPauseAfterLossBars &&
    state.feePct === options.feePct &&
    state.slippageBps === options.slippageBps &&
    state.trendFilterPeriod === options.trendFilterPeriod &&
    state.maxPositionPct === options.maxPositionPct &&
    state.maxDrawdownPct === options.maxDrawdownPct &&
    state.leverage === (options.leverage ?? 1)
  );
}

function gridProvenanceMismatch(
  state: GridPaperState,
  options: GridPaperTradingOptions,
): string | null {
  if (!options.isLive || state.side === null) return null;
  if (state.entryFillSource !== "live" && state.entryFillSource !== "adopted") {
    return "READINESS PROVENANCE MISMATCH: open state has no live entry source";
  }
  if (state.strategyConfigFingerprint === undefined) {
    return "READINESS PROVENANCE MISMATCH: open state has no strategy fingerprint";
  }
  if (
    state.initialCapital !== undefined &&
    state.initialCapital !== options.initialCapital
  ) {
    return `READINESS PROVENANCE MISMATCH: open state capital ${state.initialCapital} differs from configured ${options.initialCapital}`;
  }
  return null;
}

type GridFillEvidence = Pick<
  FuturesOrderFill,
  "orderId" | "clientOid" | "filledQty" | "fee"
>;

type GridExecutionEnvironment = NonNullable<
  GridPaperTradingOptions["executionEnvironment"]
>;

type GridPaperIterationError =
  | MarketDataError
  | PaperTradingRepositoryError
  | ExchangeError
  | RiskGuardFailure
  | KillSwitchError
  | CircuitBreakerError;

type GridServiceContext =
  | MarketDataGatewayService
  | PaperTradingRepositoryService
  | FuturesExchangeAdapterService
  | RiskGuardService
  | KillSwitchService
  | CircuitBreakerService;

interface GridIterationServices {
  readonly repo: PaperTradingRepositoryService;
  readonly gateway: MarketDataGatewayService;
  readonly adapter: FuturesExchangeAdapterService;
  readonly riskGuard: RiskGuardService;
  readonly killSwitch: KillSwitchService;
  readonly circuitBreaker: CircuitBreakerService;
}

interface GridMarketData {
  readonly candles: readonly Candle[];
  readonly index: number;
  readonly current: Candle;
  readonly trend: number | null;
}

interface GridMarketResolution {
  readonly market?: GridMarketData;
  readonly earlyResult?: GridPaperTradingIterationResult;
}

interface GridStateResolution {
  readonly state: GridPaperState;
  readonly earlyResult?: GridPaperTradingIterationResult;
  readonly reseedNote?: string;
}

interface GridBarInput {
  readonly options: GridPaperTradingOptions;
  readonly state: GridPaperState;
  readonly strategyFingerprint: string;
  readonly executionEnvironment: GridExecutionEnvironment;
  readonly services: GridIterationServices;
  readonly market: GridMarketData;
  readonly note?: string;
  /** Durable reset generation for this ledger key (namespaces close ids). */
  readonly generation: number;
  /**
   * Entries are blocked this iteration: the ordered pending drain left a
   * notification pending (or failed), or the breaker latched after the
   * drain. Block NEW entries only; open positions still reconcile and
   * evaluate exits/stops.
   */
  readonly entriesBlocked?: boolean;
}

interface GridStateOperationResult {
  readonly state: GridPaperState;
  readonly note?: string;
  readonly earlyResult?: GridPaperTradingIterationResult;
  /** OD1: the exit trade+state already committed via recordGridExit —
   *  finalize must not make a second state write the condition of
   *  reporting the booked close. */
  readonly exitBooked?: boolean;
}

interface GridLiveStateInput {
  readonly state: GridPaperState;
  readonly options: GridPaperTradingOptions;
  readonly current: Candle;
  readonly strategyFingerprint: string;
  readonly executionEnvironment: GridExecutionEnvironment;
  readonly services: GridIterationServices;
}

function gridExecutionEnvironment(
  options: GridPaperTradingOptions,
): GridExecutionEnvironment {
  return (
    options.executionEnvironment ??
    (options.isLive
      ? options.exchange === "bybit-futures"
        ? "bybit-live"
        : "bitget-live"
      : options.exchange === "bybit-futures"
        ? "bybit-demo"
        : "bitget-demo")
  );
}

function gridHoldResult(
  state: GridPaperState,
  note: string,
): GridPaperTradingIterationResult {
  return {
    action: "hold",
    side: state.side,
    capital: toNumber(state.capital),
    peakCapital: toNumber(state.peakCapital),
    note,
  };
}

function loadGridServices(): Effect.Effect<
  GridIterationServices,
  never,
  GridServiceContext
> {
  return Effect.gen(function* () {
    return {
      repo: yield* PaperTradingRepository,
      gateway: yield* MarketDataGateway,
      adapter: yield* FuturesExchangeAdapter,
      riskGuard: yield* RiskGuard,
      killSwitch: yield* KillSwitch,
      circuitBreaker: yield* CircuitBreaker,
    };
  });
}

function loadGridState(
  repo: PaperTradingRepositoryService,
  options: GridPaperTradingOptions,
  strategyFingerprint: string,
): Effect.Effect<GridStateResolution, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    let state =
      (yield* repo.getGridState(
        options.exchange,
        options.symbol,
        options.timeframe,
      )) ?? freshGridState(options);

    const provenanceReason = gridProvenanceMismatch(state, options);
    if (provenanceReason !== null) {
      return {
        state,
        earlyResult: gridHoldResult(state, provenanceReason),
      };
    }

    // Flat config drift: heal the config fields but PRESERVE realized
    // capital/peak. A full reseed silently vaporized a realized +0.55% BTC
    // win (50.27 -> 50.00, 2026-09-03): limits come from options, but the
    // balance is the account's and must survive config drift. Only a changed
    // initialCapital (a genuinely different account) reseeds the ledger.
    let flatReseedNote: string | null = null;
    if (state.side === null && !stateConfigMatchesOptions(state, options)) {
      const keepLedger =
        state.initialCapital === undefined ||
        state.initialCapital === options.initialCapital;
      const prevCapital = state.capital;
      const fresh = freshGridState(options);
      state =
        keepLedger === false
          ? fresh
          : {
              ...fresh,
              capital: prevCapital,
              peakCapital: state.peakCapital,
            };
      yield* repo.saveGridState(state);
      flatReseedNote =
        keepLedger === false
          ? "flat reseed on initialCapital change"
          : `flat config drift healed (capital ${toNumber(prevCapital).toFixed(2)} preserved)`;
    }

    if (
      state.side !== null &&
      (state.strategyConfigFingerprint !== strategyFingerprint ||
        (state.initialCapital !== undefined &&
          state.initialCapital !== options.initialCapital))
    ) {
      state = {
        ...state,
        strategyConfigFingerprint: strategyFingerprint,
        maxPositionPct: options.maxPositionPct,
        maxDrawdownPct: options.maxDrawdownPct,
        gridStepPct: options.gridStepPct,
        gridMaxGrids: options.gridMaxGrids,
        gridPauseAfterLossBars: options.gridPauseAfterLossBars,
        updatedAt: new Date(),
      };
      yield* repo.saveGridState(state);
    }

    return { state, reseedNote: flatReseedNote ?? undefined };
  });
}

function gridDrawdownBreached(state: GridPaperState): boolean {
  if (state.maxDrawdownPct >= 100) return false;
  if (!state.peakCapital.greaterThan(0)) return false;
  return state.peakCapital
    .minus(state.capital)
    .div(state.peakCapital)
    .times(100)
    .greaterThanOrEqualTo(state.maxDrawdownPct);
}

/**
 * `killed` is a sticky no-new-risk latch with two causes: a live
 * reconciliation mismatch (unknown exchange state) and the account drawdown
 * limit. It must gate ENTRIES only: it used to return early for any killed
 * state, so an already-open position stopped evaluating its stop/target and
 * was frozen open with capital drifting (state-machines.md RISK-01/02).
 */
function guardKilledGridState(
  state: GridPaperState,
  repo: PaperTradingRepositoryService,
  killSwitch: KillSwitchService,
  isLive: boolean = false,
): Effect.Effect<
  GridStateResolution,
  PaperTradingRepositoryError | KillSwitchError
> {
  return Effect.gen(function* () {
    // OD2 (review 6309269704 outside-diff): the GLOBAL recovery kill
    // switch blocks flat entries independently of state.killed — a
    // retry-booked recovery reloads killed:false while the switch is
    // still latched, and paper mode skips live reconciliation. This
    // guard runs AFTER recovery replay, so booking stays ahead of it.
    // Review 6309770193 #4/E: in LIVE mode this guard must NOT return
    // before reconciliation — a fill whose local state-save failed can
    // leave side:null/killed:false while the venue holds a position
    // under an engaged switch, and reconcileGridLiveState is what
    // adopts that position (its own kill-switch check then blocks
    // entries). Paper mode keeps the early hold (no venue to adopt).
    if (state.side === null && (yield* killSwitch.isEngaged())) {
      if (isLive) return { state };
      return {
        state,
        earlyResult: gridHoldResult(state, "kill switch active"),
      };
    }
    if (!state.killed) return { state };
    if (yield* killSwitch.isEngaged()) {
      if (isLive) return { state };
      return {
        state,
        earlyResult: gridHoldResult(state, "kill switch active"),
      };
    }
    // An open position still runs its exit rules; entries are only reachable
    // from the flat branch, so no new risk can be created here.
    if (state.side !== null) return { state };
    if (gridDrawdownBreached(state)) {
      return {
        state,
        earlyResult: gridHoldResult(
          state,
          `drawdown limit breached (${state.maxDrawdownPct}% from peak ${state.peakCapital.toFixed(2)}) — no new entries`,
        ),
      };
    }
    const reset = { ...state, killed: false, updatedAt: new Date() };
    yield* repo.saveGridState(reset);
    return { state: reset };
  });
}

function requiredGridCandles(options: GridPaperTradingOptions): number {
  const replayBars = options.replayBars ?? 0;
  const adxWarmup = (options.chopGateAdxThreshold ?? 0) > 0 ? 14 * 2 + 2 : 0;
  return replayBars > 0
    ? replayBars + options.trendFilterPeriod + 5
    : Math.max(options.trendFilterPeriod + 1, 2, adxWarmup);
}

function resolveGridMarket(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  candles: readonly Candle[],
): GridMarketResolution {
  const replayBars = options.replayBars ?? 0;
  const minCandles =
    replayBars > 0
      ? Math.min(replayBars, candles.length)
      : Math.max(options.trendFilterPeriod + 1, 2);
  if (candles.length < minCandles) {
    return {
      earlyResult: gridHoldResult(
        state,
        `insufficient candles (${candles.length}/${minCandles})`,
      ),
    };
  }

  const index = resolveGridCandleIndex(state, options, candles);
  if (index === null) {
    return {
      earlyResult: gridHoldResult(state, "no new replay candle"),
    };
  }
  // Replay gap guard: if the fetched window starts past the bar IMMEDIATELY
  // following the persisted cursor, bars between the cursor and this window
  // slid out of the fetch window and were silently skipped by the single-
  // candle resolve. Grid decisions are per-bar, so skipping bars diverges
  // from the validated backtest — hold here (lastTimestamp is unchanged, so
  // a refetch covering the gap resumes cleanly) rather than skip.
  if (
    replayBars > 0 &&
    state.lastTimestamp !== null &&
    index === 0 &&
    candles.length >= 2
  ) {
    const spacing =
      candles[1].timestamp.getTime() - candles[0].timestamp.getTime();
    const cursor = state.lastTimestamp.getTime();
    if (
      spacing > 0 &&
      candles[0].timestamp.getTime() - cursor > spacing * 1.5
    ) {
      return {
        earlyResult: gridHoldResult(
          state,
          `replay gap detected: window starts ${candles[0].timestamp.toISOString()} after cursor ${state.lastTimestamp.toISOString()}; skipped bars would diverge from backtest`,
        ),
      };
    }
  }
  const trend =
    options.trendFilterPeriod >= 1
      ? sma(candles, index, options.trendFilterPeriod)
      : null;
  if (options.trendFilterPeriod >= 1 && trend === null) {
    return {
      earlyResult: gridHoldResult(state, "trend filter not ready"),
    };
  }
  return {
    market: { candles, index, current: candles[index], trend },
  };
}

function resolveGridCandleIndex(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  candles: readonly Candle[],
): number | null {
  const replayBars = options.replayBars ?? 0;
  if (replayBars === 0) return candles.length - 1;
  if (state.lastTimestamp === null) {
    return Math.max(options.trendFilterPeriod, candles.length - replayBars);
  }
  const nextIndex = candles.findIndex(
    (candle) => candle.timestamp.getTime() > state.lastTimestamp!.getTime(),
  );
  return nextIndex === -1 ? null : nextIndex;
}

type GridStateSaveStatus = "saved" | "writer_busy" | "failed";

function saveGridStateWithRetry(
  repo: PaperTradingRepositoryService,
  killSwitch: KillSwitchService,
  state: GridPaperState,
  failReason: string,
): Effect.Effect<GridStateSaveStatus, KillSwitchError> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      // catchDefect folds a die (e.g. a JSON serialization bug inside the
      // repository) into the typed-failure channel so it is retried and, on
      // exhaustion, still engages the kill switch — a defect must never
      // bypass the persistence safety net.
      const saved = yield* repo.saveGridState(state).pipe(
        Effect.catchDefect((defect) =>
          Effect.fail(
            new PaperTradingRepositoryError(
              `saveGridState defect: ${defect instanceof Error ? defect.message : String(defect)}`,
              defect,
            ),
          ),
        ),
        Effect.result,
      );
      if (saved._tag === "Success") return "saved";
      if (isGridLedgerWriterBusy(saved.failure)) {
        yield* Effect.logWarning(
          "[grid] saveGridState deferred: grid ledger writer is busy",
        );
        return "writer_busy";
      }
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    yield* killSwitch.engage(failReason);
    return "failed";
  });
}

/**
 * Re-claim (renew) the grid ledger writer lease right before a venue
 * mutation. The lease acquired at iteration start can lapse while the
 * process stalls (DB lock, GC pause), so submitting an order after losing it
 * would let a second writer own the same ledger concurrently. Residual
 * check-then-act race: the lease can still expire between this check and the
 * venue call. Both legs carry deterministic client order ids, so a retried
 * order is recognizable as the same logical order at the venue, and every
 * local commit re-claims the fence inside its own transaction.
 */
function renewGridWriterFence(
  repo: PaperTradingRepositoryService,
  options: GridPaperTradingOptions,
): Effect.Effect<boolean, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    const claimed = yield* repo
      .acquireGridLedgerWriter(
        options.exchange,
        options.symbol,
        options.timeframe,
      )
      .pipe(Effect.result);
    if (claimed._tag === "Success") return true;
    if (isGridLedgerWriterBusy(claimed.failure)) return false;
    return yield* Effect.fail(claimed.failure);
  });
}

function gridIdentityHash(parts: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 24);
}

/** Deterministic venue client order id for one logical grid entry plan. */
function gridEntryClientOid(
  options: GridPaperTradingOptions,
  generation: number,
  current: Candle,
  side: GridPaperPositionSide,
  entryLevelPrice: Decimal,
  size: Decimal,
): string {
  return `grid-e-${gridIdentityHash([
    `gen:${generation}`,
    options.exchange,
    options.symbol,
    options.timeframe,
    fillIdentityPart(options.productType),
    fillIdentityPart(options.marginMode),
    current.timestamp.toISOString(),
    side,
    entryLevelPrice.toString(),
    size.toString(),
  ])}`;
}

/** Deterministic venue client order id for one logical grid close. */
function gridCloseClientOid(
  options: GridPaperTradingOptions,
  generation: number,
  timestamp: Date,
  side: GridPaperPositionSide,
  exitReason: GridPaperTrade["exitReason"],
  size: Decimal,
): string {
  return `grid-x-${gridIdentityHash([
    `gen:${generation}`,
    options.exchange,
    options.symbol,
    options.timeframe,
    fillIdentityPart(options.productType),
    fillIdentityPart(options.marginMode),
    timestamp.toISOString(),
    side,
    exitReason,
    size.toString(),
  ])}`;
}

type GridEntryJournalPayload = Readonly<{
  kind: "grid-entry-intent" | "grid-entry-recovery";
  clientOid: string;
  side?: GridPaperPositionSide;
  size?: string;
  entryLevelPrice?: string;
  barTimestamp?: string;
  orderReference?: string;
  state: GridStateJson;
}>;

const GRID_ENTRY_ENGINE = "grid-entry";

function gridEntryIntentId(clientOid: string): string {
  return `grid-entry-intent:${clientOid}`;
}

function gridEntryRecoveryId(clientOid: string): string {
  return `grid-entry-recovery:${clientOid}`;
}

/** Persist one entry journal row (write-ahead intent or confirmed-fill
 *  recovery). Journaling is an unfenced insert-if-absent: it never overwrites
 *  ledger state, so it stays available even when the writer fence was lost. */
function journalGridEntry(
  repo: PaperTradingRepositoryService,
  id: string,
  options: GridPaperTradingOptions,
  payload: GridEntryJournalPayload,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    if (repo.saveConfirmedCloseRecovery === undefined) return false;
    const saved = yield* repo
      .saveConfirmedCloseRecovery({
        id,
        engine: GRID_ENTRY_ENGINE,
        exchange: options.exchange,
        symbol: options.symbol,
        payload: JSON.stringify(payload),
        createdAt: new Date().toISOString(),
      })
      .pipe(Effect.result);
    if (saved._tag === "Failure") {
      yield* Effect.logWarning(
        `[grid] failed to journal ${id}: ${saved.failure instanceof Error ? saved.failure.message : String(saved.failure)}`,
      );
      return false;
    }
    return true;
  });
}

function deleteGridEntryJournal(
  repo: PaperTradingRepositoryService,
  id: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (repo.deleteConfirmedCloseRecovery === undefined) return;
    yield* repo.deleteConfirmedCloseRecovery(id).pipe(Effect.result);
  });
}

interface GridEntryJournal {
  readonly kind?: string;
  readonly clientOid?: string;
  readonly state?: GridStateJson;
}

type GridEntryReplayOutcome =
  | { readonly status: "booked" }
  | { readonly status: "consumed" }
  | { readonly status: "skipped" }
  | { readonly status: "busy" }
  | { readonly status: "failure"; readonly note: string };

function parseGridEntryJournal(payload: string): GridEntryJournal | null {
  try {
    return JSON.parse(payload) as GridEntryJournal;
  } catch {
    return null;
  }
}

/** Book one entry journal row. Caller owns the writer fence. */
function replayGridEntryJournal(
  repo: PaperTradingRepositoryService,
  adapter: FuturesExchangeAdapterService,
  options: GridPaperTradingOptions,
  recovery: ConfirmedCloseRecovery,
  journal: GridEntryJournal,
): Effect.Effect<GridEntryReplayOutcome, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    if (journal.state === undefined) {
      return {
        status: "failure" as const,
        note: `grid entry journal ${recovery.id} is unparseable — manual reconciliation required`,
      };
    }
    let recoveredState: GridPaperState;
    try {
      recoveredState = deserializeGridState(journal.state);
    } catch {
      return {
        status: "failure" as const,
        note: `grid entry journal ${recovery.id} carries an unreadable state — manual reconciliation required`,
      };
    }
    if (
      recoveredState.exchange !== options.exchange ||
      recoveredState.symbol !== options.symbol ||
      recoveredState.timeframe !== options.timeframe
    ) {
      yield* Effect.logWarning(
        `[grid] entry journal ${recovery.id} belongs to another ledger key; leaving it for its owner`,
      );
      return { status: "skipped" as const };
    }
    const stored = yield* repo.getGridState(
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    if (stored !== null && stored.side !== null) {
      if (
        journal.clientOid !== undefined &&
        stored.entryClientOid === journal.clientOid
      ) {
        yield* deleteGridEntryJournal(repo, recovery.id);
        return { status: "consumed" as const };
      }
      return {
        status: "failure" as const,
        note: `grid entry journal ${recovery.id} conflicts with an open position on a different entry — manual reconciliation required`,
      };
    }
    const next = yield* journal.kind === "grid-entry-intent"
      ? adoptGridEntryIntent(repo, adapter, options, recovery, stored)
      : bookGridEntryState(repo, recovery, recoveredState);
    if (next.status === "booked") {
      yield* deleteGridEntryJournal(repo, recovery.id);
    }
    return next;
  });
}

/** An intent with no recovery payload: adopt the venue position if one
 *  exists, otherwise drop the intent (the order never filled). */
function adoptGridEntryIntent(
  repo: PaperTradingRepositoryService,
  adapter: FuturesExchangeAdapterService,
  options: GridPaperTradingOptions,
  recovery: ConfirmedCloseRecovery,
  stored: GridPaperState | null,
): Effect.Effect<GridEntryReplayOutcome, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    const productType = options.productType ?? "USDT-FUTURES";
    const position = yield* adapter
      .getPosition(options.symbol, productType)
      .pipe(Effect.result);
    if (position._tag === "Failure") {
      return {
        status: "failure" as const,
        note: `grid entry intent ${recovery.id}: venue position lookup failed (${position.failure.reason})`,
      };
    }
    if (position.success === null) {
      yield* deleteGridEntryJournal(repo, recovery.id);
      return { status: "consumed" as const };
    }
    const executionEnvironment = gridExecutionEnvironment(options);
    const strategyFingerprint = fingerprintStrategyManifest(
      strategyManifestFor(options, executionEnvironment),
    );
    const adopted = adoptedGridState(
      stored ?? freshGridState(options),
      position.success,
      strategyFingerprint,
      executionEnvironment,
      new Date(),
    );
    const saved = yield* repo.saveGridState(adopted).pipe(Effect.result);
    if (saved._tag === "Failure") {
      return saveGridEntryOutcome(recovery.id, saved.failure);
    }
    return { status: "booked" as const };
  });
}

function bookGridEntryState(
  repo: PaperTradingRepositoryService,
  recovery: ConfirmedCloseRecovery,
  state: GridPaperState,
): Effect.Effect<GridEntryReplayOutcome, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    const saved = yield* repo.saveGridState(state).pipe(Effect.result);
    if (saved._tag === "Failure") {
      return saveGridEntryOutcome(recovery.id, saved.failure);
    }
    return { status: "booked" as const };
  });
}

function saveGridEntryOutcome(
  recoveryId: string,
  failure: PaperTradingRepositoryError,
): GridEntryReplayOutcome {
  if (isGridLedgerWriterBusy(failure)) return { status: "busy" };
  return {
    status: "failure",
    note: `grid entry recovery ${recoveryId} could not be booked: ${failure.message}`,
  };
}

/**
 * Replay grid ENTRY journals written by a writer that confirmed a venue entry
 * (or was about to place one) but could not persist the opened state before
 * losing the fence/process. Runs under the freshly claimed writer fence.
 */
function replayGridConfirmedEntryRecoveries(
  repo: PaperTradingRepositoryService,
  adapter: FuturesExchangeAdapterService,
  options: GridPaperTradingOptions,
): Effect.Effect<
  {
    readonly booked: number;
    readonly writerBusy?: boolean;
    readonly failureNote?: string;
  },
  PaperTradingRepositoryError
> {
  return Effect.gen(function* () {
    if (
      repo.listConfirmedCloseRecoveries === undefined ||
      repo.deleteConfirmedCloseRecovery === undefined
    ) {
      return { booked: 0 };
    }
    const recoveries = yield* repo.listConfirmedCloseRecoveries(
      GRID_ENTRY_ENGINE,
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    let booked = 0;
    const parsed = recoveries.map((recovery) => ({
      recovery,
      journal: parseGridEntryJournal(recovery.payload),
    }));
    // Full recovery rows supersede write-ahead intents for the same entry:
    // process them first and drop any intent they cover, so replay books the
    // known opened state instead of adopting a bare venue position.
    const recoveredOids = new Set(
      parsed
        .filter((entry) => entry.journal?.kind === "grid-entry-recovery")
        .map((entry) => entry.journal?.clientOid ?? ""),
    );
    const ordered = [
      ...parsed.filter(
        (entry) => entry.journal?.kind === "grid-entry-recovery",
      ),
      ...parsed.filter(
        (entry) => entry.journal?.kind !== "grid-entry-recovery",
      ),
    ];
    for (const { recovery, journal } of ordered) {
      if (
        journal?.kind === "grid-entry-intent" &&
        journal.clientOid !== undefined &&
        recoveredOids.has(journal.clientOid)
      ) {
        yield* deleteGridEntryJournal(repo, recovery.id);
        continue;
      }
      const outcome =
        journal === null
          ? ({
              status: "failure",
              note: `grid entry journal ${recovery.id} is unparseable — manual reconciliation required`,
            } as const)
          : yield* replayGridEntryJournal(
              repo,
              adapter,
              options,
              recovery,
              journal,
            );
      if (outcome.status === "failure") {
        return { booked, failureNote: outcome.note };
      }
      if (outcome.status === "busy") return { booked, writerBusy: true };
      if (outcome.status === "booked") booked++;
    }
    return { booked };
  });
}

/** Replay entry journals and return the state the iteration must continue
 *  from (reloaded when a journal was just booked). */
function applyGridEntryRecovery(
  repo: PaperTradingRepositoryService,
  adapter: FuturesExchangeAdapterService,
  options: GridPaperTradingOptions,
  killSwitch: KillSwitchService,
  state: GridPaperState,
): Effect.Effect<
  {
    readonly state: GridPaperState;
    readonly earlyResult?: GridPaperTradingIterationResult;
  },
  PaperTradingRepositoryError | KillSwitchError
> {
  return Effect.gen(function* () {
    const entryRecovery = yield* replayGridConfirmedEntryRecoveries(
      repo,
      adapter,
      options,
    );
    if (entryRecovery.writerBusy === true) {
      return {
        state,
        earlyResult: gridHoldResult(
          state,
          "grid ledger writer busy; grid entry journal replay deferred (backoff)",
        ),
      };
    }
    if (entryRecovery.failureNote !== undefined) {
      // An entry journal that cannot be booked leaves a confirmed venue
      // entry unmanaged: latch the kill switch instead of holding silently.
      yield* killSwitch.engage(entryRecovery.failureNote);
      return {
        state,
        earlyResult: gridHoldResult(state, entryRecovery.failureNote),
      };
    }
    if (entryRecovery.booked === 0) return { state };
    const reloaded = yield* repo.getGridState(
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    return { state: reloaded ?? state };
  });
}

function cancelGridRestingOrders(
  adapter: FuturesExchangeAdapterService,
  symbol: string,
  productType: FuturesProductType,
): Effect.Effect<void> {
  if (adapter.cancelOpenOrders === undefined) return Effect.void;
  return adapter.cancelOpenOrders(symbol, productType).pipe(
    Effect.match({
      onSuccess: () => undefined,
      onFailure: () => undefined,
    }),
  );
}

function reconcileGridLiveState(
  input: GridLiveStateInput,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    let state = input.state;
    const {
      options,
      current,
      strategyFingerprint,
      executionEnvironment,
      services,
    } = input;
    const { adapter, repo, killSwitch, circuitBreaker } = services;
    const productType = options.productType ?? "USDT-FUTURES";
    const marginMode = options.marginMode ?? "isolated";
    const reconciliation = reconcileLivePosition(
      state,
      yield* adapter.getPosition(options.symbol, productType),
      {
        productType,
        marginMode,
        leverage: state.leverage,
        entryPrice: state.entryPrice,
      },
    );
    let note: string | undefined;

    if (reconciliation.kind === "adopt") {
      state = adoptedGridState(
        state,
        reconciliation.position,
        strategyFingerprint,
        executionEnvironment,
        current.timestamp,
      );
      const persisted = yield* saveGridStateWithRetry(
        repo,
        killSwitch,
        state,
        "state save failed after position adoption",
      );
      if (persisted === "writer_busy") {
        return {
          state: input.state,
          earlyResult: gridHoldResult(
            input.state,
            "grid ledger writer busy; live position adoption deferred (backoff)",
          ),
        };
      }
      if (persisted === "failed") {
        return {
          state,
          earlyResult: gridHoldResult(
            state,
            "KILL SWITCH ENGAGED: state save failed after position adoption",
          ),
        };
      }
      note = `[LIVE] adopted ${reconciliation.position.side} ${reconciliation.position.quantity.toString()} @ ${reconciliation.position.entryPrice.toString()} (untracked exchange position)`;
    } else if (reconciliation.kind === "unadoptable") {
      const fence = yield* renewGridWriterFence(repo, options);
      if (!fence) {
        return {
          state,
          earlyResult: gridHoldResult(
            state,
            "grid ledger writer busy; untracked-position close deferred (backoff)",
          ),
        };
      }
      const close = yield* adapter
        .closePosition({
          symbol: options.symbol,
          side: reconciliation.position.side === "long" ? "sell" : "buy",
          productType,
          marginMode,
          leverage: state.leverage,
          size: reconciliation.position.quantity,
        })
        .pipe(Effect.result);
      if (close._tag === "Success" && close.success !== null) {
        note = `[LIVE] closed untracked invalid exchange position (${reconciliation.reason})`;
      } else {
        return yield* failGridLiveReconciliation(
          state,
          options,
          current,
          reconciliation.reason,
          adapter,
          repo,
          killSwitch,
        );
      }
    } else if (reconciliation.kind === "mismatch") {
      return yield* failGridLiveReconciliation(
        state,
        options,
        current,
        reconciliation.reason,
        adapter,
        repo,
        killSwitch,
      );
    }

    if (yield* killSwitch.isEngaged()) {
      return {
        state,
        earlyResult: gridHoldResult(
          state,
          `KILL SWITCH ENGAGED: ${yield* killSwitch.getReason()}`,
        ),
      };
    }
    // The breaker halts NEW risk, not exits. Gating an open position on it
    // skipped stop/liquidation evaluation entirely, so a live position the
    // day's loss limit had just flagged was held open with no exit path
    // (state-machines.md RISK-02). Flat is the only state that opens a
    // position, so this still blocks every new entry.
    if (state.side === null && (yield* circuitBreaker.isOpen("grid"))) {
      return {
        state,
        earlyResult: gridHoldResult(
          state,
          `CIRCUIT BREAKER OPEN: ${yield* circuitBreaker.getReason("grid")}`,
        ),
      };
    }
    return { state, note };
  });
}

function failGridLiveReconciliation(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  current: Candle,
  reconciliationReason: string,
  adapter: FuturesExchangeAdapterService,
  repo: PaperTradingRepositoryService,
  killSwitch: KillSwitchService,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    const reason = `LIVE POSITION MISMATCH: ${reconciliationReason}`;
    yield* killSwitch.engage(reason);
    const fence = yield* renewGridWriterFence(repo, options);
    if (!fence) {
      return {
        state,
        earlyResult: gridHoldResult(
          state,
          `${reason}; grid ledger writer busy — resting-order cancel deferred`,
        ),
      };
    }
    yield* cancelGridRestingOrders(
      adapter,
      options.symbol,
      options.productType ?? "USDT-FUTURES",
    );
    const killedState = {
      ...state,
      killed: true,
      lastTimestamp: current.timestamp,
      updatedAt: new Date(),
    };
    yield* repo.saveGridState(killedState);
    return {
      state: killedState,
      earlyResult: gridHoldResult(killedState, reason),
    };
  });
}

export interface GridCloseTradeResult {
  readonly trade: GridPaperTrade;
  readonly capitalAfter: Decimal;
  readonly peakCapital: Decimal;
}

export interface GridCloseTradeInput {
  readonly options: GridPaperTradingOptions;
  readonly state: GridPaperState;
  readonly side: GridPaperPositionSide;
  readonly entryPrice: Decimal;
  readonly exitPrice: Decimal;
  readonly exitReason: GridPaperTrade["exitReason"];
  readonly stateCapital: Decimal;
  readonly peakCapital: Decimal;
  readonly maxPositionPct: number;
  readonly leverage: number;
  readonly openedAt: Date;
  /** Triggering candle timestamp. A confirmed live close uses its fill time. */
  readonly closedAt: Date;
  /** Wall-clock booking instant for day-scoped risk reads (see GridPaperTrade). */
  readonly bookedAt?: Date;
  readonly entryEvidence: GridFillEvidence | null;
  readonly exitFill: FuturesOrderFill | null;
  readonly fee: number;
  readonly stopFee: number;
  readonly fundingCost: Decimal;
  /** Durable reset generation this close is booked under (see
   *  GridPaperState generation namespacing in makeGridCloseTradeId). */
  readonly generation: number;
}

function gridEntryEvidence(state: GridPaperState): GridFillEvidence | null {
  const liveEntry =
    state.entryFillSource === "live" || state.entryFillSource === "adopted";
  if (
    !liveEntry ||
    !state.entryOrderId ||
    !state.entryFilledQty ||
    !state.entryFee
  ) {
    return null;
  }
  return {
    orderId: state.entryOrderId,
    clientOid: state.entryClientOid,
    filledQty: state.entryFilledQty,
    fee: state.entryFee,
  };
}

function gridCloseSize(state: GridPaperState, fallback: Decimal): Decimal {
  const liveEntry =
    state.entryFillSource === "live" || state.entryFillSource === "adopted";
  return liveEntry && state.entryFilledQty?.greaterThan(0) === true
    ? state.entryFilledQty
    : fallback;
}

interface GridCloseAccounting {
  readonly capitalAfter: Decimal;
  readonly pnlPct: Decimal;
  readonly realizedPnlPct: Decimal | undefined;
}

function gridPriceDelta(
  side: GridPaperPositionSide,
  entryPrice: Decimal,
  exitPrice: Decimal,
): Decimal {
  return side === "long"
    ? exitPrice.minus(entryPrice)
    : entryPrice.minus(exitPrice);
}

function liveGridCloseAccounting(
  input: GridCloseTradeInput,
): GridCloseAccounting | null {
  const { side, entryPrice, exitPrice, stateCapital } = input;
  const { entryEvidence, exitFill, fundingCost } = input;
  if (
    entryEvidence === null ||
    exitFill === null ||
    !entryEvidence.filledQty.greaterThan(0) ||
    !exitFill.filledQty.greaterThan(0)
  ) {
    return null;
  }
  const matchedQty = Decimal.min(entryEvidence.filledQty, exitFill.filledQty);
  const fillPnl = gridPriceDelta(side, entryPrice, exitPrice)
    .times(matchedQty)
    .minus(entryEvidence.fee.plus(exitFill.fee));
  // Confirmed-fill bookkeeping is the ledger of record: no allocation-floor
  // clamp. The floor made a real loss beyond the traded allocation vanish
  // (ETH ledger +96.73 vs +8.70 on fills), so a confirmed loss must be able
  // to push capital below it — down to zero, which is honest (clever-cabin-mph).
  const capitalAfter = Decimal.max(
    0,
    stateCapital.plus(fillPnl).plus(fundingCost),
  );
  const pnlPct = stateCapital.greaterThan(0)
    ? capitalAfter.minus(stateCapital).div(stateCapital).times(100)
    : money(0);
  const realizedPnlPct = stateCapital.greaterThan(0)
    ? fillPnl.div(stateCapital).times(100)
    : money(0);
  return { capitalAfter, pnlPct, realizedPnlPct };
}

function simulatedGridCloseAccounting(
  input: GridCloseTradeInput,
): GridCloseAccounting {
  const {
    side,
    entryPrice,
    exitPrice,
    exitReason,
    stateCapital,
    maxPositionPct,
    leverage,
    fee,
    stopFee,
    fundingCost,
  } = input;
  const pricePnl = gridPriceDelta(side, entryPrice, exitPrice).div(entryPrice);
  const roundTripFee = exitReason === "target" ? fee : stopFee;
  const leveragedReturn =
    exitReason === "liquidation"
      ? money(-1)
      : pricePnl.minus(roundTripFee).times(leverage);
  const allocationFloor = stateCapital.times(1 - maxPositionPct / 100);
  const rawCapitalAfter = stateCapital.times(
    money(1).plus(leveragedReturn.times(maxPositionPct / 100)),
  );
  const capitalAfter =
    exitReason === "liquidation"
      ? allocationFloor
      : Decimal.max(allocationFloor, rawCapitalAfter).plus(fundingCost);
  const pnlPct =
    exitReason === "liquidation" ? money(-100) : leveragedReturn.times(100);
  return { capitalAfter, pnlPct, realizedPnlPct: undefined };
}

export function buildGridCloseTrade(
  input: GridCloseTradeInput,
): GridCloseTradeResult {
  const { options, state, side, entryPrice, exitPrice } = input;
  const openedAt = state.entryOpenedAt ?? input.openedAt;
  const liveAccounting = liveGridCloseAccounting(input);
  const closedAt = input.exitFill?.timestamp ?? input.closedAt;
  const accounting = liveAccounting ?? simulatedGridCloseAccounting(input);
  const trade: GridPaperTrade = {
    id: makeGridCloseTradeId(input, openedAt, closedAt),
    exchange: options.exchange,
    symbol: options.symbol,
    timeframe: options.timeframe,
    side,
    entryPrice,
    exitPrice,
    capitalBefore: input.stateCapital,
    capitalAfter: accounting.capitalAfter,
    pnlPct: accounting.pnlPct,
    exitReason: input.exitReason,
    openedAt,
    closedAt,
    bookedAt: input.bookedAt,
    fillSource: liveAccounting !== null ? "live" : "simulated",
    entryOrderId: input.entryEvidence?.orderId,
    entryClientOid: input.entryEvidence?.clientOid,
    exitOrderId: input.exitFill?.orderId,
    exitClientOid: input.exitFill?.clientOid,
    entryFilledQty: input.entryEvidence?.filledQty,
    exitFilledQty: input.exitFill?.filledQty,
    entryFee: input.entryEvidence?.fee,
    exitFee: input.exitFill?.fee,
    realizedPnlPct: accounting.realizedPnlPct,
    strategyConfigFingerprint: state.strategyConfigFingerprint,
    cohortId: state.cohortId,
    candidateLockAt: state.candidateLockAt,
    datasetCutoffAt: state.datasetCutoffAt,
    entryOpenedAt: state.entryOpenedAt,
    executionEnvironment: state.executionEnvironment,
  };
  return {
    trade,
    capitalAfter: accounting.capitalAfter,
    peakCapital: Decimal.max(input.peakCapital, accounting.capitalAfter),
  };
}

interface GridClosePositionInput {
  readonly state: GridPaperState;
  readonly options: GridPaperTradingOptions;
  readonly side: GridPaperPositionSide;
  readonly exitReason: GridPaperTrade["exitReason"];
  readonly theoreticalExitPrice: Decimal;
  readonly closedAt: Date;
  readonly bookedAt?: Date;
  readonly isLive: boolean;
  readonly productType: FuturesProductType;
  readonly marginMode: FuturesMarginMode;
  readonly adapter: FuturesExchangeAdapterService;
  readonly fee: number;
  readonly stopFee: number;
  readonly fundingCost: Decimal;
  readonly generation: number;
}

interface GridEntrySetup {
  readonly side: GridPaperPositionSide;
  readonly entryLevelPrice: Decimal;
  readonly theoreticalEntryPrice: Decimal;
}

function gridFundingCost(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  current: Candle,
): Decimal {
  const ratePct = options.fundingRatePct8h ?? 0;
  if (
    ratePct === 0 ||
    state.side === null ||
    state.entryOpenedAt === undefined
  ) {
    return money(0);
  }
  const intervals = Math.floor(
    (current.timestamp.getTime() - state.entryOpenedAt.getTime()) /
      FUNDING_INTERVAL_MS,
  );
  if (intervals <= 0) return money(0);
  const notional =
    state.entryFilledQty?.greaterThan(0) === true &&
    state.entryPrice.greaterThan(0)
      ? state.entryFilledQty.times(state.entryPrice)
      : state.capital.times(state.maxPositionPct / 100).times(state.leverage);
  return notional
    .times((ratePct / 100) * intervals)
    .times(state.side === "long" ? -1 : 1);
}

function gridChopGateNote(
  candles: readonly Candle[],
  index: number,
  options: GridPaperTradingOptions,
): string | null {
  const threshold = Math.max(0, options.chopGateAdxThreshold ?? 0);
  if (threshold === 0) return null;
  const adx = makeCausalSymbolStats(candles, options.timeframe)(index).adx14;
  return adx >= threshold
    ? `chop gate active (ADX ${adx.toFixed(1)} >= ${threshold})`
    : null;
}

function resolveGridEntry(
  current: Candle,
  trend: number | null,
  mid: Decimal,
  step: Decimal,
  slippageFactor: number,
  options: GridPaperTradingOptions,
): GridEntrySetup | null {
  const buyLevel = mid.minus(step);
  const sellLevel = mid.plus(step);
  const onlyWithTrend = options.onlyWithTrend ?? false;
  const allowLong = !onlyWithTrend || trend === null || current.close > trend;
  const allowShort = !onlyWithTrend || trend === null || current.close < trend;
  if (allowLong && money(current.low).lessThanOrEqualTo(buyLevel)) {
    return {
      side: "long",
      entryLevelPrice: buyLevel,
      theoreticalEntryPrice: buyLevel.times(slippageFactor),
    };
  }
  if (allowShort && money(current.high).greaterThanOrEqualTo(sellLevel)) {
    return {
      side: "short",
      entryLevelPrice: sellLevel,
      theoreticalEntryPrice: sellLevel.div(slippageFactor),
    };
  }
  return null;
}

function closeGridPosition(
  input: GridClosePositionInput,
): Effect.Effect<
  GridCloseTradeResult & { readonly exitPrice: Decimal },
  ExchangeError | PaperTradingRepositoryError | CircuitBreakerError
> {
  return Effect.gen(function* () {
    const {
      state,
      options,
      side,
      exitReason,
      theoreticalExitPrice,
      closedAt,
      bookedAt,
      isLive,
      productType,
      marginMode,
      adapter,
      fee,
      stopFee,
      fundingCost,
      generation,
    } = input;
    let exitPrice = theoreticalExitPrice;
    let exitFill: FuturesOrderFill | null = null;
    if (isLive) {
      // Existing positions close with their persisted fill size. Contract
      // orderability rules apply only when opening a new position.
      const size = orderSizeContracts(
        state.capital,
        state.maxPositionPct,
        state.entryPrice,
      ).size;
      const closeSize = gridCloseSize(state, size);
      if (size.greaterThan(0)) {
        // Stop and liquidation exits are protected-risk closes. Leave the
        // price unset so futures adapters submit a MARKET reduce-only order;
        // passing the theoretical trigger here turns the close into a
        // resting LIMIT order that can partially fill while the position is
        // supposed to be leaving immediately.
        const closePrice =
          exitReason === "target" ? theoreticalExitPrice : undefined;
        const fill = yield* adapter.closePosition({
          symbol: options.symbol,
          side: side === "long" ? "sell" : "buy",
          productType,
          marginMode,
          leverage: state.leverage,
          size: closeSize,
          price: closePrice,
          clientOid: gridCloseClientOid(
            options,
            generation,
            closedAt,
            side,
            exitReason,
            closeSize,
          ),
        });
        if (!fill) {
          return yield* Effect.fail(
            new ExchangeError(`live ${exitReason} close returned no fill`),
          );
        }
        // Fail closed on any fill that does not describe a complete close of
        // the tracked size on the reducing side. Recording a full exit from a
        // partial/over/wrong-side fill would clear the local position while
        // the exchange still holds (or holds more of) the contract — the same
        // guard futures handleFuturesClose applies (clever-cabin-b28).
        const closeSide = side === "long" ? "sell" : "buy";
        if (
          Decimal.max(fill.filledQty, closeSize)
            .minus(Decimal.min(fill.filledQty, closeSize))
            .greaterThan(money("0.00000001"))
        ) {
          return yield* Effect.fail(
            new ExchangeError(
              `live ${exitReason} close fill quantity ${fill.filledQty.toString()} does not match tracked size ${closeSize.toString()}`,
            ),
          );
        }
        if (fill.side !== closeSide) {
          return yield* Effect.fail(
            new ExchangeError(
              `live ${exitReason} close fill side ${fill.side} is not the reducing side ${closeSide}`,
            ),
          );
        }
        if (fill.filledPrice.lessThanOrEqualTo(0)) {
          return yield* Effect.fail(
            new ExchangeError(
              `live ${exitReason} close fill reported a non-positive price ${fill.filledPrice.toString()}`,
            ),
          );
        }
        exitPrice = money(fill.filledPrice);
        exitFill = fill;
      }
    }
    const close = buildGridCloseTrade({
      options,
      state,
      side,
      entryPrice: state.entryPrice,
      exitPrice,
      exitReason,
      stateCapital: state.capital,
      peakCapital: state.peakCapital,
      maxPositionPct: state.maxPositionPct,
      leverage: state.leverage,
      openedAt: state.entryOpenedAt ?? closedAt,
      closedAt,
      bookedAt: input.bookedAt,
      entryEvidence: gridEntryEvidence(state),
      exitFill,
      fee,
      stopFee,
      fundingCost,
      generation,
    });
    // The trade row and the post-exit state are committed together by the
    // caller (recordGridExit); recording the trade here left a window where a
    // crash booked the exit without advancing the state, so the next bar
    // closed the same position again (state-machines.md RISK-04a).
    return { ...close, exitPrice };
  });
}

interface GridEntryInput {
  readonly state: GridPaperState;
  readonly setup: GridEntrySetup;
  readonly options: GridPaperTradingOptions;
  readonly current: Candle;
  readonly isLive: boolean;
  readonly productType: FuturesProductType;
  readonly marginMode: FuturesMarginMode;
  readonly strategyFingerprint: string;
  readonly executionEnvironment: GridExecutionEnvironment;
  readonly todayPnl: Decimal;
  readonly startOfDayCapital: Decimal;
  readonly services: GridIterationServices;
  /** Durable reset generation (namespaces venue client order ids). */
  readonly generation: number;
}

function gridMinimumOrderableNotional(
  options: GridPaperTradingOptions,
  entryPrice: Decimal,
): number | undefined {
  if (options.contractSpecs === undefined) return undefined;
  return toNumber(
    Decimal.max(
      money(options.contractSpecs.minTradeUSDT),
      money(options.contractSpecs.minQty).times(entryPrice),
    ),
  );
}

function gridOpenedState(
  input: GridEntryInput,
  entryPrice: Decimal,
  size: Decimal,
  leverage: number,
  fill: FuturesOrderFill | null,
): GridPaperState {
  const { state, current, strategyFingerprint, executionEnvironment } = input;
  const base = {
    ...state,
    side: input.setup.side,
    entryPrice,
    leverage,
    strategyConfigFingerprint: strategyFingerprint,
    cohortId: `grid-${strategyFingerprint.slice(0, 16)}`,
    candidateLockAt: current.timestamp,
    datasetCutoffAt: current.timestamp,
    entryOpenedAt: fill !== null ? new Date() : current.timestamp,
    executionEnvironment,
    updatedAt: new Date(),
    lastTimestamp: current.timestamp,
  };
  if (fill !== null) {
    return {
      ...base,
      entryOrderId: fill.orderId,
      entryClientOid: fill.clientOid,
      entryFilledQty: fill.filledQty,
      entryFee: fill.fee,
      entryFillSource: "live" as const,
    };
  }
  return {
    ...base,
    entryFilledQty: size,
    entryFee: money(0),
    entryFillSource: "simulated" as const,
  };
}

function gridEntryHold(
  state: GridPaperState,
  note: string,
): GridStateOperationResult {
  return { state, earlyResult: gridHoldResult(state, note) };
}

function executeLiveGridEntry(
  input: GridEntryInput,
  size: Decimal,
  orderLeverage: number,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    const {
      state: originalState,
      setup,
      options,
      current,
      productType,
      marginMode,
      strategyFingerprint,
      executionEnvironment,
      services,
    } = input;
    const { adapter, repo, killSwitch } = services;
    // Revalidate/renew the writer fence immediately before the venue
    // mutations: a stalled process must not submit leverage/order changes
    // after its lease lapsed and another writer took the ledger.
    const fence = yield* renewGridWriterFence(repo, options);
    if (!fence) {
      return gridEntryHold(
        originalState,
        "grid ledger writer busy; live entry deferred before venue order (backoff)",
      );
    }
    const clientOid = gridEntryClientOid(
      options,
      input.generation,
      current,
      setup.side,
      setup.entryLevelPrice,
      size,
    );
    const intentId = gridEntryIntentId(clientOid);
    // Write-ahead intent: journal the entry BEFORE the order leaves the
    // process, so a crash between venue fill and local state write is
    // recoverable (the intent carries the deterministic client order id and
    // a replay verifies the venue position). No journal => no order.
    const intentSaved = yield* journalGridEntry(repo, intentId, options, {
      kind: "grid-entry-intent",
      clientOid,
      side: setup.side,
      size: size.toString(),
      entryLevelPrice: setup.entryLevelPrice.toString(),
      barTimestamp: current.timestamp.toISOString(),
      state: serializeGridState(originalState),
    });
    if (!intentSaved) {
      return yield* Effect.fail(
        new PaperTradingRepositoryError(
          `refusing live grid entry ${clientOid}: write-ahead journal could not be persisted`,
        ),
      );
    }
    yield* adapter.setLeverage(
      options.symbol,
      productType,
      marginMode,
      orderLeverage,
    );
    yield* adapter.setMarginMode(options.symbol, productType, marginMode);
    yield* adapter.setPositionMode(productType, "one_way");
    const placed = yield* adapter
      .placeOrder({
        symbol: options.symbol,
        side: setup.side === "long" ? "buy" : "sell",
        type: "limit",
        size,
        productType,
        marginMode,
        leverage: orderLeverage,
        price: setup.entryLevelPrice,
        clientOid,
      })
      .pipe(Effect.result);
    if (placed._tag === "Failure") {
      const currentPosition = yield* adapter
        .getPosition(options.symbol, productType)
        .pipe(Effect.result);
      if (
        currentPosition._tag === "Success" &&
        currentPosition.success !== null
      ) {
        const state = adoptedGridState(
          originalState,
          currentPosition.success,
          strategyFingerprint,
          executionEnvironment,
          current.timestamp,
        );
        const persisted = yield* saveGridStateWithRetry(
          repo,
          killSwitch,
          state,
          "state save failed after order placement",
        );
        const note = `[LIVE] placed ${setup.side} ${size.toFixed(6)} then adopted ${currentPosition.success.side} ${currentPosition.success.quantity.toString()} @ ${currentPosition.success.entryPrice.toString()} (fill confirmation lost)`;
        if (persisted === "saved") {
          yield* deleteGridEntryJournal(repo, intentId);
          return { state, note };
        }
        const journaled = yield* persistGridEntryRecovery(
          repo,
          options,
          clientOid,
          state,
          "adopted",
        );
        if (journaled) {
          if (persisted === "writer_busy") {
            return gridEntryHold(
              originalState,
              `grid ledger writer busy; adopted live entry ${clientOid} journaled for recovery (backoff)`,
            );
          }
          return gridEntryHold(
            state,
            "KILL SWITCH ENGAGED: state save failed after order placement (entry journaled for recovery)",
          );
        }
        const reason = `confirmed live grid entry ${clientOid} (adopted position) could not be persisted or journaled — manual reconciliation required`;
        yield* killSwitch.engage(reason);
        return yield* Effect.fail(new PaperTradingRepositoryError(reason));
      }
      yield* deleteGridEntryJournal(repo, intentId);
      return yield* Effect.fail(
        new ExchangeError(
          `live ${setup.side} entry failed: ${placed.failure.reason}`,
          placed.failure,
        ),
      );
    }

    const fill = placed.success;
    // Record the EFFECTIVE leverage the adapter set on the exchange, not
    // the requested one: floor-sizing can raise it (yolo-btc 2026-09-03:
    // exchange lev 2 vs recorded 10 froze the account on reconciliation).
    const state = gridOpenedState(
      input,
      money(fill.filledPrice),
      size,
      fill.leverage ?? orderLeverage,
      fill,
    );
    const persisted = yield* saveGridStateWithRetry(
      repo,
      killSwitch,
      state,
      "state save failed after order placement",
    );
    const note = `[LIVE] opened ${setup.side} @ ${state.entryPrice.toFixed(2)} size=${size.toFixed(6)} (leverage=${orderLeverage}x)`;
    if (persisted === "saved") {
      yield* deleteGridEntryJournal(repo, intentId);
      return { state, note };
    }
    // The venue filled but the local state write failed. Returning the
    // pre-order flat state here let a later adoption overwrite the real
    // entry (entryOrderId "adopted", entryFee 0). Journal the full opened
    // state instead; without a durable journal, kill switch + fail loudly.
    const journaled = yield* persistGridEntryRecovery(
      repo,
      options,
      clientOid,
      state,
      fill.orderId,
    );
    if (journaled) {
      if (persisted === "writer_busy") {
        return gridEntryHold(
          originalState,
          `grid ledger writer busy; confirmed live entry ${clientOid} journaled for recovery (backoff)`,
        );
      }
      return gridEntryHold(
        state,
        "KILL SWITCH ENGAGED: state save failed after order placement (entry journaled for recovery)",
      );
    }
    const reason = `confirmed live grid entry ${clientOid} (order ${fill.orderId}) could not be persisted or journaled — manual reconciliation required`;
    yield* killSwitch.engage(reason);
    return yield* Effect.fail(new PaperTradingRepositoryError(reason));
  });
}

/** Journal the full opened state of a confirmed live entry for replay. */
function persistGridEntryRecovery(
  repo: PaperTradingRepositoryService,
  options: GridPaperTradingOptions,
  clientOid: string,
  state: GridPaperState,
  orderReference: string,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    // Supersede the write-ahead intent: the full opened state is now known,
    // so replay must book THIS row rather than adopt the venue position from
    // the intent (which would lose the order id and entry fee).
    yield* deleteGridEntryJournal(repo, gridEntryIntentId(clientOid));
    return yield* journalGridEntry(
      repo,
      gridEntryRecoveryId(clientOid),
      options,
      {
        kind: "grid-entry-recovery",
        clientOid,
        orderReference,
        state: serializeGridState(state),
      },
    );
  });
}

function openGridEntry(
  input: GridEntryInput,
  entryPrice: Decimal,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    const {
      state,
      setup,
      options,
      isLive,
      productType,
      todayPnl,
      startOfDayCapital,
      services,
    } = input;
    const { repo, riskGuard } = services;
    if (isLive) {
      const tradesTodayCount = yield* repo.countTradesForDate(
        new Date(),
        "grid",
      );
      const riskCheck = yield* riskGuard
        .check({
          isLive: true,
          capital: toNumber(state.capital),
          peakCapital: toNumber(state.peakCapital),
          startOfDayCapital: toNumber(startOfDayCapital),
          dailyRealizedPnl: toNumber(todayPnl),
          tradesTodayCount,
          positionValue: toNumber(
            state.capital.times(state.maxPositionPct / 100),
          ),
          symbol: options.symbol,
          side: setup.side === "long" ? "buy" : "sell",
          leverage: state.leverage,
          productType,
          minOrderableNotional: gridMinimumOrderableNotional(
            options,
            entryPrice,
          ),
        })
        .pipe(Effect.result);
      if (riskCheck._tag === "Failure") {
        if (riskCheck.failure._tag === "BloodBridgeError") {
          return yield* Effect.fail(riskCheck.failure);
        }
        return {
          state,
          note: `RISK BLOCKED ${setup.side}: ${riskCheck.failure.violations.join("; ")}`,
        };
      }
    }

    const sized = orderSizeContracts(
      state.capital,
      state.maxPositionPct,
      entryPrice,
      { leverage: state.leverage, contractSpecs: options.contractSpecs },
    );
    if (sized.skipReason !== undefined) {
      return {
        state,
        note: `RISK BLOCKED ${setup.side} (orderability): ${sized.skipReason}`,
      };
    }
    if (sized.size.lessThanOrEqualTo(0)) {
      return { state, note: `RISK BLOCKED ${setup.side}: computed size zero` };
    }
    if (isLive) {
      return yield* executeLiveGridEntry(input, sized.size, sized.leverage);
    }
    const nextState = gridOpenedState(
      input,
      entryPrice,
      sized.size,
      sized.leverage,
      null,
    );
    return {
      state: nextState,
      note: `opened ${setup.side} @ ${nextState.entryPrice.toFixed(2)} size=${sized.size.toFixed(6)} (leverage=${sized.leverage}x)`,
    };
  });
}

interface GridFlatBarInput {
  readonly state: GridPaperState;
  readonly options: GridPaperTradingOptions;
  readonly candles: readonly Candle[];
  readonly index: number;
  readonly current: Candle;
  readonly trend: number | null;
  readonly mid: Decimal;
  readonly step: Decimal;
  readonly slippageFactor: number;
  readonly isLive: boolean;
  readonly productType: FuturesProductType;
  readonly marginMode: FuturesMarginMode;
  readonly strategyFingerprint: string;
  readonly executionEnvironment: GridExecutionEnvironment;
  readonly todayPnl: Decimal;
  readonly startOfDayCapital: Decimal;
  readonly services: GridIterationServices;
  readonly generation: number;
}

function processFlatGridBar(
  input: GridFlatBarInput,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    const {
      state,
      options,
      candles,
      index,
      current,
      trend,
      mid,
      step,
      slippageFactor,
      isLive,
      productType,
      marginMode,
      strategyFingerprint,
      executionEnvironment,
      todayPnl,
      startOfDayCapital,
      services,
      generation,
    } = input;
    const chopNote = gridChopGateNote(candles, index, options);
    if (chopNote !== null) {
      const advancedState = {
        ...state,
        lastTimestamp: current.timestamp,
        updatedAt: new Date(),
      };
      yield* services.repo.saveGridState(advancedState);
      return {
        state: advancedState,
        earlyResult: gridHoldResult(advancedState, chopNote),
      };
    }

    const setup = resolveGridEntry(
      current,
      trend,
      mid,
      step,
      slippageFactor,
      options,
    );
    if (setup === null) return { state };
    return yield* openGridEntry(
      {
        state,
        setup,
        options,
        current,
        isLive,
        productType,
        marginMode,
        strategyFingerprint,
        executionEnvironment,
        todayPnl,
        startOfDayCapital,
        services,
        generation,
      },
      setup.theoreticalEntryPrice,
    );
  });
}

interface GridPositionExit {
  readonly reason: GridPaperTrade["exitReason"];
  readonly theoreticalExitPrice: Decimal;
  readonly killed: boolean;
  readonly paused: number;
}

type GridClosePositionResult =
  | (GridCloseTradeResult & {
      readonly commit: "committed";
      readonly exitPrice: Decimal;
      /** Post-exit state, already committed with the trade row. */
      readonly nextState: GridPaperState;
    })
  | {
      readonly commit: "writer_busy";
      readonly note: string;
    };

type GridClosePosition = (
  side: GridPaperPositionSide,
  exitReason: GridPaperTrade["exitReason"],
  theoreticalExitPrice: Decimal,
  exit: GridPositionExit,
) => Effect.Effect<
  GridClosePositionResult,
  | ExchangeError
  | PaperTradingRepositoryError
  | KillSwitchError
  | CircuitBreakerError
>;

function resolveGridPositionExit(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  current: Candle,
  step: Decimal,
  targetRatio: number,
  slippageFactor: number,
): GridPositionExit | null {
  const { side, entryPrice } = state;
  if (side === null) return null;
  const target =
    side === "long"
      ? entryPrice.plus(step.times(targetRatio))
      : entryPrice.minus(step.times(targetRatio));
  const stop =
    side === "long"
      ? entryPrice.minus(step.times(options.gridMaxGrids))
      : entryPrice.plus(step.times(options.gridMaxGrids));
  const liquidation = liquidationPrice(
    side,
    entryPrice,
    state.leverage,
    options.maintenanceMarginRate ?? 0,
  );
  if (
    side === "long" &&
    liquidation.greaterThan(0) &&
    money(current.low).lessThanOrEqualTo(liquidation)
  ) {
    return {
      reason: "liquidation",
      theoreticalExitPrice: liquidation.div(slippageFactor),
      killed: true,
      paused: 0,
    };
  }
  if (
    side === "short" &&
    liquidation.greaterThan(0) &&
    money(current.high).greaterThanOrEqualTo(liquidation)
  ) {
    return {
      reason: "liquidation",
      theoreticalExitPrice: liquidation.times(slippageFactor),
      killed: true,
      paused: 0,
    };
  }
  if (
    (side === "long" && money(current.high).greaterThanOrEqualTo(target)) ||
    (side === "short" && money(current.low).lessThanOrEqualTo(target))
  ) {
    return {
      reason: "target",
      theoreticalExitPrice: target,
      killed: false,
      paused: 0,
    };
  }
  if (
    (side === "long" && money(current.low).lessThanOrEqualTo(stop)) ||
    (side === "short" && money(current.high).greaterThanOrEqualTo(stop))
  ) {
    return {
      reason: "stop",
      theoreticalExitPrice:
        side === "long" ? stop.div(slippageFactor) : stop.times(slippageFactor),
      killed: false,
      paused: options.gridPauseAfterLossBars,
    };
  }
  return null;
}

function gridStateAfterPositionExit(
  state: GridPaperState,
  current: Candle,
  exit: GridPositionExit,
  close: GridCloseTradeResult & { readonly exitPrice: Decimal },
): GridPaperState {
  const base = {
    ...state,
    side: null,
    entryPrice: money(0),
    capital: close.capitalAfter,
    peakCapital: close.peakCapital,
    paused: exit.paused,
    updatedAt: new Date(),
    lastTimestamp: current.timestamp,
  };
  // OD1: calculate the final drawdown latch BEFORE the exit
  // transaction commits this state, so finalize needs no second write
  // (and cannot un-report a booked close when that write fails).
  const killed = exit.killed || gridDrawdownBreached(base);
  return killed ? { ...base, killed: true } : base;
}

function gridPositionExitNote(
  state: GridPaperState,
  isLive: boolean,
  exit: GridPositionExit,
  close: GridCloseTradeResult & {
    readonly exitPrice: Decimal;
    readonly nextState: GridPaperState;
  },
): string {
  const base =
    exit.reason === "liquidation"
      ? `liquidated ${state.side} @ ${close.exitPrice.toFixed(2)} pnl=-100.000% (leverage=${state.leverage}x)`
      : `${isLive ? "[LIVE] " : ""}closed ${state.side} ${exit.reason} @ ${close.exitPrice.toFixed(2)} pnl=${close.trade.pnlPct.toFixed(3)}%`;
  // OD1: the latch was calculated into nextState before the exit
  // transaction; surface it here (finalize no longer re-derives it).
  return gridDrawdownBreached(close.nextState)
    ? `${base}; kill switch triggered (drawdown limit ${state.maxDrawdownPct}%)`
    : base;
}

function processGridPosition(
  state: GridPaperState,
  options: GridPaperTradingOptions,
  current: Candle,
  step: Decimal,
  slippageFactor: number,
  isLive: boolean,
  closePosition: GridClosePosition,
): Effect.Effect<GridStateOperationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    if (state.side === null) return { state };
    const exit = resolveGridPositionExit(
      state,
      options,
      current,
      step,
      options.targetRatio ?? 1,
      slippageFactor,
    );
    if (exit === null) return { state };
    const close = yield* closePosition(
      state.side,
      exit.reason,
      exit.theoreticalExitPrice,
      exit,
    );
    if (close.commit === "writer_busy") {
      return { state, earlyResult: gridHoldResult(state, close.note) };
    }
    return {
      state: close.nextState,
      note: gridPositionExitNote(state, isLive, exit, close),
      exitBooked: true,
    };
  });
}

interface GridFinalizeInput {
  readonly state: GridPaperState;
  readonly options: GridPaperTradingOptions;
  readonly current: Candle;
  readonly note: string;
  readonly repo: PaperTradingRepositoryService;
  /** OD1: exit already committed trade+state; skip the second upsert. */
  readonly exitBooked?: boolean;
}

function finalizeGridBar(
  input: GridFinalizeInput,
): Effect.Effect<GridPaperTradingIterationResult, PaperTradingRepositoryError> {
  return Effect.gen(function* () {
    let { state, note } = input;
    const { current, repo } = input;
    state = {
      ...state,
      lastTimestamp: current.timestamp,
      updatedAt: new Date(),
    };
    if (gridDrawdownBreached(state)) {
      // Booked exits already carry the latch + note suffix from before
      // their transaction (OD1) — only announce a latch finalized here.
      if (input.exitBooked !== true) {
        note =
          note === "no action"
            ? `kill switch triggered (drawdown limit ${state.maxDrawdownPct}%)`
            : `${note}; kill switch triggered (drawdown limit ${state.maxDrawdownPct}%)`;
      }
      state = { ...state, killed: true };
    }
    // OD1: a booked exit's state committed with the trade row; making
    // this second upsert a condition of reporting it turned booked
    // closes into skipped holds. Bars without a booked exit keep the
    // normal state write.
    if (input.exitBooked !== true) {
      yield* repo.saveGridState(state);
    }
    const closedLike = note.includes("closed") || note.startsWith("liquidated");
    return {
      action:
        state.side === null && closedLike
          ? "closed"
          : state.side !== null && note.includes("opened")
            ? "opened"
            : "hold",
      side: state.side,
      capital: toNumber(state.capital),
      peakCapital: toNumber(state.peakCapital),
      note,
    };
  });
}

/**
 * Replay committed exits whose breaker notification never landed (crash or
 * write failure after recordGridExit's transaction). Runs before any new
 * bar is processed, so a replayed loss trips the halt BEFORE another entry
 * can be taken. Idempotent: the breaker claims each notification id at
 * most once, against its ORIGINAL UTC day (finding 5).
 *
 * A drain failure no longer aborts the iteration (finding 1): the caller
 * captures it and blocks new entries while still evaluating exits for open
 * positions — previously symbol B's iteration died before its stop eval
 * because symbol A's notification could not be delivered, and the CLI then
 * stopped the whole loop with positions unmanaged.
 */
function drainPendingBreakerNotifications(
  repo: PaperTradingRepositoryService,
  circuitBreaker: CircuitBreakerService,
): Effect.Effect<
  boolean,
  PaperTradingRepositoryError | CircuitBreakerError,
  never
> {
  return Effect.gen(function* () {
    // FIFO by insertion (rowid order from the repository): stop at the
    // first failure so a later notification can never apply ahead of an
    // earlier pending one. Returns true when entries must block (a row
    // remains pending or the drain failed partway).
    // Pool-scoped queue (review 6311517190 #7): Grid sees only its own
    // rows, and never an anchor-pending Ladder row (placeholder zero
    // capital) — those stay for Ladder to resolve with its verified
    // opening balance; neither delivered nor deleted here.
    const pending = yield* repo.listPendingBreakerNotifications("grid");
    for (const notification of pending) {
      if (notification.anchorPending === true) continue;
      const applied = yield* circuitBreaker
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
          `[grid] breaker drain stopped at ${notification.id}: ${
            applied.failure instanceof Error
              ? applied.failure.message
              : String(applied.failure)
          }; notification retained`,
        );
        return true;
      }
      const deleted = yield* repo
        .deleteBreakerNotification(notification.id)
        .pipe(Effect.result);
      if (deleted._tag === "Failure") {
        yield* Effect.logWarning(
          `[grid] breaker notification ${notification.id} applied but cleanup failed; retained for next drain (idempotent claim prevents double-count)`,
        );
        return true;
      }
    }
    return false;
  });
}

/** Deliver a just-committed notification ONLY when it is still at the
 *  head of the CURRENT pending queue (re-read at delivery time, finding
 *  5): a concurrent run may have committed an earlier close while this
 *  iteration was mid-bar, and the stale iteration-start drain result
 *  must not let this close apply ahead of it. An empty queue means
 *  another run already drained (and applied) this row — delivering
 *  again is skipped. A cleanup failure after a successful apply
 *  retains the row and still returns the booked close (the applied-id
 *  claim makes retry a no-op). */
function deliverGridNotificationIfQueueEmpty(
  repo: PaperTradingRepositoryService,
  circuitBreaker: CircuitBreakerService,
  notification: BreakerNotificationPending,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const pending = yield* repo
      .listPendingBreakerNotifications("grid")
      .pipe(Effect.result);
    if (pending._tag === "Failure") {
      yield* Effect.logWarning(
        `[grid] breaker delivery for ${notification.id} deferred: pending queue re-read failed (commit order preserved)`,
      );
      return;
    }
    if (pending.success[0]?.id !== notification.id) {
      yield* Effect.logWarning(
        `[grid] breaker delivery for ${notification.id} deferred behind earlier pending notifications (commit order preserved)`,
      );
      return;
    }
    const delivered = yield* circuitBreaker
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
        `[grid] breaker delivery for ${notification.id} failed; pending notification retained for next drain`,
      );
      return;
    }
    const deleted = yield* repo
      .deleteBreakerNotification(notification.id)
      .pipe(Effect.result);
    if (deleted._tag === "Failure") {
      yield* Effect.logWarning(
        `[grid] breaker notification ${notification.id} applied but cleanup failed; retained for next drain`,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Confirmed-exit recovery (finding 2): a venue-confirmed close whose local
// commit failed must be retryable/bookable without a second venue order.
// ---------------------------------------------------------------------------

interface GridTradeJson {
  readonly id: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: GridPaperTrade["side"];
  readonly entryPrice: string;
  readonly exitPrice: string;
  readonly capitalBefore: string;
  readonly capitalAfter: string;
  readonly pnlPct: string;
  readonly exitReason: GridPaperTrade["exitReason"];
  readonly openedAt: string;
  readonly closedAt: string;
  readonly bookedAt?: string;
  readonly fillSource?: string;
  readonly entryOrderId?: string;
  readonly entryClientOid?: string;
  readonly exitOrderId?: string;
  readonly exitClientOid?: string;
  readonly entryFilledQty?: string;
  readonly exitFilledQty?: string;
  readonly entryFee?: string;
  readonly exitFee?: string;
  readonly realizedPnlPct?: string;
  readonly strategyConfigFingerprint?: string;
  readonly cohortId?: string;
  readonly candidateLockAt?: string;
  readonly datasetCutoffAt?: string;
  readonly entryOpenedAt?: string;
  readonly executionEnvironment?: string;
}

interface GridStateJson {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly initialCapital?: number;
  readonly capital: string;
  readonly peakCapital: string;
  readonly paused: number;
  readonly side: GridPaperState["side"];
  readonly entryPrice: string;
  readonly entryOrderId?: string;
  readonly entryClientOid?: string;
  readonly entryFilledQty?: string;
  readonly entryFee?: string;
  readonly entryFillSource?: string;
  readonly strategyConfigFingerprint?: string;
  readonly cohortId?: string;
  readonly candidateLockAt?: string;
  readonly datasetCutoffAt?: string;
  readonly entryOpenedAt?: string;
  readonly executionEnvironment?: string;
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
  readonly lastTimestamp: string | null;
  readonly updatedAt: string;
}

function serializeGridTrade(trade: GridPaperTrade): GridTradeJson {
  const dec = (v: Decimal | undefined): string | undefined => v?.toString();
  const date = (v: Date | undefined): string | undefined => v?.toISOString();
  return {
    id: trade.id,
    exchange: trade.exchange,
    symbol: trade.symbol,
    timeframe: trade.timeframe,
    side: trade.side,
    entryPrice: trade.entryPrice.toString(),
    exitPrice: trade.exitPrice.toString(),
    capitalBefore: trade.capitalBefore.toString(),
    capitalAfter: trade.capitalAfter.toString(),
    pnlPct: trade.pnlPct.toString(),
    exitReason: trade.exitReason,
    openedAt: trade.openedAt.toISOString(),
    closedAt: trade.closedAt.toISOString(),
    bookedAt: trade.bookedAt?.toISOString(),
    fillSource: trade.fillSource,
    entryOrderId: trade.entryOrderId,
    entryClientOid: trade.entryClientOid,
    exitOrderId: trade.exitOrderId,
    exitClientOid: trade.exitClientOid,
    entryFilledQty: dec(trade.entryFilledQty),
    exitFilledQty: dec(trade.exitFilledQty),
    entryFee: dec(trade.entryFee),
    exitFee: dec(trade.exitFee),
    realizedPnlPct: dec(trade.realizedPnlPct),
    strategyConfigFingerprint: trade.strategyConfigFingerprint,
    cohortId: trade.cohortId,
    candidateLockAt: date(trade.candidateLockAt),
    datasetCutoffAt: date(trade.datasetCutoffAt),
    entryOpenedAt: date(trade.entryOpenedAt),
    executionEnvironment: trade.executionEnvironment,
  };
}

function serializeGridState(state: GridPaperState): GridStateJson {
  const dec = (v: Decimal | undefined): string | undefined => v?.toString();
  const date = (v: Date | undefined): string | undefined => v?.toISOString();
  return {
    exchange: state.exchange,
    symbol: state.symbol,
    timeframe: state.timeframe,
    initialCapital: state.initialCapital,
    capital: state.capital.toString(),
    peakCapital: state.peakCapital.toString(),
    paused: state.paused,
    side: state.side,
    entryPrice: state.entryPrice.toString(),
    entryOrderId: state.entryOrderId,
    entryClientOid: state.entryClientOid,
    entryFilledQty: dec(state.entryFilledQty),
    entryFee: dec(state.entryFee),
    entryFillSource: state.entryFillSource,
    strategyConfigFingerprint: state.strategyConfigFingerprint,
    cohortId: state.cohortId,
    candidateLockAt: date(state.candidateLockAt),
    datasetCutoffAt: date(state.datasetCutoffAt),
    entryOpenedAt: date(state.entryOpenedAt),
    executionEnvironment: state.executionEnvironment,
    gridStepPct: state.gridStepPct,
    gridMaxGrids: state.gridMaxGrids,
    gridPauseAfterLossBars: state.gridPauseAfterLossBars,
    feePct: state.feePct,
    slippageBps: state.slippageBps,
    trendFilterPeriod: state.trendFilterPeriod,
    maxPositionPct: state.maxPositionPct,
    maxDrawdownPct: state.maxDrawdownPct,
    maxDailyLossPct: state.maxDailyLossPct,
    leverage: state.leverage,
    killed: state.killed,
    lastTimestamp: state.lastTimestamp?.toISOString() ?? null,
    updatedAt: state.updatedAt.toISOString(),
  };
}

function deserializeGridTrade(json: GridTradeJson): GridPaperTrade {
  const dec = (v: string | undefined): Decimal | undefined =>
    v === undefined ? undefined : money(v);
  const date = (v: string | undefined): Date | undefined =>
    v === undefined ? undefined : new Date(v);
  return {
    id: json.id,
    exchange: json.exchange,
    symbol: json.symbol,
    timeframe: json.timeframe,
    side: json.side,
    entryPrice: money(json.entryPrice),
    exitPrice: money(json.exitPrice),
    capitalBefore: money(json.capitalBefore),
    capitalAfter: money(json.capitalAfter),
    pnlPct: money(json.pnlPct),
    exitReason: json.exitReason,
    openedAt: new Date(json.openedAt),
    closedAt: new Date(json.closedAt),
    bookedAt: date(json.bookedAt),
    fillSource: json.fillSource as GridPaperTrade["fillSource"],
    entryOrderId: json.entryOrderId,
    entryClientOid: json.entryClientOid,
    exitOrderId: json.exitOrderId,
    exitClientOid: json.exitClientOid,
    entryFilledQty: dec(json.entryFilledQty),
    exitFilledQty: dec(json.exitFilledQty),
    entryFee: dec(json.entryFee),
    exitFee: dec(json.exitFee),
    realizedPnlPct: dec(json.realizedPnlPct),
    strategyConfigFingerprint: json.strategyConfigFingerprint,
    cohortId: json.cohortId,
    candidateLockAt: date(json.candidateLockAt),
    datasetCutoffAt: date(json.datasetCutoffAt),
    entryOpenedAt: date(json.entryOpenedAt),
    executionEnvironment:
      json.executionEnvironment as GridPaperTrade["executionEnvironment"],
  };
}

function deserializeGridState(json: GridStateJson): GridPaperState {
  const dec = (v: string | undefined): Decimal | undefined =>
    v === undefined ? undefined : money(v);
  const date = (v: string | undefined): Date | undefined =>
    v === undefined ? undefined : new Date(v);
  return {
    exchange: json.exchange,
    symbol: json.symbol,
    timeframe: json.timeframe,
    initialCapital: json.initialCapital,
    capital: money(json.capital),
    peakCapital: money(json.peakCapital),
    paused: json.paused,
    side: json.side,
    entryPrice: money(json.entryPrice),
    entryOrderId: json.entryOrderId,
    entryClientOid: json.entryClientOid,
    entryFilledQty: dec(json.entryFilledQty),
    entryFee: dec(json.entryFee),
    entryFillSource: json.entryFillSource as GridPaperState["entryFillSource"],
    strategyConfigFingerprint: json.strategyConfigFingerprint,
    cohortId: json.cohortId,
    candidateLockAt: date(json.candidateLockAt),
    datasetCutoffAt: date(json.datasetCutoffAt),
    entryOpenedAt: date(json.entryOpenedAt),
    executionEnvironment:
      json.executionEnvironment as GridPaperState["executionEnvironment"],
    gridStepPct: json.gridStepPct,
    gridMaxGrids: json.gridMaxGrids,
    gridPauseAfterLossBars: json.gridPauseAfterLossBars,
    feePct: json.feePct,
    slippageBps: json.slippageBps,
    trendFilterPeriod: json.trendFilterPeriod,
    maxPositionPct: json.maxPositionPct,
    maxDrawdownPct: json.maxDrawdownPct,
    maxDailyLossPct: json.maxDailyLossPct,
    leverage: json.leverage,
    killed: json.killed,
    lastTimestamp:
      json.lastTimestamp === null ? null : new Date(json.lastTimestamp),
    updatedAt: new Date(json.updatedAt),
  };
}

/**
 * Commit a confirmed grid exit locally, retrying the SAME trade+state (never
 * a second venue order). Lease contention is not retried as a booking failure:
 * the owning writer is the backoff signal and the next iteration/replay owns
 * the repair.
 */
type GridExitCommitResult =
  | {
      readonly status: "committed";
      readonly result: GridExitRecordResult;
    }
  | { readonly status: "writer_busy" }
  | { readonly status: "failed" };

function recordGridExitWithRetries(
  repo: PaperTradingRepositoryService,
  trade: GridPaperTrade,
  nextState: GridPaperState,
  recoveryId?: string,
): Effect.Effect<GridExitCommitResult, never> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = yield* repo
        .recordGridExit(trade, nextState, recoveryId)
        .pipe(Effect.result);
      if (saved._tag === "Success") {
        return { status: "committed", result: saved.success };
      }
      if (isGridLedgerWriterBusy(saved.failure)) {
        yield* Effect.logWarning(
          `[grid] recordGridExit ${trade.id} deferred: grid ledger writer is busy`,
        );
        return { status: "writer_busy" };
      }
      yield* Effect.logWarning(
        `[grid] recordGridExit ${trade.id} attempt ${attempt + 1} failed: ${
          saved.failure instanceof Error
            ? saved.failure.message
            : String(saved.failure)
        }`,
      );
      if (attempt < 2) yield* Effect.sleep(200 * (attempt + 1));
    }
    return { status: "failed" };
  });
}

/**
 * Replay persisted confirmed-exit recoveries before live reconciliation
 * (finding 2): booking the fill is a local ledger repair, and the mismatch
 * guard must not kill-switch over a venue-flat/local-open state that a
 * retained recovery explains. Returns the failure note to hold on, if any.
 */
function replayGridConfirmedExitRecoveries(
  repo: PaperTradingRepositoryService,
  options: GridPaperTradingOptions,
  killSwitch: KillSwitchService,
): Effect.Effect<
  {
    readonly failureNote?: string;
    readonly booked: number;
    readonly writerBusy?: boolean;
  },
  PaperTradingRepositoryError | KillSwitchError,
  never
> {
  return Effect.gen(function* () {
    if (repo.listConfirmedCloseRecoveries === undefined) return { booked: 0 };
    const recoveries = yield* repo.listConfirmedCloseRecoveries(
      "grid",
      options.exchange,
      options.symbol,
      options.timeframe,
    );
    let bookedCount = 0;
    for (const recovery of recoveries) {
      let parsed: {
        trade: GridPaperTrade;
        state: GridPaperState;
      } | null = null;
      try {
        const raw = JSON.parse(recovery.payload) as {
          trade: GridTradeJson;
          state: GridStateJson;
        };
        parsed = {
          trade: deserializeGridTrade(raw.trade),
          state: deserializeGridState(raw.state),
        };
      } catch {
        parsed = null;
      }
      if (parsed === null) {
        yield* Effect.logWarning(
          `[grid] confirmed-exit recovery ${recovery.id} is unparseable; failing closed`,
        );
        return {
          booked: 0,
          failureNote: `confirmed-exit recovery ${recovery.id} is unparseable — manual reconciliation required`,
        };
      }
      // Timeframe ownership (finding 9): a recovery stored by a different
      // timeframe engine on the same symbol must never write its snapshot
      // into this engine's state row. The listing already filters by
      // timeframe; this guards fakes/legacy listings that ignore it.
      if (
        parsed.trade.timeframe !== options.timeframe ||
        parsed.state.timeframe !== options.timeframe
      ) {
        yield* Effect.logWarning(
          `[grid] confirmed-exit recovery ${recovery.id} belongs to timeframe ${parsed.trade.timeframe}/${parsed.state.timeframe}, not ${options.timeframe}; leaving it for its owner`,
        );
        continue;
      }
      // The recovery row is deleted inside the booking transaction
      // (keyed by recovery id), so a crash cannot leave a booked close
      // whose recovery replays into a PK collision.
      const committed = yield* recordGridExitWithRetries(
        repo,
        parsed.trade,
        parsed.state,
        recovery.id,
      );
      if (committed.status === "writer_busy") {
        return { booked: bookedCount, writerBusy: true };
      }
      if (committed.status === "failed") {
        yield* killSwitch.engage(
          `confirmed grid exit ${parsed.trade.id} (order ${parsed.trade.exitOrderId ?? "unknown"}) still cannot be booked; recovery ${recovery.id} retained`,
        );
        return {
          booked: 0,
          failureNote: `confirmed grid exit ${parsed.trade.id} (order ${parsed.trade.exitOrderId ?? "unknown"}) still cannot be booked; recovery ${recovery.id} retained — kill switch engaged`,
        };
      }
      yield* Effect.logWarning(
        `[grid] booked recovered confirmed exit ${parsed.trade.id} from ${recovery.id} without a venue order`,
      );
      bookedCount++;
    }
    return { booked: bookedCount };
  });
}

export function runGridPaperTradingIteration(
  options: GridPaperTradingOptions,
): Effect.Effect<
  GridPaperTradingIterationResult,
  | MarketDataError
  | PaperTradingRepositoryError
  | ExchangeError
  | RiskGuardFailure
  | KillSwitchError
  | CircuitBreakerError,
  | MarketDataGatewayService
  | PaperTradingRepositoryService
  | FuturesExchangeAdapterService
  | RiskGuardService
  | KillSwitchService
  | CircuitBreakerService
> {
  return Effect.gen(function* () {
    const services = yield* loadGridServices();
    const { repo, gateway, killSwitch, circuitBreaker } = services;
    yield* repo.ensureTables();
    const writerClaim = yield* repo
      .acquireGridLedgerWriter(
        options.exchange,
        options.symbol,
        options.timeframe,
      )
      .pipe(Effect.result);
    if (writerClaim._tag === "Failure") {
      if (!isGridLedgerWriterBusy(writerClaim.failure)) {
        return yield* Effect.fail(writerClaim.failure);
      }
      const storedState = yield* repo
        .getGridState(options.exchange, options.symbol, options.timeframe)
        .pipe(Effect.orElseSucceed(() => null));
      const state = storedState ?? freshGridState(options);
      yield* Effect.logWarning(
        `[grid] writer fence for ${options.exchange}:${options.symbol}:${options.timeframe} is owned by another writer; iteration skipped`,
      );
      return gridHoldResult(
        state,
        "grid ledger writer busy; iteration skipped (backoff)",
      );
    }
    const executionEnvironment = gridExecutionEnvironment(options);
    const strategyFingerprint = fingerprintStrategyManifest(
      strategyManifestFor(options, executionEnvironment),
    );
    const loadedState = yield* loadGridState(
      repo,
      options,
      strategyFingerprint,
    );
    if (loadedState.earlyResult) return loadedState.earlyResult;
    // Entry journals (write-ahead intent, or a confirmed fill whose state
    // write failed) are booked under the fence before anything reads the
    // ledger state: a local flat state with a confirmed venue entry must
    // never be treated as flat.
    const entryRecovered = yield* applyGridEntryRecovery(
      repo,
      services.adapter,
      options,
      killSwitch,
      loadedState.state,
    );
    if (entryRecovered.earlyResult) return entryRecovered.earlyResult;
    const stateAfterEntryRecovery = entryRecovered.state;
    // Finding 2: book any retained confirmed-exit recovery BEFORE live
    // reconciliation, so a venue-flat/local-open mismatch caused by a
    // failed local commit is repaired instead of kill-switching unbooked.
    const recovery = yield* replayGridConfirmedExitRecoveries(
      repo,
      options,
      killSwitch,
    );
    if (recovery.writerBusy === true) {
      return gridHoldResult(
        stateAfterEntryRecovery,
        "grid ledger writer busy; confirmed-exit recovery replay deferred (backoff)",
      );
    }
    if (recovery.failureNote !== undefined) {
      return gridHoldResult(stateAfterEntryRecovery, recovery.failureNote);
    }
    // A booked recovery already persisted its post-exit state; reload it so
    // this iteration continues from the flat state, not the stale open one.
    const stateAfterRecovery =
      recovery.booked > 0
        ? ((yield* repo.getGridState(
            options.exchange,
            options.symbol,
            options.timeframe,
          )) ?? stateAfterEntryRecovery)
        : stateAfterEntryRecovery;
    // ONE ordered drain, AFTER recovery replay: a recovered exit's pending
    // notification is in the queue this drain sees, so its breaker decision
    // lands before any entry below. A failed/partly-applied drain blocks
    // new entries this iteration but never aborts exit evaluation; the
    // breaker latch is re-checked after the drain (fail-closed on error)
    // so the flat paper path cannot enter on a just-tripped breaker.
    const drainResult = yield* drainPendingBreakerNotifications(
      repo,
      circuitBreaker,
    ).pipe(Effect.result);
    const drainBlocked =
      drainResult._tag === "Failure" ? true : drainResult.success;
    if (drainBlocked) {
      yield* Effect.logWarning(
        `[grid] breaker notification drain incomplete; new entries blocked this iteration, exits still evaluated`,
      );
    }
    const breakerOpenResult = yield* circuitBreaker
      .isOpen("grid")
      .pipe(Effect.result);
    const breakerOpen =
      breakerOpenResult._tag === "Success" && breakerOpenResult.success;
    const entriesBlocked =
      drainBlocked || breakerOpenResult._tag === "Failure" || breakerOpen;
    const guardedState = yield* guardKilledGridState(
      stateAfterRecovery,
      repo,
      killSwitch,
      options.isLive ?? false,
    );
    if (guardedState.earlyResult) return guardedState.earlyResult;
    const state = guardedState.state;
    const candles = yield* gateway.fetchOHLCV(
      options.exchange,
      options.symbol,
      options.timeframe,
      requiredGridCandles(options),
    );
    const market = resolveGridMarket(state, options, candles);
    if (market.earlyResult) return market.earlyResult;
    // Deterministic close ids are namespaced by the durable reset generation
    // so a replay after an explicit reset cannot collide with the trade rows
    // the reset kept.
    const generation =
      repo.getGridLedgerGeneration === undefined
        ? 0
        : yield* repo.getGridLedgerGeneration(
            options.exchange,
            options.symbol,
            options.timeframe,
          );
    return yield* processGridBar({
      options,
      state,
      strategyFingerprint,
      executionEnvironment,
      services,
      market: market.market!,
      note: loadedState.reseedNote,
      entriesBlocked,
      generation,
    });
  });
}

function processGridBar(
  input: GridBarInput,
): Effect.Effect<GridPaperTradingIterationResult, GridPaperIterationError> {
  return Effect.gen(function* () {
    const {
      options,
      strategyFingerprint,
      executionEnvironment,
      services,
      market,
      generation,
    } = input;
    const { repo, adapter, circuitBreaker, killSwitch } = services;
    let state = input.state;
    const { candles, index: i, current, trend } = market;
    const isLive = options.isLive ?? false;
    const productType = options.productType ?? "USDT-FUTURES";
    const marginMode = options.marginMode ?? "isolated";

    let note = input.note ?? "no action";

    if (isLive) {
      const liveState = yield* reconcileGridLiveState({
        state,
        options,
        current,
        strategyFingerprint,
        executionEnvironment,
        services,
      });
      state = liveState.state;
      if (liveState.note !== undefined) note = liveState.note;
      if (liveState.earlyResult) return liveState.earlyResult;
    }

    // Decrement pause at the start of a new bar. Live mode reprocesses the
    // still-forming bar on every poll (intrabar fill updates are intended),
    // but a poll is not a bar: only a strictly newer candle consumes a
    // pause bar (replay mode always resolves a newer candle, so its
    // behavior is unchanged). Same-bar polls hold without decrementing or
    // rewriting state.
    if (state.paused > 0) {
      const isNewBar =
        state.lastTimestamp === null ||
        current.timestamp.getTime() > state.lastTimestamp.getTime();
      if (!isNewBar) {
        return {
          action: "hold" as const,
          side: state.side,
          capital: toNumber(state.capital),
          peakCapital: toNumber(state.peakCapital),
          note: `paused (${state.paused} bars remaining)`,
        };
      }
      state = {
        ...state,
        paused: state.paused - 1,
        lastTimestamp: current.timestamp,
      };
      yield* repo.saveGridState(state);
      return {
        action: "hold" as const,
        side: state.side,
        capital: toNumber(state.capital),
        peakCapital: toNumber(state.peakCapital),
        note: `paused (${state.paused} bars remaining)`,
      };
    }

    // Drawdown is a no-new-risk limit, not a post-hoc latch: checking it only
    // in finalizeGridBar let the breaching bar open the very position the
    // limit was supposed to refuse (state-machines.md RISK-01).
    if (state.side === null && gridDrawdownBreached(state)) {
      state = {
        ...state,
        killed: true,
        lastTimestamp: current.timestamp,
        updatedAt: new Date(),
      };
      yield* repo.saveGridState(state);
      return {
        action: "hold" as const,
        side: state.side,
        capital: toNumber(state.capital),
        peakCapital: toNumber(state.peakCapital),
        note: `drawdown limit breached (${state.maxDrawdownPct}% from peak ${state.peakCapital.toFixed(2)}) — no new entries`,
      };
    }

    const mid = money(current.open);
    const step = mid.times(options.gridStepPct / 100);
    const slippageFactor = 1 + options.slippageBps / 10000;
    // Round-trip fee: maker both legs for target exits; the exit leg of a
    // stop/liquidation is a TAKER market order, so charge maker+taker there.
    const makerFee = options.feePct / 100;
    const takerFee = (options.takerExitFeePct ?? options.feePct) / 100;
    const fee = makerFee * 2;
    const stopFee = makerFee + takerFee;

    const fundingCost = gridFundingCost(state, options, current);

    const iterationDate = new Date();
    const todayPnl = yield* repo.getTodayRealizedPnl(iterationDate, "grid");
    const startOfDayCapital = yield* repo.getStartOfDayCapital(
      iterationDate,
      state.capital,
      "grid",
    );

    const closePosition = (
      side: GridPaperPositionSide,
      exitReason: GridPaperTrade["exitReason"],
      theoreticalExitPrice: Decimal,
      exit: GridPositionExit,
    ) =>
      Effect.gen(function* () {
        if (isLive) {
          // Revalidate/renew the writer fence before the reduce-only venue
          // close (the lease may have lapsed while this iteration stalled).
          const fence = yield* renewGridWriterFence(repo, options);
          if (!fence) {
            return {
              commit: "writer_busy" as const,
              note: `grid ledger writer busy; live ${exitReason} exit deferred before venue close (backoff)`,
            };
          }
        }
        const close = yield* closeGridPosition({
          state,
          options,
          side,
          exitReason,
          theoreticalExitPrice,
          closedAt: current.timestamp,
          bookedAt: new Date(),
          isLive,
          productType,
          marginMode,
          adapter,
          fee,
          stopFee,
          fundingCost,
          generation,
        }).pipe(
          // A live exit the venue did not confirm must stop NEW risk: the
          // position is still open on the exchange, so re-entering while the
          // close keeps failing is how one stuck order becomes two open
          // positions (state-machines.md RISK-04b). The latch still lets the
          // next bar retry the exit, and the error is rethrown so the
          // iteration reports the failure instead of hiding it.
          Effect.tapError(() =>
            isLive
              ? saveGridStateWithRetry(
                  repo,
                  killSwitch,
                  { ...state, killed: true, updatedAt: new Date() },
                  "state save failed after an unconfirmed live close",
                )
              : Effect.void,
          ),
        );
        const nextState = gridStateAfterPositionExit(
          state,
          current,
          exit,
          close,
        );
        // One transaction: the exit row and the flat state land together, so
        // a crash cannot book the trade without advancing the state
        // (state-machines.md RISK-04a). The venue close is CONFIRMED at this
        // point. A live confirmed close is journaled WRITE-AHEAD (before the
        // first booking attempt) and the recovery id is passed into the
        // commit so a successful booking deletes it atomically: a booking
        // that keeps failing (writer busy/lock) can never lose the venue
        // fill. Never a second venue order.
        const recoveryId = `grid-close:${close.trade.id}`;
        let recoverySaved = false;
        if (isLive && repo.saveConfirmedCloseRecovery !== undefined) {
          const saved = yield* repo
            .saveConfirmedCloseRecovery({
              id: recoveryId,
              engine: "grid",
              exchange: options.exchange,
              symbol: options.symbol,
              payload: JSON.stringify({
                trade: serializeGridTrade(close.trade),
                state: serializeGridState(nextState),
              }),
              createdAt: new Date().toISOString(),
            })
            .pipe(Effect.result);
          if (saved._tag === "Success") {
            recoverySaved = true;
          } else {
            const reason = `confirmed grid exit ${close.trade.id} (order ${close.trade.exitOrderId ?? "unknown"}) could not be journaled before booking: ${saved.failure instanceof Error ? saved.failure.message : String(saved.failure)}`;
            yield* killSwitch.engage(reason);
            return yield* Effect.fail(new PaperTradingRepositoryError(reason));
          }
        }
        const committed = yield* recordGridExitWithRetries(
          repo,
          close.trade,
          nextState,
          recoverySaved ? recoveryId : undefined,
        );
        if (committed.status !== "committed") {
          if (!recoverySaved && repo.saveConfirmedCloseRecovery !== undefined) {
            const saved = yield* repo
              .saveConfirmedCloseRecovery({
                id: recoveryId,
                engine: "grid",
                exchange: options.exchange,
                symbol: options.symbol,
                payload: JSON.stringify({
                  trade: serializeGridTrade(close.trade),
                  state: serializeGridState(nextState),
                }),
                createdAt: new Date().toISOString(),
              })
              .pipe(Effect.result);
            recoverySaved = saved._tag === "Success";
          }
          if (
            committed.status === "writer_busy" &&
            (!isLive || recoverySaved)
          ) {
            return {
              commit: "writer_busy" as const,
              note: isLive
                ? `grid ledger writer busy; confirmed exit ${close.trade.id} deferred with recovery ${recoveryId} (backoff)`
                : `grid ledger writer busy; simulated exit ${close.trade.id} deferred (backoff)`,
            };
          }
          const reason = `confirmed grid exit ${close.trade.id} (order ${close.trade.exitOrderId ?? "unknown"}) could not be booked locally; recovery ${recoverySaved ? `saved as ${recoveryId}` : "NOT saved — manual reconciliation required"}`;
          yield* killSwitch.engage(reason);
          return yield* Effect.fail(new PaperTradingRepositoryError(reason));
        }
        // Immediate delivery uses the COMMITTED notification (its anchored
        // baseline/id/date), identical to replay, ONLY when the drain left
        // the queue empty: a later exit must never apply ahead of an
        // earlier pending notification. Cleanup failure after a successful
        // apply retains the row (idempotent claim) and still reports the
        // booked close.
        yield* deliverGridNotificationIfQueueEmpty(
          repo,
          circuitBreaker,
          committed.result,
        );
        return { ...close, commit: "committed" as const, nextState };
      });

    let exitBooked = false;
    let operationEarlyResult: GridPaperTradingIterationResult | undefined;
    if (state.side === null && input.entriesBlocked === true) {
      // Breaker state is known-stale or latched (drain applied a recovered
      // loss this iteration, or a notification remains pending) — block the
      // entry, but let the bar finalize normally. Open-position iterations
      // never reach this branch, so stops/exits are always evaluated.
      note =
        "entries blocked this iteration (breaker drain incomplete or breaker open; pending retained for retry)";
    } else if (state.side === null) {
      const flatResult = yield* processFlatGridBar({
        state,
        options,
        candles,
        index: i,
        current,
        trend,
        mid,
        step,
        slippageFactor,
        isLive,
        productType,
        marginMode,
        strategyFingerprint,
        executionEnvironment,
        todayPnl,
        startOfDayCapital,
        services,
        generation,
      });
      state = flatResult.state;
      if (flatResult.note !== undefined) note = flatResult.note;
      operationEarlyResult = flatResult.earlyResult;
    } else {
      const positionResult = yield* processGridPosition(
        state,
        options,
        current,
        step,
        slippageFactor,
        isLive,
        closePosition,
      );
      state = positionResult.state;
      if (positionResult.note !== undefined) note = positionResult.note;
      operationEarlyResult = positionResult.earlyResult;
      exitBooked = positionResult.exitBooked === true;
    }
    if (operationEarlyResult) return operationEarlyResult;

    return yield* finalizeGridBar({
      state,
      options,
      current,
      note,
      repo,
      exitBooked,
    });
  });
}
