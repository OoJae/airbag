//! `sweep_fees`: split the fee pool (creator fees forwarded by
//! `airbag_rungs::forward_creator_fees`) with the immutable 40/25/15/20 split
//! (champion.md §4.4). The split is a compile-time constant in airbag_guard
//! (I6: the four parts always sum to the input). Anyone may call it.

use crate::constants::*;
use crate::events::FeesSwept;
use crate::state::*;
use airbag_guard::caps::fee_split;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: VaultAuthority PDA.
    #[account(seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, address = vault.fee_pool)]
    pub fee_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.bounty_pool)]
    pub bounty_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.captains_pool)]
    pub captains_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.params.treasury, token::mint = vault.usdc_mint)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
    let total = ctx.accounts.fee_pool.amount;
    let split = fee_split(total);
    let bump = [ctx.accounts.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    let a = &ctx.accounts;
    for (to, amount) in [
        (a.reserve.to_account_info(), split.reserve),
        (a.bounty_pool.to_account_info(), split.bounty),
        (a.captains_pool.to_account_info(), split.captains),
        (a.treasury.to_account_info(), split.treasury),
    ] {
        if amount == 0 {
            continue;
        }
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                Transfer { from: a.fee_pool.to_account_info(), to, authority: a.vault_authority.to_account_info() },
                &[seeds],
            ),
            amount,
        )?;
    }
    let v = &mut ctx.accounts.vault;
    v.fees_swept = v.fees_swept.saturating_add(total);
    emit!(FeesSwept {
        total,
        reserve: split.reserve,
        bounty: split.bounty,
        captains: split.captains,
        treasury: split.treasury,
    });
    Ok(())
}
