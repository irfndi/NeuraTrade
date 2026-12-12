import { describe, expect, it } from "bun:test";
import { Effect, Result } from "effect";
import type { BacktestOptions } from "./backtest.js";
import { defaultComposerConfig } from "./composer.js";
import type { StrategyTemplateName } from "./strategy-library.js";
import type { ResolvedBacktestArgs } from "./strategy-profile.js";
import {
  BacktestEngine,
  BacktestEngineLive,
  StrategyLibrary,
  StrategyLibraryLive,
} from "./services.js";
import type { CandleLike } from "./types.js";

function makeCandles(
  count: number,
  baseClose = 100,
  trend: "up" | "down" | "flat" = "flat",
): CandleLike[] {
  const candles: CandleLike[] = [];
  let close = baseClose;
  for (let i = 0; i < count; i++) {
    const open = close;
    if (trend === "up") close *= 1.005;
    else if (trend === "down") close *= 0.995;
    const high = Math.max(open, close) * 1.002;
    const low = Math.min(open, close) * 0.998;
    candles.push({
      open,
      high,
      low,
      close,
      volume: 10,
      timestamp: new Date(Date.UTC(2026, 0, 1) + i * 60000),
    });
  }
  return candles;
}

function makeOscillatingCandles(
  count: number,
  mid = 100.5,
  amplitude = 0.5,
): CandleLike[] {
  const candles: CandleLike[] = [];
  for (let i = 0; i < count; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    const high = mid + amplitude * side + 0.05;
    const low = mid - amplitude * side - 0.05;
    const open = mid - (amplitude / 2) * side;
    const close = mid + (amplitude / 2) * side;
    candles.push({
      open,
      high,
      low,
      close,
      volume: 1,
      timestamp: new Date(Date.UTC(2026, 0, 1) + i * 15 * 60 * 1000),
    });
  }
  return candles;
}

function makeBacktestOptions(candles: CandleLike[]): BacktestOptions {
  return {
    symbol: "BTC/USDT",
    exchange: "binance",
    timeframe: "1h",
    candles,
    composerConfig: defaultComposerConfig,
    initialCapital: 10000,
    positionSizePct: 100,
    stopLossPct: 5,
    takeProfitPct: 10,
    feePct: 0.1,
    minConfidence: 0.1,
  };
}

describe("BacktestEngine", () => {
  it("runBacktest with a fraction-like fee still normalizes like the pure engine", async () => {
    const candles = makeCandles(120, 100, "up");
    const fractional = makeBacktestOptions(candles);
    const percent = { ...fractional, feePct: 0.1 };
    const withFraction = { ...fractional, feePct: 0.001 };

    const [fractionalResult, percentResult] = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* BacktestEngine;
        const a = yield* engine.runBacktest(withFraction);
        const b = yield* engine.runBacktest(percent);
        return [a, b] as const;
      }).pipe(Effect.provide(BacktestEngineLive)),
    );

    expect(fractionalResult.totalTrades).toBeGreaterThan(0);
    expect(percentResult.totalFeesPaid).toBeCloseTo(
      fractionalResult.totalFeesPaid,
      0,
    );
  });

  it("runLadderGridBacktest delegates to the pure engine with identical results", async () => {
    const candles = makeOscillatingCandles(300);
    const options = {
      rungs: 2,
      gridStepPct: 0.5,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.04,
      slippageBps: 1,
      initialCapital: 20,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const { runLadderGridBacktest } = await import("./ladder-grid.js");
    const expected = runLadderGridBacktest(candles, options);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* BacktestEngine;
        return yield* engine.runLadderGridBacktest(candles, options);
      }).pipe(Effect.provide(BacktestEngineLive)),
    );

    expect(result).toEqual(expected);
  });
});

describe("StrategyLibrary", () => {
  const baseArgs: Partial<ResolvedBacktestArgs> = {
    regimeMode: "trend",
  };

  it("buildBacktestArgsFromTemplate fails with a typed Error for unknown templates", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const library = yield* StrategyLibrary;
        return yield* Effect.result(
          library.buildBacktestArgsFromTemplate(
            "doesNotExist" as StrategyTemplateName,
            baseArgs,
          ),
        );
      }).pipe(Effect.provide(StrategyLibraryLive)),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(Error);
      expect(result.failure.message).toContain(
        "Unknown strategy template: doesNotExist",
      );
    }
  });

  it("buildComposerConfigFromTemplate fails with a typed Error for unknown templates", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const library = yield* StrategyLibrary;
        return yield* Effect.result(
          library.buildComposerConfigFromTemplate(
            "doesNotExist" as StrategyTemplateName,
          ),
        );
      }).pipe(Effect.provide(StrategyLibraryLive)),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(Error);
      expect(result.failure.message).toContain(
        "Unknown strategy template: doesNotExist",
      );
    }
  });
});
