#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="${1:-$(cat "$root/.blood-version")}"

case "$version" in
  0.0.30)
    installer_sha256="aa370ee4ec5204e7c76273840e27af55ca55a72f8171f29de323aae0ad6a2a6e"
    linux_x86_64_sha256="634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab"
    linux_arm64_sha256="db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387"
    macos_arm64_sha256="302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed"
    ;;
  *)
    echo "install-blood: no pinned release hashes for Blood $version" >&2
    exit 1
    ;;
esac

platform="$(uname -sm)"
case "$platform" in
  "Linux x86_64")
    archive_name="blood-$version-linux-x86_64.tar.gz"
    archive_sha256="$linux_x86_64_sha256"
    ;;
  "Linux aarch64")
    archive_name="blood-$version-linux-arm64.tar.gz"
    archive_sha256="$linux_arm64_sha256"
    ;;
  "Darwin arm64")
    archive_name="blood-$version-macos-arm64.tar.gz"
    archive_sha256="$macos_arm64_sha256"
    ;;
  *)
    echo "install-blood: unsupported host platform: $platform" >&2
    exit 1
    ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    echo "install-blood: neither sha256sum nor shasum is available" >&2
    exit 1
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
installer="$tmp/install.sh"
checksums="$tmp/SHA256SUMS.txt"
archive="$tmp/$archive_name"
release_base="https://github.com/anomalyco/blood/releases/download/v$version"

curl -fsSL --max-time 120 "https://raw.githubusercontent.com/anomalyco/blood/v$version/tools/install/install.sh" -o "$installer"
curl -fsSL --max-time 120 "$release_base/SHA256SUMS.txt" -o "$checksums"
curl -fsSL --max-time 300 "$release_base/$archive_name" -o "$archive"

actual_installer_sha256="$(sha256_of "$installer")"
if [ "$actual_installer_sha256" != "$installer_sha256" ]; then
  echo "install-blood: installer checksum mismatch for v$version" >&2
  echo "  expected: $installer_sha256" >&2
  echo "  actual:   $actual_installer_sha256" >&2
  exit 1
fi

if ! grep -Fqx "$archive_sha256  $archive_name" "$checksums"; then
  echo "install-blood: release SHA256SUMS.txt does not contain the pinned archive digest" >&2
  exit 1
fi

actual_archive_sha256="$(sha256_of "$archive")"
if [ "$actual_archive_sha256" != "$archive_sha256" ]; then
  echo "install-blood: archive checksum mismatch for $archive_name" >&2
  echo "  expected: $archive_sha256" >&2
  echo "  actual:   $actual_archive_sha256" >&2
  exit 1
fi

sh "$installer" --version "$version" --archive "$archive" --checksums "$checksums"
"$HOME/.blood/bin/blood" --version
