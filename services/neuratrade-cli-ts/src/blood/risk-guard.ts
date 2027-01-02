import { getBloodBridge, type BloodRiskViolation } from "./bridge.js";
import type { RiskContext, RiskLimits } from "../risk/guards.js";
import type { Money } from "../utils/money.js";

export { BloodBridgeError } from "./bridge.js";
export type { BloodRiskViolation } from "./bridge.js";

function exactInput(value: number, decimal?: Money): string {
  return decimal?.toString() ?? String(value);
}

function optionalNumber(value: number | undefined): number | null {
  return value ?? null;
}

function optionalString(value: string | undefined): string | null {
  return value ?? null;
}

function optionalStrings(
  value: readonly string[] | undefined,
): string[] | null {
  return value === undefined ? null : [...value];
}

/**
 * Evaluate the pre-trade risk decision through the authoritative Blood native
 * implementation. Monetary percent-boundary inputs are transported as exact
 * decimal strings; ordinary f64 rule inputs keep the legacy JavaScript numeric
 * semantics. Returned violations are internally tagged per-kind decision facts
 * with no sentinel payload fields, not formatted user-facing messages.
 */
export function evaluateRiskThroughBlood(
  limits: RiskLimits,
  context: RiskContext,
): readonly BloodRiskViolation[] {
  const request = {
    limits: {
      live_trading_enabled: limits.liveTradingEnabled,
      max_position_size_pct: limits.maxPositionSizePct,
      max_daily_loss_pct: limits.maxDailyLossPct,
      max_drawdown_pct: limits.maxDrawdownPct,
      min_capital: limits.minCapital,
      max_trades_per_day: limits.maxTradesPerDay,
      max_notional_pct: optionalNumber(limits.maxNotionalPct),
      max_trades_per_window: optionalNumber(limits.maxTradesPerWindow),
      max_window_fee_share_bp: optionalNumber(limits.maxWindowFeeShareBp),
      max_leverage: optionalNumber(limits.maxLeverage),
      allowed_symbols: optionalStrings(limits.allowedSymbols),
      allowed_product_types: optionalStrings(limits.allowedProductTypes),
      max_daily_loss_pct_exact: String(limits.maxDailyLossPct),
      max_drawdown_pct_exact: String(limits.maxDrawdownPct),
    },
    context: {
      is_live: context.isLive,
      capital: context.capital,
      peak_capital: context.peakCapital,
      trades_in_window_count: optionalNumber(context.tradesInWindowCount),
      window_gross_pnl: optionalNumber(context.windowGrossPnl),
      window_fees_paid: optionalNumber(context.windowFeesPaid),
      start_of_day_capital: context.startOfDayCapital,
      daily_realized_pnl: context.dailyRealizedPnl,
      capital_exact: exactInput(context.capital, context.capitalDecimal),
      peak_capital_exact: exactInput(
        context.peakCapital,
        context.peakCapitalDecimal,
      ),
      start_of_day_capital_exact: exactInput(
        context.startOfDayCapital,
        context.startOfDayCapitalDecimal,
      ),
      daily_realized_pnl_exact: exactInput(
        context.dailyRealizedPnl,
        context.dailyRealizedPnlDecimal,
      ),
      trades_today_count: context.tradesTodayCount,
      position_value: context.positionValue,
      notional_value: optionalNumber(context.notionalValue),
      symbol: context.symbol,
      leverage: optionalNumber(context.leverage),
      product_type: optionalString(context.productType),
      min_orderable_notional: optionalNumber(context.minOrderableNotional),
    },
  };
  const input = new TextEncoder().encode(JSON.stringify(request));
  return getBloodBridge().evaluateRiskViolations(input);
}
