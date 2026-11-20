//! Phoenix's own LiteSVM localnet fixture (`phoenix-rise-litesvm-test` 0.10.2,
//! crates.io) executed on the **mainnet** Phoenix Eternal, Ember, Hawkeye and
//! Flight bytecode dumped by `scripts/dump_programs.py`. The fixture builds a
//! fresh exchange (markets, oracle, funded traders) inside LiteSVM; only test
//! keypairs derived from the fixture's public seeds sign anything.
//!
//! It answers three integration questions on the deployed bytecode:
//! 1. Catch primitive: can a wallet the user authorizes with a user-granted
//!    `DEPOSIT_PERMISSION` (1 << 12) deposit into the user's own trader account,
//!    while being unable to withdraw? (Pattern used on mainnet by Flame FLameGi7....)
//! 2. Escrow: does a receiver-granted `ALLOW_ESCROW_REQUEST_PERMISSION` (1 << 8)
//!    let a sender create a Cash escrow request, and can the receiver's
//!    delegated position authority accept it?
//! 3. Flight: does a Flight `proxy_instruction(PlaceMarketOrder)` compose with
//!    another top-level instruction in one transaction, and what does it cost?
//!
//! Instruction layouts come from rise-public @ f67e8b45 (see NOTES.md for
//! file-level citations). Results are written to results/fixture_flows.json.

use std::path::Path;

use phoenix_rise_ix::accounts::TraderHeader;
use phoenix_rise_ix::deposit_funds::{create_deposit_funds_ix, DepositFundsParams};
use phoenix_rise_ix::delegate_trader::{create_delegate_trader_ix, DelegateTraderParams};
use phoenix_rise_ix::ember_deposit::{create_ember_deposit_ix, EmberDepositParams};
use phoenix_rise_ix::flight::{
    create_proxy_instruction_ix, get_flight_builder_state_address, ProxyInstructionParams,
    FLIGHT_PROGRAM_ID,
};
use phoenix_rise_ix::market_order::{create_place_market_order_ix, MarketOrderParams};
use phoenix_rise_ix::register_trader::{create_register_trader_ix, RegisterTraderParams};
use phoenix_rise_ix::sync_parent_to_child::{create_sync_parent_to_child_ix, SyncParentToChildParams};
use phoenix_rise_ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_ix::withdraw_funds::{create_withdraw_funds_ix, WithdrawFundsParams};
use phoenix_rise_ix::PhoenixInstruction;
use phoenix_rise_litesvm_test::{
    decode_fixture_instruction, default_sdk_localnet_fixture, parse_pubkey, FixtureActor,
    SdkLocalnetContext, SdkLocalnetProgramPaths,
};
use serde_json::{json, Map, Value};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

const PHOENIX: Pubkey = solana_pubkey::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const LOG_AUTHORITY: Pubkey = solana_pubkey::pubkey!("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
const GLOBAL_CONFIG: Pubkey = solana_pubkey::pubkey!("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
const SYSTEM: Pubkey = solana_pubkey::pubkey!("11111111111111111111111111111111");
const COMPUTE_BUDGET: Pubkey = solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");
/// ts/src/core/permissionInstructions.ts @ f67e8b45
const DEPOSIT_PERMISSION: u64 = 1 << 12;
/// ts/src/flows.ts @ f67e8b45 (`ALLOW_ESCROW_REQUEST_PERMISSION`)
const ALLOW_ESCROW_REQUEST_PERMISSION: u64 = 1 << 8;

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
    c.execute_setup();
    c
}

fn pk(s: &str) -> Pubkey {
    parse_pubkey(s).unwrap()
}

fn disc(name: &str) -> [u8; 8] {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

fn collateral(c: &SdkLocalnetContext, trader_account: &Pubkey) -> i64 {
    TraderHeader::try_read_from_account_bytes(&c.account_data(trader_account))
        .unwrap()
        .trader_state
        .quote_lot_collateral
        .as_inner()
}

fn cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data }
}

/// Units charged to `program` at invoke depth 1 (top level), from the logs.
/// "consumed" lines belong to the innermost active invocation, so track a stack.
fn top_level_cu(logs: &[String], program: &Pubkey) -> Vec<u64> {
    let mut stack: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for l in logs {
        let parts: Vec<&str> = l.split_whitespace().collect();
        if parts.len() >= 4 && parts[0] == "Program" && parts[2] == "invoke" {
            stack.push(parts[1].to_string());
        } else if parts.len() >= 4 && parts[0] == "Program" && parts[2] == "consumed" {
            if stack.len() == 1 && stack[0] == program.to_string() && parts[1] == stack[0] {
                if let Ok(n) = parts[3].parse() {
                    out.push(n);
                }
            }
        } else if parts.len() >= 3 && parts[0] == "Program" && (parts[2] == "success" || parts[2] == "failed:") {
            stack.pop();
        }
    }
    out
}

fn try_send(c: &mut SdkLocalnetContext, ixs: Vec<Instruction>, payer_seed: &str) -> Result<(u64, Vec<String>), String> {
    match c.try_send_instructions_with_metadata(ixs, payer_seed) {
        Ok(meta) => Ok((meta.compute_units_consumed, meta.logs)),
        Err(f) => Err(format!("{:?} | {}", f.err, f.meta.logs.join(" / "))),
    }
}

fn permission_pda(authority: &Pubkey, delegate: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"permission", authority.as_ref(), delegate.as_ref()], &PHOENIX).0
}

/// Layout from ts/src/core/permissionInstructions.ts `buildCreatePermissionIx`.
fn create_permission_ix(payer: &Pubkey, authority: &Pubkey, delegate: &Pubkey) -> Instruction {
    Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(*payer, true),
            AccountMeta::new(permission_pda(authority, delegate), false),
            AccountMeta::new_readonly(*authority, false),
            AccountMeta::new_readonly(*delegate, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: disc("create_permission").to_vec(),
    }
}

/// Layout from ts/src/core/permissionInstructions.ts `buildSetPermissionIx`:
/// data = disc + u64 permission + Option<i64> expires_at + Option<i64> allowed_signer_actions.
fn set_permission_ix(authority: &Pubkey, delegate: &Pubkey, bits: u64) -> Instruction {
    let mut data = disc("set_permission").to_vec();
    data.extend_from_slice(&bits.to_le_bytes());
    data.push(0); // expires_at: None
    data.push(0); // allowed_signer_actions: None
    Instruction {
        program_id: PHOENIX,
        accounts: vec![
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(LOG_AUTHORITY, false),
            AccountMeta::new(permission_pda(authority, delegate), false),
            AccountMeta::new_readonly(*authority, true),
            AccountMeta::new_readonly(*delegate, false),
        ],
        data,
    }
}

fn gti(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.global_trader_index.iter().map(|s| pk(s)).collect()
}
fn atb(c: &SdkLocalnetContext) -> Vec<Pubkey> {
    c.fixture.addresses.active_trader_buffer.iter().map(|s| pk(s)).collect()
}

/// Wrap fake USDC into Phoenix collateral tokens for `actor` (Ember deposit).
fn ember_wrap(c: &mut SdkLocalnetContext, actor: &FixtureActor, amount: u64) -> u64 {
    let ix = create_ember_deposit_ix(
        EmberDepositParams::builder()
            .trader(pk(&actor.pubkey))
            .usdc_mint(c.fake_usdc_mint())
            .canonical_mint(c.phoenix_collateral_mint())
            .trader_usdc_account(pk(&actor.fake_usdc_token_account))
            .trader_phoenix_account(pk(&actor.phoenix_token_account))
            .amount(amount)
            .build()
            .unwrap(),
    )
    .unwrap();
    let (_cu, logs) = try_send(c, vec![ix.into()], &actor.seed).expect("ember wrap");
    top_level_cu(&logs, &pk("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy")).first().copied().unwrap_or(0)
}

fn deposit_ix(c: &SdkLocalnetContext, signer: &FixtureActor, into: &Pubkey, amount: u64, permission: Option<Pubkey>) -> Instruction {
    let mut b = DepositFundsParams::builder()
        .trader(pk(&signer.pubkey))
        .trader_account(*into)
        .canonical_mint(c.phoenix_collateral_mint())
        .global_vault(pk(&c.fixture.addresses.global_vault))
        .trader_token_account(pk(&signer.phoenix_token_account))
        .global_trader_index(gti(c))
        .active_trader_buffer(atb(c))
        .amount(amount);
    if let Some(p) = permission {
        b = b.permission_account(p);
    }
    create_deposit_funds_ix(b.build().unwrap()).unwrap().into()
}

fn write_result(key: &str, value: Value) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("results/fixture_flows.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Tests run in parallel: merge under a lock-free read-modify-write per key file.
    let key_path = path.with_file_name(format!("fixture_flows.{key}.json"));
    std::fs::write(&key_path, serde_json::to_string_pretty(&value).unwrap()).unwrap();
    let mut merged = Map::new();
    for entry in std::fs::read_dir(path.parent().unwrap()).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(k) = name.strip_prefix("fixture_flows.").and_then(|n| n.strip_suffix(".json")) {
            if let Ok(v) = serde_json::from_slice::<Value>(&std::fs::read(entry.path()).unwrap()) {
                merged.insert(k.to_string(), v);
            }
        }
    }
    merged.insert(
        "about".into(),
        json!("Phoenix's LiteSVM localnet fixture (phoenix-rise-litesvm-test 0.10.2) run on mainnet Phoenix/Ember/Hawkeye/Flight bytecode; `programs` lists the exact ELFs (ProgramData deploy slot + sha256)."),
    );
    let mut programs = Map::new();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/programs");
    for name in ["phoenix", "hawkeye", "ember", "flight"] {
        if let Ok(bytes) = std::fs::read(dir.join(format!("{name}.json"))) {
            if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                programs.insert(name.to_string(), v);
            }
        }
    }
    merged.insert("programs".into(), Value::Object(programs));
    std::fs::write(&path, serde_json::to_string_pretty(&Value::Object(merged)).unwrap()).unwrap();
}

/// 1. Catch primitive. `taker0` is the user, `taker1` is the wallet the user
///    authorizes (stand-in for Airbag's payout PDA, which would sign the same
///    DepositFunds by invoke_signed).
#[test]
fn deposit_permission_lets_an_authorized_wallet_fund_the_users_own_account() {
    let mut c = context();
    let user = c.actor("taker0");
    let payer = c.actor("taker1");
    let user_wallet = pk(&user.pubkey);
    let payer_wallet = pk(&payer.pubkey);
    let user_trader = pk(&user.trader_account);
    let payer_trader = pk(&payer.trader_account);
    let amount = 7_000_000; // 7 USDC in quote lots / token atoms
    let ember_cu = ember_wrap(&mut c, &payer, amount * 3);
    let mut out = Map::new();
    out.insert("ember_wrap_cu".into(), json!(ember_cu));

    // (a) No permission: rejected.
    let ix = deposit_ix(&c, &payer, &user_trader, amount, None);
    let r = try_send(&mut c, vec![ix], &payer.seed);
    assert!(r.is_err(), "deposit into someone else's account without permission must fail");
    out.insert("without_permission".into(), json!({"ok": false, "error": r.unwrap_err()}));

    // (b) The user grants DEPOSIT_PERMISSION (user signs; no Phoenix authority involved).
    let (grant_cu, _) = try_send(
        &mut c,
        vec![
            create_permission_ix(&user_wallet, &user_wallet, &payer_wallet),
            set_permission_ix(&user_wallet, &payer_wallet, DEPOSIT_PERMISSION),
        ],
        &user.seed,
    )
    .expect("user grants deposit permission");
    out.insert("grant_create_and_set_permission_tx_cu".into(), json!(grant_cu));

    let before_user = collateral(&c, &user_trader);
    let before_payer = collateral(&c, &payer_trader);
    let perm = permission_pda(&user_wallet, &payer_wallet);
    let ix = deposit_ix(&c, &payer, &user_trader, amount, Some(perm));
    let (_tx_cu, logs) = try_send(&mut c, vec![ix], &payer.seed)
        .expect("authorized deposit into the user's own account");
    let deposit_cu = top_level_cu(&logs, &PHOENIX);
    assert_eq!(collateral(&c, &user_trader) - before_user, amount as i64, "user collateral credited");
    assert_eq!(collateral(&c, &payer_trader), before_payer, "depositor's own trader account untouched");
    out.insert("with_permission".into(), json!({"ok": true, "phoenix_deposit_funds_cu": deposit_cu, "user_collateral_delta": amount}));

    // (b2) Isolated subaccount: register subaccount 1 for the user (user signs
    //      RegisterTrader + SyncParentToChild), then try the same permission there.
    let iso = Pubkey::find_program_address(&[b"trader", user_wallet.as_ref(), &[0u8, 1u8]], &PHOENIX).0;
    let reg = create_register_trader_ix(
        RegisterTraderParams::builder()
            .payer(user_wallet)
            .trader(user_wallet)
            .trader_account(iso)
            .max_positions(1)
            .trader_pda_index(0)
            .subaccount_index(1)
            .build()
            .unwrap(),
    )
    .unwrap();
    let sync = create_sync_parent_to_child_ix(
        SyncParentToChildParams::builder()
            .trader_wallet(user_wallet)
            .parent_trader_account(user_trader)
            .child_trader_account(iso)
            .global_trader_index(gti(&c))
            .build()
            .unwrap(),
    )
    .unwrap();
    let iso_setup = try_send(&mut c, vec![reg.into(), sync.into()], &user.seed);
    let iso_result = match iso_setup {
        Err(e) => json!({"setup_ok": false, "error": e}),
        Ok(_) => {
            let before_iso = collateral(&c, &iso);
            let ix = deposit_ix(&c, &payer, &iso, amount, Some(perm));
            match try_send(&mut c, vec![ix], &payer.seed) {
                Ok(_) => json!({"setup_ok": true, "deposit_ok": true, "isolated_collateral_delta": collateral(&c, &iso) - before_iso}),
                Err(e) => json!({"setup_ok": true, "deposit_ok": false, "error": e}),
            }
        }
    };
    out.insert("deposit_into_isolated_subaccount_with_same_permission".into(), iso_result);

    // (c) The same permission does not allow withdrawing from the user's account.
    let w = create_withdraw_funds_ix(
        WithdrawFundsParams::builder()
            .trader(payer_wallet)
            .trader_account(user_trader)
            .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
            .global_vault(pk(&c.fixture.addresses.global_vault))
            .trader_token_account(pk(&payer.phoenix_token_account))
            .global_trader_index(gti(&c))
            .active_trader_buffer(atb(&c))
            .withdraw_queue(pk(&c.fixture.addresses.withdraw_queue))
            .amount(1_000_000)
            .build()
            .unwrap(),
    )
    .unwrap();
    let r = try_send(&mut c, vec![w.into()], &payer.seed);
    assert!(r.is_err(), "authorized depositor must not be able to withdraw");
    out.insert("withdraw_by_authorized_depositor".into(), json!({"ok": false, "error": r.unwrap_err()}));

    // (d) Revocation: the user sets the bits to 0 and the depositor is locked out.
    try_send(&mut c, vec![set_permission_ix(&user_wallet, &payer_wallet, 0)], &user.seed).expect("revoke");
    let ix = deposit_ix(&c, &payer, &user_trader, amount, Some(perm));
    let r = try_send(&mut c, vec![ix], &payer.seed);
    assert!(r.is_err(), "deposit after revocation must fail");
    out.insert("after_revoke".into(), json!({"ok": false, "error": r.unwrap_err()}));

    // (e) A position authority is not a depositor: delegate taker0's position
    //     authority to taker1, without a permission, and try again.
    let d = create_delegate_trader_ix(
        DelegateTraderParams::builder()
            .trader_wallet(user_wallet)
            .trader_account(user_trader)
            .new_position_authority(payer_wallet)
            .build()
            .unwrap(),
    )
    .unwrap();
    try_send(&mut c, vec![d.into()], &user.seed).expect("delegate position authority");
    let ix = deposit_ix(&c, &payer, &user_trader, amount, None);
    let r = try_send(&mut c, vec![ix], &payer.seed);
    out.insert("position_authority_without_permission".into(), json!({"ok": r.is_ok(), "detail": r.as_ref().err()}));
    assert!(r.is_err(), "docs: a position authority cannot DepositFunds");
    write_result("deposit_permission", Value::Object(out));
}

/// 2. Escrow requests on mainnet bytecode.
#[test]
fn escrow_cash_request_receiver_granted_then_accepted_by_delegated_position_authority() {
    let mut c = context();
    // The fixture exchange uses a 150-slot deposit cooldown and funds traders at slot 0;
    // collateral leaving a trader (accept moves it) must wait it out. Mainnet uses 0 slots.
    c.svm.warp_to_slot(351);
    let receiver = c.actor("taker0");
    let sender = c.actor("taker1");
    let receiver_wallet = pk(&receiver.pubkey);
    let receiver_trader = pk(&receiver.trader_account);
    let sender_trader = pk(&sender.trader_account);
    let mut out = Map::new();

    // Replay the fixture's escrowCashRequest action instruction by instruction:
    // createEscrowPermission (payer), setEscrowPermission (receiver signs, bits 1<<8),
    // createEscrowAccount (payer), createEscrowRequest (sender signs, Cash 2.5 USDC).
    let tmpl = c
        .fixture
        .action_templates
        .iter()
        .find(|t| t.name == "escrowCashRequest")
        .cloned()
        .unwrap();
    let mut steps = Vec::new();
    for ix in &tmpl.instructions {
        let decoded = decode_fixture_instruction(ix).unwrap();
        if ix.name == "setEscrowPermission" {
            let bits = u64::from_le_bytes(decoded.data[8..16].try_into().unwrap());
            assert_eq!(bits, ALLOW_ESCROW_REQUEST_PERMISSION);
            assert_eq!(decoded.accounts[3].pubkey, receiver_wallet, "the receiver grants the permission");
        }
        let signer_seed = decoded
            .accounts
            .iter()
            .find(|a| a.is_signer)
            .map(|a| if a.pubkey == pk(&sender.pubkey) { sender.seed.clone() } else if a.pubkey == receiver_wallet { receiver.seed.clone() } else { "payer".to_string() })
            .unwrap();
        let (tx_cu, logs) = try_send(&mut c, vec![decoded], &signer_seed)
            .unwrap_or_else(|e| panic!("{} failed on mainnet bytecode: {e}", ix.name));
        steps.push(json!({"instruction": ix.name, "tx_cu": tx_cu, "phoenix_cu": top_level_cu(&logs, &PHOENIX)}));
    }
    out.insert("create_steps".into(), json!(steps));

    let escrow_pda = Pubkey::find_program_address(&[b"escrow", receiver_wallet.as_ref()], &PHOENIX).0;
    let sender_wallet = pk(&sender.pubkey);
    let perp_asset_map = pk(&c.fixture.addresses.perp_asset_map);
    let (gti_keys, atb_keys) = (gti(&c), atb(&c));
    let accept = move |wallet: Pubkey| Instruction {
        program_id: PHOENIX,
        accounts: {
            // Order and flags: rust/ix/src/cpi.rs `AcceptEscrowRequest::write_accounts`.
            let mut v = vec![
                AccountMeta::new_readonly(PHOENIX, false),
                AccountMeta::new_readonly(LOG_AUTHORITY, false),
                AccountMeta::new_readonly(GLOBAL_CONFIG, false),
                AccountMeta::new_readonly(sender_wallet, false),
                AccountMeta::new(sender_trader, false),
                AccountMeta::new_readonly(wallet, true),
                AccountMeta::new(receiver_trader, false),
                AccountMeta::new(escrow_pda, false),
                AccountMeta::new_readonly(perp_asset_map, false),
            ];
            v.extend(gti_keys.iter().map(|k| AccountMeta::new(*k, false)));
            v.extend(atb_keys.iter().map(|k| AccountMeta::new(*k, false)));
            v
        },
        data: PhoenixInstruction::AcceptEscrowRequest.discriminant().to_vec(),
    };

    // A stranger cannot accept.
    let stranger = c.add_signer("airbag-stranger", 1_000_000_000);
    let r = try_send(&mut c, vec![accept(stranger)], "airbag-stranger");
    assert!(r.is_err(), "only the receiver wallet or its position authority may accept");
    out.insert("accept_by_stranger".into(), json!({"ok": false, "error": r.unwrap_err()}));

    // Delegate the receiver's position authority to a fresh key (stand-in for a
    // program PDA, cf. programs/example-program/src/claim_escrow.rs) and accept with it.
    let claimer = c.add_signer("airbag-claimer", 1_000_000_000);
    let d = create_delegate_trader_ix(
        DelegateTraderParams::builder()
            .trader_wallet(receiver_wallet)
            .trader_account(receiver_trader)
            .new_position_authority(claimer)
            .build()
            .unwrap(),
    )
    .unwrap();
    try_send(&mut c, vec![d.into()], &receiver.seed).expect("delegate position authority");
    let before_r = collateral(&c, &receiver_trader);
    let before_s = collateral(&c, &sender_trader);
    let (_tx, logs) = try_send(&mut c, vec![accept(claimer)], "airbag-claimer").expect("accept by delegated position authority");
    let dr = collateral(&c, &receiver_trader) - before_r;
    let ds = collateral(&c, &sender_trader) - before_s;
    assert_eq!(dr, 2_500_000, "receiver credited at accept time");
    assert_eq!(ds, -2_500_000, "sender debited at accept time (not at create)");
    out.insert("accept_by_delegated_position_authority".into(), json!({"ok": true, "phoenix_cu": top_level_cu(&logs, &PHOENIX), "receiver_delta": dr, "sender_delta": ds}));
    write_result("escrow", Value::Object(out));
}

/// 3. Flight proxy market order + an unrelated top-level instruction, one tx.
#[test]
fn flight_proxy_market_order_composes_with_another_instruction() {
    let mut c = context();
    // Same cooldown note as above: the builder fee is a transfer out of the trader.
    c.svm.warp_to_slot(351);
    for t in ["oracleSetPrices", "splineUpdatePrices", "orderbookPlaceLevels"] {
        c.send_fixture_transaction(t);
    }
    let fee_bps = 10;
    let builder = c.setup_flight_builder("stopLossTaker", 100, fee_bps);
    let trader = c.actor("taker0");
    let market = c.market("BTC");
    let base_lots = 25u64;
    let price_ticks = market.price_usd_to_ticks(100_500.0, 6) + 1;
    let quote_lots = price_ticks * market.tick_size_in_quote_lots_per_base_lot * base_lots;
    let inner = create_place_market_order_ix(
        MarketOrderParams::builder()
            .trader(pk(&trader.pubkey))
            .trader_account(pk(&trader.trader_account))
            .perp_asset_map(pk(&c.fixture.addresses.perp_asset_map))
            .orderbook(pk(&market.orderbook))
            .spline_collection(pk(&market.spline))
            .global_trader_index(gti(&c))
            .active_trader_buffer(atb(&c))
            .side(Side::Bid)
            .num_base_lots(base_lots)
            .num_quote_lots(quote_lots)
            .min_base_lots_to_fill(base_lots - 1)
            .self_trade_behavior(SelfTradeBehavior::CancelProvide)
            .client_order_id(42)
            .order_flags(OrderFlags::None)
            .symbol("BTC")
            .build()
            .unwrap(),
    )
    .unwrap();
    let proxy = create_proxy_instruction_ix(
        ProxyInstructionParams::builder()
            .builder_authority(pk(&builder.pubkey))
            .builder_trader_account(pk(&builder.trader_account))
            .trader_wallet(pk(&trader.pubkey))
            .inner_instruction(inner)
            .build()
            .unwrap(),
    )
    .unwrap();
    // Stand-in for Airbag's buy_claim: any other top-level ix signed by the same user.
    let other = Instruction {
        program_id: SYSTEM,
        accounts: vec![
            AccountMeta::new(pk(&trader.pubkey), true),
            AccountMeta::new(c.signer_pubkey("payer"), false),
        ],
        data: {
            let mut d = 2u32.to_le_bytes().to_vec(); // SystemInstruction::Transfer
            d.extend_from_slice(&1u64.to_le_bytes());
            d
        },
    };
    let builder_before = collateral(&c, &pk(&builder.trader_account));
    let trader_before = collateral(&c, &pk(&trader.trader_account));
    let (tx_cu, logs) = try_send(&mut c, vec![cu_limit(1_400_000), proxy.into(), other], &trader.seed)
        .expect("Flight proxy order + another instruction in one tx");
    let builder_delta = collateral(&c, &pk(&builder.trader_account)) - builder_before;
    assert!(builder_delta > 0, "builder fee paid in the same transaction (direct payment)");
    let flight_cu = top_level_cu(&logs, &FLIGHT_PROGRAM_ID);
    write_result(
        "flight",
        json!({
            "ok": true,
            "tx_cu_incl_compute_budget_and_transfer": tx_cu,
            "flight_proxy_cu": flight_cu,
            "builder_fee_bps": fee_bps,
            "builder_fee_quote_lots": builder_delta,
            "trader_collateral_delta_quote_lots": collateral(&c, &pk(&trader.trader_account)) - trader_before,
            "builder_state": get_flight_builder_state_address(&pk(&builder.pubkey)).unwrap().to_string(),
            "order": {"market": "BTC", "side": "bid", "base_lots": base_lots},
        }),
    );
}
