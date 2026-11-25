//! `expire_batch`: anyone, after `T + proof grace + outage extension` (the
//! extension accrued since the rung was created, O4), not during an oracle
//! outage, and only while at least one Pyth stack (receiver + Wormhole
//! receiver) is on its pinned build (O13), closes open claims as Expired, moves
//! their escrowed YES to the vault and releases their locks in one vault CPI.
//! Never calls the pm-AMM, so expiries always work.
//!
//! Remaining accounts: claims (writable).

use crate::constants::*;
use crate::errors::ClaimsError;
use crate::events::ClaimExpired;
use crate::logic;
use crate::state::*;
use airbag_guard::claim::{expiry_due, ClaimStatus};
use airbag_guard::onchain::check_pin;
use airbag_rungs::state::{Config as RungsConfig, Rung, PIN_PYTH_CORE, PIN_PYTH_PRO, PIN_WORMHOLE_CORE, PIN_WORMHOLE_PRO};
use airbag_vault::program::AirbagVault;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct ExpireBatch<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [ESCROW, rung.key().as_ref()], bump = escrow.bump, has_one = rung)]
    pub escrow: Box<Account<'info, RungEscrow>>,
    #[account(mut, address = escrow.yes_account)]
    pub escrow_yes: Box<Account<'info, TokenAccount>>,
    #[account(address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    /// CHECK: airbag_vault's VaultAuthority PDA.
    #[account(seeds = [VAULT_AUTHORITY], bump, seeds::program = airbag_vault::ID)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = cranker, associated_token::mint = yes_mint, associated_token::authority = vault_authority)]
    pub vault_yes: Box<Account<'info, TokenAccount>>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub inventory: UncheckedAccount<'info>,
    /// CHECK: this program's signer PDA for vault CPIs.
    #[account(seeds = [CLAIMS_AUTHORITY], bump)]
    pub claims_authority: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Pyth Core receiver, at the pinned address (O13).
    #[account(address = config.params.pins[PIN_PYTH_CORE].program_data)]
    pub pyth_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Pyth Pro-compatible receiver (O13).
    #[account(address = config.params.pins[PIN_PYTH_PRO].program_data)]
    pub pyth_pro_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Core receiver (O13).
    #[account(address = config.params.pins[PIN_WORMHOLE_CORE].program_data)]
    pub wormhole_core_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole Pro-compatible receiver (O13).
    #[account(address = config.params.pins[PIN_WORMHOLE_PRO].program_data)]
    pub wormhole_pro_program_data: UncheckedAccount<'info>,
    pub vault_program: Program<'info, AirbagVault>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// O13: is at least one Pyth stack (receiver + its Wormhole receiver) still on
/// its pinned build? If both stacks were redeployed and nobody has called
/// `flag_dependency_change` yet, no proof can pass its pin check, so claims
/// must not expire either.
fn one_stack_pinned(a: &ExpireBatch) -> bool {
    let pins = &a.config.params.pins;
    let ok = |acc: &UncheckedAccount, i: usize| check_pin(acc, &airbag_rungs::logic::to_pin(pins[i])).is_ok();
    logic::one_stack_pinned(
        ok(&a.pyth_core_program_data, PIN_PYTH_CORE),
        ok(&a.wormhole_core_program_data, PIN_WORMHOLE_CORE),
        ok(&a.pyth_pro_program_data, PIN_PYTH_PRO),
        ok(&a.wormhole_pro_program_data, PIN_WORMHOLE_PRO),
    )
}

pub fn handle_expire_batch<'info>(ctx: Context<'info, ExpireBatch<'info>>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let cfg = &ctx.accounts.config;
    // O4: only outage time accrued since this rung was created extends it
    let extension = ctx.accounts.rung.proof_extension(cfg);
    require!(
        // P1-L1: the rung's frozen grace, not the live config
        expiry_due(now, ctx.accounts.rung.end_ts, ctx.accounts.rung.terms.proof_grace_s, extension, cfg.outage_active()),
        ClaimsError::ExpiryNotDue
    );
    require!(one_stack_pinned(ctx.accounts), ClaimsError::NoPinnedOracleStack);
    let rung_key = ctx.accounts.rung.key();
    let mut book = ctx.accounts.escrow.book();
    let (mut n, mut cover, mut tokens) = (0u64, 0u64, 0u64);
    for ai in ctx.remaining_accounts.iter() {
        let mut claim: Account<'info, Claim> = Account::try_from(ai)?;
        require_keys_eq!(claim.rung, rung_key, ClaimsError::ClaimRungMismatch);
        if claim.status != ClaimStatus::Open as u8 {
            continue;
        }
        let claim_cover = claim.cover;
        tokens = tokens.saturating_add(logic::close_claim(&mut claim.status, &mut book, claim_cover, ClaimStatus::Expired)?);
        claim.terminal_at = now;
        claim.exit(&crate::ID)?;
        n += 1;
        cover = cover.saturating_add(claim.cover);
        emit!(ClaimExpired { claim: ai.key(), owner: claim.owner, cover: claim.cover });
    }
    if n == 0 {
        return Ok(());
    }
    let a = &ctx.accounts;
    let b = [a.escrow.bump];
    let escrow_seeds: &[&[u8]] = &[ESCROW, rung_key.as_ref(), &b];
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer {
                from: a.escrow_yes.to_account_info(),
                to: a.vault_yes.to_account_info(),
                authority: a.escrow.to_account_info(),
            },
            &[escrow_seeds],
        ),
        tokens,
    )?;
    let cb = [ctx.bumps.claims_authority];
    let claims_seeds: &[&[u8]] = &[CLAIMS_AUTHORITY, &cb];
    airbag_vault::cpi::release_reserve(
        CpiContext::new_with_signer(
            airbag_vault::ID,
            airbag_vault::cpi::accounts::ReleaseReserve {
                claims_authority: a.claims_authority.to_account_info(),
                vault: a.vault.to_account_info(),
                rung: a.rung.to_account_info(),
                inventory: a.inventory.to_account_info(),
            },
            &[claims_seeds],
        ),
        cover,
        n,
    )?;
    let e = &mut ctx.accounts.escrow;
    e.set_book(book);
    e.total_expired = e.total_expired.saturating_add(n);
    ctx.accounts.escrow_yes.reload()?;
    ctx.accounts.escrow.book().check_balance(ctx.accounts.escrow_yes.amount)?;
    Ok(())
}
