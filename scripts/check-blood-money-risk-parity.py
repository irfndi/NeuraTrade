#!/usr/bin/env python3
"""Compare the isolated Blood parity program with the frozen TS observations."""

import argparse
import csv
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("--observed", type=Path, help="Blood output; omit to emit fixture inputs")
    args = parser.parse_args()
    columns = ["id", "input", "ts_expected", "rust_expected", "parity"]
    fixtures = {}
    for domain in ("money", "candles", "risk"):
        with (args.fixtures / f"{domain}.tsv").open(encoding="utf-8", newline="") as stream:
            reader = csv.reader(stream, delimiter="\t", quoting=csv.QUOTE_NONE)
            if next(reader, None) != columns:
                parser.error(f"{domain}: invalid fixture header")
            rows = list(reader)
        if not rows or any(len(row) != len(columns) for row in rows):
            parser.error(f"{domain}: invalid or missing fixture rows")
        if len({row[0] for row in rows}) != len(rows):
            parser.error(f"{domain}: duplicate fixture ids")
        fixtures[domain] = rows

    if args.observed is None:
        for domain, rows in fixtures.items():
            for _, input_text, _, _, _ in rows:
                print(f"{domain}\t{input_text}")
        return 0

    actual = args.observed.read_text(encoding="utf-8").splitlines()
    expected_count = sum(map(len, fixtures.values()))
    if len(actual) != expected_count:
        parser.error(f"expected {expected_count} outputs, got {len(actual)}")

    observed = iter(actual)
    passed = True
    for domain, rows in fixtures.items():
        matches = 0
        for case, _, expected, _, _ in rows:
            got = next(observed)
            if got != expected:
                print(f"{domain}/{case}: expected {expected!r}, got {got!r}")
            else:
                matches += 1
        passed &= matches == len(rows)
        print(f"{domain}: {matches}/{len(rows)} TS parity cases")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
