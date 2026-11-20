//! `sell_back`: the owner exits early. The escrow PDA sells the claim's 2X YES
//! to the pool (`YesToUsdc`, the owner's `min_usdc_out` protects the price),
//! the proceeds go to the owner, and the vault releases the lock. The loading
//! is not refunded (champion.md §4.2). Needs the owner's signature (I7); works
//! while sales are paused (it is an exit) but not after the final lock, when
//! the pool has no liquidity.

use crate::constants::*;
use crate::errors::ClaimsError;
use crate::events::ClaimSold;
use crate::logic;
use crate::state::*;
use airbag_guard::claim::ClaimStatus;
use airbag_guard::onchain::check_pm_amm_pin;
use airbag_rungs::state::{Config as RungsConfig, Rung, RUNG_LIVE};
use airbag_vault::program::AirbagVault;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use pm_amm_cpi::{PmAmm, SwapDirection};

#[derive(Accounts)]
pub struct SellBack<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [ESCROW, rung.key().as_ref()], bump = escrow.bump, has_one = rung)]
    pub escrow: Box<Account<'info, RungEscrow>>,
    #[account(
        mut,
        seeds = [CLAIM, rung.key().as_ref(), owner.key().as_ref(), &claim.nonce.to_le_bytes()],
        bump = claim.bump,
        has_one = owner,
        has_one = rung
    )]
    pub claim: Box<Account<'info, Claim>>,
    /// CHECK: the rung's market.
    #[account(mut, address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = config.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: the market's collateral vault.
    #[account(mut, address = rung.pm_vault)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut, address = escrow.yes_account)]
    pub escrow_yes: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = escrow.no_account)]
    pub escrow_no: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = escrow.usdc_account)]
    pub escrow_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: DAO USDC account (validated by the pm-AMM).
    #[account(mut)]
    pub dao_usdc: UncheckedAccount<'info>,
    /// CHECK: creator-fee account (validated by the pm-AMM).
    #[account(mut)]
    pub creator_usdc: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub inventory: UncheckedAccount<'info>,
    /// CHECK: this program's signer PDA for vault CPIs.
    #[account(seeds = [CLAIMS_AUTHORITY], bump)]
    pub claims_authority: UncheckedAccount<'info>,
    pub vault_program: Program<'info, AirbagVault>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_sell_back(ctx: Context<SellBack>, min_usdc_out: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    check_pm_amm_pin(&a.pm_amm_program_data, a.config.params.pm_amm_slot)?;
    require!(a.rung.status == RUNG_LIVE, ClaimsError::RungNotLive);
    require!(now.saturating_add(a.config.params.policy.final_lock_s) < a.rung.end_ts, ClaimsError::TooLate);
    // The creator's share of the YesToUsdc fee must land in the sweepable ATA (L1).
    require_keys_eq!(
        a.creator_usdc.key(),
        logic::creator_fee_account(a.config.authority_bump, &a.config.usdc_mint)?,
        ClaimsError::CreatorFeeAccountMismatch
    );

    // state first (I3, I2)
    let cover = ctx.accounts.claim.cover;
    let mut book = ctx.accounts.escrow.book();
    let tokens = logic::close_claim(&mut ctx.accounts.claim.status, &mut book, cover, ClaimStatus::Sold)?;
    ctx.accounts.escrow.set_book(book);

    let usdc_out = sell(&ctx, tokens, min_usdc_out)?;
    release(&ctx, cover)?;

    let e = &mut ctx.accounts.escrow;
    e.total_sold = e.total_sold.saturating_add(1);
    ctx.accounts.escrow_yes.reload()?;
    ctx.accounts.escrow.book().check_balance(ctx.accounts.escrow_yes.amount)?;
    let c = &mut ctx.accounts.claim;
    c.terminal_at = now;
    c.sold_for = usdc_out;
    emit!(ClaimSold { claim: c.key(), owner: c.owner, cover, usdc_out });
    Ok(())
}

/// Escrow PDA sells `tokens` YES; proceeds forwarded to the owner. Returns the USDC paid out.
fn sell(ctx: &Context<SellBack>, tokens: u64, min_usdc_out: u64) -> Result<u64> {
    let a = &ctx.accounts;
    let rung_key = a.rung.key();
    let b = [a.escrow.bump];
    let seeds: &[&[u8]] = &[ESCROW, rung_key.as_ref(), &b];
    let before = a.escrow_usdc.amount;
    pm_amm_cpi::cpi::swap(
        CpiContext::new_with_signer(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::Swap {
                signer: a.escrow.to_account_info(),
                market: a.market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                yes_mint: a.yes_mint.to_account_info(),
                no_mint: a.no_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                user_collateral: a.escrow_usdc.to_account_info(),
                user_yes: a.escrow_yes.to_account_info(),
                user_no: a.escrow_no.to_account_info(),
                dao_usdc: a.dao_usdc.to_account_info(),
                creator_usdc: Some(a.creator_usdc.to_account_info()),
                token_program: a.token_program.to_account_info(),
            },
            &[seeds],
        ),
        SwapDirection::YesToUsdc,
        tokens,
        min_usdc_out,
    )?;
    let after = token::accessor::amount(&a.escrow_usdc.to_account_info())?;
    let got = after.checked_sub(before).ok_or(ClaimsError::MathOverflow)?;
    if got > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                Transfer {
                    from: a.escrow_usdc.to_account_info(),
                    to: a.owner_usdc.to_account_info(),
                    authority: a.escrow.to_account_info(),
                },
                &[seeds],
            ),
            got,
        )?;
    }
    Ok(got)
}

fn release(ctx: &Context<SellBack>, cover: u64) -> Result<()> {
    let a = &ctx.accounts;
    let b = [ctx.bumps.claims_authority];
    let seeds: &[&[u8]] = &[CLAIMS_AUTHORITY, &b];
    airbag_vault::cpi::release_reserve(
        CpiContext::new_with_signer(
            airbag_vault::ID,
            airbag_vault::cpi::accounts::ReleaseReserve {
                claims_authority: a.claims_authority.to_account_info(),
                vault: a.vault.to_account_info(),
                rung: a.rung.to_account_info(),
                inventory: a.inventory.to_account_info(),
            },
            &[seeds],
        ),
        cover,
        1,
    )
}
