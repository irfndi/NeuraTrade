import {
  BloodBridge,
  BloodBridgeError,
  resolveBloodLibraryPath,
} from "../services/neuratrade-cli-ts/src/blood/bridge.js";
import { calculateSmaThroughBlood } from "../services/neuratrade-cli-ts/src/blood/indicators.js";
import { evaluateRiskThroughBlood } from "../services/neuratrade-cli-ts/src/blood/risk-guard.js";
import { defaultRiskLimits } from "../services/neuratrade-cli-ts/src/risk/guards.js";
import { money } from "../services/neuratrade-cli-ts/src/utils/money.js";
import { calculateSMA } from "../services/neuratrade-cli-ts/src/scalping/indicators.js";

type SmaCase = {
  name: string;
  values: number[];
  period: number;
};

type SeriesComparison =
  | { equal: false; detail: string }
  | { equal: true; detail?: undefined };

const scratch = new DataView(new ArrayBuffer(8));

function bitsOf(value: number): bigint {
  scratch.setFloat64(0, value);
  return scratch.getBigUint64(0);
}

function fixedCases(): SmaCase[] {
  return [
    { name: "empty", values: [], period: 3 },
    { name: "zero-period", values: [1, 2, 3], period: 0 },
    { name: "short-series", values: [10, 20], period: 3 },
    { name: "leading-nan", values: [10, 20, 30], period: 2 },
    {
      name: "signed-special-values",
      values: [0, -0, 1.5, -2.25, Number.POSITIVE_INFINITY, 4],
      period: 3,
    },
    {
      name: "opposite-infinities",
      values: [0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 1],
      period: 2,
    },
    {
      name: "nan-input",
      values: [Number.NaN, 1, 2, 3],
      period: 2,
    },
  ];
}

function seededCases(seed: number, count: number): SmaCase[] {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const cases: SmaCase[] = [];
  for (let index = 0; index < count; index++) {
    const length = Math.floor(random() * 65);
    const period = Math.floor(random() * 13);
    const values: number[] = [];
    for (let valueIndex = 0; valueIndex < length; valueIndex++) {
      values.push((random() * 2 - 1) * 10_000 + random() / 1_000_000);
    }
    cases.push({ name: `seeded-${index}`, values, period });
  }
  return cases;
}

function sameSmaValue(actual: number, expected: number): boolean {
  if (Number.isNaN(actual) && Number.isNaN(expected)) return true;
  return bitsOf(actual) === bitsOf(expected);
}

function compareSeries(case_: SmaCase): SeriesComparison {
  const expected = calculateSMA(case_.values, case_.period);
  const actual = calculateSmaThroughBlood(case_.values, case_.period);
  if (actual.length !== expected.length) {
    return {
      equal: false,
      detail: `length blood=${actual.length} ts=${expected.length}`,
    };
  }
  for (let index = 0; index < expected.length; index++) {
    if (!sameSmaValue(actual[index], expected[index])) {
      return {
        equal: false,
        detail: `index ${index}: blood=${actual[index]} (0x${bitsOf(actual[index]).toString(16)}) ts=${expected[index]} (0x${bitsOf(expected[index]).toString(16)})`,
      };
    }
  }
  return { equal: true };
}

function checkParity(): void {
  const cases = [...fixedCases(), ...seededCases(0xc0ffee, 128)];
  let comparedPoints = 0;
  const failures: string[] = [];
  for (const case_ of cases) {
    const result = compareSeries(case_);
    comparedPoints += case_.values.length;
    if (!result.equal) failures.push(`${case_.name}: ${result.detail}`);
  }
  if (failures.length > 0) {
    throw new Error(
      `Blood bridge SMA parity failed for ${failures.length}/${cases.length} cases\n${failures.slice(0, 8).join("\n")}`,
    );
  }
  console.log(
    `blood bridge sma parity: ${cases.length}/${cases.length} cases, ${comparedPoints} input points, exact f64 bit match for non-NaN outputs and semantic NaN match with TS`,
  );
}

function expectInvalidBufferContract(
  input: Float64Array,
  output: Float64Array,
): void {
  const bridge = new BloodBridge();
  let failure: unknown;
  try {
    bridge.calculateSma(input, 1, output);
  } catch (error) {
    failure = error;
  }
  if (
    !(failure instanceof BloodBridgeError) ||
    failure.code !== "invalid_request"
  ) {
    throw new Error(
      `Blood bridge accepted a shared, resizable, or aliased buffer: ${String(failure)}`,
    );
  }
}

function expectBufferContractRejections(): void {
  const sharedInput = new Float64Array(new SharedArrayBuffer(16));
  const sharedOutput = new Float64Array(new SharedArrayBuffer(16));
  const resizableInput = new Float64Array(
    new ArrayBuffer(16, { maxByteLength: 16 }),
  );
  const resizableOutput = new Float64Array(
    new ArrayBuffer(16, { maxByteLength: 16 }),
  );
  const aliasedBacking = new ArrayBuffer(32);
  expectInvalidBufferContract(sharedInput, new Float64Array(2));
  expectInvalidBufferContract(new Float64Array(2), sharedOutput);
  expectInvalidBufferContract(resizableInput, new Float64Array(2));
  expectInvalidBufferContract(new Float64Array(2), resizableOutput);
  expectInvalidBufferContract(
    new Float64Array(aliasedBacking, 0, 2),
    new Float64Array(aliasedBacking, 16, 2),
  );
  console.log(
    "blood bridge buffer contract: shared, resizable, and backing-aliased buffers reject before entering Blood",
  );
}

function expectWrongTypedArrayRejections(): void {
  const wrongViews: Array<[unknown, unknown]> = [
    [new Uint8Array(16), new Float64Array(2)],
    [new Float32Array(4), new Float64Array(2)],
    [new Int32Array(4), new Float64Array(2)],
    [new DataView(new ArrayBuffer(16)), new Float64Array(2)],
    [new Float64Array(2), new Uint8Array(16)],
    [new Float64Array(2), new Float32Array(4)],
    [new Float64Array(2), new DataView(new ArrayBuffer(16))],
    [
      Object.defineProperty(new Uint8Array(16), Symbol.toStringTag, {
        value: "Float64Array",
      }),
      new Float64Array(16),
    ],
    [
      new Float64Array(4),
      Object.defineProperty(new Uint8Array(16), Symbol.toStringTag, {
        value: "Float64Array",
      }),
    ],
  ];
  for (const [input, output] of wrongViews) {
    const bridge = new BloodBridge();
    let failure: unknown;
    try {
      bridge.calculateSma(input as Float64Array, 1, output as Float64Array);
    } catch (error) {
      failure = error;
    }
    if (
      !(failure instanceof BloodBridgeError) ||
      failure.code !== "invalid_request"
    ) {
      throw new Error(
        `Blood bridge accepted a non-Float64Array view: ${String(failure)}`,
      );
    }
  }
  console.log(
    "blood bridge typed-array contract: non-Float64Array inputs and outputs reject before entering Blood",
  );
}

function expectSpoofedTagRejectedWithoutPoisoning(): void {
  const bridge = new BloodBridge();
  const cases: Array<[unknown, unknown]> = [
    [
      Object.defineProperty(new Uint8Array(16), Symbol.toStringTag, {
        value: "Float64Array",
      }),
      new Float64Array(16),
    ],
    [
      new Float64Array(4),
      Object.defineProperty(new Uint8Array(16), Symbol.toStringTag, {
        value: "Float64Array",
      }),
    ],
  ];
  for (const [input, output] of cases) {
    let failure: unknown;
    try {
      bridge.calculateSma(input as Float64Array, 1, output as Float64Array);
    } catch (error) {
      failure = error;
    }
    if (
      !(failure instanceof BloodBridgeError) ||
      failure.code !== "invalid_request"
    ) {
      throw new Error(
        `Blood bridge accepted a Symbol.toStringTag-spoofed view: ${String(failure)}`,
      );
    }
  }
  const recovered = calculateSmaThroughBlood([1, 2, 3], 2, bridge);
  if (recovered.length !== 3 || Number.isNaN(recovered[0]) === false) {
    throw new Error(
      `Bridge stayed poisoned after a spoofed-view rejection: ${String(recovered)}`,
    );
  }
  console.log(
    "blood bridge spoof guard: Symbol.toStringTag-spoofed views reject without poisoning later calls",
  );
}

function expectUndersizedOutputRejectedWithoutPoisoning(): void {
  const bridge = new BloodBridge();
  let first: unknown;
  try {
    bridge.calculateSma(new Float64Array([1, 2]), 1, new Float64Array(1));
  } catch (error) {
    first = error;
  }
  if (
    !(first instanceof BloodBridgeError) ||
    first.code !== "invalid_request"
  ) {
    throw new Error(
      `Undersized Blood output did not reject in TypeScript: ${String(first)}`,
    );
  }

  const recovered = calculateSmaThroughBlood([1, 2, 3], 2, bridge);
  if (recovered.length !== 3 || Number.isNaN(recovered[0]) === false) {
    throw new Error(
      `Bridge stayed poisoned after a TypeScript-side buffer rejection: ${String(recovered)}`,
    );
  }
  console.log(
    "blood bridge failure behavior: undersized output rejects in TypeScript without poisoning later calls",
  );
}

function expectRiskBridgeSmoke(): void {
  const violations = evaluateRiskThroughBlood(defaultRiskLimits(true), {
    isLive: true,
    capital: 80,
    peakCapital: 100,
    startOfDayCapital: 113,
    dailyRealizedPnl: -2.26,
    capitalDecimal: money("80"),
    peakCapitalDecimal: money("100"),
    startOfDayCapitalDecimal: money("113"),
    dailyRealizedPnlDecimal: money("-2.26"),
    tradesTodayCount: 0,
    positionValue: 1,
    symbol: "BTC/USDT",
    side: "buy",
    productType: "USDT-FUTURES",
  });
  const kinds = violations.map((violation) => violation.kind);
  if (
    kinds.join(",") !==
    "capital-below-min,drawdown-exceeds-max,daily-loss-exceeds-max"
  ) {
    throw new Error(
      `Blood risk smoke returned unexpected violations: ${kinds.join(",")}`,
    );
  }
  const dailyLoss = violations.find(
    (violation) => violation.kind === "daily-loss-exceeds-max",
  );
  if (
    dailyLoss === undefined ||
    dailyLoss.numerator !== "2.26" ||
    dailyLoss.denominator !== "113"
  ) {
    throw new Error(
      `Blood risk smoke lost exact daily-loss facts: ${JSON.stringify(dailyLoss)}`,
    );
  }
  console.log(
    "blood bridge risk smoke: exact daily-loss boundary and ordered violations verified through the production facade",
  );
}

console.log(`blood bridge library: ${resolveBloodLibraryPath()}`);
checkParity();
expectBufferContractRejections();
expectWrongTypedArrayRejections();
expectSpoofedTagRejectedWithoutPoisoning();
expectUndersizedOutputRejectedWithoutPoisoning();
expectRiskBridgeSmoke();
