//! Rung settlement from a per-(asset, T) fixing (PLAN.md "Rung settlement";
//! NOTES.md §5b). Pure functions over checkpoint views, so the same code decides
//! on-chain and in the keeper/indexer.
//!
//! Rules:
//! - Five checkpoints at `T + {0, 15, 30, 45, 60}` s. Each takes the earliest
//!   valid Full print with `t_k <= publish_time <= t_k + max_lag`
//!   ([`crate::pyth::check_checkpoint_at_or_after`]); during a challenge window
//!   anyone may replace it with an earlier valid print, or void it by showing a
//!   different message with the same publish time (equivocation).
//! - Normal settlement: all five final (recorded, window closed) → median.
//! - After `T + 72 h`: the median of at least 3 final checkpoints (the
//!   midpoint of the two middle values for an even count, O8), else
//!   the fallback slot (the earliest valid print at or after `T + 60 s`, itself
//!   challengeable).
//! - The outcome is a comparison of that value with the barrier. Equality counts
//!   as "at or through". No instruction takes an outcome argument (I5).

use crate::error::{GuardError, GuardResult};
use crate::pyth::{self, barrier_e18};
use crate::BarrierDirection;

/// Regular checkpoints.
pub const NUM_CHECKPOINTS: usize = 5;
/// Index of the 72-hour fallback slot.
pub const FALLBACK_SLOT: usize = 5;
/// Slots stored per fixing.
pub const TOTAL_SLOTS: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckpointStatus {
    Empty = 0,
    Recorded = 1,
    /// Equivocation proven; the slot no longer counts (until a Chainlink
    /// replacement, feature `chainlink`).
    Voided = 2,
    /// A voided slot replaced by a verified Chainlink report.
    Chainlink = 3,
}

impl CheckpointStatus {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Empty),
            1 => Some(Self::Recorded),
            2 => Some(Self::Voided),
            3 => Some(Self::Chainlink),
            _ => None,
        }
    }
}

/// What settlement needs from one stored checkpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CheckpointView {
    pub status: CheckpointStatus,
    /// Price in 1e-18 USD ([`pyth::value_e18`]).
    pub value_e18: i128,
    pub recorded_at: i64,
}

impl CheckpointView {
    pub const EMPTY: CheckpointView = CheckpointView { status: CheckpointStatus::Empty, value_e18: 0, recorded_at: 0 };

    fn counts(&self) -> bool {
        matches!(self.status, CheckpointStatus::Recorded | CheckpointStatus::Chainlink)
    }

    fn is_final(&self, now: i64, window: i64) -> bool {
        self.counts() && now >= self.recorded_at.saturating_add(window)
    }
}

/// Fixing policy (stored in the rungs `Config`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixingPolicy {
    pub offsets_s: [i64; NUM_CHECKPOINTS],
    pub max_lag_s: i64,
    pub max_conf_bps: u64,
    pub challenge_window_s: i64,
    pub fallback_after_s: i64,
    pub min_fallback_checkpoints: u8,
}

impl FixingPolicy {
    /// PLAN.md: T, T+15, T+30, T+45, T+60; NOTES.md §5b: max lag 10 s,
    /// conf <= 1 %, 10-minute challenge window; 72 h fallback with >= 3.
    pub const PLAN_DEFAULT: FixingPolicy = FixingPolicy {
        offsets_s: [0, 15, 30, 45, 60],
        max_lag_s: 10,
        max_conf_bps: 100,
        challenge_window_s: 600,
        fallback_after_s: 72 * 3600,
        min_fallback_checkpoints: 3,
    };
}

/// The time a slot fixes: `T + offset_k`, and `T + offset_4` for the fallback slot.
pub fn checkpoint_time(t_end: i64, policy: &FixingPolicy, slot: usize) -> GuardResult<i64> {
    let off = if slot < NUM_CHECKPOINTS {
        policy.offsets_s[slot]
    } else if slot == FALLBACK_SLOT {
        policy.offsets_s[NUM_CHECKPOINTS - 1]
    } else {
        return Err(GuardError::ArithmeticRange);
    };
    t_end.checked_add(off).ok_or(GuardError::MathOverflow)
}

/// Lag allowed for a slot: `max_lag_s` for the five checkpoints, unbounded
/// (up to now) for the fallback slot.
pub fn slot_max_lag(policy: &FixingPolicy, slot: usize) -> i64 {
    if slot == FALLBACK_SLOT {
        i64::MAX / 4
    } else {
        policy.max_lag_s
    }
}

/// Can slot `slot` be recorded at `now`? Regular slots once their time has
/// passed; the fallback slot only after `T + fallback_after_s`.
pub fn record_allowed(slot: usize, now: i64, t_end: i64, policy: &FixingPolicy) -> GuardResult<()> {
    let t_k = checkpoint_time(t_end, policy, slot)?;
    if now < t_k {
        return Err(GuardError::CheckpointNotDue { t_k, now });
    }
    if slot == FALLBACK_SLOT {
        let due = t_end.saturating_add(policy.fallback_after_s);
        if now < due {
            return Err(GuardError::FallbackNotDue { due_at: due });
        }
    }
    Ok(())
}

/// Can an EMPTY slot get its first record at `now`? As [`record_allowed`], and
/// a regular checkpoint only before the fallback becomes due (`T +
/// fallback_after_s`). Otherwise, once the fallback is due, a caller could
/// choose the settlement value by choosing which still-empty checkpoints to
/// record from archived prints (none: the fallback print decides; some: their
/// lower median does). Freezing the set of regular records at the deadline
/// leaves only challenges, which can only move a record to the earliest valid
/// print, so nobody chooses (review finding R5). Challenges still use
/// [`record_allowed`], so a record made just before the deadline stays
/// challengeable after it.
pub fn fresh_record_allowed(slot: usize, now: i64, t_end: i64, policy: &FixingPolicy) -> GuardResult<()> {
    record_allowed(slot, now, t_end, policy)?;
    if slot < NUM_CHECKPOINTS {
        let closes = t_end.saturating_add(policy.fallback_after_s);
        if now >= closes {
            return Err(GuardError::CheckpointRecordingClosed { closed_at: closes });
        }
    }
    Ok(())
}

/// Result of a challenge against a recorded checkpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChallengeOutcome {
    /// Same publish time, different content: void the slot.
    Void,
    /// Earlier valid print: replace the recorded one (its window restarts).
    Replace,
}

/// Decide a challenge. Both checkpoints must already have passed the slot's
/// validity rule; this only compares them.
pub fn challenge(recorded: &pyth::Checkpoint, challenger: &pyth::Checkpoint) -> GuardResult<ChallengeOutcome> {
    if pyth::equivocates(recorded, challenger) {
        Ok(ChallengeOutcome::Void)
    } else if pyth::supersedes(challenger, recorded) {
        Ok(ChallengeOutcome::Replace)
    } else {
        Err(GuardError::NotAValidChallenge)
    }
}

/// Is the challenge window of a recorded slot still open?
pub fn challenge_open(recorded_at: i64, now: i64, policy: &FixingPolicy) -> bool {
    now < recorded_at.saturating_add(policy.challenge_window_s)
}

/// Lower median (the element at index `(n − 1)/2` after sorting). Kept for
/// callers that want an observed value; settlement uses [`median`].
pub fn lower_median(values: &mut [i128]) -> Option<i128> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    Some(values[(values.len() - 1) / 2])
}

/// Median used by settlement: the middle value for an odd count, the midpoint
/// of the two middle values for an even count, floored to 1e-18 USD.
///
/// The fallback can settle on 4 checkpoints. The lower median of 4 takes the
/// 2nd smallest, which tilts every Down rung ("S_T <= B") toward YES and every
/// Up rung toward NO (docs/REVIEW-programs.md O8). The midpoint is symmetric.
/// Pyth values are multiples of `10^(18 + exponent)` (`10^10` for exponent −8),
/// so their midpoint is exact; only a Chainlink-sourced odd sum rounds, by
/// 1e-18 USD. `a + (b − a)/2` with `a <= b` cannot overflow for any pair of
/// stored values (each fits an i64 price times `10^18`).
pub fn median(values: &mut [i128]) -> Option<i128> {
    let n = values.len();
    if n == 0 {
        return None;
    }
    values.sort_unstable();
    if n % 2 == 1 {
        return Some(values[n / 2]);
    }
    let (a, b) = (values[n / 2 - 1], values[n / 2]);
    Some(a + (b - a).div_euclid(2))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleMode {
    Median5 = 1,
    FallbackMedian = 2,
    FallbackFirstPrint = 3,
}

/// The settlement value of a fixing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settlement {
    pub mode: SettleMode,
    pub value_e18: i128,
    pub used: u8,
}

/// Normal settlement: all five checkpoints recorded (or Chainlink-replaced)
/// and past their challenge windows → median.
pub fn settle_normal(cps: &[CheckpointView; TOTAL_SLOTS], now: i64, policy: &FixingPolicy) -> GuardResult<Settlement> {
    let mut vals = [0i128; NUM_CHECKPOINTS];
    for (i, cp) in cps.iter().take(NUM_CHECKPOINTS).enumerate() {
        if !cp.counts() {
            return Err(GuardError::CheckpointsIncomplete);
        }
        if !cp.is_final(now, policy.challenge_window_s) {
            return Err(GuardError::ChallengeWindowOpen {
                closes_at: cp.recorded_at.saturating_add(policy.challenge_window_s),
            });
        }
        vals[i] = cp.value_e18;
    }
    let v = median(&mut vals).ok_or(GuardError::CheckpointsIncomplete)?;
    Ok(Settlement { mode: SettleMode::Median5, value_e18: v, used: NUM_CHECKPOINTS as u8 })
}

/// Fallback settlement after `T + 72 h`: the [`median`] of >= 3 final
/// checkpoints (midpoint for 4, O8), else the final fallback print.
///
/// A recorded checkpoint still inside its challenge window is waited for, not
/// skipped. Otherwise a caller could re-open one checkpoint (by replacing it
/// with an earlier valid print, which restarts its window) and settle in the
/// same transaction on the remaining ones, choosing which values enter the
/// median. Waiting is bounded: each slot is recorded once, and every
/// replacement needs a strictly earlier print within `max_lag_s` of `t_k`.
pub fn settle_fallback(
    cps: &[CheckpointView; TOTAL_SLOTS],
    now: i64,
    t_end: i64,
    policy: &FixingPolicy,
) -> GuardResult<Settlement> {
    let due = t_end.saturating_add(policy.fallback_after_s);
    if now < due {
        return Err(GuardError::FallbackNotDue { due_at: due });
    }
    let mut vals = [0i128; NUM_CHECKPOINTS];
    let mut n = 0usize;
    let mut pending: Option<i64> = None;
    for cp in cps.iter().take(NUM_CHECKPOINTS) {
        if cp.is_final(now, policy.challenge_window_s) {
            vals[n] = cp.value_e18;
            n += 1;
        } else if cp.counts() {
            let closes = cp.recorded_at.saturating_add(policy.challenge_window_s);
            pending = Some(pending.map_or(closes, |p: i64| p.max(closes)));
        }
    }
    if let Some(closes_at) = pending {
        return Err(GuardError::ChallengeWindowOpen { closes_at });
    }
    if n >= policy.min_fallback_checkpoints as usize {
        let v = median(&mut vals[..n]).ok_or(GuardError::NoSettlementData)?;
        return Ok(Settlement { mode: SettleMode::FallbackMedian, value_e18: v, used: n as u8 });
    }
    let fb = &cps[FALLBACK_SLOT];
    if fb.is_final(now, policy.challenge_window_s) {
        return Ok(Settlement { mode: SettleMode::FallbackFirstPrint, value_e18: fb.value_e18, used: 1 });
    }
    if fb.counts() {
        pending = Some(fb.recorded_at.saturating_add(policy.challenge_window_s));
    }
    match pending {
        Some(closes_at) => Err(GuardError::ChallengeWindowOpen { closes_at }),
        None => Err(GuardError::NoSettlementData),
    }
}

/// Does the rung's YES side win? Down rung "S_T <= B": value <= B. Up rung
/// "S_T >= H": value >= H. Equality counts.
pub fn outcome_yes(direction: BarrierDirection, value_e18: i128, barrier_e8: i64) -> GuardResult<bool> {
    let b = barrier_e18(barrier_e8)?;
    Ok(match direction {
        BarrierDirection::Down => value_e18 <= b,
        BarrierDirection::Up => value_e18 >= b,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: FixingPolicy = FixingPolicy::PLAN_DEFAULT;

    fn rec(v: i128, at: i64) -> CheckpointView {
        CheckpointView { status: CheckpointStatus::Recorded, value_e18: v, recorded_at: at }
    }

    #[test]
    fn median_of_five_and_lower_median() {
        let mut v = [5i128, 1, 4, 2, 3];
        assert_eq!(lower_median(&mut v), Some(3));
        let mut v = [100i128, 200, 300, 500];
        assert_eq!(lower_median(&mut v), Some(200));
        assert_eq!(lower_median(&mut []), None);
    }

    #[test]
    fn normal_settlement_needs_all_five_final() {
        let t = 1_000;
        let mut cps = [CheckpointView::EMPTY; TOTAL_SLOTS];
        for (i, v) in [100i128, 300, 200, 500, 400].iter().enumerate() {
            cps[i] = rec(*v, t + 60 + i as i64);
        }
        // windows still open
        assert!(matches!(settle_normal(&cps, t + 300, &P), Err(GuardError::ChallengeWindowOpen { .. })));
        let s = settle_normal(&cps, t + 60 + 4 + 600, &P).unwrap();
        assert_eq!((s.mode, s.value_e18, s.used), (SettleMode::Median5, 300, 5));
        // a voided slot blocks normal settlement
        cps[2].status = CheckpointStatus::Voided;
        assert_eq!(settle_normal(&cps, t + 10_000, &P), Err(GuardError::CheckpointsIncomplete));
        // ... until Chainlink replaces it
        cps[2] = CheckpointView { status: CheckpointStatus::Chainlink, value_e18: 250, recorded_at: t + 100 };
        assert_eq!(settle_normal(&cps, t + 10_000, &P).unwrap().value_e18, 300);
    }

    #[test]
    fn fallback_rules() {
        let t = 1_000;
        let due = t + 72 * 3600;
        let mut cps = [CheckpointView::EMPTY; TOTAL_SLOTS];
        cps[0] = rec(10, t + 5);
        cps[3] = rec(30, t + 50);
        assert!(matches!(settle_fallback(&cps, due - 1, t, &P), Err(GuardError::FallbackNotDue { .. })));
        assert_eq!(settle_fallback(&cps, due, t, &P), Err(GuardError::NoSettlementData));
        cps[4] = rec(20, t + 70);
        let s = settle_fallback(&cps, due, t, &P).unwrap();
        assert_eq!((s.mode, s.value_e18, s.used), (SettleMode::FallbackMedian, 20, 3));
        // two checkpoints only: the fallback print decides, after its own window
        let mut cps2 = [CheckpointView::EMPTY; TOTAL_SLOTS];
        cps2[0] = rec(10, t + 5);
        cps2[FALLBACK_SLOT] = rec(77, due + 10);
        assert!(matches!(settle_fallback(&cps2, due + 20, t, &P), Err(GuardError::ChallengeWindowOpen { .. })));
        let s = settle_fallback(&cps2, due + 10 + 600, t, &P).unwrap();
        assert_eq!((s.mode, s.value_e18), (SettleMode::FallbackFirstPrint, 77));
    }

    /// After 72 h, re-opening one checkpoint (a replacement restarts its window)
    /// must not let the caller settle on the other four and move the median.
    #[test]
    fn fallback_waits_for_a_reopened_checkpoint() {
        let t = 1_000;
        let due = t + 72 * 3600;
        let mut cps = [CheckpointView::EMPTY; TOTAL_SLOTS];
        for (i, v) in [10i128, 20, 30, 40, 50].iter().enumerate() {
            cps[i] = rec(*v, t + 70);
        }
        // all five final: lower median of five = 30
        assert_eq!(settle_fallback(&cps, due, t, &P).unwrap().value_e18, 30);
        // slot 4 replaced just now by an earlier print worth 45: wait for its window
        cps[4] = rec(45, due);
        assert_eq!(settle_fallback(&cps, due, t, &P), Err(GuardError::ChallengeWindowOpen { closes_at: due + 600 }));
        // (settling on the four final ones would have given the lower median 20)
        let s = settle_fallback(&cps, due + 600, t, &P).unwrap();
        assert_eq!((s.mode, s.value_e18, s.used), (SettleMode::FallbackMedian, 30, 5));
        // a voided slot is not pending: it simply does not count; the median of
        // the remaining four is the midpoint of 20 and 30 (O8), not the lower 20
        cps[4].status = CheckpointStatus::Voided;
        let s = settle_fallback(&cps, due, t, &P).unwrap();
        assert_eq!((s.value_e18, s.used), (25, 4));
    }

    /// O8: with an even count the settlement median is the midpoint of the two
    /// middle values, so it no longer tilts Down rungs toward YES (and Up rungs
    /// toward NO). Odd counts are unchanged.
    #[test]
    fn even_count_median_is_the_midpoint() {
        let mut v = [100i128, 200, 300, 500];
        assert_eq!(median(&mut v), Some(250));
        let mut v = [5i128, 1, 4, 2, 3];
        assert_eq!(median(&mut v), Some(3), "odd count: the middle value, as before");
        let mut v = [-3i128, -1];
        assert_eq!(median(&mut v), Some(-2));
        let mut v = [1i128, 2];
        assert_eq!(median(&mut v), Some(1), "an odd sum floors by 1e-18");
        assert_eq!(median(&mut []), None);
        // no overflow at the extremes of stored values (i64 price × 10^18)
        let big = i64::MAX as i128 * 10i128.pow(18);
        let mut v = [big - 2, big, -big, big];
        assert_eq!(median(&mut v), Some(big - 1));
        // the case O8 describes: barrier B between the 2nd and 3rd of four final
        // checkpoints on a Down rung. The lower median said "S_T <= B" (YES);
        // the midpoint compares the centre of the two middle prints.
        let b = barrier_e18(6_200_000_000_000).unwrap();
        let tick = 10i128.pow(10);
        let t = 1_000;
        let due = t + 72 * 3600;
        let mut cps = [CheckpointView::EMPTY; TOTAL_SLOTS];
        for (i, off) in [-30i128, -1, 3, 40].iter().enumerate() {
            cps[i] = rec(b + off * tick, t + 70);
        }
        let s = settle_fallback(&cps, due, t, &P).unwrap();
        assert_eq!((s.mode, s.used, s.value_e18), (SettleMode::FallbackMedian, 4, b + tick));
        assert!(!outcome_yes(BarrierDirection::Down, s.value_e18, 6_200_000_000_000).unwrap(), "midpoint above B: NO");
        let mut lower = [b - 30 * tick, b - tick, b + 3 * tick, b + 40 * tick];
        assert!(outcome_yes(BarrierDirection::Down, lower_median(&mut lower).unwrap(), 6_200_000_000_000).unwrap(), "the old lower median said YES");
    }

    #[test]
    fn record_windows() {
        let t = 1_000;
        assert!(matches!(record_allowed(0, t - 1, t, &P), Err(GuardError::CheckpointNotDue { .. })));
        assert!(record_allowed(0, t, t, &P).is_ok());
        assert!(matches!(record_allowed(4, t + 59, t, &P), Err(GuardError::CheckpointNotDue { .. })));
        assert!(record_allowed(4, t + 60, t, &P).is_ok());
        assert!(matches!(record_allowed(FALLBACK_SLOT, t + 3600, t, &P), Err(GuardError::FallbackNotDue { .. })));
        assert!(record_allowed(FALLBACK_SLOT, t + 72 * 3600, t, &P).is_ok());
        assert!(record_allowed(6, t + 72 * 3600, t, &P).is_err());
        // R5: a regular slot gets its FIRST record only before the fallback is due
        let due = t + 72 * 3600;
        assert!(fresh_record_allowed(2, due - 1, t, &P).is_ok());
        assert_eq!(fresh_record_allowed(2, due, t, &P), Err(GuardError::CheckpointRecordingClosed { closed_at: due }));
        assert!(record_allowed(2, due + 1, t, &P).is_ok(), "challenges stay open after the deadline");
        assert!(fresh_record_allowed(FALLBACK_SLOT, due, t, &P).is_ok());
        assert!(matches!(fresh_record_allowed(0, t - 1, t, &P), Err(GuardError::CheckpointNotDue { .. })));
        assert_eq!(checkpoint_time(t, &P, 3).unwrap(), t + 45);
        assert_eq!(checkpoint_time(t, &P, FALLBACK_SLOT).unwrap(), t + 60);
    }

    #[test]
    fn outcome_equality_counts_as_touch() {
        let b = 6_200_000_000_000i64; // 62,000.00000000
        let at = barrier_e18(b).unwrap();
        assert!(outcome_yes(BarrierDirection::Down, at, b).unwrap());
        assert!(!outcome_yes(BarrierDirection::Down, at + 1, b).unwrap());
        assert!(outcome_yes(BarrierDirection::Up, at, b).unwrap());
        assert!(!outcome_yes(BarrierDirection::Up, at - 1, b).unwrap());
    }

    #[test]
    fn challenge_decisions() {
        let base = pyth::Checkpoint { t_k: 10, publish_time: 14, prev_publish_time: 13, price: 5, conf: 1, exponent: -8, posted_slot: 1 };
        let earlier = pyth::Checkpoint { publish_time: 11, prev_publish_time: 10, ..base };
        let equiv = pyth::Checkpoint { price: 6, ..base };
        assert_eq!(challenge(&base, &earlier), Ok(ChallengeOutcome::Replace));
        assert_eq!(challenge(&base, &equiv), Ok(ChallengeOutcome::Void));
        assert_eq!(challenge(&earlier, &base), Err(GuardError::NotAValidChallenge));
        assert_eq!(challenge(&base, &base), Err(GuardError::NotAValidChallenge));
        assert!(challenge_open(100, 699, &P));
        assert!(!challenge_open(100, 700, &P));
    }
}
