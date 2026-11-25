//! The spike scenario. Everything is deterministic (fixed clock, fixed keypairs,
//! fixed market ids), so `golden.json` is reproducible bit-for-bit.

use serde_json::{json, Map, Value};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::env::{ata, create_ata_idempotent_ix, test_keypair, Env, TxOutcome, PM_AMM_ID, T0, USDC_MINT};
use crate::pm_ix::{self, MarketKeys};
use crate::vendored::ix_math::{self, Direction};
use crate::vendored::market::{bits_to_f64, LpPosition, Market};
use crate::vendored::pm_math;

pub const USDC: u64 = 1_000_000;

// ---------------------------------------------------------------------------
// state helpers
// ---------------------------------------------------------------------------
pub fn market_state(env: &Env, k: &MarketKeys) -> Market {
    Market::decode(&env.svm.get_account(&k.market).expect("market missing").data)
}

pub fn lp_state(env: &Env, k: &MarketKeys, owner: &Address) -> Option<LpPosition> {
    env.svm.get_account(&k.lp_position(owner)).filter(|a| a.data.len() >= 145).map(|a| LpPosition::decode(&a.data))
}

fn empty_lp() -> LpPosition {
    LpPosition {
        owner: [0; 32],
        market: [0; 32],
        shares: 0,
        collateral_deposited: 0,
        yes_per_share_checkpoint: 0,
        no_per_share_checkpoint: 0,
        bump: 0,
        excess_yes: 0,
        excess_no: 0,
    }
}

/// Compare the numeric LP fields (owner/market/bump are set by the program).
fn lp_numeric_eq(a: &LpPosition, b: &LpPosition) -> bool {
    a.shares == b.shares
        && a.collateral_deposited == b.collateral_deposited
        && a.yes_per_share_checkpoint == b.yes_per_share_checkpoint
        && a.no_per_share_checkpoint == b.no_per_share_checkpoint
        && a.excess_yes == b.excess_yes
        && a.excess_no == b.excess_no
}

fn s<T: ToString>(v: T) -> Value {
    Value::String(v.to_string())
}

/// Market as JSON: every integer field as a decimal string (u128 fields are the raw
/// I80F48 bits), plus `*_f64` approximations for humans.
pub fn market_json(m: &Market) -> Value {
    json!({
        "market_id": s(m.market_id),
        "start_ts": s(m.start_ts),
        "end_ts": s(m.end_ts),
        "l_zero_bits": s(m.l_zero),
        "reserve_yes_bits": s(m.reserve_yes),
        "reserve_no_bits": s(m.reserve_no),
        "last_accrual_ts": s(m.last_accrual_ts),
        "cum_yes_per_share_bits": s(m.cum_yes_per_share),
        "cum_no_per_share_bits": s(m.cum_no_per_share),
        "total_yes_distributed": s(m.total_yes_distributed),
        "total_no_distributed": s(m.total_no_distributed),
        "total_lp_shares_bits": s(m.total_lp_shares),
        "resolved": m.resolved,
        "winning_side": m.winning_side,
        "initial_price_bps": m.initial_price_bps,
        "unclaimed_excess_yes": s(m.unclaimed_excess_yes),
        "unclaimed_excess_no": s(m.unclaimed_excess_no),
        "approx": {
            "l_zero": bits_to_f64(m.l_zero),
            "reserve_yes": bits_to_f64(m.reserve_yes),
            "reserve_no": bits_to_f64(m.reserve_no),
            "total_lp_shares": bits_to_f64(m.total_lp_shares),
            "cum_yes_per_share": bits_to_f64(m.cum_yes_per_share),
            "cum_no_per_share": bits_to_f64(m.cum_no_per_share),
        }
    })
}

pub fn lp_json(l: &LpPosition) -> Value {
    json!({
        "shares_bits": s(l.shares),
        "collateral_deposited": s(l.collateral_deposited),
        "yes_per_share_checkpoint_bits": s(l.yes_per_share_checkpoint),
        "no_per_share_checkpoint_bits": s(l.no_per_share_checkpoint),
        "excess_yes": s(l.excess_yes),
        "excess_no": s(l.excess_no),
        "approx": {"shares": bits_to_f64(l.shares)}
    })
}

/// Spot price as the program would see it at `now` (after accrual), LUT CDF.
pub fn spot_price(m: &Market, now: i64) -> Option<f64> {
    if m.l_zero == 0 || m.resolved || now >= m.end_ts {
        return None;
    }
    ix_math::fresh_price_lut(m, now).ok().map(|p| p.to_num::<f64>())
}

// ---------------------------------------------------------------------------
// actors
// ---------------------------------------------------------------------------
pub struct Actor {
    pub kp: Keypair,
    pub usdc: Address,
}

impl Actor {
    pub fn new(env: &mut Env, label: &str, sol: u64, usdc: u64) -> Actor {
        let kp = test_keypair(label);
        env.fund(&kp.pubkey(), sol * 1_000_000_000);
        let a = env.give_usdc(&kp.pubkey(), usdc);
        Actor { kp, usdc: a }
    }
    pub fn key(&self) -> Address {
        self.kp.pubkey()
    }
    pub fn yes(&self, k: &MarketKeys) -> Address {
        ata(&self.key(), &k.yes_mint)
    }
    pub fn no(&self, k: &MarketKeys) -> Address {
        ata(&self.key(), &k.no_mint)
    }
}

/// Create YES and NO ATAs for `who` through the real ATA program.
pub fn create_outcome_atas(env: &mut Env, payer: &Keypair, who: &Address, k: &MarketKeys) -> TxOutcome {
    let ixs = [create_ata_idempotent_ix(&payer.pubkey(), who, &k.yes_mint), create_ata_idempotent_ix(&payer.pubkey(), who, &k.no_mint)];
    let o = env.send(&ixs, payer, &[]);
    assert!(o.ok, "ATA creation failed: {:?} {:?}", o.error, o.logs);
    o
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Balances {
    pub user_usdc: u64,
    pub user_yes: u64,
    pub user_no: u64,
    pub vault: u64,
    pub dao: u64,
    pub creator: u64,
    pub yes_supply: u64,
    pub no_supply: u64,
}

pub fn balances(env: &Env, k: &MarketKeys, user: &Actor, creator_usdc: &Address) -> Balances {
    Balances {
        user_usdc: env.token_balance(&user.usdc),
        user_yes: env.token_balance(&user.yes(k)),
        user_no: env.token_balance(&user.no(k)),
        vault: env.token_balance(&k.vault),
        dao: env.token_balance(&env.dao_usdc),
        creator: env.token_balance(creator_usdc),
        yes_supply: env.mint_supply(&k.yes_mint),
        no_supply: env.mint_supply(&k.no_mint),
    }
}

fn delta(a: u64, b: u64) -> Value {
    s(b as i128 - a as i128)
}

pub fn balance_deltas(a: &Balances, b: &Balances) -> Value {
    json!({
        "user_usdc": delta(a.user_usdc, b.user_usdc),
        "user_yes": delta(a.user_yes, b.user_yes),
        "user_no": delta(a.user_no, b.user_no),
        "vault_usdc": delta(a.vault, b.vault),
        "dao_usdc": delta(a.dao, b.dao),
        "creator_usdc": delta(a.creator, b.creator),
        "yes_supply": delta(a.yes_supply, b.yes_supply),
        "no_supply": delta(a.no_supply, b.no_supply),
    })
}

fn clock_json(env: &Env) -> Value {
    let c: solana_clock::Clock = env.svm.get_sysvar();
    json!({"unix_timestamp": s(c.unix_timestamp), "slot": s(c.slot), "t_minus_T0": c.unix_timestamp - T0})
}

fn cu_json(o: &TxOutcome) -> Value {
    json!({"pm_amm_ix": o.program_cu, "tx_total": o.tx_cu})
}

fn err_json(o: &TxOutcome) -> Value {
    json!({"ok": o.ok, "error": o.error, "custom_code": o.custom_code, "failed_ix_index": o.failed_ix_index,
           "log_tail": o.logs.iter().rev().take(4).rev().cloned().collect::<Vec<_>>()})
}

// ---------------------------------------------------------------------------
// recorder
// ---------------------------------------------------------------------------
#[derive(Default)]
pub struct Recorder {
    pub golden: Vec<Value>,
    pub cu_rows: Vec<Value>,
    pub mismatches: Vec<String>,
}

impl Recorder {
    fn cu(&mut self, label: &str, o: &TxOutcome, note: &str) {
        self.cu_rows.push(json!({"op": label, "pm_amm_ix_cu": o.program_cu, "tx_cu": o.tx_cu, "note": note}));
    }
}

/// Run `ix` (one pm-AMM instruction) and record a golden vector, checking the
/// on-chain post-state against the vendored host math.
#[allow(clippy::too_many_arguments)]
fn run_vector(
    env: &mut Env,
    rec: &mut Recorder,
    id: &str,
    instruction: &str,
    args: Value,
    k: &MarketKeys,
    actor: &Actor,
    lp_owner: Option<&Address>,
    creator_usdc: &Address,
    ixs: &[solana_instruction::Instruction],
    extra_signers: &[&Keypair],
    predict: &dyn Fn(&mut Market, &mut LpPosition, i64) -> Result<Value, crate::vendored::PmAmmError>,
) -> (TxOutcome, Value) {
    let now = env.now();
    let pre_m = market_state(env, k);
    let pre_lp = lp_owner.and_then(|o| lp_state(env, k, o));
    let pre_b = balances(env, k, actor, creator_usdc);
    let mut pred_m = pre_m.clone();
    let mut pred_lp = pre_lp.clone().unwrap_or_else(empty_lp);
    let pred = predict(&mut pred_m, &mut pred_lp, now);
    let o = env.send(ixs, &actor.kp, extra_signers);
    let post_m = market_state(env, k);
    let post_lp = lp_owner.and_then(|o| lp_state(env, k, o));
    let post_b = balances(env, k, actor, creator_usdc);
    let mut v = Map::new();
    v.insert("id".into(), json!(id));
    v.insert("instruction".into(), json!(instruction));
    v.insert("clock".into(), clock_json(env));
    v.insert("args".into(), args);
    v.insert("pre".into(), json!({"market": market_json(&pre_m), "lp": pre_lp.as_ref().map(lp_json)}));
    v.insert("cu".into(), cu_json(&o));
    if o.ok {
        v.insert("post".into(), json!({"market": market_json(&post_m), "lp": post_lp.as_ref().map(lp_json)}));
        v.insert("token_deltas".into(), balance_deltas(&pre_b, &post_b));
        let market_match = post_m == pred_m;
        let lp_match = match (&post_lp, lp_owner) {
            (Some(l), Some(_)) => lp_numeric_eq(l, &pred_lp),
            (None, Some(_)) => pred_lp.shares == 0, // position closed
            _ => true,
        };
        let pred_ok = pred.as_ref().map(|p| p.clone()).unwrap_or_else(|e| json!({"host_error": format!("{e:?}")}));
        let amounts_match = check_amounts(&pred_ok, &pre_b, &post_b);
        let bit_exact = market_match && lp_match && amounts_match && pred.is_ok();
        if !bit_exact {
            rec.mismatches.push(format!(
                "{id}: market_match={market_match} lp_match={lp_match} amounts_match={amounts_match} pred={pred_ok}"
            ));
        }
        v.insert("host_prediction".into(), pred_ok);
        v.insert("host_math_bit_exact".into(), json!(bit_exact));
    } else {
        v.insert("result".into(), err_json(&o));
        let pred_err = match &pred {
            Err(e) => json!(*e as u32),
            Ok(_) => Value::Null,
        };
        v.insert("host_predicted_error".into(), pred_err);
    }
    let v = Value::Object(v);
    rec.golden.push(v.clone());
    (o, v)
}

/// Predictions carry the token amounts the program must move; compare them with
/// the observed balance deltas where they apply.
fn check_amounts(pred: &Value, a: &Balances, b: &Balances) -> bool {
    let g = |k: &str| pred.get(k).and_then(|x| x.as_str()).map(|x| x.parse::<i128>().unwrap());
    let d = |x: u64, y: u64| y as i128 - x as i128;
    let mut ok = true;
    if let Some(v) = g("expect_user_yes_delta") {
        ok &= v == d(a.user_yes, b.user_yes);
    }
    if let Some(v) = g("expect_user_no_delta") {
        ok &= v == d(a.user_no, b.user_no);
    }
    if let Some(v) = g("expect_user_usdc_delta") {
        ok &= v == d(a.user_usdc, b.user_usdc);
    }
    if let Some(v) = g("expect_dao_delta") {
        ok &= v == d(a.dao, b.dao);
    }
    if let Some(v) = g("expect_creator_delta") {
        ok &= v == d(a.creator, b.creator);
    }
    if let Some(v) = g("expect_vault_delta") {
        ok &= v == d(a.vault, b.vault);
    }
    ok
}

pub fn guards_now(env: &Env, k: &MarketKeys) -> ix_math::Guards {
    ix_math::Guards { yes_supply: env.mint_supply(&k.yes_mint), no_supply: env.mint_supply(&k.no_mint), vault_amount: env.token_balance(&k.vault) }
}

fn swap_prediction(m: &mut Market, now: i64, dir: Direction, amount: u64, min_out: u64, creator_present: bool, g: Option<&ix_math::Guards>) -> Result<Value, crate::vendored::PmAmmError> {
    let (r, gi) = ix_math::swap_guarded(m, now, dir, amount, min_out, g)?;
    let (uy, un, uu, vault, dao, creator): (i128, i128, i128, i128, i128, i128) = match dir {
        Direction::UsdcToYes | Direction::UsdcToNo => {
            let user_pays = r.swap_in as i128 + r.dao_cut as i128 + if creator_present { r.creator_cut as i128 } else { 0 };
            let tok = r.output_u64 as i128;
            let (y, n) = if dir == Direction::UsdcToYes { (tok, 0) } else { (0, tok) };
            (y, n, -user_pays, r.swap_in as i128, r.dao_cut as i128, if creator_present { r.creator_cut as i128 } else { 0 })
        }
        Direction::YesToUsdc | Direction::NoToUsdc => {
            let to_user = r.output_u64.saturating_sub(r.fee_out) as i128 + if creator_present { 0 } else { r.creator_cut as i128 };
            let (y, n) = if dir == Direction::YesToUsdc { (-(amount as i128), 0) } else { (0, -(amount as i128)) };
            let vault_out = to_user + r.dao_cut as i128 + if creator_present { r.creator_cut as i128 } else { 0 };
            (y, n, to_user, -vault_out, r.dao_cut as i128, if creator_present { r.creator_cut as i128 } else { 0 })
        }
        Direction::YesToNo => (-(amount as i128), r.output_u64 as i128, 0, 0, 0, 0),
        Direction::NoToYes => (r.output_u64 as i128, -(amount as i128), 0, 0, 0, 0),
    };
    Ok(json!({
        "fee_in": s(r.fee_in), "swap_in": s(r.swap_in), "output_floor": s(r.output_u64), "fee_out": s(r.fee_out),
        "user_receives_net": s(r.user_receives), "dao_cut": s(r.dao_cut), "creator_cut": s(r.creator_cut),
        "x_new_bits": s(r.x_new_bits), "y_new_bits": s(r.y_new_bits), "price_after_lut_bits": s(r.price_new_bits),
        "price_after": bits_to_f64(r.price_new_bits as u128),
        "expect_user_yes_delta": s(uy), "expect_user_no_delta": s(un), "expect_user_usdc_delta": s(uu),
        "expect_vault_delta": s(vault), "expect_dao_delta": s(dao),
        // creator_usdc = None is only allowed when the signer IS market.authority, so the
        // "creator" account observed by the harness is the user's own USDC account.
        "expect_creator_delta": s(if creator_present { creator } else { uu }),
        "solvency_guard": gi.map(|g| json!({"owed_yes": s(g.owed_yes), "owed_no": s(g.owed_no), "post_vault": s(g.post_vault)})),
    }))
}

// ---------------------------------------------------------------------------
// the full spike
// ---------------------------------------------------------------------------
pub struct SpikeOutput {
    pub report: Value,
    pub golden: Value,
    pub mismatches: Vec<String>,
}

pub const LIFECYCLE_MARKET_ID: u64 = 0x0000_A1B2_C3D4_E5F6; // < 2^48, fixed for reproducibility
pub const LIFECYCLE_DURATION: i64 = 52 * 3600; // a weekend window
pub const LIFECYCLE_SEED_BPS: u16 = 1_000; // a 10% "close-below" rung
pub const LIFECYCLE_SEED_USDC: u64 = 1_000 * USDC;

pub fn run() -> SpikeOutput {
    let mut rec = Recorder::default();
    let mut report = Map::new();
    let mut env = Env::new();

    let creator = Actor::new(&mut env, "creator", 100, 100_000 * USDC);
    let trader = Actor::new(&mut env, "trader", 10, 10_000 * USDC);
    let lp2 = Actor::new(&mut env, "lp2-synthetic-mint", 10, 10_000 * USDC);
    let lp3 = Actor::new(&mut env, "lp3-passive", 10, 10_000 * USDC);
    let outsider = Actor::new(&mut env, "outsider", 10, 1_000 * USDC);
    let creator_usdc = creator.usdc;

    report.insert(
        "environment".into(),
        json!({
            "litesvm": "0.16.0 (agave 4.2.2 crates; litesvm mainnet feature set; raise_cpi_nesting_limit_to_8 NOT active, p-token active)",
            "programs": {
                "pm_amm": "spikes/pm-amm/pm_amm.so (mainnet ProgramData slot 457158853, sha256 cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457)",
                "spl_token": "spikes/pm-amm/deps/spl_token.so (mainnet Tokenkeg, p-token, deploy slot 419472000)",
                "ata": "spikes/pm-amm/deps/spl_associated_token_account.so (mainnet, BPFLoader2)",
                "metaplex": "spikes/pm-amm/deps/mpl_token_metadata.so (mainnet, deploy slot 380725176)"
            },
            "clock_T0_unix": T0,
            "usdc_mint": USDC_MINT.to_string(),
            "dao_usdc_ata": env.dao_usdc.to_string(),
            "actors": {
                "creator(market.authority, LP)": creator.key().to_string(),
                "trader": trader.key().to_string(),
                "lp2": lp2.key().to_string(),
                "lp3": lp3.key().to_string(),
                "outsider": outsider.key().to_string()
            }
        }),
    );

    // ---------------- lifecycle market ----------------
    // initialize_market + first deposit_liquidity in ONE transaction (same Clock):
    // see `first_deposit_gap_experiment` for why this is mandatory at skewed prices.
    let k = MarketKeys::derive(LIFECYCLE_MARKET_ID, USDC_MINT);
    let end_ts = T0 + LIFECYCLE_DURATION;
    let amt = LIFECYCLE_SEED_USDC;
    let lam0 = env.lamports(&creator.key());
    let pre_b = balances(&env, &k, &creator, &creator_usdc);
    let o = env.send(
        &[
            pm_ix::initialize_market(&creator.key(), &k, end_ts, "SOL<=66 2026-11-21T04Z", LIFECYCLE_SEED_BPS),
            pm_ix::deposit_liquidity(&creator.key(), &k, &creator.usdc, amt),
        ],
        &creator.kp,
        &[],
    );
    assert!(o.ok, "initialize_market + deposit failed: {:?}\n{}", o.error, o.logs.join("\n"));
    rec.cu("initialize_market + deposit_liquidity(first) in one tx", &o, "pm_amm_ix_cu = [initialize_market, deposit_liquidity]; init CPIs Metaplex x2");
    let lam1 = env.lamports(&creator.key());
    let mut rent = Map::new();
    let mut rent_total = 0u64;
    for (name, addr) in [
        ("market", k.market),
        ("yes_mint", k.yes_mint),
        ("no_mint", k.no_mint),
        ("vault", k.vault),
        ("yes_metadata", k.yes_metadata),
        ("no_metadata", k.no_metadata),
        ("lp_position(refundable on full withdraw)", k.lp_position(&creator.key())),
    ] {
        let a = env.svm.get_account(&addr).unwrap();
        rent_total += a.lamports;
        rent.insert(name.into(), json!({"lamports": a.lamports, "data_len": a.data.len(), "owner": a.owner.to_string()}));
    }
    let m1 = market_state(&env, &k);
    // Host prediction for the deposit part: rebuild the post-initialize state.
    let mut m_init = m1.clone();
    m_init.l_zero = 0;
    m_init.reserve_yes = 0;
    m_init.reserve_no = 0;
    m_init.total_lp_shares = 0;
    m_init.unclaimed_excess_yes = 0;
    m_init.unclaimed_excess_no = 0;
    m_init.last_accrual_ts = m1.start_ts;
    let mut pred_m = m_init.clone();
    let mut pred_lp = empty_lp();
    let dep = ix_math::deposit(&mut pred_m, &mut pred_lp, T0, amt).expect("host deposit");
    let lp1 = lp_state(&env, &k, &creator.key()).unwrap();
    let init_exact = pred_m == m1 && lp_numeric_eq(&lp1, &pred_lp);
    if !init_exact {
        rec.mismatches.push("initialize_market+deposit: host prediction differs".into());
    }
    let post_b = balances(&env, &k, &creator, &creator_usdc);
    report.insert(
        "initialize_market".into(),
        json!({
            "market_id": LIFECYCLE_MARKET_ID, "market": k.market.to_string(), "end_ts": end_ts,
            "accounts_created": rent,
            "rent_lamports_total": rent_total,
            "authority_lamports_spent_incl_tx_fee": lam0 - lam1,
            "tx_fee_lamports": o.fee_lamports,
            "market_state_after_first_deposit": market_json(&m1),
            "lp_after_first_deposit": lp_json(&lp1),
            "cu": cu_json(&o),
            "host_math_bit_exact": init_exact
        }),
    );
    rec.golden.push(json!({
        "id": "initialize_market+deposit_liquidity/first/creator", "instruction": "initialize_market+deposit_liquidity", "clock": clock_json(&env),
        "args": {"market_id": s(LIFECYCLE_MARKET_ID), "end_ts": s(end_ts), "name": "SOL<=66 2026-11-21T04Z", "initial_price_bps": LIFECYCLE_SEED_BPS, "amount": s(amt)},
        "pre": {"market": Value::Null, "market_after_initialize_reconstructed": market_json(&m_init)},
        "post": {"market": market_json(&m1), "lp": lp_json(&lp1)},
        "token_deltas": balance_deltas(&pre_b, &post_b),
        "host_prediction": {"new_shares_bits": s(dep.new_shares_bits), "excess_yes": s(dep.excess_yes), "excess_no": s(dep.excess_no)},
        "cu": cu_json(&o), "host_math_bit_exact": init_exact
    }));

    // suggest_l_zero (view; emits the program's only event)
    let o = env.send(&[pm_ix::suggest_l_zero(&k, 1_000 * USDC, 8_000)], &creator.kp, &[]);
    rec.cu("suggest_l_zero", &o, "view-only; emits LZeroSuggestion via sol_log_data");
    report.insert(
        "suggest_l_zero_event".into(),
        json!({"ok": o.ok, "program_data_logs": o.logs.iter().filter(|l| l.starts_with("Program data:")).cloned().collect::<Vec<_>>()}),
    );
    env.set_time(T0 + 30);

    // passive LP (claims residuals after resolution)
    let (o, _) = run_vector(
        &mut env, &mut rec, "deposit_liquidity/follow-up/lp3", "deposit_liquidity", json!({"amount": s(200 * USDC)}),
        &k, &lp3, Some(&lp3.key()), &creator_usdc,
        &[pm_ix::deposit_liquidity(&lp3.key(), &k, &lp3.usdc, 200 * USDC)], &[],
        &|m, lp, now| {
            let d = ix_math::deposit(m, lp, now, 200 * USDC)?;
            Ok(json!({"new_shares_bits": s(d.new_shares_bits), "excess_yes": s(d.excess_yes), "excess_no": s(d.excess_no),
                      "expect_user_usdc_delta": s(-((200 * USDC) as i128)), "expect_vault_delta": s(200 * USDC)}))
        },
    );
    assert!(o.ok, "follow-up deposit failed: {:?}", o.error);
    rec.cu("deposit_liquidity (follow-up)", &o, "keeps price; shares ∝ L_0 increment");

    // outcome ATAs (the swap requires user_collateral, user_yes AND user_no in every direction)
    for a in [&trader, &creator, &lp2, &lp3, &outsider] {
        let o = create_outcome_atas(&mut env, &trader.kp, &a.key(), &k);
        if a.key() == trader.key() {
            rec.cu("ATA CreateIdempotent x2 (YES+NO)", &o, "tx_cu covers both ATA creations; payer funds 2 x 2,039,280 lamports");
        }
    }

    // ---------------- swaps, all 6 directions ----------------
    env.set_time(T0 + 60);
    let mut swaps = Vec::new();
    let plan: Vec<(Direction, u64)> = vec![
        (Direction::UsdcToYes, 100 * USDC),
        (Direction::UsdcToNo, 50 * USDC),
        (Direction::YesToNo, 20 * USDC),
        (Direction::NoToYes, 20 * USDC),
        (Direction::YesToUsdc, 30 * USDC),
        (Direction::NoToUsdc, 10 * USDC),
    ];
    for (dir, amount) in plan {
        let pre = market_state(&env, &k);
        let price_before = spot_price(&pre, env.now());
        let id = format!("swap/{}/{}@T0+60", dir.name(), amount);
        let g = guards_now(&env, &k);
        let ix = pm_ix::swap(&trader.key(), &k, &trader.usdc, &trader.yes(&k), &trader.no(&k), &env.dao_usdc.clone(), Some(&creator_usdc), dir, amount, 0);
        let (o, v) = run_vector(
            &mut env, &mut rec, &id, "swap", json!({"direction": dir.name(), "amount_in": s(amount), "min_output": "0", "creator_usdc": "present"}),
            &k, &trader, None, &creator_usdc, &[ix], &[],
            &move |m, _lp, now| swap_prediction(m, now, dir, amount, 0, true, Some(&g)),
        );
        assert!(o.ok, "swap {} failed: {:?}\n{}", dir.name(), o.error, o.logs.join("\n"));
        rec.cu(&format!("swap {}", dir.name()), &o, "creator_usdc present");
        let post = market_state(&env, &k);
        swaps.push(json!({
            "direction": dir.name(), "amount_in": amount, "cu_pm_amm": o.program_cu, "cu_tx": o.tx_cu,
            "price_before": price_before, "price_after": spot_price(&post, env.now()),
            "reserves_before": {"yes": bits_to_f64(pre.reserve_yes), "no": bits_to_f64(pre.reserve_no)},
            "reserves_after": {"yes": bits_to_f64(post.reserve_yes), "no": bits_to_f64(post.reserve_no)},
            "token_deltas": v["token_deltas"].clone(),
            "host_math_bit_exact": v["host_math_bit_exact"].clone(),
        }));
    }
    // creator swaps on its own market with creator_usdc = None (keeps the creator 1%)
    {
        let dir = Direction::UsdcToYes;
        let amount = 10 * USDC;
        let g = guards_now(&env, &k);
        let ix = pm_ix::swap(&creator.key(), &k, &creator.usdc, &creator.yes(&k), &creator.no(&k), &env.dao_usdc.clone(), None, dir, amount, 0);
        let (o, v) = run_vector(
            &mut env, &mut rec, "swap/UsdcToYes/creator_usdc=None@T0+60", "swap",
            json!({"direction": dir.name(), "amount_in": s(amount), "min_output": "0", "creator_usdc": "None (signer == market.authority)"}),
            &k, &creator, None, &creator_usdc, &[ix], &[],
            &move |m, _lp, now| swap_prediction(m, now, dir, amount, 0, false, Some(&g)),
        );
        assert!(o.ok, "creator swap failed: {:?}", o.error);
        rec.cu("swap UsdcToYes (authority, creator_usdc=None)", &o, "authority keeps its 1% creator cut");
        swaps.push(json!({"direction": "UsdcToYes (signer = market.authority, creator_usdc None)", "amount_in": amount,
                          "cu_pm_amm": o.program_cu, "token_deltas": v["token_deltas"].clone(), "host_math_bit_exact": v["host_math_bit_exact"].clone()}));
    }
    report.insert("swaps".into(), Value::Array(swaps));

    // ---------------- time decay: stale stored quote vs fresh quote ----------------
    env.set_time(T0 + 6 * 3600);
    report.insert("stale_quote_demo".into(), stale_quote_demo(&env, &k, &trader, &creator_usdc));

    // permissionless accrue
    let (o, _) = run_vector(
        &mut env, &mut rec, "accrue@T0+6h", "accrue", json!({}), &k, &outsider, None, &creator_usdc,
        &[pm_ix::accrue(&k)], &[],
        &|m, _lp, now| {
            let r = ix_math::accrue(m, now)?;
            Ok(json!({"yes_released_bits": s(r.yes_released.to_bits()), "no_released_bits": s(r.no_released.to_bits())}))
        },
    );
    assert!(o.ok);
    rec.cu("accrue (permissionless)", &o, "6h of decay");

    // ---------------- quote grid (simulate only; rescaling golden vectors) ----------------
    // The quoter holds both outcome tokens (bought fee-free via deposit+withdraw below).
    let (synthetic, quoter_ok) = synthetic_mint_pair(&mut env, &mut rec, &k, &lp2, &creator_usdc, 2_000 * USDC);
    report.insert("synthetic_mint_pair".into(), synthetic);
    assert!(quoter_ok, "synthetic mint failed");
    let grid = quote_grid(&mut env, &mut rec, &k, &lp2, &creator_usdc);
    report.insert("quote_grid_summary".into(), grid);

    // redeem_pair (pre-resolution)
    env.set_time(T0 + 7 * 3600);
    let (o, _) = run_vector(
        &mut env, &mut rec, "redeem_pair/pre-resolution", "redeem_pair", json!({"amount": s(500 * USDC)}),
        &k, &lp2, None, &creator_usdc,
        &[pm_ix::redeem_pair(&lp2.key(), &k, &lp2.yes(&k), &lp2.no(&k), &lp2.usdc, 500 * USDC)], &[],
        &|_m, _lp, _now| Ok(json!({"expect_user_yes_delta": s(-((500 * USDC) as i128)), "expect_user_no_delta": s(-((500 * USDC) as i128)),
                                  "expect_user_usdc_delta": s(500 * USDC), "expect_vault_delta": s(-((500 * USDC) as i128))})),
    );
    assert!(o.ok);
    rec.cu("redeem_pair (pre-resolution)", &o, "no accrual, no fee");
    // synthetic mint with a PENDING accrual (1 h since the last one), simulated only
    {
        let now = env.now();
        let mut m = market_state(&env, &k);
        let mut lp = empty_lp();
        ix_math::deposit(&mut m, &mut lp, now, 100 * USDC).expect("host deposit");
        let ixs = [
            pm_ix::deposit_liquidity(&outsider.key(), &k, &outsider.usdc, 100 * USDC),
            pm_ix::withdraw_liquidity(&outsider.key(), &k, &outsider.yes(&k), &outsider.no(&k), lp.shares),
        ];
        let (o, _) = env.simulate(&ixs, &outsider.kp, &[]);
        rec.cu("synthetic mint_pair with 1 h of pending accrual (simulated)", &o, "deposit pays the accrual; per-ix CUs in order");
        let (o2, _) = env.simulate(&[pm_ix::deposit_liquidity(&outsider.key(), &k, &outsider.usdc, 100 * USDC)], &outsider.kp, &[]);
        rec.cu("deposit_liquidity (follow-up) with 1 h of pending accrual (simulated)", &o2, "");
    }

    // partial withdraw by the creator (25% of its shares)
    env.set_time(T0 + 12 * 3600);
    let lp_c = lp_state(&env, &k, &creator.key()).unwrap();
    let quarter = (lp_c.shares as i128 / 4) as u128;
    let (o, v) = run_vector(
        &mut env, &mut rec, "withdraw_liquidity/25pct/creator@T0+12h", "withdraw_liquidity",
        json!({"shares_to_burn_bits": s(quarter)}), &k, &creator, Some(&creator.key()), &creator_usdc,
        &[pm_ix::withdraw_liquidity(&creator.key(), &k, &creator.yes(&k), &creator.no(&k), quarter)], &[],
        &move |m, lp, now| {
            let w = ix_math::withdraw(m, lp, now, quarter)?;
            Ok(json!({"yes_minted": s(w.yes_minted), "no_minted": s(w.no_minted),
                      "expect_user_yes_delta": s(w.yes_minted), "expect_user_no_delta": s(w.no_minted)}))
        },
    );
    assert!(o.ok, "withdraw failed {:?}", o.error);
    rec.cu("withdraw_liquidity (partial)", &o, "auto-claims residuals + excess; mints YES+NO");
    report.insert("withdraw_partial".into(), v);

    // claim_lp_residuals by the creator after more decay
    env.set_time(T0 + 24 * 3600);
    let (o, v) = run_vector(
        &mut env, &mut rec, "claim_lp_residuals/creator@T0+24h", "claim_lp_residuals", json!({}),
        &k, &creator, Some(&creator.key()), &creator_usdc,
        &[pm_ix::claim_lp_residuals(&creator.key(), &k, &creator.yes(&k), &creator.no(&k))], &[],
        &|m, lp, now| {
            let (y, n) = ix_math::claim_lp_residuals(m, lp, now)?;
            Ok(json!({"yes_minted": s(y), "no_minted": s(n), "expect_user_yes_delta": s(y), "expect_user_no_delta": s(n)}))
        },
    );
    assert!(o.ok, "claim residuals failed {:?}", o.error);
    rec.cu("claim_lp_residuals (pre-resolution)", &o, "");
    report.insert("claim_lp_residuals_pre".into(), v);

    // a trader swap late in the window (smaller L_eff)
    env.set_time(end_ts - 300);
    {
        let dir = Direction::UsdcToYes;
        let amount = 20 * USDC;
        let g = guards_now(&env, &k);
        let ix = pm_ix::swap(&trader.key(), &k, &trader.usdc, &trader.yes(&k), &trader.no(&k), &env.dao_usdc.clone(), Some(&creator_usdc), dir, amount, 0);
        let (o, _v) = run_vector(
            &mut env, &mut rec, "swap/UsdcToYes/20000000@T-300", "swap", json!({"direction": dir.name(), "amount_in": s(amount), "min_output": "0"}),
            &k, &trader, None, &creator_usdc, &[ix], &[],
            &move |m, _lp, now| swap_prediction(m, now, dir, amount, 0, true, Some(&g)),
        );
        assert!(o.ok, "late swap failed {:?}", o.error);
        rec.cu("swap UsdcToYes at T-300s", &o, "final-lock time");
    }

    // ---------------- expiry ----------------
    env.set_time(end_ts);
    let mut expiry = Map::new();
    {
        let ix = pm_ix::swap(&trader.key(), &k, &trader.usdc, &trader.yes(&k), &trader.no(&k), &env.dao_usdc.clone(), Some(&creator_usdc), Direction::UsdcToYes, USDC, 0);
        let o = env.send(&[ix], &trader.kp, &[]);
        expiry.insert("swap_at_end_ts".into(), err_json(&o));
        let o = env.send(&[pm_ix::deposit_liquidity(&lp2.key(), &k, &lp2.usdc, 10 * USDC)], &lp2.kp, &[]);
        expiry.insert("deposit_at_end_ts".into(), err_json(&o));
        let o = env.send(&[pm_ix::resolve_market(&outsider.key(), &k, true)], &outsider.kp, &[]);
        expiry.insert("resolve_by_non_authority".into(), err_json(&o));
    }
    // final-lock style withdrawal AFTER end_ts but BEFORE resolution (allowed)
    let lp_c = lp_state(&env, &k, &creator.key()).unwrap();
    let all = lp_c.shares;
    let (o, v) = run_vector(
        &mut env, &mut rec, "withdraw_liquidity/all/creator@end_ts", "withdraw_liquidity",
        json!({"shares_to_burn_bits": s(all)}), &k, &creator, Some(&creator.key()), &creator_usdc,
        &[pm_ix::withdraw_liquidity(&creator.key(), &k, &creator.yes(&k), &creator.no(&k), all)], &[],
        &move |m, lp, now| {
            let w = ix_math::withdraw(m, lp, now, all)?;
            Ok(json!({"yes_minted": s(w.yes_minted), "no_minted": s(w.no_minted), "closes_position": w.closes_position,
                      "expect_user_yes_delta": s(w.yes_minted), "expect_user_no_delta": s(w.no_minted)}))
        },
    );
    rec.cu("withdraw_liquidity (all, at end_ts, before resolve)", &o, "closes LpPosition, rent to signer");
    expiry.insert("withdraw_all_after_end_before_resolve".into(), v);
    expiry.insert("lp_position_closed".into(), json!(!env.account_exists(&k.lp_position(&creator.key()))));

    // resolve before end_ts is tested on a separate market (edge cases); here resolve now.
    env.set_time(end_ts + 5);
    let (o, _) = run_vector(
        &mut env, &mut rec, "resolve_market/YES", "resolve_market", json!({"winning_side": "Yes"}),
        &k, &creator, None, &creator_usdc, &[pm_ix::resolve_market(&creator.key(), &k, true)], &[],
        &|m, _lp, now| {
            ix_math::resolve(m, now, true)?;
            Ok(json!({}))
        },
    );
    assert!(o.ok, "resolve failed {:?}", o.error);
    rec.cu("resolve_market", &o, "authority-only; final accrual");
    {
        let o = env.send(&[pm_ix::withdraw_liquidity(&lp3.key(), &k, &lp3.yes(&k), &lp3.no(&k), 1u128 << 48)], &lp3.kp, &[]);
        expiry.insert("withdraw_after_resolve".into(), err_json(&o));
        let o = env.send(&[pm_ix::resolve_market(&creator.key(), &k, false)], &creator.kp, &[]);
        expiry.insert("re_resolve".into(), err_json(&o));
    }
    // claim_lp_residuals after resolution (lp3 never withdrew)
    let (o, v) = run_vector(
        &mut env, &mut rec, "claim_lp_residuals/lp3/post-resolution", "claim_lp_residuals", json!({}),
        &k, &lp3, Some(&lp3.key()), &creator_usdc,
        &[pm_ix::claim_lp_residuals(&lp3.key(), &k, &lp3.yes(&k), &lp3.no(&k))], &[],
        &|m, lp, now| {
            let (y, n) = ix_math::claim_lp_residuals(m, lp, now)?;
            Ok(json!({"yes_minted": s(y), "no_minted": s(n), "expect_user_yes_delta": s(y), "expect_user_no_delta": s(n)}))
        },
    );
    assert!(o.ok, "post-resolution residual claim failed {:?}", o.error);
    rec.cu("claim_lp_residuals (post-resolution)", &o, "");
    expiry.insert("claim_lp_residuals_post_resolution".into(), v);

    // claim_winnings (trader) — burns all YES+NO, pays winners 1:1, closes both ATAs
    let tb = balances(&env, &k, &trader, &creator_usdc);
    let o = env.send(&[pm_ix::claim_winnings(&trader.key(), &k, &trader.yes(&k), &trader.no(&k), &trader.usdc, 0)], &trader.kp, &[]);
    assert!(o.ok, "claim_winnings failed {:?}\n{}", o.error, o.logs.join("\n"));
    rec.cu("claim_winnings", &o, "burns both sides, pays winning side 1:1, closes empty ATAs");
    let ta = Balances {
        user_usdc: env.token_balance(&trader.usdc),
        user_yes: env.token_balance(&trader.yes(&k)),
        user_no: env.token_balance(&trader.no(&k)),
        vault: env.token_balance(&k.vault),
        dao: env.token_balance(&env.dao_usdc),
        creator: env.token_balance(&creator_usdc),
        yes_supply: env.mint_supply(&k.yes_mint),
        no_supply: env.mint_supply(&k.no_mint),
    };
    let claim = json!({
        "yes_before": tb.user_yes, "no_before": tb.user_no, "usdc_paid": ta.user_usdc - tb.user_usdc,
        "yes_ata_closed": !env.account_exists(&trader.yes(&k)), "no_ata_closed": !env.account_exists(&trader.no(&k)),
        "cu": cu_json(&o)
    });
    // claim_winnings.rs: payout = full winning balance (1:1), both balances burned, `amount` ignored.
    let cw_exact = ta.user_usdc - tb.user_usdc == tb.user_yes
        && ta.user_yes == 0
        && ta.user_no == 0
        && tb.vault - ta.vault == tb.user_yes
        && tb.yes_supply - ta.yes_supply == tb.user_yes
        && tb.no_supply - ta.no_supply == tb.user_no;
    if !cw_exact {
        rec.mismatches.push("claim_winnings: amounts differ from the source semantics".into());
    }
    rec.golden.push(json!({"id": "claim_winnings/trader/YES-wins", "instruction": "claim_winnings", "clock": clock_json(&env),
        "args": {"amount": "0 (ignored by the program)"},
        "pre": {"user_yes": s(tb.user_yes), "user_no": s(tb.user_no), "vault": s(tb.vault)},
        "token_deltas": balance_deltas(&tb, &ta), "cu": cu_json(&o),
        "host_prediction": {"payout": s(tb.user_yes), "burn_yes": s(tb.user_yes), "burn_no": s(tb.user_no)},
        "host_math_bit_exact": cw_exact}));
    expiry.insert("claim_winnings_trader".into(), claim);

    // redeem_pair after resolution (lp3 holds both sides from residuals)
    let y3 = env.token_balance(&lp3.yes(&k));
    let n3 = env.token_balance(&lp3.no(&k));
    let pairs = y3.min(n3);
    if pairs > 0 {
        let o = env.send(&[pm_ix::redeem_pair(&lp3.key(), &k, &lp3.yes(&k), &lp3.no(&k), &lp3.usdc, pairs)], &lp3.kp, &[]);
        rec.cu("redeem_pair (post-resolution)", &o, "");
        expiry.insert("redeem_pair_post_resolution".into(), json!({"pairs": pairs, "ok": o.ok, "cu": cu_json(&o)}));
    }
    // everyone else settles; leftover dust in the vault
    for a in [&creator, &lp2, &lp3] {
        let y = env.token_balance(&a.yes(&k));
        let n = env.token_balance(&a.no(&k));
        if y > 0 || n > 0 {
            let o = env.send(&[pm_ix::claim_winnings(&a.key(), &k, &a.yes(&k), &a.no(&k), &a.usdc, 0)], &a.kp, &[]);
            assert!(o.ok, "settle claim failed {:?}", o.error);
        }
    }
    let mf = market_state(&env, &k);
    expiry.insert(
        "final".into(),
        json!({"vault_usdc_left": env.token_balance(&k.vault), "yes_supply": env.mint_supply(&k.yes_mint), "no_supply": env.mint_supply(&k.no_mint),
               "unclaimed_excess_yes": mf.unclaimed_excess_yes, "unclaimed_excess_no": mf.unclaimed_excess_no,
               "market_account_lamports_locked": env.lamports(&k.market), "dao_usdc_total": env.token_balance(&env.dao_usdc),
               "market": market_json(&mf)}),
    );
    report.insert("expiry_and_settlement".into(), Value::Object(expiry));

    // ---------------- edge constraints ----------------
    report.insert("edge_constraints".into(), edge_constraints(&mut env, &creator, &trader));

    // ---------------- gap between initialize_market and the first deposit ----------------
    report.insert("first_deposit_gap_experiment".into(), first_deposit_gap_experiment(&mut rec));

    // ---------------- depth / capital efficiency table ----------------
    report.insert("depth_table".into(), depth_table(&mut env, &mut rec, &creator, &trader));

    // ---------------- seed sizing (host math, proven bit-exact above) ----------------
    report.insert("seed_sizing_table".into(), seed_sizing_table());

    // ---------------- PDA as authority / LP / swapper (sigverify-off simulation) ----------------
    report.insert("pda_signer_simulation".into(), pda_signer_simulation());

    report.insert("cu_table".into(), Value::Array(rec.cu_rows.clone()));
    report.insert("host_math_mismatches".into(), json!(rec.mismatches.clone()));
    let n_vectors = rec.golden.len();
    let n_exact = rec.golden.iter().filter(|v| v.get("host_math_bit_exact") == Some(&Value::Bool(true))).count();
    report.insert("golden_summary".into(), json!({"vectors": n_vectors, "host_math_bit_exact_true": n_exact}));

    let golden = json!({
        "format": {
            "description": "Golden vectors from the deployed pm-AMM bytecode executed in LiteSVM 0.16.0. Each vector: exact clock, instruction args, pre-state, on-chain post-state and token deltas.",
            "integers": "All integers are decimal strings. *_bits fields are raw I80F48 bit patterns (i128 reinterpreted as u128; value = bits / 2^48).",
            "accounts": "Market/LpPosition fields as in idls/pm_amm.json (Borsh, after the 8-byte discriminator).",
            "host_math_bit_exact": "true when the vendored host math (harness/src/vendored, fixed=1.28.0) reproduced the post-state and amounts exactly.",
            "program": {"id": PM_AMM_ID.to_string(), "programdata_slot": 457158853u64, "sha256_elf": "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457",
                        "source_commit": "d5b407b6dbb83272e7dcd5b767270d5fd64786f1"},
            "T0_unix": T0,
        },
        "vectors": rec.golden,
    });
    SpikeOutput { report: Value::Object(report), golden, mismatches: rec.mismatches }
}

// ---------------------------------------------------------------------------
// pieces
// ---------------------------------------------------------------------------

/// Quote at `now` from STORED reserves + current L_eff (what a naive reader does)
/// vs the program's real output (accrue first). Also the PR #7 linear rescale.
fn stale_quote_demo(env: &Env, k: &MarketKeys, trader: &Actor, creator_usdc: &Address) -> Value {
    let now = env.now();
    let m = market_state(env, k);
    let l_eff_now = m.l_effective(now).unwrap();
    let l_eff_last = m.l_effective(m.last_accrual_ts).unwrap();
    let mut rows = Vec::new();
    for (dir, amount) in [(Direction::UsdcToYes, 100 * USDC), (Direction::YesToUsdc, 50 * USDC), (Direction::NoToYes, 20 * USDC)] {
        let swap_in = if dir.is_usdc_in() { amount - ix_math::fee_of(amount) } else { amount };
        let (si, so) = dir.sides();
        let naive = pm_math::compute_swap_output(m.reserve_yes_fixed(), m.reserve_no_fixed(), l_eff_now, fixed::types::I80F48::from_num(swap_in), si, so)
            .map(|r| r.output.to_num::<f64>()).ok();
        let scale = l_eff_now / l_eff_last;
        let lin = pm_math::compute_swap_output(m.reserve_yes_fixed() * scale, m.reserve_no_fixed() * scale, l_eff_now, fixed::types::I80F48::from_num(swap_in), si, so)
            .map(|r| r.output.to_num::<f64>()).ok();
        let mut mm = m.clone();
        let exact = ix_math::swap(&mut mm, now, dir, amount, 0).map(|r| r.output_u64).ok();
        let ix = pm_ix::swap(&trader.key(), k, &trader.usdc, &trader.yes(k), &trader.no(k), &env.dao_usdc.clone(), Some(creator_usdc), dir, amount, 0);
        let (o, post) = env.simulate(&[ix], &trader.kp, &[]);
        let onchain = if o.ok {
            let find = |a: &Address| post.iter().find(|(x, _)| x == a).map(|(_, acc)| crate::env::read_token_account(&acc.data).amount);
            match dir {
                Direction::UsdcToYes | Direction::NoToYes => find(&trader.yes(k)).map(|b| b - env.token_balance(&trader.yes(k))),
                Direction::YesToUsdc => find(&trader.usdc).map(|b| b - env.token_balance(&trader.usdc)),
                _ => None,
            }
        } else {
            None
        };
        rows.push(json!({
            "direction": dir.name(), "amount_in": amount,
            "naive_stored_reserves_output": naive, "pr7_linear_rescale_output": lin,
            "host_exact_output_floor": exact, "onchain_simulated_user_receives": onchain,
            "naive_overstatement_pct": match (naive, exact) { (Some(a), Some(b)) if b > 0 => Some(100.0 * (a - b as f64) / b as f64), _ => None },
            "pr7_error_pct": match (lin, exact) { (Some(a), Some(b)) if b > 0 => Some(100.0 * (a - b as f64) / b as f64), _ => None },
        }));
    }
    json!({"now": now, "last_accrual_ts": m.last_accrual_ts, "hours_since_accrual": (now - m.last_accrual_ts) as f64 / 3600.0,
           "l_eff_last": l_eff_last.to_num::<f64>(), "l_eff_now": l_eff_now.to_num::<f64>(), "rows": rows,
           "note": "USDC-out rows compare gross curve output (before the 2% fee) for naive/pr7/host; onchain column is net user receipt."})
}

/// deposit_liquidity + withdraw_liquidity(all new shares) in ONE transaction:
/// a fee-free mint_pair. Returns (report, ok).
fn synthetic_mint_pair(env: &mut Env, rec: &mut Recorder, k: &MarketKeys, who: &Actor, creator_usdc: &Address, amount: u64) -> (Value, bool) {
    let now = env.now();
    let pre_m = market_state(env, k);
    let pre_lp = lp_state(env, k, &who.key());
    assert!(pre_lp.is_none(), "synthetic mint expects a fresh LP position");
    // predict new shares to burn them in the same tx
    let mut m = pre_m.clone();
    let mut lp = empty_lp();
    let d = ix_math::deposit(&mut m, &mut lp, now, amount).expect("host deposit");
    let shares_bits = lp.shares;
    let w = ix_math::withdraw(&mut m, &mut lp, now, shares_bits).expect("host withdraw");
    let pre_b = balances(env, k, who, creator_usdc);
    let ixs = [
        pm_ix::deposit_liquidity(&who.key(), k, &who.usdc, amount),
        pm_ix::withdraw_liquidity(&who.key(), k, &who.yes(k), &who.no(k), shares_bits),
    ];
    let o = env.send(&ixs, &who.kp, &[]);
    let post_b = balances(env, k, who, creator_usdc);
    let post_m = market_state(env, k);
    let bit_exact = o.ok && post_m == m && (post_b.user_yes - pre_b.user_yes) == w.yes_minted && (post_b.user_no - pre_b.user_no) == w.no_minted;
    if !bit_exact {
        rec.mismatches.push(format!("synthetic_mint_pair: ok={} market_eq={}", o.ok, post_m == m));
    }
    rec.cu("synthetic mint_pair = deposit + withdraw(all) in one tx", &o, "per-ix CUs listed in order");
    let v = json!({
        "id": format!("synthetic_mint_pair/{amount}"), "instruction": "deposit_liquidity+withdraw_liquidity", "clock": clock_json(env),
        "args": {"amount": s(amount), "shares_to_burn_bits": s(shares_bits)},
        "pre": {"market": market_json(&pre_m)}, "post": {"market": market_json(&post_m)},
        "token_deltas": balance_deltas(&pre_b, &post_b), "cu": cu_json(&o), "host_math_bit_exact": bit_exact,
        "host_prediction": {"deposit_excess_yes": s(d.excess_yes), "deposit_excess_no": s(d.excess_no), "yes_out": s(w.yes_minted), "no_out": s(w.no_minted)}
    });
    rec.golden.push(v.clone());
    let report = json!({
        "usdc_in": amount, "yes_out": post_b.user_yes - pre_b.user_yes, "no_out": post_b.user_no - pre_b.user_no,
        "usdc_lost_to_rounding": amount as i128 - (post_b.user_yes - pre_b.user_yes).min(post_b.user_no - pre_b.user_no) as i128,
        "price_before": spot_price(&pre_m, now), "price_after": spot_price(&post_m, now),
        "reserve_yes_bits_before": s(pre_m.reserve_yes), "reserve_yes_bits_after": s(post_m.reserve_yes),
        "reserve_no_bits_before": s(pre_m.reserve_no), "reserve_no_bits_after": s(post_m.reserve_no),
        "lp_position_closed": !env.account_exists(&k.lp_position(&who.key())),
        "fees_paid": {"dao": post_b.dao - pre_b.dao, "creator": post_b.creator - pre_b.creator},
        "cu": cu_json(&o), "ok": o.ok, "host_math_bit_exact": bit_exact,
    });
    (report, o.ok)
}

/// Simulated swaps (no commit) over a grid of sizes, directions and clock times.
fn quote_grid(env: &mut Env, rec: &mut Recorder, k: &MarketKeys, q: &Actor, creator_usdc: &Address) -> Value {
    let base_now = env.now();
    let times = [base_now, base_now + 3 * 3600, T0 + LIFECYCLE_DURATION - 600];
    let sizes = [1_000u64, 1 * USDC, 10 * USDC, 100 * USDC, 400 * USDC];
    let mut n = 0;
    let mut exact = 0;
    let mut cu_min = u64::MAX;
    let mut cu_max = 0;
    let mut per_dir: Map<String, Value> = Map::new();
    for &t in &times {
        env.set_time(t);
        let m = market_state(env, k);
        for dir in Direction::ALL {
            for &amount in &sizes {
                let mut pm = m.clone();
                let g = guards_now(env, k);
                let pred = swap_prediction(&mut pm, t, dir, amount, 0, true, Some(&g));
                let ix = pm_ix::swap(&q.key(), k, &q.usdc, &q.yes(k), &q.no(k), &env.dao_usdc.clone(), Some(creator_usdc), dir, amount, 0);
                let pre_b = balances(env, k, q, creator_usdc);
                let (o, post) = env.simulate(&[ix], &q.kp, &[]);
                let find_tok = |a: &Address, d: u64| post.iter().find(|(x, _)| x == a).map(|(_, acc)| crate::env::read_token_account(&acc.data).amount).unwrap_or(d);
                let find_supply = |a: &Address, d: u64| post.iter().find(|(x, _)| x == a).map(|(_, acc)| crate::env::read_mint_supply(&acc.data)).unwrap_or(d);
                let post_b = Balances {
                    user_usdc: find_tok(&q.usdc, pre_b.user_usdc),
                    user_yes: find_tok(&q.yes(k), pre_b.user_yes),
                    user_no: find_tok(&q.no(k), pre_b.user_no),
                    vault: find_tok(&k.vault, pre_b.vault),
                    dao: find_tok(&env.dao_usdc, pre_b.dao),
                    creator: find_tok(creator_usdc, pre_b.creator),
                    yes_supply: find_supply(&k.yes_mint, pre_b.yes_supply),
                    no_supply: find_supply(&k.no_mint, pre_b.no_supply),
                };
                let post_m = post.iter().find(|(x, _)| x == &k.market).map(|(_, a)| Market::decode(&a.data));
                let mut v = Map::new();
                v.insert("id".into(), json!(format!("quote_grid/{}/{}@t={}", dir.name(), amount, t - T0)));
                v.insert("instruction".into(), json!("swap (simulated, not committed)"));
                v.insert("clock".into(), json!({"unix_timestamp": s(t), "t_minus_T0": t - T0}));
                v.insert("args".into(), json!({"direction": dir.name(), "amount_in": s(amount), "min_output": "0"}));
                v.insert("pre".into(), json!({"market": market_json(&m)}));
                v.insert("cu".into(), cu_json(&o));
                n += 1;
                if o.ok {
                    let pm_cu = o.program_cu.first().copied().unwrap_or(0);
                    cu_min = cu_min.min(pm_cu);
                    cu_max = cu_max.max(pm_cu);
                    let e = per_dir.entry(dir.name().to_string()).or_insert(json!({"min_cu": u64::MAX, "max_cu": 0}));
                    let mn = e["min_cu"].as_u64().unwrap().min(pm_cu);
                    let mx = e["max_cu"].as_u64().unwrap().max(pm_cu);
                    *e = json!({"min_cu": mn, "max_cu": mx});
                    let pm_ok = pred.as_ref().ok().cloned().unwrap_or(Value::Null);
                    let market_eq = post_m.as_ref() == Some(&pm);
                    let amt_eq = check_amounts(&pm_ok, &pre_b, &post_b);
                    let be = market_eq && amt_eq && pred.is_ok();
                    if be {
                        exact += 1;
                    } else {
                        rec.mismatches.push(format!("quote_grid {} {} t={} market_eq={} amt_eq={}", dir.name(), amount, t - T0, market_eq, amt_eq));
                    }
                    v.insert("post".into(), json!({"market": post_m.as_ref().map(market_json)}));
                    v.insert("token_deltas".into(), balance_deltas(&pre_b, &post_b));
                    v.insert("host_prediction".into(), pm_ok);
                    v.insert("host_math_bit_exact".into(), json!(be));
                } else {
                    v.insert("result".into(), err_json(&o));
                    let pe = match &pred {
                        Err(e) => json!(*e as u32),
                        Ok(_) => Value::Null,
                    };
                    if pe != Value::Null && Some(pe.as_u64().unwrap() as u32) == o.custom_code {
                        exact += 1;
                        v.insert("host_math_bit_exact".into(), json!(true));
                    } else {
                        v.insert("host_math_bit_exact".into(), json!(false));
                        rec.mismatches.push(format!("quote_grid {} {} t={} onchain_err={:?} host={:?}", dir.name(), amount, t - T0, o.error, pe));
                    }
                    v.insert("host_predicted_error".into(), pe);
                }
                rec.golden.push(Value::Object(v));
            }
        }
    }
    env.set_time(base_now + 1);
    json!({"points": n, "host_math_bit_exact": exact, "swap_cu_range_pm_amm_ix": [cu_min, cu_max], "per_direction_cu": per_dir,
           "times_minus_T0": times.iter().map(|t| t - T0).collect::<Vec<_>>(), "sizes": sizes})
}

fn edge_constraints(env: &mut Env, creator: &Actor, trader: &Actor) -> Value {
    let mut out = Map::new();
    let now = env.now();
    let mut id = 0x0000_EDCE_0000_0000u64;
    let mut try_init = |env: &mut Env, label: &str, dur: i64, bps: u16, name: &str| -> (TxOutcome, MarketKeys) {
        id += 1;
        let k = MarketKeys::derive(id, USDC_MINT);
        let o = env.send(&[pm_ix::initialize_market(&creator.key(), &k, now + dur, name, bps)], &creator.kp, &[]);
        let _ = label;
        (o, k)
    };
    let push = |out: &mut Map<String, Value>, label: &str, o: &TxOutcome| {
        out.insert(label.into(), err_json(o));
    };
    let (o, _) = try_init(env, "", 300, 5000, "dur300");
    push(&mut out, "duration_300s (end_ts = now+300)", &o);
    let (o, _) = try_init(env, "", 301, 5000, "dur301");
    push(&mut out, "duration_301s (end_ts = now+301)", &o);
    let (o, _) = try_init(env, "", 330, 5000, "dur330");
    push(&mut out, "duration_330s", &o);
    let (o, _) = try_init(env, "", 50 * 365 * 24 * 3600 + 1, 5000, "dur50y+1");
    push(&mut out, "duration_50y_plus_1s", &o);
    let (o, _) = try_init(env, "", 3600, 99, "bps99");
    push(&mut out, "initial_price_bps_99", &o);
    let (o, _) = try_init(env, "", 3600, 100, "bps100");
    push(&mut out, "initial_price_bps_100", &o);
    let (o, _) = try_init(env, "", 3600, 9900, "bps9900");
    push(&mut out, "initial_price_bps_9900", &o);
    let (o, _) = try_init(env, "", 3600, 9901, "bps9901");
    push(&mut out, "initial_price_bps_9901", &o);
    let (o, k0) = try_init(env, "", 3600, 0, "bps0-legacy");
    push(&mut out, "initial_price_bps_0 (legacy 50/50)", &o);
    if o.ok {
        let m = market_state(env, &k0);
        out.insert("initial_price_bps_0_stored".into(), json!(m.initial_price_bps));
    }
    let (o, _) = try_init(env, "", 3600, 5000, "");
    push(&mut out, "name_empty", &o);
    let long = "x".repeat(65);
    let (o, _) = try_init(env, "", 3600, 5000, &long);
    push(&mut out, "name_65_bytes", &o);
    let (o, kdup) = try_init(env, "", 3600, 5000, "dup-original");
    push(&mut out, "duplicate_market_id: first create", &o);
    // duplicate id: same market_id again (different name/params)
    let o = env.send(&[pm_ix::initialize_market(&creator.key(), &kdup, now + 7200, "dup-squat", 2000)], &creator.kp, &[]);
    push(&mut out, "duplicate_market_id: second create (same id)", &o);
    // duplicate id from a DIFFERENT authority (squatting)
    let o = env.send(&[pm_ix::initialize_market(&trader.key(), &kdup, now + 7200, "dup-squat-other", 2000)], &trader.kp, &[]);
    push(&mut out, "duplicate_market_id: other authority", &o);

    // instruction-level edges on a fresh 50/50 market
    let k = MarketKeys::derive(0x0000_EDCE_FFFF_0001, USDC_MINT);
    let o = env.send(&[pm_ix::initialize_market(&creator.key(), &k, now + 3600, "edges", 5000)], &creator.kp, &[]);
    assert!(o.ok);
    create_outcome_atas(env, &trader.kp, &trader.key(), &k);
    create_outcome_atas(env, &trader.kp, &creator.key(), &k);
    let dao = env.dao_usdc;
    let sw = |who: &Actor, creator_usdc: Option<&Address>, dao: &Address, dir: Direction, amt: u64, min: u64| {
        pm_ix::swap(&who.key(), &k, &who.usdc, &who.yes(&k), &who.no(&k), dao, creator_usdc, dir, amt, min)
    };
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_before_any_deposit", &o);
    let o = env.send(&[pm_ix::deposit_liquidity(&creator.key(), &k, &creator.usdc, 999)], &creator.kp, &[]);
    push(&mut out, "deposit_999_base_units (< MIN_DEPOSIT 1000)", &o);
    let o = env.send(&[pm_ix::deposit_liquidity(&creator.key(), &k, &creator.usdc, 100 * USDC)], &creator.kp, &[]);
    push(&mut out, "deposit_100_usdc", &o);
    let o = env.send(&[sw(trader, None, &dao, Direction::UsdcToYes, USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_creator_usdc_None_by_non_authority", &o);
    // fake DAO account: token account owned by the trader
    let fake_dao = Address::new_unique();
    env.put_token_account(&fake_dao, &USDC_MINT, &trader.key(), 0);
    let o = env.send(&[sw(trader, Some(&creator.usdc), &fake_dao, Direction::UsdcToYes, USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_dao_usdc_not_owned_by_PROTOCOL_DAO", &o);
    // creator fee account not owned by market.authority
    let o = env.send(&[sw(trader, Some(&trader.usdc), &dao, Direction::UsdcToYes, USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_creator_usdc_owned_by_non_authority", &o);
    // a separate token account owned by the trader (not the user_collateral) as creator_usdc
    let other = Address::new_unique();
    env.put_token_account(&other, &USDC_MINT, &trader.key(), 0);
    let o = env.send(&[sw(trader, Some(&other), &dao, Direction::UsdcToYes, USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_creator_usdc_separate_account_not_owned_by_authority", &o);
    // the authority passing its own user_collateral as creator_usdc (duplicate mutable account)
    let o = env.send(&[sw(creator, Some(&creator.usdc), &dao, Direction::UsdcToYes, USDC, 0)], &creator.kp, &[]);
    push(&mut out, "swap_by_authority_with_creator_usdc_eq_user_collateral", &o);
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, USDC, 10_000 * USDC)], &trader.kp, &[]);
    push(&mut out, "swap_min_output_too_high", &o);
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, 1, 0)], &trader.kp, &[]);
    push(&mut out, "swap_amount_in_1_base_unit", &o);
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, 49, 0)], &trader.kp, &[]);
    push(&mut out, "swap_amount_in_49_base_units (fee floor = 0)", &o);
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, 0, 0)], &trader.kp, &[]);
    push(&mut out, "swap_amount_in_0", &o);
    // sell more YES than the pool can pay (huge YES->USDC after a buy)
    let o = env.send(&[sw(trader, Some(&creator.usdc), &dao, Direction::UsdcToYes, 50 * USDC, 0)], &trader.kp, &[]);
    push(&mut out, "swap_buy_50_usdc_of_yes_on_100_usdc_pool", &o);
    let o = env.send(&[pm_ix::resolve_market(&creator.key(), &k, true)], &creator.kp, &[]);
    push(&mut out, "resolve_before_end_ts", &o);
    // claim_winnings before resolution
    let o = env.send(&[pm_ix::claim_winnings(&trader.key(), &k, &trader.yes(&k), &trader.no(&k), &trader.usdc, 0)], &trader.kp, &[]);
    push(&mut out, "claim_winnings_before_resolution", &o);
    // redeem more pairs than held
    let o = env.send(&[pm_ix::redeem_pair(&trader.key(), &k, &trader.yes(&k), &trader.no(&k), &trader.usdc, 1)], &trader.kp, &[]);
    push(&mut out, "redeem_pair_without_both_sides", &o);
    // claim_lp_residuals with nothing pending (creator just deposited, no time passed? excess pending)
    let o = env.send(&[pm_ix::claim_lp_residuals(&creator.key(), &k, &creator.yes(&k), &creator.no(&k))], &creator.kp, &[]);
    push(&mut out, "claim_lp_residuals_immediately_after_deposit (50/50: excess 0)", &o);
    // withdraw more shares than owned
    let lp = lp_state(env, &k, &creator.key()).unwrap();
    let o = env.send(&[pm_ix::withdraw_liquidity(&creator.key(), &k, &creator.yes(&k), &creator.no(&k), lp.shares + 1)], &creator.kp, &[]);
    push(&mut out, "withdraw_more_than_owned", &o);
    // withdraw by someone with no LP position
    let o = env.send(&[pm_ix::withdraw_liquidity(&trader.key(), &k, &trader.yes(&k), &trader.no(&k), 1)], &trader.kp, &[]);
    push(&mut out, "withdraw_without_lp_position", &o);
    Value::Object(out)
}

/// Fresh markets at several seed prices: how much pool value / depth a 1,000 USDC
/// seed buys, and the price impact of buys (simulated).
fn depth_table(env: &mut Env, rec: &mut Recorder, creator: &Actor, trader: &Actor) -> Value {
    let now = env.now();
    let mut rows = Vec::new();
    for (i, bps) in [100u16, 200, 500, 1000, 2000, 3500, 5000].into_iter().enumerate() {
        let k = MarketKeys::derive(0x0000_DE97_0000_0000 + i as u64, USDC_MINT);
        let dur = 52 * 3600;
        let o = env.send(&[pm_ix::initialize_market(&creator.key(), &k, now + dur, "depth", bps)], &creator.kp, &[]);
        assert!(o.ok);
        let o = env.send(&[pm_ix::deposit_liquidity(&creator.key(), &k, &creator.usdc, 1_000 * USDC)], &creator.kp, &[]);
        assert!(o.ok);
        rec.cu(&format!("deposit_liquidity (first) @ {bps} bps"), &o, "");
        create_outcome_atas(env, &trader.kp, &trader.key(), &k);
        let m = market_state(env, &k);
        let lp = lp_state(env, &k, &creator.key()).unwrap();
        let l_eff = m.l_effective(now).unwrap().to_num::<f64>();
        let p0 = spot_price(&m, now).unwrap();
        let x = bits_to_f64(m.reserve_yes) / 1e6;
        let y = bits_to_f64(m.reserve_no) / 1e6;
        let pool_value = x * p0 + y * (1.0 - p0);
        let mut buys = Vec::new();
        for usd in [10u64, 50, 100, 250] {
            let ix = pm_ix::swap(&trader.key(), &k, &trader.usdc, &trader.yes(&k), &trader.no(&k), &env.dao_usdc.clone(), Some(&creator.usdc), Direction::UsdcToYes, usd * USDC, 0);
            let (o, post) = env.simulate(&[ix], &trader.kp, &[]);
            if o.ok {
                let yes = post.iter().find(|(a, _)| *a == trader.yes(&k)).map(|(_, a)| crate::env::read_token_account(&a.data).amount).unwrap_or(0);
                let pm = post.iter().find(|(a, _)| *a == k.market).map(|(_, a)| Market::decode(&a.data)).unwrap();
                let p1 = spot_price(&pm, now).unwrap_or(f64::NAN);
                let avg = (usd as f64 * 1e6) / yes as f64;
                buys.push(json!({"usdc_in": usd, "yes_out": yes as f64 / 1e6, "avg_price_incl_fee": avg, "spot_before": p0, "spot_after": p1,
                                  "avg_vs_spot_pct": 100.0 * (avg / p0 - 1.0), "cu_pm_amm": o.program_cu}));
            } else {
                buys.push(json!({"usdc_in": usd, "error": o.error, "custom_code": o.custom_code}));
            }
        }
        // accrual cost at this price level, 1 h later (simulated)
        let mut accrue_cu = Value::Null;
        {
            let t_save = env.now();
            env.set_time(t_save + 3600);
            let (o, _) = env.simulate(&[pm_ix::accrue(&k)], &trader.kp, &[]);
            if o.ok {
                accrue_cu = json!(o.program_cu);
                rec.cu(&format!("accrue after 1 h @ {bps} bps (simulated)"), &o, "");
            }
            env.set_time(t_save);
        }
        rows.push(json!({
            "accrue_cu_after_1h": accrue_cu,
            "seed_bps": bps, "deposit_usdc": 1000, "duration_h": 52,
            "reserve_yes": x, "reserve_no": y, "pool_value_usdc": pool_value,
            "pool_value_per_deposit": pool_value / 1000.0,
            "lp_excess_yes": lp.excess_yes as f64 / 1e6, "lp_excess_no": lp.excess_no as f64 / 1e6,
            "l_eff_t0": l_eff / 1e6, "buys": buys
        }));
    }
    Value::Array(rows)
}

/// The pm-AMM has no on-curve / owner checks on `authority`, LP `signer` or swap
/// `signer`; anything that signs works. Without an SBF toolchain we cannot build a
/// wrapper program, so we disable LiteSVM signature verification and let an
/// off-curve PDA address appear as a transaction signer — exactly what
/// invoke_signed presents to the callee. (CPI depth/CU overhead is NOT measured.)
pub fn pda_signer_simulation() -> Value {
    let mut env = Env::new_with_sigverify(false);
    let fake_wrapper = Address::from_str_const("AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2");
    let (pda, bump) = Address::find_program_address(&[b"authority"], &fake_wrapper);
    let payer = test_keypair("pda-sim-payer");
    env.fund(&payer.pubkey(), 10_000_000_000);
    env.fund(&pda, 1_000_000_000); // System-owned, no data: what a SOL-funded PDA looks like
    let pda_usdc = env.give_usdc(&pda, 10_000 * USDC);
    let k = MarketKeys::derive(0x0000_FDA0_0000_0001, USDC_MINT);
    let now = env.now();
    let send_as_pda = |env: &mut Env, ix: solana_instruction::Instruction| -> TxOutcome {
        // The PDA is marked as a signer in the message; only the payer actually signs.
        env.send(&[ix], &payer, &[])
    };
    let mut out = Map::new();
    out.insert("pda".into(), json!({"address": pda.to_string(), "bump": bump, "is_on_curve": pda.is_on_curve(), "seeds": "[\"authority\"] under a stand-in wrapper id (airbag_rungs')"}));
    let o = send_as_pda(&mut env, pm_ix::initialize_market(&pda, &k, now + 3600, "pda-authority", 2000));
    out.insert("initialize_market_with_pda_authority".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu}));
    if o.ok {
        let m = market_state(&env, &k);
        out.insert("market.authority == pda".into(), json!(m.authority == pda.to_bytes()));
    }
    let o = send_as_pda(&mut env, pm_ix::deposit_liquidity(&pda, &k, &pda_usdc, 1_000 * USDC));
    out.insert("deposit_liquidity_by_pda_lp".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu}));
    for mint in [k.yes_mint, k.no_mint] {
        let o = env.send(&[create_ata_idempotent_ix(&payer.pubkey(), &pda, &mint)], &payer, &[]);
        assert!(o.ok);
    }
    let dao = env.dao_usdc;
    let pda_yes = ata(&pda, &k.yes_mint);
    let pda_no = ata(&pda, &k.no_mint);
    let o = send_as_pda(&mut env, pm_ix::swap(&pda, &k, &pda_usdc, &pda_yes, &pda_no, &dao, None, Direction::UsdcToYes, 10 * USDC, 0));
    out.insert("swap_by_pda_as_authority_creator_usdc_None".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu}));
    // A user-signed swap that routes the creator fee to the PDA's USDC ATA
    let user = test_keypair("pda-sim-user");
    env.fund(&user.pubkey(), 1_000_000_000);
    let user_usdc = env.give_usdc(&user.pubkey(), 100 * USDC);
    for mint in [k.yes_mint, k.no_mint] {
        let o = env.send(&[create_ata_idempotent_ix(&payer.pubkey(), &user.pubkey(), &mint)], &payer, &[]);
        assert!(o.ok);
    }
    let pre = env.token_balance(&pda_usdc);
    let o = env.send(
        &[pm_ix::swap(&user.pubkey(), &k, &user_usdc, &ata(&user.pubkey(), &k.yes_mint), &ata(&user.pubkey(), &k.no_mint), &dao, Some(&pda_usdc), Direction::UsdcToYes, 50 * USDC, 0)],
        &user,
        &[],
    );
    out.insert("user_signed_swap_creator_fee_to_pda_ata".into(), json!({"ok": o.ok, "error": o.error, "creator_fee_received": env.token_balance(&pda_usdc) as i128 - pre as i128, "cu": o.program_cu}));
    env.set_time(now + 3600);
    let o = send_as_pda(&mut env, pm_ix::resolve_market(&pda, &k, false));
    out.insert("resolve_market_by_pda".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu}));
    let o = send_as_pda(&mut env, pm_ix::claim_lp_residuals(&pda, &k, &pda_yes, &pda_no));
    out.insert("claim_lp_residuals_by_pda".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu}));
    let o = send_as_pda(&mut env, pm_ix::claim_winnings(&pda, &k, &pda_yes, &pda_no, &pda_usdc, 0));
    out.insert("claim_winnings_by_pda".into(), json!({"ok": o.ok, "error": o.error, "cu": o.program_cu,
        "note": "claim_winnings closes the PDA's YES and NO token accounts (rent to the PDA)"}));
    out.insert("caveat".into(), json!("Signature verification disabled; proves the pm-AMM performs no on-curve/owner checks on these signers. It does not exercise invoke_signed itself or measure wrapper CPI overhead."));
    Value::Object(out)
}

/// `deposit_liquidity`'s bootstrap path (total_lp_shares == 0) calibrates L_0 at the
/// deposit time but does NOT move `last_accrual_ts` (accrual is a no-op on an empty
/// pool), which stays at `start_ts`. The next accrual therefore prices the pool with
/// L_eff(start_ts) > L_eff(deposit), shifts the price toward 0.5 and re-derives the
/// reserves, leaving "phantom" tokens on one side that the vault does not back; the
/// swap solvency guard (InsufficientVault 6015) then rejects trades until enough
/// decay has been released. Probed with simulated 1 and 100 USDC buys (not committed).
fn first_deposit_gap_experiment(rec: &mut Recorder) -> Value {
    let mut env = Env::new();
    let creator = Actor::new(&mut env, "gap-creator", 100, 100_000 * USDC);
    let trader = Actor::new(&mut env, "gap-trader", 10, 10_000 * USDC);
    let t = env.now();
    let gaps = [0i64, 1, 30, 300];
    let bps_list = [500u16, 1000, 2500, 3500, 5000];
    // probe times are measured from each market's first deposit (never before it)
    let probes = [30i64, 300, 3600];
    let mut markets = Vec::new();
    let mut i = 0u64;
    for &gap in &gaps {
        for &bps in &bps_list {
            i += 1;
            let k = MarketKeys::derive(0x0000_6A90_0000_0000 + i, USDC_MINT);
            env.set_time(t);
            let o = env.send(&[pm_ix::initialize_market(&creator.key(), &k, t + 52 * 3600, "gap", bps)], &creator.kp, &[]);
            assert!(o.ok);
            markets.push((k, gap, bps));
        }
    }
    // deposits happen at t + gap (ordered by gap so the clock only moves forward)
    for &gap in &gaps {
        env.set_time(t + gap);
        for (k, g, _) in markets.iter().filter(|(_, g, _)| *g == gap) {
            let _ = g;
            let o = env.send(&[pm_ix::deposit_liquidity(&creator.key(), k, &creator.usdc, 1_000 * USDC)], &creator.kp, &[]);
            assert!(o.ok);
            create_outcome_atas(&mut env, &trader.kp, &trader.key(), k);
        }
    }
    let mut rows = Vec::new();
    let mut agree = 0;
    let mut total = 0;
    for &p in &probes {
        for (k, gap, bps) in &markets {
            env.set_time(t + gap + p); // simulations only, so the clock may be reset per market
            let m = market_state(&env, k);
            let g = guards_now(&env, k);
            let mut cells = Map::new();
            for (dir, amt) in [(Direction::UsdcToYes, USDC), (Direction::UsdcToYes, 100 * USDC), (Direction::UsdcToNo, USDC)] {
                let ix = pm_ix::swap(&trader.key(), k, &trader.usdc, &trader.yes(k), &trader.no(k), &env.dao_usdc.clone(), Some(&creator.usdc), dir, amt, 0);
                let (o, _) = env.simulate(&[ix], &trader.kp, &[]);
                let mut mm = m.clone();
                let now_p = t + gap + p;
                let host = ix_math::swap_guarded(&mut mm, now_p, dir, amt, 0, Some(&g));
                let host_code = host.as_ref().err().map(|e| *e as u32);
                total += 1;
                if host_code == o.custom_code && host.is_ok() == o.ok {
                    agree += 1;
                } else {
                    rec.mismatches.push(format!("gap experiment gap={gap} bps={bps} probe={p} {} {}: onchain={:?} host={:?}", dir.name(), amt, o.custom_code, host_code));
                }
                // phantom = how far the strict guard is from passing
                let mut m2 = m.clone();
                let detail = ix_math::swap(&mut m2, now_p, dir, amt, 0).ok().map(|so| {
                    let gi = ix_math::solvency(&m2, dir, amt, so.swap_in, so.output_u64, &g);
                    gi.owed_yes.max(gi.owed_no) as i128 - gi.post_vault as i128
                });
                cells.insert(format!("{}_{}usdc", dir.name(), amt / USDC), json!({"ok": o.ok, "code": o.custom_code, "obligation_minus_vault": detail}));
            }
            rows.push(json!({"gap_s": gap, "seed_bps": bps, "probe_s_after_first_deposit": p, "swaps": cells}));
        }
    }
    json!({"rows": rows, "host_predicts_onchain_outcome": format!("{agree}/{total}"),
           "note": "gap = seconds between initialize_market and the first deposit_liquidity; probe = seconds after that deposit at which a swap is simulated (it performs the first accrual). obligation_minus_vault > 0 means the swap.rs solvency guard fails (6015)."})
}

/// USDC needed (exact-in UsdcToYes, 2% fee included) to receive at least `n_yes`.
fn usdc_for_yes(m: &Market, now: i64, n_yes: u64, vault: u64) -> Option<u64> {
    let g = ix_math::Guards { yes_supply: 0, no_supply: 0, vault_amount: vault };
    let out = |a: u64| {
        let mut mm = m.clone();
        ix_math::swap_guarded(&mut mm, now, Direction::UsdcToYes, a, 0, Some(&g)).ok().map(|(o, _)| o.output_u64)
    };
    let (mut lo, mut hi) = (1u64, n_yes.max(1));
    while out(hi).map_or(true, |o| o < n_yes) {
        if hi > u64::MAX / 4 || out(hi).is_none() && hi > 1 << 50 {
            return None;
        }
        hi *= 2;
        if out(hi).is_none() {
            return None;
        }
    }
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if out(mid).map_or(false, |o| o >= n_yes) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Some(lo)
}

/// Host-math table (pm_math/accrual/ix_math are bit-exact vs the deployed program,
/// see the quote grid): for a rung seeded with deposit D at price P (init + first
/// deposit in the same second, 52 h window, buy 60 s later), the USDC cost of buying
/// 2X YES (X = cover) and the average fill vs spot (fee included).
fn seed_sizing_table() -> Value {
    let dur = 52 * 3600;
    let deposits = [250u64, 1_000, 2_500, 10_000, 25_000, 100_000];
    let covers = [50u64, 100, 250];
    let mut rows = Vec::new();
    for bps in [200u16, 500, 1000, 2000, 3500] {
        for &d in &deposits {
            let mut m = Market::after_initialize(1, T0, T0 + dur, bps);
            let mut lp = empty_lp();
            ix_math::deposit(&mut m, &mut lp, T0, d * USDC).expect("deposit");
            let now = T0 + 60;
            let spot = ix_math::fresh_price_lut(&m, now).unwrap().to_num::<f64>();
            let l_eff = m.l_effective(T0).unwrap().to_num::<f64>() / 1e6;
            let pool_value = (bits_to_f64(m.reserve_yes) * spot + bits_to_f64(m.reserve_no) * (1.0 - spot)) / 1e6;
            let mut cells = Vec::new();
            for &x in &covers {
                let n = 2 * x * USDC;
                match usdc_for_yes(&m, now, n, d * USDC) {
                    Some(cost) => {
                        let avg = cost as f64 / n as f64;
                        cells.push(json!({"cover_usdc": x, "yes_bought": 2 * x, "usdc_cost": cost as f64 / 1e6, "avg_price": avg, "avg_over_spot_pct": 100.0 * (avg / spot - 1.0)}));
                    }
                    None => cells.push(json!({"cover_usdc": x, "yes_bought": 2 * x, "error": "not reachable"})),
                }
            }
            rows.push(json!({"seed_bps": bps, "deposit_usdc": d, "spot_at_buy": spot, "l_eff_usdc": l_eff, "pool_value_usdc": pool_value,
                             "pool_value_over_deposit": pool_value / d as f64, "buys": cells}));
        }
    }
    json!({"rows": rows, "assumptions": "52h window, buy at T0+60 s (one accrual), exact-in UsdcToYes with 2% fee, cover X = 2X YES (reflection replication). Host math == program (bit-exact)."})
}
