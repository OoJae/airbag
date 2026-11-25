//! Host model of one rung's full cycle across the three programs, driven by
//! the same pure functions the handlers call, on the bit-exact pm-AMM replica
//! (`airbag_math::pm_amm`, 109/109 golden vectors against the deployed ELF):
//!
//! seed (`seed_rung`) → buys (`buy_claim`: exact floored quote at the gate's
//! D*, swap with `min_output = 2X`, `buy_cost` with the same D* floor (F7),
//! caps + I1 in `lock_reserve`) → sell-backs (`sell_back`) → touches
//! (`prove_touch`: rule (a) up to the rung's size threshold, then rule (b) for
//! the rest (risk 9), `claim_payable`, `pay_claim`, drawdown breaker, prover
//! bounty) → final lock (`withdraw_liquidity`) →
//! pre-resolution `redeem_pair` → 5-checkpoint fixing → `resolve_market` →
//! `expire_batch` → `collect` (`claim_winnings`) → `forward_creator_fees` +
//! `sweep_fees`.
//!
//! Checked after every step:
//! - I1 reserve >= Σ open cover; the vault's lock books equal the open claims;
//! - I2 escrow holds exactly 2X YES per open claim;
//! - I3 every claim leaves `Open` once (at the end every claim is terminal);
//! - YES/NO supplies equal the tokens held (escrow + vault + buyers' dust);
//! - USDC is conserved to the base unit across buyers, the reserve, the
//!   pm-AMM collateral vault, the DAO and creator fee accounts, the fee pools
//!   and the prover.
//!
//! At the end the vault books reconcile: reserve = start − seed + loadings −
//! payouts + collected + reserve share of fees, and every holder of winning
//! dust can still redeem it (pm-AMM solvency).
//!
//! Not modelled (no oracle here): the D* sales band and the stale-pool z-band,
//! which are host-tested in `airbag_guard::pricing`. Touches arrive at random
//! times, not from a price path, so the printed vault P&L is an accounting
//! stress figure (it also trips the drawdown breaker), not an economic
//! estimate; the economics belong to the Monte Carlo launch gate.

use airbag_claims::logic::{check_sale_window, claim_payable, close_claim};
use airbag_guard::caps::{self, CapParams, DrawdownWindow};
use airbag_guard::claim::{expiry_due, ClaimStatus, EscrowBook};
use airbag_guard::fixing::{self, CheckpointStatus, CheckpointView, FixingPolicy, TOTAL_SLOTS};
use airbag_guard::pricing;
use airbag_guard::pyth::{barrier_e18, TouchEvidence, TouchRule};
use airbag_guard::BarrierDirection;
use airbag_math::pm_amm::{self, Direction, Guards, LpPosition, MarketState};
use airbag_vault::logic::{record_payout, Books};

/// The modelled rung's product class (the vault books cover per class).
const CLASS: u8 = airbag_guard::caps::CLASS_COVER;
use airbag_vault::state::Vault;

const USD: u64 = 1_000_000;
const T0: i64 = 1_795_046_400;
const HORIZON: i64 = 52 * 3_600;
const ARM_DELAY: i64 = 30;
const PROOF_GRACE: i64 = 3_600;
const MIN_TIME_TO_EXPIRY: i64 = 600;
const FINAL_LOCK: i64 = 300;
const SIZE_THRESHOLD: u64 = 1_000 * USD;
const DRAWDOWN_BPS: u64 = 1_000;
const DRAWDOWN_WINDOW: i64 = 86_400;
const GAS: u64 = 100_000;
/// BTC "S_T <= 62,000" (1e-8 USD).
const BARRIER_E8: i64 = 6_200_000_000_000;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[derive(Clone, Copy)]
struct ClaimRec {
    status: u8,
    t0: i64,
    cover: u64,
}

#[derive(Default, Clone, Copy)]
struct World {
    // USDC (base units)
    buyers: u64,
    reserve: u64,
    pm_vault: u64,
    dao: u64,
    creator: u64,
    bounty_pool: u64,
    captains: u64,
    treasury: u64,
    prover: u64,
    // outcome-token supplies (the pm-AMM's solvency guard reads them)
    yes_supply: u64,
    no_supply: u64,
    // outcome-token holdings
    escrow_yes: u64,
    vault_yes: u64,
    vault_no: u64,
    buyers_yes: u64,
    // books
    books: Books,
    rung_locked: u64,
    escrow: EscrowBook,
    dd: DrawdownWindow,
    halted_until: i64,
    // tallies
    seeded: u64,
    loadings: u64,
    paid: u64,
    collected: u64,
    fee_to_reserve: u64,
    /// the escrow's cumulative rule-(a) payouts (risk 9)
    single_paid: u64,
}

impl World {
    fn usdc_total(&self) -> u64 {
        self.buyers
            + self.reserve
            + self.pm_vault
            + self.dao
            + self.creator
            + self.bounty_pool
            + self.captains
            + self.treasury
            + self.prover
    }

    fn guards(&self) -> Guards {
        Guards { yes_supply: self.yes_supply, no_supply: self.no_supply, vault_amount: self.pm_vault }
    }
}

#[derive(Default, Debug)]
struct Tally {
    bought: u32,
    quote_failed: u32,
    cap_rejected: u32,
    halted: u32,
    sold: u32,
    paid: u32,
    expired: u32,
    touches: u32,
    /// touches that needed a rule-(b) proof after the rule-(a) budget ran out
    pair_proofs: u32,
    /// buys whose loading was priced on the anchor D* (above the fill)
    floored: u32,
}

fn ad() -> usize {
    Vault::asset_dir_index(1, 0)
}

fn check(w: &World, claims: &[ClaimRec], usdc0: u64) {
    assert_eq!(w.usdc_total(), usdc0, "USDC conservation");
    caps::check_reserve_covers(w.reserve, w.books.locked_total).expect("I1");
    w.escrow.check_balance(w.escrow_yes).expect("I2");
    assert_eq!(w.escrow_yes, w.escrow.escrowed_yes, "no donations in the model: escrow balance == books");
    let open: Vec<&ClaimRec> = claims.iter().filter(|c| c.status == ClaimStatus::Open as u8).collect();
    let open_cover: u64 = open.iter().map(|c| c.cover).sum();
    assert_eq!(w.books.locked_total, open_cover);
    assert_eq!(w.books.locked_by_asset_dir[ad()], open_cover);
    assert_eq!(w.rung_locked, open_cover);
    assert_eq!(w.books.open_claims as usize, open.len());
    assert_eq!(w.escrow.open_cover, open_cover);
    assert_eq!(w.escrow.open_claims as usize, open.len());
    assert_eq!(w.yes_supply, w.escrow_yes + w.vault_yes + w.buyers_yes, "YES supply");
    assert_eq!(w.no_supply, w.vault_no, "NO supply");
}

/// `buy_claim`: returns false when the program would revert (nothing changes).
/// `anchor_jitter_bps`: the gate's D* relative to the pool price before the buy
/// (the model has no oracle; the stale-pool band keeps them close), so the
/// premium's anchor floor (F7) is exercised both above and below the fill.
#[allow(clippy::too_many_arguments)]
fn buy(w: &mut World, m: &mut MarketState, claims: &mut Vec<ClaimRec>, t: &mut Tally, now: i64, cover: u64, anchor_jitter_bps: i64) -> bool {
    if now < w.halted_until {
        t.halted += 1;
        return false;
    }
    let params = pricing::premium_params(12_500, 1_000, 0, GAS).unwrap();
    let p0 = airbag_math::pm_amm::quote::spot_price_lut(m, now).unwrap();
    let dstar = p0 * airbag_math::I80F48::from_num(10_000 + anchor_jitter_bps) / airbag_math::I80F48::from_num(10_000);
    // the client sizes amount_in with the exact floored quote at the gate's D*;
    // the program checks the rest
    let q = match airbag_math::claim_quote_floored(m, now, cover, &params, dstar, Some(&w.guards()), u64::MAX) {
        Ok(q) => q,
        Err(_) => {
            t.quote_failed += 1;
            return false;
        }
    };
    let mut m2 = m.clone();
    let s = pm_amm::swap(&mut m2, now, Direction::UsdcToYes, q.amount_in, 2 * cover, Some(&w.guards())).expect("quoted swap executes");
    assert_eq!(s.output, q.tokens_out);
    let cost = pricing::buy_cost(cover, q.amount_in, s.output, dstar, &params).unwrap();
    assert_eq!(cost.loading as i128, q.reserve_contribution, "on-chain cost == off-chain quote");
    assert_eq!(cost.total, q.amount_in + cost.loading);
    if dstar > cost.p_bar {
        t.floored += 1;
    }
    // lock_reserve runs after the loading has landed; a failed lock reverts the buy
    let reserve_after = w.reserve + cost.loading;
    let pool_value = pricing::pool_value_now(&m2, now).unwrap();
    let (mut books, mut rung_locked) = (w.books, w.rung_locked);
    if books.lock(&mut rung_locked, ad(), CLASS, cover, reserve_after, pool_value, &CapParams::STARTER).is_err() {
        t.cap_rejected += 1;
        return false;
    }
    let mut escrow = w.escrow;
    assert_eq!(escrow.open(cover).unwrap(), 2 * cover);
    // commit
    *m = m2;
    w.buyers -= cost.total;
    w.pm_vault += s.swap_in;
    w.dao += s.dao_cut;
    w.creator += s.creator_cut;
    w.reserve = reserve_after;
    w.yes_supply += s.output;
    w.escrow_yes += 2 * cover;
    w.buyers_yes += s.output - 2 * cover;
    w.books = books;
    w.rung_locked = rung_locked;
    w.escrow = escrow;
    w.dd.roll_if_due(now, reserve_after, DRAWDOWN_WINDOW);
    w.dd.record_premium(cost.loading);
    w.loadings += cost.loading;
    claims.push(ClaimRec { status: ClaimStatus::Open as u8, t0: now, cover });
    t.bought += 1;
    true
}

/// `sell_back` of claim `i` (owner-signed): the escrow sells 2X YES, the owner
/// gets the proceeds, the lock is released. The loading is not refunded.
fn sell(w: &mut World, m: &mut MarketState, claims: &mut [ClaimRec], t: &mut Tally, now: i64, i: usize) {
    let c = claims[i];
    let mut m2 = m.clone();
    let Ok(s) = pm_amm::swap(&mut m2, now, Direction::YesToUsdc, 2 * c.cover, 0, Some(&w.guards())) else {
        return; // the pm-AMM refused: the whole sell_back reverts
    };
    let mut status = c.status;
    let mut escrow = w.escrow;
    assert_eq!(close_claim(&mut status, &mut escrow, c.cover, ClaimStatus::Sold).unwrap(), 2 * c.cover);
    let (mut books, mut rung_locked) = (w.books, w.rung_locked);
    books.release(&mut rung_locked, ad(), CLASS, c.cover, 1).unwrap();
    *m = m2;
    claims[i].status = status;
    w.escrow = escrow;
    w.books = books;
    w.rung_locked = rung_locked;
    w.escrow_yes -= 2 * c.cover;
    w.yes_supply -= 2 * c.cover;
    w.pm_vault -= s.output;
    w.buyers += s.user_receives;
    w.dao += s.dao_cut;
    w.creator += s.creator_cut;
    t.sold += 1;
}

/// A touch: a rule-(a) proof first (it pays the rung at most the size
/// threshold in total, risk 9), then a rule-(b) proof for whatever is left.
fn prove(w: &mut World, claims: &mut [ClaimRec], t: &mut Tally, now: i64, publish_time: i64) {
    prove_rule(w, claims, t, now, publish_time, TouchRule::Single);
    let left = claims.iter().filter(|c| c.status == ClaimStatus::Open as u8 && c.t0 + ARM_DELAY <= publish_time).count();
    if left > 0 {
        assert!(w.single_paid + claims.iter().filter(|c| c.status == ClaimStatus::Open as u8 && c.t0 + ARM_DELAY <= publish_time).map(|c| c.cover).min().unwrap() > SIZE_THRESHOLD);
        t.pair_proofs += 1;
        prove_rule(w, claims, t, now, publish_time, TouchRule::Pair);
    }
    assert!(w.single_paid <= SIZE_THRESHOLD, "risk 9: rule (a) never pays a rung more than the threshold");
}

/// `prove_touch` with one proof published at `publish_time`, paying every
/// eligible claim in one batch (duplicates included, to exercise I3).
fn prove_rule(w: &mut World, claims: &mut [ClaimRec], t: &mut Tally, now: i64, publish_time: i64, rule: TouchRule) {
    let ev = TouchEvidence {
        rule,
        earliest_publish_time: publish_time,
        latest_publish_time: publish_time,
        price_e18: barrier_e18(BARRIER_E8).unwrap() - 1,
        posted_slot: 1,
        write_authority: [0; 32],
    };
    let mut batch: Vec<usize> = (0..claims.len()).collect();
    batch.extend(0..claims.len()); // every claim listed twice
    let (mut n, mut tokens) = (0u64, 0u64);
    for i in batch {
        let c = claims[i];
        let Some(single) = claim_payable(c.status, c.t0, c.cover, &ev, ARM_DELAY, SIZE_THRESHOLD, w.single_paid) else {
            continue;
        };
        w.single_paid = single;
        let mut status = c.status;
        let mut escrow = w.escrow;
        tokens += close_claim(&mut status, &mut escrow, c.cover, ClaimStatus::Paid).unwrap();
        claims[i].status = status;
        w.escrow = escrow;
        // vault.pay_claim
        let nav_before = w.reserve;
        w.reserve -= c.cover;
        w.buyers += c.cover;
        let (mut books, mut rung_locked) = (w.books, w.rung_locked);
        books.release(&mut rung_locked, ad(), CLASS, c.cover, 1).unwrap();
        w.books = books;
        w.rung_locked = rung_locked;
        if record_payout(&mut w.dd, now, nav_before, c.cover, DRAWDOWN_WINDOW, DRAWDOWN_BPS) {
            w.halted_until = now + DRAWDOWN_WINDOW;
        }
        caps::check_reserve_covers(w.reserve, w.books.locked_total).expect("I1 after each payout");
        w.paid += c.cover;
        n += 1;
    }
    // escrowed YES of the paid claims → vault; prover bounty g × paid, capped by the pool
    w.escrow_yes -= tokens;
    w.vault_yes += tokens;
    let bounty = (GAS * n).min(w.bounty_pool);
    w.bounty_pool -= bounty;
    w.prover += bounty;
    t.paid += n as u32;
    t.touches += 1;
}

fn fixing_views(yes_wins: bool, recorded_at: i64) -> [CheckpointView; TOTAL_SLOTS] {
    let b = barrier_e18(BARRIER_E8).unwrap();
    let d: [i128; 5] = if yes_wins { [-5, -1, 0, 3, -2] } else { [5, 1, 2, -3, 4] };
    let mut v = [CheckpointView::EMPTY; TOTAL_SLOTS];
    for (k, off) in d.iter().enumerate() {
        v[k] = CheckpointView { status: CheckpointStatus::Recorded, value_e18: b + off * 10i128.pow(16), recorded_at };
    }
    v
}

fn run(seed: u64) -> (World, Tally, u64) {
    let mut rng = Rng(seed);
    let end = T0 + HORIZON;
    let seed_bps = [300u16, 500, 1_000, 2_000][rng.below(4) as usize];
    let mut m = MarketState::after_initialize(rng.below(1 << 47) + 1, T0, end, seed_bps);
    let mut lp = LpPosition::default();
    let mut w = World { buyers: 1_000_000 * USD, reserve: 13_000 * USD, bounty_pool: 50 * USD, ..World::default() };
    let usdc0 = w.usdc_total();
    let reserve0 = w.reserve;
    let mut claims: Vec<ClaimRec> = Vec::new();
    let mut t = Tally::default();

    // seed_rung, same clock second as initialize_market; free reserve only
    let d = 10_000 * USD;
    caps::check_free(d, w.reserve, w.books.locked_total).unwrap();
    pm_amm::deposit(&mut m, &mut lp, T0, d).unwrap();
    w.reserve -= d;
    w.pm_vault += d;
    w.seeded = d;
    check(&w, &claims, usdc0);

    // trading until the sales window closes
    let mut now = T0;
    loop {
        now += 1 + rng.below(1_500) as i64;
        if check_sale_window(now, end, MIN_TIME_TO_EXPIRY, FINAL_LOCK, false).is_err() {
            break;
        }
        match rng.below(12) {
            0..=6 => {
                let cover = USD * (1 + rng.below(100));
                let jitter = rng.below(2_001) as i64 - 1_000; // D* within ±10 % of the pool price
                buy(&mut w, &mut m, &mut claims, &mut t, now, cover, jitter);
            }
            7 | 8 => {
                let open: Vec<usize> = (0..claims.len()).filter(|&i| claims[i].status == ClaimStatus::Open as u8).collect();
                if !open.is_empty() {
                    let i = open[rng.below(open.len() as u64) as usize];
                    sell(&mut w, &mut m, &mut claims, &mut t, now, i);
                }
            }
            9 if rng.below(3) == 0 => {
                // a verified print through B, proven a few seconds later
                prove(&mut w, &mut claims, &mut t, now + 3, now);
            }
            _ => {}
        }
        check(&w, &claims, usdc0);
    }

    // final_lock at T − 5 min: all shares out, YES and NO to the vault (no USDC)
    let lock_at = end - FINAL_LOCK;
    let shares = lp.shares;
    let wo = pm_amm::withdraw(&mut m, &mut lp, lock_at, shares).unwrap();
    w.vault_yes += wo.yes_minted;
    w.vault_no += wo.no_minted;
    w.yes_supply += wo.yes_minted;
    w.no_supply += wo.no_minted;
    check(&w, &claims, usdc0);
    // collect before resolution: redeem matched pairs into the reserve
    let pairs = w.vault_yes.min(w.vault_no);
    w.pm_vault = w.pm_vault.checked_sub(pairs).expect("pm-AMM vault covers redeemed pairs");
    w.reserve += pairs;
    w.collected += pairs;
    w.vault_yes -= pairs;
    w.vault_no -= pairs;
    w.yes_supply -= pairs;
    w.no_supply -= pairs;
    check(&w, &claims, usdc0);

    // fixing: 5 checkpoints after T, final after the challenge window; resolve
    let yes_wins = rng.below(2) == 0;
    if yes_wins {
        // S_T <= B means a print at or below B existed at T: it is provable
        prove(&mut w, &mut claims, &mut t, end + 30, end);
        check(&w, &claims, usdc0);
    }
    let policy = FixingPolicy::PLAN_DEFAULT;
    let settle_at = end + 60 + policy.challenge_window_s;
    let s = fixing::settle_normal(&fixing_views(yes_wins, end + 60), settle_at, &policy).unwrap();
    assert_eq!(fixing::outcome_yes(BarrierDirection::Down, s.value_e18, BARRIER_E8).unwrap(), yes_wins);
    pm_amm::resolve(&mut m, settle_at, yes_wins).unwrap();

    // expire_batch after T + grace: every remaining open claim
    let expire_at = end + PROOF_GRACE + 1;
    assert!(expiry_due(expire_at, end, PROOF_GRACE, 0, false));
    assert!(!expiry_due(expire_at - 1, end, PROOF_GRACE, 0, false));
    let (mut n, mut cover, mut tokens) = (0u64, 0u64, 0u64);
    for c in claims.iter_mut().filter(|c| c.status == ClaimStatus::Open as u8) {
        let mut escrow = w.escrow;
        tokens += close_claim(&mut c.status, &mut escrow, c.cover, ClaimStatus::Expired).unwrap();
        w.escrow = escrow;
        n += 1;
        cover += c.cover;
    }
    if n > 0 {
        let (mut books, mut rung_locked) = (w.books, w.rung_locked);
        books.release(&mut rung_locked, ad(), CLASS, cover, n).unwrap();
        w.books = books;
        w.rung_locked = rung_locked;
        w.escrow_yes -= tokens;
        w.vault_yes += tokens;
        t.expired += n as u32;
    }
    check(&w, &claims, usdc0);

    // collect after resolution: claim_winnings burns all vault YES/NO
    if w.vault_yes > 0 || w.vault_no > 0 {
        let payout = pm_amm::claim_winnings_payout(&m, w.vault_yes, w.vault_no, w.pm_vault).expect("pm-AMM solvent for the vault");
        w.pm_vault -= payout;
        w.reserve += payout;
        w.collected += payout;
        w.yes_supply -= w.vault_yes;
        w.no_supply -= w.vault_no;
        w.vault_yes = 0;
        w.vault_no = 0;
    }
    // forward_creator_fees + sweep_fees (immutable 40/25/15/20 split)
    let split = caps::fee_split(w.creator);
    assert_eq!(split.reserve + split.bounty + split.captains + split.treasury, w.creator);
    w.creator = 0;
    w.reserve += split.reserve;
    w.fee_to_reserve += split.reserve;
    w.bounty_pool += split.bounty;
    w.captains += split.captains;
    w.treasury += split.treasury;
    check(&w, &claims, usdc0);

    // buyers redeem their winning dust: the pm-AMM vault must still cover it
    if w.buyers_yes > 0 {
        let payout = pm_amm::claim_winnings_payout(&m, w.buyers_yes, 0, w.pm_vault).expect("pm-AMM solvent for dust holders");
        w.pm_vault -= payout;
        w.buyers += payout;
        w.yes_supply -= w.buyers_yes;
        w.buyers_yes = 0;
    }
    check(&w, &claims, usdc0);

    // terminal state: every claim closed once, books empty, vault reconciles
    assert!(claims.iter().all(|c| ClaimStatus::from_u8(c.status).unwrap().is_terminal()));
    assert_eq!(t.paid + t.sold + t.expired, t.bought, "I3: exactly one terminal state per claim");
    assert_eq!(w.books, Books::default());
    assert_eq!(w.escrow, EscrowBook::default());
    assert_eq!((w.escrow_yes, w.vault_yes, w.vault_no, w.yes_supply, w.no_supply), (0, 0, 0, 0, 0));
    assert_eq!(
        w.reserve as i128,
        reserve0 as i128 - w.seeded as i128 + w.loadings as i128 - w.paid as i128 + w.collected as i128 + w.fee_to_reserve as i128,
        "vault books reconcile to the base unit"
    );
    (w, t, reserve0)
}

#[test]
fn rung_lifecycle_keeps_every_invariant_and_reconciles() {
    let mut runs = 0;
    let (mut floored, mut pair_proofs) = (0u32, 0u32);
    for seed in [0x9e37_79b9_7f4a_7c15u64, 0x2545_f491_4f6c_dd1d, 0x1234_5678_9abc_def1, 0xdead_beef_cafe_f00d, 0x0f0f_1e1e_2d2d_3c3c, 0x7777_aaaa_5555_3333] {
        let (w, t, reserve0) = run(seed);
        runs += 1;
        let pnl = w.reserve as i128 - reserve0 as i128;
        println!(
            "seed {seed:#018x}: {t:?}; reserve {:.2} → {:.2} USDC (net {:+.2}; seed {:.0} collected back {:.2}, loadings {:.2}, payouts {:.2}); pm-AMM vault left {:.6}",
            reserve0 as f64 / 1e6,
            w.reserve as f64 / 1e6,
            pnl as f64 / 1e6,
            w.seeded as f64 / 1e6,
            w.collected as f64 / 1e6,
            w.loadings as f64 / 1e6,
            w.paid as f64 / 1e6,
            w.pm_vault as f64 / 1e6,
        );
        assert!(t.bought > 0, "seed {seed:#x}: the model must exercise buys");
        floored += t.floored;
        pair_proofs += t.pair_proofs;
    }
    assert_eq!(runs, 6);
    assert!(floored > 0, "some buys must be priced on the anchor floor (F7)");
    assert!(pair_proofs > 0, "some touches must exhaust the rule-(a) budget (risk 9)");
}
