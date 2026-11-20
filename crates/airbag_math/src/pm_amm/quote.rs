//! Fresh quotes on top of the bit-exact replica.
//!
//! Stored reserves are as of `last_accrual_ts`. Every quote here first replays the
//! program's accrual to `now` on a copy (exactly what the next instruction at `now`
//! will do), so it never prices off stale reserves. Off-chain (keepers, app, indexer)
//! this is exact; on-chain it costs what the program pays (321–563K CU for a pending
//! accrual, `spikes/pm-amm/INTERFACE.md` §10) — use [`crate::pool`]'s cheap rescale for
//! on-chain bands instead.

// `!(a > b)` mirrors the upstream `require!(a > b, …)` checks one for one.
#![allow(clippy::nonminimal_bool)]

use super::ix::{self, Guards, SwapOut};
use super::state::{Direction, MarketState};
use super::{lut, PmAmmError};
use crate::fx::{fx, raw, Fx};
use fixed::types::I80F48;

/// Why a quote search failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuoteError {
    /// The program would reject the trade for a reason that does not depend on size
    /// (expired, resolved, empty pool, …).
    PmAmm(PmAmmError),
    /// No input up to the limit produces the target (pool too shallow, or the
    /// solvency guard fails first).
    Unreachable,
    /// The target was zero.
    ZeroTarget,
}

impl From<PmAmmError> for QuoteError {
    fn from(e: PmAmmError) -> Self {
        QuoteError::PmAmm(e)
    }
}

/// The market as any instruction at `now` sees it: the stored state accrued to `now`.
pub fn fresh(market: &MarketState, now: i64) -> Result<MarketState, PmAmmError> {
    let mut m = market.clone();
    ix::accrue(&mut m, now)?;
    Ok(m)
}

/// Exact-in quote: the program's `swap` at `now`, on a copy (the input is untouched).
pub fn quote_swap(
    market: &MarketState,
    now: i64,
    dir: Direction,
    amount_in: u64,
    guards: Option<&Guards>,
) -> Result<SwapOut, PmAmmError> {
    let mut m = market.clone();
    ix::swap(&mut m, now, dir, amount_in, 0, guards)
}

/// LUT spot price at `now` (`Φ_lut((y − x)/L_eff)` on the fresh state): the price
/// `swap.rs` would report for a zero-size trade. Fails with the error a swap at `now`
/// would raise first (`swap.rs` order: resolved, empty pool, accrual, expiry).
pub fn spot_price_lut(market: &MarketState, now: i64) -> Result<I80F48, PmAmmError> {
    if market.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if market.l_zero == 0 {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let m = fresh(market, now)?;
    if !(m.end_ts - now > 0) {
        return Err(PmAmmError::MarketExpired);
    }
    let l_eff = m.l_effective(now)?;
    Ok(raw(lut::cdf_lut((m.reserve_no_fixed() - m.reserve_yes_fixed()) / l_eff)))
}

/// Result of [`quote_exact_out`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExactOutQuote {
    /// Smallest `amount_in` whose `user_receives` reaches the target.
    pub amount_in: u64,
    /// The swap at that input.
    pub swap: SwapOut,
    /// Average fill, input per output unit, fee excluded: `swap_in / output`.
    /// For a USDC→YES buy this is p̄, the average pool price paid per YES.
    pub avg_fill: I80F48,
    /// LUT spot price at `now` before the trade.
    pub price_before: I80F48,
}

enum Probe {
    Enough(SwapOut),
    Short,
    TooBig,
}

fn probe(m: &MarketState, now: i64, dir: Direction, a: u64, want: u64, g: Option<&Guards>) -> Result<Probe, QuoteError> {
    match quote_swap(m, now, dir, a, g) {
        Ok(s) if s.user_receives >= want => Ok(Probe::Enough(s)),
        Ok(_) => Ok(Probe::Short),
        Err(PmAmmError::InsufficientOutput) | Err(PmAmmError::InvalidBudget) => Ok(Probe::Short),
        Err(PmAmmError::InsufficientVault) | Err(PmAmmError::MathOverflow) => Ok(Probe::TooBig),
        Err(e) => Err(QuoteError::PmAmm(e)),
    }
}

/// Smallest `amount_in` such that the user receives at least `want` (tokens for
/// USDC-in and YES↔NO, net USDC for USDC-out). The pm-AMM is exact-in only, so this is
/// how a client sizes "buy exactly N YES": pass the returned `amount_in` and
/// `min_output = want`.
///
/// Searched by doubling then bisection over the exact replica (≈ 2·log2(amount)
/// swap evaluations). The output is monotone in the input up to the solver's
/// sub-base-unit noise, so the result is minimal up to that noise and always
/// satisfies the target. `max_in` caps the search (e.g. the buyer's balance).
pub fn quote_exact_out(
    market: &MarketState,
    now: i64,
    dir: Direction,
    want: u64,
    guards: Option<&Guards>,
    max_in: u64,
) -> Result<ExactOutQuote, QuoteError> {
    if want == 0 {
        return Err(QuoteError::ZeroTarget);
    }
    let price_before = spot_price_lut(market, now)?;
    let mut lo: u64 = 0; // amounts <= lo are known short
    let mut hi: u64 = 1;
    let mut best = loop {
        if hi > max_in {
            return Err(QuoteError::Unreachable);
        }
        match probe(market, now, dir, hi, want, guards)? {
            Probe::Enough(s) => break s,
            Probe::Short => {
                lo = hi;
                if hi == max_in {
                    return Err(QuoteError::Unreachable);
                }
                hi = hi.saturating_mul(2).min(max_in);
            }
            Probe::TooBig => return Err(QuoteError::Unreachable),
        }
    };
    while hi - lo > 1 {
        let mid = lo + (hi - lo) / 2;
        match probe(market, now, dir, mid, want, guards)? {
            Probe::Enough(s) => {
                hi = mid;
                best = s;
            }
            Probe::Short | Probe::TooBig => lo = mid,
        }
    }
    let avg_fill = raw(Fx::from_num(best.swap_in) / Fx::from_num(best.output));
    Ok(ExactOutQuote { amount_in: hi, swap: best, avg_fill, price_before })
}

/// Result of [`reanchor_exact`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReanchorExact {
    /// `NoToYes` raises the YES price, `YesToNo` lowers it; `None` when already there.
    pub direction: Option<Direction>,
    /// Largest input that does not move the LUT price past the target (0 = no trade).
    pub amount_in: u64,
    /// The swap at that input (`None` when `amount_in == 0`).
    pub swap: Option<SwapOut>,
    /// LUT price before.
    pub price_before: I80F48,
    /// LUT price after (equals `price_before` when there is no trade).
    pub price_after: I80F48,
}

/// The fee-free YES↔NO trade that moves the pool's LUT price as close as possible to
/// `target` without crossing it (the vault's re-anchor), sized on the exact replica.
/// `max_in` is the inventory available for the trade (NO for up-moves, YES for
/// down-moves).
pub fn reanchor_exact(
    market: &MarketState,
    now: i64,
    target: I80F48,
    guards: Option<&Guards>,
    max_in: u64,
) -> Result<ReanchorExact, QuoteError> {
    let p0 = spot_price_lut(market, now)?;
    if target == p0 || max_in == 0 {
        return Ok(ReanchorExact { direction: None, amount_in: 0, swap: None, price_before: p0, price_after: p0 });
    }
    let up = target > p0;
    let dir = if up { Direction::NoToYes } else { Direction::YesToNo };
    let t = fx(target);
    // Some(swap) when the trade at `a` does not cross the target; None when it does.
    let within = |a: u64| -> Result<Option<Option<SwapOut>>, QuoteError> {
        match quote_swap(market, now, dir, a, guards) {
            Ok(s) => {
                let p = fx(s.price_new);
                let ok = if up { p <= t } else { p >= t };
                Ok(if ok { Some(Some(s)) } else { None })
            }
            Err(PmAmmError::InsufficientOutput) => Ok(Some(None)),
            Err(PmAmmError::InsufficientVault) | Err(PmAmmError::MathOverflow) => Ok(None),
            Err(e) => Err(QuoteError::PmAmm(e)),
        }
    };
    // Invariant: the trade at `lo` does not cross (lo = 0 is "no trade").
    let mut lo: u64 = 0;
    let mut lo_swap: Option<SwapOut> = None;
    let mut step: u64 = 1;
    let mut hi = loop {
        let a = step.min(max_in);
        match within(a)? {
            Some(s) => {
                lo = a;
                lo_swap = s;
                if a == max_in {
                    break a; // the whole inventory fits without crossing
                }
                step = step.saturating_mul(2);
            }
            None => break a, // crosses at `a`: the answer is in [lo, a)
        }
    };
    // `hi − lo`, not `hi > lo + 1`: with `max_in = u64::MAX` and a target the pool never
    // crosses (e.g. 0 or 1), the doubling ends with `lo = hi = u64::MAX`, and `lo + 1`
    // overflowed (a panic in debug builds, an endless loop in release builds).
    while hi - lo > 1 {
        let mid = lo + (hi - lo) / 2;
        match within(mid)? {
            Some(s) => {
                lo = mid;
                lo_swap = s;
            }
            None => hi = mid,
        }
    }
    let price_after = lo_swap.map(|s| s.price_new).unwrap_or(p0);
    Ok(ReanchorExact {
        direction: if lo_swap.is_some() { Some(dir) } else { None },
        amount_in: if lo_swap.is_some() { lo } else { 0 },
        swap: lo_swap,
        price_before: p0,
        price_after,
    })
}
