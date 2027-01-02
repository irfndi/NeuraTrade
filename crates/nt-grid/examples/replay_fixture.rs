mod replay_support;

use nt_grid::{FillReason, PaperEngineConfig, ResumeState, Side, run_paper_engine_from};
use nt_market::Candle;
use nt_risk::{Money, RiskLimits};
use replay_support::{decimal, micros};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Inputs {
    initial_capital: f64,
    config: Config,
    rust_risk: Risk,
    candles: Vec<GridCandle>,
}

#[derive(Deserialize)]
struct GridCandle {
    #[serde(flatten)]
    bar: replay_support::Candle,
    volume: f64,
}

#[derive(Deserialize)]
struct Config {
    step_bp: i64,
    target_ratio_x100: i64,
    grid_max_grids: i64,
    slippage_bps: i64,
    max_position_pct: i64,
    maker_fee_bp: i64,
    taker_fee_bp: i64,
}

#[derive(Deserialize)]
struct Risk {
    min_capital: f64,
    max_position_pct: i64,
    max_notional_pct: i64,
    max_drawdown_pct: i64,
    max_daily_loss_pct: i64,
    max_trades_per_day: u32,
    max_leverage: i64,
}

fn side_name(side: Side) -> &'static str {
    match side {
        Side::Long => "long",
        Side::Short => "short",
    }
}

fn replay(input: Inputs) -> Value {
    let c = input.config;
    let cfg = PaperEngineConfig {
        step_bp: c.step_bp,
        target_ratio_x100: c.target_ratio_x100,
        grid_max_grids: c.grid_max_grids,
        slippage_bps: c.slippage_bps,
        max_position_size_pct: c.max_position_pct,
        fee_bp: c.taker_fee_bp,
        maker_fee_bp: c.maker_fee_bp,
    };
    let risk = input.rust_risk;
    let limits = RiskLimits {
        min_capital: Money(micros(risk.min_capital)),
        max_position_size_pct: risk.max_position_pct,
        max_notional_pct: risk.max_notional_pct,
        max_drawdown_pct: risk.max_drawdown_pct,
        max_daily_loss_pct: risk.max_daily_loss_pct,
        max_trades_per_day: risk.max_trades_per_day,
        max_leverage: Some(risk.max_leverage),
        ..RiskLimits::live()
    };
    let initial = Money(micros(input.initial_capital));
    let candles: Vec<_> = input
        .candles
        .iter()
        .map(|GridCandle { bar, volume }| Candle {
            open_ts_ms: bar.ts_ms,
            open: Money(micros(bar.open)),
            high: Money(micros(bar.high)),
            low: Money(micros(bar.low)),
            close: Money(micros(bar.close)),
            volume_base_micros: micros(*volume),
        })
        .collect();

    let run = |bars: &[Candle]| {
        run_paper_engine_from(bars, &cfg, initial, &limits, &ResumeState::default())
    };
    let (events, ledger, end) = run(&candles);
    let mut fills = Vec::new();
    let mut closes = Vec::new();
    let mut entries = Vec::new();
    let mut capital = initial.0;
    let mut entry_ts = None;
    let mut entry_fee = 0;
    let mut running_gross = 0;
    let mut running_fees = 0;
    for event in events {
        // Ledger exposes totals, not its individual rows. Each causal prefix
        // ends at this fill (at most one per bar), so the delta is the actual
        // recorded cash flow, not a reimplementation of order accounting.
        let (_, prefix, state) = run(&candles[..=event.bar]);
        let totals = prefix.totals();
        let gross = totals.gross_micros - running_gross;
        let fee = totals.fees_micros - running_fees;
        assert_eq!(fee, event.fee.0);
        running_gross = totals.gross_micros;
        running_fees = totals.fees_micros;
        let timestamp = candles[event.bar].open_ts_ms;
        let side = side_name(event.side);
        let reason = match event.reason {
            FillReason::Entry => "entry",
            FillReason::Target => "target",
            FillReason::Stop => "stop",
        };
        let qty = decimal(event.qty_base_micros.abs());
        fills.push(json!({
            "ts_ms": timestamp, "side": side, "reason": reason,
            "price": decimal(event.price.0), "qty": qty,
        }));
        entries.push(json!({
            "ts_ms": timestamp, "side": side, "reason": reason,
            "signed_qty": decimal(event.qty_base_micros),
            "gross": decimal(gross), "fee": decimal(fee), "net": decimal(gross - fee),
        }));
        if event.reason == FillReason::Entry {
            entry_ts = Some(timestamp);
            entry_fee = fee;
        } else {
            let after = initial.0 + state.closed_realized;
            closes.push(json!({
                "entry_ts_ms": entry_ts.take().expect("exit without an entry"),
                "ts_ms": timestamp, "side": side, "reason": reason,
                "capital_before": decimal(capital), "capital_after": decimal(after),
                "realized_pnl": decimal(after - capital), "fee": decimal(entry_fee + fee),
            }));
            capital = after;
        }
    }
    let totals = ledger.totals();
    assert_eq!(totals.fills as usize, entries.len());
    assert_eq!(totals.gross_micros, running_gross);
    assert_eq!(totals.fees_micros, running_fees);
    json!({
        "fills": fills,
        "ledger": closes,
        "final_state": {
            "capital": decimal(initial.0 + end.closed_realized),
            "peak_capital": decimal(end.peak.0),
            "last_ts_ms": candles.last().map(|bar| bar.open_ts_ms),
            "position": end.position.map(|position| json!({
                "side": side_name(position.side),
                "price": decimal(position.entry_price.0),
                "qty": decimal(position.qty_base_micros.abs()),
                "entry_ts_ms": entry_ts.expect("open position without an entry"),
            })),
        },
        "native_ledger": {
            "entries": entries, "gross": decimal(totals.gross_micros),
            "fees": decimal(totals.fees_micros), "net": decimal(totals.net_micros()),
        },
        "native_state": {
            "day_index": end.day_index, "day_fills": end.day_fills,
            "day_start_capital": decimal(end.day_start_capital.0),
            "bars_consumed": end.bar_offset, "fill_count": end.event_count,
            "window_fills": end.window_fills,
            "open_entry_net": end.position.map(|position| decimal(position.entry_net)),
        },
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    replay_support::run(replay)
}
