# Peer profiles

These are product and engineering references, not a feature certification for
every upstream version, exchange, edition, or hosted offering. “Adopt” means
adopt the pattern; it does not mean copy code, defaults, or trading parameters.

## Hummingbot

- **Architecture/config:** Python/Cython client, YAML client/connector and
  strategy configuration; separate TypeScript Gateway for DEX access.
- **Venues/interfaces:** CEX credentials are connector-scoped; Gateway uses
  wallet/network/connector choices for on-chain routes. Interactive CLI and
  Gateway API are separate surfaces.
- **Search/risk/parity:** Scripts and controllers cover market-making and
  arbitrage. Paper trading exercises strategy behavior with synthetic balances
  and fills; it is not execution equivalence, and a core hill-climber is not the
  benchmark here.
- **Adopt vs avoid:** Adopt connector-scoped config and an explicit dry mode.
  Avoid a mandatory extra service for ordinary CEX operation or shared secrets
  across venues.
- **Sources:** [client repository](https://github.com/hummingbot/hummingbot),
  [YAML config](https://hummingbot.org/client/config-files/),
  [Gateway](https://github.com/hummingbot/gateway).

## Freqtrade

- **Architecture/config:** Python bot with JSON config, exchange settings and
  Python strategy templates; CLI and environment overrides can affect runs.
- **Venues/interfaces:** CCXT-backed exchanges; CLI, REST, and Telegram.
  Wallet balance here is an exchange-account concept, not key custody.
- **Search/risk/parity:** Optuna Hyperopt evaluates parameter candidates
  against configurable objectives. Protection plugins include cooldown,
  drawdown and stop-loss locks. Backtest, dry-run and live reuse strategies
  but differ in fill assumptions and available data.
- **Adopt vs avoid:** Adopt declarative protection inputs and identical
  strategy parameters across modes. Avoid optimizing and reporting on the
  same sample or equating backtest fills with live fills.
- **Sources:** [repository](https://github.com/freqtrade/freqtrade),
  [Hyperopt](https://www.freqtrade.io/en/stable/hyperopt/),
  [protections](https://www.freqtrade.io/en/stable/plugins/).

## NautilusTrader

- **Architecture/config:** Rust-native, event-driven core with Python bindings
  and typed configurations for strategies, venues, and data/execution clients.
- **Venues/interfaces:** Multi-asset and multi-venue adapters, with Rust and
  Python APIs rather than a consumer marketplace.
- **Search/risk/parity:** Backtest, fixed-point instrument types, simulation
  clocks, execution/risk engines and reconciliation form the benchmark.
  Search is built on top of the research runtime. Venue latency and external
  activity mean live and simulated traces need not match exactly.
- **Adopt vs avoid:** Adopt normalized events, explicit clocks and instrument
  precision. Avoid importing a full multi-asset topology for a narrow port.
- **Sources:** [repository](https://github.com/nautechsystems/nautilus_trader),
  [backtest concepts](https://nautilustrader.io/docs/latest/concepts/backtesting/).

## Passivbot

- **Architecture/config:** Python CLI/orchestration and a shared Rust planner
  for perpetual futures grid/averaging. JSON holds strategy settings; check
  release-specific input support before assuming TOML is a portable format.
- **Venues/interfaces:** CLI and account/venue selection. Bybit, Bitget and
  Binance are venue references; support and behavior must be pinned per release.
  Wallet exposure refers to exchange margin balance, not chain routing.
- **Search/risk/parity:** Evolutionary search scores many backtests; exposure
  limits and drawdown-related controls constrain strategy behavior. The shared
  order planner helps compare live and simulation decisions, not exchange fills.
- **Adopt vs avoid:** Adopt shared planning logic and exposure-aware sizing.
  Avoid treating optimized averaging settings as automatically live-safe.
- **Source:** [repository and operator documentation](https://github.com/enarjord/passivbot).

## OctoBot

- **Architecture/config:** Python automation runtime with profiles that group
  strategy settings and can be imported or shared.
- **Venues/interfaces:** Multi-exchange workflows, web interface, Telegram,
  demo accounts and manual tools. Hosted discovery/copytrade is a product
  benchmark; do not assume it ships in the open-source node.
- **Search/risk/parity:** Demo and historical testing help evaluate settings;
  no specific upstream optimizer or exchange-equivalence guarantee is the
  benchmark. Keep simulated balances distinct from live ones.
- **Adopt vs avoid:** Adopt versioned import/export and a review-before-activate
  flow. Avoid bundling secrets, implicitly following leaders, or presenting
  published results as audited performance.
- **Sources:** [repository](https://github.com/Drakkar-Software/OctoBot),
  [profile sharing guide](https://github.com/Drakkar-Software/OctoBot/blob/master/docs/content/guides/octobot-configuration/sharing-and-importing-octobot-profiles.md).

## Jesse

- **Architecture/config:** Python framework and strategy API with Rust-powered
  indicators. Strategy methods act as a DSL embedded in Python; project routes
  select instruments, timeframes, and strategies.
- **Venues/interfaces:** Spot and futures workflows, depending on edition and
  installation; CLI/dashboard, research API and MCP. Some live connectors
  should not be inferred from the open-source backtester.
- **Search/risk/parity:** Optuna and Ray for search; backtests, held-out
  evaluation and Monte Carlo for research. Futures margin and liquidation
  behavior are accounting benchmarks. Pin inputs and execution assumptions
  for deterministic replay rather than assuming replay matches a live venue.
- **Adopt vs avoid:** Adopt a small strategy interface, chronological
  validation and inspectable fill traces. Avoid requiring arbitrary Python
  code in portable and untrusted strategy manifests.
- **Source:** [repository and research feature list](https://github.com/jesse-ai/jesse).

## Coinbase AgentKit

- **Architecture/config:** TypeScript and Python libraries with pluggable wallet
  and action providers, configured by network and provider settings.
- **Venues/interfaces:** On-chain networks, wallets, and protocol actions
  including DEX operations where supported. MCP examples and adapters expose
  actions to agents via tools/function calling, not via a CEX engine.
- **Search/risk/parity:** Not a strategy optimizer or historical simulator.
  Choose which action providers are available; application policy still owns
  live authorization, transaction bounds and failure handling.
- **Adopt vs avoid:** Adopt typed tools and capability-scoped action dispatch.
  Avoid relying on prompt instructions or tool discovery as trade authorization.
- **Source:** [repository, supported providers and MCP examples](https://github.com/coinbase/agentkit).
