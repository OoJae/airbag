//! Bit-exactness at extreme states on the DEPLOYED bytecode.
//!
//! `tests/data/pm_amm_extreme.json` was recorded for the adversarial review (REVIEW.md) by
//! `scripts/review_xgen/main.rs`: the mainnet ELF (`spikes/pm-amm/pm_amm.so`, sha256
//! cd12a8a7…a457) executed in LiteSVM 0.16.0 through the spike harness. It covers what
//! `pm_amm_golden.json` does not: seed prices 1 %, 2 %, 5 %, 25 %, 50 %, 95 %, 98 %, 99 %;
//! deposits of 1,000 base units (the minimum), 1,000 USDC and 10 M USDC; durations of
//! 330 s (the minimum), 52 h and 365 d; clocks at the deposit second, one second later
//! (a pending accrual) and one second before expiry; all six directions with 1, 50,
//! 10⁶ and 10¹² base units. 5,184 simulated swaps.

mod common;

use airbag_math::pm_amm::{self, Direction, Guards, MarketState};
use common::*;
use serde_json::Value;

fn state(d: &Value, sid: &str) -> (MarketState, i64, Guards) {
    let s = &d["states"][sid];
    let g = &s["guards"];
    (
        market_from_json(s),
        si64(&s["now"]),
        Guards { yes_supply: su64(&g["yes_supply"]), no_supply: su64(&g["no_supply"]), vault_amount: su64(&g["vault"]) },
    )
}

fn deltas_of(dir: Direction, s: &pm_amm::SwapOut, amount: u64) -> [i128; 8] {
    // [user_usdc, user_yes, user_no, vault, dao, creator, yes_supply, no_supply]; the
    // trader is not the authority and passes the creator account.
    let (out, swap_in, fee_out) = (s.output as i128, s.swap_in as i128, s.fee_out as i128);
    let (dao, cre) = (s.dao_cut as i128, s.creator_cut as i128);
    let a = amount as i128;
    match dir {
        Direction::UsdcToYes => [-(swap_in + dao + cre), out, 0, swap_in, dao, cre, out, 0],
        Direction::UsdcToNo => [-(swap_in + dao + cre), 0, out, swap_in, dao, cre, 0, out],
        Direction::YesToUsdc => [out - fee_out, -a, 0, -(out - fee_out + dao + cre), dao, cre, -a, 0],
        Direction::NoToUsdc => [out - fee_out, 0, -a, -(out - fee_out + dao + cre), dao, cre, 0, -a],
        Direction::YesToNo => [0, -a, out, 0, 0, 0, -a, out],
        Direction::NoToYes => [0, out, -a, 0, 0, 0, out, -a],
    }
}

#[test]
fn every_extreme_swap_matches_the_deployed_program() {
    let d = load_json("pm_amm_extreme.json");
    let rows = d["swaps"].as_array().unwrap();
    assert_eq!(rows.len(), 5_184);
    let (mut ok, mut errs, mut token_errs) = (0, 0, 0);
    let mut failures = Vec::new();
    for r in rows {
        let sid = r[0].as_str().unwrap();
        let dir = Direction::from_tag(r[1].as_u64().unwrap() as u8).unwrap();
        let amount = su64(&r[2]);
        let (mut m, now, g) = state(&d, sid);
        let got = pm_amm::swap(&mut m, now, dir, amount, 0, Some(&g));
        let label = format!("{sid} {} {amount}", dir.name());
        if r[3].as_u64().unwrap() == 1 {
            let s = match got {
                Ok(s) => s,
                Err(e) => {
                    failures.push(format!("{label}: program ok, replica {e:?}"));
                    continue;
                }
            };
            let p = r[4].as_array().unwrap();
            let post_ok = m.reserve_yes == su128(&p[0])
                && m.reserve_no == su128(&p[1])
                && m.last_accrual_ts == si64(&p[2])
                && m.cum_yes_per_share == su128(&p[3])
                && m.cum_no_per_share == su128(&p[4])
                && m.total_yes_distributed == su64(&p[5])
                && m.total_no_distributed == su64(&p[6]);
            let want: Vec<i128> = r[5].as_array().unwrap().iter().map(si128).collect();
            let have = deltas_of(dir, &s, amount);
            if !post_ok || want != have {
                failures.push(format!("{label}: post_ok={post_ok} deltas {have:?} vs {want:?}"));
            }
            ok += 1;
        } else {
            let code = r[4].as_u64().unwrap() as u32;
            if code == 1 {
                // SPL Token InsufficientFunds: the program's math and guards passed and the
                // token CPI then failed on the trader's balance.
                if let Err(e) = got {
                    failures.push(format!("{label}: program reached the token CPI, replica {e:?}"));
                }
                token_errs += 1;
            } else {
                match got {
                    Err(e) if e.code() == code => {}
                    other => failures.push(format!("{label}: program error {code}, replica {other:?}")),
                }
                errs += 1;
            }
        }
    }
    println!("{ok} successful swaps, {errs} program errors, {token_errs} token-balance failures replayed");
    assert!(failures.is_empty(), "{} mismatches:\n{}", failures.len(), failures[..failures.len().min(40)].join("\n"));
    assert_eq!((ok, errs, token_errs), (2_904, 2_167, 113));
}

// Further tests on the deployed program are withheld until the pm-AMM maintainers have
// responded to a private report; they will be published afterwards.
