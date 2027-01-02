import { describe, expect, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { money } from "../utils/money.js";
import { makeCircuitBreakerService } from "../risk/circuit-breaker.js";
import { flowPoolKey, PaperTradingRepositorySQLite } from "./repository.js";
import type {
  PaperTradingRepositoryService,
  WatchlistEntry,
} from "./repository.js";
import type {
  GridPaperState,
  GridPaperTrade,
  LadderPaperState,
  LadderPaperTrade,
  PaperPosition,
} from "./types.js";
import {
  freshLadderState,
  type LadderPaperTradingOptions,
} from "./ladder-engine.js";

function assertLiveGridFillEvidence(
  loaded: readonly GridPaperTrade[],
  trade: GridPaperTrade,
): void {
  expect(loaded).toHaveLength(1);
  const loadedTrade = loaded[0]!;
  expect(loadedTrade.fillSource).toBe("live");
  expect(loadedTrade.entryOrderId).toBe(trade.entryOrderId);
  expect(loadedTrade.exitOrderId).toBe(trade.exitOrderId);
  expect(loadedTrade.entryFilledQty?.toString()).toBe(
    trade.entryFilledQty?.toString(),
  );
  expect(loadedTrade.exitFee?.toString()).toBe(trade.exitFee?.toString());
  expect(loadedTrade.realizedPnlPct?.toString()).toBe(
    trade.realizedPnlPct?.toString(),
  );
  expect(loadedTrade.strategyConfigFingerprint).toBe(
    trade.strategyConfigFingerprint,
  );
  expect(loadedTrade.cohortId).toBe(trade.cohortId);
  expect(loadedTrade.candidateLockAt?.toISOString()).toBe(
    trade.candidateLockAt?.toISOString(),
  );
  expect(loadedTrade.datasetCutoffAt?.toISOString()).toBe(
    trade.datasetCutoffAt?.toISOString(),
  );
  expect(loadedTrade.entryOpenedAt?.toISOString()).toBe(
    trade.entryOpenedAt?.toISOString(),
  );
  expect(loadedTrade.executionEnvironment).toBe(trade.executionEnvironment);
}

describe("PaperTradingRepositorySQLite", () => {
  it("round-trips monetary values without SQLite REAL precision loss", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    const capital = money("0.123456789012345678901234567890");
    const peakCapital = money("9876543210.12345678901234567890");

    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.setPortfolio(capital, peakCapital));
    const portfolio = await Effect.runPromise(repository.getPortfolio());

    expect(portfolio.capital.toString()).toBe(capital.toString());
    expect(portfolio.peakCapital.toString()).toBe(peakCapital.toString());
    db.close();
  });

  it("persists shared ladder portfolio members and aggregate marks", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const portfolioId = "ladder:bybit-futures:15m:50:ENA,GPS";
    const updatedAt = new Date("2026-08-21T00:00:00.000Z");
    await Effect.runPromise(
      repository.saveLadderPortfolioMember?.({
        portfolioId,
        exchange: "bybit-futures",
        symbol: "ENA/USDT:USDT",
        timeframe: "15m",
        allocatedCapital: money("25.000000000000000001"),
        capital: money("24.500000000000000001"),
        equity: money("24.700000000000000001"),
        unrealizedPnl: money("0.200000000000000000"),
        active: true,
        updatedAt,
      }) ?? Effect.die("missing ladder portfolio member writer"),
    );
    const members = await Effect.runPromise(
      repository.listLadderPortfolioMembers?.(portfolioId) ??
        Effect.die("missing ladder portfolio member reader"),
    );
    expect(members).toHaveLength(1);
    expect(members[0]?.capital.toString()).toBe("24.500000000000000001");

    await Effect.runPromise(
      repository.saveLadderPortfolioSummary?.({
        portfolioId,
        exchange: "bybit-futures",
        timeframe: "15m",
        initialCapital: money(50),
        capital: money("49.5"),
        equity: money("49.7"),
        peakEquity: money("50"),
        unrealizedPnl: money("0.2"),
        activeSymbols: 2,
        updatedAt,
      }) ?? Effect.die("missing ladder portfolio summary writer"),
    );
    const summary = await Effect.runPromise(
      repository.getLadderPortfolioSummary?.(portfolioId) ??
        Effect.die("missing ladder portfolio summary reader"),
    );
    expect(summary?.equity.toString()).toBe("49.7");
    expect(summary?.peakEquity.toString()).toBe("50");
    db.close();
  });

  it("records ladder close history idempotently with exact decimal PnL", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const trade: LadderPaperTrade = {
      id: "ladder-trade-test-1",
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("0.12345678901234567890"),
      exitPrice: money("0.12456789012345678901"),
      capitalBefore: money("49.000000000000000001"),
      capitalAfter: money("49.123456789012345678"),
      pnl: money("0.123456789012345677"),
      pnlPct: money("0.251952630637440157"),
      exitReason: "target",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date("2026-08-20T00:15:00.000Z"),
    };
    await Effect.runPromise(
      repository.recordLadderTrades?.([trade]) ??
        Effect.die("missing ladder recorder"),
    );
    await Effect.runPromise(
      repository.recordLadderTrades?.([trade]) ??
        Effect.die("missing ladder recorder"),
    );

    const row = db
      .query(
        `SELECT capital_before_decimal, capital_after_decimal, pnl_decimal,
                pnl_pct_decimal, COUNT(*) OVER () AS trade_count
         FROM ladder_paper_trades WHERE id = ?`,
      )
      .get(trade.id) as {
      capital_before_decimal: string;
      capital_after_decimal: string;
      pnl_decimal: string;
      pnl_pct_decimal: string;
      trade_count: number;
    };
    expect(row.capital_before_decimal).toBe(trade.capitalBefore.toString());
    expect(row.capital_after_decimal).toBe(trade.capitalAfter.toString());
    expect(row.pnl_decimal).toBe(trade.pnl.toString());
    expect(row.pnl_pct_decimal).toBe(trade.pnlPct.toString());
    expect(row.trade_count).toBe(1);
    db.close();
  });

  it("round-trips grid state including the persisted initial capital", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    const state: GridPaperState = {
      exchange: "binance",
      symbol: "ETH/USDT",
      timeframe: "15m",
      initialCapital: 50,
      capital: money(333),
      peakCapital: money(400),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: null,
      updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    };

    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.saveGridState(state));
    const loaded = await Effect.runPromise(
      repository.getGridState("binance", "ETH/USDT", "15m"),
    );

    expect(loaded?.initialCapital).toBe(50);
    expect(loaded?.capital.toString()).toBe(state.capital.toString());
    expect(loaded?.gridStepPct).toBe(1);
    db.close();
  });

  it("round-trips positions and closed trades with exact decimal columns", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    const openedAt = new Date("2026-08-01T00:00:00.000Z");
    const position: PaperPosition = {
      id: "position-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "1m",
      side: "long",
      entryPrice: money("70000.12345678901234567890"),
      size: money("0.00012345678901234567890"),
      stopLoss: money("69000.00000000000000000001"),
      takeProfit: money("71000.99999999999999999999"),
      openedAt,
      signalId: "signal-1",
      scaledOut: false,
      scaleOutPrice: money(0),
    };

    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.saveOpenPosition(position));
    const loaded = await Effect.runPromise(
      repository.getOpenPosition(position.exchange, position.symbol),
    );

    expect(loaded?.entryPrice.toString()).toBe(position.entryPrice.toString());
    expect(loaded?.size.toString()).toBe(position.size.toString());
    expect(loaded?.stopLoss.toString()).toBe(position.stopLoss.toString());
    expect(loaded?.takeProfit.toString()).toBe(position.takeProfit.toString());

    const trade = await Effect.runPromise(
      repository.closePosition(
        position,
        money("70500.98765432109876543210"),
        "take_profit",
        new Date("2026-08-01T00:01:00.000Z"),
        money("1000"),
      ),
    );
    const trades = await Effect.runPromise(repository.listRecentTrades(1));

    expect(trade.pnl.toString()).toBe("0.061835085558556622408");
    expect(trades[0]?.pnl.toString()).toBe(trade.pnl.toString());
    expect(
      await Effect.runPromise(
        repository.getOpenPosition(position.exchange, position.symbol),
      ),
    ).toBeNull();
    db.close();
  });

  it("round-trips live grid fill evidence", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    const trade: GridPaperTrade = {
      id: "grid-live-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000.12345678901234567890"),
      exitPrice: money("70100.98765432109876543210"),
      capitalBefore: money("1000.12345678901234567890"),
      capitalAfter: money("1002.12345678901234567890"),
      pnlPct: money("0.2"),
      exitReason: "target",
      openedAt: new Date("2026-08-01T00:00:00.000Z"),
      closedAt: new Date("2026-08-01T01:00:00.000Z"),
      fillSource: "live",
      entryOrderId: "entry-1",
      entryClientOid: "client-entry-1",
      exitOrderId: "exit-1",
      exitClientOid: "client-exit-1",
      entryFilledQty: money("0.01234567890123456789"),
      exitFilledQty: money("0.01234567890123456789"),
      entryFee: money("0.12345678901234567890"),
      exitFee: money("0.23456789012345678901"),
      realizedPnlPct: money("0.164321"),
      strategyConfigFingerprint: "a".repeat(64),
      cohortId: "cohort-1",
      candidateLockAt: new Date("2026-07-01T00:00:00.000Z"),
      datasetCutoffAt: new Date("2026-07-31T23:45:00.000Z"),
      entryOpenedAt: new Date("2026-08-01T00:00:00.000Z"),
      executionEnvironment: "bybit-demo",
    };

    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.recordGridTrade(trade));
    const loaded = await Effect.runPromise(
      repository.listRecentGridTrades(
        trade.exchange,
        trade.symbol,
        trade.timeframe,
        1,
      ),
    );

    assertLiveGridFillEvidence(loaded, trade);
    db.close();
  });

  it("includes closed grid trades in daily risk accounting", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    // One explicit UTC date for both assertions (finding 11): never rely on
    // SQLite date('now') vs the JS clock agreeing across UTC midnight.
    const closedAt = new Date("2026-08-02T01:00:00.000Z");
    const trade: GridPaperTrade = {
      id: "grid-risk-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000"),
      exitPrice: money("70100"),
      capitalBefore: money("1000"),
      capitalAfter: money("1002"),
      pnlPct: money("0.2"),
      exitReason: "target",
      openedAt: new Date(closedAt.getTime() - 3_600_000),
      closedAt,
    };

    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.recordGridTrade(trade));

    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt)),
    ).toBe(1);
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt))
      ).toString(),
    ).toBe("2");
    db.close();
  });

  // state-machines.md RISK-04a: the exit row and the flat state must commit
  // together. Before this, a crash between them replayed the close.
  it("records the grid exit and its state in one transaction", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date();
    const trade: GridPaperTrade = {
      id: "grid-atomic-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000"),
      exitPrice: money("70100"),
      capitalBefore: money("1000"),
      capitalAfter: money("1002"),
      pnlPct: money("0.2"),
      exitReason: "target",
      openedAt: new Date(closedAt.getTime() - 3_600_000),
      closedAt,
    };
    const flatState = {
      exchange: trade.exchange,
      symbol: trade.symbol,
      timeframe: trade.timeframe,
      initialCapital: 1000,
      capital: money("1002"),
      peakCapital: money("1002"),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    } satisfies GridPaperState;

    const firstBooking = await Effect.runPromise(
      repository.recordGridExit(trade, flatState),
    );
    expect(firstBooking.outcome).toBe("booked");

    // Both writes are visible together, so a replayed bar cannot re-close.
    const state = await Effect.runPromise(
      repository.getGridState(trade.exchange, trade.symbol, trade.timeframe),
    );
    expect(state?.side).toBeNull();
    expect(state?.capital.toString()).toBe("1002");
    const trades = await Effect.runPromise(
      repository.listRecentGridTrades(
        trade.exchange,
        trade.symbol,
        trade.timeframe,
        10,
      ),
    );
    expect(trades).toHaveLength(1);

    // A duplicate id (an exact replay) succeeds idempotently, leaving one row
    // and the already-advanced state untouched: the two writes cannot diverge.
    const replay = await Effect.runPromise(
      repository.recordGridExit(trade, flatState).pipe(Effect.result),
    );
    expect(replay._tag).toBe("Success");
    if (replay._tag === "Success") {
      expect(replay.success.outcome).toBe("already_booked");
    }
    const afterReplay = await Effect.runPromise(
      repository.getGridState(trade.exchange, trade.symbol, trade.timeframe),
    );
    expect(afterReplay?.capital.toString()).toBe("1002");
    // The same id with a divergent post-exit snapshot is not a benign replay:
    // it fails rather than silently accepting a different booking payload.
    const divergentReplay = await Effect.runPromise(
      repository
        .recordGridExit(trade, { ...flatState, capital: money("1004") })
        .pipe(Effect.result),
    );
    expect(divergentReplay._tag).toBe("Failure");
    const divergentTradeReplay = await Effect.runPromise(
      repository
        .recordGridExit({ ...trade, exitPrice: money("70101") }, flatState)
        .pipe(Effect.result),
    );
    expect(divergentTradeReplay._tag).toBe("Failure");
    const afterDivergentReplay = await Effect.runPromise(
      repository.getGridState(trade.exchange, trade.symbol, trade.timeframe),
    );
    expect(afterDivergentReplay?.capital.toString()).toBe("1002");
    expect(
      await Effect.runPromise(
        repository.listRecentGridTrades(
          trade.exchange,
          trade.symbol,
          trade.timeframe,
          10,
        ),
      ),
    ).toHaveLength(1);
    db.close();
  });

  // Review 6312368739 A1: the atomic grid exit applies the SAME live
  // provenance gate as recordGridTrade — an untagged live exit is
  // rejected and inserts nothing.
  it("recordGridExit rejects a live trade without provenance like recordGridTrade", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date();
    const trade: GridPaperTrade = {
      id: "grid-unprovenanced",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000"),
      exitPrice: money("70100"),
      capitalBefore: money("1000"),
      capitalAfter: money("1002"),
      pnlPct: money("0.2"),
      exitReason: "target",
      openedAt: new Date(closedAt.getTime() - 3_600_000),
      closedAt,
      fillSource: "live",
    };
    const flatState = {
      exchange: trade.exchange,
      symbol: trade.symbol,
      timeframe: trade.timeframe,
      initialCapital: 1000,
      capital: money("1002"),
      peakCapital: money("1002"),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    } satisfies GridPaperState;
    const plain = await Effect.runPromise(
      repository.recordGridTrade(trade).pipe(Effect.result),
    );
    expect(plain._tag).toBe("Failure");
    const atomic = await Effect.runPromise(
      repository.recordGridExit(trade, flatState).pipe(Effect.result),
    );
    expect(atomic._tag).toBe("Failure");
    const trades = await Effect.runPromise(
      repository.listRecentGridTrades(
        trade.exchange,
        trade.symbol,
        trade.timeframe,
        10,
      ),
    );
    expect(trades).toHaveLength(0);
    expect(
      await Effect.runPromise(
        repository.getGridState(trade.exchange, trade.symbol, trade.timeframe),
      ),
    ).toBeNull();
    db.close();
  });

  // Review 6312368739 A2: only duplicate-ID inserts skip idempotently.
  // A NaN PnL (NOT NULL REAL violation) must FAIL the atomic ladder
  // close — no state write, no recovery deletion, no notification.
  it("recordLadderClose fails closed on a non-duplicate insert violation", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery({
        id: "rec-nan",
        engine: "ladder",
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        payload: "{}",
        createdAt: closedAt.toISOString(),
      }),
    );
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const result = await Effect.runPromise(
      repository
        .recordLadderClose(
          {
            ...freshLadderState(opts),
            capital: money("990"),
            lastTimestamp: closedAt,
            updatedAt: closedAt,
          },
          [
            {
              id: "nan-trade",
              exchange: "bybit-futures",
              symbol: "BTC/USDT:USDT",
              timeframe: "15m",
              side: "long",
              rungIndex: 1,
              entryPrice: money("100"),
              exitPrice: money("99"),
              capitalBefore: money("1000"),
              capitalAfter: money("990"),
              pnl: money(Number.NaN),
              pnlPct: money("-1"),
              exitReason: "stop",
              openedAt: new Date(closedAt.getTime() - 900_000),
              closedAt,
            },
          ],
          money("-10"),
          "ladder:nan-trade",
          "rec-nan",
          undefined,
          "ladder",
        )
        .pipe(Effect.result),
    );
    expect(result._tag).toBe("Failure");
    const trades = db
      .query("SELECT COUNT(*) AS n FROM ladder_paper_trades")
      .get() as { n: number };
    expect(trades.n).toBe(0);
    const recoveries = await Effect.runPromise(
      repository.listConfirmedCloseRecoveries(
        "ladder",
        "bybit-futures",
        "BTC/USDT:USDT",
      ),
    );
    expect(recoveries.map((r) => r.id)).toEqual(["rec-nan"]);
    db.close();
  });

  // Review 6312368739 A9 (nitpick): rollback AFTER writes — a valid
  // close whose OUTBOX insert fails late (after trade, checkpoint and
  // state writes inside the transaction) rolls ALL of them back and
  // retains the recovery row.
  it("recordLadderClose rolls back trade, checkpoint and state when the outbox insert fails", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery({
        id: "rec-outbox",
        engine: "ladder",
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        payload: "{}",
        createdAt: closedAt.toISOString(),
      }),
    );
    db.exec(
      "CREATE TRIGGER fail_outbox BEFORE INSERT ON breaker_notifications_pending BEGIN SELECT RAISE(ABORT, 'outbox boom (test)'); END",
    );
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const result = await Effect.runPromise(
      repository
        .recordLadderClose(
          {
            ...freshLadderState(opts),
            capital: money("990"),
            lastTimestamp: closedAt,
            updatedAt: closedAt,
          },
          [
            {
              id: "rollback-trade",
              exchange: "bybit-futures",
              symbol: "BTC/USDT:USDT",
              timeframe: "15m",
              side: "long",
              rungIndex: 1,
              entryPrice: money("100"),
              exitPrice: money("99"),
              capitalBefore: money("1000"),
              capitalAfter: money("990"),
              pnl: money("-10"),
              pnlPct: money("-1"),
              exitReason: "stop",
              openedAt: new Date(closedAt.getTime() - 900_000),
              closedAt,
            },
          ],
          money("-10"),
          "ladder:rollback-trade",
          "rec-outbox",
          undefined,
          "ladder",
        )
        .pipe(Effect.result),
    );
    expect(result._tag).toBe("Failure");
    const trades = db
      .query("SELECT COUNT(*) AS n FROM ladder_paper_trades")
      .get() as { n: number };
    expect(trades.n).toBe(0);
    const checkpoints = db
      .query("SELECT COUNT(*) AS n FROM ladder_member_pnl_checkpoint")
      .get() as { n: number };
    expect(checkpoints.n).toBe(0);
    const state = await Effect.runPromise(
      repository.getLadderState("bybit-futures", "BTC/USDT:USDT", "15m"),
    );
    expect(state).toBeNull();
    const recoveries = await Effect.runPromise(
      repository.listConfirmedCloseRecoveries(
        "ladder",
        "bybit-futures",
        "BTC/USDT:USDT",
      ),
    );
    expect(recoveries.map((r) => r.id)).toEqual(["rec-outbox"]);
    db.close();
  });

  // state-machines.md RISK-03c: the day's baseline is the capital BEFORE the
  // first trade, not "whatever capital the first caller happened to see".
  it("anchors start-of-day capital at the first trade, not at the first read", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date();
    const flatState = (capital: string) =>
      ({
        exchange: "bitget-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        capital: money(capital),
        peakCapital: money("1000"),
        paused: 0,
        side: null,
        entryPrice: money(0),
        gridStepPct: 1,
        gridMaxGrids: 2,
        gridPauseAfterLossBars: 0,
        feePct: 0.2,
        slippageBps: 5,
        trendFilterPeriod: 10,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: closedAt,
        updatedAt: closedAt,
      }) satisfies GridPaperState;

    // A read before any trade returns the capital in hand and writes nothing.
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("950")),
        )
      ).toString(),
    ).toBe("950");
    expect(
      (
        db
          .query("SELECT COUNT(*) AS n FROM paper_start_of_day_capital")
          .get() as { n: number }
      ).n,
    ).toBe(0);

    // The first trade's PRE-trade capital becomes the day's baseline...
    await Effect.runPromise(
      repository.recordGridExit(
        {
          id: "grid-baseline-1",
          exchange: "bitget-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          side: "long",
          entryPrice: money("70000"),
          exitPrice: money("69900"),
          capitalBefore: money("1000"),
          capitalAfter: money("990"),
          pnlPct: money("-1"),
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 3_600_000),
          closedAt,
        },
        flatState("990"),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("990"), "grid"),
        )
      ).toString(),
    ).toBe("1000");

    // ...and a later trade cannot move it, so today's loss stays visible.
    await Effect.runPromise(
      repository.recordGridExit(
        {
          id: "grid-baseline-2",
          exchange: "bitget-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          side: "long",
          entryPrice: money("69900"),
          exitPrice: money("69800"),
          capitalBefore: money("990"),
          capitalAfter: money("980"),
          pnlPct: money("-1"),
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 1_800_000),
          closedAt,
        },
        flatState("980"),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("980"), "grid"),
        )
      ).toString(),
    ).toBe("1000");
    db.close();
  });

  // PR #490 finding 4: paper/futures closes and ladder trades must anchor
  // the day with PRE-trade capital inside their own transactions. Before
  // the fix only grid/flow anchored, so a day whose first trade was a paper
  // close had no baseline row and the loss was excluded from the daily
  // check (later reads returned the already-reduced capital).
  it("anchors start-of-day capital on closePosition and scaleOutPosition", async () => {
    const position: PaperPosition = {
      id: "anchor-pos-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("100"),
      size: money("1"),
      stopLoss: money("90"),
      takeProfit: money("110"),
      openedAt: new Date("2026-08-02T00:00:00.000Z"),
      signalId: "sig-anchor-1",
      scaledOut: false,
      scaleOutPrice: money(0),
    };
    const closedAt = new Date("2026-08-02T01:00:00.000Z");
    {
      const db = new Database(":memory:");
      const repository = new PaperTradingRepositorySQLite(db);
      await Effect.runPromise(repository.ensureTables());
      await Effect.runPromise(repository.saveOpenPosition(position));
      await Effect.runPromise(
        repository.closePosition(
          position,
          money("95"),
          "stop_loss",
          closedAt,
          money("1000"),
        ),
      );
      expect(
        (
          await Effect.runPromise(
            repository.getStartOfDayCapital(closedAt, money("995"), "paper"),
          )
        ).toString(),
      ).toBe("1000");
      db.close();
    }
    {
      const db = new Database(":memory:");
      const repository = new PaperTradingRepositorySQLite(db);
      await Effect.runPromise(repository.ensureTables());
      await Effect.runPromise(repository.saveOpenPosition(position));
      await Effect.runPromise(
        repository.scaleOutPosition(
          position,
          money("95"),
          50,
          closedAt,
          money("1000"),
        ),
      );
      expect(
        (
          await Effect.runPromise(
            repository.getStartOfDayCapital(closedAt, money("997.5"), "paper"),
          )
        ).toString(),
      ).toBe("1000");
      db.close();
    }
  });

  it("anchors start-of-day capital on recordLadderTrades", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    await Effect.runPromise(
      repository.recordLadderTrades([
        {
          id: "ladder-anchor-1",
          exchange: "bybit-futures",
          symbol: "ENA/USDT:USDT",
          timeframe: "15m",
          side: "long",
          rungIndex: 1,
          entryPrice: money("100"),
          exitPrice: money("95"),
          capitalBefore: money("1000"),
          capitalAfter: money("995"),
          pnl: money("-5"),
          pnlPct: money("-0.5"),
          exitReason: "stop",
          openedAt: new Date("2026-08-20T00:00:00.000Z"),
          closedAt,
        },
      ]),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("995"), "ladder"),
        )
      ).toString(),
    ).toBe("1000");
    db.close();
  });

  // PR #490 finding 1 (repository half): recordGridExit commits a pending
  // breaker notification in the same transaction as the exit, baseline =
  // anchored start-of-day capital, pnl = capitalAfter - capitalBefore.
  it("recordGridExit writes the pending breaker notification atomically", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date();
    const flatState: GridPaperState = {
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      capital: money("980"),
      peakCapital: money("1000"),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordGridExit(
        {
          id: "grid-pending-1",
          exchange: "bitget-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          side: "long",
          entryPrice: money("70000"),
          exitPrice: money("69900"),
          capitalBefore: money("1000"),
          capitalAfter: money("980"),
          pnlPct: money("-2"),
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 3_600_000),
          closedAt,
        },
        flatState,
      ),
    );
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe("grid-pending-1");
    expect(pending[0]?.realizedPnl.toString()).toBe("-20");
    expect(pending[0]?.startOfDayCapital.toString()).toBe("1000");
    await Effect.runPromise(
      repository.deleteBreakerNotification("grid-pending-1"),
    );
    expect(
      await Effect.runPromise(repository.listPendingBreakerNotifications()),
    ).toHaveLength(0);
    db.close();
  });

  // PR #490 finding 3: recordLadderClose commits state + trades + anchor +
  // pending notification together; a provenance failure rolls back all of
  // it, so the state can never advance past an unrecorded close.
  it("recordLadderClose is atomic across state, trades, anchor and pending", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const prior = freshLadderState(options);
    await Effect.runPromise(repository.saveLadderState(prior));
    const goodTrade: LadderPaperTrade = {
      id: "ladder-atomic-1",
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("1000"),
      capitalAfter: money("995"),
      pnl: money("-5"),
      pnlPct: money("-0.5"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    };
    const next = {
      ...prior,
      capital: money("995"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        next,
        [goodTrade],
        money("-5"),
        "ladder:ladder-atomic-1",
      ),
    );
    const loaded = await Effect.runPromise(
      repository.getLadderState(
        options.exchange,
        options.symbol,
        options.timeframe,
      ),
    );
    expect(loaded?.capital.toString()).toBe("995");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("995"), "ladder"),
        )
      ).toString(),
    ).toBe("1000");
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(pending.map((p) => p.id)).toEqual(["ladder:ladder-atomic-1"]);

    // A failing commit (live trade without provenance) must persist
    // NOTHING: state stays at the last good commit, no new trade row, no
    // new pending notification — the bar can be replayed whole.
    const badTrade: LadderPaperTrade = {
      ...goodTrade,
      id: "ladder-atomic-bad",
      executionEnvironment: "bitget-live",
      strategyConfigFingerprint: undefined,
      closedAt: new Date(closedAt.getTime() + 900_000),
    };
    const failed = await Effect.runPromise(
      repository
        .recordLadderClose(
          { ...next, capital: money("900") },
          [badTrade],
          money("-95"),
          "ladder:ladder-atomic-bad",
        )
        .pipe(Effect.result),
    );
    expect(failed._tag).toBe("Failure");
    const afterFailure = await Effect.runPromise(
      repository.getLadderState(
        options.exchange,
        options.symbol,
        options.timeframe,
      ),
    );
    expect(afterFailure?.capital.toString()).toBe("995");
    expect(
      (
        db.query("SELECT COUNT(*) AS n FROM ladder_paper_trades").get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
    expect(
      await Effect.runPromise(repository.listPendingBreakerNotifications()),
    ).toHaveLength(1);
    db.close();
  });

  // Review 6315242773 #7 (repository layer): with no stored anchor,
  // getStartOfDayCapital derives the opening from the booked capital
  // in hand minus today's BOOKED PnL for the pool — returning the
  // capital unchanged compared a pending loss against a post-close
  // balance (98.01) instead of the day opening (100).
  it("derives day opening from booked cash minus booked PnL when no anchor exists", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 100,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const pool = "ladder:bybit-futures:ENA/USDT:USDT:15m";
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const trade: LadderPaperTrade = {
      id: "ladder-opening-1",
      exchange: options.exchange,
      symbol: options.symbol,
      timeframe: options.timeframe,
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("99"),
      capitalBefore: money("100"),
      capitalAfter: money("98.01"),
      pnl: money("-1.99"),
      pnlPct: money("-1.99"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(options),
          capital: money("98.01"),
          lastTimestamp: closedAt,
          updatedAt: closedAt,
        },
        [trade],
        money("-1.99"),
        "ladder:ladder-opening-1",
        undefined,
        money("100"),
        pool,
      ),
    );
    // Stored anchor is authoritative.
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("98.01"), pool),
        )
      ).toString(),
    ).toBe("100");
    // Legacy/missing anchor: derivation from booked cash minus the
    // day's booked PnL restores the same opening.
    db.run("DELETE FROM paper_start_of_day_capital");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("98.01"), pool),
        )
      ).toString(),
    ).toBe("100");
    // A day with no booked trades derives unchanged.
    const nextDay = new Date("2026-08-21T00:15:00.000Z");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(nextDay, money("98.01"), pool),
        )
      ).toString(),
    ).toBe("98.01");
    db.close();
  });

  // Review 6315242773 #8: the checkpoint revision is assigned
  // ATOMICALLY inside the upsert. Two connections on one home both
  // carry incoming revision 4 against stored revision 4; connection
  // B's save lands between connection A's read and write (injected
  // at the SELECT). A read-then-write upsert lets both writes land
  // revision 5; the atomic form advances the second to 6.
  it("assigns checkpoint revisions atomically across two connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neuratrade-ladder-atomic-"));
    const dbPath = join(dir, "ladder-atomic.db");
    const dbA = new Database(dbPath);
    const dbB = new Database(dbPath);
    dbA.run("PRAGMA busy_timeout = 5000");
    dbB.run("PRAGMA busy_timeout = 5000");
    const repoA = new PaperTradingRepositorySQLite(dbA);
    const repoB = new PaperTradingRepositorySQLite(dbB);
    await Effect.runPromise(repoA.ensureTables());
    await Effect.runPromise(repoB.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 100,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const updatedAt = new Date("2026-08-20T00:15:00.000Z");
    const base = freshLadderState(options);
    // Four saves establish stored revision 4.
    for (let i = 1; i <= 4; i++) {
      await Effect.runPromise(repoA.saveLadderState({ ...base, updatedAt }));
    }
    const stateA: LadderPaperState = {
      ...base,
      capital: money("200"),
      checkpointRevision: 4,
      updatedAt,
    };
    const stateB: LadderPaperState = {
      ...base,
      capital: money("300"),
      checkpointRevision: 4,
      updatedAt,
    };
    // Inject B's whole save between A's upsert read and write when
    // the implementation reads first (pre-fix shape). The captured
    // SELECT exhausts its cursor (.all) so no lock is held while B
    // writes. The atomic implementation never SELECTs: B then runs
    // after A below, and still must advance past A's revision.
    let interleaved = false;
    const origQuery = dbA.query.bind(dbA);
    const wrappedQuery = ((sql: string) => {
      const stmt = origQuery(sql);
      if (
        sql.includes("ladder_paper_state") &&
        sql.trimStart().startsWith("SELECT")
      ) {
        return {
          get: (...args: unknown[]) => {
            const rows = stmt.all(...(args as never[])) as unknown[];
            const row = rows[0] ?? null;
            if (!interleaved) {
              interleaved = true;
              Effect.runSync(repoB.saveLadderState(stateB));
            }
            return row;
          },
          run: (...args: unknown[]) => stmt.run(...(args as never[])),
          all: (...args: unknown[]) => stmt.all(...(args as never[])),
        };
      }
      return stmt;
    }) as typeof dbA.query;
    Object.defineProperty(dbA, "query", {
      value: wrappedQuery,
      configurable: true,
    });
    await Effect.runPromise(repoA.saveLadderState(stateA));
    if (!interleaved) {
      Effect.runSync(repoB.saveLadderState(stateB));
    }
    const loaded = await Effect.runPromise(
      repoB.getLadderState(options.exchange, options.symbol, options.timeframe),
    );
    // Stored 4 -> first writer 5 -> second writer 6 (never 5 twice).
    expect(loaded?.checkpointRevision).toBe(6);
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // PR #490 re-review finding 4: a catch-up batch spanning UTC midnight
  // anchors EACH day from its first close's capitalBefore and writes one
  // breaker notification per day — day 2's baseline is 990 (pre-close),
  // not 980 (post-close), which the old trades[0]-only anchor returned.
  it("recordLadderClose anchors every UTC day in a midnight-spanning batch", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const day1 = new Date("2026-08-20T23:45:00.000Z");
    const day2 = new Date("2026-08-21T00:15:00.000Z");
    const base = freshLadderState(options);
    await Effect.runPromise(repository.saveLadderState(base));
    const mkTrade = (
      id: string,
      closedAt: Date,
      capitalBefore: string,
      capitalAfter: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(capitalAfter),
      pnl: money(capitalAfter).minus(money(capitalBefore)),
      pnlPct: money("-1"),
      exitReason: "stop",
      openedAt: new Date(closedAt.getTime() - 900_000),
      closedAt,
    });
    const committed = await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...base,
          capital: money("980"),
          lastTimestamp: day2,
          updatedAt: day2,
        },
        [
          mkTrade("ladder-midnight-1", day1, "1000", "990"),
          mkTrade("ladder-midnight-2", day2, "990", "980"),
        ],
        money("-20"),
        "ladder:ladder-midnight-1|ladder-midnight-2",
      ),
    );
    expect(committed).toHaveLength(2);
    expect(committed.map((n) => n.date)).toEqual(["2026-08-20", "2026-08-21"]);
    expect(committed.map((n) => n.startOfDayCapital.toString())).toEqual([
      "1000",
      "990",
    ]);
    expect(committed.map((n) => n.realizedPnl.toString())).toEqual([
      "-10",
      "-10",
    ]);
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(day2, money("980"), "ladder"),
        )
      ).toString(),
    ).toBe("990");
    expect(
      await Effect.runPromise(repository.listPendingBreakerNotifications()),
    ).toHaveLength(2);
    db.close();
  });

  // PR #490 re-review finding 12: close/scale-out without pre-trade capital
  // must fail closed instead of succeeding with no day anchor when no
  // portfolio row exists (the old portfolio-capital fallback returned null
  // and the transaction committed anchorless).
  it("closePosition and scaleOutPosition fail closed without preTradeCapital", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const position: PaperPosition = {
      id: "pos-no-anchor",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000"),
      size: money("0.01"),
      stopLoss: money("69000"),
      takeProfit: money("71000"),
      openedAt: new Date("2026-08-01T00:00:00.000Z"),
      signalId: "s1",
      scaledOut: false,
      scaleOutPrice: money(0),
    };
    await Effect.runPromise(repository.saveOpenPosition(position));
    const closedAt = new Date("2026-08-02T01:00:00.000Z");
    const closeWithoutCapital = repository.closePosition as (
      p: PaperPosition,
      exit: ReturnType<typeof money>,
      reason: "take_profit",
      at: Date,
    ) => ReturnType<PaperTradingRepositoryService["closePosition"]>;
    const closeResult = await Effect.runPromise(
      closeWithoutCapital
        .call(repository, position, money("70500"), "take_profit", closedAt)
        .pipe(Effect.result),
    );
    expect(closeResult._tag).toBe("Failure");
    const scaleWithoutCapital = repository.scaleOutPosition as (
      p: PaperPosition,
      exit: ReturnType<typeof money>,
      pct: number,
      at: Date,
    ) => ReturnType<PaperTradingRepositoryService["scaleOutPosition"]>;
    const scaleResult = await Effect.runPromise(
      scaleWithoutCapital
        .call(repository, position, money("70500"), 40, closedAt)
        .pipe(Effect.result),
    );
    expect(scaleResult._tag).toBe("Failure");
    expect(
      await Effect.runPromise(repository.listRecentTrades(10)),
    ).toHaveLength(0);
    db.close();
  });

  // PR #490 finding 5: recordFlowClose persists a flat state carrying
  // capitalAfter; two consecutive losses book 1000→990 then 990→980, not
  // 1000→990 twice (the old delete reset the account to opts.capital).
  it("recordFlowClose persists flat state with capitalAfter", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date();
    await Effect.runPromise(
      repository.saveFlowTradeState({
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        side: "LONG",
        entryPrice: 60_000,
        qty: 0.01,
        entryTime: closedAt.getTime() - 600_000,
        stopPrice: 59_000,
        lastPeak: 60_100,
        exitAt: closedAt.getTime() + 600_000,
        orderId: "entry-1",
        capital: 1000,
        atr: 100,
        stage: "initial",
        entryOfiSign: 1,
        lastPrice: 59_700,
        killed: false,
        updatedAt: closedAt.getTime() - 600_000,
      }),
    );
    const close = (id: string, before: number, after: number) => {
      // Exact Decimal PnL (review 6312368739 A3): 1 -> 0.9 must record
      // -0.1, not the float -0.09999999999999998.
      const pnlDec = money(after).minus(money(before));
      const pnlPctDec = money(before).isZero()
        ? money(0)
        : pnlDec.div(money(before)).times(100);
      return repository.recordFlowClose(
        {
          id,
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 59_700,
          qty: 0.01,
          capitalBefore: before,
          capitalAfter: after,
          pnl: pnlDec.toNumber(),
          pnlDecimal: pnlDec.toString(),
          pnlPct: pnlPctDec.toNumber(),
          pnlPctDecimal: pnlPctDec.toString(),
          capitalBeforeDecimal: money(before).toString(),
          capitalAfterDecimal: money(after).toString(),
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
        },
        "bybit-futures",
        "BTCUSDT",
      );
    };
    await Effect.runPromise(close("flow-flat-1", 1000, 990));
    const afterFirst = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(afterFirst).not.toBeNull();
    expect(afterFirst?.side).toBeNull();
    expect(afterFirst?.capital).toBe(990);
    await Effect.runPromise(close("flow-flat-2", 990, 980));
    const afterSecond = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(afterSecond?.capital).toBe(980);
    db.close();
  });

  // Pool scoping: a Flow close anchors only the flow pool's baseline; a
  // Grid read on the same date/DB must not inherit Flow's 10,000 anchor.
  it("scopes the daily baseline to its capital pool", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-03T01:00:00.000Z");
    await Effect.runPromise(
      repository.recordFlowClose(
        {
          id: "flow-pool-1",
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 60_000,
          qty: 0.01,
          capitalBefore: 10_000,
          capitalAfter: 10_000,
          pnl: 0,
          pnlPct: 0,
          exitReason: "time",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
          capitalBeforeDecimal: "10000",
          capitalAfterDecimal: "10000",
          pnlDecimal: "0",
        },
        "bybit-futures",
        "BTCUSDT",
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("100"), "grid"),
        )
      ).toString(),
    ).toBe("100");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            closedAt,
            money("100"),
            flowPoolKey("bybit-futures", "BTCUSDT"),
          ),
        )
      ).toString(),
    ).toBe("10000");
    // Per-account scope (#13): a second flow account (ETH, capital
    // 1,000) must not inherit BTC's 10,000 opening, and its -20 loss
    // must not enter BTC's realized PnL (or vice versa).
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            closedAt,
            money("100"),
            flowPoolKey("bybit-futures", "ETHUSDT"),
          ),
        )
      ).toString(),
    ).toBe("100");
    await Effect.runPromise(
      repository.recordFlowClose(
        {
          id: "flow-eth-1",
          exchange: "bybit-futures",
          symbol: "ETHUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 3_000,
          exitPrice: 2_940,
          qty: 0.1,
          capitalBefore: 1000,
          capitalAfter: 980,
          pnl: -20,
          pnlDecimal: "-20",
          pnlPct: -2,
          pnlPctDecimal: "-2",
          capitalBeforeDecimal: "1000",
          capitalAfterDecimal: "980",
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
        },
        "bybit-futures",
        "ETHUSDT",
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(
            closedAt,
            flowPoolKey("bybit-futures", "BTCUSDT"),
          ),
        )
      ).toString(),
    ).toBe("0");
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(
            closedAt,
            flowPoolKey("bybit-futures", "ETHUSDT"),
          ),
        )
      ).toString(),
    ).toBe("-20");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            closedAt,
            money("100"),
            flowPoolKey("bybit-futures", "ETHUSDT"),
          ),
        )
      ).toString(),
    ).toBe("1000");
    db.close();
  });

  // Review 6312860851 #12: the Flow pool key must round-trip components
  // containing the separator — exchange `bybit:futures` + symbol
  // `BTC/USDT:USDT`. The raw join decoded as exchange `bybit` / symbol
  // `futures:BTC/USDT:USDT`, so the account's own loss and (via the
  // exact-key anchor) its opening read as a DIFFERENT account.
  it("round-trips flow pool keys with separators in exchange and symbol", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-03T01:00:00.000Z");
    const exchange = "bybit:futures";
    const symbol = "BTC/USDT:USDT";
    await Effect.runPromise(
      repository.recordFlowClose(
        {
          id: "flow-separator-1",
          exchange,
          symbol,
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 59_400,
          qty: 0.01,
          capitalBefore: 1000,
          capitalAfter: 980,
          pnl: -20,
          pnlDecimal: "-20",
          pnlPct: -2,
          pnlPctDecimal: "-2",
          capitalBeforeDecimal: "1000",
          capitalAfterDecimal: "980",
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
        },
        exchange,
        symbol,
      ),
    );
    const pool = flowPoolKey(exchange, symbol);
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt, pool))
      ).toString(),
    ).toBe("-20");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("100"), pool),
        )
      ).toString(),
    ).toBe("1000");
    // The mis-decoded account must see none of it.
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(
            closedAt,
            flowPoolKey("bybit", "futures:BTC/USDT:USDT"),
          ),
        )
      ).toString(),
    ).toBe("0");
    db.close();
  });

  // Exact flow capital reload: the Decimal string survives even when the
  // REAL mirror rounds (1099.999999996 stored, 1100 displayed).
  it("reloads flow capitalDecimal exactly", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-03T02:00:00.000Z");
    await Effect.runPromise(
      repository.recordFlowClose(
        {
          id: "flow-exact-1",
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 60_001,
          qty: 0.01,
          capitalBefore: 1100,
          capitalAfter: 1100,
          pnl: 0,
          pnlPct: 0,
          exitReason: "time",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
          capitalBeforeDecimal: "1100",
          capitalAfterDecimal: "1099.999999996",
          pnlDecimal: "-0.000000004",
        },
        "bybit-futures",
        "BTCUSDT",
      ),
    );
    const state = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(state?.capitalDecimal).toBe("1099.999999996");
    db.close();
  });

  // Recovery completion is atomic with booking: the recovery row deletes
  // inside the close transaction, and a replay after a crash-before-delete
  // (row still present, trade already booked) completes without a PK clash.
  it("deletes a grid recovery row inside the booking transaction, idempotently", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-03T03:00:00.000Z");
    const trade = {
      id: "grid-recovery-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long" as const,
      entryPrice: money("100"),
      exitPrice: money("99"),
      capitalBefore: money("1000"),
      capitalAfter: money("990"),
      pnlPct: money("-1"),
      exitReason: "stop" as const,
      openedAt: new Date(closedAt.getTime() - 600_000),
      closedAt,
    };
    const flatState = {
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      capital: money("990"),
      peakCapital: money("1000"),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    } satisfies GridPaperState;
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery!({
        id: "grid-close:grid-recovery-1",
        engine: "grid",
        exchange: "bitget-futures",
        symbol: "BTC/USDT:USDT",
        payload: "{}",
        createdAt: closedAt.toISOString(),
      }),
    );
    await Effect.runPromise(
      repository.recordGridExit(trade, flatState, "grid-close:grid-recovery-1"),
    );
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries(
          "grid",
          "bitget-futures",
          "BTC/USDT:USDT",
        ),
      ),
    ).toHaveLength(0);
    // Legacy crash window: row somehow still present after booking.
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery!({
        id: "grid-close:grid-recovery-1",
        engine: "grid",
        exchange: "bitget-futures",
        symbol: "BTC/USDT:USDT",
        payload: "{}",
        createdAt: closedAt.toISOString(),
      }),
    );
    await Effect.runPromise(
      repository.recordGridExit(trade, flatState, "grid-close:grid-recovery-1"),
    );
    const trades = await Effect.runPromise(
      repository.listRecentGridTrades(
        "bitget-futures",
        "BTC/USDT:USDT",
        "15m",
        10,
      ),
    );
    expect(trades).toHaveLength(1);
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries(
          "grid",
          "bitget-futures",
          "BTC/USDT:USDT",
        ),
      ),
    ).toHaveLength(0);
    db.close();
  });

  // A flow partial fill books its own dated entry AND reduces tracked qty
  // in one transaction; deleting its recovery row rides the same tx.
  it("recordFlowPartialFill books the fill and reduces qty atomically", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-03T04:00:00.000Z");
    await Effect.runPromise(
      repository.saveFlowTradeState({
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        side: "LONG",
        entryPrice: 60_000,
        qty: 1,
        entryTime: closedAt.getTime() - 600_000,
        stopPrice: 59_000,
        lastPeak: 60_100,
        exitAt: closedAt.getTime() + 600_000,
        orderId: "entry-1",
        capital: 1000,
        capitalDecimal: "1000",
        atr: 100,
        stage: "initial",
        entryOfiSign: 1,
        lastPrice: 59_900,
        killed: false,
        updatedAt: closedAt.getTime() - 600_000,
      }),
    );
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery!({
        id: "flow-close:partial-1",
        engine: "flow",
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        payload: "{}",
        createdAt: closedAt.toISOString(),
      }),
    );
    await Effect.runPromise(
      repository.recordFlowPartialFill!(
        {
          id: "partial-1",
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 59_900,
          qty: 0.4,
          capitalBefore: 1000,
          capitalAfter: 960,
          pnl: -40,
          pnlPct: -4,
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
          capitalBeforeDecimal: "1000",
          capitalAfterDecimal: "960",
          pnlDecimal: "-40",
        },
        {
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          side: "LONG",
          entryPrice: 60_000,
          qty: 0.6,
          entryTime: closedAt.getTime() - 600_000,
          stopPrice: 59_000,
          lastPeak: 60_100,
          exitAt: closedAt.getTime() + 600_000,
          orderId: "entry-1",
          capital: 960,
          capitalDecimal: "960",
          peakCapital: 1000,
          peakCapitalDecimal: "1000",
          partialFilledQty: 0.4,
          atr: 100,
          stage: "initial",
          entryOfiSign: 1,
          lastPrice: 59_900,
          killed: false,
          updatedAt: closedAt.getTime(),
        },
        money("1000"),
        "flow-close:partial-1",
      ),
    );
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt))
      ).toString(),
    ).toBe("-40");
    const state = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(state?.qty).toBe(0.6);
    expect(state?.capitalDecimal).toBe("960");
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries(
          "flow",
          "bybit-futures",
          "BTCUSDT",
        ),
      ),
    ).toHaveLength(0);
    db.close();
  });

  // state-machines.md RISK-03: flow PnL must be visible to the daily limits.
  it("counts flow trades in the daily risk accounting", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    // One explicit UTC date for both assertions (finding 11).
    const closedAt = new Date("2026-08-02T01:00:00.000Z");
    await Effect.runPromise(
      repository.recordFlowClose!(
        {
          id: "flow-risk-1",
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 60_000,
          exitPrice: 59_700,
          qty: 0.01,
          capitalBefore: 100,
          capitalAfter: 97,
          pnl: -3,
          pnlPct: -3,
          exitReason: "stop",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
        },
        "bybit-futures",
        "BTCUSDT",
      ),
    );
    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt)),
    ).toBe(1);
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt))
      ).toString(),
    ).toBe("-3");
    db.close();
  });

  // PR #490 re-review findings 6+14: the flow high-water mark persists
  // across closes (1000→1250→1100 keeps peak 1250, a 12% drawdown — not
  // peak=current capital), and sub-cent PnL survives via the TEXT decimal
  // column instead of rounding to 0 in the REAL column.
  it("recordFlowClose persists the peak high-water mark and exact decimal PnL", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-02T01:00:00.000Z");
    const mkClose = (
      id: string,
      before: number,
      after: number,
      extra: Partial<import("./types.js").FlowTradeRecord> = {},
    ) => {
      const pnlDec = money(after).minus(money(before));
      const pnlPctDec = money(before).isZero()
        ? money(0)
        : pnlDec.div(money(before)).times(100);
      return repository.recordFlowClose!(
        {
          id,
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 100,
          exitPrice: 100,
          qty: 1,
          capitalBefore: before,
          capitalAfter: after,
          pnl: pnlDec.toNumber(),
          pnlDecimal: pnlDec.toString(),
          pnlPct: pnlPctDec.toNumber(),
          pnlPctDecimal: pnlPctDec.toString(),
          capitalBeforeDecimal: money(before).toString(),
          capitalAfterDecimal: money(after).toString(),
          exitReason: "time",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
          ...extra,
        },
        "bybit-futures",
        "BTCUSDT",
      );
    };
    await Effect.runPromise(mkClose("flow-peak-1", 1000, 1250));
    const afterGain = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(afterGain?.peakCapital).toBe(1250);
    await Effect.runPromise(mkClose("flow-peak-2", 1250, 1100));
    const afterLoss = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(afterLoss?.capital).toBe(1100);
    expect(afterLoss?.peakCapital).toBe(1250);
    expect(afterLoss?.peakCapitalDecimal).toBe("1250");
    // Sub-cent: numeric pnl rounds to 0, the Decimal TEXT keeps the loss.
    await Effect.runPromise(
      mkClose("flow-peak-3", 1100, 1100, {
        pnl: 0,
        pnlDecimal: "-0.000000004",
        capitalBeforeDecimal: "1100",
        capitalAfterDecimal: "1099.999999996",
      }),
    );
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt))
      ).toString(),
    ).toBe("99.999999996");
    db.close();
  });

  // PR #490 re-review findings 2+8 (repository half): confirmed-close
  // recovery payloads round-trip and delete by id.
  it("confirmed-close recoveries round-trip by engine/exchange/symbol", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery!({
        id: "flow-close:flow-trade-1",
        engine: "flow",
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        payload: '{"trade":{"id":"flow-trade-1"}}',
        createdAt: "2026-08-02T01:00:00.000Z",
      }),
    );
    const listed = await Effect.runPromise(
      repository.listConfirmedCloseRecoveries!(
        "flow",
        "bybit-futures",
        "BTCUSDT",
      ),
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.payload).toContain("flow-trade-1");
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries!(
          "grid",
          "bybit-futures",
          "BTCUSDT",
        ),
      ),
    ).toHaveLength(0);
    await Effect.runPromise(
      repository.deleteConfirmedCloseRecovery!("flow-close:flow-trade-1"),
    );
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries!(
          "flow",
          "bybit-futures",
          "BTCUSDT",
        ),
      ),
    ).toHaveLength(0);
    db.close();
  });

  it("migrates scaled_out/scale_out_price columns onto an existing positions table", async () => {
    // Simulate a DB created before the scale-out columns existed: the
    // paper_positions table is present but lacks scaled_out / scale_out_price.
    // ensureTables must ALTER TABLE to add them, or getOpenPosition /
    // saveOpenPosition fail with "no such column".
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE paper_positions (
        id TEXT PRIMARY KEY,
        exchange TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        side TEXT NOT NULL,
        entry_price REAL NOT NULL,
        size REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL NOT NULL,
        opened_at TEXT NOT NULL,
        signal_id TEXT
      );
    `);
    const repository = new PaperTradingRepositorySQLite(db);

    await Effect.runPromise(repository.ensureTables());

    const position: PaperPosition = {
      id: "migrated-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "1m",
      side: "long",
      entryPrice: money("70000"),
      size: money("0.001"),
      stopLoss: money("69000"),
      takeProfit: money("71000"),
      openedAt: new Date("2026-08-01T00:00:00.000Z"),
      signalId: "signal-1",
      scaledOut: true,
      scaleOutPrice: money("70500"),
    };

    await Effect.runPromise(repository.saveOpenPosition(position));
    const loaded = await Effect.runPromise(
      repository.getOpenPosition(position.exchange, position.symbol),
    );
    expect(loaded?.scaledOut).toBe(true);
    expect(loaded?.scaleOutPrice.toString()).toBe("70500");
    db.close();
  });

  it("upsertWatchlist writes entry.updatedAt, not the wall clock", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const legacyUpdatedAt = new Date("2026-07-01T00:00:00.000Z");
    const freshUpdatedAt = new Date("2026-08-01T00:00:00.000Z");
    const entry = {
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      returnPct: 12.5,
      profitableWindowsPct: 80,
      aggregateReturnPct: 5.2,
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      targetRatio: 1,
      chopGateAdx: 0,
      oosTrades: 0,
      fillsPerDay: 0,
      edgePerTradePct: 0,
      volatility: 0,
      allocatedWeight: 0,
      updatedAt: legacyUpdatedAt,
    };

    await Effect.runPromise(repository.upsertWatchlist([entry]));
    const first = await Effect.runPromise(
      repository.listWatchlist(entry.exchange, entry.timeframe),
    );
    expect(first[0]?.updatedAt.toISOString()).toBe(
      legacyUpdatedAt.toISOString(),
    );

    // Re-upsert with a caller-supplied newer timestamp; the persisted value
    // must reflect the entry, not `new Date()` at write time.
    await Effect.runPromise(
      repository.upsertWatchlist([
        { ...entry, returnPct: 99.9, updatedAt: freshUpdatedAt },
      ]),
    );
    const second = await Effect.runPromise(
      repository.listWatchlist(entry.exchange, entry.timeframe),
    );
    expect(second).toHaveLength(1);
    expect(second[0]?.returnPct).toBe(99.9);
    expect(second[0]?.updatedAt.toISOString()).toBe(
      freshUpdatedAt.toISOString(),
    );
    db.close();
  });

  it("migrates the watchlist contract columns onto a legacy watchlist table", async () => {
    // Simulate a DB created before the universe-funnel design: the
    // watchlist table exists but lacks the contract columns. CREATE TABLE
    // IF NOT EXISTS cannot add them, so ensureTables must ALTER TABLE, and
    // the migration must be safe to re-run.
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE watchlist (
        exchange TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        return_pct REAL NOT NULL,
        profitable_windows_pct REAL NOT NULL,
        aggregate_return_pct REAL NOT NULL,
        grid_step_pct REAL NOT NULL,
        grid_max_grids INTEGER NOT NULL,
        grid_pause_after_loss_bars INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (exchange, symbol, timeframe)
      );
      INSERT INTO watchlist
        (exchange, symbol, timeframe, return_pct, profitable_windows_pct,
         aggregate_return_pct, grid_step_pct, grid_max_grids,
         grid_pause_after_loss_bars, updated_at)
      VALUES
        ('bitget-futures', 'BTC/USDT:USDT', '15m', 10, 70, 3, 1, 2, 0,
         '2026-07-01T00:00:00.000Z');
    `);
    const repository = new PaperTradingRepositorySQLite(db);

    await Effect.runPromise(repository.ensureTables());
    // Must be re-runnable without error (pragma-guided, only missing
    // columns are altered).
    await Effect.runPromise(repository.ensureTables());

    const columns = (
      db.query("PRAGMA table_info(watchlist)").all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(columns).toEqual(
      expect.arrayContaining([
        "target_ratio",
        "chop_gate_adx",
        "oos_trades",
        "fills_per_day",
        "edge_per_trade_pct",
        "volatility",
        "allocated_weight",
      ]),
    );

    const targetRatio = db
      .query(
        `SELECT type, "notnull", dflt_value
         FROM pragma_table_info('watchlist') WHERE name = 'target_ratio'`,
      )
      .get() as {
      type: string;
      notnull: number;
      dflt_value: string | null;
    };
    expect(targetRatio.type).toBe("REAL");
    expect(targetRatio.notnull).toBe(1);
    expect(targetRatio.dflt_value).toBe("1");

    // A pre-existing legacy row reads back with the contract defaults.
    const legacy = await Effect.runPromise(
      repository.listWatchlist("bitget-futures", "15m"),
    );
    expect(legacy[0]?.targetRatio).toBe(1);
    expect(legacy[0]?.chopGateAdx).toBe(0);
    expect(legacy[0]?.oosTrades).toBe(0);
    expect(legacy[0]?.fillsPerDay).toBe(0);
    expect(legacy[0]?.edgePerTradePct).toBe(0);
    expect(legacy[0]?.volatility).toBe(0);
    expect(legacy[0]?.allocatedWeight).toBe(0);
    db.close();
  });

  it("round-trips the funnel contract fields through upsert/list", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const entry: WatchlistEntry = {
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      returnPct: 12.5,
      profitableWindowsPct: 80,
      aggregateReturnPct: 5.2,
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      targetRatio: 0.5,
      chopGateAdx: 14,
      oosTrades: 120,
      fillsPerDay: 3.75,
      edgePerTradePct: 0.21,
      volatility: 2.4,
      allocatedWeight: 0.08,
      updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    };
    await Effect.runPromise(repository.upsertWatchlist([entry]));
    const loaded = await Effect.runPromise(
      repository.listWatchlist(entry.exchange, entry.timeframe),
    );
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.targetRatio).toBe(0.5);
    expect(loaded[0]?.chopGateAdx).toBe(14);
    expect(loaded[0]?.oosTrades).toBe(120);
    expect(loaded[0]?.fillsPerDay).toBe(3.75);
    expect(loaded[0]?.edgePerTradePct).toBe(0.21);
    expect(loaded[0]?.volatility).toBe(2.4);
    expect(loaded[0]?.allocatedWeight).toBe(0.08);

    // Re-upsert must update the contract fields in place, not duplicate.
    await Effect.runPromise(
      repository.upsertWatchlist([
        { ...entry, targetRatio: 0.75, chopGateAdx: 20 },
      ]),
    );
    const updated = await Effect.runPromise(
      repository.listWatchlist(entry.exchange, entry.timeframe),
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]?.targetRatio).toBe(0.75);
    expect(updated[0]?.chopGateAdx).toBe(20);
    db.close();
  });

  it("replaceWatchlist atomically swaps only the matching exchange/timeframe", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const now = new Date("2026-08-01T00:00:00.000Z");
    const entry = (symbol: string, returnPct: number) => ({
      exchange: "bitget-futures",
      symbol,
      timeframe: "15m",
      returnPct,
      profitableWindowsPct: 80,
      aggregateReturnPct: 5.2,
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      targetRatio: 1,
      chopGateAdx: 0,
      oosTrades: 0,
      fillsPerDay: 0,
      edgePerTradePct: 0,
      volatility: 0,
      allocatedWeight: 0,
      updatedAt: now,
    });

    await Effect.runPromise(
      repository.upsertWatchlist([
        entry("BTC/USDT:USDT", 10),
        entry("ETH/USDT:USDT", 20),
      ]),
    );
    // A different timeframe must be untouched by the replace below.
    await Effect.runPromise(
      repository.upsertWatchlist([
        { ...entry("SOL/USDT:USDT", 30), timeframe: "1h" },
      ]),
    );

    await Effect.runPromise(
      repository.replaceWatchlist("bitget-futures", "15m", [
        entry("BTC/USDT:USDT", 42),
      ]),
    );

    const replaced = await Effect.runPromise(
      repository.listWatchlist("bitget-futures", "15m"),
    );
    expect(replaced.map((e) => e.symbol)).toEqual(["BTC/USDT:USDT"]);
    expect(replaced[0]?.returnPct).toBe(42);
    const untouched = await Effect.runPromise(
      repository.listWatchlist("bitget-futures", "1h"),
    );
    expect(untouched.map((e) => e.symbol)).toEqual(["SOL/USDT:USDT"]);
    expect(untouched[0]?.aggregateReturnPct).toBe(5.2);
    db.close();
  });

  it("listAllGridTrades applies the live-only filter before the LIMIT cap", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const trade = (
      id: string,
      closedAt: string,
      fillSource: "live" | "simulated",
    ) => {
      const result = {
        id,
        exchange: "bitget-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        side: "long",
        entryPrice: money("70000"),
        exitPrice: money("70100"),
        capitalBefore: money("1000"),
        capitalAfter: money("1002"),
        pnlPct: money("0.2"),
        exitReason: "target",
        openedAt: new Date("2026-08-01T00:00:00.000Z"),
        closedAt: new Date(closedAt),
        fillSource,
      } as const;
      if (fillSource === "live") {
        return {
          ...result,
          strategyConfigFingerprint: "repo-fixture",
        } as const;
      }
      return result;
    };

    await Effect.runPromise(
      repository.recordGridTrade(
        trade("live-1", "2026-08-01T02:00:00.000Z", "live"),
      ),
    );
    await Effect.runPromise(
      repository.recordGridTrade(
        trade("live-2", "2026-08-01T01:00:00.000Z", "live"),
      ),
    );
    await Effect.runPromise(
      repository.recordGridTrade(
        trade("sim-1", "2026-08-01T03:00:00.000Z", "simulated"),
      ),
    );

    // With liveOnly, the simulated row must be excluded before LIMIT applies:
    // only live rows are eligible, so cap=2 returns both and cap=1 the newest.
    const all = await Effect.runPromise(
      repository.listAllGridTrades("bitget-futures", "15m", 100),
    );
    expect(all.map((t) => t.id).sort()).toEqual(["live-1", "live-2", "sim-1"]);

    const live = await Effect.runPromise(
      repository.listAllGridTrades("bitget-futures", "15m", 2, true),
    );
    expect(live.map((t) => t.id)).toEqual(["live-1", "live-2"]);
    expect(live.every((t) => t.fillSource === "live")).toBe(true);

    const liveCapped = await Effect.runPromise(
      repository.listAllGridTrades("bitget-futures", "15m", 1, true),
    );
    expect(liveCapped.map((t) => t.id)).toEqual(["live-1"]);
    db.close();
  });

  it("upserts one open position per (exchange, symbol)", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const base = {
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "1m",
      side: "long" as const,
      openedAt: new Date("2026-08-01T00:00:00.000Z"),
      signalId: "s1",
      scaledOut: false,
      scaleOutPrice: money(0),
    };
    await Effect.runPromise(
      repository.saveOpenPosition({
        ...base,
        id: "pos-a",
        entryPrice: money("70000"),
        size: money("0.1"),
        stopLoss: money("69000"),
        takeProfit: money("71000"),
      }),
    );
    await Effect.runPromise(
      repository.saveOpenPosition({
        ...base,
        id: "pos-b",
        entryPrice: money("71000"),
        size: money("0.2"),
        stopLoss: money("70000"),
        takeProfit: money("72000"),
      }),
    );

    // The second save REPLACES the first: no silent shadowing, one row.
    const loaded = await Effect.runPromise(
      repository.getOpenPosition("bitget-futures", "BTC/USDT:USDT"),
    );
    expect(loaded?.id).toBe("pos-b");
    expect(loaded?.entryPrice.toString()).toBe("71000");
    const count = db
      .query("SELECT COUNT(*) AS c FROM paper_positions")
      .get() as {
      c: number;
    };
    expect(count.c).toBe(1);
    db.close();
  });

  it("dedupes legacy duplicate open positions during ensureTables", async () => {
    const db = new Database(":memory:");
    // Pre-fix state: two rows for the same key with different surrogate ids.
    db.exec(`
      CREATE TABLE paper_positions (
        id TEXT PRIMARY KEY,
        exchange TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        side TEXT NOT NULL,
        entry_price REAL NOT NULL,
        size REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL NOT NULL,
        opened_at TEXT NOT NULL,
        signal_id TEXT
      );
      INSERT INTO paper_positions VALUES
        ('dup-1', 'bitget-futures', 'BTC/USDT:USDT', '1m', 'long', 70000, 0.1, 69000, 71000, '2026-08-01T00:00:00.000Z', 's1'),
        ('dup-2', 'bitget-futures', 'BTC/USDT:USDT', '1m', 'long', 70500, 0.2, 69500, 71500, '2026-08-01T00:01:00.000Z', 's2');
    `);
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());

    const count = db
      .query("SELECT COUNT(*) AS c FROM paper_positions")
      .get() as {
      c: number;
    };
    expect(count.c).toBe(1);
    const indexes = (
      db.query("PRAGMA index_list(paper_positions)").all() as Array<{
        name: string;
      }>
    ).map((i) => i.name);
    expect(indexes).toContain("idx_paper_positions_exchange_symbol");
    const loaded = await Effect.runPromise(
      repository.getOpenPosition("bitget-futures", "BTC/USDT:USDT"),
    );
    expect(loaded).not.toBeNull();
    db.close();
  });

  it("migrates a pre-decimal DB, backfills money columns, and is idempotent", async () => {
    const db = new Database(":memory:");
    // Original schema: no decimal columns, no scaled_out — with REAL rows.
    db.exec(`
      CREATE TABLE paper_portfolio (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        capital REAL NOT NULL,
        peak_capital REAL NOT NULL,
        updated_at DATETIME NOT NULL
      );
      CREATE TABLE paper_positions (
        id TEXT PRIMARY KEY,
        exchange TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        side TEXT NOT NULL,
        entry_price REAL NOT NULL,
        size REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL NOT NULL,
        opened_at TEXT NOT NULL,
        signal_id TEXT
      );
      CREATE TABLE paper_trades (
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
        exit_reason TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT NOT NULL
      );
      INSERT INTO paper_portfolio VALUES (1, 12345.5, 13000.25, '2026-08-01T00:00:00.000Z');
      INSERT INTO paper_positions VALUES
        ('legacy-1', 'bitget-futures', 'BTC/USDT:USDT', '1m', 'long', 70000.5, 0.1, 69000.5, 71000.5, '2026-08-01T00:00:00.000Z', 's1');
      INSERT INTO paper_trades VALUES
        ('legacy-t1', 'bitget-futures', 'BTC/USDT:USDT', '1m', 'long', 70000.5, 70500.5, 0.1, 50, 0.714, 'take_profit', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z');
    `);
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    await Effect.runPromise(repository.ensureTables()); // must be re-runnable

    // Every column the read queries reference exists after migration.
    const columns = (
      db.query("PRAGMA table_info(paper_positions)").all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(columns).toEqual(
      expect.arrayContaining([
        "entry_price_decimal",
        "size_decimal",
        "stop_loss_decimal",
        "take_profit_decimal",
        "scaled_out",
        "scale_out_price",
        "scale_out_price_decimal",
      ]),
    );

    // Backfilled legacy rows read back exactly (CAST of the REAL value, not
    // float drift through toNumber).
    const portfolio = await Effect.runPromise(repository.getPortfolio());
    expect(portfolio.capital.toString()).toBe("12345.5");
    expect(portfolio.peakCapital.toString()).toBe("13000.25");
    const position = await Effect.runPromise(
      repository.getOpenPosition("bitget-futures", "BTC/USDT:USDT"),
    );
    expect(position?.entryPrice.toString()).toBe("70000.5");
    const trades = await Effect.runPromise(repository.listRecentTrades(1));
    expect(trades[0]?.entryPrice.toString()).toBe("70000.5");
    expect(trades[0]?.pnl.toString()).toBe("50");
    db.close();
  });

  it("round-trips Decimal exactly through scaleOutPosition", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const position: PaperPosition = {
      id: "scale-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "1m",
      side: "long",
      entryPrice: money("70000.12345678901234567890"),
      size: money("1.12345678901234567890"),
      stopLoss: money("69000.00000000000000000001"),
      takeProfit: money("71000.99999999999999999999"),
      openedAt: new Date("2026-08-01T00:00:00.000Z"),
      signalId: "s1",
      scaledOut: false,
      scaleOutPrice: money(0),
    };
    await Effect.runPromise(repository.saveOpenPosition(position));
    const { trade, updatedPosition } = await Effect.runPromise(
      repository.scaleOutPosition(
        position,
        money("70500.98765432109876543210"),
        40,
        new Date("2026-08-01T00:01:00.000Z"),
        money("1000"),
      ),
    );

    expect(trade.entryPrice.toString()).toBe(position.entryPrice.toString());
    // Decimal.js normalizes trailing zeros: 70500.98765432109876543210 -> …321.
    expect(trade.exitPrice.toString()).toBe("70500.9876543210987654321");
    expect(trade.size.toString()).toBe(position.size.times("0.4").toString());

    const trades = await Effect.runPromise(repository.listRecentTrades(1));
    expect(trades[0]?.size.toString()).toBe(trade.size.toString());
    expect(trades[0]?.exitPrice.toString()).toBe(trade.exitPrice.toString());

    const loaded = await Effect.runPromise(
      repository.getOpenPosition("bitget-futures", "BTC/USDT:USDT"),
    );
    expect(loaded?.size.toString()).toBe(updatedPosition.size.toString());
    expect(loaded?.scaledOut).toBe(true);
    db.close();
  });

  it("creates flow tables and round-trips open interest", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);

    await Effect.runPromise(repository.ensureFlowTables());

    const tables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('open_interest_history', 'flow_ofi_1m', 'flow_liquidations')",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual([
      "flow_liquidations",
      "flow_ofi_1m",
      "open_interest_history",
    ]);

    const rows = [
      {
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        timeframe: "5m",
        ts: 1704067200000,
        oi: 100000,
        oiValue: 6700000000,
      },
      {
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        timeframe: "5m",
        ts: 1704063600000,
        oi: 99000,
        oiValue: 6600000000,
      },
      {
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        timeframe: "15m",
        ts: 1704067200000,
        oi: 95000,
        oiValue: 6300000000,
      },
    ];
    await Effect.runPromise(repository.saveOpenInterest(rows));
    // Re-saving the same (exchange, symbol, timeframe, ts) is ignored.
    await Effect.runPromise(repository.saveOpenInterest(rows.slice(0, 1)));

    const loaded = await Effect.runPromise(
      repository.getOpenInterest("BTCUSDT", "5m"),
    );
    expect(loaded).toEqual([
      {
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        timeframe: "5m",
        ts: 1704063600000,
        oi: 99000,
        oiValue: 6600000000,
      },
      {
        exchange: "bybit-futures",
        symbol: "BTCUSDT",
        timeframe: "5m",
        ts: 1704067200000,
        oi: 100000,
        oiValue: 6700000000,
      },
    ]);

    const windowed = await Effect.runPromise(
      repository.getOpenInterest("BTCUSDT", "5m", 1704067000000, 1704067300000),
    );
    expect(windowed.map((r) => r.ts)).toEqual([1704067200000]);
    db.close();
  });

  it("upserts flow OFI buckets and appends liquidations", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);

    await Effect.runPromise(repository.ensureFlowTables());

    const bucket = {
      exchange: "bybit-futures",
      symbol: "BTCUSDT",
      ts: 1704067200000,
      buyVol: 10,
      sellVol: 5,
      trades: 50,
    };
    await Effect.runPromise(repository.saveFlowOfi([bucket]));
    // Recorder re-flush of the same minute bucket must overwrite.
    await Effect.runPromise(
      repository.saveFlowOfi([{ ...bucket, buyVol: 15, trades: 60 }]),
    );

    const ofiRows = db
      .query("SELECT buy_vol, sell_vol, trades FROM flow_ofi_1m")
      .all() as Array<{ buy_vol: number; sell_vol: number; trades: number }>;
    expect(ofiRows).toHaveLength(1);
    expect(ofiRows[0]).toEqual({ buy_vol: 15, sell_vol: 5, trades: 60 });

    await Effect.runPromise(
      repository.saveLiquidations([
        {
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          ts: 1704067200000,
          side: "Sell",
          size: 2.5,
          price: 66000,
          bankruptcyPrice: 65500,
        },
      ]),
    );
    const liqRows = db
      .query("SELECT side, size, bankruptcy_price FROM flow_liquidations")
      .all() as Array<{ side: string; size: number; bankruptcy_price: number }>;
    expect(liqRows).toHaveLength(1);
    expect(liqRows[0].side).toBe("Sell");
    expect(liqRows[0].bankruptcy_price).toBe(65500);
    db.close();
  });

  // Review 6299861620 finding 8: daily PnL and count must use the SAME
  // pool scope as the baseline — a Grid gain must not offset a Flow loss
  // in Flow's guard, and the ladder guard must see its own ledger.
  it("scopes daily PnL and trade count to the capital pool", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-05T02:00:00.000Z");
    const base = {
      exchange: "bybit-futures",
      symbol: "BTCUSDT",
      timeframe: "5m",
      side: "LONG" as const,
      entryPrice: 100,
      exitPrice: 100,
      qty: 1,
      pnlPct: 0,
      exitReason: "time" as const,
      openedAt: new Date(closedAt.getTime() - 600_000),
      closedAt,
    };
    // Flow: -20 on its own ledger.
    await Effect.runPromise(
      repository.recordFlowClose(
        {
          ...base,
          id: "pool-flow-1",
          capitalBefore: 1000,
          capitalAfter: 980,
          pnl: -20,
          capitalBeforeDecimal: "1000",
          capitalAfterDecimal: "980",
          pnlDecimal: "-20",
          entryPriceDecimal: "100",
          exitPriceDecimal: "100",
          qtyDecimal: "1",
          pnlPctDecimal: "-2",
          exitOrderId: "venue-flow-1",
        },
        "bybit-futures",
        "BTCUSDT",
      ),
    );
    // Grid: +30 on its own ledger.
    await Effect.runPromise(
      repository.recordGridExit(
        {
          id: "pool-grid-1",
          exchange: "bybit-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          side: "long",
          entryPrice: money("100"),
          exitPrice: money("103"),
          capitalBefore: money("1000"),
          capitalAfter: money("1030"),
          pnlPct: money("3"),
          exitReason: "target",
          openedAt: new Date(closedAt.getTime() - 3_600_000),
          closedAt,
        },
        {
          exchange: "bybit-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          initialCapital: 1000,
          capital: money("1030"),
          peakCapital: money("1030"),
          paused: 0,
          side: null,
          entryPrice: money(0),
          gridStepPct: 1,
          gridMaxGrids: 2,
          gridPauseAfterLossBars: 0,
          feePct: 0.2,
          slippageBps: 5,
          trendFilterPeriod: 10,
          maxPositionPct: 100,
          maxDrawdownPct: 100,
          leverage: 1,
          killed: false,
          lastTimestamp: closedAt,
          updatedAt: closedAt,
        },
      ),
    );
    // Ladder: +5 on its own ledger.
    await Effect.runPromise(
      repository.recordLadderTrades([
        {
          id: "pool-ladder-1",
          exchange: "bybit-futures",
          symbol: "ENA/USDT:USDT",
          timeframe: "15m",
          side: "long",
          rungIndex: 1,
          entryPrice: money("100"),
          exitPrice: money("101"),
          capitalBefore: money("1000"),
          capitalAfter: money("1005"),
          pnl: money("5"),
          pnlPct: money("0.5"),
          exitReason: "target",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
        },
      ]),
    );

    const pnl = (pool?: string) =>
      Effect.runPromise(repository.getTodayRealizedPnl(closedAt, pool)).then(
        (d) => d.toString(),
      );
    expect(await pnl("flow")).toBe("-20");
    expect(await pnl("grid")).toBe("30");
    expect(await pnl("ladder")).toBe("5");
    // Legacy aggregate (no pool) is unchanged for reporting callers.
    expect(await pnl()).toBe("10");
    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt, "flow")),
    ).toBe(1);
    expect(
      await Effect.runPromise(
        repository.countTradesForDate(closedAt, "ladder"),
      ),
    ).toBe(1);

    // Finding 10 (minor): the venue order id persists on the flow row.
    const row = db
      .query("SELECT exit_order_id FROM flow_trades WHERE id = ?")
      .get("pool-flow-1") as { exit_order_id: string | null };
    expect(row.exit_order_id).toBe("venue-flow-1");
    db.close();
  });

  // Finding 10 (minor): partial-fill booking also persists exit_order_id.
  it("persists exit_order_id on flow partial fills", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-06T02:00:00.000Z");
    await Effect.runPromise(
      repository.recordFlowPartialFill!(
        {
          id: "pool-flow-partial-1",
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          timeframe: "5m",
          side: "LONG",
          entryPrice: 100,
          exitPrice: 99,
          qty: 0.4,
          capitalBefore: 1000,
          capitalAfter: 999.6,
          pnl: -0.4,
          pnlPct: -0.04,
          exitReason: "time",
          openedAt: new Date(closedAt.getTime() - 600_000),
          closedAt,
          entryPriceDecimal: "100",
          exitPriceDecimal: "99",
          qtyDecimal: "0.4",
          capitalBeforeDecimal: "1000",
          capitalAfterDecimal: "999.6",
          pnlDecimal: "-0.4",
          pnlPctDecimal: "-0.04",
          exitOrderId: "venue-partial-1",
        },
        {
          exchange: "bybit-futures",
          symbol: "BTCUSDT",
          side: "LONG",
          entryPrice: 100,
          qty: 0.6,
          entryTime: closedAt.getTime() - 600_000,
          stopPrice: 95,
          lastPeak: 100,
          exitAt: closedAt.getTime() + 600_000,
          orderId: "entry-1",
          capital: 999.6,
          capitalDecimal: "999.6",
          peakCapital: 1000,
          peakCapitalDecimal: "1000",
          partialFilledQty: 0.4,
          atr: 2,
          stage: "initial",
          entryOfiSign: 1,
          lastPrice: 99,
          killed: false,
          updatedAt: closedAt.getTime(),
        },
        money("1000"),
      ),
    );
    const row = db
      .query("SELECT exit_order_id FROM flow_trades WHERE id = ?")
      .get("pool-flow-partial-1") as { exit_order_id: string | null };
    expect(row.exit_order_id).toBe("venue-partial-1");
    db.close();
  });

  // Findings 1/6: a pre-pool (date-only) baseline upgrades mid-day into
  // the pool that actually reads it ('paper'), preserving the opening
  // capital instead of re-anchoring at post-gain capital.
  it("carries a legacy date-only baseline into the paper pool", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE paper_start_of_day_capital (
        date TEXT PRIMARY KEY,
        start_capital REAL NOT NULL,
        start_capital_decimal TEXT,
        updated_at DATETIME NOT NULL
      );
      INSERT INTO paper_start_of_day_capital
        (date, start_capital, start_capital_decimal, updated_at)
      VALUES ('2026-08-07', 100, '100', '2026-08-07T00:00:00.000Z');
    `);
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const day = new Date("2026-08-07T12:00:00.000Z");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(day, money("110"), "paper"),
        )
      ).toString(),
    ).toBe("100");
    // The legacy 'futures' alias reads the same shared pool.
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(day, money("110"), "futures"),
        )
      ).toString(),
    ).toBe("100");
    // Review 6309770193 (G): the DEFAULT pool is "paper" too — a pool-less
    // read must find the migrated row instead of returning the fallback.
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(day, money("110")),
        )
      ).toString(),
    ).toBe("100");
    const defaultRows = (
      db
        .query(
          "SELECT COUNT(*) AS n FROM paper_start_of_day_capital WHERE pool = 'default'",
        )
        .get() as { n: number }
    ).n;
    expect(defaultRows).toBe(0);
    db.close();
  });

  // Finding 7: an interrupted pre-atomic swap (empty live table +
  // populated `_new` staging) is completed by ensureTables instead of
  // being skipped with the baselines orphaned in staging.
  it("completes an interrupted baseline table swap from staging", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE paper_start_of_day_capital (
        date TEXT NOT NULL,
        pool TEXT NOT NULL DEFAULT 'paper',
        start_capital REAL NOT NULL,
        start_capital_decimal TEXT,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (date, pool)
      );
      CREATE TABLE paper_start_of_day_capital_new (
        date TEXT NOT NULL,
        pool TEXT NOT NULL DEFAULT 'paper',
        start_capital REAL NOT NULL,
        start_capital_decimal TEXT,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (date, pool)
      );
      INSERT INTO paper_start_of_day_capital_new
        (date, pool, start_capital, start_capital_decimal, updated_at)
      VALUES ('2026-08-08', 'paper', 100, '100', '2026-08-08T00:00:00.000Z');
    `);
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const day = new Date("2026-08-08T12:00:00.000Z");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(day, money("110"), "paper"),
        )
      ).toString(),
    ).toBe("100");
    const staging = db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'paper_start_of_day_capital_new'",
      )
      .get();
    expect(staging).toBeNull();
    db.close();
  });

  // Finding 12: an already-booked Flow recovery replay is a NO-OP for
  // position state — a second process that books the same recovery must
  // not overwrite newer state (e.g. a newly opened position).
  it("treats an already-booked flow recovery as a state no-op", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-09T02:00:00.000Z");
    const trade = {
      id: "flow-replay-1",
      exchange: "bybit-futures",
      symbol: "BTCUSDT",
      timeframe: "5m",
      side: "LONG" as const,
      entryPrice: 100,
      exitPrice: 99,
      qty: 1,
      capitalBefore: 1000,
      capitalAfter: 999,
      pnl: -1,
      pnlPct: -0.1,
      exitReason: "time" as const,
      openedAt: new Date(closedAt.getTime() - 600_000),
      closedAt,
      capitalBeforeDecimal: "1000",
      capitalAfterDecimal: "999",
      pnlDecimal: "-1",
    };
    await Effect.runPromise(
      repository.recordFlowClose(trade, "bybit-futures", "BTCUSDT"),
    );
    // A newer position opens after the booking.
    const newerState = {
      exchange: "bybit-futures",
      symbol: "BTCUSDT",
      side: "SHORT" as const,
      entryPrice: 98,
      qty: 2,
      entryTime: closedAt.getTime() + 60_000,
      stopPrice: 99,
      lastPeak: 98,
      exitAt: closedAt.getTime() + 3_600_000,
      orderId: "new-entry",
      capital: 1005,
      capitalDecimal: "1005",
      peakCapital: 1005,
      peakCapitalDecimal: "1005",
      atr: 2,
      stage: "initial" as const,
      entryOfiSign: -1,
      lastPrice: 98,
      killed: false,
      updatedAt: closedAt.getTime() + 60_000,
    };
    await Effect.runPromise(repository.saveFlowTradeState(newerState));
    // Replay the already-booked close through its recovery id.
    await Effect.runPromise(
      repository.recordFlowClose(
        trade,
        "bybit-futures",
        "BTCUSDT",
        undefined,
        "flow-close:flow-replay-1",
      ),
    );
    const after = await Effect.runPromise(
      repository.getFlowTradeState("bybit-futures", "BTCUSDT"),
    );
    expect(after?.side).toBe("SHORT");
    expect(after?.qty).toBe(2);
    expect(after?.capital).toBe(1005);
    const count = (
      db.query("SELECT COUNT(*) AS n FROM flow_trades").get() as {
        n: number;
      }
    ).n;
    expect(count).toBe(1);
    db.close();
  });

  // Finding 9 (replay half): an already-booked Grid recovery replay must
  // not write its older snapshot over newer stored state.
  it("treats an already-booked grid recovery as a state no-op", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const closedAt = new Date("2026-08-10T02:00:00.000Z");
    const trade: GridPaperTrade = {
      id: "grid-replay-1",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("70000"),
      exitPrice: money("70100"),
      capitalBefore: money("1000"),
      capitalAfter: money("1002"),
      pnlPct: money("0.2"),
      exitReason: "target",
      openedAt: new Date(closedAt.getTime() - 3_600_000),
      closedAt,
    };
    const flatState = (capital: string): GridPaperState => ({
      exchange: trade.exchange,
      symbol: trade.symbol,
      timeframe: trade.timeframe,
      initialCapital: 1000,
      capital: money(capital),
      peakCapital: money("1002"),
      paused: 0,
      side: null,
      entryPrice: money(0),
      gridStepPct: 1,
      gridMaxGrids: 2,
      gridPauseAfterLossBars: 0,
      feePct: 0.2,
      slippageBps: 5,
      trendFilterPeriod: 10,
      maxPositionPct: 100,
      maxDrawdownPct: 100,
      leverage: 1,
      killed: false,
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    });
    await Effect.runPromise(
      repository.recordGridExit(trade, flatState("1002")),
    );
    // A newer state lands (next position) before the stale replay.
    await Effect.runPromise(
      repository.saveGridState({
        ...flatState("1010"),
        side: "long",
        entryPrice: money("70100"),
      }),
    );
    await Effect.runPromise(
      repository.recordGridExit(
        trade,
        flatState("1002"),
        "grid-close:grid-replay-1",
      ),
    );
    const after = await Effect.runPromise(
      repository.getGridState(trade.exchange, trade.symbol, trade.timeframe),
    );
    expect(after?.capital.toString()).toBe("1010");
    expect(after?.side).toBe("long");
    db.close();
  });

  // Review 6309269704 #10: an intermediate DB can already have the
  // composite (date, pool) PK and a legacy 'default' baseline with NO
  // staging table — the default->paper copy must still run (on every
  // ensureTables), with an existing paper row winning.
  it("migrates default baselines when schema is already current", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE paper_start_of_day_capital (
        date TEXT NOT NULL,
        pool TEXT NOT NULL DEFAULT 'paper',
        start_capital REAL NOT NULL,
        start_capital_decimal TEXT,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (date, pool)
      );
      INSERT INTO paper_start_of_day_capital
        (date, pool, start_capital, start_capital_decimal, updated_at)
      VALUES
        ('2026-08-10', 'default', 100, '100', '2026-08-10T00:00:00.000Z'),
        ('2026-08-11', 'default', 100, '100', '2026-08-11T00:00:00.000Z'),
        ('2026-08-11', 'paper', 90, '90', '2026-08-11T00:00:00.000Z');
    `);
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            new Date("2026-08-10T12:00:00.000Z"),
            money("110"),
            "paper",
          ),
        )
      ).toString(),
    ).toBe("100");
    // Existing paper row stays authoritative over the default row.
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            new Date("2026-08-11T12:00:00.000Z"),
            money("110"),
            "paper",
          ),
        )
      ).toString(),
    ).toBe("90");
    expect(
      (
        db
          .query(
            "SELECT COUNT(*) AS n FROM paper_start_of_day_capital WHERE pool = 'default'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(0);
    db.close();
  });

  // Review 6309269704 #12: replaying an already-booked ladder recovery
  // (batch ladder:A|B committed, per-rung ladder:A retained) must delete
  // the recovery row WITHOUT enqueueing a second breaker notification.
  it("already-booked ladder replay enqueues no second breaker notification", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const state = freshLadderState(options);
    await Effect.runPromise(repository.saveLadderState(state));
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const mkTrade = (
      id: string,
      capitalBefore: string,
      capitalAfter: string,
    ): LadderPaperTrade => ({
      id,
      exchange: options.exchange,
      symbol: options.symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(capitalAfter),
      pnl: money(capitalAfter).minus(money(capitalBefore)),
      pnlPct: money("-1"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    });
    const tradeA = mkTrade("ladder-dup-a", "1000", "990");
    const tradeB = mkTrade("ladder-dup-b", "990", "985");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...state,
          capital: money("985"),
          lastTimestamp: closedAt,
          updatedAt: closedAt,
        },
        [tradeA, tradeB],
        money("-15"),
        "ladder:ladder-dup-a|ladder-dup-b",
      ),
    );
    // Retained per-rung recovery for A (cleanup failed after the batch).
    await Effect.runPromise(
      repository.saveConfirmedCloseRecovery!({
        id: "ladder-close:ladder:ladder-dup-a",
        engine: "ladder",
        exchange: options.exchange,
        symbol: options.symbol,
        payload: "{}",
        createdAt: new Date().toISOString(),
      }),
    );
    const replayed = await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...state,
          capital: money("990"),
          lastTimestamp: closedAt,
          updatedAt: closedAt,
        },
        [tradeA],
        money("-10"),
        "ladder:ladder-dup-a",
        "ladder-close:ladder:ladder-dup-a",
      ),
    );
    expect(replayed).toHaveLength(0);
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(pending.map((p) => p.id)).toEqual([
      "ladder:ladder-dup-a|ladder-dup-b",
    ]);
    expect(
      await Effect.runPromise(
        repository.listConfirmedCloseRecoveries(
          "ladder",
          options.exchange,
          options.symbol,
        ),
      ),
    ).toHaveLength(0);
    db.close();
  });

  // Review 6309269704 #2 (repository half): when the engine passes the
  // watchlist combined baseline, the ladder day anchor and the breaker
  // notification baseline are the combined capital, not the first
  // partition's capitalBefore.
  it("recordLadderClose anchors the combined baseline when provided", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const options: LadderPaperTradingOptions = {
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const trade: LadderPaperTrade = {
      id: "ladder-combined-1",
      exchange: options.exchange,
      symbol: options.symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money("488"),
      pnl: money("-12"),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    };
    const committed = await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(options),
          capital: money("488"),
          lastTimestamp: closedAt,
          updatedAt: closedAt,
        },
        [trade],
        money("-12"),
        "ladder:ladder-combined-1",
        undefined,
        money("1000"),
      ),
    );
    expect(committed[0]?.startOfDayCapital.toString()).toBe("1000");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("488"), "ladder"),
        )
      ).toString(),
    ).toBe("1000");
    db.close();
  });

  // Review 6309770193 #1 (A): two ladder watchlists in one DB on the same
  // UTC day must not share an anchor or a PnL/count total. Each
  // "ladder-wl:<portfolioId>" pool anchors at its own combined opening
  // cash and sums only its member partitions; the legacy bare "ladder"
  // pool still sums every ladder trade (direct callers/tests).
  it("scopes ladder day anchor, PnL and count per watchlist pool", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const poolA =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const poolB =
      "ladder-wl:ladder:bybit-futures:15m:500:bybit-futures:SOL/USDT:USDT:15m";
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const mkTrade = (
      id: string,
      symbol: string,
      pnl: string,
      capitalBefore: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(money(capitalBefore).plus(pnl)),
      pnl: money(pnl),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    });
    const stateFor = (symbol: string, capital: string): LadderPaperState => ({
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol,
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 500,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      // Post-close booked capital (500 + this trade's PnL): the
      // invariant the in-transaction cash snapshot relies on.
      capital: money(capital),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    });
    // Watchlist A ($1,000 combined): BTC loss -12, ETH loss -3.
    await Effect.runPromise(
      repository.recordLadderClose(
        stateFor("BTC/USDT:USDT", "488"),
        [mkTrade("wl-a-btc", "BTC/USDT:USDT", "-12", "500")],
        money("-12"),
        "ladder:wl-a-btc",
        undefined,
        money("1000"),
        poolA,
      ),
    );
    await Effect.runPromise(
      repository.recordLadderClose(
        stateFor("ETH/USDT:USDT", "497"),
        [mkTrade("wl-a-eth", "ETH/USDT:USDT", "-3", "500")],
        money("-3"),
        "ladder:wl-a-eth",
        undefined,
        money("1000"),
        poolA,
      ),
    );
    // Watchlist B ($500, same day): SOL loss -1.
    await Effect.runPromise(
      repository.recordLadderClose(
        stateFor("SOL/USDT:USDT", "499"),
        [mkTrade("wl-b-sol", "SOL/USDT:USDT", "-1", "500")],
        money("-1"),
        "ladder:wl-b-sol",
        undefined,
        money("500"),
        poolB,
      ),
    );
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt, poolA))
      ).toString(),
    ).toBe("-15");
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt, poolB))
      ).toString(),
    ).toBe("-1");
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(closedAt, "ladder"),
        )
      ).toString(),
    ).toBe("-16");
    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt, poolA)),
    ).toBe(2);
    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt, poolB)),
    ).toBe(1);
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("488"), poolA),
        )
      ).toString(),
    ).toBe("1000");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(closedAt, money("499"), poolB),
        )
      ).toString(),
    ).toBe("500");
    db.close();
  });

  // Review 6309269704 #11: day-range reads return exactly the rows whose
  // closed_at falls in the UTC day (no neighbouring-day leakage).
  it("ladder day-range PnL and count reads stay within the UTC day", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const mk = (
      id: string,
      closedAt: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "ENA/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("1000"),
      capitalAfter: money("995"),
      pnl: money(pnl),
      pnlPct: money("-0.5"),
      exitReason: "stop",
      openedAt: new Date("2026-08-19T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    await Effect.runPromise(
      repository.recordLadderTrades([
        mk("range-d1", "2026-08-20T23:59:59.000Z", "-5"),
        mk("range-d2a", "2026-08-21T00:00:00.000Z", "-7"),
        mk("range-d2b", "2026-08-21T23:59:59.000Z", "-3"),
      ]),
    );
    const day2 = new Date("2026-08-21T12:00:00.000Z");
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(day2, "ladder"))
      ).toString(),
    ).toBe("-10");
    expect(
      await Effect.runPromise(repository.countTradesForDate(day2, "ladder")),
    ).toBe(2);
    db.close();
  });

  // OD3 (review 6309269704 outside-diff): the paper day anchor lands in
  // saveOpenPosition with the PRE-fee capital, so an entry fee deducted
  // before any close cannot shrink the day's baseline (1000, not 995).
  it("anchors the paper day at pre-fee capital on saveOpenPosition", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const openedAt = new Date("2026-08-22T01:00:00.000Z");
    const position: PaperPosition = {
      id: "pos-od3",
      exchange: "bitget-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      entryPrice: money("100"),
      size: money("1"),
      stopLoss: money("95"),
      takeProfit: money("110"),
      openedAt,
      signalId: "od3",
      scaledOut: false,
      scaleOutPrice: money("0"),
    };
    await Effect.runPromise(
      repository.saveOpenPosition(position, money("1000")),
    );
    // Entry fee 5 already deducted from shared capital by the engine;
    // the first close anchors with its pre-trade capital (995) — the
    // earlier anchor (1000) must win.
    await Effect.runPromise(
      repository.closePosition(
        position,
        money("90"),
        "stop_loss",
        new Date("2026-08-22T02:00:00.000Z"),
        money("995"),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(openedAt, money("985"), "paper"),
        )
      ).toString(),
    ).toBe("1000");
    db.close();
  });

  // Review 6310298142 #5: ladder history is scoped by the ACCOUNT that
  // booked each close, not reduced member triples. A BTC close booked by
  // a BTC-only watchlist must not move a BTC+ETH watchlist's PnL/count
  // (or vice versa) despite sharing exchange+timeframe+member.
  it("scopes ladder PnL/count by exact booking pool, not member triples", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const poolBtcOnly =
      "ladder-wl:ladder:bybit-futures:15m:500:bybit-futures:BTC/USDT:USDT:15m";
    const poolBtcEth =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const trade: LadderPaperTrade = {
      id: "pool-btc-only-1",
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus("-12").toString()),
      pnl: money("-12"),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    };
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 500,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [trade],
        money("-12"),
        "ladder:pool-btc-only-1",
        undefined,
        money("500"),
        poolBtcOnly,
      ),
    );
    // The booking watchlist sees its loss; the overlapping BTC+ETH
    // watchlist (different account, different opening cash) sees none.
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(closedAt, poolBtcOnly),
        )
      ).toString(),
    ).toBe("-12");
    expect(
      (
        await Effect.runPromise(
          repository.getTodayRealizedPnl(closedAt, poolBtcEth),
        )
      ).toString(),
    ).toBe("0");
    expect(
      await Effect.runPromise(
        repository.countTradesForDate(closedAt, poolBtcOnly),
      ),
    ).toBe(1);
    expect(
      await Effect.runPromise(
        repository.countTradesForDate(closedAt, poolBtcEth),
      ),
    ).toBe(0);
    // The pending breaker notification carries the booking pool (#7).
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.pool).toBe(poolBtcOnly);
    db.close();
  });

  // Review 6310298142 #6: a catch-up batch spanning midnight anchors
  // EACH day with that day's own opening balance. Day 1 opens 1000 and
  // loses 200; day 2 opens 800 and loses 17 (2.125% of 800, tripping a
  // 2% breaker) — recording 1000 for day 2 would understate it as 1.7%.
  it("anchors each UTC day in a watchlist batch with its per-day opening balance", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const mk = (
      id: string,
      closedAt: string,
      pnl: string,
      capitalBefore: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(money(capitalBefore).plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("-2"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    const closed2 = new Date("2026-08-21T00:15:00.000Z");
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 1000,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("783"), // post-batch booked cash (1000 - 217)
      lastTimestamp: closed2,
      updatedAt: closed2,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [
          mk("day1-loss", "2026-08-20T23:45:00.000Z", "-200", "1000"),
          mk("day2-loss", "2026-08-21T00:15:00.000Z", "-17", "800"),
        ],
        money("-217"),
        "ladder:catchup-batch",
        undefined,
        money("1000"),
        pool,
        new Map([
          ["2026-08-20", money("1000")],
          ["2026-08-21", money("800")],
        ]),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            new Date("2026-08-20T12:00:00.000Z"),
            money("0"),
            pool,
          ),
        )
      ).toString(),
    ).toBe("1000");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            new Date("2026-08-21T12:00:00.000Z"),
            money("0"),
            pool,
          ),
        )
      ).toString(),
    ).toBe("800");
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    const day2 = pending.find((n) => n.date === "2026-08-21");
    expect(day2?.startOfDayCapital.toString()).toBe("800");
    expect(day2?.realizedPnl.toString()).toBe("-17");
    expect(day2?.pool).toBe(pool);
    db.close();
  });

  // Review 6310298142 #9: a large explicit watchlist (997 members) must
  // not blow SQLite's expression-depth limit in the PnL/count reads.
  it("reads PnL/count for a 997-member watchlist without expression-depth failure", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const members = Array.from(
      { length: 997 },
      (_, i) => `bybit-futures:SYM${i}/USDT:USDT:15m`,
    );
    const pool = `ladder-wl:ladder:bybit-futures:15m:1000:${members.join(",")}`;
    const closedAt = new Date("2026-08-20T00:15:00.000Z");
    const trade: LadderPaperTrade = {
      id: "big-wl-1",
      exchange: "bybit-futures",
      symbol: "SYM500/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("99"),
      capitalBefore: money("1000"),
      capitalAfter: money("999"),
      pnl: money("-1"),
      pnlPct: money("-0.1"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt,
    };
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "SYM500/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 1000,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [trade],
        money("-1"),
        "ladder:big-wl-1",
        undefined,
        money("1000"),
        pool,
      ),
    );
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt, pool))
      ).toString(),
    ).toBe("-1");
    expect(
      await Effect.runPromise(repository.countTradesForDate(closedAt, pool)),
    ).toBe(1);
    db.close();
  });

  // Review 6310696230 (critical): on a pre-booking_pool database the
  // schema script's CREATE TABLE IF NOT EXISTS leaves the old table
  // column-less, so the booking_pool INDEX must be created only after
  // the column migration — otherwise ensureTables (and trading
  // startup) fails at the same step forever.
  it("ensureTables succeeds on a pre-booking_pool schema and creates the index after migrating", async () => {
    const db = new Database(":memory:");
    db.exec(
      "CREATE TABLE ladder_paper_trades (id TEXT PRIMARY KEY, exchange TEXT, symbol TEXT, timeframe TEXT, closed_at DATETIME)",
    );
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const cols = (
      db.query("PRAGMA table_info(ladder_paper_trades)").all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(cols).toContain("booking_pool");
    const index = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ladder_paper_trades_booking_pool'",
      )
      .get() as { name: string } | null;
    expect(index?.name).toBe("idx_ladder_paper_trades_booking_pool");
    // Idempotent: a second run (restart) also succeeds.
    await Effect.runPromise(repository.ensureTables());
    db.close();
  });

  // Review 6310696230: a dated override labeled with TODAY from a
  // pre-catch-up snapshot must not win over per-day derivation when
  // the batch crosses midnight — today opens at yesterday's anchor
  // plus yesterday's booked PnL (1000 - 200 = 800), so day 2's -17 is
  // 2.125% of its real opening, not 1.7% of the stale 1000.
  it("derives the later-day anchor after earlier catch-up losses, ignoring the stale dated override", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const mk = (
      id: string,
      closedAt: string,
      pnl: string,
      capitalBefore: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(money(capitalBefore).plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("-2"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 1000,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("783"), // post-batch booked cash (1000 - 217)
      lastTimestamp: new Date("2026-08-21T00:15:00.000Z"),
      updatedAt: new Date("2026-08-21T00:15:00.000Z"),
    };
    const committed = await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [
          mk("catchup-day1", "2026-08-20T23:45:00.000Z", "-200", "1000"),
          mk("catchup-day2", "2026-08-21T00:15:00.000Z", "-17", "800"),
        ],
        money("-217"),
        "ladder:catchup-stale-override",
        undefined,
        money("1000"),
        pool,
        // Stale CLI snapshot: pre-batch cash 1000 labeled with day 2.
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    const day2 = committed.find((n) => n.date === "2026-08-21");
    expect(day2?.startOfDayCapital.toString()).toBe("800");
    expect(
      (
        await Effect.runPromise(
          repository.getStartOfDayCapital(
            new Date("2026-08-21T12:00:00.000Z"),
            money("0"),
            pool,
          ),
        )
      ).toString(),
    ).toBe("800");
    db.close();
  });

  // Review 6310696230: a watchlist close with NO verified combined
  // opening and no stored anchor must not anchor the day at one
  // partition's capitalBefore (500). The exit still books; anchor +
  // breaker notification defer until a verified baseline arrives.
  // Single-partition pools keep the partition fallback.
  it("defers watchlist anchor and breaker notification until the combined baseline is verified", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const baseOpts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const state = {
      ...freshLadderState(baseOpts),
      capital: money("488"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    const mkTrade = (id: string, pnl: string): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-21T00:00:00.000Z"),
      closedAt,
    });
    // No baseline inputs: the -12 exit books WITHOUT anchoring at 500.
    const deferred = await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [mkTrade("wl-unverified-loss", "-12")],
        money("-12"),
        "ladder:wl-unverified-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    expect(deferred).toHaveLength(0);
    expect(
      await Effect.runPromise(
        repository.getAnchoredStartOfDayCapital?.(closedAt, pool),
      ),
    ).toBeNull();
    // Review 6311103299 #3: the loss is RETAINED (pool+date+exact PnL,
    // anchor-pending) instead of discarded — it must reach the breaker
    // once the opening is verified, ahead of later rows.
    const retained = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(retained).toHaveLength(1);
    expect(retained[0]?.anchorPending).toBe(true);
    expect(retained[0]?.realizedPnl.toString()).toBe("-12");
    expect(retained[0]?.pool).toBe(pool);
    expect(retained[0]?.date).toBe("2026-08-21");
    // The trade itself booked (exit never blocked by accounting).
    expect(
      (
        await Effect.runPromise(repository.getTodayRealizedPnl(closedAt, pool))
      ).toString(),
    ).toBe("-12");
    // Verified combined opening (800, dated for this day) arrives: the
    // NEXT close anchors the day correctly at 800 — the deferred
    // partition anchor never latched — and the retained −12 resolves
    // against the same anchor in the same transaction.
    const verified = await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [mkTrade("wl-verified-loss", "-1")],
        money("-1"),
        "ladder:wl-verified-loss",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-21", money("800")]]),
      ),
    );
    expect(verified).toHaveLength(2);
    expect(verified.map((n) => n.startOfDayCapital.toString())).toEqual([
      "800",
      "800",
    ]);
    expect(verified.some((n) => n.id === "ladder:wl-unverified-loss")).toBe(
      true,
    );
    // Queue order preserved: the retained row stays ahead of the new one.
    const queued = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(queued.map((n) => n.id)).toEqual([
      "ladder:wl-unverified-loss",
      "ladder:wl-verified-loss",
    ]);
    expect(queued.every((n) => n.anchorPending !== true)).toBe(true);
    db.close();
  });
  // Review 6311103299 #1: the scalar baseline is CURRENT booked cash, never
  // an undated opening. A sibling's +100 booked today must not anchor
  // yesterday at 1100; the scalar is corrected by PnL already booked
  // on/after that day (1100 - 100 = the true 1000 opening).
  it("does not anchor an earlier day at today's scalar cash", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const mk = (
      id: string,
      symbol: string,
      closedAt: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("0"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    const stateAt = (symbol: string, ts: string, capital?: string) => {
      const base = {
        ...freshLadderState(optsFor(symbol)),
        lastTimestamp: new Date(ts),
        updatedAt: new Date(ts),
      };
      // Post-close booked capital: the invariant the in-transaction
      // cash snapshot relies on (500 + this close's PnL).
      return capital === undefined
        ? base
        : { ...base, capital: money(capital) };
    };
    // Today: sibling books +100 against today's verified 1000 opening.
    await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("BTC/USDT:USDT", "2026-08-21T00:15:00.000Z", "600"),
        [mk("today-gain", "BTC/USDT:USDT", "2026-08-21T00:15:00.000Z", "100")],
        money("100"),
        "ladder:today-gain",
        undefined,
        money("1000"),
        pool,
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    // Yesterday's first close arrives late with scalar = today's cash
    // (1100) and a dated entry only for today. Yesterday must anchor at
    // its true 1000 opening, not 1100.
    await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("ETH/USDT:USDT", "2026-08-20T23:45:00.000Z", "495"),
        [
          mk(
            "yesterday-loss",
            "ETH/USDT:USDT",
            "2026-08-20T23:45:00.000Z",
            "-5",
          ),
        ],
        money("-5"),
        "ladder:yesterday-loss",
        undefined,
        money("1100"),
        pool,
        new Map([["2026-08-21", money("1100")]]),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getAnchoredStartOfDayCapital?.(
            new Date("2026-08-20T12:00:00.000Z"),
            pool,
          ),
        )
      )?.toString(),
    ).toBe("1000");
    db.close();
  });

  // Review 6311103299 #1 (post-loss): after an unanchored loss booked
  // today, a recovered provider scalar is POST-loss cash (980.30). The
  // anchor must come from the ledger derivation (yesterday's stored
  // 1000 + PnL before today), never from that scalar.
  it("derives todays anchor from the ledger after an unanchored loss, not post-loss cash", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const mk = (
      id: string,
      symbol: string,
      closedAt: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("0"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    const stateAt = (symbol: string, ts: string, capital?: string) => {
      const base = {
        ...freshLadderState(optsFor(symbol)),
        lastTimestamp: new Date(ts),
        updatedAt: new Date(ts),
      };
      // Post-close booked capital: the invariant the in-transaction
      // cash snapshot relies on (500 + this close's PnL).
      return capital === undefined
        ? base
        : { ...base, capital: money(capital) };
    };
    // Yesterday anchors at 1000 (break-even).
    await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("BTC/USDT:USDT", "2026-08-20T23:45:00.000Z"),
        [mk("yday-even", "BTC/USDT:USDT", "2026-08-20T23:45:00.000Z", "0")],
        money("0"),
        "ladder:yday-even",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-20", money("1000")]]),
      ),
    );
    // Today: no provider baseline at all (-19.70 books). Yesterday's
    // stored anchor makes today's opening ledger-derivable (1000 + PnL
    // before today), so it anchors correctly WITHOUT any provider value
    // instead of deferring — and never at post-loss cash.
    const deferred = await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("BTC/USDT:USDT", "2026-08-21T00:15:00.000Z"),
        [
          mk(
            "today-unanchored",
            "BTC/USDT:USDT",
            "2026-08-21T00:15:00.000Z",
            "-19.70",
          ),
        ],
        money("-19.70"),
        "ladder:today-unanchored",
        undefined,
        undefined,
        pool,
      ),
    );
    expect(deferred).toHaveLength(1);
    expect(deferred[0]?.startOfDayCapital.toString()).toBe("1000");
    expect(
      (
        await Effect.runPromise(
          repository.getAnchoredStartOfDayCapital?.(
            new Date("2026-08-21T12:00:00.000Z"),
            pool,
          ),
        )
      )?.toString(),
    ).toBe("1000");
    // Recovery: provider now reads post-loss cash 980.30 as scalar AND
    // dated value. The next close must anchor today at the ledger
    // derivation 1000 and resolve the retained row against it.
    const committed = await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("ETH/USDT:USDT", "2026-08-21T00:30:00.000Z"),
        [
          mk(
            "today-recovered",
            "ETH/USDT:USDT",
            "2026-08-21T00:30:00.000Z",
            "-1",
          ),
        ],
        money("-1"),
        "ladder:today-recovered",
        undefined,
        money("980.30"),
        pool,
        new Map([["2026-08-21", money("980.30")]]),
      ),
    );
    expect(
      (
        await Effect.runPromise(
          repository.getAnchoredStartOfDayCapital?.(
            new Date("2026-08-21T12:00:00.000Z"),
            pool,
          ),
        )
      )?.toString(),
    ).toBe("1000");
    // The recovery close measures against the same ledger-derived 1000.
    const recovered = committed.find((n) => n.id === "ladder:today-recovered");
    expect(recovered?.startOfDayCapital.toString()).toBe("1000");
    db.close();
  });

  // Review 6311103299 #2: member A must not finalize today's anchor at
  // 1000 while member B is still catching up yesterday's -200. A's
  // break-even close is retained; when B settles (in its own close tx,
  // derivation serialized there), today anchors at 800 and A's retained
  // row resolves against 800 ahead of B's own -17 (2.125%).
  it("defers todays anchor until a sibling settles yesterday catch-up", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const mk = (
      id: string,
      symbol: string,
      closedAt: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("0"),
      exitReason: "stop",
      openedAt: new Date("2026-08-20T00:00:00.000Z"),
      closedAt: new Date(closedAt),
    });
    const stateAt = (symbol: string, ts: string, capital?: string) => {
      const base = {
        ...freshLadderState(optsFor(symbol)),
        lastTimestamp: new Date(ts),
        updatedAt: new Date(ts),
      };
      // Post-close booked capital: the invariant the in-transaction
      // cash snapshot relies on (500 + this close's PnL).
      return capital === undefined
        ? base
        : { ...base, capital: money(capital) };
    };
    // Yesterday anchors at 1000 (BTC break-even, dated verified).
    await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("BTC/USDT:USDT", "2026-08-20T23:45:00.000Z"),
        [mk("yday-even", "BTC/USDT:USDT", "2026-08-20T23:45:00.000Z", "0")],
        money("0"),
        "ladder:yday-even",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-20", money("1000")]]),
      ),
    );
    // B (ETH) state still sits yesterday: it has not settled today.
    await Effect.runPromise(
      repository.saveLadderState(
        stateAt("ETH/USDT:USDT", "2026-08-20T23:45:00.000Z"),
      ),
    );
    // A (BTC) closes break-even today. Today must NOT finalize at 1000.
    const aCommitted = await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("BTC/USDT:USDT", "2026-08-21T00:15:00.000Z"),
        [mk("today-even-a", "BTC/USDT:USDT", "2026-08-21T00:15:00.000Z", "0")],
        money("0"),
        "ladder:today-even-a",
        undefined,
        money("1000"),
        pool,
      ),
    );
    expect(aCommitted).toHaveLength(0);
    expect(
      await Effect.runPromise(
        repository.getAnchoredStartOfDayCapital?.(
          new Date("2026-08-21T12:00:00.000Z"),
          pool,
        ),
      ),
    ).toBeNull();
    const pendingA = await Effect.runPromise(
      repository.listPendingBreakerNotifications(),
    );
    expect(
      pendingA.some(
        (n) => n.id === "ladder:today-even-a" && n.anchorPending === true,
      ),
    ).toBe(true);
    // B settles: yesterday -200 and today -17 in one catch-up batch.
    const bCommitted = await Effect.runPromise(
      repository.recordLadderClose(
        stateAt("ETH/USDT:USDT", "2026-08-21T00:15:00.000Z"),
        [
          mk(
            "catchup-yday",
            "ETH/USDT:USDT",
            "2026-08-20T23:45:00.000Z",
            "-200",
          ),
          mk(
            "catchup-today",
            "ETH/USDT:USDT",
            "2026-08-21T00:15:00.000Z",
            "-17",
          ),
        ],
        money("-217"),
        "ladder:catchup-b",
        undefined,
        money("1000"),
        pool,
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    // Today anchored at the ledger derivation 800 — not A's premature
    // 1000 — and A's retained row resolved against 800 in queue order.
    expect(
      (
        await Effect.runPromise(
          repository.getAnchoredStartOfDayCapital?.(
            new Date("2026-08-21T12:00:00.000Z"),
            pool,
          ),
        )
      )?.toString(),
    ).toBe("800");
    const aResolved = bCommitted.find((n) => n.id === "ladder:today-even-a");
    expect(aResolved?.startOfDayCapital.toString()).toBe("800");
    const bToday = bCommitted.find(
      (n) => n.date === "2026-08-21" && n.id !== "ladder:today-even-a",
    );
    expect(bToday?.startOfDayCapital.toString()).toBe("800");
    expect(bToday?.realizedPnl.toString()).toBe("-17");
    db.close();
  });

  // Review 6311103299 #3: deferred -30 retained, then a verified anchor
  // arrives with a further -1: draining the queue in order into a real
  // breaker records -3.1% total and trips a 2% limit — the subsequent
  // loss is never delivered ahead of the deferred one.
  it("delivers retained deferred losses to the breaker in order once anchored", async () => {
    setSystemTime(new Date("2026-08-21T12:00:00.000Z"));
    try {
      const db = new Database(":memory:");
      const repository = new PaperTradingRepositorySQLite(db);
      await Effect.runPromise(repository.ensureTables());
      const pool =
        "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
      const closedAt = new Date("2026-08-21T00:15:00.000Z");
      const state = {
        ...freshLadderState({
          exchange: "bybit-futures",
          symbol: "BTC/USDT:USDT",
          timeframe: "15m",
          rungs: 2,
          gridStepPct: 1,
          gridMaxGrids: 5,
          gridPauseAfterLossBars: 0,
          feePct: 0.05,
          slippageBps: 0,
          initialCapital: 500,
          trendFilterPeriod: 0,
          leverage: 1,
        }),
        lastTimestamp: closedAt,
        updatedAt: closedAt,
      };
      const mk = (id: string, pnl: string): LadderPaperTrade => ({
        id,
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        side: "long",
        rungIndex: 1,
        entryPrice: money("100"),
        exitPrice: money("95"),
        capitalBefore: money("500"),
        capitalAfter: money(money("500").plus(pnl).toString()),
        pnl: money(pnl),
        pnlPct: money("0"),
        exitReason: "stop",
        openedAt: new Date("2026-08-21T00:00:00.000Z"),
        closedAt,
      });
      // Sibling read fails: -30 books with NO baseline -> retained.
      await Effect.runPromise(
        repository.recordLadderClose(
          state,
          [mk("deferred-30", "-30")],
          money("-30"),
          "ladder:deferred-30",
          undefined,
          undefined,
          pool,
        ),
      );
      // Verified anchor 1000 arrives with the next close (-1).
      await Effect.runPromise(
        repository.recordLadderClose(
          state,
          [mk("verified-1", "-1")],
          money("-1"),
          "ladder:verified-1",
          undefined,
          undefined,
          pool,
          new Map([["2026-08-21", money("1000")]]),
        ),
      );
      const cb = makeCircuitBreakerService(db, 2);
      const queued = await Effect.runPromise(
        repository.listPendingBreakerNotifications(),
      );
      expect(queued.map((n) => n.id)).toEqual([
        "ladder:deferred-30",
        "ladder:verified-1",
      ]);
      expect(queued.every((n) => n.anchorPending !== true)).toBe(true);
      for (const n of queued) {
        await Effect.runPromise(
          cb.recordTradeResult(
            n.realizedPnl.toNumber(),
            n.startOfDayCapital.toNumber(),
            n.id,
            n.date,
            n.pool,
          ),
        );
      }
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      expect(await Effect.runPromise(cb.currentDailyLossPct(pool))).toBeCloseTo(
        3.1,
        10,
      );
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6311517190 #12: when a new close supplies the first verified
  // anchor for an earlier retained row, the committed set must come
  // back in PERSISTED QUEUE ORDER (older resolved row first) so the
  // immediate-delivery head check can apply it in this call.
  it("returns older resolved notifications before the new close", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 500,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("488"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    const mk = (id: string, pnl: string): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money(money("500").plus(pnl).toString()),
      pnl: money(pnl),
      pnlPct: money("0"),
      exitReason: "stop",
      openedAt: new Date("2026-08-21T00:00:00.000Z"),
      closedAt,
    });
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [mk("order-deferred", "-12")],
        money("-12"),
        "ladder:order-deferred",
        undefined,
        undefined,
        pool,
      ),
    );
    const verified = await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [mk("order-verified", "-1")],
        money("-1"),
        "ladder:order-verified",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-21", money("800")]]),
      ),
    );
    expect(verified.map((n) => n.id)).toEqual([
      "ladder:order-deferred",
      "ladder:order-verified",
    ]);
    db.close();
  });

  // Review 6311517190 #5/#8: the FIRST deferred loss resolves on the
  // drain alone — no new close — once members settle: the opening is
  // reconstructed from one cash+ledger snapshot (member capitals
  // 488+500 minus booked PnL −12 = 1000).
  it("resolves a first deferred loss on drain without another close", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const state = {
      ...freshLadderState(optsFor("BTC/USDT:USDT")),
      capital: money("488"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    const trade: LadderPaperTrade = {
      id: "drain-first-loss",
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money("488"),
      pnl: money("-12"),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-21T00:00:00.000Z"),
      closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [trade],
        money("-12"),
        "ladder:drain-first-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    // ETH has no state row yet: snapshot cannot verify its capital, so
    // the row correctly stays pending even on drain.
    expect(
      await Effect.runPromise(repository.resolveDeferredBreakerNotifications()),
    ).toHaveLength(0);
    // ETH settles the day (state advanced, capital untouched at 500).
    // NO new close books — the drain alone must now finalize.
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("ETH/USDT:USDT")),
        lastTimestamp: closedAt,
        updatedAt: closedAt,
      }),
    );
    const resolved = await Effect.runPromise(
      repository.resolveDeferredBreakerNotifications(pool),
    );
    expect(resolved.map((n) => n.id)).toEqual(["ladder:drain-first-loss"]);
    expect(resolved[0]?.startOfDayCapital.toString()).toBe("1000");
    expect(resolved[0]?.anchorPending).toBe(false);
    expect(
      (
        await Effect.runPromise(
          repository.getAnchoredStartOfDayCapital?.(closedAt, pool),
        )
      )?.toString(),
    ).toBe("1000");
    db.close();
  });

  // Review 6312860851 #7: a deferred day whose member RESEEDED between
  // booking the deferred loss and anchor resolution must not combine
  // post-reseed cash (500 fresh) with the pre-reseed generation's -12
  // ledger PnL — that reconstructed the opening at 1012 instead of the
  // correct post-reseed 1000. Generation-aware derivation excludes the
  // superseded generation's PnL from the snapshot.
  it("does not reconstruct a deferred anchor from reseeded cash plus pre-reseed PnL", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const state = {
      ...freshLadderState(optsFor("BTC/USDT:USDT")),
      capital: money("488"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    const trade: LadderPaperTrade = {
      id: "drain-reseed-loss",
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money("500"),
      capitalAfter: money("488"),
      pnl: money("-12"),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: new Date("2026-08-21T00:00:00.000Z"),
      closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [trade],
        money("-12"),
        "ladder:drain-reseed-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    // Deferred (ETH unsettled). BTC then goes flat and RESEEDS to fresh
    // 500 under generation 1 — exactly what loadLadderState writes on a
    // flat config mismatch.
    const reseededAt = new Date("2026-08-21T01:00:00.000Z");
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("BTC/USDT:USDT")),
        capital: money("500"),
        peakCapital: money("500"),
        stateGeneration: 1,
        generationStartedAt: reseededAt.toISOString(),
        lastTimestamp: closedAt,
        updatedAt: reseededAt,
      }),
    );
    // ETH settles the day; the drain alone must now finalize at the
    // post-reseed opening 1000 (500 fresh + 500), NOT 1012.
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("ETH/USDT:USDT")),
        lastTimestamp: closedAt,
        updatedAt: closedAt,
      }),
    );
    const resolved = await Effect.runPromise(
      repository.resolveDeferredBreakerNotifications(pool),
    );
    expect(resolved.map((n) => n.id)).toEqual(["ladder:drain-reseed-loss"]);
    expect(resolved[0]?.startOfDayCapital.toString()).toBe("1000");
    expect(resolved[0]?.anchorPending).toBe(false);
    db.close();
  });

  // Review 6313160180 #9: deriving a PRE-RESEED day's opening after a
  // later reseed must retain the pre-reseed PnL that belongs to the
  // derivation interval. Day1 anchor resolves (snapshot), day2's
  // deferred loss then resolves on day3 AFTER the flat member
  // reseeded (generation 1): day2 opening = day1 anchor + day1 PnL
  // (-200), NOT the day1 anchor alone (generation-filtered away).
  it("retains pre-reseed day PnL when deriving a pre-reseed opening", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const mkTrade = (
      id: string,
      closedAt: Date,
      capitalBefore: string,
      capitalAfter: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(capitalAfter),
      pnl: money(pnl),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: closedAt,
      closedAt,
    });
    const day1 = new Date("2026-08-20T12:00:00.000Z");
    const day2 = new Date("2026-08-21T12:00:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(optsFor("BTC/USDT:USDT")),
          capital: money("300"),
          lastTimestamp: day1,
          updatedAt: day1,
        },
        [mkTrade("day1-loss", day1, "500", "300", "-200")],
        money("-200"),
        "ladder:day1-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(optsFor("BTC/USDT:USDT")),
          capital: money("283"),
          lastTimestamp: day2,
          updatedAt: day2,
        },
        [mkTrade("day2-loss", day2, "300", "283", "-17")],
        money("-17"),
        "ladder:day2-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    // Day3: BTC flat-reseeds to fresh capital under generation 1.
    const reseededAt = new Date("2026-08-23T01:00:00.000Z");
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("BTC/USDT:USDT")),
        capital: money("500"),
        peakCapital: money("500"),
        stateGeneration: 1,
        generationStartedAt: reseededAt.toISOString(),
        lastTimestamp: day2,
        updatedAt: reseededAt,
      }),
    );
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("ETH/USDT:USDT")),
        lastTimestamp: day2,
        updatedAt: day2,
      }),
    );
    const resolved = await Effect.runPromise(
      repository.resolveDeferredBreakerNotifications(pool),
    );
    const byId = new Map(resolved.map((n) => [n.id, n]));
    expect(byId.get("ladder:day1-loss")?.anchorPending).toBe(false);
    expect(byId.get("ladder:day2-loss")?.anchorPending).toBe(false);
    const day1Anchor = byId.get("ladder:day1-loss")!.startOfDayCapital;
    const day2Anchor = byId.get("ladder:day2-loss")!.startOfDayCapital;
    // Day2 opening carries the day1 loss even though the reseed (day3)
    // precedes resolution: both anchor dates precede the reseed.
    // Independent literals (review 6313499252 nitpick): a compensating
    // pair (1100/900) must not pass — day1 opens at the 1000 pool
    // capital and day2 at 1000 - 200 = 800.
    expect(day1Anchor.toString()).toBe("1000");
    expect(day2Anchor.toString()).toBe("800");
    db.close();
  });

  // Review 6313499252 #6: a trade BOOKED under a later generation
  // with a replayed pre-reseed closed_at must not enter the
  // historical derivation interval. Same shape as the #9 test above,
  // plus a generation-1 replay gain (+100, closed_at day1) booked
  // after the day-3 reseed: day2 still opens at 800, not 900.
  it("excludes later-generation replay trades from historical openings", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const optsFor = (symbol: string) => ({
      exchange: "bybit-futures",
      symbol,
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 500,
      trendFilterPeriod: 0,
      leverage: 1,
    });
    const mkTrade = (
      id: string,
      closedAt: Date,
      capitalBefore: string,
      capitalAfter: string,
      pnl: string,
    ): LadderPaperTrade => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long",
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("95"),
      capitalBefore: money(capitalBefore),
      capitalAfter: money(capitalAfter),
      pnl: money(pnl),
      pnlPct: money("-2.4"),
      exitReason: "stop",
      openedAt: closedAt,
      closedAt,
    });
    const day1 = new Date("2026-08-20T12:00:00.000Z");
    const day2 = new Date("2026-08-21T12:00:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(optsFor("BTC/USDT:USDT")),
          capital: money("300"),
          lastTimestamp: day1,
          updatedAt: day1,
        },
        [mkTrade("day1-loss", day1, "500", "300", "-200")],
        money("-200"),
        "ladder:day1-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(optsFor("BTC/USDT:USDT")),
          capital: money("283"),
          lastTimestamp: day2,
          updatedAt: day2,
        },
        [mkTrade("day2-loss", day2, "300", "283", "-17")],
        money("-17"),
        "ladder:day2-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    // Day3: BTC flat-reseeds to fresh capital under generation 1...
    const reseededAt = new Date("2026-08-23T01:00:00.000Z");
    const gen1State = {
      ...freshLadderState(optsFor("BTC/USDT:USDT")),
      capital: money("500"),
      peakCapital: money("500"),
      stateGeneration: 1,
      generationStartedAt: reseededAt.toISOString(),
      lastTimestamp: day2,
      updatedAt: reseededAt,
    };
    await Effect.runPromise(repository.saveLadderState(gen1State));
    // ...then a generation-1 replay books a +100 gain stamped day1.
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...gen1State,
          capital: money("600"),
          peakCapital: money("600"),
          updatedAt: reseededAt,
        },
        [mkTrade("day1-replay-gain", day1, "500", "600", "100")],
        money("100"),
        "ladder:day1-replay-gain",
        undefined,
        undefined,
        pool,
      ),
    );
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(optsFor("ETH/USDT:USDT")),
        lastTimestamp: day2,
        updatedAt: reseededAt,
      }),
    );
    const resolved = await Effect.runPromise(
      repository.resolveDeferredBreakerNotifications(pool),
    );
    const byId = new Map(resolved.map((n) => [n.id, n]));
    expect(byId.get("ladder:day1-loss")?.startOfDayCapital.toString()).toBe(
      "1000",
    );
    // The replay gain is excluded by BOOKING generation: day2 opens
    // at 1000 - 200 = 800 (not 900), so a -17 loss measures 2.125%.
    expect(byId.get("ladder:day2-loss")?.startOfDayCapital.toString()).toBe(
      "800",
    );
    db.close();
  });

  // Review 6313160180 #7: malformed per-account Flow pool keys are
  // REJECTED — never decoded as raw account names and never fallen
  // through to the whole Flow ledger. Well-formed encoded keys and
  // the exact bare "flow" aggregate keep working.
  it("rejects malformed flow pool keys instead of aggregating", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const malformed = "flow:%E0%A4%A:BTC/USDT:USDT";
    const pnl = await Effect.runPromise(
      repository.getTodayRealizedPnl(new Date(), malformed).pipe(Effect.result),
    );
    expect(pnl._tag).toBe("Failure");
    const count = await Effect.runPromise(
      repository.countTradesForDate(new Date(), malformed).pipe(Effect.result),
    );
    expect(count._tag).toBe("Failure");
    // Review 6313499252 #7: extra RAW ":" separators are rejected
    // before decode — "flow:bybit:futures:BTC/USDT:USDT" would
    // otherwise decode as exchange "bybit", symbol
    // "futures:BTC/USDT:USDT". Percent-encoded %3A keys stay valid
    // (asserted below via flowPoolKey) and bare "flow" aggregates.
    const rawColon = "flow:bybit:futures:BTC/USDT:USDT";
    const rawPnl = await Effect.runPromise(
      repository.getTodayRealizedPnl(new Date(), rawColon).pipe(Effect.result),
    );
    expect(rawPnl._tag).toBe("Failure");
    const rawCount = await Effect.runPromise(
      repository.countTradesForDate(new Date(), rawColon).pipe(Effect.result),
    );
    expect(rawCount._tag).toBe("Failure");
    const okPnl = await Effect.runPromise(
      repository.getTodayRealizedPnl(
        new Date(),
        flowPoolKey("bybit:futures", "BTC/USDT:USDT"),
      ),
    );
    expect(okPnl.toString()).toBe("0");
    const aggregate = await Effect.runPromise(
      repository.getTodayRealizedPnl(new Date(), "flow"),
    );
    expect(aggregate.toString()).toBe("0");
    db.close();
  });

  // Review 6313160180 #8: the ladder-state decoder accepts ONLY the
  // current exitOnlyCandles set — the obsolete single-marker field is
  // ignored entirely, while the set survives normalized (sorted,
  // deduplicated).
  it("decodes only the current exit-only candle set, ignoring the legacy marker", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 100,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    type LadderStateJsonForTest = ReturnType<typeof freshLadderState> & {
      exitOnlyUntil?: number;
    };
    const base = JSON.parse(
      JSON.stringify(freshLadderState(opts)),
    ) as LadderStateJsonForTest;
    const insertState = (extra: {
      exitOnlyUntil?: number;
      exitOnlyCandles?: readonly number[];
    }) => {
      db.query(
        `INSERT INTO ladder_paper_state (exchange, symbol, timeframe, state_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(exchange, symbol, timeframe) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      ).run(
        "bybit-futures",
        "BTC/USDT:USDT",
        "15m",
        JSON.stringify({ ...base, ...extra }),
        "2026-08-20T12:00:00.000Z",
      );
    };
    insertState({ exitOnlyUntil: 12345 });
    const legacyOnly = await Effect.runPromise(
      repository.getLadderState("bybit-futures", "BTC/USDT:USDT", "15m"),
    );
    expect(legacyOnly?.exitOnlyCandles).toBeUndefined();
    insertState({ exitOnlyCandles: [3000, 1000, 3000, 2000] });
    const withSet = await Effect.runPromise(
      repository.getLadderState("bybit-futures", "BTC/USDT:USDT", "15m"),
    );
    expect(withSet?.exitOnlyCandles).toEqual([1000, 2000, 3000]);
    db.close();
  });

  // Review 6311517190 #1/#6: the pool snapshot reads member cash and
  // booked PnL from ONE committed state — after a sibling books a −30
  // loss, capital (1470) and PnL (−30) move together and the opening
  // stays 1500 (a split read would report 1530 or 1470).
  it("reads pool cash and PnL from one consistent snapshot", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1500:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const members = [
      {
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("1000"),
      },
      {
        exchange: "bybit-futures",
        symbol: "ETH/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("500"),
      },
    ];
    const snapshot = () =>
      Effect.runPromise(
        repository.getLadderPoolSnapshot!(pool, members, "2026-08-21"),
      );
    const before = await snapshot();
    expect(before?.capital.toString()).toBe("1500");
    expect(before?.openingCapital.toString()).toBe("1500");
    // Sibling BTC books −30 today (state + ledger commit together).
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 1000,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("970"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [
          {
            id: "snapshot-sibling-loss",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("97"),
            capitalBefore: money("1000"),
            capitalAfter: money("970"),
            pnl: money("-30"),
            pnlPct: money("-3"),
            exitReason: "stop",
            openedAt: new Date("2026-08-21T00:00:00.000Z"),
            closedAt,
          },
        ],
        money("-30"),
        "ladder:snapshot-sibling-loss",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-21", money("1500")]]),
      ),
    );
    const after = await snapshot();
    expect(after?.capital.toString()).toBe("1470");
    expect(after?.pnlOnOrAfter.toString()).toBe("-30");
    expect(after?.openingCapital.toString()).toBe("1500");
    db.close();
  });

  // Review 6312080197 #8/#13: after a flat reseed to fresh capital
  // (generation bump), retained pre-reseed trades must NOT be added
  // to the reset balance — snapshot derivation is keyed to the
  // current state generation (checkpoint maintained at booking,
  // generation-bounded fallback), while pre-reseed gains still count
  // before any reseed.
  it("does not add pre-reseed PnL to a reseeded member's snapshot balance", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const members = [
      {
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("1000"),
      },
    ];
    const snapshot = (dateKey: string) =>
      Effect.runPromise(
        repository.getLadderPoolSnapshot!(pool, members, dateKey),
      );
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const state = {
      ...freshLadderState(opts),
      capital: money("1100"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [
          {
            id: "pre-reseed-gain",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("110"),
            capitalBefore: money("1000"),
            capitalAfter: money("1100"),
            pnl: money("100"),
            pnlPct: money("10"),
            exitReason: "target",
            openedAt: new Date("2026-08-21T00:00:00.000Z"),
            closedAt,
          },
        ],
        money("100"),
        "ladder:pre-reseed-gain",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    // No reseed yet: the gain counts (1100 capital, yesterday's open 1000).
    const before = await snapshot("2026-08-21");
    expect(before?.capital.toString()).toBe("1100");
    expect(before?.openingCapital.toString()).toBe("1000");
    // Flat reseed to fresh 1000 under generation 1 (what
    // loadLadderState writes on a config mismatch while flat).
    const reseededAt = new Date("2026-08-22T00:00:00.000Z");
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(opts),
        capital: money("1000"),
        peakCapital: money("1000"),
        stateGeneration: 1,
        generationStartedAt: reseededAt.toISOString(),
        updatedAt: reseededAt,
      }),
    );
    // Today (2026-08-22): neither capital nor opening may include
    // the retained +100 from before the reseed (the 1101 bug).
    const after = await snapshot("2026-08-22");
    expect(after?.capital.toString()).toBe("1000");
    expect(after?.pnlOnOrAfter.toString()).toBe("0");
    expect(after?.openingCapital.toString()).toBe("1000");
    db.close();
  });

  // Review 6312368739 #10: a first checkpoint created AFTER trades were
  // booked without one (upgraded member) must seed from the retained
  // ledger, not zero — +100 retained, then -10, checkpoints +90 and
  // snapshot capital is 1090 (not 990).
  it("seeds a first member checkpoint from retained ledger PnL", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const members = [
      {
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("1000"),
      },
    ];
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const mkTrade = (
      id: string,
      before: string,
      after: string,
      pnl: string,
      closedAt: Date,
    ) => ({
      id,
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      side: "long" as const,
      rungIndex: 1,
      entryPrice: money("100"),
      exitPrice: money("100"),
      capitalBefore: money(before),
      capitalAfter: money(after),
      pnl: money(pnl),
      pnlPct: money("0"),
      exitReason: "target" as const,
      openedAt: new Date(closedAt.getTime() - 900_000),
      closedAt,
    });
    const gainAt = new Date("2026-08-21T00:15:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money("1100"),
          lastTimestamp: gainAt,
          updatedAt: gainAt,
        },
        [mkTrade("retained-gain", "1000", "1100", "100", gainAt)],
        money("100"),
        "ladder:retained-gain",
        undefined,
        undefined,
        pool,
      ),
    );
    // Simulate the pre-checkpoint era: the checkpoint row vanishes.
    db.query("DELETE FROM ladder_member_pnl_checkpoint").run();
    const lossAt = new Date("2026-08-21T01:15:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money("1090"),
          lastTimestamp: lossAt,
          updatedAt: lossAt,
        },
        [mkTrade("post-upgrade-loss", "1100", "1090", "-10", lossAt)],
        money("-10"),
        "ladder:post-upgrade-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    const checkpoint = db
      .query(
        "SELECT pnl_decimal FROM ladder_member_pnl_checkpoint WHERE generation = 0",
      )
      .get() as { pnl_decimal: string };
    expect(checkpoint.pnl_decimal).toBe("90");
    const snap = await Effect.runPromise(
      repository.getLadderPoolSnapshot!(pool, members, "2026-08-21"),
    );
    expect(snap?.capital.toString()).toBe("1090");
    expect(snap?.openingCapital.toString()).toBe("1000");
    db.close();
  });

  // Review 6312368739 #11: a day anchor must not carry across a capital
  // reset — yesterday 1000 +100 gain, reseed today at 1000, first close
  // today (-21) anchors at 1000, so 21 measures 2.1% (not 1.91% of 1100).
  it("anchors the first post-reset close at the reset balance, not the carried-forward anchor", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const gainAt = new Date("2026-08-21T00:15:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money("1100"),
          lastTimestamp: gainAt,
          updatedAt: gainAt,
        },
        [
          {
            id: "yesterday-gain",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("110"),
            capitalBefore: money("1000"),
            capitalAfter: money("1100"),
            pnl: money("100"),
            pnlPct: money("10"),
            exitReason: "target",
            openedAt: new Date("2026-08-21T00:00:00.000Z"),
            closedAt: gainAt,
          },
        ],
        money("100"),
        "ladder:yesterday-gain",
        undefined,
        undefined,
        pool,
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    const reseededAt = new Date("2026-08-22T00:00:00.000Z");
    await Effect.runPromise(
      repository.saveLadderState({
        ...freshLadderState(opts),
        capital: money("1000"),
        peakCapital: money("1000"),
        stateGeneration: 1,
        generationStartedAt: reseededAt.toISOString(),
        updatedAt: reseededAt,
      }),
    );
    const lossAt = new Date("2026-08-22T00:15:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        {
          ...freshLadderState(opts),
          capital: money("979"),
          peakCapital: money("1000"),
          stateGeneration: 1,
          generationStartedAt: reseededAt.toISOString(),
          lastTimestamp: lossAt,
          updatedAt: lossAt,
        },
        [
          {
            id: "post-reset-loss",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("79"),
            capitalBefore: money("1000"),
            capitalAfter: money("979"),
            pnl: money("-21"),
            pnlPct: money("-2.1"),
            exitReason: "stop",
            openedAt: new Date("2026-08-22T00:00:00.000Z"),
            closedAt: lossAt,
          },
        ],
        money("-21"),
        "ladder:post-reset-loss",
        undefined,
        undefined,
        pool,
      ),
    );
    const anchored = await Effect.runPromise(
      repository.getAnchoredStartOfDayCapital!(lossAt, pool),
    );
    expect(anchored?.toString()).toBe("1000");
    const pending = await Effect.runPromise(
      repository.listPendingBreakerNotifications(pool),
    );
    const postReset = pending.find((n) => n.id === "ladder:post-reset-loss");
    expect(postReset?.startOfDayCapital.toString()).toBe("1000");
    db.close();
  });

  // Review 6312368739 #12: state-derived cash (no allocation, no
  // portfolio row) must agree with the explicit-allocation path when a
  // current-generation close's closed_at PREDATES generationStartedAt
  // (replayed candle): generation-tagged trades are the boundary both
  // sides share, so 1000 reseed + (-10) replay reports 990, not 980.
  it("counts a replayed pre-reseed-timestamp close once in state-derived cash", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
    const members = [
      {
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
      },
    ];
    const opts = {
      exchange: "bybit-futures",
      symbol: "BTC/USDT:USDT",
      timeframe: "15m",
      rungs: 2,
      gridStepPct: 1,
      gridMaxGrids: 5,
      gridPauseAfterLossBars: 0,
      feePct: 0.05,
      slippageBps: 0,
      initialCapital: 1000,
      trendFilterPeriod: 0,
      leverage: 1,
    };
    const reseededAt = new Date("2026-08-22T00:00:00.000Z");
    const gen1State = (capital: string, at: Date) => ({
      ...freshLadderState(opts),
      capital: money(capital),
      peakCapital: money("1000"),
      stateGeneration: 1,
      generationStartedAt: reseededAt.toISOString(),
      lastTimestamp: at,
      updatedAt: at,
    });
    await Effect.runPromise(
      repository.saveLadderState(gen1State("1000", reseededAt)),
    );
    const replayedAt = new Date("2026-08-21T23:45:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        gen1State("990", reseededAt),
        [
          {
            id: "replayed-close",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("90"),
            capitalBefore: money("1000"),
            capitalAfter: money("990"),
            pnl: money("-10"),
            pnlPct: money("-1"),
            exitReason: "stop",
            openedAt: new Date("2026-08-21T23:00:00.000Z"),
            closedAt: replayedAt,
          },
        ],
        money("-10"),
        "ladder:replayed-close",
        undefined,
        undefined,
        pool,
      ),
    );
    const snap21 = await Effect.runPromise(
      repository.getLadderPoolSnapshot!(pool, members, "2026-08-21"),
    );
    expect(snap21?.capital.toString()).toBe("990");
    expect(snap21?.openingCapital.toString()).toBe("1000");
    // Control: a normal post-reseed close behaves identically.
    const controlAt = new Date("2026-08-22T01:00:00.000Z");
    await Effect.runPromise(
      repository.recordLadderClose(
        gen1State("985", controlAt),
        [
          {
            id: "control-close",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("95"),
            capitalBefore: money("990"),
            capitalAfter: money("985"),
            pnl: money("-5"),
            pnlPct: money("-0.5"),
            exitReason: "stop",
            openedAt: new Date("2026-08-22T00:30:00.000Z"),
            closedAt: controlAt,
          },
        ],
        money("-5"),
        "ladder:control-close",
        undefined,
        undefined,
        pool,
      ),
    );
    const snap22 = await Effect.runPromise(
      repository.getLadderPoolSnapshot!(pool, members, "2026-08-22"),
    );
    expect(snap22?.capital.toString()).toBe("985");
    expect(snap22?.openingCapital.toString()).toBe("990");
    db.close();
  });

  // Review 6311806578 #1: cash and PnL must come from the SAME pool. A
  // BTC-only watchlist books a −100 loss on the shared BTC state
  // partition; the BTC+ETH watchlist's snapshot (capital AND opening)
  // must not move — its cash is its own allocations plus its own
  // pool's booked PnL, never the shared partition row.
  it("keeps a watchlist snapshot pool-exact when another watchlist shares a partition", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const poolB =
      "ladder-wl:ladder:bybit-futures:15m:1500:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const poolA = "ladder:bybit-futures:BTC/USDT:USDT:15m";
    const membersB = [
      {
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("1000"),
      },
      {
        exchange: "bybit-futures",
        symbol: "ETH/USDT:USDT",
        timeframe: "15m",
        fallbackCapital: money("500"),
      },
    ];
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const stateA = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 1000,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("900"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        stateA,
        [
          {
            id: "btc-only-loss",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("90"),
            capitalBefore: money("1000"),
            capitalAfter: money("900"),
            pnl: money("-100"),
            pnlPct: money("-10"),
            exitReason: "stop",
            openedAt: new Date("2026-08-21T00:00:00.000Z"),
            closedAt,
          },
        ],
        money("-100"),
        "ladder:btc-only-loss",
        undefined,
        undefined,
        poolA,
        new Map([["2026-08-21", money("1000")]]),
      ),
    );
    const snapshotB = await Effect.runPromise(
      repository.getLadderPoolSnapshot!(poolB, membersB, "2026-08-21"),
    );
    expect(snapshotB?.capital.toString()).toBe("1500");
    expect(snapshotB?.pnlOnOrAfter.toString()).toBe("0");
    expect(snapshotB?.openingCapital.toString()).toBe("1500");
    db.close();
  });

  // Review 6311517190 #7: pending-queue reads are pool-scoped — Grid's
  // list never sees a Ladder anchor-pending row (placeholder zero
  // capital), and one pool's scoped list holds only its own rows.
  it("scopes pending breaker queue reads by pool", async () => {
    const db = new Database(":memory:");
    const repository = new PaperTradingRepositorySQLite(db);
    await Effect.runPromise(repository.ensureTables());
    const pool =
      "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m,bybit-futures:ETH/USDT:USDT:15m";
    const closedAt = new Date("2026-08-21T00:15:00.000Z");
    const state = {
      ...freshLadderState({
        exchange: "bybit-futures",
        symbol: "BTC/USDT:USDT",
        timeframe: "15m",
        rungs: 2,
        gridStepPct: 1,
        gridMaxGrids: 5,
        gridPauseAfterLossBars: 0,
        feePct: 0.05,
        slippageBps: 0,
        initialCapital: 500,
        trendFilterPeriod: 0,
        leverage: 1,
      }),
      capital: money("488"),
      lastTimestamp: closedAt,
      updatedAt: closedAt,
    };
    await Effect.runPromise(
      repository.recordLadderClose(
        state,
        [
          {
            id: "scoped-deferred",
            exchange: "bybit-futures",
            symbol: "BTC/USDT:USDT",
            timeframe: "15m",
            side: "long",
            rungIndex: 1,
            entryPrice: money("100"),
            exitPrice: money("95"),
            capitalBefore: money("500"),
            capitalAfter: money("488"),
            pnl: money("-12"),
            pnlPct: money("-1.2"),
            exitReason: "stop",
            openedAt: new Date("2026-08-21T00:00:00.000Z"),
            closedAt,
          },
        ],
        money("-12"),
        "ladder:scoped-deferred",
        undefined,
        undefined,
        pool,
      ),
    );
    const gridQueue = await Effect.runPromise(
      repository.listPendingBreakerNotifications("grid"),
    );
    expect(gridQueue).toHaveLength(0);
    const ladderQueue = await Effect.runPromise(
      repository.listPendingBreakerNotifications(pool),
    );
    expect(ladderQueue.map((n) => n.id)).toEqual(["ladder:scoped-deferred"]);
    expect(ladderQueue[0]?.anchorPending).toBe(true);
    db.close();
  });
});
