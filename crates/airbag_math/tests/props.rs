//! Property tests (proptest) against f64 references over wide input ranges.
//!
//! The f64 references (std `exp`/`ln`/`sqrt`, musl-derived `libm::erfc`) carry their own
//! error (≈ 1 f64 ulp, i.e. 2⁻⁵² relative), so tolerances here are `k ulp + c·|ref|`.
//! The tight, exact error bounds are in `tests/accuracy.rs` (80-digit references).

mod common;

use airbag_math::{elem, normal, pool, premium, pricing, I80F48};
use common::*;
use proptest::prelude::*;

const N: u32 = 4_000;

fn i80(bits: i128) -> I80F48 {
    I80F48::from_bits(bits)
}

/// Tolerance check: |ours − reference| ≤ ulps·2⁻⁴⁸ + rel·|reference|.
fn close(ours: I80F48, reference: f64, ulps: f64, rel: f64) -> bool {
    (f(ours) - reference).abs() <= ulps * ULP + rel * reference.abs()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(cases(N)))]

    #[test]
    fn exp_matches_f64(bits in (-34i128 << 48)..(5475i128 << 48) / 100) {
        // keep ≤ 52 significant bits so the f64 reference sees the exact input
        let x = i80(bits & !3);
        let r = f(x).exp();
        prop_assert!(close(elem::exp(x).unwrap(), r, 0.51, 3e-16), "exp({x})");
    }

    #[test]
    fn ln_matches_f64(bits in 1i128..i128::MAX >> 1, shift in 0u32..126) {
        let x = i80((bits >> shift).max(1));
        let r = f(x).ln();
        prop_assert!(close(elem::ln(x).unwrap(), r, 0.51, 3e-16), "ln({x})");
    }

    #[test]
    fn sqrt_matches_f64(bits in 0i128..i128::MAX >> 1, shift in 0u32..126) {
        let x = i80(bits >> shift);
        let r = f(x).sqrt();
        prop_assert!(close(elem::sqrt(x).unwrap(), r, 1.01, 3e-16), "sqrt({x})");
    }

    #[test]
    fn norm_cdf_matches_libm(bits in (-40i128 << 48)..(40i128 << 48)) {
        let z = i80(bits);
        prop_assert!(close(normal::norm_cdf(z), ref_cdf(f(z)), 0.6, 2e-16), "cdf({z})");
    }

    #[test]
    fn norm_pdf_matches_f64(bits in (-40i128 << 48)..(40i128 << 48)) {
        let z = i80(bits);
        prop_assert!(close(normal::norm_pdf(z), ref_pdf(f(z)), 0.6, 3e-16), "pdf({z})");
    }

    #[test]
    fn norm_inv_cdf_matches_bisection_reference(bits in 1i128..(1i128 << 48), shift in 0u32..48) {
        let p = i80((bits >> shift).max(1));
        let x = normal::norm_inv_cdf(p).unwrap();
        let r = ref_inv_cdf(f(p));
        // the f64 reference is limited by erfc's ~1e-16 relative error divided by φ
        prop_assert!(close(x, r, 1.0, 2e-14), "inv_cdf({p}) = {x} vs {r}");
    }

    #[test]
    fn norm_cdf_is_exactly_symmetric(bits in 0i128..(50i128 << 48)) {
        let z = i80(bits);
        prop_assert_eq!(normal::norm_cdf(z) + normal::norm_cdf(-z), I80F48::ONE);
    }

    #[test]
    fn norm_cdf_is_monotone(a in (-12i128 << 48)..(12i128 << 48), d in 0i128..(1i128 << 40)) {
        prop_assert!(normal::norm_cdf(i80(a)) <= normal::norm_cdf(i80(a + d)));
    }

    #[test]
    fn inv_cdf_round_trips(bits in 1i128..(1i128 << 48)) {
        let p = i80(bits);
        let z = normal::norm_inv_cdf(p).unwrap();
        let back = normal::norm_cdf(z);
        // |ΔΦ| ≤ φ(z)·|Δz| + rounding
        let tol = f(normal::norm_pdf(z)) * 2.0 * ULP + 1.1 * ULP;
        prop_assert!((f(back) - f(p)).abs() <= tol, "p={p} z={z} back={back}");
    }

    // ---------------- pricing ----------------

    #[test]
    fn digital_and_touch_match_f64(
        dist in 0.0005f64..0.6,
        sigma in 0.05f64..3.0,
        tau in 60i64..31_536_000,
        spot in prop::sample::select(vec![3.2f64, 66.0, 152.37, 3_000.0, 98_000.0]),
    ) {
        let s = fx(spot);
        let b = fx(spot * (1.0 - dist));
        let h = fx(spot * (1.0 + dist));
        let sg = fx(sigma);
        let v = f(sg) * (tau as f64 / 31_536_000.0).sqrt();
        let (sf, bf, hf) = (f(s), f(b), f(h));
        let d2b = ((sf / bf).ln() - 0.5 * v * v) / v;
        let dstar = ref_cdf(-d2b);
        // tolerance: f64 reference error (erfc ~1e-16 rel, ln/sqrt rounding amplified by 1/v)
        let tol_rel = 4e-14 / v.min(1.0);
        prop_assert!(close(pricing::digital_below(s, b, sg, tau).unwrap(), dstar, 1.0, tol_rel));
        prop_assert!(close(pricing::touch_down(s, b, sg, tau).unwrap(), ref_touch_down(sf, bf, v), 2.0, tol_rel));
        prop_assert!(close(pricing::touch_up(s, h, sg, tau).unwrap(), ref_touch_up(sf, hf, v), 2.0, tol_rel));
    }

    #[test]
    fn reflection_identity_holds_in_fixed_point(
        dist in 0.001f64..0.5,
        sigma in 0.05f64..2.5,
        tau in 300i64..31_536_000,
    ) {
        // touch_down = 2·D_B − Put(B)/B and touch_up = 2·D_H + Call(H)/H (≤ 4 ulps)
        let s = fx(100.0);
        let b = fx(100.0 * (1.0 - dist));
        let h = fx(100.0 * (1.0 + dist));
        let v = pricing::total_vol(fx(sigma), tau).unwrap();
        let t = pricing::touch_down_v(s, b, v).unwrap();
        let d = pricing::digital_below_v(s, b, v).unwrap();
        let p = pricing::put_over_strike_v(s, b, v).unwrap();
        prop_assert!((f(t) - (2.0 * f(d) - f(p))).abs() <= 4.0 * ULP);
        let tu = pricing::touch_up_v(s, h, v).unwrap();
        let du = pricing::digital_above_v(s, h, v).unwrap();
        let c = pricing::call_over_strike_v(s, h, v).unwrap();
        prop_assert!((f(tu) - (2.0 * f(du) + f(c))).abs() <= 4.0 * ULP);
        // bounds: D ≤ touch ≤ min(1, 2D)
        prop_assert!(d <= t && t <= I80F48::ONE && f(t) <= 2.0 * f(d) + 4.0 * ULP);
        prop_assert!(du <= tu && tu <= I80F48::ONE && f(tu) >= 2.0 * f(du) - 4.0 * ULP);
    }

    #[test]
    fn lut_variants_track_the_exact_ones(dist in 0.0005f64..0.6, sigma in 0.05f64..3.0, tau in 300i64..31_536_000) {
        // the pm-AMM's cubic-Hermite LUT Φ is accurate to ~1e-11 absolute
        let s = fx(100.0);
        let (b, h, sg) = (fx(100.0 * (1.0 - dist)), fx(100.0 * (1.0 + dist)), fx(sigma));
        let pairs = [
            (pricing::digital_below(s, b, sg, tau).unwrap(), pricing::digital_below_lut(s, b, sg, tau).unwrap()),
            (pricing::digital_above(s, h, sg, tau).unwrap(), pricing::digital_above_lut(s, h, sg, tau).unwrap()),
            (pricing::touch_down(s, b, sg, tau).unwrap(), pricing::touch_down_lut(s, b, sg, tau).unwrap()),
            (pricing::touch_up(s, h, sg, tau).unwrap(), pricing::touch_up_lut(s, h, sg, tau).unwrap()),
        ];
        // inside |d| < 6 the LUT interpolates (~1e-11); beyond, it is clamped to 0/1 and
        // the error is up to Φ(−6) ≈ 9.9e-10 per term (the touch's second term is × S/K)
        let v = sigma * (tau as f64 / 31_536_000.0).sqrt();
        let worst_d = [1.0 - dist, 1.0 + dist].iter().map(|k: &f64| {
            let d1 = ((1.0 / k).ln() + 0.5 * v * v) / v;
            d1.abs().max((d1 - v).abs())
        }).fold(0.0f64, f64::max);
        let tol = if worst_d < 5.99 { 2e-11 * (1.0 + 1.0 / (1.0 - dist)) } else { 1e-9 * (1.0 + 1.0 / (1.0 - dist)) };
        for (exact, lut) in pairs {
            prop_assert!((f(exact) - f(lut)).abs() <= tol, "{exact} vs {lut} (max |d| {worst_d})");
        }
    }

    #[test]
    fn touch_is_monotone_in_distance_and_vol(
        dist in 0.001f64..0.4, extra in 0.0001f64..0.1, sigma in 0.1f64..2.0, dv in 0.0f64..0.5, tau in 600i64..2_592_000,
    ) {
        let s = fx(100.0);
        let near = pricing::touch_down(s, fx(100.0 * (1.0 - dist)), fx(sigma), tau).unwrap();
        let far = pricing::touch_down(s, fx(100.0 * (1.0 - dist - extra)), fx(sigma), tau).unwrap();
        prop_assert!(far <= near);
        let hi_vol = pricing::touch_down(s, fx(100.0 * (1.0 - dist)), fx(sigma + dv), tau).unwrap();
        prop_assert!(hi_vol >= near);
    }

    // ---------------- pool ----------------

    #[test]
    fn pool_identities(pbits in (1i128 << 28)..((1i128 << 48) - (1i128 << 28)), lmag in 3u32..12) {
        let p = i80(pbits);
        let l = I80F48::from_num(10u64.pow(lmag)) * fx(1.37);
        let (x, y) = pool::reserves_from_price(p, l).unwrap();
        // P round-trips through the reserves
        let p2 = pool::price_from_reserves(x, y, l).unwrap();
        let tol = 4.0 * ULP + 4.0 * ULP * f(l) * f(normal::norm_pdf(normal::norm_inv_cdf(p).unwrap())).recip().min(1e6) / f(l);
        prop_assert!((f(p2) - f(p)).abs() <= tol.max(1e-12), "p={p} p2={p2}");
        // V = x·P + y·(1 − P) = L·φ(u)
        let v = pool::pool_value(p, l).unwrap();
        let v2 = f(x) * f(p) + f(y) * (1.0 - f(p));
        prop_assert!((f(v) - v2).abs() <= 1e-12 * f(l) + 1e-9, "V {v} vs {v2}");
        // y − x = L·u
        let u = f(normal::norm_inv_cdf(p).unwrap());
        prop_assert!((f(y) - f(x) - f(l) * u).abs() <= 1e-12 * f(l) + 1e-9);
    }

    #[test]
    fn buy_curve_and_manipulation_cost(pbits in (1i128 << 40)..((1i128 << 48) - (1i128 << 46)), frac in 0.0001f64..0.5) {
        let p = i80(pbits);
        let l = fx(1.0e9);
        let q = fx(1.0e9 * frac);
        let b = pool::buy_yes_with_usdc(p, l, q).unwrap();
        // average fill lies between the prices before and after
        prop_assert!(b.avg_price >= p && b.avg_price <= b.price_after);
        // u moves by exactly q/L
        let du = f(normal::norm_inv_cdf(b.price_after).unwrap()) - f(normal::norm_inv_cdf(p).unwrap());
        prop_assert!((du - frac).abs() <= 1e-9 + frac * 1e-9, "du={du} q/L={frac}");
        // the mover's mark-to-market loss equals the manipulation cost
        let c = pool::manipulation_cost(p, b.price_after, l).unwrap();
        let loss = f(b.cost) - f(q) * f(p);
        // both sides carry ≤ ~L·2⁻⁴⁹ absolute error each (coefficient narrowed before × L)
        prop_assert!((f(c) - loss).abs() <= 1e-9 * loss.abs() + 8.0 * f(l) * ULP, "C={c} loss={loss}");
        prop_assert!(c >= I80F48::ZERO);
    }

    #[test]
    fn manipulation_cost_is_the_same_on_the_fee_free_no_to_yes_path(
        pbits in (1i128 << 40)..((1i128 << 48) - (1i128 << 46)),
        dbits in (1i128 << 30)..(1i128 << 45),
    ) {
        // Move P → P' by selling NO for YES (no fee), marked back at P:
        // loss = NO_in·(1 − P) − YES_out·P. It equals C(P → P'), with no (1 − P) factor.
        let p = i80(pbits);
        let p1 = p + i80(dbits);
        prop_assume!(p1 < fx(0.999));
        let l = fx(1.0e9);
        let (x, y) = pool::reserves_from_price(p, l).unwrap();
        let (x1, y1) = pool::reserves_from_price(p1, l).unwrap();
        let no_in = f(y1) - f(y);
        let yes_out = f(x) - f(x1);
        let loss = no_in * (1.0 - f(p)) - yes_out * f(p);
        let c = f(pool::manipulation_cost(p, p1, l).unwrap());
        prop_assert!((c - loss).abs() <= 1e-9 * loss.abs() + 16.0 * f(l) * ULP, "C {c} vs NO→YES loss {loss}");
        // PLAN.md's C(δ) ≈ L(1−P)δ²/(2φ(u)) is smaller by the factor (1 − P)
        let quad = f(pool::manipulation_cost_quadratic(p, p1 - p, l).unwrap());
        let plan = quad * (1.0 - f(p));
        prop_assert!(plan < quad);
    }

    #[test]
    fn z_band_cost_is_pool_value_times_dz_squared_over_two(
        pbits in (1i128 << 41)..((1i128 << 48) - (1i128 << 41)),
        dz in 0.001f64..0.05,
    ) {
        // C(P → Φ(u + Δz)) = V·Δz²/2·(1 − u·Δz/3 + …), V = L·φ(u): a fixed z-band costs a
        // fixed fraction of pool value to breach, on every rung
        let p = i80(pbits);
        let l = fx(1.0e9);
        let u = normal::norm_inv_cdf(p).unwrap();
        let p1 = normal::norm_cdf(u + fx(dz));
        prop_assume!(p1 > p && p1 < I80F48::ONE);
        let c = f(pool::manipulation_cost(p, p1, l).unwrap());
        let v = f(pool::pool_value(p, l).unwrap());
        let approx = v * dz * dz / 2.0;
        let rel = (f(u).abs() * dz / 3.0) * 1.5 + 1e-3;
        prop_assert!((c - approx).abs() <= rel * approx + 16.0 * f(l) * ULP, "C {c} vs V·dz²/2 {approx}");
    }

    #[test]
    fn manipulation_cost_is_quadratic_for_small_moves(pbits in (1i128 << 44)..((1i128 << 48) - (1i128 << 44)), dbits in 1i128..(1i128 << 34)) {
        let p = i80(pbits);
        let delta = i80(dbits); // up to 6e-5
        prop_assume!(p + delta < I80F48::ONE);
        let l = fx(1.0e9);
        let exact = f(pool::manipulation_cost(p, p + delta, l).unwrap());
        let quad = f(pool::manipulation_cost_quadratic(p, delta, l).unwrap());
        prop_assert!((exact - quad).abs() <= 0.02 * quad + 1e-6, "exact {exact} quad {quad}");
    }

    #[test]
    fn reanchor_plan_hits_target(xbits in (1i128 << 40)..(1i128 << 48), target_bits in (1i128 << 40)..((1i128 << 48) - (1i128 << 40))) {
        let l = fx(1.0e9);
        let p0 = i80(xbits);
        let (x, y) = pool::reserves_from_price(p0, l).unwrap();
        let target = i80(target_bits);
        let plan = pool::reanchor_plan(x, y, l, target).unwrap();
        let (x1, y1) = match plan.direction {
            Some(airbag_math::pm_amm::Direction::NoToYes) => (x - plan.amount_out, y + plan.amount_in),
            Some(airbag_math::pm_amm::Direction::YesToNo) => (x + plan.amount_in, y - plan.amount_out),
            _ => (x, y),
        };
        let p1 = pool::price_from_reserves(x1, y1, l).unwrap();
        prop_assert!((f(p1) - f(target)).abs() <= 1e-9, "p1 {p1} target {target}");
        prop_assert!(plan.edge_at_target >= I80F48::ZERO);
    }

    #[test]
    fn rescale_linear_matches_sqrt_ratio(t_left in 400i64..1_000_000, dt in 1i64..399) {
        let end = 2_000_000_000i64;
        let last = end - t_left;
        let now = last + dt;
        let x = fx(123_456_789.0);
        let (x1, _) = pool::rescale_linear(x, x, end, last, now).unwrap();
        let k = (((end - now) as f64) / ((end - last) as f64)).sqrt();
        prop_assert!((f(x1) - f(x) * k).abs() <= 1e-6);
    }

    // ---------------- premium ----------------

    #[test]
    fn premium_matches_formula(
        cover in 1u64..10_000_000_000,
        pbits in 1i128..(1i128 << 48),
        m in 1.0f64..3.0, lambda in 0.0f64..0.5, e in 0.0f64..0.05, g in 0u64..1_000_000,
    ) {
        let params = premium::PremiumParams::new(fx(m), fx(lambda), fx(e), g);
        let p = i80(pbits);
        let out = premium::claim_premium(cover, p, &params).unwrap();
        let (pf, mf, lf, ef, ff) = (f(p), f(params.path_multiplier), f(params.margin), f(params.event_addon), f(params.fee_rate));
        let exact = cover as f64 * (2.0 * pf * mf * (1.0 + lf) + 2.0 * pf * ff + ef);
        // total = ceil(exact) + g, up to f64 reference error
        let tol = 1.0 + exact * 1e-12;
        prop_assert!((out.total as f64 - g as f64 - exact.ceil()).abs() <= tol, "{out:?} exact {exact}");
        prop_assert!(out.total as f64 >= exact + g as f64 - 1e-6 * exact.max(1.0));
        // components add up to the total within rounding
        let sum = out.pool_cost + out.path_loading + out.margin + out.fee + out.event + out.gas;
        prop_assert!((sum as i128 - out.total as i128).abs() <= 6);
    }
}

#[test]
fn champion_reference_values() {
    // champion.md §4.2: "Verified values: SOL 24h −8% at σ70 = 2.38%; 7d −15% = 10.15%;
    // 1h −0.6% = 42.2%" (driftless GBM, reflection principle).
    let s = fx(100.0);
    let cases = [(0.92, 86_400i64, 0.0238), (0.85, 604_800, 0.1015), (0.994, 3_600, 0.422)];
    for (k, tau, want) in cases {
        let t = f(pricing::touch_down(s, fx(100.0 * k), fx(0.7), tau).unwrap());
        assert!((t - want).abs() < 0.0006, "touch {k} {tau}: {t} vs {want}");
    }
}

#[test]
fn edge_cases_and_errors() {
    use airbag_math::MathError;
    assert_eq!(elem::exp(fx(60.0)), Err(MathError::Overflow));
    assert_eq!(elem::exp(fx(-40.0)), Ok(I80F48::ZERO));
    assert_eq!(elem::ln(I80F48::ZERO), Err(MathError::Domain));
    assert_eq!(elem::sqrt(fx(-1.0)), Err(MathError::Domain));
    assert_eq!(normal::norm_inv_cdf(I80F48::ZERO), Err(MathError::Domain));
    assert_eq!(normal::norm_inv_cdf(I80F48::ONE), Err(MathError::Domain));
    assert_eq!(normal::norm_cdf(I80F48::MAX), I80F48::ONE);
    assert_eq!(normal::norm_cdf(I80F48::MIN), I80F48::ZERO);
    assert_eq!(normal::norm_cdf(I80F48::ZERO), fx(0.5));
    assert_eq!(normal::norm_inv_cdf(fx(0.5)), Ok(I80F48::ZERO));
    // v = 0: deterministic terminal price; equality counts as "≤ B"
    let s = fx(100.0);
    assert_eq!(pricing::digital_below_v(s, s, I80F48::ZERO), Ok(I80F48::ONE));
    assert_eq!(pricing::digital_below_v(s, fx(99.0), I80F48::ZERO), Ok(I80F48::ZERO));
    assert_eq!(pricing::touch_down_v(s, fx(100.0), fx(0.1)), Ok(I80F48::ONE));
    assert_eq!(pricing::touch_up_v(s, fx(100.0), fx(0.1)), Ok(I80F48::ONE));
    // at a touch, D_B = Φ(v/2) ≥ ½
    let v = fx(0.3);
    assert_eq!(pricing::digital_below_v(s, s, v).unwrap(), pricing::digital_at_touch_v(v).unwrap());
    assert!(pricing::digital_at_touch_v(v).unwrap() > fx(0.5));
    assert_eq!(pricing::total_vol(fx(0.7), -1), Err(MathError::InvalidInput));
    // absurd total vol is refused instead of overflowing
    assert_eq!(pricing::digital_below_v(s, fx(90.0), fx(50_000.0)), Err(MathError::InvalidInput));
    assert_eq!(pricing::touch_down(s, fx(90.0), fx(1.0e6), 31_536_000), Err(MathError::InvalidInput));
    assert_eq!(pool::manipulation_cost_quadratic(fx(0.1), fx(2.0), fx(1e9)), Err(MathError::InvalidInput));
    assert_eq!(pricing::digital_below(s, fx(-1.0), fx(0.7), 3600), Err(MathError::Domain));
    // premium input validation
    let bad = premium::PremiumParams::new(fx(0.9), I80F48::ZERO, I80F48::ZERO, 0);
    assert_eq!(premium::claim_premium(1, fx(0.1), &bad), Err(MathError::InvalidInput));
    let ok = premium::PremiumParams::new(I80F48::ONE, I80F48::ZERO, I80F48::ZERO, 0);
    assert_eq!(premium::claim_premium(1, I80F48::ZERO, &ok), Err(MathError::InvalidInput));
    // market odds
    assert_eq!(pricing::market_touch_odds(fx(0.4), fx(1.5)), Ok(I80F48::ONE));
    assert_eq!(pricing::market_touch_odds(fx(0.1), fx(1.25)).unwrap(), fx(0.1) * fx(1.25) * I80F48::from_num(2));
    // bands
    let band = pool::Band { abs: fx(0.002), rel: fx(0.05) };
    assert!(pool::band_check(fx(0.104), fx(0.1), &band).is_ok());
    assert!(pool::band_check(fx(0.108), fx(0.1), &band).is_err());
    assert!(pool::z_band_check(fx(0.105), fx(0.1), fx(0.05)).is_ok());
    assert!(pool::z_band_check(fx(0.12), fx(0.1), fx(0.05)).is_err());
    // gross_for_net reproduces the program's fee rule
    for net in [1u64, 49, 50, 98, 1_000, 98_000_000, 123_456_789] {
        let a = pool::gross_for_net(net).unwrap();
        assert!(a - airbag_math::pm_amm::fee_of(a) >= net);
        assert!(a == 1 || (a - 1) - airbag_math::pm_amm::fee_of(a - 1) < net);
    }
}

// Every public non-replica function returns (Ok or Err) on arbitrary inputs; with debug
// assertions on, any fixed-point overflow would panic here. (The `pm_amm` replica keeps
// the program's own unchecked arithmetic on purpose and is excluded.)
proptest! {
    #![proptest_config(ProptestConfig::with_cases(cases(N)))]
    #[test]
    fn no_panics_on_arbitrary_inputs(
        a in any::<i128>(), b in any::<i128>(), c in any::<i128>(), d in any::<i128>(),
        t in any::<i64>(), u in any::<u64>(), g in any::<u64>(),
        small in prop::sample::select(vec![0i128, 1, -1, 1 << 48, -(1 << 48), i128::MAX, i128::MIN]),
    ) {
        use airbag_math::vol;
        let (x, y, z, w) = (i80(a), i80(b), i80(c ^ small), i80(d));
        let tau = t.rem_euclid(1 << 32);
        let _ = elem::exp(x);
        let _ = elem::ln(x);
        let _ = elem::sqrt(x);
        let _ = normal::norm_pdf(x);
        let _ = normal::norm_cdf(x);
        let _ = normal::norm_inv_cdf(x);
        let _ = pricing::total_vol(x, t);
        let _ = pricing::d1_d2(x, y, z);
        let _ = pricing::digital_below(x, y, z, tau);
        let _ = pricing::digital_above(x, y, z, tau);
        let _ = pricing::digital_below_v(x, y, z);
        let _ = pricing::touch_down(x, y, z, tau);
        let _ = pricing::touch_up(x, y, z, tau);
        let _ = pricing::touch_down_lut(x, y, z, tau);
        let _ = pricing::touch_up_v(x, y, z);
        let _ = pricing::put_over_strike_v(x, y, z);
        let _ = pricing::call_over_strike_v(x, y, z);
        let _ = pricing::digital_at_touch_v(x);
        let _ = pricing::market_touch_odds(x, y);
        let params = premium::PremiumParams { path_multiplier: x, margin: y, fee_rate: z, event_addon: w, gas: g };
        let _ = premium::claim_premium(u, w, &params);
        let _ = pool::l_eff(x, t);
        let _ = pool::reserves_from_price(x, y);
        let _ = pool::price_from_reserves(x, y, z);
        let _ = pool::pool_value(x, y);
        let _ = pool::buy_yes_with_usdc(x, y, z);
        let _ = pool::marginal_impact_usdc_to_yes(x, y);
        let _ = pool::marginal_impact_no_to_yes(x, y);
        let _ = pool::manipulation_cost(x, y, z);
        let _ = pool::manipulation_cost_quadratic(x, y, z);
        let _ = pool::reanchor_plan(x, y, z, w);
        let _ = pool::rescale_linear(x, y, t, t.wrapping_sub(u as i64 % 1000), t.wrapping_add(g as i64 % 1000));
        let _ = pool::anchor_price(x, y, z, w, tau, u & 1 == 0);
        let _ = pool::band_check(x, y, &pool::Band { abs: z, rel: w });
        let _ = pool::z_band_check(x, y, z);
        let _ = pool::gross_for_net(u);
        let _ = vol::ewma_variance_update(x, y, z, t, tau);
        let _ = vol::log_return_sigmas(x, y, t, z);
        let _ = vol::sigma_eff(x, y);
    }
}
