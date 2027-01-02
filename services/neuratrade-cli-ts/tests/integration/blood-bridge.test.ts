import { describe, expect, it } from "bun:test";
import { BloodBridge, BloodBridgeError } from "../../src/blood/bridge.js";
import { calculateSmaThroughBlood } from "../../src/blood/indicators.js";
import { calculateSMA } from "../../src/scalping/indicators.js";

const scratch = new DataView(new ArrayBuffer(8));

function bitsOf(value: number): bigint {
  scratch.setFloat64(0, value);
  return scratch.getBigUint64(0);
}

function sameSmaValue(actual: number, expected: number): boolean {
  if (Number.isNaN(actual) && Number.isNaN(expected)) return true;
  return bitsOf(actual) === bitsOf(expected);
}

describe.skipIf(process.env.NEURATRADE_BLOOD_BRIDGE_INTEGRATION !== "1")(
  "Blood bridge integration",
  () => {
    it("calls Blood calculate_sma through bun:ffi with SMA parity to TypeScript", () => {
      const cases = [
        { values: [], period: 3 },
        { values: [1, 2, 3], period: 0 },
        { values: [10, 20], period: 3 },
        { values: [10, 20, 30], period: 2 },
        {
          values: [
            0,
            -0,
            1.5,
            -2.25,
            Number.POSITIVE_INFINITY,
            4,
            Number.NaN,
            8,
          ],
          period: 3,
        },
        {
          values: [0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 1],
          period: 2,
        },
      ];

      for (const { values, period } of cases) {
        const expected = calculateSMA(values, period);
        const actual = calculateSmaThroughBlood(values, period);
        expect(actual).toHaveLength(expected.length);
        for (const [index, expectedValue] of expected.entries()) {
          expect(sameSmaValue(actual[index], expectedValue)).toBe(true);
        }
      }
    });

    it("fails closed and poisons the bridge after a contract violation", () => {
      const bridge = new BloodBridge();
      let first: unknown;
      try {
        bridge.calculateSma(new Float64Array([1, 2]), 1, new Float64Array(1));
      } catch (error) {
        first = error;
      }

      if (!(first instanceof BloodBridgeError)) {
        throw new Error(`Expected a Blood bridge error, got ${String(first)}`);
      }
      expect(first.code).toBe("blood_error");

      let second: unknown;
      try {
        calculateSmaThroughBlood([1, 2, 3], 2, bridge);
      } catch (error) {
        second = error;
      }
      expect(second).toBe(first);
    });
  },
);
