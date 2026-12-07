# SBF build record

Date: 2026-11-20 (UTC); rebuilt 2026-11-24 after the hardening **verification pass** (`docs/REVIEW-p1.md` §9: one guard added to `create_rung`); rebuilt 2026-11-25 with the real program ids (§4; no logic change); rebuilt 2026-11-25 for the format-v2 pricing tables (docs/TABLES.md "Format v2": k-keyed tables with a class axis in `airbag_rungs`, the buy gate and the vault anchor); rebuilt 2026-11-25 for the tables hardening (docs/TABLES.md V2.12–V2.18: the anchor grid and the up-rung refusal in the buy gate and the vault anchor, the capped buy print window, the class window, the new `validate_tables` rules, the immediate first tables activation); **rebuilt 2026-12-06 for the phase-3b hardening** (docs/TABLES.md V2.19: the to-Monday premium entry for Monday-ending OTHER rungs, the 27 bps k-margin floor, the 1 h first tables delay, the staleness cap at the gate, `max_dstar_bps ≤ 5,000`, and in the devnet-feature rungs only the D1 sampler grid tolerance); **rebuilt 2026-12-07 for the phase-3b review fixes** (docs/TABLES.md V2.20: the S1 premium is the dearer of the two entries' premiums, `airbag_guard::pricing::premium_entry`; claims and vault changed, the rungs byte-identical). This records the SBF builds of `airbag_rungs`, `airbag_vault` and `airbag_claims` **after the deployment-hardening pass** (`docs/ARCHITECTURE.md` §11, "Deployment-hardening pass"; `docs/REVIEW-p1.md` §§8–9). The earlier builds are kept in §3 for the record. Nothing was deployed and no transaction was sent. The program ids are the real ones (§4); their keypairs are in `keys/programs/`, git-ignored.

**Result in one line:** all three programs build for SBF with no compiler diagnostics and no stack frame larger than 4 KB; a clean rebuild in a fresh target directory reproduces the same bytes (V2.20, 2026-12-07: `7cf52849…` / `c4c5ad41…` / `0a3a4ea8…`, devnet rungs `96f627ad…`); the VM suite (39/39) runs these exact ELFs.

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

`Cargo.lock` sha256 at build time: `6a405d0b68bb3b1de223464d3d1c8defc3fcb980b61b3adb978f3e1847e8e702` (the phase-3b build of 2026-12-06, the hardening build and the format-v2 build, 2026-11-25, unchanged between them; the format-v2 build it gained only `serde_json` as a **dev**-dependency of `airbag_rungs`, for the golden-vector test, already in the lock through `airbag_guard`; no program links it). Real-id build: `af0cf5cb03e30476709575a5bbcbd63ef75ff4796506fcc540b771b84da6381d` (since the verification pass it gained only the host-only `airbag_wasm` crate, which no program links). Verification pass: `4e14c47dc78fc475c8ce0ca4302b9d1913d126535d0cc720b037b915414ba52d` (hardening pass; it gained `solana-sha256-hasher` 3.1.0 as a direct dependency of `airbag_rungs`, already in the lock through anchor-spl). First build: `7d8198738d5d1ae4474411b6876fb92fe260bfda7db6c35930e4402bd544fe0c`.

anchor-lang 1.2.2 declares `rust-version = 1.89`, and platform-tools v1.54 ships rustc 1.89.0, so the pinned Anchor builds for SBF without changes. `airbag_math` (and `fixed` 1.28) compiles for SBF as a dependency of every program, which closes the airbag_math README's "build for SBF" gate.

## 2. Commands

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
PT=$HOME/.cache/solana/v1.54/platform-tools

# The deployable build, rustup-free (does not register or remove any rustup
# toolchain link; checked with `rustup toolchain list` before and after):
for p in airbag_rungs airbag_vault airbag_claims; do
  PATH="$PT/rust/bin:$PATH" RUSTC=$PT/rust/bin/rustc \
    cargo-build-sbf --no-rustup-override --manifest-path programs/$p/Cargo.toml
done

# The same through anchor-cli 1.2.0 (identical bytes); its IDL step does not
# accept the cargo flag, so build the IDLs separately:
PATH="$PT/rust/bin:$PATH" RUSTC=$PT/rust/bin/rustc \
  anchor build --ignore-keys --tools-version v1.54 --arch v0 --no-idl -- --no-rustup-override
for p in airbag_rungs airbag_vault airbag_claims; do
  anchor idl build -p $p -o target/idl/$p.json     # host-only
done
cp target/idl/airbag_{rungs,vault,claims}.json idls/   # for the SDK

# Hashes and ELF version
shasum -a 256 target/deploy/*.so
$PT/llvm/bin/llvm-readelf -h target/deploy/airbag_rungs.so | grep Flags   # 0x0 = SBPF v0

# Feature builds for tests/litesvm/tests/features.rs (NOT deployable)
tests/litesvm/scripts/build_feature_sbf.sh
```

- **Never** add `--features devnet` to a deploy build. That feature lowers the 72 h config timelock floor and the 24 h re-pin floor to 0 (review O3/O2); it exists for tests and devnet.
- `--ignore-keys` is needed because `target/deploy/*-keypair.json` are the throwaway keypairs the build writes, not the real ones in `keys/programs/` (§4). Without it anchor-cli 1.2.0 prints "Program ID mismatch detected" for each program and carries on. The per-program `cargo-build-sbf` invocation does not check keys.
- **Do not rely on `anchor build`'s defaults.** anchor-cli 1.2.0 defaults to `--tools-version v1.57 --arch v3`, which produces SBPF **v3** ELFs (ELF flags `0x3`) with different bytes (§5). `Anchor.toml`'s `[toolchain]` table has no field for either (its keys are `anchor_version`, `solana_version`, `package_manager`), so the flags must be passed on the command line. Wrapping the command in an `Anchor.toml` `[scripts]` entry was tried and dropped: `anchor run` → `anchor build` hung in the avm shim here.
- **rustup side effect of the default invocation.** Without `--no-rustup-override`, `cargo-build-sbf` registers platform-tools as a rustup toolchain link (`1.89.0-sbpf-solana-v1.54 -> ~/.cache/solana/v1.54/platform-tools/rust`) and removes the links of other platform-tools versions when it switches; the first session saw `anchor build` with its v1.57 default add `1.95.0-sbpf-solana-v1.57` and remove a `1.89.0-sbpf-solana-v1.56` link. Every build of this pass used the rustup-free invocation above; `rustup toolchain list` was identical before and after.
- `anchor build ... -- --no-rustup-override` passes the flag to both `cargo build-sbf` (accepted) and the IDL step's `cargo test` (refused: "unexpected argument"), hence `--no-idl` plus `anchor idl build`.

## 3. Artifacts

`target/deploy/` after the commands of §2 (git-ignored), **current** (the phase-3b review fixes, docs/TABLES.md V2.20, real program ids, 2026-12-07):

| program | id | `.so` size (bytes) | SBPF (ELF flags) | sha256 |
|---|---|---|---|---|
| `airbag_rungs` | `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2` | 772,968 (±0) | v0 (`0x0`) | `7cf528494f40fd1d43f4bdf491c72986020b3aef0efd5ec53c8672169cba1c45` (unchanged) |
| `airbag_vault` | `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6` | 868,904 (±0) | v0 (`0x0`) | `c4c5ad412e6818bee9b5cfb40eaf8b0c2c800f37caf5b076b5571430f4dabd64` |
| `airbag_claims` | `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe` | 658,672 (+1,128) | v0 (`0x0`) | `0a3a4ea8325d22584309dd404508c8a54ec87ff8f8d50de38ae813ce38476895` |

Not deployable, same date and ids:
- **Devnet / localnet `airbag_rungs` with the `devnet` feature** (`scripts/localnet/build-sbf.sh`, output `scripts/localnet/.build/sbf/`; THE rungs ELF devnet runs): 773,416 B, v0, `96f627ad55dbf4def10ebf40fbf62384ff67c871bb43068a8b4cc8213301f076` (unchanged). Besides the zero timelock and re-pin floors it carries D1 (docs/DEVNET.md §8.2).
- **Feature builds** (`tests/litesvm/sbf-features/`): claims with `chainlink phoenix` 710,936 B `ab934d9a24ca5c9100f2313a1752767d9e18e76f42a9a5fadf3b22872c59d5fd` (2026-12-07: the exposure cap and native Catch, phoenix-gated only; V2.20's was 683,328 B `235d8535…`), rungs with `chainlink` `ff9c61dfaad77246adf8204a07f5a279a0ec87d08d708c68c691b17386dfb450` (unchanged), vault copied from the deploy build. The deploy and devnet (v3) ELFs above were rebuilt from the same sources into a fresh target dir and are byte-identical.

**V2.20 build (docs/TABLES.md V2.20 F1).** Only `airbag_guard::pricing` (`premium_entry`, the new `dearer_entry` and `path_mult_bits`) and comments in `buy_claim` changed. Claims links `premium_entry` (+1,128 B). No vault source changed, but the vault links other functions of the edited `airbag_guard::pricing` (compiled-in source locations shift with any edit, §3 "Format-v2 build"), so its bytes changed at the same size. The rungs do not link `premium_entry` and are byte-identical, as are the devnet-feature rungs. No instruction, account, event or error changed: the IDLs regenerate byte-identical (§3 "IDLs"), so the Codama clients are unchanged. **Clean rebuild:** the three deploy programs and the devnet-feature rungs, rustup-free, into new, empty `CARGO_TARGET_DIR`s (every dependency recompiled, 194 s for the four), gave the same four hashes; `rustup toolchain list` was identical before and after. `Cargo.lock` unchanged (`6a405d0b…`).

Superseded (phase 3b, docs/TABLES.md V2.19, 2026-12-06; the QA run `scripts/.qa/20261207T003351Z` and the rehearsals of 2026-12-07 00:52–00:54 UTC ran these): rungs 772,968 B `7cf52849…1c45` (= current), vault 868,904 B `b01cbbbb43f28d367c76e0c7bbafa8ed4f43f1ec6e76afcb1a2d718ca79b0355`, claims 657,544 B `cf04d58a322871376a1dc0a18ee8cbf7b954fb84497d4c9417e913b071361f85`; devnet-feature rungs `96f627ad…` (= current); feature builds claims `b3dca0d0e5509d46b680cb76ba62d6422404f6440b4bd339c34b4a9710cc2be0`, rungs `ff9c61df…` (= current).

**Phase-3b build (docs/TABLES.md V2.19).** All three programs changed: rungs (`premium_alt_class`, `premium_entries`, `buy_max_staleness_s`, `MIN_K_MARGIN_LP_BPS` 27, `MAX_DSTAR_BPS`, `tables_eta` with `FIRST_TABLES_DELAY_S`, and the D1 helpers, which compile to nothing outside the devnet feature); claims (`buy_claim`: `premium_entry`, the band on both entries, the capped staleness) and vault (`oracle_anchor_z`: the refusal at the larger smile, the capped staleness) link it and `airbag_guard::pricing::premium_entry`. No instruction, account, event or error changed: the IDLs regenerate byte-identical, so the Codama clients are unchanged. **D1 does not touch the deploy build:** with the D1 hunks removed, `airbag_rungs` builds to the same `7cf52849…`. **Clean rebuild:** the three deploy programs and the devnet-feature rungs, rustup-free, into new, empty `CARGO_TARGET_DIR`s (every dependency recompiled, 144 s for the four), gave the same four hashes; `rustup toolchain list` was identical before and after. The WASM modules (`clients/ts/wasm/airbag_wasm.wasm`, `app/public/wasm/airbag_verify.wasm`) are now built with `--remap-path-prefix` (their build scripts), so they embed no local path.

Superseded (tables hardening, 2026-11-25; the QA run `scripts/.qa/20261125T161838Z`, the demo and the rehearsals of that date ran these):

| program | id | `.so` size (bytes) | SBPF (ELF flags) | sha256 |
|---|---|---|---|---|
| `airbag_rungs` | `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2` | 772,944 (+8,472) | v0 (`0x0`) | `4db4a2bb0554200ef00db492bdd52ccd05d87cc78f3704b75c71cdcd1f5e978d` |
| `airbag_vault` | `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6` | 868,024 (+11,816) | v0 (`0x0`) | `e119182698e974b0e3d6c93cda1a7b0095b7809d91bad08d840795b29711987f` |
| `airbag_claims` | `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe` | 652,816 (+12,064) | v0 (`0x0`) | `14367fbc5c7dea89b2dde3fb0ea00bbb272b50485d4decd42e0bf0e1fa408124` |

Not deployable, same date and ids (superseded):
- **Localnet / devnet `airbag_rungs` with the `devnet` feature** (`scripts/localnet/build-sbf.sh`, output `scripts/localnet/.build/sbf/`): 772,944 B, v0, `0827e446c3856f9d4289610c86c9c4c7af092ad722c290d31ca7f6a78a7a822e`.
- **Feature builds** (`tests/litesvm/sbf-features/`): claims with `chainlink phoenix` 677,440 B `6b52e49a87a105e972e265b7c42729cdf935960e452c901cebedff944d4b0145`, rungs with `chainlink` 788,696 B `e7d689a2e8c847a592c4b6d89e6ad82f56ae7d39363885da4a7701655607c87e`, vault copied from the deploy build.

**Hardening build (docs/TABLES.md V2.12–V2.18).** All three programs changed: rungs holds the larger `TablesParams` (3,264 B: the k and horizon nodes and the boxed anchor grid), the new `validate_tables` rules, `rung_class(end_ts, created_at)`, `anchor_smile`, `buy_future_skew_s`, the `buy_max_staleness_s ≤ 8` policy bound and the immediate first tables activation (`tables_eta`, `tables_activation_eta`); claims (buy gate: the up refusal, the anchor D\* for the pool band, the 2 s future skew) and vault (`oracle_anchor_z`: the anchor smile, the seed's up refusal) gained `SmileNotMonotone` (6025 / 6027) and link the new rungs code. A clean rustup-free rebuild of the three into a new, empty `CARGO_TARGET_DIR` (every dependency recompiled, 112 s for the three) gave the same three hashes; `rustup toolchain list` was identical before and after.

Superseded (format-v2 build before the hardening, 2026-11-25; the phase-2 QA, localnet demo and rehearsals ran these): rungs 764,472 B `0a18eacaa8999c2c6967da63a2b36b837a221e51b96b572ade9fcb156cb87530`, vault 856,208 B `b5bd7750e88e0863e98079d701140346a2f73cb5b4cb3cbefab2ea02ae8c7048`, claims 640,752 B `bd7fad016da81837f0856dda626793480b052650aaa0df6e32d68ae571a63a27`; devnet-feature rungs `58746657…0e75`; feature builds claims `ed7009e3…54d6`, rungs `45bf9edb…a005`.

**Format-v2 build.** All three programs changed: rungs holds the new `TablesParams` (2,208 B; the grids boxed, docs/TABLES.md V2.11), `validate_tables`, `rung_class` and `table_entry`; claims (buy gate) and vault (`oracle_anchor_z`) compute the k keys through `airbag_guard::pricing::table_keys` and link the new rungs types. A clean rustup-free rebuild of the three into a new, empty `CARGO_TARGET_DIR` (every dependency recompiled, 120 s for the three) gave the same three hashes; `rustup toolchain list` was identical before and after. Any later edit to a program source, even a comment that moves a line, changes the hashes (panic locations are compiled in).

Superseded (real-id build, 2026-11-25, format-v1 tables; the localnet demo and the keeper sessions of `docs/QA-p1.md` §7–8 ran these): rungs 758,080 B `167239bd11040885405ca2d2c794d40c58ec5867e23c793199d71551f26bfcf7`, vault 852,512 B `b454de8f56b9eea51b597acc59334abe662f4dadb2f9d17a8028cb0f8ec6a898`, claims 635,576 B `d2398ef69e60b7a8f08a3f43ed594bb9d6933724ad86d8614fde40aa476a2809`; localnet devnet-feature rungs `e837e073…3bc3`; feature builds claims `286f8f3a…aef2`, rungs `95d8bb35…8787`.

In the real-id build the ids are compiled into every ELF (`declare_id!`, the cross-program ids in `airbag_guard::ids` and `CLAIMS_PROGRAM_ID`, and the program-id seeds of cross-program PDAs), hence new hashes then. Vault and claims changed size slightly (+64 B, +144 B) with the new constants; rungs did not.

Superseded (verification pass, 2026-11-24, **placeholder ids**; the VM runs of `docs/REVIEW-p1.md` §9 and the localnet QA of `docs/QA-p1.md` ran these): rungs 758,080 B `72ccc37892edde1acb14e5e5e354d22b40ac2e64478695c73a47c3115a516a6f`, vault 852,448 B `2e03b3aeb566b49236bced0fbfd7f1e8841806c3f1007ca9fae7fcf8e5854b12`, claims 635,432 B `1594a0e956d5bca0b9925b1f5bdc2a598ec111b06752661ed0ce5faff973b04a`; feature builds claims `8ee5c07a…917a`, rungs `45b8720a…ecef`.

In the verification pass, vault and claims changed although only `airbag_rungs` source changed: both link `airbag_rungs` (state types, `logic::check_print_pins`, `RungsError`), and the new `RungsError` variant changes their error tables.

Superseded (deployment-hardening pass, 2026-11-20, placeholder ids; the 29-test VM run of `docs/REVIEW-p1.md` §8 ran these): rungs 757,240 B `4445289918aceb6606db2e735ef3e29ecb13f63ca2b40f8bb76820a2008357f4`, vault 852,352 B `876f4505885f445d40e27bfb07ba580931945ee41be830e697de6fd8f1930054`, claims 635,336 B `4c1688ae9b9110b9823acface003b754a449c1f99a34a9313e7f31c8a36da0a9`; feature builds claims `ae399d90…95d7`, rungs `b9a9d84e…7092`.

Superseded earlier (first SBF build, after the P1 correctness pass, placeholder ids; the VM suite of `docs/REVIEW-p1.md` §1 ran these): rungs 709,544 B `2ace202f5713a3c06084156d5772b09d5d05e4a94a312aa4d7598b0cba2be9e9`, vault 831,904 B `50e0d93dd402df3006ee550ef3581f605ca6d99e479522d9b2796bd1da8cad39`, claims 634,032 B `c8604b260d2695c41bb6a9975debe61f4f815d073b3903b50d46f0f957ce143b`.

Any source change, including a change of program id, changes these hashes.

**Reproducibility on this machine.**
- The per-program rustup-free build into the workspace target, `anchor build --ignore-keys --tools-version v1.54 --arch v0 --no-idl -- --no-rustup-override`, and a clean rustup-free build with `CARGO_TARGET_DIR` set to a new, empty directory (every dependency recompiled, 1 min 3 s for the first program) gave the same three hashes.
- Verification pass (2026-11-24): the per-program rustup-free build into the workspace target and a second one into a new, empty `CARGO_TARGET_DIR` gave the three current hashes above byte for byte; `rustup toolchain list` was identical before and after both builds and the IDL step.
- The first build's hashes were reproduced the same way by `docs/REVIEW-p1.md` §1.
- Real-id build (2026-11-25): the per-program rustup-free build into the workspace target and a second one into a new, empty `CARGO_TARGET_DIR` (every dependency recompiled, 1 min 32 s for the first program) gave the three current hashes byte for byte. `rustup toolchain list` was identical before and after all builds and the IDL step.

This is a same-machine check. A verified build (`anchor build -v`, Docker, so third parties can match the hash) is still to do (`docs/ARCHITECTURE.md` §9 item 1).

**Rent for deployment.** A ProgramData account holds a 45-byte header plus `max_len` bytes of ELF; with rent = (128 + size) × 6,960 lamports (`docs/ARCHITECTURE.md` §3) and `max_len` equal to today's ELF, that is about 5.38 SOL (rungs), 6.04 SOL (vault) and 4.55 SOL (claims), **15.97 SOL in all** (hardening build; +0.22 SOL over the first format-v2 build's 15.75 SOL, +0.33 over format v1's 15.64; `airbag devnet budget` / `airbag mainnet budget` compute it from the files). A larger `max_len` for upgrade headroom costs proportionally more. The rent is refundable on program close, but it must be funded before the devnet and mainnet deploys; add it to the capital plan.

**IDLs** (`target/idl/*.json` from `anchor idl build`, copied to `idls/airbag_{rungs,vault,claims}.json`; regenerated 2026-11-25 for the hardening revision: `TablesParams` gained `k_nodes_e4` (`[u16; 8]`), `h_nodes_s` (`[u32; 4]`) and `anchor_smile_e4` (`[4][2][2][4][8]`) in all three IDLs, and vault and claims gained the error `SmileNotMonotone`; the first format-v2 hashes were `81e577ec…f3fb`, `7fbc3fb2…d0d9`, `d9515e8f…76fd2`). The TypeScript client in `clients/ts/src/generated` was regenerated from them with `pnpm --filter @airbag/sdk generate`:

| program | instructions | events | account types | errors | sha256 (`idls/`) |
|---|---|---|---|---|---|
| rungs | 22 (+ `stage_write`) | 21 (+ `StageWritten`) | 8 (+ `Stage`) | 39 (6000–6038; 6038 `FixingFeedMismatch`, verification pass) | `8fe5915f…e3dd` |
| vault | 20 (+ `clear_pm_amm_halt`) | 19 (+ `PmAmmHaltCleared`) | 2 | 28 (6000–6027; 6027 `SmileNotMonotone`) | `34405740…b5a7` |
| claims | 6 | 7 | 2 | 26 (6000–6025; 6025 `SmileNotMonotone`) | `42e8ebd8…eb4` |

Changed signatures: `initialize_config(params_hash: [u8; 32])`, `propose_config(params_hash)`, `update_tables(version, params_hash)`; `CreateRungArgs` gained `class: u8`; `seed_rung` takes `tables`, `vol`, `price_update`, `receiver_program_data` and `wormhole_program_data`. The shared guard errors (`airbag_guard::onchain::GuardCode`, 7000–7056; 7056 = `ClassCapExceeded`) are not in the per-program IDLs; their numbers are pinned by `guard_errors_map_to_offset_codes`.

## 4. Program ids and keypairs

- **The program ids are real** (since 2026-11-25): `airbag_rungs` `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2`, `airbag_vault` `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6`, `airbag_claims` `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe`. They replaced the placeholders `AirbagRungs1111…`, `AirbagVau1t1111…`, `AirbagC1aims111…` (valid base58 with no known keypair).
- **Keypairs:** `keys/programs/<pubkey>.json`, git-ignored (`keys/` in `.gitignore`). `solana-keygen pubkey` of each file equals its name. Never commit, print or copy them outside `keys/`. Nothing has been deployed to these ids on any public cluster.
- **Updated together:** each `declare_id!`, `Anchor.toml` (`[programs.localnet]`, `[programs.devnet]`, `[programs.mainnet]`), `crates/airbag_guard/src/ids.rs` and `airbag_vault::constants::CLAIMS_PROGRAM_ID`; `ids_match_guard_constants` (vault, claims) and `id_matches_guard_constant` (rungs) check them. Downstream: `idls/`, the generated TS client, `clients/ts/src/constants.ts`, `app/lib/constants.ts`, the localnet manifests, and the recorded VM fixtures (`clients/ts/test/fixtures/vm_buy_claim_tx.json`, `indexer/test/fixtures/vm_lifecycle.json`, `tests/litesvm/results/`).
- `cargo-build-sbf` / `anchor build` still write throwaway keypairs to `target/deploy/*-keypair.json` (git-ignored, never funded). They do **not** match the real ids and must never be used to deploy. **`anchor keys sync` must not be run**: it would rewrite `declare_id!` and `Anchor.toml` to those throwaway keys, and it does not update `ids.rs` or `CLAIMS_PROGRAM_ID`.
- The LiteSVM suites (`add_program`) and the localnet genesis (Program/ProgramData account pairs, `cli/src/localnet/genesis.ts`) load the programs at the real ids without any keypair. No file was copied from `keys/` for any build, test or localnet run.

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

**Results (current build, the hardening revision).**
- No diagnostic in any build log for the three programs, the devnet-feature rungs build or the feature builds.
- Scan of the hardening ELFs: 612, 607 and 461 functions (rungs, vault, claims); no access beyond 4,096 B. The deepest accesses are those of the first format-v2 build: `ProposeConfig::try_accounts` 3,008 B, the boxed grid decode 2,824 B (now three grids, the same function), `Config::try_deserialize_unchecked` 2,728–2,736 B, `PendingConfig::try_deserialize_unchecked` 2,536 B. The anchor grid adds no deeper frame.

**Results (first format-v2 build).**
- **The format-v2 tables needed one fix.** With plain-array grids the first build reported `Tables::try_deserialize_unchecked` 448 B over the 4,096 B frame (estimated frame 4,544 B, in all three programs) and `handle_update_tables` 2,816 B over (6,912 B): two copies of the 2.2 KB `TablesParams` in one frame. The grids are now `Box`ed (heap; docs/TABLES.md V2.11) and the diagnostics are gone. The deepest new frame is the boxed grid's Borsh decode, `Box<T>::deserialize_reader`, at 2,824 B (all three programs).
- Scan of the format-v2 ELFs: 604, 602 and 455 functions (rungs, vault, claims; devnet-feature rungs 604, feature rungs 615 and claims 472); no access beyond 4,096 B. Deepest below the outgoing-argument block: `ProposeConfig::try_accounts` 3,008 B (rungs), the grid decode 2,824 B, `Config::try_deserialize_unchecked` 2,728–2,736 B, `PendingConfig::try_deserialize_unchecked` 2,536 B, `prove_touch` 2,536 B (feature claims), `BuyClaim::try_accounts` 2,472 B, `handle_buy_claim` 2,400–2,432 B, `Reanchor::try_accounts` 2,328 B.

Earlier builds (format v1):
- No function in any of the three ELFs accesses its stack beyond 4,096 bytes (599, 599 and 450 functions scanned in rungs, vault and claims; re-run on the verification-pass build and on the real-id build of 2026-11-25, same function counts and same deepest accesses). The scan's only "hit" above 4 KB is `core::unicode::printable::is_printable`, a false positive (an `r10`-copied register reused for a table offset, not a stack access).
- Deepest `r10`-relative access below the outgoing-argument block (`< 0xf80`; a heuristic, not the compiler's own frame size):

  | function | deepest access (B) |
  |---|---|
  | `ProposeConfig::try_accounts` (rungs) | 3,008 |
  | `Config::try_deserialize_unchecked` (all three) | 2,728–2,736 |
  | `PendingConfig::try_deserialize_unchecked` (rungs) | 2,536 |
  | `handle_update_tables` (rungs) | 2,264 |
  | `ExpireBatch::try_accounts` (claims) | 1,976 |
  | `CreateRung::try_accounts` (rungs) | 1,968 |
  | `TripBreaker::try_accounts` (vault) | 1,760 |
  | `sell` (claims) | 1,608 |
  | `ClearPmAmmHalt::try_accounts` (vault) | 1,592 |

- **The one tight spot this pass found and fixed.** The first staged `propose_config` / `initialize_config` decoded the 1,237-byte `ConfigParams` by value and reached 3,928 B (handler) and 3,795 B (decoder), close to the 3,968 B usable. `logic::decode_config_into` now decodes field by field into the destination account on the heap; nothing in the staging path is deeper than `ProposeConfig::try_accounts` (3,008 B).
- No account had to be moved to `zero_copy`. The staging buffer is a Borsh `Vec<u8>` (heap), never a stack array.
- Re-run the scan after any change to `ConfigParams`, `ProposeConfig`, `BuyClaim`, `ProveTouch`, `SeedRung` or `Reanchor`. The scan is a 40-line script over `llvm-objdump -d -C --no-show-raw-insn` (functions `<name>:`; deepest `[r10 - 0x…]` operand and `mov64 rX, r10` + `add64 rX, -0x…` pairs); first-build numbers used a slightly different heuristic and are not directly comparable.
- SBPF v3 (§5) uses dynamic stack frames, so this 4 KB-per-frame check applies to the v0 build only.

## 7. What these builds have shown, and what they have not

- **Shown (LiteSVM 0.16.0 on the mainnet-dumped dependency ELFs):** CU and transaction sizes of every instruction (`docs/CU_TABLE.md`), the CPI behaviour of every P1 and hardening fix (`tests/README.md` §3–4), and that every admin instruction fits one packet and one Squads v4 proposal (`docs/REVIEW-p1.md` §8).
- **Not shown:** verified builds (Docker), mainnet SBPF v3 support, execution under a real validator (Surfpool or `solana-test-validator` with the dumped ELFs), and a Squads v4 proposal executed end to end (its sizes are computed from the cited layout, `tests/litesvm/src/squads.rs`).

## 8. SBPF v3 builds for devnet (2026-12-07)

**Why.** Devnet activated **SIMD-0500, "Disable deployment of SBPF v0, v1 and v2 programs"** (feature `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g`, epoch 1224; `solana --url devnet feature status`). The first devnet deploy of the v0 rungs build (07:38 UTC) wrote the whole ELF into its buffer, then `DeployWithMaxDataLen` refused it with "invalid account data for instruction", the loader's answer to an ELF it will not load. The buffer was closed and its SOL returned. Programs already deployed as v0 (the pm-AMM, Pyth, Wormhole) still run on devnet. SBPF v3 is enabled on both clusters (SIMD-0178/0189/0377, `5cC3foj7…`).

**Mainnet is unchanged.** On 2026-12-07 SIMD-0500 was still inactive on mainnet, so the v0 deploy builds of §3 remain the mainnet record (docs/MAINNET.md, "SBPF gates": re-check before any mainnet deploy).

**Build.** `scripts/devnet/build-v3.sh`: the toolchain and rustup-free invocation of §2 plus `--arch v3`, into a private target dir (`scripts/devnet/.build/`, git-ignored), so `target/deploy` and its hashes are untouched. No source change.

| ELF (`scripts/devnet/.build/…`) | features | bytes | ELF flags | sha256 |
|---|---|---:|---|---|
| `sbf-v3/airbag_rungs.so` (deployed) | `devnet` (zero timelock / re-pin floors, D1, D2) | 728,888 | `0x3` | `c21e05c1a6d2ac4a1f68696d9ec046d7facb0236a2d18981f8fb90a6bbcae57f` (D2, upgraded on devnet at slot 530,439,641; first deploy `039335cf…`, 728,832 B) |
| `sbf-v3/airbag_vault.so` (deployed) | deploy | 820,728 | `0x3` | `192a592aa7ffecacbde7f0aa9b407e664150a7be783407dfce989908821d1e95` |
| `sbf-v3/airbag_claims.so` (deployed) | deploy | 622,352 | `0x3` | `4c4f52f614fe8b0bc7ed9331e84d16737c363620fc3eb56d421f209bec025b2b` |
| `sbf-v3-test/airbag_rungs.so` (VM suite only) | deploy | 728,432 | `0x3` | `2c82df0c372a23af922995bd27b23d862c823d16995960743c41c08f4c00e3ca` |

A second run of the script reproduced all four hashes. The v3 ELFs are 5.8 % (rungs), 5.5 % (vault) and 5.5 % (claims) smaller than the v0 builds; no compiler diagnostic.

**Tested.** The LiteSVM suite (`tests/litesvm`, the same 39 tests as `vm-default`) on the v3 set: `AIRBAG_SBF_DIR=scripts/devnet/.build/sbf-v3-test cargo test --offline` → **39 / 39 pass**. `AIRBAG_SBF_DIR` (repo-relative) replaces `target/deploy` in `tests/litesvm/src/env.rs`; a bogus directory fails the suite, so the override is live. CU is slightly lower on v3 (`tests/cu.rs`: e.g. `initialize_config` 64,416 → 64,370, a seed at 100 bps 1,195,754 → 1,195,538); the pm-AMM's share (its own v0 ELF) is identical. The devnet-feature rungs differ from the tested deploy-feature rungs only by the `devnet` feature, which the v0 suites and rehearsals already cover.

**Rent.** Devnet's rent is now 2,575 lamports per byte (`solana --url devnet rent`; mainnet 5,080), not the 6,960 the CLI's local estimate and docs/DEVNET.md §1 assumed: the three v3 programs lock about 5.6 SOL on devnet, not 16.
