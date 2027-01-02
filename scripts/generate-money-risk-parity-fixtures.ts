import * as fc from "../services/neuratrade-cli-ts/node_modules/fast-check/lib/fast-check.js";
import {
  candleOverflow,
  domains,
  fixtures,
  header,
  observe,
  type Domain,
} from "./check-money-risk-parity.ts";

type Case = readonly [id: string, input: string];
const seed = 20270102;
const minI64 = -(2n ** 63n);
const maxI64 = 2n ** 63n - 1n;
const micros = (usdt: number) => usdt * 1_000_000;

async function generated<T>(
  arbitrary: fc.Arbitrary<T>,
  numRuns: number,
  encode: (value: T) => string,
): Promise<Case[]> {
  const cases: Case[] = [];
  await fc.assert(
    fc.property(arbitrary, (value) => {
      cases.push([
        `fc-${String(cases.length + 1).padStart(2, "0")}`,
        encode(value),
      ]);
    }),
    { seed, numRuns },
  );
  return cases;
}

const moneyCases: Case[] = [
  ["zero", "micros:0"],
  ["whole-zero", "whole:0"],
  ["null-to-zero", "null"],
  ["undefined-to-zero", "undefined"],
  ["negative-sub-half-cent", "micros:-4999"],
  ["negative-half-cent", "micros:-5000"],
  ["positive-half-cent", "micros:5000"],
  ["round-up", "micros:49499999"],
  ["negative-round-away", "micros:-49499999"],
  ["max-micros", `micros:${maxI64}`],
  ["min-micros", `micros:${minI64}`],
  ["max-whole-input", `whole:${maxI64}`],
  ["min-whole-input", `whole:${minI64}`],
  ["positive-last-whole", "whole:9223372036854"],
  ["negative-last-whole", "whole:-9223372036854"],
  ["positive-first-overflow", "whole:9223372036855"],
  ["negative-first-overflow", "whole:-9223372036855"],
  ...(await generated(
    fc.bigInt({ min: minI64, max: maxI64 }),
    15,
    (n) => `micros:${n}`,
  )),
  ...(
    await generated(
      fc.oneof(
        fc.bigInt({ min: 9223372036800n, max: 9223372036900n }),
        fc.bigInt({ min: -9223372036900n, max: -9223372036800n }),
      ),
      15,
      (n) => `whole:${n}`,
    )
  ).map(([id, input]) => [`whole-${id}`, input] as const),
];

function candle(ts: number, close: bigint, open = close, volume = 0n): string {
  const [low, high] = open < close ? [open, close] : [close, open];
  return [ts, open, high, low, close, volume].join(":");
}
const t = Date.UTC(2026, 0, 1);
const first = candle(t, 101n, 100n, 999n);
const second = candle(t + 60_000, 102n);
const third = candle(t + 120_000, 103n);
const candleCases: Case[] = [
  ["empty", "-"],
  ["single", first],
  ["already-sorted", [first, second, third].join(";")],
  ["reverse-sorted", [third, second, first].join(";")],
  [
    "duplicate-timestamps",
    [third, second, first, candle(t + 120_000, 104n)].join(";"),
  ],
  [
    "negative-and-zero-prices",
    [candle(t + 60_000, 0n), candle(t, -1n)].join(";"),
  ],
  [
    "i64-price-extrema",
    [candle(t + 60_000, maxI64), candle(t, minI64)].join(";"),
  ],
  ["i64-min-price", candle(t, minI64)],
  ["i64-near-max-price", candle(t, maxI64 - 2_047n)],
  ...(await generated(
    fc.array(
      fc.tuple(
        fc.integer({ min: 0, max: 6 }),
        fc.bigInt({ min: -100_000_000n, max: 100_000_000n }),
        fc.bigInt({ min: -100_000_000n, max: 100_000_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
      ),
      { maxLength: 8 },
    ),
    20,
    (rows) =>
      rows
        .map(([step, close, open, volume]) =>
          candle(t + step * 60_000, close, open, volume),
        )
        .join(";") || "-",
  )),
];

const baseRisk = {
  capital: micros(113),
  peak: micros(113),
  dayStart: micros(113),
  pnl: 0,
  position: micros(5),
  notional: micros(5),
  minOrderable: 0,
  leverage: 1 as number | "-",
  live: 0,
  dailyCount: 0,
  symbol: "BTC/USDT",
  product: "USDT-FUTURES",
  windowCount: 0,
  gross: 0,
  fees: 0,
  floor: micros(100),
  maxPosition: 10,
  maxNotional: 100,
  maxDrawdown: 15,
  maxDailyLoss: 2,
  liveEnabled: 1,
  maxDailyCount: 10,
  symbols: "-",
  products: "USDT-FUTURES",
  maxLeverage: 10 as number | "-",
  maxWindowCount: 25,
  maxFeeShare: 5000,
};
type RiskOverrides = Partial<typeof baseRisk>;
const riskInput = (overrides: RiskOverrides): string =>
  Object.values({ ...baseRisk, ...overrides }).join(",");
const riskAt = (capital: number): RiskOverrides => ({
  capital,
  peak: capital,
  dayStart: capital,
});
const drawdownAt = (capital: number): RiskOverrides => ({
  ...riskAt(capital),
  peak: micros(100),
  floor: 0,
});
const dailyLossAt = (pnl: number): RiskOverrides => ({
  pnl,
  capital: micros(113) + pnl,
});
const riskEdges: [string, RiskOverrides][] = [
  ["allowed", {}],
  ["capital-below-min", riskAt(99_995_001)],
  ["capital-at-min", riskAt(micros(100))],
  ["capital-above-min", riskAt(100_000_001)],
  ["drawdown-15-00", drawdownAt(85_000_000)],
  ["drawdown-15-01", drawdownAt(84_990_000)],
  ["drawdown-15-99", drawdownAt(84_010_000)],
  ["drawdown-16-00", drawdownAt(84_000_000)],
  ["daily-loss-2-25", dailyLossAt(-2_250_000)],
  ["daily-loss-2-26", dailyLossAt(-2_260_000)],
  ["daily-loss-2-27", dailyLossAt(-2_270_000)],
  ["daily-loss-truncated-over-cap", dailyLossAt(-3_390_000)],
  ["realized-loss-not-equity-loss", { pnl: -3_390_000 }],
  ["equity-loss-not-realized-loss", { capital: micros(109) }],
  ["zero-day-start", { dayStart: 0 }],
  ["negative-day-start", { dayStart: -1 }],
  ["zero-capital", { capital: 0, peak: 0, floor: 0 }],
  ["negative-capital", { capital: -1, peak: 0, floor: 0 }],
  [
    "zero-leverage",
    { ...riskAt(micros(100)), leverage: 0, position: 10_010_000 },
  ],
  [
    "negative-leverage",
    { ...riskAt(micros(100)), leverage: -1, position: micros(11) },
  ],
  ["position-at-cap", { ...riskAt(micros(100)), position: micros(10) }],
  [
    "notional-fraction-over-cap",
    { ...riskAt(micros(100)), notional: 100_010_000 },
  ],
  [
    "notional-whole-over-cap",
    { ...riskAt(micros(100)), notional: micros(101) },
  ],
  [
    "min-orderable-at-cap",
    { ...riskAt(micros(100)), minOrderable: micros(20), leverage: 2 },
  ],
  [
    "min-orderable-fraction-over-cap",
    { ...riskAt(micros(100)), minOrderable: 20_020_000, leverage: 2 },
  ],
  [
    "min-orderable-whole-over-cap",
    { ...riskAt(micros(100)), minOrderable: micros(22), leverage: 2 },
  ],
  ["missing-product-type", { product: "-" }],
  ["disallowed-product-type", { product: "SPOT" }],
  ["symbol-allowed", { symbols: "ETH/USDT+BTC/USDT" }],
  ["symbol-denied", { symbols: "ETH/USDT" }],
  ["leverage-at-cap", { leverage: 10 }],
  ["leverage-above-cap", { leverage: 11 }],
  ["missing-leverage-with-zero-cap", { leverage: "-", maxLeverage: 0 }],
  ["missing-leverage-with-one-cap", { leverage: "-", maxLeverage: 1 }],
  ["live-disabled-live", { liveEnabled: 0, live: 1 }],
  ["live-disabled-paper", { liveEnabled: 0, live: 0 }],
  ["trades-today-below-cap", { dailyCount: 9 }],
  ["trades-today-at-cap", { dailyCount: 10 }],
  ["trades-today-above-cap", { dailyCount: 11 }],
  ["throughput-trades-at-cap", { windowCount: 25 }],
  ["throughput-trades-above-cap", { windowCount: 26 }],
  ["throughput-no-activity", { gross: 0, fees: 0, maxFeeShare: 0 }],
  ["throughput-fee-share-at-cap", { gross: -100, fees: 100 }],
  ["throughput-fee-share-above-cap", { gross: -99, fees: 100 }],
  ["throughput-pure-fee", { fees: 100 }],
  ["hard-and-soft-halt", { dailyCount: 10, windowCount: 26, fees: 100 }],
];
const riskCases: Case[] = [
  ...riskEdges.map(([id, overrides]) => [id, riskInput(overrides)] as const),
  ...(await generated(
    fc.record({
      capital: fc.integer({ min: 80_000_000, max: 120_000_000 }),
      peak: fc.integer({ min: 100_000_000, max: 120_000_000 }),
      dayStart: fc.integer({ min: 95_000_000, max: 115_000_000 }),
      pnl: fc.integer({ min: -2_600_000, max: 200_000 }),
      position: fc.integer({ min: 7_000_000, max: 12_000_000 }),
      notional: fc.integer({ min: 79_000_000, max: 110_000_000 }),
      minOrderable: fc.constantFrom(0, 5_000_000, 11_000_000),
      leverage: fc.constantFrom("-" as const, 0, 1, 2, 3),
      live: fc.integer({ min: 0, max: 1 }),
      liveEnabled: fc.constantFrom(1, 1, 1, 0),
      dailyCount: fc.integer({ min: 5, max: 10 }),
      windowCount: fc.integer({ min: 20, max: 26 }),
      gross: fc.integer({ min: -5_000, max: 5_000 }),
      fees: fc.integer({ min: 0, max: 2_000 }),
      product: fc.constantFrom("USDT-FUTURES", "USDT-FUTURES", "SPOT", "-"),
    }),
    40,
    riskInput,
  )),
];

function riskParity(id: string, ts: string, rust: string): string[] {
  const [, tsHard] = ts.split("|");
  const [, rustHard, rustNotes] = rust.split("|");
  const a = tsHard ? tsHard.split(";") : [];
  const b = rustHard ? rustHard.split(";") : [];
  const tags = new Set<string>();
  if (rustNotes) {
    tags.add("throughput-channel");
    for (const note of rustNotes.split(";")) {
      const index = a.indexOf(note);
      if (index >= 0) a.splice(index, 1);
      else tags.add("throughput-value");
    }
  }
  const rules = [
    ["capital ", "capital-format"],
    ["drawdown ", "drawdown-threshold"],
    [
      "daily loss ",
      id.endsWith("not-equity-loss") || id.endsWith("not-realized-loss")
        ? "daily-loss-basis"
        : id.startsWith("daily-loss-")
          ? "daily-loss-threshold"
          : "daily-loss-basis-or-threshold",
    ],
    ["start-of-day ", "day-start-fail-closed"],
    ["position size ", "position-threshold"],
    ["notional", "notional-threshold"],
    ["minimum orderable ", "min-orderable-threshold"],
    ["throughput ", "throughput-value"],
    ["fee share ", "throughput-value"],
  ];
  for (const [prefix, tag] of rules) {
    const left = a.find((s) => s.startsWith(prefix));
    const right = b.find((s) => s.startsWith(prefix));
    if (left === right) continue;
    tags.add(
      left && right
        ? prefix === "capital "
          ? tag
          : "risk-message-format"
        : tag,
    );
  }
  const shared = a.filter((s) => b.includes(s));
  if (shared.join(";") !== b.filter((s) => a.includes(s)).join(";"))
    tags.add("risk-message-order");
  if (tags.size === 0)
    throw new Error(`Unclassified risk divergence ${id}: ${ts} vs ${rust}`);
  return [...tags];
}

function parity(domain: Domain, id: string, ts: string, rust: string): string {
  if (ts === rust) return "match";
  if (domain === "risk") return `diverge:${riskParity(id, ts, rust).join("+")}`;
  if (domain === "candles")
    return ts === candleOverflow
      ? "diverge:candle-i64-overflow"
      : "diverge:candle-number-precision";
  const [exact, render, number] = ts.split("|");
  const [rustExact, rustRender] = rust.split("|");
  if (exact !== rustExact) return "diverge:usdt-saturation";
  return `diverge:${[
    render !== rustRender && "cent-rounding",
    number !== exact && "number-precision",
  ]
    .filter(Boolean)
    .join("+")}`;
}

const cases = { money: moneyCases, candles: candleCases, risk: riskCases };
const outputs = new Map<Domain, string>();
for (const domain of domains) {
  const rows = cases[domain];
  const rust = Bun.spawnSync(
    [
      "cargo",
      "run",
      "--quiet",
      "--locked",
      "--manifest-path",
      new URL("../crates/Cargo.toml", import.meta.url).pathname,
      "-p",
      "nt-market",
      "--example",
      "parity_check",
      "--",
      "--capture",
      domain,
    ],
    {
      stdin: Buffer.from(rows.map((row) => row.join("\t")).join("\n") + "\n"),
      stderr: "inherit",
    },
  );
  if (rust.exitCode !== 0) throw new Error(`Rust capture failed for ${domain}`);
  const captured = rust.stdout.toString().trimEnd().split("\n");
  if (captured.length !== rows.length)
    throw new Error(`Wrong Rust row count for ${domain}`);
  const golden = rows.map(([id, input], index) => {
    const [rustDomain, rustId, rustExpected, extra] =
      captured[index].split("\t");
    if (
      rustDomain !== domain ||
      rustId !== id ||
      !rustExpected ||
      extra !== undefined
    ) {
      throw new Error(`Invalid Rust capture row: ${captured[index]}`);
    }
    const tsExpected = observe[domain](input);
    return [
      id,
      input,
      tsExpected,
      rustExpected,
      parity(domain, id, tsExpected, rustExpected),
    ].join("\t");
  });
  outputs.set(domain, [header, ...golden, ""].join("\n"));
}
const verify = process.argv.includes("--verify");
for (const [domain, output] of outputs) {
  const file = new URL(`${domain}.tsv`, fixtures);
  if (verify) {
    if ((await Bun.file(file).text()) !== output)
      throw new Error(`${domain}.tsv differs from capture`);
  } else {
    await Bun.write(file, output);
  }
  console.log(
    `${domain}: ${cases[domain].length} cases ${verify ? "reproduced" : "captured"}`,
  );
}
