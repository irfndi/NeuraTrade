#!/usr/bin/env python3
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADER = ROOT / "blood" / "neuratrade-blood.h"
BRIDGE = ROOT / "services" / "neuratrade-cli-ts" / "src" / "blood" / "bridge.ts"

HEADER_SIGNATURES = {
    "neuratrade_blood_abi_version": r"extern\s+uint32_t\s+neuratrade_blood_abi_version\(void\);",
    "neuratrade_blood_calculate_sma": r"extern\s+int64_t\s+neuratrade_blood_calculate_sma\(const double \*input_ptr, size_t input_len, uint64_t period, double \*output_ptr, size_t output_len\);",
    "blood_thread_enter": r"extern\s+int32_t\s+blood_thread_enter\(void\);",
    "blood_last_trap_code": r"extern\s+int32_t\s+blood_last_trap_code\(void\);",
}

TS_SIGNATURES = {
    "neuratrade_blood_abi_version": r"neuratrade_blood_abi_version:\s*\{\s*args:\s*\[\s*\]\s*,\s*returns:\s*FFIType\.u32\s*,?\s*\}",
    "neuratrade_blood_calculate_sma": r"neuratrade_blood_calculate_sma:\s*\{\s*args:\s*\[\s*FFIType\.ptr\s*,\s*FFIType\.u64\s*,\s*FFIType\.u64\s*,\s*FFIType\.ptr\s*,\s*FFIType\.u64\s*\]\s*,\s*returns:\s*FFIType\.i64\s*,?\s*\}",
    "blood_thread_enter": r"blood_thread_enter:\s*\{\s*args:\s*\[\s*\]\s*,\s*returns:\s*FFIType\.i32\s*,?\s*\}",
    "blood_last_trap_code": r"blood_last_trap_code:\s*\{\s*args:\s*\[\s*\]\s*,\s*returns:\s*FFIType\.i32\s*,?\s*\}",
}

EXPECTED_EXPORTS = {
    "neuratrade_blood_abi_version",
    "neuratrade_blood_calculate_sma",
}


def main() -> int:
    errors: list[str] = []
    try:
        header = HEADER.read_text(encoding="utf-8")
    except OSError as error:
        print(f"blood bridge abi: unable to read {HEADER}: {error}", file=sys.stderr)
        return 1
    try:
        bridge = BRIDGE.read_text(encoding="utf-8")
    except OSError as error:
        print(f"blood bridge abi: unable to read {BRIDGE}: {error}", file=sys.stderr)
        return 1

    for name, pattern in HEADER_SIGNATURES.items():
        if not re.search(pattern, header):
            errors.append(f"emitted header does not declare the expected {name} signature")
    for name, pattern in TS_SIGNATURES.items():
        if not re.search(pattern, bridge):
            errors.append(f"bun:ffi declaration does not encode the expected {name} signature")

    exports = set(
        re.findall(r"extern\s+[^\n;]+\s+(neuratrade_blood_[A-Za-z0-9_]+)\s*\(", header)
    )
    if exports != EXPECTED_EXPORTS:
        errors.append(
            "emitted header neuratrade exports differ from the hand-written boundary: "
            f"expected {sorted(EXPECTED_EXPORTS)}, found {sorted(exports)}"
        )

    if errors:
        print("blood bridge abi check failed:", file=sys.stderr)
        for error in errors:
            print(f"  {error}", file=sys.stderr)
        return 1
    print("blood bridge abi: emitted header matches the bun:ffi declaration")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
