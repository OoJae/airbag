//! Pyth `PriceUpdateV2` parsing and every rule Airbag applies to a print.
//!
//! Ported from `spikes/oracles/decoder/src/{price_update,guard}.rs`, which were
//! tested against 12 mainnet accounts and cross-checked field for field with
//! `pyth-solana-receiver-sdk = 2.0.0`. Layout (pyth-crosschain @ de5612d4,
//! `pyth_solana_receiver_sdk/src/price_update.rs`, `pythnet_sdk/src/messages.rs`):
//!
//! | offset | size | field |
//! |---|---|---|
//! | 0 | 8 | discriminator `sha256("account:PriceUpdateV2")[..8]` = `22f123639d7ef4cd` |
//! | 8 | 32 | write_authority |
//! | 40 | 1 | verification level tag: 0 = Partial, 1 = Full |
//! | 41 | 1 | num_signatures (**only when the tag is 0**) |
//! | 41 / 42 | 84 | PriceFeedMessage: feed_id, price i64, conf u64, exponent i32, publish_time i64, prev_publish_time i64, ema_price i64, ema_conf u64 |
//! | +84 | 8 | posted_slot u64 |
//!
//! A Full account uses 133 of its 134 bytes, a Partial one all 134, so every
//! field after the tag moves by one byte between variants: never read at fixed
//! offsets.
//!
//! Policy facts (NOTES.md §0, §5a): accept owners {rec5EKMG…, rec2HHDD…}; accept
//! only `Full` (atomic posts on rec5EKMG record `Partial{3}` since the 2026-08-26
//! router migration); Pyth Core ticks once per second with
//! `prev_publish_time = publish_time − 1`.

use crate::error::{GuardError, GuardResult};
use crate::ids::Key;
use crate::BarrierDirection;
use core::cmp::Ordering;

pub const PRICE_UPDATE_V2_LEN: usize = 134;
pub const PRICE_FEED_MESSAGE_LEN: usize = 84;
/// Smallest valid account (a Full update).
pub const MIN_LEN_FULL: usize = 8 + 32 + 1 + PRICE_FEED_MESSAGE_LEN + 8;
/// `sha256("account:PriceUpdateV2")[..8]` (a test recomputes it).
pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerificationLevel {
    Partial { num_signatures: u8 },
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PriceFeedMessage {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub ema_price: i64,
    pub ema_conf: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PriceUpdateV2 {
    pub write_authority: Key,
    pub verification_level: VerificationLevel,
    pub price_message: PriceFeedMessage,
    pub posted_slot: u64,
}

fn rd<const N: usize>(d: &[u8], o: usize) -> [u8; N] {
    let mut a = [0u8; N];
    a.copy_from_slice(&d[o..o + N]);
    a
}

/// Parse a `PriceUpdateV2` account (discriminator and variant tag only; owner,
/// level, feed and time are policy, checked below).
pub fn parse(data: &[u8]) -> GuardResult<PriceUpdateV2> {
    if data.len() < 8 + 32 + 1 {
        return Err(GuardError::BadAccountData);
    }
    if data[..8] != PRICE_UPDATE_V2_DISCRIMINATOR {
        return Err(GuardError::BadAccountData);
    }
    let write_authority: Key = rd(data, 8);
    let (verification_level, mut o) = match data[40] {
        0 => {
            if data.len() < 42 {
                return Err(GuardError::BadAccountData);
            }
            (VerificationLevel::Partial { num_signatures: data[41] }, 42)
        }
        1 => (VerificationLevel::Full, 41),
        _ => return Err(GuardError::BadAccountData),
    };
    if data.len() < o + PRICE_FEED_MESSAGE_LEN + 8 {
        return Err(GuardError::BadAccountData);
    }
    let feed_id: [u8; 32] = rd(data, o);
    o += 32;
    let price = i64::from_le_bytes(rd(data, o));
    o += 8;
    let conf = u64::from_le_bytes(rd(data, o));
    o += 8;
    let exponent = i32::from_le_bytes(rd(data, o));
    o += 4;
    let publish_time = i64::from_le_bytes(rd(data, o));
    o += 8;
    let prev_publish_time = i64::from_le_bytes(rd(data, o));
    o += 8;
    let ema_price = i64::from_le_bytes(rd(data, o));
    o += 8;
    let ema_conf = u64::from_le_bytes(rd(data, o));
    o += 8;
    let posted_slot = u64::from_le_bytes(rd(data, o));
    Ok(PriceUpdateV2 {
        write_authority,
        verification_level,
        price_message: PriceFeedMessage {
            feed_id,
            price,
            conf,
            exponent,
            publish_time,
            prev_publish_time,
            ema_price,
            ema_conf,
        },
        posted_slot,
    })
}

/// Serialize back to the 134-byte account image (tests and fixtures build
/// adversarial variants of real prints with it).
pub fn serialize(u: &PriceUpdateV2) -> Vec<u8> {
    let mut v = Vec::with_capacity(PRICE_UPDATE_V2_LEN);
    v.extend_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
    v.extend_from_slice(&u.write_authority);
    match u.verification_level {
        VerificationLevel::Partial { num_signatures } => {
            v.push(0);
            v.push(num_signatures);
        }
        VerificationLevel::Full => v.push(1),
    }
    let m = &u.price_message;
    v.extend_from_slice(&m.feed_id);
    v.extend_from_slice(&m.price.to_le_bytes());
    v.extend_from_slice(&m.conf.to_le_bytes());
    v.extend_from_slice(&m.exponent.to_le_bytes());
    v.extend_from_slice(&m.publish_time.to_le_bytes());
    v.extend_from_slice(&m.prev_publish_time.to_le_bytes());
    v.extend_from_slice(&m.ema_price.to_le_bytes());
    v.extend_from_slice(&m.ema_conf.to_le_bytes());
    v.extend_from_slice(&u.posted_slot.to_le_bytes());
    v.resize(PRICE_UPDATE_V2_LEN, 0);
    v
}

/// Oracle policy constants (PLAN.md "Trigger"; NOTES.md §5a). Stored in the
/// rungs `Config` so they are timelocked like everything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OraclePolicy {
    /// Prints count from `t0 + arm_delay_s` (buy-after-touch protection).
    pub arm_delay_s: i64,
    /// Proofs accepted until `T + proof_grace_s` (+ outage extension).
    pub proof_grace_s: i64,
    /// Rule (a): conf <= this many bps of price.
    pub max_conf_bps_single: u64,
    /// Rule (b): each print's conf <= this many bps of price.
    pub max_conf_bps_pair: u64,
    pub pair_min_sep_s: i64,
    pub pair_max_sep_s: i64,
    /// Reject prints dated after `now + max_future_skew_s`.
    pub max_future_skew_s: i64,
    /// Touch test on `price ± (k_num/k_den)·conf`; 0/1 = plain price (default,
    /// because k > 0 moves the trigger exactly when conf widens in a wick).
    pub conf_k_num: i64,
    pub conf_k_den: i64,
}

impl OraclePolicy {
    /// PLAN.md: 0.25 %, 2 %, 1–10 s, T + 1 h, t0 + 30 s.
    pub const PLAN_DEFAULT: OraclePolicy = OraclePolicy {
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

/// A raw account as a program sees it.
#[derive(Debug, Clone, Copy)]
pub struct AccountView<'a> {
    pub owner: &'a Key,
    pub data: &'a [u8],
}

/// Owner allowlist + discriminator + layout + `Full`. Any write authority is
/// accepted: the receiver only ever writes verified content.
pub fn accept_print(acc: AccountView<'_>, receivers: &[Key]) -> GuardResult<PriceUpdateV2> {
    if !receivers.iter().any(|r| r == acc.owner) {
        return Err(GuardError::WrongOwner);
    }
    let u = parse(acc.data)?;
    if let VerificationLevel::Partial { num_signatures } = u.verification_level {
        return Err(GuardError::NotFullyVerified { num_signatures });
    }
    Ok(u)
}

fn pow10(e: u32) -> GuardResult<i128> {
    10i128.checked_pow(e).ok_or(GuardError::ArithmeticRange)
}

/// Compare `value·10^exponent` with `barrier_e8·10^-8`, both pre-multiplied by
/// the same positive `den`, exactly in i128.
fn cmp_e8(value_times_den: i128, exponent: i32, barrier_e8_times_den: i128) -> GuardResult<Ordering> {
    let shift = exponent as i64 + 8;
    if shift >= 0 {
        let lhs = value_times_den.checked_mul(pow10(shift as u32)?).ok_or(GuardError::ArithmeticRange)?;
        Ok(lhs.cmp(&barrier_e8_times_den))
    } else {
        let rhs = barrier_e8_times_den
            .checked_mul(pow10((-shift) as u32)?)
            .ok_or(GuardError::ArithmeticRange)?;
        Ok(value_times_den.cmp(&rhs))
    }
}

/// `price·10^exponent` in units of 1e-8 (floor).
pub fn price_e8(price: i64, exponent: i32) -> GuardResult<i128> {
    let shift = exponent as i64 + 8;
    if shift >= 0 {
        (price as i128).checked_mul(pow10(shift as u32)?).ok_or(GuardError::ArithmeticRange)
    } else {
        Ok((price as i128).div_euclid(pow10((-shift) as u32)?))
    }
}

/// `price·10^exponent` in units of 1e-18: exact for every exponent >= −18,
/// which covers Pyth (−8 for BTC/ETH/SOL) and Chainlink v3 (18 decimals). This
/// is the common unit of checkpoint medians.
pub fn value_e18(price: i64, exponent: i32) -> GuardResult<i128> {
    let shift = exponent as i64 + 18;
    if shift >= 0 {
        (price as i128).checked_mul(pow10(shift as u32)?).ok_or(GuardError::ArithmeticRange)
    } else {
        Ok((price as i128).div_euclid(pow10((-shift) as u32)?))
    }
}

/// `barrier_e8` in units of 1e-18.
pub fn barrier_e18(barrier_e8: i64) -> GuardResult<i128> {
    (barrier_e8 as i128).checked_mul(10_000_000_000).ok_or(GuardError::ArithmeticRange)
}

/// `conf <= max_bps/10_000 · price`, exact.
pub fn conf_within(price: i64, conf: u64, max_bps: u64) -> GuardResult<()> {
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

/// Is the print at or through the barrier? Down: `price (+k·conf) <= B`;
/// Up: `price (−k·conf) >= H`. Equality counts.
pub fn is_through(m: &PriceFeedMessage, direction: BarrierDirection, barrier_e8: i64, p: &OraclePolicy) -> GuardResult<bool> {
    let den = p.conf_k_den.max(1) as i128;
    let adj = (p.conf_k_num as i128).checked_mul(m.conf as i128).ok_or(GuardError::ArithmeticRange)?;
    let base = (m.price as i128).checked_mul(den).ok_or(GuardError::ArithmeticRange)?;
    let b = (barrier_e8 as i128).checked_mul(den).ok_or(GuardError::ArithmeticRange)?;
    Ok(match direction {
        BarrierDirection::Down => cmp_e8(base + adj, m.exponent, b)? != Ordering::Greater,
        BarrierDirection::Up => cmp_e8(base - adj, m.exponent, b)? != Ordering::Less,
    })
}

/// Rung-level terms of a touch proof. The claim-specific lower bound
/// `t0 + arm_delay` is checked per claim with [`TouchEvidence::covers`], so one
/// validated print can pay a whole batch.
#[derive(Debug, Clone, Copy)]
pub struct TouchTerms {
    pub feed_id: [u8; 32],
    pub direction: BarrierDirection,
    /// Barrier in 1e-8 USD (the rung PDA seed unit).
    pub barrier_e8: i64,
    /// Window end T (inclusive).
    pub t_end: i64,
    /// Last second a proof is accepted: `T + grace + outage extension`.
    pub proof_deadline: i64,
}

/// Which trigger rule produced a touch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TouchRule {
    /// (a) one Full print, conf <= 0.25 %.
    Single = 0,
    /// (b) two Full prints 1–10 s apart, each conf <= 2 %.
    Pair = 1,
    /// (c) a Chainlink Data Streams report (feature `chainlink`).
    Chainlink = 2,
}

impl TouchRule {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Single),
            1 => Some(Self::Pair),
            2 => Some(Self::Chainlink),
            _ => None,
        }
    }
}

/// What a validated proof establishes, recorded in every claim it pays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TouchEvidence {
    pub rule: TouchRule,
    /// Earliest publish time among the prints used (the claim must be armed by then).
    pub earliest_publish_time: i64,
    pub latest_publish_time: i64,
    /// The first print's price, in 1e-18 units.
    pub price_e18: i128,
    pub posted_slot: u64,
    /// The first print's write authority (bounty recipient unless it is a push PDA).
    pub write_authority: Key,
}

impl TouchEvidence {
    /// The claim must have been armed (`t0 + arm_delay`) before every print used.
    pub fn covers(&self, claim_t0: i64, arm_delay_s: i64) -> GuardResult<()> {
        let opens = claim_t0.saturating_add(arm_delay_s);
        if self.earliest_publish_time < opens {
            return Err(GuardError::BeforeWindow { publish_time: self.earliest_publish_time, opens_at: opens });
        }
        Ok(())
    }
}

fn rung_window(u: &PriceUpdateV2, terms: &TouchTerms, p: &OraclePolicy, now: i64) -> GuardResult<()> {
    let pt = u.price_message.publish_time;
    if pt > terms.t_end {
        return Err(GuardError::AfterWindow { publish_time: pt, t_end: terms.t_end });
    }
    if now > terms.proof_deadline {
        return Err(GuardError::ProofWindowClosed { now, deadline: terms.proof_deadline });
    }
    if pt > now.saturating_add(p.max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: pt, now });
    }
    Ok(())
}

fn touch_print(
    acc: AccountView<'_>,
    terms: &TouchTerms,
    p: &OraclePolicy,
    receivers: &[Key],
    now: i64,
    max_conf_bps: u64,
) -> GuardResult<PriceUpdateV2> {
    let u = accept_print(acc, receivers)?;
    if u.price_message.feed_id != terms.feed_id {
        return Err(GuardError::WrongFeed);
    }
    rung_window(&u, terms, p, now)?;
    conf_within(u.price_message.price, u.price_message.conf, max_conf_bps)?;
    if !is_through(&u.price_message, terms.direction, terms.barrier_e8, p)? {
        return Err(GuardError::NotThroughBarrier);
    }
    Ok(u)
}

/// Rule (a): one Full print at or through the barrier, conf <= 0.25 %.
pub fn check_touch_single(
    acc: AccountView<'_>,
    terms: &TouchTerms,
    p: &OraclePolicy,
    receivers: &[Key],
    now: i64,
) -> GuardResult<TouchEvidence> {
    let u = touch_print(acc, terms, p, receivers, now, p.max_conf_bps_single)?;
    let m = &u.price_message;
    Ok(TouchEvidence {
        rule: TouchRule::Single,
        earliest_publish_time: m.publish_time,
        latest_publish_time: m.publish_time,
        price_e18: value_e18(m.price, m.exponent)?,
        posted_slot: u.posted_slot,
        write_authority: u.write_authority,
    })
}

/// Rule (b): two distinct Full prints, both through the barrier, each conf <= 2 %,
/// publish times 1–10 s apart. Both are signed by the same router quorum: this
/// rule guards against a one-tick outlier, not a router compromise (only rule c
/// is an independent signer set).
pub fn check_touch_pair(
    a: AccountView<'_>,
    b: AccountView<'_>,
    terms: &TouchTerms,
    p: &OraclePolicy,
    receivers: &[Key],
    now: i64,
) -> GuardResult<TouchEvidence> {
    let ua = touch_print(a, terms, p, receivers, now, p.max_conf_bps_pair)?;
    let ub = touch_print(b, terms, p, receivers, now, p.max_conf_bps_pair)?;
    let (ta, tb) = (ua.price_message.publish_time, ub.price_message.publish_time);
    let sep = (ta - tb).abs();
    if sep == 0 {
        return Err(GuardError::PairSamePrint);
    }
    if sep < p.pair_min_sep_s {
        return Err(GuardError::PairTooClose { sep });
    }
    if sep > p.pair_max_sep_s {
        return Err(GuardError::PairTooFar { sep });
    }
    let m = &ua.price_message;
    Ok(TouchEvidence {
        rule: TouchRule::Pair,
        earliest_publish_time: ta.min(tb),
        latest_publish_time: ta.max(tb),
        price_e18: value_e18(m.price, m.exponent)?,
        posted_slot: ua.posted_slot,
        write_authority: ua.write_authority,
    })
}

/// A fresh print for buys, samplers and breakers: allowlisted, Full, right feed,
/// `now − max_age_s <= publish_time <= now + max_future_skew_s`, conf capped.
pub fn check_fresh_print(
    acc: AccountView<'_>,
    receivers: &[Key],
    feed_id: &[u8; 32],
    now: i64,
    max_age_s: i64,
    max_future_skew_s: i64,
    max_conf_bps: u64,
) -> GuardResult<PriceUpdateV2> {
    let u = accept_print(acc, receivers)?;
    let m = &u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if m.publish_time > now.saturating_add(max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: m.publish_time, now });
    }
    if m.publish_time < now.saturating_sub(max_age_s) {
        return Err(GuardError::StalePrint { publish_time: m.publish_time, now, max_age: max_age_s });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(u)
}

/// A checkpoint fixing at time `t_k`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checkpoint {
    pub t_k: i64,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub posted_slot: u64,
}

impl Checkpoint {
    fn from_msg(t_k: i64, u: &PriceUpdateV2) -> Self {
        let m = &u.price_message;
        Checkpoint {
            t_k,
            publish_time: m.publish_time,
            prev_publish_time: m.prev_publish_time,
            price: m.price,
            conf: m.conf,
            exponent: m.exponent,
            posted_slot: u.posted_slot,
        }
    }
}

/// Pyth's crossing rule (`pythnet_sdk` messages.rs, doc on `prev_publish_time`):
/// the print for t satisfies `prev_publish_time < t <= publish_time`, plus
/// `publish_time − t <= max_lag_s` and a conf cap.
pub fn check_checkpoint(
    acc: AccountView<'_>,
    feed_id: &[u8; 32],
    t_k: i64,
    max_conf_bps: u64,
    max_lag_s: i64,
    receivers: &[Key],
) -> GuardResult<Checkpoint> {
    let u = accept_print(acc, receivers)?;
    let m = u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if !(m.prev_publish_time < t_k && t_k <= m.publish_time) {
        return Err(GuardError::CrossingRuleFailed {
            prev_publish_time: m.prev_publish_time,
            t_k,
            publish_time: m.publish_time,
        });
    }
    let lag = m.publish_time - t_k;
    if lag > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag, max_lag: max_lag_s });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(Checkpoint::from_msg(t_k, &u))
}

/// The adopted rule (NOTES.md §5b): the EARLIEST valid print with
/// `t_k <= publish_time <= t_k + max_lag_s` (and `prev < publish`), replaceable
/// by an earlier valid print during the challenge window ([`supersedes`]). When
/// the exact-second print exists it is the earliest, so this reduces to the
/// strict crossing rule.
pub fn check_checkpoint_at_or_after(
    acc: AccountView<'_>,
    feed_id: &[u8; 32],
    t_k: i64,
    max_conf_bps: u64,
    max_lag_s: i64,
    receivers: &[Key],
) -> GuardResult<Checkpoint> {
    let u = accept_print(acc, receivers)?;
    let m = u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if m.publish_time < t_k || m.prev_publish_time >= m.publish_time {
        return Err(GuardError::CrossingRuleFailed {
            prev_publish_time: m.prev_publish_time,
            t_k,
            publish_time: m.publish_time,
        });
    }
    let lag = m.publish_time - t_k;
    if lag > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag, max_lag: max_lag_s });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(Checkpoint::from_msg(t_k, &u))
}

/// The grid point a print crosses, on the fixed grid of multiples of
/// `interval_s` (unix seconds): `g = ⌊publish_time / interval_s⌋·interval_s`,
/// accepted iff `prev_publish_time < g <= publish_time` (Pyth's crossing rule,
/// as in [`check_checkpoint`]) and `publish_time − g <= max_lag_s`.
///
/// Each grid point has exactly one crossing print per feed (Pythnet publishes
/// one aggregate per second, each naming the previous one; NOTES.md §0.7), so a
/// sample or breaker bound to a grid point leaves the caller no choice of print.
/// This is the fix for the volatility sampler's hindsight bias
/// (crates/airbag_math REVIEW.md P6, docs/REVIEW-programs.md O1) and for the
/// 4σ breaker's cherry-picked pair (O10). Under 1 Hz Pyth Core the crossing
/// print of `g` is the one with `publish_time == g`; a print that crosses
/// several grid points (a gap in the feed) is assigned the latest one.
pub fn grid_crossing(m: &PriceFeedMessage, interval_s: i64, max_lag_s: i64) -> GuardResult<i64> {
    if interval_s <= 0 || max_lag_s < 0 || max_lag_s >= interval_s {
        return Err(GuardError::ArithmeticRange);
    }
    let g = m.publish_time.div_euclid(interval_s).checked_mul(interval_s).ok_or(GuardError::MathOverflow)?;
    if !(m.prev_publish_time < g && g <= m.publish_time) {
        return Err(GuardError::NotGridCrossing { prev_publish_time: m.prev_publish_time, grid_ts: g, publish_time: m.publish_time });
    }
    let lag = m.publish_time - g;
    if lag > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag, max_lag: max_lag_s });
    }
    Ok(g)
}

/// A Full print of the feed, not from the future, conf within `max_conf_bps`,
/// of any age. The volatility sampler takes every grid point in order and lets
/// anyone backfill a missed one, so its prints may be old (P6/O1).
pub fn check_print(
    acc: AccountView<'_>,
    receivers: &[Key],
    feed_id: &[u8; 32],
    now: i64,
    max_future_skew_s: i64,
    max_conf_bps: u64,
) -> GuardResult<PriceUpdateV2> {
    let u = accept_print(acc, receivers)?;
    let m = &u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if m.publish_time > now.saturating_add(max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: m.publish_time, now });
    }
    conf_within(m.price, m.conf, max_conf_bps)?;
    Ok(u)
}

/// [`check_print`] without the confidence cap: a Full print of the feed, not
/// from the future, any conf and any price sign. The volatility sampler uses
/// it so that the ONE crossing print of a due grid point can be shown even
/// when it is too wide (or non-positive) to sample: the grid point is then
/// treated as missing instead of freezing the sampler (review P1-M1;
/// [`sample_usable`] decides).
pub fn check_print_uncapped(
    acc: AccountView<'_>,
    receivers: &[Key],
    feed_id: &[u8; 32],
    now: i64,
    max_future_skew_s: i64,
) -> GuardResult<PriceUpdateV2> {
    let u = accept_print(acc, receivers)?;
    let m = &u.price_message;
    if &m.feed_id != feed_id {
        return Err(GuardError::WrongFeed);
    }
    if m.publish_time > now.saturating_add(max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: m.publish_time, now });
    }
    Ok(u)
}

/// Can a print enter the volatility EWMA? A positive price with conf within
/// `max_conf_bps` of it (the checks [`check_print`] applies), as a
/// result rather than an error.
pub fn sample_usable(m: &PriceFeedMessage, max_conf_bps: u64) -> GuardResult<()> {
    conf_within(m.price, m.conf, max_conf_bps)
}

/// [`check_print`] that is also the crossing print of a grid point
/// ([`grid_crossing`]). Returns the print and its grid point.
#[allow(clippy::too_many_arguments)]
pub fn check_grid_print(
    acc: AccountView<'_>,
    receivers: &[Key],
    feed_id: &[u8; 32],
    now: i64,
    max_future_skew_s: i64,
    max_conf_bps: u64,
    interval_s: i64,
    max_lag_s: i64,
) -> GuardResult<(PriceUpdateV2, i64)> {
    let u = check_print(acc, receivers, feed_id, now, max_future_skew_s, max_conf_bps)?;
    let g = grid_crossing(&u.price_message, interval_s, max_lag_s)?;
    Ok((u, g))
}

/// [`check_grid_print`] that is also fresh: the print is at most `max_age_s`
/// old and so is its grid point. Used where only "now" matters (the first
/// sample, a re-base after a stall, the breaker's later print).
#[allow(clippy::too_many_arguments)]
pub fn check_grid_sample(
    acc: AccountView<'_>,
    receivers: &[Key],
    feed_id: &[u8; 32],
    now: i64,
    max_age_s: i64,
    max_future_skew_s: i64,
    max_conf_bps: u64,
    interval_s: i64,
    max_lag_s: i64,
) -> GuardResult<(PriceUpdateV2, i64)> {
    let (u, g) = check_grid_print(acc, receivers, feed_id, now, max_future_skew_s, max_conf_bps, interval_s, max_lag_s)?;
    if g < now.saturating_sub(max_age_s) {
        return Err(GuardError::StalePrint { publish_time: g, now, max_age: max_age_s });
    }
    Ok((u, g))
}

/// The first grid point strictly after `last_grid_ts` on a grid of
/// `interval_s` (well defined even if the interval changed since).
pub fn next_grid_point(last_grid_ts: i64, interval_s: i64) -> GuardResult<i64> {
    if interval_s <= 0 {
        return Err(GuardError::ArithmeticRange);
    }
    last_grid_ts
        .div_euclid(interval_s)
        .checked_add(1)
        .and_then(|k| k.checked_mul(interval_s))
        .ok_or(GuardError::MathOverflow)
}

/// `challenger` replaces `recorded` iff it fixes the same t_k with an earlier publish time.
pub fn supersedes(challenger: &Checkpoint, recorded: &Checkpoint) -> bool {
    challenger.t_k == recorded.t_k && challenger.publish_time < recorded.publish_time
}

/// Two valid prints for the same t_k with the same publish time and different
/// content = equivocation by the signing quorum; the checkpoint is voided.
/// (`posted_slot` is excluded: the same signed message posted twice differs only there.)
pub fn equivocates(a: &Checkpoint, b: &Checkpoint) -> bool {
    a.t_k == b.t_k
        && a.publish_time == b.publish_time
        && (a.prev_publish_time, a.price, a.conf, a.exponent) != (b.prev_publish_time, b.price, b.conf, b.exponent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ids;
    use sha2::{Digest, Sha256};

    pub(crate) fn sample(price: i64, conf: u64, pt: i64) -> PriceUpdateV2 {
        PriceUpdateV2 {
            write_authority: [7; 32],
            verification_level: VerificationLevel::Full,
            price_message: PriceFeedMessage {
                feed_id: ids::FEED_SOL_USD,
                price,
                conf,
                exponent: -8,
                publish_time: pt,
                prev_publish_time: pt - 1,
                ema_price: price,
                ema_conf: conf,
            },
            posted_slot: 42,
        }
    }

    fn terms(direction: BarrierDirection, barrier_e8: i64, t_end: i64) -> TouchTerms {
        TouchTerms { feed_id: ids::FEED_SOL_USD, direction, barrier_e8, t_end, proof_deadline: t_end + 3600 }
    }

    #[test]
    fn discriminator_matches_anchor_rule() {
        let h = Sha256::digest(b"account:PriceUpdateV2");
        assert_eq!(&h[..8], &PRICE_UPDATE_V2_DISCRIMINATOR);
    }

    #[test]
    fn roundtrip_and_variant_shift() {
        let full = sample(123, 4, 1_000);
        let b = serialize(&full);
        assert_eq!(b.len(), PRICE_UPDATE_V2_LEN);
        assert_eq!(b[133], 0, "Full leaves one trailing byte");
        assert_eq!(parse(&b).unwrap(), full);
        let partial = PriceUpdateV2 { verification_level: VerificationLevel::Partial { num_signatures: 3 }, ..full };
        assert_eq!(parse(&serialize(&partial)).unwrap(), partial);
        let mut bad = b.clone();
        bad[40] = 2;
        assert_eq!(parse(&bad), Err(GuardError::BadAccountData));
        assert_eq!(parse(&b[..20]), Err(GuardError::BadAccountData));
    }

    #[test]
    fn exact_barrier_comparisons_across_exponents() {
        // 62,000.00000000 USD at exponent -8 vs a barrier of exactly 62,000.
        let m = sample(6_200_000_000_000, 1, 10).price_message;
        let p = OraclePolicy::PLAN_DEFAULT;
        assert!(is_through(&m, BarrierDirection::Down, 6_200_000_000_000, &p).unwrap());
        assert!(!is_through(&m, BarrierDirection::Down, 6_199_999_999_999, &p).unwrap());
        assert!(is_through(&m, BarrierDirection::Up, 6_200_000_000_000, &p).unwrap());
        assert!(!is_through(&m, BarrierDirection::Up, 6_200_000_000_001, &p).unwrap());
        // Same price at exponent -5 (62,000.00000).
        let m5 = PriceFeedMessage { price: 6_200_000_000, exponent: -5, ..m };
        assert!(is_through(&m5, BarrierDirection::Down, 6_200_000_000_000, &p).unwrap());
        assert!(!is_through(&m5, BarrierDirection::Down, 6_199_999_999_999, &p).unwrap());
        // exponent -10: 62,000.0000000001 is above 62,000 by 1e-10.
        let m10 = PriceFeedMessage { price: 620_000_000_000_001, exponent: -10, ..m };
        assert!(!is_through(&m10, BarrierDirection::Down, 6_200_000_000_000, &p).unwrap());
        assert_eq!(value_e18(6_200_000_000_000, -8).unwrap(), 62_000 * 10i128.pow(18));
        assert_eq!(barrier_e18(6_200_000_000_000).unwrap(), 62_000 * 10i128.pow(18));
        assert_eq!(price_e8(6_200_000_000, -5).unwrap(), 6_200_000_000_000);
    }

    #[test]
    fn touch_single_rules() {
        let rec = ids::DEFAULT_PYTH_RECEIVERS;
        let owner = ids::PYTH_RECEIVER_PRO;
        let p = OraclePolicy::PLAN_DEFAULT;
        let u = sample(7_000_000_000, 1_000_000, 5_000); // 70.00 ± 0.01 (1.4 bps)
        let data = serialize(&u);
        let acc = AccountView { owner: &owner, data: &data };
        let t = terms(BarrierDirection::Down, 7_000_000_000, 6_000);
        let ev = check_touch_single(acc, &t, &p, &rec, 5_010).unwrap();
        assert_eq!(ev.rule, TouchRule::Single);
        assert!(ev.covers(5_000 - 30, 30).is_ok());
        assert!(matches!(ev.covers(5_000 - 29, 30), Err(GuardError::BeforeWindow { .. })));
        // one tick above the print: no touch
        let t2 = terms(BarrierDirection::Down, 6_999_999_999, 6_000);
        assert_eq!(check_touch_single(acc, &t2, &p, &rec, 5_010), Err(GuardError::NotThroughBarrier));
        // after T
        let t3 = terms(BarrierDirection::Down, 7_000_000_000, 4_999);
        assert!(matches!(check_touch_single(acc, &t3, &p, &rec, 5_010), Err(GuardError::AfterWindow { .. })));
        // proof after the deadline
        assert!(matches!(check_touch_single(acc, &t, &p, &rec, 9_601), Err(GuardError::ProofWindowClosed { .. })));
        // future print
        assert!(matches!(check_touch_single(acc, &t, &p, &rec, 4_900), Err(GuardError::FuturePrint { .. })));
        // forged owner, push-oracle owner
        for bad in [[0x42u8; 32], ids::PYTH_PUSH_ORACLE_CORE] {
            let acc = AccountView { owner: &bad, data: &data };
            assert_eq!(check_touch_single(acc, &t, &p, &rec, 5_010), Err(GuardError::WrongOwner));
        }
        // Partial{3}: what rec5EKMG post_update_atomic records under the router quorum
        let partial = serialize(&PriceUpdateV2 { verification_level: VerificationLevel::Partial { num_signatures: 3 }, ..u });
        assert_eq!(
            check_touch_single(AccountView { owner: &owner, data: &partial }, &t, &p, &rec, 5_010),
            Err(GuardError::NotFullyVerified { num_signatures: 3 })
        );
        // wrong feed
        let t_eth = TouchTerms { feed_id: ids::FEED_ETH_USD, ..t };
        assert_eq!(check_touch_single(acc, &t_eth, &p, &rec, 5_010), Err(GuardError::WrongFeed));
        // conf 0.26 % > 0.25 %
        let wide = serialize(&PriceUpdateV2 {
            price_message: PriceFeedMessage { conf: 7_000_000_000 * 26 / 10_000, ..u.price_message },
            ..u
        });
        assert!(matches!(
            check_touch_single(AccountView { owner: &owner, data: &wide }, &t, &p, &rec, 5_010),
            Err(GuardError::ConfTooWide { .. })
        ));
    }

    #[test]
    fn touch_pair_rules() {
        let rec = ids::DEFAULT_PYTH_RECEIVERS;
        let owner = ids::PYTH_RECEIVER_CORE;
        let p = OraclePolicy::PLAN_DEFAULT;
        let px = 7_000_000_000i64;
        let mk = |dt: i64, conf_bps: u64| serialize(&sample(px, (px as u64) * conf_bps / 10_000, 5_000 + dt));
        let t = terms(BarrierDirection::Down, px, 6_000);
        let (a, b) = (mk(0, 150), mk(3, 150));
        let va = AccountView { owner: &owner, data: &a };
        let vb = AccountView { owner: &owner, data: &b };
        assert!(matches!(check_touch_single(va, &t, &p, &rec, 5_020), Err(GuardError::ConfTooWide { .. })));
        let ev = check_touch_pair(va, vb, &t, &p, &rec, 5_020).unwrap();
        assert_eq!((ev.earliest_publish_time, ev.latest_publish_time), (5_000, 5_003));
        assert_eq!(check_touch_pair(va, va, &t, &p, &rec, 5_020), Err(GuardError::PairSamePrint));
        let far = mk(11, 150);
        assert_eq!(
            check_touch_pair(va, AccountView { owner: &owner, data: &far }, &t, &p, &rec, 5_020),
            Err(GuardError::PairTooFar { sep: 11 })
        );
        let wide = mk(2, 250);
        assert!(matches!(
            check_touch_pair(va, AccountView { owner: &owner, data: &wide }, &t, &p, &rec, 5_020),
            Err(GuardError::ConfTooWide { .. })
        ));
    }

    #[test]
    fn fresh_print_bounds() {
        let rec = ids::DEFAULT_PYTH_RECEIVERS;
        let owner = ids::PYTH_RECEIVER_PRO;
        let data = serialize(&sample(7_000_000_000, 1_000_000, 1_000));
        let acc = AccountView { owner: &owner, data: &data };
        assert!(check_fresh_print(acc, &rec, &ids::FEED_SOL_USD, 1_005, 5, 30, 25).is_ok());
        assert!(matches!(
            check_fresh_print(acc, &rec, &ids::FEED_SOL_USD, 1_006, 5, 30, 25),
            Err(GuardError::StalePrint { .. })
        ));
        assert!(matches!(
            check_fresh_print(acc, &rec, &ids::FEED_SOL_USD, 900, 5, 30, 25),
            Err(GuardError::FuturePrint { .. })
        ));
        assert_eq!(check_fresh_print(acc, &rec, &ids::FEED_BTC_USD, 1_001, 5, 30, 25), Err(GuardError::WrongFeed));
    }

    /// P6/O1, O10: only the crossing print of a grid point is accepted, and
    /// it is assigned exactly one grid point.
    #[test]
    fn grid_crossing_binds_one_print_per_grid_point() {
        let m = |prev: i64, pt: i64| PriceFeedMessage { prev_publish_time: prev, ..sample(1, 1, pt).price_message };
        // 1 Hz Pyth Core: the crossing print of 1,020 is the one published at 1,020
        assert_eq!(grid_crossing(&m(1_019, 1_020), 60, 10), Ok(1_020));
        // the next second is not a crossing (prev 1,020 is not < 1,020) ...
        assert_eq!(
            grid_crossing(&m(1_020, 1_021), 60, 10),
            Err(GuardError::NotGridCrossing { prev_publish_time: 1_020, grid_ts: 1_020, publish_time: 1_021 })
        );
        // ... nor any later print of that minute: no choice among fresh prints
        for pt in 1_022..1_080 {
            assert!(grid_crossing(&m(pt - 1, pt), 60, 10).is_err(), "{pt}");
        }
        // a gap in the feed: the first print after the grid point is the crossing one
        assert_eq!(grid_crossing(&m(1_018, 1_023), 60, 10), Ok(1_020));
        assert_eq!(grid_crossing(&m(1_010, 1_035), 60, 10), Err(GuardError::CrossingTooLate { lag: 15, max_lag: 10 }));
        // a print crossing two grid points is assigned the latest
        assert_eq!(grid_crossing(&m(950, 1_022), 60, 10), Ok(1_020));
        // prev == publish never crosses anything
        assert!(grid_crossing(&m(1_020, 1_020), 60, 10).is_err());
        // malformed grids are refused
        assert_eq!(grid_crossing(&m(1_019, 1_020), 0, 0), Err(GuardError::ArithmeticRange));
        assert_eq!(grid_crossing(&m(1_019, 1_020), 60, 60), Err(GuardError::ArithmeticRange));
        // negative times use the same grid (div_euclid)
        assert_eq!(grid_crossing(&m(-61, -60), 60, 10), Ok(-60));
    }

    /// P1-M1: the uncapped parse accepts a wide or non-positive print (the
    /// sampler then skips its grid point), and still refuses every other defect.
    #[test]
    fn uncapped_prints_for_the_sampler() {
        let rec = [ids::PYTH_RECEIVER_PRO];
        let wide = serialize(&sample(10_000_000_000, 500_000_000, 1_000)); // 5 % conf
        let acc = AccountView { owner: &ids::PYTH_RECEIVER_PRO, data: &wide };
        assert!(matches!(check_print(acc, &rec, &ids::FEED_SOL_USD, 1_000, 10, 100), Err(GuardError::ConfTooWide { .. })));
        let u = check_print_uncapped(acc, &rec, &ids::FEED_SOL_USD, 1_000, 10).unwrap();
        assert!(matches!(sample_usable(&u.price_message, 100), Err(GuardError::ConfTooWide { .. })));
        let neg = serialize(&sample(-1, 0, 1_000));
        let acc = AccountView { owner: &ids::PYTH_RECEIVER_PRO, data: &neg };
        let u = check_print_uncapped(acc, &rec, &ids::FEED_SOL_USD, 1_000, 10).unwrap();
        assert_eq!(sample_usable(&u.price_message, 100), Err(GuardError::NonPositivePrice));
        let ok = serialize(&sample(10_000_000_000, 1_000_000, 1_000));
        let acc = AccountView { owner: &ids::PYTH_RECEIVER_PRO, data: &ok };
        assert!(sample_usable(&check_print_uncapped(acc, &rec, &ids::FEED_SOL_USD, 1_000, 10).unwrap().price_message, 100).is_ok());
        // still: owner, feed and future checks
        assert_eq!(check_print_uncapped(acc, &rec, &ids::FEED_BTC_USD, 1_000, 10).unwrap_err(), GuardError::WrongFeed);
        assert!(matches!(check_print_uncapped(acc, &rec, &ids::FEED_SOL_USD, 989, 10), Err(GuardError::FuturePrint { .. })));
        let other = AccountView { owner: &ids::PYTH_PUSH_ORACLE_PRO, data: &ok };
        assert_eq!(check_print_uncapped(other, &rec, &ids::FEED_SOL_USD, 1_000, 10).unwrap_err(), GuardError::WrongOwner);
    }

    #[test]
    fn grid_samples_must_be_fresh_crossings() {
        let rec = ids::DEFAULT_PYTH_RECEIVERS;
        let owner = ids::PYTH_RECEIVER_PRO;
        let fid = ids::FEED_SOL_USD;
        let at = |pt: i64| serialize(&sample(7_000_000_000, 1_000_000, pt));
        let exact = at(1_020);
        let view = AccountView { owner: &owner, data: &exact };
        // cranked 0..=30 s after the grid point: accepted
        for now in [1_020, 1_025, 1_050] {
            assert_eq!(check_grid_sample(view, &rec, &fid, now, 30, 30, 100, 60, 10).unwrap().1, 1_020);
        }
        // more than 30 s after it: stale for the fresh form, still a valid grid print for backfill
        assert!(matches!(check_grid_sample(view, &rec, &fid, 1_051, 30, 30, 100, 60, 10), Err(GuardError::StalePrint { .. })));
        assert_eq!(check_grid_print(view, &rec, &fid, 99_999, 30, 100, 60, 10).unwrap().1, 1_020);
        assert_eq!(check_print(view, &rec, &fid, 99_999, 30, 100).unwrap().price_message.publish_time, 1_020);
        assert_eq!(check_print(view, &rec, &ids::FEED_BTC_USD, 99_999, 30, 100), Err(GuardError::WrongFeed));
        // but never from the future
        assert!(matches!(check_grid_print(view, &rec, &fid, 900, 30, 100, 60, 10), Err(GuardError::FuturePrint { .. })));
        // the next grid point after a sample, on the current grid
        assert_eq!(next_grid_point(1_020, 60), Ok(1_080));
        assert_eq!(next_grid_point(1_079, 60), Ok(1_080));
        assert_eq!(next_grid_point(1_020, 300), Ok(1_200), "after an interval change the grid restarts cleanly");
        assert_eq!(next_grid_point(-60, 60), Ok(0));
        assert_eq!(next_grid_point(1, 0), Err(GuardError::ArithmeticRange));
        // a fresh print that is not the crossing print is refused (the P6 hindsight picker)
        let other = at(1_041);
        assert!(matches!(
            check_grid_sample(AccountView { owner: &owner, data: &other }, &rec, &fid, 1_045, 30, 30, 100, 60, 10),
            Err(GuardError::NotGridCrossing { .. })
        ));
        // wrong feed, wrong owner and wide conf are still refused
        assert_eq!(check_grid_sample(view, &rec, &ids::FEED_BTC_USD, 1_025, 30, 30, 100, 60, 10), Err(GuardError::WrongFeed));
        let wide = serialize(&sample(7_000_000_000, 100_000_000, 1_020));
        assert!(matches!(
            check_grid_sample(AccountView { owner: &owner, data: &wide }, &rec, &fid, 1_025, 30, 30, 100, 60, 10),
            Err(GuardError::ConfTooWide { .. })
        ));
    }

    #[test]
    fn checkpoint_rules_supersede_and_equivocation() {
        let rec = ids::DEFAULT_PYTH_RECEIVERS;
        let owner = ids::PYTH_RECEIVER_CORE;
        let u = sample(7_000_000_000, 1_000_000, 2_000);
        let data = serialize(&u);
        let acc = AccountView { owner: &owner, data: &data };
        let fid = ids::FEED_SOL_USD;
        let cp = check_checkpoint(acc, &fid, 2_000, 100, 10, &rec).unwrap();
        assert_eq!(cp.publish_time, 2_000);
        assert!(matches!(check_checkpoint(acc, &fid, 2_001, 100, 10, &rec), Err(GuardError::CrossingRuleFailed { .. })));
        assert!(matches!(check_checkpoint(acc, &fid, 1_999, 100, 10, &rec), Err(GuardError::CrossingRuleFailed { .. })));
        // prev == publish never fixes anything
        let same = serialize(&PriceUpdateV2 { price_message: PriceFeedMessage { prev_publish_time: 2_000, ..u.price_message }, ..u });
        assert!(check_checkpoint(AccountView { owner: &owner, data: &same }, &fid, 2_000, 100, 10, &rec).is_err());
        assert!(check_checkpoint_at_or_after(AccountView { owner: &owner, data: &same }, &fid, 2_000, 100, 10, &rec).is_err());
        // at-or-after: a print 4 s late is valid and is superseded by the exact one
        let late = serialize(&sample(7_000_000_000, 1_000_000, 2_004));
        let rec_late = check_checkpoint_at_or_after(AccountView { owner: &owner, data: &late }, &fid, 2_000, 100, 10, &rec).unwrap();
        let rec_exact = check_checkpoint_at_or_after(acc, &fid, 2_000, 100, 10, &rec).unwrap();
        assert!(supersedes(&rec_exact, &rec_late));
        assert!(!supersedes(&rec_late, &rec_exact));
        assert!(matches!(
            check_checkpoint_at_or_after(AccountView { owner: &owner, data: &late }, &fid, 1_993, 100, 10, &rec),
            Err(GuardError::CrossingTooLate { lag: 11, max_lag: 10 })
        ));
        // equivocation: same publish_time, different price
        let alt = serialize(&sample(7_000_000_001, 1_000_000, 2_000));
        let cp2 = check_checkpoint(AccountView { owner: &owner, data: &alt }, &fid, 2_000, 100, 10, &rec).unwrap();
        assert!(equivocates(&cp, &cp2));
        assert!(!equivocates(&cp, &cp));
        // a re-post of the same message (only posted_slot differs) is not equivocation
        let repost = Checkpoint { posted_slot: 99, ..cp };
        assert!(!equivocates(&cp, &repost));
    }
}
