//! Admin, guardian and timelock instructions.
//!
//! - Every admin instruction rejects durable-nonce transactions (instruction 0
//!   = AdvanceNonceAccount; the Drift vector).
//! - Config and table changes are queued with an ETA of `now + timelock` and
//!   applied by anyone after it, so the admin can never skip the delay.
//! - The guardian can pause new sales and re-anchoring only.
//! - `ConfigParams` (1,237 B) and `TablesParams` (2,208 B) do not fit one transaction as
//!   arguments (review P1-H1): they are written in chunks with `stage_write`
//!   and consumed by `initialize_config`, `propose_config` and `update_tables`,
//!   each naming the sha256 of the bytes it expects. Every admin instruction,
//!   chunks included, fits one 1,232-byte packet and one Squads v4
//!   `vault_transaction_create` (tests/litesvm/tests/hardening.rs).

use crate::constants::*;
use crate::errors::RungsError;
use crate::events::*;
use crate::logic;
use crate::state::*;
use airbag_guard::onchain::{check_pin, reject_durable_nonce};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

#[derive(Accounts)]
#[instruction(kind: u8)]
pub struct StageWrite<'info> {
    /// Before `initialize_config`: this program's upgrade authority (config
    /// stage only). Afterwards: the admin. Pays the stage's rent once.
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(
        init_if_needed,
        payer = writer,
        space = 8 + Stage::SPACE,
        seeds = [STAGE, &kind.to_le_bytes()],
        bump
    )]
    pub stage: Box<Account<'info, Stage>>,
    /// CHECK: the config PDA, read raw: it does not exist before
    /// `initialize_config`; afterwards its admin (bytes 8..40, after the
    /// discriminator) is the only writer.
    #[account(seeds = [CONFIG], bump)]
    pub config: UncheckedAccount<'info>,
    /// This program's ProgramData: its upgrade authority writes the config
    /// stage before initialisation (as it signs `initialize_config`).
    #[account(seeds = [crate::ID.as_ref()], bump, seeds::program = bpf_loader_upgradeable::ID)]
    pub program_data: Account<'info, ProgramData>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Admin (or, before initialisation, the upgrade authority): write `data` at
/// `offset` of the staged object of `kind` (0 config, 1 tables). A write at
/// offset 0 starts a new zero-filled session; chunks are at most
/// `STAGE_CHUNK_MAX` (620) bytes. Durable nonces are refused.
pub fn handle_stage_write(ctx: Context<StageWrite>, kind: u8, offset: u16, data: Vec<u8>) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let authority = stage_authority(&ctx.accounts.config, &ctx.accounts.program_data, kind)?;
    let writer = ctx.accounts.writer.key();
    require_keys_eq!(writer, authority, RungsError::StageNotAuthorized);
    let s = &mut ctx.accounts.stage;
    logic::stage_chunk(s, kind, &writer, offset, &data)?;
    s.bump = ctx.bumps.stage;
    emit!(StageWritten { kind, writer, offset, len: data.len() as u16, stage_hash: logic::stage_hash(&s.bytes) });
    Ok(())
}

/// Who may write a stage of `kind`: the admin once the config exists, the
/// upgrade authority before (config stage only).
fn stage_authority(config: &UncheckedAccount, program_data: &ProgramData, kind: u8) -> Result<Pubkey> {
    use anchor_lang::Discriminator;
    if *config.owner == crate::ID && !config.data_is_empty() {
        let d = config.try_borrow_data()?;
        require!(d.len() >= 40 && d[..8] == *Config::DISCRIMINATOR, RungsError::StageInvalid);
        Ok(Pubkey::try_from(&d[8..40]).map_err(|_| error!(RungsError::StageInvalid))?)
    } else {
        require!(kind == STAGE_KIND_CONFIG, RungsError::StageInvalid);
        program_data.upgrade_authority_address.ok_or_else(|| error!(RungsError::StageNotAuthorized))
    }
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    /// Must be this program's upgrade authority (stops a front-run init).
    #[account(mut)]
    pub deployer: Signer<'info>,
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(deployer.key()) @ RungsError::InvalidParams
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = deployer, space = 8 + Config::INIT_SPACE, seeds = [CONFIG], bump)]
    pub config: Box<Account<'info, Config>>,
    /// The staged `ConfigParams`, written by the deployer (review P1-H1).
    #[account(mut, seeds = [STAGE, &STAGE_KIND_CONFIG.to_le_bytes()], bump = stage.bump)]
    pub stage: Box<Account<'info, Stage>>,
    /// CHECK: System-owned PDA with no data; signs pm-AMM CPIs and pays their rent.
    #[account(seeds = [MARKET_AUTHORITY], bump)]
    pub market_authority: UncheckedAccount<'info>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// Creator-fee account ATA(market_authority, USDC): must exist before any
    /// user swap, since `creator_usdc` must be owned by `market.authority`.
    /// `init_if_needed`: the PDA is public, so a pre-created ATA must not be able
    /// to block the one-time initialisation (review finding H2).
    #[account(
        init_if_needed,
        payer = deployer,
        associated_token::mint = usdc_mint,
        associated_token::authority = market_authority
    )]
    pub fee_account: Box<Account<'info, TokenAccount>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(ctx: Context<InitializeConfig>, params_hash: [u8; 32]) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let deployer = ctx.accounts.deployer.key();
    let a = &mut *ctx.accounts;
    staged_config_into(&mut a.config.params, &mut a.stage, &deployer, &params_hash)?;
    let c = &mut ctx.accounts.config;
    let admin = c.params.admin;
    c.admin = admin;
    c.usdc_mint = ctx.accounts.usdc_mint.key();
    c.active_tables_version = 0;
    c.sales_paused = true; // nothing sells until tables are active and the admin unpauses
    c.reanchor_paused = false;
    c.oracle_outage_since = 0;
    c.proof_extension_s = 0;
    c.last_outage_end = 0;
    c.rungs_created = 0;
    c.authority_bump = ctx.bumps.market_authority;
    c.bump = ctx.bumps.config;
    emit!(ConfigInitialized {
        admin,
        usdc_mint: c.usdc_mint,
        market_authority: ctx.accounts.market_authority.key(),
        params_hash,
    });
    Ok(())
}

/// Decode a finished config stage written by `writer` into `dst` (an account
/// field, on the heap) and validate it (review P1-H1).
fn staged_config_into(dst: &mut ConfigParams, stage: &mut Stage, writer: &Pubkey, params_hash: &[u8; 32]) -> Result<()> {
    let bytes = logic::take_stage(stage, STAGE_KIND_CONFIG, writer, params_hash)?;
    logic::decode_config_into(dst, &bytes)?;
    logic::validate_config(dst)?;
    Ok(())
}

#[derive(Accounts)]
pub struct ProposeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = admin, space = 8 + PendingConfig::INIT_SPACE, seeds = [PENDING_CONFIG], bump)]
    pub pending: Box<Account<'info, PendingConfig>>,
    /// The staged `ConfigParams`, written by the admin (review P1-H1).
    #[account(mut, seeds = [STAGE, &STAGE_KIND_CONFIG.to_le_bytes()], bump = stage.bump)]
    pub stage: Box<Account<'info, Stage>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Admin: queue the staged config (the bytes whose sha256 is `params_hash`)
/// behind the timelock. The decoded params sit in `PendingConfig` for anyone
/// to read until the ETA.
pub fn handle_propose_config(ctx: Context<ProposeConfig>, params_hash: [u8; 32]) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let admin = ctx.accounts.admin.key();
    let a = &mut *ctx.accounts;
    staged_config_into(&mut a.pending.params, &mut a.stage, &admin, &params_hash)?;
    let now = Clock::get()?.unix_timestamp;
    let eta = airbag_guard::caps::timelock_eta(now, ctx.accounts.config.params.timelock_s)?;
    let p = &mut ctx.accounts.pending;
    p.eta = eta;
    p.bump = ctx.bumps.pending;
    emit!(ConfigProposed { eta, params_hash });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelConfig<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PENDING_CONFIG], bump = pending.bump)]
    pub pending: Box<Account<'info, PendingConfig>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handle_cancel_config(ctx: Context<CancelConfig>) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let p = &mut ctx.accounts.pending;
    require!(p.eta != 0, RungsError::NothingQueued);
    p.eta = 0;
    emit!(ConfigCancelled {});
    Ok(())
}

#[derive(Accounts)]
pub struct ApplyConfig<'info> {
    #[account(mut, seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PENDING_CONFIG], bump = pending.bump)]
    pub pending: Box<Account<'info, PendingConfig>>,
    /// CHECK: ProgramData of the Pyth Core receiver; must be the address the
    /// QUEUED config pins (checked in the handler, R2).
    pub pyth_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Pyth Pro-compatible receiver (as above).
    pub pyth_pro_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Core receiver (as above).
    pub wormhole_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Pro-compatible receiver (as above).
    pub wormhole_pro_program_data: UncheckedAccount<'info>,
}

/// Anyone may apply a queued config once its ETA has passed.
///
/// During an oracle outage, applying ends the outage (and adds its duration to
/// every proof deadline) only if the applied config pins the live builds of
/// both receivers and both Wormhole receivers; otherwise the params apply and
/// the outage stays (review finding R2). Before this, applying ANY queued
/// config ended the outage, even one proposed before the redeploy that re-pinned
/// nothing, so expiries resumed while proofs through the changed stack still
/// failed their pin check.
///
/// The four ProgramData accounts are named and must be the addresses the
/// applied config pins, so the result depends on chain state alone: a caller
/// cannot consume a valid re-pin while leaving the outage on by omitting or
/// swapping accounts.
pub fn handle_apply_config(ctx: Context<ApplyConfig>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    airbag_guard::caps::check_timelock(a.pending.eta, now)?;
    let mut params = a.pending.params;
    // never roll a pin back to an older build: a config queued before an
    // apply_repin must not undo it (O2)
    params.pins = logic::merge_pins(&a.config.params.pins, &params.pins);
    let shown = [
        &a.pyth_core_program_data,
        &a.pyth_pro_program_data,
        &a.wormhole_core_program_data,
        &a.wormhole_pro_program_data,
    ];
    let repinned = outage_pins_live(&params.pins, shown)?;

    ctx.accounts.pending.eta = 0;
    let c = &mut ctx.accounts.config;
    c.params = params;
    // O5: the admin rotates only through this timelocked path
    c.admin = params.admin;
    let outage_cleared = end_outage_if(c, repinned, now);
    emit!(ConfigApplied { proof_extension_s: c.proof_extension_s, outage_cleared, admin: c.admin });
    Ok(())
}

/// Do the four Pyth-path pins match the live builds shown? The accounts must be
/// the ProgramData addresses `pins` names, in pin order (R2), so the result
/// depends on chain state alone.
fn outage_pins_live(pins: &[PinParams; NUM_PINS], shown: [&UncheckedAccount; 4]) -> Result<bool> {
    for (i, acc) in shown.iter().enumerate() {
        require_keys_eq!(acc.key(), pins[i].program_data, RungsError::PinAccountMismatch);
    }
    let datas = shown.iter().map(|acc| acc.try_borrow_data()).collect::<core::result::Result<Vec<_>, _>>()?;
    let observed: Vec<([u8; 32], [u8; 32], &[u8])> =
        shown.iter().zip(datas.iter()).map(|(acc, d)| (acc.key().to_bytes(), acc.owner.to_bytes(), &d[..])).collect();
    Ok(logic::outage_repinned(pins, &observed))
}

/// End an active outage when every Pyth-path pin matches the live build: the
/// outage's duration is added to the proof extension and checkpoint challenge
/// windows restart now (see `Fixing::views_after_outage`).
fn end_outage_if(c: &mut Config, repinned: bool, now: i64) -> bool {
    let cleared = c.oracle_outage_since != 0 && repinned;
    if cleared {
        c.proof_extension_s = c.proof_extension_s.saturating_add(now - c.oracle_outage_since);
        c.oracle_outage_since = 0;
        c.last_outage_end = now;
    }
    cleared
}

#[derive(Accounts)]
pub struct ProposeRepin<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = admin, space = 8 + PendingRepin::INIT_SPACE, seeds = [PENDING_REPIN], bump)]
    pub pending: Box<Account<'info, PendingRepin>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Admin: queue the re-allowlisting of redeployed dependencies (review O2;
/// PLAN.md "Dependency changes: new Phoenix, Hawkeye, Pyth or Chainlink builds
/// are re-allowlisted by the multisig after a 24h delay").
///
/// Remaining accounts: the current ProgramData of every pin in `mask`, in pin
/// order; each must already show the proposed (newer) deploy slot. The queue
/// waits `repin_delay_s` (24 h), not the 72 h config timelock, and can only
/// move pins to the live build of the same program: a new program or
/// ProgramData address still needs `propose_config`. A new proposal replaces
/// the queued one.
pub fn handle_propose_repin<'info>(ctx: Context<'info, ProposeRepin<'info>>, mask: u8, slots: [u64; NUM_PINS]) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let rem = ctx.remaining_accounts;
    let datas = rem.iter().map(|acc| acc.try_borrow_data()).collect::<core::result::Result<Vec<_>, _>>()?;
    let observed: Vec<([u8; 32], [u8; 32], &[u8])> =
        rem.iter().zip(datas.iter()).map(|(acc, d)| (acc.key.to_bytes(), acc.owner.to_bytes(), &d[..])).collect();
    let program_data = logic::check_repin(&ctx.accounts.config.params.pins, mask, &slots, &observed)?;
    drop(observed);
    drop(datas);
    let now = Clock::get()?.unix_timestamp;
    let eta = airbag_guard::caps::timelock_eta(now, ctx.accounts.config.params.repin_delay_s)?;
    let p = &mut ctx.accounts.pending;
    p.mask = mask;
    p.slots = slots;
    p.program_data = program_data;
    p.eta = eta;
    p.bump = ctx.bumps.pending;
    emit!(RepinProposed { mask, slots, eta });
    Ok(())
}

#[derive(Accounts)]
pub struct ApplyRepin<'info> {
    #[account(mut, seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PENDING_REPIN], bump = pending.bump)]
    pub pending: Box<Account<'info, PendingRepin>>,
    /// CHECK: ProgramData of the Pyth Core receiver (the address the pins name, R2).
    pub pyth_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Pyth Pro-compatible receiver.
    pub pyth_pro_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Core receiver.
    pub wormhole_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Pro-compatible receiver.
    pub wormhole_pro_program_data: UncheckedAccount<'info>,
}

/// Anyone, after `repin_delay_s`: move the queued pins to their new slots, and
/// end an oracle outage if every Pyth-path pin now matches the live build (the
/// same rule and the same four named accounts as `apply_config`, R2).
pub fn handle_apply_repin(ctx: Context<ApplyRepin>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    airbag_guard::caps::check_timelock(a.pending.eta, now)?;
    let (mask, slots, program_data) = (a.pending.mask, a.pending.slots, a.pending.program_data);
    let mut pins = a.config.params.pins;
    logic::apply_repin(&mut pins, mask, &slots, &program_data)?;
    let shown = [
        &a.pyth_core_program_data,
        &a.pyth_pro_program_data,
        &a.wormhole_core_program_data,
        &a.wormhole_pro_program_data,
    ];
    let repinned = outage_pins_live(&pins, shown)?;

    ctx.accounts.pending.eta = 0;
    let c = &mut ctx.accounts.config;
    c.params.pins = pins;
    let outage_cleared = end_outage_if(c, repinned, now);
    emit!(RepinApplied { mask, slots, proof_extension_s: c.proof_extension_s, outage_cleared });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelRepin<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PENDING_REPIN], bump = pending.bump)]
    pub pending: Box<Account<'info, PendingRepin>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handle_cancel_repin(ctx: Context<CancelRepin>) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let p = &mut ctx.accounts.pending;
    require!(p.eta != 0, RungsError::NothingQueued);
    p.eta = 0;
    emit!(RepinCancelled {});
    Ok(())
}

#[derive(Accounts)]
pub struct SetPause<'info> {
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG],
        bump = config.bump,
        constraint = signer.key() == config.params.guardian || signer.key() == config.admin @ RungsError::NotGuardian
    )]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: instructions sysvar (durable-nonce check when un-pausing).
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
}

/// Guardian or admin: pause new sales and re-anchoring; admin only: resume
/// them (review finding R4). Payouts, expiries, settlement and reserves have
/// no pause.
///
/// Pausing may come from a pre-signed durable-nonce transaction (a legitimate
/// emergency button). Un-pausing may not: a stale pre-signed resume executed
/// during an incident is the Drift vector (PLAN.md "Nonce rejection"; review
/// finding M4).
pub fn handle_set_pause(ctx: Context<SetPause>, sales_paused: bool, reanchor_paused: bool) -> Result<()> {
    let loosens = logic::pause_loosens(ctx.accounts.config.sales_paused, ctx.accounts.config.reanchor_paused, sales_paused, reanchor_paused);
    let signer = ctx.accounts.signer.key();
    require!(
        logic::set_pause_allowed(signer == ctx.accounts.config.admin, signer == ctx.accounts.config.params.guardian, loosens),
        RungsError::NotGuardian
    );
    if loosens {
        reject_durable_nonce(&ctx.accounts.instructions)?;
    }
    let c = &mut ctx.accounts.config;
    c.sales_paused = sales_paused;
    c.reanchor_paused = reanchor_paused;
    emit!(PauseSet { by: ctx.accounts.signer.key(), sales_paused, reanchor_paused });
    Ok(())
}

#[derive(Accounts)]
pub struct FlagDependencyChange<'info> {
    #[account(mut, seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: the pinned ProgramData; its address is checked against the pin.
    pub program_data: UncheckedAccount<'info>,
}

/// Anyone: show that a pinned Pyth dependency (receiver or Wormhole receiver)
/// was redeployed. Proofs and checkpoints stop and the proof window starts
/// extending until the multisig re-pins (PLAN.md "Dependency changes").
pub fn handle_flag_dependency_change(ctx: Context<FlagDependencyChange>, pin_index: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let c = &mut ctx.accounts.config;
    require!(is_outage_pin(pin_index as usize), RungsError::PinIndexInvalid);
    let pin = *c.params.pins.get(pin_index as usize).ok_or(RungsError::PinIndexInvalid)?;
    let pin_g = logic::to_pin(pin);
    match check_pin(&ctx.accounts.program_data, &pin_g) {
        Ok(_) => return err!(RungsError::DependencyUnchanged),
        Err(_) => {
            // only a real redeploy counts: the account must still be the pinned
            // ProgramData with a different slot
            let data = ctx.accounts.program_data.try_borrow_data()?;
            let h = airbag_guard::program_data::parse_header(&data)?;
            require!(
                ctx.accounts.program_data.key() == pin.program_data
                    && *ctx.accounts.program_data.owner == bpf_loader_upgradeable::ID
                    && h.slot != pin.slot,
                RungsError::DependencyUnchanged
            );
            if c.oracle_outage_since == 0 {
                c.oracle_outage_since = now;
            }
            emit!(DependencyChangeFlagged {
                pin_index,
                program: pin.program,
                found_slot: h.slot,
                pinned_slot: pin.slot,
                outage_since: c.oracle_outage_since,
            });
        }
    }
    Ok(())
}

#[derive(Accounts)]
#[instruction(asset: u8)]
pub struct InitVol<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = admin, space = 8 + VolState::INIT_SPACE, seeds = [VOL, &asset.to_le_bytes()], bump)]
    pub vol: Box<Account<'info, VolState>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Admin: create the asset's EWMA state with a seed σ (annual, bps).
pub fn handle_init_vol(ctx: Context<InitVol>, asset: u8, initial_sigma_bps: u64) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    require!(ctx.accounts.config.asset(asset).is_some(), RungsError::AssetNotEnabled);
    require!(initial_sigma_bps > 0 && initial_sigma_bps <= 100_000, RungsError::InvalidParams);
    let v = &mut ctx.accounts.vol;
    v.asset = asset;
    v.var_bits = airbag_guard::pricing::var_bits_from_sigma_bps(initial_sigma_bps)?;
    v.last_price = 0;
    v.last_exponent = 0;
    v.last_publish_time = 0;
    v.samples = 0;
    v.last_return_sigmas_e4 = 0;
    v.bump = ctx.bumps.vol;
    v.last_grid_ts = 0;
    emit!(VolInitialized { asset, var_bits: v.var_bits });
    Ok(())
}

#[derive(Accounts)]
#[instruction(version: u16)]
pub struct UpdateTables<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = admin, space = 8 + Tables::INIT_SPACE, seeds = [TABLES, &version.to_le_bytes()], bump)]
    pub tables: Box<Account<'info, Tables>>,
    /// The staged `TablesParams`, written by the admin (review P1-H1).
    #[account(mut, seeds = [STAGE, &STAGE_KIND_TABLES.to_le_bytes()], bump = stage.bump)]
    pub stage: Box<Account<'info, Stage>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Admin: queue the staged tables (sha256 `params_hash`) as version
/// `version`; it activates after the timelock, or at once while no version is
/// active yet (docs/TABLES.md V2.18).
pub fn handle_update_tables(ctx: Context<UpdateTables>, version: u16, params_hash: [u8; 32]) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let admin = ctx.accounts.admin.key();
    let bytes = logic::take_stage(&mut ctx.accounts.stage, STAGE_KIND_TABLES, &admin, &params_hash)?;
    // the grids deserialise into the heap (TablesParams boxes them), so this frame
    // holds only the small fields
    let params = TablesParams::try_from_slice(&bytes).map_err(|_| error!(RungsError::StageInvalid))?;
    logic::validate_tables(&params)?;
    require!(version > ctx.accounts.config.active_tables_version, RungsError::InvalidParams);
    let now = Clock::get()?.unix_timestamp;
    // docs/TABLES.md V2.18: before any version is active nothing can be seeded or sold, so the
    // timelock protects nobody: the first version may activate at once; every later one waits
    let eta = logic::tables_eta(ctx.accounts.config.active_tables_version, now, ctx.accounts.config.params.timelock_s)?;
    let t = &mut ctx.accounts.tables;
    t.version = version;
    t.status = TABLES_STAGED;
    t.staged_at = now;
    t.activates_at = eta;
    t.params = params;
    t.bump = ctx.bumps.tables;
    emit!(TablesStaged { version, activates_at: eta, params_hash });
    Ok(())
}

#[derive(Accounts)]
pub struct ActivateTables<'info> {
    #[account(mut, seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [TABLES, &tables.version.to_le_bytes()], bump = tables.bump)]
    pub tables: Box<Account<'info, Tables>>,
}

#[derive(Accounts)]
pub struct CancelTables<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [TABLES, &tables.version.to_le_bytes()], bump = tables.bump)]
    pub tables: Box<Account<'info, Tables>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
}

/// Admin, before activation: withdraw a staged table version. Without it a
/// mistaken or malicious staged version activates at its ETA no matter what,
/// because activation is permissionless (review finding M5); the config queue
/// already had `cancel_config`.
pub fn handle_cancel_tables(ctx: Context<CancelTables>) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let t = &mut ctx.accounts.tables;
    require!(t.status == TABLES_STAGED, RungsError::TablesNotStaged);
    t.status = TABLES_CANCELLED;
    emit!(TablesCancelled { version: t.version });
    Ok(())
}

/// Anyone, after the timelock: make a staged table version active.
pub fn handle_activate_tables(ctx: Context<ActivateTables>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let t = &mut ctx.accounts.tables;
    require!(t.status == TABLES_STAGED, RungsError::TablesNotStaged);
    require!(t.version > ctx.accounts.config.active_tables_version, RungsError::InvalidParams);
    // V2.18: a version staged while none was active carries an immediate ETA; once one is
    // active, it still waits the timelock from its staging (no queued bypass)
    let eta = logic::tables_activation_eta(ctx.accounts.config.active_tables_version, t.activates_at, t.staged_at, ctx.accounts.config.params.timelock_s)?;
    airbag_guard::caps::check_timelock(eta, now)?;
    t.status = TABLES_ACTIVE;
    ctx.accounts.config.active_tables_version = t.version;
    emit!(TablesActivated { version: t.version });
    Ok(())
}
