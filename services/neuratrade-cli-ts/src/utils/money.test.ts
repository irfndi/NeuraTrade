import { describe, expect, it } from "bun:test";
import { money, toNumber } from "./money.js";

describe("money helpers", () => {
  it("rounds toNumber to the requested decimals", () => {
    const m = money(1).div(3);
    expect(toNumber(m, 4)).toBe(0.3333);
  });
});
