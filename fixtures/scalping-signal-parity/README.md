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

The verify mode never rewrites the golden file. It first checks the TypeScript oracle against the frozen file, then compiles the pinned Blood shadow runner and compares it on the same cases plus a deterministic seeded/targeted fuzz corpus. To intentionally recapture after a reviewed TypeScript behavior change, run `bun scripts/check-scalping-signal-parity.ts --capture` and review the JSON diff. Do not recapture to make a port pass.

Candle rows are positional: `[timestamp_ms, open, high, low, close, volume]`. Funding rows are `[timestamp_ms, rate]`. Numeric outputs use JSON's round-trippable double representation. TypeScript fixture verification and the Blood differential harness compare measured quantities with a combined absolute/relative `1e-9` tolerance (`tolerance * max(1, |expected|, |actual|)`) to avoid platform last-bit failures and because Blood is a separate floating-point implementation. Timestamps, counts, periods, lookbacks, booleans, and vocabulary strings must match exactly. The Blood module consumes explicit causal indicator snapshots computed by the harness, so indicator arithmetic remains owned by the separately ported indicators module rather than being duplicated here.

Composer signal identity is part of the oracle: the OHLCV `exchange` and `symbol` are carried through the Blood decision and compared exactly. The targeted corpus includes the real-backtest mixed identity shape (real OHLCV identity plus synthetic order-book identity); the synthetic marker controls order-book weight removal/renormalization without replacing the emitted signal identity. It also includes genuinely omitted directional higher-timeframe periods, which disable that directional filter while the separate regime snapshot retains its own `50/100` default. Free-text cells in the internal Blood row wire are lowercase hexadecimal UTF-8 so commas or other delimiters cannot corrupt the positional row shape. Verification also fails if any composer component kind disappears from the emitted coverage set.
