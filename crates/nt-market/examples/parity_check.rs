use nt_market::{Candle, Panel};
use nt_risk::{
    EquityWindow, Money, RiskLimits, ThroughputLimits, ThroughputWindow, TradeIntent, approve_full,
};
use std::{collections::HashSet, env, fs, io, path::PathBuf, process::ExitCode};

const HEADER: &str = "id\tinput\tts_expected\trust_expected\tparity";
type Observe = fn(&str) -> String;
const DOMAINS: [(&str, Observe); 3] = [("money", money), ("candles", candles), ("risk", risk)];

fn parse<T: std::str::FromStr>(value: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    value
        .parse()
        .unwrap_or_else(|err| panic!("{value}: {err:?}"))
}

fn money(input: &str) -> String {
    let value = match input.split_once(':') {
        Some(("whole", amount)) => Money::usdt(parse(amount)),
        Some(("micros", amount)) => Money(parse(amount)),
        None if matches!(input, "null" | "undefined") => Money::ZERO,
        _ => panic!("unknown money input: {input}"),
    };
    format!("{}|{}|{}", value.0, value.render(), value.0)
}

fn candles(input: &str) -> String {
    let panel = Panel::new(if input == "-" {
        vec![]
    } else {
        input
            .split(';')
            .map(|row| {
                let fields: Vec<_> = row.split(':').collect();
                let [ts, o, h, l, c, v] = fields[..] else {
                    panic!("invalid candle: {row}");
                };
                Candle {
                    open_ts_ms: parse(ts),
                    open: Money(parse(o)),
                    high: Money(parse(h)),
                    low: Money(parse(l)),
                    close: Money(parse(c)),
                    volume_base_micros: parse(v),
                }
            })
            .collect()
    });
    let latest = panel.latest_close().map_or("-".into(), |m| m.0.to_string());
    let closes = panel.closes().map(|m| m.0.to_string()).collect::<Vec<_>>();
    format!(
        "{}|{}|{latest}|{}",
        panel.len(),
        panel.is_empty(),
        closes.join(",")
    )
}

fn allowlist(input: &str) -> Option<Vec<String>> {
    (input != "-").then(|| input.split('+').map(str::to_owned).collect())
}

fn risk(input: &str) -> String {
    let fields: Vec<_> = input.split(',').collect();
    let [
        capital,
        peak,
        day_start,
        _pnl,
        position,
        notional,
        min_orderable,
        leverage,
        live,
        daily_count,
        symbol,
        product,
        window_count,
        gross,
        fees,
        floor,
        max_position,
        max_notional,
        max_drawdown,
        max_daily_loss,
        live_enabled,
        max_daily_count,
        symbols,
        products,
        max_leverage,
        max_window_count,
        max_fee_share,
    ] = fields[..]
    else {
        panic!("invalid risk input: {input}");
    };
    let capital = Money(parse(capital));
    let leverage = (leverage != "-").then(|| parse(leverage));
    let decision = approve_full(
        capital,
        &EquityWindow {
            current: capital,
            peak: Money(parse(peak)),
            day_start: Money(parse(day_start)),
        },
        Money(parse(position)),
        Money(parse(notional)),
        Money(parse(min_orderable)),
        leverage.unwrap_or(1),
        &RiskLimits {
            min_capital: Money(parse(floor)),
            max_position_size_pct: parse(max_position),
            max_notional_pct: parse(max_notional),
            max_drawdown_pct: parse(max_drawdown),
            max_daily_loss_pct: parse(max_daily_loss),
            live_trading_enabled: live_enabled == "1",
            max_trades_per_day: parse(max_daily_count),
            allowed_symbols: allowlist(symbols),
            allowed_product_types: allowlist(products),
            max_leverage: (max_leverage != "-").then(|| parse(max_leverage)),
        },
        &TradeIntent {
            is_live: live == "1",
            trades_today: parse(daily_count),
            symbol: match symbol {
                "BTC/USDT" => "BTC/USDT",
                "ETH/USDT" => "ETH/USDT",
                _ => panic!("unknown fixture symbol: {symbol}"),
            },
            product_type: match product {
                "-" => None,
                "USDT-FUTURES" => Some("USDT-FUTURES"),
                "SPOT" => Some("SPOT"),
                _ => panic!("unknown fixture product: {product}"),
            },
            leverage,
        },
        &ThroughputWindow {
            trades: parse(window_count),
            gross_micros: parse(gross),
            fees_micros: parse(fees),
        },
        &ThroughputLimits {
            max_trades_per_window: parse(max_window_count),
            max_fee_share_bp: parse(max_fee_share),
        },
    );
    match decision {
        Ok((_, notes)) => format!("allow||{}", notes.join(";")),
        Err((hard, notes)) => format!("deny|{}|{}", hard.join(";"), notes.join(";")),
    }
}

fn capture(domain: &str, observe: Observe) -> io::Result<()> {
    for line in io::stdin().lines() {
        let line = line?;
        let (id, input) = line.split_once('\t').expect("capture row: id and input");
        println!("{domain}\t{id}\t{}", observe(input));
    }
    Ok(())
}

fn check(domain: &str, observe: Observe) -> io::Result<bool> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/money-risk-parity");
    let data = fs::read_to_string(root.join(format!("{domain}.tsv")))?;
    let mut lines = data.lines();
    assert_eq!(lines.next(), Some(HEADER), "invalid {domain} header");
    let (mut passed, mut matched) = (0, 0);
    let mut ids = HashSet::new();
    for row in lines {
        let fields: Vec<_> = row.split('\t').collect();
        let [id, input, ts_expected, expected, parity] = fields[..] else {
            panic!("invalid {domain} fixture row: {row}");
        };
        let parity_valid = if ts_expected == expected {
            parity == "match"
        } else {
            parity.strip_prefix("diverge:").is_some_and(|tag| {
                !tag.is_empty()
                    && tag
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_+-".contains(&b))
            })
        };
        assert!(
            !id.is_empty()
                && ids.insert(id)
                && !input.is_empty()
                && !ts_expected.is_empty()
                && !expected.is_empty()
                && parity_valid,
            "invalid {domain} fixture row: {row}"
        );
        let actual = observe(input);
        if actual == expected {
            passed += 1;
        } else {
            eprintln!("Rust {domain}/{id}: expected {expected}, got {actual}");
        }
        matched += usize::from(parity == "match");
    }
    let total = ids.len();
    assert!(total > 0, "no {domain} fixture rows");
    println!(
        "Rust {domain}: {passed}/{total} passed, {matched} match, {} diverge",
        total - matched
    );
    Ok(passed == total)
}

fn main() -> io::Result<ExitCode> {
    let args: Vec<_> = env::args().skip(1).collect();
    if let [mode, domain] = args.as_slice()
        && mode == "--capture"
        && let Some(&(domain, observe)) = DOMAINS.iter().find(|(name, _)| name == domain)
    {
        capture(domain, observe)?;
        return Ok(ExitCode::SUCCESS);
    }
    assert!(args.is_empty(), "usage: parity_check [--capture DOMAIN]");
    let mut passed = true;
    for (domain, observe) in DOMAINS {
        passed &= check(domain, observe)?;
    }
    Ok(if passed {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}
