# Sicara: shielded ZEC collateral, confidential cUSDC loans. Testnet only.
#   make setup   install dependencies, build the native signer, enable the secret check on commit
#   make check   what every change must pass: types, unit and layering tests, integration, contracts
#   make app     run the web app on http://127.0.0.1:3000
# Needs Node 22, pnpm 10, Rust 1.89 or later, and Docker for the signer image.

SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help setup native app build typecheck lint test test-integration test-native test-contracts \
	test-legacy check check-all signer-image operator-kit acceptance-up acceptance-down readiness verify secrets

help:
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-18s %s\n", $$1, $$2}'

setup: ## Install dependencies, build the native binary, enable the commit hook
	pnpm install --frozen-lockfile
	pnpm --dir contracts install --frozen-lockfile
	npm --prefix legacy/prototypes/isolated ci --ignore-scripts --no-audit --no-fund
	pnpm fonts
	$(MAKE) native
	if git rev-parse --git-dir >/dev/null 2>&1; then git config core.hooksPath .githooks; fi

native: ## Build the Rust signer (crates/sicara-native)
	pnpm native

app: ## Run the web app
	pnpm dev

build: ## Production build of the web app
	pnpm build

typecheck: ## Type-check the app, packages, CLIs and contracts
	pnpm typecheck
	cd contracts && pnpm exec tsc --noEmit

lint:
	pnpm lint

test: ## Unit tests, including the layering rules
	pnpm test

test-integration: ## Multi-process tests: enrollment, journals, signing services
	pnpm test:integration

test-native: ## Rust tests (real proofs in a debug build: about ten minutes)
	pnpm test:native

test-contracts: ## FHEVM contract tests
	pnpm contracts:test

test-legacy: ## Tests for the archived v1 loan and earlier prototypes
	pnpm test:legacy

check: typecheck test test-integration test-contracts ## Everything a change must pass

check-all: check test-native test-legacy build ## Everything, including the slow native suite

signer-image: ## Build the co-signer and lender image
	docker build -f docker/participant/Dockerfile -t sicara-signer .

operator-kit: ## Bundle the source a co-signer or lender builds from
	sh docker/make-operator-kit.sh

acceptance-up: ## Start the local two-signer test (Docker and SSH tunnels)
	python3 docker/acceptance/run.py up

acceptance-down: ## Stop it and delete its signer vaults
	python3 docker/acceptance/run.py down

readiness: ## Check every gate that keeps testnet deposits closed
	pnpm private:readiness

verify: ## Check every recorded loan against public chains, with no keys
	pnpm verify

secrets: ## Scan the working tree for committed secrets
	gitleaks dir --config .gitleaks.toml --redact .
