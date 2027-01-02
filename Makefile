# NeuraTrade - TypeScript-first Makefile
# The Go backend was removed 2026-08-10 (archived at tag backup/go-backend-2026-08-10).
# This file now covers only the TS services: services/neuratrade-cli-ts and
# services/telegram-service.

APP_NAME=neuratrade
OXFMT_VERSION := 0.84.0

RED=\033[0;31m
GREEN=\033[0;32m
YELLOW=\033[1;33m
BLUE=\033[0;34m
NC=\033[0m

# Quality gates below are shipped repo content: a missing service directory is
# a checkout error and must FAIL, not print a green "Skipping". A missing
# toolchain (bun) is a legitimate skip for LOCAL convenience only: in CI (CI
# set) a missing bun is a hard failure unless ALLOW_SKIP=1 is passed
# explicitly, so a broken runner cannot report green with nothing checked
# (clever-cabin-8xv). Each bun decision sits inside a single if/else recipe
# line — an `exit 0` in one recipe line does NOT stop the following lines.
.PHONY: help all services-setup telegram-setup cli-ts-setup fmt fmt-check lint typecheck \
	test test-cli-ts test-frontend build-ts logs-ts autoresearch-test autoresearch-once \
	autoresearch-loop autoresearch-parallel champion-paper champion-demo champion-soak \
	native-check native-box native-ship bd-close-qa

all: typecheck

help: ## Show this help message
	@echo 'Usage: make [target]'
	@echo ''
	@echo 'Targets:'
	@awk 'BEGIN {FS = ":.*?## "} /^[a-zA-Z_-]+:.*?## / {printf "  $(BLUE)%-20s$(NC) %s\n", $$1, $$2}' $(MAKEFILE_LIST)

telegram-setup: ## Install Telegram service dependencies
	@echo "$(GREEN)Installing Telegram service dependencies...$(NC)"
	@if [ ! -d "services/telegram-service" ]; then echo "$(RED)missing services/telegram-service$(NC)" >&2; exit 1; fi
	@if ! command -v bun >/dev/null 2>&1; then \
		echo "$(YELLOW)Skipping Telegram setup - bun not found$(NC)"; \
	else \
		cd services/telegram-service && bun install --frozen-lockfile; \
	fi

cli-ts-setup: ## Install TypeScript CLI dependencies
	@echo "$(GREEN)Installing TypeScript CLI dependencies...$(NC)"
	@if [ ! -d "services/neuratrade-cli-ts" ]; then echo "$(RED)missing services/neuratrade-cli-ts$(NC)" >&2; exit 1; fi
	@if ! command -v bun >/dev/null 2>&1; then \
		echo "$(YELLOW)Skipping TypeScript CLI setup - bun not found$(NC)"; \
	else \
		cd services/neuratrade-cli-ts && bun install --frozen-lockfile; \
	fi

services-setup: telegram-setup cli-ts-setup ## Install service dependencies
	@echo "$(GREEN)Service dependencies ready$(NC)"

build-ts: cli-ts-setup blood-bridge-build ## Type-check and compile the TypeScript CLI plus its Blood library
	@echo "$(GREEN)Building $(APP_NAME) TypeScript CLI...$(NC)"
	@mkdir -p bin
	@if [ ! -d "services/neuratrade-cli-ts" ]; then echo "$(RED)missing services/neuratrade-cli-ts$(NC)" >&2; exit 1; fi
	@if ! command -v bun >/dev/null 2>&1; then \
		if [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
			echo "$(RED)bun not found: build-ts cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
		fi; \
		echo "$(YELLOW)Skipping TypeScript CLI build - bun not found (no build performed)$(NC)"; \
	else \
		cd services/neuratrade-cli-ts && bunx tsc --noEmit && bun build index.ts --compile --outfile ../../bin/neuratrade-ts || exit $$?; \
		cp ../../blood/libneuratrade-blood.so ../../bin/libneuratrade-blood.so || exit $$?; \
		if [ -x ../../bin/neuratrade-ts ]; then echo "$(GREEN)Build complete: bin/neuratrade-ts$(NC)"; \
		else echo "$(RED)Build did not produce bin/neuratrade-ts$(NC)" >&2; exit 1; fi; \
	fi

fmt: ## Format TS code
	@if [ -d "services/telegram-service" ] && command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Formatting Telegram service...$(NC)"; \
		cd services/telegram-service && bunx oxfmt@$(OXFMT_VERSION); \
	fi
	@if [ -d "services/neuratrade-cli-ts" ] && command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Formatting TypeScript CLI...$(NC)"; \
		root="$$(pwd)"; cd services/neuratrade-cli-ts && bunx oxfmt@$(OXFMT_VERSION) . "$$root/scripts/check-blood-bridge-parity.ts" "$$root/scripts/bench-blood-bridge.ts"; \
	fi

fmt-check: ## Check if code is formatted (for CI)
	@if [ ! -d "services/telegram-service" ] || [ ! -d "services/neuratrade-cli-ts" ]; then \
		echo "$(RED)missing service directory (fmt-check requires both)$(NC)" >&2; exit 1; \
	fi; \
	if command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Checking Telegram formatting...$(NC)"; \
		(cd services/telegram-service && bunx oxfmt@$(OXFMT_VERSION) --check .) || exit $$?; \
		echo "$(GREEN)Checking TypeScript CLI formatting...$(NC)"; \
		root="$$(pwd)"; (cd services/neuratrade-cli-ts && bunx oxfmt@$(OXFMT_VERSION) --check . "$$root/scripts/check-blood-bridge-parity.ts" "$$root/scripts/bench-blood-bridge.ts") || exit $$?; \
		echo "$(GREEN)Format checks passed!$(NC)"; \
	elif [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
		echo "$(RED)bun not found: fmt-check cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
	else \
		echo "$(YELLOW)Skipping format checks - bun not found (local skip; CI fails)$(NC)"; \
	fi

lint: ## Run lints
	@if [ ! -d "services/telegram-service" ] || [ ! -d "services/neuratrade-cli-ts" ]; then \
		echo "$(RED)missing service directory (lint requires both)$(NC)" >&2; exit 1; \
	fi; \
	if command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Running Telegram lint...$(NC)"; \
		(cd services/telegram-service && bunx effect-tsgo oxlint .) || exit $$?; \
		echo "$(GREEN)Running TypeScript CLI lint...$(NC)"; \
		root="$$(pwd)"; (cd services/neuratrade-cli-ts && bunx effect-tsgo oxlint . "$$root/scripts/check-blood-bridge-parity.ts" "$$root/scripts/bench-blood-bridge.ts") || exit $$?; \
	elif [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
		echo "$(RED)bun not found: lint cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
	else \
		echo "$(YELLOW)Skipping lint - bun not found (local skip; CI fails)$(NC)"; \
	fi

typecheck: ## Run TypeScript type checks
	@if [ ! -d "services/telegram-service" ] || [ ! -d "services/neuratrade-cli-ts" ]; then \
		echo "$(RED)missing service directory (typecheck requires both)$(NC)" >&2; exit 1; \
	fi; \
	if command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Running Telegram typecheck...$(NC)"; \
		(cd services/telegram-service && bunx tsc --noEmit) || exit $$?; \
		echo "$(GREEN)Running TypeScript CLI typecheck...$(NC)"; \
		(cd services/neuratrade-cli-ts && bunx tsc --noEmit) || exit $$?; \
	elif [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
		echo "$(RED)bun not found: typecheck cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
	else \
		echo "$(YELLOW)Skipping typecheck - bun not found (local skip; CI fails)$(NC)"; \
	fi

test: test-cli-ts test-frontend ## Run default tests

test-cli-ts: blood-bridge-build ## Run TypeScript CLI tests
	@if [ ! -d "services/neuratrade-cli-ts" ]; then echo "$(RED)missing services/neuratrade-cli-ts$(NC)" >&2; exit 1; fi; \
	if command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Running TypeScript CLI tests...$(NC)"; \
		(cd services/neuratrade-cli-ts && bun test) || exit $$?; \
	elif [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
		echo "$(RED)bun not found: test-cli-ts cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
	else \
		echo "$(YELLOW)Skipping TypeScript CLI tests - bun not found (local skip; CI fails)$(NC)"; \
	fi

bd-close-qa: ## Close a bd issue only with QA evidence (ISSUE_ID/UNIT_TESTS/INTEGRATION_TESTS/E2E_TESTS/COVERAGE_RESULT/EVIDENCE env vars)
	@ISSUE_ID="$$ISSUE_ID" UNIT_TESTS="$$UNIT_TESTS" INTEGRATION_TESTS="$$INTEGRATION_TESTS" \
		E2E_TESTS="$$E2E_TESTS" COVERAGE_RESULT="$$COVERAGE_RESULT" EVIDENCE="$$EVIDENCE" \
		./scripts/bd-close-with-qa.sh

test-frontend: ## Run Telegram service tests
	@if [ ! -d "services/telegram-service" ]; then echo "$(RED)missing services/telegram-service$(NC)" >&2; exit 1; fi; \
	if command -v bun >/dev/null 2>&1; then \
		echo "$(GREEN)Running Telegram tests...$(NC)"; \
		(cd services/telegram-service && bun test) || exit $$?; \
	elif [ -n "$$CI" ] && [ "$$ALLOW_SKIP" != "1" ]; then \
		echo "$(RED)bun not found: test-frontend cannot run, refusing a false green (ALLOW_SKIP=1 to skip)$(NC)" >&2; exit 1; \
	else \
		echo "$(YELLOW)Skipping frontend tests - bun not found (local skip; CI fails)$(NC)"; \
	fi

logs-ts: ## Show TS gateway logs from NEURATRADE_HOME
	@log="$${NEURATRADE_HOME:-$$HOME/.neuratrade}/logs/gateway.log"; \
		[ -f "$$log" ] || { echo "no gateway log at $$log" >&2; exit 1; }; \
		tail -f "$$log"

autoresearch-test: ## Unit tests for autoresearch keep/discard + guards
	@cd services/neuratrade-cli-ts && bun test autoresearch/

autoresearch-once: ## Evaluate current autoresearch knobs once (confirm phase)
	@cd services/neuratrade-cli-ts && bun run autoresearch/run-once.ts --budget-sec=$${BUDGET_SEC:-180} --symbols=$${SYMBOLS:-8} --steps=$${STEPS:-40}

autoresearch-loop: ## Single-worker screen→confirm loop until goals claim
	@cd services/neuratrade-cli-ts && bun run autoresearch/loop.ts --trials=$${TRIALS:-500} --symbols=$${SYMBOLS:-8} --screen-steps=$${SCREEN_STEPS:-12} --screen-budget-sec=$${SCREEN_BUDGET:-45} --confirm-steps=$${CONFIRM_STEPS:-40} --confirm-budget-sec=$${CONFIRM_BUDGET:-180}

autoresearch-parallel: ## Start 4 parallel autoresearch workers via pm2
	@cd services/neuratrade-cli-ts && pm2 start ecosystem.autoresearch.config.cjs

champion-paper: ## Paper-soak claimed champion knobs (simulated, isolated HOME)
	@cd services/neuratrade-cli-ts && pm2 start ecosystem.champion-soak.config.cjs --only neuratrade-champion-paper

champion-demo: ## Bybit testnet soak of claimed champion knobs
	@cd services/neuratrade-cli-ts && pm2 start ecosystem.champion-soak.config.cjs --only neuratrade-champion-demo

champion-soak: ## Paper + Bybit testnet champion soaks
	@cd services/neuratrade-cli-ts && pm2 start ecosystem.champion-soak.config.cjs

native-check: ## Rust fmt + clippy (zero warnings) + all 8 example checks
	@cd crates && cargo fmt --check
	@cd crates && cargo fetch
	@cd crates && cargo clippy --all-targets -- -D warnings
	@cd crates && cargo build
	@cd crates && for p in nt-risk nt-execution nt-ledger nt-market nt-grid; do cargo run -p $$p --example check || exit 1; done
	@cd crates && cargo run -p nt-grid --example paper_engine_check
	@cd crates && cargo run -p nt-grid --example sleeves_check
	@cd crates && cargo run -p nt-grid --example pump_catch

native-box: ## Cross-build the box binary via zigbuild (release)
	@./scripts/zig/zig-build.sh release box

native-ship: ## Print the box deploy recipe (set BOX_HOST; prints only)
	@echo "scp crates/target/x86_64-unknown-linux-gnu/release/nt-cli $${BOX_HOST:?set BOX_HOST}:/opt/neuratrade/bin/nt-cli"
	@echo "ssh $${BOX_HOST:?set BOX_HOST} 'pm2 restart nt-cli'"

.PHONY: blood-check blood-test blood-build blood-bridge-build blood-bridge-subprocess-build blood-bridge-check-binary blood-bridge-import-boundary blood-bridge-parity blood-bridge-bench blood-bridge-package blood-grid-parity blood-parity blood-e2e blood-paper-fill-parity blood-orderbook-parity blood-indicators-parity blood-ladder-parity migration-status parity-typecheck scalping-signal-fixtures zig-toolchain

PARITY_FIXTURES_DIR ?= fixtures/money-risk-parity
PAPER_FILL_FUZZ_SEEDS ?= 0:100

define pinned-blood
set -eu; \
root=$$(pwd); \
version=$$(cat .blood-version); \
tool="$$HOME/.blood/toolchains/v$$version/blood"; \
if [ ! -x "$$tool" ]; then \
	tool=$$(command -v blood) || { echo "Install Blood $$version (see .blood-version)" >&2; exit 1; }; \
fi; \
case "$$tool" in /*) ;; *) tool="$$(pwd)/$$tool" ;; esac; \
actual=$$("$$tool" --version); \
case "$$actual" in "blood $$version"|"blood $$version "*) ;; \
	*) echo "Expected Blood $$version; found $$actual" >&2; exit 1 ;; \
esac; \
cd blood; \
export BLOOD_CC="$$root/scripts/zig/blood-cc-zig.sh";
endef

zig-toolchain: ## Prewarm the pinned Zig compiler driver used by Blood builds
	@./scripts/zig/ensure-zig.sh >/dev/null

blood-check: zig-toolchain ## Check the isolated Blood package with the pinned toolchain
	@$(pinned-blood) "$$tool" check

blood-test: zig-toolchain ## Run the isolated Blood smoke test and seeded properties
	@$(pinned-blood) "$$tool" test

blood-build: zig-toolchain ## Build and smoke-run the isolated Blood scaffold
	@$(pinned-blood) "$$tool" build neuratrade.main -o ./neuratrade-blood && ./neuratrade-blood

blood-grid-parity: zig-toolchain ## Check isolated Blood grid replay against TypeScript grid fixtures
	@$(pinned-blood) tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
		"$$tool" build neuratrade.grid_parity.main -o "$$tmp/replay"; \
		cd ..; python3 scripts/check-blood-grid-parity.py --replay-dir "$$tmp" $(GRID_PARITY_ARGS)

blood-ladder-parity: zig-toolchain ## Check isolated Blood ladder replay against TypeScript ladder fixtures
	@$(pinned-blood) tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
		"$$tool" build neuratrade.ladder_parity.main -o "$$tmp/replay"; \
		cd ..; python3 scripts/check-blood-ladder-parity.py --replay-dir "$$tmp" $(LADDER_PARITY_ARGS)

blood-parity: override export PARITY_FIXTURES_DIR := $(value PARITY_FIXTURES_DIR)
blood-parity: zig-toolchain ## Compare the isolated Blood port to the frozen TS parity fixtures
	@$(pinned-blood) tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
		"$$tool" build neuratrade.parity.main -o "$$tmp/blood-parity"; \
		cd ..; \
		python3 scripts/check-blood-money-risk-parity.py -- "$$PARITY_FIXTURES_DIR" > "$$tmp/inputs"; \
		"$$tmp/blood-parity" < "$$tmp/inputs" > "$$tmp/observed"; \
		python3 scripts/check-blood-money-risk-parity.py --observed "$$tmp/observed" -- "$$PARITY_FIXTURES_DIR"

blood-e2e: ## E2E contract harness: real CLI invocations plus an MCP stdio session, envelope parity, fail-closed checks
	@$(pinned-blood) "$$tool" build neuratrade.main -o ./neuratrade-blood && \
		cd .. && \
		python3 scripts/check-blood-interface-e2e.py blood/neuratrade-blood --report blood/e2e-interface-report.json

blood-paper-fill-parity: zig-toolchain ## Compare Blood paper fills to TS goldens and seeded differential fuzz
	@$(pinned-blood) tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
		"$$tool" build neuratrade.paper_fill_parity.main -o "$$tmp/replay"; \
		cd ..; \
		python3 scripts/check-blood-paper-fill-parity.py --replay-dir "$$tmp" --fuzz-seeds "$(PAPER_FILL_FUZZ_SEEDS)"

blood-orderbook-parity: ## Compare Blood order-book parsing with frozen TS goldens and malformed-input fuzz
	@$(pinned-blood) tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
		"$$tool" build neuratrade.orderbook_parity.main -o "$$tmp/orderbook-parity"; \
		cd ..; \
		python3 scripts/check-blood-orderbook-parity.py fixtures/orderbook-parity/orderbooks.json --blood-bin "$$tmp/orderbook-parity" --fuzz-cases 128

blood-bridge-build: zig-toolchain ## Build the Blood shared library used by bun:ffi
	@$(pinned-blood) ../scripts/build-blood-cdylib.sh "$$tool"; \
		cd ..; python3 scripts/check-blood-bridge-abi.py

blood-bridge-subprocess-build: zig-toolchain ## Build the benchmark-only Blood subprocess candidate
	@$(pinned-blood) BLOOD_CC="$$(cd .. && pwd)/scripts/zig/blood-cc-zig.sh" "$$tool" build neuratrade.bridge_subprocess.main -o ./neuratrade-blood-subprocess

blood-bridge-check-binary: ## Compile the standalone Blood bridge parity checker
	@mkdir -p bin
	@bun build scripts/check-blood-bridge-parity.ts --compile --outfile bin/neuratrade-blood-bridge-check

blood-bridge-import-boundary: ## Check that only explicitly cut-over production adapters import the Blood bridge
	@python3 scripts/check-blood-import-boundary.py

blood-bridge-parity: blood-bridge-build blood-bridge-import-boundary ## Run the TypeScript-to-Blood bridge parity, integration, and fail-closed checks
	@bun scripts/check-blood-bridge-parity.ts
	@cd services/neuratrade-cli-ts && bun test tests/integration/blood-bridge.test.ts

blood-bridge-bench: blood-bridge-build blood-bridge-subprocess-build ## Measure bun:ffi versus long-lived subprocess bridge latency
	@bun scripts/bench-blood-bridge.ts

blood-bridge-package: blood-bridge-build build-ts blood-bridge-check-binary ## Build the CLI Docker image and run the bridge smoke image
	@docker build -f packaging/neuratrade-cli.Dockerfile --target runtime -t neuratrade-cli:local .
	@docker run --rm --entrypoint /bin/sh neuratrade-cli:local -c 'test -s /opt/neuratrade/libneuratrade-blood.so && test -z "$$NEURATRADE_BLOOD_LIBRARY"'
	@docker run --rm neuratrade-cli:local --help >/dev/null
	@echo "production runtime image: Blood library present, bridge environment unset, CLI startup check passed"
	@docker build -f packaging/neuratrade-cli.Dockerfile --target bridge-smoke -t neuratrade-cli:bridge-smoke .
	@docker run --rm neuratrade-cli:bridge-smoke

migration-status: ## Measure progress against the frozen Blood migration baseline
	@python3 scripts/blood-migration-counter.py

blood-indicators-parity: zig-toolchain blood-bridge-build ## Check Blood indicator/statistic arithmetic against the TypeScript-facing bridge adapters
	@bun scripts/blood-indicators-parity.ts

parity-typecheck: ## Strictly typecheck the root Blood parity harnesses
	@cd services/neuratrade-cli-ts && ./node_modules/.bin/tsc --ignoreConfig --noEmit --strict --skipLibCheck --target ES2024 --module ESNext --moduleResolution bundler --allowImportingTsExtensions --types bun ../../scripts/check-scalping-signal-parity.ts ../../scripts/blood-indicators-parity.ts

scalping-signal-fixtures: parity-typecheck blood-bridge-build ## Verify frozen TypeScript scalping signal-flow golden fixtures
	@bun scripts/check-scalping-signal-parity.ts
