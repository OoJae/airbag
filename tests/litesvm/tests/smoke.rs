//! Smallest end-to-end path: boot, sample, create + seed, escrow, one buy.

use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::rung_alt_addresses;
use airbag_litesvm::pyth::*;
use airbag_litesvm::world::*;
use solana_signer::Signer;

#[test]
fn boot_create_seed_and_buy() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    w.env.verbose = true;
    let g1 = P_BTC - 7_200;
    w.vol_sample(BTC, FEED_BTC, 6_280_000_000_000, g1, "vol_sample (start)").expect_ok();
    w.vol_sample(BTC, FEED_BTC, 6_281_000_000_000, g1 + 60, "vol_sample (sample)").expect_ok();
    let now = g1 + 62;
    w.env.set_time(now);
    let r = RungKeys::new(BTC, DOWN, 6_200_000_000_000, P_BTC + 1_800, market_id("smoke"));
    let spot = 6_290_000_000_000;
    let d = w.gate(&r, spot, now).dstar;
    let seed_bps = (d.to_num::<f64>() * 10_000.0).round() as u16;
    println!("D* at spot {spot}: {d} -> seed {seed_bps} bps");
    w.create_and_seed(&r, seed_bps, 20_000 * USD, "create_rung + seed_rung").expect_ok();
    w.init_escrow(&r).expect_ok();
    let b = w.buyer("smoke", 10_000 * USD);
    let spot = w.spot_matching_pool(&r, now);
    let pu = w.buy_print(&r, spot, "smoke-buy");
    let (g, q) = w.quote(&r, spot, 100 * USD);
    println!("gate D* {} m {} quote amount_in {} loading {}", g.dstar, g.m_e4, q.amount_in, q.reserve_contribution);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: false };
    let i = w.ix().buy_claim(&r, TABLES_V, &b.pubkey(), args, &pu, &REC_PRO);
    // buy_claim as a legacy transaction is 1,242 B, over the 1,232 B packet
    // limit; clients send it as v0 with the rung's lookup table (docs/CU_TABLE.md §6.3)
    let alt = w.env.create_alt("smoke", &rung_alt_addresses(&w, &r));
    w.env.send_v0("buy_claim", &[i], &b, &[], std::slice::from_ref(&alt)).expect_ok();
    w.check_usdc();
}
