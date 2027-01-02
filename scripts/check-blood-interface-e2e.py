#!/usr/bin/env python3
"""E2E contract harness for the Blood Phase 1 interface.

Runs real CLI invocations and a real MCP stdio session against the built
neuratrade-blood binary and asserts:
  - envelope shape ({v, op, mode, ok, result, error}) on every output
  - CLI exit codes: 0 success, 1 risk-gate/domain failure, 2 usage/state errors
  - CLI/MCP byte parity of the envelope payload (modulo generated_at) per op
  - fail-closed behavior on malformed state, bad flags and garbage MCP frames
    (no panics, no hangs, typed error envelopes)

Usage: check-blood-interface-e2e.py [path-to-neuratrade-blood] [--report PATH]
Exit 0 when every case passes.
"""

import json
import math
import os
import select
import subprocess
import sys
import tempfile

RESULTS = []


def record(name, ok, detail=""):
    RESULTS.append({"case": name, "ok": ok, "detail": detail})
    print(("PASS" if ok else "FAIL") + f"  {name}" + (f"  — {detail}" if detail and not ok else ""))


def envelope_of(proc):
    line = proc.stdout.strip().splitlines()[-1]
    try:
        return json.loads(line)
    except Exception as exc:  # noqa: BLE001
        return {"_parse_error": str(exc), "_raw": proc.stdout[:200]}


def check_envelope_shape(env, op):
    if env.get("v") != 1:
        return "v != 1"
    if env.get("op") != op:
        return f"op {env.get('op')!r} != {op!r}"
    if env.get("mode") not in ("read", "backtest", "paper", "testnet", "live"):
        return f"bad mode {env.get('mode')!r}"
    if not isinstance(env.get("ok"), bool):
        return "ok missing/not bool"
    err = env.get("error")
    if env["ok"]:
        if err is not None:
            return "error present on success"
        if env.get("result") is None:
            return "result missing on success"
    else:
        if not isinstance(err, dict):
            return "error missing on failure"
        for key in ("code", "category", "message", "retryable", "details"):
            if key not in err:
                return f"error.{key} missing"
        if err["category"] not in ("usage", "auth", "risk_gate", "venue", "state", "internal"):
            return f"bad category {err['category']!r}"
    return None


def strip_generated(value):
    if isinstance(value, dict):
        return {k: strip_generated(v) for k, v in value.items() if k != "generated_at"}
    if isinstance(value, list):
        return [strip_generated(v) for v in value]
    return value


def main():
    positional = []
    report_path = None
    it = iter(range(1, len(sys.argv)))
    skip_next = False
    for i in it:
        if skip_next:
            skip_next = False
            continue
        if sys.argv[i] == "--report":
            report_path = sys.argv[i + 1] if i + 1 < len(sys.argv) else None
            skip_next = True
        elif sys.argv[i].startswith("--report="):
            report_path = sys.argv[i].split("=", 1)[1]
        else:
            positional.append(sys.argv[i])
    binary = positional[0] if positional else "blood/neuratrade-blood"

    if not os.path.isfile(binary):
        print(f"binary not found: {binary}")
        return 2

    fixtures = tempfile.mkdtemp(prefix="nt-iface-e2e-")
    candles_file = os.path.join(fixtures, "candles.json")
    with open(candles_file, "w") as fh:
        fh.write(
            '{"code":"00000","msg":"success","data":['
            '["1798851000000","46700.0","46850.0","46650.0","46800.0","100.5","4700000.0"],'
            '["1798851300000","46785.8","46839.5","46746","46803.1","123.6565","5787327.37809"]]}'
        )
    pepe_candles_file = os.path.join(fixtures, "pepe-candles.json")
    with open(pepe_candles_file, "w") as fh:
        fh.write(
            '{"code":"00000","msg":"success","data":['
            '["1798851300000","0.0000034406","0.0000034512","0.0000034399","0.0000034451",'
            '"123456789.123456789","425.318"]]}'
        )
    unordered_candles_file = os.path.join(fixtures, "unordered-candles.json")
    with open(unordered_candles_file, "w") as fh:
        fh.write(
            '{"code":"00000","msg":"success","data":['
            '["1798851300000","100","101","99","100.5","10","1000"],'
            '["1798851000000","200","201","199","200.5","20","4000"]]}'
        )
    overflow_candles_file = os.path.join(fixtures, "overflow-candles.json")
    with open(overflow_candles_file, "w") as fh:
        fh.write(
            '{"code":"00000","msg":"success","data":[['
            '"1798851300000","79228162514264337593543950335","79228162514264337593543950335",'
            '"-79228162514264337593543950335","-79228162514264337593543950335","1","1"]]}'
        )
    complete_state_file = os.path.join(fixtures, "complete-state.json")
    with open(complete_state_file, "w") as fh:
        fh.write('{"positions":[{"symbol":"BTCUSDT","quantity":"0.001","avg_entry":"46000","mark":"47000"}]}')
    overflow_state_file = os.path.join(fixtures, "overflow-state.json")
    with open(overflow_state_file, "w") as fh:
        fh.write(
            '{"positions":[{"symbol":"AUSDT","quantity":"4611686018427","avg_entry":"1","mark":"2.000000"},'
            '{"symbol":"BUSDT","quantity":"4611686018427","avg_entry":"1","mark":"2.000000"}]}'
        )
    state_file = os.path.join(fixtures, "state.json")
    with open(state_file, "w") as fh:
        fh.write(
            '{"connection_id":"paper-main","equity":{"current":"250.5","peak":"300",'
            '"day_start":"260","daily_realized_pnl":"-1.25"},"limits":{"min_capital":"50"},'
            '"positions":[{"symbol":"BTCUSDT","quantity":"0.001","avg_entry":"46000","mark":"47000"},'
            '{"symbol":"ETHUSDT","quantity":"0.25","avg_entry":"3000"},'
            '{"symbol":"PEPEUSDT","quantity":"123456.123456789","avg_entry":"0.0000034406","mark":"0.0000034451"}]}'
        )
    halted_file = os.path.join(fixtures, "halted.json")
    with open(halted_file, "w") as fh:
        fh.write('{"connection_id":"paper-main","kill_switch":true,"equity":{"current":"300","peak":"300","day_start":"300","daily_realized_pnl":"0"},"limits":{"min_capital":"50"}}')
    bad_state = os.path.join(fixtures, "bad.json")
    with open(bad_state, "w") as fh:
        fh.write("{ not json")

    def cli(cli_args):
        # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
        # list-form argv, no shell: arguments are never re-parsed or interpolated.
        return subprocess.run([binary] + cli_args, capture_output=True, text=True, timeout=30)

    cli_envelopes = {}

    # --- CLI: success paths -----------------------------------------------
    cli_cases = [
        ("cli system status", ["system", "status", "--json"], 0, "system.status", True, {}),
        ("cli market candles", ["market", "candles", "--symbol", "BTCUSDT", "--input", candles_file, "--json"], 0, "market.candles.fetch", True, {}),
        ("cli market snapshot", ["market", "snapshot", "--symbol", "BTCUSDT", "--input", candles_file, "--json"], 0, "market.snapshot", True, {}),
        ("cli risk status", ["risk", "status", "--state", state_file, "--json"], 1, "risk.guards.status", True, {}),
        ("cli risk readiness", ["risk", "readiness", "--state", state_file, "--json"], 1, "risk.readiness.check", True, {}),
        ("cli trade portfolio", ["trade", "portfolio", "--state", state_file, "--json"], 0, "trade.portfolio.summary", True, {}),
    ]
    for name, cli_args, want_exit, op, want_ok, _ in cli_cases:
        proc = cli(cli_args)
        env = envelope_of(proc)
        shape = check_envelope_shape(env, op)
        ok = proc.returncode == want_exit and shape is None and env.get("ok") == want_ok
        record(name, ok, f"exit={proc.returncode} shape={shape} ok={env.get('ok')}")
        cli_envelopes[op] = env

    env = cli_envelopes.get("market.candles.fetch", {})
    rows = (((env or {}).get("result") or {}).get("candles")) or []
    record(
        "cli candles exact decimal strings",
        len(rows) == 2 and rows[1].get("close") == "46803.1" and rows[0].get("volume_base") == "100.5",
        json.dumps(rows[:1]),
    )

    proc = cli(["market", "candles", "--symbol", "PEPEUSDT", "--input", pepe_candles_file, "--json"])
    env = envelope_of(proc)
    pepe_rows = ((env.get("result") or {}).get("candles")) or []
    record(
        "cli candles preserve PEPE venue precision",
        proc.returncode == 0
        and len(pepe_rows) == 1
        and pepe_rows[0].get("open") == "0.0000034406"
        and pepe_rows[0].get("close") == "0.0000034451"
        and pepe_rows[0].get("volume_base") == "123456789.123456789",
        json.dumps(pepe_rows),
    )
    proc = cli(["market", "snapshot", "--symbol", "PEPEUSDT", "--input", pepe_candles_file, "--json"])
    env = envelope_of(proc)
    snapshot = env.get("result") or {}
    record(
        "cli snapshot preserves PEPE venue precision",
        proc.returncode == 0
        and snapshot.get("first_open") == "0.0000034406"
        and snapshot.get("latest_close") == "0.0000034451"
        and snapshot.get("high") == "0.0000034512"
        and snapshot.get("low") == "0.0000034399",
        json.dumps(snapshot),
    )
    proc = cli(["market", "candles", "--symbol", "BTCUSDT", "--input", candles_file, "--timeframe", "å", "--json"])
    env = envelope_of(proc)
    record(
        "cli non-ASCII timeframe is typed usage",
        proc.returncode == 2
        and env.get("ok") is False
        and (env.get("error") or {}).get("category") == "usage"
        and "trap" not in proc.stderr.lower(),
        f"exit={proc.returncode} stderr={proc.stderr[:100]}",
    )

    proc = cli(["market", "candles", "--symbol", "BTCUSDT", "--input", unordered_candles_file, "--limit", "1", "--json"])
    env = envelope_of(proc)
    rows = ((env.get("result") or {}).get("candles")) or []
    record(
        "cli unordered candles cap after chronological sort",
        proc.returncode == 0 and len(rows) == 1 and rows[0].get("open_ts_ms") == 1798851300000 and rows[0].get("close") == "100.5",
        json.dumps(rows),
    )

    proc = cli(["market", "snapshot", "--symbol", "BTCUSDT", "--input", overflow_candles_file, "--json"])
    env = envelope_of(proc)
    snapshot = env.get("result") or {}
    record(
        "cli snapshot arithmetic overflow nulls change percent",
        proc.returncode == 0 and env.get("ok") is True and snapshot.get("change_pct") is None and snapshot.get("latest_close") is not None,
        json.dumps({"change_pct": snapshot.get("change_pct"), "latest_close": snapshot.get("latest_close")}),
    )

    proc = cli(["trade", "portfolio", "--state", complete_state_file, "--json"])
    env = envelope_of(proc)
    complete_port = env.get("result") or {}
    record(
        "cli complete portfolio exposes numeric total",
        proc.returncode == 0
        and complete_port.get("positions_value") == "47.000000"
        and complete_port.get("positions_value_complete") is True
        and complete_port.get("unvalued_position_count") == 0,
        json.dumps({k: complete_port.get(k) for k in ("positions_value", "positions_value_complete", "unvalued_position_count")}),
    )

    proc = cli(["trade", "portfolio", "--state", overflow_state_file, "--json"])
    env = envelope_of(proc)
    err = env.get("error") or {}
    record(
        "cli overflowing portfolio total fails closed",
        proc.returncode == 2 and env.get("ok") is False and err.get("category") == "state" and err.get("code") == "state_out_of_range",
        f"exit={proc.returncode} code={err.get('code')} category={err.get('category')}",
    )

    port = (cli_envelopes.get("trade.portfolio.summary", {}).get("result") or {})
    record(
        "cli portfolio fixed-point value",
        port.get("positions_value") is None
        and port.get("positions_value_complete") is False
        and port.get("unvalued_position_count") == 2
        and port.get("positions", [{}, {}])[1].get("value") is None
        and port.get("positions", [{}, {}, {}])[2].get("quantity") == "123456.123456789"
        and port.get("positions", [{}, {}, {}])[2].get("avg_entry") == "0.0000034406"
        and port.get("positions", [{}, {}, {}])[2].get("mark") == "0.0000034451"
        and port.get("positions", [{}, {}, {}])[2].get("value") is None,
        json.dumps(port.get("positions")),
    )
    risk = (cli_envelopes.get("risk.guards.status", {}).get("result") or {})
    record(
        "cli risk gate closed on drawdown violation",
        risk.get("gate_open") is False and risk.get("approved") is False and len(risk.get("violations", [])) >= 1,
        json.dumps(risk.get("violations")),
    )
    ready = (cli_envelopes.get("risk.readiness.check", {}).get("result") or {})
    record(
        "cli readiness evidence-only and not ready",
        ready.get("ready") is False and ready.get("evidence_only") is True and len(ready.get("checks", [])) == 5,
        "",
    )

    # kill switch active -> exit 1 even with no equity configured
    proc = cli(["risk", "status", "--state", halted_file, "--json"])
    env = envelope_of(proc)
    result = env.get("result") or {}
    record(
        "cli risk status kill switch exit 1",
        proc.returncode == 1
        and env.get("ok") is True
        and result.get("kill_switch") is True
        and result.get("approved") is True
        and result.get("violations") == [],
        f"exit={proc.returncode}",
    )

    # --- CLI: fail-closed usage/state errors ------------------------------
    err_cases = [
        ("cli unknown command exit 2", ["frobnicate", "now", "--json"], 2, "usage"),
        ("cli missing --symbol exit 2", ["market", "candles", "--json"], 2, "usage"),
        ("cli bad --limit exit 2", ["market", "candles", "--symbol", "BTCUSDT", "--limit", "999", "--json"], 2, "usage"),
        ("cli bad --mode exit 2", ["system", "status", "--mode", "yolo", "--json"], 2, "usage"),
        ("cli unknown flag exit 2", ["system", "status", "--bogus", "1", "--json"], 2, "usage"),
        ("cli malformed state exit 2", ["risk", "status", "--state", bad_state, "--json"], 2, "state"),
        ("cli unreadable input exit 2", ["market", "candles", "--symbol", "BTCUSDT", "--input", os.path.join(fixtures, "nope.json"), "--json"], 2, "state"),
    ]
    for name, cli_args, want_exit, want_cat in err_cases:
        proc = cli(cli_args)
        env = envelope_of(proc)
        cat = ((env.get("error") or {}).get("category")) if isinstance(env, dict) else None
        shape = check_envelope_shape(env, env.get("op", "")) if isinstance(env, dict) else "no envelope"
        record(
            name,
            proc.returncode == want_exit and env.get("ok") is False and cat == want_cat and shape is None,
            f"exit={proc.returncode} cat={cat} shape={shape}",
        )

    # --- CLI: review regressions ------------------------------------------
    proc = cli(["market", "candles", "--symbol", "BTCUSDT", "--input", candles_file, "--limit", "1", "--json"])
    env = envelope_of(proc)
    rows = ((env.get("result") or {}).get("candles")) or []
    record(
        "cli fixture candles honor --limit (latest rows)",
        proc.returncode == 0 and len(rows) == 1 and rows[0].get("close") == "46803.1",
        json.dumps(rows),
    )

    allow_file = os.path.join(fixtures, "allow.json")
    with open(allow_file, "w") as fh:
        fh.write('{"connection_id":"paper-main","equity":{"current":"300","peak":"300","day_start":"300","daily_realized_pnl":"0"},"limits":{"min_capital":"50","allowed_symbols":["ETHUSDT"]}}')
    proc = cli(["risk", "status", "--state", allow_file, "--json"])
    env = envelope_of(proc)
    risk = env.get("result") or {}
    record(
        "cli probe intent survives a configured allowlist",
        proc.returncode == 0 and risk.get("gate_open") is True and risk.get("violations") == [],
        f"exit={proc.returncode} violations={risk.get('violations')}",
    )

    dust_file = os.path.join(fixtures, "dust.json")
    with open(dust_file, "w") as fh:
        fh.write('{"positions":[{"symbol":"XUSDT","quantity":"0.000001","avg_entry":"0.000001","mark":"0.000001"}]}')
    proc = cli(["trade", "portfolio", "--state", dust_file, "--json"])
    env = envelope_of(proc)
    dust = env.get("result") or {}
    positions = (dust.get("positions")) or [{}]
    record(
        "cli sub-micro position marks aggregate incomplete",
        proc.returncode == 0
        and env.get("ok") is True
        and positions[0].get("value") is None
        and dust.get("positions_value") is None
        and dust.get("positions_value_complete") is False
        and dust.get("unvalued_position_count") == 1,
        f"exit={proc.returncode}",
    )

    proc = cli(["risk", "status", "--state", state_file, "--connection", "other-conn", "--json"])
    env = envelope_of(proc)
    record(
        "cli connection mismatch fails closed",
        proc.returncode == 2 and env.get("ok") is False and (env.get("error") or {}).get("category") == "usage",
        f"exit={proc.returncode}",
    )
    proc_match = cli(["risk", "status", "--state", state_file, "--connection", "paper-main", "--json"])
    proc_plain = cli(["risk", "status", "--state", state_file, "--json"])
    record(
        "cli matching connection serves identical state",
        proc_match.returncode == proc_plain.returncode and strip_generated(envelope_of(proc_match)) == strip_generated(envelope_of(proc_plain)),
        f"exit={proc_match.returncode}",
    )

    # --- CLI: fuzz-ish garbage never panics or hangs ----------------------
    fuzz_argv = [
        ["--json"],
        ["market"],
        ["market", "candles", "--symbol"],
        ["market", "candles", "--limit=abc", "--symbol", "BTCUSDT"],
        ["risk", "status", "--state", ""],
        ["", "", "--json"],
        ["system", "status", "--mode"],
        ["trade", "portfolio", "--state", candles_file],  # wrong document shape
    ]
    all_clean = True
    for junk in fuzz_argv:
        try:
            # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
            proc = subprocess.run([binary] + junk, capture_output=True, text=True, timeout=15)
            if proc.returncode not in (0, 1, 2):
                all_clean = False
                record("cli fuzz exit code", False, f"argv={junk} exit={proc.returncode} stderr={proc.stderr[:120]}")
        except subprocess.TimeoutExpired:
            all_clean = False
            record("cli fuzz timeout", False, f"argv={junk} hung")
    record("cli fuzz garbage stays fail-closed", all_clean)

    # --- MCP stdio session -------------------------------------------------
    import time

    # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
    proc = subprocess.Popen([binary, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    os.set_blocking(proc.stdout.fileno(), False)
    responses = {}
    raw_error_frames = []
    line_buf = b""

    def send(frame):
        proc.stdin.write((frame if frame.endswith("\n") else frame + "\n").encode())
        proc.stdin.flush()

    def send_rpc(rid, method, params=None):
        frame = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            frame["params"] = params
        send(json.dumps(frame))

    def drain_until(ids, timeout=20.0):
        nonlocal line_buf
        deadline = time.monotonic() + timeout
        pending = set(ids)
        while pending and time.monotonic() < deadline:
            ready, _, _ = select.select([proc.stdout], [], [], max(0.0, deadline - time.monotonic()))
            if not ready:
                break
            chunk = proc.stdout.read()
            if not chunk:
                break
            line_buf += chunk
            while b"\n" in line_buf:
                raw, line_buf = line_buf.split(b"\n", 1)
                line = raw.decode().strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    raw_error_frames.append(line)
                    continue
                if isinstance(frame, dict) and "id" in frame:
                    responses[frame["id"]] = frame
                    pending.discard(frame["id"])
        return not pending

    send_rpc(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "nt-e2e", "version": "0"}})
    drain_ok = drain_until({1})
    init = responses.get(1, {})
    server_info = ((init.get("result") or {}).get("serverInfo") or {})
    record("mcp initialize handshake", drain_ok and server_info.get("name") == "neuratrade-blood", json.dumps(server_info))

    send(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}))
    send_rpc(2, "tools/list")
    drain_until({2})
    tools = (((responses.get(2, {}).get("result") or {}).get("tools")) or [])
    names = sorted(t.get("name") for t in tools)
    want_tools = sorted([
        "nt_system_status", "nt_market_snapshot", "nt_market_candles", "nt_portfolio_summary", "nt_risk_status", "nt_readiness_check",
        "nt_hill_climb_start", "nt_hill_climb_status", "nt_hill_climb_stop",
        "nt_acp_session_create", "nt_acp_session_prompt", "nt_acp_session_step",
        "nt_acp_session_cancel", "nt_acp_session_resume", "nt_acp_session_close",
    ])
    by_name = {t.get("name"): t for t in tools}
    want_read_only = sorted([
        "nt_system_status", "nt_market_snapshot", "nt_market_candles", "nt_portfolio_summary", "nt_risk_status", "nt_readiness_check",
        "nt_hill_climb_status",
    ])
    read_only = sorted(t.get("name") for t in tools if (t.get("annotations") or {}).get("readOnlyHint") is True)
    hill_climb_closed_world = all(
        ((by_name.get(name) or {}).get("annotations") or {}).get("openWorldHint") is False
        for name in (
            "nt_hill_climb_start", "nt_hill_climb_status", "nt_hill_climb_stop",
            "nt_acp_session_create", "nt_acp_session_prompt", "nt_acp_session_step",
            "nt_acp_session_cancel", "nt_acp_session_resume", "nt_acp_session_close",
        )
    )
    stop_annotations = (by_name.get("nt_hill_climb_stop") or {}).get("annotations") or {}
    start_annotations = (by_name.get("nt_hill_climb_start") or {}).get("annotations") or {}
    record(
        "mcp tools/list read-only and side-effect-accurate hill-climb tools",
        names == want_tools
        and read_only == want_read_only
        and hill_climb_closed_world
        and stop_annotations.get("destructiveHint") is True
        and start_annotations.get("destructiveHint") is False,
        json.dumps({"names": names, "read_only": read_only}),
    )
    market_open_world = all(((by_name.get(name) or {}).get("annotations") or {}).get("openWorldHint") is True for name in ("nt_market_snapshot", "nt_market_candles"))
    local_closed_world = all(((by_name.get(name) or {}).get("annotations") or {}).get("openWorldHint") is False for name in ("nt_system_status", "nt_portfolio_summary", "nt_risk_status", "nt_readiness_check"))
    record("mcp market tools declare open-world access", market_open_world and local_closed_world, json.dumps({name: ((tool.get("annotations") or {}).get("openWorldHint")) for name, tool in by_name.items()}))

    # garbage frames must not wedge the server
    send("this is not json")
    send('{"jsonrpc":"2.0","id":"bogus","method":123}')
    send('{"jsonrpc":"2.0","method":"tools/call","params":{"name":"nt_system_status","arguments":{}}')  # missing id: notification, dropped

    mcp_ops = [
        ("nt_system_status", {}, "system.status"),
        ("nt_market_candles", {"symbol": "BTCUSDT", "input": candles_file}, "market.candles.fetch"),
        ("nt_market_snapshot", {"symbol": "BTCUSDT", "input": candles_file}, "market.snapshot"),
        ("nt_portfolio_summary", {"state": state_file}, "trade.portfolio.summary"),
        ("nt_risk_status", {"state": state_file}, "risk.guards.status"),
        ("nt_readiness_check", {"state": state_file}, "risk.readiness.check"),
    ]
    rid = 10
    for tool, tool_args, _op in mcp_ops:
        send_rpc(rid, "tools/call", {"name": tool, "arguments": tool_args})
        rid += 1
    # bad-args call: missing symbol -> isError envelope
    send_rpc(90, "tools/call", {"name": "nt_market_candles", "arguments": {}})
    # unknown tool
    send_rpc(91, "tools/call", {"name": "nt_nope", "arguments": {}})
    schema_probe_defs = [
        (92, "limit zero", "nt_market_candles", {"symbol": "BTCUSDT", "input": candles_file, "limit": 0}),
        (93, "limit above maximum", "nt_market_candles", {"symbol": "BTCUSDT", "input": candles_file, "limit": 201}),
        (94, "market additional property", "nt_market_candles", {"symbol": "BTCUSDT", "input": candles_file, "extra": 1}),
        (95, "state additional property", "nt_portfolio_summary", {"state": state_file, "extra": 1}),
        (96, "empty-tool additional property", "nt_system_status", {"extra": 1}),
        (97, "null optional input", "nt_market_candles", {"symbol": "BTCUSDT", "input": None}),
    ]
    for probe_id, _label, tool, tool_args in schema_probe_defs:
        send_rpc(probe_id, "tools/call", {"name": tool, "arguments": tool_args})
    send_rpc(98, "tools/call", {"name": "nt_market_candles", "arguments": {"symbol": "BTCUSDT", "input": candles_file, "timeframe": "å"}})
    send_rpc(99, "tools/call", {"name": "nt_system_status", "arguments": {}})
    drain_until(set(range(10, 16)) | {90, 91, 92, 93, 94, 95, 96, 97, 98, 99})

    parity_ok = True
    for i, (tool, _args, op) in enumerate(mcp_ops):
        frame = responses.get(10 + i)
        if not frame:
            parity_ok = False
            record(f"mcp tools/call {tool} answered", False, "no response frame")
            continue
        result = frame.get("result") or {}
        content = result.get("content") or []
        try:
            env = json.loads(content[0].get("text", ""))
        except Exception as exc:  # noqa: BLE001
            parity_ok = False
            record(f"mcp tools/call {tool} envelope", False, str(exc))
            continue
        shape = check_envelope_shape(env, op)
        if shape is not None:
            parity_ok = False
            record(f"mcp tools/call {tool} envelope shape", False, shape)
            continue
        cli_env = cli_envelopes.get(op, {})
        if strip_generated(env) != strip_generated(cli_env):
            parity_ok = False
            record(f"mcp parity {op}", False, "CLI/MCP payloads differ beyond generated_at")
    record("mcp tools/call parity with CLI envelopes", parity_ok)

    bad = responses.get(90, {}).get("result") or {}
    bad_env = {}
    try:
        bad_env = json.loads((bad.get("content") or [{}])[0].get("text", ""))
    except Exception:  # noqa: BLE001
        pass
    record(
        "mcp bad-args call is typed error",
        bad.get("isError") is True and bad_env.get("ok") is False and (bad_env.get("error") or {}).get("category") == "usage",
        json.dumps(bad.get("isError")),
    )
    unknown_frame = responses.get(91, {})
    unknown_result = unknown_frame.get("result") or {}
    unknown_rejected = unknown_frame.get("error") is not None or unknown_result.get("isError") is True
    record("mcp unknown tool rejected", unknown_rejected, json.dumps(unknown_frame)[:160])

    def response_envelope(frame):
        try:
            return json.loads(((frame.get("result") or {}).get("content") or [{}])[0].get("text", ""))
        except Exception:  # noqa: BLE001
            return {}

    schema_ok = True
    schema_details = []
    for probe_id, label, _tool, _args in schema_probe_defs:
        frame = responses.get(probe_id, {})
        result = frame.get("result") or {}
        env = response_envelope(frame)
        ok = result.get("isError") is True and env.get("ok") is False and (env.get("error") or {}).get("category") == "usage"
        if not ok:
            schema_ok = False
            schema_details.append(f"{label}: isError={result.get('isError')} env={json.dumps(env)[:100]}")
    record("mcp schema bounds and additional properties enforced", schema_ok, "; ".join(schema_details))

    utf8_frame = responses.get(98, {})
    utf8_result = utf8_frame.get("result") or {}
    utf8_env = response_envelope(utf8_frame)
    survivor_frame = responses.get(99, {})
    survivor_env = response_envelope(survivor_frame)
    record(
        "mcp non-ASCII timeframe typed usage and server survives",
        utf8_result.get("isError") is True
        and utf8_env.get("ok") is False
        and (utf8_env.get("error") or {}).get("category") == "usage"
        and survivor_env.get("ok") is True,
        f"utf8={'error' in utf8_frame or utf8_result.get('isError')} survivor={survivor_env.get('ok')}",
    )

    risk_gate_frames = []
    for probe_id in (14, 15):
        frame = responses.get(probe_id, {})
        risk_gate_frames.append(((frame.get("result") or {}).get("isError"), response_envelope(frame)))
    record(
        "mcp closed gates set isError with typed payload",
        all(
            is_error is True
            and env.get("ok") is True
            and isinstance(env.get("result"), dict)
            for is_error, env in risk_gate_frames
        ) and len(risk_gate_frames) == 2,
        json.dumps([(is_error, (env.get("result") or {}).get("gate_open"), (env.get("result") or {}).get("ready")) for is_error, env in risk_gate_frames]),
    )

    proc.stdin.close()
    try:
        exit_code = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        exit_code = -1
    record("mcp clean EOF exit", exit_code == 0, f"exit={exit_code}")
    bogus_frame = responses.get("bogus") or {}
    null_frame = responses.get(None) or {}
    record(
        "mcp garbage frames get protocol errors",
        bogus_frame.get("error") is not None and null_frame.get("error") is not None and not raw_error_frames,
        f"bogus={'error' in bogus_frame} null={'error' in null_frame} raw={raw_error_frames[:2]}",
    )
    record("mcp survived garbage frames", responses.get(10) is not None, "")

    # --- Hill-climb CLI + MCP operation surface ---------------------------
    hc_home = os.path.join(fixtures, "hill-home")
    hc_conn = "bitget-futures-default"
    os.makedirs(os.path.join(hc_home, "profiles"), exist_ok=True)
    os.makedirs(os.path.join(hc_home, "datasets", hc_conn), exist_ok=True)
    def hc_profile_toml(
        profile_id,
        *,
        generation=0,
        keep_log=1,
        claim_log=800,
        keep_win=5200,
        claim_win=5500,
        keep_dd=1200,
        claim_dd=1100,
        keep_trades=4,
        claim_trades=4,
        keep_exp=2,
        claim_exp=10,
        geometry=None,
    ):
        geom_block = geometry or (
            "screen_first_bar = 336\n"
            "screen_forward_bars = 672\n"
            "screen_min_windows = 4\n"
            "confirm_first_bar = 672\n"
            "confirm_forward_bars = 2880\n"
            "confirm_min_windows = 8\n"
            "holdout_bars = 2880\n"
            "stride_bars = 96\n"
            "min_symbols = 3\n"
            "walk_forward_folds = 3\n"
            "walk_forward_min_folds = 2\n"
        )
        return (
            "# keeper comment: stay\n"
            "schema_version = 1\n"
            f'id = "{profile_id}"\n'
            'name = "Hill climb e2e profile"\n'
            'profile_version = "0.1.0"\n'
            'engine_version = ">=0.1.0 <1.0.0"\n'
            'connection = "bitget-futures-default"\n'
            'risk_policy = "default-local-risk"\n'
            'mode = "paper"\n'
            "[capital]\n"
            'allocated_usdt = "100.00"\n'
            "rebalance_hours = 24\n"
            "compound_profits = true\n"
            "[universe]\n"
            'symbols = ["BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT"]\n'
            'product_type = "USDT-FUTURES"\n'
            'timeframe = "5m"\n'
            "[strategy]\n"
            'family = "ladder"\n'
            'template = "gridScalp"\n'
            "[strategy.params]\n"
            "rungs = 1\n"
            "grid_step_bp = 130\n"
            "grid_max_grids = 3\n"
            "grid_pause_after_loss_bars = 4\n"
            "stop_ratio_x100 = 150\n"
            "target_ratio_x100 = 195\n"
            "max_hold_bars = 48\n"
            "chop_gate_adx = 0\n"
            "[hill_climb]\n"
            "enabled = true\n"
            'start_capital_usdt = "100.00"\n'
            'target_capital_usdt = "100000.00"\n'
            'promotion_stage = "paper"\n'
            f"lineage_generation = {generation}\n"
            "[hill_climb.mutable_knobs]\n"
            "rungs = { min = 1, max = 5, step = 1 }\n"
            "grid_step_bp = { min = 50, max = 300, step = 10 }\n"
            "grid_max_grids = { min = 1, max = 8, step = 1 }\n"
            "grid_pause_after_loss_bars = { min = 0, max = 24, step = 2 }\n"
            "stop_ratio_x100 = { min = 100, max = 300, step = 25 }\n"
            "target_ratio_x100 = { min = 125, max = 400, step = 25 }\n"
            "max_hold_bars = { min = 12, max = 144, step = 12 }\n"
            "chop_gate_adx = { min = 0, max = 35, step = 5 }\n"
            "[hill_climb.keep_guards]\n"
            f"min_median_log_return_bp = {keep_log}\n"
            f"min_win_rate_bp = {keep_win}\n"
            f"max_median_drawdown_bp = {keep_dd}\n"
            f"min_trades_per_sym_month = {keep_trades}\n"
            f"min_expectancy_bp = {keep_exp}\n"
            "[hill_climb.claim_bars]\n"
            f"min_median_log_return_bp = {claim_log}\n"
            f"min_win_rate_bp = {claim_win}\n"
            f"max_median_drawdown_bp = {claim_dd}\n"
            f"min_trades_per_sym_month = {claim_trades}\n"
            f"min_expectancy_bp = {claim_exp}\n"
            "[hill_climb.readiness]\n"
            "min_trades_per_month = 20\n"
            "min_oos_trades = 10\n"
            "min_win_rate_bp = 5000\n"
            "min_profit_factor_x100 = 130\n"
            "min_oos_return_bp = 0\n"
            "max_oos_drawdown_bp = 1500\n"
            "max_mc_p95_drawdown_bp = 2000\n"
            "max_mc_ruin_bp = 500\n"
            "max_avg_duration_hours = 4\n"
            "[hill_climb.geometry]\n"
            + geom_block
        )

    for profile_name in ("aa", "bb", "cc", "dd", "ee"):
        with open(os.path.join(hc_home, "profiles", profile_name + ".toml"), "w") as fh:
            fh.write(hc_profile_toml(profile_name))
    # Fibonacci-style dataset for screen/confirm runs on the ladder engine.
    ff_geometry = (
        "screen_first_bar = 40\n"
        "screen_forward_bars = 80\n"
        "screen_min_windows = 3\n"
        "confirm_first_bar = 40\n"
        "confirm_forward_bars = 400\n"
        "confirm_min_windows = 4\n"
        "holdout_bars = 400\n"
        "stride_bars = 20\n"
        "min_symbols = 3\n"
        "walk_forward_folds = 3\n"
        "walk_forward_min_folds = 2\n"
    )
    with open(os.path.join(hc_home, "profiles", "ff.toml"), "w") as fh:
        fh.write(hc_profile_toml("ff", geometry=ff_geometry))
    claim_geometry = (
        "screen_first_bar = 20\n"
        "screen_forward_bars = 80\n"
        "screen_min_windows = 3\n"
        "confirm_first_bar = 20\n"
        "confirm_forward_bars = 80\n"
        "confirm_min_windows = 4\n"
        "holdout_bars = 80\n"
        "stride_bars = 10\n"
        "min_symbols = 3\n"
        "walk_forward_folds = 1\n"
        "walk_forward_min_folds = 1\n"
    )
    for claim_profile in ("gg", "hh"):
        with open(os.path.join(hc_home, "profiles", claim_profile + ".toml"), "w") as fh:
            fh.write(
                hc_profile_toml(
                    claim_profile,
                    keep_log=0,
                    claim_log=0 if claim_profile == "gg" else 100000,
                    keep_win=0,
                    claim_win=0,
                    keep_dd=100000,
                    claim_dd=100000,
                    keep_trades=0,
                    claim_trades=0,
                    keep_exp=0,
                    claim_exp=0,
                    geometry=claim_geometry,
                )
            )

    def hc_bars(count, base):
        return [
            {"ts_ms": base + i * 900000, "open": "100.0", "high": "101.0", "low": "99.0", "close": "100.5", "volume": "10.0"}
            for i in range(count)
        ]

    def hc_dataset(symbols):
        return {
            "venue": "bitget",
            "source_timeframe": "15m",
            "panel_timeframe": "15m",
            "symbols": symbols,
        }

    # Deliberately unordered symbols and bars: the pin canonicalizes both.
    def hc_synth_bars(count, level):
        out = []
        for i in range(count):
            phase = i * 0.25 + level * 0.01
            open_p = level + 4.0 * math.sin(phase)
            close_p = level + 4.0 * math.sin(phase + 0.1)
            high = max(open_p, close_p) * 1.004
            low = min(open_p, close_p) * 0.996
            out.append({
                "ts_ms": 1_000_000 + i * 900000,
                "open": f"{open_p:.6f}",
                "high": f"{high:.6f}",
                "low": f"{low:.6f}",
                "close": f"{close_p:.6f}",
                "volume": "10.0",
            })
        return out

    confirm_doc = hc_dataset([
        {"symbol": "ETH/USDT:USDT", "bars": hc_synth_bars(4310, 110.0)},
        {"symbol": "BTC/USDT:USDT", "bars": hc_synth_bars(4310, 100.0)},
        {"symbol": "SOL/USDT:USDT", "bars": hc_synth_bars(4310, 120.0)},
    ])
    with open(os.path.join(hc_home, "datasets", hc_conn, "ff.json"), "w") as fh:
        fh.write(json.dumps(confirm_doc))

    dataset_doc = hc_dataset([
        {"symbol": "ETH/USDT:USDT", "bars": list(reversed(hc_bars(2, 2000)))},
        {
            "symbol": "BTC/USDT:USDT",
            "bars": list(reversed(hc_bars(3, 1000))),
            "funding": [{"ts_ms": 1500, "rate": "0.0001"}],
        },
    ])
    canonical_doc = hc_dataset([
        {
            "symbol": "BTC/USDT:USDT",
            "bars": hc_bars(3, 1000),
            "funding": [{"ts_ms": 1500, "rate": "0.0001"}],
        },
        {"symbol": "ETH/USDT:USDT", "bars": hc_bars(2, 2000)},
    ])
    for profile_name, doc in (("aa", dataset_doc), ("ee", canonical_doc)):
        with open(os.path.join(hc_home, "datasets", hc_conn, profile_name + ".json"), "w") as fh:
            fh.write(json.dumps(doc))
    short_doc = hc_dataset([{"symbol": "BTC/USDT:USDT", "bars": []}])
    with open(os.path.join(hc_home, "datasets", hc_conn, "cc.json"), "w") as fh:
        fh.write(json.dumps(short_doc))
    duplicate_bars = hc_bars(2, 1000)
    duplicate_bars[1]["ts_ms"] = duplicate_bars[0]["ts_ms"]
    duplicate_doc = hc_dataset([{"symbol": "BTC/USDT:USDT", "bars": duplicate_bars}])
    with open(os.path.join(hc_home, "datasets", hc_conn, "dd.json"), "w") as fh:
        fh.write(json.dumps(duplicate_doc))
    hc_env = dict(os.environ, NEURATRADE_HOME=hc_home)

    def hc_cli(cli_args):
        # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
        # list-form argv, no shell: arguments are never re-parsed or interpolated.
        return subprocess.run([binary] + cli_args, capture_output=True, text=True, timeout=30, env=hc_env)

    hc_start_args = [
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa",
        "--mode", "backtest", "--max-trials", "5", "--max-compute-ms", "1000", "--seed", "7", "--json",
    ]
    proc = hc_cli(hc_start_args)
    start_env = envelope_of(proc)
    shape = check_envelope_shape(start_env, "strategy.hill_climb.start")
    start_result = start_env.get("result") or {}
    start_run = start_result.get("run") or {}
    run_id = start_run.get("run_id") or ""
    ledger_path = os.path.join(hc_home, "hill-climb", hc_conn, "aa", "ledger.jsonl")
    ledger_text = ""
    if os.path.exists(ledger_path):
        with open(ledger_path) as fh:
            ledger_text = fh.read()
    record(
        "cli hill-climb start drives the bounded trial loop to budget exhaustion with pinned seed and dataset",
        proc.returncode == 0
        and shape is None
        and start_env.get("ok") is True
        and start_env.get("mode") == "backtest"
        and start_run.get("state") == "stopped"
        and start_run.get("stop_reason") == "budget_exhausted"
        and (start_run.get("progress") or {}).get("trials_started") == 5
        and (start_run.get("progress") or {}).get("trials_finished") == 5
        and start_run.get("claim_ref") is None
        and start_result.get("seed") == 7
        and run_id.startswith("run-")
        and (start_result.get("dataset") or {}).get("venue") == "bitget"
        and str((start_result.get("dataset") or {}).get("content_hash", "")).startswith("fnv1a128:")
        and (start_result.get("dataset") or {}).get("symbols") == ["BTC/USDT:USDT", "ETH/USDT:USDT"]
        and ((start_result.get("dataset") or {}).get("bar_count_by_symbol") or [{}])[0].get("bars") == 3
        and ((start_result.get("dataset") or {}).get("bar_count_by_symbol") or [{}, {}])[1].get("bars") == 2
        and '"phase":"screen"' in ledger_text
        and '"verdict":"rejected"' in ledger_text,
        f"exit={proc.returncode} shape={shape} result={json.dumps(start_result)[:160]}",
    )

    # Canonical re-ordering of the same pinned data yields the same content hash.
    ee_start_args = [
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "ee",
        "--mode", "backtest", "--max-trials", "2", "--max-compute-ms", "100", "--seed", "7", "--json",
    ]
    proc = hc_cli(ee_start_args)
    ee_env = envelope_of(proc)
    ee_result = ee_env.get("result") or {}
    ee_run_id = ((ee_result.get("run") or {}).get("run_id")) or ""
    record(
        "cli hill-climb canonical ordering pins the same content hash",
        proc.returncode == 0
        and ee_env.get("ok") is True
        and (ee_result.get("dataset") or {}).get("content_hash") == (start_result.get("dataset") or {}).get("content_hash"),
        f"exit={proc.returncode} hash={(ee_result.get('dataset') or {}).get('content_hash')}",
    )
    if ee_run_id:
        hc_cli(["strategy", "hill-climb", "stop", "--connection", hc_conn, "--profile", "ee", "--run-id", ee_run_id, "--json"])

    # Missing, short or invalid pinned data fails typed before any run is created.
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "cc",
        "--mode", "backtest", "--max-trials", "1", "--max-compute-ms", "100", "--json",
    ])
    short_env = envelope_of(proc)
    short_err = short_env.get("error") or {}
    record(
        "cli hill-climb start with short pinned data is typed snapshot_unavailable",
        proc.returncode == 2
        and short_env.get("ok") is False
        and short_err.get("code") == "snapshot_unavailable"
        and short_err.get("category") == "state",
        f"exit={proc.returncode} err={json.dumps(short_err)[:160]}",
    )
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "dd",
        "--mode", "backtest", "--max-trials", "1", "--max-compute-ms", "100", "--json",
    ])
    dup_env = envelope_of(proc)
    dup_err = dup_env.get("error") or {}
    record(
        "cli hill-climb start with non-increasing timestamps is typed provenance_mismatch",
        proc.returncode == 2
        and dup_env.get("ok") is False
        and dup_err.get("code") == "provenance_mismatch"
        and dup_err.get("category") == "state",
        f"exit={proc.returncode} err={json.dumps(dup_err)[:160]}",
    )

    proc = hc_cli(["strategy", "hill-climb", "status", "--connection", hc_conn, "--profile", "aa", "--run-id", run_id, "--json"])
    status_env = envelope_of(proc)
    shape = check_envelope_shape(status_env, "strategy.hill_climb.status")
    status_result = status_env.get("result") or {}
    record(
        "cli hill-climb status is a read-only snapshot",
        proc.returncode == 0
        and shape is None
        and status_env.get("ok") is True
        and status_result.get("run_id") == run_id
        and status_result.get("state") == "stopped"
        and status_result.get("stop_reason") == "budget_exhausted"
        and (status_result.get("budget") or {}).get("max_trials") == 5
        and (status_result.get("progress") or {}).get("trials_started") == 5,
        f"exit={proc.returncode} shape={shape}",
    )

    # A terminal run releases the writer slot, so a fresh start is admitted.
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa",
        "--mode", "backtest", "--max-trials", "1", "--max-compute-ms", "1000", "--seed", "7", "--json",
    ])
    restart_env = envelope_of(proc)
    restart_run = ((restart_env.get("result") or {}).get("run") or {})
    record(
        "cli hill-climb second start after a terminal run is admitted",
        proc.returncode == 0
        and restart_env.get("ok") is True
        and restart_run.get("state") == "stopped"
        and restart_run.get("run_id") != run_id,
        f"exit={proc.returncode} err={json.dumps(restart_env.get('error') or {})[:160]}",
    )

    hc_stop_args = ["strategy", "hill-climb", "stop", "--connection", hc_conn, "--profile", "aa", "--run-id", run_id, "--json"]
    proc = hc_cli(hc_stop_args)
    stop_env = envelope_of(proc)
    shape = check_envelope_shape(stop_env, "strategy.hill_climb.stop")
    stopped_run = (stop_env.get("result") or {}).get("run") or {}
    record(
        "cli hill-climb stop keeps a terminal budget_exhausted snapshot",
        proc.returncode == 0
        and shape is None
        and stop_env.get("ok") is True
        and stopped_run.get("state") == "stopped"
        and stopped_run.get("stop_reason") == "budget_exhausted",
        f"exit={proc.returncode} shape={shape}",
    )
    proc = hc_cli(hc_stop_args)
    stop_again_env = envelope_of(proc)
    stop_again_run = (stop_again_env.get("result") or {}).get("run") or {}
    record(
        "cli hill-climb stop is idempotent",
        proc.returncode == 0
        and stop_again_env.get("ok") is True
        and stop_again_run.get("state") == "stopped"
        and stop_again_run.get("stop_reason") == "budget_exhausted"
        and (stop_again_run.get("progress") or {}).get("compute_ms") == (stopped_run.get("progress") or {}).get("compute_ms"),
        f"exit={proc.returncode}",
    )

    # A seeded run over windows long enough for the real ladder engine reaches
    # screen and confirm and records both verdicts in ledger.jsonl.
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "ff",
        "--mode", "backtest", "--max-trials", "1", "--max-compute-ms", "60000", "--seed", "11", "--json",
    ])
    confirm_env = envelope_of(proc)
    shape = check_envelope_shape(confirm_env, "strategy.hill_climb.start")
    confirm_run = ((confirm_env.get("result") or {}).get("run") or {})
    confirm_ledger = ""
    confirm_ledger_path = os.path.join(hc_home, "hill-climb", hc_conn, "ff", "ledger.jsonl")
    if os.path.exists(confirm_ledger_path):
        with open(confirm_ledger_path) as fh:
            confirm_ledger = fh.read()
    record(
        "cli hill-climb seeded run evaluates screen and confirm and records verdicts",
        proc.returncode == 0
        and shape is None
        and confirm_env.get("ok") is True
        and confirm_run.get("state") == "stopped"
        and confirm_run.get("stop_reason") == "budget_exhausted"
        and confirm_run.get("claim_ref") is None
        and '"phase":"screen"' in confirm_ledger
        and '"verdict":"kept"' in confirm_ledger
        and '"phase":"confirm"' in confirm_ledger,
        f"exit={proc.returncode} shape={shape} ledger={confirm_ledger[:200]}",
    )

    # Profile-driven claim loop over real ladder replay: gg uses profile-loaded
    # relaxed thresholds and must claim; hh raises the profile claim threshold so
    # the same run cannot claim.
    def hc_calm_bars(count, level):
        out = []
        for i in range(count):
            phase = i * 0.10
            open_p = level * (1.0 + 0.01 * math.sin(phase))
            close_p = level * (1.0 + 0.01 * math.sin(phase + 0.10))
            high = max(open_p, close_p) * 1.0015
            low = min(open_p, close_p) * 0.9985
            out.append({
                "ts_ms": 1_000_000 + i * 900000,
                "open": f"{open_p:.6f}",
                "high": f"{high:.6f}",
                "low": f"{low:.6f}",
                "close": f"{close_p:.6f}",
                "volume": "10.0",
            })
        return out

    claim_doc = hc_dataset([
        {"symbol": "BTC/USDT:USDT", "bars": hc_calm_bars(700, 100.0)},
        {"symbol": "ETH/USDT:USDT", "bars": hc_calm_bars(700, 110.0)},
        {"symbol": "SOL/USDT:USDT", "bars": hc_calm_bars(700, 120.0)},
    ])
    for claim_profile in ("gg", "hh"):
        with open(os.path.join(hc_home, "datasets", hc_conn, claim_profile + ".json"), "w") as fh:
            fh.write(json.dumps(claim_doc))
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "gg",
        "--mode", "backtest", "--max-trials", "4", "--max-compute-ms", "60000", "--seed", "5", "--json",
    ])
    gg_env = envelope_of(proc)
    gg_run = ((gg_env.get("result") or {}).get("run") or {})
    gg_root = os.path.join(hc_home, "hill-climb", hc_conn, "gg")
    gg_claimed = os.path.join(gg_root, "claimed.json")
    gg_ledger_path = os.path.join(gg_root, "ledger.jsonl")
    gg_ledger = ""
    if os.path.exists(gg_ledger_path):
        with open(gg_ledger_path) as fh:
            gg_ledger = fh.read()
    gg_profile_text = ""
    gg_profile_path = os.path.join(hc_home, "profiles", "gg.toml")
    if os.path.exists(gg_profile_path):
        with open(gg_profile_path) as fh:
            gg_profile_text = fh.read()
    record(
        "cli hill-climb seeded profile run reaches holdout and claims with profile champion write",
        proc.returncode == 0
        and gg_env.get("ok") is True
        and gg_run.get("state") == "completed"
        and gg_run.get("stop_reason") == "claimed"
        and gg_run.get("claim_ref") is not None
        and os.path.exists(gg_claimed)
        and '"phase":"holdout"' in gg_ledger
        and '"phase":"walk_forward"' in gg_ledger
        and "lineage_generation = 1" in gg_profile_text
        and "# hill_climb.champion" in gg_profile_text
        and "# keeper comment: stay" in gg_profile_text,
        f"exit={proc.returncode} run={json.dumps(gg_run)[:200]} claimed={os.path.exists(gg_claimed)} ledger={gg_ledger[:160]}",
    )
    proc = hc_cli([
        "strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "hh",
        "--mode", "backtest", "--max-trials", "4", "--max-compute-ms", "60000", "--seed", "5", "--json",
    ])
    hh_env = envelope_of(proc)
    hh_run = ((hh_env.get("result") or {}).get("run") or {})
    hh_root = os.path.join(hc_home, "hill-climb", hc_conn, "hh")
    hh_profile_path = os.path.join(hc_home, "profiles", "hh.toml")
    hh_profile_text = ""
    if os.path.exists(hh_profile_path):
        with open(hh_profile_path) as fh:
            hh_profile_text = fh.read()
    record(
        "cli hill-climb profile-loaded claim threshold is honored",
        proc.returncode == 0
        and hh_env.get("ok") is True
        and hh_run.get("claim_ref") is None
        and not os.path.exists(os.path.join(hh_root, "claimed.json"))
        and "lineage_generation = 0" in hh_profile_text,
        f"exit={proc.returncode} run={json.dumps(hh_run)[:200]}",
    )

    proc = hc_cli(["strategy", "hill-climb", "status", "--connection", hc_conn, "--profile", "aa", "--run-id", "run-missing", "--json"])
    unknown_env = envelope_of(proc)
    unknown_err = unknown_env.get("error") or {}
    record(
        "cli hill-climb unknown run id is a typed state error",
        proc.returncode == 2
        and unknown_env.get("ok") is False
        and unknown_err.get("code") == "run_not_found"
        and unknown_err.get("category") == "state"
        and (unknown_err.get("details") or {}).get("run_id") == "run-missing",
        f"exit={proc.returncode} err={json.dumps(unknown_err)[:160]}",
    )

    malformed_cases = [
        ("unknown flag", ["strategy", "hill-climb", "status", "--connection", hc_conn, "--profile", "aa", "--run-id", run_id, "--bogus", "1"], "arguments"),
        ("duplicate flag", ["strategy", "hill-climb", "status", "--connection", hc_conn, "--connection", hc_conn, "--profile", "aa", "--run-id", run_id], "connection_id"),
        ("zero max trials", ["strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa", "--mode", "backtest", "--max-trials", "0", "--max-compute-ms", "1"], "budget.max_trials"),
        ("overflow max trials", ["strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa", "--mode", "backtest", "--max-trials", "4294967296", "--max-compute-ms", "1"], "budget.max_trials"),
        ("zero compute budget", ["strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa", "--mode", "backtest", "--max-trials", "1", "--max-compute-ms", "0"], "budget.max_compute_ms"),
        ("wrong scalar type", ["strategy", "hill-climb", "start", "--connection", hc_conn, "--profile", "aa", "--mode", "backtest", "--max-trials", "abc", "--max-compute-ms", "1"], "budget.max_trials"),
        ("missing run id", ["strategy", "hill-climb", "status", "--connection", hc_conn, "--profile", "aa"], "run_id"),
    ]
    malformed_ok = True
    malformed_details = []
    for label, args, want_field in malformed_cases:
        proc = hc_cli(args)
        env = envelope_of(proc)
        shape = check_envelope_shape(env, env.get("op", ""))
        err = env.get("error") or {}
        ok = (
            proc.returncode == 2
            and shape is None
            and env.get("ok") is False
            and err.get("code") == "invalid_request"
            and err.get("category") == "usage"
            and (err.get("details") or {}).get("field") == want_field
        )
        if not ok:
            malformed_ok = False
            malformed_details.append(f"{label}: exit={proc.returncode} shapeless={shape is None} err={json.dumps(err)[:120]}")
    record("cli hill-climb malformed arguments are typed invalid_request usage errors", malformed_ok, "; ".join(malformed_details))

    proc = hc_cli(["strategy", "hill-climb", "status", "--connection", hc_conn, "--profile", "aa", "--run-id", run_id, "--json"])
    final_status_env = envelope_of(proc)

    # MCP over the same hill-climb home: parity with CLI, isError on failures.
    # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
    hc_mcp = subprocess.Popen([binary, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=hc_env)
    os.set_blocking(hc_mcp.stdout.fileno(), False)
    hc_responses = {}
    hc_buf = b""

    def hc_send(frame):
        hc_mcp.stdin.write((frame if frame.endswith("\n") else frame + "\n").encode())
        hc_mcp.stdin.flush()

    def hc_rpc(rid, method, params=None):
        frame = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            frame["params"] = params
        hc_send(json.dumps(frame))

    def hc_drain(ids, timeout=20.0):
        nonlocal hc_buf
        deadline = time.monotonic() + timeout
        pending = set(ids)
        while pending and time.monotonic() < deadline:
            ready, _, _ = select.select([hc_mcp.stdout], [], [], max(0.0, deadline - time.monotonic()))
            if not ready:
                break
            chunk = hc_mcp.stdout.read()
            if not chunk:
                break
            hc_buf += chunk
            while b"\n" in hc_buf:
                raw, hc_buf = hc_buf.split(b"\n", 1)
                line = raw.decode().strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(frame, dict) and "id" in frame:
                    hc_responses[frame["id"]] = frame
                    pending.discard(frame["id"])
        return not pending

    hc_send(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}))
    hc_rpc(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "nt-e2e-hc", "version": "0"}})
    hc_drain({1})
    hc_rpc(10, "tools/call", {"name": "nt_hill_climb_status", "arguments": {"connection_id": hc_conn, "profile_id": "aa", "run_id": run_id}})
    hc_rpc(11, "tools/call", {"name": "nt_hill_climb_status", "arguments": {"connection_id": hc_conn, "profile_id": "aa", "run_id": "run-missing"}})
    hc_rpc(12, "tools/call", {"name": "nt_hill_climb_start", "arguments": {"connection_id": hc_conn, "profile_id": "aa", "mode": "backtest", "budget": {"max_trials": 0, "max_compute_ms": 1}}})
    hc_rpc(13, "tools/call", {"name": "nt_hill_climb_start", "arguments": {"connection_id": hc_conn, "profile_id": "aa", "mode": "backtest", "budget": {"max_trials": 1, "max_compute_ms": 1}, "seed": "x"}})
    hc_rpc(14, "tools/call", {"name": "nt_hill_climb_start", "arguments": {"connection_id": hc_conn, "profile_id": "aa", "mode": "backtest", "budget": {"max_trials": 1, "max_compute_ms": 1}, "extra": 1}})
    hc_drain({10, 11, 12, 13, 14})

    hc_status_frame = hc_responses.get(10, {})
    hc_status_result = hc_status_frame.get("result") or {}
    hc_status_env = response_envelope(hc_status_frame)
    record(
        "mcp nt_hill_climb_status parity with CLI envelope",
        hc_status_frame.get("result") is not None
        and hc_status_result.get("isError") is not True
        and strip_generated(hc_status_env) == strip_generated(final_status_env),
        json.dumps(hc_status_env)[:160],
    )

    hc_fail_checks = []
    for rid, want_code, want_field in ((11, "run_not_found", None), (12, "invalid_request", "budget.max_trials"), (13, "invalid_request", "seed"), (14, "invalid_request", "arguments")):
        frame = hc_responses.get(rid, {})
        result = frame.get("result") or {}
        env = response_envelope(frame)
        err = env.get("error") or {}
        ok = (
            result.get("isError") is True
            and env.get("ok") is False
            and err.get("code") == want_code
            and (want_field is None or (err.get("details") or {}).get("field") == want_field)
        )
        hc_fail_checks.append(ok)
    record(
        "mcp hill-climb failures return typed isError payloads",
        all(hc_fail_checks) and len(hc_fail_checks) == 4,
        json.dumps([response_envelope(hc_responses.get(rid, {})) for rid in (11, 12, 13, 14)])[:240],
    )

    hc_mcp.stdin.close()
    try:
        hc_exit = hc_mcp.wait(timeout=10)
    except subprocess.TimeoutExpired:
        hc_mcp.kill()
        hc_exit = -1
    record("mcp hill-climb session clean EOF exit", hc_exit == 0, f"exit={hc_exit}")

    # --- ACP v1 session lifecycle over CLI ---------------------------------
    def acp_cli(args):
        return hc_cli(["acp", "session"] + args)

    def acp_envelope(proc):
        return envelope_of(proc)

    proc = acp_cli([
        "create", "--connection", hc_conn, "--profile", "aa", "--mode", "backtest",
        "--max-trials", "2", "--max-compute-ms", "100000", "--risk-policy", "default-local-risk",
        "--seed", "7", "--session-id", "acp-e2e-1", "--json",
    ])
    acp_create_env = acp_envelope(proc)
    shape = check_envelope_shape(acp_create_env, "acp.session.create")
    acp_created = acp_create_env.get("result") or {}
    acp_events_1 = os.path.join(hc_home, "acp", "sessions", "acp-e2e-1.events.jsonl")
    record(
        "cli acp session create binds connection/profile/mode/budget/risk policy and emits ordered artifact event",
        proc.returncode == 0
        and shape is None
        and acp_create_env.get("ok") is True
        and acp_created.get("session_id") == "acp-e2e-1"
        and acp_created.get("run_id")
        and acp_created.get("state") == "active"
        and acp_created.get("promotion_stage") == "paper"
        and (acp_created.get("budget") or {}).get("max_trials") == 2
        and acp_created.get("seed") == 7
        and len(acp_created.get("events") or []) == 1
        and (acp_created.get("events") or [{}])[0].get("event") == "artifact_written"
        and (acp_created.get("events") or [{}])[0].get("seq") == 1
        and os.path.exists(acp_events_1),
        f"exit={proc.returncode} shape={shape} result={json.dumps(acp_created)[:200]}",
    )
    proc = acp_cli(["step", "--session-id", "acp-e2e-1", "--json"])
    step_env = acp_envelope(proc)
    stepped = step_env.get("result") or {}
    record(
        "cli acp session step advances one trial and checkpoints paused",
        proc.returncode == 0
        and step_env.get("ok") is True
        and stepped.get("run_state") == "paused"
        and (stepped.get("progress") or {}).get("trials_started") == 1,
        f"exit={proc.returncode} result={json.dumps(stepped)[:160]}",
    )
    proc = acp_cli(["cancel", "--session-id", "acp-e2e-1", "--json"])
    cancel_env = acp_envelope(proc)
    cancelled = cancel_env.get("result") or {}
    proc_resume = acp_cli(["resume", "--session-id", "acp-e2e-1", "--json"])
    resume_env = acp_envelope(proc_resume)
    resumed = resume_env.get("result") or {}
    record(
        "cli acp session cancel checkpoints and resume restores pins, seed, budget and progress",
        proc.returncode == 0
        and cancel_env.get("ok") is True
        and cancelled.get("state") == "cancelled"
        and cancelled.get("run_state") == "paused"
        and proc_resume.returncode == 0
        and resume_env.get("ok") is True
        and resumed.get("state") == "active"
        and resumed.get("dataset_hash") == acp_created.get("dataset_hash")
        and resumed.get("seed") == 7
        and (resumed.get("budget") or {}).get("max_trials") == 2
        and (resumed.get("progress") or {}).get("trials_started") == 1,
        f"cancel_exit={proc.returncode} resume_exit={proc_resume.returncode} resumed={json.dumps(resumed)[:160]}",
    )
    proc = acp_cli(["step", "--session-id", "acp-e2e-1", "--json"])
    step2_env = acp_envelope(proc)
    stepped2 = step2_env.get("result") or {}
    proc = acp_cli(["close", "--session-id", "acp-e2e-1", "--json"])
    close_env = acp_envelope(proc)
    closed = close_env.get("result") or {}
    proc_resume_closed = acp_cli(["resume", "--session-id", "acp-e2e-1", "--json"])
    resume_closed_env = acp_envelope(proc_resume_closed)
    proc_close_again = acp_cli(["close", "--session-id", "acp-e2e-1", "--json"])
    close_again_env = acp_envelope(proc_close_again)
    events_1 = []
    if os.path.exists(acp_events_1):
        with open(acp_events_1) as fh:
            for line in fh:
                line = line.strip()
                if line:
                    events_1.append(json.loads(line))
    seq_ok = all(ev.get("seq") == i + 1 for i, ev in enumerate(events_1))
    bound_ok = all(ev.get("session_id") == "acp-e2e-1" and ev.get("run_id") == acp_created.get("run_id") for ev in events_1)
    event_kinds = [ev.get("event") for ev in events_1]
    record(
        "cli acp session close ends the session and cannot restart a terminal run",
        proc_resume_closed.returncode != 0
        and resume_closed_env.get("ok") is False
        and (resume_closed_env.get("error") or {}).get("code") == "invalid_request"
        and proc_close_again.returncode == 0
        and close_again_env.get("ok") is True
        and close_env.get("ok") is True
        and closed.get("state") == "closed"
        and step2_env.get("ok") is True
        and stepped2.get("run_state") == "stopped"
        and (stepped2.get("progress") or {}).get("trials_started") == 2,
        f"close_exit={proc.returncode} resume_exit={proc_resume_closed.returncode}",
    )
    record(
        "cli acp event stream is ordered with monotonic seq and discriminated payloads",
        seq_ok
        and bound_ok
        and "artifact_written" in event_kinds
        and "candidate_evaluated" in event_kinds
        and "metric_tick" in event_kinds
        and len(events_1) >= 5
        and all(
            ev.get("event") != "candidate_evaluated" or ("candidate_id" in ev and "phase" in ev and "verdict" in ev)
            for ev in events_1
        )
        and all(
            ev.get("event") != "metric_tick" or ("phase" in ev and "progress" in ev)
            for ev in events_1
        ),
        json.dumps({"seq_ok": seq_ok, "bound_ok": bound_ok, "kinds": event_kinds})[:240],
    )

    # --- ACP promotion approval gates using the gg claimed champion -------
    gg_claim_path = os.path.join(hc_home, "hill-climb", hc_conn, "gg", "claimed.json")
    gg_claim = {}
    if os.path.exists(gg_claim_path):
        with open(gg_claim_path) as fh:
            gg_claim = json.load(fh)
    os.makedirs(os.path.join(hc_home, "readiness"), exist_ok=True)
    now_ms = int(time.time() * 1000)
    manifest = {
        "schema_version": "real-money-readiness/v2",
        "manifest_ref": "manifest-e2e",
        "candidate_ref": gg_claim.get("candidate_id") or "",
        "cohort_ref": gg_claim.get("dataset_hash") or "",
        "passed": True,
        "issued_at_ms": 0,
        "expires_at_ms": now_ms + 3600000,
    }
    with open(os.path.join(hc_home, "readiness", "manifest-e2e.json"), "w") as fh:
        fh.write(json.dumps(manifest))
    passing_evidence = {
        "timeframe_minutes": 5,
        "main": {
            "present": True, "trades_per_month": 25, "win_rate_bp": 5500,
            "gross_profit_micros": 1300000, "gross_loss_micros": 1000000,
            "net_expectancy_bp": 5, "avg_duration_minutes": 120,
        },
        "oos": {
            "present": True, "trades": 15, "net_return_bp": 10,
            "max_drawdown_bp": 1000, "claim_oos_bars": True,
        },
        "monte_carlo": {"present": True, "p95_max_drawdown_bp": 1500, "ruin_probability_bp": 300},
    }
    proc = acp_cli([
        "create", "--connection", hc_conn, "--profile", "gg", "--mode", "paper",
        "--max-trials", "1", "--max-compute-ms", "1000", "--risk-policy", "default-local-risk",
        "--seed", "5", "--session-id", "acp-promo", "--json",
    ])
    promo_created_env = acp_envelope(proc)
    record(
        "cli acp session create binds the claimed profile for promotion",
        proc.returncode == 0
        and promo_created_env.get("ok") is True
        and (promo_created_env.get("result") or {}).get("promotion_stage") == "paper"
        and (promo_created_env.get("result") or {}).get("claim_ref") is None,
        f"exit={proc.returncode} err={json.dumps(promo_created_env.get('error') or {})[:160]}",
    )
    to_testnet = {
        "session_id": "acp-promo",
        "promotion": {"to_stage": "testnet", "evidence": passing_evidence, "manifest_ref": ""},
    }
    proc = acp_cli(["step", "--input", json.dumps(to_testnet), "--json"])
    testnet_env = acp_envelope(proc)
    testnet_result = testnet_env.get("result") or {}
    record(
        "cli acp non-live promotion advances one stage with passing readiness evidence",
        proc.returncode == 0
        and testnet_env.get("ok") is True
        and testnet_result.get("promotion_stage") == "testnet"
        and testnet_result.get("awaiting_approval") is False,
        f"exit={proc.returncode} result={json.dumps(testnet_result)[:160]}",
    )
    to_micro = {
        "session_id": "acp-promo",
        "promotion": {"to_stage": "micro_live", "evidence": passing_evidence, "manifest_ref": "manifest-e2e"},
    }
    proc = acp_cli(["step", "--input", json.dumps(to_micro), "--json"])
    micro_env = acp_envelope(proc)
    micro_result = micro_env.get("result") or {}
    approval_id = micro_result.get("pending_approval_id") or ""
    record(
        "cli acp live promotion requires a current v2 manifest and emits approval_required",
        proc.returncode == 0
        and micro_env.get("ok") is True
        and micro_result.get("promotion_stage") == "testnet"
        and micro_result.get("awaiting_approval") is True
        and approval_id != "",
        f"exit={proc.returncode} result={json.dumps(micro_result)[:120]} err={json.dumps(micro_env.get('error') or {})[:200]}",
    )
    deny_req = {"session_id": "acp-promo", "approval": {"approval_id": approval_id, "decision": "deny", "reason": "hold"}}
    proc = acp_cli(["step", "--input", json.dumps(deny_req), "--json"])
    deny_env = acp_envelope(proc)
    record(
        "cli acp denied live approval cannot advance the stage",
        proc.returncode == 1
        and deny_env.get("ok") is False
        and (deny_env.get("error") or {}).get("code") == "promotion_blocked"
        and (deny_env.get("error") or {}).get("category") == "risk_gate",
        f"exit={proc.returncode} err={json.dumps(deny_env.get('error') or {})[:160]}",
    )
    proc = acp_cli(["step", "--input", json.dumps(to_micro), "--json"])
    micro2_env = acp_envelope(proc)
    micro2_result = micro2_env.get("result") or {}
    approval_id2 = micro2_result.get("pending_approval_id") or ""
    approve_req = {"session_id": "acp-promo", "approval": {"approval_id": approval_id2, "decision": "approve", "reason": "ok"}}
    proc = acp_cli(["step", "--input", json.dumps(approve_req), "--json"])
    approve_env = acp_envelope(proc)
    approve_result = approve_env.get("result") or {}
    proc_replay = acp_cli(["step", "--input", json.dumps(approve_req), "--json"])
    replay_env = acp_envelope(proc_replay)
    promo_events_path = os.path.join(hc_home, "acp", "sessions", "acp-promo.events.jsonl")
    promo_events = []
    if os.path.exists(promo_events_path):
        with open(promo_events_path) as fh:
            for line in fh:
                line = line.strip()
                if line:
                    promo_events.append(json.loads(line))
    approval_events = [e for e in promo_events if e.get("event") == "approval_required"]
    promo_seq_ok = all(ev.get("seq") == i + 1 for i, ev in enumerate(promo_events))
    record(
        "cli acp approved live step advances once, replay is blocked, approval event payload is complete",
        proc.returncode == 0
        and approve_env.get("ok") is True
        and approve_result.get("promotion_stage") == "micro_live"
        and approve_result.get("awaiting_approval") is False
        and approval_id2 != ""
        and proc_replay.returncode == 1
        and replay_env.get("ok") is False
        and "approval_replayed" in json.dumps(replay_env.get("error") or {})
        and approval_events
        and all(
            e.get("approval_id") and e.get("action") == "promotion" and e.get("claim_ref")
            and e.get("evidence_ref") and e.get("expires_at") is not None
            and e.get("from_stage") and e.get("to_stage")
            for e in approval_events
        )
        and promo_seq_ok
        and any(e.get("event") == "risk_guard_tripped" and e.get("reason_code") == "approval_denied" for e in promo_events),
        f"approve_exit={proc.returncode} replay_exit={proc_replay.returncode} stage={approve_result.get('promotion_stage')}",
    )

    passed = sum(1 for r in RESULTS if r["ok"])
    total = len(RESULTS)
    print(f"\n{passed}/{total} cases passed")
    if report_path:
        tmp_report = report_path + ".tmp"
        with open(tmp_report, "w") as fh:
            json.dump({"passed": passed, "total": total, "cases": RESULTS}, fh, indent=2)
        os.replace(tmp_report, report_path)
        print(f"report: {report_path}")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
