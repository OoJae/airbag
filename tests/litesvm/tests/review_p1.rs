//! VM cases added by the P1 adversarial verification (docs/REVIEW-p1.md).
//!
//! - V1 (`cross_rung_claims_and_foreign_signers_are_refused`): closes two
//!   vacuous steps of `adversarial.rs::wrong_accounts_in_buy_and_prove`. A claim
//!   of ANOTHER rung in a `prove_touch` or `expire_batch` batch must abort the
//!   batch (`ClaimRungMismatch`), and a non-owner must not be able to sell back
//!   the REAL claim account (the old step derived the claim PDA from the
//!   thief's key, so it only showed that a non-existent account fails).
//! - P1-M1 (`wide_conf_grid_print_stalls_the_sampler_until_rebase`):
//!   CHARACTERISATION of an open finding. The in-order sampler refuses a grid
//!   point's only crossing print when its conf exceeds
//!   `checkpoint_max_conf_bps`, and no later print can be sampled until the
//!   6 h re-base. Flip the assertions when the finding is fixed.
//! - P1-M2 (`seed_price_is_not_checked_against_the_oracle_anchor`):
//!   CHARACTERISATION of an open finding. `create_rung` + `seed_rung` accept a
//!   seed price far from the oracle anchor; buyers are protected by the
//!   stale-pool guard, but anyone can trade the vault's pool directly.

#![allow(clippy::too_many_arguments)]

use airbag_claims::errors::ClaimsError;
use airbag_guard::onchain::GuardCode;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

const B: i64 = 6_200_000_000_000;

fn balances(w: &World) -> Vec<u64> {
    w.usdc_accounts.iter().map(|(_, a)| w.usdc(a)).collect()
}

/// A buy instruction priced like the program would (it may still be refused).
fn buy_ix(w: &mut World, r: &RungKeys, buyer: &Keypair, spot: i64, cover: u64, label: &str) -> Instruction {
    let pu = w.buy_print(r, spot, label);
    let (_, q) = w.quote(r, spot, cover);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    w.ix().buy_claim(r, TABLES_V, &buyer.pubkey(), args, &pu, &REC_PRO)
}

/// Seed price (bps) at the gate's D* for a 62,900 spot, as `Live::new` does.
fn seed_bps_at_anchor(w: &World, r: &RungKeys, now: i64) -> u16 {
    let d = w.gate(r, 6_290_000_000_000, now).dstar.to_num::<f64>();
    ((d * 10_000.0).round() as u16).clamp(100, 9_900)
}

#[test]
fn cross_rung_claims_and_foreign_signers_are_refused() {
    let mut live = Live::new("p1/xrung", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    // a second rung in the same deployment (same T, lower barrier)
    let now = w.env.now();
    let r2 = RungKeys::new(BTC, DOWN, B - 100_000_000_000, r.end_ts, market_id("p1/xrung/2"));
    let seed2 = seed_bps_at_anchor(w, &r2, now);
    w.create_and_seed(&r2, seed2, 20_000 * USD, "create_rung + seed_rung (second rung)").expect_ok();
    w.init_escrow(&r2).expect_ok();
    let alt2 = w.env.create_alt("p1/xrung/2", &rung_alt_addresses(w, &r2));
    l.seeded += 20_000 * USD;
    l.reserve0 += 20_000 * USD;
    l.usdc.insert(w.k.reserve, w.usdc(&w.k.reserve));
    let b = w.buyer("xrung", 5_000 * USD);
    let thief = w.buyer("xrung-thief", USD);
    w.ledger_adopt(l);
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim (rung A)").expect_ok();
    w.buy(l, &r2, &b, 100 * USD, false, Some(&alt2), "buy_claim (rung B)").expect_ok();
    let (ca, cb) = (l.claims[0].addr, l.claims[1].addr);
    assert_eq!(l.claims[1].rung, r2.rung);
    let owner_usdc = ata(&b.pubkey(), &USDC);
    w.env.set_time(w.env.now() + 40);
    let now = w.env.now();
    // a print through BOTH barriers, so rung B's claim would be payable on its own rung
    let touch = w.env.inject_print("p1/xrung/touch", Print::new(FEED_BTC, r2.barrier_e8 - 100_000_000, now - 2));
    let before = balances(w);
    let prover = w.actors.prover.insecure_clone();
    let alts = [alt.clone(), alt2.clone()];
    // rung B's claim proven through rung A's escrow and inventory
    let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&touch, &REC_PRO), None, None, &[(cb, owner_usdc)]);
    w.env.send_v0("prove_touch on rung A with a claim of rung B", &[i], &prover, &[], &alts).expect(claims_err(ClaimsError::ClaimRungMismatch));
    // mixed batch: the valid claim of A first, then B's: the whole batch reverts
    let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&touch, &REC_PRO), None, None, &[(ca, owner_usdc), (cb, owner_usdc)]);
    w.env.send_v0("prove_touch on rung A: own claim, then a claim of rung B", &[i], &prover, &[], &alts).expect(claims_err(ClaimsError::ClaimRungMismatch));
    assert_eq!(balances(w), before, "a refused cross-rung batch moves nothing");
    w.check_books(l, &[r, &r2], "after cross-rung proofs");

    // sell_back of the REAL claim account signed by someone else: the claim PDA
    // seeds include the signer, so Anchor refuses the account (ConstraintSeeds)
    let nonce = l.claims[0].nonce;
    let mut i = w.ix().sell_back(r, &thief.pubkey(), nonce, 0);
    let derived = r.claim(&thief.pubkey(), nonce);
    let mut swapped = 0;
    for m in i.accounts.iter_mut() {
        if m.pubkey == derived {
            m.pubkey = ca;
            swapped += 1;
        }
    }
    assert_eq!(swapped, 1, "the claim account is in the instruction once");
    w.env.send("sell_back of the real claim signed by a non-owner", &[i], &thief, &[]).expect_code(2006);
    assert_eq!(balances(w), before, "nothing moved");

    // each rung's own proof still pays (rung B's claim on rung B)
    let (rep, n) = w.prove(l, &r2, airbag_guard::pyth::TouchRule::Single, (&touch, &REC_PRO), None, None, &[1], std::slice::from_ref(&alt2), now - 2, "prove_touch on rung B (own claim)");
    rep.expect_ok();
    assert_eq!(n, 1);

    // expiry: rung A's batch with rung B's (now paid) claim is refused, not skipped
    let rung: airbag_rungs::Rung = w.read(&r.rung);
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    w.env.set_time(r.end_ts + 3_600 + rung.proof_extension(&cfg) + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().expire_batch(r, &c.pubkey(), &[ca, cb]);
    w.env.send("expire_batch on rung A with a claim of rung B", &[i], &c, &[]).expect(claims_err(ClaimsError::ClaimRungMismatch));
    w.expire(l, r, &[0], "expire_batch on rung A (own claim)").expect_ok();
    w.check_books(l, &[r, &r2], "after expiry");
    report::write(&w.env, "review_p1_cross_rung");
}

#[test]
fn wide_conf_grid_print_stalls_the_sampler_until_rebase() {
    let mut live = Live::new("p1/conf-stall", B, P_BTC + 8 * 86_400);
    let (w, r, alt) = (&mut live.w, &live.r, &live.alt);
    let vol0: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    let t: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V));
    let cap = cfg.params.policy.checkpoint_max_conf_bps;
    let half_life = t.params.ewma_half_life_s;
    let c = w.actors.cranker.insecure_clone();
    let g = vol0.last_grid_ts;
    let next = g + 60;
    let send_print = |w: &mut World, label: &str, p: Print| {
        let pu = w.env.inject_print(label, p);
        let i = w.ix().vol_sample(BTC, TABLES_V, &pu, &REC_PRO);
        w.env.send(label, &[i], &c, &[])
    };
    // the ONLY print crossing grid point g + 60 has conf 1.5 % (> the 1 % cap)
    w.env.set_time(next + 2);
    let wide = Print { conf_bps: cap + 50, prev_publish_time: Some(next - 1), ..Print::new(FEED_BTC, 6_291_000_000_000, next) };
    send_print(w, "vol_sample: the crossing print of the due grid point has a wide conf", wide).expect(guard_err(GuardCode::ConfTooWide));
    // every later print is refused: none crosses the due grid point
    for k in [2i64, 3, 10, 29] {
        let gk = g + 60 * k;
        w.env.set_time(gk + 2);
        send_print(w, &format!("vol_sample in order after the wide print (g + {})", 60 * k), Print { prev_publish_time: Some(gk - 1), ..Print::new(FEED_BTC, 6_291_000_000_000, gk) })
            .expect(rungs_err(RungsError::SampleOutOfOrder));
    }
    // 30 min after the last sample, sales stop
    w.env.set_time(vol0.last_publish_time + cfg.params.policy.vol_max_staleness_s + 1);
    let b = w.buyer("conf-stall", 5_000 * USD);
    let spot = w.spot_matching_pool(r, w.env.now());
    let i = buy_ix(w, r, &b, spot, 100 * USD, "conf-stall/buy");
    w.env.send_v0("buy_claim while the sampler is stalled", &[i], &b, &[], std::slice::from_ref(alt)).expect(claims_err(ClaimsError::VolStale));
    // just before the half-life has passed since the due grid point: still stuck
    let g_late = (next + half_life - 60).div_euclid(60) * 60;
    w.env.set_time(g_late + 2);
    send_print(w, "vol_sample with a fresh crossing before the half-life (refused)", Print { prev_publish_time: Some(g_late - 1), ..Print::new(FEED_BTC, 6_291_000_000_000, g_late) })
        .expect(rungs_err(RungsError::SampleOutOfOrder));
    // after the half-life: a fresh crossing re-bases WITHOUT a variance update
    let g_rebase = (next + half_life + 60).div_euclid(60) * 60;
    w.env.set_time(g_rebase + 2);
    let rep = send_print(w, "vol_sample re-base after the 6 h stall", Print { prev_publish_time: Some(g_rebase - 1), ..Print::new(FEED_BTC, 6_291_000_000_000, g_rebase) });
    rep.expect_ok();
    let ev = events::<airbag_rungs::events::VolSampled>(&rep);
    assert_eq!(ev.len(), 1);
    assert!(ev[0].rebased, "the stall ends only through a re-base");
    let vol1: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    assert_eq!(vol1.var_bits, vol0.var_bits, "every return of the stalled ~6 h is dropped from the EWMA");
    assert_eq!(vol1.last_grid_ts, g_rebase);
    println!(
        "P1-M1: one {} bps-conf crossing print stalled the sampler from grid {} to {} ({} s); sales were halted from {} s after the last sample",
        cap + 50,
        next,
        g_rebase,
        g_rebase - next,
        cfg.params.policy.vol_max_staleness_s
    );
    report::write(&w.env, "review_p1_conf_stall");
}

#[test]
fn seed_price_is_not_checked_against_the_oracle_anchor() {
    let mut live = Live::new("p1/seed", B, P_BTC + 1_800);
    let w = &mut live.w;
    let now = w.env.now();
    // a deeper rung whose fair D* (62,900 spot) is inside the sales band but
    // below 5 %: walk the barrier down 0.1 % at a time
    let end_ts = live.r.end_ts;
    let (r, dstar) = (1..200)
        .map(|k| {
            let barrier = 6_290_000_000_000 - k * 6_290_000_000;
            let r = RungKeys::new(BTC, DOWN, barrier, end_ts, market_id(&format!("p1/seed/mispriced/{k}")));
            let d = w.gate(&r, 6_290_000_000_000, now).dstar.to_num::<f64>();
            (r, d)
        })
        .find(|(_, d)| (0.015..0.05).contains(d))
        .expect("a barrier with D* in 1.5-5 %");
    assert!(dstar < 0.05, "fair D* {dstar}");
    // seeded at 35 %, an order of magnitude above the oracle anchor: accepted
    w.create_and_seed(&r, 3_500, 20_000 * USD, "create_rung + seed_rung at 35 % while D* is ~1 %").expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("p1/seed/mispriced", &rung_alt_addresses(w, &r));
    let pool_p = airbag_guard::pricing::pool_price(&w.market(&r)).unwrap().to_num::<f64>();
    // our buyers are protected: the stale-pool guard refuses buy_claim
    let b = w.buyer("seed-buyer", 5_000 * USD);
    let i = buy_ix(w, &r, &b, 6_290_000_000_000, 10 * USD, "seed/buy");
    w.env.send_v0("buy_claim on the mispriced rung", &[i], &b, &[], std::slice::from_ref(&alt)).expect(guard_err(GuardCode::PoolOutOfBand));
    // anyone else trades the vault's pool directly: NO bought at ~0.65 is worth ~0.99
    let arb = w.buyer("seed-arb", 2_000 * USD);
    let usdc_in = 1_000 * USD;
    let ixs = vec![
        create_ata_idempotent_ix(&arb.pubkey(), &arb.pubkey(), &r.yes_mint),
        create_ata_idempotent_ix(&arb.pubkey(), &arb.pubkey(), &r.no_mint),
        pm_swap(&arb.pubkey(), &r, &w.k, 1, usdc_in, 1),
    ];
    w.env.send("direct pm-AMM UsdcToNo on the mispriced rung", &ixs, &arb, &[]).expect_ok();
    let no_out = w.env.token_balance(&ata(&arb.pubkey(), &r.no_mint));
    let fair_no = 1.0 - dstar;
    let ev_gain = no_out as f64 * fair_no - usdc_in as f64;
    println!(
        "P1-M2: pool YES price {:.4} vs oracle D* {:.4}; {} USDC bought {} NO (fair value {:.0} USDC): expected gain {:.0} USDC, the vault LP's expected loss",
        pool_p,
        dstar,
        usdc_in / USD,
        no_out as f64 / USD as f64,
        no_out as f64 * fair_no / USD as f64,
        ev_gain / USD as f64
    );
    assert!(pool_p > 0.3 && dstar < 0.05);
    assert!(ev_gain > 0.25 * usdc_in as f64, "the mispriced seed hands the first trader a large expected gain");
    let _: &Address = &r.market;
    report::write(&w.env, "review_p1_seed_anchor");
}
