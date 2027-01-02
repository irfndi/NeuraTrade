import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { IndicatorSeries } from "../services/neuratrade-cli-ts/src/scalping/indicators.js";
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
    exchange: input.exchange,
    symbol: input.symbol,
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
  console.log(
    `scalping signal fixtures: ${fixtures.composer.length} composer + ${fixtures.exit.length} exit golden cases match TypeScript`,
  );
}

if (import.meta.main) {
  main();
}
