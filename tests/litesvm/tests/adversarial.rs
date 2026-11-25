//! Adversarial cases on SBF bytecode (P0_STATUS.md §6 step 6, tests/README.md
//! §3, docs/ARCHITECTURE.md §9.11). Each must fail with the expected error or
//! be harmless (balances and books unchanged / bounded as specified).

#![allow(clippy::needless_range_loop, clippy::cloned_ref_to_slice_refs, clippy::extend_with_drain)]

use airbag_claims::errors::ClaimsError;
use airbag_guard::claim::ClaimStatus;
use airbag_guard::onchain::GuardCode;
use airbag_guard::pyth::{TouchRule, VerificationLevel};
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
use airbag_vault::errors::VaultError;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

const B: i64 = 6_200_000_000_000;

fn g(c: GuardCode) -> ErrSpec {
    guard_err(c)
}
fn rg(e: RungsError) -> ErrSpec {
    rungs_err(e)
}
fn cl(e: ClaimsError) -> ErrSpec {
    claims_err(e)
}
fn va(e: VaultError) -> ErrSpec {
    vault_err(e)
}

/// A buy instruction priced like the program would (it may still be refused).
fn buy_ix(w: &mut World, r: &RungKeys, buyer: &Keypair, spot: i64, cover: u64, label: &str) -> (Instruction, Address) {
    let pu = w.buy_print(r, spot, label);
    let (_, q) = w.quote(r, spot, cover);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    (w.ix().buy_claim(r, TABLES_V, &buyer.pubkey(), args, &pu, &REC_PRO), pu)
}

fn balances(w: &World) -> Vec<u64> {
    w.usdc_accounts.iter().map(|(_, a)| w.usdc(a)).collect()
}

// --------------------------------------------------------------------- creation

#[test]
fn squatted_market_id_and_create_without_seed() {
    let mut live = Live::new("adv/squat", B, P_BTC + 1_800);
    let w = &mut live.w;
    let now = w.env.now();
    // a squatter front-runs initialize_market for the id our keeper drew
    let squatter = kp("squatter");
    w.env.fund(&squatter.pubkey(), 10_000_000_000);
    let r = RungKeys::new(BTC, DOWN, B + 100_000_000, P_BTC + 1_800, market_id("adv/squat/target"));
    let i = pm_initialize_market(&squatter.pubkey(), &r, "SQUAT", 500);
    w.env.send("squatter: pm-AMM initialize_market for our id", &[i], &squatter, &[]).expect_ok();
    w.create_and_seed(&r, 500, 10_000 * USD, "create_rung + seed_rung on a squatted id").expect(rg(RungsError::MarketIdInUse));
    // the keeper retries with a fresh id
    let r2 = RungKeys::new(BTC, DOWN, B + 100_000_000, P_BTC + 1_800, market_id("adv/squat/retry"));
    w.create_and_seed(&r2, 500, 10_000 * USD, "create_rung + seed_rung (fresh id after a squat)").expect_ok();
    // lamports sent to a market PDA (no data) do not block creation
    let r3 = RungKeys::new(BTC, DOWN, B + 200_000_000, P_BTC + 1_800, market_id("adv/squat/lamports"));
    w.env.fund(&r3.market, 5_000_000);
    let rep = w.create_and_seed(&r3, 500, 10_000 * USD, "create_rung + seed_rung on a pre-funded (lamports-only) market PDA");
    println!("lamports-only squat -> ok={} {:?}", rep.ok, rep.error);
    // create_rung without the seed in the same transaction
    let r4 = RungKeys::new(BTC, DOWN, B + 300_000_000, P_BTC + 1_800, market_id("adv/noseed"));
    let i = w.ix().create_rung(&r4, 500, "NO SEED");
    let f = w.actors.factory.insecure_clone();
    w.env.send("create_rung alone (no seed_rung after it)", &[i], &f, &[]).expect(g(GuardCode::MissingCompanionInstruction));
    // seed_rung for a rung created in an earlier second cannot exist: create needs it in-tx.
    // A second seed of an already seeded rung fails (inventory exists).
    let pu = w.env.inject_print("adv/reseed", Print::new(FEED_BTC, 6_290_000_000_000, now - 1));
    let i = w.ix().seed_rung(&r2, 1_000 * USD, &pu, &REC_PRO);
    let kpr = w.actors.keeper.insecure_clone();
    // System Program `Custom(0)` = AccountAlreadyInUse on the inventory PDA (docs/REVIEW-p1.md V2)
    w.env.send("seed_rung again (re-seed)", &[i], &kpr, &[]).expect_code(0);
    assert_eq!(w.env.now(), now);
    report::write(&w.env, "adv_creation");
}

#[test]
fn pre_created_atas_cannot_block_initialisation() {
    let mut env = Env::new();
    let start = P_BTC - 4 * 86_400 - 3_600;
    env.set_time(start);
    let attacker = kp("ata-attacker");
    env.fund(&attacker.pubkey(), 10_000_000_000);
    let actors = Actors::new();
    let k = Keys::new(&actors);
    // the reserve and the creator-fee ATAs are ATAs of public PDAs
    let i1 = create_ata_idempotent_ix(&attacker.pubkey(), &k.vault_authority, &USDC);
    let i2 = create_ata_idempotent_ix(&attacker.pubkey(), &k.market_authority, &USDC);
    env.send("attacker pre-creates reserve + creator-fee ATAs", &[i1, i2], &attacker, &[]).expect_ok();
    assert!(env.exists(&k.reserve) && env.exists(&k.creator_usdc));
    let mut w = World::boot_with(env, start); // initialize_config / initialize_vault still succeed
    // escrow ATAs of a new rung, pre-created before init_rung_escrow
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample").expect_ok();
    w.env.set_time(g1 + 5);
    let r = RungKeys::new(BTC, DOWN, B, P_BTC + 1_800, market_id("adv/atas"));
    w.create_and_seed(&r, 437, 20_000 * USD, "create_rung + seed_rung").expect_ok();
    let ixs: Vec<Instruction> = [r.yes_mint, r.no_mint, USDC].iter().map(|m| create_ata_idempotent_ix(&attacker.pubkey(), &r.escrow, m)).collect();
    w.env.send("attacker pre-creates the escrow YES/NO/USDC ATAs", &ixs, &attacker, &[]).expect_ok();
    let ixs: Vec<Instruction> = [r.yes_mint, r.no_mint].iter().map(|m| create_ata_idempotent_ix(&attacker.pubkey(), &k.vault_authority, m)).collect();
    w.env.send("attacker pre-creates the vault YES/NO ATAs", &ixs, &attacker, &[]).expect_ok();
    w.init_escrow(&r).expect_ok();
    let mut l = w.ledger_from_chain();
    let alt = w.env.create_alt("atas", &rung_alt_addresses(&w, &r));
    let b = w.buyer("atas", 1_000 * USD);
    w.ledger_adopt(&mut l);
    // the buyer's own YES/NO ATAs pre-created by someone else: init_if_needed accepts them
    let ixs: Vec<Instruction> = [r.yes_mint, r.no_mint].iter().map(|m| create_ata_idempotent_ix(&attacker.pubkey(), &b.pubkey(), m)).collect();
    w.env.send("attacker pre-creates the buyer's YES/NO ATAs", &ixs, &attacker, &[]).expect_ok();
    w.buy(&mut l, &r, &b, 100 * USD, false, Some(&alt), "buy_claim with pre-created ATAs").expect_ok();
    w.env.set_time(r.end_ts - 300);
    w.final_lock(&mut l, &r, "final_lock with pre-created vault ATAs");
    report::write(&w.env, "adv_atas");
}

// --------------------------------------------------------------------- buy

#[test]
fn wrong_accounts_in_buy_and_prove() {
    let mut live = Live::new("adv/wrong", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("wrong", 5_000 * USD);
    let thief = w.buyer("thief", USD);
    w.ledger_adopt(l);
    let before = balances(w);
    // a reserve that is not the vault's (the loading would go to the thief)
    let spot = w.spot_matching_pool(r, w.env.now());
    let pu = w.buy_print(r, spot, "wrong-reserve");
    let (_, q) = w.quote(r, spot, 100 * USD);
    let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce: 99, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    let thief_usdc = ata(&thief.pubkey(), &USDC);
    let i = w.ix().buy_claim_with_reserve(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO, &thief_usdc);
    let rep = w.env.send_v0("buy_claim with a wrong reserve account", &[i], &b, &[], std::slice::from_ref(alt));
    rep.expect_code(2012); // Anchor ConstraintAddress in the vault's lock_reserve
    assert_eq!(balances(w), before, "nothing moved");
    // max_premium below the price: refused
    let (i, _) = {
        let pu = w.buy_print(r, spot, "slippage");
        let args = airbag_claims::BuyArgs { max_premium: q.premium.total - 1, ..args };
        (w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO), pu)
    };
    w.env.send_v0("buy_claim with max_premium one unit short", &[i], &b, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::PremiumAboveMax));
    // cover below 1 USDC
    let (i, _) = buy_ix(w, r, &b, spot, 999_999, "tiny");
    w.env.send_v0("buy_claim with cover < 1 USDC", &[i], &b, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::CoverTooSmall));
    // above the tier cap ($100 on Starter)
    let (i, _) = buy_ix(w, r, &b, spot, 101 * USD, "tier");
    w.env.send_v0("buy_claim above the $100 tier cap", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::CoverAboveTierCap));
    // a real buy, then a prove whose destination is not the owner's (I7)
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim").expect_ok();
    w.env.set_time(w.env.now() + 40);
    let now = w.env.now();
    let touch = w.env.inject_print("touch", Print::new(FEED_BTC, B - 100_000_000, now - 2));
    let c = l.claims[0].addr;
    let prover = w.actors.prover.insecure_clone();
    let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&touch, &REC_PRO), None, None, &[(c, thief_usdc)]);
    w.env.send_v0("prove_touch paying to a non-owner account", &[i], &prover, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::DestinationNotOwner));
    // A claim of another rung in a batch, and a non-owner selling back the REAL
    // claim account, are covered by tests/review_p1.rs (docs/REVIEW-p1.md V1).
    // Here the thief's own claim PDA (derived from the thief's key) does not
    // exist: Anchor AccountNotInitialized (3012).
    let i = w.ix().sell_back(r, &thief.pubkey(), l.claims[0].nonce, 0);
    w.env.send("sell_back signed by a non-owner", &[i], &thief, &[]).expect_code(3012);
    // remaining accounts not in pairs
    let mut i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&touch, &REC_PRO), None, None, &[]);
    i.accounts.push(solana_instruction::AccountMeta::new(c, false));
    w.env.send_v0("prove_touch with an odd remaining-accounts list", &[i], &prover, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::RemainingAccountsMalformed));
    w.check_ledger(l, "after wrong-account attempts");
    report::write(&w.env, "adv_wrong_accounts");
}

#[test]
fn buy_gates_refuse_stale_or_out_of_band_prices() {
    let mut live = Live::new("adv/gates", B, P_BTC + 1_800);
    let (w, r, alt) = (&mut live.w, &live.r, &live.alt);
    let b = w.buyer("gates", 5_000 * USD);
    let now = w.env.now();
    let spot = w.spot_matching_pool(r, now);
    // stale print (published 10 s ago, 5 s allowed)
    let pu = w.env.inject_print("stale", Print::new(FEED_BTC, spot, now - 10));
    let (_, q) = w.quote(r, spot, 100 * USD);
    let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce: 1, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    let i = w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim with a 10 s old print", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::StalePrint));
    // wrong feed (SOL print on a BTC rung)
    let pu = w.env.inject_print("solfeed", Print::new(FEED_SOL, spot, now - 1));
    let i = w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim with a SOL print on a BTC rung", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::WrongFeed));
    // conf too wide for a sale (30 bps > 25 bps)
    let pu = w.env.inject_print("wideconf", Print { conf_bps: 30, ..Print::new(FEED_BTC, spot, now - 1) });
    let i = w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim with conf 30 bps", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::ConfTooWide));
    // D* outside 1-35 % (spot right at the barrier)
    let pu = w.env.inject_print("band", Print::new(FEED_BTC, B + 1_000_000, now - 1));
    let i = w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim with D* above 35 %", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::DStarOutOfBand));
    // stale pool: Pyth moved (D* halves) while the pool stayed at the seed price
    let d0 = w.gate(r, spot, now).dstar.to_num::<f64>();
    let far = w.spot_for_dstar(r, now, d0 / 2.0);
    let pu = w.env.inject_print("stalepool", Print::new(FEED_BTC, far, now - 1));
    let i = w.ix().buy_claim(r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    w.env.send_v0("buy_claim with the pool off the anchor (stale pool)", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::PoolOutOfBand));
    // the sampler goes stale after 30 min
    w.env.set_time(now + 1_801);
    let spot = w.spot_matching_pool(r, w.env.now());
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "volstale");
    w.env.send_v0("buy_claim with a 30 min old sampler", &[i], &b, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::VolStale));
    // after the final lock window: too late
    w.env.set_time(r.end_ts - 500);
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, (r.end_ts - 500) / 60 * 60).expect_ok();
    let spot = w.spot_matching_pool(r, w.env.now());
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "late");
    w.env.send_v0("buy_claim 500 s before T (10 min minimum)", &[i], &b, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::TooLate));
    report::write(&w.env, "adv_buy_gates");
}

#[test]
fn self_sandwich_is_priced_on_the_floor_or_refused() {
    let mut live = Live::new("adv/sandwich", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let atk = w.buyer("sandwich", 20_000 * USD);
    w.ledger_adopt(l);
    // the attacker holds YES (bought directly from the pool, paying the fee)
    let i = pm_swap(&atk.pubkey(), r, &w.k, 0, 300 * USD, 1);
    let ixs = vec![create_ata_idempotent_ix(&atk.pubkey(), &atk.pubkey(), &r.yes_mint), create_ata_idempotent_ix(&atk.pubkey(), &atk.pubkey(), &r.no_mint), i];
    w.env.send("attacker buys YES directly (UsdcToYes)", &ixs, &atk, &[]).expect_ok();
    w.env.set_time(w.env.now() + 1);
    let accrue = pm_accrue(r);
    let c = w.actors.cranker.insecure_clone();
    w.env.send("accrue", &[accrue], &c, &[]).expect_ok();
    let now = w.env.now();
    let cover = 100 * USD;
    let spot = w.spot_matching_pool(r, now);
    let pu = w.buy_print(r, spot, "sandwich");
    let gate = w.gate(r, spot, now);
    let dstar = gate.dstar.to_num::<f64>();
    let m_l = (gate.m_e4 as f64 / 1e4) * 1.3;

    // counterfactual honest buy at the same print, on a fork
    let mut honest = w.fork();
    let mut lh = honest.ledger_from_chain();
    honest.buy_with_print(&mut lh, r, &atk, cover, false, Some(alt), "honest buy (fork)", &pu, spot, &[], &[]).expect_ok();
    let honest_loading = lh.loadings;

    let yes_held = w.env.token_balance(&ata(&atk.pubkey(), &r.yes_mint));
    let mut outcomes = Vec::new();
    for (frac, name) in [(0.15f64, "small"), (0.9, "large")] {
        let mut f = w.fork();
        let y = (yes_held as f64 * frac) as u64;
        // pool after the YesToNo leg (replica), quote on it at the gate's D*
        let mut m1 = f.market(r);
        let s1 = airbag_math::pm_amm::swap(&mut m1, now, airbag_math::pm_amm::Direction::YesToNo, y, 0, Some(&f.guards(r))).unwrap();
        let q = airbag_math::claim_quote_floored(&m1, now, cover, &gate.params, gate.dstar, None, u64::MAX).unwrap();
        let q_unfloored = airbag_math::claim_quote(&m1, now, cover, &gate.params, None, u64::MAX).unwrap();
        let args = airbag_claims::BuyArgs { cover, nonce: 7, amount_in: q.amount_in, max_premium: q.premium.total + 10, mode: 0, attached: false };
        let pre = pm_swap(&atk.pubkey(), r, &f.k, 4, y, 0);
        let buy = f.ix().buy_claim(r, TABLES_V, &atk.pubkey(), args, &pu, &REC_PRO);
        let post = pm_swap(&atk.pubkey(), r, &f.k, 5, s1.output, 0);
        let usdc0 = f.usdc(&ata(&atk.pubkey(), &USDC));
        let rep = f.env.send_v0(&format!("self-sandwich ({name}): YesToNo, buy_claim, NoToYes in one tx"), &[pre, buy, post], &atk, &[], std::slice::from_ref(alt));
        if rep.ok {
            let claim: airbag_claims::state::Claim = f.read(&r.claim(&atk.pubkey(), 7));
            let floor = (m_l - 1.0) * 2.0 * cover as f64 * dstar;
            println!(
                "sandwich {name}: ok; loading {} (unfloored would be {}), honest {}, floor bound {:.0}; buyer paid {}",
                claim.loading,
                q_unfloored.reserve_contribution,
                honest_loading,
                floor,
                usdc0 - f.usdc(&ata(&atk.pubkey(), &USDC))
            );
            assert_eq!(claim.loading as i128, q.reserve_contribution, "loading == floored quote at the gate's D*");
            assert!(claim.loading as f64 >= floor - 1.0, "loading >= (m(1+λ) − 1)·2X·D*");
            assert!(claim.loading as i128 >= q_unfloored.reserve_contribution, "the floor never lowers the loading");
            outcomes.push((name, true, claim.loading));
        } else {
            println!("sandwich {name}: refused with {:?} (code {:?})", rep.error, rep.custom_code);
            rep.expect(g(GuardCode::PoolOutOfBand));
            outcomes.push((name, false, 0));
        }
        w.env.reports.extend(f.env.reports.drain(..));
    }
    assert!(outcomes.iter().any(|o| o.1), "the in-band sandwich executes (and is floored)");
    assert!(outcomes.iter().any(|o| !o.1), "the large sandwich is refused");
    report::write(&w.env, "adv_sandwich");
}

// --------------------------------------------------------------------- pins

#[test]
fn pm_amm_program_data_slot_mismatch() {
    let t_end = P_BTC + 8 * 86_400;
    let mut live = Live::new("adv/pin", B, t_end);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("pin", 5_000 * USD);
    w.ledger_adopt(l);
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim (before the redeploy)").expect_ok();
    w.env.set_time(w.env.now() + 40);
    // the pm-AMM is "redeployed": its ProgramData slot changes
    w.env.set_program_data(&PM_AMM, SLOT0 - 7, None);
    let spot = w.spot_matching_pool(r, w.env.now());
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "pin1");
    w.env.send_v0("buy_claim after a pm-AMM redeploy", &[i], &b, &[], std::slice::from_ref(alt)).expect(g(GuardCode::ProgramUpgraded));
    let i = w.ix().sell_back(r, &b.pubkey(), l.claims[0].nonce, 0);
    w.env.send("sell_back after a pm-AMM redeploy", &[i], &b, &[]).expect(g(GuardCode::ProgramUpgraded));
    let r2 = RungKeys::new(BTC, DOWN, B + 100_000_000, t_end, market_id("adv/pin/2"));
    w.create_and_seed(&r2, 500, 10_000 * USD, "create_rung + seed_rung after a pm-AMM redeploy").expect(g(GuardCode::ProgramUpgraded));
    // payouts never call the pm-AMM: a touch still pays
    let now = w.env.now();
    let touch = w.env.inject_print("pin-touch", Print::new(FEED_BTC, B - 50_000_000, now - 1));
    let (rep, n) = w.prove(l, r, TouchRule::Single, (&touch, &REC_PRO), None, None, &[0], &[alt.clone()], now - 1, "prove_touch during a pm-AMM redeploy (pays)");
    rep.expect_ok();
    assert_eq!(n, 1);
    // breaker 0 halts sales; it needs a real slot change
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().trip_breaker(0, None, None, true);
    w.env.send("trip_breaker(0) pm-AMM upgraded", &[i], &c, &[]).expect_ok();
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert!(v.pm_amm_halted);
    // the pin is restored (re-audited build), but the vault stays halted until apply_params
    w.env.set_program_data(&PM_AMM, airbag_guard::ids::PM_AMM_DEPLOY_SLOT, None);
    let i = w.ix().trip_breaker(0, None, None, true);
    w.env.send("trip_breaker(0) with the pinned build (refused)", &[i], &c, &[]).expect(va(VaultError::BreakerConditionNotMet));
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, (w.env.now() + 60) / 60 * 60).expect_ok();
    let spot = w.spot_matching_pool(r, w.env.now());
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "pin2");
    w.env.send_v0("buy_claim while the vault is pm-AMM-halted", &[i], &b, &[], std::slice::from_ref(alt)).expect(va(VaultError::SalesHalted));
    // O9: apply_params while the pin is stale keeps the halt, and consumes the queue
    let admin = w.actors.admin.insecure_clone();
    let vp = v.params;
    let i = w.ix().queue_params(vp);
    w.env.send("queue_params", &[i], &admin, &[]).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    w.env.set_program_data(&PM_AMM, SLOT0 - 7, None);
    let i = w.ix().apply_params();
    w.env.send("apply_params with a stale pm-AMM pin (halt kept, O9)", &[i], &c, &[]).expect_ok();
    assert!(w.read::<airbag_vault::Vault>(&w.k.vault).pm_amm_halted);
    // P1-L2: clearing no longer needs a second 72 h params queue. Anyone clears
    // the halt as soon as the live build matches the pin, and not before.
    let i = w.ix().clear_pm_amm_halt();
    w.env.send("clear_pm_amm_halt with a stale pin (refused)", &[i], &c, &[]).expect(g(GuardCode::ProgramUpgraded));
    w.env.set_program_data(&PM_AMM, airbag_guard::ids::PM_AMM_DEPLOY_SLOT, None);
    let i = w.ix().clear_pm_amm_halt();
    w.env.send("clear_pm_amm_halt with the pinned build (anyone, no queue)", &[i], &c, &[]).expect_ok();
    assert!(!w.read::<airbag_vault::Vault>(&w.k.vault).pm_amm_halted);
    let i = w.ix().clear_pm_amm_halt();
    w.env.send("clear_pm_amm_halt when not halted (refused)", &[i], &c, &[]).expect(va(VaultError::NotHalted));
    w.vol_catch_up(BTC, FEED_BTC, 6_291_000_000_000, (w.env.now() + 60) / 60 * 60).expect_ok();
    w.buy(l, r, &b, 100 * USD, true, Some(alt), "accrue + buy_claim after the halt is cleared").expect_ok();
    report::write(&w.env, "adv_pm_amm_pin");
}

#[test]
fn forged_partial_and_misowned_prints_are_refused() {
    let mut live = Live::new("adv/prints", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("prints", 5_000 * USD);
    w.ledger_adopt(l);
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim").expect_ok();
    let prover = w.actors.prover.insecure_clone();
    let claims = [(l.claims[0].addr, ata(&b.pubkey(), &USDC))];
    // the REAL archived payload posted through the Core receiver's atomic path: Partial{3}
    w.env.set_time(P_BTC + 3);
    let payload = load_payload("archived_payload.btc_usd.json");
    let partial = kp("partial-print");
    let post = post_update_atomic_ix(&REC_CORE, &WH_CORE, &prover.pubkey(), &partial.pubkey(), &prover.pubkey(), &payload);
    w.env.send_raw("Pyth post_update_atomic (rec5EKMG, archived payload -> Partial{3})", &[set_compute_unit_limit_ix(300_000), post], &prover, &[&partial]).expect_ok();
    let u = airbag_guard::pyth::parse(&w.env.data(&partial.pubkey())).unwrap();
    assert_eq!(u.verification_level, VerificationLevel::Partial { num_signatures: 3 });
    let before = balances(w);
    let try_prove = |w: &mut World, label: &str, pu: &Address, rcv: &Address, code: ErrSpec| {
        let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (pu, rcv), None, None, &claims);
        w.env.send_v0(label, &[i], &prover, &[], std::slice::from_ref(alt)).expect(code);
    };
    try_prove(w, "prove_touch with the real Partial{3} print (rec5EKMG atomic)", &partial.pubkey(), &REC_CORE, g(GuardCode::NotFullyVerified));
    let now = w.env.now();
    let p = w.env.inject_print("partial-pro", Print { level: VerificationLevel::Partial { num_signatures: 5 }, ..Print::new(FEED_BTC, B - 1, now - 1) });
    try_prove(w, "prove_touch with a Partial{5} print", &p, &REC_PRO, g(GuardCode::NotFullyVerified));
    let push = a(airbag_guard::ids::PYTH_PUSH_ORACLE_CORE);
    let p = w.env.inject_print("push-owned", Print { receiver: push, ..Print::new(FEED_BTC, B - 1, now - 1) });
    try_prove(w, "prove_touch with a push-oracle-owned account", &p, &REC_PRO, rg(RungsError::ReceiverNotPinned));
    let p = w.env.inject_print("system-owned", Print { receiver: SYSTEM, ..Print::new(FEED_BTC, B - 1, now - 1) });
    try_prove(w, "prove_touch with a System-owned forged account", &p, &REC_PRO, rg(RungsError::ReceiverNotPinned));
    let p = w.env.inject_print("baddisc", Print::new(FEED_BTC, B - 1, now - 1));
    let mut acc = w.env.svm.get_account(&p).unwrap();
    acc.data[0] ^= 0xff;
    w.env.svm.set_account(p, acc).unwrap();
    try_prove(w, "prove_touch with a wrong discriminator", &p, &REC_PRO, g(GuardCode::BadAccountData));
    let p = w.env.inject_print("pinswap", Print::new(FEED_BTC, B - 1, now - 1));
    try_prove(w, "prove_touch with the other receiver's ProgramData", &p, &REC_CORE, g(GuardCode::ProgramDataWrongAddress));
    // wrong feed, wrong side, conf, window
    let p = w.env.inject_print("solfeed", Print::new(FEED_SOL, B - 1, now - 1));
    try_prove(w, "prove_touch with a SOL print on a BTC rung", &p, &REC_PRO, g(GuardCode::WrongFeed));
    let p = w.env.inject_print("notthrough", Print::new(FEED_BTC, B + 1, now - 1));
    try_prove(w, "prove_touch with a print one unit above B", &p, &REC_PRO, g(GuardCode::NotThroughBarrier));
    let p = w.env.inject_print("wide", Print { conf_bps: 26, ..Print::new(FEED_BTC, B - 1, now - 1) });
    try_prove(w, "prove_touch rule (a) with conf 26 bps", &p, &REC_PRO, g(GuardCode::ConfTooWide));
    // P1-L6: the accepted clock skew is 10 s (strictly below the 30 s arm delay)
    let p = w.env.inject_print("future", Print::new(FEED_BTC, B - 1, now + 11));
    try_prove(w, "prove_touch with a print 11 s in the future", &p, &REC_PRO, g(GuardCode::FuturePrint));
    // R1: a redeployed Wormhole receiver behind an unchanged receiver
    w.env.set_program_data(&WH_PRO, SLOT0 - 9, None);
    let p = w.env.inject_print("wh-redeployed", Print::new(FEED_BTC, B - 1, now - 1));
    try_prove(w, "prove_touch after an unflagged Wormhole receiver redeploy (R1)", &p, &REC_PRO, g(GuardCode::ProgramUpgraded));
    w.env.set_program_data(&WH_PRO, airbag_guard::ids::PYTH_WORMHOLE_PRO_DEPLOY_SLOT, None);
    assert_eq!(balances(w), before, "no refused proof moved funds");
    // the print equal to B pays (equality counts)
    let p = w.env.inject_print("equal", Print::new(FEED_BTC, B, now - 1));
    let (rep, n) = w.prove(l, r, TouchRule::Single, (&p, &REC_PRO), None, None, &[0], &[alt.clone()], now - 1, "prove_touch with a print exactly at B");
    rep.expect_ok();
    assert_eq!(n, 1);
    report::write(&w.env, "adv_prints");
}

#[test]
fn proof_windows() {
    let mut live = Live::new("adv/window", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("window", 5_000 * USD);
    w.ledger_adopt(l);
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim").expect_ok();
    let t0 = l.claims[0].t0;
    let prover = w.actors.prover.insecure_clone();
    // a print before t0 + 30 s (buy-after-touch protection): skipped, not an error
    w.env.set_time(t0 + 35);
    let p = w.env.inject_print("early", Print::new(FEED_BTC, B - 1, t0 + 29));
    let (rep, n) = w.prove(l, r, TouchRule::Single, (&p, &REC_PRO), None, None, &[0], &[alt.clone()], t0 + 29, "prove_touch with a print before the claim armed (skipped)");
    rep.expect_ok();
    assert_eq!(n, 0);
    // a print after T
    w.env.set_time(r.end_ts + 10);
    let p = w.env.inject_print("after", Print::new(FEED_BTC, B - 1, r.end_ts + 5));
    let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&p, &REC_PRO), None, None, &[(l.claims[0].addr, ata(&b.pubkey(), &USDC))]);
    w.env.send_v0("prove_touch with a print after T", &[i], &prover, &[], std::slice::from_ref(alt)).expect(g(GuardCode::AfterWindow));
    // a valid print at T, submitted after T + 1 h
    let p = w.env.inject_print("atT", Print::new(FEED_BTC, B - 1, r.end_ts));
    w.env.set_time(r.end_ts + 3_601);
    let i = w.ix().prove_touch(r, TABLES_V, &prover.pubkey(), 0, (&p, &REC_PRO), None, None, &[(l.claims[0].addr, ata(&b.pubkey(), &USDC))]);
    w.env.send_v0("prove_touch submitted after T + 1 h", &[i], &prover, &[], std::slice::from_ref(alt)).expect(g(GuardCode::ProofWindowClosed));
    // expiry is due now; a rule-(b) pair 11 s apart would have been refused anyway
    w.expire(l, r, &[0], "expire_batch").expect_ok();
    assert_eq!(l.claims[0].status, ClaimStatus::Expired);
    report::write(&w.env, "adv_windows");
}

// --------------------------------------------------------------------- admin

/// A durable-nonce account owned by `authority`; returns its current nonce value.
fn make_nonce(w: &mut World, authority: &Keypair) -> (Address, solana_hash::Hash) {
    let nonce = kp(&format!("nonce/{}", authority.pubkey()));
    let lamports = w.env.svm.minimum_balance_for_rent_exemption(80);
    let ixs = solana_system_interface::instruction::create_nonce_account(&authority.pubkey(), &nonce.pubkey(), &authority.pubkey(), lamports);
    w.env.send_raw("create durable nonce account", &ixs, authority, &[&nonce]).expect_ok();
    (nonce.pubkey(), nonce_value(w, &nonce.pubkey()))
}

fn nonce_value(w: &World, nonce: &Address) -> solana_hash::Hash {
    use solana_nonce::{state::State, versions::Versions};
    let v: Versions = bincode::deserialize(&w.env.data(nonce)).unwrap();
    match v.state() {
        State::Initialized(d) => d.blockhash(),
        State::Uninitialized => panic!("nonce not initialized"),
    }
}

#[test]
fn durable_nonce_admin_transactions_are_rejected() {
    let mut live = Live::new("adv/nonce", B, P_BTC + 1_800);
    let w = &mut live.w;
    let admin = w.actors.admin.insecure_clone();
    let guardian = w.actors.guardian.insecure_clone();
    w.env.svm.expire_blockhash();
    let (nonce, value) = make_nonce(w, &admin);
    w.env.svm.expire_blockhash();
    let params = airbag_rungs::logic::default_config_params(admin.pubkey(), guardian.pubkey(), w.actors.factory.pubkey());
    let adv = solana_system_interface::instruction::advance_nonce_account(&nonce, &admin.pubkey());
    // the stage itself is written without a nonce; the proposal behind one is refused
    let bytes = borsh_bytes(&params);
    w.stage(&admin, airbag_rungs::STAGE_KIND_CONFIG, &bytes);
    let i = w.ix().propose_config(&admin.pubkey(), airbag_rungs::logic::stage_hash(&bytes));
    w.env.send_with_blockhash("propose_config behind AdvanceNonceAccount", &[adv.clone(), i], &admin, &[], value).expect(g(GuardCode::DurableNonceRejected));
    let value = nonce_value(w, &nonce);
    let i = w.ix().stage_write(&admin.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, 0, &bytes[..64]);
    w.env.send_with_blockhash("stage_write behind AdvanceNonceAccount", &[adv.clone(), i], &admin, &[], value).expect(g(GuardCode::DurableNonceRejected));
    let value = nonce_value(w, &nonce);
    let i = w.ix().init_vol(2, 6_000);
    w.env.send_with_blockhash("init_vol behind AdvanceNonceAccount", &[adv.clone(), i], &admin, &[], value).expect(g(GuardCode::DurableNonceRejected));
    let i = w.ix().queue_params(w.read::<airbag_vault::Vault>(&w.k.vault).params);
    w.env.send_with_blockhash("vault queue_params behind AdvanceNonceAccount", &[adv.clone(), i], &admin, &[], value).expect(g(GuardCode::DurableNonceRejected));
    // a pre-signed emergency PAUSE is allowed; a pre-signed resume is not
    let (gnonce, gvalue) = make_nonce(w, &guardian);
    let gadv = solana_system_interface::instruction::advance_nonce_account(&gnonce, &guardian.pubkey());
    let i = w.ix().set_pause(&guardian.pubkey(), true, true);
    w.env.send_with_blockhash("guardian set_pause(true) behind AdvanceNonceAccount (allowed)", &[gadv, i], &guardian, &[], gvalue).expect_ok();
    let value = nonce_value(w, &nonce);
    let i = w.ix().set_pause(&admin.pubkey(), false, false);
    w.env.send_with_blockhash("admin set_pause(false) behind AdvanceNonceAccount", &[adv, i], &admin, &[], value).expect(g(GuardCode::DurableNonceRejected));
    // without the nonce the admin can resume; the guardian alone cannot
    let i = w.ix().set_pause(&guardian.pubkey(), false, false);
    w.env.send("guardian set_pause(false)", &[i], &guardian, &[]).expect(rg(RungsError::NotGuardian));
    let i = w.ix().set_pause(&admin.pubkey(), false, false);
    w.env.send("admin set_pause(false)", &[i], &admin, &[]).expect_ok();
    // O3: a zero (or sub-72 h) timelock cannot be proposed on a mainnet build
    let mut p0 = params;
    p0.timelock_s = 0;
    p0.repin_delay_s = 0;
    w.stage_and_propose_config(&p0).expect(rg(RungsError::InvalidParams));
    let mut p1 = params;
    p1.timelock_s = 72 * 3_600 - 1;
    p1.repin_delay_s = 24 * 3_600;
    w.stage_and_propose_config(&p1).expect(rg(RungsError::InvalidParams));
    let mut vp = w.read::<airbag_vault::Vault>(&w.k.vault).params;
    vp.timelock_s = 0;
    let i = w.ix().queue_params(vp);
    w.env.send("vault queue_params with timelock 0", &[i], &admin, &[]).expect(va(VaultError::InvalidParams));
    // a valid proposal (the only admin path to a config change), then apply after 72 h
    w.stage_and_propose_config(&params).expect_ok();
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().apply_config();
    w.env.send("apply_config before the ETA", &[i], &c, &[]).expect(g(GuardCode::TimelockNotElapsed));
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let i = w.ix().apply_config();
    w.env.send("apply_config after 72 h", &[i], &c, &[]).expect_ok();
    report::write(&w.env, "adv_admin");
}

#[test]
fn oracle_redeploys_repins_and_expiry_stack_rule() {
    let mut live = Live::new("adv/repin", B, P_BTC + 1_800);
    let (w, r, alt, l) = (&mut live.w, &live.r, &live.alt, &mut live.l);
    let b = w.buyer("repin", 5_000 * USD);
    w.ledger_adopt(l);
    w.buy(l, r, &b, 100 * USD, false, Some(alt), "buy_claim").expect_ok();
    let admin = w.actors.admin.insecure_clone();
    let c = w.actors.cranker.insecure_clone();
    // the Pro-compatible receiver is redeployed
    let pd_pro = program_data_of(&REC_PRO);
    let new_slot = SLOT0 - 1_234;
    let i = w.ix().flag_dependency_change(1, pd_pro);
    w.env.send("flag_dependency_change with the pinned build (refused)", &[i], &c, &[]).expect(rg(RungsError::DependencyUnchanged));
    w.env.set_program_data(&REC_PRO, new_slot, None);
    let i = w.ix().flag_dependency_change(1, pd_pro);
    w.env.send("flag_dependency_change (receiver redeployed): outage starts", &[i], &c, &[]).expect_ok();
    let spot = w.spot_matching_pool(r, w.env.now());
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "outage");
    w.env.send_v0("buy_claim during an oracle outage", &[i], &b, &[], std::slice::from_ref(alt)).expect(cl(ClaimsError::OracleOutage));
    // O2: the re-pin queue only moves a pin to the live, newer build
    let mut slots = [0u64; 6];
    slots[1] = new_slot + 5;
    let i = w.ix().propose_repin(1 << 1, slots, &[pd_pro]);
    w.env.send("propose_repin to a slot the ProgramData does not show (future)", &[i], &admin, &[]).expect(rg(RungsError::RepinInvalid));
    slots[1] = airbag_guard::ids::PYTH_RECEIVER_PRO_DEPLOY_SLOT - 1;
    let i = w.ix().propose_repin(1 << 1, slots, &[pd_pro]);
    w.env.send("propose_repin to an older slot", &[i], &admin, &[]).expect(rg(RungsError::RepinInvalid));
    slots[1] = new_slot;
    let i = w.ix().propose_repin(1 << 1, slots, &[program_data_of(&REC_CORE)]);
    w.env.send("propose_repin showing another program's ProgramData", &[i], &admin, &[]).expect(rg(RungsError::PinAccountMismatch));
    let i = w.ix().propose_repin(1 << 1, slots, &[pd_pro]);
    w.env.send("propose_repin to the live newer build", &[i], &admin, &[]).expect_ok();
    let i = w.ix().apply_repin();
    w.env.send("apply_repin before 24 h", &[i], &c, &[]).expect(g(GuardCode::TimelockNotElapsed));
    w.env.set_time(w.env.now() + 24 * 3_600 + 1);
    let i = w.ix().apply_repin();
    let rep = w.env.send("apply_repin after 24 h (ends the outage)", &[i], &c, &[]);
    rep.expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.oracle_outage_since, 0);
    assert!(cfg.proof_extension_s >= 24 * 3_600, "outage time extends proof deadlines");
    // O13: both stacks redeployed and unflagged -> no expiry
    let rung: airbag_rungs::Rung = w.read(&r.rung);
    w.env.set_time(r.end_ts + 3_600 + rung.proof_extension(&cfg) + 1);
    w.env.set_program_data(&REC_CORE, SLOT0 - 50, None);
    w.env.set_program_data(&WH_PRO, SLOT0 - 60, None);
    let addrs = [l.claims[0].addr];
    let i = w.ix().expire_batch(r, &c.pubkey(), &addrs);
    w.env.send("expire_batch with both Pyth stacks redeployed and unflagged (O13)", &[i], &c, &[]).expect(cl(ClaimsError::NoPinnedOracleStack));
    w.env.set_program_data(&WH_PRO, airbag_guard::ids::PYTH_WORMHOLE_PRO_DEPLOY_SLOT, None);
    let rep = w.expire(l, r, &[0], "expire_batch with one stack (Pro: receiver + Wormhole) still pinned");
    rep.expect_ok();
    report::write(&w.env, "adv_repin");
}

// --------------------------------------------------------------------- sampler, breakers

#[test]
fn sampler_and_breakers_cannot_be_steered() {
    let mut live = Live::new("adv/vol", B, P_BTC + 1_800);
    let (w, r, alt) = (&mut live.w, &live.r, &live.alt);
    let vol0: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let g = vol0.last_grid_ts; // last sampled grid point
    let c = w.actors.cranker.insecure_clone();
    let send_print = |w: &mut World, label: &str, p: Print| {
        let pu = w.env.inject_print(label, p);
        let i = w.ix().vol_sample(BTC, TABLES_V, &pu, &REC_PRO);
        w.env.send(label, &[i], &c, &[])
    };
    // skip a grid point: a fresh crossing of g + 120 while g + 60 is due
    w.env.set_time(g + 122);
    send_print(w, "vol_sample skipping a grid point", Print { prev_publish_time: Some(g + 119), ..Print::new(FEED_BTC, 6_291_000_000_000, g + 120) })
        .expect(rg(RungsError::SampleOutOfOrder));
    // a fresh print that crosses no grid point
    send_print(w, "vol_sample with a non-crossing print", Print { prev_publish_time: Some(g + 120), ..Print::new(FEED_BTC, 6_291_000_000_000, g + 121) })
        .expect(rg(RungsError::SampleOutOfOrder));
    // backfill: the (62 s old) crossing print of g + 60 is accepted, in order
    send_print(w, "vol_sample backfilling the due grid point (62 s old)", Print { prev_publish_time: Some(g + 59), ..Print::new(FEED_BTC, 6_291_200_000_000, g + 60) })
        .expect_ok();
    // repeat the same grid point
    send_print(w, "vol_sample repeating a sampled grid point", Print { prev_publish_time: Some(g + 59), ..Print::new(FEED_BTC, 6_291_200_000_000, g + 60) })
        .expect(rg(RungsError::SampleOutOfOrder));
    send_print(w, "vol_sample in order (g + 120)", Print { prev_publish_time: Some(g + 119), ..Print::new(FEED_BTC, 6_291_000_000_000, g + 120) }).expect_ok();
    // build the grid up to g + 420 (crossing prints), then breaker pairs
    let mut prices = std::collections::BTreeMap::new();
    for k in 3..=7 {
        let gk = g + 60 * k;
        w.env.set_time(gk + 2);
        let p = if k == 7 { 6_160_000_000_000 } else { 6_291_000_000_000 };
        prices.insert(gk, p);
        send_print(w, &format!("vol_sample in order (g + {})", 60 * k), Print { prev_publish_time: Some(gk - 1), ..Print::new(FEED_BTC, p, gk) }).expect_ok();
    }
    let now = w.env.now(); // g + 422
    let mk = |w: &mut World, name: &str, t: i64, p: i64| w.env.inject_print(name, Print { prev_publish_time: Some(t - 1), ..Print::new(FEED_BTC, p, t) });
    let late = mk(w, "brk-b", g + 420, 6_160_000_000_000); // -2.1 % move
    let early_ok = mk(w, "brk-a300", g + 120, 6_291_000_000_000); // exactly 300 s earlier, on the grid
    let early_240 = mk(w, "brk-a240", g + 180, 6_291_000_000_000);
    let off_grid = w.env.inject_print("brk-off", Print { prev_publish_time: Some(g + 125), ..Print::new(FEED_BTC, 6_300_000_000_000, g + 126) });
    let trip = |w: &mut World, label: &str, a: &Address, b: &Address| {
        let i = w.ix().trip_breaker(1, Some(BTC), Some(((*a, REC_PRO), (*b, REC_PRO))), false);
        w.env.send(label, &[i], &c, &[])
    };
    trip(w, "trip_breaker(1) with a 240 s pair", &early_240, &late).expect(va(VaultError::BreakerConditionNotMet));
    trip(w, "trip_breaker(1) with an off-grid earlier print", &off_grid, &late).expect(g_code_not_grid());
    trip(w, "trip_breaker(1) on the fixed 300 s grid pair (-2.1 %: > 4 sigma)", &early_ok, &late).expect_ok();
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert!(v.asset_halted_until[BTC as usize] > now, "BTC sales halted for the cooldown");
    let b = w.buyer("vol", 5_000 * USD);
    let spot = w.spot_matching_pool(r, now);
    let (i, _) = buy_ix(w, r, &b, spot, 100 * USD, "halted");
    w.env.send_v0("buy_claim during a 4-sigma halt", &[i], &b, &[], std::slice::from_ref(alt)).expect(va(VaultError::SalesHalted));
    // conf-wide breaker (kind 2): two prints >= 30 s apart with conf > 25 bps
    let wa = w.env.inject_print("wide-a", Print { conf_bps: 40, ..Print::new(FEED_BTC, 6_291_000_000_000, now - 30) });
    let wb = w.env.inject_print("wide-b", Print { conf_bps: 40, ..Print::new(FEED_BTC, 6_291_000_000_000, now) });
    let i = w.ix().trip_breaker(2, Some(BTC), Some(((wa, REC_PRO), (wb, REC_PRO))), false);
    w.env.send("trip_breaker(2) conf-wide pair", &[i], &c, &[]).expect_ok();
    let i = w.ix().trip_breaker(3, None, None, false);
    w.env.send("trip_breaker(3) without a drawdown", &[i], &c, &[]).expect(va(VaultError::BreakerConditionNotMet));
    let _ = prices;
    report::write(&w.env, "adv_sampler_breakers");
}

fn g_code_not_grid() -> ErrSpec {
    g(GuardCode::NotGridCrossing)
}
