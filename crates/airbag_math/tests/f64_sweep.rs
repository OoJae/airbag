//! Measured maximum absolute and relative error of every public real-valued function
//! against its f64 reference, over the same wide ranges as the property tests
//! (`tests/props.rs`, `tests/vol.rs`), on a fixed deterministic sample (xoshiro256**,
//! seed `SEED`). The numbers are reproducible run to run, and each row asserts the bound
//! printed in the README ("Error bounds" → "Against f64 over the property-test ranges").
//!
//! The f64 references carry their own error (≈ 2⁻⁵³ relative per operation, more for
//! compositions such as `d1` at tiny `v`, where `ln(S/B)` rounding is amplified by
//! `1/v`). These figures therefore bound `|ours − f64|`, not the exact error; the exact
//! error, in ulps, is in `tests/accuracy.rs` (80-digit references).
//!
//! Columns:
//! - absolute error is taken where `|ref| ≤ 8`: there f64 resolves ≤ 2⁻⁵⁰, finer than the
//!   2⁻⁴⁸ fixed-point ulp, so the column measures this crate rather than the reference;
//! - relative error is taken where `|ref| ≥ 10⁻²` (the 1–35 % sales range and every large
//!   output). Below that, fixed point has absolute rather than relative resolution: the
//!   relative error is at most the absolute error over `|ref|` (≈ 1.8·10⁻⁹ at 10⁻⁶).
//!
//! Pool rows are normalised by `L` (reserves, value and costs are all proportional to it).
//!
//! `cargo test --test f64_sweep -- --nocapture` prints the table.
//! `AIRBAG_SWEEP_POINTS=N` overrides the sample size of every row.

mod common;

use airbag_math::{elem, normal, pool, pricing, vol, I80F48};
use common::*;

/// "AIRBAG" in ASCII.
const SEED: u64 = 0x4149_5242_4147;
const YEAR: f64 = 31_536_000.0;
/// Relative error is measured where `|ref| ≥ REL_FLOOR`.
const REL_FLOOR: f64 = 1e-2;

fn points(default: usize) -> usize {
    std::env::var("AIRBAG_SWEEP_POINTS").ok().and_then(|s| s.parse().ok()).unwrap_or(default)
}

struct Row {
    name: &'static str,
    range: &'static str,
    n: usize,
    max_abs: f64,
    worst_abs: String,
    max_rel: f64,
    worst_rel: String,
    /// asserted bounds (the README figures)
    bound_abs: f64,
    bound_rel: f64,
}

impl Row {
    fn new(name: &'static str, range: &'static str, bound_abs: f64, bound_rel: f64) -> Row {
        Row {
            name,
            range,
            n: 0,
            max_abs: 0.0,
            worst_abs: String::new(),
            max_rel: 0.0,
            worst_rel: String::new(),
            bound_abs,
            bound_rel,
        }
    }

    fn add(&mut self, ours: f64, reference: f64, input: impl Fn() -> String) {
        self.n += 1;
        let e = (ours - reference).abs();
        if reference.abs() <= 8.0 && e > self.max_abs {
            self.max_abs = e;
            self.worst_abs = format!("{}: ours {ours:e} ref {reference:e}", input());
        }
        if reference.abs() >= REL_FLOOR {
            let rel = e / reference.abs();
            if rel > self.max_rel {
                self.max_rel = rel;
                self.worst_rel = format!("{}: ours {ours:e} ref {reference:e}", input());
            }
        }
    }

    fn print(&self) {
        // bounds of a few ulps are shown in ulps, the analytic ones (LUT, rescale) as numbers
        let bound_abs = if self.bound_abs <= 16.0 * ULP {
            format!("{} ulp", self.bound_abs / ULP)
        } else {
            format!("{:.2e}", self.bound_abs)
        };
        println!(
            "| `{}` | {} | {} | {:.2e} | {:.2} | {:.2e} | {} / {:.0e} |",
            self.name,
            self.range,
            self.n,
            self.max_abs,
            self.max_abs / ULP,
            self.max_rel,
            bound_abs,
            self.bound_rel
        );
    }

    fn check(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.max_abs > self.bound_abs {
            out.push(format!("{}: abs {:e} > {:e} at {}", self.name, self.max_abs, self.bound_abs, self.worst_abs));
        }
        if self.max_rel > self.bound_rel {
            out.push(format!("{}: rel {:e} > {:e} at {}", self.name, self.max_rel, self.bound_rel, self.worst_rel));
        }
        out
    }
}

// ---------------------------------------------------------------------------
// sampling helpers
// ---------------------------------------------------------------------------

fn u128_of(rng: &mut Rng) -> u128 {
    ((rng.next_u64() as u128) << 64) | rng.next_u64() as u128
}

/// Uniform in `[lo, hi)`.
fn uni_bits(rng: &mut Rng, lo: i128, hi: i128) -> i128 {
    let span = (hi - lo) as u128;
    lo + (u128_of(rng) % span) as i128
}

fn uni(rng: &mut Rng, lo: f64, hi: f64) -> f64 {
    lo + rng.uniform() * (hi - lo)
}

/// Keep at most 53 significant bits, so the f64 reference sees exactly the same input.
fn exact53(b: i128) -> i128 {
    let a = b.unsigned_abs();
    let len = 128 - a.leading_zeros();
    if len <= 53 {
        return b;
    }
    let drop = len - 53;
    let a2 = ((a >> drop) << drop) as i128;
    if b < 0 {
        -a2
    } else {
        a2
    }
}

fn i80(bits: i128) -> I80F48 {
    I80F48::from_bits(bits)
}

/// Positive magnitudes spread over (0, 2⁷⁸): random 126-bit pattern shifted right by a
/// uniform amount (the `ln`/`sqrt` property-test distribution), then exact in f64.
fn wide_positive(rng: &mut Rng) -> i128 {
    let bits = (u128_of(rng) & ((1u128 << 126) - 1)) as i128;
    let shift = (rng.next_u64() % 126) as u32;
    exact53((bits >> shift).max(1))
}

/// g(u) = u·Φ(u) + φ(u).
fn g_ref(u: f64) -> f64 {
    u * ref_cdf(u) + ref_pdf(u)
}

// ---------------------------------------------------------------------------
// the sweep
// ---------------------------------------------------------------------------

#[test]
fn errors_against_f64_over_property_test_ranges() {
    let mut rng = Rng::new(SEED);
    let mut rows: Vec<Row> = Vec::new();

    // ---- elementary ----
    let n = points(50_000);
    let mut r = Row::new("exp", "x ∈ [−34, 54.75]", 1.0 * ULP, 4e-13);
    for _ in 0..n {
        let x = i80(exact53(uni_bits(&mut rng, -34i128 << 48, (5475i128 << 48) / 100)));
        r.add(f(elem::exp(x).unwrap()), f(x).exp(), || format!("x={x}"));
    }
    rows.push(r);

    let mut r = Row::new("ln", "x ∈ (0, 2⁷⁸)", 1.0 * ULP, 4e-13);
    for _ in 0..n {
        let x = i80(wide_positive(&mut rng));
        r.add(f(elem::ln(x).unwrap()), f(x).ln(), || format!("x={x}"));
    }
    rows.push(r);

    let mut r = Row::new("sqrt", "x ∈ [0, 2⁷⁸)", 1.5 * ULP, 8e-13);
    for _ in 0..n {
        let x = i80(wide_positive(&mut rng));
        r.add(f(elem::sqrt(x).unwrap()), f(x).sqrt(), || format!("x={x}"));
    }
    rows.push(r);

    // ---- normal ----
    let z_sample = |rng: &mut Rng| -> I80F48 {
        let (lo, hi) = if rng.next_u64() & 1 == 0 { (-40i128 << 48, 40i128 << 48) } else { (-9i128 << 48, 9i128 << 48) };
        i80(exact53(uni_bits(rng, lo, hi)))
    };
    let mut rp = Row::new("norm_pdf", "z ∈ [−40, 40] (half in [−9, 9])", 1.0 * ULP, 4e-13);
    let mut rc = Row::new("norm_cdf", "z ∈ [−40, 40] (half in [−9, 9])", 1.0 * ULP, 4e-13);
    for _ in 0..n {
        let z = z_sample(&mut rng);
        rp.add(f(normal::norm_pdf(z)), ref_pdf(f(z)), || format!("z={z}"));
        rc.add(f(normal::norm_cdf(z)), ref_cdf(f(z)), || format!("z={z}"));
    }
    rows.push(rp);
    rows.push(rc);

    let mut r = Row::new("norm_inv_cdf", "p ∈ [2⁻⁴⁸, 1 − 2⁻⁴⁸], log-spread, both tails", 1.5 * ULP, 4e-13);
    for _ in 0..points(20_000) {
        let bits = uni_bits(&mut rng, 1, 1i128 << 48);
        let shift = (rng.next_u64() % 48) as u32;
        let mut pb = (bits >> shift).max(1);
        if rng.next_u64() & 1 == 1 {
            pb = (1i128 << 48) - pb; // exact mirror, also exact in f64
        }
        let p = i80(pb);
        r.add(f(normal::norm_inv_cdf(p).unwrap()), ref_inv_cdf(f(p)), || format!("p={p}"));
    }
    rows.push(r);

    // ---- pricing (the `digital_and_touch_match_f64` ranges) ----
    let spots = [3.2f64, 66.0, 152.37, 3_000.0, 98_000.0];
    let range_p = "barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y";
    let mut r_tv = Row::new("total_vol", range_p, 1.0 * ULP, 4e-13);
    let mut r_d1 = Row::new("d1_d2 (d1)", range_p, 8.0 * ULP, 1e-12);
    let mut r_d2 = Row::new("d1_d2 (d2)", range_p, 8.0 * ULP, 1e-12);
    let mut r_db = Row::new("digital_below (D*)", range_p, 2.0 * ULP, 4e-13);
    let mut r_da = Row::new("digital_above", range_p, 2.0 * ULP, 4e-13);
    let mut r_td = Row::new("touch_down", range_p, 4.0 * ULP, 4e-13);
    let mut r_tu = Row::new("touch_up", range_p, 4.0 * ULP, 4e-13);
    let mut r_put = Row::new("put_over_strike_v", range_p, 1.0 * ULP, 4e-13);
    let mut r_call = Row::new("call_over_strike_v", range_p, 1.0 * ULP, 4e-13);
    let mut r_dbl = Row::new("digital_below_lut", range_p, 1.05e-9, 1e-10);
    let mut r_tdl = Row::new("touch_down_lut", range_p, 3.5e-9, 3e-10);
    let mut r_tul = Row::new("touch_up_lut", range_p, 2.1e-9, 3e-10);
    for _ in 0..points(10_000) {
        let dist = uni(&mut rng, 0.0005, 0.6);
        let sigma = uni(&mut rng, 0.05, 3.0);
        let tau = 60 + (rng.next_u64() % (31_536_000 - 60)) as i64;
        let spot = spots[(rng.next_u64() % spots.len() as u64) as usize];
        let (s, b, h, sg) = (fx(spot), fx(spot * (1.0 - dist)), fx(spot * (1.0 + dist)), fx(sigma));
        let (sf, bf, hf) = (f(s), f(b), f(h));
        let lbl = || format!("S={spot} dist={dist} σ={sigma} τ={tau}");

        // the functions taking (σ, τ) are compared with v computed in f64
        let v = f(sg) * (tau as f64 / YEAR).sqrt();
        let vx = pricing::total_vol(sg, tau).unwrap();
        r_tv.add(f(vx), v, lbl);
        let d2b = ((sf / bf).ln() - 0.5 * v * v) / v;
        let d2h = ((sf / hf).ln() - 0.5 * v * v) / v;
        r_db.add(f(pricing::digital_below(s, b, sg, tau).unwrap()), ref_cdf(-d2b), lbl);
        r_da.add(f(pricing::digital_above(s, h, sg, tau).unwrap()), ref_cdf(d2h), lbl);
        r_td.add(f(pricing::touch_down(s, b, sg, tau).unwrap()), ref_touch_down(sf, bf, v), lbl);
        r_tu.add(f(pricing::touch_up(s, h, sg, tau).unwrap()), ref_touch_up(sf, hf, v), lbl);
        r_dbl.add(f(pricing::digital_below_lut(s, b, sg, tau).unwrap()), ref_cdf(-d2b), lbl);
        r_tdl.add(f(pricing::touch_down_lut(s, b, sg, tau).unwrap()), ref_touch_down(sf, bf, v), lbl);
        r_tul.add(f(pricing::touch_up_lut(s, h, sg, tau).unwrap()), ref_touch_up(sf, hf, v), lbl);

        // the `_v` functions are compared at the same (fixed-point) v
        let vf = f(vx);
        let (d1, d2) = pricing::d1_d2(s, b, vx).unwrap();
        let d1r = ((sf / bf).ln() + 0.5 * vf * vf) / vf;
        let d2r = d1r - vf;
        r_d1.add(f(d1), d1r, lbl);
        r_d2.add(f(d2), d2r, lbl);
        let put = ref_cdf(-d2r) - (sf / bf) * ref_cdf(-d1r);
        r_put.add(f(pricing::put_over_strike_v(s, b, vx).unwrap()), put, lbl);
        let d1h = ((sf / hf).ln() + 0.5 * vf * vf) / vf;
        let call = (sf / hf) * ref_cdf(d1h) - ref_cdf(d1h - vf);
        r_call.add(f(pricing::call_over_strike_v(s, h, vx).unwrap()), call, lbl);
    }
    rows.extend([r_tv, r_d1, r_d2, r_db, r_da, r_td, r_tu, r_put, r_call, r_dbl, r_tdl, r_tul]);

    // ---- pool (the `pool_identities` / `buy_curve_and_manipulation_cost` ranges) ----
    let range_pool = "P ∈ [2⁻²⁰, 1 − 2⁻²⁰], L = 1.37·10³…10¹¹";
    let mut r_x = Row::new("reserves_from_price (x / L)", range_pool, 1.5 * ULP, 5e-13);
    let mut r_y = Row::new("reserves_from_price (y / L)", range_pool, 1.5 * ULP, 5e-13);
    let mut r_pr = Row::new("price_from_reserves", range_pool, 1.5 * ULP, 1e-13);
    let mut r_v = Row::new("pool_value (V / L)", range_pool, 1.0 * ULP, 4e-13);
    let mut r_buy = Row::new("buy_yes_with_usdc (cost / L)", "same, q/L ∈ [10⁻⁴, 0.5]", 3.0 * ULP, 1e-12);
    let mut r_mc = Row::new("manipulation_cost (C / L)", "same, any P → P′ in range", 2.0 * ULP, 5e-13);
    for _ in 0..points(5_000) {
        let p = i80(uni_bits(&mut rng, 1i128 << 28, (1i128 << 48) - (1i128 << 28)));
        let k = 3 + (rng.next_u64() % 9) as i32;
        let l = fx(1.37 * 10f64.powi(k));
        let (pf, lf) = (f(p), f(l));
        let lbl = || format!("P={p} L={l}");
        let u = ref_inv_cdf(pf);
        let (x, y) = pool::reserves_from_price(p, l).unwrap();
        r_x.add(f(x) / lf, g_ref(u) - u, lbl);
        r_y.add(f(y) / lf, g_ref(u), lbl);
        r_pr.add(f(pool::price_from_reserves(x, y, l).unwrap()), ref_cdf((f(y) - f(x)) / lf), lbl);
        r_v.add(f(pool::pool_value(p, l).unwrap()) / lf, ref_pdf(u), lbl);

        let frac = uni(&mut rng, 1e-4, 0.5);
        let q = fx(lf * frac);
        if let Ok(bc) = pool::buy_yes_with_usdc(p, l, q) {
            let du = f(q) / lf;
            r_buy.add(f(bc.cost) / lf, g_ref(u + du) - g_ref(u), lbl);
        }

        let p2 = i80(uni_bits(&mut rng, 1i128 << 28, (1i128 << 48) - (1i128 << 28)));
        let u2 = ref_inv_cdf(f(p2));
        let c = pool::manipulation_cost(p, p2, l).unwrap();
        r_mc.add(f(c) / lf, g_ref(u2) - g_ref(u) - pf * (u2 - u), lbl);
    }
    rows.extend([r_x, r_y, r_pr, r_v, r_buy, r_mc]);

    let mut r_le = Row::new("l_eff", "L₀ ∈ [1, 10⁹], τ ∈ [1 s, 1 y]", 1.0 * ULP, 1e-15);
    let mut r_rs = Row::new("rescale_linear", "x ∈ [10³, 10¹²], T − last ∈ [400 s, 10⁷ s]", 5e-11, 6e-12);
    for _ in 0..points(10_000) {
        let l0 = fx(10f64.powf(uni(&mut rng, 0.0, 9.0)));
        let tau = 1 + (rng.next_u64() % 31_536_000) as i64;
        r_le.add(f(pool::l_eff(l0, tau).unwrap()), f(l0) * (tau as f64).sqrt(), || format!("L0={l0} τ={tau}"));

        let x = fx(10f64.powf(uni(&mut rng, 3.0, 12.0)));
        let y = fx(10f64.powf(uni(&mut rng, 3.0, 12.0)));
        let span = 400 + (rng.next_u64() % 9_999_600) as i64;
        let (last, end) = (T0, T0 + span);
        let now = last + 1 + (rng.next_u64() % (span - 1) as u64) as i64;
        let k = ((end - now) as f64 / span as f64).sqrt();
        let (xr, yr) = pool::rescale_linear(x, y, end, last, now).unwrap();
        let lbl = || format!("x={x} y={y} span={span} now-last={}", now - last);
        r_rs.add(f(xr), f(x) * k, lbl);
        r_rs.add(f(yr), f(y) * k, lbl);
    }
    rows.extend([r_le, r_rs]);

    // ---- vol (the `tests/vol.rs` ranges) ----
    let mut r_ew = Row::new("ewma_variance_update", "var 0–4, S 1–2·10⁵, \\|r\\| ≤ 0.2, Δt ≤ 1 h, h 1 min–1 wk", 3.0 * ULP, 5e-13);
    let mut r_ls = Row::new("log_return_sigmas", "S 1–2·10⁵, \\|r\\| ≤ 0.3, Δt ≤ 1 d, σ 5–300 %", 2.0 * ULP, 5e-13);
    let mut r_se = Row::new("sigma_eff", "var 0–9, s 0.5–3", 5.0 * ULP, 1e-12);
    for _ in 0..points(10_000) {
        let (var, s0, ret) = (uni(&mut rng, 0.0, 4.0), uni(&mut rng, 1.0, 200_000.0), uni(&mut rng, -0.2, 0.2));
        let dt = 1 + (rng.next_u64() % 3_599) as i64;
        let hl = 60 + (rng.next_u64() % 604_740) as i64;
        let (v, a, b) = (fx(var), fx(s0), fx(s0 * ret.exp()));
        let out = f(vol::ewma_variance_update(v, a, b, dt, hl).unwrap());
        // ln_1p and exp_m1 keep the f64 reference well conditioned (the plain
        // `1 − exp(−x)` loses ~10 digits at Δt/h ≈ 10⁻⁶)
        let rr = ((f(b) - f(a)) / f(a)).ln_1p();
        let alpha = -(-(std::f64::consts::LN_2) * dt as f64 / hl as f64).exp_m1();
        let want = f(v) + alpha * (rr * rr * YEAR / dt as f64 - f(v));
        r_ew.add(out, want, || format!("var={var} S={s0} r={ret} dt={dt} h={hl}"));

        let ret2 = uni(&mut rng, -0.3, 0.3);
        let dt2 = 1 + (rng.next_u64() % 86_399) as i64;
        let sg = fx(uni(&mut rng, 0.05, 3.0));
        let b2 = fx(s0 * ret2.exp());
        let z = f(vol::log_return_sigmas(a, b2, dt2, sg).unwrap());
        let want = ((f(b2) - f(a)) / f(a)).ln_1p().abs() / (f(sg) * (dt2 as f64 / YEAR).sqrt());
        r_ls.add(z, want, || format!("S={s0} r={ret2} dt={dt2} σ={sg}"));

        let (var3, sm) = (fx(uni(&mut rng, 0.0, 9.0)), fx(uni(&mut rng, 0.5, 3.0)));
        r_se.add(f(vol::sigma_eff(var3, sm).unwrap()), f(var3).sqrt() * f(sm), || format!("var={var3} s={sm}"));
    }
    rows.extend([r_ew, r_ls, r_se]);

    println!("| function | range | points | max abs error (\\|ref\\| ≤ 8) | in ulp (2⁻⁴⁸) | max rel error (\\|ref\\| ≥ 10⁻²) | asserted abs / rel |");
    println!("|---|---|---|---|---|---|---|");
    for r in &rows {
        r.print();
    }
    let failures: Vec<String> = rows.iter().flat_map(Row::check).collect();
    for r in &rows {
        println!("worst {}: abs [{}] rel [{}]", r.name, r.worst_abs, r.worst_rel);
    }
    assert!(failures.is_empty(), "bounds exceeded:\n{}", failures.join("\n"));
}
