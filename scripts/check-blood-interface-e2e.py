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
    want_tools = sorted(["nt_system_status", "nt_market_snapshot", "nt_market_candles", "nt_portfolio_summary", "nt_risk_status", "nt_readiness_check"])
    record("mcp tools/list six read-only tools", names == want_tools and all((t.get("annotations") or {}).get("readOnlyHint") for t in tools), json.dumps(names))
    by_name = {t.get("name"): t for t in tools}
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
