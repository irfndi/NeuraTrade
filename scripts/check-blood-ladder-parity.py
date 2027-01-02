#!/usr/bin/env python3
"""Run the isolated Blood ladder replay against TS goldens and a seeded TS oracle."""

import argparse
from decimal import Decimal, InvalidOperation
import json
import os
import random
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "services/neuratrade-cli-ts"

SUBPROCESS_TIMEOUT = 120
MAX_FIRST_BAR_INDEX = 4096
MAX_CANDLES = 100_000
MAX_INTEGER_FIELD = 1_000_000
MAX_BAR_MS = 10_000_000_000
# Blood's decimal helpers mirror Decimal.js at 20 significant digits with a
# 0..28 scale clamp. Both envelopes agree for nonzero values whose scientific
# exponent is in [-9, 19], i.e. magnitude in [1e-9, 1e20).
ENVELOPE_MIN = Decimal("1e-9")
ENVELOPE_MAX = Decimal("1e20")
CANDLE_FIELDS = ("ts_ms", "open", "high", "low", "close", "volume")


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def parse_json_strict(text, label):
    try:
        return json.loads(text, object_pairs_hook=reject_duplicate_keys)
    except json.JSONDecodeError as error:
        raise ValueError(f"{label}: invalid JSON: {error}") from error


def normalize_value(value):
    if isinstance(value, dict):
        return {k: normalize_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize_value(v) for v in value]
    if isinstance(value, str):
        try:
            d = Decimal(value)
        except InvalidOperation:
            return value
        if d.is_finite():
            return d
    return value


def check_envelope(value, label, path="value"):
    if isinstance(value, dict):
        for key, item in value.items():
            check_envelope(item, label, f"{path}.{key}")
        return
    if isinstance(value, list):
        for index, item in enumerate(value):
            check_envelope(item, label, f"{path}[{index}]")
        return
    if isinstance(value, bool):
        return
    if isinstance(value, (int, float)):
        number = Decimal(str(value))
    elif isinstance(value, str):
        try:
            number = Decimal(value)
        except InvalidOperation:
            return
    else:
        return
    if not number.is_finite():
        raise ValueError(f"{label}: non-finite number at {path}")
    if number == 0:
        return
    magnitude = abs(number)
    if not (ENVELOPE_MIN <= magnitude < ENVELOPE_MAX):
        raise ValueError(
            f"{label}: {value!r} at {path} is outside the Blood decimal parity "
            f"envelope [{ENVELOPE_MIN}, {ENVELOPE_MAX})"
        )


def validate_integer_field(case_name, field, value, upper):
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{case_name}: {field} must be an integer")
    if value < 0 or value > upper:
        raise ValueError(f"{case_name}: {field} must be within [0, {upper}]")


def validate_scenario(case):
    name = case.get("name")
    if not isinstance(name, str) or not name:
        raise ValueError("fixture case needs a non-empty name")
    inputs = case.get("inputs")
    if not isinstance(inputs, dict):
        raise ValueError(f"{name}: inputs must be an object")
    candles = inputs.get("candles")
    if not isinstance(candles, list):
        raise ValueError(f"{name}: candles must be a list")
    if len(candles) > MAX_CANDLES:
        raise ValueError(f"{name}: candle count exceeds {MAX_CANDLES}")
    for index, candle in enumerate(candles):
        if not isinstance(candle, dict):
            raise ValueError(f"{name}: candle {index} must be an object")
        missing = [field for field in CANDLE_FIELDS if field not in candle]
        if missing:
            raise ValueError(f"{name}: candle {index} missing fields {missing}")
        for field in CANDLE_FIELDS:
            value = candle[field]
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                raise ValueError(f"{name}: candle {index} field {field} must be numeric")
    if "first_bar_index" not in inputs:
        raise ValueError(f"{name}: missing first_bar_index")
    validate_integer_field(
        name, "first_bar_index", inputs["first_bar_index"], MAX_FIRST_BAR_INDEX
    )
    bar_ms = inputs.get("bar_ms")
    if (
        not isinstance(bar_ms, int)
        or isinstance(bar_ms, bool)
        or bar_ms < 0
        or bar_ms > MAX_BAR_MS
    ):
        raise ValueError(f"{name}: bar_ms must be an integer within [0, {MAX_BAR_MS}]")
    config = inputs.get("config")
    sizing = inputs.get("sizing")
    if not isinstance(config, dict) or not isinstance(sizing, dict):
        raise ValueError(f"{name}: config and sizing must be objects")
    for field in (
        "grid_max_grids",
        "grid_pause_after_loss_bars",
        "rungs",
        "max_hold_bars",
        "trend_filter_period",
    ):
        if field in config:
            validate_integer_field(name, f"config.{field}", config[field], MAX_INTEGER_FIELD)
    check_envelope(inputs, f"{name} inputs")


def encode_inputs(scenarios):
    return "".join(json.dumps(case["inputs"], allow_nan=False) + "\n" for case in scenarios)


def decode_outputs(label, stdout, count):
    rows = [
        parse_json_strict(line, f"{label} output line")
        for line in stdout.splitlines()
        if line.strip()
    ]
    if len(rows) != count:
        raise ValueError(f"{label}: expected {count} observations, got {len(rows)}")
    return rows


def replay_blood(scenarios, replay_dir):
    result = subprocess.run(
        ["./replay"],
        cwd=replay_dir,
        input=encode_inputs(scenarios),
        text=True,
        check=True,
        capture_output=True,
        timeout=SUBPROCESS_TIMEOUT,
    )
    return decode_outputs("Blood replay", result.stdout, len(scenarios))


def replay_ts(scenarios):
    result = subprocess.run(
        ["bun", "run", "scripts/blood-ladder-oracle.ts"],
        cwd=CLI,
        input=encode_inputs(scenarios),
        text=True,
        check=True,
        capture_output=True,
        timeout=SUBPROCESS_TIMEOUT,
    )
    return decode_outputs("TypeScript oracle", result.stdout, len(scenarios))


def compare(label, scenarios, expected, actual):
    matches = 0
    for case, want, got in zip(scenarios, expected, actual):
        check_envelope(want, f"{label}/{case['name']} expected")
        check_envelope(got, f"{label}/{case['name']} actual")
        norm_want = normalize_value(want)
        norm_got = normalize_value(got)
        if norm_want == norm_got:
            matches += 1
            continue
        print(f"{label}/{case['name']}: drift", file=sys.stderr)
        for key in sorted(set(norm_want) | set(norm_got)):
            if norm_want.get(key) != norm_got.get(key):
                print(f"  {key}: expected {want.get(key)!r}, got {got.get(key)!r}", file=sys.stderr)
    print(f"{label}: {matches}/{len(scenarios)} match TS ({len(scenarios) - matches} drift)")
    return matches == len(scenarios)


def generate(start, count, template):
    for seed in range(start, start + count):
        rng = random.Random(seed)
        step_bp = rng.choice([25, 50, 100, 175, 250])
        config = dict(
            template["config"],
            step_bp=step_bp,
            grid_max_grids=rng.randint(1, 5),
            grid_pause_after_loss_bars=rng.randint(0, 4),
            rungs=rng.randint(1, 5),
            target_ratio_x100=rng.choice([50, 100, 150, 200]),
            only_with_trend=rng.random() < 0.15,
            chop_gate_adx=rng.choice([0, 0, 14, 25, 45]),
            max_hold_bars=rng.choice([0, 2, 5, 9]),
            stop_ratio_x100=rng.choice([0, 50, 100, 200]),
            conservative_intrabar=bool(rng.getrandbits(1)),
            max_drawdown_pct=rng.choice([0, 4, 8, 15, 100]),
            slippage_bps=rng.randint(0, 30),
            trend_filter_period=rng.choice([0, 0, 3, 5]),
            funding_rate_pct8h=rng.choice([0.0, 0.0, 0.01, -0.02]),
            max_position_drawdown_pct=rng.choice([0, 0, 2, 5, 10]),
            maintenance_margin_rate=rng.choice([0.0, 0.0, 0.005, 0.05]),
        )
        sizing = dict(
            template["sizing"],
            max_position_pct=rng.choice([5, 10, 25, 50, 100]),
            leverage=rng.choice([1, 2, 3, 5, 10, 20]),
            max_leverage=rng.choice([5, 10, 25, 50]),
            fully_dynamic=bool(rng.getrandbits(1)),
            maker_fee_bp=rng.randint(0, 10),
            taker_fee_bp=rng.randint(0, 15),
            entry_cross_bps=rng.choice([0, 5, 15, 30]),
            max_notional_pct=rng.choice([-1.0, -1.0, 5, 25, 100]),
        )
        timeframe, bar_ms = rng.choice([("5m", 300_000), ("15m", 900_000), ("1h", 3_600_000)])
        count_bars = rng.choice([16, 28, 40])
        price = rng.randrange(5_000, 50_000) / 100
        candles = []
        for i in range(count_bars):
            open_price = price
            close = max(1.0, open_price * (1.0 + rng.uniform(-0.035, 0.035)))
            span = open_price * (step_bp / 10_000) * rng.uniform(0.8, 3.0)
            high = max(open_price, close) + span * rng.random()
            low = max(0.01, min(open_price, close) - span * rng.random())
            candles.append(dict(
                ts_ms=i * bar_ms,
                open=open_price,
                high=high,
                low=low,
                close=close,
                volume=rng.uniform(0.5, 2.0),
            ))
            price = close
        initial = rng.uniform(100, 9_000)
        starting = initial * rng.choice([1.0, 1.0, 0.95, 0.85, 0.01])
        market = dict(template["market"], timeframe=timeframe)
        yield dict(name=f"seed-{seed}", inputs=dict(
            template,
            market=market,
            bar_ms=bar_ms,
            initial_capital=initial,
            starting_capital=starting,
            first_bar_index=rng.choice([0, 1, 3]),
            config=config,
            sizing=sizing,
            candles=candles,
        ))


def seed_range(value):
    try:
        start, count = map(int, value.split(":"))
    except ValueError:
        raise argparse.ArgumentTypeError("use START:COUNT") from None
    if start < 0 or count < 1:
        raise argparse.ArgumentTypeError("require START >= 0 and COUNT >= 1")
    return start, count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--replay-dir", required=True, type=Path,
                        help="directory containing the locally built replay binary")
    parser.add_argument("fixtures", nargs="?", type=Path, default=Path(
        os.environ.get("LADDER_PARITY_FIXTURE", ROOT / "fixtures/parity/ladder-parity.json")))
    parser.add_argument("--fuzz-seeds", type=seed_range, metavar="START:COUNT")
    args = parser.parse_args()
    try:
        cases = parse_json_strict(args.fixtures.read_text(encoding="utf-8"), "fixtures")
        if not isinstance(cases, list) or not cases:
            raise ValueError("expected nonempty fixture list")
        if len({case.get("name") for case in cases}) != len(cases):
            raise ValueError("expected fixtures with unique case names")
        for case in cases:
            validate_scenario(case)
            if "ts" not in case:
                raise ValueError(f"{case['name']}: missing ts observation")
            check_envelope(case["ts"], f"{case['name']} golden")
        passed = compare("ladder golden", cases, [case["ts"] for case in cases],
                         replay_blood(cases, args.replay_dir))
        if args.fuzz_seeds:
            start, count = args.fuzz_seeds
            scenarios = list(generate(start, count, cases[0]["inputs"]))
            for scenario in scenarios:
                validate_scenario(scenario)
            passed &= compare("ladder differential", scenarios, replay_ts(scenarios),
                              replay_blood(scenarios, args.replay_dir))
    except (KeyError, OSError, TypeError, ValueError) as error:
        print(f"ladder parity: {error}", file=sys.stderr)
        return 1
    except subprocess.TimeoutExpired as error:
        print(f"ladder parity: subprocess timed out after {SUBPROCESS_TIMEOUT}s: {error.cmd}", file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(error.stderr.rstrip(), file=sys.stderr)
        return 1
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
