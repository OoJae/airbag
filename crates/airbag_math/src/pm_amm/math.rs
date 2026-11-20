// VENDORED from github.com/sparkfun-labs/pm-amm @ d5b407b6dbb83272e7dcd5b767270d5fd64786f1
// path: anchor/programs/pm_amm/src/pm_math.rs (MIT License, Copyright (c) 2026 MattDgn).
// The program source is identical at e15f0f3, the commit deployed at mainnet slot 457,158,853.
// Edits (the arithmetic and its order are unchanged; tests/golden.rs proves bit-exactness):
//   1. `use fixed::types::I80F48` -> `use crate::fx::Fx as I80F48` (the same type unless the
//      host-only `opcount` feature is on, where it is a counting wrapper with identical results);
//   2. anchor imports -> crate-local error type and `err!` macro; `crate::` -> `super::`;
//   3. `mul_q48` bumps the operation counter; the upstream `#[cfg(test)]` module is removed;
//   4. the LUT it calls (`super::lut`) is the integer soft-float port of upstream `lut.rs`.
#![allow(dead_code, clippy::all)]
//! Fixed-point math for pm-AMM (Paradigm paper, Moallemi & Robinson 2024).
//!
//! All functions use I80F48 fixed-point arithmetic.
//! Every formula is traced to doc/wp-para.md.
//! Cross-validated against oracle/pm_amm_math.py (scipy reference).

use super::{PmAmmError, Result};
use crate::fx::Fx as I80F48;

use super::lut;

// ============================================================================
// Constants
// ============================================================================

/// 1 / sqrt(2 * pi) = phi(0) ≈ 0.3989422804014327
const INV_SQRT_2PI: I80F48 = I80F48::lit("0.398942280401432677");

/// sqrt(2) ≈ 1.4142135623730951
const SQRT_2: I80F48 = I80F48::lit("1.414213562373095048");

/// pi ≈ 3.14159265358979
/// Reserved for future use (currently phi is computed via exp).
#[allow(dead_code)]
const PI: I80F48 = I80F48::lit("3.141592653589793238");

const ZERO: I80F48 = I80F48::ZERO;
const ONE: I80F48 = I80F48::ONE;
const TWO: I80F48 = I80F48::lit("2");
const HALF: I80F48 = I80F48::lit("0.5");

/// Bounds for exp() input to prevent overflow/underflow
const EXP_LOWER_BOUND: I80F48 = I80F48::lit("-20");
const EXP_UPPER_BOUND: I80F48 = I80F48::lit("20");

/// Maximum iterations for range reduction in exp/ln
const MAX_RANGE_REDUCTIONS: u32 = 30;

/// Convergence threshold for Newton/Taylor methods (approx 1e-13)
const NEWTON_EPSILON: I80F48 = I80F48::lit("0.0000000000001");

/// phi(z)/Phi(z) cutoff — beyond |z| > 8, values are negligible
const TAIL_CUTOFF: I80F48 = I80F48::lit("8");

/// Binary search bounds for z in reserve/price calculations
const Z_SEARCH_MIN: I80F48 = I80F48::lit("-6");
const Z_SEARCH_MAX: I80F48 = I80F48::lit("6");

/// Z-clamp bounds for direct swap calculations (avoids LUT edge cases)
const Z_CLAMP_LO: I80F48 = I80F48::lit("-5.9");
const Z_CLAMP_HI: I80F48 = I80F48::lit("5.9");

/// Price bounds for Phi_inv — avoid extreme Gaussian tails
pub const PRICE_LOWER_BOUND: I80F48 = I80F48::lit("0.0001");
pub const PRICE_UPPER_BOUND: I80F48 = I80F48::lit("0.9999");

// ============================================================================
// 1. Primitives
// ============================================================================

/// Fixed-point exp(x) via Taylor series.
/// For x < -20: returns 0 (exp(-20) ≈ 2e-9, negligible).
/// For x > 20: returns error (overflow — shouldn't happen in pm-AMM math).
/// Uses range reduction: exp(x) = exp(x/2^k)^(2^k) for |x| > 1.
#[inline(always)]
pub fn exp_fixed(x: I80F48) -> Result<I80F48> {
    if x < EXP_LOWER_BOUND {
        return Ok(ZERO); // underflow to 0 — safe for phi/erf
    }
    if x > EXP_UPPER_BOUND {
        return err!(PmAmmError::MathOverflow);
    }

    // Range reduction: find k such that |x / 2^k| < 1
    let mut k = 0u32;
    let mut r = x;
    while r > ONE || r < (ZERO - ONE) {
        r = r / TWO;
        k += 1;
        if k > MAX_RANGE_REDUCTIONS {
            return err!(PmAmmError::MathOverflow);
        }
    }

    // Taylor series for exp(r) where |r| < 1: sum r^n / n!
    let mut term = ONE;
    let mut sum = ONE;
    for n in 1..=12u32 {
        term = term * r / I80F48::from_num(n);
        sum = sum + term;
        // Early exit if term is negligible
        if term > ZERO - NEWTON_EPSILON && term < NEWTON_EPSILON {
            break;
        }
    }

    // Square back: exp(x) = exp(r)^(2^k)
    for _ in 0..k {
        sum = sum * sum;
    }

    Ok(sum)
}

/// Fixed-point sqrt via Newton's method.
/// Uses bit-level initial guess for fast convergence.
pub fn sqrt_fixed(x: I80F48) -> Result<I80F48> {
    if x < ZERO {
        return err!(PmAmmError::MathOverflow);
    }
    if x == ZERO {
        return Ok(ZERO);
    }

    // Initial guess: approximate sqrt via bit-shifting
    // For I80F48 with 48 fractional bits: sqrt(x) ≈ x >> (bits/2)
    // This gives a guess within 2x of the true value, so Newton converges in ~5 iterations
    let bits = x.to_bits();
    // Shift right by half the bit position offset from 1.0
    // 1.0 in I80F48 = 1 << 48. For x > 1, the "integer bits" give us the magnitude.
    let guess_bits = (bits >> 1) + (1i128 << 47); // half the bits + offset for fractional part
    let mut guess = I80F48::from_bits(guess_bits);

    // Clamp guess to reasonable range
    if guess <= ZERO {
        guess = ONE;
    }

    for _ in 0..20 {
        let next = (guess + x / guess) / TWO;
        // Early exit if converged
        let diff = if next > guess {
            next - guess
        } else {
            guess - next
        };
        if diff < NEWTON_EPSILON {
            return Ok(next);
        }
        guess = next;
    }

    Ok(guess)
}

/// Fixed-point ln(x) for x > 0. Uses identity ln(x) = 2 * atanh((x-1)/(x+1)).
pub fn ln_fixed(x: I80F48) -> Result<I80F48> {
    if x <= ZERO {
        return err!(PmAmmError::MathOverflow);
    }

    // Range reduction: ln(x * 2^k) = ln(x) + k*ln(2)
    let ln2 = I80F48::lit("0.693147180559945309");
    let mut val = x;
    let mut k: i32 = 0;

    // Bounded loops: I80F48 max ≈ 2^79, so at most 80 halvings
    for _ in 0..50 {
        if val <= TWO {
            break;
        }
        val = val / TWO;
        k += 1;
    }
    for _ in 0..50 {
        if val >= HALF {
            break;
        }
        val = val * TWO;
        k -= 1;
    }

    // Now val in [0.5, 2]. Use atanh series: ln(val) = 2*atanh((val-1)/(val+1))
    let t = (val - ONE) / (val + ONE);
    let t2 = t * t;
    let mut sum = t;
    let mut power = t;

    for n in (3..=21).step_by(2) {
        power = power * t2;
        sum = sum + power / I80F48::from_num(n);
    }
    sum = sum * TWO;

    Ok(sum + ln2 * I80F48::from_num(k))
}

// ============================================================================
// 2. Normal distribution functions
// ============================================================================

/// Error function approximation (Abramowitz & Stegun 7.1.26, max error 1.5e-7).
#[inline(always)]
pub fn erf_fixed(x: I80F48) -> Result<I80F48> {
    let neg = x < ZERO;
    let ax = if neg { ZERO - x } else { x };

    // Coefficients from A&S 7.1.26
    let p = I80F48::lit("0.3275911");
    let a1 = I80F48::lit("0.254829592");
    let a2 = I80F48::lit("-0.284496736");
    let a3 = I80F48::lit("1.421413741");
    let a4 = I80F48::lit("-1.453152027");
    let a5 = I80F48::lit("1.061405429");

    let t = ONE / (ONE + p * ax);
    let t2 = t * t;
    let t3 = t2 * t;
    let t4 = t3 * t;
    let t5 = t4 * t;

    let poly = a1 * t + a2 * t2 + a3 * t3 + a4 * t4 + a5 * t5;
    let exp_neg = exp_fixed(ZERO - ax * ax)?;
    let result = ONE - poly * exp_neg;

    Ok(if neg { ZERO - result } else { result })
}

/// Standard normal PDF: phi(z) = (1/sqrt(2*pi)) * exp(-z^2/2).
/// Returns 0 for |z| > 8 (phi(8) ≈ 5e-16, negligible).
#[inline(always)]
pub fn phi_fixed(z: I80F48) -> Result<I80F48> {
    if z > TAIL_CUTOFF || z < ZERO - TAIL_CUTOFF {
        return Ok(ZERO);
    }
    let neg_half_z2 = ZERO - z * z / TWO;
    let e = exp_fixed(neg_half_z2)?;
    Ok(INV_SQRT_2PI * e)
}

/// Standard normal CDF: Phi(z) = 0.5 * (1 + erf(z / sqrt(2))).
/// Returns 0 for z < -8, 1 for z > 8.
#[inline(always)]
pub fn capital_phi_fixed(z: I80F48) -> Result<I80F48> {
    if z < ZERO - TAIL_CUTOFF {
        return Ok(ZERO);
    }
    if z > TAIL_CUTOFF {
        return Ok(ONE);
    }
    let arg = z / SQRT_2;
    let erf_val = erf_fixed(arg)?;
    Ok(HALF * (ONE + erf_val))
}

/// Inverse CDF (Acklam's rational approximation). p in [0.0001, 0.9999].
/// Uses central region for 0.02425 <= p <= 0.97575, tail otherwise.
/// Refined with 2 Newton iterations for ~1e-8 accuracy.
pub fn capital_phi_inv_fixed(p: I80F48) -> Result<I80F48> {
    if p < PRICE_LOWER_BOUND || p > PRICE_UPPER_BOUND {
        return err!(PmAmmError::InvalidPrice);
    }

    let p_low = I80F48::lit("0.02425");
    let p_high = ONE - p_low;

    let mut result;

    if p < p_low {
        // Lower tail
        let q = sqrt_fixed(ZERO - TWO * ln_fixed(p)?)?;
        result = _acklam_tail(q)?;
    } else if p > p_high {
        // Upper tail: use symmetry
        let q = sqrt_fixed(ZERO - TWO * ln_fixed(ONE - p)?)?;
        result = ZERO - _acklam_tail(q)?;
    } else {
        // Central region
        let q = p - HALF;
        let r = q * q;
        result = _acklam_central(q, r)?;
    }

    // Newton refinement: x_{n+1} = x_n - (Phi(x_n) - p) / phi(x_n)
    for _ in 0..2 {
        let phi_r = phi_fixed(result)?;
        if phi_r < I80F48::lit("0.000001") {
            break;
        }
        let cdf_r = capital_phi_fixed(result)?;
        result = result - (cdf_r - p) / phi_r;
    }

    Ok(result)
}

/// Acklam central region: 0.02425 <= p <= 0.97575.
fn _acklam_central(q: I80F48, r: I80F48) -> Result<I80F48> {
    let a1 = I80F48::lit("-39.69683028665376");
    let a2 = I80F48::lit("220.9460984245205");
    let a3 = I80F48::lit("-275.9285104469687");
    let a4 = I80F48::lit("138.357751867269");
    let a5 = I80F48::lit("-30.66479806614716");
    let a6 = I80F48::lit("2.506628277459239");

    let b1 = I80F48::lit("-54.47609879822406");
    let b2 = I80F48::lit("161.5858368580409");
    let b3 = I80F48::lit("-155.6989798598866");
    let b4 = I80F48::lit("66.80131188771972");
    let b5 = I80F48::lit("-13.28068155288572");

    let num = (((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q;
    let den = ((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + ONE;

    Ok(num / den)
}

/// Acklam tail region: p < 0.02425.
fn _acklam_tail(q: I80F48) -> Result<I80F48> {
    let c1 = I80F48::lit("-0.007784894002430293");
    let c2 = I80F48::lit("-0.3223964580411365");
    let c3 = I80F48::lit("-2.400758277161838");
    let c4 = I80F48::lit("-2.549732539343734");
    let c5 = I80F48::lit("4.374664141464968");
    let c6 = I80F48::lit("2.938163982698783");

    let d1 = I80F48::lit("0.007784695709041462");
    let d2 = I80F48::lit("0.3224671290700398");
    let d3 = I80F48::lit("2.445134137142996");
    let d4 = I80F48::lit("3.754408661907416");

    let num = ((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6;
    let den = (((d1 * q + d2) * q + d3) * q + d4) * q + ONE;

    Ok(num / den)
}

// ============================================================================
// 3. Pool functions — Paper sections 7 & 8
// ============================================================================

/// Effective liquidity: L_eff = L_0 * sqrt(T - t). Paper section 8.
pub fn l_effective(l_zero: I80F48, time_remaining_secs: i64) -> Result<I80F48> {
    if time_remaining_secs <= 0 {
        return err!(PmAmmError::InvalidDuration);
    }
    let t = I80F48::from_num(time_remaining_secs);
    let sqrt_t = sqrt_fixed(t)?;
    Ok(l_zero * sqrt_t)
}

/// Reserves from price. Paper eq. (5) & (6).
/// x*(P) = L_eff * { Phi_inv(P)*P + phi(Phi_inv(P)) - Phi_inv(P) }
/// y*(P) = L_eff * { Phi_inv(P)*P + phi(Phi_inv(P)) }
pub fn reserves_from_price(price: I80F48, l_eff: I80F48) -> Result<(I80F48, I80F48)> {
    let u = capital_phi_inv_fixed(price)?;
    let phi_u = phi_fixed(u)?;

    let x = l_eff * (u * price + phi_u - u);
    let y = l_eff * (u * price + phi_u);

    Ok((x, y))
}

/// Price from reserves via key identity: P = Phi((y - x) / L_eff). Paper section 7.
pub fn price_from_reserves(x: I80F48, y: I80F48, l_eff: I80F48) -> Result<I80F48> {
    let z = (y - x) / l_eff;
    capital_phi_fixed(z)
}

/// Invariant value. Returns 0 for valid reserves.
/// (y-x)*Phi((y-x)/L) + L*phi((y-x)/L) - y = 0. Paper section 7.
pub fn invariant_value(x: I80F48, y: I80F48, l_eff: I80F48) -> Result<I80F48> {
    let d = y - x;
    let z = d / l_eff;
    let phi_z = phi_fixed(z)?;
    let cdf_z = capital_phi_fixed(z)?;
    Ok(d * cdf_z + l_eff * phi_z - y)
}

/// Pool value: V(P) = L_eff * phi(Phi_inv(P)). Paper section 7.
pub fn pool_value(price: I80F48, l_eff: I80F48) -> Result<I80F48> {
    let u = capital_phi_inv_fixed(price)?;
    let phi_u = phi_fixed(u)?;
    Ok(l_eff * phi_u)
}

// ============================================================================
// 4. Swap
// ============================================================================

/// Result of a swap computation.
#[derive(Debug, Clone)]
pub struct SwapResult {
    pub output: I80F48,
    pub x_new: I80F48,
    pub y_new: I80F48,
    pub price_new: I80F48,
}

/// Side of a swap token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwapSide {
    Yes,
    No,
    Usdc,
}

/// Q48 fixed-point multiply: (a * b) >> 48, avoiding i128 overflow.
/// Splits into 64-bit halves for safe widening multiplication.
#[inline(always)]
fn mul_q48(a: i128, b: i128) -> i128 {
    for _ in 0..4 {
        crate::opcount::bump(crate::opcount::Op::WideMul);
    }
    // Split into high (signed) and low (unsigned) 64-bit parts
    let a_hi = a >> 48;
    let a_lo = (a & 0xFFFF_FFFF_FFFF) as u64;
    let b_hi = b >> 48;
    let b_lo = (b & 0xFFFF_FFFF_FFFF) as u64;

    // Four products (cross-multiply)
    let ll = (a_lo as i128) * (b_lo as i128); // u64 * u64 fits i128
    let lh = (a_lo as i128) * b_hi;
    let hl = a_hi * (b_lo as i128);
    let hh = a_hi * b_hi;

    // Combine: result = (ll >> 48) + lh + hl + (hh << 48)
    (ll >> 48) + lh + hl + (hh << 48)
}

/// Compute (x, y) from u and L_eff using LUT + raw i128 arithmetic.
/// x = L*(u*Phi(u) + phi(u) - u), y = L*(u*Phi(u) + phi(u))
#[inline(always)]
fn xy_from_u_fast(u: I80F48, l_eff: I80F48) -> (I80F48, I80F48) {
    let phi_u = lut::phi_lut(u);
    let cdf_u = lut::cdf_lut(u);

    let ub = u.to_bits();
    let lb = l_eff.to_bits();
    let phi_b = phi_u.to_bits();
    let cdf_b = cdf_u.to_bits();

    // base = u * Phi(u) + phi(u)
    let base = mul_q48(ub, cdf_b) + phi_b;
    // x = L * (base - u), y = L * base
    let x = mul_q48(lb, base - ub);
    let y = mul_q48(lb, base);

    (I80F48::from_bits(x), I80F48::from_bits(y))
}

/// Newton-safe threshold: |u| < 3.0 → Phi(u) > 0.13%.
/// With cubic Hermite LUT (~1e-11 error), Newton converges safely here.
const NEWTON_SAFE_BOUND: I80F48 = I80F48::lit("3.0");

/// Find x given y_target: adaptive solver.
/// Center (|u| < 3, ~99.7% of prices): 6 BS + 3 Newton = 9 iterations.
/// Extremes: 20 BS iterations (full precision fallback).
/// dy/du = L_eff * Phi(u).
fn find_x_from_y(y_target: I80F48, l_eff: I80F48) -> Result<I80F48> {
    let mut lo = Z_SEARCH_MIN;
    let mut hi = Z_SEARCH_MAX;
    for _ in 0..6 {
        let mid = (lo + hi) / TWO;
        let (_, y_mid) = xy_from_u_fast(mid, l_eff);
        if y_mid < y_target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let mut u = (lo + hi) / TWO;
    if u > ZERO - NEWTON_SAFE_BOUND && u < NEWTON_SAFE_BOUND {
        // Newton: f(u) = y(u) - y_target, f'(u) = L_eff * Phi(u)
        for _ in 0..3 {
            let (_, y_u) = xy_from_u_fast(u, l_eff);
            let f_prime = l_eff * lut::cdf_lut(u);
            u = u - (y_u - y_target) / f_prime;
            u = u.max(Z_SEARCH_MIN).min(Z_SEARCH_MAX);
        }
    } else {
        for _ in 0..14 {
            let mid = (lo + hi) / TWO;
            let (_, y_mid) = xy_from_u_fast(mid, l_eff);
            if y_mid < y_target {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        u = (lo + hi) / TWO;
    }
    let (x, _) = xy_from_u_fast(u, l_eff);
    Ok(x)
}

/// Find y given x_target: adaptive solver.
/// Center: 6 BS + 3 Newton = 9 iterations. Extremes: 20 BS.
/// dx/du = L_eff * (Phi(u) - 1).
fn find_y_from_x(x_target: I80F48, l_eff: I80F48) -> Result<I80F48> {
    let mut lo = Z_SEARCH_MIN;
    let mut hi = Z_SEARCH_MAX;
    for _ in 0..6 {
        let mid = (lo + hi) / TWO;
        let (x_mid, _) = xy_from_u_fast(mid, l_eff);
        if x_mid > x_target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let mut u = (lo + hi) / TWO;
    if u > ZERO - NEWTON_SAFE_BOUND && u < NEWTON_SAFE_BOUND {
        // Newton: f(u) = x(u) - x_target, f'(u) = L_eff * (Phi(u) - 1)
        for _ in 0..3 {
            let (x_u, _) = xy_from_u_fast(u, l_eff);
            let f_prime = l_eff * (lut::cdf_lut(u) - ONE);
            u = u - (x_u - x_target) / f_prime;
            u = u.max(Z_SEARCH_MIN).min(Z_SEARCH_MAX);
        }
    } else {
        for _ in 0..14 {
            let mid = (lo + hi) / TWO;
            let (x_mid, _) = xy_from_u_fast(mid, l_eff);
            if x_mid > x_target {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        u = (lo + hi) / TWO;
    }
    let (_, y) = xy_from_u_fast(u, l_eff);
    Ok(y)
}

/// Compute swap output and new reserves.
///
/// Mechanisms (see oracle/pm_amm_math.py for derivation):
///   USDC->YES: mint pairs, swap NO->YES. output = delta + (x_old - x_new)
///   USDC->NO:  mint pairs, swap YES->NO. output = delta + (y_old - y_new)
///   YES->USDC: P_new = Phi((y-x-delta)/L). output = y_old - y_new
///   NO->USDC:  P_new = Phi((y-x+delta)/L). output = x_old - x_new
///   YES->NO:   direct swap. output = y_old - y_new
///   NO->YES:   direct swap. output = x_old - x_new
pub fn compute_swap_output(
    x: I80F48,
    y: I80F48,
    l_eff: I80F48,
    delta_in: I80F48,
    side_in: SwapSide,
    side_out: SwapSide,
) -> Result<SwapResult> {
    let (output, x_new, y_new) = match (side_in, side_out) {
        (SwapSide::Usdc, SwapSide::Yes) => {
            let yn = y + delta_in;
            let xn = find_x_from_y(yn, l_eff)?;
            (delta_in + (x - xn), xn, yn)
        }
        (SwapSide::Usdc, SwapSide::No) => {
            let xn = x + delta_in;
            let yn = find_y_from_x(xn, l_eff)?;
            (delta_in + (y - yn), xn, yn)
        }
        (SwapSide::Yes, SwapSide::Usdc) => {
            // new_z IS Phi_inv(P_new), use LUT directly — avoids expensive
            // Phi(z) → Phi_inv(Phi(z)) round-trip that blows CU budget.
            let z_clamp_lo = Z_CLAMP_LO;
            let z_clamp_hi = Z_CLAMP_HI;
            let new_z = (((y - x) - delta_in) / l_eff)
                .max(z_clamp_lo)
                .min(z_clamp_hi);
            let (xn, yn) = xy_from_u_fast(new_z, l_eff);
            (y - yn, xn, yn)
        }
        (SwapSide::No, SwapSide::Usdc) => {
            let z_clamp_lo = Z_CLAMP_LO;
            let z_clamp_hi = Z_CLAMP_HI;
            let new_z = (((y - x) + delta_in) / l_eff)
                .max(z_clamp_lo)
                .min(z_clamp_hi);
            let (xn, yn) = xy_from_u_fast(new_z, l_eff);
            (x - xn, xn, yn)
        }
        (SwapSide::Yes, SwapSide::No) => {
            let xn = x + delta_in;
            let yn = find_y_from_x(xn, l_eff)?;
            (y - yn, xn, yn)
        }
        (SwapSide::No, SwapSide::Yes) => {
            let yn = y + delta_in;
            let xn = find_x_from_y(yn, l_eff)?;
            (x - xn, xn, yn)
        }
        _ => return err!(PmAmmError::MathOverflow),
    };

    // Use LUT CDF for price — saves an expensive erf+exp call
    let z_new = (y_new - x_new) / l_eff;
    let price_new = lut::cdf_lut(z_new);

    Ok(SwapResult {
        output,
        x_new,
        y_new,
        price_new,
    })
}

// ============================================================================
// 5. suggest_l_zero — derived from paper section 7
// ============================================================================

/// Calibrate L_0 so that pool value at P=0.5 equals the budget.
/// L_0 = budget / (phi(0) * sqrt(T)). Paper section 7.
pub fn suggest_l_zero_for_budget(budget_usdc: u64, duration_secs: i64) -> Result<I80F48> {
    if budget_usdc == 0 {
        return err!(PmAmmError::InvalidBudget);
    }
    if duration_secs <= 0 {
        return err!(PmAmmError::InvalidDuration);
    }

    let budget = I80F48::from_num(budget_usdc);
    let sqrt_t = sqrt_fixed(I80F48::from_num(duration_secs))?;
    let phi_0 = INV_SQRT_2PI; // phi(0) = 1/sqrt(2*pi)

    Ok(budget / (phi_0 * sqrt_t))
}

/// Calibrate L_0 so that pool value at a non-50/50 target price equals the
/// budget. V(P) = L_eff * phi(Phi_inv(P)) per paper section 7, so
/// `L_0 = budget / (phi(Phi_inv(P)) * sqrt(T))`.
///
/// EXTENSION over the Paradigm pm-AMM paper: needed for `GroupMarket` legs
/// that boot at `10_000 / N` bps instead of 50/50.
pub fn suggest_l_zero_at_price(
    budget_usdc: u64,
    duration_secs: i64,
    target_price: I80F48,
) -> Result<I80F48> {
    if budget_usdc == 0 {
        return err!(PmAmmError::InvalidBudget);
    }
    if duration_secs <= 0 {
        return err!(PmAmmError::InvalidDuration);
    }
    if target_price < PRICE_LOWER_BOUND || target_price > PRICE_UPPER_BOUND {
        return err!(PmAmmError::InvalidPrice);
    }

    let budget = I80F48::from_num(budget_usdc);
    let sqrt_t = sqrt_fixed(I80F48::from_num(duration_secs))?;
    let u = capital_phi_inv_fixed(target_price)?;
    let phi_u = phi_fixed(u)?;

    if phi_u == ZERO {
        return err!(PmAmmError::MathOverflow);
    }
    Ok(budget / (phi_u * sqrt_t))
}

/// Calibrate L_0 so the LARGER reserve at `target_price` equals the budget.
///
/// SOLVENCY (fix #1): a prediction market pays 1 USDC per winning token, so the
/// vault must cover the *bigger* side's full token count = `max(x, y)`. The
/// paper's `V(P)` (pool value) only equals `max(x, y)` at P=0.5; for any other
/// seed it is strictly smaller, which left the winning side under-collateralized.
/// Calibrating against `max(x, y)` instead funds the worst-case redemption, so
/// `vault ≥ max(yes_supply, no_supply)` holds by construction at deposit.
/// At P=0.5 this is identical to `suggest_l_zero_for_budget` (x = y = V).
///
/// `x = L_eff·(u·P + φ(u) − u)`, `y = L_eff·(u·P + φ(u))` are linear in L_eff,
/// so `L_0 = budget / (max(c_x, c_y) · sqrt(T))` with `c_y = u·P + φ(u)`,
/// `c_x = c_y − u`. The function is linear in `budget`, so the same call also
/// yields the L_0 *increment* for a follow-up deposit of `budget` at `price`.
pub fn suggest_l_zero_for_max_reserve(
    budget_usdc: u64,
    duration_secs: i64,
    target_price: I80F48,
) -> Result<I80F48> {
    if budget_usdc == 0 {
        return err!(PmAmmError::InvalidBudget);
    }
    if duration_secs <= 0 {
        return err!(PmAmmError::InvalidDuration);
    }
    if target_price < PRICE_LOWER_BOUND || target_price > PRICE_UPPER_BOUND {
        return err!(PmAmmError::InvalidPrice);
    }

    let budget = I80F48::from_num(budget_usdc);
    let sqrt_t = sqrt_fixed(I80F48::from_num(duration_secs))?;
    let u = capital_phi_inv_fixed(target_price)?;
    let phi_u = phi_fixed(u)?;

    let c_y = u * target_price + phi_u; // coefficient of y (NO reserve)
    let c_x = c_y - u; // coefficient of x (YES reserve)
    let c_max = if c_x > c_y { c_x } else { c_y };

    if c_max <= ZERO {
        return err!(PmAmmError::MathOverflow);
    }
    Ok(budget / (c_max * sqrt_t))
}

// ============================================================================
// Tests — cross-validated against oracle/test_vectors.json (scipy)
// ============================================================================

