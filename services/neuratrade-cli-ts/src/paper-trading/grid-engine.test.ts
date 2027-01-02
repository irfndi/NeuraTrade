import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../market-data/gateway.js";
import type { Candle } from "../market-data/types.js";
import {
  GRID_LEDGER_WRITER_BUSY,
  PaperTradingRepository,
  PaperTradingRepositoryError,
  type BreakerNotificationPending,
  type PaperTradingRepositoryService,
} from "./repository.js";
import type {
  GridPaperState,
  GridPaperTrade,
  LadderPaperState,
} from "./types.js";
import {
  buildGridCloseTrade,
  runGridPaperTradingIteration,
  type GridPaperTradingOptions,
} from "./grid-engine.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
  type FuturesPosition,
} from "../exchange/futures-adapter.js";
import { RiskError, RiskGuard, type RiskGuardService } from "../risk/guards.js";
import { KillSwitch, type KillSwitchService } from "../risk/kill-switch.js";
import {
  CircuitBreaker,
  CircuitBreakerError,
  type CircuitBreakerService,
} from "../risk/circuit-breaker.js";
import { Decimal, money, toNumber } from "../utils/money.js";
import { ExchangeError } from "../exchange/adapter.js";
import {
  DEFAULT_STRATEGY_MANIFEST,
  fingerprintStrategyManifest,
} from "../scalping/real-money-readiness.js";

function makeCandles(
  count: number,
  baseClose = 1000,
  pattern: "oscillate" | "trendUp" = "oscillate",
): Candle[] {
  const candles: Candle[] = [];
  let close = baseClose;
  for (let i = 0; i < count; i++) {
    const open = close;
    if (pattern === "oscillate") {
      close *= i % 2 === 0 ? 1.012 : 0.988;
    } else {
      close *= 1.002;
    }
    const high = Math.max(open, close) * 1.005;
    const low = Math.min(open, close) * 0.995;
    candles.push({
      exchange: "binance",
      symbol: "ETH/USDT",
      timeframe: "15m",
      open,
      high,
      low,
      close,
      volume: 10,
      timestamp: new Date(Date.now() - (count - i) * 900_000),
    });
  }
  return candles;
}

class InMemoryPaperRepository implements PaperTradingRepositoryService {
  private gridState: GridPaperState | null = null;
  private gridTrades: GridPaperTrade[] = [];
  /** Mirrors breaker_notifications_pending in the real repository. */
  pendingBreakerNotifications: BreakerNotificationPending[] = [];
  /** Mirrors confirmed_close_recovery (finding 2 recovery tests). */
  confirmedCloseRecoveries: Array<{
    id: string;
    engine: string;
    exchange: string;
    symbol: string;
    payload: string;
    createdAt: string;
  }> = [];
  /** Number of saveGridState calls to fail first (negative = always fail). */
  private savesFailRemaining: number;

  constructor(savesFailRemaining = 0) {
    this.savesFailRemaining = savesFailRemaining;
  }

  ensureTables() {
    return Effect.void;
  }

  /** In-memory fake: no persisted ledger, so the required fence is a no-op. */
  acquireGridLedgerWriter() {
    return Effect.void;
  }

  resetGridState() {
    this.gridState = null;
    return Effect.void;
  }

  getOpenPosition() {
    return Effect.succeed(null);
  }

  saveOpenPosition() {
    return Effect.void;
  }

  closePosition() {
    return Effect.succeed({} as never);
  }

  scaleOutPosition() {
    return Effect.succeed({} as never);
  }

  getPortfolio() {
    return Effect.succeed({ capital: money(20), peakCapital: money(20) });
  }

  setPortfolio() {
    return Effect.void;
  }

  listRecentTrades() {
    return Effect.succeed([]);
  }

  countTradesForDate() {
    return Effect.succeed(this.gridTrades.length);
  }

  getTodayRealizedPnl() {
    return Effect.succeed(money(0));
  }

  getStartOfDayCapital(_date: Date, currentCapital: ReturnType<typeof money>) {
    return Effect.succeed(currentCapital);
  }

  getGridState(exchange: string, symbol: string, timeframe: string) {
    return Effect.succeed(
      this.gridState &&
        this.gridState.exchange === exchange &&
        this.gridState.symbol === symbol &&
        this.gridState.timeframe === timeframe
        ? this.gridState
        : null,
    );
  }

  saveGridState(state: GridPaperState) {
    return Effect.try({
      try: () => {
        if (this.savesFailRemaining !== 0) {
          if (this.savesFailRemaining > 0) this.savesFailRemaining--;
          throw new Error("sqlite busy (test injection)");
        }
        this.gridState = state;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `failed to save grid state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getLadderState() {
    return Effect.succeed(null as LadderPaperState | null);
  }

  saveLadderState() {
    return Effect.succeed(undefined);
  }

  recordGridTrade(trade: GridPaperTrade) {
    return Effect.sync(() => {
      this.gridTrades.push(trade);
    });
  }

  recordGridExit(
    trade: GridPaperTrade,
    state: GridPaperState,
    recoveryId?: string,
  ) {
    return Effect.sync(() => {
      if (recoveryId !== undefined) {
        this.confirmedCloseRecoveries = this.confirmedCloseRecoveries.filter(
          (r) => r.id !== recoveryId,
        );
      }
      const alreadyBooked = this.gridTrades.some((t) => t.id === trade.id);
      if (!alreadyBooked) {
        this.gridTrades.push(trade);
        this.gridState = state;
      }
      const pending: BreakerNotificationPending = {
        id: trade.id,
        realizedPnl: trade.capitalAfter.minus(trade.capitalBefore),
        startOfDayCapital: trade.capitalBefore,
        date: trade.closedAt.toISOString().slice(0, 10),
      };
      if (!this.pendingBreakerNotifications.some((n) => n.id === trade.id)) {
        this.pendingBreakerNotifications.push(pending);
      }
      return {
        ...pending,
        outcome: alreadyBooked
          ? ("already_booked" as const)
          : ("booked" as const),
      };
    });
  }

  saveConfirmedCloseRecovery = (
    recovery: (typeof this.confirmedCloseRecoveries)[number],
  ) =>
    Effect.sync(() => {
      this.confirmedCloseRecoveries.push(recovery);
    });

  listConfirmedCloseRecoveries = (
    engine: string,
    exchange: string,
    symbol: string,
  ) =>
    Effect.succeed(
      this.confirmedCloseRecoveries.filter(
        (r) =>
          r.engine === engine && r.exchange === exchange && r.symbol === symbol,
      ),
    );

  deleteConfirmedCloseRecovery = (id: string) =>
    Effect.sync(() => {
      this.confirmedCloseRecoveries = this.confirmedCloseRecoveries.filter(
        (r) => r.id !== id,
      );
    });

  recordFlowClose() {
    return Effect.void;
  }

  recordLadderTrades() {
    return Effect.void;
  }

  recordLadderClose(
    _state: LadderPaperState,
    trades: readonly {
      id: string;
      capitalBefore: ReturnType<typeof money>;
      closedAt: Date;
    }[],
    breakerPnl: ReturnType<typeof money>,
    notificationId: string,
  ) {
    return Effect.sync(() => {
      const pending: BreakerNotificationPending = {
        id: notificationId,
        realizedPnl: breakerPnl,
        startOfDayCapital: trades[0]?.capitalBefore ?? money(0),
        date: (trades[0]?.closedAt ?? new Date()).toISOString().slice(0, 10),
      };
      this.pendingBreakerNotifications.push(pending);
      return [pending];
    });
  }

  listPendingBreakerNotifications() {
    return Effect.succeed([...this.pendingBreakerNotifications]);
  }

  deleteBreakerNotification(id: string) {
    return Effect.sync(() => {
      this.pendingBreakerNotifications =
        this.pendingBreakerNotifications.filter((n) => n.id !== id);
    });
  }

  listRecentGridTrades(
    _exchange: string,
    _symbol: string,
    _timeframe: string,
    limit: number,
  ) {
    return Effect.succeed(
      this.gridTrades.slice(-limit).reverse() as GridPaperTrade[],
    );
  }

  listWatchlist() {
    return Effect.succeed([]);
  }

  upsertWatchlist() {
    return Effect.void;
  }

  clearWatchlist() {
    return Effect.void;
  }

  getFlowTradeState() {
    return Effect.succeed(null);
  }

  saveFlowTradeState() {
    return Effect.void;
  }

  clearFlowTradeState() {
    return Effect.void;
  }

  getOpenInterest() {
    return Effect.succeed([]);
  }

  replaceWatchlist() {
    return Effect.void;
  }

  listAllGridTrades(_exchange: string, _timeframe: string, limit: number) {
    return Effect.succeed(
      this.gridTrades.slice(-limit).reverse() as GridPaperTrade[],
    );
  }
}

function makeGateway(candles: Candle[]): MarketDataGatewayService {
  return {
    fetchTick: () => Effect.fail({ reason: "not used" } as never),
    fetchOHLCV: () => Effect.succeed(candles),
    fetchOrderBook: () =>
      Effect.succeed({
        exchange: "binance",
        symbol: "ETH/USDT",
        bids: [{ price: 999, volume: 1 }],
        asks: [{ price: 1001, volume: 1 }],
        timestamp: new Date(),
      }),
    fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
    fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
    fetch24hrVolumes: () => Effect.succeed({}),
    fetchFundingRates: () => Effect.succeed([]),
  };
}

function makeFuturesAdapter(): FuturesExchangeAdapterService {
  return {
    placeOrder: () =>
      Effect.succeed({
        orderId: "simulated",
        symbol: "ETHUSDT",
        side: "buy",
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        filledQty: money(0),
        filledPrice: money(1000),
        fee: money(0),
        timestamp: new Date(),
      }),
    closePosition: () => Effect.succeed(null),
    getPosition: () => Effect.succeed(null),
    getBalance: () =>
      Effect.succeed({
        marginCoin: "USDT",
        available: money(10_000),
        locked: money(0),
        equity: money(10_000),
        usdtEquity: money(10_000),
      }),
    setLeverage: () => Effect.void,
    setMarginMode: () => Effect.void,
    setPositionMode: () => Effect.void,
  };
}

/** A tracked order observed by the mock futures adapter. */
interface TrackingOrder {
  side: string;
  size: number;
  type: string;
  price: number | null;
}
/** A tracked close observed by the mock futures adapter. */
interface TrackingClose {
  side: string;
  size: number;
  type: "market" | "limit";
  price: number | null;
}
/** Mock futures adapter plus the orders/closes it observed. */
interface TrackingFuturesAdapterHarness {
  adapter: FuturesExchangeAdapterService;
  orders: TrackingOrder[];
  closes: TrackingClose[];
}

function makeTrackingFuturesAdapter(
  closeWithFill = true,
  initialPosition: FuturesPosition | null = null,
): TrackingFuturesAdapterHarness {
  const orders: TrackingOrder[] = [];
  const closes: TrackingClose[] = [];
  let position = initialPosition;
  const adapter: FuturesExchangeAdapterService = {
    placeOrder: (req) =>
      Effect.sync(() => {
        orders.push({
          side: req.side,
          size: req.size.toNumber(),
          type: req.type,
          price: req.price?.toNumber() ?? null,
        });
        const fill = {
          orderId: "live",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(1000),
          fee: money(0),
          timestamp: new Date(),
        };
        position = {
          symbol: req.symbol,
          side: req.side === "buy" ? "long" : "short",
          productType: req.productType,
          marginMode: req.marginMode,
          leverage: req.leverage,
          quantity: req.size,
          available: req.size,
          entryPrice: fill.filledPrice,
          marginCoin: "USDT",
        };
        return fill;
      }),
    closePosition: (req) =>
      Effect.sync(() => {
        closes.push({
          side: req.side,
          size: req.size.toNumber(),
          type: req.price === undefined ? "market" : "limit",
          price: req.price?.toNumber() ?? null,
        });
        if (!closeWithFill) return null;
        const fill = {
          orderId: "close",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(1000),
          fee: money(0),
          timestamp: new Date(),
        };
        position = null;
        return fill;
      }),
    getPosition: () => Effect.succeed(position),
    getBalance: () =>
      Effect.succeed({
        marginCoin: "USDT",
        available: money(10_000),
        locked: money(0),
        equity: money(10_000),
        usdtEquity: money(10_000),
      }),
    setLeverage: () => Effect.void,
    setMarginMode: () => Effect.void,
    setPositionMode: () => Effect.void,
  };
  return { adapter, orders, closes };
}

function makeRiskGuard(): RiskGuardService {
  return {
    check: () => Effect.void,
  };
}

function makeKillSwitch(): KillSwitchService {
  return {
    isEngaged: () => Effect.succeed(false),
    getReason: () => Effect.succeed(""),
    engage: () => Effect.void,
    disengage: () => Effect.void,
  };
}

function makeCircuitBreaker(records: number[] = []): CircuitBreakerService {
  return {
    isOpen: () => Effect.succeed(false),
    getReason: () => Effect.succeed(""),
    currentDailyLossPct: () => Effect.succeed(0),
    recordTradeResult: (realizedPnl) =>
      Effect.sync(() => {
        records.push(
          realizedPnl instanceof Decimal ? toNumber(realizedPnl) : realizedPnl,
        );
      }),
    reset: () => Effect.void,
  };
}

function makeOptions(
  overrides: Partial<GridPaperTradingOptions> = {},
): GridPaperTradingOptions {
  return {
    exchange: "binance",
    symbol: "ETH/USDT",
    timeframe: "15m",
    gridStepPct: 1.0,
    gridMaxGrids: 2,
    gridPauseAfterLossBars: 0,
    feePct: 0.2,
    slippageBps: 5,
    trendFilterPeriod: 10,
    initialCapital: 20,
    maxPositionPct: 100,
    maxDrawdownPct: 100,
    ...overrides,
  } as GridPaperTradingOptions;
}

function liveTestFingerprint(options: GridPaperTradingOptions): string {
  return fingerprintStrategyManifest({
    ...DEFAULT_STRATEGY_MANIFEST,
    exchange: "bitget-live",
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
  });
}

function runWithRepo(
  options: GridPaperTradingOptions,
  repo: PaperTradingRepositoryService,
  candles: Candle[],
  adapter?: FuturesExchangeAdapterService,
  riskGuard: RiskGuardService = makeRiskGuard(),
  circuitBreaker: CircuitBreakerService = makeCircuitBreaker(),
  killSwitch: KillSwitchService = makeKillSwitch(),
) {
  return runGridPaperTradingIteration(options).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(MarketDataGateway, makeGateway(candles)),
        Layer.succeed(PaperTradingRepository, repo),
        Layer.succeed(FuturesExchangeAdapter, adapter ?? makeFuturesAdapter()),
        Layer.succeed(RiskGuard, riskGuard),
        Layer.succeed(KillSwitch, killSwitch),
        Layer.succeed(CircuitBreaker, circuitBreaker),
      ),
    ),
    Effect.runPromise,
  );
}

describe("grid paper engine", () => {
  it("opens a grid position on an oscillating bar", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const result = await runWithRepo(makeOptions(), repo, candles);
    expect(result.action).toBeOneOf(["opened", "closed"]);
  });

  it("records a profitable target exit on an oscillating series", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ gridPauseAfterLossBars: 0 });
    let closed = 0;
    for (let i = 0; i < 10; i++) {
      const result = await runWithRepo(opts, repo, candles);
      if (result.action === "closed") closed++;
    }
    expect(closed).toBeGreaterThan(0);
    const trades = await Effect.runPromise(
      repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
    );
    expect(trades.length).toBeGreaterThan(0);
  });

  it("replays successive candles when replayBars is set", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(50, 1000, "oscillate");
    const opts = makeOptions({ replayBars: 10, gridPauseAfterLossBars: 0 });

    const results: string[] = [];
    for (let i = 0; i < 12; i++) {
      const result = await runWithRepo(opts, repo, candles);
      results.push(result.note);
    }
    // After replayBars bars are exhausted, the last iterations should report
    // no new replay candle.
    expect(results.at(-1)).toContain("no new replay candle");
  });

  it("places a live futures order when isLive is true and entry triggers", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({
      isLive: true,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
    });
    const result = await runWithRepo(opts, repo, candles, adapter);
    expect(result.note).toContain("[LIVE]");
    expect(orders.length).toBeGreaterThan(0);
    expect(orders[0].size).toBeGreaterThan(0);
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.entryFillSource).toBe("live");
    expect(state?.entryOrderId).toBe("live");
    expect(state?.entryFilledQty?.toNumber()).toBeCloseTo(orders[0].size, 12);
  });

  it("places live entries as LIMIT orders at the grid level (maker parity)", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({
      isLive: true,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
    });
    const result = await runWithRepo(opts, repo, candles, adapter);
    expect(result.note).toContain("[LIVE]");
    expect(orders.length).toBeGreaterThan(0);
    // Entries must rest as limit orders (maker), not market orders, so the
    // deployed path matches the validated backtest's fill-at-grid-level model.
    expect(orders[0].type).toBe("limit");
    expect(orders[0].price).not.toBeNull();
    // The limit price must be the raw grid level (mid - gridStepPct%). In
    // live shadow mode the engine evaluates only the latest candle, so the
    // expected level is the last bar's open minus the step (the oscillating
    // series crosses it), not a market/slippage-adjusted price.
    const lastBar = candles.at(-1)!;
    const expectedLevel = lastBar.open * (1 - opts.gridStepPct / 100);
    expect(lastBar.low).toBeLessThanOrEqual(expectedLevel);
    expect(orders[0].price).toBeCloseTo(expectedLevel, 6);
  });

  it("treats writer contention during live entry persistence as backoff, not a kill-switch failure", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const busy = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(busy, {
      saveGridState: () =>
        Effect.fail(
          new PaperTradingRepositoryError(
            "grid ledger writer contention (test injection)",
            undefined,
            GRID_LEDGER_WRITER_BUSY,
          ),
        ),
    });
    let engagements = 0;
    const killSwitch: KillSwitchService = {
      ...makeKillSwitch(),
      engage: () =>
        Effect.sync(() => {
          engagements++;
        }),
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      busy,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      undefined,
      undefined,
      killSwitch,
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("grid ledger writer busy");
    expect(orders.length).toBeGreaterThan(0);
    expect(engagements).toBe(0);
  });

  it("refuses to resume a legacy open state without provenance", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(20),
        peakCapital: money(20),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("READINESS PROVENANCE MISMATCH");
  });

  // state-machines.md RISK-01: the drawdown latch used to be armed in
  // finalizeGridBar and cleared by guardKilledGridState on the very next
  // iteration, so it was neither a halt nor a recovery.
  it("keeps a drawdown-breached flat account halted until the peak re-anchors", async () => {
    const repo = new InMemoryPaperRepository();
    // 5% below peak, limit 4%: already past the limit before any trade.
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: 20,
        capital: money(19),
        peakCapital: money(20),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 20,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 4,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const options = makeOptions({
      initialCapital: 20,
      gridMaxGrids: 20,
      maxDrawdownPct: 4,
    });
    const candles = makeCandles(20, 1000, "oscillate");

    const first = await runWithRepo(options, repo, candles);
    const second = await runWithRepo(options, repo, candles);
    const third = await runWithRepo(options, repo, candles);

    // Halted, not flapping: no entry on any bar, and every bar says why.
    for (const result of [first, second, third]) {
      expect(result.action).toBe("hold");
      expect(result.note).toContain("drawdown limit breached");
    }
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBeNull();
    expect(state?.killed).toBe(true);
    const trades = await Effect.runPromise(
      repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 10),
    );
    expect(trades).toHaveLength(0);
  });

  it("keeps evaluating exits on an open position latched by the drawdown limit", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter(true, {
      symbol: "ETH/USDT",
      side: "long",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
      quantity: money("0.01"),
      available: money("0.01"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    });
    const options = makeOptions({
      isLive: true,
      initialCapital: 1000,
      gridPauseAfterLossBars: 0,
      maxDrawdownPct: 4,
    });
    const openedAt = new Date("2026-08-01T00:00:00.000Z");
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: 1000,
        capital: money(950),
        peakCapital: money(1000),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.01"),
        entryFee: money("0.01"),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(options),
        cohortId: "test-drawdown-exit-cohort",
        candidateLockAt: openedAt,
        datasetCutoffAt: openedAt,
        entryOpenedAt: openedAt,
        executionEnvironment: "bitget-live",
        gridStepPct: options.gridStepPct,
        gridMaxGrids: options.gridMaxGrids,
        gridPauseAfterLossBars: 0,
        feePct: options.feePct,
        slippageBps: options.slippageBps,
        trendFilterPeriod: options.trendFilterPeriod,
        maxPositionPct: options.maxPositionPct,
        maxDrawdownPct: 4,
        leverage: 1,
        killed: true,
        lastTimestamp: null,
        updatedAt: openedAt,
      } satisfies GridPaperState),
    );
    const baseCandles = makeCandles(20, 1000, "oscillate");
    const last = baseCandles.at(-1)!;
    const candles = [
      ...baseCandles.slice(0, -1),
      { ...last, high: 1001, low: 900, close: 1000 },
    ];

    const result = await runWithRepo(options, repo, candles, adapter);

    // The stop fires even though the account is latched: a halt must never
    // freeze an open position.
    expect(closes.length).toBe(1);
    expect(result.action).toBe("closed");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBeNull();
  });

  it("heals flat config drift while preserving realized capital", async () => {
    // 2026-09-03: a full flat reseed vaporized a realized +0.55% BTC win
    // (50.27 -> 50.00). Limits come from options; the balance is the
    // account's and survives config drift.
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(10_000),
        peakCapital: money(10_000),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 1.5,
        gridPauseAfterLossBars: 12,
        feePct: 0.02,
        slippageBps: 1,
        trendFilterPeriod: 200,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const opts = makeOptions({
      initialCapital: 20,
      maxPositionPct: 50,
      maxDrawdownPct: 5,
      gridMaxGrids: 1,
      gridPauseAfterLossBars: 12,
      trendFilterPeriod: 0,
      feePct: 0.06,
      slippageBps: 2,
    });
    await runWithRepo(opts, repo, makeCandles(20, 1000, "oscillate"));

    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state).not.toBeNull();
    expect(state?.capital.toNumber()).toBe(10_000);
    expect(state?.peakCapital.toNumber()).toBe(10_000);
    expect(state?.maxPositionPct).toBe(50);
    expect(state?.maxDrawdownPct).toBe(5);
    expect(state?.gridMaxGrids).toBe(1);
    expect(state?.trendFilterPeriod).toBe(0);
  });

  it("keeps a flat state whose persisted config matches the options", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(333),
        peakCapital: money(400),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    await runWithRepo(makeOptions(), repo, makeCandles(20, 1000, "oscillate"));

    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.capital.toNumber()).toBe(333);
    expect(state?.maxPositionPct).toBe(100);
  });

  it("re-seeds a flat state whose persisted initial capital differs (capital is config)", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: 10,
        capital: money(10),
        peakCapital: money(10),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    await runWithRepo(
      makeOptions({ initialCapital: 50 }),
      repo,
      makeCandles(20, 1000, "oscillate"),
    );

    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.initialCapital).toBe(50);
    expect(state?.capital.toNumber()).toBe(50);
  });

  it("keeps a flat state whose persisted initial capital matches despite balance drift", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: 20,
        capital: money(333),
        peakCapital: money(400),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    await runWithRepo(makeOptions(), repo, makeCandles(20, 1000, "oscillate"));

    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.initialCapital).toBe(20);
    expect(state?.capital.toNumber()).toBe(333);
  });

  it("refuses to resume an open position whose fingerprint was minted under a different capital", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: 50,
        capital: money(20),
        peakCapital: money(20),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.02"),
        entryFee: money(0),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(
          makeOptions({ isLive: true, initialCapital: 50 }),
        ),
        cohortId: "test-capital-50-cohort",
        candidateLockAt: new Date("2026-01-01T00:00:00.000Z"),
        datasetCutoffAt: new Date("2026-01-01T00:00:00.000Z"),
        entryOpenedAt: new Date("2026-01-01T00:15:00.000Z"),
        executionEnvironment: "bitget-live",
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const result = await runWithRepo(
      makeOptions({ isLive: true, initialCapital: 10 }),
      repo,
      makeCandles(20, 1000, "oscillate"),
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("READINESS PROVENANCE MISMATCH");
  });

  it("records both live order fills when a live grid trade closes", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });

    for (let i = 0; i < 10; i++) {
      await runWithRepo(opts, repo, candles, adapter);
    }

    const trades = await Effect.runPromise(
      repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
    );
    expect(closes.length).toBeGreaterThan(0);
    expect(trades.length).toBeGreaterThan(0);
    expect(trades[0]?.fillSource).toBe("live");
    expect(trades[0]?.entryOrderId).toBe("live");
    expect(trades[0]?.exitOrderId).toBe("close");
    expect(trades[0]?.realizedPnlPct).toBeDefined();
  });

  it("uses a market close for live stop exits", async () => {
    const repo = new InMemoryPaperRepository();
    const opts = makeOptions({
      isLive: true,
      leverage: 10,
      trendFilterPeriod: 0,
    });
    const { adapter, closes } = makeTrackingFuturesAdapter(true, {
      symbol: "ETH/USDT",
      side: "short",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 10,
      quantity: money("0.02"),
      available: money("0.02"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    });
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        initialCapital: opts.initialCapital,
        capital: money(opts.initialCapital),
        peakCapital: money(opts.initialCapital),
        paused: 0,
        side: "short",
        entryPrice: money(1000),
        entryOrderId: "live",
        entryFilledQty: money("0.02"),
        entryFee: money(0),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(opts),
        executionEnvironment: "bitget-live",
        gridStepPct: opts.gridStepPct,
        gridMaxGrids: opts.gridMaxGrids,
        gridPauseAfterLossBars: opts.gridPauseAfterLossBars,
        feePct: opts.feePct,
        slippageBps: opts.slippageBps,
        trendFilterPeriod: opts.trendFilterPeriod,
        maxPositionPct: opts.maxPositionPct,
        maxDrawdownPct: opts.maxDrawdownPct,
        leverage: opts.leverage,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );

    const candles: Candle[] = [
      {
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        open: 1000,
        high: 1001,
        low: 999,
        close: 1000,
        volume: 10,
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
      },
      {
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        open: 1000,
        high: 1030,
        low: 995,
        close: 1020,
        volume: 10,
        timestamp: new Date("2026-01-01T00:15:00.000Z"),
      },
    ];

    const result = await runWithRepo(opts, repo, candles, adapter);

    expect(result.action).toBe("closed");
    expect(closes).toHaveLength(1);
    expect(closes[0]?.type).toBe("market");
    expect(closes[0]?.price).toBeNull();
  });

  it("uses confirmed live fill quantity and fees for capital accounting", () => {
    const result = buildGridCloseTrade({
      generation: 0,
      options: makeOptions({ isLive: true }),
      state: {
        entryFillSource: "live",
        entryOrderId: "entry",
        entryFilledQty: money("0.5"),
        entryFee: money("0.1"),
      } as GridPaperState,
      side: "long",
      entryPrice: money(100),
      exitPrice: money(101),
      exitReason: "target",
      stateCapital: money(50),
      peakCapital: money(50),
      maxPositionPct: 100,
      leverage: 10,
      openedAt: new Date("2026-01-01T00:00:00.000Z"),
      closedAt: new Date("2026-01-01T00:15:00.000Z"),
      entryEvidence: {
        orderId: "entry",
        filledQty: money("0.5"),
        fee: money("0.1"),
      },
      exitFill: {
        orderId: "exit",
        symbol: "ETH/USDT",
        side: "sell",
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        filledQty: money("0.5"),
        filledPrice: money(101),
        fee: money("0.1"),
        timestamp: new Date("2026-01-01T00:15:00.000Z"),
      },
      fee: 0.2,
      stopFee: 0.4,
      fundingCost: money(0),
    });

    // Gross fill PnL is $0.50, less $0.20 in confirmed fees. The old
    // theoretical path would have applied 10x leverage and overstated this.
    expect(result.capitalAfter.toNumber()).toBeCloseTo(50.3, 10);
    expect(result.trade.pnlPct.toNumber()).toBeCloseTo(0.6, 10);
    expect(result.trade.realizedPnlPct?.toNumber()).toBeCloseTo(0.6, 10);
  });

  it("records a confirmed loss below the allocation floor instead of clamping it away", () => {
    const result = buildGridCloseTrade({
      generation: 0,
      options: makeOptions({ isLive: true }),
      state: {
        entryFillSource: "live",
        entryOrderId: "entry",
        entryFilledQty: money("0.5"),
        entryFee: money("0.1"),
      } as GridPaperState,
      side: "long",
      entryPrice: money(100),
      exitPrice: money(20),
      exitReason: "stop",
      stateCapital: money(50),
      peakCapital: money(50),
      // 50% traded: the old confirmed-fill path clamped capital at the 25 USDT
      // untraded-allocation floor, so a -40 USDT loss showed up as -25.
      maxPositionPct: 50,
      leverage: 10,
      openedAt: new Date("2026-01-01T00:00:00.000Z"),
      closedAt: new Date("2026-01-01T00:15:00.000Z"),
      entryEvidence: {
        orderId: "entry",
        filledQty: money("0.5"),
        fee: money("0.1"),
      },
      exitFill: {
        orderId: "exit",
        symbol: "ETH/USDT",
        side: "sell",
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        filledQty: money("0.5"),
        filledPrice: money(20),
        fee: money("0.1"),
        timestamp: new Date("2026-01-01T00:15:00.000Z"),
      },
      fee: 0.2,
      stopFee: 0.4,
      fundingCost: money(0),
    });

    // (20 - 100) x 0.5 - 0.2 fees = -40.2 USDT on 50 USDT of capital.
    expect(result.capitalAfter.toNumber()).toBeCloseTo(9.8, 10);
    expect(result.trade.pnlPct.toNumber()).toBeCloseTo(-80.4, 10);
  });

  it("applies the daily trade-count risk gate to live grid entries", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.recordGridTrade({
        id: "risk-limit-trade",
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        side: "long",
        entryPrice: money(1000),
        exitPrice: money(1010),
        capitalBefore: money(20),
        capitalAfter: money(20.1),
        pnlPct: money(0.5),
        exitReason: "target",
        openedAt: new Date(Date.now() - 3_600_000),
        closedAt: new Date(),
      }),
    );
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const tradeLimitGuard: RiskGuardService = {
      check: ({ tradesTodayCount }) =>
        tradesTodayCount > 0
          ? Effect.fail(
              new RiskError("trade limit reached", ["daily trade limit"]),
            )
          : Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      tradeLimitGuard,
    );

    expect(result.note).toContain("RISK BLOCKED");
    expect(orders).toHaveLength(0);
  });

  // state-machines.md RISK-02 (the P0 half): the breaker halts NEW entries,
  // but it must never freeze the exit rules of an already-open live position.
  it("keeps evaluating exits on an open live position while the circuit breaker is open", async () => {
    const repo = new InMemoryPaperRepository();
    const options = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });
    const { adapter, closes } = makeTrackingFuturesAdapter(true, {
      symbol: "ETH/USDT",
      side: "long",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
      quantity: money("0.01"),
      available: money("0.01"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    });
    const openedAt = new Date("2026-08-01T00:00:00.000Z");
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(1000),
        peakCapital: money(1000),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.01"),
        entryFee: money("0.01"),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(options),
        cohortId: "test-breaker-cohort",
        candidateLockAt: openedAt,
        datasetCutoffAt: openedAt,
        entryOpenedAt: openedAt,
        executionEnvironment: "bitget-live",
        gridStepPct: options.gridStepPct,
        gridMaxGrids: options.gridMaxGrids,
        gridPauseAfterLossBars: 0,
        feePct: options.feePct,
        slippageBps: options.slippageBps,
        trendFilterPeriod: options.trendFilterPeriod,
        maxPositionPct: options.maxPositionPct,
        maxDrawdownPct: options.maxDrawdownPct,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: openedAt,
      }),
    );
    const baseCandles = makeCandles(20, 1000, "oscillate");
    const last = baseCandles.at(-1)!;
    const candles = [
      ...baseCandles.slice(0, -1),
      { ...last, high: 1001, low: 900, close: 1000 },
    ];
    const openBreaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(true),
      getReason: () => Effect.succeed("daily loss 5% reached threshold 2%"),
      currentDailyLossPct: () => Effect.succeed(5),
      recordTradeResult: () => Effect.void,
      reset: () => Effect.void,
    };

    const result = await runWithRepo(
      options,
      repo,
      candles,
      adapter,
      makeRiskGuard(),
      openBreaker,
    );

    // The stop must still fire: only NEW risk is blocked by the breaker.
    expect(closes.length).toBe(1);
    expect(result.action).toBe("closed");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBeNull();
  });

  it("records realized grid closes in the circuit breaker", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter } = makeTrackingFuturesAdapter();
    const records: number[] = [];
    const options = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });

    for (let iteration = 0; iteration < 10; iteration++) {
      await runWithRepo(
        options,
        repo,
        makeCandles(20, 1000, "oscillate"),
        adapter,
        makeRiskGuard(),
        makeCircuitBreaker(records),
      );
    }

    expect(records.length).toBeGreaterThan(0);
  });

  it("adopts an untracked exchange position and keeps managing it", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    // Short @ 1000: on the oscillating candle the exit rules (target below
    // the bar low, stop above the bar high at 1x) do NOT trigger, so the
    // adopted position survives the iteration for assertions.
    const exchangePosition: FuturesPosition = {
      symbol: "ETH/USDT",
      side: "short",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
      quantity: money("0.01"),
      available: money("0.01"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    };
    const adoptAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      getPosition: () => Effect.succeed(exchangePosition),
    };
    let killReason = "";
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(killReason),
      engage: (reason) =>
        Effect.sync(() => {
          killReason = reason;
        }),
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adoptAdapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    // The orphan is adopted (not killed) so exit rules can manage it.
    expect(result.note).toContain("adopted");
    expect(orders).toHaveLength(0);
    expect(killReason).toBe("");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBe("short");
    expect(state?.entryFillSource).toBe("adopted");
    expect(state?.entryOrderId).toBe("adopted");
    expect(state?.entryFilledQty?.toNumber()).toBeCloseTo(0.01, 12);
    expect(state?.entryPrice.toNumber()).toBeCloseTo(1000, 12);
    expect(state?.killed).toBe(false);

    // A second iteration reconciles the adopted state as matched: no kill,
    // no re-adoption, position still managed.
    const second = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adoptAdapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );
    expect(second.note).not.toContain("MISMATCH");
    expect(second.note).not.toContain("adopted");
    expect(killReason).toBe("");
  });

  // Review 6309770193 #4/E: a live fill whose local state-save failed
  // leaves side:null/killed:false while the venue holds the position
  // and the global switch is engaged. The guard must NOT short-circuit
  // before reconciliation — the venue position is adopted (and saved)
  // first, then the kill switch blocks entries.
  it("adopts a live venue position even while the kill switch is engaged", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const exchangePosition: FuturesPosition = {
      symbol: "ETH/USDT",
      side: "short",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 1,
      quantity: money("0.01"),
      available: money("0.01"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    };
    const adoptAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      getPosition: () => Effect.succeed(exchangePosition),
    };
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(true),
      getReason: () => Effect.succeed("operator stop"),
      engage: () => Effect.void,
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adoptAdapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    // Entries stay blocked, but reconciliation ran first: the venue
    // position was adopted and persisted instead of skipped.
    expect(result.action).toBe("hold");
    expect(result.note).toContain("KILL SWITCH ENGAGED");
    expect(orders).toHaveLength(0);
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBe("short");
    expect(state?.entryFillSource).toBe("adopted");
  });

  it("adopts the exchange position when placeOrder loses the fill confirmation", async () => {
    // Regression 2026-08-10: a place-order ack succeeded but the adapter's
    // fill poll failed, so no OPENED state was persisted and the position
    // orphaned until the kill switch tripped. The engine must now check the
    // exchange and adopt the position before the order can orphan.
    const repo = new InMemoryPaperRepository();
    const { adapter } = makeTrackingFuturesAdapter();
    // The exchange position does not exist at reconciliation time (top of
    // the iteration) — it only appears after placeOrder fails, modelling an
    // order that was acked but whose fill confirmation was lost.
    let positionVisible = false;
    const adoptedAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      placeOrder: () =>
        Effect.sync(() => {
          positionVisible = true;
        }).pipe(
          Effect.andThen(
            Effect.fail(new ExchangeError("futures order 123 not filled")),
          ),
        ),
      getPosition: () =>
        Effect.sync(() =>
          positionVisible
            ? {
                symbol: "ETH/USDT",
                side: "long",
                productType: "USDT-FUTURES",
                marginMode: "isolated",
                leverage: 1,
                quantity: money("0.02"),
                available: money("0.02"),
                entryPrice: money(1010),
                marginCoin: "USDT",
              }
            : null,
        ),
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adoptedAdapter,
    );

    expect(result.note).toContain("adopted");
    expect(result.note).toContain("fill confirmation lost");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBe("long");
    expect(state?.entryFillSource).toBe("adopted");
    expect(state?.entryOrderId).toBe("adopted");
    expect(state?.entryFilledQty?.toNumber()).toBeCloseTo(0.02, 12);
  });

  it("retries a transient state-save failure after placement instead of killing", async () => {
    const repo = new InMemoryPaperRepository(1); // first save fails, then recovers
    const { adapter, orders } = makeTrackingFuturesAdapter();
    let killReason = "";
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(killReason),
      engage: (reason) =>
        Effect.sync(() => {
          killReason = reason;
        }),
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    expect(orders.length).toBeGreaterThan(0);
    expect(result.note).toContain("[LIVE] opened");
    expect(killReason).toBe("");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).not.toBeNull();
    expect(state?.entryFillSource).toBe("live");
  });

  it("engages the kill switch fail-closed when the state save fails after placement", async () => {
    const repo = new InMemoryPaperRepository(-1); // always fail saves
    const { adapter, orders } = makeTrackingFuturesAdapter();
    let killReason = "";
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(killReason),
      engage: (reason) =>
        Effect.sync(() => {
          killReason = reason;
        }),
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    expect(orders.length).toBeGreaterThan(0); // the order WAS placed
    expect(killReason).toBe("state save failed after order placement");
    expect(result.note).toContain("state save failed after order placement");
    expect(result.action).toBe("hold");
  });

  it("cancels resting orders when a genuine mismatch engages the kill switch", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(20),
        peakCapital: money(20),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.02"),
        entryFee: money(0),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(
          makeOptions({ isLive: true }),
        ),
        cohortId: "test-live-cohort",
        candidateLockAt: new Date("2026-01-01T00:00:00.000Z"),
        datasetCutoffAt: new Date("2026-01-01T00:00:00.000Z"),
        entryOpenedAt: new Date("2026-01-01T00:15:00.000Z"),
        executionEnvironment: "bitget-live",
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const { adapter } = makeTrackingFuturesAdapter();
    const cancelled: string[] = [];
    const mismatchAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      getPosition: () =>
        Effect.succeed({
          symbol: "ETH/USDT",
          side: "short",
          productType: "USDT-FUTURES",
          marginMode: "isolated",
          leverage: 1,
          quantity: money("0.02"),
          available: money("0.02"),
          entryPrice: money(1000),
          marginCoin: "USDT",
        }),
      cancelOpenOrders: (symbol) =>
        Effect.sync(() => {
          cancelled.push(symbol);
        }),
    };
    let killReason = "";
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(killReason),
      engage: (reason) =>
        Effect.sync(() => {
          killReason = reason;
        }),
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      mismatchAdapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    expect(result.note).toContain("LIVE POSITION MISMATCH");
    expect(killReason).toContain("differs from exchange short");
    expect(cancelled).toContain("ETH/USDT");
  });

  it("fails closed when persisted live state has no exchange position", async () => {
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(20),
        peakCapital: money(20),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.02"),
        entryFee: money(0),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(
          makeOptions({ isLive: true }),
        ),
        cohortId: "test-live-cohort",
        candidateLockAt: new Date("2026-01-01T00:00:00.000Z"),
        datasetCutoffAt: new Date("2026-01-01T00:00:00.000Z"),
        entryOpenedAt: new Date("2026-01-01T00:15:00.000Z"),
        executionEnvironment: "bitget-live",
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const { adapter, orders } = makeTrackingFuturesAdapter();
    let killReason = "";
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(killReason),
      engage: (reason) =>
        Effect.sync(() => {
          killReason = reason;
        }),
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    expect(result.note).toContain("LIVE POSITION MISMATCH");
    expect(orders).toHaveLength(0);
    expect(killReason).toContain(
      "local state exists without exchange position",
    );
  });

  it("clears a stale killed flag once the reconciliation matches (transient mismatch)", async () => {
    // Regression 2026-08-09: a phantom exchange position set killed=true;
    // after the exchange position vanished, the sticky flag held the soak
    // forever ("kill switch active") with a clean state.
    const repo = new InMemoryPaperRepository();
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(20),
        peakCapital: money(20),
        paused: 0,
        side: null,
        entryPrice: money(0),
        entryOrderId: undefined,
        entryFilledQty: undefined,
        entryFee: undefined,
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: true,
        lastTimestamp: null,
        updatedAt: new Date(),
      } satisfies GridPaperState),
    );
    const { adapter } = makeTrackingFuturesAdapter();
    const killSwitch: KillSwitchService = {
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      engage: () => Effect.void,
      disengage: () => Effect.void,
    };

    const result = await runWithRepo(
      makeOptions({ isLive: true, gridPauseAfterLossBars: 0 }),
      repo,
      makeCandles(20, 1000, "oscillate"),
      adapter,
      makeRiskGuard(),
      makeCircuitBreaker(),
      killSwitch,
    );

    // A clean reconciliation (no local side, no exchange position) clears
    // the stale kill flag instead of holding forever.
    expect(result.note).not.toContain("kill switch active");
    expect(result.note).not.toContain("MISMATCH");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.killed).toBe(false);
  });

  it("does not clear a live position when the close has no exchange fill", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter(false);
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });

    await runWithRepo(opts, repo, candles, adapter);
    let caught: ExchangeError | null = null;
    for (let attempt = 0; attempt < 10 && caught === null; attempt++) {
      try {
        await runWithRepo(opts, repo, candles, adapter);
      } catch (error) {
        if (error instanceof ExchangeError) caught = error;
      }
    }

    expect(caught instanceof ExchangeError).toBe(true);
    expect(closes.length).toBeGreaterThan(0);
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBe("long");
    expect(
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      ),
    ).toHaveLength(0);
  });

  // state-machines.md RISK-04b: a live exit the venue did not confirm must
  // stop NEW risk. The position is still open on the exchange, so re-entering
  // while the close keeps failing turns one stuck order into two positions.
  it("latches the account when a live close is not confirmed", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter } = makeTrackingFuturesAdapter(false);
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });

    await runWithRepo(opts, repo, candles, adapter);
    let caught: ExchangeError | null = null;
    for (let attempt = 0; attempt < 10 && caught === null; attempt++) {
      try {
        await runWithRepo(opts, repo, candles, adapter);
      } catch (error) {
        if (error instanceof ExchangeError) caught = error;
      }
    }

    expect(caught instanceof ExchangeError).toBe(true);
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    // Still open (the close never confirmed) AND latched against new risk.
    expect(state?.side).toBe("long");
    expect(state?.killed).toBe(true);
  });

  // state-machines.md RISK-04a: the exit row and the flat state are one unit.
  it("does not book a grid exit whose state write failed", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });
    const failing = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(failing, {
      // The atomic write is the only way a trade can be recorded, so a failure
      // here must leave the ledger with no exit row at all.
      recordGridExit: () =>
        Effect.fail(
          new PaperTradingRepositoryError("disk full (test injection)"),
        ),
    });

    await runWithRepo(opts, failing, candles, adapter);
    let caught: PaperTradingRepositoryError | null = null;
    for (let attempt = 0; attempt < 10 && caught === null; attempt++) {
      try {
        await runWithRepo(opts, failing, candles, adapter);
      } catch (error) {
        if (error instanceof PaperTradingRepositoryError) caught = error;
      }
    }

    expect(caught instanceof PaperTradingRepositoryError).toBe(true);
    expect(
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      ),
    ).toHaveLength(0);
    // Finding 2: the confirmed exit is retained as a recovery payload (with
    // its venue order identity) instead of vanishing with the rollback.
    expect(repo.confirmedCloseRecoveries).toHaveLength(1);
    expect(repo.confirmedCloseRecoveries[0]?.id).toContain("grid-close:");
    expect(repo.confirmedCloseRecoveries[0]?.payload).toContain("exitOrderId");
  });

  it("treats grid writer contention during close booking as backoff, not a kill-switch failure", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });
    const busy = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(busy, {
      recordGridExit: () =>
        Effect.fail(
          new PaperTradingRepositoryError(
            "grid ledger writer contention (test injection)",
            undefined,
            GRID_LEDGER_WRITER_BUSY,
          ),
        ),
    });
    let engagements = 0;
    const killSwitch: KillSwitchService = {
      ...makeKillSwitch(),
      engage: () =>
        Effect.sync(() => {
          engagements++;
        }),
    };

    let busyResult: Awaited<ReturnType<typeof runWithRepo>> | null = null;
    for (let attempt = 0; attempt < 10 && busyResult === null; attempt++) {
      const result = await runWithRepo(
        opts,
        busy,
        candles,
        adapter,
        undefined,
        undefined,
        killSwitch,
      );
      if (result.note.includes("grid ledger writer busy")) busyResult = result;
    }

    expect(busyResult).not.toBeNull();
    expect(busyResult?.action).toBe("hold");
    expect(closes.length).toBeGreaterThan(0);
    expect(engagements).toBe(0);
    expect(repo.confirmedCloseRecoveries).toHaveLength(1);
    expect(
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      ),
    ).toHaveLength(0);

    const replayBusyResult = await runWithRepo(
      opts,
      busy,
      candles,
      adapter,
      undefined,
      undefined,
      killSwitch,
    );
    expect(replayBusyResult.action).toBe("hold");
    expect(replayBusyResult.note).toContain(
      "confirmed-exit recovery replay deferred",
    );
    expect(closes).toHaveLength(1);
    expect(engagements).toBe(0);
  });

  // PR #490 finding 1: the breaker write used to run AFTER the exit commit
  // with no durable link — a failure there lost the daily-loss accumulation
  // permanently (flat state cannot replay it). Now recordGridExit commits a
  // pending notification in the same transaction and the next iteration
  // drains it idempotently before processing any new bar.
  it("replays a committed exit's breaker notification after a breaker write failure", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ gridPauseAfterLossBars: 0 });
    const records: Array<{ pnl: number; id?: string }> = [];
    let failBreaker = true;
    const breaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: (pnl, _baseline, id) =>
        failBreaker
          ? Effect.fail(new CircuitBreakerError("disk full (test injection)"))
          : Effect.sync(() => {
              records.push({
                pnl: pnl instanceof Decimal ? toNumber(pnl) : pnl,
                id,
              });
            }),
      reset: () => Effect.void,
    };
    const run = () =>
      runWithRepo(opts, repo, candles, undefined, makeRiskGuard(), breaker);

    // Phase 1 (breaker down): the first closing iteration commits the exit
    // and its pending notification; the immediate breaker delivery fails
    // but must NOT abort the iteration (finding 1 — entries blocked, exits
    // still booked), and the pending row must survive for the next drain.
    let sawClose = false;
    for (let i = 0; i < 10 && !sawClose; i++) {
      const result = await run();
      if (result.action === "closed") sawClose = true;
    }
    expect(sawClose).toBe(true);
    expect(repo.pendingBreakerNotifications).toHaveLength(1);
    const pendingId = repo.pendingBreakerNotifications[0]!.id;
    const pendingPnl = toNumber(
      repo.pendingBreakerNotifications[0]!.realizedPnl,
    );

    // Phase 2 (breaker back, "restart"): the next iteration drains the
    // pending notification exactly once, by id, and clears it.
    failBreaker = false;
    await run();
    expect(records.filter((r) => r.id === pendingId)).toEqual([
      { pnl: pendingPnl, id: pendingId },
    ]);
    expect(
      repo.pendingBreakerNotifications.filter((n) => n.id === pendingId),
    ).toHaveLength(0);

    // Phase 3: further iterations never re-apply the same notification.
    await run();
    expect(records.filter((r) => r.id === pendingId)).toHaveLength(1);
  });

  // PR #490 re-review finding 1: a failed breaker drain blocks ENTRIES, not
  // stops. With a pending notification that cannot drain and an OPEN
  // position, the iteration must still evaluate the exit and book it —
  // pre-fix it threw CircuitBreakerError before ever loading the position.
  it("evaluates exits for an open position when the breaker drain fails", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ gridPauseAfterLossBars: 0 });
    // Open a position with a healthy breaker first.
    await runWithRepo(opts, repo, candles);
    const opened = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(opened?.side).not.toBeNull();
    // Seed an undrainable pending notification (as if symbol A's commit
    // landed but its breaker write keeps failing).
    repo.pendingBreakerNotifications.push({
      id: "stuck-notification",
      realizedPnl: money(-5),
      startOfDayCapital: money(20),
      date: new Date().toISOString().slice(0, 10),
    });
    const failingBreaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: () =>
        Effect.fail(new CircuitBreakerError("disk full (test injection)")),
      reset: () => Effect.void,
    };
    let closed = false;
    for (let i = 0; i < 10 && !closed; i++) {
      const result = await runWithRepo(
        opts,
        repo,
        candles,
        undefined,
        makeRiskGuard(),
        failingBreaker,
      );
      if (result.action === "closed") closed = true;
    }
    expect(closed).toBe(true);
    // The stuck notification was retained, not dropped or applied.
    expect(repo.pendingBreakerNotifications.map((n) => n.id)).toContain(
      "stuck-notification",
    );
  });

  // Order preservation: a stuck earlier notification (-2% class) must
  // block delivery of a later exit's notification; applying the later
  // exit first could miss the latch the in-order sequence trips.
  it("never delivers a later exit ahead of a stuck earlier notification", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ gridPauseAfterLossBars: 0 });
    await runWithRepo(opts, repo, candles);
    const opened = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(opened?.side).not.toBeNull();
    repo.pendingBreakerNotifications.push({
      id: "stuck-earlier",
      realizedPnl: money(-5),
      startOfDayCapital: money(20),
      date: new Date().toISOString().slice(0, 10),
    });
    const applied: string[] = [];
    const selectiveBreaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: (_pnl, _baseline, id) =>
        id === "stuck-earlier"
          ? Effect.fail(new CircuitBreakerError("disk full (test injection)"))
          : Effect.sync(() => {
              applied.push(id ?? "");
            }),
      reset: () => Effect.void,
    };
    let closed = false;
    for (let i = 0; i < 10 && !closed; i++) {
      const result = await runWithRepo(
        opts,
        repo,
        candles,
        undefined,
        makeRiskGuard(),
        selectiveBreaker,
      );
      if (result.action === "closed") closed = true;
    }
    expect(closed).toBe(true);
    const booked = (
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      )
    )[0]!;
    expect(applied).not.toContain(booked.id);
    expect(repo.pendingBreakerNotifications.map((n) => n.id)).toEqual([
      "stuck-earlier",
      booked.id,
    ]);
  });

  it("blocks new entries while the breaker drain fails (flat)", async () => {
    const repo = new InMemoryPaperRepository();
    repo.pendingBreakerNotifications.push({
      id: "stuck-flat",
      realizedPnl: money(-5),
      startOfDayCapital: money(20),
      date: new Date().toISOString().slice(0, 10),
    });
    const failingBreaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: () =>
        Effect.fail(new CircuitBreakerError("disk full (test injection)")),
      reset: () => Effect.void,
    };
    const result = await runWithRepo(
      makeOptions(),
      repo,
      makeCandles(20, 1000, "oscillate"),
      undefined,
      makeRiskGuard(),
      failingBreaker,
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("entries blocked");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side ?? null).toBeNull();
  });

  // Finding 2: a venue-confirmed close whose first commit attempts fail is
  // booked by retrying the SAME trade — exactly one venue close order.
  it("retries the local commit of a confirmed grid exit without a second venue order", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });
    let failuresLeft = 2;
    const flaky = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(flaky, {
      recordGridExit: (trade: GridPaperTrade, state: GridPaperState) =>
        failuresLeft-- > 0
          ? Effect.fail(
              new PaperTradingRepositoryError("disk full (test injection)"),
            )
          : repo.recordGridExit(trade, state),
    });
    let closed = false;
    for (let i = 0; i < 10 && !closed; i++) {
      try {
        const result = await runWithRepo(opts, flaky, candles, adapter);
        if (result.action === "closed") closed = true;
      } catch {
        // Pre-fix the failed commit threw and the next iteration re-closed
        // at the venue; the retry must make the first close stick.
      }
    }
    expect(closed).toBe(true);
    expect(closes).toHaveLength(1);
    expect(
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      ),
    ).toHaveLength(1);
  });

  // Finding 3: immediate breaker delivery uses the COMMITTED baseline from
  // recordGridExit's transaction, not the stale pre-close fallback read
  // (750 here) another grid had already superseded with 1000.
  it("delivers the committed baseline on immediate breaker delivery", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({
      gridPauseAfterLossBars: 0,
      initialCapital: 1000,
    });
    const stale = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(stale, {
      getStartOfDayCapital: (
        _date: Date,
        _currentCapital: ReturnType<typeof money>,
      ) => Effect.succeed(money(750)),
    });
    const delivered: Array<{
      pnl: number;
      baseline: number;
      id?: string;
      date?: string;
    }> = [];
    const breaker: CircuitBreakerService = {
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: (pnl, baseline, id, date) =>
        Effect.sync(() => {
          delivered.push({
            pnl: pnl instanceof Decimal ? toNumber(pnl) : pnl,
            baseline:
              baseline instanceof Decimal ? toNumber(baseline) : baseline,
            id,
            date,
          });
        }),
      reset: () => Effect.void,
    };
    let closedTrade: GridPaperTrade | undefined;
    for (let i = 0; i < 10 && closedTrade === undefined; i++) {
      await runWithRepo(
        opts,
        stale,
        candles,
        undefined,
        makeRiskGuard(),
        breaker,
      );
      const trades = await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      );
      closedTrade = trades[0];
    }
    expect(closedTrade).toBeDefined();
    const record = delivered.find((d) => d.id === closedTrade!.id);
    expect(record).toBeDefined();
    expect(record!.baseline).toBe(toNumber(closedTrade!.capitalBefore));
    expect(record!.baseline).not.toBe(750);
    expect(record!.date).toBe(closedTrade!.closedAt.toISOString().slice(0, 10));
  });

  it("does not clear a live position when the close fill is on the wrong side", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter } = makeTrackingFuturesAdapter(true);
    const wrongSideAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "close-bogus",
          symbol: req.symbol,
          // The opening side, not the reducing side: recording this as the
          // exit would clear the ledger while the exchange keeps the position.
          side: req.side === "sell" ? "buy" : "sell",
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(1000),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ isLive: true, gridPauseAfterLossBars: 0 });

    await runWithRepo(opts, repo, candles, wrongSideAdapter);
    let caught: ExchangeError | null = null;
    for (let attempt = 0; attempt < 10 && caught === null; attempt++) {
      try {
        await runWithRepo(opts, repo, candles, wrongSideAdapter);
      } catch (error) {
        if (error instanceof ExchangeError) caught = error;
      }
    }

    expect(caught instanceof ExchangeError).toBe(true);
    expect(caught?.reason).toContain("is not the reducing side");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBe("long");
    expect(
      await Effect.runPromise(
        repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
      ),
    ).toHaveLength(0);
  });

  it("closes a live position at liquidation before killing local state", async () => {
    const repo = new InMemoryPaperRepository();
    const { adapter, closes } = makeTrackingFuturesAdapter(true, {
      symbol: "ETH/USDT",
      side: "long",
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      leverage: 10,
      quantity: money("0.01"),
      available: money("0.01"),
      entryPrice: money(1000),
      marginCoin: "USDT",
    });
    const baseCandles = makeCandles(20, 1000, "oscillate");
    const lastCandle = baseCandles.at(-1);
    if (lastCandle === undefined) throw new Error("fixture is empty");
    const candles = [
      ...baseCandles.slice(0, -1),
      { ...lastCandle, high: 1001, low: 800, close: 1000 },
    ];
    const openedAt = new Date("2026-08-01T00:00:00.000Z");
    await Effect.runPromise(
      repo.saveGridState({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        capital: money(1000),
        peakCapital: money(1000),
        paused: 0,
        side: "long",
        entryPrice: money(1000),
        entryOrderId: "entry-live",
        entryFilledQty: money("0.01"),
        entryFee: money("0.01"),
        entryFillSource: "live",
        strategyConfigFingerprint: liveTestFingerprint(
          makeOptions({ isLive: true, leverage: 10 }),
        ),
        cohortId: "test-liquidation-cohort",
        candidateLockAt: new Date("2026-08-01T00:00:00.000Z"),
        datasetCutoffAt: new Date("2026-08-01T00:00:00.000Z"),
        entryOpenedAt: openedAt,
        executionEnvironment: "bitget-live",
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 10,
        killed: false,
        lastTimestamp: null,
        updatedAt: openedAt,
      }),
    );

    const result = await runWithRepo(
      makeOptions({ isLive: true, leverage: 10 }),
      repo,
      candles,
      adapter,
    );

    expect(result.action).toBe("closed");
    expect(closes).toHaveLength(1);
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side).toBeNull();
    expect(state?.killed).toBe(true);
    const trades = await Effect.runPromise(
      repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 10),
    );
    expect(trades[0]?.exitReason).toBe("liquidation");
    expect(trades[0]?.fillSource).toBe("live");
  });

  it("chop gate blocks entries in a trending market and allows them in chop", async () => {
    const trendRepo = new InMemoryPaperRepository();
    const trendCandles = makeCandles(80, 1000, "trendUp");
    const gatedTrend = await runWithRepo(
      makeOptions({ chopGateAdxThreshold: 25 }),
      trendRepo,
      trendCandles,
    );
    expect(gatedTrend.action).toBe("hold");
    expect(gatedTrend.note).toContain("chop gate active");

    // Low-ADX chop: gentle sine oscillation (ADX ≈ 10, verified vs indicators).
    const chopCandles: Candle[] = [];
    for (let i = 0; i < 80; i++) {
      const close = 1000 * (1 + 0.008 * Math.sin((2 * Math.PI * i) / 8));
      const open = i === 0 ? close : chopCandles[i - 1].close;
      chopCandles.push({
        exchange: "binance",
        symbol: "ETH/USDT",
        timeframe: "15m",
        open,
        high: Math.max(open, close) * 1.0005,
        low: Math.min(open, close) * 0.9995,
        close,
        volume: 10,
        timestamp: new Date(Date.now() - (80 - i) * 900_000),
      });
    }
    const chopRepo = new InMemoryPaperRepository();
    let opens = 0;
    for (let k = 0; k < 10; k++) {
      const r = await runWithRepo(
        makeOptions({
          chopGateAdxThreshold: 25,
          gridStepPct: 0.5,
          replayBars: 8,
        }),
        chopRepo,
        chopCandles,
      );
      if (r.action === "opened") opens++;
    }
    expect(opens).toBeGreaterThan(0);
  });

  it("chop-gated iterations advance the replay pointer (no stall)", async () => {
    const repo = new InMemoryPaperRepository();
    const trendCandles = makeCandles(80, 1000, "trendUp");
    const opts = makeOptions({ chopGateAdxThreshold: 25, replayBars: 40 });

    await runWithRepo(opts, repo, trendCandles);
    const first = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(first).not.toBeNull();
    const firstTs = first!.lastTimestamp?.getTime() ?? 0;
    expect(firstTs).toBeGreaterThan(0);

    await runWithRepo(opts, repo, trendCandles);
    const second = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    const secondTs = second!.lastTimestamp?.getTime() ?? 0;
    expect(secondTs).toBeGreaterThan(firstTs);
  });

  it("rounds a live grid entry qty UP to the contract step and passes the raised leverage", async () => {
    // $10 account, 50% allocation cap, 2x: the raw qty 5/1001 = 0.004995 BTC
    // is below the 0.005 minQty/step, so the entry is raised to 0.005 BTC
    // (notional $5.01, margin $2.50 at 2x <= $5 cap) and ordered at 2x.
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const leverages: number[] = [];
    const trackingAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      setLeverage: (_symbol, _productType, _marginMode, leverage) =>
        Effect.sync(() => {
          leverages.push(leverage);
        }),
    };
    const candles = makeCandles(20, 1000, "oscillate");

    const result = await runWithRepo(
      makeOptions({
        isLive: true,
        symbol: "BTC/USDT:USDT",
        initialCapital: 10,
        maxPositionPct: 50,
        leverage: 2,
        contractSpecs: { minQty: 0.005, qtyStep: 0.005, minTradeUSDT: 5 },
      }),
      repo,
      candles,
      trackingAdapter,
    );

    expect(result.action).toBe("opened");
    expect(orders[0]?.size).toBeCloseTo(0.005, 4);
    expect(leverages).toContain(2);
  });

  it("skips a live grid entry (no order) when the min orderable margin exceeds the cap", async () => {
    // Same $10/50% account at 1x: the 0.01 BTC minimum needs $9.90 of margin
    // = 99% of capital > 50% cap -> RISK BLOCKED (orderability), no order.
    const repo = new InMemoryPaperRepository();
    const { adapter, orders } = makeTrackingFuturesAdapter();
    const candles = makeCandles(20, 1000, "oscillate");

    const result = await runWithRepo(
      makeOptions({
        isLive: true,
        symbol: "BTC/USDT:USDT",
        initialCapital: 10,
        maxPositionPct: 50,
        leverage: 1,
        contractSpecs: { minQty: 0.01, qtyStep: 0.01, minTradeUSDT: 5 },
      }),
      repo,
      candles,
      adapter,
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("orderability");
    expect(orders).toHaveLength(0);
  });

  it("skips a simulated grid entry when the min orderable margin exceeds the cap", async () => {
    // The simulated adapter fills any positive size, masking exchange
    // rejections — the engine must skip with a note instead of "opening" an
    // unorderable position. Same account as the live skip case above.
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");

    const result = await runWithRepo(
      makeOptions({
        symbol: "BTC/USDT:USDT",
        initialCapital: 10,
        maxPositionPct: 50,
        leverage: 1,
        contractSpecs: { minQty: 0.01, qtyStep: 0.01, minTradeUSDT: 5 },
      }),
      repo,
      candles,
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("orderability");
    expect(result.side).toBeNull();
  });

  // OD1 (review 6309269704 outside-diff): a booked Grid close already
  // committed trade+state in recordGridExit; a failing SECOND state
  // write in finalize must not turn the booked close into a skip.
  it("reports a booked grid close even when the finalize state write fails", async () => {
    const repo = new InMemoryPaperRepository();
    const candles = makeCandles(20, 1000, "oscillate");
    const opts = makeOptions({ gridPauseAfterLossBars: 0 });
    // Run until a position is open.
    for (let i = 0; i < 10; i++) {
      await runWithRepo(opts, repo, candles);
      const state = await Effect.runPromise(
        repo.getGridState("binance", "ETH/USDT", "15m"),
      );
      if (state?.side !== null && state?.side !== undefined) break;
    }
    const open = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(open?.side).not.toBeNull();
    // Fail exactly the next saveGridState (the finalize upsert).
    const original = repo.saveGridState.bind(repo);
    let armed = true;
    repo.saveGridState = (state: GridPaperState) => {
      if (armed) {
        armed = false;
        return Effect.fail(
          new PaperTradingRepositoryError(
            "finalize save boom (test injection)",
          ),
        );
      }
      return original(state);
    };
    let closedResult: Awaited<ReturnType<typeof runWithRepo>> | undefined;
    for (let i = 0; i < 10 && closedResult === undefined; i++) {
      const result = await runWithRepo(opts, repo, candles);
      if (result.action === "closed") closedResult = result;
    }
    expect(closedResult?.action).toBe("closed");
    const trades = await Effect.runPromise(
      repo.listRecentGridTrades("binance", "ETH/USDT", "15m", 100),
    );
    expect(trades.length).toBeGreaterThan(0);
  });

  // OD2 (review 6309269704 outside-diff): a flat paper Grid entry stays
  // blocked while the GLOBAL recovery kill switch is engaged, even when
  // the reloaded state has killed:false.
  it("blocks paper grid entries while the global kill switch is engaged", async () => {
    const repo = new InMemoryPaperRepository();
    const engagedKillSwitch = {
      engage: () => Effect.void,
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(true),
      getReason: () => Effect.succeed("recovery latched (test)"),
    };
    const result = await runWithRepo(
      makeOptions(),
      repo,
      makeCandles(20, 1000, "oscillate"),
      undefined,
      makeRiskGuard(),
      makeCircuitBreaker(),
      engagedKillSwitch,
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("kill switch active");
    const state = await Effect.runPromise(
      repo.getGridState("binance", "ETH/USDT", "15m"),
    );
    expect(state?.side ?? null).toBeNull();
  });
});
