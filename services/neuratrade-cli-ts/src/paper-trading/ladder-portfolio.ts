import { Decimal, money } from "../utils/money.js";
import type {
  LadderPaperPortfolioMember,
  LadderPaperPortfolioSummary,
} from "./types.js";

export interface LadderPortfolioEntry {
  readonly key: string;
  /** Existing scan allocation. Missing/zero weights are treated equally. */
  readonly allocatedWeight?: number;
}

/**
 * Normalize watchlist weights into bounded capital partitions.
 *
 * The result is deliberately Decimal-based: a $50 watchlist with two equal
 * symbols gets two $25 partitions, never two independent $50 ledgers. The
 * allocation is conservative when a legacy watchlist has no weights.
 */
/**
 * Reject duplicate partition keys loudly (review 6310298142 #4): an
 * explicit watchlist repeating one ladder row would otherwise count the
 * same booked balance twice in the combined baseline while the ledger
 * OR-filter counts its losses once, and both rows would dispatch the
 * same partition.
 */
function assertNoDuplicateLadderKeys(keys: readonly string[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  if (duplicates.size > 0) {
    throw new Error(
      `duplicate ladder partition key(s): ${[...duplicates].join(", ")} — each partition may appear only once in a watchlist`,
    );
  }
}

export function allocateLadderPortfolioCapital(
  entries: readonly LadderPortfolioEntry[],
  totalCapital: number | string | Decimal,
): ReadonlyMap<string, Decimal> {
  assertNoDuplicateLadderKeys(entries.map((entry) => entry.key));
  const capital = money(totalCapital);
  if (entries.length === 0 || capital.lessThanOrEqualTo(0)) return new Map();

  const weights = entries.map((entry) => {
    const weight = entry.allocatedWeight;
    return Number.isFinite(weight) && (weight ?? 0) > 0
      ? money(weight as number)
      : money(1);
  });
  const totalWeight = weights.reduce(
    (sum, weight) => sum.plus(weight),
    money(0),
  );
  const allocations = new Map<string, Decimal>();
  entries.forEach((entry, index) => {
    allocations.set(entry.key, capital.times(weights[index]).div(totalWeight));
  });
  return allocations;
}

/** One member's rebalance outcome: what it should own and how to size toward it. */
export interface LadderRebalancePlan {
  readonly targetAllocation: Decimal;
  /**
   * maxPositionPct for the next iteration: target allocation as a percent of
   * the member's CURRENT capital, clamped to [0, 100]. A member above target
   * sizes down; a member below target can only size up to its own capital.
   */
  readonly positionPct: number;
}

/**
 * Recompute per-symbol allocations from LIVE member equity so account-level
 * compounding actually flows: winners' profits raise everyone's targets,
 * losers' shrinkage lowers theirs. Static startup partitions never move
 * capital between symbols; this does.
 *
 * Returns an empty map (caller keeps static partitions) unless every entry
 * has known live capital and the total is positive — partial coverage would
 * silently mis-scale the members it does know.
 */
export function planLadderPortfolioRebalance(
  entries: readonly LadderPortfolioEntry[],
  liveCapital: ReadonlyMap<string, Decimal | number>,
): ReadonlyMap<string, LadderRebalancePlan> {
  assertNoDuplicateLadderKeys(entries.map((entry) => entry.key));
  if (entries.length === 0) return new Map();
  const covered = entries.every((entry) => liveCapital.has(entry.key));
  if (!covered) return new Map();

  const weights = entries.map((entry) => {
    const weight = entry.allocatedWeight;
    return Number.isFinite(weight) && (weight ?? 0) > 0
      ? money(weight as number)
      : money(1);
  });
  const totalWeight = weights.reduce(
    (sum, weight) => sum.plus(weight),
    money(0),
  );
  const totalEquity = entries.reduce(
    (sum, entry) => sum.plus(money(liveCapital.get(entry.key) ?? 0)),
    money(0),
  );
  if (totalWeight.lessThanOrEqualTo(0) || totalEquity.lessThanOrEqualTo(0)) {
    return new Map();
  }

  const plans = new Map<string, LadderRebalancePlan>();
  entries.forEach((entry, index) => {
    const targetAllocation = totalEquity.times(weights[index]).div(totalWeight);
    const current = money(liveCapital.get(entry.key) ?? 0);
    const fraction = current.greaterThan(0)
      ? targetAllocation.div(current).toNumber()
      : 1;
    plans.set(entry.key, {
      targetAllocation,
      positionPct: Math.min(100, Math.max(0, fraction * 100)),
    });
  });
  return plans;
}

/**
 * Expected members with no BOOKED result this sweep (review 6309770193
 * #2/H): a skipped/unbooked/fetch-failed member must defer the account
 * summary — summing only the members that did book would publish a
 * partial member total as the account total.
 */
export function missingLadderBookedMembers(
  expectedKeys: readonly string[],
  bookedKeys: ReadonlySet<string>,
): string[] {
  return [...new Set(expectedKeys)].filter((key) => !bookedKeys.has(key));
}

/**
 * Refresh one member's cached booked balance from a VERIFIED repository
 * reload (review 6310298142 #2): returns true only when `reloaded` is a
 * real balance, in which case the cache updates and any unavailable
 * marker for the key clears. A null/undefined reload (read failed or no
 * state) keeps the previous verified value untouched.
 */
export function refreshLadderBookedCapital(
  bookedCapital: Map<string, Decimal>,
  unavailableKeys: Set<string>,
  key: string,
  reloaded: Decimal | null | undefined,
): boolean {
  if (reloaded === null || reloaded === undefined) return false;
  bookedCapital.set(key, money(reloaded));
  unavailableKeys.delete(key);
  return true;
}

/**
 * A FAILED booked-balance reload (review 6310696230): keep the last value
 * for diagnostics but mark it unavailable for accounting, so the combined
 * baseline fails closed instead of silently reusing the stale balance.
 */
export function markLadderBookedCapitalUnavailable(
  unavailableKeys: Set<string>,
  key: string,
): void {
  unavailableKeys.add(key);
}

/**
 * A SUCCESSFUL reload that found no persisted state (review 6310696230):
 * the member genuinely has no booked balance, so drop the cached entry
 * entirely — the combined baseline then uses the allocation fallback,
 * which is correct for a never-booked member (unlike a failed read).
 */
export function clearLadderBookedCapital(
  bookedCapital: Map<string, Decimal>,
  unavailableKeys: Set<string>,
  key: string,
): void {
  bookedCapital.delete(key);
  unavailableKeys.delete(key);
}

/**
 * Combined watchlist opening cash (review 6309770193 #8/B): the sum of
 * each partition's last BOOKED capital (seeded from persisted member
 * state at startup, updated only on booked results), falling back to
 * the partition allocation for a member that has never booked. This —
 * not the configured --capital — is the day's loss denominator once
 * the watchlist has traded: a watchlist that entered the day at $800
 * anchors at $800 even if it was configured at $1,000.
 */
export function ladderCombinedOpeningCash(
  expectedKeys: readonly string[],
  bookedCapital: ReadonlyMap<string, Decimal | number>,
  allocations: ReadonlyMap<string, Decimal>,
  /**
   * Members whose booked-balance READ failed (review 6310298142 #1):
   * their real balance is unknown, so substituting the allocation would
   * silently anchor the day at the wrong combined cash. Any unavailable
   * expected key fails the whole computation closed (undefined) until a
   * verified balance replaces it. The allocation fallback remains only
   * for members that simply have no booked state yet.
   */
  unavailableKeys?: ReadonlySet<string>,
): Decimal | undefined {
  const keys = [...new Set(expectedKeys)];
  if (keys.length === 0) return undefined;
  if (
    unavailableKeys !== undefined &&
    keys.some((key) => unavailableKeys.has(key))
  ) {
    return undefined;
  }
  let total = money(0);
  for (const key of keys) {
    const booked = bookedCapital.get(key);
    total = total.plus(
      booked !== undefined ? money(booked) : (allocations.get(key) ?? money(0)),
    );
  }
  return total;
}

/** Aggregate member partitions into the account-level realized/equity mark. */
export function summarizeLadderPortfolio(
  portfolioId: string,
  exchange: string,
  timeframe: string,
  initialCapital: Decimal,
  members: readonly LadderPaperPortfolioMember[],
  previousPeakEquity: Decimal = money(0),
): LadderPaperPortfolioSummary {
  const active = members.filter((member) => member.active);
  const capital = active.reduce(
    (sum, member) => sum.plus(member.capital),
    money(0),
  );
  const equity = active.reduce(
    (sum, member) => sum.plus(member.equity),
    money(0),
  );
  const unrealizedPnl = active.reduce(
    (sum, member) => sum.plus(member.unrealizedPnl),
    money(0),
  );
  return {
    portfolioId,
    exchange,
    timeframe,
    initialCapital,
    capital,
    equity,
    peakEquity: Decimal.max(previousPeakEquity, equity),
    unrealizedPnl,
    activeSymbols: active.length,
    updatedAt: new Date(),
  };
}
