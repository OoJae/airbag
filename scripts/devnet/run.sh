#!/usr/bin/env bash
# Runs one devnet service in the foreground with scripts/devnet/.env.devnet (docs/DEVNET.md §7–9):
#   scripts/devnet/run.sh pusher    [--every 3]          the app's print accounts, from Hermes
#                                                        (AIRBAG_PRINT_SOURCE=mirror: from mainnet's push feeds, no key)
#   scripts/devnet/run.sh factory   [run|once --dry-run|plan|status]   rung-factory, Recoverable-first grid
#   scripts/devnet/run.sh archivist [run|once --dry-run|status]        archivist-prover
#   scripts/devnet/run.sh indexer   [run|status]                       indexer + API (+ the devnet faucet route)
# HERMES_API_KEY: taken from the env file if it has one, else from your shell. The keepers and the
# pusher refuse to start on devnet without it, unless AIRBAG_PRINT_SOURCE=mirror (docs/DEVNET.md §8).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
ENV_FILE="${AIRBAG_DEVNET_ENV:-scripts/devnet/.env.devnet}"
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE missing: run \`node cli/dist/main.js devnet env\` (or devnet bootstrap) first" >&2; exit 1; }
SHELL_KEY="${HERMES_API_KEY:-}"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
export HERMES_API_KEY="${HERMES_API_KEY:-$SHELL_KEY}"
svc="${1:-}"
[ $# -gt 0 ] && shift
case "$svc" in
  pusher) exec node cli/dist/main.js devnet pusher "$@" ;;
  factory) [ $# -gt 0 ] || set -- run; exec node keepers/rung-factory/dist/main.js "$@" ;;
  archivist) [ $# -gt 0 ] || set -- run; exec node keepers/archivist-prover/dist/main.js "$@" ;;
  indexer) [ $# -gt 0 ] || set -- run; mkdir -p scripts/devnet/.state; exec node indexer/dist/main.js "$@" ;;
  *) echo "usage: scripts/devnet/run.sh pusher|factory|archivist|indexer [args]" >&2; exit 2 ;;
esac
