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
//! - **Native Catch**: a proven touch pays a `CatchDeposit` claim straight into
//!   the owner's own isolated Phoenix account (vault → catcher USDC → Ember
//!   wrap → Phoenix `deposit_funds` under the owner's `DEPOSIT_PERMISSION`
//!   grant), inside `prove_touch`; and pays the owner's wallet instead when the
//!   grant is missing, revoked or expired, Phoenix or Ember was redeployed, the
//!   account offered is not the owner's, the claim is not in Catch mode, or no
//!   Catch accounts are given.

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
    attached_buy_mode(w, p, r, buyer, trader, cover, 0, label)
}

/// As [`attached_buy`] with a claim mode (0 Wallet, 2 CatchDeposit).
#[allow(clippy::too_many_arguments)]
fn attached_buy_mode(w: &mut World, p: &Localnet, r: &RungKeys, buyer: &Keypair, trader: &Address, cover: u64, mode: u8, label: &str) -> (Instruction, u64) {
    let now = w.env.now();
    let spot = w.spot_matching_pool(r, now);
    let pu = w.buy_print(r, spot, label);
    let (_, q) = w.quote(r, spot, cover);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode, attached: true };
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
    open_airbag_mode(w, p, r, name, cover, 0, label)
}

fn open_airbag_mode(w: &mut World, p: &Localnet, r: &RungKeys, name: &str, cover: u64, mode: u8, label: &str) -> (TxReport, Address, u64) {
    let user = p.actor(name);
    let trader = p.isolated(name);
    let order = p.flight_order(name);
    let alt = open_airbag_alt(w, p, r, &order, &trader);
    let (buy, nonce) = attached_buy_mode(w, p, r, &user, &trader, cover, mode, label);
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

// ------------------------------------------------------------------ native Catch

const DEPOSIT_PERMISSION: u64 = 1 << 12;

fn catcher() -> Address {
    pda(&[b"catcher"], &CLAIMS_ID)
}

fn permission_pda(authority: &Address, delegate: &Address) -> Address {
    pda(&[b"permission", authority.as_ref(), delegate.as_ref()], &PHOENIX)
}

/// Phoenix `create_permission` (payer and authority = the user), rise
/// `ts/src/core/permissionInstructions.ts` (as in spikes/phoenix/harness/tests/fixture_flows.rs).
fn create_permission_ix(user: &Address, delegate: &Address) -> Instruction {
    use solana_instruction::AccountMeta;
    Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(*user, true),
            AccountMeta::new(permission_pda(user, delegate), false),
            AccountMeta::new_readonly(*user, false),
            AccountMeta::new_readonly(*delegate, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: disc("create_permission").to_vec(),
    }
}

/// Phoenix `set_permission`: bits, `Option<i64>` expiry, `Option<i64>` signer actions.
fn set_permission_ix(user: &Address, delegate: &Address, bits: u64, expires_at: Option<i64>) -> Instruction {
    use solana_instruction::AccountMeta;
    let mut data = disc("set_permission").to_vec();
    data.extend_from_slice(&bits.to_le_bytes());
    match expires_at {
        Some(t) => {
            data.push(1);
            data.extend_from_slice(&t.to_le_bytes());
        }
        None => data.push(0),
    }
    data.push(0);
    Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(permission_pda(user, delegate), false),
            AccountMeta::new_readonly(*user, true),
            AccountMeta::new_readonly(*delegate, false),
        ],
        data,
    }
}

fn grant(w: &mut World, user: &Keypair, bits: u64, expires_at: Option<i64>) -> TxReport {
    let c = catcher();
    let mut ixs = Vec::new();
    if !w.env.exists(&permission_pda(&user.pubkey(), &c)) {
        ixs.push(create_permission_ix(&user.pubkey(), &c));
    }
    ixs.push(set_permission_ix(&user.pubkey(), &c, bits, expires_at));
    let r = w.env.send(&format!("owner grants the catcher PDA permission bits {bits:#x} (Phoenix set_permission)"), &ixs, user, &[]);
    r.expect_ok();
    r
}

/// The exchange's Ember wraps our USDC: the fixture built it on its own fake
/// USDC, so its state's input mint (offset 40) and its vault's mint are
/// rewritten to the suite's USDC, keeping the vault balance. Also creates the
/// catcher PDA's USDC and Phoenix-token accounts (anyone can, once).
fn catch_setup(w: &mut World, p: &Localnet) {
    let fake = p.addr("fake_usdc_mint");
    let state = p.addr("ember_state");
    let mut acc = w.env.svm.get_account(&state).unwrap();
    assert_eq!(&acc.data[40..72], fake.as_ref(), "Ember's input mint at offset 40");
    acc.data[40..72].copy_from_slice(USDC.as_ref());
    w.env.svm.set_account(state, acc).unwrap();
    let vault = p.addr("ember_vault");
    let v = w.env.data(&vault);
    assert_eq!(&v[..32], fake.as_ref());
    let owner = Address::new_from_array(v[32..64].try_into().unwrap());
    let amount = u64::from_le_bytes(v[64..72].try_into().unwrap());
    w.env.put_token_account(&vault, &fake, &owner, 0);
    w.env.put_token_account(&vault, &USDC, &owner, amount);
    w.usdc_supply0 = w.env.mint_supply(&USDC);
    w.track("Ember vault (fixture)", vault);
    let c = catcher();
    let payer = w.actors.cranker.insecure_clone();
    let ixs = [
        create_ata_idempotent_ix(&payer.pubkey(), &c, &USDC),
        create_ata_idempotent_ix(&payer.pubkey(), &c, &p.addr("phoenix_collateral_mint")),
    ];
    w.env.send("create the catcher PDA's USDC and Phoenix-token accounts", &ixs, &payer, &[]).expect_ok();
    w.track("catcher USDC", ata(&c, &USDC));
}

/// The Catch block of `prove_touch` (phoenix_catch.rs): fixed accounts, then the
/// given trader and permission accounts, then Phoenix's index accounts.
fn catch_block(p: &Localnet, traders: &[Address], permissions: &[Address]) -> Vec<solana_instruction::AccountMeta> {
    use solana_instruction::AccountMeta;
    let c = catcher();
    let phx_mint = p.addr("phoenix_collateral_mint");
    let mut v = vec![
        AccountMeta::new_readonly(c, false),
        AccountMeta::new(ata(&c, &USDC), false),
        AccountMeta::new(ata(&c, &phx_mint), false),
        AccountMeta::new_readonly(EMBER, false),
        AccountMeta::new_readonly(program_data_of(&EMBER), false),
        AccountMeta::new_readonly(p.addr("ember_state"), false),
        AccountMeta::new_readonly(USDC, false),
        AccountMeta::new(phx_mint, false),
        AccountMeta::new(p.addr("ember_vault"), false),
        AccountMeta::new_readonly(PHOENIX, false),
        AccountMeta::new_readonly(program_data_of(&PHOENIX), false),
        AccountMeta::new_readonly(LOG_AUTHORITY, false),
        AccountMeta::new(p.addr("global_config"), false),
        AccountMeta::new(p.addr("global_vault"), false),
    ];
    v.extend(traders.iter().map(|t| AccountMeta::new(*t, false)));
    v.extend(permissions.iter().map(|t| AccountMeta::new(*t, false)));
    v.extend(p.addrs("global_trader_index").into_iter().map(|k| AccountMeta::new(k, false)));
    v.extend(p.addrs("active_trader_buffer").into_iter().map(|k| AccountMeta::new(k, false)));
    v
}

struct Touch {
    r: RungKeys,
    print: Address,
    /// (owner, claim) of taker0 (Catch mode) and taker1 (Catch mode)
    claims: Vec<(Keypair, Address, Address)>,
    alt: solana_message::AddressLookupTableAccount,
}

/// Two attached claims bought with Open + Airbag (taker0 and taker1, both in
/// Catch mode), the Catch accounts in place, and a Full print through the
/// barrier 40 s later. No grant yet: each scenario sets its own.
fn touched(w: &mut World, p: &Localnet) -> Touch {
    let r = rung(w, 9_700_000_000_000, "phoenix/catch");
    let t0 = fund_taker(w, p, "taker0");
    let t1 = fund_taker(w, p, "taker1");
    catch_setup(w, p);
    p.refresh_marks(&mut w.env);
    let mut claims = Vec::new();
    for (kp, name) in [(t0, "taker0"), (t1, "taker1")] {
        let (rep, trader, nonce) = open_airbag_mode(w, p, &r, name, 100 * USD, 2, &format!("Open + Airbag in Catch mode ({name})"));
        rep.expect_ok();
        let claim = r.claim(&kp.pubkey(), nonce);
        let c: airbag_claims::state::Claim = w.read(&claim);
        assert_eq!((c.mode, c.phoenix_trader, c.phoenix_subaccount), (2, trader, 1));
        claims.push((kp, claim, trader));
    }
    w.env.set_time(w.env.now() + 40);
    let now = w.env.now();
    let print = w.env.inject_print("catch-touch", Print::new(FEED_BTC, 9_690_000_000_000, now - 1));
    let mut keys = rung_alt_addresses(w, &r);
    for m in catch_block(p, &[p.isolated("taker0"), p.isolated("taker1")], &[permission_pda(&claims[0].0.pubkey(), &catcher()), permission_pda(&claims[1].0.pubkey(), &catcher())]) {
        if !keys.contains(&m.pubkey) {
            keys.push(m.pubkey);
        }
    }
    for (kp, c, _) in &claims {
        keys.extend([*c, ata(&kp.pubkey(), &USDC)]);
    }
    let alt = w.env.create_alt("catch", &keys);
    Touch { r, print, claims, alt }
}

/// `prove_touch` rule (a) for the given claims, with an optional Catch block.
fn prove(w: &mut World, t: &Touch, which: &[usize], block: Option<Vec<solana_instruction::AccountMeta>>, label: &str) -> TxReport {
    let prover = w.actors.prover.insecure_clone();
    let pairs: Vec<(Address, Address)> = which.iter().map(|&i| (t.claims[i].1, ata(&t.claims[i].0.pubkey(), &USDC))).collect();
    let mut i = w.ix().prove_touch(&t.r, TABLES_V, &prover.pubkey(), 0, (&t.print, &REC_PRO), None, None, &pairs);
    if let Some(b) = block {
        i.accounts.extend(b);
    }
    w.env.send_v0(label, &[i], &prover, &[], std::slice::from_ref(&t.alt))
}

/// Where claim `i`'s cover went: (wallet USDC delta, Phoenix collateral delta).
fn deltas(w: &World, t: &Touch, i: usize, before: (u64, i64)) -> (i64, i64) {
    let (kp, _, trader) = &t.claims[i];
    (w.usdc(&ata(&kp.pubkey(), &USDC)) as i64 - before.0 as i64, Localnet::collateral(&w.env, trader) - before.1)
}

fn balances(w: &World, t: &Touch, i: usize) -> (u64, i64) {
    let (kp, _, trader) = &t.claims[i];
    (w.usdc(&ata(&kp.pubkey(), &USDC)), Localnet::collateral(&w.env, trader))
}

fn paid(w: &World, t: &Touch, i: usize) -> bool {
    let c: airbag_claims::state::Claim = w.read(&t.claims[i].1);
    c.status == airbag_guard::claim::ClaimStatus::Paid as u8
}

/// Prove claims `which` and return where each cover went (wallet, Phoenix deltas).
fn run(w: &mut World, t: &Touch, reports: &mut Vec<TxReport>, which: &[usize], block: Option<Vec<solana_instruction::AccountMeta>>, label: &str) -> Vec<(i64, i64)> {
    let before: Vec<(u64, i64)> = which.iter().map(|&i| balances(w, t, i)).collect();
    let reserve0 = w.usdc(&w.k.reserve);
    let rep = prove(w, t, which, block, label);
    rep.expect_ok();
    assert!(which.iter().all(|&i| paid(w, t, i)), "{label}: every claim is Paid");
    assert_eq!(reserve0 - w.usdc(&w.k.reserve), which.len() as u64 * 100 * USD, "{label}: the reserve paid the covers");
    assert_eq!(w.usdc(&ata(&catcher(), &USDC)), 0, "{label}: the catcher holds nothing");
    w.check_usdc();
    let d = which.iter().zip(before).map(|(&i, b)| deltas(w, t, i, b)).collect();
    reports.push(rep);
    d
}

#[test]
fn catch_pays_into_the_owners_phoenix_account_or_falls_back_to_the_wallet() {
    if !ready() {
        return;
    }
    let Fx { mut w, p } = boot();
    let t = touched(&mut w, &p);
    let cover = 100 * USD as i64;
    let (o0, o1) = (t.claims[0].0.insecure_clone(), t.claims[1].0.insecure_clone());
    let (tr0, tr1) = (t.claims[0].2, t.claims[1].2);
    let (perm0, perm1) = (permission_pda(&o0.pubkey(), &catcher()), permission_pda(&o1.pubkey(), &catcher()));
    let mut reports = Vec::new();

    // 1. both owners granted the catcher: each cover lands in the owner's own isolated account
    let mut f = w.fork();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
    grant(&mut f, &o1, DEPOSIT_PERMISSION, None);
    let d = run(&mut f, &t, &mut reports, &[0, 1], Some(catch_block(&p, &[tr0, tr1], &[perm0, perm1])), "prove_touch + Catch: 2 claims paid into the owners' Phoenix accounts");
    assert_eq!(d, vec![(0, cover), (0, cover)], "Phoenix collateral +$100 each, wallets unchanged");
    let ev = events::<airbag_claims::events::ClaimPaid>(reports.last().unwrap());
    assert_eq!(ev.iter().map(|e| (e.owner, e.destination)).collect::<Vec<_>>(), vec![(o0.pubkey(), tr0), (o1.pubkey(), tr1)], "ClaimPaid names the Phoenix account credited");
    let mut f1 = w.fork();
    grant(&mut f1, &o0, DEPOSIT_PERMISSION, None);
    let d = run(&mut f1, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), "prove_touch + Catch: 1 claim paid into the owner's Phoenix account");
    assert_eq!(d, vec![(0, cover)]);

    // 2. no grant: the wallet
    let mut f = w.fork();
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), "prove_touch + Catch block, no grant: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    let ev = events::<airbag_claims::events::ClaimPaid>(reports.last().unwrap());
    assert_eq!(ev[0].destination, ata(&o0.pubkey(), &USDC), "ClaimPaid names the wallet USDC account");
    // 3. grant revoked (bits set to 0)
    let mut f = w.fork();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
    grant(&mut f, &o0, 0, None);
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), "prove_touch + Catch block, grant revoked: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    // 4. grant expired
    let mut f = w.fork();
    let now = f.env.now();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, Some(now + 5));
    f.env.set_time(now + 20);
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), "prove_touch + Catch block, grant expired: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    // 5. a grant for another bit only (1 << 8, escrow requests)
    let mut f = w.fork();
    grant(&mut f, &o0, 1 << 8, None);
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), "prove_touch + Catch block, grant without the deposit bit: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    // 6. Phoenix redeployed, then Ember redeployed (ProgramData slots moved)
    for (prog, what) in [(PHOENIX, "Phoenix"), (EMBER, "Ember")] {
        let mut f = w.fork();
        grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
        f.env.set_program_data(&prog, SLOT0 + 7, None);
        let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm0])), &format!("prove_touch + Catch block, {what} redeployed: wallet payout"));
        assert_eq!(d, vec![(cover, 0)], "{what} redeploy");
    }
    // 7. not the owner's account: taker0's claim offered taker1's account and taker1's grant
    let mut f = w.fork();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
    grant(&mut f, &o1, DEPOSIT_PERMISSION, None);
    let before1 = balances(&f, &t, 1);
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr1], &[perm1])), "prove_touch + Catch block with another trader's account and grant: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    assert_eq!(deltas(&f, &t, 1, before1), (0, 0), "taker1's account untouched");
    //    taker0's own account but only taker1's grant
    let mut f = w.fork();
    grant(&mut f, &o1, DEPOSIT_PERMISSION, None);
    let d = run(&mut f, &t, &mut reports, &[0], Some(catch_block(&p, &[tr0], &[perm1])), "prove_touch + Catch block, owner's account with another owner's grant: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    // 8. no Catch accounts at all: the wallet, as on the deploy build
    let mut f = w.fork();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
    let d = run(&mut f, &t, &mut reports, &[0], None, "prove_touch without the Catch block: wallet payout");
    assert_eq!(d, vec![(cover, 0)]);
    // 9. a malformed block (the catcher's Phoenix-token account swapped for the owner's): refused
    let mut f = w.fork();
    grant(&mut f, &o0, DEPOSIT_PERMISSION, None);
    let mut bad = catch_block(&p, &[tr0], &[perm0]);
    bad[2] = solana_instruction::AccountMeta::new(p.actor_addr("taker0", "phoenix_token_account"), false);
    let rep = prove(&mut f, &t, &[0], Some(bad), "prove_touch with a Catch block whose Phoenix-token account is not the catcher's (refused)");
    rep.expect(claims_err(airbag_claims::errors::ClaimsError::RemainingAccountsMalformed));
    assert!(!paid(&f, &t, 0));
    reports.push(rep);
    //    the Ember vault or Phoenix's vault swapped for another token account: refused
    for (slot, what) in [(8usize, "Ember vault"), (13, "Phoenix vault")] {
        let mut bad = catch_block(&p, &[tr0], &[perm0]);
        bad[slot] = solana_instruction::AccountMeta::new(p.actor_addr("taker1", "phoenix_token_account"), false);
        let rep = prove(&mut f, &t, &[0], Some(bad), &format!("prove_touch with a Catch block whose {what} is another token account (refused)"));
        rep.expect(claims_err(airbag_claims::errors::ClaimsError::RemainingAccountsMalformed));
        assert!(!paid(&f, &t, 0));
        reports.push(rep);
    }

    for r in &reports {
        let px = frame_cu(r, &PHOENIX, 2);
        let em = frame_cu(r, &EMBER, 2);
        println!("{}: tx {} CU, {} B, {} keys ({} static + {} ALT); Ember {em}, Phoenix deposit {px}", r.label, r.tx_cu, r.size, r.total_keys(), r.static_keys, r.alt_keys);
    }
    let mut all = w.env.reports.clone();
    all.extend(reports);
    report::write_reports(&all, "phoenix_catch");
}

/// A Catch-mode claim must be attached (its Phoenix account bound at purchase).
#[test]
fn catch_mode_needs_attached_cover() {
    if !ready() {
        return;
    }
    let Fx { mut w, p } = boot();
    let r = rung(&mut w, 9_700_000_000_000, "phoenix/catch-unattached");
    let user = fund_taker(&mut w, &p, "taker0");
    let now = w.env.now();
    let spot = w.spot_matching_pool(&r, now);
    let pu = w.buy_print(&r, spot, "catch-unattached");
    let (_, q) = w.quote(&r, spot, 100 * USD);
    let nonce = w.next_nonce();
    let args = airbag_claims::BuyArgs { cover: 100 * USD, nonce, amount_in: q.amount_in, max_premium: q.premium.total, mode: 2, attached: false };
    let i = w.ix().buy_claim(&r, TABLES_V, &user.pubkey(), args, &pu, &REC_PRO);
    let alt = w.env.create_alt("catch-unattached", &rung_alt_addresses(&w, &r));
    w.env
        .send_v0("buy_claim in Catch mode without attached cover (refused)", &[i], &user, &[], std::slice::from_ref(&alt))
        .expect(claims_err(airbag_claims::errors::ClaimsError::FeatureDisabled));
}
