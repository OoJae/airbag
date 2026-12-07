#!/usr/bin/env bash
# Builds everything a devnet deployment needs (docs/DEVNET.md §3). Sends nothing.
#   1. the deploy builds of airbag_rungs, airbag_vault and airbag_claims (docs/SBF_BUILD.md §2:
#      rustup-free, platform-tools v1.54, SBPF v0) into target/deploy;
#   2. airbag_rungs with the `devnet` feature (timelock / re-pin floors 0) into
#      scripts/localnet/.build/sbf (the localnet's rungs);
#   2b. the SBPF v3 set devnet runs (scripts/devnet/build-v3.sh, scripts/devnet/.build/sbf-v3):
#      devnet refuses v0 deploys since SIMD-0500 (docs/SBF_BUILD.md §8);
#   3. the JS packages the devnet commands run (SDK, keepers, indexer, CLI);
#   4. prints the sha256 and size of each .so to deploy and the SOL budget (`airbag devnet budget`).
# Flags: --skip-sbf (JS only), --skip-js (SBF only).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
PT="$HOME/.cache/solana/v1.54/platform-tools"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
SKIP_SBF=0; SKIP_JS=0
for a in "$@"; do
  case "$a" in
    --skip-sbf) SKIP_SBF=1 ;;
    --skip-js) SKIP_JS=1 ;;
    *) echo "unknown flag $a (--skip-sbf, --skip-js)" >&2; exit 2 ;;
  esac
done

if [ $SKIP_SBF = 0 ]; then
  [ -x "$PT/rust/bin/rustc" ] || { echo "platform-tools v1.54 missing at $PT (docs/SBF_BUILD.md §1)" >&2; exit 1; }
  for p in airbag_rungs airbag_vault airbag_claims; do
    PATH="$PT/rust/bin:$PATH" RUSTC="$PT/rust/bin/rustc" cargo-build-sbf --no-rustup-override --manifest-path "programs/$p/Cargo.toml"
  done
  # the devnet-feature rungs build (private target dir; the workspace build above is untouched)
  scripts/localnet/build-sbf.sh
  scripts/devnet/build-v3.sh
fi

if [ $SKIP_JS = 0 ]; then
  [ -d node_modules/.pnpm ] || pnpm install --frozen-lockfile
  pnpm --filter @airbag/sdk --filter @airbag/archivist-prover --filter @airbag/rung-factory --filter @airbag/indexer --filter @airbag/cli build
fi

echo
echo "To deploy on devnet (SBPF v3; scripts/devnet/deploy.md):"
for so in scripts/devnet/.build/sbf-v3/airbag_rungs.so scripts/devnet/.build/sbf-v3/airbag_vault.so scripts/devnet/.build/sbf-v3/airbag_claims.so; do
  [ -f "$so" ] || { echo "missing $so" >&2; exit 1; }
  printf '  %-46s %9s B  sha256 %s\n' "$so" "$(wc -c < "$so" | tr -d ' ')" "$(shasum -a 256 "$so" | cut -c1-64)"
done
echo "  (never deploy a deploy-feature rungs build to devnet: its 72 h timelock floor refuses the devnet bootstrap;"
echo "   the v0 ELFs in target/deploy are the mainnet record and devnet refuses them)"
# hashes recorded in docs/SBF_BUILD.md §3 / docs/DEVNET.md §3 (a mismatch means the source or toolchain changed: review before deploying)
expect() { [ "$(shasum -a 256 "$1" | cut -c1-8)" = "$2" ] || echo "  NOTE: $1 is not the recorded build ($2…)"; }
expect scripts/devnet/.build/sbf-v3/airbag_rungs.so c21e05c1
expect scripts/devnet/.build/sbf-v3/airbag_vault.so 192a592a
expect scripts/devnet/.build/sbf-v3/airbag_claims.so 4c4f52f6
expect scripts/localnet/.build/sbf/airbag_rungs.so 96f627ad
expect target/deploy/airbag_vault.so c4c5ad41
expect target/deploy/airbag_claims.so 0a3a4ea8
expect target/deploy/airbag_rungs.so 7cf52849
if [ -f cli/dist/main.js ]; then
  echo
  node cli/dist/main.js devnet budget
fi
