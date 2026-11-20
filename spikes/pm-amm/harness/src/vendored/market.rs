//! Mirror of `Market` / `LpPosition` (anchor/programs/pm_amm/src/state.rs @ d5b407b).
//!
//! Account data is Borsh, packed, little-endian, after the 8-byte Anchor
//! discriminator. Market accounts are allocated 443 bytes (429 serialized + 14
//! padding); LpPosition accounts 145 bytes. All `u128` "fixed" fields hold the
//! raw bits of an `I80F48` (48 fractional bits) reinterpreted as u128 — NOT
//! Q64.64 as some upstream comments say (see `l_zero_fixed` below, which is the
//! program's own accessor).

use fixed::types::I80F48;

fn rd_u64(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn rd_i64(d: &[u8], o: usize) -> i64 {
    i64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn rd_u128(d: &[u8], o: usize) -> u128 {
    u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
}
fn rd_key(d: &[u8], o: usize) -> [u8; 32] {
    d[o..o + 32].try_into().unwrap()
}

/// Byte offsets inside the Market account (including the 8-byte discriminator).
pub mod market_offsets {
    pub const DISCRIMINATOR: usize = 0;
    pub const AUTHORITY: usize = 8;
    pub const MARKET_ID: usize = 40;
    pub const COLLATERAL_MINT: usize = 48;
    pub const YES_MINT: usize = 80;
    pub const NO_MINT: usize = 112;
    pub const VAULT: usize = 144;
    pub const START_TS: usize = 176;
    pub const END_TS: usize = 184;
    pub const L_ZERO: usize = 192;
    pub const RESERVE_YES: usize = 208;
    pub const RESERVE_NO: usize = 224;
    pub const LAST_ACCRUAL_TS: usize = 240;
    pub const CUM_YES_PER_SHARE: usize = 248;
    pub const CUM_NO_PER_SHARE: usize = 264;
    pub const TOTAL_YES_DISTRIBUTED: usize = 280;
    pub const TOTAL_NO_DISTRIBUTED: usize = 288;
    pub const TOTAL_LP_SHARES: usize = 296;
    pub const RESOLVED: usize = 312;
    pub const WINNING_SIDE: usize = 313;
    pub const BUMP: usize = 314;
    pub const NAME: usize = 315;
    pub const INITIAL_PRICE_BPS: usize = 379;
    pub const GROUP: usize = 381;
    pub const UNCLAIMED_EXCESS_YES: usize = 413;
    pub const UNCLAIMED_EXCESS_NO: usize = 421;
    pub const SERIALIZED_END: usize = 429;
    pub const ACCOUNT_LEN: usize = 443;
}

/// Byte offsets inside the LpPosition account (including the discriminator).
pub mod lp_offsets {
    pub const OWNER: usize = 8;
    pub const MARKET: usize = 40;
    pub const SHARES: usize = 72;
    pub const COLLATERAL_DEPOSITED: usize = 88;
    pub const YES_PER_SHARE_CHECKPOINT: usize = 96;
    pub const NO_PER_SHARE_CHECKPOINT: usize = 112;
    pub const BUMP: usize = 128;
    pub const EXCESS_YES: usize = 129;
    pub const EXCESS_NO: usize = 137;
    pub const ACCOUNT_LEN: usize = 145;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Market {
    pub authority: [u8; 32],
    pub market_id: u64,
    pub collateral_mint: [u8; 32],
    pub yes_mint: [u8; 32],
    pub no_mint: [u8; 32],
    pub vault: [u8; 32],
    pub start_ts: i64,
    pub end_ts: i64,
    pub l_zero: u128,
    pub reserve_yes: u128,
    pub reserve_no: u128,
    pub last_accrual_ts: i64,
    pub cum_yes_per_share: u128,
    pub cum_no_per_share: u128,
    pub total_yes_distributed: u64,
    pub total_no_distributed: u64,
    pub total_lp_shares: u128,
    pub resolved: bool,
    pub winning_side: u8,
    pub bump: u8,
    pub name: [u8; 64],
    pub initial_price_bps: u16,
    pub group: [u8; 32],
    pub unclaimed_excess_yes: u64,
    pub unclaimed_excess_no: u64,
}

impl Market {
    /// State right after `initialize_market` (what the program writes), for host-only modelling.
    pub fn after_initialize(market_id: u64, now: i64, end_ts: i64, initial_price_bps: u16) -> Market {
        Market {
            authority: [0; 32],
            market_id,
            collateral_mint: [0; 32],
            yes_mint: [0; 32],
            no_mint: [0; 32],
            vault: [0; 32],
            start_ts: now,
            end_ts,
            l_zero: 0,
            reserve_yes: 0,
            reserve_no: 0,
            last_accrual_ts: now,
            cum_yes_per_share: 0,
            cum_no_per_share: 0,
            total_yes_distributed: 0,
            total_no_distributed: 0,
            total_lp_shares: 0,
            resolved: false,
            winning_side: 0,
            bump: 0,
            name: [0; 64],
            initial_price_bps,
            group: [0; 32],
            unclaimed_excess_yes: 0,
            unclaimed_excess_no: 0,
        }
    }

    pub fn decode(d: &[u8]) -> Market {
        use market_offsets::*;
        assert!(d.len() >= SERIALIZED_END, "market account too short");
        Market {
            authority: rd_key(d, AUTHORITY),
            market_id: rd_u64(d, MARKET_ID),
            collateral_mint: rd_key(d, COLLATERAL_MINT),
            yes_mint: rd_key(d, YES_MINT),
            no_mint: rd_key(d, NO_MINT),
            vault: rd_key(d, VAULT),
            start_ts: rd_i64(d, START_TS),
            end_ts: rd_i64(d, END_TS),
            l_zero: rd_u128(d, L_ZERO),
            reserve_yes: rd_u128(d, RESERVE_YES),
            reserve_no: rd_u128(d, RESERVE_NO),
            last_accrual_ts: rd_i64(d, LAST_ACCRUAL_TS),
            cum_yes_per_share: rd_u128(d, CUM_YES_PER_SHARE),
            cum_no_per_share: rd_u128(d, CUM_NO_PER_SHARE),
            total_yes_distributed: rd_u64(d, TOTAL_YES_DISTRIBUTED),
            total_no_distributed: rd_u64(d, TOTAL_NO_DISTRIBUTED),
            total_lp_shares: rd_u128(d, TOTAL_LP_SHARES),
            resolved: d[RESOLVED] != 0,
            winning_side: d[WINNING_SIDE],
            bump: d[BUMP],
            name: d[NAME..NAME + 64].try_into().unwrap(),
            initial_price_bps: u16::from_le_bytes(d[INITIAL_PRICE_BPS..INITIAL_PRICE_BPS + 2].try_into().unwrap()),
            group: rd_key(d, GROUP),
            unclaimed_excess_yes: rd_u64(d, UNCLAIMED_EXCESS_YES),
            unclaimed_excess_no: rd_u64(d, UNCLAIMED_EXCESS_NO),
        }
    }

    // --- accessors with the same names as state.rs ---
    pub fn l_zero_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.l_zero as i128)
    }
    pub fn set_l_zero_fixed(&mut self, v: I80F48) {
        self.l_zero = v.to_bits() as u128;
    }
    pub fn reserve_yes_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_yes as i128)
    }
    pub fn set_reserve_yes_fixed(&mut self, v: I80F48) {
        self.reserve_yes = v.to_bits() as u128;
    }
    pub fn reserve_no_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_no as i128)
    }
    pub fn set_reserve_no_fixed(&mut self, v: I80F48) {
        self.reserve_no = v.to_bits() as u128;
    }
    pub fn cum_yes_per_share_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.cum_yes_per_share as i128)
    }
    pub fn set_cum_yes_per_share_fixed(&mut self, v: I80F48) {
        self.cum_yes_per_share = v.to_bits() as u128;
    }
    pub fn cum_no_per_share_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.cum_no_per_share as i128)
    }
    pub fn set_cum_no_per_share_fixed(&mut self, v: I80F48) {
        self.cum_no_per_share = v.to_bits() as u128;
    }
    pub fn total_lp_shares_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.total_lp_shares as i128)
    }
    pub fn set_total_lp_shares_fixed(&mut self, v: I80F48) {
        self.total_lp_shares = v.to_bits() as u128;
    }
    /// L_eff = L_0 * sqrt(T - t)
    pub fn l_effective(&self, now: i64) -> super::Result<I80F48> {
        super::pm_math::l_effective(self.l_zero_fixed(), self.end_ts - now)
    }
    /// 0 (legacy) -> 0.5, else bps / 10_000.
    pub fn initial_price_fixed(&self) -> I80F48 {
        let bps = if self.initial_price_bps == 0 { 5000u32 } else { self.initial_price_bps as u32 };
        I80F48::from_num(bps) / I80F48::from_num(10_000u32)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LpPosition {
    pub owner: [u8; 32],
    pub market: [u8; 32],
    pub shares: u128,
    pub collateral_deposited: u64,
    pub yes_per_share_checkpoint: u128,
    pub no_per_share_checkpoint: u128,
    pub bump: u8,
    pub excess_yes: u64,
    pub excess_no: u64,
}

impl LpPosition {
    pub fn decode(d: &[u8]) -> LpPosition {
        use lp_offsets::*;
        assert!(d.len() >= ACCOUNT_LEN, "lp account too short");
        LpPosition {
            owner: rd_key(d, OWNER),
            market: rd_key(d, MARKET),
            shares: rd_u128(d, SHARES),
            collateral_deposited: rd_u64(d, COLLATERAL_DEPOSITED),
            yes_per_share_checkpoint: rd_u128(d, YES_PER_SHARE_CHECKPOINT),
            no_per_share_checkpoint: rd_u128(d, NO_PER_SHARE_CHECKPOINT),
            bump: d[BUMP],
            excess_yes: rd_u64(d, EXCESS_YES),
            excess_no: rd_u64(d, EXCESS_NO),
        }
    }
}

/// I80F48 bits -> f64, for display only.
pub fn bits_to_f64(bits: u128) -> f64 {
    I80F48::from_bits(bits as i128).to_num::<f64>()
}
