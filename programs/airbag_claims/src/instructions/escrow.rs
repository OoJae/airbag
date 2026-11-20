//! `init_rung_escrow`: the per-rung escrow PDA and its YES, NO and USDC ATAs.
//! All three are needed: the pm-AMM `swap` (sell-back) requires the signer's
//! USDC, YES and NO accounts in every direction (INTERFACE.md §13.1.1).

use crate::constants::*;
use crate::events::EscrowInitialized;
use crate::state::*;
use airbag_rungs::state::{Config as RungsConfig, Rung, RUNG_LIVE};
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

#[derive(Accounts)]
pub struct InitRungEscrow<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    #[account(constraint = rung.status == RUNG_LIVE @ crate::errors::ClaimsError::RungNotLive)]
    pub rung: Box<Account<'info, Rung>>,
    #[account(init, payer = payer, space = 8 + RungEscrow::INIT_SPACE, seeds = [ESCROW, rung.key().as_ref()], bump)]
    pub escrow: Box<Account<'info, RungEscrow>>,
    #[account(address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    #[account(address = config.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    // `init_if_needed`, not `init`: Anchor's `init` calls the ATA program's
    // non-idempotent `Create`, so anyone who pre-creates one of these ATAs (the
    // escrow PDA is public, ATA creation is permissionless) would block this
    // instruction, and every sale on the rung, forever (review finding H2).
    // When the account exists Anchor re-checks mint, owner, token program and
    // the ATA address.
    #[account(init_if_needed, payer = payer, associated_token::mint = yes_mint, associated_token::authority = escrow)]
    pub escrow_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = no_mint, associated_token::authority = escrow)]
    pub escrow_no: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = usdc_mint, associated_token::authority = escrow)]
    pub escrow_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_rung_escrow(ctx: Context<InitRungEscrow>) -> Result<()> {
    let rung_key = ctx.accounts.rung.key();
    let escrow_key = ctx.accounts.escrow.key();
    let (yes, no, usdc) = (ctx.accounts.escrow_yes.key(), ctx.accounts.escrow_no.key(), ctx.accounts.escrow_usdc.key());
    let e = &mut ctx.accounts.escrow;
    e.rung = rung_key;
    e.market = ctx.accounts.rung.market;
    e.yes_mint = ctx.accounts.rung.yes_mint;
    e.no_mint = ctx.accounts.rung.no_mint;
    e.yes_account = yes;
    e.no_account = no;
    e.usdc_account = usdc;
    e.open_claims = 0;
    e.open_cover = 0;
    e.escrowed_yes = 0;
    e.total_claims = 0;
    e.total_paid = 0;
    e.total_expired = 0;
    e.total_sold = 0;
    e.bump = ctx.bumps.escrow;
    e.single_rule_paid = 0;
    emit!(EscrowInitialized { rung: rung_key, escrow: escrow_key });
    Ok(())
}
