//! Operation counts and the CU proxy per public function.
//!
//! ```text
//! cargo run --release --features opcount --example opcount -- calib > /tmp/calib.jsonl
//! python3 -I scripts/fit_cu.py /tmp/calib.jsonl          # fits CU_WEIGHTS
//! cargo run --release --features opcount --example opcount  # per-function table
//! ```
//!
//! `calib` replays every golden vector (math only) with counting enabled and prints, per
//! instruction, the operation counts next to the compute units the deployed program
//! consumed for it in LiteSVM.

use airbag_math::opcount::{measure, Counts};
use airbag_math::pm_amm::{self, quote, Direction, Guards, LpPosition, MarketState};
use airbag_math::{elem, normal, pool, premium, pricing, vol, I80F48};
use serde_json::{json, Value};

fn su64(v: &Value) -> u64 {
    v.as_str().unwrap().parse().unwrap()
}
fn si64(v: &Value) -> i64 {
    v.as_str().unwrap().parse().unwrap()
}
fn su128(v: &Value) -> u128 {
    v.as_str().unwrap().parse().unwrap()
}

fn market(j: &Value) -> MarketState {
    let mut m = MarketState::after_initialize(
        su64(&j["market_id"]),
        si64(&j["start_ts"]),
        si64(&j["end_ts"]),
        j["initial_price_bps"].as_u64().unwrap() as u16,
    );
    m.l_zero = su128(&j["l_zero_bits"]);
    m.reserve_yes = su128(&j["reserve_yes_bits"]);
    m.reserve_no = su128(&j["reserve_no_bits"]);
    m.last_accrual_ts = si64(&j["last_accrual_ts"]);
    m.cum_yes_per_share = su128(&j["cum_yes_per_share_bits"]);
    m.cum_no_per_share = su128(&j["cum_no_per_share_bits"]);
    m.total_lp_shares = su128(&j["total_lp_shares_bits"]);
    m.resolved = j["resolved"].as_bool().unwrap();
    m.winning_side = j["winning_side"].as_u64().unwrap() as u8;
    m.unclaimed_excess_yes = su64(&j["unclaimed_excess_yes"]);
    m.unclaimed_excess_no = su64(&j["unclaimed_excess_no"]);
    m
}

fn lp(j: &Value) -> LpPosition {
    if j.is_null() {
        return LpPosition::default();
    }
    LpPosition {
        shares: su128(&j["shares_bits"]),
        collateral_deposited: su64(&j["collateral_deposited"]),
        yes_per_share_checkpoint: su128(&j["yes_per_share_checkpoint_bits"]),
        no_per_share_checkpoint: su128(&j["no_per_share_checkpoint_bits"]),
        excess_yes: su64(&j["excess_yes"]),
        excess_no: su64(&j["excess_no"]),
        ..LpPosition::default()
    }
}

fn counts_json(c: &Counts) -> Value {
    json!({"fx_mul": c.fx_mul, "fx_div": c.fx_div, "fx_add": c.fx_add, "fx_sqrt": c.fx_sqrt,
           "wide_mul": c.wide_mul, "wide_div": c.wide_div, "sf_add": c.sf_add, "sf_mul": c.sf_mul, "sf_cvt": c.sf_cvt})
}

fn calib() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/pm_amm_golden.json");
    let g: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for v in g["vectors"].as_array().unwrap() {
        let ins = v["instruction"].as_str().unwrap();
        let now = si64(&v["clock"]["unix_timestamp"]);
        let cus: Vec<u64> = v["cu"]["pm_amm_ix"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap()).collect();
        let pre = &v["pre"];
        let args = &v["args"];
        let mut rows: Vec<(String, Counts, u64)> = Vec::new();
        match ins {
            "swap" | "swap (simulated, not committed)" => {
                let mut m = market(&pre["market"]);
                let dir = *Direction::ALL.iter().find(|d| d.name() == args["direction"].as_str().unwrap()).unwrap();
                let (_, c) = measure(|| pm_amm::swap(&mut m, now, dir, su64(&args["amount_in"]), 0, None).unwrap());
                let class = if dir.is_usdc_in() { "swap_usdc_in" } else if dir.is_usdc_out() { "swap_usdc_out" } else { "swap_yes_no" };
                rows.push((class.into(), c, cus[0]));
            }
            "accrue" => {
                let mut m = market(&pre["market"]);
                let (_, c) = measure(|| pm_amm::accrue(&mut m, now).unwrap());
                rows.push(("accrue".into(), c, cus[0]));
            }
            "deposit_liquidity" => {
                let mut m = market(&pre["market"]);
                let mut l = lp(&pre["lp"]);
                let (_, c) = measure(|| pm_amm::deposit(&mut m, &mut l, now, su64(&args["amount"])).unwrap());
                rows.push(("deposit".into(), c, cus[0]));
            }
            "initialize_market+deposit_liquidity" => {
                let mut m = market(&pre["market_after_initialize_reconstructed"]);
                let mut l = LpPosition::default();
                let (_, c) = measure(|| pm_amm::deposit(&mut m, &mut l, now, su64(&args["amount"])).unwrap());
                rows.push(("deposit_first".into(), c, cus[1]));
            }
            "withdraw_liquidity" => {
                let mut m = market(&pre["market"]);
                let mut l = lp(&pre["lp"]);
                let (_, c) = measure(|| pm_amm::withdraw(&mut m, &mut l, now, su128(&args["shares_to_burn_bits"])).unwrap());
                rows.push(("withdraw".into(), c, cus[0]));
            }
            "claim_lp_residuals" => {
                let mut m = market(&pre["market"]);
                let mut l = lp(&pre["lp"]);
                let (_, c) = measure(|| pm_amm::claim_lp_residuals(&mut m, &mut l, now).unwrap());
                rows.push(("claim_lp_residuals".into(), c, cus[0]));
            }
            "resolve_market" => {
                let mut m = market(&pre["market"]);
                let (_, c) = measure(|| pm_amm::resolve(&mut m, now, true).unwrap());
                rows.push(("resolve".into(), c, cus[0]));
            }
            _ => {}
        }
        for (class, c, cu) in rows {
            println!("{}", json!({"id": v["id"], "class": class, "cu": cu, "counts": counts_json(&c)}));
        }
    }
}

fn fx(x: &str) -> I80F48 {
    I80F48::from_str_binary(x).unwrap_or_else(|_| I80F48::lit_dec(x))
}

trait LitDec {
    fn lit_dec(s: &str) -> I80F48;
}
impl LitDec for I80F48 {
    fn lit_dec(s: &str) -> I80F48 {
        s.parse().unwrap()
    }
}

fn row(name: &str, note: &str, c: Counts) {
    println!(
        "| `{name}` | {note} | {} | {} | {} | {} | {} | {} | {} | {} |",
        c.fx_mul,
        c.fx_div,
        c.fx_add,
        c.fx_sqrt,
        c.wide_mul,
        c.sf_add + c.sf_mul + c.sf_cvt,
        c.total(),
        c.cu_proxy()
    );
}

fn table() {
    let lifecycle = {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/pm_amm_golden.json");
        let g: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let v = g["vectors"].as_array().unwrap().iter().find(|v| v["id"] == "swap/UsdcToYes/100000000@T0+60").unwrap().clone();
        market(&v["pre"]["market"])
    };
    let t0 = 1_795_046_400i64;
    let s = fx("152.37");
    let b = fx("140");
    let h = fx("165");
    let sig = fx("0.62");
    let tau = 187_200;
    let v = pricing::total_vol(sig, tau).unwrap();
    let params = premium::PremiumParams::new(fx("1.25"), fx("0.1"), fx("0.005"), 100_000);
    let usdc = 1_000_000u64;

    println!("| function | input | fx mul | fx div | fx add | sqrt | 128-bit mul | soft-f64 ops | total ops | CU proxy |");
    println!("|---|---|---|---|---|---|---|---|---|---|");
    row("exp", "x = −2.5", measure(|| elem::exp(fx("-2.5")).unwrap()).1);
    row("ln", "x = 1.7", measure(|| elem::ln(fx("1.7")).unwrap()).1);
    row("sqrt", "x = 2", measure(|| elem::sqrt(fx("2")).unwrap()).1);
    row("norm_pdf", "z = −1.3", measure(|| normal::norm_pdf(fx("-1.3"))).1);
    row("norm_cdf", "z = −1.3", measure(|| normal::norm_cdf(fx("-1.3"))).1);
    row("norm_inv_cdf", "p = 0.3 (central)", measure(|| normal::norm_inv_cdf(fx("0.3")).unwrap()).1);
    row("norm_inv_cdf", "p = 0.01 (tail)", measure(|| normal::norm_inv_cdf(fx("0.01")).unwrap()).1);
    row("total_vol", "σ 0.62, τ 52 h", measure(|| pricing::total_vol(sig, tau).unwrap()).1);
    row("d1_d2", "S 152.37, K 140", measure(|| pricing::d1_d2(s, b, v).unwrap()).1);
    row("digital_below (D*)", "S 152.37, B 140, σ 0.62, 52 h", measure(|| pricing::digital_below(s, b, sig, tau).unwrap()).1);
    row("touch_down", "same", measure(|| pricing::touch_down(s, b, sig, tau).unwrap()).1);
    row("touch_up", "H 165", measure(|| pricing::touch_up(s, h, sig, tau).unwrap()).1);
    row("digital_below_lut", "same as D*, LUT Φ", measure(|| pricing::digital_below_lut(s, b, sig, tau).unwrap()).1);
    row("touch_down_lut", "same, LUT Φ", measure(|| pricing::touch_down_lut(s, b, sig, tau).unwrap()).1);
    row("touch_up_lut", "H 165, LUT Φ", measure(|| pricing::touch_up_lut(s, h, sig, tau).unwrap()).1);
    row("digital_above", "H 165", measure(|| pricing::digital_above(s, h, sig, tau).unwrap()).1);
    row("digital_above_lut", "H 165, LUT Φ", measure(|| pricing::digital_above_lut(s, h, sig, tau).unwrap()).1);
    row("put_over_strike_v", "K 140, v given", measure(|| pricing::put_over_strike_v(s, b, v).unwrap()).1);
    row("call_over_strike_v", "K 165, v given", measure(|| pricing::call_over_strike_v(s, h, v).unwrap()).1);
    row("digital_at_touch_v", "v given", measure(|| pricing::digital_at_touch_v(v).unwrap()).1);
    row("market_touch_odds", "p 0.06, m 1.25", measure(|| pricing::market_touch_odds(fx("0.06"), fx("1.25")).unwrap()).1);
    row("claim_premium", "X = 100 USDC", measure(|| premium::claim_premium(100 * usdc, fx("0.0605"), &params).unwrap()).1);
    row("claim_premium_floored", "X = 100 USDC, floor binding", measure(|| premium::claim_premium_floored(100 * usdc, fx("0.0605"), fx("0.0631"), &params).unwrap()).1);
    let l = fx("902873212.37");
    row("pool::reserves_from_price", "P 0.1", measure(|| pool::reserves_from_price(fx("0.1"), l).unwrap()).1);
    let (x, y) = pool::reserves_from_price(fx("0.1"), l).unwrap();
    row("pool::price_from_reserves", "", measure(|| pool::price_from_reserves(x, y, l).unwrap()).1);
    row("pool::pool_value", "", measure(|| pool::pool_value(fx("0.1"), l).unwrap()).1);
    row("pool::buy_yes_with_usdc", "q = 200 YES", measure(|| pool::buy_yes_with_usdc(fx("0.1"), l, fx("200000000")).unwrap()).1);
    row("pool::l_eff", "τ 52 h", measure(|| pool::l_eff(fx("2085.5"), tau).unwrap()).1);
    row("pool::marginal_impact_usdc_to_yes", "P 0.1", measure(|| pool::marginal_impact_usdc_to_yes(fx("0.1"), l).unwrap()).1);
    row("pool::marginal_impact_no_to_yes", "P 0.1", measure(|| pool::marginal_impact_no_to_yes(fx("0.1"), l).unwrap()).1);
    row("pool::manipulation_cost_quadratic", "P 0.1, δ 0.02", measure(|| pool::manipulation_cost_quadratic(fx("0.1"), fx("0.02"), l).unwrap()).1);
    row("pool::manipulation_cost", "0.10 → 0.12", measure(|| pool::manipulation_cost(fx("0.1"), fx("0.12"), l).unwrap()).1);
    row("pool::reanchor_plan", "to 0.12", measure(|| pool::reanchor_plan(x, y, l, fx("0.12")).unwrap()).1);
    row("pool::spot_price_from_state", "stored state", measure(|| pool::spot_price_from_state(&lifecycle).unwrap()).1);
    row("pool::spot_price_from_state_lut", "stored state, LUT Φ", measure(|| pool::spot_price_from_state_lut(&lifecycle).unwrap()).1);
    row("pool::rescale_market_linear", "+6 h", measure(|| pool::rescale_market_linear(&lifecycle, t0 + 21_600).unwrap()).1);
    row("pool::band_check", "", measure(|| pool::band_check(fx("0.104"), fx("0.1"), &pool::Band { abs: fx("0.002"), rel: fx("0.05") })).1);
    row("pool::z_band_check", "", measure(|| pool::z_band_check(fx("0.104"), fx("0.1"), fx("0.05"))).1);
    row("pool::anchor_price", "D* with smile 1.15", measure(|| pool::anchor_price(s, b, sig, fx("1.15"), tau, true).unwrap()).1);
    row("pool::gross_for_net", "net 100 USDC (integer only)", measure(|| pool::gross_for_net(100 * usdc).unwrap()).1);
    row("vol::ewma_variance_update", "Δt 60 s", measure(|| vol::ewma_variance_update(fx("0.49"), s, fx("152.9"), 60, 3_600).unwrap()).1);
    row("vol::log_return_sigmas", "5 min", measure(|| vol::log_return_sigmas(s, fx("150"), 300, sig).unwrap()).1);
    row("vol::sigma_eff", "var 0.49, s 1.15", measure(|| vol::sigma_eff(fx("0.49"), fx("1.15")).unwrap()).1);
    // pm-AMM replica
    row("pm_amm::cdf_lut", "z = −1.28", measure(|| pm_amm::cdf_lut(fx("-1.28"))).1);
    row("pm_amm::capital_phi_inv_fixed", "p = 0.1", measure(|| pm_amm::capital_phi_inv_fixed(fx("0.1")).unwrap()).1);
    let now = t0 + 60;
    let fresh = quote::fresh(&lifecycle, now).unwrap();
    row("pm_amm::accrue", "pending 30 s", measure(|| quote::fresh(&lifecycle, now).unwrap()).1);
    row("pm_amm::swap UsdcToYes", "accrual pending", measure(|| quote::quote_swap(&lifecycle, now, Direction::UsdcToYes, 100 * usdc, None).unwrap()).1);
    row("pm_amm::swap UsdcToYes", "fresh state", measure(|| quote::quote_swap(&fresh, now, Direction::UsdcToYes, 100 * usdc, None).unwrap()).1);
    row("pm_amm::swap YesToUsdc", "fresh state", measure(|| quote::quote_swap(&fresh, now, Direction::YesToUsdc, 30 * usdc, None).unwrap()).1);
    row("pm_amm::swap NoToYes", "fresh state", measure(|| quote::quote_swap(&fresh, now, Direction::NoToYes, 20 * usdc, None).unwrap()).1);
    row("quote::spot_price_lut", "fresh state", measure(|| quote::spot_price_lut(&fresh, now).unwrap()).1);
    let g = Guards { yes_supply: 0, no_supply: 0, vault_amount: 2_000 * usdc };
    row("quote::quote_exact_out", "200 YES (off-chain)", measure(|| quote::quote_exact_out(&fresh, now, Direction::UsdcToYes, 200 * usdc, Some(&g), u64::MAX).unwrap()).1);
    row("premium::claim_quote", "X = 100 (off-chain)", measure(|| premium::claim_quote(&fresh, now, 100 * usdc, &params, None, u64::MAX).unwrap()).1);
    row("premium::claim_quote_floored", "X = 100, floor 0.5 (off-chain)", measure(|| premium::claim_quote_floored(&fresh, now, 100 * usdc, &params, fx("0.5"), None, u64::MAX).unwrap()).1);
    row("quote::reanchor_exact", "to 0.12 (off-chain)", measure(|| quote::reanchor_exact(&fresh, now, fx("0.12"), None, u64::MAX).unwrap()).1);
    let mut m = MarketState::after_initialize(1, t0, t0 + 52 * 3600, 1000);
    let mut lpp = LpPosition::default();
    row("pm_amm::deposit", "first, 1,000 USDC at 10 %", measure(|| pm_amm::deposit(&mut m, &mut lpp, t0, 1_000 * usdc).unwrap()).1);
}

fn main() {
    assert!(airbag_math::opcount::enabled(), "build with --features opcount");
    match std::env::args().nth(1).as_deref() {
        Some("calib") => calib(),
        _ => table(),
    }
}
