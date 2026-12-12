import { describe, expect, it } from "bun:test";
import { applyPreset } from "./presets.js";
import type { ResolvedBacktestArgs } from "./strategy-profile.js";

describe("applyPreset", () => {
  it("allows CLI overrides to win against preset defaults", () => {
    const overrides: Partial<ResolvedBacktestArgs> = {
      symbol: "ETH/USDT",
      timeframe: "4h",
      capital: 5000,
      observedPrice: false,
      minConfidence: 0.8,
    };
    const args = applyPreset("balanced", overrides);
    expect(args.symbol).toBe("ETH/USDT");
    expect(args.timeframe).toBe("4h");
    expect(args.capital).toBe(5000);
    expect(args.observedPrice).toBe(false);
    expect(args.minConfidence).toBe(0.8);
  });

  it("conservative uses wider ATR stops and higher confidence than aggressive", () => {
    const conservative = applyPreset("conservative");
    const aggressive = applyPreset("aggressive");
    expect(conservative.atrStopMultiplier).toBeGreaterThan(
      aggressive.atrStopMultiplier,
    );
    expect(conservative.minConfidence).toBeGreaterThan(
      aggressive.minConfidence,
    );
    expect(conservative.riskPerTrade).toBeLessThanOrEqual(
      aggressive.riskPerTrade,
    );
  });
});
