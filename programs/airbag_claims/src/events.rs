//! One event per claims state change. Every buy is also an inner (CPI) pm-AMM
//! swap signed by the buyer; indexers must walk inner instructions to count it
//! (INTERFACE.md §13.6.9).

use anchor_lang::prelude::*;

#[event]
pub struct EscrowInitialized {
    pub rung: Pubkey,
    pub escrow: Pubkey,
}

#[event]
pub struct ClaimBought {
    pub claim: Pubkey,
    pub owner: Pubkey,
    pub rung: Pubkey,
    pub cover: u64,
    pub t0: i64,
    pub amount_in: u64,
    pub fee_in: u64,
    pub tokens_out: u64,
    pub p_bar_bits: i128,
    pub premium: u64,
    pub loading: u64,
    pub dstar_bps: u64,
    pub path_mult_e4: u16,
    pub mode: u8,
}

#[event]
pub struct TouchProven {
    pub rung: Pubkey,
    pub prover: Pubkey,
    pub rule: u8,
    pub publish_time: i64,
    pub price_e18: i128,
    pub posted_slot: u64,
    pub source: Pubkey,
    pub claims_paid: u32,
    pub cover_paid: u64,
    /// The rung's cumulative rule-(a) payouts after this proof (risk 9).
    pub single_rule_paid: u64,
}

#[event]
pub struct ClaimPaid {
    pub claim: Pubkey,
    pub owner: Pubkey,
    pub destination: Pubkey,
    pub cover: u64,
    pub rule: u8,
    pub publish_time: i64,
}

#[event]
pub struct ClaimSold {
    pub claim: Pubkey,
    pub owner: Pubkey,
    pub cover: u64,
    pub usdc_out: u64,
}

#[event]
pub struct ClaimClosed {
    pub claim: Pubkey,
    pub owner: Pubkey,
    pub status: u8,
}

#[event]
pub struct ClaimExpired {
    pub claim: Pubkey,
    pub owner: Pubkey,
    pub cover: u64,
}
