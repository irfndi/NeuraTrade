import { Effect, Layer, Option } from "effect";
import * as S from "effect/Schema";

import {
  MarketDataGateway,
  type MarketDataGatewayService,
} from "../market-data/gateway.js";
import { MarketDataGatewayLive } from "../market-data/gateways/index.js";
import {
  runGridUniverseScan,
  DEFAULT_GRID_UNIVERSE_SEARCH_SPACE,
  type GridUniverseOptions,
  type GridUniverseResult,
} from "../scalping/grid-universe.js";
import type { UniverseWatchEnv } from "../../alchemy.run.ts";
import { CloudflareMarketDataRepositoryLive } from "./market-data-repository.ts";

const EXCHANGE = "bitget-futures";
const TIMEFRAME = "15m";
const SEED_KEY = "seed-symbols";
const WATCHLIST_KEY = "grid-whitelist";
const SCAN_STATE_KEY = "scan-state";
const FUTURES_CACHE_KEY = "futures-symbols";
const FUTURES_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Symbols evaluated per invocation. The seed universe is paged across runs so
 * each invocation stays well under the Workers Free 10 ms CPU limit (~1 ms
 * CPU per symbol) and issues one candle subrequest per symbol. With a 10-symbol
 * seed and a 4 h cron, the full pass completes in ceil(10/2) × 4 h = 20 h.
 */
export const WATCH_BATCH_SIZE = 2;

/** Cron cadence (must match CRON_SCHEDULE in `alchemy.run.ts`). */
export const CRON_INTERVAL_MS = 4 * 60 * 60 * 1000;

interface WatchlistKv {
  readonly get: (key: string) => Promise<string | null>;
  readonly put: (key: string, value: string) => Promise<void>;
}

const WhitelistEntrySchema = S.Struct({
  symbol: S.String,
  exchange: S.String,
  returnPct: S.Number,
  gridParams: S.Struct({
    gridStepPct: S.Number,
    gridMaxGrids: S.Number,
    gridPauseAfterLossBars: S.Number,
  }),
});

type WhitelistEntry = typeof WhitelistEntrySchema.Type;

const SymbolScanRecordSchema = S.Struct({
  scannedAt: S.String,
  eligible: S.Boolean,
  survivor: S.NullOr(WhitelistEntrySchema),
});

type SymbolScanRecord = typeof SymbolScanRecordSchema.Type;

const ScanStateSchema = S.Struct({
  results: S.Record(S.String, SymbolScanRecordSchema),
});

export type ScanState = typeof ScanStateSchema.Type;

type ScanResults = ScanState["results"];

const FuturesCacheSchema = S.Struct({
  fetchedAt: S.String,
  symbols: S.Array(S.String),
});

type FuturesCache = typeof FuturesCacheSchema.Type;

interface ScanBatch {
  readonly symbols: readonly string[];
}

const EMPTY_SCAN_STATE: ScanState = { results: {} };

export function parseScanState(raw: string | null): ScanState {
  if (raw === null) return EMPTY_SCAN_STATE;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return EMPTY_SCAN_STATE;
  }
  const parsed = S.decodeUnknownOption(ScanStateSchema)(decoded);
  return Option.isSome(parsed) ? parsed.value : EMPTY_SCAN_STATE;
}

function parsePreviousWhitelist(
  raw: string | null,
): Map<string, WhitelistEntry> {
  const entries = new Map<string, WhitelistEntry>();
  if (raw === null) return entries;
  try {
    const decoded = S.decodeUnknownOption(S.Array(WhitelistEntrySchema))(
      JSON.parse(raw),
    );
    if (Option.isSome(decoded)) {
      for (const entry of decoded.value) entries.set(entry.symbol, entry);
    }
  } catch {
    // Corrupt whitelist JSON is handled by the fresh scan results below.
  }
  return entries;
}

function parseFuturesCache(raw: string | null): FuturesCache | null {
  if (raw === null) return null;
  try {
    const decoded = S.decodeUnknownOption(FuturesCacheSchema)(JSON.parse(raw));
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
}

/**
 * Slice of the seed universe for one invocation, derived from the cron time
 * slot rather than a mutable cursor stored in KV. Overlapping invocations
 * (cron + manual `POST /scan`, or a retried cron) deterministically scan the
 * same batch instead of racing a read-modify-write cursor, and every seed
 * symbol is covered once per `ceil(seed / size)` slots.
 */
export function batchForSlot(
  seed: readonly string[],
  nowMs: number,
  size: number = WATCH_BATCH_SIZE,
): ScanBatch {
  if (seed.length === 0) return { symbols: [] };
  const batchSize = Math.max(1, Math.floor(size));
  const batchCount = Math.ceil(seed.length / batchSize);
  const slot = Number.isFinite(nowMs)
    ? Math.floor(nowMs / CRON_INTERVAL_MS)
    : 0;
  const batchIndex = ((slot % batchCount) + batchCount) % batchCount;
  const start = batchIndex * batchSize;
  return { symbols: seed.slice(start, start + batchSize) };
}

/**
 * P2 clever-cabin-gzk: a scan that finds zero survivors must expire the
 * previous whitelist instead of leaving it stale indefinitely.
 *
 * - WATCHLIST_META_KEY carries the freshness envelope for the whitelist:
 *   last successful scan timestamp, entry/survivor counts, and ok flag.
 * - Every successful scan writes BOTH keys, including the empty-array
 *   tombstone (`[]`) on zero survivors.
 * - GET /watchlist always returns the envelope `{ survivors, updatedAt,
 *   stale, ... }` so consumers can fail closed on stale data instead of
 *   treating former survivors as currently eligible.
 * - The scheduled handler rethrows scan errors (Cloudflare retry +
 *   observability) after a best-effort failure-status write — errors are
 *   surfaced, not swallowed.
 */
export const WATCHLIST_META_KEY = "grid-whitelist-meta";
/**
 * Fail-closed freshness window. Checked against both the last completed run
 * (`updatedAt`) and the oldest per-symbol scan folded into the whitelist
 * (`oldestScannedAt`), so a paged universe cannot advertise freshness past
 * this window when the seed is larger than one rotation.
 */
export const WHITELIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface WhitelistMeta {
  readonly updatedAt: string;
  readonly entries: number;
  readonly survivors: number;
  readonly ok: boolean;
  readonly note?: string;
  readonly error?: string;
  readonly oldestScannedAt?: string;
}

const WhitelistMetaSchema = S.Struct({
  updatedAt: S.String,
  entries: S.optional(S.Number),
  survivors: S.Number,
  ok: S.Boolean,
  note: S.optional(S.String),
  error: S.optional(S.String),
  oldestScannedAt: S.optional(S.String),
});

export interface WatchlistEnvelope {
  readonly survivors: unknown[];
  readonly updatedAt: string | null;
  readonly stale: boolean;
  readonly entries: number;
  readonly note?: string;
  readonly oldestScannedAt?: string;
}

export function parseWhitelistMeta(raw: string | null): WhitelistMeta | null {
  if (raw === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const option = S.decodeUnknownOption(WhitelistMetaSchema)(decoded);
  if (Option.isNone(option)) return null;
  const value = option.value;
  const base = {
    updatedAt: value.updatedAt,
    entries: value.entries ?? 0,
    survivors: value.survivors,
    ok: value.ok,
  } satisfies WhitelistMeta;
  const envelope: WhitelistMeta =
    value.oldestScannedAt !== undefined
      ? { ...base, oldestScannedAt: value.oldestScannedAt }
      : base;
  if (value.note !== undefined) {
    return { ...envelope, note: value.note };
  }
  if (value.error !== undefined) {
    return { ...envelope, error: value.error };
  }
  return envelope;
}

/** Fail closed: missing/invalid meta, ok=false, or older than the max age. */
export function isWhitelistStale(
  meta: WhitelistMeta | null,
  nowMs: number = Date.now(),
): boolean {
  if (meta === null || meta.ok === false) return true;
  const updatedTs = Date.parse(meta.updatedAt);
  if (Number.isNaN(updatedTs)) return true;
  const oldestTs =
    meta.oldestScannedAt === undefined
      ? updatedTs
      : Date.parse(meta.oldestScannedAt);
  if (Number.isNaN(oldestTs)) return true;
  return nowMs - Math.min(updatedTs, oldestTs) > WHITELIST_MAX_AGE_MS;
}

export function buildWatchlistEnvelope(
  survivorsRaw: string | null,
  metaRaw: string | null,
  nowMs: number = Date.now(),
) {
  let survivors: unknown[] = [];
  if (survivorsRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(survivorsRaw);
      survivors = Array.isArray(parsed) ? parsed : [];
    } catch {
      survivors = [];
    }
  }
  const meta = parseWhitelistMeta(metaRaw);
  if (meta === null) {
    if (survivorsRaw === null) {
      const fresh: WatchlistEnvelope = {
        survivors,
        updatedAt: null,
        stale: true,
        entries: 0,
        note: "no scan run yet",
      };
      return fresh;
    }
    const stale: WatchlistEnvelope = {
      survivors,
      updatedAt: null,
      stale: true,
      entries: 0,
    };
    return stale;
  }
  const baseEnvelope = {
    survivors,
    updatedAt: meta.updatedAt,
    stale: isWhitelistStale(meta, nowMs),
    entries: meta.entries,
  } satisfies WatchlistEnvelope;
  const envelope: WatchlistEnvelope =
    meta.oldestScannedAt !== undefined
      ? { ...baseEnvelope, oldestScannedAt: meta.oldestScannedAt }
      : baseEnvelope;
  if (meta.note !== undefined) {
    return { ...envelope, note: meta.note };
  }
  return envelope;
}

const DEFAULT_SEED_SYMBOLS = [
  "BTC/USDT",
  "ETH/USDT",
  "SOL/USDT",
  "ADA/USDT",
  "XRP/USDT",
  "HYPE/USDT",
  "HOME/USDT",
  "DOGE/USDT",
  "BNB/USDT",
  "LINK/USDT",
] as const;

function scanOptions(): GridUniverseOptions {
  return {
    exchange: EXCHANGE,
    timeframe: TIMEFRAME,
    initialCapital: 10000,
    // Live-fetch horizon: Bitget futures /history-candles caps at 200 per
    // request, so 500 is unreachable on the edge (SQLite local scans differ).
    minCandles: 200,
    trainWindow: 120,
    testWindow: 40,
    minProfitableWindowsPct: 60,
    minAggregateReturnPct: 0,
    feePct: 0.06,
    slippageBps: 2,
    trendFilterPeriod: 0,
    searchSpace: DEFAULT_GRID_UNIVERSE_SEARCH_SPACE,
  };
}

function readSeed(raw: string | null): string[] {
  if (raw === null) return [...DEFAULT_SEED_SYMBOLS];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? (parsed as string[])
      : [...DEFAULT_SEED_SYMBOLS];
  } catch {
    return [...DEFAULT_SEED_SYMBOLS];
  }
}

function kvPut(kv: WatchlistKv, key: string, value: string) {
  return Effect.promise(() => kv.put(key, value)).pipe(
    Effect.timeout("10 seconds"),
  );
}

/**
 * Futures-symbol list is static data: cache it in KV for days instead of
 * paying a subrequest on every cron run. On a refresh failure fall back to
 * the last cached list (or none, matching the previous fail-open filter).
 */
function loadFuturesSymbols(
  gateway: MarketDataGatewayService,
  kv: WatchlistKv,
  cached: FuturesCache | null,
) {
  const cacheAgeMs =
    cached === null ? Number.NaN : Date.now() - Date.parse(cached.fetchedAt);
  if (
    cached !== null &&
    cached.symbols.length > 0 &&
    cacheAgeMs >= 0 &&
    cacheAgeMs < FUTURES_CACHE_TTL_MS
  ) {
    return Effect.succeed(cached.symbols);
  }
  return gateway.fetchSymbols(EXCHANGE).pipe(
    Effect.tap((symbols) =>
      symbols.length > 0
        ? kvPut(
            kv,
            FUTURES_CACHE_KEY,
            JSON.stringify({
              fetchedAt: new Date().toISOString(),
              symbols,
            }),
          )
        : Effect.void,
    ),
    Effect.catch(() =>
      Effect.succeed(cached?.symbols ?? ([] as readonly string[])),
    ),
  );
}

function resolveBatchSurvivors(
  survivors: GridUniverseResult["survivors"],
  futuresSymbols: readonly string[],
): Map<string, WhitelistEntry> {
  const futuresSet = new Set(futuresSymbols);
  const canonical = (symbol: string) =>
    symbol.includes(":") ? symbol.slice(0, symbol.lastIndexOf(":")) : symbol;
  const entries = new Map<string, WhitelistEntry>();
  for (const e of survivors) {
    if (
      futuresSet.size > 0 &&
      !futuresSet.has(e.symbol) &&
      !futuresSet.has(canonical(e.symbol))
    ) {
      continue;
    }
    entries.set(e.symbol, {
      symbol: e.symbol,
      exchange: EXCHANGE,
      returnPct: e.walkForward.aggregateReturnPct,
      gridParams: {
        gridStepPct: e.bestParams.gridStepPct,
        gridMaxGrids: e.bestParams.gridMaxGrids,
        gridPauseAfterLossBars: e.bestParams.gridPauseAfterLossBars,
      },
    });
  }
  return entries;
}

function mergeScanResults(
  seed: readonly string[],
  previousResults: Readonly<Record<string, SymbolScanRecord>>,
  batchSymbols: readonly string[],
  entrySymbols: ReadonlySet<string>,
  batchSurvivors: ReadonlyMap<string, WhitelistEntry>,
  nowIso: string,
): ScanResults {
  const scannedSymbols = new Set(batchSymbols);
  const seedSet = new Set(seed);
  const results: Record<string, SymbolScanRecord> = {};
  for (const [symbol, record] of Object.entries(previousResults)) {
    if (seedSet.has(symbol) && !scannedSymbols.has(symbol)) {
      results[symbol] = record;
    }
  }
  for (const symbol of batchSymbols) {
    results[symbol] = {
      scannedAt: nowIso,
      eligible: entrySymbols.has(symbol),
      survivor: batchSurvivors.get(symbol) ?? null,
    };
  }
  return results;
}

function buildWhitelist(
  seed: readonly string[],
  results: Readonly<Record<string, SymbolScanRecord>>,
  previousWhitelist: ReadonlyMap<string, WhitelistEntry>,
): WhitelistEntry[] {
  const whitelist: WhitelistEntry[] = [];
  for (const symbol of seed) {
    const record = results[symbol];
    const entry =
      record !== undefined
        ? record.survivor
        : (previousWhitelist.get(symbol) ?? null);
    if (entry !== null) whitelist.push(entry);
  }
  return whitelist;
}

function countEligibleEntries(
  seed: readonly string[],
  results: Readonly<Record<string, SymbolScanRecord>>,
  previousWhitelist: ReadonlyMap<string, WhitelistEntry>,
): number {
  return seed.filter((symbol) => {
    const record = results[symbol];
    if (record !== undefined) return record.eligible;
    return previousWhitelist.has(symbol);
  }).length;
}

function oldestScannedAtFor(
  seed: readonly string[],
  results: Readonly<Record<string, SymbolScanRecord>>,
  previousWhitelist: ReadonlyMap<string, WhitelistEntry>,
  carriedOverScannedAt: string,
  nowIso: string,
): string {
  let oldestMs = Number.POSITIVE_INFINITY;
  const consider = (ts: string) => {
    const ms = Date.parse(ts);
    if (!Number.isNaN(ms) && ms < oldestMs) oldestMs = ms;
  };
  for (const symbol of seed) {
    const record = results[symbol];
    if (record !== undefined) consider(record.scannedAt);
    else if (previousWhitelist.has(symbol)) consider(carriedOverScannedAt);
  }
  return Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : nowIso;
}

function runScan(kv: WatchlistKv) {
  return Effect.gen(function* () {
    const [seedRaw, stateRaw, futuresRaw, previousRaw, previousMetaRaw] =
      yield* Effect.promise(() =>
        Promise.all([
          kv.get(SEED_KEY),
          kv.get(SCAN_STATE_KEY),
          kv.get(FUTURES_CACHE_KEY),
          kv.get(WATCHLIST_KEY),
          kv.get(WATCHLIST_META_KEY),
        ]),
      ).pipe(Effect.timeout("10 seconds"));

    const seed = readSeed(seedRaw);
    const previousState = parseScanState(stateRaw);
    const previousMeta = parseWhitelistMeta(previousMetaRaw);
    const batch = batchForSlot(seed, Date.now(), WATCH_BATCH_SIZE);

    const gateway = yield* MarketDataGateway;

    const result = yield* runGridUniverseScan(scanOptions()).pipe(
      Effect.provide(
        Layer.provide(
          CloudflareMarketDataRepositoryLive(batch.symbols),
          Layer.succeed(MarketDataGateway, gateway),
        ),
      ),
    );

    // Same futures-symbol guard as the local scan: drop survivors whose
    // symbol has no Bitget USDT-M futures contract (public API, no creds).
    const futuresSymbols = yield* loadFuturesSymbols(
      gateway,
      kv,
      parseFuturesCache(futuresRaw),
    );
    const batchSurvivors = resolveBatchSurvivors(
      result.survivors,
      futuresSymbols,
    );
    const previousWhitelist = parsePreviousWhitelist(previousRaw);
    const nowIso = new Date().toISOString();
    const results = mergeScanResults(
      seed,
      previousState.results,
      batch.symbols,
      new Set(result.entries.map((e) => e.symbol)),
      batchSurvivors,
      nowIso,
    );
    const whitelist = buildWhitelist(seed, results, previousWhitelist);
    const entriesCount = countEligibleEntries(seed, results, previousWhitelist);
    const oldestScannedAt = oldestScannedAtFor(
      seed,
      results,
      previousWhitelist,
      previousMeta?.updatedAt ?? nowIso,
      nowIso,
    );

    // Always persist — including the zero-survivor tombstone — so a fresh
    // empty scan expires the previous whitelist instead of leaving it stale.
    const base: WhitelistMeta = {
      updatedAt: nowIso,
      entries: entriesCount,
      survivors: whitelist.length,
      ok: true,
      oldestScannedAt,
    };
    const meta: WhitelistMeta =
      whitelist.length === 0
        ? { ...base, note: "zero-survivors-tombstone" }
        : base;
    yield* kvPut(kv, WATCHLIST_KEY, JSON.stringify(whitelist));
    yield* kvPut(kv, WATCHLIST_META_KEY, JSON.stringify(meta));
    yield* kvPut(
      kv,
      SCAN_STATE_KEY,
      JSON.stringify({ results } satisfies ScanState),
    );
    yield* Effect.log(
      `grid-universe scan: batch ${batch.symbols.length}/${seed.length} symbols, ${whitelist.length} survivors`,
    );
    return whitelist;
  }).pipe(Effect.provide(MarketDataGatewayLive));
}

function isAuthorizedRequest(request: Request, adminKey: string): boolean {
  return adminKey.length > 0 && request.headers.get("x-api-key") === adminKey;
}

function healthResponse(): Response {
  return Response.json({ status: "healthy", service: "universe-watch" });
}

function unauthorizedResponse(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

function notFoundResponse(): Response {
  return new Response("Not Found", { status: 404 });
}

async function watchlistMetaResponse(env: UniverseWatchEnv): Promise<Response> {
  const metaRaw = await env.watchlist.get(WATCHLIST_META_KEY);
  const meta = parseWhitelistMeta(metaRaw);
  if (meta === null) {
    return Response.json(
      { updatedAt: null, stale: true, note: "no scan run yet" },
      { headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    { ...meta, stale: isWhitelistStale(meta) },
    { headers: { "cache-control": "no-store" } },
  );
}

async function watchlistResponse(env: UniverseWatchEnv): Promise<Response> {
  const [raw, metaRaw] = await Promise.all([
    env.watchlist.get(WATCHLIST_KEY),
    env.watchlist.get(WATCHLIST_META_KEY),
  ]);
  return Response.json(buildWatchlistEnvelope(raw, metaRaw), {
    headers: { "cache-control": "no-store" },
  });
}

async function scanResponse(env: UniverseWatchEnv): Promise<Response> {
  try {
    const survivors = await Effect.runPromise(runScan(env.watchlist));
    const metaRaw = await env.watchlist.get(WATCHLIST_META_KEY);
    const meta = parseWhitelistMeta(metaRaw);
    return Response.json({
      scanned: true,
      survivors,
      updatedAt: meta?.updatedAt ?? null,
      stale: false,
    });
  } catch (err) {
    return Response.json(
      { scanned: false, error: String(err) },
      { status: 500 },
    );
  }
}

function isSeedPayload(symbols: unknown): symbols is ReadonlyArray<string> {
  const decoded = S.decodeUnknownOption(S.Array(S.String))(symbols);
  return (
    Option.isSome(decoded) && !decoded.value.some((s) => s.trim().length === 0)
  );
}

async function seedResponse(
  request: Request,
  env: UniverseWatchEnv,
): Promise<Response> {
  let symbols: unknown;
  try {
    symbols = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isSeedPayload(symbols)) {
    return Response.json(
      { error: "seed must be a JSON array of symbol strings" },
      { status: 400 },
    );
  }
  await env.watchlist.put(SEED_KEY, JSON.stringify(symbols));
  return Response.json({ seed: symbols.length });
}

const PUBLIC_WATCHLIST_ROUTES: ReadonlyArray<{
  readonly suffix: string;
  readonly handle: (env: UniverseWatchEnv) => Promise<Response>;
}> = [
  { suffix: "/watchlist/meta", handle: watchlistMetaResponse },
  { suffix: "/watchlist", handle: watchlistResponse },
];

export default {
  async scheduled(
    _controller: { scheduledTime: number },
    env: UniverseWatchEnv,
  ): Promise<void> {
    try {
      await Effect.runPromise(runScan(env.watchlist));
    } catch (err) {
      console.error(`cron scan failed: ${String(err)}`);
      // Best-effort failure status without clobbering the last good
      // whitelist body; then rethrow so Cloudflare surfaces the error
      // (retry + logs) instead of swallowing it.
      try {
        const previous = parseWhitelistMeta(
          await env.watchlist.get(WATCHLIST_META_KEY),
        );
        const failure: WhitelistMeta = {
          updatedAt: previous?.updatedAt ?? new Date(0).toISOString(),
          entries: previous?.entries ?? 0,
          survivors: previous?.survivors ?? 0,
          ok: false,
          error: String(err).slice(0, 500),
        };
        await env.watchlist.put(WATCHLIST_META_KEY, JSON.stringify(failure));
      } catch {
        // Meta write is best-effort; the rethrow below is what matters.
      }
      throw err;
    }
  },

  async fetch(request: Request, env: UniverseWatchEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (url.pathname.endsWith("/health")) return healthResponse();
      const route = PUBLIC_WATCHLIST_ROUTES.find((r) =>
        url.pathname.endsWith(r.suffix),
      );
      if (route !== undefined) return route.handle(env);
    }
    if (!isAuthorizedRequest(request, env.adminKey)) {
      return unauthorizedResponse();
    }
    if (request.method === "POST" && url.pathname.endsWith("/scan")) {
      return scanResponse(env);
    }
    if (request.method === "PUT" && url.pathname.endsWith("/seed")) {
      return seedResponse(request, env);
    }
    return notFoundResponse();
  },
};
