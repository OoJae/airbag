//! The Phoenix layer against Phoenix's own localnet exchange, running on the
//! dumped mainnet Phoenix, Ember, Hawkeye and Flight ELFs in the same VM as
//! our feature build (`tests/litesvm/scripts/build_feature_sbf.sh`). The
//! exchange is exported by `spikes/phoenix/harness/tests/export_localnet.rs`
//! (see `src/phoenix.rs` for why it is an export). Skipped with a notice when
//! either is missing. Never a deploy build.
//!
//! - **Open + Airbag in one transaction**: a user-signed Flight
//!   `proxy_instruction(place_market_order)` that opens an isolated BTC long,
//!   then our attached `buy_claim`, whose Hawkeye CPI reads the position the
//!   order just opened; one v0 transaction with an address lookup table.

use airbag_guard::onchain::GuardCode;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::*;
use airbag_litesvm::phoenix::*;
use airbag_litesvm::pyth::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ready() -> bool {
    let ok = repo_dir().join("tests/litesvm/sbf-features/airbag_claims.so").exists();
    if !ok {
        println!("SKIP: no feature build in tests/litesvm/sbf-features (run tests/litesvm/scripts/build_feature_sbf.sh)");
    }
    ok && localnet_present()
}

/// BTC at the exchange's oracle price (100,000), Pyth prints injected at it.
const SPOT_E8: i64 = 10_000_000_000_000;

struct Fx {
    w: World,
    p: Localnet,
}

/// Our deployment (feature build) booted next to the exchange, BTC's Phoenix
/// asset id set to the exchange's (0 in the fixture; 1 on mainnet), and the
/// vol sampler started at 100,000.
fn boot() -> Fx {
    let mut env = Env::with_options(Build::Features, true);
    let p = env.load_phoenix_localnet();
    let id = p.btc_asset_id();
    let start = env.now() + 3_600;
    let mut w = World::boot_with_config(env, start, |c| c.assets[BTC as usize].phoenix_asset_id = id);
    let g = w.env.now() / 60 * 60 + 60;
    w.env.set_time(g - 1);
    w.vol_sample(BTC, FEED_BTC, SPOT_E8, g, "vol_sample (start)").expect_ok();
    w.env.set_time(g + 62);
    Fx { w, p }
}

/// A BTC Down rung `barrier_e8`, one day, seeded at the gate's D*.
fn rung(w: &mut World, barrier_e8: i64, label: &str) -> RungKeys {
    let now = w.env.now();
    let r = RungKeys::new(BTC, DOWN, barrier_e8, now + 86_400, market_id(label));
    let d = w.gate(&r, SPOT_E8, now).dstar.to_num::<f64>();
    println!("{label}: D* at 100,000 = {d:.4}");
    w.create_and_seed(&r, (d * 1e4).round() as u16, 10_000 * USD, "create_rung + seed_rung").expect_ok();
    w.init_escrow(&r).expect_ok();
    r
}

/// Every non-signer key of the Flight order and the attached buy, for one ALT.
fn open_airbag_alt(w: &mut World, p: &Localnet, r: &RungKeys, order: &Instruction, trader: &Address) -> solana_message::AddressLookupTableAccount {
    let mut keys = rung_alt_addresses(w, r);
    for m in order.accounts.iter().chain(p.hawkeye_accounts(trader).iter()) {
        if !m.is_signer && !keys.contains(&m.pubkey) {
            keys.push(m.pubkey);
        }
    }
    for k in [FLIGHT, PHOENIX, HAWKEYE] {
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
    w.env.create_alt(&format!("open-airbag/{}", r.rung), &keys)
}

/// `buy_claim(attached)` for `buyer` on `trader`, with the gate's print and quote.
fn attached_buy(w: &mut World, p: &Localnet, r: &RungKeys, buyer: &Keypair, trader: &Address, cover: u64, label: &str) -> (Instruction, u64) {
    let now = w.env.now();
    let spot = w.spot_matching_pool(r, now);
    let pu = w.buy_print(r, spot, label);
    let (_, q) = w.quote(r, spot, cover);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 0, attached: true };
    let mut i = w.ix().buy_claim(r, TABLES_V, &buyer.pubkey(), args, &pu, &REC_PRO);
    i.accounts.extend(p.hawkeye_accounts(trader));
    (i, nonce)
}

fn frame_cu(rep: &TxReport, program: &Address, depth: usize) -> u64 {
    rep.frames.iter().filter(|f| f.program == program.to_string() && f.depth == depth).map(|f| f.cu).sum()
}

/// One Open + Airbag transaction for fixture taker `name`: its recorded Flight
/// order on its isolated BTC account, then `buy_claim(attached)` on that account.
fn open_airbag(w: &mut World, p: &Localnet, r: &RungKeys, name: &str, cover: u64, label: &str) -> (TxReport, Address, u64) {
    let user = p.actor(name);
    let trader = p.isolated(name);
    let order = p.flight_order(name);
    let alt = open_airbag_alt(w, p, r, &order, &trader);
    let (buy, nonce) = attached_buy(w, p, r, &user, &trader, cover, label);
    let rep = w.env.send_v0(label, &[order, buy], &user, &[], std::slice::from_ref(&alt));
    (rep, trader, nonce)
}

fn print_open_airbag(rep: &TxReport) {
    println!(
        "{}: tx {} CU (Flight {}, buy_claim {}, Hawkeye CPI {}, pm-AMM swap {}), {} B, {} keys ({} static + {} ALT)",
        rep.label,
        rep.tx_cu,
        frame_cu(rep, &FLIGHT, 1),
        frame_cu(rep, &CLAIMS_ID, 1),
        frame_cu(rep, &HAWKEYE, 2),
        frame_cu(rep, &PM_AMM, 2),
        rep.size,
        rep.total_keys(),
        rep.static_keys,
        rep.alt_keys
    );
}

/// A buyer wallet from the fixture, with USDC for the premium (tracked for conservation).
fn fund_taker(w: &mut World, p: &Localnet, name: &str) -> Keypair {
    let user = p.actor(name);
    let a = w.env.give_usdc(&user.pubkey(), 1_000 * USD);
    w.usdc_supply0 = w.env.mint_supply(&USDC);
    w.track(&format!("fixture {name}"), a);
    user
}

#[test]
fn open_and_airbag_in_one_transaction() {
    if !ready() {
        return;
    }
    let Fx { mut w, p } = boot();
    // taker0's isolated BTC account will hold 0.05 BTC: liquidation 95,846, mark 100,000
    // (the harness's check run); the barrier sits between them
    let r = rung(&mut w, 9_700_000_000_000, "phoenix/open-airbag");
    let user = fund_taker(&mut w, &p, "taker0");
    fund_taker(&mut w, &p, "taker1");
    let trader = p.isolated("taker0");
    p.refresh_marks(&mut w.env);

    // before the order the isolated account is flat: an attached buy alone is refused
    let order = p.flight_order("taker0");
    let alt = open_airbag_alt(&mut w, &p, &r, &order, &trader);
    let (i, _) = attached_buy(&mut w, &p, &r, &user, &trader, 100 * USD, "attached buy before the order");
    w.env
        .send_v0("buy_claim attached on a flat isolated account (refused)", &[i], &user, &[], std::slice::from_ref(&alt))
        .expect(guard_err(GuardCode::HawkeyeBadReturn));

    // 1. same clock second as the seed: no pending pm-AMM accrual
    let collateral0 = Localnet::collateral(&w.env, &trader);
    let (rep, trader, nonce) = open_airbag(&mut w, &p, &r, "taker0", 100 * USD, "Open + Airbag (Flight order 0.05 BTC + attached buy_claim), no pending accrual");
    rep.expect_ok();
    print_open_airbag(&rep);
    let c: airbag_claims::state::Claim = w.read(&r.claim(&user.pubkey(), nonce));
    assert_eq!(c.phoenix_trader, trader);
    assert_eq!(c.phoenix_subaccount, 1, "the isolated subaccount");
    assert_eq!(c.liq_price_e8, 9_584_600_000_000, "Hawkeye read the position the order opened (liquidation 95,846)");
    assert!(Localnet::collateral(&w.env, &trader) < collateral0, "taker and builder fees left the isolated account");
    assert!(rep.frames.iter().any(|f| f.program == HAWKEYE.to_string() && f.depth == 2));
    assert!(rep.tx_cu < 1_400_000);

    // 2. one second later: this buy pays the pm-AMM accrual (the worst case)
    w.env.set_time(w.env.now() + 1);
    let (rep, _, _) = open_airbag(&mut w, &p, &r, "taker1", 100 * USD, "Open + Airbag (Flight order 0.03 BTC + attached buy_claim), pending accrual");
    rep.expect_ok();
    print_open_airbag(&rep);
    assert!(rep.tx_cu < 1_400_000);
    w.check_usdc();
    report::write(&w.env, "phoenix_open_airbag");
}
