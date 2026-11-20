//! Second adversarial review (REVIEW.md, "Second pass"): regressions R11–R16. The pm-AMM
//! states are built on the bit-exact replica (`tests/golden.rs`, `tests/extreme.rs`).

mod common;

use airbag_math::pm_amm::{self, quote, Direction, LpPosition, MarketState};
use airbag_math::{premium, vol, MathError, I80F48};
use common::*;

fn seeded(bps: u16, dur: i64, dep: u64) -> MarketState {
    let mut m = MarketState::after_initialize(1, T0, T0 + dur, bps);
    let mut lp = LpPosition::default();
    pm_amm::deposit(&mut m, &mut lp, T0, dep).unwrap();
    m
}

/// A pool one hour after seeding, accrued to `now`, after a 1-unit trade (pm-AMM depth
/// bound, reported privately; see the seed cap), so the comparisons below isolate the
/// effect under test.
fn settled(bps: u16, seed: u64, now: i64) -> MarketState {
    let mut m = quote::fresh(&seeded(bps, 52 * 3600, seed), now).unwrap();
    let _ = pm_amm::swap(&mut m, now, Direction::NoToYes, 1, 0, None);
    m
}

/// The pool's Gaussian score `(y − x)/L_eff(last_accrual_ts)`, as the buy gate reads it
/// (airbag_guard `pool_z`).
fn pool_z(m: &MarketState) -> f64 {
    let l = airbag_math::pool::l_eff(m.l_zero(), m.end_ts - m.last_accrual_ts).unwrap();
    f((m.reserve_no() - m.reserve_yes()) / l)
}

struct Sandwich {
    /// premium and reserve contribution of the honest buy
    honest: (u64, i128),
    /// the same for the sandwiched buy
    attack: (u64, i128),
    /// the buyer's gain over the honest buy, in USDC base units (tokens marked at the
    /// final pool price)
    advantage: f64,
    /// |final reserves − honest final reserves|, base units
    pool_gap: f64,
    /// the pool's z move before the buy
    dz: f64,
    /// honest p̄ and the pre-trade LUT price
    p_bar_honest: f64,
    p0: f64,
}

/// Honest `claim_quote` + buy versus: `YesToNo` that lowers the pool's z by `dz`, the buy,
/// then `NoToYes` back to the honest post-buy price, all in the same second.
/// `floor`: price the loading with `claim_quote_floored(p_floor = pre-trade price)`.
fn sandwich(bps: u16, seed: u64, dz: f64, x: u64, params: &premium::PremiumParams, floor: bool) -> Sandwich {
    let now = T0 + 3600;
    let base = settled(bps, seed, now);
    let p0 = quote::spot_price_lut(&base, now).unwrap(); // the pool sits at the anchor
    let pf = if floor { p0 } else { I80F48::ZERO };
    let qa = premium::claim_quote_floored(&base, now, x, params, pf, None, u64::MAX).unwrap();
    let mut sa = base.clone();
    let swa = pm_amm::swap(&mut sa, now, Direction::UsdcToYes, qa.amount_in, 2 * x, None).unwrap();
    let pa = quote::spot_price_lut(&sa, now).unwrap();

    let z0 = pool_z(&base);
    let target = pm_amm::cdf_lut(I80F48::from_num(z0 - dz));
    let r1 = quote::reanchor_exact(&base, now, target, None, u64::MAX >> 8).unwrap();
    let mut s1 = base.clone();
    let sw1 = pm_amm::swap(&mut s1, now, Direction::YesToNo, r1.amount_in, 0, None).unwrap();
    let qb = premium::claim_quote_floored(&s1, now, x, params, pf, None, u64::MAX).unwrap();
    let mut s2 = s1.clone();
    let swb = pm_amm::swap(&mut s2, now, Direction::UsdcToYes, qb.amount_in, 2 * x, None).unwrap();
    let r3 = quote::reanchor_exact(&s2, now, pa, None, u64::MAX >> 8).unwrap();
    let mut s3 = s2.clone();
    let sw3 = pm_amm::swap(&mut s3, now, Direction::NoToYes, r3.amount_in, 0, None).unwrap();

    let pfin = f(quote::spot_price_lut(&s3, now).unwrap());
    let honest_tokens = (swa.output - 2 * x) as f64 * pfin;
    let attack_yes = sw3.output as f64 + (swb.output - 2 * x) as f64 - r1.amount_in as f64;
    let attack_no = sw1.output as f64 - r3.amount_in as f64;
    let attack_tokens = attack_yes * pfin + attack_no * (1.0 - pfin);
    Sandwich {
        honest: (qa.premium.total, qa.reserve_contribution),
        attack: (qb.premium.total, qb.reserve_contribution),
        advantage: (qa.premium.total as f64 - qb.premium.total as f64) + (attack_tokens - honest_tokens),
        pool_gap: (f(s3.reserve_yes()) - f(sa.reserve_yes())).abs().max((f(s3.reserve_no()) - f(sa.reserve_no())).abs()),
        dz: z0 - pool_z(&s1),
        p_bar_honest: f(qa.p_bar),
        p0: f(p0),
    }
}

// ---------------------------------------------------------------------------
// R11 (F7): the loading priced on the buyer's own fill can be shrunk with a fee-free
// self-sandwich that stays inside the stale-pool z-band; flooring p̄ at the anchor
// removes the gain.
// ---------------------------------------------------------------------------
#[test]
fn self_sandwich_shrinks_the_loading_and_the_anchor_floor_removes_it() {
    let params = premium::PremiumParams::new(I80F48::from_num(1.25), I80F48::from_num(0.10), I80F48::ZERO, 0);
    let x = 100 * USDC;
    let mf = 1.25 * 1.10;
    println!("| rung | seed | z move | reserve, honest | reserve, sandwiched | cut | sandwiched, floored | (m(1+λ)−1)·2X·D* | buyer gain, floored |");
    println!("|---|---|---|---|---|---|---|---|---|");
    for bps in [100u16, 300, 1000, 2500, 3500] {
        for seed in [1_000 * USDC, 10_000 * USDC] {
            for dz in [0.05, 0.1, 0.2] {
                let s = sandwich(bps, seed, dz, x, &params, false);
                // the pool ends where the honest buy leaves it: the vault's LP is unaffected
                assert!(s.pool_gap < 200.0, "bps {bps}: pool gap {}", s.pool_gap);
                assert!((s.dz - dz).abs() < 0.01, "bps {bps}: moved {} not {dz}", s.dz);
                // the sandwich lowers the reserve's share and the buyer collects it
                let cut = (s.honest.1 - s.attack.1) as f64 / s.honest.1 as f64;
                assert!(cut > 0.04 * dz / 0.05, "bps {bps} seed {seed} dz {dz}: cut {cut}");
                assert!(s.advantage > 0.9 * (s.honest.1 - s.attack.1) as f64, "bps {bps}: {}", s.advantage);
                // floored at the anchor: the loading never falls below the plan's loading at
                // the anchor, (m(1+λ) − 1)·2X·D*, and what is left for the buyer is at most the
                // loading and fee terms on the honest buy's own price impact,
                // 2X·(p̄ − D*)·(m(1+λ) − 1 + f)
                let fl = sandwich(bps, seed, dz, x, &params, true);
                assert_eq!(fl.honest, s.honest, "the floor changes nothing for an honest buy at the anchor");
                let anchor_loading = (mf - 1.0) * 2.0 * x as f64 * fl.p0;
                assert!(fl.attack.1 as f64 >= anchor_loading - 2.0, "bps {bps} dz {dz}: floored reserve {} < {anchor_loading}", fl.attack.1);
                assert!(fl.attack.1 >= s.attack.1);
                let impact_share = 2.0 * x as f64 * (fl.p_bar_honest - fl.p0) * (mf - 1.0 + 1.0 / 49.0);
                assert!(fl.advantage <= impact_share + 2.0, "bps {bps} dz {dz}: floored gain {} > {impact_share}", fl.advantage);
                if seed == 10_000 * USDC {
                    println!(
                        "| {:.0} % | ${} | {dz} | {:.3} | {:.3} | {:.1} % | {:.3} | {:.3} | {:.3} |",
                        bps as f64 / 100.0,
                        seed / USDC,
                        s.honest.1 as f64 / 1e6,
                        s.attack.1 as f64 / 1e6,
                        100.0 * cut,
                        fl.attack.1 as f64 / 1e6,
                        anchor_loading / 1e6,
                        fl.advantage / 1e6
                    );
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// R12: the floored premium is the plain one when the floor is not binding, never
// smaller, and keeps the reserve contribution non-negative on every fixture state.
// ---------------------------------------------------------------------------
#[test]
fn floored_premium_contract() {
    let params = premium::PremiumParams::new(I80F48::from_num(1.3), I80F48::from_num(0.07), I80F48::from_num(0.004), 100_000);
    let mut r = Rng::new(11);
    for _ in 0..20_000 {
        let cover = r.next_u64() >> (r.next_u64() % 64);
        let p = I80F48::from_bits(1 + (r.next_u64() as i128 & ((1 << 48) - 1)));
        let pf = I80F48::from_bits(r.next_u64() as i128 & ((1 << 48) - 1));
        let plain = premium::claim_premium(cover, p, &params);
        assert_eq!(premium::claim_premium_floored(cover, p, I80F48::ZERO, &params), plain);
        assert_eq!(premium::claim_premium_floored(cover, p, p, &params), plain);
        if let (Ok(a), Ok(b)) = (plain, premium::claim_premium_floored(cover, p, pf, &params)) {
            assert!(b.total >= a.total);
            assert_eq!((b.pool_cost, b.fee, b.event, b.gas), (a.pool_cost, a.fee, a.event, a.gas));
            if pf <= p {
                assert_eq!(a, b);
            }
        }
        // the floor binds: with no fee term, the floored premium at (p̄, p_floor > p̄) is the
        // plain premium at p_floor
        let no_fee = premium::PremiumParams { fee_rate: I80F48::ZERO, ..params };
        if pf > p {
            let fl = premium::claim_premium_floored(cover, p, pf, &no_fee).map(|b| b.total);
            assert_eq!(fl, premium::claim_premium(cover, pf, &no_fee).map(|b| b.total));
        }
    }
    for bad in [-I80F48::DELTA, I80F48::ONE + I80F48::DELTA, I80F48::MIN, I80F48::MAX] {
        assert_eq!(premium::claim_premium_floored(1, I80F48::from_num(0.1), bad, &params), Err(MathError::InvalidInput));
    }
    // on the replica: the contribution stays ≥ 0 and the floor only adds to it
    let bare = premium::PremiumParams::new(I80F48::ONE, I80F48::ZERO, I80F48::ZERO, 0);
    let mut n = 0;
    for bps in [100u16, 500, 1000, 3500, 9000] {
        let now = T0 + 3600;
        let m = settled(bps, 10_000 * USDC, now);
        // (covers ≥ 1 USDC: below that, some pools can need p̄ > 1, REVIEW.md P5, and
        // the programs enforce a minimum cover)
        for cover in [1_000_000u64, 10_000_000, 50_000_000] {
            let q = premium::claim_quote(&m, now, cover, &bare, None, u64::MAX).unwrap();
            for fl in [0.0, 0.001, f(q.p_bar) * 0.99, f(q.p_bar), f(q.p_bar) * 1.01, 0.5, 1.0] {
                let fl = I80F48::from_num(fl).min(I80F48::ONE);
                let qf = premium::claim_quote_floored(&m, now, cover, &bare, fl, None, u64::MAX).unwrap();
                assert_eq!((qf.amount_in, qf.tokens_out, qf.p_bar), (q.amount_in, q.tokens_out, q.p_bar));
                assert!(qf.reserve_contribution >= q.reserve_contribution && qf.reserve_contribution >= 0);
                n += 1;
            }
        }
    }
    assert_eq!(n, 105);
}

// ---------------------------------------------------------------------------
// R13 (P6): the EWMA sampler. Its update is ≈ var + (ln2/h)·(r²·year − var·Δt), so with
// contiguous intervals it tracks realised quadratic variation, and choosing *when* to
// sample (a stopping time) cannot bias it (Wald: E[r²] = σ²·E[Δt]). Choosing *which* past
// print to post (hindsight over the freshness window) can: the deployed rungs program
// accepts any fresh print ≥ 60 s after the last sample, from the last 30 s.
// ---------------------------------------------------------------------------
#[test]
fn ewma_sampler_resists_stopping_times_but_not_hindsight() {
    let sigma = 0.7f64;
    let h = 6 * 3600i64;
    let secs = 3 * 86_400usize;
    let mut r = Rng::new(2026);
    let mut ln_s = vec![0.0f64; secs + 1];
    for t in 1..=secs {
        ln_s[t] = ln_s[t - 1] + r.normal() * sigma / (31_536_000f64).sqrt();
    }
    let price = |t: usize| I80F48::from_num(100.0 * ln_s[t].exp());
    let var0 = I80F48::from_num(sigma * sigma);
    // time-weighted mean σ after a 1-day burn-in
    let run = |pick: &dyn Fn(usize, I80F48) -> (usize, usize)| -> f64 {
        let (mut last, mut var) = (0usize, var0);
        let (mut acc, mut w) = (0.0f64, 0.0f64);
        loop {
            let (lo, hi) = pick(last, var);
            if hi > secs {
                break;
            }
            // post the print in [lo, hi] that the strategy prefers: the lowest new variance
            let (mut best_t, mut best) = (lo, I80F48::MAX);
            for t in lo..=hi {
                let v = vol::ewma_variance_update(var, price(last), price(t), (t - last) as i64, h).unwrap();
                if v < best {
                    (best_t, best) = (t, v);
                }
            }
            if last > 86_400 {
                acc += f(var) * (best_t - last) as f64;
                w += (best_t - last) as f64;
            }
            (last, var) = (best_t, best);
        }
        (acc / w).sqrt() / sigma
    };
    // honest grid: exactly the first print at or after last + 60 (no choice)
    let honest = run(&|last, _| (last + 60, last + 60));
    // stopping time: sample at the first second ≥ 60 s where the 1-print return is small
    // (the choice uses only the past), else at 600 s
    let stopping = run(&|last, var| {
        let lim = (f(var) * 60.0 / 31_536_000.0).sqrt() * 0.5;
        let mut t = last + 60;
        while t < last + 600 && t <= secs && (ln_s[t] - ln_s[last]).abs() > lim {
            t += 1;
        }
        (t, t)
    });
    // hindsight: at last + 90, the best print of the last 30 s (all ≥ last + 60)
    let hindsight = run(&|last, _| (last + 60, last + 90));
    println!("σ̂/σ: honest {honest:.3}, stopping-time sampler {stopping:.3}, hindsight picker {hindsight:.3}");
    assert!((honest - 1.0).abs() < 0.08, "{honest}");
    assert!((stopping - 1.0).abs() < 0.10, "{stopping}");
    assert!(hindsight < 0.85, "{hindsight}");
}

// ---------------------------------------------------------------------------
// R14: rounding never pays for splitting. A trade split into k pieces, then undone in
// one piece, never returns more than went in; k USDC→YES buys never mint more YES than
// one buy of the same total (after a 1-unit trade).
// ---------------------------------------------------------------------------
#[test]
fn splitting_trades_never_beats_one_trade() {
    let now = T0 + 3600;
    let (mut cases, mut best) = (0, i128::MIN);
    for bps in [100u16, 500, 1000, 2500, 5000, 9900] {
        for seed in [1_000 * USDC, 1_000_000 * USDC] {
            let mut base = settled(bps, seed, now);
            let _ = pm_amm::swap(&mut base, now, Direction::YesToNo, 1, 0, None);
            for total in [10_000u64, 1_000_000, 100_000_000] {
                for k in [2u64, 7, 50] {
                    for (d1, d2) in [(Direction::NoToYes, Direction::YesToNo), (Direction::YesToNo, Direction::NoToYes)] {
                        let mut m = base.clone();
                        let piece = total / k;
                        let got: Option<u64> = (0..k).map(|_| pm_amm::swap(&mut m, now, d1, piece, 0, None).ok().map(|s| s.output)).sum();
                        let Some(got) = got.filter(|g| *g > 0) else { continue };
                        let Ok(back) = pm_amm::swap(&mut m, now, d2, got, 0, None) else { continue };
                        best = best.max(back.output as i128 - (piece * k) as i128);
                        cases += 1;
                    }
                }
                // (on some pools a very small buy mints nothing: InsufficientOutput,
                // REVIEW.md P5; those sizes are skipped)
                let Ok(one) = pm_amm::swap(&mut base.clone(), now, Direction::UsdcToYes, total, 0, None) else { continue };
                for k in [2u64, 10] {
                    let mut m = base.clone();
                    let split: Option<u64> = (0..k).map(|_| pm_amm::swap(&mut m, now, Direction::UsdcToYes, total / k, 0, None).ok().map(|s| s.output)).sum();
                    if let Some(split) = split {
                        assert!(split <= one.output, "bps {bps} total {total} k {k}: {split} > {}", one.output);
                    }
                }
            }
        }
    }
    println!("{cases} split round trips; best gain {best} base units");
    assert!(cases > 150);
    assert!(best <= 0, "a split round trip gained {best}");
}

// ---------------------------------------------------------------------------
// R15: the program's LUT Φ (what `*_lut`, `spot_price_from_state_lut` and every swap use)
// is monotone at fine resolution: every 2⁻¹⁶ step over [−6, 6] and every ulp within ±256
// of each of the 2,049 grid nodes.
// ---------------------------------------------------------------------------
#[test]
fn lut_cdf_is_monotone_at_fine_resolution() {
    let step = 1i128 << 32; // 2^-16
    let (lo, hi) = (-(6i128 << 48) - (1 << 40), (6i128 << 48) + (1 << 40));
    let mut prev = pm_amm::cdf_lut(I80F48::from_bits(lo));
    let mut b = lo + step;
    while b <= hi {
        let v = pm_amm::cdf_lut(I80F48::from_bits(b));
        assert!(v >= prev, "cdf_lut decreases at {}", I80F48::from_bits(b));
        prev = v;
        b += step;
    }
    for i in 0..=2048i128 {
        let c = (-(6i128 << 48)) + i * ((12i128 << 48) / 2048);
        let mut prev = pm_amm::cdf_lut(I80F48::from_bits(c - 257));
        for d in -256..=256i128 {
            let v = pm_amm::cdf_lut(I80F48::from_bits(c + d));
            assert!(v >= prev, "cdf_lut decreases at node {i} {d:+} ulp");
            prev = v;
        }
    }
}

// R16 is withheld until the pm-AMM maintainers have responded to a private report; it will
// be published afterwards.
