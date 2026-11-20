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
//! NOT CONFIRMED / TODO:
//! - TODO(phoenix-cap): the exposure cap needs `view_margin_for_asset` (128 B);
//!   its field offsets are not documented in the spike, so attached cover is
//!   capped only by the vault tier cap until they are.
//! - TODO(phoenix-q1): `DEPOSIT_PERMISSION` (1 << 12) for third-party PDAs is
//!   used by Phoenix's own Flame program and tested on mainnet bytecode, but is
//!   undocumented; Ellipsis must confirm it is stable before native Catch ships.
//! - TODO(phoenix-catch): the Ember wrap + `deposit_funds` CPI for native Catch
//!   (discs below) is not implemented; payouts go to the wallet (Catch v1 is
//!   client-side).
//! - TODO(sbf): CU of the Hawkeye CPI from our program (budget 15K/30K per view).
//! - Hawkeye redeploys about every 9 days (1-of-9 Squads, no timelock): callers
//!   must pin its ProgramData slot and degrade attached mode to wallet mode.

use crate::error::{GuardError, GuardResult};
use crate::ids::{self, Key};
use crate::BarrierDirection;

/// `sha256("global:view_margin")[..8]`.
pub const VIEW_MARGIN_DISC: [u8; 8] = [0xb2, 0x0a, 0x7c, 0xad, 0xec, 0xd2, 0x75, 0x06];
/// `sha256("global:view_liquidation_price")[..8]`.
pub const VIEW_LIQUIDATION_PRICE_DISC: [u8; 8] = [0xf9, 0xc9, 0xbc, 0x60, 0x2c, 0x68, 0x44, 0x14];
/// `sha256("return:phoenix_hawkeye_margin")[..8]` as u64 LE.
pub const VIEW_MARGIN_MAGIC: u64 = u64::from_le_bytes([0x3f, 0x25, 0xff, 0x3d, 0x9d, 0x5b, 0x5f, 0x95]);
/// `sha256("return:phoenix_hawkeye_liquidation_price")[..8]` as u64 LE.
pub const VIEW_LIQUIDATION_PRICE_MAGIC: u64 = u64::from_le_bytes([0x41, 0x68, 0xef, 0x60, 0xb1, 0x34, 0x3d, 0xd2]);
/// `sha256("account:trader")[..8]`.
pub const TRADER_ACCOUNT_DISC: [u8; 8] = [0x29, 0x61, 0x49, 0x69, 0x6e, 0xd6, 0x70, 0x09];
pub const HAWKEYE_RETURN_VERSION: u16 = 1;
pub const VIEW_MARGIN_LEN: usize = 112;
pub const VIEW_LIQUIDATION_PRICE_LEN: usize = 56;
pub const TRADER_HEADER_LEN: usize = 224;

/// User-granted permission bit that lets a delegate PDA deposit (not withdraw)
/// into the user's trader account (rise `ts/src/core/permissionInstructions.ts`).
pub const DEPOSIT_PERMISSION: u64 = 1 << 12;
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
        if hawkeye.key.to_bytes() != ids::HAWKEYE_PROGRAM_ID
            || accounts.first().map(|a| a.key.to_bytes()) != Some(ids::PHOENIX_PROGRAM_ID)
        {
            return Err(GuardError::HawkeyeBadReturn.into());
        }
        let mut data = VIEW_LIQUIDATION_PRICE_DISC.to_vec();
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
        Ok(parse_view_liquidation_price(&program_id.to_bytes(), &ret)?)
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
        assert_eq!(DEPOSIT_FUNDS_DISC, h8("global:deposit_funds"));
        assert_eq!(EMBER_DEPOSIT_DISC, h8("global:deposit"));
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
