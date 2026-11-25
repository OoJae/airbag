//! Pure vault accounting (host-tested). Handlers load accounts, call these, and
//! write the result back, so the invariants are tested here without a VM:
//! - I1: reserve balance >= locked_total after every operation;
//! - I8: tier, per-rung and per asset-direction caps;
//! - locks are released exactly once per claim (underflow is an error).

use crate::state::*;
use airbag_guard::caps::{self, CapParams, DrawdownWindow, LockRequest, LockTotals};
use airbag_guard::error::{GuardError, GuardResult};
use airbag_math::pm_amm::MarketState;

/// The lock books a claim touches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Books {
    pub locked_total: u64,
    pub locked_by_asset_dir: [u64; ASSET_DIRS],
    pub locked_by_class: [u64; NUM_CLASSES],
    pub open_claims: u64,
}

impl Books {
    pub fn from_vault(v: &Vault) -> Self {
        Books {
            locked_total: v.locked_total,
            locked_by_asset_dir: v.locked_by_asset_dir,
            locked_by_class: v.locked_by_class,
            open_claims: v.open_claims,
        }
    }

    pub fn store(&self, v: &mut Vault) {
        v.locked_total = self.locked_total;
        v.locked_by_asset_dir = self.locked_by_asset_dir;
        v.locked_by_class = self.locked_by_class;
        v.open_claims = self.open_claims;
    }

    fn class_index(class: u8) -> GuardResult<usize> {
        let c = class as usize;
        if c < NUM_CLASSES {
            Ok(c)
        } else {
            Err(GuardError::ArithmeticRange)
        }
    }

    /// Lock `cover` for a new claim on a rung (asset-direction index `ad`,
    /// product class `class`). `own_pool_value` is the vault's share of the
    /// pool's value ([`airbag_guard::pricing::own_pool_value`], P1-L3).
    #[allow(clippy::too_many_arguments)]
    pub fn lock(&mut self, rung_locked: &mut u64, ad: usize, class: u8, cover: u64, reserve_balance: u64, own_pool_value: u64, p: &CapParams) -> GuardResult<()> {
        let c = Self::class_index(class)?;
        let t = caps::check_lock(
            &LockRequest {
                cover,
                reserve_balance,
                locked_total: self.locked_total,
                locked_rung: *rung_locked,
                locked_asset_dir: self.locked_by_asset_dir[ad],
                class,
                locked_class: self.locked_by_class[c],
                pool_value: own_pool_value,
            },
            p,
        )?;
        self.locked_total = t.locked_total;
        self.locked_by_asset_dir[ad] = t.locked_asset_dir;
        self.locked_by_class[c] = t.locked_class;
        *rung_locked = t.locked_rung;
        self.open_claims = self.open_claims.checked_add(1).ok_or(GuardError::MathOverflow)?;
        Ok(())
    }

    /// Release `cover` (payout, expiry or sell-back).
    pub fn release(&mut self, rung_locked: &mut u64, ad: usize, class: u8, cover: u64, claims: u64) -> GuardResult<()> {
        let c = Self::class_index(class)?;
        let t = caps::release(
            &LockTotals {
                locked_total: self.locked_total,
                locked_rung: *rung_locked,
                locked_asset_dir: self.locked_by_asset_dir[ad],
                locked_class: self.locked_by_class[c],
            },
            cover,
        )?;
        self.locked_total = t.locked_total;
        self.locked_by_asset_dir[ad] = t.locked_asset_dir;
        self.locked_by_class[c] = t.locked_class;
        *rung_locked = t.locked_rung;
        self.open_claims = self.open_claims.checked_sub(claims).ok_or(GuardError::MathOverflow)?;
        Ok(())
    }
}

/// The pm-AMM call `collect` makes, if any.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CollectPath {
    /// After resolution: burn every YES and NO and receive the winning side.
    ClaimWinnings,
    /// Before resolution: redeem matched YES/NO pairs at par.
    RedeemPairs,
}

/// `collect` is permissionless, so before resolution it may only redeem pairs
/// once the rung is past its final lock. Earlier, the vault's YES and NO are
/// its re-anchoring stock (there is no `mint_pair`; INTERFACE.md §13.3), and
/// anyone could have burned them pair by pair at any time, leaving the keeper
/// unable to walk the pool back to the anchor and so blocking sales on the
/// rung through the stale-pool guard (review finding R3).
pub fn collect_path(resolved: bool, inventory_status: u8) -> Option<CollectPath> {
    if resolved {
        Some(CollectPath::ClaimWinnings)
    } else if inventory_status == INV_LOCKED {
        Some(CollectPath::RedeemPairs)
    } else {
        None
    }
}

/// Record a payout in the drawdown window; returns true when the breaker trips.
pub fn record_payout(w: &mut DrawdownWindow, now: i64, nav_now: u64, amount: u64, window_s: i64, drawdown_bps: u64) -> bool {
    w.roll_if_due(now, nav_now, window_s);
    w.record_paid(amount);
    w.breached(drawdown_bps)
}

/// Preconditions of the vault's first (and only) deposit into a rung's pool
/// (INTERFACE.md §13.2.2 and §13.4.3).
pub fn check_first_deposit(m: &MarketState, now: i64, market_authority: &[u8; 32]) -> Result<(), &'static str> {
    if &m.authority != market_authority {
        return Err("market authority is not the Airbag MarketAuthority PDA");
    }
    if m.total_lp_shares != 0 || m.l_zero != 0 {
        return Err("market already seeded");
    }
    if m.resolved {
        return Err("market resolved");
    }
    if m.start_ts != now {
        return Err("first deposit must land in the same second as initialize_market");
    }
    Ok(())
}

/// Largest per-rung pool-value multiple a config may set (0 = off).
pub const MAX_POOL_MULTIPLE: u64 = 100;

/// Vault params sanity limits. `timelock_s` has the same compile-time 72 h
/// floor as the rungs config (`airbag_rungs::state::MIN_TIMELOCK_S`, review O3;
/// relaxed only by the `devnet` feature).
pub fn validate_params(p: &VaultParams) -> bool {
    p.admin != anchor_lang::prelude::Pubkey::default()
        && p.timelock_s >= airbag_rungs::state::MIN_TIMELOCK_S
        && p.tier < 3
        && p.tier_caps.windows(2).all(|w| w[0] <= w[1])
        && p.tier_caps[0] > 0
        && p.rung_cap_bps_of_reserve <= caps::BPS_DENOM
        && p.asset_dir_cap_bps <= caps::BPS_DENOM
        // 0 = the pool-value cap is off (capital model v2); otherwise a sane multiple
        && p.rung_cap_pool_multiple <= MAX_POOL_MULTIPLE
        && p.class_cap_bps.iter().all(|&c| c <= caps::BPS_DENOM)
        && p.drawdown_bps > 0
        && p.drawdown_window_s > 0
        && p.max_seed_per_rung >= pm_amm_cpi::limits::MIN_DEPOSIT
}

/// The confidence breaker's condition for one print: a positive price whose
/// conf exceeds `max_bps` of it. Any other `conf_within` error (a non-positive
/// price) is not "wide" and cannot trip the breaker (review finding L6).
pub fn conf_wide(m: &airbag_guard::pyth::PriceFeedMessage, max_bps: u64) -> bool {
    matches!(airbag_guard::pyth::conf_within(m.price, m.conf, max_bps), Err(GuardError::ConfTooWide { .. }))
}

/// The 4σ breaker's pair (review O10): both prints are grid crossings
/// (`airbag_guard::pyth::grid_crossing` on the sampler grid) and the earlier
/// grid point is exactly `lag` (`airbag_rungs::logic::breaker_grid_lag`, 300 s
/// by default) before the later one. Before this, any two prints 240–360 s
/// apart were accepted, and choosing the pair with the largest move made the
/// 4σ test fire more often than nominal.
pub fn breaker_pair_on_grid(grid_a: i64, grid_b: i64, lag: i64) -> bool {
    lag > 0 && grid_b.checked_sub(grid_a) == Some(lag)
}

/// The 4σ breaker: `z > threshold_e2 / 100`.
pub fn sigma_breach(z: airbag_math::I80F48, threshold_e2: u64) -> bool {
    let t = airbag_math::I80F48::from_num(threshold_e2) / airbag_math::I80F48::from_num(100);
    z > t
}

#[cfg(test)]
mod tests {
    use super::*;
    use airbag_guard::caps::CapParams;

    const USD: u64 = 1_000_000;

    #[test]
    fn ids_match_guard_constants() {
        assert_eq!(crate::ID.to_bytes(), airbag_guard::ids::AIRBAG_VAULT_ID);
        assert_eq!(crate::constants::CLAIMS_PROGRAM_ID.to_bytes(), airbag_guard::ids::AIRBAG_CLAIMS_ID);
    }

    #[test]
    fn seed_rung_discriminator_matches_the_rungs_introspection_constant() {
        use anchor_lang::Discriminator;
        assert_eq!(crate::instruction::SeedRung::DISCRIMINATOR, &airbag_rungs::constants::SEED_RUNG_DISC[..]);
    }

    #[test]
    fn lock_release_round_trip() {
        let p = CapParams::STARTER;
        let mut b = Books::default();
        let mut rung = 0u64;
        let ad = Vault::asset_dir_index(1, 0);
        b.lock(&mut rung, ad, CLASS_LADDER, 100 * USD, 3_000 * USD, 1_000 * USD, &p).unwrap();
        b.lock(&mut rung, ad, CLASS_LADDER, 50 * USD, 3_000 * USD, 1_000 * USD, &p).unwrap();
        assert_eq!((b.locked_total, rung, b.locked_by_asset_dir[ad], b.open_claims), (150 * USD, 150 * USD, 150 * USD, 2));
        assert_eq!(b.locked_by_class, [0, 150 * USD]);
        b.release(&mut rung, ad, CLASS_LADDER, 100 * USD, 1).unwrap();
        b.release(&mut rung, ad, CLASS_LADDER, 50 * USD, 1).unwrap();
        assert_eq!(b, Books::default());
        assert!(b.release(&mut rung, ad, CLASS_LADDER, 1, 1).is_err(), "double release is an error");
        assert!(b.lock(&mut rung, ad, 2, 1, 3_000 * USD, 1_000 * USD, &p).is_err(), "no third class");
    }

    /// Randomized sequences of buys, payouts, expiries, team withdrawals and
    /// seeds: I1 holds after every step and every lock respects the caps.
    #[test]
    fn randomized_vault_sequences_keep_i1_and_caps() {
        let mut s: u64 = 0x2545_f491_4f6c_dd1d;
        let mut rnd = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s
        };
        for (round, p) in [CapParams::STARTER, CapParams::RECOVERABLE_FIRST].iter().cycle().take(50).enumerate() {
            let p = *p;
            let mut reserve = 3_000 * USD;
            let mut b = Books::default();
            let mut rungs = [0u64; 6];
            let mut open: Vec<(usize, usize, u64)> = Vec::new();
            let class_of = |r: usize| (r % 2) as u8;
            let _ = round;
            for _ in 0..2_000 {
                match rnd() % 6 {
                    0 | 1 => {
                        let r = (rnd() % 6) as usize;
                        let ad = Vault::asset_dir_index((r % 3) as u8, (r % 2) as u8);
                        let cover = 1 + rnd() % (120 * USD);
                        let loading = cover / 50;
                        reserve += loading; // the loading lands before the lock
                        let pool = (rnd() % 400) * USD;
                        let before = b;
                        match b.lock(&mut rungs[r], ad, class_of(r), cover, reserve, pool, &p) {
                            Ok(()) => {
                                assert!(cover <= p.tier_cap);
                                assert!(rungs[r] <= caps::rung_cap(reserve, pool, &p));
                                if p.rung_cap_pool_multiple > 0 {
                                    assert!(rungs[r] <= pool * p.rung_cap_pool_multiple);
                                }
                                assert!(b.locked_by_asset_dir[ad] <= caps::bps_of(reserve, p.asset_dir_cap_bps));
                                let c = class_of(r) as usize;
                                assert!(b.locked_by_class[c] <= caps::bps_of(reserve, p.class_cap_bps[c]));
                                open.push((r, ad, cover));
                            }
                            Err(_) => assert_eq!(b, before, "a failed lock changes nothing"),
                        }
                    }
                    2 if !open.is_empty() => {
                        // payout: the reserve pays exactly the cover
                        let (r, ad, cover) = open.swap_remove((rnd() as usize) % open.len());
                        b.release(&mut rungs[r], ad, class_of(r), cover, 1).unwrap();
                        reserve -= cover;
                    }
                    3 if !open.is_empty() => {
                        // expiry or sell-back: the lock is released, no USDC moves
                        let (r, ad, cover) = open.swap_remove((rnd() as usize) % open.len());
                        b.release(&mut rungs[r], ad, class_of(r), cover, 1).unwrap();
                    }
                    4 => {
                        // team withdrawal or a seed: free reserve only
                        let want = rnd() % (500 * USD) + 1;
                        if caps::check_free(want, reserve, b.locked_total).is_ok() {
                            reserve -= want;
                        }
                    }
                    _ => reserve += rnd() % (200 * USD), // team deposit or collected winnings
                }
                caps::check_reserve_covers(reserve, b.locked_total).unwrap();
                assert_eq!(b.locked_total, open.iter().map(|o| o.2).sum::<u64>());
                assert_eq!(b.locked_by_class.iter().sum::<u64>(), b.locked_total, "every lock is in exactly one class");
                assert_eq!(b.open_claims as usize, open.len());
            }
        }
    }

    /// R3: before resolution, pairs are redeemed only after the final lock.
    #[test]
    fn collect_waits_for_the_final_lock_before_resolution() {
        assert_eq!(collect_path(false, INV_SEEDED), None, "re-anchoring stock is not burnable by anyone");
        assert_eq!(collect_path(false, INV_LOCKED), Some(CollectPath::RedeemPairs));
        assert_eq!(collect_path(true, INV_SEEDED), Some(CollectPath::ClaimWinnings), "after resolution the pool is over");
        assert_eq!(collect_path(true, INV_LOCKED), Some(CollectPath::ClaimWinnings));
    }

    #[test]
    fn drawdown_breaker_trips_on_net_payouts() {
        let mut w = DrawdownWindow::default();
        assert!(!record_payout(&mut w, 1_000, 10_000 * USD, 500 * USD, 86_400, 1_000));
        w.record_premium(100 * USD);
        assert!(!record_payout(&mut w, 2_000, 10_000 * USD, 600 * USD, 86_400, 1_000)); // net 1,000 = 10 %, not above
        assert!(record_payout(&mut w, 3_000, 10_000 * USD, 1, 86_400, 1_000));
    }

    #[test]
    fn first_deposit_preconditions() {
        let auth = [7u8; 32];
        let mut m = MarketState::after_initialize(42, 1_000, 100_000, 500);
        m.authority = auth;
        assert!(check_first_deposit(&m, 1_000, &auth).is_ok());
        assert!(check_first_deposit(&m, 1_001, &auth).is_err(), "one second later is refused");
        assert!(check_first_deposit(&m, 1_000, &[8u8; 32]).is_err());
        m.total_lp_shares = 1;
        assert!(check_first_deposit(&m, 1_000, &auth).is_err(), "never re-seed");
    }

    /// O3: the vault timelock shares the rungs floor (72 h on mainnet builds).
    #[test]
    fn vault_timelock_floor() {
        let k = anchor_lang::prelude::Pubkey::new_unique();
        let p = VaultParams::starter(k, k, k, k);
        let floor = airbag_rungs::state::MIN_TIMELOCK_S;
        assert!(validate_params(&VaultParams { timelock_s: floor, ..p }));
        assert!(!validate_params(&VaultParams { timelock_s: -1, ..p }));
        if floor > 0 {
            assert_eq!(floor, 72 * 3_600);
            assert!(!validate_params(&VaultParams { timelock_s: floor - 1, ..p }));
            assert!(!validate_params(&VaultParams { timelock_s: 0, ..p }), "no instant vault changes on mainnet builds");
        }
    }

    /// Capital model v2 (research/montecarlo/FINDINGS_v2.md "Recommendation"):
    /// the launch default is Recoverable-first.
    #[test]
    fn recoverable_first_is_the_v2_launch_setup() {
        let k = anchor_lang::prelude::Pubkey::new_unique();
        let p = VaultParams::recoverable_first(k, k, k, k);
        assert!(validate_params(&p));
        assert_eq!(p.max_seed_per_rung, 5_000 * USD, "pm-AMM depth bound (reported privately; see the seed cap)");
        assert_eq!(p.rung_cap_pool_multiple, 0, "no 5 × pool-value cap");
        assert_eq!(p.class_cap_bps, [3_000, 7_000], "cover <= 30 %, ladder <= 70 %");
        assert_eq!((p.tier_caps, p.tier), ([100 * USD, 250 * USD, 500 * USD], 0));
        assert_eq!(p.caps(), CapParams { tier_cap: 100 * USD, ..CapParams::RECOVERABLE_FIRST });
        // the PLAN Starter the VM suites boot with is still valid
        let s = VaultParams::starter(k, k, k, k);
        assert!(validate_params(&s));
        assert_eq!((s.rung_cap_pool_multiple, s.class_cap_bps), (5, [10_000, 10_000]));
    }

    /// O10: the 4σ breaker accepts exactly one pair per later grid point.
    #[test]
    fn breaker_pair_is_fixed_on_the_grid() {
        let lag = 300;
        assert!(breaker_pair_on_grid(1_020, 1_320, lag));
        for a in [1_080, 1_140, 960, 1_021] {
            assert!(!breaker_pair_on_grid(a, 1_320, lag), "{a}");
        }
        assert!(!breaker_pair_on_grid(i64::MIN, i64::MAX, lag), "no overflow");
        assert!(!breaker_pair_on_grid(0, 0, 0));
    }

    #[test]
    fn params_validation_and_sigma_threshold() {
        let k = anchor_lang::prelude::Pubkey::new_unique();
        let p = VaultParams::starter(k, k, k, k);
        assert!(validate_params(&p));
        let mut bad = p;
        bad.tier = 3;
        assert!(!validate_params(&bad));
        // O5: the admin is a timelocked param and never the default key
        assert!(!validate_params(&VaultParams { admin: anchor_lang::prelude::Pubkey::default(), ..p }));
        let mut bad = p;
        bad.asset_dir_cap_bps = 10_001;
        assert!(!validate_params(&bad));
        let mut bad = p;
        bad.class_cap_bps[1] = 10_001;
        assert!(!validate_params(&bad));
        assert!(validate_params(&VaultParams { rung_cap_pool_multiple: 0, ..p }), "0 = the pool-value cap is off");
        assert!(!validate_params(&VaultParams { rung_cap_pool_multiple: MAX_POOL_MULTIPLE + 1, ..p }));
        assert!(sigma_breach(airbag_math::I80F48::from_num(4.01), 400));
        assert!(!sigma_breach(airbag_math::I80F48::from_num(4), 400));
    }

    /// The sizes docs/ARCHITECTURE.md §3 quotes (rent = (128 + size) × 6,960
    /// lamports); a layout change must update the doc too.
    #[test]
    fn documented_account_sizes() {
        use anchor_lang::Space;
        // + class caps in params and pending (2 × 16) and the class books (16)
        assert_eq!(8 + Vault::INIT_SPACE, 958);
        // + the vault's LP shares (16), P1-L3
        assert_eq!(8 + RungInventory::INIT_SPACE, 128);
    }

    #[test]
    fn conf_breaker_needs_a_positive_wide_print() {
        let m = |price: i64, conf: u64| airbag_guard::pyth::PriceFeedMessage {
            feed_id: [0; 32],
            price,
            conf,
            exponent: -8,
            publish_time: 0,
            prev_publish_time: -1,
            ema_price: price,
            ema_conf: conf,
        };
        assert!(conf_wide(&m(10_000, 26), 25), "0.26 % > 0.25 %");
        assert!(!conf_wide(&m(10_000, 25), 25), "exactly 0.25 % is not wide");
        assert!(!conf_wide(&m(0, 1_000), 25), "a zero price is not a wide print");
        assert!(!conf_wide(&m(-5, 1_000), 25), "nor is a negative one");
    }
}
