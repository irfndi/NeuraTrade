import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { Option, Schema as S } from "effect";

export const bloodLibraryFileName = "libneuratrade-blood.so";
export const bloodAbiVersion = 1;

const bloodFfiSymbols = {
  neuratrade_blood_abi_version: { args: [], returns: FFIType.u32 },
  neuratrade_blood_calculate_sma: {
    args: [FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_inverse_normal_cdf: {
    args: [FFIType.double, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_normal_cdf: {
    args: [FFIType.double, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_sharpe_from_returns: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_return_moments: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_expected_max_sharpe: {
    args: [FFIType.double, FFIType.double, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_probabilistic_sharpe: {
    args: [
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  neuratrade_blood_deflated_sharpe: {
    args: [
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.u64,
      FFIType.double,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  neuratrade_blood_sharpe_verdict_likely_false_positive: {
    args: [],
    returns: FFIType.i64,
  },
  neuratrade_blood_sharpe_verdict_marginal: {
    args: [],
    returns: FFIType.i64,
  },
  neuratrade_blood_sharpe_verdict_robust: {
    args: [],
    returns: FFIType.i64,
  },
  neuratrade_blood_classify_deflated_sharpe: {
    args: [FFIType.double],
    returns: FFIType.i64,
  },
  neuratrade_blood_compute_performance_metrics: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  neuratrade_blood_robustness_score: {
    args: [
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.double,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  neuratrade_blood_evaluate_risk: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_evaluate_scalping: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  neuratrade_blood_evaluate_scalping_market: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  neuratrade_blood_check_rsi_exit: {
    args: [
      FFIType.u64,
      FFIType.u64,
      FFIType.double,
      FFIType.u64,
      FFIType.double,
      FFIType.double,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  blood_thread_enter: { args: [], returns: FFIType.i32 },
  blood_last_trap_code: { args: [], returns: FFIType.i32 },
} as const;

function loadBloodLibrary(libraryPath: string) {
  return dlopen(libraryPath, bloodFfiSymbols);
}

type BloodLibrary = ReturnType<typeof loadBloodLibrary>;

export interface BloodSharpeVerdictCodes {
  readonly robust: number;
  readonly marginal: number;
  readonly likelyFalsePositive: number;
}

export type BloodBridgeErrorCode =
  | "load_failed"
  | "runtime_registration_failed"
  | "unsupported_abi"
  | "ffi_call_failed"
  | "blood_trap"
  | "blood_error"
  | "invalid_request"
  | "invalid_response";

export class BloodBridgeError extends Error {
  readonly _tag = "BloodBridgeError" as const;
  readonly code: BloodBridgeErrorCode;

  constructor(
    code: BloodBridgeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BloodBridgeError";
    this.code = code;
  }
}

function sourceTreeLibraryPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolve(moduleDir, `../../../../blood/${bloodLibraryFileName}`);
}

function isCompiledBunExecutable(): boolean {
  return import.meta.url.startsWith("file:///$bunfs/");
}

export function bloodLibraryCandidates(): string[] {
  if (isCompiledBunExecutable()) {
    return [resolve(dirname(process.execPath), bloodLibraryFileName)];
  }
  return [sourceTreeLibraryPath()];
}

export function resolveBloodLibraryPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.NEURATRADE_BLOOD_LIBRARY) {
    return resolve(env.NEURATRADE_BLOOD_LIBRARY);
  }
  const candidates = bloodLibraryCandidates();
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new BloodBridgeError(
    "load_failed",
    `Blood bridge library not found; build it with 'make blood-bridge-build' or set NEURATRADE_BLOOD_LIBRARY (tried: ${candidates.join(", ")})`,
  );
}

function isFloat64Array<T extends object>(value: T): value is T & Float64Array {
  return types.isFloat64Array(value);
}

function isUint8Array<T extends object>(value: T): value is T & Uint8Array {
  return types.isUint8Array(value);
}

function requireFloat64Array<T extends object>(
  value: T,
  label: string,
): asserts value is T & Float64Array {
  if (!isFloat64Array(value)) {
    throw new BloodBridgeError(
      "invalid_request",
      `Blood ${label} must be a Float64Array`,
    );
  }
}

function f64Pointer(values: Float64Array) {
  return values.length === 0 ? null : ptr(values);
}

function usesSharedOrResizableStorage(
  values: Float64Array | Uint8Array,
): boolean {
  const buffer = values.buffer;
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    buffer instanceof SharedArrayBuffer
  ) {
    return true;
  }
  if ("resizable" in buffer && buffer.resizable === true) return true;
  return false;
}

function validateBufferContract(
  input: Float64Array | Uint8Array,
  output: Float64Array | Uint8Array,
): void {
  if (usesSharedOrResizableStorage(input)) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood input must use fixed, non-shared backing storage",
    );
  }
  if (usesSharedOrResizableStorage(output)) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood output must use fixed, non-shared backing storage",
    );
  }
  if (input.buffer === output.buffer) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood input and output must use separate backing storage",
    );
  }
}

function isDocumentedBloodError(code: bigint): boolean {
  return code === -1n || (code <= -10n && code >= -16n);
}

function bloodErrorName(code: bigint): string {
  switch (code) {
    case -1n:
      return "output buffer too small";
    case -10n:
      return "invalid probability";
    case -11n:
      return "invalid effective trial count";
    case -12n:
      return "effective trial count exceeds observed trials";
    case -13n:
      return "malformed flattened trade input";
    case -14n:
      return "malformed risk evaluation input";
    case -15n:
      return "malformed scalping evaluation input";
    case -16n:
      return "malformed scalping fact input";
    default:
      return `unknown error ${code}`;
  }
}

export const bloodRiskViolationSchema = S.Union([
  S.Struct({ kind: S.Literal("live_disabled") }),
  S.Struct({
    kind: S.Literal("capital_below_min"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("drawdown_exceeds_max"),
    numerator: S.String,
    denominator: S.String,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("start_of_day_not_positive"),
    value: S.Number,
  }),
  S.Struct({
    kind: S.Literal("daily_loss_exceeds_max"),
    numerator: S.String,
    denominator: S.String,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("trades_today_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("position_size_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("notional_size_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("minimum_orderable_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("throughput_trades_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("fee_share_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({
    kind: S.Literal("symbol_not_allowed"),
    symbol: S.String,
  }),
  S.Struct({ kind: S.Literal("product_type_unknown") }),
  S.Struct({
    kind: S.Literal("product_type_not_allowed"),
    product_type: S.String,
  }),
  S.Struct({
    kind: S.Literal("leverage_exceeds_max"),
    value: S.Number,
    limit: S.Number,
  }),
  S.Struct({ kind: S.Literal("arithmetic_failed") }),
]);

export type BloodRiskViolation = typeof bloodRiskViolationSchema.Type;
export type BloodRiskViolationKind = BloodRiskViolation["kind"];

const bloodRiskViolationsSchema = S.Array(bloodRiskViolationSchema);

export const bloodScalpingResponseSchema = S.Union([
  S.Struct({
    kind: S.Literal("exit_levels"),
    stop_loss: S.Number,
    take_profit: S.Number,
    scale_out_price: S.NullOr(S.Number),
  }),
  S.Struct({ kind: S.Literal("atr_calibration"), multiplier: S.Number }),
  S.Struct({
    kind: S.Literal("scale_out_price"),
    price: S.NullOr(S.Number),
  }),
]);

export type BloodScalpingResponse = typeof bloodScalpingResponseSchema.Type;

export class BloodBridge {
  private readonly library: BloodLibrary;
  readonly sharpeVerdictCodes: BloodSharpeVerdictCodes;
  private failure: BloodBridgeError | undefined;

  constructor(libraryPath?: string) {
    const resolvedLibraryPath = libraryPath ?? resolveBloodLibraryPath();
    try {
      this.library = loadBloodLibrary(resolvedLibraryPath);
    } catch (cause) {
      throw new BloodBridgeError(
        "load_failed",
        `Unable to load Blood bridge library at ${resolvedLibraryPath}; rebuild it with 'make blood-bridge-build' or set NEURATRADE_BLOOD_LIBRARY`,
        { cause },
      );
    }
    if (this.library.symbols.blood_thread_enter() !== 0) {
      throw new BloodBridgeError(
        "runtime_registration_failed",
        "Unable to register the Bun thread with the Blood runtime",
      );
    }
    const abiVersion = this.library.symbols.neuratrade_blood_abi_version();
    if (abiVersion !== bloodAbiVersion) {
      throw new BloodBridgeError(
        "unsupported_abi",
        `Blood bridge ABI version ${abiVersion} does not match required version ${bloodAbiVersion}`,
      );
    }
    const sharpeVerdictCodes: BloodSharpeVerdictCodes = {
      robust: Number(
        this.library.symbols.neuratrade_blood_sharpe_verdict_robust(),
      ),
      marginal: Number(
        this.library.symbols.neuratrade_blood_sharpe_verdict_marginal(),
      ),
      likelyFalsePositive: Number(
        this.library.symbols.neuratrade_blood_sharpe_verdict_likely_false_positive(),
      ),
    };
    if (new Set(Object.values(sharpeVerdictCodes)).size !== 3) {
      throw new BloodBridgeError(
        "unsupported_abi",
        "Blood bridge Sharpe verdict constants are not distinct",
      );
    }
    this.sharpeVerdictCodes = Object.freeze(sharpeVerdictCodes);
  }

  private bloodInvocationError(label: string, code: bigint): BloodBridgeError {
    const message = `Blood bridge rejected the ${label} invocation: ${bloodErrorName(code)}`;
    if (isDocumentedBloodError(code)) {
      return new BloodBridgeError("blood_error", message);
    }
    return this.poison("blood_error", message);
  }

  calculateSma(
    input: Float64Array,
    period: number,
    output: Float64Array,
  ): number {
    if (this.failure) throw this.failure;
    if (!Number.isSafeInteger(period) || period < 0) {
      throw new BloodBridgeError(
        "invalid_request",
        `Invalid SMA period ${period}`,
      );
    }
    requireFloat64Array(input, "input");
    requireFloat64Array(output, "output");
    validateBufferContract(input, output);

    const inputLength = input.length;
    const outputLength = output.length;
    const expectedCount =
      period === 0 || inputLength === 0 ? 0n : BigInt(inputLength);
    if (BigInt(outputLength) < expectedCount) {
      throw new BloodBridgeError(
        "invalid_request",
        `Blood SMA output buffer has ${outputLength} values; expected at least ${expectedCount}`,
      );
    }

    let written: bigint;
    try {
      written = this.library.symbols.neuratrade_blood_calculate_sma(
        f64Pointer(input),
        BigInt(inputLength),
        BigInt(period),
        f64Pointer(output),
        BigInt(outputLength),
      );
    } catch (cause) {
      throw this.poison(
        "ffi_call_failed",
        "Blood SMA invocation failed at the C ABI boundary",
        cause,
      );
    }

    // Native Blood exports return zero on entry/runtime traps, so only a zero
    // result needs the extra thread-local trap probe.
    if (written === 0n) {
      const trap = this.library.symbols.blood_last_trap_code();
      if (trap !== 0) {
        throw this.poison(
          "blood_trap",
          `Blood bridge trapped with code ${trap}`,
        );
      }
    }
    if (written < 0n) {
      throw this.bloodInvocationError("SMA", written);
    }
    if (written > BigInt(outputLength)) {
      throw this.poison(
        "invalid_response",
        `Blood bridge reported ${written} SMA values in a ${outputLength}-value buffer`,
      );
    }
    if (written !== expectedCount) {
      throw this.poison(
        "invalid_response",
        `Blood bridge returned ${written} SMA values; expected ${expectedCount}`,
      );
    }
    return Number(written);
  }

  private runArrayCall(
    label: string,
    output: Float64Array,
    allowedCounts: readonly bigint[],
    invoke: () => bigint,
  ): number {
    if (this.failure) throw this.failure;
    requireFloat64Array(output, `${label} output`);
    if (usesSharedOrResizableStorage(output)) {
      throw new BloodBridgeError(
        "invalid_request",
        `Blood ${label} output must use fixed, non-shared backing storage`,
      );
    }
    const minimumCount = allowedCounts.reduce(
      (minimum, count) => (count < minimum ? count : minimum),
      allowedCounts[0] ?? 0n,
    );
    if (BigInt(output.length) < minimumCount) {
      throw new BloodBridgeError(
        "invalid_request",
        `Blood ${label} output buffer has ${output.length} values; expected at least ${minimumCount}`,
      );
    }

    let written: bigint;
    try {
      written = invoke();
    } catch (cause) {
      throw this.poison(
        "ffi_call_failed",
        `Blood ${label} invocation failed at the C ABI boundary`,
        cause,
      );
    }
    if (written === 0n) {
      const trap = this.library.symbols.blood_last_trap_code();
      if (trap !== 0) {
        throw this.poison(
          "blood_trap",
          `Blood bridge trapped with code ${trap}`,
        );
      }
    }
    if (written < 0n) {
      throw this.bloodInvocationError(label, written);
    }
    if (written > BigInt(output.length)) {
      throw this.poison(
        "invalid_response",
        `Blood bridge reported ${written} ${label} values in a ${output.length}-value buffer`,
      );
    }
    if (!allowedCounts.includes(written)) {
      throw this.poison(
        "invalid_response",
        `Blood bridge returned ${written} ${label} values; expected one of ${allowedCounts.join(", ")}`,
      );
    }
    return Number(written);
  }

  private validateArrayInput(
    label: string,
    input: Float64Array,
    output: Float64Array,
  ): void {
    requireFloat64Array(input, `${label} input`);
    requireFloat64Array(output, `${label} output`);
    validateBufferContract(input, output);
  }

  inverseNormalCdf(p: number, output: Float64Array): number {
    return this.runArrayCall("inverse normal CDF", output, [1n], () =>
      this.library.symbols.neuratrade_blood_inverse_normal_cdf(
        p,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  normalCdf(z: number, output: Float64Array): number {
    return this.runArrayCall("normal CDF", output, [1n], () =>
      this.library.symbols.neuratrade_blood_normal_cdf(
        z,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  sharpeFromReturns(input: Float64Array, output: Float64Array): number {
    this.validateArrayInput("Sharpe calculation", input, output);
    return this.runArrayCall("Sharpe calculation", output, [0n, 1n], () =>
      this.library.symbols.neuratrade_blood_sharpe_from_returns(
        f64Pointer(input),
        BigInt(input.length),
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  returnMoments(input: Float64Array, output: Float64Array): number {
    this.validateArrayInput("return moments", input, output);
    return this.runArrayCall("return moments", output, [2n], () =>
      this.library.symbols.neuratrade_blood_return_moments(
        f64Pointer(input),
        BigInt(input.length),
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  expectedMaxSharpe(
    srStd: number,
    nTrials: number,
    output: Float64Array,
  ): number {
    return this.runArrayCall("expected maximum Sharpe", output, [1n], () =>
      this.library.symbols.neuratrade_blood_expected_max_sharpe(
        srStd,
        nTrials,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  probabilisticSharpe(
    observedSharpe: number,
    nObs: number,
    skewness: number,
    kurtosis: number,
    benchmarkSharpe: number,
    output: Float64Array,
  ): number {
    return this.runArrayCall("probabilistic Sharpe", output, [1n], () =>
      this.library.symbols.neuratrade_blood_probabilistic_sharpe(
        observedSharpe,
        nObs,
        skewness,
        kurtosis,
        benchmarkSharpe,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  deflatedSharpe(
    observedSharpe: number,
    nObs: number,
    skewness: number,
    kurtosis: number,
    benchmarkSharpe: number,
    effectiveTrials: number | undefined,
    trialSharpes: Float64Array,
    output: Float64Array,
  ): number {
    this.validateArrayInput("deflated Sharpe", trialSharpes, output);
    return this.runArrayCall("deflated Sharpe", output, [1n], () =>
      this.library.symbols.neuratrade_blood_deflated_sharpe(
        observedSharpe,
        nObs,
        skewness,
        kurtosis,
        benchmarkSharpe,
        effectiveTrials === undefined ? 0n : 1n,
        effectiveTrials ?? 0,
        f64Pointer(trialSharpes),
        BigInt(trialSharpes.length),
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  classifyDeflatedSharpe(dsr: number): number {
    if (this.failure) throw this.failure;
    let verdict: bigint;
    try {
      verdict =
        this.library.symbols.neuratrade_blood_classify_deflated_sharpe(dsr);
    } catch (cause) {
      throw this.poison(
        "ffi_call_failed",
        "Blood deflated Sharpe classification failed at the C ABI boundary",
        cause,
      );
    }
    if (verdict === 0n) {
      const trap = this.library.symbols.blood_last_trap_code();
      if (trap !== 0) {
        throw this.poison(
          "blood_trap",
          `Blood bridge trapped with code ${trap}`,
        );
      }
    }
    const numericVerdict = Number(verdict);
    if (!Object.values(this.sharpeVerdictCodes).includes(numericVerdict)) {
      throw this.poison(
        "invalid_response",
        `Blood bridge returned invalid deflated Sharpe verdict ${verdict}`,
      );
    }
    return numericVerdict;
  }

  computePerformanceMetrics(
    flattenedTrades: Float64Array,
    initialCapital: number,
    maxDrawdownPct: number,
    totalReturnPct: number,
    candleSpanMs: number,
    riskFreeRate: number,
    output: Float64Array,
  ): number {
    this.validateArrayInput("performance metrics", flattenedTrades, output);
    return this.runArrayCall("performance metrics", output, [8n], () =>
      this.library.symbols.neuratrade_blood_compute_performance_metrics(
        f64Pointer(flattenedTrades),
        BigInt(flattenedTrades.length),
        initialCapital,
        maxDrawdownPct,
        totalReturnPct,
        candleSpanMs,
        riskFreeRate,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  robustnessScore(
    totalReturnPct: number,
    drawdownPct: number,
    sharpeRatio: number,
    trades: number,
    profitFactor: number,
    expectancy: number,
    output: Float64Array,
  ): number {
    return this.runArrayCall("robustness score", output, [1n], () =>
      this.library.symbols.neuratrade_blood_robustness_score(
        totalReturnPct,
        drawdownPct,
        sharpeRatio,
        trades,
        profitFactor,
        expectancy,
        f64Pointer(output),
        BigInt(output.length),
      ),
    );
  }

  evaluateRiskViolations(input: Uint8Array): readonly BloodRiskViolation[] {
    if (this.failure) throw this.failure;
    if (!isUint8Array(input)) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood risk evaluation input must be a Uint8Array",
      );
    }
    if (input.length === 0) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood risk evaluation input must not be empty",
      );
    }
    if (usesSharedOrResizableStorage(input)) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood risk evaluation input must use fixed, non-shared backing storage",
      );
    }

    const maxCapacity = 1024 * 1024;
    let capacity = Math.min(
      maxCapacity,
      Math.max(4096, input.length * 4 + 1024),
    );
    for (;;) {
      const output = new Uint8Array(capacity);
      let written: bigint;
      try {
        written = this.library.symbols.neuratrade_blood_evaluate_risk(
          ptr(input),
          BigInt(input.length),
          ptr(output),
          BigInt(output.length),
        );
      } catch (cause) {
        throw this.poison(
          "ffi_call_failed",
          "Blood risk evaluation failed at the C ABI boundary",
          cause,
        );
      }
      if (written === 0n) {
        const trap = this.library.symbols.blood_last_trap_code();
        if (trap !== 0) {
          throw this.poison(
            "blood_trap",
            `Blood bridge trapped with code ${trap}`,
          );
        }
        throw this.poison(
          "invalid_response",
          "Blood risk evaluation returned an empty response",
        );
      }
      if (written === -1n) {
        if (capacity >= maxCapacity) {
          throw new BloodBridgeError(
            "blood_error",
            "Blood risk evaluation output exceeds the bridge safety bound",
          );
        }
        capacity = Math.min(maxCapacity, capacity * 4);
        continue;
      }
      if (written < 0n) {
        throw this.bloodInvocationError("risk evaluation", written);
      }
      if (written > BigInt(output.length)) {
        throw this.poison(
          "invalid_response",
          `Blood bridge reported ${written} risk response bytes in a ${output.length}-byte buffer`,
        );
      }
      if (written < 2n) {
        throw this.poison(
          "invalid_response",
          `Blood risk evaluation returned ${written} bytes; expected a JSON array`,
        );
      }

      const bytes = output.subarray(0, Number(written));
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder().decode(bytes));
      } catch (cause) {
        throw this.poison(
          "invalid_response",
          "Blood risk evaluation returned malformed JSON",
          cause,
        );
      }
      const parsed = S.decodeUnknownOption(bloodRiskViolationsSchema)(decoded, {
        onExcessProperty: "error",
      });
      if (Option.isNone(parsed)) {
        throw this.poison(
          "invalid_response",
          "Blood risk evaluation returned an invalid violation shape",
        );
      }
      return parsed.value;
    }
  }

  private runScalarBitsCall(
    label: string,
    maximum: bigint,
    invoke: () => bigint,
  ): number {
    if (this.failure) throw this.failure;
    let written: bigint;
    try {
      written = invoke();
    } catch (cause) {
      throw this.poison(
        "ffi_call_failed",
        `Blood ${label} invocation failed at the C ABI boundary`,
        cause,
      );
    }
    if (written === 0n) {
      const trap = this.library.symbols.blood_last_trap_code();
      if (trap !== 0) {
        throw this.poison(
          "blood_trap",
          `Blood bridge trapped with code ${trap}`,
        );
      }
    }
    if (written < 0n) {
      throw this.bloodInvocationError(label, written);
    }
    if (written > maximum) {
      throw this.poison(
        "invalid_response",
        `Blood bridge returned ${written} for ${label}; expected at most ${maximum}`,
      );
    }
    return Number(written);
  }

  evaluateScalpingMarket(
    closes: Float64Array,
    volumes: Float64Array,
    scalars: Float64Array,
  ): number {
    requireFloat64Array(closes, "scalping market closes input");
    requireFloat64Array(volumes, "scalping market volumes input");
    requireFloat64Array(scalars, "scalping market scalar input");
    for (const [label, input] of [
      ["closes", closes],
      ["volumes", volumes],
      ["scalars", scalars],
    ] as const) {
      if (usesSharedOrResizableStorage(input)) {
        throw new BloodBridgeError(
          "invalid_request",
          `Blood scalping market ${label} input must use fixed, non-shared backing storage`,
        );
      }
    }
    return this.runScalarBitsCall("scalping market evaluation", 7n, () =>
      this.library.symbols.neuratrade_blood_evaluate_scalping_market(
        f64Pointer(closes),
        BigInt(closes.length),
        f64Pointer(volumes),
        BigInt(volumes.length),
        f64Pointer(scalars),
        BigInt(scalars.length),
      ),
    );
  }

  checkRsiExit(
    side: "long" | "short",
    rsi: number | null,
    exitRsiPeriod: number,
    exitRsiLongLevel: number,
    exitRsiShortLevel: number,
    candleCount: number,
  ): boolean {
    if (
      !Number.isSafeInteger(exitRsiPeriod) ||
      exitRsiPeriod < 0 ||
      !Number.isSafeInteger(candleCount) ||
      candleCount < 0
    ) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood RSI exit period and candle count must be non-negative safe integers",
      );
    }
    const result = this.runScalarBitsCall("RSI exit evaluation", 1n, () =>
      this.library.symbols.neuratrade_blood_check_rsi_exit(
        side === "long" ? 0n : 1n,
        rsi === null ? 0n : 1n,
        rsi ?? 0,
        BigInt(exitRsiPeriod),
        exitRsiLongLevel,
        exitRsiShortLevel,
        BigInt(candleCount),
      ),
    );
    return result === 1;
  }

  evaluateScalping(input: Uint8Array): BloodScalpingResponse {
    if (this.failure) throw this.failure;
    if (!isUint8Array(input)) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood scalping evaluation input must be a Uint8Array",
      );
    }
    if (input.length === 0) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood scalping evaluation input must not be empty",
      );
    }
    if (usesSharedOrResizableStorage(input)) {
      throw new BloodBridgeError(
        "invalid_request",
        "Blood scalping evaluation input must use fixed, non-shared backing storage",
      );
    }

    const maxCapacity = 1024 * 1024;
    let capacity = Math.min(
      maxCapacity,
      Math.max(4096, input.length * 2 + 1024),
    );
    for (;;) {
      const output = new Uint8Array(capacity);
      let written: bigint;
      try {
        written = this.library.symbols.neuratrade_blood_evaluate_scalping(
          ptr(input),
          BigInt(input.length),
          ptr(output),
          BigInt(output.length),
        );
      } catch (cause) {
        throw this.poison(
          "ffi_call_failed",
          "Blood scalping evaluation failed at the C ABI boundary",
          cause,
        );
      }
      if (written === 0n) {
        const trap = this.library.symbols.blood_last_trap_code();
        if (trap !== 0) {
          throw this.poison(
            "blood_trap",
            `Blood bridge trapped with code ${trap}`,
          );
        }
        throw this.poison(
          "invalid_response",
          "Blood scalping evaluation returned an empty response",
        );
      }
      if (written === -1n) {
        if (capacity >= maxCapacity) {
          throw new BloodBridgeError(
            "blood_error",
            "Blood scalping evaluation output exceeds the bridge safety bound",
          );
        }
        capacity = Math.min(maxCapacity, capacity * 4);
        continue;
      }
      if (written < 0n) {
        throw this.bloodInvocationError("scalping evaluation", written);
      }
      if (written > BigInt(output.length)) {
        throw this.poison(
          "invalid_response",
          `Blood bridge reported ${written} scalping response bytes in a ${output.length}-byte buffer`,
        );
      }

      const bytes = output.subarray(0, Number(written));
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder().decode(bytes));
      } catch (cause) {
        throw this.poison(
          "invalid_response",
          "Blood scalping evaluation returned malformed JSON",
          cause,
        );
      }
      const parsed = S.decodeUnknownOption(bloodScalpingResponseSchema)(
        decoded,
        { onExcessProperty: "error" },
      );
      if (Option.isNone(parsed)) {
        throw this.poison(
          "invalid_response",
          "Blood scalping evaluation returned an invalid response shape",
        );
      }
      return parsed.value;
    }
  }

  private poison(
    code: BloodBridgeErrorCode,
    message: string,
    cause?: unknown,
  ): BloodBridgeError {
    if (!this.failure) {
      this.failure = new BloodBridgeError(code, message, { cause });
    }
    return this.failure;
  }
}

let sharedBridge: BloodBridge | undefined;

export function getBloodBridge(): BloodBridge {
  sharedBridge ??= new BloodBridge();
  return sharedBridge;
}

export function assertBloodBridgeReady(): void {
  getBloodBridge();
}
