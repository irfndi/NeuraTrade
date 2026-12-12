import { Context, Effect, Layer } from "effect";
import type { Database } from "bun:sqlite";
import { Decimal } from "../utils/money.js";

export class CircuitBreakerError {
  readonly _tag = "CircuitBreakerError" as const;
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
  ) {}
}

export interface CircuitBreakerService {
  /**
   * Accumulate one realized trade result into today's daily_pnl.
   *
   * `notificationId` makes the call idempotent: a committed grid/ladder exit
   * persists a pending breaker notification in the SAME repository
   * transaction as the trade row, and the engine drains it by calling this
   * with the notification id. If the process dies between the exit commit
   * and the drain, the next iteration replays the same id; the applied-id
   * ledger (risk_circuit_breaker_applied) turns the replay into a no-op
   * instead of double-counting or losing the loss (PR #490 finding 1/3).
   * Calls without an id keep the legacy fire-and-forget behavior.
   *
   * `dateKey` (YYYY-MM-DD, UTC) applies the result to that ORIGINAL day
   * instead of today. Pending notifications committed before midnight but
   * drained after must not move the new day's PnL: yesterday's loss halting
   * today (or yesterday's profit offsetting today's losses) was the
   * replay-day bug (PR #490 re-review finding 5). Omitted = today.
   *
   * `pool` scopes accumulation and the latch to the capital pool that
   * booked the close (review 6310298142 #7): disjoint watchlists sharing
   * one SQLite file must not halt each other. The grid engine passes
   * "grid"; ladder passes its per-watchlist pool; paper/futures/flow
   * omit it (legacy unscoped bucket). The operator kill switch stays
   * global and separate.
   */
  readonly recordTradeResult: (
    realizedPnl: number,
    startOfDayCapital: number,
    notificationId?: string,
    dateKey?: string,
    pool?: string,
  ) => Effect.Effect<void, CircuitBreakerError, never>;
  readonly isOpen: (
    pool?: string,
  ) => Effect.Effect<boolean, CircuitBreakerError, never>;
  readonly getReason: (
    pool?: string,
  ) => Effect.Effect<string, CircuitBreakerError, never>;
  readonly currentDailyLossPct: (
    pool?: string,
  ) => Effect.Effect<number, CircuitBreakerError, never>;
  /** Clear the open latch for the current UTC day.
   *
   *  Refuses (fails) while the breaker is open unless `authorized` is set.
   *  A reset never deletes today's row: the accumulated daily PnL is kept
   *  (so the same daily limit cannot be spent twice), and the halt (reason,
   *  PnL, time, operator) is archived to `risk_circuit_breaker_resets`. */
  readonly reset: (
    options?: CircuitBreakerResetOptions,
  ) => Effect.Effect<void, CircuitBreakerError, never>;
}

export interface CircuitBreakerResetOptions {
  /** Explicit operator authorization for a mid-day reset. */
  readonly authorized?: boolean;
  /** Free-form operator/process identity recorded in the audit row. */
  readonly by?: string;
  /** Scoped pool to reset (review 6310696230): "grid" / "ladder-wl:<id>"
   *  clear that pool's latch; omitted = the legacy unscoped '' bucket
   *  every pre-pool caller used. */
  readonly pool?: string;
}

export const CircuitBreaker =
  Context.Service<CircuitBreakerService>("CircuitBreaker");

const ensureTableSQL = `
CREATE TABLE IF NOT EXISTS risk_circuit_breaker (
  date TEXT NOT NULL,
  pool TEXT NOT NULL DEFAULT '',
  daily_pnl REAL NOT NULL DEFAULT 0,
  daily_pnl_decimal TEXT,
  open BOOLEAN NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (date, pool)
);
`;

/** UTC calendar day key. This deliberately matches the trading loop's day
 *  definition: paper-trading/repository.ts keys start-of-day capital by
 *  `date.toISOString().slice(0, 10)` and realized PnL by SQLite
 *  `date('now')` (both UTC), so breaker resets stay aligned with
 *  startOfDayCapital resets. Change together if a local/UTC+8 boundary is
 *  ever adopted. */
function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Fail-closed contract (documented on CircuitBreakerService): a read error
 * surfaces as `CircuitBreakerError` and callers must treat any such error as
 * "trading halted" (kill-switch posture). The constructor seeds today's row,
 * so a missing row for the day this instance was created is unknown state
 * (external deletion / tampering) and every read path FAILS CLOSED with an
 * error instead of reporting open=false. A row missing for a *new* day (the
 * UTC day rolled over after construction) is a legitimate fresh day: no
 * trades are recorded yet, so open=false and 0% loss are correct.
 */

const ensureAppliedTableSQL = `
CREATE TABLE IF NOT EXISTS risk_circuit_breaker_applied (
  trade_id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  pnl_pct REAL NOT NULL,
  applied_at DATETIME NOT NULL
);
`;

const ensureResetTableSQL = `
CREATE TABLE IF NOT EXISTS risk_circuit_breaker_resets (
  date TEXT NOT NULL,
  pool TEXT NOT NULL DEFAULT '',
  daily_pnl REAL NOT NULL DEFAULT 0,
  was_open BOOLEAN NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  cleared_at DATETIME NOT NULL,
  cleared_by TEXT NOT NULL DEFAULT ''
);
`;

const ensureTodayRowSQL = `
INSERT INTO risk_circuit_breaker (date, pool, daily_pnl, daily_pnl_decimal, open, reason, updated_at)
VALUES (?, '', 0, '0', 0, '', datetime('now'))
ON CONFLICT(date, pool) DO NOTHING;
`;
interface DailyBreakerRow {
  dailyPnl: number;
  dailyPnlDecimal: Decimal;
  /** PnL text EXACTLY as stored (review 6311517190 #15): the reset
   *  conditional update must bind this raw form — a migrated row with
   *  REAL -2 and NULL decimal stores "-2.0", and binding the normalized
   *  Decimal "-2" would match no row and fail the reset. */
  dailyPnlText: string;
  open: boolean;
  reason: string;
}

const ensureMigrationHaltTableSQL = `
CREATE TABLE IF NOT EXISTS risk_circuit_breaker_migration_halt (
  date TEXT PRIMARY KEY,
  stamped_at DATETIME NOT NULL
);
`;

/** Idempotent breaker-schema migration, safe to run from every
 *  connection (exported for the two-connection race regression test). */
export function migrateCircuitBreakerSchema(db: Database): void {
  db.exec(ensureTableSQL);
  db.exec("PRAGMA busy_timeout = 5000;");
  // Schema inspection + migration run UNDER one BEGIN IMMEDIATE write
  // lock (review 6310696230): a decision inspected before the lock can
  // go stale while a second connection migrates and opens a scoped
  // breaker — the stale swap then copied every row into '' and masked
  // the scoped row. Re-reading the schema inside the lock makes the
  // second connection observe the pool column and skip the swap.
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(ensureMigrationHaltTableSQL);
    const breakerCols = new Set(
      (
        db.query("PRAGMA table_info(risk_circuit_breaker)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    // Additive migration: exact Decimal accumulation column on older
    // files. Reads prefer it (COALESCE fallback to the REAL mirror).
    if (!breakerCols.has("daily_pnl_decimal")) {
      db.exec(
        "ALTER TABLE risk_circuit_breaker ADD COLUMN daily_pnl_decimal TEXT",
      );
    }
    // Additive pool migration (review 6310298142 #7): older files keyed
    // the latch by date alone. SQLite cannot alter a PK in place, so
    // swap to PK(date, pool) atomically. Legacy rows ride under BOTH
    // the unscoped '' pool (its pre-pool readers: paper/futures/flow)
    // and "grid" (review 6310696230): pre-scoping every engine —
    // grid-engine included — read and tripped the one shared latch,
    // so a halt latched before the upgrade must keep blocking grid
    // entries that day; the copy happens once here, in the existing
    // swap. Ladder pools are NOT copied row-by-row: a watchlist pool
    // name is only derivable from live membership, and pools created
    // after the upgrade never existed at migration time. Instead the
    // READ path falls back to the legacy '' latch for ladder pools
    // (review 6311103299 #7) — same-day only, because the fallback
    // reads TODAY's '' row, and ONLY for a halt stamped at THIS
    // migration (review 6311517190 #8): the swap records every
    // then-open legacy row into risk_circuit_breaker_migration_halt,
    // and the fallback consults that stamp — a post-upgrade unscoped
    // loss on a fresh database is never inherited by ladder pools.
    if (!breakerCols.has("pool")) {
      db.exec(`
          CREATE TABLE risk_circuit_breaker_new (
            date TEXT NOT NULL,
            pool TEXT NOT NULL DEFAULT '',
            daily_pnl REAL NOT NULL DEFAULT 0,
            daily_pnl_decimal TEXT,
            open BOOLEAN NOT NULL DEFAULT 0,
            reason TEXT NOT NULL DEFAULT '',
            updated_at DATETIME NOT NULL,
            PRIMARY KEY (date, pool)
          );
          INSERT OR IGNORE INTO risk_circuit_breaker_new
            (date, pool, daily_pnl, daily_pnl_decimal, open, reason, updated_at)
          SELECT date, '', daily_pnl, daily_pnl_decimal, open, reason, updated_at
          FROM risk_circuit_breaker;
          INSERT OR IGNORE INTO risk_circuit_breaker_new
            (date, pool, daily_pnl, daily_pnl_decimal, open, reason, updated_at)
          SELECT date, 'grid', daily_pnl, daily_pnl_decimal, open, reason, updated_at
          FROM risk_circuit_breaker;
          INSERT OR IGNORE INTO risk_circuit_breaker_migration_halt
            (date, stamped_at)
          SELECT date, datetime('now') FROM risk_circuit_breaker WHERE open = 1;
          DROP TABLE risk_circuit_breaker;
          ALTER TABLE risk_circuit_breaker_new RENAME TO risk_circuit_breaker;
        `);
    }
    db.exec(ensureResetTableSQL);
    const resetCols = new Set(
      (
        db
          .query("PRAGMA table_info(risk_circuit_breaker_resets)")
          .all() as Array<{ name: string }>
      ).map((c) => c.name),
    );
    if (!resetCols.has("pool")) {
      db.exec(
        "ALTER TABLE risk_circuit_breaker_resets ADD COLUMN pool TEXT NOT NULL DEFAULT ''",
      );
    }
    db.exec(ensureAppliedTableSQL);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction was active; surface the original failure.
    }
    throw err;
  }
}

class CircuitBreakerSQLite implements CircuitBreakerService {
  constructor(
    private readonly db: Database,
    private readonly maxDailyLossPct: number,
  ) {
    migrateCircuitBreakerSchema(this.db);
    // Anchor today's row so a missing row is genuine unknown state (see the
    // fail-closed contract above), not an ambiguity about the day boundary.
    this.db.query(ensureTodayRowSQL).run(todayKey());
    this.observedRowKeys.add(`${todayKey()}|`);
  }

  /** `${date}|${pool}` keys whose row was present in this process. A
   *  missing row on a different (or never-observed) key is a legitimate
   *  fresh day; a missing row on an observed key is vanished state and
   *  reads fail closed. */
  private readonly observedRowKeys = new Set<string>();

  /** Exact Decimal accumulation, inside the claim transaction: reads the
   *  stored decimal total, adds this trade's exact pnl %, trips iff the
   *  total is negative and its magnitude reaches the limit (zero-limit
   *  policy shared with guards.ts: a clean account at limit 0 passes, any
   *  negative total at limit 0 trips). REAL is only a display mirror. */
  private accumulateDecimal(
    targetDate: string,
    pnlPct: Decimal,
    wasOpen: boolean,
    priorReason: string,
    pool: string = "",
  ): void {
    const row = this.db
      .query(
        `SELECT COALESCE(daily_pnl_decimal, CAST(daily_pnl AS TEXT)) AS total_value, open, reason
         FROM risk_circuit_breaker WHERE date = ? AND pool = ?`,
      )
      .get(targetDate, pool) as {
      total_value: string;
      open: number;
      reason: string;
    } | null;
    const prior = row ? new Decimal(row.total_value) : new Decimal(0);
    const total = prior.plus(pnlPct);
    const limit = new Decimal(String(this.maxDailyLossPct));
    const trips =
      total.lessThan(0) && total.negated().greaterThanOrEqualTo(limit);
    const open = wasOpen || row?.open === 1 || trips;
    const reason =
      row?.open === 1 || wasOpen
        ? (row?.reason ?? priorReason)
        : trips
          ? `Daily loss ${total.negated().toFixed(2)}% reached threshold ${limit.toFixed(2)}%`
          : "";
    this.db
      .query(
        `INSERT INTO risk_circuit_breaker (date, pool, daily_pnl, daily_pnl_decimal, open, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(date, pool) DO UPDATE SET
           daily_pnl = excluded.daily_pnl,
           daily_pnl_decimal = excluded.daily_pnl_decimal,
           open = excluded.open,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(
        targetDate,
        pool,
        total.toNumber(),
        total.toString(),
        open ? 1 : 0,
        reason,
      );
  }

  private openBreaker(
    reason: string,
    dateKey: string = todayKey(),
    pool: string = "",
  ): void {
    // Preserves the accumulated daily_pnl while forcing the breaker open.
    this.db
      .query(
        `INSERT INTO risk_circuit_breaker (date, pool, daily_pnl, daily_pnl_decimal, open, reason, updated_at)
         VALUES (?, ?, 0, '0', 1, ?, datetime('now'))
         ON CONFLICT(date, pool) DO UPDATE SET
           open = 1,
           reason = CASE
             WHEN risk_circuit_breaker.open = 1 THEN risk_circuit_breaker.reason
             ELSE excluded.reason END,
           updated_at = excluded.updated_at`,
      )
      .run(dateKey, pool, reason);
    if (dateKey === todayKey()) {
      this.observedRowKeys.add(`${dateKey}|${pool}`);
    }
  }

  private readRow(
    pool: string = "",
    date: string = todayKey(),
  ): DailyBreakerRow | null {
    const row = this.db
      .query(
        `SELECT COALESCE(daily_pnl_decimal, CAST(daily_pnl AS TEXT)) AS total_value, open, reason
         FROM risk_circuit_breaker WHERE date = ? AND pool = ?`,
      )
      .get(date, pool) as {
      total_value: string;
      open: number;
      reason: string;
    } | null;
    if (!row) return null;
    this.observedRowKeys.add(`${date}|${pool}`);
    const dailyPnlDecimal = new Decimal(row.total_value);
    return {
      dailyPnl: dailyPnlDecimal.toNumber(),
      dailyPnlDecimal,
      dailyPnlText: row.total_value,
      open: row.open === 1,
      reason: row.reason,
    };
  }

  /** True when today's row existed in this process and has since vanished. */
  private rowVanished(pool: string = ""): boolean {
    return this.observedRowKeys.has(`${todayKey()}|${pool}`);
  }

  /**
   * Read today's row for `pool`, with the legacy upgrade fallback
   * (review 6311103299 #7): before the pool-scoping migration every
   * engine — ladder included — read and tripped the one date-only
   * latch, which the migration copied to '' (and "grid") but cannot
   * copy to ladder pools that did not exist at cutover (watchlist ids
   * are membership-derived; new pools are minted after). So a ladder
   * pool with NO scoped row today reads the legacy '' row: a same-day
   * upgrade keeps halting ladder entries, and the halt never carries
   * into a future day because the fallback reads today's '' row only.
   * Once the pool books its first scoped row the fallback no longer
   * applies. A vanished scoped row still fails closed (throws)
   * instead of silently falling back.
   */
  /** True when a halt for `date` was stamped at the pool migration
   *  (review 6311517190 #8) — the ONLY legacy '' halts a ladder pool may
   *  inherit. Fresh databases never stamp (no swap ever runs). */
  private legacyHaltStamped(date: string = todayKey()): boolean {
    // A failed stamp READ is unknown state, not a missing stamp (review
    // 6311806578 #7): let the SQL error propagate to the callers'
    // CircuitBreakerError handlers (fail closed) instead of reporting
    // "not stamped" and silently dropping an active migration halt.
    // `false` is returned only when the query succeeds and finds no row.
    const row = this.db
      .query(
        `SELECT 1 AS stamped FROM risk_circuit_breaker_migration_halt WHERE date = ?`,
      )
      .get(date) as { stamped: number } | null;
    return row !== null;
  }

  /**
   * Why a pool-scoped reset must refuse (review 6311517190 #14): the
   * pool inherits an open migration-time latch, or that inherited row
   * vanished after observation. Null when the pool may reset cleanly.
   */
  private inheritedLadderHaltError(pool: string, date: string): string | null {
    if (!pool.startsWith("ladder:") && !pool.startsWith("ladder-wl:")) {
      return null;
    }
    if (!this.legacyHaltStamped(date)) return null;
    const legacy = this.readRow("", date);
    if (legacy !== null && legacy.open) {
      return `ladder pool ${pool} inherits an open migration-time unscoped halt (${legacy.reason}); a pool-scoped reset cannot clear an inherited latch — reset the unscoped breaker explicitly`;
    }
    if (legacy === null && this.rowVanished("")) {
      return "inherited unscoped circuit-breaker row has vanished; refusing to reset unknown state";
    }
    return null;
  }

  private readRowEffective(pool: string = ""): DailyBreakerRow | null {
    // ONE snapshot, ONE date (review 6312080197 #15): the scoped row,
    // the migration stamp and the legacy row are read inside a single
    // read transaction, so a concurrent reset+new-loss on another
    // connection can never be misread as a migration halt (old stamp
    // + new latch). Errors (incl. stamp-read failures) propagate to
    // the CircuitBreakerError handlers — fail closed.
    const date = todayKey();
    return this.db.transaction((): DailyBreakerRow | null => {
      const scoped = this.readRow(pool, date);
      if (scoped !== null) {
        // A scoped row must never mask an active migration halt (review
        // 6311806578 #8): a break-even exit booked while the inherited
        // latch was open creates this pool's row with open=0, and returning
        // it directly would re-admit entries without a reset. The
        // effective latch is scoped-latch OR stamped-legacy-latch; the
        // scoped row still reports its own PnL/reason when it is the one
        // halting.
        if (
          scoped.open ||
          !(pool.startsWith("ladder:") || pool.startsWith("ladder-wl:"))
        ) {
          return scoped;
        }
        if (!this.legacyHaltStamped(date)) return scoped;
        const legacy = this.readRow("", date);
        if (legacy === null && this.rowVanished("")) {
          throw new Error(
            "inherited unscoped circuit-breaker row was observed earlier and has vanished; failing closed",
          );
        }
        if (legacy === null || !legacy.open) return scoped;
        return { ...scoped, open: true, reason: legacy.reason };
      }
      if (this.rowVanished(pool)) {
        throw new Error(
          "today's circuit-breaker row was observed earlier and has vanished; failing closed",
        );
      }
      if (pool.startsWith("ladder:") || pool.startsWith("ladder-wl:")) {
        // Migration-time fallback only (review 6311517190 #8): ordinary
        // post-upgrade unscoped activity is never inherited.
        if (!this.legacyHaltStamped(date)) return null;
        const legacy = this.readRow("", date);
        if (legacy === null && this.rowVanished("")) {
          // The inherited row was observed earlier and has since
          // disappeared (review 6311517190 #13): fail closed exactly
          // like a vanished scoped row. A genuinely unobserved day
          // (never read in this process) keeps open=false below.
          throw new Error(
            "inherited unscoped circuit-breaker row was observed earlier and has vanished; failing closed",
          );
        }
        return legacy;
      }
      return null;
    })();
  }

  recordTradeResult(
    realizedPnl: number,
    startOfDayCapital: number,
    notificationId?: string,
    dateKey?: string,
    pool?: string,
  ): Effect.Effect<void, CircuitBreakerError, never> {
    return Effect.try({
      try: () => {
        const targetDate = dateKey ?? todayKey();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
          throw new Error(
            `invalid breaker date key ${JSON.stringify(targetDate)}; expected YYYY-MM-DD`,
          );
        }
        const poolKey = pool ?? "";
        const apply = () => {
          // Idempotent replay guard: claim the notification id first, inside
          // the same transaction as the accumulation, so a replay after a
          // crash between apply and pending-row deletion cannot count the
          // same committed exit twice (and a loss whose first apply failed
          // is never marked claimed — the INSERT never committed).
          const claim = (pnlPct: number): boolean => {
            if (notificationId === undefined) return true;
            const result = this.db
              .query(
                `INSERT OR IGNORE INTO risk_circuit_breaker_applied
                 (trade_id, date, pnl_pct, applied_at)
                 VALUES (?, ?, ?, datetime('now'))`,
              )
              .run(notificationId, targetDate, pnlPct);
            return result.changes > 0;
          };
          if (startOfDayCapital <= 0) {
            // Zero/negative start-of-day capital means the daily loss limit
            // cannot be expressed as a percentage — fail closed instead of
            // recording 0% (which would let losses through unmeasured).
            if (!claim(0)) return;
            this.openBreaker(
              `Start-of-day capital ${startOfDayCapital} is not positive; trading halted`,
              targetDate,
              poolKey,
            );
            return;
          }
          // Decimal division: float (2.26/113)*100 is 1.9999999999999998 and
          // would miss a 2% trip at the exact boundary (mirrors guards.ts).
          // The percentage itself stays Decimal end to end; converting it
          // to a REAL before accumulation lost exact boundaries across
          // closes (0.29+0.29+0.29+1.13 accumulated to -1.999...8).
          const pnlPctDec = new Decimal(String(realizedPnl))
            .div(new Decimal(String(startOfDayCapital)))
            .times(100);
          if (!claim(pnlPctDec.toNumber())) return;
          this.accumulateDecimal(targetDate, pnlPctDec, false, "", poolKey);
          // The UPSERT guarantees the target day's row exists; remember
          // TODAY's row only, so a later disappearance is detected as
          // vanished state by the read paths (which only read today).
          if (targetDate === todayKey()) {
            this.observedRowKeys.add(`${targetDate}|${poolKey}`);
          }
        };
        this.db.transaction(apply)();
      },
      catch: (err) =>
        new CircuitBreakerError(
          `Failed to record trade result: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  isOpen(pool?: string): Effect.Effect<boolean, CircuitBreakerError, never> {
    return Effect.try({
      try: () => {
        const existing = this.readRowEffective(pool ?? "");
        return existing?.open ?? false;
      },
      catch: (err) =>
        new CircuitBreakerError(
          `Failed to check circuit breaker: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  getReason(pool?: string): Effect.Effect<string, CircuitBreakerError, never> {
    return Effect.try({
      try: () => {
        const existing = this.readRowEffective(pool ?? "");
        return existing?.reason ?? "";
      },
      catch: (err) =>
        new CircuitBreakerError(
          `Failed to read circuit breaker reason: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  currentDailyLossPct(
    pool?: string,
  ): Effect.Effect<number, CircuitBreakerError, never> {
    return Effect.try({
      try: () => {
        const existing = this.readRowEffective(pool ?? "");
        return Math.abs(Math.min(existing?.dailyPnl ?? 0, 0));
      },
      catch: (err) =>
        new CircuitBreakerError(
          `Failed to read daily loss: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }

  reset(
    options?: CircuitBreakerResetOptions,
  ): Effect.Effect<void, CircuitBreakerError, never> {
    return Effect.try({
      try: () => {
        const pool = options?.pool ?? "";
        // One UTC date for the whole reset (review 6311103299 #10): the
        // read, authorization, archive and clear must never straddle a
        // midnight boundary or a concurrent loss. Everything below runs
        // under ONE BEGIN IMMEDIATE write lock; the clearing UPDATE is
        // conditional on the exact row state that was authorized
        // (open flag + accumulated decimal PnL rechecked in WHERE,
        // RETURNING the cleared row), so a loss recorded by another
        // connection between an earlier unlocked check and this reset
        // can neither be silently cleared nor audited as the wrong row.
        const date = todayKey();
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const existing = this.readRow(pool);
          if (existing === null) {
            if (this.rowVanished(pool)) {
              // Today's row was observed in this process and has vanished:
              // unknown state, not a fresh day.
              throw new Error(
                "today's circuit-breaker row is missing; refusing to reset unknown state",
              );
            }
            // A scoped pool with no row today has nothing accumulated and
            // no latch to clear (the '' row is seeded at construction, so
            // the legacy path above still refuses unknown state) — UNLESS
            // it inherits an open migration-time latch through the
            // fallback (review 6311517190 #14): report success only when
            // isOpen(pool) would actually read false afterwards, so an
            // inherited halt is rejected explicitly instead of silently
            // surviving a "successful" reset. The unscoped row itself is
            // never cleared here (other strategies share it).
            const inheritedError = this.inheritedLadderHaltError(pool, date);
            if (inheritedError !== null) throw new Error(inheritedError);
            this.db.exec("COMMIT");
            return;
          }
          // Review 6312080197 #16: a scoped row existing (even closed,
          // even zero-PnL) does not end the inquiry — while the pool
          // inherits an open migration halt, isOpen(pool) stays true,
          // so a scoped reset must REJECT explicitly here instead of
          // reporting success (or clearing only the scoped latch)
          // with that halt still effective. The explicit unscoped
          // reset is the operation that retires the inherited halt.
          const inheritedError = this.inheritedLadderHaltError(pool, date);
          if (inheritedError !== null) throw new Error(inheritedError);
          if (existing.open && options?.authorized !== true) {
            throw new Error(
              "breaker is open; a mid-day reset requires authorized: true so the halt stays auditable",
            );
          }
          if (!existing.open && existing.dailyPnlDecimal.isZero()) {
            this.db.exec("COMMIT");
            return; // Nothing accumulated today; leave no audit noise.
          }
          // Single conditional UPDATE: recheck latch + PnL in WHERE and
          // return the row actually cleared. KEEP daily_pnl: resetting
          // must not hand back a fresh loss budget inside the same day.
          const cleared = this.db
            .query(
              `UPDATE risk_circuit_breaker
               SET open = 0, reason = '', updated_at = datetime('now')
               WHERE date = ? AND pool = ?
                 AND open = ?
                 AND COALESCE(daily_pnl_decimal, CAST(daily_pnl AS TEXT)) = ?
               RETURNING date, pool,
                 COALESCE(daily_pnl_decimal, CAST(daily_pnl AS TEXT)) AS total_value`,
            )
            .get(
              date,
              pool,
              existing.open ? 1 : 0,
              // Raw stored text (review 6311517190 #15): migrated rows
              // store "-2.0" (REAL -2, NULL decimal); the normalized
              // Decimal "-2" would match nothing.
              existing.dailyPnlText,
            ) as { date: string; pool: string; total_value: string } | null;
          if (cleared === null) {
            throw new Error(
              "circuit-breaker row changed concurrently; refusing to reset a latch that was not the authorized row",
            );
          }
          // Archive from the RETURNING row (the latch actually cleared):
          // PnL is retained on the breaker row and survives here.
          this.db
            .query(
              `INSERT INTO risk_circuit_breaker_resets
                 (date, pool, daily_pnl, was_open, reason, cleared_at, cleared_by)
               VALUES (?, ?, ?, ?, ?, datetime('now'), ?)`,
            )
            .run(
              cleared.date,
              cleared.pool,
              new Decimal(cleared.total_value).toNumber(),
              existing.open ? 1 : 0,
              existing.reason,
              options?.by ?? "",
            );
          // Retire the migration stamp in the SAME transaction (review
          // 6311806578 #9): this authorized unscoped reset cleared the
          // migrated '' latch — the only halt the stamp ever vouched
          // for. Keeping it would make ladder pools inherit any LATER
          // unscoped loss that reopens '' today. A scoped-pool reset
          // never reaches here with pool="", and a failed/rolled-back
          // reset rolls the DELETE back with it.
          if (pool === "") {
            this.db
              .query(
                "DELETE FROM risk_circuit_breaker_migration_halt WHERE date = ?",
              )
              .run(date);
          }
          this.observedRowKeys.add(`${date}|${pool}`);
          this.db.exec("COMMIT");
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // No transaction was active; surface the original failure.
          }
          throw err;
        }
        // Audit trail: a reset re-enables trading, so it must be visible in
        // logs even though the breaker itself has no logger dependency.
        console.warn(
          `[risk] circuit breaker RESET for ${date} pool=${pool} (daily PnL retained, trading re-enabled)`,
        );
      },
      catch: (err) =>
        new CircuitBreakerError(
          `Failed to reset circuit breaker: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  }
}

export const CircuitBreakerSQLiteLive = (
  db: Database,
  maxDailyLossPct: number,
): Layer.Layer<CircuitBreakerService> =>
  Layer.succeed(
    CircuitBreaker,
    new CircuitBreakerSQLite(db, maxDailyLossPct) as CircuitBreakerService,
  );

export function makeCircuitBreakerService(
  db: Database,
  maxDailyLossPct: number = 2,
): CircuitBreakerService {
  return new CircuitBreakerSQLite(db, maxDailyLossPct);
}
