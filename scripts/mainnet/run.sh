#!/usr/bin/env bash
# Runs one MAINNET service in the foreground with scripts/mainnet/.env.mainnet (docs/MAINNET.md "Go-live"):
#   scripts/mainnet/run.sh factory   [run|once --dry-run|plan|status]   rung-factory (AIRBAG_SCHEDULE: canary, then launch)
#   scripts/mainnet/run.sh archivist [run|once --dry-run|status]        archivist-prover
#   scripts/mainnet/run.sh indexer   [run|status]                       indexer + API
# The keepers act on mainnet only with AIRBAG_CLUSTER=mainnet in the environment AND
# --i-understand-real-funds on the command line: this script sets the first and adds the
# second only to `run` and `once` without --dry-run. HERMES_API_KEY comes from your shell
# (never from a file); the keepers refuse to start without it (exit 4).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
ENV_FILE="${AIRBAG_MAINNET_ENV:-scripts/mainnet/.env.mainnet}"
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE missing: run \`node cli/dist/main.js mainnet env\` first" >&2; exit 1; }
SHELL_KEY="${HERMES_API_KEY:-}"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
export HERMES_API_KEY="$SHELL_KEY"
[ "${AIRBAG_CLUSTER:-}" = "mainnet" ] || { echo "$ENV_FILE does not set AIRBAG_CLUSTER=mainnet" >&2; exit 1; }
svc="${1:-}"
if [ $# -gt 0 ]; then shift; fi
if [ $# -eq 0 ]; then set -- run; fi
acts=0
case "${1:-}" in run|once) acts=1 ;; esac
for a in "$@"; do
  if [ "$a" = "--dry-run" ]; then acts=0; fi
done
real=()
if [ $acts = 1 ]; then real=(--i-understand-real-funds); fi
case "$svc" in
  factory) exec node keepers/rung-factory/dist/main.js "$@" ${real[@]+"${real[@]}"} ;;
  archivist) exec node keepers/archivist-prover/dist/main.js "$@" ${real[@]+"${real[@]}"} ;;
  indexer) mkdir -p scripts/mainnet/.state; exec node indexer/dist/main.js "$@" ;;
  *) echo "usage: scripts/mainnet/run.sh factory|archivist|indexer [args]" >&2; exit 2 ;;
esac
