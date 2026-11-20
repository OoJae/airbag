// VENDORED from github.com/sparkfun-labs/pm-amm @ d5b407b6dbb83272e7dcd5b767270d5fd64786f1
// path: anchor/programs/pm_amm/src/accrual.rs (MIT License, Copyright (c) 2026 MattDgn).
// Edits (the arithmetic and its order are unchanged; tests/golden.rs proves bit-exactness):
//   1. `use fixed::types::I80F48` -> `use crate::fx::Fx as I80F48` (see math.rs);
//   2. anchor imports -> crate-local `Result`; `crate::` -> `super::`; `Market` is
//      `super::state::MarketState` (re-exported as `super::market::Market`);
//   3. the upstream `#[cfg(test)]` module is removed.
#![allow(dead_code, clippy::all)]
//! dC_t accrual mechanism for LP residual redistribution.
//!
//! When L_eff decreases over time, tokens are released from the pool
//! and credited pro-rata to LPs as YES+NO tokens.
//!
//! Paper section 8: dC_t = -(L_dot_t / L_t) * V_t * dt
//! With L_t = L_0 * sqrt(T-t): reserves scale linearly with L_eff.
//! Released tokens = old_reserves - new_reserves at constant price.

use super::Result;
use crate::fx::Fx as I80F48;

use super::pm_math;
use super::market::Market;

// ============================================================================
// AccrualResult
// ============================================================================

/// Result of accrual computation. Applied to Market state via `apply_accrual`.
pub struct AccrualResult {
    pub yes_released: I80F48,
    pub no_released: I80F48,
    pub new_reserve_yes: I80F48,
    pub new_reserve_no: I80F48,
    pub new_cum_yes_per_share: I80F48,
    pub new_cum_no_per_share: I80F48,
    pub new_last_accrual_ts: i64,
    pub is_noop: bool,
}

impl AccrualResult {
    /// No-op result — no state changes.
    pub fn noop(market: &Market) -> Self {
        Self {
            yes_released: I80F48::ZERO,
            no_released: I80F48::ZERO,
            new_reserve_yes: market.reserve_yes_fixed(),
            new_reserve_no: market.reserve_no_fixed(),
            new_cum_yes_per_share: market.cum_yes_per_share_fixed(),
            new_cum_no_per_share: market.cum_no_per_share_fixed(),
            new_last_accrual_ts: market.last_accrual_ts,
            is_noop: true,
        }
    }
}

// ============================================================================
// compute_accrual
// ============================================================================

/// Compute the accrual result without modifying state.
///
/// When time passes, L_eff = L_0 * sqrt(T - t) decreases.
/// At constant price P, reserves scale with L_eff (eq. 5 & 6).
/// Released tokens = old_reserves - new_reserves, credited pro-rata to LPs.
pub fn compute_accrual(market: &Market, now: i64) -> Result<AccrualResult> {
    // Resolved market: no more accrual
    if market.resolved {
        return Ok(AccrualResult::noop(market));
    }

    // No liquidity: nothing to accrue
    let total_shares = market.total_lp_shares_fixed();
    if total_shares == I80F48::ZERO {
        return Ok(AccrualResult::noop(market));
    }

    // No L_0: pool not bootstrapped yet
    let l_zero = market.l_zero_fixed();
    if l_zero == I80F48::ZERO {
        return Ok(AccrualResult::noop(market));
    }

    // Clamp now to end_ts (can't accrue past expiration)
    let clamped_now = now.min(market.end_ts);

    // Time delta since last accrual
    let dt = clamped_now - market.last_accrual_ts;
    if dt <= 0 {
        return Ok(AccrualResult::noop(market));
    }

    let t_rem_old = market.end_ts - market.last_accrual_ts;
    let t_rem_new = market.end_ts - clamped_now;

    // Edge case: at expiration, all remaining liquidity is released
    if t_rem_new <= 0 {
        let x_old = market.reserve_yes_fixed();
        let y_old = market.reserve_no_fixed();

        let yes_per_share = x_old / total_shares;
        let no_per_share = y_old / total_shares;

        return Ok(AccrualResult {
            yes_released: x_old,
            no_released: y_old,
            new_reserve_yes: I80F48::ZERO,
            new_reserve_no: I80F48::ZERO,
            new_cum_yes_per_share: market.cum_yes_per_share_fixed() + yes_per_share,
            new_cum_no_per_share: market.cum_no_per_share_fixed() + no_per_share,
            new_last_accrual_ts: clamped_now,
            is_noop: false,
        });
    }

    // Compute L_eff before and after
    let l_eff_old = pm_math::l_effective(l_zero, t_rem_old)?;
    let l_eff_new = pm_math::l_effective(l_zero, t_rem_new)?;

    // Current reserves and price
    let x_old = market.reserve_yes_fixed();
    let y_old = market.reserve_no_fixed();
    let raw_price = pm_math::price_from_reserves(x_old, y_old, l_eff_old)?;

    // Clamp price to valid range for Phi_inv (avoids InvalidPrice at extremes)
    let p_min = super::pm_math::PRICE_LOWER_BOUND;
    let p_max = super::pm_math::PRICE_UPPER_BOUND;
    let price = raw_price.max(p_min).min(p_max);

    // New reserves at same price but lower L_eff
    let (x_new, y_new) = pm_math::reserves_from_price(price, l_eff_new)?;

    // Tokens released (always >= 0 since L_eff decreased)
    let yes_released = (x_old - x_new).max(I80F48::ZERO);
    let no_released = (y_old - y_new).max(I80F48::ZERO);

    // Per-share accumulation
    let yes_per_share = yes_released / total_shares;
    let no_per_share = no_released / total_shares;

    Ok(AccrualResult {
        yes_released,
        no_released,
        new_reserve_yes: x_new,
        new_reserve_no: y_new,
        new_cum_yes_per_share: market.cum_yes_per_share_fixed() + yes_per_share,
        new_cum_no_per_share: market.cum_no_per_share_fixed() + no_per_share,
        new_last_accrual_ts: clamped_now,
        is_noop: false,
    })
}

// ============================================================================
// apply_accrual
// ============================================================================

/// Apply an AccrualResult to the Market state.
pub fn apply_accrual(market: &mut Market, result: &AccrualResult) {
    if result.is_noop {
        return;
    }

    market.set_reserve_yes_fixed(result.new_reserve_yes);
    market.set_reserve_no_fixed(result.new_reserve_no);
    market.set_cum_yes_per_share_fixed(result.new_cum_yes_per_share);
    market.set_cum_no_per_share_fixed(result.new_cum_no_per_share);
    market.last_accrual_ts = result.new_last_accrual_ts;

    // Update distribution stats — floor to u64 (stats only, not used in math)
    let yes_tokens: u64 = result.yes_released.max(I80F48::ZERO).to_num::<u64>();
    let no_tokens: u64 = result.no_released.max(I80F48::ZERO).to_num::<u64>();
    market.total_yes_distributed = market.total_yes_distributed.saturating_add(yes_tokens);
    market.total_no_distributed = market.total_no_distributed.saturating_add(no_tokens);
}

// ============================================================================
// accrue_first — convenience pattern for instructions
// ============================================================================

/// Run accrual before any mutative instruction.
/// Common pattern: every ix that reads reserves must accrue first.
pub fn accrue_first(market: &mut Market, now: i64) -> Result<()> {
    let result = compute_accrual(market, now)?;
    apply_accrual(market, &result);
    Ok(())
}

// ============================================================================
// compute_lp_pending
// ============================================================================

/// Compute pending YES/NO tokens for an LP based on checkpoint deltas.
/// Returns (pending_yes, pending_no) in fixed-point.
pub fn compute_lp_pending(
    shares: I80F48,
    checkpoint_yes: I80F48,
    checkpoint_no: I80F48,
    cum_yes: I80F48,
    cum_no: I80F48,
) -> (I80F48, I80F48) {
    if shares == I80F48::ZERO {
        return (I80F48::ZERO, I80F48::ZERO);
    }

    let delta_yes = cum_yes - checkpoint_yes;
    let delta_no = cum_no - checkpoint_no;

    let pending_yes = (delta_yes * shares).max(I80F48::ZERO);
    let pending_no = (delta_no * shares).max(I80F48::ZERO);

    (pending_yes, pending_no)
}

// ============================================================================
// Tests
// ============================================================================

