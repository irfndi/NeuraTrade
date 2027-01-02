#!/usr/bin/env python3
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADER = ROOT / "blood" / "neuratrade-blood.h"
BRIDGE = ROOT / "services" / "neuratrade-cli-ts" / "src" / "blood" / "bridge.ts"

HEADER_SIGNATURES = {
    "neuratrade_blood_abi_version": "extern uint32_t neuratrade_blood_abi_version(void);",
    "neuratrade_blood_calculate_sma": "extern int64_t neuratrade_blood_calculate_sma(const double *input_ptr, size_t input_len, uint64_t period, double *output_ptr, size_t output_len);",
    "neuratrade_blood_inverse_normal_cdf": "extern int64_t neuratrade_blood_inverse_normal_cdf(double p, double *output_ptr, size_t output_len);",
    "neuratrade_blood_normal_cdf": "extern int64_t neuratrade_blood_normal_cdf(double z, double *output_ptr, size_t output_len);",
    "neuratrade_blood_sharpe_from_returns": "extern int64_t neuratrade_blood_sharpe_from_returns(const double *input_ptr, size_t input_len, double *output_ptr, size_t output_len);",
    "neuratrade_blood_return_moments": "extern int64_t neuratrade_blood_return_moments(const double *input_ptr, size_t input_len, double *output_ptr, size_t output_len);",
    "neuratrade_blood_expected_max_sharpe": "extern int64_t neuratrade_blood_expected_max_sharpe(double sr_std, double n_trials, double *output_ptr, size_t output_len);",
    "neuratrade_blood_probabilistic_sharpe": "extern int64_t neuratrade_blood_probabilistic_sharpe(double observed_sharpe, double n_obs, double skewness, double kurtosis, double benchmark_sharpe, double *output_ptr, size_t output_len);",
    "neuratrade_blood_deflated_sharpe": "extern int64_t neuratrade_blood_deflated_sharpe(double observed_sharpe, double n_obs, double skewness, double kurtosis, double benchmark_sharpe, uint64_t has_effective_trials, double effective_trials_value, const double *trial_input_ptr, size_t trial_input_len, double *output_ptr, size_t output_len);",
    "neuratrade_blood_sharpe_verdict_likely_false_positive": "extern int64_t neuratrade_blood_sharpe_verdict_likely_false_positive(void);",
    "neuratrade_blood_sharpe_verdict_marginal": "extern int64_t neuratrade_blood_sharpe_verdict_marginal(void);",
    "neuratrade_blood_sharpe_verdict_robust": "extern int64_t neuratrade_blood_sharpe_verdict_robust(void);",
    "neuratrade_blood_classify_deflated_sharpe": "extern int64_t neuratrade_blood_classify_deflated_sharpe(double dsr);",
    "neuratrade_blood_compute_performance_metrics": "extern int64_t neuratrade_blood_compute_performance_metrics(const double *trade_input_ptr, size_t trade_input_len, double initial_capital, double max_drawdown_pct, double total_return_pct, double candle_span_ms, double risk_free_rate, double *output_ptr, size_t output_len);",
    "neuratrade_blood_robustness_score": "extern int64_t neuratrade_blood_robustness_score(double total_return_pct, double drawdown_pct, double sharpe_ratio, double trades, double profit_factor, double expectancy, double *output_ptr, size_t output_len);",
    "neuratrade_blood_evaluate_risk": "extern int64_t neuratrade_blood_evaluate_risk(const uint8_t *input_ptr, size_t input_len, uint8_t *output_ptr, size_t output_len);",
    "neuratrade_blood_evaluate_scalping": "extern int64_t neuratrade_blood_evaluate_scalping(const uint8_t *input_ptr, size_t input_len, uint8_t *output_ptr, size_t output_len);",
    "neuratrade_blood_evaluate_scalping_market": "extern int64_t neuratrade_blood_evaluate_scalping_market(const double *closes_ptr, size_t closes_len, const double *volumes_ptr, size_t volumes_len, const double *scalars_ptr, size_t scalars_len);",
    "neuratrade_blood_check_rsi_exit": "extern int64_t neuratrade_blood_check_rsi_exit(uint64_t side, uint64_t rsi_present, double rsi, uint64_t exit_rsi_period, double exit_rsi_long_level, double exit_rsi_short_level, uint64_t candle_count);",
}

RUNTIME_SIGNATURES = {
    "blood_thread_enter": (
        "extern int32_t blood_thread_enter(void);",
        ([], "i32"),
    ),
    "blood_last_trap_code": (
        "extern int32_t blood_last_trap_code(void);",
        ([], "i32"),
    ),
}

TS_SIGNATURES = {
    "neuratrade_blood_abi_version": ([], "u32"),
    "neuratrade_blood_calculate_sma": (["ptr", "u64", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_inverse_normal_cdf": (["double", "ptr", "u64"], "i64"),
    "neuratrade_blood_normal_cdf": (["double", "ptr", "u64"], "i64"),
    "neuratrade_blood_sharpe_from_returns": (["ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_return_moments": (["ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_expected_max_sharpe": (["double", "double", "ptr", "u64"], "i64"),
    "neuratrade_blood_probabilistic_sharpe": (["double", "double", "double", "double", "double", "ptr", "u64"], "i64"),
    "neuratrade_blood_deflated_sharpe": (["double", "double", "double", "double", "double", "u64", "double", "ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_sharpe_verdict_likely_false_positive": ([], "i64"),
    "neuratrade_blood_sharpe_verdict_marginal": ([], "i64"),
    "neuratrade_blood_sharpe_verdict_robust": ([], "i64"),
    "neuratrade_blood_classify_deflated_sharpe": (["double"], "i64"),
    "neuratrade_blood_compute_performance_metrics": (["ptr", "u64", "double", "double", "double", "double", "double", "ptr", "u64"], "i64"),
    "neuratrade_blood_robustness_score": (["double", "double", "double", "double", "double", "double", "ptr", "u64"], "i64"),
    "neuratrade_blood_evaluate_risk": (["ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_evaluate_scalping": (["ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_evaluate_scalping_market": (["ptr", "u64", "ptr", "u64", "ptr", "u64"], "i64"),
    "neuratrade_blood_check_rsi_exit": (["u64", "u64", "double", "u64", "double", "double", "u64"], "i64"),
}

EXPECTED_EXPORTS = set(HEADER_SIGNATURES)


def normalize_c_signature(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip())


def ts_signature_pattern(name: str, args: list[str], returns: str) -> str:
    if args:
        encoded_args = r"\s*".join(rf"FFIType\.{arg}\s*,?" for arg in args)
        args_pattern = rf"\s*{encoded_args}\s*"
    else:
        args_pattern = r"\s*"
    return (
        rf"{re.escape(name)}:\s*\{{\s*args:\s*\[{args_pattern}\]\s*,"
        rf"\s*returns:\s*FFIType\.{returns}\s*,?\s*\}}"
    )


def check_ts_signature(source: str, name: str, args: list[str], returns: str) -> bool:
    return re.search(ts_signature_pattern(name, args, returns), source) is not None


def main() -> int:
    errors: list[str] = []
    try:
        header = HEADER.read_text(encoding="utf-8")
    except OSError as error:
        print(f"blood bridge abi: unable to read {HEADER}: {error}", file=sys.stderr)
        return 1
    try:
        bridge = BRIDGE.read_text(encoding="utf-8")
    except OSError as error:
        print(f"blood bridge abi: unable to read {BRIDGE}: {error}", file=sys.stderr)
        return 1

    normalized_header = normalize_c_signature(header)
    for name, signature in HEADER_SIGNATURES.items():
        if normalize_c_signature(signature) not in normalized_header:
            errors.append(f"emitted header does not declare the expected {name} signature")

    for name, (signature, (expected_args, expected_return)) in RUNTIME_SIGNATURES.items():
        if normalize_c_signature(signature) not in normalized_header:
            errors.append(f"emitted header does not declare the expected {name} signature")
        if not check_ts_signature(bridge, name, expected_args, expected_return):
            errors.append(f"bun:ffi declaration does not encode the expected {name} signature")

    for name, (expected_args, expected_return) in TS_SIGNATURES.items():
        if not check_ts_signature(bridge, name, expected_args, expected_return):
            errors.append(f"bun:ffi declaration does not encode the expected {name} signature")

    exports = set(
        re.findall(r"extern\s+[^\n;]+\s+(neuratrade_blood_[A-Za-z0-9_]+)\s*\(", header)
    )
    if exports != EXPECTED_EXPORTS:
        errors.append(
            "emitted header neuratrade exports differ from the hand-written boundary: "
            f"expected {sorted(EXPECTED_EXPORTS)}, found {sorted(exports)}"
        )

    if errors:
        print("blood bridge abi check failed:", file=sys.stderr)
        for error in errors:
            print(f"  {error}", file=sys.stderr)
        return 1
    print("blood bridge abi: emitted header matches the bun:ffi declaration")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
