import { Context, Effect } from "effect";
import type { MarketDataGatewayService } from "../market-data/gateway.js";
import type { Balance, OrderFill, OrderRequest, Position } from "./types.js";

/**
 * Structured outcome of an order-placement failure (review 6313160180 #1):
 * `"definite-pre-submission"` proves no order reached the venue (adapter
 * guard denial before signing, or a venue rejection of the submission
 * itself). Every other placement failure — transport errors, post-ack
 * status-lookup failures, unconfirmed fills — carries NO kind and stays
 * ambiguous: callers must never infer definiteness from error text.
 */
export type ExchangeRejectionKind = "definite-pre-submission";

/**
 * Error raised when an exchange operation fails.
 */
export class ExchangeError {
  readonly _tag = "ExchangeError" as const;
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
    readonly rejectionKind?: ExchangeRejectionKind,
  ) {}
}

/** Build an {@link ExchangeError} that proves the order never executed. */
export function definitePreSubmissionRejection(
  reason: string,
  cause?: unknown,
): ExchangeError {
  return new ExchangeError(reason, cause, "definite-pre-submission");
}

/**
 * Port for placing orders and querying balances on an exchange.
 *
 * Implementations may be simulated (paper trading) or live (real money).
 */
export interface ExchangeAdapterService {
  readonly placeOrder: (
    request: OrderRequest,
  ) => Effect.Effect<OrderFill, ExchangeError, MarketDataGatewayService>;

  readonly getBalance: (
    asset: string,
  ) => Effect.Effect<Balance, ExchangeError, MarketDataGatewayService>;

  readonly getPosition: (
    symbol: string,
  ) => Effect.Effect<Position | null, ExchangeError, MarketDataGatewayService>;

  readonly closePosition: (
    symbol: string,
  ) => Effect.Effect<OrderFill | null, ExchangeError, MarketDataGatewayService>;
}

export const ExchangeAdapter =
  Context.Service<ExchangeAdapterService>("ExchangeAdapter");
