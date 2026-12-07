#!/usr/bin/env bash
# airbag_rungs with the `devnet` feature, for the localnet only (NOT deployable).
# It differs from the deploy build in two ways: D1 (vol_sample accepts a Full print up to
# 10 s after each grid point; docs/DEVNET.md §8.2), and the 72 h config timelock and the
# 24 h re-pin floors are 0 (programs/airbag_rungs/src/state.rs MIN_TIMELOCK_S /
# MIN_REPIN_DELAY_S), so the localnet bootstrap can activate its tables at once.
# airbag_vault and airbag_claims run from the deploy build (target/deploy,
# docs/SBF_BUILD.md §3). Rustup-free invocation of docs/SBF_BUILD.md §2, private
# target dir, so the workspace build and its hashes are untouched.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PT="$HOME/.cache/solana/v1.54/platform-tools"
export PATH="$PT/rust/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export RUSTC="$PT/rust/bin/rustc"
export CARGO_TARGET_DIR="$ROOT/scripts/localnet/.build/target-sbf"
OUT="$ROOT/scripts/localnet/.build/sbf"
mkdir -p "$OUT"
cd "$ROOT"
for p in airbag_vault airbag_claims; do
  if [ ! -f "target/deploy/$p.so" ]; then
    echo "target/deploy/$p.so missing: build the deploy programs first (docs/SBF_BUILD.md §2)" >&2
    exit 1
  fi
done
cargo-build-sbf --no-rustup-override --manifest-path programs/airbag_rungs/Cargo.toml --features devnet --sbf-out-dir "$OUT"
rm -f "$OUT"/*-keypair.json   # throwaway keys written by the build; never used
shasum -a 256 "$OUT"/airbag_rungs.so target/deploy/airbag_vault.so target/deploy/airbag_claims.so
