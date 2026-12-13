import { Effect } from "effect";
import type { Candle, FundingRate, OrderBook, Tick } from "../types.js";
import {
  MarketDataError,
  validateCandlePrices,
  validateDepthLevels,
} from "../gateway.js";
import {
  fromBitgetSymbol,
  toBitgetSymbol,
  toBitgetFuturesSymbol,
  type BitgetProductType,
} from "../../services/bitget-client.js";
import {
  contentLengthOf,
  readJsonBody,
  recordByteFetchError,
  recordByteResponse,
  requestByteLength,
} from "../byte-ledger.js";

const BASE_URL = "https://api.bitget.com";
const DEFAULT_TIMEOUT_MS = 30_000;

type MarketType = "spot" | "futures";

/** Candlestick granularity buckets keyed by timeframe. */
interface GranularityMap {
  [key: string]: string;
}

interface NormalizedBitgetSymbol {
  readonly symbol: string;
  readonly productType: BitgetProductType | undefined;
}

function bitgetSymbol(
  symbol: string,
  marketType: MarketType,
): NormalizedBitgetSymbol {
  if (marketType === "futures") {
    const { symbol: bSymbol, productType } = toBitgetFuturesSymbol(symbol);
    return { symbol: bSymbol, productType };
  }
  return { symbol: toBitgetSymbol(symbol), productType: undefined };
}

/** Parse the Retry-After header (seconds or HTTP-date) into ms; undefined if
 *  absent or unparseable. */
function retryAfterMsFrom(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null || raw === "") return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function getJSON<T>(
  path: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  extraHeaders: Record<string, string> = {},
): Effect.Effect<T, MarketDataError, never> {
  return Effect.gen(function* () {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = `${BASE_URL}${path}`;
    const headers = {
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate, br",
      ...extraHeaders,
    };
    const requestBytes = requestByteLength(url, headers);

    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(url, {
          method: "GET",
          signal: controller.signal,
          headers,
        }),
      catch: (err) => {
        recordByteFetchError({ surface: "bitget", url, requestBytes });
        return new MarketDataError(
          `Bitget network error for ${path}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      },
    }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timer))));

    if (!response.ok) {
      recordByteResponse({
        surface: "bitget",
        url,
        requestBytes,
        response,
        responseBytes: contentLengthOf(response) ?? 0,
      });
      return yield* Effect.fail(
        new MarketDataError(
          `Bitget HTTP ${response.status} for ${path}`,
          undefined,
          response.status === 429 ? retryAfterMsFrom(response) : undefined,
        ),
      );
    }

    const envelope = yield* Effect.tryPromise({
      try: () =>
        readJsonBody<BitgetEnvelope<T>>(response, (responseBytes) =>
          recordByteResponse({
            surface: "bitget",
            url,
            requestBytes,
            response,
            responseBytes,
          }),
        ),
      catch: (err) =>
        new MarketDataError(
          `Bitget JSON parse error for ${path}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });

    if (envelope.code && envelope.code !== "00000") {
      return yield* Effect.fail(
        new MarketDataError(
          `Bitget API error ${envelope.code} for ${path}: ${envelope.msg ?? "unknown"}`,
        ),
      );
    }

    return envelope.data;
  });
}

interface BitgetEnvelope<T> {
  readonly code?: string;
  readonly msg?: string;
  readonly data: T;
}

function bitgetExchange(marketType: MarketType): string {
  return marketType === "futures" ? "bitget-futures" : "bitget";
}

function asNumber(value: string | number | undefined): number {
  if (value === undefined || value === null) return 0;
  return Number(value);
}

/** URL-encode a value interpolated into a hand-built query string. Symbols
 *  come from config/CLI input; a raw `${symbol}` would let a reserved
 *  character (&, #, space) inject extra query parameters. */
function q(value: string): string {
  return encodeURIComponent(value);
}

interface BitgetTicker {
  readonly symbol: string;
  readonly lastPr?: string;
  readonly last?: string;
  readonly bidPr?: string;
  readonly askPr?: string;
  readonly high24h?: string;
  readonly low24h?: string;
  readonly baseVol?: string;
  readonly quoteVol?: string;
  readonly baseVolume?: string;
  readonly quoteVolume?: string;
  readonly ts?: string;
}

export function fetchTick(
  symbol: string,
  marketType: MarketType,
): Effect.Effect<Tick, MarketDataError, never> {
  const { symbol: bSymbol, productType } = bitgetSymbol(symbol, marketType);
  const path =
    marketType === "spot"
      ? `/api/v2/spot/market/tickers?symbol=${q(bSymbol)}`
      : `/api/v2/mix/market/tickers?productType=${q(productType ?? "USDT-FUTURES")}&symbol=${q(bSymbol)}`;

  return Effect.gen(function* () {
    const data = yield* getJSON<readonly BitgetTicker[]>(path);
    const ticker = data[0];
    if (!ticker) {
      return yield* Effect.fail(
        new MarketDataError(`Bitget ticker not found for ${symbol}`),
      );
    }

    const price = asNumber(ticker.lastPr ?? ticker.last);
    if (!Number.isFinite(price) || price <= 0) {
      return yield* Effect.fail(
        new MarketDataError(`Bitget ticker has invalid price for ${symbol}`),
      );
    }

    return {
      exchange: bitgetExchange(marketType),
      symbol,
      price,
      volume: asNumber(ticker.baseVol ?? ticker.baseVolume),
      bid: asNumber(ticker.bidPr),
      ask: asNumber(ticker.askPr),
      high24h: asNumber(ticker.high24h),
      low24h: asNumber(ticker.low24h),
      volume24h: asNumber(ticker.quoteVol ?? ticker.quoteVolume),
      timestamp: ticker.ts ? new Date(Number(ticker.ts)) : new Date(),
    };
  });
}

export function fetchOHLCV(
  symbol: string,
  timeframe: string,
  limit: number,
  startTime: Date | undefined,
  marketType: MarketType,
): Effect.Effect<readonly Candle[], MarketDataError, never> {
  const { symbol: bSymbol, productType } = bitgetSymbol(symbol, marketType);
  const granularity = bitgetGranularity(timeframe, marketType);
  // Bitget futures /history-candles rejects limit > 200 (error 40053). Clamp
  // so both the request and the endTime window below stay consistent.
  const effectiveLimit =
    marketType === "futures" ? Math.min(limit, 200) : limit;
  const startParam = startTime
    ? (() => {
        const startMs = startTime.getTime();
        // Bitget futures rejects very wide startTime/endTime ranges (e.g. >90
        // days). Cap each request to the requested batch horizon so callers
        // that paginate through a year of history still issue valid requests.
        const endMs = Math.min(
          Date.now(),
          startMs + candleWindowMs(timeframe) * effectiveLimit,
        );
        return `&startTime=${startMs}&endTime=${endMs}`;
      })()
    : "";

  const path =
    marketType === "spot"
      ? `/api/v2/spot/market/candles?symbol=${q(bSymbol)}&granularity=${q(granularity)}&limit=${effectiveLimit}${startParam}`
      : // Futures /candles only serves recent data (older startTimes return an
        // empty page with code 00000); /history-candles serves both old and
        // recent windows, which deep backfills rely on.
        `/api/v2/mix/market/history-candles?symbol=${q(bSymbol)}&productType=${q(productType ?? "USDT-FUTURES")}&granularity=${q(granularity)}&limit=${effectiveLimit}${startParam}`;

  return Effect.gen(function* () {
    const data =
      yield* getJSON<
        ReadonlyArray<
          readonly [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
          ]
        >
      >(path);

    const candles = data.map((c): Candle => ({
      exchange: bitgetExchange(marketType),
      symbol,
      timeframe,
      open: asNumber(c[1]),
      high: asNumber(c[2]),
      low: asNumber(c[3]),
      close: asNumber(c[4]),
      volume: asNumber(c[5]),
      timestamp: new Date(Number(c[0])),
    }));
    yield* validateCandlePrices("Bitget", candles);
    return candles;
  });
}

interface BitgetOrderBook {
  readonly bids: ReadonlyArray<readonly [string, string]>;
  readonly asks: ReadonlyArray<readonly [string, string]>;
  readonly ts?: string;
}

export function fetchOrderBook(
  symbol: string,
  limit: number,
  marketType: MarketType,
): Effect.Effect<OrderBook, MarketDataError, never> {
  const { symbol: bSymbol, productType } = bitgetSymbol(symbol, marketType);
  const path =
    marketType === "spot"
      ? `/api/v2/spot/market/orderbook?symbol=${q(bSymbol)}&type=step0&limit=${limit}`
      : `/api/v2/mix/market/orderbook?symbol=${q(bSymbol)}&productType=${q(productType ?? "USDT-FUTURES")}&limit=${limit}`;

  return Effect.gen(function* () {
    const data = yield* getJSON<BitgetOrderBook>(path);

    const bids = data.bids.map(([price, volume]) => ({
      price: asNumber(price),
      volume: asNumber(volume),
    }));
    const asks = data.asks.map(([price, volume]) => ({
      price: asNumber(price),
      volume: asNumber(volume),
    }));
    yield* validateDepthLevels("Bitget", "bids", bids);
    yield* validateDepthLevels("Bitget", "asks", asks);
    return {
      exchange: bitgetExchange(marketType),
      symbol,
      bids,
      asks,
      timestamp: data.ts ? new Date(Number(data.ts)) : new Date(),
    };
  });
}

interface BitgetSymbolInfo {
  readonly symbol: string;
  readonly baseCoin: string;
  readonly quoteCoin: string;
  readonly status?: string;
}

export function fetchSymbols(
  marketType: MarketType,
): Effect.Effect<readonly string[], MarketDataError, never> {
  const path =
    marketType === "spot"
      ? "/api/v2/spot/public/symbols"
      : `/api/v2/mix/market/contracts?productType=USDT-FUTURES`;

  return Effect.gen(function* () {
    const data = yield* getJSON<readonly BitgetSymbolInfo[]>(path);

    return data
      .filter((s) => (s.status ?? "online") !== "offline")
      .map((s) => `${s.baseCoin}/${s.quoteCoin}`);
  });
}

/**
 * Demo-tradeable futures contracts — the SAME public contracts endpoint but
 * with the PAPTRADING header that routes to Bitget's simulated engine. The
 * demo subset is much smaller than the live 741-contract list (~25: the
 * majors + a few test contracts), and it is the ONLY universe the paper
 * engines can trade. The market funnel must scan this set, not the live
 * list, or every survivor is dropped by the tradeability probe
 * (verified 2026-08-10: TIA/IOTX/WLFI/GRVT/CYS all 40034 on the demo
 * account while BTC/ETH/SOL/ADA/NEAR etc. probe OK).
 */
export function fetchDemoSymbols(): Effect.Effect<
  readonly string[],
  MarketDataError,
  never
> {
  return Effect.gen(function* () {
    const data = yield* getJSON<readonly BitgetSymbolInfo[]>(
      `/api/v2/mix/market/contracts?productType=USDT-FUTURES`,
      DEFAULT_TIMEOUT_MS,
      { PAPTRADING: "1" },
    );

    return data
      .filter((s) => (s.status ?? "online") !== "offline")
      .map((s) => `${s.baseCoin}/${s.quoteCoin}`);
  });
}

export function fetch24hrVolumes(
  marketType: MarketType,
): Effect.Effect<Readonly<Record<string, number>>, MarketDataError, never> {
  const path =
    marketType === "spot"
      ? "/api/v2/spot/market/tickers"
      : "/api/v2/mix/market/tickers?productType=USDT-FUTURES";

  return Effect.gen(function* () {
    const data = yield* getJSON<readonly BitgetTicker[]>(path);

    const volumes: Record<string, number> = {};
    for (const ticker of data) {
      // Key by the same BASE/QUOTE normalization fetchSymbols emits (the
      // canonical quote-suffix list lives in bitget-client); raw wire
      // symbols make every join with the symbol list miss.
      volumes[fromBitgetSymbol(ticker.symbol)] = asNumber(
        ticker.quoteVol ?? ticker.quoteVolume,
      );
    }
    return volumes;
  });
}

interface BitgetFundingRate {
  readonly symbol: string;
  readonly fundingRate: string;
  readonly fundingTime: string;
}

const FUNDING_PAGE_SIZE = 100;
const FUNDING_MAX_PAGES = 50;

/**
 * Fetch USDT-M futures funding-rate history.
 *
 * Funding rates only exist for perpetual futures, so this always uses the
 * futures symbol mapping regardless of spot/futures callers. Bitget returns
 * rows newest-first; pagination stops on an empty page, when the oldest row
 * on a page predates `startTime`, when `limit` rows are accumulated, or at
 * FUNDING_MAX_PAGES (Bitget itself rejects pageNo > 100).
 */
export function fetchFundingRates(
  symbol: string,
  startTime?: Date,
  endTime?: Date,
  limit = FUNDING_PAGE_SIZE * FUNDING_MAX_PAGES,
): Effect.Effect<readonly FundingRate[], MarketDataError, never> {
  const { symbol: bSymbol, productType } = bitgetSymbol(symbol, "futures");
  const startMs = startTime?.getTime();
  const endMs = endTime?.getTime();

  return Effect.gen(function* () {
    const results: FundingRate[] = [];
    for (let pageNo = 1; pageNo <= FUNDING_MAX_PAGES; pageNo++) {
      const path =
        `/api/v2/mix/market/history-fund-rate?symbol=${q(bSymbol)}` +
        `&productType=${q(productType ?? "USDT-FUTURES")}&pageSize=${FUNDING_PAGE_SIZE}&pageNo=${pageNo}`;
      const batch = yield* getJSON<readonly BitgetFundingRate[]>(path);
      if (!batch || batch.length === 0) break;

      let oldestOnPage = Number.POSITIVE_INFINITY;
      for (const r of batch) {
        const time = Number(r.fundingTime);
        if (time < oldestOnPage) oldestOnPage = time;
        if (startMs !== undefined && time < startMs) continue;
        if (endMs !== undefined && time > endMs) continue;
        results.push({
          exchange: "bitget-futures",
          symbol,
          fundingRate: asNumber(r.fundingRate),
          timestamp: new Date(time),
        });
      }

      if (results.length >= limit) break;
      if (startMs !== undefined && oldestOnPage < startMs) break;
    }
    // The loop only stops AFTER a page pushes past `limit` (the check runs
    // between pages) or hits MAX_PAGES of 5000 rows; trim to exactly the
    // requested window (rows are newest-first here).
    return results.slice(0, limit);
  });
}

function bitgetGranularity(timeframe: string, marketType: MarketType): string {
  const spotMap: GranularityMap = {
    "1m": "1min",
    "5m": "5min",
    "15m": "15min",
    "30m": "30min",
    "1h": "1h",
    "4h": "4h",
    "1d": "1day",
  };
  const futuresMap: GranularityMap = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1H",
    "4h": "4H",
    "1d": "1D",
  };
  return (marketType === "spot" ? spotMap : futuresMap)[timeframe] ?? timeframe;
}

function candleWindowMs(timeframe: string): number {
  const value = Number(timeframe.slice(0, -1));
  if (Number.isNaN(value)) return 60_000;
  if (timeframe.endsWith("m")) return value * 60_000;
  if (timeframe.endsWith("h")) return value * 60 * 60_000;
  if (timeframe.endsWith("d")) return value * 24 * 60 * 60_000;
  return 60_000;
}
