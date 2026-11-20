//! Standard normal density φ, distribution Φ and quantile Φ⁻¹ on I80F48.
//!
//! All three evaluate in I32F96 (96 fractional bits) and round once, to nearest, at the
//! end. The I80F48 output (resolution 2⁻⁴⁸ ≈ 3.55·10⁻¹⁵) is therefore the accuracy
//! limit, not the algorithms:
//!
//! * `norm_pdf`: `exp(−z²/2)/√(2π)`, with `z²` exact. Error ≤ 0.5 ulp + 10⁻¹⁸.
//! * `norm_cdf`: Hart (1968) algorithm 5666 as given by G. West, "Better approximations
//!   to cumulative normal functions", Wilmott Magazine (2005): a degree-6/7 rational
//!   function times `exp(−z²/2)` for |z| < 7.071, a 5-term continued fraction beyond.
//!   Measured against scipy's `ndtr` in double precision: absolute error ≤ 2.2·10⁻¹⁶ on
//!   [−9, 9]. Coefficients cross-checked against vega/vega@bd7261a
//!   (`packages/vega-statistics/src/normal.js`, which cites West). Exactly symmetric:
//!   `norm_cdf(−z) = 1 − norm_cdf(z)` bit for bit.
//! * `norm_inv_cdf`: Wichura (1988), Algorithm AS 241 (PPND16), rational functions
//!   accurate to about 1 part in 10¹⁶; coefficients cross-checked against R's
//!   `src/nmath/qnorm.c` (wch/r-source@8119650). Defined for every I80F48 `p` in
//!   (0, 1), i.e. down to 2⁻⁴⁸ (|z| ≤ 7.77).
//!
//! The pm-AMM's own (less accurate) Φ, Φ⁻¹ and φ are in [`crate::pm_amm`]; use those
//! only to reproduce the program.

use crate::elem::{exp_neg_96, ln_bits_96};
use crate::error::MathError;
use crate::fx::{fx, narrow, raw, widen, Fx, Fx96};
use fixed::types::I80F48;

/// 1/√(2π) (60 digits, `decimal`).
pub(crate) const INV_SQRT_2PI_96: Fx96 =
    Fx96::lit("0.398942280401432677939946059934381868475858631164934657665925");

const HALF_96: Fx96 = Fx96::lit("0.5");
const NINE: Fx96 = Fx96::lit("9");

/// Hart 5666 split point and continued-fraction constants, as published by West.
const HART_SPLIT: Fx96 = Fx96::lit("7.07106781186547");
const HART_CUTOFF: Fx96 = Fx96::lit("37");
const HART_CF_065: Fx96 = Fx96::lit("0.65");
const HART_SQRT_2PI: Fx96 = Fx96::lit("2.506628274631");
/// Numerator, highest degree first.
const HART_P: [Fx96; 7] = [
    Fx96::lit("0.0352624965998911"),
    Fx96::lit("0.700383064443688"),
    Fx96::lit("6.37396220353165"),
    Fx96::lit("33.912866078383"),
    Fx96::lit("112.079291497871"),
    Fx96::lit("221.213596169931"),
    Fx96::lit("220.206867912376"),
];
/// Denominator, highest degree first.
const HART_Q: [Fx96; 8] = [
    Fx96::lit("0.0883883476483184"),
    Fx96::lit("1.75566716318264"),
    Fx96::lit("16.064177579207"),
    Fx96::lit("86.7807322029461"),
    Fx96::lit("296.564248779674"),
    Fx96::lit("637.333633378831"),
    Fx96::lit("793.826512519948"),
    Fx96::lit("440.413735824752"),
];

// AS 241 (PPND16). Coefficients lowest degree first, as in Wichura's paper.
const AS241_SPLIT1: Fx96 = Fx96::lit("0.425");
const AS241_CONST1: Fx96 = Fx96::lit("0.180625");
const AS241_SPLIT2: Fx96 = Fx96::lit("5");
const AS241_CONST2: Fx96 = Fx96::lit("1.6");
const AS241_A: [Fx96; 8] = [
    Fx96::lit("3.3871328727963666080"),
    Fx96::lit("133.14166789178437745"),
    Fx96::lit("1971.5909503065514427"),
    Fx96::lit("13731.693765509461125"),
    Fx96::lit("45921.953931549871457"),
    Fx96::lit("67265.770927008700853"),
    Fx96::lit("33430.575583588128105"),
    Fx96::lit("2509.0809287301226727"),
];
const AS241_B: [Fx96; 8] = [
    Fx96::lit("1"),
    Fx96::lit("42.313330701600911252"),
    Fx96::lit("687.18700749205790830"),
    Fx96::lit("5394.1960214247511077"),
    Fx96::lit("21213.794301586595867"),
    Fx96::lit("39307.895800092710610"),
    Fx96::lit("28729.085735721942674"),
    Fx96::lit("5226.4952788528544610"),
];
const AS241_C: [Fx96; 8] = [
    Fx96::lit("1.42343711074968357734"),
    Fx96::lit("4.63033784615654529590"),
    Fx96::lit("5.76949722146069140550"),
    Fx96::lit("3.64784832476320460504"),
    Fx96::lit("1.27045825245236838258"),
    Fx96::lit("0.241780725177450611770"),
    Fx96::lit("0.0227238449892691845833"),
    Fx96::lit("0.000774545014278341407640"),
];
const AS241_D: [Fx96; 8] = [
    Fx96::lit("1"),
    Fx96::lit("2.05319162663775882187"),
    Fx96::lit("1.67638483018380384940"),
    Fx96::lit("0.689767334985100004550"),
    Fx96::lit("0.148103976427480074590"),
    Fx96::lit("0.0151986665636164571966"),
    Fx96::lit("0.000547593808499534494600"),
    Fx96::lit("0.00000000105075007164441684324"),
];
const AS241_E: [Fx96; 8] = [
    Fx96::lit("6.65790464350110377720"),
    Fx96::lit("5.46378491116411436990"),
    Fx96::lit("1.78482653991729133580"),
    Fx96::lit("0.296560571828504891230"),
    Fx96::lit("0.0265321895265761230930"),
    Fx96::lit("0.00124266094738807843860"),
    Fx96::lit("0.0000271155556874348757815"),
    Fx96::lit("0.000000201033439929228813265"),
];
const AS241_F: [Fx96; 8] = [
    Fx96::lit("1"),
    Fx96::lit("0.599832206555887937690"),
    Fx96::lit("0.136929880922735805310"),
    Fx96::lit("0.0148753612908506148525"),
    Fx96::lit("0.000786869131145613259100"),
    Fx96::lit("0.0000184631831751005468180"),
    Fx96::lit("0.000000142151175831644588870"),
    Fx96::lit("0.00000000000000204426310338993978564"),
];

/// Horner evaluation, coefficients highest degree first.
#[inline]
fn horner_hi_first(c: &[Fx96], x: Fx96) -> Fx96 {
    let mut acc = c[0];
    let mut i = 1;
    while i < c.len() {
        acc = acc * x + c[i];
        i += 1;
    }
    acc
}

/// Horner evaluation, coefficients lowest degree first.
#[inline]
fn horner_lo_first(c: &[Fx96], x: Fx96) -> Fx96 {
    let mut i = c.len() - 1;
    let mut acc = c[i];
    while i > 0 {
        i -= 1;
        acc = acc * x + c[i];
    }
    acc
}

/// φ(z) in I32F96; 0 for |z| > 9 (φ(9) ≈ 10⁻¹⁸).
pub(crate) fn pdf_96(z: Fx96) -> Fx96 {
    let za = z.abs();
    if za > NINE {
        return Fx96::ZERO;
    }
    let half_sq = za * za * HALF_96;
    INV_SQRT_2PI_96 * exp_neg_96(-half_sq)
}

/// The lower tail Φ(−|z|) in I32F96 (Hart 5666 / West 2005).
fn lower_tail_96(za: Fx96) -> Fx96 {
    if za > HART_CUTOFF {
        return Fx96::ZERO;
    }
    let e = exp_neg_96(-(za * za * HALF_96));
    if za < HART_SPLIT {
        let n = horner_hi_first(&HART_P, za);
        let d = horner_hi_first(&HART_Q, za);
        e * n / d
    } else {
        let mut b = za + HART_CF_065;
        b = za + Fx96::from_num(4) / b;
        b = za + Fx96::from_num(3) / b;
        b = za + Fx96::from_num(2) / b;
        b = za + Fx96::ONE / b;
        e / b / HART_SQRT_2PI
    }
}

/// Φ(z) in I32F96.
pub(crate) fn cdf_96(z: Fx96) -> Fx96 {
    let c = lower_tail_96(z.abs());
    if z > Fx96::ZERO {
        Fx96::ONE - c
    } else {
        c
    }
}

/// Standard normal density φ(z) = e^(−z²/2)/√(2π), rounded to the nearest I80F48.
pub fn norm_pdf(z: I80F48) -> I80F48 {
    match widen(fx(z)) {
        Some(zw) => raw(narrow(pdf_96(zw))),
        None => I80F48::ZERO,
    }
}

/// Standard normal distribution Φ(z), rounded to the nearest I80F48.
///
/// Absolute error ≤ 1 ulp (2⁻⁴⁸) on the whole line; exactly symmetric.
pub fn norm_cdf(z: I80F48) -> I80F48 {
    match widen(fx(z)) {
        Some(zw) => raw(narrow(cdf_96(zw))),
        None => {
            if z > I80F48::ZERO {
                I80F48::ONE
            } else {
                I80F48::ZERO
            }
        }
    }
}

/// Φ⁻¹(p) in I32F96 for an I80F48 `p` in (0, 1).
pub(crate) fn inv_cdf_96(p: Fx) -> Result<Fx96, MathError> {
    if p <= Fx::ZERO || p >= Fx::ONE {
        return Err(MathError::Domain);
    }
    let pw = widen(p).ok_or(MathError::Domain)?;
    let q = pw - HALF_96;
    if q.abs() <= AS241_SPLIT1 {
        let r = AS241_CONST1 - q * q;
        let num = horner_lo_first(&AS241_A, r);
        let den = horner_lo_first(&AS241_B, r);
        return Ok(q * num / den);
    }
    // min(p, 1 − p), exact in I80F48
    let tail = if q < Fx96::ZERO { p } else { Fx::ONE - p };
    let r = (-ln_bits_96(tail.to_bits(), 48)).sqrt();
    let val = if r <= AS241_SPLIT2 {
        let t = r - AS241_CONST2;
        horner_lo_first(&AS241_C, t) / horner_lo_first(&AS241_D, t)
    } else {
        let t = r - AS241_SPLIT2;
        horner_lo_first(&AS241_E, t) / horner_lo_first(&AS241_F, t)
    };
    Ok(if q < Fx96::ZERO { -val } else { val })
}

/// Standard normal quantile Φ⁻¹(p), rounded to the nearest I80F48.
///
/// Errors: [`MathError::Domain`] unless `0 < p < 1`.
pub fn norm_inv_cdf(p: I80F48) -> Result<I80F48, MathError> {
    inv_cdf_96(fx(p)).map(|v| raw(narrow(v)))
}
