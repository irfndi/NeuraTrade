import {
  Effect,
  Result,
} from "../services/neuratrade-cli-ts/node_modules/effect/dist/index.js";
import {
  fromMicros,
  toMicros,
} from "../services/neuratrade-cli-ts/src/market-data/candle-parquet.js";
import type { Candle } from "../services/neuratrade-cli-ts/src/market-data/types.js";
import { makeRiskGuard } from "../services/neuratrade-cli-ts/src/risk/guards.js";
import { splitCandlesByOos } from "../services/neuratrade-cli-ts/src/scalping/backtest.js";
import {
  money,
  moneyOrZero,
  toNumber,
} from "../services/neuratrade-cli-ts/src/utils/money.js";

export const domains = ["money", "candles", "risk"] as const;
export type Domain = (typeof domains)[number];
export const fixtures = new URL(
  "../fixtures/money-risk-parity/",
  import.meta.url,
);
export const header = "id\tinput\tts_expected\trust_expected\tparity";
export const candleOverflow = "error:i64-overflow";

function fromMoneyMicros(micros: string) {
  return money(micros).div(1_000_000);
}

function observeMoney(input: string): string {
  const [operation, amount] = input.split(":");
  const value =
    operation === "whole"
      ? money(amount)
      : operation === "micros"
        ? moneyOrZero(fromMoneyMicros(amount))
        : operation === "null"
          ? moneyOrZero(null)
          : operation === "undefined"
            ? moneyOrZero(undefined)
            : undefined;
  if (value === undefined) throw new Error(`Unknown money input: ${input}`);
  return [
    BigInt(value.toFixed(6).replace(".", "")).toString(),
    value.toFixed(2),
    BigInt(money(toNumber(value)).toFixed(6).replace(".", "")).toString(),
  ].join("|");
}

function observeCandles(input: string): string {
  const candles: Candle[] =
    input === "-"
      ? []
      : input.split(";").map((row) => {
          const [ts, o, h, l, c, v] = row.split(":");
          return {
            exchange: "fixture",
            symbol: "BTC/USDT",
            timeframe: "1m",
            timestamp: new Date(Number(ts)),
            open: fromMicros(BigInt(o)),
            high: fromMicros(BigInt(h)),
            low: fromMicros(BigInt(l)),
            close: fromMicros(BigInt(c)),
            volume: fromMicros(BigInt(v)),
          };
        });
  const { is, oos } = splitCandlesByOos(candles, 50);
  const closes: string[] = [];
  for (const candle of [...is, ...oos]) {
    try {
      closes.push(toMicros(candle.close).toString());
    } catch (error) {
      if (error instanceof RangeError) return candleOverflow;
      throw error;
    }
  }
  return [
    closes.length,
    closes.length === 0,
    closes.at(-1) ?? "-",
    closes.join(","),
  ].join("|");
}

function observeRisk(input: string): string {
  const [
    capital,
    peak,
    dayStart,
    pnl,
    position,
    notional,
    minOrderable,
    leverage,
    live,
    dailyCount,
    symbol,
    product,
    windowCount,
    gross,
    fees,
    floor,
    maxPosition,
    maxNotional,
    maxDrawdown,
    maxDailyLoss,
    liveEnabled,
    maxDailyCount,
    symbols,
    products,
    maxLeverage,
    maxWindowCount,
    maxFeeShare,
  ] = input.split(",");
  const capitalDecimal = fromMoneyMicros(capital);
  const peakCapitalDecimal = fromMoneyMicros(peak);
  const startOfDayCapitalDecimal = fromMoneyMicros(dayStart);
  const dailyRealizedPnlDecimal = fromMoneyMicros(pnl);
  const guard = makeRiskGuard({
    minCapital: toNumber(fromMoneyMicros(floor)),
    maxPositionSizePct: Number(maxPosition),
    maxNotionalPct: Number(maxNotional),
    maxDrawdownPct: Number(maxDrawdown),
    maxDailyLossPct: Number(maxDailyLoss),
    liveTradingEnabled: liveEnabled === "1",
    maxTradesPerDay: Number(maxDailyCount),
    allowedSymbols: symbols === "-" ? undefined : symbols.split("+"),
    allowedProductTypes: products === "-" ? undefined : products.split("+"),
    maxLeverage: maxLeverage === "-" ? undefined : Number(maxLeverage),
    maxTradesPerWindow: Number(maxWindowCount),
    maxWindowFeeShareBp: Number(maxFeeShare),
  });
  const result = Effect.runSync(
    Effect.result(
      guard.check({
        capital: toNumber(capitalDecimal),
        peakCapital: toNumber(peakCapitalDecimal),
        startOfDayCapital: toNumber(startOfDayCapitalDecimal),
        dailyRealizedPnl: toNumber(dailyRealizedPnlDecimal),
        capitalDecimal,
        peakCapitalDecimal,
        startOfDayCapitalDecimal,
        dailyRealizedPnlDecimal,
        positionValue: toNumber(fromMoneyMicros(position)),
        notionalValue: toNumber(fromMoneyMicros(notional)),
        minOrderableNotional: toNumber(fromMoneyMicros(minOrderable)),
        leverage: leverage === "-" ? undefined : Number(leverage),
        isLive: live === "1",
        tradesTodayCount: Number(dailyCount),
        symbol,
        side: "buy",
        productType: product === "-" ? undefined : product,
        tradesInWindowCount: Number(windowCount),
        windowGrossPnl: toNumber(fromMoneyMicros(gross)),
        windowFeesPaid: toNumber(fromMoneyMicros(fees)),
      }),
    ),
  );
  if (Result.isSuccess(result)) return "allow||";
  const { _tag, reason, violations } = result.failure;
  if (_tag !== "RiskError" || reason !== "pre-trade risk check failed") {
    throw new Error(`Unexpected risk error: ${JSON.stringify(result.failure)}`);
  }
  return `deny|${violations.join(";")}|`;
}

export const observe: Record<Domain, (input: string) => string> = {
  money: observeMoney,
  candles: observeCandles,
  risk: observeRisk,
};

async function check() {
  let failures = 0;
  for (const domain of domains) {
    const [columns, ...rows] = (
      await Bun.file(new URL(`${domain}.tsv`, fixtures)).text()
    )
      .trimEnd()
      .split("\n");
    if (columns !== header || rows.length === 0)
      throw new Error(`Invalid ${domain} fixture header or no rows`);
    const ids = new Set<string>();
    let passed = 0;
    let matched = 0;
    for (const row of rows) {
      const [id, input, expected, rustExpected, parity, extra] =
        row.split("\t");
      if (
        !id ||
        ids.has(id) ||
        !input ||
        !expected ||
        !rustExpected ||
        extra !== undefined ||
        !(expected === rustExpected
          ? parity === "match"
          : /^diverge:[\w+-]+$/.test(parity ?? ""))
      ) {
        throw new Error(`Invalid ${domain} fixture row: ${row}`);
      }
      ids.add(id);
      const actual = observe[domain](input);
      if (actual !== expected) {
        console.error(
          `TS ${domain}/${id}: expected ${expected}, got ${actual}`,
        );
        failures++;
      } else {
        passed++;
      }
      if (parity === "match") matched++;
    }
    console.log(
      `TS ${domain}: ${passed}/${rows.length} passed, ${matched} match, ${rows.length - matched} diverge`,
    );
  }
  if (failures > 0) process.exitCode = 1;
}

if (import.meta.main) await check();
