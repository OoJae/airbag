#!/usr/bin/env bash
# SBPF v3 builds of the three programs, for devnet (2026-12-07).
#
# Devnet activated SIMD-0500 "Disable deployment of SBPF v0, v1 and v2 programs"
# (feature B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g, epoch 1224): a v0 ELF is written
# into its buffer, then refused by DeployWithMaxDataLen ("invalid account data for
# instruction"). Programs already deployed as v0 (the pm-AMM, Pyth, Wormhole) still run.
# Mainnet had not activated it on 2026-12-07, so the v0 deploy builds in target/deploy
# (docs/SBF_BUILD.md §3) stay the mainnet record.
#
# Same toolchain and rustup-free invocation as docs/SBF_BUILD.md §2, plus `--arch v3`,
# into a private target dir (target/deploy and its hashes are untouched):
#   airbag_rungs  with the `devnet` feature (zero timelock / re-pin floors, D1; docs/DEVNET.md §8.2)
#   airbag_vault  deploy features
#   airbag_claims deploy features
# Output: scripts/devnet/.build/sbf-v3/ (git-ignored; deploy these) and sbf-v3-test/ (the VM suite runs
#   them with AIRBAG_SBF_DIR=scripts/devnet/.build/sbf-v3-test, tests/litesvm/src/env.rs).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PT="$HOME/.cache/solana/v1.54/platform-tools"
[ -x "$PT/rust/bin/rustc" ] || { echo "platform-tools v1.54 missing at $PT (docs/SBF_BUILD.md §1)" >&2; exit 1; }
export PATH="$PT/rust/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export RUSTC="$PT/rust/bin/rustc"
export CARGO_TARGET_DIR="$ROOT/scripts/devnet/.build/target-v3"
OUT="$ROOT/scripts/devnet/.build/sbf-v3"
mkdir -p "$OUT"
cd "$ROOT"
cargo-build-sbf --no-rustup-override --arch v3 --manifest-path programs/airbag_rungs/Cargo.toml --features devnet --sbf-out-dir "$OUT"
cargo-build-sbf --no-rustup-override --arch v3 --manifest-path programs/airbag_vault/Cargo.toml --sbf-out-dir "$OUT"
cargo-build-sbf --no-rustup-override --arch v3 --manifest-path programs/airbag_claims/Cargo.toml --sbf-out-dir "$OUT"
rm -f "$OUT"/*-keypair.json   # throwaway keys written by the build; never used
# The VM-suite set (NOT deployed): rungs with deploy features (the suite checks the 72 h / 24 h
# floors), next to the same vault and claims ELFs.
TEST="$ROOT/scripts/devnet/.build/sbf-v3-test"
mkdir -p "$TEST"
cargo-build-sbf --no-rustup-override --arch v3 --manifest-path programs/airbag_rungs/Cargo.toml --sbf-out-dir "$TEST"
rm -f "$TEST"/*-keypair.json
cp "$OUT/airbag_vault.so" "$OUT/airbag_claims.so" "$TEST/"
for so in "$OUT"/airbag_{rungs,vault,claims}.so "$TEST/airbag_rungs.so"; do
  printf '%-40s %9s B  flags %s  sha256 %s\n' "$so" "$(wc -c < "$so" | tr -d ' ')" \
    "$("$PT/llvm/bin/llvm-readelf" -h "$so" | awk '/Flags:/ {print $2}')" "$(shasum -a 256 "$so" | cut -c1-64)"
done
