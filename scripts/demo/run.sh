#!/usr/bin/env bash
# The end-to-end demo (docs/DEMO.md). --fresh starts from a clean localnet.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
[ -f cli/dist/main.js ] || scripts/localnet/build.sh
exec node scripts/demo/demo.mjs "$@"
