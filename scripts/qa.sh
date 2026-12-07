#!/usr/bin/env bash
# Every suite the repository has, with one log per suite under scripts/.qa/<timestamp>/
# and a summary table (docs/QA-p1.md §1 records a run). Offline except where noted.
#
#   scripts/qa.sh            host + VM + spikes + JS workspace + app build + CLI smoke
#   scripts/qa.sh --quick    skip clippy and the app build
#
# Nothing here sends a transaction to any cluster. The localnet demo is separate
# (scripts/demo/run.sh --fresh), because it needs a running validator.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
OUT="$ROOT/scripts/.qa/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT"
QUICK=0
[ "${1:-}" = "--quick" ] && QUICK=1
declare -a NAMES RESULTS
run() { # name, command...
  local name="$1"; shift
  local log="$OUT/$name.log"
  local t0=$SECONDS
  echo "── $name: $*"
  if (eval "$@") >"$log" 2>&1; then r=PASS; else r=FAIL; fi
  local dt=$((SECONDS - t0))
  local tail; tail=$(grep -E "test result:|Tests +[0-9]+|Test Files|passed|failed" "$log" | tail -3 | tr '\n' ' ' | cut -c1-160)
  echo "   $r (${dt}s) $tail"
  NAMES+=("$name"); RESULTS+=("$r ${dt}s $tail")
}
sum_cargo() { grep -E "^test result:" "$1" | awk '{p+=$4; f+=$6} END {print p" passed, "f" failed"}'; }

run cargo-default        "cargo test --workspace --offline"
run cargo-all-features   "cargo test --workspace --all-features --offline"
run cargo-rungs-devnet   "cargo test -p airbag_rungs --features devnet --offline"
if [ $QUICK = 0 ]; then
  run clippy-default     "cargo clippy --workspace --all-targets --offline -- -D warnings"
  run clippy-all         "cargo clippy --workspace --all-targets --all-features --offline -- -D warnings"
fi
run vm-default           "cd tests/litesvm && cargo test --offline"
run vm-features          "cd tests/litesvm && cargo test --offline --features 'chainlink phoenix'"
run spike-pm-amm         "cd spikes/pm-amm/harness && cargo test --offline"
run spike-oracles-dec    "cd spikes/oracles/decoder && cargo test --offline"
run spike-oracles-replay "cd spikes/oracles/replay && cargo test --offline"
run spike-phoenix        "cd spikes/phoenix/harness && cargo test --offline"
run tables-gen           "python3 -I research/calibration/to_tables.py --check && python3 -I -m unittest discover -s research/calibration/tests -p test_to_tables.py"
run pnpm-build           "pnpm -r build"
# docs/TABLES.md V2.17: 100K random points, the SDK + WASM engine (needs the build above) against the float model
run tables-diff          "python3 -I research/calibration/diff_v2.py --n 100000"
# docs/TABLES.md V2.19 C4: the on-chain Rust lookups (tests/xcheck, cargo --offline) vs the dist SDK bit for bit, and vs the Python model
run xcheck               "python3 -I tests/xcheck/xcheck.py --n 100000"
# The VM bridge (clients/ts/vm-bridge: the tests/litesvm World behind the SDK, app, keeper and CLI
# VM suites) is rebuilt from the current sources every run, so its host-side replica never lags the
# programs; with AIRBAG_REQUIRE_VM=1 a missing bridge fails those suites instead of skipping them.
run vm-bridge            "node clients/ts/scripts/build-vm-bridge.mjs --offline && test -x clients/ts/vm-bridge/target/debug/airbag-vm-bridge"
export AIRBAG_REQUIRE_VM=1
run pnpm-test            "pnpm -r test"
run pnpm-typecheck       "pnpm -r typecheck"
[ $QUICK = 0 ] && run app-lint "pnpm --filter ./app lint"
run cli-replay           "node cli/dist/main.js prove --replay --json"

echo
echo "QA summary ($OUT)"
for i in "${!NAMES[@]}"; do
  n="${NAMES[$i]}"
  extra=""
  case "$n" in cargo-*|vm-*|spike-*|clippy-*) extra="[$(sum_cargo "$OUT/$n.log")]";; esac
  printf "  %-22s %s %s\n" "$n" "${RESULTS[$i]%% *}" "$extra"
done | tee "$OUT/summary.txt"
grep -q FAIL "$OUT/summary.txt" && exit 1 || exit 0
