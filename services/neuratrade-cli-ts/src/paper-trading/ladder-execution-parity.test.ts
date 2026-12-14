import { expect, describe, it } from "bun:test";
import type { CandleLike } from "../scalping/types.js";
import { runLadderGridBacktest } from "../scalping/ladder-grid.js";
import {
  advanceLadderBar,
  freshWorkingState,
  type LadderPaperTradingOptions,
} from "./ladder-engine.js";

/**
 * EXECUTION-PARITY GOLDEN DIFFERENTIAL (real-money readiness gate F1).
 *
 * The gate mandates replay-vs-backtest parity before any PASS: the deployed
 * incremental engine (`advanceLadderBar`) must reproduce the validated
 * backtest (`runLadderGridBacktest`) trade-for-trade on the same candle
 * window — trigger bar, fill price, exit reason, and PnL. This file is that
 * harness: any engine change that breaks the shared per-bar state machine
 * fails here with a per-trade diff.
 */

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

/** Oscillator: dips fill the long ladder, rallies take profit. */
function oscillatorSeries(): CandleLike[] {
  return [
    candle(100, 100, 100, 100, 0),
    candle(100, 101, 98.8, 99.0, 1),
    candle(99.0, 101.2, 99.0, 100.8, 2),
    candle(100.8, 100.8, 100.8, 100.8, 3),
    candle(100.8, 102.0, 100.5, 101.5, 4),
    candle(101.5, 101.5, 99.5, 99.8, 5),
    candle(99.8, 101.0, 99.6, 100.9, 6),
    candle(100.9, 102.2, 100.8, 102.0, 7),
    candle(102.0, 102.0, 100.9, 101.2, 8),
    candle(101.2, 101.8, 100.4, 100.6, 9),
  ];
}

/**
 * Two-sided pause case (review 6313499252 #3): 1% steps fill BOTH
 * sides on bar 1; bar 2 stops only the long (loss -> pause); bar 3
 * spikes to 104 and stops the held short WHILE paused. Both engines
 * must evaluate that held exit during the pause (entries blocked).
 */
function pausedTwoSidedSeries(): CandleLike[] {
  return [
    candle(100, 100, 100, 100, 0),
    candle(100, 102, 98, 100, 1),
    candle(100, 102, 96.5, 98, 2),
    candle(98, 104, 98, 103, 3),
    candle(103, 103, 103, 103, 4),
  ];
}

/**
 * Profitable held-stop pause case (review 6313965046 #4): bar 1
 * fills both sides; ~70 benign bars accrue funding on the held
 * short; bar 70 stops the long at a loss (pause = 3); bar 71 stops
 * the held short WHILE paused — its funding credit exceeds the
 * price loss, so the close is net-profitable and must NOT extend
 * the pause in either engine. Bars 72-73 burn the remaining pause;
 * bar 74 re-seeds and fills a long that bar 75 takes profit on —
 * observable only if both engines resume entries on the same bar.
 */
function profitablePausedStopSeries() {
  const series: CandleLike[] = [
    candle(100, 100, 100, 100, 0),
    candle(100, 102, 98, 100, 1),
  ];
  for (let i = 2; i < 70; i++) {
    series.push(candle(100, 100, 100, 100, i));
  }
  series.push(candle(100, 100, 96.5, 98, 70));
  series.push(candle(98, 104, 100, 103, 71));
  series.push(candle(100, 100, 100, 100, 72));
  series.push(candle(100, 100, 100, 100, 73));
  series.push(candle(100, 100, 98.9, 99.5, 74));
  series.push(candle(99.5, 109.5, 99.5, 109, 75));
  return { series, heldStopBar: 71, refillBar: 74, targetBar: 75 };
}

/** Downtrend then bounce: fills the short ladder, stops one side out. */
function stopOutSeries(): CandleLike[] {
  return [
    candle(100, 100, 100, 100, 0),
    candle(100, 100.5, 99.0, 99.2, 1),
    candle(99.2, 99.4, 97.8, 98.0, 2),
    candle(98.0, 98.6, 97.2, 98.4, 3),
    candle(98.4, 99.8, 98.2, 99.6, 4),
    candle(99.6, 100.8, 99.4, 100.6, 5),
    candle(100.6, 101.4, 100.4, 101.2, 6),
    candle(101.2, 101.6, 100.8, 101.0, 7),
  ];
}

interface EngineTrade {
  readonly side: string;
  readonly rungIndex: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly reason: string;
  readonly capitalAfter: number;
}

/** Step the incremental engine over the whole series and collect its trades. */
function engineTrades(
  candles: CandleLike[],
  opts: LadderPaperTradingOptions,
): EngineTrade[] {
  const w = freshWorkingState(opts.initialCapital);
  const trades: EngineTrade[] = [];
  for (let i = 1; i < candles.length; i++) {
    const events = advanceLadderBar(w, candles, i, opts, null);
    for (const close of events.closes) {
      trades.push({
        side: close.side,
        rungIndex: close.rungIndex,
        entryPrice: close.entryPrice,
        exitPrice: close.exitPrice,
        reason: close.reason,
        // The event's own capitalAfter snapshot — several rungs can close
        // on the same bar, so the working capital is end-of-bar for all.
        capitalAfter: Number(close.capitalAfter),
      });
    }
  }
  return trades;
}

function backtestTrades(
  candles: CandleLike[],
  opts: LadderPaperTradingOptions,
): EngineTrade[] {
  const r = runLadderGridBacktest(candles, opts);
  let capital = opts.initialCapital;
  return r.trades
    .filter((t) => t.exitReason !== "mark_to_market")
    .map((t) => {
      // pnlQuote is the trade's absolute PnL on the running capital, so the
      // golden capital trajectory compounds by accumulation.
      capital += t.pnlQuote ?? 0;
      return {
        side: t.side,
        rungIndex: t.rungIndex ?? -1,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        reason: t.exitReason ?? "unknown",
        capitalAfter: capital,
      };
    });
}

const baseOptions = (
  overrides: Partial<LadderPaperTradingOptions> = {},
): LadderPaperTradingOptions => ({
  exchange: "bybit",
  symbol: "TEST",
  timeframe: "15m",
  rungs: 1,
  gridStepPct: 1.0,
  gridMaxGrids: 3,
  gridPauseAfterLossBars: 0,
  feePct: 0.02,
  slippageBps: 2,
  initialCapital: 100,
  trendFilterPeriod: 0,
  leverage: 1,
  ...overrides,
});

describe("execution parity: backtest vs incremental engine (golden)", () => {
  const configs: readonly [string, CandleLike[], LadderPaperTradingOptions][] =
    [
      ["target oscillator, 1 rung", oscillatorSeries(), baseOptions()],
      [
        "target oscillator, 3 rungs",
        oscillatorSeries(),
        baseOptions({ rungs: 3 }),
      ],
      ["stop-out series", stopOutSeries(), baseOptions()],
      [
        "stop-out with stopRatio",
        stopOutSeries(),
        baseOptions({ stopRatio: 1.5 }),
      ],
      [
        "leveraged with max-hold",
        oscillatorSeries(),
        baseOptions({ leverage: 3, maxHoldBars: 2 }),
      ],
      [
        "taker exit fees",
        stopOutSeries(),
        baseOptions({ takerExitFeePct: 0.06 }),
      ],
      [
        "held short stops during long-loss pause",
        pausedTwoSidedSeries(),
        baseOptions({
          stopRatio: 2,
          targetRatio: 10,
          gridPauseAfterLossBars: 3,
        }),
      ],
    ];

  for (const [name, candles, opts] of configs) {
    it(`reproduces the backtest trade-for-trade: ${name}`, () => {
      const golden = backtestTrades(candles, opts);
      const replay = engineTrades(candles, opts);
      expect(replay.length).toBe(golden.length);
      for (let k = 0; k < Math.min(golden.length, replay.length); k++) {
        const g = golden[k];
        const r = replay[k];
        expect(r.side).toBe(g.side);
        expect(r.rungIndex).toBe(g.rungIndex);
        // Trigger bar parity is implied by trade ORDER and entry price:
        // the same level touched on the same bar produces the same
        // post-slippage entry.
        expect(r.entryPrice).toBeCloseTo(g.entryPrice, 8);
        expect(r.exitPrice).toBeCloseTo(g.exitPrice, 8);
        expect(r.reason).toBe(g.reason);
        expect(r.capitalAfter).toBeCloseTo(g.capitalAfter, 6);
      }
    });
  }

  it("does not extend a pause when a held short stops at a profit during it", () => {
    const { series, heldStopBar, refillBar, targetBar } =
      profitablePausedStopSeries();
    const opts = baseOptions({
      stopRatio: 2,
      targetRatio: 10,
      gridPauseAfterLossBars: 3,
      fundingRatePct8h: 2,
    });

    // Incremental: the held short's stop close is net-profitable
    // (funding credit included in its pnl) and the pause simply
    // decrements 3 -> 2 instead of resetting to 3.
    const w = freshWorkingState(opts.initialCapital);
    let heldStopPnl: number | undefined;
    let pausedAfterHeldStop: number | undefined;
    const replayTargetEntryTimestamps: number[] = [];
    for (let i = 1; i < series.length; i++) {
      const events = advanceLadderBar(w, series, i, opts, null);
      for (const close of events.closes) {
        if (i === heldStopBar) heldStopPnl = Number(close.pnl);
        if (close.side === "long" && close.reason === "target") {
          replayTargetEntryTimestamps.push(close.entryTimestamp);
        }
      }
      if (i === heldStopBar) pausedAfterHeldStop = w.paused;
    }
    expect(heldStopPnl).toBeGreaterThan(0);
    expect(pausedAfterHeldStop).toBe(2);
    expect(replayTargetEntryTimestamps).toEqual([
      series[refillBar]!.timestamp.getTime(),
    ]);

    // Backtest: same observable timing — the bar-74 long fill takes
    // profit on bar 75, which only happens if its pause also
    // expired without extension at the profitable held stop.
    const golden = runLadderGridBacktest(series, opts);
    // The held short's profitable stop must actually record on its
    // bar (review 6314283780 nit): without this, a backtest that
    // skipped the paused-bar exit could still pass via the long
    // target alone.
    const heldStop = golden.trades.find(
      (t) => t.side === "short" && t.exitReason === "stop",
    );
    expect(heldStop).toBeDefined();
    expect(heldStop?.exitBar).toBe(heldStopBar);
    const target = golden.trades.find(
      (t) =>
        t.side === "long" &&
        t.exitReason === "target" &&
        t.entryBar === refillBar,
    );
    expect(target).toBeDefined();
    expect(target?.exitBar).toBe(targetBar);
  });

  it("charges ADVERSE slippage on stop exits (losses are not understated)", () => {
    const opts = baseOptions({ slippageBps: 5 });
    const candles = stopOutSeries();
    const trades = engineTrades(candles, opts);
    const stops = trades.filter((t) => t.reason === "stop");
    for (const t of stops) {
      if (t.side === "long") {
        // Long stop sells BELOW the boundary.
        expect(t.exitPrice).toBeLessThan(
          t.entryPrice - candles[0].open * (opts.gridStepPct / 100) * 0.5,
        );
      } else {
        // Short stop buys ABOVE the boundary.
        expect(t.exitPrice).toBeGreaterThan(t.entryPrice);
      }
    }
    // And the backtest must agree with the engine on the same series.
    const golden = backtestTrades(candles, opts);
    expect(trades.length).toBe(golden.length);
  });

  it("accrues funding on held rungs identically in both engines", () => {
    const opts = baseOptions({ fundingRatePct8h: 0.01, maxHoldBars: 40 });
    const candles = oscillatorSeries();
    const golden = backtestTrades(candles, opts);
    const replay = engineTrades(candles, opts);
    expect(replay.length).toBe(golden.length);
    for (let k = 0; k < Math.min(golden.length, replay.length); k++) {
      expect(replay[k].capitalAfter).toBeCloseTo(golden[k].capitalAfter, 6);
    }
  });

  it("carries per-rung filledQty so closes send the entry size", () => {
    const opts = baseOptions({ rungs: 2 });
    const candles = oscillatorSeries();
    const w = freshWorkingState(opts.initialCapital);
    let sawQty: number | undefined;
    for (let i = 1; i < candles.length; i++) {
      const events = advanceLadderBar(w, candles, i, opts, null);
      for (const close of events.closes) {
        if (close.qty !== undefined && close.qty > 0) sawQty = close.qty;
      }
    }
    expect(sawQty).toBeDefined();
    expect(sawQty!).toBeGreaterThan(0);
  });
});
