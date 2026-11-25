//! # airbag_rungs
//!
//! Rung factory and resolver (champion.md §4.4, program 1). Creates pm-AMM
//! "S_T <= B" markets whose `market.authority` is this program's MarketAuthority
//! PDA, samples volatility, records the 5-checkpoint Pyth fixing and resolves
//! every rung from it. Reusable by any pm-AMM builder: the resolve path has no
//! key and no outcome argument.
//!
//! Instructions:
//! - admin (timelocked, durable-nonce-rejecting): `stage_write` (chunked
//!   config/tables bytes, review P1-H1), `initialize_config`,
//!   `propose_config` / `apply_config` / `cancel_config` (72 h floor),
//!   `propose_repin` / `apply_repin` / `cancel_repin` (pin-only, 24 h), `init_vol`,
//!   `update_tables` / `activate_tables` / `cancel_tables`; guardian: `set_pause`.
//! - rung factory: `create_rung` (CPI `initialize_market`, must be followed by
//!   `airbag_vault::seed_rung` in the same transaction).
//! - permissionless: `vol_sample`, `record_checkpoint`, `challenge_checkpoint`,
//!   `record_chainlink_checkpoint` (feature `chainlink`), `settle_rungs`,
//!   `fallback_settle` (CPI `resolve_market`), `flag_dependency_change`,
//!   `forward_creator_fees`.

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod logic;
pub mod state;

pub use instructions::*;
pub use logic::CreateRungArgs;
pub use state::*;

declare_id!("AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2");

#[program]
pub mod airbag_rungs {
    use super::*;

    /// Write one chunk (<= 620 B) of a staged config (kind 0) or tables
    /// (kind 1) object; offset 0 starts a new session (review P1-H1).
    pub fn stage_write(ctx: Context<StageWrite>, kind: u8, offset: u16, data: Vec<u8>) -> Result<()> {
        instructions::admin::handle_stage_write(ctx, kind, offset, data)
    }

    /// Initialise from the staged `ConfigParams` whose sha256 is `params_hash`.
    pub fn initialize_config(ctx: Context<InitializeConfig>, params_hash: [u8; 32]) -> Result<()> {
        instructions::admin::handle_initialize_config(ctx, params_hash)
    }

    /// Queue the staged `ConfigParams` whose sha256 is `params_hash`.
    pub fn propose_config(ctx: Context<ProposeConfig>, params_hash: [u8; 32]) -> Result<()> {
        instructions::admin::handle_propose_config(ctx, params_hash)
    }

    pub fn apply_config(ctx: Context<ApplyConfig>) -> Result<()> {
        instructions::admin::handle_apply_config(ctx)
    }

    pub fn cancel_config(ctx: Context<CancelConfig>) -> Result<()> {
        instructions::admin::handle_cancel_config(ctx)
    }

    pub fn set_pause(ctx: Context<SetPause>, sales_paused: bool, reanchor_paused: bool) -> Result<()> {
        instructions::admin::handle_set_pause(ctx, sales_paused, reanchor_paused)
    }

    pub fn propose_repin<'info>(ctx: Context<'info, ProposeRepin<'info>>, mask: u8, slots: [u64; 6]) -> Result<()> {
        instructions::admin::handle_propose_repin(ctx, mask, slots)
    }

    pub fn apply_repin(ctx: Context<ApplyRepin>) -> Result<()> {
        instructions::admin::handle_apply_repin(ctx)
    }

    pub fn cancel_repin(ctx: Context<CancelRepin>) -> Result<()> {
        instructions::admin::handle_cancel_repin(ctx)
    }

    pub fn flag_dependency_change(ctx: Context<FlagDependencyChange>, pin_index: u8) -> Result<()> {
        instructions::admin::handle_flag_dependency_change(ctx, pin_index)
    }

    pub fn init_vol(ctx: Context<InitVol>, asset: u8, initial_sigma_bps: u64) -> Result<()> {
        instructions::admin::handle_init_vol(ctx, asset, initial_sigma_bps)
    }

    /// Queue the staged `TablesParams` whose sha256 is `params_hash` as `version`.
    pub fn update_tables(ctx: Context<UpdateTables>, version: u16, params_hash: [u8; 32]) -> Result<()> {
        instructions::admin::handle_update_tables(ctx, version, params_hash)
    }

    pub fn activate_tables(ctx: Context<ActivateTables>) -> Result<()> {
        instructions::admin::handle_activate_tables(ctx)
    }

    pub fn cancel_tables(ctx: Context<CancelTables>) -> Result<()> {
        instructions::admin::handle_cancel_tables(ctx)
    }

    pub fn create_rung(ctx: Context<CreateRung>, args: CreateRungArgs) -> Result<()> {
        instructions::create_rung::handle_create_rung(ctx, args)
    }

    pub fn vol_sample(ctx: Context<VolSample>) -> Result<()> {
        instructions::oracle::handle_vol_sample(ctx)
    }

    pub fn record_checkpoint(ctx: Context<RecordCheckpoint>, slot: u8) -> Result<()> {
        instructions::oracle::handle_record_checkpoint(ctx, slot)
    }

    pub fn challenge_checkpoint(ctx: Context<RecordCheckpoint>, slot: u8) -> Result<()> {
        instructions::oracle::handle_challenge_checkpoint(ctx, slot)
    }

    pub fn record_chainlink_checkpoint(
        ctx: Context<RecordChainlinkCheckpoint>,
        slot: u8,
        compressed_report: Vec<u8>,
    ) -> Result<()> {
        instructions::oracle::handle_record_chainlink_checkpoint(ctx, slot, compressed_report)
    }

    pub fn settle_rungs<'info>(ctx: Context<'info, SettleRungs<'info>>) -> Result<()> {
        instructions::settle::handle_settle_rungs(ctx)
    }

    pub fn fallback_settle<'info>(ctx: Context<'info, SettleRungs<'info>>) -> Result<()> {
        instructions::settle::handle_fallback_settle(ctx)
    }

    pub fn forward_creator_fees(ctx: Context<ForwardCreatorFees>) -> Result<()> {
        instructions::fees::handle_forward_creator_fees(ctx)
    }
}
