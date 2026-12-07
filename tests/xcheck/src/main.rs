//! docs/TABLES.md V2.19 C4: the on-chain side of the format-v2 cross-check.
//!
//! Reads `{"tables_borsh_hex", "min_dstar_bps", "max_dstar_bps", "cases": [[asset, direction,
//! price, exponent, barrier_e8, var_bits, now, end_ts, created_at], ...]}` (price, barrier_e8 and
//! var_bits as decimal strings) from the file named by the first argument (or stdin), decodes
//! `TablesParams` from the Borsh bytes `update_tables` stages, and prints, per case, what
//! `buy_claim` / `seed_rung` compute (programs/airbag_claims/src/instructions/buy.rs `gate`,
//! programs/airbag_vault/src/instructions/liquidity.rs `oracle_anchor_z`), with the very
//! functions they call:
//!
//! `common` (compared bit for bit with the dist SDK by tests/xcheck/xcheck_sdk.mjs):
//!   [cls, tau, k_e4, k_lo_e4, k_hi_e4, h0, h1, b0, b1, m_frozen, s_frozen, alt_cls, m_alt, s_alt,
//!    alt_m, alt_floor, m, s, refused, dstar, dstar_bps, dstar_lo, dstar_hi, dstar_alt, band_ok,
//!    s_anchor, dstar_anchor, anchor_z]
//!   (u64 keys and I80F48 bits as decimal strings; -1 / "" where there is no alternative entry)
//! `extra` (for the Python model): [sigma_hat_bits, dstar_frozen_bits, refused_at_frozen_s,
//!   refused_as_seed_rung (airbag_vault oracle_anchor_z's own refusal path)]
//!
//! A case whose pricing path errors prints `["err", "<stage>: <error>"]` as `common`.

use std::io::{Read, Write};

use airbag_guard::pricing as gp;
use airbag_guard::BarrierDirection;
use airbag_math::I80F48;
use airbag_rungs::logic;
use airbag_rungs::TablesParams;
use anchor_lang::AnchorDeserialize;
use serde_json::{json, Value};

fn hex_bytes(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect()
}

fn num<T: std::str::FromStr>(v: &Value) -> T
where
    T::Err: std::fmt::Debug,
{
    match v {
        Value::String(s) => s.parse().expect("number string"),
        Value::Number(n) => n.to_string().parse().expect("number"),
        _ => panic!("not a number: {v}"),
    }
}

fn bits(x: I80F48) -> String {
    x.to_bits().to_string()
}

#[allow(clippy::too_many_arguments)]
fn case(t: &TablesParams, band: (u64, u64), asset: u8, direction: u8, price: i64, exponent: i32, barrier_e8: i64, var_bits: u128, now: i64, end_ts: i64, created_at: i64) -> Result<(Value, Value), String> {
    let e = |stage: &'static str| move |err: airbag_guard::error::GuardError| format!("{stage}: {err:?}");
    let tau = end_ts - now;
    let spot = gp::price_to_fixed(price, exponent).map_err(e("price_to_fixed"))?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(e("barrier_to_fixed"))?;
    let (parts, keys, sigma_hat) = gp::table_keys(spot, barrier, var_bits, tau, t.k_margin_lp_bps).map_err(e("table_keys"))?;
    let cls = logic::rung_class(end_ts, created_at);
    let (h0, h1) = logic::bucket_range(tau.max(0) as u64, &t.horizon_bounds_s, t.bucket_margin_bps);
    let (b0, b1) = (logic::k_bucket(keys.k_lo_e4, &t.k_bounds_e4), logic::k_bucket(keys.k_hi_e4, &t.k_bounds_e4));
    let (m_f, s_f) = logic::table_entry(t, asset, cls, direction, tau, keys.k_lo_e4, keys.k_hi_e4).ok_or("table_entry: none")?;
    let alt_cls = logic::premium_alt_class(cls, end_ts, tau, t.bucket_margin_bps);
    let (frozen, alt) = logic::premium_entries(t, asset, cls, direction, end_ts, tau, keys.k_lo_e4, keys.k_hi_e4).ok_or("premium_entries: none")?;
    if frozen != (m_f, s_f) {
        return Err("premium_entries: frozen entry differs from table_entry".into());
    }
    if alt.is_some() != alt_cls.is_some() {
        return Err("premium_entries: alternative disagrees with premium_alt_class".into());
    }
    let dir = BarrierDirection::from_u8(direction).ok_or("direction")?;
    let p = gp::premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, frozen, alt).map_err(e("premium_entry"))?;
    let band_ok = gp::check_sales_band_entry(&p, band.0, band.1).is_ok();
    let refused_frozen = gp::up_smile_refused(dir, &parts, sigma_hat, s_f, keys.k_lo_e4).map_err(e("up_smile_refused"))?;
    // seed_rung's refusal, as airbag_vault's oracle_anchor_z computes it (the larger s of the entries)
    let s_max = alt.map_or(s_f, |(_, s_a)| s_a.max(s_f));
    let refused_seed = gp::up_smile_refused(dir, &parts, sigma_hat, s_max, keys.k_lo_e4).map_err(e("up_smile_refused"))?;
    let (lo, hi) = match p.dstar_alt {
        Some(a) => (a.min(p.dstar_frozen), a.max(p.dstar_frozen)),
        None => (p.dstar_frozen, p.dstar_frozen),
    };
    let s_anchor = logic::anchor_smile(t, asset, cls, direction, tau, keys.k_e4).ok_or("anchor_smile: none")?;
    let d_anchor = gp::dstar_parts(dir, &parts, gp::sigma_eff(var_bits, s_anchor).map_err(e("sigma_eff"))?).map_err(e("dstar_parts"))?;
    let z_anchor = gp::anchor_z(d_anchor).map_err(e("anchor_z"))?;
    let (m_a, s_a) = alt.map_or((-1i64, -1i64), |(m, s)| (m as i64, s as i64));
    let common = json!([
        cls,
        tau,
        keys.k_e4.to_string(),
        keys.k_lo_e4.to_string(),
        keys.k_hi_e4.to_string(),
        h0,
        h1,
        b0,
        b1,
        m_f,
        s_f,
        alt_cls.map_or(-1i64, |c| c as i64),
        m_a,
        s_a,
        p.alt_m,
        p.alt_floor,
        p.path_mult_e4,
        p.smile_e4,
        p.refused,
        bits(p.dstar),
        gp::to_bps(p.dstar).to_string(),
        bits(lo),
        bits(hi),
        p.dstar_alt.map_or(String::new(), bits),
        band_ok,
        s_anchor,
        bits(d_anchor),
        bits(z_anchor),
    ]);
    let extra = json!([bits(sigma_hat), bits(p.dstar_frozen), refused_frozen, refused_seed]);
    Ok((common, extra))
}

fn main() {
    let mut raw = String::new();
    match std::env::args().nth(1) {
        Some(path) if path != "-" => raw = std::fs::read_to_string(&path).expect("read input"),
        _ => {
            std::io::stdin().read_to_string(&mut raw).expect("read stdin");
        }
    }
    let req: Value = serde_json::from_str(&raw).expect("input JSON");
    let bytes = hex_bytes(req["tables_borsh_hex"].as_str().expect("tables_borsh_hex"));
    let t = TablesParams::try_from_slice(&bytes).expect("TablesParams Borsh");
    let validate = match logic::validate_tables(&t) {
        Ok(()) => "ok".to_string(),
        Err(err) => format!("{err:?}"),
    };
    let band = (num::<u64>(&req["min_dstar_bps"]), num::<u64>(&req["max_dstar_bps"]));
    let cases = req["cases"].as_array().expect("cases");
    let mut results = Vec::with_capacity(cases.len());
    for c in cases {
        let c = c.as_array().expect("case array");
        let r = case(
            &t,
            band,
            num(&c[0]),
            num(&c[1]),
            num(&c[2]),
            num(&c[3]),
            num(&c[4]),
            num(&c[5]),
            num(&c[6]),
            num(&c[7]),
            num(&c[8]),
        );
        results.push(match r {
            Ok((common, extra)) => json!([common, extra]),
            Err(msg) => json!([["err", msg], []]),
        });
    }
    let out = json!({"validate_tables": validate, "k_margin_lp_bps": t.k_margin_lp_bps, "bucket_margin_bps": t.bucket_margin_bps, "results": results});
    let stdout = std::io::stdout();
    let mut w = std::io::BufWriter::new(stdout.lock());
    serde_json::to_writer(&mut w, &out).expect("write");
    w.write_all(b"\n").expect("write");
}
