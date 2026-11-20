//! Reference implementation of the oracle checks recommended in NOTES.md for
//! `prove_touch` (rules a and b) and checkpoint settlement. Pure functions over
//! (owner, account bytes, clock) so the same code can move into `crates/airbag_guard`
//! and be called from Anchor handlers with `AccountInfo::owner` / `try_borrow_data()`.
//!
//! Nothing here trusts the caller: every print is re-validated from raw account bytes.

use crate::price_update::{parse, ParseError, PriceUpdateV2, VerificationLevel};
use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Pays when price <= barrier.
    Down,
    /// Pays when price >= barrier.
    Up,
}

/// The claim's oracle-relevant terms.
#[derive(Debug, Clone, Copy)]
pub struct Terms {
    pub feed_id: [u8; 32],
    pub direction: Direction,
    /// Barrier in units of 1e-8 USD (same unit as the rung PDA seed `barrier_e8`).
    pub barrier_e8: i64,
    /// Claim start (purchase time). Prints count from t0 + arm_delay_s.
    pub t0: i64,
    /// Window end T (inclusive).
    pub t_end: i64,
}

#[derive(Debug, Clone, Copy)]
pub struct Policy {
    pub arm_delay_s: i64,
    pub proof_grace_s: i64,
    /// Rule (a): single Full print, conf <= this many basis points of price.
    pub max_conf_bps_single: u64,
    /// Rule (b): each of two prints, conf <= this many basis points of price.
    pub max_conf_bps_pair: u64,
    pub pair_min_sep_s: i64,
    pub pair_max_sep_s: i64,
    /// Reject prints claiming to be from the future relative to the Solana clock.
    pub max_future_skew_s: i64,
    /// Touch test uses price +/- (k_num/k_den)*conf. 0/1 = plain price.
    pub conf_k_num: i64,
    pub conf_k_den: i64,
}

impl Policy {
    /// Values from PLAN.md "Trigger" (0.25%, 2%, 1-10 s, T+1h, t0+30 s).
    pub const PLAN_DEFAULT: Policy = Policy {
        arm_delay_s: 30,
        proof_grace_s: 3600,
        max_conf_bps_single: 25,
        max_conf_bps_pair: 200,
        pair_min_sep_s: 1,
        pair_max_sep_s: 10,
        max_future_skew_s: 30,
        conf_k_num: 0,
        conf_k_den: 1,
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardError {
    WrongOwner,
    Parse(ParseError),
    NotFullyVerified(VerificationLevel),
    WrongFeed,
    BeforeWindow { publish_time: i64, opens_at: i64 },
    AfterWindow { publish_time: i64, t_end: i64 },
    ProofWindowClosed { now: i64, deadline: i64 },
    FuturePrint { publish_time: i64, now: i64 },
    NonPositivePrice,
    ArithmeticRange,
    ConfTooWide { conf: u64, price: i64, max_bps: u64 },
    NotThroughBarrier,
    PairSamePrint,
    PairTooClose { sep: i64 },
    PairTooFar { sep: i64 },
    CrossingRuleFailed { prev_publish_time: i64, t_k: i64, publish_time: i64 },
    CrossingTooLate { lag: i64, max_lag: i64 },
}

impl From<ParseError> for GuardError {
    fn from(e: ParseError) -> Self {
        GuardError::Parse(e)
    }
}

/// A raw account as a program sees it.
#[derive(Debug, Clone, Copy)]
pub struct AccountView<'a> {
    pub owner: &'a [u8; 32],
    pub data: &'a [u8],
}

/// Owner allowlist + discriminator + layout + Full verification. Does NOT check write_authority:
/// any write authority is fine because the receiver only ever writes verified content, and a
/// write authority can only replace it with another verified update.
pub fn accept_print(acc: AccountView<'_>, receivers: &[[u8; 32]]) -> Result<PriceUpdateV2, GuardError> {
    if !receivers.iter().any(|r| r == acc.owner) {
        return Err(GuardError::WrongOwner);
    }
    let u = parse(acc.data)?;
    if u.verification_level != VerificationLevel::Full {
        return Err(GuardError::NotFullyVerified(u.verification_level));
    }
    Ok(u)
}

fn pow10(e: u32) -> Option<i128> {
    10i128.checked_pow(e)
}

/// Compare `value` (in units of 10^exponent, already multiplied by `den`) with
/// `barrier_e8 * den` exactly, using i128 and checked math.
fn cmp_e8(value_times_den: i128, exponent: i32, barrier_e8_times_den: i128) -> Result<Ordering, GuardError> {
    let shift = exponent as i64 + 8;
    if shift >= 0 {
        let s = pow10(shift as u32).ok_or(GuardError::ArithmeticRange)?;
        let lhs = value_times_den.checked_mul(s).ok_or(GuardError::ArithmeticRange)?;
        Ok(lhs.cmp(&barrier_e8_times_den))
    } else {
        let s = pow10((-shift) as u32).ok_or(GuardError::ArithmeticRange)?;
        let rhs = barrier_e8_times_den.checked_mul(s).ok_or(GuardError::ArithmeticRange)?;
        Ok(value_times_den.cmp(&rhs))
    }
}

/// Price converted to 1e-8 units (floor), for display and medians.
pub fn price_e8(price: i64, exponent: i32) -> Result<i128, GuardError> {
    let shift = exponent as i64 + 8;
    if shift >= 0 {
        (price as i128).checked_mul(pow10(shift as u32).ok_or(GuardError::ArithmeticRange)?).ok_or(GuardError::ArithmeticRange)
    } else {
        Ok((price as i128).div_euclid(pow10((-shift) as u32).ok_or(GuardError::ArithmeticRange)?))
    }
}

pub fn conf_within(price: i64, conf: u64, max_bps: u64) -> Result<(), GuardError> {
    if price <= 0 {
        return Err(GuardError::NonPositivePrice);
    }
    let lhs = (conf as u128) * 10_000u128;
    let rhs = (max_bps as u128) * (price as u128);
    if lhs > rhs {
        return Err(GuardError::ConfTooWide { conf, price, max_bps });
    }
    Ok(())
}

pub fn is_through(u: &PriceUpdateV2, terms: &Terms, p: &Policy) -> Result<bool, GuardError> {
    let m = &u.price_message;
    let den = p.conf_k_den.max(1) as i128;
    let adj = (p.conf_k_num as i128).checked_mul(m.conf as i128).ok_or(GuardError::ArithmeticRange)?;
    let base = (m.price as i128).checked_mul(den).ok_or(GuardError::ArithmeticRange)?;
    let b = (terms.barrier_e8 as i128).checked_mul(den).ok_or(GuardError::ArithmeticRange)?;
    Ok(match terms.direction {
        // conservative: the whole (price + k*conf) must be at or below the barrier
        Direction::Down => cmp_e8(base + adj, m.exponent, b)? != Ordering::Greater,
        Direction::Up => cmp_e8(base - adj, m.exponent, b)? != Ordering::Less,
    })
}

fn in_window(u: &PriceUpdateV2, terms: &Terms, p: &Policy, now: i64) -> Result<(), GuardError> {
    let pt = u.price_message.publish_time;
    let opens = terms.t0.saturating_add(p.arm_delay_s);
    if pt < opens {
        return Err(GuardError::BeforeWindow { publish_time: pt, opens_at: opens });
    }
    if pt > terms.t_end {
        return Err(GuardError::AfterWindow { publish_time: pt, t_end: terms.t_end });
    }
    let deadline = terms.t_end.saturating_add(p.proof_grace_s);
    if now > deadline {
        return Err(GuardError::ProofWindowClosed { now, deadline });
    }
    if pt > now.saturating_add(p.max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: pt, now });
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TouchEvidence {
    pub rule: &'static str,
    pub publish_times: Vec<i64>,
    pub prices_e8: Vec<i128>,
}

/// Rule (a): one Full-verified print through the barrier with conf <= max_conf_bps_single.
pub fn check_touch_single(
    acc: AccountView<'_>,
    terms: &Terms,
    p: &Policy,
    receivers: &[[u8; 32]],
    now: i64,
) -> Result<TouchEvidence, GuardError> {
    let u = accept_print(acc, receivers)?;
    if u.price_message.feed_id != terms.feed_id {
        return Err(GuardError::WrongFeed);
    }
    in_window(&u, terms, p, now)?;
    conf_within(u.price_message.price, u.price_message.conf, p.max_conf_bps_single)?;
    if !is_through(&u, terms, p)? {
        return Err(GuardError::NotThroughBarrier);
    }
    Ok(TouchEvidence {
        rule: "a:single-full-print",
        publish_times: vec![u.price_message.publish_time],
        prices_e8: vec![price_e8(u.price_message.price, u.price_message.exponent)?],
    })
}

/// Rule (b): two distinct Full-verified prints, both through the barrier, each with
/// conf <= max_conf_bps_pair, publish times between pair_min_sep_s and pair_max_sep_s apart.
pub fn check_touch_pair(
    a: AccountView<'_>,
    b: AccountView<'_>,
    terms: &Terms,
    p: &Policy,
    receivers: &[[u8; 32]],
    now: i64,
) -> Result<TouchEvidence, GuardError> {
    let mut out = Vec::with_capacity(2);
    for acc in [a, b] {
        let u = accept_print(acc, receivers)?;
        if u.price_message.feed_id != terms.feed_id {
            return Err(GuardError::WrongFeed);
        }
        in_window(&u, terms, p, now)?;
        conf_within(u.price_message.price, u.price_message.conf, p.max_conf_bps_pair)?;
        if !is_through(&u, terms, p)? {
            return Err(GuardError::NotThroughBarrier);
        }
        out.push(u);
    }
    let sep = (out[0].price_message.publish_time - out[1].price_message.publish_time).abs();
    if sep == 0 {
        return Err(GuardError::PairSamePrint);
    }
    if sep < p.pair_min_sep_s {
        return Err(GuardError::PairTooClose { sep });
    }
    if sep > p.pair_max_sep_s {
        return Err(GuardError::PairTooFar { sep });
    }
    Ok(TouchEvidence {
        rule: "b:two-full-prints",
        publish_times: out.iter().map(|u| u.price_message.publish_time).collect(),
        prices_e8: out
            .iter()
            .map(|u| price_e8(u.price_message.price, u.price_message.exponent))
            .collect::<Result<_, _>>()?,
    })
}

/// A checkpoint fixing at time t_k.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checkpoint {
    pub t_k: i64,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
}

/// Crossing rule (Pyth's recommendation, pythnet_sdk messages.rs doc on prev_publish_time):
/// the unique update for time t satisfies prev_publish_time < t <= publish_time.
/// Strictness rejects prev == publish (aggregation-failure / same-second updates).
pub fn check_checkpoint(
    acc: AccountView<'_>,
    feed_id: &[u8; 32],
    t_k: i64,
    max_conf_bps: u64,
    max_lag_s: i64,
    receivers: &[[u8; 32]],
) -> Result<Checkpoint, GuardError> {
    let u = accept_print(acc, receivers)?;
    let m = u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if !(m.prev_publish_time < t_k && t_k <= m.publish_time) {
        return Err(GuardError::CrossingRuleFailed { prev_publish_time: m.prev_publish_time, t_k, publish_time: m.publish_time });
    }
    let lag = m.publish_time - t_k;
    if lag > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag, max_lag: max_lag_s });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(Checkpoint {
        t_k,
        publish_time: m.publish_time,
        prev_publish_time: m.prev_publish_time,
        price: m.price,
        conf: m.conf,
        exponent: m.exponent,
    })
}

/// Fallback rule for when per-second data (Hermes) is not available: the checkpoint for t_k is
/// the EARLIEST valid print with t_k <= publish_time <= t_k + max_lag_s. Anyone may replace a
/// recorded checkpoint with a strictly earlier valid print during the challenge window
/// (`supersedes`). When the exact-second print exists it is the earliest, so this reduces to the
/// strict crossing rule (Pyth Core emits one update per second with prev = publish - 1).
pub fn check_checkpoint_at_or_after(
    acc: AccountView<'_>,
    feed_id: &[u8; 32],
    t_k: i64,
    max_conf_bps: u64,
    max_lag_s: i64,
    receivers: &[[u8; 32]],
) -> Result<Checkpoint, GuardError> {
    let u = accept_print(acc, receivers)?;
    let m = u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if m.publish_time < t_k {
        return Err(GuardError::CrossingRuleFailed { prev_publish_time: m.prev_publish_time, t_k, publish_time: m.publish_time });
    }
    let lag = m.publish_time - t_k;
    if lag > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag, max_lag: max_lag_s });
    }
    if m.prev_publish_time >= m.publish_time {
        // same-second / failed-aggregation message: never a fixing
        return Err(GuardError::CrossingRuleFailed { prev_publish_time: m.prev_publish_time, t_k, publish_time: m.publish_time });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(Checkpoint {
        t_k,
        publish_time: m.publish_time,
        prev_publish_time: m.prev_publish_time,
        price: m.price,
        conf: m.conf,
        exponent: m.exponent,
    })
}

/// `challenger` replaces `recorded` iff it is a valid fixing for the same t_k with an earlier publish_time.
pub fn supersedes(challenger: &Checkpoint, recorded: &Checkpoint) -> bool {
    challenger.t_k == recorded.t_k && challenger.publish_time < recorded.publish_time
}

/// Two valid crossing updates for the same t_k that differ in any field = equivocation
/// (in a linear signed stream exactly one update covers each t). The checkpoint is voided.
pub fn equivocates(a: &Checkpoint, b: &Checkpoint) -> bool {
    a.t_k == b.t_k
        && (a.publish_time, a.prev_publish_time, a.price, a.conf, a.exponent)
            != (b.publish_time, b.prev_publish_time, b.price, b.conf, b.exponent)
}

/// Settle a "S_T <= B" rung from non-voided checkpoints: lower median price, compared exactly
/// with the barrier; equality counts as "<= B". All checkpoints must share one exponent
/// (true for BTC/ETH/SOL, exponent -8); otherwise ArithmeticRange is returned and the
/// caller falls back. Returns None when there is no checkpoint.
pub fn settle_below(checkpoints: &[Checkpoint], barrier_e8: i64) -> Result<Option<bool>, GuardError> {
    let Some(first) = checkpoints.first() else {
        return Ok(None);
    };
    if checkpoints.iter().any(|c| c.exponent != first.exponent) {
        return Err(GuardError::ArithmeticRange);
    }
    let mut px: Vec<i64> = checkpoints.iter().map(|c| c.price).collect();
    px.sort_unstable();
    let med = px[(px.len() - 1) / 2];
    Ok(Some(cmp_e8(med as i128, first.exponent, barrier_e8 as i128)? != Ordering::Greater))
}
