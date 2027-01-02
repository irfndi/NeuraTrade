#!/usr/bin/env bun
/**
 * Offline TypeScript oracle for the isolated Blood order-book parser.
 *
 * Reads JSONL cases from stdin (`venue`, `symbol`, `payload_text`) and writes
 * one canonical line per case. Exchange payloads are replayed through the real
 * gateway parsers with fetch mocked, so no network or credentials are used.
 */
import { Effect } from "effect";
import * as Binance from "../src/market-data/gateways/binance.ts";
import * as Bitget from "../src/market-data/gateways/bitget.ts";
import * as Bybit from "../src/market-data/gateways/bybit.ts";
import type { OrderBook, PriceLevel } from "../src/market-data/types.ts";

type Venue = "binance" | "bitget" | "bitget-futures" | "bybit-futures";

interface OracleCase {
  readonly id?: string;
  readonly venue: Venue;
  readonly symbol: string;
  readonly payload_text: string;
}

function f64Bits(value: number): string {
  const buffer = new ArrayBuffer(8);
  new Float64Array(buffer)[0] = value;
  return new BigUint64Array(buffer)[0].toString();
}

function encodeLevels(levels: readonly PriceLevel[]): string {
  return levels
    .map((level) => `${f64Bits(level.price)}:${f64Bits(level.volume)}`)
    .join(",");
}

function wireTimestamp(payloadText: string, venue: Venue): unknown {
  if (venue === "binance") return undefined;
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (parsed === null) return undefined;
    const container =
      venue === "bybit-futures"
        ? (parsed as { result?: unknown }).result
        : (parsed as { data?: unknown }).data;
    if (container === null || container === undefined) return undefined;
    return (container as { ts?: unknown }).ts;
  } catch {
    return undefined;
  }
}

function payloadUsesWireTimestamp(payloadText: string, venue: Venue): boolean {
  return Boolean(wireTimestamp(payloadText, venue));
}

function encodeSuccess(book: OrderBook, hasWireTimestamp: boolean): string {
  const timestamp = hasWireTimestamp
    ? String(book.timestamp.getTime())
    : "generated";
  return [
    "ok",
    book.exchange,
    book.symbol,
    timestamp,
    encodeLevels(book.bids),
    encodeLevels(book.asks),
  ].join("|");
}

async function runCase(testCase: OracleCase): Promise<string> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(testCase.payload_text, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  try {
    const effect =
      testCase.venue === "binance"
        ? Binance.fetchOrderBook(testCase.symbol, 5)
        : testCase.venue === "bitget"
          ? Bitget.fetchOrderBook(testCase.symbol, 5, "spot")
          : testCase.venue === "bitget-futures"
            ? Bitget.fetchOrderBook(testCase.symbol, 5, "futures")
            : Bybit.fetchOrderBook(testCase.symbol, 5);
    const result = await Effect.runPromise(Effect.result(effect));
    if (result._tag === "Failure") return "err";
    return encodeSuccess(
      result.success,
      payloadUsesWireTimestamp(testCase.payload_text, testCase.venue),
    );
  } catch {
    return "err";
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const input = await Bun.stdin.text();
for (const line of input.split("\n")) {
  if (line.trim() === "") continue;
  const testCase = JSON.parse(line) as OracleCase;
  console.log(await runCase(testCase));
}
