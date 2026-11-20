//! `close_claim`: the owner reclaims a terminal claim's rent (~0.0029 SOL).
//! Only Paid, Expired or Sold claims can be closed; the full history stays in
//! the transaction logs (ClaimBought / ClaimPaid / ClaimSold / ClaimExpired
//! events) for the indexer. Lamports go to the owner only (I7).

use crate::constants::*;
use crate::errors::ClaimsError;
use crate::events::ClaimClosed;
use crate::state::*;
use airbag_guard::claim::ClaimStatus;
use anchor_lang::prelude::*;

#[derive(Accounts)]
pub struct CloseClaim<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        close = owner,
        seeds = [CLAIM, claim.rung.as_ref(), owner.key().as_ref(), &claim.nonce.to_le_bytes()],
        bump = claim.bump,
        has_one = owner,
        constraint = ClaimStatus::from_u8(claim.status).is_some_and(|s| s.is_terminal()) @ ClaimsError::ClaimStillOpen
    )]
    pub claim: Box<Account<'info, Claim>>,
}

pub fn handle_close_claim(ctx: Context<CloseClaim>) -> Result<()> {
    emit!(ClaimClosed {
        claim: ctx.accounts.claim.key(),
        owner: ctx.accounts.owner.key(),
        status: ctx.accounts.claim.status,
    });
    Ok(())
}
