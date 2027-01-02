# Order-book parity fixtures

`orderbooks.json` freezes recorded read-only exchange order-book payloads and the TypeScript gateway's canonical normalized observation for each payload. These fixtures are offline inputs for the isolated Blood shadow port; they are not used by the runtime or deploy paths.

Canonical output is one pipe-delimited line:

```text
ok|exchange|symbol|timestamp|bids|asks
```

`timestamp` is the wire `ts` in milliseconds when the venue payload carries one, otherwise `generated` because the TypeScript gateway uses wall-clock time. Price and volume are encoded as decimal IEEE-754 binary64 bits (`price_bits:volume_bits`), comma-separated in wire order. Rejection is `err`.

The frozen cases come from:

- `services/neuratrade-cli-ts/src/market-data/gateways/binance.test.ts` (`fetchOrderBook parses depth`)
- `services/neuratrade-cli-ts/tests/fixtures/bitget/orderbook.json`
- `services/neuratrade-cli-ts/src/market-data/gateways/bybit.test.ts` (`orderbookFixture`)

The Bitget futures case reuses the recorded Bitget depth shape with the futures symbol to cover the gateway's venue-label normalization. Run `make blood-orderbook-parity` to validate the frozen TypeScript goldens, Blood differential parity, and the seeded malformed-payload sweep.
