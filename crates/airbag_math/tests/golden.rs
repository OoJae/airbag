//! Bit-exactness against the deployed pm-AMM.
//!
//! * `tests/data/pm_amm_golden.json` (sha256 66f025ab…fcded, copied from
//!   `spikes/pm-amm/golden.json`): 109 vectors recorded from the deployed bytecode
//!   (`cd12a8a7…a457`) executed in LiteSVM 0.16.0 — exact clock, args, pre-state,
//!   on-chain post-state and token deltas. Every vector is replayed here and every
//!   state field, LP field and token delta must match bit for bit.
//! * `tests/data/spike_results_subset.json`: the 180 first-deposit-gap outcomes
//!   (success / `InsufficientVault` 6015, observed on-chain) and the 28 depth-table buys
//!   (on-chain simulated outputs).

mod common;

use airbag_math::pm_amm::{self, Direction, Guards, LpPosition, MarketState};
use common::*;
use serde_json::Value;

fn dir_from(name: &str) -> Direction {
    *Direction::ALL.iter().find(|d| d.name() == name).expect("direction")
}

#[derive(Default, Debug, PartialEq, Eq)]
struct Deltas {
    user_usdc: i128,
    user_yes: i128,
    user_no: i128,
    vault_usdc: i128,
    dao_usdc: i128,
    creator_usdc: Option<i128>,
    yes_supply: i128,
    no_supply: i128,
}

fn deltas_json(v: &Value) -> Deltas {
    let g = |k: &str| si128(&v["token_deltas"][k]);
    Deltas {
        user_usdc: g("user_usdc"),
        user_yes: g("user_yes"),
        user_no: g("user_no"),
        vault_usdc: g("vault_usdc"),
        dao_usdc: g("dao_usdc"),
        creator_usdc: Some(g("creator_usdc")),
        yes_supply: g("yes_supply"),
        no_supply: g("no_supply"),
    }
}

/// Replays one vector; returns `Ok(())` when everything matches bit for bit.
fn replay(v: &Value) -> Result<(), String> {
    let id = v["id"].as_str().unwrap();
    let ins = v["instruction"].as_str().unwrap();
    let now = si64(&v["clock"]["unix_timestamp"]);
    let args = &v["args"];
    let pre = &v["pre"];
    let post = &v["post"];
    let mut d = Deltas::default();
    let mut check_creator = false;

    let mut market: Option<MarketState> = None;
    let mut lp: Option<LpPosition> = None;
    match ins {
        "initialize_market+deposit_liquidity" => {
            let mut m = market_from_json(&pre["market_after_initialize_reconstructed"]);
            let mut l = LpPosition::default();
            let amount = su64(&args["amount"]);
            let out = pm_amm::deposit(&mut m, &mut l, now, amount).map_err(|e| format!("{e:?}"))?;
            let hp = &v["host_prediction"];
            if out.new_shares.to_bits() != si128(&hp["new_shares_bits"])
                || out.excess_yes != su64(&hp["excess_yes"])
                || out.excess_no != su64(&hp["excess_no"])
            {
                return Err(format!("deposit outputs {out:?}"));
            }
            d.user_usdc = -(amount as i128);
            d.vault_usdc = amount as i128;
            market = Some(m);
            lp = Some(l);
        }
        "deposit_liquidity" => {
            let mut m = market_from_json(&pre["market"]);
            let mut l = if pre["lp"].is_null() { LpPosition::default() } else { lp_from_json(&pre["lp"]) };
            let amount = su64(&args["amount"]);
            let out = pm_amm::deposit(&mut m, &mut l, now, amount).map_err(|e| format!("{e:?}"))?;
            let hp = &v["host_prediction"];
            if out.new_shares.to_bits() != si128(&hp["new_shares_bits"]) || out.excess_no != su64(&hp["excess_no"]) {
                return Err(format!("deposit outputs {out:?}"));
            }
            d.user_usdc = -(amount as i128);
            d.vault_usdc = amount as i128;
            market = Some(m);
            lp = Some(l);
        }
        "swap" | "swap (simulated, not committed)" => {
            let mut m = market_from_json(&pre["market"]);
            let dir = dir_from(args["direction"].as_str().unwrap());
            let amount = su64(&args["amount_in"]);
            let min_out = su64(&args["min_output"]);
            // "present", or "None (signer == market.authority)"
            let creator_present = args
                .get("creator_usdc")
                .and_then(|c| c.as_str())
                .map(|c| !c.starts_with("None"))
                .unwrap_or(true);
            let s = pm_amm::swap(&mut m, now, dir, amount, min_out, None).map_err(|e| format!("{e:?}"))?;
            let hp = &v["host_prediction"];
            let same = s.fee_in == su64(&hp["fee_in"])
                && s.swap_in == su64(&hp["swap_in"])
                && s.output == su64(&hp["output_floor"])
                && s.fee_out == su64(&hp["fee_out"])
                && s.user_receives == su64(&hp["user_receives_net"])
                && s.dao_cut == su64(&hp["dao_cut"])
                && s.creator_cut == su64(&hp["creator_cut"])
                && s.x_new.to_bits() == si128(&hp["x_new_bits"])
                && s.y_new.to_bits() == si128(&hp["y_new_bits"])
                && s.price_new.to_bits() == si128(&hp["price_after_lut_bits"]);
            if !same {
                return Err(format!("swap outputs {s:?}"));
            }
            let (out, fee_out) = (s.output as i128, s.fee_out as i128);
            let (dao, cre) = (s.dao_cut as i128, s.creator_cut as i128);
            match dir {
                Direction::UsdcToYes | Direction::UsdcToNo => {
                    d.user_usdc = -(s.swap_in as i128 + dao + if creator_present { cre } else { 0 });
                    if dir == Direction::UsdcToYes {
                        d.user_yes = out;
                        d.yes_supply = out;
                    } else {
                        d.user_no = out;
                        d.no_supply = out;
                    }
                    d.vault_usdc = s.swap_in as i128;
                }
                Direction::YesToUsdc | Direction::NoToUsdc => {
                    let to_user = out - fee_out + if creator_present { 0 } else { cre };
                    d.user_usdc = to_user;
                    if dir == Direction::YesToUsdc {
                        d.user_yes = -(amount as i128);
                        d.yes_supply = -(amount as i128);
                    } else {
                        d.user_no = -(amount as i128);
                        d.no_supply = -(amount as i128);
                    }
                    d.vault_usdc = -(to_user + dao + if creator_present { cre } else { 0 });
                }
                Direction::YesToNo => {
                    d.user_yes = -(amount as i128);
                    d.yes_supply = -(amount as i128);
                    d.user_no = out;
                    d.no_supply = out;
                }
                Direction::NoToYes => {
                    d.user_no = -(amount as i128);
                    d.no_supply = -(amount as i128);
                    d.user_yes = out;
                    d.yes_supply = out;
                }
            }
            d.dao_usdc = dao;
            // With creator_usdc = None the signer is the authority and the "creator"
            // column observed by the harness is the user's own USDC account.
            d.creator_usdc = Some(if creator_present { cre } else { d.user_usdc });
            check_creator = true;
            market = Some(m);
        }
        "accrue" => {
            let mut m = market_from_json(&pre["market"]);
            let a = pm_amm::accrue(&mut m, now).map_err(|e| format!("{e:?}"))?;
            let hp = &v["host_prediction"];
            if a.yes_released.to_bits() != si128(&hp["yes_released_bits"])
                || a.no_released.to_bits() != si128(&hp["no_released_bits"])
            {
                return Err(format!("accrue {a:?}"));
            }
            market = Some(m);
        }
        "deposit_liquidity+withdraw_liquidity" => {
            let mut m = market_from_json(&pre["market"]);
            let mut l = LpPosition::default();
            let amount = su64(&args["amount"]);
            let dep = pm_amm::deposit(&mut m, &mut l, now, amount).map_err(|e| format!("{e:?}"))?;
            let burn = su128(&args["shares_to_burn_bits"]);
            if dep.new_shares.to_bits() as u128 != burn {
                return Err(format!("synthetic mint shares {:?} vs {burn}", dep.new_shares.to_bits()));
            }
            let w = pm_amm::withdraw(&mut m, &mut l, now, burn).map_err(|e| format!("{e:?}"))?;
            let hp = &v["host_prediction"];
            if w.yes_minted != su64(&hp["yes_out"]) || w.no_minted != su64(&hp["no_out"]) || !w.closes_position {
                return Err(format!("synthetic mint {w:?}"));
            }
            d.user_usdc = -(amount as i128);
            d.vault_usdc = amount as i128;
            d.user_yes = w.yes_minted as i128;
            d.user_no = w.no_minted as i128;
            d.yes_supply = d.user_yes;
            d.no_supply = d.user_no;
            market = Some(m);
        }
        "withdraw_liquidity" => {
            let mut m = market_from_json(&pre["market"]);
            let mut l = lp_from_json(&pre["lp"]);
            let w = pm_amm::withdraw(&mut m, &mut l, now, su128(&args["shares_to_burn_bits"]))
                .map_err(|e| format!("{e:?}"))?;
            d.user_yes = w.yes_minted as i128;
            d.user_no = w.no_minted as i128;
            d.yes_supply = d.user_yes;
            d.no_supply = d.user_no;
            market = Some(m);
            if !post["lp"].is_null() {
                lp = Some(l);
            } else if !w.closes_position {
                return Err("position should close".into());
            }
        }
        "claim_lp_residuals" => {
            let mut m = market_from_json(&pre["market"]);
            let mut l = lp_from_json(&pre["lp"]);
            let (y, n) = pm_amm::claim_lp_residuals(&mut m, &mut l, now).map_err(|e| format!("{e:?}"))?;
            d.user_yes = y as i128;
            d.user_no = n as i128;
            d.yes_supply = d.user_yes;
            d.no_supply = d.user_no;
            market = Some(m);
            lp = Some(l);
        }
        "resolve_market" => {
            let mut m = market_from_json(&pre["market"]);
            let yes = args["winning_side"].as_str().unwrap() == "Yes";
            pm_amm::resolve(&mut m, now, yes).map_err(|e| format!("{e:?}"))?;
            market = Some(m);
        }
        "redeem_pair" => {
            // no math: the market is untouched and the pair redeems 1:1
            let m = market_from_json(&pre["market"]);
            let a = su64(&args["amount"]) as i128;
            d.user_yes = -a;
            d.user_no = -a;
            d.yes_supply = -a;
            d.no_supply = -a;
            d.user_usdc = a;
            d.vault_usdc = -a;
            market = Some(m);
        }
        "claim_winnings" => {
            // pre-state of the market is the resolved post-state of resolve_market (YES won)
            let mut m = MarketState::after_initialize(0, 0, 1, 1000);
            m.resolved = true;
            m.winning_side = 1;
            let (uy, un, vault) = (su64(&pre["user_yes"]), su64(&pre["user_no"]), su64(&pre["vault"]));
            let pay = pm_amm::claim_winnings_payout(&m, uy, un, vault).map_err(|e| format!("{e:?}"))?;
            d.user_usdc = pay as i128;
            d.vault_usdc = -(pay as i128);
            d.user_yes = -(uy as i128);
            d.user_no = -(un as i128);
            d.yes_supply = d.user_yes;
            d.no_supply = d.user_no;
        }
        other => return Err(format!("unknown instruction {other}")),
    }

    if let Some(m) = market {
        let want = market_from_json(&post["market"]);
        if m != want {
            return Err(format!("{id}: market state differs\n got  {m:?}\n want {want:?}"));
        }
    }
    if let Some(l) = lp {
        let want = lp_from_json(&post["lp"]);
        if l != want {
            return Err(format!("{id}: lp differs\n got  {l:?}\n want {want:?}"));
        }
    }
    let mut got = d;
    let mut want = deltas_json(v);
    if !check_creator {
        got.creator_usdc = None;
        want.creator_usdc = None;
    }
    if got != want {
        return Err(format!("{id}: token deltas differ\n got  {got:?}\n want {want:?}"));
    }
    Ok(())
}

#[test]
fn every_golden_vector_is_bit_exact() {
    let g = load_json("pm_amm_golden.json");
    assert_eq!(g["format"]["program"]["sha256_elf"], "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457");
    let vs = g["vectors"].as_array().unwrap();
    assert_eq!(vs.len(), 109);
    let mut failures = Vec::new();
    let mut swaps = 0;
    for v in vs {
        if v["instruction"].as_str().unwrap().starts_with("swap") {
            swaps += 1;
        }
        if let Err(e) = replay(v) {
            failures.push(format!("{}: {e}", v["id"].as_str().unwrap()));
        }
    }
    assert_eq!(swaps, 98);
    assert!(failures.is_empty(), "{} of 109 vectors differ:\n{}", failures.len(), failures.join("\n"));
}

/// The first-deposit gap experiment: 20 markets (gap 0/1/30/300 s × seed 5–50 %), 3
/// probes × 3 swaps each. Outcomes (ok / 6015) were observed on the deployed bytecode;
/// `obligation_minus_vault` is the solvency-guard margin.
#[test]
fn first_deposit_gap_outcomes_match_onchain() {
    let r = load_json("spike_results_subset.json");
    let rows = r["first_deposit_gap_experiment"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 60);
    let mut n = 0;
    for row in rows {
        let gap = row["gap_s"].as_i64().unwrap();
        let bps = row["seed_bps"].as_u64().unwrap() as u16;
        let probe = row["probe_s_after_first_deposit"].as_i64().unwrap();
        let mut m = MarketState::after_initialize(1, T0, T0 + 52 * 3600, bps);
        let mut lp = LpPosition::default();
        pm_amm::deposit(&mut m, &mut lp, T0 + gap, 1_000 * USDC).unwrap();
        let now = T0 + gap + probe;
        let g = Guards { yes_supply: 0, no_supply: 0, vault_amount: 1_000 * USDC };
        for (dir, amt, key) in [
            (Direction::UsdcToYes, USDC, "UsdcToYes_1usdc"),
            (Direction::UsdcToYes, 100 * USDC, "UsdcToYes_100usdc"),
            (Direction::UsdcToNo, USDC, "UsdcToNo_1usdc"),
        ] {
            let cell = &row["swaps"][key];
            let res = pm_amm::quote::quote_swap(&m, now, dir, amt, Some(&g));
            let ok = cell["ok"].as_bool().unwrap();
            assert_eq!(res.is_ok(), ok, "gap={gap} bps={bps} probe={probe} {key}: {res:?}");
            if !ok {
                assert_eq!(cell["code"].as_u64().unwrap() as u32, res.unwrap_err().code());
            }
            // guard margin, computed like the harness (swap without guards, then the guard)
            let mut m2 = m.clone();
            let s = pm_amm::swap(&mut m2, now, dir, amt, 0, None).unwrap();
            let gi = pm_amm::solvency(&m2, dir, amt, s.swap_in, s.output, &g);
            assert_eq!(gi.shortfall(), cell["obligation_minus_vault"].as_i64().unwrap() as i128, "{key}");
            n += 1;
        }
    }
    assert_eq!(n, 180);
}

/// Depth table: init + first deposit of 1,000 USDC at seed P (same clock), then
/// USDC→YES buys of 10/50/100/250 USDC simulated on-chain at the same clock.
#[test]
fn depth_table_buys_match_onchain() {
    let r = load_json("spike_results_subset.json");
    let rows = r["depth_table"].as_array().unwrap();
    let mut n = 0;
    for row in rows {
        let bps = row["seed_bps"].as_u64().unwrap() as u16;
        let mut m = MarketState::after_initialize(1, T0, T0 + 52 * 3600, bps);
        let mut lp = LpPosition::default();
        pm_amm::deposit(&mut m, &mut lp, T0, 1_000 * USDC).unwrap();
        assert_eq!(lp.excess_no, (row["lp_excess_no"].as_f64().unwrap() * 1e6).round() as u64);
        let g = Guards { yes_supply: 0, no_supply: 0, vault_amount: 1_000 * USDC };
        for b in row["buys"].as_array().unwrap() {
            let usd = b["usdc_in"].as_u64().unwrap();
            let s = pm_amm::quote::quote_swap(&m, T0, Direction::UsdcToYes, usd * USDC, Some(&g)).unwrap();
            let want = (b["yes_out"].as_f64().unwrap() * 1e6).round() as u64;
            assert_eq!(s.output, want, "bps={bps} usdc_in={usd}");
            n += 1;
        }
    }
    assert_eq!(n, 28);
}

/// Stale-quote demo: the exact fresh quote equals the on-chain simulated result.
#[test]
fn stale_quote_demo_exact_matches_onchain() {
    let r = load_json("spike_results_subset.json");
    let demo = &r["stale_quote_demo"];
    // the market state at the demo is the golden "accrue@T0+6h" pre-state
    let g = load_json("pm_amm_golden.json");
    let v = g["vectors"].as_array().unwrap().iter().find(|v| v["id"] == "accrue@T0+6h").unwrap().clone();
    let m = market_from_json(&v["pre"]["market"]);
    assert_eq!(m.last_accrual_ts, demo["last_accrual_ts"].as_i64().unwrap());
    let now = demo["now"].as_i64().unwrap();
    for row in demo["rows"].as_array().unwrap() {
        let dir = dir_from(row["direction"].as_str().unwrap());
        let amt = row["amount_in"].as_u64().unwrap();
        let s = pm_amm::quote::quote_swap(&m, now, dir, amt, None).unwrap();
        assert_eq!(s.output, row["host_exact_output_floor"].as_u64().unwrap());
        assert_eq!(s.user_receives, row["onchain_simulated_user_receives"].as_u64().unwrap());
    }
}
