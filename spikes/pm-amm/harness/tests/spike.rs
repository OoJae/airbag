//! `cargo test` for the pm-AMM spike. The full scenario runs once (OnceLock) and
//! every test asserts on its report.

use std::sync::OnceLock;

use pm_amm_harness::env::{anchor_discriminator, spike_dir};
use pm_amm_harness::scenario::{self, SpikeOutput};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn spike() -> &'static SpikeOutput {
    static OUT: OnceLock<SpikeOutput> = OnceLock::new();
    OUT.get_or_init(scenario::run)
}

fn idl() -> Value {
    let p = spike_dir().join("../../idls/pm_amm.json");
    serde_json::from_slice(&std::fs::read(&p).expect("idls/pm_amm.json")).unwrap()
}

fn sha256_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn deployed_elf_hashes() {
    let d = spike_dir();
    let so = std::fs::read(d.join("pm_amm.so")).unwrap();
    assert_eq!(so.len(), 1_513_032);
    assert_eq!(sha256_hex(&so), "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457");
    assert_eq!(&so[..4], b"\x7fELF");
    assert_eq!(u32::from_le_bytes(so[0x30..0x34].try_into().unwrap()), 0, "SBPF v0 (e_flags = 0)");
    for (f, h) in [
        ("deps/spl_token.so", "8190d3f7ceb6cb7a7a8d8924bff89f9f611e15ce1f806f2b6237f3311a98f697"),
        ("deps/spl_associated_token_account.so", "6804554e69fd3a58caa191dc4a58f4c67223d30ca28ab8987f39fc18d2f7374d"),
        ("deps/mpl_token_metadata.so", "99ee61a5159e15a359b01298b52c9f9f912eb19e47bdfe83987c16de52a4b1ff"),
    ] {
        assert_eq!(sha256_hex(&std::fs::read(d.join(f)).unwrap()), h, "{f}");
    }
}

#[test]
fn idl_discriminators_are_anchor_sha256() {
    let j = idl();
    assert_eq!(j["address"], "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
    assert_eq!(j["metadata"]["spec"], "0.1.0");
    let ixs = j["instructions"].as_array().unwrap();
    assert_eq!(ixs.len(), 34);
    for ix in ixs {
        let name = ix["name"].as_str().unwrap();
        let disc: Vec<u8> = ix["discriminator"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect();
        assert_eq!(disc, anchor_discriminator("global", name).to_vec(), "{name}");
    }
    for a in j["accounts"].as_array().unwrap() {
        let name = a["name"].as_str().unwrap();
        let disc: Vec<u8> = a["discriminator"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect();
        assert_eq!(disc, anchor_discriminator("account", name).to_vec(), "{name}");
    }
    assert_eq!(j["errors"].as_array().unwrap().len(), 55);
    assert_eq!(j["errors"][0]["code"], 6000);
}

/// Every instruction discriminator must be embedded in the deployed .text as an
/// `lddw` immediate (Anchor's dispatcher compares the 8 bytes as one u64).
#[test]
fn idl_discriminators_present_in_deployed_bytecode() {
    let so = std::fs::read(spike_dir().join("pm_amm.so")).unwrap();
    for ix in idl()["instructions"].as_array().unwrap() {
        let d: Vec<u8> = ix["discriminator"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect();
        let hits = (0..so.len().saturating_sub(16))
            .step_by(8)
            .filter(|&p| so[p] == 0x18 && so[p + 8] == 0 && so[p + 4..p + 8] == d[0..4] && so[p + 12..p + 16] == d[4..8])
            .count();
        assert_eq!(hits, 1, "{}", ix["name"]);
    }
    for a in idl()["accounts"].as_array().unwrap() {
        let d: Vec<u8> = a["discriminator"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect();
        assert!(so.windows(8).any(|w| w == d.as_slice()), "{}", a["name"]);
    }
}

/// Field order/sizes of `Market` in the IDL must give the offsets used by the decoder.
#[test]
fn idl_market_layout_matches_decoder_offsets() {
    use pm_amm_harness::vendored::market::market_offsets as o;
    let j = idl();
    let t = j["types"].as_array().unwrap().iter().find(|t| t["name"] == "Market").unwrap();
    let mut off = 8usize;
    let mut seen = std::collections::BTreeMap::new();
    for f in t["type"]["fields"].as_array().unwrap() {
        seen.insert(f["name"].as_str().unwrap().to_string(), off);
        off += match &f["type"] {
            Value::String(s) => match s.as_str() {
                "pubkey" => 32,
                "u64" | "i64" => 8,
                "u128" => 16,
                "u16" => 2,
                "u8" | "bool" => 1,
                other => panic!("{other}"),
            },
            Value::Object(m) if m.contains_key("array") => m["array"][1].as_u64().unwrap() as usize,
            other => panic!("{other}"),
        };
    }
    assert_eq!(seen["l_zero"], o::L_ZERO);
    assert_eq!(seen["reserve_yes"], o::RESERVE_YES);
    assert_eq!(seen["reserve_no"], o::RESERVE_NO);
    assert_eq!(seen["last_accrual_ts"], o::LAST_ACCRUAL_TS);
    assert_eq!(seen["total_lp_shares"], o::TOTAL_LP_SHARES);
    assert_eq!(seen["initial_price_bps"], o::INITIAL_PRICE_BPS);
    assert_eq!(seen["unclaimed_excess_no"], o::UNCLAIMED_EXCESS_NO);
    assert_eq!(off, o::SERIALIZED_END);
}

#[test]
fn host_math_reproduces_every_vector_bit_for_bit() {
    let out = spike();
    assert!(out.mismatches.is_empty(), "mismatches: {:#?}", out.mismatches);
    let s = &out.report["golden_summary"];
    assert!(s["vectors"].as_u64().unwrap() >= 100);
}

#[test]
fn golden_json_on_disk_is_reproducible() {
    // Compare the exact text the `spike` binary writes (f64 fields would not
    // round-trip bit-exactly through serde_json's default float parser).
    let out = spike();
    let p = spike_dir().join("golden.json");
    if let Ok(disk) = std::fs::read_to_string(&p) {
        let fresh = serde_json::to_string_pretty(&out.golden).unwrap();
        assert!(disk == fresh, "golden.json differs from a fresh run; re-run `cargo run --bin spike`");
    }
}

fn edge(label: &str) -> Value {
    spike().report["edge_constraints"][label].clone()
}

#[test]
fn edge_constraints() {
    // InvalidDuration = 6012, InvalidPrice = 6009, InvalidName = 6016, InvalidBudget = 6013,
    // Unauthorized = 6008, SlippageExceeded = 6007, InsufficientLiquidity = 6004,
    // MarketNotExpired = 6003, MarketNotResolved = 6001, InsufficientBalance = 6006
    assert_eq!(edge("duration_300s (end_ts = now+300)")["custom_code"], 6012);
    assert_eq!(edge("duration_301s (end_ts = now+301)")["ok"], true);
    assert_eq!(edge("duration_330s")["ok"], true);
    assert_eq!(edge("duration_50y_plus_1s")["custom_code"], 6012);
    assert_eq!(edge("initial_price_bps_99")["custom_code"], 6009);
    assert_eq!(edge("initial_price_bps_100")["ok"], true);
    assert_eq!(edge("initial_price_bps_9900")["ok"], true);
    assert_eq!(edge("initial_price_bps_9901")["custom_code"], 6009);
    assert_eq!(edge("initial_price_bps_0 (legacy 50/50)")["ok"], true);
    assert_eq!(edge("name_empty")["custom_code"], 6016);
    assert_eq!(edge("name_65_bytes")["custom_code"], 6016);
    assert_eq!(edge("duplicate_market_id: first create")["ok"], true);
    assert_eq!(edge("duplicate_market_id: second create (same id)")["ok"], false);
    assert_eq!(edge("duplicate_market_id: other authority")["ok"], false);
    assert_eq!(edge("swap_before_any_deposit")["custom_code"], 6004);
    assert_eq!(edge("deposit_999_base_units (< MIN_DEPOSIT 1000)")["custom_code"], 6013);
    assert_eq!(edge("swap_creator_usdc_None_by_non_authority")["custom_code"], 6008);
    assert_eq!(edge("swap_dao_usdc_not_owned_by_PROTOCOL_DAO")["custom_code"], 6008);
    // passing the trader's own user_collateral as creator_usdc trips Anchor's duplicate-mutable check first
    assert_eq!(edge("swap_creator_usdc_owned_by_non_authority")["custom_code"], 2040);
    assert_eq!(edge("swap_creator_usdc_separate_account_not_owned_by_authority")["custom_code"], 6008);
    assert_eq!(edge("swap_by_authority_with_creator_usdc_eq_user_collateral")["custom_code"], 2040);
    assert_eq!(edge("swap_min_output_too_high")["custom_code"], 6007);
    assert_eq!(edge("swap_amount_in_0")["custom_code"], 6013);
    assert_eq!(edge("resolve_before_end_ts")["custom_code"], 6003);
    assert_eq!(edge("claim_winnings_before_resolution")["custom_code"], 6001);
    assert_eq!(edge("redeem_pair_without_both_sides")["custom_code"], 6006);
}

#[test]
fn lifecycle_outcomes() {
    let r = &spike().report;
    let e = &r["expiry_and_settlement"];
    assert_eq!(e["swap_at_end_ts"]["custom_code"], 6002, "MarketExpired");
    assert_eq!(e["deposit_at_end_ts"]["custom_code"], 6002, "MarketExpired");
    assert_eq!(e["resolve_by_non_authority"]["custom_code"], 6008, "Unauthorized");
    assert_eq!(e["withdraw_after_resolve"]["custom_code"], 6000, "MarketAlreadyResolved");
    assert_eq!(e["re_resolve"]["custom_code"], 6000, "MarketAlreadyResolved");
    assert_eq!(e["lp_position_closed"], true);
    assert_eq!(e["claim_winnings_trader"]["yes_ata_closed"], true);
    assert_eq!(e["claim_winnings_trader"]["no_ata_closed"], true);
    // fee split: every USDC-leg swap by a non-creator pays DAO and creator half each (creator gets the odd unit)
    for s in r["swaps"].as_array().unwrap() {
        let d = &s["token_deltas"];
        let dao: i128 = d["dao_usdc"].as_str().unwrap().parse().unwrap();
        let cr: i128 = d["creator_usdc"].as_str().unwrap().parse().unwrap();
        let dir = s["direction"].as_str().unwrap();
        if dir == "YesToNo" || dir == "NoToYes" {
            assert_eq!((dao, cr), (0, 0), "YES<->NO swaps are fee-free");
        } else if dir.starts_with("UsdcToYes (signer = market.authority") {
            assert!(dao > 0);
        } else {
            assert!(dao > 0 && (cr == dao || cr == dao + 1), "{dir}: dao={dao} creator={cr}");
        }
    }
    // synthetic mint_pair: deposit + withdraw in one tx gives ~1 YES + 1 NO per USDC, no fee
    let sm = &r["synthetic_mint_pair"];
    assert_eq!(sm["ok"], true);
    assert_eq!(sm["fees_paid"]["dao"], 0);
    assert!(sm["usdc_lost_to_rounding"].as_i64().unwrap() <= 2, "{sm}");
    // PDA-signer simulation
    let p = &r["pda_signer_simulation"];
    assert_eq!(p["pda"]["is_on_curve"], false);
    for k in [
        "initialize_market_with_pda_authority",
        "deposit_liquidity_by_pda_lp",
        "swap_by_pda_as_authority_creator_usdc_None",
        "user_signed_swap_creator_fee_to_pda_ata",
        "resolve_market_by_pda",
    ] {
        assert_eq!(p[k]["ok"], true, "{k}: {}", p[k]);
    }
}

#[test]
fn swap_compute_units_are_in_the_measured_range() {
    // Devnet measurement in the research brief: 479,373 CU for a direct swap.
    let g = &spike().report["quote_grid_summary"]["swap_cu_range_pm_amm_ix"];
    let (lo, hi) = (g[0].as_u64().unwrap(), g[1].as_u64().unwrap());
    assert!(lo > 50_000 && hi < 1_400_000, "{lo}..{hi}");
}
