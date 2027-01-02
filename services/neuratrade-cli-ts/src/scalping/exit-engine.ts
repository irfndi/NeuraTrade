import {
  calculateScaleOutPriceThroughBlood,
  calibrateAtrStopMultiplierThroughBlood,
  checkRsiExitDecisionThroughBlood,
  checkRsiExitThroughBlood,
  computeExitLevelsThroughBlood,
} from "../blood/scalping.js";
import type { CandleLike } from "./types.js";
import type { SymbolStatistics } from "./symbol-stats.js";

export interface ExitEngineOptions {
  readonly side: "long" | "short";
  readonly entryPrice: number;
  readonly atr: number | null;
  readonly useAtr: boolean;
  readonly atrStopMultiplier: number;
  readonly atrRiskReward: number;
  readonly stopLossPct: number;
  readonly takeProfitPct: number;
  readonly scaleOutAtR: number;
  readonly candles: readonly CandleLike[];
  readonly volatilityLookback: number;
  readonly volatilityLowPct: number;
  readonly volatilityHighPct: number;
  readonly volatilityLowFactor: number;
  readonly volatilityHighFactor: number;
  readonly symbolStats?: SymbolStatistics;
  /** When true, stop/target distances are derived from per-symbol ATR%
   *  statistics instead of fixed percentages. */
  readonly useAdaptiveStops?: boolean;
  /** Stop distance as a multiple of the symbol's median ATR%. Default 1.0. */
  readonly adaptiveStopAtrMultiplier?: number;
  /** Risk:reward ratio applied to the adaptive stop distance. Default 2.0. */
  readonly adaptiveRiskReward?: number;
}

export interface ExitLevels {
  readonly stopLoss: number;
  readonly takeProfit: number;
  readonly scaleOutPrice: number | null;
}

/**
 * Pure function that computes stop-loss, take-profit and optional scale-out
 * levels for a scalping position.
 *
 * Blood is authoritative for the arithmetic and decision logic. This adapter
 * preserves the public TypeScript contract while `src/blood/scalping.ts`
 * marshals the inputs across the production native boundary.
 */
export function computeExitLevels(options: ExitEngineOptions): ExitLevels {
  return computeExitLevelsThroughBlood(options);
}

/**
 * Adjust the ATR stop multiplier based on the current ATR% relative to a
 * lookback window of ATR% percentiles. Blood performs the trailing true-range
 * calibration and percentile decision.
 */
export function calibrateAtrStopMultiplier(
  options: Pick<
    ExitEngineOptions,
    | "entryPrice"
    | "atr"
    | "candles"
    | "atrStopMultiplier"
    | "volatilityLookback"
    | "volatilityLowPct"
    | "volatilityHighPct"
    | "volatilityLowFactor"
    | "volatilityHighFactor"
  >,
): number {
  return calibrateAtrStopMultiplierThroughBlood(options);
}

/**
 * Return the price at which a partial scale-out should occur. The distance from
 * entry is `scaleOutAtR * |entryPrice - stopLoss|` in the profitable direction.
 */
export function calculateScaleOutPrice(
  entryPrice: number,
  stopLoss: number,
  scaleOutAtR: number,
  side: "long" | "short",
): number | null {
  return calculateScaleOutPriceThroughBlood(
    entryPrice,
    stopLoss,
    scaleOutAtR,
    side,
  );
}

export interface RsiExitOptions {
  readonly side: "long" | "short";
  readonly candles: readonly CandleLike[];
  readonly exitRsiPeriod?: number;
  readonly exitRsiLongLevel?: number;
  readonly exitRsiShortLevel?: number;
}

/**
 * Check whether an open position should be exited because RSI has normalized.
 * The still-TypeScript RSI indicator value is an input; Blood is authoritative
 * for the exit decision.
 */
export function checkRsiExit(options: RsiExitOptions): boolean {
  return checkRsiExitThroughBlood(options);
}

export interface RsiExitDecisionOptions {
  readonly side: "long" | "short";
  readonly rsi: number | null;
  readonly candleCount: number;
  readonly exitRsiPeriod?: number;
  readonly exitRsiLongLevel?: number;
  readonly exitRsiShortLevel?: number;
}

/**
 * Blood-authoritative RSI exit decision for callers that already maintain a
 * causal indicator series and therefore only need the threshold comparison.
 */
export function checkRsiExitDecision(options: RsiExitDecisionOptions): boolean {
  return checkRsiExitDecisionThroughBlood(options);
}
