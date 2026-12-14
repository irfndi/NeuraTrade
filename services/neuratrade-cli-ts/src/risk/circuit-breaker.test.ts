import { describe, expect, it, setSystemTime } from "bun:test";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { money } from "../utils/money.js";
import {
  CircuitBreakerError,
  makeCircuitBreakerService,
  migrateCircuitBreakerSchema,
} from "./circuit-breaker.js";

function freshDb() {
  return new Database(":memory:");
}

describe("CircuitBreakerService", () => {
  it("starts closed with zero daily loss", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    const open = await Effect.runPromise(cb.isOpen());
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(open).toBe(false);
    expect(loss).toBe(0);
  });

  it("stays closed below threshold", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-1.5, 100));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(false);
  });

  it("opens at threshold", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-2, 100));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });

  // PR #490 re-review finding 5: a notification committed before midnight
  // but drained after must land on its ORIGINAL day. Yesterday's -2% halts
  // yesterday only; today's breaker stays closed at 0%.
  it("applies a replayed notification to its original UTC day, not today", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await Effect.runPromise(
      cb.recordTradeResult(-20, 1000, "yesterday-loss", yesterday),
    );
    expect(await Effect.runPromise(cb.isOpen())).toBe(false);
    expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(0);
    const row = db
      .query("SELECT daily_pnl, open FROM risk_circuit_breaker WHERE date = ?")
      .get(yesterday) as { daily_pnl: number; open: number } | null;
    expect(row?.open).toBe(1);
    expect(row?.daily_pnl).toBe(-2);
    // Replay is still idempotent against the original day.
    await Effect.runPromise(
      cb.recordTradeResult(-20, 1000, "yesterday-loss", yesterday),
    );
    const rowAfter = db
      .query("SELECT daily_pnl FROM risk_circuit_breaker WHERE date = ?")
      .get(yesterday) as { daily_pnl: number } | null;
    expect(rowAfter?.daily_pnl).toBe(-2);
  });

  it("yesterday's profit does not offset today's losses", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await Effect.runPromise(
      cb.recordTradeResult(30, 1000, "yesterday-profit", yesterday),
    );
    await Effect.runPromise(cb.recordTradeResult(-15, 1000));
    expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(1.5);
    expect(await Effect.runPromise(cb.isOpen())).toBe(false);
  });

  it("nonpositive-capital halt applies to the notification's original day", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await Effect.runPromise(
      cb.recordTradeResult(-5, 0, "yesterday-zero-cap", yesterday),
    );
    expect(await Effect.runPromise(cb.isOpen())).toBe(false);
    const row = db
      .query("SELECT open FROM risk_circuit_breaker WHERE date = ?")
      .get(yesterday) as { open: number } | null;
    expect(row?.open).toBe(1);
  });

  it("opens above threshold", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-5, 100));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });

  it("tracks cumulative daily PnL", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-0.5, 100));
    await Effect.runPromise(cb.recordTradeResult(-0.5, 100));
    await Effect.runPromise(cb.recordTradeResult(-0.5, 100));
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(loss).toBe(1.5);
  });

  // PR #490 finding 1: a committed exit's breaker notification is replayed
  // idempotently by id. The same notification applied twice must count
  // once, and a replayed loss landing exactly on the limit must trip.
  it("applies a notification id at most once and trips at exactly the limit", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    // Loss of 20 on a 1000 baseline = exactly 2%: the old split-commit path
    // lost this halt when the breaker write failed after the exit commit.
    await Effect.runPromise(cb.recordTradeResult(-20, 1000, "grid-trade-1"));
    expect(await Effect.runPromise(cb.isOpen())).toBe(true);
    expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(2);
    // Replay (crash after apply, before pending-row deletion): no double
    // count, so the accumulated loss stays exactly 2%, not 4%.
    await Effect.runPromise(cb.recordTradeResult(-20, 1000, "grid-trade-1"));
    expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(2);
  });

  it("opens when cumulative losses hit threshold", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-1, 100));
    await Effect.runPromise(cb.recordTradeResult(-1, 100));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });

  it("reset clears the latch but keeps today's accumulated loss", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-3, 100));
    await Effect.runPromise(cb.reset({ authorized: true }));
    const open = await Effect.runPromise(cb.isOpen());
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(open).toBe(false);
    // The daily loss budget is not handed back: the same 3% stays consumed.
    expect(loss).toBe(3);
  });

  it("reset archives the halt and re-opens on the very next trade", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-3, 100));
    await Effect.runPromise(
      cb.reset({ authorized: true, by: "operator@test" }),
    );
    const archived = db
      .query(
        "SELECT date, daily_pnl, was_open, reason, cleared_by FROM risk_circuit_breaker_resets",
      )
      .all() as Array<{
      date: string;
      daily_pnl: number;
      was_open: number;
      reason: string;
      cleared_by: string;
    }>;
    expect(archived).toHaveLength(1);
    expect(archived[0]?.daily_pnl).toBe(-3);
    expect(archived[0]?.was_open).toBe(1);
    expect(archived[0]?.reason).toContain("threshold");
    expect(archived[0]?.cleared_by).toBe("operator@test");
    // Still over the limit for the day, so the next result re-opens it.
    await Effect.runPromise(cb.recordTradeResult(-0.01, 100));
    expect(await Effect.runPromise(cb.isOpen())).toBe(true);
  });

  it("refuses to clear an open breaker without authorization", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-3, 100));
    const outcome = await Effect.runPromise(cb.reset()).then(
      (value) => ({ tag: "Right" as const, value }),
      (error) => ({ tag: "Left" as const, error }),
    );
    expect(outcome.tag).toBe("Left");
    expect(await Effect.runPromise(cb.isOpen())).toBe(true);
    const archived = db
      .query("SELECT COUNT(*) AS n FROM risk_circuit_breaker_resets")
      .get() as { n: number };
    expect(archived.n).toBe(0);
  });

  it("fails closed when today's row vanishes after a recorded loss", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-3, 100));
    db.query("DELETE FROM risk_circuit_breaker").run();
    const outcome = await Effect.runPromise(cb.isOpen()).then(
      (value) => ({ tag: "Right" as const, value }),
      (error) => ({ tag: "Left" as const, error }),
    );
    expect(outcome.tag).toBe("Left");
  });

  it("new day starts fresh (previous day data ignored)", async () => {
    const db = freshDb();
    const yesterday = new Date(Date.now() - 86400000)
      .toISOString()
      .slice(0, 10);
    db.exec(
      `CREATE TABLE IF NOT EXISTS risk_circuit_breaker (
        date TEXT PRIMARY KEY,
        daily_pnl REAL NOT NULL DEFAULT 0,
        open BOOLEAN NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        updated_at DATETIME NOT NULL
      )`,
    );
    db.query(
      `INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at)
       VALUES (?, -5, 1, 'yesterday', datetime('now'))`,
    ).run(yesterday);
    db.close();

    const db2 = new Database(":memory:");
    const cb = makeCircuitBreakerService(db2, 2);
    const open = await Effect.runPromise(cb.isOpen());
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(open).toBe(false);
    expect(loss).toBe(0);
  });

  it("state survives reload on same db", async () => {
    const db = freshDb();
    const cb1 = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb1.recordTradeResult(-3, 100));
    const cb2 = makeCircuitBreakerService(db, 2);
    const open = await Effect.runPromise(cb2.isOpen());
    expect(open).toBe(true);
  });

  it("wins recover daily PnL", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-1.5, 100));
    await Effect.runPromise(cb.recordTradeResult(0.5, 100));
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(loss).toBe(1);
  });

  it("opens the breaker when start-of-day capital is zero (fail closed)", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-5, 0));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });

  it("opens the breaker when start-of-day capital is negative (fail closed)", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(3, -100));
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });

  it("zero-capital breach preserves the accumulated daily PnL", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-1, 100));
    await Effect.runPromise(cb.recordTradeResult(-1, 100));
    await Effect.runPromise(cb.recordTradeResult(0, 0)); // invalid capital
    const loss = await Effect.runPromise(cb.currentDailyLossPct());
    expect(loss).toBe(2);
  });

  // Sequential exact accumulation: float REAL summed
  // 0.29+0.29+0.29+1.13 to 1.9999999999999998 and missed the trip.
  it("trips exactly at the limit across sequential closes", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    for (const pnl of [-0.29, -0.29, -0.29]) {
      await Effect.runPromise(cb.recordTradeResult(pnl, 100));
    }
    expect(await Effect.runPromise(cb.isOpen())).toBe(false);
    await Effect.runPromise(cb.recordTradeResult(-1.13, 100));
    expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(2);
    expect(await Effect.runPromise(cb.isOpen())).toBe(true);
  });

  it("treats a zero limit as: clean passes, any negative loss trips", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 0);
    await Effect.runPromise(cb.recordTradeResult(0, 100));
    expect(await Effect.runPromise(cb.isOpen())).toBe(false);
    await Effect.runPromise(cb.recordTradeResult(-0.01, 100));
    expect(await Effect.runPromise(cb.isOpen())).toBe(true);
  });

  // Review 6310298142 #7: the latch is scoped to the pool that booked
  // the loss. A 2% trip under watchlist pool A must not halt disjoint
  // pool B (or the legacy unscoped pool) in the same SQLite file.
  it("scopes the latch and daily loss to the booking pool", async () => {
    // Pin the UTC clock for construction + write + reads (review
    // 6310696230): a midnight crossing between the write and isOpen
    // would land the write on the previous day and flake the test.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(
        cb.recordTradeResult(-12, 500, "pool-a-loss", undefined, "ladder-wl:A"),
      );
      expect(await Effect.runPromise(cb.isOpen("ladder-wl:A"))).toBe(true);
      expect(await Effect.runPromise(cb.isOpen("ladder-wl:B"))).toBe(false);
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      expect(
        await Effect.runPromise(cb.currentDailyLossPct("ladder-wl:A")),
      ).toBeCloseTo(2.4, 10);
      expect(
        await Effect.runPromise(cb.currentDailyLossPct("ladder-wl:B")),
      ).toBe(0);
      expect(await Effect.runPromise(cb.getReason("ladder-wl:A"))).toContain(
        "Daily loss",
      );
      expect(await Effect.runPromise(cb.getReason("ladder-wl:B"))).toBe("");
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6310696230: an authorized reset must be able to clear a
  // SCOPED latch (grid/ladder), retaining that pool's accumulated PnL;
  // the legacy unscoped reset keeps working for legacy callers.
  it("resets a scoped pool latch when authorized, retaining its PnL", async () => {
    // Pin the UTC clock (review 6311103299): a midnight crossing between
    // the scoped loss and isOpen would land reads on the next day.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(
        cb.recordTradeResult(-12, 500, "grid-loss", undefined, "grid"),
      );
      expect(await Effect.runPromise(cb.isOpen("grid"))).toBe(true);
      // Unauthorized scoped reset still refuses.
      await expect(
        Effect.runPromise(cb.reset({ pool: "grid" })),
      ).rejects.toBeInstanceOf(CircuitBreakerError);
      expect(await Effect.runPromise(cb.isOpen("grid"))).toBe(true);
      await Effect.runPromise(
        cb.reset({ authorized: true, pool: "grid", by: "ops-test" }),
      );
      expect(await Effect.runPromise(cb.isOpen("grid"))).toBe(false);
      expect(
        await Effect.runPromise(cb.currentDailyLossPct("grid")),
      ).toBeCloseTo(2.4, 10);
      const audits = db
        .query(
          "SELECT pool, cleared_by FROM risk_circuit_breaker_resets WHERE pool = 'grid'",
        )
        .all() as Array<{ pool: string; cleared_by: string }>;
      expect(audits).toHaveLength(1);
      expect(audits[0]?.cleared_by).toBe("ops-test");
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6310696230 (two-connection migration race): after the first
  // connection migrates an old date-only file and opens a scoped grid
  // trip, a second connection's migration must re-check the schema
  // under the lock, observe `pool`, and skip the swap — a stale swap
  // would copy rows into '' and mask the scoped grid row. Also pins
  // the legacy carry-over: pre-upgrade rows (the shared latch every
  // engine read) land in BOTH '' and "grid".
  it("second-connection migration preserves scoped rows and legacy latch", async () => {
    // Pin the UTC clock (review 6311103299): the legacy row is written
    // for "today"; a midnight crossing before isOpen would correctly
    // report the new day closed and flake the carry-over assertions.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "cb-migration-race-"));
    try {
      const path = join(dir, "test.db");
      const conn1 = new Database(path);
      conn1.exec(`
      CREATE TABLE risk_circuit_breaker (
        date TEXT NOT NULL PRIMARY KEY,
        daily_pnl REAL NOT NULL DEFAULT 0,
        open BOOLEAN NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        updated_at DATETIME NOT NULL
      );
    `);
      const today = new Date().toISOString().slice(0, 10);
      conn1
        .query(
          "INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at) VALUES (?, -1, 1, 'legacy trip', datetime('now'))",
        )
        .run(today);
      migrateCircuitBreakerSchema(conn1);
      const cb1 = makeCircuitBreakerService(conn1, 2);
      // Legacy open latch carried into both buckets by the swap.
      expect(await Effect.runPromise(cb1.isOpen())).toBe(true);
      expect(await Effect.runPromise(cb1.isOpen("grid"))).toBe(true);
      // Second connection migrates AFTER a fresh scoped grid loss lands.
      await Effect.runPromise(
        cb1.recordTradeResult(-12, 500, "grid-scoped-loss", undefined, "grid"),
      );
      const conn2 = new Database(path);
      migrateCircuitBreakerSchema(conn2);
      const cb2 = makeCircuitBreakerService(conn2, 2);
      expect(await Effect.runPromise(cb2.isOpen("grid"))).toBe(true);
      expect(
        await Effect.runPromise(cb2.currentDailyLossPct("grid")),
      ).toBeGreaterThanOrEqual(2);
      conn2.close();
      conn1.close();
    } finally {
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays open after a loss-then-profit recovery (latch semantics)", async () => {
    const db = freshDb();
    const cb = makeCircuitBreakerService(db, 2);
    await Effect.runPromise(cb.recordTradeResult(-3, 100));
    await Effect.runPromise(cb.recordTradeResult(2, 100)); // recovers above threshold
    const open = await Effect.runPromise(cb.isOpen());
    expect(open).toBe(true);
  });
  // Review 6311103299 #7: a same-day upgrade must keep halting Ladder
  // pools. The legacy date-only latch is copied to '' (and grid) by the
  // migration but cannot be copied to ladder pools minted later, so
  // ladder reads fall back to today's legacy '' row — and never carry
  // the halt into the next UTC day.
  it("carries a legacy open latch to ladder pools on the upgrade day only", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      db.exec(`
        CREATE TABLE risk_circuit_breaker (
          date TEXT NOT NULL PRIMARY KEY,
          daily_pnl REAL NOT NULL DEFAULT 0,
          open BOOLEAN NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          updated_at DATETIME NOT NULL
        );
      `);
      db.query(
        "INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at) VALUES ('2026-08-20', -2.4, 1, 'legacy trip', datetime('now'))",
      ).run();
      const cb = makeCircuitBreakerService(db, 2);
      const wl =
        "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
      const single = "ladder:bybit-futures:BTC/USDT:USDT:15m";
      expect(await Effect.runPromise(cb.isOpen(wl))).toBe(true);
      expect(await Effect.runPromise(cb.isOpen(single))).toBe(true);
      expect(await Effect.runPromise(cb.getReason(wl))).toBe("legacy trip");
      // A disjoint non-ladder pool does NOT inherit via the fallback.
      expect(await Effect.runPromise(cb.isOpen("grid"))).toBe(true);
      // Next UTC day: the legacy halt must not carry over.
      setSystemTime(new Date("2026-08-21T00:00:01.000Z"));
      expect(await Effect.runPromise(cb.isOpen(wl))).toBe(false);
      expect(await Effect.runPromise(cb.isOpen(single))).toBe(false);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6311103299 #10: an authorized scoped reset clears exactly the
  // latch it authorized (single conditional UPDATE under one write
  // transaction, audited from the RETURNING row) and retains the pool's
  // accumulated PnL. A second connection's tripping loss booked before
  // the reset is the row audited — not a stale earlier read.
  it("resets atomically against the authorized row, retaining PnL", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "cb-atomic-reset-"));
    try {
      const path = join(dir, "test.db");
      const conn1 = new Database(path);
      const cb1 = makeCircuitBreakerService(conn1, 2);
      await Effect.runPromise(
        cb1.recordTradeResult(-1, 100, "first-loss", undefined, "grid"),
      );
      expect(await Effect.runPromise(cb1.isOpen("grid"))).toBe(false);
      // A second connection trips the SAME pool before the reset.
      const conn2 = new Database(path);
      const cb2 = makeCircuitBreakerService(conn2, 2);
      await Effect.runPromise(
        cb2.recordTradeResult(-1.5, 100, "second-loss", undefined, "grid"),
      );
      expect(await Effect.runPromise(cb1.isOpen("grid"))).toBe(true);
      await Effect.runPromise(
        cb1.reset({ authorized: true, pool: "grid", by: "atomic-test" }),
      );
      expect(await Effect.runPromise(cb1.isOpen("grid"))).toBe(false);
      // PnL retained: -1% + -1.5% = -2.5% still on the books.
      expect(
        await Effect.runPromise(cb1.currentDailyLossPct("grid")),
      ).toBeCloseTo(2.5, 10);
      const audits = conn1
        .query(
          "SELECT daily_pnl, was_open, cleared_by FROM risk_circuit_breaker_resets WHERE pool = 'grid'",
        )
        .all() as Array<{
        daily_pnl: number;
        was_open: number;
        cleared_by: string;
      }>;
      expect(audits).toHaveLength(1);
      expect(audits[0]?.daily_pnl).toBeCloseTo(-2.5, 10);
      expect(audits[0]?.was_open).toBe(1);
      expect(audits[0]?.cleared_by).toBe("atomic-test");
      conn2.close();
      conn1.close();
    } finally {
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review 6311517190 #8: a fresh database has no migration, so a
  // post-upgrade UNSCOPED loss must never be inherited by a ladder
  // pool through the legacy fallback.
  it("does not inherit a fresh-database unscoped halt into ladder pools", async () => {
    // UTC clock pinned (review 6311806578 #11): a midnight rollover
    // between the loss write and the isOpen reads would move reads to a
    // fresh day and report closed for the wrong reason.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(cb.recordTradeResult(-20, 1000));
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      expect(
        await Effect.runPromise(cb.isOpen("ladder-wl:ladder:anything")),
      ).toBe(false);
      expect(await Effect.runPromise(cb.isOpen("ladder:bybit:TEST:15m"))).toBe(
        false,
      );
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Reviews 6311517190 #8/#13/#14/#15: a halt that existed at the
  // pool migration IS stamped and inherited same-day; a pool reset
  // against the inherited latch is rejected explicitly (never a
  // silent success while isOpen stays true); a vanished inherited row
  // fails closed; and an authorized unscoped reset binds the RAW
  // stored PnL text ("-2.0" for a migrated NULL-decimal row).
  it("inherits only migration-stamped halts, rejects inherited resets, fails closed on vanish, resets migrated rows by raw text", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const today = "2026-08-20";
      // Pre-pool schema: date-only latch, REAL PnL -2, open.
      db.exec(`
      CREATE TABLE risk_circuit_breaker (
        date TEXT PRIMARY KEY,
        daily_pnl REAL NOT NULL DEFAULT 0,
        open BOOLEAN NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        updated_at DATETIME NOT NULL
      );
    `);
      db.query(
        `INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at)
       VALUES (?, -2, 1, 'legacy daily loss', datetime('now'))`,
      ).run(today);
      const cb = makeCircuitBreakerService(db, 2);
      const pool =
        "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
      // Stamped at migration → inherited by ladder pools same-day.
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      // Pool reset against the inherited latch: explicit rejection.
      const resetResult = await Effect.runPromise(
        Effect.result(cb.reset({ authorized: true, pool, by: "op" })),
      );
      expect(resetResult._tag).toBe("Failure");
      if (resetResult._tag === "Failure") {
        expect(resetResult.failure.reason).toContain("inherits");
      }
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      // Inherited row vanishes after being observed → fail closed.
      db.query(
        "DELETE FROM risk_circuit_breaker WHERE date = ? AND pool = ''",
      ).run(today);
      const vanished = await Effect.runPromise(Effect.result(cb.isOpen(pool)));
      expect(vanished._tag).toBe("Failure");
      db.close();
    } finally {
      setSystemTime();
    }
  });

  it("resets a migrated NULL-decimal row by binding its raw stored PnL text", async () => {
    // Clock pinned (review 6311806578 #11): a UTC rollover before the
    // reset would target the fresh day instead, leaving no audit row.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const today = "2026-08-20";
      db.exec(`
      CREATE TABLE risk_circuit_breaker (
        date TEXT PRIMARY KEY,
        daily_pnl REAL NOT NULL DEFAULT 0,
        open BOOLEAN NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        updated_at DATETIME NOT NULL
      );
    `);
      db.query(
        `INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at)
       VALUES (?, -2.0, 1, 'legacy daily loss', datetime('now'))`,
      ).run(today);
      const cb = makeCircuitBreakerService(db, 2);
      // Migrated row: daily_pnl_decimal is NULL, REAL stores -2 → the
      // stored text is "-2.0"; binding normalized "-2" would miss.
      await Effect.runPromise(cb.reset({ authorized: true, by: "op" }));
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      const audits = db
        .query("SELECT cleared_by FROM risk_circuit_breaker_resets")
        .all() as Array<{ cleared_by: string }>;
      expect(audits).toHaveLength(1);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6311806578 #7/#8/#9: a failed stamp READ fails closed (never
  // "not stamped"); a scoped open=0 row created by a break-even exit
  // must not mask the migration halt; and the authorized unscoped reset
  // retires the stamp in its own transaction, so a LATER unscoped loss
  // re-tripping '' the same day is not inherited by ladder pools.
  it("fails closed on stamp-read errors, keeps the migration halt over scoped rows, and retires the stamp on unscoped reset", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const today = "2026-08-20";
      db.exec(`
        CREATE TABLE risk_circuit_breaker (
          date TEXT PRIMARY KEY,
          daily_pnl REAL NOT NULL DEFAULT 0,
          open BOOLEAN NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          updated_at DATETIME NOT NULL
        );
      `);
      db.query(
        "INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at) VALUES (?, -2, 1, 'legacy daily loss', datetime('now'))",
      ).run(today);
      const cb = makeCircuitBreakerService(db, 2);
      const pool =
        "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);

      // #8: a break-even exit books a scoped row with open=0 — the pool
      // still reports the migration halt (and stays bookable: this
      // recordTradeResult itself succeeded).
      await Effect.runPromise(
        cb.recordTradeResult(0, 1000, "breakeven-exit", undefined, pool),
      );
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      expect(await Effect.runPromise(cb.getReason(pool))).toBe(
        "legacy daily loss",
      );

      // Review 6312080197 #16: the scoped row now EXISTS (closed,
      // zero-PnL) — a scoped reset must still reject explicitly
      // instead of reporting success while isOpen(pool) stays true
      // via the inherited halt.
      const scopedReset = await Effect.runPromise(
        Effect.result(cb.reset({ authorized: true, pool, by: "op" })),
      );
      expect(scopedReset._tag).toBe("Failure");
      if (scopedReset._tag === "Failure") {
        expect(scopedReset.failure.reason).toContain("inherits");
      }
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);

      // #7: breaking the stamp read fails closed instead of reporting
      // "not stamped" (the scoped row above would otherwise read open).
      const scopedOnly =
        "ladder-wl:ladder:bybit-futures:15m:500:bybit-futures:ETH/USDT:USDT:15m";
      db.exec("DROP TABLE risk_circuit_breaker_migration_halt");
      const brokenStamp = await Effect.runPromise(
        Effect.result(cb.isOpen(scopedOnly)),
      );
      expect(brokenStamp._tag).toBe("Failure");
      const brokenReset = await Effect.runPromise(
        Effect.result(cb.reset({ authorized: true, pool: scopedOnly })),
      );
      expect(brokenReset._tag).toBe("Failure");
      db.close();
    } finally {
      setSystemTime();
    }
  });

  it("does not inherit a new unscoped halt after the authorized reset retires the migration stamp", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const today = "2026-08-20";
      db.exec(`
        CREATE TABLE risk_circuit_breaker (
          date TEXT PRIMARY KEY,
          daily_pnl REAL NOT NULL DEFAULT 0,
          open BOOLEAN NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          updated_at DATETIME NOT NULL
        );
      `);
      db.query(
        "INSERT INTO risk_circuit_breaker (date, daily_pnl, open, reason, updated_at) VALUES (?, -2, 1, 'legacy daily loss', datetime('now'))",
      ).run(today);
      const cb = makeCircuitBreakerService(db, 2);
      const pool =
        "ladder-wl:ladder:bybit-futures:15m:1000:bybit-futures:BTC/USDT:USDT:15m";
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      // Authorized unscoped reset: clears '' AND retires the stamp.
      await Effect.runPromise(cb.reset({ authorized: true, by: "op" }));
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(false);
      const stamp = db
        .query(
          "SELECT COUNT(*) AS n FROM risk_circuit_breaker_migration_halt WHERE date = ?",
        )
        .get(today) as { n: number };
      expect(stamp.n).toBe(0);
      // A later unscoped loss re-trips '' — ladder pools must NOT
      // inherit the NEW halt (the stamp vouched only for the old one).
      await Effect.runPromise(
        cb.recordTradeResult(-50, 1000, "new-unscoped-loss"),
      );
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(false);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6312368739 #15: split losses accumulate in MONEY units and
  // cross-multiply against baseline*limit — -1/-4/-1 on a 300 baseline
  // at 2% trip (per-close percentages summed to -1.999...9% and missed).
  it("trips on split losses whose money total reaches the limit", async () => {
    // Pin the UTC clock (review 6312860851 #13): an unpinned run that
    // straddles UTC midnight splits the writes across two days and the
    // breaker correctly never trips for either.
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(cb.recordTradeResult(-1, 300));
      await Effect.runPromise(cb.recordTradeResult(-4, 300));
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      await Effect.runPromise(cb.recordTradeResult(-1, 300));
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      expect(await Effect.runPromise(cb.currentDailyLossPct())).toBe(2);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6312368739 A4: exact Decimal inputs survive delivery —
  // -20.00000000012 on 1000.000000006 is exactly 2% and must trip (the
  // old toNumber drain rounded both sides below the threshold).
  it("trips on an exact-boundary Decimal loss passed through the drain API", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(
        cb.recordTradeResult(
          money("-20.00000000012"),
          money("1000.000000006"),
          "exact-boundary-loss",
        ),
      );
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6312860851 #8: once a pool/day sees a second baseline it
  // stays in percentage mode. (-1 on 75) + (0 on 60) + (-2 on 300) is
  // exactly -2% and must trip; the old path cleared money/baseline at
  // the second call, then reconverted the rounded stored percentage
  // against 300 (-5.999...9) and missed the trip.
  it("keeps percentage mode after a baseline change within the pool/day", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(cb.recordTradeResult(-1, 75));
      await Effect.runPromise(cb.recordTradeResult(0, 60));
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      await Effect.runPromise(cb.recordTradeResult(-2, 300));
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6313160180 #12: mixed-baseline ratios are exact — (-1 on
  // 75) + (-2 on 375) + (-1 on 750) is EXACTLY -2% and must trip. The
  // rounded Decimal percentage sum landed at -1.999...9% and missed.
  it("trips on an exact mixed-baseline boundary loss", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      await Effect.runPromise(cb.recordTradeResult(-1, 75));
      await Effect.runPromise(cb.recordTradeResult(-2, 375));
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      await Effect.runPromise(cb.recordTradeResult(-1, 750));
      expect(await Effect.runPromise(cb.isOpen())).toBe(true);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6313499252 #9: a money-mode result must never build the
  // expanded BigInt fraction — a Decimal exponent of -9e15 made
  // decimalToFraction throw RangeError and roll back the whole
  // accumulation. Money mode accumulates by Decimal cross-
  // multiplication alone (fraction columns stay NULL), and a later
  // baseline change re-derives the prior ratio under the bounded
  // exponent clamp instead of throwing.
  it("records an extreme-exponent money-mode loss without a BigInt fraction", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      const tiny = await Effect.runPromise(
        cb
          .recordTradeResult(money("-1e-9000000000000000"), 1)
          .pipe(Effect.result),
      );
      expect(tiny._tag).toBe("Success");
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      const row = db
        .query(
          "SELECT daily_pnl_pct_num, daily_pnl_pct_den FROM risk_circuit_breaker WHERE pool = ''",
        )
        .get() as {
        daily_pnl_pct_num: string | null;
        daily_pnl_pct_den: string | null;
      } | null;
      expect(row?.daily_pnl_pct_num).toBeNull();
      expect(row?.daily_pnl_pct_den).toBeNull();
      // Baseline change enters mixed mode: prior ratio re-derived
      // from stored money/baseline under the clamp — -5 on 1000 is
      // -0.5% (plus ~0), so the breaker stays closed, no RangeError.
      const mixed = await Effect.runPromise(
        cb.recordTradeResult(-5, 1000).pipe(Effect.result),
      );
      expect(mixed._tag).toBe("Success");
      expect(await Effect.runPromise(cb.isOpen())).toBe(false);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6313965046 #3: clamping PnL and baseline exponents
  // independently fabricates a ratio (-1e-10003 on 1e-10001 became
  // -1e-10000/1e-10000 = -100% and tripped). The common exponent
  // shift preserves the difference: both cases below are exactly
  // -1% at a 2% limit and must stay closed.
  it("preserves the pnl/baseline exponent difference in mixed mode", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const crDb = freshDb();
      const crCb = makeCircuitBreakerService(crDb, 2);
      // Break-even on baseline 1 anchors money mode; the extreme
      // baseline change then selects mixed (percentage) mode.
      await Effect.runPromise(crCb.recordTradeResult(money("0"), money("1")));
      await Effect.runPromise(
        crCb.recordTradeResult(money("-1e-10003"), money("1e-10001")),
      );
      expect(await Effect.runPromise(crCb.isOpen())).toBe(false);
      expect(await Effect.runPromise(crCb.currentDailyLossPct())).toBeCloseTo(
        1,
        6,
      );
      crDb.close();

      // Control inside the old clamp bound: also exactly -1%.
      const ctlDb = freshDb();
      const ctlCb = makeCircuitBreakerService(ctlDb, 2);
      await Effect.runPromise(ctlCb.recordTradeResult(money("0"), money("1")));
      await Effect.runPromise(
        ctlCb.recordTradeResult(money("-1e-103"), money("1e-101")),
      );
      expect(await Effect.runPromise(ctlCb.isOpen())).toBe(false);
      expect(await Effect.runPromise(ctlCb.currentDailyLossPct())).toBeCloseTo(
        1,
        6,
      );
      ctlDb.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6312368739 #14: a vanished previously-observed open row must
  // NOT be recreated closed by the next break-even close — the apply
  // fails closed and the notification claim rolls back with it.
  it("refuses to recreate a vanished open row from a break-even close", async () => {
    setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const db = freshDb();
      const cb = makeCircuitBreakerService(db, 2);
      const pool = "ladder-wl:ladder:anything";
      await Effect.runPromise(
        cb.recordTradeResult(-50, 1000, "trip-loss", undefined, pool),
      );
      expect(await Effect.runPromise(cb.isOpen(pool))).toBe(true);
      db.query("DELETE FROM risk_circuit_breaker WHERE pool = ?").run(pool);
      const applied = await Effect.runPromise(
        cb
          .recordTradeResult(0, 1000, "breakeven-exit", undefined, pool)
          .pipe(Effect.result),
      );
      expect(applied._tag).toBe("Failure");
      // Claim rolled back: the notification id was not consumed.
      const claim = db
        .query(
          "SELECT COUNT(*) AS n FROM risk_circuit_breaker_applied WHERE trade_id = 'breakeven-exit'",
        )
        .get() as { n: number };
      expect(claim.n).toBe(0);
      const row = db
        .query("SELECT COUNT(*) AS n FROM risk_circuit_breaker WHERE pool = ?")
        .get(pool) as { n: number };
      expect(row.n).toBe(0);
      db.close();
    } finally {
      setSystemTime();
    }
  });

  // Review 6312368739 #16 + 6313160180 #10/#11: the apply path takes
  // BEGIN IMMEDIATE before reading the row, so a briefly-held writer
  // lock waits on busy_timeout instead of failing SQLITE_BUSY
  // instantly. Contention must be held across recordTradeResult
  // itself — service construction completes BEFORE the holder locks,
  // and the holder releases only after the writer signals it has
  // attempted the write transaction. The writer child resolves
  // `effect` from THIS project's installed dependencies (absolute
  // path), never a bare import from its temp directory.
  it("waits out a briefly held writer lock instead of failing busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-immediate-"));
    const path = join(dir, "test.db");
    const cbDb = new Database(path);
    const procs: Array<ReturnType<typeof Bun.spawn>> = [];
    try {
      // Parent service constructed BEFORE any contention exists
      // (seeds schema + today's row; the latch assert below reads the
      // persisted row directly, never this instance's today-view).
      makeCircuitBreakerService(cbDb, 2);
      const effectPath = createRequire(import.meta.url).resolve("effect");
      const breakerModulePath = join(import.meta.dir, "circuit-breaker.ts");
      const waitForFile = async (file: string): Promise<void> => {
        for (let i = 0; i < 500 && !existsSync(file); i++) {
          await Bun.sleep(10);
        }
        expect(existsSync(file)).toBe(true);
      };
      const spawnHolder = async (releasePath: string) => {
        const scriptPath = join(dir, `hold-${procs.length}.ts`);
        writeFileSync(
          scriptPath,
          `import { Database } from "bun:sqlite";\nimport { existsSync } from "node:fs";\nconst db = new Database(${JSON.stringify(path)});\ndb.exec("BEGIN IMMEDIATE");\nconsole.log("locked");\nfor (let i = 0; i < 1000 && !existsSync(${JSON.stringify(releasePath)}); i++) await Bun.sleep(10);\ndb.exec("COMMIT");\ndb.close();\n`,
        );
        const proc = Bun.spawn(["bun", scriptPath], {
          stdout: "pipe",
          stderr: "inherit",
        });
        procs.push(proc);
        const reader = (
          proc.stdout as ReadableStream<Uint8Array> | null | undefined
        )?.getReader();
        let locked = "";
        if (reader !== undefined) {
          const dec = new TextDecoder();
          while (!locked.includes("locked")) {
            const chunk = await reader.read();
            if (chunk.done) break;
            locked += dec.decode(chunk.value);
          }
        }
        expect(locked).toContain("locked");
        return proc;
      };

      // Phase 1: an IMMEDIATE write transaction waits out the lock.
      // The writer constructs its service first (no lock held), then
      // signals readiness; only then does the holder lock. The
      // holder releases solely after the writer's attempt signal AND
      // proof the writer is still blocked on its BEGIN IMMEDIATE
      // while the lock is held (review 6313499252 #8 contention
      // refinement) — so contention provably spans recordTradeResult
      // itself, not just the moments before/after it. The child
      // records under ONE explicit UTC date and the parent asserts
      // the persisted latch for that same date, so a UTC midnight
      // between child write and parent read cannot flake the test.
      const explicitDate = new Date().toISOString().slice(0, 10);
      const constructedPath = join(dir, "constructed");
      const goPath = join(dir, "go");
      const attemptPath = join(dir, "attempted");
      const releasePath = join(dir, "release");
      const writerScriptPath = join(dir, "write.ts");
      writeFileSync(
        writerScriptPath,
        `import { Database } from "bun:sqlite";\nimport { existsSync, writeFileSync } from "node:fs";\nconst { makeCircuitBreakerService } = await import(${JSON.stringify(breakerModulePath)});\nconst { Effect } = await import(${JSON.stringify(effectPath)});\nconst db = new Database(${JSON.stringify(path)});\nconst cb = makeCircuitBreakerService(db, 2);\nwriteFileSync(${JSON.stringify(constructedPath)}, "ready");\nfor (let i = 0; i < 1000 && !existsSync(${JSON.stringify(goPath)}); i++) await Bun.sleep(10);\nwriteFileSync(${JSON.stringify(attemptPath)}, "attempting");\nawait Effect.runPromise(cb.recordTradeResult(-30, 1000, undefined, ${JSON.stringify(explicitDate)}));\ndb.close();\n`,
      );
      const writer = Bun.spawn(["bun", writerScriptPath], {
        stdout: "inherit",
        stderr: "inherit",
      });
      procs.push(writer);
      await waitForFile(constructedPath);
      const holder = await spawnHolder(releasePath);
      writeFileSync(goPath, "go");
      await waitForFile(attemptPath);
      // The holder still locks throughout: an implementation whose
      // transaction failed fast on contention would have exited
      // (nonzero) by now, long before the release below.
      await Bun.sleep(500);
      const writerExitedEarly = await Promise.race([
        writer.exited.then(() => true),
        Bun.sleep(0).then(() => false),
      ]);
      expect(writerExitedEarly).toBe(false);
      writeFileSync(releasePath, "go");
      expect(await writer.exited).toBe(0);
      // Persisted latch for the child's explicit date — never a
      // fresh-today read the midnight boundary could invalidate.
      const latch = cbDb
        .query(
          "SELECT open FROM risk_circuit_breaker WHERE date = ? AND pool = ''",
        )
        .get(explicitDate) as { open: number } | null;
      expect(latch?.open).toBe(1);
      await holder.exited;

      // Phase 2 (negative control): a DEFERRED read-then-write under
      // the same contention FAILS with SQLITE_BUSY — proving phase 1's
      // success comes from BEGIN IMMEDIATE, not from a lock that was
      // already gone. Same synchronization as phase 1: the deferred
      // child signals only AFTER its BEGIN+SELECT (shared lock held),
      // then attempts the upgrade while the holder STILL locks; the
      // parent releases the holder only after the child's own
      // SQLITE_BUSY evidence lands, so the failure provably happens
      // under contention.
      const deferredAttemptPath = join(dir, "deferred-attempted");
      const deferredBusyPath = join(dir, "deferred-busy");
      const deferredReleasePath = join(dir, "deferred-release");
      const deferredScriptPath = join(dir, "deferred.ts");
      writeFileSync(
        deferredScriptPath,
        `import { Database } from "bun:sqlite";\nimport { writeFileSync } from "node:fs";\nconst db = new Database(${JSON.stringify(path)});\ndb.exec("PRAGMA busy_timeout = 200");\ndb.exec("BEGIN");\ndb.query("SELECT COUNT(*) AS c FROM risk_circuit_breaker").get();\nwriteFileSync(${JSON.stringify(deferredAttemptPath)}, "attempting");\nawait Bun.sleep(300);\ntry {\n  db.exec("UPDATE risk_circuit_breaker SET reason = reason");\n} catch (err) {\n  const code = err && typeof err === "object" && "code" in err ? String(err.code) + " " : "";\n  writeFileSync(${JSON.stringify(deferredBusyPath)}, code + (err instanceof Error ? err.message : String(err)));\n  db.close();\n  process.exit(1);\n}\ndb.exec("COMMIT");\ndb.close();\n`,
      );
      const deferredHolder = await spawnHolder(deferredReleasePath);
      const deferred = Bun.spawn(["bun", deferredScriptPath], {
        stdout: "inherit",
        stderr: "inherit",
      });
      procs.push(deferred);
      await waitForFile(deferredAttemptPath);
      await waitForFile(deferredBusyPath);
      expect(readFileSync(deferredBusyPath, "utf8")).toContain("SQLITE_BUSY");
      expect(await deferred.exited).not.toBe(0);
      writeFileSync(deferredReleasePath, "go");
      await deferredHolder.exited;
    } finally {
      for (const proc of procs) proc.kill();
      cbDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
