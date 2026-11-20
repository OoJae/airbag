# Phoenix integration spike (Airbag P0)

Spike date: 2026-11-19/20 (UTC). Everything here is read-only research plus host-side LiteSVM runs. No transaction was sent to any network.

**Pinned sources** (cited below by short name):
- **rise** = `github.com/Ellipsis-Labs/rise-public` @ `f67e8b450d29a2c1031eb4669c6c70afefdab9fc` (master, "Rise Rust v0.10.2", 2026-11-13). The same Rust code is published as crates.io `phoenix-rise-ix` / `phoenix-rise-accounts` / `phoenix-rise-litesvm-test` **0.10.2**. Unmerged sync branches (`sync/rise-rust-v0.10.3`, `sync/rise-ts-v0.8.3`–`0.8.5`) exist, so expect another release soon.
- **docs** = `docs.phoenix.trade/*.md`, fetched 2026-11-19 via `https://docs.phoenix.trade/llms.txt`; API spec = `https://docs.phoenix.trade/openapi/phoenix-public-api.json`.
- **api** = `https://perp-api.phoenix.trade` (public GETs).
- **rpc** = `https://api.mainnet-beta.solana.com`; slots and signatures are given inline.
- **harness** = `./harness` (this spike): mainnet Hawkeye/Phoenix/Ember/Flight bytecode run in LiteSVM 0.16.0.

Files in this spike:

| Path | What it is |
|---|---|
| `NOTES.md` | This document |
| `market-snapshot.json` | SOL/BTC/ETH stats for the 24h ending 2026-11-20T00:11Z (`scripts/market_snapshot.py`) |
| `onchain-programs.json` | Program IDs, ProgramData, upgrade authorities, Squads multisigs, classified deploy history |
| `scripts/market_snapshot.py` | Regenerates `market-snapshot.json` (stdlib only, perp-api GETs) |
| `harness/` | Standalone Cargo project (own empty `[workspace]`): LiteSVM harness, on-chain parser/CPI module, tests, results |
| `harness/scripts/dump_fixtures.py`, `dump_programs.py` | Read-only dumps of mainnet ELFs and a one-slot account snapshot (stdlib only) |
| `harness/fixtures/manifest.json` | Snapshot slot, pubkeys, owners, sha256 of every dumped file (the binaries are git-ignored) |
| `harness/results/hawkeye_views.json` | Decoded return data and CU for all five views on a real trader |
| `harness/results/fixture_flows.json` | Deposit-permission, escrow and Flight flows on mainnet bytecode |

---

## 0. Headline findings

1. **Hawkeye works as designed for attached cover, verified on real bytecode.** In LiteSVM against a one-slot mainnet snapshot of a real isolated BTC long, the views returned:
   - `view_margin`: 112 bytes, **13,598 CU**.
   - `view_liquidation_price`: 56 bytes, **27,601 CU**. The liquidation price was **$55,251**. The public API said $55,250.00, and the documented margin formula gives $55,251.2.
   - `view_margin_for_asset`: 128 bytes, **7,821 CU**.
   - `view_funding`: 48 bytes, **8,961 CU**.
   - `view_bbo`: 64 bytes, **227,280 CU**.

   On mainnet, a third-party program already CPIs `view_margin` at 13,146–13,218 CU. Every field obeys its accounting identity. A dependency-free fixed-offset parser (`harness/src/onchain.rs`) matches the Rise SDK decoder field for field. (§2, §8)
2. **Native one-transaction Catch does not need an escrow permission from Ellipsis.**
   - Phoenix has a **user-granted `DEPOSIT_PERMISSION` (bit 1 << 12)**. A wallet or **program PDA** holding it can call `DepositFunds` into the *user's own* trader account. It cannot withdraw.
   - Phoenix's own Flame program does exactly this on mainnet today, from a PDA, by CPI (Ember wrap 10.2K CU plus `deposit_funds` 11.4K CU).
   - So Airbag's payout can land in the user's Phoenix margin inside `prove_touch`. The vault needs no Phoenix trader account, no co-signed activation and no custody. (§5.3, §9.5)
   - **Verified on mainnet bytecode in LiteSVM** (§8.2): the permission holder deposits into the user's cross **and isolated** accounts (11,050 CU). It cannot withdraw, and it is locked out after the user revokes.
3. **Escrow requests work, but they are the wrong primitive for Catch.**
   - Funds move only at `AcceptEscrowRequest`, which the receiver wallet or its position authority must sign.
   - Sending needs either a receiver-granted `ALLOW_ESCROW_REQUEST_PERMISSION` (1 << 8) or a Phoenix risk-authority-granted bit (1 << 9). Phoenix's payout wallet holds the latter.
   - The sender also needs a funded, activated Phoenix trader account. (§5)
4. **Flight composes.**
   - A mainnet isolated-order transaction already chains `[transfer_collateral, Flight proxy_instruction(place_market_order), transfer_collateral_child_to_parent]` signed by the user, with a builder backend as fee payer: 320,554 CU in total, of which Flight used 283,701.
   - The builder fee is paid in the same transaction. The mainnet fee cap is **10 bps**, and the observed builder charges 5 bps.
   - Open + Airbag ≈ 0.32M + buy_claim 0.70–0.73M + Hawkeye ≈ 0.04M ≈ **1.06–1.1M CU**, which fits in one v0 transaction with ALTs. (§3)
   - Reproduced on mainnet Flight/Phoenix bytecode in LiteSVM: a Flight-proxied market order plus an unrelated user-signed instruction in one transaction, with the builder fee paid at 10 bps (§8.2).
5. **Dependency risk is real and should be designed for.**
   - Phoenix Eternal was upgraded 11 times between 2026-08-21 and 2026-11-18, every 8.9 days on average and 5 times in the last 30 days. Upgrades go through a **3-of-9 Squads v4 multisig with time_lock = 0**.
   - Hawkeye was upgraded 8 times since 2026-09-02 and is now behind a **1-of-9 Squads multisig with time_lock = 0**.
   - Any Hawkeye read must therefore be pinned to a ProgramData deploy slot and degrade gracefully. (§1)
6. **The market today** (24h to 2026-11-20 00:11Z):
   - SOL+BTC+ETH OI is $4.16M and volume $22.8M.
   - There were **80 liquidation transactions (99 fills, $306K notional)**, mostly BTC: 57 transactions, $245K.
   - Maintenance margin is 2.0% (SOL), 1.25% (BTC) and 2.0% (ETH) of notional at first-tier leverage of 25x / 40x / 25x. (§6, §7)
7. **Most liquidated positions are isolated.** In 15 of 20 sampled liquidations the liquidatee was an isolated subaccount. Attached cover and Catch must bind to, and deliver into, the specific subaccount, and a `DEPOSIT_PERMISSION` holder can do the latter directly (§7, §8.2).

---

## 1. Programs, authorities, deploy cadence

Source: rpc `getAccountInfo` on each program and ProgramData account at slot 471,514,730 (2026-11-19 ~23:10Z). History: `getSignaturesForAddress(ProgramData)`, then `getTransaction(jsonParsed)` filtered for BPFLoaderUpgradeable `upgrade` / `extendProgram` / `setAuthority`, including inner instructions run by Squads. Full data: `onchain-programs.json`.

| Program | Program ID | ProgramData | Upgrade authority | Last deploy slot (UTC) |
|---|---|---|---|---|
| Phoenix Eternal | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` | `B5ayDaz9HegiNZqYeBtcFqfZBVSGwjB2CJgHshoSfMQg` (3,624,093 B) | `GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm` | 471,017,960 (2026-11-18 17:28) |
| Hawkeye | `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` | `Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y` (798,565 B) | `GhcyhaiSvr6Sd9FDp5Bpe4LT4ny4WqZfwZEvnFxAgMgE` | 466,314,629 (2026-11-07 00:42) |
| Flight | `F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W` | `Do1Vzg6jQ8fGBA32n9NZ4XEjPz4F9H5TLyZUJZyhPk9Y` (162,445 B) | `GPgADQ…` | 454,308,634 (2026-10-07 18:52) |
| Ember | `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy` | `FMQDVS8VXVWiDDpLce8XBC7UyUqye4x6nFABARvoKkjS` (91,525 B) | `GPgADQ…` | 395,020,704 (2026-01-21 18:04) |
| Flame (deposit proxy) | `FLameGi7e6q6oDf4osFqQFtFJureWKKpnMFU4JmiRDvF` | `25vw7QX4gkDhQGd1hhRfBC14BmUhoUV2cARD89iMumpb` | `GPgADQ…` | 431,677,006 |

The program IDs also appear in rise: `rust/ix/src/constants.rs` (Phoenix, Ember), `rust/ix/src/hawkeye.rs`, `rust/ix/src/flight/constants.rs` and `ts/src/flame.ts`.

**Who can upgrade.** Both authorities are Squads v4 vault PDAs. The multisig accounts were decoded with the layout in `Squads-Protocol/v4` `programs/squads_multisig_program/src/state/multisig.rs` @ `887627b3`:
- `GPgADQ…` is the vault of multisig `Eq2cke33VYoMpunvbMdeCi44PLX7RLzttgFibvvUjvpc`: **threshold 3 of 9, time_lock 0 s**, autonomous (config_authority = default key). It controls Phoenix, Flight, Ember and Flame.
- `Ghcyhai…` is the vault of multisig `BUqQwPmEZ8vormnD8PjfcFQh6pGwpyW1ohr26qfiMTGb`: **threshold 1 of 9, time_lock 0 s**. It controls Hawkeye.
- Hawkeye's authority history:
  1. Until 2026-10-20, a single key `8fGW86sH2sSbH3bqsFnyCa2paBY3Fu5HxLcdJGi89KL7` upgraded it directly.
  2. On 2026-10-23 the authority moved to `GPgADQ…` (tx `3doXfmB9…`).
  3. On 2026-10-28 it moved to `Ghcyhai…` (tx `5hWw1pdZ…`).
  Flight moved from `8fGW86…` to `GPgADQ…` on 2026-10-23.

**Cadence (classified upgrades since 2026-08-07):**

| Program | Upgrades | Dates | Mean gap |
|---|---|---|---|
| Phoenix | 11 | 08-21, 09-03, 09-15, 09-29, 10-06, 10-09, 10-21, 10-30, 11-10, 11-12, 11-18 | 8.9 d (5 upgrades in the last 30 days) |
| Hawkeye | 8 | 09-02, 09-14, 09-15, 09-29, 10-07, 10-20, 10-28, 11-07 | 9.3 d |
| Flight | 2 | 09-25, 10-07 (earlier signature pairs in Apr–Jun are unclassified) | — |
| Ember | 0 | Last deploy 2026-01-21 | — |

Expect 1–3 Phoenix upgrades and ~1–2 Hawkeye upgrades during the build window (2026-11-19 → 12-05), each with **zero on-chain notice**.

Other programs touch these ProgramData accounts after upgrades without changing code:
- `L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95` and `VauLHY9dmzdUngUjywbQyb23WnzCc5qv6WDX98NeD6W` (unidentified).
- `ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S`, which appears to be a program-metadata program (unverified).

Only `upgrade` instructions change bytecode.

---

## 2. Hawkeye views

Sources:
- rise `rust/ix/src/hawkeye.rs` (builders, return structs, magics) and `rust/ix/src/discriminants.rs` (`HawkeyeInstruction`).
- rise `rust/ix/src/cpi.rs` (`pub mod hawkeye`, the Pinocchio CPI helper) and `ts/src/hawkeye.ts` (field labels).
- docs `sdk/on-chain-programs.md` ("Hawkeye Views").

### 2.1 Instructions

Discriminant = `sha256("global:<name>")[..8]`. All accounts are **read-only**, and no signer is needed.

| View | Discriminant (hex) | Params after discriminant | Accounts |
|---|---|---|---|
| `view_margin` | `b20a7cadecd27506` | none | `phoenix_program, global_config, global_trader_index[..], active_trader_buffer[..], perp_asset_map, trader` |
| `view_margin_for_asset` | `2012affea1ed4d9b` | `asset_id: u32, _pad: [u8;4]` | same as `view_margin` |
| `view_liquidation_price` | `f9c9bc602c684414` | `asset_id: u32, _pad: [u8;4]` | same as `view_margin` |
| `view_funding` | `c2138e49fa58a7bf` | `asset_id: u32, _pad: [u8;4]` | same as `view_margin` |
| `view_bbo` | `375f232d53af1252` | none | `phoenix_program, global_config, gti[..], atb[..], perp_asset_map, orderbook, spline_collection` |
| `view_order_quote` | `c8af9751feabf82c` | `reference_price_ticks: u64` + Borsh `OrderPacket` | BBO accounts + `trader` + a writable zero-lamport Hawkeye-owned scratch account |

Mainnet keys (api `/v1/view/exchange/keys`):
- `global_config` = `2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ`.
- `perp_asset_map` = `2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC`.
- `global_trader_index` = [`HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK`].
- `active_trader_buffer` = [`2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok`].

The arrays can grow, so read them from the API or `GlobalConfig`; do not hard-code their length. Asset IDs are SOL 0, BTC 1 and ETH 2 (api `/v1/view/exchange/market/{SOL,BTC,ETH}` `assetId`).

### 2.2 Return data

All values are little-endian and `#[repr(C)]` POD. `magic` = `sha256("return:phoenix_hawkeye_<kind>")[..8]` read as a `u64`, and `version` = 1. The SDK decoder rejects any length other than the exact struct size.

**`ViewMarginReturn`**: 112 bytes, magic bytes `3f25ff3d9d5b5f95`. Quote amounts are in quote lots of 1e-6 USDC.

| Offset | Field | Type | Offset | Field | Type |
|---|---|---|---|---|---|
| 0 | magic | u64 | 48 | initial_margin | u64 |
| 8 | version | u16 | 56 | maintenance_margin | u64 |
| 10 | position_count | u16 | 64 | cancel_margin | u64 |
| 12 | risk_state (0 healthy, 1 unhealthy, 2 underwater, 3 zero_collateral_no_positions) | u8 | 72 | backstop_margin | u64 |
| 13 | risk_tier (0 safe … 3 liquidatable, 4 backstop_liquidatable, 5 high_risk) | u8 | 80 | high_risk_margin | u64 |
| 14 | is_liquidatable | u8 | 88 | unrealized_pnl | i64 |
| 16 | collateral | i64 | 96 | discounted_unrealized_pnl | i64 |
| 24 | effective_collateral | i64 | 104 | unsettled_funding | i64 |
| 32 | free_collateral | i64 | | | |
| 40 | withdrawable_collateral | u64 | | | |

**`ViewLiquidationPriceReturn`**: 56 bytes, magic bytes `4168ef60b1343dd2`.

| Offset | Field | Type | Meaning |
|---|---|---|---|
| 0 | magic | u64 | |
| 8 | asset_id | u32 | |
| 12 | version | u16 | |
| 14 | status | u8 | 0 no_position, 1 found, 2 already_liquidatable, 3 no_price_in_bounds |
| 15 | side | u8 | Position side: 0 flat, 1 long, 2 short |
| 16 | liquidation_price_ticks | u64 | |
| 24 | mark_price_ticks | u64 | |
| 32 | entry_price_quote_lots_per_base_lot | u64 | |
| 40 | effective_collateral | i64 | |
| 48 | maintenance_margin | u64 | |

The status and side labels come from rise `ts/src/hawkeye.ts` (`LIQUIDATION_STATUSES`, `SIDES`, `RISK_STATES`, `RISK_TIERS`). The harness confirmed `side = 1` for a long.

Other views:
- `ViewAssetReturn` (`view_margin_for_asset`): 128 bytes. Fields: base_lots, virtual_quote_lots, mark_price_ticks, entry price, position value, uPnL, the margin ladder and the risk tier for one asset.
- `ViewBboReturn`: 64 bytes. Fields: flags (bit 0 = has bid, bit 1 = has ask), best bid and ask ticks, mark and index ticks, and their `*_last_updated_slot`.
- `ViewFundingReturn`: 48 bytes. Fields: accumulated and unsettled funding (flag-gated), current funding rate and projected 1h rate (micro-bps).
- `ViewOrderQuoteReturn`: 120 bytes.

**Ticks to USD.** `price = ticks × tick_size × 10^base_lot_decimals / 10^6` (rise `rust/math/src/market_math.rs::ticks_to_price`). Using the API market params (`tickSize` 100 for all three), one tick is **$0.01 (SOL, base lot decimals 2)**, **$1 (BTC, 4)** and **$0.10 (ETH, 3)**.

### 2.3 CU

| Measurement | view_margin | view_liquidation_price | view_margin_for_asset | view_funding | view_bbo |
|---|---|---|---|---|---|
| LiteSVM, top-level ix, 1-position isolated BTC trader (this spike) | **13,598** | **27,601** | **7,821** | **8,961** | **227,280** |
| Mainnet CPI by program `5egYK4ANTmJqiN5PjaE7UMaaXwhxMDnRfYWU6JeoCjMn`, units inside Hawkeye | 13,146–13,218 (n=4, e.g. tx `516YUG1XtDi84qu3HFSCktGKeZTEK6TqrB3EDkC85ffqHKPwv4NwTcopxbUzGdJCGAPWxPc5yiAdg8hagzPuHT1b`) | – | – | – | 69,719–392,392 (median 236,213; n=60, mostly Flicker TWAP) |

CPI overhead is charged to the caller (about 1K CU invoke plus account serialization). Budget **15K for view_margin** and **30K for view_liquidation_price** per call. Cost grows with position count, so cap the number of positions we accept or budget per position. **Keep `view_bbo` out of hot paths.**

### 2.4 How Airbag's program CPIs a view and parses it

This is implemented and host-compiled in `harness/src/onchain.rs` (`cpi_view_margin`, `cpi_view_liquidation_price`, `parse_view_margin`, `parse_view_liquidation_price`, `verify_trader_account`). The parsers and the trader-account check are exercised on real bytes in `harness/tests/hawkeye_views.rs`. The steps are:
1. Check `hawkeye_program.key == RiSeVw3…` and `phoenix_program.key == EtrnLz…`.
2. Build an `Instruction` with every account read-only: `[phoenix, global_config, gti.., atb.., perp_asset_map, trader]`. The data is the 8-byte discriminant, plus `asset_id u32 + 4 pad` for the asset views.
3. Call `solana_cpi::invoke`. No signer seeds are needed.
4. **Immediately** call `get_return_data()`. Any later CPI that sets return data (the pm-AMM swap, Phoenix orders) overwrites it, so run Hawkeye *before* the pm-AMM swap inside `buy_claim`.
5. Require `program_id == Hawkeye`, the exact length (112 or 56), the magic and `version == 1`, then read fields at fixed offsets.

Rise ships a typed Pinocchio helper, `phoenix_rise_ix::cpi::hawkeye::ViewMargin::invoke_and_decode` (feature `cpi`, Pinocchio 0.9). For an Anchor 1.x program, the self-contained `onchain.rs` path avoids pulling Pinocchio types into Anchor.

---

## 3. Flight (builder codes)

Sources: rise `rust/ix/src/flight/{constants,proxy_instruction,register_builder,onboard_trader,set_onboarder_signer,update_fee}.rs`, `ts/src/flight/README.md`, `ts/src/flight/accounts/{GlobalState,BuilderState}/codec.ts`; docs `builder-codes.md` and `phoenix/matching-engine/fees.md`.

### 3.1 `proxy_instruction`

**Data.** It is `disc("proxy_instruction") = 189a38686a082307` followed by the inner Phoenix instruction data verbatim. The inner data is `disc("place_market_order") = 5a76c0fcc0632791` plus the Borsh `OrderPacket`.

The fee-override variant is `disc("proxy_instruction_with_fee_override") = e1ed657f8611a744`, then `0x01`, then `u64 fee_bps`, then the inner data.

**Accounts, in order:**
1. `flight_global_state` = PDA(Flight, [PHOENIX_ID, "global_state"]), read-only. On mainnet this is `8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5`.
2. Phoenix program.
3. `builder_authority`, read-only.
4. `builder_trader_account`, writable. Fees accrue here.
5. `builder_state` = PDA(Flight, [PHOENIX_ID, builder_authority, "builder_state"]), read-only.
6. `trader_wallet`, the signer.
7. The inner Phoenix accounts, verbatim.
8. Only when a **position authority** (not the owner) signs: `collateral_transfer_authority` = PDA(Flight, ["collateral_transfer_authority", PHOENIX_ID]), followed by the writable permission PDA ["permission", phoenix_root_authority, that PDA]. The program fails closed if this tail is missing.

The inner `place_market_order` accounts are `[phoenix, log_authority GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS, global_config (w), trader (s), trader_account (w), perp_asset_map, gti.. (w), atb.. (w), orderbook (w), spline_collection (w)]` (rise `rust/ix/src/market_order.rs`).

**Mainnet evidence.** Tx `5ggEfTnjk5UVYRapoh1y7oLQRzR8XXx2mr68sR2oMMbcqj73rZBq1CnCqkeAZH79qyLcL3R8FHoUbLQRf6TgxMWR` (slot 471,517,427) is an isolated BTC market order routed through Flight. The fee payer `H9xURRqqPLc7QNaRZPC4onpKbUdpXexEPcxkCQxFsYr7` is that builder's registered onboarding key, so the builder's backend sponsors gas. The user wallet co-signs. The steps are:
1. 2× ComputeBudget.
2. Phoenix `transfer_collateral` (parent → isolated child): 21,411 CU.
3. **Flight `proxy_instruction(place_market_order)`**: 283,701 CU. Inside it, the Phoenix `place_market_order` CPI took 216,090 CU, and a second Phoenix CPI, `transfer_collateral` of 99,397 quote lots (the builder fee), took 27,340.
4. Phoenix `transfer_collateral_child_to_parent`: 15,142 CU.

Transaction total: **320,554 CU**, all signed by the user wallet. This shows Flight composing with other top-level instructions, and the builder fee being paid as a direct payment in the same transaction.

### 3.2 Builder registration and fee

- `register_builder`:
  - Data: `6dc76d244fef68ad` + `trader_pda_index u8` + `subaccount_index u8` + `fee_bps u64`.
  - Accounts: `[global_state, phoenix, builder_authority (w, s), builder_trader_account (w), builder_state (w), system]`.
  - The builder needs its own Phoenix trader account, where fees accrue. Docs recommend a fresh wallet. Registration can also be done on the Flight dashboard `flight.phoenix.trade`.
- **Fee cap.** Mainnet `global_state.max_fee_cap_bps` is **10** (rpc `getAccountInfo 8nccjm9j…`, decoded with rise `ts/src/flight/accounts/GlobalState/codec.ts`). The global-state authority is the Phoenix risk authority `8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR`.
- The builder in the transaction above charges **5 bps**. Its authority is `ALsag6ZEbdv1i7jKjWfB1qVRVCVS9QqXT6phjCSLuw1Z` and its builder state `CjLuk1hCn5m8FW9Q2EFXweZzeMVTKNydtg727dGUSDyd` decodes as status 1 (active), `onboarder_signer` = the fee payer above, 6,995 onboardings remaining.
- `update_fee` changes the fee.
- **Payment timing** (docs `builder-codes.md`):
  - **Market orders pay the builder directly in the same transaction.**
  - Resting limit fills and conditional orders become pending payments, sent T+1 as escrow requests that the builder claims with `AcceptEscrowRequest`.

### 3.3 Onboarding new traders

- **API path, no referral code:**
  1. `POST /v1/exchange/build-register-ixs`, then `POST /v1/exchange/send-register-ixs`.
  2. Phoenix's onboarder co-signs, and the API simulates to make sure Phoenix pays no lamports.
  3. It registers `pda_index 0`, `subaccount 0`. The trader authority does not need to sign, and the authority can be a PDA. (docs `sdk/register.md`, `builder-codes.md`)
- **Flight path:** `onboard_trader` (disc `b3f1ade18fe6028e`) is signed by the builder's onboarding key (set via `set_onboarder_signer`) plus a fee payer. The user's wallet does not sign. It registers the cross account and enables trading, and uses one of the builder's onboarding allowance.
  - The builder state stores `onboarder_num_onboarding_remaining` and maker/taker fee discounts (rise `ts/src/flight/accounts/BuilderState/codec.ts`).
  - Allowance top-ups and fee discounts are by request on Discord.
- The exchange is still `gated: true` (api `/v1/view/exchange/status`). A plain `RegisterTrader` leaves the account frozen until a delegated onboarding signature activates it (fills.json research, rise `programs/trader-onboarder`).
- A "cold" activated trader can place market orders immediately. Limit orders need cold activation (api `/v1/trader/state` capabilities).

### 3.4 Open + Airbag in one transaction

No CPI from Airbag into Phoenix is needed:
- The Flight order and `buy_claim` are sibling top-level instructions signed by the same wallet.
- `buy_claim` runs after the order, so a Hawkeye read inside it sees the post-trade position.

| Part | CU |
|---|---|
| Flight order (with optional isolated transfer and sweep) | ~0.32M (mainnet measurement above) |
| buy_claim (pm-AMM swap 0.61–0.625M, plus Pyth, escrow and math) | 0.70–0.73M (PLAN estimate; worst case). The sibling `spikes/pm-amm/INTERFACE.md` measures the swap at 188–192K with no pending accrual and up to 701K when it pays the accrual |
| Hawkeye `view_liquidation_price` + `view_margin_for_asset` | ~0.04M |
| **Total** | **≈ 1.06–1.10M of 1.4M** |

The transaction needs v0 with an address lookup table: about 16 Phoenix/Flight accounts, plus pm-AMM, Pyth, Hawkeye and Airbag accounts. `harness/tests/fixture_flows.rs::flight_proxy_market_order_composes_with_another_instruction` exercises a Flight order plus another instruction on mainnet Flight/Phoenix bytecode (see §8.2).

---

## 4. Trader accounts, Radar data, authority rules

### 4.1 Addresses and layout

- **Trader account:** PDA(Phoenix, `["trader", authority, [pda_index, subaccount_index]]`) (rise `rust/core/src/tx_builder.rs::trader_pda`). The harness re-derives it for a real account (`trader_header_binding_matches_manifest`).
- `pda_index` (the "portfolio") must be 0 while the exchange is gated. `subaccount_index` 0 is the cross account (32–128 positions, default 128). Indexes 1..=100 are isolated accounts (`max_positions = 1`, one position each). Sources: docs `sdk/accounts.md`, `phoenix/collateral-and-accounts/accounts.md`, rise `rust/ix/src/flight/register_builder.rs` ("1-100 for isolated margin").
- **Header** (224 bytes; rise `rust/accounts/src/trader/mod.rs`):

  | Offset | Field |
  |---|---|
  | 0 | discriminant = `sha256("account:trader")[..8]` = `296149696ed67009` |
  | 8 | sequence (16 B) |
  | 24 | key (32 B) |
  | **56** | **authority** (32 B) |
  | 88 | quote_lot_collateral (i64) |
  | 96 | capability flags (u32) |
  | 112 | max_positions (u32) |
  | 116 | preference bits (u32; DisableCollateralSweep etc.) |
  | **120** | **position_authority** (32 B) |
  | 154 | pda_index (u8) |
  | 155 | subaccount_index (u8) |
  | 192 | last_deposit_slot |

  After the header come a 16-byte position-map header (`len`, `capacity`) and 40-byte entries. An isolated account is 224 + 16 + 40 = **280 bytes**; a 32-slot cross account is 1,520.
- **Escrow account:** PDA(Phoenix, `["escrow", authority]`). **Permission account:** PDA(Phoenix, `["permission", permission_authority, delegated_key]`), 168 bytes (rise `rust/ix/src/constants.rs`, `rust/accounts/src/permission.rs`).

### 4.2 Off-chain reads for the Liquidation Radar

These are public and need no auth; authenticated sessions get higher limits (docs `sdk/ws-api-best-practices.md`).

| Need | Endpoint | Notes |
|---|---|---|
| Every subaccount of a wallet: collateral, positions, margins, escrow requests, capabilities | `GET /v1/trader/state/{authority}` | One call per wallet (sample verified) |
| One trader account with per-position **liquidationPrice**, entry, size, margins, riskTier | `GET /v1/view/trader/{trader_pda}` | API liquidation price matched Hawkeye to $1 on the sample |
| Live updates | WebSocket `wss://perp-api.phoenix.trade/v1/ws` | Channels `traderState {authority, traderPdaIndex}`, `market {symbol}`, `allMids`, `fundingRate`, `orderbook`, `trades`, `candles` (docs `api/websocket.md`) |
| Liquidation history per wallet | `GET /v1/users/{authority}/liquidation-history` | Returns liquidatee or liquidator, side, size, price, positionClosed and signature |
| Market liquidations | `GET /v1/trades/{symbol}/fills?startTime&endTime&limit=10000&cursor` | `instructionType` includes `LiquidateViaMarketOrder` |
| Mark price, OI, funding | `/v1/market/{sym}/mark-price`, `/v1/market/{sym}/stats`, `/v1/funding/{sym}/rates` | `/v1/candles` also carries mark OHLC (`markOpen/High/Low/Close`) |
| Authoritative on-chain numbers | `simulateTransaction` of a Hawkeye view | Rise TS `client.rpc.hawkeye.viewLiquidationPrice(...)`, Rust `PhoenixHawkeyeClient` |

There is **no public "list all traders" endpoint**. A board of at-risk accounts needs one of these:
- (a) Decode liquidation fills and their transactions.
- (b) Scan trader accounts with `getProgramAccounts` (memcmp on discriminant `296149696ed67009`) on a paid RPC or Yellowstone, then compute health with the Rise SDK margin math or Hawkeye simulation.
- (c) Opt-in wallets only.

Ellipsis's own `perps-observatory` repo ("wallet discovery, and trader profiling") is a reference worth reading before building (b).

### 4.3 Authority rules

Source: docs `phoenix/collateral-and-accounts/accounts.md`, rise builders, and the harness tests in §8.2.
- **`DepositFunds`, `WithdrawFunds`, `DelegateTrader`, `RegisterTrader`/`SyncParentToChild` are authority-only.** A `position_authority` can trade, cancel and manage stops and conditionals, but **cannot deposit or withdraw**.
- **Exception:** `DepositFunds` accepts an optional **permission account**. A wallet or PDA that holds the user-granted `DEPOSIT_PERMISSION` (1 << 12) may deposit into the user's account (§5.3).
- `WithdrawFunds` has no permission slot (rise `rust/ix/src/withdraw_funds.rs`).
- `DelegateTrader` (disc `03a4c06a775b7ae0`):
  - Accounts: `[phoenix, log, global_config, trader_wallet (s), trader_account (w), new_position_authority]`.
  - It sets a single `position_authority` per trader account, and syncing a child copies the parent's.
- `TransferCollateral` (parent → child) and `TransferCollateralChildToParent` (the sweep) can be signed by the position authority in some cases (docs). The sweep is permissionless unless `DisableCollateralSweep` is set (rise `rust/accounts/src/trader/preferences.rs`).
- Known permission bits (rise `ts/src/core/permissionInstructions.ts`, `ts/src/flows.ts`):

  | Bit | Name | Granted by |
  |---|---|---|
  | 1 << 4 | `TRADER_ONBOARDING` | The risk authority, to Phoenix's onboarder `EzkM8Y…` (rpc: permission `6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr`, 95,992 uses left) |
  | 1 << 7 | `TRADER_MANAGEMENT` | |
  | 1 << 8 | `ALLOW_ESCROW_REQUEST` | |
  | 1 << 9 | Escrow upsert (name not in the SDK) | Phoenix's payout wallet holds it, from the risk authority |
  | 1 << 12 | `DEPOSIT_PERMISSION` | |
  | 1 << 13 | `POSITION_AUTHORITY_PERMISSION` (used by TWAP) | |

  `set_permission` also takes `expires_at_timestamp: Option<i64>` and `allowed_signer_actions: Option<i64>`, so a grant can be time-boxed and use-capped.

### 4.4 Ember wrap, deposits and withdrawals

Sources: docs `phoenix/collateral-and-accounts/collateral.md` (parameters as of 2026-11-12); rise `rust/ix/src/ember_deposit.rs`, `rust/ix/src/deposit_funds.rs`.
- Mints: wallet USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, Phoenix USDC `PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A`.
- **Ember `deposit`** (disc `f223c68952e1f2b6` + amount u64):
  - Accounts: `[owner (s), ember_state, usdc_mint, phoenix_mint (w), owner_usdc (w), owner_phoenix_usdc (w), ember_vault (w), token_program]`.
  - `ember_state` = PDA(Ember, [PHOENIX_ID, "state"]) and `ember_vault` = PDA(Ember, [PHOENIX_ID, "vault"]).
  - Ember wraps 1:1 and costs about 10.2K CU.
- **Phoenix `deposit_funds`** (disc `ca2734d33514fa58` + amount u64):
  - Accounts: `[phoenix, log, global_config (w), signer, signer_phoenix_usdc (w), trader_account (w), global_vault (w), token_program, gti.. (w), atb.. (w), (permission (w))]`.
  - The global vault for PhUSD is `csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu`, and the USDC deposit cooldown is 0 slots.
  - It costs about 11.4K CU by CPI (Flame transactions in §5.3).
- **Withdrawals:**
  - They draw on an exchange-wide budget (max 2,000,000 USDC, refilled at 450 USDC per slot) and are queued FIFO when the budget is short (queue account `3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K`).
  - Fees: 0.50 USDC for an immediate withdrawal, up to 0.50 USDC when queued, 0 for native SOL.
  - Withdrawing uses the 70% `upnlForWithdrawals` factor on positive uPnL (api market `riskFactors`).
- Spot collateral: native SOL and cbBTC count at 80% (caps 1,000 SOL / 1 cbBTC per trader).

---

## 5. Escrow requests and deposit permission

### 5.1 Escrow accounts and request semantics

Sources: rise `rust/accounts/src/escrow.rs`, `ts/src/core/ixBuilders/{CreateEscrowRequest,AcceptEscrowRequest}`, `rust/ix/src/cpi.rs` (`AcceptEscrowRequest`), `programs/example-program/src/claim_escrow.rs`, `programs/example-program/tests/escrow_claim.rs`, the fixture `escrowCashRequest` in `rust/litesvm-test/test-fixtures/default-localnet.json`, and rise `rust/CHANGELOG.md` (v0.7.x–v0.9.3, 2026-10-26 → 11-05).

**Escrow account**, PDA `["escrow", receiver_authority]`:
- A 104-byte header (`authority`, `funder_key`, sequence, `len`, `capacity`), then `capacity × 896`-byte requests.
- `create_escrow_account` (disc `9293e12f33407001` + `capacity u64`): accounts `[phoenix, log, global_config, payer (w, s), receiver_authority, escrow (w), system]`.
- **Anyone can pay to create it for a receiver.** Phoenix's payout wallet does this on mainnet with capacity 5.

**Request** (896 bytes):
- `sender_authority`, sender and receiver pda/subaccount indexes, `expiration_offset` (0 = never), `sequence_number`, `initial_slot`, and up to 4 actions.
- Because each request names a `receiver_subaccount_index`, the layout allows targeting an isolated subaccount directly. This is unverified: the mainnet payouts observed all target subaccount 0.
- Actions: `Noop` (0), `Cash` (1, amount in quote lots), `LockedDeposit` (2, quote lots). A locked deposit stays in the account until losses, fees or funding consume it, so it works as a CEX-style margin voucher (rise CHANGELOG v0.7.0).
- `Unknown` kinds must not be accepted blindly (rise CHANGELOG, TS v0.8.x).

**`create_escrow_request`** (disc `74a4ecccbb84c3db`):
- Data: 4 index bytes, then `Option<u64> last_valid_slot`, then `Vec<action>`, where each action is `kind u8 + amount u64 + 128 pad`.
- Accounts: `[phoenix, log, global_config, sender_wallet (s), sender_trader_account, permission (w), receiver_wallet, receiver_trader_account, receiver_escrow (w), perp_asset_map, gti.. (w), atb.. (w)]`.

**`upsert_escrow_request`** (disc `d538565d2267a063`):
- Same accounts. Data: 4 index bytes + one action.
- It **adds to the existing request from the same sender**.
- On mainnet, three daily Cash upserts from Phoenix's payout wallet, 25,374 + 28,990 + 20,724 (Nov 10–12), equal exactly the trader's pending request of 75,088 quote lots shown by `/v1/trader/state`.
- The three transactions are in the escrow PDA history of the sample trader (rpc `getSignaturesForAddress HKscWhQ1QHe3j5VpP5aekukRTX1UHoX4due9Lc9wbSFy`):
  - `3wT4iacXKYM4YajmJRiuh8tRFhtYj47Y3fy8hSny4jPdLrxBijQ2E1kfqjYvpZTCGX8cQJtmmuP3BDdFMdV3EfPF`
  - `cYBuiCBeaGbgugsif5VBncRG7v2hsFWF8Hr5qsjUx1Ri2kdrc1htXwDgC2EzrJHPnVCGa4ef1XEuocseS6GqSdA`
  - `5YCeSq6CFXcCmkjKo61MdSp4ZTMkCWcodS5q4owfJETVcu93JGcYZ8xQffEh18acoc89xnVfuSwc4Vtzu5934UCe`
- Each transaction is `[ComputeBudget, create_escrow_account(capacity 5), upsert_escrow_request(Cash)]` × 2 receivers, signed only by the payout wallet.

**`accept_escrow_request`** (disc `b6293ee3e4af1689`, no params):
- Accounts: `[phoenix, log, global_config, sender_wallet, sender_trader_account (w), receiver_wallet (s), receiver_trader_account (w), receiver_escrow (w), perp_asset_map, gti.. (w), atb.. (w)]`.
- `receiver_wallet` must be the receiver's authority **or its position authority**. That is why a program PDA set as position authority can claim by `invoke_signed` (rise CHANGELOG v0.9.3; example `claim_escrow.rs`).
- **Collateral moves at accept, not at create.** The sender is debited and the receiver credited (fixture test asserts `sender_before - sender_after == amount`). The sender must therefore still be solvent at accept time.
- `cancel_escrow_request` (disc `ca1aa3ef20085502`) exists.

### 5.2 Who may send

There are two observed models:
- **Receiver-granted: `ALLOW_ESCROW_REQUEST_PERMISSION` (1 << 8).**
  - The receiver signs `set_permission` on PDA ["permission", receiver, sender]. The sender passes that PDA to `create_escrow_request`.
  - Evidence: the fixture `escrowCashRequest` (receiver `taker0` signs `set_permission` with bits `0x100`) and rise TS `buildGrantEscrowPermissionFlow` / `buildRevokeEscrowPermissionFlow` (`ts/src/flows.ts`).
- **Protocol-granted: bit 1 << 9.**
  - Mainnet permission `2F2L9qrAzJZazvpxNRoNrdGHQTdWRZG2EHMzYpVomzhi` has authority = risk authority `8wTcJd…`, user = Phoenix payout wallet `3YEzhoty9QzpeMrP1stVVmTjJw4Ef3druJK29X4Bk7FH`, bits `0x200`, no expiry, unlimited actions.
  - That wallet `upsert`s Cash requests to arbitrary receivers without any receiver grant (rpc `getAccountInfo`, tx history above).
  - **Only Ellipsis can grant this**, and the SDK does not name the bit.

The sender in both models is a **Phoenix trader account with collateral**: the funds come out of `sender_trader_account` at accept. Airbag would therefore need an activated vault trader account, which requires Phoenix's onboarding co-sign.

### 5.3 Deposit permission: the better Catch primitive

**Grant.** The user signs once:
- `create_permission`:
  - Disc `beb61aa49cdd0800`.
  - Accounts: `[phoenix, log, payer (w, s), permission_pda (w), user, delegate, system]`.
- `set_permission`:
  - Disc `467e29c2f5bd8008`.
  - Data: `u64 bits = 1 << 12`, `Option<i64> expires_at`, `Option<i64> allowed_signer_actions`.
  - Accounts: `[phoenix, log, permission_pda (w), user (s), delegate]`.

Layouts come from rise `ts/src/core/permissionInstructions.ts`.

**Use.** The delegate signs `deposit_funds` with `trader_account` = the user's account and the permission PDA as the last account. Tokens leave the **delegate's** PhUSD account and credit the **user's** collateral.

**Mainnet proof: the Flame program `FLameGi7…` does this by CPI from its proxy PDA.**
- Tx `593gbMQAYr3LqaEbvD1vJpc5pffuxqdayE3HL48PbBK2Q1x9rE73kQ7AXUNFoLNhh84SmR1DzMs4Xr2ux6CxFneS` (slot 471,530,178):
  1. Phoenix `deposit_funds` by CPI with `trader_wallet` = Flame proxy PDA `736dgJsQ…`, `trader_account` = the user's account `8V1aFrNm…` (whose header authority = the user `7YGiFU6o…`), and permission `jmHfPsyB…`.
  2. The permission has authority = the user, user = the proxy PDA, **bits `0x1000`**, no expiry, unlimited.
  3. Costs: Ember 10,227 CU, `deposit_funds` 11,460 CU, Flame total 56,731 CU.
- A second transaction, `4SKEYZyBm78Tr7yxD4oQvwb8HFABmJeWVg2UysGZe5svdFjeqNboqzqrseX7w2LmCkDv7C1Q7JpuxSzMDBGDJNDJ` (slot 471,518,112), shows the same pattern.

Both are from rpc `getSignaturesForAddress FLameGi7…` then `getTransaction`.

**Tested on mainnet bytecode** (§8.2):
- A delegate holding the permission can deposit into the user's cross account **and directly into the user's isolated subaccount** (the permission is keyed by the authority). `deposit_funds` costs 11,050 CU.
- The delegate cannot withdraw from the user's account.
- It is locked out after the user sets the bits to 0.
- A plain position authority without the permission cannot deposit.

**Why it beats escrow for Catch:**
1. No Phoenix trader account is needed for the vault, so no onboarding co-sign.
2. No Ellipsis permission is needed.
3. No acceptance step and no position-authority delegation are needed.
4. Funds go one way only, into the user's own account.
5. About 25K CU per payout.

---

## 6. Mark price, liquidation, maintenance, funding

**Mark price.** Docs `phoenix/margin-and-risk/mark-price.md`: the median of three components:
1. The adjusted oracle price: spot oracle plus a smoothed basis.
2. The book price: the median of best bid, best ask and last trade.
3. The exchange price: a weighted median of external perp prices.

This damps wicks, so **Pyth touches and Phoenix liquidations differ by a basis**. That is why the red-team rule says "Pyth-touch odds, not liquidation odds". Hawkeye's `view_bbo` returns `mark_price_ticks` and `index_price_ticks` with their last-update slots. In the snapshot the BTC mark was 62,040 and the index 62,049 (`harness/results/hawkeye_views.json`).

**Risk tiers.** Docs `liquidations.md`, `margin-math.md`, `account-health.md`. Initial margin = notional / max leverage for the size tier. The other thresholds are fractions of initial margin, per market (api `/v1/view/exchange/market/{sym}`, 2026-11-20):

| Market | Max leverage (tier 1) | Initial | Cancel | **Maintenance (liquidation)** | Backstop | High-risk (ADL) | Max liquidation size | OI cap | Max funding / hour |
|---|---|---|---|---|---|---|---|---|---|
| SOL | 25x | 4.0% | 3.0% (75%) | **2.0%** (50%) | 0.8% (20%) | 0.4% (10%) | 5,000 SOL (500,000 lots) | 321,646.84 SOL | 0.214% of mark |
| BTC | 40x | 2.5% | 1.75% (70%) | **1.25%** (50%) | 0.5% (20%) | 0.25% (10%) | 7.3507 BTC | 735.0672 BTC | 0.238% |
| ETH | 25x | 4.0% | 2.8% (70%) | **2.0%** (50%) | 0.8% (20%) | 0.4% (10%) | 241.464 ETH | 24,146.424 ETH | 0.241% |

Tier 2 starts just above the OI cap at 1x leverage, so these markets effectively have a single tier. Positive uPnL counts 100% for risk and 70% for withdrawals. Taker fee is 3.5 bps and maker 0.5 bps (FX is 1/10 of that).

**Liquidation.** The sequence is:
1. Market liquidation (`LiquidateViaMarketOrder`). It may be **partial**, must improve health or close the position, and respects `maxLiquidationSize`.
2. Backstop transfer.
3. ADL.

Spot collateral (SOL, cbBTC) can be auto-sold first when projected USDC debt exceeds 50% of the discounted spot value.

**Liquidation price** (single position). Solve `C + U_other + q·(P − P_entry) = M_other + f_maint·|q|·P / L` (docs `margin-math.md`). For the harness trader:
- Inputs: C = 74.2456, funding −0.0059, q = +0.0076 BTC, entry 64,328.89, L = 40, f = 0.5.
- Result: P = 55,251.2. Hawkeye returned 55,251 ticks ($1 per tick), and the API returned $55,250.00.

**Funding.** Docs `phoenix/margin-and-risk/funding-rate.md`:
- It settles hourly.
- The 8h rate is `F = m·[P + clamp(I − P, −R, R)]` with crypto I = 0.01%, R = 0.05%, m = 1, so zero premium means about 0.00125% per hour, longs paying.
- The hourly payment is capped at the per-market max above.
- Observed hourly rates were 0.00123–0.00137% for SOL, BTC and ETH (`market-snapshot.json`).

---

## 7. Market snapshot (24h to 2026-11-20 00:11Z)

From `market-snapshot.json` (api `/v1/view/exchange/market`, `/v1/market/*/stats`, `/v1/candles`, `/v1/trades/*/fills` with all cursor pages, `/v1/view/orderbook`, `/v1/funding/*/rates`):

| | SOL | BTC | ETH | Total |
|---|---|---|---|---|
| Mark | $73.19 | $62,034 | $1,759.4 | |
| Open interest (one side) | 28,235 SOL ($2.07M) | 26.22 BTC ($1.63M) | 264.9 ETH ($0.47M) | **$4.16M** |
| 24h volume (candles / fills) | $6.00M / $6.13M | $14.63M / $15.13M | $2.20M / $2.29M | **$22.8M / $23.6M** |
| Fills (24h) | 8,379 | 8,894 | 3,234 | |
| Liquidation fills / transactions | 31 / 21 | 65 / 57 | 3 / 2 | **99 / 80** |
| Liquidation notional | $45.9K (largest fill $22.3K) | $245.4K (largest $145.2K) | $15.1K | **$306.3K** |
| Spread | 1.37 bps | 0.16 bps | 0.57 bps | |
| Depth ±0.5% (bid / ask) | $1.90M / $1.91M | $2.40M / $2.41M | $1.46M / $1.65M | |

**Most liquidations hit isolated subaccounts.** In 20 sampled liquidation transactions from the window, the liquidatee was an isolated subaccount (`subaccount_index` 1–3) in **15** and a cross account in **5**. Method: `LiquidateViaMarketOrder` fills → `getTransaction` → read the header byte at offset 155 of each Phoenix trader account in the liquidation ix. So a Catch deposit into the cross account does **not** protect most positions. It must reach the isolated child. A `DEPOSIT_PERMISSION` holder can deposit **directly into the isolated subaccount**, verified on mainnet bytecode (§8.2), so Route A Catch targets the account that holds the covered position.

The exchange is `active`, `gated: true` and `withdrawalsAvailable: true`. Liquidations cluster in BTC at 40x, where the line sits about 1.25% away, consistent with the red team's 75 transactions / $292K the day before. Fill types also include `ExecuteStopLoss`, `ExecuteConditionalOrders`, `UncrossCrank` (spline crossing) and `PlaceMarketOrderDelegated`.

---

## 8. LiteSVM harness (`./harness`)

Without Surfpool or Agave, the harness loads the **mainnet ELF bytes** (ProgramData[45..], the same method as rise `rust/litesvm-test/src/programs.rs`) into LiteSVM 0.16.0. That LiteSVM uses the mainnet feature set and the upgradeable loader.

Run it:

```bash
cd spikes/phoenix/harness
python3 scripts/dump_programs.py            # Phoenix, Hawkeye, Ember, Flight ELFs (cached by deploy slot)
python3 scripts/dump_fixtures.py            # one-slot account snapshot of a real trader with an open position
cargo test -- --nocapture                   # 2 unit + 6 Hawkeye-view + 3 fixture-flow tests
```

The dump scripts are read-only and use only the Python stdlib. Use `--trader-account <PUBKEY>` to pin a trader; otherwise one is discovered from recent public fills. The Hawkeye tests use a single `getMultipleAccounts` call, so every account comes from one bank slot. The current snapshot is at slot 471,531,826 (`harness/fixtures/manifest.json`).

### 8.1 Hawkeye views on a real trader (`tests/hawkeye_views.rs`): 6/6 pass

The trader is an isolated BTC long (subaccount 1): 0.0076 BTC, entry 64,328.89, collateral 74.2456 USDC.

- **Layout.** Return-data program = Hawkeye. Sizes are 112 / 56 / 128 / 48 / 64 bytes. Magic and version = 1 checked through the Rise SDK decoders.
- **Identities, exact:**
  - effective = collateral + discounted uPnL + unsettled funding.
  - free = effective − initial.
  - maintenance, cancel, backstop and high-risk = initial × the market's bps (±1 lot).
  - `is_liquidatable` ⇔ effective < maintenance.
  - Asset uPnL = position value + virtual quote position.
- **Cross-checks:**
  - Hawkeye collateral = the trader header's `quote_lot_collateral` = the API `collateralBalance`.
  - `base_lots` and `virtual_quote_lots` = the position entry decoded from the trader account.
  - Liquidation price within 0.1% of the API value (actual gap $1).
  - Mark within 1% of the API mark.
  - `status = found` and `side = long`, with liquidation below mark.
- **Our parser.** `onchain::parse_view_margin` / `parse_view_liquidation_price` equal the SDK decoders field by field. They reject the wrong program ID, a truncated buffer and a flipped magic.
- `onchain::read_trader_header` reads the authority, indexes and collateral. The PDA re-derivation `["trader", authority, [pda, sub]]` equals the account key.
- **CU:** the table in §2.3.

Limitation: this measures Hawkeye as a top-level instruction. CPI adds the caller-side invoke and serialization overhead; on mainnet the units inside Hawkeye are the same order (13.1–13.2K). Building an SBF caller needs `cargo-build-sbf`, which is not installed. `harness/src/onchain.rs` type-checks the CPI path on the host.

### 8.2 Fixture flows on mainnet bytecode (`tests/fixture_flows.rs`)

**3/3 pass.** Results are in `harness/results/fixture_flows.json`.

These tests use Phoenix's own LiteSVM localnet fixture (`phoenix-rise-litesvm-test` 0.10.2). It builds a fresh exchange (markets, oracle, funded actors `taker0` and `taker1`) inside LiteSVM, but loads the **mainnet** ELFs from `fixtures/programs/*.so`:
- Phoenix: deploy slot 471,017,960, sha256 `302004ae…`.
- Ember: 395,020,704.
- Hawkeye: 466,314,629.
- Flight: 454,308,634.

Only keypairs derived from the fixture's public seeds sign.

**Deposit permission, the Catch primitive.** `taker0` is the user and `taker1` is the authorized depositor, standing in for Airbag's catcher PDA.

| Step | Result on mainnet bytecode |
|---|---|
| `deposit_funds` into the user's account with no permission | **Rejected** `IncorrectAuthority` |
| User signs `create_permission` + `set_permission(1 << 12)` | OK, 21,911 CU (15.2K + 6.7K) |
| Depositor wraps USDC with Ember | OK, 10,225 CU |
| Depositor `deposit_funds` into the user's **cross** account with the permission | **OK**, user collateral **+7.000000**, depositor's own trader account unchanged, **11,050 CU** |
| Same permission, deposit into the user's **isolated** subaccount (user registered and synced subaccount 1 first) | **OK**, isolated collateral **+7.000000** |
| Depositor tries `withdraw_funds` from the user's account | **Rejected** `IncorrectAuthority` |
| User sets the bits to 0, depositor deposits again | **Rejected**: "Permission account does not have deposit permission" |
| User delegates **position authority** to the depositor, no permission | **Rejected** `IncorrectAuthority`: a position authority cannot deposit |

**Escrow** (fixture action `escrowCashRequest`, then our accept):

| Step | Result |
|---|---|
| `create_permission` (payer), then receiver `set_permission(1 << 8)` | OK, 15,204 + 6,712 CU. Asserted that the **receiver** signs and the bits equal `ALLOW_ESCROW_REQUEST_PERMISSION` |
| `create_escrow_account` (payer pays, capacity 4) | OK, 16,832 CU |
| Sender `create_escrow_request(Cash 2.5 USDC)` | OK, 11,713 CU; no collateral moved yet |
| A stranger signs `accept_escrow_request` | **Rejected** `IncorrectAuthority` |
| Receiver delegates position authority to a fresh key, which signs `accept_escrow_request` | **OK**, 18,380 CU; receiver **+2.5**, sender **−2.5** (moved at accept) |

**Flight.**
1. The test inits Flight and registers builder `stopLossTaker` at 10 bps.
2. `taker0` sends one transaction: `[SetComputeUnitLimit, Flight proxy_instruction(place_market_order BTC bid 25 lots), System transfer]`.
3. Result: **OK**. The builder received **241,284 quote lots (10 bps)** in the same transaction. Flight's top-level cost was 105,263 CU against the fixture's thin book, versus 283,701 CU on the mainnet book in §3.1.
4. This shows Flight places no restriction on other top-level instructions in the same user-signed transaction.

**Fixture caveats.**
- The fixture exchange uses a 150-slot deposit cooldown and funds actors at slot 0. Without a warp to slot 351, both `accept_escrow_request` and Flight's builder-fee `transfer_collateral` fail with `WithdrawDepositCooldownActive` (0x9103).
- Mainnet's USDC deposit cooldown is 0 slots (docs `collateral.md`), but **the program enforces any configured cooldown on collateral leaving a trader**. If Phoenix ever raises it, Catch deposits still work, but an escrow sender or the user's follow-up transfers could be delayed.
- The fixture's authorities are test keys, so the bit 1 << 9 risk-authority path was not exercised. It is evidenced by mainnet data only (§5.2).

---

## 9. Recommended integration design

### 9.1 Liquidation Radar (off-chain, P2)

**Input:** a wallet (Privy session or pasted address).
1. Read `GET /v1/trader/state/{authority}` once, then subscribe to WebSocket `traderState {authority, traderPdaIndex: 0}`.
2. For each subaccount with positions, read `GET /v1/view/trader/{trader_pda}` for `liquidationPrice` and margins, and `market {symbol}` for the mark.
3. Optionally confirm with a read-only `simulateTransaction` of Hawkeye `view_liquidation_price`. This needs no signature and any funded fee payer, as Rise's `client.rpc.hawkeye.*` does.
4. Show for each position:
   - the Phoenix liquidation price;
   - distance in % and in calibrated σ for the next weekend or event window;
   - the Pyth price;
   - the **Phoenix-mark vs Pyth basis**;
   - Airbag barriers between mark and liquidation with Pyth-touch odds and the price of cover.
5. Add `liquidation-history` for "times you were liquidated" and the share card.
6. The board of at-risk accounts is opt-in only at first. The fallback is a paid-RPC `getProgramAccounts` scan of trader accounts. Respect API rate limits and back off on 429.

### 9.2 Attached-cover verification (on-chain, in `buy_claim`)

1. **Bind the account.** Call `verify_trader_account(trader, buyer)`. It checks owner = Phoenix, discriminant `296149696ed67009` and `authority (offset 56) == signer`, and requires `pda_index == 0`. Optionally re-derive the PDA. No CPI is needed.
2. **Pin Hawkeye.** Pass Hawkeye's ProgramData and require its `last_deploy_slot` (bytes 4..12) to equal an allowlisted slot in `Config` (466,314,629 today). If it changes, attached mode refuses with "verification unavailable". Wallet-mode cover keeps selling. The allowlist update follows the 24h multisig rule in PLAN.md.
3. **Read before the swap.** Do this before the pm-AMM CPI:
   - `view_liquidation_price(asset)`: require status 1 and side 1 for down-barrier cover (2 for up).
   - `view_margin_for_asset(asset)`: base lots and position value.
   - Budget about 40K CU.
4. **Rules:**
   - Barrier B must lie strictly between the liquidation price and the mark. Use B ≥ liq + buffer for longs, and require the claim to pay *before* the liquidation line.
   - Cap X ≤ k × the maintenance shortfall at B, or ≤ position notional × f.
   - Record `liq_price_at_buy`, `mark_at_buy`, `base_lots` and the Hawkeye deploy slot in `Claim`.
5. Convert ticks with per-asset constants from `Config` (SOL $0.01, BTC $1, ETH $0.10 per tick). Re-verify them against `/v1/view/exchange/market` in CI.

### 9.3 One-tap Open + Airbag (P2)

1. **Order.** A v0 transaction plus an ALT, signed by the user's Privy wallet:
   1. `[CU limit 1.2–1.4M, CU price]`.
   2. Optional `transfer_collateral` to an isolated subaccount.
   3. **Flight `proxy_instruction(place_market_order)`** with Airbag's builder code.
   4. `buy_claim(attached)`.
   5. Optional sweep.
2. **No CPI into Phoenix from Airbag**, so a Phoenix redeploy cannot brick our program. A Flight or Phoenix change can only break the order instruction, which the client SDK rebuilds.
3. **Builder.**
   - Register a fresh builder authority with its own Phoenix trader account (it must be onboarded).
   - Fee ≤ 10 bps (mainnet cap). Suggest 2–5 bps.
   - Market-order fees arrive in the same transaction.
   - Use Flight `onboard_trader` (builder-signed) for new users so the user signs nothing for activation.
4. **CU:** about 1.06–1.10M (§3.4). If the pm-AMM wrapper swap is at the high end, drop the isolated transfer and sweep and use the cross account.
5. Use the Rise TS SDK (`@ellipsis-labs/rise`, Flight client config) to build the order instruction, pinned to an exact version. Treat the Rust crates (`phoenix-rise-ix` =0.10.2) as the reference for any on-chain constants.

### 9.4 Catch v1: user- or session-signed DepositFunds (P2, must-ship)

1. After `prove_touch` pays USDC to the user's wallet, the client asks the session signer to sign `[create PhUSD ATA (idempotent), Ember deposit, Phoenix deposit_funds(trader_account = cross)]`. This is the user's Privy embedded wallet, which is the Phoenix authority if they onboarded with it.
2. For an isolated position, follow with `transfer_collateral` (parent → child). The authority, or a position authority where allowed, signs it.
3. External wallets get a one-tap prompt instead.
4. Costs about 30–50K CU and 0 SOL rent after the first ATA.
5. **Authority-only.** A position authority cannot deposit (§8.2), so session keys must be the Phoenix *authority*, not a delegated position authority.

### 9.5 Native one-transaction Catch (stretch)

There are two routes. Route A is recommended. Route B is the escrow design the PLAN asked about, kept as the partner option.

#### 9.5a Route A: user-granted `DEPOSIT_PERMISSION` (recommended, no Ellipsis grant)

1. **Grant (once, user-signed, at first attached purchase).**
   - `create_permission` + `set_permission(bits = 1 << 12, expires_at = latest claim expiry, allowed_signer_actions = N)`.
   - Delegate = the `AirbagCatcher` PDA (one global PDA; the permission account is per user anyway).
   - The 168-byte permission account costs about 0.002 SOL of rent; we can pay it as the fee payer.
2. **Payout inside `prove_touch`, per Catch-mode claim:**
   1. Transfer X USDC from the reserve to the catcher's USDC ATA.
   2. CPI Ember `deposit` to wrap it into the catcher's PhUSD ATA, signed by the catcher PDA.
   3. CPI Phoenix `deposit_funds` with signer = catcher PDA (`invoke_signed`), `trader_token_account` = catcher PhUSD ATA, `trader_account` = the user's account and `permission` = PDA["permission", user, catcher].
   - This is the Flame pattern, live on mainnet. It costs about 25K CU per catch, so 10+ catches fit in one transaction.
   - Isolated positions: target the isolated subaccount that holds the covered position directly. This was verified with the same authority-keyed permission (§8.2), and it matters because 15 of 20 sampled liquidations were isolated (§7). Record the subaccount index in `Claim` at purchase.
3. **Custody.** The catcher can only deposit: no withdraw, trade or delegate rights (§8.2). Funds land in the user's own account, and the user can revoke at any time.
4. **Fallback.** If the CPI fails (user frozen, permission revoked or expired, Phoenix changed), `prove_touch` pays the wallet instead. Payouts never depend on Phoenix, per PLAN.md's always-on-exit rule.

#### 9.5b Route B: Phoenix escrow requests (PLAN's original stretch; partner option)

1. **Prerequisites:**
   - (i) An Airbag vault **Phoenix trader account** with an off-curve PDA authority. It is activated through `build-register-ixs` / `send-register-ixs`, which requires Phoenix's onboarder co-sign, and funded with the Catch reserve as Phoenix collateral.
   - (ii) A send permission, either:
     - **receiver-granted** `ALLOW_ESCROW_REQUEST_PERMISSION` (1 << 8), with the user signing PDA["permission", user, vault_authority] (rise `buildGrantEscrowPermissionFlow`); or
     - **Ellipsis-granted** bit 1 << 9 from the risk authority, as Phoenix's payout wallet has.
   - (iii) The user's escrow PDA["escrow", user], which the vault can create and pay for (capacity N × 896 bytes).
   - (iv) For same-transaction acceptance, the user must **delegate position authority** to an Airbag `Claimer` PDA (seeds e.g. ["claimer", trader_account], as in rise `claim_escrow.rs`).
2. **Payout inside `prove_touch`:**
   1. CPI `create_escrow_request` (or `upsert_escrow_request`) with a `Cash X` action, signed by the vault PDA.
   2. CPI `accept_escrow_request` with `receiver_wallet` = Claimer PDA (`invoke_signed`).
   - Collateral moves from the vault trader account to the user's account at accept.
   - Without (iv), the request stays pending, and the user claims it in the Phoenix app or Airbag UI, like Flight pending payments.
   - A **`LockedDeposit X`** action instead of Cash would credit a non-withdrawable "margin voucher" that only absorbs losses, fees and funding.
3. **Why it is second best:**
   - It needs a Phoenix-activated vault account holding pooled reserve as Phoenix collateral, so it is exposed to Phoenix freezes, the withdrawal queue and the 0.50 USDC fee.
   - Same-transaction delivery requires the user to hand Airbag **trading** rights (the position authority), which is the custody optics the red team flagged.
   - It needs either a user grant (like Route A) or an Ellipsis grant (bit 9).
   - CU (§8.2, top-level on mainnet bytecode): `create_escrow_request` 11.7K plus `accept_escrow_request` 18.4K per payout, plus `create_escrow_account` 16.8K once per user. That is comparable to Route A, so CU is not the differentiator; trust and prerequisites are.

### 9.6 Phoenix-mark trigger (stretch)

No historical mark is stored on-chain, so a mark-based touch can only be proven **while** the mark is through the barrier, by a keeper racing to submit. Read the mark with:
- `view_margin_for_asset` / `view_liquidation_price` for a specific trader (8–28K CU); or
- the perp-asset-map `MarkPrice` directly (rise `rust/accounts/src/perp_asset_map`), which needs an on-chain parser of a 1.6 MB account.

Avoid `view_bbo` (70–392K CU). Disclose this as a "live-mark trigger", distinct from the provable Pyth trigger.

---

## 10. Risks and mitigations

| Risk | Evidence | Mitigation |
|---|---|---|
| Hawkeye upgraded with no notice (1-of-9, time_lock 0, about every 9 days) | §1 | Pin the deploy slot; attached mode degrades to wallet mode; re-allowlist after the harness re-runs on the new ELF (`dump_programs.py` + `cargo test`, about 2 minutes) |
| Phoenix upgrade breaks the order or deposit layout | 11 upgrades in 89 days | Airbag makes no write CPI for open-with-airbag. Catch CPI failure falls back to wallet payout. CI runs the fixture flows on freshly dumped mainnet ELFs nightly |
| `DEPOSIT_PERMISSION` semantics change or get restricted | Undocumented in docs; only in SDK flows and Flame | Ask Ellipsis (Q1); keep Catch v1 as the must-ship path |
| User account frozen or reduce-only (admin powers, gating) | docs, rise capabilities | Check capability flags (header offset 96) before Catch; fall back to wallet |
| Mark vs Pyth basis means a touch pays but no liquidation would have occurred, or the reverse | docs `mark-price.md` | "Pyth-touch odds" wording; show the basis in Radar |
| Rate limits on the public API and RPC (observed 429s and slow 3.6 MB reads) | spike runs | Authenticated API session; paid RPC (OrbitFlare) for the indexer |

---

## 11. Recommended PLAN.md changes

1. **Catch:**
   - Replace "native Catch via Phoenix escrow, if Ellipsis grants permission" with **native Catch via user-granted `DEPOSIT_PERMISSION` (1 << 12) and a CPI `deposit_funds` from an `AirbagCatcher` PDA**. This is the Flame pattern, live on mainnet and tested on mainnet bytecode here, including direct deposits into isolated subaccounts. It needs no Ellipsis grant and no vault Phoenix account.
   - Promote it from P4 stretch to P2 "should-ship" behind a feature flag. Keep Catch v1 (session-signed deposit) as must-ship.
   - The escrow route becomes an optional partner integration (bit 1 << 9 or LockedDeposit vouchers).
2. **Remove the vault Phoenix PDA activation** from P0 outreach as a blocker. Nothing in the recommended design needs Airbag to own a Phoenix trader account, except the Flight builder's fee account, which is an ordinary onboarded wallet.
3. **Architecture → Phoenix touchpoints:**
   - Attached cover reads `view_liquidation_price` + `view_margin_for_asset` (~40K CU), **pinned to Hawkeye's ProgramData deploy slot**.
   - Replace "ViewMargin ≈ 13K CU" with the measured table (§2.3).
   - Add "decode return data before the pm-AMM CPI".
4. **Safety:** add a *Hawkeye* pin (1-of-9, time_lock 0). The "24h re-allowlist" rule applies, and attached mode degrades rather than pauses payouts.
5. **CU budgets:**
   - Open + Airbag ≈ 1.06–1.10M (measured Flight order ≈ 0.32M with isolated transfer and sweep).
   - Native Catch ≈ +25K per payout.
   - Hawkeye ≈ 15K / 30K per view.
6. **Flight:** fee cap 10 bps (mainnet). Market-order fees are paid in the same transaction. Use `onboard_trader` for gas-free activation of new users. The builder authority needs its own onboarded Phoenix account.
7. **Verification:** add the `spikes/phoenix/harness` pattern to CI as "mainnet-ELF LiteSVM tests". It replaces Surfpool for Phoenix-side checks while the Agave toolchain is unavailable. Phoenix's own `phoenix-rise-litesvm-test` fixture runs on the dumped mainnet ELFs, so we can exercise deposits, escrow and Flight without mainnet funds.
8. **Target users:** 15 of 20 sampled liquidations were **isolated** subaccounts. Attached cover and Catch must bind to the specific subaccount (`subaccount_index` 1..100), and Radar must enumerate isolated children (`/v1/trader/state` returns them all).
9. **Radar:** state that the source is perp-api (`/v1/trader/state`, `/v1/view/trader`, `/v1/users/*/liquidation-history`, WebSocket `traderState`), with Hawkeye simulation as the authoritative check. Add a mark-vs-Pyth basis display.

---

## 12. Open questions for Ellipsis

1. **Deposit permission (1 << 12).**
   - Is a user-granted `DEPOSIT_PERMISSION` to a *third-party program's* PDA a supported, stable interface (as Flame uses it)?
   - Will it stay grantable by the trader authority alone?
   - We observed that `deposit_funds` with a permission can target **isolated** subaccounts directly on the current bytecode. Is that intended and stable?
   - How are `allowed_signer_actions` and `expires_at` counted?
   - Can permission accounts be closed to reclaim rent?
2. **Escrow.**
   - Meaning of bit 1 << 9 vs 1 << 8. Would you grant 1 << 9 to an Airbag vault?
   - Can a third party send `LockedDeposit` actions ("margin vouchers")?
   - Escrow capacity limits, who pays, and expiry handling.
   - Is `upsert` intended for third parties?
3. **Hawkeye.**
   - Is return-data `version = 1` a stability commitment?
   - Will there be advance notice or a published hash before upgrades (the current multisig is 1-of-9 with no timelock)?
   - Is there a CU ceiling for `view_margin` / `view_liquidation_price` per position count?
   - Is the mark freshness used in views enforced?
4. **Upgrades generally.** Any plan to add a timelock to the 3-of-9 Phoenix multisig, or a notice channel for integrators?
5. **Flight.**
   - Builder registration for Airbag and the fee within the 10 bps cap.
   - Any restriction on composing `proxy_instruction` with other instructions (instructions-sysvar checks)?
   - Onboarding allowance for `onboard_trader`.
   - Does the builder trader account need anything beyond standard onboarding?
6. **Position authority scope.** Can a delegated position authority be limited to reduce-only orders (for "Eject")? What do bits 1 << 7 and 1 << 13 allow?
7. **Data.**
   - Longer or higher-resolution historical **mark** and index prices (candles carry mark OHLC) to calibrate the Phoenix-mark vs Pyth basis.
   - Is there a supported way to list trader accounts for a public Radar?
   - The liquidation fee rate (not stated in docs).
8. **Terms.** Does the §2.3 "for the benefit of" clause, plus the "interface-only" geographic scope, cover a geofenced third-party app that routes through Flight? Would you co-market an "Airbag" button?
9. **Gating.** Timeline for leaving gated mode. Can our users be activated in bulk through the API path?
