//! Reserve operations, callable only by airbag_claims through its
//! `["claims_authority"]` PDA (checked with `seeds::program`).
//!
//! - `lock_reserve`: a claim is bought; checks the breakers, the caps and I1.
//! - `release_reserve`: claims expired or sold back; the lock is released.
//! - `pay_claim`: a touch was proven; pays the cover to the owner's account
//!   (the claims program checks the destination's owner) and releases it.
//! - `pay_bounty`: prover bounty from the bounty pool, never failing a payout.
//!
//! Payouts and releases never check pauses, breakers or the pm-AMM pin: they
//! are the always-on exits (PLAN.md "Always-on exits").

use crate::constants::*;
use crate::errors::VaultError;
use crate::events::*;
use crate::logic::{self, Books};
use crate::state::*;
use airbag_guard::onchain::read_market;
use airbag_guard::pricing;
use airbag_rungs::state::{Rung, RUNG_LIVE};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct LockReserve<'info> {
    #[account(seeds = [CLAIMS_AUTHORITY], bump, seeds::program = CLAIMS_PROGRAM_ID)]
    pub claims_authority: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
    /// CHECK: the rung's pm-AMM market, read for the per-rung cap (k × the
    /// vault's own share of the pool value, when k > 0).
    #[account(address = rung.market)]
    pub market: UncheckedAccount<'info>,
}

pub fn handle_lock_reserve(ctx: Context<LockReserve>, cover: u64, loading: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let rung = &ctx.accounts.rung;
    require!(rung.status == RUNG_LIVE, VaultError::RungNotLive);
    require!(ctx.accounts.inventory.status == INV_SEEDED, VaultError::AlreadyLocked);
    require!(!ctx.accounts.vault.sales_halted(rung.asset, now), VaultError::SalesHalted);
    let caps = ctx.accounts.vault.params.caps();
    // P1-L3: only the vault's own LP share of the pool counts, so a third
    // party's deposit_liquidity cannot lift the cap. Skipped when the
    // pool-value cap is off (capital model v2).
    let own_pool_value = if caps.rung_cap_pool_multiple > 0 {
        let market = read_market(&ctx.accounts.market)?;
        let v = pricing::pool_value_now(&market, now)?;
        pricing::own_pool_value(v, ctx.accounts.inventory.lp_shares, market.total_lp_shares)?
    } else {
        0
    };
    let reserve_balance = ctx.accounts.reserve.amount;
    let ad = Vault::asset_dir_index(rung.asset, rung.direction);
    let class = rung.class;
    let rung_key = rung.key();
    let v = &mut ctx.accounts.vault;
    let inv = &mut ctx.accounts.inventory;
    let mut books = Books::from_vault(v);
    books.lock(&mut inv.locked_cover, ad, class, cover, reserve_balance, own_pool_value, &caps)?;
    books.store(v);
    v.total_premiums = v.total_premiums.saturating_add(loading);
    let mut w = v.drawdown();
    w.roll_if_due(now, reserve_balance, v.params.drawdown_window_s);
    w.record_premium(loading);
    v.set_drawdown(w);
    emit!(ReserveLocked {
        rung: rung_key,
        cover,
        loading,
        locked_total: v.locked_total,
        locked_rung: inv.locked_cover,
        reserve_balance,
        class,
        locked_class: v.locked_by_class.get(class as usize).copied().unwrap_or(0),
        own_pool_value,
        rung_cap: airbag_guard::caps::rung_cap(reserve_balance, own_pool_value, &caps),
    });
    Ok(())
}

#[derive(Accounts)]
pub struct ReleaseReserve<'info> {
    #[account(seeds = [CLAIMS_AUTHORITY], bump, seeds::program = CLAIMS_PROGRAM_ID)]
    pub claims_authority: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
}

/// Release `cover` summed over `claims` claims (one CPI per expiry batch).
pub fn handle_release_reserve(ctx: Context<ReleaseReserve>, cover: u64, claims: u64) -> Result<()> {
    let ad = Vault::asset_dir_index(ctx.accounts.rung.asset, ctx.accounts.rung.direction);
    let class = ctx.accounts.rung.class;
    let rung_key = ctx.accounts.rung.key();
    let v = &mut ctx.accounts.vault;
    let mut books = Books::from_vault(v);
    books.release(&mut ctx.accounts.inventory.locked_cover, ad, class, cover, claims)?;
    books.store(v);
    v.total_released = v.total_released.saturating_add(cover);
    emit!(ReserveReleased { rung: rung_key, cover, locked_total: v.locked_total });
    Ok(())
}

#[derive(Accounts)]
pub struct PayClaim<'info> {
    #[account(seeds = [CLAIMS_AUTHORITY], bump, seeds::program = CLAIMS_PROGRAM_ID)]
    pub claims_authority: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: VaultAuthority PDA, token authority of the reserve.
    #[account(seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    /// The claim owner's USDC account (owner checked by airbag_claims, I7).
    #[account(mut, token::mint = vault.usdc_mint)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_pay_claim(ctx: Context<PayClaim>, cover: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let bump = [ctx.accounts.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    let nav_before = ctx.accounts.reserve.amount;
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
        cover,
    )?;
    let ad = Vault::asset_dir_index(ctx.accounts.rung.asset, ctx.accounts.rung.direction);
    let class = ctx.accounts.rung.class;
    let rung_key = ctx.accounts.rung.key();
    let v = &mut ctx.accounts.vault;
    let mut books = Books::from_vault(v);
    books.release(&mut ctx.accounts.inventory.locked_cover, ad, class, cover, 1)?;
    books.store(v);
    v.total_paid = v.total_paid.saturating_add(cover);
    let mut w = v.drawdown();
    let tripped = logic::record_payout(&mut w, now, nav_before, cover, v.params.drawdown_window_s, v.params.drawdown_bps);
    v.set_drawdown(w);
    if tripped {
        // new sales stop; this payout and every other exit continue
        // never shorten a halt that is already longer
        v.global_halted_until = v.global_halted_until.max(now.saturating_add(v.params.drawdown_window_s));
        v.last_breaker_kind = BREAKER_DRAWDOWN;
        v.last_breaker_at = now;
        emit!(BreakerTripped { kind: BREAKER_DRAWDOWN, asset: u8::MAX, halted_until: v.global_halted_until, detail: w.loss() });
    }
    ctx.accounts.reserve.reload()?;
    let reserve_after = ctx.accounts.reserve.amount;
    airbag_guard::caps::check_reserve_covers(reserve_after, ctx.accounts.vault.locked_total)?;
    emit!(ClaimPaidOut {
        rung: rung_key,
        destination: ctx.accounts.destination.key(),
        amount: cover,
        locked_total: ctx.accounts.vault.locked_total,
        reserve_after,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct PayBounty<'info> {
    #[account(seeds = [CLAIMS_AUTHORITY], bump, seeds::program = CLAIMS_PROGRAM_ID)]
    pub claims_authority: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: VaultAuthority PDA.
    #[account(seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = vault.bounty_pool)]
    pub bounty_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// Pays `min(amount, pool balance)`; an empty pool pays nothing and succeeds.
pub fn handle_pay_bounty(ctx: Context<PayBounty>, amount: u64) -> Result<()> {
    let amt = amount.min(ctx.accounts.bounty_pool.amount);
    if amt > 0 {
        let bump = [ctx.accounts.vault.authority_bump];
        let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                Transfer {
                    from: ctx.accounts.bounty_pool.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.vault_authority.to_account_info(),
                },
                &[seeds],
            ),
            amt,
        )?;
    }
    let v = &mut ctx.accounts.vault;
    v.bounties_paid = v.bounties_paid.saturating_add(amt);
    emit!(BountyPaid { destination: ctx.accounts.destination.key(), amount: amt });
    Ok(())
}
