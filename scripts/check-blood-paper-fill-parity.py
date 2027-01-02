#!/usr/bin/env python3
"""Run the isolated Blood paper-fill replay against TS goldens and seeded fuzz."""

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
            parsed = Decimal(value)
        except InvalidOperation:
            return value
        if parsed.is_finite():
            return parsed
    return value


def encode_inputs(scenarios):
    return "".join(
        json.dumps(case["inputs"], separators=(",", ":"), allow_nan=False) + "\n"
        for case in scenarios
    )


def decode_outputs(label, stdout, count):
    rows = [json.loads(line) for line in stdout.splitlines()]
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
    )
    return decode_outputs("Blood replay", result.stdout, len(scenarios))


def replay_ts(scenarios):
    result = subprocess.run(
        ["bun", "run", "scripts/blood-paper-fill-oracle.ts"],
        cwd=CLI,
        input=encode_inputs(scenarios),
        text=True,
        check=True,
        capture_output=True,
    )
    return decode_outputs("TypeScript oracle", result.stdout, len(scenarios))


def first_diffs(want, got, path="$", out=None, limit=8):
    if out is None:
        out = []
    if len(out) >= limit:
        return out
    if type(want) is not type(got):
        out.append(f"{path}: expected {want!r}, got {got!r}")
        return out
    if isinstance(want, dict):
        for key in sorted(set(want) | set(got)):
            if key not in want or key not in got:
                out.append(f"{path}.{key}: expected {want.get(key)!r}, got {got.get(key)!r}")
            else:
                first_diffs(want[key], got[key], f"{path}.{key}", out, limit)
            if len(out) >= limit:
                break
    elif isinstance(want, list):
        if len(want) != len(got):
            out.append(f"{path}: expected length {len(want)}, got {len(got)}")
        for index, (left, right) in enumerate(zip(want, got)):
            first_diffs(left, right, f"{path}[{index}]", out, limit)
            if len(out) >= limit:
                break
    elif want != got:
        out.append(f"{path}: expected {want!r}, got {got!r}")
    return out


def compare(label, scenarios, expected, actual):
    matches = 0
    for case, want, got in zip(scenarios, expected, actual):
        norm_want = normalize_value(want)
        norm_got = normalize_value(got)
        if norm_want == norm_got:
            matches += 1
            continue
        print(f"{label}/{case['name']}: drift", file=sys.stderr)
        for diff in first_diffs(norm_want, norm_got):
            print(f"  {diff}", file=sys.stderr)
    print(f"{label}: {matches}/{len(scenarios)} match TS ({len(scenarios) - matches} drift)")
    return matches == len(scenarios)


def micros(value):
    return value / 1_000_000


def fuzz_price(rng, center=None):
    if center is None:
        return micros(rng.randrange(50_000_000, 200_000_000))
    spread = max(1_000_000, int(center * 1_000_000 * 0.08))
    base = int(center * 1_000_000)
    return micros(max(1_000_000, rng.randrange(base - spread, base + spread)))


def fuzz_candle(rng, index, previous):
    open_price = fuzz_price(rng, previous)
    close_price = fuzz_price(rng, open_price)
    high = max(open_price, close_price) + micros(rng.randrange(0, 2_000_000))
    low = min(open_price, close_price) - micros(rng.randrange(0, 2_000_000))
    row = {
        "ts_ms": index * 3_600_000,
        "open": round(open_price, 6),
        "high": round(high, 6),
        "low": round(max(0.000001, low), 6),
        "close": round(close_price, 6),
    }
    if rng.randrange(4) == 0:
        row["signal"] = rng.choice(["buy", "sell", "hold"])
    if rng.randrange(5) == 0:
        row["close_fill"] = {
            "qty": rng.randrange(1, 900_000_000) / 100_000_000,
            "price": round(fuzz_price(rng, close_price), 6),
            "fee": rng.randrange(0, 20_000_000) / 100_000_000,
        }
    return row, close_price


def generate(start, count):
    for seed in range(start, start + count):
        rng = random.Random(seed)
        side = rng.choice(["long", "short"])
        entry_price = round(fuzz_price(rng), 6)
        stop_offset = micros(rng.randrange(1_000_000, 12_000_000))
        target_offset = micros(rng.randrange(1_000_000, 12_000_000))
        if side == "long":
            stop = round(entry_price - stop_offset, 6)
            target = round(entry_price + target_offset, 6)
            scale = round(entry_price + micros(rng.randrange(500_000, int(target_offset * 1_000_000))), 6)
        else:
            stop = round(entry_price + stop_offset, 6)
            target = round(max(0.000001, entry_price - target_offset), 6)
            scale = round(max(0.000001, entry_price - micros(rng.randrange(500_000, int(target_offset * 1_000_000)))), 6)
        if rng.randrange(4) == 0:
            scale = 0
        candles = []
        previous = entry_price
        first = {
            "ts_ms": 0,
            "open": round(entry_price, 6),
            "high": round(entry_price + 0.000001, 6),
            "low": round(max(0.000001, entry_price - 0.000001), 6),
            "close": round(entry_price, 6),
        }
        candles.append(first)
        for index in range(1, rng.randrange(3, 7)):
            row, previous = fuzz_candle(rng, index, previous)
            candles.append(row)
        yield dict(
            name=f"seed-{seed}",
            inputs={
                "initial_capital": rng.randrange(1_000_000, 100_000_000) / 10000,
                "fee_pct": rng.choice([0, 0.01, 0.1, 0.333333, 1]),
                "scale_out_pct": rng.choice([20, 33.333333, 50, 75, 90]),
                "hold_until_stop": bool(rng.getrandbits(1)),
                "entry": {
                    "side": side,
                    "bid": round(entry_price - 0.000001, 6),
                    "ask": round(entry_price + 0.000001, 6),
                    "fill_price": entry_price,
                    "fill_qty": rng.randrange(1, 900_000_000) / 100_000_000,
                    "fee": rng.randrange(0, 20_000_000) / 100_000_000,
                    "stop_loss": stop,
                    "take_profit": target,
                    "scale_out_price": scale,
                },
                "candles": candles,
            },
        )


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
    parser.add_argument(
        "--replay-dir",
        required=True,
        type=Path,
        help="directory containing the locally built replay binary",
    )
    parser.add_argument(
        "fixtures",
        nargs="?",
        type=Path,
        default=Path(os.environ.get("PAPER_FILL_PARITY_FIXTURE", ROOT / "fixtures/paper-fill-parity/scenarios.json")),
    )
    parser.add_argument("--fuzz-seeds", type=seed_range, metavar="START:COUNT")
    args = parser.parse_args()
    try:
        cases = json.loads(args.fixtures.read_text(encoding="utf-8"))
        if not cases or len({case["name"] for case in cases}) != len(cases):
            raise ValueError("expected nonempty fixtures with unique case names")
        passed = compare(
            "paper-fill golden",
            cases,
            [case["ts"] for case in cases],
            replay_blood(cases, args.replay_dir),
        )
        if args.fuzz_seeds:
            start, count = args.fuzz_seeds
            scenarios = list(generate(start, count))
            passed &= compare(
                "paper-fill differential",
                scenarios,
                replay_ts(scenarios),
                replay_blood(scenarios, args.replay_dir),
            )
    except subprocess.CalledProcessError as error:
        print(error.stderr.rstrip(), file=sys.stderr)
        return 1
    except (KeyError, OSError, TypeError, ValueError) as error:
        print(f"paper-fill parity: {error}", file=sys.stderr)
        return 1
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
