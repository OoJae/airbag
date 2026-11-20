//! Claim quotes, exact-output sizing, re-anchoring and the cheap on-chain
//! approximations, on real pm-AMM states (golden vectors) and the spike's seed table.

mod common;

use airbag_math::pm_amm::{self, quote, Direction, Guards, LpPosition, MarketState};
use airbag_math::{pool, premium, I80F48};
use common::*;

fn lifecycle_market_at_t0_plus_60() -> MarketState {
    let g = load_json("pm_amm_golden.json");
    let v = g["vectors"].as_array().unwrap().iter().find(|v| v["id"] == "swap/UsdcToYes/100000000@T0+60").unwrap().clone();
    market_from_json(&v["pre"]["market"])
}

/// The spike's seed-sizing table (host math, bit-exact with the program): USDC needed to
/// buy 2X YES 60 s after seeding D at P. `quote_exact_out` must find the same amounts.
#[test]
fn seed_sizing_table_is_reproduced_exactly() {
    let r = load_json("spike_results_subset.json");
    let mut n = 0;
    for row in r["seed_sizing_table"]["rows"].as_array().unwrap() {
        let bps = row["seed_bps"].as_u64().unwrap() as u16;
        let d = row["deposit_usdc"].as_u64().unwrap() * USDC;
        let mut m = MarketState::after_initialize(1, T0, T0 + 52 * 3600, bps);
        let mut lp = LpPosition::default();
        pm_amm::deposit(&mut m, &mut lp, T0, d).unwrap();
        let g = Guards { yes_supply: 0, no_supply: 0, vault_amount: d };
        for b in row["buys"].as_array().unwrap() {
            let x = b["cover_usdc"].as_u64().unwrap() * USDC;
            let q = quote::quote_exact_out(&m, T0 + 60, Direction::UsdcToYes, 2 * x, Some(&g), u64::MAX);
            match b.get("usdc_cost") {
                Some(c) => {
                    let want = (c.as_f64().unwrap() * 1e6).round() as u64;
                    assert_eq!(q.unwrap().amount_in, want, "bps {bps} D {d} X {x}");
                    n += 1;
                }
                None => assert!(q.is_err()),
            }
        }
    }
    println!("seed-sizing amounts reproduced: {n}");
    assert_eq!(n, 90, "{n} rows compared");
}

#[test]
fn claim_quote_is_minimal_and_consistent() {
    let m = lifecycle_market_at_t0_plus_60();
    let now = T0 + 60;
    let params = premium::PremiumParams::new(fx(1.25), fx(0.10), fx(0.005), 100_000);
    for cover in [5 * USDC, 50 * USDC, 100 * USDC, 250 * USDC] {
        let cq = premium::claim_quote(&m, now, cover, &params, None, u64::MAX).unwrap();
        // the quoted input yields at least 2X, one base unit less does not
        let s = quote::quote_swap(&m, now, Direction::UsdcToYes, cq.amount_in, None).unwrap();
        assert!(s.output >= 2 * cover && s.output == cq.tokens_out);
        let s1 = quote::quote_swap(&m, now, Direction::UsdcToYes, cq.amount_in - 1, None).unwrap();
        assert!(s1.output < 2 * cover);
        // p̄ = ⌈swap_in / 2X⌉ (charged per escrowed YES), and the fee is the program's
        let p_bits = ((cq.swap_in as u128) << 48).div_ceil(cq.tokens as u128);
        assert_eq!(cq.p_bar, I80F48::from_bits(p_bits as i128));
        assert!(I80F48::from_num(cover) * cq.p_bar * I80F48::from_num(2) >= I80F48::from_num(cq.swap_in));
        assert!(cq.p_bar >= I80F48::from_num(cq.swap_in) / I80F48::from_num(cq.tokens_out));
        assert_eq!(cq.fee_in, pm_amm::fee_of(cq.amount_in));
        assert!(cq.p_bar > cq.price_before && cq.p_bar < cq.price_after);
        // premium from the formula, and the reserve's share
        let direct = premium::claim_premium(cover, cq.p_bar, &params).unwrap();
        assert_eq!(direct, cq.premium);
        assert_eq!(cq.reserve_contribution, cq.premium.total as i128 - cq.amount_in as i128);
        assert!(cq.reserve_contribution > 0);
        println!(
            "X={:>4} USDC: amount_in {:.6} (fee {:.6}), p̄ {:.6}, spot {:.6}→{:.6}, premium {:.6}, to reserve {:.6}",
            cover / USDC,
            cq.amount_in as f64 / 1e6,
            cq.fee_in as f64 / 1e6,
            f(cq.p_bar),
            f(cq.price_before),
            f(cq.price_after),
            cq.premium.total as f64 / 1e6,
            cq.reserve_contribution as f64 / 1e6
        );
    }
    // with m = 1, λ = 0, e = 0, g = 0 the nominal-f formula under-collects the real fee
    let bare = premium::PremiumParams::new(I80F48::ONE, I80F48::ZERO, I80F48::ZERO, 0);
    let nominal = premium::PremiumParams { fee_rate: premium::PremiumParams::pm_amm_fee(), ..bare };
    let cq = premium::claim_quote(&m, now, 100 * USDC, &nominal, None, u64::MAX).unwrap();
    assert!(cq.reserve_contribution < 0, "2p̄·f < floor(A·2 %): {}", cq.reserve_contribution);
    // the exact rate f/(1−f) = 1/49 (the default of `new`) covers it, never by less than 0
    assert_eq!(bare.fee_rate, premium::PremiumParams::fee_rate_on_net());
    let cq2 = premium::claim_quote(&m, now, 100 * USDC, &bare, None, u64::MAX).unwrap();
    assert!((0..=2).contains(&cq2.reserve_contribution), "{}", cq2.reserve_contribution);
}

#[test]
fn claim_quote_fails_like_the_program() {
    let m = lifecycle_market_at_t0_plus_60();
    let params = premium::PremiumParams::new(I80F48::ONE, I80F48::ZERO, I80F48::ZERO, 0);
    // after expiry: MarketExpired from the program, surfaced through the quote
    let e = premium::claim_quote(&m, m.end_ts, USDC, &params, None, u64::MAX).unwrap_err();
    assert_eq!(e, premium::ClaimQuoteError::Quote(quote::QuoteError::PmAmm(pm_amm::PmAmmError::MarketExpired)));
    // a cap below the needed input
    let e = premium::claim_quote(&m, T0 + 60, 100 * USDC, &params, None, 1_000).unwrap_err();
    assert_eq!(e, premium::ClaimQuoteError::Quote(quote::QuoteError::Unreachable));
}

#[test]
fn reanchor_exact_never_crosses_and_is_maximal() {
    let m = lifecycle_market_at_t0_plus_60();
    let now = T0 + 60;
    let p0 = quote::spot_price_lut(&m, now).unwrap();
    for target in [fx(0.05), fx(0.08), fx(0.0995), fx(0.1005), fx(0.12), fx(0.2)] {
        let r = quote::reanchor_exact(&m, now, target, None, u64::MAX).unwrap();
        assert_eq!(r.price_before, p0);
        let up = target > p0;
        if r.amount_in > 0 {
            let p = r.price_after;
            assert!(if up { p <= target } else { p >= target }, "crossed: {p} vs {target}");
            let dir = r.direction.unwrap();
            assert_eq!(dir, if up { Direction::NoToYes } else { Direction::YesToNo });
            let next = quote::quote_swap(&m, now, dir, r.amount_in + 1, None).unwrap();
            assert!(if up { next.price_new > target } else { next.price_new < target }, "not maximal");
            // the continuous plan predicts the same size to ~1e-6
            let l = pm_amm::l_effective(m.l_zero(), m.end_ts - now).unwrap();
            let fr = quote::fresh(&m, now).unwrap();
            let plan = pool::reanchor_plan(fr.reserve_yes(), fr.reserve_no(), l, target).unwrap();
            let rel = (f(plan.amount_in) - r.amount_in as f64).abs() / r.amount_in as f64;
            assert!(rel < 1e-4, "plan {} vs exact {} ({rel:e})", plan.amount_in, r.amount_in);
        }
    }
    // inventory cap
    let r = quote::reanchor_exact(&m, now, fx(0.2), None, 1_000).unwrap();
    assert!(r.amount_in <= 1_000);
}

/// The cheap on-chain approximations against the exact replay, on every golden pre-state.
#[test]
fn cheap_price_and_rescale_track_the_exact_replay() {
    let g = load_json("pm_amm_golden.json");
    let mut worst_price = 0.0f64;
    let mut worst_lut = 0.0f64;
    let mut worst_rescale = 0.0f64;
    let mut n = 0;
    for v in g["vectors"].as_array().unwrap() {
        let pre = &v["pre"]["market"];
        if pre.is_null() {
            continue;
        }
        let m = market_from_json(pre);
        let now = si64(&v["clock"]["unix_timestamp"]);
        if m.resolved || m.l_zero == 0 || now >= m.end_ts || m.end_ts - m.last_accrual_ts <= 0 {
            continue;
        }
        let exact = quote::spot_price_lut(&m, now).unwrap();
        let cheap = pool::spot_price_from_state(&m).unwrap();
        worst_price = worst_price.max((f(exact) - f(cheap)).abs());
        let cheap_lut = pool::spot_price_from_state_lut(&m).unwrap();
        worst_lut = worst_lut.max((f(exact) - f(cheap_lut)).abs());
        let fr = quote::fresh(&m, now).unwrap();
        let (x, y) = pool::rescale_market_linear(&m, now).unwrap();
        for (a, b) in [(x, fr.reserve_yes()), (y, fr.reserve_no())] {
            if f(b) > 1e6 {
                worst_rescale = worst_rescale.max((f(a) - f(b)).abs() / f(b));
            }
        }
        n += 1;
    }
    println!(
        "{n} states: |spot_price_from_state − exact| ≤ {worst_price:.3e}; |spot_price_from_state_lut − exact| ≤ {worst_lut:.3e}; linear rescale rel. error ≤ {worst_rescale:.3e}"
    );
    assert!(n > 90);
    assert!(worst_price < 2e-11, "{worst_price}");
    assert!(worst_lut <= 2.0 * ULP, "{worst_lut}");
    assert!(worst_rescale < 1e-5, "{worst_rescale}");
}

/// On the program itself a USDC→YES output equals Δ(y − x) exactly, i.e. `q = L_eff·Δz`
/// with `P = Φ(z)`: the marginal impact of buy_claim's swap is `φ(z)/L_eff`.
#[test]
fn usdc_to_yes_output_is_the_change_in_y_minus_x() {
    let g = load_json("pm_amm_golden.json");
    let mut n = 0;
    for v in g["vectors"].as_array().unwrap() {
        if !v["instruction"].as_str().unwrap().starts_with("swap") || v["args"]["direction"] != "UsdcToYes" {
            continue;
        }
        let m = market_from_json(&v["pre"]["market"]);
        let now = si64(&v["clock"]["unix_timestamp"]);
        let fresh = quote::fresh(&m, now).unwrap();
        let s = quote::quote_swap(&m, now, Direction::UsdcToYes, su64(&v["args"]["amount_in"]), None).unwrap();
        let before = fresh.reserve_no() - fresh.reserve_yes();
        let after = s.y_new - s.x_new;
        let dq = after - before; // exact in fixed point
        assert_eq!(dq.floor().to_num::<u64>(), s.output, "{}", v["id"]);
        n += 1;
    }
    assert!(n >= 17);
}
