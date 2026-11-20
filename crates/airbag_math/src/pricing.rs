//! Digital and touch pricing under driftless GBM (PLAN.md "Airbag spec"; champion.md §4.2).
//!
//! Notation: spot `S`, barrier `B` (down) or `H` (up), annualised volatility `σ`, time to
//! expiry `τ` (seconds), total volatility `v = σ·√(τ / year)` with a 365-day year
//! ([`SECONDS_PER_YEAR`]), and
//!
//! ```text
//! d1 = (ln(S/K) + v²/2) / v,   d2 = d1 − v.
//! ```
//!
//! * close-below digital  `D_B = P(S_T ≤ B) = Φ(−d2) = Φ(ln(B/S)/v + v/2)` (this is D*);
//! * close-above digital  `D_H = P(S_T ≥ H) = Φ(d2)`;
//! * down touch (B < S)   `P_touch = Φ(−d2) + (S/B)·Φ(−d1) = 2·D_B − Put(B)/B`;
//! * up touch (H > S)     `P_touch = Φ(d2) + (S/H)·Φ(d1)  = 2·D_H + Call(H)/H`;
//! * at the moment of a touch (`S = B`), `D_B = Φ(v/2) ≥ ½`.
//!
//! The 365-day convention reproduces champion.md's checked values (SOL, σ = 70 %:
//! 24 h −8 % → 2.38 %, 7 d −15 % → 10.15 %, 1 h −0.6 % → 42.2 %; `tests/props.rs`).
//! Everything is computed in I32F96 and rounded once to I80F48.

use crate::elem::ln_bits_96;
use crate::error::MathError;
use crate::fx::{fx, narrow, raw, widen, widen_int, Fx, Fx96};
use crate::normal::cdf_96;
use fixed::types::I80F48;

/// Seconds per year used to annualise volatility (365 days; crypto trades every day).
pub const SECONDS_PER_YEAR: i64 = 31_536_000;

const HALF: Fx96 = Fx96::lit("0.5");
/// |d| is saturated here (Φ is exactly 0 or 1 far beyond).
const D_SAT: Fx96 = Fx96::lit("1000000");
/// Largest accepted total volatility `v = σ√τ` (keeps `v²` inside I32F96; real values
/// are below 10).
const V_MAX: Fx96 = Fx96::lit("10000");

/// `v = σ·√(τ/year)` in I32F96. `τ` must be in [0, 2^31) seconds.
pub(crate) fn total_vol_96(sigma: Fx, tau_secs: i64) -> Result<Fx96, MathError> {
    if sigma < Fx::ZERO || tau_secs < 0 {
        return Err(MathError::InvalidInput);
    }
    let s = widen(sigma).ok_or(MathError::Overflow)?;
    let t = widen_int(tau_secs).ok_or(MathError::Overflow)?
        / widen_int(SECONDS_PER_YEAR).ok_or(MathError::Overflow)?;
    let v = s.checked_mul(t.sqrt()).ok_or(MathError::Overflow)?;
    if v > V_MAX {
        return Err(MathError::InvalidInput);
    }
    Ok(v)
}

/// Total volatility `v = σ·√(τ / 31,536,000 s)`.
///
/// Errors: [`MathError::InvalidInput`] for negative σ or τ or `v > 10⁴`;
/// [`MathError::Overflow`] for σ ≥ 2^31 or τ ≥ 2^31 s.
pub fn total_vol(sigma_annual: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    total_vol_96(fx(sigma_annual), tau_secs).map(|v| raw(narrow(v)))
}

/// `(ln(S/K), S/K)` in I32F96. When both prices are below 2^31 the ratio is formed
/// exactly to 2⁻⁹⁶ and a single logarithm is taken (one `ln` saved); otherwise
/// `ln S − ln K`. The ratio is `None` when it does not fit I32F96.
fn moneyness_96(s: Fx, k: Fx) -> Result<(Fx96, Option<Fx96>), MathError> {
    if s <= Fx::ZERO || k <= Fx::ZERO {
        return Err(MathError::Domain);
    }
    if let (Some(a), Some(b)) = (widen(s), widen(k)) {
        if let Some(r) = a.checked_div(b) {
            if r > Fx96::ZERO {
                return Ok((ln_bits_96(r.to_bits(), 96), Some(r)));
            }
        }
    }
    let lnr = ln_bits_96(s.to_bits(), 48) - ln_bits_96(k.to_bits(), 48);
    let r = s.checked_div(k).and_then(widen);
    Ok((lnr, r))
}

fn log_ratio_96(s: Fx, k: Fx) -> Result<Fx96, MathError> {
    moneyness_96(s, k).map(|(l, _)| l)
}

fn div_sat(n: Fx96, v: Fx96) -> Fx96 {
    match n.checked_div(v) {
        // a range test, not `d.abs()`: `abs` of I32F96::MIN overflows
        Some(d) if d >= -D_SAT && d <= D_SAT => d,
        _ => {
            if n.is_negative() {
                -D_SAT
            } else {
                D_SAT
            }
        }
    }
}

/// `(d1, d2)` in I32F96 from `ln(S/K)` and `v > 0`, saturated at ±10⁶.
pub(crate) fn d1_d2_96(lnr: Fx96, v: Fx96) -> (Fx96, Fx96) {
    let d1 = div_sat(lnr + v * v * HALF, v);
    (d1, d1 - v)
}

/// Black–Scholes `d1`, `d2` with zero rates: `d1 = (ln(S/K) + v²/2)/v`, `d2 = d1 − v`.
///
/// Errors: [`MathError::Domain`] for non-positive prices; [`MathError::InvalidInput`]
/// for `v ≤ 0` or `v > 10⁴`. Saturates at |d| = 10⁶.
pub fn d1_d2(s: I80F48, k: I80F48, v: I80F48) -> Result<(I80F48, I80F48), MathError> {
    let vw = positive_vol(v)?;
    let (d1, d2) = d1_d2_96(log_ratio_96(fx(s), fx(k))?, vw);
    Ok((raw(narrow(d1)), raw(narrow(d2))))
}

fn positive_vol(v: I80F48) -> Result<Fx96, MathError> {
    if v <= I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    nonneg_vol(v)
}

fn nonneg_vol(v: I80F48) -> Result<Fx96, MathError> {
    if v < I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    let w = widen(fx(v)).ok_or(MathError::InvalidInput)?;
    if w > V_MAX {
        return Err(MathError::InvalidInput);
    }
    Ok(w)
}

fn clamp01(x: Fx96) -> Fx96 {
    if x < Fx96::ZERO {
        Fx96::ZERO
    } else if x > Fx96::ONE {
        Fx96::ONE
    } else {
        x
    }
}

// --- inner functions on I32F96 total vol (one final rounding) ---

fn digital_below_96(s: Fx, b: Fx, vw: Fx96, cdf: Cdf) -> Result<Fx96, MathError> {
    let lnr = log_ratio_96(s, b)?;
    if vw == Fx96::ZERO {
        return Ok(if s <= b { Fx96::ONE } else { Fx96::ZERO });
    }
    let (_, d2) = d1_d2_96(lnr, vw);
    Ok(cdf.eval(-d2))
}

fn digital_above_96(s: Fx, h: Fx, vw: Fx96, cdf: Cdf) -> Result<Fx96, MathError> {
    let lnr = log_ratio_96(s, h)?;
    if vw == Fx96::ZERO {
        return Ok(if s >= h { Fx96::ONE } else { Fx96::ZERO });
    }
    let (_, d2) = d1_d2_96(lnr, vw);
    Ok(cdf.eval(d2))
}

/// Φ implementation used by the touch/digital formulas.
#[derive(Clone, Copy)]
enum Cdf {
    /// Hart 5666 in I32F96 (≤ 1 ulp).
    Exact,
    /// The pm-AMM's cubic-Hermite LUT (bit-exact with the program).
    Lut,
}

impl Cdf {
    fn eval(self, z: Fx96) -> Fx96 {
        match self {
            Cdf::Exact => cdf_96(z),
            Cdf::Lut => {
                // the LUT is exactly 0 below −6 and 1 above 6
                let zi = if z > Fx96::from_num(7) {
                    Fx::from_num(7)
                } else if z < Fx96::from_num(-7) {
                    Fx::from_num(-7)
                } else {
                    narrow(z)
                };
                widen(crate::pm_amm::lut::cdf_lut(zi)).unwrap_or(Fx96::ONE)
            }
        }
    }
}

fn touch_down_96(s: Fx, b: Fx, vw: Fx96, cdf: Cdf) -> Result<Fx96, MathError> {
    let (lnr, r) = moneyness_96(s, b)?;
    if s <= b {
        return Ok(Fx96::ONE);
    }
    if vw == Fx96::ZERO {
        return Ok(Fx96::ZERO);
    }
    let (d1, d2) = d1_d2_96(lnr, vw);
    let r = r.ok_or(MathError::Overflow)?;
    let t = r
        .checked_mul(cdf.eval(-d1))
        .and_then(|x| x.checked_add(cdf.eval(-d2)))
        .ok_or(MathError::Overflow)?;
    Ok(clamp01(t))
}

fn touch_up_96(s: Fx, h: Fx, vw: Fx96, cdf: Cdf) -> Result<Fx96, MathError> {
    let (lnr, r) = moneyness_96(s, h)?;
    if s >= h {
        return Ok(Fx96::ONE);
    }
    if vw == Fx96::ZERO {
        return Ok(Fx96::ZERO);
    }
    let (d1, d2) = d1_d2_96(lnr, vw);
    let r = r.ok_or(MathError::Overflow)?;
    let t = r
        .checked_mul(cdf.eval(d1))
        .and_then(|x| x.checked_add(cdf.eval(d2)))
        .ok_or(MathError::Overflow)?;
    Ok(clamp01(t))
}

fn out(x: Result<Fx96, MathError>) -> Result<I80F48, MathError> {
    x.map(|v| raw(narrow(v)))
}

/// Close-below digital `D* = P(S_T ≤ B) = Φ(ln(B/S)/v + v/2)` for total vol `v ≥ 0`.
/// With `v = 0` the terminal price is `S` and the result is `1{S ≤ B}` (a price equal
/// to `B` counts as "≤ B", as in the rung settlement rule).
pub fn digital_below_v(s: I80F48, b: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    out(digital_below_96(fx(s), fx(b), nonneg_vol(v)?, Cdf::Exact))
}

/// Close-above digital `P(S_T ≥ H) = Φ(d2)` for total vol `v ≥ 0` (`1{S ≥ H}` at `v = 0`).
pub fn digital_above_v(s: I80F48, h: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    out(digital_above_96(fx(s), fx(h), nonneg_vol(v)?, Cdf::Exact))
}

/// D*(S, B, σ_eff, τ): the close-below digital the rung "S_T ≤ B" should trade at.
pub fn digital_below(s: I80F48, b: I80F48, sigma_eff: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(digital_below_96(fx(s), fx(b), total_vol_96(fx(sigma_eff), tau_secs)?, Cdf::Exact))
}

/// The mirror rung "S_T ≥ H": `P(S_T ≥ H)`.
pub fn digital_above(s: I80F48, h: I80F48, sigma_eff: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(digital_above_96(fx(s), fx(h), total_vol_96(fx(sigma_eff), tau_secs)?, Cdf::Exact))
}

/// Down-touch probability `Φ(−d2) + (S/B)·Φ(−d1)` for total vol `v` (1 if `S ≤ B`;
/// 0 if `v = 0` and `S > B`), clamped to [0, 1].
pub fn touch_down_v(s: I80F48, b: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    out(touch_down_96(fx(s), fx(b), nonneg_vol(v)?, Cdf::Exact))
}

/// Up-touch probability `Φ(d2) + (S/H)·Φ(d1)` for total vol `v` (1 if `S ≥ H`;
/// 0 if `v = 0` and `S < H`), clamped to [0, 1].
pub fn touch_up_v(s: I80F48, h: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    out(touch_up_96(fx(s), fx(h), nonneg_vol(v)?, Cdf::Exact))
}

/// Down-touch probability from σ (annualised) and τ (seconds).
pub fn touch_down(s: I80F48, b: I80F48, sigma: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(touch_down_96(fx(s), fx(b), total_vol_96(fx(sigma), tau_secs)?, Cdf::Exact))
}

/// Up-touch probability from σ (annualised) and τ (seconds).
pub fn touch_up(s: I80F48, h: I80F48, sigma: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(touch_up_96(fx(s), fx(h), total_vol_96(fx(sigma), tau_secs)?, Cdf::Exact))
}

/// `Put(K)/K = Φ(−d2) − (S/K)·Φ(−d1)` (undiscounted, zero rates), clamped at 0.
pub fn put_over_strike_v(s: I80F48, k: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    let vw = positive_vol(v)?;
    let (lnr, r) = moneyness_96(fx(s), fx(k))?;
    let (d1, d2) = d1_d2_96(lnr, vw);
    let r = r.ok_or(MathError::Overflow)?;
    let t = cdf_96(-d2) - r.checked_mul(cdf_96(-d1)).ok_or(MathError::Overflow)?;
    out(Ok(clamp01(t)))
}

/// `Call(K)/K = (S/K)·Φ(d1) − Φ(d2)`, clamped below at 0.
pub fn call_over_strike_v(s: I80F48, k: I80F48, v: I80F48) -> Result<I80F48, MathError> {
    let vw = positive_vol(v)?;
    let (lnr, r) = moneyness_96(fx(s), fx(k))?;
    let (d1, d2) = d1_d2_96(lnr, vw);
    let r = r.ok_or(MathError::Overflow)?;
    let t = r.checked_mul(cdf_96(d1)).ok_or(MathError::Overflow)? - cdf_96(d2);
    out(Ok(if t < Fx96::ZERO { Fx96::ZERO } else { t }))
}

/// `D_B` at the moment of a touch (`S = B`): `Φ(v/2)`, always ≥ ½.
pub fn digital_at_touch_v(v: I80F48) -> Result<I80F48, MathError> {
    let vw = nonneg_vol(v)?;
    out(Ok(cdf_96(vw * HALF)))
}

// --- cheaper on-chain variants: the pm-AMM's LUT Φ instead of Hart 5666 ---

/// [`digital_below`] with the pm-AMM's LUT Φ (`pm_amm::cdf_lut`) instead of Hart 5666:
/// roughly half the compute (README, "CU notes"). Absolute error ≤ 2·10⁻¹¹ while
/// |d2| < 6; beyond, the LUT is clamped to exactly 0 or 1, so the error is at most
/// Φ(−6) ≈ 9.9·10⁻¹⁰ (`tests/props.rs`). Meant for on-chain bands and breakers.
pub fn digital_below_lut(s: I80F48, b: I80F48, sigma_eff: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(digital_below_96(fx(s), fx(b), total_vol_96(fx(sigma_eff), tau_secs)?, Cdf::Lut))
}

/// [`digital_above`] with the pm-AMM's LUT Φ.
pub fn digital_above_lut(s: I80F48, h: I80F48, sigma_eff: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(digital_above_96(fx(s), fx(h), total_vol_96(fx(sigma_eff), tau_secs)?, Cdf::Lut))
}

/// [`touch_down`] with the pm-AMM's LUT Φ.
pub fn touch_down_lut(s: I80F48, b: I80F48, sigma: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(touch_down_96(fx(s), fx(b), total_vol_96(fx(sigma), tau_secs)?, Cdf::Lut))
}

/// [`touch_up`] with the pm-AMM's LUT Φ.
pub fn touch_up_lut(s: I80F48, h: I80F48, sigma: I80F48, tau_secs: i64) -> Result<I80F48, MathError> {
    out(touch_up_96(fx(s), fx(h), total_vol_96(fx(sigma), tau_secs)?, Cdf::Lut))
}

/// "Market odds" shown on the ticket: `min(1, 2·m·p_pool)` (champion.md §4.2), where
/// `p_pool` is the rung's pool price and `m ≥ 1` the empirical path multiplier.
pub fn market_touch_odds(p_pool: I80F48, m: I80F48) -> Result<I80F48, MathError> {
    if p_pool < I80F48::ZERO || p_pool > I80F48::ONE || m < I80F48::ONE {
        return Err(MathError::InvalidInput);
    }
    // through `Fx` so the `opcount` build counts the two multiplies (bit-identical: `Fx`
    // is `I80F48` without that feature)
    let two_m_p = raw((fx(m) * fx(p_pool)).checked_mul(Fx::from_num(2)).ok_or(MathError::Overflow)?);
    Ok(if two_m_p > I80F48::ONE { I80F48::ONE } else { two_m_p })
}
