#!/usr/bin/env bash
# A fresh local Airbag deployment (docs/DEMO.md):
#   solana-test-validator (Agave) with our three programs and the mainnet pm-AMM, Pyth
#   receivers, Wormhole receivers, Chainlink verifier, SPL Token/ATA and Metaplex ELFs at
#   their mainnet addresses (pinned ProgramData slots), a local USDC mint at the mainnet
#   USDC address, the localnet oracle (Hermes-compatible, its own guardian set, verified
#   by the real rec2HHDD bytecode), the bootstrap (staged config, vault, tables, samplers,
#   team deposit, sales open) and the Recoverable-first grid created by the rung-factory.
# Flags: --offline (no mainnet read for the oracle's start prices), --no-grid,
#        --deposit USD (default 8000), --skip-build.
# Localnet only: throwaway keys under scripts/localnet/.state (git-ignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
if [[ " $* " != *" --skip-build "* ]]; then scripts/localnet/build.sh; fi
args=()
for a in "$@"; do [ "$a" = "--skip-build" ] || args+=("$a"); done
exec node cli/dist/main.js localnet up "${args[@]+"${args[@]}"}"
