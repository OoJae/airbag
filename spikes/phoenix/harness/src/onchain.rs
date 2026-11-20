//! The Hawkeye read path as the Airbag on-chain program would run it.
//!
//! - [`verify_trader_account`]: bind a Phoenix trader account to a wallet
//!   (owner = Phoenix, discriminant = sha256("account:trader")[..8], authority
//!   field = wallet) without any CPI.
//! - [`cpi_view_margin`] / [`cpi_view_liquidation_price`]: build the Hawkeye
//!   view from `AccountInfo`s, CPI it with `solana_cpi::invoke`, read
//!   `get_return_data()` immediately and parse it with fixed offsets.
//! - [`parse_view_margin`] / [`parse_view_liquidation_price`]: dependency-free
//!   parsers with the checks the SDK helper performs (program id, exact length,
//!   magic, version).
//!
//! It compiles on the host; on SBF the same code is a real CPI. The parsers
//! and the trader-account check are exercised on real mainnet bytes in
//! `tests/hawkeye_views.rs`, where they are compared field by field with the
//! Rise SDK decoders.
//!
//! Layout sources (rise-public @ f67e8b45, identical in crates.io
//! phoenix-rise-ix / phoenix-rise-accounts 0.10.2):
//! - `rust/ix/src/hawkeye.rs`: `ViewMarginReturn` (112 bytes),
//!   `ViewLiquidationPriceReturn` (56 bytes), magic = sha256("return:phoenix_hawkeye_*")[..8] LE,
//!   `HAWKEYE_RETURN_VERSION = 1`.
//! - `rust/ix/src/discriminants.rs`: Hawkeye ix discriminant = sha256("global:<snake_name>")[..8].
//! - `rust/accounts/src/trader/mod.rs`: `TraderHeader` (224 bytes; authority at 56..88,
//!   trader_pda_index at 154, trader_subaccount_index at 155).

use solana_account_info::AccountInfo;
use solana_cpi::{get_return_data, invoke};
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramError;
use solana_pubkey::Pubkey;

pub const HAWKEYE_ID: Pubkey = solana_pubkey::pubkey!("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
pub const PHOENIX_ID: Pubkey = solana_pubkey::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");

/// sha256("global:view_margin")[..8]
pub const VIEW_MARGIN_DISC: [u8; 8] = [0xb2, 0x0a, 0x7c, 0xad, 0xec, 0xd2, 0x75, 0x06];
/// sha256("global:view_liquidation_price")[..8]
pub const VIEW_LIQUIDATION_PRICE_DISC: [u8; 8] = [0xf9, 0xc9, 0xbc, 0x60, 0x2c, 0x68, 0x44, 0x14];
/// sha256("return:phoenix_hawkeye_margin")[..8] read as u64 LE
pub const VIEW_MARGIN_MAGIC: u64 =
    u64::from_le_bytes([0x3f, 0x25, 0xff, 0x3d, 0x9d, 0x5b, 0x5f, 0x95]);
/// sha256("return:phoenix_hawkeye_liquidation_price")[..8] read as u64 LE
pub const VIEW_LIQUIDATION_PRICE_MAGIC: u64 =
    u64::from_le_bytes([0x41, 0x68, 0xef, 0x60, 0xb1, 0x34, 0x3d, 0xd2]);
/// sha256("account:trader")[..8]
pub const TRADER_ACCOUNT_DISC: [u8; 8] = [0x29, 0x61, 0x49, 0x69, 0x6e, 0xd6, 0x70, 0x09];
pub const HAWKEYE_RETURN_VERSION: u16 = 1;
pub const VIEW_MARGIN_LEN: usize = 112;
pub const VIEW_LIQUIDATION_PRICE_LEN: usize = 56;
const TRADER_HEADER_LEN: usize = 224;

fn u16_at(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([d[o], d[o + 1]])
}
fn u32_at(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(d[o..o + 4].try_into().unwrap())
}
fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn i64_at(d: &[u8], o: usize) -> i64 {
    i64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}

/// The ViewMargin fields Airbag uses (all quote amounts in quote lots = 1e-6 USDC).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarginView {
    pub position_count: u16,
    pub risk_state: u8,
    pub risk_tier: u8,
    pub is_liquidatable: bool,
    pub collateral: i64,
    pub effective_collateral: i64,
    pub free_collateral: i64,
    pub withdrawable_collateral: u64,
    pub initial_margin: u64,
    pub maintenance_margin: u64,
    pub cancel_margin: u64,
    pub backstop_margin: u64,
    pub high_risk_margin: u64,
    pub unrealized_pnl: i64,
    pub discounted_unrealized_pnl: i64,
    pub unsettled_funding: i64,
}

/// Parse Hawkeye `view_margin` return data. `program_id` is the id that
/// `get_return_data()` reports; it must be Hawkeye.
pub fn parse_view_margin(program_id: &Pubkey, d: &[u8]) -> Result<MarginView, ProgramError> {
    if *program_id != HAWKEYE_ID || d.len() != VIEW_MARGIN_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    if u64_at(d, 0) != VIEW_MARGIN_MAGIC || u16_at(d, 8) != HAWKEYE_RETURN_VERSION {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(MarginView {
        position_count: u16_at(d, 10),
        risk_state: d[12],
        risk_tier: d[13],
        is_liquidatable: d[14] != 0,
        collateral: i64_at(d, 16),
        effective_collateral: i64_at(d, 24),
        free_collateral: i64_at(d, 32),
        withdrawable_collateral: u64_at(d, 40),
        initial_margin: u64_at(d, 48),
        maintenance_margin: u64_at(d, 56),
        cancel_margin: u64_at(d, 64),
        backstop_margin: u64_at(d, 72),
        high_risk_margin: u64_at(d, 80),
        unrealized_pnl: i64_at(d, 88),
        discounted_unrealized_pnl: i64_at(d, 96),
        unsettled_funding: i64_at(d, 104),
    })
}

/// Labels from rise-public `ts/src/hawkeye.ts` @ f67e8b45 (`LIQUIDATION_STATUSES`, `SIDES`).
pub const LIQ_STATUS_NO_POSITION: u8 = 0;
pub const LIQ_STATUS_FOUND: u8 = 1;
pub const LIQ_STATUS_ALREADY_LIQUIDATABLE: u8 = 2;
pub const LIQ_STATUS_NO_PRICE_IN_BOUNDS: u8 = 3;
pub const POSITION_SIDE_FLAT: u8 = 0;
pub const POSITION_SIDE_LONG: u8 = 1;
pub const POSITION_SIDE_SHORT: u8 = 2;
/// `risk_tier` labels (same file, `RISK_TIERS`): 0 safe, 1 at_risk,
/// 2 cancellable, 3 liquidatable, 4 backstop_liquidatable, 5 high_risk.
pub const RISK_TIER_LIQUIDATABLE: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiquidationView {
    pub asset_id: u32,
    /// 0 no_position, 1 found, 2 already_liquidatable, 3 no_price_in_bounds.
    pub status: u8,
    /// Position side: 0 flat, 1 long, 2 short (not the order-side encoding).
    pub side: u8,
    pub liquidation_price_ticks: u64,
    pub mark_price_ticks: u64,
    pub entry_price_quote_lots_per_base_lot: u64,
    pub effective_collateral: i64,
    pub maintenance_margin: u64,
}

pub fn parse_view_liquidation_price(
    program_id: &Pubkey,
    d: &[u8],
) -> Result<LiquidationView, ProgramError> {
    if *program_id != HAWKEYE_ID || d.len() != VIEW_LIQUIDATION_PRICE_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    if u64_at(d, 0) != VIEW_LIQUIDATION_PRICE_MAGIC || u16_at(d, 12) != HAWKEYE_RETURN_VERSION {
        return Err(ProgramError::InvalidAccountData);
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

/// Who a Phoenix trader account belongs to, read from its header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TraderBinding {
    pub authority: Pubkey,
    pub position_authority: Pubkey,
    pub trader_pda_index: u8,
    pub trader_subaccount_index: u8,
    pub max_positions: u32,
    pub capability_flags: u32,
    pub quote_lot_collateral: i64,
}

/// Pure check on raw bytes; see [`verify_trader_account`] for the AccountInfo form.
pub fn read_trader_header(owner: &Pubkey, data: &[u8]) -> Result<TraderBinding, ProgramError> {
    if *owner != PHOENIX_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if data.len() < TRADER_HEADER_LEN || data[..8] != TRADER_ACCOUNT_DISC {
        return Err(ProgramError::InvalidAccountData);
    }
    let key = |o: usize| Pubkey::new_from_array(data[o..o + 32].try_into().unwrap());
    Ok(TraderBinding {
        authority: key(56),
        quote_lot_collateral: i64_at(data, 88),
        capability_flags: u32_at(data, 96),
        max_positions: u32_at(data, 112),
        position_authority: key(120),
        trader_pda_index: data[154],
        trader_subaccount_index: data[155],
    })
}

/// Attached cover binds a claim to `wallet`'s own Phoenix account: the account
/// must be Phoenix-owned, carry the trader discriminant, and name `wallet` as
/// its authority. Phoenix itself guarantees the authority field (the account
/// is a PDA of ["trader", authority, [pda_index, subaccount_index]]).
pub fn verify_trader_account(
    trader: &AccountInfo,
    wallet: &Pubkey,
) -> Result<TraderBinding, ProgramError> {
    let data = trader.try_borrow_data()?;
    let b = read_trader_header(trader.owner, &data)?;
    if b.authority != *wallet {
        return Err(ProgramError::IllegalOwner);
    }
    Ok(b)
}

/// Accounts for a Hawkeye trader view, in the order Hawkeye expects.
pub struct HawkeyeTraderAccounts<'a, 'info> {
    pub hawkeye_program: &'a AccountInfo<'info>,
    pub phoenix_program: &'a AccountInfo<'info>,
    pub global_config: &'a AccountInfo<'info>,
    pub global_trader_index: &'a [AccountInfo<'info>],
    pub active_trader_buffer: &'a [AccountInfo<'info>],
    pub perp_asset_map: &'a AccountInfo<'info>,
    pub trader: &'a AccountInfo<'info>,
}

impl<'a, 'info> HawkeyeTraderAccounts<'a, 'info> {
    fn instruction(&self, data: Vec<u8>) -> Result<(Instruction, Vec<AccountInfo<'info>>), ProgramError> {
        if *self.hawkeye_program.key != HAWKEYE_ID || *self.phoenix_program.key != PHOENIX_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let mut metas = Vec::with_capacity(
            4 + self.global_trader_index.len() + self.active_trader_buffer.len(),
        );
        let mut infos = Vec::with_capacity(metas.capacity() + 1);
        let mut push = |ai: &AccountInfo<'info>| {
            metas.push(AccountMeta::new_readonly(*ai.key, false));
            infos.push(ai.clone());
        };
        push(self.phoenix_program);
        push(self.global_config);
        self.global_trader_index.iter().for_each(&mut push);
        self.active_trader_buffer.iter().for_each(&mut push);
        push(self.perp_asset_map);
        push(self.trader);
        infos.push(self.hawkeye_program.clone());
        Ok((
            Instruction {
                program_id: HAWKEYE_ID,
                accounts: metas,
                data,
            },
            infos,
        ))
    }
}

/// CPI Hawkeye `view_margin` and parse the result. Read-only: no signer, no
/// writable account. Decode before any other CPI, which would overwrite the
/// return data.
pub fn cpi_view_margin(accts: &HawkeyeTraderAccounts) -> Result<MarginView, ProgramError> {
    let (ix, infos) = accts.instruction(VIEW_MARGIN_DISC.to_vec())?;
    invoke(&ix, &infos)?;
    let (program_id, data) = get_return_data().ok_or(ProgramError::InvalidAccountData)?;
    parse_view_margin(&program_id, &data)
}

/// CPI Hawkeye `view_liquidation_price` for one asset (SOL = 0, BTC = 1, ETH = 2).
pub fn cpi_view_liquidation_price(
    accts: &HawkeyeTraderAccounts,
    asset_id: u32,
) -> Result<LiquidationView, ProgramError> {
    let mut data = VIEW_LIQUIDATION_PRICE_DISC.to_vec();
    data.extend_from_slice(&asset_id.to_le_bytes());
    data.extend_from_slice(&[0u8; 4]); // ViewAssetParams { asset_id: u32, _padding: [u8; 4] }
    let (ix, infos) = accts.instruction(data)?;
    invoke(&ix, &infos)?;
    let (program_id, data) = get_return_data().ok_or(ProgramError::InvalidAccountData)?;
    parse_view_liquidation_price(&program_id, &data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn h8(preimage: &str) -> [u8; 8] {
        Sha256::digest(preimage.as_bytes())[..8].try_into().unwrap()
    }

    /// Every hardcoded constant is recomputed from its preimage.
    #[test]
    fn constants_match_their_sha256_preimages() {
        assert_eq!(VIEW_MARGIN_DISC, h8("global:view_margin"));
        assert_eq!(VIEW_LIQUIDATION_PRICE_DISC, h8("global:view_liquidation_price"));
        assert_eq!(VIEW_MARGIN_MAGIC, u64::from_le_bytes(h8("return:phoenix_hawkeye_margin")));
        assert_eq!(
            VIEW_LIQUIDATION_PRICE_MAGIC,
            u64::from_le_bytes(h8("return:phoenix_hawkeye_liquidation_price"))
        );
        assert_eq!(TRADER_ACCOUNT_DISC, h8("account:trader"));
    }

    /// The SDK's own constants and sizes agree with the fixed offsets above.
    #[test]
    fn constants_match_rise_sdk() {
        use phoenix_rise_ix::hawkeye::{ViewLiquidationPriceReturn, ViewMarginReturn};
        use phoenix_rise_ix::HawkeyeInstruction;
        assert_eq!(VIEW_MARGIN_DISC, HawkeyeInstruction::ViewMargin.discriminant());
        assert_eq!(
            VIEW_LIQUIDATION_PRICE_DISC,
            HawkeyeInstruction::ViewLiquidationPrice.discriminant()
        );
        assert_eq!(core::mem::size_of::<ViewMarginReturn>(), VIEW_MARGIN_LEN);
        assert_eq!(
            core::mem::size_of::<ViewLiquidationPriceReturn>(),
            VIEW_LIQUIDATION_PRICE_LEN
        );
        assert_eq!(HAWKEYE_ID, phoenix_rise_ix::HAWKEYE_PROGRAM_ID);
        assert_eq!(
            TRADER_ACCOUNT_DISC,
            phoenix_rise_ix::accounts::PhoenixAccount::Trader.discriminant()
        );
    }
}
