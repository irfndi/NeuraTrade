#!/usr/bin/env bun
/**
 * Offline TypeScript oracle for the isolated Blood paper-fill port.
 *
 * Reads JSON scenarios as lines on stdin and writes one JSON observation per
 * line. The scenarios drive the real spot paper engine with an in-memory
 * SQLite ledger, deterministic market input, controlled entry-fill evidence,
 * and no-op risk controls. Only offline fixture state is used.
 */
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import {
  ExchangeAdapter,
  type ExchangeAdapterService,
} from "../src/exchange/adapter.js";
import {
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../src/market-data/gateway.js";
import type { Candle, OrderBook } from "../src/market-data/types.js";
import {
  runPaperTradingIteration,
  type PaperTradingOptions,
} from "../src/paper-trading/engine.js";
import {
  PaperTradingRepository,
  PaperTradingRepositorySQLite,
} from "../src/paper-trading/repository.js";
import type { PaperPosition } from "../src/paper-trading/types.js";
import { CircuitBreaker } from "../src/risk/circuit-breaker.js";
import { KillSwitch } from "../src/risk/kill-switch.js";
import { RiskGuard } from "../src/risk/guards.js";
import { defaultComposerConfig } from "../src/scalping/composer.js";
import { ExitEngine, SignalComposer } from "../src/scalping/services.js";
import type { Direction, ScalpingSignal } from "../src/scalping/types.js";
import { money } from "../src/utils/money.js";

type ScenarioCandle = {
  ts_ms: number;
  open: number;
  high: number;
  low: number;
  close: number;
  signal?: "buy" | "sell" | "hold" | "none";
  close_fill?: {
    qty: number;
    price: number;
    fee: number;
  };
};

type Scenario = {
  initial_capital: number;
  fee_pct: number;
  scale_out_pct: number;
  hold_until_stop?: boolean;
  entry: {
    side: "long" | "short";
    bid: number;
    ask: number;
    fill_price: number;
    fill_qty: number;
    fee: number;
    stop_loss: number;
    take_profit: number;
    scale_out_price: number;
  };
  candles: ScenarioCandle[];
};

const exchange = "paper-fill-fixture";
const symbol = "BTC/USDT";
const timeframe = "1h";

function dec(value: { toString(): string }): string {
  return value.toString();
}

function positionOut(position: PaperPosition | null) {
  if (!position) return null;
  return {
    side: position.side,
    entry_price: dec(position.entryPrice),
    size: dec(position.size),
    stop_loss: dec(position.stopLoss),
    take_profit: dec(position.takeProfit),
    scale_out_price: dec(position.scaleOutPrice),
    scaled_out: position.scaledOut,
  };
}

function fixtureSignal(direction: Direction, timestamp: Date): ScalpingSignal {
  return {
    id: "paper-fill-fixture",
    exchange,
    symbol,
    direction,
    confidence: 1,
    components: [],
    microstructure: {
      spread: 0,
      spreadPercent: 0,
      bidDepth: 0,
      askDepth: 0,
      imbalance: 0,
      midPrice: 0,
      timestamp,
    },
    attributionWeights: {},
    metadata: {},
    generatedAt: timestamp,
  };
}

function paddedCandles(input: Scenario, through: number): Candle[] {
  const rows: Candle[] = [];
  const first = input.candles[0];
  if (!first) throw new Error("scenario needs at least one candle");
  for (let i = 0; i < 29; i += 1) {
    rows.push({
      exchange,
      symbol,
      timeframe,
      open: first.open,
      high: first.high,
      low: first.low,
      close: first.close,
      volume: 1,
      timestamp: new Date(first.ts_ms - (29 - i) * 3_600_000),
    });
  }
  for (let i = 0; i <= through; i += 1) {
    const candle = input.candles[i];
    rows.push({
      exchange,
      symbol,
      timeframe,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: 1,
      timestamp: new Date(candle.ts_ms),
    });
  }
  return rows;
}

function orderBook(input: Scenario): OrderBook {
  return {
    exchange,
    symbol,
    bids: [{ price: input.entry.bid, volume: 100 }],
    asks: [{ price: input.entry.ask, volume: 100 }],
    timestamp: new Date(input.candles[0]?.ts_ms ?? 0),
  };
}

function makeOptions(input: Scenario): PaperTradingOptions {
  return {
    exchange,
    symbol,
    timeframe,
    composerConfig: defaultComposerConfig,
    positionSizePct: 100,
    riskPerTradePct: 0,
    maxPositionSizePct: 100,
    feePct: input.fee_pct,
    minConfidence: 0.5,
    useAtrStops: false,
    atrStopMultiplier: 1.5,
    atrTakeProfitMultiplier: 2.5,
    atrRiskReward: 0,
    scaleOutAtR: 0,
    scaleOutPct: input.scale_out_pct,
    volatilityLookback: 0,
    volatilityLowPct: 20,
    volatilityHighPct: 80,
    volatilityLowFactor: 0.8,
    volatilityHighFactor: 1.2,
    volatilityTargetAnnualPct: 0,
    stopLossPct: 1.5,
    takeProfitPct: 3,
    holdUntilStop: input.hold_until_stop ?? false,
    minAtrPct: 0,
    initialCapital: input.initial_capital,
    isLive: false,
  };
}

function tradeRows(db: Database) {
  return db
    .query(
      `SELECT rowid AS row_id, side,
              COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
              COALESCE(exit_price_decimal, CAST(exit_price AS TEXT)) AS exit_price_value,
              COALESCE(size_decimal, CAST(size AS TEXT)) AS size_value,
              COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value,
              COALESCE(pnl_pct_decimal, CAST(pnl_pct AS TEXT)) AS pnl_pct_value,
              exit_reason
       FROM paper_trades ORDER BY rowid`,
    )
    .all() as Array<{
    row_id: number;
    side: string;
    entry_price_value: string;
    exit_price_value: string;
    size_value: string;
    pnl_value: string;
    pnl_pct_value: string;
    exit_reason: string;
  }>;
}

async function runScenario(input: Scenario) {
  if (input.candles.length === 0) throw new Error("scenario needs candles");
  const db = new Database(":memory:");
  const repo = new PaperTradingRepositorySQLite(db);
  await Effect.runPromise(repo.ensureTables());
  await Effect.runPromise(
    repo.setPortfolio(
      money(input.initial_capital),
      money(input.initial_capital),
    ),
  );

  let step = 0;
  const gateway: MarketDataGatewayService = {
    fetchTick: () => Effect.die("fixture does not use ticks"),
    fetchOHLCV: () => Effect.succeed(paddedCandles(input, step)),
    fetchOrderBook: () => Effect.succeed(orderBook(input)),
    fetchSymbols: () => Effect.die("fixture does not use symbols"),
    fetchDemoSymbols: () => Effect.die("fixture does not use demo symbols"),
    fetch24hrVolumes: () => Effect.succeed({}),
    fetchFundingRates: () => Effect.succeed([]),
  };

  const adapter: ExchangeAdapterService = {
    placeOrder: (request) =>
      Effect.succeed({
        orderId: "paper-fill-entry",
        symbol: request.symbol,
        side: request.side,
        filledQty: input.entry.fill_qty,
        filledPrice: input.entry.fill_price,
        fee: input.entry.fee,
        timestamp: new Date(input.candles[0].ts_ms),
      }),
    getBalance: () => Effect.die("fixture does not use balances"),
    getPosition: () => Effect.succeed(null),
    closePosition: () => {
      const fill = input.candles[step]?.close_fill;
      if (!fill) return Effect.succeed(null);
      return Effect.succeed({
        orderId: "paper-fill-close",
        symbol,
        side: input.entry.side === "long" ? "sell" : "buy",
        filledQty: fill.qty,
        filledPrice: fill.price,
        fee: fill.fee,
        timestamp: new Date(input.candles[step].ts_ms),
      });
    },
  };

  const entryDirection: Direction =
    input.entry.side === "long" ? "buy" : "sell";
  const composer = {
    composeSignal: () => {
      const direction: Direction | "none" =
        step === 0 ? entryDirection : (input.candles[step]?.signal ?? "none");
      if (direction === "none") return Effect.succeed(null);
      return Effect.succeed(
        fixtureSignal(direction, new Date(input.candles[step]?.ts_ms ?? 0)),
      );
    },
  };
  const exitEngine = {
    computeExitLevels: () =>
      Effect.succeed({
        stopLoss: input.entry.stop_loss,
        takeProfit: input.entry.take_profit,
        scaleOutPrice: input.entry.scale_out_price,
      }),
    checkRsiExit: () => Effect.succeed(false),
  };
  const inactiveKillSwitch = {
    engage: () => Effect.void,
    disengage: () => Effect.void,
    isEngaged: () => Effect.succeed(false),
    getReason: () => Effect.succeed(""),
  };
  const inactiveCircuitBreaker = {
    recordTradeResult: () => Effect.void,
    isOpen: () => Effect.succeed(false),
    getReason: () => Effect.succeed(""),
    currentDailyLossPct: () => Effect.succeed(0),
    reset: () => Effect.void,
  };

  const options = makeOptions(input);
  const events = [];
  const trades = [];
  let seenTrades = 0;
  let finalPosition = null;
  let finalCapital = String(input.initial_capital);
  for (step = 0; step < input.candles.length; step += 1) {
    const result = await Effect.runPromise(
      runPaperTradingIteration(options).pipe(
        Effect.provideService(PaperTradingRepository, repo),
        Effect.provideService(MarketDataGateway, gateway),
        Effect.provideService(ExchangeAdapter, adapter),
        Effect.provideService(RiskGuard, { check: () => Effect.void }),
        Effect.provideService(KillSwitch, inactiveKillSwitch),
        Effect.provideService(CircuitBreaker, inactiveCircuitBreaker),
        Effect.provideService(SignalComposer, composer),
        Effect.provideService(ExitEngine, exitEngine),
      ),
    );
    const portfolio = await Effect.runPromise(repo.getPortfolio());
    const capital = dec(portfolio.capital);
    events.push({
      step,
      action: result.action,
      capital,
      position: positionOut(result.position),
    });
    finalPosition = result.position;
    finalCapital = capital;
    const rows = tradeRows(db);
    for (const row of rows.slice(seenTrades)) {
      trades.push({
        step,
        side: row.side,
        entry_price: row.entry_price_value,
        exit_price: row.exit_price_value,
        size: row.size_value,
        pnl: row.pnl_value,
        pnl_pct: row.pnl_pct_value,
        exit_reason: row.exit_reason,
      });
    }
    seenTrades = rows.length;
    if (result.action === "closed") {
      for (; step + 1 < input.candles.length; step += 1) {
        events.push({
          step: step + 1,
          action: "flat",
          capital: finalCapital,
          position: null,
        });
      }
      break;
    }
  }

  return {
    events,
    trades,
    final_state: {
      capital: finalCapital,
      position: positionOut(finalPosition),
    },
  };
}

const input = await new Response(Bun.stdin.stream()).text();
for (const line of input.split("\n")) {
  if (!line.trim()) continue;
  const scenario = JSON.parse(line) as Scenario;
  process.stdout.write(`${JSON.stringify(await runScenario(scenario))}\n`);
}
