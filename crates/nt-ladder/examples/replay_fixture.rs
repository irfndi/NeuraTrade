#[path = "../../nt-grid/examples/replay_support/mod.rs"]
mod replay_support;

use nt_ladder::{
    BarContext, Candle, CloseReason, LadderConfig, LadderState, Rung, SizingOptions, advance_bar,
};
use nt_risk::Money;
use replay_support::{decimal, micros};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Inputs {
    initial_capital: f64,
    starting_capital: f64,
    first_bar_index: u64,
    bar_ms: i64,
    config: Config,
    sizing: Sizing,
    candles: Vec<replay_support::Candle>,
}

#[derive(Deserialize)]
struct Config {
    step_bp: i64,
    grid_max_grids: i64,
    grid_pause_after_loss_bars: i64,
    rungs: u32,
    target_ratio_x100: i64,
    only_with_trend: bool,
    chop_gate_adx: i64,
    max_hold_bars: i64,
    stop_ratio_x100: i64,
    conservative_intrabar: bool,
    max_drawdown_pct: i64,
    slippage_bps: i64,
}

#[derive(Deserialize)]
struct Sizing {
    max_position_pct: i64,
    leverage: i64,
    max_leverage: i64,
    fully_dynamic: bool,
    maker_fee_bp: i64,
    taker_fee_bp: i64,
    entry_cross_bps: i64,
}

fn rung_state(rung: &Rung) -> Value {
    json!({
        "rung": rung.rung_index, "side": rung.side.as_str(), "filled": rung.filled,
        "level": decimal(rung.level.0), "step": decimal(rung.step.0),
        "entry_price": decimal(rung.entry_price.0),
        "entry_bar": rung.entry_bar, "entry_ts_ms": rung.entry_ts_ms,
        "qty": decimal(rung.filled_qty),
    })
}

fn replay(input: Inputs) -> Value {
    let c = input.config;
    let s = input.sizing;
    let mut state = LadderState::fresh(
        Money(micros(input.initial_capital)),
        LadderConfig {
            grid_step_bp: c.step_bp,
            grid_max_grids: c.grid_max_grids,
            grid_pause_after_loss_bars: c.grid_pause_after_loss_bars,
            rungs: c.rungs,
            target_ratio_x100: c.target_ratio_x100,
            only_with_trend: c.only_with_trend,
            chop_gate_adx: c.chop_gate_adx,
            max_hold_bars: c.max_hold_bars,
            stop_ratio_x100: c.stop_ratio_x100,
            conservative_intrabar: c.conservative_intrabar,
        },
    );
    state.capital = Money(micros(input.starting_capital));
    let sizing = SizingOptions {
        max_position_pct: s.max_position_pct,
        max_notional_pct: None,
        rungs: i64::from(c.rungs),
        leverage: s.leverage,
        fully_dynamic: s.fully_dynamic,
        max_leverage: s.max_leverage,
        spec: None,
        maker_fee_bp: s.maker_fee_bp,
        taker_exit_fee_bp: Some(s.taker_fee_bp),
        live_entry_cross_bps: s.entry_cross_bps,
    };
    let mut fills = Vec::new();
    let mut ledger = Vec::new();
    let mut bar_state = Vec::new();
    for (i, bar) in input.candles.iter().enumerate() {
        let open = micros(bar.open);
        let context = BarContext {
            bar_index: input.first_bar_index + i as u64,
            candle: Candle {
                open: Money(open),
                high: Money(micros(bar.high)),
                low: Money(micros(bar.low)),
                close: Money(micros(bar.close)),
                ts_ms: bar.ts_ms,
            },
            step: Money(open * c.step_bp / 10_000),
            slippage_bp: c.slippage_bps,
            rung_count: c.rungs,
            target_ratio_x100: c.target_ratio_x100,
            max_hold_bars: c.max_hold_bars,
            ms_per_bar: input.bar_ms,
            conservative_intrabar: c.conservative_intrabar,
            max_drawdown_pct: c.max_drawdown_pct,
            seed_reanchor_bps: 0,
            adx14: 0.0,
        };
        let events = advance_bar(&mut state, &context, sizing);
        for fill in events.fills {
            fills.push(json!({
                "ts_ms": bar.ts_ms, "side": fill.side.as_str(), "rung": fill.rung_index,
                "level": decimal(fill.level.0), "price": decimal(fill.fill_price.0),
                "qty": decimal(fill.qty),
            }));
        }
        for close in events.closes {
            let (reason, fee_bp) = match close.reason {
                CloseReason::Target => ("target", s.maker_fee_bp * 2 + s.entry_cross_bps),
                CloseReason::Stop => ("stop", s.maker_fee_bp + s.taker_fee_bp + s.entry_cross_bps),
                CloseReason::MaxHold => (
                    "max_hold",
                    s.maker_fee_bp + s.taker_fee_bp + s.entry_cross_bps,
                ),
                CloseReason::Liquidation => ("liquidation", 0),
            };
            // The engine folds fees into the modeled equity return rather than
            // emitting a separate debit. This is the fee component in USDT.
            let fee =
                close.capital_before.0 * fee_bp * s.leverage.max(1) / (i64::from(c.rungs) * 10_000);
            ledger.push(json!({
                "entry_ts_ms": close.entry_ts_ms, "ts_ms": close.closed_ts_ms,
                "side": close.side.as_str(), "rung": close.rung_index, "reason": reason,
                "entry_price": decimal(close.entry_price.0), "exit_price": decimal(close.exit_price.0),
                "qty": decimal(close.qty),
                "capital_before": decimal(close.capital_before.0),
                "capital_after": decimal(close.capital_after.0),
                "realized_pnl": decimal(close.pnl.0), "fee": decimal(fee),
            }));
        }
        bar_state.push(json!({
            "ts_ms": bar.ts_ms, "capital": decimal(state.capital.0),
            "peak_capital": decimal(state.peak_capital.0), "paused": state.paused,
        }));
    }
    json!({
        "fills": fills,
        "ledger": ledger,
        "bar_state": bar_state,
        "final_state": {
            "capital": decimal(state.capital.0), "peak_capital": decimal(state.peak_capital.0),
            "wins": state.total_wins, "losses": state.total_losses, "paused": state.paused,
            "long_base": decimal(state.long_base.0), "short_base": decimal(state.short_base.0),
            "long_rungs": state.long_rungs.iter().map(rung_state).collect::<Vec<_>>(),
            "short_rungs": state.short_rungs.iter().map(rung_state).collect::<Vec<_>>(),
        },
        "native_state": { "last_ts_ms": state.last_ts_ms, "bars_consumed": state.bars_consumed },
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    replay_support::run(replay)
}
