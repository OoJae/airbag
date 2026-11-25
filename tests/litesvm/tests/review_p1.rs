//! VM cases added by the P1 adversarial verification (docs/REVIEW-p1.md).
//!
//! - V1 (`cross_rung_claims_and_foreign_signers_are_refused`): closes two
//!   vacuous steps of `adversarial.rs::wrong_accounts_in_buy_and_prove`. A claim
//!   of ANOTHER rung in a `prove_touch` or `expire_batch` batch must abort the
//!   batch (`ClaimRungMismatch`), and a non-owner must not be able to sell back
//!   the REAL claim account (the old step derived the claim PDA from the
//!   thief's key, so it only showed that a non-existent account fails).
//! - P1-M1 (`wide_conf_grid_print_is_a_missing_point`): FIXED. The review's
//!   characterisation (a 150 bps crossing print froze the sampler for
//!   21,660 s and the re-base dropped every return) is flipped: the wide print
//!   now SKIPS its grid point, the next usable crossing closes one return over
//!   both intervals, sales never go stale, and a 31-minute run of wide prints
//!   ends in a raise-only catch-up.
//! - P1-M2 (`seed_price_must_match_the_oracle_anchor`): FIXED. The review's
//!   characterisation (a 35 % seed against a fair 4.72 % accepted, +$418 of
//!   expected value per $1,000 to the first outside trader) is flipped:
//!   `seed_rung` checks the seeded pool against the oracle anchor D* (fresh
//!   Full print, fresh EWMA, active tables) inside the z-band.

#![allow(clippy::too_many_arguments)]

use airbag_claims::errors::ClaimsError;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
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
fn wide_conf_grid_print_is_a_missing_point() {
    let mut live = Live::new("p1/conf-stall", B, P_BTC + 8 * 86_400);
    let (w, r, alt) = (&mut live.w, &live.r, &live.alt);
    let vol0: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    let cap = cfg.params.policy.checkpoint_max_conf_bps;
    let c = w.actors.cranker.insecure_clone();
    let g = vol0.last_grid_ts;
    let next = g + 60;
    let send_print = |w: &mut World, label: &str, p: Print| {
        let pu = w.env.inject_print(label, p);
        let i = w.ix().vol_sample(BTC, TABLES_V, &pu, &REC_PRO);
        w.env.send(label, &[i], &c, &[])
    };
    let step = |rep: &TxReport| {
        let ev = events::<airbag_rungs::events::VolSampled>(rep);
        assert_eq!(ev.len(), 1);
        (ev[0].step, ev[0].span_s)
    };
    // a wide print for a grid point that is NOT due is still out of order: the
    // skip is decided by the due point's unique crossing print, never chosen
    w.env.set_time(next + 62);
    let wide_later = Print { conf_bps: cap + 50, prev_publish_time: Some(next + 59), ..Print::new(FEED_BTC, 6_291_000_000_000, next + 60) };
    send_print(w, "vol_sample: a wide print of a later grid point (refused)", wide_later).expect(rungs_err(RungsError::SampleOutOfOrder));
    // the ONLY print crossing grid point g + 60 has conf 1.5 % (> the 1 % cap): skipped
    let wide = Print { conf_bps: cap + 50, prev_publish_time: Some(next - 1), ..Print::new(FEED_BTC, 6_291_000_000_000, next) };
    let rep = send_print(w, "vol_sample: the due grid point's crossing print is wide (skipped)", wide);
    rep.expect_ok();
    assert_eq!(step(&rep), (3, 0), "step 3 = skip");
    let vol1: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    assert_eq!((vol1.var_bits, vol1.last_publish_time, vol1.last_price), (vol0.var_bits, vol0.last_publish_time, vol0.last_price), "nothing sampled");
    assert_eq!(vol1.last_grid_ts, next, "the grid moved past the missing point");
    // the next grid point samples normally: one return over both intervals
    let rep = send_print(w, "vol_sample in order after the skipped point (merged 120 s return)", Print { prev_publish_time: Some(next + 59), ..Print::new(FEED_BTC, 6_292_000_000_000, next + 60) });
    rep.expect_ok();
    assert_eq!(step(&rep), (1, 120), "step 1 = sample, spanning the skipped interval");
    let vol2: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let expect = airbag_guard::pricing::ewma_update(vol0.var_bits, vol0.last_price, 6_292_000_000_000, 120, w.read::<airbag_rungs::Tables>(&Keys::tables(TABLES_V)).params.ewma_half_life_s).unwrap();
    assert_eq!(vol2.var_bits, expect, "the skipped interval's move is in σ̂");
    // sales never went stale
    let b = w.buyer("conf-stall", 5_000 * USD);
    w.env.set_time(next + 70);
    let spot = w.spot_matching_pool(r, w.env.now());
    let i = buy_ix(w, r, &b, spot, 100 * USD, "conf-stall/buy");
    w.env.send_v0("buy_claim right after a skipped grid point", &[i], &b, &[], std::slice::from_ref(alt)).expect_ok();
    // a 31-minute run of wide crossing prints (every one shown and skipped), then
    // a crash print: the 32-minute return may only RAISE σ̂ (catch-up)
    let mut gk = next + 60;
    for _ in 0..31 {
        gk += 60;
        w.env.set_time(gk + 2);
        send_print(w, &format!("vol_sample: wide crossing print at {gk} (skipped)"), Print { conf_bps: cap + 200, prev_publish_time: Some(gk - 1), ..Print::new(FEED_BTC, 6_250_000_000_000, gk) }).expect_ok();
    }
    let before: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    gk += 60;
    w.env.set_time(gk + 2);
    let rep = send_print(w, "vol_sample after 31 wide grid points (catch-up)", Print { prev_publish_time: Some(gk - 1), ..Print::new(FEED_BTC, 6_100_000_000_000, gk) });
    rep.expect_ok();
    let (st, span) = step(&rep);
    assert_eq!(st, 4, "step 4 = catch-up (raise-only)");
    assert!(span > cfg.params.policy.vol_max_staleness_s);
    let after: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    assert!(after.var_bits > before.var_bits, "a 3 % drop over 32 min raises σ̂");
    println!(
        "P1-M1 fixed: a {} bps crossing print is skipped (stall 0 s, was 21,660 s); the next sample spans {} s; after 31 wide points the catch-up spans {} s and σ̂ {:.3} -> {:.3}",
        cap + 50,
        120,
        span,
        (airbag_math::I80F48::from_bits(before.var_bits as i128).to_num::<f64>()).sqrt(),
        (airbag_math::I80F48::from_bits(after.var_bits as i128).to_num::<f64>()).sqrt()
    );
    report::write(&w.env, "review_p1_conf_stall");
}

#[test]
fn seed_price_must_match_the_oracle_anchor() {
    let mut live = Live::new("p1/seed", B, P_BTC + 1_800);
    let w = &mut live.w;
    let now = w.env.now();
    let spot = 6_290_000_000_000;
    // the review's rung: a deeper barrier whose fair D* (62,900 spot) is inside
    // the sales band but below 5 % (4.72 % in docs/REVIEW-p1.md)
    let end_ts = live.r.end_ts;
    let (r, dstar) = (1..200)
        .map(|k| {
            let barrier = 6_290_000_000_000 - k * 6_290_000_000;
            let r = RungKeys::new(BTC, DOWN, barrier, end_ts, market_id(&format!("p1/seed/mispriced/{k}")));
            let d = w.gate(&r, spot, now).dstar.to_num::<f64>();
            (r, d)
        })
        .find(|(_, d)| (0.045..0.05).contains(d))
        .expect("a barrier with D* in 4.5-5 %");
    let z = |p: f64| airbag_guard::pricing::anchor_z(airbag_math::I80F48::from_num(p)).unwrap().to_num::<f64>();
    let seed_bps = |p: f64| (p * 10_000.0).round() as u16;
    // a 35 % seed against the fair D*: refused by seed_rung (the whole create+seed reverts)
    let rep = w.create_and_seed_at(&r, 3_500, 20_000 * USD, &format!("create_rung + seed_rung at 35 % while D* is {:.2} %", dstar * 100.0), spot);
    rep.expect(vault_err(airbag_vault::errors::VaultError::SeedOutOfBand));
    assert!(!w.env.exists(&r.rung) && !w.env.exists(&r.inventory), "nothing was created");
    // twice the fair price is also outside the 0.10 z-band
    let twice = 2.0 * dstar;
    w.create_and_seed_at(&r, seed_bps(twice), 20_000 * USD, "create_rung + seed_rung at 2 × D*", spot).expect(vault_err(airbag_vault::errors::VaultError::SeedOutOfBand));
    // 10 % above the fair price is inside the band (|Δz| ≈ 0.05)
    let near = 1.1 * dstar;
    println!(
        "P1-M2: D* {:.4} (z {:.3}); 35 % z {:.3} (Δz {:.2}); 2 × D* Δz {:.3}; 1.1 × D* Δz {:.3}; band 0.10",
        dstar,
        z(dstar),
        z(0.35),
        z(0.35) - z(dstar),
        z(twice) - z(dstar),
        z(near) - z(dstar)
    );
    let rep = w.create_and_seed_at(&r, seed_bps(near), 20_000 * USD, "create_rung + seed_rung at 1.1 × D* (inside the band)", spot);
    rep.expect_ok();
    let ev = events::<airbag_vault::events::RungSeeded>(&rep);
    assert_eq!(ev.len(), 1);
    let (zp, za) = (airbag_math::I80F48::from_bits(ev[0].z_pool_bits).to_num::<f64>(), airbag_math::I80F48::from_bits(ev[0].z_anchor_bits).to_num::<f64>());
    assert!((zp - za).abs() <= 0.10 && (za - z(dstar)).abs() < 0.01, "pool z {zp} vs anchor z {za}");
    // the stale or missing sampler blocks seeding too (the anchor needs a fresh σ̂)
    w.env.set_time(now + 1_801);
    let r2 = RungKeys::new(BTC, DOWN, B - 300_000_000_000, end_ts, market_id("p1/seed/stale-vol"));
    w.create_and_seed_at(&r2, seed_bps(dstar), 10_000 * USD, "create_rung + seed_rung with a 30 min old sampler", spot).expect(vault_err(airbag_vault::errors::VaultError::VolStale));
    report::write(&w.env, "review_p1_seed_anchor");
}
