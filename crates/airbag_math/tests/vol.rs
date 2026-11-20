//! EWMA sampler, breaker z-score, σ_eff and the rung anchor.

mod common;

use airbag_math::{pool, pricing, vol, MathError, I80F48};
use common::*;
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(cases(3_000)))]

    #[test]
    fn ewma_matches_f64(var in 0.0f64..4.0, s0 in 1.0f64..200_000.0, ret in -0.2f64..0.2, dt in 1i64..3_600, h in 60i64..604_800) {
        let s1 = s0 * ret.exp();
        let (v, a, b) = (fx(var), fx(s0), fx(s1));
        let out = f(vol::ewma_variance_update(v, a, b, dt, h).unwrap());
        let r = (f(b) / f(a)).ln();
        let sample = r * r * 31_536_000.0 / dt as f64;
        let alpha = 1.0 - (-(std::f64::consts::LN_2) * dt as f64 / h as f64).exp();
        let want = f(v) + alpha * (sample - f(v));
        prop_assert!((out - want).abs() <= 1e-9 * want.abs().max(1.0), "{out} vs {want}");
    }

    #[test]
    fn return_sigmas_matches_f64(s0 in 1.0f64..200_000.0, ret in -0.3f64..0.3, dt in 1i64..86_400, sigma in 0.05f64..3.0) {
        let s1 = s0 * ret.exp();
        let z = f(vol::log_return_sigmas(fx(s0), fx(s1), dt, fx(sigma)).unwrap());
        let want = (f(fx(s1)) / f(fx(s0))).ln().abs() / (f(fx(sigma)) * (dt as f64 / 31_536_000.0).sqrt());
        prop_assert!((z - want).abs() <= 1e-9 * want.max(1.0));
    }
}

#[test]
fn ewma_limits_and_errors() {
    let v = fx(0.49);
    // no move and a long gap: the variance decays toward 0 with half-life h
    let out = vol::ewma_variance_update(v, fx(100.0), fx(100.0), 3_600, 3_600).unwrap();
    assert!((f(out) - 0.245).abs() < 1e-12);
    assert_eq!(vol::ewma_variance_update(v, fx(100.0), fx(101.0), 0, 60), Err(MathError::InvalidInput));
    assert_eq!(vol::ewma_variance_update(v, I80F48::ZERO, fx(101.0), 10, 60), Err(MathError::Domain));
    // σ_eff = √var · s
    let s = vol::sigma_eff(fx(0.49), fx(1.2)).unwrap();
    assert!((f(s) - 0.84).abs() < 1e-12);
}

#[test]
fn anchor_price_is_d_star_with_smile() {
    let (spot, b, h, tau) = (fx(152.37), fx(140.0), fx(165.0), 187_200);
    let sig = fx(0.62);
    let smile = fx(1.15);
    let below = pool::anchor_price(spot, b, sig, smile, tau, true).unwrap();
    assert_eq!(below, pricing::digital_below(spot, b, sig * smile, tau).unwrap());
    let above = pool::anchor_price(spot, h, sig, smile, tau, false).unwrap();
    assert_eq!(above, pricing::digital_above(spot, h, sig * smile, tau).unwrap());
}
