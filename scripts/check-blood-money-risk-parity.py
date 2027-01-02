#!/usr/bin/env python3
"""Compare the isolated Blood parity program with the frozen TS observations."""

import argparse
import csv
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path)
    parser.add_argument("fixtures", type=Path)
    args = parser.parse_args()
    columns = ["id", "input", "ts_expected", "rust_expected", "parity"]
    passed = True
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
        actual = subprocess.run(
            [args.program.resolve()],
            input="".join(f"{domain}\t{row[1]}\n" for row in rows),
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        ).stdout.splitlines()
        if len(actual) != len(rows):
            parser.error(f"{domain}: expected {len(rows)} outputs, got {len(actual)}")
        matches = 0
        for (case, _, expected, _, _), got in zip(rows, actual):
            if got != expected:
                print(f"{domain}/{case}: expected {expected!r}, got {got!r}")
            else:
                matches += 1
        passed &= matches == len(rows)
        print(f"{domain}: {matches}/{len(rows)} TS parity cases")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
