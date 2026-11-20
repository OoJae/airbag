//! Integer port of the pm-AMM's `lut.rs` (github.com/sparkfun-labs/pm-amm @ d5b407b,
//! anchor/programs/pm_amm/src/lut.rs, MIT): cubic Hermite interpolation of φ and Φ on
//! 2,049 points over z ∈ [−6, 6], step 0.005859375.
//!
//! Upstream evaluates in `f64`. Each line below performs the same binary64 operations in
//! the same order with [`Sf64`] (integer, round-to-nearest-even), and the same `fixed`
//! conversions, so results equal the program's bit for bit (`tests/lut.rs` compares
//! against the upstream f64 code on millions of inputs; `tests/golden.rs` against the
//! deployed bytecode). Upstream line references are given as `// upstream:` comments.

use super::lut_tables::{
    CDF_LUT_BITS, LUT_INV_STEP_BITS, LUT_N, LUT_STEP_BITS, LUT_Z_MIN_BITS, PHI_LUT_BITS,
};
use crate::fx::{fx, raw, Fx};
use crate::sf64::Sf64;

const Z_MIN: Sf64 = Sf64::from_bits(LUT_Z_MIN_BITS);
const Z_MAX: Sf64 = Z_MIN.neg(); // upstream: -LUT_Z_MIN
const STEP: Sf64 = Sf64::from_bits(LUT_STEP_BITS);
const INV_STEP: Sf64 = Sf64::from_bits(LUT_INV_STEP_BITS);

#[inline(always)]
fn tab(t: &[u64; 2049], i: usize) -> Sf64 {
    Sf64::from_bits(t[i])
}

/// Cubic Hermite lookup for φ(z), derivative φ' = −z·φ.
pub(crate) fn phi_lut(z: Fx) -> Fx {
    let z_f = Sf64::from_i80f48(raw(z)); // let z_f: f64 = z.to_num();
    let z_c = z_f.clamp(Z_MIN, Z_MAX); // z_f.clamp(LUT_Z_MIN, -LUT_Z_MIN)
    let idx_f = z_c.sub(Z_MIN).mul(INV_STEP); // (z_c - LUT_Z_MIN) * LUT_INV_STEP
    let i = idx_f.trunc_to_usize().min(LUT_N - 1); // (idx_f as usize).min(LUT_N - 1)
    let i_f = Sf64::from_u32(i as u32); // i as f64
    let t = idx_f.sub(i_f); // idx_f - i as f64

    let z0 = Z_MIN.add(i_f.mul(STEP)); // LUT_Z_MIN + i as f64 * LUT_STEP
    let z1 = z0.add(STEP); // z0 + LUT_STEP

    let f0 = tab(&PHI_LUT_BITS, i);
    let f1 = tab(&PHI_LUT_BITS, i + 1);
    let d0 = z0.neg().mul(f0).mul(STEP); // -z0 * f0 * LUT_STEP
    let d1 = z1.neg().mul(f1).mul(STEP); // -z1 * f1 * LUT_STEP

    fx(hermite(f0, f1, d0, d1, t).max0().to_i80f48()) // I80F48::from_num(hermite(..).max(0.0))
}

/// Cubic Hermite lookup for Φ(z), derivative Φ' = φ.
pub(crate) fn cdf_lut(z: Fx) -> Fx {
    let z_f = Sf64::from_i80f48(raw(z)); // let z_f: f64 = z.to_num();
    if z_f.le(Z_MIN) {
        return Fx::ZERO; // if z_f <= LUT_Z_MIN
    }
    if z_f.ge(Z_MAX) {
        return Fx::ONE; // if z_f >= -LUT_Z_MIN
    }
    let idx_f = z_f.sub(Z_MIN).mul(INV_STEP); // (z_f - LUT_Z_MIN) * LUT_INV_STEP
    let i = idx_f.trunc_to_usize().min(LUT_N - 1);
    let t = idx_f.sub(Sf64::from_u32(i as u32));

    let f0 = tab(&CDF_LUT_BITS, i);
    let f1 = tab(&CDF_LUT_BITS, i + 1);
    let d0 = tab(&PHI_LUT_BITS, i).mul(STEP); // PHI_LUT[i] * LUT_STEP
    let d1 = tab(&PHI_LUT_BITS, i + 1).mul(STEP);

    fx(hermite(f0, f1, d0, d1, t).to_i80f48()) // I80F48::from_num(hermite(..))
}

/// Cubic Hermite basis: `h00·f0 + h10·d0 + h01·f1 + h11·d1`, evaluated left to right.
#[inline(always)]
fn hermite(f0: Sf64, f1: Sf64, d0: Sf64, d1: Sf64, t: Sf64) -> Sf64 {
    let t2 = t.mul(t); // t * t
    let t3 = t2.mul(t); // t2 * t
    // (2.0 * t3 - 3.0 * t2 + 1.0) * f0
    let a = Sf64::TWO
        .mul(t3)
        .sub(Sf64::THREE.mul(t2))
        .add(Sf64::ONE)
        .mul(f0);
    // (t3 - 2.0 * t2 + t) * d0
    let b = t3.sub(Sf64::TWO.mul(t2)).add(t).mul(d0);
    // (-2.0 * t3 + 3.0 * t2) * f1
    let c = Sf64::NEG_TWO.mul(t3).add(Sf64::THREE.mul(t2)).mul(f1);
    // (t3 - t2) * d1
    let d = t3.sub(t2).mul(d1);
    a.add(b).add(c).add(d)
}
