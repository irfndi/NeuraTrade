import { calculateSmaThroughBlood } from "../services/neuratrade-cli-ts/src/blood/indicators.js";
import { calculateSMA } from "../services/neuratrade-cli-ts/src/scalping/indicators.js";

const iterations = Number(process.argv[2] ?? 5_000);
const subprocessPath = process.argv[3] ?? "blood/neuratrade-blood-subprocess";
const values = Array.from(
  { length: 32 },
  (_, index) => 1000 + index * 1.25 + (index % 5) * 0.01,
);
const period = 5;

const protocolMagic = 0x5242544e;
const protocolVersion = 1;
const methodCalculateSma = 1;
const requestHeaderBytes = 24;
const responseHeaderBytes = 16;
const f64Bytes = 8;

function encodeSubprocessSmaRequest(
  values: readonly number[],
  smaPeriod: number,
): Uint8Array {
  const frame = new ArrayBuffer(requestHeaderBytes + values.length * f64Bytes);
  const view = new DataView(frame);
  view.setUint32(0, protocolMagic, true);
  view.setUint16(4, protocolVersion, true);
  view.setUint16(6, methodCalculateSma, true);
  view.setBigUint64(8, BigInt(values.length), true);
  view.setBigUint64(16, BigInt(smaPeriod), true);
  for (const [index, value] of values.entries()) {
    view.setFloat64(requestHeaderBytes + index * f64Bytes, value, true);
  }
  return new Uint8Array(frame);
}

function decodeSubprocessSmaResponse(frame: Uint8Array): number[] {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (
    frame.byteLength < responseHeaderBytes ||
    view.getUint32(0, true) !== protocolMagic ||
    view.getUint16(4, true) !== protocolVersion ||
    view.getUint16(6, true) !== 0
  ) {
    throw new Error("invalid subprocess SMA response frame");
  }
  const count = Number(view.getBigUint64(8, true));
  if (frame.byteLength !== responseHeaderBytes + count * f64Bytes) {
    throw new Error("subprocess SMA response length mismatch");
  }
  const values: number[] = [];
  for (let index = 0; index < count; index++) {
    values.push(view.getFloat64(responseHeaderBytes + index * f64Bytes, true));
  }
  return values;
}

class BloodSubprocess {
  private readonly process;
  private readonly reader;
  private readonly writer;
  private chunks: Uint8Array[] = [];
  private buffered = 0;

  constructor(path: string) {
    this.process = Bun.spawn([path], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    if (!this.process.stdout || !this.process.stdin) {
      throw new Error("Blood subprocess did not expose stdio pipes");
    }
    this.reader = this.process.stdout.getReader();
    this.writer = this.process.stdin;
  }

  async invoke(request: Uint8Array): Promise<Uint8Array> {
    const frame = new Uint8Array(4 + request.byteLength);
    new DataView(frame.buffer).setUint32(0, request.byteLength, true);
    frame.set(request, 4);
    await this.writer.write(frame);
    await this.writer.flush();
    const header = await this.readExact(4);
    const responseLength = new DataView(
      header.buffer,
      header.byteOffset,
      header.byteLength,
    ).getUint32(0, true);
    return this.readExact(responseLength);
  }

  close(): void {
    this.process.kill();
  }

  private async readExact(length: number): Promise<Uint8Array> {
    while (this.buffered < length) {
      const { value, done } = await this.reader.read();
      if (done) throw new Error("Blood subprocess closed stdout");
      this.chunks.push(value);
      this.buffered += value.byteLength;
    }
    const out = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      const chunk = this.chunks[0];
      const take = Math.min(chunk.byteLength, length - written);
      out.set(chunk.subarray(0, take), written);
      written += take;
      this.buffered -= take;
      if (take === chunk.byteLength) {
        this.chunks.shift();
      } else {
        this.chunks[0] = chunk.subarray(take);
      }
    }
    return out;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function measureSync(run: () => unknown, rounds = 5): number {
  for (let index = 0; index < 200; index++) run();
  const samples: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const start = performance.now();
    for (let index = 0; index < iterations; index++) run();
    const elapsedMs = performance.now() - start;
    samples.push((elapsedMs * 1_000_000) / iterations);
  }
  return median(samples);
}

async function measureAsync(
  run: () => Promise<unknown>,
  rounds = 5,
): Promise<number> {
  for (let index = 0; index < 200; index++) await run();
  const samples: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const start = performance.now();
    for (let index = 0; index < iterations; index++) await run();
    const elapsedMs = performance.now() - start;
    samples.push((elapsedMs * 1_000_000) / iterations);
  }
  return median(samples);
}

const subprocess = new BloodSubprocess(subprocessPath);
const firstFrame = await subprocess.invoke(
  encodeSubprocessSmaRequest(values, period),
);
const subprocessFirst = decodeSubprocessSmaResponse(firstFrame);
const ffiFirst = calculateSmaThroughBlood(values, period);
const tsFirst = calculateSMA(values, period);
if (JSON.stringify(subprocessFirst) !== JSON.stringify(tsFirst)) {
  throw new Error("subprocess benchmark result does not match TS baseline");
}
if (JSON.stringify(ffiFirst) !== JSON.stringify(tsFirst)) {
  throw new Error("ffi benchmark result does not match TS baseline");
}

const ffiNs = measureSync(() => calculateSmaThroughBlood(values, period));
const subprocessNs = await measureAsync(async () => {
  const response = await subprocess.invoke(
    encodeSubprocessSmaRequest(values, period),
  );
  decodeSubprocessSmaResponse(response);
});
const tsNs = measureSync(() => calculateSMA(values, period));
subprocess.close();

if (subprocessNs < ffiNs * 2) {
  throw new Error(
    `bridge latency invariant failed: subprocess ${Math.round(subprocessNs)} ns is less than 2x ffi ${Math.round(ffiNs)} ns`,
  );
}

console.log(
  JSON.stringify({
    iterations,
    rounds: 5,
    points: values.length,
    period,
    ffi_ns_per_call: Math.round(ffiNs),
    subprocess_ns_per_roundtrip: Math.round(subprocessNs),
    ts_reference_ns_per_call: Math.round(tsNs),
    subprocess_over_ffi: Number((subprocessNs / ffiNs).toFixed(1)),
  }),
);
