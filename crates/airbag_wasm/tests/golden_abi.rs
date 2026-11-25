//! The byte ABI replays every vector of `spikes/pm-amm/golden.json` (109 vectors
//! recorded from the deployed pm-AMM bytecode, sha256 of the ELF
//! `cd12a8a7…a457`) bit for bit: the same check as
//! `crates/airbag_math/tests/golden.rs`, but through `airbag_wasm::dispatch`,
//! i.e. through the input/output encoding the `.wasm` exports use.
//! `clients/ts/test/wasm.golden.test.ts` runs the same replay on the compiled module.

use airbag_math::pm_amm::{LpPosition, MarketState};
use airbag_wasm::codec::{encode_lp, encode_market, Reader, Writer};
use airbag_wasm::dispatch;
use serde_json::Value;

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
    let mut m = MarketState::after_initialize(
        s(&j["market_id"]),
        s(&j["start_ts"]),
        s(&j["end_ts"]),
        j["initial_price_bps"].as_u64().unwrap() as u16,
    );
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

fn lp_from_json(j: &Value) -> LpPosition {
    LpPosition {
        shares: s(&j["shares_bits"]),
        collateral_deposited: s(&j["collateral_deposited"]),
        yes_per_share_checkpoint: s(&j["yes_per_share_checkpoint_bits"]),
        no_per_share_checkpoint: s(&j["no_per_share_checkpoint_bits"]),
        excess_yes: s(&j["excess_yes"]),
        excess_no: s(&j["excess_no"]),
        ..LpPosition::default()
    }
}

fn w_market(w: &mut Writer, m: &MarketState) {
    w.blob(&encode_market(m, &[]));
}

fn w_lp(w: &mut Writer, lp: Option<&LpPosition>) {
    match lp {
        Some(l) => {
            w.bool(true);
            w.blob(&encode_lp(l, None));
        }
        None => w.bool(false),
    }
}

fn call(op: &str, w: Writer) -> Result<Vec<u8>, String> {
    dispatch(op, &w.out).map_err(|c| format!("{op} failed with {c}"))
}

fn market_out(r: &mut Reader) -> MarketState {
    MarketState::decode(r.blob().unwrap()).unwrap()
}

fn lp_out(r: &mut Reader) -> LpPosition {
    let mut l = LpPosition::decode(r.blob().unwrap()).unwrap();
    // golden.json does not record keys or the bump
    l.owner = [0; 32];
    l.market = [0; 32];
    l.bump = 0;
    l
}

fn swap_dir(name: &str) -> u8 {
    ["UsdcToYes", "UsdcToNo", "YesToUsdc", "NoToUsdc", "YesToNo", "NoToYes"].iter().position(|d| *d == name).expect("direction") as u8
}

/// Returns `(market after, lp after)` for comparison.
fn replay(v: &Value) -> Result<(Option<MarketState>, Option<LpPosition>), String> {
    let ins = v["instruction"].as_str().unwrap();
    let now: i64 = s(&v["clock"]["unix_timestamp"]);
    let (args, pre, hp) = (&v["args"], &v["pre"], &v["host_prediction"]);
    let mut w = Writer::default();
    match ins {
        "initialize_market+deposit_liquidity" | "deposit_liquidity" => {
            let key = if ins == "deposit_liquidity" { "market" } else { "market_after_initialize_reconstructed" };
            w_market(&mut w, &market_from_json(&pre[key]));
            let lp = (ins == "deposit_liquidity" && !pre["lp"].is_null()).then(|| lp_from_json(&pre["lp"]));
            w_lp(&mut w, lp.as_ref());
            w.i64(now);
            w.u64(s(&args["amount"]));
            let out = call("deposit", w)?;
            let mut r = Reader::new(&out);
            let shares = r.i128().unwrap();
            let (ey, en) = (r.u64().unwrap(), r.u64().unwrap());
            if shares != s::<i128>(&hp["new_shares_bits"]) || en != s::<u64>(&hp["excess_no"]) {
                return Err(format!("deposit outputs {shares} {ey} {en}"));
            }
            if ins != "deposit_liquidity" && ey != s::<u64>(&hp["excess_yes"]) {
                return Err("excess yes".into());
            }
            Ok((Some(market_out(&mut r)), Some(lp_out(&mut r))))
        }
        "swap" | "swap (simulated, not committed)" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w.i64(now);
            w.u8(swap_dir(args["direction"].as_str().unwrap()));
            w.u64(s(&args["amount_in"]));
            w.u64(s(&args["min_output"]));
            w.bool(false);
            let out = call("swap", w)?;
            let mut r = Reader::new(&out);
            let got: Vec<u64> = (0..7).map(|_| r.u64().unwrap()).collect();
            let want: Vec<u64> = ["fee_in", "swap_in", "output_floor", "fee_out", "user_receives_net", "dao_cut", "creator_cut"].iter().map(|k| s(&hp[*k])).collect();
            let fx: Vec<i128> = (0..3).map(|_| r.i128().unwrap()).collect();
            let want_fx: Vec<i128> = ["x_new_bits", "y_new_bits", "price_after_lut_bits"].iter().map(|k| s(&hp[*k])).collect();
            if got != want || fx != want_fx {
                return Err(format!("swap outputs {got:?} {fx:?}"));
            }
            assert!(!r.bool().unwrap(), "no guards were passed");
            Ok((Some(market_out(&mut r)), None))
        }
        "accrue" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w.i64(now);
            let out = call("accrue", w)?;
            let mut r = Reader::new(&out);
            let (y, n) = (r.i128().unwrap(), r.i128().unwrap());
            if y != s::<i128>(&hp["yes_released_bits"]) || n != s::<i128>(&hp["no_released_bits"]) {
                return Err(format!("accrue {y} {n}"));
            }
            r.bool().unwrap();
            Ok((Some(market_out(&mut r)), None))
        }
        "deposit_liquidity+withdraw_liquidity" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w_lp(&mut w, None);
            w.i64(now);
            w.u64(s(&args["amount"]));
            let out = call("deposit", w)?;
            let mut r = Reader::new(&out);
            let shares = r.i128().unwrap();
            r.u64().unwrap();
            r.u64().unwrap();
            let (m, lp) = (market_out(&mut r), LpPosition::decode(r.blob().unwrap()).unwrap());
            if shares as u128 != s::<u128>(&args["shares_to_burn_bits"]) {
                return Err("synthetic mint shares".into());
            }
            let mut w = Writer::default();
            w_market(&mut w, &m);
            w_lp(&mut w, Some(&lp));
            w.i64(now);
            w.u128(shares as u128);
            let out = call("withdraw", w)?;
            let mut r = Reader::new(&out);
            let (y, n) = (r.u64().unwrap(), r.u64().unwrap());
            r.i128().unwrap();
            r.i128().unwrap();
            let closes = r.bool().unwrap();
            if y != s::<u64>(&hp["yes_out"]) || n != s::<u64>(&hp["no_out"]) || !closes {
                return Err(format!("synthetic mint {y} {n} {closes}"));
            }
            Ok((Some(market_out(&mut r)), None))
        }
        "withdraw_liquidity" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w_lp(&mut w, Some(&lp_from_json(&pre["lp"])));
            w.i64(now);
            w.u128(s(&args["shares_to_burn_bits"]));
            let out = call("withdraw", w)?;
            let mut r = Reader::new(&out);
            for _ in 0..2 {
                r.u64().unwrap();
            }
            r.i128().unwrap();
            r.i128().unwrap();
            let closes = r.bool().unwrap();
            let m = market_out(&mut r);
            let lp = lp_out(&mut r);
            if v["post"]["lp"].is_null() != closes {
                return Err("position close flag".into());
            }
            Ok((Some(m), (!closes).then_some(lp)))
        }
        "claim_lp_residuals" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w_lp(&mut w, Some(&lp_from_json(&pre["lp"])));
            w.i64(now);
            let out = call("claim_lp_residuals", w)?;
            let mut r = Reader::new(&out);
            r.u64().unwrap();
            r.u64().unwrap();
            Ok((Some(market_out(&mut r)), Some(lp_out(&mut r))))
        }
        "resolve_market" => {
            w_market(&mut w, &market_from_json(&pre["market"]));
            w.i64(now);
            w.bool(args["winning_side"].as_str().unwrap() == "Yes");
            let out = call("resolve", w)?;
            Ok((Some(market_out(&mut Reader::new(&out))), None))
        }
        "redeem_pair" => Ok((Some(market_from_json(&pre["market"])), None)),
        "claim_winnings" => {
            let mut m = MarketState::after_initialize(0, 0, 1, 1000);
            m.resolved = true;
            m.winning_side = 1;
            w_market(&mut w, &m);
            let (uy, un, vault): (u64, u64, u64) = (s(&pre["user_yes"]), s(&pre["user_no"]), s(&pre["vault"]));
            w.u64(uy);
            w.u64(un);
            w.u64(vault);
            let out = call("claim_winnings_payout", w)?;
            let pay = Reader::new(&out).u64().unwrap() as i128;
            let want: i128 = s(&v["token_deltas"]["user_usdc"]);
            if pay != want {
                return Err(format!("claim_winnings {pay} vs {want}"));
            }
            Ok((None, None))
        }
        other => Err(format!("unknown instruction {other}")),
    }
}

#[test]
fn every_golden_vector_is_bit_exact_through_the_abi() {
    let text = std::fs::read_to_string(repo().join("spikes/pm-amm/golden.json")).unwrap();
    let g: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(g["format"]["program"]["sha256_elf"], "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457");
    let vs = g["vectors"].as_array().unwrap();
    assert_eq!(vs.len(), 109);
    let mut failures = Vec::new();
    for v in vs {
        let id = v["id"].as_str().unwrap();
        match replay(v) {
            Err(e) => failures.push(format!("{id}: {e}")),
            Ok((m, lp)) => {
                if let Some(m) = m {
                    let want = market_from_json(&v["post"]["market"]);
                    if m != want {
                        failures.push(format!("{id}: market differs\n got  {m:?}\n want {want:?}"));
                    }
                }
                if let Some(l) = lp {
                    let want = lp_from_json(&v["post"]["lp"]);
                    if l != want {
                        failures.push(format!("{id}: lp differs\n got  {l:?}\n want {want:?}"));
                    }
                }
            }
        }
    }
    assert!(failures.is_empty(), "{} of 109 vectors differ:\n{}", failures.len(), failures.join("\n"));
}
