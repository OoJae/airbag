//! `settle_rungs` / `fallback_settle`: compute the fixing's value from its
//! checkpoints and resolve every rung expiring at T with `resolve_market`,
//! signed by the MarketAuthority PDA.
//!
//! No instruction takes an outcome (I5): `resolve_market`'s `winning_side` is
//! computed here from the median and the rung's barrier, and this is the only
//! code path that signs as `market.authority` for a resolve.
//!
//! Remaining accounts: `(rung, market)` pairs, both writable.
//!
//! TODO(sbf): measure CU per resolved rung through `invoke_signed` (the spike
//! measured `resolve_market` at 4,417 CU, 8,927 with a PDA signer and signature
//! checks off) to size batches.

use crate::constants::*;
use crate::errors::RungsError;
use crate::events::*;
use crate::state::*;
use airbag_guard::fixing;
use airbag_guard::onchain::check_pm_amm_pin;
use airbag_guard::BarrierDirection;
use anchor_lang::prelude::*;
use pm_amm_cpi::PmAmm;

#[derive(Accounts)]
pub struct SettleRungs<'info> {
    #[account(seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [FIXING, &fixing.asset.to_le_bytes(), &fixing.end_ts.to_le_bytes()], bump = fixing.bump)]
    pub fixing: Box<Account<'info, Fixing>>,
    /// CHECK: MarketAuthority PDA, signs `resolve_market`.
    #[account(seeds = [MARKET_AUTHORITY], bump = config.authority_bump)]
    pub market_authority: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
}

/// Normal path: all five checkpoints final → median.
pub fn handle_settle_rungs<'info>(ctx: Context<'info, SettleRungs<'info>>) -> Result<()> {
    settle(ctx, false)
}

/// After T + 72 h: lower median of >= 3 final checkpoints, else the final
/// fallback print.
pub fn handle_fallback_settle<'info>(ctx: Context<'info, SettleRungs<'info>>) -> Result<()> {
    settle(ctx, true)
}

fn settle<'info>(ctx: Context<'info, SettleRungs<'info>>, fallback: bool) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let fixing_key = ctx.accounts.fixing.key();
    if !ctx.accounts.fixing.settled {
        // Challenges are refused during an oracle outage, so no record may turn
        // final then; afterwards every window restarts at the outage end (M2).
        require!(!ctx.accounts.config.outage_active(), RungsError::OracleOutage);
        let policy = ctx.accounts.config.params.policy.fixing();
        let outage_end = ctx.accounts.config.last_outage_end;
        let f = &mut ctx.accounts.fixing;
        let views = f.views_after_outage(outage_end);
        let s = if fallback {
            fixing::settle_fallback(&views, now, f.end_ts, &policy)?
        } else {
            fixing::settle_normal(&views, now, &policy)?
        };
        f.settled = true;
        f.settle_mode = s.mode as u8;
        f.settle_value_e18 = s.value_e18;
        f.settled_at = now;
        emit!(FixingSettled { fixing: fixing_key, mode: f.settle_mode, value_e18: f.settle_value_e18 });
    }

    let rem = ctx.remaining_accounts;
    require!(rem.len().is_multiple_of(2), RungsError::RemainingAccountsMalformed);
    if rem.is_empty() {
        // Fixing-only call: the settlement value is final and public even while
        // the pm-AMM pin is mismatched (review finding L4); rungs resolve later.
        return Ok(());
    }
    // The slot guard protects the resolve CPIs, not the oracle fixing above.
    check_pm_amm_pin(&ctx.accounts.pm_amm_program_data, ctx.accounts.config.params.pm_amm_slot)?;
    let value = ctx.accounts.fixing.settle_value_e18;
    let mode = ctx.accounts.fixing.settle_mode;
    let bump = [ctx.accounts.config.authority_bump];
    let seeds: &[&[u8]] = &[MARKET_AUTHORITY, &bump];
    let authority = ctx.accounts.market_authority.to_account_info();
    let mut resolved = 0u32;
    for pair in rem.chunks(2) {
        if resolve_one(&pair[0], &pair[1], fixing_key, value, mode, now, &authority, seeds)? {
            resolved += 1;
        }
    }
    let f = &mut ctx.accounts.fixing;
    f.rungs_resolved = f.rungs_resolved.saturating_add(resolved);
    Ok(())
}

/// Resolve one rung. Already-settled rungs are skipped so batches are idempotent.
#[allow(clippy::too_many_arguments)]
fn resolve_one<'info>(
    rung_ai: &'info AccountInfo<'info>,
    market_ai: &'info AccountInfo<'info>,
    fixing_key: Pubkey,
    value_e18: i128,
    mode: u8,
    now: i64,
    authority: &AccountInfo<'info>,
    seeds: &[&[u8]],
) -> Result<bool> {
    let mut rung: Account<'info, Rung> = Account::try_from(rung_ai)?;
    require_keys_eq!(rung.fixing, fixing_key, RungsError::FixingMismatch);
    if rung.status != RUNG_LIVE {
        return Ok(false);
    }
    require_keys_eq!(market_ai.key(), rung.market, RungsError::MarketAddressMismatch);
    let dir = BarrierDirection::from_u8(rung.direction).ok_or(RungsError::InvalidDirection)?;
    let yes = fixing::outcome_yes(dir, value_e18, rung.barrier_e8)?;
    pm_amm_cpi::cpi::resolve_market(
        CpiContext::new_with_signer(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::ResolveMarket { signer: authority.clone(), market: market_ai.clone() },
            &[seeds],
        ),
        pm_amm_cpi::side(yes),
    )?;
    rung.status = RUNG_SETTLED;
    rung.outcome = if yes { OUTCOME_YES } else { OUTCOME_NO };
    rung.settled_at = now;
    rung.settle_value_e18 = value_e18;
    rung.settle_mode = mode;
    rung.exit(&crate::ID)?;
    emit!(RungSettled {
        rung: rung_ai.key(),
        market: rung.market,
        yes_won: yes,
        value_e18,
        barrier_e8: rung.barrier_e8,
    });
    Ok(true)
}
