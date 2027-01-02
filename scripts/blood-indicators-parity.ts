import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BacktestResult,
  BacktestTrade,
} from "../services/neuratrade-cli-ts/src/scalping/backtest";
import * as sharpe from "../services/neuratrade-cli-ts/src/scalping/deflated-sharpe";
import * as ind from "../services/neuratrade-cli-ts/src/scalping/indicators";
import {
  computePerformanceMetrics,
  robustnessScore,
  type ComputePerformanceMetricsInput,
} from "../services/neuratrade-cli-ts/src/scalping/performance-metrics";
import {
  computeSymbolStats,
  makeCausalSymbolStats,
} from "../services/neuratrade-cli-ts/src/scalping/symbol-stats";
import type { CandleLike } from "../services/neuratrade-cli-ts/src/scalping/types";

type Module = "indicators" | "stats" | "sharpe" | "metrics";
type Cell = number | string | boolean | null | undefined;
type Fixture = {
  module: Module;
  name: string;
  input: string;
  expected: Cell[];
};

const fixtures: Fixture[] = [];
const bits = new DataView(new ArrayBuffer(8));
const seed = 0xc0ffee;
const runs = 128;
const tolerance = 1e-9;
let state = seed;

function random(): number {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2 ** 32;
}

function integer(max: number): number {
  return Math.floor(random() * max);
}

function signed(): number {
  return random() * 2 - 1;
}

function wire(value: number | undefined): string {
  if (value === undefined) return "_";
  bits.setFloat64(0, value);
  return bits.getBigUint64(0).toString();
}

function readCell(token: string): Cell {
  if (/^\d+$/.test(token)) {
    bits.setBigUint64(0, BigInt(token));
    return bits.getFloat64(0);
  }
  if (token === "null") return null;
  if (token === "undefined") return undefined;
  if (token === "true" || token === "false") return token === "true";
  return token;
}

function numericClose(actual: number, expected: number): boolean {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (Number.isInteger(expected)) return false;
  return (
    Math.abs(actual - expected) <=
    tolerance * Math.max(1, Math.abs(actual), Math.abs(expected))
  );
}

function add(
  module: Module,
  name: string,
  params: (number | string)[],
  expected: Cell[],
) {
  fixtures.push({
    module,
    name,
    input: [module, ...params].join(","),
    expected,
  });
}

function pricesWire(candles: readonly CandleLike[]): string[] {
  return candles.flatMap(({ close, high, low, volume }) =>
    [close, high, low, volume].map(wire),
  );
}

function bandCells(value: ind.BollingerBands | null): Cell[] {
  return value
    ? [value.upper, value.middle, value.lower, value.percentB]
    : [null];
}

function adxCells(value: ind.ADXResult): Cell[] {
  return [value.adx, value.plusDI, value.minusDI];
}

function seriesCells(values: ArrayLike<number>): Cell[] {
  return [values.length, ...Array.from(values)];
}

function indicatorCase(
  name: string,
  candles: CandleLike[],
  period: number,
  lookback: number,
  deviations: number,
  end: number,
  back: number,
  timeframe: string,
) {
  const closes = candles.map((c) => c.close);
  const series = new ind.IndicatorSeries(candles);
  series.index = end - 1;
  add(
    "indicators",
    name,
    [
      period,
      lookback,
      wire(deviations),
      end,
      back,
      timeframe,
      ...pricesWire(candles),
    ],
    [
      ...seriesCells(ind.calculateSMA(closes, period)),
      ...seriesCells(ind.calculateEMA(closes, period)),
      ...seriesCells(ind.calculateRSISeries(candles, period)),
      ind.calculateRSI(candles, period),
      ind.calculateVolatility(candles),
      ind.calculateATR(candles, period),
      ...adxCells(ind.calculateADX(candles, period)),
      ...bandCells(ind.calculateBollingerBands(candles, period, deviations)),
      ind.calculateVolumeRatio(candles, lookback),
      ind.calculateAnnualizedVolatility(candles, lookback, timeframe),
      ...seriesCells(series.smaSeries(period)),
      ...seriesCells(series.emaSeries(period)),
      ...seriesCells(series.rsiSeries(period)),
      ...seriesCells(series.atrSeries(period)),
      candles.length,
      ...candles.flatMap((_, i) => {
        const adx = series.adxSeries(period);
        return [adx.adx[i], adx.plusDI[i], adx.minusDI[i]];
      }),
      series.smaAt(period, back),
      series.emaAt(period, back),
      series.rsiAt(period, back),
      series.atrAt(period, back),
      ...adxCells(series.adxAt(period, back)),
      ...bandCells(series.bollinger(period, deviations)),
      series.volumeRatio(lookback),
    ],
  );
}

function statsCase(
  name: string,
  candles: CandleLike[],
  lookback: number,
  indices: number[],
) {
  const causal = makeCausalSymbolStats(candles, "5m", lookback);
  const flatten = (s: ReturnType<typeof computeSymbolStats>): Cell[] => [
    s.atr14Pct,
    s.atrPctMedian,
    s.atrPct20,
    s.atrPct80,
    s.annualizedVolatility,
    s.adx14,
    s.isTrending,
    s.volumeRatio,
    s.sampleSize,
  ];
  add(
    "stats",
    name,
    [lookback, indices.join(":"), ...pricesWire(candles)],
    [
      ...flatten(computeSymbolStats(candles, "5m", lookback)),
      ...indices.flatMap((i) => flatten(causal(i))),
    ],
  );
}

function rangeResult(run: () => number): Cell {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (error.message.startsWith("inverseNormalCdf:"))
      return "invalid-probability";
    if (error.message.startsWith("deflatedSharpe: effectiveTrials must"))
      return "invalid-effective-trials";
    if (error.message.startsWith("deflatedSharpe: effectiveTrials ("))
      return "effective-trials-exceed-count";
    throw error;
  }
}

function sharpeCase(
  name: string,
  sample: number[],
  p: number,
  z: number,
  srStd: number,
  trials: number,
  observedSharpe: number,
  nObs: number,
  skewness = 0,
  kurtosis = 3,
  benchmarkSharpe = 0,
  effectiveTrials?: number,
) {
  const observation = {
    observedSharpe,
    nObs,
    skewness,
    kurtosis,
    benchmarkSharpe,
  };
  const moments = sharpe.returnMoments(sample);
  add(
    "sharpe",
    name,
    [
      p,
      z,
      srStd,
      trials,
      observedSharpe,
      nObs,
      skewness,
      kurtosis,
      benchmarkSharpe,
      effectiveTrials,
      ...sample,
    ].map(wire),
    [
      rangeResult(() => sharpe.inverseNormalCdf(p)),
      sharpe.normalCdf(z),
      sharpe.sharpeFromReturns(sample),
      moments.skewness,
      moments.kurtosis,
      sharpe.expectedMaxSharpe(srStd, trials),
      rangeResult(() =>
        sharpe.deflatedSharpe({
          ...observation,
          trialSharpes: sample,
          effectiveTrials,
        }),
      ),
      sharpe.probabilisticSharpe(observation),
      sharpe.classifyDeflatedSharpe(z),
    ],
  );
}

function trade(
  pnl: number,
  pnlPct: number,
  risk: number,
  duration: number,
): BacktestTrade {
  return {
    id: "parity",
    symbol: "BTC/USDT",
    side: "long",
    entryTime: new Date(1704067200000),
    exitTime: new Date(1704067200000 + duration),
    entryPrice: 42000,
    exitPrice: 42000 * (1 + pnlPct / 100),
    pnl,
    pnlPct,
    netPnl: pnl,
    exitReason: "signal",
    initialRiskPct: risk,
    fillType: "taker",
    entryFeePct: 0,
    exitFeePct: 0,
  };
}

function metricsCase(
  name: string,
  input: ComputePerformanceMetricsInput,
  sharpeRatio: number,
) {
  const {
    initialCapital,
    maxDrawdownPct,
    totalReturnPct,
    candleSpanMs,
    riskFreeRate,
    trades,
  } = input;
  const m = computePerformanceMetrics(input);
  const result: BacktestResult = {
    symbol: "BTC/USDT",
    totalTrades: trades.length,
    winningTrades: trades.filter((t) => t.pnl > 0).length,
    losingTrades: trades.filter((t) => t.pnl < 0).length,
    winRate: 0,
    totalReturnPct,
    maxDrawdownPct,
    sharpeRatio,
    trades,
    totalFeesPaid: 0,
    totalFundingCost: 0,
    benchmarkReturnPct: 0,
    metrics: m,
    robustnessScore: 0,
  };
  const tradeFields = trades.flatMap((t) => [
    t.pnl,
    t.pnlPct,
    t.initialRiskPct,
    t.entryTime.getTime(),
    t.exitTime.getTime(),
  ]);
  add(
    "metrics",
    name,
    [
      initialCapital,
      maxDrawdownPct,
      totalReturnPct,
      candleSpanMs,
      riskFreeRate ?? 0,
      sharpeRatio,
      ...tradeFields,
    ].map(wire),
    [
      m.profitFactor,
      m.expectancy,
      m.averageRMultiple,
      m.sortinoRatio,
      m.calmarRatio,
      m.maxConsecutiveLosses,
      m.averageTradeDurationHours,
      m.timeInMarketPct,
      robustnessScore(result),
    ],
  );
}

function candle(
  close: number,
  range: number,
  volume: number,
  i: number,
): CandleLike {
  return {
    close,
    open: close - range * 0.2,
    high: close + range,
    low: close - range * 0.8,
    volume,
    timestamp: new Date(1704067200000 + i * 300000),
  };
}

const marketCloses = [
  42305, 42281, 42119, 42083, 42217, 42509, 42435, 42299, 42410, 42640, 42789,
  42791, 42604, 42783, 42805, 42809, 42911, 42680, 42791, 42711, 42507, 42529,
  42828, 42901, 43008, 42991, 43115, 43022, 42995, 42887, 42921, 43019, 42981,
  43109, 43211, 43192,
];
const market = marketCloses.map((close, i) =>
  candle(close, 46 + (i % 7) * 8, 185 + (i % 13) * 19, i),
);
const flat = Array.from({ length: 40 }, (_, i) => candle(100, 0, 0, i));
const gap = [99, 101, 0, 105, 104, NaN, 106, 104, 103].map((close, i) =>
  candle(close, 1, i === 8 ? 0 : i, i),
);
for (const [name, candles] of Object.entries({
  empty: [],
  market,
  flat,
  gap,
  singleton: market.slice(0, 1),
})) {
  indicatorCase(name, candles, 4, 8, 2, candles.length, 2, "5m");
  statsCase(
    name,
    candles,
    20,
    [-1, 0, 13, 14, 15, 27, 28, 29, 900, 30, 30, 31],
  );
}
indicatorCase("bad-timeframe", market, 5, 18, 2, 13, 6, "1x");
indicatorCase("zero-timeframe", market, 5, 18, 2, 13, 6, "0m");
indicatorCase("zero-windows", market, 0, 0, 2, 13, 6, "5m");
sharpeCase("empty", [], 0, -Infinity, 1, 0, 0.4, 1);
sharpeCase("equal", [0.1, 0.1, 0.1, 0.1], 0.5, 0.8, 0, 4, 0.25, 32);
sharpeCase(
  "fractional-trials",
  [-0.02, 0.009, -0.03, 0.05, 0.021, 0.018],
  0.975,
  0.95,
  0.28,
  500,
  0.48,
  79,
  1.5,
  2.8,
  0.1,
  2.6,
);
sharpeCase(
  "nonfinite",
  [NaN, Infinity, 0.1, -0.12],
  NaN,
  NaN,
  0.15,
  Infinity,
  NaN,
  50,
  0,
  3,
  0,
  NaN,
);
sharpeCase(
  "trial-count-error",
  [0.1],
  1e-12,
  Infinity,
  0.1,
  2,
  0.5,
  100,
  0,
  3,
  0,
  2,
);
sharpeCase(
  "invalid-effective-trials",
  [0.1],
  1 - 1e-12,
  -4,
  0.1,
  1.9,
  0.5,
  100,
  0,
  3,
  0,
  -1,
);
sharpeCase(
  "higher-moment-fallback",
  [0.1, 0.2],
  0.02425,
  3,
  0.1,
  3,
  5,
  12,
  8,
  -4,
  0,
  2,
);
const marketTrades = [
  trade(42, 0.42, 0.004, 2700000),
  trade(-16, -0.16, 0.002, 1200000),
  trade(-12, -0.12, 0.0015, 1800000),
  trade(0, 0, NaN, 300000),
  trade(-21, -0.21, 0, 2400000),
  trade(61, 0.61, 0.003, 5400000),
];
const baseMetrics = {
  initialCapital: 10000,
  maxDrawdownPct: 0.49,
  totalReturnPct: 0.54,
  candleSpanMs: 86400000,
  trades: marketTrades,
};
metricsCase("market-trades", baseMetrics, 0.6);
metricsCase("empty", { ...baseMetrics, trades: [] }, NaN);
metricsCase("no-capital", { ...baseMetrics, initialCapital: 0 }, -2);
metricsCase(
  "no-losses",
  {
    ...baseMetrics,
    trades: [marketTrades[0]],
    maxDrawdownPct: 0,
    candleSpanMs: 0,
  },
  100,
);
metricsCase(
  "invalid-dates-and-pnl",
  {
    ...baseMetrics,
    trades: [trade(10, Infinity, 0.01, NaN), trade(-8, -Infinity, 0.01, 1000)],
  },
  NaN,
);

for (let i = 0; i < runs; i++) {
  const n = integer(130);
  let close = 42000;
  const candles = Array.from({ length: n }, (_, j) => {
    close += signed() * 750;
    return candle(
      integer(60) === 0 ? 0 : close,
      integer(150),
      integer(2000),
      j,
    );
  });
  const period = 1 + integer(38);
  const lookback = integer(64);
  const end = integer(n + 1);
  const timeframes = [" 1m ", "15m", "4h", "1d", "1w", "1M", "not-valid"];
  indicatorCase(
    "seed-" + i,
    candles,
    period,
    lookback,
    random() * 4,
    end,
    integer(12),
    timeframes[i % timeframes.length],
  );
  statsCase("seed-" + i, candles, lookback, [
    end - 1,
    end,
    end + 1,
    end,
    end - 3,
    -1,
    n + 1,
  ]);

  const sample = Array.from({ length: integer(60) }, () =>
    integer(30) === 0 ? Infinity : signed() * 0.08,
  );
  const count = sample.filter(Number.isFinite).length;
  const effective =
    i % 3 === 0 && count > 0 ? 1 + random() * (count - 1) : undefined;
  sharpeCase(
    "seed-" + i,
    sample,
    random(),
    signed() * 10,
    random(),
    integer(10000),
    signed() * 2,
    integer(250),
    signed() * 2,
    random() * 8,
    signed() * 0.5,
    effective,
  );

  const trades = Array.from({ length: integer(75) }, () => {
    const pnl = signed() * 500;
    return trade(
      pnl,
      pnl / 100,
      integer(4) === 0 ? 0 : random() * 0.04,
      integer(8000000),
    );
  });
  metricsCase(
    "seed-" + i,
    {
      ...baseMetrics,
      trades,
      riskFreeRate: signed() * 0.2,
      totalReturnPct: signed() * 25,
      maxDrawdownPct: random() * 50,
    },
    signed() * 5,
  );
}

const root = join(import.meta.dir, "..");
const version = readFileSync(join(root, ".blood-version"), "utf8").trim();
const blood =
  Bun.which(
    join(
      process.env.HOME ?? "",
      ".blood",
      "toolchains",
      "v" + version,
      "blood",
    ),
  ) ?? Bun.which("blood");
if (
  !blood ||
  !Bun.spawnSync([blood, "--version"])
    .stdout.toString()
    .trim()
    .match(new RegExp("^blood " + version.replaceAll(".", "\\.") + "( |$)"))
) {
  throw new Error("Install Blood " + version + " (see .blood-version)");
}

const scratch = mkdtempSync(join(tmpdir(), "neuratrade-blood-parity-"));
try {
  const binary = join(scratch, "indicators-parity");
  const build = Bun.spawnSync(
    [blood, "build", "neuratrade.indicators_parity.main", "-o", binary],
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
  if (build.exitCode !== 0) throw new Error("Blood parity build failed");
  const result = Bun.spawnSync([binary], {
    stdin: Buffer.from(
      fixtures.map((fixture) => fixture.input).join("\n") + "\n",
    ),
    stderr: "inherit",
  });
  if (result.exitCode !== 0)
    throw new Error("Blood parity runner exited " + result.exitCode);
  const lines = result.stdout.toString().trimEnd().split("\n");
  if (lines.length !== fixtures.length) {
    throw new Error(
      "Expected " + fixtures.length + " result rows, got " + lines.length,
    );
  }
  for (const [i, fixture] of fixtures.entries()) {
    const actual = lines[i].slice(0, -1).split(",").map(readCell);
    const label = fixture.module + "/" + fixture.name;
    if (actual.length !== fixture.expected.length) {
      throw new Error(
        label +
          ": expected " +
          fixture.expected.length +
          " cells, got " +
          actual.length,
      );
    }
    for (const [j, expected] of fixture.expected.entries()) {
      const got = actual[j];
      if (Object.is(got, expected) || got === expected) continue;
      if (
        typeof got === "number" &&
        typeof expected === "number" &&
        numericClose(got, expected)
      )
        continue;
      throw new Error(
        label + " cell " + j + ": expected " + expected + ", got " + got,
      );
    }
  }
  for (const module of ["indicators", "stats", "sharpe", "metrics"] as const) {
    const count = fixtures.filter((f) => f.module === module).length;
    console.log(
      module +
        ": " +
        (count - runs) +
        " frozen + " +
        runs +
        " seeded cases matched",
    );
  }
  console.log(
    "Seed 0x" +
      seed.toString(16) +
      "; combined absolute/relative tolerance " +
      tolerance +
      "; integers and special values matched exactly",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
