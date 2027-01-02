import { Context, Effect, Layer, Schedule } from "effect";
import * as S from "effect/Schema";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { Decimal, money, toNumber, type Money } from "../utils/money.js";
import type {
  FlowTradeRecord,
  GridPaperState,
  GridPaperTrade,
  LadderPaperTrade,
  LadderPaperRungState,
  LadderPaperState,
  LadderPaperPortfolioMember,
  LadderPaperPortfolioSummary,
  PaperPosition,
  PaperTrade,
} from "./types.js";
import type { FlowTradeState } from "../scalping/flow-trade.js";

/**
 * Capital-pool key normalization (review 6299861620 finding 1): paper spot
 * and futures both load `paper_portfolio.id = 1` and write `paper_trades`,
 * so they share ONE daily baseline/PnL pool. The legacy "futures" key is
 * an alias of "paper". Undefined stays undefined (legacy aggregate reads).
 */
function normalizeCapitalPool(pool?: string): string | undefined {
  if (pool === undefined) return undefined;
  return pool === "futures" ? "paper" : pool;
}

/** Per-account Flow pool key (review 6312368739 #13): a flow run's cash
 *  lives in `flow_trade_state` keyed by (exchange, symbol), so its day
 *  anchor, realized PnL and trade count must scope to that SAME account
 *  — two flow runs sharing one database must never share an opening
 *  balance or ledger total. Bare "flow" stays the legacy aggregate.
 *
 *  Components are percent-encoded separately (review 6312860851 #12):
 *  an exchange like `bybit:futures` or a symbol like `BTC/USDT:USDT`
 *  must round-trip through the key — a raw join is ambiguous the moment
 *  either component contains the separator. */
export function flowPoolKey(exchange: string, symbol: string): string {
  return `flow:${encodeURIComponent(exchange)}:${encodeURIComponent(symbol)}`;
}

function flowPoolAccount(
  pool: string,
): { readonly exchange: string; readonly symbol: string } | undefined {
  if (!pool.startsWith("flow:")) return undefined;
  const rest = pool.slice("flow:".length);
  const sep = rest.indexOf(":");
  // Malformed per-account keys are REJECTED (review 6313160180 #7):
  // every producer uses flowPoolKey (percent-encoded), so a key that
  // does not decode exactly is a bug — never a raw account name, and
  // never a fall-through to the whole-ledger aggregate. The exact
  // bare "flow" key above stays the intentional aggregate. Extra RAW
  // ":" separators are rejected too (review 6313499252 #7): the first
  // separator splits exchange from symbol, so a second raw colon
  // means an unencoded component (e.g. "flow:bybit:futures:BTC/USDT:
  // USDT" would otherwise decode symbol "futures:BTC/USDT:USDT").
  // Percent-encoded colons (%3A) carry no raw separator and stay valid.
  if (
    sep <= 0 ||
    sep === rest.length - 1 ||
    rest.indexOf(":", sep + 1) !== -1
  ) {
    throw new Error(`malformed flow pool key: ${pool}`);
  }
  const rawExchange = rest.slice(0, sep);
  const rawSymbol = rest.slice(sep + 1);
  try {
    return {
      exchange: decodeURIComponent(rawExchange),
      symbol: decodeURIComponent(rawSymbol),
    };
  } catch {
    throw new Error(`malformed flow pool key: ${pool}`);
  }
}

/** Ledger table each named pool books its closes into (literal whitelist). */
function capitalPoolTradeTable(pool: string): string {
  switch (pool) {
    case "paper":
      return "paper_trades";
    case "grid":
      return "grid_paper_trades";
    case "flow":
      return "flow_trades";
    case "ladder":
      return "ladder_paper_trades";
    default:
      if (pool.startsWith("flow:")) return "flow_trades";
      // Per-watchlist ladder pools (review 6309770193 #1): "ladder-wl:<id>"
      // and single-partition "ladder:<exchange>:<symbol>:<timeframe>" both
      // book into the ladder ledger; membership filtering happens in the
      // PnL/count reads below.
      if (pool.startsWith("ladder:") || pool.startsWith("ladder-wl:")) {
        return "ladder_paper_trades";
      }
      // Unknown pool keys read the shared signal ledger rather than every
      // ledger (fail toward the account every caller actually transforms).
      return "paper_trades";
  }
}

interface LadderPoolMember {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
}

/**
 * Parse the member set encoded in a per-watchlist ladder pool key
 * (review 6309770193 #1). Two key shapes exist:
 *  - "ladder-wl:<portfolioId>" where portfolioId is
 *    "ladder:<exchange>:<timeframe>:<capital>:<key,key,...>" and each key
 *    is "<exchange>:<symbol>:<timeframe>" (the CLI's ladderPortfolioId).
 *  - "ladder:<exchange>:<symbol>:<timeframe>" (single-partition runs; the
 *    symbol itself may contain ":", so exchange is the first segment and
 *    timeframe the last).
 * The legacy bare "ladder" pool returns undefined (every ladder trade).
 */
function ladderPoolMembers(pool: string): LadderPoolMember[] | undefined {
  const parseKey = (key: string): LadderPoolMember | undefined => {
    const first = key.indexOf(":");
    const last = key.lastIndexOf(":");
    if (first <= 0 || last <= first) return undefined;
    return {
      exchange: key.slice(0, first),
      symbol: key.slice(first + 1, last),
      timeframe: key.slice(last + 1),
    };
  };
  if (pool.startsWith("ladder-wl:")) {
    const portfolioId = pool.slice("ladder-wl:".length);
    const parts = portfolioId.split(":");
    // "ladder", exchange, timeframe, capital, then the comma-joined keys
    // (which themselves contain ":"). Re-join everything after the 4th
    // segment, then split members on ",".
    const keysText = parts.slice(4).join(":");
    const members = keysText
      .split(",")
      .map((key) => parseKey(key.trim()))
      .filter((m): m is LadderPoolMember => m !== undefined);
    return members.length > 0 ? members : undefined;
  }
  if (pool.startsWith("ladder:")) {
    const member = parseKey(pool.slice("ladder:".length));
    return member === undefined ? undefined : [member];
  }
  return undefined;
}

interface LadderMemberFilter {
  readonly clause: string;
  readonly params: readonly string[];
}

/**
 * SQL fragment + bind params restricting a ladder ledger read to ONE
 * booking pool (review 6310298142 #5/#9).
 *
 * Exact scope (#5): a trade counts for the pool that BOOKED it
 * (`booking_pool = pool`), so a BTC close booked by a BTC-only
 * watchlist never moves a BTC+ETH watchlist's PnL/count. Rows written
 * before the booking-pool column existed (NULL/'' backfill) and rows
 * booked under the legacy bare "ladder" pool keep the member-triple
 * membership test.
 *
 * Scalable membership (#9): the member set is matched through ONE
 * `json_each` EXISTS against a unit-separator-joined composite key —
 * expression depth stays O(1) regardless of watchlist size instead of
 * one nested OR term per member (which hit SQLITE_MAX_EXPR_DEPTH at
 * 997 members).
 */
function ladderMemberFilter(
  pool: string,
  members: readonly LadderPoolMember[],
): LadderMemberFilter {
  const memberJson = JSON.stringify(
    members.map((m) => `${m.exchange}\u001f${m.symbol}\u001f${m.timeframe}`),
  );
  return {
    clause:
      "(booking_pool = ? OR ((booking_pool IS NULL OR booking_pool = '' OR booking_pool = 'ladder') AND EXISTS (SELECT 1 FROM json_each(?) AS je WHERE je.value = ladder_paper_trades.exchange || char(31) || ladder_paper_trades.symbol || char(31) || ladder_paper_trades.timeframe)))",
    params: [pool, memberJson],
  };
}

/** Persisted JSON shape of a ladder rung (mirrors LadderPaperRungState). */
interface LadderRungJson {
  readonly rungIndex: number;
  readonly side: "long" | "short";
  readonly level: number;
  readonly step: number;
  readonly filled: boolean;
  readonly entryPrice: number;
  readonly entryBar: number;
  readonly entryTimestamp: number;
  readonly filledQty?: number;
  /** Exact confirmed quantity as Decimal text (review 6316236166):
   *  persisted verbatim so a checkpoint reload never rounds it
   *  through the numeric `filledQty` above. */
  readonly filledQtyExact?: string;
  /** Remaining venue quantity after confirmed partial exit(s), exact
   *  Decimal text, separate from the original held quantity above
   *  (review 6317119584 #1). */
  readonly remainingQtyExact?: string;
  /** Cumulative confirmed partial-exit quantity, exact Decimal text. */
  readonly partialExitQtyExact?: string;
  /** Cumulative partial-exit PnL component (entry fee excluded). */
  readonly partialExitComponentExact?: string;
  /** Cumulative partial-exit fees, exact Decimal text. */
  readonly partialExitFeeExact?: string;
  /** Outstanding partial-close venue order + cumulative snapshot
   *  (review 6319523445 #2), exact Decimal text. */
  readonly partialCloseOrderId?: string;
  readonly partialCloseOrderQtyExact?: string;
  readonly partialCloseOrderNotionalExact?: string;
  readonly partialCloseOrderFeeExact?: string;
  /** Triggering candle timestamp (ms) of that order (review
   *  6319523445 #2), persisted for the standalone synthetic close. */
  readonly partialCloseTriggerTimestamp?: number;
  /** Original exit reason + pause eligibility of that order (review
   *  6322651496 #2), persisted for completion booking after restart. */
  readonly partialCloseReason?: "target" | "stop" | "liquidation" | "max_hold";
  readonly partialClosePauseEligible?: boolean;
  readonly entryFillSource?: "live";
  readonly entryOrderId?: string;
  /** Confirmed venue fee, persisted as a decimal string. */
  readonly entryFee?: string;
  /** Venue bracket not yet confirmed for this retained fill. */
  readonly bracketPending?: boolean;
  /** Exact TP/SL prices first submitted with the venue bracket
   *  (review 6311517190 #2): persisted at the first attempt so a
   *  restart retry resends the SAME prices, never recomputed ones. */
  readonly bracketTakeProfit?: number;
  readonly bracketStopLoss?: number;
  /** Entry-time position fraction (review 6312080197 #1). */
  readonly positionFraction?: number;
}

/**
 * Persisted JSON shape of the incremental ladder paper state. Monetary fields
 * are persisted as decimal strings so precision survives the JSON round-trip.
 */
interface LadderStateJson {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly initialCapital: number;
  readonly capital: string;
  readonly peakCapital: string;
  readonly totalWins: number;
  readonly totalLosses: number;
  readonly longRungs: readonly LadderRungJson[];
  readonly shortRungs: readonly LadderRungJson[];
  readonly longBase: number;
  readonly shortBase: number;
  readonly paused: number;
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly rungs: number;
  readonly targetRatio: number;
  readonly onlyWithTrend: boolean;
  readonly chopGateAdxThreshold: number;
  readonly maxHoldBars: number;
  readonly stopRatio?: number;
  readonly conservativeIntrabar?: boolean;
  readonly lastTimestamp: string | null;
  readonly updatedAt: string;
  /** Reseed generation (review 6312080197 #8); absent on legacy rows. */
  readonly stateGeneration?: number;
  readonly generationStartedAt?: string;
  /** Monotonic checkpoint revision assigned per upsert (review
   *  6314892115 #5/#6); absent on legacy rows. */
  readonly checkpointRevision?: number;
  /** Exit-only restrictions for recovered candles (reviews 6312368739
   *  #7, 6312860851 #6): epoch-ms of EVERY candle whose confirmed closes
   *  were replayed while its cursor stayed pre-candle. Persisted so the
   *  restrictions survive an OHLCV failure in the same iteration (the
   *  recovery rows are already consumed); each is cleared only once its
   *  candle actually commits. */
  readonly exitOnlyCandles?: readonly number[];
  /** Candle timestamps whose carried pause bar a recovery replay
   *  already consumed (review 6315242773 #3); absent on legacy rows. */
  readonly pauseConsumedCandles?: readonly number[];
}

/** Normalize the persisted exit-only candle set: finite timestamps,
 *  sorted and deduplicated. Undefined when absent/empty. */
function mergeExitOnlyCandles(
  candles: readonly number[] | undefined,
): readonly number[] | undefined {
  const set = new Set<number>();
  for (const ts of candles ?? []) {
    if (Number.isFinite(ts)) set.add(ts);
  }
  return set.size === 0 ? undefined : [...set].sort((a, b) => a - b);
}

/**
 * Whether the stored row is a newer checkpoint than the incoming
 * recovery state (review 6314892115 #5): revision first (legacy rows
 * fall back to wall clock), and only when the incoming cursor has
 * not advanced past the stored one — a normal batch commit's
 * advanced cursor legitimately follows its own entry checkpoint.
 */
function ladderStoredRowIsNewerCheckpoint(
  stored: LadderStateJson,
  storedRevision: number,
  state: LadderPaperState,
): boolean {
  const incomingRevision = state.checkpointRevision ?? 0;
  const revisionNewer = storedRevision > incomingRevision;
  const legacyNewer =
    storedRevision === 0 &&
    incomingRevision === 0 &&
    new Date(stored.updatedAt).getTime() > state.updatedAt.getTime();
  if (!(revisionNewer || legacyNewer)) return false;
  const incomingCursor = state.lastTimestamp?.getTime() ?? -1;
  const storedCursorTs = stored.lastTimestamp
    ? new Date(stored.lastTimestamp).getTime()
    : -1;
  return incomingCursor <= storedCursorTs;
}

/** The later of two ladder cursors (null loses to any timestamp). */
function ladderLaterCursor(a: Date | null, b: Date | null): Date | null {
  if (b === null) return a;
  if (a === null || b.getTime() > a.getTime()) return b;
  return a;
}

/** Decoded generation fields of a persisted ladder state row. */
const LadderGenerationJsonSchema = S.Struct({
  stateGeneration: S.optional(S.Finite),
  generationStartedAt: S.optional(S.String),
});

/** Current reseed generation of one member (review 6312080197 #8). */
interface LadderMemberGeneration {
  readonly generation: number;
  readonly startedAt?: string;
}

export const GRID_LEDGER_WRITER_BUSY = "GRID_LEDGER_WRITER_BUSY" as const;
export type PaperTradingRepositoryErrorCode = typeof GRID_LEDGER_WRITER_BUSY;

/** Internal ownership conflict carried out of the writer-fence transaction. */
class GridLedgerWriterBusyError extends Error {
  readonly code = GRID_LEDGER_WRITER_BUSY;
  constructor(ledger: string) {
    super(`grid ledger writer already active for ${ledger}`);
    this.name = "GridLedgerWriterBusyError";
  }
}

function hasGridLedgerWriterBusyCause(err: Error, depth = 0): boolean {
  if (err instanceof GridLedgerWriterBusyError) return true;
  if (depth >= 4) return false;
  return (
    err.cause instanceof Error &&
    hasGridLedgerWriterBusyCause(err.cause, depth + 1)
  );
}

/** True when a repository failure is grid-writer lease contention. */
export function isGridLedgerWriterBusy(
  err: PaperTradingRepositoryError,
): boolean {
  return err.code === GRID_LEDGER_WRITER_BUSY;
}

/**
 * Error raised when paper-trading persistence fails.
 *
 * Extends `Error` so consumers (logs, `describeError`, promise rejections)
 * surface `reason` as `message` instead of the opaque "[object Object]" that
 * a plain tagged class produced. `_tag` is retained for Effect error-channel
 * discrimination. `code` is the machine-readable subcategory for failures a
 * caller is expected to handle differently (never parse `message`).
 */
export class PaperTradingRepositoryError extends Error {
  readonly _tag = "PaperTradingRepositoryError" as const;
  override readonly cause?: unknown;
  readonly code?: PaperTradingRepositoryErrorCode;
  constructor(
    readonly reason: string,
    cause?: unknown,
    code?: PaperTradingRepositoryErrorCode,
  ) {
    super(reason);
    this.name = "PaperTradingRepositoryError";
    this.cause = cause;
    this.code =
      code ??
      (cause instanceof Error && hasGridLedgerWriterBusyCause(cause)
        ? GRID_LEDGER_WRITER_BUSY
        : undefined);
  }
}

const SQLITE_BUSY_PATTERN = /database is locked|SQLITE_BUSY|busy/i;
const SQLITE_BUSY_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);

/**
 * Driver error shape as bun:sqlite actually attaches it to `cause`. Decoded
 * rather than probed so a reframed error still classifies as busy.
 */
const DriverCauseSchema = S.Struct({
  code: S.optional(S.String),
  message: S.optional(S.String),
});

type SqlValue = string | number | null;

function nullableString(value: string | undefined): string | null {
  return value ?? null;
}

function nullableDate(value: Date | null | undefined): string | null {
  return value?.toISOString() ?? null;
}

function nullableMoneyValues(value: Money | undefined): readonly SqlValue[] {
  if (!value) return [null, null];
  return [toNumber(value), value.toString()];
}

function isSqliteBusy(err: PaperTradingRepositoryError): boolean {
  if (SQLITE_BUSY_PATTERN.test(err.reason)) return true;
  // Classify structurally as well: a wrapped/reframed busy error may lose
  // the message text on `reason` but still carry the driver code on `cause`
  // (bun:sqlite sets e.g. `code: "SQLITE_BUSY"`). Retry those too.
  const cause = S.decodeUnknownOption(DriverCauseSchema)(err.cause);
  if (cause._tag === "None") return false;
  if (
    cause.value.code !== undefined &&
    SQLITE_BUSY_CODES.has(cause.value.code)
  ) {
    return true;
  }
  return (
    cause.value.message !== undefined &&
    SQLITE_BUSY_PATTERN.test(cause.value.message)
  );
}

/**
 * One `ladder_paper_trades` row in strict column order. Kept out of the
 * insert so the 38-column binding stays readable; the decimal columns keep
 * exact money strings next to the REAL columns existing queries read.
 */
/** Parse a JSON text column, naming the column in the failure instead of
 *  surfacing a bare SyntaxError from deep inside a repository read. */
function parseJsonColumn<T>(raw: string, column: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(
      `corrupt ${column} JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function ladderTradeRow(
  trade: LadderPaperTrade,
  bookingPool: string = "ladder",
  generation: number = 0,
): readonly SqlValue[] {
  return [
    trade.id,
    trade.exchange,
    trade.symbol,
    trade.timeframe,
    trade.side,
    trade.rungIndex,
    toNumber(trade.entryPrice),
    toNumber(trade.exitPrice),
    toNumber(trade.capitalBefore),
    toNumber(trade.capitalAfter),
    toNumber(trade.pnl),
    toNumber(trade.pnlPct),
    trade.entryPrice.toString(),
    trade.exitPrice.toString(),
    trade.capitalBefore.toString(),
    trade.capitalAfter.toString(),
    trade.pnl.toString(),
    trade.pnlPct.toString(),
    trade.exitReason,
    trade.openedAt.toISOString(),
    trade.closedAt.toISOString(),
    nullableString(trade.strategyConfigFingerprint),
    nullableString(trade.cohortId),
    nullableString(trade.candidateLockAt?.toISOString()),
    nullableString(trade.datasetCutoffAt?.toISOString()),
    nullableString(trade.entryOpenedAt?.toISOString()),
    nullableString(trade.executionEnvironment),
    nullableString(trade.fillSource),
    nullableString(trade.entryOrderId),
    nullableString(trade.exitOrderId),
    optionalMoneyReal(trade.entryFilledQty),
    nullableString(trade.entryFilledQty?.toString()),
    optionalMoneyReal(trade.exitFilledQty),
    nullableString(trade.exitFilledQty?.toString()),
    optionalMoneyReal(trade.entryFee),
    nullableString(trade.entryFee?.toString()),
    optionalMoneyReal(trade.exitFee),
    nullableString(trade.exitFee?.toString()),
    bookingPool,
    generation,
  ];
}

/** REAL column for an optional money field (null when absent). */
function optionalMoneyReal(value: Money | undefined): SqlValue {
  return value === undefined ? null : toNumber(value);
}

function gridStateSqlValues(state: GridPaperState): readonly SqlValue[] {
  return [
    state.initialCapital ?? null,
    toNumber(state.capital),
    toNumber(state.peakCapital),
    state.capital.toString(),
    state.peakCapital.toString(),
    state.paused,
    state.side,
    toNumber(state.entryPrice),
    state.entryPrice.toString(),
    nullableString(state.entryOrderId),
    nullableString(state.entryClientOid),
    ...nullableMoneyValues(state.entryFilledQty),
    ...nullableMoneyValues(state.entryFee),
    nullableString(state.entryFillSource),
    nullableString(state.strategyConfigFingerprint),
    nullableString(state.cohortId),
    nullableDate(state.candidateLockAt),
    nullableDate(state.datasetCutoffAt),
    nullableDate(state.entryOpenedAt),
    nullableString(state.executionEnvironment),
    state.gridStepPct,
    state.gridMaxGrids,
    state.gridPauseAfterLossBars,
    state.feePct,
    state.slippageBps,
    state.trendFilterPeriod,
    state.maxPositionPct,
    state.maxDrawdownPct,
    state.leverage,
    state.killed ? 1 : 0,
    nullableDate(state.lastTimestamp),
    state.updatedAt.toISOString(),
  ];
}

function gridTradeSqlValues(trade: GridPaperTrade): readonly SqlValue[] {
  return [
    trade.id,
    trade.exchange,
    trade.symbol,
    trade.timeframe,
    trade.side,
    toNumber(trade.entryPrice),
    toNumber(trade.exitPrice),
    toNumber(trade.capitalBefore),
    toNumber(trade.capitalAfter),
    toNumber(trade.pnlPct),
    trade.entryPrice.toString(),
    trade.exitPrice.toString(),
    trade.capitalBefore.toString(),
    trade.capitalAfter.toString(),
    trade.pnlPct.toString(),
    nullableString(trade.fillSource),
    nullableString(trade.entryOrderId),
    nullableString(trade.entryClientOid),
    nullableString(trade.exitOrderId),
    nullableString(trade.exitClientOid),
    ...nullableMoneyValues(trade.entryFilledQty),
    ...nullableMoneyValues(trade.exitFilledQty),
    ...nullableMoneyValues(trade.entryFee),
    ...nullableMoneyValues(trade.exitFee),
    ...nullableMoneyValues(trade.realizedPnlPct),
    nullableString(trade.strategyConfigFingerprint),
    nullableString(trade.cohortId),
    nullableDate(trade.candidateLockAt),
    nullableDate(trade.datasetCutoffAt),
    nullableDate(trade.entryOpenedAt),
    nullableString(trade.executionEnvironment),
    trade.exitReason,
    trade.openedAt.toISOString(),
    trade.closedAt.toISOString(),
  ];
}

interface GridTradeReplayRow {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: string;
  readonly entry_price_value: string;
  readonly exit_price_value: string;
  readonly capital_before_value: string;
  readonly capital_after_value: string;
  readonly pnl_pct_value: string;
  readonly fill_source: string | null;
  readonly entry_order_id: string | null;
  readonly entry_client_oid: string | null;
  readonly exit_order_id: string | null;
  readonly exit_client_oid: string | null;
  readonly entry_filled_qty_value: string | null;
  readonly exit_filled_qty_value: string | null;
  readonly entry_fee_value: string | null;
  readonly exit_fee_value: string | null;
  readonly realized_pnl_pct_value: string | null;
  readonly strategy_config_fingerprint: string | null;
  readonly cohort_id: string | null;
  readonly candidate_lock_at: string | null;
  readonly dataset_cutoff_at: string | null;
  readonly entry_opened_at: string | null;
  readonly execution_environment: string | null;
  readonly exit_reason: string;
  readonly opened_at: string;
  readonly closed_at: string;
  /** 1 when any decimal column is NULL and the value came from the legacy
   *  REAL column (its CAST text carries IEEE-754 noise). */
  readonly legacy_decimals?: number | null;
}

function storedDecimalEquals(
  stored: string | null,
  expected: Decimal | undefined,
  legacyReal = false,
): boolean {
  if (expected === undefined) return stored === null;
  if (stored === null) return false;
  try {
    const parsed = new Decimal(stored);
    if (parsed.equals(expected)) return true;
    // Legacy pre-decimal rows stored the value as a SQLite REAL; the text
    // round-trip can differ in the last bits (0.3 vs 0.30000000000000004).
    // Compare those numerically with a tight relative tolerance instead of
    // falsely rejecting an otherwise exact retained recovery payload.
    if (!legacyReal) return false;
    const scale = Decimal.max(parsed.abs(), expected.abs());
    return parsed.minus(expected).abs().lessThanOrEqualTo(scale.times("1e-12"));
  } catch {
    return false;
  }
}

function storedTextEquals(
  stored: string | null,
  expected: string | undefined,
): boolean {
  return expected === undefined ? stored === null : stored === expected;
}

function storedDateEquals(
  stored: string | null,
  expected: Date | undefined,
): boolean {
  if (expected === undefined) return stored === null;
  if (stored === null) return false;
  const storedMs = new Date(stored).getTime();
  return !Number.isNaN(storedMs) && storedMs === expected.getTime();
}

function gridTradeReplayMismatches(
  row: GridTradeReplayRow,
  trade: GridPaperTrade,
): string[] {
  const mismatches: string[] = [];
  const text = (
    field: string,
    stored: string | null,
    expected: string | undefined,
  ) => {
    if (!storedTextEquals(stored, expected)) mismatches.push(field);
  };
  const legacy = row.legacy_decimals === 1;
  const decimal = (
    field: string,
    stored: string | null,
    expected: Decimal | undefined,
  ) => {
    if (!storedDecimalEquals(stored, expected, legacy)) mismatches.push(field);
  };
  const date = (
    field: string,
    stored: string | null,
    expected: Date | undefined,
  ) => {
    if (!storedDateEquals(stored, expected)) mismatches.push(field);
  };

  text("exchange", row.exchange, trade.exchange);
  text("symbol", row.symbol, trade.symbol);
  text("timeframe", row.timeframe, trade.timeframe);
  text("side", row.side, trade.side);
  decimal("entryPrice", row.entry_price_value, trade.entryPrice);
  decimal("exitPrice", row.exit_price_value, trade.exitPrice);
  decimal("capitalBefore", row.capital_before_value, trade.capitalBefore);
  decimal("capitalAfter", row.capital_after_value, trade.capitalAfter);
  decimal("pnlPct", row.pnl_pct_value, trade.pnlPct);
  text("fillSource", row.fill_source, trade.fillSource);
  text("entryOrderId", row.entry_order_id, trade.entryOrderId);
  text("entryClientOid", row.entry_client_oid, trade.entryClientOid);
  text("exitOrderId", row.exit_order_id, trade.exitOrderId);
  text("exitClientOid", row.exit_client_oid, trade.exitClientOid);
  decimal("entryFilledQty", row.entry_filled_qty_value, trade.entryFilledQty);
  decimal("exitFilledQty", row.exit_filled_qty_value, trade.exitFilledQty);
  decimal("entryFee", row.entry_fee_value, trade.entryFee);
  decimal("exitFee", row.exit_fee_value, trade.exitFee);
  decimal("realizedPnlPct", row.realized_pnl_pct_value, trade.realizedPnlPct);
  text(
    "strategyConfigFingerprint",
    row.strategy_config_fingerprint,
    trade.strategyConfigFingerprint,
  );
  text("cohortId", row.cohort_id, trade.cohortId);
  date("candidateLockAt", row.candidate_lock_at, trade.candidateLockAt);
  date("datasetCutoffAt", row.dataset_cutoff_at, trade.datasetCutoffAt);
  date("entryOpenedAt", row.entry_opened_at, trade.entryOpenedAt);
  text(
    "executionEnvironment",
    row.execution_environment,
    trade.executionEnvironment,
  );
  text("exitReason", row.exit_reason, trade.exitReason);
  date("openedAt", row.opened_at, trade.openedAt);
  date("closedAt", row.closed_at, trade.closedAt);
  return mismatches;
}

function gridExitReplayStateMismatches(
  trade: GridPaperTrade,
  state: GridPaperState,
): string[] {
  const mismatches: string[] = [];
  if (
    state.exchange !== trade.exchange ||
    state.symbol !== trade.symbol ||
    state.timeframe !== trade.timeframe
  ) {
    mismatches.push("state.ledgerKey");
  }
  if (state.side !== null) mismatches.push("state.side");
  if (!state.capital.equals(trade.capitalAfter)) {
    mismatches.push("state.capital");
  }
  return mismatches;
}

/**
 * Retries an Effect when it fails with SQLite write contention ("database is
 * locked" / SQLITE_BUSY). The shared WAL database is written by several pm2
 * processes concurrently (universe-watch backfills, candle fetches, paper
 * soaks); a transient lock that outlasts `busy_timeout` must be retried rather
 * than silently dropped (the flow recorder previously discarded those rows).
 */
function retryOnBusy<R, E extends PaperTradingRepositoryError>(
  effect: Effect.Effect<R, E, never>,
): Effect.Effect<R, E, never> {
  return Effect.retry(effect, {
    times: 6,
    schedule: Schedule.exponential("150 millis", 2),
    while: isSqliteBusy,
  });
}

export interface WatchlistEntry {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly returnPct: number;
  readonly profitableWindowsPct: number;
  readonly aggregateReturnPct: number;
  readonly gridStepPct: number;
  readonly gridMaxGrids: number;
  readonly gridPauseAfterLossBars: number;
  readonly targetRatio: number;
  readonly chopGateAdx: number;
  readonly oosTrades: number;
  readonly fillsPerDay: number;
  readonly edgePerTradePct: number;
  readonly volatility: number;
  readonly allocatedWeight: number;
  readonly updatedAt: Date;
}

/** One committed exit whose circuit-breaker notification is not yet drained. */
export interface BreakerNotificationPending {
  readonly id: string;
  readonly realizedPnl: Decimal;
  readonly startOfDayCapital: Decimal;
  readonly date: string;
  /**
   * Capital pool that booked the close (review 6310298142 #7): the
   * breaker accumulates/latches per pool, so the notification carries
   * its pool through the outbox. Undefined = legacy unscoped bucket
   * (rows written before the pool column existed).
   */
  readonly pool?: string;
  /**
   * Anchor not yet established (review 6311103299): the close booked but
   * its breaker percent cannot be computed until the pool's opening
   * balance for `date` is finalized from the ledger. The row is RETAINED
   * (pnl + pool + date) and resolved in commit order — never delivered
   * with a placeholder capital, and never skipped for a later row.
   */
  readonly anchorPending?: boolean;
}

export type GridExitBookingOutcome = "booked" | "already_booked";

/**
 * Committed grid-exit booking result. The notification fields stay top-level
 * (the pre-existing consumer contract); `outcome` is the additive replay
 * discriminant.
 */
export interface GridExitRecordResult extends BreakerNotificationPending {
  readonly outcome: GridExitBookingOutcome;
}

/** One member of a pool cash snapshot: identity plus the allocation used
 *  only when the member has never booked (no persisted ladder state). */
export interface LadderPoolSnapshotMember {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly fallbackCapital?: Decimal;
}

/** Atomic cash+ledger snapshot for a ladder pool (review 6311517190
 *  #1/#6): `openingCapital = capital − pnlOnOrAfter` is the pool's
 *  opening balance for the snapshot date, with both reads taken inside
 *  one transaction. */
export interface LadderPoolSnapshot {
  readonly capital: Decimal;
  readonly pnlOnOrAfter: Decimal;
  readonly openingCapital: Decimal;
}

/**
 * A venue-confirmed close whose local commit failed after the fill. The
 * engine retries the commit without re-ordering; if that still fails it
 * persists this recovery payload (trade + next state as JSON) so a later
 * iteration/restart can book the SAME confirmed fill instead of losing it
 * to reconciliation (PR #490 re-review findings 2 and 8).
 */
export interface ConfirmedCloseRecovery {
  readonly id: string;
  readonly engine: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly payload: string;
  readonly createdAt: string;
}

export interface PaperTradingRepositoryService {
  readonly ensureTables: () => Effect.Effect<
    void,
    PaperTradingRepositoryError,
    never
  >;
  /**
   * Claim the process-level writer fence for one grid ledger key. The SQLite
   * implementation keeps the lease owned by this OS process and renews it on
   * every claim/write; an active lease owned by another writer fails with
   * code `GRID_LEDGER_WRITER_BUSY` instead of joining the ledger. Required so
   * omission cannot compile silently; implementations with no persisted grid
   * ledger (replay/in-memory) must supply an explicit documented no-op.
   */
  readonly acquireGridLedgerWriter: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
  readonly getOpenPosition: (
    exchange: string,
    symbol: string,
  ) => Effect.Effect<PaperPosition | null, PaperTradingRepositoryError, never>;
  readonly saveOpenPosition: (
    position: PaperPosition,
    /**
     * Pre-entry shared-pool capital (before the entry fee is deducted).
     * When given, the UTC day of `position.openedAt` is anchored with it
     * in the same transaction (OD3): the fee is the first write that
     * changes shared capital, so a later close must not re-anchor the
     * day at the post-fee balance. Omitted = legacy callers (scale-out
     * re-saves) anchor nothing here.
     */
    preEntryCapital?: Decimal,
    pool?: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
  readonly closePosition: (
    position: PaperPosition,
    exitPrice: Decimal,
    exitReason: PaperTrade["exitReason"],
    closedAt: Date,
    /**
     * Capital BEFORE this trade. The close transaction anchors the UTC
     * day's opening capital with it (first-anchor-wins) so a day whose
     * first trade is a paper/futures close still has a baseline — without
     * this, getStartOfDayCapital returns the post-trade capital and the
     * loss vanishes from the daily check (PR #490 finding 4). REQUIRED
     * (re-review finding 12): a close without it used to succeed whenever
     * no portfolio row anchored the day, silently omitting the baseline.
     * Fail closed instead — every production caller already passes it.
     */
    preTradeCapital: Decimal,
    pool?: string,
  ) => Effect.Effect<PaperTrade, PaperTradingRepositoryError, never>;
  readonly scaleOutPosition: (
    position: PaperPosition,
    exitPrice: Decimal,
    scaleOutPct: number,
    closedAt: Date,
    /** See closePosition: REQUIRED pre-trade capital used to anchor the day. */
    preTradeCapital: Decimal,
    pool?: string,
  ) => Effect.Effect<
    { readonly trade: PaperTrade; readonly updatedPosition: PaperPosition },
    PaperTradingRepositoryError,
    never
  >;
  readonly getPortfolio: () => Effect.Effect<
    { readonly capital: Decimal; readonly peakCapital: Decimal },
    PaperTradingRepositoryError,
    never
  >;
  readonly setPortfolio: (
    capital: Decimal,
    peakCapital: Decimal,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
  readonly listRecentTrades: (
    limit: number,
  ) => Effect.Effect<readonly PaperTrade[], PaperTradingRepositoryError, never>;

  readonly countTradesForDate: (
    date: Date,
    /** Capital-pool scope (paper/grid/ladder/flow). Pools sharing one
     *  SQLite file must count only their own ledger rows so the daily
     *  trade limit and the daily baseline measure the same account.
     *  Omitted = legacy aggregate over paper+grid+flow (reporting). */
    pool?: string,
  ) => Effect.Effect<number, PaperTradingRepositoryError, never>;

  /**
   * Realized PnL for one UTC day (default: today). The optional date lets
   * tests/replays pin both daily assertions to one explicit day instead of
   * relying on SQLite `date('now')` vs the JS clock across UTC midnight
   * (PR #490 re-review finding 11). Read-only; anchors nothing.
   *
   * `pool` scopes the ledger total to the SAME capital pool as the
   * baseline read (PR #490 review 6299861620 finding 8): paper/futures
   * share the "paper" pool (portfolio id=1), grid/flow/ladder read only
   * their own ledger. Omitted = legacy aggregate (paper+grid+flow).
   */
  readonly getTodayRealizedPnl: (
    date?: Date,
    pool?: string,
  ) => Effect.Effect<Decimal, PaperTradingRepositoryError, never>;

  readonly getStartOfDayCapital: (
    date: Date,
    currentCapital: Decimal,
    /** Capital-pool scope (grid/ladder/flow/paper/futures): pools sharing
     *  one SQLite file must not cross-anchor each other's daily baseline. */
    pool?: string,
  ) => Effect.Effect<Decimal, PaperTradingRepositoryError, never>;

  /** The STORED day anchor for a pool, or null when no close has anchored
   *  the day yet (review 6310696230): unlike getStartOfDayCapital this
   *  never substitutes a caller fallback, so the ladder guard can tell a
   *  verified stored anchor from an unverified baseline. Optional for
   *  legacy fakes; production implements it. */
  readonly getAnchoredStartOfDayCapital?: (
    date: Date,
    pool?: string,
  ) => Effect.Effect<Decimal | null, PaperTradingRepositoryError, never>;

  /**
   * Record a flow-trade exit and persist the FLAT flow state (with
   * `capitalAfter`) in ONE transaction. Required, not optional: the close
   * used to delete the only persisted account state, so the next iteration
   * reloaded the configured opening capital and booked 1000→990 twice
   * (PR #490 finding 5). Returns void; the caller keeps its in-memory state
   * in step via the same capitalAfter it wrote into the trade row.
   */
  readonly recordFlowClose: (
    trade: FlowTradeRecord,
    exchange: string,
    symbol: string,
    /**
     * Account capital high-water mark AFTER this close. Persisted with the
     * flat state so the next entry's drawdown guard sees the true peak
     * (1000→1250→1100 is a 12% drawdown), not current capital re-labelled
     * as peak (PR #490 re-review finding 6). The repository also maxes it
     * with any previously persisted peak, so an omitted value can never
     * lower the stored high-water mark.
     */
    peakCapitalAfter?: Decimal,
    /** Recovery row deleted inside the same transaction (idempotent replay). */
    recoveryId?: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Book one confirmed flow partial fill AND persist the reduced-qty held
   *  state in ONE transaction (own dated ledger entry, exact Decimal).
   *  Optional on the interface for legacy fakes; production implements it. */
  readonly recordFlowPartialFill?: (
    trade: FlowTradeRecord,
    heldState: FlowTradeState,
    peakCapitalAfter?: Decimal,
    recoveryId?: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /**
   * Durable reset generation for one grid ledger key. Deterministic close
   * ids are namespaced by it so a replay after an explicit reset (which
   * deletes the state but keeps historical trades) can never collide with
   * the previous generation's committed rows. Optional: implementations
   * with no persisted ledger (replay fakes) use generation 0.
   */
  readonly getGridLedgerGeneration?: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<number, PaperTradingRepositoryError, never>;

  readonly getGridState: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<GridPaperState | null, PaperTradingRepositoryError, never>;

  readonly saveGridState: (
    state: GridPaperState,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /**
   * Delete the persisted grid state for a key. Used when starting an
   * explicit replay run so a stale replay pointer from an earlier session
   * cannot lock the walk out ("no new replay candle" forever).
   */
  readonly resetGridState: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  readonly recordGridTrade: (
    trade: GridPaperTrade,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /**
   * Record a grid exit and persist the resulting state in ONE transaction.
   *
   * The two writes are the exit ledger row and the position state; committing
   * them separately meant a crash in between left the trade recorded while the
   * state still said "open", so the next iteration closed the same position
   * again and double-booked the PnL (state-machines.md RISK-04a).
   *
   * Returns the COMMITTED pending breaker notification (the baseline this
   * transaction anchored with), so immediate delivery and replay apply the
   * identical payload. Reconstructing the payload from a pre-close read
   * could use a stale fallback baseline another grid had already superseded
   * (PR #490 re-review finding 3). `outcome` discriminates a new booking
   * from an exact idempotent replay; a replay whose fill or post-exit
   * snapshot diverges from the committed booking fails instead of being
   * silently accepted.
   */
  readonly recordGridExit: (
    trade: GridPaperTrade,
    state: GridPaperState,
    recoveryId?: string,
  ) => Effect.Effect<GridExitRecordResult, PaperTradingRepositoryError, never>;

  readonly listRecentGridTrades: (
    exchange: string,
    symbol: string,
    timeframe: string,
    limit: number,
  ) => Effect.Effect<
    readonly GridPaperTrade[],
    PaperTradingRepositoryError,
    never
  >;

  readonly listAllGridTrades: (
    exchange: string,
    timeframe: string,
    limit: number,
    liveOnly?: boolean,
  ) => Effect.Effect<
    readonly GridPaperTrade[],
    PaperTradingRepositoryError,
    never
  >;

  /** Load the persisted incremental-ladder state for a key, or null when no
   *  row exists yet (fresh start — flat). */
  readonly getLadderState: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<
    LadderPaperState | null,
    PaperTradingRepositoryError,
    never
  >;

  /** Persist the incremental-ladder state (upsert by exchange+symbol+timeframe). */
  readonly saveLadderState: (
    state: LadderPaperState,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /**
   * Persist ladder close events (and anchor the day — see recordLadderClose).
   * Required: a close that cannot be recorded must fail loudly, never be
   * silently skipped by an `!== undefined` check (PR #490 finding 11).
   */
  readonly recordLadderTrades: (
    trades: readonly LadderPaperTrade[],
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /**
   * Atomically persist a ladder bar's resulting state, its close trade rows,
   * the day anchor, and a pending circuit-breaker notification (PR #490
   * finding 3). The pre-fix order (state first, trades second) lost the
   * close accounting when the trade write failed: the committed state
   * advanced past the candle, the breaker was never notified, and the loss
   * could never trip the daily halt. `breakerPnl`/`notificationId` describe
   * the pending notification the engine drains into the breaker right after
   * this commit (idempotently — see CircuitBreaker.recordTradeResult).
   *
   * A catch-up batch can span UTC midnight: EVERY day represented is
   * anchored from its first close's capitalBefore and gets its own pending
   * notification (re-review finding 4). Returns the committed
   * notifications (one per day) for immediate delivery (finding 3).
   */
  readonly recordLadderClose: (
    state: LadderPaperState,
    trades: readonly LadderPaperTrade[],
    breakerPnl: Decimal,
    notificationId: string,
    /**
     * Recovery row(s) consumed inside this transaction — one batch
     * recovery id, or every per-rung recovery id whose confirmed exits
     * this batch booking supersedes (review 6309269704 #7). They are
     * deleted only when this transaction commits.
     */
    recoveryId?: string | readonly string[],
    /**
     * Combined watchlist baseline (sum of partitions) anchoring the
     * ladder day instead of the first partition trade's capitalBefore
     * (review 6309269704 #2). Scoped ladder PnL sums every partition,
     * so its denominator must be the combined account capital.
     */
    baselineCapital?: Decimal,
    /**
     * Daily-loss pool this watchlist anchors/reads under (review
     * 6309770193 #1): "ladder-wl:<portfolioId>" for watchlists, the
     * per-partition "ladder:<exchange>:<symbol>:<timeframe>" for
     * single-symbol runs. Omitted = legacy shared "ladder" pool (direct
     * repository callers/tests).
     */
    pool?: string,
    /**
     * Per-UTC-day combined opening balances (review 6310298142 #6),
     * keyed by YYYY-MM-DD: each day group in a midnight-spanning batch
     * anchors with ITS day's opening cash instead of one scalar
     * overriding every day. Days absent from the map fall back to the
     * scalar (first/only day) or a ledger-derived opening.
     */
    baselineByDate?: ReadonlyMap<string, Decimal>,
  ) => Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  >;

  /**
   * Pending circuit-breaker notifications written inside grid/ladder close
   * transactions. Engines drain these at iteration start (and immediately
   * after their own close) so a breaker write failure after the exit commit
   * still reaches the breaker on the next iteration instead of drifting
   * permanently (PR #490 findings 1 and 3).
   */
  readonly listPendingBreakerNotifications: (
    /** Booking-pool scope (review 6311517190 #7): only that pool's rows,
     *  FIFO within the pool, so one pool's unresolved deferred loss can
     *  never block — or be consumed by — another pool's drain. Omitted
     *  keeps the legacy all-pools queue for reporting/tests. */
    pool?: string,
  ) => Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  >;
  readonly deleteBreakerNotification: (
    id: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
  /**
   * Finalize deferred (anchor-pending) breaker notifications whose pool
   * day anchor is now derivable from the ledger and whose members have
   * all settled that day (review 6311103299). Rows are updated in place
   * (same id, commit order) and returned for delivery. Optional on the
   * interface so in-memory fakes stay valid; engines treat a missing
   * method as "still pending" and block entries behind the row.
   */
  readonly resolveDeferredBreakerNotifications?: (
    /** Pool scope (review 6311517190 #7): resolve only this pool's
     *  deferred rows. Omitted = every pool with pending rows. */
    pool?: string,
  ) => Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  >;

  /**
   * Atomic ladder-pool cash+ledger snapshot (review 6311517190 #1/#6):
   * member booked capitals (persisted ladder state, allocation fallback
   * for never-booked members) AND pool PnL booked on/after `dateKey`,
   * read inside ONE transaction so a concurrent sibling close can never
   * split the pair across two committed states. `openingCapital` is
   * capital − pnlOnOrAfter: the pool's opening balance for `dateKey` as
   * of this snapshot. Undefined when any member's capital cannot be
   * verified (no state and no fallback) — callers fail closed.
   * Optional on the interface for legacy fakes; production implements it.
   */
  readonly getLadderPoolSnapshot?: (
    pool: string,
    members: readonly LadderPoolSnapshotMember[],
    dateKey: string,
  ) => Effect.Effect<
    LadderPoolSnapshot | undefined,
    PaperTradingRepositoryError,
    never
  >;

  /**
   * Durable recovery for a venue-confirmed close whose local commit failed
   * (grid/flow re-review findings 2 and 8). Optional on the interface so
   * in-memory fakes that never simulate a failed commit stay valid; the
   * SQLite repository implements all three, and engines that cannot save a
   * recovery engage the kill switch with the confirmed order identity in
   * the reason instead of silently skipping the iteration.
   */
  readonly saveConfirmedCloseRecovery?: (
    recovery: ConfirmedCloseRecovery,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
  readonly listConfirmedCloseRecoveries?: (
    engine: string,
    exchange: string,
    symbol: string,
    /** When set, only recoveries whose payload trades/state belong to this
     *  timeframe are listed: two engines on the same symbol+exchange but
     *  different timeframes must never replay each other's closes. */
    timeframe?: string,
  ) => Effect.Effect<
    readonly ConfirmedCloseRecovery[],
    PaperTradingRepositoryError,
    never
  >;
  readonly deleteConfirmedCloseRecovery?: (
    id: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Persist one symbol's bounded cash partition in a shared ladder portfolio. */
  readonly saveLadderPortfolioMember?: (
    member: LadderPaperPortfolioMember,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Read the current symbol partitions for a shared ladder portfolio. */
  readonly listLadderPortfolioMembers?: (
    portfolioId: string,
  ) => Effect.Effect<
    readonly LadderPaperPortfolioMember[],
    PaperTradingRepositoryError,
    never
  >;

  /** Persist the aggregate shared ladder portfolio mark. */
  readonly saveLadderPortfolioSummary?: (
    summary: LadderPaperPortfolioSummary,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Load the previous aggregate mark so peak equity survives restarts. */
  readonly getLadderPortfolioSummary?: (
    portfolioId: string,
  ) => Effect.Effect<
    LadderPaperPortfolioSummary | null,
    PaperTradingRepositoryError,
    never
  >;

  /** Load the persisted flow-trade state for one (exchange, symbol), or null
   *  when no row exists yet (fresh start — flat). */
  readonly getFlowTradeState: (
    exchange: string,
    symbol: string,
  ) => Effect.Effect<FlowTradeState | null, PaperTradingRepositoryError, never>;

  /** Upsert the flow-trade state (one row per exchange+symbol). */
  readonly saveFlowTradeState: (
    state: FlowTradeState,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Delete the flow-trade state row (used after a position is closed). */
  readonly clearFlowTradeState: (
    exchange: string,
    symbol: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  /** Read open-interest history rows for a symbol/timeframe (the flow data
   *  layer's OI series, keyed by wire symbol). */
  readonly getOpenInterest: (
    symbol: string,
    timeframe: string,
    since?: number,
    until?: number,
  ) => Effect.Effect<
    readonly OpenInterestHistoryRow[],
    PaperTradingRepositoryError,
    never
  >;

  readonly listWatchlist: (
    exchange: string,
    timeframe: string,
  ) => Effect.Effect<
    readonly WatchlistEntry[],
    PaperTradingRepositoryError,
    never
  >;

  readonly upsertWatchlist: (
    entries: readonly WatchlistEntry[],
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  readonly clearWatchlist: (
    exchange: string,
    timeframe: string,
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;

  readonly replaceWatchlist: (
    exchange: string,
    timeframe: string,
    entries: readonly WatchlistEntry[],
  ) => Effect.Effect<void, PaperTradingRepositoryError, never>;
}

export const PaperTradingRepository =
  Context.Service<PaperTradingRepositoryService>("PaperTradingRepository");

/**
 * Flow Ignition persistence tables. Kept in their own script so
 * `ensureFlowTables()` can create just these without the full paper-trading
 * schema, while `ensureTablesSQL` embeds the same script for callers that
 * initialize everything at once.
 */
const flowTablesSQL = `
CREATE TABLE IF NOT EXISTS open_interest_history (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  ts INTEGER NOT NULL,
  oi REAL NOT NULL,
  oi_value REAL NOT NULL,
  UNIQUE (exchange, symbol, timeframe, ts)
);

CREATE TABLE IF NOT EXISTS flow_ofi_1m (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  buy_vol REAL NOT NULL,
  sell_vol REAL NOT NULL,
  trades INTEGER NOT NULL,
  UNIQUE (exchange, symbol, ts)
);

CREATE TABLE IF NOT EXISTS flow_liquidations (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  side TEXT NOT NULL,
  size REAL NOT NULL,
  price REAL NOT NULL,
  bankruptcy_price REAL
);
`;

const ensureTablesSQL = `
CREATE TABLE IF NOT EXISTS paper_portfolio (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  capital REAL NOT NULL,
  peak_capital REAL NOT NULL,
  capital_decimal TEXT,
  peak_capital_decimal TEXT,
  updated_at DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_positions (
  id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  side TEXT NOT NULL,
  entry_price REAL NOT NULL,
  size REAL NOT NULL,
  stop_loss REAL NOT NULL,
  take_profit REAL NOT NULL,
  entry_price_decimal TEXT,
  size_decimal TEXT,
  stop_loss_decimal TEXT,
  take_profit_decimal TEXT,
  opened_at DATETIME NOT NULL,
  signal_id TEXT NOT NULL,
  scaled_out INTEGER NOT NULL DEFAULT 0,
  scale_out_price REAL NOT NULL DEFAULT 0,
  scale_out_price_decimal TEXT
);

CREATE TABLE IF NOT EXISTS paper_trades (
  id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  side TEXT NOT NULL,
  entry_price REAL NOT NULL,
  exit_price REAL NOT NULL,
  size REAL NOT NULL,
  pnl REAL NOT NULL,
  pnl_pct REAL NOT NULL,
  entry_price_decimal TEXT,
  exit_price_decimal TEXT,
  size_decimal TEXT,
  pnl_decimal TEXT,
  pnl_pct_decimal TEXT,
  exit_reason TEXT NOT NULL,
  opened_at DATETIME NOT NULL,
  closed_at DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_paper_trades_symbol ON paper_trades(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_trades_closed_at ON paper_trades(closed_at DESC);

CREATE TABLE IF NOT EXISTS paper_start_of_day_capital (
  date TEXT NOT NULL,
  pool TEXT NOT NULL DEFAULT 'default',
  start_capital REAL NOT NULL,
  start_capital_decimal TEXT,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (date, pool)
);

-- Outbox for circuit-breaker notifications: grid/ladder close transactions
-- insert one row here atomically with the trade row; the engine applies it
-- to the breaker (idempotently, by id) and deletes it. A crash between the
-- commit and the apply replays on the next iteration instead of losing the
-- daily-loss accumulation (PR #490 findings 1 and 3).
CREATE TABLE IF NOT EXISTS breaker_notifications_pending (
  id TEXT PRIMARY KEY,
  realized_pnl_decimal TEXT NOT NULL,
  start_of_day_capital_decimal TEXT NOT NULL,
  date TEXT NOT NULL,
  pool TEXT,
  anchor_pending INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_ledger_writers (
  ledger_key TEXT PRIMARY KEY,
  owner_token TEXT NOT NULL,
  owner_pid INTEGER,
  expires_at INTEGER NOT NULL,
  updated_at DATETIME NOT NULL
);

-- Durable reset generation per grid ledger key: explicit replay resets
-- delete the state row but keep the trade history, so deterministic close
-- ids must be namespaced by a generation that survives a reset.
CREATE TABLE IF NOT EXISTS grid_ledger_generations (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (exchange, symbol, timeframe)
);

CREATE TABLE IF NOT EXISTS grid_paper_state (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  initial_capital REAL,
  capital REAL NOT NULL,
  peak_capital REAL NOT NULL,
  capital_decimal TEXT,
  peak_capital_decimal TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  side TEXT,
  entry_price REAL,
  entry_price_decimal TEXT,
  entry_order_id TEXT,
  entry_client_oid TEXT,
  entry_filled_qty REAL,
  entry_filled_qty_decimal TEXT,
  entry_fee REAL,
  entry_fee_decimal TEXT,
  entry_fill_source TEXT,
  strategy_config_fingerprint TEXT,
  cohort_id TEXT,
  candidate_lock_at DATETIME,
  dataset_cutoff_at DATETIME,
  entry_opened_at DATETIME,
  execution_environment TEXT,
  grid_step_pct REAL NOT NULL,
  grid_max_grids INTEGER NOT NULL,
  grid_pause_after_loss_bars INTEGER NOT NULL,
  fee_pct REAL NOT NULL,
  slippage_bps REAL NOT NULL,
  trend_filter_period INTEGER NOT NULL,
  max_position_pct REAL NOT NULL DEFAULT 100,
  max_drawdown_pct REAL NOT NULL DEFAULT 100,
  leverage REAL NOT NULL DEFAULT 1,
  killed INTEGER NOT NULL DEFAULT 0,
  last_timestamp DATETIME,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (exchange, symbol, timeframe)
);

CREATE TABLE IF NOT EXISTS ladder_paper_state (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (exchange, symbol, timeframe)
);

CREATE TABLE IF NOT EXISTS ladder_member_pnl_checkpoint (
  pool TEXT NOT NULL,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  pnl_decimal TEXT NOT NULL,
  PRIMARY KEY (pool, exchange, symbol, timeframe, generation)
);

CREATE TABLE IF NOT EXISTS ladder_paper_portfolio_member (
  portfolio_id TEXT NOT NULL,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  allocated_capital REAL NOT NULL,
  allocated_capital_decimal TEXT NOT NULL,
  capital REAL NOT NULL,
  capital_decimal TEXT NOT NULL,
  equity REAL NOT NULL,
  equity_decimal TEXT NOT NULL,
  unrealized_pnl REAL NOT NULL,
  unrealized_pnl_decimal TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (portfolio_id, exchange, symbol, timeframe)
);

CREATE INDEX IF NOT EXISTS idx_ladder_paper_portfolio_member_updated
  ON ladder_paper_portfolio_member(portfolio_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ladder_paper_portfolio_summary (
  portfolio_id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  initial_capital REAL NOT NULL,
  initial_capital_decimal TEXT NOT NULL,
  capital REAL NOT NULL,
  capital_decimal TEXT NOT NULL,
  equity REAL NOT NULL,
  equity_decimal TEXT NOT NULL,
  peak_equity REAL NOT NULL,
  peak_equity_decimal TEXT NOT NULL,
  unrealized_pnl REAL NOT NULL,
  unrealized_pnl_decimal TEXT NOT NULL,
  active_symbols INTEGER NOT NULL,
  updated_at DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS ladder_paper_trades (
  id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  side TEXT NOT NULL,
  rung_index INTEGER NOT NULL,
  entry_price REAL NOT NULL,
  exit_price REAL NOT NULL,
  capital_before REAL NOT NULL,
  capital_after REAL NOT NULL,
  pnl REAL NOT NULL,
  pnl_pct REAL NOT NULL,
  entry_price_decimal TEXT NOT NULL,
  exit_price_decimal TEXT NOT NULL,
  capital_before_decimal TEXT NOT NULL,
  capital_after_decimal TEXT NOT NULL,
  pnl_decimal TEXT NOT NULL,
  pnl_pct_decimal TEXT NOT NULL,
  exit_reason TEXT NOT NULL,
  opened_at DATETIME NOT NULL,
  closed_at DATETIME NOT NULL,
  strategy_config_fingerprint TEXT,
  cohort_id TEXT,
  candidate_lock_at DATETIME,
  dataset_cutoff_at DATETIME,
  entry_opened_at DATETIME,
  execution_environment TEXT,
  fill_source TEXT,
  entry_order_id TEXT,
  exit_order_id TEXT,
  entry_filled_qty REAL,
  entry_filled_qty_decimal TEXT,
  exit_filled_qty REAL,
  exit_filled_qty_decimal TEXT,
  entry_fee REAL,
  entry_fee_decimal TEXT,
  exit_fee REAL,
  exit_fee_decimal TEXT,
  booking_pool TEXT NOT NULL DEFAULT '',
  generation INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ladder_paper_trades_symbol
  ON ladder_paper_trades(exchange, symbol, timeframe);
CREATE INDEX IF NOT EXISTS idx_ladder_paper_trades_closed_at
  ON ladder_paper_trades(closed_at DESC);

CREATE TABLE IF NOT EXISTS grid_paper_trades (
  id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  side TEXT NOT NULL,
  entry_price REAL NOT NULL,
  exit_price REAL NOT NULL,
  capital_before REAL NOT NULL,
  capital_after REAL NOT NULL,
  pnl_pct REAL NOT NULL,
  entry_price_decimal TEXT,
  exit_price_decimal TEXT,
  capital_before_decimal TEXT,
  capital_after_decimal TEXT,
  pnl_pct_decimal TEXT,
  fill_source TEXT,
  entry_order_id TEXT,
  entry_client_oid TEXT,
  exit_order_id TEXT,
  exit_client_oid TEXT,
  entry_filled_qty REAL,
  entry_filled_qty_decimal TEXT,
  exit_filled_qty REAL,
  exit_filled_qty_decimal TEXT,
  entry_fee REAL,
  entry_fee_decimal TEXT,
  exit_fee REAL,
  exit_fee_decimal TEXT,
  realized_pnl_pct REAL,
  realized_pnl_pct_decimal TEXT,
  strategy_config_fingerprint TEXT,
  cohort_id TEXT,
  candidate_lock_at DATETIME,
  dataset_cutoff_at DATETIME,
  entry_opened_at DATETIME,
  execution_environment TEXT,
  exit_reason TEXT NOT NULL,
  opened_at DATETIME NOT NULL,
  closed_at DATETIME NOT NULL,
  booked_at DATETIME
);

CREATE INDEX IF NOT EXISTS idx_grid_paper_trades_symbol
  ON grid_paper_trades(exchange, symbol, timeframe);
CREATE INDEX IF NOT EXISTS idx_grid_paper_trades_closed_at
  ON grid_paper_trades(closed_at DESC);

-- Flow Ignition live trade state: one directional position per symbol at a
-- time (no grid). side/entry_* are NULL when flat; UNIQUE(exchange, symbol)
-- keeps a single row per instrument so saveFlowTradeState is an upsert.
CREATE TABLE IF NOT EXISTS flow_trade_state (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT,
  entry_price REAL,
  qty REAL,
  entry_time INTEGER,
  stop_price REAL,
  last_peak REAL,
  exit_at INTEGER,
  order_id TEXT,
  capital REAL NOT NULL,
  capital_decimal TEXT,
  peak_capital REAL,
  peak_capital_decimal TEXT,
  partial_filled_qty REAL,
  partial_pnl_decimal TEXT,
  atr REAL,
  stage TEXT,
  entry_ofi_sign INTEGER,
  last_price REAL,
  killed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (exchange, symbol)
);

CREATE TABLE IF NOT EXISTS flow_trades (
  id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  side TEXT NOT NULL,
  entry_price REAL NOT NULL,
  exit_price REAL NOT NULL,
  qty REAL NOT NULL,
  capital_before REAL NOT NULL,
  capital_after REAL NOT NULL,
  pnl REAL NOT NULL,
  pnl_pct REAL NOT NULL,
  entry_price_decimal TEXT,
  exit_price_decimal TEXT,
  qty_decimal TEXT,
  capital_before_decimal TEXT,
  capital_after_decimal TEXT,
  pnl_decimal TEXT,
  pnl_pct_decimal TEXT,
  exit_order_id TEXT,
  exit_reason TEXT NOT NULL,
  opened_at DATETIME NOT NULL,
  closed_at DATETIME NOT NULL
);

-- Venue-confirmed closes whose local commit failed (grid/flow recovery,
-- PR #490 re-review findings 2/8): payload JSON (trade + next state) retained
-- until a later iteration books it or an operator clears it.
CREATE TABLE IF NOT EXISTS confirmed_close_recovery (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_confirmed_close_recovery_key
  ON confirmed_close_recovery(engine, exchange, symbol);

CREATE INDEX IF NOT EXISTS idx_flow_trades_closed_at
  ON flow_trades(closed_at DESC);

CREATE TABLE IF NOT EXISTS watchlist (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  return_pct REAL NOT NULL,
  profitable_windows_pct REAL NOT NULL,
  aggregate_return_pct REAL NOT NULL,
  grid_step_pct REAL NOT NULL,
  grid_max_grids INTEGER NOT NULL,
  grid_pause_after_loss_bars INTEGER NOT NULL,
  target_ratio REAL NOT NULL DEFAULT 1,
  chop_gate_adx REAL NOT NULL DEFAULT 0,
  oos_trades INTEGER NOT NULL DEFAULT 0,
  fills_per_day REAL NOT NULL DEFAULT 0,
  edge_per_trade_pct REAL NOT NULL DEFAULT 0,
  volatility REAL NOT NULL DEFAULT 0,
  allocated_weight REAL NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (exchange, symbol, timeframe)
);

CREATE INDEX IF NOT EXISTS idx_watchlist_scope
  ON watchlist(exchange, timeframe);

-- Open-position uniqueness: (exchange, symbol) is the logical key for an
-- open position (the engine reads by exchange+symbol). The dedupe of legacy
-- duplicates plus the unique index that enforces the invariant are applied
-- by ensureTables() as a ONE-TIME migration guarded on index presence —
-- keeping a destructive DELETE in this idempotent DDL would silently drop
-- non-latest open positions every time any process initializes the DB.
${flowTablesSQL}
`;

/** One-shot dedupe migration, executed only when the unique index is absent. */
const dedupePaperPositionsSQL = `
DELETE FROM paper_positions
WHERE rowid NOT IN (
  SELECT MAX(rowid) FROM paper_positions GROUP BY exchange, symbol
);
`;

const createPaperPositionsUniqueIndexSQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_positions_exchange_symbol
  ON paper_positions(exchange, symbol);
`;

/**
 * One open-interest history row: ms epoch `ts`, base-contract `oi`, and
 * quote-currency `oiValue`.
 */
export interface OpenInterestRow {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly ts: number;
  readonly oi: number;
  readonly oiValue: number;
}

/** One 1-minute order-flow imbalance bucket (ts = minute-start ms epoch). */
export interface FlowOfiRow {
  readonly exchange: string;
  readonly symbol: string;
  readonly ts: number;
  readonly buyVol: number;
  readonly sellVol: number;
  readonly trades: number;
}

/** One liquidation event print. */
export interface LiquidationRow {
  readonly exchange: string;
  readonly symbol: string;
  readonly ts: number;
  readonly side: string;
  readonly size: number;
  readonly price: number;
  readonly bankruptcyPrice?: number | null;
}

/** An open-interest history row as read back from the database. */
export interface OpenInterestHistoryRow {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly ts: number;
  readonly oi: number;
  readonly oiValue: number;
}

export interface PaperTradingRepositorySQLiteOptions {
  /** Lease lifetime for a grid ledger writer fence. */
  readonly writerLeaseMs?: number;
  /** Test/diagnostic override; production writers use one per-process token. */
  readonly writerToken?: string;
}

const DEFAULT_GRID_WRITER_LEASE_MS = 120_000;
// One owner identity per OS process, shared by every repository connection it
// opens. The random component prevents a recycled PID from inheriting a stale
// lease after a crash.
const PROCESS_GRID_WRITER_TOKEN = `grid-writer-${process.pid}-${randomUUID()}`;

/** Whether an OS process id is still alive on this host. EPERM means the
 *  process exists under another user; any other error (ESRCH) means it is
 *  gone. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

export class PaperTradingRepositorySQLite implements PaperTradingRepositoryService {
  private readonly writerLeaseMs: number;
  private readonly writerToken: string;

  constructor(
    private readonly db: Database,
    options: PaperTradingRepositorySQLiteOptions = {},
  ) {
    this.writerLeaseMs = Math.max(
      1,
      options.writerLeaseMs ?? DEFAULT_GRID_WRITER_LEASE_MS,
    );
    this.writerToken = options.writerToken ?? PROCESS_GRID_WRITER_TOKEN;
  }

  private gridLedgerKey(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): string {
    return `grid:${encodeURIComponent(exchange)}:${encodeURIComponent(symbol)}:${encodeURIComponent(timeframe)}`;
  }

  /**
   * Claim or renew this process's grid-ledger writer lease. Caller supplies
   * an IMMEDIATE transaction boundary, so the read/claim/write is atomic
   * against another process trying to claim the same ledger key.
   */
  private claimGridLedgerWriterInTx(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): void {
    const ledgerKey = this.gridLedgerKey(exchange, symbol, timeframe);
    const now = Date.now();
    const row = this.db
      .query(
        `SELECT owner_token, owner_pid, expires_at FROM paper_ledger_writers
         WHERE ledger_key = ?`,
      )
      .get(ledgerKey) as {
      owner_token: string;
      owner_pid: number | null;
      expires_at: number;
    } | null;
    // A lease whose owner process is gone must not block a restarted writer
    // for the rest of the lease: liveness is checked against the OS process
    // table (the ledger is a local SQLite file, so both writers share one
    // host). An unknown/legacy pid (NULL) keeps the time-based lease.
    const ownerDead =
      row !== null && row.owner_pid !== null && !processAlive(row.owner_pid);
    if (
      row !== null &&
      row.owner_token !== this.writerToken &&
      row.expires_at > now &&
      !ownerDead
    ) {
      throw new GridLedgerWriterBusyError(`${exchange}:${symbol}:${timeframe}`);
    }
    this.db
      .query(
        `INSERT INTO paper_ledger_writers
         (ledger_key, owner_token, owner_pid, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ledger_key) DO UPDATE SET
           owner_token = excluded.owner_token,
           owner_pid = excluded.owner_pid,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        ledgerKey,
        this.writerToken,
        process.pid,
        now + this.writerLeaseMs,
        new Date(now).toISOString(),
      );
  }

  acquireGridLedgerWriter(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .transaction(() => {
            this.claimGridLedgerWriterInTx(exchange, symbol, timeframe);
          })
          .immediate();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to acquire grid ledger writer: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * Schema bootstrap + migrations run ONCE per repository instance.
   * Engines call `ensureTables()` on every iteration; without this guard
   * each poll re-ran ~26 DDL statements, ~85 ALTER attempts and 28 backfill
   * UPDATEs that full-scan the trade tables (≈118 ms/poll at 40k trade
   * rows, growing with history). Migrations are process-level facts: a
   * new process gets a fresh instance and re-runs them at startup.
   */
  private tablesReady = false;

  ensureTables(): Effect.Effect<void, PaperTradingRepositoryError, never> {
    if (this.tablesReady) return Effect.void;
    return Effect.try({
      try: () => {
        if (this.tablesReady) return;
        // Allow concurrent reads while a single writer updates the DB, and
        // wait briefly instead of failing immediately when the DB is locked.
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA busy_timeout = 5000;");

        this.db.exec(ensureTablesSQL);

        // One-time dedupe migration for (exchange, symbol) open-position
        // uniqueness (see the DDL comment): only when the unique index is
        // absent. Keeps legacy duplicates from being deleted on every init;
        // after the index exists this branch is skipped entirely.
        // bun:sqlite returns null (not undefined) when no row matches, so
        // compare explicitly against null/undefined — `!== undefined` alone
        // would treat "missing index" as "present" and skip the migration.
        const indexRow = this.db
          .query(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_paper_positions_exchange_symbol' LIMIT 1",
          )
          .get();
        const hasPositionsUniqueIndex =
          indexRow !== null && indexRow !== undefined;
        if (!hasPositionsUniqueIndex) {
          this.db.exec(dedupePaperPositionsSQL);
          this.db.exec(createPaperPositionsUniqueIndexSQL);
        }

        // Idempotent column migrations for older DB files.
        const addColumn = (sql: string) => {
          try {
            this.db.exec(sql);
          } catch (migrateErr) {
            const msg =
              migrateErr instanceof Error
                ? migrateErr.message
                : String(migrateErr);
            if (!msg.toLowerCase().includes("duplicate column name")) {
              throw migrateErr;
            }
          }
        };
        addColumn(
          "ALTER TABLE paper_ledger_writers ADD COLUMN owner_pid INTEGER",
        );
        addColumn(
          "ALTER TABLE grid_paper_state ADD COLUMN max_position_pct REAL NOT NULL DEFAULT 100",
        );
        addColumn(
          "ALTER TABLE grid_paper_state ADD COLUMN max_drawdown_pct REAL NOT NULL DEFAULT 100",
        );
        addColumn(
          "ALTER TABLE grid_paper_state ADD COLUMN leverage REAL NOT NULL DEFAULT 1",
        );
        addColumn(
          "ALTER TABLE paper_positions ADD COLUMN scaled_out INTEGER NOT NULL DEFAULT 0",
        );
        addColumn(
          "ALTER TABLE paper_positions ADD COLUMN scale_out_price REAL NOT NULL DEFAULT 0",
        );
        addColumn(
          "ALTER TABLE breaker_notifications_pending ADD COLUMN anchor_pending INTEGER NOT NULL DEFAULT 0",
        );
        for (const tableColumn of [
          "grid_paper_state entry_order_id TEXT",
          "grid_paper_state entry_client_oid TEXT",
          "grid_paper_state entry_filled_qty REAL",
          "grid_paper_state entry_fee REAL",
          "grid_paper_state entry_fill_source TEXT",
          "grid_paper_state strategy_config_fingerprint TEXT",
          "grid_paper_state cohort_id TEXT",
          "grid_paper_state candidate_lock_at DATETIME",
          "grid_paper_state dataset_cutoff_at DATETIME",
          "grid_paper_state entry_opened_at DATETIME",
          "grid_paper_state execution_environment TEXT",
          "grid_paper_state initial_capital REAL",
          "grid_paper_trades fill_source TEXT",
          "grid_paper_trades entry_order_id TEXT",
          "grid_paper_trades entry_client_oid TEXT",
          "grid_paper_trades exit_order_id TEXT",
          "grid_paper_trades exit_client_oid TEXT",
          "grid_paper_trades entry_filled_qty REAL",
          "grid_paper_trades exit_filled_qty REAL",
          "grid_paper_trades entry_fee REAL",
          "grid_paper_trades exit_fee REAL",
          "grid_paper_trades realized_pnl_pct REAL",
          "grid_paper_trades strategy_config_fingerprint TEXT",
          "grid_paper_trades cohort_id TEXT",
          "grid_paper_trades candidate_lock_at DATETIME",
          "grid_paper_trades dataset_cutoff_at DATETIME",
          "grid_paper_trades booked_at DATETIME",
          "grid_paper_trades entry_opened_at DATETIME",
          "grid_paper_trades execution_environment TEXT",
          "ladder_paper_trades strategy_config_fingerprint TEXT",
          "ladder_paper_trades cohort_id TEXT",
          "ladder_paper_trades candidate_lock_at DATETIME",
          "ladder_paper_trades dataset_cutoff_at DATETIME",
          "ladder_paper_trades entry_opened_at DATETIME",
          "ladder_paper_trades execution_environment TEXT",
          "ladder_paper_trades fill_source TEXT",
          "ladder_paper_trades entry_order_id TEXT",
          "ladder_paper_trades exit_order_id TEXT",
          "ladder_paper_trades entry_filled_qty REAL",
          "ladder_paper_trades entry_filled_qty_decimal TEXT",
          "ladder_paper_trades exit_filled_qty REAL",
          "ladder_paper_trades exit_filled_qty_decimal TEXT",
          "ladder_paper_trades entry_fee REAL",
          "ladder_paper_trades entry_fee_decimal TEXT",
          "ladder_paper_trades exit_fee REAL",
          "ladder_paper_trades exit_fee_decimal TEXT",
          "ladder_paper_trades booking_pool TEXT",
          "ladder_paper_trades generation INTEGER",
          "breaker_notifications_pending pool TEXT",
        ]) {
          const [table, column, type] = tableColumn.split(" ");
          addColumn(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
        for (const tableColumn of [
          "paper_portfolio capital_decimal TEXT",
          "paper_portfolio peak_capital_decimal TEXT",
          "paper_positions entry_price_decimal TEXT",
          "paper_positions size_decimal TEXT",
          "paper_positions stop_loss_decimal TEXT",
          "paper_positions take_profit_decimal TEXT",
          "paper_positions scale_out_price_decimal TEXT",
          "paper_trades entry_price_decimal TEXT",
          "paper_trades exit_price_decimal TEXT",
          "paper_trades size_decimal TEXT",
          "paper_trades pnl_decimal TEXT",
          "paper_trades pnl_pct_decimal TEXT",
          "paper_start_of_day_capital start_capital_decimal TEXT",
          "grid_paper_state capital_decimal TEXT",
          "grid_paper_state peak_capital_decimal TEXT",
          "grid_paper_state entry_price_decimal TEXT",
          "grid_paper_state entry_filled_qty_decimal TEXT",
          "grid_paper_state entry_fee_decimal TEXT",
          "grid_paper_trades entry_price_decimal TEXT",
          "grid_paper_trades exit_price_decimal TEXT",
          "grid_paper_trades capital_before_decimal TEXT",
          "grid_paper_trades capital_after_decimal TEXT",
          "grid_paper_trades pnl_pct_decimal TEXT",
          "grid_paper_trades entry_filled_qty_decimal TEXT",
          "grid_paper_trades exit_filled_qty_decimal TEXT",
          "grid_paper_trades entry_fee_decimal TEXT",
          "grid_paper_trades exit_fee_decimal TEXT",
          "grid_paper_trades realized_pnl_pct_decimal TEXT",
          "flow_trade_state capital_decimal TEXT",
          "flow_trade_state peak_capital REAL",
          "flow_trade_state peak_capital_decimal TEXT",
          "flow_trade_state partial_filled_qty REAL",
          "flow_trade_state partial_pnl_decimal TEXT",
          "flow_trades entry_price_decimal TEXT",
          "flow_trades exit_price_decimal TEXT",
          "flow_trades qty_decimal TEXT",
          "flow_trades capital_before_decimal TEXT",
          "flow_trades capital_after_decimal TEXT",
          "flow_trades pnl_decimal TEXT",
          "flow_trades pnl_pct_decimal TEXT",
          "flow_trades exit_order_id TEXT",
        ]) {
          const [table, column, type] = tableColumn.split(" ");
          addColumn(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
        // Review 6310696230 (critical): the booking_pool index is created
        // only AFTER the column migration above — on an existing database
        // the CREATE TABLE IF NOT EXISTS left the table without the
        // column, so indexing it in the schema script failed startup
        // forever ("no such column: booking_pool").
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS idx_ladder_paper_trades_booking_pool ON ladder_paper_trades(booking_pool, closed_at DESC)",
        );

        this.migrateStartOfDayCapitalTable();

        // The CREATE TABLE IF NOT EXISTS above cannot add columns to a
        // watchlist table created by an older schema, so check pragma and
        // ALTER in any contract column that is still missing. Guarded per
        // column and re-runnable: only missing columns are touched.
        const watchlistContractColumns = {
          target_ratio: "REAL NOT NULL DEFAULT 1",
          chop_gate_adx: "REAL NOT NULL DEFAULT 0",
          oos_trades: "INTEGER NOT NULL DEFAULT 0",
          fills_per_day: "REAL NOT NULL DEFAULT 0",
          edge_per_trade_pct: "REAL NOT NULL DEFAULT 0",
          volatility: "REAL NOT NULL DEFAULT 0",
          allocated_weight: "REAL NOT NULL DEFAULT 0",
        } satisfies Record<string, string>;
        const existingWatchlistColumns = new Set(
          (
            this.db.query("PRAGMA table_info(watchlist)").all() as Array<{
              name: string;
            }>
          ).map((c) => c.name),
        );
        for (const [column, type] of Object.entries(watchlistContractColumns)) {
          if (!existingWatchlistColumns.has(column)) {
            addColumn(`ALTER TABLE watchlist ADD COLUMN ${column} ${type}`);
          }
        }

        // One-time precision backfill: pre-migration rows have NULL decimal
        // columns and were previously read through the lossy REAL fallback.
        // Copy the REAL values into the decimal columns (idempotent — only
        // NULLs are touched) so every read stays exact. New writes always
        // populate the decimal columns, so after this backfill the REAL
        // columns are never the source of truth for money values.
        // Identifiers are written out literally (never interpolated): the
        // statement list IS the whitelist.
        for (const backfill of [
          "UPDATE paper_portfolio SET capital_decimal = CAST(capital AS TEXT) WHERE capital_decimal IS NULL",
          "UPDATE paper_portfolio SET peak_capital_decimal = CAST(peak_capital AS TEXT) WHERE peak_capital_decimal IS NULL",
          "UPDATE paper_positions SET entry_price_decimal = CAST(entry_price AS TEXT) WHERE entry_price_decimal IS NULL",
          "UPDATE paper_positions SET size_decimal = CAST(size AS TEXT) WHERE size_decimal IS NULL",
          "UPDATE paper_positions SET stop_loss_decimal = CAST(stop_loss AS TEXT) WHERE stop_loss_decimal IS NULL",
          "UPDATE paper_positions SET take_profit_decimal = CAST(take_profit AS TEXT) WHERE take_profit_decimal IS NULL",
          "UPDATE paper_positions SET scale_out_price_decimal = CAST(scale_out_price AS TEXT) WHERE scale_out_price_decimal IS NULL",
          "UPDATE paper_trades SET entry_price_decimal = CAST(entry_price AS TEXT) WHERE entry_price_decimal IS NULL",
          "UPDATE paper_trades SET exit_price_decimal = CAST(exit_price AS TEXT) WHERE exit_price_decimal IS NULL",
          "UPDATE paper_trades SET size_decimal = CAST(size AS TEXT) WHERE size_decimal IS NULL",
          "UPDATE paper_trades SET pnl_decimal = CAST(pnl AS TEXT) WHERE pnl_decimal IS NULL",
          "UPDATE paper_trades SET pnl_pct_decimal = CAST(pnl_pct AS TEXT) WHERE pnl_pct_decimal IS NULL",
          "UPDATE paper_start_of_day_capital SET start_capital_decimal = CAST(start_capital AS TEXT) WHERE start_capital_decimal IS NULL",
          "UPDATE grid_paper_state SET capital_decimal = CAST(capital AS TEXT) WHERE capital_decimal IS NULL",
          "UPDATE grid_paper_state SET peak_capital_decimal = CAST(peak_capital AS TEXT) WHERE peak_capital_decimal IS NULL",
          "UPDATE grid_paper_state SET entry_price_decimal = CAST(entry_price AS TEXT) WHERE entry_price_decimal IS NULL",
          "UPDATE grid_paper_state SET entry_filled_qty_decimal = CAST(entry_filled_qty AS TEXT) WHERE entry_filled_qty_decimal IS NULL",
          "UPDATE grid_paper_state SET entry_fee_decimal = CAST(entry_fee AS TEXT) WHERE entry_fee_decimal IS NULL",
          "UPDATE grid_paper_trades SET entry_price_decimal = CAST(entry_price AS TEXT) WHERE entry_price_decimal IS NULL",
          "UPDATE grid_paper_trades SET exit_price_decimal = CAST(exit_price AS TEXT) WHERE exit_price_decimal IS NULL",
          "UPDATE grid_paper_trades SET capital_before_decimal = CAST(capital_before AS TEXT) WHERE capital_before_decimal IS NULL",
          "UPDATE grid_paper_trades SET capital_after_decimal = CAST(capital_after AS TEXT) WHERE capital_after_decimal IS NULL",
          "UPDATE grid_paper_trades SET pnl_pct_decimal = CAST(pnl_pct AS TEXT) WHERE pnl_pct_decimal IS NULL",
          "UPDATE grid_paper_trades SET entry_filled_qty_decimal = CAST(entry_filled_qty AS TEXT) WHERE entry_filled_qty_decimal IS NULL",
          "UPDATE grid_paper_trades SET exit_filled_qty_decimal = CAST(exit_filled_qty AS TEXT) WHERE exit_filled_qty_decimal IS NULL",
          "UPDATE grid_paper_trades SET entry_fee_decimal = CAST(entry_fee AS TEXT) WHERE entry_fee_decimal IS NULL",
          "UPDATE grid_paper_trades SET exit_fee_decimal = CAST(exit_fee AS TEXT) WHERE exit_fee_decimal IS NULL",
          "UPDATE grid_paper_trades SET realized_pnl_pct_decimal = CAST(realized_pnl_pct AS TEXT) WHERE realized_pnl_pct_decimal IS NULL",
        ]) {
          this.db.exec(backfill);
        }
        this.tablesReady = true;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to create paper-trading tables: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  private migrateStartOfDayCapitalTable(): void {
    // Migrate the pre-pool start-of-day table (PK(date) only) to
    // PK(date, pool). Legacy date-only rows map to the 'paper' pool —
    // the shared signal-portfolio pool (paper + futures both transform
    // portfolio id=1) that read the pre-pool table — NOT a dead
    // 'default' pool nobody reads, which silently re-anchored mid-day
    // upgrades at post-gain capital (review 6299861620 findings 1/6).
    // The whole swap runs in ONE immediate transaction: a crash after
    // DROP but before RENAME used to leave an empty composite table
    // that every retry then skipped, orphaning the copied baselines in
    // `_new` (finding 7). A leftover `_new` from the pre-atomic code
    // is detected and completed (or discarded when the live table
    // already holds rows) inside the same transaction.
    {
      const tableExists = (name: string): boolean =>
        this.db
          .query(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
          )
          .get(name) !== null;
      const rowCount = (name: string): number =>
        (
          this.db.query(`SELECT COUNT(*) AS n FROM ${name}`).get() as {
            n: number;
          }
        ).n;
      const sotdCols = this.db
        .query("PRAGMA table_info(paper_start_of_day_capital)")
        .all() as Array<{ name: string; pk: number }>;
      const pkCount = sotdCols.filter((c) => c.pk > 0).length;
      const hasPool = sotdCols.some((c) => c.name === "pool");
      const needsSwap = sotdCols.length > 0 && (pkCount < 2 || !hasPool);
      const hasStaging = tableExists("paper_start_of_day_capital_new");
      if (needsSwap || hasStaging) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (hasStaging && tableExists("paper_start_of_day_capital")) {
            // Interrupted pre-atomic swap: the staging table holds the
            // copied baselines only when the live table was dropped
            // (the CREATE IF NOT EXISTS above then made an EMPTY
            // composite table). Complete the swap in that case;
            // otherwise the live table is authoritative, drop staging.
            if (
              rowCount("paper_start_of_day_capital") === 0 &&
              rowCount("paper_start_of_day_capital_new") > 0
            ) {
              this.db.exec(`
                DROP TABLE paper_start_of_day_capital;
                ALTER TABLE paper_start_of_day_capital_new
                  RENAME TO paper_start_of_day_capital;
              `);
            } else {
              this.db.exec(
                "DROP TABLE IF EXISTS paper_start_of_day_capital_new",
              );
            }
          }
          if (needsSwap) {
            const colsNow = this.db
              .query("PRAGMA table_info(paper_start_of_day_capital)")
              .all() as Array<{ name: string; pk: number }>;
            const stillNeedsSwap =
              colsNow.length > 0 &&
              (colsNow.filter((c) => c.pk > 0).length < 2 ||
                !colsNow.some((c) => c.name === "pool"));
            if (stillNeedsSwap) {
              const decExpr = colsNow.some(
                (c) => c.name === "start_capital_decimal",
              )
                ? "COALESCE(start_capital_decimal, CAST(start_capital AS TEXT))"
                : "CAST(start_capital AS TEXT)";
              const poolExpr = colsNow.some((c) => c.name === "pool")
                ? "CASE WHEN pool IS NULL OR pool = 'default' THEN 'paper' ELSE pool END"
                : "'paper'";
              this.db.exec(`
                CREATE TABLE paper_start_of_day_capital_new (
                  date TEXT NOT NULL,
                  pool TEXT NOT NULL DEFAULT 'paper',
                  start_capital REAL NOT NULL,
                  start_capital_decimal TEXT,
                  updated_at DATETIME NOT NULL,
                  PRIMARY KEY (date, pool)
                );
                INSERT OR IGNORE INTO paper_start_of_day_capital_new
                  (date, pool, start_capital, start_capital_decimal, updated_at)
                SELECT date, ${poolExpr}, start_capital, ${decExpr}, updated_at
                FROM paper_start_of_day_capital;
                DROP TABLE paper_start_of_day_capital;
                ALTER TABLE paper_start_of_day_capital_new
                  RENAME TO paper_start_of_day_capital;
              `);
            }
          }
          // Databases already migrated by the intermediate build carry
          // their legacy rows under the dead 'default' pool: carry them
          // into the pool that actually reads them ('paper'), first
          // anchor winning, so a mid-day upgrade keeps its baseline.
          this.db.exec(`
            INSERT OR IGNORE INTO paper_start_of_day_capital
              (date, pool, start_capital, start_capital_decimal, updated_at)
            SELECT date, 'paper', start_capital, start_capital_decimal,
              updated_at
            FROM paper_start_of_day_capital WHERE pool = 'default';
            DELETE FROM paper_start_of_day_capital WHERE pool = 'default';
          `);
          this.db.exec("COMMIT");
        } catch (swapErr) {
          this.db.exec("ROLLBACK");
          throw swapErr;
        }
      }
      // Review 6309269704 #10: run the default->paper data migration
      // whenever 'default' rows exist, even when the schema is already
      // current and no staging table is present (an intermediate build
      // could leave exactly that shape, orphaning the baseline). An
      // existing 'paper' row wins (INSERT OR IGNORE).
      if (
        tableExists("paper_start_of_day_capital") &&
        this.db
          .query("PRAGMA table_info(paper_start_of_day_capital)")
          .all()
          .some((c) => (c as { name: string }).name === "pool")
      ) {
        this.db.exec(`
          INSERT OR IGNORE INTO paper_start_of_day_capital
            (date, pool, start_capital, start_capital_decimal, updated_at)
          SELECT date, 'paper', start_capital, start_capital_decimal,
            updated_at
          FROM paper_start_of_day_capital WHERE pool = 'default';
          DELETE FROM paper_start_of_day_capital WHERE pool = 'default';
        `);
      }
    }
  }

  getOpenPosition(
    exchange: string,
    symbol: string,
  ): Effect.Effect<PaperPosition | null, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT id, exchange, symbol, timeframe, side,
                    COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                    COALESCE(size_decimal, CAST(size AS TEXT)) AS size_value,
                    COALESCE(stop_loss_decimal, CAST(stop_loss AS TEXT)) AS stop_loss_value,
                    COALESCE(take_profit_decimal, CAST(take_profit AS TEXT)) AS take_profit_value,
                    opened_at, signal_id, scaled_out,
                    COALESCE(scale_out_price_decimal, CAST(scale_out_price AS TEXT)) AS scale_out_price_value
             FROM paper_positions
             WHERE exchange = ? AND symbol = ?`,
          )
          .get(exchange, symbol) as {
          id: string;
          exchange: string;
          symbol: string;
          timeframe: string;
          side: string;
          entry_price_value: string;
          size_value: string;
          stop_loss_value: string;
          opened_at: string;
          signal_id: string;
          scaled_out: number;
          take_profit_value: string;
          scale_out_price_value: string;
        } | null;

        if (!row) return null;

        return {
          id: row.id,
          exchange: row.exchange,
          symbol: row.symbol,
          timeframe: row.timeframe,
          side: row.side as PaperPosition["side"],
          entryPrice: new Decimal(row.entry_price_value),
          size: new Decimal(row.size_value),
          stopLoss: new Decimal(row.stop_loss_value),
          takeProfit: new Decimal(row.take_profit_value),
          openedAt: new Date(row.opened_at),
          signalId: row.signal_id,
          scaledOut: Boolean(row.scaled_out),
          scaleOutPrice: new Decimal(row.scale_out_price_value),
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load open position: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveOpenPosition(
    position: PaperPosition,
    preEntryCapital?: Decimal,
    pool?: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // OD3: anchor the entry day with the pre-fee capital in the same
        // transaction as the position write — the entry fee is the first
        // write that changes shared capital, and reads stay side-effect
        // free. First anchor wins, so a same-day close keeps this value.
        this.db.transaction(() => {
          if (preEntryCapital !== undefined) {
            this.ensureStartOfDayCapital(
              position.openedAt.toISOString().slice(0, 10),
              preEntryCapital,
              pool ?? "paper",
            );
          }
          this.insertOpenPositionRow(position);
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save open position: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  private insertOpenPositionRow(position: PaperPosition): void {
    this.db
      .query(
        `INSERT INTO paper_positions
            (id, exchange, symbol, timeframe, side, entry_price, size, stop_loss, take_profit,
             entry_price_decimal, size_decimal, stop_loss_decimal, take_profit_decimal,
             opened_at, signal_id, scaled_out, scale_out_price, scale_out_price_decimal)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(exchange, symbol) DO UPDATE SET
               id = excluded.id,
               timeframe = excluded.timeframe,
               side = excluded.side,
               entry_price = excluded.entry_price,
               size = excluded.size,
               stop_loss = excluded.stop_loss,
               take_profit = excluded.take_profit,
               entry_price_decimal = excluded.entry_price_decimal,
               size_decimal = excluded.size_decimal,
               stop_loss_decimal = excluded.stop_loss_decimal,
               take_profit_decimal = excluded.take_profit_decimal,
               opened_at = excluded.opened_at,
               signal_id = excluded.signal_id,
               scaled_out = excluded.scaled_out,
               scale_out_price = excluded.scale_out_price,
               scale_out_price_decimal = excluded.scale_out_price_decimal`,
      )
      .run(
        position.id,
        position.exchange,
        position.symbol,
        position.timeframe,
        position.side,
        toNumber(position.entryPrice),
        toNumber(position.size),
        toNumber(position.stopLoss),
        toNumber(position.takeProfit),
        position.entryPrice.toString(),
        position.size.toString(),
        position.stopLoss.toString(),
        position.takeProfit.toString(),
        position.openedAt.toISOString(),
        position.signalId,
        position.scaledOut ? 1 : 0,
        toNumber(position.scaleOutPrice),
        position.scaleOutPrice.toString(),
      );
  }

  closePosition(
    position: PaperPosition,
    exitPrice: Decimal,
    exitReason: PaperTrade["exitReason"],
    closedAt: Date,
    preTradeCapital: Decimal,
    pool: string = "paper",
  ): Effect.Effect<PaperTrade, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // Fail closed (re-review finding 12): a close without its pre-trade
        // capital must not succeed anchorless when no portfolio row exists.
        if (!preTradeCapital || !preTradeCapital.isFinite()) {
          throw new Error(
            "closePosition requires preTradeCapital (pre-trade capital) to anchor the UTC day",
          );
        }
        const entryPrice = position.entryPrice;
        const exitPriceDec = exitPrice;
        const size = position.size;
        const priceDiff =
          position.side === "long"
            ? exitPriceDec.minus(entryPrice)
            : entryPrice.minus(exitPriceDec);
        const pnl = priceDiff.times(size);
        const pnlPct = pnl.div(entryPrice.times(size)).times(100);
        const tradeId = `paper-trade-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // Wrap trade insertion and position deletion in a transaction so the
        // close is atomic. The day anchor lands in the same transaction with
        // the PRE-trade capital (PR #490 finding 4): without it, a day whose
        // first trade is this close has no baseline row, and later reads
        // return the already-reduced capital, excluding this loss.
        this.db.transaction(() => {
          this.ensureStartOfDayCapital(
            closedAt.toISOString().slice(0, 10),
            preTradeCapital,
            pool,
          );
          const insert = this.db.query(
            `INSERT INTO paper_trades
             (id, exchange, symbol, timeframe, side, entry_price, exit_price, size, pnl, pnl_pct,
              entry_price_decimal, exit_price_decimal, size_decimal, pnl_decimal, pnl_pct_decimal,
              exit_reason, opened_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          insert.run(
            tradeId,
            position.exchange,
            position.symbol,
            position.timeframe,
            position.side,
            toNumber(position.entryPrice),
            toNumber(exitPrice),
            toNumber(position.size),
            toNumber(pnl),
            toNumber(pnlPct),
            position.entryPrice.toString(),
            exitPrice.toString(),
            position.size.toString(),
            pnl.toString(),
            pnlPct.toString(),
            exitReason,
            position.openedAt.toISOString(),
            closedAt.toISOString(),
          );

          this.db
            .query("DELETE FROM paper_positions WHERE id = ?")
            .run(position.id);
        })();

        return {
          id: tradeId,
          exchange: position.exchange,
          symbol: position.symbol,
          timeframe: position.timeframe,
          side: position.side,
          entryPrice: position.entryPrice,
          exitPrice,
          size: position.size,
          pnl,
          pnlPct,
          exitReason,
          openedAt: position.openedAt,
          closedAt,
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to close position: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  scaleOutPosition(
    position: PaperPosition,
    exitPrice: Decimal,
    scaleOutPct: number,
    closedAt: Date,
    preTradeCapital: Decimal,
    pool: string = "paper",
  ): Effect.Effect<
    { readonly trade: PaperTrade; readonly updatedPosition: PaperPosition },
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const pct = Math.max(0, Math.min(100, scaleOutPct));
        const partialSize = position.size.times(pct / 100);
        if (partialSize.lessThanOrEqualTo(0)) {
          throw new Error("scale-out size must be positive");
        }

        const entryPrice = position.entryPrice;
        const exitPriceDec = exitPrice;
        const priceDiff =
          position.side === "long"
            ? exitPriceDec.minus(entryPrice)
            : entryPrice.minus(exitPriceDec);
        const pnl = priceDiff.times(partialSize);
        const pnlPct = pnl.div(entryPrice.times(partialSize)).times(100);
        const remainingSize = position.size.minus(partialSize);
        const tradeId = `paper-trade-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // Fail closed (re-review finding 12), same as closePosition.
        if (!preTradeCapital || !preTradeCapital.isFinite()) {
          throw new Error(
            "scaleOutPosition requires preTradeCapital (pre-trade capital) to anchor the UTC day",
          );
        }
        this.db.transaction(() => {
          // Anchor the day with pre-trade capital, same as closePosition
          // (PR #490 finding 4).
          this.ensureStartOfDayCapital(
            closedAt.toISOString().slice(0, 10),
            preTradeCapital,
            pool,
          );
          const insert = this.db.query(
            `INSERT INTO paper_trades
             (id, exchange, symbol, timeframe, side, entry_price, exit_price, size, pnl, pnl_pct,
              entry_price_decimal, exit_price_decimal, size_decimal, pnl_decimal, pnl_pct_decimal,
              exit_reason, opened_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          insert.run(
            tradeId,
            position.exchange,
            position.symbol,
            position.timeframe,
            position.side,
            toNumber(position.entryPrice),
            toNumber(exitPrice),
            toNumber(partialSize),
            toNumber(pnl),
            toNumber(pnlPct),
            position.entryPrice.toString(),
            exitPrice.toString(),
            partialSize.toString(),
            pnl.toString(),
            pnlPct.toString(),
            "scale_out",
            position.openedAt.toISOString(),
            closedAt.toISOString(),
          );

          this.db
            .query(
              `UPDATE paper_positions
               SET size = ?, stop_loss = ?, size_decimal = ?, stop_loss_decimal = ?, scaled_out = 1
               WHERE id = ?`,
            )
            .run(
              toNumber(remainingSize),
              toNumber(position.entryPrice),
              remainingSize.toString(),
              position.entryPrice.toString(),
              position.id,
            );
        })();

        const trade: PaperTrade = {
          id: tradeId,
          exchange: position.exchange,
          symbol: position.symbol,
          timeframe: position.timeframe,
          side: position.side,
          entryPrice: position.entryPrice,
          exitPrice,
          size: partialSize,
          pnl,
          pnlPct,
          exitReason: "scale_out",
          openedAt: position.openedAt,
          closedAt,
        };
        const updatedPosition: PaperPosition = {
          ...position,
          size: remainingSize,
          stopLoss: position.entryPrice,
          scaledOut: true,
        };
        return { trade, updatedPosition };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to scale out position: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getPortfolio(): Effect.Effect<
    { readonly capital: Decimal; readonly peakCapital: Decimal },
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_capital_value
             FROM paper_portfolio WHERE id = 1`,
          )
          .get() as {
          capital_value: string;
          peak_capital_value: string;
        } | null;

        // No row yet = fresh portfolio: report 0/0 so engines can seed
        // initialCapital exactly once and distinguish a blown account
        // (capital <= 0 with positive peak) that must stay terminal.
        return row
          ? {
              capital: new Decimal(row.capital_value),
              peakCapital: new Decimal(row.peak_capital_value),
            }
          : { capital: new Decimal(0), peakCapital: new Decimal(0) };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load portfolio: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  setPortfolio(
    capital: Decimal,
    peakCapital: Decimal,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // Hold polls re-save identical capital/peak every iteration; the
        // upsert's WAL commit is pure write amplification (updated_at is
        // never read). Compare against the stored row (Decimal equality,
        // cross-process safe) and skip the write when unchanged.
        const current = this.db
          .query(
            `SELECT COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_capital_value
             FROM paper_portfolio WHERE id = 1`,
          )
          .get() as {
          capital_value: string;
          peak_capital_value: string;
        } | null;
        if (
          current !== null &&
          new Decimal(current.capital_value).equals(capital) &&
          new Decimal(current.peak_capital_value).equals(peakCapital)
        ) {
          return;
        }
        this.db
          .query(
            `INSERT INTO paper_portfolio
             (id, capital, peak_capital, capital_decimal, peak_capital_decimal, updated_at)
             VALUES (1, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               capital = excluded.capital,
               peak_capital = excluded.peak_capital,
               capital_decimal = excluded.capital_decimal,
               peak_capital_decimal = excluded.peak_capital_decimal,
               updated_at = excluded.updated_at`,
          )
          .run(
            toNumber(capital),
            toNumber(peakCapital),
            capital.toString(),
            peakCapital.toString(),
            new Date().toISOString(),
          );
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save portfolio: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listRecentTrades(
    limit: number,
  ): Effect.Effect<readonly PaperTrade[], PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT id, exchange, symbol, timeframe, side,
                    COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                    COALESCE(exit_price_decimal, CAST(exit_price AS TEXT)) AS exit_price_value,
                    COALESCE(size_decimal, CAST(size AS TEXT)) AS size_value,
                    COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value,
                    COALESCE(pnl_pct_decimal, CAST(pnl_pct AS TEXT)) AS pnl_pct_value,
                    exit_reason, opened_at, closed_at
             FROM paper_trades
             ORDER BY closed_at DESC
             LIMIT ?`,
          )
          .all(limit) as Array<{
          id: string;
          exchange: string;
          symbol: string;
          timeframe: string;
          side: string;
          entry_price_value: string;
          exit_price_value: string;
          size_value: string;
          pnl_value: string;
          pnl_pct_value: string;
          exit_reason: string;
          opened_at: string;
          closed_at: string;
        }>;

        return rows.map((r) => ({
          id: r.id,
          exchange: r.exchange,
          symbol: r.symbol,
          timeframe: r.timeframe,
          side: r.side as PaperPosition["side"],
          entryPrice: new Decimal(r.entry_price_value),
          exitPrice: new Decimal(r.exit_price_value),
          size: new Decimal(r.size_value),
          pnl: new Decimal(r.pnl_value),
          pnlPct: new Decimal(r.pnl_pct_value),
          exitReason: r.exit_reason as PaperTrade["exitReason"],
          openedAt: new Date(r.opened_at),
          closedAt: new Date(r.closed_at),
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list trades: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  countTradesForDate(
    date: Date,
    pool?: string,
  ): Effect.Effect<number, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // Pool-scoped count (finding 8): the daily trade limit must count
        // the same ledger the baseline/PnL reads measure. 'futures' is the
        // legacy alias of the shared signal pool ('paper' — both engines
        // transform portfolio id=1). Omitted = legacy aggregate.
        const scoped = normalizeCapitalPool(pool);
        const tables =
          scoped === undefined
            ? ["paper_trades", "grid_paper_trades", "flow_trades"]
            : [capitalPoolTradeTable(scoped)];
        // Grid closes carry a wall-clock booking instant (booked_at) separate
        // from the deterministic fill timestamp (closed_at): replay closes
        // book "now" while their fill timestamp stays historical.
        const union = tables
          .map((t) =>
            t === "grid_paper_trades"
              ? `SELECT COALESCE(booked_at, closed_at) AS closed_at FROM ${t}`
              : `SELECT closed_at FROM ${t}`,
          )
          .join(" UNION ALL ");
        // Half-open UTC day range (review 6309269704 #13): an indexed
        // range on closed_at instead of wrapping the column in date().
        const dateKey = date.toISOString().slice(0, 10);
        const dayStart = `${dateKey}T00:00:00.000Z`;
        const nextDayStart = `${new Date(Date.parse(dayStart) + 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
        // Per-account flow pools (review 6312368739 #13): count only this
        // (exchange, symbol) account's flow trades.
        const flowAccount =
          scoped === undefined ? undefined : flowPoolAccount(scoped);
        if (flowAccount !== undefined) {
          const row = this.db
            .query(
              `SELECT COUNT(*) AS count
               FROM flow_trades
               WHERE closed_at >= ? AND closed_at < ? AND exchange = ? AND symbol = ?`,
            )
            .get(
              dayStart,
              nextDayStart,
              flowAccount.exchange,
              flowAccount.symbol,
            ) as {
            count: number;
          } | null;
          return row?.count ?? 0;
        }
        // Per-watchlist ladder pools (review 6309770193 #1): count only
        // this watchlist's member partitions, never a sibling watchlist's.
        const ladderMembers =
          scoped === undefined ? undefined : ladderPoolMembers(scoped);
        if (ladderMembers !== undefined && scoped !== undefined) {
          const filter = ladderMemberFilter(scoped, ladderMembers);
          const row = this.db
            .query(
              `SELECT COUNT(*) AS count
               FROM ladder_paper_trades
               WHERE closed_at >= ? AND closed_at < ? AND (${filter.clause})`,
            )
            .get(dayStart, nextDayStart, ...filter.params) as {
            count: number;
          } | null;
          return row?.count ?? 0;
        }
        const row = this.db
          .query(
            `SELECT COUNT(*) AS count
             FROM (${union}) AS scoped_trades
             WHERE closed_at >= ? AND closed_at < ?`,
          )
          .get(dayStart, nextDayStart) as { count: number } | null;
        return row?.count ?? 0;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to count trades: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getTodayRealizedPnl(
    date?: Date,
    pool?: string,
  ): Effect.Effect<Decimal, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // One explicit UTC day key for every leg (finding 11): defaulting to
        // JS today (UTC ISO) matches SQLite date('now') without consulting
        // two clocks; callers may pin a day for tests/replays.
        const dateKey = (date ?? new Date()).toISOString().slice(0, 10);
        return this.todayRealizedPnlSync(dateKey, pool);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load today PnL: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /** Synchronous scoped booked-PnL read for one UTC day (the body of
   *  getTodayRealizedPnl, shared with the start-of-day derivation). */
  private todayRealizedPnlSync(dateKey: string, pool?: string): Decimal {
    // Half-open UTC day range bounds (#13 above): indexed predicate,
    // writers store ISO UTC closed_at. Bind both reads identically.
    const dayStart = `${dateKey}T00:00:00.000Z`;
    const nextDayStart = `${new Date(Date.parse(dayStart) + 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
    // Pool scope (finding 8): baseline and PnL must measure the SAME
    // account. A pool key reads only its own ledger — Flow's guard
    // must not see a Grid gain offset its flow loss, and the ladder
    // guard must see its own ladder ledger (previously excluded).
    // Omitted pool keeps the legacy aggregate for reporting callers.
    const scoped = normalizeCapitalPool(pool);
    const readPnlRows = (
      table: string,
      members?: readonly LadderPoolMember[],
      pool?: string,
    ): Decimal => {
      // Per-watchlist ladder pools sum only trades BOOKED under
      // that exact pool (review 6310298142 #5; member partitions
      // review 6309770193 #1) via the bounded json_each scope (#9).
      const filter =
        members === undefined || pool === undefined
          ? undefined
          : ladderMemberFilter(pool, members);
      const rows = this.db
        .query(
          `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
               FROM ${table} WHERE closed_at >= ? AND closed_at < ?${filter === undefined ? "" : ` AND (${filter.clause})`}`,
        )
        .all(
          dayStart,
          nextDayStart,
          ...(filter === undefined ? [] : filter.params),
        ) as Array<{ pnl_value: string }>;
      return rows.reduce(
        (total, row) => total.plus(new Decimal(row.pnl_value)),
        money(0),
      );
    };
    const readGridPnl = (): Decimal => {
      const rows = this.db
        .query(
          `SELECT
                 COALESCE(capital_after_decimal, CAST(capital_after AS TEXT)) AS capital_after_value,
                 COALESCE(capital_before_decimal, CAST(capital_before AS TEXT)) AS capital_before_value
               FROM grid_paper_trades
               WHERE COALESCE(booked_at, closed_at) >= ?
                 AND COALESCE(booked_at, closed_at) < ?`,
        )
        .all(dayStart, nextDayStart) as Array<{
        capital_after_value: string;
        capital_before_value: string;
      }>;
      return rows.reduce(
        (total, row) =>
          total
            .plus(new Decimal(row.capital_after_value))
            .minus(new Decimal(row.capital_before_value)),
        money(0),
      );
    };
    if (scoped !== undefined) {
      if (scoped === "grid") return readGridPnl();
      // Per-account flow scope (#13): only this exchange+symbol
      // account's realized PnL, matching its own day anchor.
      const flowAccount = flowPoolAccount(scoped);
      if (flowAccount !== undefined) {
        const rows = this.db
          .query(
            `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
                 FROM flow_trades
                 WHERE closed_at >= ? AND closed_at < ? AND exchange = ? AND symbol = ?`,
          )
          .all(
            dayStart,
            nextDayStart,
            flowAccount.exchange,
            flowAccount.symbol,
          ) as Array<{ pnl_value: string }>;
        return rows.reduce(
          (total, row) => total.plus(new Decimal(row.pnl_value)),
          money(0),
        );
      }
      return readPnlRows(
        capitalPoolTradeTable(scoped),
        ladderPoolMembers(scoped),
        scoped,
      );
    }
    return readGridPnl()
      .plus(readPnlRows("paper_trades"))
      .plus(readPnlRows("flow_trades"));
  }

  getStartOfDayCapital(
    date: Date,
    currentCapital: Decimal,
    // Review 6309770193 (G): the default pool is "paper" — the pool the
    // default->paper migration moved legacy "default" rows into and the
    // pool the position writers anchor under. A "default" read here used
    // to miss every migrated row and return the fallback instead.
    pool: string = "paper",
  ): Effect.Effect<Decimal, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const dateKey = date.toISOString().slice(0, 10);
        const row = this.db
          .query(
            `SELECT COALESCE(start_capital_decimal, CAST(start_capital AS TEXT)) AS start_capital_value
             FROM paper_start_of_day_capital WHERE date = ? AND pool = ?`,
          )
          .get(dateKey, normalizeCapitalPool(pool) ?? pool) as {
          start_capital_value: string;
        } | null;
        if (row) return new Decimal(row.start_capital_value);
        // No stored anchor: derive the day opening from the booked
        // capital in hand minus today's BOOKED PnL for this pool
        // (review 6315242773 #7). Returning the capital unchanged
        // compared the first pending loss of the day against a
        // post-model balance that already deducted a modeled close
        // (99.45), shrinking a 2% threshold below the confirmed loss
        // (1.99) that the true opening (100) allows. Callers pass
        // BOOKED capital (the ladder executor passes its pre-batch
        // snapshot, never the post-modeling balance; pending closes
        // are not booked and never enter this subtraction). When no
        // trade booked today the subtraction is zero and the capital
        // in hand IS the opening, as before. The anchor row itself is
        // still written only by the first trade's recording path
        // (ensureStartOfDayCapital) — writing it here made the
        // baseline depend on which engine asked first (RISK-03c).
        return currentCapital.minus(this.todayRealizedPnlSync(dateKey, pool));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load start-of-day capital: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getAnchoredStartOfDayCapital(
    date: Date,
    pool: string = "paper",
  ): Effect.Effect<Decimal | null, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () =>
        this.startOfDayCapitalValue(date.toISOString().slice(0, 10), pool),
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load anchored start-of-day capital: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getGridState(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<GridPaperState | null, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT exchange, symbol, timeframe, initial_capital,
                    COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_capital_value,
                    paused, side,
                    COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                    entry_order_id, entry_client_oid,
                    COALESCE(entry_filled_qty_decimal, CAST(entry_filled_qty AS TEXT)) AS entry_filled_qty_value,
                    COALESCE(entry_fee_decimal, CAST(entry_fee AS TEXT)) AS entry_fee_value,
                    entry_fill_source,
                    strategy_config_fingerprint, cohort_id, candidate_lock_at,
                    dataset_cutoff_at, entry_opened_at, execution_environment,
                    grid_step_pct, grid_max_grids, grid_pause_after_loss_bars,
                    fee_pct, slippage_bps, trend_filter_period, max_position_pct,
                    max_drawdown_pct, leverage, killed, last_timestamp, updated_at
             FROM grid_paper_state
             WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
          )
          .get(exchange, symbol, timeframe) as {
          exchange: string;
          symbol: string;
          timeframe: string;
          initial_capital: number | null;
          capital_value: string;
          peak_capital_value: string;
          paused: number;
          side: string | null;
          entry_price_value: string | null;
          entry_order_id: string | null;
          entry_client_oid: string | null;
          entry_filled_qty_value: string | null;
          entry_fee_value: string | null;
          entry_fill_source: "simulated" | "live" | null;
          strategy_config_fingerprint: string | null;
          cohort_id: string | null;
          candidate_lock_at: string | null;
          dataset_cutoff_at: string | null;
          entry_opened_at: string | null;
          execution_environment:
            | "bitget-demo"
            | "bitget-live"
            | "bybit-demo"
            | "bybit-live"
            | null;
          grid_step_pct: number;
          grid_max_grids: number;
          grid_pause_after_loss_bars: number;
          fee_pct: number;
          slippage_bps: number;
          trend_filter_period: number;
          max_position_pct: number;
          max_drawdown_pct: number;
          leverage: number;
          killed: number;
          last_timestamp: string | null;
          updated_at: string;
        } | null;

        if (!row) return null;

        return {
          exchange: row.exchange,
          symbol: row.symbol,
          timeframe: row.timeframe,
          initialCapital: row.initial_capital ?? undefined,
          capital: new Decimal(row.capital_value),
          peakCapital: new Decimal(row.peak_capital_value),
          paused: row.paused,
          side: (row.side as GridPaperState["side"]) ?? null,
          entryPrice: new Decimal(row.entry_price_value ?? 0),
          entryOrderId: row.entry_order_id ?? undefined,
          entryClientOid: row.entry_client_oid ?? undefined,
          entryFilledQty: row.entry_filled_qty_value
            ? new Decimal(row.entry_filled_qty_value)
            : undefined,
          entryFee: row.entry_fee_value
            ? new Decimal(row.entry_fee_value)
            : undefined,
          entryFillSource: row.entry_fill_source ?? undefined,
          strategyConfigFingerprint:
            row.strategy_config_fingerprint ?? undefined,
          cohortId: row.cohort_id ?? undefined,
          candidateLockAt: row.candidate_lock_at
            ? new Date(row.candidate_lock_at)
            : undefined,
          datasetCutoffAt: row.dataset_cutoff_at
            ? new Date(row.dataset_cutoff_at)
            : undefined,
          entryOpenedAt: row.entry_opened_at
            ? new Date(row.entry_opened_at)
            : undefined,
          executionEnvironment: row.execution_environment ?? undefined,
          gridStepPct: row.grid_step_pct,
          gridMaxGrids: row.grid_max_grids,
          gridPauseAfterLossBars: row.grid_pause_after_loss_bars,
          feePct: row.fee_pct,
          slippageBps: row.slippage_bps,
          trendFilterPeriod: row.trend_filter_period,
          maxPositionPct: row.max_position_pct,
          maxDrawdownPct: row.max_drawdown_pct,
          leverage: row.leverage,
          killed: Boolean(row.killed),
          lastTimestamp: row.last_timestamp
            ? new Date(row.last_timestamp)
            : null,
          updatedAt: new Date(row.updated_at),
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load grid paper state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveGridState(
    state: GridPaperState,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .transaction(() => {
            this.claimGridLedgerWriterInTx(
              state.exchange,
              state.symbol,
              state.timeframe,
            );
            this.upsertGridStateRow(state);
          })
          .immediate();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save grid paper state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getLadderState(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<
    LadderPaperState | null,
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT state_json FROM ladder_paper_state
             WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
          )
          .get(exchange, symbol, timeframe) as { state_json: string } | null;
        if (!row) return null;
        const parsed = parseJsonColumn<LadderStateJson>(
          row.state_json,
          "ladder_paper_state.state_json",
        );
        return {
          exchange: parsed.exchange,
          symbol: parsed.symbol,
          timeframe: parsed.timeframe,
          initialCapital: parsed.initialCapital,
          capital: new Decimal(parsed.capital),
          peakCapital: new Decimal(parsed.peakCapital),
          totalWins: parsed.totalWins,
          totalLosses: parsed.totalLosses,
          longRungs: parsed.longRungs.map((r) => ({
            rungIndex: r.rungIndex,
            side: r.side,
            level: r.level,
            step: r.step,
            filled: r.filled,
            entryPrice: r.entryPrice,
            entryBar: r.entryBar,
            entryTimestamp: r.entryTimestamp,
            filledQty: r.filledQty,
            filledQtyExact: r.filledQtyExact,
            remainingQtyExact: r.remainingQtyExact,
            partialExitQtyExact: r.partialExitQtyExact,
            partialExitComponentExact: r.partialExitComponentExact,
            partialExitFeeExact: r.partialExitFeeExact,
            partialCloseOrderId: r.partialCloseOrderId,
            partialCloseOrderQtyExact: r.partialCloseOrderQtyExact,
            partialCloseOrderNotionalExact: r.partialCloseOrderNotionalExact,
            partialCloseOrderFeeExact: r.partialCloseOrderFeeExact,
            partialCloseTriggerTimestamp: r.partialCloseTriggerTimestamp,
            partialCloseReason: r.partialCloseReason,
            partialClosePauseEligible: r.partialClosePauseEligible,
            entryFillSource: r.entryFillSource,
            entryOrderId: r.entryOrderId,
            entryFee: r.entryFee === undefined ? undefined : money(r.entryFee),
            bracketPending: r.bracketPending,
            bracketTakeProfit: r.bracketTakeProfit,
            bracketStopLoss: r.bracketStopLoss,
            positionFraction: r.positionFraction,
          })),
          shortRungs: parsed.shortRungs.map((r) => ({
            rungIndex: r.rungIndex,
            side: r.side,
            level: r.level,
            step: r.step,
            filled: r.filled,
            entryPrice: r.entryPrice,
            entryBar: r.entryBar,
            entryTimestamp: r.entryTimestamp,
            filledQty: r.filledQty,
            filledQtyExact: r.filledQtyExact,
            remainingQtyExact: r.remainingQtyExact,
            partialExitQtyExact: r.partialExitQtyExact,
            partialExitComponentExact: r.partialExitComponentExact,
            partialExitFeeExact: r.partialExitFeeExact,
            partialCloseOrderId: r.partialCloseOrderId,
            partialCloseOrderQtyExact: r.partialCloseOrderQtyExact,
            partialCloseOrderNotionalExact: r.partialCloseOrderNotionalExact,
            partialCloseOrderFeeExact: r.partialCloseOrderFeeExact,
            partialCloseTriggerTimestamp: r.partialCloseTriggerTimestamp,
            partialCloseReason: r.partialCloseReason,
            partialClosePauseEligible: r.partialClosePauseEligible,
            entryFillSource: r.entryFillSource,
            entryOrderId: r.entryOrderId,
            entryFee: r.entryFee === undefined ? undefined : money(r.entryFee),
            bracketPending: r.bracketPending,
            bracketTakeProfit: r.bracketTakeProfit,
            bracketStopLoss: r.bracketStopLoss,
            positionFraction: r.positionFraction,
          })),
          longBase: parsed.longBase,
          shortBase: parsed.shortBase,
          paused: parsed.paused,
          gridStepPct: parsed.gridStepPct,
          gridMaxGrids: parsed.gridMaxGrids,
          gridPauseAfterLossBars: parsed.gridPauseAfterLossBars,
          rungs: parsed.rungs,
          targetRatio: parsed.targetRatio,
          onlyWithTrend: parsed.onlyWithTrend,
          chopGateAdxThreshold: parsed.chopGateAdxThreshold,
          maxHoldBars: parsed.maxHoldBars,
          stopRatio: parsed.stopRatio ?? 0,
          conservativeIntrabar: parsed.conservativeIntrabar ?? true,
          lastTimestamp: parsed.lastTimestamp
            ? new Date(parsed.lastTimestamp)
            : null,
          updatedAt: new Date(parsed.updatedAt),
          stateGeneration: parsed.stateGeneration,
          generationStartedAt: parsed.generationStartedAt,
          checkpointRevision: parsed.checkpointRevision,
          exitOnlyCandles: mergeExitOnlyCandles(parsed.exitOnlyCandles),
          pauseConsumedCandles: mergeExitOnlyCandles(
            parsed.pauseConsumedCandles,
          ),
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load ladder paper state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * Recovery-write guard (reviews 6314609318 #6, 6314892115 #5/#6): a
   * replayed close snapshot must never replace a NEWER canonical state
   * row (e.g. a confirmed-entry checkpoint committed after the recovery
   * payload was persisted). Newness is the monotonic checkpoint
   * REVISION assigned per upsert — never wall-clock `updatedAt`, whose
   * millisecond ties silently dropped same-ms confirmed entries, and
   * never a replay write's stale snapshot timestamp (the upsert keeps
   * max(stored, incoming) + 1, so the revision a replay merged onto
   * survives every subsequent replay). Legacy rows without revisions
   * fall back to `updatedAt`. The cursor guard keeps a normal batch
   * commit (whose advanced cursor legitimately follows its entry
   * checkpoint at the same timestamp/revision base) from being
   * overlaid by that checkpoint: only a stored row at-or-ahead of the
   * incoming cursor can be the unmerged checkpoint. When the stored
   * row is newer, overlay every stored rung not closed by this
   * booking's trades onto the passed state by rung lifetime (same
   * slot newer version wins; a different lifetime in the slot
   * replaces), take that side's base, the later cursor, the union of
   * exit-only markers, and the longer pause. Caller supplies the
   * transaction boundary; the passed state wins everywhere else (its
   * booked trades' capital/counters are authoritative).
   */
  private ladderStateForRecoveryWrite(
    state: LadderPaperState,
    trades: readonly LadderPaperTrade[],
  ): LadderPaperState {
    const row = this.db
      .query(
        `SELECT state_json FROM ladder_paper_state
         WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
      )
      .get(state.exchange, state.symbol, state.timeframe) as {
      state_json: string;
    } | null;
    if (!row) return state;
    const stored = parseJsonColumn<LadderStateJson>(
      row.state_json,
      "ladder_paper_state.state_json",
    );
    const storedRevision = stored.checkpointRevision ?? 0;
    if (!ladderStoredRowIsNewerCheckpoint(stored, storedRevision, state)) {
      return state;
    }
    const toRung = (r: LadderRungJson): LadderPaperRungState => ({
      rungIndex: r.rungIndex,
      side: r.side,
      level: r.level,
      step: r.step,
      filled: r.filled,
      entryPrice: r.entryPrice,
      entryBar: r.entryBar,
      entryTimestamp: r.entryTimestamp,
      filledQty: r.filledQty,
      filledQtyExact: r.filledQtyExact,
      remainingQtyExact: r.remainingQtyExact,
      partialExitQtyExact: r.partialExitQtyExact,
      partialExitComponentExact: r.partialExitComponentExact,
      partialExitFeeExact: r.partialExitFeeExact,
      partialCloseOrderId: r.partialCloseOrderId,
      partialCloseOrderQtyExact: r.partialCloseOrderQtyExact,
      partialCloseOrderNotionalExact: r.partialCloseOrderNotionalExact,
      partialCloseOrderFeeExact: r.partialCloseOrderFeeExact,
      partialCloseTriggerTimestamp: r.partialCloseTriggerTimestamp,
      partialCloseReason: r.partialCloseReason,
      partialClosePauseEligible: r.partialClosePauseEligible,
      entryFillSource: r.entryFillSource,
      entryOrderId: r.entryOrderId,
      entryFee: r.entryFee === undefined ? undefined : money(r.entryFee),
      bracketPending: r.bracketPending,
      bracketTakeProfit: r.bracketTakeProfit,
      bracketStopLoss: r.bracketStopLoss,
      positionFraction: r.positionFraction,
    });
    const matchesTrade = (
      rung: LadderRungJson,
      trade: LadderPaperTrade,
    ): boolean => {
      if (rung.side !== trade.side || rung.rungIndex !== trade.rungIndex) {
        return false;
      }
      if (trade.entryOrderId !== undefined && rung.entryOrderId !== undefined) {
        return trade.entryOrderId === rung.entryOrderId;
      }
      const tradeEntryTs = trade.openedAt.getTime();
      if (tradeEntryTs > 0 && rung.entryTimestamp > 0) {
        return tradeEntryTs === rung.entryTimestamp;
      }
      return true;
    };
    const sameLifetime = (
      a: LadderPaperRungState,
      b: LadderRungJson,
    ): boolean => {
      if (a.side !== b.side || a.rungIndex !== b.rungIndex) return false;
      if (a.entryOrderId !== undefined && b.entryOrderId !== undefined) {
        return a.entryOrderId === b.entryOrderId;
      }
      if (a.entryTimestamp > 0 && b.entryTimestamp > 0) {
        return a.entryTimestamp === b.entryTimestamp;
      }
      return true;
    };
    const longRungs: LadderPaperRungState[] = state.longRungs.map((r) => ({
      ...r,
    }));
    const shortRungs: LadderPaperRungState[] = state.shortRungs.map((r) => ({
      ...r,
    }));
    let longBase = state.longBase;
    let shortBase = state.shortBase;
    for (const side of ["long", "short"] as const) {
      const list = side === "long" ? longRungs : shortRungs;
      const storedRungs =
        side === "long" ? stored.longRungs : stored.shortRungs;
      let overlaid = false;
      for (const storedRung of storedRungs) {
        if (trades.some((trade) => matchesTrade(storedRung, trade))) {
          continue;
        }
        const at = list.findIndex((r) => r.rungIndex === storedRung.rungIndex);
        if (at < 0) {
          list.push(toRung(storedRung));
          overlaid = true;
        } else {
          if (!sameLifetime(list[at]!, storedRung)) overlaid = true;
          list[at] = toRung(storedRung);
        }
      }
      list.sort((a, b) => a.rungIndex - b.rungIndex);
      if (overlaid) {
        if (side === "long") longBase = stored.longBase;
        else shortBase = stored.shortBase;
      }
    }
    const lastTimestamp = ladderLaterCursor(
      state.lastTimestamp,
      stored.lastTimestamp ? new Date(stored.lastTimestamp) : null,
    );
    return {
      ...state,
      longRungs,
      shortRungs,
      longBase,
      shortBase,
      lastTimestamp,
      checkpointRevision: storedRevision,
      paused: Math.max(state.paused, stored.paused),
      exitOnlyCandles: mergeExitOnlyCandles([
        ...(state.exitOnlyCandles ?? []),
        ...(stored.exitOnlyCandles ?? []),
      ]),
      pauseConsumedCandles: mergeExitOnlyCandles([
        ...(state.pauseConsumedCandles ?? []),
        ...(stored.pauseConsumedCandles ?? []),
      ]),
    };
  }

  /** Upsert the ladder state row. Caller supplies the transaction boundary.
   *  The checkpoint revision is monotonic per row (review 6314892115
   *  #5/#6): every upsert stores max(stored, incoming) + 1 inside the
   *  JSON, so wall-clock ties can never make a later write look older
   *  and a replay-merging write preserves the checkpoint revision it
   *  carried. `updated_at` still mirrors the state's own timestamp. */
  private upsertLadderStateRow(state: LadderPaperState): void {
    // Atomic revision assignment (review 6315242773 #8): the next
    // revision is computed INSIDE the single upsert statement —
    // max(stored, incoming) + 1 via json_extract on the stored row —
    // never from a separate SELECT. Two smoke runs sharing one
    // NEURATRADE_HOME (separate connections/processes) that both read
    // revision 4 can no longer both write revision 5: the second
    // statement observes the first's stored 5 and advances to 6. The
    // INSERT arm carries incoming + 1 (no stored row); a corrupt
    // stored JSON (`json_valid` guard) falls back to incoming + 1,
    // matching the previous read-failure tolerance.
    const incomingRevision = state.checkpointRevision ?? 0;
    this.db
      .query(
        `INSERT INTO ladder_paper_state (exchange, symbol, timeframe, state_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET
           state_json = json_set(
             excluded.state_json,
             '$.checkpointRevision',
             CASE
               WHEN NOT json_valid(ladder_paper_state.state_json) THEN ? + 1
               WHEN COALESCE(json_extract(ladder_paper_state.state_json, '$.checkpointRevision'), 0) > ?
                 THEN CAST(json_extract(ladder_paper_state.state_json, '$.checkpointRevision') AS INTEGER) + 1
               ELSE ? + 1
             END),
           updated_at = excluded.updated_at`,
      )
      .run(
        state.exchange,
        state.symbol,
        state.timeframe,
        JSON.stringify({
          ...state,
          checkpointRevision: incomingRevision + 1,
        }),
        state.updatedAt.toISOString(),
        incomingRevision,
        incomingRevision,
        incomingRevision,
      );
  }

  saveLadderState(
    state: LadderPaperState,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.upsertLadderStateRow(state);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save ladder paper state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveLadderPortfolioMember(
    member: LadderPaperPortfolioMember,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return retryOnBusy(
      Effect.try({
        try: () => {
          this.db
            .query(
              `INSERT INTO ladder_paper_portfolio_member
               (portfolio_id, exchange, symbol, timeframe,
                allocated_capital, allocated_capital_decimal,
                capital, capital_decimal, equity, equity_decimal,
                unrealized_pnl, unrealized_pnl_decimal, active, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(portfolio_id, exchange, symbol, timeframe) DO UPDATE SET
                 allocated_capital = excluded.allocated_capital,
                 allocated_capital_decimal = excluded.allocated_capital_decimal,
                 capital = excluded.capital,
                 capital_decimal = excluded.capital_decimal,
                 equity = excluded.equity,
                 equity_decimal = excluded.equity_decimal,
                 unrealized_pnl = excluded.unrealized_pnl,
                 unrealized_pnl_decimal = excluded.unrealized_pnl_decimal,
                 active = excluded.active,
                 updated_at = excluded.updated_at`,
            )
            .run(
              member.portfolioId,
              member.exchange,
              member.symbol,
              member.timeframe,
              toNumber(member.allocatedCapital),
              member.allocatedCapital.toString(),
              toNumber(member.capital),
              member.capital.toString(),
              toNumber(member.equity),
              member.equity.toString(),
              toNumber(member.unrealizedPnl),
              member.unrealizedPnl.toString(),
              member.active ? 1 : 0,
              member.updatedAt.toISOString(),
            );
        },
        catch: (err) =>
          new PaperTradingRepositoryError(
            `Failed to save ladder portfolio member: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      }),
    );
  }

  listLadderPortfolioMembers(
    portfolioId: string,
  ): Effect.Effect<
    readonly LadderPaperPortfolioMember[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT portfolio_id, exchange, symbol, timeframe,
                    COALESCE(allocated_capital_decimal, CAST(allocated_capital AS TEXT)) AS allocated_capital_value,
                    COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(equity_decimal, CAST(equity AS TEXT)) AS equity_value,
                    COALESCE(unrealized_pnl_decimal, CAST(unrealized_pnl AS TEXT)) AS unrealized_pnl_value,
                    active, updated_at
             FROM ladder_paper_portfolio_member
             WHERE portfolio_id = ?
             ORDER BY symbol`,
          )
          .all(portfolioId) as Array<{
          portfolio_id: string;
          exchange: string;
          symbol: string;
          timeframe: string;
          allocated_capital_value: string;
          capital_value: string;
          equity_value: string;
          unrealized_pnl_value: string;
          active: number;
          updated_at: string;
        }>;
        return rows.map((row) => ({
          portfolioId: row.portfolio_id,
          exchange: row.exchange,
          symbol: row.symbol,
          timeframe: row.timeframe,
          allocatedCapital: new Decimal(row.allocated_capital_value),
          capital: new Decimal(row.capital_value),
          equity: new Decimal(row.equity_value),
          unrealizedPnl: new Decimal(row.unrealized_pnl_value),
          active: row.active === 1,
          updatedAt: new Date(row.updated_at),
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load ladder portfolio members: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveLadderPortfolioSummary(
    summary: LadderPaperPortfolioSummary,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return retryOnBusy(
      Effect.try({
        try: () => {
          this.db
            .query(
              `INSERT INTO ladder_paper_portfolio_summary
               (portfolio_id, exchange, timeframe,
                initial_capital, initial_capital_decimal,
                capital, capital_decimal, equity, equity_decimal,
                peak_equity, peak_equity_decimal,
                unrealized_pnl, unrealized_pnl_decimal, active_symbols, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(portfolio_id) DO UPDATE SET
                 exchange = excluded.exchange,
                 timeframe = excluded.timeframe,
                 initial_capital = excluded.initial_capital,
                 initial_capital_decimal = excluded.initial_capital_decimal,
                 capital = excluded.capital,
                 capital_decimal = excluded.capital_decimal,
                 equity = excluded.equity,
                 equity_decimal = excluded.equity_decimal,
                 peak_equity = excluded.peak_equity,
                 peak_equity_decimal = excluded.peak_equity_decimal,
                 unrealized_pnl = excluded.unrealized_pnl,
                 unrealized_pnl_decimal = excluded.unrealized_pnl_decimal,
                 active_symbols = excluded.active_symbols,
                 updated_at = excluded.updated_at`,
            )
            .run(
              summary.portfolioId,
              summary.exchange,
              summary.timeframe,
              toNumber(summary.initialCapital),
              summary.initialCapital.toString(),
              toNumber(summary.capital),
              summary.capital.toString(),
              toNumber(summary.equity),
              summary.equity.toString(),
              toNumber(summary.peakEquity),
              summary.peakEquity.toString(),
              toNumber(summary.unrealizedPnl),
              summary.unrealizedPnl.toString(),
              summary.activeSymbols,
              summary.updatedAt.toISOString(),
            );
        },
        catch: (err) =>
          new PaperTradingRepositoryError(
            `Failed to save ladder portfolio summary: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      }),
    );
  }

  getLadderPortfolioSummary(
    portfolioId: string,
  ): Effect.Effect<
    LadderPaperPortfolioSummary | null,
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT portfolio_id, exchange, timeframe,
                    COALESCE(initial_capital_decimal, CAST(initial_capital AS TEXT)) AS initial_capital_value,
                    COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(equity_decimal, CAST(equity AS TEXT)) AS equity_value,
                    COALESCE(peak_equity_decimal, CAST(peak_equity AS TEXT)) AS peak_equity_value,
                    COALESCE(unrealized_pnl_decimal, CAST(unrealized_pnl AS TEXT)) AS unrealized_pnl_value,
                    active_symbols, updated_at
             FROM ladder_paper_portfolio_summary
             WHERE portfolio_id = ?`,
          )
          .get(portfolioId) as {
          portfolio_id: string;
          exchange: string;
          timeframe: string;
          initial_capital_value: string;
          capital_value: string;
          equity_value: string;
          peak_equity_value: string;
          unrealized_pnl_value: string;
          active_symbols: number;
          updated_at: string;
        } | null;
        if (row === null) return null;
        return {
          portfolioId: row.portfolio_id,
          exchange: row.exchange,
          timeframe: row.timeframe,
          initialCapital: new Decimal(row.initial_capital_value),
          capital: new Decimal(row.capital_value),
          equity: new Decimal(row.equity_value),
          peakEquity: new Decimal(row.peak_equity_value),
          unrealizedPnl: new Decimal(row.unrealized_pnl_value),
          activeSymbols: row.active_symbols,
          updatedAt: new Date(row.updated_at),
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load ladder portfolio summary: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * Provenance guard (mirrors the grid path): a LIVE trade without a
   * strategy fingerprint can never pass the readiness gate, so recording
   * it would silently dilute the evidence pool with untagged rows.
   * Returns the violation message, or undefined when all trades are clean.
   */
  private ladderProvenanceViolation(
    trades: readonly LadderPaperTrade[],
  ): string | undefined {
    for (const trade of trades) {
      if (
        trade.executionEnvironment?.endsWith("-live") &&
        !trade.strategyConfigFingerprint
      ) {
        return `Refusing to record live ladder trade ${trade.id}: missing strategy_config_fingerprint (provenance)`;
      }
    }
    return undefined;
  }

  /** Insert one ladder trade row (idempotent). Caller supplies the
   *  transaction. Returns true when the row was actually inserted
   *  (checkpoint maintenance must not double-count replays). */
  private insertLadderTradeRow(
    trade: LadderPaperTrade,
    bookingPool: string = "ladder",
    generation: number = 0,
  ): boolean {
    // ON CONFLICT(id) only (review 6312368739 A2): INSERT OR IGNORE also
    // swallowed non-duplicate constraint failures (e.g. NaN bound to a
    // NOT NULL REAL returns zero changes silently), letting the atomic
    // close commit state + notifications WITHOUT its trade row. Duplicate
    // ids stay idempotent; every other failure aborts the transaction.
    const result = this.db
      .query(
        `INSERT INTO ladder_paper_trades
         (id, exchange, symbol, timeframe, side, rung_index,
          entry_price, exit_price, capital_before, capital_after, pnl, pnl_pct,
          entry_price_decimal, exit_price_decimal, capital_before_decimal,
          capital_after_decimal, pnl_decimal, pnl_pct_decimal,
          exit_reason, opened_at, closed_at,
          strategy_config_fingerprint, cohort_id, candidate_lock_at,
          dataset_cutoff_at, entry_opened_at, execution_environment,
          fill_source, entry_order_id, exit_order_id,
          entry_filled_qty, entry_filled_qty_decimal,
          exit_filled_qty, exit_filled_qty_decimal,
          entry_fee, entry_fee_decimal, exit_fee, exit_fee_decimal,
          booking_pool, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(...ladderTradeRow(trade, bookingPool, generation));
    return result.changes > 0;
  }

  /** Generation-tagged ledger scope (review 6312368739 #12): trades carry
   *  the reseed generation they were BOOKED under, so a replayed close
   *  whose closed_at predates generationStartedAt still counts in its
   *  own generation (and never in the pre-reseed one). Pre-tagging rows
   *  (generation NULL) fall back to the closed_at bound. */
  private ladderGenerationClause(
    generation: number,
    startedAt: string | undefined,
  ) {
    if (generation === 0) {
      return { clause: "(generation IS NULL OR generation = 0)", params: [] };
    }
    if (startedAt !== undefined) {
      return {
        clause: "(generation = ? OR (generation IS NULL AND closed_at >= ?))",
        params: [generation, startedAt],
      };
    }
    return { clause: "generation = ?", params: [generation] };
  }

  /** Current reseed generation for one member triple (review
   *  6312080197 #8): from its persisted state row; 0 when no row or a
   *  legacy row without the fields. */
  private ladderMemberGeneration(
    member: LadderPoolSnapshotMember,
  ): LadderMemberGeneration {
    const fallback: LadderMemberGeneration = { generation: 0 };
    try {
      const row = this.db
        .query(
          `SELECT state_json FROM ladder_paper_state
           WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
        )
        .get(member.exchange, member.symbol, member.timeframe) as {
        state_json: string;
      } | null;
      if (row === null) return fallback;
      const decoded = S.decodeUnknownOption(LadderGenerationJsonSchema)(
        JSON.parse(row.state_json) as unknown,
      );
      if (decoded._tag === "None") return fallback;
      return {
        generation: decoded.value.stateGeneration ?? 0,
        startedAt: decoded.value.generationStartedAt,
      };
    } catch {
      return fallback;
    }
  }

  /** Increment one member's exact PnL checkpoint (review 6312080197
   *  #13): maintained inside the booking transaction so snapshot
   *  reads are O(1) per member instead of re-summing every historical
   *  close. Caller supplies the transaction. */
  private bumpLadderMemberCheckpoint(
    pool: string,
    trade: LadderPaperTrade,
    generation: number,
  ): void {
    const existing = this.db
      .query(
        `SELECT pnl_decimal FROM ladder_member_pnl_checkpoint
         WHERE pool = ? AND exchange = ? AND symbol = ? AND timeframe = ? AND generation = ?`,
      )
      .get(pool, trade.exchange, trade.symbol, trade.timeframe, generation) as {
      pnl_decimal: string;
    } | null;
    // First checkpoint for this pool+member+generation (review
    // 6312368739 #10): seed from the matching ledger rows ALREADY in
    // this transaction — the caller inserts the trade row before
    // bumping, so the sum includes it exactly once and preserves any
    // retained gain booked before checkpoints existed (an upgraded
    // member with +100 retained must checkpoint +90 after a -10 close,
    // not -10). Existing checkpoints keep the incremental update.
    const total =
      existing === null
        ? this.ladderMemberLedgerPnl(pool, trade, generation)
        : new Decimal(existing.pnl_decimal).plus(trade.pnl);
    this.db
      .query(
        `INSERT INTO ladder_member_pnl_checkpoint
           (pool, exchange, symbol, timeframe, generation, pnl_decimal)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(pool, exchange, symbol, timeframe, generation)
         DO UPDATE SET pnl_decimal = excluded.pnl_decimal`,
      )
      .run(
        pool,
        trade.exchange,
        trade.symbol,
        trade.timeframe,
        generation,
        total.toString(),
      );
  }

  /** Exact ledger PnL for one member under one pool + generation,
   *  inside the caller's transaction (review 6312368739 #10 seed):
   *  pool membership via ladderMemberFilter, generation via the
   *  generation-tagged clause (#12). */
  private ladderMemberLedgerPnl(
    pool: string,
    trade: LadderPaperTrade,
    generation: number,
  ): Decimal {
    const member: LadderPoolSnapshotMember = {
      exchange: trade.exchange,
      symbol: trade.symbol,
      timeframe: trade.timeframe,
    };
    const { startedAt } =
      generation === 0
        ? { startedAt: undefined }
        : this.ladderMemberGeneration(member);
    const genClause = this.ladderGenerationClause(generation, startedAt);
    const filter = ladderMemberFilter(pool, [member]);
    const rows = this.db
      .query(
        `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
         FROM ladder_paper_trades
         WHERE exchange = ? AND symbol = ? AND timeframe = ? AND ${filter.clause} AND ${genClause.clause}`,
      )
      .all(
        trade.exchange,
        trade.symbol,
        trade.timeframe,
        ...filter.params,
        ...genClause.params,
      ) as Array<{ pnl_value: string }>;
    return rows.reduce(
      (total, row) => total.plus(new Decimal(row.pnl_value)),
      money(0),
    );
  }

  /**
   * Group ladder closes by UTC day, preserving trade order. A catch-up
   * batch can close at 23:45 and 00:15 in one iteration; anchoring only
   * trades[0]'s day left the second day's baseline to be read as the
   * already-reduced post-close capital (PR #490 re-review finding 4).
   * Caller supplies the transaction boundary.
   */
  private groupLadderTradesByDay(trades: readonly LadderPaperTrade[]): Array<{
    readonly dateKey: string;
    readonly firstCapitalBefore: Decimal;
    readonly pnl: Decimal;
  }> {
    const groups = new Map<
      string,
      { dateKey: string; firstCapitalBefore: Decimal; pnl: Decimal }
    >();
    for (const trade of trades) {
      const dateKey = trade.closedAt.toISOString().slice(0, 10);
      const group = groups.get(dateKey);
      if (group === undefined) {
        groups.set(dateKey, {
          dateKey,
          firstCapitalBefore: trade.capitalBefore,
          pnl: trade.pnl,
        });
      } else {
        groups.set(dateKey, { ...group, pnl: group.pnl.plus(trade.pnl) });
      }
    }
    return [...groups.values()];
  }

  /**
   * Exact booked PnL for one pool over a half-open UTC range
   * [fromDateKey, toDateKey) — used to derive a later day's opening
   * balance from the previous day's anchor inside one batch
   * (review 6310298142 #6). Caller supplies the transaction boundary;
   * the batch's own rows are already inserted, so they are included.
   */
  private ladderPoolPnlBetween(
    pool: string,
    fromDateKey: string,
    toDateKey: string,
  ): Decimal {
    const members = ladderPoolMembers(pool);
    // Generation-aware per-member read (review 6312860851 #7): once a
    // member has reseeded, PnL booked under a SUPERSEDED generation must
    // not enter derivations against post-reseed cash. The deferred-anchor
    // reconstruction is the load-bearing case — a member that booked -10,
    // went flat and reseeded to fresh capital would otherwise resolve its
    // deferred day at 1000 - (-10) = 1010 instead of the post-reseed
    // opening 1000. Members still on generation 0 keep the single-query
    // read; the generation clause is the same boundary the checkpoints
    // and member-PnL reads use (#12 tagged trades).
    const generations =
      members === undefined
        ? undefined
        : members.map((member) => ({
            member,
            ...this.ladderMemberGeneration(member),
          }));
    if (
      generations !== undefined &&
      generations.some((g) => g.generation > 0)
    ) {
      let total = money(0);
      for (const { member, generation, startedAt } of generations) {
        const filter = ladderMemberFilter(pool, [member]);
        // Generation filtering is relative to the DERIVATION interval
        // (reviews 6313160180 #9, 6313499252 #6): an interval ending
        // at/before the latest reseed belongs to an earlier
        // generation, so it keeps that era's trades — but trades
        // BOOKED under the current (later) generation whose
        // closed_at was replayed into the interval must be excluded
        // by their booking generation, never by closed_at alone.
        // Day-1 anchor derivation after a day-3 reseed therefore
        // retains the original generation-0 loss while dropping a
        // generation-1 replay gain stamped with a day-1 closed_at.
        // Untagged legacy rows (generation NULL) predate tagging and
        // belong to their closed_at era, so they stay included.
        // Current-cash reconstruction (interval extending past the
        // reseed) keeps the current-generation clause.
        const genClause =
          generation > 0 && startedAt !== undefined
            ? startedAt < `${toDateKey}T00:00:00.000Z`
              ? this.ladderGenerationClause(generation, startedAt)
              : {
                  clause: "(generation IS NULL OR generation < ?)",
                  params: [generation],
                }
            : undefined;
        const rows = this.db
          .query(
            `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
             FROM ladder_paper_trades
             WHERE closed_at >= ? AND closed_at < ?
               AND exchange = ? AND symbol = ? AND timeframe = ?
               AND ${filter.clause}${genClause === undefined ? "" : ` AND ${genClause.clause}`}`,
          )
          .all(
            `${fromDateKey}T00:00:00.000Z`,
            `${toDateKey}T00:00:00.000Z`,
            member.exchange,
            member.symbol,
            member.timeframe,
            ...filter.params,
            ...(genClause === undefined ? [] : genClause.params),
          ) as Array<{ pnl_value: string }>;
        for (const row of rows) total = total.plus(new Decimal(row.pnl_value));
      }
      return total;
    }
    const filter =
      members === undefined ? undefined : ladderMemberFilter(pool, members);
    const rows = this.db
      .query(
        `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
         FROM ladder_paper_trades
         WHERE closed_at >= ? AND closed_at < ?${filter === undefined ? "" : ` AND ${filter.clause}`}`,
      )
      .all(
        `${fromDateKey}T00:00:00.000Z`,
        `${toDateKey}T00:00:00.000Z`,
        ...(filter === undefined ? [] : filter.params),
      ) as Array<{ pnl_value: string }>;
    return rows.reduce(
      (total, row) => total.plus(new Decimal(row.pnl_value)),
      money(0),
    );
  }

  /** Latest stored day anchor strictly before `dateKey` for a pool. */
  private latestLadderAnchorBefore(
    pool: string,
    dateKey: string,
  ): { dateKey: string; value: Decimal } | null {
    const row = this.db
      .query(
        `SELECT date, COALESCE(start_capital_decimal, CAST(start_capital AS TEXT)) AS start_capital_value
         FROM paper_start_of_day_capital
         WHERE pool = ? AND date < ?
         ORDER BY date DESC LIMIT 1`,
      )
      .get(normalizeCapitalPool(pool) ?? pool, dateKey) as {
      date: string;
      start_capital_value: string;
    } | null;
    return row === null
      ? null
      : { dateKey: row.date, value: new Decimal(row.start_capital_value) };
  }

  /**
   * Opening balance for `dateKey` derived purely from stored anchors +
   * the booked ledger (review 6311103299 #1/#2): the latest earlier
   * anchor plus ALL pool PnL booked in [that day, dateKey) at CALL time.
   * Callers invoke this inside the close transaction AFTER inserting the
   * batch, so sibling catch-up closes booked moments earlier (or in this
   * batch) are included — a provider snapshot captured before them is
   * never consulted here.
   */
  /** True when any pool member was reseeded (generation bump) strictly
   *  after `fromDateKey` and on/before `toDateKey` (review 6312368739
   *  #11): an anchor carried across a capital reset measures the first
   *  post-reset close against the PRE-reset balance. */
  private ladderPoolResetBetween(
    pool: string,
    fromDateKey: string,
    toDateKey: string,
  ): boolean {
    const members = ladderPoolMembers(pool);
    if (members === undefined) return false;
    for (const member of members) {
      const { generation, startedAt } = this.ladderMemberGeneration(member);
      if (generation <= 0 || startedAt === undefined) continue;
      const resetDay = startedAt.slice(0, 10);
      if (resetDay > fromDateKey && resetDay <= toDateKey) return true;
    }
    return false;
  }

  private deriveLadderAnchor(
    pool: string,
    dateKey: string,
  ): Decimal | undefined {
    const stored = this.startOfDayCapitalValue(dateKey, pool);
    if (stored !== null) return stored;
    const prev = this.latestLadderAnchorBefore(pool, dateKey);
    if (prev === null) return undefined;
    // No carry-forward across a capital reset (#11): the historical
    // derivation would anchor the first post-reset close at the
    // pre-reset balance (1100 instead of 1000). Returning undefined
    // lets the caller fall through to the snapshot/firstCapitalBefore
    // values, which incorporate the reset.
    if (this.ladderPoolResetBetween(pool, prev.dateKey, dateKey)) {
      return undefined;
    }
    return prev.value.plus(
      this.ladderPoolPnlBetween(pool, prev.dateKey, dateKey),
    );
  }

  /**
   * Allocation fallback for a never-booked member, from the persisted
   * portfolio-member row (review 6311517190 #5): the CLI writes it after
   * every booked member iteration. Undefined when no row exists.
   */
  private ladderMemberPortfolioFallback(
    pool: string,
    member: LadderPoolMember,
  ): Decimal | undefined {
    if (!pool.startsWith("ladder-wl:")) return undefined;
    const portfolioId = pool.slice("ladder-wl:".length);
    try {
      const row = this.db
        .query(
          `SELECT COALESCE(allocated_capital_decimal, CAST(allocated_capital AS TEXT)) AS allocated_value
           FROM ladder_paper_portfolio_member
           WHERE portfolio_id = ? AND exchange = ? AND symbol = ? AND timeframe = ?`,
        )
        .get(portfolioId, member.exchange, member.symbol, member.timeframe) as {
        allocated_value: string;
      } | null;
      return row === null ? undefined : new Decimal(row.allocated_value);
    } catch {
      return undefined;
    }
  }

  /**
   * Cash+ledger snapshot for a pool inside the caller's transaction
   * (review 6311517190 #1/#6/#8): every member's booked capital (state
   * row, else explicit/portfolio fallback) and the pool PnL booked
   * on/after `dateKey`, all read under the CURRENT transaction — the
   * caller owns the boundary (close tx, drain tx, or the read tx in
   * getLadderPoolSnapshot), so a concurrent sibling close can never
   * split capital and PnL across two committed states. Undefined when
   * any member capital is unverifiable.
   */
  /** Booked PnL for ONE member triple, any booking pool, bounded to
   *  the CURRENT reseed generation (review 6312080197 #8/#13): legacy
   *  (generation 0) reads stay all-time — unavoidable without a
   *  boundary — while a reseeded member fetches only rows booked
   *  since its generation start (the closed_at/symbol indexes bound
   *  the scan), preserving the exact Decimal reduction over the
   *  TEXT decimal column. */
  private ladderMemberPnlAllPools(member: LadderPoolSnapshotMember): Decimal {
    const { generation, startedAt } = this.ladderMemberGeneration(member);
    // Generation-tagged bound (review 6312368739 #12): a current-
    // generation close whose closed_at predates generationStartedAt
    // (replayed candle in a fresh generation) MUST count here, or the
    // state-derived base (state capital minus this PnL) keeps it and
    // the checkpoint then adds it a second time. The generation column
    // — not closed_at — is the boundary both sides share.
    const bounded = generation > 0;
    const genClause = bounded
      ? this.ladderGenerationClause(generation, startedAt)
      : undefined;
    const rows = this.db
      .query(
        `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
         FROM ladder_paper_trades
         WHERE exchange = ? AND symbol = ? AND timeframe = ?${genClause === undefined ? "" : ` AND ${genClause.clause}`}`,
      )
      .all(
        member.exchange,
        member.symbol,
        member.timeframe,
        ...(genClause === undefined ? [] : genClause.params),
      ) as Array<{ pnl_value: string }>;
    return rows.reduce(
      (total, row) => total.plus(new Decimal(row.pnl_value)),
      money(0),
    );
  }

  /**
   * Pool-exact member capital for a watchlist pool (review 6311806578
   * #1): `base + this pool's all-time booked PnL for the member`, where
   * the base is the member's allocation — portfolio-member row first
   * (keyed by THIS portfolio), then the caller's fallback allocation,
   * then the base implied by the shared state row (state capital minus
   * the member's all-pool booked PnL, which cancels contamination from
   * another watchlist sharing the same state partition). The PnL side
   * of the snapshot is pool-scoped the same way, so openingCapital =
   * Σbases + pool PnL before the date — never moved by a foreign
   * watchlist's close on a shared triple.
   */
  private ladderWatchlistMemberCapital(
    pool: string,
    member: LadderPoolSnapshotMember,
  ): Decimal | undefined {
    const base =
      this.ladderMemberPortfolioFallback(pool, member) ??
      member.fallbackCapital ??
      this.ladderMemberStateBase(member);
    if (base === undefined) return undefined;
    return base.plus(this.ladderMemberPnlInPool(pool, member));
  }

  /** Booked PnL for one member under THIS pool's filter, CURRENT
   *  GENERATION only, exact Decimal (review 6312080197 #8/#13).
   *
   *  Hot path: the checkpoint maintained in the booking transaction
   *  (O(1), no row scan). Legacy fallback (no checkpoint row — trades
   *  booked before checkpoints existed, or none booked yet under this
   *  generation): a generation-bounded fetch — all-time only for
   *  generation 0, `closed_at >= generationStartedAt` after a reseed,
   *  so pre-reseed retained trades never re-enter the reset balance
   *  and the scan shrinks to the current generation's rows. */
  private ladderMemberPnlInPool(
    pool: string,
    member: LadderPoolSnapshotMember,
  ): Decimal {
    const { generation, startedAt } = this.ladderMemberGeneration(member);
    const checkpoint = this.db
      .query(
        `SELECT pnl_decimal FROM ladder_member_pnl_checkpoint
         WHERE pool = ? AND exchange = ? AND symbol = ? AND timeframe = ? AND generation = ?`,
      )
      .get(
        pool,
        member.exchange,
        member.symbol,
        member.timeframe,
        generation,
      ) as { pnl_decimal: string } | null;
    if (checkpoint !== null) return new Decimal(checkpoint.pnl_decimal);
    const filter = ladderMemberFilter(pool, [member]);
    // Generation-tagged bound (review 6312368739 #12): the fallback must
    // use the SAME boundary as ladderMemberPnlAllPools and the
    // checkpoint, or a replayed pre-reseed closed_at close is counted
    // by the checkpoint but not here (or vice versa).
    const genClause =
      generation > 0
        ? this.ladderGenerationClause(generation, startedAt)
        : undefined;
    // Triple restriction first: the filter's booking_pool branch alone
    // would count every pool trade for every member.
    const rows = this.db
      .query(
        `SELECT COALESCE(pnl_decimal, CAST(pnl AS TEXT)) AS pnl_value
         FROM ladder_paper_trades
         WHERE exchange = ? AND symbol = ? AND timeframe = ? AND ${filter.clause}${genClause === undefined ? "" : ` AND ${genClause.clause}`}`,
      )
      .all(
        member.exchange,
        member.symbol,
        member.timeframe,
        ...filter.params,
        ...(genClause === undefined ? [] : genClause.params),
      ) as Array<{
      pnl_value: string;
    }>;
    return rows.reduce(
      (total, row) => total.plus(new Decimal(row.pnl_value)),
      money(0),
    );
  }

  /** Allocation implied by a member's state row: its current capital
   *  minus every booked PnL on that triple (any pool). Undefined when
   *  no state row exists or it does not parse. */
  private ladderMemberStateBase(
    member: LadderPoolSnapshotMember,
  ): Decimal | undefined {
    const row = this.db
      .query(
        `SELECT state_json FROM ladder_paper_state
         WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
      )
      .get(member.exchange, member.symbol, member.timeframe) as {
      state_json: string;
    } | null;
    if (row === null) return undefined;
    try {
      const parsed = JSON.parse(row.state_json) as { capital?: unknown };
      return new Decimal(String(parsed.capital)).minus(
        this.ladderMemberPnlAllPools(member),
      );
    } catch {
      return undefined;
    }
  }

  private ladderPoolSnapshotInTx(
    pool: string,
    members: readonly LadderPoolSnapshotMember[],
    dateKey: string,
  ): LadderPoolSnapshot | undefined {
    let capital = money(0);
    for (const member of members) {
      if (pool.startsWith("ladder-wl:")) {
        // Pool-exact cash (review 6311806578 #1): never the shared
        // state row's raw capital — a BTC-only watchlist's loss must
        // not move a BTC+ETH watchlist's opening anchor.
        const memberCapital = this.ladderWatchlistMemberCapital(pool, member);
        if (memberCapital === undefined) return undefined;
        capital = capital.plus(memberCapital);
        continue;
      }
      const row = this.db
        .query(
          `SELECT state_json FROM ladder_paper_state
           WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
        )
        .get(member.exchange, member.symbol, member.timeframe) as {
        state_json: string;
      } | null;
      if (row === null) {
        const fallback =
          member.fallbackCapital ??
          this.ladderMemberPortfolioFallback(pool, member);
        if (fallback === undefined) return undefined;
        capital = capital.plus(fallback);
        continue;
      }
      let memberCapital: Decimal;
      try {
        const parsed = JSON.parse(row.state_json) as { capital?: unknown };
        memberCapital = new Decimal(String(parsed.capital));
      } catch {
        return undefined;
      }
      capital = capital.plus(memberCapital);
    }
    const pnlOnOrAfter = this.ladderPoolPnlBetween(pool, dateKey, "9999-12-31");
    return {
      capital,
      pnlOnOrAfter,
      openingCapital: capital.minus(pnlOnOrAfter),
    };
  }

  /** Snapshot opening for a pool parsed from its key (see derive). */
  private ladderPoolOpeningInTx(
    pool: string,
    dateKey: string,
  ): Decimal | undefined {
    const members = ladderPoolMembers(pool);
    if (members === undefined) return undefined;
    return this.ladderPoolSnapshotInTx(pool, members, dateKey)?.openingCapital;
  }

  getLadderPoolSnapshot(
    pool: string,
    members: readonly LadderPoolSnapshotMember[],
    dateKey: string,
  ): Effect.Effect<
    LadderPoolSnapshot | undefined,
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        let snapshot: LadderPoolSnapshot | undefined;
        this.db.transaction(() => {
          snapshot = this.ladderPoolSnapshotInTx(pool, members, dateKey);
        })();
        return snapshot;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to read ladder pool snapshot: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * True when every member of a watchlist pool has settled `dateKey`:
   * its persisted ladder state has advanced to a candle on/after that
   * UTC day (review 6311103299 #2). A member with no state row (never
   * booked) or a fresh null cursor has no earlier-day close that could
   * still land, so it does not block finalization. Unparseable state
   * fails closed (not settled). Non-watchlist pools settle trivially.
   */
  private ladderMembersSettled(pool: string, dateKey: string): boolean {
    const members = ladderPoolMembers(pool);
    if (members === undefined) return true;
    const dayStart = `${dateKey}T00:00:00.000Z`;
    for (const member of members) {
      const row = this.db
        .query(
          `SELECT state_json FROM ladder_paper_state
           WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
        )
        .get(member.exchange, member.symbol, member.timeframe) as {
        state_json: string;
      } | null;
      if (row === null) continue;
      let lastTimestamp: string | null;
      try {
        lastTimestamp =
          (JSON.parse(row.state_json) as { lastTimestamp?: string | null })
            .lastTimestamp ?? null;
      } catch {
        return false;
      }
      if (lastTimestamp === null) continue;
      if (lastTimestamp < dayStart) return false;
    }
    return true;
  }

  /**
   * Finalize anchor-pending notifications for one pool inside the
   * caller's transaction (review 6311103299 #2/#3): for each pending
   * pool+date (commit order), when the anchor is ledger-derivable AND
   * all members have settled the day, write the anchor and stamp the
   * rows with it (same ids, order preserved). Returns the resolved rows
   * in queue order; unresolved rows stay pending and block later
   * delivery at drain time.
   */
  private resolveDeferredForPoolInTx(
    pool: string,
  ): BreakerNotificationPending[] {
    const resolved: BreakerNotificationPending[] = [];
    const pending = this.db
      .query(
        `SELECT DISTINCT date FROM breaker_notifications_pending
         WHERE anchor_pending = 1 AND pool = ?
         ORDER BY date`,
      )
      .all(pool) as Array<{ date: string }>;
    for (const { date } of pending) {
      if (!this.ladderMembersSettled(pool, date)) continue;
      // No earlier anchor (review 6311517190 #5/#8): reconstruct the
      // oldest pending day's opening from ONE cash+ledger snapshot in
      // this transaction — member booked capitals minus pool PnL
      // booked on/after the day. Both sides exclude unbooked sibling
      // closes, so the opening is exact once members settle, with NO
      // new close required (a flat pool's retained row still resolves
      // on provider recovery). Unverifiable snapshot → stays pending.
      const anchor =
        this.deriveLadderAnchor(pool, date) ??
        this.ladderPoolOpeningInTx(pool, date);
      if (anchor === undefined) continue;
      this.ensureStartOfDayCapital(date, anchor, pool);
      this.db
        .query(
          `UPDATE breaker_notifications_pending
           SET start_of_day_capital_decimal = ?, anchor_pending = 0
           WHERE pool = ? AND date = ? AND anchor_pending = 1`,
        )
        .run(anchor.toString(), pool, date);
      const rows = this.db
        .query(
          `SELECT id FROM breaker_notifications_pending
           WHERE pool = ? AND date = ?
           ORDER BY rowid`,
        )
        .all(pool, date) as Array<{ id: string }>;
      for (const row of rows) {
        const notification = this.breakerNotificationById(row.id);
        if (notification !== null && notification.anchorPending !== true) {
          resolved.push(notification);
        }
      }
    }
    return resolved;
  }

  /**
   * Resolve one day group's anchor value (review 6311103299 #1, refining
   * 6310298142 #6 / 6310696230). Precedence, all evaluated INSIDE the
   * close transaction after the batch rows are inserted:
   *  1. a stored anchor for the day (finalized earlier — first write was
   *     gated on member settlement, see recordLadderClose);
   *  2. in-batch chain: previous group's anchor + pool PnL booked since;
   *  3. ledger derivation: latest earlier stored anchor + ALL pool PnL
   *     booked before this day — beats every provider override, because
   *     a provider snapshot predates catch-up bookings in this batch;
   *  4. FIRST group only: a dated override verified for this exact date,
   *     else the scalar snapshot CORRECTED to an opening balance
   *     (scalar − PnL already booked on/after this date before the
   *     batch). The scalar is current booked cash, NEVER an undated
   *     baseline: it must not anchor an earlier day at today's balance,
   *     nor a day at post-loss cash after an unanchored close booked.
   *     Later groups never take overrides (their snapshot predates this
   *     batch's earlier-day closes) — an unresolved chain defers them.
   *  5. watchlist pools: undefined (defer — the caller RETAINS the PnL
   *     as an anchor-pending notification instead of discarding it);
   *  6. single-partition pools: the partition's first capitalBefore
   *     (the partition IS the account).
   */
  private resolveLadderDayAnchorValue(
    group: {
      readonly dateKey: string;
      readonly firstCapitalBefore: Decimal;
      readonly pnl: Decimal;
    },
    prevAnchor: Decimal | undefined,
    prevDateKey: string | undefined,
    baselineCapital: Decimal | undefined,
    baselineByDate: ReadonlyMap<string, Decimal> | undefined,
    pool: string,
    isFirstGroup: boolean,
    batchPnlAtOrAfter: Decimal,
  ): Decimal | undefined {
    const stored = this.startOfDayCapitalValue(group.dateKey, pool);
    if (stored !== null) return stored;
    if (
      prevAnchor !== undefined &&
      prevDateKey !== undefined &&
      !this.ladderPoolResetBetween(pool, prevDateKey, group.dateKey)
    ) {
      return prevAnchor.plus(
        this.ladderPoolPnlBetween(pool, prevDateKey, group.dateKey),
      );
    }
    const derived = this.deriveLadderAnchor(pool, group.dateKey);
    if (derived !== undefined) return derived;
    if (isFirstGroup) {
      const byDate = baselineByDate?.get(group.dateKey);
      if (byDate !== undefined) return byDate;
      if (baselineCapital !== undefined) {
        // Same-snapshot first for watchlist pools (review 6311517190
        // #6): member booked capitals and the ledger PnL read inside
        // THIS close transaction, so a sibling catch-up booked moments
        // earlier is included/excluded coherently by the snapshot
        // point. The caller-supplied scalar correction below remains
        // the fallback (single-partition pools, unverifiable members).
        const snapshotOpening = pool.startsWith("ladder-wl:")
          ? this.ladderPoolOpeningInTx(pool, group.dateKey)
          : undefined;
        if (snapshotOpening !== undefined) return snapshotOpening;
        const bookedAtOrAfter = this.ladderPoolPnlBetween(
          pool,
          group.dateKey,
          "9999-12-31",
        );
        const bookedBeforeBatch = bookedAtOrAfter.minus(batchPnlAtOrAfter);
        return baselineCapital.minus(bookedBeforeBatch);
      }
    }
    if (pool.startsWith("ladder-wl:")) {
      return undefined;
    }
    return group.firstCapitalBefore;
  }

  /** Anchor EVERY UTC day in a ladder batch from its first close. */
  private anchorLadderTradeDays(trades: readonly LadderPaperTrade[]): void {
    for (const group of this.groupLadderTradesByDay(trades)) {
      this.ensureStartOfDayCapital(
        group.dateKey,
        group.firstCapitalBefore,
        "ladder",
      );
    }
  }

  /** Read back one committed pending notification by id (same transaction). */
  private breakerNotificationById(
    id: string,
  ): BreakerNotificationPending | null {
    const row = this.db
      .query(
        `SELECT id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending
         FROM breaker_notifications_pending WHERE id = ?`,
      )
      .get(id) as {
      id: string;
      realized_pnl_decimal: string;
      start_of_day_capital_decimal: string;
      date: string;
      pool: string | null;
      anchor_pending: number | null;
    } | null;
    if (row === null) return null;
    return {
      id: row.id,
      realizedPnl: new Decimal(row.realized_pnl_decimal),
      startOfDayCapital: new Decimal(row.start_of_day_capital_decimal),
      date: row.date,
      pool: row.pool === null || row.pool === "" ? undefined : row.pool,
      anchorPending: row.anchor_pending === 1,
    };
  }

  recordLadderTrades(
    trades: readonly LadderPaperTrade[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    if (trades.length === 0) return Effect.succeed(undefined);
    const violation = this.ladderProvenanceViolation(trades);
    if (violation !== undefined) {
      return Effect.fail(new PaperTradingRepositoryError(violation));
    }
    return Effect.try({
      try: () => {
        this.db.transaction(() => {
          // Anchor each represented day with its first trade's pre-trade
          // capital in the same transaction (PR #490 finding 4, extended
          // per-day by re-review finding 4).
          this.anchorLadderTradeDays(trades);
          for (const trade of trades) {
            // Generation is the member's current (#12 tagged trades).
            const generation = this.ladderMemberGeneration(trade).generation;
            if (!this.insertLadderTradeRow(trade, "ladder", generation))
              continue;
            // Legacy booking path (pool "ladder"): keep checkpoints in
            // step for every pool that tracks this member (review
            // 6312080197 #13) — the pool filter counts these rows for
            // watchlist pools too.
            const pools = (
              this.db
                .query(
                  `SELECT DISTINCT pool FROM ladder_member_pnl_checkpoint
                   WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
                )
                .all(trade.exchange, trade.symbol, trade.timeframe) as Array<{
                pool: string;
              }>
            ).map((r) => r.pool);
            for (const p of pools.length > 0 ? pools : ["ladder"]) {
              this.bumpLadderMemberCheckpoint(p, trade, generation);
            }
          }
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record ladder paper trades: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * Anchor + notify every UTC day group of a ladder close batch inside
   * the caller's transaction (review 6311103299): resolves retained
   * deferred rows first (this batch's inserts/state are already in the
   * ledger), then per group finalizes or retains anchor-pending rows.
   * Extracted from recordLadderClose for complexity.
   */
  private anchorLadderCloseGroupsInTx(
    groups: readonly {
      readonly dateKey: string;
      readonly firstCapitalBefore: Decimal;
      readonly pnl: Decimal;
    }[],
    breakerPnl: Decimal,
    notificationId: string,
    baselineCapital: Decimal | undefined,
    baselineByDate: ReadonlyMap<string, Decimal> | undefined,
    pool: string,
    committed: BreakerNotificationPending[],
  ): void {
    // One anchor + notification per represented UTC day (finding
    // 4): a midnight-spanning catch-up must not leave day 2's
    // baseline at its post-close capital. Single-day batches keep
    // the caller's notificationId and breakerPnl verbatim.
    // Resolve RETAINED deferred notifications for this pool first
    // (review 6311103299 #2/#3): this batch's trades are inserted
    // and its state upserted above, so a settling sibling's
    // catch-up (e.g. yesterday's −200) is already in the ledger
    // when the anchor derivation runs — serialized here, inside
    // the close transaction. Resolved rows precede this batch's
    // rows in `committed` (queue order).
    for (const row of this.resolveDeferredForPoolInTx(pool)) {
      if (!committed.some((c) => c.id === row.id)) committed.push(row);
    }
    let prevAnchor: Decimal | undefined;
    let prevDateKey: string | undefined;
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex]!;
      // Per-watchlist pool (review 6309770193 #1): the anchor and
      // the breaker notification baseline are scoped to THIS
      // watchlist's pool, never the shared "ladder" pool.
      //
      // Per-day opening balance (review 6311103299 #1): see
      // resolveLadderDayAnchorValue — stored/derived ledger
      // anchors beat provider overrides; overrides apply to the
      // first day only and the scalar is corrected to an opening
      // balance instead of anchoring a day at current cash.
      const storedBefore = this.startOfDayCapitalValue(group.dateKey, pool);
      const batchPnlAtOrAfter = groups
        .filter((g) => g.dateKey >= group.dateKey)
        .reduce((total, g) => total.plus(g.pnl), money(0));
      const anchorValue = this.resolveLadderDayAnchorValue(
        group,
        prevAnchor,
        prevDateKey,
        baselineCapital,
        baselineByDate,
        pool,
        groupIndex === 0,
        batchPnlAtOrAfter,
      );
      const id =
        groups.length === 1
          ? notificationId
          : `${notificationId}#${group.dateKey}`;
      const groupPnl = groups.length === 1 ? breakerPnl : group.pnl;
      // Finalize only when every watchlist member has settled
      // this day (review 6311103299 #2): a sibling still catching
      // up yesterday must not leave today's anchor fixed at a
      // pre-catch-up balance. While unsettled (or unresolvable,
      // #1) the PnL is RETAINED as an anchor-pending notification
      // — booked exit, deferred breaker percent (#3) — and the
      // chain keeps the provisional value for later groups.
      const settled =
        storedBefore !== null ||
        !pool.startsWith("ladder-wl:") ||
        this.ladderMembersSettled(pool, group.dateKey);
      if (anchorValue === undefined || !settled) {
        this.insertBreakerNotification(
          id,
          groupPnl,
          money(0),
          group.dateKey,
          pool,
          true,
        );
        prevAnchor = anchorValue;
        prevDateKey = group.dateKey;
        continue;
      }
      this.ensureStartOfDayCapital(group.dateKey, anchorValue, pool);
      const baseline =
        this.startOfDayCapitalValue(group.dateKey, pool) ?? anchorValue;
      prevAnchor = baseline;
      prevDateKey = group.dateKey;
      this.insertBreakerNotification(
        id,
        groupPnl,
        baseline,
        group.dateKey,
        pool,
      );
      const row = this.breakerNotificationById(id);
      if (row !== null) committed.push(row);
    }
    // A group anchored above may have made an earlier deferred
    // row for the same pool+date resolvable (stored anchor now
    // exists); stamp it in this transaction too.
    for (const row of this.resolveDeferredForPoolInTx(pool)) {
      if (!committed.some((c) => c.id === row.id)) committed.push(row);
    }
    // Persisted queue order (review 6311517190 #12): an older deferred
    // row resolved by the second pass above was appended AFTER this
    // batch's row, but the queue still holds it FIRST — the caller's
    // immediate-delivery head check would then defer both. Re-sort the
    // committed set by rowid so older resolved notifications precede
    // the new close, matching the queue the head check reads.
    const queueOrder = new Map<string, number>();
    const queued = this.db
      .query(`SELECT id FROM breaker_notifications_pending ORDER BY rowid`)
      .all() as Array<{ id: string }>;
    queued.forEach((row, index) => queueOrder.set(row.id, index));
    committed.sort(
      (a, b) =>
        (queueOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (queueOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  /**
   * Atomically persist the ladder state, its close rows, the day anchor, and
   * the pending breaker notification (PR #490 finding 3). Any failure rolls
   * the whole bar back, so the committed state can never advance past a
   * candle whose closes were not recorded.
   */
  recordLadderClose(
    state: LadderPaperState,
    trades: readonly LadderPaperTrade[],
    breakerPnl: Decimal,
    notificationId: string,
    recoveryId?: string | readonly string[],
    baselineCapital?: Decimal,
    pool: string = "ladder",
    baselineByDate?: ReadonlyMap<string, Decimal>,
  ): Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const committed: BreakerNotificationPending[] = [];
        this.db.transaction(() => {
          const violation = this.ladderProvenanceViolation(trades);
          if (violation !== undefined) throw new Error(violation);
          // Already-booked recovery replay is a NO-OP for position state
          // (finding 9's rule, ladder analogue): when every trade in the
          // retained payload already booked (e.g. the success path booked
          // after an incremental per-rung recovery was persisted), writing
          // the stored snapshot would reopen rungs a later close settled.
          const recoveryIds =
            recoveryId === undefined
              ? []
              : Array.isArray(recoveryId)
                ? [...recoveryId]
                : [recoveryId];
          const alreadyBooked =
            recoveryIds.length > 0 &&
            trades.length > 0 &&
            trades.every((t) =>
              this.tradeExistsInTx("ladder_paper_trades", t.id),
            );
          if (!alreadyBooked) {
            const generation = state.stateGeneration ?? 0;
            for (const trade of trades) {
              // Checkpoint inside the SAME transaction (review
              // 6312080197 #13): only rows actually inserted count.
              if (this.insertLadderTradeRow(trade, pool, generation)) {
                this.bumpLadderMemberCheckpoint(pool, trade, generation);
              }
            }
            // Recovery replay (review 6314609318 #6): never let an
            // older snapshot replace a newer stored checkpoint.
            this.upsertLadderStateRow(
              recoveryIds.length > 0
                ? this.ladderStateForRecoveryWrite(state, trades)
                : state,
            );
          }
          for (const id of recoveryIds) {
            this.db
              .query("DELETE FROM confirmed_close_recovery WHERE id = ?")
              .run(id);
          }
          // Review 6309269704 #12: an already-booked replay must NOT
          // enqueue another breaker notification — the original batch
          // notification (different id) already carries this PnL, and
          // the breaker dedups by notification id, not by trade. The
          // recovery rows above are consumed; the pending batch row
          // stays for delivery.
          if (alreadyBooked) return;
          if (trades.length > 0) {
            const groups = [...this.groupLadderTradesByDay(trades)].sort(
              (a, b) => a.dateKey.localeCompare(b.dateKey),
            );
            this.anchorLadderCloseGroupsInTx(
              groups,
              breakerPnl,
              notificationId,
              baselineCapital,
              baselineByDate,
              pool,
              committed,
            );
          }
        })();
        return committed;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record ladder close: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listPendingBreakerNotifications(
    pool?: string,
  ): Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        // Pool-scoped FIFO (review 6311517190 #7): a scoped read sees
        // only its own pool's rows, in commit order within the pool.
        const rows = (
          pool === undefined
            ? this.db
                .query(
                  `SELECT id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending
                   FROM breaker_notifications_pending
                   ORDER BY rowid`,
                )
                .all()
            : this.db
                .query(
                  `SELECT id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending
                   FROM breaker_notifications_pending
                   WHERE pool = ?
                   ORDER BY rowid`,
                )
                .all(pool)
        ) as Array<{
          id: string;
          realized_pnl_decimal: string;
          start_of_day_capital_decimal: string;
          date: string;
          pool: string | null;
          anchor_pending: number | null;
        }>;
        return rows.map((r) => ({
          id: r.id,
          realizedPnl: new Decimal(r.realized_pnl_decimal),
          startOfDayCapital: new Decimal(r.start_of_day_capital_decimal),
          date: r.date,
          pool: r.pool === null || r.pool === "" ? undefined : r.pool,
          anchorPending: r.anchor_pending === 1,
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list pending breaker notifications: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  deleteBreakerNotification(
    id: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .query("DELETE FROM breaker_notifications_pending WHERE id = ?")
          .run(id);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to delete breaker notification ${id}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  resolveDeferredBreakerNotifications(
    pool?: string,
  ): Effect.Effect<
    readonly BreakerNotificationPending[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const resolved: BreakerNotificationPending[] = [];
        this.db.transaction(() => {
          const pools = (
            pool === undefined
              ? this.db
                  .query(
                    `SELECT DISTINCT pool FROM breaker_notifications_pending
                     WHERE anchor_pending = 1 AND pool IS NOT NULL`,
                  )
                  .all()
              : this.db
                  .query(
                    `SELECT DISTINCT pool FROM breaker_notifications_pending
                     WHERE anchor_pending = 1 AND pool IS NOT NULL AND pool = ?`,
                  )
                  .all(pool)
          ) as Array<{ pool: string }>;
          for (const { pool } of pools) {
            resolved.push(...this.resolveDeferredForPoolInTx(pool));
          }
        })();
        return resolved;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to resolve deferred breaker notifications: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveConfirmedCloseRecovery(
    recovery: ConfirmedCloseRecovery,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // Insert-if-absent with an identical-payload guard: a blind
        // ON CONFLICT DO UPDATE would let a replayed/stale writer overwrite a
        // recovery payload that a newer booking path depends on. Same id with
        // a DIFFERENT payload is a divergence and fails loudly; the identical
        // re-write (same confirmed close re-journaled) is a no-op.
        const inserted = this.db
          .query(
            `INSERT INTO confirmed_close_recovery
             (id, engine, exchange, symbol, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .run(
            recovery.id,
            recovery.engine,
            recovery.exchange,
            recovery.symbol,
            recovery.payload,
            recovery.createdAt,
          );
        if (inserted.changes > 0) return;
        const existing = this.db
          .query(
            `SELECT engine, exchange, symbol, payload
             FROM confirmed_close_recovery WHERE id = ?`,
          )
          .get(recovery.id) as {
          engine: string;
          exchange: string;
          symbol: string;
          payload: string;
        } | null;
        if (existing === null) {
          throw new Error(
            `recovery ${recovery.id} conflicted without a readable committed row`,
          );
        }
        if (
          existing.payload !== recovery.payload ||
          existing.engine !== recovery.engine ||
          existing.exchange !== recovery.exchange ||
          existing.symbol !== recovery.symbol
        ) {
          throw new Error(
            `recovery ${recovery.id} already exists with a different payload`,
          );
        }
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save confirmed-close recovery ${recovery.id}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listConfirmedCloseRecoveries(
    engine: string,
    exchange: string,
    symbol: string,
    timeframe?: string,
  ): Effect.Effect<
    readonly ConfirmedCloseRecovery[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT id, engine, exchange, symbol, payload, created_at
             FROM confirmed_close_recovery
             WHERE engine = ? AND exchange = ? AND symbol = ?
             ORDER BY created_at, id`,
          )
          .all(engine, exchange, symbol) as Array<{
          id: string;
          engine: string;
          exchange: string;
          symbol: string;
          payload: string;
          created_at: string;
        }>;
        // Timeframe scope (finding 9): the recovery key has no timeframe
        // column, so filter on the payload's trade/state timeframe. An
        // unparseable payload stays listed for every timeframe so the
        // owning engine still fails closed on it instead of silently
        // skipping another timeframe's corrupt row.
        const scoped =
          timeframe === undefined
            ? rows
            : rows.filter((r) => {
                try {
                  const parsed = JSON.parse(r.payload) as {
                    trade?: { timeframe?: unknown };
                    state?: { timeframe?: unknown };
                  };
                  const tf = parsed.trade?.timeframe ?? parsed.state?.timeframe;
                  return tf === undefined || tf === timeframe;
                } catch {
                  return true;
                }
              });
        return scoped.map((r) => ({
          id: r.id,
          engine: r.engine,
          exchange: r.exchange,
          symbol: r.symbol,
          payload: r.payload,
          createdAt: r.created_at,
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list confirmed-close recoveries: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  deleteConfirmedCloseRecovery(
    id: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .query("DELETE FROM confirmed_close_recovery WHERE id = ?")
          .run(id);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to delete confirmed-close recovery ${id}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getGridLedgerGeneration(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<number, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT generation FROM grid_ledger_generations
             WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
          )
          .get(exchange, symbol, timeframe) as { generation: number } | null;
        return row?.generation ?? 0;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to read grid ledger generation: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  resetGridState(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .transaction(() => {
            this.claimGridLedgerWriterInTx(exchange, symbol, timeframe);
            this.db
              .query(
                `DELETE FROM grid_paper_state
                 WHERE exchange = ? AND symbol = ? AND timeframe = ?`,
              )
              .run(exchange, symbol, timeframe);
            // Reset keeps the trade history, so advance the generation the
            // deterministic close ids are namespaced by: the next replay's
            // closes are new rows instead of colliding with committed ones.
            this.db
              .query(
                `INSERT INTO grid_ledger_generations
                 (exchange, symbol, timeframe, generation)
                 VALUES (?, ?, ?, 1)
                 ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET
                   generation = generation + 1`,
              )
              .run(exchange, symbol, timeframe);
          })
          .immediate();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to reset grid paper state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /** Shared live-grid provenance gate (review 6312368739 A1): a LIVE
   *  fill must carry its strategy fingerprint or it cannot enter the
   *  readiness cohort. Both grid writers apply it — the atomic exit
   *  path must not accept untagged live evidence the plain writer
   *  rejects. Simulated (paper) fills record without provenance. */
  private gridProvenanceViolation(trade: GridPaperTrade): string | undefined {
    const isLive =
      trade.fillSource === "live" ||
      trade.executionEnvironment?.endsWith("-live") === true;
    if (isLive && !trade.strategyConfigFingerprint) {
      return `Refusing to record live grid trade ${trade.id}: missing strategy_config_fingerprint (provenance)`;
    }
    return undefined;
  }

  recordGridTrade(
    trade: GridPaperTrade,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    const violation = this.gridProvenanceViolation(trade);
    if (violation !== undefined) {
      return Effect.fail(new PaperTradingRepositoryError(violation));
    }
    return Effect.try({
      try: () => {
        this.db
          .transaction(() => {
            this.claimGridLedgerWriterInTx(
              trade.exchange,
              trade.symbol,
              trade.timeframe,
            );
            const inserted = this.insertGridTradeRow(trade);
            if (!inserted) {
              // Idempotent replay only for the SAME trade: a same-id row
              // with a different payload used to be dropped silently by
              // ON CONFLICT DO NOTHING, hiding a divergent booking.
              const stored = this.gridTradeReplayRowInTx(trade.id);
              if (stored === null) {
                throw new Error(
                  `grid trade ${trade.id} insert conflicted without a readable committed row`,
                );
              }
              const mismatches = gridTradeReplayMismatches(stored, trade);
              if (mismatches.length > 0) {
                throw new Error(
                  `grid trade ${trade.id} diverges from committed row: ${mismatches.join(", ")}`,
                );
              }
            }
          })
          .immediate();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record grid paper trade: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /** Upsert the grid state row. Caller supplies the transaction boundary. */
  private upsertGridStateRow(state: GridPaperState): void {
    this.db
      .query(
        `INSERT INTO grid_paper_state
         (exchange, symbol, timeframe, initial_capital, capital, peak_capital, capital_decimal, peak_capital_decimal, paused, side,
          entry_price, entry_price_decimal, entry_order_id, entry_client_oid, entry_filled_qty,
          entry_filled_qty_decimal, entry_fee, entry_fee_decimal, entry_fill_source,
          strategy_config_fingerprint, cohort_id, candidate_lock_at, dataset_cutoff_at,
          entry_opened_at, execution_environment,
          grid_step_pct, grid_max_grids, grid_pause_after_loss_bars,
          fee_pct, slippage_bps, trend_filter_period, max_position_pct,
          max_drawdown_pct, leverage, killed, last_timestamp, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET
           initial_capital = excluded.initial_capital,
           capital = excluded.capital,
           peak_capital = excluded.peak_capital,
           capital_decimal = excluded.capital_decimal,
           peak_capital_decimal = excluded.peak_capital_decimal,
           paused = excluded.paused,
           side = excluded.side,
           entry_price = excluded.entry_price,
           entry_price_decimal = excluded.entry_price_decimal,
           entry_order_id = excluded.entry_order_id,
           entry_client_oid = excluded.entry_client_oid,
           entry_filled_qty = excluded.entry_filled_qty,
           entry_filled_qty_decimal = excluded.entry_filled_qty_decimal,
           entry_fee = excluded.entry_fee,
           entry_fee_decimal = excluded.entry_fee_decimal,
           entry_fill_source = excluded.entry_fill_source,
           strategy_config_fingerprint = excluded.strategy_config_fingerprint,
           cohort_id = excluded.cohort_id,
           candidate_lock_at = excluded.candidate_lock_at,
           dataset_cutoff_at = excluded.dataset_cutoff_at,
           entry_opened_at = excluded.entry_opened_at,
           execution_environment = excluded.execution_environment,
           grid_step_pct = excluded.grid_step_pct,
           grid_max_grids = excluded.grid_max_grids,
           grid_pause_after_loss_bars = excluded.grid_pause_after_loss_bars,
           fee_pct = excluded.fee_pct,
           slippage_bps = excluded.slippage_bps,
           trend_filter_period = excluded.trend_filter_period,
           max_position_pct = excluded.max_position_pct,
           max_drawdown_pct = excluded.max_drawdown_pct,
           leverage = excluded.leverage,
           killed = excluded.killed,
           last_timestamp = excluded.last_timestamp,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.exchange,
        state.symbol,
        state.timeframe,
        ...gridStateSqlValues(state),
      );
  }

  /** Insert one grid trade row (idempotent). Caller supplies the transaction
   *  boundary. Returns true when the row was actually inserted. */
  private insertGridTradeRow(trade: GridPaperTrade): boolean {
    const result = this.db
      .query(
        `INSERT INTO grid_paper_trades
         (id, exchange, symbol, timeframe, side, entry_price, exit_price,
          capital_before, capital_after, pnl_pct,
          entry_price_decimal, exit_price_decimal, capital_before_decimal,
          capital_after_decimal, pnl_pct_decimal, fill_source, entry_order_id,
          entry_client_oid, exit_order_id, exit_client_oid, entry_filled_qty,
          entry_filled_qty_decimal, exit_filled_qty, exit_filled_qty_decimal,
          entry_fee, entry_fee_decimal, exit_fee, exit_fee_decimal,
          realized_pnl_pct, realized_pnl_pct_decimal,
          strategy_config_fingerprint, cohort_id, candidate_lock_at, dataset_cutoff_at,
          entry_opened_at, execution_environment, exit_reason, opened_at, closed_at,
          booked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(...gridTradeSqlValues(trade), trade.bookedAt?.toISOString() ?? null);
    return result.changes > 0;
  }

  /** Read the canonical replay identity of one committed grid close. Caller
   *  supplies the transaction boundary. */
  private gridTradeReplayRowInTx(id: string): GridTradeReplayRow | null {
    return this.db
      .query(
        `SELECT exchange, symbol, timeframe, side,
                COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                COALESCE(exit_price_decimal, CAST(exit_price AS TEXT)) AS exit_price_value,
                COALESCE(capital_before_decimal, CAST(capital_before AS TEXT)) AS capital_before_value,
                COALESCE(capital_after_decimal, CAST(capital_after AS TEXT)) AS capital_after_value,
                COALESCE(pnl_pct_decimal, CAST(pnl_pct AS TEXT)) AS pnl_pct_value,
                fill_source, entry_order_id, entry_client_oid, exit_order_id, exit_client_oid,
                COALESCE(entry_filled_qty_decimal, CAST(entry_filled_qty AS TEXT)) AS entry_filled_qty_value,
                COALESCE(exit_filled_qty_decimal, CAST(exit_filled_qty AS TEXT)) AS exit_filled_qty_value,
                COALESCE(entry_fee_decimal, CAST(entry_fee AS TEXT)) AS entry_fee_value,
                COALESCE(exit_fee_decimal, CAST(exit_fee AS TEXT)) AS exit_fee_value,
                COALESCE(realized_pnl_pct_decimal, CAST(realized_pnl_pct AS TEXT)) AS realized_pnl_pct_value,
                strategy_config_fingerprint, cohort_id, candidate_lock_at,
                dataset_cutoff_at, entry_opened_at, execution_environment,
                exit_reason, opened_at, closed_at,
                (entry_price_decimal IS NULL OR exit_price_decimal IS NULL
                  OR capital_before_decimal IS NULL OR capital_after_decimal IS NULL
                  OR pnl_pct_decimal IS NULL OR entry_filled_qty_decimal IS NULL
                  OR exit_filled_qty_decimal IS NULL OR entry_fee_decimal IS NULL
                  OR exit_fee_decimal IS NULL OR realized_pnl_pct_decimal IS NULL)
                  AS legacy_decimals
         FROM grid_paper_trades
         WHERE id = ?`,
      )
      .get(id) as GridTradeReplayRow | null;
  }

  /**
   * Anchor the UTC day's opening capital the first time the day trades.
   *
   * `getStartOfDayCapital` used to WRITE this row on first use, so the
   * baseline was "capital when some engine first asked" -- after a loss that
   * silently became the already-reduced balance and hid the day's real loss
   * from every limit (state-machines.md RISK-03c). Writing it from the trade
   * path with `capitalBefore` makes the baseline "capital before the day's
   * first trade" for every engine, and DO NOTHING keeps the first trade of
   * the day authoritative.
   */
  /** Persisted portfolio capital, or null when no portfolio row exists yet. */
  private portfolioCapitalValue(): Decimal | null {
    const row = this.db
      .query(
        `SELECT COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value
         FROM paper_portfolio WHERE id = 1`,
      )
      .get() as { capital_value: string } | null;
    return row ? new Decimal(row.capital_value) : null;
  }

  /** The anchored start-of-day capital for a date key, or null when unanchored. */
  private startOfDayCapitalValue(
    dateKey: string,
    pool: string = "paper",
  ): Decimal | null {
    const row = this.db
      .query(
        `SELECT COALESCE(start_capital_decimal, CAST(start_capital AS TEXT)) AS start_capital_value
         FROM paper_start_of_day_capital WHERE date = ? AND pool = ?`,
      )
      .get(dateKey, normalizeCapitalPool(pool) ?? pool) as {
      start_capital_value: string;
    } | null;
    return row ? new Decimal(row.start_capital_value) : null;
  }

  /**
   * Insert a pending breaker notification. Caller supplies the transaction
   * boundary (a grid/ladder close commit). INSERT OR IGNORE keeps a replayed
   * close from duplicating the outbox row.
   */
  private insertBreakerNotification(
    id: string,
    realizedPnl: Decimal,
    startOfDayCapital: Decimal,
    dateKey: string,
    pool?: string,
    anchorPending = false,
  ): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO breaker_notifications_pending
         (id, realized_pnl_decimal, start_of_day_capital_decimal, date, pool, anchor_pending, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        realizedPnl.toString(),
        startOfDayCapital.toString(),
        dateKey,
        pool ?? null,
        anchorPending ? 1 : 0,
        new Date().toISOString(),
      );
  }

  private ensureStartOfDayCapital(
    dateKey: string,
    capitalBefore: Decimal,
    pool: string = "paper",
  ): void {
    this.db
      .query(
        `INSERT INTO paper_start_of_day_capital
         (date, pool, start_capital, start_capital_decimal, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(date, pool) DO NOTHING`,
      )
      .run(
        dateKey,
        normalizeCapitalPool(pool) ?? pool,
        toNumber(capitalBefore),
        capitalBefore.toString(),
        new Date().toISOString(),
      );
  }

  private deleteRecoveryRowInTx(recoveryId: string | undefined): void {
    if (recoveryId === undefined) return;
    this.db
      .query("DELETE FROM confirmed_close_recovery WHERE id = ?")
      .run(recoveryId);
  }

  private tradeExistsInTx(table: string, id: string): boolean {
    // table is a literal from this class only (never interpolated input).
    const row = this.db
      .query(`SELECT 1 FROM ${table} WHERE id = ?`)
      .get(id) as { "1": number } | null;
    return row !== null;
  }

  /**
   * Record a grid exit AND its resulting state atomically.
   *
   * Splitting these writes let a crash commit the trade row while the state
   * still said "open", so the next iteration closed the same position again
   * and double-booked the exit (state-machines.md RISK-04a).
   */
  recordGridExit(
    trade: GridPaperTrade,
    state: GridPaperState,
    recoveryId?: string,
  ): Effect.Effect<GridExitRecordResult, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        let committed: GridExitRecordResult | null = null;
        // Post-exit coherence is validated BEFORE both the first-write and
        // the already-booked branch: a malformed snapshot must never persist
        // a mismatched capital/key/state, and the fence is claimed for the
        // validated ledger key only (trade and state must name the same key).
        const coherence = gridExitReplayStateMismatches(trade, state);
        if (coherence.length > 0) {
          throw new Error(
            `grid exit ${trade.id} has an incoherent post-exit snapshot: ${coherence.join(", ")}`,
          );
        }
        const violation = this.gridProvenanceViolation(trade);
        if (violation !== undefined) {
          throw new Error(violation);
        }
        this.db
          .transaction(() => {
            this.claimGridLedgerWriterInTx(
              trade.exchange,
              trade.symbol,
              trade.timeframe,
            );
            // Fill replay is idempotent AND a no-op for position state when
            // the close already booked: a concurrent/restarted writer may
            // have booked it and advanced state past this snapshot, so
            // writing the stored state would resurrect the closed position.
            // The replay must still be the SAME fill; a divergent idempotency
            // payload is a booking error, not a silent success.
            const stored = this.gridTradeReplayRowInTx(trade.id);
            const alreadyBooked = stored !== null;
            if (alreadyBooked) {
              const mismatches = gridTradeReplayMismatches(stored, trade);
              if (mismatches.length > 0) {
                throw new Error(
                  `grid exit replay ${trade.id} diverges from committed booking: ${mismatches.join(", ")}`,
                );
              }
            } else {
              const inserted = this.insertGridTradeRow(trade);
              if (!inserted) {
                throw new Error(
                  `grid exit ${trade.id} insert conflicted without a readable committed row`,
                );
              }
              this.upsertGridStateRow(state);
            }
            this.deleteRecoveryRowInTx(recoveryId);
            // Risk/booking day uses the booking instant (bookedAt) when the
            // engine supplied one, not the trade's deterministic fill
            // timestamp: a replay books historical candle closes "now", so
            // keying the breaker day off closedAt would strand every replayed
            // loss outside the live daily-loss window and the breaker could
            // never halt later replay entries. Direct repository callers that
            // pass no bookedAt keep the historical closedAt behavior.
            const dateKey = (trade.bookedAt ?? trade.closedAt)
              .toISOString()
              .slice(0, 10);
            this.ensureStartOfDayCapital(dateKey, trade.capitalBefore, "grid");
            // Durably link the breaker accounting to this committed exit
            // (PR #490 finding 1): the pending row lands in the SAME
            // transaction, so a breaker write failure after this commit can
            // be replayed by the next iteration's drain instead of losing
            // the loss (and its halt) permanently.
            const baseline =
              this.startOfDayCapitalValue(dateKey, "grid") ??
              trade.capitalBefore;
            this.insertBreakerNotification(
              trade.id,
              trade.capitalAfter.minus(trade.capitalBefore),
              baseline,
              dateKey,
              "grid",
            );
            const notification = this.breakerNotificationById(trade.id);
            if (notification === null) {
              throw new Error(
                `grid exit ${trade.id} committed without its breaker notification`,
              );
            }
            committed = {
              ...notification,
              outcome: alreadyBooked ? "already_booked" : "booked",
            };
          })
          .immediate();
        if (committed === null) {
          throw new Error(`grid exit ${trade.id} produced no booking result`);
        }
        return committed;
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record grid exit: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listRecentGridTrades(
    exchange: string,
    symbol: string,
    timeframe: string,
    limit: number,
  ): Effect.Effect<
    readonly GridPaperTrade[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT id, exchange, symbol, timeframe, side,
                    COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                    COALESCE(exit_price_decimal, CAST(exit_price AS TEXT)) AS exit_price_value,
                    COALESCE(capital_before_decimal, CAST(capital_before AS TEXT)) AS capital_before_value,
                    COALESCE(capital_after_decimal, CAST(capital_after AS TEXT)) AS capital_after_value,
                    COALESCE(pnl_pct_decimal, CAST(pnl_pct AS TEXT)) AS pnl_pct_value,
                    fill_source, entry_order_id, entry_client_oid, exit_order_id, exit_client_oid,
                    COALESCE(entry_filled_qty_decimal, CAST(entry_filled_qty AS TEXT)) AS entry_filled_qty_value,
                    COALESCE(exit_filled_qty_decimal, CAST(exit_filled_qty AS TEXT)) AS exit_filled_qty_value,
                    COALESCE(entry_fee_decimal, CAST(entry_fee AS TEXT)) AS entry_fee_value,
                    COALESCE(exit_fee_decimal, CAST(exit_fee AS TEXT)) AS exit_fee_value,
                    COALESCE(realized_pnl_pct_decimal, CAST(realized_pnl_pct AS TEXT)) AS realized_pnl_pct_value,
                    strategy_config_fingerprint, cohort_id, candidate_lock_at,
                    dataset_cutoff_at, entry_opened_at, execution_environment,
                    exit_reason, opened_at, closed_at
             FROM grid_paper_trades
             WHERE exchange = ? AND symbol = ? AND timeframe = ?
             ORDER BY closed_at DESC
             LIMIT ?`,
          )
          .all(exchange, symbol, timeframe, limit) as Array<{
          id: string;
          exchange: string;
          symbol: string;
          timeframe: string;
          side: string;
          entry_price_value: string;
          exit_price_value: string;
          capital_before_value: string;
          capital_after_value: string;
          pnl_pct_value: string;
          fill_source: "simulated" | "live" | null;
          entry_order_id: string | null;
          entry_client_oid: string | null;
          exit_order_id: string | null;
          exit_client_oid: string | null;
          entry_filled_qty_value: string | null;
          exit_filled_qty_value: string | null;
          entry_fee_value: string | null;
          exit_fee_value: string | null;
          realized_pnl_pct_value: string | null;
          strategy_config_fingerprint: string | null;
          cohort_id: string | null;
          candidate_lock_at: string | null;
          dataset_cutoff_at: string | null;
          entry_opened_at: string | null;
          execution_environment:
            | "bitget-demo"
            | "bitget-live"
            | "bybit-demo"
            | "bybit-live"
            | null;
          exit_reason: string;
          opened_at: string;
          closed_at: string;
        }>;

        return rows.map((r) => ({
          id: r.id,
          exchange: r.exchange,
          symbol: r.symbol,
          timeframe: r.timeframe,
          side: (r.side as GridPaperState["side"]) ?? "long",
          entryPrice: new Decimal(r.entry_price_value),
          exitPrice: new Decimal(r.exit_price_value),
          capitalBefore: new Decimal(r.capital_before_value),
          capitalAfter: new Decimal(r.capital_after_value),
          pnlPct: new Decimal(r.pnl_pct_value),
          fillSource: r.fill_source ?? undefined,
          entryOrderId: r.entry_order_id ?? undefined,
          entryClientOid: r.entry_client_oid ?? undefined,
          exitOrderId: r.exit_order_id ?? undefined,
          exitClientOid: r.exit_client_oid ?? undefined,
          entryFilledQty: r.entry_filled_qty_value
            ? new Decimal(r.entry_filled_qty_value)
            : undefined,
          exitFilledQty: r.exit_filled_qty_value
            ? new Decimal(r.exit_filled_qty_value)
            : undefined,
          entryFee: r.entry_fee_value
            ? new Decimal(r.entry_fee_value)
            : undefined,
          exitFee: r.exit_fee_value ? new Decimal(r.exit_fee_value) : undefined,
          realizedPnlPct: r.realized_pnl_pct_value
            ? new Decimal(r.realized_pnl_pct_value)
            : undefined,
          strategyConfigFingerprint: r.strategy_config_fingerprint ?? undefined,
          cohortId: r.cohort_id ?? undefined,
          candidateLockAt: r.candidate_lock_at
            ? new Date(r.candidate_lock_at)
            : undefined,
          datasetCutoffAt: r.dataset_cutoff_at
            ? new Date(r.dataset_cutoff_at)
            : undefined,
          entryOpenedAt: r.entry_opened_at
            ? new Date(r.entry_opened_at)
            : undefined,
          executionEnvironment: r.execution_environment ?? undefined,
          exitReason: r.exit_reason as GridPaperTrade["exitReason"],
          openedAt: new Date(r.opened_at),
          closedAt: new Date(r.closed_at),
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list grid paper trades: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listWatchlist(
    exchange: string,
    timeframe: string,
  ): Effect.Effect<
    readonly WatchlistEntry[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT exchange, symbol, timeframe, return_pct,
                    profitable_windows_pct, aggregate_return_pct,
                    grid_step_pct, grid_max_grids, grid_pause_after_loss_bars,
                    target_ratio, chop_gate_adx, oos_trades,
                    fills_per_day, edge_per_trade_pct, volatility,
                    allocated_weight, updated_at
             FROM watchlist
             WHERE exchange = ? AND timeframe = ?
             ORDER BY aggregate_return_pct DESC`,
          )
          .all(exchange, timeframe) as Array<{
          exchange: string;
          symbol: string;
          timeframe: string;
          return_pct: number;
          profitable_windows_pct: number;
          aggregate_return_pct: number;
          grid_step_pct: number;
          grid_max_grids: number;
          grid_pause_after_loss_bars: number;
          target_ratio: number | null;
          chop_gate_adx: number | null;
          oos_trades: number | null;
          fills_per_day: number | null;
          edge_per_trade_pct: number | null;
          volatility: number | null;
          allocated_weight: number | null;
          updated_at: string;
        }>;

        return rows.map((r) => ({
          exchange: r.exchange,
          symbol: r.symbol,
          timeframe: r.timeframe,
          returnPct: r.return_pct,
          profitableWindowsPct: r.profitable_windows_pct,
          aggregateReturnPct: r.aggregate_return_pct,
          gridStepPct: r.grid_step_pct,
          gridMaxGrids: r.grid_max_grids,
          gridPauseAfterLossBars: r.grid_pause_after_loss_bars,
          targetRatio: r.target_ratio ?? 1,
          chopGateAdx: r.chop_gate_adx ?? 0,
          oosTrades: r.oos_trades ?? 0,
          fillsPerDay: r.fills_per_day ?? 0,
          edgePerTradePct: r.edge_per_trade_pct ?? 0,
          volatility: r.volatility ?? 0,
          allocatedWeight: r.allocated_weight ?? 0,
          updatedAt: new Date(r.updated_at),
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list watchlist: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  private runWatchlistUpsert(entries: readonly WatchlistEntry[]): void {
    const upsert = this.db.query(
      `INSERT INTO watchlist
       (exchange, symbol, timeframe, return_pct, profitable_windows_pct,
        aggregate_return_pct, grid_step_pct, grid_max_grids,
        grid_pause_after_loss_bars, target_ratio, chop_gate_adx, oos_trades,
        fills_per_day, edge_per_trade_pct, volatility, allocated_weight,
        updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET
         return_pct = excluded.return_pct,
         profitable_windows_pct = excluded.profitable_windows_pct,
         aggregate_return_pct = excluded.aggregate_return_pct,
         grid_step_pct = excluded.grid_step_pct,
         grid_max_grids = excluded.grid_max_grids,
         grid_pause_after_loss_bars = excluded.grid_pause_after_loss_bars,
         target_ratio = excluded.target_ratio,
         chop_gate_adx = excluded.chop_gate_adx,
         oos_trades = excluded.oos_trades,
         fills_per_day = excluded.fills_per_day,
         edge_per_trade_pct = excluded.edge_per_trade_pct,
         volatility = excluded.volatility,
         allocated_weight = excluded.allocated_weight,
         updated_at = excluded.updated_at`,
    );
    for (const e of entries) {
      upsert.run(
        e.exchange,
        e.symbol,
        e.timeframe,
        e.returnPct,
        e.profitableWindowsPct,
        e.aggregateReturnPct,
        e.gridStepPct,
        e.gridMaxGrids,
        e.gridPauseAfterLossBars,
        e.targetRatio,
        e.chopGateAdx,
        e.oosTrades,
        e.fillsPerDay,
        e.edgePerTradePct,
        e.volatility,
        e.allocatedWeight,
        e.updatedAt.toISOString(),
      );
    }
  }

  upsertWatchlist(
    entries: readonly WatchlistEntry[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db.transaction(() => {
          this.runWatchlistUpsert(entries);
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to upsert watchlist: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  replaceWatchlist(
    exchange: string,
    timeframe: string,
    entries: readonly WatchlistEntry[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db.transaction(() => {
          this.db
            .query("DELETE FROM watchlist WHERE exchange = ? AND timeframe = ?")
            .run(exchange, timeframe);
          this.runWatchlistUpsert(entries);
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to replace watchlist: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  clearWatchlist(
    exchange: string,
    timeframe: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .query("DELETE FROM watchlist WHERE exchange = ? AND timeframe = ?")
          .run(exchange, timeframe);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to clear watchlist: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  /**
   * Record a flow-trade exit and persist the FLAT flow state in ONE
   * transaction.
   *
   * The close used to send the venue order and then delete the state row with
   * no history behind it, so the engine had no realized PnL, no trade count,
   * and no way to tell a restart from a fresh account (state-machines.md
   * RISK-03). Deleting the row ALSO deleted the updated capital: the next
   * iteration fell back to the configured opening capital and booked
   * 1000→990 twice for two 10-unit losses (PR #490 finding 5). The flat row
   * written here carries `capitalAfter` as the account's persisted capital.
   */
  recordFlowClose(
    trade: FlowTradeRecord,
    exchange: string,
    symbol: string,
    peakCapitalAfter?: Decimal,
    recoveryId?: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db.transaction(() => {
          // Exact Decimal strings win over the REAL mirrors (finding 14).
          const dec = (value: string | undefined, fallback: number): string =>
            value ?? String(fallback);
          const capitalAfterDec = dec(
            trade.capitalAfterDecimal,
            trade.capitalAfter,
          );
          const capitalBeforeDec = dec(
            trade.capitalBeforeDecimal,
            trade.capitalBefore,
          );
          // High-water mark (finding 6): never lowered by this close —
          // max(previously persisted peak, caller peak, capitalAfter).
          const existingPeakRow = this.db
            .query(
              `SELECT COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_value
               FROM flow_trade_state WHERE exchange = ? AND symbol = ?`,
            )
            .get(exchange, symbol) as { peak_value: string | null } | null;
          const peakCandidates = [
            new Decimal(capitalAfterDec),
            new Decimal(capitalBeforeDec),
          ];
          if (peakCapitalAfter !== undefined)
            peakCandidates.push(peakCapitalAfter);
          if (existingPeakRow?.peak_value != null)
            peakCandidates.push(new Decimal(existingPeakRow.peak_value));
          const peakDec = Decimal.max(...peakCandidates);
          const alreadyBooked =
            recoveryId !== undefined &&
            this.tradeExistsInTx("flow_trades", trade.id);
          if (!alreadyBooked)
            this.db
              .query(
                `INSERT INTO flow_trades
               (id, exchange, symbol, timeframe, side, entry_price, exit_price,
                qty, capital_before, capital_after, pnl, pnl_pct,
                entry_price_decimal, exit_price_decimal, qty_decimal,
                capital_before_decimal, capital_after_decimal, pnl_decimal,
                pnl_pct_decimal, exit_order_id, exit_reason, opened_at, closed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                trade.id,
                trade.exchange,
                trade.symbol,
                trade.timeframe,
                trade.side,
                trade.entryPrice,
                trade.exitPrice,
                trade.qty,
                trade.capitalBefore,
                trade.capitalAfter,
                trade.pnl,
                trade.pnlPct,
                dec(trade.entryPriceDecimal, trade.entryPrice),
                dec(trade.exitPriceDecimal, trade.exitPrice),
                dec(trade.qtyDecimal, trade.qty),
                capitalBeforeDec,
                capitalAfterDec,
                dec(trade.pnlDecimal, trade.pnl),
                dec(trade.pnlPctDecimal, trade.pnlPct),
                trade.exitOrderId ?? null,
                trade.exitReason,
                trade.openedAt.toISOString(),
                trade.closedAt.toISOString(),
              );
          // Already-booked replay is a NO-OP for position state and the
          // daily anchor (finding 12): another process booked this close
          // and may since have opened a new position — the stored flat
          // snapshot must not overwrite it. Only consume the recovery row.
          if (alreadyBooked) {
            this.deleteRecoveryRowInTx(recoveryId);
            return;
          }
          // Flat state, NOT a delete: capitalAfter stays the persisted
          // account capital so the next iteration reloads it instead of
          // resetting to the configured opening capital (finding 5). The
          // peak (finding 6) and cleared partial-close accumulators
          // (finding 7) persist alongside it.
          this.db
            .query(
              `INSERT INTO flow_trade_state
               (exchange, symbol, side, entry_price, qty, entry_time, stop_price,
                last_peak, exit_at, order_id, capital, capital_decimal,
                peak_capital, peak_capital_decimal, partial_filled_qty,
                partial_pnl_decimal, atr, stage, entry_ofi_sign,
                last_price, killed, updated_at)
               VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, 0, ?)
               ON CONFLICT(exchange, symbol) DO UPDATE SET
                 side = NULL,
                 entry_price = NULL,
                 qty = NULL,
                 entry_time = NULL,
                 stop_price = NULL,
                 last_peak = NULL,
                 exit_at = NULL,
                 order_id = NULL,
                 capital = excluded.capital,
                 capital_decimal = excluded.capital_decimal,
                 peak_capital = excluded.peak_capital,
                 peak_capital_decimal = excluded.peak_capital_decimal,
                 partial_filled_qty = NULL,
                 partial_pnl_decimal = NULL,
                 atr = NULL,
                 stage = NULL,
                 entry_ofi_sign = NULL,
                 last_price = excluded.last_price,
                 killed = 0,
                 updated_at = excluded.updated_at`,
            )
            .run(
              exchange,
              symbol,
              trade.capitalAfter,
              capitalAfterDec,
              toNumber(peakDec),
              peakDec.toString(),
              trade.exitPrice,
              trade.closedAt.getTime(),
            );
          this.ensureStartOfDayCapital(
            trade.closedAt.toISOString().slice(0, 10),
            new Decimal(capitalBeforeDec),
            flowPoolKey(exchange, symbol),
          );
          this.deleteRecoveryRowInTx(recoveryId);
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record flow close: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  recordFlowPartialFill(
    trade: FlowTradeRecord,
    heldState: FlowTradeState,
    peakCapitalAfter?: Decimal,
    recoveryId?: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db.transaction(() => {
          const dec = (value: string | undefined, fallback: number): string =>
            value ?? String(fallback);
          const capitalAfterDec = dec(
            trade.capitalAfterDecimal,
            trade.capitalAfter,
          );
          const capitalBeforeDec = dec(
            trade.capitalBeforeDecimal,
            trade.capitalBefore,
          );
          const existingPeakRow = this.db
            .query(
              `SELECT COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_value
               FROM flow_trade_state WHERE exchange = ? AND symbol = ?`,
            )
            .get(trade.exchange, trade.symbol) as {
            peak_value: string | null;
          } | null;
          const peakCandidates = [
            new Decimal(capitalAfterDec),
            new Decimal(capitalBeforeDec),
          ];
          if (peakCapitalAfter !== undefined)
            peakCandidates.push(peakCapitalAfter);
          if (heldState.peakCapitalDecimal !== undefined)
            peakCandidates.push(new Decimal(heldState.peakCapitalDecimal));
          if (existingPeakRow?.peak_value != null)
            peakCandidates.push(new Decimal(existingPeakRow.peak_value));
          const peakDec = Decimal.max(...peakCandidates);
          const alreadyBooked =
            recoveryId !== undefined &&
            this.tradeExistsInTx("flow_trades", trade.id);
          if (!alreadyBooked) {
            this.db
              .query(
                `INSERT INTO flow_trades
                 (id, exchange, symbol, timeframe, side, entry_price, exit_price,
                  qty, capital_before, capital_after, pnl, pnl_pct,
                  entry_price_decimal, exit_price_decimal, qty_decimal,
                  capital_before_decimal, capital_after_decimal, pnl_decimal,
                  pnl_pct_decimal, exit_order_id, exit_reason, opened_at, closed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                trade.id,
                trade.exchange,
                trade.symbol,
                trade.timeframe,
                trade.side,
                trade.entryPrice,
                trade.exitPrice,
                trade.qty,
                trade.capitalBefore,
                trade.capitalAfter,
                trade.pnl,
                trade.pnlPct,
                dec(trade.entryPriceDecimal, trade.entryPrice),
                dec(trade.exitPriceDecimal, trade.exitPrice),
                dec(trade.qtyDecimal, trade.qty),
                capitalBeforeDec,
                capitalAfterDec,
                dec(trade.pnlDecimal, trade.pnl),
                dec(trade.pnlPctDecimal, trade.pnlPct),
                trade.exitOrderId ?? null,
                trade.exitReason,
                trade.openedAt.toISOString(),
                trade.closedAt.toISOString(),
              );
          } else {
            // Already-booked replay: NO-OP for held position state and
            // the daily anchor (finding 12) — only consume the row.
            this.deleteRecoveryRowInTx(recoveryId);
            return;
          }
          // Held state (reduced qty, advanced exact capital) lands in the
          // SAME transaction as the fill row: neither can survive without
          // the other.
          this.db
            .query(
              `INSERT INTO flow_trade_state
               (exchange, symbol, side, entry_price, qty, entry_time, stop_price,
                last_peak, exit_at, order_id, capital, capital_decimal,
                peak_capital, peak_capital_decimal, partial_filled_qty,
                partial_pnl_decimal, atr, stage, entry_ofi_sign,
                last_price, killed, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(exchange, symbol) DO UPDATE SET
                 side = excluded.side,
                 entry_price = excluded.entry_price,
                 qty = excluded.qty,
                 entry_time = excluded.entry_time,
                 stop_price = excluded.stop_price,
                 last_peak = excluded.last_peak,
                 exit_at = excluded.exit_at,
                 order_id = excluded.order_id,
                 capital = excluded.capital,
                 capital_decimal = excluded.capital_decimal,
                 peak_capital = excluded.peak_capital,
                 peak_capital_decimal = excluded.peak_capital_decimal,
                 partial_filled_qty = excluded.partial_filled_qty,
                 partial_pnl_decimal = excluded.partial_pnl_decimal,
                 atr = excluded.atr,
                 stage = excluded.stage,
                 entry_ofi_sign = excluded.entry_ofi_sign,
                 last_price = excluded.last_price,
                 killed = excluded.killed,
                 updated_at = excluded.updated_at`,
            )
            .run(
              heldState.exchange,
              heldState.symbol,
              heldState.side,
              heldState.entryPrice,
              heldState.qty,
              heldState.entryTime,
              heldState.stopPrice,
              heldState.lastPeak,
              heldState.exitAt,
              heldState.orderId,
              heldState.capital,
              heldState.capitalDecimal ?? capitalAfterDec,
              toNumber(peakDec),
              peakDec.toString(),
              heldState.partialFilledQty ?? null,
              heldState.partialPnlDecimal ?? null,
              heldState.atr,
              heldState.stage,
              heldState.entryOfiSign,
              heldState.lastPrice,
              heldState.killed ? 1 : 0,
              heldState.updatedAt,
            );
          this.ensureStartOfDayCapital(
            trade.closedAt.toISOString().slice(0, 10),
            new Decimal(capitalBeforeDec),
            flowPoolKey(trade.exchange, trade.symbol),
          );
          this.deleteRecoveryRowInTx(recoveryId);
        })();
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to record flow partial fill: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getFlowTradeState(
    exchange: string,
    symbol: string,
  ): Effect.Effect<FlowTradeState | null, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const row = this.db
          .query(
            `SELECT exchange, symbol, side, entry_price, qty, entry_time,
                    stop_price, last_peak, exit_at, order_id,
                    COALESCE(capital_decimal, CAST(capital AS TEXT)) AS capital_value,
                    COALESCE(peak_capital_decimal, CAST(peak_capital AS TEXT)) AS peak_value,
                    partial_filled_qty, partial_pnl_decimal, atr,
                    stage, entry_ofi_sign, last_price, killed, updated_at
             FROM flow_trade_state
             WHERE exchange = ? AND symbol = ?`,
          )
          .get(exchange, symbol) as {
          exchange: string;
          symbol: string;
          side: string | null;
          entry_price: number | null;
          qty: number | null;
          entry_time: number | null;
          stop_price: number | null;
          last_peak: number | null;
          exit_at: number | null;
          order_id: string | null;
          capital_value: string;
          peak_value: string | null;
          partial_filled_qty: number | null;
          partial_pnl_decimal: string | null;
          atr: number | null;
          stage: string | null;
          entry_ofi_sign: number | null;
          last_price: number | null;
          killed: number;
          updated_at: number;
        } | null;

        if (!row) return null;

        return {
          exchange: row.exchange,
          symbol: row.symbol,
          side: (row.side as FlowTradeState["side"]) ?? null,
          entryPrice: row.entry_price ?? null,
          qty: row.qty ?? null,
          entryTime: row.entry_time ?? null,
          stopPrice: row.stop_price ?? null,
          lastPeak: row.last_peak ?? null,
          exitAt: row.exit_at ?? null,
          orderId: row.order_id ?? null,
          capital: toNumber(new Decimal(row.capital_value)),
          capitalDecimal: row.capital_value,
          peakCapital:
            row.peak_value === null
              ? undefined
              : toNumber(new Decimal(row.peak_value)),
          peakCapitalDecimal: row.peak_value ?? undefined,
          partialFilledQty: row.partial_filled_qty ?? undefined,
          partialPnlDecimal: row.partial_pnl_decimal ?? undefined,
          atr: row.atr ?? null,
          stage: (row.stage as FlowTradeState["stage"]) ?? null,
          entryOfiSign: row.entry_ofi_sign ?? null,
          lastPrice: row.last_price ?? null,
          killed: Boolean(row.killed),
          updatedAt: row.updated_at,
        };
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to load flow trade state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveFlowTradeState(
    state: FlowTradeState,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .query(
            `INSERT INTO flow_trade_state
             (exchange, symbol, side, entry_price, qty, entry_time, stop_price,
              last_peak, exit_at, order_id, capital, capital_decimal,
              peak_capital, peak_capital_decimal, partial_filled_qty,
              partial_pnl_decimal, atr, stage, entry_ofi_sign,
              last_price, killed, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(exchange, symbol) DO UPDATE SET
               side = excluded.side,
               entry_price = excluded.entry_price,
               qty = excluded.qty,
               entry_time = excluded.entry_time,
               stop_price = excluded.stop_price,
               last_peak = excluded.last_peak,
               exit_at = excluded.exit_at,
               order_id = excluded.order_id,
               capital = excluded.capital,
               capital_decimal = excluded.capital_decimal,
               peak_capital = excluded.peak_capital,
               peak_capital_decimal = excluded.peak_capital_decimal,
               partial_filled_qty = excluded.partial_filled_qty,
               partial_pnl_decimal = excluded.partial_pnl_decimal,
               atr = excluded.atr,
               stage = excluded.stage,
               entry_ofi_sign = excluded.entry_ofi_sign,
               last_price = excluded.last_price,
               killed = excluded.killed,
               updated_at = excluded.updated_at`,
          )
          .run(
            state.exchange,
            state.symbol,
            state.side,
            state.entryPrice,
            state.qty,
            state.entryTime,
            state.stopPrice,
            state.lastPeak,
            state.exitAt,
            state.orderId,
            state.capital,
            // Exact capital string: prefer the Decimal form the engine kept
            // (finding 14), else the number's own string (never a rounded
            // REAL round-trip).
            state.capitalDecimal ?? String(state.capital),
            state.peakCapital ?? null,
            state.peakCapitalDecimal ??
              (state.peakCapital === undefined
                ? null
                : String(state.peakCapital)),
            state.partialFilledQty ?? null,
            state.partialPnlDecimal ?? null,
            state.atr,
            state.stage,
            state.entryOfiSign,
            state.lastPrice,
            state.killed ? 1 : 0,
            state.updatedAt,
          );
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save flow trade state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  clearFlowTradeState(
    exchange: string,
    symbol: string,
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        this.db
          .query(
            "DELETE FROM flow_trade_state WHERE exchange = ? AND symbol = ?",
          )
          .run(exchange, symbol);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to clear flow trade state: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  listAllGridTrades(
    exchange: string,
    timeframe: string,
    limit: number,
    liveOnly = false,
  ): Effect.Effect<
    readonly GridPaperTrade[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        const rows = this.db
          .query(
            `SELECT id, exchange, symbol, timeframe, side,
                    COALESCE(entry_price_decimal, CAST(entry_price AS TEXT)) AS entry_price_value,
                    COALESCE(exit_price_decimal, CAST(exit_price AS TEXT)) AS exit_price_value,
                    COALESCE(capital_before_decimal, CAST(capital_before AS TEXT)) AS capital_before_value,
                    COALESCE(capital_after_decimal, CAST(capital_after AS TEXT)) AS capital_after_value,
                    COALESCE(pnl_pct_decimal, CAST(pnl_pct AS TEXT)) AS pnl_pct_value,
                    fill_source, entry_order_id, entry_client_oid, exit_order_id, exit_client_oid,
                    COALESCE(entry_filled_qty_decimal, CAST(entry_filled_qty AS TEXT)) AS entry_filled_qty_value,
                    COALESCE(exit_filled_qty_decimal, CAST(exit_filled_qty AS TEXT)) AS exit_filled_qty_value,
                    COALESCE(entry_fee_decimal, CAST(entry_fee AS TEXT)) AS entry_fee_value,
                    COALESCE(exit_fee_decimal, CAST(exit_fee AS TEXT)) AS exit_fee_value,
                    COALESCE(realized_pnl_pct_decimal, CAST(realized_pnl_pct AS TEXT)) AS realized_pnl_pct_value,
                    strategy_config_fingerprint, cohort_id, candidate_lock_at,
                    dataset_cutoff_at, entry_opened_at, execution_environment,
                    exit_reason, opened_at, closed_at
             FROM grid_paper_trades
             WHERE exchange = ? AND timeframe = ?
               AND (? = 0 OR fill_source = 'live')
             ORDER BY closed_at DESC
             LIMIT ?`,
          )
          .all(exchange, timeframe, liveOnly ? 1 : 0, limit) as Array<{
          id: string;
          exchange: string;
          symbol: string;
          timeframe: string;
          side: string;
          entry_price_value: string;
          exit_price_value: string;
          capital_before_value: string;
          capital_after_value: string;
          pnl_pct_value: string;
          fill_source: "simulated" | "live" | null;
          entry_order_id: string | null;
          entry_client_oid: string | null;
          exit_order_id: string | null;
          exit_client_oid: string | null;
          entry_filled_qty_value: string | null;
          exit_filled_qty_value: string | null;
          entry_fee_value: string | null;
          exit_fee_value: string | null;
          realized_pnl_pct_value: string | null;
          strategy_config_fingerprint: string | null;
          cohort_id: string | null;
          candidate_lock_at: string | null;
          dataset_cutoff_at: string | null;
          entry_opened_at: string | null;
          execution_environment:
            | "bitget-demo"
            | "bitget-live"
            | "bybit-demo"
            | "bybit-live"
            | null;
          exit_reason: string;
          opened_at: string;
          closed_at: string;
        }>;

        return rows.map((r) => ({
          id: r.id,
          exchange: r.exchange,
          symbol: r.symbol,
          timeframe: r.timeframe,
          side: r.side as GridPaperTrade["side"],
          entryPrice: new Decimal(r.entry_price_value),
          exitPrice: new Decimal(r.exit_price_value),
          capitalBefore: new Decimal(r.capital_before_value),
          capitalAfter: new Decimal(r.capital_after_value),
          pnlPct: new Decimal(r.pnl_pct_value),
          fillSource: r.fill_source ?? undefined,
          entryOrderId: r.entry_order_id ?? undefined,
          entryClientOid: r.entry_client_oid ?? undefined,
          exitOrderId: r.exit_order_id ?? undefined,
          exitClientOid: r.exit_client_oid ?? undefined,
          entryFilledQty: r.entry_filled_qty_value
            ? new Decimal(r.entry_filled_qty_value)
            : undefined,
          exitFilledQty: r.exit_filled_qty_value
            ? new Decimal(r.exit_filled_qty_value)
            : undefined,
          entryFee: r.entry_fee_value
            ? new Decimal(r.entry_fee_value)
            : undefined,
          exitFee: r.exit_fee_value ? new Decimal(r.exit_fee_value) : undefined,
          realizedPnlPct: r.realized_pnl_pct_value
            ? new Decimal(r.realized_pnl_pct_value)
            : undefined,
          strategyConfigFingerprint: r.strategy_config_fingerprint ?? undefined,
          cohortId: r.cohort_id ?? undefined,
          candidateLockAt: r.candidate_lock_at
            ? new Date(r.candidate_lock_at)
            : undefined,
          datasetCutoffAt: r.dataset_cutoff_at
            ? new Date(r.dataset_cutoff_at)
            : undefined,
          entryOpenedAt: r.entry_opened_at
            ? new Date(r.entry_opened_at)
            : undefined,
          executionEnvironment: r.execution_environment ?? undefined,
          exitReason: r.exit_reason as GridPaperTrade["exitReason"],
          openedAt: new Date(r.opened_at),
          closedAt: new Date(r.closed_at),
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to list all grid trades: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  // -------------------------------------------------------------------------
  // Flow Ignition persistence. Class-only by design: the flow recorder and
  // backtest construct `PaperTradingRepositorySQLite` directly, so the
  // Context.Service interface (and its in-memory test doubles) stay
  // untouched.
  // -------------------------------------------------------------------------

  ensureFlowTables(): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        // Same per-connection pragmas as ensureTables: this path can run on a
        // flow-only consumer that never calls ensureTables.
        this.db.exec("PRAGMA busy_timeout = 5000;");
        this.db.exec(flowTablesSQL);
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to create flow tables: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveOpenInterest(
    rows: readonly OpenInterestRow[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return Effect.try({
      try: () => {
        const insert = this.db.query(
          `INSERT OR IGNORE INTO open_interest_history
             (exchange, symbol, timeframe, ts, oi, oi_value)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const row of rows) {
          insert.run(
            row.exchange,
            row.symbol,
            row.timeframe,
            row.ts,
            row.oi,
            row.oiValue,
          );
        }
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to save open-interest rows: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  saveFlowOfi(
    rows: readonly FlowOfiRow[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return retryOnBusy(
      Effect.try({
        try: () => {
          // OR REPLACE: the recorder re-flushes the same minute bucket on its
          // rollover/close passes, and the last flush must win.
          const insert = this.db.query(
            `INSERT OR REPLACE INTO flow_ofi_1m
             (exchange, symbol, ts, buy_vol, sell_vol, trades)
           VALUES (?, ?, ?, ?, ?, ?)`,
          );
          for (const row of rows) {
            insert.run(
              row.exchange,
              row.symbol,
              row.ts,
              row.buyVol,
              row.sellVol,
              row.trades,
            );
          }
        },
        catch: (err) =>
          new PaperTradingRepositoryError(
            `Failed to save flow OFI rows: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      }),
    );
  }

  saveLiquidations(
    rows: readonly LiquidationRow[],
  ): Effect.Effect<void, PaperTradingRepositoryError, never> {
    return retryOnBusy(
      Effect.try({
        try: () => {
          const insert = this.db.query(
            `INSERT OR IGNORE INTO flow_liquidations
             (exchange, symbol, ts, side, size, price, bankruptcy_price)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const row of rows) {
            insert.run(
              row.exchange,
              row.symbol,
              row.ts,
              row.side,
              row.size,
              row.price,
              row.bankruptcyPrice ?? null,
            );
          }
        },
        catch: (err) =>
          new PaperTradingRepositoryError(
            `Failed to save liquidation rows: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      }),
    );
  }

  getOpenInterest(
    symbol: string,
    timeframe: string,
    since?: number,
    until?: number,
  ): Effect.Effect<
    readonly OpenInterestHistoryRow[],
    PaperTradingRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        let sql = `SELECT exchange, symbol, timeframe, ts, oi, oi_value
                   FROM open_interest_history
                   WHERE symbol = ? AND timeframe = ?`;
        const params: Array<string | number> = [symbol, timeframe];
        if (since !== undefined) {
          sql += " AND ts >= ?";
          params.push(since);
        }
        if (until !== undefined) {
          sql += " AND ts <= ?";
          params.push(until);
        }
        sql += " ORDER BY ts ASC";
        const rows = this.db.query(sql).all(...params) as Array<{
          exchange: string;
          symbol: string;
          timeframe: string;
          ts: number;
          oi: number;
          oi_value: number;
        }>;
        return rows.map((r) => ({
          exchange: r.exchange,
          symbol: r.symbol,
          timeframe: r.timeframe,
          ts: r.ts,
          oi: r.oi,
          oiValue: r.oi_value,
        }));
      },
      catch: (err) =>
        new PaperTradingRepositoryError(
          `Failed to read open-interest history: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }
}

export const PaperTradingRepositorySQLiteLive = (db: Database) =>
  Layer.succeed(
    PaperTradingRepository,
    new PaperTradingRepositorySQLite(db) as PaperTradingRepositoryService,
  );
