import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  composeSignal,
  defaultComposerConfig,
} from "../services/neuratrade-cli-ts/src/scalping/composer.js";
import {
  checkRsiExit,
  computeExitLevels,
} from "../services/neuratrade-cli-ts/src/scalping/exit-engine.js";
import {
  calculateADX,
  calculateATR,
  calculateBollingerBands,
  calculateEMA,
  calculateRSI,
  calculateRSISeries,
  calculateSMA,
  calculateVolatility,
  calculateVolumeRatio,
  IndicatorSeries,
} from "../services/neuratrade-cli-ts/src/scalping/indicators.js";
import type { SymbolStatistics } from "../services/neuratrade-cli-ts/src/scalping/symbol-stats.js";
import type {
  CandleLike,
  ComposerConfig,
  ComposerWeights,
  OrderBookMetricsInput,
  ScalpingSignal,
} from "../services/neuratrade-cli-ts/src/scalping/types.js";

export const fixtureFile = new URL(
  "../fixtures/scalping-signal-parity/scenarios.json",
  import.meta.url,
);

type CandleRow = readonly [number, number, number, number, number, number];
type FundingRow = readonly [number, number];
type JsonObject = Record<string, unknown>;

type ComposerInput = {
  exchange: string;
  symbol: string;
  timeframe: string;
  candles: CandleRow[];
  orderbook: {
    exchange?: string;
    symbol?: string;
    spread: number;
    spreadPercent: number;
    bidDepth: number;
    askDepth: number;
    imbalance: number;
    midPrice: number;
    timestamp: number;
  };
  config: ComposerConfig;
  fundingRates?: FundingRow[];
  useSeries?: boolean;
};

type ComposerCase = {
  name: string;
  input: ComposerInput;
  expected: unknown;
};

type ExitInput = {
  kind: "levels" | "rsi";
  side: "long" | "short";
  entryPrice?: number;
  atr?: number | null;
  useAtr?: boolean;
  atrStopMultiplier?: number;
  atrRiskReward?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  scaleOutAtR?: number;
  candles: CandleRow[];
  volatilityLookback?: number;
  volatilityLowPct?: number;
  volatilityHighPct?: number;
  volatilityLowFactor?: number;
  volatilityHighFactor?: number;
  symbolStats?: SymbolStatistics;
  useAdaptiveStops?: boolean;
  adaptiveStopAtrMultiplier?: number;
  adaptiveRiskReward?: number;
  exitRsiPeriod?: number;
  exitRsiLongLevel?: number;
  exitRsiShortLevel?: number;
};

type ExitCase = {
  name: string;
  input: ExitInput;
  expected: unknown;
};

type FixtureFile = {
  version: 1;
  tolerance: number;
  composer: ComposerCase[];
  exit: ExitCase[];
};

function candles(rows: readonly CandleRow[]): CandleLike[] {
  return rows.map(([timestamp, open, high, low, close, volume]) => ({
    timestamp: new Date(timestamp),
    open,
    high,
    low,
    close,
    volume,
  }));
}

function orderbook(input: ComposerInput): OrderBookMetricsInput {
  return {
    exchange: input.orderbook.exchange ?? input.exchange,
    symbol: input.orderbook.symbol ?? input.symbol,
    spread: input.orderbook.spread,
    spreadPercent: input.orderbook.spreadPercent,
    bidDepth: input.orderbook.bidDepth,
    askDepth: input.orderbook.askDepth,
    imbalance: input.orderbook.imbalance,
    midPrice: input.orderbook.midPrice,
    timestamp: new Date(input.orderbook.timestamp),
  };
}

export function normalizeSignal(signal: ScalpingSignal | null): unknown {
  if (signal === null) return null;
  return {
    exchange: signal.exchange,
    symbol: signal.symbol,
    direction: signal.direction,
    confidence: signal.confidence,
    components: signal.components.map((component) => ({
      name: component.name,
      description: component.description,
      value: component.value,
      signal: component.signal,
      strength: component.strength,
      weight: component.weight,
    })),
    microstructure: {
      spread: signal.microstructure.spread,
      spreadPercent: signal.microstructure.spreadPercent,
      bidDepth: signal.microstructure.bidDepth,
      askDepth: signal.microstructure.askDepth,
      imbalance: signal.microstructure.imbalance,
      midPrice: signal.microstructure.midPrice,
      timestamp: signal.microstructure.timestamp.getTime(),
    },
    attributionWeights: signal.attributionWeights,
    metadata: signal.metadata,
  };
}

export function observeComposer(input: ComposerInput): unknown {
  const candleList = candles(input.candles);
  const series = input.useSeries ? new IndicatorSeries(candleList) : undefined;
  return normalizeSignal(
    composeSignal(
      {
        exchange: input.exchange,
        symbol: input.symbol,
        timeframe: input.timeframe,
        candles: candleList,
        fundingRates: input.fundingRates?.map(([timestamp, fundingRate]) => ({
          exchange: input.exchange,
          symbol: input.symbol,
          fundingRate,
          timestamp: new Date(timestamp),
        })),
      },
      orderbook(input),
      input.config,
      undefined,
      series,
    ),
  );
}

export function observeExit(input: ExitInput): unknown {
  const candleList = candles(input.candles);
  if (input.kind === "rsi") {
    return {
      exit: checkRsiExit({
        side: input.side,
        candles: candleList,
        exitRsiPeriod: input.exitRsiPeriod,
        exitRsiLongLevel: input.exitRsiLongLevel,
        exitRsiShortLevel: input.exitRsiShortLevel,
      }),
    };
  }
  return computeExitLevels({
    side: input.side,
    entryPrice: input.entryPrice ?? 0,
    atr: input.atr ?? null,
    useAtr: input.useAtr ?? false,
    atrStopMultiplier: input.atrStopMultiplier ?? 1,
    atrRiskReward: input.atrRiskReward ?? 2,
    stopLossPct: input.stopLossPct ?? 0,
    takeProfitPct: input.takeProfitPct ?? 0,
    scaleOutAtR: input.scaleOutAtR ?? 0,
    candles: candleList,
    volatilityLookback: input.volatilityLookback ?? 0,
    volatilityLowPct: input.volatilityLowPct ?? 20,
    volatilityHighPct: input.volatilityHighPct ?? 80,
    volatilityLowFactor: input.volatilityLowFactor ?? 1,
    volatilityHighFactor: input.volatilityHighFactor ?? 1,
    symbolStats: input.symbolStats,
    useAdaptiveStops: input.useAdaptiveStops,
    adaptiveStopAtrMultiplier: input.adaptiveStopAtrMultiplier,
    adaptiveRiskReward: input.adaptiveRiskReward,
  });
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" &&
    !Number.isNaN(value) &&
    Number.isFinite(value)
    ? value
    : null;
}

function last(values: readonly number[], back = 0): number | null {
  return finiteOrNull(values[values.length - 1 - back]);
}

function sessionMinutes(value: string | undefined): number {
  if (!value) return -1;
  const [hours, minutes] = value.split(":").map(Number);
  if ([hours, minutes].some((part) => Number.isNaN(part))) return -1;
  return hours * 60 + minutes;
}

function effectiveThresholds(
  thresholds: ComposerConfig["thresholds"],
): JsonObject {
  return {
    spreadTightPct: thresholds.spreadTightPct,
    spreadModeratePct: thresholds.spreadModeratePct,
    spreadWidePct: thresholds.spreadWidePct,
    imbalanceWeak: thresholds.imbalanceWeak,
    imbalanceStrong: thresholds.imbalanceStrong,
    volatilityLowPct: thresholds.volatilityLowPct,
    volatilityModeratePct: thresholds.volatilityModeratePct,
    volatilityHighPct: thresholds.volatilityHighPct,
    trendWeakPct: thresholds.trendWeakPct,
    trendStrongPct: thresholds.trendStrongPct,
    liquidityMedium: thresholds.liquidityMedium,
    liquidityStrong: thresholds.liquidityStrong,
    rsiPeriod: thresholds.rsiPeriod ?? 14,
    rsiOversoldStrong: thresholds.rsiOversoldStrong ?? 30,
    rsiOversoldMedium: thresholds.rsiOversoldMedium,
    rsiOverboughtMedium: thresholds.rsiOverboughtMedium,
    rsiOverboughtStrong: thresholds.rsiOverboughtStrong ?? 70,
    adxStrongTrend: thresholds.adxStrongTrend,
    adxWeakTrend: thresholds.adxWeakTrend,
    adxMin: thresholds.adxMin ?? null,
    atrMaxPctOfPrice: thresholds.atrMaxPctOfPrice,
    atrMinPctOfPrice: thresholds.atrMinPctOfPrice ?? 0,
    bollingerEntryMaxPct: thresholds.bollingerEntryMaxPct,
    bollingerEntryMinPct: thresholds.bollingerEntryMinPct,
    minConfidenceSpread: thresholds.minConfidenceSpread,
    regimeMode:
      thresholds.regimeMode === "reversion"
        ? 1
        : thresholds.regimeMode === "breakout"
          ? 2
          : 0,
    breakoutLookback: thresholds.breakoutLookback ?? 20,
    breakoutVolumeMinRatio: thresholds.breakoutVolumeMinRatio ?? 1.2,
    breakoutAdxMin: thresholds.breakoutAdxMin ?? 20,
    trendFilterFastPeriod: thresholds.trendFilterFastPeriod ?? 0,
    trendFilterSlowPeriod: thresholds.trendFilterSlowPeriod ?? 0,
    trendFilterPeriod: thresholds.trendFilterPeriod ?? 200,
    entryRsiLongThreshold: thresholds.entryRsiLongThreshold ?? 10,
    entryRsiShortThreshold: thresholds.entryRsiShortThreshold ?? 90,
    fundingBiasThreshold: thresholds.fundingBiasThreshold ?? 0.0001,
    useFunding: thresholds.useFunding === true,
    volumeMinRatio: thresholds.volumeMinRatio ?? 0,
    volumeLookback: thresholds.volumeLookback ?? 20,
    minConfluence: thresholds.minConfluence ?? 0,
    minCategoryConfluence: thresholds.minCategoryConfluence ?? 0,
    entryCandleConfirm: thresholds.entryCandleConfirm === true,
    momentumConfirmBars: thresholds.momentumConfirmBars ?? 0,
    directionalOnly: thresholds.directionalOnly === true,
    rsiFollowTrend: thresholds.rsiFollowTrend === true,
    strictAgreement: thresholds.strictAgreement === true,
    maxSpreadPct: thresholds.maxSpreadPct ?? 0,
    minLiquidity: thresholds.minLiquidity ?? 0,
    sessionStartMinutes: sessionMinutes(thresholds.sessionStart),
    sessionEndMinutes: sessionMinutes(thresholds.sessionEnd),
    minEfficiencyRatio: thresholds.minEfficiencyRatio ?? 0,
    useAdaptiveMarketFilters: thresholds.useAdaptiveMarketFilters === true,
    trendSignalStyle: thresholds.trendSignalStyle === "cross" ? 1 : 0,
    trendFastPeriod: thresholds.trendFastPeriod ?? 9,
    trendSlowPeriod: thresholds.trendSlowPeriod ?? 21,
    symbolStats: thresholds.symbolStats ?? null,
  };
}

function effectiveEnabled(
  enabled: ComposerConfig["enabled"],
): JsonObject | null {
  if (!enabled) return null;
  return {
    spread: enabled.spread !== false,
    imbalance: enabled.imbalance !== false,
    volatility: enabled.volatility !== false,
    trend: enabled.trend !== false,
    liquidity: enabled.liquidity !== false,
    rsi: enabled.rsi !== false,
    rsiPullback: enabled.rsiPullback !== false,
    emaPullback: enabled.emaPullback !== false,
    regime: enabled.regime !== false,
    funding: enabled.funding !== false,
    connorsRsi2: enabled.connorsRsi2 !== false,
  };
}

function higherTimeframeTrend(
  candleList: readonly CandleLike[],
  thresholds: ComposerConfig["thresholds"],
  series: IndicatorSeries | undefined,
): boolean | null {
  const fastPeriod = thresholds.trendFilterFastPeriod ?? 50;
  const slowPeriod = thresholds.trendFilterSlowPeriod ?? 100;
  if (candleList.length < slowPeriod + 1) return null;
  let lastFast: number;
  let lastSlow: number;
  if (series && fastPeriod > 0 && slowPeriod > 0) {
    lastFast = series.emaAt(fastPeriod);
    lastSlow = series.emaAt(slowPeriod);
  } else {
    const closes = candleList.map((candle) => candle.close);
    const fastEma = calculateEMA(closes, fastPeriod);
    const slowEma = calculateEMA(closes, slowPeriod);
    lastFast = fastEma[fastEma.length - 1];
    lastSlow = slowEma[slowEma.length - 1];
  }
  if (Number.isNaN(lastFast) || Number.isNaN(lastSlow) || lastSlow === 0) {
    return null;
  }
  return lastFast > lastSlow;
}

function snapshotForComposer(input: ComposerInput): JsonObject {
  const candleList = candles(input.candles);
  const closes = candleList.map((candle) => candle.close);
  const thresholds = input.config.thresholds;
  const series = input.useSeries ? new IndicatorSeries(candleList) : undefined;
  const fastPeriod = thresholds.trendFastPeriod ?? 9;
  const slowPeriod = thresholds.trendSlowPeriod ?? 21;
  const emaFast = series ? null : calculateEMA(closes, fastPeriod);
  const emaSlow = series ? null : calculateEMA(closes, slowPeriod);
  const rsiPeriod = thresholds.rsiPeriod ?? 14;
  const legacyRsi = series ? null : calculateRSISeries(candleList, rsiPeriod);
  const trendFilterPeriod = thresholds.trendFilterPeriod ?? 200;
  const legacyTrendSma = series
    ? null
    : calculateSMA(closes, trendFilterPeriod);
  const adx = series ? series.adxAt(14) : calculateADX(candleList, 14);
  const adxValues = [
    finiteOrNull(adx.adx),
    finiteOrNull(adx.plusDI),
    finiteOrNull(adx.minusDI),
  ];
  const atr = series
    ? finiteOrNull(series.atrAt(14))
    : finiteOrNull(calculateATR(candleList, 14));
  const bollinger = series
    ? series.bollinger(20, 2)
    : calculateBollingerBands(candleList, 20);
  const volumeLookback = thresholds.volumeLookback ?? 20;
  const rsiPrevious =
    series && series.index >= rsiPeriod + 5
      ? [1, 2, 3, 4, 5].map((back) =>
          finiteOrNull(series.rsiAt(rsiPeriod, back)),
        )
      : !series && legacyRsi && legacyRsi.length >= 6
        ? legacyRsi.slice(-6, -1).map((value) => finiteOrNull(value))
        : [];
  return {
    volatility: finiteOrNull(calculateVolatility(candleList)),
    trendFast: series
      ? finiteOrNull(series.emaAt(fastPeriod))
      : last(emaFast ?? []),
    trendSlow: series
      ? finiteOrNull(series.emaAt(slowPeriod))
      : last(emaSlow ?? []),
    trendFastPrev: series
      ? finiteOrNull(series.emaAt(fastPeriod, 1))
      : last(emaFast ?? [], 1),
    trendSlowPrev: series
      ? finiteOrNull(series.emaAt(slowPeriod, 1))
      : last(emaSlow ?? [], 1),
    rsi: series
      ? finiteOrNull(series.rsiAt(rsiPeriod))
      : finiteOrNull(calculateRSI(candleList, rsiPeriod)),
    rsiPrevious,
    rsi2: series
      ? finiteOrNull(series.rsiAt(2))
      : finiteOrNull(calculateRSI(candleList, 2)),
    trendFilterSma: series
      ? finiteOrNull(series.smaAt(trendFilterPeriod))
      : last(legacyTrendSma ?? []),
    adx: adxValues.every((value) => value !== null)
      ? { adx: adxValues[0], plusDI: adxValues[1], minusDI: adxValues[2] }
      : null,
    atr,
    bollinger: bollinger
      ? {
          upper: bollinger.upper,
          middle: bollinger.middle,
          lower: bollinger.lower,
          percentB: bollinger.percentB,
        }
      : null,
    volumeRatio: series
      ? finiteOrNull(series.volumeRatio(volumeLookback))
      : finiteOrNull(calculateVolumeRatio(candleList, volumeLookback)),
    higherTimeframe: higherTimeframeTrend(candleList, thresholds, series),
  };
}

function composerWire(input: ComposerInput): JsonObject {
  return {
    type: "composer",
    synthetic:
      input.exchange === "synthetic" ||
      (input.orderbook.exchange ?? input.exchange) === "synthetic",
    exchange: input.exchange,
    symbol: input.symbol,
    timeframe: input.timeframe,
    candles: input.candles,
    orderbook: input.orderbook,
    config: {
      weights: input.config.weights,
      enabled: effectiveEnabled(input.config.enabled),
      thresholds: effectiveThresholds(input.config.thresholds),
    },
    snapshot: snapshotForComposer(input),
    fundingRates: input.fundingRates ?? [],
  };
}

function statsWire(stats: SymbolStatistics | undefined): JsonObject | null {
  if (!stats) return null;
  return { ...stats };
}

function exitWire(input: ExitInput): JsonObject {
  const candleList = candles(input.candles);
  const base: JsonObject = {
    type: input.kind,
    side: input.side,
    candles: input.candles,
  };
  if (input.kind === "rsi") {
    return {
      ...base,
      rsi: finiteOrNull(calculateRSI(candleList, input.exitRsiPeriod ?? 0)),
      exitRsiPeriod: input.exitRsiPeriod ?? 0,
      exitRsiLongLevel: input.exitRsiLongLevel ?? 0,
      exitRsiShortLevel: input.exitRsiShortLevel ?? 0,
    };
  }
  return {
    ...base,
    entryPrice: input.entryPrice ?? 0,
    atr: input.atr ?? null,
    useAtr: input.useAtr ?? false,
    atrStopMultiplier: input.atrStopMultiplier ?? 1,
    atrRiskReward: input.atrRiskReward ?? 2,
    stopLossPct: input.stopLossPct ?? 0,
    takeProfitPct: input.takeProfitPct ?? 0,
    scaleOutAtR: input.scaleOutAtR ?? 0,
    volatilityLookback: input.volatilityLookback ?? 0,
    volatilityLowPct: input.volatilityLowPct ?? 20,
    volatilityHighPct: input.volatilityHighPct ?? 80,
    volatilityLowFactor: input.volatilityLowFactor ?? 1,
    volatilityHighFactor: input.volatilityHighFactor ?? 1,
    symbolStats: statsWire(input.symbolStats),
    useAdaptiveStops: input.useAdaptiveStops === true,
    adaptiveStopAtrMultiplier: input.adaptiveStopAtrMultiplier ?? 1,
    adaptiveRiskReward: input.adaptiveRiskReward ?? 2,
  };
}

function expandConfig(overrides: {
  weights?: Partial<ComposerWeights>;
  thresholds?: Partial<ComposerConfig["thresholds"]>;
  enabled?: ComposerConfig["enabled"];
}): ComposerConfig {
  return {
    weights: { ...defaultComposerConfig.weights, ...overrides.weights },
    thresholds: {
      ...defaultComposerConfig.thresholds,
      ...overrides.thresholds,
    },
    enabled: overrides.enabled ?? defaultComposerConfig.enabled,
  };
}

function omitDirectionalTrendFilterPeriods(
  config: ComposerConfig,
): ComposerConfig {
  const thresholds = { ...config.thresholds };
  delete thresholds.trendFilterFastPeriod;
  delete thresholds.trendFilterSlowPeriod;
  return { ...config, thresholds };
}

type ComparisonPathSegment = string | number;

const exactNumericKeys = new Set([
  "timestamp",
  "candleCount",
  "sampleSize",
  "maxBarsInTrade",
  "rsiPeriod",
  "breakoutLookback",
  "trendFilterFastPeriod",
  "trendFilterSlowPeriod",
  "trendFilterPeriod",
  "volumeLookback",
  "minConfluence",
  "minCategoryConfluence",
  "momentumConfirmBars",
  "trendFastPeriod",
  "trendSlowPeriod",
  "exitRsiPeriod",
  "volatilityLookback",
  "adaptiveLookback",
]);

function nearestPathKey(
  path: readonly ComparisonPathSegment[],
): string | undefined {
  for (let index = path.length - 1; index >= 0; index--) {
    const segment = path[index];
    if (typeof segment === "string") return segment;
  }
  return undefined;
}

function exactNumericPath(path: readonly ComparisonPathSegment[]): boolean {
  const key = nearestPathKey(path);
  if (key === undefined) return false;
  if (exactNumericKeys.has(key)) return true;
  return (
    path[path.length - 1] === 0 && (key === "candles" || key === "fundingRates")
  );
}

function numericClose(
  a: number,
  b: number,
  tolerance: number,
  exact: boolean,
): boolean {
  if (Object.is(a, b) || (a === 0 && b === 0)) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b) || exact) return false;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= tolerance * scale;
}

function deepEqual(
  a: unknown,
  b: unknown,
  tolerance = 0,
  path: readonly ComparisonPathSegment[] = [],
): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return numericClose(a, b, tolerance, exactNumericPath(path));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((value, index) =>
        deepEqual(value, b[index], tolerance, [...path, index]),
      )
    );
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a as JsonObject;
    const right = b as JsonObject;
    const keys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return (
      deepEqual(keys, rightKeys, tolerance, path) &&
      keys.every((key) =>
        deepEqual(left[key], right[key], tolerance, [...path, key]),
      )
    );
  }
  return Object.is(a, b);
}

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type CaseCoverage = {
  name: string;
  input: unknown;
};

function duplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}

function coverageFailures(
  kind: string,
  specs: readonly CaseCoverage[],
  entries: readonly CaseCoverage[],
  tolerance: number,
): string[] {
  const failures: string[] = [];
  const specNames = specs.map((spec) => spec.name);
  const entryNames = entries.map((entry) => entry.name);
  const specDuplicates = duplicateNames(specNames);
  const entryDuplicates = duplicateNames(entryNames);
  if (specDuplicates.length > 0) {
    failures.push(
      `${kind} generated spec duplicates: ${specDuplicates.join(", ")}`,
    );
  }
  if (entryDuplicates.length > 0) {
    failures.push(`${kind} fixture duplicates: ${entryDuplicates.join(", ")}`);
  }

  const specByName = new Map<string, CaseCoverage>();
  for (const spec of specs) specByName.set(spec.name, spec);
  const entryByName = new Map<string, CaseCoverage>();
  for (const entry of entries) entryByName.set(entry.name, entry);

  const missing = specNames.filter((name) => !entryByName.has(name));
  const unexpected = entryNames.filter((name) => !specByName.has(name));
  if (missing.length > 0) {
    failures.push(`${kind} coverage missing: ${missing.join(", ")}`);
  }
  if (unexpected.length > 0) {
    failures.push(`${kind} coverage unexpected: ${unexpected.join(", ")}`);
  }

  for (const spec of specs) {
    const entry = entryByName.get(spec.name);
    if (
      entry &&
      !deepEqual(jsonRoundTrip(spec.input), entry.input, tolerance)
    ) {
      failures.push(`${kind}/${spec.name} input changed from generated spec`);
    }
  }
  return failures;
}

function readFixtures(): FixtureFile {
  return JSON.parse(readFileSync(fixtureFile, "utf8")) as FixtureFile;
}

function writeFixtures(fixtures: FixtureFile): void {
  const path = fileURLToPath(fixtureFile);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const temporaryPath = join(
    directory,
    `.scenarios.json.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(fixtures, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

let randomState = 1;
function random(): number {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
  return randomState / 2 ** 32;
}

function makeCandles(options: {
  seed: number;
  count: number;
  base?: number;
  drift?: number;
  wave?: number;
  noise?: number;
  volume?: number;
}): CandleRow[] {
  randomState = options.seed >>> 0;
  const base = options.base ?? 100;
  const drift = options.drift ?? 0;
  const wave = options.wave ?? 0.001;
  const noise = options.noise ?? 0.0005;
  const rows: CandleRow[] = [];
  let close = base;
  const start = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let index = 0; index < options.count; index++) {
    const open = close;
    const cyclical = Math.sin(index / 5) * wave;
    const randomMove = (random() - 0.5) * 2 * noise;
    close = Math.max(0.01, open * (1 + drift + cyclical + randomMove));
    const spread = Math.max(Math.abs(close - open), open * 0.0002);
    const high = Math.max(open, close) + spread * (0.3 + random() * 0.4);
    const low = Math.max(
      0.01,
      Math.min(open, close) - spread * (0.3 + random() * 0.4),
    );
    const volume = (options.volume ?? 1000) * (0.7 + random() * 0.8);
    rows.push([start + index * 300_000, open, high, low, close, volume]);
  }
  return rows;
}

function defaultOrderbook(
  candleRows: readonly CandleRow[],
): ComposerInput["orderbook"] {
  const last = candleRows[candleRows.length - 1];
  const midPrice = last?.[4] ?? 100;
  return {
    spread: midPrice * 0.0002,
    spreadPercent: 0.0002,
    bidDepth: 70,
    askDepth: 55,
    imbalance: 0.12,
    midPrice,
    timestamp: last?.[0] ?? Date.UTC(2026, 0, 1),
  };
}

function composerSpec(
  name: string,
  candleRows: CandleRow[],
  configOverrides: Parameters<typeof expandConfig>[0] = {},
  overrides: Partial<ComposerInput> = {},
): Omit<ComposerCase, "expected"> {
  const input: ComposerInput = {
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: candleRows,
    orderbook: defaultOrderbook(candleRows),
    config: expandConfig(configOverrides),
    ...overrides,
  };
  return { name, input };
}

function buildComposerSpecs(): Omit<ComposerCase, "expected">[] {
  const trend = makeCandles({
    seed: 11,
    count: 180,
    drift: 0.0007,
    wave: 0.0003,
    noise: 0.0002,
  });
  const chop = makeCandles({
    seed: 23,
    count: 180,
    drift: 0,
    wave: 0.0025,
    noise: 0.001,
  });
  const falling = makeCandles({
    seed: 37,
    count: 180,
    drift: -0.0006,
    wave: 0.0004,
    noise: 0.0003,
  });
  return [
    composerSpec("default-trend", trend, {}, { useSeries: true }),
    composerSpec("insufficient-candles", trend.slice(0, 1)),
    composerSpec(
      "synthetic-renormalizes-orderbook",
      falling,
      {},
      { exchange: "synthetic" },
    ),
    composerSpec("disabled-components-renormalize", trend, {
      enabled: {
        spread: false,
        imbalance: false,
        liquidity: false,
        rsi: false,
      },
    }),
    composerSpec(
      "funding-contrarian",
      trend,
      {
        weights: {
          spread: 0,
          imbalance: 0,
          volatility: 0,
          liquidity: 0,
          rsi: 0,
          funding: 0.7,
          trend: 0.2,
          regime: 0.1,
        },
        thresholds: {
          useFunding: true,
          fundingBiasThreshold: 0.0001,
          trendFilterFastPeriod: 0,
          trendFilterSlowPeriod: 0,
        },
      },
      {
        fundingRates: [
          [trend[0][0], 0.00005],
          [trend[trend.length - 1][0] - 60_000, 0.00045],
        ],
      },
    ),
    composerSpec("mean-reversion-regime", chop, {
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        liquidity: 0,
        regime: 0.8,
        rsi: 0.2,
        trend: 0,
      },
      thresholds: {
        regimeMode: "reversion",
        bollingerEntryMinPct: 0.15,
        bollingerEntryMaxPct: 0.85,
        adxWeakTrend: 10,
        trendFilterFastPeriod: 0,
        trendFilterSlowPeriod: 0,
      },
    }),
    composerSpec("directional-only-filter", chop, {
      thresholds: { directionalOnly: true, volatilityHighPct: 0.0001 },
    }),
    composerSpec("session-filter-blocked", trend, {
      thresholds: { sessionStart: "23:00", sessionEnd: "23:30" },
    }),
    composerSpec(
      "strict-confluence",
      falling,
      {
        thresholds: {
          strictAgreement: true,
          minConfluence: 2,
          minCategoryConfluence: 2,
          entryCandleConfirm: true,
          momentumConfirmBars: 3,
        },
      },
      { useSeries: true },
    ),
  ];
}

function buildExitSpecs(): Omit<ExitCase, "expected">[] {
  const calm = makeCandles({
    seed: 51,
    count: 80,
    drift: 0.0001,
    wave: 0.0004,
    noise: 0.0002,
  });
  const volatile = makeCandles({
    seed: 67,
    count: 120,
    drift: -0.0001,
    wave: 0.003,
    noise: 0.002,
  });
  const fallingRsi = makeCandles({
    seed: 73,
    count: 40,
    drift: -0.004,
    wave: 0,
    noise: 0,
  });
  const stats: SymbolStatistics = {
    atr14Pct: 0.006,
    atrPctMedian: 0.005,
    atrPct20: 0.003,
    atrPct80: 0.009,
    annualizedVolatility: 0.4,
    adx14: 24,
    isTrending: true,
    volumeRatio: 1.2,
    sampleSize: 80,
  };
  return [
    {
      name: "fixed-long-scale-out",
      input: {
        kind: "levels",
        side: "long",
        entryPrice: 100,
        atr: null,
        useAtr: false,
        atrStopMultiplier: 1.5,
        atrRiskReward: 2,
        stopLossPct: 0.8,
        takeProfitPct: 1.6,
        scaleOutAtR: 1,
        candles: calm,
        volatilityLookback: 0,
        volatilityLowPct: 20,
        volatilityHighPct: 80,
        volatilityLowFactor: 0.8,
        volatilityHighFactor: 1.3,
      },
    },
    {
      name: "fixed-short",
      input: {
        kind: "levels",
        side: "short",
        entryPrice: 100,
        atr: null,
        useAtr: false,
        atrStopMultiplier: 1.5,
        atrRiskReward: 2,
        stopLossPct: 0.7,
        takeProfitPct: 1.4,
        scaleOutAtR: 0,
        candles: calm,
        volatilityLookback: 0,
        volatilityLowPct: 20,
        volatilityHighPct: 80,
        volatilityLowFactor: 1,
        volatilityHighFactor: 1,
      },
    },
    {
      name: "atr-calibrated-long",
      input: {
        kind: "levels",
        side: "long",
        entryPrice: 100,
        atr: 0.9,
        useAtr: true,
        atrStopMultiplier: 1.4,
        atrRiskReward: 2.2,
        stopLossPct: 0.8,
        takeProfitPct: 1.6,
        scaleOutAtR: 1.25,
        candles: volatile,
        volatilityLookback: 40,
        volatilityLowPct: 25,
        volatilityHighPct: 75,
        volatilityLowFactor: 0.75,
        volatilityHighFactor: 1.35,
      },
    },
    {
      name: "adaptive-short",
      input: {
        kind: "levels",
        side: "short",
        entryPrice: 120,
        atr: 0.8,
        useAtr: true,
        atrStopMultiplier: 1.4,
        atrRiskReward: 2,
        stopLossPct: 0.8,
        takeProfitPct: 1.6,
        scaleOutAtR: 0.8,
        candles: volatile,
        volatilityLookback: 40,
        volatilityLowPct: 25,
        volatilityHighPct: 75,
        volatilityLowFactor: 0.75,
        volatilityHighFactor: 1.35,
        symbolStats: stats,
        useAdaptiveStops: true,
        adaptiveStopAtrMultiplier: 1.2,
        adaptiveRiskReward: 2.5,
      },
    },
    {
      name: "rsi-exit-long-true",
      input: {
        kind: "rsi",
        side: "long",
        candles: makeCandles({
          seed: 71,
          count: 40,
          drift: 0.004,
          wave: 0,
          noise: 0,
        }),
        exitRsiPeriod: 14,
        exitRsiLongLevel: 60,
        exitRsiShortLevel: 40,
      },
    },
    {
      name: "rsi-exit-long-false",
      input: {
        kind: "rsi",
        side: "long",
        candles: fallingRsi,
        exitRsiPeriod: 14,
        exitRsiLongLevel: 60,
        exitRsiShortLevel: 40,
      },
    },
    {
      name: "rsi-exit-short-true",
      input: {
        kind: "rsi",
        side: "short",
        candles: fallingRsi,
        exitRsiPeriod: 14,
        exitRsiLongLevel: 60,
        exitRsiShortLevel: 40,
      },
    },
    {
      name: "rsi-exit-disabled",
      input: {
        kind: "rsi",
        side: "short",
        candles: calm,
        exitRsiPeriod: 0,
        exitRsiLongLevel: 60,
        exitRsiShortLevel: 40,
      },
    },
  ];
}

type BloodCase = {
  label: string;
  wire: JsonObject;
  expected: unknown;
};

function bloodRowCells(line: string): string[] {
  return line.endsWith(",") ? line.slice(0, -1).split(",") : line.split(",");
}

function rowCell(cells: readonly string[], index: number, row: string): string {
  const cell: string | undefined = cells[index];
  if (cell === undefined) {
    throw new Error(`bad Blood ${row} row: missing cell ${index}`);
  }
  return cell;
}

function readBits(cell: string): number {
  if (!/^\d+$/.test(cell)) {
    throw new Error(`bad Blood numeric cell: ${cell}`);
  }
  const bits = BigInt(cell);
  if (bits > 18_446_744_073_709_551_615n) {
    throw new Error(`Blood numeric cell exceeds u64: ${cell}`);
  }
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setBigUint64(0, bits, false);
  return view.getFloat64(0);
}

function readCount(cell: string, label: string): number {
  if (!/^\d+$/.test(cell)) {
    throw new Error(`bad Blood ${label}: ${cell}`);
  }
  const count = Number(cell);
  if (!Number.isSafeInteger(count)) {
    throw new Error(`bad Blood ${label}: ${cell}`);
  }
  return count;
}

function readToken(
  cell: string,
  values: readonly string[],
  label: string,
): string {
  if (!values.includes(cell)) {
    throw new Error(`bad Blood ${label}: ${cell}`);
  }
  return cell;
}

function readText(cell: string, label: string): string {
  if (cell.length % 2 !== 0 || !/^[0-9a-f]*$/.test(cell)) {
    throw new Error(`bad Blood ${label}: ${cell}`);
  }
  return Buffer.from(cell, "hex").toString("utf8");
}

function parseBloodComposer(line: string): unknown {
  const cells = bloodRowCells(line);
  if (cells[0] === "none") {
    if (cells.length !== 1) {
      throw new Error(
        `bad Blood composer row: none expects 1 cell, got ${cells.length}`,
      );
    }
    return null;
  }
  if (cells[0] !== "decision")
    throw new Error(`bad Blood composer row: ${line}`);

  let index = 1;
  const exchange = readText(rowCell(cells, index++, "composer"), "exchange");
  const symbol = readText(rowCell(cells, index++, "composer"), "symbol");
  const direction = readToken(
    rowCell(cells, index++, "composer"),
    ["buy", "sell", "hold"],
    "composer direction",
  );
  const confidence = readBits(rowCell(cells, index++, "composer"));
  const componentCount = readCount(
    rowCell(cells, index++, "composer"),
    "composer component count",
  );
  if (componentCount > cells.length) {
    throw new Error(
      `bad Blood composer row: component count ${componentCount} exceeds row length`,
    );
  }
  const attributionCountIndex = index + componentCount * 6;
  if (attributionCountIndex >= cells.length) {
    throw new Error("bad Blood composer row: missing attribution count");
  }
  const attributionCount = readCount(
    rowCell(cells, attributionCountIndex, "composer"),
    "composer attribution count",
  );
  if (attributionCount > cells.length) {
    throw new Error(
      `bad Blood composer row: attribution count ${attributionCount} exceeds row length`,
    );
  }
  const expectedCells = 16 + componentCount * 6 + attributionCount * 2;
  if (cells.length !== expectedCells) {
    throw new Error(
      `bad Blood composer row: expected ${expectedCells} cells, got ${cells.length}`,
    );
  }

  const components: JsonObject[] = [];
  for (
    let componentIndex = 0;
    componentIndex < componentCount;
    componentIndex++
  ) {
    components.push({
      name: readText(rowCell(cells, index++, "composer"), "component name"),
      description: readText(
        rowCell(cells, index++, "composer"),
        "component description",
      ),
      value: readBits(rowCell(cells, index++, "composer")),
      signal: readToken(
        rowCell(cells, index++, "composer"),
        ["buy", "sell", "hold"],
        "component signal",
      ),
      strength: readToken(
        rowCell(cells, index++, "composer"),
        ["weak", "medium", "strong"],
        "component strength",
      ),
      weight: readBits(rowCell(cells, index++, "composer")),
    });
  }
  index += 1;
  const attributionWeights: JsonObject = {};
  for (
    let attributionIndex = 0;
    attributionIndex < attributionCount;
    attributionIndex++
  ) {
    const name = readText(
      rowCell(cells, index++, "composer"),
      "attribution name",
    );
    attributionWeights[name] = readBits(rowCell(cells, index++, "composer"));
  }
  const microstructure = {
    spread: readBits(rowCell(cells, index++, "composer")),
    spreadPercent: readBits(rowCell(cells, index++, "composer")),
    bidDepth: readBits(rowCell(cells, index++, "composer")),
    askDepth: readBits(rowCell(cells, index++, "composer")),
    imbalance: readBits(rowCell(cells, index++, "composer")),
    midPrice: readBits(rowCell(cells, index++, "composer")),
    timestamp: readBits(rowCell(cells, index++, "composer")),
  };
  const metadata = {
    timeframe: readText(rowCell(cells, index++, "composer"), "timeframe"),
    candleCount: readCount(
      rowCell(cells, index++, "composer"),
      "composer candle count",
    ),
  };
  return {
    exchange,
    symbol,
    direction,
    confidence,
    components,
    attributionWeights,
    microstructure,
    metadata,
  };
}

function parseBloodExit(line: string): unknown {
  const cells = bloodRowCells(line);
  if (cells[0] === "rsi") {
    if (cells.length !== 2) {
      throw new Error(
        `bad Blood exit row: rsi expects 2 cells, got ${cells.length}`,
      );
    }
    const value = rowCell(cells, 1, "exit");
    if (value !== "true" && value !== "false") {
      throw new Error(`bad Blood exit row: rsi cell must be true or false`);
    }
    return { exit: value === "true" };
  }
  if (cells[0] !== "levels") throw new Error(`bad Blood exit row: ${line}`);
  if (cells.length !== 4) {
    throw new Error(
      `bad Blood exit row: levels expects 4 cells, got ${cells.length}`,
    );
  }
  const scaleOutPrice = rowCell(cells, 3, "exit");
  return {
    stopLoss: readBits(rowCell(cells, 1, "exit")),
    takeProfit: readBits(rowCell(cells, 2, "exit")),
    scaleOutPrice: scaleOutPrice === "null" ? null : readBits(scaleOutPrice),
  };
}

function bloodTool(root: string): string {
  const version = readFileSync(join(root, ".blood-version"), "utf8").trim();
  const blood =
    Bun.which(
      join(
        process.env.HOME ?? "",
        ".blood",
        "toolchains",
        `v${version}`,
        "blood",
      ),
    ) ?? Bun.which("blood");
  if (
    !blood ||
    !Bun.spawnSync([blood, "--version"])
      .stdout.toString()
      .trim()
      .match(new RegExp(`^blood ${version.replaceAll(".", "\\.")}( |$)`))
  ) {
    throw new Error(`Install Blood ${version} (see .blood-version)`);
  }
  return blood;
}

function runBloodParity(cases: BloodCase[], tolerance: number): string[] {
  if (cases.length === 0) return [];
  const root = join(import.meta.dir, "..");
  const blood = bloodTool(root);
  const scratch = mkdtempSync(join(tmpdir(), "neuratrade-scalping-blood-"));
  try {
    const binary = join(scratch, "scalping-parity");
    const build = Bun.spawnSync(
      [blood, "build", "neuratrade.scalping_parity.main", "-o", binary],
      {
        cwd: join(root, "blood"),
        env: {
          ...process.env,
          BLOOD_CC:
            process.env.BLOOD_CC ??
            join(root, "scripts", "zig", "blood-cc-zig.sh"),
        },
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    if (build.exitCode !== 0)
      throw new Error("Blood scalping parity build failed");
    const input = `${cases.map((entry) => JSON.stringify(entry.wire)).join("\n")}\n`;
    const result = Bun.spawnSync([binary], {
      stdin: Buffer.from(input),
      stderr: "inherit",
    });
    if (result.exitCode !== 0) {
      throw new Error(`Blood scalping parity runner exited ${result.exitCode}`);
    }
    const lines = result.stdout.toString().trimEnd().split("\n");
    if (lines.length !== cases.length) {
      throw new Error(
        `expected ${cases.length} Blood rows, got ${lines.length}`,
      );
    }
    const failures: string[] = [];
    for (const [index, entry] of cases.entries()) {
      const actual =
        entry.wire.type === "composer"
          ? parseBloodComposer(lines[index])
          : parseBloodExit(lines[index]);
      if (!deepEqual(actual, entry.expected, tolerance)) {
        failures.push(entry.label);
      }
    }
    return failures;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function integer(limit: number): number {
  return Math.floor(random() * limit);
}

function signed(): number {
  return random() * 2 - 1;
}

function fuzzStats(): SymbolStatistics {
  const median = 0.002 + random() * 0.008;
  return {
    atr14Pct: median * (0.6 + random()),
    atrPctMedian: median,
    atrPct20: median * (0.4 + random() * 0.4),
    atrPct80: median * (1.2 + random() * 1.2),
    annualizedVolatility: random(),
    adx14: 5 + random() * 55,
    isTrending: random() < 0.5,
    volumeRatio: random() * 3,
    sampleSize: 20 + integer(180),
  };
}

function fuzzComposerInput(index: number): ComposerInput {
  const count = index % 11 === 0 ? 1 + integer(8) : 35 + integer(170);
  const candleRows = makeCandles({
    seed: 10_000 + index * 977,
    count,
    base: 20 + random() * 300,
    drift: signed() * 0.0015,
    wave: random() * 0.004,
    noise: random() * 0.0025,
    volume: 200 + random() * 4000,
  });
  const rawWeights = [
    random(),
    random(),
    random(),
    random(),
    random(),
    random(),
    index % 2 === 0 ? random() : 0,
    index % 3 === 0 ? random() : 0,
    random(),
    index % 4 === 0 ? random() : 0,
    index % 5 === 0 ? random() : 0,
  ];
  const weightSum = rawWeights.reduce((sum, weight) => sum + weight, 0);
  const weights: ComposerWeights = {
    spread: rawWeights[0] / weightSum,
    imbalance: rawWeights[1] / weightSum,
    volatility: rawWeights[2] / weightSum,
    trend: rawWeights[3] / weightSum,
    liquidity: rawWeights[4] / weightSum,
    rsi: rawWeights[5] / weightSum,
    rsiPullback: rawWeights[6] / weightSum,
    emaPullback: rawWeights[7] / weightSum,
    regime: rawWeights[8] / weightSum,
    funding: rawWeights[9] / weightSum,
    connorsRsi2: rawWeights[10] / weightSum,
  };
  const spreadTight = random() * 0.001;
  const spreadModerate = spreadTight + random() * 0.002;
  const spreadWide = spreadModerate + random() * 0.003;
  const volatilityLow = random() * 0.005;
  const volatilityModerate = volatilityLow + random() * 0.02;
  const volatilityHigh = volatilityModerate + random() * 0.04;
  const imbalanceWeak = random() * 0.12;
  const last = candleRows[candleRows.length - 1] ?? [0, 100, 100, 100, 100, 0];
  const permissive = index % 2 === 0;
  const enabled =
    index % 4 === 0
      ? {
          spread: random() < 0.8,
          imbalance: random() < 0.8,
          volatility: random() < 0.8,
          trend: random() < 0.9,
          liquidity: random() < 0.8,
          rsi: random() < 0.9,
          rsiPullback: random() < 0.7,
          emaPullback: random() < 0.7,
          regime: random() < 0.9,
          funding: random() < 0.8,
          connorsRsi2: random() < 0.7,
        }
      : undefined;
  const config = expandConfig({
    weights,
    enabled,
    thresholds: {
      spreadTightPct: spreadTight,
      spreadModeratePct: spreadModerate,
      spreadWidePct: spreadWide,
      imbalanceWeak,
      imbalanceStrong: imbalanceWeak + random() * 0.25,
      volatilityLowPct: volatilityLow,
      volatilityModeratePct: volatilityModerate,
      volatilityHighPct: volatilityHigh,
      trendWeakPct: random() * 0.002,
      trendStrongPct: random() * 0.008,
      liquidityMedium: 10 + random() * 120,
      liquidityStrong: 40 + random() * 180,
      rsiPeriod: 2 + integer(20),
      rsiOversoldStrong: 15 + random() * 20,
      rsiOversoldMedium: 30 + random() * 20,
      rsiOverboughtMedium: 50 + random() * 20,
      rsiOverboughtStrong: 70 + random() * 20,
      adxStrongTrend: 20 + random() * 30,
      adxWeakTrend: 5 + random() * 25,
      adxMin: index % 3 === 0 ? random() * 35 : undefined,
      atrMaxPctOfPrice: index % 4 === 0 ? 0.002 + random() * 0.02 : 0,
      atrMinPctOfPrice: index % 7 === 0 ? random() * 0.001 : undefined,
      bollingerEntryMinPct: index % 5 === 0 ? random() * 0.3 : 0,
      bollingerEntryMaxPct: index % 5 === 0 ? 0.7 + random() * 0.3 : 0,
      minConfidenceSpread: random() * (permissive ? 0.05 : 0.25),
      regimeMode: (["trend", "reversion", "breakout"] as const)[integer(3)],
      breakoutLookback: index % 7 === 0 ? 0 : 5 + integer(40),
      breakoutVolumeMinRatio: 0.5 + random() * 2,
      breakoutAdxMin: 5 + random() * 35,
      trendFilterFastPeriod: index % 6 === 0 ? 0 : 5 + integer(80),
      trendFilterSlowPeriod: index % 6 === 0 ? 0 : 30 + integer(160),
      trendFilterPeriod: 5 + integer(220),
      entryRsiLongThreshold: 3 + random() * 20,
      entryRsiShortThreshold: 80 + random() * 18,
      fundingBiasThreshold: 0.00002 + random() * 0.0003,
      useFunding: index % 3 === 0,
      volumeMinRatio: !permissive && index % 4 === 0 ? random() * 2 : 0,
      volumeLookback: 3 + integer(40),
      minConfluence: permissive ? 0 : integer(4),
      minCategoryConfluence: permissive ? 0 : integer(3),
      entryCandleConfirm: !permissive && random() < 0.25,
      momentumConfirmBars: !permissive && index % 4 === 0 ? integer(8) : 0,
      directionalOnly: random() < (permissive ? 0.15 : 0.35),
      rsiFollowTrend: random() < 0.3,
      strictAgreement: !permissive && random() < 0.25,
      maxSpreadPct: !permissive && index % 4 === 0 ? random() * 0.003 : 0,
      minLiquidity: !permissive && index % 4 === 0 ? random() * 100 : 0,
      sessionStart: !permissive && index % 6 === 0 ? "00:00" : undefined,
      sessionEnd:
        !permissive && index % 6 === 0
          ? random() < 0.5
            ? "23:59"
            : "04:00"
          : undefined,
      minEfficiencyRatio:
        !permissive && index % 5 === 0 ? random() * 0.8 : undefined,
      useAdaptiveMarketFilters: index % 8 === 0,
      trendSignalStyle: random() < 0.25 ? "cross" : "slope",
      trendFastPeriod: 2 + integer(20),
      trendSlowPeriod: 8 + integer(50),
      symbolStats: index % 8 === 0 ? fuzzStats() : undefined,
    },
  });
  const midPrice = last[4];
  const fundingRates =
    index % 3 === 0
      ? Array.from(
          { length: 1 + integer(5) },
          (_, fundingIndex) =>
            [
              last[0] - integer(8 * 60 * 60 * 1000) - fundingIndex,
              signed() * 0.001,
            ] as FundingRow,
        )
      : undefined;
  return {
    exchange: index % 5 === 0 ? "synthetic" : "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: candleRows,
    orderbook: {
      spread: midPrice * random() * 0.004,
      spreadPercent: random() * 0.004,
      bidDepth: random() * 220,
      askDepth: random() * 220,
      imbalance: signed(),
      midPrice,
      timestamp: last[0],
    },
    config,
    fundingRates,
    useSeries: random() < 0.5,
  };
}

function fuzzExitInput(index: number): ExitInput {
  const candleRows = makeCandles({
    seed: 30_000 + index * 733,
    count: 2 + integer(140),
    base: 20 + random() * 300,
    drift: signed() * 0.002,
    wave: random() * 0.004,
    noise: random() * 0.003,
    volume: 100 + random() * 3000,
  });
  if (index % 3 === 0) {
    return {
      kind: "rsi",
      side: random() < 0.5 ? "long" : "short",
      candles: candleRows,
      exitRsiPeriod: index % 9 === 0 ? 0 : 2 + integer(20),
      exitRsiLongLevel: 45 + random() * 45,
      exitRsiShortLevel: 10 + random() * 45,
    };
  }
  return {
    kind: "levels",
    side: random() < 0.5 ? "long" : "short",
    entryPrice: 20 + random() * 300,
    atr: random() < 0.2 ? null : random() * 5,
    useAtr: random() < 0.65,
    atrStopMultiplier: 0.2 + random() * 3,
    atrRiskReward: 0.2 + random() * 4,
    stopLossPct: random() * 3,
    takeProfitPct: random() * 5,
    scaleOutAtR: random() < 0.3 ? 0 : random() * 2.5,
    candles: candleRows,
    volatilityLookback: integer(80),
    volatilityLowPct: index % 11 === 0 ? -5 - random() * 20 : random() * 45,
    volatilityHighPct:
      index % 13 === 0 ? 120 + random() * 80 : 55 + random() * 45,
    volatilityLowFactor: 0.4 + random(),
    volatilityHighFactor: 0.8 + random(),
    symbolStats: index % 4 === 0 ? fuzzStats() : undefined,
    useAdaptiveStops: index % 4 === 0 && random() < 0.7,
    adaptiveStopAtrMultiplier: 0.2 + random() * 2.5,
    adaptiveRiskReward: 0.5 + random() * 3.5,
  };
}

function shapedCandles(
  closes: readonly number[],
  lastVolume = 1000,
): CandleRow[] {
  const start = Date.UTC(2026, 0, 1);
  let previous = closes[0];
  return closes.map((close, index) => {
    const open = index === 0 ? close : previous;
    previous = close;
    const span = Math.max(Math.abs(close - open), close * 0.0002);
    return [
      start + index * 300_000,
      open,
      Math.max(open, close) + span / 2,
      Math.min(open, close) - span / 2,
      close,
      index === closes.length - 1 ? lastVolume : 1000,
    ];
  });
}

function targetedComposerInputs(): ComposerInput[] {
  const inputs: ComposerInput[] = [];
  const connorsCloses = Array.from({ length: 40 }, () => 100);
  connorsCloses.push(114, 140);
  for (let index = 0; index < 5; index++) {
    connorsCloses.push(connorsCloses[connorsCloses.length - 1] * 0.96);
  }
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: shapedCandles(connorsCloses),
    orderbook: defaultOrderbook(shapedCandles(connorsCloses)),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0.1,
        liquidity: 0,
        rsi: 0,
        regime: 0,
        connorsRsi2: 0.9,
      },
      thresholds: { trendFilterPeriod: 20 },
    }),
    useSeries: true,
  });

  const rsiPullbackCloses = Array.from(
    { length: 60 },
    (_, index) => 100 + index * 0.2,
  );
  for (let index = 0; index < 3; index++) {
    rsiPullbackCloses.push(
      rsiPullbackCloses[rsiPullbackCloses.length - 1] * 0.99,
    );
  }
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: shapedCandles(rsiPullbackCloses),
    orderbook: defaultOrderbook(shapedCandles(rsiPullbackCloses)),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0.2,
        liquidity: 0,
        rsi: 0.2,
        rsiPullback: 0.6,
        regime: 0,
      },
    }),
  });

  const emaPullbackCloses = Array.from(
    { length: 60 },
    (_, index) => 100 + index * 0.2,
  );
  emaPullbackCloses.push(
    emaPullbackCloses[emaPullbackCloses.length - 1] * 0.99,
  );
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: shapedCandles(emaPullbackCloses),
    orderbook: defaultOrderbook(shapedCandles(emaPullbackCloses)),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0.2,
        liquidity: 0,
        rsi: 0.1,
        emaPullback: 0.7,
        regime: 0,
      },
    }),
    useSeries: true,
  });

  const breakoutCloses = Array.from(
    { length: 80 },
    (_, index) => 100 + index * 0.1,
  );
  for (let index = 0; index < 20; index++) {
    breakoutCloses.push(
      breakoutCloses[breakoutCloses.length - 1] +
        (index % 2 === 0 ? -0.01 : 0.01),
    );
  }
  breakoutCloses.push(breakoutCloses[breakoutCloses.length - 1] * 1.04);
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: shapedCandles(breakoutCloses, 3000),
    orderbook: defaultOrderbook(shapedCandles(breakoutCloses, 3000)),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0,
        liquidity: 0,
        rsi: 0,
        regime: 1,
      },
      thresholds: {
        regimeMode: "breakout",
        breakoutLookback: 20,
        breakoutVolumeMinRatio: 1.2,
        breakoutAdxMin: 5,
        volumeLookback: 20,
      },
    }),
  });

  const zeroLookbackCandles = shapedCandles(breakoutCloses, 3000).map(
    (row, index, rows): CandleRow =>
      index === rows.length - 2
        ? [
            row[0],
            row[1],
            rows[rows.length - 1][4] + 0.1,
            row[3],
            row[4],
            row[5],
          ]
        : row,
  );
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: zeroLookbackCandles,
    orderbook: defaultOrderbook(zeroLookbackCandles),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0,
        liquidity: 0,
        rsi: 0,
        regime: 1,
      },
      thresholds: {
        regimeMode: "breakout",
        breakoutLookback: 0,
        breakoutVolumeMinRatio: 1.2,
        breakoutAdxMin: 5,
        volumeLookback: 20,
      },
    }),
  });

  const fundingCandles = makeCandles({
    seed: 91,
    count: 120,
    drift: 0.0007,
    wave: 0.0003,
    noise: 0.0002,
  });
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: fundingCandles,
    orderbook: defaultOrderbook(fundingCandles),
    config: expandConfig({
      weights: {
        spread: 0,
        imbalance: 0,
        volatility: 0,
        trend: 0.2,
        liquidity: 0,
        rsi: 0,
        regime: 0.1,
        funding: 0.7,
      },
      thresholds: {
        useFunding: true,
        fundingBiasThreshold: 0.0001,
        trendFilterFastPeriod: 0,
        trendFilterSlowPeriod: 0,
      },
    }),
    fundingRates: [
      [fundingCandles[fundingCandles.length - 1][0] - 60_000, 0.00045],
    ],
  });

  const mixedIdentityCloses = Array.from(
    { length: 80 },
    (_, index) => 100 * 1.001 ** index,
  );
  const mixedIdentityCandles = shapedCandles(mixedIdentityCloses);
  inputs.push({
    exchange: "bitget",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: mixedIdentityCandles,
    orderbook: {
      ...defaultOrderbook(mixedIdentityCandles),
      exchange: "synthetic",
      symbol: "synthetic",
    },
    config: expandConfig({
      weights: {
        spread: 0.5,
        imbalance: 0,
        volatility: 0,
        trend: 0.5,
        liquidity: 0,
        rsi: 0,
        rsiPullback: 0,
        emaPullback: 0,
        regime: 0,
        funding: 0,
        connorsRsi2: 0,
      },
      thresholds: {
        trendFilterFastPeriod: 0,
        trendFilterSlowPeriod: 0,
      },
    }),
  });

  const omittedFilterCloses = Array.from(
    { length: 120 },
    (_, index) => 100 * 0.998 ** index,
  );
  const omittedFilterCandles = shapedCandles(omittedFilterCloses);
  inputs.push({
    exchange: "fixture",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: omittedFilterCandles,
    orderbook: defaultOrderbook(omittedFilterCandles),
    config: omitDirectionalTrendFilterPeriods(
      expandConfig({
        weights: {
          spread: 1,
          imbalance: 0,
          volatility: 0,
          trend: 0,
          liquidity: 0,
          rsi: 0,
          rsiPullback: 0,
          emaPullback: 0,
          regime: 0,
          funding: 0,
          connorsRsi2: 0,
        },
      }),
    ),
  });
  return inputs;
}

function targetedBloodCases(): BloodCase[] {
  return targetedComposerInputs().map((input, index) => ({
    label: `targeted-composer/${index}`,
    wire: composerWire(input),
    expected: observeComposer(input),
  }));
}

function fuzzBloodCases(runs: number): BloodCase[] {
  const cases: BloodCase[] = [];
  for (let index = 0; index < runs; index++) {
    const input = fuzzComposerInput(index);
    cases.push({
      label: `fuzz-composer/${index}`,
      wire: composerWire(input),
      expected: observeComposer(input),
    });
  }
  for (let index = 0; index < runs; index++) {
    const input = fuzzExitInput(index);
    cases.push({
      label: `fuzz-exit/${index}`,
      wire: exitWire(input),
      expected: observeExit(input),
    });
  }
  return cases;
}

function fixtureBloodCases(fixtures: FixtureFile): BloodCase[] {
  return [
    ...fixtures.composer.map((entry) => ({
      label: `composer/${entry.name}`,
      wire: composerWire(entry.input),
      expected: entry.expected,
    })),
    ...fixtures.exit.map((entry) => ({
      label: `exit/${entry.name}`,
      wire: exitWire(entry.input),
      expected: entry.expected,
    })),
  ];
}

function capture(): FixtureFile {
  return {
    version: 1,
    tolerance: 1e-9,
    composer: buildComposerSpecs().map((entry) => ({
      ...entry,
      expected: observeComposer(entry.input),
    })),
    exit: buildExitSpecs().map((entry) => ({
      ...entry,
      expected: observeExit(entry.input),
    })),
  };
}

function verify(fixtures: FixtureFile): string[] {
  const tolerance = fixtures.tolerance;
  const validTolerance = Number.isFinite(tolerance) && tolerance >= 0;
  const numericTolerance = validTolerance ? tolerance : 0;
  const failures: string[] = [];
  if (!validTolerance) {
    failures.push("fixture tolerance must be a non-negative finite number");
  }
  failures.push(
    ...coverageFailures(
      "composer",
      buildComposerSpecs(),
      fixtures.composer,
      numericTolerance,
    ),
    ...coverageFailures(
      "exit",
      buildExitSpecs(),
      fixtures.exit,
      numericTolerance,
    ),
  );
  for (const entry of fixtures.composer) {
    const actual = observeComposer(entry.input);
    if (!deepEqual(actual, entry.expected, numericTolerance))
      failures.push(`composer/${entry.name}`);
  }
  for (const entry of fixtures.exit) {
    const actual = observeExit(entry.input);
    if (!deepEqual(actual, entry.expected, numericTolerance))
      failures.push(`exit/${entry.name}`);
  }
  return failures;
}

function main(): void {
  const captureMode = process.argv.includes("--capture");
  if (captureMode) {
    const fixtures = capture();
    writeFixtures(fixtures);
    console.log(
      `captured ${fixtures.composer.length} composer and ${fixtures.exit.length} exit golden cases`,
    );
    return;
  }
  const fixtures = readFixtures();
  const failures = verify(fixtures);
  if (failures.length > 0) {
    console.error(`scalping signal fixture drift: ${failures.join(", ")}`);
    process.exit(1);
  }
  const bloodFailures = runBloodParity(
    fixtureBloodCases(fixtures),
    fixtures.tolerance,
  );
  if (bloodFailures.length > 0) {
    console.error(
      `Blood scalping parity mismatch: ${bloodFailures.join(", ")}`,
    );
    process.exit(1);
  }
  const fuzzRuns = 48;
  const fuzzCases = [...targetedBloodCases(), ...fuzzBloodCases(fuzzRuns)];
  const fuzzFailures = runBloodParity(fuzzCases, fixtures.tolerance);
  if (fuzzFailures.length > 0) {
    console.error(
      `Blood scalping seeded fuzz mismatch: ${fuzzFailures.join(", ")}`,
    );
    process.exit(1);
  }
  const composerCases = fuzzCases.filter(
    (entry) => entry.wire.type === "composer",
  );
  const emittedComposerSignals = composerCases.filter(
    (entry) => entry.expected !== null,
  );
  const componentCoverage = new Set(
    emittedComposerSignals.flatMap((entry) =>
      (
        (entry.expected as { components?: { name: string }[] }).components ?? []
      ).map((component) => component.name),
    ),
  );
  const expectedComponentKinds = Object.keys(
    defaultComposerConfig.weights,
  ).sort();
  const actualComponentKinds = [...componentCoverage].sort();
  const missingComponentKinds = expectedComponentKinds.filter(
    (name) => !componentCoverage.has(name),
  );
  const unexpectedComponentKinds = actualComponentKinds.filter(
    (name) => !expectedComponentKinds.includes(name),
  );
  if (missingComponentKinds.length > 0 || unexpectedComponentKinds.length > 0) {
    console.error(
      `Blood scalping component coverage mismatch: missing ${missingComponentKinds.join("/") || "none"}, unexpected ${unexpectedComponentKinds.join("/") || "none"}`,
    );
    process.exit(1);
  }
  console.log(
    `scalping signal fixtures: ${fixtures.composer.length} composer + ${fixtures.exit.length} exit golden cases match TypeScript and Blood; ${fuzzCases.length} seeded/targeted fuzz cases match (${emittedComposerSignals.length}/${composerCases.length} composer signals emitted, ${componentCoverage.size}/${expectedComponentKinds.length} component kinds: ${actualComponentKinds.join("/")})`,
  );
}

if (import.meta.main) {
  main();
}
