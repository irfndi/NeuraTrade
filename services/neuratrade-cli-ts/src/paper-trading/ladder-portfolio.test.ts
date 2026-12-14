import { describe, expect, it } from "bun:test";
import { money } from "../utils/money.js";
import {
  allocateLadderPortfolioCapital,
  effectiveLadderRebalanceCap,
  ladderRebalanceEntriesBlocked,
  missingLadderBookedMembers,
  planLadderPortfolioRebalance,
  summarizeLadderPortfolio,
} from "./ladder-portfolio.js";

describe("ladder shared portfolio", () => {
  it("partitions the account instead of multiplying capital per symbol", () => {
    const allocations = allocateLadderPortfolioCapital(
      [
        { key: "ENA", allocatedWeight: 0.5 },
        { key: "GPS", allocatedWeight: 0.5 },
      ],
      "50",
    );

    expect(allocations.get("ENA")?.toString()).toBe("25");
    expect(allocations.get("GPS")?.toString()).toBe("25");
    expect(
      [...allocations.values()]
        .reduce((sum, value) => sum.plus(value), money(0))
        .toString(),
    ).toBe("50");
  });

  it("normalizes legacy missing weights equally", () => {
    const allocations = allocateLadderPortfolioCapital(
      [{ key: "ENA" }, { key: "GPS" }, { key: "SOL" }],
      50,
    );
    expect(allocations.get("ENA")?.toDecimalPlaces(12).toString()).toBe(
      "16.666666666667",
    );
    expect(allocations.get("GPS")?.eq(allocations.get("SOL") ?? money(0))).toBe(
      true,
    );
  });

  it("aggregates realized and mark-to-market member state", () => {
    const summary = summarizeLadderPortfolio(
      "ladder:bybit-futures:15m:50",
      "bybit-futures",
      "15m",
      money(50),
      [
        {
          portfolioId: "ladder:bybit-futures:15m:50",
          exchange: "bybit-futures",
          symbol: "ENA/USDT:USDT",
          timeframe: "15m",
          allocatedCapital: money(25),
          capital: money("24.5"),
          equity: money("24.7"),
          unrealizedPnl: money("0.2"),
          active: true,
          updatedAt: new Date(),
        },
        {
          portfolioId: "ladder:bybit-futures:15m:50",
          exchange: "bybit-futures",
          symbol: "GPS/USDT:USDT",
          timeframe: "15m",
          allocatedCapital: money(25),
          capital: money("25.1"),
          equity: money("25"),
          unrealizedPnl: money("-0.1"),
          active: true,
          updatedAt: new Date(),
        },
      ],
    );

    expect(summary.capital.toString()).toBe("49.6");
    expect(summary.equity.toString()).toBe("49.7");
    expect(summary.unrealizedPnl.toString()).toBe("0.1");
    expect(summary.activeSymbols).toBe(2);
  });

  it("rebalances targets from live equity so winners fund the account", () => {
    const plans = planLadderPortfolioRebalance(
      [{ key: "ENA" }, { key: "GPS" }],
      new Map([
        ["ENA", 30],
        ["GPS", 20],
      ]),
    );
    // Total equity 50, equal weights -> $25 each. ENA is above target (30)
    // so it sizes down to ~83%; GPS is below target (20) and caps at 100%.
    expect(plans.get("ENA")?.targetAllocation.toString()).toBe("25");
    expect(plans.get("GPS")?.targetAllocation.toString()).toBe("25");
    expect(plans.get("ENA")?.positionPct).toBeCloseTo(83.333333, 4);
    expect(plans.get("GPS")?.positionPct).toBe(100);
  });

  it("refuses to rebalance on partial live-capital coverage", () => {
    const plans = planLadderPortfolioRebalance(
      [{ key: "ENA" }, { key: "GPS" }],
      new Map([["ENA", 30]]),
    );
    expect(plans.size).toBe(0);
  });

  // Review 6309770193 #2/H: a member with no booked result this sweep
  // must be reported missing so the account summary defers instead of
  // publishing a partial member total.
  it("reports members missing a booked sweep result", () => {
    expect(missingLadderBookedMembers(["A", "B"], new Set(["A"]))).toEqual([
      "B",
    ]);
    expect(missingLadderBookedMembers(["A", "B"], new Set(["A", "B"]))).toEqual(
      [],
    );
    expect(missingLadderBookedMembers([], new Set())).toEqual([]);
  });

  // Review 6310298142 #4: an explicit watchlist repeating one ladder row
  // must be rejected before allocation/dispatch — summing the same booked
  // balance twice would double the daily-loss baseline, and dispatching
  // both rows would trade the same partition twice.
  it("rejects duplicate partition keys at allocation", () => {
    expect(() =>
      allocateLadderPortfolioCapital(
        [{ key: "A" }, { key: "B" }, { key: "A" }],
        "1000",
      ),
    ).toThrow(/duplicate/i);
    expect(() =>
      planLadderPortfolioRebalance(
        [{ key: "A" }, { key: "A" }],
        new Map([["A", money("500")]]),
      ),
    ).toThrow(/duplicate/i);
  });

  it("rebalance respects explicit weights", () => {
    const plans = planLadderPortfolioRebalance(
      [
        { key: "ENA", allocatedWeight: 0.75 },
        { key: "GPS", allocatedWeight: 0.25 },
      ],
      new Map([
        ["ENA", 24],
        ["GPS", 26],
      ]),
    );
    expect(plans.get("ENA")?.targetAllocation.toString()).toBe("37.5");
    expect(plans.get("GPS")?.targetAllocation.toString()).toBe("12.5");
    // Below-target member wants 156% but clamps at 100% of its own capital.
    expect(plans.get("ENA")?.positionPct).toBe(100);
    // Above-target member sizes down to 12.5/26 ≈ 48%.
    expect(plans.get("GPS")?.positionPct).toBeCloseTo(48.0769, 3);
  });

  // Review 6311806578 #12, corrected by review 6312080197 #1: a DUE
  // refresh deferred by incomplete coverage expires the existing
  // plan — its stale caps must NOT size NEW entries (they can exceed
  // the verified target once a missing member's balance moved).
  // Entries block via the SEPARATE entriesBlocked flag until coverage
  // returns and a fresh plan rebuilds; the cap itself keeps the
  // plan's REAL stored percentage so held-rung close/unrealized PnL
  // never zeroes. A never-built plan keeps base sizing.
  it("blocks entries via flag (not cap 0) while a due rebalance plan is stale", () => {
    const entries = [{ key: "A" }, { key: "B" }];
    const plan = planLadderPortfolioRebalance(
      entries,
      new Map([
        ["A", money("800")],
        ["B", money("800")],
      ]),
    );
    // Usable plan: verified caps apply (100% each at equal balances).
    expect(effectiveLadderRebalanceCap(plan, false, "B")).toBe(100);
    expect(ladderRebalanceEntriesBlocked(plan, false, "B")).toBe(false);
    // Stale (due refresh deferred, e.g. A evicted at $400): the REAL
    // stored cap still sizes held positions (100, never 0), while new
    // entries are blocked by the flag.
    expect(effectiveLadderRebalanceCap(plan, true, "B")).toBe(100);
    expect(effectiveLadderRebalanceCap(plan, true, "A")).toBe(100);
    expect(ladderRebalanceEntriesBlocked(plan, true, "B")).toBe(true);
    expect(ladderRebalanceEntriesBlocked(plan, true, "A")).toBe(true);
    // Coverage returns with A's new balance: rebuilt plan caps B at
    // target 600/800 = 75% (the CR scenario's correct value) and the
    // entry block clears.
    const rebuilt = planLadderPortfolioRebalance(
      entries,
      new Map([
        ["A", money("400")],
        ["B", money("800")],
      ]),
    );
    expect(effectiveLadderRebalanceCap(rebuilt, false, "B")).toBe(75);
    expect(ladderRebalanceEntriesBlocked(rebuilt, false, "B")).toBe(false);
    // Never-built plan: base sizing (no cap), no entry block.
    expect(effectiveLadderRebalanceCap(new Map(), true, "B")).toBeUndefined();
    expect(effectiveLadderRebalanceCap(new Map(), false, "B")).toBeUndefined();
    expect(ladderRebalanceEntriesBlocked(new Map(), true, "B")).toBe(false);
  });
});
