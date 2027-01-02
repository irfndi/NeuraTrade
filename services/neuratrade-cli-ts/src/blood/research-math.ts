import { getBloodBridge, type BloodBridge } from "./bridge.js";

export type SharpVerdict = "robust" | "marginal" | "likely-false-positive";

function scalarOutput(): Float64Array {
  return new Float64Array(1);
}

export function inverseNormalCdfThroughBlood(
  p: number,
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.inverseNormalCdf(p, output);
  return output[0];
}

export function normalCdfThroughBlood(
  z: number,
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.normalCdf(z, output);
  return output[0];
}

export function sharpeFromReturnsThroughBlood(
  returns: readonly number[],
  bridge: BloodBridge = getBloodBridge(),
): number | undefined {
  const output = scalarOutput();
  const defined = bridge.sharpeFromReturns(new Float64Array(returns), output);
  return defined === 1 ? output[0] : undefined;
}

export interface BloodReturnMoments {
  readonly skewness: number;
  readonly kurtosis: number;
}

export function returnMomentsThroughBlood(
  returns: readonly number[],
  bridge: BloodBridge = getBloodBridge(),
): BloodReturnMoments {
  const output = new Float64Array(2);
  bridge.returnMoments(new Float64Array(returns), output);
  return { skewness: output[0], kurtosis: output[1] };
}

export function expectedMaxSharpeThroughBlood(
  srStd: number,
  nTrials: number,
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.expectedMaxSharpe(srStd, nTrials, output);
  return output[0];
}

export function probabilisticSharpeThroughBlood(
  input: {
    readonly observedSharpe: number;
    readonly benchmarkSharpe?: number;
    readonly nObs: number;
    readonly skewness?: number;
    readonly kurtosis?: number;
  },
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.probabilisticSharpe(
    input.observedSharpe,
    input.nObs,
    input.skewness ?? 0,
    input.kurtosis ?? 3,
    input.benchmarkSharpe ?? 0,
    output,
  );
  return output[0];
}

export function deflatedSharpeThroughBlood(
  input: {
    readonly observedSharpe: number;
    readonly trialSharpes: readonly number[];
    readonly nObs: number;
    readonly skewness?: number;
    readonly kurtosis?: number;
    readonly benchmarkSharpe?: number;
    readonly effectiveTrials?: number;
  },
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.deflatedSharpe(
    input.observedSharpe,
    input.nObs,
    input.skewness ?? 0,
    input.kurtosis ?? 3,
    input.benchmarkSharpe ?? 0,
    input.effectiveTrials,
    new Float64Array(input.trialSharpes),
    output,
  );
  return output[0];
}

export function classifyDeflatedSharpeThroughBlood(
  dsr: number,
  bridge: BloodBridge = getBloodBridge(),
): SharpVerdict {
  const verdict = bridge.classifyDeflatedSharpe(dsr);
  if (verdict === bridge.sharpeVerdictCodes.robust) return "robust";
  if (verdict === bridge.sharpeVerdictCodes.marginal) return "marginal";
  return "likely-false-positive";
}

export interface BloodPerformanceMetricValues {
  readonly profitFactor: number;
  readonly expectancy: number;
  readonly averageRMultiple: number;
  readonly sortinoRatio: number;
  readonly calmarRatio: number;
  readonly maxConsecutiveLosses: number;
  readonly averageTradeDurationHours: number;
  readonly timeInMarketPct: number;
}

export interface BloodTradeMetricInput {
  readonly pnl: number;
  readonly pnlPct: number;
  readonly initialRiskPct?: number;
  readonly entryMs: number;
  readonly exitMs: number;
}

export function computePerformanceMetricsThroughBlood(
  input: {
    readonly trades: readonly BloodTradeMetricInput[];
    readonly initialCapital: number;
    readonly maxDrawdownPct: number;
    readonly totalReturnPct: number;
    readonly candleSpanMs: number;
    readonly riskFreeRate?: number;
  },
  bridge: BloodBridge = getBloodBridge(),
): BloodPerformanceMetricValues {
  const flattened = new Float64Array(input.trades.length * 5);
  for (const [index, trade] of input.trades.entries()) {
    const offset = index * 5;
    flattened[offset] = trade.pnl;
    flattened[offset + 1] = trade.pnlPct;
    flattened[offset + 2] = trade.initialRiskPct ?? Number.NaN;
    flattened[offset + 3] = trade.entryMs;
    flattened[offset + 4] = trade.exitMs;
  }
  const output = new Float64Array(8);
  bridge.computePerformanceMetrics(
    flattened,
    input.initialCapital,
    input.maxDrawdownPct,
    input.totalReturnPct,
    input.candleSpanMs,
    input.riskFreeRate ?? 0,
    output,
  );
  return {
    profitFactor: output[0],
    expectancy: output[1],
    averageRMultiple: output[2],
    sortinoRatio: output[3],
    calmarRatio: output[4],
    maxConsecutiveLosses: output[5],
    averageTradeDurationHours: output[6],
    timeInMarketPct: output[7],
  };
}

export function robustnessScoreThroughBlood(
  input: {
    readonly totalReturnPct: number;
    readonly maxDrawdownPct: number;
    readonly sharpeRatio: number;
    readonly totalTrades: number;
    readonly profitFactor: number;
    readonly expectancy: number;
  },
  bridge: BloodBridge = getBloodBridge(),
): number {
  const output = scalarOutput();
  bridge.robustnessScore(
    input.totalReturnPct,
    input.maxDrawdownPct,
    input.sharpeRatio,
    input.totalTrades,
    input.profitFactor,
    input.expectancy,
    output,
  );
  return output[0];
}
