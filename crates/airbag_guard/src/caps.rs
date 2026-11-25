//! Reserve, caps, fee split, timelocks and the drawdown window (PLAN.md
//! "Vault"; champion.md §4.4–4.5). Pure integer accounting, checked arithmetic
//! everywhere, so the vault program and the off-chain reconciler agree to the
//! base unit.
//!
//! Invariants enforced here:
//! - I1: reserve balance >= Σ open cover (`locked_total`) after every lock.
//! - I8: per-claim tier cap; per rung <= 25 % of reserve and, when the
//!   pool-value multiple is on, <= k × the vault's OWN share of pool value;
//!   per asset-direction <= 60 % of reserve; per product class (cover /
//!   ladder) <= its share of the reserve (capital model v2,
//!   research/montecarlo/FINDINGS_v2.md "Recommendation").
//! - I6: the fee split is exact (the four parts sum to the input).

use crate::error::{GuardError, GuardResult};

pub const BPS_DENOM: u64 = 10_000;

/// `floor(amount · bps / 10_000)` in u128.
pub fn bps_of(amount: u64, bps: u64) -> u64 {
    ((amount as u128) * (bps as u128) / (BPS_DENOM as u128)) as u64
}

/// Reserve not backing open cover.
pub fn free_reserve(balance: u64, locked: u64) -> u64 {
    balance.saturating_sub(locked)
}

/// Product classes of a rung (`airbag_rungs::state::Rung::class`). Each class
/// has its own share of the reserve (capital model v2: cover <= 30 %, ladder
/// <= 70 % in the "Recoverable-first" launch setup).
pub const CLASS_COVER: u8 = 0;
pub const CLASS_LADDER: u8 = 1;
pub const NUM_CLASSES: usize = 2;

/// Cap parameters (stored in the vault, timelocked).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CapParams {
    /// Per-claim cover cap of the active tier ($100 / $250 / $500 in base units).
    pub tier_cap: u64,
    /// Per-rung cap as a share of the reserve (2,500 bps = 25 %).
    pub rung_cap_bps_of_reserve: u64,
    /// Per-rung cap as a multiple of the vault's own share of the current pool
    /// value (PLAN: 5). **0 turns this cap off** (capital model v2: it threw
    /// away 32–48 % of claims; VERIFY_v2 §9 notes it trims the 1-in-100 tail by
    /// $214–$353 at Starter/Lean, so turning it off is a disclosed trade).
    pub rung_cap_pool_multiple: u64,
    /// Per asset-direction cap as a share of the reserve (6,000 bps = 60 %).
    pub asset_dir_cap_bps: u64,
    /// Per product-class cap as a share of the reserve, by class
    /// ([`CLASS_COVER`], [`CLASS_LADDER`]).
    pub class_cap_bps: [u64; NUM_CLASSES],
}

impl CapParams {
    /// PLAN.md's Starter tier: $100 per claim, 5 × pool value, no class split.
    pub const STARTER: CapParams = CapParams {
        tier_cap: 100_000_000,
        rung_cap_bps_of_reserve: 2_500,
        rung_cap_pool_multiple: 5,
        asset_dir_cap_bps: 6_000,
        class_cap_bps: [BPS_DENOM, BPS_DENOM],
    };
    /// Capital model v2 "Recoverable-first" (research/montecarlo/FINDINGS_v2.md,
    /// "Recommendation"): $100 per claim, no 5 × pool-value cap, cover <= 30 %
    /// and ladder <= 70 % of the reserve.
    pub const RECOVERABLE_FIRST: CapParams = CapParams {
        tier_cap: 100_000_000,
        rung_cap_bps_of_reserve: 2_500,
        rung_cap_pool_multiple: 0,
        asset_dir_cap_bps: 6_000,
        class_cap_bps: [3_000, 7_000],
    };
}

/// The state a lock is checked against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockRequest {
    pub cover: u64,
    /// USDC in the reserve account now (including the loading just paid).
    pub reserve_balance: u64,
    pub locked_total: u64,
    pub locked_rung: u64,
    pub locked_asset_dir: u64,
    /// The rung's product class and the cover locked in that class.
    pub class: u8,
    pub locked_class: u64,
    /// The VAULT'S OWN share of the rung's current pool value, base units
    /// ([`crate::pricing::own_pool_value`]): outside liquidity must not lift
    /// the cap (review P1-L3). Ignored when the pool multiple is 0.
    pub pool_value: u64,
}

/// New lock totals after a successful lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockTotals {
    pub locked_total: u64,
    pub locked_rung: u64,
    pub locked_asset_dir: u64,
    pub locked_class: u64,
}

/// The per-rung cap: 25 % of the reserve, and k × the vault's own pool value
/// when the multiple k is on (k > 0).
pub fn rung_cap(reserve_balance: u64, own_pool_value: u64, p: &CapParams) -> u64 {
    let by_reserve = bps_of(reserve_balance, p.rung_cap_bps_of_reserve);
    if p.rung_cap_pool_multiple == 0 {
        by_reserve
    } else {
        by_reserve.min(own_pool_value.saturating_mul(p.rung_cap_pool_multiple))
    }
}

/// Check every cap and I1 for a new claim of `cover`.
pub fn check_lock(r: &LockRequest, p: &CapParams) -> GuardResult<LockTotals> {
    if r.cover == 0 {
        return Err(GuardError::ZeroAmount);
    }
    if r.cover > p.tier_cap {
        return Err(GuardError::CoverAboveTierCap { cover: r.cover, cap: p.tier_cap });
    }
    let locked_total = r.locked_total.checked_add(r.cover).ok_or(GuardError::MathOverflow)?;
    if locked_total > r.reserve_balance {
        return Err(GuardError::ReserveInsufficient { needed: locked_total, reserve: r.reserve_balance });
    }
    let locked_rung = r.locked_rung.checked_add(r.cover).ok_or(GuardError::MathOverflow)?;
    let cap = rung_cap(r.reserve_balance, r.pool_value, p);
    if locked_rung > cap {
        return Err(GuardError::RungCapExceeded { would_be: locked_rung, cap });
    }
    let locked_asset_dir = r.locked_asset_dir.checked_add(r.cover).ok_or(GuardError::MathOverflow)?;
    let ad_cap = bps_of(r.reserve_balance, p.asset_dir_cap_bps);
    if locked_asset_dir > ad_cap {
        return Err(GuardError::AssetDirectionCapExceeded { would_be: locked_asset_dir, cap: ad_cap });
    }
    let class_bps = *p.class_cap_bps.get(r.class as usize).ok_or(GuardError::ArithmeticRange)?;
    let locked_class = r.locked_class.checked_add(r.cover).ok_or(GuardError::MathOverflow)?;
    let class_cap = bps_of(r.reserve_balance, class_bps);
    if locked_class > class_cap {
        return Err(GuardError::ClassCapExceeded { would_be: locked_class, cap: class_cap });
    }
    Ok(LockTotals { locked_total, locked_rung, locked_asset_dir, locked_class })
}

/// Undo a lock (payout, expiry or sell-back). Underflow means the books are
/// broken, which is an error, never a saturation.
pub fn release(t: &LockTotals, cover: u64) -> GuardResult<LockTotals> {
    Ok(LockTotals {
        locked_total: t.locked_total.checked_sub(cover).ok_or(GuardError::MathOverflow)?,
        locked_rung: t.locked_rung.checked_sub(cover).ok_or(GuardError::MathOverflow)?,
        locked_asset_dir: t.locked_asset_dir.checked_sub(cover).ok_or(GuardError::MathOverflow)?,
        locked_class: t.locked_class.checked_sub(cover).ok_or(GuardError::MathOverflow)?,
    })
}

/// Seeds and team withdrawals may only use the free reserve.
pub fn check_free(requested: u64, balance: u64, locked: u64) -> GuardResult<()> {
    if requested == 0 {
        return Err(GuardError::ZeroAmount);
    }
    let free = free_reserve(balance, locked);
    if requested > free {
        return Err(GuardError::InsufficientFreeReserve { requested, free });
    }
    Ok(())
}

/// I1 as a post-condition: the reserve must cover open cover.
pub fn check_reserve_covers(balance: u64, locked: u64) -> GuardResult<()> {
    if balance < locked {
        return Err(GuardError::ReserveInsufficient { needed: locked, reserve: balance });
    }
    Ok(())
}

/// What a pm-AMM CPI that is handed the reserve as `user_collateral` (with the
/// VaultAuthority signing) may do to it. The pm-AMM is unaudited and
/// single-key upgradeable; the slot pin stops a redeploy, and these
/// post-conditions bound what even the pinned build can do to the reserve
/// (review finding R6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReserveMove {
    /// Fee-free YES↔NO re-anchoring swap: no USDC moves.
    Unchanged,
    /// `deposit_liquidity(amount)`: exactly `amount` leaves.
    Out(u64),
    /// `redeem_pair` / `claim_winnings`: USDC only arrives.
    InOnly,
}

pub fn check_reserve_move(before: u64, after: u64, m: ReserveMove) -> GuardResult<()> {
    let ok = match m {
        ReserveMove::Unchanged => after == before,
        ReserveMove::Out(amount) => before.checked_sub(amount) == Some(after),
        ReserveMove::InOnly => after >= before,
    };
    if ok {
        Ok(())
    } else {
        Err(GuardError::ReserveDelta { before, after })
    }
}

/// Immutable creator-fee split (champion.md §4.4): 40 % reserve, 25 % keeper
/// and prover bounties, 15 % captains, 20 % treasury.
pub const FEE_SPLIT_BPS: [u64; 4] = [4_000, 2_500, 1_500, 2_000];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeeSplit {
    pub reserve: u64,
    pub bounty: u64,
    pub captains: u64,
    pub treasury: u64,
}

/// Split `amount` exactly: each part is floored and the rounding remainder goes
/// to the reserve, so the parts always sum to `amount`.
pub fn fee_split(amount: u64) -> FeeSplit {
    let bounty = bps_of(amount, FEE_SPLIT_BPS[1]);
    let captains = bps_of(amount, FEE_SPLIT_BPS[2]);
    let treasury = bps_of(amount, FEE_SPLIT_BPS[3]);
    let reserve = amount - bounty - captains - treasury;
    FeeSplit { reserve, bounty, captains, treasury }
}

/// `now + delay`.
pub fn timelock_eta(now: i64, delay_s: i64) -> GuardResult<i64> {
    if delay_s < 0 {
        return Err(GuardError::MathOverflow);
    }
    now.checked_add(delay_s).ok_or(GuardError::MathOverflow)
}

/// A queued action may run only once its ETA has passed (an ETA of 0 means
/// nothing is queued).
pub fn check_timelock(eta: i64, now: i64) -> GuardResult<()> {
    if eta == 0 || now < eta {
        return Err(GuardError::TimelockNotElapsed { eta, now });
    }
    Ok(())
}

/// pm-AMM market ids are a global namespace; Airbag uses random nonzero 48-bit
/// ids (INTERFACE.md §2.1, §13.2.5).
pub const MAX_MARKET_ID: u64 = (1u64 << 48) - 1;

pub fn check_market_id(id: u64) -> GuardResult<()> {
    if id == 0 || id > MAX_MARKET_ID {
        return Err(GuardError::InvalidMarketId);
    }
    Ok(())
}

/// Rolling underwriting-drawdown window for the "24h drawdown > 10 % of NAV"
/// breaker. NAV is approximated by the reserve balance at the start of the
/// window; drawdown is payouts minus premium loadings received in the window
/// (seeding and collecting move USDC but are not underwriting losses).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DrawdownWindow {
    pub start: i64,
    pub start_nav: u64,
    pub paid: u64,
    pub premiums: u64,
}

impl DrawdownWindow {
    /// Start a new window when the current one is older than `len_s`.
    pub fn roll_if_due(&mut self, now: i64, nav_now: u64, len_s: i64) {
        if self.start == 0 || now.saturating_sub(self.start) >= len_s {
            *self = DrawdownWindow { start: now, start_nav: nav_now, paid: 0, premiums: 0 };
        }
    }

    pub fn record_paid(&mut self, amount: u64) {
        self.paid = self.paid.saturating_add(amount);
    }

    pub fn record_premium(&mut self, amount: u64) {
        self.premiums = self.premiums.saturating_add(amount);
    }

    /// Net underwriting loss in the window.
    pub fn loss(&self) -> u64 {
        self.paid.saturating_sub(self.premiums)
    }

    pub fn breached(&self, drawdown_bps: u64) -> bool {
        self.loss() > bps_of(self.start_nav, drawdown_bps)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const USD: u64 = 1_000_000;

    fn req(cover: u64, reserve: u64) -> LockRequest {
        LockRequest {
            cover,
            reserve_balance: reserve,
            locked_total: 0,
            locked_rung: 0,
            locked_asset_dir: 0,
            class: CLASS_COVER,
            locked_class: 0,
            pool_value: 1_000 * USD,
        }
    }

    #[test]
    fn tier_cap_and_zero() {
        let p = CapParams::STARTER;
        assert_eq!(check_lock(&req(0, 3_000 * USD), &p), Err(GuardError::ZeroAmount));
        assert!(matches!(check_lock(&req(101 * USD, 3_000 * USD), &p), Err(GuardError::CoverAboveTierCap { .. })));
        assert!(check_lock(&req(100 * USD, 3_000 * USD), &p).is_ok());
    }

    #[test]
    fn reserve_invariant_i1() {
        let p = CapParams { tier_cap: u64::MAX, rung_cap_bps_of_reserve: 10_000, rung_cap_pool_multiple: u64::MAX, asset_dir_cap_bps: 10_000, class_cap_bps: [10_000; NUM_CLASSES] };
        let mut r = req(60 * USD, 100 * USD);
        r.locked_total = 50 * USD;
        assert_eq!(
            check_lock(&r, &p),
            Err(GuardError::ReserveInsufficient { needed: 110 * USD, reserve: 100 * USD })
        );
        r.cover = 50 * USD;
        assert_eq!(check_lock(&r, &p).unwrap().locked_total, 100 * USD);
    }

    #[test]
    fn rung_and_asset_direction_caps() {
        let p = CapParams { tier_cap: u64::MAX, ..CapParams::STARTER };
        // 25 % of a $3,000 reserve = $750, but 5 × a $100 pool = $500 binds.
        let mut r = req(500 * USD, 3_000 * USD);
        r.pool_value = 100 * USD;
        assert!(check_lock(&r, &p).is_ok());
        r.cover = 500 * USD + 1;
        assert!(matches!(check_lock(&r, &p), Err(GuardError::RungCapExceeded { .. })));
        // asset-direction: 60 % of $3,000 = $1,800
        let mut r = req(100 * USD, 3_000 * USD);
        r.pool_value = 10_000 * USD;
        r.locked_asset_dir = 1_750 * USD;
        assert!(matches!(check_lock(&r, &p), Err(GuardError::AssetDirectionCapExceeded { .. })));
        r.locked_asset_dir = 1_700 * USD;
        assert!(check_lock(&r, &p).is_ok());
    }

    /// Capital model v2 (FINDINGS_v2 "Recommendation"): the pool-value cap can
    /// be turned off (multiple 0), and each product class has its own share of
    /// the reserve (cover <= 30 %, ladder <= 70 %).
    #[test]
    fn pool_cap_off_and_class_shares() {
        let p = CapParams { tier_cap: u64::MAX, ..CapParams::RECOVERABLE_FIRST };
        // a $10 pool would cap the rung at $50 with the multiple on; off, 25 % of reserve binds
        let mut r = req(700 * USD, 3_000 * USD);
        r.pool_value = 10 * USD;
        assert!(check_lock(&r, &p).is_ok(), "no 5 × V cap");
        assert!(matches!(check_lock(&r, &CapParams { rung_cap_pool_multiple: 5, ..p }), Err(GuardError::RungCapExceeded { cap, .. }) if cap == 50 * USD));
        assert_eq!(rung_cap(3_000 * USD, 10 * USD, &p), 750 * USD);
        // cover class: 30 % of $3,000 = $900
        let mut r = req(100 * USD, 3_000 * USD);
        r.locked_class = 800 * USD;
        assert!(check_lock(&r, &p).is_ok());
        r.locked_class = 800 * USD + 1;
        assert_eq!(check_lock(&r, &p), Err(GuardError::ClassCapExceeded { would_be: 900 * USD + 1, cap: 900 * USD }));
        // ladder class: 70 % of $3,000 = $2,100, its own book
        r.class = CLASS_LADDER;
        r.locked_class = 2_000 * USD;
        assert_eq!(check_lock(&r, &p).unwrap().locked_class, 2_100 * USD);
        r.locked_class = 2_000 * USD + 1;
        assert!(matches!(check_lock(&r, &p), Err(GuardError::ClassCapExceeded { .. })));
        r.class = 2;
        assert_eq!(check_lock(&r, &p), Err(GuardError::ArithmeticRange), "no third class");
        // the PLAN Starter keeps one shared book (100 % each) and the 5 × V cap
        assert_eq!(CapParams::STARTER.class_cap_bps, [BPS_DENOM; NUM_CLASSES]);
        assert_eq!(CapParams::STARTER.rung_cap_pool_multiple, 5);
    }

    #[test]
    fn release_never_saturates() {
        let t = LockTotals { locked_total: 10, locked_rung: 5, locked_asset_dir: 5, locked_class: 7 };
        assert_eq!(release(&t, 5).unwrap(), LockTotals { locked_total: 5, locked_rung: 0, locked_asset_dir: 0, locked_class: 2 });
        assert_eq!(release(&t, 6), Err(GuardError::MathOverflow));
    }

    #[test]
    fn free_reserve_and_post_condition() {
        assert!(check_free(40, 100, 60).is_ok());
        assert_eq!(check_free(41, 100, 60), Err(GuardError::InsufficientFreeReserve { requested: 41, free: 40 }));
        assert_eq!(check_free(0, 100, 0), Err(GuardError::ZeroAmount));
        assert!(check_reserve_covers(100, 100).is_ok());
        assert!(check_reserve_covers(99, 100).is_err());
    }

    /// R6: reserve post-conditions around pm-AMM CPIs.
    #[test]
    fn reserve_moves_around_pm_amm_cpis() {
        assert!(check_reserve_move(100, 100, ReserveMove::Unchanged).is_ok());
        assert_eq!(check_reserve_move(100, 99, ReserveMove::Unchanged), Err(GuardError::ReserveDelta { before: 100, after: 99 }));
        assert!(check_reserve_move(100, 101, ReserveMove::Unchanged).is_err(), "a re-anchor moves no USDC either way");
        assert!(check_reserve_move(100, 60, ReserveMove::Out(40)).is_ok());
        assert!(check_reserve_move(100, 59, ReserveMove::Out(40)).is_err(), "a deposit takes exactly its amount");
        assert!(check_reserve_move(10, 0, ReserveMove::Out(40)).is_err());
        assert!(check_reserve_move(100, 100, ReserveMove::InOnly).is_ok());
        assert!(check_reserve_move(100, 250, ReserveMove::InOnly).is_ok());
        assert!(check_reserve_move(100, 99, ReserveMove::InOnly).is_err(), "collecting never costs reserve");
    }

    #[test]
    fn fee_split_is_exact_and_immutable() {
        assert_eq!(FEE_SPLIT_BPS.iter().sum::<u64>(), BPS_DENOM);
        for amount in [0u64, 1, 3, 7, 99, 100, 101, 12_345, 1_000_001, u64::MAX / 3] {
            let s = fee_split(amount);
            assert_eq!(s.reserve + s.bounty + s.captains + s.treasury, amount, "{amount}");
            assert!(s.reserve >= bps_of(amount, 4_000));
        }
        let s = fee_split(1_000_000);
        assert_eq!(s, FeeSplit { reserve: 400_000, bounty: 250_000, captains: 150_000, treasury: 200_000 });
    }

    #[test]
    fn timelocks_and_market_ids() {
        let eta = timelock_eta(1_000, 72 * 3600).unwrap();
        assert!(check_timelock(eta, eta - 1).is_err());
        assert!(check_timelock(eta, eta).is_ok());
        assert!(check_timelock(0, i64::MAX).is_err(), "nothing queued");
        assert!(check_market_id(0).is_err());
        assert!(check_market_id(1).is_ok());
        assert!(check_market_id(MAX_MARKET_ID).is_ok());
        assert!(check_market_id(MAX_MARKET_ID + 1).is_err());
    }

    #[test]
    fn drawdown_window() {
        let mut w = DrawdownWindow::default();
        w.roll_if_due(100, 10_000 * USD, 86_400);
        w.record_premium(50 * USD);
        w.record_paid(1_000 * USD);
        assert_eq!(w.loss(), 950 * USD);
        assert!(!w.breached(1_000)); // 10 % of 10,000 = 1,000
        w.record_paid(100 * USD + 1);
        assert!(w.breached(1_000));
        // a day later the window rolls
        w.roll_if_due(100 + 86_400, 9_000 * USD, 86_400);
        assert_eq!((w.paid, w.premiums, w.start_nav), (0, 0, 9_000 * USD));
    }
}
