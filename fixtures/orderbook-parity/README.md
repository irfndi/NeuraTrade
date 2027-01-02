# Order-book parity fixtures

`orderbooks.json` freezes recorded read-only exchange order-book payloads and the TypeScript gateway's canonical normalized observation for each payload. These fixtures are offline inputs for the isolated Blood shadow port; they are not used by the runtime or deploy paths.

Canonical output is one pipe-delimited line:

```text
ok|exchange|symbol|timestamp|bids|asks
```

`timestamp` is the wire `ts` in milliseconds only when the gateway uses one. Binance depth ignores root-level `ts` and always generates time. Bitget/Bybit use `ts` only when it is JavaScript-truthy; absent, numeric-zero, and empty-string timestamps are `generated` because those gateways use wall-clock time. Canonicalization writes `generated` rather than the nondeterministic wall-clock value. A nonempty string such as `"0"` is truthy and remains a wire timestamp. Price and volume are encoded as decimal IEEE-754 binary64 bits (`price_bits:volume_bits`), comma-separated in wire order. Rejection is `err`.

The frozen cases come from:

- `services/neuratrade-cli-ts/src/market-data/gateways/binance.test.ts` (`fetchOrderBook parses depth`)
- `services/neuratrade-cli-ts/tests/fixtures/bitget/orderbook.json`
- `services/neuratrade-cli-ts/src/market-data/gateways/bybit.test.ts` (`orderbookFixture`)

The Bitget futures case reuses the recorded Bitget depth shape with the futures symbol to cover the gateway's venue-label normalization. Run `make blood-orderbook-parity` to validate the frozen TypeScript goldens, Blood differential parity, and the seeded malformed-payload sweep.
