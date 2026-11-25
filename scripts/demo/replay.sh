#!/usr/bin/env bash
# The archived real BTC wick (2026-11-20T00:00:00Z, BTC 61,916.38) replayed on the mainnet
# bytecode in the VM suite's deployment; you post the real signed Pyth print and prove.
# No validator, no network. First run builds clients/ts/vm-bridge (cargo, ~3 min).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
[ -f cli/dist/main.js ] || scripts/localnet/build.sh
[ -x clients/ts/vm-bridge/target/debug/airbag-vm-bridge ] || node clients/ts/scripts/build-vm-bridge.mjs
exec node cli/dist/main.js prove --replay "$@"
