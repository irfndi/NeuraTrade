#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
zig="$("$script_dir/ensure-zig.sh")"
has_target=0
for arg in "$@"; do
  case "$arg" in
    --target|--target=*) has_target=1 ;;
  esac
done
if [[ "$has_target" -eq 1 ]]; then
  exec "$zig" clang "$@"
fi
exec "$zig" clang --target=x86_64-unknown-linux-gnu "$@"
