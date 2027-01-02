#!/usr/bin/env bash
set -uo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
status=0
bun "$root/scripts/check-money-risk-parity.ts" || status=1
cargo run --quiet --locked --manifest-path "$root/crates/Cargo.toml" -p nt-market --example parity_check || status=1
exit "$status"
