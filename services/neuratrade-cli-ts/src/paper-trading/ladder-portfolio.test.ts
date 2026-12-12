import { describe, expect, it } from "bun:test";
import { money } from "../utils/money.js";
import {
  allocateLadderPortfolioCapital,
  clearLadderBookedCapital,
  ladderCombinedOpeningCash,
  markLadderBookedCapitalUnavailable,
  missingLadderBookedMembers,
  planLadderPortfolioRebalance,
  refreshLadderBookedCapital,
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

  // Review 6309770193 #8/B: the combined baseline is opening cash
  // (last booked partition balances), not configured capital; a member
  // that never booked falls back to its allocation.
  it("derives combined opening cash from booked partition balances", () => {
    const allocations = new Map([
      ["A", money("500")],
      ["B", money("500")],
    ]);
    // A last booked at 300 after yesterday's trading; B has only its
    // allocation. Combined opening cash is 800, not the configured 1000.
    expect(
      ladderCombinedOpeningCash(
        ["A", "B"],
        new Map([["A", money("300")]]),
        allocations,
      )?.toString(),
    ).toBe("800");
    expect(
      ladderCombinedOpeningCash([], new Map(), allocations),
    ).toBeUndefined();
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
    // Belt-and-braces: the combined sum counts each partition once even
    // if a duplicate key slips past allocation.
    expect(
      ladderCombinedOpeningCash(
        ["A", "A", "B"],
        new Map([
          ["A", money("300")],
          ["B", money("500")],
        ]),
        new Map([
          ["A", money("500")],
          ["B", money("500")],
        ]),
      )?.toString(),
    ).toBe("800");
  });

  // Review 6310298142 #1: a booked-balance READ FAILURE is not a
  // no-state seed. Substituting the allocation for a member whose real
  // balance is unknown (A holds 300, allocation 500) would anchor the
  // day at 1000 instead of 800; the combined baseline must fail closed
  // (undefined) until the balance is verified.
  it("fails closed when a booked balance read was unavailable", () => {
    const allocations = new Map([
      ["A", money("500")],
      ["B", money("500")],
    ]);
    const booked = new Map([["B", money("500")]]);
    expect(
      ladderCombinedOpeningCash(
        ["A", "B"],
        booked,
        allocations,
        new Set(["A"]),
      ),
    ).toBeUndefined();
    // Once verified, the same member seeds from its real balance.
    booked.set("A", money("300"));
    expect(
      ladderCombinedOpeningCash(
        ["A", "B"],
        booked,
        allocations,
        new Set(),
      )?.toString(),
    ).toBe("800");
  });

  // Review 6310298142 #2: a recovery committed before a later iteration
  // failure must refresh the cached booked balance (verified reload
  // updates + clears unavailable; a failed reload keeps the old value).
  it("refreshes booked capital only on a verified reload", () => {
    const booked = new Map<string, ReturnType<typeof money>>([
      ["A", money("500")],
    ]);
    const unavailable = new Set<string>(["A"]);
    expect(refreshLadderBookedCapital(booked, unavailable, "A", null)).toBe(
      false,
    );
    expect(booked.get("A")?.toString()).toBe("500");
    expect(unavailable.has("A")).toBe(true);
    expect(
      refreshLadderBookedCapital(booked, unavailable, "A", money("300")),
    ).toBe(true);
    expect(booked.get("A")?.toString()).toBe("300");
    expect(unavailable.has("A")).toBe(false);
  });

  // Review 6310696230: a FAILED post-recovery reload keeps the last
  // value for diagnostics but marks it unavailable for accounting; a
  // SUCCESSFUL no-state reload clears the entry (allocation fallback).
  it("marks failed reloads unavailable and clears verified no-state members", () => {
    const booked = new Map<string, ReturnType<typeof money>>([
      ["A", money("500")],
      ["B", money("500")],
    ]);
    const unavailable = new Set<string>();
    markLadderBookedCapitalUnavailable(unavailable, "A");
    expect(booked.get("A")?.toString()).toBe("500");
    expect(unavailable.has("A")).toBe(true);
    // Clear the member that was MARKED UNAVAILABLE (review 6311103299):
    // both its cached balance AND its unavailable marker must be removed.
    clearLadderBookedCapital(booked, unavailable, "A");
    expect(booked.has("A")).toBe(false);
    expect(unavailable.has("A")).toBe(false);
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
});
