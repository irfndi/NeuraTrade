#!/usr/bin/env python3
"""Validate Blood order-book parsing against frozen TS goldens and malformed-input fuzz."""

import argparse
import copy
import json
import os
import random
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "services/neuratrade-cli-ts"


def canonical_payload_text(payload: Any) -> str:
    return json.dumps(payload, separators=(",", ":"))


def oracle_input(case: dict[str, Any], payload_text: str | None = None) -> str:
    if payload_text is None:
        payload_text = canonical_payload_text(case["payload"])
    return json.dumps(
        {
            "id": case["id"],
            "venue": case["venue"],
            "symbol": case["symbol"],
            "payload_text": payload_text,
        },
        separators=(",", ":"),
    )


def process_lines(result: subprocess.CompletedProcess[str], label: str) -> list[str]:
    if result.returncode != 0:
        raise RuntimeError(
            f"{label} exited {result.returncode}: {result.stderr.strip() or result.stdout.strip()}"
        )
    return result.stdout.splitlines()


def run_oracle(input_lines: list[str]) -> list[str]:
    result = subprocess.run(
        ["bun", "run", "scripts/blood-orderbook-oracle.ts"],
        input="\n".join(input_lines) + "\n",
        text=True,
        capture_output=True,
        cwd=CLI,
        check=False,
        shell=False,
    )
    return process_lines(result, "TS oracle")


def run_blood(binary: Path, input_lines: list[str]) -> list[str]:
    blood_bin = binary.expanduser().resolve(strict=True)
    if (
        blood_bin.name != "orderbook-parity"
        or not blood_bin.is_file()
        or not os.access(blood_bin, os.X_OK)
    ):
        raise ValueError("--blood-bin must name an executable orderbook-parity binary")
    result = subprocess.run(
        ["./orderbook-parity"],
        input="\n".join(input_lines) + "\n",
        text=True,
        capture_output=True,
        cwd=blood_bin.parent,
        check=False,
        shell=False,
    )
    return process_lines(result, "Blood parity runner")


def book_container(payload: Any, venue: str) -> Any:
    if venue == "binance":
        return payload
    if venue.startswith("bitget"):
        return payload.get("data") if isinstance(payload, dict) else None
    return payload.get("result") if isinstance(payload, dict) else None


def level_keys(venue: str) -> tuple[str, str]:
    return ("b", "a") if venue == "bybit-futures" else ("bids", "asks")


def mutate_payload(case: dict[str, Any], mutation: str) -> tuple[Any, str | None]:
    payload = copy.deepcopy(case["payload"])
    venue = case["venue"]
    bids_key, _ = level_keys(venue)

    if mutation == "trailing-garbage":
        return payload, canonical_payload_text(payload) + "garbage"
    if mutation == "truncated-json":
        text = canonical_payload_text(payload)
        return payload, text[: max(1, len(text) // 2)]
    if mutation == "root-array":
        return [], None
    if mutation == "envelope-error":
        if venue == "binance":
            return [], None
        if venue.startswith("bitget"):
            payload["code"] = "40001"
        else:
            payload["retCode"] = 10001
        return payload, None
    if mutation == "missing-book-container":
        if venue == "binance":
            payload.pop("bids", None)
        elif venue.startswith("bitget"):
            payload.pop("data", None)
        else:
            payload.pop("result", None)
        return payload, None
    if mutation == "wrong-book-container-type":
        if venue == "binance":
            return [], None
        if venue.startswith("bitget"):
            payload["data"] = []
        else:
            payload["result"] = []
        return payload, None

    container = book_container(payload, venue)
    if not isinstance(container, dict) or bids_key not in container:
        raise ValueError(f"fixture {case['id']} lacks a mutable order-book container")

    if mutation == "missing-bids":
        container.pop(bids_key, None)
    elif mutation == "wrong-bids-type":
        container[bids_key] = {}
    elif mutation == "level-not-array":
        container[bids_key][0] = "bad"
    elif mutation == "level-too-short":
        container[bids_key][0] = []
    elif mutation == "price-empty":
        container[bids_key][0][0] = ""
    elif mutation == "price-zero":
        container[bids_key][0][0] = "0"
    elif mutation == "price-negative":
        container[bids_key][0][0] = "-1"
    elif mutation == "price-nonnumeric":
        container[bids_key][0][0] = "not-a-number"
    elif mutation == "price-null":
        container[bids_key][0][0] = None
    elif mutation == "price-array":
        container[bids_key][0][0] = []
    elif mutation == "volume-missing":
        del container[bids_key][0][1]
    elif mutation == "volume-negative":
        container[bids_key][0][1] = "-0.1"
    elif mutation == "volume-nonnumeric":
        container[bids_key][0][1] = "bad"
    elif mutation == "volume-null":
        container[bids_key][0][1] = None
    elif mutation == "volume-object":
        container[bids_key][0][1] = {}
    elif mutation == "timestamp-nonnumeric":
        container["ts"] = "not-a-timestamp"
    else:
        raise ValueError(f"unknown mutation {mutation}")
    return payload, None


MUTATIONS = [
    "trailing-garbage",
    "truncated-json",
    "root-array",
    "envelope-error",
    "missing-book-container",
    "wrong-book-container-type",
    "missing-bids",
    "wrong-bids-type",
    "level-not-array",
    "level-too-short",
    "price-empty",
    "price-zero",
    "price-negative",
    "price-nonnumeric",
    "price-null",
    "price-array",
    "volume-missing",
    "volume-negative",
    "volume-nonnumeric",
    "volume-null",
    "volume-object",
    "timestamp-nonnumeric",
]


def fuzz_cases(cases: list[dict[str, Any]], seed: int, count: int) -> tuple[list[str], list[str]]:
    rng = random.Random(seed)
    order = MUTATIONS[:]
    rng.shuffle(order)
    lines: list[str] = []
    labels: list[str] = []
    for index in range(count):
        mutation = order[index % len(order)]
        candidates = cases
        if mutation == "timestamp-nonnumeric":
            candidates = [case for case in cases if case["venue"] != "binance"]
        base = copy.deepcopy(rng.choice(candidates))
        payload, raw_text = mutate_payload(base, mutation)
        base["payload"] = payload
        base["id"] = f"{base['id']}:{mutation}:{index}"
        lines.append(oracle_input(base, raw_text))
        labels.append(f"{base['id']} ({mutation})")
    return lines, labels


def validate_fixture(fixture: dict[str, Any]) -> list[dict[str, Any]]:
    if fixture.get("schema") != 1:
        raise ValueError("invalid fixture schema")
    cases = fixture.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("fixture has no cases")
    ids = [case.get("id") for case in cases]
    if len(ids) != len(set(ids)) or any(not isinstance(case_id, str) for case_id in ids):
        raise ValueError("duplicate or invalid fixture ids")
    required = {"id", "venue", "symbol", "payload", "ts_expected"}
    for case in cases:
        missing = required - case.keys()
        if missing:
            raise ValueError(f"{case.get('id')}: missing fields {sorted(missing)}")
    return cases


def positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a positive integer") from None
    if parsed <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return parsed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("--blood-bin", type=Path, required=True)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--fuzz-cases", type=positive_int, default=128)
    args = parser.parse_args()

    try:
        fixture = json.loads(args.fixtures.read_text(encoding="utf-8"))
        cases = validate_fixture(fixture)
        seed = args.seed if args.seed is not None else int(fixture.get("seed", 20270102))
        valid_inputs = [oracle_input(case) for case in cases]

        ts_actual = run_oracle(valid_inputs)
        ts_expected = [case["ts_expected"] for case in cases]
        ts_matches = sum(actual == expected for actual, expected in zip(ts_actual, ts_expected))
        for case, actual, expected in zip(cases, ts_actual, ts_expected):
            if actual != expected:
                print(f"{case['id']}: frozen TS golden mismatch: expected {expected!r}, got {actual!r}")
        if len(ts_actual) != len(ts_expected):
            raise RuntimeError(f"TS oracle emitted {len(ts_actual)} rows for {len(ts_expected)} cases")

        blood_actual = run_blood(args.blood_bin, valid_inputs)
        blood_matches = sum(actual == expected for actual, expected in zip(blood_actual, ts_expected))
        for case, actual, expected in zip(cases, blood_actual, ts_expected):
            if actual != expected:
                print(f"{case['id']}: Blood differential mismatch: expected {expected!r}, got {actual!r}")
        if len(blood_actual) != len(ts_expected):
            raise RuntimeError(f"Blood runner emitted {len(blood_actual)} rows for {len(ts_expected)} cases")

        fuzz_inputs, fuzz_labels = fuzz_cases(cases, seed, args.fuzz_cases)
        fuzz_actual = run_blood(args.blood_bin, fuzz_inputs)
        closed = sum(actual == "err" for actual in fuzz_actual)
        for label, actual in zip(fuzz_labels, fuzz_actual):
            if actual != "err":
                print(f"{label}: malformed payload was not rejected: {actual!r}")
        if len(fuzz_actual) != len(fuzz_inputs):
            raise RuntimeError(f"Blood runner emitted {len(fuzz_actual)} rows for {len(fuzz_inputs)} fuzz cases")

        print(f"orderbook golden: {ts_matches}/{len(cases)} frozen TS fixtures match")
        print(f"orderbook differential: {blood_matches}/{len(cases)} Blood outputs match TS (0 drift allowed)")
        print(f"orderbook malformed fuzz: {closed}/{len(fuzz_inputs)} fail closed (seed {seed})")
        return 0 if ts_matches == len(cases) and blood_matches == len(cases) and closed == len(fuzz_inputs) else 1
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as error:
        print(f"orderbook parity: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
