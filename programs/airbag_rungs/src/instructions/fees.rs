//! `forward_creator_fees`: the 1 % creator fee of every user swap lands in
//! ATA(MarketAuthority, USDC) (the pm-AMM requires `creator_usdc.owner ==
//! market.authority`, INTERFACE.md §2.2). Anyone may forward the balance to
//! the vault's fee pool, where `airbag_vault::sweep_fees` applies the immutable
//! 40/25/15/20 split. The destination is fixed: the vault's `["fee_pool"]` PDA.

use crate::constants::*;
use crate::errors::RungsError;
use crate::events::CreatorFeesForwarded;
use crate::state::*;
use airbag_guard::ids;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct ForwardCreatorFees<'info> {
    #[account(seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: MarketAuthority PDA (authority of the fee account).
    #[account(seeds = [MARKET_AUTHORITY], bump = config.authority_bump)]
    pub market_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = config.usdc_mint,
        associated_token::authority = market_authority
    )]
    pub fee_account: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.usdc_mint)]
    pub vault_fee_pool: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_forward_creator_fees(ctx: Context<ForwardCreatorFees>) -> Result<()> {
    let vault_program = Pubkey::new_from_array(ids::AIRBAG_VAULT_ID);
    let (expected, _) = Pubkey::find_program_address(&[FEE_POOL], &vault_program);
    require_keys_eq!(ctx.accounts.vault_fee_pool.key(), expected, RungsError::VaultFeePoolMismatch);
    let amount = ctx.accounts.fee_account.amount;
    if amount > 0 {
        let bump = [ctx.accounts.config.authority_bump];
        let seeds: &[&[u8]] = &[MARKET_AUTHORITY, &bump];
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                Transfer {
                    from: ctx.accounts.fee_account.to_account_info(),
                    to: ctx.accounts.vault_fee_pool.to_account_info(),
                    authority: ctx.accounts.market_authority.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
    }
    emit!(CreatorFeesForwarded { amount, destination: expected });
    Ok(())
}
