#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
version="$(tr -d '[:space:]' < "$root/.zig-version")"
if [ -z "$version" ]; then
  echo "ensure-zig: empty .zig-version" >&2
  exit 1
fi

platform="$(uname -sm)"
case "$platform" in
  "Linux x86_64") asset_arch="x86_64-linux" ;;
  *)
    echo "ensure-zig: unsupported host platform for the pinned Blood compiler: $platform" >&2
    exit 1
    ;;
esac

asset="zig-$asset_arch-$version.tar.xz"
checksum_line="$(grep -F "  $asset" "$root/scripts/zig/SHA256SUMS" || true)"
if [ -z "$checksum_line" ]; then
  echo "ensure-zig: no pinned SHA-256 for $asset" >&2
  exit 1
fi
asset_sha256="${checksum_line%% *}"
cache_root="${XDG_CACHE_HOME:-$HOME/.cache}/neuratrade/zig/$version/$asset_arch"
zig="$cache_root/zig"

if [ -x "$zig" ] && [ "$("$zig" version 2>/dev/null || true)" = "$version" ]; then
  printf '%s\n' "$zig"
  exit 0
fi
if [ -e "$cache_root" ]; then
  echo "ensure-zig: invalid cached toolchain at $cache_root; remove it before retrying" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
archive="$tmp/$asset"
curl -fsSL --max-time 300 "https://ziglang.org/download/$version/$asset" -o "$archive"
printf '%s  %s\n' "$asset_sha256" "$archive" | sha256sum -c - >/dev/null
mkdir -p "$tmp/extract"
tar -xJf "$archive" -C "$tmp/extract" --strip-components=1
if [ ! -x "$tmp/extract/zig" ] || [ "$("$tmp/extract/zig" version 2>/dev/null || true)" != "$version" ]; then
  echo "ensure-zig: downloaded Zig failed its version smoke check" >&2
  exit 1
fi
mkdir -p "$(dirname "$cache_root")"
mv "$tmp/extract" "$cache_root"
printf '%s\n' "$zig"
