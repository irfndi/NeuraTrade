import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { FuturesExchangeAdapter } from "../src/exchange/futures-adapter.ts";
import { MarketDataGateway } from "../src/market-data/gateway.ts";
import { runGridPaperTradingIteration } from "../src/paper-trading/grid-engine.ts";
import {
  PaperTradingRepository,
  PaperTradingRepositorySQLiteLive,
} from "../src/paper-trading/repository.ts";
import type {
  GridPaperState,
  GridPaperTrade,
} from "../src/paper-trading/types.ts";
import { CircuitBreaker } from "../src/risk/circuit-breaker.ts";
import { RiskGuard } from "../src/risk/guards.ts";
import { KillSwitch } from "../src/risk/kill-switch.ts";
import { Decimal, money } from "../src/utils/money.ts";

type Bar = {
  ts_ms: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

type GridInputs = {
  market: { exchange: string; symbol: string; timeframe: string };
  initial_capital: number;
  candles: Bar[];
  config: {
    step_bp: number;
    target_ratio_x100: number;
    grid_max_grids: number;
    slippage_bps: number;
    grid_pause_after_loss_bars: number;
    trend_filter_period: number;
    only_with_trend?: boolean;
    chop_gate_adx: number;
    leverage: number;
    maker_fee_bp: number;
    taker_fee_bp: number;
    max_position_pct: number;
    max_drawdown_pct: number;
  };
};

const decimal = (value: string | number | Decimal) => money(value).toString();

function candle({ ts_ms, ...bar }: Bar) {
  return { ...bar, timestamp: new Date(ts_ms) };
}

function unexpectedCall() {
  return Effect.die("fixture attempted to use an external service");
}

function gridPosition(state: GridPaperState | null) {
  if (!state?.side) return null;
  if (!state.entryFilledQty || !state.entryOpenedAt) {
    throw new Error("grid replay open position has no quantity or timestamp");
  }
  return {
    side: state.side,
    price: decimal(state.entryPrice),
    qty: decimal(state.entryFilledQty),
    entry_ts_ms: state.entryOpenedAt.getTime(),
  };
}

function gridClose(
  trade: GridPaperTrade,
  entry: NonNullable<ReturnType<typeof gridPosition>>,
  ts_ms: number,
  config: GridInputs["config"],
) {
  const reason = trade.exitReason;
  const feeBps =
    reason === "target"
      ? config.maker_fee_bp * 2
      : config.maker_fee_bp + config.taker_fee_bp;
  return {
    fill: {
      ts_ms,
      side: trade.side,
      reason,
      qty: entry.qty,
      price: decimal(trade.exitPrice),
    },
    ledgerEntry: {
      entry_ts_ms: entry.entry_ts_ms,
      ts_ms,
      side: trade.side,
      reason,
      capital_before: decimal(trade.capitalBefore),
      capital_after: decimal(trade.capitalAfter),
      realized_pnl: decimal(trade.capitalAfter.minus(trade.capitalBefore)),
      fee: decimal(
        trade.capitalBefore
          .times(config.max_position_pct)
          .times(config.leverage)
          .times(feeBps)
          .div(1_000_000),
      ),
    },
  };
}

function gridSnapshot(state: GridPaperState | null, initialCapital: number) {
  return {
    final_state: {
      capital: decimal(state?.capital ?? initialCapital),
      peak_capital: decimal(state?.peakCapital ?? initialCapital),
      last_ts_ms: state?.lastTimestamp?.getTime() ?? null,
      position: gridPosition(state),
    },
    native_state: {
      paused: state?.paused ?? 0,
      killed: state?.killed ?? false,
    },
  };
}

async function replayGrid(input: GridInputs) {
  const c = input.config;
  const { exchange, symbol, timeframe } = input.market;
  const candles = input.candles.map((bar) => ({
    ...candle(bar),
    ...input.market,
  }));
  const options = {
    ...input.market,
    initialCapital: input.initial_capital,
    gridStepPct: c.step_bp / 100,
    gridMaxGrids: c.grid_max_grids,
    gridPauseAfterLossBars: c.grid_pause_after_loss_bars,
    targetRatio: c.target_ratio_x100 / 100,
    trendFilterPeriod: c.trend_filter_period,
    onlyWithTrend: c.only_with_trend ?? false,
    chopGateAdxThreshold: c.chop_gate_adx,
    leverage: c.leverage,
    feePct: c.maker_fee_bp / 100,
    takerExitFeePct: c.taker_fee_bp / 100,
    slippageBps: c.slippage_bps,
    maxPositionPct: c.max_position_pct,
    maxDrawdownPct: c.max_drawdown_pct,
    replayBars: candles.length,
    isLive: false,
  };
  using db = new Database(":memory:");
  const layer = Layer.mergeAll(
    PaperTradingRepositorySQLiteLive(db),
    Layer.succeed(MarketDataGateway, {
      fetchOHLCV: () => Effect.succeed(candles),
      fetchTick: unexpectedCall,
      fetchOrderBook: unexpectedCall,
      fetchSymbols: unexpectedCall,
      fetchDemoSymbols: unexpectedCall,
      fetch24hrVolumes: unexpectedCall,
      fetchFundingRates: unexpectedCall,
    }),
    Layer.succeed(FuturesExchangeAdapter, {
      placeOrder: unexpectedCall,
      closePosition: unexpectedCall,
      getPosition: unexpectedCall,
      getBalance: unexpectedCall,
      setLeverage: unexpectedCall,
      setMarginMode: unexpectedCall,
      setPositionMode: unexpectedCall,
    }),
    Layer.succeed(RiskGuard, { check: unexpectedCall }),
    Layer.succeed(KillSwitch, {
      isEngaged: () => Effect.succeed(false),
      getReason: unexpectedCall,
      engage: unexpectedCall,
      disengage: unexpectedCall,
    }),
    Layer.succeed(CircuitBreaker, {
      isOpen: () => Effect.succeed(false),
      getReason: unexpectedCall,
      currentDailyLossPct: () => Effect.succeed(0),
      recordTradeResult: () => Effect.void,
      reset: unexpectedCall,
    }),
  );

  return await Effect.runPromise(
    Effect.gen(function* () {
      if (candles.length <= c.trend_filter_period) {
        return {
          fills: [],
          ledger: [],
          ...gridSnapshot(null, input.initial_capital),
        };
      }
      const repo = yield* PaperTradingRepository;
      yield* repo.ensureTables();
      const fills = [];
      const ledger = [];
      const recordedTrades = new Set<string>();
      let state = null;
      for (let i = c.trend_filter_period; i < candles.length; i++) {
        const previous = gridPosition(state);
        const previousTs = state?.lastTimestamp?.getTime();
        yield* runGridPaperTradingIteration(options);
        state = yield* repo.getGridState(exchange, symbol, timeframe);
        const ts_ms = state?.lastTimestamp?.getTime();
        if (ts_ms === undefined || ts_ms === previousTs) break;
        if (ts_ms !== candles[i].timestamp.getTime()) {
          throw new Error(`grid replay skipped candle ${i}`);
        }
        const trades = yield* repo.listRecentGridTrades(
          exchange,
          symbol,
          timeframe,
          candles.length,
        );
        for (const trade of trades) {
          if (recordedTrades.has(trade.id)) continue;
          recordedTrades.add(trade.id);
          if (!previous) {
            throw new Error(
              "grid replay booked an exit without a recorded entry",
            );
          }
          const close = gridClose(trade, previous, ts_ms, c);
          fills.push(close.fill);
          ledger.push(close.ledgerEntry);
        }
        const position = gridPosition(state);
        if (position?.entry_ts_ms === ts_ms) {
          fills.push({
            ts_ms,
            side: position.side,
            reason: "entry",
            price: position.price,
            qty: position.qty,
          });
        }
      }
      return { fills, ledger, ...gridSnapshot(state, input.initial_capital) };
    }).pipe(Effect.provide(layer)),
  );
}

const input = await Bun.stdin.text();
for (const line of input.split("\n")) {
  if (line.trim())
    console.log(JSON.stringify(await replayGrid(JSON.parse(line))));
}
