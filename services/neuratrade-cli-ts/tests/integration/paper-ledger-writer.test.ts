import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import {
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../../src/market-data/gateway.js";
import type { Candle } from "../../src/market-data/types.js";
import {
  FuturesExchangeAdapter,
  type FuturesExchangeAdapterService,
} from "../../src/exchange/futures-adapter.js";
import {
  CircuitBreaker,
  type CircuitBreakerService,
} from "../../src/risk/circuit-breaker.js";
import { RiskGuard, type RiskGuardService } from "../../src/risk/guards.js";
import {
  KillSwitch,
  type KillSwitchService,
} from "../../src/risk/kill-switch.js";
import {
  buildGridCloseTrade,
  runGridPaperTradingIteration,
  type GridCloseTradeInput,
  type GridPaperTradingOptions,
} from "../../src/paper-trading/grid-engine.js";
import {
  GRID_LEDGER_WRITER_BUSY,
  PaperTradingRepository,
  PaperTradingRepositoryError,
  PaperTradingRepositorySQLite,
} from "../../src/paper-trading/repository.js";
import type { GridPaperState } from "../../src/paper-trading/types.js";
import { money } from "../../src/utils/money.js";

const exchange = "bitget-futures";
const symbol = "BTC/USDT:USDT";
const timeframe = "15m";
const openedAt = new Date("2026-08-01T00:00:00.000Z");
const closedAt = new Date("2026-08-01T00:15:00.000Z");

const options: GridPaperTradingOptions = {
  exchange,
  symbol,
  timeframe,
  gridStepPct: 1,
  gridMaxGrids: 1,
  gridPauseAfterLossBars: 0,
  feePct: 0.02,
  slippageBps: 1,
  trendFilterPeriod: 1,
  initialCapital: 1000,
  maxPositionPct: 100,
  maxDrawdownPct: 100,
  leverage: 1,
  productType: "USDT-FUTURES",
  marginMode: "isolated",
};

function openGridState(): GridPaperState {
  return {
    exchange,
    symbol,
    timeframe,
    initialCapital: 1000,
    capital: money(1000),
    peakCapital: money(1000),
    paused: 0,
    side: "long",
    entryPrice: money(100),
    gridStepPct: 1,
    gridMaxGrids: 1,
    gridPauseAfterLossBars: 0,
    feePct: 0.02,
    slippageBps: 1,
    trendFilterPeriod: 1,
    maxPositionPct: 100,
    maxDrawdownPct: 100,
    leverage: 1,
    killed: false,
    entryOpenedAt: openedAt,
    entryFilledQty: money(10),
    entryFee: money(0),
    entryFillSource: "simulated",
    lastTimestamp: openedAt,
    updatedAt: openedAt,
  };
}

function closeInput(): GridCloseTradeInput {
  return {
    generation: 0,
    options,
    state: openGridState(),
    side: "long",
    entryPrice: money(100),
    exitPrice: money(101),
    exitReason: "target",
    stateCapital: money(1000),
    peakCapital: money(1000),
    maxPositionPct: 100,
    leverage: 1,
    openedAt,
    closedAt,
    entryEvidence: null,
    exitFill: null,
    fee: 0.0004,
    stopFee: 0.0004,
    fundingCost: money(0),
  };
}

function flatState(
  capital: GridPaperState["capital"],
  peakCapital: GridPaperState["peakCapital"],
): GridPaperState {
  return {
    ...openGridState(),
    side: null,
    entryPrice: money(0),
    capital,
    peakCapital,
    entryOpenedAt: undefined,
    lastTimestamp: closedAt,
    updatedAt: closedAt,
  };
}

function candles(): Candle[] {
  return [
    {
      exchange,
      symbol,
      timeframe,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 10,
      timestamp: openedAt,
    },
    {
      exchange,
      symbol,
      timeframe,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      volume: 10,
      timestamp: closedAt,
    },
  ];
}

function gateway(): MarketDataGatewayService {
  return {
    fetchTick: () => Effect.fail({ reason: "not used" } as never),
    fetchOHLCV: () => Effect.succeed(candles()),
    fetchOrderBook: () =>
      Effect.succeed({
        exchange,
        symbol,
        bids: [],
        asks: [],
        timestamp: closedAt,
      }),
    fetchSymbols: () => Effect.fail({ reason: "not used" } as never),
    fetchDemoSymbols: () => Effect.fail({ reason: "not used" } as never),
    fetch24hrVolumes: () => Effect.succeed({}),
    fetchFundingRates: () => Effect.succeed([]),
  };
}

function adapter(): FuturesExchangeAdapterService {
  return {
    placeOrder: () => Effect.fail({ reason: "not used" } as never),
    closePosition: () => Effect.succeed(null),
    getPosition: () => Effect.succeed(null),
    getBalance: () =>
      Effect.succeed({
        marginCoin: "USDT",
        available: money(1000),
        locked: money(0),
        equity: money(1000),
        usdtEquity: money(1000),
      }),
    setLeverage: () => Effect.void,
    setMarginMode: () => Effect.void,
    setPositionMode: () => Effect.void,
  };
}

const riskGuard: RiskGuardService = {
  check: () => Effect.void,
};

const killSwitch: KillSwitchService = {
  isEngaged: () => Effect.succeed(false),
  getReason: () => Effect.succeed(""),
  engage: () => Effect.void,
  disengage: () => Effect.void,
};

const circuitBreaker: CircuitBreakerService = {
  isOpen: () => Effect.succeed(false),
  getReason: () => Effect.succeed(""),
  currentDailyLossPct: () => Effect.succeed(0),
  recordTradeResult: () => Effect.void,
  reset: () => Effect.void,
};

const serviceLayers = Layer.mergeAll(
  Layer.succeed(MarketDataGateway, gateway()),
  Layer.succeed(FuturesExchangeAdapter, adapter()),
  Layer.succeed(RiskGuard, riskGuard),
  Layer.succeed(KillSwitch, killSwitch),
  Layer.succeed(CircuitBreaker, circuitBreaker),
);

describe("paper ledger writer integration", () => {
  it("refuses a second writer and dedupes the deterministic crash-restart replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neura-paper-ledger-writer-"));
    const dbPath = join(dir, "paper-ledger.sqlite");
    const dbs: Database[] = [];
    const openDb = (create = false) => {
      const db = new Database(dbPath, create ? { create: true } : undefined);
      dbs.push(db);
      return db;
    };
    try {
      const writerA = new PaperTradingRepositorySQLite(openDb(true), {
        writerLeaseMs: 150,
      });
      await Effect.runPromise(writerA.ensureTables());

      const runAs = (repo: PaperTradingRepositorySQLite) =>
        runGridPaperTradingIteration(options).pipe(
          Effect.provideService(PaperTradingRepository, repo),
          Effect.provide(serviceLayers),
        );

      await Effect.runPromise(runAs(writerA));

      // Another connection in the same OS process shares the process fence;
      // the fence is between processes, not between repository objects.
      const sameProcessWriter = new PaperTradingRepositorySQLite(openDb(), {
        writerLeaseMs: 150,
      });
      await Effect.runPromise(sameProcessWriter.ensureTables());
      await Effect.runPromise(
        sameProcessWriter.acquireGridLedgerWriter(exchange, symbol, timeframe),
      );

      const writerB = new PaperTradingRepositorySQLite(openDb(), {
        writerLeaseMs: 150,
        writerToken: "writer-b",
      });
      await Effect.runPromise(writerB.ensureTables());
      const directFence = await Effect.runPromise(
        writerB
          .acquireGridLedgerWriter(exchange, symbol, timeframe)
          .pipe(Effect.result),
      );
      expect(directFence._tag).toBe("Failure");
      if (directFence._tag === "Failure") {
        if (!(directFence.failure instanceof PaperTradingRepositoryError)) {
          throw new Error(
            `expected writer fence failure, got ${String(directFence.failure)}`,
          );
        }
        expect(directFence.failure.code).toBe(GRID_LEDGER_WRITER_BUSY);
      }
      const secondWriter = await Effect.runPromise(runAs(writerB));
      expect(secondWriter.action).toBe("hold");
      expect(secondWriter.note).toContain("grid ledger writer busy");

      const input = closeInput();
      const firstClose = buildGridCloseTrade(input);
      const contendedStateSave = await Effect.runPromise(
        writerB
          .saveGridState(
            flatState(firstClose.capitalAfter, firstClose.peakCapital),
          )
          .pipe(Effect.result),
      );
      expect(contendedStateSave._tag).toBe("Failure");
      if (contendedStateSave._tag === "Failure") {
        expect(contendedStateSave.failure).toBeInstanceOf(
          PaperTradingRepositoryError,
        );
        expect(contendedStateSave.failure.code).toBe(GRID_LEDGER_WRITER_BUSY);
      }
      const contendedBooking = await Effect.runPromise(
        writerB
          .recordGridExit(
            firstClose.trade,
            flatState(firstClose.capitalAfter, firstClose.peakCapital),
          )
          .pipe(Effect.result),
      );
      expect(contendedBooking._tag).toBe("Failure");
      if (contendedBooking._tag === "Failure") {
        expect(contendedBooking.failure).toBeInstanceOf(
          PaperTradingRepositoryError,
        );
        expect(contendedBooking.failure.code).toBe(GRID_LEDGER_WRITER_BUSY);
      }
      const firstBooking = await Effect.runPromise(
        writerA.recordGridExit(
          firstClose.trade,
          flatState(firstClose.capitalAfter, firstClose.peakCapital),
        ),
      );
      expect(firstBooking.outcome).toBe("booked");

      // A crash does not remove the lease row. Closing the connection leaves it
      // behind; after the lease expires a replacement process may take ownership.
      for (const db of dbs.splice(0)) db.close();
      await Bun.sleep(190);

      const restarted = new PaperTradingRepositorySQLite(openDb(), {
        writerLeaseMs: 150,
        writerToken: "writer-restart",
      });
      await Effect.runPromise(restarted.ensureTables());
      await Effect.runPromise(
        restarted.acquireGridLedgerWriter(exchange, symbol, timeframe),
      );

      const replayedClose = buildGridCloseTrade(input);
      expect(replayedClose.trade.id).toBe(firstClose.trade.id);
      expect(replayedClose.trade.closedAt.toISOString()).toBe(
        closedAt.toISOString(),
      );
      const replayBooking = await Effect.runPromise(
        restarted.recordGridExit(
          replayedClose.trade,
          flatState(replayedClose.capitalAfter, replayedClose.peakCapital),
        ),
      );
      expect(replayBooking.outcome).toBe("already_booked");

      const trades = await Effect.runPromise(
        restarted.listRecentGridTrades(exchange, symbol, timeframe, 10),
      );
      expect(trades).toHaveLength(1);
      expect(trades[0]?.id).toBe(firstClose.trade.id);
      const rowCount = dbs[0]
        ?.query("SELECT COUNT(*) AS n FROM grid_paper_trades")
        .get() as { n: number } | null;
      expect(rowCount?.n).toBe(1);
      const notificationCount = dbs[0]
        ?.query("SELECT COUNT(*) AS n FROM breaker_notifications_pending")
        .get() as { n: number } | null;
      expect(notificationCount?.n).toBe(1);
    } finally {
      for (const db of dbs) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("books a full entry recovery row over its write-ahead intent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neura-paper-ledger-entry-"));
    const dbPath = join(dir, "paper-ledger.sqlite");
    const dbs: Database[] = [];
    const openDb = (create = false) => {
      const db = new Database(dbPath, create ? { create: true } : undefined);
      dbs.push(db);
      return db;
    };
    try {
      const writer = new PaperTradingRepositorySQLite(openDb(true), {
        writerLeaseMs: 60_000,
        writerToken: "writer-entry",
      });
      await Effect.runPromise(writer.ensureTables());
      const flat = {
        ...openGridState(),
        side: null,
        entryPrice: money(0),
        lastTimestamp: openedAt,
        updatedAt: openedAt,
      };
      await Effect.runPromise(writer.saveGridState(flat));
      const flatJson = {
        exchange,
        symbol,
        timeframe,
        initialCapital: 1000,
        capital: "1000",
        peakCapital: "1000",
        paused: 0,
        side: null,
        entryPrice: "0",
        gridStepPct: 1,
        gridMaxGrids: 1,
        gridPauseAfterLossBars: 0,
        feePct: 0.02,
        slippageBps: 1,
        trendFilterPeriod: 1,
        maxPositionPct: 100,
        maxDrawdownPct: 100,
        leverage: 1,
        killed: false,
        lastTimestamp: openedAt.toISOString(),
        updatedAt: openedAt.toISOString(),
      };
      const openedJson = {
        ...flatJson,
        side: "long",
        entryPrice: "100",
        entryOrderId: "ord-1",
        entryClientOid: "grid-e-oid-x",
        entryFilledQty: "1",
        entryFee: "0.5",
        entryFillSource: "live",
        entryOpenedAt: openedAt.toISOString(),
        candidateLockAt: openedAt.toISOString(),
        datasetCutoffAt: openedAt.toISOString(),
      };
      const clientOid = "grid-e-oid-x";
      await Effect.runPromise(
        writer.saveConfirmedCloseRecovery({
          id: `grid-entry-intent:${clientOid}`,
          engine: "grid-entry",
          exchange,
          symbol,
          payload: JSON.stringify({
            kind: "grid-entry-intent",
            clientOid,
            state: flatJson,
          }),
          createdAt: "2026-08-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        writer.saveConfirmedCloseRecovery({
          id: `grid-entry-recovery:${clientOid}`,
          engine: "grid-entry",
          exchange,
          symbol,
          payload: JSON.stringify({
            kind: "grid-entry-recovery",
            clientOid,
            state: openedJson,
          }),
          createdAt: "2026-08-01T00:00:01.000Z",
        }),
      );

      const quietGateway: MarketDataGatewayService = {
        ...gateway(),
        fetchOHLCV: () =>
          Effect.succeed([
            {
              exchange,
              symbol,
              timeframe,
              open: 100,
              high: 100.4,
              low: 99.6,
              close: 100,
              volume: 10,
              timestamp: openedAt,
            },
            {
              exchange,
              symbol,
              timeframe,
              open: 100,
              high: 100.4,
              low: 99.6,
              close: 100,
              volume: 10,
              timestamp: closedAt,
            },
          ]),
      };
      // The venue still holds the position, so an intent-first replay would
      // adopt it as "adopted"/zero-fee and then wedge on the conflict guard.
      const openPositionAdapter: FuturesExchangeAdapterService = {
        ...adapter(),
        getPosition: () =>
          Effect.succeed({
            symbol,
            side: "long" as const,
            productType: "USDT-FUTURES" as const,
            marginMode: "isolated" as const,
            leverage: 1,
            quantity: money(1),
            available: money(1),
            entryPrice: money(100),
            marginCoin: "USDT",
          }),
      };
      const layers = Layer.mergeAll(
        Layer.succeed(MarketDataGateway, quietGateway),
        Layer.succeed(FuturesExchangeAdapter, openPositionAdapter),
        Layer.succeed(RiskGuard, riskGuard),
        Layer.succeed(KillSwitch, killSwitch),
        Layer.succeed(CircuitBreaker, circuitBreaker),
      );
      await Effect.runPromise(
        runGridPaperTradingIteration(options).pipe(
          Effect.provideService(PaperTradingRepository, writer),
          Effect.provide(layers),
        ),
      );
      const state = await Effect.runPromise(
        writer.getGridState(exchange, symbol, timeframe),
      );
      expect(state?.side).toBe("long");
      expect(state?.entryOrderId).toBe("ord-1");
      expect(state?.entryFee?.toString()).toBe("0.5");
      const leftovers = dbs[0]
        ?.query("SELECT COUNT(*) AS n FROM confirmed_close_recovery")
        .get() as { n: number } | null;
      expect(leftovers?.n).toBe(0);
    } finally {
      for (const db of dbs) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes over a dead owner's lease, namespaces reset generations, and replays entry journals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neura-paper-ledger-recovery-"));
    const dbPath = join(dir, "paper-ledger.sqlite");
    const dbs: Database[] = [];
    const openDb = (create = false) => {
      const db = new Database(dbPath, create ? { create: true } : undefined);
      dbs.push(db);
      return db;
    };
    try {
      const writer = new PaperTradingRepositorySQLite(openDb(true), {
        writerLeaseMs: 60_000,
        writerToken: "writer-live",
      });
      await Effect.runPromise(writer.ensureTables());

      // A lease owned by a process that no longer exists must not block a
      // restarted writer for the rest of its lease.
      openDb()
        .query(
          `INSERT INTO paper_ledger_writers
           (ledger_key, owner_token, owner_pid, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          `grid:${encodeURIComponent(exchange)}:${encodeURIComponent(symbol)}:${encodeURIComponent(timeframe)}`,
          "dead-writer",
          999_999,
          Date.now() + 60_000,
          new Date().toISOString(),
        );
      await Effect.runPromise(
        writer.acquireGridLedgerWriter(exchange, symbol, timeframe),
      );

      // Reset keeps trade history, so it advances the close-id generation.
      expect(
        await Effect.runPromise(
          writer.getGridLedgerGeneration(exchange, symbol, timeframe),
        ),
      ).toBe(0);
      await Effect.runPromise(
        writer.resetGridState(exchange, symbol, timeframe),
      );
      expect(
        await Effect.runPromise(
          writer.getGridLedgerGeneration(exchange, symbol, timeframe),
        ),
      ).toBe(1);
      const gen0 = buildGridCloseTrade(closeInput()).trade.id;
      const gen1 = buildGridCloseTrade({
        ...closeInput(),
        generation: 1,
      }).trade.id;
      expect(gen0).not.toBe(gen1);

      // A same-id trade write with a DIVERGENT payload must fail instead of
      // being dropped silently by ON CONFLICT DO NOTHING.
      const trade = buildGridCloseTrade(closeInput()).trade;
      await Effect.runPromise(writer.recordGridTrade(trade));
      await Effect.runPromise(writer.recordGridTrade(trade));
      const divergent = await Effect.runPromise(
        writer
          .recordGridTrade({ ...trade, exitPrice: money("123.456") })
          .pipe(Effect.result),
      );
      expect(divergent._tag).toBe("Failure");

      // Recovery rows are insert-if-absent with an identical-payload guard.
      const payload = JSON.stringify({ kind: "entry-intent" });
      const recovery = {
        id: "grid-entry-intent:oid-1",
        engine: "grid-entry",
        exchange,
        symbol,
        payload,
        createdAt: new Date().toISOString(),
      };
      await Effect.runPromise(writer.saveConfirmedCloseRecovery(recovery));
      await Effect.runPromise(writer.saveConfirmedCloseRecovery(recovery));
      const divergentRecovery = await Effect.runPromise(
        writer
          .saveConfirmedCloseRecovery({
            ...recovery,
            payload: JSON.stringify({ kind: "different" }),
          })
          .pipe(Effect.result),
      );
      expect(divergentRecovery._tag).toBe("Failure");
      await Effect.runPromise(
        writer.deleteConfirmedCloseRecovery("grid-entry-intent:oid-1"),
      );
    } finally {
      for (const db of dbs) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
