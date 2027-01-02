/**
 * Deflated Sharpe Ratio — selection-bias correction for a search that reports
 * its best result. The mathematical implementation is authoritative in Blood;
 * this module is the Bun adapter that validates inputs and marshals arrays
 * across the `bun:ffi` boundary.
 *
 * These functions may throw `BloodBridgeError` when the production native
 * bridge is missing, unloadable, ABI-incompatible, trapped, or poisoned by a
 * native contract violation. The CLI checks the bridge once at startup.
 *
 * UNITS — `observedSharpe` and every entry of `trialSharpes` must be Sharpe
 * ratios in the SAME per-observation period as `nObs`. Mixing annualized
 * Sharpes with a daily T inflates the z-score by roughly sqrt(252).
 *
 * @see https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2460551
 */
import {
  classifyDeflatedSharpeThroughBlood,
  deflatedSharpeThroughBlood,
  expectedMaxSharpeThroughBlood,
  inverseNormalCdfThroughBlood,
  normalCdfThroughBlood,
  probabilisticSharpeThroughBlood,
  returnMomentsThroughBlood,
  sharpeFromReturnsThroughBlood,
  type SharpVerdict,
} from "../blood/research-math.js";

export type { SharpVerdict };

/** Inverse standard normal CDF (Acklam's rational approximation). */
export function inverseNormalCdf(p: number): number {
  if (!Number.isFinite(p)) {
    throw new RangeError(`inverseNormalCdf: p must be finite, got ${p}`);
  }
  if (p <= 0 || p >= 1) {
    throw new RangeError(
      `inverseNormalCdf: p must be in (0, 1), got ${p} — the normal quantile is infinite at the bounds`,
    );
  }
  return inverseNormalCdfThroughBlood(p);
}

/** Standard normal CDF via the Blood implementation's high-accuracy erfc approximation. */
export function normalCdf(z: number): number {
  return normalCdfThroughBlood(z);
}

/**
 * Per-period Sharpe ratio of a return series. Returns `undefined` when fewer
 * than two finite observations exist or the series has zero dispersion.
 */
export function sharpeFromReturns(
  returns: readonly number[],
): number | undefined {
  return sharpeFromReturnsThroughBlood(returns);
}

/** Skewness (g1) and RAW kurtosis (g2, 3 = normal) of a return series. */
export interface ReturnMoments {
  readonly skewness: number;
  readonly kurtosis: number;
}

/** Sample skewness (g1) and RAW kurtosis (g2, 3 = normal) of a series. */
export function returnMoments(returns: readonly number[]): ReturnMoments {
  return returnMomentsThroughBlood(returns);
}

/** E[max Sharpe] under the null across `nTrials` independent trials. */
export function expectedMaxSharpe(srStd: number, nTrials: number): number {
  return expectedMaxSharpeThroughBlood(srStd, nTrials);
}

export interface DeflatedSharpeInput {
  /** Per-period Sharpe of the selected candidate. */
  readonly observedSharpe: number;
  /** Variance source: per-period Sharpe of every completed trial. */
  readonly trialSharpes: readonly number[];
  /** T — observations behind `observedSharpe`. */
  readonly nObs: number;
  /** Skewness of the candidate's returns (0 = normal). */
  readonly skewness?: number;
  /** RAW kurtosis of the candidate's returns (3 = normal). */
  readonly kurtosis?: number;
  /** Null benchmark Sharpe, same units (default 0). */
  readonly benchmarkSharpe?: number;
  /**
   * Effective independent trial count. Strongly correlated knob variants are
   * not independent trials; leaving this unset assumes the raw count, which
   * is conservative (larger N => higher SR0 => lower DSR).
   */
  readonly effectiveTrials?: number;
}

/**
 * Deflated Sharpe Ratio: P(true Sharpe > SR0) in [0, 1]. Degenerate inputs
 * reduce to the Probabilistic Sharpe Ratio against `benchmarkSharpe`.
 */
export function deflatedSharpe(input: DeflatedSharpeInput): number {
  if (!Number.isFinite(input.observedSharpe)) return 0;
  const rawN = input.trialSharpes.filter((s) => Number.isFinite(s)).length;
  const effectiveN = input.effectiveTrials ?? rawN;
  if (!Number.isFinite(effectiveN) || effectiveN < 1) {
    throw new RangeError(
      `deflatedSharpe: effectiveTrials must be finite and >= 1, got ${input.effectiveTrials}`,
    );
  }
  if (effectiveN > rawN && rawN >= 1) {
    throw new RangeError(
      `deflatedSharpe: effectiveTrials (${effectiveN}) must be <= trial count (${rawN})`,
    );
  }
  return deflatedSharpeThroughBlood(input);
}

/** Probabilistic Sharpe Ratio: P(true Sharpe > benchmark). */
export function probabilisticSharpe(input: {
  readonly observedSharpe: number;
  readonly benchmarkSharpe?: number;
  readonly nObs: number;
  readonly skewness?: number;
  readonly kurtosis?: number;
}): number {
  return probabilisticSharpeThroughBlood(input);
}

/** Traffic-light classification of a DSR value. */
export function classifyDeflatedSharpe(dsr: number): SharpVerdict {
  return classifyDeflatedSharpeThroughBlood(dsr);
}
