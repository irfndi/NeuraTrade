#!/usr/bin/env python3
"""Run the isolated Blood grid replay against TS goldens and an optional TS oracle."""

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


def encode_inputs(scenarios):
    return "".join(json.dumps(case["inputs"], allow_nan=False) + "\n" for case in scenarios)


def decode_outputs(label, stdout, count):
    rows = [json.loads(line) for line in stdout.splitlines()]
    if len(rows) != count:
        raise ValueError(f"{label}: expected {count} observations, got {len(rows)}")
    return rows


def replay_blood(scenarios, replay_dir):
    result = subprocess.run(
        ["./replay"], cwd=replay_dir, input=encode_inputs(scenarios),
        text=True, check=True, capture_output=True,
    )
    return decode_outputs("Blood replay", result.stdout, len(scenarios))


def replay_ts(scenarios):
    result = subprocess.run(
        ["bun", "run", "scripts/blood-grid-oracle.ts"], cwd=CLI, input=encode_inputs(scenarios),
        text=True, check=True, capture_output=True,
    )
    return decode_outputs("TypeScript oracle", result.stdout, len(scenarios))


def compare(label, scenarios, expected, actual):
    matches = 0
    for case, want, got in zip(scenarios, expected, actual):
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
        config = dict(
            template["config"],
            step_bp=rng.choice([25, 50, 100, 175, 250]),
            grid_max_grids=rng.randint(1, 5),
            target_ratio_x100=rng.choice([50, 100, 150, 200]),
            slippage_bps=rng.randint(0, 70),
            grid_pause_after_loss_bars=rng.randint(0, 5),
            trend_filter_period=rng.choice([0, 3, 7]),
            only_with_trend=bool(rng.getrandbits(1)),
            chop_gate_adx=rng.choice([0, 0, 14, 25, 45]),
            leverage=rng.choice([1, 2, 3, 5, 10, 20]),
            maker_fee_bp=rng.randint(0, 10),
            taker_fee_bp=rng.randint(0, 15),
            max_position_pct=rng.choice([5, 10, 17, 30, 50]),
            max_drawdown_pct=rng.choice([1, 4, 15, 100, 100]),
        )
        price = rng.randrange(5_000, 50_000)
        candles = []
        for i in range(rng.choice([0, 12, 32, 48])):
            close = rng.randint(price * 97 // 100, price * 103 // 100)
            low = rng.randint(min(price, close) * 94 // 100, min(price, close))
            high = rng.randint(max(price, close), max(price, close) * 106 // 100)
            candles.append(dict(ts_ms=i * 900_000, open=price / 100, high=high / 100,
                                low=low / 100, close=close / 100, volume=1))
            price = close
        yield dict(name=f"seed-{seed}", inputs=dict(
            template, initial_capital=rng.randint(100, 9_000), config=config, candles=candles))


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
        os.environ.get("GRID_PARITY_FIXTURE", ROOT / "fixtures/parity/grid-parity.json")))
    parser.add_argument("--fuzz-seeds", type=seed_range, metavar="START:COUNT")
    args = parser.parse_args()
    try:
        cases = json.loads(args.fixtures.read_text(encoding="utf-8"))
        if not cases or len({case["name"] for case in cases}) != len(cases):
            raise ValueError("expected nonempty fixtures with unique case names")
        passed = compare("grid golden", cases, [case["ts"] for case in cases],
                         replay_blood(cases, args.replay_dir))
        if args.fuzz_seeds:
            start, count = args.fuzz_seeds
            scenarios = list(generate(start, count, cases[0]["inputs"]))
            passed &= compare("grid differential", scenarios, replay_ts(scenarios),
                              replay_blood(scenarios, args.replay_dir))
    except subprocess.CalledProcessError as error:
        print(error.stderr.rstrip(), file=sys.stderr)
        return 1
    except (KeyError, OSError, TypeError, ValueError) as error:
        print(f"grid parity: {error}", file=sys.stderr)
        return 1
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
