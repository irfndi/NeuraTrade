#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 BLOOD_TOOL" >&2
  exit 2
fi

blood_tool="$1"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ ! -f package.blood ]; then
  echo "build-blood-cdylib: run from the blood package directory" >&2
  exit 1
fi

cc="$root/scripts/zig/blood-cc-zig.sh"
zig="$("$root/scripts/zig/ensure-zig.sh")"
zig_version="$("$zig" version)"
pinned_zig_version="$(tr -d '[:space:]' < "$root/.zig-version")"
if [ "$zig_version" != "$pinned_zig_version" ]; then
  echo "build-blood-cdylib: expected Zig $pinned_zig_version, found $zig_version" >&2
  exit 1
fi
clang_version="$("$cc" --version 2>/dev/null | sed -n '1p')"
case "$clang_version" in
  "clang version 21.1.0"*) ;;
  *)
    echo "build-blood-cdylib: unexpected pinned compiler identity: $clang_version" >&2
    exit 1
    ;;
esac
printf 'blood bridge compiler: zig %s / %s\n' "$zig_version" "$clang_version"

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
status=0
BLOOD_CC="$cc" "$blood_tool" build neuratrade.main --emit cdylib --emit-header ./neuratrade-blood.h -o ./libneuratrade-blood.so >"$log" 2>&1 || status="$?"
cat "$log"
if [ "$status" -ne 0 ]; then
  exit "$status"
fi
if grep -Eiq 'miscompile|loop-vectorization' "$log"; then
  echo "build-blood-cdylib: compiler-miscompile warning treated as fatal for packaged artifact" >&2
  exit 1
fi
