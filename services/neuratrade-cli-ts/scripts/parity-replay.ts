import { Database } from "bun:sqlite";
import { Effect, Layer, Predicate, Schema } from "effect";
import { resolve } from "node:path";
import gridFixture from "../../../fixtures/parity/grid-parity.json";
import ladderFixture from "../../../fixtures/parity/ladder-parity.json";
import { FuturesExchangeAdapter } from "../src/exchange/futures-adapter.ts";
import { MarketDataGateway } from "../src/market-data/gateway.ts";
import { runGridPaperTradingIteration } from "../src/paper-trading/grid-engine.ts";
import {
  advanceLadderBar,
  freshWorkingState,
  type LadderPaperTradingOptions,
} from "../src/paper-trading/ladder-engine.ts";
import {
  PaperTradingRepository,
  PaperTradingRepositorySQLiteLive,
} from "../src/paper-trading/repository.ts";
import type {
  GridPaperState,
  GridPaperTrade,
  LadderPaperRungState,
} from "../src/paper-trading/types.ts";
import { CircuitBreaker } from "../src/risk/circuit-breaker.ts";
import { RiskGuard } from "../src/risk/guards.ts";
import { KillSwitch } from "../src/risk/kill-switch.ts";
import { Decimal, money } from "../src/utils/money.ts";

type GridInputs = (typeof gridFixture)[number]["inputs"];
type LadderInputs = (typeof ladderFixture)[number]["inputs"];
type Bar = GridInputs["candles"][number];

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
      const repo = yield* PaperTradingRepository;
      yield* repo.ensureTables();
      const fills = [];
      const ledger = [];
      const recordedTrades = new Set<string>();
      let state = null;
      for (const bar of candles) {
        const previous = gridPosition(state);
        yield* runGridPaperTradingIteration(options);
        state = yield* repo.getGridState(exchange, symbol, timeframe);
        const ts_ms = bar.timestamp.getTime();
        if (state?.lastTimestamp?.getTime() !== ts_ms) {
          throw new Error(`grid replay did not advance to candle ${ts_ms}`);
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

function rungState(rung: LadderPaperRungState) {
  return {
    rung: rung.rungIndex,
    side: rung.side,
    filled: rung.filled,
    level: decimal(rung.level),
    step: decimal(rung.step),
    entry_price: decimal(rung.entryPrice),
    entry_bar: rung.entryBar,
    entry_ts_ms: rung.entryTimestamp,
    qty: decimal(rung.filledQtyExact ?? rung.filledQty ?? 0),
  };
}

function replayLadder(input: LadderInputs) {
  const c = input.config;
  const s = input.sizing;
  const options: LadderPaperTradingOptions = {
    ...input.market,
    initialCapital: input.initial_capital,
    rungs: c.rungs,
    gridStepPct: c.step_bp / 100,
    gridMaxGrids: c.grid_max_grids,
    gridPauseAfterLossBars: c.grid_pause_after_loss_bars,
    targetRatio: c.target_ratio_x100 / 100,
    trendFilterPeriod: 0,
    onlyWithTrend: c.only_with_trend,
    chopGateAdxThreshold: c.chop_gate_adx,
    maxHoldBars: c.max_hold_bars,
    stopRatio: c.stop_ratio_x100 / 100,
    conservativeIntrabar: c.conservative_intrabar,
    maxDrawdownPct: c.max_drawdown_pct,
    slippageBps: c.slippage_bps,
    maxPositionPct: s.max_position_pct,
    leverage: s.leverage,
    maxLeverage: s.max_leverage,
    fullyDynamicLeverage: s.fully_dynamic,
    feePct: s.maker_fee_bp / 100,
    takerExitFeePct: s.taker_fee_bp / 100,
    liveEntryCrossBps: s.entry_cross_bps,
  };
  const state = freshWorkingState(input.initial_capital);
  state.capital = money(input.starting_capital);
  const bars = input.candles.map(candle);
  // Match the window-relative indices of a resumed scenario without executing
  // the prefix. Fixture trend and ADX gates are disabled.
  const prefix = Array.from({ length: input.first_bar_index }, (_, i) => ({
    ...bars[0],
    timestamp: new Date(
      bars[0].timestamp.getTime() - (input.first_bar_index - i) * input.bar_ms,
    ),
  }));
  const candles = [...prefix, ...bars];
  const fills = [];
  const ledger = [];
  const bar_state = [];
  for (let i = input.first_bar_index; i < candles.length; i++) {
    const events = advanceLadderBar(state, candles, i, options);
    const ts_ms = candles[i].timestamp.getTime();
    for (const fill of events.fills) {
      fills.push({
        ts_ms: fill.entryTimestamp ?? ts_ms,
        side: fill.side,
        rung: fill.rungIndex,
        level: decimal(fill.level),
        price: decimal(fill.fillPrice),
        qty: decimal(fill.qty),
      });
    }
    for (const close of events.closes) {
      const feeBps =
        close.reason === "liquidation"
          ? 0
          : s.maker_fee_bp +
            (close.reason === "target" ? s.maker_fee_bp : s.taker_fee_bp) +
            s.entry_cross_bps;
      ledger.push({
        entry_ts_ms: close.entryTimestamp,
        ts_ms: close.closedTimestamp,
        side: close.side,
        rung: close.rungIndex,
        reason: close.reason,
        entry_price: decimal(close.entryPrice),
        exit_price: decimal(close.exitPrice),
        qty: decimal(close.qtyExact ?? close.qty ?? 0),
        capital_before: decimal(close.capitalBefore),
        capital_after: decimal(close.capitalAfter),
        realized_pnl: decimal(close.pnl),
        fee: decimal(
          money(close.capitalBefore)
            .times(s.max_position_pct)
            .times(s.leverage)
            .times(feeBps)
            .div(c.rungs * 1_000_000),
        ),
      });
    }
    bar_state.push({
      ts_ms,
      capital: decimal(state.capital),
      peak_capital: decimal(state.peak),
      paused: state.paused,
    });
  }
  return {
    fills,
    ledger,
    bar_state,
    final_state: {
      capital: decimal(state.capital),
      peak_capital: decimal(state.peak),
      wins: state.totalWins,
      losses: state.totalLosses,
      paused: state.paused,
      long_base: decimal(state.longBase),
      short_base: decimal(state.shortBase),
      long_rungs: state.longRungs.map(rungState),
      short_rungs: state.shortRungs.map(rungState),
    },
    native_state: {
      pause_elapsed: state.pauseElapsed ?? 0,
      provisional_paused: state.provisionalPaused ?? 0,
    },
  };
}

type Replay = Schema.JsonObject;
type JsonNode = Schema.Json | undefined;
type Scenario<T> = { name: string; inputs: T; ts?: Replay; rust?: Replay };
const sharedSections = ["fills", "ledger", "final_state", "bar_state"];
const precise = Decimal.clone({ precision: 100 });
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);
const readRustOutput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.JsonObject)),
);

function numeric(value: JsonNode): value is string | number {
  return (
    Predicate.isNumber(value) ||
    (Predicate.isString(value) &&
      /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))
  );
}

function differences(left: JsonNode, right: JsonNode, path: string): string[] {
  if (left === right) return [];
  if (isJsonArray(left) && isJsonArray(right)) {
    const changes = differences(left.length, right.length, `${path}.length`);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      changes.push(...differences(left[i], right[i], `${path}[${i}]`));
    }
    return changes;
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    return [...new Set([...Object.keys(left), ...Object.keys(right)])]
      .sort()
      .flatMap((key) => differences(left[key], right[key], `${path}.${key}`));
  }
  const delta =
    numeric(left) && numeric(right)
      ? ` (right - left: ${new precise(right).minus(left).toFixed()})`
      : "";
  const display = (value: JsonNode) => JSON.stringify(value) ?? "<missing>";
  return [`${path}: ${display(left)} -> ${display(right)}${delta}`];
}

const root = resolve(import.meta.dir, "../../..");
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--capture")) {
  throw new Error("usage: scripts/check-grid-ladder-parity.sh [--capture]");
}
const capture = args[0] === "--capture";

async function check<T>(
  kind: "grid" | "ladder",
  scenarios: readonly Scenario<T>[],
  replay: (inputs: T) => Replay | Promise<Replay>,
) {
  if (scenarios.length === 0) throw new Error(`${kind}: no scenarios`);
  const path = resolve(root, "fixtures/parity", `${kind}-parity.json`);
  const proc = Bun.spawnSync(
    [
      "cargo",
      "run",
      "--locked",
      "--quiet",
      "-p",
      `nt-${kind}`,
      "--example",
      "replay_fixture",
      "--",
      path,
    ],
    { cwd: resolve(root, "crates"), stderr: "inherit" },
  );
  if (proc.exitCode !== 0)
    throw new Error(`nt-${kind} replay exited ${proc.exitCode}`);
  const rustOutput = readRustOutput(proc.stdout.toString());
  if (Object.keys(rustOutput).length !== scenarios.length) {
    throw new Error(`nt-${kind} returned the wrong set of scenarios`);
  }
  let failed = false;
  const captured = [];
  for (const {
    name,
    inputs,
    ts: expectedTs,
    rust: expectedRust,
  } of scenarios) {
    const ts = await replay(inputs);
    const rust = rustOutput[name];
    if (!Object.hasOwn(rustOutput, name))
      throw new Error(`nt-${kind} missing scenario ${name}`);
    if (capture) {
      captured.push({ name, inputs, ts, rust });
    } else {
      for (const [engine, expected, actual] of [
        ["TS", expectedTs, ts],
        ["Rust", expectedRust, rust],
      ] as const) {
        const drift = differences(expected, actual, "output");
        if (drift.length > 0) {
          failed = true;
          console.error(
            `${kind}/${name} ${engine} GOLDEN DRIFT (expected -> actual):`,
          );
          for (const line of drift) console.error(`  ${line}`);
        } else {
          console.log(`${kind}/${name} ${engine} golden: match`);
        }
      }
    }
    const divergence = sharedSections.flatMap((key) =>
      differences(ts[key], rust[key], key),
    );
    console.log(
      `${kind}/${name} TS vs Rust: ${divergence.length === 0 ? "match" : `${divergence.length} differences (TS -> Rust)`}`,
    );
    for (const line of divergence) console.log(`  ${line}`);
  }
  return { failed, path, captured };
}

const grid = await check("grid", gridFixture, replayGrid);
const ladder = await check("ladder", ladderFixture, replayLadder);
if (capture) {
  for (const { path, captured } of [grid, ladder]) {
    await Bun.write(path, JSON.stringify(captured, null, 2) + "\n");
    console.log(`Wrote ${path}`);
  }
}
if (grid.failed || ladder.failed) process.exitCode = 1;
