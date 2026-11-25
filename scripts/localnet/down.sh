#!/usr/bin/env bash
# Stops the keepers, the indexer, the localnet oracle and the validator (state is kept
# until the next up.sh, which resets it).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec node "$ROOT/cli/dist/main.js" localnet down
