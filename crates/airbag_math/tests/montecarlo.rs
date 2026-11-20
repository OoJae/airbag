//! Reflection-principle prices against Monte Carlo.
//!
//! Driftless GBM (`dS = σ S dW`, i.e. `ln S` has drift −σ²/2) is simulated in log space
//! with a few steps per path; between steps, a touch is sampled with the exact
//! Brownian-bridge crossing probability `exp(−2(x_i − b)(x_{i+1} − b)/(σ²Δt))`, so the
//! estimator is unbiased for continuous monitoring. Each estimate must lie within 4.5
//! standard errors of the fixed-point formula. Deterministic seed.

mod common;

use airbag_math::{pricing, I80F48};
use common::*;

/// Mean and standard error of one per-path estimator.
#[derive(Clone, Copy, Default)]
struct Est {
    sum: f64,
    sum_sq: f64,
}
impl Est {
    fn add(&mut self, x: f64) {
        self.sum += x;
        self.sum_sq += x * x;
    }
    fn mean(&self, n: f64) -> f64 {
        self.sum / n
    }
    fn se(&self, n: f64) -> f64 {
        let m = self.mean(n);
        ((self.sum_sq / n - m * m).max(0.0) / n).sqrt().max(1.0 / n)
    }
}

struct Mc {
    touch: Est,
    below: Est,
    put_over_b: Est,
    above: Est,
    call_over_h: Est,
    /// per path: 2·1{S_T ≤ K} − (K − S_T)⁺/K  (down)  or  2·1{S_T > K} + (S_T − K)⁺/K  (up)
    identity: Est,
    n: f64,
}

/// `down = true`: barrier below the spot. Returns frequencies for the barrier `k`.
#[allow(clippy::too_many_arguments)]
fn simulate(s0: f64, k: f64, sigma: f64, tau_secs: f64, down: bool, n: usize, steps: usize, seed: u64) -> Mc {
    let t = tau_secs / 31_536_000.0;
    let dt = t / steps as f64;
    let sd = sigma * dt.sqrt();
    let drift = -0.5 * sigma * sigma * dt;
    let b = (k / s0).ln();
    let mut r = Rng::new(seed);
    let mut mc = Mc {
        touch: Est::default(),
        below: Est::default(),
        put_over_b: Est::default(),
        above: Est::default(),
        call_over_h: Est::default(),
        identity: Est::default(),
        n: n as f64,
    };
    for _ in 0..n {
        let mut x = 0.0f64;
        let mut hit = false;
        for _ in 0..steps {
            let x1 = x + drift + sd * r.normal();
            if !hit {
                let (a1, a2) = if down { (x - b, x1 - b) } else { (b - x, b - x1) };
                if a2 <= 0.0 {
                    hit = true;
                } else {
                    let p = (-2.0 * a1 * a2 / (sigma * sigma * dt)).exp();
                    if r.uniform() < p {
                        hit = true;
                    }
                }
            }
            x = x1;
        }
        let st = s0 * x.exp();
        let is_below = st <= k;
        let put = if is_below { (k - st) / k } else { 0.0 };
        let call = if is_below { 0.0 } else { (st - k) / k };
        mc.touch.add(hit as u8 as f64);
        mc.below.add(is_below as u8 as f64);
        mc.above.add((!is_below) as u8 as f64);
        mc.put_over_b.add(put);
        mc.call_over_h.add(call);
        mc.identity.add(if down { 2.0 * is_below as u8 as f64 - put } else { 2.0 * (!is_below) as u8 as f64 + call });
    }
    mc
}

fn within(name: &str, mc: f64, model: f64, se: f64) {
    let z = (mc - model) / se;
    println!("{name:<44} model {model:.6}  MC {mc:.6}  z = {z:+.2}");
    assert!(z.abs() <= 4.5, "{name}: MC {mc} vs model {model} ({z:+.2} SE)");
}

#[test]
fn touch_and_digital_prices_match_monte_carlo() {
    // (spot, barrier, σ, τ seconds, down?)  — includes champion.md's three checked cases
    let cases = [
        (100.0, 92.0, 0.70, 86_400.0, true),
        (100.0, 85.0, 0.70, 604_800.0, true),
        (100.0, 99.4, 0.70, 3_600.0, true),
        (100.0, 90.0, 0.55, 187_200.0, true),
        (100.0, 112.0, 0.60, 259_200.0, false),
        (100.0, 130.0, 0.90, 2_592_000.0, false),
    ];
    let n = 320_000;
    for (i, &(s, k, sigma, tau, down)) in cases.iter().enumerate() {
        let mc = simulate(s, k, sigma, tau, down, n, 12, 1000 + i as u64);
        let (sf, kf, sg) = (fx(s), fx(k), fx(sigma));
        let label = format!("{} S={s} K={k} σ={sigma} τ={}h", if down { "down" } else { "up" }, tau / 3600.0);
        if down {
            let t = f(pricing::touch_down(sf, kf, sg, tau as i64).unwrap());
            let d = f(pricing::digital_below(sf, kf, sg, tau as i64).unwrap());
            let v = pricing::total_vol(sg, tau as i64).unwrap();
            let p = f(pricing::put_over_strike_v(sf, kf, v).unwrap());
            let n = mc.n;
            within(&format!("{label} touch"), mc.touch.mean(n), t, mc.touch.se(n));
            within(&format!("{label} close-below D*"), mc.below.mean(n), d, mc.below.se(n));
            within(&format!("{label} Put/B"), mc.put_over_b.mean(n), p, mc.put_over_b.se(n));
            // reflection identity on the simulated paths: touch = 2·D − Put/B
            within(&format!("{label} 2D−Put/B (MC) vs touch"), mc.identity.mean(n), t, mc.identity.se(n));
            assert!(t <= 2.0 * d + 1e-12, "touch ≤ 2·D_B under driftless GBM");
        } else {
            let t = f(pricing::touch_up(sf, kf, sg, tau as i64).unwrap());
            let d = f(pricing::digital_above(sf, kf, sg, tau as i64).unwrap());
            let v = pricing::total_vol(sg, tau as i64).unwrap();
            let c = f(pricing::call_over_strike_v(sf, kf, v).unwrap());
            let n = mc.n;
            within(&format!("{label} touch"), mc.touch.mean(n), t, mc.touch.se(n));
            within(&format!("{label} close-above"), mc.above.mean(n), d, mc.above.se(n));
            within(&format!("{label} Call/H"), mc.call_over_h.mean(n), c, mc.call_over_h.se(n));
            within(&format!("{label} 2D+Call/H (MC) vs touch"), mc.identity.mean(n), t, mc.identity.se(n));
            assert!(t >= 2.0 * d - 1e-12, "up touch ≥ 2·D_H under driftless GBM");
        }
    }
}

#[test]
fn digital_at_the_moment_of_touch_is_phi_of_half_v() {
    // Start exactly at the barrier: P(S_T ≤ B) = Φ(v/2) ≥ ½.
    for (i, &(sigma, tau)) in [(0.7, 86_400.0), (1.2, 604_800.0), (0.3, 3_600.0)].iter().enumerate() {
        let mc = simulate(100.0, 100.0, sigma, tau, true, 200_000, 1, 77 + i as u64);
        let v = pricing::total_vol(fx(sigma), tau as i64).unwrap();
        let model = f(pricing::digital_at_touch_v(v).unwrap());
        assert!(model >= 0.5);
        within(&format!("at-touch D_B σ={sigma} τ={}h", tau / 3600.0), mc.below.mean(mc.n), model, mc.below.se(mc.n));
        assert_eq!(pricing::digital_at_touch_v(v).unwrap(), pricing::digital_below_v(fx(100.0), fx(100.0), v).unwrap());
    }
    let _ = I80F48::ZERO;
}
