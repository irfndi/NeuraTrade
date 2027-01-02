import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dlopen, FFIType, ptr } from "bun:ffi";

export const bloodLibraryFileName = "libneuratrade-blood.so";
export const bloodAbiVersion = 1;

const bloodFfiSymbols = {
  neuratrade_blood_abi_version: { args: [], returns: FFIType.u32 },
  neuratrade_blood_calculate_sma: {
    args: [FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  blood_thread_enter: { args: [], returns: FFIType.i32 },
  blood_last_trap_code: { args: [], returns: FFIType.i32 },
} as const;

function loadBloodLibrary(libraryPath: string) {
  return dlopen(libraryPath, bloodFfiSymbols);
}

type BloodLibrary = ReturnType<typeof loadBloodLibrary>;

export type BloodBridgeErrorCode =
  | "bridge_disabled"
  | "load_failed"
  | "runtime_registration_failed"
  | "unsupported_abi"
  | "ffi_call_failed"
  | "blood_trap"
  | "blood_error"
  | "invalid_request"
  | "invalid_response";

export class BloodBridgeError extends Error {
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
  return (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === "[object Float64Array]"
  );
}

function requireFloat64Array<T extends object>(
  value: T,
  label: string,
): asserts value is T & Float64Array {
  if (!isFloat64Array(value)) {
    throw new BloodBridgeError(
      "invalid_request",
      `Blood SMA ${label} must be a Float64Array`,
    );
  }
}

function f64Pointer(values: Float64Array) {
  return values.length === 0 ? null : ptr(values);
}

function usesSharedOrResizableStorage(values: Float64Array): boolean {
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
  input: Float64Array,
  output: Float64Array,
): void {
  if (usesSharedOrResizableStorage(input)) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood SMA input must use fixed, non-shared backing storage",
    );
  }
  if (usesSharedOrResizableStorage(output)) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood SMA output must use fixed, non-shared backing storage",
    );
  }
  if (input.buffer === output.buffer) {
    throw new BloodBridgeError(
      "invalid_request",
      "Blood SMA input and output must use separate backing storage",
    );
  }
}

function bloodErrorName(code: bigint): string {
  switch (code) {
    case -1n:
      return "output buffer too small";
    default:
      return `unknown error ${code}`;
  }
}

export class BloodBridge {
  private readonly library: BloodLibrary;
  private failure: BloodBridgeError | undefined;

  constructor(libraryPath?: string) {
    if (process.env.NEURATRADE_BLOOD_BRIDGE_ENABLE !== "1") {
      throw new BloodBridgeError(
        "bridge_disabled",
        "Blood bridge is disabled; set NEURATRADE_BLOOD_BRIDGE_ENABLE=1 only for test-only bridge proof execution",
      );
    }
    const resolvedLibraryPath = libraryPath ?? resolveBloodLibraryPath();
    try {
      this.library = loadBloodLibrary(resolvedLibraryPath);
    } catch (cause) {
      throw new BloodBridgeError(
        "load_failed",
        `Unable to load Blood bridge library at ${resolvedLibraryPath}`,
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
      throw this.poison(
        "blood_error",
        `Blood bridge rejected the SMA invocation: ${bloodErrorName(written)}`,
      );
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
