//! Adversarial-review regressions and invariants (REVIEW.md). Each test names the finding
//! it guards. The pm-AMM states come from the deployed-bytecode fixtures
//! (`pm_amm_golden.json`, `pm_amm_extreme.json`).

mod common;

use airbag_math::pm_amm::{self, quote, Direction, Guards, LpPosition, MarketState};
use airbag_math::{elem, normal, pool, premium, pricing, vol, MathError, I80F48};
use common::*;

fn i80(bits: i128) -> I80F48 {
    I80F48::from_bits(bits)
}

/// Every replica state in both fixtures, with the guards when they were recorded.
fn fixture_states() -> Vec<(String, MarketState, i64, Option<Guards>)> {
    let mut out = Vec::new();
    let d = load_json("pm_amm_extreme.json");
    for (sid, s) in d["states"].as_object().unwrap() {
        let g = &s["guards"];
        let guards = Guards { yes_supply: su64(&g["yes_supply"]), no_supply: su64(&g["no_supply"]), vault_amount: su64(&g["vault"]) };
        out.push((sid.clone(), market_from_json(s), si64(&s["now"]), Some(guards)));
    }
    let g = load_json("pm_amm_golden.json");
    for v in g["vectors"].as_array().unwrap() {
        if v["pre"]["market"].is_null() {
            continue;
        }
        out.push((v["id"].as_str().unwrap().to_string(), market_from_json(&v["pre"]["market"]), si64(&v["clock"]["unix_timestamp"]), None));
    }
    out
}

fn seeded(bps: u16, dur: i64, dep: u64) -> (MarketState, Guards) {
    let mut m = MarketState::after_initialize(1, T0, T0 + dur, bps);
    let mut lp = LpPosition::default();
    pm_amm::deposit(&mut m, &mut lp, T0, dep).unwrap();
    (m, Guards { yes_supply: 0, no_supply: 0, vault_amount: dep })
}

// ---------------------------------------------------------------------------
// R1: reanchor_exact overflowed `lo + 1` with max_in = u64::MAX (debug panic,
// release endless loop) when the target is never crossed.
// ---------------------------------------------------------------------------
#[test]
fn reanchor_exact_terminates_with_unbounded_inventory() {
    let g = load_json("pm_amm_golden.json");
    let v = g["vectors"].as_array().unwrap().iter().find(|v| v["id"] == "swap/UsdcToYes/100000000@T0+60").unwrap();
    let m = market_from_json(&v["pre"]["market"]);
    let now = T0 + 60;
    for target in [I80F48::ONE, I80F48::ZERO, i80(1), I80F48::ONE - i80(1), I80F48::from_num(0.9999), I80F48::from_num(0.0001)] {
        let r = quote::reanchor_exact(&m, now, target, None, u64::MAX).unwrap();
        if r.amount_in > 0 {
            let up = target > r.price_before;
            let p = r.price_after;
            assert!(if up { p <= target } else { p >= target }, "target {target}: crossed to {p}");
        }
    }
}

// ---------------------------------------------------------------------------
// R2: x = −2^31 widened to I32F96::MIN; abs/negation overflowed. Release builds
// returned norm_cdf(−2^31) = −1.11 and norm_pdf(−2^31) = φ(0); debug builds panicked.
// ---------------------------------------------------------------------------
#[test]
fn minus_two_pow_31_is_handled() {
    let z = i80(-(1i128 << 79));
    assert_eq!(normal::norm_cdf(z), I80F48::ZERO);
    assert_eq!(normal::norm_pdf(z), I80F48::ZERO);
    assert_eq!(normal::norm_cdf(z + i80(1)), I80F48::ZERO);
    assert_eq!(normal::norm_cdf(-z), I80F48::ONE);
    assert_eq!(normal::norm_cdf(I80F48::MIN), I80F48::ZERO);
    // (y − x)/L = −2^31 exactly
    assert_eq!(pool::price_from_reserves(I80F48::ZERO, z, I80F48::ONE), Ok(I80F48::ZERO));
    assert_eq!(pool::manipulation_cost_quadratic(I80F48::from_num(0.1), I80F48::MIN, I80F48::ONE), Err(MathError::InvalidInput));
    // absurd reserves (z = (y − x)/L just above −2^31): `u0 − u*` overflowed I32F96 and
    // panicked in debug builds; now a checked error
    assert_eq!(pool::reanchor_plan(I80F48::ZERO, z + i80(1), I80F48::ONE, I80F48::from_num(0.9)), Err(MathError::Overflow));
}

// ---------------------------------------------------------------------------
// R3: no public function outside the replica panics, on inputs concentrated at the
// edges (0, ±1 ulp, 1 ± ulps, powers of two, 10⁴ = V_MAX, 2^31, MIN/MAX, extreme
// times). Run in debug builds, where every fixed-point overflow panics.
// ---------------------------------------------------------------------------
fn edgy(r: &mut Rng) -> I80F48 {
    let small = (r.next_u64() % 9) as i128 - 4;
    i80(match r.next_u64() % 11 {
        0 => small,
        1 => (1i128 << 48) + small,
        2 => (r.next_u64() as i128 % (1 << 49)) - (1 << 48),
        3 => ((r.next_u64() % 2048) as i128) << (r.next_u64() % 116),
        4 => -(((r.next_u64() % 2048) as i128) << (r.next_u64() % 116)),
        5 => (10_000i128 << 48) + small,
        6 => (1i128 << 79) + small,
        7 => -(1i128 << 79) + small,
        8 => i128::MAX - (r.next_u64() % 4) as i128,
        9 => i128::MIN + (r.next_u64() % 4) as i128,
        _ => ((r.next_u64() as i128) << 32 | r.next_u64() as i128) >> (r.next_u64() % 100),
    })
}

fn edgy_t(r: &mut Rng) -> i64 {
    match r.next_u64() % 6 {
        0 => (r.next_u64() % 5) as i64 - 2,
        1 => (1i64 << 31) - 2 + (r.next_u64() % 4) as i64,
        2 => i64::MAX - (r.next_u64() % 3) as i64,
        3 => i64::MIN + (r.next_u64() % 3) as i64,
        4 => (r.next_u64() % 100_000_000) as i64,
        _ => r.next_u64() as i64,
    }
}

#[test]
fn edge_heavy_inputs_never_panic() {
    let mut r = Rng::new(0xED6E);
    let n = cases(50_000);
    for _ in 0..n {
        let (x, y, z, w) = (edgy(&mut r), edgy(&mut r), edgy(&mut r), edgy(&mut r));
        let (t, t2, t3) = (edgy_t(&mut r), edgy_t(&mut r), edgy_t(&mut r));
        let u = r.next_u64();
        let _ = elem::exp(x);
        let _ = elem::ln(x);
        let _ = elem::sqrt(x);
        let _ = normal::norm_pdf(x);
        let _ = normal::norm_cdf(x);
        let _ = normal::norm_inv_cdf(x);
        let _ = pricing::total_vol(x, t);
        let _ = pricing::d1_d2(x, y, z);
        let _ = pricing::digital_below(x, y, z, t);
        let _ = pricing::digital_above(x, y, z, t);
        let _ = pricing::digital_below_v(x, y, z);
        let _ = pricing::digital_above_v(x, y, z);
        let _ = pricing::touch_down(x, y, z, t);
        let _ = pricing::touch_up(x, y, z, t);
        let _ = pricing::touch_down_v(x, y, z);
        let _ = pricing::touch_up_v(x, y, z);
        let _ = pricing::digital_below_lut(x, y, z, t);
        let _ = pricing::digital_above_lut(x, y, z, t);
        let _ = pricing::touch_down_lut(x, y, z, t);
        let _ = pricing::touch_up_lut(x, y, z, t);
        let _ = pricing::put_over_strike_v(x, y, z);
        let _ = pricing::call_over_strike_v(x, y, z);
        let _ = pricing::digital_at_touch_v(x);
        let _ = pricing::market_touch_odds(x, y);
        let params = premium::PremiumParams { path_multiplier: x, margin: y, fee_rate: z, event_addon: w, gas: u };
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
        let _ = pool::rescale_linear(x, y, t, t2, t3);
        let _ = pool::anchor_price(x, y, z, w, t, u & 1 == 0);
        let _ = pool::band_check(x, y, &pool::Band { abs: z, rel: w });
        let _ = pool::z_band_check(x, y, z);
        let _ = pool::gross_for_net(u);
        let _ = vol::ewma_variance_update(x, y, z, t, t2);
        let _ = vol::log_return_sigmas(x, y, t, z);
        let _ = vol::sigma_eff(x, y);
        let mut m = MarketState::after_initialize(1, t2, t, 5000);
        m.l_zero = x.to_bits() as u128;
        m.reserve_yes = y.to_bits() as u128;
        m.reserve_no = z.to_bits() as u128;
        m.last_accrual_ts = t2;
        let _ = pool::spot_price_from_state(&m);
        let _ = pool::spot_price_from_state_lut(&m);
        let _ = pool::rescale_market_linear(&m, t3);
    }
}

// ---------------------------------------------------------------------------
// R4: a claim_quote premium never leaves the swap unfunded (p̄ = ⌈swap_in/2X⌉ and
// the exact fee 1/49, both rounded up). With the nominal 2 % it can go negative.
// ---------------------------------------------------------------------------
#[test]
fn claim_quote_premium_always_covers_the_swap() {
    let bare = premium::PremiumParams::new(I80F48::ONE, I80F48::ZERO, I80F48::ZERO, 0);
    let nominal = premium::PremiumParams { fee_rate: premium::PremiumParams::pm_amm_fee(), ..bare };
    let (mut n, mut min_rc, mut nominal_negative) = (0, i128::MAX, 0);
    for (id, m, now, g) in fixture_states() {
        for cover in [1u64, 50, 1_000, 77_777, 1_000_000, 12_345_678, 100_000_000, 500_000_000] {
            if let Ok(q) = premium::claim_quote(&m, now, cover, &bare, g.as_ref(), u64::MAX) {
                assert!(q.reserve_contribution >= 0, "{id} X={cover}: {q:?}");
                assert!(I80F48::from_num(2 * cover) * q.p_bar >= I80F48::from_num(q.swap_in));
                min_rc = min_rc.min(q.reserve_contribution);
                n += 1;
                if cover >= 1_000_000 {
                    let qn = premium::claim_quote(&m, now, cover, &nominal, g.as_ref(), u64::MAX).unwrap();
                    if qn.reserve_contribution < 0 {
                        nominal_negative += 1;
                    }
                }
            }
        }
    }
    println!("{n} quotes, min reserve contribution {min_rc}; nominal 2 % fee negative on {nominal_negative}");
    assert!(n > 1_500);
    assert!(nominal_negative > 0);
}

// ---------------------------------------------------------------------------
// R5: splitting a claim into k claims in the same second never lowers what the buyer
// pays or what the reserve receives (ceil per claim, p̄ rounded up, floors in the
// program all go against the buyer).
// ---------------------------------------------------------------------------
#[test]
fn splitting_a_claim_never_pays_the_buyer() {
    let params = premium::PremiumParams::new(I80F48::from_num(1.1), I80F48::from_num(0.05), I80F48::ZERO, 0);
    for bps in [100u16, 1000, 2500, 3500] {
        let (m0, g0) = seeded(bps, 52 * 3600, 10_000 * USDC);
        let now = T0 + 3600;
        let mut base = quote::fresh(&m0, now).unwrap();
        // pm-AMM depth bound (reported privately; see the seed cap): a 1-unit trade
        // first keeps it out of the comparison
        let _ = pm_amm::swap(&mut base, now, Direction::NoToYes, 1, 0, None);
        let mut single = None;
        for k in [1u64, 2, 10, 100] {
            let (mut m, mut g) = (base.clone(), g0);
            let x = 100 * USDC / k;
            let (mut prem, mut paid) = (0i128, 0i128);
            for _ in 0..k {
                let q = premium::claim_quote(&m, now, x, &params, Some(&g), u64::MAX).unwrap();
                let s = pm_amm::swap(&mut m, now, Direction::UsdcToYes, q.amount_in, 2 * x, Some(&g)).unwrap();
                g.yes_supply += s.output;
                g.vault_amount += s.swap_in;
                prem += q.premium.total as i128;
                paid += q.amount_in as i128;
            }
            let (p1, r1) = *single.get_or_insert((prem, prem - paid));
            assert!(prem >= p1, "bps {bps} k={k}: premium {prem} < {p1}");
            assert!(prem - paid >= r1, "bps {bps} k={k}: reserve {} < {r1}", prem - paid);
        }
    }
}

// ---------------------------------------------------------------------------
// R6: monotonicity at fine resolution (touch and D* in the barrier, τ and σ; the LUT
// variants too).
// ---------------------------------------------------------------------------
#[test]
fn pricing_is_monotone_on_dense_grids() {
    let s = I80F48::from_num(100);
    let sig = I80F48::from_num(0.7);
    for tau in [60i64, 3600, 187_200, 2_592_000] {
        let (mut pt, mut pd, mut ptl, mut pdl) = (I80F48::ZERO, I80F48::ZERO, I80F48::ZERO, I80F48::ZERO);
        for i in 1..=4_000i64 {
            let b = I80F48::from_num(i) / I80F48::from_num(40); // 0.025 … 100
            let t = pricing::touch_down(s, b, sig, tau).unwrap();
            let d = pricing::digital_below(s, b, sig, tau).unwrap();
            let tl = pricing::touch_down_lut(s, b, sig, tau).unwrap();
            let dl = pricing::digital_below_lut(s, b, sig, tau).unwrap();
            assert!(t >= pt && d >= pd && tl >= ptl && dl >= pdl, "tau {tau} B {b}");
            assert!(d <= t && t <= I80F48::ONE);
            (pt, pd, ptl, pdl) = (t, d, tl, dl);
        }
        let (mut pt, mut ptl) = (I80F48::ONE, I80F48::ONE);
        for i in 0..=4_000i64 {
            let h = I80F48::from_num(100) + I80F48::from_num(i) / I80F48::from_num(10);
            let t = pricing::touch_up(s, h, sig, tau).unwrap();
            let tl = pricing::touch_up_lut(s, h, sig, tau).unwrap();
            assert!(t <= pt && tl <= ptl, "tau {tau} H {h}");
            (pt, ptl) = (t, tl);
        }
    }
    for b in [I80F48::from_num(99.9), I80F48::from_num(92), I80F48::from_num(60), I80F48::from_num(1)] {
        let mut prev = I80F48::ZERO;
        for tau in (0..2_000_000i64).step_by(997) {
            let t = pricing::touch_down(s, b, sig, tau).unwrap();
            assert!(t >= prev, "tau {tau} B {b}");
            prev = t;
        }
        let h = I80F48::from_num(200) - b;
        let (mut pd, mut pu) = (I80F48::ZERO, I80F48::ZERO);
        for i in 0..5_000i64 {
            let sg = I80F48::from_num(i) / I80F48::from_num(1_000); // 0 … 5
            let td = pricing::touch_down(s, b, sg, 86_400).unwrap();
            let tu = pricing::touch_up(s, h, sg, 86_400).unwrap();
            assert!(td >= pd && tu >= pu, "sigma {sg} B {b}");
            (pd, pu) = (td, tu);
        }
    }
}

// ---------------------------------------------------------------------------
// R7: Φ⁻¹ is monotone across the AS 241 branch points (|p − ½| = 0.425 and
// r = √(−ln p) = 5) and at every representable p in the far tails.
// ---------------------------------------------------------------------------
#[test]
fn inv_cdf_is_monotone_at_branch_points_and_in_the_tails() {
    let half = I80F48::from_num(0.5);
    let s1 = I80F48::from_num(0.425);
    let p5 = I80F48::from_num(1.3887943864964021e-11); // e^-25 (r = 5)
    let mut centres = vec![(half - s1, 2_000i128), (half + s1, 2_000), (p5, 3_000), (I80F48::ONE - p5, 3_000)];
    centres.push((i80(4_097), 4_096)); // every p in [2^-48, 2^-36]
    centres.push((I80F48::ONE - i80(4_097), 4_096));
    for (c, span) in centres {
        let mut prev = normal::norm_inv_cdf(i80(c.to_bits() - span)).unwrap();
        for d in (-span + 1)..=span {
            let x = normal::norm_inv_cdf(i80(c.to_bits() + d)).unwrap();
            assert!(x >= prev, "Φ⁻¹ not monotone at {}", i80(c.to_bits() + d));
            prev = x;
        }
    }
    // the extreme tails are exactly antisymmetric
    for k in 1..=4_096i128 {
        let p = i80(k);
        assert_eq!(normal::norm_inv_cdf(p).unwrap(), -normal::norm_inv_cdf(I80F48::ONE - p).unwrap());
    }
}

// ---------------------------------------------------------------------------
// R8: the cheap on-chain readers on the 216 extreme states (README "CU notes").
// ---------------------------------------------------------------------------
#[test]
fn cheap_price_readers_hold_on_extreme_states() {
    let d = load_json("pm_amm_extreme.json");
    let (mut wl, mut we, mut wr) = (0.0f64, 0.0f64, 0.0f64);
    let mut n = 0;
    for s in d["states"].as_object().unwrap().values() {
        let m = market_from_json(s);
        let now = si64(&s["now"]);
        let exact = quote::spot_price_lut(&m, now).unwrap();
        wl = wl.max((f(exact) - f(pool::spot_price_from_state_lut(&m).unwrap())).abs());
        we = we.max((f(exact) - f(pool::spot_price_from_state(&m).unwrap())).abs());
        let fr = quote::fresh(&m, now).unwrap();
        let (x, y) = pool::rescale_market_linear(&m, now).unwrap();
        for (a, b) in [(x, fr.reserve_yes()), (y, fr.reserve_no())] {
            if f(b) > 1e3 {
                wr = wr.max((f(a) - f(b)).abs() / f(b));
            }
        }
        n += 1;
    }
    println!("{n} extreme states: LUT reader ≤ {:.2} ulp, exact-Φ reader ≤ {we:.2e}, linear rescale ≤ {wr:.2e} relative", wl / ULP);
    assert_eq!(n, 216);
    assert!(wl <= 2.0 * ULP, "{wl}");
    assert!(we < 3e-12, "{we}");
    assert!(wr < 5e-6, "{wr}");
}

// ---------------------------------------------------------------------------
// R9: gross_for_net is the exact minimal gross input, everywhere.
// ---------------------------------------------------------------------------
#[test]
fn gross_for_net_is_minimal_everywhere() {
    let fee = pm_amm::fee_of;
    let check = |net: u64| match pool::gross_for_net(net) {
        Some(a) => {
            assert!(a - fee(a) >= net, "net {net}: {a}");
            assert!(a == 0 || (a - 1) - fee(a - 1) < net, "net {net}: {a} not minimal");
        }
        None => assert!(u64::MAX - fee(u64::MAX) < net, "net {net}: reachable but None"),
    };
    for net in 0..300_000u64 {
        check(net);
    }
    let top = u64::MAX - fee(u64::MAX);
    for net in [top - 2, top - 1, top, top + 1, u64::MAX - 1, u64::MAX] {
        check(net);
    }
    let mut r = Rng::new(9);
    for _ in 0..200_000 {
        check(r.next_u64() >> (r.next_u64() % 64));
    }
}

// ---------------------------------------------------------------------------
// Documented limits (not bugs): far barriers and absurd clocks.
// ---------------------------------------------------------------------------
#[test]
fn documented_limits() {
    // S/B ≥ 2^31: the touch formula's S/B term does not fit I32F96 → Overflow (the value
    // would be ≈ 0; real ladders have S/B ≤ 2.5)
    let s = I80F48::from_num(3_000_000_000u64);
    assert_eq!(pricing::touch_down(s, I80F48::ONE, I80F48::from_num(0.7), 86_400), Err(MathError::Overflow));
    assert_eq!(pricing::digital_below(s, I80F48::ONE, I80F48::from_num(0.7), 86_400), Ok(I80F48::ZERO));
}

// ---------------------------------------------------------------------------
// R10 (model, not code): the "rung is worth ≥ ½ at the touch" argument holds for DOWN
// barriers only. At an up touch (S = H) the mirror rung "S_T ≥ H" is worth Φ(−v/2) < ½,
// so 2X escrowed YES are worth 2Φ(−v/2)·X < X, and under GBM the up-touch odds exceed
// 2·D_H (m_GBM > 1), while for down barriers they are below 2·D_B (m_GBM < 1).
// ---------------------------------------------------------------------------
#[test]
fn up_barrier_rung_is_worth_less_than_half_at_the_touch() {
    let s = I80F48::from_num(100);
    println!("| σ | τ | distance | m_GBM down = touch/(2·D_B) | m_GBM up = touch/(2·D_H) | rung at an up touch, 2Φ(−v/2) |");
    println!("|---|---|---|---|---|---|");
    for (sigma, tau, dist) in [(0.7, 86_400i64, 0.08), (0.7, 187_200, 0.10), (0.7, 604_800, 0.15), (0.6, 3_456_000, 0.25), (1.2, 604_800, 0.20)] {
        let sg = I80F48::from_num(sigma);
        let b = I80F48::from_num(100.0 * (1.0 - dist));
        let h = I80F48::from_num(100.0 * (1.0 + dist));
        let v = pricing::total_vol(sg, tau).unwrap();
        let m_down = f(pricing::touch_down(s, b, sg, tau).unwrap()) / (2.0 * f(pricing::digital_below(s, b, sg, tau).unwrap()));
        let m_up = f(pricing::touch_up(s, h, sg, tau).unwrap()) / (2.0 * f(pricing::digital_above(s, h, sg, tau).unwrap()));
        // at the touch: S = H
        let at_up = pricing::digital_above_v(h, h, v).unwrap();
        let at_down = pricing::digital_below_v(b, b, v).unwrap();
        assert!(m_down < 1.0 && m_up > 1.0);
        assert!(at_up < I80F48::from_num(0.5) && at_down > I80F48::from_num(0.5));
        assert_eq!(at_up + at_down, I80F48::ONE); // Φ(−v/2) + Φ(v/2)
        println!("| {sigma} | {:.0} h | {:.0} % | {m_down:.4} | {m_up:.4} | {:.4}·X |", tau as f64 / 3600.0, dist * 100.0, 2.0 * f(at_up));
    }
}
