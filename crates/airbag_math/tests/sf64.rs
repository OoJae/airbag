//! `Sf64` (integer binary64) against the host's IEEE-754 hardware, and the two `fixed`
//! conversions against the `fixed` crate itself.

mod common;

use airbag_math::sf64::Sf64;
use airbag_math::I80F48;
use common::Rng;
use proptest::prelude::*;

fn same(a: Sf64, b: f64) -> bool {
    if b.is_nan() {
        a.is_nan()
    } else {
        a.to_bits() == b.to_bits()
    }
}

/// Operand generators: raw bits, values near each other (cancellation), LUT-like
/// values, and boundary cases (subnormal, overflow, ties).
fn operands(r: &mut Rng, kind: u64) -> (f64, f64) {
    match kind % 5 {
        0 => (f64::from_bits(r.next_u64()), f64::from_bits(r.next_u64())),
        1 => {
            let a = f64::from_bits(r.next_u64() & 0x7fff_ffff_ffff_ffff);
            let k = (r.next_u64() % 70) as i32 - 35;
            let b = a * (1.0 + (r.uniform() - 0.5) * 2f64.powi(k));
            (a, if r.next_u64() & 1 == 0 { -b } else { b })
        }
        2 => ((r.uniform() - 0.5) * 24.0, r.uniform() * 1e-6),
        3 => {
            // around the subnormal range and the top of the range
            let e = if r.next_u64() & 1 == 0 { 0u64 } else { 2045 + (r.next_u64() % 2) };
            let a = f64::from_bits((e << 52) | (r.next_u64() & 0x000f_ffff_ffff_ffff));
            let b = f64::from_bits(((r.next_u64() % 4) << 52) | (r.next_u64() & 0x000f_ffff_ffff_ffff));
            (a, if r.next_u64() & 1 == 0 { b } else { -b })
        }
        _ => {
            // exact halfway cases for addition: b is a power of two below a's ulp
            let a = 1.0 + (r.next_u64() >> 12) as f64 * f64::EPSILON;
            let b = f64::EPSILON / 2.0 * if r.next_u64() & 1 == 0 { 1.0 } else { 3.0 };
            (a, b)
        }
    }
}

#[test]
fn add_sub_mul_match_hardware_on_4_million_operand_pairs() {
    let mut r = Rng::new(0x5f64);
    let mut bad = Vec::new();
    for i in 0..4_000_000u64 {
        let (a, b) = operands(&mut r, i);
        let (sa, sb) = (Sf64::from_bits(a.to_bits()), Sf64::from_bits(b.to_bits()));
        if !same(sa.add(sb), a + b) {
            bad.push(format!("add {a:e} {b:e}"));
        }
        if !same(sa.sub(sb), a - b) {
            bad.push(format!("sub {a:e} {b:e}"));
        }
        if !same(sa.mul(sb), a * b) {
            bad.push(format!("mul {a:e} {b:e}"));
        }
        if bad.len() > 20 {
            break;
        }
    }
    assert!(bad.is_empty(), "{}", bad.join("\n"));
}

#[test]
fn comparisons_clamp_max0_trunc_match_std() {
    let mut r = Rng::new(7);
    let lo = Sf64::from_bits((-6.0f64).to_bits());
    let hi = Sf64::from_bits(6.0f64.to_bits());
    for i in 0..1_000_000u64 {
        let (a, b) = operands(&mut r, i);
        let (sa, sb) = (Sf64::from_bits(a.to_bits()), Sf64::from_bits(b.to_bits()));
        assert_eq!(sa.lt(sb), a < b);
        assert_eq!(sa.le(sb), a <= b);
        assert_eq!(sa.gt(sb), a > b);
        assert_eq!(sa.ge(sb), a >= b);
        if !a.is_nan() {
            assert!(same(sa.clamp(lo, hi), a.clamp(-6.0, 6.0)));
            let m = a.max(0.0);
            // the sign of a zero result is unspecified for f64::max; both convert to 0
            if m != 0.0 {
                assert!(same(sa.max0(), m), "max0 {a:e}");
            } else {
                assert_eq!(sa.max0().to_bits() & 0x7fff_ffff_ffff_ffff, 0);
            }
        }
        let t = (r.uniform() * 5000.0 - 100.0) * if i % 7 == 0 { 1e15 } else { 1.0 };
        assert_eq!(Sf64::from_bits(t.to_bits()).trunc_to_usize(), t as usize, "{t}");
        assert_eq!(Sf64::from_bits(a.to_bits()).trunc_to_usize(), a as usize, "{a:e}");
    }
    for n in [0u32, 1, 2, 3, 2047, 2048, 65_535, u32::MAX] {
        assert_eq!(Sf64::from_u32(n).to_bits(), (n as f64).to_bits());
    }
}

#[test]
fn fixed_conversions_match_the_fixed_crate() {
    let mut r = Rng::new(48);
    for i in 0..2_000_000u64 {
        // I80F48 -> f64: random bit patterns of every magnitude
        let sh = (r.next_u64() % 128) as u32;
        let bits = ((r.next_u64() as u128) << 64 | r.next_u64() as u128) as i128 >> sh;
        let x = I80F48::from_bits(bits);
        assert_eq!(Sf64::from_i80f48(x).to_bits(), x.to_num::<f64>().to_bits(), "{bits}");
        // f64 -> I80F48 for finite values that fit
        let v = match i % 3 {
            0 => (r.uniform() - 0.5) * 2f64.powi((r.next_u64() % 150) as i32 - 70),
            1 => r.uniform(),
            _ => f64::from_bits(r.next_u64()),
        };
        if v.is_finite() && v.abs() < 2f64.powi(78) {
            assert_eq!(Sf64::from_bits(v.to_bits()).to_i80f48(), I80F48::from_num(v), "{v:e}");
        }
    }
    // ties at the 2^-48 position round to even, like `fixed`
    for k in 0..1000i64 {
        let v = (k as f64 + 0.5) * 2f64.powi(-48);
        assert_eq!(Sf64::from_bits(v.to_bits()).to_i80f48(), I80F48::from_num(v));
        assert_eq!(Sf64::from_bits((-v).to_bits()).to_i80f48(), I80F48::from_num(-v));
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20_000))]
    #[test]
    fn prop_ops_match_hardware(a in any::<f64>(), b in any::<f64>()) {
        let (sa, sb) = (Sf64::from_bits(a.to_bits()), Sf64::from_bits(b.to_bits()));
        prop_assert!(same(sa.add(sb), a + b));
        prop_assert!(same(sa.sub(sb), a - b));
        prop_assert!(same(sa.mul(sb), a * b));
    }
}
