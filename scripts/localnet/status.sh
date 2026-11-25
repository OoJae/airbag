#!/usr/bin/env bash
# Validator clock vs wall time, the localnet oracle's state and the deployment keys.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec node "$ROOT/cli/dist/main.js" localnet status
