import { Context, Effect, Layer } from "effect";
import { Database } from "bun:sqlite";
import type { Candle, FundingRate, Tick } from "./types.js";

/** Timeframe unit to milliseconds lookup. */
interface TimeframeMultiplier {
  [unit: string]: number;
}

/**
 * Error raised when market-data persistence fails.
 */
export class MarketDataRepositoryError {
  readonly _tag = "MarketDataRepositoryError" as const;
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
  ) {}
}

/**
 * Query parameters for historical candle retrieval.
 */
export interface CandleQuery {
  readonly exchange: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
}

/**
 * Port for persisting and retrieving market data.
 */
export interface MarketDataRepositoryService {
  readonly saveTick: (
    tick: Tick,
  ) => Effect.Effect<void, MarketDataRepositoryError, never>;

  readonly saveCandles: (
    candles: readonly Candle[],
  ) => Effect.Effect<number, MarketDataRepositoryError, never>;

  readonly getCandles: (
    query: CandleQuery,
  ) => Effect.Effect<readonly Candle[], MarketDataRepositoryError, never>;

  readonly getLatestTick: (
    exchange: string,
    symbol: string,
  ) => Effect.Effect<Tick | null, MarketDataRepositoryError, never>;

  readonly listSymbols: (
    exchange: string,
    timeframe: string,
    minCandles?: number,
  ) => Effect.Effect<readonly string[], MarketDataRepositoryError, never>;

  /**
   * Each symbol's candle count for one exchange/timeframe.
   *
   * `minCandles` is a COUNT TARGET, not a page size: implementations must
   * count at least `minCandles` candles per symbol (paging through the source
   * when a single page cannot hold that many), so a symbol is never
   * under-counted just because the source caps one read. Callers filter
   * `count >= minCandles` themselves; symbols below the target may still be
   * returned with their lower count.
   */
  readonly listSymbolsByCandleCount: (
    exchange: string,
    timeframe: string,
    minCandles: number,
  ) => Effect.Effect<
    readonly { symbol: string; count: number }[],
    MarketDataRepositoryError,
    never
  >;

  readonly deleteCandles: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<number, MarketDataRepositoryError, never>;

  readonly getCandleRange: (
    exchange: string,
    symbol: string,
    timeframe: string,
  ) => Effect.Effect<
    { earliest: Date | null; latest: Date | null; count: number },
    MarketDataRepositoryError,
    never
  >;

  readonly getCoverageReport: (
    exchange: string,
    symbols: readonly string[],
    timeframe: string,
    start: Date,
    end: Date,
  ) => Effect.Effect<
    readonly {
      symbol: string;
      count: number;
      earliest: Date | null;
      latest: Date | null;
      expected: number;
      coveragePct: number;
      status: "complete" | "partial" | "missing";
    }[],
    MarketDataRepositoryError,
    never
  >;

  readonly ensureTables: () => Effect.Effect<
    void,
    MarketDataRepositoryError,
    never
  >;

  readonly ensureFundingRatesTable: () => Effect.Effect<
    void,
    MarketDataRepositoryError,
    never
  >;

  readonly saveFundingRates: (
    exchange: string,
    symbol: string,
    rates: readonly FundingRate[],
  ) => Effect.Effect<number, MarketDataRepositoryError, never>;

  readonly getFundingRates: (
    exchange: string,
    symbol: string,
    startTime?: Date,
    endTime?: Date,
  ) => Effect.Effect<readonly FundingRate[], MarketDataRepositoryError, never>;

  readonly getLatestFundingRateBefore: (
    exchange: string,
    symbol: string,
    timestamp: Date,
  ) => Effect.Effect<FundingRate | null, MarketDataRepositoryError, never>;

  readonly deleteFundingRates: (
    exchange: string,
    symbol: string,
  ) => Effect.Effect<number, MarketDataRepositoryError, never>;
}

export const MarketDataRepository =
  Context.Service<MarketDataRepositoryService>("MarketDataRepository");

// ---------------------------------------------------------------------------
// SQLite implementation
// ---------------------------------------------------------------------------

const ensureTablesSQL = `
CREATE TABLE IF NOT EXISTS exchanges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  api_url TEXT NOT NULL DEFAULT '',
  is_active INTEGER DEFAULT 1,
  last_ping DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS trading_pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT UNIQUE NOT NULL,
  base_currency TEXT NOT NULL DEFAULT '',
  quote_currency TEXT NOT NULL DEFAULT '',
  is_futures INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  volume_24h REAL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS market_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exchange_id INTEGER REFERENCES exchanges(id),
  trading_pair_id INTEGER REFERENCES trading_pairs(id),
  price REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  bid REAL,
  ask REAL,
  high_24h REAL,
  low_24h REAL,
  volume_24h REAL,
  timestamp DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_market_data_timestamp ON market_data(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_market_data_exchange_pair ON market_data(exchange_id, trading_pair_id);

CREATE TABLE IF NOT EXISTS ohlcv_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exchange_id INTEGER NOT NULL REFERENCES exchanges(id),
  trading_pair_id INTEGER NOT NULL REFERENCES trading_pairs(id),
  timeframe TEXT NOT NULL,
  open_price REAL NOT NULL,
  high_price REAL NOT NULL,
  low_price REAL NOT NULL,
  close_price REAL NOT NULL,
  volume REAL NOT NULL,
  timestamp DATETIME NOT NULL,
  UNIQUE(exchange_id, trading_pair_id, timeframe, timestamp)
);

CREATE TABLE IF NOT EXISTS funding_rates (
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  funding_rate REAL NOT NULL,
  timestamp DATETIME NOT NULL,
  PRIMARY KEY (exchange, symbol, timestamp)
);

-- Redundant indexes dropped (measured: idx_ohlcv_timestamp alone cost
-- ~64 B/row ≈ 338 MB at 5.25M rows; the UNIQUE autoindex already serves
-- every (exchange, pair, timeframe, timestamp) lookup, and timestamp-DESC
-- funding scans backward-scan the PK):
DROP INDEX IF EXISTS idx_ohlcv_pair_timeframe;
DROP INDEX IF EXISTS idx_ohlcv_timestamp;
DROP INDEX IF EXISTS idx_funding_rates_timestamp;
`;

export class MarketDataRepositorySQLite implements MarketDataRepositoryService {
  constructor(private readonly db: Database) {}

  /** DDL bootstrap runs once per instance (engines call it per iteration). */
  private tablesReady = false;

  ensureTables(): Effect.Effect<void, MarketDataRepositoryError, never> {
    if (this.tablesReady) return Effect.void;
    return Effect.try({
      try: () => {
        if (this.tablesReady) return;
        // Allow concurrent reads while one writer updates the DB, and wait
        // briefly instead of failing immediately when the DB is locked.
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA busy_timeout = 5000;");

        this.db.exec(ensureTablesSQL);
        this.tablesReady = true;
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to create market-data tables: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  ensureFundingRatesTable(): Effect.Effect<
    void,
    MarketDataRepositoryError,
    never
  > {
    return Effect.try({
      try: () => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS funding_rates (
            exchange TEXT NOT NULL,
            symbol TEXT NOT NULL,
            funding_rate REAL NOT NULL,
            timestamp DATETIME NOT NULL,
            PRIMARY KEY (exchange, symbol, timestamp)
          );
          DROP INDEX IF EXISTS idx_funding_rates_timestamp;
        `);
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to create funding_rates table: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  saveFundingRates(
    exchange: string,
    symbol: string,
    rates: readonly FundingRate[],
  ): Effect.Effect<number, MarketDataRepositoryError, never> {
    if (rates.length === 0) {
      return Effect.succeed(0);
    }
    const db = this.db;
    return Effect.try({
      try: () => {
        const insert = db.query(
          `INSERT OR IGNORE INTO funding_rates (exchange, symbol, funding_rate, timestamp)
           VALUES (?, ?, ?, ?)`,
        );
        // Single savepoint for the batch (see saveCandles): per-row
        // autocommits dominate for multi-hundred-row funding backfills.
        let saved = 0;
        db.exec("SAVEPOINT save_funding_rates");
        try {
          for (const r of rates) {
            const result = insert.run(
              exchange,
              symbol,
              r.fundingRate,
              r.timestamp.toISOString(),
            );
            saved += Number(result.changes);
          }
          db.exec("RELEASE save_funding_rates");
        } catch (err) {
          db.exec("ROLLBACK TO save_funding_rates");
          db.exec("RELEASE save_funding_rates");
          throw err;
        }
        return saved;
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to save funding rates: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  getFundingRates(
    exchange: string,
    symbol: string,
    startTime?: Date,
    endTime?: Date,
  ): Effect.Effect<readonly FundingRate[], MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.try({
      try: () => {
        const conditions: string[] = ["exchange = ?", "symbol = ?"];
        const params: (string | number)[] = [exchange, symbol];
        if (startTime) {
          conditions.push("timestamp >= ?");
          params.push(startTime.toISOString());
        }
        if (endTime) {
          conditions.push("timestamp <= ?");
          params.push(endTime.toISOString());
        }
        const sql = `SELECT funding_rate, timestamp
                     FROM funding_rates
                     WHERE ${conditions.join(" AND ")}
                     ORDER BY timestamp ASC`;
        const rows = db.query(sql).all(...params) as Array<{
          funding_rate: number;
          timestamp: string;
        }>;
        return rows.map((r): FundingRate => ({
          exchange,
          symbol,
          fundingRate: r.funding_rate,
          timestamp: new Date(r.timestamp),
        }));
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to load funding rates: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  getLatestFundingRateBefore(
    exchange: string,
    symbol: string,
    timestamp: Date,
  ): Effect.Effect<FundingRate | null, MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.try({
      try: () => {
        const row = db
          .query(
            `SELECT funding_rate, timestamp
             FROM funding_rates
             WHERE exchange = ? AND symbol = ? AND timestamp <= ?
             ORDER BY timestamp DESC
             LIMIT 1`,
          )
          .get(exchange, symbol, timestamp.toISOString()) as {
          funding_rate: number;
          timestamp: string;
        } | null;
        if (!row) return null;
        return {
          exchange,
          symbol,
          fundingRate: row.funding_rate,
          timestamp: new Date(row.timestamp),
        };
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to load latest funding rate: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  deleteFundingRates(
    exchange: string,
    symbol: string,
  ): Effect.Effect<number, MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.try({
      try: () => {
        const result = db
          .query("DELETE FROM funding_rates WHERE exchange = ? AND symbol = ?")
          .run(exchange, symbol);
        return Number(result.changes);
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Failed to delete funding rates: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  }

  saveTick(tick: Tick): Effect.Effect<void, MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* getOrCreateExchange(tick.exchange, db);
      const pairId = yield* getOrCreateTradingPair(tick.symbol, exchangeId, db);

      const insert = db.query(
        `INSERT INTO market_data (exchange_id, trading_pair_id, price, volume, bid, ask, high_24h, low_24h, volume_24h, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      return yield* Effect.try({
        try: () => {
          insert.run(
            exchangeId,
            pairId,
            tick.price,
            tick.volume,
            tick.bid ?? null,
            tick.ask ?? null,
            tick.high24h ?? null,
            tick.low24h ?? null,
            tick.volume24h ?? null,
            tick.timestamp.toISOString(),
          );
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to save tick: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  saveCandles(
    candles: readonly Candle[],
  ): Effect.Effect<number, MarketDataRepositoryError, never> {
    if (candles.length === 0) {
      return Effect.succeed(0);
    }

    const first = candles[0];
    const mixed = candles.some(
      (c) =>
        c.exchange !== first.exchange ||
        c.symbol !== first.symbol ||
        c.timeframe !== first.timeframe,
    );
    if (mixed) {
      return Effect.fail(
        new MarketDataRepositoryError(
          "saveCandles: all candles must share the same exchange, symbol, and timeframe",
        ),
      );
    }

    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* getOrCreateExchange(candles[0].exchange, db);
      const pairId = yield* getOrCreateTradingPair(
        candles[0].symbol,
        exchangeId,
        db,
      );

      return yield* Effect.try({
        try: () => {
          // One savepoint + multi-row VALUES per chunk instead of an
          // autocommit per row: a 50k-candle backfill drops from ~1s of
          // per-row WAL syncs to a single commit (~30-60x). SAVEPOINT (not
          // BEGIN) composes with any caller transaction.
          let saved = 0;
          const CHUNK = 500;
          db.exec("SAVEPOINT save_candles");
          try {
            for (let i = 0; i < candles.length; i += CHUNK) {
              const chunk = candles.slice(i, i + CHUNK);
              const placeholders = chunk
                .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?)")
                .join(", ");
              const params: Array<string | number> = [];
              for (const c of chunk) {
                params.push(
                  exchangeId,
                  pairId,
                  c.timeframe,
                  c.open,
                  c.high,
                  c.low,
                  c.close,
                  c.volume,
                  c.timestamp.toISOString(),
                );
              }
              const result = db
                .query(
                  `INSERT OR IGNORE INTO ohlcv_data
                   (exchange_id, trading_pair_id, timeframe, open_price, high_price, low_price, close_price, volume, timestamp)
                   VALUES ${placeholders}`,
                )
                .run(...params);
              saved += Number(result.changes);
            }
            db.exec("RELEASE save_candles");
          } catch (err) {
            db.exec("ROLLBACK TO save_candles");
            db.exec("RELEASE save_candles");
            throw err;
          }
          return saved;
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to save candles: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  getCandles(
    query: CandleQuery,
  ): Effect.Effect<readonly Candle[], MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(query.exchange, db);
      if (exchangeId === null) return [];
      const pairId = yield* findTradingPairId(query.symbol, exchangeId, db);
      if (pairId === null) return [];

      const conditions: string[] = [
        "exchange_id = ?",
        "trading_pair_id = ?",
        "timeframe = ?",
      ];
      const params: (string | number)[] = [exchangeId, pairId, query.timeframe];

      if (query.from) {
        conditions.push("timestamp >= ?");
        params.push(query.from.toISOString());
      }
      if (query.to) {
        conditions.push("timestamp <= ?");
        params.push(query.to.toISOString());
      }

      const sql = `SELECT open_price, high_price, low_price, close_price, volume, timestamp
                   FROM ohlcv_data
                   WHERE ${conditions.join(" AND ")}
                   ORDER BY timestamp DESC
                   ${query.limit ? "LIMIT ?" : ""}`;
      if (query.limit) params.push(query.limit);

      return yield* Effect.try({
        try: () => {
          const rows = db.query(sql).all(...params) as Array<{
            open_price: number;
            high_price: number;
            low_price: number;
            close_price: number;
            volume: number;
            timestamp: string;
          }>;

          return rows.reverse().map((r): Candle => ({
            exchange: query.exchange,
            symbol: query.symbol,
            timeframe: query.timeframe,
            open: r.open_price,
            high: r.high_price,
            low: r.low_price,
            close: r.close_price,
            volume: r.volume,
            timestamp: new Date(r.timestamp),
          }));
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to load candles: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  getLatestTick(
    exchange: string,
    symbol: string,
  ): Effect.Effect<Tick | null, MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);
      if (exchangeId === null) return null;
      const pairId = yield* findTradingPairId(symbol, exchangeId, db);
      if (pairId === null) return null;

      return yield* Effect.try({
        try: () => {
          const row = db
            .query(
              `SELECT price, volume, bid, ask, high_24h, low_24h, volume_24h, timestamp
               FROM market_data
               WHERE exchange_id = ? AND trading_pair_id = ?
               ORDER BY timestamp DESC
               LIMIT 1`,
            )
            .get(exchangeId, pairId) as {
            price: number;
            volume: number;
            bid: number | null;
            ask: number | null;
            high_24h: number | null;
            low_24h: number | null;
            volume_24h: number | null;
            timestamp: string;
          } | null;

          if (!row) return null;

          return {
            exchange,
            symbol,
            price: row.price,
            volume: row.volume,
            bid: row.bid ?? undefined,
            ask: row.ask ?? undefined,
            high24h: row.high_24h ?? undefined,
            low24h: row.low_24h ?? undefined,
            volume24h: row.volume_24h ?? undefined,
            timestamp: new Date(row.timestamp),
          };
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to load latest tick: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  listSymbols(
    exchange: string,
    timeframe: string,
    minCandles = 100,
  ): Effect.Effect<readonly string[], MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);
      if (exchangeId === null) return [];

      return yield* Effect.try({
        try: () => {
          const rows = db
            .query(
              `SELECT tp.symbol, COUNT(o.id) AS candle_count
               FROM ohlcv_data o
               JOIN trading_pairs tp ON o.trading_pair_id = tp.id
               WHERE o.exchange_id = ? AND o.timeframe = ?
               GROUP BY tp.symbol
               HAVING candle_count >= ?
               ORDER BY candle_count DESC`,
            )
            .all(exchangeId, timeframe, minCandles) as Array<{
            symbol: string;
            candle_count: number;
          }>;

          return rows.map((r) => r.symbol);
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to list symbols: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  listSymbolsByCandleCount(
    exchange: string,
    timeframe: string,
    _minCandles: number,
  ): Effect.Effect<
    readonly { symbol: string; count: number }[],
    MarketDataRepositoryError,
    never
  > {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);
      if (exchangeId === null) return [];

      return yield* Effect.try({
        try: () => {
          const rows = db
            .query(
              `SELECT tp.symbol, COUNT(o.id) AS candle_count
               FROM ohlcv_data o
               JOIN trading_pairs tp ON o.trading_pair_id = tp.id
               WHERE o.exchange_id = ? AND o.timeframe = ?
               GROUP BY tp.symbol
               ORDER BY candle_count DESC`,
            )
            .all(exchangeId, timeframe) as Array<{
            symbol: string;
            candle_count: number;
          }>;

          return rows.map((r) => ({ symbol: r.symbol, count: r.candle_count }));
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to list symbols by candle count: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  deleteCandles(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<number, MarketDataRepositoryError, never> {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);
      if (exchangeId === null) return 0;
      const pairId = yield* findTradingPairId(symbol, exchangeId, db);
      if (pairId === null) return 0;

      return yield* Effect.try({
        try: () => {
          const result = db
            .query(
              `DELETE FROM ohlcv_data
               WHERE exchange_id = ? AND trading_pair_id = ? AND timeframe = ?`,
            )
            .run(exchangeId, pairId, timeframe);
          return Number(result.changes);
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to delete candles: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  getCandleRange(
    exchange: string,
    symbol: string,
    timeframe: string,
  ): Effect.Effect<
    { earliest: Date | null; latest: Date | null; count: number },
    MarketDataRepositoryError,
    never
  > {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);
      if (exchangeId === null) {
        return { earliest: null, latest: null, count: 0 };
      }
      const pairId = yield* findTradingPairId(symbol, exchangeId, db);
      if (pairId === null) {
        return { earliest: null, latest: null, count: 0 };
      }

      return yield* Effect.try({
        try: () => {
          const row = db
            .query(
              `SELECT MIN(timestamp) AS earliest, MAX(timestamp) AS latest, COUNT(*) AS count
               FROM ohlcv_data
               WHERE exchange_id = ? AND trading_pair_id = ? AND timeframe = ?`,
            )
            .get(exchangeId, pairId, timeframe) as {
            earliest: string | null;
            latest: string | null;
            count: number;
          };

          return {
            earliest: row.earliest ? new Date(row.earliest) : null,
            latest: row.latest ? new Date(row.latest) : null,
            count: row.count,
          };
        },
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to load candle range: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });
    });
  }

  getCoverageReport(
    exchange: string,
    symbols: readonly string[],
    timeframe: string,
    start: Date,
    end: Date,
  ): Effect.Effect<
    readonly {
      symbol: string;
      count: number;
      earliest: Date | null;
      latest: Date | null;
      expected: number;
      coveragePct: number;
      status: "complete" | "partial" | "missing";
    }[],
    MarketDataRepositoryError,
    never
  > {
    const db = this.db;
    return Effect.gen(function* () {
      const exchangeId = yield* findExchangeId(exchange, db);

      if (symbols.length === 0) {
        return [];
      }

      if (exchangeId === null) {
        const timeframeMs = timeframeToMs(timeframe);
        const expected = Math.max(
          0,
          Math.floor((end.getTime() - start.getTime()) / timeframeMs) + 1,
        );
        return symbols.map((symbol) => ({
          symbol,
          count: 0,
          earliest: null,
          latest: null,
          expected,
          coveragePct: 0,
          status: "missing" as const,
        }));
      }

      const placeholders = symbols.map(() => "?").join(",");
      const sql = `SELECT tp.symbol, MIN(o.timestamp) AS earliest, MAX(o.timestamp) AS latest, COUNT(o.id) AS count
         FROM ohlcv_data o
         JOIN trading_pairs tp ON o.trading_pair_id = tp.id
         WHERE o.exchange_id = ? AND o.timeframe = ? AND tp.symbol IN (${placeholders})
           AND o.timestamp >= ? AND o.timestamp <= ?
         GROUP BY tp.symbol`;
      const params: (string | number)[] = [
        exchangeId,
        timeframe,
        ...symbols,
        start.toISOString(),
        end.toISOString(),
      ];

      const rows = yield* Effect.try({
        try: () =>
          db.query(sql).all(...params) as Array<{
            symbol: string;
            earliest: string | null;
            latest: string | null;
            count: number;
          }>,
        catch: (err) =>
          new MarketDataRepositoryError(
            `Failed to load coverage report: ${err instanceof Error ? err.message : String(err)}`,
            err,
          ),
      });

      const found = new Map<
        string,
        { earliest: Date | null; latest: Date | null; count: number }
      >();
      for (const r of rows) {
        found.set(r.symbol, {
          earliest: r.earliest ? new Date(r.earliest) : null,
          latest: r.latest ? new Date(r.latest) : null,
          count: r.count,
        });
      }

      const timeframeMs = timeframeToMs(timeframe);
      const expected = Math.max(
        0,
        Math.floor((end.getTime() - start.getTime()) / timeframeMs) + 1,
      );

      return symbols.map((symbol) => {
        const data = found.get(symbol);
        const count = data?.count ?? 0;
        const coveragePct = expected > 0 ? count / expected : 0;
        const status: "complete" | "partial" | "missing" =
          coveragePct >= 1 ? "complete" : count === 0 ? "missing" : "partial";

        return {
          symbol,
          count,
          earliest: data?.earliest ?? null,
          latest: data?.latest ?? null,
          expected,
          coveragePct,
          status,
        };
      });
    });
  }
}

function timeframeToMs(timeframe: string): number {
  const value = Number.parseInt(timeframe, 10);
  const unit = timeframe.slice(-1);
  const multiplier: TimeframeMultiplier = {
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  } satisfies Record<string, number>;
  return value * (multiplier[unit] ?? 60_000);
}

function tableColumns(db: Database, table: string): ReadonlySet<string> {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as ReadonlyArray<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function displayName(name: string): string {
  return name
    .split(/[-_]/)
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join(" ");
}

function findExchangeId(
  name: string,
  db: Database,
): Effect.Effect<number | null, MarketDataRepositoryError, never> {
  return Effect.try({
    try: () => {
      const existing = db
        .query("SELECT id FROM exchanges WHERE name = ?")
        .get(name) as { id: number } | undefined;
      return existing?.id ?? null;
    },
    catch: (err) =>
      new MarketDataRepositoryError(
        `Exchange lookup failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      ),
  });
}

function findTradingPairId(
  symbol: string,
  exchangeId: number,
  db: Database,
): Effect.Effect<number | null, MarketDataRepositoryError, never> {
  return Effect.gen(function* () {
    const cols = yield* Effect.try({
      try: () => tableColumns(db, "trading_pairs"),
      catch: (err) =>
        new MarketDataRepositoryError(
          `Trading pair schema lookup failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
    const hasExchangeScope = cols.has("exchange_id");

    const variants = tradingPairSymbolVariants(symbol);
    const placeholders = variants.map(() => "?").join(",");

    // Prefer the exact symbol match over the widened variant forms. The
    // variant set is `[symbol, canonical]`; without an explicit ordering the
    // IN lookup row order is undefined, so a bare canonical row (e.g.
    // "BTC/USDT" when querying "BTC/USDT:USDT") can win and point reads at a
    // pair the requested timeframe has no data for. Order exact match first.
    const existing = yield* Effect.try({
      try: () =>
        hasExchangeScope
          ? (db
              .query(
                `SELECT id FROM trading_pairs WHERE symbol IN (${placeholders}) AND exchange_id = ?
                 ORDER BY CASE WHEN symbol = ? THEN 0 ELSE 1 END`,
              )
              .get(...variants, exchangeId, symbol) as
              | { id: number }
              | undefined)
          : (db
              .query(
                `SELECT id FROM trading_pairs WHERE symbol IN (${placeholders})
                 ORDER BY CASE WHEN symbol = ? THEN 0 ELSE 1 END`,
              )
              .get(...variants, symbol) as { id: number } | undefined),
      catch: (err) =>
        new MarketDataRepositoryError(
          `Trading pair lookup failed for ${symbol}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
    return existing?.id ?? null;
  });
}

/**
 * Build the canonical symbol variants to match rows written by different
 * recorders. A raw wire symbol ("BTCUSDT") maps to "BTC/USDT"; futures rows
 * are additionally stored under the settle-suffixed form "BTC/USDT:USDT".
 * Exact-match lookups fail against those variant forms, so readers resolve
 * across all of them (the first match wins).
 */
function tradingPairSymbolVariants(symbol: string): string[] {
  const variants = new Set<string>();
  variants.add(symbol);
  if (symbol.includes("/")) {
    // "BTC/USDT:USDT" and "BTC/USDT" both derive from the same market.
    variants.add(
      symbol.includes(":") ? symbol.split(":")[0]! : `${symbol}:USDT`,
    );
  } else if (symbol.endsWith("USDT") && !symbol.includes("/")) {
    const canonical = `${symbol.slice(0, -4)}/${symbol.slice(-4)}`;
    variants.add(canonical);
    variants.add(`${canonical}:USDT`);
  }
  return [...variants];
}

function getOrCreateExchange(
  name: string,
  db: Database,
): Effect.Effect<number, MarketDataRepositoryError, never> {
  return Effect.gen(function* () {
    const existingId = yield* findExchangeId(name, db);
    if (existingId !== null) return existingId;

    // The shared Go backend schema requires display_name and ccxt_id
    // (NOT NULL, ccxt_id UNIQUE); the slim CLI schema has neither. Adapt
    // the insert to whichever schema is present.
    return yield* Effect.try({
      try: () => {
        const cols = tableColumns(db, "exchanges");
        const names = ["name"];
        const values: Array<string> = [name];
        if (cols.has("display_name")) {
          names.push("display_name");
          values.push(displayName(name));
        }
        if (cols.has("ccxt_id")) {
          names.push("ccxt_id");
          values.push(name);
        }
        if (cols.has("api_url")) {
          names.push("api_url");
          values.push("");
        }
        const placeholders = names.map(() => "?").join(", ");
        const result = db
          .query(
            `INSERT INTO exchanges (${names.join(", ")}) VALUES (${placeholders})`,
          )
          .run(...values);
        return Number(result.lastInsertRowid);
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Exchange insert failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        ),
    });
  });
}

function getOrCreateTradingPair(
  symbol: string,
  exchangeId: number,
  db: Database,
): Effect.Effect<number, MarketDataRepositoryError, never> {
  return Effect.gen(function* () {
    const existingId = yield* findTradingPairId(symbol, exchangeId, db);
    if (existingId !== null) return existingId;

    const parts = symbol.split("/");
    const base = parts[0] ?? symbol;
    // Strip the futures settle suffix: "BTC/USDT:USDT" -> quote "USDT".
    const quote = (parts[1] ?? "").split(":")[0] ?? "";

    return yield* Effect.try({
      try: () => {
        const cols = tableColumns(db, "trading_pairs");
        const hasExchangeScope = cols.has("exchange_id");
        const result = hasExchangeScope
          ? db
              .query(
                "INSERT INTO trading_pairs (symbol, base_currency, quote_currency, exchange_id) VALUES (?, ?, ?, ?)",
              )
              .run(symbol, base, quote, exchangeId)
          : db
              .query(
                "INSERT INTO trading_pairs (symbol, base_currency, quote_currency) VALUES (?, ?, ?)",
              )
              .run(symbol, base, quote);
        return Number(result.lastInsertRowid);
      },
      catch: (err) =>
        new MarketDataRepositoryError(
          `Trading pair insert failed for ${symbol}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err,
        ),
    });
  });
}

export const MarketDataRepositorySQLiteLive = (db: Database) =>
  Layer.succeed(
    MarketDataRepository,
    new MarketDataRepositorySQLite(db) as MarketDataRepositoryService,
  );
