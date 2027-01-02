import { getBloodBridge, type BloodBridge } from "./bridge.js";

export function calculateSmaThroughBlood(
  values: readonly number[],
  period: number,
  bridge: BloodBridge = getBloodBridge(),
): number[] {
  const input = new Float64Array(values);
  const output = new Float64Array(values.length);
  const count = bridge.calculateSma(input, period, output);
  return Array.from(output.subarray(0, count));
}
