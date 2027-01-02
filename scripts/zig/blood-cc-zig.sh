#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
zig="$("$script_dir/ensure-zig.sh")"
args=()
for arg in "$@"; do
  case "$arg" in
    --) ;;
    --target=x86_64-unknown-linux-gnu) args+=("--target=x86_64-linux-gnu") ;;
    -march=x86-64-v1) args+=("-mcpu=x86_64") ;;
    -march=x86-64-v2) args+=("-mcpu=x86_64_v2") ;;
    -march=x86-64-v3) args+=("-mcpu=x86_64_v3") ;;
    -march=x86-64-v4) args+=("-mcpu=x86_64_v4") ;;
    -Wl,--push-state | -Wl,--pop-state | -Wl,--as-needed | -Wl,-z,pack-relative-relocs | -Wl,--exclude-libs,ALL) ;;
    *) args+=("$arg") ;;
  esac
done
exec "$zig" cc "${args[@]}"
