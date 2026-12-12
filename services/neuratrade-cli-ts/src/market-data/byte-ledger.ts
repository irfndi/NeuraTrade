import { mkdir, rename, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";

export type ByteSurface = "bitget" | "binance" | "bybit";

export interface ByteSample {
  readonly surface: ByteSurface;
  readonly url: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly status: number;
  readonly ok: boolean;
  readonly contentEncoding?: string;
  readonly contentLength?: number | null;
}

export interface ByteEncodingAggregate {
  readonly requests: number;
  readonly responseBytes: number;
  readonly contentLengthBytes: number | null;
}

export interface ByteAggregate {
  readonly surface: ByteSurface;
  readonly host: string;
  readonly path: string;
  readonly requests: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly contentLengthBytes: number | null;
  readonly errors: number;
  readonly encodings: Readonly<Record<string, ByteEncodingAggregate>>;
}

export interface ByteLedger {
  readonly version: 1;
  readonly generatedAt: string;
  readonly totals: {
    readonly requests: number;
    readonly requestBytes: number;
    readonly responseBytes: number;
    readonly errors: number;
  };
  readonly aggregates: readonly ByteAggregate[];
}

interface MutableEncodingAggregate {
  requests: number;
  responseBytes: number;
  contentLengthBytes: number | null;
}

interface MutableAggregate {
  surface: ByteSurface;
  host: string;
  path: string;
  requests: number;
  requestBytes: number;
  responseBytes: number;
  contentLengthBytes: number | null;
  errors: number;
  encodings: Map<string, MutableEncodingAggregate>;
}

const encoder = new TextEncoder();
const FLUSH_DELAY_MS = 2_000;
const DISABLED_VALUES = new Set(["off", "0", "false", "none"]);

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

export function requestByteLength(
  url: string,
  headers: Readonly<Record<string, string>> = {},
): number {
  let bytes = utf8ByteLength(url);
  for (const [name, value] of Object.entries(headers)) {
    bytes += utf8ByteLength(name) + utf8ByteLength(value);
  }
  return bytes;
}

export function contentEncodingOf(response: Response): string {
  try {
    const raw = response.headers.get("content-encoding")?.trim().toLowerCase();
    return raw ? raw : "identity";
  } catch {
    return "identity";
  }
}

export function contentLengthOf(response: Response): number | null {
  try {
    const raw = response.headers.get("content-length")?.trim();
    if (!raw) return null;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function hostAndPath(url: string) {
  try {
    const parsed = new URL(url);
    return { host: parsed.host, path: parsed.pathname };
  } catch {
    return { host: "unknown", path: url.split("?")[0] ?? url };
  }
}

const aggregates = new Map<string, MutableAggregate>();
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushInFlight: Promise<string | null> | undefined;

function addContentLength(
  current: number | null,
  value: number | null | undefined,
): number | null {
  if (value === null || value === undefined) return current;
  return (current ?? 0) + value;
}

function byteDebugEnabled(): boolean {
  const raw = process.env.NEURATRADE_BYTE_LEDGER_DEBUG?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function scheduleFlush(): void {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    void flushByteLedger();
  }, FLUSH_DELAY_MS);
  const timer = flushTimer as { unref?: () => void };
  timer.unref?.();
}

export function recordByteSample(sample: ByteSample): void {
  const { host, path } = hostAndPath(sample.url);
  const encoding = sample.contentEncoding?.trim().toLowerCase() || "identity";
  const contentLength = sample.contentLength ?? null;
  const key = `${sample.surface}|${host}|${path}`;
  let aggregate = aggregates.get(key);
  if (aggregate === undefined) {
    aggregate = {
      surface: sample.surface,
      host,
      path,
      requests: 0,
      requestBytes: 0,
      responseBytes: 0,
      contentLengthBytes: null,
      errors: 0,
      encodings: new Map(),
    };
    aggregates.set(key, aggregate);
  }
  aggregate.requests += 1;
  aggregate.requestBytes += sample.requestBytes;
  aggregate.responseBytes += sample.responseBytes;
  aggregate.contentLengthBytes = addContentLength(
    aggregate.contentLengthBytes,
    contentLength,
  );
  if (!sample.ok) aggregate.errors += 1;

  let encodingAggregate = aggregate.encodings.get(encoding);
  if (encodingAggregate === undefined) {
    encodingAggregate = {
      requests: 0,
      responseBytes: 0,
      contentLengthBytes: null,
    };
    aggregate.encodings.set(encoding, encodingAggregate);
  }
  encodingAggregate.requests += 1;
  encodingAggregate.responseBytes += sample.responseBytes;
  encodingAggregate.contentLengthBytes = addContentLength(
    encodingAggregate.contentLengthBytes,
    contentLength,
  );

  dirty = true;
  scheduleFlush();
}

export function recordByteResponse(input: {
  readonly surface: ByteSurface;
  readonly url: string;
  readonly requestBytes: number;
  readonly response: Response;
  readonly responseBytes: number;
}): void {
  recordByteSample({
    surface: input.surface,
    url: input.url,
    requestBytes: input.requestBytes,
    responseBytes: input.responseBytes,
    status: input.response.status,
    ok: input.response.ok,
    contentEncoding: contentEncodingOf(input.response),
    contentLength: contentLengthOf(input.response),
  });
}

export function recordByteFetchError(input: {
  readonly surface: ByteSurface;
  readonly url: string;
  readonly requestBytes: number;
}): void {
  recordByteSample({
    surface: input.surface,
    url: input.url,
    requestBytes: input.requestBytes,
    responseBytes: 0,
    status: 0,
    ok: false,
    contentEncoding: "identity",
    contentLength: null,
  });
}

export async function readJsonBody<T>(
  response: Response,
  onBytes: (responseBytes: number) => void,
): Promise<T> {
  const text = await response.text();
  const responseBytes = utf8ByteLength(text);
  onBytes(responseBytes);
  return JSON.parse(text) as T;
}

export function getByteLedgerSnapshot(
  generatedAt = new Date().toISOString(),
): ByteLedger {
  const totals = { requests: 0, requestBytes: 0, responseBytes: 0, errors: 0 };
  const snapshotAggregates: ByteAggregate[] = [];
  const sorted = [...aggregates.values()].sort((a, b) => {
    const left = `${a.surface}|${a.host}|${a.path}`;
    const right = `${b.surface}|${b.host}|${b.path}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const aggregate of sorted) {
    totals.requests += aggregate.requests;
    totals.requestBytes += aggregate.requestBytes;
    totals.responseBytes += aggregate.responseBytes;
    totals.errors += aggregate.errors;
    const encodings: Record<string, ByteEncodingAggregate> = {};
    for (const [name, value] of [...aggregate.encodings.entries()].sort(
      (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    )) {
      encodings[name] = { ...value };
    }
    snapshotAggregates.push({
      surface: aggregate.surface,
      host: aggregate.host,
      path: aggregate.path,
      requests: aggregate.requests,
      requestBytes: aggregate.requestBytes,
      responseBytes: aggregate.responseBytes,
      contentLengthBytes: aggregate.contentLengthBytes,
      errors: aggregate.errors,
      encodings,
    });
  }
  return { version: 1, generatedAt, totals, aggregates: snapshotAggregates };
}

export function resetByteCounters(): void {
  aggregates.clear();
  dirty = false;
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}

function expandHome(raw: string): string {
  if (raw === "~" || raw.startsWith("~/")) {
    return nodePath.join(os.homedir(), raw.slice(1));
  }
  return raw;
}

export function resolveByteLedgerPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env.NEURATRADE_BYTE_LEDGER?.trim();
  if (explicit) {
    if (DISABLED_VALUES.has(explicit.toLowerCase())) return null;
    return expandHome(explicit);
  }
  const home = env.NEURATRADE_HOME?.trim()
    ? expandHome(env.NEURATRADE_HOME.trim())
    : nodePath.join(os.homedir(), ".neuratrade");
  return nodePath.join(home, "data", "byte-ledger.json");
}

export function flushByteLedger(): Promise<string | null> {
  if (flushInFlight !== undefined) return flushInFlight;
  flushInFlight = (async (): Promise<string | null> => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    const path = resolveByteLedgerPath();
    if (path === null || (aggregates.size === 0 && !dirty)) return null;
    const snapshot = getByteLedgerSnapshot();
    const directory = nodePath.dirname(path);
    await mkdir(directory, { recursive: true });
    const tempPath = `${path}.${process.pid}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    await rename(tempPath, path);
    dirty = false;
    if (byteDebugEnabled()) {
      console.error(`byte-ledger: wrote ${path}`);
    }
    return path;
  })()
    .catch(() => {
      if (byteDebugEnabled()) {
        console.error("byte-ledger: flush failed");
      }
      return null;
    })
    .finally(() => {
      flushInFlight = undefined;
    });
  return flushInFlight;
}
