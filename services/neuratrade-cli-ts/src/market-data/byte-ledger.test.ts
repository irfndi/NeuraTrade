import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  flushByteLedger,
  getByteLedgerSnapshot,
  resetByteCounters,
  resolveByteLedgerPath,
} from "./byte-ledger.js";
import * as Binance from "./gateways/binance.js";
import * as Bitget from "./gateways/bitget.js";
import * as Bybit from "./gateways/bybit.js";
import tickersFixture from "../../tests/fixtures/bitget/tickers.json";

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

describe("byte ledger", () => {
  let originalFetch: typeof fetch;
  let savedLedgerEnv: string | undefined;
  let savedHomeEnv: string | undefined;
  let tempDir: string | undefined;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    savedLedgerEnv = process.env.NEURATRADE_BYTE_LEDGER;
    savedHomeEnv = process.env.NEURATRADE_HOME;
    tempDir = await mkdtemp(nodePath.join(os.tmpdir(), "byte-ledger-test-"));
    process.env.NEURATRADE_BYTE_LEDGER = nodePath.join(
      tempDir,
      "nested",
      "byte-ledger.json",
    );
    delete process.env.NEURATRADE_BYTE_LEDGER_DEBUG;
    resetByteCounters();
  });

  afterEach(async () => {
    resetByteCounters();
    globalThis.fetch = originalFetch;
    if (savedLedgerEnv === undefined) {
      delete process.env.NEURATRADE_BYTE_LEDGER;
    } else {
      process.env.NEURATRADE_BYTE_LEDGER = savedLedgerEnv;
    }
    if (savedHomeEnv === undefined) {
      delete process.env.NEURATRADE_HOME;
    } else {
      process.env.NEURATRADE_HOME = savedHomeEnv;
    }
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("counts Bitget fixture bytes and the gzip encoding actually received", async () => {
    const body = JSON.stringify({ ...tickersFixture, msg: "ok-é" });
    let requestedUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "GZIP",
          "Content-Length": "999",
        },
      });
    }) as typeof fetch;

    await Effect.runPromise(Bitget.fetchTick("BTC/USDT", "spot"));
    await Effect.runPromise(Bitget.fetchTick("BTC/USDT", "spot"));

    const snapshot = getByteLedgerSnapshot("2026-01-01T00:00:00.000Z");
    expect(snapshot.version).toBe(1);
    expect(snapshot.totals.requests).toBe(2);
    expect(snapshot.totals.responseBytes).toBe(byteLength(body) * 2);
    expect(snapshot.totals.errors).toBe(0);

    const aggregate = snapshot.aggregates[0];
    expect(aggregate?.surface).toBe("bitget");
    expect(aggregate?.host).toBe("api.bitget.com");
    expect(aggregate?.path).toBe("/api/v2/spot/market/tickers");
    const expectedRequestBytes =
      byteLength(requestedUrl) +
      byteLength("Accept") +
      byteLength("application/json") +
      byteLength("Accept-Encoding") +
      byteLength("gzip, deflate, br");
    expect(aggregate?.requestBytes).toBe(expectedRequestBytes * 2);
    expect(aggregate?.responseBytes).toBe(byteLength(body) * 2);
    expect(aggregate?.contentLengthBytes).toBe(1998);
    expect(aggregate?.encodings.gzip).toEqual({
      requests: 2,
      responseBytes: byteLength(body) * 2,
      contentLengthBytes: 1998,
    });
  });

  it("counts Binance decoded bytes with identity encoding by default", async () => {
    const body = JSON.stringify({
      symbol: "BTCUSDT",
      lastPrice: "67000.00",
      volume: "1234.56",
      bidPrice: "66990.00",
      askPrice: "67010.00",
      highPrice: "68000.00",
      lowPrice: "66000.00",
      quoteVolume: "78901234.00",
      closeTime: 1704067200000,
    });
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ) =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await Effect.runPromise(Binance.fetchTick("BTC/USDT"));

    const aggregate = getByteLedgerSnapshot().aggregates[0];
    expect(aggregate?.surface).toBe("binance");
    expect(aggregate?.host).toBe("api.binance.com");
    expect(aggregate?.path).toBe("/api/v3/ticker/24hr");
    expect(aggregate?.responseBytes).toBe(byteLength(body));
    expect(aggregate?.encodings.identity?.responseBytes).toBe(byteLength(body));
  });

  it("counts Bybit HTTP errors without reading the error body", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ) =>
      new Response("rate limited", {
        status: 429,
        headers: {
          "Content-Encoding": "br",
          "Content-Length": "42",
          "Retry-After": "1",
        },
      })) as typeof fetch;

    const result = await Effect.runPromise(
      Effect.result(Bybit.fetchTick("BTC/USDT")),
    );

    expect(result._tag).toBe("Failure");
    const aggregate = getByteLedgerSnapshot().aggregates[0];
    expect(aggregate?.surface).toBe("bybit");
    expect(aggregate?.requests).toBe(1);
    expect(aggregate?.errors).toBe(1);
    expect(aggregate?.responseBytes).toBe(42);
    expect(aggregate?.contentLengthBytes).toBe(42);
    expect(aggregate?.encodings.br?.requests).toBe(1);
  });

  it("counts network failures as requests with zero response bytes", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> => {
      throw new Error("socket closed");
    }) as typeof fetch;

    const result = await Effect.runPromise(
      Effect.result(Binance.fetchTick("BTC/USDT")),
    );

    expect(result._tag).toBe("Failure");
    const snapshot = getByteLedgerSnapshot();
    expect(snapshot.totals.requests).toBe(1);
    expect(snapshot.totals.errors).toBe(1);
    expect(snapshot.totals.responseBytes).toBe(0);
    expect(snapshot.totals.requestBytes).toBeGreaterThan(0);
  });

  it("resolves ledger paths from explicit env, NEURATRADE_HOME, and off", () => {
    expect(
      resolveByteLedgerPath({ NEURATRADE_BYTE_LEDGER: "/tmp/ledger.json" }),
    ).toBe("/tmp/ledger.json");
    expect(resolveByteLedgerPath({ NEURATRADE_BYTE_LEDGER: "off" })).toBeNull();
    expect(
      resolveByteLedgerPath({ NEURATRADE_HOME: "/tmp/neuratrade-home" }),
    ).toBe("/tmp/neuratrade-home/data/byte-ledger.json");
  });

  it("flushes the aggregated JSON ledger shape to NEURATRADE_BYTE_LEDGER", async () => {
    const body = JSON.stringify(tickersFixture);
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ) =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await Effect.runPromise(Bitget.fetchTick("BTC/USDT", "spot"));
    const writtenPath = await flushByteLedger();

    const ledgerPath = process.env.NEURATRADE_BYTE_LEDGER!;
    expect(writtenPath).toBe(ledgerPath);
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      version: number;
      generatedAt: string;
      totals: { requests: number; responseBytes: number };
      aggregates: Array<{ surface: string; host: string; path: string }>;
    };
    expect(ledger.version).toBe(1);
    expect(ledger.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(ledger.totals).toMatchObject({
      requests: 1,
      responseBytes: byteLength(body),
    });
    expect(ledger.aggregates[0]).toMatchObject({
      surface: "bitget",
      host: "api.bitget.com",
      path: "/api/v2/spot/market/tickers",
    });
  });
});
