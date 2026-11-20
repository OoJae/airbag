//! Exact error of each function, in ulps (1 ulp = 2⁻⁴⁸ ≈ 3.55·10⁻¹⁵), against 80-digit
//! `decimal` references (`scripts/gen_reference.py` → `tests/data/hp_reference.json`).
//! Inputs are exact I80F48 values, so the only error measured is the function's.
//!
//! Run `cargo test --test accuracy -- --nocapture` to print the table in the README.

mod common;

use airbag_math::{elem, normal, pricing, I80F48};
use common::load_json;
use serde_json::Value;

/// `ours_bits − ref·2^48`, computed without losing precision.
fn err_ulps(ours_bits: i128, ref_scaled: &str) -> (f64, f64) {
    let (int_part, frac_part) = match ref_scaled.split_once('.') {
        Some((i, f)) => (i, f),
        None => (ref_scaled, "0"),
    };
    let neg = int_part.starts_with('-');
    let ip: i128 = int_part.parse().unwrap();
    let frac: f64 = format!("0.{frac_part}").parse().unwrap();
    // ref = ip + frac (ip carries the sign; for negative values ref = ip − frac)
    let r_frac = if neg { -frac } else { frac };
    let e = (ours_bits - ip) as f64 - r_frac;
    let r = ip as f64 + r_frac;
    (e, r)
}

struct Stat {
    name: &'static str,
    n: usize,
    max_ulps: f64,
    max_rel: f64,
}

impl Stat {
    fn new(name: &'static str) -> Stat {
        Stat { name, n: 0, max_ulps: 0.0, max_rel: 0.0 }
    }
    fn add(&mut self, e: f64, r: f64, rel_floor_ulps: f64) {
        self.n += 1;
        self.max_ulps = self.max_ulps.max(e.abs());
        if r.abs() >= rel_floor_ulps {
            self.max_rel = self.max_rel.max((e / r).abs());
        }
    }
    fn print(&self) {
        println!(
            "| {} | {} | {:.3} | {:.2e} | {:.2e} |",
            self.name,
            self.n,
            self.max_ulps,
            self.max_ulps * common::ULP,
            self.max_rel
        );
    }
}

fn bits(v: &Value) -> i128 {
    v.as_str().unwrap().parse().unwrap()
}

fn fxb(v: &Value) -> I80F48 {
    I80F48::from_bits(bits(v))
}

#[test]
fn errors_against_80_digit_references() {
    let d = load_json("hp_reference.json");
    // relative error is reported where the reference is ≥ 10⁻⁶
    let rf = 1e-6 / common::ULP;
    let mut stats = Vec::new();

    // exp: absolute error (ulps) where e^x ≤ 1, relative error where e^x > 1
    let mut s_small = Stat::new("exp (x ≤ 0)");
    let mut s_big = Stat::new("exp (x > 0)");
    for e in d["exp"].as_array().unwrap() {
        let ours = elem::exp(fxb(&e["x"])).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        // ≤ 0.5 ulp from rounding, plus 2⁻⁶² relative from the kernel
        assert!(er.abs() <= 0.5 + r.abs() * 2f64.powi(-62) + 1e-9, "exp({}) err {er} ulps", e["x"]);
        if r <= 281_474_976_710_656.0 {
            s_small.add(er, r, rf);
        } else {
            s_big.n += 1;
            s_big.max_rel = s_big.max_rel.max((er / r).abs());
        }
    }
    stats.push(s_small);
    stats.push(s_big);

    let mut s = Stat::new("ln");
    for e in d["ln"].as_array().unwrap() {
        let ours = elem::ln(fxb(&e["x"])).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        assert!(er.abs() <= 0.5 + 1e-3, "ln({}) err {er} ulps", e["x"]);
        s.add(er, r, rf);
    }
    stats.push(s);

    let mut s = Stat::new("sqrt");
    for e in d["sqrt"].as_array().unwrap() {
        let ours = elem::sqrt(fxb(&e["x"])).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        assert!(er <= 0.0 && er > -1.0, "sqrt({}) err {er} ulps (must round down)", e["x"]);
        s.add(er, r, rf);
    }
    stats.push(s);

    let mut s = Stat::new("norm_pdf");
    for e in d["pdf"].as_array().unwrap() {
        let ours = normal::norm_pdf(fxb(&e["z"]));
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        assert!(er.abs() <= 0.5 + 1e-3, "pdf({}) err {er}", e["z"]);
        s.add(er, r, rf);
    }
    stats.push(s);

    let mut s = Stat::new("norm_cdf");
    for e in d["cdf"].as_array().unwrap() {
        let ours = normal::norm_cdf(fxb(&e["z"]));
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        // Hart 5666's own error (≤ 2.2·10⁻¹⁶ = 0.063 ulp) + rounding
        assert!(er.abs() <= 0.6, "cdf({}) err {er}", e["z"]);
        s.add(er, r, rf);
    }
    stats.push(s);

    let mut s = Stat::new("norm_inv_cdf");
    for e in d["inv_cdf"].as_array().unwrap() {
        let ours = normal::norm_inv_cdf(fxb(&e["p"])).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        // AS 241 is accurate to ~1e-16 relative: ≤ 0.5 ulp + 8 · 2.3e-16 / 3.55e-15
        assert!(er.abs() <= 1.0, "inv_cdf({}) err {er}", e["p"]);
        s.add(er, r, rf);
    }
    stats.push(s);

    let mut s = Stat::new("digital_below (D*)");
    let mut t = Stat::new("touch_down");
    let mut u = Stat::new("touch_up");
    for (i, e) in d["digital_below"].as_array().unwrap().iter().enumerate() {
        let sp = fxb(&e["s"]);
        let sig = fxb(&e["sigma"]);
        let tau = e["tau"].as_i64().unwrap();
        let ours = pricing::digital_below(sp, fxb(&e["b"]), sig, tau).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), e["ref_scaled"].as_str().unwrap());
        assert!(er.abs() <= 1.0, "D* case {i}: err {er}");
        s.add(er, r, rf);
        let td = &d["touch_down"][i];
        let ours = pricing::touch_down(sp, fxb(&td["b"]), sig, tau).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), td["ref_scaled"].as_str().unwrap());
        assert!(er.abs() <= 1.5, "touch_down case {i}: err {er}");
        t.add(er, r, rf);
        let tu = &d["touch_up"][i];
        let ours = pricing::touch_up(sp, fxb(&tu["h"]), sig, tau).unwrap();
        let (er, r) = err_ulps(ours.to_bits(), tu["ref_scaled"].as_str().unwrap());
        assert!(er.abs() <= 1.5, "touch_up case {i}: err {er}");
        u.add(er, r, rf);
    }
    stats.push(s);
    stats.push(t);
    stats.push(u);

    println!("| function | points | max error (ulp) | max abs error | max rel error (\\|ref\\| ≥ 1e-6) |");
    println!("|---|---|---|---|---|");
    for s in &stats {
        s.print();
    }
}
