//! # airbag_vault
//!
//! Team capital only (champion.md §4.4, program 3). The vault:
//! - backs every open claim from a USDC reserve (I1: reserve >= Σ open cover),
//!   with tier, per-rung and per asset-direction caps;
//! - is the sole LP of every rung (`seed_rung` in the rung's creation
//!   transaction), re-anchors first with band-checked fee-free swaps, and exits
//!   at the final lock (`final_lock`, `collect`);
//! - has breakers anyone can trip with on-chain proof (new sales only);
//! - splits creator fees with an immutable 40/25/15/20 split;
//! - lets the team add capital any time and withdraw FREE reserve only, after
//!   the timelock.
//!
//! Lock, release and pay are callable only by airbag_claims' PDA.

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod logic;
pub mod state;

pub use instructions::*;
pub use state::*;

declare_id!("AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6");

#[program]
pub mod airbag_vault {
    use super::*;

    pub fn initialize_vault(ctx: Context<InitializeVault>, params: VaultParams) -> Result<()> {
        instructions::admin::handle_initialize_vault(ctx, params)
    }

    pub fn queue_params(ctx: Context<VaultAdmin>, params: VaultParams) -> Result<()> {
        instructions::admin::handle_queue_params(ctx, params)
    }

    pub fn cancel_params(ctx: Context<VaultAdmin>) -> Result<()> {
        instructions::admin::handle_cancel_params(ctx)
    }

    pub fn apply_params(ctx: Context<ApplyParams>) -> Result<()> {
        instructions::admin::handle_apply_params(ctx)
    }

    /// Anyone: clear the pm-AMM halt when the live build matches the pin (P1-L2).
    pub fn clear_pm_amm_halt(ctx: Context<ClearPmAmmHalt>) -> Result<()> {
        instructions::admin::handle_clear_pm_amm_halt(ctx)
    }

    pub fn team_deposit(ctx: Context<TeamDeposit>, amount: u64) -> Result<()> {
        instructions::admin::handle_team_deposit(ctx, amount)
    }

    pub fn request_withdrawal(ctx: Context<VaultAdmin>, amount: u64, destination: Pubkey) -> Result<()> {
        instructions::admin::handle_request_withdrawal(ctx, amount, destination)
    }

    pub fn cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
        instructions::admin::handle_cancel_withdrawal(ctx)
    }

    pub fn execute_withdrawal(ctx: Context<ExecuteWithdrawal>) -> Result<()> {
        instructions::admin::handle_execute_withdrawal(ctx)
    }

    pub fn lock_reserve(ctx: Context<LockReserve>, cover: u64, loading: u64) -> Result<()> {
        instructions::reserve::handle_lock_reserve(ctx, cover, loading)
    }

    pub fn release_reserve(ctx: Context<ReleaseReserve>, cover: u64, claims: u64) -> Result<()> {
        instructions::reserve::handle_release_reserve(ctx, cover, claims)
    }

    pub fn pay_claim(ctx: Context<PayClaim>, cover: u64) -> Result<()> {
        instructions::reserve::handle_pay_claim(ctx, cover)
    }

    pub fn pay_bounty(ctx: Context<PayBounty>, amount: u64) -> Result<()> {
        instructions::reserve::handle_pay_bounty(ctx, amount)
    }

    pub fn seed_rung(ctx: Context<SeedRung>, amount: u64) -> Result<()> {
        instructions::liquidity::handle_seed_rung(ctx, amount)
    }

    pub fn reanchor(ctx: Context<Reanchor>, direction: u8, amount_in: u64, min_output: u64) -> Result<()> {
        instructions::liquidity::handle_reanchor(ctx, direction, amount_in, min_output)
    }

    pub fn claim_residuals(ctx: Context<LpExit>) -> Result<()> {
        instructions::liquidity::handle_claim_residuals(ctx)
    }

    pub fn final_lock(ctx: Context<LpExit>) -> Result<()> {
        instructions::liquidity::handle_final_lock(ctx)
    }

    pub fn collect(ctx: Context<Collect>) -> Result<()> {
        instructions::liquidity::handle_collect(ctx)
    }

    pub fn trip_breaker(ctx: Context<TripBreaker>, kind: u8) -> Result<()> {
        instructions::breakers::handle_trip_breaker(ctx, kind)
    }

    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        instructions::fees::handle_sweep_fees(ctx)
    }
}
