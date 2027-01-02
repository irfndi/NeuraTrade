# NeuraTrade trading-tool parity corpus

Use this corpus to plan product features (connection profiles, CLI/MCP/ACP,
hill-climbing, and marketplace/copytrade) and to give Neura's Blood port a set
of reproducible integration, E2E, fuzz, TLA+, and Lean verification targets.
It describes the pinned TypeScript, Rust, and Bend checkout—not the old Go
backend and not a claim that the Blood port or these scenarios already pass.

## Capability matrix

| Tool | Profiles and venues | Strategies and search | Safety and parity | Operator and distribution surfaces |
| --- | --- | --- | --- | --- |
| NeuraTrade | Env/JSON config and per-symbol strategy profiles; Binance, Bitget, Bybit adapters with different coverage | Grid, ladder, Flow Ignition, scalping; screen/confirm mutation loop | Pre-trade guards and latches; TS/Rust replay fixtures and Bend laws; no general live-equivalence claim | Bun CLI and Telegram service; no shipped MCP/ACP or strategy marketplace identified |
| Hummingbot | YAML configuration; multiple CEX connections and Gateway wallet-backed DEX connectors | Market-making and arbitrage scripts/controllers; no core Hyperopt equivalent established here | Paper mode and connector-specific checks; paper fills do not reproduce venue behavior | Interactive CLI and Gateway API |
| Freqtrade | JSON config and exchange setting; CCXT-backed venues | Python templates; Optuna Hyperopt, not a guaranteed hill climber | Protection plugins; common strategy flow across backtest/dry-run/live with documented differences | CLI, REST, Telegram |
| NautilusTrader | Typed node/adapter configs; multi-venue market and execution adapters | Strategy actors over event streams; reusable research/live logic | Rust core, fixed-point values, execution/risk engine, deterministic simulated time | Rust/Python libraries and node configuration |
| Passivbot | JSON strategy configuration, exchange/account selection; futures venue support varies by release | Rust grid and averaging planner; evolutionary parameter search | Exposure and drawdown controls; planner reused by live and backtest, not identical fills | Python CLI; release-specific config and venue tooling |
| OctoBot | Import/export profiles; multi-exchange automation | Profile-driven grid and other automation; demo/backtest/live | Simulated funds and runtime checks; exact simulator/live equivalence not established | Web/Telegram; hosted sharing and copytrade are product references, not open-source parity claims |
| Jesse | Project routes and configuration; spot/futures where supported | Python strategy API; Optuna and held-out research | Futures liquidation/margin modeling; deterministic replay is a test goal, not a live guarantee | CLI/dashboard, research API and MCP; live access can vary by distribution |
| Coinbase AgentKit | Multi-network wallet providers and on-chain action providers | Composable agent tools; no trading strategy optimizer | Action/provider scoping and app-controlled guardrails; no CEX risk engine or historical simulator | MCP examples and framework/function-calling adapters |

See [peer profiles](peer-profiles.md) for upstream sources and adoption notes.

## How to consume

1. **Product sessions:** filter [corpus.json](corpus.json) by domain and
   priority. Use its stable capability IDs in design notes and backlog items.
   Treat peer ratings as qualitative: `full` means a direct analogue,
   `partial` means a narrower or adjacent analogue, and `none` means no
   relevant support established in the reviewed scope, not proof of absence.
   NeuraTrade evidence is relative to the repo root; it may show the nearest
   existing building block, not a working implementation of the whole row.
   An empty array means no relevant local evidence was found.
2. **Blood port:** use the `baseline_commit` in the corpus to pin TS/Rust/Bend
   references. Join [verification-scenarios.json](verification-scenarios.json)
   to the corpus on `capability_id`; key each result on the scenario `id`.
   Record the fixture revision, input and configuration, units, and outcome
   (pass, fail or not run). Apply only the comparator and tolerances named by
   the scenario/fixture. Peer behavior motivates each case; the stated oracle,
   not the peer implementation, defines pass/fail.
3. **Verification layers:** use integration tests for shared decisions and
   adapter contracts; E2E for CLI/restart boundaries with fake venues; and
   seeded fuzzing with shrunk counterexamples for numeric and malformed inputs.
   Model bounded transitions with [irfndi/tla-blood](https://github.com/irfndi/tla-blood);
   record bounds and counterexample traces, and do not count incomplete
   exploration as a pass. Use Lean to prove the arithmetic or risk predicate
   independently, then check that Blood implements the modeled operations.
   An empty `existing_fixtures` means a new case, not a pass or a port blocker
   by itself. Never submit real orders from corpus-driven verification.

## Prioritized gaps

- **P0 — port safety and reproducibility:** preserve approval, latch and
  reconciliation semantics; prove risk arithmetic; compare ordered grid/ladder
  replay and restart behavior; isolate credentials and keep paper/demo/live
  routing fail-closed. Close these before treating Blood as a replacement.
- **P1 — product and research parity:** named connection profiles, consistent
  venue routing, portable strategy profiles, CLI behavior and repeatable
  screen/confirm promotion with chronological holdouts.
- **P2 — optional surfaces:** wallet/network routing, scoped MCP and ACP,
  strategy package manifests and performance disclosures. These do not
  gate baseline engine parity.
- **P3 — separate product discovery:** marketplace and copytrade; keep
  import, leader consent and follower-local risk separate from live execution.
