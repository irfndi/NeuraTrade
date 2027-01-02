import {
  BloodBridge,
  BloodBridgeError,
} from "../services/neuratrade-cli-ts/src/blood/bridge.js";
import { calculateSmaThroughBlood } from "../services/neuratrade-cli-ts/src/blood/indicators.js";
import { calculateSMA } from "../services/neuratrade-cli-ts/src/scalping/indicators.js";

type SmaCase = {
  name: string;
  values: number[];
  period: number;
};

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

function compareSeries(case_: SmaCase): { equal: boolean; detail?: string } {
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

function expectPoisonedFailure(): void {
  const bridge = new BloodBridge();
  let first: unknown;
  try {
    bridge.calculateSma(new Float64Array([1, 2]), 1, new Float64Array(1));
  } catch (error) {
    first = error;
  }
  if (!(first instanceof BloodBridgeError) || first.code !== "blood_error") {
    throw new Error(
      `Undersized Blood output did not fail closed with a Blood bridge error: ${String(first)}`,
    );
  }

  let second: unknown;
  try {
    calculateSmaThroughBlood([1, 2, 3], 2, bridge);
  } catch (error) {
    second = error;
  }
  if (second !== first) {
    throw new Error(
      `Bridge did not stay fail-closed after rejection: ${String(second)}`,
    );
  }
  console.log(
    "blood bridge failure behavior: contract violation rejects and poisons the bridge; later calls fail before entering Blood",
  );
}

checkParity();
expectPoisonedFailure();
