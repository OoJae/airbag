//! The rung lifecycle as real transactions on SBF bytecode, reconciled to the
//! base unit against the host model (`programs/airbag_claims/tests/lifecycle.rs`'s
//! functions: bit-exact pm-AMM replica, floored quote, buy_cost, claim_payable,
//! fee_split). Covers P0_STATUS.md §6 step 5 items 1–5.
//!
//! Two BTC Down rungs share one fixing (T = 2026-11-20T00:30Z):
//! - A: "S_T <= 62,000", 13 buys (fresh, pending accrual, accrue-bundled), a
//!   sell-back, the real archived print 61,916.38 (re-posted Full through
//!   rec2HHDD) proving rule (a) up to the $1,000 rung budget, rule (b) for the
//!   rest, a replayed proof, two post-touch buys that expire, NO wins;
//! - B: "S_T <= 62,500", 3 buys paid by the same real print, YES wins, the
//!   vault and the buyers redeem their YES.

#![allow(clippy::needless_range_loop, clippy::cloned_ref_to_slice_refs, clippy::extend_with_drain)]

use airbag_claims::state::Claim;
use airbag_guard::claim::ClaimStatus;
use airbag_guard::pyth::{self as gpyth, TouchRule, VerificationLevel};
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_math::pm_amm;
use airbag_vault::state::Vault;
use solana_keypair::Keypair;
use solana_signer::Signer;

const B_A: i64 = 6_200_000_000_000;
const B_B: i64 = 6_250_000_000_000;

#[test]
fn rung_lifecycle_on_sbf_reconciles_to_the_base_unit() {
    let start = P_BTC - 4 * 86_400 - 3_600;
    let mut w = World::boot(start);
    let t_end = P_BTC + 1_800;

    // Bounty pool top-up (a plain SPL transfer from the team wallet).
    let admin = w.actors.admin.insecure_clone();
    let top = token_transfer_ix(&w.team_wallet, &w.k.bounty_pool, &admin.pubkey(), 20 * USD);
    w.env.send("bounty pool top-up (SPL transfer)", &[top], &admin, &[]).expect_ok();
    let mut l = w.ledger_from_chain();
    w.check_ledger(&l, "boot");

    // ---- 1. volatility sampler: start, then one in-order grid sample
    let g1 = P_BTC - 7_200;
    let r = w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (first, Start)");
    r.expect_ok();
    let r = w.vol_sample(BTC, FEED_BTC, 6_291_500_000_000, g1 + 60, "vol_sample (in-order Sample, EWMA update)");
    r.expect_ok();
    let vol: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    assert_eq!((vol.samples, vol.last_grid_ts), (2, g1 + 60));

    // ---- 2. create_rung + seed_rung in ONE transaction, then buy at once
    let now = g1 + 62;
    w.env.set_time(now);
    let ra = RungKeys::new(BTC, DOWN, B_A, t_end, market_id("lifecycle/A"));
    let rb = RungKeys::new(BTC, DOWN, B_B, t_end, market_id("lifecycle/B"));
    let seed = 20_000 * USD;
    for (r, name) in [(&ra, "A"), (&rb, "B")] {
        let spot = 6_290_000_000_000;
        let d = w.gate(r, spot, now).dstar.to_num::<f64>();
        let seed_bps = ((d * 10_000.0).round() as u16).clamp(100, 9_900);
        println!("rung {name}: D*({spot}) = {d:.5} -> seed {seed_bps} bps");
        let rep = w.create_and_seed(r, seed_bps, seed, &format!("create_rung + seed_rung ({name}, {seed_bps} bps)"));
        rep.expect_ok();
        assert_eq!(rep.top(&RUNGS_ID).len(), 1);
        assert_eq!(rep.top(&VAULT_ID).len(), 1);
        // the deepest CPI path: rungs -> pm-AMM -> Metaplex -> System (depth 4)
        assert_eq!(rep.frames.iter().map(|f| f.depth).max(), Some(4), "CPI depth 4 of 5");
        l.sub(&w.k.reserve, seed);
        l.seeded += seed;
        l.usdc.insert(r.pm_vault, seed);
        w.init_escrow(r).expect_ok();
        w.ledger_adopt(&mut l);
        let m = w.market(r);
        assert_eq!((m.start_ts, m.authority), (now, w.k.market_authority.to_bytes()));
    }
    w.check_ledger(&l, "created");
    let alt_a = w.env.create_alt("A", &rung_alt_addresses(&w, &ra));
    let alt_b = w.env.create_alt("B", &rung_alt_addresses(&w, &rb));

    // ---- 3. buys on A: fresh (same second as the seed), pending accrual, bundled accrue
    let buyers: Vec<Keypair> = (0..14).map(|i| w.buyer(&format!("a{i}"), 5_000 * USD)).collect();
    let mut buyers_b: Vec<Keypair> = (0..3).map(|i| w.buyer(&format!("b{i}"), 5_000 * USD)).collect();
    w.ledger_adopt(&mut l);
    let rep = w.buy(&mut l, &ra, &buyers[0], 100 * USD, false, Some(&alt_a), "buy_claim (A, same second as seed: no pending accrual, first buy creates YES/NO ATAs)");
    rep.expect_ok();
    // the same buyer again in the same second: no ATA creation, no accrual
    let rep = w.buy(&mut l, &ra, &buyers[0], 50 * USD, false, Some(&alt_a), "buy_claim (A, fresh, ATAs exist)");
    rep.expect_ok();
    for i in 1..12 {
        let t = w.env.now() + 7;
        w.env.set_time(t);
        let bundle = i % 2 == 0;
        let label = if bundle {
            format!("accrue + buy_claim (A #{i}, bundled: accrual paid by accrue)")
        } else {
            format!("buy_claim (A #{i}, 7 s of pending accrual)")
        };
        let b = buyers[i].insecure_clone();
        w.buy(&mut l, &ra, &b, 100 * USD, bundle, Some(&alt_a), &label).expect_ok();
        w.check_books(&l, &[&ra], &label);
    }
    // B: three buys, one sent as a legacy transaction to record its size
    for (i, b) in buyers_b.iter_mut().enumerate() {
        let t = w.env.now() + 3;
        w.env.set_time(t);
        let b = b.insecure_clone();
        let alt = if i == 0 { None } else { Some(&alt_b) };
        let label = if i == 0 { "buy_claim (B, legacy transaction, pending accrual)".to_string() } else { format!("buy_claim (B #{i}, pending accrual)") };
        w.buy(&mut l, &rb, &b, 100 * USD, false, alt, &label).expect_ok();
    }
    w.check_books(&l, &[&ra, &rb], "after buys");
    println!("floored buys (D* above the fill, F7): {}", l.floored);

    // ---- sell_back of A #3 (owner-signed; loading not refunded)
    w.env.set_time(w.env.now() + 300);
    let idx_sold = 4; // claims: [a0 $100, a0 $50, a1, a2, a3, ...]
    assert_eq!(l.claims[idx_sold].owner.pubkey(), buyers[3].pubkey());
    w.sell(&mut l, &ra, idx_sold, "sell_back (A #3, pending accrual)");
    w.check_books(&l, &[&ra, &rb], "after sell");

    // ---- 4. the touch: the real archived BTC print re-posted Full via rec2HHDD
    let payload = load_payload("archived_payload.btc_usd.json");
    assert_eq!(payload.publish_time, P_BTC);
    w.env.set_time(P_BTC + 3);
    let prover = w.actors.prover.insecure_clone();
    let real = kp("real-btc-print");
    let post = post_update_atomic_ix(&REC_PRO, &WH_PRO, &prover.pubkey(), &real.pubkey(), &prover.pubkey(), &payload);
    w.env.send_raw("Pyth post_update_atomic (rec2HHDD, archived mainnet payload)", &[set_compute_unit_limit_ix(300_000), post], &prover, &[&real]).expect_ok();
    let acc = w.env.svm.get_account(&real.pubkey()).unwrap();
    assert_eq!(acc.owner, REC_PRO);
    let u = gpyth::parse(&acc.data).unwrap();
    assert_eq!(u.verification_level, VerificationLevel::Full, "rec2HHDD records Full");
    assert_eq!((u.price_message.price, u.price_message.publish_time), (payload.price, payload.publish_time));
    assert_eq!(u.write_authority, prover.pubkey().to_bytes());
    const _: () = assert!(B_A < B_B);
    assert!(u.price_message.price <= B_A, "61,916.38 is through both barriers (B_A < B_B)");

    // rule (a) on A: every A claim listed (plus duplicates and the sold one);
    // pays in order until the rung's $1,000 rule-(a) budget (risk 9)
    let a_idx: Vec<usize> = (0..l.claims.len()).filter(|&i| l.claims[i].rung == ra.rung).collect();
    let mut batch = a_idx.clone();
    batch.extend_from_slice(&a_idx[..2]); // duplicates (I3)
    let mut batch_addrs: Vec<solana_address::Address> = Vec::new();
    for &i in &batch {
        batch_addrs.push(l.claims[i].addr);
        batch_addrs.push(ata(&l.claims[i].owner.pubkey(), &USDC));
    }
    let alt_batch = w.env.create_alt("batch-A", &batch_addrs);
    let prover_usdc = ata(&prover.pubkey(), &USDC);
    let (rep, paid_a) = w.prove(
        &mut l,
        &ra,
        TouchRule::Single,
        (&real.pubkey(), &REC_PRO),
        None,
        Some(prover_usdc),
        &batch,
        &[alt_a.clone(), alt_batch.clone()],
        P_BTC,
        &format!("prove_touch rule (a), real print, batch of {} entries", batch.len()),
    );
    rep.expect_ok();
    println!("rule (a) paid {paid_a} claims on A");
    let e: airbag_claims::state::RungEscrow = w.read(&ra.escrow);
    let left: Vec<usize> = a_idx.iter().copied().filter(|&i| l.claims[i].status == ClaimStatus::Open).collect();
    assert!(!left.is_empty(), "claims beyond $1,000 wait for rule (b)");
    let smallest = left.iter().map(|&i| l.claims[i].cover).min().unwrap();
    assert!(e.single_rule_paid <= 1_000 * USD && e.single_rule_paid + smallest > 1_000 * USD, "rule (a) stops at the rung's $1,000 budget");
    w.check_books(&l, &[&ra, &rb], "after rule a");

    // rule (b): two Full prints 4 s apart, conf <= 2 % each
    let pa = w.env.inject_print("pair-a", Print { conf_bps: 30, ..Print::new(FEED_BTC, 6_198_000_000_000, P_BTC + 1) });
    let pb = w.env.inject_print("pair-b", Print { conf_bps: 40, ..Print::new(FEED_BTC, 6_197_000_000_000, P_BTC + 5) });
    let (rep, paid_b) = w.prove(
        &mut l,
        &ra,
        TouchRule::Pair,
        (&pa, &REC_PRO),
        Some((&pb, &REC_PRO)),
        None,
        &left,
        &[alt_a.clone(), alt_batch.clone()],
        P_BTC + 1,
        &format!("prove_touch rule (b), two prints, {} claims", left.len()),
    );
    rep.expect_ok();
    assert_eq!(paid_b as usize, left.len());

    // replayed proof: the same rule-(a) batch again pays nothing
    let before: Vec<u64> = w.usdc_accounts.iter().map(|(_, a)| w.usdc(a)).collect();
    let (rep, n) = w.prove(&mut l, &ra, TouchRule::Single, (&real.pubkey(), &REC_PRO), None, Some(prover_usdc), &batch, &[alt_a.clone(), alt_batch.clone()], P_BTC, "prove_touch replay (all claims already terminal)");
    rep.expect_ok();
    assert_eq!(n, 0);
    let after: Vec<u64> = w.usdc_accounts.iter().map(|(_, a)| w.usdc(a)).collect();
    assert_eq!(before, after, "a replayed proof moves nothing");

    // rule (a) on B: three claims, same real print
    let b_idx: Vec<usize> = (0..l.claims.len()).filter(|&i| l.claims[i].rung == rb.rung).collect();
    let (rep, paid) = w.prove(&mut l, &rb, TouchRule::Single, (&real.pubkey(), &REC_PRO), None, Some(prover_usdc), &b_idx, &[alt_b.clone()], P_BTC, "prove_touch rule (a), real print, 3 claims (B)");
    rep.expect_ok();
    assert_eq!(paid, 3);
    w.check_books(&l, &[&ra, &rb], "after proofs");

    // ---- post-touch buys on A (spot recovered); they are not covered and will expire
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, P_BTC + 60).expect_ok();
    for i in 12..14 {
        let t = w.env.now() + 5;
        w.env.set_time(t);
        let b = buyers[i].insecure_clone();
        w.buy(&mut l, &ra, &b, 100 * USD, true, Some(&alt_a), &format!("accrue + buy_claim (A #{i}, after the touch)")).expect_ok();
    }
    w.check_books(&l, &[&ra, &rb], "post-touch buys");

    // ---- 5. final lock at T - 5 min, collect before resolution
    w.env.set_time(t_end - 300);
    w.final_lock(&mut l, &ra, "final_lock (A: withdraw_liquidity, all shares)");
    w.final_lock(&mut l, &rb, "final_lock (B)");
    w.collect(&mut l, &ra, "collect (A, pre-resolution: redeem_pair)");
    w.collect(&mut l, &rb, "collect (B, pre-resolution: redeem_pair)");

    // 5-checkpoint fixing at T + {0,15,30,45,60}
    let fixing = ra.fixing;
    assert_eq!(fixing, rb.fixing, "one fixing per (asset, T)");
    let prices = [6_242_000_000_000i64, 6_239_000_000_000, 6_241_000_000_000, 6_243_000_000_000, 6_240_000_000_000];
    let recorder = w.actors.cranker.insecure_clone();
    for (k, p) in prices.iter().enumerate() {
        let tk = t_end + 15 * k as i64;
        let pu = w.env.inject_print(&format!("cp{k}"), Print { prev_publish_time: Some(tk), ..Print::new(FEED_BTC, *p, tk + 1) });
        w.env.set_time(tk + 3);
        let i = w.ix().record_checkpoint(&fixing, &recorder.pubkey(), k as u8, &pu, &REC_PRO, false);
        w.env.send(&format!("record_checkpoint (slot {k})"), &[i], &recorder, &[]).expect_ok();
    }
    w.env.set_time(t_end + 60 + 3 + 600 + 1);
    let now = w.env.now();
    let (mut ma, mut mb) = (w.market(&ra), w.market(&rb));
    pm_amm::resolve(&mut ma, now, false).unwrap();
    pm_amm::resolve(&mut mb, now, true).unwrap();
    let i = w.ix().settle_rungs(&fixing, &[&ra, &rb], false);
    let rep = w.env.send("settle_rungs (2 rungs: median -> resolve_market x2 via PDA CPI)", &[i], &recorder, &[]);
    rep.expect_ok();
    assert_eq!(w.market(&ra), ma, "A resolved NO (median 62,410 > 62,000)");
    assert_eq!(w.market(&rb), mb, "B resolved YES (62,410 <= 62,500)");
    let f: airbag_rungs::Fixing = w.read(&fixing);
    assert_eq!(f.settle_value_e18, 62_410i128 * 10i128.pow(18), "median of the five checkpoints");
    let rung_a: airbag_rungs::Rung = w.read(&ra.rung);
    let rung_b: airbag_rungs::Rung = w.read(&rb.rung);
    assert_eq!((rung_a.outcome, rung_b.outcome), (airbag_rungs::OUTCOME_NO, airbag_rungs::OUTCOME_YES));

    // expire_batch after T + 1 h: the two post-touch claims (paid/sold ones are skipped)
    w.env.set_time(t_end + 3_600 + 1);
    let open: Vec<usize> = a_idx.iter().copied().chain(12..l.claims.len()).filter(|&i| l.claims[i].rung == ra.rung).collect();
    let mut exp_batch: Vec<usize> = open.iter().copied().filter(|&i| l.claims[i].status == ClaimStatus::Open).collect();
    assert_eq!(exp_batch.len(), 2);
    exp_batch.push(0); // a paid claim: skipped
    exp_batch.push(idx_sold); // a sold claim: skipped
    w.expire(&mut l, &ra, &exp_batch, "expire_batch (2 open + 2 terminal)").expect_ok();
    w.check_books(&l, &[&ra, &rb], "after expiry");

    // collect after resolution (claim_winnings)
    w.collect(&mut l, &ra, "collect (A, post-resolution: claim_winnings)");
    w.collect(&mut l, &rb, "collect (B, post-resolution: claim_winnings)");
    // B's buyers redeem their YES dust (YES won): the pm-AMM vault still covers it
    for b in &buyers_b {
        let y = w.env.token_balance(&ata(&b.pubkey(), &rb.yes_mint));
        if y == 0 {
            continue;
        }
        let i = pm_claim_winnings(&b.pubkey(), &rb);
        w.env.send("pm-AMM claim_winnings (buyer dust, B)", &[i], b, &[]).expect_ok();
        l.usdc.entry(ata(&b.pubkey(), &USDC)).and_modify(|v| *v += y);
        l.usdc.entry(rb.pm_vault).and_modify(|v| *v -= y);
    }
    w.check_ledger(&l, "dust redeemed");

    // fees: forward the creator fee, split 40/25/15/20
    w.fees(&mut l);

    // close a paid claim: rent back to its owner
    let c0 = l.claims[0].addr;
    let owner0 = l.claims[0].owner.insecure_clone();
    let lam0 = w.env.lamports(&owner0.pubkey());
    let rent = w.env.lamports(&c0);
    let i = w.ix().close_claim(&owner0.pubkey(), &c0);
    w.env.send("close_claim", &[i], &owner0, &[]).expect_ok();
    assert!(!w.env.exists(&c0));
    assert!(w.env.lamports(&owner0.pubkey()) + 5_000 >= lam0 + rent, "rent refunded to the owner");

    // ---- reconciliation
    assert!(l.claims.iter().all(|c| c.status != ClaimStatus::Open), "every claim terminal (I3)");
    for c in l.claims.iter().skip(1) {
        let on: Claim = w.read(&c.addr);
        assert_eq!(on.status, c.status as u8);
    }
    let v: Vault = w.read(&w.k.vault);
    assert_eq!(v.locked_total, 0);
    assert_eq!(v.open_claims, 0);
    let reserve = w.usdc(&w.k.reserve) as i128;
    let identity = l.reserve0 as i128 - l.seeded as i128 + l.loadings as i128 - l.paid as i128 + l.collected as i128 + l.fee_to_reserve as i128;
    assert_eq!(reserve, identity, "reserve = start - seed + loadings - payouts + collected + reserve share of fees");
    assert_eq!(
        (v.total_premiums, v.total_paid, v.total_seeded, v.total_collected, v.bounties_paid),
        (l.loadings, l.paid, l.seeded, l.collected, l.bounties),
        "vault lifetime books == host ledger"
    );
    for r in [&ra, &rb] {
        let m = w.market(r);
        let winner = if m.winning_side == 1 { r.yes_mint } else { r.no_mint };
        assert!(w.usdc(&r.pm_vault) >= w.env.mint_supply(&winner), "pm-AMM still covers every outstanding winning token");
    }
    let (n_paid, n_sold, n_exp) = (
        l.claims.iter().filter(|c| c.status == ClaimStatus::Paid).count(),
        l.claims.iter().filter(|c| c.status == ClaimStatus::Sold).count(),
        l.claims.iter().filter(|c| c.status == ClaimStatus::Expired).count(),
    );
    println!(
        "claims: {} bought, {n_paid} paid, {n_sold} sold, {n_exp} expired; floored {}; reserve {:.6} -> {:.6} (seeded {:.2}, loadings {:.6}, paid {:.2}, collected {:.6}, fees {:.6}, bounties {:.2})",
        l.claims.len(),
        l.floored,
        l.reserve0 as f64 / 1e6,
        reserve as f64 / 1e6,
        l.seeded as f64 / 1e6,
        l.loadings as f64 / 1e6,
        l.paid as f64 / 1e6,
        l.collected as f64 / 1e6,
        l.fee_to_reserve as f64 / 1e6,
        l.bounties as f64 / 1e6,
    );
    assert_eq!(n_paid + n_sold + n_exp, l.claims.len());
    report::write(&w.env, "lifecycle");
}
