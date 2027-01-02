/**
 * Public pre-trade risk guard types and Effect service adapter.
 *
 * Blood is authoritative for the guard decision logic. This module preserves
 * the service contract, mode defaults, and JavaScript/Decimal.js presentation
 * formatting while `src/blood/risk-guard.ts` marshals exact decimal inputs to
 * the native implementation. Bridge load/ABI/trap failures are raised as
 * a typed `BloodBridgeError` failure, distinct from ordinary `RiskError` denials,
 * and never converted into approval.
 */
import { Context, Effect, Layer } from "effect";
import { Decimal, type Money } from "../utils/money.js";
import {
  BloodBridgeError,
  evaluateRiskThroughBlood,
  type BloodRiskViolation,
} from "../blood/risk-guard.js";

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

export type RiskGuardFailure = RiskError | BloodBridgeError;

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
  ) => Effect.Effect<void, RiskGuardFailure, never>;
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

function exactPercentage(numerator: string, denominator: string): string {
  return new Decimal(numerator)
    .div(new Decimal(denominator))
    .times(100)
    .toFixed(2);
}

function unknownViolationMessage(violation: never): string {
  void violation;
  return "risk rule violated";
}

function formatBloodViolation(violation: BloodRiskViolation): string {
  switch (violation.kind) {
    case "live_disabled":
      return "live trading is disabled";
    case "capital_below_min":
      return `capital ${violation.value.toFixed(2)} is below minimum ${violation.limit}`;
    case "drawdown_exceeds_max":
      return `drawdown ${exactPercentage(violation.numerator, violation.denominator)}% exceeds max ${violation.limit}%`;
    case "start_of_day_not_positive":
      return `start-of-day capital ${violation.value.toFixed(2)} is not positive`;
    case "daily_loss_exceeds_max":
      return `daily loss ${exactPercentage(violation.numerator, violation.denominator)}% reaches or exceeds max ${violation.limit}%`;
    case "trades_today_exceeds_max":
      return `trades today ${violation.value} meets or exceeds max ${violation.limit}`;
    case "position_size_exceeds_max":
      return `position size ${violation.value.toFixed(2)}% exceeds max ${violation.limit}%`;
    case "notional_size_exceeds_max":
      return `notional size ${violation.value.toFixed(2)}% exceeds max ${violation.limit}%`;
    case "minimum_orderable_exceeds_max":
      return `minimum orderable position ${violation.value.toFixed(2)}% exceeds max ${violation.limit}%`;
    case "throughput_trades_exceeds_max":
      return `throughput ${violation.value} trades exceeds max ${violation.limit} per window`;
    case "fee_share_exceeds_max":
      return `fee share ${violation.value}bp exceeds max ${violation.limit}bp`;
    case "symbol_not_allowed":
      return `symbol ${violation.symbol} is not in the allowed list`;
    case "product_type_unknown":
      return "product type unknown is not allowed";
    case "product_type_not_allowed":
      return `product type ${violation.product_type} is not allowed`;
    case "leverage_exceeds_max":
      return `leverage ${violation.value}x exceeds max ${violation.limit}x`;
    case "arithmetic_failed":
      return "risk arithmetic failed";
    default:
      return unknownViolationMessage(violation);
  }
}

export function makeRiskGuard(limits: RiskLimits): RiskGuardService {
  return {
    check: (context) =>
      Effect.gen(function* () {
        let riskViolations: readonly BloodRiskViolation[];
        try {
          riskViolations = evaluateRiskThroughBlood(limits, context);
        } catch (error) {
          if (error instanceof BloodBridgeError) {
            return yield* Effect.fail(error);
          }
          throw error;
        }
        const violations = riskViolations.map(formatBloodViolation);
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
