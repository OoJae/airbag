//! Feature-flagged paths on a feature build of our programs
//! (`tests/litesvm/scripts/build_feature_sbf.sh`: airbag_claims with
//! `chainlink phoenix`, airbag_rungs with `chainlink`, into
//! tests/litesvm/sbf-features/). Skipped with a notice when that build is
//! missing. Never a deploy build: the deploy build has both features off.
//!
//! - rule (c): a real mainnet Chainlink Data Streams report (tx F7t8WvTL…,
//!   spikes/oracles/fixtures/chainlink_verify_example.json) verified by CPI
//!   into the mainnet verifier bytecode Gt9S41…, paying a claim, and the same
//!   report filling a voided fixing slot (`record_chainlink_checkpoint`);
//! - attached cover: `buy_claim(attached = true)` with the Hawkeye
//!   `view_liquidation_price` CPI against the one-slot mainnet snapshot of a
//!   real BTC long (spikes/phoenix/harness/fixtures).

use airbag_guard::claim::ClaimStatus;
use airbag_guard::fixing::CheckpointStatus;
use airbag_guard::onchain::GuardCode;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::AccountMeta;
use solana_signer::Signer;

fn feature_build_present() -> bool {
    let ok = repo_dir().join("tests/litesvm/sbf-features/airbag_claims.so").exists();
    if !ok {
        println!("SKIP: no feature build in tests/litesvm/sbf-features (run tests/litesvm/scripts/build_feature_sbf.sh)");
    }
    ok
}

struct ClReport {
    compressed: Vec<u8>,
    config: Address,
    obs: i64,
    price_e8: i64,
}

fn chainlink_report() -> ClReport {
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(repo_dir().join("spikes/oracles/fixtures/chainlink_verify_example.json")).unwrap()).unwrap();
    let data = hex::decode(v["compressed_ix_data_hex"].as_str().unwrap()).unwrap();
    let len = u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize;
    let compressed = data[12..12 + len].to_vec();
    assert_eq!(compressed.len(), v["snappy_compressed_len"].as_u64().unwrap() as usize);
    let ctx0 = hex::decode(v["report_context"][0].as_str().unwrap()).unwrap();
    let config = pda(&[&ctx0], &CHAINLINK);
    assert_eq!(config.to_string(), v["verify_cpi_accounts"]["config_account"].as_str().unwrap());
    let price: i128 = v["report_v3_decimal_strings"]["price"].as_str().unwrap().parse().unwrap();
    ClReport { compressed, config, obs: v["report_v3"]["observationsTimestamp"].as_i64().unwrap(), price_e8: (price / 10i128.pow(10)) as i64 }
}

#[test]
fn chainlink_rule_c_and_checkpoint_replacement() {
    if !feature_build_present() {
        return;
    }
    let rep = chainlink_report();
    let obs = rep.obs; // 2026-11-19T13:45:00Z, BTC/USD 63,097.10
    let mut w = World::boot_with(Env::with_options(Build::Features, true), obs - 4 * 86_400 - 3_600);
    let g = obs - 5_400;
    w.vol_sample(BTC, FEED_BTC, 6_400_000_000_000, g, "vol_sample (start)").expect_ok();
    w.env.set_time(g + 62);
    let now = w.env.now();
    // C: "S_T <= 63,100", touched by the Chainlink report; D: fixing at obs - 30 (t_2 = obs)
    let rc = RungKeys::new(BTC, DOWN, 6_310_000_000_000, obs + 1_800, market_id("feat/cl/C"));
    let rd = RungKeys::new(BTC, DOWN, 6_310_000_000_000, obs - 30, market_id("feat/cl/D"));
    for r in [&rc, &rd] {
        let d = w.gate(r, 6_400_000_000_000, now).dstar.to_num::<f64>();
        let d = if (0.01..=0.35).contains(&d) { d } else { 0.08 };
        w.create_and_seed(r, (d * 1e4).round() as u16, 10_000 * USD, "create_rung + seed_rung").expect_ok();
        w.init_escrow(r).expect_ok();
    }
    let alt = w.env.create_alt("cl", &rung_alt_addresses(&w, &rc));
    let mut l = w.ledger_from_chain();
    let b = w.buyer("cl", 2_000 * USD);
    w.ledger_adopt(&mut l);
    w.buy(&mut l, &rc, &b, 100 * USD, false, Some(&alt), "buy_claim (C)").expect_ok();
    // rule (c): verify CPI (cl_user PDA signs), then the window, side and spread checks
    w.env.set_time(obs + 20);
    let prover = w.actors.prover.insecure_clone();
    let pairs = [(l.claims[0].addr, ata(&b.pubkey(), &USDC))];
    let i = w.ix().prove_touch_chainlink(&rc, TABLES_V, &prover.pubkey(), rep.compressed.clone(), &rep.config, &pairs);
    let before = w.usdc(&ata(&b.pubkey(), &USDC));
    let r = w.env.send_v0("prove_touch rule (c): real Chainlink report via verifier CPI", &[i], &prover, &[], std::slice::from_ref(&alt));
    r.expect_ok();
    assert_eq!(w.usdc(&ata(&b.pubkey(), &USDC)), before + 100 * USD, "rule (c) paid the cover");
    let c: airbag_claims::state::Claim = w.read(&l.claims[0].addr);
    assert_eq!((c.status, c.proof_rule, c.proof_publish_time), (ClaimStatus::Paid as u8, 2, obs));
    assert!(r.frames.iter().any(|f| f.program == CHAINLINK.to_string() && f.depth == 2), "verifier ran as a CPI");
    // a tampered report fails inside the verifier
    let mut bad = rep.compressed.clone();
    let n = bad.len();
    bad[n - 5] ^= 0x01;
    let i = w.ix().prove_touch_chainlink(&rc, TABLES_V, &prover.pubkey(), bad, &rep.config, &pairs);
    let tampered = w.env.send_v0("prove_touch rule (c) with a tampered report", &[i], &prover, &[], std::slice::from_ref(&alt));
    // the verifier's own error (6007) from inside the CPI, not one of ours
    tampered.expect_code(6007);
    assert!(tampered.log_contains(&format!("Program {} failed", airbag_litesvm::env::CHAINLINK)), "the failure is in the Chainlink verifier frame");

    // record_chainlink_checkpoint: D's slot 2 (t_2 = obs) is voided by an equivocation, then filled by the report
    let fixing = rd.fixing;
    let recorder = w.actors.cranker.insecure_clone();
    for k in 0..5u8 {
        let tk = rd.end_ts + 15 * k as i64;
        let pu = w.env.inject_print(&format!("d-cp{k}"), Print { prev_publish_time: Some(tk), ..Print::new(FEED_BTC, 6_300_000_000_000 + k as i64 * 1_000_000, tk + 1) });
        w.env.set_time(tk + 3);
        let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), k, &pu, &REC_PRO, false);
        w.env.send(&format!("record_checkpoint (D slot {k})"), &[i], &recorder, &[]).expect_ok();
    }
    let t2 = rd.end_ts + 30;
    let eq = w.env.inject_print("d-equiv", Print { prev_publish_time: Some(t2), ..Print::new(FEED_BTC, 6_300_000_000_009, t2 + 1) });
    let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), 2, &eq, &REC_PRO, true);
    w.env.send("challenge_checkpoint (equivocation voids D slot 2)", &[i], &recorder, &[]).expect_ok();
    let i = w.ix().record_chainlink_checkpoint(&fixing, &recorder.pubkey(), 2, rep.compressed.clone(), &rep.config);
    w.env.send_v0("record_chainlink_checkpoint (real report fills the voided slot)", &[i], &recorder, &[], std::slice::from_ref(&alt)).expect_ok();
    let f: airbag_rungs::Fixing = w.read(&fixing);
    assert_eq!(f.checkpoints[2].status, CheckpointStatus::Chainlink as u8);
    assert_eq!(f.checkpoints[2].publish_time, obs);
    assert_eq!(f.checkpoints[2].value_e18 / 10i128.pow(10), rep.price_e8 as i128);
    // after the windows: normal settlement on 4 Pyth + 1 Chainlink slots, D resolved
    w.env.set_time(w.env.now() + 601);
    let i = w.ix().settle_rungs(&fixing, &[&rd], false);
    w.env.send("settle_rungs (4 Pyth + 1 Chainlink slots)", &[i], &recorder, &[]).expect_ok();
    let rung: airbag_rungs::Rung = w.read(&rd.rung);
    assert_eq!(rung.status, airbag_rungs::RUNG_SETTLED);
    report::write(&w.env, "features_chainlink");
}

#[test]
fn attached_cover_reads_hawkeye_on_the_trader_snapshot() {
    if !feature_build_present() {
        return;
    }
    // the trader of the snapshot is a real wallet: act as it with sigverify off
    let mut env = Env::with_options(Build::Features, false);
    let m = env.load_phoenix();
    let trader: Address = m["trader"]["trader_account"].as_str().unwrap().parse().unwrap();
    let authority: Address = m["trader"]["authority"].as_str().unwrap().parse().unwrap();
    let acct = |n: &str| -> Address { m["accounts"][n]["pubkey"].as_str().unwrap().parse().unwrap() };
    let snapshot_time = m["snapshot"]["block_time"].as_i64().unwrap();
    let mut w = World::boot_with(env, snapshot_time - 4 * 86_400 - 3_600);
    let g = snapshot_time / 60 * 60 - 60;
    w.vol_sample(BTC, FEED_BTC, 6_204_000_000_000, g, "vol_sample (start)").expect_ok();
    w.env.set_time(g + 62);
    let now = w.env.now();
    // the snapshot's BTC long: liquidation 55,251, mark 62,040 (hawkeye_views.json); a Down barrier between them
    let r = RungKeys::new(BTC, DOWN, 6_000_000_000_000, now + 86_400, market_id("feat/hawkeye"));
    let d = w.gate(&r, 6_204_000_000_000, now).dstar.to_num::<f64>();
    println!("attached rung D* at 62,040: {d:.4}");
    w.create_and_seed(&r, (d * 1e4).round() as u16, 10_000 * USD, "create_rung + seed_rung").expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("hawkeye", &rung_alt_addresses(&w, &r));
    w.env.fund(&authority, 10_000_000_000);
    w.env.give_usdc(&authority, 1_000 * USD);
    let rem = [
        AccountMeta::new_readonly(HAWKEYE, false),
        AccountMeta::new_readonly(program_data_of(&HAWKEYE), false),
        AccountMeta::new_readonly(a(airbag_guard::ids::PHOENIX_PROGRAM_ID), false),
        AccountMeta::new_readonly(acct("global_config"), false),
        AccountMeta::new_readonly(acct("global_trader_index_0"), false),
        AccountMeta::new_readonly(acct("active_trader_buffer_0"), false),
        AccountMeta::new_readonly(acct("perp_asset_map"), false),
        AccountMeta::new_readonly(trader, false),
    ];
    let buy = |w: &mut World, label: &str, buyer: &Address, barrier_ok: bool| {
        let now = w.env.now();
        let spot = w.spot_matching_pool(&r, now);
        let pu = w.buy_print(&r, spot, label);
        let (_, q) = w.quote(&r, spot, 100 * USD);
        let nonce = w.next_nonce();
        let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: true };
        let mut i = w.ix().buy_claim(&r, TABLES_V, buyer, args, &pu, &REC_PRO);
        i.accounts.extend(rem.iter().cloned());
        let _ = barrier_ok;
        (w.env.send_v0_as(label, &[i], buyer, std::slice::from_ref(&alt)), nonce)
    };
    let (rep, nonce) = buy(&mut w, "buy_claim attached (Hawkeye view_liquidation_price CPI)", &authority, true);
    rep.expect_ok();
    let c: airbag_claims::state::Claim = w.read(&r.claim(&authority, nonce));
    assert_eq!(c.phoenix_trader, trader);
    println!("attached claim: trader {} subaccount {} liq {} (1e-8 USD)", c.phoenix_trader, c.phoenix_subaccount, c.liq_price_e8);
    assert_eq!(c.liq_price_e8, 5_525_100_000_000, "Hawkeye liquidation price 55,251 (ticks x $1)");
    assert!(rep.frames.iter().any(|f| f.program == HAWKEYE.to_string() && f.depth == 2), "Hawkeye ran as a CPI");
    // someone else cannot attach cover to that trader account
    let stranger = kp("stranger");
    w.env.fund(&stranger.pubkey(), 10_000_000_000);
    w.env.give_usdc(&stranger.pubkey(), 1_000 * USD);
    w.usdc_supply0 = w.env.mint_supply(&USDC);
    let (rep, _) = buy(&mut w, "buy_claim attached by a wallet that is not the trader's authority", &stranger.pubkey(), true);
    rep.expect(guard_err(GuardCode::TraderAccountMismatch));
    // a Hawkeye redeploy disables attached buys only
    w.env.set_program_data(&HAWKEYE, SLOT0 - 3, None);
    let (rep, _) = buy(&mut w, "buy_claim attached after an unpinned Hawkeye redeploy", &authority, true);
    rep.expect(guard_err(GuardCode::ProgramUpgraded));
    let _ = Account::default();
    report::write(&w.env, "features_hawkeye");
}

/// The exposure cap (`airbag_guard::phoenix::check_exposure`): attached cover may
/// not exceed the position's notional at the mark, which `buy_claim` reads by a
/// `view_margin_for_asset` CPI right after `view_liquidation_price`. On the
/// snapshot's real BTC long that is 76 base lots x 62,040 = $471.504 (the
/// harness decoded the same 471,504,000 quote lots with the Rise SDK). The vault
/// runs at tier 2 ($500 per claim) so its own tier cap is not the one that binds.
#[test]
fn attached_cover_is_capped_by_the_verified_exposure() {
    if !feature_build_present() {
        return;
    }
    let mut env = Env::with_options(Build::Features, false);
    let m = env.load_phoenix();
    let trader: Address = m["trader"]["trader_account"].as_str().unwrap().parse().unwrap();
    let authority: Address = m["trader"]["authority"].as_str().unwrap().parse().unwrap();
    let acct = |n: &str| -> Address { m["accounts"][n]["pubkey"].as_str().unwrap().parse().unwrap() };
    let snapshot_time = m["snapshot"]["block_time"].as_i64().unwrap();
    let mut w = World::boot_custom(
        env,
        snapshot_time - 4 * 86_400 - 3_600,
        |a, k| {
            let mut p = airbag_vault::VaultParams::starter(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc);
            p.tier = 2;
            p
        },
        100_000 * USD,
    );
    let g = snapshot_time / 60 * 60 - 60;
    w.vol_sample(BTC, FEED_BTC, 6_204_000_000_000, g, "vol_sample (start)").expect_ok();
    w.env.set_time(g + 62);
    let now = w.env.now();
    let r = RungKeys::new(BTC, DOWN, 6_000_000_000_000, now + 86_400, market_id("feat/hawkeye-cap"));
    let d = w.gate(&r, 6_204_000_000_000, now).dstar.to_num::<f64>();
    w.create_and_seed(&r, (d * 1e4).round() as u16, 10_000 * USD, "create_rung + seed_rung").expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("hawkeye-cap", &rung_alt_addresses(&w, &r));
    w.env.fund(&authority, 10_000_000_000);
    w.env.give_usdc(&authority, 2_000 * USD);
    let rem = vec![
        AccountMeta::new_readonly(HAWKEYE, false),
        AccountMeta::new_readonly(program_data_of(&HAWKEYE), false),
        AccountMeta::new_readonly(a(airbag_guard::ids::PHOENIX_PROGRAM_ID), false),
        AccountMeta::new_readonly(acct("global_config"), false),
        AccountMeta::new_readonly(acct("global_trader_index_0"), false),
        AccountMeta::new_readonly(acct("active_trader_buffer_0"), false),
        AccountMeta::new_readonly(acct("perp_asset_map"), false),
        AccountMeta::new_readonly(trader, false),
    ];
    let exposure = 471_504_000u64;
    let buy = |w: &mut World, label: &str, cover: u64, rem: &[AccountMeta]| {
        let now = w.env.now();
        let spot = w.spot_matching_pool(&r, now);
        let pu = w.buy_print(&r, spot, label);
        let (_, q) = w.quote(&r, spot, cover);
        let nonce = w.next_nonce();
        let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: true };
        let mut i = w.ix().buy_claim(&r, TABLES_V, &authority, args, &pu, &REC_PRO);
        i.accounts.extend(rem.iter().cloned());
        (w.env.send_v0_as(label, &[i], &authority, std::slice::from_ref(&alt)), nonce)
    };
    // one base unit over the exposure: refused before the swap, with the cap in the log
    let (rep, _) = buy(&mut w, "buy_claim attached, cover $471.504001 > exposure $471.504 (refused)", exposure + 1, &rem);
    rep.expect(guard_err(GuardCode::CoverAboveTierCap));
    assert!(rep.log_contains("CoverAboveTierCap { cover: 471504001, cap: 471504000 }"), "the exposure is the cap that binds");
    assert!(!rep.frames.iter().any(|f| f.program == PM_AMM.to_string()), "refused before the pm-AMM swap");
    assert_eq!(rep.frames.iter().filter(|f| f.program == HAWKEYE.to_string()).count(), 2, "both views ran");
    // exactly at the exposure: sold
    let (rep, nonce) = buy(&mut w, "buy_claim attached, cover = exposure $471.504 (view_liquidation_price + view_margin_for_asset CPIs)", exposure, &rem);
    rep.expect_ok();
    let c: airbag_claims::state::Claim = w.read(&r.claim(&authority, nonce));
    assert_eq!((c.cover, c.phoenix_trader, c.liq_price_e8), (exposure, trader, 5_525_100_000_000));
    let hawkeye: Vec<u64> = rep.frames.iter().filter(|f| f.program == HAWKEYE.to_string()).map(|f| f.cu).collect();
    println!("Hawkeye CPIs at the cap: {hawkeye:?} CU; buy_claim tx {} CU", rep.tx_cu);
    // Hawkeye accounts missing: refused, nothing read
    let (rep, _) = buy(&mut w, "buy_claim attached without the Hawkeye accounts (refused)", 100 * USD, &[]);
    rep.expect(claims_err(airbag_claims::errors::ClaimsError::MissingAccount));
    let (rep, _) = buy(&mut w, "buy_claim attached without the trader account (refused)", 100 * USD, &rem[..6]);
    rep.expect(claims_err(airbag_claims::errors::ClaimsError::MissingAccount));
    // another account in Hawkeye's place: refused by the pin check
    let mut wrong = rem.clone();
    wrong[1] = AccountMeta::new_readonly(program_data_of(&PM_AMM), false);
    let (rep, _) = buy(&mut w, "buy_claim attached with another ProgramData as Hawkeye's (refused)", 100 * USD, &wrong);
    rep.expect_err();
    // Hawkeye redeployed (its ProgramData slot moved): attached buys stop, at or under the cap
    w.env.set_program_data(&HAWKEYE, SLOT0 - 3, None);
    let (rep, _) = buy(&mut w, "buy_claim attached, cover $100, after a Hawkeye redeploy (refused)", 100 * USD, &rem);
    rep.expect(guard_err(GuardCode::ProgramUpgraded));
    report::write(&w.env, "features_hawkeye_cap");
}
