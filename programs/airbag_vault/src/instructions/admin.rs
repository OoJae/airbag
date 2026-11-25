//! Vault administration. Team capital moves only through these instructions:
//! deposits any time, withdrawals of FREE reserve only (balance − open cover),
//! queued behind the timelock to a destination fixed at request time. Every
//! admin instruction rejects durable-nonce transactions.

use crate::constants::*;
use crate::errors::VaultError;
use crate::events::*;
use crate::logic;
use crate::state::*;
use airbag_guard::caps;
use airbag_guard::onchain::{check_pm_amm_pin, reject_durable_nonce};
use airbag_guard::program_data::ProgramPin;
use airbag_rungs::state::Config as RungsConfig;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    /// Must be this program's upgrade authority.
    #[account(mut)]
    pub deployer: Signer<'info>,
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(deployer.key()) @ VaultError::InvalidParams
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = deployer, space = 8 + Vault::INIT_SPACE, seeds = [VAULT], bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: System-owned PDA with no data; fund it with SOL for LpPosition rent.
    #[account(seeds = [VAULT_AUTHORITY], bump)]
    pub vault_authority: UncheckedAccount<'info>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// `init_if_needed`: the VaultAuthority PDA is public, so a pre-created ATA
    /// must not be able to block the one-time initialisation (review finding H2).
    #[account(init_if_needed, payer = deployer, associated_token::mint = usdc_mint, associated_token::authority = vault_authority)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = deployer, seeds = [FEE_POOL], bump, token::mint = usdc_mint, token::authority = vault_authority)]
    pub fee_pool: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = deployer, seeds = [BOUNTY_POOL], bump, token::mint = usdc_mint, token::authority = vault_authority)]
    pub bounty_pool: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = deployer, seeds = [CAPTAINS_POOL], bump, token::mint = usdc_mint, token::authority = vault_authority)]
    pub captains_pool: Box<Account<'info, TokenAccount>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_vault(ctx: Context<InitializeVault>, params: VaultParams) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    require!(logic::validate_params(&params), VaultError::InvalidParams);
    let admin = params.admin;
    let a = &ctx.accounts;
    let (reserve, fee_pool, bounty_pool, captains_pool) = (a.reserve.key(), a.fee_pool.key(), a.bounty_pool.key(), a.captains_pool.key());
    let usdc = a.usdc_mint.key();
    let authority = a.vault_authority.key();
    let v = &mut ctx.accounts.vault;
    v.admin = admin;
    v.usdc_mint = usdc;
    v.reserve = reserve;
    v.fee_pool = fee_pool;
    v.bounty_pool = bounty_pool;
    v.captains_pool = captains_pool;
    v.params = params;
    v.pending = params;
    v.pending_eta = 0;
    v.locked_total = 0;
    v.locked_by_asset_dir = [0; ASSET_DIRS];
    v.open_claims = 0;
    v.asset_halted_until = [0; MAX_ASSETS];
    v.global_halted_until = 0;
    v.pm_amm_halted = false;
    v.locked_by_class = [0; NUM_CLASSES];
    v.authority_bump = ctx.bumps.vault_authority;
    v.bump = ctx.bumps.vault;
    emit!(VaultInitialized { admin, reserve, vault_authority: authority });
    Ok(())
}

#[derive(Accounts)]
pub struct VaultAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump, has_one = admin)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handle_queue_params(ctx: Context<VaultAdmin>, params: VaultParams) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    require!(logic::validate_params(&params), VaultError::InvalidParams);
    let now = Clock::get()?.unix_timestamp;
    let v = &mut ctx.accounts.vault;
    let eta = caps::timelock_eta(now, v.params.timelock_s)?;
    v.pending = params;
    v.pending_eta = eta;
    emit!(VaultParamsQueued { eta });
    Ok(())
}

/// Admin: withdraw queued vault params before their ETA (review O3: the
/// rungs config and tables queues had a cancel, the vault had none, so a
/// mistaken or malicious queue applied at its ETA no matter what).
pub fn handle_cancel_params(ctx: Context<VaultAdmin>) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    let v = &mut ctx.accounts.vault;
    require!(v.pending_eta != 0, VaultError::NothingQueued);
    v.pending_eta = 0;
    emit!(VaultParamsCancelled {});
    Ok(())
}

#[derive(Accounts)]
pub struct ApplyParams<'info> {
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    /// CHECK: the pm-AMM ProgramData, by address (so a caller cannot keep the
    /// halt on by passing another account); its deploy slot is compared with
    /// the rungs config's pin.
    #[account(address = Pubkey::new_from_array(ProgramPin::PM_AMM.program_data))]
    pub pm_amm_program_data: UncheckedAccount<'info>,
}

/// Anyone, after the ETA. Re-allowlisting the pm-AMM happens through the rungs
/// config (`pm_amm_slot`). Applying vault params clears the pm-AMM halt only
/// when the live pm-AMM build matches that pin; before this it cleared the halt
/// on any params change (review O9). Every pm-AMM CPI also checks the pin, so
/// the flag is defence in depth: it must not be dropped while the pin is stale.
pub fn handle_apply_params(ctx: Context<ApplyParams>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    caps::check_timelock(ctx.accounts.vault.pending_eta, now)?;
    let pinned = check_pm_amm_pin(&ctx.accounts.pm_amm_program_data, ctx.accounts.config.params.pm_amm_slot).is_ok();
    let v = &mut ctx.accounts.vault;
    v.params = v.pending;
    v.pending_eta = 0;
    // O5: the admin rotates only through this timelocked path
    v.admin = v.params.admin;
    let pm_amm_halt_cleared = v.pm_amm_halted && pinned;
    if pinned {
        v.pm_amm_halted = false;
    }
    emit!(VaultParamsApplied { pm_amm_halt_cleared, admin: v.admin });
    Ok(())
}

#[derive(Accounts)]
pub struct ClearPmAmmHalt<'info> {
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    /// CHECK: the pm-AMM ProgramData, by address; its deploy slot must equal
    /// the rungs config's pin.
    #[account(address = Pubkey::new_from_array(ProgramPin::PM_AMM.program_data))]
    pub pm_amm_program_data: UncheckedAccount<'info>,
}

/// Anyone: clear the pm-AMM halt once the live pm-AMM build matches the pin
/// again (review P1-L2). The pin itself only moves through the rungs config's
/// 72 h timelock, so clearing needs no queue of its own. Before this, only
/// `apply_params` cleared it, and anyone could consume a queued params change
/// while the pin was still stale, forcing a second 72 h wait.
pub fn handle_clear_pm_amm_halt(ctx: Context<ClearPmAmmHalt>) -> Result<()> {
    require!(ctx.accounts.vault.pm_amm_halted, VaultError::NotHalted);
    check_pm_amm_pin(&ctx.accounts.pm_amm_program_data, ctx.accounts.config.params.pm_amm_slot)?;
    ctx.accounts.vault.pm_amm_halted = false;
    emit!(PmAmmHaltCleared { slot: ctx.accounts.config.params.pm_amm_slot });
    Ok(())
}

#[derive(Accounts)]
pub struct TeamDeposit<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump, has_one = admin)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = admin)]
    pub source: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_team_deposit(ctx: Context<TeamDeposit>, amount: u64) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    require!(amount > 0, VaultError::InvalidParams);
    token::transfer(
        CpiContext::new(
            token::ID,
            Transfer {
                from: ctx.accounts.source.to_account_info(),
                to: ctx.accounts.reserve.to_account_info(),
                authority: ctx.accounts.admin.to_account_info(),
            },
        ),
        amount,
    )?;
    let v = &mut ctx.accounts.vault;
    v.team_deposits = v.team_deposits.saturating_add(amount);
    emit!(TeamDeposited { amount });
    Ok(())
}

pub fn handle_request_withdrawal(ctx: Context<VaultAdmin>, amount: u64, destination: Pubkey) -> Result<()> {
    reject_durable_nonce(&ctx.accounts.instructions)?;
    require!(amount > 0 && destination != Pubkey::default(), VaultError::InvalidParams);
    let now = Clock::get()?.unix_timestamp;
    let v = &mut ctx.accounts.vault;
    let eta = caps::timelock_eta(now, v.params.timelock_s)?;
    v.withdrawal_amount = amount;
    v.withdrawal_eta = eta;
    v.withdrawal_destination = destination;
    emit!(WithdrawalRequested { amount, destination, eta });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelWithdrawal<'info> {
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT],
        bump = vault.bump,
        constraint = signer.key() == vault.admin || signer.key() == vault.params.guardian @ VaultError::NotGuardian
    )]
    pub vault: Box<Account<'info, Vault>>,
}

pub fn handle_cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
    let v = &mut ctx.accounts.vault;
    require!(v.withdrawal_eta != 0, VaultError::NothingQueued);
    v.withdrawal_amount = 0;
    v.withdrawal_eta = 0;
    v.withdrawal_destination = Pubkey::default();
    emit!(WithdrawalCancelled {});
    Ok(())
}

#[derive(Accounts)]
pub struct ExecuteWithdrawal<'info> {
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: VaultAuthority PDA.
    #[account(seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.withdrawal_destination @ VaultError::DestinationMismatch, token::mint = vault.usdc_mint)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// Anyone, after the ETA: pay the queued amount if it is still free reserve.
pub fn handle_execute_withdrawal(ctx: Context<ExecuteWithdrawal>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let v = &ctx.accounts.vault;
    caps::check_timelock(v.withdrawal_eta, now)?;
    let amount = v.withdrawal_amount;
    caps::check_free(amount, ctx.accounts.reserve.amount, v.locked_total)?;
    let bump = [v.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer {
                from: ctx.accounts.reserve.to_account_info(),
                to: ctx.accounts.destination.to_account_info(),
                authority: ctx.accounts.vault_authority.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    ctx.accounts.reserve.reload()?;
    caps::check_reserve_covers(ctx.accounts.reserve.amount, ctx.accounts.vault.locked_total)?;
    let destination = ctx.accounts.destination.key();
    let v = &mut ctx.accounts.vault;
    v.team_withdrawals = v.team_withdrawals.saturating_add(amount);
    v.withdrawal_amount = 0;
    v.withdrawal_eta = 0;
    v.withdrawal_destination = Pubkey::default();
    emit!(WithdrawalExecuted { amount, destination });
    Ok(())
}
