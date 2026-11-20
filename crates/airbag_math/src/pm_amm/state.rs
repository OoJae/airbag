//! Mirrors of the pm-AMM `Market` and `LpPosition` accounts (`state.rs` at d5b407b) and
//! the swap direction enum.
//!
//! Layouts: Borsh, packed, little-endian, after the 8-byte Anchor discriminator; every
//! `u128` "fixed" field holds the raw bits of an I80F48 (48 fractional bits), as the
//! program's own accessors (`I80F48::from_bits(field as i128)`) read them. Offsets,
//! sizes and discriminators: `spikes/pm-amm/INTERFACE.md` §2.3 (checked there against
//! `idls/pm_amm.json` and the deployed bytecode).

use super::math::SwapSide;
use crate::fx::{raw, Fx};
use fixed::types::I80F48;

/// Byte offsets inside the Market account (including the discriminator).
pub mod market_offsets {
    #![allow(missing_docs)]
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
    /// End of the Borsh-serialized fields.
    pub const SERIALIZED_END: usize = 429;
    /// Allocated account size (14 bytes of padding).
    pub const ACCOUNT_LEN: usize = 443;
}

/// Byte offsets inside the LpPosition account (including the discriminator).
pub mod lp_offsets {
    #![allow(missing_docs)]
    pub const OWNER: usize = 8;
    pub const MARKET: usize = 40;
    pub const SHARES: usize = 72;
    pub const COLLATERAL_DEPOSITED: usize = 88;
    pub const YES_PER_SHARE_CHECKPOINT: usize = 96;
    pub const NO_PER_SHARE_CHECKPOINT: usize = 112;
    pub const BUMP: usize = 128;
    pub const EXCESS_YES: usize = 129;
    pub const EXCESS_NO: usize = 137;
    /// Account size.
    pub const ACCOUNT_LEN: usize = 145;
}

/// Why account bytes could not be decoded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecodeError {
    /// Fewer bytes than the serialized layout.
    TooShort,
    /// The 8-byte Anchor discriminator does not match.
    BadDiscriminator,
}

fn rd<const N: usize>(d: &[u8], o: usize) -> [u8; N] {
    let mut a = [0u8; N];
    a.copy_from_slice(&d[o..o + N]);
    a
}

/// The pm-AMM `Market` account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarketState {
    /// Creator, resolver and creator-fee owner.
    pub authority: [u8; 32],
    /// Global u64 id (PDA seed).
    pub market_id: u64,
    /// Collateral mint (USDC).
    pub collateral_mint: [u8; 32],
    /// YES mint.
    pub yes_mint: [u8; 32],
    /// NO mint.
    pub no_mint: [u8; 32],
    /// Collateral vault.
    pub vault: [u8; 32],
    /// Clock at `initialize_market`.
    pub start_ts: i64,
    /// Expiry T.
    pub end_ts: i64,
    /// L_0 (I80F48 bits).
    pub l_zero: u128,
    /// YES reserve x as of `last_accrual_ts` (I80F48 bits).
    pub reserve_yes: u128,
    /// NO reserve y as of `last_accrual_ts` (I80F48 bits).
    pub reserve_no: u128,
    /// Time of the last accrual.
    pub last_accrual_ts: i64,
    /// Released YES per share (I80F48 bits).
    pub cum_yes_per_share: u128,
    /// Released NO per share (I80F48 bits).
    pub cum_no_per_share: u128,
    /// Statistics only.
    pub total_yes_distributed: u64,
    /// Statistics only.
    pub total_no_distributed: u64,
    /// Total LP shares (I80F48 bits).
    pub total_lp_shares: u128,
    /// Resolved flag.
    pub resolved: bool,
    /// 0 unresolved, 1 YES, 2 NO.
    pub winning_side: u8,
    /// PDA bump.
    pub bump: u8,
    /// Zero-padded UTF-8 name.
    pub name: [u8; 64],
    /// Seed price in bps (0 = legacy 50 %).
    pub initial_price_bps: u16,
    /// Group market (default = standalone).
    pub group: [u8; 32],
    /// Entry surplus owed to LPs, not yet minted (YES).
    pub unclaimed_excess_yes: u64,
    /// Entry surplus owed to LPs, not yet minted (NO).
    pub unclaimed_excess_no: u64,
}

impl MarketState {
    /// Anchor discriminator `sha256("account:Market")[..8]` (INTERFACE.md §2.3).
    pub const DISCRIMINATOR: [u8; 8] = [0xdb, 0xbe, 0xd5, 0x37, 0x00, 0xe3, 0xc6, 0x9a];

    /// Decode a Market account (checks length and discriminator).
    pub fn decode(d: &[u8]) -> Result<MarketState, DecodeError> {
        use market_offsets::*;
        if d.len() < SERIALIZED_END {
            return Err(DecodeError::TooShort);
        }
        if d[..8] != Self::DISCRIMINATOR {
            return Err(DecodeError::BadDiscriminator);
        }
        Ok(MarketState {
            authority: rd(d, AUTHORITY),
            market_id: u64::from_le_bytes(rd(d, MARKET_ID)),
            collateral_mint: rd(d, COLLATERAL_MINT),
            yes_mint: rd(d, YES_MINT),
            no_mint: rd(d, NO_MINT),
            vault: rd(d, VAULT),
            start_ts: i64::from_le_bytes(rd(d, START_TS)),
            end_ts: i64::from_le_bytes(rd(d, END_TS)),
            l_zero: u128::from_le_bytes(rd(d, L_ZERO)),
            reserve_yes: u128::from_le_bytes(rd(d, RESERVE_YES)),
            reserve_no: u128::from_le_bytes(rd(d, RESERVE_NO)),
            last_accrual_ts: i64::from_le_bytes(rd(d, LAST_ACCRUAL_TS)),
            cum_yes_per_share: u128::from_le_bytes(rd(d, CUM_YES_PER_SHARE)),
            cum_no_per_share: u128::from_le_bytes(rd(d, CUM_NO_PER_SHARE)),
            total_yes_distributed: u64::from_le_bytes(rd(d, TOTAL_YES_DISTRIBUTED)),
            total_no_distributed: u64::from_le_bytes(rd(d, TOTAL_NO_DISTRIBUTED)),
            total_lp_shares: u128::from_le_bytes(rd(d, TOTAL_LP_SHARES)),
            resolved: d[RESOLVED] != 0,
            winning_side: d[WINNING_SIDE],
            bump: d[BUMP],
            name: rd(d, NAME),
            initial_price_bps: u16::from_le_bytes(rd(d, INITIAL_PRICE_BPS)),
            group: rd(d, GROUP),
            unclaimed_excess_yes: u64::from_le_bytes(rd(d, UNCLAIMED_EXCESS_YES)),
            unclaimed_excess_no: u64::from_le_bytes(rd(d, UNCLAIMED_EXCESS_NO)),
        })
    }

    /// The state `initialize_market` writes (keys zeroed), for host-side modelling.
    pub fn after_initialize(market_id: u64, now: i64, end_ts: i64, initial_price_bps: u16) -> Self {
        MarketState {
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

    /// L_0.
    pub fn l_zero(&self) -> I80F48 {
        I80F48::from_bits(self.l_zero as i128)
    }
    /// Stored YES reserve (as of `last_accrual_ts`).
    pub fn reserve_yes(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_yes as i128)
    }
    /// Stored NO reserve (as of `last_accrual_ts`).
    pub fn reserve_no(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_no as i128)
    }
    /// Released YES per share.
    pub fn cum_yes_per_share(&self) -> I80F48 {
        I80F48::from_bits(self.cum_yes_per_share as i128)
    }
    /// Released NO per share.
    pub fn cum_no_per_share(&self) -> I80F48 {
        I80F48::from_bits(self.cum_no_per_share as i128)
    }
    /// Total LP shares.
    pub fn total_lp_shares(&self) -> I80F48 {
        I80F48::from_bits(self.total_lp_shares as i128)
    }
    /// `L_eff(now) = L_0 · sqrt_fixed(T − now)` with the program's own `sqrt_fixed`.
    pub fn l_eff_at(&self, now: i64) -> super::Result<I80F48> {
        self.l_effective(now).map(raw)
    }

    // --- accessors with the upstream names (used by the vendored code) ---
    pub(crate) fn l_zero_fixed(&self) -> Fx {
        Fx::from_bits(self.l_zero as i128)
    }
    pub(crate) fn set_l_zero_fixed(&mut self, v: Fx) {
        self.l_zero = v.to_bits() as u128;
    }
    pub(crate) fn reserve_yes_fixed(&self) -> Fx {
        Fx::from_bits(self.reserve_yes as i128)
    }
    pub(crate) fn set_reserve_yes_fixed(&mut self, v: Fx) {
        self.reserve_yes = v.to_bits() as u128;
    }
    pub(crate) fn reserve_no_fixed(&self) -> Fx {
        Fx::from_bits(self.reserve_no as i128)
    }
    pub(crate) fn set_reserve_no_fixed(&mut self, v: Fx) {
        self.reserve_no = v.to_bits() as u128;
    }
    pub(crate) fn cum_yes_per_share_fixed(&self) -> Fx {
        Fx::from_bits(self.cum_yes_per_share as i128)
    }
    pub(crate) fn set_cum_yes_per_share_fixed(&mut self, v: Fx) {
        self.cum_yes_per_share = v.to_bits() as u128;
    }
    pub(crate) fn cum_no_per_share_fixed(&self) -> Fx {
        Fx::from_bits(self.cum_no_per_share as i128)
    }
    pub(crate) fn set_cum_no_per_share_fixed(&mut self, v: Fx) {
        self.cum_no_per_share = v.to_bits() as u128;
    }
    pub(crate) fn total_lp_shares_fixed(&self) -> Fx {
        Fx::from_bits(self.total_lp_shares as i128)
    }
    pub(crate) fn set_total_lp_shares_fixed(&mut self, v: Fx) {
        self.total_lp_shares = v.to_bits() as u128;
    }
    /// state.rs `l_effective`.
    pub(crate) fn l_effective(&self, now: i64) -> super::Result<Fx> {
        super::math::l_effective(self.l_zero_fixed(), self.end_ts - now)
    }
    /// state.rs `initial_price_fixed`: 0 (legacy) → 0.5, else bps / 10 000.
    pub(crate) fn initial_price_fixed(&self) -> Fx {
        let bps = if self.initial_price_bps == 0 {
            5000u32
        } else {
            self.initial_price_bps as u32
        };
        Fx::from_num(bps) / Fx::from_num(10_000u32)
    }
}

/// The pm-AMM `LpPosition` account.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LpPosition {
    /// Owner.
    pub owner: [u8; 32],
    /// Market.
    pub market: [u8; 32],
    /// Shares (I80F48 bits).
    pub shares: u128,
    /// USDC deposited (statistics).
    pub collateral_deposited: u64,
    /// Checkpoint of `cum_yes_per_share` (I80F48 bits).
    pub yes_per_share_checkpoint: u128,
    /// Checkpoint of `cum_no_per_share` (I80F48 bits).
    pub no_per_share_checkpoint: u128,
    /// PDA bump.
    pub bump: u8,
    /// Entry surplus owed (YES).
    pub excess_yes: u64,
    /// Entry surplus owed (NO).
    pub excess_no: u64,
}

impl LpPosition {
    /// Anchor discriminator `sha256("account:LpPosition")[..8]` (INTERFACE.md §2.3).
    pub const DISCRIMINATOR: [u8; 8] = [0x69, 0xf1, 0x25, 0xc8, 0xe0, 0x02, 0xfc, 0x5a];

    /// Decode an LpPosition account (checks length and discriminator).
    pub fn decode(d: &[u8]) -> Result<LpPosition, DecodeError> {
        use lp_offsets::*;
        if d.len() < ACCOUNT_LEN {
            return Err(DecodeError::TooShort);
        }
        if d[..8] != Self::DISCRIMINATOR {
            return Err(DecodeError::BadDiscriminator);
        }
        Ok(LpPosition {
            owner: rd(d, OWNER),
            market: rd(d, MARKET),
            shares: u128::from_le_bytes(rd(d, SHARES)),
            collateral_deposited: u64::from_le_bytes(rd(d, COLLATERAL_DEPOSITED)),
            yes_per_share_checkpoint: u128::from_le_bytes(rd(d, YES_PER_SHARE_CHECKPOINT)),
            no_per_share_checkpoint: u128::from_le_bytes(rd(d, NO_PER_SHARE_CHECKPOINT)),
            bump: d[BUMP],
            excess_yes: u64::from_le_bytes(rd(d, EXCESS_YES)),
            excess_no: u64::from_le_bytes(rd(d, EXCESS_NO)),
        })
    }

    /// Shares as I80F48.
    pub fn shares(&self) -> I80F48 {
        I80F48::from_bits(self.shares as i128)
    }
}

/// `SwapDirection` (Borsh tag = discriminant; `swap.rs`, IDL order).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Direction {
    /// USDC in, YES out (2 % fee on the input).
    UsdcToYes = 0,
    /// USDC in, NO out (2 % fee on the input).
    UsdcToNo = 1,
    /// YES in, USDC out (2 % fee on the output).
    YesToUsdc = 2,
    /// NO in, USDC out (2 % fee on the output).
    NoToUsdc = 3,
    /// YES in, NO out (no fee).
    YesToNo = 4,
    /// NO in, YES out (no fee).
    NoToYes = 5,
}

impl Direction {
    /// All six directions in tag order.
    pub const ALL: [Direction; 6] = [
        Direction::UsdcToYes,
        Direction::UsdcToNo,
        Direction::YesToUsdc,
        Direction::NoToUsdc,
        Direction::YesToNo,
        Direction::NoToYes,
    ];

    /// From the Borsh tag.
    pub const fn from_tag(tag: u8) -> Option<Direction> {
        match tag {
            0 => Some(Direction::UsdcToYes),
            1 => Some(Direction::UsdcToNo),
            2 => Some(Direction::YesToUsdc),
            3 => Some(Direction::NoToUsdc),
            4 => Some(Direction::YesToNo),
            5 => Some(Direction::NoToYes),
            _ => None,
        }
    }

    /// The direction's name as in the IDL.
    pub const fn name(self) -> &'static str {
        match self {
            Direction::UsdcToYes => "UsdcToYes",
            Direction::UsdcToNo => "UsdcToNo",
            Direction::YesToUsdc => "YesToUsdc",
            Direction::NoToUsdc => "NoToUsdc",
            Direction::YesToNo => "YesToNo",
            Direction::NoToYes => "NoToYes",
        }
    }

    pub(crate) const fn sides(self) -> (SwapSide, SwapSide) {
        match self {
            Direction::UsdcToYes => (SwapSide::Usdc, SwapSide::Yes),
            Direction::UsdcToNo => (SwapSide::Usdc, SwapSide::No),
            Direction::YesToUsdc => (SwapSide::Yes, SwapSide::Usdc),
            Direction::NoToUsdc => (SwapSide::No, SwapSide::Usdc),
            Direction::YesToNo => (SwapSide::Yes, SwapSide::No),
            Direction::NoToYes => (SwapSide::No, SwapSide::Yes),
        }
    }

    /// USDC is the input (fee on the input).
    pub const fn is_usdc_in(self) -> bool {
        matches!(self, Direction::UsdcToYes | Direction::UsdcToNo)
    }

    /// USDC is the output (fee on the output).
    pub const fn is_usdc_out(self) -> bool {
        matches!(self, Direction::YesToUsdc | Direction::NoToUsdc)
    }
}
