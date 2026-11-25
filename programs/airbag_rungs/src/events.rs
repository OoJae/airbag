//! One event per state change (the pm-AMM emits none; the indexer decodes these
//! alongside pm-AMM instruction data).

use anchor_lang::prelude::*;

#[event]
pub struct ConfigInitialized {
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub market_authority: Pubkey,
    /// sha256 of the staged `ConfigParams` (review P1-H1).
    pub params_hash: [u8; 32],
}

#[event]
pub struct ConfigProposed {
    pub eta: i64,
    /// sha256 of the staged `ConfigParams`; the decoded params are readable in
    /// `PendingConfig` for the whole timelock.
    pub params_hash: [u8; 32],
}

/// A chunk of a config or tables write was staged (review P1-H1).
#[event]
pub struct StageWritten {
    pub kind: u8,
    pub writer: Pubkey,
    pub offset: u16,
    pub len: u16,
    /// sha256 of the whole stage after this chunk: equal to the expected hash
    /// once the last chunk is in.
    pub stage_hash: [u8; 32],
}

#[event]
pub struct ConfigApplied {
    pub proof_extension_s: i64,
    pub outage_cleared: bool,
    /// The admin after the change (O5: rotation goes through the timelock).
    pub admin: Pubkey,
}

#[event]
pub struct ConfigCancelled {}

/// A pin-only re-allowlisting was queued (review O2).
#[event]
pub struct RepinProposed {
    pub mask: u8,
    pub slots: [u64; 6],
    pub eta: i64,
}

#[event]
pub struct RepinApplied {
    pub mask: u8,
    pub slots: [u64; 6],
    pub proof_extension_s: i64,
    pub outage_cleared: bool,
}

#[event]
pub struct RepinCancelled {}

#[event]
pub struct PauseSet {
    pub by: Pubkey,
    pub sales_paused: bool,
    pub reanchor_paused: bool,
}

#[event]
pub struct DependencyChangeFlagged {
    pub pin_index: u8,
    pub program: Pubkey,
    pub found_slot: u64,
    pub pinned_slot: u64,
    pub outage_since: i64,
}

#[event]
pub struct VolInitialized {
    pub asset: u8,
    pub var_bits: u128,
}

#[event]
pub struct VolSampled {
    pub asset: u8,
    /// The grid point this sample fixes (P6/O1).
    pub grid_ts: i64,
    pub publish_time: i64,
    pub price: i64,
    pub var_bits: u128,
    pub return_sigmas_e4: u64,
    /// True for the first sample and for a re-base after a stall (no variance update).
    pub rebased: bool,
    /// `logic::VolStep` as u8: 0 start, 1 sample, 2 re-base, 3 skip (the grid
    /// point's crossing print was unusable, P1-M1), 4 catch-up (raise-only).
    pub step: u8,
    /// Seconds the closed return spans (0 for start, re-base and skip).
    pub span_s: i64,
}

#[event]
pub struct TablesStaged {
    pub version: u16,
    pub activates_at: i64,
    /// sha256 of the staged `TablesParams` (review P1-H1).
    pub params_hash: [u8; 32],
}

#[event]
pub struct TablesActivated {
    pub version: u16,
}

#[event]
pub struct TablesCancelled {
    pub version: u16,
}

#[event]
pub struct RungCreated {
    pub rung: Pubkey,
    pub market: Pubkey,
    pub market_id: u64,
    pub fixing: Pubkey,
    pub asset: u8,
    pub direction: u8,
    pub barrier_e8: i64,
    pub end_ts: i64,
    pub seed_price_bps: u16,
    /// Product class (0 cover, 1 ladder).
    pub class: u8,
}

#[event]
pub struct CheckpointRecorded {
    pub fixing: Pubkey,
    pub slot: u8,
    pub publish_time: i64,
    pub price: i64,
    pub exponent: i32,
    pub value_e18: i128,
    pub source: Pubkey,
    pub chainlink: bool,
}

#[event]
pub struct CheckpointChallenged {
    pub fixing: Pubkey,
    pub slot: u8,
    /// 0 = replaced by an earlier print, 1 = voided (equivocation).
    pub outcome: u8,
    pub publish_time: i64,
    pub source: Pubkey,
}

#[event]
pub struct FixingSettled {
    pub fixing: Pubkey,
    pub mode: u8,
    pub value_e18: i128,
}

#[event]
pub struct RungSettled {
    pub rung: Pubkey,
    pub market: Pubkey,
    pub yes_won: bool,
    pub value_e18: i128,
    pub barrier_e8: i64,
}

#[event]
pub struct CreatorFeesForwarded {
    pub amount: u64,
    pub destination: Pubkey,
}
