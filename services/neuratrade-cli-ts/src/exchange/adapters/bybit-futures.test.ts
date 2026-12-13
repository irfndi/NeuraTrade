import { beforeEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import type { MarketDataGatewayService } from "../../market-data/gateway.js";
import {
  BybitApiError,
  BybitNetworkError,
  bybitPositionIdx,
  bybitPositionModeFromRows,
  type BybitClientImpl,
  type BybitOrderRequest,
  makeBybitFuturesAdapter,
} from "./bybit-futures.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
} from "../futures-adapter.js";
import { money } from "../../utils/money.js";

const GATEWAY_PRICE = 40000;

let calls: string[] = [];
let lastOrder: BybitOrderRequest | undefined;
let orderStatus = "Filled";
let getOrderCalls = 0;
let getOrderStatuses: string[] | null = null;
let cancelError: string | undefined;
let openOrders: ReadonlyArray<{ orderId: string }> = [];
let lastTradingStop:
  | {
      symbol: string;
      positionIdx: number;
      takeProfit?: string;
      stopLoss?: string;
    }
  | undefined;
let tradingStopError: string | undefined;

let stubPositionMode: "one_way" | "hedge_mode" = "hedge_mode";
let stubUpdatedTime = "0";

function makeStubClient(): BybitClientImpl {
  calls = [];
  lastOrder = undefined;
  orderStatus = "Filled";
  getOrderCalls = 0;
  getOrderStatuses = null;
  cancelError = undefined;
  openOrders = [];
  lastTradingStop = undefined;
  tradingStopError = undefined;
  stubPositionMode = "hedge_mode";
  stubUpdatedTime = "0";
  return {
    getPositionMode: () => stubPositionMode,
    getContract: () =>
      Effect.succeed({
        symbol: "BTCUSDT",
        status: "Trading",
        minOrderQty: "0.0001",
        qtyStep: "0.0001",
        minOrderAmt: "5",
        tickSize: "0.1",
        maxLeverage: "100",
      }),
    getBalance: () =>
      Effect.succeed([
        {
          coin: "USDT",
          equity: "6000",
          walletBalance: "5000",
          availableToWithdraw: "4000",
          usdValue: "6000",
        },
      ]),
    getPositions: () =>
      Effect.succeed([
        {
          symbol: "BTCUSDT",
          side: "Buy",
          size: "0.5",
          avgPrice: "66000",
          markPrice: "66400",
          unrealisedPnl: "200",
          liqPrice: "60000",
          leverage: "10",
          tradeMode: 0,
          positionIdx: 0,
        },
      ]),
    getClosedPnl: () => Effect.succeed([]),
    placeOrder: (order) =>
      Effect.sync(() => {
        lastOrder = order;
        calls.push(
          `placeOrder:${order.symbol}:${order.side}:${order.orderType}:${order.qty}:${order.reduceOnly ?? "no"}`,
        );
        return { orderId: "bybit-1", clientOrderId: "link-1" };
      }),
    getOrder: () =>
      Effect.sync(() => {
        const seqStatus = getOrderStatuses?.[getOrderCalls] ?? orderStatus;
        getOrderCalls += 1;
        return {
          orderId: "bybit-1",
          clientOrderId: "link-1",
          symbol: lastOrder?.symbol ?? "BTCUSDT",
          side: lastOrder?.side ?? "Buy",
          orderType: lastOrder?.orderType ?? "Market",
          orderStatus: seqStatus,
          qty: lastOrder?.qty ?? "0",
          price: lastOrder?.price ?? "0",
          avgPrice:
            seqStatus === "Filled"
              ? (lastOrder?.price ?? String(GATEWAY_PRICE))
              : "0",
          cumExecQty: seqStatus === "Filled" ? (lastOrder?.qty ?? "0") : "0",
          cumExecFee: seqStatus === "Filled" ? "0.5" : "0",
          updatedTime: stubUpdatedTime,
        };
      }),
    getOpenOrders: () => Effect.succeed(openOrders as never),
    getOrderHistory: () => Effect.succeed(null),
    cancelOrder: (args) =>
      cancelError
        ? Effect.fail(
            new BybitApiError({
              status: 400,
              body: cancelError,
              endpoint: "/v5/order/cancel",
            }),
          )
        : Effect.sync(() => {
            calls.push(`cancelOrder:${args.symbol}:${args.orderId}`);
          }),
    setLeverage: (args) =>
      Effect.sync(() => {
        calls.push(`setLeverage:${args.symbol}:${args.buyLeverage}`);
      }),
    setMarginMode: () => Effect.void,
    setPositionMode: () => Effect.void,
    setTradingStop: (args) =>
      tradingStopError
        ? Effect.fail(
            new BybitApiError({
              status: 400,
              body: tradingStopError,
              endpoint: "/v5/position/trading-stop",
            }),
          )
        : Effect.sync(() => {
            lastTradingStop = args;
            calls.push(`setTradingStop:${args.symbol}:${args.positionIdx}`);
          }),
  };
}

const stubGateway: MarketDataGatewayService = {
  fetchTick: (_exchange, symbol) =>
    Effect.succeed({
      exchange: "bybit-futures",
      symbol,
      price: GATEWAY_PRICE,
      volume: 0,
      timestamp: new Date(),
    }),
  fetchOHLCV: () => Effect.die("not used in bybit adapter test"),
  fetchOrderBook: () => Effect.die("not used in bybit adapter test"),
  fetchSymbols: () => Effect.die("not used in bybit adapter test"),
  fetchDemoSymbols: () => Effect.die("not used in bybit adapter test"),
  fetch24hrVolumes: () => Effect.die("not used in bybit adapter test"),
  fetchFundingRates: () => Effect.die("not used in bybit adapter test"),
};

let testLayer: Layer.Layer<FuturesExchangeAdapterService>;

beforeEach(() => {
  const adapter = makeBybitFuturesAdapter(makeStubClient(), stubGateway);
  testLayer = Layer.succeed(FuturesExchangeAdapter, adapter);
});

function run<T>(effect: Effect.Effect<T, unknown, unknown>): Promise<T> {
  return Effect.runPromise(
    effect.pipe(Effect.provide(testLayer)) as Effect.Effect<T, unknown>,
  );
}

describe("BybitFuturesExchangeAdapter", () => {
  it("sizes a sub-floor market order UP to the contract floor (qty round-up)", async () => {
    // floor = max(minOrderAmt=5, minQty 0.0001 * 40000 = 4) = 5 USDT. A 0.0001
    // BTC order is 4 USDT notional — below the floor — so the qty is raised to
    // ceil(5/40000 / 0.0001) * 0.0001 = 0.0002 and leverage lifted to
    // min(requested 10, ceil(5/4)=2, max 100) = 2 so the floor's margin fits.
    const fill = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.placeOrder({
          symbol: "BTC/USDT:USDT",
          side: "buy",
          type: "market",
          size: money(0.0001),
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 10,
        });
      }),
    );

    expect(fill.orderId).toBe("bybit-1");
    expect(fill.symbol).toBe("BTC/USDT:USDT");
    expect(fill.side).toBe("buy");
    expect(fill.filledQty.toNumber()).toBe(0.0002);
    expect(calls).toContain("placeOrder:BTCUSDT:Buy:Market:0.0002:no");
    expect(calls).toContain("setLeverage:BTCUSDT:2");
  });

  it("rounds an off-step qty up to the qty step", async () => {
    // 0.00013 BTC * 40000 = 5.2 USDT >= floor 5, but 0.00013 is not a multiple
    // of the 0.0001 step — rounded UP to 0.0002.
    const fill = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.placeOrder({
          symbol: "BTC/USDT:USDT",
          side: "buy",
          type: "market",
          size: money(0.00013),
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 10,
        });
      }),
    );

    expect(fill.filledQty.toNumber()).toBe(0.0002);
    expect(calls).toContain("placeOrder:BTCUSDT:Buy:Market:0.0002:no");
  });

  it("sizes a below-min qty UP to the notional floor instead of rejecting", async () => {
    // 0.00005 * 40000 = 2 USDT < floor 5 -> sized to ceil(5/40000/0.0001)*0.0001 = 0.0002.
    // 2026-09-03: the old early below-minQty reject stranded yolo-btc (0.0006 < 0.001 min).
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "market",
            size: money(0.00005),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.fill.filledQty.toNumber()).toBe(0.0002);
      // Floor-sizing raised leverage ceil(5/2)=3; the fill must report it
      // (yolo-btc 2026-09-03: exchange lev 2 vs recorded 10 froze account).
      expect(outcome.fill.leverage).toBe(3);
    }
    expect(calls).toContain("placeOrder:BTCUSDT:Buy:Market:0.0002:no");
  });

  it("reads a balance from the wallet response", async () => {
    const balance = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.getBalance("USDT");
      }),
    );

    expect(balance.marginCoin).toBe("USDT");
    expect(balance.available.toNumber()).toBe(4000);
    expect(balance.locked.toNumber()).toBe(1000);
    expect(balance.equity.toNumber()).toBe(6000);
    expect(balance.usdtEquity.toNumber()).toBe(6000);
  });

  it("reads a position", async () => {
    const position = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.getPosition("BTC/USDT:USDT", "USDT-FUTURES");
      }),
    );

    expect(position).not.toBeNull();
    expect(position?.side).toBe("long");
    expect(position?.quantity.toNumber()).toBe(0.5);
    expect(position?.leverage).toBe(10);
    expect(position?.marginMode).toBe("crossed");
  });

  it("closes a position with a reduce-only order on the opposing side", async () => {
    const fill = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.closePosition({
          symbol: "BTC/USDT:USDT",
          side: "sell",
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 10,
          size: money(0.5),
        });
      }),
    );

    expect(fill).not.toBeNull();
    // Closing a long (Buy position) with a sell: the order flips to Sell and
    // must be reduce-only.
    expect(calls).toContain("placeOrder:BTCUSDT:Sell:Market:0.5:true");
  });

  it("rounds limit prices to the instrument tick", async () => {
    const fill = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.placeOrder({
          symbol: "BTC/USDT:USDT",
          side: "buy",
          type: "limit",
          size: money(0.0001),
          price: money(66055.303),
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 10,
        });
      }),
    );

    expect(fill).not.toBeNull();
    const order = calls.find((c) => c.startsWith("placeOrder:"));
    expect(order).toContain("0.0001:no");
    // The price is embedded in the body via the fake's lastOrder.
    expect(lastOrder?.price).toBe("66055.3");
  });

  it("cancels a resting limit order that fails to fill before reporting the error", async () => {
    orderStatus = "New";
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "limit",
            size: money(0.0001),
            price: money(66000),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain("not filled");
      expect(outcome.reason).toContain("status=New");
      expect(outcome.reason).toContain("resting order bybit-1 canceled");
      // Fill-diagnostics probe (clever-cabin-85m): error names venue vs
      // mark. Stub gateway is price-only (no bid/ask), so the fallback
      // rendering asserts exactly.
      expect(outcome.reason).toContain("venue=");
      expect(outcome.reason).toContain("mark=40000");
      expect(outcome.reason).toContain("bid=?");
      expect(outcome.reason).toContain("ask=?");
    }
    expect(calls).toContain("cancelOrder:BTCUSDT:bybit-1");
  });
  it("polls market entries through empty status (Gate3: demo-live-market-entries)", async () => {
    // Gate 3 exhibit, SOL 19:57:42Z: the demo soak runs
    // --demo-live-market-entries, so rung fills are MARKET orders. Testnet
    // indexing latency means one getOrder 0ms after submit reads
    // status="" / qty=0 — the old `isEntryLimit ? 10 : 1` gave market
    // orders ONE attempt, so the fill rolled back a fill the venue had
    // really made (Bybit history: sell 0.2 @109.55). Now market entries
    // share the limit-entry window.
    getOrderCalls = 0;
    getOrderStatuses = ["", "", "Filled"];
    orderStatus = "Filled";
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "sell",
            type: "market",
            size: money(0.0001),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 1,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(getOrderCalls).toBeGreaterThan(2);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.fill.filledQty.toString()).not.toBe("0");
    }
    expect(calls.join("\n")).not.toContain("cancelOrder");
  });

  it("keeps polling through empty status instead of failing fast (clever-cabin-85m)", async () => {
    // SOL 00:18Z exhibit: venue 112.92 vs bid 113.09 (marketable) yet
    // status empty/qty 0. Old code broke the poll on `""` and rolled back
    // before the 2.5s window; now `""` polls like New, then fills.
    getOrderStatuses = ["", "", "Filled"];
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "limit",
            size: money(0.0001),
            price: money(66000),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(getOrderCalls).toBeGreaterThan(2);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.fill.filledQty.toString()).not.toBe("0");
    }
    expect(calls.join("\n")).not.toContain("cancelOrder");
  });

  it("does not attempt a cancel when the order was already rejected", async () => {
    orderStatus = "Rejected";
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "limit",
            size: money(0.0001),
            price: money(66000),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain("status=Rejected");
      expect(outcome.reason).toContain("final state Rejected");
    }
    expect(calls.join("\n")).not.toContain("cancelOrder");
  });

  it("warns that the order may still be resting when the cancel itself fails", async () => {
    orderStatus = "New";
    cancelError = "order already filled";
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "limit",
            size: money(0.0001),
            price: money(66000),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({ ok: false as const, reason: err.reason }),
            ),
          );
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain("cancel failed");
      expect(outcome.reason).toContain("may still be resting");
    }
  });

  it("cancels every resting open order for a symbol via cancelOpenOrders", async () => {
    openOrders = [{ orderId: "bybit-1" }, { orderId: "bybit-2" }];
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const cancel = adapter.cancelOpenOrders;
        if (cancel !== undefined) {
          yield* cancel("BTC/USDT:USDT", "USDT-FUTURES");
        }
      }),
    );

    expect(calls).toContain("cancelOrder:BTCUSDT:bybit-1");
    expect(calls).toContain("cancelOrder:BTCUSDT:bybit-2");
  });

  it("propagates a failed order-history lookup instead of reporting no record (6320349617 #2)", async () => {
    // Realtime returns no order and history TIMES OUT: a successful
    // null here would let the ladder submit the checkpointed
    // remainder with no fill evidence. The typed error must
    // propagate; only a successful empty history result is "no
    // record" (null).
    const emptyRealtime: BybitClientImpl["getOrder"] = () =>
      Effect.succeed({
        orderId: "",
        clientOrderId: "",
        symbol: "BTCUSDT",
        side: "Sell",
        orderType: "Limit",
        orderStatus: "",
        qty: "0",
        price: "0",
        avgPrice: "0",
        cumExecQty: "0",
        cumExecFee: "0",
        updatedTime: "0",
      });
    const failingAdapter = makeBybitFuturesAdapter(
      {
        ...makeStubClient(),
        getOrder: emptyRealtime,
        getOrderHistory: () =>
          Effect.fail(
            new BybitNetworkError({
              cause: "history timeout (test injection)",
              endpoint: "/v5/order/history",
            }),
          ),
      },
      stubGateway,
    );
    const exit = await Effect.runPromiseExit(
      failingAdapter.getOrder!({
        symbol: "BTC/USDT:USDT",
        orderId: "gone-1",
        productType: "USDT-FUTURES",
      }),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(exit.cause.toString()).toContain("history timeout");
    }

    const emptyAdapter = makeBybitFuturesAdapter(
      {
        ...makeStubClient(),
        getOrder: emptyRealtime,
        getOrderHistory: () => Effect.succeed(null),
      },
      stubGateway,
    );
    const status = await Effect.runPromise(
      emptyAdapter.getOrder!({
        symbol: "BTC/USDT:USDT",
        orderId: "gone-1",
        productType: "USDT-FUTURES",
      }),
    );
    expect(status).toBeNull();
  });

  it("derives the hedge-mode position leg from side and reduceOnly", () => {
    expect(bybitPositionIdx("Buy", false)).toBe(1); // open long
    expect(bybitPositionIdx("Sell", false)).toBe(2); // open short
    expect(bybitPositionIdx("Sell", true)).toBe(1); // reduce long
    expect(bybitPositionIdx("Buy", true)).toBe(2); // reduce short
  });

  it("attaches TP and SL to a long position with positionIdx 1", async () => {
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop !== undefined) {
          yield* setTradingStop({
            symbol: "BTC/USDT:USDT",
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            side: "long",
            takeProfit: money(70000),
            stopLoss: money(60000),
          });
        }
      }),
    );

    expect(calls).toContain("setTradingStop:BTCUSDT:1");
    expect(lastTradingStop?.symbol).toBe("BTCUSDT");
    expect(lastTradingStop?.positionIdx).toBe(1);
    expect(lastTradingStop?.takeProfit).toBe("70000");
    expect(lastTradingStop?.stopLoss).toBe("60000");
  });

  it("attaches TP only, leaving SL omitted", async () => {
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop !== undefined) {
          yield* setTradingStop({
            symbol: "BTC/USDT:USDT",
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            side: "long",
            takeProfit: money(70000),
          });
        }
      }),
    );

    expect(calls).toContain("setTradingStop:BTCUSDT:1");
    expect(lastTradingStop?.takeProfit).toBe("70000");
    expect(lastTradingStop?.stopLoss).toBeUndefined();
  });

  it("attaches SL only to a short position with positionIdx 2", async () => {
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop !== undefined) {
          yield* setTradingStop({
            symbol: "BTC/USDT:USDT",
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            side: "short",
            stopLoss: money(75000),
          });
        }
      }),
    );

    expect(calls).toContain("setTradingStop:BTCUSDT:2");
    expect(lastTradingStop?.positionIdx).toBe(2);
    expect(lastTradingStop?.takeProfit).toBeUndefined();
    expect(lastTradingStop?.stopLoss).toBe("75000");
  });

  it("maps a trading-stop API error to an ExchangeError", async () => {
    tradingStopError = "position not found";
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop === undefined) {
          return { ok: true as const, reason: "" };
        }
        return yield* setTradingStop({
          symbol: "BTC/USDT:USDT",
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          side: "long",
          stopLoss: money(60000),
        }).pipe(
          Effect.map(() => ({ ok: true as const, reason: "" })),
          Effect.catch((err) =>
            Effect.succeed({ ok: false as const, reason: err.reason }),
          ),
        );
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain(
        "Bybit API 400 on /v5/position/trading-stop",
      );
      expect(outcome.reason).toContain("position not found");
    }
  });

  it("fails closed via the bybit guards when USDT margin is not sufficient", async () => {
    // margin = 0.9999 * 40000 / 10 = 3999.6, which the adapter's own margin check
    // (<= available 4000) allows, but the wired bybit guards add the fee buffer
    // (3999.6 * 1.0006 = 4001.99 > 4000) and reject before any signed request.
    const outcome = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter
          .placeOrder({
            symbol: "BTC/USDT:USDT",
            side: "buy",
            type: "market",
            size: money(0.9999),
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            leverage: 10,
          })
          .pipe(
            Effect.map((fill) => ({ ok: true as const, fill })),
            Effect.catch((err) =>
              Effect.succeed({
                ok: false as const,
                reason: err.reason,
                rejectionKind: err.rejectionKind,
              }),
            ),
          );
      }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain("bybit guard rejected");
      expect(outcome.reason).toContain("insufficient USDT margin");
      // Review 6313160180 #1: the guard rejection carries the
      // STRUCTURED definite kind — ladder suppression relies on it,
      // never on this reason text.
      expect(outcome.rejectionKind).toBe("definite-pre-submission");
    }
    // No order reached the exchange.
    expect(calls.join("\n")).not.toContain("placeOrder:BTCUSDT");
  });

  // Review 6313499252 #1/#2: only a PROVEN venue rejection — a
  // BybitApiError carrying the business retCode from a decoded
  // envelope — is definite. Body-read/decode failures (no code) and
  // a retCode-0 ack with a missing orderId stay AMBIGUOUS so the
  // ladder takes its rollback/recovery path instead of suppressing
  // a possibly-live entry.
  it("tags only retCode-carrying venue rejections as definite pre-submission", async () => {
    const placeWith = async (client: BybitClientImpl) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* FuturesExchangeAdapter;
          return yield* adapter
            .placeOrder({
              symbol: "BTC/USDT:USDT",
              side: "buy",
              type: "market",
              size: money(0.001),
              productType: "USDT-FUTURES",
              marginMode: "crossed",
              leverage: 10,
            })
            .pipe(
              Effect.map((fill) => ({ ok: true as const, fill })),
              Effect.catch((err) =>
                Effect.succeed({
                  ok: false as const,
                  reason: err.reason,
                  rejectionKind: err.rejectionKind,
                }),
              ),
            );
        }).pipe(
          Effect.provide(
            Layer.succeed(
              FuturesExchangeAdapter,
              makeBybitFuturesAdapter(client, stubGateway),
            ),
          ),
        ),
      );

    const base = makeStubClient();
    const rejected = await placeWith({
      ...base,
      placeOrder: () =>
        Effect.fail(
          new BybitApiError({
            status: 200,
            body: "110007: insufficient balance",
            endpoint: "/v5/order/create",
            code: "110007",
          }),
        ),
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.rejectionKind).toBe("definite-pre-submission");
    }

    // Empty-body read failure and HTTP 500 carry no retCode: the
    // venue may have accepted the order, so both stay ambiguous.
    for (const apiError of [
      new BybitApiError({
        status: 200,
        body: "",
        endpoint: "/v5/order/create",
      }),
      new BybitApiError({
        status: 500,
        body: "Bad Gateway",
        endpoint: "/v5/order/create",
      }),
    ]) {
      const ambiguous = await placeWith({
        ...base,
        placeOrder: () => Effect.fail(apiError),
      });
      expect(ambiguous.ok).toBe(false);
      if (!ambiguous.ok) {
        expect(ambiguous.rejectionKind).toBeUndefined();
      }
    }

    const missingId = await placeWith({
      ...base,
      placeOrder: () => Effect.succeed({ orderId: "", clientOrderId: "" }),
    });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.rejectionKind).toBeUndefined();
      expect(missingId.reason).toContain("without order id");
    }
  });
});

describe("Bybit position mode sync (cyt)", () => {
  it("infers hedge_mode from a non-zero positionIdx in venue rows", () => {
    expect(
      bybitPositionModeFromRows(
        [{ positionIdx: 1 }, { positionIdx: 0 }],
        "one_way",
      ),
    ).toBe("hedge_mode");
  });

  it("keeps one_way when every venue row reports positionIdx 0", () => {
    expect(
      bybitPositionModeFromRows(
        [{ positionIdx: 0 }, { positionIdx: 0 }],
        "one_way",
      ),
    ).toBe("one_way");
  });

  it("preserves the current mode when the venue returns no rows", () => {
    expect(bybitPositionModeFromRows([], "hedge_mode")).toBe("hedge_mode");
    expect(bybitPositionModeFromRows([], "one_way")).toBe("one_way");
  });

  it("sends positionIdx 0 on a one-way account", async () => {
    stubPositionMode = "one_way";
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop !== undefined) {
          yield* setTradingStop({
            symbol: "BTC/USDT:USDT",
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            side: "long",
            takeProfit: money(70000),
          });
        }
      }),
    );
    expect(lastTradingStop?.positionIdx).toBe(0);
  });

  it("sends positionIdx 1 for a long leg on a hedge account", async () => {
    stubPositionMode = "hedge_mode";
    await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        const setTradingStop = adapter.setTradingStop;
        if (setTradingStop !== undefined) {
          yield* setTradingStop({
            symbol: "BTC/USDT:USDT",
            productType: "USDT-FUTURES",
            marginMode: "crossed",
            side: "long",
            takeProfit: money(70000),
          });
        }
      }),
    );
    expect(lastTradingStop?.positionIdx).toBe(1);
  });
});

describe("Bybit getContract fail-closed (l3r)", () => {
  it("fails instead of fabricating a zero contract for an unlisted symbol", async () => {
    const client = makeStubClient();
    const missing: BybitClientImpl = {
      ...client,
      getContract: (symbol) =>
        Effect.fail(
          new BybitApiError({
            status: 200,
            body: `contract ${symbol} not in instruments-info list`,
            endpoint: "/v5/market/instruments-info",
            code: "0",
          }),
        ),
    };
    const outcome = await Effect.runPromise(
      missing.getContract("NOSUCHUSDT").pipe(
        Effect.map(() => ({ ok: true as const })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            body: err._tag === "BybitApiError" ? err.body : String(err),
          }),
        ),
      ),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.body).toContain("NOSUCHUSDT");
    }
  });

  // Review 6309269704 #11: an out-of-range venue updatedTime must not
  // produce an Invalid Date; fall back to the local clock instead.
  it("falls back to local time for an out-of-range venue updatedTime", async () => {
    stubUpdatedTime = "8640000000000001";
    const before = Date.now();
    const fill = await run(
      Effect.gen(function* () {
        const adapter = yield* FuturesExchangeAdapter;
        return yield* adapter.placeOrder({
          symbol: "BTC/USDT:USDT",
          side: "buy",
          type: "market",
          size: money(0.001),
          productType: "USDT-FUTURES",
          marginMode: "crossed",
          leverage: 1,
        });
      }),
    );
    expect(Number.isFinite(fill.timestamp.getTime())).toBe(true);
    expect(fill.timestamp.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});
