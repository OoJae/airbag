//! Arithmetic of the pm-AMM instruction handlers, in the same operation order as the
//! deployed source (github.com/sparkfun-labs/pm-amm @ d5b407b,
//! `anchor/programs/pm_amm/src/instructions/{swap,deposit_liquidity,withdraw_liquidity,
//! claim_lp_residuals}.rs` and the `state.rs` helpers). Account constraints and token
//! CPIs are not modelled; amounts minted, burned and transferred are returned.
//!
//! Every function is transactional, like a Solana instruction: it works on copies and
//! writes the new state back only when it succeeds.

// `!(a > b)` mirrors the upstream `require!(a > b, …)` checks one for one.
#![allow(clippy::nonminimal_bool)]

use super::accrual;
use super::math;
use super::state::{Direction, LpPosition, MarketState};
use super::{PmAmmError, Result};
use crate::fx::{raw, Fx};
use fixed::types::I80F48;

/// `swap.rs` `SWAP_FEE_BPS`.
pub const SWAP_FEE_BPS: u64 = 200;
/// `deposit_liquidity.rs` `MIN_DEPOSIT` (base units).
pub const MIN_DEPOSIT: u64 = 1_000;

/// `swap.rs` `fee_of`: `floor(amount · 200 / 10 000)` in u128 (0 below 50 base units).
pub fn fee_of(amount: u64) -> u64 {
    ((amount as u128) * (SWAP_FEE_BPS as u128) / 10_000u128) as u64
}

/// `state.rs` `deposit_excess`.
fn deposit_excess(amount: u64, dx: Fx, dy: Fx) -> (u64, u64) {
    let a = Fx::from_num(amount);
    let side = |d: Fx| (a - d).max(Fx::ZERO).to_num::<u64>();
    (side(dx), side(dy))
}

/// `state.rs` `shares_for_l_zero_increment`.
fn shares_for_l_zero_increment(total_shares: Fx, old_l_zero: Fx, l_zero_increment: Fx) -> Result<Fx> {
    if !(old_l_zero > Fx::ZERO) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let shares = match total_shares.checked_mul(l_zero_increment) {
        Some(p) => p / old_l_zero,
        None => total_shares
            .checked_mul(l_zero_increment / old_l_zero)
            .ok_or(PmAmmError::MathOverflow)?,
    };
    if !(shares > Fx::ZERO) {
        return Err(PmAmmError::InvalidBudget);
    }
    Ok(shares)
}

fn credit_excess(lp: &mut LpPosition, market: &mut MarketState, yes: u64, no: u64) {
    lp.excess_yes = lp.excess_yes.saturating_add(yes);
    lp.excess_no = lp.excess_no.saturating_add(no);
    market.unclaimed_excess_yes = market.unclaimed_excess_yes.saturating_add(yes);
    market.unclaimed_excess_no = market.unclaimed_excess_no.saturating_add(no);
}

fn take_excess(lp: &mut LpPosition, market: &mut MarketState) -> (u64, u64) {
    let (yes, no) = (lp.excess_yes, lp.excess_no);
    lp.excess_yes = 0;
    lp.excess_no = 0;
    market.unclaimed_excess_yes = market.unclaimed_excess_yes.saturating_sub(yes);
    market.unclaimed_excess_no = market.unclaimed_excess_no.saturating_sub(no);
    (yes, no)
}

/// What an accrual released.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccrualOut {
    /// YES moved from the pool to the LP accumulators.
    pub yes_released: I80F48,
    /// NO moved from the pool to the LP accumulators.
    pub no_released: I80F48,
    /// `true` when nothing changed (resolved, empty pool, or no time elapsed).
    pub is_noop: bool,
}

/// `accrual::accrue_first`: bring the stored reserves to `now` (what every mutating
/// instruction does first, and what the permissionless `accrue` instruction does).
pub fn accrue(market: &mut MarketState, now: i64) -> Result<AccrualOut> {
    let r = accrual::compute_accrual(market, now)?;
    accrual::apply_accrual(market, &r);
    Ok(AccrualOut {
        yes_released: raw(r.yes_released),
        no_released: raw(r.no_released),
        is_noop: r.is_noop,
    })
}

/// Result of [`deposit`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DepositOut {
    /// LP shares minted.
    pub new_shares: I80F48,
    /// YES surplus credited to the position.
    pub excess_yes: u64,
    /// NO surplus credited to the position.
    pub excess_no: u64,
}

/// `deposit_liquidity.rs` handler (state part). `lp` is the signer's position, all
/// zeros (`LpPosition::default()`) when it does not exist yet.
pub fn deposit(market: &mut MarketState, lp: &mut LpPosition, now: i64, amount: u64) -> Result<DepositOut> {
    if amount < MIN_DEPOSIT {
        return Err(PmAmmError::InvalidBudget);
    }
    let mut m = market.clone();
    let mut l = lp.clone();
    if m.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if !(now < m.end_ts) {
        return Err(PmAmmError::MarketExpired);
    }
    accrual::accrue_first(&mut m, now)?;
    let amount_fixed = Fx::from_num(amount);
    let time_remaining = m.end_ts - now;
    let new_shares: Fx;
    let (excess_yes, excess_no);
    if m.total_lp_shares == 0 {
        let target_price = m.initial_price_fixed();
        let l_zero = math::suggest_l_zero_for_max_reserve(amount, time_remaining, target_price)?;
        let l_eff = math::l_effective(l_zero, time_remaining)?;
        let (x, y) = math::reserves_from_price(target_price, l_eff)?;
        new_shares = amount_fixed;
        (excess_yes, excess_no) = deposit_excess(amount, x, y);
        m.set_l_zero_fixed(l_zero);
        m.set_reserve_yes_fixed(x);
        m.set_reserve_no_fixed(y);
        m.set_total_lp_shares_fixed(amount_fixed);
    } else {
        let l_eff = m.l_effective(now)?;
        let price = math::price_from_reserves(m.reserve_yes_fixed(), m.reserve_no_fixed(), l_eff)?;
        let total_shares = m.total_lp_shares_fixed();
        let l_zero_increment = math::suggest_l_zero_for_max_reserve(amount, time_remaining, price)?;
        let new_l_zero = m.l_zero_fixed() + l_zero_increment;
        let new_l_eff = math::l_effective(new_l_zero, time_remaining)?;
        let (x, y) = math::reserves_from_price(price, new_l_eff)?;
        new_shares = shares_for_l_zero_increment(total_shares, m.l_zero_fixed(), l_zero_increment)?;
        let new_total = total_shares + new_shares;
        (excess_yes, excess_no) =
            deposit_excess(amount, x - m.reserve_yes_fixed(), y - m.reserve_no_fixed());
        m.set_l_zero_fixed(new_l_zero);
        m.set_reserve_yes_fixed(x);
        m.set_reserve_no_fixed(y);
        m.set_total_lp_shares_fixed(new_total);
    }
    // Phase 3: LP position
    let is_new = l.shares == 0 && l.collateral_deposited == 0;
    let old_shares = Fx::from_bits(l.shares as i128);
    let cum_yes = m.cum_yes_per_share_fixed();
    let cum_no = m.cum_no_per_share_fixed();
    if !is_new {
        let total = old_shares + new_shares;
        let old_cp_yes = Fx::from_bits(l.yes_per_share_checkpoint as i128);
        let old_cp_no = Fx::from_bits(l.no_per_share_checkpoint as i128);
        let new_cp_yes = (old_cp_yes * old_shares + cum_yes * new_shares) / total;
        let new_cp_no = (old_cp_no * old_shares + cum_no * new_shares) / total;
        l.yes_per_share_checkpoint = new_cp_yes.to_bits() as u128;
        l.no_per_share_checkpoint = new_cp_no.to_bits() as u128;
    } else {
        l.yes_per_share_checkpoint = m.cum_yes_per_share;
        l.no_per_share_checkpoint = m.cum_no_per_share;
    }
    l.shares = (old_shares + new_shares).to_bits() as u128;
    l.collateral_deposited = l.collateral_deposited.saturating_add(amount);
    credit_excess(&mut l, &mut m, excess_yes, excess_no);
    *market = m;
    *lp = l;
    Ok(DepositOut { new_shares: raw(new_shares), excess_yes, excess_no })
}

/// Token balances the swap guards read: the two mint supplies and the market vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Guards {
    /// YES mint supply before the trade.
    pub yes_supply: u64,
    /// NO mint supply before the trade.
    pub no_supply: u64,
    /// Collateral vault balance before the trade.
    pub vault_amount: u64,
}

/// The `swap.rs` solvency-guard values after a trade.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GuardInfo {
    /// YES supply + floor(x') + unclaimed YES surplus.
    pub owed_yes: u64,
    /// NO supply + floor(y') + unclaimed NO surplus.
    pub owed_no: u64,
    /// Vault balance after the trade.
    pub post_vault: u64,
}

impl GuardInfo {
    /// `obligation − vault` (positive means the guard fails with 6015).
    pub fn shortfall(&self) -> i128 {
        self.owed_yes.max(self.owed_no) as i128 - self.post_vault as i128
    }
}

/// `swap.rs` solvency guard (verbatim order): the post-trade vault must cover
/// `max(supply + floor(reserve) + unclaimed surplus)` over YES and NO.
pub fn solvency(
    market_after: &MarketState,
    dir: Direction,
    amount_in: u64,
    swap_in: u64,
    output_u64: u64,
    g: &Guards,
) -> GuardInfo {
    let (ys, ns, v) = (g.yes_supply, g.no_supply, g.vault_amount);
    let rx = market_after.reserve_yes_fixed().max(Fx::ZERO).to_num::<u64>();
    let ry = market_after.reserve_no_fixed().max(Fx::ZERO).to_num::<u64>();
    let (post_ys, post_ns, post_vault) = match dir {
        Direction::UsdcToYes => (ys.saturating_add(output_u64), ns, v.saturating_add(swap_in)),
        Direction::UsdcToNo => (ys, ns.saturating_add(output_u64), v.saturating_add(swap_in)),
        Direction::YesToUsdc => (ys.saturating_sub(amount_in), ns, v.saturating_sub(output_u64)),
        Direction::NoToUsdc => (ys, ns.saturating_sub(amount_in), v.saturating_sub(output_u64)),
        Direction::YesToNo => (ys.saturating_sub(amount_in), ns.saturating_add(output_u64), v),
        Direction::NoToYes => (ys.saturating_add(output_u64), ns.saturating_sub(amount_in), v),
    };
    GuardInfo {
        owed_yes: post_ys
            .saturating_add(rx)
            .saturating_add(market_after.unclaimed_excess_yes),
        owed_no: post_ns
            .saturating_add(ry)
            .saturating_add(market_after.unclaimed_excess_no),
        post_vault,
    }
}

/// Result of [`swap`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SwapOut {
    /// Fee taken from a USDC input (`fee_of(amount_in)`), else 0.
    pub fee_in: u64,
    /// Amount that trades on the curve (`amount_in − fee_in`).
    pub swap_in: u64,
    /// `floor(curve output)`: tokens minted (USDC-in, YES↔NO) or gross USDC out.
    pub output: u64,
    /// Fee on a USDC output (`fee_of(output)`), else 0.
    pub fee_out: u64,
    /// What the user receives when `creator_usdc` is passed (`output − fee_out`).
    pub user_receives: u64,
    /// DAO share of the fee (`floor(total / 2)`).
    pub dao_cut: u64,
    /// Creator share of the fee (`total − dao_cut`).
    pub creator_cut: u64,
    /// YES reserve after the trade.
    pub x_new: I80F48,
    /// NO reserve after the trade.
    pub y_new: I80F48,
    /// LUT spot price after the trade (`Φ_lut((y' − x')/L_eff)`).
    pub price_new: I80F48,
    /// Solvency-guard values (when guards were supplied).
    pub guard: Option<GuardInfo>,
}

/// `swap.rs` handler. With `guards`, the vault-balance and solvency checks run exactly
/// like the program's (`InsufficientVault` 6015); without, they are skipped.
pub fn swap(
    market: &mut MarketState,
    now: i64,
    dir: Direction,
    amount_in: u64,
    min_output: u64,
    guards: Option<&Guards>,
) -> Result<SwapOut> {
    if amount_in == 0 {
        return Err(PmAmmError::InvalidBudget);
    }
    let fee_in = if dir.is_usdc_in() { fee_of(amount_in) } else { 0 };
    let swap_in = amount_in.saturating_sub(fee_in);
    if swap_in == 0 {
        return Err(PmAmmError::InvalidBudget);
    }
    let mut m = market.clone();
    if m.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if m.l_zero == 0 {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    accrual::accrue_first(&mut m, now)?;
    let time_remaining = m.end_ts - now;
    if !(time_remaining > 0) {
        return Err(PmAmmError::MarketExpired);
    }
    let l_eff = m.l_effective(now)?;
    let (side_in, side_out) = dir.sides();
    let result = math::compute_swap_output(
        m.reserve_yes_fixed(),
        m.reserve_no_fixed(),
        l_eff,
        Fx::from_num(swap_in),
        side_in,
        side_out,
    )?;
    let output = result.output.max(Fx::ZERO).to_num::<u64>();
    if output == 0 {
        return Err(PmAmmError::InsufficientOutput);
    }
    let fee_out = if dir.is_usdc_out() { fee_of(output) } else { 0 };
    let user_receives = output.saturating_sub(fee_out);
    if user_receives < min_output {
        return Err(PmAmmError::SlippageExceeded);
    }
    m.set_reserve_yes_fixed(result.x_new);
    m.set_reserve_no_fixed(result.y_new);
    let mut guard = None;
    if let Some(g) = guards {
        if dir.is_usdc_out() && g.vault_amount < output {
            return Err(PmAmmError::InsufficientVault);
        }
        let gi = solvency(&m, dir, amount_in, swap_in, output, g);
        if gi.post_vault < gi.owed_yes.max(gi.owed_no) {
            return Err(PmAmmError::InsufficientVault);
        }
        guard = Some(gi);
    }
    let total_fee = fee_in + fee_out;
    let dao_cut = total_fee / 2;
    let creator_cut = total_fee - dao_cut;
    *market = m;
    Ok(SwapOut {
        fee_in,
        swap_in,
        output,
        fee_out,
        user_receives,
        dao_cut,
        creator_cut,
        x_new: raw(result.x_new),
        y_new: raw(result.y_new),
        price_new: raw(result.price_new),
        guard,
    })
}

/// Result of [`withdraw`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WithdrawOut {
    /// YES minted to the LP (pending + pro-rata reserve, floored, + all YES surplus).
    pub yes_minted: u64,
    /// NO minted to the LP.
    pub no_minted: u64,
    /// Pending YES residual before flooring.
    pub pending_yes: I80F48,
    /// Pending NO residual before flooring.
    pub pending_no: I80F48,
    /// The position reached zero shares (the program closes it).
    pub closes_position: bool,
}

/// `withdraw_liquidity.rs` handler. `shares_to_burn_bits` is the raw I80F48 bit pattern
/// the instruction takes (pass `lp.shares` to burn everything).
pub fn withdraw(market: &mut MarketState, lp: &mut LpPosition, now: i64, shares_to_burn_bits: u128) -> Result<WithdrawOut> {
    let mut m = market.clone();
    let mut l = lp.clone();
    if m.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    accrual::accrue_first(&mut m, now)?;
    let lp_shares = Fx::from_bits(l.shares as i128);
    let burn_shares = Fx::from_bits(shares_to_burn_bits as i128);
    if !(burn_shares > Fx::ZERO) {
        return Err(PmAmmError::InvalidBudget);
    }
    if !(burn_shares <= lp_shares) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let total_shares = m.total_lp_shares_fixed();
    if !(total_shares > Fx::ZERO) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let (pending_yes, pending_no) = accrual::compute_lp_pending(
        lp_shares,
        Fx::from_bits(l.yes_per_share_checkpoint as i128),
        Fx::from_bits(l.no_per_share_checkpoint as i128),
        m.cum_yes_per_share_fixed(),
        m.cum_no_per_share_fixed(),
    );
    let fraction = burn_shares / total_shares;
    let x = m.reserve_yes_fixed();
    let y = m.reserve_no_fixed();
    let yes_from_pool = x * fraction;
    let no_from_pool = y * fraction;
    let total_yes = pending_yes + yes_from_pool;
    let total_no = pending_no + no_from_pool;
    let (excess_yes, excess_no) = take_excess(&mut l, &mut m);
    let yes_minted = total_yes.max(Fx::ZERO).to_num::<u64>().saturating_add(excess_yes);
    let no_minted = total_no.max(Fx::ZERO).to_num::<u64>().saturating_add(excess_no);
    m.set_reserve_yes_fixed(x - yes_from_pool);
    m.set_reserve_no_fixed(y - no_from_pool);
    m.set_total_lp_shares_fixed(total_shares - burn_shares);
    let old_l_zero = m.l_zero_fixed();
    let remaining_fraction = (total_shares - burn_shares) / total_shares;
    m.set_l_zero_fixed(old_l_zero * remaining_fraction);
    l.shares = (lp_shares - burn_shares).to_bits() as u128;
    l.yes_per_share_checkpoint = m.cum_yes_per_share;
    l.no_per_share_checkpoint = m.cum_no_per_share;
    let closes_position = l.shares == 0;
    *market = m;
    *lp = l;
    Ok(WithdrawOut {
        yes_minted,
        no_minted,
        pending_yes: raw(pending_yes),
        pending_no: raw(pending_no),
        closes_position,
    })
}

/// `claim_lp_residuals.rs` handler: returns `(yes_minted, no_minted)`.
pub fn claim_lp_residuals(market: &mut MarketState, lp: &mut LpPosition, now: i64) -> Result<(u64, u64)> {
    let mut m = market.clone();
    let mut l = lp.clone();
    accrual::accrue_first(&mut m, now)?;
    let shares = Fx::from_bits(l.shares as i128);
    let (pending_yes, pending_no) = accrual::compute_lp_pending(
        shares,
        Fx::from_bits(l.yes_per_share_checkpoint as i128),
        Fx::from_bits(l.no_per_share_checkpoint as i128),
        m.cum_yes_per_share_fixed(),
        m.cum_no_per_share_fixed(),
    );
    let (excess_yes, excess_no) = take_excess(&mut l, &mut m);
    let yes_u64 = pending_yes.max(Fx::ZERO).to_num::<u64>().saturating_add(excess_yes);
    let no_u64 = pending_no.max(Fx::ZERO).to_num::<u64>().saturating_add(excess_no);
    if !(yes_u64 > 0 || no_u64 > 0) {
        return Err(PmAmmError::NoResidualsToClaim);
    }
    l.yes_per_share_checkpoint = m.cum_yes_per_share;
    l.no_per_share_checkpoint = m.cum_no_per_share;
    *market = m;
    *lp = l;
    Ok((yes_u64, no_u64))
}

/// `resolve_market.rs` (state part): `MarketAlreadyResolved` 6000, `MarketNotExpired`
/// 6003 before `end_ts`, then the final accrual and the outcome. Authority and group
/// checks are account-level and not modelled.
pub fn resolve(market: &mut MarketState, now: i64, yes_wins: bool) -> Result<()> {
    if market.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if now < market.end_ts {
        return Err(PmAmmError::MarketNotExpired);
    }
    let mut m = market.clone();
    accrual::accrue_first(&mut m, now)?;
    m.resolved = true;
    m.winning_side = if yes_wins { 1 } else { 2 };
    *market = m;
    Ok(())
}

/// `claim_winnings` payout: the program burns all of the claimer's YES and NO and pays
/// the winning balance 1:1 (its `amount` argument is ignored). Errors as the program:
/// `MarketNotResolved` 6001, `InsufficientBalance` 6006 when both balances are zero,
/// `InsufficientVault` 6015.
pub fn claim_winnings_payout(market: &MarketState, user_yes: u64, user_no: u64, vault: u64) -> Result<u64> {
    if !market.resolved {
        return Err(PmAmmError::MarketNotResolved);
    }
    if user_yes == 0 && user_no == 0 {
        return Err(PmAmmError::InsufficientBalance);
    }
    let payout = if market.winning_side == 1 { user_yes } else { user_no };
    if vault < payout {
        return Err(PmAmmError::InsufficientVault);
    }
    Ok(payout)
}
