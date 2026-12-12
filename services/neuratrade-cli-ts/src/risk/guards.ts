import { Context, Effect, Layer } from "effect";
import { Decimal, type Money } from "../utils/money.js";

/**
 * Error raised when a pre-trade risk guard blocks an order.
 */
export class RiskError {
  readonly _tag = "RiskError" as const;
  constructor(
    readonly reason: string,
    readonly violations: readonly string[],
  ) {}
}

/**
 * Hard risk limits for the deterministic scalping engine.
 *
 * All percentages are expressed as whole numbers (e.g. 5 means 5%).
 */
export interface RiskLimits {
  readonly liveTradingEnabled: boolean;
  readonly maxPositionSizePct: number;
  readonly maxDailyLossPct: number;
  readonly maxDrawdownPct: number;
  readonly minCapital: number;
  readonly maxTradesPerDay: number;
  /** Maximum order notional as a percentage of capital, independent of leverage. */
  readonly maxNotionalPct?: number;
  /** Halt a symbol past this many fills in the rolling window (e.g. 25/hour). */
  readonly maxTradesPerWindow?: number;
  /** Halt when window fees exceed this share (bp) of |gross|+fees. */
  readonly maxWindowFeeShareBp?: number;
  readonly maxLeverage?: number;
  readonly allowedSymbols?: readonly string[];
  readonly allowedProductTypes?: readonly string[];
}

/**
 * Trading context supplied to the pre-trade risk check.
 */
export interface RiskContext {
  readonly isLive: boolean;
  readonly capital: number;
  readonly peakCapital: number;
  /** Fills in the rolling throughput window (undefined = gate off). */
  readonly tradesInWindowCount?: number;
  /** Signed window PnL before fees; pairs with windowFeesPaid. */
  readonly windowGrossPnl?: number;
  /** Total fees paid in the window (same currency as gross). */
  readonly windowFeesPaid?: number;
  readonly startOfDayCapital: number;
  readonly dailyRealizedPnl: number;
  /**
   * Exact Decimal forms of the monetary inputs above. When supplied (the
   * flow/grid engines pass Decimal ledger values), the percent limits are
   * compared in Decimal BEFORE any division, so the inclusive daily-loss
   * boundary is exact: -2.26 against 113 trips 2% (float division yields
   * 1.9999999999999998 and silently passed). Number-only contexts fall back
   * to `new Decimal(String(value))`, which is still exact for the decimal
   * values JS prints. (PR #490 re-review finding 13.)
   */
  readonly capitalDecimal?: Money;
  readonly peakCapitalDecimal?: Money;
  readonly startOfDayCapitalDecimal?: Money;
  readonly dailyRealizedPnlDecimal?: Money;
  readonly tradesTodayCount: number;
  readonly positionValue: number;
  /** Gross order notional; unlike positionValue, this is not margin-adjusted. */
  readonly notionalValue?: number;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly leverage?: number;
  readonly productType?: string;
  /** Minimum orderable notional for the symbol (max(minTradeUSDT,
   *  minQty * price) from the exchange contract specs). When set, the guard
   *  also blocks when that floor cannot fit the position cap even at the
   *  requested leverage — a clean local RISK BLOCKED instead of an exchange
   *  rejection of an unorderable order. */
  readonly minOrderableNotional?: number;
}

/**
 * Port for pre-trade risk checks.
 */
export interface RiskGuardService {
  readonly check: (
    context: RiskContext,
  ) => Effect.Effect<void, RiskError, never>;
}

export const RiskGuard = Context.Service<RiskGuardService>("RiskGuard");

/**
 * Conservative defaults for live trading; permissive defaults for paper trading.
 */
export function defaultRiskLimits(isLive: boolean): RiskLimits {
  if (isLive) {
    return {
      liveTradingEnabled: true,
      maxPositionSizePct: 10,
      maxDailyLossPct: 2,
      maxDrawdownPct: 5,
      minCapital: 100,
      maxTradesPerDay: 10,
      maxLeverage: 10,
      maxNotionalPct: 100,
      allowedProductTypes: ["USDT-FUTURES"],
    };
  }

  return {
    liveTradingEnabled: false,
    maxPositionSizePct: Number.MAX_SAFE_INTEGER,
    maxDailyLossPct: 100,
    maxDrawdownPct: 100,
    minCapital: 0,
    maxTradesPerDay: Number.MAX_SAFE_INTEGER,
  };
}

/** Exact Decimal for a guard input: the supplied Decimal, else the number's
 *  shortest decimal string (never its binary float expansion). */
function decimalOf(value: number, decimal?: Money): Decimal {
  return decimal ?? new Decimal(String(value));
}

/**
 * Build a risk guard from explicit limits.
 */
function basicRiskViolations(
  context: RiskContext,
  limits: RiskLimits,
): string[] {
  const violations: string[] = [];
  if (context.isLive && !limits.liveTradingEnabled) {
    violations.push("live trading is disabled");
  }
  if (context.capital < limits.minCapital) {
    violations.push(
      `capital ${context.capital.toFixed(2)} is below minimum ${limits.minCapital}`,
    );
  }
  // Percent limits are compared in Decimal BEFORE division (cross-multiplied):
  // float (-2.26/113)*100 = 1.9999999999999998 misses the inclusive 2% trip.
  const peakDec = decimalOf(context.peakCapital, context.peakCapitalDecimal);
  const capitalDec = decimalOf(context.capital, context.capitalDecimal);
  if (peakDec.greaterThan(0)) {
    const drawdownAmount = peakDec.minus(capitalDec);
    if (
      drawdownAmount
        .times(100)
        .greaterThan(new Decimal(String(limits.maxDrawdownPct)).times(peakDec))
    ) {
      const drawdownPct = drawdownAmount.div(peakDec).times(100);
      violations.push(
        `drawdown ${drawdownPct.toFixed(2)}% exceeds max ${limits.maxDrawdownPct}%`,
      );
    }
  }
  const startOfDayDec = decimalOf(
    context.startOfDayCapital,
    context.startOfDayCapitalDecimal,
  );
  if (startOfDayDec.lessThanOrEqualTo(0)) {
    violations.push(
      `start-of-day capital ${context.startOfDayCapital.toFixed(2)} is not positive`,
    );
  } else {
    const dailyDec = decimalOf(
      context.dailyRealizedPnl,
      context.dailyRealizedPnlDecimal,
    );
    // `>=` cross-multiplied in Decimal, matching the circuit breaker's latch
    // boundary: a day already at exactly the limit is a halted day, not a
    // licence for one more entry (PR #490 finding 1; exact arithmetic per
    // re-review finding 13 — 2.25 stays eligible, 2.26/2.27 trip vs 113).
    // Zero-limit policy (shared with the breaker): only an actual negative
    // realized PnL can violate. At limit 0 a clean account (0) passes; any
    // negative loss at limit 0 violates.
    if (
      dailyDec.lessThan(0) &&
      dailyDec
        .negated()
        .times(100)
        .greaterThanOrEqualTo(
          new Decimal(String(limits.maxDailyLossPct)).times(startOfDayDec),
        )
    ) {
      const dailyLossPct = dailyDec.negated().div(startOfDayDec).times(100);
      violations.push(
        `daily loss ${dailyLossPct.toFixed(2)}% reaches or exceeds max ${limits.maxDailyLossPct}%`,
      );
    }
  }
  if (context.tradesTodayCount >= limits.maxTradesPerDay) {
    violations.push(
      `trades today ${context.tradesTodayCount} meets or exceeds max ${limits.maxTradesPerDay}`,
    );
  }
  return violations;
}

function positionRiskViolations(
  context: RiskContext,
  limits: RiskLimits,
): string[] {
  const violations: string[] = [];
  const positionLeverage = Math.max(1, context.leverage ?? 1);
  const positionSizePct =
    context.capital > 0
      ? (context.positionValue / positionLeverage / context.capital) * 100
      : 0;
  if (positionSizePct > limits.maxPositionSizePct) {
    violations.push(
      `position size ${positionSizePct.toFixed(2)}% exceeds max ${limits.maxPositionSizePct}%`,
    );
  }
  if (
    limits.maxNotionalPct !== undefined &&
    context.notionalValue !== undefined &&
    context.capital > 0
  ) {
    const notionalPct = (context.notionalValue / context.capital) * 100;
    if (notionalPct > limits.maxNotionalPct) {
      violations.push(
        `notional size ${notionalPct.toFixed(2)}% exceeds max ${limits.maxNotionalPct}%`,
      );
    }
  }
  if (
    context.minOrderableNotional !== undefined &&
    context.minOrderableNotional > 0 &&
    context.capital > 0
  ) {
    const minOrderablePct =
      (context.minOrderableNotional / positionLeverage / context.capital) * 100;
    if (minOrderablePct > limits.maxPositionSizePct) {
      violations.push(
        `minimum orderable position ${minOrderablePct.toFixed(2)}% exceeds max ${limits.maxPositionSizePct}%`,
      );
    }
  }
  return violations;
}

/**
 * Revenge-spiral breaker (P2): per-symbol rolling-window halt.
 * Mirrors nt-risk `throughput_violations`: count cap first, then fee-drag
 * share = fees*10000/(|gross|+fees). Gate is off when limits are unset.
 */
function throughputRiskViolations(
  context: RiskContext,
  limits: RiskLimits,
): string[] {
  const violations: string[] = [];
  const windowTrades = context.tradesInWindowCount;
  if (
    limits.maxTradesPerWindow !== undefined &&
    windowTrades !== undefined &&
    windowTrades > limits.maxTradesPerWindow
  ) {
    violations.push(
      `throughput ${windowTrades} trades exceeds max ${limits.maxTradesPerWindow} per window`,
    );
  }
  const gross = context.windowGrossPnl;
  const fees = context.windowFeesPaid;
  if (
    limits.maxWindowFeeShareBp !== undefined &&
    gross !== undefined &&
    fees !== undefined
  ) {
    const activity = Math.abs(gross) + fees;
    // Zero-activity windows bypass the fee-share gate by design: there were
    // no fills, hence no drag to compare. Any activity > 0 makes the ratio a
    // well-defined mixed fraction; an inflated share from float noise still
    // fails closed via the `>` comparison below.
    if (activity > 0) {
      const shareBp = Math.floor((fees * 10_000) / activity);
      if (shareBp > limits.maxWindowFeeShareBp) {
        violations.push(
          `fee share ${shareBp}bp exceeds max ${limits.maxWindowFeeShareBp}bp`,
        );
      }
    }
  }
  return violations;
}

function allowlistRiskViolations(
  context: RiskContext,
  limits: RiskLimits,
): string[] {
  const violations: string[] = [];
  if (
    limits.allowedSymbols &&
    limits.allowedSymbols.length > 0 &&
    !limits.allowedSymbols.includes(context.symbol)
  ) {
    violations.push(`symbol ${context.symbol} is not in the allowed list`);
  }
  if (limits.allowedProductTypes && limits.allowedProductTypes.length > 0) {
    if (context.productType === undefined) {
      violations.push("product type unknown is not allowed");
    } else if (!limits.allowedProductTypes.includes(context.productType)) {
      violations.push(`product type ${context.productType} is not allowed`);
    }
  }
  if (
    limits.maxLeverage !== undefined &&
    context.leverage !== undefined &&
    context.leverage > limits.maxLeverage
  ) {
    violations.push(
      `leverage ${context.leverage}x exceeds max ${limits.maxLeverage}x`,
    );
  }
  return violations;
}
export function makeRiskGuard(limits: RiskLimits): RiskGuardService {
  return {
    check: (context) =>
      Effect.gen(function* () {
        const violations = [
          ...basicRiskViolations(context, limits),
          ...positionRiskViolations(context, limits),
          ...throughputRiskViolations(context, limits),
          ...allowlistRiskViolations(context, limits),
        ];
        if (violations.length > 0) {
          return yield* Effect.fail(
            new RiskError("pre-trade risk check failed", violations),
          );
        }
      }),
  };
}

/**
 * Build a RiskGuard layer using mode-aware defaults and optional overrides.
 */
export function RiskGuardLive(
  isLive: boolean,
  overrides?: Partial<RiskLimits>,
): Layer.Layer<RiskGuardService> {
  const limits = { ...defaultRiskLimits(isLive), ...overrides };
  return Layer.succeed(RiskGuard, makeRiskGuard(limits));
}
