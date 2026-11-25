//! Deployment hardening (docs/REVIEW-p1.md, docs/REVIEW-programs.md §"Hardening
//! pass"), on SBF bytecode:
//!
//! - P1-H1 `admin_instructions_fit_a_packet_and_a_squads_proposal`: every
//!   admin, deployer and guardian instruction (the staged config and tables
//!   included) fits one 1,232-byte legacy transaction AND one Squads v4
//!   `vault_transaction_create` proposal with a priority fee
//!   (`airbag_litesvm::squads`, layout cited there). The boot path itself is
//!   staged, and `env::check_packet_size` no longer exempts any admin
//!   instruction.
//! - P1-L1 `frozen_terms_survive_a_config_change`: a config that would make
//!   open claims unpayable (300 s arm delay, $500 rule-(a) budget, 2 h grace)
//!   applies to new rungs only.
//! - P1-L1 follow-up `a_rung_joins_a_fixing_only_on_its_frozen_feeds`: after
//!   a config moves an asset to another feed, a new rung on an existing
//!   fixing (frozen on the old feed) is refused (`FixingFeedMismatch`); on a
//!   new end time it is created on the new feed.
//! - P1-L3 `outside_liquidity_does_not_lift_the_rung_cap`: a third party's
//!   `deposit_liquidity` doubles the pool; the per-rung cap stays on the
//!   vault's own share.
//! - Capital model v2 `recoverable_first_parameters`: the launch default
//!   (`VaultParams::recoverable_first`): $5,000 max seed, no 5 × pool-value
//!   cap, cover / ladder shares of the reserve.

use airbag_guard::claim::ClaimStatus;
use airbag_guard::onchain::GuardCode;
use airbag_guard::pyth::TouchRule;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::squads::{legacy_size, Squads};
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
use anchor_lang::{InstructionData, ToAccountMetas};
use solana_address::Address;
use solana_instruction::Instruction;
use solana_signer::Signer;

const B: i64 = 6_200_000_000_000;

#[derive(serde::Serialize)]
struct SizeRow {
    instruction: String,
    signer: String,
    data_bytes: usize,
    accounts: usize,
    legacy_bytes: usize,
    squads_proposal_bytes: Option<usize>,
    squads_proposal_with_priority_fee_bytes: Option<usize>,
}

#[test]
fn admin_instructions_fit_a_packet_and_a_squads_proposal() {
    // the boot itself is staged: every transaction passed the packet guard
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let (admin, deployer, guardian) = (w.actors.admin.pubkey(), w.actors.deployer.pubkey(), w.actors.guardian.pubkey());
    let cranker = w.actors.cranker.pubkey();
    let sq = Squads::new("airbag-admin");
    let ix = w.ix();
    let params = airbag_rungs::logic::default_config_params(admin, guardian, w.actors.factory.pubkey());
    let cfg_bytes = borsh_bytes(&params);
    let tab_bytes = borsh_bytes(&suite_tables());
    let vp = airbag_vault::VaultParams::recoverable_first(admin, w.actors.keeper.pubkey(), guardian, w.k.treasury_usdc);
    let all_pd: Vec<Address> = [REC_CORE, REC_PRO, WH_CORE, WH_PRO, CHAINLINK, HAWKEYE].iter().map(program_data_of).collect();
    let rungs_admin = |a: Instruction| a;
    let mut cases: Vec<(String, Address, Instruction, bool)> = Vec::new();
    // (label, signer, instruction, proposed through Squads)
    for (i, c) in ix.stage_chunks(&deployer, airbag_rungs::STAGE_KIND_CONFIG, &cfg_bytes).into_iter().enumerate() {
        cases.push((format!("stage_write config chunk {i} (upgrade authority, before init)"), deployer, c, true));
    }
    for (i, c) in ix.stage_chunks(&admin, airbag_rungs::STAGE_KIND_CONFIG, &cfg_bytes).into_iter().enumerate() {
        cases.push((format!("stage_write config chunk {i} (admin)"), admin, c, true));
    }
    for (i, c) in ix.stage_chunks(&admin, airbag_rungs::STAGE_KIND_TABLES, &tab_bytes).into_iter().enumerate() {
        cases.push((format!("stage_write tables chunk {i} (admin)"), admin, c, true));
    }
    let h = airbag_rungs::logic::stage_hash(&cfg_bytes);
    cases.push(("initialize_config (from the stage)".into(), deployer, ix.initialize_config(h), true));
    cases.push(("propose_config (from the stage)".into(), admin, ix.propose_config(&admin, h), true));
    let cancel_config = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelConfig { admin, config: w.k.config, pending: w.k.pending_config, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelConfig {}.data(),
    };
    cases.push(("cancel_config".into(), admin, cancel_config, true));
    cases.push(("apply_config (anyone)".into(), cranker, ix.apply_config(), false));
    cases.push(("propose_repin (all 6 pins)".into(), admin, rungs_admin(ix.propose_repin(0b11_1111, [1; 6], &all_pd)), true));
    cases.push(("apply_repin (anyone)".into(), cranker, ix.apply_repin(), false));
    let cancel_repin = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelRepin { admin, config: w.k.config, pending: w.k.pending_repin, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelRepin {}.data(),
    };
    cases.push(("cancel_repin".into(), admin, cancel_repin, true));
    cases.push(("set_pause (admin)".into(), admin, ix.set_pause(&admin, false, false), true));
    cases.push(("set_pause (guardian)".into(), guardian, ix.set_pause(&guardian, true, true), true));
    cases.push(("init_vol".into(), admin, ix.init_vol(2, 6_000), true));
    cases.push(("update_tables (from the stage)".into(), admin, ix.update_tables(2, airbag_rungs::logic::stage_hash(&tab_bytes)), true));
    let cancel_tables = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelTables { admin, config: w.k.config, tables: Keys::tables(2), instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelTables {}.data(),
    };
    cases.push(("cancel_tables".into(), admin, cancel_tables, true));
    cases.push(("activate_tables (anyone)".into(), cranker, ix.activate_tables(2), false));
    cases.push(("flag_dependency_change (anyone)".into(), cranker, ix.flag_dependency_change(0, program_data_of(&REC_CORE)), false));
    cases.push(("initialize_vault (Recoverable-first params)".into(), deployer, ix.initialize_vault(vp), true));
    cases.push(("queue_params".into(), admin, ix.queue_params(vp), true));
    let cancel_params = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::VaultAdmin { admin, vault: w.k.vault, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_vault::instruction::CancelParams {}.data(),
    };
    cases.push(("cancel_params".into(), admin, cancel_params, true));
    cases.push(("apply_params (anyone)".into(), cranker, ix.apply_params(), false));
    cases.push(("clear_pm_amm_halt (anyone)".into(), cranker, ix.clear_pm_amm_halt(), false));
    cases.push(("team_deposit".into(), admin, ix.team_deposit(&ata(&sq.vault, &USDC), 1_000 * USD), true));
    let req = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::VaultAdmin { admin, vault: w.k.vault, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_vault::instruction::RequestWithdrawal { amount: 1, destination: w.team_wallet }.data(),
    };
    cases.push(("request_withdrawal".into(), admin, req, true));
    let cancel_w = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::CancelWithdrawal { signer: guardian, vault: w.k.vault }.to_account_metas(None),
        data: airbag_vault::instruction::CancelWithdrawal {}.data(),
    };
    cases.push(("cancel_withdrawal (guardian)".into(), guardian, cancel_w, true));
    let exec_w = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::ExecuteWithdrawal {
            vault: w.k.vault,
            vault_authority: w.k.vault_authority,
            reserve: w.k.reserve,
            destination: w.team_wallet,
            token_program: TOKEN,
        }
        .to_account_metas(None),
        data: airbag_vault::instruction::ExecuteWithdrawal {}.data(),
    };
    cases.push(("execute_withdrawal (anyone)".into(), cranker, exec_w, false));

    let mut rows = Vec::new();
    println!("{:<62} {:>6} {:>5} {:>7} {:>7} {:>7}", "instruction", "data", "accts", "legacy", "squads", "+fee");
    for (label, signer, i, squads) in &cases {
        let legacy = legacy_size(&[set_compute_unit_limit_ix(400_000), i.clone()], signer);
        let (sq_bare, sq_fee) = if *squads {
            let inner = sq.as_vault(signer, i);
            (Some(sq.proposal_size(std::slice::from_ref(&inner), false)), Some(sq.proposal_size(std::slice::from_ref(&inner), true)))
        } else {
            (None, None)
        };
        println!(
            "{:<62} {:>6} {:>5} {:>7} {:>7} {:>7}",
            label,
            i.data.len(),
            i.accounts.len(),
            legacy,
            sq_bare.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
            sq_fee.map(|v| v.to_string()).unwrap_or_else(|| "-".into())
        );
        assert!(legacy <= PACKET_DATA_SIZE, "{label}: {legacy} B legacy");
        if let Some(v) = sq_fee {
            assert!(v <= PACKET_DATA_SIZE, "{label}: the Squads proposal is {v} B");
        }
        rows.push(SizeRow {
            instruction: label.clone(),
            signer: if signer == &deployer { "upgrade authority" } else if signer == &admin { "admin" } else if signer == &guardian { "guardian" } else { "anyone" }.into(),
            data_bytes: i.data.len(),
            accounts: i.accounts.len(),
            legacy_bytes: legacy,
            squads_proposal_bytes: sq_bare,
            squads_proposal_with_priority_fee_bytes: sq_fee,
        });
    }
    // the largest chunk the program accepts, through Squads with a priority fee
    let worst = rows.iter().filter_map(|r| r.squads_proposal_with_priority_fee_bytes).max().unwrap();
    println!("largest Squads proposal: {worst} B ({} B to spare)", PACKET_DATA_SIZE - worst);
    // the old one-shot instructions, for the record (docs/CU_TABLE.md §6.1)
    let old = 8 + cfg_bytes.len();
    println!("before staging: propose_config carried {old} B of instruction data alone (> {PACKET_DATA_SIZE} B)");
    assert!(old > PACKET_DATA_SIZE);

    // and the staged path runs: the admin proposes a config change with the
    // chunks it would send through Squads, and it applies after 72 h
    let mut p2 = params;
    p2.policy.buy_max_staleness_s = 4;
    w.stage_and_propose_config(&p2).expect_ok();
    let pending: airbag_rungs::PendingConfig = w.read(&w.k.pending_config);
    assert_eq!(pending.params, p2, "the decoded params sit in PendingConfig for the whole timelock");
    let st: airbag_rungs::Stage = w.read(&w.k.stage_config);
    assert!(st.bytes.is_empty() && st.writer == Address::default(), "the stage is consumed");
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().apply_config();
    w.env.send("apply_config (staged proposal)", &[i], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.params.policy.buy_max_staleness_s, 4);
    // a stage written by someone else cannot be proposed, and the hash binds it
    let mut p3 = params;
    p3.policy.buy_max_staleness_s = 3;
    let b3 = borsh_bytes(&p3);
    let adm = w.actors.admin.insecure_clone();
    w.stage(&adm, airbag_rungs::STAGE_KIND_CONFIG, &b3);
    let i = w.ix().propose_config(&adm.pubkey(), airbag_rungs::logic::stage_hash(&cfg_bytes));
    w.env.send("propose_config naming the hash of other params", &[i], &adm, &[]).expect(rungs_err(airbag_rungs::errors::RungsError::StageHashMismatch));
    let g = w.actors.guardian.insecure_clone();
    let i = w.ix().stage_write(&g.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, 0, &b3[..64]);
    w.env.send("stage_write by the guardian (refused)", &[i], &g, &[]).expect(rungs_err(airbag_rungs::errors::RungsError::StageNotAuthorized));
    let i = w.ix().stage_write(&adm.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, 1_200, &b3[..64]);
    w.env.send("stage_write past the end of ConfigParams (refused)", &[i], &adm, &[]).expect(rungs_err(airbag_rungs::errors::RungsError::StageInvalid));

    let path = repo_dir().join("tests/litesvm/results/hardening_sizes.json");
    std::fs::write(&path, serde_json::to_string_pretty(&rows).unwrap()).unwrap();
    report::write(&w.env, "hardening_admin");
}

#[test]
fn frozen_terms_survive_a_config_change() {
    let t_end = P_BTC + 8 * 86_400;
    let mut live = Live::new("hard/terms", B, t_end);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("terms", 5_000 * USD);
    w.ledger_adopt(l);
    for k in 0..6 {
        w.buy(l, r, &b, 100 * USD, false, Some(alt), &format!("buy_claim $100 #{k}")).expect_ok();
    }
    let t0 = l.claims[0].t0;
    let rung0: airbag_rungs::Rung = w.read(&r.rung);
    assert_eq!((rung0.terms.arm_delay_s, rung0.terms.size_threshold, rung0.terms.proof_grace_s), (30, 1_000 * USD, 3_600));
    // a config that would make these claims unpayable if read live: a 300 s arm
    // delay (the touch below is 40 s after the buys), a $500 rule-(a) budget
    // (six $100 claims) and a 2 h grace
    let admin = w.actors.admin.pubkey();
    let mut p = airbag_rungs::logic::default_config_params(admin, w.actors.guardian.pubkey(), w.actors.factory.pubkey());
    p.policy.arm_delay_s = 300;
    p.policy.proof_grace_s = 7_200;
    p.assets[BTC as usize].size_threshold = 500 * USD;
    w.stage_and_propose_config(&p).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().apply_config();
    w.env.send("apply_config (300 s arm delay, $500 budget, 2 h grace)", &[i], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.params.policy.arm_delay_s, 300);
    // a touch 40 s after the buys, proven now: the rung's frozen terms pay all six
    let touch = w.env.inject_print("terms/touch", Print::new(FEED_BTC, B - 1, t0 + 40));
    let live_terms_pay = (0..6)
        .filter(|&i| {
            let ev = airbag_guard::pyth::TouchEvidence { rule: TouchRule::Single, earliest_publish_time: t0 + 40, latest_publish_time: t0 + 40, price_e18: 0, posted_slot: 0, write_authority: [0; 32] };
            airbag_claims::logic::claim_payable(0, l.claims[i].t0, 100 * USD, &ev, 300, 500 * USD, 0).is_some()
        })
        .count();
    assert_eq!(live_terms_pay, 0, "under the new live terms none would be armed");
    let (rep, n) = w.prove(l, r, TouchRule::Single, (&touch, &REC_PRO), None, None, &[0, 1, 2, 3, 4, 5], std::slice::from_ref(alt), t0 + 40, "prove_touch after the config change (frozen terms)");
    rep.expect_ok();
    assert_eq!(n, 6, "all six paid on the terms they were bought under ($600 <= the frozen $1,000 budget)");
    // a claim bought after the change on the OLD rung keeps the old rung's terms:
    // it expires after the frozen 1 h grace, not the new 2 h
    let g = (w.env.now() / 60) * 60;
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, g).expect_ok();
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim on the old rung after the change").expect_ok();
    // a rung created now gets the new terms
    let r2 = RungKeys::new(BTC, DOWN, B - 200_000_000_000, t_end, market_id("hard/terms/new"));
    let d = w.gate(&r2, 6_290_000_000_000, w.env.now()).dstar.to_num::<f64>();
    w.create_and_seed(&r2, ((d * 1e4).round() as u16).clamp(100, 9_900), 5_000 * USD, "create_rung + seed_rung after the change").expect_ok();
    l.sub(&w.k.reserve, 5_000 * USD);
    l.usdc.insert(r2.pm_vault, 5_000 * USD);
    l.seeded += 5_000 * USD;
    let rung2: airbag_rungs::Rung = w.read(&r2.rung);
    assert_eq!((rung2.terms.arm_delay_s, rung2.terms.size_threshold, rung2.terms.proof_grace_s), (300, 500 * USD, 7_200));
    w.env.set_time(t_end + 3_601);
    let idx = l.claims.len() - 1;
    w.expire(l, r, &[idx], "expire_batch at T + 1 h + 1 s (the rung's frozen grace)").expect_ok();
    assert_eq!(l.claims[idx].status, ClaimStatus::Expired);
    report::write(&w.env, "hardening_terms");
}

#[test]
fn a_rung_joins_a_fixing_only_on_its_frozen_feeds() {
    const NEW_FEED: [u8; 32] = [0x42; 32];
    let t_end = P_BTC + 8 * 86_400;
    let mut live = Live::new("hard/feed", B, t_end);
    let (w, r) = (&mut live.w, &live.r);
    let fixing0: airbag_rungs::Fixing = w.read(&r.fixing);
    assert_eq!(fixing0.pyth_feed_id, FEED_BTC, "the fixing froze the feed of its first rung");
    // a timelocked config moves BTC to another Pyth feed id (a feed migration)
    let admin = w.actors.admin.pubkey();
    let mut p = airbag_rungs::logic::default_config_params(admin, w.actors.guardian.pubkey(), w.actors.factory.pubkey());
    p.assets[BTC as usize].pyth_feed_id = NEW_FEED;
    w.stage_and_propose_config(&p).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().apply_config();
    w.env.send("apply_config (BTC moves to a new Pyth feed)", &[i], &c, &[]).expect_ok();
    // a second rung on the SAME fixing would freeze the new feed for its proofs
    // while its market settles on the old one: refused before the pm-AMM CPI
    let r2 = RungKeys::new(BTC, DOWN, B - 200_000_000_000, t_end, market_id("hard/feed/same-fixing"));
    w.create_and_seed(&r2, 500, 5_000 * USD, "create_rung on a fixing frozen on the old feed")
        .expect(rungs_err(RungsError::FixingFeedMismatch));
    assert!(!w.env.exists(&r2.rung) && !w.env.exists(&r2.market), "nothing was created");
    let rung0: airbag_rungs::Rung = w.read(&r.rung);
    let fixing1: airbag_rungs::Fixing = w.read(&r.fixing);
    assert_eq!((rung0.terms.pyth_feed_id, fixing1.pyth_feed_id), (FEED_BTC, FEED_BTC), "the existing rung and its fixing keep the old feed");
    // the factory's remedy: another end time, i.e. a new fixing on the new feed
    // (the sampler and the seed anchor now read the new feed too)
    let g = (w.env.now() / 60) * 60;
    w.vol_catch_up(BTC, NEW_FEED, 6_291_000_000_000, g).expect_ok();
    let r3 = RungKeys::new(BTC, DOWN, B, t_end + 86_400, market_id("hard/feed/new-fixing"));
    let now = w.env.now();
    let spot = w.spot_for_dstar(&r3, now, 0.05);
    let pu = w.env.inject_print("hard/feed/seed", Print::new(NEW_FEED, spot, now - 1));
    let i1 = w.ix().create_rung(&r3, 500, "AIRBAG TEST RUNG");
    let i2 = w.ix().seed_rung(&r3, 5_000 * USD, &pu, &REC_PRO);
    let (f, kpr) = (w.actors.factory.insecure_clone(), w.actors.keeper.insecure_clone());
    let alt = w.alt.clone();
    w.env.send_v0("create_rung + seed_rung on a new fixing (new feed)", &[i1, i2], &f, &[&kpr], &[alt]).expect_ok();
    let rung3: airbag_rungs::Rung = w.read(&r3.rung);
    let fixing3: airbag_rungs::Fixing = w.read(&r3.fixing);
    assert_eq!((rung3.terms.pyth_feed_id, fixing3.pyth_feed_id), (NEW_FEED, NEW_FEED), "proofs and settlement on one feed");
    report::write(&w.env, "hardening_fixing_feed");
}

#[test]
fn outside_liquidity_does_not_lift_the_rung_cap() {
    let mut live = Live::new("hard/lp", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("lp", 5_000 * USD);
    let outsider = w.buyer("lp-outsider", 40_000 * USD);
    w.ledger_adopt(l);
    let lock = |rep: &TxReport| events::<airbag_vault::events::ReserveLocked>(rep).pop().expect("one ReserveLocked");
    let e1 = lock(&w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim (sole LP)"));
    let now = w.env.now();
    let total1 = airbag_guard::pricing::pool_value_now(&w.market(r), now).unwrap();
    assert_eq!(e1.own_pool_value, total1, "sole LP: the vault owns the whole pool");
    assert_eq!(e1.rung_cap, 5 * e1.own_pool_value, "5 × V binds below 25 % of the reserve");
    // an outsider deposits as much again into our pool (deposit_liquidity is open to anyone)
    let usdc = ata(&outsider.pubkey(), &USDC);
    let (u0, v0) = (w.usdc(&usdc), w.usdc(&r.pm_vault));
    let i = pm_deposit_liquidity(&outsider.pubkey(), r, 20_000 * USD);
    w.env.send("outside LP: pm-AMM deposit_liquidity ($20K) into our rung", &[i], &outsider, &[]).expect_ok();
    let moved = u0 - w.usdc(&usdc);
    assert_eq!(w.usdc(&r.pm_vault) - v0, moved);
    l.sub(&usdc, moved);
    l.add(&r.pm_vault, moved);
    let m = w.market(r);
    let total2 = airbag_guard::pricing::pool_value_now(&m, now).unwrap();
    // A follow-up deposit leaves every USDC-in swap failing with 6015 for the
    // rest of that clock second (the solvency guard; the bit-exact replica
    // agrees); one second later trading resumes. Recorded as an info finding
    // (docs/REVIEW-programs.md, hardening pass): buyers retry next second.
    {
        let probe = w.buyer("lp-probe", 1_000 * USD);
        for (dt, ok) in [(0i64, false), (1, true)] {
            let mut f = w.fork();
            f.env.set_time(now + dt);
            let ixs = vec![
                create_ata_idempotent_ix(&probe.pubkey(), &probe.pubkey(), &r.yes_mint),
                create_ata_idempotent_ix(&probe.pubkey(), &probe.pubkey(), &r.no_mint),
                pm_swap(&probe.pubkey(), r, &f.k, 0, 10 * USD, 1),
            ];
            let rep = f.env.send(&format!("direct UsdcToYes {dt} s after an outside deposit"), &ixs, &probe, &[]);
            let mut mm = f.market(r);
            let replica = airbag_math::pm_amm::swap(&mut mm, now + dt, airbag_math::pm_amm::Direction::UsdcToYes, 10 * USD, 0, Some(&f.guards(r)));
            assert_eq!(rep.ok, ok, "+{dt} s: {:?}", rep.error);
            assert_eq!(replica.is_ok(), ok, "the replica agrees");
            if !ok {
                assert_eq!(rep.custom_code, Some(6015), "pm-AMM InsufficientVault");
            }
            w.env.reports.append(&mut f.env.reports);
        }
    }
    w.ledger_adopt(l);
    w.env.set_time(now + 1);
    assert!(total2 > total1 * 19 / 10, "the pool roughly doubled: {total1} -> {total2}");
    let e2 = lock(&w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim (an outsider holds half the pool)"));
    let total3 = airbag_guard::pricing::pool_value_now(&w.market(r), now + 1).unwrap();
    println!(
        "P1-L3: pool value {} -> {} (outside deposit); vault's own share {} -> {}; cap {} -> {} (a cap on the whole pool would be {})",
        total1, total3, e1.own_pool_value, e2.own_pool_value, e1.rung_cap, e2.rung_cap, 5 * total3
    );
    assert!(e2.own_pool_value <= total3 / 2 + total3 / 50, "only the vault's ~half counts");
    assert!(e2.rung_cap <= e1.rung_cap + e1.rung_cap / 20, "the cap did not grow with outside liquidity");
    assert!(5 * total3 > e2.rung_cap * 18 / 10, "a whole-pool cap would have nearly doubled");
    report::write(&w.env, "hardening_outside_lp");
}

#[test]
fn recoverable_first_parameters() {
    let start = P_BTC - 4 * 86_400 - 3_600;
    let mut w = World::boot_custom(
        Env::new(),
        start,
        |a, k| airbag_vault::VaultParams::recoverable_first(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc),
        100_000 * USD,
    );
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert_eq!((v.params.max_seed_per_rung, v.params.rung_cap_pool_multiple, v.params.class_cap_bps), (5_000 * USD, 0, [3_000, 7_000]));
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.vol_sample(BTC, FEED_BTC, 6_291_000_000_000, g1 + 60, "vol_sample (sample)").expect_ok();
    let now = g1 + 62;
    w.env.set_time(now);
    let t_end = P_BTC + 8 * 86_400;
    let seed_at = |w: &World, r: &RungKeys| ((w.gate(r, 6_290_000_000_000, now).dstar.to_num::<f64>() * 1e4).round() as u16).clamp(100, 9_900);
    // pm-AMM depth bound (reported privately; see the seed cap): at most $5,000 of seed per rung
    let big = RungKeys::new(BTC, DOWN, B + 100_000_000_000, t_end, market_id("hard/v2/big"));
    let sb = seed_at(&w, &big);
    w.create_and_seed(&big, sb, 5_000 * USD + 1, "create_rung + seed_rung ($5,000.000001)").expect(vault_err(airbag_vault::errors::VaultError::SeedTooLarge));
    // 8-day rungs: walk the barrier down until D* (62,900 spot) is in the band
    let find = |w: &World, label: &str, lo: f64, hi: f64| {
        (1..400)
            .map(|k| RungKeys::new(BTC, DOWN, 6_290_000_000_000 - k * 6_290_000_000, t_end, market_id(&format!("{label}/{k}"))))
            .find(|r| (lo..hi).contains(&w.gate(r, 6_290_000_000_000, now).dstar.to_num::<f64>()))
            .expect("a barrier in the band")
    };
    let cover = find(&w, "hard/v2/cover", 0.04, 0.06).with_class(airbag_rungs::CLASS_COVER);
    let ladder = find(&w, "hard/v2/ladder", 0.20, 0.25).with_class(airbag_rungs::CLASS_LADDER);
    for (r, name) in [(&cover, "cover"), (&ladder, "ladder")] {
        let sb = seed_at(&w, r);
        w.create_and_seed(r, sb, 5_000 * USD, &format!("create_rung + seed_rung ({name} class, $5,000)")).expect_ok();
        w.init_escrow(r).expect_ok();
        let rung: airbag_rungs::Rung = w.read(&r.rung);
        assert_eq!(rung.class, r.class);
    }
    let alt_c = w.env.create_alt("v2/cover", &rung_alt_addresses(&w, &cover));
    let alt_l = w.env.create_alt("v2/ladder", &rung_alt_addresses(&w, &ladder));
    let mut l = w.ledger_from_chain();
    let b = w.buyer("v2", 10_000 * USD);
    w.ledger_adopt(&mut l);
    let lock = |rep: &TxReport| {
        if !rep.ok {
            rep.print();
            println!("{}", rep.logs.join("\n"));
        }
        events::<airbag_vault::events::ReserveLocked>(rep).pop().expect("one ReserveLocked")
    };
    let e = lock(&w.buy(&mut l, &cover, &b, 100 * USD, false, Some(&alt_c), "buy_claim (cover class)"));
    let v_pool = airbag_guard::pricing::pool_value_now(&w.market(&cover), w.env.now()).unwrap();
    assert_eq!((e.class, e.own_pool_value), (0, 0), "the pool-value cap is off: the pool is not even read");
    assert_eq!(e.rung_cap, airbag_guard::caps::bps_of(e.reserve_balance, 2_500));
    assert!(e.rung_cap > 5 * v_pool, "without the 5 × V cap the rung may hold more than 5 × its ${} pool", v_pool / USD);
    let e = lock(&w.buy(&mut l, &ladder, &b, 100 * USD, false, Some(&alt_l), "buy_claim (ladder class)"));
    assert_eq!((e.class, e.locked_class), (1, 100 * USD));
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert_eq!(v.locked_by_class, [100 * USD, 100 * USD]);
    // shrink the cover share to 0.25 % of the reserve (about $225) through the timelock
    let admin = w.actors.admin.insecure_clone();
    let mut vp = v.params;
    vp.class_cap_bps = [25, 7_000];
    let i = w.ix().queue_params(vp);
    w.env.send("queue_params (cover share 0.25 %)", &[i], &admin, &[]).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().apply_params();
    w.env.send("apply_params", &[i], &c, &[]).expect_ok();
    let g = (w.env.now() / 60) * 60;
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, g).expect_ok();
    w.buy(&mut l, &cover, &b, 100 * USD, false, Some(&alt_c), "buy_claim (cover: $200 of a ~$225 share)").expect_ok();
    let now = w.env.now();
    let spot = w.spot_matching_pool(&cover, now);
    let pu = w.buy_print(&cover, spot, "v2/over");
    let (_, q) = w.quote(&cover, spot, 100 * USD);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    let i = w.ix().buy_claim(&cover, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim over the cover share (refused)", &[i], &b, &[], std::slice::from_ref(&alt_c)).expect(guard_err(GuardCode::ClassCapExceeded));
    // the ladder class has its own share
    w.buy(&mut l, &ladder, &b, 100 * USD, false, Some(&alt_l), "buy_claim (ladder, unaffected)").expect_ok();
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert_eq!(v.locked_by_class, [200 * USD, 200 * USD]);
    assert_eq!(v.locked_total, 400 * USD);
    w.check_books(&l, &[&cover, &ladder], "v2 books");
    report::write(&w.env, "hardening_capital_v2");
}
