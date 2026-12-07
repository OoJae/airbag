//! Format-v2 tables on the VM (docs/TABLES.md "Format v2"), on the SBF build:
//!
//! - `validate_tables_bounds_on_chain`: every `validate_tables` bound of V2.6 and
//!   V2.12–V2.16 (the k sentinel, the anchor grid, the nodes, the m step, the 27 bps
//!   margin floor) through `update_tables`, accepted at the bound and refused one past it.
//! - `tables_stage_in_six_chunks`: the 3,264-byte `TablesParams` stage in six
//!   `stage_write` chunks (V2.1, V2.12), each inside a packet; the stage and the
//!   `Tables` account sizes; a partial stage does not hash.
//! - `first_tables_activate_at_once`: on the deploy build (72 h timelock floor) the
//!   first tables version activates 1 h after its staging (V2.19 S3: a cancel window); a
//!   later version waits the timelock, and so does a version staged before the first
//!   activation (V2.18, S4).
//! - `class_flips_at_monday_midnight`: rungs ending Monday 00:00 UTC − 1 s,
//!   at it, and + 1 s (V2.3), and one ending the next Monday 00:00 created 10 d
//!   before (V2.16). Only the second prices from the to-Monday cells, in the buy
//!   gate and in `seed_rung`'s anchor.
//! - `k_boundary_takes_the_dearer_entry`: a print whose k sits just past a
//!   bucket boundary, inside the ±27 bps log-price margin, pays the dearer
//!   bucket's m (V2.5); a print past the margin pays its own bucket's m.
//! - `up_smile_regime_is_refused`: an up rung at v̂·s² ≥ k with D* inside the sales
//!   band is not seeded and not sold (`SmileNotMonotone`, V2.15); the same rung
//!   seeded outside the regime sells at its own print and still re-anchors in it.
//! - `anchor_and_premium_smiles_differ`: with an anchor grid below the premium smile,
//!   the program seeds and band-checks at the anchor D* and charges the premium D* (V2.12).
//! - `s1_premium_is_the_dearer_of_both_entries`: a Monday-00:00 rung of class OTHER
//!   bought 8.5 d before its end (inside W' = 8.8 d, V2.19 S1) with a to-Monday entry of the
//!   smaller m and the larger floor (the phase-3b review's F1 state): the premium is
//!   V2.20's M = the larger m with the floor ⌈max m·D* / M⌉, never below the pre-S1
//!   (frozen-only) or the V2.19 S1 premium; and the CU of that buy against a control rung
//!   ending at Monday 01:00 (no S1).
//!
//! Every buy goes through `World::buy_with_print`, which asserts that the
//! program's claim (amount, fill, loading, premium, D*) equals the host
//! replica's, and the replica prices with `airbag_rungs::logic::table_entry`
//! at the class and k keys of `airbag_guard::pricing::table_keys`.

use airbag_claims::state::Claim;
use airbag_guard::pricing;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
use airbag_rungs::{TablesParams, CLASS_OTHER, CLASS_TO_MONDAY, NK};
use airbag_guard::onchain::GuardCode;
use solana_signer::Signer;

/// Monday 2026-11-23 00:00 UTC (P_BTC is Friday 2026-11-20 00:00 UTC).
const MONDAY: i64 = P_BTC + 3 * 86_400;
const B: i64 = 5_800_000_000_000;

#[test]
fn validate_tables_bounds_on_chain() {
    assert_eq!(airbag_rungs::logic::rung_class(MONDAY, MONDAY - 86_400), CLASS_TO_MONDAY, "MONDAY is a Monday");
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let admin = w.actors.admin.insecure_clone();
    type Edit = Box<dyn Fn(&mut TablesParams)>;
    let row = |v: u16| [v; NK];
    let cases: Vec<(&str, Edit, bool)> = vec![
        ("1: half-life 1 s", Box::new(|t| t.ewma_half_life_s = 1), true),
        ("1: half-life 0", Box::new(|t| t.ewma_half_life_s = 0), false),
        ("2: horizon bounds 1, 2, 3, 4", Box::new(|t| (t.horizon_bounds_s, t.h_nodes_s) = ([1, 2, 3, 4], [1, 2, 3, 4])), true),
        ("2: horizon bound 0 first", Box::new(|t| (t.horizon_bounds_s, t.h_nodes_s) = ([0, 2, 3, 4], [1, 2, 3, 4])), false),
        ("2: horizon bounds not increasing", Box::new(|t| (t.horizon_bounds_s, t.h_nodes_s) = ([1, 2, 2, 4], [1, 2, 3, 4])), false),
        ("3: k bounds 1..7, 65,535", Box::new(|t| (t.k_bounds_e4, t.k_nodes_e4) = ([1, 2, 3, 4, 5, 6, 7, u16::MAX], [1, 2, 3, 4, 5, 6, 7, 8])), true),
        ("3: k bound 0 first", Box::new(|t| (t.k_bounds_e4, t.k_nodes_e4) = ([0, 2, 3, 4, 5, 6, 7, u16::MAX], [1, 2, 3, 4, 5, 6, 7, 8])), false),
        ("3: k bounds not increasing", Box::new(|t| (t.k_bounds_e4, t.k_nodes_e4) = ([1, 2, 3, 4, 5, 7, 7, u16::MAX], [1, 2, 3, 4, 5, 6, 7, 8])), false),
        ("3: no k sentinel (last bound 40,000)", Box::new(|t| t.k_bounds_e4[NK - 1] = 40_000), false),
        ("4: m = 1 in the unused asset's to-Monday cell", Box::new(|t| t.path_mult_e4[3][1][1][3][7] = 10_000), true),
        ("4: m < 1 in the unused asset's to-Monday cell", Box::new(|t| t.path_mult_e4[3][1][1][3][7] = 9_999), false),
        ("4: m < 1 in SOL other down", Box::new(|t| t.path_mult_e4[0][0][0][0][0] = 9_999), false),
        ("5: s = 0.0001 everywhere", Box::new(|t| *t.smile_e4 = [[[[[1; NK]; 4]; 2]; 2]; 4]), true),
        ("5: s = 0 everywhere", Box::new(|t| *t.smile_e4 = [[[[[0; NK]; 4]; 2]; 2]; 4]), false),
        ("6: k step 1.25", Box::new(|t| t.smile_e4[2][1][0][1][4] = 12_500), true),
        ("6: k step 1.2501", Box::new(|t| t.smile_e4[2][1][0][1][4] = 12_501), false),
        ("6: k step 1.25 down, last bucket", Box::new(|t| t.smile_e4[2][1][0][1][7] = 8_000), true),
        ("6: k step 1.2502 down, last bucket", Box::new(|t| t.smile_e4[2][1][0][1][7] = 7_999), false),
        ("7: horizon step 2", Box::new(move |t| t.smile_e4[0][0][1][3] = row(20_000)), true),
        ("7: horizon step 2.0001", Box::new(move |t| t.smile_e4[0][0][1][3] = row(20_001)), false),
        ("7: horizon step 2 down", Box::new(move |t| t.smile_e4[0][0][1][0] = row(5_000)), true),
        ("7: horizon step 2.0004 down", Box::new(move |t| t.smile_e4[0][0][1][0] = row(4_999)), false),
        ("7: horizon step 2.0001 in the unused asset", Box::new(move |t| t.smile_e4[3][1][1][2] = row(20_001)), false),
        ("8: max dz 0.0001", Box::new(|t| t.max_dz_e4 = 1), true),
        ("8: max dz 0", Box::new(|t| t.max_dz_e4 = 0), false),
        ("9: horizon margin 50 %", Box::new(|t| t.bucket_margin_bps = 5_000), true),
        ("9: horizon margin 50.01 %", Box::new(|t| t.bucket_margin_bps = 5_001), false),
        ("10: k margin 27 bps", Box::new(|t| t.k_margin_lp_bps = 27), true),
        ("10: k margin 25 bps (V2.19 S2: below the 11 s window's floor)", Box::new(|t| t.k_margin_lp_bps = 25), false),
        ("10: k margin 1,000 bps", Box::new(|t| t.k_margin_lp_bps = 1_000), true),
        ("10: k margin 26 bps", Box::new(|t| t.k_margin_lp_bps = 26), false),
        ("10: k margin 1,001 bps", Box::new(|t| t.k_margin_lp_bps = 1_001), false),
        ("11: anchor s = 0.0001 everywhere", Box::new(|t| *t.anchor_smile_e4 = [[[[[1; NK]; 4]; 2]; 2]; 4]), true),
        ("11: anchor s = 0 in one cell", Box::new(|t| t.anchor_smile_e4[1][0][0][2][3] = 0), false),
        ("11: anchor k step 1.25", Box::new(|t| t.anchor_smile_e4[3][1][1][2][4] = 12_500), true),
        ("11: anchor k step 1.2501 in the unused asset", Box::new(|t| t.anchor_smile_e4[3][1][1][2][4] = 12_501), false),
        ("11: anchor horizon step 2.0001", Box::new(move |t| t.anchor_smile_e4[0][0][1][3] = row(20_001)), false),
        ("12: k node at its bucket's upper bound", Box::new(|t| t.k_nodes_e4[3] = t.k_bounds_e4[3]), true),
        ("12: k node above its bucket", Box::new(|t| t.k_nodes_e4[3] = t.k_bounds_e4[3] + 1), false),
        ("12: k node 0", Box::new(|t| t.k_nodes_e4[0] = 0), false),
        ("13: horizon node at its bucket's upper bound", Box::new(|t| t.h_nodes_s[2] = t.horizon_bounds_s[2] as u32), true),
        ("13: horizon node at the previous bound", Box::new(|t| t.h_nodes_s[2] = t.horizon_bounds_s[1] as u32), false),
        ("16: m step 1.5 along k", Box::new(|t| t.path_mult_e4[1][1][0][2][5] = 18_750), true),
        ("16: m step 1.5001 along k", Box::new(|t| t.path_mult_e4[1][1][0][2][5] = 18_751), false),
        ("16: m step 3 along the horizon (no rule)", Box::new(move |t| t.path_mult_e4[1][1][0][3] = row(37_500)), true),
    ];
    let mut version = TABLES_V + 1;
    let (mut accepted, mut refused) = (0, 0);
    for (label, edit, ok) in cases {
        let mut t = suite_tables();
        edit(&mut t);
        let bytes = borsh_bytes(&t);
        w.stage(&admin, airbag_rungs::STAGE_KIND_TABLES, &bytes);
        let i = w.ix().update_tables(version, airbag_rungs::logic::stage_hash(&bytes));
        let rep = w.env.send(&format!("update_tables (bound {label})"), &[i], &admin, &[]);
        if ok {
            rep.expect_ok();
            let on: airbag_rungs::Tables = w.read(&Keys::tables(version));
            assert_eq!(on.params, t, "{label}: stored as staged");
            assert_eq!(on.status, airbag_rungs::TABLES_STAGED);
            version += 1;
            accepted += 1;
        } else {
            rep.expect(rungs_err(RungsError::InvalidParams));
            assert!(!w.env.exists(&Keys::tables(version)), "{label}: no account");
            refused += 1;
        }
    }
    assert_eq!((accepted, refused), (19, 26));
    report::write(&w.env, "tables_v2_bounds");
}

#[test]
fn tables_stage_in_six_chunks() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let admin = w.actors.admin.insecure_clone();
    let mut t = suite_tables();
    t.path_mult_e4[1][1][0][2][5] = 18_456; // a distinctive byte pattern (m step 1.48 <= 1.5)
    t.k_margin_lp_bps = 37;
    t.anchor_smile_e4[1][1][0][3][7] = 12_345; // and in the last bytes (the anchor grid, V2.12)
    let bytes = borsh_bytes(&t);
    assert_eq!(bytes.len(), 3_264);
    assert_eq!(airbag_rungs::STAGE_CAPACITY, 3_264);
    let chunks = w.ix().stage_chunks(&admin.pubkey(), airbag_rungs::STAGE_KIND_TABLES, &bytes);
    assert_eq!(chunks.len(), 6, "3,264 B in chunks of <= 620 B");
    let h = airbag_rungs::logic::stage_hash(&bytes);
    for (n, c) in chunks.iter().enumerate() {
        let rep = w.env.send(&format!("stage_write (tables chunk {n} of 6)"), std::slice::from_ref(c), &admin, &[]);
        rep.expect_ok();
        assert!(rep.size <= PACKET_DATA_SIZE, "chunk {n}: {} B", rep.size);
        if n == 4 {
            // five of six chunks: the hash of the full object does not match
            let i = w.ix().update_tables(2, h);
            w.env.send("update_tables from 5 of 6 chunks", &[i], &admin, &[]).expect(rungs_err(RungsError::StageHashMismatch));
        }
    }
    assert_eq!(w.env.data(&w.k.stage_tables).len(), 8 + airbag_rungs::Stage::SPACE);
    assert_eq!(8 + airbag_rungs::Stage::SPACE, 3_310);
    let i = w.ix().update_tables(2, h);
    w.env.send("update_tables (v2, 6-chunk stage)", &[i], &admin, &[]).expect_ok();
    assert_eq!(w.env.data(&Keys::tables(2)).len(), 3_292, "Tables account (V2.1, V2.12)");
    let on: airbag_rungs::Tables = w.read(&Keys::tables(2));
    assert_eq!(on.params, t);
    let st: airbag_rungs::Stage = w.read(&w.k.stage_tables);
    assert!(st.bytes.is_empty(), "the stage is consumed");
    // and it activates after the timelock like any version
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    let i = w.ix().activate_tables(2);
    w.env.send("activate_tables (v2)", &[i], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.active_tables_version, 2);
    report::write(&w.env, "tables_v2_stage");
}

/// A booted deployment on `tables` with a fresh BTC sampler, at P_BTC − 7,138 s.
fn boot_sampled(tables: TablesParams) -> World {
    let mut w = World::boot_with_tables(P_BTC - 4 * 86_400 - 3_600, tables);
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.vol_sample(BTC, FEED_BTC, 6_291_000_000_000, g1 + 60, "vol_sample (sample)").expect_ok();
    w.env.set_time(g1 + 62);
    w
}

/// The premium the program would have charged with the entry `(m, s)` instead
/// (the counterfactual: proves the program did not use that entry).
fn premium_with(w: &World, r: &RungKeys, spot: i64, cover: u64, m_e4: u16, s_e4: u16) -> u64 {
    let now = w.env.now();
    let t: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V));
    let vol: airbag_rungs::VolState = w.read(&Keys::vol(r.asset));
    let tau = r.end_ts - now;
    let sigma = pricing::sigma_eff(vol.var_bits, s_e4).unwrap();
    let dir = airbag_guard::BarrierDirection::from_u8(r.direction).unwrap();
    let dstar = pricing::dstar(dir, pricing::price_to_fixed(spot, -8).unwrap(), pricing::barrier_to_fixed(r.barrier_e8).unwrap(), sigma, tau).unwrap();
    let event_bps = airbag_rungs::logic::event_addon_bps(&t.params, r.asset, now, r.end_ts);
    let params = pricing::premium_params(m_e4, t.params.margin_bps, event_bps, t.params.gas_usdc).unwrap();
    let q = airbag_math::claim_quote_floored(&w.market(r), now, cover, &params, dstar, Some(&w.guards(r)), u64::MAX).expect("quote");
    let mut m = w.market(r);
    let s = airbag_math::pm_amm::swap(&mut m, now, airbag_math::pm_amm::Direction::UsdcToYes, q.amount_in, 2 * cover, Some(&w.guards(r))).unwrap();
    pricing::buy_cost(cover, q.amount_in, s.output, dstar, &params).unwrap().total
}

#[test]
fn class_flips_at_monday_midnight() {
    // to-Monday cells: m 2.0, s 0.90; other cells: the suite's m 1.25, s 1.0
    let mut t = suite_tables();
    for a in t.path_mult_e4.iter_mut() {
        for d in a[CLASS_TO_MONDAY as usize].iter_mut() {
            for h in d.iter_mut() {
                *h = [20_000; NK];
            }
        }
    }
    for a in t.smile_e4.iter_mut() {
        for d in a[CLASS_TO_MONDAY as usize].iter_mut() {
            for h in d.iter_mut() {
                *h = [9_000; NK];
            }
        }
    }
    let mut w = boot_sampled(t);
    let cover = 100 * USD;
    let mut rungs = Vec::new();
    for (label, dt, class, m_e4, s_e4) in [
        ("Monday 00:00 - 1 s", -1i64, CLASS_OTHER, 12_500u16, 10_000u16),
        ("Monday 00:00", 0, CLASS_TO_MONDAY, 20_000, 9_000),
        ("Monday 00:00 + 1 s", 1, CLASS_OTHER, 12_500, 10_000),
        // V2.16: a Monday 00:00 end with a window over 8 d (a ladder rung) prices as other
        ("the next Monday 00:00, created 10 d before", 7 * 86_400, CLASS_OTHER, 12_500, 10_000),
    ] {
        let end = MONDAY + dt;
        // created now (a window of about 3 d 2 h, inside the 8 d of V2.16)
        assert_eq!(airbag_rungs::logic::rung_class(end, w.env.now()), class, "{label}");
        let r = RungKeys::new(BTC, DOWN, B, end, market_id(&format!("class/{label}")));
        // seed_rung's anchor uses the class's smile (the replica's seed spot does too)
        w.create_and_seed(&r, 800, 20_000 * USD, &format!("create_rung + seed_rung (ends {label})")).expect_ok();
        w.init_escrow(&r).expect_ok();
        rungs.push((label, r, class, m_e4, s_e4));
    }
    let mut l = w.ledger_from_chain();
    for (label, r, class, m_e4, s_e4) in &rungs {
        let alt = w.env.create_alt(label, &rung_alt_addresses(&w, r));
        let buyer = w.buyer(&format!("class {label}"), 10_000 * USD);
        w.ledger_adopt(&mut l);
        let now = w.env.now();
        let spot = w.spot_matching_pool(r, now);
        let g = w.gate(r, spot, now);
        assert_eq!(g.m_e4, *m_e4, "{label}: the replica's entry is the class's");
        // the other class's entry would have priced it differently (before the buy moves the pool)
        let (om, os) = if *class == CLASS_TO_MONDAY { (12_500, 10_000) } else { (20_000, 9_000) };
        let other = premium_with(&w, r, spot, cover, om, os);
        let mine = premium_with(&w, r, spot, cover, *m_e4, *s_e4);
        let pu = w.buy_print(r, spot, &format!("class/{label}/print"));
        let rep = w.buy_with_print(&mut l, r, &buyer, cover, false, Some(&alt), &format!("buy_claim (ends {label})"), &pu, spot, &[], &[]);
        rep.expect_ok();
        let c: Claim = w.read(&r.claim(&buyer.pubkey(), l.claims.last().unwrap().nonce));
        assert_eq!(c.premium, mine, "{label}: priced from its own class's cells");
        assert_ne!(c.premium, other, "{label}: not priced from the other class");
    }
    w.check_books(&l, &rungs.iter().map(|x| &x.1).collect::<Vec<_>>(), "class flip");
    report::write(&w.env, "tables_v2_class");
}

#[test]
fn k_boundary_takes_the_dearer_entry() {
    // BTC, other class, down: m falls with k (the far buckets are cheaper per D*)
    let ms: [u16; NK] = [30_000, 26_000, 22_000, 18_000, 15_000, 13_000, 12_000, 11_000];
    let mut t = suite_tables();
    for h in t.path_mult_e4[BTC as usize][CLASS_OTHER as usize][DOWN as usize].iter_mut() {
        *h = ms;
    }
    let mut w = boot_sampled(t);
    let now = w.env.now();
    let vol: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let tables: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V));
    let margin = tables.params.k_margin_lp_bps;
    assert_eq!(tables.params.k_bounds_e4[2], 10_000);
    let cover = 100 * USD;
    // (label, end, target k_e4 above the 1.0 boundary as a fraction of the margin width, expected m)
    for (label, end, frac, want_m, own_m) in [
        ("k just above 1.0, inside the margin", MONDAY + 3_600, 0.5f64, ms[2], ms[3]),
        ("k above 1.0, past the margin", MONDAY + 7_200, 2.0, ms[3], ms[3]),
    ] {
        let tau = end - now;
        // the spot with k_e4 = 10,000 + frac × (k_hi − k), found with the program's keys
        let sigma = pricing::sigma_eff(vol.var_bits, 10_000).unwrap().to_num::<f64>();
        let vhat = sigma * (tau as f64 / 31_536_000.0).sqrt();
        let width = margin as f64 / 1e4 / vhat * 1e4;
        let k_target = 10_000.0 + frac * width;
        let mut spot = (B as f64 * (k_target / 1e4 * vhat).exp()) as i64;
        let keys = |spot: i64| {
            pricing::table_keys(pricing::price_to_fixed(spot, -8).unwrap(), pricing::barrier_to_fixed(B).unwrap(), vol.var_bits, tau, margin).unwrap().1
        };
        while (keys(spot).k_e4 as f64) < k_target {
            spot += 1_000_000;
        }
        let k = keys(spot);
        let bucket = |x: u64| airbag_rungs::logic::k_bucket(x, &tables.params.k_bounds_e4);
        assert_eq!(bucket(k.k_e4), 3, "{label}: the print's own bucket is k 1.0–1.25 ({k:?})");
        if frac < 1.0 {
            assert_eq!(bucket(k.k_lo_e4), 2, "{label}: the margin reaches back across 1.0 ({k:?})");
        } else {
            assert_eq!(bucket(k.k_lo_e4), 3, "{label}: past the margin ({k:?})");
        }
        let r = RungKeys::new(BTC, DOWN, B, end, market_id(&format!("kb/{label}")));
        let g = w.gate(&r, spot, now);
        assert_eq!(g.m_e4, want_m, "{label}");
        // seed the pool at the anchor of this print, so the buy at it passes the z-band
        let seed_bps = (g.dstar_anchor.to_num::<f64>() * 10_000.0).round() as u16;
        w.create_and_seed_at(&r, seed_bps, 20_000 * USD, &format!("create_rung + seed_rung ({label})"), spot).expect_ok();
        w.init_escrow(&r).expect_ok();
        let alt = w.env.create_alt(label, &rung_alt_addresses(&w, &r));
        let buyer = w.buyer(&format!("kb {label}"), 10_000 * USD);
        let mut l = w.ledger_from_chain();
        let own = premium_with(&w, &r, spot, cover, own_m, 10_000);
        let pu = w.buy_print(&r, spot, &format!("kb/{label}/print"));
        let rep = w.buy_with_print(&mut l, &r, &buyer, cover, false, Some(&alt), &format!("buy_claim ({label})"), &pu, spot, &[], &[]);
        rep.expect_ok();
        let c: Claim = w.read(&r.claim(&buyer.pubkey(), l.claims.last().unwrap().nonce));
        if want_m != own_m {
            assert!(c.premium > own, "{label}: {} > {own}, dearer than the print's own bucket", c.premium);
        } else {
            assert_eq!(c.premium, own, "{label}: the print's own bucket");
        }
    }
    report::write(&w.env, "tables_v2_kboundary");
}

/// V2.18 and V2.19 S3 on the deploy build (72 h timelock floor): before any tables version is
/// active the staged version's ETA is its staging second + 1 h (a cancel window), not the full
/// timelock; once a version is active, a new one waits the timelock, and a version staged before
/// the first activation waits it too, from its staging (no queued bypass, S4).
#[test]
fn first_tables_activate_at_once() {
    let start = P_BTC - 4 * 86_400 - 3_600;
    let mut w = World::boot_unactivated(
        Env::new(),
        start,
        |a, k| airbag_vault::VaultParams::starter(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc),
        100_000 * USD,
        suite_tables(),
    );
    let lock = 72 * 3_600;
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.active_tables_version, 0);
    assert!(cfg.params.timelock_s >= lock, "the deploy build's floor");
    let t1: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V));
    // V2.19 S3: the first version waits min(timelock, 1 h), a window for cancel_tables
    assert_eq!(t1.activates_at, t1.staged_at + 3_600, "the first version: a 1 h ETA");
    // a second version staged while none is active: also the 1 h ETA (its effective ETA once
    // v1 is active is staged_at + timelock, V2.19 S4)
    let mut p2 = suite_tables();
    p2.margin_bps = 3_100;
    w.stage_tables_and_update(TABLES_V + 1, &p2).expect_ok();
    let t2: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V + 1));
    assert_eq!(t2.activates_at, t2.staged_at + 3_600);
    let c = w.actors.cranker.insecure_clone();
    // v1 cannot be activated in its first hour (cancel_tables can still withdraw it), then can
    assert_eq!(w.env.now(), t1.staged_at);
    let i = w.ix().activate_tables(TABLES_V);
    w.env.send("activate_tables (v1, at its staging)", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    w.env.set_time(t1.staged_at + 3_599);
    let i = w.ix().activate_tables(TABLES_V);
    w.env.send("activate_tables (v1, 1 s early)", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    w.env.set_time(t1.staged_at + 3_600);
    let i = w.ix().activate_tables(TABLES_V);
    w.env.send("activate_tables (v1, after its hour)", &[i], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.active_tables_version, TABLES_V);
    // v2 was staged before v1 activated: it now waits the timelock from its staging
    let i = w.ix().activate_tables(TABLES_V + 1);
    w.env.send("activate_tables (v2, staged before the first activation)", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    // v3 staged now: the timelock ETA
    w.env.set_time(w.env.now() + 60);
    let mut p3 = suite_tables();
    p3.margin_bps = 3_200;
    w.stage_tables_and_update(TABLES_V + 2, &p3).expect_ok();
    let t3: airbag_rungs::Tables = w.read(&Keys::tables(TABLES_V + 2));
    assert_eq!(t3.activates_at, t3.staged_at + cfg.params.timelock_s, "a later version: the timelock");
    let i = w.ix().activate_tables(TABLES_V + 2);
    w.env.send("activate_tables (v3, early)", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    w.env.set_time(t2.staged_at + cfg.params.timelock_s - 1);
    let i = w.ix().activate_tables(TABLES_V + 1);
    w.env.send("activate_tables (v2, 1 s early)", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    w.env.set_time(t2.staged_at + cfg.params.timelock_s);
    let i = w.ix().activate_tables(TABLES_V + 1);
    w.env.send("activate_tables (v2, after the timelock)", &[i], &c, &[]).expect_ok();
    w.env.set_time(t3.activates_at);
    let i = w.ix().activate_tables(TABLES_V + 2);
    w.env.send("activate_tables (v3, at its ETA)", &[i], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.active_tables_version, TABLES_V + 2);
    report::write(&w.env, "tables_v2_first_activation");
}

/// V2.15 on the VM: an up rung whose premium smile puts it at v̂·s² ≥ k (suite s = 1, σ̂
/// about 50 %, 300 d, k 0.3: D* about 30 %, inside the sales band) is not seeded and not
/// sold (`SmileNotMonotone`); the same rung seeded at k 0.8 sells at the seed print and still
/// re-anchors toward an anchor inside the regime.
#[test]
fn up_smile_regime_is_refused() {
    let mut w = boot_sampled(suite_tables());
    let now = w.env.now();
    let end = now + 300 * 86_400;
    let spot0 = 6_290_000_000_000i64;
    let vol: airbag_rungs::VolState = w.read(&Keys::vol(BTC));
    let sigma = pricing::sigma_eff(vol.var_bits, 10_000).unwrap().to_num::<f64>();
    let vhat = sigma * ((end - now) as f64 / 31_536_000.0).sqrt();
    let round = |b: f64| (b as i64) / 100_000_000 * 100_000_000;
    let in_band = |d: f64| (0.01..=0.35).contains(&d);
    // 1. seed refused (the create rolls back with it)
    let near = round(spot0 as f64 * (0.3 * vhat).exp());
    let r1 = RungKeys::new(BTC, UP, near, end, market_id("up/refused"));
    let g = w.gate(&r1, spot0, now);
    assert!(g.up_refused && in_band(g.dstar.to_num::<f64>()), "k 0.3 at 300 d: refused, D* {} in band", g.dstar);
    let seed_bps = (g.dstar_anchor.to_num::<f64>() * 1e4).round() as u16;
    w.create_and_seed_at(&r1, seed_bps, 20_000 * USD, "create_rung + seed_rung (up, v̂·s² ≥ k: refused)", spot0)
        .expect(vault_err(airbag_vault::errors::VaultError::SmileNotMonotone));
    assert!(!w.env.exists(&r1.rung), "the create rolled back with the seed");
    // 2. a rung seeded outside the regime (k 0.8)
    let far = round(spot0 as f64 * (0.8 * vhat).exp());
    let r = RungKeys::new(BTC, UP, far, end, market_id("up/live"));
    let g0 = w.gate(&r, spot0, now);
    assert!(!g0.up_refused && in_band(g0.dstar.to_num::<f64>()));
    let seed_bps = (g0.dstar_anchor.to_num::<f64>() * 1e4).round() as u16;
    w.create_and_seed_at(&r, seed_bps, 20_000 * USD, "create_rung + seed_rung (up, k 0.8)", spot0).expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("up/live", &rung_alt_addresses(&w, &r));
    let buyer = w.buyer("up regime", 10_000 * USD);
    let mut l = w.ledger_from_chain();
    // a print at k 0.3 from this barrier: refused before any band check
    let spot_near = (far as f64 / (0.3 * vhat).exp()) as i64;
    let g1 = w.gate(&r, spot_near, w.env.now());
    assert!(g1.up_refused && in_band(g1.dstar.to_num::<f64>()));
    let pu = w.buy_print(&r, spot_near, "up/regime/print");
    w.buy_with_print(&mut l, &r, &buyer, 100 * USD, false, Some(&alt), "buy_claim (up, v̂·s² ≥ k: refused)", &pu, spot_near, &[], &[])
        .expect(claims_err(airbag_claims::errors::ClaimsError::SmileNotMonotone));
    // the seed-side print still sells
    let spot = w.spot_matching_pool(&r, w.env.now());
    assert!(!w.gate(&r, spot, w.env.now()).up_refused);
    let pu = w.buy_print(&r, spot, "up/ok/print");
    w.buy_with_print(&mut l, &r, &buyer, 100 * USD, false, Some(&alt), "buy_claim (up, k 0.8: sold)", &pu, spot, &[], &[]).expect_ok();
    // 3. a re-anchor toward the anchor of a print inside the regime still runs
    w.env.set_time(w.env.now() + 600);
    let kpr = w.actors.keeper.insecure_clone();
    let i = w.ix().claim_residuals(&r);
    w.env.send("claim_residuals (keeper)", &[i], &kpr, &[]).expect_ok();
    let (vy, vn) = (w.env.token_balance(&r.vault_yes), w.env.token_balance(&r.vault_no));
    let now = w.env.now();
    let mut m = w.market(&r);
    airbag_math::pm_amm::accrue(&mut m, now).unwrap();
    let z0 = pricing::pool_z(&m).unwrap();
    let za = pricing::anchor_z(w.gate(&r, spot_near, now).dstar_anchor).unwrap();
    assert!(za > z0, "the regime's anchor is above the pool (closer to the barrier)");
    assert!(vn > 0, "inventory to re-anchor with (YES {vy}, NO {vn})");
    // the largest power-of-two share of the NO inventory that stays on the pool's side
    let step = |amount: u64| {
        let mut m2 = m.clone();
        let s = airbag_math::pm_amm::swap(&mut m2, now, airbag_math::pm_amm::Direction::NoToYes, amount, 0, Some(&w.guards(&r))).unwrap();
        (s, pricing::pool_z(&m2).unwrap())
    };
    let mut amount = vn;
    while amount > 1 && step(amount).1 > za {
        amount /= 2;
    }
    let (s, z1) = step(amount);
    assert!(z1 > z0 && z1 <= za, "a partial step toward the anchor: {z0} -> {z1} (anchor {za})");
    let pu = w.env.inject_print("up/reanchor", Print::new(FEED_BTC, spot_near, now - 1));
    let i = w.ix().reanchor(&r, TABLES_V, &pu, &REC_PRO, 5, amount, s.output);
    w.env.send("reanchor NoToYes toward an anchor inside the refused regime (runs)", &[pm_accrue(&r), i], &kpr, &[]).expect_ok();
    report::write(&w.env, "tables_v2_up_refusal");
}

/// V2.12 on the VM: the anchor grid (s 0.9) below the premium smile (s 1.1) for BTC other
/// down. `seed_rung` band-checks the seed against the anchor D*, the pool band of `buy_claim`
/// is centred on it, and the claim is charged at the premium D* (the larger smile).
#[test]
fn anchor_and_premium_smiles_differ() {
    let mut t = suite_tables();
    for h in t.smile_e4[BTC as usize][CLASS_OTHER as usize][DOWN as usize].iter_mut() {
        *h = [11_000; NK];
    }
    for h in t.anchor_smile_e4[BTC as usize][CLASS_OTHER as usize][DOWN as usize].iter_mut() {
        *h = [9_000; NK];
    }
    let mut w = boot_sampled(t);
    let now = w.env.now();
    let end = P_BTC + 10 * 86_400 + 3_600; // a Monday-free end, class other
    let r = RungKeys::new(BTC, DOWN, B, end, market_id("anchor/premium"));
    let g = w.gate(&r, 6_290_000_000_000, now);
    assert_eq!((g.smile_e4, g.s_anchor_e4), (11_000, 9_000));
    assert!(g.dstar_anchor < g.dstar, "a down rung below 50 %: the larger smile prices higher");
    // a seed at the premium D* is outside the anchor band (Δz > max Δz) …
    let at_premium = (g.dstar.to_num::<f64>() * 1e4).round() as u16;
    let dz = (pricing::anchor_z(g.dstar).unwrap() - pricing::anchor_z(g.dstar_anchor).unwrap()).to_num::<f64>();
    assert!(dz > g.max_dz.to_num::<f64>(), "Δz {dz}");
    w.create_and_seed_at(&r, at_premium, 20_000 * USD, "create_rung + seed_rung (at the premium D*: refused)", 6_290_000_000_000)
        .expect(vault_err(airbag_vault::errors::VaultError::SeedOutOfBand));
    // … and the seed at the anchor D* passes
    let at_anchor = (g.dstar_anchor.to_num::<f64>() * 1e4).round() as u16;
    w.create_and_seed_at(&r, at_anchor, 20_000 * USD, "create_rung + seed_rung (at the anchor D*)", 6_290_000_000_000).expect_ok();
    w.init_escrow(&r).expect_ok();
    let alt = w.env.create_alt("anchor/premium", &rung_alt_addresses(&w, &r));
    let buyer = w.buyer("anchor premium", 10_000 * USD);
    let mut l = w.ledger_from_chain();
    let spot = w.spot_matching_pool(&r, w.env.now());
    let cover = 100 * USD;
    let mine = premium_with(&w, &r, spot, cover, 12_500, 11_000);
    let at_anchor_smile = premium_with(&w, &r, spot, cover, 12_500, 9_000);
    let pu = w.buy_print(&r, spot, "anchor/premium/print");
    // buy_with_print asserts the claim's D* is the replica's premium D*
    w.buy_with_print(&mut l, &r, &buyer, cover, false, Some(&alt), "buy_claim (premium smile 1.1, anchor 0.9)", &pu, spot, &[], &[]).expect_ok();
    let c: Claim = w.read(&r.claim(&buyer.pubkey(), l.claims.last().unwrap().nonce));
    assert_eq!(c.premium, mine, "charged at the premium smile");
    assert!(c.premium > at_anchor_smile, "not at the anchor smile");
    report::write(&w.env, "tables_v2_anchor");
}

/// The premium V2.19 S1 charged: the one entry with the larger floor loading by D* bits ×
/// m_e4 (a tie keeps the frozen class), its m and D* alone.
fn premium_v219(w: &World, r: &RungKeys, spot: i64, cover: u64, g: &Gate, alt: (u16, u16)) -> u64 {
    let (f, a) = (g.entry.dstar_frozen.to_bits() * g.frozen.0 as i128, g.entry.dstar_alt.unwrap().to_bits() * alt.0 as i128);
    let (m, s) = if a > f { alt } else { g.frozen };
    premium_with(w, r, spot, cover, m, s)
}

#[test]
fn s1_premium_is_the_dearer_of_both_entries() {
    // the review's F1 state: to-Monday cells m 1.0, s 1.1 (the larger floor, the smaller m);
    // other cells: the suite's m 1.25, s 1.0
    let (tm_m, tm_s) = (10_000u16, 11_000u16);
    let mut t = suite_tables();
    for a in t.path_mult_e4.iter_mut() {
        for d in a[CLASS_TO_MONDAY as usize].iter_mut() {
            for h in d.iter_mut() {
                *h = [tm_m; NK];
            }
        }
    }
    for a in t.smile_e4.iter_mut() {
        for d in a[CLASS_TO_MONDAY as usize].iter_mut() {
            for h in d.iter_mut() {
                *h = [tm_s; NK];
            }
        }
    }
    // boot 1.5 d + 2 h later than boot_sampled: the rung ending Monday 2026-11-30 00:00 is
    // created (and bought) 8.5 d before its end
    let delta = 129_600 + 7_200;
    let mut w = World::boot_with_tables(P_BTC - 4 * 86_400 - 3_600 + delta, t);
    let g1 = P_BTC - 7_200 + delta;
    w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.vol_sample(BTC, FEED_BTC, 6_291_000_000_000, g1 + 60, "vol_sample (sample)").expect_ok();
    w.env.set_time(g1 + 62);
    let end = MONDAY + 7 * 86_400;
    let now = w.env.now();
    let bm = w.read::<airbag_rungs::Tables>(&Keys::tables(TABLES_V)).params.bucket_margin_bps;
    assert!(end - now > airbag_rungs::CLASS_WINDOW_MAX_S, "tau {} s: over 8 d", end - now);
    assert_eq!(airbag_rungs::logic::rung_class(end, now), CLASS_OTHER);
    assert_eq!(airbag_rungs::logic::premium_alt_class(CLASS_OTHER, end, end - now, bm), Some(CLASS_TO_MONDAY), "inside W'");
    let r = RungKeys::new(BTC, DOWN, B, end, market_id("s1/monday"));
    // the control: Monday 01:00, the same window, no S1 (one entry)
    let ctl = RungKeys::new(BTC, DOWN, B, end + 3_600, market_id("s1/control"));
    assert_eq!(airbag_rungs::logic::premium_alt_class(CLASS_OTHER, end + 3_600, end - now, bm), None);
    for (x, label) in [(&r, "S1 rung (Monday 00:00, other, 8.5 d)"), (&ctl, "control rung (Monday 01:00)")] {
        w.create_and_seed(x, 800, 20_000 * USD, &format!("create_rung + seed_rung ({label})")).expect_ok();
        w.init_escrow(x).expect_ok();
    }
    let alt_r = w.env.create_alt("s1", &rung_alt_addresses(&w, &r));
    let alt_c = w.env.create_alt("s1-control", &rung_alt_addresses(&w, &ctl));
    let mut l = w.ledger_from_chain();
    let own_cu = |rep: &TxReport| rep.frames.iter().find(|f| f.depth == 1 && f.ix.contains("BuyClaim")).map_or(0, |f| f.self_cu);
    // the print at the pool's own anchor, then 0.09 z below the pool (inside max_dz 0.10): p̄ above both D*s
    for (cover, dz) in [(100 * USD, 0.0f64), (100 * USD, 0.09), (60 * USD, 0.09)] {
        let label = format!("S1 buy cover {} dz {dz}", cover / USD);
        let buyer = w.buyer(&label, 50_000 * USD);
        w.ledger_adopt(&mut l);
        let now = w.env.now();
        let zp = pricing::pool_z(&w.market(&r)).unwrap();
        let spot = if dz == 0.0 { w.spot_matching_pool(&r, now) } else { w.spot_for_z(&r, now, zp - airbag_math::I80F48::from_num(dz)) };
        let g = w.gate(&r, spot, now);
        assert!(g.entry.dstar_alt.is_some(), "{label}: S1 considers the to-Monday entry");
        assert_eq!(g.frozen, (12_500, 10_000));
        let pre = premium_with(&w, &r, spot, cover, 12_500, 10_000);
        let tm = premium_with(&w, &r, spot, cover, tm_m, tm_s);
        let v219 = premium_v219(&w, &r, spot, cover, &g, (tm_m, tm_s));
        let pu = w.buy_print(&r, spot, &format!("s1/{label}/print"));
        // buy_with_print asserts the claim (premium, loading, D*, m) == the replica's quote
        let rep = w.buy_with_print(&mut l, &r, &buyer, cover, false, Some(&alt_r), &format!("buy_claim ({label})"), &pu, spot, &[], &[]);
        rep.expect_ok();
        let c: Claim = w.read(&r.claim(&buyer.pubkey(), l.claims.last().unwrap().nonce));
        println!(
            "{label}: m {} (alt_m {}, alt_floor {}) D*_f {:.5} D*_a {:.5} floor {:.5} | premium {} | pre-S1 {} (premium {:+.2} %) | V2.19 S1 {} (premium {:+.2} %) | to-Monday {} | buy_claim own CU {} tx {}",
            g.m_e4,
            g.entry.alt_m,
            g.entry.alt_floor,
            g.entry.dstar_frozen.to_num::<f64>(),
            g.entry.dstar_alt.unwrap().to_num::<f64>(),
            g.dstar.to_num::<f64>(),
            c.premium,
            pre,
            (c.premium as f64 / pre as f64 - 1.0) * 100.0,
            v219,
            (c.premium as f64 / v219 as f64 - 1.0) * 100.0,
            tm,
            own_cu(&rep),
            rep.tx_cu
        );
        assert!(g.entry.alt_floor && !g.entry.alt_m && g.m_e4 == 12_500, "{label}: the to-Monday floor with the frozen m");
        assert!(c.premium >= pre && c.premium >= v219 && c.premium >= tm, "{label}: never below the pre-S1, V2.19 S1 or to-Monday premium");
        assert!(c.premium <= pre.max(tm) + 1, "{label}: the dearer of the two entries' premiums");
        if dz > 0.0 {
            assert!(v219 < pre, "{label}: the F1 state (V2.19 S1 charged {v219} < pre-S1 {pre})");
        }
        // the control rung at the same cover and its own pool's anchor
        if dz == 0.0 {
            let b = w.buyer(&format!("control cover {}", cover / USD), 50_000 * USD);
            w.ledger_adopt(&mut l);
            let spot_c = w.spot_matching_pool(&ctl, now);
            let gc = w.gate(&ctl, spot_c, now);
            assert!(gc.entry.dstar_alt.is_none() && gc.m_e4 == 12_500);
            let pu = w.buy_print(&ctl, spot_c, "s1/control/print");
            let rc = w.buy_with_print(&mut l, &ctl, &b, cover, false, Some(&alt_c), "buy_claim (control rung, no S1)", &pu, spot_c, &[], &[]);
            rc.expect_ok();
            println!("control: buy_claim own CU {} tx {} | S1 delta own {:+} tx {:+}", own_cu(&rc), rc.tx_cu, own_cu(&rep) as i64 - own_cu(&rc) as i64, rep.tx_cu as i64 - rc.tx_cu as i64);
        }
    }
    w.check_books(&l, &[&r, &ctl], "s1");
    report::write(&w.env, "tables_v2_s1");
}
