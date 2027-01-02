/**
 * Bybit linear (USDT-perp) futures adapter.
 *
 * Mirrors the Bitget futures adapter shape: contract-aware sizing against
 * instruments-info (effectiveFloor = max(minOrderAmt, minQty * price), qty
 * rounded UP to qtyStep, leverage raise capped by maxLeverage, margin-based
 * cap), ExchangeError mapping for every client failure, and the same
 * FuturesExchangeAdapterService surface (placeOrder/getBalance/getPosition/
 * closePosition/setLeverage/setMarginMode/setPositionMode).
 *
 * Differences from Bitget: the reference price for sizing comes from the
 * MarketDataGateway (shared market-data source) instead of a private ticker
 * call, and the REST client is embedded here (no separate bybit-client.ts).
 *
 * Bybit v5 auth: X-BAPI-API-KEY / X-BAPI-TIMESTAMP / X-BAPI-RECV-WINDOW /
 * X-BAPI-SIGN = HMAC-SHA256(secret, `${ts}${apiKey}${recvWindow}${body}`)
 * where body is the raw JSON for POST and the query string (with empty HTTP
 * body) for GET.
 */
import { Context, Data, Effect, Layer, Option } from "effect";
import { createHmac } from "node:crypto";
import * as S from "effect/Schema";
import { ExchangeError, definitePreSubmissionRejection } from "../adapter.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
  type FuturesBalance,
  type FuturesOrderFill,
  type FuturesOrderRequest,
  type FuturesOrderStatus,
  type FuturesPosition,
} from "../futures-adapter.js";
import { MarketDataGateway } from "../../market-data/gateway.js";
import type { MarketDataGatewayService } from "../../market-data/gateway.js";
import {
  BybitConfig,
  requireBybitCredentials,
  type BybitCredentials,
} from "../../services/bybit-config.js";
import { Decimal, money, type Money } from "../../utils/money.js";
import { validateOrder } from "../../services/bybit-guards.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BYBIT_LIVE_URL = "https://api.bybit.com";
const BYBIT_TESTNET_URL = "https://api-testnet.bybit.com";
const DEFAULT_TIMEOUT_MS = 30000;
// Bybit's max recv-window (60s). This host's clock has been observed ~20s
// behind the exchange's, which intermittently failed every signed request
// at the 5s default ("10002: check your server timestamp"). 60s covers the
// drift; a server-time offset sync is a follow-up if the skew grows.
const RECV_WINDOW_MS = "60000";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class BybitNetworkError extends Data.TaggedError("BybitNetworkError")<{
  readonly cause: string;
  readonly endpoint: string;
}> {}

export class BybitRateLimitError extends Data.TaggedError(
  "BybitRateLimitError",
)<{
  readonly retryAfterMs: number;
  readonly endpoint: string;
}> {}

export class BybitAuthError extends Data.TaggedError("BybitAuthError")<{
  readonly cause: string;
}> {}

export class BybitApiError extends Data.TaggedError("BybitApiError")<{
  readonly status: number;
  readonly body: string;
  readonly endpoint: string;
  /** Bybit business retCode, when the body carries one. */
  readonly code?: string;
}> {}

export type BybitClientError =
  | BybitNetworkError
  | BybitRateLimitError
  | BybitAuthError
  | BybitApiError;

function toExchangeError(error: BybitClientError): ExchangeError {
  switch (error._tag) {
    case "BybitApiError":
      return new ExchangeError(
        `Bybit API ${error.status} on ${error.endpoint}: ${error.body.slice(0, 200)}`,
        error,
      );
    case "BybitNetworkError":
      return new ExchangeError(
        `Bybit network error on ${error.endpoint}: ${error.cause}`,
        error,
      );
    case "BybitRateLimitError":
      return new ExchangeError(
        `Bybit rate limit on ${error.endpoint}: retry after ${error.retryAfterMs}ms`,
        error,
      );
    case "BybitAuthError":
      return new ExchangeError(`Bybit auth error: ${error.cause}`, error);
    default:
      return new ExchangeError(`Bybit error: ${JSON.stringify(error)}`, error);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BybitOrderSide = "Buy" | "Sell";
export type BybitOrderType = "Market" | "Limit";

/** Contract-level size constraints from /v5/market/instruments-info. */
export interface BybitContract {
  readonly symbol: string;
  readonly status: string;
  /** lotSizeFilter.minOrderQty — minimum order quantity in base units. */
  readonly minOrderQty: string;
  /** lotSizeFilter.qtyStep — quantity step. */
  readonly qtyStep: string;
  /** lotSizeFilter.minOrderAmt — minimum order notional in quote units. */
  readonly minOrderAmt: string;
  /** priceFilter.tickSize — price tick. */
  readonly tickSize: string;
  /** leverageFilter.maxLeverage — maximum leverage. */
  readonly maxLeverage: string;
}

export interface BybitWalletCoin {
  readonly coin: string;
  readonly equity: string;
  readonly walletBalance: string;
  readonly availableToWithdraw: string;
  readonly usdValue: string;
}

export interface BybitPosition {
  readonly symbol: string;
  readonly side: BybitOrderSide;
  readonly size: string;
  readonly avgPrice: string;
  readonly markPrice: string;
  readonly unrealisedPnl: string;
  readonly liqPrice: string;
  readonly leverage: string;
  /** 0 = cross, 1 = isolated. */
  readonly tradeMode: number;
  readonly positionIdx: number;
}

/** Recent closed-position PnL row from Bybit account history. */
export interface BybitClosedPnl {
  readonly symbol: string;
  readonly side: BybitOrderSide;
  readonly orderId: string;
  readonly closedSize: string;
  readonly avgEntryPrice: string;
  readonly avgExitPrice: string;
  readonly closedPnl: string;
  readonly openFee: string;
  readonly closeFee: string;
  readonly fillCount: string;
  readonly createdTime: string;
  readonly updatedTime: string;
}

export interface BybitOrderRequest {
  readonly symbol: string;
  readonly side: BybitOrderSide;
  readonly orderType: BybitOrderType;
  readonly qty: string;
  price?: string;
  reduceOnly?: boolean;
  orderLinkId?: string;
}

export interface BybitOrderAck {
  readonly orderId: string;
  readonly clientOrderId?: string;
}

export interface BybitOrder extends BybitOrderAck {
  readonly symbol: string;
  readonly side: BybitOrderSide;
  readonly orderType: string;
  readonly orderStatus: string;
  readonly qty: string;
  readonly price: string;
  readonly avgPrice: string;
  readonly cumExecQty: string;
  readonly cumExecFee: string;
  /** Venue last-update time (ms epoch string) when reported. */
  readonly updatedTime?: string;
}

/** Normalized order passed to the local BigInt pre-trade guard. */
interface BybitGuardOrder {
  symbol: string;
  side: "buy" | "sell";
  orderType: "market" | "limit";
  size: string;
  leverage: number;
  price?: string;
}

/** Input for the trading-stop endpoint. */
interface BybitTradingStopParams {
  symbol: string;
  positionIdx: number;
  takeProfit?: string;
  stopLoss?: string;
}

// ---------------------------------------------------------------------------
// Boundary parsing (Effect Schema)
// ---------------------------------------------------------------------------
/**
 * Struct member with zod-`.catch(fallback)` semantics: a missing key, wrong
 * type, or a literal mismatch all recover with the fallback. Implemented as
 * `optional(member.pipe(catchDecoding(...)))` because a MissingKey issue
 * surfaces at the struct level before the member's own schema runs — the
 * optional wrapper lets `undefined` flow into the inner catch. Decoded
 * objects therefore carry the member as `T | undefined`, and the
 * wire→domain mappers below apply `?? fallback`.
 */
function tolerantMember<A, I>(
  schema: S.Codec<A, I, never, never>,
  fallback: A,
) {
  return S.optional(
    schema.pipe(
      S.catchDecoding(() =>
        Effect.succeed(Option.some(fallback) as Option.Option<A>),
      ),
    ),
  );
}

const tolerantString = (fallback: string) => tolerantMember(S.String, fallback);

const bybitSideSchema = S.Union([S.Literal("Buy"), S.Literal("Sell")]);

const BybitLotSizeWireSchema = S.Struct({
  minOrderQty: tolerantString("0"),
  qtyStep: tolerantString("0"),
  minOrderAmt: tolerantString("0"),
});

const BybitContractWireSchema = S.Struct({
  symbol: tolerantString(""),
  status: tolerantString(""),
  lotSizeFilter: tolerantMember(BybitLotSizeWireSchema, {
    minOrderQty: "0",
    qtyStep: "0",
    minOrderAmt: "0",
  }),
  priceFilter: tolerantMember(S.Struct({ tickSize: tolerantString("0") }), {
    tickSize: "0",
  }),
  leverageFilter: tolerantMember(
    S.Struct({ maxLeverage: tolerantString("1") }),
    { maxLeverage: "1" },
  ),
});

type BybitContractWire = typeof BybitContractWireSchema.Type;

const BybitWalletCoinWireSchema = S.Struct({
  coin: tolerantString(""),
  equity: tolerantString("0"),
  walletBalance: tolerantString("0"),
  availableToWithdraw: tolerantString("0"),
  usdValue: tolerantString("0"),
});

type BybitWalletCoinWire = typeof BybitWalletCoinWireSchema.Type;

const BybitPositionWireSchema = S.Struct({
  symbol: tolerantString(""),
  side: tolerantMember(bybitSideSchema, "Buy"),
  size: tolerantString("0"),
  avgPrice: tolerantString("0"),
  markPrice: tolerantString("0"),
  unrealisedPnl: tolerantString("0"),
  liqPrice: tolerantString("0"),
  leverage: tolerantString("1"),
  tradeMode: tolerantMember(S.Number, 0),
  positionIdx: tolerantMember(S.Number, 0),
});

type BybitPositionWire = typeof BybitPositionWireSchema.Type;

const BybitClosedPnlWireSchema = S.Struct({
  symbol: tolerantString(""),
  side: tolerantMember(bybitSideSchema, "Buy"),
  orderId: tolerantString(""),
  closedSize: tolerantString("0"),
  avgEntryPrice: tolerantString("0"),
  avgExitPrice: tolerantString("0"),
  closedPnl: tolerantString("0"),
  openFee: tolerantString("0"),
  closeFee: tolerantString("0"),
  fillCount: tolerantString("0"),
  createdTime: tolerantString("0"),
  updatedTime: tolerantString("0"),
});

type BybitClosedPnlWire = typeof BybitClosedPnlWireSchema.Type;

const BybitOrderWireSchema = S.Struct({
  orderId: tolerantString(""),
  orderLinkId: tolerantString(""),
  symbol: tolerantString(""),
  side: tolerantMember(bybitSideSchema, "Buy"),
  orderType: tolerantString(""),
  orderStatus: tolerantString(""),
  qty: tolerantString("0"),
  price: tolerantString("0"),
  avgPrice: tolerantString("0"),
  cumExecQty: tolerantString("0"),
  cumExecFee: tolerantString("0"),
  updatedTime: tolerantString("0"),
});

type BybitOrderWire = typeof BybitOrderWireSchema.Type;

const BybitOrderAckWireSchema = S.Struct({
  orderId: tolerantString(""),
  orderLinkId: tolerantString(""),
});

type BybitOrderAckWire = typeof BybitOrderAckWireSchema.Type;

const BybitContractListWireSchema = S.Struct({
  list: S.optional(S.Array(BybitContractWireSchema)),
});
const BybitWalletBalanceWireSchema = S.Struct({
  list: S.optional(
    S.Array(
      S.Struct({
        coin: S.optional(S.Array(BybitWalletCoinWireSchema)),
      }),
    ),
  ),
});
const BybitPositionListWireSchema = S.Struct({
  list: S.optional(S.Array(BybitPositionWireSchema)),
});
const BybitClosedPnlListWireSchema = S.Struct({
  list: S.optional(S.Array(BybitClosedPnlWireSchema)),
});
const BybitOrderListWireSchema = S.Struct({
  list: S.optional(S.Array(BybitOrderWireSchema)),
});

/** Bybit v5 response envelope: { retCode, retMsg, result }. */
const BybitEnvelopeSchema = S.Struct({
  retCode: S.Number,
  retMsg: S.optional(S.String),
  result: S.optional(S.Unknown),
});

// ---------------------------------------------------------------------------
// Wire → domain mappers
// ---------------------------------------------------------------------------

/**
 * The wire schemas decode with optional members; with strict fallbacks
 * the type has undefined. These mappers apply the defaults explicitly.
 */
function toBybitContract(wire: BybitContractWire): BybitContract {
  const lot = wire.lotSizeFilter ?? {
    minOrderQty: "0",
    qtyStep: "0",
    minOrderAmt: "0",
  };
  const price = wire.priceFilter ?? { tickSize: "0" };
  const leverage = wire.leverageFilter ?? { maxLeverage: "1" };
  return {
    symbol: wire.symbol ?? "",
    status: wire.status ?? "",
    minOrderQty: lot.minOrderQty ?? "0",
    qtyStep: lot.qtyStep ?? "0",
    minOrderAmt: lot.minOrderAmt ?? "0",
    tickSize: price.tickSize ?? "0",
    maxLeverage: leverage.maxLeverage ?? "1",
  };
}

function toBybitWalletCoin(wire: BybitWalletCoinWire): BybitWalletCoin {
  return {
    coin: wire.coin ?? "",
    equity: wire.equity ?? "0",
    walletBalance: wire.walletBalance ?? "0",
    availableToWithdraw: wire.availableToWithdraw ?? "0",
    usdValue: wire.usdValue ?? "0",
  };
}

function toBybitPosition(wire: BybitPositionWire): BybitPosition {
  return {
    symbol: wire.symbol ?? "",
    side: wire.side ?? "Buy",
    size: wire.size ?? "0",
    avgPrice: wire.avgPrice ?? "0",
    markPrice: wire.markPrice ?? "0",
    unrealisedPnl: wire.unrealisedPnl ?? "0",
    liqPrice: wire.liqPrice ?? "0",
    leverage: wire.leverage ?? "1",
    tradeMode: wire.tradeMode ?? 0,
    positionIdx: wire.positionIdx ?? 0,
  };
}

function toBybitClosedPnl(wire: BybitClosedPnlWire): BybitClosedPnl {
  return {
    symbol: wire.symbol ?? "",
    side: wire.side ?? "Buy",
    orderId: wire.orderId ?? "",
    closedSize: wire.closedSize ?? "0",
    avgEntryPrice: wire.avgEntryPrice ?? "0",
    avgExitPrice: wire.avgExitPrice ?? "0",
    closedPnl: wire.closedPnl ?? "0",
    openFee: wire.openFee ?? "0",
    closeFee: wire.closeFee ?? "0",
    fillCount: wire.fillCount ?? "0",
    createdTime: wire.createdTime ?? "0",
    updatedTime: wire.updatedTime ?? "0",
  };
}

function toBybitOrder(wire: BybitOrderWire): BybitOrder {
  return {
    orderId: wire.orderId ?? "",
    clientOrderId: wire.orderLinkId ?? "",
    symbol: wire.symbol ?? "",
    side: wire.side ?? "Buy",
    orderType: wire.orderType ?? "",
    orderStatus: wire.orderStatus ?? "",
    qty: wire.qty ?? "0",
    price: wire.price ?? "0",
    avgPrice: wire.avgPrice ?? "0",
    cumExecQty: wire.cumExecQty ?? "0",
    cumExecFee: wire.cumExecFee ?? "0",
    updatedTime: wire.updatedTime ?? "0",
  };
}

// ---------------------------------------------------------------------------
// Request wire types + Symbol normalization
// ---------------------------------------------------------------------------

/**
 * Signed POST request payloads are flat JSON: strings, numbers, booleans.
 * Each endpoint sets its own required fields; optional fields are added
 * only when present so signed payloads omit absent keys.
 */
export type BybitRequestPayload = {
  category?: string;
  symbol?: string;
  side?: string;
  orderType?: string;
  qty?: string;
  positionIdx?: number;
  timeInForce?: string;
  price?: string;
  reduceOnly?: boolean;
  orderLinkId?: string;
  tpTriggerBy?: string;
  slTriggerBy?: string;
  tpslMode?: string;
  takeProfit?: string;
  stopLoss?: string;
  orderId?: string;
  buyLeverage?: string;
  sellLeverage?: string;
  mode?: number;
};
/** Signed GET query parameters for Bybit v5 endpoints. */
type BybitQuery = {
  category?: string;
  symbol?: string;
  settleCoin?: string;
  limit?: number;
  startTime?: number;
  endTime?: number;
};

// ---------------------------------------------------------------------------
// Symbol normalization
// ---------------------------------------------------------------------------

/** "BTC/USDT:USDT" / "BTC/USDT" -> "BTCUSDT". */
export function toBybitSymbol(symbol: string): string {
  return symbol.replace("/", "").split(":")[0].toUpperCase();
}

/**
 * Hedge-mode position leg for an order: 1 = long, 2 = short. A reduce-only
 * order acts on the opposing leg (Sell closes the long, Buy closes the
 * short); a regular order opens the leg matching its side. One-way mode
 * always uses 0, which is invalid for hedge-mode accounts.
 */
export function bybitPositionIdx(
  side: BybitOrderSide,
  reduceOnly: boolean,
): number {
  if (reduceOnly) {
    return side === "Sell" ? 1 : 2;
  }
  return side === "Buy" ? 1 : 2;
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

function bybitSign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

type BybitAuthHeaders = {
  "Content-Type": string;
  "X-BAPI-API-KEY": string;
  "X-BAPI-TIMESTAMP": string;
  "X-BAPI-RECV-WINDOW": string;
  "X-BAPI-SIGN": string;
};

function bybitAuthHeaders(
  credentials: BybitCredentials,
  body: string,
): BybitAuthHeaders {
  const timestamp = String(Date.now());
  const payload = `${timestamp}${credentials.apiKey}${RECV_WINDOW_MS}${body}`;
  return {
    "Content-Type": "application/json",
    "X-BAPI-API-KEY": credentials.apiKey,
    "X-BAPI-TIMESTAMP": timestamp,
    "X-BAPI-RECV-WINDOW": RECV_WINDOW_MS,
    "X-BAPI-SIGN": bybitSign(credentials.apiSecret, payload),
  };
}

// ---------------------------------------------------------------------------
export const BYBIT_IDEMPOTENT_RET_CODES = {
  SET_LEVERAGE: [110043, 110028] as const,
  SET_MARGIN_MODE: [110026, 110027, 110028] as const,
  SET_POSITION_MODE: [110025] as const,
};

export function fetchBybit<A>(
  baseUrl: string,
  method: "GET" | "POST",
  path: string,
  options: {
    readonly query?: Record<string, string | number>;
    readonly body?: BybitRequestPayload;
    readonly signed?: boolean;
    readonly acceptableRetCodes?: ReadonlyArray<number>;
  },
  resultSchema: S.Codec<A>,
  credentials?: BybitCredentials,
): Effect.Effect<A, BybitClientError> {
  return Effect.gen(function* () {
    const query = new URLSearchParams(
      Object.entries(options.query ?? {}).map(([k, v]) => [k, String(v)]),
    ).toString();
    const url = `${baseUrl}${path}${query ? `?${query}` : ""}`;
    const bodyString =
      options.body === undefined ? "" : JSON.stringify(options.body);
    const headers: Record<string, string> = {};
    if (options.signed === true && credentials !== undefined) {
      // GET signs the query string (no HTTP body); POST signs the raw JSON.
      Object.assign(
        headers,
        bybitAuthHeaders(credentials, method === "GET" ? query : bodyString),
      );
    }

    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(url, {
          method,
          headers: { Accept: "application/json", ...headers },
          body:
            method === "POST" && options.body !== undefined
              ? bodyString
              : undefined,
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        }),
      catch: (error): BybitClientError => {
        if (error instanceof DOMException && error.name === "TimeoutError") {
          return new BybitNetworkError({
            cause: `request timed out after ${DEFAULT_TIMEOUT_MS}ms`,
            endpoint: path,
          });
        }
        return new BybitNetworkError({
          cause: error instanceof Error ? error.message : String(error),
          endpoint: path,
        });
      },
    });

    if (response.status === 429) {
      // Retry-After is normally delta-seconds, but may be an HTTP-date on
      // some proxies. Number() on an HTTP-date yields NaN; falling back to 0
      // would busy-loop into another 429 immediately, so default to a sane
      // constant backoff instead. Mirrors bitget-client.ts fetchBitget.
      const rawRetryAfter = response.headers.get("Retry-After");
      const retryAfter = Number(rawRetryAfter || "0");
      const retryAfterMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 5000;
      if (rawRetryAfter && !Number.isFinite(retryAfter)) {
        console.warn(
          `[bybit-futures] unparseable Retry-After header ${JSON.stringify(rawRetryAfter)} on ${path}; falling back to ${retryAfterMs}ms`,
        );
      }
      return yield* Effect.fail(
        new BybitRateLimitError({ retryAfterMs, endpoint: path }),
      );
    }

    const responseBody = yield* Effect.promise(() =>
      response.text().catch(() => ""),
    );

    if (!response.ok) {
      return yield* Effect.fail(
        new BybitApiError({
          status: response.status,
          body: responseBody,
          endpoint: path,
        }),
      );
    }

    const parsed: unknown = yield* Effect.tryPromise({
      try: () => Promise.resolve(JSON.parse(responseBody)),
      catch: (error): BybitClientError =>
        new BybitApiError({
          status: response.status,
          body: error instanceof Error ? error.message : String(error),
          endpoint: path,
        }),
    });

    // Decode the Bybit envelope at the response boundary so retCode/retMsg
    // and the raw result become strongly typed domain values.
    //
    // Note: this is now YIELDED after the envelope, so the result decode
    // remains STRICT (no fallback) — a malformed result payload is a
    // BybitApiError, not a silently-degraded domain value.
    const envelope = yield* Effect.try({
      try: () =>
        S.decodeUnknownSync(BybitEnvelopeSchema)(parsed) as {
          readonly retCode: number;
          readonly retMsg?: string | undefined;
          readonly result?: unknown;
        },
      catch: (error): BybitClientError =>
        new BybitApiError({
          status: response.status,
          body: error instanceof Error ? error.message : String(error),
          endpoint: path,
        }),
    });

    const acceptable = options.acceptableRetCodes ?? [];
    if (envelope.retCode !== 0 && !acceptable.includes(envelope.retCode)) {
      const retCode = envelope.retCode;
      const retMsg = envelope.retMsg ?? "";
      if (retCode === 10004 || retCode === 10006) {
        return yield* Effect.fail(
          new BybitAuthError({ cause: `${retCode}: ${retMsg}` }),
        );
      }
      return yield* Effect.fail(
        new BybitApiError({
          status: response.status,
          body: `${retCode}: ${retMsg}`,
          endpoint: path,
          code: String(retCode),
        }),
      );
    }

    const decoded: A = yield* Effect.try({
      try: () => S.decodeUnknownSync(resultSchema)(envelope.result) as A,
      catch: (error): BybitClientError =>
        new BybitApiError({
          status: response.status,
          body: error instanceof Error ? error.message : String(error),
          endpoint: path,
        }),
    });
    return decoded;
  });
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface BybitClientImpl {
  /** Current account position mode as last synced from the venue's own
   *  position rows (or the last successful setPositionMode). */
  readonly getPositionMode: () => "one_way" | "hedge_mode";
  readonly getContract: (
    symbol: string,
  ) => Effect.Effect<BybitContract, BybitClientError>;
  readonly getBalance: () => Effect.Effect<
    ReadonlyArray<BybitWalletCoin>,
    BybitClientError
  >;
  readonly getPositions: (
    symbol?: string,
  ) => Effect.Effect<ReadonlyArray<BybitPosition>, BybitClientError>;
  readonly getClosedPnl: (args?: {
    readonly symbol?: string;
    readonly limit?: number;
    readonly startTime?: number;
    readonly endTime?: number;
  }) => Effect.Effect<ReadonlyArray<BybitClosedPnl>, BybitClientError>;
  readonly placeOrder: (
    order: BybitOrderRequest,
  ) => Effect.Effect<BybitOrderAck, BybitClientError>;
  readonly getOrder: (args: {
    symbol: string;
    orderId: string;
  }) => Effect.Effect<BybitOrder, BybitClientError>;
  /** Order history (filled/cancelled/rejected — realtime only holds active). */
  readonly getOrderHistory: (args: {
    symbol: string;
    orderId: string;
  }) => Effect.Effect<BybitOrder | null, BybitClientError>;
  /** All resting open orders for a symbol (realtime endpoint, no orderId). */
  readonly getOpenOrders: (
    symbol?: string,
  ) => Effect.Effect<ReadonlyArray<BybitOrder>, BybitClientError>;
  readonly cancelOrder: (args: {
    symbol: string;
    orderId: string;
  }) => Effect.Effect<void, BybitClientError>;
  readonly setLeverage: (args: {
    symbol: string;
    buyLeverage: string;
    sellLeverage: string;
  }) => Effect.Effect<void, BybitClientError>;
  readonly setMarginMode: (args: {
    symbol: string;
    marginMode: "isolated" | "crossed";
  }) => Effect.Effect<void, BybitClientError>;
  readonly setPositionMode: (args: {
    mode: "one_way" | "hedge_mode";
  }) => Effect.Effect<void, BybitClientError>;
  readonly setTradingStop: (args: {
    symbol: string;
    positionIdx: number;
    takeProfit?: string;
    stopLoss?: string;
  }) => Effect.Effect<void, BybitClientError>;
}

export class BybitClient extends Context.Service<
  BybitClient,
  BybitClientImpl
>()("BybitClient") {}

// ---------------------------------------------------------------------------
// Live client
// ---------------------------------------------------------------------------

/**
 * Infer Bybit account position mode from venue position rows.
 *
 * Bybit reports positionIdx 1 (long leg) or 2 (short leg) only in hedge mode;
 * one-way accounts report 0. An empty list carries no evidence, so the
 * caller's current value is preserved (a fresh account keeps the one-way
 * default). Pure so it is unit-testable without credentials.
 */
export function bybitPositionModeFromRows(
  positions: ReadonlyArray<{ readonly positionIdx: number }>,
  current: "one_way" | "hedge_mode",
): "one_way" | "hedge_mode" {
  if (positions.length === 0) return current;
  for (const p of positions) {
    if (p.positionIdx === 1 || p.positionIdx === 2) return "hedge_mode";
  }
  return "one_way";
}

function makeBybitClientImpl(
  credentials: BybitCredentials,
  baseUrl: string,
): BybitClientImpl {
  const get = <A>(
    path: string,
    query: Record<string, string | number> = {},
    resultSchema: S.Codec<A>,
    signed = true,
  ) =>
    fetchBybit<A>(
      baseUrl,
      "GET",
      path,
      { query, signed },
      resultSchema,
      credentials,
    );
  const post = <A>(
    path: string,
    body: BybitRequestPayload,
    resultSchema: S.Codec<A>,
    acceptableRetCodes?: ReadonlyArray<number>,
  ) =>
    fetchBybit<A>(
      baseUrl,
      "POST",
      path,
      { body, signed: true, acceptableRetCodes },
      resultSchema,
      credentials,
    );

  // Account position mode. Seeded from the venue's own positions (positionIdx
  // 1/2 only exists in hedge mode) rather than assumed, because a hedge-mode
  // account that never called setPositionMode would otherwise send
  // positionIdx 0 on every order and have Bybit reject it.
  let positionMode: "one_way" | "hedge_mode" = "one_way";

  return {
    getPositionMode: () => positionMode,
    getContract: (symbol) =>
      get(
        "/v5/market/instruments-info",
        { category: "linear", symbol },
        BybitContractListWireSchema,
        false,
      ).pipe(
        // A symbol the venue does not list must fail, not fall back to a
        // fabricated zero contract: sizing/tick math on zeros produces
        // nonsense orders, and the close path sizes against this too.
        Effect.flatMap((listResult) => {
          const wire = listResult.list?.[0];
          if (wire === undefined) {
            return Effect.fail(
              new BybitApiError({
                status: 200,
                body: `contract ${symbol} not in instruments-info list`,
                endpoint: "/v5/market/instruments-info",
                code: "0",
              }),
            );
          }
          return Effect.succeed(toBybitContract(wire));
        }),
      ),
    getBalance: () =>
      get(
        "/v5/account/wallet-balance",
        { accountType: "UNIFIED" },
        BybitWalletBalanceWireSchema,
      ).pipe(
        Effect.map((result) =>
          (result.list?.[0]?.coin ?? []).map(toBybitWalletCoin),
        ),
      ),
    getPositions: (symbol) => {
      const query: BybitQuery = { category: "linear" };
      if (symbol !== undefined) query.symbol = symbol;
      else query.settleCoin = "USDT";
      return get("/v5/position/list", query, BybitPositionListWireSchema).pipe(
        // positionIdx in the venue's own rows is the authoritative mode
        // signal; refresh before callers size or close against these rows.
        Effect.tap((result) =>
          Effect.sync(() => {
            positionMode = bybitPositionModeFromRows(
              (result.list ?? []).map((row) => ({
                positionIdx: row.positionIdx ?? 0,
              })),
              positionMode,
            );
          }),
        ),
        Effect.map((result) => (result.list ?? []).map(toBybitPosition)),
      );
    },
    getClosedPnl: (args = {}) => {
      const query: BybitQuery = {
        category: "linear",
        limit: args.limit ?? 100,
      };
      if (args.symbol !== undefined) query.symbol = args.symbol;
      if (args.startTime !== undefined) query.startTime = args.startTime;
      if (args.endTime !== undefined) query.endTime = args.endTime;
      return get(
        "/v5/position/closed-pnl",
        query,
        BybitClosedPnlListWireSchema,
      ).pipe(Effect.map((result) => (result.list ?? []).map(toBybitClosedPnl)));
    },
    placeOrder: (order) => {
      const body: BybitRequestPayload = {
        category: "linear",
        symbol: order.symbol,
        side: order.side,
        orderType: order.orderType,
        qty: order.qty,
        positionIdx:
          positionMode === "hedge_mode"
            ? bybitPositionIdx(order.side, order.reduceOnly === true)
            : 0,
      };
      if (order.orderType === "Limit") body.timeInForce = "GTC";
      if (order.price !== undefined) body.price = order.price;
      if (order.reduceOnly === true) body.reduceOnly = true;
      if (order.orderLinkId !== undefined) body.orderLinkId = order.orderLinkId;
      return post("/v5/order/create", body, BybitOrderAckWireSchema).pipe(
        Effect.map((ack) => ({
          orderId: ack.orderId ?? "",
          clientOrderId: ack.orderLinkId ?? "",
        })),
      );
    },
    getOrder: ({ symbol, orderId }) =>
      get(
        "/v5/order/realtime",
        { category: "linear", symbol, orderId },
        BybitOrderListWireSchema,
      ).pipe(
        Effect.map((result) =>
          result.list?.[0] === undefined
            ? {
                orderId: "",
                clientOrderId: "",
                symbol: "",
                side: "Buy",
                orderType: "",
                orderStatus: "",
                qty: "0",
                price: "0",
                avgPrice: "0",
                cumExecQty: "0",
                cumExecFee: "0",
              }
            : toBybitOrder(result.list[0]),
        ),
      ),
    // History holds what realtime drops: filled, cancelled, rejected.
    // Null (not the empty-order sentinel) when Bybit has no record —
    // callers distinguish "unknown" from "unfilled".
    getOrderHistory: ({ symbol, orderId }) =>
      get(
        "/v5/order/history",
        { category: "linear", symbol, orderId },
        BybitOrderListWireSchema,
      ).pipe(
        Effect.map((result) =>
          result.list?.[0] === undefined ? null : toBybitOrder(result.list[0]),
        ),
      ),
    getOpenOrders: (symbol) => {
      const query: BybitQuery = { category: "linear" };
      if (symbol !== undefined) query.symbol = symbol;
      else query.settleCoin = "USDT";
      return get("/v5/order/realtime", query, BybitOrderListWireSchema).pipe(
        Effect.map((result) => (result.list ?? []).map(toBybitOrder)),
      );
    },
    cancelOrder: ({ symbol, orderId }) =>
      post(
        "/v5/order/cancel",
        { category: "linear", symbol, orderId },
        S.Unknown,
      ).pipe(Effect.as(undefined)),
    setLeverage: ({ symbol, buyLeverage, sellLeverage }) =>
      post(
        "/v5/position/set-leverage",
        { category: "linear", symbol, buyLeverage, sellLeverage },
        S.Unknown,
        BYBIT_IDEMPOTENT_RET_CODES.SET_LEVERAGE,
      ).pipe(
        Effect.catchIf(
          (err): err is BybitApiError =>
            err._tag === "BybitApiError" &&
            err.code !== undefined &&
            (
              BYBIT_IDEMPOTENT_RET_CODES.SET_LEVERAGE as readonly number[]
            ).includes(Number(err.code)),
          () => Effect.void,
        ),
        Effect.as(undefined),
      ),
    setMarginMode: (_args) =>
      // Bybit margin mode is account-level, not per-symbol. Unified accounts
      // report it via GET /v5/account/info (ISOLATED_MARGIN / REGULAR_MARGIN /
      // PORTFOLIO_MARGIN); the legacy /v5/position/set-margin-mode endpoint is
      // deprecated and returns 404, so this is a deliberate no-op.
      Effect.sync(() => {}),
    setPositionMode: ({ mode }) =>
      post(
        "/v5/position/set-mode",
        { category: "linear", mode: mode === "hedge_mode" ? 3 : 0 },
        S.Unknown,
        BYBIT_IDEMPOTENT_RET_CODES.SET_POSITION_MODE,
      ).pipe(
        // Best-effort: tolerate both the "already in this mode" retCode and an
        // HTTP 404 (some demo/portfolio accounts do not expose the set-mode
        // endpoint at all; the account's current mode — one-way by default —
        // is left untouched and orders proceed with it).
        Effect.catchIf(
          (err): err is BybitApiError =>
            err._tag === "BybitApiError" &&
            (err.status === 404 ||
              (err.code !== undefined &&
                (
                  BYBIT_IDEMPOTENT_RET_CODES.SET_POSITION_MODE as readonly number[]
                ).includes(Number(err.code)))),
          () => Effect.void,
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            positionMode = mode;
          }),
        ),
        Effect.as(undefined),
      ),
    setTradingStop: ({ symbol, positionIdx, takeProfit, stopLoss }) => {
      const body: BybitRequestPayload = {
        category: "linear",
        symbol,
        positionIdx,
        tpTriggerBy: "LastPrice",
        slTriggerBy: "LastPrice",
        tpslMode: "Full",
      };
      if (takeProfit !== undefined) body.takeProfit = takeProfit;
      if (stopLoss !== undefined) body.stopLoss = stopLoss;
      return post("/v5/position/trading-stop", body, S.Unknown).pipe(
        Effect.as(undefined),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function normalizePrice(price: Money, tickSize: Money): Money {
  return tickSize.greaterThan(0)
    ? price.div(tickSize).round().times(tickSize)
    : price;
}

type BybitErrorMapper = <A>(
  effect: Effect.Effect<A, BybitClientError>,
) => Effect.Effect<A, ExchangeError>;

interface BybitSizedOrder {
  readonly qty: Money;
  readonly leverage: number;
  readonly balances: ReadonlyArray<BybitWalletCoin>;
}

interface BybitOrderSizingInput {
  readonly request: FuturesOrderRequest;
  readonly symbol: string;
  readonly contract: BybitContract;
  readonly price: Money;
  readonly client: BybitClientImpl;
  readonly withError: BybitErrorMapper;
}

function ensureBybitTradableContract(
  symbol: string,
  contract: BybitContract,
): Effect.Effect<void, ExchangeError> {
  if (contract.symbol.toUpperCase() !== symbol) {
    return Effect.fail(new ExchangeError(`contract ${symbol} not found`));
  }
  if (contract.status !== "" && contract.status !== "Trading") {
    return Effect.fail(
      new ExchangeError(
        `contract ${symbol} is not tradable (status=${contract.status})`,
      ),
    );
  }
  return Effect.void;
}

function resolveBybitOrderPrice(
  request: FuturesOrderRequest,
  symbol: string,
  tickSize: Money,
  gateway: MarketDataGatewayService,
): Effect.Effect<Money, ExchangeError> {
  const reference =
    request.price !== undefined
      ? Effect.succeed(request.price)
      : gateway.fetchTick("bybit-futures", request.symbol).pipe(
          Effect.mapError(
            (err) =>
              new ExchangeError(
                `bybit reference price failed for ${symbol}: ${err.reason}`,
                err,
              ),
          ),
          Effect.map((tick) => money(tick.price)),
        );
  return reference.pipe(
    Effect.map((price) =>
      request.type === "limit" ? normalizePrice(price, tickSize) : price,
    ),
  );
}

function validateBybitRawQuantity(
  rawQty: Money,
  minQty: Money,
  symbol: string,
): Effect.Effect<void, ExchangeError> {
  if (rawQty.lessThanOrEqualTo(0)) {
    return Effect.fail(
      definitePreSubmissionRejection(
        `futures guard rejected: order size ${rawQty.toString()} must be positive for ${symbol}`,
      ),
    );
  }
  // No below-minQty reject here: adjustBybitOrderSize sizes sub-floor
  // notionals UP to the floor (>= minQty by construction, plus clamp).
  // 2026-09-03: the old reject stranded yolo-btc (0.0006 < 0.001 min).
  return Effect.void;
}

function adjustBybitOrderSize(
  request: FuturesOrderRequest,
  contract: BybitContract,
  price: Money,
): Pick<BybitSizedOrder, "qty" | "leverage"> {
  const minQty = money(contract.minOrderQty);
  const qtyStep = money(contract.qtyStep);
  const minOrderAmt = money(contract.minOrderAmt);
  const maxLeverage = money(contract.maxLeverage);
  let qty = request.size;
  let leverage = request.leverage;
  const requestedNotional = qty.times(price);
  const effectiveFloor = Decimal.max(minOrderAmt, minQty.times(price));
  if (requestedNotional.lessThan(effectiveFloor)) {
    qty = qtyStep.greaterThan(0)
      ? effectiveFloor.div(price).div(qtyStep).ceil().times(qtyStep)
      : effectiveFloor.div(price);
    if (qty.lessThan(minQty)) qty = minQty;
    const raised = Decimal.max(1, effectiveFloor.div(requestedNotional).ceil());
    leverage = Decimal.min(
      raised,
      Decimal.min(money(request.leverage), maxLeverage),
    ).toNumber();
  } else if (qtyStep.greaterThan(0)) {
    qty = qty.div(qtyStep).ceil().times(qtyStep);
  }
  return { qty, leverage };
}

function fetchBybitOrderBalances(
  client: BybitClientImpl,
): Effect.Effect<ReadonlyArray<BybitWalletCoin>, ExchangeError> {
  return client.getBalance().pipe(
    Effect.catchIf(
      (err): err is BybitApiError =>
        err._tag === "BybitApiError" && err.status === 404,
      () => Effect.succeed([] as ReadonlyArray<BybitWalletCoin>),
    ),
    Effect.mapError(toExchangeError),
  );
}

function checkBybitAvailableMargin(
  balances: ReadonlyArray<BybitWalletCoin>,
  qty: Money,
  price: Money,
  leverage: number,
  symbol: string,
): Effect.Effect<void, ExchangeError> {
  if (balances.length === 0) return Effect.void;
  const usdt = balances.find((coin) => coin.coin.toUpperCase() === "USDT");
  const available = money(
    usdt?.availableToWithdraw || usdt?.walletBalance || "0",
  );
  if (available.lessThanOrEqualTo(0)) return Effect.void;
  const margin = qty.times(price).div(money(leverage));
  return margin.greaterThan(available)
    ? Effect.fail(
        definitePreSubmissionRejection(
          `futures guard rejected: insufficient USDT margin: available ${available.toString()}, required ~${margin.toString()} for ${symbol}`,
        ),
      )
    : Effect.void;
}

function syncBybitLeverage(
  request: FuturesOrderRequest,
  symbol: string,
  leverage: number,
  client: BybitClientImpl,
  withError: BybitErrorMapper,
): Effect.Effect<void, ExchangeError> {
  if (leverage === request.leverage) return Effect.void;
  return withError(
    client
      .setLeverage({
        symbol,
        buyLeverage: String(leverage),
        sellLeverage: String(leverage),
      })
      .pipe(
        Effect.catchIf(
          (err): err is BybitApiError =>
            err._tag === "BybitApiError" &&
            err.code !== undefined &&
            (
              BYBIT_IDEMPOTENT_RET_CODES.SET_LEVERAGE as readonly number[]
            ).includes(Number(err.code)),
          () => Effect.void,
        ),
      ),
  );
}

function validateBybitGuardOrder(
  request: FuturesOrderRequest,
  symbol: string,
  contract: BybitContract,
  balances: ReadonlyArray<BybitWalletCoin>,
  price: Money,
  qty: Money,
  leverage: number,
): Effect.Effect<void, ExchangeError> {
  const guardOrder: BybitGuardOrder = {
    symbol,
    side: request.side === "buy" ? "buy" : "sell",
    orderType: request.type === "market" ? "market" : "limit",
    size: qty.toString(),
    leverage: money(leverage).toNumber(),
  };
  if (request.type === "limit") guardOrder.price = price.toString();
  return validateOrder(
    {
      order: guardOrder,
      contract: {
        symbol: contract.symbol,
        status: contract.status,
        minOrderQty: contract.minOrderQty,
        qtyStep: contract.qtyStep,
        minOrderAmt: contract.minOrderAmt,
        tickSize: contract.tickSize,
        maxLeverage: contract.maxLeverage,
      },
      balances: balances.map((coin) => ({
        asset: coin.coin,
        available: coin.availableToWithdraw || coin.walletBalance || "0",
        walletBalance: coin.walletBalance,
      })),
      feeRate: "0.0006",
    },
    price.toString(),
  ).pipe(
    Effect.mapError((err) =>
      definitePreSubmissionRejection(
        `bybit guard rejected: ${err.reason}`,
        err,
      ),
    ),
  );
}

function prepareBybitOrder(
  input: BybitOrderSizingInput,
): Effect.Effect<BybitSizedOrder, ExchangeError> {
  return Effect.gen(function* () {
    const { request, symbol, contract, price, client, withError } = input;
    const minQty = money(contract.minOrderQty);
    yield* validateBybitRawQuantity(request.size, minQty, symbol);
    const sized = adjustBybitOrderSize(request, contract, price);
    const balances = yield* fetchBybitOrderBalances(client);
    yield* checkBybitAvailableMargin(
      balances,
      sized.qty,
      price,
      sized.leverage,
      symbol,
    );
    yield* syncBybitLeverage(
      request,
      symbol,
      sized.leverage,
      client,
      withError,
    );
    yield* validateBybitGuardOrder(
      request,
      symbol,
      contract,
      balances,
      price,
      sized.qty,
      sized.leverage,
    );
    return { ...sized, balances };
  });
}

function bybitOrderHasFill(order: BybitOrder): boolean {
  return (
    money(order.cumExecQty).greaterThan(0) &&
    money(order.avgPrice).greaterThan(0)
  );
}

// Live resting states confirmed by the venue. Single source of truth for
// both the poll-continue predicate and the cancel guard below.
const BYBIT_RESTING_STATUSES = [
  "Created",
  "New",
  "PartiallyFilled",
  "Untriggered",
];

function bybitOrderCanStillFill(order: BybitOrder): boolean {
  return bybitOrderStatusCanStillFill(order.orderStatus);
}

function bybitOrderStatusCanStillFill(status: string): boolean {
  // Empty status = order not yet indexed on testnet — NOT terminally done.
  // Keep polling through the window; the history fallback after the loop
  // resolves filled-then-aged vs never-indexed (clever-cabin-85m: SOL 00:18Z
  // venue 112.92 vs bid 113.09, marketable yet status empty/qty 0).
  if (status === "") return true;
  return BYBIT_RESTING_STATUSES.includes(status);
}

interface BybitFillInput {
  readonly request: FuturesOrderRequest;
  readonly symbol: string;
  readonly ack: BybitOrderAck;
  readonly leverage: number;
  readonly client: BybitClientImpl;
  readonly withError: <A>(
    effect: Effect.Effect<A, BybitClientError>,
  ) => Effect.Effect<A, ExchangeError>;
  /// Venue price sent with the order (limit) or "MARKET". Best-effort
  /// diagnostics only — error string, never the fill path.
  readonly venuePrice?: string;
  /// Requested qty in base units (pre-floor sizing).
  readonly requestedQty?: string;
  /// Instrument tick size (price granularity).
  readonly tickSize?: string;
  /// Gateway for the best-effort mark/bid/ask snapshot on failure.
  readonly gateway?: MarketDataGatewayService;
}

function cancelUnfilledBybitOrder(
  client: BybitClientImpl,
  symbol: string,
  orderId: string,
  orderStatus: string,
): Effect.Effect<string> {
  // Only cancel when the venue confirms a live resting state — never-indexed
  // ("") must NOT trigger a cancelOrder against an unknown orderId.
  if (!BYBIT_RESTING_STATUSES.includes(orderStatus)) {
    return Effect.succeed(`final state ${orderStatus}`);
  }
  return client.cancelOrder({ symbol, orderId }).pipe(
    Effect.mapError(toExchangeError),
    Effect.match({
      onSuccess: () => `resting order ${orderId} canceled`,
      onFailure: (error) =>
        `cancel failed: ${error.reason}; order ${orderId} may still be resting`,
    }),
  );
}

/**
 * Fill diagnostics (clever-cabin-85m): why did the book ignore us? Requested
 * venuePrice/qty/side/type + tickSize vs live mark/bid/ask tells marketable vs
 * stranded vs sizing apart. The gateway read is best-effort and never fails
 * the path. Redacted: no keys/secrets.
 */
function describeUnfilledBybitOrder(
  input: BybitFillInput,
  request: FuturesOrderRequest,
): Effect.Effect<string, never, never> {
  const base =
    `venue=${input.venuePrice ?? "?"} qty=${input.requestedQty ?? request.size.toString()} ` +
    `side=${request.side} type=${request.type} tickSize=${input.tickSize ?? "?"}`;
  const noVenue = `${base} mark=? bid=? ask=? vol24h=?`;
  if (input.gateway === undefined) return Effect.succeed(noVenue);
  return input.gateway.fetchTick("bybit-futures", request.symbol).pipe(
    Effect.orElseSucceed(() => null),
    Effect.map((tick) =>
      tick === null
        ? noVenue
        : `${base} mark=${tick.price} bid=${tick.bid ?? "?"} ask=${tick.ask ?? "?"} vol24h=${tick.volume24h ?? "?"}`,
    ),
  );
}

function pollBybitOrderFill(
  input: BybitFillInput,
): Effect.Effect<FuturesOrderFill, ExchangeError> {
  return Effect.gen(function* () {
    const { request, symbol, ack, client, withError } = input;
    // Poll every order type. 96629fd1 gave limit entries 10 attempts
    // (~2.5s) for touch-then-fill and skipped the wait for market orders on
    // the assumption they fill instantly. Testnet indexing latency broke
    // that: `--demo-live-market-entries` sends MARKET rung fills, one
    // getOrder 0ms later reads status="" / qty=0 (not yet indexed), the
    // history fallback runs once before the venue has indexed it either,
    // and the bar rolls back a fill that really happened. Bybit's own
    // history showed the fills (SOL 19:57:42Z sell 0.2 @109.55) while the
    // soak logged open=0 (clever-cabin-85m). Reduce-only closes keep the
    // short window: they run against a known position and the venue
    // acks them synchronously.
    const isReduceOnlyClose = request.reduceOnly === true;
    const pollAttempts = isReduceOnlyClose ? 3 : 10;
    let data = yield* withError(
      client.getOrder({ symbol, orderId: ack.orderId }),
    );
    for (let attempt = 1; attempt < pollAttempts; attempt += 1) {
      if (bybitOrderHasFill(data) || !bybitOrderCanStillFill(data)) break;
      yield* Effect.sleep("250 millis");
      data = yield* withError(
        client.getOrder({ symbol, orderId: ack.orderId }),
      );
    }
    // Empty realtime (orderId "") means the order left the active window —
    // filled-then-aged, cancelled, or never indexed. NEVER treat as proof
    // unfilled: check history first, or a real fill gets rolled back.
    if (data.orderId === "" || data.orderStatus === "") {
      const past = yield* withError(
        client.getOrderHistory({ symbol, orderId: ack.orderId }),
      ).pipe(Effect.orElseSucceed(() => null));
      if (past !== null) data = past;
    }
    const filledQty = money(data.cumExecQty);
    const filledPrice = money(data.avgPrice);
    if (filledQty.lessThanOrEqualTo(0) || filledPrice.lessThanOrEqualTo(0)) {
      const orderId = data.orderId || ack.orderId;
      const cleanup = yield* cancelUnfilledBybitOrder(
        client,
        symbol,
        orderId,
        data.orderStatus,
      );
      const diag = yield* describeUnfilledBybitOrder(input, request);
      return yield* Effect.fail(
        new ExchangeError(
          `futures order ${orderId} not filled (status=${data.orderStatus}, qty=${data.cumExecQty}, avgPrice=${data.avgPrice}; ${diag}); ${cleanup}`,
        ),
      );
    }
    return {
      orderId: data.orderId || ack.orderId,
      clientOid: data.clientOrderId || ack.clientOrderId,
      symbol: request.symbol,
      side: request.side,
      productType: request.productType,
      marginMode: request.marginMode,
      filledQty,
      filledPrice,
      fee: money(data.cumExecFee).abs(),
      // Venue execution/update time when the venue reports it (ms epoch
      // string): booking paths attribute the fill to ITS UTC day, which
      // a local confirmation clock can place on the wrong side of
      // midnight (PR #490 review 6299861620 finding 13).
      timestamp: (() => {
        const updatedMs = Number(data.updatedTime);
        if (!Number.isFinite(updatedMs) || updatedMs <= 0) return new Date();
        const venueDate = new Date(updatedMs);
        // Out-of-range epochs (e.g. 8640000000000001) pass the finite
        // check but produce an Invalid Date — fall back to local clock.
        return Number.isFinite(venueDate.getTime()) ? venueDate : new Date();
      })(),
      leverage: input.leverage,
    };
  });
}

export function makeBybitFuturesAdapter(
  client: BybitClientImpl,
  gateway: MarketDataGatewayService,
): FuturesExchangeAdapterService {
  const withError = <A>(effect: Effect.Effect<A, BybitClientError>) =>
    effect.pipe(Effect.mapError(toExchangeError));

  const placeOrder = (request: FuturesOrderRequest) =>
    Effect.gen(function* () {
      const symbol = toBybitSymbol(request.symbol);
      const contract = yield* withError(client.getContract(symbol));
      const tickSize = money(contract.tickSize);
      yield* ensureBybitTradableContract(symbol, contract);
      const price = yield* resolveBybitOrderPrice(
        request,
        symbol,
        tickSize,
        gateway,
      );
      let qty = request.size;
      let effectiveLeverage = request.leverage;
      if (request.reduceOnly !== true) {
        const prepared = yield* prepareBybitOrder({
          request,
          symbol,
          contract,
          price,
          client,
          withError,
        });
        qty = prepared.qty;
        effectiveLeverage = prepared.leverage;
      }

      const order: BybitOrderRequest = {
        symbol,
        side: request.side === "buy" ? "Buy" : "Sell",
        orderType: request.type === "market" ? "Market" : "Limit",
        qty: qty.toString(),
      };
      if (request.type === "limit") order.price = price.toString();
      if (request.reduceOnly === true) order.reduceOnly = true;
      if (request.clientOid !== undefined && request.clientOid !== "") {
        order.orderLinkId = request.clientOid;
      }
      // A proven negative acknowledgement proves no order executed
      // (reviews 6313160180 #1, 6313499252 #1): only a BybitApiError
      // carrying a business retCode — set solely where a decoded
      // envelope reported retCode != 0 — is definite. Response-body
      // read failures (empty body), envelope/result decode failures
      // and HTTP errors carry no code and stay AMBIGUOUS, as do
      // transport failures and the post-ack status lookups in
      // pollBybitOrderFill — their error text is never classified.
      const ack = yield* withError(client.placeOrder(order)).pipe(
        Effect.mapError((err) => {
          const cause = err.cause as
            | { readonly _tag?: string; readonly code?: string }
            | undefined;
          return cause?._tag === "BybitApiError" &&
            cause.code !== undefined &&
            cause.code !== "" &&
            cause.code !== "0"
            ? definitePreSubmissionRejection(err.reason, err.cause)
            : err;
        }),
      );
      if (!ack.orderId) {
        // RetCode 0 with a missing orderId does not prove rejection
        // (review 6313499252 #2): the tolerant ack decoder defaults a
        // missing field to "", and the venue may have accepted the
        // order. Stay ambiguous so the caller takes its recovery path.
        return yield* Effect.fail(
          new ExchangeError(
            `futures order acknowledgement without order id for ${symbol}`,
          ),
        );
      }

      return yield* pollBybitOrderFill({
        request,
        symbol,
        ack,
        leverage: effectiveLeverage,
        client,
        withError,
        gateway,
        venuePrice: request.type === "limit" ? price.toString() : "MARKET",
        requestedQty: qty.toString(),
        tickSize: tickSize.toString(),
      });
    });

  const closePosition: FuturesExchangeAdapterService["closePosition"] = (
    request,
  ) =>
    Effect.gen(function* () {
      const symbol = toBybitSymbol(request.symbol);
      const positions = yield* withError(client.getPositions(symbol));
      // Close the leg that opposes the requested side: a sell close reduces a
      // long, a buy close reduces a short.
      const neededSide = request.side === "sell" ? "Buy" : "Sell";
      const existing = positions.find((p) => p.side === neededSide);
      if (!existing) {
        return null;
      }
      const available = money(existing.size).abs();
      let closeSize = request.size.lessThan(available)
        ? request.size
        : available;
      if (closeSize.lessThanOrEqualTo(0)) {
        // A leg with volume but zero available (in-flight fills) is a real
        // divergence: fail instead of masking it as a benign no-op null.
        return yield* Effect.fail(
          new ExchangeError(
            `nothing closable for ${request.productType}:${request.symbol} (leg ${neededSide}, available 0)`,
          ),
        );
      }
      // Round the close size DOWN to the contract qty step so a fractional
      // theoretical close (a rung's sized qty) is orderable — otherwise a
      // reduce-only close of e.g. 4538.13 on a step-100 contract is rejected
      // "Qty invalid". The position size is always a step multiple; a close at
      // the full position size is already valid.
      const contract = yield* withError(client.getContract(symbol));
      const qtyStep = money(contract.qtyStep);
      if (qtyStep.greaterThan(0) && closeSize.lessThan(available)) {
        closeSize = closeSize.div(qtyStep).floor().times(qtyStep);
      }
      if (closeSize.lessThanOrEqualTo(0)) {
        // The requested close rounded away to a non-orderable size: a real
        // intent that cannot be served, so fail rather than no-op.
        return yield* Effect.fail(
          new ExchangeError(
            `close size for ${request.productType}:${request.symbol} rounds to 0 under qtyStep ${contract.qtyStep}`,
          ),
        );
      }
      return yield* placeOrder({
        symbol: request.symbol,
        side: request.side,
        type: request.price ? "limit" : "market",
        size: closeSize,
        price: request.price,
        productType: request.productType,
        marginMode: request.marginMode,
        leverage: request.leverage,
        reduceOnly: true,
        clientOid: request.clientOid,
      });
    });

  // Cumulative order lookup for partial-close reconciliation (review
  // 6319523445 #2): Bybit limit closes are GTC, so a polling return with
  // a positive fill can leave the remainder resting. Realtime first;
  // history holds filled/cancelled orders realtime drops, and a
  // successful empty result from both means the venue has no record of
  // the order (null). A FAILED history lookup propagates as an error
  // instead (review 6320349617 #2) — only a confirmed-empty result is
  // "no record"; callers must not treat a lookup failure as one.
  const getOrder: FuturesExchangeAdapterService["getOrder"] = (request) =>
    Effect.gen(function* () {
      const symbol = toBybitSymbol(request.symbol);
      let order = yield* withError(
        client.getOrder({ symbol, orderId: request.orderId }),
      );
      if (order.orderId === "" || order.orderStatus === "") {
        // Propagate a failed history lookup (review 6320349617 #2):
        // converting it to null made a timeout indistinguishable from
        // "venue has no record", and the ladder read that as zero
        // additional fill and submitted the checkpointed remainder
        // without any new fill evidence. A successful empty history
        // result still falls through to the null return below.
        const past = yield* withError(
          client.getOrderHistory({ symbol, orderId: request.orderId }),
        );
        if (past !== null) order = past;
      }
      if (order.orderId === "" || order.orderStatus === "") return null;
      const updatedMs = Number(order.updatedTime);
      const venueDate =
        Number.isFinite(updatedMs) && updatedMs > 0
          ? new Date(updatedMs)
          : undefined;
      const status: FuturesOrderStatus = {
        orderId: order.orderId,
        symbol: request.symbol,
        side: order.side === "Buy" ? "buy" : "sell",
        status: order.orderStatus,
        resting: bybitOrderStatusCanStillFill(order.orderStatus),
        filledQty: money(order.cumExecQty),
        filledPrice: money(order.avgPrice),
        fee: money(order.cumExecFee).abs(),
        timestamp:
          venueDate !== undefined && Number.isFinite(venueDate.getTime())
            ? venueDate
            : undefined,
      };
      return status;
    });

  const cancelOrder: FuturesExchangeAdapterService["cancelOrder"] = (request) =>
    withError(
      client.cancelOrder({
        symbol: toBybitSymbol(request.symbol),
        orderId: request.orderId,
      }),
    );

  const cancelOpenOrders: FuturesExchangeAdapterService["cancelOpenOrders"] = (
    symbol,
    _productType,
  ) =>
    Effect.gen(function* () {
      const bybitSymbol = toBybitSymbol(symbol);
      const open = yield* withError(client.getOpenOrders(bybitSymbol));
      for (const order of open) {
        yield* withError(
          client.cancelOrder({ symbol: bybitSymbol, orderId: order.orderId }),
        );
      }
    });

  return {
    placeOrder,
    closePosition,
    cancelOpenOrders,
    getOrder,
    cancelOrder,

    getPosition: (symbol, productType) =>
      Effect.gen(function* () {
        const positions = yield* withError(
          client.getPositions(toBybitSymbol(symbol)),
        );
        const activePositions = positions.filter((p) =>
          money(p.size).abs().greaterThan(0),
        );
        if (activePositions.length > 1) {
          return yield* Effect.fail(
            new ExchangeError(
              `multiple active ${productType} positions returned for ${symbol}`,
            ),
          );
        }
        const p = activePositions.at(0);
        if (!p) {
          return null;
        }
        const position: FuturesPosition = {
          symbol,
          side: p.side === "Sell" ? "short" : "long",
          productType,
          marginMode: p.tradeMode === 1 ? "isolated" : "crossed",
          leverage: Number(p.leverage),
          quantity: money(p.size).abs(),
          available: money(p.size).abs(),
          entryPrice: money(p.avgPrice),
          liquidationPrice:
            p.liqPrice === "" || p.liqPrice === "0"
              ? undefined
              : money(p.liqPrice),
          unrealizedPnl: money(p.unrealisedPnl),
          marginCoin: "USDT",
        };
        return position;
      }),

    getBalance: (marginCoin) =>
      Effect.gen(function* () {
        const coins = yield* withError(client.getBalance());
        const match = coins.find(
          (c) => c.coin.toUpperCase() === marginCoin.toUpperCase(),
        );
        const available = money(
          match?.availableToWithdraw || match?.walletBalance || "0",
        );
        const balance: FuturesBalance = {
          marginCoin,
          available,
          locked: Decimal.max(
            0,
            money(match?.walletBalance ?? "0").minus(available),
          ),
          equity: money(match?.equity ?? "0"),
          usdtEquity: money(match?.usdValue ?? "0"),
        };
        return balance;
      }),

    setLeverage: (symbol, _productType, _marginMode, leverage, _holdSide) =>
      withError(
        client
          .setLeverage({
            symbol: toBybitSymbol(symbol),
            buyLeverage: String(leverage),
            sellLeverage: String(leverage),
          })
          .pipe(
            Effect.catchIf(
              (err): err is BybitApiError =>
                err._tag === "BybitApiError" &&
                err.code !== undefined &&
                (
                  BYBIT_IDEMPOTENT_RET_CODES.SET_LEVERAGE as readonly number[]
                ).includes(Number(err.code)),
              () => Effect.void,
            ),
          ),
      ),

    setMarginMode: (symbol, _productType, marginMode) =>
      withError(
        client
          .setMarginMode({ symbol: toBybitSymbol(symbol), marginMode })
          .pipe(
            Effect.catchIf(
              (err): err is BybitApiError =>
                err._tag === "BybitApiError" &&
                err.code !== undefined &&
                (
                  BYBIT_IDEMPOTENT_RET_CODES.SET_MARGIN_MODE as readonly number[]
                ).includes(Number(err.code)),
              () => Effect.void,
            ),
          ),
      ),

    setPositionMode: (_productType, positionMode) =>
      withError(
        client.setPositionMode({ mode: positionMode }).pipe(
          Effect.catchIf(
            (err): err is BybitApiError =>
              err._tag === "BybitApiError" &&
              err.code !== undefined &&
              (
                BYBIT_IDEMPOTENT_RET_CODES.SET_POSITION_MODE as readonly number[]
              ).includes(Number(err.code)),
            () => Effect.void,
          ),
        ),
      ),

    setTradingStop: (request) => {
      // One-way accounts reject any non-zero positionIdx, hedge accounts
      // reject 0 — send what the account's current mode requires.
      const hedgeMode = client.getPositionMode() === "hedge_mode";
      const stop: BybitTradingStopParams = {
        symbol: toBybitSymbol(request.symbol),
        positionIdx: hedgeMode
          ? bybitPositionIdx(request.side === "long" ? "Buy" : "Sell", false)
          : 0,
      };
      if (request.takeProfit !== undefined) {
        stop.takeProfit = request.takeProfit.toString();
      }
      if (request.stopLoss !== undefined) {
        stop.stopLoss = request.stopLoss.toString();
      }
      return withError(client.setTradingStop(stop));
    },
  };
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export const BybitClientLiveConfig: Layer.Layer<
  BybitClient,
  never,
  BybitConfig
> = Layer.effect(
  BybitClient,
  Effect.gen(function* () {
    const config = yield* BybitConfig;
    const credentials = yield* requireBybitCredentials(config).pipe(
      Effect.orDie,
    );
    return makeBybitClientImpl(
      credentials,
      config.useTestnet ? BYBIT_TESTNET_URL : BYBIT_LIVE_URL,
    );
  }),
);

export const BybitFuturesExchangeAdapterLive = Layer.effect(
  FuturesExchangeAdapter,
  Effect.gen(function* () {
    const client = yield* BybitClient;
    const gateway = yield* MarketDataGateway;
    return makeBybitFuturesAdapter(client, gateway);
  }),
);
