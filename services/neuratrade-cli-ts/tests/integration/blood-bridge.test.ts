import { describe, expect, it } from "bun:test";
import { Effect, Option, Schema as S } from "effect";
import {
  BloodBridge,
  BloodBridgeError,
  bloodRiskViolationSchema,
} from "../../src/blood/bridge.js";
import { calculateSmaThroughBlood } from "../../src/blood/indicators.js";
import { evaluateRiskThroughBlood } from "../../src/blood/risk-guard.js";
import {
  defaultRiskLimits,
  makeRiskGuard,
  type RiskContext,
} from "../../src/risk/guards.js";
import { calculateSMA } from "../../src/scalping/indicators.js";
import { money } from "../../src/utils/money.js";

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

describe("Blood bridge integration", () => {
  it("calls Blood calculate_sma through bun:ffi with SMA parity to TypeScript", () => {
    const cases = [
      { values: [], period: 3 },
      { values: [1, 2, 3], period: 0 },
      { values: [10, 20], period: 3 },
      { values: [10, 20, 30], period: 2 },
      {
        values: [0, -0, 1.5, -2.25, Number.POSITIVE_INFINITY, 4, Number.NaN, 8],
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

  it("loads the production bridge without explicit enablement", () => {
    const bridge = new BloodBridge();
    const output = new Float64Array(3);
    expect(bridge.calculateSma(new Float64Array([1, 2, 3]), 2, output)).toBe(3);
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
    const cases: Array<[unknown, unknown]> = [
      [spoofedInput, new Float64Array(16)],
      [new Float64Array(4), spoofedOutput],
    ];

    for (const [input, output] of cases) {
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
      throw new Error(`Expected a Blood bridge error, got ${String(failure)}`);
    }
    expect(failure.code).toBe("invalid_request");

    expect(calculateSmaThroughBlood([1, 2, 3], 2, bridge)).toEqual([
      Number.NaN,
      1.5,
      2.5,
    ]);
  });

  it("rejects deterministic native domain inputs without poisoning the bridge", () => {
    const bridge = new BloodBridge();
    const rejections: unknown[] = [];

    for (const invoke of [
      () => bridge.inverseNormalCdf(0, new Float64Array(1)),
      () =>
        bridge.computePerformanceMetrics(
          new Float64Array([1]),
          10_000,
          0,
          0,
          1,
          0,
          new Float64Array(8),
        ),
      () => bridge.evaluateRiskViolations(new TextEncoder().encode("{}")),
    ]) {
      try {
        invoke();
      } catch (error) {
        rejections.push(error);
      }
    }

    expect(rejections).toHaveLength(3);
    for (const rejection of rejections) {
      if (!(rejection instanceof BloodBridgeError)) {
        throw new Error(
          `Expected a Blood bridge error, got ${String(rejection)}`,
        );
      }
      expect(rejection.code).toBe("blood_error");
    }

    const output = new Float64Array(1);
    expect(bridge.normalCdf(0, output)).toBe(1);
    expect(Math.abs(output[0] - 0.5)).toBeLessThan(1e-12);
  });

  it("evaluates exact pre-trade risk decisions through the native byte ABI", () => {
    const context: RiskContext = {
      isLive: true,
      capital: 80,
      peakCapital: 100,
      startOfDayCapital: 113,
      dailyRealizedPnl: -2.26,
      capitalDecimal: money("80"),
      peakCapitalDecimal: money("100"),
      startOfDayCapitalDecimal: money("113"),
      dailyRealizedPnlDecimal: money("-2.26"),
      tradesTodayCount: 10,
      positionValue: 2_000,
      notionalValue: 10_001,
      symbol: "BTC/USDT",
      side: "buy",
      leverage: 20,
      productType: "SPOT",
      minOrderableNotional: 1_500,
      tradesInWindowCount: 26,
      windowGrossPnl: 40,
      windowFeesPaid: 60,
    };
    const violations = evaluateRiskThroughBlood(
      {
        ...defaultRiskLimits(true),
        liveTradingEnabled: false,
        maxTradesPerWindow: 25,
        maxWindowFeeShareBp: 5_000,
      },
      context,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "live_disabled",
      "capital_below_min",
      "drawdown_exceeds_max",
      "daily_loss_exceeds_max",
      "trades_today_exceeds_max",
      "position_size_exceeds_max",
      "notional_size_exceeds_max",
      "minimum_orderable_exceeds_max",
      "throughput_trades_exceeds_max",
      "fee_share_exceeds_max",
      "product_type_not_allowed",
      "leverage_exceeds_max",
    ]);
    expect(violations[3]).toMatchObject({
      kind: "daily_loss_exceeds_max",
      numerator: "2.26",
      denominator: "113",
    });
    expect(
      violations.map((violation) => Object.keys(violation).sort()),
    ).toEqual([
      ["kind"],
      ["kind", "limit", "value"],
      ["denominator", "kind", "limit", "numerator"],
      ["denominator", "kind", "limit", "numerator"],
      ["kind", "limit", "value"],
      ["kind", "limit", "value"],
      ["kind", "limit", "value"],
      ["kind", "limit", "value"],
      ["kind", "limit", "value"],
      ["kind", "limit", "value"],
      ["kind", "product_type"],
      ["kind", "limit", "value"],
    ]);
    expect(
      Option.isSome(
        S.decodeUnknownOption(bloodRiskViolationSchema)(
          { kind: "live_disabled" },
          { onExcessProperty: "error" },
        ),
      ),
    ).toBe(true);
    expect(
      Option.isSome(
        S.decodeUnknownOption(bloodRiskViolationSchema)(
          { kind: "live_disabled", value: 0 },
          { onExcessProperty: "error" },
        ),
      ),
    ).toBe(false);
    expect(
      Option.isSome(
        S.decodeUnknownOption(bloodRiskViolationSchema)(
          { kind: "capital_below_min", value: 1 },
          { onExcessProperty: "error" },
        ),
      ),
    ).toBe(false);
  });

  it("does not approve a guard check when risk input cannot cross the bridge", async () => {
    const guard = makeRiskGuard(defaultRiskLimits(true));
    let approved = false;
    const context: RiskContext = {
      isLive: true,
      capital: Number.NaN,
      peakCapital: 100,
      startOfDayCapital: 100,
      dailyRealizedPnl: 0,
      tradesTodayCount: 0,
      positionValue: 1,
      symbol: "BTC/USDT",
      side: "buy",
      productType: "USDT-FUTURES",
    };

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        yield* guard.check(context);
        approved = true;
      }).pipe(Effect.flip),
    );
    expect(failure).toBeInstanceOf(BloodBridgeError);
    expect(failure._tag).toBe("BloodBridgeError");
    expect(approved).toBe(false);
  });

  it("classifies deflated Sharpe values using the exported verdict constants", () => {
    const bridge = new BloodBridge();
    expect(bridge.classifyDeflatedSharpe(0.96)).toBe(
      bridge.sharpeVerdictCodes.robust,
    );
    expect(bridge.classifyDeflatedSharpe(0.85)).toBe(
      bridge.sharpeVerdictCodes.marginal,
    );
    expect(bridge.classifyDeflatedSharpe(0.5)).toBe(
      bridge.sharpeVerdictCodes.likelyFalsePositive,
    );
  });
});
