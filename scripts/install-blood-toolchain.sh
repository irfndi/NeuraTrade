#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="$(tr -d '[:space:]' <"$repo_root/.blood-version")"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "unsupported .blood-version: $version" >&2
  exit 1
fi

pin_file="$repo_root/scripts/blood-toolchain-pins.txt"
if [[ ! -f "$pin_file" ]]; then
  echo "missing Blood toolchain pin file: $pin_file" >&2
  exit 1
fi

kernel="$(uname -s)"
machine="$(uname -m)"
case "$kernel/$machine" in
  Linux/x86_64) host="linux-x86_64" ;;
  Linux/aarch64 | Linux/arm64) host="linux-arm64" ;;
  Darwin/arm64) host="macos-arm64" ;;
  *)
    echo "unsupported Blood host: $kernel/$machine" >&2
    exit 1
    ;;
esac

archive_name="blood-$version-$host.tar.gz"
archive_sha="$(
  awk -v version="$version" -v artifact="$archive_name" \
    '$1 == version && $2 == artifact { print $3 }' "$pin_file"
)"
if [[ ! "$archive_sha" =~ ^[0-9a-f]{64}$ ]]; then
  echo "missing or ambiguous archive digest for $archive_name" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to install Blood" >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  echo "tar is required to install Blood" >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    echo "sha256sum or shasum is required to verify Blood downloads" >&2
    return 1
  fi
}

verify_digest() {
  local path="$1"
  local expected="$2"
  local label="$3"
  local actual
  actual="$(sha256_file "$path")"
  if [[ "$actual" != "$expected" ]]; then
    echo "$label digest mismatch: got $actual, want $expected" >&2
    return 1
  fi
}

validate_archive() {
  local archive="$1"
  local count=0
  local line
  local path
  while IFS= read -r line; do
    case "${line:0:1}" in
      - | d) ;;
      *)
        echo "Blood archive contains a non-regular entry" >&2
        return 1
        ;;
    esac
    count=$((count + 1))
  done < <(tar -tzvf "$archive")
  if [[ "$count" -eq 0 ]]; then
    echo "Blood archive is empty" >&2
    return 1
  fi
  while IFS= read -r path; do
    if [[ -z "$path" || "$path" == /* || "$path" =~ ^[A-Za-z]: ]]; then
      echo "Blood archive contains an unsafe path: $path" >&2
      return 1
    fi
    case "/$path/" in
      */../*)
        echo "Blood archive contains a parent-directory path: $path" >&2
        return 1
        ;;
    esac
  done < <(tar -tzf "$archive")
}

blood_home="${BLOOD_HOME:-$HOME/.blood}"
if [[ -z "$blood_home" || "$blood_home" == "/" ]]; then
  echo "unsafe Blood home: $blood_home" >&2
  exit 1
fi

toolchains="$blood_home/toolchains"
target="$toolchains/v$version"

write_links() {
  if [[ -L "$blood_home/bin" || -L "$toolchains" ]]; then
    echo "refusing to write through symlinked Blood home paths" >&2
    return 1
  fi
  mkdir -p "$blood_home/bin"
  local link_path
  for link_path in "$blood_home/default" "$blood_home/bin/blood" "$blood_home/bin/blood-dev"; do
    if [[ -e "$link_path" && ! -L "$link_path" ]]; then
      echo "refusing to overwrite non-symlink $link_path" >&2
      return 1
    fi
  done
  ln -sfn "toolchains/v$version" "$blood_home/default"
  ln -sfn "../default/blood" "$blood_home/bin/blood"
  if [[ -x "$target/blood-dev" ]]; then
    ln -sfn "../default/blood-dev" "$blood_home/bin/blood-dev"
  fi
}

if [[ -e "$target" || -L "$target" ]]; then
  if [[ ! -L "$target" && -x "$target/blood" && -f "$target/.archive-sha256" && -f "$target/.source-repo" ]] \
    && [[ "$(cat "$target/.archive-sha256")" == "$archive_sha" ]] \
    && [[ "$(cat "$target/.source-repo")" == "anomalyco/blood" ]] \
    && [[ "$("$target/blood" --version 2>/dev/null)" == blood\ "$version"* ]]; then
    write_links
    echo "Blood $version is already installed at $target"
    exit 0
  fi
  echo "refusing to replace existing unauthenticated or incomplete Blood toolchain: $target" >&2
  exit 1
fi

work="$(mktemp -d)"
staging=""
cleanup() {
  rm -rf -- "$work"
  if [[ -n "$staging" && -d "$staging" && "$staging" == "$toolchains"/.v"$version".* ]]; then
    rm -rf -- "$staging"
  fi
}
trap cleanup EXIT

archive_url="https://github.com/anomalyco/blood/releases/download/v$version/$archive_name"
curl -q --proto '=https' --tlsv1.2 -fsSL \
  --connect-timeout 30 --max-time 600 --retry 3 \
  -o "$work/$archive_name" "$archive_url"
verify_digest "$work/$archive_name" "$archive_sha" "Blood toolchain archive"
validate_archive "$work/$archive_name"

mkdir -p "$toolchains"
if [[ -L "$toolchains" ]]; then
  echo "refusing to write into symlinked $toolchains" >&2
  exit 1
fi
staging="$(mktemp -d "$toolchains/.v$version.XXXXXX")"
tar -xzf "$work/$archive_name" -C "$staging"

if [[ ! -x "$staging/blood" || ! -f "$staging/std-store/sysroot.k2" ]]; then
  echo "Blood archive is missing the compiler or standard-library store" >&2
  exit 1
fi
actual_version="$("$staging/blood" --version 2>/dev/null || true)"
if [[ "$actual_version" != blood\ "$version"* ]]; then
  echo "Blood archive version mismatch: ${actual_version:-no version output}" >&2
  exit 1
fi

printf '%s\n' "$archive_sha" >"$staging/.archive-sha256"
printf '%s\n' "anomalyco/blood" >"$staging/.source-repo"
mv "$staging" "$target"
staging=""
write_links

echo "installed Blood $version with pinned archive digest $archive_sha"
