#!/bin/sh
# Blood C compiler driver for builds.
#
# Clang 23.1.x before 23.1.8 has a known loop-vectorization miscompile at
# -O2/-O3, and `blood build` compiles at -O3, so a binary produced by such a
# driver can be silently wrong. When the selected Clang is affected, turn off
# loop and SLP vectorization for compile steps; every other driver is passed
# through unchanged.
#
# Set BLOOD_CC_REAL to pick a specific driver (default: clang on PATH).
set -e

real="${BLOOD_CC_REAL:-}"
if [ -z "$real" ]; then
  if command -v clang >/dev/null 2>&1; then
    real="$(command -v clang)"
  elif [ -x /usr/bin/clang ]; then
    real=/usr/bin/clang
  else
    echo "blood-cc: no clang driver found on PATH; set BLOOD_CC_REAL" >&2
    exit 1
  fi
fi

extra=""
ver="$("$real" --version 2>/dev/null | sed -n 's/^[^0-9]*clang version \([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)"
if [ -n "$ver" ]; then
  major="${ver%%.*}"
  rest="${ver#*.}"
  minor="${rest%%.*}"
  patch="${rest#*.}"
  if [ "$major" -eq 23 ] && [ "$minor" -eq 1 ] && [ "$patch" -lt 8 ]; then
    extra=1
  fi
fi

compile=0
for arg in "$@"; do
  if [ "$arg" = "-c" ]; then
    compile=1
    break
  fi
done

if [ -n "$extra" ] && [ "$compile" -eq 1 ]; then
  exec "$real" -fno-vectorize -fno-slp-vectorize "$@"
fi
exec "$real" "$@"
