//! Native reference vectors for the compiled module.
//!
//! Every op of the ABI is run natively (through `airbag_wasm::dispatch`) on a
//! deterministic set of inputs: the real market states of
//! `spikes/pm-amm/golden.json` (quotes, re-anchors, the full buy path) and
//! grids for the pricing, volatility and pool functions. The results are
//! committed as `clients/ts/test/fixtures/wasm_vectors.json`;
//! `clients/ts/test/wasm.vectors.test.ts` feeds the same input bytes to the
//! `.wasm` exports and requires the same status and the same output bytes.
//!
//! This test fails when the committed file no longer matches the crate (run with
//! `AIRBAG_WRITE_VECTORS=1` to regenerate it after an intended change). It also
//! checks a few ops against direct `airbag_math` / `airbag_guard` calls.

use airbag_guard::{pricing as gp, BarrierDirection};
use airbag_math::pm_amm::{self, quote as pq, Direction, MarketState};
use airbag_math::{premium, I80F48};
use airbag_wasm::codec::{encode_market, Reader, Writer};
use airbag_wasm::dispatch;
use serde_json::{json, Value};

fn repo() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn s<T: std::str::FromStr>(v: &Value) -> T
where
    T::Err: std::fmt::Debug,
{
    v.as_str().expect("string").parse().expect("number")
}

fn market_from_json(j: &Value) -> MarketState {
    let mut m = MarketState::after_initialize(s(&j["market_id"]), s(&j["start_ts"]), s(&j["end_ts"]), j["initial_price_bps"].as_u64().unwrap() as u16);
    m.l_zero = s(&j["l_zero_bits"]);
    m.reserve_yes = s(&j["reserve_yes_bits"]);
    m.reserve_no = s(&j["reserve_no_bits"]);
    m.last_accrual_ts = s(&j["last_accrual_ts"]);
    m.cum_yes_per_share = s(&j["cum_yes_per_share_bits"]);
    m.cum_no_per_share = s(&j["cum_no_per_share_bits"]);
    m.total_yes_distributed = s(&j["total_yes_distributed"]);
    m.total_no_distributed = s(&j["total_no_distributed"]);
    m.total_lp_shares = s(&j["total_lp_shares_bits"]);
    m.resolved = j["resolved"].as_bool().unwrap();
    m.winning_side = j["winning_side"].as_u64().unwrap() as u8;
    m.unclaimed_excess_yes = s(&j["unclaimed_excess_yes"]);
    m.unclaimed_excess_no = s(&j["unclaimed_excess_no"]);
    m
}

fn fx(x: f64) -> i128 {
    I80F48::from_num(x).to_bits()
}

struct Gen {
    vectors: Vec<Value>,
}

impl Gen {
    fn add(&mut self, op: &str, w: Writer) -> Result<Vec<u8>, u32> {
        let res = dispatch(op, &w.out);
        let (status, out) = match &res {
            Ok(o) => (0, hex::encode(o)),
            Err(c) => (*c, String::new()),
        };
        self.vectors.push(json!({ "op": op, "input": hex::encode(&w.out), "status": status, "output": out }));
        res
    }
}

fn params(w: &mut Writer, m: f64, margin: f64, event: f64, gas: u64) {
    w.i128(fx(m));
    w.i128(fx(margin));
    w.i128(premium::PremiumParams::fee_rate_on_net().to_bits());
    w.i128(fx(event));
    w.u64(gas);
}

fn generate() -> Vec<Value> {
    let text = std::fs::read_to_string(repo().join("spikes/pm-amm/golden.json")).unwrap();
    let g: Value = serde_json::from_str(&text).unwrap();
    let mut gen = Gen { vectors: Vec::new() };

    // Real pool states: the pre-state of every 8th swap vector (12 states).
    let states: Vec<(MarketState, i64)> = g["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["instruction"].as_str().unwrap().starts_with("swap"))
        .step_by(8)
        .map(|v| (market_from_json(&v["pre"]["market"]), s::<i64>(&v["clock"]["unix_timestamp"])))
        .collect();
    assert!(states.len() >= 12);

    for (i, (m, now)) in states.iter().enumerate() {
        let img = encode_market(m, &[]);
        let spot = pq::spot_price_lut(m, *now).ok();
        let mk = |w: &mut Writer| w.blob(&img);

        let mut w = Writer::default();
        mk(&mut w);
        w.i64(*now);
        let _ = gen.add("spot_price_lut", w);

        let mut w = Writer::default();
        mk(&mut w);
        let _ = gen.add("pool_state", w);

        let mut w = Writer::default();
        mk(&mut w);
        w.i64(*now);
        let _ = gen.add("pool_value_now", w);

        for cover in [1_000_000u64, 10_000_000, 100_000_000, 500_000_000] {
            for floor in [0.0, spot.map(|p| p.to_num::<f64>() * 1.1).unwrap_or(0.05)] {
                let mut w = Writer::default();
                mk(&mut w);
                w.i64(*now);
                w.u64(cover);
                params(&mut w, 1.25, 0.30, if i % 2 == 0 { 0.0 } else { 0.01 }, 100_000);
                w.i128(fx(floor.min(1.0)));
                w.bool(false);
                w.u64(u64::MAX);
                let out = gen.add("claim_quote_floored", w);
                // the ABI result equals the crate called directly
                let p = premium::PremiumParams {
                    path_multiplier: I80F48::from_num(1.25),
                    margin: I80F48::from_num(0.30),
                    fee_rate: premium::PremiumParams::fee_rate_on_net(),
                    event_addon: I80F48::from_num(if i % 2 == 0 { 0.0 } else { 0.01 }),
                    gas: 100_000,
                };
                let direct = premium::claim_quote_floored(m, *now, cover, &p, I80F48::from_num(floor.min(1.0)), None, u64::MAX);
                match (out, direct) {
                    (Ok(o), Ok(q)) => {
                        let mut r = Reader::new(&o);
                        let ints: Vec<u64> = (0..6).map(|_| r.u64().unwrap()).collect();
                        assert_eq!(ints, vec![q.cover, q.tokens, q.amount_in, q.fee_in, q.swap_in, q.tokens_out]);
                        assert_eq!(r.i128().unwrap(), q.p_bar.to_bits());
                    }
                    (Err(_), Err(_)) => {}
                    (a, b) => panic!("ABI and crate disagree: {a:?} vs {b:?}"),
                }
            }
        }

        for (d, want) in [(Direction::UsdcToYes, 2_000_000u64), (Direction::UsdcToYes, 200_000_000), (Direction::YesToUsdc, 1_000_000), (Direction::NoToYes, 1_000_000)] {
            let mut w = Writer::default();
            mk(&mut w);
            w.i64(*now);
            w.u8(d as u8);
            w.u64(want);
            w.bool(false);
            w.u64(10_000_000_000);
            let _ = gen.add("quote_exact_out", w);
        }

        if let Some(p) = spot {
            for t in [p.to_num::<f64>() - 0.02, p.to_num::<f64>() + 0.02] {
                let mut w = Writer::default();
                mk(&mut w);
                w.i64(*now);
                w.i128(fx(t.clamp(0.0002, 0.9998)));
                w.bool(false);
                w.u64(1_000_000_000);
                let _ = gen.add("reanchor_exact", w);
            }
        }

        for (d, amount) in [(Direction::UsdcToYes, 5_000_000u64), (Direction::UsdcToNo, 7_000_000), (Direction::YesToNo, 3_000_000)] {
            let mut w = Writer::default();
            mk(&mut w);
            w.i64(*now + 1);
            w.u8(d as u8);
            w.u64(amount);
            w.u64(0);
            w.bool(true);
            w.u64(m.reserve_yes as u64 >> 48);
            w.u64(m.reserve_no as u64 >> 48);
            w.u64(1_000_000_000_000);
            let _ = gen.add("swap", w);
        }

        // The whole buy path on this pool (a Down rung 3 % below a 61,916.38 spot).
        // (the premium smile and the anchor smile differ in the second: V2.12)
        for (cover, smile, anchor) in [(10_000_000u64, 10_000u16, 10_000u16), (100_000_000, 12_000, 11_000)] {
            let mut w = Writer::default();
            mk(&mut w);
            w.bool(false);
            w.i64(*now);
            w.i64(m.end_ts);
            w.u64(cover);
            w.u8(0);
            w.i64(6_006_000_000_000);
            w.i64(6_191_638_091_926);
            w.i32(-8);
            // the premium entry's floor: D* at its smile (V2.20: premium_entry's D*_eff)
            let var_bits = gp::var_bits_from_sigma_bps(5_000).unwrap();
            let spot = gp::price_to_fixed(6_191_638_091_926, -8).unwrap();
            let barrier = gp::barrier_to_fixed(6_006_000_000_000).unwrap();
            let floor = gp::dstar(BarrierDirection::Down, spot, barrier, gp::sigma_eff(var_bits, smile).unwrap(), m.end_ts - *now).unwrap();
            w.u128(var_bits);
            w.u16(12_500);
            w.i128(floor.to_bits());
            w.u16(anchor);
            w.u16(3_000);
            w.u16(0);
            w.u64(100_000);
            w.u16(1_000);
            w.u64(100);
            w.u64(3_500);
            w.u64(u64::MAX);
            let out = gen.add("buy_quote", w);
            if let Ok(o) = out {
                // max_premium is the on-chain buy_cost of the replica fill at the gate's D*
                let dstar = I80F48::from_bits(Reader::new(&o).i128().unwrap());
                let pr = gp::premium_params(12_500, 3_000, 0, 100_000).unwrap();
                let q = premium::claim_quote_floored(m, *now, cover, &pr, dstar, None, u64::MAX).unwrap();
                let mut m2 = m.clone();
                let sw = pm_amm::swap(&mut m2, *now, Direction::UsdcToYes, q.amount_in, 2 * cover, None).unwrap();
                let c = gp::buy_cost(cover, q.amount_in, sw.output, dstar, &pr).unwrap();
                let tail = &o[o.len() - 16..];
                assert_eq!(u64::from_le_bytes(tail[..8].try_into().unwrap()), c.total);
                assert_eq!(u64::from_le_bytes(tail[8..].try_into().unwrap()), c.loading);
            }
        }
    }

    // Pricing grids.
    for kind in 0u8..8 {
        for (sp, br) in [(61_916.38, 0.95), (61_916.38, 1.05), (73.19, 0.8), (73.19, 1.2)] {
            for (sigma, tau) in [(0.45, 3_600i64), (0.8, 7 * 86_400)] {
                let mut w = Writer::default();
                w.u8(kind);
                w.i128(fx(sp));
                w.i128(fx(sp * br));
                w.i128(fx(sigma));
                w.i64(tau);
                let _ = gen.add("price", w);
            }
        }
    }
    for kind in 0u8..6 {
        for x in [-6.5, -3.0, -0.25, 0.0, 0.01, 0.35, 0.5, 1.7, 3.9, 6.2] {
            let mut w = Writer::default();
            w.u8(kind);
            w.i128(fx(x));
            let _ = gen.add("normal", w);
        }
    }
    for (dir, price, expo, barrier, sigma_bps, smile, tau) in [
        (0u8, 6_191_638_091_926i64, -8i32, 6_000_000_000_000i64, 5_000u64, 10_000u16, 86_400i64),
        (0, 7_319_000_000, -8, 6_600_000_000, 8_000, 12_500, 3 * 86_400),
        (1, 7_319_000_000, -8, 8_000_000_000, 8_000, 10_000, 7 * 86_400),
        (1, 61_916_380, -3, 7_000_000_000_000, 5_000, 9_000, 30 * 86_400),
        (0, 6_191_638_091_926, -8, 6_191_638_091_926, 5_000, 10_000, 600),
    ] {
        let mut w = Writer::default();
        w.u8(dir);
        w.i64(price);
        w.i32(expo);
        w.i64(barrier);
        w.u128(gp::var_bits_from_sigma_bps(sigma_bps).unwrap());
        w.u16(smile);
        w.i64(tau);
        let _ = gen.add("gate_dstar", w);
        let mut w = Writer::default();
        w.i64(price);
        w.i32(expo);
        w.i64(barrier);
        let _ = gen.add("distance", w);
        // direct check of the gate D*
        let d = BarrierDirection::from_u8(dir).unwrap();
        let direct = gp::dstar(d, gp::price_to_fixed(price, expo).unwrap(), gp::barrier_to_fixed(barrier).unwrap(), gp::sigma_eff(gp::var_bits_from_sigma_bps(sigma_bps).unwrap(), smile).unwrap(), tau).unwrap();
        let last = gen.vectors.len() - 2;
        let got = hex::decode(gen.vectors[last]["output"].as_str().unwrap()).unwrap();
        assert_eq!(i128::from_le_bytes(got[..16].try_into().unwrap()), direct.to_bits());
    }
    // format-v2 table keys: the golden cases of tables/launch-v2.golden.json (checked
    // against their expected keys) and the edges (σ̂ = 0 or τ = 0 saturate; S = B is 0)
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(repo().join("tables/launch-v2.golden.json")).unwrap()).unwrap();
    let launch: Value = serde_json::from_str(&std::fs::read_to_string(repo().join("tables/launch-v2.json")).unwrap()).unwrap();
    let margin = launch["params"]["kMarginLpBps"].as_u64().unwrap() as u16;
    // (price, exponent, barrier_e8, var_bits, tau, k_margin_lp_bps, expected keys)
    type KeyCase = (i64, i32, i64, u128, i64, u16, Option<[u64; 3]>);
    let mut key_cases: Vec<KeyCase> = Vec::new();
    for c in golden["cases"].as_array().unwrap() {
        let (i, e) = (&c["inputs"], &c["expected"]);
        let n = |v: &Value| -> i128 { v.as_str().map(|x| x.parse().unwrap()).unwrap_or_else(|| v.as_i64().unwrap() as i128) };
        let tau = (n(&i["end_ts"]) - n(&i["now"])) as i64;
        let want = [n(&e["k_e4"]) as u64, n(&e["k_lo_e4"]) as u64, n(&e["k_hi_e4"]) as u64];
        key_cases.push((n(&i["price"]) as i64, n(&i["exponent"]) as i32, n(&i["barrier_e8"]) as i64, n(&i["var_bits"]) as u128, tau, margin, Some(want)));
        // V2.15: the up refusal at the premium entry's s; V2.12: the anchor D* and z at the
        // anchor grid's s (gate_dstar with that smile)
        let dir = n(&i["direction"]) as u8;
        let mut w = Writer::default();
        w.u8(dir);
        w.i64(n(&i["price"]) as i64);
        w.i32(n(&i["exponent"]) as i32);
        w.i64(n(&i["barrier_e8"]) as i64);
        w.u128(n(&i["var_bits"]) as u128);
        w.i64(tau);
        w.u16(margin);
        // V2.19 S1: the refusal at the larger s of the entries the premium considers
        let alt = e["alt_m_e4"].as_u64().map(|m| (m as u16, e["alt_s_e4"].as_u64().unwrap() as u16));
        let s_f = n(&e["s_e4"]) as u16;
        w.u16(alt.map_or(s_f, |a| a.1.max(s_f)));
        let got = gen.add("up_smile_refused", w).expect("up_smile_refused");
        assert_eq!(got, vec![e["up_smile_refused"].as_bool().unwrap() as u8], "{}: up refusal", c["name"]);
        // V2.19 S1, V2.20: the premium entry (M, the floor ⌈max m·D* / M⌉, the classes that set them)
        let mut w = Writer::default();
        w.u8(dir);
        w.i64(n(&i["price"]) as i64);
        w.i32(n(&i["exponent"]) as i32);
        w.i64(n(&i["barrier_e8"]) as i64);
        w.u128(n(&i["var_bits"]) as u128);
        w.i64(tau);
        w.u16(margin);
        w.u16(n(&e["m_e4"]) as u16);
        w.u16(s_f);
        w.bool(alt.is_some());
        w.u16(alt.map_or(0, |a| a.0));
        w.u16(alt.map_or(0, |a| a.1));
        let got = gen.add("premium_entry", w).expect("premium_entry");
        let mut rd = Reader::new(&got);
        assert_eq!(rd.bool().unwrap(), n(&e["premium_m_class"]) != n(&e["class"]), "{}: premium m class", c["name"]);
        assert_eq!(rd.bool().unwrap(), n(&e["premium_floor_class"]) != n(&e["class"]), "{}: premium floor class", c["name"]);
        assert_eq!((rd.u16().unwrap(), rd.u16().unwrap()), (n(&e["premium_m_e4"]) as u16, n(&e["premium_s_e4"]) as u16), "{}: premium entry", c["name"]);
        assert_eq!(rd.bool().unwrap(), e["up_smile_refused"].as_bool().unwrap(), "{}: premium refusal", c["name"]);
        assert_eq!(rd.i128().unwrap(), n(&e["premium_dstar_bits"]), "{}: premium D*", c["name"]);
        assert_eq!(rd.u64().unwrap(), n(&e["premium_dstar_bps"]) as u64, "{}: premium D* bps", c["name"]);
        assert_eq!(rd.i128().unwrap(), n(&e["dstar_bits"]), "{}: frozen D*", c["name"]);
        assert_eq!(rd.i128().unwrap(), e["dstar_alt_bits"].as_str().map_or(0, |x| x.parse().unwrap()), "{}: alt D*", c["name"]);
        let mut w = Writer::default();
        w.u8(dir);
        w.i64(n(&i["price"]) as i64);
        w.i32(n(&i["exponent"]) as i32);
        w.i64(n(&i["barrier_e8"]) as i64);
        w.u128(n(&i["var_bits"]) as u128);
        w.u16(n(&e["s_anchor_e4"]) as u16);
        w.i64(tau);
        let got = gen.add("gate_dstar", w).expect("gate_dstar (anchor)");
        let mut rd = Reader::new(&got);
        assert_eq!(rd.i128().unwrap(), n(&e["dstar_anchor_bits"]), "{}: anchor D*", c["name"]);
        rd.u64().unwrap();
        assert_eq!(rd.i128().unwrap(), n(&e["anchor_z_bits"]), "{}: anchor z", c["name"]);
    }
    // the refusal's edges: a down rung never refuses; an up rung at S = B (k_lo = 0) always does
    for (dir, barrier, want) in [(0u8, 6_600_000_000i64, 0u8), (1, 7_319_000_000, 1), (1, 70_000_000_000, 0)] {
        let mut w = Writer::default();
        w.u8(dir);
        w.i64(7_319_000_000);
        w.i32(-8);
        w.i64(barrier);
        w.u128(gp::var_bits_from_sigma_bps(8_000).unwrap());
        w.i64(7 * 86_400);
        w.u16(25);
        w.u16(20_000);
        let got = gen.add("up_smile_refused", w).expect("up_smile_refused edge");
        assert_eq!(got, vec![want], "dir {dir} barrier {barrier}");
    }
    let v50 = gp::var_bits_from_sigma_bps(5_000).unwrap();
    key_cases.push((7_319_000_000, -8, 6_600_000_000, 0, 86_400, 10, Some([u64::MAX; 3])));
    key_cases.push((7_319_000_000, -8, 6_600_000_000, v50, 0, 10, Some([u64::MAX; 3])));
    key_cases.push((7_319_000_000, -8, 7_319_000_000, v50, 86_400, 10, None));
    key_cases.push((61_916_380, -3, 7_000_000_000_000, v50, 30 * 86_400, 1_000, None));
    key_cases.push((7_319_000_000, -8, 6_600_000_000, v50, -1, 10, None));
    for (price, expo, barrier, var_bits, tau, m, want) in key_cases {
        let mut w = Writer::default();
        w.i64(price);
        w.i32(expo);
        w.i64(barrier);
        w.u128(var_bits);
        w.i64(tau);
        w.u16(m);
        let out = gen.add("table_keys", w);
        if let Some(want) = want {
            let got = out.expect("table_keys");
            let k: Vec<u64> = got.chunks(8).map(|c| u64::from_le_bytes(c.try_into().unwrap())).collect();
            assert_eq!(k, want.to_vec(), "table_keys {price} {barrier} {tau}");
        }
    }
    for (var_bps, a, b, dt, hl) in [(5_000u64, 6_191_638_091_926i64, 6_193_000_000_000i64, 60i64, 21_600i64), (8_000, 7_319_000_000, 7_100_000_000, 60, 21_600), (3_000, 100, 100, 600, 3_600)] {
        let var = gp::var_bits_from_sigma_bps(var_bps).unwrap();
        let mut w = Writer::default();
        w.u128(var);
        w.i64(a);
        w.i64(b);
        w.i64(dt);
        w.i64(hl);
        let _ = gen.add("ewma_update", w);
        let mut w = Writer::default();
        w.i64(a);
        w.i64(b);
        w.i64(dt * 5);
        w.u128(var);
        let _ = gen.add("return_sigmas", w);
        let mut w = Writer::default();
        w.i128(var as i128);
        w.i128(fx(a as f64 / 1e8));
        w.i128(fx(b as f64 / 1e8));
        w.i64(dt);
        w.i64(hl);
        let _ = gen.add("ewma_variance_update", w);
        let mut w = Writer::default();
        w.u128(var);
        w.u16(11_000);
        let _ = gen.add("sigma_eff", w);
        let mut w = Writer::default();
        w.u64(var_bps);
        let _ = gen.add("var_bits_from_sigma_bps", w);
    }
    for (m_e4, margin, ev, gas) in [(12_500u16, 3_000u16, 0u16, 100_000u64), (10_000, 0, 150, 0)] {
        let mut w = Writer::default();
        w.u16(m_e4);
        w.u16(margin);
        w.u16(ev);
        w.u64(gas);
        let _ = gen.add("premium_params", w);
        for (cover, amount_in, out, dstar) in [(10_000_000u64, 1_100_000u64, 20_000_400u64, 0.05f64), (100_000_000, 9_000_000, 200_000_000, 0.02), (5_000_000, 6_000_000, 10_000_000, 0.3)] {
            let mut w = Writer::default();
            w.u64(cover);
            w.u64(amount_in);
            w.u64(out);
            w.i128(fx(dstar));
            params(&mut w, m_e4 as f64 / 1e4, margin as f64 / 1e4, ev as f64 / 1e4, gas);
            let _ = gen.add("buy_cost", w);
            let mut w = Writer::default();
            w.u64(cover);
            w.i128(fx(dstar * 0.9));
            w.i128(fx(dstar));
            params(&mut w, m_e4 as f64 / 1e4, margin as f64 / 1e4, ev as f64 / 1e4, gas);
            let _ = gen.add("claim_premium_floored", w);
        }
    }
    for (p, l) in [(0.02, 1_000.0), (0.35, 50_000.0), (0.5, 10.0)] {
        let mut w = Writer::default();
        w.i128(fx(p));
        w.i128(fx(l));
        let _ = gen.add("pool_value", w);
        let mut w = Writer::default();
        w.i128(fx(p));
        w.i128(fx(l));
        let xy = gen.add("reserves_from_price", w).unwrap();
        let mut w = Writer::default();
        w.out.extend_from_slice(&xy);
        w.i128(fx(l));
        let _ = gen.add("price_from_reserves", w);
        let mut w = Writer::default();
        w.i128(fx(p));
        w.i128(fx(p + 0.01));
        w.i128(fx(l));
        let _ = gen.add("manipulation_cost", w);
        let mut w = Writer::default();
        w.i128(fx(p));
        w.i128(fx(1.2));
        let _ = gen.add("market_touch_odds", w);
    }
    for (l0, tau) in [(3.5, 86_400i64), (0.01, 1), (12.0, 0)] {
        let mut w = Writer::default();
        w.i128(fx(l0));
        w.i64(tau);
        let _ = gen.add("l_eff", w);
    }
    for a in [0u64, 49, 50, 1_000_000, 123_456_789] {
        let mut w = Writer::default();
        w.u64(a);
        let _ = gen.add("fee_of", w);
    }
    for (v, sh, tot) in [(1_000_000u64, 1u128 << 60, 1u128 << 61), (5, 0, 7), (9, 7, 7)] {
        let mut w = Writer::default();
        w.u64(v);
        w.u128(sh);
        w.u128(tot);
        let _ = gen.add("own_pool_value", w);
    }
    let mut w = Writer::default();
    w.i128(-123_456_789_012_345_678_901i128);
    let _ = gen.add("echo_fx", w);
    gen.vectors
}

#[test]
fn committed_wasm_vectors_match_the_crate() {
    let vectors = generate();
    let doc = json!({
        "about": "Native airbag_wasm results (crates/airbag_wasm/tests/vectors.rs). The TS suite runs each input through the compiled .wasm export ab_<op> and requires the same status and output bytes.",
        "abi_version": airbag_wasm::ABI_VERSION,
        "golden_sha256_elf": "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457",
        "count": vectors.len(),
        "vectors": vectors,
    });
    let path = repo().join("clients/ts/test/fixtures/wasm_vectors.json");
    let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    if std::env::var("AIRBAG_WRITE_VECTORS").is_ok() {
        std::fs::write(&path, &text).unwrap();
    }
    let committed = std::fs::read_to_string(&path).expect("clients/ts/test/fixtures/wasm_vectors.json (regenerate with AIRBAG_WRITE_VECTORS=1)");
    assert!(committed == text, "wasm_vectors.json is stale: regenerate with AIRBAG_WRITE_VECTORS=1 cargo test -p airbag_wasm --test vectors");
    let ok = doc["vectors"].as_array().unwrap().iter().filter(|v| v["status"] == 0).count();
    assert!(ok * 10 >= vectors.len() * 7, "most vectors must succeed ({ok}/{})", vectors.len());
}
