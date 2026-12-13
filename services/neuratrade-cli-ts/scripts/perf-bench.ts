/**
 * Perf regression bench (bd clever-cabin-6sn2).
 *
 * Deterministic synthetic workloads with median-of-reps timings and
 * checksums. Run: `bun run scripts/perf-bench.ts`.
 *
 * Exit code 1 when an exactness invariant drifts (series-vs-legacy
 * equivalence, saved-row counts). Backtest trade/return checksums are
 * printed for eyeball-diffing across indicator-seeding changes — the
 * 2026 perf work deliberately moved backtests from sliding-window
 * reseeding to full-series Wilder/EMA seeding, which legitimately moves
 * long-series checksums by a few trades (see IndicatorSeries docs).
 */
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { runBacktest } from "../src/scalping/backtest.js";
import {
  composeSignal,
  defaultComposerConfig,
} from "../src/scalping/composer.js";
import { runLadderGridBacktest } from "../src/scalping/ladder-grid.js";
import {
  IndicatorSeries,
  calculateADX,
  calculateATR,
  calculateBollingerBands,
  calculateEMA,
  calculateRSI,
} from "../src/scalping/indicators.js";
import { calibrateAtrStopMultiplier } from "../src/scalping/exit-engine.js";
import { MarketDataRepositorySQLite } from "../src/market-data/repository.js";
import { evaluateKnobsOnPanel } from "../autoresearch/prepare.js";
import { knobs } from "../autoresearch/knobs.js";
import type { Candle } from "../src/market-data/types.js";

interface BenchCandle {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly timestamp: Date;
}

function synthCandles(n: number, seed = 42): BenchCandle[] {
  let s = seed;
  const rnd = (): number => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const out: BenchCandle[] = [];
  let price = 50000;
  for (let i = 0; i < n; i++) {
    const open = price;
    const close =
      price * (1 + Math.sin(i / 500) * 0.0002 + (rnd() - 0.5) * 0.004);
    out.push({
      open,
      high: Math.max(open, close) * (1 + rnd() * 0.002),
      low: Math.min(open, close) * (1 - rnd() * 0.002),
      close,
      volume: 100 + rnd() * 900,
      timestamp: new Date(100000 + i * 5 * 60_000),
    });
    price = close;
  }
  return out;
}

function medianMs(fn: () => void, reps: number): number {
  fn(); // JIT warmup
  const samples: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
  if (!ok) failures += 1;
}

const candles = synthCandles(20000);

// 1. Full backtest (20k bars, default composer).
{
  let trades = -1;
  let retPct = Number.NaN;
  const ms = medianMs(() => {
    const res = runBacktest({
      symbol: "BTC/USDT:USDT",
      exchange: "bitget-futures",
      timeframe: "5m",
      candles,
      composerConfig: defaultComposerConfig,
      initialCapital: 10000,
      positionSizePct: 10,
      stopLossPct: 0.5,
      takeProfitPct: 1,
      feePct: 0.06,
      minConfidence: 0.1,
    });
    trades = res.totalTrades;
    retPct = res.totalReturnPct;
  }, 5);
  console.log(
    `BENCH backtest-20k ms=${ms.toFixed(1)} trades=${trades} returnPct=${retPct.toFixed(4)}`,
  );
}

// 2. Ladder-grid backtest (autoresearch inner loop).
{
  let trades = -1;
  const ms = medianMs(() => {
    const res = runLadderGridBacktest(candles, {
      initialCapital: 10000,
      rungs: 3,
      gridStepPct: 1,
      gridMaxGrids: 3,
      gridPauseAfterLossBars: 4,
      feePct: 0.02,
      slippageBps: 2,
      leverage: 1,
      trendFilterPeriod: 50,
      stopRatio: 1.5,
      targetRatio: 2,
      maxHoldBars: 48,
    });
    trades = res.totalTrades;
  }, 5);
  console.log(`BENCH ladder-grid-20k ms=${ms.toFixed(1)} trades=${trades}`);
}

// 3. composeSignal: legacy windowed vs shared IndicatorSeries.
{
  const window = candles.slice(0, 200);
  const last = window[window.length - 1];
  const ob = {
    exchange: "synthetic",
    symbol: "synthetic",
    spread: last.high - last.low,
    spreadPercent: (last.high - last.low) / last.close,
    bidDepth: 60,
    askDepth: 40,
    imbalance: 0.2,
    midPrice: last.close,
    timestamp: last.timestamp,
  };
  const ohlcv = {
    exchange: "bitget-futures",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    candles: window,
  };
  const batch = 200;
  const legacyMs =
    medianMs(() => {
      for (let i = 0; i < batch; i++) {
        composeSignal(ohlcv, ob, defaultComposerConfig);
      }
    }, 9) / batch;
  const series = new IndicatorSeries(candles);
  series.index = 199;
  const seriesMs =
    medianMs(() => {
      for (let i = 0; i < batch; i++) {
        composeSignal(ohlcv, ob, defaultComposerConfig, undefined, series);
      }
    }, 9) / batch;
  console.log(
    `BENCH compose-legacy-200 ms=${legacyMs.toFixed(3)} compose-series-200 ms=${seriesMs.toFixed(3)}`,
  );
}

// 4. ATR calibration (was O(n^2) prefix recompute; must stay O(n)).
{
  const cs: BenchCandle[] = synthCandles(3000);
  const args = {
    entryPrice: cs[cs.length - 1].close,
    atr: 100,
    atrStopMultiplier: 1.5,
    candles: cs,
    volatilityLookback: 100,
    volatilityLowPct: 20,
    volatilityHighPct: 80,
    volatilityLowFactor: 0.8,
    volatilityHighFactor: 1.2,
  };
  const mult = calibrateAtrStopMultiplier(args);
  const ms = medianMs(() => {
    calibrateAtrStopMultiplier(args);
  }, 9);
  console.log(`BENCH calibrate-atrpct-3000 ms=${ms.toFixed(3)} mult=${mult}`);
}

// 5. IndicatorSeries must equal legacy prefix computations exactly.
{
  const series = new IndicatorSeries(candles);
  const closes = candles.map((c) => c.close);
  let mismatches = 0;
  for (const i of [20, 57, 200, 1000, 5000, 19999]) {
    series.index = i;
    const prefix = candles.slice(0, i + 1);
    const ema = calculateEMA(closes.slice(0, i + 1), 21);
    if (series.emaAt(21) !== ema[ema.length - 1]) mismatches += 1;
    if (series.rsiAt(14) !== calculateRSI(prefix, 14)) mismatches += 1;
    if (series.atrAt(14) !== calculateATR(prefix, 14)) mismatches += 1;
    const adxLegacy = calculateADX(prefix, 14);
    const adxSeries = series.adxAt(14);
    // Series uses NaN for "invalid" where legacy uses null — equivalent.
    const norm = (v: number | null): number | null =>
      v === null || Number.isNaN(v) ? null : v;
    if (
      norm(adxSeries.adx) !== norm(adxLegacy.adx) ||
      norm(adxSeries.plusDI) !== norm(adxLegacy.plusDI) ||
      norm(adxSeries.minusDI) !== norm(adxLegacy.minusDI)
    ) {
      mismatches += 1;
    }
    const bbLegacy = calculateBollingerBands(prefix, 20, 2);
    const bbSeries = series.bollinger(20, 2);
    if (bbSeries?.percentB !== bbLegacy?.percentB) mismatches += 1;
  }
  check(
    "series-equivalence",
    mismatches === 0,
    `mismatches=${mismatches} (37k-point prefix equivalence in dev)`,
  );
}

// 6. saveCandles through the real repository (transactional bulk path).
{
  const db = new Database(":memory:", { create: true });
  const repo = new MarketDataRepositorySQLite(db);
  const rows: Candle[] = candles.map((c) => ({
    exchange: "bitget-futures",
    symbol: "BTC/USDT:USDT",
    timeframe: "5m",
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    timestamp: c.timestamp,
  }));
  const run = (): Promise<number> =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* repo.ensureTables();
        return yield* repo.saveCandles(rows);
      }),
    );
  const firstSaved = await run();
  check(
    "save-candles-count",
    firstSaved === rows.length,
    `saved=${firstSaved}`,
  );
  const samples: number[] = [];
  for (let rep = 0; rep < 3; rep++) {
    await Effect.runPromise(
      repo.deleteCandles("bitget-futures", "BTC/USDT:USDT", "5m"),
    );
    const t0 = performance.now();
    const saved = await run();
    samples.push(performance.now() - t0);
    if (saved !== rows.length) {
      check("save-candles-resave", false, `saved=${saved}`);
    }
  }
  samples.sort((a, b) => a - b);
  const ms = samples[1];
  console.log(`BENCH save-candles-20k ms=${ms.toFixed(1)}`);
  db.close();
}

// 7. Autoresearch screen eval on a synthetic aligned panel.
{
  const aligned = new Map<string, Candle[]>();
  const symbols: string[] = [];
  for (let sIdx = 0; sIdx < 8; sIdx++) {
    const sym = `SYM${sIdx}/USDT:USDT`;
    symbols.push(sym);
    aligned.set(
      sym,
      synthCandles(12000, 100 + sIdx).map((c) => ({
        ...c,
        exchange: "bybit-futures",
        symbol: sym,
        timeframe: "5m",
        timestamp: new Date(100000 + (c.timestamp.getTime() - 100000) * 3),
      })),
    );
  }
  const panel = {
    symbols,
    aligned,
    refLen: 12000,
    loadedMs: 0,
    exchange: "bybit-futures",
    timeframe: "5m",
    panelTimeframe: "15m",
    panelHash: "bench",
    holdoutBars: 2880,
  };
  let windows = -1;
  const ms = medianMs(() => {
    const res = evaluateKnobsOnPanel(knobs, panel, {
      phase: "screen",
      budgetSec: 120,
    });
    windows = res.windows;
  }, 3);
  console.log(
    `BENCH autoresearch-screen ms=${ms.toFixed(1)} windows=${windows}`,
  );
  check("autoresearch-windows", windows === 96, `windows=${windows}`);
}

console.log(
  failures === 0 ? "PERF-BENCH OK" : `PERF-BENCH FAILURES=${failures}`,
);
process.exit(failures === 0 ? 0 : 1);
