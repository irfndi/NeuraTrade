import { getBloodBridge, BloodBridgeError } from "./bridge.js";
import {
  calculateADX,
  calculateATR,
  calculateBollingerBands,
  calculateEMA,
  calculateRSI,
  type IndicatorSeries,
} from "../scalping/indicators.js";
import type {
  CandleLike,
  ComposerThresholds,
  Direction,
} from "../scalping/types.js";
import type {
  ExitEngineOptions,
  RsiExitOptions,
} from "../scalping/exit-engine.js";
import type { SymbolStatistics } from "../scalping/symbol-stats.js";

type WireValue =
  | string
  | number
  | boolean
  | null
  | readonly WireValue[]
  | { readonly [key: string]: WireValue };
type WireObject = { readonly [key: string]: WireValue };

function evaluate(request: WireObject) {
  return getBloodBridge().evaluateScalping(
    new TextEncoder().encode(JSON.stringify(request)),
  );
}

function candleRows(candles: readonly CandleLike[]): readonly number[][] {
  return candles.map((candle) => [
    candle.timestamp.getTime(),
    candle.open,
    candle.high,
    candle.low,
    candle.close,
    candle.volume,
  ]);
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value)
    ? value
    : null;
}

function valueOr(value: number | undefined, fallback: number): number {
  return value ?? fallback;
}

function sessionMinutes(value: string | undefined): number {
  if (!value) return -1;
  const [hours, minutes] = value.split(":").map(Number);
  if ([hours, minutes].some((part) => Number.isNaN(part))) return -1;
  return hours * 60 + minutes;
}

function wireStats(stats: SymbolStatistics | undefined): WireValue {
  if (!stats) return null;
  return {
    atr14Pct: stats.atr14Pct,
    atrPctMedian: stats.atrPctMedian,
    atrPct20: stats.atrPct20,
    atrPct80: stats.atrPct80,
    annualizedVolatility: stats.annualizedVolatility,
    adx14: stats.adx14,
    isTrending: stats.isTrending,
    volumeRatio: stats.volumeRatio,
    sampleSize: stats.sampleSize,
  };
}

interface HigherTimeframeRelation {
  readonly up: boolean | null;
  readonly equal: boolean | null;
}

function higherTimeframeRelation(
  candles: readonly CandleLike[],
  thresholds: ComposerThresholds,
  series: IndicatorSeries | undefined,
): HigherTimeframeRelation {
  const fastPeriod = thresholds.trendFilterFastPeriod ?? 0;
  const slowPeriod = thresholds.trendFilterSlowPeriod ?? 0;
  if (fastPeriod <= 0 || slowPeriod <= 0) return { up: null, equal: null };
  if (candles.length < slowPeriod + 1) return { up: null, equal: null };

  let lastFast: number;
  let lastSlow: number;
  if (series) {
    lastFast = series.emaAt(fastPeriod);
    lastSlow = series.emaAt(slowPeriod);
  } else {
    const closes = candles.map((candle) => candle.close);
    const fastEma = calculateEMA(closes, fastPeriod);
    const slowEma = calculateEMA(closes, slowPeriod);
    lastFast = fastEma[fastEma.length - 1];
    lastSlow = slowEma[slowEma.length - 1];
  }
  if (
    !Number.isFinite(lastFast) ||
    !Number.isFinite(lastSlow) ||
    lastSlow === 0
  ) {
    return { up: null, equal: null };
  }
  return { up: lastFast > lastSlow, equal: lastFast === lastSlow };
}

function marketFilterNeeds(thresholds: ComposerThresholds) {
  const adaptiveStats =
    thresholds.useAdaptiveMarketFilters === true
      ? thresholds.symbolStats
      : undefined;
  const maxAtrPct = adaptiveStats
    ? valueOr(adaptiveStats.atrPct80, 0)
    : valueOr(thresholds.atrMaxPctOfPrice, 0);
  const minAtrPct = adaptiveStats
    ? valueOr(adaptiveStats.atrPct20, 0)
    : valueOr(thresholds.atrMinPctOfPrice, 0);
  return {
    needsAtr: maxAtrPct > 0 || minAtrPct > 0,
    needsAdx: valueOr(thresholds.adxMin, 0) > 0,
    needsBollinger:
      valueOr(thresholds.bollingerEntryMinPct, 0) <
      valueOr(thresholds.bollingerEntryMaxPct, 0),
  };
}

function adxSnapshot(
  enabled: boolean,
  candles: readonly CandleLike[],
  series: IndicatorSeries | undefined,
) {
  if (!enabled) return null;
  const point = series ? series.adxAt(14) : calculateADX(candles, 14);
  const adx = finiteOrNull(point.adx);
  const plusDI = finiteOrNull(point.plusDI);
  const minusDI = finiteOrNull(point.minusDI);
  if (adx === null || plusDI === null || minusDI === null) return null;
  return { adx, plusDI, minusDI };
}

function atrSnapshot(
  enabled: boolean,
  candles: readonly CandleLike[],
  series: IndicatorSeries | undefined,
) {
  if (!enabled) return null;
  const seriesAtr = series?.atrAt(14);
  return seriesAtr === undefined
    ? finiteOrNull(calculateATR(candles, 14))
    : finiteOrNull(seriesAtr);
}

function bollingerSnapshot(
  enabled: boolean,
  candles: readonly CandleLike[],
  series: IndicatorSeries | undefined,
) {
  if (!enabled) return null;
  const bb = series
    ? series.bollinger(20)
    : calculateBollingerBands(candles, 20);
  if (
    bb === null ||
    ![bb.upper, bb.middle, bb.lower, bb.percentB].every(Number.isFinite)
  ) {
    return null;
  }
  return {
    upper: bb.upper,
    middle: bb.middle,
    lower: bb.lower,
    percentB: bb.percentB,
  };
}

function marketSnapshot(
  candles: readonly CandleLike[],
  thresholds: ComposerThresholds,
  series: IndicatorSeries | undefined,
  includeHigherTimeframe = true,
) {
  const needs = marketFilterNeeds(thresholds);
  const higherTimeframe = includeHigherTimeframe
    ? higherTimeframeRelation(candles, thresholds, series)
    : { up: null, equal: null };
  return {
    adx: adxSnapshot(needs.needsAdx, candles, series),
    atr: atrSnapshot(needs.needsAtr, candles, series),
    bollinger: bollingerSnapshot(needs.needsBollinger, candles, series),
    higherTimeframe: higherTimeframe.up,
    higherTimeframeEqual: higherTimeframe.equal,
  };
}

function marketWireCandles(
  candles: readonly CandleLike[],
  thresholds: ComposerThresholds,
): readonly CandleLike[] {
  const volumeLookback = Math.max(
    0,
    Math.floor(valueOr(thresholds.volumeLookback, 0)),
  );
  let required = 1;
  if (valueOr(thresholds.volumeMinRatio, 0) > 0) {
    required = Math.max(required, volumeLookback + 1);
  }
  if (valueOr(thresholds.adxMin, 0) > 0) required = Math.max(required, 28);
  if (valueOr(thresholds.minEfficiencyRatio, 0) > 0) {
    required = Math.max(required, 15);
  }
  return candles.length <= required
    ? candles
    : candles.slice(candles.length - required);
}

const MARKET_FILTER_SCALAR_LEN = 34;

function requiredFinite(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new BloodBridgeError(
      "invalid_request",
      `Blood scalping ${label} must be finite`,
    );
  }
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BloodBridgeError(
      "invalid_request",
      `Blood scalping ${label} must be a non-negative safe integer`,
    );
  }
  return value;
}

function marketCandleArrays(rows: readonly CandleLike[]) {
  const closes = new Float64Array(rows.length);
  const volumes = new Float64Array(rows.length);
  for (const [index, candle] of rows.entries()) {
    closes[index] = requiredFinite(candle.close, "candle close");
    volumes[index] = requiredFinite(candle.volume, "candle volume");
  }
  return { closes, volumes };
}

function writeMarketInputScalars(
  rows: readonly CandleLike[],
  ob: {
    readonly spreadPercent: number;
    readonly bidDepth: number;
    readonly askDepth: number;
  },
  scalars: Float64Array,
): void {
  scalars[0] = requiredFinite(
    rows[rows.length - 1].timestamp.getTime(),
    "timestamp",
  );
  scalars[1] = requiredFinite(ob.spreadPercent, "spread percent");
  scalars[2] = requiredFinite(ob.bidDepth, "bid depth");
  scalars[3] = requiredFinite(ob.askDepth, "ask depth");
}

function writeSymbolStatsScalars(
  stats: SymbolStatistics | undefined,
  scalars: Float64Array,
): void {
  if (stats === undefined) return;
  scalars[13] = 1;
  scalars[14] = requiredFinite(stats.atrPct20, "symbol ATR percentile 20");
  scalars[15] = requiredFinite(stats.atrPct80, "symbol ATR percentile 80");
}

function writeAdxThresholdScalar(
  thresholds: ComposerThresholds,
  scalars: Float64Array,
): void {
  if (thresholds.adxMin === undefined) return;
  scalars[16] = 1;
  scalars[17] = requiredFinite(thresholds.adxMin, "minimum ADX");
}

function writeThresholdScalars(
  thresholds: ComposerThresholds,
  scalars: Float64Array,
): void {
  scalars[4] = requiredFinite(
    valueOr(thresholds.volumeMinRatio, 0),
    "volume minimum ratio",
  );
  scalars[5] = nonNegativeInteger(
    valueOr(thresholds.volumeLookback, 20),
    "volume lookback",
  );
  scalars[6] = requiredFinite(
    valueOr(thresholds.maxSpreadPct, 0),
    "maximum spread",
  );
  scalars[7] = requiredFinite(
    valueOr(thresholds.minLiquidity, 0),
    "minimum liquidity",
  );
  scalars[8] = sessionMinutes(thresholds.sessionStart);
  scalars[9] = sessionMinutes(thresholds.sessionEnd);
  scalars[10] = requiredFinite(
    valueOr(thresholds.atrMaxPctOfPrice, 0),
    "maximum ATR percent",
  );
  scalars[11] = requiredFinite(
    valueOr(thresholds.atrMinPctOfPrice, 0),
    "minimum ATR percent",
  );
  scalars[12] = thresholds.useAdaptiveMarketFilters === true ? 1 : 0;
  writeSymbolStatsScalars(thresholds.symbolStats, scalars);
  writeAdxThresholdScalar(thresholds, scalars);
  scalars[18] = requiredFinite(
    valueOr(thresholds.minEfficiencyRatio, 0),
    "minimum efficiency ratio",
  );
  scalars[19] = requiredFinite(
    valueOr(thresholds.bollingerEntryMinPct, 0),
    "Bollinger minimum percent",
  );
  scalars[20] = requiredFinite(
    valueOr(thresholds.bollingerEntryMaxPct, 0),
    "Bollinger maximum percent",
  );
  scalars[29] = nonNegativeInteger(
    valueOr(thresholds.trendFilterFastPeriod, 0),
    "trend filter fast period",
  );
  scalars[30] = nonNegativeInteger(
    valueOr(thresholds.trendFilterSlowPeriod, 0),
    "trend filter slow period",
  );
}

function writeSnapshotScalars(
  snapshot: ReturnType<typeof marketSnapshot>,
  scalars: Float64Array,
): void {
  if (snapshot.atr !== null) {
    scalars[21] = 1;
    scalars[22] = requiredFinite(snapshot.atr, "ATR");
  }
  if (snapshot.adx !== null) {
    scalars[23] = 1;
    scalars[24] = requiredFinite(snapshot.adx.adx, "ADX");
    scalars[25] = requiredFinite(snapshot.adx.plusDI, "plus DI");
    scalars[26] = requiredFinite(snapshot.adx.minusDI, "minus DI");
  }
  if (snapshot.bollinger !== null) {
    scalars[27] = 1;
    scalars[28] = requiredFinite(
      snapshot.bollinger.percentB,
      "Bollinger percentB",
    );
  }
  if (snapshot.higherTimeframe !== null) {
    scalars[31] = 1;
    scalars[32] = snapshot.higherTimeframe ? 1 : 0;
  }
  if (snapshot.higherTimeframeEqual !== null) {
    scalars[33] = snapshot.higherTimeframeEqual ? 1 : 0;
  }
}

function marketEvaluationBits(
  candles: readonly CandleLike[],
  ob: {
    readonly spreadPercent: number;
    readonly bidDepth: number;
    readonly askDepth: number;
  },
  thresholds: ComposerThresholds,
  series: IndicatorSeries | undefined,
  includeHigherTimeframe: boolean,
): number {
  const rows = marketWireCandles(candles, thresholds);
  if (rows.length === 0) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood scalping market evaluation requires at least one candle",
    );
  }
  const { closes, volumes } = marketCandleArrays(rows);
  const scalars = new Float64Array(MARKET_FILTER_SCALAR_LEN);
  writeMarketInputScalars(rows, ob, scalars);
  writeThresholdScalars(thresholds, scalars);
  writeSnapshotScalars(
    marketSnapshot(candles, thresholds, series, includeHigherTimeframe),
    scalars,
  );
  return getBloodBridge().evaluateScalpingMarket(closes, volumes, scalars);
}

export function passesMarketFiltersThroughBlood(
  candles: readonly CandleLike[],
  ob: {
    readonly spreadPercent: number;
    readonly bidDepth: number;
    readonly askDepth: number;
  },
  thresholds: ComposerThresholds,
  series?: IndicatorSeries,
): boolean {
  return (
    (marketEvaluationBits(candles, ob, thresholds, series, false) & 1) === 1
  );
}

export function passesDirectionalMarketFilterThroughBlood(
  candles: readonly CandleLike[],
  direction: Direction,
  thresholds: ComposerThresholds,
  series?: IndicatorSeries,
): boolean {
  const bits = marketEvaluationBits(
    candles,
    { spreadPercent: 0, bidDepth: 0, askDepth: 0 },
    thresholds,
    series,
    true,
  );
  if (direction === "buy") return (bits & 2) === 2;
  if (direction === "sell") return (bits & 4) === 4;
  return true;
}

function exitWireBase(options: ExitEngineOptions) {
  return {
    side: options.side,
    entryPrice: options.entryPrice,
    atr: options.atr,
    useAtr: options.useAtr,
    atrStopMultiplier: options.atrStopMultiplier,
    atrRiskReward: options.atrRiskReward,
    stopLossPct: options.stopLossPct,
    takeProfitPct: options.takeProfitPct,
    scaleOutAtR: options.scaleOutAtR,
    candles: candleRows(options.candles),
    volatilityLookback: options.volatilityLookback,
    volatilityLowPct: options.volatilityLowPct,
    volatilityHighPct: options.volatilityHighPct,
    volatilityLowFactor: options.volatilityLowFactor,
    volatilityHighFactor: options.volatilityHighFactor,
    symbolStats: wireStats(options.symbolStats),
    useAdaptiveStops: options.useAdaptiveStops === true,
    adaptiveStopAtrMultiplier: options.adaptiveStopAtrMultiplier ?? 1,
    adaptiveRiskReward: options.adaptiveRiskReward ?? 2,
  };
}

export function computeExitLevelsThroughBlood(options: ExitEngineOptions) {
  const response = evaluate({
    type: "exit_levels",
    ...exitWireBase(options),
  });
  if (response.kind !== "exit_levels") {
    throw new BloodBridgeError(
      "invalid_response",
      `Blood exit levels returned ${response.kind}`,
    );
  }
  return {
    stopLoss: response.stop_loss,
    takeProfit: response.take_profit,
    scaleOutPrice: response.scale_out_price,
  };
}

export interface BloodAtrCalibrationInput {
  readonly entryPrice: number;
  readonly atr: number | null;
  readonly candles: readonly CandleLike[];
  readonly atrStopMultiplier: number;
  readonly volatilityLookback: number;
  readonly volatilityLowPct: number;
  readonly volatilityHighPct: number;
  readonly volatilityLowFactor: number;
  readonly volatilityHighFactor: number;
}

export function calibrateAtrStopMultiplierThroughBlood(
  options: BloodAtrCalibrationInput,
): number {
  const response = evaluate({
    type: "atr_calibration",
    entryPrice: options.entryPrice,
    atr: options.atr,
    candles: candleRows(options.candles),
    atrStopMultiplier: options.atrStopMultiplier,
    volatilityLookback: options.volatilityLookback,
    volatilityLowPct: options.volatilityLowPct,
    volatilityHighPct: options.volatilityHighPct,
    volatilityLowFactor: options.volatilityLowFactor,
    volatilityHighFactor: options.volatilityHighFactor,
  });
  if (response.kind !== "atr_calibration") {
    throw new BloodBridgeError(
      "invalid_response",
      `Blood ATR calibration returned ${response.kind}`,
    );
  }
  return response.multiplier;
}

export function calculateScaleOutPriceThroughBlood(
  entryPrice: number,
  stopLoss: number,
  scaleOutAtR: number,
  side: "long" | "short",
): number | null {
  const response = evaluate({
    type: "scale_out_price",
    entryPrice,
    stopLoss,
    scaleOutAtR,
    side,
  });
  if (response.kind !== "scale_out_price") {
    throw new BloodBridgeError(
      "invalid_response",
      `Blood scale-out price returned ${response.kind}`,
    );
  }
  return response.price;
}

export interface BloodRsiExitDecisionInput {
  readonly side: "long" | "short";
  readonly rsi: number | null;
  readonly candleCount: number;
  readonly exitRsiPeriod?: number;
  readonly exitRsiLongLevel?: number;
  readonly exitRsiShortLevel?: number;
}

export function checkRsiExitDecisionThroughBlood(
  options: BloodRsiExitDecisionInput,
): boolean {
  return getBloodBridge().checkRsiExit(
    options.side,
    options.rsi,
    options.exitRsiPeriod ?? 0,
    options.exitRsiLongLevel ?? 0,
    options.exitRsiShortLevel ?? 0,
    options.candleCount,
  );
}

export function checkRsiExitThroughBlood(options: RsiExitOptions): boolean {
  const period = options.exitRsiPeriod ?? 0;
  const rsi =
    period > 0 && options.candles.length >= period + 1
      ? calculateRSI(options.candles, period)
      : null;
  return getBloodBridge().checkRsiExit(
    options.side,
    rsi,
    period,
    options.exitRsiLongLevel ?? 0,
    options.exitRsiShortLevel ?? 0,
    options.candles.length,
  );
}
