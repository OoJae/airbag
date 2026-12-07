//! Export Phoenix's own LiteSVM localnet exchange, run on the dumped mainnet
//! Phoenix, Ember, Hawkeye and Flight bytecode, for `tests/litesvm`.
//!
//! Why an export: `tests/litesvm` links `airbag_math`, which pins
//! `fixed = 1.28.0`, while `phoenix-rise-math` 0.10.2 pins `fixed = 1.29.0`;
//! Cargo cannot put both in one build. So this harness (which links the Rise
//! SDK and the fixture crate) builds the exchange, prepares it, and writes
//! every account it holds, the instructions `tests/litesvm` replays, and the
//! addresses it needs to `fixtures/localnet/state.json` (git-ignored, like the
//! other fixtures; regenerate with `cargo test --test export_localnet`).
//!
//! What is prepared, all signed by keypairs derived from the fixture's public
//! seeds:
//! - the fixture setup, prices and maker levels (BTC asks 100,500 x 0.04 and
//!   101,000 x 0.05), as in `fixture_flows.rs`;
//! - Flight initialised and `stopLossTaker` registered as a 10 bps builder;
//! - for `taker0` and `taker1`: isolated subaccount 1 registered, synced to the
//!   parent, and funded with collateral moved from the parent (the shape of the
//!   mainnet isolated orders in NOTES.md §3.1);
//! - the Flight `proxy_instruction(place_market_order)` each of them sends,
//!   built with the Rise SDK and recorded, not sent.
//!
//! Before writing, the test checks the exported state on a copy of the VM
//! moved to a mainnet-like slot: the oracle and spline templates replayed, then the recorded order
//! fills and Hawkeye reads the new position (so `tests/litesvm` can rely on it).

use std::path::Path;

use base64::Engine;
use phoenix_rise_ix::flight::{
    create_proxy_instruction_ix, get_flight_builder_state_address, get_flight_global_state_address,
    ProxyInstructionParams, FLIGHT_PROGRAM_ID,
};
use phoenix_rise_ix::market_order::{create_place_market_order_ix, MarketOrderParams};
use phoenix_rise_ix::register_trader::{create_register_trader_ix, RegisterTraderParams};
use phoenix_rise_ix::sync_parent_to_child::{create_sync_parent_to_child_ix, SyncParentToChildParams};
use phoenix_rise_ix::transfer_collateral::{create_transfer_collateral_ix, TransferCollateralParams};
use phoenix_rise_ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_litesvm_test::{
    decode_fixture_instruction, default_sdk_localnet_fixture, parse_pubkey, SdkLocalnetContext,
    SdkLocalnetProgramPaths,
};
use serde_json::{json, Map, Value};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

const PHOENIX: Pubkey = solana_pubkey::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const EMBER: Pubkey = solana_pubkey::pubkey!("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
const HAWKEYE: Pubkey = solana_pubkey::pubkey!("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
const TOKEN: Pubkey = solana_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSTEM: Pubkey = solana_pubkey::pubkey!("11111111111111111111111111111111");
const LOG_AUTHORITY: Pubkey = solana_pubkey::pubkey!("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
/// Isolated collateral moved from each taker's cross account (quote lots, 1e-6 USDC).
const ISOLATED_COLLATERAL: [(&str, u64, u64); 2] = [
    // (actor, collateral, BTC base lots bought through Flight; 1 lot = 0.0001 BTC)
    ("taker0", 400_000_000, 500),
    ("taker1", 300_000_000, 300),
];
/// A mainnet-like slot for the check run (tests/litesvm runs above 471.6M).
const CHECK_SLOT: u64 = 472_000_000;
/// The exchange's clock (unix time) for its setup; the fixture leaves it at 0.
/// Phoenix's oracle update costs about 0.7 CU per second since the previous
/// update (measured: +61K CU after one day), so the exchange is built at the
/// time tests/litesvm trades on it: its suites boot at 1,795,050,000 and open
/// sales at 1,795,309,260 (`World::boot`, 72 h + 60 s later).
const FIXTURE_UNIX_TS: i64 = 1_795_309_000;
/// The check run's clock: this long after the setup.
const CHECK_AFTER_S: i64 = 600;

fn pk(s: &str) -> Pubkey {
    parse_pubkey(s).unwrap()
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
    for p in [&paths.phoenix_eternal, &paths.ember, paths.hawkeye.as_ref().unwrap(), paths.flight.as_ref().unwrap()] {
        assert!(p.exists(), "{} missing: run python3 scripts/dump_programs.py", p.display());
    }
    let mut c = SdkLocalnetContext::new(default_sdk_localnet_fixture().unwrap(), paths);
    set_unix_time(&mut c, FIXTURE_UNIX_TS);
    c.execute_setup();
    c
}

fn set_unix_time(c: &mut SdkLocalnetContext, ts: i64) {
    let mut clock: solana_clock::Clock = c.svm.get_sysvar();
    clock.unix_timestamp = ts;
    c.svm.set_sysvar(&clock);
}

fn gti(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.global_trader_index.iter().map(|s| pk(s)).collect()
}
fn atb(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.active_trader_buffer.iter().map(|s| pk(s)).collect()
}

fn isolated(authority: &Pubkey, sub: u8) -> Pubkey {
    Pubkey::find_program_address(&[b"trader", authority.as_ref(), &[0u8, sub]], &PHOENIX).0
}

fn ix_json(ix: &Instruction) -> Value {
    json!({
        "program_id": ix.program_id.to_string(),
        "accounts": ix.accounts.iter().map(|a| json!({"pubkey": a.pubkey.to_string(), "is_signer": a.is_signer, "is_writable": a.is_writable})).collect::<Vec<_>>(),
        "data_base64": base64::engine::general_purpose::STANDARD.encode(&ix.data),
    })
}

fn flight_order(c: &SdkLocalnetContext, trader: &Pubkey, trader_account: &Pubkey, builder: &(Pubkey, Pubkey), base_lots: u64) -> Instruction {
    let market = c.market("BTC");
    // limit: the second ask level, so a 500-lot order sweeps both levels
    let price_ticks = market.price_usd_to_ticks(101_000.0, 6) + 1;
    let quote_lots = price_ticks * market.tick_size_in_quote_lots_per_base_lot * base_lots;
    let inner = create_place_market_order_ix(
        MarketOrderParams::builder()
            .trader(*trader)
            .trader_account(*trader_account)
            .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
            .orderbook(pk(&market.orderbook))
            .spline_collection(pk(&market.spline))
            .global_trader_index(gti(c))
            .active_trader_buffer(atb(c))
            .side(Side::Bid)
            .num_base_lots(base_lots)
            .num_quote_lots(quote_lots)
            .min_base_lots_to_fill(base_lots)
            .self_trade_behavior(SelfTradeBehavior::CancelProvide)
            .client_order_id(7)
            .order_flags(OrderFlags::None)
            .symbol("BTC")
            .build()
            .unwrap(),
    )
    .unwrap();
    create_proxy_instruction_ix(
        ProxyInstructionParams::builder()
            .builder_authority(builder.0)
            .builder_trader_account(builder.1)
            .trader_wallet(*trader)
            .inner_instruction(inner)
            .build()
            .unwrap(),
    )
    .unwrap()
    .into()
}

fn hawkeye_view(c: &SdkLocalnetContext, disc_name: &str, asset_id: u32, trader_account: &Pubkey) -> Instruction {
    use sha2::{Digest, Sha256};
    let mut data = Sha256::digest(format!("global:{disc_name}").as_bytes())[..8].to_vec();
    data.extend_from_slice(&asset_id.to_le_bytes());
    data.extend_from_slice(&[0u8; 4]);
    let mut accounts = vec![AccountMeta::new_readonly(PHOENIX, false), AccountMeta::new_readonly(pk(&c.fixture.addresses.global_config), false)];
    accounts.extend(gti(c).into_iter().map(|k| AccountMeta::new_readonly(k, false)));
    accounts.extend(atb(c).into_iter().map(|k| AccountMeta::new_readonly(k, false)));
    accounts.push(AccountMeta::new_readonly(pk(&c.fixture.addresses.perp_asset_map), false));
    accounts.push(AccountMeta::new_readonly(*trader_account, false));
    Instruction { program_id: HAWKEYE, accounts, data }
}

#[test]
fn export_localnet_exchange_for_tests_litesvm() {
    let mut c = context();
    // fixture deposit cooldown (150 slots from slot 0), as in fixture_flows.rs
    c.svm.warp_to_slot(351);
    for t in ["oracleSetPrices", "splineUpdatePrices", "orderbookPlaceLevels"] {
        c.send_fixture_transaction(t);
    }
    let builder_actor = c.setup_flight_builder("stopLossTaker", 100, 10);
    let builder = (pk(&builder_actor.pubkey), pk(&builder_actor.trader_account));

    let mut actors = Map::new();
    let mut orders = Map::new();
    for (name, collateral, lots) in ISOLATED_COLLATERAL {
        let a = c.actor(name);
        let wallet = pk(&a.pubkey);
        let parent = pk(&a.trader_account);
        let child = isolated(&wallet, 1);
        let reg = create_register_trader_ix(
            RegisterTraderParams::builder().payer(wallet).trader(wallet).trader_account(child).max_positions(1).trader_pda_index(0).subaccount_index(1).build().unwrap(),
        )
        .unwrap();
        let sync = create_sync_parent_to_child_ix(
            SyncParentToChildParams::builder().trader_wallet(wallet).parent_trader_account(parent).child_trader_account(child).global_trader_index(gti(&c)).build().unwrap(),
        )
        .unwrap();
        let fund = create_transfer_collateral_ix(
            TransferCollateralParams::builder()
                .trader(wallet)
                .src_trader_account(parent)
                .dst_trader_account(child)
                .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
                .global_trader_index(gti(&c))
                .active_trader_buffer(atb(&c))
                .amount(collateral)
                .build()
                .unwrap(),
        )
        .unwrap();
        c.send_instructions(vec![reg.into(), sync.into(), fund.into()], &a.seed, "isolated subaccount");
        let order = flight_order(&c, &wallet, &child, &builder, lots);
        orders.insert(name.to_string(), json!({"base_lots": lots, "limit_usd": 101_000, "ix": ix_json(&order)}));
        actors.insert(
            name.to_string(),
            json!({
                "seed": a.seed,
                "pubkey": a.pubkey,
                "trader_account": a.trader_account,
                "isolated_trader_account": child.to_string(),
                "isolated_collateral_quote_lots": collateral,
                "phoenix_token_account": a.phoenix_token_account,
                "fake_usdc_token_account": a.fake_usdc_token_account,
            }),
        );
    }

    // Every account the exchange holds, except programs, ProgramData, sysvars and builtins.
    let program_owners = [PHOENIX, EMBER, HAWKEYE, FLIGHT_PROGRAM_ID, TOKEN, SYSTEM];
    let mut accounts = Vec::new();
    let mut total = 0usize;
    let mut keys: Vec<_> = c.svm.accounts_db().inner.keys().copied().collect();
    keys.sort();
    for k in keys {
        let acc = c.svm.get_account(&k).unwrap();
        if acc.executable || !program_owners.contains(&acc.owner) || acc.lamports == 0 {
            continue;
        }
        total += acc.data.len();
        accounts.push(json!({
            "pubkey": k.to_string(),
            "owner": acc.owner.to_string(),
            "lamports": acc.lamports,
            "data_base64": base64::engine::general_purpose::STANDARD.encode(&acc.data),
        }));
    }

    // Replayed by tests/litesvm at its own clock: the fixture's oracle, spline and maker templates.
    let template = |name: &str| -> Vec<Value> {
        let t = c.fixture.setup_transactions.iter().chain(c.fixture.action_templates.iter()).find(|t| t.name == name).unwrap();
        t.instructions.iter().map(|i| json!({"name": i.name, "ix": ix_json(&decode_fixture_instruction(i).unwrap())})).collect()
    };
    let mut templates = Map::new();
    for t in ["oracleSetPrices", "splineUpdatePrices"] {
        templates.insert(t.to_string(), json!(template(t)));
    }
    let signer_seeds: Map<String, Value> =
        c.fixture.signers.iter().map(|s| (s.name.clone(), json!({"seed": s.seed, "pubkey": s.pubkey}))).collect();

    // Check run on a copy at a mainnet-like slot: replay the oracle and spline templates, then the
    // recorded order fills and Hawkeye reads the position.
    let mut check = SdkLocalnetContext::new(default_sdk_localnet_fixture().unwrap(), {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/programs");
        SdkLocalnetProgramPaths { phoenix_eternal: dir.join("phoenix.so"), ember: dir.join("ember.so"), hawkeye: Some(dir.join("hawkeye.so")), flight: Some(dir.join("flight.so")), flicker: None }
    });
    check.svm = c.svm.clone();
    check.svm.warp_to_slot(CHECK_SLOT);
    set_unix_time(&mut check, FIXTURE_UNIX_TS + CHECK_AFTER_S);
    // Without this the order fails: "OracleMarkPriceUnavailable: Mark price of market 0 is
    // unavailable or stale ... (last updated at slot 351)". Replaying the fixture's own
    // templates (BTC 100,000) is enough, and is what tests/litesvm does.
    for t in ["oracleSetPrices", "splineUpdatePrices"] {
        check.send_fixture_transaction(t);
    }
    let mut asset_id = None;
    let mut check_out = Map::new();
    for (name, _, _) in ISOLATED_COLLATERAL {
        let a = check.actor(name);
        let wallet = pk(&a.pubkey);
        let child = isolated(&wallet, 1);
        let order = Instruction {
            program_id: pk(orders[name]["ix"]["program_id"].as_str().unwrap()),
            accounts: orders[name]["ix"]["accounts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| AccountMeta { pubkey: pk(m["pubkey"].as_str().unwrap()), is_signer: m["is_signer"].as_bool().unwrap(), is_writable: m["is_writable"].as_bool().unwrap() })
                .collect(),
            data: base64::engine::general_purpose::STANDARD.decode(orders[name]["ix"]["data_base64"].as_str().unwrap()).unwrap(),
        };
        let meta = check.try_send_instructions_with_metadata(vec![order], &a.seed).unwrap_or_else(|f| panic!("{name} order at slot {CHECK_SLOT}: {:?}\n{}", f.err, f.meta.logs.join("\n")));
        let mut views = Map::new();
        for id in 0..3u32 {
            let r = check.try_send_instructions_with_metadata(vec![hawkeye_view(&check, "view_margin_for_asset", id, &child)], &a.seed);
            if let Ok(m) = r {
                let d = m.return_data.data.clone();
                let base_lots = i64::from_le_bytes(d[24..32].try_into().unwrap());
                if base_lots != 0 {
                    asset_id.get_or_insert(id);
                    let lv = check.try_send_instructions_with_metadata(vec![hawkeye_view(&check, "view_liquidation_price", id, &child)], &a.seed).unwrap();
                    let l = lv.return_data.data.clone();
                    views.insert(
                        format!("asset_{id}"),
                        json!({
                            "base_lots": base_lots,
                            "mark_ticks": u64::from_le_bytes(d[40..48].try_into().unwrap()),
                            "position_value_quote_lots": i64::from_le_bytes(d[56..64].try_into().unwrap()),
                            "liq_status": l[14],
                            "liq_side": l[15],
                            "liquidation_price_ticks": u64::from_le_bytes(l[16..24].try_into().unwrap()),
                        }),
                    );
                }
            }
        }
        check_out.insert(name.to_string(), json!({"order_tx_cu": meta.compute_units_consumed, "views": views}));
    }
    let btc_asset_id = asset_id.expect("Hawkeye sees the BTC position");
    println!("check run: {}", serde_json::to_string_pretty(&check_out).unwrap());

    let ad = &c.fixture.addresses;
    let out = json!({
        "about": "Phoenix's LiteSVM localnet exchange (phoenix-rise-litesvm-test 0.10.2) on the dumped mainnet Phoenix/Ember/Hawkeye/Flight ELFs, prepared and exported by spikes/phoenix/harness/tests/export_localnet.rs for tests/litesvm. Test keys only (fixture seeds).",
        "keypair_base_seed": c.fixture.keypair_base_seed,
        "exported_at_slot": 351,
        "fixture_unix_ts": FIXTURE_UNIX_TS,
        "btc_asset_id": btc_asset_id,
        "btc_tick_usd": 1,
        "addresses": {
            "global_config": ad.global_config,
            "log_authority": LOG_AUTHORITY.to_string(),
            "perp_asset_map": ad.perp_asset_map,
            "global_vault": ad.global_vault,
            "withdraw_queue": ad.withdraw_queue,
            "global_trader_index": ad.global_trader_index,
            "active_trader_buffer": ad.active_trader_buffer,
            "ember_state": ad.ember_state,
            "ember_vault": ad.ember_vault,
            "fake_usdc_mint": c.fake_usdc_mint().to_string(),
            "phoenix_collateral_mint": c.phoenix_collateral_mint().to_string(),
            "btc_orderbook": c.market("BTC").orderbook,
            "btc_spline": c.market("BTC").spline,
            "flight_global_state": get_flight_global_state_address().unwrap().to_string(),
            "builder_authority": builder.0.to_string(),
            "builder_trader_account": builder.1.to_string(),
            "builder_state": get_flight_builder_state_address(&builder.0).unwrap().to_string(),
        },
        "signers": signer_seeds,
        "actors": actors,
        "orders": orders,
        "templates": templates,
        "check_run": {"slot": CHECK_SLOT, "unix_ts": FIXTURE_UNIX_TS + CHECK_AFTER_S, "results": check_out},
        "accounts": accounts,
    });
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/localnet");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), serde_json::to_string(&out).unwrap()).unwrap();
    println!("exported {} accounts, {} data bytes", out["accounts"].as_array().unwrap().len(), total);
}
