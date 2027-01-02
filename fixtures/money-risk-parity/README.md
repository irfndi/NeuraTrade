# Stage 3 parity: money, candles, and risk

Run from the repository root with Bun, Cargo, and the CLI's locked dependencies installed:

```sh
make cli-ts-setup
./scripts/check-money-risk-parity.sh
bun scripts/generate-money-risk-parity-fixtures.ts --verify
```

The check runs both implementations against the frozen outputs even when a row
diverges. It never rewrites the fixtures. To intentionally re-capture, run the
generator without `--verify` and review the TSV diff. It records outputs from both
implementations, using hand-picked edges and 90 fast-check runs (seed `20270102`:
30 money, 20 candle, 40 risk). The recorded native and TS outcomes are separate
oracles for the Blood port; a divergence is not an instruction to pick either.

## Fixture format

All three TSVs use `id / input / ts_expected / rust_expected / parity`.
The first row is a header. Fields below the TSV layer are positional, with no
escaping. `match` means byte-identical outputs. `diverge:tag+tag` names why the
outputs differ; a known difference still fails if either output drifts.

- **Money input:** `micros:<signed integer>`, `whole:<signed integer>`, `null`
  or `undefined`. Output: `exact_micros|rendered_cents|number_roundtrip_micros`.
  The TS adapter uses `money` / `moneyOrZero`, Decimal's `toFixed(2)`, and
  `toNumber`, converting the number's shortest decimal string back to micros.
  Rust has no nullable or number conversion on this path, so it uses
  `Money::ZERO` for missing values and the stored micros for both exact and
  round-trip micros.
- **Candle input:** `timestamp_ms:open:high:low:close:volume` rows separated by
  semicolons, or `-` for an empty panel. Monetary values are micros and volume
  uses micro base units. Output: `length|is_empty|latest_close_or_-|oldest_first_closes`,
  where closes are comma-separated micros, or `error:i64-overflow` if a
  close cannot be converted back from float64 within signed i64 bounds.
  The TS runner uses the timestamp
  ordering in `splitCandlesByOos` (joins its two slices without reordering them)
  and the real float64 candle conversions `fromMicros` / `toMicros`. The Rust
  runner calls `Panel::new`, `len`, `is_empty`, `latest_close` and `closes`.
  Both keep input order between equal timestamps. No venue, cache, open-candle
  policy, or file-store behavior is under test.
- **Risk input:** comma-delimited consisting of the context, then the caps.
  Context order: capital, peak, day-start, realized PnL, position value,
  notional, minimum orderable notional, leverage, live flag, today's fill count,
  symbol, product type, window fill count, window gross PnL, window fees.
  Cap order: capital floor, position %, notional %, drawdown %, daily-loss %,
  live enabled flag, daily fill cap, allowed symbols, allowed product types,
  leverage cap, window fill cap, window fee share bp. Money is in micros,
  booleans are `0` or `1`, lists use `+`, and `-` denotes absence.
  Output: `allow_or_deny|hard_violations|throughput_notes`, preserving native
  message text and order within each channel; messages are semicolon-separated.
  TS's `RiskError` puts all violations in the hard channel. The TS guard sees
  both the real number and exact Decimal ledger fields; Rust receives the same
  inputs except for realized PnL, which `approve_full` does not accept. Caps
  are explicit fixture inputs, not strategy config or platform defaults.

## Observed differences

| Tag                                                                   | Difference                                                                                                                                          |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cent-rounding`                                                       | TS rounds half away from zero (−5,000 micros renders as `-0.01`); Rust truncates toward zero (`-0.00`).                                             |
| `number-precision`                                                    | TS conversion to a JS number can lose micros; Rust retains the integer.                                                                             |
| `usdt-saturation`                                                     | Rust saturates whole-USDT conversion at signed i64 bounds; TS Decimal does not.                                                                     |
| `candle-i64-overflow`                                                 | TS rejects a float64 close that rounds outside the signed i64 range; Rust preserves the original micros.                                             |
| `candle-number-precision`                                             | Converting TS candle closes to float64 and back can lose micros even within i64 bounds.                                                              |
| `capital-format`                                                      | Capital floor violations use different number rendering even when both sides deny.                                                                  |
| `drawdown-threshold`                                                  | TS compares the exact ratio; Rust truncates to whole percent before the strict `>` check.                                                           |
| `daily-loss-threshold`                                                | TS checks negative realized loss at an inclusive exact boundary; for equivalent equity loss, Rust checks strict `>` after whole-percent truncation. |
| `daily-loss-basis`                                                    | TS uses realized PnL; Rust uses the decrease from day-start equity.                                                                                 |
| `daily-loss-basis-or-threshold`                                       | A generated row has a daily-loss rejection on one side only, where both the loss inputs and threshold rules can differ.                             |
| `day-start-fail-closed`                                               | TS rejects a nonpositive day start, while Rust skips its daily-loss calculation.                                                                    |
| `position-threshold`, `notional-threshold`, `min-orderable-threshold` | Rust truncates ratios to whole percent; TS compares fractional percentages. Both clamp position leverage to at least 1.                             |
| `risk-message-format`                                                 | Both emit the same kind of violation, but the percentage/wording differs.                                                                           |
| `throughput-channel`                                                  | TS hard-denies a throughput breach; Rust reports the same breach as a separate symbol-halt note, even when a hard violation also occurred.          |

The last nonsaturating whole-USDT magnitude is `9_223_372_036_854`.
The candle extrema are valid micro values on the exact path, but the TS
float64 view cannot round-trip every value and rejects signed i64 overflow.
Native drawdown and daily loss subtract signed i64 values before
widening; e.g. `i64::MAX - (-1)` cannot be represented. Risk generation stays
within a small micro range so both subtractions and whole-percent results
fit in i64. These fixtures do not freeze a Rust debug panic or release wrap
as an approval decision.
