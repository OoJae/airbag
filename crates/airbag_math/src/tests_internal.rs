//! Unit tests of internal constants and helpers. Integer-only on purpose (the library
//! sources contain no floating point, tests included; see `tests/no_float.rs`).

use crate::elem::{exp_parts, ln_bits_96, INV_LN2_96, LN2_96, SQRT2_96};
use crate::fx::{narrow, shr_round_even, widen, Fx, Fx96};
use crate::normal::INV_SQRT_2PI_96;

const ONE_Q96: i128 = 1 << 96;

fn close(a: Fx96, b: Fx96, units: i128) -> bool {
    (a.to_bits() - b.to_bits()).abs() <= units
}

/// ln 2 = Σ_{k≥1} 1/(k·2^k), summed in Q96 integers.
#[test]
fn ln2_constant_matches_an_integer_series() {
    let mut s: i128 = 0;
    for k in 1..=96i128 {
        s += (ONE_Q96 >> k) / k;
    }
    // truncation of the tail < 2^-96·Σ, plus 96 floor errors
    assert!((LN2_96.to_bits() - s).abs() <= 200, "{} vs {s}", LN2_96.to_bits());
    assert!(close(LN2_96 * INV_LN2_96, Fx96::ONE, 64));
    assert!(close(SQRT2_96 * SQRT2_96, Fx96::from_num(2), 64));
}

/// π by Machin's formula in Q96 integers; then 1/√(2π) squared times 2π is 1.
#[test]
fn inv_sqrt_2pi_constant_matches_machin_pi() {
    fn atan_inv(n: i128) -> i128 {
        let mut p = ONE_Q96 / n; // 1/n^(2k+1) in Q96
        let mut s = 0i128;
        let mut k = 0i128;
        while p > 0 {
            let t = p / (2 * k + 1);
            s += if k % 2 == 0 { t } else { -t };
            p /= n * n;
            k += 1;
        }
        s
    }
    let pi = 16 * atan_inv(5) - 4 * atan_inv(239);
    let two_pi = Fx96::from_bits(2 * pi);
    let v = INV_SQRT_2PI_96 * INV_SQRT_2PI_96 * two_pi;
    assert!(close(v, Fx96::ONE, 1 << 10), "{}", v.to_bits() - ONE_Q96);
}

#[test]
fn exp_and_ln_kernels_hit_powers_of_two() {
    for k in -40i32..=30 {
        let (m, e) = exp_parts(LN2_96 * Fx96::from_num(k));
        assert_eq!(e, k);
        assert!(close(m, Fx96::ONE, 1 << 12), "k={k} m={}", m.to_bits() - ONE_Q96);
        // ln(2^k) for k in [-48, 79] as I80F48 bits
        if (-48..=78).contains(&k) {
            let bits = 1i128 << (48 + k);
            let l = ln_bits_96(bits, 48);
            assert!(close(l, LN2_96 * Fx96::from_num(k), 1 << 12), "ln 2^{k}");
        }
    }
}

#[test]
fn rounding_helpers_round_half_to_even_symmetrically() {
    assert_eq!(shr_round_even(5, 1), 2); // 2.5 → 2
    assert_eq!(shr_round_even(7, 1), 4); // 3.5 → 4
    assert_eq!(shr_round_even(-5, 1), -2);
    assert_eq!(shr_round_even(-7, 1), -4);
    assert_eq!(shr_round_even(6, 2), 2); // 1.5 → 2
    assert_eq!(shr_round_even(10, 2), 2); // 2.5 → 2
    assert_eq!(shr_round_even(11, 2), 3);
    // widen/narrow round trip and the I32F96 range limit
    for b in [0i128, 1, -1, 12345, 1 << 70, -(1 << 70), (1 << 79) - 1, -(1 << 79) + 1] {
        let x = Fx::from_bits(b);
        assert_eq!(narrow(widen(x).unwrap()), x);
    }
    assert!(widen(Fx::from_bits(1 << 79)).is_none());
    // −2^31 is refused too: it would widen to I32F96::MIN, whose abs/negation overflow
    assert!(widen(Fx::from_bits(-(1 << 79))).is_none());
    assert!(widen(Fx::from_bits(-(1 << 79) - 1)).is_none());
}
