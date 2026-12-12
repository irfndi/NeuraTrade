# CCXT SERVICE KNOWLEDGE BASE

## OVERVIEW

`services/ccxt/` is **docs-only**: this directory contains only this file. There is no code, `package.json`, build step, or running service here.

Exchange integration lives in `services/neuratrade-cli-ts/`:

- `src/exchange/` — exchange adapter port (`adapter.ts`, `futures-adapter.ts`, `adapters/`)
- `src/market-data/gateways/` — fetch-based market-data gateways (bitget/binance/bybit)

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Exchange adapters | `services/neuratrade-cli-ts/src/exchange/` | Simulated + live adapters |
| Market-data gateways | `services/neuratrade-cli-ts/src/market-data/` | Public-API fetch gateways, no creds |
| Protobuf definitions | `protos/` (repo root) | `ccxt_service.proto`, `telegram_service.proto` |

## CONVENTIONS

- Do not add features or code to this directory — it is a documentation stub by design.
- Exchange credentials belong to the CLI/backend side, never to a standalone CCXT stub.

## ANTI-PATTERNS

- Storing exchange API keys in this service.
- Recreating a standalone CCXT bridge here instead of using `neuratrade-cli-ts`.
