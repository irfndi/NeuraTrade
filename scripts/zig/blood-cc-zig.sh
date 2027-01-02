#!/usr/bin/env bash
set -euo pipefail

# Hermetic C compiler driver for Blood artifacts. `zig cc` supplies the
# pinned-target libc headers, CRT objects, compiler-rt and lld linker from the
# Zig toolchain; invoking `zig clang` instead would fall back to the host
# /usr/bin/ld, host CRT and host libc headers.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
zig="$("$script_dir/ensure-zig.sh")"

normalize_target() {
  printf '%s' "${1/-unknown-/-}"
}

args=()
has_target=0
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --)
      shift
      ;;
    --target=*)
      args+=("--target=$(normalize_target "${1#--target=}")")
      has_target=1
      shift
      ;;
    --target)
      if [[ "$#" -lt 2 ]]; then
        echo "blood-cc-zig: --target requires a value" >&2
        exit 2
      fi
      args+=("--target=$(normalize_target "$2")")
      has_target=1
      shift 2
      ;;
    -march=x86-64*)
      march="${1#-march=}"
      args+=("-march=${march//-/_}")
      shift
      ;;
    # lld in the pinned Zig toolchain rejects both relative-relocation
    # extension flags. Dropping nopack preserves the default off behavior;
    # dropping pack only removes an optimization hint.
    -Wl,--push-state | -Wl,--pop-state | -Wl,-z,pack-relative-relocs | -Wl,-z,nopack-relative-relocs)
      shift
      ;;
    -Wl,--exclude-libs,*)
      shift
      ;;
    *)
      args+=("$1")
      shift
      ;;
  esac
done
if [[ "$has_target" -eq 0 ]]; then
  args=(--target=x86_64-linux-gnu "${args[@]}")
fi
exec "$zig" cc "${args[@]}"
