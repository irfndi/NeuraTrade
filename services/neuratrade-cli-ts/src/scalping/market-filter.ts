import {
  passesDirectionalMarketFilterThroughBlood,
  passesMarketFiltersThroughBlood,
} from "../blood/scalping.js";
import type { CandleLike, ComposerThresholds, Direction } from "./types.js";
import type { IndicatorSeries } from "./indicators.js";

/**
 * Non-directional market-quality gate. Blood is authoritative for the filter
 * decision; the TypeScript adapter only marshals candles, order-book quality
 * inputs, thresholds, and the still-TypeScript indicator snapshot across the
 * production bridge.
 */
export function passesMarketFilters(
  candles: readonly CandleLike[],
  ob: {
    readonly spreadPercent: number;
    readonly bidDepth: number;
    readonly askDepth: number;
  },
  thresholds: ComposerThresholds,
  series?: IndicatorSeries,
): boolean {
  return passesMarketFiltersThroughBlood(candles, ob, thresholds, series);
}

/**
 * Directional market-quality gate. Blood decides whether the higher-timeframe
 * trend and DI balance align with the proposed entry direction.
 */
export function passesDirectionalMarketFilter(
  candles: readonly CandleLike[],
  direction: Direction,
  thresholds: ComposerThresholds,
  series?: IndicatorSeries,
): boolean {
  return passesDirectionalMarketFilterThroughBlood(
    candles,
    direction,
    thresholds,
    series,
  );
}
