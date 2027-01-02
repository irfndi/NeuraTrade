import ladderFixture from "../../../fixtures/parity/ladder-parity.json";
import {
  advanceLadderBar,
  freshWorkingState,
  type LadderPaperTradingOptions,
} from "../src/paper-trading/ladder-engine.ts";
import { calculateSMA } from "../src/scalping/indicators.ts";
import type { LadderPaperRungState } from "../src/paper-trading/types.ts";
import { Decimal, money } from "../src/utils/money.ts";

type LadderInputs = (typeof ladderFixture)[number]["inputs"];
type Bar = LadderInputs["candles"][number];

const decimal = (value: string | number | Decimal) => money(value).toString();

function candle({ ts_ms, ...bar }: Bar) {
  return { ...bar, timestamp: new Date(ts_ms) };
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
    trendFilterPeriod: c.trend_filter_period,
    onlyWithTrend: c.only_with_trend,
    chopGateAdxThreshold: c.chop_gate_adx,
    maxHoldBars: c.max_hold_bars,
    stopRatio: c.stop_ratio_x100 / 100,
    conservativeIntrabar: c.conservative_intrabar,
    maxDrawdownPct: c.max_drawdown_pct,
    slippageBps: c.slippage_bps,
    fundingRatePct8h: c.funding_rate_pct8h,
    maxPositionDrawdownPct: c.max_position_drawdown_pct,
    maintenanceMarginRate: c.maintenance_margin_rate,
    maxPositionPct: s.max_position_pct,
    leverage: s.leverage,
    maxLeverage: s.max_leverage,
    fullyDynamicLeverage: s.fully_dynamic,
    feePct: s.maker_fee_bp / 100,
    takerExitFeePct: s.taker_fee_bp / 100,
    liveEntryCrossBps: s.entry_cross_bps,
    maxNotionalPct: s.max_notional_pct < 0 ? undefined : s.max_notional_pct,
  };
  const state = freshWorkingState(input.initial_capital);
  state.capital = money(input.starting_capital);
  const bars = input.candles.map(candle);
  const prefix = Array.from({ length: input.first_bar_index }, (_, i) => ({
    ...bars[0],
    timestamp: new Date(
      bars[0].timestamp.getTime() - (input.first_bar_index - i) * input.bar_ms,
    ),
  }));
  const candles = [...prefix, ...bars];
  const trendSeries =
    c.trend_filter_period > 0
      ? calculateSMA(
          candles.map((bar) => bar.close),
          c.trend_filter_period,
        )
      : null;
  const fills = [];
  const ledger = [];
  const bar_state = [];
  // The ledger `fee` is the modeled fee's capital impact reconstructed for
  // comparison. Inputs are clamped exactly like the TS engine: position
  // percent in [0, 100], leverage >= 1, integer rungs >= 1. Pass-through
  // liquidation exits carry zero fee.
  const feePctClamped = Math.max(0, Math.min(100, s.max_position_pct));
  const leverageClamped = Math.max(1, s.leverage);
  const rungsClamped = Math.max(1, Math.floor(c.rungs));
  for (let i = input.first_bar_index; i < candles.length; i++) {
    const events = advanceLadderBar(state, candles, i, options, trendSeries);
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
            .times(feePctClamped)
            .times(leverageClamped)
            .times(feeBps)
            .div(rungsClamped * 1_000_000),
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

const input = await new Response(Bun.stdin.stream()).text();
for (const line of input.split(/\r?\n/)) {
  if (!line.trim()) continue;
  console.log(JSON.stringify(replayLadder(JSON.parse(line) as LadderInputs)));
}
