#!/usr/bin/env bash
# Builds what the localnet needs: the JS workspace packages (SDK + WASM engine,
# keepers, indexer, CLI) and the devnet-feature airbag_rungs ELF. Idempotent.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
[ -d node_modules/.pnpm ] || pnpm install --frozen-lockfile
pnpm --filter @airbag/sdk --filter @airbag/archivist-prover --filter @airbag/rung-factory --filter @airbag/indexer --filter @airbag/cli build
[ -f scripts/localnet/.build/sbf/airbag_rungs.so ] || scripts/localnet/build-sbf.sh
