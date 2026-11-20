//! Runs the real mainnet Hawkeye bytecode in LiteSVM against a one-slot
//! snapshot of a real Phoenix trader with an open position, then checks:
//! 1. return data comes from Hawkeye and has the SDK's exact size/magic/version;
//! 2. the fields satisfy the accounting identities that pin their meaning;
//! 3. our dependency-free on-chain parsers agree with the Rise SDK decoders;
//! 4. values agree with the trader account bytes and the public API;
//! 5. compute units stay inside the budget Airbag plans for.
//!
//! Fixtures: `python3 scripts/dump_fixtures.py` (read-only RPC + perp-api).

use phoenix_hawkeye_harness::onchain::{
    parse_view_liquidation_price, parse_view_margin, read_trader_header, LIQ_STATUS_FOUND,
    POSITION_SIDE_LONG, POSITION_SIDE_SHORT,
};
use phoenix_hawkeye_harness::{pk, Harness, Snapshot, ViewRun, HAWKEYE_PROGRAM_ID, PHOENIX_PROGRAM_ID};
use phoenix_rise_ix::accounts::Trader;
use phoenix_rise_ix::hawkeye::{
    create_hawkeye_view_bbo_ix, create_hawkeye_view_funding_ix,
    create_hawkeye_view_liquidation_price_ix, create_hawkeye_view_margin_for_asset_ix,
    create_hawkeye_view_margin_ix, decode_hawkeye_return, decode_hawkeye_return_data,
    HawkeyeReturnData, ViewAssetReturn, ViewBboReturn, ViewFundingReturn,
    ViewLiquidationPriceReturn, ViewMarginReturn,
};
use serde_json::{json, Value};

fn setup() -> (Snapshot, Harness) {
    let snap = Snapshot::load().unwrap_or_else(|e| panic!("{e}"));
    let h = Harness::new(&snap);
    (snap, h)
}

fn run(h: &mut Harness, ix: phoenix_rise_ix::types::Instruction, cu: Option<u32>) -> ViewRun {
    let r = h.run(ix.into(), cu).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(r.return_program, HAWKEYE_PROGRAM_ID, "return data must come from Hawkeye");
    r
}

fn api_view(snap: &Snapshot) -> &Value {
    &snap.manifest.api_cross_check["trader_view_after"]
}

fn api_i64(v: &Value, path: &[&str]) -> i64 {
    let mut cur = v;
    for p in path {
        cur = &cur[*p];
    }
    cur.as_i64()
        .unwrap_or_else(|| panic!("api field {path:?} missing: {cur}"))
}

fn rel_diff(a: f64, b: f64) -> f64 {
    ((a - b) / b).abs()
}

#[test]
fn view_margin_layout_identities_and_cu() {
    let (snap, mut h) = setup();
    let r = run(&mut h, create_hawkeye_view_margin_ix(snap.trader_view_accounts()), None);

    // 1. Size, magic and version, via the SDK decoder (which checks size).
    assert_eq!(r.return_data.len(), 112);
    let m: ViewMarginReturn = decode_hawkeye_return(&r.return_data, "view_margin").unwrap();
    assert!(matches!(decode_hawkeye_return_data(&r.return_data), Ok(HawkeyeReturnData::Margin(_))));
    assert_eq!(m.version, 1);
    assert!(m.position_count >= 1, "fixture trader must have an open position");

    // 2. Accounting identities (quote-only collateral account).
    assert_eq!(
        m.effective_collateral_quote_lots,
        m.collateral_quote_lots + m.discounted_unrealized_pnl_quote_lots + m.unsettled_funding_quote_lots,
        "effective = collateral + discounted uPnL + unsettled funding"
    );
    assert_eq!(
        m.free_collateral_quote_lots,
        m.effective_collateral_quote_lots - m.initial_margin_quote_lots as i64,
        "free = effective - initial"
    );
    let rf = &snap.manifest.market.risk_factors;
    for (field, bps_key) in [
        (m.maintenance_margin_quote_lots, "maintenanceBps"),
        (m.cancel_margin_quote_lots, "cancelOrderBps"),
        (m.backstop_margin_quote_lots, "backstopBps"),
        (m.high_risk_margin_quote_lots, "highRiskBps"),
    ] {
        let bps = rf[bps_key].as_u64().unwrap();
        let expect = m.initial_margin_quote_lots as u128 * bps as u128 / 10_000;
        assert!(
            (field as i128 - expect as i128).abs() <= 1,
            "{bps_key}: {field} vs initial*{bps}/1e4 = {expect}"
        );
    }
    assert_eq!(m.is_liquidatable != 0, m.effective_collateral_quote_lots < m.maintenance_margin_quote_lots as i64);

    // 3. Our fixed-offset parser equals the SDK decoder field by field.
    let ours = parse_view_margin(&r.return_program, &r.return_data).unwrap();
    assert_eq!(ours.position_count, m.position_count);
    assert_eq!(ours.collateral, m.collateral_quote_lots);
    assert_eq!(ours.effective_collateral, m.effective_collateral_quote_lots);
    assert_eq!(ours.free_collateral, m.free_collateral_quote_lots);
    assert_eq!(ours.withdrawable_collateral, m.withdrawable_collateral_quote_lots);
    assert_eq!(ours.initial_margin, m.initial_margin_quote_lots);
    assert_eq!(ours.maintenance_margin, m.maintenance_margin_quote_lots);
    assert_eq!(ours.cancel_margin, m.cancel_margin_quote_lots);
    assert_eq!(ours.backstop_margin, m.backstop_margin_quote_lots);
    assert_eq!(ours.high_risk_margin, m.high_risk_margin_quote_lots);
    assert_eq!(ours.unrealized_pnl, m.unrealized_pnl_quote_lots);
    assert_eq!(ours.discounted_unrealized_pnl, m.discounted_unrealized_pnl_quote_lots);
    assert_eq!(ours.unsettled_funding, m.unsettled_funding_quote_lots);
    assert_eq!(ours.risk_tier, m.risk_tier);
    // Tampering is rejected: wrong program id, wrong length, wrong magic.
    assert!(parse_view_margin(&PHOENIX_PROGRAM_ID, &r.return_data).is_err());
    assert!(parse_view_margin(&r.return_program, &r.return_data[..111]).is_err());
    let mut bad = r.return_data.clone();
    bad[0] ^= 1;
    assert!(parse_view_margin(&r.return_program, &bad).is_err());

    // 4. Collateral equals the trader account's own header field (same slot).
    let header = read_trader_header(&PHOENIX_PROGRAM_ID, snap.account_data("trader")).unwrap();
    assert_eq!(m.collateral_quote_lots, header.quote_lot_collateral);
    let api = api_view(&snap);
    assert_eq!(m.collateral_quote_lots, api_i64(api, &["collateralBalance", "value"]));
    let api_maint = api_i64(api, &["maintenanceMargin", "value"]) as f64;
    assert!(rel_diff(m.maintenance_margin_quote_lots as f64, api_maint) < 0.02);

    // 5. CU: Hawkeye's own consumption, single-position trader.
    let cu = r.hawkeye_compute_units.unwrap();
    assert!(cu < 25_000, "view_margin used {cu} CU");
}

#[test]
fn view_liquidation_price_matches_api_and_margin() {
    let (snap, mut h) = setup();
    let asset = snap.manifest.trader.asset_id;
    let r = run(&mut h, create_hawkeye_view_liquidation_price_ix(snap.trader_view_accounts(), asset), None);
    assert_eq!(r.return_data.len(), 56);
    let l: ViewLiquidationPriceReturn =
        decode_hawkeye_return(&r.return_data, "view_liquidation_price").unwrap();
    assert_eq!(l.version, 1);
    assert_eq!(l.asset_id, asset);
    assert!(l.liquidation_price_ticks > 0);
    // status/side semantics (ts/src/hawkeye.ts labels): found + the position's real side.
    assert_eq!(l.status, LIQ_STATUS_FOUND);
    let trader = Trader::try_from_account_bytes(snap.account_data("trader")).unwrap();
    let base = trader.positions().next().unwrap().1.base_lot_position().as_inner();
    let expected_side = if base > 0 { POSITION_SIDE_LONG } else { POSITION_SIDE_SHORT };
    assert_eq!(l.side, expected_side);
    // For a long the liquidation price is below the mark; for a short, above.
    if expected_side == POSITION_SIDE_LONG {
        assert!(l.liquidation_price_ticks < l.mark_price_ticks);
    } else {
        assert!(l.liquidation_price_ticks > l.mark_price_ticks);
    }

    let ours = parse_view_liquidation_price(&r.return_program, &r.return_data).unwrap();
    assert_eq!(ours.liquidation_price_ticks, l.liquidation_price_ticks);
    assert_eq!(ours.mark_price_ticks, l.mark_price_ticks);
    assert_eq!(ours.side, l.side);
    assert_eq!(ours.status, l.status);
    assert_eq!(ours.entry_price_quote_lots_per_base_lot, l.entry_price_quote_lots_per_base_lot);
    assert_eq!(ours.effective_collateral, l.effective_collateral_quote_lots);
    assert_eq!(ours.maintenance_margin, l.maintenance_margin_quote_lots);

    // Same snapshot => same effective collateral / maintenance as view_margin.
    let rm = run(&mut h, create_hawkeye_view_margin_ix(snap.trader_view_accounts()), None);
    let m: ViewMarginReturn = decode_hawkeye_return(&rm.return_data, "view_margin").unwrap();
    assert_eq!(l.effective_collateral_quote_lots, m.effective_collateral_quote_lots);
    assert_eq!(l.maintenance_margin_quote_lots, m.maintenance_margin_quote_lots);

    // Liquidation price vs the public API estimate.
    let api = api_view(&snap);
    let pos = api["positions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["symbol"] == snap.manifest.trader.symbol.as_str())
        .unwrap();
    let dec = pos["liquidationPrice"]["decimals"].as_i64().unwrap() as i32;
    let api_liq = pos["liquidationPrice"]["value"].as_f64().unwrap() / 10f64.powi(dec);
    let ours_usd = snap.ticks_to_usd(l.liquidation_price_ticks);
    assert!(
        rel_diff(ours_usd, api_liq) < 0.001,
        "Hawkeye liq {ours_usd} vs API {api_liq}"
    );
    // Mark vs API mark price (fetched a few seconds after the snapshot).
    let api_mark = snap.manifest.api_cross_check["mark_price"]["markPrice"]["price"].as_f64().unwrap();
    assert!(rel_diff(snap.ticks_to_usd(l.mark_price_ticks), api_mark) < 0.01);
    assert!(r.hawkeye_compute_units.unwrap() < 40_000);
}

#[test]
fn view_margin_for_asset_matches_trader_account() {
    let (snap, mut h) = setup();
    let asset = snap.manifest.trader.asset_id;
    let r = run(&mut h, create_hawkeye_view_margin_for_asset_ix(snap.trader_view_accounts(), asset), None);
    let a: ViewAssetReturn = decode_hawkeye_return(&r.return_data, "view_margin_for_asset").unwrap();
    assert_eq!(a.asset_id, asset);
    assert_eq!(a.has_position_or_orders, 1);

    // Base lots equal the position stored in the trader account itself.
    let trader = Trader::try_from_account_bytes(snap.account_data("trader")).unwrap();
    let (asset_key, pos) = trader.positions().next().expect("one position");
    assert_eq!(asset_key as u32, asset);
    let math = pos.to_math_position();
    assert_eq!(a.base_lots, math.base_lot_position.as_inner());
    assert_eq!(a.virtual_quote_lots, math.virtual_quote_lot_position.as_inner());
    assert_eq!(
        a.unrealized_pnl_quote_lots,
        a.position_value_quote_lots + a.virtual_quote_lots,
        "uPnL = position value + virtual quote position"
    );
    assert!(r.hawkeye_compute_units.unwrap() < 40_000);
}

#[test]
fn view_bbo_and_funding_decode() {
    let (snap, mut h) = setup();
    let r = run(&mut h, create_hawkeye_view_bbo_ix(snap.bbo_view_accounts()), Some(1_400_000));
    let b: ViewBboReturn = decode_hawkeye_return(&r.return_data, "view_bbo").unwrap();
    let (bid, ask) = (b.best_bid_ticks().unwrap(), b.best_ask_ticks().unwrap());
    assert!(bid < ask, "bid {bid} ask {ask}");
    assert!(b.mark_price_last_updated_slot <= snap.manifest.snapshot.slot);

    let asset = snap.manifest.trader.asset_id;
    let rf = run(&mut h, create_hawkeye_view_funding_ix(snap.trader_view_accounts(), asset), None);
    let f: ViewFundingReturn = decode_hawkeye_return(&rf.return_data, "view_funding").unwrap();
    assert_eq!(f.asset_id, asset);
}

#[test]
fn trader_header_binding_matches_manifest() {
    let snap = Snapshot::load().unwrap_or_else(|e| panic!("{e}"));
    let header = read_trader_header(&PHOENIX_PROGRAM_ID, snap.account_data("trader")).unwrap();
    let t = &snap.manifest.trader;
    assert_eq!(header.authority, pk(t.authority.as_deref().unwrap()));
    assert_eq!(Some(header.trader_pda_index), t.trader_pda_index);
    assert_eq!(Some(header.trader_subaccount_index), t.trader_subaccount_index);
    // The account really is the Phoenix PDA ["trader", authority, [pda_index, subaccount_index]].
    let (expected, _bump) = solana_pubkey::Pubkey::find_program_address(
        &[b"trader", header.authority.as_ref(), &[header.trader_pda_index, header.trader_subaccount_index]],
        &PHOENIX_PROGRAM_ID,
    );
    assert_eq!(expected, snap.account_pubkey("trader"));
    // Wrong owner is rejected.
    assert!(read_trader_header(&HAWKEYE_PROGRAM_ID, snap.account_data("trader")).is_err());
}

/// Runs every view once and writes results/hawkeye_views.json (CU, decoded fields).
#[test]
fn report() {
    let (snap, mut h) = setup();
    let asset = snap.manifest.trader.asset_id;
    let mut out = serde_json::Map::new();

    let r = run(&mut h, create_hawkeye_view_margin_ix(snap.trader_view_accounts()), None);
    let m: ViewMarginReturn = decode_hawkeye_return(&r.return_data, "view_margin").unwrap();
    out.insert("view_margin".into(), json!({
        "hawkeye_cu": r.hawkeye_compute_units, "tx_cu": r.tx_compute_units,
        "return_len": r.return_data.len(), "return_hex": hex(&r.return_data),
        "decoded": m,
        "usd": {
            "collateral": snap.quote_lots_to_usd(m.collateral_quote_lots),
            "effective_collateral": snap.quote_lots_to_usd(m.effective_collateral_quote_lots),
            "maintenance_margin": snap.quote_lots_to_usd(m.maintenance_margin_quote_lots as i64),
            "unrealized_pnl": snap.quote_lots_to_usd(m.unrealized_pnl_quote_lots),
        }
    }));

    let r = run(&mut h, create_hawkeye_view_liquidation_price_ix(snap.trader_view_accounts(), asset), None);
    let l: ViewLiquidationPriceReturn = decode_hawkeye_return(&r.return_data, "view_liquidation_price").unwrap();
    out.insert("view_liquidation_price".into(), json!({
        "hawkeye_cu": r.hawkeye_compute_units, "tx_cu": r.tx_compute_units,
        "return_len": r.return_data.len(), "return_hex": hex(&r.return_data),
        "decoded": l,
        "usd": {
            "liquidation_price": snap.ticks_to_usd(l.liquidation_price_ticks),
            "mark_price": snap.ticks_to_usd(l.mark_price_ticks),
        }
    }));

    let r = run(&mut h, create_hawkeye_view_margin_for_asset_ix(snap.trader_view_accounts(), asset), None);
    let a: ViewAssetReturn = decode_hawkeye_return(&r.return_data, "view_margin_for_asset").unwrap();
    out.insert("view_margin_for_asset".into(), json!({
        "hawkeye_cu": r.hawkeye_compute_units, "tx_cu": r.tx_compute_units,
        "return_len": r.return_data.len(), "decoded": a,
    }));

    let r = run(&mut h, create_hawkeye_view_funding_ix(snap.trader_view_accounts(), asset), None);
    let f: ViewFundingReturn = decode_hawkeye_return(&r.return_data, "view_funding").unwrap();
    out.insert("view_funding".into(), json!({
        "hawkeye_cu": r.hawkeye_compute_units, "tx_cu": r.tx_compute_units,
        "return_len": r.return_data.len(), "decoded": f,
    }));

    let r = run(&mut h, create_hawkeye_view_bbo_ix(snap.bbo_view_accounts()), Some(1_400_000));
    let b: ViewBboReturn = decode_hawkeye_return(&r.return_data, "view_bbo").unwrap();
    out.insert("view_bbo".into(), json!({
        "hawkeye_cu": r.hawkeye_compute_units, "tx_cu_incl_compute_budget_ix": r.tx_compute_units,
        "return_len": r.return_data.len(), "decoded": b,
        "usd": {
            "best_bid": b.best_bid_ticks().map(|t| snap.ticks_to_usd(t)),
            "best_ask": b.best_ask_ticks().map(|t| snap.ticks_to_usd(t)),
            "mark": snap.ticks_to_usd(b.mark_price_ticks),
            "index": snap.ticks_to_usd(b.index_price_ticks),
        }
    }));

    let report = json!({
        "about": "Mainnet Hawkeye bytecode executed in LiteSVM 0.16.0 against a one-slot mainnet snapshot. CU = units charged to Hawkeye as a top-level instruction.",
        "snapshot_slot": snap.manifest.snapshot.slot,
        "snapshot_block_time": snap.manifest.snapshot.block_time,
        "hawkeye_last_deploy_slot": snap.manifest.programs["hawkeye"].last_deploy_slot,
        "hawkeye_elf_sha256": snap.manifest.programs["hawkeye"].sha256,
        "phoenix_last_deploy_slot": snap.manifest.programs["phoenix"].last_deploy_slot,
        "phoenix_elf_sha256": snap.manifest.programs["phoenix"].sha256,
        "market": snap.manifest.market.symbol,
        "views": out,
    });
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("results/hawkeye_views.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).unwrap();
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
