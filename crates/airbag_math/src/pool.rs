//! pm-AMM pool helpers on the continuous model, with the high-accuracy Φ/Φ⁻¹/φ.
//!
//! The pm-AMM (Moallemi & Robinson; `spikes/pm-amm/INTERFACE.md` §6.3) holds YES `x` and
//! NO `y` with `L = L_eff = L_0·√(T−t)` and Gaussian score `u = Φ⁻¹(P)`:
//!
//! ```text
//! g(u) = u·Φ(u) + φ(u)          (convex, g' = Φ)
//! x = L·(g(u) − u),  y = L·g(u),  P = Φ((y − x)/L),  V = x·P + y·(1−P) = L·φ(u)
//! ```
//!
//! Consequences used here (derived from these identities, not approximations):
//! * Buying YES **with USDC** (mint pairs, sell NO into the pool) moves `u` by exactly
//!   `Δu = q/L` for `q` YES out, at curve cost `L·(g(u+Δu) − g(u))`; marginal impact
//!   `dP/dq = φ(u)/L`.
//! * Buying YES **with NO** gives `q = L·∫(1−Φ)du`; marginal impact `φ(u)/(L·(1−P))`.
//! * Moving the price from `P` to `P'` (either path, before fees) and being marked back
//!   at `P` costs the mover exactly `C = L·[g(u') − g(u) − P·(u' − u)]` (the Bregman
//!   divergence of `g`), `≈ L·δ²/(2φ(u))` for a small move `δ = P' − P`.
//!
//! These functions price the continuous curve. The deployed program solves it with a
//! LUT and Newton steps and floors token amounts; use [`crate::pm_amm`] for amounts that
//! must match the program to the base unit. Amount arguments and results are in token
//! base units (USDC and outcome tokens share 6 decimals).

use crate::error::MathError;
use crate::fx::{fx, narrow, raw, widen, widen_int, Fx, Fx96};
use crate::normal::{cdf_96, inv_cdf_96, pdf_96};
use crate::pm_amm::{Direction, MarketState};
use fixed::types::I80F48;

const HALF: Fx96 = Fx96::lit("0.5");

/// `g(u) = u·Φ(u) + φ(u)`.
fn g96(u: Fx96) -> Fx96 {
    u * cdf_96(u) + pdf_96(u)
}

fn u_of(p: I80F48) -> Result<Fx96, MathError> {
    inv_cdf_96(fx(p))
}

fn check_l(l: I80F48) -> Result<Fx, MathError> {
    if l <= I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    Ok(fx(l))
}

fn sub(a: Fx, b: Fx) -> Result<Fx, MathError> {
    a.checked_sub(b).ok_or(MathError::Overflow)
}

fn secs_between(later: i64, earlier: i64) -> Result<i64, MathError> {
    later.checked_sub(earlier).ok_or(MathError::Overflow)
}

fn mul_l(l: Fx, c: Fx96) -> Result<I80F48, MathError> {
    l.checked_mul(narrow(c)).map(raw).ok_or(MathError::Overflow)
}

/// `L_eff = L_0·√τ` (exact square root). The program's own value, with its Newton
/// `sqrt_fixed`, is [`crate::pm_amm::l_effective`].
pub fn l_eff(l_zero: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    if tau_secs <= 0 {
        return Err(MathError::InvalidInput);
    }
    let t = Fx::checked_from_num(tau_secs).ok_or(MathError::Overflow)?;
    fx(l_zero).checked_mul(t.sqrt()).map(raw).ok_or(MathError::Overflow)
}

/// Reserves `(x, y)` at price `P` and liquidity `L`.
pub fn reserves_from_price(p: I80F48, l: I80F48) -> Result<(I80F48, I80F48), MathError> {
    let lf = check_l(l)?;
    let u = u_of(p)?;
    let g = g96(u);
    Ok((mul_l(lf, g - u)?, mul_l(lf, g)?))
}

/// `P = Φ((y − x)/L)`.
pub fn price_from_reserves(x: I80F48, y: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    let z = sub(fx(y), fx(x))?.checked_div(lf).ok_or(MathError::Overflow)?;
    Ok(match widen(z) {
        Some(zw) => raw(narrow(cdf_96(zw))),
        None => {
            if z > Fx::ZERO {
                I80F48::ONE
            } else {
                I80F48::ZERO
            }
        }
    })
}

/// Pool value `V = L·φ(Φ⁻¹(P))` (USDC marked at `P`).
pub fn pool_value(p: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    mul_l(lf, pdf_96(u_of(p)?))
}

/// Spot price from **stored** reserves, using `L_eff` at `last_accrual_ts` (the time
/// the reserves belong to). Correct without replaying the accrual, because accrual
/// rescales both reserves and `L_eff` by the same factor. (Pricing stored reserves with
/// `L_eff(now)` instead is the stale-quote bug: +18 % to +131 % after 6 h,
/// `spikes/pm-amm/INTERFACE.md` §10.)
pub fn spot_price_from_state(m: &MarketState) -> Result<I80F48, MathError> {
    let l = l_eff(m.l_zero(), secs_between(m.end_ts, m.last_accrual_ts)?)?;
    price_from_reserves(m.reserve_yes(), m.reserve_no(), l)
}

/// [`spot_price_from_state`] with the pm-AMM's LUT Φ (`Φ_lut((y − x)/L_last)`): the same
/// Φ the program reports after a swap, at a fraction of the compute (README, "CU
/// notes"). Within 1 ulp (3.6·10⁻¹⁵) of the exact replay on all 104 golden states
/// (`tests/claims.rs`); the exact replay costs ~9× more because the program's Newton
/// `sqrt_fixed` divides up to 20 times.
pub fn spot_price_from_state_lut(m: &MarketState) -> Result<I80F48, MathError> {
    let l = check_l(l_eff(m.l_zero(), secs_between(m.end_ts, m.last_accrual_ts)?)?)?;
    let z = sub(fx(m.reserve_no()), fx(m.reserve_yes()))?.checked_div(l).ok_or(MathError::Overflow)?;
    Ok(raw(crate::pm_amm::lut::cdf_lut(z)))
}

/// Linear rescale of stored reserves to `now`: `x·√((T−now)/(T−last))` (the PR #7
/// approach; reserves at a fixed price are linear in `L_eff`). Within 0.0003 % of the
/// exact accrual in the spike's 6-hour demo; use it for on-chain bands, and
/// [`crate::pm_amm::quote::fresh`] for exact amounts.
pub fn rescale_linear(x: I80F48, y: I80F48, end_ts: i64, last_ts: i64, now: i64) -> Result<(I80F48, I80F48), MathError> {
    if now <= last_ts {
        return Ok((x, y));
    }
    if now >= end_ts {
        return Ok((I80F48::ZERO, I80F48::ZERO));
    }
    let num = widen_int(secs_between(end_ts, now)?).ok_or(MathError::Overflow)?;
    let den = widen_int(secs_between(end_ts, last_ts)?).ok_or(MathError::Overflow)?;
    let k = narrow((num / den).sqrt());
    Ok((raw(fx(x) * k), raw(fx(y) * k)))
}

/// [`rescale_linear`] applied to a market's stored reserves.
pub fn rescale_market_linear(m: &MarketState, now: i64) -> Result<(I80F48, I80F48), MathError> {
    rescale_linear(m.reserve_yes(), m.reserve_no(), m.end_ts, m.last_accrual_ts, now)
}

/// Curve result of buying `q` YES with USDC (fee excluded).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyCurve {
    /// USDC that goes into the curve: `L·(g(u + q/L) − g(u))`.
    pub cost: I80F48,
    /// Average fill `cost / q` (p̄ on the continuous curve).
    pub avg_price: I80F48,
    /// Price after: `Φ(u + q/L)`.
    pub price_after: I80F48,
}

/// Buying `q` YES with USDC on the continuous curve (`Δu = q/L` exactly).
pub fn buy_yes_with_usdc(p: I80F48, l: I80F48, q: I80F48) -> Result<BuyCurve, MathError> {
    let lf = check_l(l)?;
    if q <= I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    let u = u_of(p)?;
    let du = widen(fx(q).checked_div(lf).ok_or(MathError::Overflow)?).ok_or(MathError::Overflow)?;
    let u1 = u.checked_add(du).ok_or(MathError::Overflow)?;
    let cost = mul_l(lf, g96(u1) - g96(u))?;
    Ok(BuyCurve {
        cost,
        avg_price: raw(fx(cost).checked_div(fx(q)).ok_or(MathError::Overflow)?),
        price_after: raw(narrow(cdf_96(u1))),
    })
}

/// Marginal impact of buying YES with USDC: `dP/dq = φ(u)/L` per YES token.
pub fn marginal_impact_usdc_to_yes(p: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    narrow(pdf_96(u_of(p)?)).checked_div(lf).map(raw).ok_or(MathError::Overflow)
}

/// Marginal impact of buying YES with NO: `dP/dq = φ(u)/(L·(1 − P))` per YES token.
pub fn marginal_impact_no_to_yes(p: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    let u = u_of(p)?; // validates 0 < p < 1
    let den = lf.checked_mul(Fx::ONE - fx(p)).ok_or(MathError::Overflow)?;
    narrow(pdf_96(u)).checked_div(den).map(raw).ok_or(MathError::Overflow)
}

/// Exact cost of moving the pool price from `p_from` to `p_to` and being marked back at
/// `p_from`: `C = L·[g(u') − g(u) − p_from·(u' − u)] ≥ 0` (fees excluded; YES↔NO
/// swaps pay none). This is what an outside manipulator loses when the vault (or an
/// arbitrageur) re-anchors the pool afterwards.
pub fn manipulation_cost(p_from: I80F48, p_to: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    let u = u_of(p_from)?;
    let u1 = u_of(p_to)?;
    let pw = widen(fx(p_from)).ok_or(MathError::Domain)?;
    let c = g96(u1) - g96(u) - pw * (u1 - u);
    mul_l(lf, if c < Fx96::ZERO { Fx96::ZERO } else { c })
}

/// Quadratic approximation `C(δ) ≈ L·δ²/(2φ(u))` of [`manipulation_cost`] for a small
/// move `δ` from `P`.
pub fn manipulation_cost_quadratic(p: I80F48, delta: I80F48, l: I80F48) -> Result<I80F48, MathError> {
    let lf = check_l(l)?;
    // a range test, not `delta.abs()`: `abs(I80F48::MIN)` overflows (panic in debug builds)
    if delta > I80F48::ONE || delta < -I80F48::ONE {
        return Err(MathError::InvalidInput);
    }
    let phi = pdf_96(u_of(p)?);
    let d = widen(fx(delta)).ok_or(MathError::Overflow)?;
    let c = (d * d * HALF).checked_div(phi).ok_or(MathError::Overflow)?;
    mul_l(lf, c)
}

/// A continuous-model re-anchoring trade.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReanchorPlan {
    /// `NoToYes` raises the YES price, `YesToNo` lowers it; `None` when already there.
    pub direction: Option<Direction>,
    /// Tokens in (NO for up-moves, YES for down-moves).
    pub amount_in: I80F48,
    /// Tokens out.
    pub amount_out: I80F48,
    /// Price before (`Φ((y − x)/L)`).
    pub price_before: I80F48,
    /// The target price.
    pub price_after: I80F48,
    /// What the trader gains marked at the target: `L·[g(u₀) − g(u*) − P*·(u₀ − u*)] ≥ 0`.
    pub edge_at_target: I80F48,
}

/// The fee-free YES↔NO trade that moves a pool `(x, y, L)` to `target` on the
/// continuous curve. Size the on-chain trade with [`crate::pm_amm::quote::reanchor_exact`].
pub fn reanchor_plan(x: I80F48, y: I80F48, l: I80F48, target: I80F48) -> Result<ReanchorPlan, MathError> {
    let lf = check_l(l)?;
    let z = sub(fx(y), fx(x))?.checked_div(lf).ok_or(MathError::Overflow)?;
    let u0 = widen(z).ok_or(MathError::Overflow)?;
    let p0 = raw(narrow(cdf_96(u0)));
    let us = u_of(target)?;
    let tw = widen(fx(target)).ok_or(MathError::Domain)?;
    let edge = {
        // checked: `u0` is any z = (y − x)/L that fits I32F96, so `u0 − us` can overflow
        let c = u0
            .checked_sub(us)
            .and_then(|du| tw.checked_mul(du))
            .and_then(|t| g96(u0).checked_sub(g96(us)).and_then(|d| d.checked_sub(t)))
            .ok_or(MathError::Overflow)?;
        mul_l(lf, if c < Fx96::ZERO { Fx96::ZERO } else { c })?
    };
    let gs = g96(us);
    let ys = mul_l(lf, gs)?;
    let xs = mul_l(lf, gs - us)?;
    let (direction, amount_in, amount_out) = if us > u0 {
        (Some(Direction::NoToYes), raw(sub(fx(ys), fx(y))?), raw(sub(fx(x), fx(xs))?))
    } else if us < u0 {
        (Some(Direction::YesToNo), raw(sub(fx(xs), fx(x))?), raw(sub(fx(y), fx(ys))?))
    } else {
        (None, I80F48::ZERO, I80F48::ZERO)
    };
    Ok(ReanchorPlan { direction, amount_in, amount_out, price_before: p0, price_after: target, edge_at_target: edge })
}

/// The anchor price of a rung: D* from a verified spot, the EWMA volatility and the
/// smile multiplier (`σ_eff = σ̂_EWMA · s`), for the close-below rung ("S_T ≤ B") or the
/// mirror close-above rung ("S_T ≥ H").
pub fn anchor_price(
    spot: I80F48,
    barrier: I80F48,
    sigma_ewma: I80F48,
    smile_mult: I80F48,
    tau_secs: i64,
    below: bool,
) -> Result<I80F48, MathError> {
    if sigma_ewma < I80F48::ZERO || smile_mult < I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    // through `Fx` so the `opcount` build counts the multiply (bit-identical otherwise)
    let sigma_eff = raw(fx(sigma_ewma).checked_mul(fx(smile_mult)).ok_or(MathError::Overflow)?);
    if below {
        crate::pricing::digital_below(spot, barrier, sigma_eff, tau_secs)
    } else {
        crate::pricing::digital_above(spot, barrier, sigma_eff, tau_secs)
    }
}

/// A price band around an anchor: tolerance `abs + rel·anchor`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Band {
    /// Absolute tolerance (price units).
    pub abs: I80F48,
    /// Relative tolerance (fraction of the anchor).
    pub rel: I80F48,
}

/// A band check that failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BandBreach {
    /// Signed deviation (pool − anchor), in the band's units (price, or z for
    /// [`z_band_check`]).
    pub deviation: I80F48,
    /// The tolerance that was exceeded.
    pub tolerance: I80F48,
}

/// `|pool − anchor| ≤ abs + rel·anchor`.
/// Arithmetic overflow (absurd inputs) counts as a breach.
pub fn band_check(pool_price: I80F48, anchor: I80F48, band: &Band) -> Result<(), BandBreach> {
    let dev = fx(pool_price).checked_sub(fx(anchor));
    let tol = fx(band.rel)
        .checked_mul(fx(anchor))
        .and_then(|t| t.checked_add(fx(band.abs)));
    match (dev, tol) {
        (Some(d), Some(t)) if d.checked_abs().is_some_and(|a| a <= t) => Ok(()),
        _ => Err(BandBreach {
            deviation: dev.map(raw).unwrap_or(I80F48::MAX),
            tolerance: tol.map(raw).unwrap_or(I80F48::ZERO),
        }),
    }
}

/// Band in Gaussian-score space: `|Φ⁻¹(pool) − Φ⁻¹(anchor)| ≤ max_dz` (the pm-AMM's
/// natural coordinate; a fixed `max_dz` is a constant manipulation cost per unit of
/// `L·φ`). Prices outside (0, 1) are a breach.
pub fn z_band_check(pool_price: I80F48, anchor: I80F48, max_dz: I80F48) -> Result<(), BandBreach> {
    let (Ok(up), Ok(ua)) = (u_of(pool_price), u_of(anchor)) else {
        return Err(BandBreach {
            deviation: pool_price.checked_sub(anchor).unwrap_or(I80F48::MAX),
            tolerance: max_dz,
        });
    };
    let dev = raw(narrow(up - ua));
    if dev.abs() <= max_dz {
        Ok(())
    } else {
        Err(BandBreach { deviation: dev, tolerance: max_dz })
    }
}

/// Smallest gross USDC input `A` whose curve part `A − floor(A·2 %)` is at least `net`
/// (the program's fee rule, `swap.rs` `fee_of`).
pub fn gross_for_net(net: u64) -> Option<u64> {
    let fee = |a: u64| crate::pm_amm::fee_of(a);
    // A ≈ net / 0.98; search the few candidates around it
    let est = (net as u128 * 10_000 / 9_800) as u64;
    let mut a = est.saturating_sub(2);
    loop {
        if a.checked_sub(fee(a))? >= net {
            return Some(a);
        }
        a = a.checked_add(1)?;
        if a > est.saturating_add(4) {
            return None;
        }
    }
}
