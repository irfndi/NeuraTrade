/**
 * Flow Ignition — live trade engine tests.
 *
 * Fake adapter/repo/gateway/risk services (no DB, no network). Asserts the
 * engine's observable contracts:
 *  1. entry when the flow signal clears the threshold (LONG and SHORT);
 *  2. no entry below the threshold;
 *  3. ATR stop closes at the stop price;
 *  4. time exit closes at exitAt;
 *  5. OFI-flip emergency closes;
 *  6. kill-switch engaged blocks entry and holds;
 *  7. live-position mismatch engages the kill switch;
 *  8. state persists across iterations (reload resumes the position);
 *  9. size rounds to the exchange step (contract-spec logic).
 */

import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { money } from "../utils/money.js";
import type { CandleLike } from "./types.js";
import {
  iterateFlowTrade,
  freshFlowTradeState,
  type FlowTradeOptions,
} from "./flow-trade.js";
import type {
  MarketDataError,
  MarketDataGatewayService,
} from "../market-data/gateway.js";
import type { Candle } from "../market-data/types.js";
import type {
  ClosePositionRequest,
  FuturesExchangeAdapterService,
  FuturesOrderFill,
  FuturesOrderRequest,
  FuturesPosition,
} from "../exchange/futures-adapter.js";
import {
  PaperTradingRepositoryError,
  type PaperTradingRepositoryService,
} from "../paper-trading/repository.js";
import type { FlowTradeState } from "./flow-trade.js";
import type { KillSwitchService } from "../risk/kill-switch.js";
import type { CircuitBreakerService } from "../risk/circuit-breaker.js";
import {
  RiskError,
  type RiskContext,
  type RiskGuardService,
} from "../risk/guards.js";
import type { ContractSizeSpec } from "../paper-trading/types.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeGateway implements MarketDataGatewayService {
  candles: Candle[] = [];
  funding = [] as { ts: number; fundingRate: number }[];

  /** Load CandleLike fixtures as full Candle rows for the fake. */
  load(candles: readonly CandleLike[]): void {
    this.candles = candles.map((c) => ({
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      timeframe: "5m",
      ...c,
    }));
  }

  fetchTick = () => Effect.die(new Error("unused in flow-trade tests"));
  fetchOHLCV = (
    _exchange: string,
    _symbol: string,
    _timeframe: string,
    limit: number,
  ): Effect.Effect<readonly Candle[], MarketDataError, never> =>
    Effect.succeed(this.candles.slice(-limit));
  fetchOrderBook = () => Effect.die(new Error("unused in flow-trade tests"));
  fetchSymbols = () => Effect.die(new Error("unused in flow-trade tests"));
  fetchDemoSymbols = () => Effect.die(new Error("unused in flow-trade tests"));
  fetch24hrVolumes = () => Effect.die(new Error("unused in flow-trade tests"));
  fetchFundingRates = () =>
    Effect.succeed(
      this.funding.map((r) => ({
        exchange: "bybit-futures",
        symbol: "TESTUSDT",
        fundingRate: r.fundingRate,
        timestamp: new Date(r.ts),
      })),
    );
}

class FakeRepo implements PaperTradingRepositoryService {
  oi = [] as { ts: number; oi: number; oiValue?: number }[];
  state: FlowTradeState | null = null;

  ensureTables = () => Effect.void;
  getOpenPosition = () => Effect.die(new Error("unused"));
  saveOpenPosition = () => Effect.die(new Error("unused"));
  closePosition = () => Effect.die(new Error("unused"));
  scaleOutPosition = () => Effect.die(new Error("unused"));
  getPortfolio = () => Effect.die(new Error("unused"));
  setPortfolio = () => Effect.die(new Error("unused"));
  listRecentTrades = () => Effect.die(new Error("unused"));
  /** Every daily-risk read's (date, pool), to assert one-date/pool scope. */
  dailyReads: Array<{
    readonly kind: "baseline" | "pnl" | "count";
    readonly date?: Date;
    readonly pool?: string;
  }> = [];
  countTradesForDate: PaperTradingRepositoryService["countTradesForDate"] = (
    date,
    pool,
  ) => {
    this.dailyReads.push({ kind: "count", date, pool });
    return Effect.succeed(this.tradesToday);
  };
  getTodayRealizedPnl: PaperTradingRepositoryService["getTodayRealizedPnl"] = (
    date,
    pool,
  ) => {
    this.dailyReads.push({ kind: "pnl", date, pool });
    return Effect.succeed(money(this.realizedPnlToday));
  };
  getStartOfDayCapital = (
    date: Date,
    currentCapital: ReturnType<typeof money>,
    pool?: string,
  ) => {
    this.dailyReads.push({ kind: "baseline", date, pool });
    return Effect.succeed(currentCapital);
  };
  /** Set by tests that assert what the risk guard is handed. */
  tradesToday = 0;
  realizedPnlToday = 0;
  getGridState = () => Effect.die(new Error("unused"));
  saveGridState = () => Effect.die(new Error("unused"));
  getLadderState = () => Effect.die(new Error("unused"));
  saveLadderState = () => Effect.die(new Error("unused"));
  resetGridState = () => Effect.die(new Error("unused"));
  recordGridTrade = () => Effect.die(new Error("unused"));
  recordGridExit = () => Effect.die(new Error("unused"));
  listRecentGridTrades = () => Effect.die(new Error("unused"));
  listAllGridTrades = () => Effect.die(new Error("unused"));
  listWatchlist = () => Effect.die(new Error("unused"));
  upsertWatchlist = () => Effect.die(new Error("unused"));
  clearWatchlist = () => Effect.die(new Error("unused"));
  replaceWatchlist = () => Effect.die(new Error("unused"));

  getOpenInterest = () =>
    Effect.succeed(
      this.oi.map((r) => ({
        exchange: "bybit-futures",
        symbol: "TESTUSDT",
        timeframe: "5m",
        ts: r.ts,
        oi: r.oi,
        oiValue: r.oiValue ?? 0,
      })),
    );
  getFlowTradeState = () => Effect.succeed(this.state);
  saveFlowTradeState = (state: FlowTradeState) =>
    Effect.sync(() => {
      this.state = { ...state };
    });
  clearFlowTradeState = () =>
    Effect.sync(() => {
      this.state = null;
    });
  flowTrades = [] as Array<{
    readonly capitalAfter: number;
    readonly exitPrice: number;
    readonly exchange: string;
    readonly symbol: string;
    readonly closedAt: Date;
    readonly pnl: number;
    readonly qty?: number;
    readonly pnlDecimal?: string;
    readonly capitalAfterDecimal?: string;
    readonly exitOrderId?: string;
  }>;
  /** Number of recordFlowClose calls to fail first (finding 8 tests). */
  recordFlowCloseFailsRemaining = 0;
  /** Confirmed-close recovery payloads (finding 8). */
  recoveries: Array<{
    id: string;
    engine: string;
    exchange: string;
    symbol: string;
    payload: string;
    createdAt: string;
  }> = [];
  saveConfirmedCloseRecovery = (recovery: (typeof this.recoveries)[number]) =>
    Effect.sync(() => {
      this.recoveries.push(recovery);
    });
  listConfirmedCloseRecoveries = (
    engine: string,
    exchange: string,
    symbol: string,
  ) =>
    Effect.succeed(
      this.recoveries.filter(
        (r) =>
          r.engine === engine && r.exchange === exchange && r.symbol === symbol,
      ),
    );
  deleteConfirmedCloseRecovery = (id: string) =>
    Effect.sync(() => {
      this.recoveries = this.recoveries.filter((r) => r.id !== id);
    });
  // Mirror the real repository: the close persists a FLAT state carrying
  // capitalAfter (PR #490 finding 5), so getFlowTradeState after a close
  // returns capitalAfter rather than null.
  recordFlowClose = (
    trade: (typeof this.flowTrades)[number],
    _exchange?: string,
    _symbol?: string,
    peakDec?: ReturnType<typeof money>,
    recoveryId?: string,
  ) => {
    if (this.recordFlowCloseFailsRemaining > 0) {
      this.recordFlowCloseFailsRemaining--;
      return Effect.fail(
        new PaperTradingRepositoryError("db gone (test injection)"),
      );
    }
    return Effect.sync(() => {
      this.flowTrades.push(trade);
      if (recoveryId !== undefined) {
        this.recoveries = this.recoveries.filter((r) => r.id !== recoveryId);
      }
      this.state = {
        exchange: trade.exchange,
        symbol: trade.symbol,
        side: null,
        entryPrice: null,
        qty: null,
        entryTime: null,
        stopPrice: null,
        lastPeak: null,
        exitAt: null,
        orderId: null,
        capital: trade.capitalAfter,
        capitalDecimal: trade.capitalAfterDecimal,
        peakCapital:
          peakDec === undefined
            ? trade.capitalAfter
            : Number(peakDec.toString()),
        peakCapitalDecimal: peakDec?.toString(),
        atr: null,
        stage: null,
        entryOfiSign: null,
        lastPrice: trade.exitPrice,
        killed: false,
        updatedAt: trade.closedAt.getTime(),
      };
    });
  };
  recordFlowPartialFillFailsRemaining = 0;
  recordFlowPartialFill = (
    trade: (typeof this.flowTrades)[number],
    heldState: FlowTradeState,
    _peakDec?: ReturnType<typeof money>,
    recoveryId?: string,
  ) => {
    if (this.recordFlowPartialFillFailsRemaining > 0) {
      this.recordFlowPartialFillFailsRemaining--;
      return Effect.fail(
        new PaperTradingRepositoryError("db gone (test injection)"),
      );
    }
    return Effect.sync(() => {
      this.flowTrades.push(trade);
      if (recoveryId !== undefined) {
        this.recoveries = this.recoveries.filter((r) => r.id !== recoveryId);
      }
      this.state = { ...heldState };
    });
  };
  recordLadderTrades = () => Effect.die(new Error("unused"));
  recordLadderClose = () => Effect.die(new Error("unused"));
  listPendingBreakerNotifications = () => Effect.succeed([]);
  deleteBreakerNotification = () => Effect.void;
}

class FakeAdapter implements FuturesExchangeAdapterService {
  positions = new Map<string, { side: "long" | "short"; quantity: number }>();
  orders: Array<{ side: string; size: number; price?: number }> = [];
  fills = [] as FuturesOrderFill[];
  closed: Array<{ side: string; size: number }> = [];

  placeOrder = (request: FuturesOrderRequest) => {
    const self = this;
    return Effect.sync(() => {
      const size = Number(request.size.toFixed(8));
      self.orders.push({
        side: request.side,
        size,
        price: request.price ? Number(request.price) : undefined,
      });
      const fillPrice = request.price ? Number(request.price) : 100;
      self.positions.set(request.symbol, {
        side: request.side === "buy" ? "long" : "short",
        quantity: size,
      });
      const fill: FuturesOrderFill = {
        orderId: `order-${self.orders.length}`,
        symbol: request.symbol,
        side: request.side,
        productType: request.productType,
        marginMode: request.marginMode,
        filledQty: money(size),
        filledPrice: money(fillPrice),
        fee: money(0),
        timestamp: new Date(),
      };
      self.fills.push(fill);
      return fill;
    });
  };
  /** Venue fill price reported by closePosition (PR #490 finding 7 tests). */
  closePrice = 100;
  closeFee = money(0);
  closeReturnsNull = false;
  /** When set, the venue fills only this qty of the close (partial fill). */
  closeFillQty: number | null = null;
  /** When set, the close fill carries this venue timestamp (finding 13). */
  closeTimestamp: Date | null = null;
  closePosition = (request: ClosePositionRequest) => {
    const self = this;
    return Effect.sync(() => {
      self.closed.push({ side: request.side, size: Number(request.size) });
      if (self.closeReturnsNull) return null;
      const pos = self.positions.get(request.symbol);
      if (!pos) return null;
      const filled = self.closeFillQty ?? Number(request.size.toString());
      const remaining = pos.quantity - filled;
      if (remaining > 1e-12) {
        self.positions.set(request.symbol, { ...pos, quantity: remaining });
      } else {
        self.positions.delete(request.symbol);
      }
      return {
        orderId: `close-${self.closed.length}`,
        symbol: request.symbol,
        side: request.side,
        productType: request.productType,
        marginMode: request.marginMode,
        filledQty: money(filled),
        filledPrice: money(self.closePrice),
        fee: self.closeFee,
        timestamp: self.closeTimestamp ?? new Date(),
      };
    });
  };
  getPosition = (symbol: string) => {
    const self = this;
    return Effect.succeed(
      (() => {
        const pos = self.positions.get(symbol);
        if (!pos) return null;
        const p: FuturesPosition = {
          symbol,
          side: pos.side,
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 1,
          quantity: money(pos.quantity),
          available: money(pos.quantity),
          entryPrice: money(100),
          marginCoin: "USDT",
        };
        return p;
      })(),
    );
  };
  getBalance = () => Effect.die(new Error("unused"));
  setLeverage = () => Effect.void;
  setMarginMode = () => Effect.void;
  setPositionMode = () => Effect.void;
}

class FakeRiskGuard implements RiskGuardService {
  blocked = false;
  contexts: RiskContext[] = [];
  check = (ctx: RiskContext) => {
    this.contexts.push(ctx);
    return this.blocked
      ? Effect.fail(
          new RiskError(`risk blocked: capital ${ctx.capital} below minimum`, [
            "capital below minimum",
          ]),
        )
      : Effect.void;
  };
}

class FakeKillSwitch implements KillSwitchService {
  engaged = false;
  reason = "";
  engage = (reason: string) =>
    Effect.sync(() => {
      this.engaged = true;
      this.reason = reason;
    });
  disengage = () =>
    Effect.sync(() => {
      this.engaged = false;
      this.reason = "";
    });
  isEngaged = () => Effect.succeed(this.engaged);
  getReason = () => Effect.succeed(this.reason);
}

class FakeCircuitBreaker implements CircuitBreakerService {
  open = false;
  recordTradeResult = () => Effect.void;
  isOpen = () => Effect.succeed(this.open);
  getReason = () => Effect.succeed("test breaker");
  currentDailyLossPct = () => Effect.succeed(0);
  reset = () => Effect.void;
}

// ---------------------------------------------------------------------------
// Fixtures (ported from flow-backtest.test.ts — proven to generate signals)
// ---------------------------------------------------------------------------

interface Series {
  readonly candles: CandleLike[];
  readonly oi: { ts: number; oi: number }[];
  readonly funding: { ts: number; fundingRate: number }[];
}

function buildSeries(p: {
  bars: number;
  barMs: number;
  startTs: number;
  direction: 1 | -1;
  trendStrength: number;
  acceleration: number;
  oiChange: number;
  oiAcceleration: number;
  volumeRise: number;
  buyBiasFrom: number;
  buyBiasTo: number;
  fundingRate?: number;
}): Series {
  const candles: CandleLike[] = [];
  let price = 100;
  const n = p.bars;
  for (let i = 0; i < n; i++) {
    const frac = i / Math.max(1, n - 1);
    const ret = p.direction * (p.trendStrength + p.acceleration * frac);
    const bias = p.buyBiasFrom + (p.buyBiasTo - p.buyBiasFrom) * frac;
    const denom = 2 * bias - 1;
    const open = price;
    const rangePct = denom !== 0 ? ret / denom : 0.0005;
    const low = open * (1 - Math.abs(rangePct));
    const high = open * (1 + Math.abs(rangePct));
    const close = low + (high - low) * bias;
    const volume = 1000 * (1 + p.volumeRise * frac);
    candles.push({
      open,
      high,
      low,
      close,
      volume,
      timestamp: new Date(p.startTs + i * p.barMs),
    });
    price = close;
  }

  const oi: { ts: number; oi: number }[] = [];
  const oiStep = (15 * 60_000) / p.barMs;
  let oiValue = 10_000;
  for (let k = 0; k < Math.floor(n / oiStep); k++) {
    const frac = k / Math.max(1, Math.floor(n / oiStep) - 1);
    const dOi = p.direction * (p.oiChange + p.oiAcceleration * frac);
    oi.push({ ts: p.startTs + k * 15 * 60_000, oi: oiValue });
    oiValue = oiValue * (1 + dOi);
  }

  const funding: { ts: number; fundingRate: number }[] = [];
  if (p.fundingRate !== undefined) {
    const spanMs = n * p.barMs;
    for (let ts = p.startTs; ts < p.startTs + spanMs; ts += 8 * 3_600_000) {
      funding.push({ ts, fundingRate: p.fundingRate });
    }
  }

  return { candles, oi, funding };
}

const TRENDING = {
  bars: 700, // ~58h of 5m bars — past the 600-bar history limit is fine
  barMs: 300_000,
  // Anchored inside the engine's 3-day OI/funding window (the engine reads
  // OI/funding since now-3d; the backtest-fixture June dates would be
  // filtered out).
  startTs: Date.now() - 3 * 86_400_000,
  direction: 1 as 1 | -1,
  trendStrength: 0.0001,
  acceleration: 0.0006,
  oiChange: 0.0005,
  oiAcceleration: 0.002,
  volumeRise: 3,
  buyBiasFrom: 0.55,
  buyBiasTo: 0.85,
  fundingRate: 0.0001,
};

const COLLAPSING = {
  ...TRENDING,
  direction: -1 as 1 | -1,
  buyBiasFrom: 0.45,
  buyBiasTo: 0.15,
};

function baseOptions(overrides?: Partial<FlowTradeOptions>): FlowTradeOptions {
  return {
    exchange: "bybit-futures",
    symbol: "TESTUSDT",
    timeframe: "5m",
    capital: 1000,
    maxPositionSizePct: 10,
    leverage: 1,
    productType: "USDT-FUTURES",
    marginMode: "crossed",
    holdMinutes: 60,
    isLive: false,
    ...overrides,
  };
}

/** Fixture wired to a long-trending series (last signal LONG). */
function longFixture() {
  const series = buildSeries(TRENDING);
  const gateway = new FakeGateway();
  gateway.load(series.candles);
  gateway.funding = series.funding;
  const repo = new FakeRepo();
  repo.oi = series.oi;
  return { series, gateway, repo };
}

function run(
  repo: FakeRepo,
  gateway: FakeGateway,
  adapter: FakeAdapter,
  riskGuard: FakeRiskGuard,
  killSwitch: FakeKillSwitch,
  circuitBreaker: FakeCircuitBreaker,
  opts: FlowTradeOptions,
) {
  return Effect.runPromise(
    iterateFlowTrade(
      repo,
      gateway,
      adapter,
      riskGuard,
      killSwitch,
      circuitBreaker,
      opts,
    ),
  );
}

const SPEC: ContractSizeSpec = {
  minQty: 0.001,
  qtyStep: 0.001,
  minTradeUSDT: 5,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("flow-trade engine", () => {
  it("enters LONG when the signal clears the threshold", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );

    expect(result.action).toBe("opened");
    expect(result.side).toBe("LONG");
    expect(result.state.entryPrice).toBeGreaterThan(100);
    expect(result.state.stopPrice).toBeLessThan(result.state.entryPrice!);
    expect(result.state.exitAt).toBe(result.state.entryTime! + 60 * 60_000);
    expect(adapter.orders[0]?.side).toBe("buy");
    expect(adapter.positions.get("TESTUSDT")?.side).toBe("long");
    // State persisted after the iteration.
    expect(repo.state?.side).toBe("LONG");
  });

  it("enters SHORT when the mirrored signal clears the threshold", async () => {
    const series = buildSeries(COLLAPSING);
    const gateway = new FakeGateway();
    gateway.load(series.candles);
    gateway.funding = series.funding;
    const repo = new FakeRepo();
    repo.oi = series.oi;
    const adapter = new FakeAdapter();
    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );

    expect(result.action).toBe("opened");
    expect(result.side).toBe("SHORT");
    expect(result.state.stopPrice).toBeGreaterThan(result.state.entryPrice!);
    expect(adapter.orders[0]?.side).toBe("sell");
  });

  it("does not enter when the signal is below the threshold", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions({ threshold: 100 }), // impossibly high → NONE
    );

    expect(result.action).toBe("hold");
    expect(adapter.orders).toHaveLength(0);
    expect(repo.state).toBeNull();
  });

  it("rounds the size to the exchange step via contract-spec logic", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions({ contractSpecs: SPEC }),
    );

    expect(result.action).toBe("opened");
    const size = Number(result.state.qty);
    // Rounded to the step (multiple of 0.001) and never below minQty.
    const steps = size / SPEC.qtyStep;
    expect(Math.abs(Math.round(steps) - steps)).toBeLessThan(1e-6);
    expect(size).toBeGreaterThanOrEqual(SPEC.minQty);
    const orderSteps = adapter.orders[0]!.size / SPEC.qtyStep;
    expect(Math.abs(Math.round(orderSteps) - orderSteps)).toBeLessThan(1e-6);
  });

  it("closes at the ATR stop", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();

    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");
    const stop = opened.state.stopPrice!;

    // Next iteration: flat series below the stop → market close.
    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const fall = Array.from({ length: 60 }, (_, i) => ({
      open: stop * 0.995,
      high: stop * 0.995,
      low: stop * 0.995,
      close: stop * 0.995,
      volume: 1000,
      timestamp: new Date(lastTs + (i + 1) * 300_000),
    }));
    gateway.load(fall);
    repo.oi = [];

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result.action).toBe("closed");
    expect(result.note).toContain("stop");
    expect(adapter.closed[0]?.side).toBe("sell");
    expect(adapter.positions.size).toBe(0);
    // Flat state persisted with capitalAfter (PR #490 finding 5), not deleted.
    expect(repo.state?.side).toBeNull();
    expect(repo.state?.capital).toBe(result.state.capital);
  });

  it("closes at the time exit (exitAt)", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();

    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }), // exitAt = entry time → fires next iteration
    );
    expect(opened.action).toBe("opened");

    // Candles far in the future (well past exitAt) trending up from the
    // current price: stop not hit, OFI sign unchanged → the time exit fires.
    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const base = gateway.candles[gateway.candles.length - 1]!.close;
    const later: CandleLike[] = [];
    let price = base;
    for (let i = 0; i < 60; i++) {
      const low = price * 0.999;
      const high = price * 1.001;
      const close = price * 1.0005; // gentle uptrend, stays above the stop
      later.push({
        open: price,
        high,
        low,
        close,
        volume: 1000,
        timestamp: new Date(lastTs + (i + 1) * 300_000),
      });
      price = close;
    }
    gateway.load(later);
    repo.oi = []; // no OI → zOi = 0 → no emergency exit

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("closed");
    expect(result.note).toContain("time");
    expect(repo.state?.side).toBeNull();
    expect(repo.state?.capital).toBe(result.state.capital);
  });

  it("closes on the OFI-flip emergency when |z_dOI| > 1.5", async () => {
    const { series, gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();

    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");

    // Next window: price declines mildly (stop untouched) with strongly
    // bearish candle flow (OFI sign flips vs the entry's positive OFI) and a
    // hard OI collapse in the final 15m window (|z_dOI| ≫ 1.5). The series
    // spans 60 bars so the z-score history has enough prior samples.
    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const crash: CandleLike[] = [];
    let price = gateway.candles[gateway.candles.length - 1]!.close;
    for (let i = 0; i < 60; i++) {
      const ret = -0.00001; // ~0.001% per bar — far above the stop
      const low = price * (1 - Math.abs(ret) * 2);
      const high = price * (1 + Math.abs(ret) * 0.1);
      const close = low + (high - low) * 0.1; // closes near the low → bearish OFI
      crash.push({
        open: price,
        high,
        low,
        close,
        volume: 5000,
        timestamp: new Date(lastTs + (i + 1) * 300_000),
      });
      price = close;
    }
    gateway.load(crash);
    // OI: continue the entry series' history, then a hard collapse inside the
    // final 15m window (dOi ≈ -0.9 vs an accelerating positive history →
    // z_dOI ≪ -1.5).
    const crashOi = [];
    let oiValue = series.oi[series.oi.length - 1]!.oi;
    for (let k = 0; k < 19; k++) {
      crashOi.push({ ts: lastTs + k * 900_000, oi: oiValue });
      oiValue = oiValue * 1.004;
    }
    crashOi.push({ ts: lastTs + 60 * 300_000, oi: 1000 }); // collapse at series end
    repo.oi = [...series.oi, ...crashOi];

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result.action).toBe("closed");
    expect(result.note).toContain("emergency");
    expect(repo.state?.side).toBeNull();
    expect(repo.state?.capital).toBe(result.state.capital);
  });

  // PR #490 finding 7: realized PnL must come from the VENUE fill, not the
  // signal price. Pre-fix, a LONG entered at ~entry but closing at a venue
  // price far from the signal candle was booked at the signal price.
  it("books flow PnL from the venue fill price and fee, not the signal price", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    const entryPrice = opened.state.entryPrice!;
    const qty = opened.state.qty!;
    const venuePrice = entryPrice + 5;
    adapter.closePrice = venuePrice;
    adapter.closeFee = money(2);

    // Time exit fires (holdMinutes 0); signal price at close is the last
    // candle's close, deliberately different from the venue fill.
    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const base = gateway.candles[gateway.candles.length - 1]!.close;
    const later: CandleLike[] = [];
    let price = base;
    for (let i = 0; i < 60; i++) {
      const close = price * 1.0005;
      later.push({
        open: price,
        high: price * 1.001,
        low: price * 0.999,
        close,
        volume: 1000,
        timestamp: new Date(lastTs + (i + 1) * 300_000),
      });
      price = close;
    }
    gateway.load(later);
    repo.oi = [];

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("closed");
    expect(result.note).toContain("venue fill");
    expect(repo.flowTrades).toHaveLength(1);
    const booked = repo.flowTrades[0]!;
    expect(booked.exitPrice).toBeCloseTo(venuePrice, 6);
    const expectedPnl = (venuePrice - entryPrice) * qty - 2;
    expect(booked.pnl).toBeCloseTo(expectedPnl, 6);
    expect(booked.capitalAfter).toBeCloseTo(1000 + expectedPnl, 6);
    expect(result.state.capital).toBeCloseTo(1000 + expectedPnl, 6);
  });

  // PR #490 finding 7 (null leg): no venue fill, no booked close. The
  // position stays tracked so the next iteration retries the exit.
  it("does not book a close when the venue returns no fill", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    adapter.closeReturnsNull = true;

    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const base = gateway.candles[gateway.candles.length - 1]!.close;
    const later: CandleLike[] = [];
    let price = base;
    for (let i = 0; i < 60; i++) {
      const close = price * 1.0005;
      later.push({
        open: price,
        high: price * 1.001,
        low: price * 0.999,
        close,
        volume: 1000,
        timestamp: new Date(lastTs + (i + 1) * 300_000),
      });
      price = close;
    }
    gateway.load(later);
    repo.oi = [];

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("close not confirmed");
    expect(repo.flowTrades).toHaveLength(0);
    expect(adapter.positions.get("TESTUSDT")?.side).toBe("long");
    expect(repo.state?.side).toBe("LONG");
  });

  // PR #490 finding 6: risk-history read failures must fail closed, not
  // degrade to "0 losses / 0 trades" and approve the entry.
  it("does not enter when a risk-history read fails", async () => {
    for (const failAt of ["pnl", "count"] as const) {
      const { gateway, repo } = longFixture();
      if (failAt === "pnl") {
        repo.getTodayRealizedPnl = () =>
          Effect.fail(
            new PaperTradingRepositoryError("db gone (test injection)"),
          );
      } else {
        repo.countTradesForDate = () =>
          Effect.fail(
            new PaperTradingRepositoryError("db gone (test injection)"),
          );
      }
      const adapter = new FakeAdapter();
      let caughtError: PaperTradingRepositoryError | null = null;
      try {
        await run(
          repo,
          gateway,
          adapter,
          new FakeRiskGuard(),
          new FakeKillSwitch(),
          new FakeCircuitBreaker(),
          baseOptions(),
        );
      } catch (error) {
        caughtError =
          error instanceof PaperTradingRepositoryError ? error : null;
      }
      expect(caughtError).not.toBeNull();
      expect(adapter.orders).toHaveLength(0);
    }
  });

  it("kill-switch engaged blocks entry and holds", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    killSwitch.engaged = true;
    killSwitch.reason = "operator stop";

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("kill switch");
    expect(adapter.orders).toHaveLength(0);
    expect(adapter.positions.size).toBe(0);
    expect(repo.state).toBeNull();
  });

  it("a live-position mismatch engages the kill switch and holds", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();

    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");

    // Exchange loses the position (e.g. liquidation) while state says LONG.
    adapter.positions.delete("TESTUSDT");

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result.action).toBe("hold");
    expect(killSwitch.engaged).toBe(true);
    expect(result.note).toContain("POSITION MISMATCH");
    expect(repo.state?.killed).toBe(true); // sticky latch persisted
  });

  it("persists state across iterations and resumes the position", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();

    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");

    // A brand-new engine instance (fresh adapter/risk fakes) reads the
    // persisted state and continues the SAME position instead of re-entering.
    const adapter2 = new FakeAdapter();
    const result2 = await run(
      repo,
      gateway,
      adapter2,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result2.action).toBe("hold");
    expect(result2.side).toBe("LONG");
    expect(result2.state.entryPrice).toBe(opened.state.entryPrice);
    expect(adapter2.orders).toHaveLength(0); // no double entry
    expect(adapter2.positions.size).toBe(0); // fake adapter2 never entered
  });

  it("starts flat with an empty persisted state and holds on no signal", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions({ threshold: 100 }),
    );
    expect(result.state.side).toBeNull();
    expect(freshFlowTradeState(baseOptions(), 0).side).toBeNull();
    expect(result.state.capital).toBe(1000);
  });

  // PR #490 re-review finding 6: the drawdown guard must see the persisted
  // high-water mark. Seed capital 1100 with a remembered peak of 1250 (the
  // account went 1000→1250→1100); the entry guard must receive peak 1250,
  // and the opened state must preserve it (not reseed from config 1000).
  it("passes the persisted capital peak to the drawdown guard", async () => {
    const { gateway, repo } = longFixture();
    repo.state = {
      ...freshFlowTradeState(baseOptions(), Date.now()),
      side: null,
      capital: 1100,
      peakCapital: 1250,
      peakCapitalDecimal: "1250",
    };
    const adapter = new FakeAdapter();
    const guard = new FakeRiskGuard();
    const result = await run(
      repo,
      gateway,
      adapter,
      guard,
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(result.action).toBe("opened");
    expect(guard.contexts[0]?.peakCapital).toBe(1250);
    expect(guard.contexts[0]?.peakCapitalDecimal?.toString()).toBe("1250");
    expect(result.state.peakCapital).toBe(1250);
  });

  // Finding 7: a partial venue fill (0.4 of 1) is a CONFIRMED fill — persist
  // it, track only the remainder, retry the residual next iteration, and
  // finalize once cumulative fills cover the position. Pre-fix, the partial
  // was discarded, the full qty re-requested, and the capped retry rejected
  // again until the mismatch kill switch dropped both fills.
  it("books a partial close fill and finalizes on the remainder", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    const entryPrice = opened.state.entryPrice!;
    const qty = opened.state.qty!;
    adapter.closePrice = entryPrice + 10;
    adapter.closeFillQty = qty * 0.4;
    {
      const lastTs =
        gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
      const base = gateway.candles[gateway.candles.length - 1]!.close;
      const later: CandleLike[] = [];
      let price = base;
      for (let i = 0; i < 60; i++) {
        const close = price * 1.0005;
        later.push({
          open: price,
          high: price * 1.001,
          low: price * 0.999,
          close,
          volume: 1000,
          timestamp: new Date(lastTs + (i + 1) * 300_000),
        });
        price = close;
      }
      gateway.load(later);
      repo.oi = [];
    }

    const partial = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(partial.action).toBe("hold");
    expect(partial.note).toContain("partial close confirmed");
    // The partial fill is booked NOW as its own dated entry (10 * 0.4qty).
    expect(repo.flowTrades).toHaveLength(1);
    expect(repo.flowTrades[0]?.qty).toBeCloseTo(qty * 0.4, 6);
    expect(repo.flowTrades[0]?.pnl).toBeCloseTo(10 * qty * 0.4, 6);
    expect(repo.state?.qty).toBeCloseTo(qty * 0.6, 6);
    expect(repo.state?.partialFilledQty).toBeCloseTo(qty * 0.4, 6);
    expect(adapter.positions.get("TESTUSDT")?.quantity).toBeCloseTo(
      qty * 0.6,
      6,
    );

    // Venue now fills the remainder; the close finalizes by booking the
    // remainder fill only (partials already booked, never double-counted).
    adapter.closeFillQty = null;
    const final = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(final.action).toBe("closed");
    expect(repo.flowTrades).toHaveLength(2);
    const booked = repo.flowTrades[1]!;
    expect(booked.qty).toBeCloseTo(qty * 0.6, 6);
    expect(booked.pnl).toBeCloseTo(10 * qty * 0.6, 6);
    const totalPnl = repo.flowTrades.reduce((sum, t) => sum + t.pnl, 0);
    expect(totalPnl).toBeCloseTo(10 * qty, 6);
    // The second close requested ONLY the remainder.
    expect(adapter.closed[1]?.size).toBeCloseTo(qty * 0.6, 6);
  });

  // A confirmed partial fill whose booking keeps failing must retain its
  // evidence as a recovery payload (not discard it with a state save),
  // engage the kill switch, and book later without a second venue close.
  it("retains a confirmed partial fill as recovery when booking fails", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    const entryPrice = opened.state.entryPrice!;
    const qty = opened.state.qty!;
    adapter.closePrice = entryPrice + 10;
    adapter.closeFillQty = qty * 0.4;
    repo.recordFlowPartialFillFailsRemaining = 99;
    {
      const lastTs =
        gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
      const base = gateway.candles[gateway.candles.length - 1]!.close;
      const later: CandleLike[] = [];
      let price = base;
      for (let i = 0; i < 60; i++) {
        const close = price * 1.0005;
        later.push({
          open: price,
          high: price * 1.001,
          low: price * 0.999,
          close,
          volume: 1000,
          timestamp: new Date(lastTs + (i + 1) * 300_000),
        });
        price = close;
      }
      gateway.load(later);
      repo.oi = [];
    }

    const failed = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(failed.action).toBe("hold");
    expect(failed.note).toContain("KILL SWITCH ENGAGED");
    expect(failed.note).toContain("partial fill unbooked");
    expect(killSwitch.engaged).toBe(true);
    expect(repo.flowTrades).toHaveLength(0);
    // Finding 14: the persisted kill latch rides the LAST BOOKED state —
    // unbooked post-fill qty/capital never persist without a ledger row.
    expect(repo.state?.killed).toBe(true);
    expect(repo.state?.qty).toBeCloseTo(qty, 6);
    expect(repo.state?.capital).toBeCloseTo(opened.state.capital, 6);
    expect(failed.state.qty).toBeCloseTo(qty, 6);
    expect(failed.state.capital).toBeCloseTo(opened.state.capital, 6);
    expect(repo.recoveries).toHaveLength(1);
    expect(repo.recoveries[0]?.payload).toContain('"kind":"partial"');
    repo.recordFlowPartialFillFailsRemaining = 0;
    await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    // The recovered partial books first; the same iteration may then book
    // the remainder's next partial, so assert on the first entry.
    expect(repo.flowTrades.length).toBeGreaterThanOrEqual(1);
    expect(repo.flowTrades[0]?.qty).toBeCloseTo(qty * 0.4, 6);
    expect(repo.recoveries).toHaveLength(0);
  });

  // Findings 8/11: every daily-risk read at entry uses ONE captured UTC
  // date and the "flow" pool, so an iteration crossing midnight cannot
  // mix yesterday's baseline with today's PnL, and Grid/paper ledger
  // rows cannot leak into Flow's guard.
  it("reads baseline, PnL and count under one date and the flow pool", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    repo.dailyReads.length = 0;
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");
    const kinds = repo.dailyReads.map((r) => r.kind).sort();
    expect(kinds).toEqual(["baseline", "count", "pnl"]);
    for (const read of repo.dailyReads) {
      expect(read.pool).toBe("flow");
      expect(read.date).toBeInstanceOf(Date);
    }
    const times = repo.dailyReads.map((r) => r.date?.getTime());
    expect(times[0]).toBe(times[1]);
    expect(times[1]).toBe(times[2]);
  });

  // Finding 13: a fill books on the FILL's UTC day (venue timestamp),
  // not the iteration-start day — a fill after midnight must land on
  // the new day or the next day's loss read omits it.
  it("books a full close on the fill timestamp's UTC day", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    const lastTs =
      gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
    const base = gateway.candles[gateway.candles.length - 1]!.close;
    const later: CandleLike[] = [];
    let price = base;
    for (let i = 0; i < 60; i++) {
      const close = price * 1.0005;
      later.push({
        open: price,
        high: price * 1.001,
        low: price * 0.999,
        close,
        volume: 1000,
        timestamp: new Date(lastTs + (i + 1) * 300_000),
      });
      price = close;
    }
    gateway.load(later);
    repo.oi = [];
    // Venue fill timestamp on a fixed past day: booking must key off it,
    // not the real-clock iteration start.
    adapter.closeTimestamp = new Date("2026-01-15T00:00:10.000Z");

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("closed");
    expect(repo.flowTrades).toHaveLength(1);
    expect(repo.flowTrades[0]?.closedAt.toISOString()).toBe(
      "2026-01-15T00:00:10.000Z",
    );
  });

  // Finding 8 (retry leg): recordFlowClose failing twice must be retried
  // locally with the same trade — no second venue close order.
  it("retries the local commit of a confirmed flow close without re-ordering", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    adapter.closePrice = opened.state.entryPrice! + 5;
    repo.recordFlowCloseFailsRemaining = 2;
    {
      const lastTs =
        gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
      const base = gateway.candles[gateway.candles.length - 1]!.close;
      const later: CandleLike[] = [];
      let price = base;
      for (let i = 0; i < 60; i++) {
        const close = price * 1.0005;
        later.push({
          open: price,
          high: price * 1.001,
          low: price * 0.999,
          close,
          volume: 1000,
          timestamp: new Date(lastTs + (i + 1) * 300_000),
        });
        price = close;
      }
      gateway.load(later);
      repo.oi = [];
    }

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("closed");
    expect(repo.flowTrades).toHaveLength(1);
    expect(adapter.closed).toHaveLength(1);
    expect(killSwitch.engaged).toBe(false);
  });

  // Finding 8 (recovery leg): if every commit attempt fails, the confirmed
  // close is persisted as a recovery payload and the kill switch engages
  // with the order identity — then a later iteration books it from the
  // recovery WITHOUT a new venue order (instead of mismatch-killing).
  it("recovers a confirmed flow close from its persisted payload after restart", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    adapter.closePrice = opened.state.entryPrice! + 5;
    repo.recordFlowCloseFailsRemaining = 99;
    {
      const lastTs =
        gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
      const base = gateway.candles[gateway.candles.length - 1]!.close;
      const later: CandleLike[] = [];
      let price = base;
      for (let i = 0; i < 60; i++) {
        const close = price * 1.0005;
        later.push({
          open: price,
          high: price * 1.001,
          low: price * 0.999,
          close,
          volume: 1000,
          timestamp: new Date(lastTs + (i + 1) * 300_000),
        });
        price = close;
      }
      gateway.load(later);
      repo.oi = [];
    }

    const failed = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(failed.action).toBe("hold");
    expect(failed.note).toContain("KILL SWITCH ENGAGED");
    expect(killSwitch.engaged).toBe(true);
    expect(repo.recoveries).toHaveLength(1);
    expect(repo.flowTrades).toHaveLength(0);
    const closesBefore = adapter.closed.length;

    // DB healthy again; a fresh kill switch (operator cleared the latch
    // after inspecting) — the next iteration books the recovery locally.
    repo.recordFlowCloseFailsRemaining = 0;
    const recovered = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(["hold", "opened"]).toContain(recovered.action); // flat again
    expect(repo.flowTrades).toHaveLength(1);
    expect(repo.recoveries).toHaveLength(0);
    expect(adapter.closed).toHaveLength(closesBefore); // no venue re-order
    expect(repo.state?.side).toBeNull();
  });

  // Finding 14: ledger amounts travel as exact Decimal strings. Force a
  // sub-cent PnL by using a venue price epsilon above entry: the numeric
  // pnl mirror rounds at 8dp, but pnlDecimal must keep full precision and
  // capitalAfterDecimal must feed the next state.
  it("persists flow ledger amounts as exact decimal strings", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const killSwitch = new FakeKillSwitch();
    const opened = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(opened.action).toBe("opened");
    const entryPrice = opened.state.entryPrice!;
    const qty = opened.state.qty!;
    adapter.closePrice = entryPrice + 0.000000001;
    {
      const lastTs =
        gateway.candles[gateway.candles.length - 1]!.timestamp.getTime();
      const base = gateway.candles[gateway.candles.length - 1]!.close;
      const later: CandleLike[] = [];
      let price = base;
      for (let i = 0; i < 60; i++) {
        const close = price * 1.0005;
        later.push({
          open: price,
          high: price * 1.001,
          low: price * 0.999,
          close,
          volume: 1000,
          timestamp: new Date(lastTs + (i + 1) * 300_000),
        });
        price = close;
      }
      gateway.load(later);
      repo.oi = [];
    }

    const result = await run(
      repo,
      gateway,
      adapter,
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("closed");
    const booked = repo.flowTrades[0]!;
    expect(booked.pnlDecimal).toBeDefined();
    expect(Number(booked.pnlDecimal)).toBeCloseTo(qty * 1e-9, 12);
    expect(booked.pnlDecimal).not.toBe("0");
    expect(booked.capitalAfterDecimal).toBeDefined();
    expect(Number(booked.capitalAfterDecimal)).toBeCloseTo(
      1000 + qty * 1e-9,
      9,
    );
    expect(booked.exitOrderId).toBeTruthy();
  });

  // Review 6309269704 #14: a held (partial) recovery with qty > 0 but no
  // usable stopPrice/exitAt must fail closed (kill switch, row retained,
  // nothing booked) — never replayed into an unprotected held position.
  it("rejects a held flow recovery without stop or exit deadline", async () => {
    const { gateway, repo } = longFixture();
    const killSwitch = new FakeKillSwitch();
    const recoveryTrade = {
      id: "flow-held-unprotected",
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      timeframe: "5m",
      side: "LONG",
      entryPrice: 100,
      exitPrice: 99,
      qty: 0.5,
      capitalBefore: 1000,
      capitalAfter: 999.5,
      pnl: -0.5,
      pnlPct: -0.05,
      exitReason: "time",
      openedAt: "2026-01-15T00:00:00.000Z",
      closedAt: "2026-01-15T01:00:00.000Z",
    };
    const heldState = {
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      side: "LONG",
      entryPrice: 100,
      qty: 0.5,
      entryTime: 1768435200000,
      stopPrice: null,
      lastPeak: null,
      exitAt: null,
      orderId: "entry-1",
      capital: 999.5,
      atr: null,
      stage: null,
      entryOfiSign: null,
      lastPrice: null,
      killed: false,
      updatedAt: 1768438800000,
    };
    repo.recoveries.push({
      id: "flow-close:flow-held-unprotected",
      engine: "flow",
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      payload: JSON.stringify({
        kind: "partial",
        trade: recoveryTrade,
        heldState,
      }),
      createdAt: new Date().toISOString(),
    });
    const result = await run(
      repo,
      gateway,
      new FakeAdapter(),
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("unparseable");
    expect(killSwitch.engaged).toBe(true);
    expect(repo.flowTrades).toHaveLength(0);
    expect(repo.recoveries).toHaveLength(1); // retained, never consumed
  });

  // Review 6309770193 #9-#12/F: partial-recovery held-state validation.
  // qty must be > 0 finite, held side must match the partial trade side,
  // entryPrice must be positive finite; an engine-generated LONG zero
  // stop (entry − 1.25·ATR ≤ 0) is the sole zero-stop exception.
  it("validates partial held-state qty, side, entry price and zero stop", async () => {
    const baseTrade = {
      id: "flow-held-variant",
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      timeframe: "5m",
      side: "LONG",
      entryPrice: 100,
      exitPrice: 99,
      qty: 0.5,
      capitalBefore: 1000,
      capitalAfter: 999.5,
      pnl: -0.5,
      pnlPct: -0.05,
      exitReason: "time",
      openedAt: "2026-01-15T00:00:00.000Z",
      closedAt: "2026-01-15T01:00:00.000Z",
    };
    const baseHeld = {
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      side: "LONG",
      entryPrice: 100,
      qty: 0.5,
      entryTime: 1768435200000,
      stopPrice: 90,
      lastPeak: 100,
      exitAt: 1768438800000,
      orderId: "entry-1",
      capital: 999.5,
      atr: 8,
      stage: "initial",
      entryOfiSign: 1,
      lastPrice: 99,
      killed: false,
      updatedAt: 1768438800000,
    };
    type TradeVariant = Omit<typeof baseTrade, "side"> & { side: string };
    type HeldVariant = Omit<
      typeof baseHeld,
      "entryPrice" | "side" | "stopPrice" | "atr"
    > & {
      entryPrice: number | null;
      side: string;
      stopPrice: number | null;
      atr: number | null;
    };
    const runVariant = async (
      tradeOverrides: Partial<TradeVariant>,
      heldOverrides: Partial<HeldVariant>,
    ): Promise<{
      result: Awaited<ReturnType<typeof run>>;
      repo: InstanceType<typeof FakeRepo>;
      killSwitch: FakeKillSwitch;
    }> => {
      const { gateway, repo } = longFixture();
      const killSwitch = new FakeKillSwitch();
      const trade: TradeVariant = { ...baseTrade, ...tradeOverrides };
      const heldState: HeldVariant = { ...baseHeld, ...heldOverrides };
      repo.recoveries.push({
        id: `flow-close:${trade.id}`,
        engine: "flow",
        exchange: "bybit-futures",
        symbol: "TESTUSDT",
        payload: JSON.stringify({
          kind: "partial",
          trade,
          heldState,
        }),
        createdAt: new Date().toISOString(),
      });
      const result = await run(
        repo,
        gateway,
        new FakeAdapter(),
        new FakeRiskGuard(),
        killSwitch,
        new FakeCircuitBreaker(),
        baseOptions({ holdMinutes: 0 }),
      );
      return { result, repo, killSwitch };
    };

    // qty 0 held remainder: retained for reconciliation, never consumed.
    {
      const { result, repo, killSwitch } = await runVariant({}, { qty: 0 });
      expect(result.action).toBe("hold");
      expect(result.note).toContain("unparseable");
      expect(killSwitch.engaged).toBe(true);
      expect(repo.flowTrades).toHaveLength(0);
      expect(repo.recoveries).toHaveLength(1);
    }
    // Held SHORT snapshot for a LONG partial trade: side mismatch.
    {
      const { result, repo, killSwitch } = await runVariant(
        {},
        { side: "SHORT" },
      );
      expect(result.action).toBe("hold");
      expect(result.note).toContain("unparseable");
      expect(killSwitch.engaged).toBe(true);
      expect(repo.flowTrades).toHaveLength(0);
      expect(repo.recoveries).toHaveLength(1);
    }
    // Null held entry price: remainder PnL would anchor on the exit.
    {
      const { result, repo, killSwitch } = await runVariant(
        {},
        { entryPrice: null },
      );
      expect(result.action).toBe("hold");
      expect(result.note).toContain("unparseable");
      expect(killSwitch.engaged).toBe(true);
      expect(repo.flowTrades).toHaveLength(0);
      expect(repo.recoveries).toHaveLength(1);
    }
    // Engine-generated LONG zero stop: entry 100, ATR 80 → 100 − 100 ≤ 0.
    {
      const { repo } = await runVariant({}, { stopPrice: 0, atr: 80 });
      expect(repo.flowTrades).toHaveLength(1);
      expect(repo.recoveries).toHaveLength(0);
      expect(repo.state?.stopPrice).toBe(0);
      expect(repo.state?.qty).toBeCloseTo(0.5, 6);
    }
    // Zero stop the engine could NOT produce (ATR 8 → stop would be 90).
    {
      const { result, repo, killSwitch } = await runVariant(
        {},
        { stopPrice: 0, atr: 8 },
      );
      expect(result.action).toBe("hold");
      expect(result.note).toContain("unparseable");
      expect(killSwitch.engaged).toBe(true);
      expect(repo.flowTrades).toHaveLength(0);
      expect(repo.recoveries).toHaveLength(1);
    }
    // Zero stop on a SHORT held state: engine derives entry + 1.25·ATR.
    {
      const { result, repo, killSwitch } = await runVariant(
        { side: "SHORT" },
        { side: "SHORT", stopPrice: 0, atr: 80 },
      );
      expect(result.action).toBe("hold");
      expect(result.note).toContain("unparseable");
      expect(killSwitch.engaged).toBe(true);
      expect(repo.flowTrades).toHaveLength(0);
      expect(repo.recoveries).toHaveLength(1);
    }
  });

  // Review 6309269704 #15: a recovery payload whose trade belongs to a
  // different symbol than the recovery key must fail closed — no ledger
  // write for the foreign symbol, no flatten/state write for this one.
  it("rejects a flow recovery payload bound to a different symbol", async () => {
    const { gateway, repo } = longFixture();
    const killSwitch = new FakeKillSwitch();
    const foreignTrade = {
      id: "flow-foreign-1",
      exchange: "bybit-futures",
      symbol: "OTHERUSDT",
      timeframe: "5m",
      side: "LONG",
      entryPrice: 100,
      exitPrice: 101,
      qty: 1,
      capitalBefore: 1000,
      capitalAfter: 1001,
      pnl: 1,
      pnlPct: 0.1,
      exitReason: "time",
      openedAt: "2026-01-15T00:00:00.000Z",
      closedAt: "2026-01-15T01:00:00.000Z",
    };
    repo.recoveries.push({
      id: "flow-close:flow-foreign-1",
      engine: "flow",
      exchange: "bybit-futures",
      symbol: "TESTUSDT",
      payload: JSON.stringify({ kind: "close", trade: foreignTrade }),
      createdAt: new Date().toISOString(),
    });
    const result = await run(
      repo,
      gateway,
      new FakeAdapter(),
      new FakeRiskGuard(),
      killSwitch,
      new FakeCircuitBreaker(),
      baseOptions({ holdMinutes: 0 }),
    );
    expect(result.action).toBe("hold");
    expect(killSwitch.engaged).toBe(true);
    expect(repo.flowTrades).toHaveLength(0);
    expect(repo.recoveries).toHaveLength(1);
  });

  // Review 6309269704 #13: the exact peak must never be raised by the
  // rounded numeric capital mirror (1000.000000006 -> toNumber ->
  // 1000.00000001 must not become the persisted high-water mark).
  it("does not let the rounded capital mirror raise the exact peak", async () => {
    const { gateway, repo } = longFixture();
    const adapter = new FakeAdapter();
    const exact = "1000.000000006";
    repo.state = {
      ...freshFlowTradeState(baseOptions(), Date.now()),
      capitalDecimal: exact,
      capital: money(exact).toNumber(),
      peakCapitalDecimal: exact,
      peakCapital: money(exact).toNumber(),
    };
    const guard = new FakeRiskGuard();
    // Force the entry path: an empty signal holds before the peak raise,
    // so instead drive through a real open then inspect the guard input
    // on the NEXT iteration by seeding the exact state above.
    const opened = await run(
      repo,
      gateway,
      adapter,
      guard,
      new FakeKillSwitch(),
      new FakeCircuitBreaker(),
      baseOptions(),
    );
    expect(opened.action).toBe("opened");
    const ctx = guard.contexts[0];
    expect(ctx?.peakCapitalDecimal?.toString()).toBe(exact);
  });
});
