# PREDICT pm-AMM: interface, math and measured behaviour (Airbag P0 spike)

Spike date: 2026-11-19/20. Program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (mainnet and devnet).

What is in this folder:

| path | what |
|---|---|
| `pm_amm.so` | the deployed ELF, dumped from mainnet ProgramData (1,513,032 bytes) |
| `deps/*.so` | mainnet ELFs of SPL Token (p-token), ATA and Metaplex Token Metadata, used by the harness |
| `harness/` | standalone Cargo project (own empty `[workspace]`): LiteSVM 0.16.0 + the dumped bytecode, a vendored copy of the program math, the scenario and `cargo test` |
| `harness_results.json` | everything the harness measured (CU, fees, reserves, errors, depth tables, PDA simulation) |
| `golden.json` | 109 exact vectors (clock, args, pre-state, on-chain post-state, token deltas), each re-derived bit-for-bit by the host math |
| `provenance/` | raw RPC metadata for the dumps and the on-chain IDL check |
| `tools/` | the Python scripts that fetched the program, IDL buffer and dependency ELFs (read-only JSON-RPC) |
| `../../idls/pm_amm.json` | the authoritative IDL (Anchor IDL spec `0.1.0`, i.e. the Anchor 0.30+/1.x format) |

Sections 0–12 describe the program and the measurements, Appendices A–C are generated reference tables, and the document ends with section 13, "Design gotchas for Airbag".

Citations: `src/<file>:<line>` means `anchor/programs/pm_amm/src/<file>` in github.com/sparkfun-labs/pm-amm at commit `d5b407b6dbb83272e7dcd5b767270d5fd64786f1`. `results.<key>` means a key of `harness_results.json`. RPC facts give the method and the context slot.

---

## 0. Top findings for Airbag

1. **The deployed bytecode runs unmodified in LiteSVM, and a host copy of its math reproduces it bit-for-bit.** All 109 golden vectors (every state-changing binary-market instruction, all 6 swap directions, 90 simulated quotes at 3 clock times) match the vendored math exactly, including the solvency-guard failures (`results.golden_summary`, `results.quote_grid_summary`, `results.first_deposit_gap_experiment.host_predicts_onchain_outcome` = 180/180).
2. **`initialize_market` and the first `deposit_liquidity` must be in the same transaction (same clock second).** The bootstrap deposit does not move `last_accrual_ts`; the next accrual re-prices the pool with a stale `L_eff`, leaves tokens the vault does not back, and every USDC-in swap then fails with `InsufficientVault` (6015) at seed prices of 5–35 % for roughly as long as the gap again (30 s gap: blocked 30 s after the deposit, fine at 300 s; 300 s gap: still blocked at 300 s, fine at 3,600 s; `results.first_deposit_gap_experiment`, section 10). Same-transaction seeding has no problem.
3. **Deep out-of-the-money rungs are capital-hungry.** The program sizes `L_0` so the larger reserve equals the deposit. Pool value per deposited dollar is 1.1 % at 1 %, 6.2 % at 5 %, 13 % at 10 %, 29 % at 20 %, 60 % at 35 % and 100 % at 50 % (`results.depth_table`). Buying 2X YES for a $100 cover at 5 % odds costs +5.6 % over spot (fee included) with a $10K seed and +44 % with a $1K seed (`results.seed_sizing_table`). Most of the seed is returned, but it sits as LP "excess NO" and pool reserves until withdrawal.
4. **`mint_pair` exists in effect.** `deposit_liquidity` followed by `withdraw_liquidity` of the new shares in one transaction turns A USDC into A YES + A NO, minus 1 base unit, with zero fees and no price change (`results.synthetic_mint_pair`). With free YES↔NO swaps and free `redeem_pair`, anyone can enter and exit any side without the 2 % fee. That helps Airbag re-anchor inventory, but it also means the 2 % fee (and DAO revenue) is optional for sophisticated flow.
5. **Compute is dominated by accrual.** The first state-changing call on a market in a new clock second runs the accrual: 321K CU at 50 % up to 563K CU at 1–2 %. A swap then adds 188–192K (USDC-in, YES↔NO) or ~98K (USDC-out). A follow-up `deposit_liquidity` with pending accrual costs 1.24–1.33M CU, too close to the 1.4M transaction cap to wrap in a CPI (section 10).
6. **A PDA can be `market.authority`, LP and swapper.** The program has no on-curve or owner checks on these signers. All of init, deposit, swap (with `creator_usdc = None`), a user swap paying the creator fee to the PDA's ATA, resolve, residual claim and `claim_winnings` worked with an off-curve PDA as signer (`results.pda_signer_simulation`; signature verification disabled, so this does not measure CPI overhead).
7. **Stored reserves are stale.** After 6 h without accrual, a quote built from stored reserves and the current `L_eff` overstates output by 18 % (100 USDC→YES), 120 % (20 NO→YES) and 131 % (50 YES→USDC). PR #7's linear rescale `x·L_eff(now)/L_eff(last)` is within 0.0003 % (`results.stale_quote_demo`).
8. **No on-chain IDL is usable.** The Anchor legacy IDL account does not exist. The Program Metadata buffer `E4FmPGpV…` is an unfinished, pre-Sprint-25 buffer (section 1.3). Use `idls/pm_amm.json` from the repo; it matches the bytecode.

---

## 1. Provenance

### 1.1 Deployed program (mainnet JSON-RPC, `getAccountInfo`, finalized)

| fact | value | source |
|---|---|---|
| program account owner | `BPFLoaderUpgradeab1e11111111111111111111111`, executable | ctx slot 471,514,870 |
| ProgramData address | `4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF` (equals `find_program_address([program_id], BPFLoaderUpgradeable)`) | same call; `provenance/chain_meta.json` |
| last deploy slot | **457,158,853** (matches the expected value) | ProgramData header, ctx slot 471,514,879 |
| upgrade authority | `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7` (single key, `Some`) | ProgramData header |
| ProgramData size | 1,550,045 bytes = 45-byte header + 1,550,000 ELF region | |
| ELF size (from ELF section headers) | 1,513,032 bytes, then 36,968 zero bytes of padding | `tools/fetch_chain.py` |
| **sha256 of `pm_amm.so`** (exact ELF) | `cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457` | equals the hash the repo's MAINNET.md and CLAUDE.md record for the slot-457158853 upgrade ("`cd12a8a7…`") |
| sha256 of the zero-trimmed ELF (solana-verify style) | `dab7aee15bab85789f0dadafb1a477629c81f4af71f58f32080c2ecdbef8b835` | trimming also removes the last 15 bytes of the section-header table, so that file does not load; use the exact ELF |
| sha256 of the full 1,550,000-byte region | `5507fbf835bdaefd8c734b7852ad91723ca795e9e93c47a05186d1af5e2540a0` | |
| ELF flags | `e_flags = 0` → SBPF v0; `e_machine = 263` | ELF header |

The header layout used for the strip (4-byte enum tag + 8-byte slot + 1-byte option + 32-byte authority = 45 bytes) is the `UpgradeableLoaderState::ProgramData` serialization; the tag read back was 3.

### 1.2 Source read

- Repo: github.com/sparkfun-labs/pm-amm, `main` at **`d5b407b6dbb83272e7dcd5b767270d5fd64786f1`** (2026-10-15T10:14:07Z, merge of PR #9).
- `git diff e15f0f3 d5b407b -- anchor/programs` is empty: the program source equals commit `e15f0f3` ("fix(vault): vault creator, not the launch payer, is market.authority", 2026-10-15T06:54:58Z), which MAINNET.md says was deployed at slot 457,158,853 (tx `38tQQzzj…`).
- Toolchain per `anchor/Anchor.toml`: `anchor_version = "1.0.1"`, `solana_version = "3.0.14"`; `anchor-lang`/`anchor-spl` 1.0.1, `fixed` 1.28.0 (`anchor/Cargo.lock`). `deploy-devnet.sh` builds with `--tools-version v1.52`. A rebuild for a verified-build comparison was not possible (no `cargo-build-sbf`); the hash equality with the repo's own record is the link.
- Unmerged PRs #6 and #7 (SDK quote helpers, head `aead8a79…` for #7) were read for the rescaling formula; they do not change the program. npm `@pm-amm/sdk` latest is 0.2.0 (published 2026-09-24, after the 2026-09-23 DAO change; 0.1.0 predates it), per registry.npmjs.org.

### 1.3 IDL

- **Legacy Anchor IDL account**: `base = find_program_address([], program_id)` = `2GBsnowWa9fGiTxje7JmK5EKn3mwTusm2KKFAfpMyU8H` (bump 251); `create_with_seed(base, "anchor:idl", program_id)` = `73pAohgFoxntpymCCLhV1FbHkVgY5EcaFS1dK7maiTKW`. **The account does not exist** (getAccountInfo → null, ctx slot 471,514,968).
- **Program Metadata Program** (Anchor 1.x stores IDLs there): canonical PDA `find_program_address([program_id, "idl" padded to 16 bytes], ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S)` = `E4FmPGpVipftCekwGMMU5Vwtr9dcyDBic2iq3mQtaFtZ` (derivation per `solana-program/program-metadata` `clients/js/src/generated/pdas/canonical.ts`). It exists but is a **Buffer** (discriminator 1, layout per `program/src/state/buffer.rs`), not a Metadata account: authority `2TBg1fas…`, seed `idl`, 9,006 data bytes with a 968-byte zero gap. Its zlib stream decodes 19,885 bytes before failing, and that prefix diverges from the current IDL after 1,425 bytes: it lists `cancel_group_market` where the current IDL has `bet_commit`, so it predates Sprint 25. This matches the repo's own note "On-chain IDL deferred (account `E4Fm…` partial)" (CLAUDE.md). `provenance/pmp_idl_meta.json`, ctx slot 471,535,250.
- **Authoritative IDL**: `idl/pm_amm.json` at `d5b407b` (identical to `packages/sdk/src/idl/pm_amm.json`), saved as `idls/pm_amm.json` (sha256 `c1b26cbf6cae4a69d74766aeca635594a03a2bd1f386ea5e0616a5ff4de3795e`). Spec: **new format** (`address`, `metadata.spec = "0.1.0"`, explicit `discriminator` arrays, `pda` seeds, `relations`), i.e. Anchor 0.30+/1.x, not legacy. 34 instructions, 9 accounts, 12 types, 55 errors, 1 event.
- **Checked against the deployed bytecode** (`harness/tests/spike.rs`): every instruction discriminator equals `sha256("global:<name>")[..8]` and appears exactly once in `.text` as an `lddw` immediate (Anchor's dispatcher compares it as a u64); all 9 account discriminators (`sha256("account:<Name>")[..8]`) are in the ELF; all 55 error messages are present as strings; the harness executes 10 binary-market instructions with IDL-built account lists successfully.

### 1.4 Dependency programs (mainnet, for the harness)

| program | owner | last deploy slot | ELF sha256 | note |
|---|---|---|---|---|
| `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | BPFLoaderUpgradeable (ProgramData `3gvYRKWy…`, authority none) | 419,472,000 | `8190d3f7…f697` | p-token; feature `ptokFjwy…` (`replace_spl_token_with_p_token`) activated at slot 419,472,000 |
| `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` | BPFLoader2 | – | `6804554e…374d` | |
| `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` | BPFLoaderUpgradeable (ProgramData `PwDiXFxQ…`, authority none) | 380,725,176 | `99ee61a5…b1ff` | `initialize_market` CPIs `CreateMetadataAccountV3` twice |

Full hashes and slots: `provenance/deps_meta.json`. Feature checks by `getAccountInfo` on the feature id: `raise_cpi_nesting_limit_to_8` (`6TkHkRmP…`) has **no account on mainnet** (not activated), `increase_cpi_account_info_limit` activated at 403,056,000 (ctx slots 471,526,168–471,526,213).

---

## 2. Accounts, PDAs, mints, vault

### 2.1 PDA derivations (program `GV1FMG…` unless noted)

| account | seeds | source |
|---|---|---|
| Market | `["market", market_id.to_le_bytes()]` (u64) | `initialize_market.rs:30`, `state.rs:95` |
| YES mint | `["yes_mint", market]` | `initialize_market.rs:16,41-47` |
| NO mint | `["no_mint", market]` | `initialize_market.rs:17,51-56` |
| collateral vault (token account) | `["vault", market]` | `initialize_market.rs:18,61-67` |
| LpPosition | `["lp", market, owner]` | `state.rs:243`, `deposit_liquidity.rs:40` |
| YES/NO Metaplex metadata | `["metadata", metaqbx…, mint]` under `metaqbx…` | Metaplex convention (not checked by pm-AMM, which passes the accounts through to `CreateMetadataAccountV3`); `initialize_market.rs:233-282` |
| GroupMarket | `["group", group_id LE]` | `state.rs:352` |
| CommitmentVault / collateral | `["vault", vault_id LE]` / `["vault_collateral", vault]` | `state.rs:483`, `vault/initialize_vault.rs` |
| CommitPosition | `["commit", vault, owner]` | `state.rs:548` |
| CommitmentVaultGroup / collateral | `["vault_group", vault_id LE]` / `["vault_group_collateral", vault]` | `state.rs:617` |
| CommitPositionGroup | `["commit_group", vault, owner]` | `state.rs:698` |
| BetVault / BetPosition | `["bet_vault", vault_id LE]` / `["bet_position", bet_vault, owner]` | `state.rs:798,927` |
| BetVault collateral | ATA(bet_vault, collateral_mint) | `bet/initialize_bet_vault.rs` |

The `"vault"` seed is shared by the market collateral vault (32-byte market key) and the commitment-vault account (8-byte id); the seed lengths differ, so they cannot collide in practice.

`market_id` is a global u64 namespace. Existing mainnet ids are random ~44–48-bit numbers (e.g. 23,557,242,726,430; `getProgramAccounts` dataSize 443, ctx slot 471,534,594; 10 markets, 9 resolved, one unresolved since 2026-06-30).

### 2.2 Mints, vault, token program

- **Token program**: classic SPL Token only. Every token account and mint is `anchor_spl::token::{Mint, TokenAccount}` and `token_program: Program<Token>` (`initialize_market.rs:11`, `swap.rs:14`). Token-2022 mints or accounts would fail Anchor's owner check (from the source; not exercised in the harness). Mainnet USDC is classic SPL Token, so this is fine.
- **Collateral is not hardcoded.** `collateral_mint` is any SPL mint; YES/NO mints get `decimals = collateral_mint.decimals` (6 for USDC), `mint::authority = market`, no freeze authority (`initialize_market.rs:39-58`). The harness recreates `EPjFWdd5…` at its real address with a throwaway mint authority for realism only.
- **Vault**: a token account PDA with `token::authority = market` (`initialize_market.rs:59-67`). The market PDA signs every mint and every transfer out of the vault with seeds `["market", id, bump]`; burns are signed by the token owner.
- **Metaplex**: two `CreateMetadataAccountV3` CPIs, `payer = authority`, `mint_authority = update_authority = market` (signer via `invoke_signed`), name `"YES - {name}"` / `"NO - {name}"` truncated to 32 bytes at a UTF-8 boundary, symbol `YES`/`NO`, empty URI, `is_mutable = true` (`initialize_market.rs:186-282`).
- **Fee accounts**: `dao_usdc` must be a token account with `mint == market.collateral_mint` and `owner == 4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph` (`swap.rs:26,99-104`). On mainnet that is the DAO's USDC ATA `HdLPMNJ9M65hzrDbzAyeBZAuLz95fq61C9xUCRv65QN6` (derived and read back: owner `4qXy…`, mint `EPjF…`, 7,100.089998 USDC, ctx slot 471,518,607; the DAO key itself has no account). `creator_usdc` is optional and, when present, must have `owner == market.authority` and the collateral mint (`swap.rs:249-262`).

### 2.3 State account layouts

All accounts are Borsh, packed, after the 8-byte Anchor discriminator. **Every `u128` "fixed" field stores the raw bits of an `I80F48`** (signed, 48 fractional bits) reinterpreted as `u128`; the comments in `state.rs` call it Q64.64, but the accessors are `I80F48::from_bits(field as i128)` (`state.rs:130-170`).

**Market** (allocated 443 bytes = 429 serialized + 14 padding; `state.rs:25-126`; discriminator `dbbed53700e3c69a`)

| off | field | type | meaning |
|---|---|---|---|
| 8 | authority | Pubkey | creator / resolver / creator-fee owner |
| 40 | market_id | u64 | |
| 48 | collateral_mint | Pubkey | |
| 80 | yes_mint | Pubkey | |
| 112 | no_mint | Pubkey | |
| 144 | vault | Pubkey | |
| 176 | start_ts | i64 | clock at initialize |
| 184 | end_ts | i64 | T |
| 192 | l_zero | u128 (I80F48 bits) | L_0 |
| 208 | reserve_yes | u128 (I80F48 bits) | x, as of `last_accrual_ts` |
| 224 | reserve_no | u128 (I80F48 bits) | y, as of `last_accrual_ts` |
| 240 | last_accrual_ts | i64 | |
| 248 | cum_yes_per_share | u128 (I80F48 bits) | released YES per share |
| 264 | cum_no_per_share | u128 (I80F48 bits) | |
| 280 | total_yes_distributed | u64 | stats only |
| 288 | total_no_distributed | u64 | stats only |
| 296 | total_lp_shares | u128 (I80F48 bits) | |
| 312 | resolved | bool | |
| 313 | winning_side | u8 | 0 unresolved, 1 YES, 2 NO |
| 314 | bump | u8 | |
| 315 | name | [u8; 64] | zero-padded UTF-8 |
| 379 | initial_price_bps | u16 | 0 = legacy 50 %, else 100..=9900 |
| 381 | group | Pubkey | default = standalone |
| 413 | unclaimed_excess_yes | u64 | entry surplus owed to LPs, not yet minted |
| 421 | unclaimed_excess_no | u64 | |

**LpPosition** (145 bytes; `state.rs:226-246`; discriminator `69f125c8e002fc5a`): `owner` @8, `market` @40, `shares` u128 bits @72, `collateral_deposited` u64 @88, `yes_per_share_checkpoint` u128 bits @96, `no_per_share_checkpoint` u128 bits @112, `bump` @128, `excess_yes` u64 @129, `excess_no` u64 @137.

Other accounts (sizes from the `LEN` constants in `state.rs`): GroupMarket 1,188 B (authority, group_id, start/end, leg_count, `legs[32]`, resolved, winning_leg (255 = none), bump, name, total_seeded_bps); CommitmentVault 288 B; CommitPosition 106 B; CommitmentVaultGroup 560 B; CommitPositionGroup 154 B; BetVault 607 B; BetPosition 105 B. Every field offset is in Appendix C.

The decoder offsets above are asserted against the IDL type list in `harness/tests/spike.rs::idl_market_layout_matches_decoder_offsets`.

### 2.4 Rent per market (measured, `results.initialize_market.accounts_created`)

| account | bytes | lamports | recoverable? |
|---|---|---|---|
| Market | 443 | 3,974,160 | no (no close instruction) |
| YES mint, NO mint | 82 each | 1,461,600 each | no |
| vault | 165 | 2,039,280 | no |
| YES/NO metadata (Metaplex) | 607 each | 15,115,600 each (5,115,600 rent + 0.01 SOL Metaplex fee) | no |
| LpPosition | 145 | 1,900,080 | yes, refunded when the position is fully withdrawn |

Permanently locked per market: **39,167,840 lamports ≈ 0.0392 SOL**. A trader's YES+NO ATAs cost 2 × 2,039,280 lamports, refunded when `claim_winnings` closes them.

---

## 3. Binary-market instructions (detailed)

Account lists with flags and seeds for all 34 instructions are generated in Appendix A. Error numbers are Anchor custom codes (6000 + enum index, Appendix B). "accrue" means `accrual::accrue_first(market, now)` (section 6.6). `now` is `Clock::unix_timestamp`; nothing reads the slot.

### `initialize_market(market_id: u64, end_ts: i64, name: String, initial_price_bps: u16)`
- Accounts: `authority` (signer, mut, pays everything), `market` (init PDA), `collateral_mint`, `yes_mint`/`no_mint`/`vault` (init PDAs), `yes_metadata`/`no_metadata` (mut, unchecked; created by Metaplex), `token_metadata_program` (address `metaqbx…`), system, token, rent sysvar.
- Constraints (`initialize_market.rs:105-133`): `end_ts > now + 300` and `end_ts ≤ now + 50·365·86400` → `InvalidDuration` 6012; `1 ≤ name.len() ≤ 64` bytes → `InvalidName` 6016; `initial_price_bps == 0 || 100 ≤ bps ≤ 9900` → `InvalidPrice` 6009. A used `market_id` fails inside the System Program (`Allocate: account … already in use`, `InstructionError::Custom(0)`).
- Effects: market fields set, AMM empty (`l_zero = reserves = shares = 0`), `last_accrual_ts = start_ts = now`, `group = default`, two metadata CPIs.
- Measured: 122,785 CU (`results.cu_table`).

### `deposit_liquidity(amount: u64)`
- Accounts: `signer` (signer, mut, pays LpPosition rent), `market` (mut; `has_one = collateral_mint, vault`), `collateral_mint`, `vault` (mut), `user_collateral` (mut; `mint == market.collateral_mint`, `owner == signer`), `lp_position` (`init_if_needed`, PDA `["lp", market, signer]`), system, token.
- Constraints (`deposit_liquidity.rs:50-66`): `amount ≥ 1000` base units → `InvalidBudget` 6013; `!resolved` → 6000; `now < end_ts` → `MarketExpired` 6002.
- Effects: accrue; first or follow-up math (section 6.5); `transfer(user_collateral → vault, amount)`; LP shares/checkpoints/excess updated. Never changes the pool price.
- **Bootstrap path does not set `last_accrual_ts`** (the accrual before it is a no-op on an empty pool, `accrual.rs:63-67`), so it stays `start_ts`. See finding 2 and section 10.

### `swap(direction: SwapDirection, amount_in: u64, min_output: u64)`
- `SwapDirection` Borsh tags: 0 `UsdcToYes`, 1 `UsdcToNo`, 2 `YesToUsdc`, 3 `NoToUsdc`, 4 `YesToNo`, 5 `NoToYes`.
- Accounts: `signer` (signer, mut), `market` (mut; `has_one = yes_mint, no_mint, vault, collateral_mint`), `collateral_mint`, `yes_mint` (mut), `no_mint` (mut), `vault` (mut), **`user_collateral`, `user_yes`, `user_no` (all mut, all required in every direction, each with the right mint and `owner == signer`)**, `dao_usdc` (mut; collateral mint → else `InvalidVault` 6046; owner `PROTOCOL_DAO` → else `Unauthorized` 6008), `creator_usdc` (mut, optional; pass the program id to mean None), token.
- Anchor account constraints run first (the `has_one` relations, the user-account mint/owner checks, `dao_usdc` → 6046/6008, duplicate-mutable check). Then the handler, in order (`swap.rs:117-262`): `amount_in > 0` and `amount_in − fee_in > 0` → 6013; `!resolved` → 6000; `l_zero > 0` → `InsufficientLiquidity` 6004; accrue; `end_ts − now > 0` → 6002; compute; `floor(output) > 0` → `InsufficientOutput` 6005; `user_receives ≥ min_output` → `SlippageExceeded` 6007; USDC-out: `vault ≥ floor(output)` → 6015; solvency guard → `InsufficientVault` 6015; `creator_usdc == None` only if `signer == market.authority` → 6008; if present, `owner == market.authority` → 6008 and mint check → 6046. Anchor's duplicate-mutable-account check fires first if `creator_usdc` is the same account as `user_collateral` (`ConstraintDuplicateMutableAccount` 2040, measured).
- Token movements: section 5. Reserves are stored unrounded (`x'`, `y'` as I80F48).
- Measured: 188–192K CU (USDC-in, YES↔NO) and ~98K (USDC-out) when no accrual is pending; up to 701K when the swap pays the accrual (`results.quote_grid_summary`).

### `withdraw_liquidity(shares_to_burn: u128)`
- `shares_to_burn` is **raw I80F48 bits** (`withdraw_liquidity.rs:92`); pass `lp_position.shares` to burn everything.
- Accounts: `signer` (signer, mut), `market` (mut; `has_one = yes_mint, no_mint, collateral_mint`), `collateral_mint`, `yes_mint`/`no_mint` (mut), `lp_position` (mut, PDA `["lp", market, signer]`, `owner == signer` and `market == market` → 6008), `user_yes`/`user_no` (mut, mint and `owner == signer`), token.
- Constraints: `!resolved` → 6000 (**no `end_ts` check**: allowed after expiry until resolution); `burn > 0` → 6013; `burn ≤ lp.shares` → 6004; `total_shares > 0` → 6004. Missing LpPosition → Anchor `AccountNotInitialized` 3012.
- Effects: accrue; mint pending residuals + pro-rata reserves + **all** excess as YES and NO (no USDC); shrink reserves, shares and `l_zero` pro rata; reset checkpoints; close the LpPosition (lamports to signer) when shares reach 0.

### `accrue()`
- Accounts: `market` (mut). Permissionless; no signer. Runs `compute_accrual` + `apply_accrual` and logs `Accrued: yes=…, no=…` when not a no-op.

### `claim_lp_residuals()`
- Accounts: `signer` (signer, **not** mut), `market` (mut; `has_one = yes_mint, no_mint`), `yes_mint`/`no_mint` (mut), `lp_position` (PDA, owner/market checks → 6008), `user_yes`/`user_no` (mut, mint and owner checks), token.
- Allowed at any time, including after resolution. Accrue; mint `floor(pending) + excess` of each side; `NoResidualsToClaim` 6011 when both are 0; checkpoints := cum.

### `redeem_pair(amount: u64)`
- Accounts: `signer` (signer, mut), `market` (`has_one = yes_mint, no_mint, vault, collateral_mint`), mints (mut), `vault` (mut), `user_yes`, `user_no`, `user_collateral` (mut, owner checks), token.
- `amount > 0` → 6013; user YES ≥ amount and NO ≥ amount → `InsufficientBalance` 6006; `vault ≥ amount` → 6015. Burns `amount` of each and pays `amount` USDC. No time or resolution check, no accrual, no fee, reserves untouched.

### `resolve_market(winning_side: Side)` (`Side`: 0 Yes, 1 No)
- Accounts: `signer` (signer), `market` (mut; `market.authority == signer` → 6008).
- `!resolved` → 6000; `now ≥ end_ts` → `MarketNotExpired` 6003; not attached to a group → `LegMustCascadeResolve` 6026. Accrue (at or after expiry this releases every remaining reserve to the per-share accumulators), then `resolved = true`, `winning_side = 1|2`. The outcome is a free argument: whoever controls `authority` decides. No timelock, no re-resolution, no void path for standalone markets.

### `claim_winnings(amount: u64)`
- Accounts: `signer` (signer, mut), `market` (`has_one = yes_mint, no_mint, vault, collateral_mint`), mints (mut), `vault` (mut), `user_yes`, `user_no`, `user_collateral` (mut; mint and `owner == signer`), token.
- `resolved` → `MarketNotResolved` 6001; not both balances zero → 6006; `vault ≥ winning balance` → 6015.
- **`amount` is ignored.** Burns the user's entire YES and NO balances, pays the winning balance 1:1, then **closes both `user_yes` and `user_no`** (balances are 0) with rent to the signer (`claim_winnings.rs:63-189`).

### `suggest_l_zero(budget_usdc: u64, sigma_bps: u64)`
- Accounts: `market` (read-only). `budget > 0` → 6013; `!resolved`; `end_ts − now > 0` → 6002.
- Emits the program's **only event**, `LZeroSuggestion` (`sol_log_data`, discriminator `b15330aa5240dd36`): `suggested_l_zero = budget/(φ(0)·√τ)` (the 50/50 formula, not the max-reserve calibration `deposit_liquidity` uses), `estimated_pool_value = budget`, `estimated_daily_lvr = budget·86400/(2τ)`, `warning_high_sigma = sigma_bps > 20000`, `warning_short_duration = τ < 86400`.

---

## 4. Group, commitment-vault and bet-vault instructions (summary)

| instruction | args | who | key checks / effects (source) |
|---|---|---|---|
| `initialize_group_market` | group_id u64, end_ts i64, name, leg_count u8 | authority (signer, payer) | same duration/name rules as markets; `2 ≤ leg_count ≤ 32` (6017) (`group/initialize_group_market.rs`) |
| `attach_leg_to_group` | leg_index u8 | authority of both | group not resolved (6021), market not resolved/attached (6000/6019), same `end_ts` (6025), leg seed within ±1 bps of `10000/N` (6009), Σ seeded ≤ 10,001; sets `market.group` (write-once) |
| `resolve_group` | winning_leg u8 | group authority | after end (6023), all legs attached (6024), Σ seeded in `[10000 − N − 10000 % N, 10001]` |
| `resolve_group_leg` | leg_index u8 | **anyone** | group resolved (6022), leg matches (6020), after `end_ts`; accrue, winning leg → YES, others → NO |
| `cancel_group_market` | – | group authority | after end (6027); `winning_leg = 255`, so every leg resolves NO |
| `initialize_vault` | vault_id, name, commit_duration_secs, market_duration_secs, min_total | anyone (authority) | commit 60 s–7 d (6034), market 300 s–30 d (6035), `min_total > 0` |
| `vault_commit` | side, amount | anyone | `amount ≥ 1 USDC` (6032), before `commit_end_ts` (6030) |
| `launch_vault_market` | market_id | **anyone (payer)** | after commit end, total ≥ min; creates a market with `authority = vault.authority`, price = commit ratio clamped 100–9900 bps, seeds the whole pot |
| `claim_committer` | – | committer | creates the committer's LpPosition with shares = commit |
| `refund_commit` | – | committer | unlaunched and below min (or too late to launch) |
| `initialize_vault_group` / `vault_commit_group` / `launch_vault_group_market` / `launch_vault_group_leg` / `claim_committer_group` / `refund_commit_group` | see Appendix A | | 2–8 legs; each leg ≥ 100 bps share; `claim_committer_group` mints leg YES 1:1 against moved USDC |
| `initialize_bet_vault` | vault_id, name, commit/market durations, min_total, lp_bps, resolver, allowlist, void_grace_secs | authority | `lp_bps ≤ 10000`, allowlist ≤ 8, void grace 300 s–30 d (default 7 d) |
| `bet_commit` | side, amount | allowlisted or anyone | ≥ 1 USDC, before commit end |
| `launch_bet_vault` | market_id | authority or resolver | odds 100–9900 bps (6047); **bet-vault PDA becomes `market.authority`** |
| `resolve_bet_vault` | winning_side | resolver | after `end_ts` |
| `settle_bet_vault` | – | anyone | collects the vault LP's winning claim straight into the pot |
| `claim_bet` | – | committer | winners split the pot pro rata |
| `void_bet_vault` | – | anyone | after `end_ts + void_grace_secs` without resolution: everyone refunded pro rata |
| `refund_bet` | – | committer | when the vault can never launch |

Relevance to Airbag: `launch_vault_market` lets anyone create a market at any unused `market_id`, so market-id squatting needs no special rights. The bet vault is the program's own example of a PDA acting as `market.authority`.

---

## 5. Fees and their routing (`swap.rs`)

- `SWAP_FEE_BPS = 200` (`swap.rs:23`); `fee_of(a) = floor(a · 200 / 10000)` in u128 (`swap.rs:30`). Amounts below 50 base units pay no fee (measured: swaps of 1 and 49 base units succeed).
- **USDC-in** (`UsdcToYes`, `UsdcToNo`): `fee_in = fee_of(amount_in)`, the curve trades `δ = amount_in − fee_in`. The user transfers `δ` to the vault, `dao_cut` to `dao_usdc` and, if `creator_usdc` is present, `creator_cut` to it. The output tokens are minted to the user.
- **USDC-out** (`YesToUsdc`, `NoToUsdc`): the user burns `amount_in` tokens; `fee_out = fee_of(floor(output))`; the vault pays `floor(output) − fee_out` to the user, `dao_cut` to the DAO and `creator_cut` to `creator_usdc`. When `creator_usdc` is absent (signer is the authority), `creator_cut` is added to the user's payout.
- **YES↔NO**: no fee.
- Split: `total = fee_in + fee_out`, `dao_cut = floor(total / 2)`, `creator_cut = total − dao_cut` (the creator gets the odd unit; measured on NoToUsdc: 75,323 DAO / 75,324 creator).
- LPs receive no fee. `redeem_pair`, `claim_winnings`, deposits, withdrawals and residual claims are free.
- When the swapper **is** `market.authority` and passes `creator_usdc = None`, it pays only the DAO's 1 % (measured: 10 USDC in → 9.9 left the account, 0.1 to the DAO).

---

## 6. Math, transcribed from the code

### 6.1 Number format
`I80F48` from `fixed` 1.28.0 for everything; token amounts enter as `I80F48::from_num(u64)` and leave as `to_num::<u64>()` after `max(0)` (floor). The LUT helpers convert to `f64` and back (`lut.rs:4120-4171`); on SBF that is soft-float, on the host it is IEEE f64, and the 109 golden vectors show identical bits.

### 6.2 Primitives (`pm_math.rs`)
- `exp_fixed(x)` (67): `x < −20 → 0`; `x > 20 → MathOverflow`; halve until `|r| ≤ 1` (k ≤ 30), Taylor `Σ_{n≤12} rⁿ/n!` (stop when `|term| < 1e−13`), square k times.
- `sqrt_fixed(x)` (108): Newton from `bits = (x.bits >> 1) + 2⁴⁷`, ≤ 20 iterations, stop at `|Δ| < 1e−13`.
- `ln_fixed(x)` (148): scale into `[0.5, 2]` by powers of 2, `t = (v−1)/(v+1)`, `ln v = 2·Σ_{n=1,3,…,21} tⁿ/n`, plus `k·ln 2`.
- `erf_fixed(x)` (195): Abramowitz–Stegun 7.1.26: `t = 1/(1 + 0.3275911·|x|)`, `erf = 1 − (a1 t + a2 t² + a3 t³ + a4 t⁴ + a5 t⁵)·exp(−x²)`, odd; `a = 0.254829592, −0.284496736, 1.421413741, −1.453152027, 1.061405429`.
- `phi_fixed(z) = 0.398942280401432677 · exp(−z²/2)`, 0 for `|z| > 8`.
- `capital_phi_fixed(z) = ½(1 + erf(z/1.414213562373095048))`, 0 below −8, 1 above 8.
- `capital_phi_inv_fixed(p)` (250): requires `0.0001 ≤ p ≤ 0.9999` (`InvalidPrice`); Acklam rational approximation (central branch for `0.02425 ≤ p ≤ 0.97575`, tails with `q = √(−2 ln p)`), then **two Newton steps** `x ← x − (Φ_erf(x) − p)/φ(x)` (skipped when `φ(x) < 1e−6`).
- `phi_lut`, `cdf_lut` (`lut.rs`): 2,049-point tables of φ and Φ on `z ∈ [−6, 6]`, step `0.005859375`, cubic Hermite interpolation in f64 with slopes `−z·φ·h` (φ) and `φ·h` (Φ). `cdf_lut` returns exactly 0 at `z ≤ −6` and 1 at `z ≥ 6`.

Quotes (section 6.9) must use the same Φ implementation as the program at each place.

### 6.3 Pool functions
- `L_eff = L_0 · sqrt_fixed(T − t)` with `T − t` in whole seconds; `T − t ≤ 0 → InvalidDuration` (`pm_math.rs:334`).
- `reserves_from_price(P, L)` (346): `u = Φ⁻¹(P)`, `x = L·(u·P + φ(u) − u)` (YES), `y = L·(u·P + φ(u))` (NO).
- `price_from_reserves(x, y, L) = Φ_erf((y − x)/L)` (357). Spot for display: `Φ_lut((y − x)/L)` (what `compute_swap_output` returns as `price_new`).
- `xy_from_u_fast(u, L)` (423): `base = u·Φ_lut(u) + φ_lut(u)`; `x = L·(base − u)`, `y = L·base`, with the custom `mul_q48` split multiply.
- `find_x_from_y(y*, L)` (449): bisect `u ∈ [−6, 6]` 6 times on `y(u)` (increasing); if `|u| < 3`, 3 Newton steps `u ← clamp(u − (y(u) − y*)/(L·Φ_lut(u)), −6, 6)`; otherwise 14 more bisections; return `x(u)`.
- `find_y_from_x(x*, L)` (489): mirror image (`x(u)` decreasing), Newton slope `L·(Φ_lut(u) − 1)`.
- Pool value at price P: `V = x·P + y·(1−P) = L·φ(u)`.

### 6.4 Swap curve, each direction (`compute_swap_output`, `pm_math.rs:535`)
With `δ = I80F48(swap_in)` and the accrued reserves `x, y`, `L = L_eff(now)`:

| direction | new reserves | gross output |
|---|---|---|
| UsdcToYes | `y' = y + δ`, `x' = find_x_from_y(y')` | `δ + (x − x')` YES |
| UsdcToNo | `x' = x + δ`, `y' = find_y_from_x(x')` | `δ + (y − y')` NO |
| YesToUsdc | `z = clamp(((y − x) − δ)/L, −5.9, 5.9)`, `(x', y') = xy_from_u_fast(z)` | `y − y'` USDC |
| NoToUsdc | `z = clamp(((y − x) + δ)/L, −5.9, 5.9)`, `(x', y') = xy_from_u_fast(z)` | `x − x'` USDC |
| YesToNo | `x' = x + δ`, `y' = find_y_from_x(x')` | `y − y'` NO |
| NoToYes | `y' = y + δ`, `x' = find_x_from_y(y')` | `x − x'` YES |

USDC-in works as "mint δ pairs, put the unwanted side in the pool, take the wanted side out". `price_new = Φ_lut((y' − x')/L)`. Then (`swap.rs:150-228`): `out = floor(max(output, 0))`, fees as in section 5, and the **solvency guard**:

```
post_ys, post_ns, post_vault = supplies and vault after this trade (per direction)
owed_yes = post_ys + floor(max(x', 0)) + market.unclaimed_excess_yes
owed_no  = post_ns + floor(max(y', 0)) + market.unclaimed_excess_no
require post_vault >= max(owed_yes, owed_no)            // else InsufficientVault 6015
```

Released but unclaimed LP residuals are not part of the obligation.

### 6.5 Deposit, shares and excess (`deposit_liquidity.rs:60-125`, `state.rs:271-298`)
With `A = amount`, `τ = end_ts − now`, after accrue:
- **First deposit** (`total_lp_shares == 0`): `P0 = initial_price_bps/10000` (0 → 0.5); `u = Φ⁻¹(P0)`, `c_y = u·P0 + φ(u)`, `c_x = c_y − u`, `L_0 = A / (max(c_x, c_y)·√τ)`; `(x, y) = reserves_from_price(P0, L_0·√τ)`; `shares = A`; `excess = (floor(max(A − x, 0)), floor(max(A − y, 0)))`. The larger reserve equals A, so the cheap side's reserve is A and the expensive side is mostly owed back to the LP as excess (at P0 = 10 %: x = 1,000, y = 35.6, excess NO = 964.4 per 1,000 USDC; `results.depth_table`).
- **Follow-up**: `P = Φ_erf((y − x)/(L_0·√τ))`; `ΔL_0 = A / (max(c_x(P), c_y(P))·√τ)`; `L_0' = L_0 + ΔL_0`; `(x', y') = reserves_from_price(P, L_0'·√τ)` (recomputed, not added); `new_shares = S·ΔL_0/L_0` (ratio-first on overflow; must be > 0); `excess = floor(max(A − (x' − x), 0))`, `floor(max(A − (y' − y), 0))`.
- **LpPosition**: a new position takes `checkpoint = cum`; an existing one takes the share-weighted average `(cp·S_old + cum·S_new)/(S_old + S_new)`; `shares += new_shares`; `collateral_deposited += A`; the excess is added to both the position and `market.unclaimed_excess_*`.

### 6.6 Accrual, time decay and rescaling (`accrual.rs:57-177`)
`compute_accrual(market, now)`:
1. No-op if `resolved`, `total_lp_shares == 0`, `l_zero == 0`, or `dt = min(now, T) − last_accrual_ts ≤ 0`.
2. If `min(now, T) ≥ T`: release everything: `released = (x, y)`, reserves → 0, `cum += (x/S, y/S)`.
3. Otherwise: `L_old = L_0·√(T − last)`, `L_new = L_0·√(T − now)`, `P = clamp(Φ_erf((y − x)/L_old), 0.0001, 0.9999)`, `(x', y') = reserves_from_price(P, L_new)`, `released = (max(x − x', 0), max(y − y', 0))`, `cum += released/S`, reserves := `(x', y')`, `last_accrual_ts = now`, stats `+= floor(released)`.

Every state-changing instruction except `initialize_market`, `redeem_pair` and `claim_winnings` calls this first. Recomputing the reserves is what makes it expensive (321K–563K CU) and why exact quotes must replay it.

LP pending at any time: `pending = max((cum − checkpoint)·shares, 0)` per side (`accrual.rs:185`), minted as `floor(pending)`.

### 6.7 Withdraw and residual claims (`withdraw_liquidity.rs:83-150`, `claim_lp_residuals.rs:49-95`)
Withdraw, after accrue: `f = burn/S`; YES out = `floor(pending_yes + x·f) + excess_yes`, NO out = `floor(pending_no + y·f) + excess_no`; `x −= x·f`, `y −= y·f`, `S −= burn`, `L_0 ← L_0·(S − burn)/S`; checkpoints := cum; all excess is taken even on a partial withdraw. `claim_lp_residuals`: `floor(pending) + excess` of each side, error 6011 if both zero.

### 6.8 Resolve, claim, redeem
Covered in section 3. Pairs always redeem at 1 USDC; after resolution a winning token redeems at 1 USDC and a losing token at 0.

### 6.9 What a correct fresh quote must do
For a market read at `now`: clone the stored state, run `compute_accrual(now)` (section 6.6), then `compute_swap_output` with `L_eff(now)`, then `floor`, fees and the solvency guard. `harness/src/vendored/ix_math.rs::swap_guarded` does exactly this and matched every on-chain result. Approximations:
- stored reserves + current `L_eff`: wrong by +18 % to +131 % after 6 h (`results.stale_quote_demo`);
- PR #7 (`marketState` in `packages/sdk/src/math.ts` on the PR branch): reserves × `L_eff(now)/L_eff(last)`, then a float curve. Within 0.0003 % in the demo; good enough for UI and guard bands, not for exact `min_output`.

---

## 7. What happens to LP value at and after `end_ts`

- Before `end_ts`, `L_eff` shrinks as `√(T − t)`; each accrual moves the shrinkage out of the reserves into `cum_*_per_share`, so LP value moves from the pool into claimable residual YES+NO. Depth falls with it: at the final lock (T − 5 min of a 52 h window) the pool has `√(300/187,200) ≈ 4 %` of its initial `L_eff`.
- At `end_ts`, swaps and deposits fail (`MarketExpired` 6002, measured). The first accrual at or after `end_ts` releases **all** remaining reserves to the accumulators.
- Between `end_ts` and resolution, `withdraw_liquidity` still works and returns everything as YES+NO (residuals + excess), closing the position (measured: `results.expiry_and_settlement.withdraw_all_after_end_before_resolve`, 28,232 CU).
- After `resolve_market`, `withdraw_liquidity` fails (6000); the LP uses `claim_lp_residuals` (works post-resolution, measured) and then `claim_winnings` for the winning side and `redeem_pair` for pairs.
- Nothing ever converts residuals to USDC automatically. If the authority never resolves, only matched pairs can leave through `redeem_pair`; unmatched tokens stay locked.
- At the end of the lifecycle run, the vault kept 5 base units of rounding dust with zero YES/NO supply outstanding; the Market account and its rent remain forever.

---

## 8. Constraint summary

| constraint | value | source / evidence |
|---|---|---|
| min duration | `end_ts > now + 300` (strict). 300 fails, 301 passes in LiteSVM. Use ≥ 330 s on a real cluster because the client's view of `Clock::unix_timestamp` drifts. | `initialize_market.rs:118`; `results.edge_constraints` |
| max duration | `end_ts ≤ now + 1,576,800,000` (50 × 365 days) | `initialize_market.rs:112,122` |
| seed price | 0 (legacy 50 %) or 100–9,900 bps; 99 and 9,901 fail with 6009 | `initialize_market.rs:113-133`; measured |
| market_id | global u64 PDA seed; reuse fails in the System Program, whoever the second creator is | measured |
| name | 1–64 bytes (6016); metadata names truncated to 32 bytes | |
| min deposit | 1,000 base units (6013) | `deposit_liquidity.rs:55` |
| price domain | `Φ⁻¹` inputs clamped/required in [0.0001, 0.9999]; sell-side z clamped to ±5.9; solver z in [−6, 6] | `pm_math.rs` |
| swap after expiry | 6002 | measured |
| resolve before expiry | 6003 | measured |
| resolve by non-authority | 6008 | measured |

---

## 9. Calling the pm-AMM from another program (CPI)

- **Signers.** Every user-side role is a plain Anchor `Signer`: `authority` in `initialize_market` (also writable and the payer of all `init` accounts and of both Metaplex CPIs), `signer` in deposit/withdraw/swap/claim/redeem (writable except in `claim_lp_residuals`), `signer` in `resolve_market` (read-only). There is no on-curve, owner or "is a wallet" check anywhere, so a PDA signing through `invoke_signed` works for every role. Measured with an off-curve PDA as signer (verification disabled): init, deposit as LP, swap as authority with `creator_usdc = None`, a user swap paying the creator fee into the PDA's USDC ATA, resolve, residual claim and claim_winnings all succeed (`results.pda_signer_simulation`). Devnet precedent: `grad_resolver` `73G7X9FKEgTtNQMBWGsCGZfHHBpvVxsJ9kqvV6mvubJH` with a System-owned PDA authority (research `results.json`, not re-verified here).
- **Rent payer.** A PDA that pays rent must be System-owned with no data and hold the lamports: about 0.0411 SOL for init + first deposit (0.0392 SOL permanent).
- **Token accounts** must be owned by the signing PDA (`owner == signer.key()` on every user token account). For a user-signed swap, the user's own USDC, YES and NO accounts are required; a program cannot redirect the output to an escrow inside the swap.
- **No return data and no events from swap/resolve.** To learn a swap's output inside a CPI caller, reload the destination token account and diff the balance, or read the Market account after the CPI.
- **No remaining accounts** are read by any instruction; account lists are fixed (Appendix A).
- **Optional account** `creator_usdc`: pass the pm-AMM program id in that slot to mean None (Anchor convention; measured).
- **CPI depth.** `initialize_market` calls Metaplex, which calls the System Program. From our program: ours (1) → pm-AMM (2) → Metaplex (3) → System (4). The runtime limit is a stack of 5 (`MAX_INSTRUCTION_STACK_DEPTH = 5`, `solana-program-runtime 4.2.2 execution_budget.rs:8`; the SIMD-0268 value of 9 is gated by `raise_cpi_nesting_limit_to_8`, which is not active on mainnet). One extra wrapper layer (vault → rungs → pm-AMM) uses all 5 levels.
- **Compute.** The caller pays the pm-AMM's CU plus its own; the 1.4M transaction cap is the binding limit (section 10).
- **Duplicate accounts.** Anchor 1.0 rejects the same writable account in two mutable slots (2040), e.g. `creator_usdc == user_collateral`.

---

## 10. Measured in LiteSVM

Environment: LiteSVM 0.16.0 with its mainnet feature set (agave 4.2.2 crates), deployed `pm_amm.so` at its real id, mainnet ELFs for Token (p-token), ATA and Metaplex, clock `T0 = 1,795,046,400` (2026-11-19T00:00:00Z). litesvm 0.17/0.18 could not be used: they require agave ≥ 4.3, whose crates declare `rust-version` 1.97.1/1.98.1, above the local Rust 1.96 (the harness pins `rust-version = "1.96"` with the MSRV-aware resolver 3). **The program loaded and ran with no syscall or feature mismatch.**

#### CU per instruction (LiteSVM, deployed bytecode)

`pm-AMM ix CU` is read from the `Program GV1FMG… consumed N` log at invoke depth 1 (includes its CPIs); `tx CU` adds the SetComputeUnitLimit instruction (150 CU). An instruction pays the accrual (321K–563K) when it is the first state change on that market in a new clock second; that is why the first swap at T0+60 s costs 670K and the next ones ~190K.

| operation | pm-AMM ix CU | tx CU | note |
|---|---|---|---|
| initialize_market + deposit_liquidity(first) in one tx | 122,785, 731,300 | 854,235 | pm_amm_ix_cu = [initialize_market, deposit_liquidity]; init CPIs Metaplex x2 |
| suggest_l_zero | 61,922 | 62,072 | view-only; emits LZeroSuggestion via sol_log_data |
| deposit_liquidity (follow-up) | 1,329,024 | 1,329,174 | keeps price; shares ∝ L_0 increment |
| ATA CreateIdempotent x2 (YES+NO) | - | 38,984 | tx_cu covers both ATA creations; payer funds 2 x 2,039,280 lamports |
| swap UsdcToYes | 670,437 | 670,587 | creator_usdc present |
| swap UsdcToNo | 192,123 | 192,273 | creator_usdc present |
| swap YesToNo | 188,500 | 188,650 | creator_usdc present |
| swap NoToYes | 188,850 | 189,000 | creator_usdc present |
| swap YesToUsdc | 98,020 | 98,170 | creator_usdc present |
| swap NoToUsdc | 97,880 | 98,030 | creator_usdc present |
| swap UsdcToYes (authority, creator_usdc=None) | 189,180 | 189,330 | authority keeps its 1% creator cut |
| accrue (permissionless) | 451,842 | 451,992 | 6h of decay |
| synthetic mint_pair = deposit + withdraw(all) in one tx | 795,380, 23,735 | 819,265 | per-ix CUs listed in order |
| redeem_pair (pre-resolution) | 17,417 | 17,567 | no accrual, no fee |
| synthetic mint_pair with 1 h of pending accrual (simulated) | 1,241,750, 23,735 | 1,265,635 | deposit pays the accrual; per-ix CUs in order |
| deposit_liquidity (follow-up) with 1 h of pending accrual (simulated) | 1,241,750 | 1,241,900 |  |
| withdraw_liquidity (partial) | 471,246 | 471,396 | auto-claims residuals + excess; mints YES+NO |
| claim_lp_residuals (pre-resolution) | 465,764 | 465,914 |  |
| swap UsdcToYes at T-300s | 604,474 | 604,624 | final-lock time |
| withdraw_liquidity (all, at end_ts, before resolve) | 28,232 | 28,382 | closes LpPosition, rent to signer |
| resolve_market | 4,417 | 4,567 | authority-only; final accrual |
| claim_lp_residuals (post-resolution) | 18,275 | 18,425 |  |
| claim_winnings | 21,799 | 21,949 | burns both sides, pays winning side 1:1, closes empty ATAs |
| redeem_pair (post-resolution) | 17,416 | 17,566 |  |
| deposit_liquidity (first) @ 100 bps | 882,449 | 882,599 |  |
| accrue after 1 h @ 100 bps (simulated) | 562,998 | 563,148 |  |
| deposit_liquidity (first) @ 200 bps | 881,090 | 881,240 |  |
| accrue after 1 h @ 200 bps (simulated) | 562,204 | 562,354 |  |
| deposit_liquidity (first) @ 500 bps | 759,614 | 759,764 |  |
| accrue after 1 h @ 500 bps (simulated) | 497,013 | 497,163 |  |
| deposit_liquidity (first) @ 1000 bps | 729,800 | 729,950 |  |
| accrue after 1 h @ 1000 bps (simulated) | 482,805 | 482,955 |  |
| deposit_liquidity (first) @ 2000 bps | 725,723 | 725,873 |  |
| accrue after 1 h @ 2000 bps (simulated) | 480,263 | 480,413 |  |
| deposit_liquidity (first) @ 3500 bps | 637,082 | 637,232 |  |
| accrue after 1 h @ 3500 bps (simulated) | 423,451 | 423,601 |  |
| deposit_liquidity (first) @ 5000 bps | 464,730 | 464,880 |  |
| accrue after 1 h @ 5000 bps (simulated) | 321,453 | 321,603 |  |

#### Lifecycle swaps (market seeded 1,000 USDC at 1,000 bps + 200 USDC follow-up, 52 h window, trades at T0+60 s)

| direction | amount in | pm-AMM CU | spot before → after | YES/NO reserves before → after | user Δ (USDC / YES / NO) | DAO Δ | creator Δ | vault Δ |
|---|---|---|---|---|---|---|---|---|
| UsdcToYes | 100 | 670,437 | 0.1000 → 0.2585 | 1,199.92/42.75 → 725.82/140.74 | -100.000000 / +572.005543 / +0.000000 | +1.000000 | +1.000000 | +98.000000 |
| UsdcToNo | 50 | 192,123 | 0.2585 → 0.2357 | 725.82/140.74 → 774.82/124.67 | -50.000000 / +0.000000 / +65.074634 | +0.500000 | +0.500000 | +49.000000 |
| YesToNo | 20 | 188,500 | 0.2357 → 0.2270 | 774.82/124.67 → 794.82/118.65 | +0.000000 / -20.000000 / +6.018992 | +0.000000 | +0.000000 | +0.000000 |
| NoToYes | 20 | 188,850 | 0.2270 → 0.2556 | 794.82/118.65 → 731.87/138.65 | +0.000000 / +62.948246 / -20.000000 | +0.000000 | +0.000000 | +0.000000 |
| YesToUsdc | 30 | 98,020 | 0.2556 → 0.2450 | 731.87/138.65 → 754.36/131.14 | +7.358156 / -30.000000 / +0.000000 | +0.075083 | +0.075083 | -7.508322 |
| NoToUsdc | 10 | 97,880 | 0.2450 → 0.2485 | 754.36/131.14 → 746.83/133.61 | +7.381750 / +0.000000 / -10.000000 | +0.075323 | +0.075324 | -7.532397 |
| UsdcToYes (signer = market.authority, creator_usdc None; the "creator Δ" column is the same account as the user's USDC) | 10 | 189,180 | n/a | n/a | -9.900000 / +38.385028 / +0.000000 | +0.100000 | -9.900000 | +9.800000 |

#### Edge constraints

| case | result |
|---|---|
| claim_lp_residuals_immediately_after_deposit (50/50: excess 0) | fails: NoResidualsToClaim (6011) |
| claim_winnings_before_resolution | fails: MarketNotResolved (6001) |
| deposit_100_usdc | OK |
| deposit_999_base_units (< MIN_DEPOSIT 1000) | fails: InvalidBudget (6013) |
| duplicate_market_id: first create | OK |
| duplicate_market_id: other authority | fails: System Program `Allocate: account ... already in use` (InstructionError Custom(0)) |
| duplicate_market_id: second create (same id) | fails: System Program `Allocate: account ... already in use` (InstructionError Custom(0)) |
| duration_300s (end_ts = now+300) | fails: InvalidDuration (6012) |
| duration_301s (end_ts = now+301) | OK |
| duration_330s | OK |
| duration_50y_plus_1s | fails: InvalidDuration (6012) |
| initial_price_bps_0 (legacy 50/50) | OK |
| initial_price_bps_0_stored | 0 |
| initial_price_bps_100 | OK |
| initial_price_bps_99 | fails: InvalidPrice (6009) |
| initial_price_bps_9900 | OK |
| initial_price_bps_9901 | fails: InvalidPrice (6009) |
| name_65_bytes | fails: InvalidName (6016) |
| name_empty | fails: InvalidName (6016) |
| redeem_pair_without_both_sides | fails: InsufficientBalance (6006) |
| resolve_before_end_ts | fails: MarketNotExpired (6003) |
| swap_amount_in_0 | fails: InvalidBudget (6013) |
| swap_amount_in_1_base_unit | OK |
| swap_amount_in_49_base_units (fee floor = 0) | OK |
| swap_before_any_deposit | fails: InsufficientLiquidity (6004) |
| swap_buy_50_usdc_of_yes_on_100_usdc_pool | OK |
| swap_by_authority_with_creator_usdc_eq_user_collateral | fails: ConstraintDuplicateMutableAccount (2040) |
| swap_creator_usdc_None_by_non_authority | fails: Unauthorized (6008) |
| swap_creator_usdc_owned_by_non_authority | fails: ConstraintDuplicateMutableAccount (2040) |
| swap_creator_usdc_separate_account_not_owned_by_authority | fails: Unauthorized (6008) |
| swap_dao_usdc_not_owned_by_PROTOCOL_DAO | fails: Unauthorized (6008) |
| swap_min_output_too_high | fails: SlippageExceeded (6007) |
| withdraw_more_than_owned | fails: InsufficientLiquidity (6004) |
| withdraw_without_lp_position | fails: AccountNotInitialized (3012) |

#### Expiry and settlement

- swap_at_end_ts: MarketExpired (6002)
- deposit_at_end_ts: MarketExpired (6002)
- resolve_by_non_authority: Unauthorized (6008)
- withdraw_after_resolve: MarketAlreadyResolved (6000)
- re_resolve: MarketAlreadyResolved (6000)
- withdraw_all_after_end_before_resolve: ok, YES +314.701881, NO +81.254653, LpPosition closed = True, CU [28232]
- claim_lp_residuals_post_resolution: YES +115.797471, NO +220.905305, CU [18275]
- claim_winnings (YES won): trader held 623.238691 YES + 41.093626 NO → paid 623.238691 USDC; YES ATA closed = True, NO ATA closed = True; CU [21799]
- redeem_pair_post_resolution: 115.797471 pairs, ok=True, CU [17416]
- after everyone settled: vault dust left = 5 base units, YES supply 0, NO supply 0, DAO fees collected 1.950406 USDC, Market account still holds 3,974,160 lamports (no close instruction)

#### Depth vs seed price (1,000 USDC first deposit, 52 h window; buys simulated at seed time)

| seed | YES reserve | NO reserve | pool value V | V / deposit | LP excess NO | $10 buy: avg vs spot | $100 buy: avg vs spot, spot after | accrue CU (1 h later) |
|---|---|---|---|---|---|---|---|---|
| 100 bps | 1,000.00 | 1.45 | 11.44 | 0.0114 | 998.55 | +199.5% | +1107.1%, 0.3459 | 562,998 |
| 200 bps | 1,000.00 | 3.56 | 23.49 | 0.0235 | 996.44 | +95.7% | +548.0%, 0.3215 | 562,204 |
| 500 bps | 1,000.00 | 12.54 | 61.92 | 0.0619 | 987.46 | +32.4% | +203.0%, 0.2927 | 497,013 |
| 1000 bps | 1,000.00 | 35.63 | 132.06 | 0.1321 | 964.37 | +13.1% | +86.3%, 0.2850 | 482,805 |
| 2000 bps | 1,000.00 | 117.11 | 293.69 | 0.2937 | 882.89 | +5.3% | +30.6%, 0.3168 | 480,263 |
| 3500 bps | 1,000.00 | 379.37 | 596.59 | 0.5966 | 620.63 | +3.0% | +10.8%, 0.4109 | 423,451 |
| 5000 bps | 1,000.00 | 1,000.00 | 1,000.00 | 1.0000 | 0.00 | +2.4% | +5.1%, 0.5302 | 321,453 |

#### Seed sizing (host math, bit-exact with the program): cost of buying 2X YES 60 s after seeding

| seed | deposit D (USDC) | V / D | X = $50 | X = $100 | X = $250 |
|---|---|---|---|---|---|
| 200 bps | 250 | 0.023 | $5.63 (+181.4%) | $27.41 (+585.3%) | $256.01 (+2460.1%) |
| 200 bps | 1,000 | 0.023 | $2.63 (+31.4%) | $6.79 (+69.8%) | $35.83 (+258.3%) |
| 200 bps | 2,500 | 0.023 | $2.26 (+12.8%) | $4.99 (+24.9%) | $16.98 (+69.8%) |
| 200 bps | 10,000 | 0.023 | $2.09 (+4.6%) | $4.29 (+7.3%) | $11.57 (+15.7%) |
| 200 bps | 25,000 | 0.023 | $2.06 (+3.0%) | $4.16 (+4.1%) | $10.73 (+7.3%) |
| 200 bps | 100,000 | 0.023 | $2.04 (+2.0%) | $4.10 (+2.4%) | $10.33 (+3.3%) |
| 500 bps | 250 | 0.062 | $10.09 (+101.8%) | $36.95 (+269.5%) | $258.03 (+932.1%) |
| 500 bps | 1,000 | 0.062 | $6.06 (+21.2%) | $14.40 (+44.0%) | $59.30 (+137.2%) |
| 500 bps | 2,500 | 0.062 | $5.47 (+9.3%) | $11.71 (+17.1%) | $36.01 (+44.0%) |
| 500 bps | 10,000 | 0.062 | $5.19 (+3.8%) | $10.56 (+5.6%) | $27.80 (+11.2%) |
| 500 bps | 25,000 | 0.062 | $5.14 (+2.7%) | $10.35 (+3.5%) | $26.40 (+5.6%) |
| 500 bps | 100,000 | 0.062 | $5.11 (+2.2%) | $10.24 (+2.4%) | $25.73 (+2.9%) |
| 1000 bps | 250 | 0.132 | $16.09 (+60.9%) | $48.35 (+141.8%) | $262.55 (+425.1%) |
| 1000 bps | 1,000 | 0.132 | $11.46 (+14.6%) | $25.72 (+28.6%) | $89.61 (+79.2%) |
| 1000 bps | 2,500 | 0.132 | $10.69 (+6.9%) | $22.40 (+12.0%) | $64.31 (+28.6%) |
| 1000 bps | 10,000 | 0.132 | $10.32 (+3.2%) | $20.89 (+4.5%) | $54.08 (+8.2%) |
| 1000 bps | 25,000 | 0.132 | $10.25 (+2.5%) | $20.60 (+3.0%) | $52.23 (+4.5%) |
| 1000 bps | 100,000 | 0.132 | $10.22 (+2.2%) | $20.46 (+2.3%) | $51.33 (+2.7%) |
| 2000 bps | 250 | 0.294 | $26.41 (+32.0%) | $66.65 (+66.6%) | $274.80 (+174.8%) |
| 2000 bps | 1,000 | 0.294 | $21.81 (+9.0%) | $46.55 (+16.4%) | $140.33 (+40.3%) |
| 2000 bps | 2,500 | 0.294 | $20.96 (+4.8%) | $43.04 (+7.6%) | $116.37 (+16.4%) |
| 2000 bps | 10,000 | 0.294 | $20.54 (+2.7%) | $41.36 (+3.4%) | $105.49 (+5.5%) |
| 2000 bps | 25,000 | 0.294 | $20.46 (+2.3%) | $41.03 (+2.6%) | $103.41 (+3.4%) |
| 2000 bps | 100,000 | 0.294 | $20.42 (+2.1%) | $40.87 (+2.2%) | $102.38 (+2.4%) |
| 3500 bps | 250 | 0.597 | $40.54 (+15.8%) | $91.04 (+30.1%) | $299.79 (+71.3%) |
| 3500 bps | 1,000 | 0.597 | $36.90 (+5.4%) | $76.19 (+8.8%) | $208.86 (+19.4%) |
| 3500 bps | 2,500 | 0.597 | $36.19 (+3.4%) | $73.32 (+4.7%) | $190.48 (+8.8%) |
| 3500 bps | 10,000 | 0.597 | $35.83 (+2.4%) | $71.90 (+2.7%) | $181.52 (+3.7%) |
| 3500 bps | 25,000 | 0.597 | $35.76 (+2.2%) | $71.62 (+2.3%) | $179.75 (+2.7%) |
| 3500 bps | 100,000 | 0.597 | $35.73 (+2.1%) | $71.48 (+2.1%) | $178.87 (+2.2%) |

#### Stale-quote demo (5.98 h since last accrual; L_eff 902.87 → 849.32)

| direction | amount | naive (stored reserves + current L_eff) | PR #7 linear rescale | exact (accrue first, = on-chain) | naive error | PR #7 error |
|---|---|---|---|---|---|---|
| UsdcToYes | 100 | 358.032904 | 302.372321 | 302.372402 | +18.41% | -0.00003% |
| YesToUsdc | 50 | 29.225153 | 12.635108 | 12.635140 | +131.30% | -0.00025% |
| NoToYes | 20 | 115.166692 | 52.385916 | 52.386026 | +119.84% | -0.00021% |

USDC-out rows compare gross curve output before the 2 % fee; the on-chain net receipt for 50 YES→USDC was 12.382438 USDC.

#### Synthetic mint_pair

- deposit 2,000 USDC + withdraw all new shares in one tx → YES 1,999.999999, NO 1,999.999999; rounding loss 1 base unit(s); DAO fee 0, creator fee 0; spot price 0.2621693852 → 0.2621693852; LpPosition closed in the same tx = True; CU [795380, 23735] (tx 819,265).

#### PDA as authority / LP / swapper (signature verification disabled)

- claim_lp_residuals_by_pda: ok=True, CU [18397]
- claim_winnings_by_pda: ok=True, CU [21818]
- deposit_liquidity_by_pda_lp: ok=True, CU [712318]
- initialize_market_with_pda_authority: ok=True, CU [117347]
- resolve_market_by_pda: ok=True, CU [8927]
- swap_by_pda_as_authority_creator_usdc_None: ok=True, CU [179766]
- user_signed_swap_creator_fee_to_pda_ata: ok=True, CU [183482], creator fee received 500000
- PDA J1mUD8yDT2vQp6dNnPtqzsXAYAXYHjBfdZhu1AGLCBv3 is_on_curve=False; market.authority == pda: True

#### First-deposit gap experiment (host model predicts 180/180 on-chain outcomes)

| gap init→first deposit | seed | swap 30 s after deposit | 300 s after | 3,600 s after |
|---|---|---|---|---|
| 0 s | 500 bps | OK | OK | OK |
| 0 s | 1000 bps | OK | OK | OK |
| 0 s | 2500 bps | OK | OK | OK |
| 0 s | 3500 bps | OK | OK | OK |
| 0 s | 5000 bps | OK | OK | OK |
| 1 s | 500 bps | OK | OK | OK |
| 1 s | 1000 bps | OK | OK | OK |
| 1 s | 2500 bps | OK | OK | OK |
| 1 s | 3500 bps | OK | OK | OK |
| 1 s | 5000 bps | OK | OK | OK |
| 30 s | 500 bps | 6015 (short 2950) | OK | OK |
| 30 s | 1000 bps | 6015 (short 4872) | OK | OK |
| 30 s | 2500 bps | 6015 (short 1890) | OK | OK |
| 30 s | 3500 bps | OK | OK | OK |
| 30 s | 5000 bps | OK | OK | OK |
| 300 s | 500 bps | 6015 (short 38620) | 6015 (short 29527) | OK |
| 300 s | 1000 bps | 6015 (short 74508) | 6015 (short 48708) | OK |
| 300 s | 2500 bps | 6015 (short 149618) | 6015 (short 18638) | OK |
| 300 s | 3500 bps | 6015 (short 143689) | OK | OK |
| 300 s | 5000 bps | OK | OK | OK |

#### Quote grid

90 simulated swaps (6 directions × sizes [1000, 1000000, 10000000, 100000000, 400000000] base units × t−T0 ∈ [21600, 32400, 186600] s): host math bit-exact on 90/90; pm-AMM CU range 97,893–701,356.

Golden vectors: 109, host bit-exact: 109.

---

## 11. Golden vectors and the bit-exact host math

- `golden.json`: 109 vectors; each has the clock (`unix_timestamp`, slot), the instruction args, the pre-state (Market and LpPosition with every integer as a decimal string and every fixed-point field as raw I80F48 bits), the on-chain post-state, the token deltas (user USDC/YES/NO, vault, DAO, creator, both supplies), CU, the host prediction and `host_math_bit_exact`. Failures record the error code and the host's predicted code.
- Coverage: init + first deposit, follow-up deposit, 7 committed swaps (all 6 directions plus the authority path), a late swap, accrue, synthetic mint, redeem_pair, partial and full withdraw, residual claims before and after resolution, resolve, claim_winnings, and 90 simulated quotes (6 directions × 5 sizes from 0.001 to 400 USDC × 3 clock times, including the stale-to-fresh rescaling at +6 h and +9 h).
- `harness/src/vendored/`: `pm_math.rs`, `lut.rs`, `accrual.rs` copied from `d5b407b` (MIT, attribution in the file headers) with mechanical edits only (anchor imports replaced by a local error type, `#[cfg(test)]` removed); `market.rs` mirrors the account fields; `ix_math.rs` re-implements each handler's arithmetic in source order, including the swap solvency guard. It needs `fixed = "=1.28.0"`. **109/109 vectors and 180/180 gap-experiment outcomes are reproduced exactly**, so this code is a ready base for `crates/airbag_guard`'s quote module.

---

## 12. Reproduce

```bash
# dump (read-only JSON-RPC; writes provenance and the ELFs)
python3 -I spikes/pm-amm/tools/fetch_chain.py <out_dir>          # program, ProgramData, legacy IDL check
python3 -I spikes/pm-amm/tools/dump_deps.py spikes/pm-amm/deps   # Token, ATA, Metaplex ELFs + DAO ATA check
python3 -I spikes/pm-amm/tools/pmp_decode.py <out_dir> idls/pm_amm.json

# harness (host only; no Solana CLI needed)
cd spikes/pm-amm/harness
cargo run --bin spike    # regenerates ../golden.json and ../harness_results.json, exits 2 on any host-math mismatch
cargo test               # 9 tests: hashes, IDL vs bytecode, layout, bit-exactness, golden reproducibility, edge errors, lifecycle
```

The `tools/` scripts import `requests` from the user site-packages and use the public mainnet RPC with backoff. The harness needs Rust ≥ 1.96 and downloads ~360 crates on the first build; `Cargo.lock` pins litesvm 0.16.0 / agave 4.2.2 / `fixed` 1.28.0.

---

## Appendix A: every instruction (generated from `idls/pm_amm.json`)

Flags: `mut` writable, `signer`, `optional` (pass the program id for None). PDA seeds list constants as strings, `arg:` instruction arguments and account names for their keys; `vault_id`/`group_id`/`market_id` seeds are u64 little-endian.

#### `accrue`  disc `174c8095e5f748e4`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | market | mut |  |

#### `attach_leg_to_group`  disc `1c996f7f596ea4fd`
Args (Borsh, in order): `leg_index: u8`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | signer |  |
| 1 | group_market | mut |  |
| 2 | market | mut |  |

#### `bet_commit`  disc `ebac3f55e10d942a`
Args (Borsh, in order): `side: Side, amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, bet_vault.collateral_mint (BetVault)] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 3 | user_collateral | mut |  |
| 4 | position | mut | ["bet_position", bet_vault, signer] |
| 5 | system_program | - | `11111111111111111111111111111111` |
| 6 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `cancel_group_market`  disc `a5ed8cbd1d78cb83`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | signer |  |
| 1 | group_market | mut |  |

#### `claim_bet`  disc `3c3db9d7b477ae7e`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, bet_vault.collateral_mint (BetVault)] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 3 | user_collateral | mut |  |
| 4 | position | mut | ["bet_position", bet_vault, signer] |
| 5 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `claim_committer`  disc `4532058264236b44`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | vault | - | ["vault", vault.vault_id (CommitmentVault)] |
| 2 | market | - |  |
| 3 | commit_position | mut | ["commit", vault, signer] |
| 4 | lp_position | mut | ["lp", market, signer] |
| 5 | system_program | - | `11111111111111111111111111111111` |

#### `claim_committer_group`  disc `a7eb58267f91fdc6`
Args (Borsh, in order): `leg_index: u8`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | vault | - | ["vault_group", vault.vault_id (CommitmentVaultGroup)] |
| 2 | vault_collateral | mut | ["vault_group_collateral", vault] |
| 3 | collateral_mint | - |  |
| 4 | group_market | - | ["group", group_market.group_id (GroupMarket)] |
| 5 | market | mut |  |
| 6 | market_vault | mut |  |
| 7 | yes_mint | mut |  |
| 8 | user_yes | mut | [signer, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, yes_mint] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 9 | commit_position | mut | ["commit_group", vault, signer] |
| 10 | associated_token_program | - | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` |
| 11 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 12 | system_program | - | `11111111111111111111111111111111` |

#### `claim_lp_residuals`  disc `f589c5e6cc5db71c`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | market | mut |  |
| 2 | yes_mint | mut |  |
| 3 | no_mint | mut |  |
| 4 | lp_position | mut | ["lp", market, signer] |
| 5 | user_yes | mut |  |
| 6 | user_no | mut |  |
| 7 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `claim_winnings`  disc `a1d7183b0eecf2dd`
Args (Borsh, in order): `amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | market | - |  |
| 2 | collateral_mint | - |  |
| 3 | yes_mint | mut |  |
| 4 | no_mint | mut |  |
| 5 | vault | mut |  |
| 6 | user_yes | mut |  |
| 7 | user_no | mut |  |
| 8 | user_collateral | mut |  |
| 9 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `deposit_liquidity`  disc `f5633b199747e9f9`
Args (Borsh, in order): `amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | market | mut |  |
| 2 | collateral_mint | - |  |
| 3 | vault | mut |  |
| 4 | user_collateral | mut |  |
| 5 | lp_position | mut | ["lp", market, signer] |
| 6 | system_program | - | `11111111111111111111111111111111` |
| 7 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `initialize_bet_vault`  disc `32ef8537c5b10dce`
Args (Borsh, in order): `vault_id: u64, name: string, commit_duration_secs: i64, market_duration_secs: i64, min_total: u64, lp_bps: u16, resolver: pubkey, allowlist: Vec<pubkey>, void_grace_secs: i64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | mut signer |  |
| 1 | bet_vault | mut | ["bet_vault", arg:vault_id] |
| 2 | collateral_mint | - |  |
| 3 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, collateral_mint] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 4 | system_program | - | `11111111111111111111111111111111` |
| 5 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 6 | associated_token_program | - | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` |

#### `initialize_group_market`  disc `759e8cb824bbf4d7`
Args (Borsh, in order): `group_id: u64, end_ts: i64, name: string, leg_count: u8`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | mut signer |  |
| 1 | group_market | mut | ["group", arg:group_id] |
| 2 | system_program | - | `11111111111111111111111111111111` |

#### `initialize_market`  disc `2323bdc19b30aacb`
Args (Borsh, in order): `market_id: u64, end_ts: i64, name: string, initial_price_bps: u16`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | mut signer |  |
| 1 | market | mut | ["market", arg:market_id] |
| 2 | collateral_mint | - |  |
| 3 | yes_mint | mut | ["yes_mint", market] |
| 4 | no_mint | mut | ["no_mint", market] |
| 5 | vault | mut | ["vault", market] |
| 6 | yes_metadata | mut |  |
| 7 | no_metadata | mut |  |
| 8 | token_metadata_program | - | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` |
| 9 | system_program | - | `11111111111111111111111111111111` |
| 10 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 11 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `initialize_vault`  disc `30bfa32c47813fa4`
Args (Borsh, in order): `vault_id: u64, name: string, commit_duration_secs: i64, market_duration_secs: i64, min_total: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | mut signer |  |
| 1 | vault | mut | ["vault", arg:vault_id] |
| 2 | collateral_mint | - |  |
| 3 | vault_collateral | mut | ["vault_collateral", vault] |
| 4 | system_program | - | `11111111111111111111111111111111` |
| 5 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 6 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `initialize_vault_group`  disc `c1f147d386a60941`
Args (Borsh, in order): `vault_id: u64, name: string, leg_names: Vec<string>, commit_duration_secs: i64, market_duration_secs: i64, min_total: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | mut signer |  |
| 1 | vault | mut | ["vault_group", arg:vault_id] |
| 2 | collateral_mint | - |  |
| 3 | vault_collateral | mut | ["vault_group_collateral", vault] |
| 4 | system_program | - | `11111111111111111111111111111111` |
| 5 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 6 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `launch_bet_vault`  disc `3944f7a316a53cc8`
Args (Borsh, in order): `market_id: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | payer | mut signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | market | mut | ["market", arg:market_id] |
| 3 | collateral_mint | - |  |
| 4 | yes_mint | mut | ["yes_mint", market] |
| 5 | no_mint | mut | ["no_mint", market] |
| 6 | market_vault | mut | ["vault", market] |
| 7 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, collateral_mint] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 8 | vault_lp_position | mut | ["lp", market, bet_vault] |
| 9 | yes_metadata | mut |  |
| 10 | no_metadata | mut |  |
| 11 | token_metadata_program | - | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` |
| 12 | system_program | - | `11111111111111111111111111111111` |
| 13 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 14 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `launch_vault_group_leg`  disc `16b1a0ea920e8a16`
Args (Borsh, in order): `leg_index: u8, market_id: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | payer | mut signer |  |
| 1 | vault | mut | ["vault_group", vault.vault_id (CommitmentVaultGroup)] |
| 2 | group_market | mut | ["group", group_market.group_id (GroupMarket)] |
| 3 | market | mut | ["market", arg:market_id] |
| 4 | collateral_mint | - |  |
| 5 | yes_mint | mut | ["yes_mint", market] |
| 6 | no_mint | mut | ["no_mint", market] |
| 7 | market_vault | mut | ["vault", market] |
| 8 | yes_metadata | mut |  |
| 9 | no_metadata | mut |  |
| 10 | token_metadata_program | - | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` |
| 11 | system_program | - | `11111111111111111111111111111111` |
| 12 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 13 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `launch_vault_group_market`  disc `30875192715b7694`
Args (Borsh, in order): `group_id: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | payer | mut signer |  |
| 1 | vault | mut | ["vault_group", vault.vault_id (CommitmentVaultGroup)] |
| 2 | group_market | mut | ["group", arg:group_id] |
| 3 | system_program | - | `11111111111111111111111111111111` |

#### `launch_vault_market`  disc `019cedaca8205cde`
Args (Borsh, in order): `market_id: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | payer | mut signer |  |
| 1 | vault | mut | ["vault", vault.vault_id (CommitmentVault)] |
| 2 | market | mut | ["market", arg:market_id] |
| 3 | collateral_mint | - |  |
| 4 | yes_mint | mut | ["yes_mint", market] |
| 5 | no_mint | mut | ["no_mint", market] |
| 6 | market_vault | mut | ["vault", market] |
| 7 | vault_collateral | mut | ["vault_collateral", vault] |
| 8 | yes_metadata | mut |  |
| 9 | no_metadata | mut |  |
| 10 | token_metadata_program | - | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` |
| 11 | system_program | - | `11111111111111111111111111111111` |
| 12 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 13 | rent | - | `SysvarRent111111111111111111111111111111111` |

#### `redeem_pair`  disc `9d667dc01f30a572`
Args (Borsh, in order): `amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | market | - |  |
| 2 | collateral_mint | - |  |
| 3 | yes_mint | mut |  |
| 4 | no_mint | mut |  |
| 5 | vault | mut |  |
| 6 | user_yes | mut |  |
| 7 | user_no | mut |  |
| 8 | user_collateral | mut |  |
| 9 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `refund_bet`  disc `d1b6e260377953b7`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, bet_vault.collateral_mint (BetVault)] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 3 | user_collateral | mut |  |
| 4 | position | mut | ["bet_position", bet_vault, signer] |
| 5 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `refund_commit`  disc `6328bc25bd1027af`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | vault | mut | ["vault", vault.vault_id (CommitmentVault)] |
| 2 | vault_collateral | mut | ["vault_collateral", vault] |
| 3 | collateral_mint | - |  |
| 4 | user_collateral | mut |  |
| 5 | commit_position | mut | ["commit", vault, signer] |
| 6 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `refund_commit_group`  disc `b0f0380b01467de1`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | vault | mut | ["vault_group", vault.vault_id (CommitmentVaultGroup)] |
| 2 | vault_collateral | mut | ["vault_group_collateral", vault] |
| 3 | collateral_mint | - |  |
| 4 | user_collateral | mut |  |
| 5 | commit_position | mut | ["commit_group", vault, signer] |
| 6 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `resolve_bet_vault`  disc `571e5c1844b563e6`
Args (Borsh, in order): `winning_side: Side`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | resolver | signer |  |
| 1 | bet_vault | - | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | market | mut |  |

#### `resolve_group`  disc `3dcf184b91ba1076`
Args (Borsh, in order): `winning_leg: u8`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | authority | signer |  |
| 1 | group_market | mut |  |

#### `resolve_group_leg`  disc `b1ba65ebab307a17`
Args (Borsh, in order): `leg_index: u8`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | group_market | - |  |
| 1 | market | mut |  |

#### `resolve_market`  disc `9b1750ad2e4a17ef`
Args (Borsh, in order): `winning_side: Side`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | market | mut |  |

#### `settle_bet_vault`  disc `4117d4894ef15e7f`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | market | mut |  |
| 3 | market_vault | mut |  |
| 4 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, bet_vault.collateral_mint (BetVault)] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 5 | vault_lp_position | mut | ["lp", market, bet_vault] |
| 6 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `suggest_l_zero`  disc `916fd650535cb369`
Args (Borsh, in order): `budget_usdc: u64, sigma_bps: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | market | - |  |

#### `swap`  disc `f8c69e91e17587c8`
Args (Borsh, in order): `direction: SwapDirection, amount_in: u64, min_output: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | market | mut |  |
| 2 | collateral_mint | - |  |
| 3 | yes_mint | mut |  |
| 4 | no_mint | mut |  |
| 5 | vault | mut |  |
| 6 | user_collateral | mut |  |
| 7 | user_yes | mut |  |
| 8 | user_no | mut |  |
| 9 | dao_usdc | mut |  |
| 10 | creator_usdc | mut optional |  |
| 11 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `vault_commit`  disc `5d615dba6e91f177`
Args (Borsh, in order): `side: Side, amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | vault | mut | ["vault", vault.vault_id (CommitmentVault)] |
| 2 | collateral_mint | - |  |
| 3 | vault_collateral | mut | ["vault_collateral", vault] |
| 4 | user_collateral | mut |  |
| 5 | commit_position | mut | ["commit", vault, signer] |
| 6 | system_program | - | `11111111111111111111111111111111` |
| 7 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `vault_commit_group`  disc `9455c7cb14a5ae7c`
Args (Borsh, in order): `leg_index: u8, amount: u64`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | vault | mut | ["vault_group", vault.vault_id (CommitmentVaultGroup)] |
| 2 | collateral_mint | - |  |
| 3 | vault_collateral | mut | ["vault_group_collateral", vault] |
| 4 | user_collateral | mut |  |
| 5 | commit_position | mut | ["commit_group", vault, signer] |
| 6 | system_program | - | `11111111111111111111111111111111` |
| 7 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `void_bet_vault`  disc `a607d448c8605d96`
Args (Borsh, in order): `(none)`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | signer |  |
| 1 | bet_vault | mut | ["bet_vault", bet_vault.vault_id (BetVault)] |
| 2 | market | mut |  |
| 3 | market_vault | mut |  |
| 4 | vault_collateral | mut | [bet_vault, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, bet_vault.collateral_mint (BetVault)] (program: `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) |
| 5 | vault_lp_position | mut | ["lp", market, bet_vault] |
| 6 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

#### `withdraw_liquidity`  disc `959e21b92ff3fd1f`
Args (Borsh, in order): `shares_to_burn: u128`

| # | account | flags | PDA seeds / fixed address |
|---|---|---|---|
| 0 | signer | mut signer |  |
| 1 | market | mut |  |
| 2 | collateral_mint | - |  |
| 3 | yes_mint | mut |  |
| 4 | no_mint | mut |  |
| 5 | lp_position | mut | ["lp", market, signer] |
| 6 | user_yes | mut |  |
| 7 | user_no | mut |  |
| 8 | token_program | - | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |

## Appendix B: error codes (`errors.rs`, IDL `errors`)

| code | hex | name | message |
|---|---|---|---|
| 6000 | 0x1770 | MarketAlreadyResolved | Market already resolved |
| 6001 | 0x1771 | MarketNotResolved | Market not yet resolved |
| 6002 | 0x1772 | MarketExpired | Market has expired |
| 6003 | 0x1773 | MarketNotExpired | Market has not expired yet |
| 6004 | 0x1774 | InsufficientLiquidity | Insufficient liquidity or balance |
| 6005 | 0x1775 | InsufficientOutput | Swap output below minimum |
| 6006 | 0x1776 | InsufficientBalance | Insufficient user token balance |
| 6007 | 0x1777 | SlippageExceeded | Slippage tolerance exceeded |
| 6008 | 0x1778 | Unauthorized | Unauthorized |
| 6009 | 0x1779 | InvalidPrice | Invalid price: must be in (0, 1) |
| 6010 | 0x177a | MathOverflow | Math overflow |
| 6011 | 0x177b | NoResidualsToClaim | No residuals to claim |
| 6012 | 0x177c | InvalidDuration | Invalid duration |
| 6013 | 0x177d | InvalidBudget | Invalid budget or amount |
| 6014 | 0x177e | InvalidWinningMint | Invalid winning mint: does not match resolved side |
| 6015 | 0x177f | InsufficientVault | Insufficient vault balance |
| 6016 | 0x1780 | InvalidName | Invalid name: must be 1-64 bytes |
| 6017 | 0x1781 | InvalidLegCount | Invalid leg count: must be between 2 and MAX_LEGS |
| 6018 | 0x1782 | InvalidLegIndex | Invalid leg index: out of bounds for this group |
| 6019 | 0x1783 | LegAlreadyAttached | Leg slot already attached |
| 6020 | 0x1784 | LegMismatch | Leg market does not match the slot stored on the group |
| 6021 | 0x1785 | GroupAlreadyResolved | Group market already resolved |
| 6022 | 0x1786 | GroupNotResolved | Group market not yet resolved |
| 6023 | 0x1787 | GroupNotExpired | Group market not yet expired |
| 6024 | 0x1788 | GroupIncomplete | Group market has missing legs (must attach all N legs first) |
| 6025 | 0x1789 | LegEndTsMismatch | Leg market end_ts does not match group end_ts |
| 6026 | 0x178a | LegMustCascadeResolve | Leg attached to a group must resolve via resolve_group_leg |
| 6027 | 0x178b | GroupCancelTooEarly | Group can only be cancelled after expiration |
| 6028 | 0x178c | VaultAlreadyLaunched | Vault is already launched |
| 6029 | 0x178d | VaultNotLaunched | Vault is not yet launched |
| 6030 | 0x178e | CommitPhaseClosed | Vault commit phase has not started or already ended |
| 6031 | 0x178f | CommitPhaseNotEnded | Vault commit phase has not yet ended |
| 6032 | 0x1790 | CommitTooSmall | Commit amount below MIN_COMMIT_USDC |
| 6033 | 0x1791 | VaultBelowMinTotal | Vault total below min_total threshold |
| 6034 | 0x1792 | InvalidCommitDuration | Invalid commit duration: must be 1 min ≤ d ≤ 7 days |
| 6035 | 0x1793 | InvalidMarketDuration | Invalid market duration: must be 5 min ≤ d ≤ 30 days |
| 6036 | 0x1794 | AlreadyClaimed | Commit position already claimed |
| 6037 | 0x1795 | RefundNotAvailable | Refund only available if vault is unlaunched and either commit ended below threshold OR commit ended without launch |
| 6038 | 0x1796 | NoCommitFunds | Commit position has no funds to claim or refund |
| 6039 | 0x1797 | VaultGroupLegOutOfBounds | Vault group leg index out of bounds (>= leg_count) |
| 6040 | 0x1798 | VaultGroupLegAlreadyLaunched | Vault group leg already launched |
| 6041 | 0x1799 | VaultGroupNotAllLegsLaunched | Vault group: not all legs launched yet |
| 6042 | 0x179a | VaultGroupInsufficientLegShare | Vault group leg has insufficient share (< 100 bps after rounding) |
| 6043 | 0x179b | VaultGroupNotInitialized | Vault group: group market not yet created |
| 6044 | 0x179c | InvalidLegName | Invalid leg name: must be 1-32 bytes |
| 6045 | 0x179d | InvalidMarket | Market account does not match the one stored on the vault |
| 6046 | 0x179e | InvalidVault | Market vault token account does not match market.vault |
| 6047 | 0x179f | BetVaultInvalidOdds | Bet vault needs stakes on both sides with odds in [1%, 99%] |
| 6048 | 0x17a0 | NotOnAllowlist | Signer is not on this bet vault's allowlist |
| 6049 | 0x17a1 | AllowlistTooLong | Allowlist longer than MAX_BET_ALLOWLIST |
| 6050 | 0x17a2 | InvalidLpBps | lp_bps must be between 0 and 10_000 |
| 6051 | 0x17a3 | BetVaultNotSettled | Bet vault not settled yet |
| 6052 | 0x17a4 | BetVaultAlreadySettled | Bet vault already settled |
| 6053 | 0x17a5 | InvalidVoidGrace | void_grace_secs must be between 5 min and 30 days |
| 6054 | 0x17a6 | VoidTooEarly | Void grace period has not elapsed yet |

Anchor framework errors seen in the harness: 2040 `ConstraintDuplicateMutableAccount`, 3012 `AccountNotInitialized`. A reused `market_id` surfaces as System Program `Custom(0)` (`Allocate: account … already in use`).

## Appendix C: all account layouts (generated from `idls/pm_amm.json`, sizes checked against `state.rs` `LEN`)

Offsets include the 8-byte discriminator. `u128` fixed-point fields are raw I80F48 bits (section 2.3).

**Market** — discriminator `dbbed53700e3c69a`; serialized 429 bytes, allocated 443 (`LEN` in `state.rs`), padding 14

| offset | field | type | bytes |
|---|---|---|---|
| 8 | authority | pubkey | 32 |
| 40 | market_id | u64 | 8 |
| 48 | collateral_mint | pubkey | 32 |
| 80 | yes_mint | pubkey | 32 |
| 112 | no_mint | pubkey | 32 |
| 144 | vault | pubkey | 32 |
| 176 | start_ts | i64 | 8 |
| 184 | end_ts | i64 | 8 |
| 192 | l_zero | u128 | 16 |
| 208 | reserve_yes | u128 | 16 |
| 224 | reserve_no | u128 | 16 |
| 240 | last_accrual_ts | i64 | 8 |
| 248 | cum_yes_per_share | u128 | 16 |
| 264 | cum_no_per_share | u128 | 16 |
| 280 | total_yes_distributed | u64 | 8 |
| 288 | total_no_distributed | u64 | 8 |
| 296 | total_lp_shares | u128 | 16 |
| 312 | resolved | bool | 1 |
| 313 | winning_side | u8 | 1 |
| 314 | bump | u8 | 1 |
| 315 | name | [u8; 64] | 64 |
| 379 | initial_price_bps | u16 | 2 |
| 381 | group | pubkey | 32 |
| 413 | unclaimed_excess_yes | u64 | 8 |
| 421 | unclaimed_excess_no | u64 | 8 |

**LpPosition** — discriminator `69f125c8e002fc5a`; serialized 145 bytes, allocated 145 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | owner | pubkey | 32 |
| 40 | market | pubkey | 32 |
| 72 | shares | u128 | 16 |
| 88 | collateral_deposited | u64 | 8 |
| 96 | yes_per_share_checkpoint | u128 | 16 |
| 112 | no_per_share_checkpoint | u128 | 16 |
| 128 | bump | u8 | 1 |
| 129 | excess_yes | u64 | 8 |
| 137 | excess_no | u64 | 8 |

**GroupMarket** — discriminator `407869f25cb60371`; serialized 1188 bytes, allocated 1188 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | authority | pubkey | 32 |
| 40 | group_id | u64 | 8 |
| 48 | start_ts | i64 | 8 |
| 56 | end_ts | i64 | 8 |
| 64 | leg_count | u8 | 1 |
| 65 | legs | [pubkey; 32] | 1024 |
| 1089 | resolved | bool | 1 |
| 1090 | winning_leg | u8 | 1 |
| 1091 | bump | u8 | 1 |
| 1092 | name | [u8; 64] | 64 |
| 1156 | total_seeded_bps | u32 | 4 |
| 1160 | _reserved | [u8; 28] | 28 |

**CommitmentVault** — discriminator `0ec3576fd5c90581`; serialized 288 bytes, allocated 288 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | authority | pubkey | 32 |
| 40 | vault_id | u64 | 8 |
| 48 | collateral_mint | pubkey | 32 |
| 80 | name | [u8; 64] | 64 |
| 144 | commit_end_ts | i64 | 8 |
| 152 | market_end_ts | i64 | 8 |
| 160 | yes_total | u64 | 8 |
| 168 | no_total | u64 | 8 |
| 176 | commit_count | u32 | 4 |
| 180 | min_total | u64 | 8 |
| 188 | launched | bool | 1 |
| 189 | winning_price_bps | u16 | 2 |
| 191 | market | pubkey | 32 |
| 223 | lp_position | pubkey | 32 |
| 255 | bump | u8 | 1 |
| 256 | launch_excess_yes | u64 | 8 |
| 264 | launch_excess_no | u64 | 8 |
| 272 | _reserved | [u8; 16] | 16 |

**CommitPosition** — discriminator `903b06c9b3788a33`; serialized 106 bytes, allocated 106 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | vault | pubkey | 32 |
| 40 | owner | pubkey | 32 |
| 72 | yes_amount | u64 | 8 |
| 80 | no_amount | u64 | 8 |
| 88 | claimed | bool | 1 |
| 89 | bump | u8 | 1 |
| 90 | _reserved | [u8; 16] | 16 |

**CommitmentVaultGroup** — discriminator `3668d6d737b2b798`; serialized 560 bytes, allocated 560 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | authority | pubkey | 32 |
| 40 | vault_id | u64 | 8 |
| 48 | collateral_mint | pubkey | 32 |
| 80 | name | [u8; 64] | 64 |
| 144 | leg_count | u8 | 1 |
| 145 | leg_names | [[u8; 32]; 8] | 256 |
| 401 | leg_totals | [u64; 8] | 64 |
| 465 | commit_end_ts | i64 | 8 |
| 473 | market_end_ts | i64 | 8 |
| 481 | commit_count | u32 | 4 |
| 485 | min_total | u64 | 8 |
| 493 | group_market_initialized | bool | 1 |
| 494 | legs_launched | u8 | 1 |
| 495 | group_market | pubkey | 32 |
| 527 | bump | u8 | 1 |
| 528 | _reserved | [u8; 32] | 32 |

**CommitPositionGroup** — discriminator `4858c1493625deee`; serialized 154 bytes, allocated 154 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | vault | pubkey | 32 |
| 40 | owner | pubkey | 32 |
| 72 | leg_amounts | [u64; 8] | 64 |
| 136 | claimed | bool | 1 |
| 137 | bump | u8 | 1 |
| 138 | _reserved | [u8; 16] | 16 |

**BetVault** — discriminator `674e15ea12fae6d1`; serialized 607 bytes, allocated 607 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | authority | pubkey | 32 |
| 40 | resolver | pubkey | 32 |
| 72 | vault_id | u64 | 8 |
| 80 | collateral_mint | pubkey | 32 |
| 112 | name | [u8; 64] | 64 |
| 176 | commit_end_ts | i64 | 8 |
| 184 | market_end_ts | i64 | 8 |
| 192 | yes_total | u64 | 8 |
| 200 | no_total | u64 | 8 |
| 208 | commit_count | u32 | 4 |
| 212 | min_total | u64 | 8 |
| 220 | lp_bps | u16 | 2 |
| 222 | effective_lp_bps | u16 | 2 |
| 224 | allowlist_len | u8 | 1 |
| 225 | allowlist | [pubkey; 8] | 256 |
| 481 | launched | bool | 1 |
| 482 | price_bps | u16 | 2 |
| 484 | market | pubkey | 32 |
| 516 | winning_side | u8 | 1 |
| 517 | settled | bool | 1 |
| 518 | payout_pool | u64 | 8 |
| 526 | claimed_stake | u64 | 8 |
| 534 | paid_out | u64 | 8 |
| 542 | refunding | bool | 1 |
| 543 | void_grace_secs | i64 | 8 |
| 551 | voided | bool | 1 |
| 552 | bump | u8 | 1 |
| 553 | _reserved | [u8; 54] | 54 |

**BetPosition** — discriminator `1d340884af954100`; serialized 105 bytes, allocated 105 (`LEN` in `state.rs`), padding 0

| offset | field | type | bytes |
|---|---|---|---|
| 8 | vault | pubkey | 32 |
| 40 | owner | pubkey | 32 |
| 72 | yes_amount | u64 | 8 |
| 80 | no_amount | u64 | 8 |
| 88 | bump | u8 | 1 |
| 89 | _reserved | [u8; 16] | 16 |

---

## 13. Design gotchas for Airbag

Each item says what breaks, the evidence, and what to do.

### 13.1 `buy_claim`: a pm-AMM swap signed by the user, through our program

1. **The swap needs three user-owned token accounts in every direction.** `user_collateral`, `user_yes` and `user_no` must all exist and be owned by the signer, even for `UsdcToYes` (`swap.rs:92-97`). A first-time buyer needs a YES and a NO ATA for that rung: 2 × 2,039,280 lamports, refundable only when the user closes them (or when `claim_winnings` does). *Do:* create both ATAs idempotently inside `buy_claim` (payer = Kora fee payer or user), or (untested) create the NO account and close it again later in the same transaction to get the rent back.
2. **The output always lands in the user's YES account.** The program cannot mint into an escrow. `buy_claim` must then move exactly 2X YES from `user_yes` to `RungEscrow` with a `Transfer` the user's transaction signature authorizes (the signer flag carries through our CPI). Diff the user's YES balance across the swap CPI; there is no return data.
3. **Exact-in only.** There is no "buy exactly N YES". To escrow 2X YES the client must quote `amount_in` (bisection over the host math, which is bit-exact) and pass `min_output = 2X`. The program then escrows exactly 2X and leaves any surplus with the user (or refunds via `YesToUsdc`, which costs a fee). Quotes are clock-dependent: a quote made at second t and executed at t+1 sees a different accrual, so use a small slippage band.
4. **Compute.** Swap = 188–192K CU (USDC-in) plus, if no instruction touched the market earlier in the same clock second, an accrual of 321K (at 50 %) to 563K (at 1–2 %). A single buy is therefore 0.51–0.75M CU before our own logic, CPI overhead, Pyth read and escrow. That is above the plan's 0.70–0.73M at low odds, and Open + Airbag (+~268K for the Flight order) reaches about 1.0–1.1M. *Do:* re-budget in CI with these numbers and keep rungs at D* ≥ 5 %. For the hero flow, put a separate permissionless `accrue` transaction (~320–560K) in front of the user's transaction in the same Jito bundle: same slot, same `unix_timestamp`, so the user's swap skips the accrual and costs ~0.19M. Putting `accrue` in the same transaction saves nothing, because the cap is per transaction.
5. **The 2 % fee is optional for anyone who knows the trick.** `deposit_liquidity` + `withdraw_liquidity` in one transaction mints pairs at par with no fee (measured: 2,000 USDC → 1,999.999999 YES + 1,999.999999 NO), YES↔NO swaps are free and `redeem_pair` is free. A sophisticated buyer can get YES with no DAO fee and no creator fee. Airbag's price formula must not assume the pool fee `f` on outside flow, and the bounty's "fees generated" metric only counts flow that uses the USDC legs. *Do:* route every `buy_claim` through `UsdcToYes` on purpose (that is our fee and the DAO's), and report fee-paying vs fee-free volume separately.
6. **Fee accounts must exist before users trade.** `dao_usdc` must be the DAO's USDC token account (`HdLPMNJ9…` on mainnet) and `creator_usdc` must be owned by `market.authority`, i.e. our MarketAuthority PDA's USDC ATA. If that ATA is missing, every user swap fails. Create it in `create_rung` (or once, globally, since one ATA serves all rungs).
7. **Solvency guard is strict.** A trade that would leave `vault < max(supply + floor(reserve) + unclaimed excess)` reverts with 6015. Normal pools pass: right after a same-transaction seed the obligation can equal the vault exactly (0–3 base units of slack in our runs), and the slack grows as accrual releases reserves. Any state inconsistency stops all trading (13.2, 13.6).

### 13.2 PDA as `market.authority` (`create_rung`, `settle_rungs`)

1. **It works.** No on-curve or owner checks (section 9; `results.pda_signer_simulation`). The PDA must be System-owned with no data and hold ~0.041 SOL per rung (0.0392 SOL is never returned).
2. **`initialize_market` and the first `deposit_liquidity` must be in the same transaction.** Otherwise the first accrual re-prices the pool with `L_eff(start_ts)` and every USDC-in swap fails with 6015 until enough decay is released. Measured: with a 30 s gap, swaps at 5–25 % seeds still fail 30 s after the deposit and pass at 300 s; with a 300 s gap they fail at 30 s (5–35 %) and at 300 s (5–25 %) and pass at 3,600 s (section 10). Same transaction: no problem at any seed. Budget: 123K (init) + 465K–882K (first deposit at 50 %…1 %) = 0.59–1.0M CU plus our CPI overhead; it fits under 1.4M, but there is no room for a second swap in that transaction.
3. **CPI depth.** our program → pm-AMM → Metaplex → System is 4 of the 5 allowed levels. If `create_rung` is itself reached through CPI (vault → rungs → pm-AMM), all 5 are used; anything deeper fails. `raise_cpi_nesting_limit_to_8` is not active on mainnet.
4. **`resolve_market` takes the outcome as an argument.** Only `market.authority` can call it, any time after `end_ts`, once, with no void path for standalone markets. Our program is the trust boundary: `settle_rungs` must be the only code path that signs as the authority, and it must refuse to resolve without the 5-checkpoint fixing.
5. **Market-id squatting.** Anyone can create any unused `market_id` first, through `initialize_market` or the permissionless `launch_vault_market`. Our create then fails in the System Program (`already in use`, Custom 0). Pick a fresh random 48-bit id per attempt, do not derive ids from public data, and store the market address in our `Rung`, not the id.
6. **Creator fees accrue to the PDA's ATA.** 1 % of every user USDC-leg swap. When the PDA itself swaps (re-anchoring), pass `creator_usdc = None`: it keeps its 1 % and pays only the DAO's 1 %. Passing its own USDC account as both `user_collateral` and `creator_usdc` fails (2040).

### 13.3 Re-anchoring inventory without `mint_pair`

1. **Synthetic mint is real.** `deposit_liquidity(A)` + `withdraw_liquidity(new_shares_bits)` in one transaction yields A YES + A NO minus at most 1 base unit, with no fees and no price change; the fresh LpPosition is closed in the same transaction. The `shares_to_burn` argument is **raw I80F48 bits**; compute it with the host math (`ix_math::deposit`) or read the LpPosition after the deposit.
2. **But only when accrual is fresh.** With accrual already done in the same second the pair costs 795K + 24K CU; with accrual pending it costs 1.24M + 24K, which leaves no room for our own wrapper logic under 1.4M. *Do:* when the vault PDA mints through our program, send it in a bundle right after an `accrue` transaction in the same slot (then ~0.82M plus our overhead fits). A CPI'd synthetic mint that also pays the accrual (~1.27M plus overhead) will not fit.
3. **Use a dedicated LP identity for minting.** `withdraw_liquidity` takes all pending residuals and all excess of the position. If the vault's main LpPosition does the synthetic mint, its residual accounting gets mixed with the mint. A separate PDA (or keeper) with a fresh position per mint keeps accounting clean.
4. **Price moves only through swaps.** Deposits and withdrawals never move the price; re-anchoring toward D* is a YES↔NO swap (free, 188K CU plus accrual) or a USDC swap by the authority (1 % DAO fee). Unwind with `redeem_pair` (17K CU, free, any time).
5. **The same tools are open to arbitrageurs.** They can enter and exit at zero fee, so LP losses tend toward the zero-fee LVR benchmark. The vault must re-anchor first (keeper latency), and sales must stop when the pool is stale relative to Pyth.

### 13.4 Final-lock withdrawal

1. `withdraw_liquidity` at T − 5 min (or any time before resolution, even after `end_ts`) returns **YES and NO tokens, never USDC**: pro-rata reserves, all pending residuals and all excess. Redeem matched pairs with `redeem_pair`; the unmatched remainder is the vault's directional position until resolution, then `claim_winnings`.
2. With accrual pending it costs ~471K CU; after `end_ts` ~28K. Burning all shares closes the LpPosition (rent back to the signer).
3. After the last LP leaves, `l_zero = 0` and swaps fail with 6004, so the rung is closed to trading, which is what the final lock wants. Do **not** re-seed afterwards: a new first deposit uses the original `initial_price_bps`, not the current price, and repeats the same-transaction requirement of 13.2.
4. After `resolve_market`, withdrawal fails (6000); only `claim_lp_residuals` works. Order the keeper: final lock (withdraw) → fixing → resolve → claim → redeem.
5. **Seed size vs depth.** Pool value per seeded dollar is 1.1 % at 1 %, 6.2 % at 5 %, 13 % at 10 %, 29 % at 20 %, 60 % at 35 % (`results.depth_table`). Most of the seed comes back at the final lock as excess NO plus residuals, so the money is recoverable but locked for the rung's life. For about 5 % over spot (fee included) on a $100 cover, plan ≈ $25K seed at 2 %, $10–25K at 5 %, ≈ $10K at 10 %, $2.5–10K at 20 % and ≈ $2.5K at 35 % (`results.seed_sizing_table`); depth then falls as √(time left).

### 13.5 Computing fresh quotes on-chain

1. Stored reserves are as of `last_accrual_ts`. A correct quote replays `compute_accrual(now)` first (section 6.9). The program does this itself inside every swap, so `buy_claim` does **not** need its own exact quote for safety; `min_output` protects the user.
2. Replaying the accrual inside our program costs another 321–563K CU and would make `buy_claim` too heavy. For on-chain checks (D* bands, breakers, manipulation-cost bounds) use the cheap linear rescale `x·√((T−now)/(T−last))` (PR #7 approach, 0.0003 % error in the demo) and a LUT/erf Φ; keep the exact replay (`harness/src/vendored`, bit-exact) off-chain in the keeper, the app and the indexer.
3. To read the price a buy actually got, read the Market account after the swap CPI, or divide `amount_in` by the YES delta.
4. The exact math uses `f64` inside the LUT. On SBF that is soft-float; reusing the vendored code on-chain works but costs CU (the program's own numbers above).

### 13.6 Other things that can break the design

1. **Capital plan.** The Starter tier's ~$3K of seeds across 6–10 rungs (≈ $300–500 each) means paying roughly +30 % to +600 % over spot on a $100 cover at 2–10 % odds (`results.seed_sizing_table`, $250 and $1,000 rows). Either raise per-rung seeds by 10–30×, cap covers at $10–25 for deep rungs, or sell only rungs with D* ≥ ~15–20 %.
2. **Trading outage after a split init/deposit** (13.2), and generally after any partial state (e.g. re-seeding after a full withdrawal). Add a CI test that buys on every new rung right after `create_rung`.
3. **`claim_winnings` burns every YES and NO the signer holds and closes both token accounts.** The `amount` argument is ignored, and it needs `user_yes`, `user_no` **and** `user_collateral` all owned by the claimer. So the escrow PDA needs a YES, a NO and a USDC token account per rung; its YES and NO accounts are closed by the claim (rent to the PDA). Escrows must be per rung (or recreated) and must not hold tokens of other claims that should not be settled yet.
4. **The upgrade key is a single wallet** (`2TBg1fas…`). The ProgramData slot guard (457,158,853) is right; also pin the ELF hash `cd12a8a7…` off-chain. The bytecode can change account layouts or fee rules (Sprint 25 did in place on 2026-09-23).
5. **Indexing.** No swap or resolve events; only `suggest_l_zero` emits one. The indexer must decode instruction data and Market/LpPosition diffs (offsets in section 2.3).
6. **Fees below 50 base units round to zero**, so dust swaps pay nothing; irrelevant economically because each swap costs ≥ 98K CU.
7. **Clock granularity.** All time logic uses `unix_timestamp` (seconds). Two transactions in the same second see the same `L_eff` and skip accrual; that is also the condition for the cheap CU paths above.
8. **Token-2022 is not supported** for collateral or outcome tokens (classic `Token` program everywhere).
9. **Bounty attribution.** Every `buy_claim` swap is an inner (CPI) pm-AMM instruction signed by the user. Explorers and simple indexers that only scan top-level instructions will not see it; confirm with Spark how users and volume are counted, and publish our own indexer that walks inner instructions.
10. **`suggest_l_zero` uses the old 50/50 calibration** (`budget/(φ(0)√τ)`), not the `max(x, y)` rule `deposit_liquidity` uses. Do not use it for sizing; use the table in 13.4 or the host math.
