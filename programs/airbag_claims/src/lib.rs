//! # airbag_claims
//!
//! Pay-on-touch claims (champion.md §4.4, program 2).
//! - `init_rung_escrow`: the per-rung escrow and its YES/NO/USDC accounts.
//! - `buy_claim`: user-signed pm-AMM `UsdcToYes` swap via CPI, 2X YES into
//!   escrow, loading into the reserve, cover locked in the vault.
//! - `prove_touch`: anyone with a signed print through the barrier pays every
//!   covered claim in the batch (wallet payout; the Phoenix deposit is client
//!   side in v1).
//! - `sell_back`: owner exits through the pool.
//! - `expire_batch`: anyone closes claims after the proof window.
//! - `close_claim`: the owner reclaims a terminal claim's rent.
//!
//! No instruction takes a price, odds or outcome argument.

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod logic;
pub mod state;

pub use instructions::*;
pub use logic::BuyArgs;
pub use state::*;

declare_id!("AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe");

#[program]
pub mod airbag_claims {
    use super::*;

    pub fn init_rung_escrow(ctx: Context<InitRungEscrow>) -> Result<()> {
        instructions::escrow::handle_init_rung_escrow(ctx)
    }

    pub fn buy_claim<'info>(ctx: Context<'info, BuyClaim<'info>>, args: BuyArgs) -> Result<()> {
        instructions::buy::handle_buy_claim(ctx, args)
    }

    /// `rule`: 0 single print, 1 two prints, 2 Chainlink report (feature
    /// `chainlink`; `chainlink_report` is the Snappy-compressed signed report,
    /// empty otherwise).
    pub fn prove_touch<'info>(ctx: Context<'info, ProveTouch<'info>>, rule: u8, chainlink_report: Vec<u8>) -> Result<()> {
        instructions::prove::handle_prove_touch(ctx, rule, chainlink_report)
    }

    pub fn sell_back(ctx: Context<SellBack>, min_usdc_out: u64) -> Result<()> {
        instructions::sell::handle_sell_back(ctx, min_usdc_out)
    }

    pub fn expire_batch<'info>(ctx: Context<'info, ExpireBatch<'info>>) -> Result<()> {
        instructions::expire::handle_expire_batch(ctx)
    }

    pub fn close_claim(ctx: Context<CloseClaim>) -> Result<()> {
        instructions::close::handle_close_claim(ctx)
    }
}
