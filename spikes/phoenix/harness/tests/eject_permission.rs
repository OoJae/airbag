//! Priority-4 evidence for "Eject" (a reduce-only order on the owner's position,
//! placed on a touch by a program PDA the owner delegated to): what a
//! user-granted Phoenix permission lets a delegate do, on the mainnet Phoenix
//! bytecode in Phoenix's own localnet fixture (as `fixture_flows.rs`).
//!
//! The delegate stands in for an Airbag PDA. The owner (`taker0`) opens a BTC
//! long on its cross account, then grants the delegate a permission and the
//! delegate tries `place_market_order_delegated` (rise `market_order.rs`):
//! reduce-only, risk-increasing, and flipping the position; and
//! `withdraw_funds`. Bits tried: 1 << 13 (`POSITION_AUTHORITY_PERMISSION` in the
//! Rise TS SDK, used by TWAP), 1 << 12 (deposit only), and 1 << 13 with
//! `allowed_signer_actions = 1`. Results: results/eject_permission.json.
//!
//! And for a Phoenix-mark trigger: who sets the mark Hawkeye reports. The
//! fixture's price-oracle key moves BTC's oracle price (mark and spot) while the
//! book stays at 99,500 / 100,500, and Hawkeye's `view_margin_for_asset` mark
//! for a trader with a position is read before and after
//! (results/mark_authority.json).

use std::path::Path;

use phoenix_rise_ix::accounts::TraderHeader;
use phoenix_rise_ix::market_order::{
    create_place_market_order_delegated_ix, create_place_market_order_ix, MarketOrderDelegatedParams, MarketOrderParams,
};
use phoenix_rise_ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_ix::withdraw_funds::{create_withdraw_funds_ix, WithdrawFundsParams};
use phoenix_rise_litesvm_test::{
    default_sdk_localnet_fixture, parse_pubkey, FixtureOraclePriceUpdate, SdkLocalnetContext, SdkLocalnetProgramPaths,
};
use serde_json::{json, Map, Value};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

const PHOENIX: Pubkey = solana_pubkey::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const LOG_AUTHORITY: Pubkey = solana_pubkey::pubkey!("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
const SYSTEM: Pubkey = solana_pubkey::pubkey!("11111111111111111111111111111111");
const DEPOSIT_PERMISSION: u64 = 1 << 12;
const POSITION_AUTHORITY_PERMISSION: u64 = 1 << 13;

fn pk(s: &str) -> Pubkey {
    parse_pubkey(s).unwrap()
}

fn disc(name: &str) -> [u8; 8] {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

fn context() -> SdkLocalnetContext {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/programs");
    let paths = SdkLocalnetProgramPaths {
        phoenix_eternal: dir.join("phoenix.so"),
        ember: dir.join("ember.so"),
        hawkeye: Some(dir.join("hawkeye.so")),
        flight: Some(dir.join("flight.so")),
        flicker: None,
    };
    let mut c = SdkLocalnetContext::new(default_sdk_localnet_fixture().unwrap(), paths);
    c.execute_setup();
    c.svm.warp_to_slot(351);
    for t in ["oracleSetPrices", "splineUpdatePrices", "orderbookPlaceLevels"] {
        c.send_fixture_transaction(t);
    }
    c
}

fn permission_pda(authority: &Pubkey, delegate: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"permission", authority.as_ref(), delegate.as_ref()], &PHOENIX).0
}

fn grant_ixs(user: &Pubkey, delegate: &Pubkey, bits: u64, actions: Option<i64>) -> Vec<Instruction> {
    let perm = permission_pda(user, delegate);
    let create = Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(*user, true),
            AccountMeta::new(perm, false),
            AccountMeta::new_readonly(*user, false),
            AccountMeta::new_readonly(*delegate, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: disc("create_permission").to_vec(),
    };
    let mut data = disc("set_permission").to_vec();
    data.extend_from_slice(&bits.to_le_bytes());
    data.push(0);
    match actions {
        Some(n) => {
            data.push(1);
            data.extend_from_slice(&n.to_le_bytes());
        }
        None => data.push(0),
    }
    let set = Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(perm, false),
            AccountMeta::new_readonly(*user, true),
            AccountMeta::new_readonly(*delegate, false),
        ],
        data,
    };
    vec![create, set]
}

fn gti(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.global_trader_index.iter().map(|s| pk(s)).collect()
}
fn atb(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.active_trader_buffer.iter().map(|s| pk(s)).collect()
}

fn order_params(c: &SdkLocalnetContext, owner: &Pubkey, trader_account: &Pubkey, side: Side, lots: u64, flags: OrderFlags) -> MarketOrderParams {
    let market = c.market("BTC");
    let mut b = MarketOrderParams::builder()
        .trader(*owner)
        .trader_account(*trader_account)
        .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
        .orderbook(pk(&market.orderbook))
        .spline_collection(pk(&market.spline))
        .global_trader_index(gti(c))
        .active_trader_buffer(atb(c))
        .side(side)
        .num_base_lots(lots)
        .min_base_lots_to_fill(1)
        .self_trade_behavior(SelfTradeBehavior::CancelProvide)
        .client_order_id(9)
        .order_flags(flags)
        .symbol("BTC");
    b = match side {
        // limits at the outer fixture levels (asks 100,500 / 101,000; bids 99,500 / 99,000)
        Side::Bid => {
            let ticks = market.price_usd_to_ticks(101_000.0, 6) + 1;
            b.num_quote_lots(ticks * market.tick_size_in_quote_lots_per_base_lot * lots)
        }
        Side::Ask => b.price_in_ticks(market.price_usd_to_ticks(99_000.0, 6) - 1),
    };
    b.build().unwrap()
}

fn base_lots(c: &SdkLocalnetContext, trader_account: &Pubkey) -> i64 {
    // the position entry follows the 224-byte header and the 16-byte map header
    // (NOTES.md §4.1); 40-byte entries, base lots as i64 at offset 8 of the entry
    let d = c.account_data(trader_account);
    let len = u64::from_le_bytes(d[224..232].try_into().unwrap());
    if len == 0 {
        return 0;
    }
    i64::from_le_bytes(d[240 + 8..240 + 16].try_into().unwrap())
}

fn collateral(c: &SdkLocalnetContext, trader_account: &Pubkey) -> i64 {
    TraderHeader::try_read_from_account_bytes(&c.account_data(trader_account)).unwrap().trader_state.quote_lot_collateral.as_inner()
}

fn try_send(c: &mut SdkLocalnetContext, ixs: Vec<Instruction>, seed: &str) -> Result<u64, String> {
    match c.try_send_instructions_with_metadata(ixs, seed) {
        Ok(m) => Ok(m.compute_units_consumed),
        Err(f) => {
            let why = f.meta.logs.iter().rev().find(|l| l.contains("Error") || l.contains("error") || l.contains("failed") || l.contains("not")).cloned().unwrap_or_default();
            Err(format!("{:?} | {why}", f.err))
        }
    }
}

#[test]
fn what_a_delegated_permission_lets_a_program_do_with_a_position() {
    let mut out = Map::new();
    for (label, bits, actions) in [
        ("bit13_position_authority", POSITION_AUTHORITY_PERMISSION, None),
        ("bit12_deposit_only", DEPOSIT_PERMISSION, None),
        ("bit13_one_action", POSITION_AUTHORITY_PERMISSION, Some(1i64)),
    ] {
        let mut c = context();
        let owner_actor = c.actor("taker0");
        let owner = pk(&owner_actor.pubkey);
        let account = pk(&owner_actor.trader_account);
        let delegate = c.add_signer("airbag-ejector", 1_000_000_000);
        let perm = permission_pda(&owner, &delegate);
        // the owner opens a 0.01 BTC long
        let open = create_place_market_order_ix(order_params(&c, &owner, &account, Side::Bid, 100, OrderFlags::None)).unwrap();
        try_send(&mut c, vec![open.into()], &owner_actor.seed).expect("owner opens a long");
        assert_eq!(base_lots(&c, &account), 100, "the position decoder reads the owner's long");
        try_send(&mut c, grant_ixs(&owner, &delegate, bits, actions), &owner_actor.seed).expect("owner grants");
        let delegated = |c: &SdkLocalnetContext, side: Side, lots: u64, flags: OrderFlags| -> Instruction {
            create_place_market_order_delegated_ix(
                MarketOrderDelegatedParams::builder()
                    .market_order(order_params(c, &owner, &account, side, lots, flags))
                    .trader_wallet(delegate)
                    .permission_account(perm)
                    .build()
                    .unwrap(),
            )
            .unwrap()
            .into()
        };
        let mut steps = Vec::new();
        let mut step = |c: &mut SdkLocalnetContext, name: &str, ixs: Vec<Instruction>| {
            let before = base_lots(c, &account);
            let r = try_send(c, ixs, "airbag-ejector");
            let after = base_lots(c, &account);
            steps.push(json!({"step": name, "ok": r.is_ok(), "cu_or_error": match &r { Ok(cu) => json!(cu), Err(e) => json!(e) }, "base_lots_before": before, "base_lots_after": after}));
        };
        // 1. reduce-only sell of half the long (what Eject needs)
        let i = delegated(&c, Side::Ask, 50, OrderFlags::ReduceOnly);
        step(&mut c, "reduce_only_sell_50_of_100", vec![i]);
        // 2. a risk-increasing buy of 50 more (not what Eject needs)
        let i = delegated(&c, Side::Bid, 50, OrderFlags::None);
        step(&mut c, "risk_increasing_buy_50", vec![i]);
        // 3. a sell larger than the position without reduce-only (flips to a short)
        let i = delegated(&c, Side::Ask, 300, OrderFlags::None);
        step(&mut c, "flip_to_short_sell_300", vec![i]);
        // 4. withdraw the owner's collateral to the delegate's own Phoenix-token account
        let delegate_token = pk(&c.actor("taker1").phoenix_token_account);
        let w = create_withdraw_funds_ix(
            WithdrawFundsParams::builder()
                .trader(delegate)
                .trader_account(account)
                .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
                .global_vault(pk(&c.fixture.addresses.global_vault))
                .trader_token_account(delegate_token)
                .global_trader_index(gti(&c))
                .active_trader_buffer(atb(&c))
                .withdraw_queue(pk(&c.fixture.addresses.withdraw_queue))
                .amount(1_000_000)
                .build()
                .unwrap(),
        )
        .unwrap();
        let coll0 = collateral(&c, &account);
        step(&mut c, "withdraw_1_usdc_of_owner_collateral", vec![w.into()]);
        let coll1 = collateral(&c, &account);
        out.insert(
            label.to_string(),
            json!({"permission_bits": bits, "allowed_signer_actions": actions, "steps": steps, "owner_collateral_delta_after_withdraw_try": coll1 - coll0}),
        );
    }
    println!("{}", serde_json::to_string_pretty(&Value::Object(out.clone())).unwrap());
    out.insert(
        "about".into(),
        json!("Phoenix localnet fixture on the dumped mainnet Phoenix ELF (slot 471,017,960). taker0 owns a 0.01 BTC long on its cross account and grants a fresh delegate a permission; the delegate then sends place_market_order_delegated / withdraw_funds. Evidence for docs/PHOENIX_P4.md."),
    );
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("results/eject_permission.json");
    std::fs::write(path, serde_json::to_string_pretty(&Value::Object(out)).unwrap()).unwrap();
}

fn hawkeye_mark(c: &mut SdkLocalnetContext, trader_account: &Pubkey, payer_seed: &str) -> Result<(u64, i64), String> {
    let mut data = disc("view_margin_for_asset").to_vec();
    data.extend_from_slice(&0u32.to_le_bytes()); // BTC is asset 0 in the fixture
    data.extend_from_slice(&[0u8; 4]);
    let mut accounts = vec![AccountMeta::new_readonly(PHOENIX, false), AccountMeta::new_readonly(pk(&c.fixture.addresses.global_config), false)];
    accounts.extend(gti(c).into_iter().map(|k| AccountMeta::new_readonly(k, false)));
    accounts.extend(atb(c).into_iter().map(|k| AccountMeta::new_readonly(k, false)));
    accounts.push(AccountMeta::new_readonly(pk(&c.fixture.addresses.perp_asset_map), false));
    accounts.push(AccountMeta::new_readonly(*trader_account, false));
    let ix = Instruction { program_id: solana_pubkey::pubkey!("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"), accounts, data };
    match c.try_send_instructions_with_metadata(vec![ix], payer_seed) {
        Ok(m) => {
            let d = m.return_data.data;
            Ok((u64::from_le_bytes(d[40..48].try_into().unwrap()), i64::from_le_bytes(d[56..64].try_into().unwrap())))
        }
        Err(f) => Err(format!("{:?} | {}", f.err, f.meta.logs.iter().rev().find(|l| l.contains("Error") || l.contains("stale") || l.contains("unavailable")).cloned().unwrap_or_default())),
    }
}

#[test]
fn the_phoenix_mark_follows_the_oracle_key() {
    let mut c = context();
    let owner_actor = c.actor("taker0");
    let owner = pk(&owner_actor.pubkey);
    let account = pk(&owner_actor.trader_account);
    let open = create_place_market_order_ix(order_params(&c, &owner, &account, Side::Bid, 100, OrderFlags::None)).unwrap();
    try_send(&mut c, vec![open.into()], &owner_actor.seed).expect("owner opens a long");
    let mut rows = Vec::new();
    let before = hawkeye_mark(&mut c, &account, &owner_actor.seed).expect("view");
    rows.push(json!({"step": "after setup (oracle 100,000; book 99,500 / 100,500)", "mark_ticks": before.0, "position_value_quote_lots": before.1}));
    // the fixture's price-oracle key (granted by the exchange's risk authority in setup) sets BTC to 50,000; the book is untouched
    c.update_oracle_prices(&[FixtureOraclePriceUpdate::mark_and_spot_usd("BTC", 50_000.0)]);
    let after = hawkeye_mark(&mut c, &account, &owner_actor.seed).expect("view");
    rows.push(json!({"step": "one oracle update to 50,000 by the price-oracle key, book unchanged", "mark_ticks": after.0, "position_value_quote_lots": after.1}));
    // a later slot without a fresh oracle update: the view refuses a stale mark
    c.svm.warp_to_slot(351 + 100_000);
    let stale = hawkeye_mark(&mut c, &account, &owner_actor.seed);
    rows.push(json!({"step": "100,000 slots later, no oracle update", "result": match &stale { Ok(v) => json!({"mark_ticks": v.0}), Err(e) => json!(e) }}));
    println!("{}", serde_json::to_string_pretty(&rows).unwrap());
    assert!(after.0 < before.0, "the oracle key moved Hawkeye's mark");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("results/mark_authority.json");
    let out = json!({
        "about": "Phoenix localnet fixture on the dumped mainnet Phoenix and Hawkeye ELFs. Who moves the mark a Phoenix-mark trigger would read. Evidence for docs/PHOENIX_P4.md.",
        "steps": rows,
    });
    std::fs::write(path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
}
