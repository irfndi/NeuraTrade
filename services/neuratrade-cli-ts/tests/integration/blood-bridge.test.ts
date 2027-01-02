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

function withSpoofedFloat64Tag<T extends ArrayBufferView>(view: T): T {
  Object.defineProperty(view, Symbol.toStringTag, { value: "Float64Array" });
  return view;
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

    it("requires explicit test-only enablement before loading the bridge", () => {
      const original = process.env.NEURATRADE_BLOOD_BRIDGE_ENABLE;
      delete process.env.NEURATRADE_BLOOD_BRIDGE_ENABLE;
      try {
        let failure: unknown;
        try {
          new BloodBridge();
        } catch (error) {
          failure = error;
        }
        if (!(failure instanceof BloodBridgeError)) {
          throw new Error(
            `Expected a Blood bridge error, got ${String(failure)}`,
          );
        }
        expect(failure.code).toBe("bridge_disabled");
      } finally {
        if (original === undefined) {
          delete process.env.NEURATRADE_BLOOD_BRIDGE_ENABLE;
        } else {
          process.env.NEURATRADE_BLOOD_BRIDGE_ENABLE = original;
        }
      }
    });

    it("rejects shared, resizable, and backing-aliased FFI buffers", () => {
      const aliasedBacking = new ArrayBuffer(32);
      const cases = [
        [new Float64Array(new SharedArrayBuffer(16)), new Float64Array(2)],
        [new Float64Array(2), new Float64Array(new SharedArrayBuffer(16))],
        [
          new Float64Array(new ArrayBuffer(16, { maxByteLength: 16 })),
          new Float64Array(2),
        ],
        [
          new Float64Array(2),
          new Float64Array(new ArrayBuffer(16, { maxByteLength: 16 })),
        ],
        [
          new Float64Array(aliasedBacking, 0, 2),
          new Float64Array(aliasedBacking, 16, 2),
        ],
      ];

      for (const [input, output] of cases) {
        const bridge = new BloodBridge();
        let failure: unknown;
        try {
          bridge.calculateSma(input, 1, output);
        } catch (error) {
          failure = error;
        }
        if (!(failure instanceof BloodBridgeError)) {
          throw new Error(
            `Expected a Blood bridge error, got ${String(failure)}`,
          );
        }
        expect(failure.code).toBe("invalid_request");
      }
    });

    it("rejects non-Float64Array views before entering the FFI boundary", () => {
      const wrongViews: Array<[unknown, unknown]> = [
        [new Uint8Array(16), new Float64Array(2)],
        [new Float32Array(4), new Float64Array(2)],
        [new Int32Array(4), new Float64Array(2)],
        [new DataView(new ArrayBuffer(16)), new Float64Array(2)],
        [new Float64Array(2), new Uint8Array(16)],
        [new Float64Array(2), new Float32Array(4)],
        [new Float64Array(2), new DataView(new ArrayBuffer(16))],
        [withSpoofedFloat64Tag(new Uint8Array(16)), new Float64Array(16)],
        [new Float64Array(4), withSpoofedFloat64Tag(new Uint8Array(16))],
        [[1, 2], new Float64Array(2)],
        [new Float64Array(2), { length: 2 }],
      ];

      for (const [input, output] of wrongViews) {
        const bridge = new BloodBridge();
        let failure: unknown;
        try {
          bridge.calculateSma(input as Float64Array, 1, output as Float64Array);
        } catch (error) {
          failure = error;
        }
        if (!(failure instanceof BloodBridgeError)) {
          throw new Error(
            `Expected a Blood bridge error, got ${String(failure)}`,
          );
        }
        expect(failure.code).toBe("invalid_request");
      }
    });

    it("rejects Symbol.toStringTag-spoofed views without poisoning the bridge", () => {
      const bridge = new BloodBridge();
      const spoofedInput = withSpoofedFloat64Tag(new Uint8Array(16));
      const spoofedOutput = withSpoofedFloat64Tag(new Uint8Array(16));
      const cases = [
        [spoofedInput, new Float64Array(16)],
        [new Float64Array(4), spoofedOutput],
      ] as const;

      for (const [input, output] of cases) {
        let failure: unknown;
        try {
          bridge.calculateSma(
            input as unknown as Float64Array,
            1,
            output as unknown as Float64Array,
          );
        } catch (error) {
          failure = error;
        }
        if (!(failure instanceof BloodBridgeError)) {
          throw new Error(
            `Expected a Blood bridge error, got ${String(failure)}`,
          );
        }
        expect(failure.code).toBe("invalid_request");
      }

      expect(calculateSmaThroughBlood([1, 2, 3], 2, bridge)).toEqual([
        Number.NaN,
        1.5,
        2.5,
      ]);
    });

    it("rejects undersized output without poisoning the bridge", () => {
      const bridge = new BloodBridge();
      let failure: unknown;
      try {
        bridge.calculateSma(new Float64Array([1, 2]), 1, new Float64Array(1));
      } catch (error) {
        failure = error;
      }

      if (!(failure instanceof BloodBridgeError)) {
        throw new Error(
          `Expected a Blood bridge error, got ${String(failure)}`,
        );
      }
      expect(failure.code).toBe("invalid_request");

      expect(calculateSmaThroughBlood([1, 2, 3], 2, bridge)).toEqual([
        Number.NaN,
        1.5,
        2.5,
      ]);
    });
  },
);
