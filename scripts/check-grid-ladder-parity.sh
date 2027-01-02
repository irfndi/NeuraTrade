#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec bun run "$root/services/neuratrade-cli-ts/scripts/parity-replay.ts" "$@"
