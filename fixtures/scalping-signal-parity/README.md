# Scalping signal-flow parity fixtures

`scenarios.json` freezes deterministic inputs and TypeScript golden outputs for the pure scalping signal path:

- `composeSignal` market, oscillator, context, validation, weight-normalization, funding, session, and confluence behavior. Random UUIDs and wall-clock generation times are outside the oracle.
- `computeExitLevels` fixed, ATR-calibrated, adaptive, short-side, and scale-out decisions.
- `checkRsiExit` true, false, and disabled decisions.

Run from the repository root after `make cli-ts-setup`:

```sh
bun scripts/check-scalping-signal-parity.ts
# or
make scalping-signal-fixtures
```

The verify mode never rewrites the golden file. To intentionally recapture after a reviewed TypeScript behavior change, run `bun scripts/check-scalping-signal-parity.ts --capture` and review the JSON diff. Do not recapture to make a port pass.

Candle rows are positional: `[timestamp_ms, open, high, low, close, volume]`. Funding rows are `[timestamp_ms, rate]`. Numeric outputs use JSON's round-trippable double representation. TypeScript fixture verification compares measured quantities with a combined absolute/relative `1e-9` tolerance (`tolerance * max(1, |expected|, |actual|)`) to avoid platform last-bit failures. Timestamps, counts, periods, lookbacks, booleans, and vocabulary strings must match exactly. Blood does not consume these fixtures yet; wiring them into the Blood differential harness is follow-up migration work.
