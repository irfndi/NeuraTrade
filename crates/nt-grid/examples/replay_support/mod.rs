use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{env, error::Error, fs};

#[derive(Deserialize)]
struct Scenario<T> {
    name: String,
    inputs: T,
}

#[derive(Deserialize)]
pub struct Candle {
    pub ts_ms: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
}

pub fn micros(value: f64) -> i64 {
    (value * 1_000_000.0).round() as i64
}

pub fn decimal(value: i64) -> String {
    let (abs, sign) = (value.unsigned_abs(), if value < 0 { "-" } else { "" });
    let mut text = format!("{sign}{}.{:06}", abs / 1_000_000, abs % 1_000_000);
    text.truncate(text.trim_end_matches('0').trim_end_matches('.').len());
    text
}

pub fn run<T: DeserializeOwned>(replay: impl Fn(T) -> Value) -> Result<(), Box<dyn Error>> {
    let path = env::args()
        .nth(1)
        .ok_or("usage: replay_fixture <fixture.json>")?;
    let fixtures: Vec<Scenario<T>> = serde_json::from_slice(&fs::read(path)?)?;
    let mut results = serde_json::Map::new();
    for scenario in fixtures {
        let previous = results.insert(scenario.name.clone(), replay(scenario.inputs));
        if previous.is_some() {
            return Err(format!("duplicate scenario: {}", scenario.name).into());
        }
    }
    println!("{}", Value::Object(results));
    Ok(())
}
