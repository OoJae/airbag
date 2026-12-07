#!/usr/bin/env bash
# Feature builds for tests/litesvm/tests/features.rs (NOT deployable):
#   airbag_claims with `chainlink phoenix`, airbag_rungs with `chainlink`,
#   airbag_vault copied from the deploy build (it has no such features).
# Rustup-free invocation of docs/SBF_BUILD.md §2 (platform-tools v1.54, SBPF v0),
# with a private target dir so the workspace build and its hashes are untouched.
# --tools-version v1.54 states cargo-build-sbf 4.1.0's platform-tools explicitly
# (on 2026-12-07 one invocation without it tried to download v1.51 instead).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PT="$HOME/.cache/solana/v1.54/platform-tools"
export PATH="$PT/rust/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export RUSTC="$PT/rust/bin/rustc"
export CARGO_TARGET_DIR="$ROOT/tests/litesvm/target-sbf"
OUT="$ROOT/tests/litesvm/sbf-features"
mkdir -p "$OUT"
cd "$ROOT"
cargo-build-sbf --no-rustup-override --tools-version v1.54 --manifest-path programs/airbag_claims/Cargo.toml --features "chainlink phoenix" --sbf-out-dir "$OUT"
cargo-build-sbf --no-rustup-override --tools-version v1.54 --manifest-path programs/airbag_rungs/Cargo.toml --features chainlink --sbf-out-dir "$OUT"
cp target/deploy/airbag_vault.so "$OUT/"
rm -f "$OUT"/*-keypair.json   # throwaway keys written by the build; never used
shasum -a 256 "$OUT"/*.so
