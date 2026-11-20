//! Volatility helpers for the on-chain anchor and breakers (PLAN.md: "an EWMA volatility
//! sampler that anyone can crank"; breaker "|5-min return| > 4σ").
//!
//! The update is a continuous-time EWMA of annualised squared log returns, robust to
//! irregular sampling:
//!
//! ```text
//! r = ln(S_now/S_prev),  sample = r²·year/Δt,  α = 1 − 2^(−Δt/h),
//! var' = var + α·(sample − var)
//! ```
//!
//! with half-life `h` seconds. This is a proposed convention for the rungs program, not
//! something the plan fixes; the sampler crank and the table owner choose `h`.
//!
//! Sampling must be deterministic. For `Δt ≪ h` the update is
//! `var + (ln2/h)·(r²·year − var·Δt)`, so over contiguous intervals it tracks realised
//! quadratic variation, and a cranker who only chooses *when* to sample (a stopping time)
//! cannot bias it (Wald: `E[r²] = σ²·E[Δt]`). A cranker who chooses *which* recent print
//! to post (hindsight over a freshness window) can: picking, every 90 s, the print of
//! the last 30 s that lowers the variance most drives σ̂ to about 0.72·σ
//! (`tests/review2.rs` R13; REVIEW.md P6). Bind each sample to one print, e.g. with the
//! checkpoint crossing rule `prev_publish_time < t_k ≤ publish_time` on a fixed grid of `t_k`.

use crate::elem::{exp_neg_96, ln_bits_96, LN2_96};
use crate::error::MathError;
use crate::fx::{fx, narrow, raw, widen, widen_int, Fx96};
use crate::pricing::SECONDS_PER_YEAR;
use fixed::types::I80F48;

fn log_return_96(s_prev: I80F48, s_now: I80F48) -> Result<Fx96, MathError> {
    if s_prev <= I80F48::ZERO || s_now <= I80F48::ZERO {
        return Err(MathError::Domain);
    }
    Ok(ln_bits_96(s_now.to_bits(), 48) - ln_bits_96(s_prev.to_bits(), 48))
}

/// One EWMA step of annualised variance (see the module docs).
///
/// Errors: [`MathError::Domain`] for non-positive prices; [`MathError::InvalidInput`]
/// for `dt ≤ 0`, `half_life ≤ 0` or a negative variance; [`MathError::Overflow`] if the
/// annualised sample exceeds 2^31.
pub fn ewma_variance_update(
    var_prev: I80F48,
    s_prev: I80F48,
    s_now: I80F48,
    dt_secs: i64,
    half_life_secs: i64,
) -> Result<I80F48, MathError> {
    if dt_secs <= 0 || half_life_secs <= 0 || var_prev < I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    let ov = MathError::Overflow;
    let r = log_return_96(s_prev, s_now)?;
    let dt = widen_int(dt_secs).ok_or(ov)?;
    let year = widen_int(SECONDS_PER_YEAR).ok_or(ov)?;
    let sample = (r * r).checked_mul(year).ok_or(ov)?.checked_div(dt).ok_or(ov)?;
    let h = widen_int(half_life_secs).ok_or(ov)?;
    let arg = (LN2_96 * dt).checked_div(h).ok_or(ov)?;
    let alpha = Fx96::ONE - exp_neg_96(-arg);
    let v = widen(fx(var_prev)).ok_or(ov)?;
    let out = v + alpha * (sample - v);
    Ok(raw(narrow(if out < Fx96::ZERO { Fx96::ZERO } else { out })))
}

/// Size of a move in standard deviations: `|ln(S_now/S_prev)| / (σ·√(Δt/year))`
/// (for the "|5-min return| > 4σ" breaker).
pub fn log_return_sigmas(s_prev: I80F48, s_now: I80F48, dt_secs: i64, sigma_annual: I80F48) -> Result<I80F48, MathError> {
    if dt_secs <= 0 || sigma_annual <= I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    let ov = MathError::Overflow;
    let r = log_return_96(s_prev, s_now)?.abs();
    let t = widen_int(dt_secs).ok_or(ov)? / widen_int(SECONDS_PER_YEAR).ok_or(ov)?;
    let sd = widen(fx(sigma_annual)).ok_or(ov)?.checked_mul(t.sqrt()).ok_or(ov)?;
    let z = r.checked_div(sd).ok_or(ov)?;
    Ok(raw(narrow(z)))
}

/// Annualised volatility from a variance and a smile multiplier: `σ_eff = √var · s`.
pub fn sigma_eff(var: I80F48, smile_mult: I80F48) -> Result<I80F48, MathError> {
    if var < I80F48::ZERO || smile_mult < I80F48::ZERO {
        return Err(MathError::InvalidInput);
    }
    fx(var).sqrt().checked_mul(fx(smile_mult)).map(raw).ok_or(MathError::Overflow)
}
