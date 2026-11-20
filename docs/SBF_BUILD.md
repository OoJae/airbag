# SBF build record

Date: 2026-11-20 (UTC). This records the first SBF builds of `airbag_rungs`, `airbag_vault` and `airbag_claims`, after the P1 correctness pass (`docs/ARCHITECTURE.md` §11, "P1 correctness pass"). Nothing was deployed and no transaction was sent. The program ids are still the placeholders (§4).

**Result in one line:** all three programs build for SBF with no compiler diagnostics and no stack frame larger than 4 KB; a clean rebuild in a fresh target directory reproduces the same bytes.

## 1. Toolchain

| tool | version | where it comes from |
|---|---|---|
| Agave CLI | `solana-cli 4.1.2 (src:182084b8; feat:c763ae0a, client:Agave)` | `~/.local/share/solana/install/active_release/bin` |
| `cargo-build-sbf` | 4.1.0, default platform-tools v1.54, default arch `v0` | same |
| platform-tools | v1.54: rustc `1.89.0-dev` (anza-xyz/rust `daa3af4a`), cargo 1.89.0 (anza-xyz/cargo `d96b8063`), LLVM / clang 20.1.7 (anza-xyz/llvm-project `7ab1c5c5`) | `~/.cache/solana/v1.54/platform-tools/version.md`, `rustc -vV` |
| anchor-cli | 1.2.0 (through avm) | `anchor --version` |
| anchor-lang, anchor-spl | `=1.2.2` | workspace `Cargo.toml` |
| `fixed` (airbag_math) | `=1.28.0` | `Cargo.lock` |
| host Rust (tests, IDL build) | rustc 1.96.0, cargo 1.96.0 | `rustc --version` |
| host | macOS 27.2.1, arm64 | `sw_vers`, `uname -m` |

`Cargo.lock` sha256 at build time: `7d8198738d5d1ae4474411b6876fb92fe260bfda7db6c35930e4402bd544fe0c`.

anchor-lang 1.2.2 declares `rust-version = 1.89`, and platform-tools v1.54 ships rustc 1.89.0, so the pinned Anchor builds for SBF without changes. `airbag_math` (and `fixed` 1.28) compiles for SBF as a dependency of every program, which closes the airbag_math README's "build for SBF" gate.

## 2. Commands

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# The deployable build: platform-tools v1.54, SBPF v0 (the deployed pm-AMM is v0 too, §5).
# Also writes the IDLs to target/idl/ and the TS types to target/types/.
anchor build --ignore-keys --tools-version v1.54 --arch v0

# Equivalent, per program, without Anchor:
cargo-build-sbf --manifest-path programs/airbag_rungs/Cargo.toml
cargo-build-sbf --manifest-path programs/airbag_vault/Cargo.toml
cargo-build-sbf --manifest-path programs/airbag_claims/Cargo.toml

# Hashes and ELF version
shasum -a 256 target/deploy/*.so
~/.cache/solana/v1.54/platform-tools/llvm/bin/llvm-readelf -h target/deploy/airbag_rungs.so | grep Flags   # 0x0 = SBPF v0
```

- **Never** add `--features devnet` to a deploy build. That feature lowers the 72 h config timelock floor and the 24 h re-pin floor to 0 (review O3/O2); it exists for tests and devnet.
- `--ignore-keys` is needed only because the ids are placeholders (§4). Without it anchor-cli 1.2.0 prints "Program ID mismatch detected" for each program and carries on.
- **Do not rely on `anchor build`'s defaults.** anchor-cli 1.2.0 defaults to `--tools-version v1.57 --arch v3`, which produces SBPF **v3** ELFs (ELF flags `0x3`) with different bytes (§5). `Anchor.toml`'s `[toolchain]` table has no field for either (its keys are `anchor_version`, `solana_version`, `package_manager`), so the flags must be passed on the command line. Wrapping the command in an `Anchor.toml` `[scripts]` entry was tried and dropped: `anchor run` → `anchor build` hung in the avm shim here.
- **rustup side effect.** By default `cargo-build-sbf` registers platform-tools as a rustup toolchain link (`1.89.0-sbpf-solana-v1.54 -> ~/.cache/solana/v1.54/platform-tools/rust`) and removes the links of other platform-tools versions when it switches. Running `anchor build` with its v1.57 default during this session added `1.95.0-sbpf-solana-v1.57` and removed a pre-existing `1.89.0-sbpf-solana-v1.56` link; nothing was downloaded (all three platform-tools versions were already in `~/.cache/solana`). To build without touching rustup at all:

  ```bash
  PT=$HOME/.cache/solana/v1.54/platform-tools
  PATH="$PT/rust/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH" \
  RUSTC=$PT/rust/bin/rustc \
    cargo-build-sbf --no-rustup-override --manifest-path programs/airbag_rungs/Cargo.toml
  ```

  This produced byte-identical `.so` files (§3).

## 3. Artifacts

`target/deploy/` after `anchor build --ignore-keys --tools-version v1.54 --arch v0` (git-ignored):

| program | `.so` size (bytes) | SBPF (ELF flags) | sha256 |
|---|---|---|---|
| `airbag_rungs` | 709,544 | v0 (`0x0`) | `2ace202f5713a3c06084156d5772b09d5d05e4a94a312aa4d7598b0cba2be9e9` |
| `airbag_vault` | 831,904 | v0 (`0x0`) | `50e0d93dd402df3006ee550ef3581f605ca6d99e479522d9b2796bd1da8cad39` |
| `airbag_claims` | 634,032 | v0 (`0x0`) | `c8604b260d2695c41bb6a9975debe61f4f815d073b3903b50d46f0f957ce143b` |

These are the final hashes of this session's code (after the last P1 change, the in-order sampler's handling of late crossing prints). Any source change, including the real program ids, changes them.

**Reproducibility on this machine.**
- `anchor build --ignore-keys --tools-version v1.54 --arch v0` in the workspace target and a clean `cargo-build-sbf` build with `CARGO_TARGET_DIR` set to a new, empty directory (every dependency recompiled, rustup-free invocation of §2) gave the same three hashes.
- The same held for an intermediate revision of the code: `cargo-build-sbf` per program, `anchor build` and the clean rustup-free build all agreed (rungs `9bc130ce…`, vault `980e9989…`, claims `28727b9c…`).

This is a same-machine check. A verified build (`anchor build -v`, Docker, so third parties can match the hash) is still to do (`docs/ARCHITECTURE.md` §9 item 1).

**Rent for deployment.** A ProgramData account holds a 45-byte header plus `max_len` bytes of ELF; with rent = (128 + size) × 6,960 lamports (`docs/ARCHITECTURE.md` §3) and `max_len` equal to today's ELF, that is about 4.94 SOL (rungs), 5.79 SOL (vault) and 4.41 SOL (claims), 15.1 SOL in all. A larger `max_len` for upgrade headroom costs proportionally more. The rent is refundable on program close, but it must be funded before the devnet and mainnet deploys; add it to the capital plan.

**IDLs** (`target/idl/*.json`, generated by the same `anchor build`):

| program | instructions | events | account types | errors |
|---|---|---|---|---|
| rungs | 21 | 20 | 7 | 34 (6000–6033) |
| vault | 19 | 18 | 2 | 25 (6000–6024) |
| claims | 6 | 7 | 2 | 24 (6000–6023) |

The shared guard errors (`airbag_guard::onchain::GuardCode`, 7000–7055) are not in the per-program IDLs; their numbers are pinned by `guard_errors_map_to_offset_codes`.

## 4. Program ids and keypairs

- `cargo-build-sbf` / `anchor build` generated one throwaway keypair per program in `target/deploy/*-keypair.json`. They are git-ignored (`*-keypair.json`, `target/`), have never been funded and must never be used to deploy.
- **`anchor keys sync` was not run.** It would rewrite `declare_id!` and `Anchor.toml` to those local keys, which:
  - breaks the placeholder design: the ids in the repository would then have keypairs on one laptop, while the placeholders have no known keypair, so nobody can deploy to them by mistake or on purpose;
  - would not update `crates/airbag_guard/src/ids.rs` or `airbag_vault::constants::CLAIMS_PROGRAM_ID`, so `ids_match_guard_constants` (vault, claims) and `id_matches_guard_constant` (rungs) would fail.
- The real ids come later, on the deployment machine: generate the deploy keypairs, `anchor keys sync`, update `ids.rs` and `CLAIMS_PROGRAM_ID` together, rebuild, and record the new hashes here (the ids are compiled into the ELFs, so every hash in §3 changes).
- For the LiteSVM suites the placeholders are fine: LiteSVM loads a program at any address (`add_program(id, bytes)`), and Anchor only checks that the instruction's program id equals `declare_id!`.

## 5. SBPF version: why v0

- The deployed pm-AMM ELF (`spikes/pm-amm/pm_amm.so`, sha256 `cd12a8a7…b0b3a457`) has ELF flags `0x0`, i.e. SBPF v0, the same as these builds.
- The P0 spikes ran every dependency in LiteSVM 0.16.0 from mainnet bytes; our VM suites will use the same LiteSVM, so v0 is the version with a working precedent.
- anchor-cli 1.2.0's default (`--tools-version v1.57 --arch v3`) also builds cleanly (checked on the intermediate revision of §3). For the record, those ELFs (not kept in `target/deploy/`) were rungs 675,960 B (`2daa1c41…751615`), vault 779,296 B (`e808ca60…eccd94`), claims 608,016 B (`4eeb2299…f6c451`), all with flags `0x3`, about 5–6 % smaller than v0. Whether mainnet's loader accepts SBPF v3 was not checked (it needs a feature-gate read); do not deploy them until it is.

## 6. Stack check (4 KB frames in SBPF v0)

In SBPF v0 every function gets a fixed 4,096-byte frame addressed below `r10`; arguments past the fifth are passed in the caller's frame bottom. A frame that needs more is reported at link time by the platform-tools LLVM backend.

**Method.**
1. **Compiler diagnostic.** Every build log was searched for the platform-tools message. A negative control (a scratch `no_std` cdylib with an 8 KB local array, built with the same `cargo-build-sbf`) prints, for example:
   `Error: Function _ZN10stackprobe3big… overflows the maximum allowed frame space by accessing an offset 4096 bytes greater than the maximum of 4096. Please, minimize large stack variables. Estimated function frame size: 8192 bytes.`
   So the diagnostic exists in v1.54 and would appear in the logs.
2. **Disassembly scan.** `llvm-objdump -d -C` of the unstripped ELFs (`target/sbpf-solana-solana/release/airbag_*.so`), recording per function the deepest `r10`-relative access (`[r10 - x]`, and `r10`-derived pointers). The same scan reports 8,192 for the negative control.

**Results.**
- No diagnostic in any build log for the three programs (first build before the P1 fixes, and every build after).
- No function in any of the three ELFs accesses its stack beyond 4,096 bytes (347, 347 and 261 functions scanned in rungs, vault and claims).
- Approximate depth of the biggest frames, as the deepest `r10`-relative access below the outgoing-argument block (`< 0xf80`; a heuristic, not the compiler's own frame size):

  | function | accounts | deepest access (B) |
  |---|---|---|
  | `BuyClaim::try_accounts` | 31 | 2,472 |
  | `handle_buy_claim` | — | 2,416 |
  | `Reanchor::try_accounts` | 24 | 2,328 |
  | `ProveTouch::try_accounts` | 31 + 2 per claim | 2,296 |
  | `Collect::try_accounts` | 19 | 2,264 |
  | `CreateRung::try_accounts` | 19 | 2,072 |
  | `ExpireBatch::try_accounts` | 19 | 1,976 |
  | `handle_prove_touch` | — | 1,896 |
  | `ApplyRepin::try_accounts` | 6 | 1,640 |
  | `ApplyParams::try_accounts` | 3 | 1,592 |

- No account had to be moved to `zero_copy`, and no instruction context had to be split: the large accounts were already `Box`ed and `Config` already keeps its queued copy in a separate account (`docs/ARCHITECTURE.md` §3). Headroom is about 1.6 KB in the deepest frame; re-run the check after any change to the `BuyClaim`, `ProveTouch`, `Reanchor` or `Collect` contexts.
- SBPF v3 (§5) uses dynamic stack frames, so this 4 KB-per-frame check applies to the v0 build only.

## 7. What these builds have not shown yet

- **CU.** Nothing has run in a VM. The CU table in `docs/ARCHITECTURE.md` §7 is still estimates for our instructions; the LiteSVM suites (`tests/README.md` §4) measure them, including the open P0 gate (the pm-AMM swap through our CPI).
- **CPI behaviour** of every fix in the P1 pass (`docs/ARCHITECTURE.md` §9 item 11 lists the VM cases).
- **Verified builds** (Docker) and **mainnet SBPF v3 support**.
