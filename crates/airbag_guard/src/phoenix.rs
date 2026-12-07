//! Phoenix / Hawkeye read path for attached cover, and Catch constants.
//! Feature `phoenix`.
//!
//! CONFIRMED (spikes/phoenix/NOTES.md §2, §4, §5.3; harness tests run on the
//! mainnet Hawkeye/Phoenix bytecode against a one-slot snapshot of a real
//! isolated BTC long; layouts from rise-public @ f67e8b45 = crates.io
//! phoenix-rise-ix 0.10.2):
//! - `view_liquidation_price` disc `f9c9bc602c684414` + `asset_id u32 + 4 pad`;
//!   return data 56 bytes, magic `4168ef60b1343dd2`, version 1.
//! - `view_margin` disc `b20a7cadecd27506`; return data 112 bytes, magic
//!   `3f25ff3d9d5b5f95`, version 1.
//! - Accounts (all read-only, no signer): `[phoenix, global_config, gti.., atb..,
//!   perp_asset_map, trader]`; the gti/atb arrays can grow.
//! - Trader header: discriminant `296149696ed67009`, authority at 56,
//!   position_authority at 120, pda_index 154, subaccount_index 155.
//! - Return data must be decoded before any later CPI (the pm-AMM swap would
//!   overwrite it).
//!
//! - `view_margin_for_asset` disc `2012affea1ed4d9b` + `asset_id u32 + 4 pad`;
//!   return data 128 bytes, magic `b91d5e28f8ff58db`, version 1; layout rise
//!   `rust/ix/src/hawkeye.rs` `ViewAssetReturn` (position value at 56, base lots
//!   at 24), checked field by field on the snapshot (`hawkeye_views.json`:
//!   76 base lots x 62,040 = 471,504,000 quote lots). Attached cover is capped
//!   by that position value (`check_exposure`).
//!
//! - Native Catch (`airbag_claims` `prove_touch`, feature `phoenix`): the
//!   permission account (168 bytes, discriminant `sha256("account:
//!   permission_account")[..8]`; authority at 8, delegated user at 40, bits at
//!   80, `expires_at` at 88 (0 = never), signer actions left at 96 (0 = none);
//!   rise `rust/accounts/src/permission.rs`), read by [`deposit_grant_ok`];
//!   Phoenix and Ember pinned to the deploy slots of the dumped ELFs the Catch
//!   suite runs on ([`PHOENIX_PIN`], [`EMBER_PIN`]).
//!
//! NOT CONFIRMED / TODO:
//! - TODO(phoenix-q1): `DEPOSIT_PERMISSION` (1 << 12) for third-party PDAs is
//!   used by Phoenix's own Flame program and tested on mainnet bytecode (and by
//!   our Catch suite on Phoenix's localnet exchange), but is undocumented;
//!   Ellipsis must confirm it is stable before native Catch could ship.
//! - The Phoenix and Ember pins are compile-time constants of this feature
//!   build; a deployable version would keep them in `Config` with the other
//!   pins and the re-pin timelock (the config layout is frozen for the deploy
//!   build, which this feature must not change).
//! - Hawkeye redeploys about every 9 days (1-of-9 Squads, no timelock): callers
//!   must pin its ProgramData slot and degrade attached mode to wallet mode.

use crate::error::{GuardError, GuardResult};
use crate::ids::{self, Key};
use crate::program_data::ProgramPin;
use crate::BarrierDirection;

/// `sha256("global:view_margin")[..8]`.
pub const VIEW_MARGIN_DISC: [u8; 8] = [0xb2, 0x0a, 0x7c, 0xad, 0xec, 0xd2, 0x75, 0x06];
/// `sha256("global:view_liquidation_price")[..8]`.
pub const VIEW_LIQUIDATION_PRICE_DISC: [u8; 8] = [0xf9, 0xc9, 0xbc, 0x60, 0x2c, 0x68, 0x44, 0x14];
/// `sha256("return:phoenix_hawkeye_margin")[..8]` as u64 LE.
pub const VIEW_MARGIN_MAGIC: u64 = u64::from_le_bytes([0x3f, 0x25, 0xff, 0x3d, 0x9d, 0x5b, 0x5f, 0x95]);
/// `sha256("return:phoenix_hawkeye_liquidation_price")[..8]` as u64 LE.
pub const VIEW_LIQUIDATION_PRICE_MAGIC: u64 = u64::from_le_bytes([0x41, 0x68, 0xef, 0x60, 0xb1, 0x34, 0x3d, 0xd2]);
/// `sha256("global:view_margin_for_asset")[..8]`.
pub const VIEW_MARGIN_FOR_ASSET_DISC: [u8; 8] = [0x20, 0x12, 0xaf, 0xfe, 0xa1, 0xed, 0x4d, 0x9b];
/// `sha256("return:phoenix_hawkeye_asset")[..8]` as u64 LE.
pub const VIEW_ASSET_MAGIC: u64 = u64::from_le_bytes([0xb9, 0x1d, 0x5e, 0x28, 0xf8, 0xff, 0x58, 0xdb]);
pub const VIEW_ASSET_LEN: usize = 128;
/// `sha256("account:trader")[..8]`.
pub const TRADER_ACCOUNT_DISC: [u8; 8] = [0x29, 0x61, 0x49, 0x69, 0x6e, 0xd6, 0x70, 0x09];
pub const HAWKEYE_RETURN_VERSION: u16 = 1;
pub const VIEW_MARGIN_LEN: usize = 112;
pub const VIEW_LIQUIDATION_PRICE_LEN: usize = 56;
pub const TRADER_HEADER_LEN: usize = 224;

/// User-granted permission bit that lets a delegate PDA deposit (not withdraw)
/// into the user's trader account (rise `ts/src/core/permissionInstructions.ts`).
pub const DEPOSIT_PERMISSION: u64 = 1 << 12;
/// `sha256("account:permission_account")[..8]` (rise `accounts/src/discriminants.rs`).
pub const PERMISSION_ACCOUNT_DISC: [u8; 8] = [0xb4, 0xac, 0x6d, 0xd7, 0x81, 0xa5, 0x61, 0x26];
pub const PERMISSION_ACCOUNT_LEN: usize = 168;
/// Phoenix Eternal and Ember ProgramData (NOTES.md §1) at the deploy slots of
/// the ELFs in `spikes/phoenix/harness/fixtures/programs` (`phoenix.json`,
/// `ember.json`), which the Catch suite runs.
pub const PHOENIX_PIN: ProgramPin = ProgramPin {
    program: ids::PHOENIX_PROGRAM_ID,
    program_data: ids::b58("B5ayDaz9HegiNZqYeBtcFqfZBVSGwjB2CJgHshoSfMQg"),
    slot: 471_017_960,
};
/// Ember's state and vault PDAs, `[PHOENIX_ID, "state" | "vault"]` under Ember
/// (rise `rust/ix/src/constants.rs`): the same address on every cluster.
pub const EMBER_STATE: Key = ids::b58("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz");
pub const EMBER_VAULT: Key = ids::b58("FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq");
pub const EMBER_PIN: ProgramPin = ProgramPin {
    program: ids::EMBER_PROGRAM_ID,
    program_data: ids::b58("FMQDVS8VXVWiDDpLce8XBC7UyUqye4x6nFABARvoKkjS"),
    slot: 395_020_704,
};

/// Does this Phoenix permission account let `delegate` deposit into the trader
/// accounts of `authority` at `now`? Owner Phoenix, the permission layout and
/// discriminant, granted by `authority` to `delegate`, the deposit bit set, not
/// expired (`expires_at` 0 = never) and signer actions left (0 = none). These
/// are the conditions under which Phoenix's `deposit_funds` accepts the
/// delegate (mainnet bytecode, spikes/phoenix/NOTES.md §8.2); anything else
/// makes Catch pay the wallet instead.
pub fn deposit_grant_ok(owner: &Key, data: &[u8], authority: &Key, delegate: &Key, now: i64) -> bool {
    if owner != &ids::PHOENIX_PROGRAM_ID || data.len() < PERMISSION_ACCOUNT_LEN || data[..8] != PERMISSION_ACCOUNT_DISC {
        return false;
    }
    let expires_at = i64_at(data, 88);
    data[8..40] == authority[..]
        && data[40..72] == delegate[..]
        && u64_at(data, 80) & DEPOSIT_PERMISSION == DEPOSIT_PERMISSION
        && !(expires_at != 0 && now > expires_at)
        && i64_at(data, 96) != 0
}

/// Phoenix `quote_lot_collateral` of a trader account (header offset 88).
pub fn trader_collateral(data: &[u8]) -> GuardResult<i64> {
    if data.len() < TRADER_HEADER_LEN || data[..8] != TRADER_ACCOUNT_DISC {
        return Err(GuardError::TraderAccountMismatch);
    }
    Ok(i64_at(data, 88))
}
/// Ember `deposit` (wrap USDC → PhUSD), NOTES.md §4.4.
pub const EMBER_DEPOSIT_DISC: [u8; 8] = [0xf2, 0x23, 0xc6, 0x89, 0x52, 0xe1, 0xf2, 0xb6];
/// Phoenix `deposit_funds`, NOTES.md §4.4.
pub const DEPOSIT_FUNDS_DISC: [u8; 8] = [0xca, 0x27, 0x34, 0xd3, 0x35, 0x14, 0xfa, 0x58];

/// Liquidation-view statuses and position sides (rise `ts/src/hawkeye.ts`).
pub const LIQ_STATUS_FOUND: u8 = 1;
pub const POSITION_SIDE_LONG: u8 = 1;
pub const POSITION_SIDE_SHORT: u8 = 2;

fn u16_at(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([d[o], d[o + 1]])
}
fn u32_at(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]])
}
fn u64_at(d: &[u8], o: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&d[o..o + 8]);
    u64::from_le_bytes(a)
}
fn i64_at(d: &[u8], o: usize) -> i64 {
    u64_at(d, o) as i64
}

/// `ViewLiquidationPriceReturn` (56 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiquidationView {
    pub asset_id: u32,
    pub status: u8,
    pub side: u8,
    pub liquidation_price_ticks: u64,
    pub mark_price_ticks: u64,
    pub entry_price_quote_lots_per_base_lot: u64,
    pub effective_collateral: i64,
    pub maintenance_margin: u64,
}

pub fn parse_view_liquidation_price(program_id: &Key, d: &[u8]) -> GuardResult<LiquidationView> {
    if program_id != &ids::HAWKEYE_PROGRAM_ID || d.len() != VIEW_LIQUIDATION_PRICE_LEN {
        return Err(GuardError::HawkeyeBadReturn);
    }
    if u64_at(d, 0) != VIEW_LIQUIDATION_PRICE_MAGIC || u16_at(d, 12) != HAWKEYE_RETURN_VERSION {
        return Err(GuardError::HawkeyeBadReturn);
    }
    Ok(LiquidationView {
        asset_id: u32_at(d, 8),
        status: d[14],
        side: d[15],
        liquidation_price_ticks: u64_at(d, 16),
        mark_price_ticks: u64_at(d, 24),
        entry_price_quote_lots_per_base_lot: u64_at(d, 32),
        effective_collateral: i64_at(d, 40),
        maintenance_margin: u64_at(d, 48),
    })
}

/// `ViewAssetReturn` (128 bytes): the fields Airbag uses, for one asset of one
/// trader account (quote lots of 1e-6 USDC; rise `hawkeye.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssetView {
    pub asset_id: u32,
    pub has_position_or_orders: bool,
    pub risk_tier: u8,
    /// Signed position size: > 0 long, < 0 short.
    pub base_lots: i64,
    pub mark_price_ticks: u64,
    /// Position notional at the mark (signed like `base_lots`).
    pub position_value_quote_lots: i64,
    pub maintenance_margin_quote_lots: u64,
}

pub fn parse_view_margin_for_asset(program_id: &Key, d: &[u8]) -> GuardResult<AssetView> {
    if program_id != &ids::HAWKEYE_PROGRAM_ID || d.len() != VIEW_ASSET_LEN {
        return Err(GuardError::HawkeyeBadReturn);
    }
    if u64_at(d, 0) != VIEW_ASSET_MAGIC || u16_at(d, 12) != HAWKEYE_RETURN_VERSION {
        return Err(GuardError::HawkeyeBadReturn);
    }
    Ok(AssetView {
        asset_id: u32_at(d, 8),
        has_position_or_orders: d[14] != 0,
        risk_tier: d[17],
        base_lots: i64_at(d, 24),
        mark_price_ticks: u64_at(d, 40),
        position_value_quote_lots: i64_at(d, 56),
        maintenance_margin_quote_lots: u64_at(d, 96),
    })
}

/// The exposure cap of attached cover: the cover may not exceed the position's
/// notional at the mark, read from Hawkeye in the same instruction as the
/// liquidation view. Both views must be for `asset_id`, agree on the mark, and
/// the position's sign must match the liquidation view's side. Quote lots are
/// 1e-6 USDC, the unit of `cover`. Returns the cap. An over-cap cover is
/// refused with `CoverAboveTierCap { cover, cap }` (cap = the exposure).
pub fn check_exposure(asset: &AssetView, liq: &LiquidationView, asset_id: u32, cover: u64) -> GuardResult<u64> {
    let side_ok = match liq.side {
        POSITION_SIDE_LONG => asset.base_lots > 0,
        POSITION_SIDE_SHORT => asset.base_lots < 0,
        _ => false,
    };
    if asset.asset_id != asset_id || liq.asset_id != asset_id || !asset.has_position_or_orders || !side_ok || asset.mark_price_ticks != liq.mark_price_ticks {
        return Err(GuardError::HawkeyeBadReturn);
    }
    let cap = asset.position_value_quote_lots.unsigned_abs();
    if cap == 0 {
        return Err(GuardError::HawkeyeBadReturn);
    }
    if cover > cap {
        return Err(GuardError::CoverAboveTierCap { cover, cap });
    }
    Ok(cap)
}

/// The `ViewMarginReturn` fields Airbag uses (quote lots of 1e-6 USDC).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarginView {
    pub position_count: u16,
    pub risk_state: u8,
    pub risk_tier: u8,
    pub is_liquidatable: bool,
    pub collateral: i64,
    pub effective_collateral: i64,
    pub free_collateral: i64,
    pub initial_margin: u64,
    pub maintenance_margin: u64,
}

pub fn parse_view_margin(program_id: &Key, d: &[u8]) -> GuardResult<MarginView> {
    if program_id != &ids::HAWKEYE_PROGRAM_ID || d.len() != VIEW_MARGIN_LEN {
        return Err(GuardError::HawkeyeBadReturn);
    }
    if u64_at(d, 0) != VIEW_MARGIN_MAGIC || u16_at(d, 8) != HAWKEYE_RETURN_VERSION {
        return Err(GuardError::HawkeyeBadReturn);
    }
    Ok(MarginView {
        position_count: u16_at(d, 10),
        risk_state: d[12],
        risk_tier: d[13],
        is_liquidatable: d[14] != 0,
        collateral: i64_at(d, 16),
        effective_collateral: i64_at(d, 24),
        free_collateral: i64_at(d, 32),
        initial_margin: u64_at(d, 48),
        maintenance_margin: u64_at(d, 56),
    })
}

/// Who a Phoenix trader account belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TraderBinding {
    pub authority: Key,
    pub position_authority: Key,
    pub pda_index: u8,
    pub subaccount_index: u8,
}

/// Bind a trader account to `wallet`: owner Phoenix, trader discriminant,
/// header authority == wallet, portfolio index 0 (required while the exchange
/// is gated, NOTES.md §4.1).
pub fn bind_trader(owner: &Key, data: &[u8], wallet: &Key) -> GuardResult<TraderBinding> {
    if owner != &ids::PHOENIX_PROGRAM_ID || data.len() < TRADER_HEADER_LEN || data[..8] != TRADER_ACCOUNT_DISC {
        return Err(GuardError::TraderAccountMismatch);
    }
    let mut authority = [0u8; 32];
    authority.copy_from_slice(&data[56..88]);
    let mut position_authority = [0u8; 32];
    position_authority.copy_from_slice(&data[120..152]);
    if &authority != wallet || data[154] != 0 {
        return Err(GuardError::TraderAccountMismatch);
    }
    Ok(TraderBinding { authority, position_authority, pda_index: data[154], subaccount_index: data[155] })
}

/// Price of `ticks` in 1e-8 USD given the asset's tick value in 1e-8 USD
/// (SOL $0.01 = 1,000,000; BTC $1 = 100,000,000; ETH $0.10 = 10,000,000 —
/// NOTES.md §2.2, re-verified in CI against `/v1/view/exchange/market`).
pub fn ticks_to_e8(ticks: u64, tick_value_e8: u64) -> GuardResult<i64> {
    let v = (ticks as u128).checked_mul(tick_value_e8 as u128).ok_or(GuardError::ArithmeticRange)?;
    i64::try_from(v).map_err(|_| GuardError::ArithmeticRange)
}

/// Attached-cover rules (NOTES.md §9.2): a found position on the protected side
/// (long for a down barrier, short for an up barrier) and a barrier strictly
/// between the liquidation price and the mark, so the claim pays before the line.
pub fn check_attached(view: &LiquidationView, direction: BarrierDirection, barrier_e8: i64, tick_value_e8: u64) -> GuardResult<()> {
    if view.status != LIQ_STATUS_FOUND {
        return Err(GuardError::HawkeyeBadReturn);
    }
    let liq = ticks_to_e8(view.liquidation_price_ticks, tick_value_e8)?;
    let mark = ticks_to_e8(view.mark_price_ticks, tick_value_e8)?;
    let ok = match direction {
        BarrierDirection::Down => view.side == POSITION_SIDE_LONG && liq < barrier_e8 && barrier_e8 < mark,
        BarrierDirection::Up => view.side == POSITION_SIDE_SHORT && mark < barrier_e8 && barrier_e8 < liq,
    };
    if !ok {
        return Err(GuardError::HawkeyeBadReturn);
    }
    Ok(())
}

#[cfg(feature = "onchain")]
pub mod cpi {
    //! Hawkeye view CPI (read-only, no signer). TODO(sbf): LiteSVM test with the
    //! dumped Hawkeye (spikes/phoenix/harness) once our programs build for SBF.
    use super::*;
    use anchor_lang::prelude::*;
    use anchor_lang::solana_program::instruction::Instruction;
    use anchor_lang::solana_program::program::{get_return_data, invoke};

    /// CPI `view_liquidation_price(asset_id)`. `accounts` is the exact list
    /// `[phoenix, global_config, gti.., atb.., perp_asset_map, trader]`.
    pub fn view_liquidation_price<'info>(
        hawkeye: &AccountInfo<'info>,
        accounts: &[AccountInfo<'info>],
        asset_id: u32,
    ) -> Result<LiquidationView> {
        let (program_id, ret) = asset_view(hawkeye, accounts, VIEW_LIQUIDATION_PRICE_DISC, asset_id)?;
        Ok(parse_view_liquidation_price(&program_id, &ret)?)
    }

    /// CPI `view_margin_for_asset(asset_id)`, same accounts.
    pub fn view_margin_for_asset<'info>(hawkeye: &AccountInfo<'info>, accounts: &[AccountInfo<'info>], asset_id: u32) -> Result<AssetView> {
        let (program_id, ret) = asset_view(hawkeye, accounts, VIEW_MARGIN_FOR_ASSET_DISC, asset_id)?;
        Ok(parse_view_margin_for_asset(&program_id, &ret)?)
    }

    /// The exposure cap ([`check_exposure`]) from a `view_margin_for_asset` CPI
    /// made right after the liquidation view, before any other CPI. Returns the cap.
    pub fn cap_by_exposure<'info>(
        hawkeye: &AccountInfo<'info>,
        accounts: &[AccountInfo<'info>],
        asset_id: u32,
        liq: &LiquidationView,
        cover: u64,
    ) -> Result<u64> {
        let asset = view_margin_for_asset(hawkeye, accounts, asset_id)?;
        Ok(check_exposure(&asset, liq, asset_id, cover)?)
    }

    /// One read-only Hawkeye asset view (`disc ‖ asset_id u32 ‖ 4 pad`); the
    /// return data is taken immediately, before any other CPI can replace it.
    fn asset_view<'info>(hawkeye: &AccountInfo<'info>, accounts: &[AccountInfo<'info>], disc: [u8; 8], asset_id: u32) -> Result<(ids::Key, Vec<u8>)> {
        if hawkeye.key.to_bytes() != ids::HAWKEYE_PROGRAM_ID
            || accounts.first().map(|a| a.key.to_bytes()) != Some(ids::PHOENIX_PROGRAM_ID)
        {
            return Err(GuardError::HawkeyeBadReturn.into());
        }
        let mut data = disc.to_vec();
        data.extend_from_slice(&asset_id.to_le_bytes());
        data.extend_from_slice(&[0u8; 4]);
        let ix = Instruction {
            program_id: *hawkeye.key,
            accounts: accounts.iter().map(|a| AccountMeta::new_readonly(*a.key, false)).collect(),
            data,
        };
        let mut infos = accounts.to_vec();
        infos.push(hawkeye.clone());
        invoke(&ix, &infos)?;
        let (program_id, ret) = get_return_data().ok_or(GuardError::HawkeyeBadReturn)?;
        Ok((program_id.to_bytes(), ret))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn h8(s: &str) -> [u8; 8] {
        Sha256::digest(s.as_bytes())[..8].try_into().unwrap()
    }

    #[test]
    fn constants_match_their_preimages() {
        assert_eq!(VIEW_MARGIN_DISC, h8("global:view_margin"));
        assert_eq!(VIEW_LIQUIDATION_PRICE_DISC, h8("global:view_liquidation_price"));
        assert_eq!(VIEW_MARGIN_MAGIC, u64::from_le_bytes(h8("return:phoenix_hawkeye_margin")));
        assert_eq!(VIEW_LIQUIDATION_PRICE_MAGIC, u64::from_le_bytes(h8("return:phoenix_hawkeye_liquidation_price")));
        assert_eq!(TRADER_ACCOUNT_DISC, h8("account:trader"));
        assert_eq!(VIEW_MARGIN_FOR_ASSET_DISC, h8("global:view_margin_for_asset"));
        assert_eq!(VIEW_ASSET_MAGIC, u64::from_le_bytes(h8("return:phoenix_hawkeye_asset")));
        assert_eq!(DEPOSIT_FUNDS_DISC, h8("global:deposit_funds"));
        assert_eq!(EMBER_DEPOSIT_DISC, h8("global:deposit"));
        assert_eq!(PERMISSION_ACCOUNT_DISC, h8("account:permission_account"));
    }

    fn liq_bytes(status: u8, side: u8, liq: u64, mark: u64) -> Vec<u8> {
        let mut d = vec![0u8; VIEW_LIQUIDATION_PRICE_LEN];
        d[0..8].copy_from_slice(&VIEW_LIQUIDATION_PRICE_MAGIC.to_le_bytes());
        d[8..12].copy_from_slice(&1u32.to_le_bytes());
        d[12..14].copy_from_slice(&1u16.to_le_bytes());
        d[14] = status;
        d[15] = side;
        d[16..24].copy_from_slice(&liq.to_le_bytes());
        d[24..32].copy_from_slice(&mark.to_le_bytes());
        d
    }

    #[test]
    fn attached_cover_rules_on_the_spike_position() {
        // NOTES.md §0: a real isolated BTC long, liquidation $55,251, mark ~$62,040 (ticks of $1).
        let d = liq_bytes(1, 1, 55_251, 62_040);
        let v = parse_view_liquidation_price(&ids::HAWKEYE_PROGRAM_ID, &d).unwrap();
        let btc_tick = 100_000_000;
        assert!(check_attached(&v, BarrierDirection::Down, 5_600_000_000_000, btc_tick).is_ok());
        // barrier below the liquidation line: the claim would pay after the liquidation
        assert!(check_attached(&v, BarrierDirection::Down, 5_500_000_000_000, btc_tick).is_err());
        // an up barrier does not protect a long
        assert!(check_attached(&v, BarrierDirection::Up, 6_300_000_000_000, btc_tick).is_err());
        // wrong program id, wrong length, wrong magic
        assert!(parse_view_liquidation_price(&ids::PHOENIX_PROGRAM_ID, &d).is_err());
        assert!(parse_view_liquidation_price(&ids::HAWKEYE_PROGRAM_ID, &d[..55]).is_err());
        let mut bad = d.clone();
        bad[0] ^= 1;
        assert!(parse_view_liquidation_price(&ids::HAWKEYE_PROGRAM_ID, &bad).is_err());
    }

    /// The snapshot's `view_margin_for_asset` return (spikes/phoenix/harness/results/
    /// hawkeye_views.json, decoded there with the Rise SDK): asset 1, 76 base lots,
    /// mark 62,040, position value 471,504,000.
    fn asset_bytes(asset_id: u32, base_lots: i64, mark: u64, value: i64) -> Vec<u8> {
        let mut d = vec![0u8; VIEW_ASSET_LEN];
        d[0..8].copy_from_slice(&VIEW_ASSET_MAGIC.to_le_bytes());
        d[8..12].copy_from_slice(&asset_id.to_le_bytes());
        d[12..14].copy_from_slice(&1u16.to_le_bytes());
        d[14] = 1;
        d[24..32].copy_from_slice(&base_lots.to_le_bytes());
        d[32..40].copy_from_slice(&(-488_899_600i64).to_le_bytes());
        d[40..48].copy_from_slice(&mark.to_le_bytes());
        d[48..56].copy_from_slice(&6_432_889u64.to_le_bytes());
        d[56..64].copy_from_slice(&value.to_le_bytes());
        d[96..104].copy_from_slice(&5_893_800u64.to_le_bytes());
        d
    }

    #[test]
    fn exposure_cap_on_the_spike_position() {
        let liq = parse_view_liquidation_price(&ids::HAWKEYE_PROGRAM_ID, &liq_bytes(1, 1, 55_251, 62_040)).unwrap();
        let d = asset_bytes(1, 76, 62_040, 471_504_000);
        let a = parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &d).unwrap();
        assert_eq!((a.asset_id, a.base_lots, a.mark_price_ticks, a.position_value_quote_lots), (1, 76, 62_040, 471_504_000));
        assert_eq!(a.maintenance_margin_quote_lots, 5_893_800);
        // at the cap, and one base unit over it
        assert_eq!(check_exposure(&a, &liq, 1, 471_504_000), Ok(471_504_000));
        assert_eq!(check_exposure(&a, &liq, 1, 471_504_001), Err(GuardError::CoverAboveTierCap { cover: 471_504_001, cap: 471_504_000 }));
        // another asset id, a flat or opposite position, a mark that disagrees
        assert!(check_exposure(&a, &liq, 0, 1).is_err());
        let flat = parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &asset_bytes(1, 0, 62_040, 0)).unwrap();
        assert_eq!(check_exposure(&flat, &liq, 1, 1), Err(GuardError::HawkeyeBadReturn));
        let short = parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &asset_bytes(1, -76, 62_040, -471_504_000)).unwrap();
        assert_eq!(check_exposure(&short, &liq, 1, 1), Err(GuardError::HawkeyeBadReturn));
        let moved = parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &asset_bytes(1, 76, 62_041, 471_511_600)).unwrap();
        assert_eq!(check_exposure(&moved, &liq, 1, 1), Err(GuardError::HawkeyeBadReturn));
        // a short covered by an up barrier: the notional is negative, the cap is its size
        let liq_short = parse_view_liquidation_price(&ids::HAWKEYE_PROGRAM_ID, &liq_bytes(1, 2, 70_000, 62_040)).unwrap();
        assert_eq!(check_exposure(&short, &liq_short, 1, 471_504_000), Ok(471_504_000));
        // wrong program id, length, magic or version
        assert!(parse_view_margin_for_asset(&ids::PHOENIX_PROGRAM_ID, &d).is_err());
        assert!(parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &d[..127]).is_err());
        let mut bad = d.clone();
        bad[0] ^= 1;
        assert!(parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &bad).is_err());
        let mut v2 = d.clone();
        v2[12] = 2;
        assert!(parse_view_margin_for_asset(&ids::HAWKEYE_PROGRAM_ID, &v2).is_err());
    }

    fn permission(authority: &Key, user: &Key, bits: u64, expires_at: i64, left: i64) -> Vec<u8> {
        let mut d = vec![0u8; PERMISSION_ACCOUNT_LEN];
        d[..8].copy_from_slice(&PERMISSION_ACCOUNT_DISC);
        d[8..40].copy_from_slice(authority);
        d[40..72].copy_from_slice(user);
        d[80..88].copy_from_slice(&bits.to_le_bytes());
        d[88..96].copy_from_slice(&expires_at.to_le_bytes());
        d[96..104].copy_from_slice(&left.to_le_bytes());
        d
    }

    #[cfg(feature = "onchain")]
    #[test]
    fn ember_pdas() {
        use anchor_lang::prelude::Pubkey;
        let ember = Pubkey::new_from_array(ids::EMBER_PROGRAM_ID);
        let phoenix = ids::PHOENIX_PROGRAM_ID;
        assert_eq!(Pubkey::find_program_address(&[&phoenix, b"state"], &ember).0.to_bytes(), EMBER_STATE);
        assert_eq!(Pubkey::find_program_address(&[&phoenix, b"vault"], &ember).0.to_bytes(), EMBER_VAULT);
    }

    #[test]
    fn deposit_grant() {
        let (owner, catcher, other) = ([1u8; 32], [2u8; 32], [3u8; 32]);
        let px = ids::PHOENIX_PROGRAM_ID;
        let ok = permission(&owner, &catcher, DEPOSIT_PERMISSION, 0, -1);
        assert!(deposit_grant_ok(&px, &ok, &owner, &catcher, 100));
        // other bits alongside are fine; the deposit bit is required
        assert!(deposit_grant_ok(&px, &permission(&owner, &catcher, DEPOSIT_PERMISSION | 1 << 8, 0, -1), &owner, &catcher, 100));
        assert!(!deposit_grant_ok(&px, &permission(&owner, &catcher, 0, 0, -1), &owner, &catcher, 100), "revoked");
        assert!(!deposit_grant_ok(&px, &permission(&owner, &catcher, 1 << 8, 0, -1), &owner, &catcher, 100));
        // granted by someone else, or to someone else
        assert!(!deposit_grant_ok(&px, &ok, &other, &catcher, 100));
        assert!(!deposit_grant_ok(&px, &ok, &owner, &other, 100));
        // expiry and use count
        assert!(deposit_grant_ok(&px, &permission(&owner, &catcher, DEPOSIT_PERMISSION, 100, -1), &owner, &catcher, 100));
        assert!(!deposit_grant_ok(&px, &permission(&owner, &catcher, DEPOSIT_PERMISSION, 99, -1), &owner, &catcher, 100), "expired");
        assert!(!deposit_grant_ok(&px, &permission(&owner, &catcher, DEPOSIT_PERMISSION, 0, 0), &owner, &catcher, 100), "no uses left");
        assert!(deposit_grant_ok(&px, &permission(&owner, &catcher, DEPOSIT_PERMISSION, 0, 3), &owner, &catcher, 100));
        // not a Phoenix account, wrong discriminant, short
        assert!(!deposit_grant_ok(&[9u8; 32], &ok, &owner, &catcher, 100));
        let mut bad = ok.clone();
        bad[0] ^= 1;
        assert!(!deposit_grant_ok(&px, &bad, &owner, &catcher, 100));
        assert!(!deposit_grant_ok(&px, &ok[..167], &owner, &catcher, 100));
    }

    #[test]
    fn trader_binding() {
        let wallet = [3u8; 32];
        let mut d = vec![0u8; 280];
        d[..8].copy_from_slice(&TRADER_ACCOUNT_DISC);
        d[56..88].copy_from_slice(&wallet);
        d[155] = 7; // isolated subaccount 7
        let b = bind_trader(&ids::PHOENIX_PROGRAM_ID, &d, &wallet).unwrap();
        assert_eq!((b.pda_index, b.subaccount_index), (0, 7));
        assert!(bind_trader(&ids::PHOENIX_PROGRAM_ID, &d, &[4u8; 32]).is_err());
        assert!(bind_trader(&[9u8; 32], &d, &wallet).is_err());
        d[154] = 1;
        assert!(bind_trader(&ids::PHOENIX_PROGRAM_ID, &d, &wallet).is_err());
    }
}
