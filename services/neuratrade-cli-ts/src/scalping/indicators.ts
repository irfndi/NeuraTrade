import type { CandleLike } from "./types.js";

/** Result of the ADX directional-movement indicator pass. */
export interface ADXResult {
  readonly adx: number | null;
  readonly plusDI: number | null;
  readonly minusDI: number | null;
}

export function calculateSMA(
  values: readonly number[],
  period: number,
): number[] {
  if (values.length === 0 || period <= 0) return [];

  const result: number[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) {
      sum -= values[i - period];
    }
    if (i >= period - 1) {
      result.push(sum / period);
    } else {
      result.push(NaN);
    }
  }
  return result;
}

export function calculateEMA(
  values: readonly number[],
  period: number,
): number[] {
  if (values.length === 0 || period <= 0) return [];

  const multiplier = 2 / (period + 1);
  const result: number[] = [];

  // Seed with SMA
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period) {
      sum += values[i];
      count += 1;
      if (i === period - 1) {
        const ema = sum / count;
        result.push(ema);
      } else {
        result.push(NaN);
      }
    } else {
      const ema = (values[i] - result[i - 1]) * multiplier + result[i - 1];
      result.push(ema);
    }
  }

  return result;
}

export function calculateRSI(
  candles: readonly CandleLike[],
  period = 14,
): number | null {
  const series = calculateRSISeries(candles, period);
  if (series.length === 0) return null;
  return series[series.length - 1];
}

export function calculateRSISeries(
  candles: readonly CandleLike[],
  period = 14,
): number[] {
  if (candles.length < period + 1) return [];

  let avgGain = 0;
  let avgLoss = 0;
  const result: number[] = [];

  for (let i = 1; i <= period; i++) {
    const change = candles[i].close - candles[i - 1].close;
    avgGain += Math.max(0, change);
    avgLoss += Math.max(0, -change);
  }

  avgGain /= period;
  avgLoss /= period;

  if (avgLoss === 0) {
    result.push(100);
  } else {
    const rs = avgGain / avgLoss;
    result.push(100 - 100 / (1 + rs));
  }

  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;
    const gain = Math.max(0, change);
    const loss = Math.max(0, -change);
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    if (avgLoss === 0) {
      result.push(100);
    } else {
      const rs = avgGain / avgLoss;
      result.push(100 - 100 / (1 + rs));
    }
  }

  return result;
}

export function calculateVolatility(
  candles: readonly CandleLike[],
): number | null {
  if (candles.length < 2) return null;
  const prev = candles[candles.length - 2].close;
  const curr = candles[candles.length - 1].close;
  if (prev === 0) return null;
  return Math.abs(curr - prev) / prev;
}

export function calculateATR(
  candles: readonly CandleLike[],
  period = 14,
): number | null {
  if (candles.length < period + 1) return null;

  const trValues: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose),
    );
    trValues.push(tr);
  }

  if (trValues.length < period) return null;

  let atr = 0;
  for (let i = 0; i < period; i++) {
    atr += trValues[i];
  }
  atr /= period;

  for (let i = period; i < trValues.length; i++) {
    atr = (atr * (period - 1) + trValues[i]) / period;
  }

  return atr;
}

export function calculateADX(
  candles: readonly CandleLike[],
  period = 14,
): ADXResult {
  if (candles.length < period * 2 + 1) {
    return { adx: null, plusDI: null, minusDI: null };
  }

  const plusDM: number[] = [];
  const minusDM: number[] = [];
  const trValues: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevHigh = candles[i - 1].high;
    const prevLow = candles[i - 1].low;
    const prevClose = candles[i - 1].close;

    const upMove = high - prevHigh;
    const downMove = prevLow - low;

    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);

    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose),
    );
    trValues.push(tr);
  }

  let smoothedPlusDM = 0;
  let smoothedMinusDM = 0;
  let smoothedTR = 0;

  for (let i = 0; i < period; i++) {
    smoothedPlusDM += plusDM[i];
    smoothedMinusDM += minusDM[i];
    smoothedTR += trValues[i];
  }

  const plusDIValues: number[] = [];
  const minusDIValues: number[] = [];
  const dxValues: number[] = [];

  for (let i = period; i < plusDM.length; i++) {
    smoothedPlusDM = (smoothedPlusDM * (period - 1)) / period + plusDM[i];
    smoothedMinusDM = (smoothedMinusDM * (period - 1)) / period + minusDM[i];
    smoothedTR = (smoothedTR * (period - 1)) / period + trValues[i];

    const plusDI = smoothedTR === 0 ? 0 : (smoothedPlusDM / smoothedTR) * 100;
    const minusDI = smoothedTR === 0 ? 0 : (smoothedMinusDM / smoothedTR) * 100;
    plusDIValues.push(plusDI);
    minusDIValues.push(minusDI);

    const dx =
      plusDI + minusDI === 0
        ? 0
        : (Math.abs(plusDI - minusDI) / (plusDI + minusDI)) * 100;
    dxValues.push(dx);
  }

  if (dxValues.length < period) {
    return { adx: null, plusDI: null, minusDI: null };
  }

  let adx = 0;
  for (let i = 0; i < period; i++) {
    adx += dxValues[i];
  }
  adx /= period;

  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  return {
    adx,
    plusDI: plusDIValues[plusDIValues.length - 1],
    minusDI: minusDIValues[minusDIValues.length - 1],
  };
}

export interface BollingerBands {
  readonly upper: number;
  readonly middle: number;
  readonly lower: number;
  readonly percentB: number;
}

export function calculateBollingerBands(
  candles: readonly CandleLike[],
  period = 20,
  stdDev = 2,
): BollingerBands | null {
  if (candles.length < period) return null;

  const closes = candles.slice(-period).map((c) => c.close);
  const sum = closes.reduce((a, b) => a + b, 0);
  const middle = sum / period;

  const variance =
    closes.reduce((acc, c) => acc + (c - middle) ** 2, 0) / period;
  const std = Math.sqrt(variance);

  const upper = middle + stdDev * std;
  const lower = middle - stdDev * std;

  const lastClose = candles[candles.length - 1].close;
  const range = upper - lower;
  const percentB = range === 0 ? 0.5 : (lastClose - lower) / range;

  return { upper, middle, lower, percentB };
}

function timeframeToMinutes(timeframe: string): number {
  const match = /^([0-9]+)([mhdwM])$/.exec(timeframe.trim());
  if (!match) return 60;
  const value = Number(match[1]);
  switch (match[2]) {
    case "m":
      return value;
    case "h":
      return value * 60;
    case "d":
      return value * 60 * 24;
    case "w":
      return value * 60 * 24 * 7;
    case "M":
      return value * 60 * 24 * 30;
    default:
      return 60;
  }
}

const MINUTES_PER_YEAR = 365 * 24 * 60;

/**
 * Annualized log-return volatility for the last `lookback` candles.
 * Returns 0 when there is insufficient data.
 */
export function calculateVolumeRatio(
  candles: readonly CandleLike[],
  lookback: number,
): number | null {
  if (lookback <= 0 || candles.length < lookback + 1) return null;
  const currentVolume = candles[candles.length - 1].volume;
  if (currentVolume === 0) return null;

  const window = candles.slice(-lookback - 1, -1);
  const avgVolume =
    window.reduce((sum, c) => sum + c.volume, 0) / window.length;
  if (avgVolume === 0) return null;

  return currentVolume / avgVolume;
}

export function calculateAnnualizedVolatility(
  candles: readonly CandleLike[],
  lookback: number,
  timeframe: string,
): number {
  if (lookback <= 0 || candles.length < lookback + 1) return 0;
  const window = candles.slice(-lookback - 1);
  const returns: number[] = [];
  for (let i = 1; i < window.length; i++) {
    const prev = window[i - 1].close;
    const curr = window[i].close;
    if (prev > 0 && curr > 0) {
      returns.push(Math.log(curr / prev));
    }
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(variance);
  const periodsPerYear = MINUTES_PER_YEAR / timeframeToMinutes(timeframe);
  return std * Math.sqrt(periodsPerYear) * 100;
}

/** ADX/DI snapshot at one bar in an aligned series (NaN = not yet valid). */
export interface AdxAtPoint {
  readonly adx: number;
  readonly plusDI: number;
  readonly minusDI: number;
}

/**
 * Precomputed indicator series over a fixed candle array.
 *
 * The legacy helpers recompute a full indicator pass over a trailing window
 * on every bar — O(window) per indicator per bar, plus a fresh closes array
 * per call. A backtest over `n` bars therefore costs O(n · window · kinds).
 * This class computes each requested series ONCE over the whole array
 * (O(n) per kind, typed arrays, no per-bar allocation) and serves O(1)
 * lookups at a movable cursor `index`.
 *
 * Semantics: each aligned value equals the legacy helper evaluated over the
 * prefix `candles[0..index]` — same seeds, same recurrence order (verified
 * against `calculateEMA/SMA/RSI/ATR/ADX` prefix calls). Callers that
 * previously passed a trailing window get bit-identical results while the
 * cursor stays within the window's span; a full-history backtest cursor
 * differs from the old sliding-window reseeding only by the Wilder/EMA
 * seed decay past the window (see `makeCausalSymbolStats` for the same
 * convergence argument already accepted for symbol stats).
 */
export class IndicatorSeries {
  /** Mutable cursor: bar index the `*At` accessors read. Set before each use. */
  index: number;
  readonly length: number;

  private readonly closes: Float64Array;
  private readonly highs: Float64Array;
  private readonly lows: Float64Array;
  private readonly volumes: Float64Array;
  private readonly cache = new Map<string, Float64Array>();

  constructor(candles: readonly CandleLike[]) {
    this.length = candles.length;
    this.index = candles.length - 1;
    this.closes = new Float64Array(candles.length);
    this.highs = new Float64Array(candles.length);
    this.lows = new Float64Array(candles.length);
    this.volumes = new Float64Array(candles.length);
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      this.closes[i] = c.close;
      this.highs[i] = c.high;
      this.lows[i] = c.low;
      this.volumes[i] = c.volume;
    }
  }

  private series(key: string, build: () => Float64Array): Float64Array {
    let hit = this.cache.get(key);
    if (hit === undefined) {
      hit = build();
      this.cache.set(key, hit);
    }
    return hit;
  }

  private at(values: Float64Array, back: number): number {
    const i = this.index - back;
    return i >= 0 && i < values.length ? values[i] : Number.NaN;
  }

  /** Aligned EMA series (NaN before the SMA seed bar), mirrors calculateEMA. */
  emaSeries(period: number): Float64Array {
    return this.series(`ema:${period}`, () => {
      const out = new Float64Array(this.length).fill(Number.NaN);
      if (period <= 0) return out;
      const multiplier = 2 / (period + 1);
      let sum = 0;
      const seedEnd = Math.min(period, this.length);
      for (let i = 0; i < seedEnd; i++) sum += this.closes[i];
      if (this.length >= period) {
        out[period - 1] = sum / period;
        for (let i = period; i < this.length; i++) {
          out[i] = (this.closes[i] - out[i - 1]) * multiplier + out[i - 1];
        }
      }
      return out;
    });
  }

  /** Aligned SMA series (NaN before period-1), mirrors calculateSMA. */
  smaSeries(period: number): Float64Array {
    return this.series(`sma:${period}`, () => {
      const out = new Float64Array(this.length).fill(Number.NaN);
      if (period <= 0) return out;
      let sum = 0;
      for (let i = 0; i < this.length; i++) {
        sum += this.closes[i];
        if (i >= period) sum -= this.closes[i - period];
        if (i >= period - 1) out[i] = sum / period;
      }
      return out;
    });
  }

  /** Aligned RSI series (NaN before bar `period`), mirrors calculateRSISeries. */
  rsiSeries(period: number): Float64Array {
    return this.series(`rsi:${period}`, () => {
      const out = new Float64Array(this.length).fill(Number.NaN);
      if (period <= 0 || this.length < period + 1) return out;
      let avgGain = 0;
      let avgLoss = 0;
      for (let i = 1; i <= period; i++) {
        const change = this.closes[i] - this.closes[i - 1];
        avgGain += Math.max(0, change);
        avgLoss += Math.max(0, -change);
      }
      avgGain /= period;
      avgLoss /= period;
      out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      for (let i = period + 1; i < this.length; i++) {
        const change = this.closes[i] - this.closes[i - 1];
        avgGain = (avgGain * (period - 1) + Math.max(0, change)) / period;
        avgLoss = (avgLoss * (period - 1) + Math.max(0, -change)) / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
      return out;
    });
  }

  private trueRangeAt(i: number): number {
    const high = this.highs[i];
    const low = this.lows[i];
    const prevClose = this.closes[i - 1];
    return Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose),
    );
  }

  /** Aligned ATR series (NaN before bar `period`), mirrors calculateATR. */
  atrSeries(period: number): Float64Array {
    return this.series(`atr:${period}`, () => {
      const out = new Float64Array(this.length).fill(Number.NaN);
      if (period <= 0 || this.length <= period) return out;
      let atr = 0;
      for (let i = 1; i <= period; i++) atr += this.trueRangeAt(i);
      atr /= period;
      out[period] = atr;
      for (let i = period + 1; i < this.length; i++) {
        atr = (atr * (period - 1) + this.trueRangeAt(i)) / period;
        out[i] = atr;
      }
      return out;
    });
  }

  /** Aligned ADX/DI series (NaN before valid), mirrors calculateADX prefixes. */
  adxSeries(period: number): {
    readonly adx: Float64Array;
    readonly plusDI: Float64Array;
    readonly minusDI: Float64Array;
  } {
    return this.adxAtSeries(period);
  }

  private readonly adxCache = new Map<
    number,
    {
      readonly adx: Float64Array;
      readonly plusDI: Float64Array;
      readonly minusDI: Float64Array;
    }
  >();

  private adxAtSeries(period: number): {
    readonly adx: Float64Array;
    readonly plusDI: Float64Array;
    readonly minusDI: Float64Array;
  } {
    let hit = this.adxCache.get(period);
    if (hit) return hit;
    const adx = new Float64Array(this.length).fill(Number.NaN);
    const plusDI = new Float64Array(this.length).fill(Number.NaN);
    const minusDI = new Float64Array(this.length).fill(Number.NaN);
    hit = { adx, plusDI, minusDI };
    this.adxCache.set(period, hit);
    if (period <= 0 || this.length < period * 2 + 1) return hit;

    let smoothedPlus = 0;
    let smoothedMinus = 0;
    let smoothedTR = 0;
    for (let i = 1; i <= period; i++) {
      const upMove = this.highs[i] - this.highs[i - 1];
      const downMove = this.lows[i - 1] - this.lows[i];
      smoothedPlus += upMove > downMove && upMove > 0 ? upMove : 0;
      smoothedMinus += downMove > upMove && downMove > 0 ? downMove : 0;
      smoothedTR += this.trueRangeAt(i);
    }

    let dxSum = 0;
    let dxCount = 0;
    let adxValue = 0;
    for (let i = period + 1; i < this.length; i++) {
      const upMove = this.highs[i] - this.highs[i - 1];
      const downMove = this.lows[i - 1] - this.lows[i];
      const plusDM = upMove > downMove && upMove > 0 ? upMove : 0;
      const minusDM = downMove > upMove && downMove > 0 ? downMove : 0;
      smoothedPlus = (smoothedPlus * (period - 1)) / period + plusDM;
      smoothedMinus = (smoothedMinus * (period - 1)) / period + minusDM;
      smoothedTR = (smoothedTR * (period - 1)) / period + this.trueRangeAt(i);
      const pdi = smoothedTR === 0 ? 0 : (smoothedPlus / smoothedTR) * 100;
      const mdi = smoothedTR === 0 ? 0 : (smoothedMinus / smoothedTR) * 100;
      const dx =
        pdi + mdi === 0 ? 0 : (Math.abs(pdi - mdi) / (pdi + mdi)) * 100;
      dxCount += 1;
      // calculateADX reports DI as null until the ADX itself is valid
      // (dxValues.length >= period) — mirror that validity window exactly.
      if (dxCount >= period) {
        plusDI[i] = pdi;
        minusDI[i] = mdi;
      }
      if (dxCount === period) {
        dxSum += dx;
        adxValue = dxSum / period;
        adx[i] = adxValue;
      } else if (dxCount > period) {
        adxValue = (adxValue * (period - 1) + dx) / period;
        adx[i] = adxValue;
      } else {
        dxSum += dx;
      }
    }
    return hit;
  }

  emaAt(period: number, back = 0): number {
    return this.at(this.emaSeries(period), back);
  }

  smaAt(period: number, back = 0): number {
    return this.at(this.smaSeries(period), back);
  }

  rsiAt(period: number, back = 0): number {
    return this.at(this.rsiSeries(period), back);
  }

  atrAt(period: number, back = 0): number {
    return this.at(this.atrSeries(period), back);
  }

  adxAt(period: number, back = 0): AdxAtPoint {
    const s = this.adxSeries(period);
    return {
      adx: this.at(s.adx, back),
      plusDI: this.at(s.plusDI, back),
      minusDI: this.at(s.minusDI, back),
    };
  }

  /** Bollinger bands over the `period` closes ending at the cursor. */
  bollinger(period = 20, stdDev = 2): BollingerBands | null {
    const i = this.index;
    if (period <= 0 || i + 1 < period) return null;
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += this.closes[k];
    const middle = sum / period;
    let variance = 0;
    for (let k = i - period + 1; k <= i; k++) {
      const d = this.closes[k] - middle;
      variance += d * d;
    }
    variance /= period;
    const std = Math.sqrt(variance);
    const upper = middle + stdDev * std;
    const lower = middle - stdDev * std;
    const range = upper - lower;
    const percentB = range === 0 ? 0.5 : (this.closes[i] - lower) / range;
    return { upper, middle, lower, percentB };
  }

  /** Volume ratio at the cursor, mirroring calculateVolumeRatio. */
  volumeRatio(lookback: number): number | null {
    const i = this.index;
    if (lookback <= 0 || i + 1 < lookback + 1) return null;
    const currentVolume = this.volumes[i];
    if (currentVolume === 0) return null;
    let sum = 0;
    for (let k = i - lookback; k < i; k++) sum += this.volumes[k];
    const avgVolume = sum / lookback;
    if (avgVolume === 0) return null;
    return currentVolume / avgVolume;
  }
}
