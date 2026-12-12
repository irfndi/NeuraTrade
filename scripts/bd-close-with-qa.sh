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

# True iff the value holds at least one non-whitespace character.
# tr's [:space:] covers space/tab/newline/CR/VT/FF, so a whitespace-only
# field (e.g. "  \n ") is treated as missing, not as evidence.
contains_non_ws() {
  local stripped
  stripped="$(printf '%s' "$1" | tr -d '[:space:]')"
  [[ -n "$stripped" ]]
}

# Fail closed BEFORE any bd write: all fields required, and blank-by-
# whitespace does not count (CR 6312601015): five space-filled fields
# previously passed `-n` checks and recorded blank evidence.
missing=""
contains_non_ws "$ISSUE_ID" || missing="$missing ISSUE_ID"
contains_non_ws "$UNIT" || missing="$missing UNIT_TESTS"
contains_non_ws "$INTEGRATION" || missing="$missing INTEGRATION_TESTS"
contains_non_ws "$E2E" || missing="$missing E2E_TESTS"
contains_non_ws "$COVERAGE" || missing="$missing COVERAGE_RESULT"
contains_non_ws "$EVIDENCE" || missing="$missing EVIDENCE"
if [[ -n "$missing" ]]; then
  printf "bd-close-qa: refusing to close: missing required QA field(s):%s\n" "$missing" >&2
  exit 1
fi

# Trim surrounding whitespace first so " n/a " cannot slip past the bare-N/A
# check. Newlines are flattened to spaces before sed anchors run, so
# $'\n N/A \n' trims to "N/A" instead of leaving a leading newline that
# the old per-line sed trim missed (CR 6312601015).
e2e_trimmed="$(printf '%s' "$E2E" | tr '\n\r' '  ' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
e2e_lc="$(printf '%s' "$e2e_trimmed" | tr '[:upper:]' '[:lower:]')"
if [[ "$e2e_lc" == "n/a" || "$e2e_lc" == "na" ]]; then
  printf "bd-close-qa: refusing to close: E2E_TESTS cannot be bare N/A; provide a real command output.\n" >&2
  exit 1
fi

if ! command -v bd >/dev/null 2>&1; then
  printf "bd-close-qa: refusing to close: bd CLI not found on PATH.\n" >&2
  exit 1
fi

# Every bd call runs under a deadline (AGENTS.md: every IO has a timeout);
# a locked/stalled beads DB must fail closed, never hang the gate.
BD_TIMEOUT="${BD_TIMEOUT:-60}"
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_BIN=(timeout)
elif command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_BIN=(gtimeout)
else
  printf "bd-close-qa: refusing to close: no timeout binary (timeout/gtimeout) on PATH; cannot bound bd calls.\n" >&2
  exit 1
fi
run_bd() {
  "${TIMEOUT_BIN[@]}" "$BD_TIMEOUT" bd "$@"
}

if ! run_bd show "$ISSUE_ID" >/dev/null 2>&1; then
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

# Append, never replace: preserves existing notes and any concurrent worker's QA evidence.
run_bd note "$ISSUE_ID" "$NOTE" >/dev/null
run_bd close "$ISSUE_ID" --reason "QA gate passed: test evidence recorded" >/dev/null

if ! run_bd show "$ISSUE_ID" --json | grep -q '"status": "closed"'; then
  printf "bd-close-qa: failed to close %s. Check blockers/dependencies and close manually after resolving them.\n" "$ISSUE_ID" >&2
  exit 1
fi

printf "Closed %s with QA gate evidence.\n" "$ISSUE_ID"
