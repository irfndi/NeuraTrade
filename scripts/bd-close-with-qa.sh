#!/usr/bin/env bash
# bd-close-with-qa.sh — close a beads issue only with QA evidence attached.
#
# Restored from archive/go-backend-2026-08-06:services/backend-api/scripts/bd-close-with-qa.sh,
# adapted to the env-var interface documented in AGENTS.md (`make bd-close-qa`).
# Semantics are unchanged: every QA field is required, a bare E2E_TESTS=N/A is
# rejected, and no bd write happens until all validation has passed.
#
# Required env:
#   ISSUE_ID           beads issue id to close
#   UNIT_TESTS         unit test command(s) actually run + result
#   INTEGRATION_TESTS  integration test command(s) actually run + result
#   E2E_TESTS          real e2e/smoke command output (never bare N/A)
#   COVERAGE_RESULT    measured coverage from an existing suite run
#   EVIDENCE           paths/evidence backing the claims above

set -euo pipefail

ISSUE_ID="${ISSUE_ID:-}"
UNIT="${UNIT_TESTS:-}"
INTEGRATION="${INTEGRATION_TESTS:-}"
E2E="${E2E_TESTS:-}"
COVERAGE="${COVERAGE_RESULT:-}"
EVIDENCE="${EVIDENCE:-}"

# Optional flag interface (original script): flags override env values.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --unit)
      UNIT="${2:-}"
      shift 2
      ;;
    --integration)
      INTEGRATION="${2:-}"
      shift 2
      ;;
    --e2e)
      E2E="${2:-}"
      shift 2
      ;;
    --coverage)
      COVERAGE="${2:-}"
      shift 2
      ;;
    --evidence)
      EVIDENCE="${2:-}"
      shift 2
      ;;
    --issue)
      ISSUE_ID="${2:-}"
      shift 2
      ;;
    *)
      printf "Unknown argument: %s\n" "$1" >&2
      exit 1
      ;;
  esac
done

# Fail closed BEFORE any bd write: all fields required.
missing=""
[[ -n "$ISSUE_ID" ]] || missing="$missing ISSUE_ID"
[[ -n "$UNIT" ]] || missing="$missing UNIT_TESTS"
[[ -n "$INTEGRATION" ]] || missing="$missing INTEGRATION_TESTS"
[[ -n "$E2E" ]] || missing="$missing E2E_TESTS"
[[ -n "$COVERAGE" ]] || missing="$missing COVERAGE_RESULT"
[[ -n "$EVIDENCE" ]] || missing="$missing EVIDENCE"
if [[ -n "$missing" ]]; then
  printf "bd-close-qa: refusing to close: missing required QA field(s):%s\n" "$missing" >&2
  exit 1
fi

e2e_lc="$(printf '%s' "$E2E" | tr '[:upper:]' '[:lower:]')"
if [[ "$e2e_lc" == "n/a" || "$e2e_lc" == "na" ]]; then
  printf "bd-close-qa: refusing to close: E2E_TESTS cannot be bare N/A; provide a real command output.\n" >&2
  exit 1
fi

if ! command -v bd >/dev/null 2>&1; then
  printf "bd-close-qa: refusing to close: bd CLI not found on PATH.\n" >&2
  exit 1
fi

if ! bd show "$ISSUE_ID" >/dev/null 2>&1; then
  printf "bd-close-qa: refusing to close: issue not found: %s\n" "$ISSUE_ID" >&2
  exit 1
fi

STAMP="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
NOTE=$'QA_GATE\n'
NOTE+=$'timestamp: '"$STAMP"$'\n'
NOTE+=$'unit: '"$UNIT"$'\n'
NOTE+=$'integration: '"$INTEGRATION"$'\n'
NOTE+=$'e2e_or_smoke: '"$E2E"$'\n'
NOTE+=$'coverage: '"$COVERAGE"$'\n'
NOTE+=$'evidence: '"$EVIDENCE"

bd update "$ISSUE_ID" --notes "$NOTE" >/dev/null
bd close "$ISSUE_ID" --reason "QA gate passed: test evidence recorded" >/dev/null

if ! bd show "$ISSUE_ID" --json | grep -q '"status": "closed"'; then
  printf "bd-close-qa: failed to close %s. Check blockers/dependencies and close manually after resolving them.\n" "$ISSUE_ID" >&2
  exit 1
fi

printf "Closed %s with QA gate evidence.\n" "$ISSUE_ID"
