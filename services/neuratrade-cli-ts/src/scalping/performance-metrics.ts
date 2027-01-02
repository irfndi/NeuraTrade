/**
 * Blood-authoritative performance metric adapters. They may throw
 * `BloodBridgeError` when the production native bridge is missing, unloadable,
 * ABI-incompatible, trapped, or poisoned by a native contract violation; the
 * CLI checks the bridge once at startup.
 */
import {
  computePerformanceMetricsThroughBlood,
  robustnessScoreThroughBlood,
} from "../blood/research-math.js";
import type { BacktestResult, BacktestTrade } from "./backtest.js";

/** Extended performance metrics for a backtest result. */
export interface BacktestMetrics {
  readonly profitFactor: number;
  readonly expectancy: number;
  readonly averageRMultiple: number;
  readonly sortinoRatio: number;
  readonly calmarRatio: number;
  readonly maxConsecutiveLosses: number;
  readonly averageTradeDurationHours: number;
  readonly timeInMarketPct: number;
}

export interface ComputePerformanceMetricsInput {
  readonly trades: readonly BacktestTrade[];
  readonly initialCapital: number;
  readonly maxDrawdownPct: number;
  readonly totalReturnPct: number;
  readonly candleSpanMs: number;
  readonly riskFreeRate?: number;
}

/**
 * Compute advanced performance metrics from backtest trades. The mathematical
 * implementation is authoritative in Blood; this module is the Bun adapter
 * that flattens trade objects across the `bun:ffi` boundary.
 */
export function computePerformanceMetrics(
  input: ComputePerformanceMetricsInput,
): BacktestMetrics {
  return computePerformanceMetricsThroughBlood({
    trades: input.trades.map((trade) => ({
      pnl: trade.pnl,
      pnlPct: trade.pnlPct,
      initialRiskPct: trade.initialRiskPct,
      entryMs: trade.entryTime.getTime(),
      exitMs: trade.exitTime.getTime(),
    })),
    initialCapital: input.initialCapital,
    maxDrawdownPct: input.maxDrawdownPct,
    totalReturnPct: input.totalReturnPct,
    candleSpanMs: input.candleSpanMs,
    riskFreeRate: input.riskFreeRate,
  });
}

/**
 * Compute a composite robustness score for a backtest result. The score is
 * authoritative in Blood and clamped to [-100, 100].
 */
export function robustnessScore(result: BacktestResult): number {
  return robustnessScoreThroughBlood({
    totalReturnPct: result.totalReturnPct,
    maxDrawdownPct: result.maxDrawdownPct,
    sharpeRatio: result.sharpeRatio,
    totalTrades: result.totalTrades,
    profitFactor: result.metrics.profitFactor,
    expectancy: result.metrics.expectancy,
  });
}
