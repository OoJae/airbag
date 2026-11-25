//! One event per vault state change.

use anchor_lang::prelude::*;

#[event]
pub struct VaultInitialized {
    pub admin: Pubkey,
    pub reserve: Pubkey,
    pub vault_authority: Pubkey,
}

#[event]
pub struct ReserveLocked {
    pub rung: Pubkey,
    pub cover: u64,
    pub loading: u64,
    pub locked_total: u64,
    pub locked_rung: u64,
    pub reserve_balance: u64,
    /// The rung's product class and the cover now locked in that class.
    pub class: u8,
    pub locked_class: u64,
    /// The vault's own share of the pool value (P1-L3; 0 when the pool-value
    /// cap is off) and the per-rung cap it produced.
    pub own_pool_value: u64,
    pub rung_cap: u64,
}

#[event]
pub struct ReserveReleased {
    pub rung: Pubkey,
    pub cover: u64,
    pub locked_total: u64,
}

#[event]
pub struct ClaimPaidOut {
    pub rung: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    pub locked_total: u64,
    pub reserve_after: u64,
}

#[event]
pub struct BountyPaid {
    pub destination: Pubkey,
    pub amount: u64,
}

#[event]
pub struct RungSeeded {
    pub rung: Pubkey,
    pub market: Pubkey,
    pub amount: u64,
    pub lp_shares_bits: u128,
    /// Pool score after the seed and the oracle anchor's score it was checked
    /// against (P1-M2), I80F48 bits.
    pub z_pool_bits: i128,
    pub z_anchor_bits: i128,
}

#[event]
pub struct Reanchored {
    pub rung: Pubkey,
    pub direction: u8,
    pub amount_in: u64,
    pub z_before_bits: i128,
    pub z_after_bits: i128,
    pub z_anchor_bits: i128,
}

#[event]
pub struct ResidualsClaimed {
    pub rung: Pubkey,
    pub yes_delta: u64,
    pub no_delta: u64,
    pub final_lock: bool,
}

#[event]
pub struct Collected {
    pub rung: Pubkey,
    pub usdc: u64,
    pub resolved: bool,
}

#[event]
pub struct BreakerTripped {
    pub kind: u8,
    pub asset: u8,
    pub halted_until: i64,
    pub detail: u64,
}

#[event]
pub struct TeamDeposited {
    pub amount: u64,
}

#[event]
pub struct WithdrawalRequested {
    pub amount: u64,
    pub destination: Pubkey,
    pub eta: i64,
}

#[event]
pub struct WithdrawalCancelled {}

#[event]
pub struct WithdrawalExecuted {
    pub amount: u64,
    pub destination: Pubkey,
}

#[event]
pub struct FeesSwept {
    pub total: u64,
    pub reserve: u64,
    pub bounty: u64,
    pub captains: u64,
    pub treasury: u64,
}

#[event]
pub struct VaultParamsQueued {
    pub eta: i64,
}

#[event]
pub struct VaultParamsApplied {
    /// Whether the pm-AMM halt was cleared: only when the live pm-AMM build
    /// matches the rungs config's pin (review O9).
    pub pm_amm_halt_cleared: bool,
    /// The admin after the change (O5).
    pub admin: Pubkey,
}

#[event]
pub struct VaultParamsCancelled {}

/// The pm-AMM halt was cleared because the live build matches the pin again
/// (permissionless `clear_pm_amm_halt`, review P1-L2).
#[event]
pub struct PmAmmHaltCleared {
    pub slot: u64,
}
