import { expect, describe, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { MarketDataGateway } from "../market-data/gateway.js";
import type { Candle } from "../market-data/types.js";
import {
  RiskError,
  RiskGuard,
  makeRiskGuard,
  type RiskGuardService,
} from "../risk/guards.js";
import {
  CircuitBreaker,
  type CircuitBreakerService,
} from "../risk/circuit-breaker.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
} from "../exchange/futures-adapter.js";
import { KillSwitch } from "../risk/kill-switch.js";
import {
  ExchangeError,
  definitePreSubmissionRejection,
} from "../exchange/adapter.js";
import { makeSimulatedFuturesExchangeAdapterService } from "../exchange/adapters/simulated-futures.js";
import type { CandleLike } from "../scalping/types.js";
import { runLadderGridBacktest } from "../scalping/ladder-grid.js";
import { Decimal, money, toNumber } from "../utils/money.js";
import {
  PaperTradingRepository,
  PaperTradingRepositoryError,
  PaperTradingRepositorySQLite,
  type ConfirmedCloseRecovery,
  type PaperTradingRepositoryService,
} from "./repository.js";
import {
  advanceLadderBar,
  freshLadderState,
  freshWorkingState,
  runLadderPaperTradingIteration,
  configMatchesLadderState,
  type LadderPaperTradingOptions,
} from "./ladder-engine.js";
import type { LadderPaperState } from "./types.js";

function candle(
  o: number,
  h: number,
  l: number,
  c: number,
  i: number,
): CandleLike {
  return {
    timestamp: new Date(1000 * 60 * 15 * i),
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 1000,
  };
}

function baseOptions(
  overrides: Partial<LadderPaperTradingOptions> = {},
): LadderPaperTradingOptions {
  return {
    exchange: "bybit",
    symbol: "TEST",
    timeframe: "15m",
    rungs: 2,
    gridStepPct: 1.0,
    gridMaxGrids: 5,
    gridPauseAfterLossBars: 0,
    feePct: 0.05,
    slippageBps: 0,
    initialCapital: 100,
    trendFilterPeriod: 0,
    leverage: 1,
    ...overrides,
  };
}

// One-sided (long-only) series: a dip below the base fills the long ladder,
// then a retrace to the per-rung target closes it WITHOUT touching a short
// rung (base + 1%). Live closes are reconciled against venue fills, and the
// simulated adapter nets opposing orders into one position, so a window that
// fills both ladder sides cannot be reconciled at all — that shape only works
// on hedge-mode legs (Bybit positionIdx / Bitget holdSide). The live tests use
// this netting-safe shape so they exercise the confirmed-fill path.
function oneSidedLongSeries(): CandleLike[] {
  return [
    candle(100, 100, 100, 100, 0),
    candle(100, 100, 98.5, 99.0, 1),
    candle(99, 100.2, 99, 100.0, 2),
  ];
}

// Beautifully oscillating series: dips fill the long ladder, rallies take
// profit back to flat. Used for parity with the backtest.
function oscillatorSeries(): CandleLike[] {
  return [
    candle(100, 100, 100, 100, 0),
    candle(100, 101, 98.8, 99.0, 1),
    candle(99.0, 101.2, 99.0, 100.8, 2),
    candle(100.8, 100.8, 100.8, 100.8, 3),
  ];
}

/** Stepping the incremental engine bar-by-bar over the series must reproduce
 *  the validated backtest's final capital exactly (same state machine). */
function incrementalCapital(
  candles: CandleLike[],
  opts: LadderPaperTradingOptions,
): number {
  const w = freshWorkingState(opts.initialCapital);
  for (let i = 1; i < candles.length; i++) {
    advanceLadderBar(w, candles, i, opts, null);
  }
  return toNumber(w.capital);
}

function backtestCapital(
  candles: CandleLike[],
  opts: LadderPaperTradingOptions,
): number {
  const r = runLadderGridBacktest(candles, opts);
  return opts.initialCapital * (1 + r.totalReturnPct / 100);
}

describe("advanceLadderBar (incremental ladder engine)", () => {
  it("reproduces the backtest capital on a take-profit oscillator", () => {
    const opts = baseOptions();
    const candles = oscillatorSeries();
    expect(incrementalCapital(candles, opts)).toBeCloseTo(
      backtestCapital(candles, opts),
      6,
    );
    // Both engines must have actually traded (capital moved off 100).
    expect(incrementalCapital(candles, opts)).not.toBeCloseTo(100, 6);
  });

  it("reproduces the backtest capital under leverage", () => {
    const opts = baseOptions({ leverage: 3 });
    const candles = oscillatorSeries();
    expect(incrementalCapital(candles, opts)).toBeCloseTo(
      backtestCapital(candles, opts),
      6,
    );
  });

  it("stops out the whole ladder at the boundary and pauses after a loss", () => {
    const opts = baseOptions({ gridPauseAfterLossBars: 3 });
    // bar1 drops to just below the first step (99) -> rung1 fills.
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.3, 1), // rung1 (level 99) fills; boundary is 92
      candle(99.3, 99.3, 90, 90, 2), // craters below boundary -> stop-out both
    ];
    const w = freshWorkingState(100);
    expect(advanceLadderBar(w, candles, 1, opts, null).closes.length).toBe(0);
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(1);
    // The boundary stop takes the WHOLE ladder: rung2 fills on the way down,
    // then both rungs are closed out at the boundary.
    expect(advanceLadderBar(w, candles, 2, opts, null).closes.length).toBe(2);
    expect(w.totalLosses).toBe(2);
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(0);
    expect(w.paused).toBe(3);
    // While paused, bars advance for free and the counter decrements.
    expect(advanceLadderBar(w, candles, 0, opts, null).closes.length).toBe(0);
    expect(w.paused).toBe(2);
    expect(incrementalCapital(candles, opts)).toBeCloseTo(
      backtestCapital(candles, opts),
      6,
    );
  });

  // Review 6314609318 #5: exit selection is lifetime-scoped — a rung
  // filled AFTER the evaluated candle (a replacement restored by
  // recovery replay while the cursor re-evaluates the earlier candle)
  // must not be stopped/targeted by that candle's range, while the
  // same rung DOES exit on its own candle.
  it("does not apply a candle's stop or target to a rung filled after that candle", () => {
    const opts = baseOptions({ rungs: 1, stopRatio: 2, targetRatio: 10 });
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 120, 90, 100, 1), // crosses both stop (97) and target (109)
      candle(100, 120, 90, 100, 2),
    ];
    const w = freshWorkingState(100);
    w.longBase = 100;
    // Keep the short side armed far away so the extreme candles only
    // ever touch the long rung under test.
    w.shortBase = 199;
    w.shortRungs = [
      {
        rungIndex: 1,
        side: "short",
        level: 200,
        step: 1,
        filled: false,
        entryPrice: 0,
        entryBar: 0,
        entryTimestamp: 0,
      },
    ];
    w.longRungs = [
      {
        rungIndex: 1,
        side: "long",
        level: 99,
        step: 1,
        filled: true,
        entryPrice: 99,
        entryBar: 2,
        entryTimestamp: candles[2]!.timestamp.getTime(),
        filledQty: 0.5,
        positionFraction: 0.5,
      },
    ];
    // T1 predates the rung's lifetime: no exit, rung preserved.
    expect(
      advanceLadderBar(w, [candles[0]!, candles[1]!], 1, opts, null).closes,
    ).toHaveLength(0);
    expect(w.longRungs[0]?.filled).toBe(true);
    // Its own candle (T2): the stop fires normally.
    expect(advanceLadderBar(w, candles, 2, opts, null).closes).toHaveLength(1);
  });

  it("fills only the first rung when price touches the first step", () => {
    const opts = baseOptions({ rungs: 3 });
    // low (98.9) reaches the first step (level 99) but not the second (98),
    // and the high stays under the TP target (100) so the fill holds.
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.3, 1),
    ];
    const w = freshWorkingState(100);
    advanceLadderBar(w, candles, 1, opts, null);
    const filled = w.longRungs.filter((r) => r.filled);
    expect(filled).toHaveLength(1);
    expect(filled[0].rungIndex).toBe(1);
    expect(w.longRungs.length).toBe(3); // resting rungs remain armed
  });

  // Review 6315242773 #6: a zero-qty (floor-unorderable) rung must not
  // satisfy the next rung in paused-bar candidate capture. Levels
  // 99/98, per-rung cap 98.50 (capital 197, 2 rungs, 100%), minQty 1,
  // leverage capped at 1x so rung 1 at 99 is margin-rejected while
  // rung 2 at 98 sizes to qty 1 — pre-fix capture emitted rung 2 off
  // the rejected rung 1 and dispatch could submit it.
  it("does not emit a deeper candidate off a zero-qty rung", () => {
    const opts = baseOptions({
      rungs: 2,
      gridPauseAfterLossBars: 3,
      isLive: true,
      maxPositionPct: 100,
      maxLeverage: 1,
      contractSpecs: { minQty: 1, qtyStep: 1, minTradeUSDT: 5 },
    });
    const candles = [candle(100, 100, 97, 99, 1)];
    const mkWorking = (capital: number) => {
      const w = freshWorkingState(capital);
      w.paused = 1;
      w.provisionalPaused = 1;
      w.pauseElapsed = 0;
      w.longBase = 100;
      w.longRungs = [99, 98].map((level, i) => ({
        rungIndex: i + 1,
        side: "long" as const,
        level,
        step: 1,
        filled: false,
        entryPrice: 0,
        entryBar: 0,
        entryTimestamp: 0,
      }));
      w.shortBase = 199;
      w.shortRungs = [
        {
          rungIndex: 1,
          side: "short" as const,
          level: 200,
          step: 1,
          filled: false,
          entryPrice: 0,
          entryBar: 0,
          entryTimestamp: 0,
        },
      ];
      return w;
    };
    // Rung 1 unorderable at 99 -> rung 2 must not be emitted either.
    expect(
      advanceLadderBar(mkWorking(197), candles, 0, opts, null).fills,
    ).toHaveLength(0);
    // Positive control: at capital 200 (per-rung 100) both size.
    const fits = advanceLadderBar(mkWorking(200), candles, 0, opts, null);
    expect(fits.fills.map((f) => f.rungIndex)).toEqual([1, 2]);
  });

  it("re-anchors peak and pauses instead of latching dead on flat drawdown breach", () => {
    // 2026-09-03: the ENA shadow (+2.64 book) went permanently silent after
    // an 8% peak-to-capital slide — flat capital can never trade its way back.
    const opts = baseOptions({
      maxDrawdownPct: 8,
      gridPauseAfterLossBars: 3,
      chopGateAdxThreshold: 0,
    });
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100.1, 99.9, 100, 1),
      candle(100, 100.1, 99.9, 100, 2),
      candle(100, 100.1, 99.9, 100, 3),
      candle(100, 100.1, 99.9, 100, 4),
      candle(100, 99.0, 98.9, 99.3, 5), // 1% dip fills the reseeded rung
    ];
    const w = freshWorkingState(100);
    w.capital = money(91); // 9% under peak while flat
    advanceLadderBar(w, candles, 1, opts, null);
    expect(toNumber(w.peak)).toBeCloseTo(91, 6);
    expect(w.paused).toBe(3);
    // Pause decrements without reseeding…
    advanceLadderBar(w, candles, 2, opts, null);
    advanceLadderBar(w, candles, 3, opts, null);
    advanceLadderBar(w, candles, 4, opts, null);
    expect(w.paused).toBe(0);
    // …then the engine seeds again instead of staying dead.
    advanceLadderBar(w, candles, 5, opts, null);
    expect(w.longRungs.length).toBeGreaterThan(0);
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(1);
  });

  it("holds parity with the backtest through a drawdown-kill breach and recovery", () => {
    // Both engines must agree that a flat breach is paused-then-retry, not
    // death: previously the backtest never enforced the kill at all, so
    // sweeps fitted configs on recovery trades live refuses to take.
    const opts = baseOptions({
      rungs: 1,
      gridStepPct: 0.5,
      gridPauseAfterLossBars: 0,
      leverage: 3,
      maxDrawdownPct: 8,
      chopGateAdxThreshold: 0,
    });
    const candles: CandleLike[] = [];
    let price = 100;
    let n = 0;
    const bar = (o: number, h: number, l: number, c: number) => {
      candles.push({
        timestamp: new Date(1000 * 60 * 15 * n++),
        open: o,
        high: h,
        low: l,
        close: c,
        volume: 1000,
      });
      price = c;
    };
    bar(100, 100, 100, 100);
    for (let i = 0; i < 20; i++) {
      const s = i % 2 === 0 ? 1 : -1;
      bar(price, price + 0.6, price - 0.6, price + 0.4 * s);
    }
    for (let k = 0; k < 3; k++) {
      bar(price, price, price * 0.994, price * 0.996);
      bar(price, price, price * 0.7, price * 0.72);
    }
    for (let i = 0; i < 60; i++) {
      const s = i % 2 === 0 ? 1 : -1;
      bar(price, price + 0.6, price - 0.6, price + 0.4 * s);
    }
    expect(incrementalCapital(candles, opts)).toBeCloseTo(
      backtestCapital(candles, opts),
      6,
    );
  });
});

describe("runLadderPaperTradingIteration (persistence + resume)", () => {
  it("round-trips the confirmed rung quantity across a restart", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    const state = {
      ...freshLadderState(opts),
      longRungs: [
        {
          rungIndex: 1,
          side: "long" as const,
          level: 99,
          step: 1,
          filled: true,
          entryPrice: 99,
          entryBar: 1,
          entryTimestamp: 1000 * 60 * 15,
          filledQty: 0.123,
        },
      ],
    };

    await Effect.runPromise(repo.ensureTables());
    await Effect.runPromise(repo.saveLadderState(state));
    const loaded = await Effect.runPromise(
      repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );

    expect(loaded?.longRungs[0]?.filledQty).toBe(0.123);
  });

  it("persists state and resumes from the last processed candle", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();

    // Gateway returns a growing window: one extra bar on each call.
    let calls = 0;
    const series = oscillatorSeries();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () =>
        Effect.succeed(
          (calls++ === 0
            ? series.slice(0, 4)
            : [...series, candle(101, 101, 100, 100.5, 4)]) as Candle[],
        ),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };

    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
        ),
      );

    const first = await run();
    expect(first.closedThisIteration).toBeGreaterThan(0);
    expect(first.capital).not.toBe(100);

    const saved = await Effect.runPromise(
      repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved).not.toBeNull();
    expect(saved!.lastTimestamp).not.toBeNull();
    expect(saved!.initialCapital).toBe(100);
    expect(toNumber(saved!.capital)).toBeCloseTo(first.capital, 9);
    expect(configMatchesLadderState(saved!, opts)).toBe(true);

    // Second iteration resumes; the older bars are not reprocessed (a
    // reprocess would not change already-settled capital anyway), and it
    // advances over the single new bar.
    const second = await run();
    expect(second.closedThisIteration).toBeGreaterThanOrEqual(0);
    expect(second.capital).toBeCloseTo(first.capital, 9);
  });

  // PR #490 re-review finding 10: a committed close whose breaker apply
  // failed left the persisted candle timestamp advanced, so the next
  // iteration's "no new candle" early return skipped the drain forever.
  // The drain now runs BEFORE the candle early returns.
  it("drains pending notifications even when no new candle arrived", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    const candles = oscillatorSeries();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () => Effect.succeed(candles as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const { CircuitBreakerError } = await import("../risk/circuit-breaker.js");
    const failingBreaker: CircuitBreakerService = {
      recordTradeResult: () =>
        Effect.fail(new CircuitBreakerError("disk full (test injection)")),
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const runWith = (breaker: CircuitBreakerService) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(CircuitBreaker, breaker),
        ),
      );

    // Iteration 1: close commits, breaker apply fails -> the booked close
    // still resolves (delivery failure no longer rejects the iteration),
    // pending notification retained, candle timestamp already advanced.
    const first = await runWith(failingBreaker);
    expect(first.closedThisIteration).toBeGreaterThan(0);
    const pending = await Effect.runPromise(
      repo.listPendingBreakerNotifications(),
    );
    expect(pending).toHaveLength(1);

    // Iteration 2: same candles (no new candle) with a healthy breaker —
    // the pending notification must still drain this iteration.
    const delivered: Array<{ pnl: number; date?: string }> = [];
    const healthyBreaker: CircuitBreakerService = {
      recordTradeResult: (pnl, _capital, _id, date) =>
        Effect.sync(() => {
          delivered.push({
            pnl: pnl instanceof Decimal ? toNumber(pnl) : pnl,
            date,
          });
        }),
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const second = await runWith(healthyBreaker);
    expect(second.note).toContain("no new candle");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.date).toBe(pending[0]!.date);
    expect(
      await Effect.runPromise(repo.listPendingBreakerNotifications()),
    ).toHaveLength(0);
  });

  // A venue-confirmed ladder close whose local commit keeps failing must
  // retain its evidence as a recovery payload BEFORE the kill switch
  // engages, then book locally on a later iteration with no venue order.
  it("retains a confirmed ladder close as recovery and replays it locally", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const candles = oscillatorSeries();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () => Effect.succeed(candles as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const baseAdapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 100000 },
        "bybit-futures",
      ),
    );
    // Venue-CONFIRMED close fixture (review 6312368739 A8): a distinct
    // order id and fill price the paper model never produces, so the
    // replay assertions below fail if the engine discards the fill.
    let closeCalls = 0;
    const VENUE_CLOSE_ID = "venue-close-A8";
    const adapter: FuturesExchangeAdapterService = {
      ...baseAdapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: VENUE_CLOSE_ID,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(106),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    // Fresh venue for the replay run: flat positions (no orphan-guard
    // close) and every venue order observable.
    let replayVenueCalls = 0;
    const freshBase = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 100000 },
        "bybit-futures",
      ),
    );
    const freshAdapter: FuturesExchangeAdapterService = {
      ...freshBase,
      placeOrder: (req) => {
        replayVenueCalls += 1;
        return freshBase.placeOrder(req);
      },
      closePosition: (req) => {
        replayVenueCalls += 1;
        return freshBase.closePosition(req);
      },
    };
    let failsLeft = 3;
    const flaky = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(flaky, {
      // Forward EVERY argument (baseline + pool included): dropping
      // the pool would book the replayed notification unscoped, which
      // the pool-scoped drain correctly cannot see (review 6311517190 #7).
      recordLadderClose: (
        ...args: Parameters<PaperTradingRepositoryService["recordLadderClose"]>
      ) =>
        failsLeft-- > 0
          ? Effect.fail(
              new PaperTradingRepositoryError("disk full (test injection)"),
            )
          : repo.recordLadderClose(...args),
    });
    const delivered: number[] = [];
    const breaker: CircuitBreakerService = {
      recordTradeResult: (pnl) =>
        Effect.sync(() => {
          delivered.push(pnl instanceof Decimal ? toNumber(pnl) : pnl);
        }),
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const runWith = (
      r: PaperTradingRepositoryService,
      adapterSvc: FuturesExchangeAdapterService = adapter,
    ) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, r),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(CircuitBreaker, breaker),
          Effect.provideService(RiskGuard, riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapterSvc),
        ),
      );

    const first = await runWith(flaky);
    expect(first.note).toContain("KILL SWITCH ENGAGED");
    expect(first.note).toContain("unbooked");
    // Finding 3: the hold exposes LAST BOOKED capital (fresh account =
    // initial 100), never the unbooked post-close nextState capital.
    expect(first.capital).toBe(100);
    expect(closeCalls).toBeGreaterThan(0);
    const retainedRecoveries = await Effect.runPromise(
      repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
    );
    expect(retainedRecoveries.length).toBeGreaterThan(0);
    const tradeRows = () =>
      db
        .query(
          "SELECT exit_order_id, exit_price FROM ladder_paper_trades ORDER BY rowid LIMIT 1",
        )
        .get() as { exit_order_id: string; exit_price: number } | null;
    expect(tradeRows()).toBeNull();

    const closesBeforeReplay = closeCalls;
    await runWith(flaky, freshAdapter);
    // Replay booked the VENUE evidence locally: distinct order id and
    // fill price 106, with NO venue order at all on the replay run.
    expect(closeCalls).toBe(closesBeforeReplay);
    expect(replayVenueCalls).toBe(0);
    const bookedRow = tradeRows();
    expect(bookedRow?.exit_order_id).toBe(VENUE_CLOSE_ID);
    expect(bookedRow?.exit_price).toBe(106);
    expect(
      await Effect.runPromise(
        repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
      ),
    ).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    db.close();
  });
  it("does not replay indicator warmup bars in forward-only mode", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const candles = oscillatorSeries();
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(baseOptions({ forwardOnly: true })).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, {
          fetchTick: () => Effect.fail({ reason: "n" } as never),
          fetchOHLCV: () => Effect.succeed(candles as Candle[]),
          fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
          fetchSymbols: () => Effect.fail({ reason: "n" } as never),
          fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
          fetch24hrVolumes: () => Effect.succeed({}),
          fetchFundingRates: () => Effect.succeed([]),
        }),
      ),
    );

    expect(result.action).toBe("hold");
    expect(result.closedThisIteration).toBe(0);
    expect(result.capital).toBe(100);
    expect(result.note).toContain("ladder iter over 1 bars");
    expect(result.unrealizedPnl).toBeDefined();
    expect(result.equity).toBeDefined();
  });

  it("reports action=opened when an iteration fills a rung without closing it", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    // bar1 dips to fill rung1 (level 99); high stays under the TP target so
    // the rung remains open at the end of the iteration.
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.3, 1),
    ];
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, {
          fetchTick: () => Effect.fail({ reason: "n" } as never),
          fetchOHLCV: () => Effect.succeed(candles as Candle[]),
          fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
          fetchSymbols: () => Effect.fail({ reason: "n" } as never),
          fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
          fetch24hrVolumes: () => Effect.succeed({}),
          fetchFundingRates: () => Effect.succeed([]),
        }),
      ),
    );
    expect(result.action).toBe("opened");
    expect(result.openRungs).toBe(1);
    expect(result.closedThisIteration).toBe(0);
    expect(result.unrealizedPnl).toBeDefined();
    expect(result.equity).toBeDefined();
    expect(result.equity!).toBeGreaterThan(result.capital);
  });

  it("executes live fills and closes through the exchange adapter", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });

    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // The dip fills the long ladder and the retrace takes profit; the LIVE
    // path must place limit entries and market closes without error.
    expect(result.action).toBe("closed");
    expect(result.closedThisIteration).toBeGreaterThan(0);
    expect(result.note).toContain("[LIVE]");
    expect(result.capital).not.toBe(100);
  });

  it("reconciles the live ledger to confirmed venue prices and fees", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    // Venue slippage and fees the paper model never sees: the entry fills 0.5
    // above the rung, the exit 0.5 below the target, and each leg is charged
    // a flat fee. The ledger must carry THESE numbers, not the model's.
    const venued: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: (req) =>
        Effect.map(base.placeOrder(req), (fill) => ({
          ...fill,
          filledPrice: fill.filledPrice.plus(0.5),
          fee: money("0.5"),
        })),
      closePosition: (req) =>
        Effect.map(base.closePosition(req), (fill) =>
          fill === null
            ? null
            : {
                ...fill,
                filledPrice: fill.filledPrice.minus(0.5),
                fee: money("0.25"),
              },
        ),
    };

    // The breaker is fed the realized PnL of the close: it must see the
    // confirmed delta, not the theoretical one.
    const breakerRecords: number[] = [];
    const breaker: CircuitBreakerService = {
      recordTradeResult: (pnl) => {
        breakerRecords.push(pnl instanceof Decimal ? toNumber(pnl) : pnl);
        return Effect.void;
      },
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, venued),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );

    expect(result.action).toBe("closed");
    expect(breakerRecords).toHaveLength(1);
    expect(breakerRecords[0]).toBeCloseTo(-0.75, 10);
    const trades = db
      .query(
        `SELECT entry_price, exit_price, pnl, capital_after, fill_source,
                entry_order_id, exit_order_id, entry_fee, exit_fee,
                entry_filled_qty, entry_filled_qty_decimal
         FROM ladder_paper_trades`,
      )
      .all() as Array<{
      entry_price: number;
      exit_price: number;
      pnl: number;
      capital_after: number;
      fill_source: string | null;
      entry_order_id: string | null;
      exit_order_id: string | null;
      entry_fee: number | null;
      exit_fee: number | null;
      entry_filled_qty: number | null;
      entry_filled_qty_decimal: string | null;
    }>;
    expect(trades).toHaveLength(1);
    const trade = trades[0]!;
    // Rung 99 filled at 99.5, target 100 exited at 99.5: the price legs cancel
    // and only the confirmed fees remain.
    expect(trade.entry_price).toBeCloseTo(99.5, 10);
    expect(trade.exit_price).toBeCloseTo(99.5, 10);
    expect(trade.pnl).toBeCloseTo(-0.75, 10);
    expect(trade.capital_after).toBeCloseTo(99.25, 10);
    expect(result.capital).toBeCloseTo(99.25, 10);
    expect(trade.fill_source).toBe("live");
    expect(trade.entry_order_id).toBeTruthy();
    expect(trade.exit_order_id).toBeTruthy();
    expect(trade.entry_fee).toBeCloseTo(0.5, 10);
    expect(trade.exit_fee).toBeCloseTo(0.25, 10);
    // Venue quantities persist at 8 decimals (toNumber), the precision the
    // order was actually placed with.
    expect(trade.entry_filled_qty).toBeCloseTo(0.25252525, 10);
    expect(trade.entry_filled_qty_decimal).toBe("0.25252525");
  });

  // Review 6310298142 #3: two rungs fill on one bar; the first entry
  // confirms at the venue, then the second rung's daily-PnL read fails
  // BEFORE any order. The confirmed first fill must be retained in
  // persisted state (entry evidence at fill-confirm time) so the retry
  // replays it locally instead of re-sending the venue order.
  it("retains a confirmed first entry when the second rung's PnL read fails", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const series: CandleLike[] = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 97.5, 98, 1), // touches rung1 (99) and rung2 (98)
      candle(98, 100.5, 98, 100.2, 2), // retrace takes both targets
    ];
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(series as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    // Record WHICH rung each order targeted (review 6310696230): the
    // order price is the rung level (99 = rung 1, 98 = rung 2) — an
    // aggregate count cannot distinguish a duplicate rung-1 order from
    // rung 2's legitimate first order on retry.
    const placedOrderPrices: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: (req) => {
        placedOrderPrices.push(req.price?.toString() ?? "");
        return base.placeOrder(req);
      },
    };
    const breaker: CircuitBreakerService = {
      recordTradeResult: () => Effect.void,
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    // Fail exactly the SECOND entry's PnL read (probe=1, entry1=2,
    // entry2=3) while armed; disarm for the retry iteration.
    let pnlCalls = 0;
    let armed = true;
    const wrapped: PaperTradingRepositoryService = Object.assign(
      Object.create(repo),
      {
        getTodayRealizedPnl: (date?: Date, pool?: string) => {
          pnlCalls += 1;
          if (armed && pnlCalls === 3) {
            return Effect.fail(
              new PaperTradingRepositoryError("test PnL read failure"),
            );
          }
          return repo.getTodayRealizedPnl(date, pool);
        },
      },
    );
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, wrapped),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.provideService(CircuitBreaker, breaker),
        ),
      );
    const first = await run();
    expect(first.note).toContain("rolled back");
    // Only rung 1's order (level 99) was sent; rung 2 died on its PnL
    // read before any order.
    expect(placedOrderPrices).toEqual(["99"]);
    // The confirmed fill is retained in persisted state with its
    // venue order id — the rollback must not drop it locally.
    const persisted = await Effect.runPromise(
      repo.getLadderState("bybit", "TEST", "15m"),
    );
    const filled = (persisted?.longRungs ?? []).filter((r) => r.filled);
    expect(filled).toHaveLength(1);
    expect(filled[0]?.entryOrderId).toBeTruthy();
    const retainedOrderId = filled[0]!.entryOrderId;
    // Review 6310696230: the retained snapshot carries the seeded
    // GEOMETRY (base 100, rung 2 armed but unfilled at level 98) —
    // persisting into the pre-seed snapshot left base 0 and dropped
    // rung 2, so the retry could never send its first order.
    expect(persisted?.longBase).toBe(100);
    const rung2 = (persisted?.longRungs ?? []).find((r) => r.rungIndex === 2);
    expect(rung2?.filled).toBe(false);
    expect(rung2?.level).toBe(98);
    // Retry with reads recovered: rung 1 is NOT re-sent (its retained
    // fill replays locally), rung 2 sends its first order exactly once,
    // and both target closes book with rung 1 keeping its original
    // entry order id.
    armed = false;
    const second = await run();
    expect(placedOrderPrices).toEqual(["99", "98"]);
    expect(second.action).toBe("closed");
    const trades = db
      .query(
        "SELECT rung_index, entry_order_id FROM ladder_paper_trades ORDER BY rung_index",
      )
      .all() as Array<{ rung_index: number; entry_order_id: string | null }>;
    expect(trades).toHaveLength(2);
    expect(trades[0]!.rung_index).toBe(1);
    expect(trades[0]!.entry_order_id).toBe(retainedOrderId ?? "");
    expect(trades[1]!.rung_index).toBe(2);
    expect(trades[1]!.entry_order_id).toBeTruthy();
    expect(trades[1]!.entry_order_id).not.toBe(retainedOrderId ?? "");
    db.close();
  });

  // Review 6310696230: the confirmed entry must be PERSISTED before
  // venue stops attach — if the process dies during setTradingStop,
  // the retained fill is already durable (retry reconciles the
  // bracket, never re-sends the entry).
  it("persists the confirmed entry before attaching venue stops", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    let persistedAtStop: readonly string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...base,
      setTradingStop: () =>
        Effect.gen(function* () {
          const res = yield* repo
            .getLadderState("bybit", "TEST", "15m")
            .pipe(Effect.result);
          persistedAtStop =
            res._tag === "Success"
              ? (res.success?.longRungs ?? [])
                  .filter((r) => r.filled)
                  .map((r) => r.entryOrderId ?? "")
              : [];
        }),
    };
    const breaker: CircuitBreakerService = {
      recordTradeResult: () => Effect.void,
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );
    // At bracket-attach time the fill was ALREADY persisted.
    expect(persistedAtStop).toHaveLength(1);
    expect(persistedAtStop[0]).toBeTruthy();
    db.close();
  });

  // Review 6310696230: the combined baseline resolves at CLOSE-COMMIT
  // time via the provider — a sibling recovery replayed while this
  // member waited for candles (1000 → verified 800) must anchor the
  // day at 800, not the pre-recovery snapshot captured at build time.
  it("resolves the combined baseline at commit time after a sibling recovery", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    let combined = "1000";
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => {
        // Sibling member A replays yesterday's $200 loss (commits)
        // while member B is still fetching candles.
        combined = "800";
        return Effect.succeed(oneSidedLongSeries() as Candle[]);
      },
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:TEST:15m";
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, initialCapital: 500 }),
      dailyLossPool: pool,
      combinedDailyBaselineProvider: () =>
        Effect.succeed({ capital: money(combined) }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );
    expect(result.action).toBe("closed");
    const pending = await Effect.runPromise(
      repo.listPendingBreakerNotifications(),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.startOfDayCapital.toString()).toBe("800");
    expect(
      (
        await Effect.runPromise(
          repo.getAnchoredStartOfDayCapital?.(new Date(0), pool),
        )
      )?.toString(),
    ).toBe("800");
    db.close();
  });

  it("rolls the bar back when the venue does not confirm a close fill", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const silentClose: FuturesExchangeAdapterService = {
      ...base,
      closePosition: () => Effect.succeed(null),
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, silentClose),
      ),
    );

    // An unconfirmed close must never be booked as a realized close: the bar
    // rolls back so the ledger keeps the rung open (the venue may still hold
    // it) instead of reporting a PnL the exchange never paid.
    expect(result.action).toBe("hold");
    expect(result.note).toContain("close not confirmed");
    expect(result.capital).toBe(100);
    expect(
      db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get(),
    ).toEqual({ n: 0 });
  });

  it("retains a partial close fill and rolls the bar back instead of faking a flat book", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const halfClose: FuturesExchangeAdapterService = {
      ...base,
      closePosition: (req) =>
        Effect.map(base.closePosition(req), (fill) =>
          fill === null ? null : { ...fill, filledQty: fill.filledQty.div(2) },
        ),
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, halfClose),
      ),
    );

    expect(result.action).toBe("hold");
    expect(result.note).toContain("close partial");
    expect(result.capital).toBe(100);
    // No trade booked for the partial fill, but it is retained
    // durably with the remaining quantity tracked separately from
    // the original held quantity (review 6317119584 #1).
    expect(
      db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get(),
    ).toEqual({ n: 0 });
    const savedAfterPartial = await Effect.runPromise(
      repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung = [...savedAfterPartial!.longRungs].find(
      (r) => r.remainingQtyExact !== undefined,
    );
    expect(partialRung?.filled).toBe(true);
    expect(partialRung?.partialExitQtyExact).toBeDefined();
    expect(Number(partialRung!.remainingQtyExact)).toBeGreaterThan(0);
    expect(Number(partialRung!.remainingQtyExact)).toBeLessThan(
      Number(partialRung!.filledQtyExact),
    );
  });

  it("persists confirmed entry evidence so a restart anchors on the venue fill", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    // Dip only: the long rung fills and stays open.
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 98.5, 99.0, 1),
    ];
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(series as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const venued: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: (req) =>
        Effect.map(base.placeOrder(req), (fill) => ({
          ...fill,
          filledPrice: fill.filledPrice.plus(0.5),
          fee: money("0.5"),
        })),
    };

    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, venued),
      ),
    );

    // A fresh repository over the same DB is what a process restart sees.
    const restarted = new PaperTradingRepositorySQLite(db);
    const state = await Effect.runPromise(
      restarted.getLadderState("bybit", "TEST", "15m"),
    );
    const rung = state?.longRungs.find((r) => r.filled);
    expect(rung).toBeDefined();
    expect(rung?.entryPrice).toBeCloseTo(99.5, 10);
    expect(rung?.entryFillSource).toBe("live");
    expect(rung?.entryFee?.toNumber()).toBeCloseTo(0.5, 10);
    expect(rung?.entryOrderId).toBeTruthy();
    expect(rung?.filledQty).toBeCloseTo(0.25252525, 10);
  });

  it("sizes each live rung from the position cap (regression: 50% cap -> 0.01 fraction)", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(), // capital 100, rungs 2
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    let lastOrderNotional = 0;
    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const recordingAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      placeOrder: (req) => {
        lastOrderNotional = toNumber(req.size.times(req.price ?? money(0)));
        return adapter.placeOrder(req);
      },
    };

    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, recordingAdapter),
      ),
    );
    // capital 100, 50% position cap, 2 rungs => 25 USDT per rung. The
    // precedence bug clamped 50 to 1 before /100, sizing 0.25 USDT instead.
    expect(lastOrderNotional).toBeGreaterThan(20);
    expect(lastOrderNotional).toBeLessThan(30);
  });
  it("skips a min-raised rung past the notional-cap share (regression: BTC 164% guard trip)", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(), // capital 100, rungs 2
      isLive: true,
      maxPositionPct: 50,
      maxNotionalPct: 100,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      // BTC-like floor: 0.001 min on a ~100k price dwarfs the 25 USDT rung.
      contractSpecs: { minQty: 0.001, qtyStep: 0.001, minTradeUSDT: 5 },
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100000, 100000, 99000, 99500, 0),
          candle(99000, 99500, 98500, 99000, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    let placed = 0;
    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const recordingAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      placeOrder: (req) => {
        placed += 1;
        return adapter.placeOrder(req);
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, recordingAdapter),
      ),
    );
    // Min-raised 0.001 BTC x ~99k = ~99 USDT > 50 USDT cap share: no venue
    // order, no guard trip — a clean HOLD, not a rolled-back bar.
    expect(placed).toBe(0);
    expect(result.action).toBe("hold");
    expect(result.note).not.toContain("notional size");
  });

  // state-machines.md L8: a confirmed fill whose state write never lands leaves
  // a real position the ledger cannot reconcile. It must engage the kill switch
  // instead of silently continuing (the grid path already did this).
  it("engages the kill switch when the state save fails after a confirmed fill", async () => {
    const db = new Database(":memory:");
    const inner = new PaperTradingRepositorySQLite(db);
    // Save #1 is loadLadderState seeding a fresh state; from then on the disk
    // is "full", so the save after the bar fails and must engage the switch.
    const saves = { attempts: 0 };
    const failingRepo: PaperTradingRepositoryService = Object.create(inner);
    Object.assign(failingRepo, {
      saveLadderState: (state: LadderPaperState) => {
        saves.attempts += 1;
        if (saves.attempts === 1) return inner.saveLadderState(state);
        return Effect.fail(
          new PaperTradingRepositoryError("disk full (test injection)"),
        );
      },
    });
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const engaged: string[] = [];
    const killSwitch = {
      engage: (reason: string) => {
        engaged.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(engaged.length > 0),
      getReason: () => Effect.succeed(engaged[0] ?? ""),
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );

    // One seed save + the 3 attempts of the retry helper.
    expect(saves.attempts).toBe(4);
    expect(engaged).toHaveLength(1);
    expect(engaged[0]).toContain("state save failed");
    expect(result.note).toContain("KILL SWITCH ENGAGED");
  });

  // Review 6312368739 #5: when every checkpoint save fails AND the
  // kill-switch engage itself fails, the result must still identify
  // the confirmed order and stay unbooked — never a plain rolled-back
  // "booked" hold that advances past a live venue fill.
  it("reports the unretained entry even when kill-switch engage fails", async () => {
    const db = new Database(":memory:");
    const inner = new PaperTradingRepositorySQLite(db);
    const saves = { attempts: 0 };
    const failingRepo: PaperTradingRepositoryService = Object.create(inner);
    Object.assign(failingRepo, {
      saveLadderState: (state: LadderPaperState) => {
        saves.attempts += 1;
        if (saves.attempts === 1) return inner.saveLadderState(state);
        return Effect.fail(
          new PaperTradingRepositoryError("disk full (test injection)"),
        );
      },
    });
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const baseAdapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    let confirmedOrderId = "";
    const adapter: FuturesExchangeAdapterService = {
      ...baseAdapter,
      placeOrder: (req) =>
        baseAdapter.placeOrder(req).pipe(
          Effect.tap((fill) =>
            Effect.sync(() => {
              confirmedOrderId = fill.orderId;
            }),
          ),
        ),
    };
    const killSwitch = {
      engage: (_reason: string) =>
        Effect.fail({
          _tag: "KillSwitchError",
          reason: "engage boom (test)",
        } as never),
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );
    expect(confirmedOrderId).not.toBe("");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain(confirmedOrderId);
    // Review 6312860851 #11: a FAILED engagement is reported as such —
    // never as a persisted "KILL SWITCH ENGAGED" (a restart could read
    // the disengaged row). The order id and unbooked status are kept.
    expect(result.note).toContain("ENGAGE FAILED TO PERSIST");
    expect(result.note).not.toContain("KILL SWITCH ENGAGED");
    // Cursor must not have advanced in the seed-only state either: the
    // persisted row still carries the pre-bar (null) timestamp.
    const persisted = await Effect.runPromise(
      inner.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(persisted?.lastTimestamp).toBeNull();
    db.close();
  });

  // state-machines.md RISK-05: a rung the live executor skipped (qty 0, below
  // the venue floor) must not have its same-bar close sent as a reduce-only
  // order: there is no position behind it and the venue rejects it.
  it("does not send a close order for a rung whose entry was skipped", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(), // capital 100, rungs 2
      isLive: true,
      maxPositionPct: 50,
      maxNotionalPct: 100,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      // BTC-like floor: the 25 USDT rung cannot be ordered, so the entry is
      // skipped while the ledger still fills and targets it on the same bar.
      contractSpecs: { minQty: 0.001, qtyStep: 0.001, minTradeUSDT: 5 },
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      // Down through the first rung, then straight back up through its target.
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100000, 100000, 100000, 100000, 0),
          candle(99000, 99000, 98000, 98000, 1),
          candle(98000, 101000, 98000, 100500, 2),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    const calls = { place: 0, close: 0 };
    const counting: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: (req) => {
        calls.place += 1;
        return base.placeOrder(req);
      },
      closePosition: (req) => {
        calls.close += 1;
        return base.closePosition(req);
      },
    };

    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, counting),
      ),
    );

    // The rung was never orderable, so neither leg may reach the venue.
    expect(calls.place).toBe(0);
    expect(calls.close).toBe(0);
  });

  it("uses dynamic leverage that scales with account size (small acct -> low cap)", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    // $1000 account, 50% position budget -> the account-scaled cap is
    // 25x (size tier for $500-$5000) discounted x0.5 (budget >25%) = 12x.
    // maxLeverage=150 configured; the effective cap must be ~12x, NOT 150x
    // and not the old static 1x.
    const opts2: LadderPaperTradingOptions = {
      ...baseOptions(),
      initialCapital: 1000,
      isLive: true,
      maxPositionPct: 50,
      maxLeverage: 150,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oneSidedLongSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 150,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 10000 },
        "bybit-futures",
      ),
    );
    let sentLeverage = 1;
    const recordingAdapter: FuturesExchangeAdapterService = {
      ...adapter,
      setLeverage: (_s, _p, _m, lev) => {
        sentLeverage = lev;
        return Effect.void;
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts2).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, recordingAdapter),
      ),
    );
    expect(result.action).toBe("closed");
    // Account-scaled cap for $1000@50% budget = floor(25*0.5)=12x; the fill
    // uses at most that. It must be >= 1 and <= 12 — never the raw 150x.
    expect(sentLeverage).toBeGreaterThanOrEqual(1);
    expect(sentLeverage).toBeLessThanOrEqual(12);
    expect(sentLeverage).toBeLessThan(150);
  });

  it("keeps lastTimestamp on a live rollback when the bar carried closes, so unexecuted stops reprocess", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    // Force the live executor to fail: every order is rejected.
    const failingAdapter: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: () => Effect.fail(new ExchangeError("ab not enough (test)")),
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, riskGuard),
          Effect.provideService(FuturesExchangeAdapter, failingAdapter),
        ),
      );

    const first = await run();
    expect(first.action).toBe("hold");
    expect(first.note).toContain("rolled back");
    // The ledger rolled back: capital unchanged.
    expect(first.capital).toBe(100);
    // Iteration 2 sees the SAME window: this bar carried closes that
    // never executed (the entry abort precedes the close loop), so the
    // rollback must NOT advance lastTimestamp past them (review
    // 6312368739 #1/#6) — the bar reprocesses instead of skipping its
    // unexecuted stops forever.
    const second = await run();
    expect(second.action).toBe("hold");
    expect(second.note).toContain("rolled back");
    expect(second.capital).toBe(100);
  });

  it("reconciles an orphan real position when the paper ledger is flat", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100, 100, 100, 100, 0),
          candle(100, 100, 100, 100, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    let closedSide = "";
    const orphanAdapter: FuturesExchangeAdapterService = {
      ...base,
      getPosition: () =>
        Effect.succeed({
          symbol: opts.symbol,
          side: "long",
          productType: "USDT-FUTURES",
          marginMode: "isolated",
          leverage: 1,
          quantity: money(5),
          available: money(5),
          entryPrice: money(100),
          marginCoin: "USDT",
        }),
      closePosition: (req) => {
        closedSide = req.side;
        return Effect.succeed(null);
      },
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, riskGuard),
        Effect.provideService(FuturesExchangeAdapter, orphanAdapter),
      ),
    );
    // The orphan long must be closed (sell side) even though the bar holds.
    expect(closedSide).toBe("sell");
    expect(result.action).toBe("hold");
  });

  it("blocks a symbol after a trading-terms (110126) failure instead of re-attempting", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ symbol: "BLOCKED/USDT:USDT" }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    let gatewayCalls = 0;
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () =>
        Effect.succeed(
          (gatewayCalls++ === 0
            ? oscillatorSeries()
            : [
                ...oscillatorSeries(),
                candle(100, 100, 100, 100, 4),
              ]) as Candle[],
        ),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    let placeCalls = 0;
    const termsAdapter: FuturesExchangeAdapterService = {
      ...base,
      placeOrder: (_req) => {
        placeCalls += 1;
        return Effect.fail(
          new ExchangeError(
            "Bybit API 200 on /v5/order/create: 110126: You must sign the required agreement before trading this contract",
          ),
        );
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, riskGuard),
          Effect.provideService(FuturesExchangeAdapter, termsAdapter),
        ),
      );

    const first = await run();
    expect(first.note).toContain("rolled back");
    expect(placeCalls).toBe(1);
    // Iteration 2: the symbol is blocked for the cooldown — no order attempt.
    const second = await run();
    expect(second.note).toContain("blocked");
    expect(placeCalls).toBe(1);
  });

  // state-machines.md RISK-02: an open breaker must keep haltING new rungs
  // while still letting an already-open ladder manage its exits.
  it("holds new rungs but keeps managing rungs while the circuit breaker is open", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const breaker: CircuitBreakerService = {
      recordTradeResult: () => Effect.void,
      isOpen: () => Effect.succeed(true),
      getReason: () => Effect.succeed("daily loss 5% reached"),
      currentDailyLossPct: () => Effect.succeed(5),
      reset: () => Effect.void,
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(CircuitBreaker, breaker),
        ),
      );

    // Flat: the breaker holds the iteration before any rung is seeded.
    const flat = await run();
    expect(flat.note).toContain("circuit breaker open");
    expect(flat.openRungs).toBe(0);

    // Open ladder: the same breaker must not freeze rung management.
    const stateJson = db
      .query("SELECT state_json FROM ladder_paper_state WHERE symbol = ?")
      .get(opts.symbol) as { state_json: string } | null;
    const persisted = JSON.parse(
      stateJson?.state_json ??
        JSON.stringify({
          longRungs: [],
          shortRungs: [],
          longBase: 0,
          shortBase: 0,
        }),
    );
    db.query(
      `INSERT INTO ladder_paper_state (exchange, symbol, timeframe, state_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET
         state_json = excluded.state_json, updated_at = excluded.updated_at`,
    ).run(
      opts.exchange,
      opts.symbol,
      opts.timeframe,
      JSON.stringify({
        ...persisted,
        longRungs: [
          {
            rungIndex: 0,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 1,
            entryTimestamp: 0,
          },
        ],
        longBase: 100,
        lastTimestamp: 0,
      }),
      new Date().toISOString(),
    );

    const open = await run();
    expect(open.note).not.toContain("circuit breaker open");
    expect(open.closedThisIteration).toBeGreaterThan(0);
  });

  // PR #490 finding 2: with the breaker open and rung 1 already filled, the
  // bar machine must not fill rung 2 (new risk) but must still evaluate
  // rung 1's target exit. Pre-fix, the flat-only guard let the whole bar
  // through whenever any rung was open, fills included.
  it("blocks fills of unfilled rungs while the breaker is open but still exits filled rungs", () => {
    const opts = baseOptions();
    const seedAndFill = () => {
      const w = freshWorkingState(opts.initialCapital);
      const c0 = candle(100, 100, 100, 100, 0);
      advanceLadderBar(w, [c0], 0, opts, null); // seeds long levels 99 / 98
      const c1 = candle(100, 100, 98.9, 99, 1);
      const b1 = advanceLadderBar(w, [c0, c1], 1, opts, null); // fills rung 1 @ 99
      expect(b1.fills).toHaveLength(1);
      return { w, c0, c1 };
    };
    // Bar 2 touches rung 2's level (98) AND rung 1's target (100).
    const c2 = candle(99, 100.5, 97.9, 100, 2);

    const blockedRun = seedAndFill();
    const blocked = advanceLadderBar(
      blockedRun.w,
      [blockedRun.c0, blockedRun.c1, c2],
      2,
      opts,
      null,
      true,
    );
    expect(blocked.fills).toHaveLength(0);
    expect(blocked.closes.length).toBeGreaterThan(0);

    // Control: the same bar without the block fills rung 2.
    const openRun = seedAndFill();
    const open = advanceLadderBar(
      openRun.w,
      [openRun.c0, openRun.c1, c2],
      2,
      opts,
      null,
      false,
    );
    expect(open.fills).toHaveLength(1);
  });

  it("holds (never reprocesses) when no candle is newer than the last processed", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    // Iteration 1 processes the oscillator to flat (capital moves off 100).
    const series = oscillatorSeries();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(series as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
        ),
      );
    const first = await run();
    expect(first.closedThisIteration).toBeGreaterThan(0);
    const capitalAfterFirst = first.capital;

    // Iteration 2 sees the IDENTICAL window (no new candle): it must hold
    // without reprocessing — reprocessing would re-fill and re-close rungs,
    // double-counting capital.
    const second = await run();
    expect(second.action).toBe("hold");
    expect(second.note).toBe("no new candle");
    expect(second.capital).toBeCloseTo(capitalAfterFirst, 9);
    expect(second.closedThisIteration).toBe(0);
  });

  it("force-closes a rung held past maxHoldBars at the current close", () => {
    const opts = baseOptions({ maxHoldBars: 2 });
    // bar1 fills rung1; bars 2-4 keep price flat so neither TP nor boundary
    // hits. On bar 3 (entryBar 1, i=3 => held 2 bars) the rung must close.
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.4, 1), // fill rung1 @ 99
      candle(99.4, 99.4, 99.0, 99.2, 2), // hold (target 100, boundary 92)
      candle(99.2, 99.4, 99.0, 99.3, 3), // i-entryBar = 2 >= maxHoldBars -> close
    ];
    const w = freshWorkingState(100);
    expect(advanceLadderBar(w, candles, 1, opts, null).closes.length).toBe(0);
    expect(advanceLadderBar(w, candles, 2, opts, null).closes.length).toBe(0);
    expect(advanceLadderBar(w, candles, 3, opts, null).closes.length).toBe(1);
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(0);
    // Closed at the close price (99.3, above the 99 entry) => a small win.
    expect(w.totalWins).toBe(1);
    expect(w.totalLosses).toBe(0);
  });

  it("config match detects a persisted-vs-requested config drift", () => {
    const state = freshLadderState(baseOptions({ rungs: 1 }));
    expect(state.rungs).toBe(1);
    // A config mismatch must be reported (drives the flat re-seed / open-hold
    // paths in runLadderPaperTradingIteration).
    expect(configMatchesLadderState(state, baseOptions({ rungs: 1 }))).toBe(
      true,
    );
    expect(configMatchesLadderState(state, baseOptions({ rungs: 2 }))).toBe(
      false,
    );
    expect(
      configMatchesLadderState(
        state,
        baseOptions({ rungs: 1, gridStepPct: 0.5 }),
      ),
    ).toBe(false);
  });
});

describe("ladder config-mismatch force-reseed", () => {
  it("force-closes open rungs and re-seeds when config changed and force-reseed is set", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    // State persisted under the OLD config (gridMaxGrids 2) with a filled rung.
    const staleOpts = baseOptions({ gridMaxGrids: 2 });
    const staleState: LadderPaperState = {
      ...freshLadderState(staleOpts),
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: true,
          entryPrice: 99,
          entryBar: 1,
          entryTimestamp: 1000 * 60 * 15,
        },
      ],
      longBase: 100,
      capital: money(99),
      peakCapital: money(100),
    };
    await Effect.runPromise(repo.saveLadderState(staleState));

    // New options: gridMaxGrids 3 (the whitelist changed) + force-reseed.
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      gridMaxGrids: 3,
      configMismatchAction: "force-reseed",
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      // Current close 97 — a loss vs the 99 entry.
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100, 100, 100, 100, 0),
          candle(100, 99, 97, 97, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );

    expect(result.action).toBe("closed");
    expect(result.closedThisIteration).toBe(1);
    expect(result.openRungs).toBe(0);
    expect(result.note).toContain("force-closed 1 stale rung");

    // The persisted state must now match the NEW config (re-seeded fresh).
    const saved = await Effect.runPromise(
      repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(configMatchesLadderState(saved!, opts)).toBe(true);
  });

  // Review 6309770193 #6/B: a force-reseed close that is the day's first
  // close anchors the day at the COMBINED opening cash (1000), not this
  // partition's capitalBefore (99) — same baseline source as the
  // ordinary close path.
  it("anchors a force-reseed first close at the combined baseline", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const staleOpts = baseOptions({ gridMaxGrids: 2 });
    const staleState: LadderPaperState = {
      ...freshLadderState(staleOpts),
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: true,
          entryPrice: 99,
          entryBar: 1,
          entryTimestamp: 1000 * 60 * 15,
        },
      ],
      longBase: 100,
      capital: money(99),
      peakCapital: money(100),
    };
    await Effect.runPromise(repo.saveLadderState(staleState));
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      gridMaxGrids: 3,
      configMismatchAction: "force-reseed",
      combinedDailyBaselineCapital: 1000,
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100, 100, 100, 100, 0),
          candle(100, 99, 97, 97, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );
    expect(result.action).toBe("closed");
    const pool = `ladder:${opts.exchange}:${opts.symbol}:${opts.timeframe}`;
    expect(
      (
        await Effect.runPromise(
          repo.getStartOfDayCapital(new Date(0), money("1"), pool),
        )
      ).toString(),
    ).toBe("1000");
    const pending = await Effect.runPromise(
      repo.listPendingBreakerNotifications(),
    );
    expect(pending[0]?.startOfDayCapital.toString()).toBe("1000");
    db.close();
  });

  // Review 6310696230: the force-reseed booking path must forward the
  // DATED baseline map (not just the scalar) — scalar 1000 with a
  // verified dated 800 for the force-close day anchors at 800.
  it("anchors a force-reseed close with the dated baseline over the scalar", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const staleOpts = baseOptions({ gridMaxGrids: 2 });
    const staleState: LadderPaperState = {
      ...freshLadderState(staleOpts),
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: true,
          entryPrice: 99,
          entryBar: 1,
          entryTimestamp: 1000 * 60 * 15,
        },
      ],
      longBase: 100,
      capital: money(99),
      peakCapital: money(100),
    };
    await Effect.runPromise(repo.saveLadderState(staleState));
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      gridMaxGrids: 3,
      configMismatchAction: "force-reseed",
      combinedDailyBaselineCapital: "1000",
      combinedDailyBaselineByDate: new Map([["1970-01-01", money("800")]]),
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100, 100, 100, 100, 0),
          candle(100, 99, 97, 97, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );
    expect(result.action).toBe("closed");
    const pending = await Effect.runPromise(
      repo.listPendingBreakerNotifications(),
    );
    expect(pending[0]?.startOfDayCapital.toString()).toBe("800");
    db.close();
  });

  it("still holds (does not force-close) when the default action is used", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const staleOpts = baseOptions({ gridMaxGrids: 2 });
    const staleState: LadderPaperState = {
      ...freshLadderState(staleOpts),
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: true,
          entryPrice: 99,
          entryBar: 1,
          entryTimestamp: 1000 * 60 * 15,
        },
      ],
      longBase: 100,
      capital: money(99),
      peakCapital: money(100),
    };
    await Effect.runPromise(repo.saveLadderState(staleState));

    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      gridMaxGrids: 3, // mismatch, but default action = hold
    };
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () =>
        Effect.succeed([
          candle(100, 100, 100, 100, 0),
          candle(100, 99, 97, 97, 1),
        ] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );

    expect(result.action).toBe("hold");
    expect(result.openRungs).toBe(1);
    expect(result.note).toContain("config mismatch on open ladder");
  });
});

describe("ladder per-position max-drawdown kill", () => {
  it("force-closes a bleeding long rung past the per-position drawdown threshold", () => {
    const opts = baseOptions({
      leverage: 7,
      rungs: 1,
      maxPositionDrawdownPct: 3,
    });
    // rung1 fills @ 99 on bar 1; bar 2's close drops 4% below entry (95.1)
    // => per-position drawdown kill fires (before the ladder boundary at 92).
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.3, 1),
      candle(99.3, 99.3, 95.0, 95.1, 2),
    ];
    const w = freshWorkingState(100);
    advanceLadderBar(w, candles, 1, opts, null);
    const events = advanceLadderBar(w, candles, 2, opts, null);
    expect(events.closes).toHaveLength(1);
    expect(events.closes[0].reason).toBe("stop");
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(0);
    // The loss is capped by the close price (~4% on the rung's capital share
    // at 7x leverage), NOT the full liquidation wipe — the guard's whole
    // point is to exit before the ladder stop/liquidation takes more.
    expect(toNumber(w.capital)).toBeGreaterThan(60);
    expect(toNumber(w.capital)).toBeLessThan(100);
  });

  it("does not kill when the drawdown stays under the threshold", () => {
    const opts = baseOptions({
      leverage: 7,
      rungs: 1,
      maxPositionDrawdownPct: 3,
    });
    const candles = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.9, 99.3, 1),
      // close 98 = 1% below entry: under the 3% threshold, rung stays open.
      candle(99.3, 99.3, 97.5, 98.0, 2),
    ];
    const w = freshWorkingState(100);
    advanceLadderBar(w, candles, 1, opts, null);
    const events = advanceLadderBar(w, candles, 2, opts, null);
    expect(events.closes).toHaveLength(0);
    expect(w.longRungs.filter((r) => r.filled)).toHaveLength(1);
  });
});

// The live loop fetches a 2-candle window every iteration, so the current bar
// is ALWAYS index 1 and a fill stamps `entryBar 1`. The conservative-intrabar
// gate must therefore measure the entry with the absolute fill clock, not the
// window-relative index: with the index rule `entryBar < barIndex` is false
// forever and target exits never fire (2026-09-23: 52 max_hold + 18 stop + 0
// target over the demo's whole history).
describe("live 2-candle rolling window — target exits", () => {
  const gatewayOver = (windows: CandleLike[][]) => {
    let call = 0;
    return {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(windows[call++] as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
  };

  it("closes a target on the bar after entry even though entryBar === barIndex", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    // Bar 1 dips 2% through the long rung seeded at its open (99); its own
    // high re-touches the target (100) but the same bar must NOT close it.
    const entryWindow = [
      candle(100, 100.2, 99.9, 100.1, 0),
      candle(100, 100.2, 98, 99.2, 1),
    ];
    // Next iteration: a fresh 2-candle window whose current bar (index 1) is
    // the NEXT candle. Target 100 is touched again.
    const targetWindow = [
      candle(100, 100.2, 98, 99.2, 1),
      candle(100, 100.5, 99.6, 100.4, 2),
    ];
    const gateway = gatewayOver([entryWindow, targetWindow]);
    const opts = baseOptions({ rungs: 1, maxHoldBars: 0 });
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
        ),
      );

    const first = await run();
    expect(first.openRungs).toBe(1);
    expect(first.closedThisIteration).toBe(0);

    const second = await run();
    expect(second.closedThisIteration).toBe(1);

    const rows = db
      .query<{ exit_reason: string }, []>(
        "SELECT exit_reason FROM ladder_paper_trades",
      )
      .all();
    expect(rows.map((r) => r.exit_reason)).toEqual(["target"]);
    expect(second.openRungs).toBe(0);
  });

  it("still blocks a target on the entry bar itself", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const gateway = gatewayOver([
      [candle(100, 100.2, 99.9, 100.1, 0), candle(100, 100.5, 98, 100.4, 1)],
    ]);
    const opts = baseOptions({ rungs: 1, maxHoldBars: 0 });
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );
    expect(result.openRungs).toBe(1);
    expect(result.closedThisIteration).toBe(0);
    expect(
      db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM ladder_paper_trades",
        )
        .get()?.n,
    ).toBe(0);
  });

  // Review 6299861620 finding 5: a concurrent run commits an earlier
  // -3% close while this iteration is mid-bar (after its drain). The
  // stale drain said "empty"; delivery must re-read the queue and defer
  // this iteration's gain behind the earlier loss instead of applying
  // gain-first (which leaves the breaker closed past its limit).
  it("defers delivery behind a concurrent earlier pending notification", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts = baseOptions();
    const candles = oscillatorSeries();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "not used" } as never),
      fetchOHLCV: () => Effect.succeed(candles as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "not used" } as never),
      fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const delivered: number[] = [];
    const breaker: CircuitBreakerService = {
      recordTradeResult: (pnl) =>
        Effect.sync(() => {
          delivered.push(pnl instanceof Decimal ? toNumber(pnl) : pnl);
        }),
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    // Wrap the commit: simulate the concurrent run inserting ITS pending
    // row moments before this iteration's close commits (after the
    // iteration-start drain already returned "empty").
    const racing = Object.create(repo) as PaperTradingRepositoryService;
    Object.assign(racing, {
      recordLadderClose: (
        ...args: Parameters<PaperTradingRepositoryService["recordLadderClose"]>
      ) =>
        Effect.gen(function* () {
          const trades = args[1];
          db.query(
            `INSERT INTO breaker_notifications_pending
             (id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            "alien-loss",
            "-3",
            "100",
            (trades[0]?.closedAt ?? new Date()).toISOString().slice(0, 10),
            // Same booking pool as this iteration's close: the scoped
            // head check defers behind it (review 6311517190 #7).
            `ladder:${opts.exchange}:${opts.symbol}:${opts.timeframe}`,
            new Date().toISOString(),
          );
          return yield* repo.recordLadderClose(...args);
        }),
    });

    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, racing),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );
    expect(result.closedThisIteration).toBeGreaterThan(0);
    // Deferred: nothing applied ahead of the alien row.
    expect(delivered).toHaveLength(0);
    const pending = await Effect.runPromise(
      repo.listPendingBreakerNotifications(),
    );
    expect(pending).toHaveLength(2);
    expect(pending[0]?.id).toBe("alien-loss");
    expect(pending[1]?.realizedPnl.toString()).not.toBe("-3");
    db.close();
  });

  // Review 6299861620 finding 4: two rungs stop out; the first close
  // confirms, the second returns no fill. The confirmed exit must be
  // recovery-persisted before the second is attempted and survive the
  // rollback (bookable next iteration); only the unconfirmed rung stays
  // open, and the hold result exposes last-booked capital (finding 3).
  it("retains a confirmed rung exit when a later rung exit fails", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    // Dip fills both long rungs (levels 99 and 98); the rally to 100.2
    // then targets both (99.99 / 98.98) on the next bar.
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 97.5, 98, 1),
      candle(98, 100.2, 98, 100, 2),
    ];
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(series as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const base = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 1000 },
        "bybit-futures",
      ),
    );
    let closeCalls = 0;
    // OD4 (review 6309269704 nitpick): recovery durability must be
    // observable BEFORE the second venue close is attempted.
    let recoveriesAtSecondClose = -1;
    const flakyClose: FuturesExchangeAdapterService = {
      ...base,
      closePosition: (req) => {
        closeCalls += 1;
        if (closeCalls === 1) return base.closePosition(req);
        return Effect.sync(() => {
          recoveriesAtSecondClose = (
            db
              .query(
                "SELECT COUNT(*) AS n FROM confirmed_close_recovery WHERE engine = 'ladder'",
              )
              .get() as { n: number }
          ).n;
          return null;
        });
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, riskGuard),
          Effect.provideService(FuturesExchangeAdapter, flakyClose),
        ),
      );

    const first = await run();
    expect(first.action).toBe("hold");
    expect(first.note).toContain("rolled back");
    expect(first.note).toContain("retained in recovery");
    // Last BOOKED capital exposed, not the post-close partial capital.
    expect(first.capital).toBe(100);
    // Review 6309269704 #9/#10: the partial CLOSE snapshot lives only
    // in the recovery payload — no partial PnL is canonical and the
    // hold is explicitly unbooked. Review 6310298142 #3 narrows this
    // for ENTRIES: both confirmed entry fills were persisted to
    // canonical state at fill-confirm time (before any exit attempt),
    // so the retry replays them instead of re-sending venue orders.
    expect(first.bookingStatus).toBe("unbooked");
    expect(first.openRungs).toBe(0);
    expect(recoveriesAtSecondClose).toBe(1);
    const canonical = await Effect.runPromise(
      repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(canonical?.capital.toString()).toBe("100");
    expect(canonical?.longRungs.filter((r) => r.filled)).toHaveLength(2);
    const recoveries = await Effect.runPromise(
      repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
    );
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0]?.payload).toContain('"exitOrderId"');
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);

    // Next iteration: the retained confirmed exit books locally with no
    // venue order; the failed rung's close is not silently booked.
    await run();
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
    expect(
      await Effect.runPromise(
        repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
      ),
    ).toHaveLength(0);
    db.close();
  });

  // Review 6299861620 finding 2: a recovery payload missing the rung
  // `filled` flag must be rejected loudly (kill switch + row retained),
  // never booked and deleted.
  it("rejects a malformed ladder recovery payload missing filled flags", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const opts = baseOptions();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    // Hand-craft an otherwise plausible payload whose surviving rung is
    // missing `filled` (the finding's exact shape).
    const payload = JSON.stringify({
      kind: "ladder-close",
      state: {
        exchange: opts.exchange,
        symbol: opts.symbol,
        timeframe: opts.timeframe,
        initialCapital: 100,
        capital: "99",
        peakCapital: "100",
        totalWins: 0,
        totalLosses: 1,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            entryPrice: 99,
            entryBar: 1,
            entryTimestamp: 900000,
            filledQty: 0.1,
          },
        ],
        shortRungs: [],
        longBase: 100,
        shortBase: 0,
        paused: 0,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        rungs: 2,
        targetRatio: 1,
        onlyWithTrend: false,
        chopGateAdxThreshold: 0,
        maxHoldBars: 0,
        lastTimestamp: "1970-01-01T00:30:00.000Z",
        updatedAt: "1970-01-01T00:30:00.000Z",
      },
      trades: [
        {
          id: "ladder-trade:bad",
          exchange: opts.exchange,
          symbol: opts.symbol,
          timeframe: opts.timeframe,
          side: "long",
          rungIndex: 1,
          entryPrice: "99",
          exitPrice: "98",
          capitalBefore: "100",
          capitalAfter: "99",
          pnl: "-1",
          pnlPct: "-1",
          exitReason: "stop",
          openedAt: "1970-01-01T00:15:00.000Z",
          closedAt: "1970-01-01T00:30:00.000Z",
        },
      ],
      breakerPnl: "-1",
      notificationId: "ladder:bad",
    });
    await Effect.runPromise(
      repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:bad",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload,
        createdAt: new Date().toISOString(),
      }),
    );
    const engaged: string[] = [];
    const killSwitch = {
      engage: (reason: string) => {
        engaged.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(engaged.length > 0),
      getReason: () => Effect.succeed(engaged[0] ?? ""),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );
    expect(result.note).toContain("unparseable");
    expect(result.bookingStatus).toBe("unbooked");
    expect(engaged).toHaveLength(1);
    expect(engaged[0]).toContain("malformed");
    // Row retained for inspection; nothing booked.
    expect(
      await Effect.runPromise(
        repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
      ),
    ).toHaveLength(1);
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    db.close();
  });

  // Shared rig for the review-6309269704 live-entry/recovery tests below.
  async function ladderLiveRig(series: readonly CandleLike[]) {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(series as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    const riskGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 2,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: Number.MAX_SAFE_INTEGER,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    const adapter = await Effect.runPromise(
      makeSimulatedFuturesExchangeAdapterService(
        gateway,
        { USDT: 100000 },
        "bybit-futures",
      ),
    );
    const recordKillSwitch = () => {
      const engaged: string[] = [];
      return {
        engaged,
        service: {
          engage: (reason: string) => {
            engaged.push(reason);
            return Effect.void;
          },
          disengage: () => Effect.void,
          isEngaged: () => Effect.succeed(engaged.length > 0),
          getReason: () => Effect.succeed(engaged[0] ?? ""),
        },
      };
    };
    return { db, repo, gateway, riskGuard, adapter, recordKillSwitch };
  }

  const stopOutSeries = () => [
    candle(100, 100, 100, 100, 0),
    candle(100, 100, 97.5, 98, 1),
    candle(98, 100.2, 98, 100, 2),
  ];

  // Review 6309269704 #4: a failed scoped PnL read must fail closed —
  // the entry is blocked (bar rolled back), never approved at zero PnL.
  it("blocks a live ladder entry when the scoped PnL read fails", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    const failingPnlRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingPnlRepo, {
      getTodayRealizedPnl: (_date?: Date, _pool?: string) =>
        Effect.fail(
          new PaperTradingRepositoryError("pnl decode boom (test injection)"),
        ),
    });
    let placed = 0;
    const counting: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placed += 1;
        return rig.adapter.placeOrder(req);
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingPnlRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, counting),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.note).toContain("pnl decode boom");
    expect(placed).toBe(0);
    rig.db.close();
  });

  // Review 6309269704 #5: watchlist combined capital (1000 = 500+500) is
  // the daily-loss denominator: a combined -12 day is 1.2%, not 2.4% of
  // one partition, and the breaker baseline anchors at 1000.
  it("measures ladder daily loss against combined watchlist capital", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, initialCapital: 500 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      combinedDailyBaselineCapital: 1000,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const now = new Date();
    // Prior combined-ledger loss today, anchored at the combined 1000
    // baseline exactly as a watchlist sibling partition would book it.
    await Effect.runPromise(
      rig.repo.recordLadderClose(
        freshLadderState(opts),
        [
          {
            id: "combined-seed-loss",
            exchange: opts.exchange,
            symbol: opts.symbol,
            timeframe: "15m",
            side: "long",
            rungIndex: 0,
            entryPrice: money("100"),
            exitPrice: money("99"),
            capitalBefore: money("500"),
            capitalAfter: money("488"),
            pnl: money("-12"),
            pnlPct: money("-2.4"),
            exitReason: "stop",
            openedAt: new Date(now.getTime() - 900_000),
            closedAt: now,
          },
        ],
        money("-12"),
        "ladder:combined-seed-loss",
        undefined,
        money("1000"),
      ),
    );
    let placed = 0;
    const counting: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placed += 1;
        return rig.adapter.placeOrder(req);
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, counting),
      ),
    );
    expect(placed).toBeGreaterThan(0);
    expect(result.action).not.toBe("hold");
    const pending = await Effect.runPromise(
      rig.repo.listPendingBreakerNotifications(),
    );
    expect(pending.length).toBeGreaterThan(0);
    expect(pending[0]?.startOfDayCapital.toString()).toBe("1000");
    rig.db.close();
  });

  // Review 6309269704 #6: if the FIRST confirmed rung exit cannot be
  // recovery-persisted, latch the kill switch with the confirmed order
  // identity — never roll back silently to the old open rung.
  it("latches the kill switch when the first confirmed rung recovery cannot be saved", async () => {
    const rig = await ladderLiveRig(stopOutSeries());
    const failingSaveRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingSaveRepo, {
      saveConfirmedCloseRecovery: (_recovery: ConfirmedCloseRecovery) =>
        Effect.fail(
          new PaperTradingRepositoryError(
            "recovery disk full (test injection)",
          ),
        ),
    });
    const killSwitch = rig.recordKillSwitch();
    let closeCalls = 0;
    const counting: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return rig.adapter.closePosition(req);
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingSaveRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, counting),
        Effect.provideService(KillSwitch, killSwitch.service),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("KILL SWITCH ENGAGED");
    expect(result.note).toContain("manual reconciliation");
    expect(killSwitch.engaged.length).toBeGreaterThan(0);
    expect(killSwitch.engaged[0]).toContain("manual reconciliation");
    expect(closeCalls).toBe(1);
    const canonical = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // No canonical write at all: last-booked (seeded) state stands.
    expect(canonical?.capital.toString()).toBe("100");
    rig.db.close();
  });

  // Review 6309269704 #7: per-rung recovery rows survive until the batch
  // booking transaction commits — a failing batch booking retains them.
  it("retains per-rung recoveries when the batch booking fails", async () => {
    const rig = await ladderLiveRig(stopOutSeries());
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
    });
    const killSwitch = rig.recordKillSwitch();
    const opts: LadderPaperTradingOptions = {
      ...baseOptions(),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingBookRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
        Effect.provideService(KillSwitch, killSwitch.service),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const ids = recoveries.map((r) => r.id);
    // Per-rung rows (ladder-close:ladder:<trade>) AND the batch row.
    expect(ids.some((id) => id.startsWith("ladder-close:ladder:"))).toBe(true);
    expect(ids.some((id) => id.includes("|"))).toBe(true);
    rig.db.close();
  });

  // Review 6309770193 #3/C: a scoped PnL/count read failure blocks NEW
  // entries but must not abort the executor before held-rung stops
  // execute this iteration. Phase 1 fills a long rung live; phase 2
  // (reads failing) drops through the stop — the close must still go
  // to the venue and book, with zero new entry orders.
  it("executes a held rung stop when the entry PnL read fails", async () => {
    const series = oneSidedLongSeries().slice(0, 2);
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const phase1 = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
      ),
    );
    expect(phase1.openRungs).toBeGreaterThan(0);

    // Deteriorating bar: low 90 blows through the rung's boundary stop
    // and would seed fresh rungs below if entries were allowed.
    series.push(candle(99, 99, 90, 95, 2));
    const failingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(failingRepo, {
      getTodayRealizedPnl: (_date?: Date, _pool?: string) =>
        Effect.fail(
          new PaperTradingRepositoryError("pnl decode boom (test injection)"),
        ),
    });
    let placed = 0;
    let closes = 0;
    const counting: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placed += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closes += 1;
        return rig.adapter.closePosition(req);
      },
    };
    const phase2 = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, counting),
      ),
    );
    expect(placed).toBe(0);
    expect(closes).toBeGreaterThan(0);
    expect(phase2.closedThisIteration).toBeGreaterThan(0);
    expect(phase2.openRungs).toBe(0);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved!.longRungs.filter((r) => r.filled)).toHaveLength(0);
    rig.db.close();
  });

  // Review 6309770193 #4/D: when a completed batch recovery and its
  // per-rung recoveries coexist, the batch replays FIRST (its state
  // carries the configured post-loss pause 3; per-rung snapshots hold
  // the pre-bar pause 0) and consumes the per-rung rows in the same
  // transaction — the pause must survive replay.
  it("replays the completed batch before per-rung snapshots", async () => {
    // Boundary-stop series: both filled rungs stop out on the last bar,
    // which sets the post-loss pause (3) in the batch state only.
    const rig = await ladderLiveRig([
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 97.5, 98, 1),
      candle(99, 99, 90, 95, 2),
    ]);
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
    });
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const failed = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingBookRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
        Effect.provideService(KillSwitch, rig.recordKillSwitch().service),
      ),
    );
    expect(failed.bookingStatus).toBe("unbooked");
    const retained = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(retained.length).toBeGreaterThan(1);
    expect(retained.some((r) => r.id.includes("|"))).toBe(true);

    // Restart with a working repository: replay must land the batch
    // state (paused 3), not the per-rung pre-bar snapshots (paused 0).
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
      ),
    );
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.paused).toBe(3);
    const after = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(after).toHaveLength(0);
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBeGreaterThan(1);
    rig.db.close();
  });
  // Review 6311517190 #4: a setTradingStop failure after a confirmed
  // entry must NOT abort the bar — the fill is retained with
  // bracketPending set, further entries block, and software exits
  // still evaluate/execute for confirmed rungs (the target close on
  // the next bar books in the SAME iteration; the booked close
  // removes the pending marker with the rung).
  it("keeps software exits available when bracket attachment fails", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    let bracketCalls = 0;
    let placedOrders = 0;
    const bracketReqs: { takeProfit?: number }[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      setTradingStop: (req) => {
        bracketCalls += 1;
        bracketReqs.push({ takeProfit: req.takeProfit?.toNumber() });
        return Effect.fail(new ExchangeError("venue bracket boom (test)"));
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await run();
    // The bar's target exit executed via the software close despite
    // the bracket failure — no hold, entry never re-sent.
    expect(first.action).toBe("closed");
    expect(first.bookingStatus).not.toBe("unbooked");
    expect(placedOrders).toBe(1);
    expect(bracketCalls).toBe(1);
    // First-submission prices come from the THEORETICAL fill (99):
    // TP = 99 * 1.01 = 99.99.
    expect(bracketReqs[0]?.takeProfit).toBeCloseTo(99.99, 10);
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBe(1);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(retained?.longRungs.some((r) => r.filled)).toBe(false);
    rig.db.close();
  });

  // Review 6311517190 #4 (6311103299 #5 successor): a candle that
  // FILLS rungs and crosses their model stops, with bracket attachment
  // failing for every fill, must still execute the software stops in
  // the SAME iteration — the bracket error keeps the pending marker
  // (removed with each booked close) and blocks further entries, but
  // never returns before stop processing.
  //
  // Review 6311806578 #2: after the FIRST bracket failure the entry
  // loop STOPS submitting — the second rung is never sent, its modeled
  // close is excluded from live accounting (no booked trade), and it
  // is restored unfilled; the confirmed first rung's software stop
  // still executes this iteration.
  it("executes stops on the fill bar even when bracket attachment fails", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    let bracketCalls = 0;
    let placedOrders = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      setTradingStop: () => {
        bracketCalls += 1;
        return Effect.fail(new ExchangeError("venue bracket boom (test)"));
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await run();
    expect(first.action).toBe("closed");
    expect(first.bookingStatus).not.toBe("unbooked");
    // Only the FIRST rung was ever sent (entry + bracket): the loop
    // stopped at the bracket failure instead of sending rung 2.
    expect(placedOrders).toBe(1);
    expect(bracketCalls).toBe(1);
    // Only the confirmed rung's stop books; the unsent rung's modeled
    // close is excluded from live accounting.
    const trades = rig.db
      .query(
        "SELECT exit_reason, rung_index FROM ladder_paper_trades ORDER BY rung_index",
      )
      .all() as Array<{ exit_reason: string; rung_index: number }>;
    expect(trades.length).toBe(1);
    expect(trades[0]?.exit_reason).toBe("stop");
    expect(trades[0]?.rung_index).toBe(1);
    // Review 6312080197 #12: the reported count is the FINAL booked
    // list (1), not the modeled count (2).
    expect(first.closedThisIteration).toBe(1);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // No filled rungs survive; rung 2 is restored UNFILLED (it can fill
    // for real on a later bar instead of being silently closed).
    expect(retained?.longRungs.some((r) => r.filled)).toBe(false);
    expect(
      retained?.longRungs.some((r) => r.rungIndex === 2 && r.filled === false),
    ).toBe(true);
    // Review 6312080197 #5: restoration keeps the ORIGINAL geometry —
    // side base 100 (not the cleared 0) and rung step 1 (not the
    // level-derived 0.98), so the next stop anchors at 93, not -6.86.
    expect(retained?.longBase).toBe(100);
    const restored2 = retained?.longRungs.find((r) => r.rungIndex === 2);
    expect(restored2?.step).toBe(1);
    expect(restored2?.level).toBe(98);
    rig.db.close();
  });

  // Review 6311103299 #6: a bar that fills a newly seeded SHORT and stops
  // an existing LONG — the per-rung close recovery must carry the entry
  // checkpoint's short geometry (base + armed rungs), not the pre-bar
  // snapshot (base 0), or the surviving short stops at a wrong boundary
  // after replay.
  it("preserves confirmed entry geometry in per-rung close recovery", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 102, 92, 95, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    // Batch booking fails: the per-rung recovery must be retained with
    // the short geometry intact.
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    // Capture every recovery payload AT SAVE TIME (review 6311517190
    // #11): the incremental per-rung checkpoint is saved first and the
    // fallback batch recovery overwrites the same-id row afterwards,
    // so only the captured sequence proves the incremental payload
    // itself carried the short geometry.
    const capturedSaves: { id: string; payload: string }[] = [];
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) => {
        capturedSaves.push({ id: r.id, payload: r.payload });
        return rig.repo.saveConfirmedCloseRecovery!(r);
      },
    });
    // Review 6311517190 #10: the simulated venue nets to one position
    // and holds only the shorts this bar opens — its closePosition
    // would buy back SHORT, not sell the seeded LONG. Stub the close
    // to confirm ONLY the expected long-reducing (sell) request and
    // assert the confirmed short quantity is left unchanged.
    const closeReqs: { side: string; size: number }[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeReqs.push({ side: req.side, size: req.size.toNumber() });
        if (req.side === "sell") {
          return Effect.succeed({
            orderId: "stub-long-close",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: req.price ?? money(95),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        return rig.adapter.closePosition(req);
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingBookRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    // The long close was the modeled long-reducing sell of the seeded
    // rung (qty 0.1); the venue short that remains is untouched by it.
    expect(closeReqs).toEqual([{ side: "sell", size: 0.1 }]);
    // Incremental checkpoint FIRST (then the batch fallback): captured
    // at save time, before any same-id overwrite could mask it.
    const incremental = capturedSaves.find((s) =>
      s.id.startsWith("ladder-close:ladder:"),
    );
    expect(incremental).toBeDefined();
    const payload = JSON.parse(incremental!.payload) as {
      state: {
        shortBase: number;
        shortRungs: Array<{
          rungIndex: number;
          level: number;
          filled?: boolean;
          filledQty?: number;
        }>;
      };
    };
    expect(payload.state.shortBase).toBe(100);
    expect(payload.state.shortRungs.find((r) => r.rungIndex === 2)?.level).toBe(
      102,
    );
    const shortQty = payload.state.shortRungs
      .filter((r) => r.filled === true)
      .reduce((sum, r) => sum + (r.filledQty ?? 0), 0);
    const venuePosition = await Effect.runPromise(
      rig.adapter.getPosition(opts.symbol, "USDT-FUTURES"),
    );
    expect(venuePosition?.side).toBe("short");
    expect(venuePosition?.quantity.toNumber()).toBeCloseTo(shortQty, 10);
    rig.db.close();
  });

  // Review 6311517190 #2/#3: a restart retries a pending bracket with
  // the SAME prices submitted first (persisted in the checkpoint,
  // derived from the THEORETICAL fill price 99 — not recomputed from
  // the confirmed 99.50), and does so BEFORE candle fetching, so an
  // OHLCV outage cannot starve the retry. Entry order never re-sent.
  it("retries pending brackets before candle fetch with first-submission prices", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.5, 99, 1),
    ];
    const rig = await ladderLiveRig(series);
    let bracketArmed = true;
    let placedOrders = 0;
    const bracketPrices: number[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        // Venue confirms at 99.50, diverging from the theoretical 99:
        // a retry recomputing from the confirmed price would send
        // TP 100.495 instead of the first submission's 99.99.
        return rig.adapter
          .placeOrder(req)
          .pipe(
            Effect.map((fill) => ({ ...fill, filledPrice: money("99.50") })),
          );
      },
      setTradingStop: (req) => {
        bracketPrices.push(req.takeProfit?.toNumber() ?? Number.NaN);
        return bracketArmed
          ? Effect.fail(new ExchangeError("venue bracket boom (test)"))
          : rig.adapter.setTradingStop!(req);
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const runWithGateway = (gateway: typeof rig.gateway) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runWithGateway(rig.gateway);
    expect(first.bookingStatus).not.toBe("unbooked");
    expect(placedOrders).toBe(1);
    expect(bracketPrices).toEqual([99.99]);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const retainedRung = retained?.longRungs.find((r) => r.filled);
    expect(retainedRung?.bracketPending).toBe(true);
    expect(retainedRung?.bracketTakeProfit).toBeCloseTo(99.99, 10);
    expect(retainedRung?.entryPrice).toBeCloseTo(99.5, 10);
    // Restart with candles UNAVAILABLE and the bracket venue recovered:
    // the retry must still fire (before the fetch fails the iteration).
    bracketArmed = false;
    const noCandles = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.fail({ reason: "ohlcv down (test)" } as never),
    };
    let rejected = false;
    try {
      await runWithGateway(noCandles);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(placedOrders).toBe(1); // entry never re-sent
    expect(bracketPrices).toEqual([99.99, 99.99]); // SAME prices resent
    const cleared = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(
      cleared?.longRungs.find((r) => r.filled)?.bracketPending,
    ).toBeUndefined();
    rig.db.close();
  });

  // Review 6311517190 #9: a bracket-marker SAVE failure after the
  // venue accepted the bracket is NOT an unretained fill — the entry
  // checkpoint committed and the bracket protects the position, so
  // the iteration reports the retained fill (no manual-reconciliation
  // unbooked hold) and the close still books.
  it("reports a retained fill when only the bracket marker save fails", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    let markerSaveFailed = false;
    const flakySaveRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(flakySaveRepo, {
      saveLadderState: (state: LadderPaperState) => {
        // Fail ONLY the bracket-marker-clear save: the first persisted
        // state whose filled live rung no longer carries bracketPending
        // (the entry checkpoint before it still carries the marker).
        const isMarkerClear = state.longRungs.some(
          (r) => r.filled && r.entryOrderId !== undefined && !r.bracketPending,
        );
        if (isMarkerClear && !markerSaveFailed) {
          markerSaveFailed = true;
          return Effect.fail(
            new PaperTradingRepositoryError("marker save boom (test)"),
          );
        }
        return rig.repo.saveLadderState(state);
      },
    });
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, flakySaveRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
      ),
    );
    expect(markerSaveFailed).toBe(true);
    expect(result.bookingStatus).not.toBe("unbooked");
    expect(result.note).not.toContain("manual reconciliation");
    expect(result.action).toBe("closed");
    rig.db.close();
  });

  // Review 6311517190 #7: an unresolved deferred loss in ANOTHER pool
  // must not block this pool's drain or entries — the iteration-start
  // drain is pool-scoped (repo-level FIFO holds within the pool).
  //
  // Review 6311806578 #10: a REAL CircuitBreaker is installed so the
  // drain actually reaches queue processing (without one it returns
  // before reading the queue and the isolation assertion is vacuous),
  // plus a same-pool control proving the unresolved row DOES block
  // entries in its own pool.
  it("does not let another pool's deferred loss block this pool", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    await Effect.runPromise(rig.repo.ensureTables());
    rig.db
      .query(
        `INSERT INTO breaker_notifications_pending
       (id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "alien-deferred",
        "-12",
        "0",
        "2026-08-21",
        "ladder-wl:other-pool",
        1,
        new Date().toISOString(),
      );
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const { makeCircuitBreakerService } =
      await import("../risk/circuit-breaker.js");
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
        Effect.provideService(
          CircuitBreaker,
          makeCircuitBreakerService(rig.db, 2),
        ),
      ),
    );
    expect(result.note).not.toContain("anchor-pending");
    expect(result.action).toBe("closed");
    // The alien row is untouched (neither delivered nor deleted here).
    const alien = rig.db
      .query(
        "SELECT anchor_pending FROM breaker_notifications_pending WHERE id = ?",
      )
      .get("alien-deferred") as { anchor_pending: number } | null;
    expect(alien?.anchor_pending).toBe(1);
    rig.db.close();

    // Same-pool control: the SAME unresolved row under THIS pool's key
    // (ladder:<exchange>:<symbol>:<timeframe> for baseOptions) blocks
    // entries — no fills, no trades — while the row stays retained.
    const rig2 = await ladderLiveRig(oneSidedLongSeries());
    await Effect.runPromise(rig2.repo.ensureTables());
    rig2.db
      .query(
        `INSERT INTO breaker_notifications_pending
       (id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "own-deferred",
        "-12",
        "0",
        "2026-08-21",
        "ladder:bybit:TEST:15m",
        1,
        new Date().toISOString(),
      );
    let placed2 = 0;
    const countingAdapter: FuturesExchangeAdapterService = {
      ...rig2.adapter,
      placeOrder: (req) => {
        placed2 += 1;
        return rig2.adapter.placeOrder(req);
      },
    };
    const blocked = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig2.repo),
        Effect.provideService(MarketDataGateway, rig2.gateway),
        Effect.provideService(RiskGuard, rig2.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, countingAdapter),
        Effect.provideService(
          CircuitBreaker,
          makeCircuitBreakerService(rig2.db, 2),
        ),
      ),
    );
    expect(placed2).toBe(0);
    expect(blocked.action).not.toBe("closed");
    expect(blocked.action).not.toBe("opened");
    const ownTrades = (
      rig2.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(ownTrades).toBe(0);
    const own = rig2.db
      .query(
        "SELECT anchor_pending FROM breaker_notifications_pending WHERE id = ?",
      )
      .get("own-deferred") as { anchor_pending: number } | null;
    expect(own?.anchor_pending).toBe(1);
    rig2.db.close();
  });

  // Review 6311806578 #3: replaying a per-rung close recovery must
  // preserve a SURVIVING rung's pending bracket (marker + first-submit
  // prices). Scenario: seeded long closes on a bar that also fills a
  // short whose bracket fails; batch booking fails so the per-rung
  // recovery is retained; the next iteration (healthy repo) replays it.
  // The decoded short must still carry bracketPending so the retry
  // selects it.
  it("preserves a surviving rung's pending bracket through close recovery replay", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 102, 92, 95, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    // Review 6312080197 #10: allow the FIRST recovery save (the
    // incremental per-rung payload) and fail the fallback batch save,
    // so the fallback cannot overwrite the incremental payload under
    // the same recovery id. Capture payloads at save time.
    const recoverySaves: string[] = [];
    let recoverySaveCalls = 0;
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) => {
        recoverySaveCalls += 1;
        recoverySaves.push(r.payload);
        if (recoverySaveCalls > 1) {
          return Effect.fail(
            new PaperTradingRepositoryError(
              "fallback recovery save boom (test injection)",
            ),
          );
        }
        return rig.repo.saveConfirmedCloseRecovery!(r);
      },
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "sell") {
          return Effect.succeed({
            orderId: "stub-long-close",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: req.price ?? money(95),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        return rig.adapter.closePosition(req);
      },
      // The newly filled short's bracket fails → bracketPending set.
      setTradingStop: () =>
        Effect.fail(new ExchangeError("venue bracket boom (test)")),
    };
    const runWith = (
      repo: PaperTradingRepositoryService,
      gateway: typeof rig.gateway,
    ) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runWith(failingBookRepo, rig.gateway);
    expect(first.bookingStatus).toBe("unbooked");
    // The incremental payload (first save) must carry the surviving
    // short's bracket marker + exact prices; the failed fallback save
    // must not have overwritten it under the same id.
    expect(recoverySaves.length).toBeGreaterThanOrEqual(2);
    const incrementalPayload = JSON.parse(recoverySaves[0]!) as {
      state: {
        shortRungs: Array<{
          filled: boolean;
          bracketPending?: boolean;
          bracketTakeProfit?: number;
          bracketStopLoss?: number;
        }>;
      };
    };
    const incrementalShort = incrementalPayload.state.shortRungs.find(
      (r) => r.filled,
    );
    expect(incrementalShort?.bracketPending).toBe(true);
    // Replay with the healthy repo; candles unavailable so nothing but
    // the replay (and bracket retry) can run.
    const noCandles = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.fail({ reason: "ohlcv down (test)" } as never),
    };
    let rejected = false;
    try {
      await runWith(rig.repo, noCandles);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    const booked = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const short = booked?.shortRungs.find((r) => r.filled);
    expect(short).toBeDefined();
    expect(short?.bracketPending).toBe(true);
    expect(short?.bracketTakeProfit).toBeGreaterThan(0);
    // Exact incremental prices survive replay (no fallback overwrite).
    expect(short?.bracketTakeProfit).toBe(incrementalShort?.bracketTakeProfit);
    expect(short?.bracketStopLoss).toBe(incrementalShort?.bracketStopLoss);
    rig.db.close();
  });

  // Review 6311806578 #4: two held rungs stop; the first exit confirms,
  // the second returns no fill. The recovery replay books the first
  // close with the PRE-BAR cursor, so the next iteration re-fetches the
  // same candles and retries the second stop — without re-sending the
  // first (already-confirmed) exit.
  it("retries an unconfirmed stop after replay books the partial close", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-2",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let failSecondClose = true;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        if (failSecondClose && closeCalls === 2) {
          return Effect.succeed(null);
        }
        return Effect.succeed({
          orderId: `stub-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await run();
    // First exit confirmed + recovery-persisted; second unconfirmed →
    // unbooked hold, canonical state still the seeded one.
    expect(first.bookingStatus).toBe("unbooked");
    expect(closeCalls).toBe(2);
    failSecondClose = false;
    const callsBeforeReplayRun = closeCalls;
    const second = await run();
    expect(second.bookingStatus).not.toBe("unbooked");
    // Exactly ONE more venue close: the retained rung's stop retry.
    // The replayed first exit was never re-sent.
    expect(closeCalls - callsBeforeReplayRun).toBe(1);
    const trades = rig.db
      .query("SELECT rung_index FROM ladder_paper_trades ORDER BY rung_index")
      .all() as Array<{ rung_index: number }>;
    expect(trades.map((t) => t.rung_index)).toEqual([1, 2]);
    rig.db.close();
  });

  // Review 6311806578 #5: the breaker decision is refreshed AFTER the
  // candle fetch — a sibling opening the pool breaker during the fetch
  // must suppress new entries (shadow mode has no later live check)
  // while the iteration still processes the returned candles.
  it("re-reads the breaker after fetching candles before admitting entries", async () => {
    const rig = await ladderLiveRig(oneSidedLongSeries());
    let breakerOpen = false;
    const breaker: CircuitBreakerService = {
      recordTradeResult: () => Effect.void,
      isOpen: () => Effect.succeed(breakerOpen),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () => {
        // Sibling books the pool-tripping loss while we wait on OHLCV.
        breakerOpen = true;
        return Effect.succeed(oneSidedLongSeries() as Candle[]);
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );
    expect(result.action).not.toBe("opened");
    expect(result.action).not.toBe("closed");
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBe(0);
    rig.db.close();
  });

  // Review 6311806578 #6: when the retained-bracket retry attaches at
  // the venue but the marker-clear WRITE fails, the iteration must NOT
  // skip the candle — software exits still execute (the venue bracket
  // may be target-only), entries stay blocked, no kill latch.
  it("still executes software exits when only the bracket marker write fails", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 98.5, 99, 1),
    ];
    const rig = await ladderLiveRig(series);
    let bracketArmed = true;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      setTradingStop: (req) =>
        bracketArmed
          ? Effect.fail(new ExchangeError("venue bracket boom (test)"))
          : rig.adapter.setTradingStop!(req),
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const killSwitch = rig.recordKillSwitch();
    const runWith = (repo: PaperTradingRepositoryService) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.provideService(KillSwitch, killSwitch.service),
        ),
      );
    const first = await runWith(rig.repo);
    expect(first.bookingStatus).not.toBe("unbooked");
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(retained?.longRungs.find((r) => r.filled)?.bracketPending).toBe(
      true,
    );
    // Phase 2: bracket venue recovers, a stop candle arrives, and
    // EVERY marker-clearing save fails (review 6312080197 #11) — a
    // fail-once injector would let a retry succeed and mask the bug.
    // The atomic close booking (recordLadderClose) still succeeds.
    bracketArmed = false;
    series.push(candle(99, 99, 90, 95, 2));
    let markerFailures = 0;
    const flakyRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(flakyRepo, {
      saveLadderState: (state: LadderPaperState) => {
        const isMarkerClear = state.longRungs.some(
          (r) => r.filled && r.entryOrderId !== undefined && !r.bracketPending,
        );
        if (isMarkerClear) {
          markerFailures += 1;
          return Effect.fail(
            new PaperTradingRepositoryError("marker save boom (test)"),
          );
        }
        return rig.repo.saveLadderState(state);
      },
    });
    const second = await runWith(flakyRepo);
    expect(markerFailures).toBeGreaterThan(0);
    expect(killSwitch.engaged).toHaveLength(0);
    expect(second.bookingStatus).not.toBe("unbooked");
    expect(second.action).toBe("closed");
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBeGreaterThan(0);
    rig.db.close();
  });

  // Review 6312080197 #2: a candle touches two rungs and neither hits
  // an exit; the first fill confirms but its bracket fails, so the
  // second order is never sent. With NO modeled close, the unsent
  // rung must still be restored ARMED — committing it filled would
  // skip its real entry next candle (or later send a reduce-only
  // order for a position never opened).
  it("restores an unsent fill armed even when it has no modeled close", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 97, 99, 1)];
    const rig = await ladderLiveRig(series);
    let placedOrders = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      setTradingStop: () =>
        Effect.fail(new ExchangeError("venue bracket boom (test)")),
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.bookingStatus).not.toBe("unbooked");
    expect(result.closedThisIteration).toBe(0);
    expect(placedOrders).toBe(1);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung1 = retained?.longRungs.find((r) => r.rungIndex === 1);
    const rung2 = retained?.longRungs.find((r) => r.rungIndex === 2);
    expect(rung1?.filled).toBe(true);
    expect(rung1?.bracketPending).toBe(true);
    expect(rung2?.filled).toBe(false);
    expect(rung2?.step).toBe(1);
    expect(retained?.longBase).toBe(100);
    rig.db.close();
  });

  // Review 6312080197 #3: long rung 1 closes, long rung 2 is excluded
  // as unsent, then a held short closes. The short's incremental
  // recovery must NOT treat rung 2's skipped index as a model-kept
  // close — no rung removal, no outcome count, no modeled PnL in the
  // recovery snapshot (a crash+replay would otherwise book PnL with
  // no trade row for rung 2).
  it("excludes unsent closes from incremental close recovery", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 98, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-short-1",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const captured: string[] = [];
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) => {
        captured.push(r.payload);
        return rig.repo.saveConfirmedCloseRecovery!(r);
      },
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      setTradingStop: () =>
        Effect.fail(new ExchangeError("venue bracket boom (test)")),
      closePosition: (req) =>
        Effect.succeed({
          orderId: `stub-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingBookRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    interface CapturedPayload {
      trades: Array<{ side: string }>;
      state: {
        longRungs: Array<{ rungIndex: number; filled: boolean }>;
        totalWins: number;
        totalLosses: number;
      };
    }
    const shortIncremental = captured
      .map((p) => JSON.parse(p) as CapturedPayload)
      .find((p) => p.trades.length === 1 && p.trades[0]!.side === "short");
    expect(shortIncremental).toBeDefined();
    // Rung 2 stays armed; only long-1 (loss) and short (win) count.
    const rung2 = shortIncremental?.state.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(rung2?.filled).toBe(false);
    expect(shortIncremental?.state.totalLosses).toBe(1);
    expect(shortIncremental?.state.totalWins).toBe(1);
    rig.db.close();
  });

  // Review 6312080197 #4 (generation clamp): a stop ratio that drives
  // the generated stop non-positive (fill 99, step ~0.99, ratio 101)
  // must OMIT that leg at the source — the venue request and the
  // persisted checkpoint never carry a negative stop.
  it("omits a non-positive generated bracket stop leg at generation", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 99, 99.5, 1),
    ];
    const rig = await ladderLiveRig(series);
    const stopReqs: Array<{ takeProfit?: unknown; stopLoss?: unknown }> = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      setTradingStop: (req) => {
        stopReqs.push({
          takeProfit: req.takeProfit,
          stopLoss: req.stopLoss,
        });
        return Effect.fail(new ExchangeError("venue bracket boom (test)"));
      },
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, stopRatio: 101 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(stopReqs).toHaveLength(1);
    expect(stopReqs[0]?.stopLoss).toBeUndefined();
    expect(stopReqs[0]?.takeProfit).toBeDefined();
    rig.db.close();
  });

  // Review 6312080197 #4 (legacy acceptance): a recovery payload
  // persisted BEFORE the generation clamp may carry a negative
  // engine-generated stop on a bracketPending rung — recovery must
  // still book the sibling close instead of rejecting the payload.
  it("rejects recovery carrying a negative bracket stop (no legacy exception)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 102, 92, 95, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "sell") {
          return Effect.succeed({
            orderId: "stub-long-close",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: req.price ?? money(95),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        return rig.adapter.closePosition(req);
      },
      setTradingStop: () =>
        Effect.fail(new ExchangeError("venue bracket boom (test)")),
    };
    const runWith = (repo: PaperTradingRepositoryService) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runWith(failingBookRepo);
    expect(first.bookingStatus).toBe("unbooked");
    // Corrupt the retained payload's surviving-rung stop to a negative
    // (bracketPending marker kept). Review 6312368739 A6: the marker
    // proves nothing about provenance — validation rejects nonpositive
    // legs outright (new checkpoints omit them at generation), the
    // replay fails closed, and the recovery row is retained.
    const row = rig.db
      .query("SELECT payload FROM confirmed_close_recovery LIMIT 1")
      .get() as { payload: string } | null;
    expect(row).not.toBeNull();
    const payload = JSON.parse(row!.payload) as {
      state: {
        shortRungs: Array<{
          filled: boolean;
          bracketPending?: boolean;
          bracketStopLoss?: number;
        }>;
      };
    };
    const short = payload.state.shortRungs.find((r) => r.filled);
    expect(short?.bracketPending).toBe(true);
    if (short !== undefined) short.bracketStopLoss = -6.86;
    rig.db
      .query("UPDATE confirmed_close_recovery SET payload = ?")
      .run(JSON.stringify(payload));
    const replay = await runWith(rig.repo);
    expect(replay.bookingStatus).toBe("unbooked");
    expect(replay.note).toContain("unparseable");
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBe(0);
    const retained = (
      rig.db
        .query("SELECT COUNT(*) AS n FROM confirmed_close_recovery")
        .get() as { n: number }
    ).n;
    expect(retained).toBeGreaterThan(0);
    rig.db.close();
  });

  // Review 6312080197 #6: after replay books the first of two stops,
  // the recovered candle re-evaluates EXIT-ONLY — the retained rung's
  // stop retries, but a new short rung touching on that same candle
  // must NOT be admitted (no duplicate venue entry).
  it("retries incomplete exits from the recovered candle without admitting entries", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-2",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let failSecondClose = true;
    let closeCalls = 0;
    let placedOrders = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        if (failSecondClose && closeCalls === 2) {
          return Effect.succeed(null);
        }
        return Effect.succeed({
          orderId: `stub-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await run();
    expect(first.bookingStatus).toBe("unbooked");
    // Same recovered candle, now also touching the short level (101).
    series[1] = candle(100, 102, 92, 99, 1);
    failSecondClose = false;
    const placedBefore = placedOrders;
    const closesBefore = closeCalls;
    const second = await run();
    expect(second.bookingStatus).not.toBe("unbooked");
    // Exactly one more venue close (rung 2 retry), ZERO new entries.
    expect(closeCalls - closesBefore).toBe(1);
    expect(placedOrders - placedBefore).toBe(0);
    const trades = rig.db
      .query(
        "SELECT side, rung_index FROM ladder_paper_trades ORDER BY rung_index",
      )
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "long:1",
      "long:2",
    ]);
    rig.db.close();
  });

  // Review 6312368739 #1: the daily trade limit denies a NEW entry on
  // the same candle where a HELD rung's stop fires. The denied entry
  // (and its dependent close) is suppressed, but the stop must still
  // execute and book — pre-fix the RiskError aborted the bar and the
  // rollback advanced the cursor past the stop.
  it("executes a held-rung stop when the daily trade limit denies a same-candle entry", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 102, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const limitGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: 0,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    let placedOrders = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-stop-close",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, limitGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Denied entry never reached the venue...
    expect(placedOrders).toBe(0);
    // ...but the held stop executed and booked exactly one close.
    expect(closeCalls).toBe(1);
    expect(result.closedThisIteration).toBe(1);
    expect(result.capital).toBeLessThan(100);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((x) => `${x.side}:${x.rung_index}`)).toEqual(["long:1"]);
    // Short rung restored armed (unsent), cursor advanced past the
    // EXECUTED stop candle.
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(retained?.shortRungs.find((r) => r.rungIndex === 1)?.filled).toBe(
      false,
    );
    expect(retained?.longRungs.some((r) => r.filled)).toBe(false);
    expect(retained?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    rig.db.close();
  });

  // Review 6312860851 #1: a guard-DENIED entry that filled and stopped
  // in the model must not persist the modeled loss pause — the held
  // long's genuine target close books, the denied short is restored
  // armed, and paused stays at its pre-bar value (0). Pre-fix the
  // excluded modeled stop left paused=gridPauseAfterLossBars behind,
  // so the next candle skipped exit evaluation for the held rung.
  it("does not persist a loss pause from a guard-denied entry's modeled stop", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 108, 99, 100, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 105,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const limitGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: 0,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-held-target",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(100),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, limitGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Held long's target executed and booked; denied shorts book nothing.
    expect(closeCalls).toBe(1);
    expect(result.closedThisIteration).toBe(1);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((x) => `${x.side}:${x.rung_index}`)).toEqual(["long:1"]);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // The modeled short stop triggered the pause in the model — but the
    // entry was denied, so NO pause may persist.
    expect(retained?.paused).toBe(0);
    expect(retained?.shortRungs.every((r) => !r.filled)).toBe(true);
    rig.db.close();
  });

  // Review 6314283780 #2: the live loss pause must follow BOOKED net
  // PnL, not the modeled estimate. Scenario: held short entry 101,
  // modeled stop 103 (price loss ≈1.04 on capital 100), funding rate
  // 4%/8h held 8h (+2.0 credit) — the MODELED close is net-profitable
  // (≈ +0.96), so the modeled-sign rule skips the pause. The venue
  // fill price/fee decide the booked result asserted below.
  async function runBookedPauseScenario(
    venueExitPrice: number,
    venueFee: string,
  ) {
    const series: CandleLike[] = [candle(101, 101, 101, 101, 10)];
    for (let i = 11; i < 42; i++) {
      series.push(candle(101, 101, 101, 101, i));
    }
    series.push(candle(101, 104, 101, 103, 42));
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
        fundingRatePct8h: 4,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: series[0]!.timestamp.getTime(),
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-booked-short",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-booked-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(venueExitPrice),
          fee: money(venueFee),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const row = rig.db
      .query("SELECT pnl_decimal FROM ladder_paper_trades LIMIT 1")
      .get() as { pnl_decimal: string } | null;
    return {
      rig,
      result,
      saved,
      bookedPnl: row ? Number(row.pnl_decimal) : NaN,
    };
  }

  it("starts the live loss pause from booked PnL when the venue fill loses despite a modeled funding profit", async () => {
    // Venue fills at 106 with a 0.25 fee: booked = (101-106)*0.5 - 0.25
    // + 2.0 funding = -0.75 — a loss the modeled stop (exit 103)
    // estimated as a profit, so only the booked-based pause fires.
    const { rig, result, saved, bookedPnl } = await runBookedPauseScenario(
      106,
      "0.25",
    );
    expect(result.closedThisIteration).toBe(1);
    expect(bookedPnl).toBeCloseTo(-0.75, 10);
    expect(saved?.paused).toBe(3);
    rig.db.close();
  });

  it("leaves the live loss pause unchanged when the venue fill books a profit on a funding-credited stop", async () => {
    // Venue fills at 102.5 fee-free: booked = (101-102.5)*0.5 + 2.0
    // funding = +1.25 — profitable, so the modeled pause set during
    // modeling must revert to the pre-bar counter (0).
    const { rig, result, saved, bookedPnl } = await runBookedPauseScenario(
      102.5,
      "0",
    );
    expect(result.closedThisIteration).toBe(1);
    expect(bookedPnl).toBeCloseTo(1.25, 10);
    expect(saved?.paused).toBe(0);
    rig.db.close();
  });

  // Review 6314609318 #1: a provisional modeled pause must not discard
  // a later entry signal before the live pause is settled. Held short
  // stops at T1 (modeled loss); T2 touches the long rung. When the
  // venue books the T1 stop at a PROFIT the T2 entry submits; when it
  // books a LOSS the T2 entry is blocked by the booked-loss pause
  // window while a held rung's T3 stop still executes.
  async function runProvisionalPauseScenario(
    venueShortExitPrice: number,
    includeT3HeldStop: boolean,
    initialPaused = 0,
  ) {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 98.5, 99, 2),
      ...(includeT3HeldStop ? [candle(99, 99, 95, 96, 3)] : []),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: initialPaused,
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-pause",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-pause",
            positionFraction: 0.5,
          },
          {
            // Level 105 (not 102): the T1 spike high (104) must not
            // fill rung 2 before the stop — only rung 1 is under test.
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-${req.side}-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Short close (buy) is the T1 stop under test; long closes
          // fill at the modeled exit price.
          filledPrice:
            req.side === "buy"
              ? money(venueShortExitPrice)
              : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    return { rig, result, saved, trades, placeAttempts, closeCalls, series };
  }

  it("submits the T2 entry when the provisional T1 stop books a profit", async () => {
    // Venue fills the short stop at 100 (entry 101): booked +0.5 profit
    // despite the modeled loss exit at 103 — the T2 long entry must not
    // be discarded by the provisional pause.
    const { rig, saved, placeAttempts, series } =
      await runProvisionalPauseScenario(100, false);
    expect(placeAttempts).toBe(1);
    expect(saved?.paused).toBe(0);
    expect(saved?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
    // Review 6315562428 #5 + 6315959838 #2/#6: the revived rung's OWN
    // fill bar (T2) is not committed — its stop was never evaluated
    // by the capture-only model. Dispatch now DEFERS at the confirmed
    // revived entry (no later-candle order may send against the stale
    // model), so the batch holds unbooked with the entry checkpointed
    // and T2 exit-only persisted AT CHECKPOINT TIME; the cursor is
    // still the pre-batch T0 (the T1 close is recovery-retained, not
    // yet booked, and replays next iteration).
    expect(saved?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(saved?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    rig.db.close();
  });

  // Review 6315562428 #2: a CARRIED candidate must stay capture-only.
  // Flat side, one carried pause bar: T1 touches the virtual seed's
  // rung (99) and captures a carried candidate — dispatch always
  // rejects carried candidates, so the model must NOT install it as
  // a filled rung. T2 opens at 110 and touches 108.9: the seed must
  // still fire (pre-fix the phantom T1 rung at 99 suppressed it).
  it("keeps a carried candidate capture-only so the next candle still seeds", () => {
    const opts = baseOptions({ rungs: 1, isLive: true, maxPositionPct: 50 });
    const w = freshWorkingState(100);
    w.paused = 1;
    w.pauseElapsed = 1;
    const t1 = [candle(100, 100, 100, 100, 0), candle(100, 100, 99, 99, 1)];
    const ev1 = advanceLadderBar(w, t1, 1, opts, null);
    expect(ev1.fills).toHaveLength(1);
    expect(ev1.fills[0]?.candidateOrigin).toBe("carried");
    expect(ev1.fills[0]?.candidateModeledFilled).toBeUndefined();
    expect(w.longRungs.some((r) => r.filled)).toBe(false);
    expect(w.longBase).toBe(0);
    const t2 = [...t1, candle(110, 110, 108.9, 109, 2)];
    const ev2 = advanceLadderBar(w, t2, 2, opts, null);
    expect(ev2.fills.some((f) => f.side === "long")).toBe(true);
    expect(w.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
  });

  // Review 6315242773 #1: a carried pause overlapping a provisional
  // one stays in force. Start with paused=2: T1 (paused bar, held
  // short stop) consumes one carried bar and stamps a provisional
  // pause (modeled loss); the venue books the stop at a PROFIT, which
  // releases only provisional-covered candidates — T2 is covered by
  // the remaining carried bar (pauseElapsed 1), so it must still be
  // blocked. Pre-fix T2 was labeled provisional and submitted.
  it("keeps a carried pause in force when a provisional pause overlaps it", async () => {
    const { rig, saved, placeAttempts } = await runProvisionalPauseScenario(
      100,
      false,
      2,
    );
    expect(placeAttempts).toBe(0);
    expect(saved?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(false);
    // Both carried bars elapsed (T1 + T2); the t1 profit booked, so
    // no new pause starts.
    expect(saved?.paused).toBe(0);
    rig.db.close();
  });

  it("blocks the T2 entry on a booked T1 loss pause but still executes the held T3 stop", async () => {
    // Venue fills the short stop at 104: booked -1.5 loss. The pause
    // window covers T2 (entry never submitted), while the held long
    // rung2's T3 stop still executes and books. The T2 candidate was
    // capture-only provisional (review 6316236166): excluded from
    // unsent restoration like a carried candidate, so after the T3
    // stop clears the side no stale armed rung1 remains to suppress
    // the next fresh seed.
    const { rig, saved, trades, placeAttempts, closeCalls, series } =
      await runProvisionalPauseScenario(104, true);
    expect(placeAttempts).toBe(0);
    expect(closeCalls).toBe(2);
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:2",
    ]);
    expect(saved?.longRungs.find((r) => r.rungIndex === 1)).toBeUndefined();
    // Last booked loss is the T3 stop itself: full duration remains.
    expect(saved?.paused).toBe(3);
    expect(saved?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    rig.db.close();
  });

  // Review 6316236166 (minor): a capture-only PROVISIONAL candidate
  // blocked by a booked-loss pause must not be restored as an armed
  // rung either. T1 books a short-stop loss; T2 captures a long 99
  // candidate (held rung2 keeps it capture-only) and the same candle
  // stops the held long, clearing the side in the model. Dispatch
  // blocks the candidate — restoration must leave the side empty so
  // the first post-pause candle (110, touching 108.9) seeds fresh;
  // the stale armed 99 would suppress that seed forever.
  it("does not restore a blocked capture-only provisional candidate, so the next candle seeds fresh", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 95, 99, 2),
      candle(100, 100, 100, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 2,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-provisional-restore",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-provisional-restore",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-provisional-restore-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Short close (buy) books the T1 loss at 104; the held
          // long close fills at the modeled exit price.
          filledPrice:
            req.side === "buy" ? money(104) : (req.price ?? money(96)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    // T2 candidate blocked by the booked-loss pause; the held long
    // stopped the same candle. No stale armed rung1 may remain.
    expect(placeAttempts).toBe(0);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1?.longRungs).toEqual([]);
    expect(saved1?.longBase).toBe(0);
    expect(saved1?.paused).toBe(1);
    expect(saved1?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    // T4 consumes the last carried pause bar without touching
    // anything; T5 opens at 110 and touches the fresh seed's 108.9.
    series.push(candle(100, 100, 100, 100, 4));
    series.push(candle(110, 110, 108.9, 109, 5));
    await runIteration();
    expect(placeAttempts).toBe(1);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung1 = saved2?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung1?.filled).toBe(true);
    expect(rung1?.level).toBeCloseTo(108.9, 10);
    expect(rung1?.entryTimestamp).toBe(series[5]!.timestamp.getTime());
    expect(saved2?.longBase).toBe(110);
    rig.db.close();
  });

  // Review 6314609318 #7: saved pause 2, the stop's own candle is a
  // paused bar (2 -> 1) and the held stop books a PROFIT — the elapsed
  // bar stays consumed (paused 1), it must not restore the pre-bar 2.
  it("preserves the elapsed pause bar when a held stop books a profit", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 2,
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-elapsed",
            positionFraction: 0.5,
          },
        ],
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-elapsed-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(100),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.closedThisIteration).toBe(1);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.paused).toBe(1);
    rig.db.close();
  });

  // Review 6314892115 #1: a pause-blocked modeled fill must not move a
  // held rung's stop. Held long at 98 (stop 96 with stopRatio 2) and an
  // armed long at 99: after the T1 short stop books a loss, T2's low of
  // 96.5 never touches the held stop — but modeling the T2 fill at 99
  // would move the side stop to 97 and dispatch the held close. The
  // settled (held-only) model leaves the long open and books no trade.
  it("does not let a pause-blocked fill move a held rung's stop", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-stopmove",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-stopmove",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-stopmove-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(104) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // T2 candidate blocked by the booked T1 loss; the held long's stop
    // (96) was never touched by T2's 96.5 low, so NO long close is sent.
    expect(placeAttempts).toBe(0);
    expect(closeCalls).toBe(1);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual(["short:1"]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.longRungs.find((r) => r.rungIndex === 2)?.filled).toBe(true);
    expect(saved?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(false);
    // One processed bar (T2) elapsed of the three-bar pause.
    expect(saved?.paused).toBe(2);
    rig.db.close();
  });

  // Review 6315242773 #2: later exits must evaluate against the
  // position a REVIVED candidate opened. T1 short stop books a profit
  // (modeled loss), dispatch revives the T2 long candidate at 99 on
  // the flat long side; T3 reaches its 100 target. The modeled T2
  // fill marks the rung (flat side: no held stop to move), so T3
  // emits the target close and dispatch sends it in the SAME
  // catch-up — pre-fix the model never filled the rung, emitted no
  // close, and advanced the cursor past T3.
  it("evaluates the T3 target exit against a revived candidate in the same catch-up", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 98.5, 99, 2),
      candle(100, 100.5, 99.5, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 2,
        targetRatio: 1,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 0,
        longRungs: [],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-revived",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-revived-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // T2 long entry submitted once; BOTH closes sent (T1 short stop
    // and the revived long's T3 target close).
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(2);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
    ]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(
      saved?.longRungs.find((r) => r.rungIndex === 1)?.filled ?? false,
    ).toBe(false);
    expect(saved?.paused).toBe(0);
    expect(saved?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    rig.db.close();
  });

  // Review 6315562428 #1: a revived candidate's close must size from
  // the CONFIRMED fill qty, not the modeled rung's requested qty.
  // Same shape as the test above, but the venue partially fills the
  // revived T2 entry (half the requested size) and caps the T3
  // target close to the quantity actually held. Pre-fix the close
  // sent the requested qty, the capped fill read as partial, and
  // the confirmed exit rolled back unbooked.
  it("sizes a revived candidate's close from the confirmed partial fill qty", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 98.5, 99, 2),
      candle(100, 100.5, 99.5, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 2,
        targetRatio: 1,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 0,
        longRungs: [],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-partial",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let heldQty: ReturnType<typeof money> | undefined;
    const longCloseSizes: Array<ReturnType<typeof money>> = [];
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req).pipe(
          Effect.map((fill) => {
            // Venue partial: only half the requested size fills.
            const filledQty = fill.filledQty.div(2);
            heldQty = filledQty;
            return { ...fill, filledQty };
          }),
        );
      },
      closePosition: (req) => {
        closeCalls += 1;
        if (req.side === "sell") longCloseSizes.push(req.size);
        return Effect.succeed({
          orderId: `venue-partial-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          // Bybit-style cap: a long close fills at most the held qty.
          filledQty:
            req.side === "sell" && heldQty !== undefined
              ? Decimal.min(req.size, heldQty)
              : req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(2);
    // The long close went out at the CONFIRMED held qty, not the
    // modeled requested qty stamped on the revived rung.
    expect(longCloseSizes).toHaveLength(1);
    expect(heldQty).toBeDefined();
    expect(Number(longCloseSizes[0]!.toString())).toBeCloseTo(
      Number(heldQty!.toString()),
      10,
    );
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
    ]);
    rig.db.close();
  });

  // Review 6314892115 #2: pause expiry counts PROCESSED bars, so a
  // missing T2 cannot change the decision depending on whether T1 and
  // T3 arrive in one catch-up call or two. One-bar pause: T1 books the
  // loss, the next returned candle is T3 (T2 missing) — T3's entry is
  // blocked in BOTH shapes.
  it("counts pause bars by processed bars across a fetch gap", async () => {
    const c0 = candle(100, 100, 100, 100, 0);
    const c1 = candle(100, 104, 100, 103, 1);
    const c3 = candle(100, 100, 98.5, 99, 3);
    const seedState = async (
      rig: Awaited<ReturnType<typeof ladderLiveRig>>,
      opts: LadderPaperTradingOptions,
    ) => {
      await Effect.runPromise(rig.repo.ensureTables());
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 1,
              side: "long",
              level: 99,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
            {
              rungIndex: 2,
              side: "long",
              level: 98,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 0.5,
              entryFillSource: "live" as const,
              entryOrderId: "seed-held-short-gap",
              positionFraction: 0.5,
            },
            {
              rungIndex: 2,
              side: "short",
              level: 105,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
          ],
          lastTimestamp: c0.timestamp,
          updatedAt: c0.timestamp,
        }),
      );
    };
    const runGapCase = async (splitCalls: boolean) => {
      let current: CandleLike[] = splitCalls ? [c0, c1] : [c0, c1, c3];
      const rig = await ladderLiveRig([c0, c1]);
      const gateway = {
        ...rig.gateway,
        fetchOHLCV: () => Effect.succeed(current as Candle[]),
      };
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 2,
          stopRatio: 2,
          targetRatio: 10,
          gridPauseAfterLossBars: 1,
        }),
        isLive: true,
        maxPositionPct: 50,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
      };
      await seedState(rig, opts);
      let placeAttempts = 0;
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        placeOrder: (req) => {
          placeAttempts += 1;
          return rig.adapter.placeOrder(req);
        },
        closePosition: (req) =>
          Effect.succeed({
            orderId: "venue-gap-stop",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(104),
            fee: money(0),
            timestamp: new Date(),
          }),
      };
      const run = () =>
        Effect.runPromise(
          runLadderPaperTradingIteration(opts).pipe(
            Effect.provideService(PaperTradingRepository, rig.repo),
            Effect.provideService(MarketDataGateway, gateway),
            Effect.provideService(RiskGuard, rig.riskGuard),
            Effect.provideService(FuturesExchangeAdapter, adapter),
          ),
        );
      await run();
      if (splitCalls) {
        const afterFirst = await Effect.runPromise(
          rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
        );
        expect(afterFirst?.paused).toBe(1);
        current = [c0, c1, c3];
        await run();
      }
      const saved = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      const trades = rig.db
        .query(
          "SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid",
        )
        .all() as Array<{ side: string; rung_index: number }>;
      rig.db.close();
      return {
        placeAttempts,
        paused: saved?.paused,
        long1Filled: saved?.longRungs.find((r) => r.rungIndex === 1)?.filled,
        trades: trades.map((t) => `${t.side}:${t.rung_index}`),
      };
    };
    const sameCall = await runGapCase(false);
    const splitCall = await runGapCase(true);
    for (const outcome of [sameCall, splitCall]) {
      expect(outcome.placeAttempts).toBe(0);
      expect(outcome.long1Filled).toBe(false);
      expect(outcome.paused).toBe(0);
      expect(outcome.trades).toEqual(["short:1"]);
    }
  });

  // Review 6314892115 #4: restoring an excluded (pause-blocked T2)
  // rung must not overwrite a later confirmed entry (T3) that reused
  // the same slot after the pause expired. The held long rung2 keeps
  // T2 capture-only: on a FLAT side the candidate is now modeled
  // filled (6315242773 #2) and its same-bar modeled stop resets the
  // geometry before T3, so the restore hazard this test pins only
  // exists on the held-side path.
  it("does not restore an excluded rung over a later confirmed entry", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
      candle(99, 99, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-restore",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-restore",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-restore-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(104),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Only the T3 entry was submitted (T2 candidate blocked), and the
    // final state holds the T3 CONFIRMED lifetime — not T2's armed
    // restoration.
    expect(placeAttempts).toBe(1);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const long1 = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(long1?.filled).toBe(true);
    expect(long1?.entryTimestamp).toBe(series[3]!.timestamp.getTime());
    expect(saved?.paused).toBe(0);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual(["short:1"]);
    rig.db.close();
  });

  // Review 6315562428 #5: a capture-only revived candidate's OWN
  // fill candle stays eligible for software stops. Held long rung2
  // at 98, T2 candidate at 99 (low 96.5 misses rung2's 96 stop);
  // with both rungs filled the side stop is 97, which the fill
  // candle's 96.5 low already crosses. The T1 short stop books a
  // PROFIT so the candidate revives and confirms — but there is no
  // later candle. Pre-fix the iteration committed T2 and reported
  // no unfinished work; post-fix the cursor holds BEFORE T2 with
  // T2 exit-only pending, and the next iteration books the stop.
  it("keeps the revived entry's own candle exit-only until its stop evaluates", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-fillcandle",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-fillcandle",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-fillcandle-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Short close (buy) at 100 books the T1 profit that
          // revives the candidate; long closes at modeled exit.
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(placeAttempts).toBe(1);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
    // Unfinished work is reported even with no later candle. Dispatch
    // defers at the revived confirmation (review 6315959838 #2), so
    // the canonical state is the entry checkpoint: pre-batch cursor
    // with the fill bar exit-only pending from checkpoint time (#6).
    // The T1 short close is recovery-retained and books on replay in
    // the next iteration — never lost, never double-sent.
    expect(saved1?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(saved1?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    // The re-evaluation books the fill candle's stop for BOTH rungs.
    await runIteration();
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    expect(closeCalls).toBe(3);
    rig.db.close();
  });

  // Review 6316236166 (major): revived deferral is PER-RUNG. Held
  // long rung3 at 97, armed longs at 99 and 98; T2's low of 97.5
  // produces BOTH capture-only candidates without touching the
  // combined stop (99 - 2 steps = 97). The preceding short stop
  // books a profit and both entries pass the guard, so BOTH must
  // submit in iteration 1 — stopping after the 99 fill (and marking
  // the candle exit-only) dropped the 98 entry forever. Deferral
  // still fires before any later-candle step; iteration 2 settles
  // T2 exit-only (no stop touched) and commits the cursor.
  it("submits both same-candle revived entries before deferring later candles", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 97.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-multirevived",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-multirevived",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "short",
            level: 106,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-multirevived-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    // Both same-candle entries submitted before the deferral held.
    expect(placeAttempts).toBe(2);
    expect(closeCalls).toBe(1);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
    expect(
      saved1?.longRungs.find((r) => r.rungIndex === 1)?.entryTimestamp,
    ).toBe(series[2]!.timestamp.getTime());
    expect(saved1?.longRungs.find((r) => r.rungIndex === 2)?.filled).toBe(true);
    expect(
      saved1?.longRungs.find((r) => r.rungIndex === 2)?.entryTimestamp,
    ).toBe(series[2]!.timestamp.getTime());
    expect(saved1?.longRungs.find((r) => r.rungIndex === 3)?.entryOrderId).toBe(
      "seed-held-long-multirevived",
    );
    expect(saved1?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(saved1?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    // Iteration 2: T2 settles exit-only with no stop touched and no
    // venue order re-sent; the cursor commits through T2.
    await runIteration();
    expect(placeAttempts).toBe(2);
    expect(closeCalls).toBe(1);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual(["short:1"]);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved2?.lastTimestamp?.getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    expect(saved2?.exitOnlyCandles).toBeUndefined();
    expect(saved2?.longRungs.find((r) => r.rungIndex === 2)?.filled).toBe(true);
    rig.db.close();
  });

  // Review 6316820236 major #1: two held longs close on DIFFERENT
  // candles (rung 1 at the per-position drawdown limit on T1, rung 2
  // at the ladder boundary on T2). The T2 recovery payload must not
  // re-import rung 1 from the pre-batch snapshot — after a crash +
  // replay both closed lifetimes stay absent and no close re-sends.
  // Also pins the minor: the incremental recovery trade carries the
  // EXACT held quantity (0.250000004), never the rounded 0.25.
  it("does not restore an earlier-candle closed rung in the next recovery payload", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 97.9, 97.9, 1),
      candle(97.9, 97.9, 92.5, 93, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        maxPositionDrawdownPct: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.25,
            filledQtyExact: "0.250000004",
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-long1",
            positionFraction: 0.25,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-long2",
            positionFraction: 0.25,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let closeCalls = 0;
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-cr25-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(97),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    let bookingFailuresLeft = 10;
    const flakyRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(flakyRepo, {
      recordLadderClose: (
        ...args: Parameters<PaperTradingRepositoryService["recordLadderClose"]>
      ) =>
        bookingFailuresLeft-- > 0
          ? Effect.fail(
              new PaperTradingRepositoryError("booking boom (test injection)"),
            )
          : rig.repo.recordLadderClose(...args),
      // Review 6317119584 #3: reject ONLY the completed-batch fallback
      // payload (multi-trade). The per-rung payloads still save, so the
      // retry must replay the two single-trade rows incrementally —
      // pre-fix the batch replayed first and consumed both rows
      // unapplied, hiding a second-row replay that restores rung 1.
      saveConfirmedCloseRecovery: (
        recovery: ConfirmedCloseRecovery,
      ): Effect.Effect<void, PaperTradingRepositoryError, never> => {
        const trades = (JSON.parse(recovery.payload) as { trades?: unknown[] })
          .trades;
        if (Array.isArray(trades) && trades.length > 1) {
          return Effect.fail(
            new PaperTradingRepositoryError(
              "batch recovery rejected (test injection)",
            ),
          );
        }
        return rig.repo.saveConfirmedCloseRecovery!(recovery);
      },
    });
    const runIteration = (repo: PaperTradingRepositoryService) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    // Iteration 1: both closes confirm + recovery-persist, then the
    // batch booking fails (the crash-before-booking shape). The
    // completed-batch fallback payload is rejected, leaving only the
    // two per-rung rows for the retry.
    const first = await runIteration(flakyRepo);
    expect(first.bookingStatus).toBe("unbooked");
    expect(closeCalls).toBe(2);
    type Cr25Payload = {
      state: { longRungs: Array<{ rungIndex: number; filled: boolean }> };
      trades: Array<{
        rungIndex: number;
        entryFilledQty?: string;
        exitFilledQty?: string;
      }>;
    };
    const payloads = (
      rig.db
        .query("SELECT payload FROM confirmed_close_recovery ORDER BY rowid")
        .all() as Array<{ payload: string }>
    ).map((r) => JSON.parse(r.payload) as Cr25Payload);
    const rung1Payload = payloads.find((p) => p.trades[0]?.rungIndex === 1);
    const rung2Payload = payloads.find((p) => p.trades[0]?.rungIndex === 2);
    expect(rung1Payload).toBeDefined();
    expect(rung2Payload).toBeDefined();
    // No completed fallback batch exists (review 6317119584 #3): the
    // retry below can only book the two single-trade rows.
    expect(payloads.every((p) => p.trades.length === 1)).toBe(true);
    // The second payload is built from the pre-batch snapshot merge —
    // rung 1 must NOT be back as filled there.
    expect(
      rung2Payload!.state.longRungs.some((r) => r.rungIndex === 1 && r.filled),
    ).toBe(false);
    // Exact quantities in the incremental recovery trade (minor).
    expect(rung1Payload!.trades[0]?.entryFilledQty).toBe("0.250000004");
    expect(rung1Payload!.trades[0]?.exitFilledQty).toBe("0.250000004");
    // Healthy retry: incremental replay books both single-trade rows
    // locally (rung 2's row must not restore rung 1), no venue order.
    bookingFailuresLeft = 0;
    await runIteration(flakyRepo);
    expect(closeCalls).toBe(2);
    expect(placeAttempts).toBe(0);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "long:1",
      "long:2",
    ]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.longRungs.some((r) => r.filled && r.rungIndex === 1)).toBe(
      false,
    );
    expect(saved?.longRungs.some((r) => r.filled && r.rungIndex === 2)).toBe(
      false,
    );
    const exactRow = rig.db
      .query(
        "SELECT entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS x FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { e: string; x: string };
    expect(exactRow.e).toBe("0.250000004");
    expect(exactRow.x).toBe("0.250000004");
    rig.db.close();
  });

  // Review 6316820236 major #2: T1 stops the long ladder (base 100);
  // T2 seeds a NEW ladder at 110, fills both rungs and hits its own
  // stop (102.3) on the same candle, clearing the post-bar base to 0.
  // The entry checkpoint must carry the SEED base (110, step 1.1) —
  // pre-fix it kept the stale snapshot base 100 (stop 92.3).
  it("captures seed geometry for a fill whose ladder stops on its fill candle", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 92, 95, 1),
      candle(110, 109, 101, 105, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-old-long1",
            positionFraction: 0.25,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-old-long2",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 115,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 116,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let closeCalls = 0;
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-cr25-seed-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    let bookingFailuresLeft = 10;
    const flakyRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(flakyRepo, {
      recordLadderClose: (
        ...args: Parameters<PaperTradingRepositoryService["recordLadderClose"]>
      ) =>
        bookingFailuresLeft-- > 0
          ? Effect.fail(
              new PaperTradingRepositoryError("booking boom (test injection)"),
            )
          : rig.repo.recordLadderClose(...args),
    });
    const runIteration = (repo: PaperTradingRepositoryService) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration(flakyRepo);
    expect(first.bookingStatus).toBe("unbooked");
    expect(placeAttempts).toBe(2);
    // The durable canonical state is the entry checkpoint: it must
    // pair the new rung with the T2 seed base/step, not stale 100/1.
    const checkpoint = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(checkpoint?.longBase).toBe(110);
    const seededRung1 = checkpoint?.longRungs.find((r) => r.rungIndex === 1);
    expect(seededRung1?.filled).toBe(true);
    expect(seededRung1?.step).toBeCloseTo(1.1, 10);
    // Healthy retry books all four closes once (old ladder T1, new T2).
    bookingFailuresLeft = 0;
    await runIteration(flakyRepo);
    expect(placeAttempts).toBe(2);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`).sort()).toEqual([
      "long:1",
      "long:1",
      "long:2",
      "long:2",
    ]);
    rig.db.close();
  });

  // Review 6317119584 #2: same reseed fixture as the seed-geometry
  // test above, but the FIRST T2 exit confirms and the SECOND returns
  // no fill — so the first T2 exit's incremental recovery payload is
  // the retry's source. It must keep the NEW seed base (110, stop
  // 102.3), not the post-stop snapshot's predecessor base (100, stop
  // 92.3): pre-fix the payload was built from the post-stop snapshot
  // (base cleared 0, merge ignored it, old base 100 survived) and the
  // retry's low of 101 never crossed the stale stop.
  it("keeps the new seed base in incremental close recovery after a reseed stop", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 92, 95, 1),
      candle(110, 109, 101, 105, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr26-old-long1",
            positionFraction: 0.25,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr26-old-long2",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 115,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 116,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let closeAttempts = 0;
    let placeAttempts = 0;
    let failSecondT2Close = true;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeAttempts += 1;
        // Attempts 1-2: T1 closes. 3: first T2 exit (fills).
        // 4: second T2 exit — no fill while failSecondT2Close.
        if (failSecondT2Close && closeAttempts === 4) {
          return Effect.succeed(null);
        }
        return Effect.succeed({
          orderId: `venue-cr26-seed-close-${closeAttempts}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.bookingStatus).toBe("unbooked");
    expect(placeAttempts).toBe(2);
    expect(closeAttempts).toBe(4);
    // The first T2 exit's recovery payload (openedAt at T2) must pair
    // the surviving rung with the T2 seed base 110 / step 1.1.
    type Cr26Payload = {
      state: {
        longBase: number;
        longRungs: Array<{ rungIndex: number; filled: boolean; step: number }>;
      };
      trades: Array<{ rungIndex: number; openedAt: string }>;
    };
    const payloads = (
      rig.db
        .query("SELECT payload FROM confirmed_close_recovery ORDER BY rowid")
        .all() as Array<{ payload: string }>
    ).map((r) => JSON.parse(r.payload) as Cr26Payload);
    const t2Rung1Payload = payloads.find(
      (p) =>
        p.trades[0]?.rungIndex === 1 &&
        p.trades[0]?.openedAt === series[2]!.timestamp.toISOString(),
    );
    expect(t2Rung1Payload).toBeDefined();
    expect(t2Rung1Payload!.state.longBase).toBe(110);
    const surviving = t2Rung1Payload!.state.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(surviving?.filled).toBe(true);
    expect(surviving?.step).toBeCloseTo(1.1, 10);
    // Healthy retry: replay books T1x2 + first T2 exit; the surviving
    // rung's stop (102.3 at base 110) is sent against T2's low of 101
    // — exactly one more close attempt, no entry re-sends.
    failSecondT2Close = false;
    await runIteration();
    expect(placeAttempts).toBe(2);
    expect(closeAttempts).toBe(5);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`).sort()).toEqual([
      "long:1",
      "long:1",
      "long:2",
      "long:2",
    ]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.longRungs.some((r) => r.filled && r.rungIndex === 2)).toBe(
      false,
    );
    rig.db.close();
  });

  // Review 6316820236 major #3: two same-candle revived longs both
  // attach their venue brackets. The second confirmation REBUILDS
  // the checkpoint from both stamps — the first rung's cleared
  // bracket marker must stay cleared (pre-fix it came back pending
  // and the next iteration retried an accepted bracket, replacing
  // the second rung's stored prices on the simulated adapter).
  it("keeps an accepted bracket cleared when a later fill rebuilds the checkpoint", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 97.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-held-long3",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-held-short1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "short",
            level: 106,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    let bracketCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      setTradingStop: (req) => {
        bracketCalls += 1;
        return rig.adapter.setTradingStop!(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-cr25-bracket-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(placeAttempts).toBe(2);
    expect(bracketCalls).toBe(2);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Both accepted brackets stay cleared in the durable checkpoint.
    expect(
      saved1?.longRungs.find((r) => r.rungIndex === 1)?.bracketPending,
    ).toBeUndefined();
    expect(
      saved1?.longRungs.find((r) => r.rungIndex === 2)?.bracketPending,
    ).toBeUndefined();
    // Iteration 2 settles T2 — neither bracket is retried.
    await runIteration();
    expect(placeAttempts).toBe(2);
    expect(bracketCalls).toBe(2);
    rig.db.close();
  });

  // Review 6316820236 major #4: a capture-only long and a modeled-
  // filled short confirm on the SAME candle (multi-revival fixture
  // with T2 high 101.5 touching the fresh short at 101). The long
  // checkpoint pends T2 exit-only; the short checkpoint (and its
  // bracket re-save) must not drop that marker — every save from
  // the first long checkpoint onward carries it.
  it("keeps a pending exit candle across every later checkpoint save in the iteration", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 101.5, 97.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-marker-long3",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-cr25-marker-short1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 3,
            side: "short",
            level: 106,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const longEntryOrderIds: string[] = [];
    const shortEntryOrderIds: string[] = [];
    const bracketSides: string[] = [];
    // Save index the short bracket re-save lands at (review
    // 6317119584 #4): recorded when the short bracket attaches, the
    // very next save is that re-save.
    let shortBracketSaveIndex = -1;
    const savedStates: LadderPaperState[] = [];
    const recordingRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(recordingRepo, {
      saveLadderState: (state: LadderPaperState) =>
        Effect.gen(function* () {
          yield* rig.repo.saveLadderState(state);
          savedStates.push(state);
        }),
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) =>
        Effect.map(rig.adapter.placeOrder(req), (fill) => {
          placeAttempts += 1;
          if (req.side === "buy") longEntryOrderIds.push(fill.orderId);
          if (req.side === "sell") shortEntryOrderIds.push(fill.orderId);
          return fill;
        }),
      // Review 6317119584 #4: stub bracket attachment to succeed for
      // BOTH sides. The simulated adapter nets the short sell@101
      // against the earlier buys, so it has no short position and its
      // real setTradingStop fails — the engine then never runs the
      // short bracket re-save this test exists to pin.
      setTradingStop: (req) => {
        bracketSides.push(req.side);
        if (req.side === "short") {
          shortBracketSaveIndex = savedStates.length;
        }
        return Effect.void;
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-cr25-marker-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, recordingRepo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    // Both capture-only longs AND the fresh modeled short submitted.
    expect(placeAttempts).toBe(3);
    expect(longEntryOrderIds).toHaveLength(2);
    expect(shortEntryOrderIds).toHaveLength(1);
    // Both brackets attached successfully (review 6317119584 #4): the
    // engine reached the short bracket re-save, and THAT save clears
    // the short's bracket marker while retaining the T2 marker.
    expect(bracketSides).toContain("long");
    expect(bracketSides).toContain("short");
    expect(shortBracketSaveIndex).toBeGreaterThanOrEqual(0);
    const shortResave = savedStates[shortBracketSaveIndex];
    expect(shortResave).toBeDefined();
    const shortResaveRung = shortResave!.shortRungs.find(
      (r) => r.rungIndex === 1,
    );
    expect(shortResaveRung?.filled).toBe(true);
    expect(shortResaveRung?.entryOrderId).toBe(shortEntryOrderIds[0]);
    expect(shortResaveRung?.bracketPending).toBeUndefined();
    const t2Ts = series[2]!.timestamp.getTime();
    expect(shortResave!.exitOnlyCandles).toContain(t2Ts);
    const firstLongSaveIndex = savedStates.findIndex((state) =>
      state.longRungs.some((r) => r.entryOrderId === longEntryOrderIds[0]),
    );
    expect(firstLongSaveIndex).toBeGreaterThanOrEqual(0);
    // From that save on — later checkpoints, bracket re-saves, the
    // deferral settle — the pending T2 marker is never dropped.
    for (const state of savedStates.slice(firstLongSaveIndex)) {
      expect(state.exitOnlyCandles).toContain(t2Ts);
    }
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1?.exitOnlyCandles).toContain(t2Ts);
    expect(saved1?.shortRungs.find((r) => r.rungIndex === 1)?.filled).toBe(
      true,
    );
    rig.db.close();
  });

  // Review 6316236166 (minor): the confirmed quantity stays EXACT
  // across the capture-only deferral. The venue fills the revived
  // entry at 0.250000004 (the numeric filledQty rounds to 0.25); the
  // checkpoint must persist the Decimal text, and the NEXT batch's
  // close for that rung must request — and fully-fill-check against
  // — 0.250000004, never 0.25.
  it("keeps the confirmed quantity exact across a revived-entry deferral", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-exactqty",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-exactqty",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const longCloseSizes: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) =>
        Effect.map(rig.adapter.placeOrder(req), (fill) => ({
          ...fill,
          filledQty: money("0.250000004"),
        })),
      closePosition: (req) => {
        if (req.side === "sell") longCloseSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `venue-exactqty-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const revived = saved1?.longRungs.find((r) => r.rungIndex === 1);
    expect(revived?.filled).toBe(true);
    expect(revived?.filledQtyExact).toBe("0.250000004");
    // The persisted JSON itself carries the exact Decimal text.
    const raw = rig.db
      .query("SELECT state_json FROM ladder_paper_state")
      .get() as { state_json: string };
    expect(raw.state_json).toContain("0.250000004");
    // Iteration 2 settles T2: both longs stop at the combined 97
    // boundary. The revived rung's close requests the exact held
    // quantity — a rounded 0.25 request would book it closed with
    // dust still held at the venue.
    await runIteration();
    expect(longCloseSizes).toEqual(["0.250000004", "0.1"]);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    // Review 6316820236 minor: the booked trade writes the EXACT
    // quantities to the ledger's exact columns (numeric REAL mirrors
    // stay rounded display values).
    const exactRow = rig.db
      .query(
        "SELECT entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS x, entry_filled_qty AS r FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { e: string; x: string; r: number };
    expect(exactRow.e).toBe("0.250000004");
    expect(exactRow.x).toBe("0.250000004");
    expect(exactRow.r).toBeCloseTo(0.25, 10);
    rig.db.close();
  });

  // Review 6316820236 nitpick + 6317119584 #1: partial confirmation
  // against the EXACT held quantity. The close request stays
  // 0.250000004 but the venue confirms only 0.25 — the rung's exit
  // must NOT book complete (the full-fill control above books it),
  // but the confirmed 0.25 IS retained durably with the 0.000000004
  // remainder tracked separately, and the retry requests only that
  // remainder and books ONE cumulative trade over the original held
  // quantity. The stub must not echo req.size for the big request,
  // or the comparison against the rounded qty hides dust.
  it("retains a rounded-quantity partial exit and books the remainder cumulatively", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-partialqty",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-partialqty",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const longCloseSizes: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) =>
        Effect.map(rig.adapter.placeOrder(req), (fill) => ({
          ...fill,
          filledQty: money("0.250000004"),
        })),
      closePosition: (req) => {
        if (req.side === "sell") longCloseSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `venue-partialqty-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          // The revived rung's exact-size request comes back 0.25
          // short of the held 0.250000004 — a partial fill.
          filledQty:
            req.side === "sell" && req.size.greaterThan(money("0.25"))
              ? money("0.25")
              : req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    await runIteration();
    // The request stayed exact; the 0.25 confirmation did not book
    // the rung closed — but it IS retained: original held quantity
    // intact, remainder tracked separately (review 6317119584 #1).
    expect(longCloseSizes).toEqual(["0.250000004"]);
    const tradesAfterPartial = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(tradesAfterPartial.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
    ]);
    const savedAfterPartial = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung1 = savedAfterPartial?.longRungs.find(
      (r) => r.rungIndex === 1,
    );
    expect(partialRung1?.filled).toBe(true);
    expect(partialRung1?.filledQtyExact).toBe("0.250000004");
    // Canonical Decimal text for the dust remainder (4e-9 == 0.000000004).
    expect(partialRung1?.remainingQtyExact).toBe("4e-9");
    expect(partialRung1?.partialExitQtyExact).toBe("0.25");
    // Iteration 3: the retry requests ONLY the remainder (the stub
    // fills a request at-or-under 0.25 in full), so the rung books
    // closed — cumulatively over the original held quantity.
    await runIteration();
    expect(longCloseSizes).toEqual(["0.250000004", "4e-9", "0.1"]);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    const exactRow = rig.db
      .query(
        "SELECT entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS x FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { e: string; x: string };
    expect(exactRow.e).toBe("0.250000004");
    expect(exactRow.x).toBe("0.250000004");
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.longRungs.some((r) => r.filled && r.rungIndex === 1)).toBe(
      false,
    );
    rig.db.close();
  });

  // Review 6319523445 fixture: one held long rung (qty 2 @ 100, no
  // cursor yet) whose stop candle T1 partially closes 1 @ 90. The
  // partial checkpoint must persist the outstanding order snapshot
  // and keep T1 pending; the next iteration reconciles the original
  // order before any replacement close.
  async function seedHeldLongPartialRig(series: CandleLike[]) {
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: null,
        updatedAt: series[0]!.timestamp,
      }),
    );
    return { rig, opts };
  }

  // Review 6320349617 #5 fixture: TWO held long rungs (entries 99 and
  // 98, stopRatio 2 -> combined stop 97). A candle dipping to 96.5
  // triggers both closes; rung 1 books fully and rung 2 partially
  // fills. On the retry only rung 2 remains, so the stop recalculates
  // to 96 and the same candle misses it — no modeled close is emitted
  // for rung 2 even though its original close order is outstanding.
  async function seedTwoLongPartialRig(series: CandleLike[], rung2Qty: string) {
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: Number(rung2Qty),
            filledQtyExact: rung2Qty,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        lastTimestamp: null,
        updatedAt: series[0]!.timestamp,
      }),
    );
    return { rig, opts };
  }

  // Two held longs (entries 99/98, combined stop 97 at stopRatio 2)
  // plus one held short (entry 101, stop 103) for the review
  // 6319523445 round-29 fixtures: the short's stop is an exit
  // independent of the partially exited long rung 2.
  async function seedTwoLongShortPartialRig(series: CandleLike[]) {
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: null,
        updatedAt: series[0]!.timestamp,
      }),
    );
    return { rig, opts };
  }

  it("reports a retained partial close unbooked, keeps its candle pending, and books the reconciled original order with a weighted exit price (6319523445 #1/#2/#3/#5)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const closeSizes: string[] = [];
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        // Long closes are sells; the idle T2 may also model a short
        // close (buy) later in the batch, which is not under test.
        if (req.side === "sell") closeSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `orig-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // The original GTC close filled its remainder after the
      // checkpoint: cumulative qty 2 at average 95, terminal.
      getOrder: () =>
        Effect.succeed({
          orderId: "orig-close-1",
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(closeSizes).toEqual(["2"]);
    const savedAfterPartial = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung = savedAfterPartial?.longRungs.find(
      (r) => r.rungIndex === 1,
    );
    expect(partialRung?.filledQtyExact).toBe("2");
    expect(partialRung?.remainingQtyExact).toBe("1");
    expect(partialRung?.partialExitQtyExact).toBe("1");
    expect(partialRung?.partialCloseOrderId).toBe("orig-close-1");
    expect(partialRung?.partialCloseOrderQtyExact).toBe("1");
    expect(partialRung?.partialCloseOrderNotionalExact).toBe("90");
    expect(partialRung?.partialCloseTriggerTimestamp).toBe(
      series[1]!.timestamp.getTime(),
    );
    // The triggering candle is pending exit-only work, cursor unmoved.
    expect(savedAfterPartial?.lastTimestamp).toBeNull();
    expect(savedAfterPartial?.exitOnlyCandles).toContain(
      series[1]!.timestamp.getTime(),
    );
    // Next window adds an idle T2; the pending T1 must be selected
    // (forward-only would otherwise commit T2 past the stop), and
    // the reconciled original order completes the close with NO
    // replacement order submitted.
    series.push(candle(100, 102, 99.5, 101, 2));
    await runIteration();
    expect(closeSizes).toEqual(["2"]);
    const trade = rig.db
      .query(
        "SELECT exit_price AS x, entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS q, pnl AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { x: number; e: string; q: string; p: number };
    // Partial 1 @ 90 + reconciled 1 @ 100: weighted exit 95, PnL -10.
    expect(trade.x).toBeCloseTo(95, 10);
    expect(trade.e).toBe("2");
    expect(trade.q).toBe("2");
    expect(trade.p).toBeCloseTo(-10, 10);
    rig.db.close();
  });

  it("cancels a still-resting original close order before submitting the exact remainder (6319523445 #2)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 80, 85, 1),
      candle(85, 100, 84, 99, 2),
    ];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const events: string[] = [];
    let closeCalls = 0;
    let resting = true;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        events.push(`close:${req.size.toString()}`);
        return Effect.succeed({
          orderId:
            closeCalls === 1 ? "orig-close-1" : `remainder-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(closeCalls === 1 ? 90 : 100),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: () => {
        events.push("getOrder");
        return Effect.succeed({
          orderId: "orig-close-1",
          symbol: opts.symbol,
          side: "sell" as const,
          status: resting ? "PartiallyFilled" : "Cancelled",
          resting,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      cancelOrder: () => {
        events.push("cancel");
        resting = false;
        return Effect.void;
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    await runIteration();
    // Original still resting at retry: getOrder, cancel, re-fetch,
    // THEN the exact remainder (1) is submitted. Never before.
    expect(events).toEqual([
      "close:2",
      "getOrder",
      "cancel",
      "getOrder",
      "close:1",
    ]);
    const trade = rig.db
      .query(
        "SELECT exit_price AS x, exit_filled_qty_decimal AS q FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { x: number; q: string };
    expect(trade.x).toBeCloseTo(95, 10);
    expect(trade.q).toBe("2");
    rig.db.close();
  });

  it("records the weighted exit price in the incremental recovery trade too (6319523445 #5)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 80, 85, 1),
      candle(85, 100, 84, 99, 2),
    ];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId:
            closeCalls === 1 ? "orig-close-1" : `remainder-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(closeCalls === 1 ? 90 : 100),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: () =>
        Effect.succeed({
          orderId: "orig-close-1",
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Cancelled",
          resting: false,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    // Batch booking fails, so only the incremental per-rung recovery
    // payload (applyPartialClose's trade) can carry the exit price.
    // Capture every recovery save and REJECT any save after the
    // first (review 6320349617 #6): the batch-fallback recovery uses
    // the same recovery id and SQLite replaces the payload on
    // conflict, so without this the fallback's weighted price (95,
    // via final booking) would mask an incremental regression to
    // the last fill price (100).
    const recoverySavePayloads: string[] = [];
    const failingBookRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(failingBookRepo, {
      recordLadderClose: () =>
        Effect.fail(
          new PaperTradingRepositoryError("booking boom (test injection)"),
        ),
      saveConfirmedCloseRecovery: (recovery: {
        id: string;
        engine: string;
        exchange: string;
        symbol: string;
        payload: string;
        createdAt: string;
      }) => {
        recoverySavePayloads.push(recovery.payload);
        return recoverySavePayloads.length === 1
          ? rig.repo.saveConfirmedCloseRecovery!(recovery)
          : Effect.fail(
              new PaperTradingRepositoryError(
                "fallback recovery save rejected (test injection)",
              ),
            );
      },
    });
    const runIteration = (repo: PaperTradingRepositoryService = rig.repo) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    await runIteration(failingBookRepo);
    // The FIRST captured save is the incremental recovery payload,
    // asserted before (and now protected from) any fallback overwrite
    // (review 6320349617 #6): a regression of applyPartialClose to
    // the last fill price (100) fails here, where the batch fallback
    // also writes 95 and could previously mask it in the database.
    expect(recoverySavePayloads.length).toBeGreaterThanOrEqual(2);
    const firstSavePayload = JSON.parse(recoverySavePayloads[0]!) as {
      trades: Array<{ exitPrice: string; exitFilledQty?: string }>;
    };
    const incrementalTrade = firstSavePayload.trades.find(
      (t) => t.exitFilledQty === "2",
    );
    expect(incrementalTrade?.exitPrice).toBe("95");
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const payloads = recoveries
      .map(
        (r) =>
          JSON.parse(r.payload) as {
            trades: Array<{ exitPrice: string; exitFilledQty?: string }>;
          },
      )
      .flatMap((p) => p.trades);
    const trade = payloads.find((t) => t.exitFilledQty === "2");
    expect(trade?.exitPrice).toBe("95");
    rig.db.close();
  });

  it("holds on a missing outstanding-order lookup with nothing submitted, and the later rollback stays unbooked (6320349617 #3/#4)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const closeSizes: string[] = [];
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        if (req.side === "sell") closeSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `orig-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // No record at the venue: realtime + history both empty. That
      // is inconclusive (lookups lag fills), never zero-delta proof.
      getOrder: () => Effect.succeed(null),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.bookingStatus).toBe("unbooked");
    expect(closeSizes).toEqual(["2"]);
    const second = await runIteration();
    expect(second.action).toBe("hold");
    // The plain rollback restores the snapshot carrying the FIRST
    // sweep's partial — unbooked even though this call persisted no
    // partial itself (review 6320349617 #4).
    expect(second.bookingStatus).toBe("unbooked");
    expect(second.note).toContain("no record");
    // No remainder replacement was submitted on the missing lookup.
    expect(closeSizes).toEqual(["2"]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(partialRung?.remainingQtyExact).toBe("1");
    expect(partialRung?.partialCloseOrderId).toBe("orig-close-1");
    expect(saved?.lastTimestamp).toBeNull();
    expect(saved?.exitOnlyCandles).toContain(series[1]!.timestamp.getTime());
    rig.db.close();
  });

  it("propagates a failed outstanding-order lookup as a hold with no replacement submission (6320349617 #2)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const closeSizes: string[] = [];
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        if (req.side === "sell") closeSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `orig-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // History timeout after an empty realtime read: a lookup
      // failure, which must hold — never submit the remainder.
      getOrder: () =>
        Effect.fail(
          new ExchangeError(
            "Bybit network error on /v5/order/history: history timeout (test injection)",
          ),
        ),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(closeSizes).toEqual(["2"]);
    const second = await runIteration();
    expect(second.action).toBe("hold");
    expect(second.bookingStatus).toBe("unbooked");
    expect(second.note).toContain("lookup failed");
    expect(closeSizes).toEqual(["2"]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(partialRung?.remainingQtyExact).toBe("1");
    expect(partialRung?.partialCloseOrderId).toBe("orig-close-1");
    rig.db.close();
  });

  it("reports the missing-retained-candle hold unbooked while a partial exit is unresolved (6320349617 #4)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const closeSizes: string[] = [];
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        if (req.side === "sell") closeSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `orig-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(closeSizes).toEqual(["2"]);
    // The pending exit-only candle T1 vanishes from the fetched
    // window: the hold must stay unbooked (the loaded snapshot
    // carries the unresolved partial), not default to booked.
    series.splice(1, 1);
    series.push(candle(85, 100, 84, 99, 2));
    const second = await runIteration();
    expect(second.action).toBe("hold");
    expect(second.bookingStatus).toBe("unbooked");
    expect(second.note).toContain("unavailable in fetched window");
    expect(closeSizes).toEqual(["2"]);
    rig.db.close();
  });

  it("reconciles the outstanding order before committing when the recalculated stop misses, booking the completed original order with no replacement (6320349617 #5)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const { rig, opts } = await seedTwoLongPartialRig(series, "2");
    const closeSizes: string[] = [];
    const lookups: string[] = [];
    let sellCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side !== "sell") {
          return Effect.succeed({
            orderId: "short-close-other",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(100),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellCalls += 1;
        closeSizes.push(req.size.toString());
        return Effect.succeed({
          // First sell = rung 1 (entry 99) books in full; second =
          // rung 2 (entry 98) partially fills 1 of 2 at 90.
          orderId: sellCalls === 1 ? "sibling-close-1" : "orig-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: sellCalls === 1 ? req.size : money(1),
          filledPrice: money(sellCalls === 1 ? 97 : 90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // The original rung-2 order filled its remainder after the
      // checkpoint: cumulative 2 @ 95 (delta 1 @ 100), terminal.
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(closeSizes).toEqual(["2", "2"]);
    const savedAfterPartial = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung2 = savedAfterPartial?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(partialRung2?.remainingQtyExact).toBe("1");
    expect(partialRung2?.partialCloseOrderId).toBe("orig-close-2");
    expect(partialRung2?.partialCloseTriggerTimestamp).toBe(
      series[1]!.timestamp.getTime(),
    );
    // Retry: rung 1 replays booked, rung 2 alone recalculates the
    // stop to 96 and the candle (low 96.5) misses it — no modeled
    // close. The outstanding order must still reconcile and BOOK
    // (it completed the rung) before the candle commits.
    const second = await runIteration();
    expect(second.closedThisIteration).toBe(1);
    expect(closeSizes).toEqual(["2", "2"]);
    // The verified terminal delta rides the synthetic close into
    // dispatch (review 6320924732 #2): exactly ONE lookup, no
    // second fetch of the same terminal order at the close step.
    expect(lookups).toEqual(["orig-close-2"]);
    const trade = rig.db
      .query(
        "SELECT exit_price AS x, entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS q, pnl AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { x: number; e: string; q: string; p: number };
    // Partial 1 @ 90 + reconciled 1 @ 100: weighted exit 95 over
    // the original quantity 2; component -8 + 2 = -6.
    expect(trade.x).toBeCloseTo(95, 10);
    expect(trade.e).toBe("2");
    expect(trade.q).toBe("2");
    expect(trade.p).toBeCloseTo(-6, 10);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.longRungs.some((r) => r.filled && r.rungIndex === 2)).toBe(
      false,
    );
    expect(saved?.exitOnlyCandles ?? []).not.toContain(
      series[1]!.timestamp.getTime(),
    );
    expect(saved?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    rig.db.close();
  });

  it("folds a terminal partial delta into the rung without submitting when the recalculated stop misses (6320349617 #5)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const { rig, opts } = await seedTwoLongPartialRig(series, "3");
    const closeSizes: string[] = [];
    const lookups: string[] = [];
    let sellCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side !== "sell") {
          return Effect.succeed({
            orderId: "short-close-other",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(100),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellCalls += 1;
        closeSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: sellCalls === 1 ? "sibling-close-1" : "orig-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: sellCalls === 1 ? req.size : money(1),
          filledPrice: money(sellCalls === 1 ? 97 : 90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // Terminal cancelled after filling 1 more unit beyond the
      // checkpoint snapshot: cumulative 2 @ 95 (delta 1 @ 100),
      // still 1 unit held — fold it, submit nothing.
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Cancelled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(closeSizes).toEqual(["2", "3"]);
    const second = await runIteration();
    // The fold persists no trade, and the saved rung still carries
    // unresolved partial-exit evidence (remainder 1 + exited 2):
    // the iteration stays unbooked until the cumulative close
    // commits (review 6319523445 #1).
    expect(second.bookingStatus).toBe("unbooked");
    expect(closeSizes).toEqual(["2", "3"]);
    expect(lookups).toEqual(["orig-close-2"]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung2 = saved?.longRungs.find((r) => r.rungIndex === 2);
    expect(rung2?.filled).toBe(true);
    expect(rung2?.remainingQtyExact).toBe("1");
    expect(rung2?.partialExitQtyExact).toBe("2");
    expect(rung2?.partialExitComponentExact).toBe("-6");
    expect(rung2?.partialCloseOrderId).toBeUndefined();
    expect(saved?.exitOnlyCandles ?? []).not.toContain(
      series[1]!.timestamp.getTime(),
    );
    expect(saved?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    const rung2Trades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { n: number };
    expect(rung2Trades.n).toBe(0);
    // The cumulative close commits on a later stop candle: it books
    // the rung and the result is booked again (review 6319523445
    // #1) — no outstanding-order lookup, it was cleared by the fold.
    series.push(candle(96, 96, 95, 95, 2));
    const third = await runIteration();
    expect(third.action).toBe("closed");
    expect(third.bookingStatus).toBe("booked");
    expect(lookups).toEqual(["orig-close-2"]);
    const rung2TradesAfter = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { n: number };
    expect(rung2TradesAfter.n).toBe(1);
    rig.db.close();
  });

  it("dispatches an independent short stop in the same iteration when the long's outstanding-order lookup returns no record (6319523445 additional)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const { rig, opts } = await seedTwoLongShortPartialRig(series);
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    let sellCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-stop-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellCalls += 1;
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: sellCalls === 1 ? "sibling-close-1" : "orig-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: sellCalls === 1 ? req.size : money(1),
          filledPrice: money(sellCalls === 1 ? 97 : 90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // No record for the long's outstanding order: realtime +
      // history both empty (inconclusive, never zero-delta proof).
      getOrder: () => Effect.succeed(null),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.bookingStatus).toBe("unbooked");
    expect(sellSizes).toEqual(["2", "2"]);
    expect(buySizes).toEqual([]);
    const savedAfterPartial = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung2 = savedAfterPartial?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(partialRung2?.remainingQtyExact).toBe("1");
    expect(partialRung2?.partialCloseOrderId).toBe("orig-close-2");
    // Next candle spikes through the held short's stop (103) without
    // touching rung 2's recalculated long stop (96). The long stays
    // pending/blocked-replacement, but the independent short exit
    // must dispatch in THIS iteration.
    series.push(candle(97, 104, 97.5, 100, 2));
    const second = await runIteration();
    expect(second.action).toBe("hold");
    expect(second.bookingStatus).toBe("unbooked");
    expect(second.note).toContain("no record");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual(["2", "2"]);
    // The confirmed short exit is retained for booking/replay, and
    // the long rung is still pending in the canonical state.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{ side: string; rungIndex: number }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(true);
    const savedAfterSecond = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung2AfterSecond = savedAfterSecond?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(rung2AfterSecond?.filled).toBe(true);
    expect(rung2AfterSecond?.remainingQtyExact).toBe("1");
    expect(rung2AfterSecond?.partialCloseOrderId).toBe("orig-close-2");
    // A following iteration replays the retained short exit exactly
    // once (no second dispatch) while the long stays pending.
    const third = await runIteration();
    expect(third.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2"]);
    const shortTrades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'short' AND rung_index = 1",
      )
      .get() as { n: number };
    expect(shortTrades.n).toBe(1);
    rig.db.close();
  });

  it("uses the partial order's own trigger candle for the standalone synthetic close, not the oldest pending marker (6319523445 #2)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // End state of the review scenario, seeded directly: rung 1 has
    // already booked and the short's T1 close left T1 pending; rung 2
    // partially exited on T2 (its partial order triggered by the T2
    // dip) with T1+T2 both pending exit-only markers, cursor at T0.
    // The short rung is still held here so T1 models its stop close
    // in this same retry batch.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-close-2",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[2]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    // The persisted trigger timestamp survives the state round-trip.
    const seededLoaded = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(
      seededLoaded?.longRungs.find((r) => r.rungIndex === 2)
        ?.partialCloseTriggerTimestamp,
    ).toBe(series[2]!.timestamp.getTime());
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // The original rung-2 order filled its remainder after the
      // checkpoint: cumulative 2 @ 95 (delta 1 @ 100), terminal.
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // T1 models the short stop; T2 misses rung 2's recalculated stop
    // (96 vs low 96.5), so standalone reconciliation books the
    // completed original order with NO replacement sell submitted.
    expect(result.closedThisIteration).toBe(2);
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual([]);
    // One standalone lookup, carried into dispatch (review
    // 6320924732 #2) — the close step never re-fetches B.
    expect(lookups).toEqual(["orig-close-2"]);
    const trade = rig.db
      .query(
        "SELECT closed_at, exit_price AS x, entry_filled_qty_decimal AS e, exit_filled_qty_decimal AS q FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { closed_at: string; x: number; e: string; q: string };
    // The synthetic close carries T2 — the candle that triggered
    // the partial order — not T1, the oldest pending marker.
    expect(new Date(trade.closed_at).getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    expect(new Date(trade.closed_at).getTime()).not.toBe(
      series[1]!.timestamp.getTime(),
    );
    expect(trade.x).toBeCloseTo(95, 10);
    expect(trade.e).toBe("2");
    expect(trade.q).toBe("2");
    rig.db.close();
  });

  it("books a modeled completion of the original order on its 23:45 trigger candle, not the 00:15 modeled stop candle (6320924732 #1)", async () => {
    const t0 = Date.UTC(2026, 0, 1, 23, 30);
    const t1 = Date.UTC(2026, 0, 1, 23, 45);
    const t2 = Date.UTC(2026, 0, 2, 0, 15);
    const at = (
      ts: number,
      o: number,
      h: number,
      l: number,
      c: number,
    ): CandleLike => ({
      timestamp: new Date(ts),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(t0, 100, 100, 100, 100),
      at(t1, 100, 100, 96.5, 97),
      at(t2, 97, 97, 95, 96),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // End state of the review scenario: the long's close order
    // triggered on the 23:45 candle (Jan 1) and partially filled;
    // that candle is pending exit-only with the cursor at 23:30.
    // The 23:45 recalculated stop misses (96 vs low 96.5) but the
    // 00:15 candle (Jan 2) triggers a MODELED close — standalone
    // reconciliation is bypassed for this rung.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-close-2",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: t1,
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [],
        lastTimestamp: new Date(t0),
        exitOnlyCandles: [t1],
        updatedAt: new Date(t0),
      }),
    );
    const sellSizes: string[] = [];
    const lookups: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "sell") sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // The original order filled its remainder before this sweep:
      // cumulative 2 @ 95 (delta 1 @ 100), terminal.
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // No replacement: the original order completed the exit. One
    // pre-sort resolution lookup, carried into the close step.
    expect(result.closedThisIteration).toBe(1);
    expect(sellSizes).toEqual([]);
    expect(lookups).toEqual(["orig-close-2"]);
    const trade = rig.db
      .query(
        "SELECT closed_at FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { closed_at: string };
    // Books on the ORIGINAL trigger candle (Jan 1, 23:45) — not the
    // 00:15 modeled stop candle (Jan 2), which would misattribute
    // the loss to the wrong UTC day for daily-loss accounting.
    expect(new Date(trade.closed_at).getTime()).toBe(t1);
    expect(new Date(trade.closed_at).getTime()).not.toBe(t2);
    rig.db.close();
  });

  it("keeps the independent short stop executable when BOTH stops trigger and the long lookup is inconclusive (6320924732 #3)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const { rig, opts } = await seedTwoLongShortPartialRig(series);
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    let sellCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-stop-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellCalls += 1;
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: sellCalls === 1 ? "sibling-close-1" : "orig-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: sellCalls === 1 ? req.size : money(1),
          filledPrice: money(sellCalls === 1 ? 97 : 90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: () => Effect.succeed(null),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.bookingStatus).toBe("unbooked");
    expect(sellSizes).toEqual(["2", "2"]);
    expect(buySizes).toEqual([]);
    // Both stops trigger on this candle: low 95 hits the remaining
    // long's recalculated stop (96) AND high 104 hits the short's
    // stop (103). The long's inconclusive lookup must leave the
    // long pending (no replacement, not settled) WITHOUT aborting
    // dispatch of the independent short stop.
    series.push(candle(98, 104, 95, 100, 2));
    const second = await runIteration();
    expect(second.action).toBe("hold");
    expect(second.bookingStatus).toBe("unbooked");
    expect(second.note).toContain("no record");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual(["2", "2"]);
    const savedAfterSecond = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung2AfterSecond = savedAfterSecond?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(rung2AfterSecond?.filled).toBe(true);
    expect(rung2AfterSecond?.remainingQtyExact).toBe("1");
    expect(rung2AfterSecond?.partialCloseOrderId).toBe("orig-close-2");
    // The confirmed short exit is retained for booking/replay even
    // though the long stayed pending.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{ side: string; rungIndex: number }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(true);
    // Replay books the retained short exit exactly once, with no
    // second buy dispatched, while the long remains pending.
    const third = await runIteration();
    expect(third.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2"]);
    const shortTrades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'short' AND rung_index = 1",
      )
      .get() as { n: number };
    expect(shortTrades.n).toBe(1);
    // The pending long was never materialized as settled by the
    // short's recovery payload or its replay (review 6320924732
    // #3): it is still held in the canonical state, unbooked.
    const savedAfterThird = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung2AfterThird = savedAfterThird?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    expect(rung2AfterThird?.filled).toBe(true);
    expect(rung2AfterThird?.remainingQtyExact).toBe("1");
    expect(rung2AfterThird?.partialCloseOrderId).toBe("orig-close-2");
    rig.db.close();
  });

  it("carries B's verified terminal fill into dispatch so a second lookup cannot block C's stop, and A's pending state is untouched (6320924732 #2)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // A (long rung 2) lookup will return no record; B (long rung 3)
    // filled its whole remainder (terminal); C (short rung 1) has
    // an independent modeled stop on T1. Neither long stop triggers
    // on T1/T2 (recalculated boundary 96 vs lows 99.5/96.5).
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-A",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-A",
            positionFraction: 0.5,
          },
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-7",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-B",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[2]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-B",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    let bLookups = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-C",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        if (req.orderId === "orig-A") return Effect.succeed(null);
        bLookups += 1;
        // B's FIRST lookup proves the terminal fill; a second
        // lookup would return no record (the review failure mode).
        return Effect.succeed(
          bLookups === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Held unbooked on A, but BOTH B's carried completion and C's
    // independent stop dispatched this iteration.
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("orig-A");
    expect(buySizes).toEqual(["2"]);
    // No replacement for B (its original order completed it) and
    // none for A (inconclusive, stays pending).
    expect(sellSizes).toEqual([]);
    // Exactly one lookup per order: B's verified delta rode the
    // synthetic close into dispatch, never re-fetched.
    expect(lookups.filter((id) => id === "orig-A")).toEqual(["orig-A"]);
    expect(lookups.filter((id) => id === "orig-B")).toEqual(["orig-B"]);
    // A's pending state is untouched in the canonical snapshot.
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rungA = saved?.longRungs.find((r) => r.rungIndex === 2);
    expect(rungA?.filled).toBe(true);
    expect(rungA?.remainingQtyExact).toBe("1");
    expect(rungA?.partialCloseOrderId).toBe("orig-A");
    // B's completion and C's stop are retained for booking/replay.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{ side: string; rungIndex: number }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 3),
    ).toBe(true);
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(true);
    rig.db.close();
  });

  it("persists B's confirmed terminal completion before rollback when C's earlier close returns no fill (6321531160 minor)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // Same A/B/C shape as the 6320924732 #2 fixture above: A (long
    // rung 2) lookup returns no record, B (long rung 3) terminally
    // completed its remainder, C (short rung 1) stop sorts FIRST.
    // Here C's venue close returns NO FILL, so the bar fails before
    // B's close step would normally persist its completion.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-A",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-A",
            positionFraction: 0.5,
          },
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-7",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-B",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[2]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-B",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    let bLookups = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          // C returns no fill every attempt.
          return Effect.succeed(null);
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        if (req.orderId === "orig-A") return Effect.succeed(null);
        bLookups += 1;
        // B's FIRST lookup proves the terminal fill; any later
        // lookup returns no record, so booking B in run 2 can only
        // come from durable recovery evidence, never a re-lookup.
        return Effect.succeed(
          bLookups === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual([]);
    // B's completion survived the rollback as a recovery row, with
    // C's rung kept open (no modeled PnL booked for C) and exactly
    // one B lookup. B books cumulatively: prior partial 1 @ 90
    // (-7) + delta 1 @ 100 (+3) = -4 from booked capital 100.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{
              side: string;
              rungIndex: number;
              capitalBefore: string;
              capitalAfter: string;
              pnl: string;
            }>;
          }
        ).trades,
    );
    const bRecovery = recoveryTrades.find(
      (t) => t.side === "long" && t.rungIndex === 3,
    );
    expect(bRecovery).toBeDefined();
    expect(bRecovery?.capitalBefore).toBe("100");
    expect(bRecovery?.capitalAfter).toBe("96");
    expect(bRecovery?.pnl).toBe("-4");
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(false);
    expect(lookups.filter((id) => id === "orig-B")).toEqual(["orig-B"]);
    // Replay books B exactly once with NO second B lookup, while C
    // is attempted again (still no fill) and A stays pending.
    const second = await runIteration();
    expect(second.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2", "2"]);
    expect(sellSizes).toEqual([]);
    expect(lookups.filter((id) => id === "orig-B")).toEqual(["orig-B"]);
    const bTrade = rig.db
      .query(
        "SELECT COUNT(*) AS n, capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 3",
      )
      .get() as { n: number; b: string; a: string; p: string };
    expect(bTrade.n).toBe(1);
    expect(bTrade.b).toBe("100");
    expect(bTrade.a).toBe("96");
    expect(bTrade.p).toBe("-4");
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.capital.toString()).toBe("96");
    expect(saved?.longRungs.some((r) => r.rungIndex === 3 && r.filled)).toBe(
      false,
    );
    const rungA = saved?.longRungs.find((r) => r.rungIndex === 2);
    expect(rungA?.filled).toBe(true);
    expect(rungA?.partialCloseOrderId).toBe("orig-A");
    const rungC = saved?.shortRungs.find((r) => r.rungIndex === 1);
    expect(rungC?.filled).toBe(true);
    rig.db.close();
  });

  it("replays two same-millisecond flushed snapshots in write order so the final balance is the last snapshot's (6321896208 #1)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // C (short rung 1) closes first on T1 and returns no fill, so
    // the flush persists BOTH already-proven terminal longs —
    // rung 2, then rung 10 — in index order. Rung 2 books
    // 100 → 96 (−4: prior −6 + delta 1 @ 100 vs entry 98 = +2);
    // rung 10 books 96 → 93 (−3: prior −6 + delta +3 vs entry 97).
    // Every insert is stamped the SAME created_at millisecond, so
    // the repository's created_at/id listing puts long:10 before
    // long:2; only the persisted snapshotSeq restores write order.
    const partialLong = (
      rungIndex: number,
      level: number,
      entryPrice: number,
      component: string,
      orderId: string,
      entryOrderId: string,
      triggerTs: number,
    ) => ({
      rungIndex,
      side: "long" as const,
      level,
      step: 1,
      filled: true,
      entryPrice,
      entryBar: 0,
      entryTimestamp: 0,
      filledQty: 2,
      filledQtyExact: "2",
      remainingQtyExact: "1",
      partialExitQtyExact: "1",
      partialExitComponentExact: component,
      partialExitFeeExact: "0",
      partialCloseOrderId: orderId,
      partialCloseOrderQtyExact: "1",
      partialCloseOrderNotionalExact: "90",
      partialCloseOrderFeeExact: "0",
      partialCloseTriggerTimestamp: triggerTs,
      partialCloseReason: "stop" as const,
      partialClosePauseEligible: true,
      entryFillSource: "live" as const,
      entryOrderId,
      positionFraction: 0.5,
    });
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          partialLong(
            2,
            98,
            98,
            "-6",
            "orig-B2",
            "seed-entry-B2",
            series[1]!.timestamp.getTime(),
          ),
          partialLong(
            10,
            97,
            97,
            "-6",
            "orig-B10",
            "seed-entry-B10",
            series[2]!.timestamp.getTime(),
          ),
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookupCounts = new Map<string, number>();
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed(null);
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        const count = (lookupCounts.get(req.orderId) ?? 0) + 1;
        lookupCounts.set(req.orderId, count);
        // First lookup per order proves the terminal fill; any
        // later lookup has no record, so run 2 can only book from
        // the durable recovery snapshots.
        return Effect.succeed(
          count === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    // Force every recovery insert into the same created_at
    // millisecond: the timestamp tie is then broken by recovery ID
    // (long:10 < long:2), reversing write order in the raw listing.
    const sameMsRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(sameMsRepo, {
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) =>
        rig.repo.saveConfirmedCloseRecovery!({
          ...r,
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
    });
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, sameMsRepo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual([]);
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(recoveries).toHaveLength(2);
    expect(
      recoveries.every((r) => r.createdAt === recoveries[0]!.createdAt),
    ).toBe(true);
    const parsedRows = recoveries.map((r) => ({
      id: r.id,
      payload: JSON.parse(r.payload) as {
        snapshotSeq?: number;
        trades: Array<{
          rungIndex: number;
          capitalBefore: string;
          capitalAfter: string;
          pnl: string;
        }>;
      },
    }));
    const row2 = parsedRows.find((r) => r.payload.trades[0]?.rungIndex === 2);
    const row10 = parsedRows.find((r) => r.payload.trades[0]?.rungIndex === 10);
    expect(row2?.payload.trades[0]?.capitalBefore).toBe("100");
    expect(row2?.payload.trades[0]?.capitalAfter).toBe("96");
    expect(row2?.payload.trades[0]?.pnl).toBe("-4");
    expect(row10?.payload.trades[0]?.capitalBefore).toBe("96");
    expect(row10?.payload.trades[0]?.capitalAfter).toBe("93");
    expect(row10?.payload.trades[0]?.pnl).toBe("-3");
    // Listed order follows the id tie-break (rung 10 first), but
    // the sequences record the true write order (rung 2 first).
    expect(parsedRows[0]?.payload.trades[0]?.rungIndex).toBe(10);
    expect(row2!.payload.snapshotSeq).toBeLessThan(row10!.payload.snapshotSeq!);
    // Replay books both trades and lands on the LAST snapshot's
    // balance (93) — never the earlier 96 the reversed listing
    // would install last.
    await runIteration();
    expect(buySizes).toEqual(["2", "2"]);
    expect(sellSizes).toEqual([]);
    const tradeOf = (rungIndex: number) =>
      rig.db
        .query(
          "SELECT COUNT(*) AS n, capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = ?",
        )
        .get(rungIndex) as { n: number; b: string; a: string; p: string };
    const trade2 = tradeOf(2);
    expect(trade2.n).toBe(1);
    expect(trade2.b).toBe("100");
    expect(trade2.a).toBe("96");
    expect(trade2.p).toBe("-4");
    const trade10 = tradeOf(10);
    expect(trade10.n).toBe(1);
    expect(trade10.b).toBe("96");
    expect(trade10.a).toBe("93");
    expect(trade10.p).toBe("-3");
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.capital.toString()).toBe("93");
    rig.db.close();
  });

  it("applies a terminal close's adjustment once and clears its unretained status when the flush retry saves it (6321896208 #2/#3)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      // High 100.5 never touches the short stop (102): B (long
      // rung 3, synthetic terminal close) is the ONLY dispatched
      // close this bar.
      candle(100, 100.5, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // B books cumulatively −4 (prior partial −7 + delta +3):
    // one adjustment 100 → 96. Its FIRST recovery insert fails;
    // the terminal-completion flush retries the callback.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 3,
            side: "long",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 97,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-7",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-B",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[2]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-B",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    let bLookups = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-C",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        if (req.orderId !== "orig-B") return Effect.succeed(null);
        bLookups += 1;
        return Effect.succeed(
          bLookups === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    // The FIRST recovery insert (the normal callback) fails once;
    // the flush retry delegates and succeeds.
    let saveAttempts = 0;
    const flakyRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(flakyRepo, {
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) => {
        saveAttempts += 1;
        return saveAttempts === 1
          ? Effect.fail(
              new PaperTradingRepositoryError("insert boom (test injection)"),
            )
          : rig.repo.saveConfirmedCloseRecovery!(r);
      },
    });
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, flakyRepo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual([]);
    expect(sellSizes).toEqual([]);
    expect(saveAttempts).toBe(2);
    // #3: the flush saved B, so the outer handler reports it
    // RETAINED in recovery — never unretained/unbooked-exit.
    expect(first.note).toContain("retained in recovery");
    expect(first.note).not.toContain("could not be recovery-persisted");
    expect(first.note).not.toContain("unbooked until recovery commits");
    // #2: the retried callback applied the −4 adjustment ONCE.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(recoveries).toHaveLength(1);
    const recoveryTrade = (
      JSON.parse(recoveries[0]!.payload) as {
        trades: Array<{
          capitalBefore: string;
          capitalAfter: string;
          pnl: string;
        }>;
      }
    ).trades[0]!;
    expect(recoveryTrade.capitalBefore).toBe("100");
    expect(recoveryTrade.capitalAfter).toBe("96");
    expect(recoveryTrade.pnl).toBe("-4");
    // Replay books the single −4 trade: capital ends at 96.
    await runIteration();
    const bTrade = rig.db
      .query(
        "SELECT COUNT(*) AS n, capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 3",
      )
      .get() as { n: number; b: string; a: string; p: string };
    expect(bTrade.n).toBe(1);
    expect(bTrade.b).toBe("100");
    expect(bTrade.a).toBe("96");
    expect(bTrade.p).toBe("-4");
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.capital.toString()).toBe("96");
    rig.db.close();
  });

  it("retains D's proven completion when B's flush insert fails, without booking B's effects (6321896208 #6)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 3,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // C (short) sorts first and returns no fill; B (long rung 2)
    // and D (long rung 3) both carry proven terminal completions.
    // B's flush insert fails — D's insert must still be attempted
    // and retained, with B pending (its −4 unbooked) in D's
    // snapshot, so D books 100 → 96 from the untouched balance.
    const partialLong = (
      rungIndex: number,
      entryPrice: number,
      component: string,
      orderId: string,
      entryOrderId: string,
      triggerTs: number,
    ) => ({
      rungIndex,
      side: "long" as const,
      level: entryPrice - 1,
      step: 1,
      filled: true,
      entryPrice,
      entryBar: 0,
      entryTimestamp: 0,
      filledQty: 2,
      filledQtyExact: "2",
      remainingQtyExact: "1",
      partialExitQtyExact: "1",
      partialExitComponentExact: component,
      partialExitFeeExact: "0",
      partialCloseOrderId: orderId,
      partialCloseOrderQtyExact: "1",
      partialCloseOrderNotionalExact: "90",
      partialCloseOrderFeeExact: "0",
      partialCloseTriggerTimestamp: triggerTs,
      partialCloseReason: "stop" as const,
      partialClosePauseEligible: true,
      entryFillSource: "live" as const,
      entryOrderId,
      positionFraction: 0.5,
    });
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          partialLong(
            2,
            98,
            "-6",
            "orig-B",
            "seed-entry-B",
            series[1]!.timestamp.getTime(),
          ),
          partialLong(
            3,
            97,
            "-7",
            "orig-D",
            "seed-entry-D",
            series[2]!.timestamp.getTime(),
          ),
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const lookupCounts = new Map<string, number>();
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed(null);
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        const count = (lookupCounts.get(req.orderId) ?? 0) + 1;
        lookupCounts.set(req.orderId, count);
        // First lookup per order proves its terminal fill; later
        // lookups have no record, so D booking in run 2 can only
        // come from the recovery row retained in run 1.
        return Effect.succeed(
          count === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    // B's recovery insert always fails; D's delegates.
    const isolatingRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(isolatingRepo, {
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) =>
        r.id.includes(":long:2:")
          ? Effect.fail(
              new PaperTradingRepositoryError("B insert boom (test injection)"),
            )
          : rig.repo.saveConfirmedCloseRecovery!(r),
    });
    // Recording kill switch (non-latching, so the replay run below
    // re-dispatches exactly as without one): captures the first
    // run's engagement REQUEST for B.
    const engagedReasons: string[] = [];
    const recordingKillSwitch = {
      engage: (reason: string) => {
        engagedReasons.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, isolatingRepo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.provideService(KillSwitch, recordingKillSwitch),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    // B's failed insert is identified in the first hold even
    // though D's later insert succeeded — D's save must never
    // clear B's unretained status (review 6322209334 nitpick).
    expect(first.note).toContain("orig-B");
    expect(first.note).toContain("unbooked until recovery commits");
    expect(engagedReasons).toHaveLength(1);
    expect(engagedReasons[0]).toContain("orig-B");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual([]);
    // D was retained DESPITE B's failed insert, exactly once,
    // with B's unbooked effects excluded (100 → 96, not 92).
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{
              side: string;
              rungIndex: number;
              capitalBefore: string;
              capitalAfter: string;
              pnl: string;
            }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 2),
    ).toBe(false);
    const dRecovery = recoveryTrades.find(
      (t) => t.side === "long" && t.rungIndex === 3,
    );
    expect(dRecovery?.capitalBefore).toBe("100");
    expect(dRecovery?.capitalAfter).toBe("96");
    expect(dRecovery?.pnl).toBe("-4");
    expect(lookups.filter((id) => id === "orig-D")).toEqual(["orig-D"]);
    // Replay books D exactly once with NO second D lookup; B
    // (whose insert failed) stays held and unbooked.
    const second = await runIteration();
    expect(second.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2", "2"]);
    expect(lookups.filter((id) => id === "orig-D")).toEqual(["orig-D"]);
    const dTrade = rig.db
      .query(
        "SELECT COUNT(*) AS n, capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 3",
      )
      .get() as { n: number; b: string; a: string; p: string };
    expect(dTrade.n).toBe(1);
    expect(dTrade.b).toBe("100");
    expect(dTrade.a).toBe("96");
    expect(dTrade.p).toBe("-4");
    const bTradeCount = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { n: number };
    expect(bTradeCount.n).toBe(0);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.capital.toString()).toBe("96");
    const rungB = saved?.longRungs.find((r) => r.rungIndex === 2);
    expect(rungB?.filled).toBe(true);
    expect(rungB?.partialCloseOrderId).toBe("orig-B");
    expect(saved?.longRungs.some((r) => r.rungIndex === 3 && r.filled)).toBe(
      false,
    );
    rig.db.close();
  });

  it("reports EVERY unretained flush failure while retaining a later completion (6322209334 #2)", async () => {
    // Three proven completions flush after C returns no fill:
    // B's and D's recovery inserts fail, E's succeeds. The hold
    // and the kill-switch engagement must identify BOTH B and D
    // (per-order tracking — neither overwrites the other, and
    // E's successful save clears only E), the preserved
    // failure list carries both insert errors, and E remains
    // replayable exactly once with B/D held unbooked.
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 4,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const partialLong = (
      rungIndex: number,
      entryPrice: number,
      component: string,
      orderId: string,
      entryOrderId: string,
      triggerTs: number,
    ) => ({
      rungIndex,
      side: "long" as const,
      level: entryPrice - 1,
      step: 1,
      filled: true,
      entryPrice,
      entryBar: 0,
      entryTimestamp: 0,
      filledQty: 2,
      filledQtyExact: "2",
      remainingQtyExact: "1",
      partialExitQtyExact: "1",
      partialExitComponentExact: component,
      partialExitFeeExact: "0",
      partialCloseOrderId: orderId,
      partialCloseOrderQtyExact: "1",
      partialCloseOrderNotionalExact: "90",
      partialCloseOrderFeeExact: "0",
      partialCloseTriggerTimestamp: triggerTs,
      partialCloseReason: "stop" as const,
      partialClosePauseEligible: true,
      entryFillSource: "live" as const,
      entryOrderId,
      positionFraction: 0.5,
    });
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          partialLong(
            2,
            98,
            "-6",
            "orig-B",
            "seed-entry-B",
            series[1]!.timestamp.getTime(),
          ),
          partialLong(
            3,
            97,
            "-7",
            "orig-D",
            "seed-entry-D",
            series[2]!.timestamp.getTime(),
          ),
          partialLong(
            4,
            96,
            "-8",
            "orig-E",
            "seed-entry-E",
            series[2]!.timestamp.getTime(),
          ),
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-C",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const lookupCounts = new Map<string, number>();
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed(null);
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        const count = (lookupCounts.get(req.orderId) ?? 0) + 1;
        lookupCounts.set(req.orderId, count);
        // First lookup per order proves its terminal fill; later
        // lookups have no record, so E booking in run 2 can only
        // come from the recovery row retained in run 1.
        return Effect.succeed(
          count === 1
            ? {
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(95),
                fee: money(0),
                timestamp: new Date(),
              }
            : null,
        );
      },
    };
    // B's and D's recovery inserts always fail; E's delegates.
    const isolatingRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(isolatingRepo, {
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) =>
        r.id.includes(":long:2:")
          ? Effect.fail(
              new PaperTradingRepositoryError("B insert boom (test injection)"),
            )
          : r.id.includes(":long:3:")
            ? Effect.fail(
                new PaperTradingRepositoryError(
                  "D insert boom (test injection)",
                ),
              )
            : rig.repo.saveConfirmedCloseRecovery!(r),
    });
    const engagedReasons: string[] = [];
    const recordingKillSwitch = {
      engage: (reason: string) => {
        engagedReasons.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, isolatingRepo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.provideService(KillSwitch, recordingKillSwitch),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    // Both failed orders are identified — in the hold note and
    // the single engagement request — and E is not reported
    // unretained. Both insert failures survive in the report.
    expect(first.note).toContain("orig-B");
    expect(first.note).toContain("orig-D");
    expect(first.note).not.toContain("orig-E");
    expect(first.note).toContain("B insert boom");
    expect(first.note).toContain("D insert boom");
    expect(engagedReasons).toHaveLength(1);
    expect(engagedReasons[0]).toContain("orig-B");
    expect(engagedReasons[0]).toContain("orig-D");
    expect(engagedReasons[0]).not.toContain("orig-E");
    expect(buySizes).toEqual(["2"]);
    expect(sellSizes).toEqual([]);
    // E was retained DESPITE both earlier failures, exactly
    // once, with B/D unbooked effects excluded (100 → 96).
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{
              side: string;
              rungIndex: number;
              capitalBefore: string;
              capitalAfter: string;
              pnl: string;
            }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 2),
    ).toBe(false);
    expect(
      recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 3),
    ).toBe(false);
    const eRecovery = recoveryTrades.find(
      (t) => t.side === "long" && t.rungIndex === 4,
    )!;
    expect(eRecovery.capitalBefore).toBe("100");
    expect(eRecovery.capitalAfter).toBe("96");
    expect(eRecovery.pnl).toBe("-4");
    expect(lookups.filter((id) => id === "orig-E")).toEqual(["orig-E"]);
    // Replay books E exactly once with NO second E lookup; B and
    // D (whose inserts failed) stay held and unbooked.
    const second = await runIteration();
    expect(second.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2", "2"]);
    expect(lookups.filter((id) => id === "orig-E")).toEqual(["orig-E"]);
    const eTrade = rig.db
      .query(
        "SELECT COUNT(*) AS n, capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 4",
      )
      .get() as { n: number; b: string; a: string; p: string };
    expect(eTrade.n).toBe(1);
    expect(eTrade.b).toBe("100");
    expect(eTrade.a).toBe("96");
    expect(eTrade.p).toBe("-4");
    for (const rungIndex of [2, 3]) {
      const tradeCount = rig.db
        .query(
          "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = ?",
        )
        .get(rungIndex) as { n: number };
      expect(tradeCount.n).toBe(0);
    }
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved?.capital.toString()).toBe("96");
    expect(
      saved?.longRungs.find((r) => r.rungIndex === 2)?.partialCloseOrderId,
    ).toBe("orig-B");
    expect(
      saved?.longRungs.find((r) => r.rungIndex === 3)?.partialCloseOrderId,
    ).toBe("orig-D");
    expect(saved?.longRungs.some((r) => r.rungIndex === 4 && r.filled)).toBe(
      false,
    );
    rig.db.close();
  });

  it("books a confirmed short from capital excluding a pending long's modeled loss, and the long later books cumulatively (6321197021 #1)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 103, 98, 100, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // Booked capital 100. The modeled long stop (entry 100, step 1,
    // stopRatio 1 -> boundary 99) loses exactly 1 on its remaining
    // qty 1; the modeled short stop (entry 101 -> boundary 102)
    // loses 2 modelled, but the venue fills the short at 103 for a
    // confirmed -4. The long lookup stays inconclusive (no record)
    // in runs 1-2, then proves the terminal completion in run 3.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "0",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-long-1",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "100",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    let longLookupMode: "none" | "complete" = "none";
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "long-replacement",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) =>
        longLookupMode === "complete" && req.orderId === "orig-long-1"
          ? Effect.succeed({
              orderId: req.orderId,
              symbol: opts.symbol,
              side: "sell" as const,
              status: "Filled",
              resting: false,
              filledQty: money(2),
              filledPrice: money(99),
              fee: money(0),
              timestamp: new Date(),
            })
          : Effect.succeed(null),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(first.note).toContain("no record");
    expect(sellSizes).toEqual([]);
    expect(buySizes).toEqual(["2"]);
    // The short's recovery chain books 100 -> 96: the pending long's
    // modeled -1 is reversed out of partialCumulative instead of
    // riding into the short's capitalBefore with no trade row.
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{
              side: string;
              rungIndex: number;
              capitalBefore: string;
              capitalAfter: string;
              pnl: string;
            }>;
          }
        ).trades,
    );
    const shortRecovery = recoveryTrades.find(
      (t) => t.side === "short" && t.rungIndex === 1,
    );
    expect(shortRecovery).toBeDefined();
    expect(shortRecovery?.capitalBefore).toBe("100");
    expect(shortRecovery?.capitalAfter).toBe("96");
    expect(shortRecovery?.pnl).toBe("-4");
    // The pending long stays open and unbooked in canonical state.
    const savedAfterFirst = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(savedAfterFirst?.capital.toString()).toBe("100");
    const longAfterFirst = savedAfterFirst?.longRungs.find(
      (r) => r.rungIndex === 1,
    );
    expect(longAfterFirst?.filled).toBe(true);
    expect(longAfterFirst?.remainingQtyExact).toBe("1");
    expect(longAfterFirst?.partialCloseOrderId).toBe("orig-long-1");
    // Replay books the retained short exactly once (100 -> 96)
    // while the long remains pending.
    const second = await runIteration();
    expect(second.bookingStatus).toBe("unbooked");
    expect(buySizes).toEqual(["2"]);
    const shortTrade = rig.db
      .query(
        "SELECT capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p FROM ladder_paper_trades WHERE side = 'short' AND rung_index = 1",
      )
      .get() as { b: string; a: string; p: string };
    expect(shortTrade.b).toBe("100");
    expect(shortTrade.a).toBe("96");
    expect(shortTrade.p).toBe("-4");
    // The long's remainder now proves terminal: it books
    // cumulatively (prior partial 1 @ 100 + delta 1 @ 98 = -2) from
    // the replayed 96 — never 95, which would double-count the
    // modeled -1 the first run already excluded.
    longLookupMode = "complete";
    const third = await runIteration();
    expect(third.action).toBe("closed");
    expect(third.bookingStatus).toBe("booked");
    expect(sellSizes).toEqual([]);
    const longTrade = rig.db
      .query(
        "SELECT capital_before_decimal AS b, capital_after_decimal AS a, pnl_decimal AS p, entry_filled_qty_decimal AS e FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { b: string; a: string; p: string; e: string };
    expect(longTrade.b).toBe("96");
    expect(longTrade.a).toBe("94");
    expect(longTrade.p).toBe("-2");
    expect(longTrade.e).toBe("2");
    rig.db.close();
  });

  it("applies verified terminal PnL in the entries-blocked re-model: a break-even verified fill holds the short, a verified loss closes it (6321896208 #4/#5)", async () => {
    // Both controls keep a SECOND long (A) unresolved, forcing the
    // entries-blocked re-model in both: only there can the drawdown
    // decision be proven to use B's VERIFIED terminal PnL rather
    // than its modeled PnL (review 6321896208 #5). B's modeled stop
    // loss is 0.25 (0.25% > the 0.2% limit) in both controls; the
    // verified fill is break-even in one and a −2 loss in the
    // other, and only the loss may send the short close (#4).
    const runScenario = async (mode: "breakEven" | "loss" | "lossNoStop") => {
      const series = [
        candle(100, 100, 100, 100, 0),
        // Low 98 touches only the long stop (99); high 101.5 never
        // touches the short stop (102). The lossNoStop control
        // raises the low to 99.5 so NO modeled long close emits in
        // the re-model (review 6322209334 #3) — B's verified loss
        // must still land before the short's drawdown check.
        candle(100, 101.5, mode === "lossNoStop" ? 99.5 : 98, 100, 1),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 2,
          stopRatio: 1,
          targetRatio: 10,
          gridPauseAfterLossBars: 0,
          feePct: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        maxDrawdownPct: 0.2,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        forwardOnly: true,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      // Booked capital/peak 100. Both longs entered at 100 with 1
      // remaining of 2 (1 already exited at 100, component 0). The
      // shared stop (99) models exactly 0.25 loss per long
      // (remaining 1 @ 99 vs entry 100, 50% over 2 rungs, 1x, no
      // fees/funding): 0.25% > the 0.2% realized-drawdown limit IF
      // a modeled loss is allowed into the drawdown basis. A stays
      // unresolved (suppressed); B's verified fill decides.
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              // A: lookup stays unresolved in BOTH controls.
              rungIndex: 1,
              side: "long",
              level: 99,
              step: 1,
              filled: true,
              entryPrice: 100,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              remainingQtyExact: "1",
              partialExitQtyExact: "1",
              partialExitComponentExact: "0",
              partialExitFeeExact: "0",
              partialCloseOrderId: "orig-A",
              partialCloseOrderQtyExact: "1",
              partialCloseOrderNotionalExact: "100",
              partialCloseOrderFeeExact: "0",
              partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
              partialCloseReason: "stop" as const,
              partialClosePauseEligible: true,
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-A",
              positionFraction: 0.5,
            },
            {
              // B: lookup proves the terminal completion; its
              // verified price (100 break-even vs 99 loss) decides.
              rungIndex: 2,
              side: "long",
              level: 98,
              step: 1,
              filled: true,
              entryPrice: 100,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              remainingQtyExact: "1",
              partialExitQtyExact: "1",
              partialExitComponentExact: "0",
              partialExitFeeExact: "0",
              partialCloseOrderId: "orig-B",
              partialCloseOrderQtyExact: "1",
              partialCloseOrderNotionalExact: "100",
              partialCloseOrderFeeExact: "0",
              partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
              partialCloseReason: "stop" as const,
              partialClosePauseEligible: true,
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-B",
              positionFraction: 0.5,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-short-1",
              positionFraction: 0.5,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      const sellSizes: string[] = [];
      const buySizes: string[] = [];
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        closePosition: (req) => {
          if (req.side === "buy") {
            buySizes.push(req.size.toString());
            return Effect.succeed({
              orderId: "short-close-1",
              symbol: req.symbol,
              side: req.side,
              productType: req.productType,
              marginMode: req.marginMode,
              filledQty: req.size,
              filledPrice: money(100),
              fee: money(0),
              timestamp: new Date(),
            });
          }
          sellSizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "long-replacement",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(90),
            fee: money(0),
            timestamp: new Date(),
          });
        },
        getOrder: (req) =>
          req.orderId === "orig-B"
            ? Effect.succeed({
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                // Cumulative status over the checkpoint snapshot
                // (qty 1 @ 100): break-even fills 2 @ 100 (delta
                // 1 @ 100, cumulative PnL 0); the loss fills
                // 2 @ 99 (delta 1 @ 98, cumulative PnL −2).
                filledPrice: money(mode === "breakEven" ? 100 : 99),
                fee: money(0),
                timestamp: new Date(),
              })
            : Effect.succeed(null),
      };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
      return { result, sellSizes, buySizes, db: rig.db, repo: rig.repo };
    };

    const recoveryTradesOf = async (scenario: {
      repo: PaperTradingRepositoryService;
    }) => {
      const recoveries = await Effect.runPromise(
        scenario.repo.listConfirmedCloseRecoveries!("ladder", "bybit", "TEST"),
      );
      return recoveries.flatMap(
        (r) =>
          (
            JSON.parse(r.payload) as {
              trades: Array<{
                side: string;
                rungIndex: number;
                capitalBefore: string;
                capitalAfter: string;
                pnl: string;
              }>;
            }
          ).trades,
      );
    };
    // Break-even control: A unresolved forces the re-model; B's
    // verified terminal fill breaks even, so realized drawdown
    // stays 0% and the short (no stop touch, no independent exit)
    // is NOT submitted — even though B's MODELED stop loss (0.25)
    // alone exceeds the 0.2% limit. This assertion fails if the
    // re-model ever prices B from the model instead of the fill.
    const breakEven = await runScenario("breakEven");
    expect(breakEven.result.action).toBe("hold");
    expect(breakEven.result.bookingStatus).toBe("unbooked");
    expect(breakEven.result.note).toContain("orig-A");
    expect(breakEven.buySizes).toEqual([]);
    expect(breakEven.sellSizes).toEqual([]);
    const savedBreakEven = await Effect.runPromise(
      breakEven.repo.getLadderState("bybit", "TEST", "15m"),
    );
    expect(savedBreakEven!.capital.toString()).toBe("100");
    expect(savedBreakEven!.peakCapital.toString()).toBe("100");
    expect(savedBreakEven!.longRungs[0]!.filled).toBe(true);
    expect(savedBreakEven!.longRungs[0]!.partialCloseOrderId).toBe("orig-A");
    expect(savedBreakEven!.longRungs[1]!.filled).toBe(true);
    expect(savedBreakEven!.longRungs[1]!.partialCloseOrderId).toBe("orig-B");
    expect(savedBreakEven!.shortRungs[0]!.filled).toBe(true);
    const breakEvenTrades = await recoveryTradesOf(breakEven);
    const bBreakEven = breakEvenTrades.find(
      (t) => t.side === "long" && t.rungIndex === 2,
    )!;
    expect(bBreakEven.capitalBefore).toBe("100");
    expect(bBreakEven.capitalAfter).toBe("100");
    expect(bBreakEven.pnl).toBe("0");
    expect(
      breakEvenTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(false);
    breakEven.db.close();

    // Loss control: the same fixture, B's verified fill loses 2 —
    // above the 0.2% limit — so the drawdown exit DOES submit the
    // short close at the candle close. Both closes are retained
    // for booking/replay; the batch itself holds unbooked on A.
    const loss = await runScenario("loss");
    expect(loss.sellSizes).toEqual([]);
    expect(loss.buySizes).toEqual(["2"]);
    expect(loss.result.action).toBe("hold");
    expect(loss.result.bookingStatus).toBe("unbooked");
    expect(loss.result.note).toContain("orig-A");
    const lossTrades = await recoveryTradesOf(loss);
    const bLoss = lossTrades.find(
      (t) => t.side === "long" && t.rungIndex === 2,
    )!;
    expect(bLoss.capitalBefore).toBe("100");
    expect(bLoss.capitalAfter).toBe("98");
    expect(bLoss.pnl).toBe("-2");
    const shortLoss = lossTrades.find(
      (t) => t.side === "short" && t.rungIndex === 1,
    )!;
    expect(shortLoss.capitalBefore).toBe("98");
    expect(shortLoss.capitalAfter).toBe("100");
    expect(shortLoss.pnl).toBe("2");
    loss.db.close();

    // No-stop control (review 6322209334 #3): same verified loss,
    // but the candle low (99.5) never touches the long stop (99),
    // so the re-model emits NO close for B on its own. B's proven
    // completion must still apply at its trigger candle BEFORE
    // the short's drawdown check — capital 98 breaches 0.2%, the
    // short close submits exactly once, and B sends no
    // replacement sell. Pre-fix, the short evaluated at capital
    // 100 and was retained with no exit this sweep.
    const lossNoStop = await runScenario("lossNoStop");
    expect(lossNoStop.sellSizes).toEqual([]);
    expect(lossNoStop.buySizes).toEqual(["2"]);
    expect(lossNoStop.result.action).toBe("hold");
    expect(lossNoStop.result.bookingStatus).toBe("unbooked");
    expect(lossNoStop.result.note).toContain("orig-A");
    const noStopTrades = await recoveryTradesOf(lossNoStop);
    const bNoStop = noStopTrades.find(
      (t) => t.side === "long" && t.rungIndex === 2,
    )!;
    expect(bNoStop.capitalBefore).toBe("100");
    expect(bNoStop.capitalAfter).toBe("98");
    expect(bNoStop.pnl).toBe("-2");
    const shortNoStop = noStopTrades.find(
      (t) => t.side === "short" && t.rungIndex === 1,
    )!;
    expect(shortNoStop.capitalBefore).toBe("98");
    expect(shortNoStop.capitalAfter).toBe("100");
    expect(shortNoStop.pnl).toBe("2");
    lossNoStop.db.close();
  });

  it("counts verified-completion funding to the original trigger, not the re-detection candle (6322209334 #1)", async () => {
    // B's original order triggered 7h50m after entry (zero whole
    // 8h funding intervals). The cursor already sits ON the
    // trigger candle, so the re-model's first modeled candle is
    // the NEXT 15m candle (8h05m after entry — one interval) and
    // re-detects the stop there. B's verified fill breaks even,
    // so trigger-time funding books 0 and realized drawdown
    // stays 0%: the short must NOT close. Funding counted to the
    // re-detection candle would deduct 1 interval × 1% × 25
    // notional = 0.25 (0.25% > the 0.2% limit) and send the
    // short close on a fill that books break-even at dispatch.
    const series = [
      candle(100, 100, 100, 100, 40),
      candle(100, 100, 100, 100, 41),
      // Trigger candle: the original stop fired here.
      candle(100, 101.5, 98, 100, 42),
      // Re-detection candle: first modeled bar of the iteration.
      candle(100, 101.5, 98, 100, 43),
    ];
    const triggerTs = series[2]!.timestamp.getTime();
    const entryTs = triggerTs - (7 * 60 * 60 + 50 * 60) * 1000;
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      maxDrawdownPct: 0.2,
      fundingRatePct8h: 1,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const partialLong = (
      rungIndex: number,
      orderId: string,
      entryOrderId: string,
    ) => ({
      rungIndex,
      side: "long" as const,
      level: 99,
      step: 1,
      filled: true,
      entryPrice: 100,
      entryBar: 0,
      entryTimestamp: entryTs,
      filledQty: 2,
      filledQtyExact: "2",
      remainingQtyExact: "1",
      partialExitQtyExact: "1",
      partialExitComponentExact: "0",
      partialExitFeeExact: "0",
      partialCloseOrderId: orderId,
      partialCloseOrderQtyExact: "1",
      partialCloseOrderNotionalExact: "100",
      partialCloseOrderFeeExact: "0",
      partialCloseTriggerTimestamp: triggerTs,
      partialCloseReason: "stop" as const,
      partialClosePauseEligible: true,
      entryFillSource: "live" as const,
      entryOrderId,
      positionFraction: 0.5,
    });
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          // A: lookup stays unresolved — forces the re-model.
          partialLong(1, "orig-A", "seed-entry-A"),
          // B: lookup proves break-even terminal completion.
          partialLong(2, "orig-B", "seed-entry-B"),
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: entryTs,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        // Cursor ON the trigger candle: only the re-detection
        // candle models in this iteration.
        lastTimestamp: series[2]!.timestamp,
        updatedAt: series[2]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(100),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "long-replacement",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) =>
        req.orderId === "orig-B"
          ? Effect.succeed({
              orderId: req.orderId,
              symbol: opts.symbol,
              side: "sell" as const,
              status: "Filled",
              resting: false,
              filledQty: money(2),
              filledPrice: money(100),
              fee: money(0),
              timestamp: new Date(),
            })
          : Effect.succeed(null),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("orig-A");
    // No short drawdown exit and no B replacement: B booked
    // break-even with zero funding intervals at its trigger.
    expect(buySizes).toEqual([]);
    expect(sellSizes).toEqual([]);
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!("ladder", "bybit", "TEST"),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{
              side: string;
              rungIndex: number;
              capitalBefore: string;
              capitalAfter: string;
              pnl: string;
            }>;
          }
        ).trades,
    );
    const bTrade = recoveryTrades.find(
      (t) => t.side === "long" && t.rungIndex === 2,
    )!;
    expect(bTrade.capitalBefore).toBe("100");
    expect(bTrade.capitalAfter).toBe("100");
    expect(bTrade.pnl).toBe("0");
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(false);
    rig.db.close();
  });

  it("does not apply a later verified completion to an earlier replay candle (6322651496 #1)", async () => {
    // B's verified terminal loss (-2) triggers at T2, but the
    // re-model replays T1 first, where B's modeled stop loss (0.25)
    // stays under the 0.5% drawdown limit while B's verified loss
    // (2%) would breach it. The ordinary risk-exit path must NOT
    // apply the T2 completion (economics or funding) at T1 — the
    // short drawdown close at T1 would fire one candle early. The
    // due-trigger control (trigger at T1) must still close it.
    const runScenario = async (triggerAfterT1: boolean) => {
      // Same fetch includes the idle T2 (review 6322993542 #1):
      // B must stay modeled-open through T1 so its verified T2
      // completion still evaluates the dependent short exit then.
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 101.5, 98, 100, 1),
        candle(100, 100, 100, 100, 2),
      ];
      const triggerTs = triggerAfterT1
        ? series[2]!.timestamp.getTime()
        : series[1]!.timestamp.getTime();
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 2,
          stopRatio: 1,
          targetRatio: 10,
          gridPauseAfterLossBars: 0,
          feePct: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        maxDrawdownPct: 0.5,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        forwardOnly: true,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      const partialLong = (
        rungIndex: number,
        orderId: string,
        entryOrderId: string,
        rungTriggerTs: number,
      ) => ({
        rungIndex,
        side: "long" as const,
        level: 100 - rungIndex + 1,
        step: 1,
        filled: true,
        entryPrice: 100,
        entryBar: 0,
        entryTimestamp: 0,
        filledQty: 2,
        filledQtyExact: "2",
        remainingQtyExact: "1",
        partialExitQtyExact: "1",
        partialExitComponentExact: "0",
        partialExitFeeExact: "0",
        partialCloseOrderId: orderId,
        partialCloseOrderQtyExact: "1",
        partialCloseOrderNotionalExact: "100",
        partialCloseOrderFeeExact: "0",
        partialCloseTriggerTimestamp: rungTriggerTs,
        partialCloseReason: "stop" as const,
        partialClosePauseEligible: true,
        entryFillSource: "live" as const,
        entryOrderId,
        positionFraction: 0.5,
      });
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            // A: unresolved — forces the entries-blocked re-model.
            partialLong(
              1,
              "orig-A",
              "seed-entry-A",
              series[1]!.timestamp.getTime(),
            ),
            // B: verified terminal loss, triggered per scenario.
            partialLong(2, "orig-B", "seed-entry-B", triggerTs),
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-short-1",
              positionFraction: 0.5,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      const sellSizes: string[] = [];
      const buySizes: string[] = [];
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        closePosition: (req) => {
          if (req.side === "buy") buySizes.push(req.size.toString());
          else sellSizes.push(req.size.toString());
          return Effect.succeed({
            orderId: req.side === "buy" ? "short-close-1" : "long-replacement",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(req.side === "buy" ? 100 : 90),
            fee: money(0),
            timestamp: new Date(),
          });
        },
        getOrder: (req) =>
          req.orderId === "orig-B"
            ? Effect.succeed({
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                // Cumulative 2 @ 99 over the 1 @ 100 snapshot:
                // verified component -2.
                filledPrice: money(99),
                fee: money(0),
                timestamp: new Date(),
              })
            : Effect.succeed(null),
      };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
      const recoveries = await Effect.runPromise(
        rig.repo.listConfirmedCloseRecoveries!("ladder", "bybit", "TEST"),
      );
      const recoveryTrades = recoveries.flatMap(
        (r) =>
          (
            JSON.parse(r.payload) as {
              trades: Array<{ side: string; rungIndex: number }>;
            }
          ).trades,
      );
      const outcome = {
        result,
        sellSizes,
        buySizes,
        recoveryTrades,
        db: rig.db,
      };
      return outcome;
    };

    // Trigger at T2, same fetch: B stays modeled-open through T1
    // (no modeled stop close, no capital effect — the short
    // drawdown exit must NOT dispatch on T1), and on T2 the
    // proactive verified completion (-2, capital 98) books before
    // the still-held short evaluates its drawdown exit, which
    // dispatches exactly once with no B replacement sell.
    const future = await runScenario(true);
    expect(future.result.action).toBe("hold");
    expect(future.result.note).toContain("orig-A");
    expect(future.sellSizes).toEqual([]);
    expect(future.buySizes).toEqual(["2"]);
    expect(
      future.recoveryTrades.some(
        (t) => t.side === "short" && t.rungIndex === 1,
      ),
    ).toBe(true);
    expect(
      future.recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 2),
    ).toBe(true);
    future.db.close();

    // Due control: trigger on T1 applies the verified completion at
    // its trigger candle — the -2 loss breaches 0.5% and the short
    // drawdown close dispatches exactly once.
    const due = await runScenario(false);
    expect(due.sellSizes).toEqual([]);
    expect(due.buySizes).toEqual(["2"]);
    due.db.close();
  });

  it("books a losing max_hold completion without a pause, while a boundary stop still pauses (6322651496 #2)", async () => {
    // Completions must book the ORIGINAL order's reason + pause
    // eligibility persisted with the order: the writer-stamped
    // max_hold scenario (below) books max_hold with no pause; the
    // seeded boundary-stop control books stop through the
    // proactive path (no modeled close: the candle low 99.5 never
    // touches the 99 stop) and restores the configured pause. A
    // also carries the persisted fields so its checkpoint +
    // recovery-payload round-trips are asserted.
    const runScenario = async (
      reason: "max_hold" | "stop",
      pauseEligible: boolean,
    ) => {
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 101.5, 99.5, 100, 1),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 2,
          stopRatio: 1,
          targetRatio: 10,
          gridPauseAfterLossBars: 3,
          feePct: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        maxDrawdownPct: 0,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        forwardOnly: true,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      const partialLong = (
        rungIndex: number,
        orderId: string,
        entryOrderId: string,
        rungReason: "max_hold" | "stop",
        rungPauseEligible: boolean,
      ) => ({
        rungIndex,
        side: "long" as const,
        level: 100 - rungIndex + 1,
        step: 1,
        filled: true,
        entryPrice: 100,
        entryBar: 0,
        entryTimestamp: 0,
        filledQty: 2,
        filledQtyExact: "2",
        remainingQtyExact: "1",
        partialExitQtyExact: "1",
        partialExitComponentExact: "0",
        partialExitFeeExact: "0",
        partialCloseOrderId: orderId,
        partialCloseOrderQtyExact: "1",
        partialCloseOrderNotionalExact: "100",
        partialCloseOrderFeeExact: "0",
        partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
        partialCloseReason: rungReason,
        partialClosePauseEligible: rungPauseEligible,
        entryFillSource: "live" as const,
        entryOrderId,
        positionFraction: 0.5,
      });
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            partialLong(1, "orig-A", "seed-entry-A", "stop", true),
            partialLong(2, "orig-B", "seed-entry-B", reason, pauseEligible),
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-short-1",
              positionFraction: 0.5,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      // Checkpoint round-trip: the persisted fields survive load.
      const loaded = await Effect.runPromise(
        rig.repo.getLadderState("bybit", "TEST", "15m"),
      );
      const loadedB = loaded!.longRungs.find((r) => r.rungIndex === 2)!;
      const checkpoint = {
        reason: loadedB.partialCloseReason,
        pauseEligible: loadedB.partialClosePauseEligible,
      };
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        closePosition: (req) =>
          Effect.succeed({
            orderId: "unexpected-replacement",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(90),
            fee: money(0),
            timestamp: new Date(),
          }),
        getOrder: (req) =>
          req.orderId === "orig-B"
            ? Effect.succeed({
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(99),
                fee: money(0),
                timestamp: new Date(),
              })
            : Effect.succeed(null),
      };
      const runIteration = () =>
        Effect.runPromise(
          runLadderPaperTradingIteration(opts).pipe(
            Effect.provideService(PaperTradingRepository, rig.repo),
            Effect.provideService(MarketDataGateway, rig.gateway),
            Effect.provideService(RiskGuard, rig.riskGuard),
            Effect.provideService(FuturesExchangeAdapter, adapter),
          ),
        );
      const first = await runIteration();
      expect(first.action).toBe("hold");
      expect(first.bookingStatus).toBe("unbooked");
      expect(first.note).toContain("orig-A");
      const recoveries = await Effect.runPromise(
        rig.repo.listConfirmedCloseRecoveries!("ladder", "bybit", "TEST"),
      );
      const recoveryTrades = recoveries.flatMap(
        (r) =>
          (
            JSON.parse(r.payload) as {
              trades: Array<{
                side: string;
                rungIndex: number;
                exitReason: string;
                pauseEligible?: boolean;
              }>;
            }
          ).trades,
      );
      const bTrade = recoveryTrades.find(
        (t) => t.side === "long" && t.rungIndex === 2,
      )!;
      // Replay run: B's recovery row books; the pause it restores
      // (or not) is visible in the persisted counter, and A's rung
      // rides the recovery payload snapshot with fields intact.
      await runIteration();
      const replayed = await Effect.runPromise(
        rig.repo.getLadderState("bybit", "TEST", "15m"),
      );
      const replayedA = replayed!.longRungs.find((r) => r.rungIndex === 1);
      const outcome = {
        checkpoint,
        bTrade,
        paused: replayed!.paused,
        aReason: replayedA?.partialCloseReason,
        aPauseEligible: replayedA?.partialClosePauseEligible,
        db: rig.db,
      };
      return outcome;
    };

    // Writer scenario (review 6322993542 #4): a REAL modeled
    // max_hold exit receives a partial fill — the checkpoint
    // writer (ladderPartialFieldsAfterFill) must stamp max_hold +
    // pause-ineligible BEFORE the original order completes. Only
    // then does completing orig-close book max_hold with no pause.
    // (The seeded boundary-stop control below keeps runScenario.)
    const writerSeries = [
      candle(100, 100, 100, 100, 1),
      candle(100, 101, 98, 99, 2),
    ];
    const writerRig = await ladderLiveRig(writerSeries);
    const writerOpts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 0,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
        feePct: 0,
        maxHoldBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      maxDrawdownPct: 0,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(writerRig.repo.ensureTables());
    await Effect.runPromise(
      writerRig.repo.saveLadderState({
        ...freshLadderState(writerOpts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long" as const,
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: writerSeries[0]!.timestamp.getTime(),
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-B",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: writerSeries[0]!.timestamp,
        updatedAt: writerSeries[0]!.timestamp,
      }),
    );
    const writerSellSizes: string[] = [];
    const writerAdapter: FuturesExchangeAdapterService = {
      ...writerRig.adapter,
      closePosition: (req) => {
        if (req.side === "sell") writerSellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "writer-close-1",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          // First (only) sell: partial 1 of 2 @ 99.
          filledQty: money(1),
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) =>
        req.orderId === "writer-close-1"
          ? Effect.succeed({
              orderId: req.orderId,
              symbol: writerOpts.symbol,
              side: "sell" as const,
              status: "Filled",
              resting: false,
              filledQty: money(2),
              filledPrice: money(99),
              fee: money(0),
              timestamp: new Date(),
            })
          : Effect.succeed(null),
    };
    const runWriterIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(writerOpts).pipe(
          Effect.provideService(PaperTradingRepository, writerRig.repo),
          Effect.provideService(MarketDataGateway, writerRig.gateway),
          Effect.provideService(RiskGuard, writerRig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, writerAdapter),
        ),
      );
    const writerFirst = await runWriterIteration();
    expect(writerFirst.action).toBe("hold");
    expect(writerFirst.bookingStatus).toBe("unbooked");
    expect(writerSellSizes).toEqual(["2"]);
    // Reload the SQLite checkpoint the WRITER persisted.
    const writerLoaded = await Effect.runPromise(
      writerRig.repo.getLadderState("bybit", "TEST", "15m"),
    );
    const writerRung = writerLoaded!.longRungs.find((r) => r.rungIndex === 1)!;
    expect(writerRung.partialCloseOrderId).toBe("writer-close-1");
    expect(writerRung.partialCloseReason).toBe("max_hold");
    expect(writerRung.partialClosePauseEligible).toBe(false);
    // Completing the original order books it with NO replacement.
    await runWriterIteration();
    expect(writerSellSizes).toEqual(["2"]);
    const writerTrade = writerRig.db
      .query(
        "SELECT exit_reason AS r, pnl AS p FROM ladder_paper_trades WHERE rung_index = 1",
      )
      .get() as { r: string; p: number } | null;
    expect(writerTrade?.r).toBe("max_hold");
    expect(writerTrade?.p).toBeCloseTo(-2, 10);
    const writerState = await Effect.runPromise(
      writerRig.repo.getLadderState("bybit", "TEST", "15m"),
    );
    // Losing max-hold completion starts NO pause.
    expect(writerState!.paused).toBe(0);
    writerRig.db.close();

    const boundaryStop = await runScenario("stop", true);
    expect(boundaryStop.checkpoint).toEqual({
      reason: "stop",
      pauseEligible: true,
    });
    expect(boundaryStop.bTrade.exitReason).toBe("stop");
    expect(boundaryStop.bTrade.pauseEligible).toBe(true);
    // Losing boundary stop restores the full configured pause on
    // replay (no recovered bar is consumed against it here).
    expect(boundaryStop.paused).toBe(3);
    boundaryStop.db.close();

    // Synthetic-site control (review 6322651496 #2): with no
    // unresolved sibling there is no re-model/proactive path — the
    // standalone synthetic close (ladderCloseFromPartialRung) books
    // the completion. It must carry the same persisted reason +
    // pause eligibility: max_hold books max_hold with no pause,
    // the stop control books stop and pauses.
    const runSynthetic = async (
      reason: "max_hold" | "stop",
      pauseEligible: boolean,
    ) => {
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 101.5, 99.5, 100, 1),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 1,
          stopRatio: 1,
          targetRatio: 10,
          gridPauseAfterLossBars: 3,
          feePct: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        maxDrawdownPct: 0,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        forwardOnly: true,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 1,
              side: "long" as const,
              level: 99,
              step: 1,
              filled: true,
              entryPrice: 100,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              remainingQtyExact: "1",
              partialExitQtyExact: "1",
              partialExitComponentExact: "0",
              partialExitFeeExact: "0",
              partialCloseOrderId: "orig-B",
              partialCloseOrderQtyExact: "1",
              partialCloseOrderNotionalExact: "100",
              partialCloseOrderFeeExact: "0",
              partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
              partialCloseReason: reason,
              partialClosePauseEligible: pauseEligible,
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-B",
              positionFraction: 0.5,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      const sellSizes: string[] = [];
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        closePosition: (req) => {
          sellSizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "unexpected-replacement",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(90),
            fee: money(0),
            timestamp: new Date(),
          });
        },
        getOrder: (req) =>
          req.orderId === "orig-B"
            ? Effect.succeed({
                orderId: req.orderId,
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(2),
                filledPrice: money(99),
                fee: money(0),
                timestamp: new Date(),
              })
            : Effect.succeed(null),
      };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
      const trade = rig.db
        .query(
          "SELECT exit_reason AS r, pnl AS p FROM ladder_paper_trades WHERE rung_index = 1",
        )
        .get() as { r: string; p: number } | null;
      const state = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      const outcome = {
        result,
        sellSizes,
        trade,
        paused: state!.paused,
        db: rig.db,
      };
      return outcome;
    };
    const syntheticMaxHold = await runSynthetic("max_hold", false);
    expect(syntheticMaxHold.sellSizes).toEqual([]);
    expect(syntheticMaxHold.trade?.r).toBe("max_hold");
    expect(syntheticMaxHold.paused).toBe(0);
    syntheticMaxHold.db.close();
    const syntheticStop = await runSynthetic("stop", true);
    expect(syntheticStop.sellSizes).toEqual([]);
    expect(syntheticStop.trade?.r).toBe("stop");
    expect(syntheticStop.paused).toBeGreaterThan(0);
    syntheticStop.db.close();
  });

  it("books a no-replacement completion with the ORIGINAL stop reason and pause, not the retry candle's target (6322993542 #3)", async () => {
    // Phase 1: the combined boundary stop partially fills rung 2
    // (writer stamps stop + pause-eligible). Phase 2: rung 1 is
    // booked, the recalculated stop misses T1, and T2 touches
    // rung 2's TARGET — a modeled target close. The original
    // order completing the remainder must book as the original
    // stop with its loss pause, never as a pauseless target.
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 1,
        gridPauseAfterLossBars: 3,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long" as const,
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "long" as const,
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: null,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    let sellCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side !== "sell") {
          return rig.adapter.closePosition(req);
        }
        sellCalls += 1;
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: sellCalls === 1 ? "sibling-close-1" : "orig-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: sellCalls === 1 ? req.size : money(1),
          filledPrice: money(sellCalls === 1 ? 97 : 90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // Rung 2's original order filled its remainder after the
      // checkpoint: cumulative 2 @ 95 (delta 1 @ 100), terminal.
      getOrder: (req) =>
        req.orderId === "orig-close-2"
          ? Effect.succeed({
              orderId: req.orderId,
              symbol: opts.symbol,
              side: "sell" as const,
              status: "Filled",
              resting: false,
              filledQty: money(2),
              filledPrice: money(95),
              fee: money(0),
              timestamp: new Date(),
            })
          : Effect.succeed(null),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await runIteration();
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    expect(sellSizes).toEqual(["2", "2"]);
    const savedAfterPartial = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const partialRung2 = savedAfterPartial?.longRungs.find(
      (r) => r.rungIndex === 2,
    );
    // The writer stamped the boundary-stop metadata on phase 1.
    expect(partialRung2?.partialCloseOrderId).toBe("orig-close-2");
    expect(partialRung2?.partialCloseReason).toBe("stop");
    expect(partialRung2?.partialClosePauseEligible).toBe(true);
    // Retry candle touches rung 2's target (98 + 1*1 = 99).
    series.push(candle(99, 100, 98.5, 99.5, 2));
    await runIteration();
    // No replacement sell for the completed original order.
    expect(sellSizes).toEqual(["2", "2"]);
    const trade = rig.db
      .query(
        "SELECT exit_reason AS r, pnl AS p FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { r: string; p: number } | null;
    // ORIGINAL stop reason, not the retry's target.
    expect(trade?.r).toBe("stop");
    expect(trade?.p).toBeCloseTo(-6, 10);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // The original stop's loss pause is restored.
    expect(saved!.paused).toBeGreaterThan(0);
    rig.db.close();
  });

  it("keeps an incomplete outstanding-order snapshot pending instead of inventing a stop (6322993542 #2)", async () => {
    // The long rung's outstanding order has a trigger stamp but
    // NO partialCloseReason/partialClosePauseEligible (incomplete
    // snapshot — the writer always stamps both). It must stay
    // pending with NO lookup, NO synthetic stop booking and NO
    // replacement, while the independent short stop (a rung with
    // no outstanding order, valid without any stamp) dispatches.
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 103, 99.5, 100, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
        feePct: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      maxDrawdownPct: 0,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long" as const,
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "0",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-B",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "100",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short" as const,
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") buySizes.push(req.size.toString());
        else sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: req.side === "buy" ? "short-close-1" : "unexpected-sell",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(100),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("orig-B");
    expect(result.note).toContain("incomplete partial-close metadata");
    // Gated before any venue lookup; no invented-stop synthetic
    // booking and no replacement sell for the long rung.
    expect(lookups).toEqual([]);
    expect(sellSizes).toEqual([]);
    const longTrades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { n: number };
    expect(longTrades.n).toBe(0);
    // Independent short stop still dispatched exactly once.
    expect(buySizes).toEqual(["2"]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.partialCloseOrderId).toBe("orig-B");
    rig.db.close();
  });

  it("preserves a persisted kill-switch engagement in the mixed unretained case (6322651496 #3)", async () => {
    // Rung 1's modeled close partially fills and its checkpoint
    // save fails while the FIRST engage succeeds (engaged=1
    // persisted). That failure exits the dispatch loop, and the
    // failure flush then attempts rung 2's proven terminal
    // completion (standalone partial order reconciled up front)
    // through onConfirmedExit — its recovery insert fails with no
    // engagement attempted for it. The unretained map therefore
    // holds {part-close-1: engaged, orig-2: undefined}: the outer
    // handler must report ENGAGED with BOTH order ids. Review
    // 6322993542 #5: it now attempts ONE idempotent re-engage with
    // the combined reason (naming both orders) so the durable
    // restart reason is complete; the mock's second engage FAILS
    // here, which must still report ENGAGED (halt persisted) —
    // never a false ENGAGE FAILED (6322651496 #3).
    const series = [candle(100, 100, 100, 100, 0), candle(98, 98, 96.5, 97, 1)];
    const { rig, opts } = await seedTwoLongPartialRig(series, "2");
    // Rung 2 becomes a standalone partial rung whose original order
    // already proved its terminal completion in pre-sort resolution.
    const seeded = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...seeded!,
        longRungs: seeded!.longRungs.map((r) =>
          r.rungIndex === 2
            ? {
                ...r,
                remainingQtyExact: "1",
                partialExitQtyExact: "1",
                partialExitComponentExact: "-4",
                partialExitFeeExact: "0",
                partialCloseOrderId: "orig-2",
                partialCloseOrderQtyExact: "1",
                partialCloseOrderNotionalExact: "94",
                partialCloseOrderFeeExact: "0",
                partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
                partialCloseReason: "stop" as const,
                partialClosePauseEligible: true,
              }
            : r,
        ),
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side !== "sell") {
          return Effect.succeed({
            orderId: "short-close-other",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(100),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        // The only replacement sell is rung 1's close: a partial
        // fill (1 of 2) whose checkpoint cannot persist. Rung 2
        // completes from its carried delta — no sell for it.
        return Effect.succeed({
          orderId: "part-close-1",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) =>
        req.orderId === "orig-2"
          ? Effect.succeed({
              orderId: req.orderId,
              symbol: opts.symbol,
              side: "sell" as const,
              status: "Filled",
              resting: false,
              filledQty: money(2),
              filledPrice: money(95),
              fee: money(0),
              timestamp: new Date(),
            })
          : Effect.succeed(null),
    };
    const failingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(failingRepo, {
      saveLadderState: () =>
        Effect.fail(
          new PaperTradingRepositoryError("io boom (test injection)"),
        ),
      saveConfirmedCloseRecovery: (r: ConfirmedCloseRecovery) =>
        r.id.includes(":long:2:")
          ? Effect.fail(
              new PaperTradingRepositoryError(
                "term insert boom (test injection)",
              ),
            )
          : rig.repo.saveConfirmedCloseRecovery!(r),
    });
    const engageAttempts: string[] = [];
    const killSwitch = {
      engage: (reason: string) => {
        engageAttempts.push(reason);
        // The first engagement persisted; any later (reason-update)
        // attempt fails — it must not downgrade the report.
        return engageAttempts.length === 1
          ? Effect.void
          : Effect.fail({
              _tag: "KillSwitchError",
              reason: "reason update boom (test)",
            } as never);
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    // Both orders identified, engagement reported as persisted:
    // the checkpoint's engage plus ONE combined-reason re-engage
    // (which fails in this mock) — still ENGAGED, never the false
    // "restart may read disengaged" warning.
    expect(result.note).toContain("part-close-1");
    expect(result.note).toContain("orig-2");
    expect(result.note).toContain("KILL SWITCH ENGAGED:");
    expect(result.note).not.toContain("ENGAGE FAILED TO PERSIST");
    expect(result.note).not.toContain(
      "a restart may read the switch as disengaged",
    );
    expect(engageAttempts).toHaveLength(2);
    expect(engageAttempts[0]).toContain("part-close-1");
    expect(engageAttempts[1]).toContain("part-close-1");
    expect(engageAttempts[1]).toContain("orig-2");
    rig.db.close();
  });

  it("reconciles a retained order whose modeled close disappears in the entries-blocked re-model (6321197021 #2)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 102, 99.5, 100, 1),
      candle(100, 102, 95, 100, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // Short A: inconclusive lookup, no modeled close (high 102 <
    // boundary 103) — its unresolved result forces the re-model.
    // Long B: partially exited rung entered at 96 whose original
    // order filled the remainder. The armed long rung 2 at 98
    // fills on T2 (low 95) in the sourced model, lifting the stop
    // boundary to 98-2=96 so B's close IS modeled there; in the
    // entries-blocked re-model rung 2 never fills, the boundary is
    // 96-2=94, and B's modeled close disappears.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 96,
            step: 1,
            filled: true,
            entryPrice: 96,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-6",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-B",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-B",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-A",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-A",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const placeSizes: string[] = [];
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeSizes.push(`${req.side}:${req.size.toString()}`);
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-A",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "long-replacement",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: (req) => {
        lookups.push(req.orderId);
        if (req.orderId === "orig-A") return Effect.succeed(null);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const result = await runIteration();
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("orig-A");
    // No entry dispatched (re-model), no replacement for B (its
    // original order completed it), no short close for A.
    expect(placeSizes).toEqual([]);
    expect(sellSizes).toEqual([]);
    expect(buySizes).toEqual([]);
    // B was reconciled exactly once in the sourced pass and its
    // verified completion replayed as a synthetic close in the
    // re-model — never dropped with its disappeared modeled close.
    expect(lookups.filter((id) => id === "orig-A")).toEqual(["orig-A"]);
    expect(lookups.filter((id) => id === "orig-B")).toEqual(["orig-B"]);
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{ side: string; rungIndex: number }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "long" && t.rungIndex === 1),
    ).toBe(true);
    // Canonical state untouched by the hold: both rungs pending.
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rungB = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(rungB?.filled).toBe(true);
    expect(rungB?.remainingQtyExact).toBe("1");
    expect(rungB?.partialCloseOrderId).toBe("orig-B");
    // Replay books B's retained completion exactly once, with no
    // second B lookup and still no dispatch for A or any entry.
    const replay = await runIteration();
    expect(replay.bookingStatus).toBe("unbooked");
    expect(placeSizes).toEqual([]);
    expect(sellSizes).toEqual([]);
    expect(buySizes).toEqual([]);
    expect(lookups.filter((id) => id === "orig-B")).toEqual(["orig-B"]);
    const longTrades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .get() as { n: number };
    expect(longTrades.n).toBe(1);
    rig.db.close();
  });

  it("blocks a same-candle entry when pre-sort reconciliation finds the modeled long close pending (6321197021 #3)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 98, 100, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // Held long (entry 100, partial remainder 1) stops at 98 on T1
    // but its lookup is inconclusive. The armed short rung 2 at 102
    // fills on the same candle (high 104) in the sourced model and
    // its entry step sorts BEFORE the long close — without the
    // sweep-wide gate it would reach placeOrder before the pending
    // close is processed. The held short rung 1 stop (103) must
    // still execute.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "0",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-long-1",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "100",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const placeSizes: string[] = [];
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeSizes.push(`${req.side}:${req.size.toString()}`);
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "long-replacement",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      getOrder: () => Effect.succeed(null),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("no record");
    // The new short entry never reached the venue...
    expect(placeSizes).toEqual([]);
    expect(sellSizes).toEqual([]);
    // ...but the held short's stop still ran, rung 1 only.
    expect(buySizes).toEqual(["2"]);
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    const recoveryTrades = recoveries.flatMap(
      (r) =>
        (
          JSON.parse(r.payload) as {
            trades: Array<{ side: string; rungIndex: number }>;
          }
        ).trades,
    );
    expect(
      recoveryTrades.some((t) => t.side === "short" && t.rungIndex === 1),
    ).toBe(true);
    // Canonical state: long still pending, short rung 2 still armed.
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const longRung = saved?.longRungs.find((r) => r.rungIndex === 1);
    expect(longRung?.filled).toBe(true);
    expect(longRung?.partialCloseOrderId).toBe("orig-long-1");
    const shortRung2 = saved?.shortRungs.find((r) => r.rungIndex === 2);
    expect(shortRung2?.filled).toBe(false);
    rig.db.close();
  });

  it("submits zero new entries but still dispatches held exits after an unresolved lookup re-models the sweep entries-blocked (6320924732 #4)", async () => {
    // Fixture (review 6321197021 #4): T1 stays exit-only marked, T2
    // is UNMARKED with candle(98, 100, 98, 99, 2) — after the held
    // short stops on T1, T2's high touches the fresh short rung at
    // 98.98, so the ORIGINAL model can enter on T2 without the fix.
    // The control run proves that entry submits when no lookup is
    // unresolved; the unresolved run must submit zero entries.
    const runScenario = async (lookupMode: "unresolved" | "resolved") => {
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 104, 99.5, 100, 1),
        candle(98, 100, 98, 99, 2),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 2,
          stopRatio: 2,
          targetRatio: 10,
          gridPauseAfterLossBars: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
        forwardOnly: true,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      // A's outstanding lookup returns no record and the recalculated
      // long stop misses T1/T2. T1 (exit-only) stops the held short;
      // on the unmarked T2 the original model would seed and fill a
      // fresh short rung (98.98) — a new entry this sweep must never
      // reach the venue while A is unresolved.
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 2,
              side: "long",
              level: 98,
              step: 1,
              filled: true,
              entryPrice: 98,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              remainingQtyExact: "1",
              partialExitQtyExact: "1",
              partialExitComponentExact: "-8",
              partialExitFeeExact: "0",
              partialCloseOrderId: "orig-A",
              partialCloseOrderQtyExact: "1",
              partialCloseOrderNotionalExact: "90",
              partialCloseOrderFeeExact: "0",
              partialCloseTriggerTimestamp: series[1]!.timestamp.getTime(),
              partialCloseReason: "stop" as const,
              partialClosePauseEligible: true,
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-A",
              positionFraction: 0.5,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 2,
              filledQtyExact: "2",
              entryFillSource: "live" as const,
              entryOrderId: "seed-entry-short-1",
              positionFraction: 0.5,
            },
            {
              rungIndex: 2,
              side: "short",
              level: 102,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          exitOnlyCandles: [series[1]!.timestamp.getTime()],
          updatedAt: series[0]!.timestamp,
        }),
      );
      const placeSizes: string[] = [];
      const sellSizes: string[] = [];
      const buySizes: string[] = [];
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        placeOrder: (req) => {
          placeSizes.push(`${req.side}:${req.size.toString()}`);
          return rig.adapter.placeOrder(req);
        },
        closePosition: (req) => {
          if (req.side === "buy") {
            buySizes.push(req.size.toString());
            return Effect.succeed({
              orderId: "short-close-1",
              symbol: req.symbol,
              side: req.side,
              productType: req.productType,
              marginMode: req.marginMode,
              filledQty: req.size,
              filledPrice: money(103),
              fee: money(0),
              timestamp: new Date(),
            });
          }
          sellSizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "long-close-A",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(90),
            fee: money(0),
            timestamp: new Date(),
          });
        },
        // Unresolved: no record (inconclusive). Resolved control: a
        // terminal status proving zero additional fill past the
        // checkpoint snapshot (qty 1 @ 90), so nothing stays pending.
        getOrder: () =>
          lookupMode === "unresolved"
            ? Effect.succeed(null)
            : Effect.succeed({
                orderId: "orig-A",
                symbol: opts.symbol,
                side: "sell" as const,
                status: "Filled",
                resting: false,
                filledQty: money(1),
                filledPrice: money(90),
                fee: money(0),
                timestamp: new Date(),
              }),
      };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
      return { result, placeSizes, sellSizes, buySizes, db: rig.db };
    };
    const unresolved = await runScenario("unresolved");
    expect(unresolved.result.action).toBe("hold");
    expect(unresolved.result.bookingStatus).toBe("unbooked");
    expect(unresolved.result.note).toContain("orig-A");
    // Zero new entries submitted this sweep, even though the
    // original model would enter on the unmarked T2 candle...
    expect(unresolved.placeSizes).toEqual([]);
    expect(unresolved.sellSizes).toEqual([]);
    // ...but the held short exit dispatched — rung 1 only ("2"),
    // sized from the entries-blocked re-model where no short rung
    // ever opened (the original model would have bought back more).
    expect(unresolved.buySizes).toEqual(["2"]);
    unresolved.db.close();
    // Control: with the lookup resolved, the same T2 candle DOES
    // submit its fresh short entry — proving the fixture can enter
    // without the re-model gate.
    const control = await runScenario("resolved");
    // (Booking stays unbooked: A's rung still carries its partial
    // evidence until its cumulative close commits — the entry
    // submission below is the control proof, not the status.)
    expect(control.buySizes).toEqual(["2"]);
    expect(control.sellSizes).toEqual([]);
    expect(control.placeSizes.length).toBeGreaterThan(0);
    expect(control.placeSizes.every((s) => s.startsWith("sell:"))).toBe(true);
    control.db.close();
  });

  it("keeps an unstamped retained partial order pending instead of borrowing another order's marker candle (6320924732 #5)", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 99.5, 100, 1),
      candle(98, 98, 96.5, 97, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      forwardOnly: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    // Retained partial order with NO trigger timestamp (the
    // intermediate-format case): pending markers [T1, T2] exist,
    // but the rung must never borrow T1 — it stays pending for
    // reconciliation. The independent short stop on T1 still runs.
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            remainingQtyExact: "1",
            partialExitQtyExact: "1",
            partialExitComponentExact: "-8",
            partialExitFeeExact: "0",
            partialCloseOrderId: "orig-close-2",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            // Writer-stamped metadata present: only the trigger
            // stamp is missing, isolating that gate (6320924732 #5).
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-long-2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 2,
            filledQtyExact: "2",
            entryFillSource: "live" as const,
            entryOrderId: "seed-entry-short-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const sellSizes: string[] = [];
    const buySizes: string[] = [];
    const lookups: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        if (req.side === "buy") {
          buySizes.push(req.size.toString());
          return Effect.succeed({
            orderId: "short-close-1",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(103),
            fee: money(0),
            timestamp: new Date(),
          });
        }
        sellSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: "replacement-close-2",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        });
      },
      // Would prove a terminal completion — but standalone must
      // fail closed on the missing stamp BEFORE any lookup/use.
      getOrder: (req) => {
        lookups.push(req.orderId);
        return Effect.succeed({
          orderId: req.orderId,
          symbol: opts.symbol,
          side: "sell" as const,
          status: "Filled",
          resting: false,
          filledQty: money(2),
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.action).toBe("hold");
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("no valid trigger timestamp");
    expect(lookups).toEqual([]);
    expect(sellSizes).toEqual([]);
    // Independent held short exit still dispatched.
    expect(buySizes).toEqual(["2"]);
    const longTrades = rig.db
      .query(
        "SELECT COUNT(*) AS n FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 2",
      )
      .get() as { n: number };
    expect(longTrades.n).toBe(0);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung2 = saved?.longRungs.find((r) => r.rungIndex === 2);
    expect(rung2?.filled).toBe(true);
    expect(rung2?.partialCloseOrderId).toBe("orig-close-2");
    rig.db.close();
  });

  it("rejects a recovery rung whose partialCloseTriggerTimestamp is not a representable date, before replay installs it (6320924732 #6)", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const opts = baseOptions();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    // Quantities add up (10 = 6 + 4) and the order snapshot is
    // complete — the ONLY malformed field is the trigger stamp:
    // 8640000000000001 is finite and positive but one millisecond
    // past the maximum valid Date, so it can never serialize.
    const payload = JSON.stringify({
      kind: "ladder-close",
      state: {
        exchange: opts.exchange,
        symbol: opts.symbol,
        timeframe: opts.timeframe,
        initialCapital: 100,
        capital: "99",
        peakCapital: "100",
        totalWins: 0,
        totalLosses: 1,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 1,
            entryTimestamp: 900000,
            filledQty: 10,
            filledQtyExact: "10",
            remainingQtyExact: "6",
            partialExitQtyExact: "4",
            partialExitComponentExact: "-5",
            partialExitFeeExact: "0.1",
            partialCloseOrderId: "orig-close-1",
            partialCloseOrderQtyExact: "1",
            partialCloseOrderNotionalExact: "90",
            partialCloseOrderFeeExact: "0",
            partialCloseTriggerTimestamp: 8640000000000001,
            partialCloseReason: "stop" as const,
            partialClosePauseEligible: true,
          },
        ],
        shortRungs: [],
        longBase: 100,
        shortBase: 0,
        paused: 0,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        rungs: 2,
        targetRatio: 1,
        onlyWithTrend: false,
        chopGateAdxThreshold: 0,
        maxHoldBars: 0,
        lastTimestamp: "1970-01-01T00:30:00.000Z",
        updatedAt: "1970-01-01T00:30:00.000Z",
      },
      trades: [
        {
          id: "ladder-trade:bad-trigger",
          exchange: opts.exchange,
          symbol: opts.symbol,
          timeframe: opts.timeframe,
          side: "long",
          rungIndex: 1,
          entryPrice: "99",
          exitPrice: "98",
          capitalBefore: "100",
          capitalAfter: "99",
          pnl: "-1",
          pnlPct: "-1",
          exitReason: "stop",
          openedAt: "1970-01-01T00:15:00.000Z",
          closedAt: "1970-01-01T00:30:00.000Z",
        },
      ],
      breakerPnl: "-1",
      notificationId: "ladder:bad-trigger",
    });
    await Effect.runPromise(
      repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:bad-trigger",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload,
        createdAt: new Date().toISOString(),
      }),
    );
    const engaged: string[] = [];
    const killSwitch = {
      engage: (reason: string) => {
        engaged.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(engaged.length > 0),
      getReason: () => Effect.succeed(engaged[0] ?? ""),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );
    // Rejected fail-closed BEFORE replay: row retained, nothing
    // booked, and no toISOString() throw from an Invalid Date.
    expect(result.note).toContain("unparseable");
    expect(result.bookingStatus).toBe("unbooked");
    expect(engaged).toHaveLength(1);
    expect(
      await Effect.runPromise(
        repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
      ),
    ).toHaveLength(1);
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    db.close();
  });

  it("rejects a recovery rung whose partial quantities do not add up to the held quantity (6319523445 #4)", async () => {
    const db = new Database(":memory:");
    const repo = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repo.ensureTables());
    const opts = baseOptions();
    const gateway = {
      fetchTick: () => Effect.fail({ reason: "n" } as never),
      fetchOHLCV: () => Effect.succeed(oscillatorSeries() as Candle[]),
      fetchOrderBook: () => Effect.fail({ reason: "n" } as never),
      fetchSymbols: () => Effect.fail({ reason: "n" } as never),
      fetchDemoSymbols: () => Effect.fail({ reason: "n" } as never),
      fetch24hrVolumes: () => Effect.succeed({}),
      fetchFundingRates: () => Effect.succeed([]),
    };
    // filledQtyExact 10, remaining 6, partialExit 7: 6 + 7 != 10.
    // Replay must reject fail-closed, never preserve the quantities.
    const payload = JSON.stringify({
      kind: "ladder-close",
      state: {
        exchange: opts.exchange,
        symbol: opts.symbol,
        timeframe: opts.timeframe,
        initialCapital: 100,
        capital: "99",
        peakCapital: "100",
        totalWins: 0,
        totalLosses: 1,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 1,
            entryTimestamp: 900000,
            filledQty: 10,
            filledQtyExact: "10",
            remainingQtyExact: "6",
            partialExitQtyExact: "7",
            partialExitComponentExact: "-5",
            partialExitFeeExact: "0.1",
          },
        ],
        shortRungs: [],
        longBase: 100,
        shortBase: 0,
        paused: 0,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        rungs: 2,
        targetRatio: 1,
        onlyWithTrend: false,
        chopGateAdxThreshold: 0,
        maxHoldBars: 0,
        lastTimestamp: "1970-01-01T00:30:00.000Z",
        updatedAt: "1970-01-01T00:30:00.000Z",
      },
      trades: [
        {
          id: "ladder-trade:bad-qty",
          exchange: opts.exchange,
          symbol: opts.symbol,
          timeframe: opts.timeframe,
          side: "long",
          rungIndex: 1,
          entryPrice: "99",
          exitPrice: "98",
          capitalBefore: "100",
          capitalAfter: "99",
          pnl: "-1",
          pnlPct: "-1",
          exitReason: "stop",
          openedAt: "1970-01-01T00:15:00.000Z",
          closedAt: "1970-01-01T00:30:00.000Z",
        },
      ],
      breakerPnl: "-1",
      notificationId: "ladder:bad-qty",
    });
    await Effect.runPromise(
      repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:bad-qty",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload,
        createdAt: new Date().toISOString(),
      }),
    );
    const engaged: string[] = [];
    const killSwitch = {
      engage: (reason: string) => {
        engaged.push(reason);
        return Effect.void;
      },
      disengage: () => Effect.void,
      isEngaged: () => Effect.succeed(engaged.length > 0),
      getReason: () => Effect.succeed(engaged[0] ?? ""),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(KillSwitch, killSwitch),
      ),
    );
    expect(result.note).toContain("unparseable");
    expect(result.bookingStatus).toBe("unbooked");
    expect(engaged).toHaveLength(1);
    expect(
      await Effect.runPromise(
        repo.listConfirmedCloseRecoveries("ladder", opts.exchange, opts.symbol),
      ),
    ).toHaveLength(1);
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    db.close();
  });

  it("threads the partial checkpoint's kill-switch outcome instead of engaging twice (6319523445 #6)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const failingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(failingRepo, {
      saveLadderState: () =>
        Effect.fail(
          new PaperTradingRepositoryError("io boom (test injection)"),
        ),
    });
    const killSwitch = rig.recordKillSwitch();
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "orig-close-1",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
        Effect.provideService(KillSwitch, killSwitch.service),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    // saveLadderStateWithRetry engaged once with the order id; the
    // outer handler must report that outcome, not engage again.
    expect(killSwitch.engaged).toHaveLength(1);
    expect(killSwitch.engaged[0]).toContain("orig-close-1");
    expect(result.note).toContain("KILL SWITCH ENGAGED");
    expect(result.note).toContain("orig-close-1");
    rig.db.close();
  });

  it("reports no-switch accurately when a partial checkpoint cannot persist (6319523445 #6)", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 80, 85, 1)];
    const { rig, opts } = await seedHeldLongPartialRig(series);
    const failingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(failingRepo, {
      saveLadderState: () =>
        Effect.fail(
          new PaperTradingRepositoryError("io boom (test injection)"),
        ),
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "orig-close-1",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: money(1),
          filledPrice: money(90),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, failingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    expect(result.note).toContain("NO KILL SWITCH INSTALLED");
    expect(result.note).not.toContain("KILL SWITCH ENGAGED:");
    expect(result.note).toContain("orig-close-1");
    rig.db.close();
  });

  // Review 6315959838 #2 (superseding 6315562428 #7's same-batch
  // expectation): capture-only rung1 confirms at T2, where the
  // combined stop (97) is already crossed by T2's low (96.5), T3
  // then crosses the OLD rung2-only boundary (96). Pre-fix dispatch
  // sent rung2's stale T3 stop in the same batch and only later
  // re-evaluated T2 for the revived rung alone. Post-fix dispatch
  // DEFERS at the revived confirmation: iteration 1 sends only the
  // T1 short close + the T2 entry; iteration 2 re-models T2 first
  // (both longs stop at 97), and T3 stays eligible afterwards
  // (fresh seed, fills, and its own stop — all after T2 settled).
  it("settles the revived fill candle before dispatching later candles", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
      candle(99, 99, 95, 98, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-construct",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-construct",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-construct-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(96)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    // Iteration 1 deferred at the revived T2 confirmation: ONLY the
    // T1 short close was sent (recovery-retained, unbooked) — the
    // modeled T3 rung2 stop was NOT dispatched against the stale
    // pre-revival boundary. The checkpoint holds rung1 (revived,
    // T2 lifetime) beside the untouched held rung2, cursor pre-batch,
    // T2 exit-only pending from checkpoint time.
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(1);
    const booked1 = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(booked1).toEqual([]);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung1 = saved1?.longRungs.find((r) => r.rungIndex === 1);
    const rung2 = saved1?.longRungs.find((r) => r.rungIndex === 2);
    expect(rung1?.filled).toBe(true);
    expect(rung1?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    expect(rung2?.filled).toBe(true);
    expect(rung2?.entryOrderId).toBe("seed-held-long-construct");
    expect(saved1?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(saved1?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    // Iteration 2 settles T2 first: BOTH longs stop at the combined
    // 97 boundary on T2 (not rung2 alone at 96 on T3). T3 stays
    // eligible as a normal candle afterwards: it re-seeds, and its
    // modeled fills are suppressed by the T2 stop's booked-loss
    // pause (1 bar) — the rungs restore armed, never sent.
    await runIteration();
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(3);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved2?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(
      false,
    );
    expect(saved2?.longRungs.find((r) => r.rungIndex === 2)?.filled).toBe(
      false,
    );
    expect(saved2?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    expect(saved2?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6314609318 #2: with the pause disabled, a T1 stop confirms a
  // $3 loss (3% of the $100 open) BEFORE the T2 entry's guard reads —
  // the guard must fold the retained-but-unbooked close into today's
  // PnL/count (exact Decimal, its own UTC day) and deny T2, while the
  // held short's T3 stop still executes after the denial.
  it("applies an earlier confirmed close to the next entry's daily-loss guard", async () => {
    // Review 6314892115 #7: fixture day and the engine's "today" are
    // pinned to ONE fixed instant — a fixture captured just before
    // UTC midnight must not split from the engine clock mid-test.
    const dayStart = new Date("2026-01-02T00:00:00.000Z");
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 99, 97.9, 98, 2),
      at(98, 104, 98, 101, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 3,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-guard",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-guard",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const guardChecks: Array<{
      dailyRealizedPnl: number;
      tradesTodayCount: number;
    }> = [];
    const capturingGuard: RiskGuardService = {
      check: (context) => {
        guardChecks.push({
          dailyRealizedPnl: context.dailyRealizedPnl,
          tradesTodayCount: context.tradesTodayCount,
        });
        return context.dailyRealizedPnl <= -2
          ? Effect.fail(
              new RiskError("pre-trade risk check failed", [
                "daily loss limit reached",
              ]),
            )
          : Effect.void;
      },
    };
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-guard-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "sell" ? money(99) : (req.price ?? money(102)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    let result;
    setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
    try {
      result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, capturingGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    // The one entry check (T2) saw the retained $3 loss and one trade.
    expect(guardChecks).toHaveLength(1);
    expect(guardChecks[0]?.dailyRealizedPnl).toBeCloseTo(-3, 10);
    expect(guardChecks[0]?.tradesTodayCount).toBe(1);
    expect(placeAttempts).toBe(0);
    // Held exits executed around the denial: T1 long stop booked, and
    // the held short's T3 stop still executed after the guard denial.
    expect(closeCalls).toBe(2);
    expect(result.closedThisIteration).toBe(2);
    const trades = rig.db
      .query(
        "SELECT side, rung_index, pnl_decimal FROM ladder_paper_trades ORDER BY rowid",
      )
      .all() as Array<{
      side: string;
      rung_index: number;
      pnl_decimal: string;
    }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "long:1",
      "short:1",
    ]);
    expect(Number(trades[0]?.pnl_decimal)).toBeCloseTo(-3, 10);
    rig.db.close();
  });

  // Review 6314892115 #7 (separate case): a pending close booked on
  // the PREVIOUS UTC day must not count toward today's guard when the
  // clock has crossed midnight — the same fixed-clock setup as above,
  // with the stop candle on Jan 2 and the entry candle on Jan 3.
  it("excludes a previous day's pending close from today's guard after midnight", async () => {
    const base = new Date("2026-01-02T23:00:00.000Z").getTime();
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(base + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 99, 99, 99, 2),
      at(99, 99, 99, 99, 3),
      at(99, 99, 97.9, 98, 4),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 3,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-midnight",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-midnight",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const guardDaily: number[] = [];
    const capturingGuard: RiskGuardService = {
      check: (context) => {
        guardDaily.push(context.dailyRealizedPnl);
        return context.dailyRealizedPnl <= -2
          ? Effect.fail(
              new RiskError("pre-trade risk check failed", [
                "daily loss limit reached",
              ]),
            )
          : Effect.void;
      },
    };
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-midnight-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    setSystemTime(new Date("2026-01-03T00:10:00.000Z"));
    try {
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, capturingGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    // The Jan 2 pending loss is excluded from Jan 3's guard: the entry
    // saw a clean day and was admitted.
    expect(guardDaily).toHaveLength(1);
    expect(guardDaily[0]).toBeCloseTo(0, 10);
    expect(placeAttempts).toBe(1);
    rig.db.close();
  });

  // Review 6315562428 #3: yesterday's CONFIRMED (unbooked) PnL must
  // ride into today's opening. Catch-up batch, booked cash 100: a
  // -20 stop confirms pre-midnight (Jan 2, retained pending), a
  // -1.70 stop confirms today (Jan 3), then a new entry is checked.
  // Today's opening is 80, so at 2% the -1.70 loss breaches and the
  // entry is rejected. Pre-fix the executor passed booked 100 and
  // the repository subtracted only BOOKED today PnL (zero), opening
  // at 100 and admitting the entry.
  it("carries a previous day's confirmed pending loss into today's opening", async () => {
    const base = new Date("2026-01-02T23:00:00.000Z").getTime();
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(base + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 100, 99, 99, 2),
      at(99, 100, 99, 99, 3),
      at(99, 100, 99, 99, 4),
      at(100, 103, 99, 100, 5),
      at(99, 99, 97.9, 98, 6),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 20,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-priorday",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 1.7,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-priorday",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const guardChecks: Array<{ daily: string; opening: string }> = [];
    const capturingGuard: RiskGuardService = {
      check: (context) => {
        const daily = context.dailyRealizedPnlDecimal;
        const opening = context.startOfDayCapitalDecimal;
        guardChecks.push({
          daily: daily?.toString() ?? String(context.dailyRealizedPnl),
          opening: opening?.toString() ?? String(context.startOfDayCapital),
        });
        return daily !== undefined &&
          opening !== undefined &&
          daily.lessThan(opening.times(-0.02))
          ? Effect.fail(
              new RiskError("pre-trade risk check failed", [
                "daily loss limit reached",
              ]),
            )
          : Effect.void;
      },
    };
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-priorday-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Long stop (sell) at 99: -20 on qty 20. Short stop (buy)
          // at 102: -1.70 on qty 1.7.
          filledPrice: req.side === "sell" ? money(99) : money(102),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    setSystemTime(new Date("2026-01-03T00:31:00.000Z"));
    try {
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, capturingGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    // One entry check: today's loss side counts only today (-1.70),
    // but the opening already carries yesterday's confirmed -20.
    expect(guardChecks).toHaveLength(1);
    expect(guardChecks[0]?.opening).toBe("80");
    expect(Number(guardChecks[0]?.daily)).toBeCloseTo(-1.7, 10);
    expect(placeAttempts).toBe(0);
    const trades = rig.db
      .query(
        "SELECT side, rung_index, pnl_decimal FROM ladder_paper_trades ORDER BY rowid",
      )
      .all() as Array<{
      side: string;
      rung_index: number;
      pnl_decimal: string;
    }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "long:1",
      "short:1",
    ]);
    expect(Number(trades[0]?.pnl_decimal)).toBeCloseTo(-20, 10);
    expect(Number(trades[1]?.pnl_decimal)).toBeCloseTo(-1.7, 10);
    rig.db.close();
  });

  // Review 6314892115 #9: pending daily PnL reaches the guard in exact
  // Decimal. A pending loss of 1.999999996 against a stored opening
  // balance of 100 is BELOW the inclusive 2% limit and must not
  // reject (the number mirror rounds it to exactly 2); an exact loss
  // of 2 still blocks.
  it("passes pending daily PnL to the guard in Decimal without rounding", async () => {
    const runCase = async (heldQty: number) => {
      const dayStart = new Date("2026-01-02T00:00:00.000Z");
      const at = (
        o: number,
        h: number,
        l: number,
        c: number,
        i: number,
      ): CandleLike => ({
        timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
        open: o,
        high: h,
        low: l,
        close: c,
        volume: 1000,
      });
      const series = [
        at(100, 100, 100, 100, 0),
        at(100, 100, 98, 99, 1),
        at(99, 99, 97.9, 98, 2),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({
          rungs: 1,
          stopRatio: 1,
          targetRatio: 10,
          gridPauseAfterLossBars: 0,
        }),
        isLive: true,
        maxPositionPct: 50,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
      };
      await Effect.runPromise(rig.repo.ensureTables());
      // Anchor today at exactly 100 with a zero-PnL booked trade.
      await Effect.runPromise(
        rig.repo.recordLadderClose(
          freshLadderState(opts),
          [
            {
              id: "ladder:anchor-decimal",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "long",
              rungIndex: 9,
              entryPrice: money(100),
              exitPrice: money(100),
              capitalBefore: money(100),
              capitalAfter: money(100),
              pnl: money(0),
              pnlPct: money(0),
              exitReason: "target",
              openedAt: dayStart,
              closedAt: new Date(dayStart.getTime() + 15 * 60 * 1000),
            },
          ],
          money(0),
          "ladder:anchor-decimal",
          undefined,
          money(100),
          "ladder:bybit:TEST:15m",
        ),
      );
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 1,
              side: "long",
              level: 99,
              step: 1,
              filled: true,
              entryPrice: 100,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: heldQty,
              entryFillSource: "live" as const,
              entryOrderId: "seed-held-long-decimal",
              positionFraction: 0.5,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: true,
              entryPrice: 101,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 0.1,
              entryFillSource: "live" as const,
              entryOrderId: "seed-held-short-decimal",
              positionFraction: 0.5,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      let placeAttempts = 0;
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        placeOrder: (req) => {
          placeAttempts += 1;
          return rig.adapter.placeOrder(req);
        },
        closePosition: (req) =>
          Effect.succeed({
            orderId: "venue-decimal-stop",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: money(99),
            fee: money(0),
            timestamp: new Date(),
          }),
      };
      setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
      try {
        await Effect.runPromise(
          runLadderPaperTradingIteration(opts).pipe(
            Effect.provideService(PaperTradingRepository, rig.repo),
            Effect.provideService(MarketDataGateway, rig.gateway),
            Effect.provideService(RiskGuard, rig.riskGuard),
            Effect.provideService(FuturesExchangeAdapter, adapter),
          ),
        );
      } finally {
        setSystemTime();
      }
      rig.db.close();
      return placeAttempts;
    };
    expect(await runCase(1.999999996)).toBe(1);
    expect(await runCase(2)).toBe(0);
  });

  // Review 6315242773 #7: with NO stored day anchor, the first
  // pending loss of the day must compare against the day OPENING
  // (100), not the post-model balance. Modeled T1 stop already took
  // w.capital to ~98.01; the venue confirms -1.99. At the rig's 2%
  // daily limit the T2 entry passes against 100 (threshold 2) but
  // was rejected against the modeled balance (threshold ~1.96) when
  // the executor fell back to w.capital. No anchor trade is booked
  // here on purpose.
  it("compares the first pending loss against day opening when no anchor exists", async () => {
    const dayStart = new Date("2026-01-02T00:00:00.000Z");
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 99, 97.9, 98, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 1.99,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-opening",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-opening",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-opening-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
    try {
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    // The T1 stop booked exactly -1.99 and the T2 entry was admitted.
    const booked = rig.db
      .query("SELECT pnl_decimal FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ pnl_decimal: string }>;
    expect(booked).toHaveLength(1);
    expect(Number(booked[0]!.pnl_decimal)).toBeCloseTo(-1.99, 10);
    expect(placeAttempts).toBe(1);
    rig.db.close();
  });

  // Review 6315562428 #6: with NO scalar combined baseline but an
  // accepted DATED (byDate) opening, the entry check must use the
  // dated value — not the member-cash fallback. Dated opening 1000,
  // member (snapshot) cash 100, no stored anchor, pending loss -12
  // today: at the rig's 2% limit the entry passes against 1000
  // (threshold 20) and was rejected against the 100 fallback
  // (threshold 2). The dated value is already today's opening, so
  // it is used directly (no second booked-PnL subtraction).
  it("uses the dated byDate opening when no scalar baseline is present", async () => {
    const dayStart = new Date("2026-01-02T00:00:00.000Z");
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 99, 97.9, 98, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      combinedDailyBaselineByDate: new Map([["2026-01-02", money(1000)]]),
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 12,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-dated",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-dated",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-dated-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
    try {
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    // T1 stop booked -12; the T2 entry admitted against the dated
    // 1000 opening (2% = 20), not the 100 member-cash fallback.
    const booked = rig.db
      .query("SELECT pnl_decimal FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ pnl_decimal: string }>;
    expect(booked).toHaveLength(1);
    expect(Number(booked[0]!.pnl_decimal)).toBeCloseTo(-12, 10);
    expect(placeAttempts).toBe(1);
    rig.db.close();
  });

  // Reviews 6314892115 #6 + 6315242773 #5, as reshaped by review
  // 6315959838 #2: T1 held-short stop modeled loss but venue BOOKED
  // profit (+0.75 with funding) -> the T2 long candidate (same side
  // as held long rung2, so capture-only) REVIVES and fills at the
  // venue. Dispatch DEFERS at that confirmation: the modeled T4
  // stop (both longs at the stale rung2-only boundary) and the T6
  // entries must NOT send in iteration 1 — they were modeled without
  // the revived rung. Iteration 2 replays the T1 recovery, settles
  // T2 exit-only, then models T3+ fresh: T4 stops BOTH longs at the
  // combined boundary, and the T6 long entry's risk guard observes
  // the exact pending chain (booked T1 + dispatch-settled T4 pnls)
  // — pinned below against the final booked pnl_decimal sum, so any
  // chain drift (an excluded/unsettled modeled PnL leaking into a
  // settled close's funding or the guard) fails. The test also pins
  // 6315242773 #4 (the checkpointed revived rung carries T2's OWN
  // timestamp) and #6 (T2 exit-only persisted at checkpoint time,
  // cursor still pre-batch after iteration 1).
  it("keeps the pending capital chain free of excluded close PnL", async () => {
    const dayStart = new Date("2026-01-02T00:00:00.000Z");
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 104, 100, 103, 1),
      at(100, 100, 98.5, 99, 2),
      at(100, 100, 98.5, 99, 3),
      at(99, 99, 95, 96, 4),
      at(100, 100, 100, 100, 5),
      // T6 modeled long fills (rung1 superseded by the revived slot,
      // rung2 submitted): rung2's entry guard is the downstream
      // consumer of the pending chain corrected at T4.
      at(100, 100, 97.5, 99, 6),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
        fundingRatePct8h: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: dayStart.getTime() - 8 * 60 * 60 * 1000,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-excluded-chain",
            positionFraction: 1,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: dayStart.getTime() - 8 * 60 * 60 * 1000,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-excluded-chain",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const guardPnlDecimals: string[] = [];
    const capturingGuard: RiskGuardService = {
      check: (context) => {
        guardPnlDecimals.push(
          context.dailyRealizedPnlDecimal?.toString() ??
            String(context.dailyRealizedPnl),
        );
        return Effect.void;
      },
    };
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-excluded-chain-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Short close (buy) fills at 100: booked +0.5 price profit
          // (+0.25 funding) despite the modeled loss at 103. Long
          // closes fill at the modeled exit price.
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, capturingGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
    let result2: Awaited<ReturnType<typeof runIteration>>;
    try {
      const result1 = await runIteration();
      // Iteration 1 DEFERRED at the revived T2 confirmation (review
      // 6315959838 #2): nothing booked yet (the T1 short close is
      // recovery-retained), only the revived entry was submitted,
      // and only the T1 close was sent — the modeled T4 stop and T6
      // entries never dispatched against the stale model.
      expect(result1.closedThisIteration).toBe(0);
      expect(result1.bookingStatus).toBe("unbooked");
      expect(placeAttempts).toBe(1);
      expect(closeCalls).toBe(1);
      expect(guardPnlDecimals).toHaveLength(1);
      expect(Number(guardPnlDecimals[0])).toBeCloseTo(0.75, 10);
      const bookedAfter1 = rig.db
        .query(
          "SELECT side, rung_index, pnl_decimal FROM ladder_paper_trades ORDER BY rowid",
        )
        .all() as Array<{
        side: string;
        rung_index: number;
        pnl_decimal: string;
      }>;
      expect(bookedAfter1).toEqual([]);
      const saved1 = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      // #4: the checkpointed rung1 carries the REVIVED T2 lifetime
      // and order — never a later modeled fill's timestamp.
      const rung1 = saved1?.longRungs.find((r) => r.rungIndex === 1);
      expect(rung1?.filled).toBe(true);
      expect(rung1?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
      expect(rung1?.entryOrderId).toBeTruthy();
      expect(rung1?.entryOrderId).not.toBe("seed-held-long-excluded-chain");
      // #2/#6: cursor still pre-batch; ONLY the fill candle is
      // exit-only pending (persisted at checkpoint time) — later
      // candles were never consumed, so they stay eligible.
      expect(saved1?.lastTimestamp?.getTime()).toBe(
        series[0]!.timestamp.getTime(),
      );
      expect(saved1?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
      result2 = await runIteration();
    } finally {
      setSystemTime();
    }
    // Iteration 2: replay books the T1 short, T2 settles exit-only
    // (no exit — low 98.5 above the combined 97 stop), T3+ model
    // fresh against the revived rung1: T4 stops BOTH longs at 97.
    // The T6 entry's guard observed booked+pending chain exactly the
    // final booked pnl sum (short + both T4 longs).
    expect(result2.closedThisIteration).toBe(2);
    // T6's low (97.5) fills both seeded rungs (99 and 98).
    expect(placeAttempts).toBe(3);
    expect(closeCalls).toBe(3);
    expect(guardPnlDecimals).toHaveLength(3);
    const bookedAll = rig.db
      .query(
        "SELECT side, rung_index, pnl_decimal FROM ladder_paper_trades ORDER BY rowid",
      )
      .all() as Array<{
      side: string;
      rung_index: number;
      pnl_decimal: string;
    }>;
    expect(bookedAll.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    expect(Number(bookedAll[0]!.pnl_decimal)).toBeCloseTo(0.75, 10);
    const bookedSum = bookedAll.reduce(
      (sum, t) => sum + Number(t.pnl_decimal),
      0,
    );
    // Both T6 entry guards (rung1, then rung2) read the same chain:
    // booked T1 + the dispatch-settled T4 pnls — exactly the final
    // booked sum, with no modeled PnL leaking into it.
    expect(Number(guardPnlDecimals[1])).toBeCloseTo(bookedSum, 6);
    expect(Number(guardPnlDecimals[2])).toBeCloseTo(bookedSum, 6);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved2?.lastTimestamp?.getTime()).toBe(
      series[6]!.timestamp.getTime(),
    );
    expect(saved2?.exitOnlyCandles).toBeUndefined();
    // T6 filled long rung1 normally after the T4 settlement.
    const rung1After = saved2?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung1After?.filled).toBe(true);
    expect(rung1After?.entryTimestamp).toBe(series[6]!.timestamp.getTime());
    rig.db.close();
  });

  // Review 6316236166 (major): the revived entry checkpoint carries
  // its FILL candle's geometry, not the final modeled state's. Long
  // base 100 / step 1 (default stop 93): the T2 revived fill at 99
  // must checkpoint base 100 / step 1 even though the same modeled
  // batch stops the old long on T3, burns the pause on T4, and seeds
  // a fresh ladder at 107 on T5 (step 1.07, default boundary 99.51).
  // With final-state geometry the next iteration would evaluate T2
  // (low 98.5) against the 99.51 boundary and close both longs a
  // candle early; correctly, they stop on T3 (low 92 < 93) and the
  // 107 geometry applies only from T5.
  it("checkpoints a revived entry with its fill candle's geometry, not the final modeled state's", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 98.5, 99, 2),
      candle(107, 107, 92, 95, 3),
      candle(99, 99, 99, 99, 4),
      candle(107, 107, 105.9, 106.5, 5),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-fillgeometry",
            positionFraction: 0.25,
          },
        ],
        // Default short boundary = 96 + 1 * (2 rungs + 5 grids) = 103,
        // touched by T1's high of 104.
        shortBase: 96,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 97,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-fillgeometry",
            positionFraction: 0.5,
          },
          {
            // Level 115 (not 105): T3's high of 107 must not fill
            // this armed rung in iteration 2's fresh model.
            rungIndex: 2,
            side: "short",
            level: 115,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-fillgeometry-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(93)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    // Iteration 1 deferred at the T2 confirmation: only the revived
    // entry was submitted, and its checkpoint still carries T2's
    // base/step — not T5's modeled 107 / 1.07.
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(1);
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1!.longBase).toBe(100);
    const revived = saved1!.longRungs.find((r) => r.rungIndex === 1)!;
    expect(revived.filled).toBe(true);
    expect(revived.level).toBe(99);
    expect(revived.step).toBe(1);
    expect(revived.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    expect(saved1!.longRungs.find((r) => r.rungIndex === 2)!.entryOrderId).toBe(
      "seed-held-long-fillgeometry",
    );
    expect(saved1!.lastTimestamp!.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(saved1!.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    // Iteration 2: T2 evaluates against base 100 / step 1 (boundary
    // 93) — low 98.5 closes nothing; both longs stop on T3 instead.
    await runIteration();
    expect(placeAttempts).toBe(2);
    expect(closeCalls).toBe(3);
    const trades = rig.db
      .query(
        "SELECT side, rung_index, closed_at FROM ladder_paper_trades ORDER BY rowid",
      )
      .all() as Array<{
      side: string;
      rung_index: number;
      closed_at: string;
    }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    expect(new Date(trades[0]!.closed_at).getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    expect(new Date(trades[1]!.closed_at).getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    expect(new Date(trades[2]!.closed_at).getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    // T5's geometry applies from T5: fresh seed at 107, step 1.07.
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved2!.longBase).toBe(107);
    const fresh = saved2!.longRungs.find((r) => r.rungIndex === 1)!;
    expect(fresh.filled).toBe(true);
    expect(fresh.level).toBeCloseTo(105.93, 10);
    expect(fresh.step).toBeCloseTo(1.07, 10);
    expect(fresh.entryTimestamp).toBe(series[5]!.timestamp.getTime());
    expect(saved2!.lastTimestamp!.getTime()).toBe(
      series[5]!.timestamp.getTime(),
    );
    expect(saved2!.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6314609318 #3/#8: T1 and T2 exits confirm before a T3 entry.
  // Each recovery write must be the snapshot as of ITS OWN trade's
  // booked prefix (one write per close, no refresh rewriting earlier
  // payloads after the later exit/entry): replaying the first payload
  // alone removes only the T1 rung and applies only its PnL.
  it("keeps each recovery snapshot at its own trade prefix with one write per close", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 98, 99, 1),
      candle(100, 104, 100, 103, 2),
      candle(100, 100, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, stopRatio: 1, targetRatio: 10 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-prefix-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-prefix-short",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let recoveryWrites = 0;
    const capturedPayloads: string[] = [];
    const countingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(countingRepo, {
      saveConfirmedCloseRecovery: (recovery: ConfirmedCloseRecovery) => {
        recoveryWrites += 1;
        capturedPayloads.push(recovery.payload);
        return rig.repo.saveConfirmedCloseRecovery!(recovery);
      },
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-prefix-close-${req.side}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(99),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, countingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.closedThisIteration).toBe(2);
    // Exactly one recovery write per confirmed close — the T3 entry
    // confirm (and its bracket callback) rewrites nothing.
    expect(recoveryWrites).toBe(2);
    expect(capturedPayloads).toHaveLength(2);
    const parsePayload = (payload: string) =>
      JSON.parse(payload) as {
        state: {
          capital: string;
          longRungs: Array<{ rungIndex: number; filled: boolean }>;
          shortRungs: Array<{ rungIndex: number; filled: boolean }>;
        };
        trades: Array<{ side: string; pnl: string }>;
      };
    const first = parsePayload(capturedPayloads[0]!);
    const second = parsePayload(capturedPayloads[1]!);
    // T1 payload = its own prefix only: long booked (-0.5 -> 99.5),
    // short rung still open, T2's exit not yet accounted.
    expect(first.trades.map((t) => t.side)).toEqual(["long"]);
    expect(Number(first.state.capital)).toBeCloseTo(99.5, 10);
    expect(
      first.state.longRungs.find((r) => r.rungIndex === 1)?.filled,
    ).not.toBe(true);
    expect(first.state.shortRungs.find((r) => r.rungIndex === 1)?.filled).toBe(
      true,
    );
    // T2 payload carries its prefix (both exits booked: 99).
    expect(second.trades.map((t) => t.side)).toEqual(["short"]);
    expect(Number(second.state.capital)).toBeCloseTo(99, 10);
    expect(
      second.state.shortRungs.find((r) => r.rungIndex === 1)?.filled,
    ).not.toBe(true);
    rig.db.close();
  });

  // Review 6314609318 #8 (measured): 100 fill/stop cycles in one
  // catch-up batch must produce O(n) recovery writes (one per close),
  // not the O(n^2) refresh rewriting every earlier exit on each entry.
  it("writes recovery payloads O(n) over 100 entry/close cycles, not O(n^2)", async () => {
    const series: CandleLike[] = [candle(100, 100, 100, 100, 0)];
    for (let cycle = 0; cycle < 100; cycle++) {
      series.push(candle(100, 100, 98.9, 99, 2 * cycle + 1));
      series.push(candle(99, 99, 97.5, 98, 2 * cycle + 2));
    }
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, stopRatio: 1, targetRatio: 10 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    let recoveryWrites = 0;
    const countingRepo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(countingRepo, {
      saveConfirmedCloseRecovery: (recovery: ConfirmedCloseRecovery) => {
        recoveryWrites += 1;
        return rig.repo.saveConfirmedCloseRecovery!(recovery);
      },
    });
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, countingRepo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, rig.adapter),
      ),
    );
    expect(result.closedThisIteration).toBe(100);
    expect(recoveryWrites).toBe(100);
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(100);
    rig.db.close();
  });

  // Review 6313160180 #3: catch-up over TWO candles — T1 fills+stops a
  // short in the model (starting the loss pause) while the held long
  // stays open; T2 touches only the long's stop. The short entry is
  // guard-denied live, so its modeled pause must not skip T2: paused
  // bars evaluate exits (entries blocked), the long stop executes and
  // books, and no short trade exists.
  it("does not let a denied entry's modeled pause skip the next candle's held-rung stop", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 108, 104, 100, 1),
      candle(105, 106, 102, 103, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        gridPauseAfterLossBars: 3,
        targetRatio: 10,
        stopRatio: 2,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 105,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 105,
            step: 1,
            filled: true,
            entryPrice: 105,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-stop2",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const limitGuard = makeRiskGuard({
      liveTradingEnabled: true,
      maxPositionSizePct: 100,
      maxDailyLossPct: 100,
      maxDrawdownPct: 100,
      minCapital: 0,
      maxTradesPerDay: 0,
      maxLeverage: 10,
      allowedProductTypes: ["USDT-FUTURES"],
    });
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-held-long-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(103),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, limitGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Exactly one venue close: the held long's T2 stop. The denied
    // short's modeled stop never reaches the venue.
    expect(closeCalls).toBe(1);
    expect(result.closedThisIteration).toBe(1);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((x) => `${x.side}:${x.rung_index}`)).toEqual(["long:1"]);
    rig.db.close();
  });

  // Review 6312860851 #2: a DEFINITE entry rejection (insufficient
  // margin from the adapter guard, before submission) suppresses the
  // entry but must not abort the bar — the held long's stop on the same
  // candle executes and books. An AMBIGUOUS submission failure (fill
  // status unknown) keeps the rollback: no exit is sent, the cursor
  // stays pre-candle.
  it("executes held-rung exits after a definite entry rejection but rolls back an ambiguous one", async () => {
    const scenario = async (rejectError: ExchangeError) => {
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 102, 92, 99, 1),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({ rungs: 2 }),
        isLive: true,
        maxPositionPct: 50,
        productType: "USDT-FUTURES",
        marginMode: "isolated",
      };
      await Effect.runPromise(rig.repo.ensureTables());
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 1,
              side: "long",
              level: 99,
              step: 1,
              filled: true,
              entryPrice: 99,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 0.1,
              entryFillSource: "live" as const,
              entryOrderId: "seed-held-long-stop",
              positionFraction: 0.5,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
            {
              rungIndex: 2,
              side: "short",
              level: 102,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      let placeAttempts = 0;
      let closeCalls = 0;
      const adapter: FuturesExchangeAdapterService = {
        ...rig.adapter,
        placeOrder: () => {
          placeAttempts += 1;
          return Effect.fail(rejectError);
        },
        closePosition: (req) => {
          closeCalls += 1;
          return Effect.succeed({
            orderId: "venue-held-stop",
            symbol: req.symbol,
            side: req.side,
            productType: req.productType,
            marginMode: req.marginMode,
            filledQty: req.size,
            filledPrice: req.price ?? money(93),
            fee: money(0),
            timestamp: new Date(),
          });
        },
      };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
      const retained = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      const trades = rig.db
        .query("SELECT side, rung_index FROM ladder_paper_trades")
        .all() as Array<{ side: string; rung_index: number }>;
      rig.db.close();
      return { result, retained, trades, placeAttempts, closeCalls, series };
    };

    // Definite rejection: the adapter's STRUCTURED kind proves no
    // order executed — entry attempted once, held stop still books.
    const definite = await scenario(
      definitePreSubmissionRejection(
        "futures guard rejected: insufficient USDT margin: available 1, required ~50 for TEST",
      ),
    );
    expect(definite.placeAttempts).toBe(1);
    expect(definite.closeCalls).toBe(1);
    expect(definite.result.closedThisIteration).toBe(1);
    expect(definite.trades.map((x) => `${x.side}:${x.rung_index}`)).toEqual([
      "long:1",
    ]);
    expect(definite.retained?.lastTimestamp?.getTime()).toBe(
      definite.series[1]!.timestamp.getTime(),
    );

    // Ambiguous submission: rollback — no exit sent, cursor pre-candle.
    const ambiguous = await scenario(
      new ExchangeError("network timeout; fill status unknown"),
    );
    // Review 6313160180 #1: post-ack status-lookup text containing
    // "invalid" WITHOUT the structured kind must NOT classify as a
    // definite rejection — the order may have filled, so the bar
    // rolls back instead of restoring the rung as unfilled.
    const lookupFailure = await scenario(
      new ExchangeError(
        "Bybit API 400 on /v5/order/realtime: invalid order status lookup failed",
      ),
    );
    expect(lookupFailure.closeCalls).toBe(0);
    expect(lookupFailure.result.action).toBe("hold");
    expect(lookupFailure.retained?.lastTimestamp?.getTime()).toBe(
      lookupFailure.series[0]!.timestamp.getTime(),
    );
    expect(ambiguous.placeAttempts).toBe(1);
    expect(ambiguous.closeCalls).toBe(0);
    expect(ambiguous.result.action).toBe("hold");
    // The rolled-back snapshot (cursor pre-candle) committed.
    expect(ambiguous.result.bookingStatus).toBe("booked");
    expect(ambiguous.trades).toHaveLength(0);
    expect(ambiguous.retained?.lastTimestamp?.getTime()).toBe(
      ambiguous.series[0]!.timestamp.getTime(),
    );
  });

  // Review 6312368739 #2: catch-up batch — bar 1 fills a short (bracket
  // fails, entry loop breaks) and stops the OLD long:1; bar 2 seeds and
  // fills a NEW long:1 that is never sent. The new long's unsent key
  // must not suppress the OLD long's venue exit by side+index collision.
  it("does not suppress an existing rung exit for a later same-index unsent fill", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 102, 92, 99, 1),
      candle(100, 100.5, 98.9, 99.5, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-old-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let longCloseCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      setTradingStop: (req) =>
        req.side === "short"
          ? Effect.fail(new ExchangeError("short bracket boom (test)"))
          : rig.adapter.setTradingStop !== undefined
            ? rig.adapter.setTradingStop(req)
            : Effect.void,
      closePosition: (req) => {
        if (req.side === "sell") longCloseCalls += 1;
        return Effect.succeed({
          orderId: "venue-old-long-close",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // The old long's venue exit executed despite the unsent new long:1.
    expect(longCloseCalls).toBeGreaterThanOrEqual(1);
    const trades = rig.db
      .query(
        "SELECT id, exit_order_id FROM ladder_paper_trades WHERE side = 'long' AND rung_index = 1",
      )
      .all() as Array<{ id: string; exit_order_id: string }>;
    expect(trades).toHaveLength(1);
    expect(trades[0]?.exit_order_id).toBe("venue-old-long-close");
    void result;
    rig.db.close();
  });

  // Review 6312860851 #4, redesigned by 6314609318 #3/#6/#8: a catch-up
  // batch stops the OLD long:1 on bar 1 and CONFIRMS a NEW long:1 entry
  // on bar 2 (same slot, new lifetime). The old exit's recovery payload
  // now keeps its OWN booked prefix (written at the T1 close, before
  // the replacement existed — no later refresh rewrites it), and the
  // replacement survives in the T2 entry CHECKPOINT. Replay merges the
  // retained exit onto that checkpoint by rung lifetime instead of
  // replacing it wholesale, so the new venue position is never lost
  // (asserted end-to-end in the replay-preserves-checkpoint test).
  it("preserves a replacement rung across the old rung's exit recovery (payload prefix + entry checkpoint)", async () => {
    // Idle T3 after the T2 replacement entry (review 6313160180 #5):
    // the graft must stamp the replacement with its CONFIRMED T2 fill
    // time, not the batch-final T3 — otherwise max-hold runs a candle
    // late after replay installs the snapshot.
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 102, 92, 99, 1),
      candle(100, 100.5, 98.9, 99.5, 2),
      candle(100, 100, 100, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-old-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        // Old long stop (sell) confirms; the later short target (buy)
        // does not — the run stops with the old exit recovery-persisted.
        if (req.side === "buy") return Effect.succeed(null);
        return Effect.succeed({
          orderId: "venue-old-long-close",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.bookingStatus).toBe("unbooked");
    const payloadRow = rig.db
      .query("SELECT payload FROM confirmed_close_recovery LIMIT 1")
      .get() as { payload: string } | null;
    expect(payloadRow).not.toBeNull();
    const payload = JSON.parse(payloadRow!.payload) as {
      state: {
        longRungs: Array<{
          rungIndex: number;
          filled: boolean;
          entryTimestamp: number;
          entryOrderId?: string;
        }>;
      };
    };
    const payloadReplacement = payload.state.longRungs.find(
      (r) => r.rungIndex === 1,
    );
    // Per-trade prefix (6314609318 #3): the T1 payload books ONLY the
    // old exit — the old rung is gone and the not-yet-filled
    // replacement is not claimed by it.
    expect(payloadReplacement?.entryOrderId).not.toBe("seed-old-long-1");
    // The replacement survives in the confirmed-entry checkpoint
    // (canonical state): filled, stamped with bar 2 and its own order.
    const checkpoint = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const replacement = checkpoint?.longRungs.find((r) => r.rungIndex === 1);
    expect(replacement?.filled).toBe(true);
    expect(replacement?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    expect(replacement?.entryOrderId).not.toBe("seed-old-long-1");
    rig.db.close();
  });

  // Review 6312368739 #3: a confirmed recovery/normal booking uses
  // VENUE economics only — (95-99) x 0.5 = -2 exactly — never the
  // modeled close PnL (modeled fees/liquidation cap) carried in.
  it("books confirmed closes from venue fill economics only", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-venue-pnl",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-close-pnl",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.closedThisIteration).toBe(1);
    const row = rig.db
      .query(
        "SELECT pnl_decimal, capital_after_decimal FROM ladder_paper_trades WHERE id = ?",
      )
      .get("ladder-trade:bybit:TEST:15m:long:1:0:900000") as {
      pnl_decimal: string;
      capital_after_decimal: string;
    };
    expect(row.pnl_decimal).toBe("-2");
    expect(row.capital_after_decimal).toBe("98");
    expect(result.capital).toBe(98);
    rig.db.close();
  });

  // Review 6312860851 #10: funding on the SECOND confirmed close sizes
  // off the CONFIRMED capital chain, not the modeled balance. Rung 1
  // restates 100 → 99.575 confirmed (modeled ≈98.4); rung 2's funding
  // must charge on 99.575 (0.02489375), not on the modeled ~98.4.
  it("sizes funding from the confirmed capital chain on later closes", async () => {
    // Entry at candle 320, stop candle 353: 33 bars × 15m = 8h15m held
    // → exactly 1 funding interval at close.
    const series = [
      candle(100, 100, 100, 100, 320),
      candle(100, 100, 92, 99, 353),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, fundingRatePct8h: 0.1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    const entryTs = series[0]!.timestamp.getTime();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: entryTs,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-funding-1",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: entryTs,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-funding-2",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: `venue-funding-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(result.closedThisIteration).toBe(2);
    const rung2 = rig.db
      .query(
        "SELECT capital_before_decimal, pnl_decimal FROM ladder_paper_trades WHERE rung_index = 2",
      )
      .get() as { capital_before_decimal: string; pnl_decimal: string };
    // Confirmed chain: 100 − 0.4 (rung1 venue PnL) − 0.025 (rung1
    // funding on 100) = 99.575; rung2 funding on 99.575 =
    // 99.575 × 0.25 × 0.1% = 0.02489375, so pnl2 = −0.3 − 0.02489375.
    expect(rung2.capital_before_decimal).toBe("99.575");
    expect(rung2.pnl_decimal).toBe("-0.32489375");
    rig.db.close();
  });

  // Reviews 6312368739 #4/#5: a short filled AND stopped on the same
  // candle — the confirmed-entry checkpoint (written before the close
  // is sent) must carry the ORIGINAL step (1, not fill-derived 1.01)
  // and the entry-time positionFraction, even though the post-bar
  // model already removed the rung.
  it("persists original step and entry-time fraction in the entry checkpoint when the model already closed the rung", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 108, 100, 101, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: () => Effect.succeed(null),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    // Entry retained in the checkpoint; close unconfirmed this run.
    expect(result.note).toContain("retained in persisted state");
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung = retained?.shortRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.step).toBe(1);
    expect(rung?.positionFraction).toBe(0.5);
    expect(retained?.shortBase).toBe(100);
    rig.db.close();
  });

  // Reviews 6312368739 #6/#7: after replay books the first of two
  // stops, the exit-only restriction PERSISTS in state across an OHLCV
  // failure; a no-fill retry of the remaining stop keeps the cursor
  // pre-candle (never "no new candle"); entries stay blocked until
  // the recovered candle commits, then the marker clears.
  it("persists exit-only across OHLCV failure and keeps a no-fill retry eligible", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, gridPauseAfterLossBars: 3 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-2",
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let failCloses = true;
    let closeCalls = 0;
    let placedOrders = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        if (failCloses && closeCalls >= 2) return Effect.succeed(null);
        return Effect.succeed({
          orderId: `stub-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(95),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const failingGateway = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.fail({ reason: "ohlcv boom (test)" } as never),
    };
    const run = (gateway: typeof rig.gateway = rig.gateway) =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.result,
        ),
      );
    // Run 1: rung 1 confirms (recovery-persisted), rung 2 no-fills.
    const first = await run();
    expect(first._tag).toBe("Success");
    if (first._tag === "Success") {
      expect(first.success.bookingStatus).toBe("unbooked");
    }
    // Run 2: replay books rung 1, then OHLCV fails — the iteration
    // errors, but the exit-only marker must already be persisted.
    const second = await run(failingGateway);
    expect(second._tag).toBe("Failure");
    const afterReplay = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(afterReplay?.exitOnlyCandles).toEqual([
      series[1]!.timestamp.getTime(),
    ]);
    expect(afterReplay?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    const bookedAfterReplay = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(bookedAfterReplay).toBe(1);
    // Run 3: same candle (now also touching the short level) — exit-only
    // via the PERSISTED marker (no recovery rows left), rung 2 no-fills
    // again: no entry placed, cursor stays pre-candle.
    series[1] = candle(100, 102, 92, 99, 1);
    const placedBefore = placedOrders;
    const third = await run();
    expect(third._tag).toBe("Success");
    if (third._tag === "Success") {
      expect(third.success.note).not.toBe("no new candle");
      expect(third.success.note).toContain("rolled back");
    }
    expect(placedOrders).toBe(placedBefore);
    const afterRetry = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(afterRetry?.exitOnlyCandles).toEqual([
      series[1]!.timestamp.getTime(),
    ]);
    expect(afterRetry?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    // Run 4: venue recovers — rung 2 books exit-only, marker clears.
    failCloses = false;
    const fourth = await run();
    expect(fourth._tag).toBe("Success");
    expect(placedOrders).toBe(placedBefore);
    const finalTrades = rig.db
      .query(
        "SELECT side, rung_index FROM ladder_paper_trades ORDER BY rung_index",
      )
      .all() as Array<{ side: string; rung_index: number }>;
    expect(finalTrades.map((x) => `${x.side}:${x.rung_index}`)).toEqual([
      "long:1",
      "long:2",
    ]);
    const finalState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(finalState?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6312860851 #5: forward-only first run — two rungs fill and
  // stop on T1, only the first close confirms. Replay books it and
  // leaves the cursor null with the T1 restriction persisted. The next
  // fetch contains T1 and an idle T2: processing must start at T1 (the
  // pending recovered candle), NOT at the newest candle — pre-fix the
  // forward-only rule started at T2, did not touch the stop, and the
  // commit cleared the marker while advancing past the lost rung.
  it("retries a retained stop on the recovered candle before the newest-candle rule", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      forwardOnly: true,
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    let failSecondClose = true;
    let closeCalls = 0;
    let placedOrders = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placedOrders += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) => {
        closeCalls += 1;
        if (failSecondClose && closeCalls >= 2) return Effect.succeed(null);
        return Effect.succeed({
          orderId: `stub-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
          Effect.result,
        ),
      );
    // Run 1: both rungs fill+stop on the only (newest) candle; rung 1
    // confirms, rung 2 does not.
    const first = await run();
    expect(first._tag).toBe("Success");
    if (first._tag === "Success") {
      expect(first.success.bookingStatus).toBe("unbooked");
    }
    expect(placedOrders).toBeGreaterThan(0);
    // Run 2: replay books rung 1 (cursor stays null, T1 restricted);
    // the fetch now also contains an idle T2 that never touches the
    // stop. The retained rung-2 stop must still execute from T1.
    series.push(candle(100, 100, 100, 100, 2));
    failSecondClose = false;
    const placedBefore = placedOrders;
    const second = await run();
    expect(second._tag).toBe("Success");
    // Exit-only on T1 and no fills on the idle T2: no new venue entries.
    expect(placedOrders).toBe(placedBefore);
    const trades = rig.db
      .query(
        "SELECT side, rung_index FROM ladder_paper_trades ORDER BY rung_index",
      )
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((x) => `${x.side}:${x.rung_index}`)).toEqual([
      "long:1",
      "long:2",
    ]);
    const finalState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(finalState?.lastTimestamp?.getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    expect(finalState?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6313160180 #2: a retained exit-only candle T1 that falls
  // OUTSIDE the latest fetched window must be fetched by a targeted
  // window (startTime at T1 minus warmup) instead of holding forever.
  // The default fetch returns only the newest two candles; the
  // targeted fetch returns the window covering T1, its stop executes,
  // and the marker clears with the cursor committed past it.
  it("fetches a retained candle outside the latest window by targeted startTime", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 92, 99, 1),
      candle(100, 100, 100, 100, 2),
      candle(100, 100, 100, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-retained-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [series[1]!.timestamp.getTime()],
        updatedAt: series[0]!.timestamp,
      }),
    );
    // The fixture honors the requested bounds with BYBIT end-cursor
    // semantics (review 6313499252 #4 + nitpick): a targeted request
    // returns only candles at/before its cursor, newest `limit` —
    // a cursor that excludes T1 must leave marker and cursor intact.
    let targetedFetches = 0;
    let targetedCursorMs: number | undefined;
    let excludeTargeted = true;
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: (
        _exchange: string,
        _symbol: string,
        _timeframe: string,
        limit: number,
        startTime?: Date,
      ) => {
        if (startTime !== undefined) {
          targetedFetches += 1;
          targetedCursorMs = startTime.getTime();
        }
        if (startTime === undefined) {
          return Effect.succeed(series.slice(2) as Candle[]);
        }
        if (excludeTargeted) {
          return Effect.succeed(series.slice(2) as Candle[]);
        }
        return Effect.succeed(
          series
            .filter((c) => c.timestamp.getTime() <= startTime.getTime())
            .slice(-limit) as Candle[],
        );
      },
    };
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-retained-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    // A targeted response that EXCLUDES T1 leaves the marker and the
    // cursor exactly as saved (hold stands, no close attempted).
    const held = await runIteration();
    expect(targetedFetches).toBe(1);
    expect(closeCalls).toBe(0);
    expect(held.closedThisIteration).toBe(0);
    const heldState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(heldState?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(heldState?.exitOnlyCandles).toEqual([
      series[1]!.timestamp.getTime(),
    ]);
    // Review 6313965046 #1: paging back from the latest window merges
    // the gap, so the targeted fetch supplies T1 through the latest
    // candle (T3); its stop executes and the commit reaches T3.
    excludeTargeted = false;
    const result = await runIteration();
    expect(targetedFetches).toBe(2);
    expect(targetedCursorMs).toBe(
      series[3]!.timestamp.getTime() + 15 * 60 * 1000,
    );
    expect(closeCalls).toBe(1);
    expect(result.closedThisIteration).toBe(1);
    const finalState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(finalState?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    expect(finalState?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6313499252 #5: with markers at T1 and T2, responses
  // containing T1+T3 but not T2 (in ANY window) must commit ONLY the
  // processed prefix (cursor T1) — advancing to T3 would strand the
  // T2 marker behind the cursor and its stop would never retry.
  // When T2 later arrives, its exit-only stop executes.
  it("does not advance the cursor past a missing exit-only candle", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 100, 100, 1),
      candle(100, 100, 92, 99, 2),
      candle(100, 100, 100, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      maxPositionPct: 50,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-missing-marker-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[2]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    let gapResponse = true;
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: (
        _exchange: string,
        _symbol: string,
        _timeframe: string,
        _limit: number,
        startTime?: Date,
      ) =>
        Effect.succeed(
          (gapResponse
            ? startTime === undefined
              ? [series[3]!]
              : [series[1]!, series[3]!]
            : series) as Candle[],
        ),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, gateway),
        ),
      );
    const first = await runIteration();
    expect(first.closedThisIteration).toBe(0);
    const afterGap = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(afterGap?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    expect(afterGap?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    expect(afterGap?.longRungs[0]?.filled).toBe(true);
    // T2 arrives: its exit-only stop finally executes and commits.
    gapResponse = false;
    const second = await runIteration();
    expect(second.closedThisIteration).toBe(1);
    const afterStop = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(afterStop?.lastTimestamp?.getTime()).toBe(
      series[3]!.timestamp.getTime(),
    );
    expect(afterStop?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6313965046 #1 (+ 6314283780 nit): retained T1 with the
  // latest window >1000 bars later — paging back from the latest
  // window must merge the whole gap so a stop touched only at T5
  // evaluates before the cursor passes it (the old T1-ending page
  // replaced the window and the next iteration jumped straight ahead).
  // The span exceeds the 1000-bar page cap, so the FIRST targeted
  // page is full (1000 bars) yet still excludes T1: recovery MUST
  // issue a second request with an earlier cursor — a one-request
  // regression leaves T1 unfetched, the hold stands, and no stop books.
  it("pages back from the latest Bybit window to fill the gap after a retained candle", async () => {
    const series: CandleLike[] = [];
    for (let i = 0; i < 1005; i++) {
      series.push(
        i === 5 ? candle(100, 100, 92, 99, i) : candle(100, 100, 100, 100, i),
      );
    }
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, targetRatio: 10 }),
      maxPositionPct: 50,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-gap-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [series[1]!.timestamp.getTime()],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const retainedTs = series[1]!.timestamp.getTime();
    const targetedPages: {
      cursorMs: number;
      count: number;
      hasRetained: boolean;
    }[] = [];
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: (
        _exchange: string,
        _symbol: string,
        _timeframe: string,
        limit: number,
        startTime?: Date,
      ) => {
        if (startTime === undefined) {
          return Effect.succeed(series.slice(-2) as Candle[]);
        }
        const page = series
          .filter((c) => c.timestamp.getTime() <= startTime.getTime())
          .slice(-limit);
        targetedPages.push({
          cursorMs: startTime.getTime(),
          count: page.length,
          hasRetained: page.some((c) => c.timestamp.getTime() === retainedTs),
        });
        return Effect.succeed(page as Candle[]);
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, gateway),
      ),
    );
    // Exactly two historical pages: the first is FULL (1000 bars, the
    // page cap) but ends after T1, so paging must continue with the
    // earlier cursor (oldest merged bar) to recover T1.
    expect(targetedPages).toHaveLength(2);
    expect(targetedPages[0]).toEqual({
      cursorMs: series[1004]!.timestamp.getTime() + 15 * 60 * 1000,
      count: 1000,
      hasRetained: false,
    });
    expect(targetedPages[1]!.cursorMs).toBe(series[5]!.timestamp.getTime());
    expect(targetedPages[1]!.cursorMs).toBeLessThan(targetedPages[0]!.cursorMs);
    expect(targetedPages[1]!.hasRetained).toBe(true);
    // The T5-only stop executed (one booked long stop) and the
    // cursor committed contiguously through the latest bar.
    expect(result.closedThisIteration).toBe(1);
    const trades = rig.db
      .query("SELECT side, exit_reason FROM ladder_paper_trades")
      .all() as Array<{ side: string; exit_reason: string }>;
    expect(trades).toEqual([{ side: "long", exit_reason: "stop" }]);
    const finalState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(finalState?.lastTimestamp?.getTime()).toBe(
      series[1004]!.timestamp.getTime(),
    );
    expect(finalState?.exitOnlyCandles).toBeUndefined();
    rig.db.close();
  });

  // Review 6313965046 #2: markers at T1+T3 with fetched T1,T2,T4 (T3
  // missing) — an ambiguous entry failure at T2 with no modeled
  // close rolls back to the PRE-ITERATION cursor, never T4, so the
  // T3 marker stays eligible next iteration.
  it("does not advance the rollback cursor past a missing exit-only candle", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 100, 100, 1),
      candle(100, 102, 100.5, 101, 2),
      candle(100, 100, 100, 100, 3),
      candle(100, 100, 100, 100, 4),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, targetRatio: 10 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-rollback-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 102,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [
          series[1]!.timestamp.getTime(),
          series[3]!.timestamp.getTime(),
        ],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () =>
        Effect.succeed([series[1]!, series[2]!, series[4]!] as Candle[]),
    };
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: () => {
        placeAttempts += 1;
        return Effect.fail(
          new ExchangeError("network timeout; fill status unknown"),
        );
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-rollback-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(0);
    expect(result.action).toBe("hold");
    expect(result.note).toContain("rolled back");
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Pre-iteration cursor (T0), never T4 — and both markers,
    // including the missing T3, remain eligible.
    expect(retained?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(retained?.exitOnlyCandles).toEqual([
      series[1]!.timestamp.getTime(),
      series[3]!.timestamp.getTime(),
    ]);
    expect(retained?.shortRungs[0]?.filled).toBe(false);
    rig.db.close();
  });

  // Review 6314283780 #1: retained T1 held-long stop + T5 new short
  // signal in ONE widened batch — the T1 close must execute (and
  // checkpoint) BEFORE the T5 entry is submitted, so the T5
  // ambiguous lookup failure cannot strand the T1 exit unsent. The
  // close is sent in iteration 1 and BOOKED by recovery replay in
  // iteration 2 (the entry fails ambiguously again there), with no
  // second venue close.
  it("executes a retained candle's stop before a later candle's ambiguous entry", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 92, 99, 1),
      candle(100, 100, 100, 100, 2),
      candle(100, 100, 100, 100, 3),
      candle(100, 100, 100, 100, 4),
      candle(100, 102, 100, 101, 5),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, stopRatio: 2, targetRatio: 10 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-t1-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [series[1]!.timestamp.getTime()],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const calls: string[] = [];
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: () => {
        calls.push("place");
        return Effect.fail(
          new ExchangeError("network timeout; fill status unknown"),
        );
      },
      closePosition: (req) => {
        calls.push("close");
        return Effect.succeed({
          orderId: "venue-t1-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(97),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const run = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    const first = await run();
    // T1 close reached the venue BEFORE the T5 entry attempt, and
    // its confirmed fill is checkpointed in recovery (unbooked hold).
    expect(calls).toEqual(["close", "place"]);
    expect(first.action).toBe("hold");
    expect(first.bookingStatus).toBe("unbooked");
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(recoveries).toHaveLength(1);
    expect(
      (
        rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    // Retry: recovery replay books the T1 stop locally; the T5 entry
    // is attempted again (still ambiguous) and the venue close is
    // NOT re-sent.
    await run();
    expect(calls).toEqual(["close", "place", "place"]);
    const trades = rig.db
      .query("SELECT side, exit_reason FROM ladder_paper_trades")
      .all() as Array<{ side: string; exit_reason: string }>;
    expect(trades).toEqual([{ side: "long", exit_reason: "stop" }]);
    rig.db.close();
  });

  // Review 6314283780 #3 + 6314609318 nitpick: ONLY marker T1, cursor
  // T0 — the first fetch omits T1 (returns T4), the targeted fetch
  // supplies T1+T2 with T4 still beyond the T3 gap, and the contiguous
  // cut ends the window at T2 (processedThrough == last == T2, ALL
  // markers evaluated). An ambiguous entry failure at T2 (no modeled
  // closes) must roll back to the PRE-ITERATION cursor T0, not T2:
  // only the fetch-level truncation verdict (fetchTruncated) keeps the
  // cursor back here — dropping it from windowTruncated fails this
  // test, because the missing-marker guard alone cannot save it.
  it("keeps the rollback cursor at the pre-iteration cursor when only the fetch cut truncates the window", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 100, 100, 1),
      candle(100, 102, 100.5, 101, 2),
      candle(100, 100, 100, 100, 3),
      candle(100, 100, 100, 100, 4),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1, stopRatio: 2, targetRatio: 10 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [series[1]!.timestamp.getTime()],
        updatedAt: series[0]!.timestamp,
      }),
    );
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: (
        _exchange: string,
        _symbol: string,
        _timeframe: string,
        _limit: number,
        startTime?: Date,
      ) =>
        Effect.succeed(
          (startTime === undefined
            ? [series[4]!]
            : [series[1]!, series[2]!]) as Candle[],
        ),
    };
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: () => {
        placeAttempts += 1;
        return Effect.fail(
          new ExchangeError("network timeout; fill status unknown"),
        );
      },
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-cut-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(0);
    expect(result.action).toBe("hold");
    expect(result.note).toContain("rolled back");
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Pre-iteration cursor T0 (never the cut window's last candle T2)
    // and the T1 marker — whose modeled prefix this rollback
    // discards — stay eligible. processedThrough == T2 and every
    // marker was evaluated, so ONLY fetchTruncated can hold the
    // cursor here (dropping it advances to T2 and fails this test).
    expect(retained?.lastTimestamp?.getTime()).toBe(
      series[0]!.timestamp.getTime(),
    );
    expect(retained?.exitOnlyCandles).toEqual([series[1]!.timestamp.getTime()]);
    expect(retained?.shortRungs[0]?.filled).toBe(false);
    rig.db.close();
  });

  // Review 6313160180 #4: a recovered candle that is FIRST in the
  // fetched window has a NaN trend SMA (period 2 warmup). Its exits
  // must still evaluate (entries blocked, exits independent of the
  // trend gate) — the marker clears only because the stop actually
  // executed, never because evaluation was skipped.
  it("evaluates a recovered candle's exits despite NaN trend warmup", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 92, 99, 1),
      candle(100, 100, 100, 100, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2, trendFilterPeriod: 2 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-nan-long",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        exitOnlyCandles: [series[1]!.timestamp.getTime()],
        updatedAt: series[0]!.timestamp,
      }),
    );
    // The fetched window STARTS at the recovered candle T1 (SMA NaN).
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.succeed(series.slice(1) as Candle[]),
    };
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      closePosition: (req) => {
        closeCalls += 1;
        return Effect.succeed({
          orderId: "venue-nan-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: req.price ?? money(93),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(closeCalls).toBe(1);
    expect(result.closedThisIteration).toBe(1);
    const finalState = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(finalState?.exitOnlyCandles).toBeUndefined();
    expect(finalState?.lastTimestamp?.getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    rig.db.close();
  });

  // Reviews 6312860851 #3/#6: replaying recoveries for TWO different
  // candles in one pass must persist BOTH exit-only restrictions (plus
  // a later marker already on the decoded state) — the set is merged,
  // never last-write-wins. An OHLCV failure right after replay leaves
  // all three restrictions on disk for the next iteration.
  it("merges exit-only restrictions across replayed recoveries instead of replacing them", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 98, 99, 1),
      candle(99, 100, 97, 98, 2),
      candle(98, 99, 98, 98, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({ rungs: 2 });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    const mkTrade = (id: string, rungIndex: number, closedIdx: number) => ({
      id,
      exchange: opts.exchange,
      symbol: opts.symbol,
      timeframe: opts.timeframe,
      side: "long",
      rungIndex,
      entryPrice: "100",
      exitPrice: "99",
      capitalBefore: "100",
      capitalAfter: "99",
      pnl: "-1",
      pnlPct: "-1",
      exitReason: "stop",
      openedAt: iso(0),
      closedAt: iso(closedIdx),
    });
    const mkPayload = (
      trade: ReturnType<typeof mkTrade>,
      lastTsIdx: number,
      markers: number[],
    ) =>
      JSON.stringify({
        kind: "ladder-close",
        state: {
          ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
          capital: "99",
          exitOnlyCandles: markers,
          lastTimestamp: iso(lastTsIdx),
          updatedAt: iso(lastTsIdx),
        },
        trades: [trade],
        breakerPnl: "-1",
        notificationId: `ladder:${trade.id}`,
      });
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:rec-t1",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: mkPayload(mkTrade("ladder:rec-t1", 1, 1), 0, []),
        createdAt: new Date().toISOString(),
      }),
    );
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:rec-t2",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        // Pre-existing LATER marker T3 on the decoded state (#3): the
        // older T1/T2 bookings must merge with it, never replace it.
        payload: mkPayload(mkTrade("ladder:rec-t2", 2, 2), 1, [
          series[3]!.timestamp.getTime(),
        ]),
        createdAt: new Date().toISOString(),
      }),
    );
    const failingGateway = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.fail({ reason: "ohlcv boom (test)" } as never),
    };
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, failingGateway),
        Effect.result,
      ),
    );
    // Replay booked both closes, then the fetch failed — every
    // restriction must already be persisted.
    expect(result._tag).toBe("Failure");
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(state?.exitOnlyCandles).toEqual([
      series[1]!.timestamp.getTime(),
      series[2]!.timestamp.getTime(),
      series[3]!.timestamp.getTime(),
    ]);
    const bookedTrades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(bookedTrades).toBe(2);
    rig.db.close();
  });

  // Review 6314609318 #4: replaying an incremental close whose booked
  // PnL is a stop LOSS (modeled funding-flattered profit) must restore
  // the configured pause from the BOOKED trade — not install the
  // payload's pre-iteration partial pause (0) — and re-evaluating the
  // recovered candle must not consume one of its bars. T2 (entry
  // signal) stays blocked; the pause ends at 2 (3 - T2's bar).
  it("restores the booked-loss pause when replay books an incremental close", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(99, 99, 98, 98.5, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-replay-pause",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const payloadState = {
      ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
      capital: "98.5",
      peakCapital: "100",
      longRungs: [],
      longBase: 0,
      paused: 0,
      lastTimestamp: iso(0),
      updatedAt: iso(0),
    };
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:replay-pause",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: payloadState,
          trades: [
            {
              id: "ladder:replay-pause",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "long",
              rungIndex: 1,
              entryPrice: "100",
              exitPrice: "99",
              capitalBefore: "100",
              capitalAfter: "98.5",
              pnl: "-1.5",
              pnlPct: "-1.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-pause",
            },
          ],
          breakerPnl: "-1.5",
          notificationId: "ladder:ladder:replay-pause",
        }),
        createdAt: new Date().toISOString(),
      }),
    );
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    expect(result.closedThisIteration).toBe(0);
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // T1 recovered (no pause bar consumed), T2 consumed one: 3 -> 2,
    // and T2's long entry signal never filled while paused.
    expect(state?.paused).toBe(2);
    expect(state?.longRungs.every((r) => !r.filled)).toBe(true);
    expect(state?.lastTimestamp?.getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    expect(state?.exitOnlyCandles).toBeUndefined();
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(1);
    rig.db.close();
  });

  // Review 6314609318 #6: a retained T1 exit replay must not overwrite
  // a NEWER confirmed-entry checkpoint (T2 replacement rung committed
  // after the T1 payload was persisted, refresh never landed). Replay
  // merges by rung lifetime: T1 trade books, T2 rung and base survive,
  // and the T1 candle's re-evaluation does not exit the T2 rung (#5).
  it("replay of a retained exit preserves the newer confirmed-entry checkpoint", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(98, 99, 98, 98.5, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 0,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    // Canonical state = the T2 entry checkpoint (newer updatedAt).
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 2,
            entryTimestamp: series[2]!.timestamp.getTime(),
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "venue-t2-entry",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[2]!.timestamp,
      }),
    );
    const payloadState = {
      ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
      capital: "98.5",
      peakCapital: "100",
      longRungs: [],
      longBase: 0,
      paused: 0,
      lastTimestamp: iso(0),
      updatedAt: iso(1),
    };
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:replay-checkpoint",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: payloadState,
          trades: [
            {
              id: "ladder:replay-checkpoint",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "long",
              rungIndex: 1,
              entryPrice: "100",
              exitPrice: "99",
              capitalBefore: "100",
              capitalAfter: "98.5",
              pnl: "-1.5",
              pnlPct: "-1.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-t1-long",
            },
          ],
          breakerPnl: "-1.5",
          notificationId: "ladder:ladder:replay-checkpoint",
        }),
        createdAt: new Date().toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // T1 booked (-1.5 -> 98.5) WITHOUT losing the T2 venue position.
    expect(Number(state?.capital.toString())).toBeCloseTo(98.5, 10);
    const rung = state?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.entryOrderId).toBe("venue-t2-entry");
    expect(rung?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    expect(state?.lastTimestamp?.getTime()).toBe(
      series[2]!.timestamp.getTime(),
    );
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(1);
    rig.db.close();
  });

  // Review 6314892115 #8: a recovered PROFITABLE stop on a candle
  // that entered with a carried pause of 2 must consume that bar
  // (2 -> 1 at T1, -> 0 at T2), exactly like a normal commit — the
  // replayed payload still holds the pre-candle pause, and the
  // recoveredBar re-evaluation must not leave it at 2 blocking T3.
  it("consumes the carried pause bar on a recovered profitable stop", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(99, 99, 98.5, 99, 2),
      candle(99, 99, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 2,
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-replay-profit",
            positionFraction: 0.5,
          },
        ],
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const payloadState = {
      ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
      capital: "100.5",
      peakCapital: "100.5",
      paused: 2,
      longBase: 100,
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: false,
          entryPrice: 0,
          entryBar: 0,
          entryTimestamp: 0,
        },
      ],
      shortRungs: [],
      shortBase: 0,
      lastTimestamp: iso(0),
      updatedAt: iso(0),
    };
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:replay-profit",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: payloadState,
          trades: [
            {
              id: "ladder:replay-profit",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 1,
              entryPrice: "101",
              exitPrice: "100",
              capitalBefore: "100",
              capitalAfter: "100.5",
              pnl: "0.5",
              pnlPct: "0.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-profit",
            },
          ],
          breakerPnl: "0.5",
          notificationId: "ladder:ladder:replay-profit",
        }),
        createdAt: new Date().toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // T1 consumed one carried bar (2 -> 1), T2 consumed the last
    // (1 -> 0, entry blocked), T3 filled freely.
    expect(state?.paused).toBe(0);
    expect(state?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(1);
    rig.db.close();
  });

  // Review 6315242773 #3: two profitable stops confirmed on the SAME
  // candle T1 each carry their own recovery row; replay must consume
  // the carried pause (2) ONCE for T1 (2 -> 1), not once per row
  // (2 -> 1 -> 0). The consumed candle is persisted with the first
  // booking, so the second row is a no-op and T2 stays entry-blocked
  // exactly like a normal commit; the long fill lands at T3.
  it("consumes a carried pause once per recovered candle across two recovery rows", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(99, 99, 98.5, 99, 2),
      candle(99, 99, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 2,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    const shortRung = (
      rungIndex: number,
      level: number,
      entryPrice: number,
      orderId: string,
    ) =>
      ({
        rungIndex,
        side: "short",
        level,
        step: 1,
        filled: true,
        entryPrice,
        entryBar: 0,
        entryTimestamp: 0,
        filledQty: 0.5,
        entryFillSource: "live",
        entryOrderId: orderId,
        positionFraction: 0.5,
      }) as const;
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 2,
        shortBase: 100,
        shortRungs: [
          shortRung(1, 101, 101, "seed-replay-pair-s1"),
          shortRung(2, 102, 102, "seed-replay-pair-s2"),
        ],
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const freshJson = () =>
      JSON.parse(JSON.stringify(freshLadderState(opts))) as object;
    const armedLong = {
      rungIndex: 1,
      side: "long",
      level: 99,
      step: 1,
      filled: false,
      entryPrice: 0,
      entryBar: 0,
      entryTimestamp: 0,
    };
    // Row 1 (replayed first): rung1 profit booked, rung2 still open
    // in its snapshot. Row 2: rung2 profit on the SAME candle T1.
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-profit-1",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "100.5",
            peakCapital: "100.5",
            paused: 2,
            shortBase: 100,
            shortRungs: [shortRung(2, 102, 102, "seed-replay-pair-s2")],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-profit-1",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 1,
              entryPrice: "101",
              exitPrice: "100",
              capitalBefore: "100",
              capitalAfter: "100.5",
              pnl: "0.5",
              pnlPct: "0.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-pair-s1",
            },
          ],
          breakerPnl: "0.5",
          notificationId: "ladder:ladder:pair-profit-1",
        }),
        createdAt: iso(0),
      }),
    );
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-profit-2",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "101.5",
            peakCapital: "101.5",
            paused: 2,
            shortBase: 0,
            shortRungs: [],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-profit-2",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 2,
              entryPrice: "102",
              exitPrice: "100",
              capitalBefore: "100.5",
              capitalAfter: "101.5",
              pnl: "1",
              pnlPct: "1",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-pair-s2",
            },
          ],
          breakerPnl: "1",
          notificationId: "ladder:ladder:pair-profit-2",
        }),
        createdAt: new Date(series[0]!.timestamp.getTime() + 1).toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Replay consumed ONE bar (2 -> 1); T2 consumed the last (1 -> 0,
    // entry blocked); T3 filled. Pre-fix the double replay decrement
    // left paused 0 after replay and the long filled at T2 instead.
    const rung = state?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.entryTimestamp).toBe(series[3]!.timestamp.getTime());
    expect(state?.paused).toBe(0);
    // The consumed marker was pruned once the cursor committed past T1.
    expect(state?.pauseConsumedCandles).toBeUndefined();
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(2);
    rig.db.close();
  });

  // Review 6315242773 #3 (sibling ordering): when the FIRST row of a
  // candle books a LOSS, the full pause (3) starts; a profitable
  // sibling row for the same candle must not consume a bar from that
  // new pause. Replay leaves paused 3; T2 -> 2, T3 -> 1, long still
  // blocked at T3. Pre-fix the sibling decremented to 2 at replay
  // and T3 filled.
  it("does not let a profitable sibling row consume the new loss pause", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(99, 99, 98.5, 99, 2),
      candle(99, 99, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 2,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    const shortRung = (
      rungIndex: number,
      level: number,
      entryPrice: number,
      orderId: string,
    ) =>
      ({
        rungIndex,
        side: "short",
        level,
        step: 1,
        filled: true,
        entryPrice,
        entryBar: 0,
        entryTimestamp: 0,
        filledQty: 0.5,
        entryFillSource: "live",
        entryOrderId: orderId,
        positionFraction: 0.5,
      }) as const;
    const armedLong = {
      rungIndex: 1,
      side: "long" as const,
      level: 99,
      step: 1,
      filled: false,
      entryPrice: 0,
      entryBar: 0,
      entryTimestamp: 0,
    };
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 2,
        shortBase: 100,
        shortRungs: [
          shortRung(1, 101, 101, "seed-replay-loss-s1"),
          shortRung(2, 102, 102, "seed-replay-loss-s2"),
        ],
        longBase: 100,
        longRungs: [armedLong],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const freshJson = () =>
      JSON.parse(JSON.stringify(freshLadderState(opts))) as object;
    // Loss row first (earlier createdAt): rung1 stop booked -1.
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-loss-1",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "99",
            peakCapital: "100",
            paused: 2,
            shortBase: 100,
            shortRungs: [shortRung(2, 102, 102, "seed-replay-loss-s2")],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-loss-1",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 1,
              entryPrice: "101",
              exitPrice: "103",
              capitalBefore: "100",
              capitalAfter: "99",
              pnl: "-1",
              pnlPct: "-1",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-loss-s1",
            },
          ],
          breakerPnl: "-1",
          notificationId: "ladder:ladder:pair-loss-1",
        }),
        createdAt: iso(0),
      }),
    );
    // Profitable sibling for the same candle T1, replayed second.
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-loss-2",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "100",
            peakCapital: "100",
            paused: 2,
            shortBase: 0,
            shortRungs: [],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-loss-2",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 2,
              entryPrice: "102",
              exitPrice: "100",
              capitalBefore: "99",
              capitalAfter: "100",
              pnl: "1",
              pnlPct: "1",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-loss-s2",
            },
          ],
          breakerPnl: "1",
          notificationId: "ladder:ladder:pair-loss-2",
        }),
        createdAt: new Date(series[0]!.timestamp.getTime() + 1).toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Full loss pause survives the sibling: replay 3, T2 -> 2, T3 -> 1.
    expect(state?.paused).toBe(1);
    expect(state?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(false);
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(2);
    rig.db.close();
  });

  // Review 6315562428 #4: replay ORDER must not matter — when the
  // PROFITABLE sibling row replays first (stores paused 1, marks the
  // candle consumed), the LOSING row second must still start the
  // configured three-bar pause. Mirror of the loss-first test above:
  // replay leaves paused 3, T2 -> 2, T3 -> 1, long still blocked.
  // Pre-fix the consumed-marker skip returned before the loss check,
  // leaving paused 1 and admitting the T3 fill.
  it("restores the loss pause when the losing recovery row replays second", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(99, 99, 98.5, 99, 2),
      candle(99, 99, 98.5, 99, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 2,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    const shortRung = (
      rungIndex: number,
      level: number,
      entryPrice: number,
      orderId: string,
    ) =>
      ({
        rungIndex,
        side: "short",
        level,
        step: 1,
        filled: true,
        entryPrice,
        entryBar: 0,
        entryTimestamp: 0,
        filledQty: 0.5,
        entryFillSource: "live",
        entryOrderId: orderId,
        positionFraction: 0.5,
      }) as const;
    const armedLong = {
      rungIndex: 1,
      side: "long" as const,
      level: 99,
      step: 1,
      filled: false,
      entryPrice: 0,
      entryBar: 0,
      entryTimestamp: 0,
    };
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 2,
        shortBase: 100,
        shortRungs: [
          shortRung(1, 101, 101, "seed-replay-loss2-s1"),
          shortRung(2, 102, 102, "seed-replay-loss2-s2"),
        ],
        longBase: 100,
        longRungs: [armedLong],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const freshJson = () =>
      JSON.parse(JSON.stringify(freshLadderState(opts))) as object;
    // Profitable row FIRST (earlier createdAt): rung1 stop +0.5.
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-loss2-1",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "100.5",
            peakCapital: "100.5",
            paused: 2,
            shortBase: 100,
            shortRungs: [shortRung(2, 102, 102, "seed-replay-loss2-s2")],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-loss2-1",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 1,
              entryPrice: "101",
              exitPrice: "100",
              capitalBefore: "100",
              capitalAfter: "100.5",
              pnl: "0.5",
              pnlPct: "0.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-loss2-s1",
            },
          ],
          breakerPnl: "0.5",
          notificationId: "ladder:ladder:pair-loss2-1",
        }),
        createdAt: iso(0),
      }),
    );
    // Losing sibling for the same candle T1, replayed SECOND.
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:pair-loss2-2",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: {
            ...freshJson(),
            capital: "99.5",
            peakCapital: "100.5",
            paused: 2,
            shortBase: 0,
            shortRungs: [],
            longBase: 100,
            longRungs: [armedLong],
            lastTimestamp: iso(0),
            updatedAt: iso(0),
          },
          trades: [
            {
              id: "ladder:pair-loss2-2",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "short",
              rungIndex: 2,
              entryPrice: "102",
              exitPrice: "104",
              capitalBefore: "100.5",
              capitalAfter: "99.5",
              pnl: "-1",
              pnlPct: "-1",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-replay-loss2-s2",
            },
          ],
          breakerPnl: "-1",
          notificationId: "ladder:ladder:pair-loss2-2",
        }),
        createdAt: new Date(series[0]!.timestamp.getTime() + 1).toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Same outcome as loss-first ordering: full pause survives
    // (replay 3, T2 -> 2, T3 -> 1), so the long rung stays unfilled.
    expect(state?.paused).toBe(1);
    expect(state?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(false);
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(2);
    rig.db.close();
  });

  // Review 6314892115 #10: a COMPLETED snapshot (paused 0, cursor at
  // T4 after T2-T4 elapsed) replays without resurrecting the T1 loss
  // pause — the settled counter wins, so T5 entries are admitted.
  it("preserves the settled pause of a completed recovery snapshot", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(99, 100, 99, 100, 2),
      candle(100, 100, 99, 100, 3),
      candle(100, 100, 99, 100, 4),
      candle(100, 100, 98.5, 99, 5),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-completed-pause",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const payloadState = {
      ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
      capital: "98.5",
      peakCapital: "100",
      paused: 0,
      longBase: 100,
      longRungs: [
        {
          rungIndex: 1,
          side: "long",
          level: 99,
          step: 1,
          filled: false,
          entryPrice: 0,
          entryBar: 0,
          entryTimestamp: 0,
        },
      ],
      shortRungs: [],
      shortBase: 0,
      lastTimestamp: iso(4),
      updatedAt: iso(4),
    };
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:completed-pause",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: payloadState,
          trades: [
            {
              id: "ladder:completed-pause",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "long",
              rungIndex: 1,
              entryPrice: "100",
              exitPrice: "99",
              capitalBefore: "100",
              capitalAfter: "98.5",
              pnl: "-1.5",
              pnlPct: "-1.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-completed-pause",
            },
          ],
          breakerPnl: "-1.5",
          notificationId: "ladder:ladder:completed-pause",
        }),
        createdAt: iso(4),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Settled pause 0 preserved: T5's entry signal filled freely.
    expect(state?.paused).toBe(0);
    expect(state?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(true);
    expect(state?.lastTimestamp?.getTime()).toBe(
      series[5]!.timestamp.getTime(),
    );
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(1);
    rig.db.close();
  });

  // Review 6314892115 #5: same-millisecond checkpoint ordering. The
  // confirmed-entry checkpoint and the retained exit payload share
  // one updatedAt; the monotonic checkpoint revision (assigned by
  // the repository per upsert) still orders the checkpoint newer.
  it("replay preserves a same-timestamp confirmed-entry checkpoint by revision", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(98, 99, 98, 98.5, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 0,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 2,
            entryTimestamp: series[2]!.timestamp.getTime(),
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "venue-samems-entry",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[2]!.timestamp,
      }),
    );
    const payloadState = {
      ...(JSON.parse(JSON.stringify(freshLadderState(opts))) as object),
      capital: "98.5",
      peakCapital: "100",
      longRungs: [],
      longBase: 0,
      paused: 0,
      lastTimestamp: iso(0),
      updatedAt: iso(2),
    };
    await Effect.runPromise(
      rig.repo.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:samems-checkpoint",
        engine: "ladder",
        exchange: opts.exchange,
        symbol: opts.symbol,
        payload: JSON.stringify({
          kind: "ladder-close",
          state: payloadState,
          trades: [
            {
              id: "ladder:samems-checkpoint",
              exchange: opts.exchange,
              symbol: opts.symbol,
              timeframe: opts.timeframe,
              side: "long",
              rungIndex: 1,
              entryPrice: "100",
              exitPrice: "99",
              capitalBefore: "100",
              capitalAfter: "98.5",
              pnl: "-1.5",
              pnlPct: "-1.5",
              exitReason: "stop",
              openedAt: iso(0),
              closedAt: iso(1),
              entryOrderId: "seed-t1-long-samems",
            },
          ],
          breakerPnl: "-1.5",
          notificationId: "ladder:ladder:samems-checkpoint",
        }),
        createdAt: new Date().toISOString(),
      }),
    );
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(Number(state?.capital.toString())).toBeCloseTo(98.5, 10);
    const rung = state?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.entryOrderId).toBe("venue-samems-entry");
    expect(rung?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    rig.db.close();
  });

  // Review 6314892115 #6: the checkpoint revision survives replay
  // writes. T1/T2 exits are retained, a T3 entry checkpoint commits
  // (same timestamp as T1's payload), and both payloads replay: the
  // first replay's upsert must keep T3's rung newer than T2's older
  // snapshot, or booking T2 would erase the confirmed entry.
  it("preserves the checkpoint revision across sequential replay writes", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(100, 101, 100, 100, 2),
      candle(98, 99, 98, 98.5, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 0,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    const iso = (i: number) => series[i]!.timestamp.toISOString();
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 3,
            entryTimestamp: series[3]!.timestamp.getTime(),
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "venue-t3-entry-rev",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[1]!.timestamp,
      }),
    );
    const freshJson = () =>
      JSON.parse(JSON.stringify(freshLadderState(opts))) as object;
    const oldShort = {
      rungIndex: 1,
      side: "short",
      level: 101,
      step: 1,
      filled: true,
      entryPrice: 100,
      entryBar: 0,
      entryTimestamp: 0,
      filledQty: 0.5,
      entryFillSource: "live",
      entryOrderId: "seed-t2-short-rev",
      positionFraction: 0.5,
    };
    const payloads = [
      {
        id: "ladder-close:ladder:rev-t1",
        state: {
          ...freshJson(),
          capital: "98.5",
          peakCapital: "100",
          longRungs: [],
          longBase: 0,
          shortBase: 100,
          shortRungs: [oldShort],
          paused: 0,
          lastTimestamp: iso(0),
          updatedAt: iso(1),
        },
        trade: {
          id: "ladder:rev-t1",
          exchange: opts.exchange,
          symbol: opts.symbol,
          timeframe: opts.timeframe,
          side: "long",
          rungIndex: 1,
          entryPrice: "100",
          exitPrice: "99",
          capitalBefore: "100",
          capitalAfter: "98.5",
          pnl: "-1.5",
          pnlPct: "-1.5",
          exitReason: "stop",
          openedAt: iso(0),
          closedAt: iso(1),
          entryOrderId: "seed-t1-long-rev",
        },
        breakerPnl: "-1.5",
        createdAt: iso(1),
      },
      {
        id: "ladder-close:ladder:rev-t2",
        state: {
          ...freshJson(),
          capital: "98",
          peakCapital: "100",
          longRungs: [],
          longBase: 0,
          shortRungs: [],
          shortBase: 0,
          paused: 0,
          lastTimestamp: iso(0),
          updatedAt: iso(2),
        },
        trade: {
          id: "ladder:rev-t2",
          exchange: opts.exchange,
          symbol: opts.symbol,
          timeframe: opts.timeframe,
          side: "short",
          rungIndex: 1,
          entryPrice: "100",
          exitPrice: "101",
          capitalBefore: "98.5",
          capitalAfter: "98",
          pnl: "-0.5",
          pnlPct: "-0.5",
          exitReason: "stop",
          openedAt: iso(0),
          closedAt: iso(2),
          entryOrderId: "seed-t2-short-rev",
        },
        breakerPnl: "-0.5",
        createdAt: iso(2),
      },
    ];
    for (const payload of payloads) {
      await Effect.runPromise(
        rig.repo.saveConfirmedCloseRecovery!({
          id: payload.id,
          engine: "ladder",
          exchange: opts.exchange,
          symbol: opts.symbol,
          payload: JSON.stringify({
            kind: "ladder-close",
            state: payload.state,
            trades: [payload.trade],
            breakerPnl: payload.breakerPnl,
            notificationId: `ladder:${payload.id.replace("ladder-close:", "")}`,
          }),
          createdAt: payload.createdAt,
        }),
      );
    }
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(Number(state?.capital.toString())).toBeCloseTo(98, 10);
    const rung = state?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.entryOrderId).toBe("venue-t3-entry-rev");
    expect(rung?.entryTimestamp).toBe(series[3]!.timestamp.getTime());
    // The old T2 short rung is gone (a fresh paper fill on T3, if any,
    // carries no venue order identity).
    expect(
      state?.shortRungs.some((r) => r.entryOrderId === "seed-t2-short-rev"),
    ).toBe(false);
    const booked = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(booked).toBe(2);
    rig.db.close();
  });

  // Review 6314892115 #5/#6 (repository level): a recovery booking
  // must preserve a same-timestamp confirmed-entry checkpoint, and
  // the NEXT recovery booking (whose snapshot timestamp is later
  // than the stored row's) must still preserve it by revision.
  it("repository recovery writes preserve checkpoint revision across bookings", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 90, 95, 1),
      candle(100, 101, 100, 100, 2),
      candle(98, 99, 98, 98.5, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts = baseOptions({
      rungs: 1,
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 0,
    });
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 3,
            entryTimestamp: series[3]!.timestamp.getTime(),
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "venue-direct-rev-entry",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[2]!.timestamp,
      }),
    );
    const trade = (
      side: "long" | "short",
      id: string,
      entryOrderId: string,
      pnl: string,
      capitalBefore: string,
      capitalAfter: string,
      closedAt: Date,
    ) => ({
      id,
      exchange: opts.exchange,
      symbol: opts.symbol,
      timeframe: opts.timeframe,
      side,
      rungIndex: 1,
      entryPrice: money(100),
      exitPrice: money(side === "long" ? 99 : 101),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(capitalAfter),
      pnl: money(pnl),
      pnlPct: money(pnl),
      exitReason: "stop" as const,
      openedAt: series[0]!.timestamp,
      closedAt,
      entryOrderId,
    });
    await Effect.runPromise(
      rig.repo.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money(98.5),
          peakCapital: money(100),
          longRungs: [],
          longBase: 0,
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[2]!.timestamp,
        },
        [
          trade(
            "long",
            "ladder:direct-rev-1",
            "seed-direct-t1",
            "-1.5",
            "100",
            "98.5",
            series[1]!.timestamp,
          ),
        ],
        money("-1.5"),
        "ladder:direct-rev-1",
        "ladder-close:ladder:direct-rev-1",
        money(100),
      ),
    );
    await Effect.runPromise(
      rig.repo.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money(98),
          peakCapital: money(100),
          longRungs: [],
          longBase: 0,
          shortRungs: [],
          shortBase: 0,
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[3]!.timestamp,
        },
        [
          trade(
            "short",
            "ladder:direct-rev-2",
            "seed-direct-t2",
            "-0.5",
            "98.5",
            "98",
            series[2]!.timestamp,
          ),
        ],
        money("-0.5"),
        "ladder:direct-rev-2",
        "ladder-close:ladder:direct-rev-2",
        money(100),
      ),
    );
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung = state?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung?.filled).toBe(true);
    expect(rung?.entryOrderId).toBe("venue-direct-rev-entry");
    expect(Number(state?.capital.toString())).toBeCloseTo(98, 10);
    rig.db.close();
  });

  // Review 6312080197 #7 (fixture corrected by review 6312860851 #9):
  // a shadow member drains an empty queue, waits for candles, and a
  // sibling's loss stays QUEUED (delivery failed, latch still closed)
  // during the wait. The post-fetch decision must re-read the pending
  // queue — the stale empty result must not admit a new fill. The last
  // candle TOUCHES the new long rung (98.01 from the 99 open) without
  // closing it, the loss becomes visible INSIDE fetchOHLCV (so only a
  // genuine post-fetch queue re-read can see it), and a control run
  // with an empty queue proves the same candle fills.
  it("re-checks the pending-loss queue after the candle wait before admitting entries", async () => {
    const series = oneSidedLongSeries();
    // Last candle: open 99 seeds the long rung at 98.01; low 98.005
    // touches it (fill), high 99.5 never touches the short rung or the
    // long target/stop — a fill that would otherwise occur.
    series[2] = candle(99, 99.5, 98.005, 99.2, 2);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      forwardOnly: true,
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    const breaker: CircuitBreakerService = {
      recordTradeResult: () => Effect.void,
      isOpen: () => Effect.succeed(false),
      getReason: () => Effect.succeed(""),
      currentDailyLossPct: () => Effect.succeed(0),
      reset: () => Effect.void,
    };
    const countingAdapter = (
      rig: Awaited<ReturnType<typeof ladderLiveRig>>,
      counter: { placed: number },
    ): FuturesExchangeAdapterService => ({
      ...rig.adapter,
      placeOrder: (req) => {
        counter.placed += 1;
        return rig.adapter.placeOrder(req);
      },
    });

    // Control: empty queue — the same candle fills.
    {
      const rig = await ladderLiveRig(series);
      const counter = { placed: 0 };
      const result = await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(
            FuturesExchangeAdapter,
            countingAdapter(rig, counter),
          ),
          Effect.provideService(CircuitBreaker, breaker),
        ),
      );
      expect(counter.placed).toBeGreaterThan(0);
      expect(result.action).toBe("opened");
      const controlState = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      expect(controlState?.longRungs.some((r) => r.filled)).toBe(true);
      rig.db.close();
    }

    // Blocked: the sibling loss becomes visible only inside fetchOHLCV.
    const rig = await ladderLiveRig(series);
    const counter = { placed: 0 };
    let lossVisible = false;
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () =>
        Effect.sync(() => {
          lossVisible = true;
        }).pipe(Effect.flatMap(() => Effect.succeed(series as Candle[]))),
    };
    const repo: PaperTradingRepositoryService = Object.create(rig.repo);
    Object.assign(repo, {
      listPendingBreakerNotifications: () => {
        if (!lossVisible) return rig.repo.listPendingBreakerNotifications();
        // Sibling loss committed during the candle wait, undelivered.
        return Effect.succeed([
          {
            id: "sibling-loss",
            realizedPnl: money("-30"),
            startOfDayCapital: money("1000"),
            date: "2026-08-21",
            pool: "ladder:bybit:TEST:15m",
          },
        ]);
      },
    });
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(
          FuturesExchangeAdapter,
          countingAdapter(rig, counter),
        ),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );
    expect(lossVisible).toBe(true);
    // The fill that occurs in the control never reaches the venue here.
    expect(counter.placed).toBe(0);
    expect(result.action).not.toBe("opened");
    const state = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(state?.longRungs.some((r) => r.filled)).toBe(false);
    rig.db.close();
  });

  // Review 6312080197 #9: a stamp-read failure in the pre-fetch guard
  // fails closed for ENTRIES (isOpen error) without aborting the
  // iteration — a held rung's stop still books this iteration.
  it("books held-rung exits when the pre-fetch breaker read fails", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 100, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      maxPositionPct: 50,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const { makeCircuitBreakerService } =
      await import("../risk/circuit-breaker.js");
    const breaker = makeCircuitBreakerService(rig.db, 2);
    rig.db.exec("DROP TABLE risk_circuit_breaker_migration_halt");
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(CircuitBreaker, breaker),
      ),
    );
    expect(result.action).toBe("closed");
    const trades = (
      rig.db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
        n: number;
      }
    ).n;
    expect(trades).toBe(1);
    rig.db.close();
  });

  // Review 6312080197 #1: with entriesBlocked set (stale plan) and a
  // current cap of 0, a HELD rung's stop still books its real PnL
  // (entry-time fraction), unrealized PnL stays non-zero, and no new
  // fill is admitted from the same candle.
  it("books held-rung PnL from the entry-time fraction while entries are blocked", async () => {
    const series = [candle(100, 100, 100, 100, 0), candle(100, 102, 92, 99, 1)];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      maxPositionPct: 0,
      entriesBlocked: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    expect(result.action).toBe("closed");
    expect(result.closedThisIteration).toBe(1);
    // Real PnL booked (not zeroed by the 0 cap).
    expect(result.capital).toBeLessThan(100);
    const retained = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(retained?.shortRungs.find((r) => r.rungIndex === 1)?.filled).toBe(
      false,
    );
    rig.db.close();
  });

  // Review 6312368739 A10 (nitpick): the stale-plan entry flag must
  // block a fill that WOULD happen at a nonzero cap — same touched
  // short fills with the flag off, stays armed with it on.
  it("blocks a nonzero-cap entry fill only when entriesBlocked is set", async () => {
    const runCase = async (entriesBlocked: boolean) => {
      const series = [
        candle(100, 100, 100, 100, 0),
        candle(100, 102, 92, 99, 1),
      ];
      const rig = await ladderLiveRig(series);
      const opts: LadderPaperTradingOptions = {
        ...baseOptions({ rungs: 2 }),
        maxPositionPct: 50,
        entriesBlocked,
      };
      await Effect.runPromise(rig.repo.ensureTables());
      await Effect.runPromise(
        rig.repo.saveLadderState({
          ...freshLadderState(opts),
          capital: money(100),
          peakCapital: money(100),
          longBase: 100,
          longRungs: [
            {
              rungIndex: 1,
              side: "long",
              level: 99,
              step: 1,
              filled: true,
              entryPrice: 99,
              entryBar: 0,
              entryTimestamp: 0,
              filledQty: 0.1,
              entryFillSource: "live" as const,
              entryOrderId: "seed-long-1",
              positionFraction: 0.5,
            },
          ],
          shortBase: 100,
          shortRungs: [
            {
              rungIndex: 1,
              side: "short",
              level: 101,
              step: 1,
              filled: false,
              entryPrice: 0,
              entryBar: 0,
              entryTimestamp: 0,
            },
          ],
          lastTimestamp: series[0]!.timestamp,
          updatedAt: series[0]!.timestamp,
        }),
      );
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
        ),
      );
      const retained = await Effect.runPromise(
        rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
      );
      const filled = retained?.shortRungs.find(
        (r) => r.rungIndex === 1,
      )?.filled;
      rig.db.close();
      return filled;
    };
    expect(await runCase(false)).toBe(true);
    expect(await runCase(true)).toBe(false);
  });

  it("keeps unrealized PnL non-zero for held rungs when the current cap is 0", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 99.5, 95, 98, 1),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 2 }),
      maxPositionPct: 0,
      entriesBlocked: true,
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 99,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-long-1",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const result = await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
      ),
    );
    expect(result.unrealizedPnl).toBeDefined();
    expect(result.unrealizedPnl).toBeLessThan(0);
    rig.db.close();
  });

  // Review 6315959838 #1: a sweep ENDING on a carried-pause candle
  // must not persist armed rungs restored from the capture-only
  // carried candidate. Flat side, one carried pause bar: T1 touches
  // the virtual seed's rung (99) and captures a carried candidate —
  // dispatch rejects it without changing the model. Pre-fix the
  // unsent-fill restoration planted the armed 99 rung in the saved
  // state, so T2 (open 110, low 108.9) could not fresh-seed and the
  // entry was missed. Post-fix restoration excludes capture-only
  // carried candidates: T1 saves flat and T2 seeds/fills normally.
  it("does not persist armed rungs from a carried candidate at a sweep boundary", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 100, 99, 99, 1),
      candle(110, 110, 108.9, 109, 2),
    ];
    let windowCandles: CandleLike[] = series.slice(0, 2);
    const rig = await ladderLiveRig(series);
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.succeed(windowCandles as Candle[]),
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({ rungs: 1 }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        paused: 1,
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(placeAttempts).toBe(0);
    expect(saved1?.longRungs).toEqual([]);
    expect(saved1?.longBase).toBe(0);
    expect(saved1?.paused).toBe(0);
    expect(saved1?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    windowCandles = series;
    await runIteration();
    expect(placeAttempts).toBe(1);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    const rung1 = saved2?.longRungs.find((r) => r.rungIndex === 1);
    expect(rung1?.filled).toBe(true);
    expect(rung1?.entryTimestamp).toBe(series[2]!.timestamp.getTime());
    rig.db.close();
  });

  // Review 6315959838 #6: the entry checkpoint persists the revived
  // fill candle exit-only AT WRITE TIME. After a deferred iteration
  // (checkpoint saved, process "stops"), a restart whose venue
  // history has NO candle for the fill timestamp (T2) but supplies
  // T1 and a later T3 must not commit the prefix past T2: cursor
  // and marker hold, no T3 stop dispatches. Once T2 is supplied,
  // the fill candle settles (both longs stop) as usual.
  it("holds the cursor at a revived fill candle the venue history lacks", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 96.5, 99, 2),
    ];
    const t3 = candle(99, 99, 95, 98, 3);
    let windowCandles: CandleLike[] = series;
    const rig = await ladderLiveRig(series);
    const gateway = {
      ...rig.gateway,
      fetchOHLCV: () => Effect.succeed(windowCandles as Candle[]),
    };
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 2,
        stopRatio: 2,
        targetRatio: 10,
        gridPauseAfterLossBars: 1,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
          {
            rungIndex: 2,
            side: "long",
            level: 98,
            step: 1,
            filled: true,
            entryPrice: 98,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-missingcandle",
            positionFraction: 0.25,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-missingcandle",
            positionFraction: 0.5,
          },
          {
            rungIndex: 2,
            side: "short",
            level: 105,
            step: 1,
            filled: false,
            entryPrice: 0,
            entryBar: 0,
            entryTimestamp: 0,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let closeCalls = 0;
    let revivedOrderId: string | undefined;
    // Record every successful state save (review 6316236166
    // nitpick): the marker must ride the FIRST confirmed-entry
    // checkpoint containing the revived order — before the bracket
    // callback can save again — not merely land by deferral return.
    const savedStates: LadderPaperState[] = [];
    const recordingRepo: PaperTradingRepositoryService = Object.create(
      rig.repo,
    );
    Object.assign(recordingRepo, {
      saveLadderState: (state: LadderPaperState) =>
        Effect.gen(function* () {
          yield* rig.repo.saveLadderState(state);
          savedStates.push(state);
        }),
    });
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) =>
        Effect.map(rig.adapter.placeOrder(req), (fill) => {
          revivedOrderId = fill.orderId;
          return fill;
        }),
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-missingcandle-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, recordingRepo),
          Effect.provideService(MarketDataGateway, gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    // Iteration 1: T1 short close + revived T2 entry confirm, then
    // dispatch defers — checkpoint carries T2 exit-only already.
    await runIteration();
    expect(closeCalls).toBe(1);
    // The FIRST successful save containing the revived order already
    // pends T2: a process stop after that save (before bracket
    // attach or deferral return) must not lose the marker.
    expect(revivedOrderId).toBeDefined();
    const firstRevivedCheckpoint = savedStates.find(
      (state) =>
        state.longRungs.some((r) => r.entryOrderId === revivedOrderId) ||
        state.shortRungs.some((r) => r.entryOrderId === revivedOrderId),
    );
    expect(firstRevivedCheckpoint).toBeDefined();
    expect(firstRevivedCheckpoint?.exitOnlyCandles).toContain(
      series[2]!.timestamp.getTime(),
    );
    const saved1 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    expect(saved1?.exitOnlyCandles).toEqual([series[2]!.timestamp.getTime()]);
    // Restart with NO T2 candle in venue history (T3 instead):
    // replay books the T1 short, but the cursor must NOT pass T2
    // and no later-candle stop may dispatch.
    windowCandles = [series[0]!, series[1]!, t3];
    await runIteration();
    expect(closeCalls).toBe(1);
    const saved2 = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // The evaluated T1 prefix may commit, but the cursor must stay
    // BEFORE the missing fill candle with its marker still pending
    // ahead of it — never past T2 unevaluated.
    expect(saved2?.lastTimestamp?.getTime()).toBe(
      series[1]!.timestamp.getTime(),
    );
    expect(saved2?.exitOnlyCandles).toContain(series[2]!.timestamp.getTime());
    const tradesAfter2 = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(tradesAfter2.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
    ]);
    // Once T2 is supplied, its stop settles for both longs.
    windowCandles = series;
    await runIteration();
    expect(closeCalls).toBe(3);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
      "long:2",
    ]);
    rig.db.close();
  });

  // Review 6315959838 #3: when the caller supplies BOTH a scalar
  // combined baseline (1000) and a verified dated opening (800)
  // with no stored anchor, the dated value wins in the entry guard
  // — exactly as the first booked close anchors at 800 in the
  // repository. A pending -17 loss is 2.1% of 800 (denied at 2%)
  // but only 1.7% of the scalar 1000 (pre-fix admitted).
  it("uses the dated opening over the scalar when both are supplied", async () => {
    const dayStart = new Date("2026-01-02T00:00:00.000Z");
    const at = (
      o: number,
      h: number,
      l: number,
      c: number,
      i: number,
    ): CandleLike => ({
      timestamp: new Date(dayStart.getTime() + i * 15 * 60 * 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    });
    const series = [
      at(100, 100, 100, 100, 0),
      at(100, 100, 98, 99, 1),
      at(99, 99, 97.9, 98, 2),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 1,
        targetRatio: 10,
        gridPauseAfterLossBars: 0,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      combinedDailyBaselineCapital: 1000,
      combinedDailyBaselineByDate: new Map([["2026-01-02", money(800)]]),
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 17,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-datedscalar",
            positionFraction: 0.5,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.1,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-datedscalar",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: "venue-datedscalar-stop",
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice: money(99),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    setSystemTime(new Date(dayStart.getTime() + 2 * 60 * 60 * 1000));
    try {
      await Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    } finally {
      setSystemTime();
    }
    const booked = rig.db
      .query("SELECT pnl_decimal FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ pnl_decimal: string }>;
    expect(booked).toHaveLength(1);
    expect(Number(booked[0]!.pnl_decimal)).toBeCloseTo(-17, 10);
    // -17 against the dated 800 opening breaches 2% — entry denied.
    expect(placeAttempts).toBe(0);
    rig.db.close();
  });

  // Review 6315959838 #4: a confirmed close quantity travels as an
  // exact Decimal end-to-end. The matched revived entry confirms
  // 0.250000004; routing it through toNumber (8dp) would send a
  // 0.25 close request whose full fill misreads as a complete
  // close, booking the rung shut with dust still held. The venue
  // close must be REQUESTED at the exact Decimal quantity.
  it("requests a revived candidate close at the exact confirmed Decimal qty", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 104, 100, 103, 1),
      candle(100, 100, 98.5, 99, 2),
      candle(100, 100.5, 99.5, 100, 3),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 2,
        targetRatio: 1,
        gridPauseAfterLossBars: 3,
      }),
      isLive: true,
      maxPositionPct: 50,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(100),
        peakCapital: money(100),
        longBase: 0,
        longRungs: [],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 101,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-decimalqty",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    const longCloseSizes: string[] = [];
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) =>
        rig.adapter.placeOrder(req).pipe(
          Effect.map((fill) => ({
            ...fill,
            filledQty: money("0.250000004"),
          })),
        ),
      closePosition: (req) => {
        closeCalls += 1;
        if (req.side === "sell") longCloseSizes.push(req.size.toString());
        return Effect.succeed({
          orderId: `venue-decimalqty-close-${closeCalls}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          filledPrice:
            req.side === "buy" ? money(100) : (req.price ?? money(97)),
          fee: money(0),
          timestamp: new Date(),
        });
      },
    };
    await Effect.runPromise(
      runLadderPaperTradingIteration(opts).pipe(
        Effect.provideService(PaperTradingRepository, rig.repo),
        Effect.provideService(MarketDataGateway, rig.gateway),
        Effect.provideService(RiskGuard, rig.riskGuard),
        Effect.provideService(FuturesExchangeAdapter, adapter),
      ),
    );
    expect(longCloseSizes).toEqual(["0.250000004"]);
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "short:1",
      "long:1",
    ]);
    rig.db.close();
  });

  // Review 6315959838 #5: replay restores a loss pause only for a
  // pause-ELIGIBLE close. One candle closes two held rungs: the
  // long's boundary stop books a venue PROFIT (pause-eligible), the
  // short misses its boundary and exits on the account-drawdown
  // kill at a loss (same "stop" reason, NOT pause-eligible in
  // normal booking). The batch aborts after both per-rung
  // recoveries persist (an ambiguous T5 entry failure); on replay
  // the profitable long consumes ONE carried bar (2 -> 1) and the
  // losing short must NOT restart the full 3-bar pause. Pre-fix
  // replay inferred eligibility from the reason and returned 3.
  it("restores a replay loss pause only for pause-eligible closes", async () => {
    const series = [
      candle(100, 100, 100, 100, 0),
      candle(100, 102, 97, 102, 1),
      candle(100, 100, 100, 100, 2),
      candle(100, 100, 100, 100, 3),
      candle(100, 100, 100, 100, 4),
      candle(100, 100, 99, 99.5, 5),
    ];
    const rig = await ladderLiveRig(series);
    const opts: LadderPaperTradingOptions = {
      ...baseOptions({
        rungs: 1,
        stopRatio: 3,
        targetRatio: 10,
        gridPauseAfterLossBars: 3,
        maxDrawdownPct: 9,
      }),
      isLive: true,
      maxPositionPct: 100,
      productType: "USDT-FUTURES",
      marginMode: "isolated",
    };
    await Effect.runPromise(rig.repo.ensureTables());
    await Effect.runPromise(
      rig.repo.saveLadderState({
        ...freshLadderState(opts),
        capital: money(90),
        peakCapital: money(100),
        paused: 2,
        longBase: 100,
        longRungs: [
          {
            rungIndex: 1,
            side: "long",
            level: 99,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-long-pauseelig",
            positionFraction: 1,
          },
        ],
        shortBase: 100,
        shortRungs: [
          {
            rungIndex: 1,
            side: "short",
            level: 101,
            step: 1,
            filled: true,
            entryPrice: 100,
            entryBar: 0,
            entryTimestamp: 0,
            filledQty: 0.5,
            entryFillSource: "live" as const,
            entryOrderId: "seed-held-short-pauseelig",
            positionFraction: 0.5,
          },
        ],
        lastTimestamp: series[0]!.timestamp,
        updatedAt: series[0]!.timestamp,
      }),
    );
    let placeAttempts = 0;
    let closeCalls = 0;
    const adapter: FuturesExchangeAdapterService = {
      ...rig.adapter,
      placeOrder: (req) => {
        placeAttempts += 1;
        if (placeAttempts === 1) {
          // Ambiguous first failure aborts the batch AFTER both T1
          // recoveries persist (the T5 seed fill after the modeled
          // pause/drawdown re-anchor) — booking never runs.
          return Effect.fail(
            new ExchangeError("venue entry boom (test injection)"),
          );
        }
        return rig.adapter.placeOrder(req);
      },
      closePosition: (req) =>
        Effect.succeed({
          orderId: `venue-pauseelig-close-${(closeCalls += 1)}`,
          symbol: req.symbol,
          side: req.side,
          productType: req.productType,
          marginMode: req.marginMode,
          filledQty: req.size,
          // Long boundary stop books a PROFIT at 101 (modeled 97);
          // the short drawdown exit books a LOSS at 102.
          filledPrice: req.side === "buy" ? money(102) : money(101),
          fee: money(0),
          timestamp: new Date(),
        }),
    };
    const runIteration = () =>
      Effect.runPromise(
        runLadderPaperTradingIteration(opts).pipe(
          Effect.provideService(PaperTradingRepository, rig.repo),
          Effect.provideService(MarketDataGateway, rig.gateway),
          Effect.provideService(RiskGuard, rig.riskGuard),
          Effect.provideService(FuturesExchangeAdapter, adapter),
        ),
      );
    await runIteration();
    expect(placeAttempts).toBe(1);
    expect(closeCalls).toBe(2);
    const bookedAfter1 = rig.db
      .query("SELECT side FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string }>;
    expect(bookedAfter1).toEqual([]);
    const recoveries = await Effect.runPromise(
      rig.repo.listConfirmedCloseRecoveries!(
        "ladder",
        opts.exchange,
        opts.symbol,
      ),
    );
    expect(recoveries).toHaveLength(2);
    await runIteration();
    const trades = rig.db
      .query("SELECT side, rung_index FROM ladder_paper_trades ORDER BY rowid")
      .all() as Array<{ side: string; rung_index: number }>;
    expect(trades.map((t) => `${t.side}:${t.rung_index}`)).toEqual([
      "long:1",
      "short:1",
    ]);
    const saved = await Effect.runPromise(
      rig.repo.getLadderState(opts.exchange, opts.symbol, opts.timeframe),
    );
    // Replay consumed ONE carried bar for T1 (2 -> 1); the T2 pause
    // bar consumed it (1 -> 0)... then the flat drawdown re-anchor
    // on T3 stamps 3, T4 -> 2, and T5's carried-decremented bar
    // leaves 1 with its candidate still blocked (no second entry).
    // Pre-fix the drawdown loss restarted 3 on replay, so T5's
    // re-anchored seed would have SUBMITTED (placeAttempts 2,
    // paused 3, rung filled).
    expect(placeAttempts).toBe(1);
    expect(saved?.paused).toBe(1);
    expect(saved?.longRungs.find((r) => r.rungIndex === 1)?.filled).toBe(false);
    rig.db.close();
  });
});
