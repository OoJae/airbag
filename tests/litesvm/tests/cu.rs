//! Compute-unit and transaction-size measurements beyond the lifecycle:
//! prove_touch batch limits, create+seed across seed prices, buy variants,
//! re-anchoring, settlement batches, the fallback, challenges and a Pyth post
//! combined with a proof. Results: tests/litesvm/results/cu_*.json and
//! docs/CU_TABLE.md.

use airbag_guard::pricing;
use airbag_guard::pyth::TouchRule;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_math::pm_amm::{self, Direction};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

const B: i64 = 6_200_000_000_000;
const BATCHES: [usize; 14] = [1, 2, 5, 8, 9, 10, 11, 12, 13, 14, 16, 20, 22, 23];

#[test]
fn prove_touch_batch_limits() {
    let mut live = Live::new("cu/batch", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let n = 26;
    let buyers: Vec<Keypair> = (0..n).map(|i| w.buyer(&format!("batch{i}"), 1_000 * USD)).collect();
    w.ledger_adopt(l);
    for (i, b) in buyers.iter().enumerate() {
        if i % 3 == 0 {
            let t = w.env.now() + 1;
            w.env.set_time(t);
        }
        w.buy(l, r, b, 10 * USD, i % 3 == 0, Some(alt), &format!("buy_claim $10 #{i}")).expect_ok();
    }
    w.env.set_time(w.env.now() + 40);
    let now = w.env.now();
    let touch = w.env.inject_print("batch-touch", Print::new(FEED_BTC, B - 1, now - 1));
    let mut rows = Vec::new();
    for k in BATCHES {
        let mut f = w.fork();
        let mut lf = Ledger { usdc: l.usdc.clone(), claims: l.claims.iter().map(|c| ClaimRec { owner: c.owner.insecure_clone(), ..*c_ref(c) }).collect(), ..Ledger::default() };
        let batch: Vec<usize> = (0..k).collect();
        let mut addrs: Vec<Address> = Vec::new();
        for &i in &batch {
            addrs.push(lf.claims[i].addr);
            addrs.push(ata(&lf.claims[i].owner.pubkey(), &USDC));
        }
        let balt = f.env.create_alt(&format!("batch{k}"), &addrs);
                let (rep, paid) = f.prove(&mut lf, r, TouchRule::Single, (&touch, &REC_PRO), None, None, &batch, &[alt.clone(), balt], now - 1, &format!("prove_touch rule (a), {k} claims (distinct owners)"));
        println!(
            "batch {k:>2}: ok={} paid={paid} CU={} keys={}+{}={} size={} B err={:?}",
            rep.ok,
            rep.tx_cu,
            rep.static_keys,
            rep.alt_keys,
            rep.total_keys(),
            rep.size,
            rep.error
        );
        if !rep.ok && rep.tx_cu > 0 {
            for line in rep.logs.iter().rev().take(4).collect::<Vec<_>>().into_iter().rev() {
                println!("      | {line}");
            }
        }
        rows.push(rep);
    }
    // per-claim marginal cost from the successful runs
    let ok: Vec<&TxReport> = rows.iter().filter(|r| r.ok).collect();
    let (a, b) = (ok.first().unwrap(), ok.last().unwrap());
    let ka = BATCHES[rows.iter().position(|r| r.label == a.label).unwrap()];
    let kb = BATCHES[rows.iter().position(|r| r.label == b.label).unwrap()];
    println!("marginal CU per paid claim: {:.0}", (b.tx_cu - a.tx_cu) as f64 / (kb - ka) as f64);
    // expire_batch scaling (one transfer + one release per batch)
    let rung: airbag_rungs::Rung = w.read(&r.rung);
    for k in [10usize, 20, 26] {
        let mut f = w.fork();
        f.env.set_time(rung.end_ts + 3_601);
        let addrs: Vec<Address> = l.claims[..k].iter().map(|c| c.addr).collect();
        let i = f.ix().expire_batch(r, &f.actors.cranker.pubkey(), &addrs);
        let c = f.actors.cranker.insecure_clone();
        let rep = f.env.send_v0(&format!("expire_batch, {k} claims"), &[i], &c, &[], std::slice::from_ref(alt));
        println!("expire {k:>2}: ok={} CU={} keys={}+{} err={:?}", rep.ok, rep.tx_cu, rep.static_keys, rep.alt_keys, rep.error);
        rows.push(rep);
    }
    let mut all = w.env.reports.clone();
    all.extend(rows);
    report::write_reports(&all, "cu_batch");
}

fn c_ref(c: &ClaimRec) -> &ClaimRec {
    c
}

#[test]
fn create_and_seed_across_seed_prices() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.env.set_time(g1 + 5);
    let mut out = Vec::new();
    for (i, bps) in [100u16, 300, 500, 1_000, 2_000, 3_500, 5_000].iter().enumerate() {
        for seed in [1_000 * USD, 10_000 * USD] {
            let r = RungKeys::new(BTC, DOWN, B - (i as i64 + 1) * 100_000_000 - (seed / USD) as i64, P_BTC + 86_400, market_id(&format!("cu/seed/{bps}/{seed}")));
            let rep = w.create_and_seed(&r, *bps, seed, &format!("create_rung + seed_rung ({bps} bps, ${})", seed / USD));
            rep.expect_ok();
            let pm = rep.frames.iter().filter(|f| f.program == PM_AMM.to_string()).map(|f| f.cu).collect::<Vec<_>>();
            println!("seed {bps:>4} bps ${:>6}: tx {} CU (rungs {} vault {}; pm-AMM {:?}) {} B", seed / USD, rep.tx_cu, rep.top(&RUNGS_ID)[0], rep.top(&VAULT_ID)[0], pm, rep.size);
            out.push(rep.clone());
        }
    }
    // the largest legacy create+seed: a 64-byte name (the pm-AMM maximum) and a priority fee
    let r = RungKeys::new(BTC, DOWN, B + 500_000_000, P_BTC + 86_400, market_id("cu/seed/longname"));
    let name = "X".repeat(64);
    let i1 = w.ix().create_rung(&r, 500, &name);
    let i2 = w.ix().seed_rung(&r, 1_000 * USD);
    let mut price = vec![3u8];
    price.extend_from_slice(&1_000u64.to_le_bytes());
    let fee = solana_instruction::Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data: price };
    let (f, k) = (w.actors.factory.insecure_clone(), w.actors.keeper.insecure_clone());
    let rep = w.env.send_raw("create_rung + seed_rung (64-byte name + priority fee, legacy)", &[set_compute_unit_limit_ix(1_400_000), fee, i1, i2], &f, &[&k]);
    println!("create+seed with a 64-byte name and a priority fee: {} B (legacy limit 1,232), ok={}", rep.size, rep.ok);
    let worst = out.iter().map(|r| r.tx_cu).max().unwrap();
    assert!(worst < 1_400_000, "create_rung + seed_rung fits 1.4M CU at every seed price");
    report::write(&w.env, "cu_create_seed");
}

#[test]
fn buy_sell_and_reanchor_variants() {
    let mut live = Live::new("cu/variants", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("variants", 20_000 * USD);
    w.ledger_adopt(l);
    // cover sizes, fresh pool
    for cover in [USD, 25 * USD, 100 * USD] {
        w.buy(l, r, &b, cover, false, Some(alt), &format!("buy_claim ${} (fresh)", cover / USD)).expect_ok();
    }
    // 1 s, 1 min and 1 h of pending accrual
    for (gap, label) in [(1, "1 s"), (60, "1 min")] {
        let t = w.env.now() + gap;
        w.env.set_time(t);
        w.buy(l, r, &b, 100 * USD, false, Some(alt), &format!("buy_claim $100 ({label} pending accrual)")).expect_ok();
    }
    // sell-back: pending accrual vs bundled accrue
    w.env.set_time(w.env.now() + 30);
    let idx = l.claims.len() - 1;
    w.sell(l, r, idx, "sell_back (30 s pending accrual)");
    w.env.set_time(w.env.now() + 30);
    let idx = l.claims.len() - 2;
    {
        let now = w.env.now();
        let c = &l.claims[idx];
        let mut m = w.market(r);
        pm_amm::accrue(&mut m, now).unwrap();
        let s = pm_amm::swap(&mut m, now, Direction::YesToUsdc, 2 * c.cover, 0, Some(&w.guards(r))).unwrap();
        let owner = c.owner.insecure_clone();
        let i = w.ix().sell_back(r, &owner.pubkey(), c.nonce, s.user_receives);
        w.env.send("accrue + sell_back (bundled)", &[pm_accrue(r), i], &owner, &[]).expect_ok();
    }
    // keeper: claim_residuals, then a fee-free re-anchoring step toward a lower anchor
    w.env.set_time(w.env.now() + 120);
    let kpr = w.actors.keeper.insecure_clone();
    let i = w.ix().claim_residuals(r);
    let rep = w.env.send("claim_residuals (keeper; pending accrual)", &[i], &kpr, &[]);
    rep.expect_ok();
    let (vy, vn) = (w.env.token_balance(&r.vault_yes), w.env.token_balance(&r.vault_no));
    println!("vault inventory after claim_residuals: YES {vy} NO {vn}");
    let now = w.env.now();
    let mut m = w.market(r);
    pm_amm::accrue(&mut m, now).unwrap();
    let z0 = pricing::pool_z(&m).unwrap();
    let max_dz = w.gate(r, 6_290_000_000_000, now).max_dz;
    // anchor 0.15 z below the pool: outside the band, so the keeper may step toward it
    let z_anchor = z0 - airbag_math::I80F48::from_num(0.15);
    let spot = w.spot_for_z(r, now, z_anchor);
    let pu = w.env.inject_print("reanchor", Print::new(FEED_BTC, spot, now - 1));
    let amount = (vy / 2).max(1);
    let mut m2 = m.clone();
    let s = pm_amm::swap(&mut m2, now, Direction::YesToNo, amount, 0, Some(&w.guards(r))).unwrap();
    let z1 = pricing::pool_z(&m2).unwrap();
    println!("reanchor: z {z0} -> {z1} toward {z_anchor} (band {max_dz}); YES in {amount}, NO out {}", s.output);
    let i = w.ix().reanchor(r, TABLES_V, &pu, &REC_PRO, 4, amount, s.output);
    w.env.send("reanchor YesToNo (bundled after accrue in the same tx)", &[pm_accrue(r), i], &kpr, &[]).expect_ok();
    // a step past the anchor and out of the band on the other side is refused
    let now = w.env.now();
    w.env.set_time(now + 1);
    let pu = w.env.inject_print("reanchor-wrong", Print::new(FEED_BTC, spot, now));
    let i = w.ix().reanchor(r, TABLES_V, &pu, &REC_PRO, 5, (vn / 2).max(1), 0);
    w.env.send("reanchor NoToYes away from the anchor (refused)", &[i], &kpr, &[]).expect(guard_err(airbag_guard::onchain::GuardCode::ReanchorNotToward));
    // a pending-accrual re-anchoring step
    w.env.set_time(now + 30);
    let now = w.env.now();
    let pu = w.env.inject_print("reanchor2", Print::new(FEED_BTC, spot, now - 1));
    let mut m = w.market(r);
    pm_amm::accrue(&mut m, now).unwrap();
    let vy = w.env.token_balance(&r.vault_yes);
    let s = pm_amm::swap(&mut m, now, Direction::YesToNo, (vy / 4).max(1), 0, Some(&w.guards(r))).unwrap();
    let i = w.ix().reanchor(r, TABLES_V, &pu, &REC_PRO, 4, (vy / 4).max(1), s.output);
    let rep = w.env.send("reanchor YesToNo (30 s pending accrual)", &[i], &kpr, &[]);
    println!("pending-accrual reanchor: ok={} CU={} {:?}", rep.ok, rep.tx_cu, rep.error);
    report::write(&w.env, "cu_variants");
}

#[test]
fn settlement_batches_fallback_and_challenges() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.env.set_time(g1 + 5);
    let t_end = P_BTC + 1_800;
    let rungs: Vec<RungKeys> = (0..31).map(|i| RungKeys::new(BTC, DOWN, B - i * 100_000_000, t_end, market_id(&format!("cu/settle/{i}")))).collect();
    for r in &rungs {
        w.create_and_seed(r, 500, 1_000 * USD, "create_rung + seed_rung").expect_ok();
    }
    let fixing = rungs[0].fixing;
    let recorder = w.actors.cranker.insecure_clone();
    // slot 2's first record is a later print; a challenge replaces it with an earlier one
    for k in 0..5u8 {
        let tk = t_end + 15 * k as i64;
        let late = if k == 2 { 6 } else { 1 };
        let pu = w.env.inject_print(&format!("s-cp{k}"), Print { prev_publish_time: Some(tk + late - 1), ..Print::new(FEED_BTC, 6_240_000_000_000 + k as i64, tk + late) });
        w.env.set_time(tk + 8);
        let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), k, &pu, &REC_PRO, false);
        w.env.send(&format!("record_checkpoint (slot {k})"), &[i], &recorder, &[]).expect_ok();
    }
    let t2 = t_end + 30;
    let earlier = w.env.inject_print("s-cp2-early", Print { prev_publish_time: Some(t2), ..Print::new(FEED_BTC, 6_240_000_000_002, t2 + 2) });
    let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), 2, &earlier, &REC_PRO, true);
    w.env.send("challenge_checkpoint (earlier valid print replaces)", &[i], &recorder, &[]).expect_ok();
    let eq = w.env.inject_print("s-cp2-equiv", Print { prev_publish_time: Some(t2), ..Print::new(FEED_BTC, 6_240_000_000_009, t2 + 2) });
    let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), 2, &eq, &REC_PRO, true);
    w.env.send("challenge_checkpoint (equivocation voids the slot)", &[i], &recorder, &[]).expect_ok();
    let f: airbag_rungs::Fixing = w.read(&fixing);
    assert_eq!(f.checkpoints[2].status, airbag_guard::fixing::CheckpointStatus::Voided as u8);
    // normal settlement now needs all five: refused; the fallback waits for 72 h
    w.env.set_time(t_end + 60 + 8 + 601);
    let i = w.ix().settle_rungs(&fixing, &[], false);
    w.env.send("settle_rungs with a voided slot (refused)", &[i], &recorder, &[]).expect(guard_err(airbag_guard::onchain::GuardCode::CheckpointsIncomplete));
    w.env.set_time(t_end + 72 * 3_600 + 1);
    // fallback: median of the 4 final slots (midpoint of the middle two, O8), 8 rungs resolved in batches
    let i = w.ix().settle_rungs(&fixing, &rungs[..1].iter().collect::<Vec<_>>(), true);
    w.env.send("fallback_settle (4 slots, midpoint median) + resolve 1 rung", &[i], &recorder, &[]).expect_ok();
    // how many rungs one settle_rungs can resolve (accounts: 2 per rung; heap)
    let mut best = 0;
    for k in [7usize, 10, 12, 14, 16, 19, 24, 25, 26, 27, 28, 29] {
        let mut f = w.fork();
        let addrs: Vec<Address> = rungs[1..=k].iter().flat_map(|r| [r.rung, r.market]).collect();
        let salt = f.env.create_alt(&format!("settle{k}"), &addrs);
        let i = f.ix().settle_rungs(&fixing, &rungs[1..=k].iter().collect::<Vec<_>>(), false);
        let rep = f.env.send_v0(&format!("settle_rungs resolving {k} rungs in one tx"), &[i], &recorder, &[], &[salt]);
        println!("settle {k:>2} rungs: ok={} {} CU, {} B, keys {}+{} {:?}", rep.ok, rep.tx_cu, rep.size, rep.static_keys, rep.alt_keys, rep.error);
        if !rep.ok && rep.tx_cu > 0 {
            println!("      | {}", rep.logs.iter().rev().nth(2).cloned().unwrap_or_default());
        }
        if rep.ok {
            best = k;
        }
        w.env.reports.push(rep);
    }
    println!("max rungs per settle_rungs: {best}");
    let i = w.ix().settle_rungs(&fixing, &rungs[1..8].iter().collect::<Vec<_>>(), false);
    let rep = w.env.send("settle_rungs resolving 7 more rungs in one tx", &[i], &recorder, &[]);
    rep.expect_ok();
    let i = w.ix().settle_rungs(&fixing, &rungs[8..31].iter().collect::<Vec<_>>(), false);
    let addrs: Vec<Address> = rungs[8..31].iter().flat_map(|r| [r.rung, r.market]).collect();
    let salt = w.env.create_alt("settle-rest", &addrs);
    let rep2 = w.env.send_v0("settle_rungs resolving the last 23 rungs", &[i], &recorder, &[], &[salt]);
    rep2.expect_ok();
    println!("settle 7 rungs: {} CU, {} B, {} keys", rep.tx_cu, rep.size, rep.total_keys());
    for r in &rungs {
        let rung: airbag_rungs::Rung = w.read(&r.rung);
        assert_eq!(rung.status, airbag_rungs::RUNG_SETTLED);
    }
    report::write(&w.env, "cu_settle");
}

#[test]
fn pyth_post_and_proof_in_one_transaction() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.env.set_time(g1 + 5);
    let r = RungKeys::new(BTC, DOWN, B, P_BTC + 1_800, market_id("cu/postprove"));
    let d = w.gate(&r, 6_290_000_000_000, g1 + 5).dstar.to_num::<f64>();
    w.create_and_seed(&r, (d * 1e4).round() as u16, 20_000 * USD, "create_rung + seed_rung").expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("postprove", &rung_alt_addresses(&w, &r));
    let mut l = w.ledger_from_chain();
    let buyers: Vec<Keypair> = (0..5).map(|i| w.buyer(&format!("pp{i}"), 1_000 * USD)).collect();
    w.ledger_adopt(&mut l);
    for b in &buyers {
        w.buy(&mut l, &r, b, 100 * USD, false, Some(&alt), "buy_claim").expect_ok();
    }
    w.env.set_time(P_BTC + 3);
    let payload = load_payload("archived_payload.btc_usd.json");
    let prover = w.actors.prover.insecure_clone();
    for k in [1usize, 5] {
        let mut f = w.fork();
        let real = kp(&format!("real-{k}"));
        let post = post_update_atomic_ix(&REC_PRO, &WH_PRO, &prover.pubkey(), &real.pubkey(), &prover.pubkey(), &payload);
        let pairs: Vec<(Address, Address)> = l.claims[..k].iter().map(|c| (c.addr, ata(&c.owner.pubkey(), &USDC))).collect();
        let mut addrs: Vec<Address> = pairs.iter().flat_map(|(a, b)| [*a, *b]).collect();
        addrs.extend([REC_PRO, a(airbag_guard::ids::PYTH_RECEIVER_PRO_PROGRAM_DATA), pda(&[b"config"], &REC_PRO), pda(&[b"treasury", &[0u8]], &REC_PRO)]);
        let galt = f.env.create_alt(&format!("pp{k}"), &addrs);
        let prove = f.ix().prove_touch(&r, TABLES_V, &prover.pubkey(), 0, (&real.pubkey(), &REC_PRO), None, Some(ata(&prover.pubkey(), &USDC)), &pairs);
        let rep = f.env.send_v0(&format!("Pyth post (rec2HHDD) + prove_touch rule (a), {k} claims, one v0 tx"), &[post, prove], &prover, &[&real], &[alt.clone(), galt]);
        println!("post+prove {k}: ok={} CU={} size={} B (limit 1,232) keys={}+{} err={:?}", rep.ok, rep.tx_cu, rep.size, rep.static_keys, rep.alt_keys, rep.error);
        w.env.reports.push(rep);
    }
    report::write(&w.env, "cu_post_prove");
}
