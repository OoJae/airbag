//! `exp`, `ln` and `sqrt` on I80F48, computed with I32F96 (96 fractional bits) internals.
//!
//! * `exp`: range reduction `x = k·ln2 + r`, `|r| ≤ ln2/2`, degree-15 Taylor polynomial
//!   in Horner form (truncation error < 1.1·10⁻²⁰ relative), result `2^k·e^r` rounded to
//!   nearest. Error ≤ 0.5 ulp + 2⁻⁶²·eˣ.
//! * `ln`: `x = m·2^e` with `m ∈ [√2/2, √2)`, `ln m = 2·atanh((m−1)/(m+1))` by a
//!   degree-25 odd series (truncation < 2·10⁻²⁰), plus `e·ln2`. Error ≤ 0.5 ulp + 10⁻¹⁸.
//! * `sqrt`: `fixed`'s digit-by-digit square root, exact and rounded down (error < 1 ulp).
//!
//! One ulp of I80F48 is 2⁻⁴⁸ ≈ 3.55·10⁻¹⁵. Measured errors are in the README and are
//! enforced by `tests/elem_normal.rs`.

use crate::error::MathError;
use crate::fx::{fx, narrow, raw, shr_round_even, widen, Fx, Fx96};
use fixed::types::I80F48;

/// ln 2 (60 digits, `decimal` module; `lit` rounds to the nearest I32F96).
pub(crate) const LN2_96: Fx96 = Fx96::lit("0.693147180559945309417232121458176568075500134360255254120680");
/// 1/ln 2.
pub(crate) const INV_LN2_96: Fx96 = Fx96::lit("1.442695040888963407359924681001892137426645954152985934135449");
/// √2.
pub(crate) const SQRT2_96: Fx96 = Fx96::lit("1.414213562373095048801688724209698078569671875376948073176679");

const ONE_96: Fx96 = Fx96::ONE;

/// `round(2^96 / n)` as I32F96 (compile time, integers only).
const fn recip_96(n: u128) -> Fx96 {
    Fx96::from_bits((((1u128 << 96) + n / 2) / n) as i128)
}

const fn factorial(k: u32) -> u128 {
    let mut f = 1u128;
    let mut i = 2u128;
    while i <= k as u128 {
        f *= i;
        i += 1;
    }
    f
}

/// Taylor coefficients 1/k!, k = 0..=15.
const EXP_C: [Fx96; 16] = {
    let mut c = [Fx96::ZERO; 16];
    let mut k = 0;
    while k < 16 {
        c[k] = recip_96(factorial(k as u32));
        k += 1;
    }
    c
};

/// atanh series coefficients 1/(2j+1), j = 0..=12.
const ATANH_C: [Fx96; 13] = {
    let mut c = [Fx96::ZERO; 13];
    let mut j = 0;
    while j < 13 {
        c[j] = recip_96(2 * j as u128 + 1);
        j += 1;
    }
    c
};

/// Largest argument whose exponential fits I80F48 (e^54.75 < 2^79).
const EXP_MAX_ARG: I80F48 = I80F48::lit("54.75");
/// Below this, e^x is under half an ulp of I80F48 (e^-34 ≈ 1.7·10⁻¹⁵ < 2⁻⁴⁹).
const EXP_MIN_ARG: I80F48 = I80F48::lit("-34");

/// `e^x = m · 2^k` with `m ∈ [0.70, 1.42]`. Requires `|x| ≤ 1000` (callers clamp).
pub(crate) fn exp_parts(x: Fx96) -> (Fx96, i32) {
    let t = x * INV_LN2_96;
    let k = shr_round_even(t.to_bits(), 96) as i32;
    let r = x - Fx96::from_num(k) * LN2_96;
    let mut p = EXP_C[15];
    let mut i = 15;
    while i > 0 {
        i -= 1;
        p = p * r + EXP_C[i];
    }
    (p, k)
}

/// `e^x` as I32F96 for `x ≤ 0` (callers in this crate only need non-positive
/// exponents); underflows to 0 below 2⁻⁹⁶.
pub(crate) fn exp_neg_96(x: Fx96) -> Fx96 {
    debug_assert!(x <= Fx96::ZERO);
    if x < Fx96::from_num(-1000) {
        return Fx96::ZERO;
    }
    let (m, k) = exp_parts(x);
    if k >= 0 {
        // only possible for x ≥ −ln2/2: e^x ≤ 1 by assumption, so k ∈ {0}
        return Fx96::from_bits(m.to_bits() << k);
    }
    let sh = (-k) as u32;
    if sh >= 127 {
        Fx96::ZERO
    } else {
        Fx96::from_bits(m.to_bits() >> sh)
    }
}

/// `ln(x)` for `x = bits · 2^-frac > 0`, as I32F96.
pub(crate) fn ln_bits_96(bits: i128, frac: u32) -> Fx96 {
    debug_assert!(bits > 0);
    let b = bits as u128;
    let msb = 127 - b.leading_zeros();
    let mut m_bits: u128 = if msb <= 96 { b << (96 - msb) } else { b >> (msb - 96) };
    let mut e = msb as i32 - frac as i32;
    if m_bits >= SQRT2_96.to_bits() as u128 {
        m_bits >>= 1;
        e += 1;
    }
    let m = Fx96::from_bits(m_bits as i128);
    let s = (m - ONE_96) / (m + ONE_96);
    let s2 = s * s;
    let mut p = ATANH_C[12];
    let mut j = 12;
    while j > 0 {
        j -= 1;
        p = p * s2 + ATANH_C[j];
    }
    let sp = s * p;
    sp + sp + Fx96::from_num(e) * LN2_96
}

/// Scale `m · 2^k` (m an I32F96 in (0, 2)) to I80F48, rounded to nearest (ties even).
fn scale_to_i80(m: Fx96, k: i32) -> Result<Fx, MathError> {
    let mb = m.to_bits();
    let sh = 48 - k; // right shift from Q96 to Q48 including 2^k
    if sh <= 0 {
        let l = (-sh) as u32;
        if l >= mb.leading_zeros() {
            return Err(MathError::Overflow);
        }
        Ok(Fx::from_bits(mb << l))
    } else if sh >= 127 {
        Ok(Fx::ZERO)
    } else {
        Ok(Fx::from_bits(shr_round_even(mb, sh as u32)))
    }
}

/// `e^x`, rounded to the nearest I80F48.
///
/// Errors: [`MathError::Overflow`] for `x > 54.75` (the result would not fit).
/// Returns exactly 0 for `x < −34`.
pub fn exp(x: I80F48) -> Result<I80F48, MathError> {
    if x > EXP_MAX_ARG {
        return Err(MathError::Overflow);
    }
    if x < EXP_MIN_ARG {
        return Ok(I80F48::ZERO);
    }
    let xw = widen(fx(x)).ok_or(MathError::Overflow)?;
    let (m, k) = exp_parts(xw);
    scale_to_i80(m, k).map(raw)
}

/// Natural logarithm, rounded to the nearest I80F48.
///
/// Errors: [`MathError::Domain`] for `x ≤ 0`.
pub fn ln(x: I80F48) -> Result<I80F48, MathError> {
    if x <= I80F48::ZERO {
        return Err(MathError::Domain);
    }
    Ok(raw(narrow(ln_bits_96(x.to_bits(), 48))))
}

/// Square root, exact and rounded down (`fixed`'s `sqrt`).
///
/// Errors: [`MathError::Domain`] for `x < 0`.
pub fn sqrt(x: I80F48) -> Result<I80F48, MathError> {
    if x < I80F48::ZERO {
        return Err(MathError::Domain);
    }
    Ok(raw(fx(x).sqrt()))
}
