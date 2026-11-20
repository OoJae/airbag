//! The claim premium (PLAN.md, "Airbag spec" → "Price"):
//!
//! ```text
//! π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g
//! ```
//!
//! * `X` cover (collateral base units; a claim buys `2X` YES of the rung),
//! * `p̄` the pool cost per escrowed YES, fee excluded (in [`claim_quote`]: the buy's curve
//!   input divided by `2X`, rounded up),
//! * `m ≥ 1` the empirical path multiplier, `λ ≥ 0` the underwriting margin,
//! * `f` the fee allowance per unit of curve input, `e ≥ 0` the event add-on per unit of
//!   cover,
//! * `g` prover gas (base units).
//!
//! [`claim_premium`] evaluates the formula for a given `p̄`. [`claim_quote`] computes
//! `p̄` with the pm-AMM's exact swap math at the current clock (accrual replayed,
//! never stale stored reserves) by sizing the smallest `UsdcToYes` input that yields
//! `2X` YES, then applies the formula.
//!
//! Rounding is against the buyer: the total is rounded **up** to a base unit, `p̄` and
//! the exact fee rate are rounded up. The itemised components are rounded to nearest and
//! are for display; they can differ from the total by a few base units.
//!
//! Fee: the program's fee is `floor(A·2 %)` of the gross input `A`, which is at most
//! `f/(1−f) = 1/49 ≈ 2.0408 %` of the curve input `A − fee`, not 2 %.
//! [`PremiumParams::new`] therefore uses [`PremiumParams::fee_rate_on_net`] (1/49, rounded
//! up). With it, and `m ≥ 1`, `λ, e, g ≥ 0` (all enforced), a [`claim_quote`] premium
//! always covers the whole swap: [`ClaimQuote::reserve_contribution`] `≥ 0`
//! (`X·2p̄ ≥ swap_in` and `swap_in/49 ≥ floor(amount_in/50) = fee_in`). With the nominal
//! 2 % ([`PremiumParams::pm_amm_fee`]) the fee term under-collects by
//! `f²/(1−f) ≈ 0.04 %` of the pool cost, and the reserve contribution can go negative.

use crate::error::MathError;
use crate::fx::{fx, Fx};
use crate::pm_amm::quote::{self, QuoteError};
use crate::pm_amm::{Direction, Guards, MarketState, SWAP_FEE_BPS};
use fixed::types::I80F48;

/// Parameters of the premium formula.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PremiumParams {
    /// `m ≥ 1`: touch frequency ÷ (2 × close-below frequency), from the timelocked table.
    pub path_multiplier: I80F48,
    /// `λ ≥ 0`: published underwriting margin.
    pub margin: I80F48,
    /// `f`: fee allowance per unit of curve input. [`PremiumParams::new`] sets the exact
    /// `1/49` ([`PremiumParams::fee_rate_on_net`]); the program's nominal rate is 2 %.
    pub fee_rate: I80F48,
    /// `e ≥ 0`: event add-on, per unit of cover.
    pub event_addon: I80F48,
    /// `g`: prover gas, in collateral base units.
    pub gas: u64,
}

impl PremiumParams {
    /// The pm-AMM's fee rate, 200 bps (`swap.rs` `SWAP_FEE_BPS`).
    pub fn pm_amm_fee() -> I80F48 {
        I80F48::from_num(SWAP_FEE_BPS) / I80F48::from_num(10_000)
    }

    /// The largest fee per unit of curve input, `f/(1−f)` with `f = 2 %`, i.e. exactly
    /// `200/9800 = 1/49` (≈ 2.0408 %), rounded **up** to the next I80F48 value. The program
    /// charges `floor(A·2 %)` on the gross input `A`, which never exceeds `(A − fee)/49`.
    pub fn fee_rate_on_net() -> I80F48 {
        let den = 10_000 - SWAP_FEE_BPS as i128;
        I80F48::from_bits(((SWAP_FEE_BPS as i128) * (1i128 << 48) + den - 1) / den)
    }

    /// Parameters with the exact fee rate [`PremiumParams::fee_rate_on_net`] (1/49, rounded
    /// up), so a [`claim_quote`] premium covers the pm-AMM fee in full. To evaluate the
    /// PLAN.md formula with the nominal `f = 2 %` (which under-collects), build the struct
    /// literally with [`PremiumParams::pm_amm_fee`].
    pub fn new(path_multiplier: I80F48, margin: I80F48, event_addon: I80F48, gas: u64) -> PremiumParams {
        PremiumParams { path_multiplier, margin, fee_rate: Self::fee_rate_on_net(), event_addon, gas }
    }

    fn validate(&self) -> Result<(), MathError> {
        let ok = self.path_multiplier >= I80F48::ONE
            && self.path_multiplier <= I80F48::from_num(1000)
            && self.margin >= I80F48::ZERO
            && self.margin <= I80F48::from_num(100)
            && self.fee_rate >= I80F48::ZERO
            && self.fee_rate < I80F48::ONE
            && self.event_addon >= I80F48::ZERO
            && self.event_addon <= I80F48::ONE;
        if ok {
            Ok(())
        } else {
            Err(MathError::InvalidInput)
        }
    }
}

/// The premium and its components, in collateral base units.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PremiumBreakdown {
    /// `X·2p̄`: what the 2X YES cost on the curve (fee excluded).
    pub pool_cost: u64,
    /// `X·2p̄·(m−1)`: the path-multiplier loading.
    pub path_loading: u64,
    /// `X·2p̄·m·λ`: the underwriting margin.
    pub margin: u64,
    /// `X·2p̄·f`: the fee allowance.
    pub fee: u64,
    /// `X·e`: the event add-on.
    pub event: u64,
    /// `g`: prover gas.
    pub gas: u64,
    /// `ceil(X·[2p̄·m·(1+λ) + 2p̄·f + e]) + g`.
    pub total: u64,
}

fn to_u64_round(x: Fx) -> Result<u64, MathError> {
    let r = x.checked_round().ok_or(MathError::Overflow)?;
    if r < Fx::ZERO {
        return Err(MathError::Overflow);
    }
    r.checked_to_num::<u64>().ok_or(MathError::Overflow)
}

fn to_u64_ceil(x: Fx) -> Result<u64, MathError> {
    let r = x.checked_ceil().ok_or(MathError::Overflow)?;
    if r < Fx::ZERO {
        return Err(MathError::Overflow);
    }
    r.checked_to_num::<u64>().ok_or(MathError::Overflow)
}

/// π for cover `X` (base units) and average fill `p̄ ∈ (0, 1]`.
///
/// Errors: [`MathError::InvalidInput`] for `p̄ ∉ (0, 1]`, `m ∉ [1, 1000]`,
/// `λ ∉ [0, 100]`, `f ∉ [0, 1)` or `e ∉ [0, 1]`; [`MathError::Overflow`] if the
/// premium does not fit a u64.
///
/// `p̄` is the buyer's own fill. On-chain, use [`claim_premium_floored`] with the oracle
/// anchor as the floor: with this function a buyer can shrink the loading by trading the
/// pool down (fee-free) before the buy and back up after it (REVIEW.md, F7).
pub fn claim_premium(cover: u64, p_bar: I80F48, params: &PremiumParams) -> Result<PremiumBreakdown, MathError> {
    premium_inner(cover, p_bar, I80F48::ZERO, params)
}

/// [`claim_premium`] with the loading priced on `p_eff = max(p̄, p_floor)`:
///
/// ```text
/// π = X·[2·p_eff·m·(1+λ) + 2p̄·f + e] + g
/// ```
///
/// Why: `p̄` is the buyer's own fill, and the buyer controls it. A fee-free `YesToNo`
/// placed before the buy pushes the pool down inside the stale-pool z-band, the buy then
/// fills cheaply, and a fee-free `NoToYes` after it restores the pool. The pool ends
/// where an honest buy leaves it (path-independent curve), the buyer pays the missing
/// curve cost in YES/NO pairs instead of USDC, and every loading term priced on `p̄`
/// (`m`, `λ`) shrinks. On the bit-exact replica, a 0.1 z move cuts the reserve's loading
/// by 10–24 % at 1–35 % rungs (REVIEW.md, F7; `tests/review2.rs`).
///
/// Pass the oracle anchor (the buy gate's D*) as `p_floor`: the loading then never falls
/// below `X·2·D*·m·(1+λ)`, whatever the pool does. The pool term (`pool_cost`) and the fee
/// term stay on the real fill, so `total ≥ amount_in` still holds ([`claim_quote_floored`]).
/// With `p_floor ≤ p̄` (e.g. 0) this is [`claim_premium`], bit for bit.
///
/// Breakdown: `pool_cost = X·2p̄`, `path_loading = X·2·p_eff·m − pool_cost` (it includes
/// the floor's top-up), `margin = X·2·p_eff·m·λ`, `fee = X·2p̄·f`.
///
/// Errors: as [`claim_premium`], and [`MathError::InvalidInput`] for `p_floor ∉ [0, 1]`.
pub fn claim_premium_floored(
    cover: u64,
    p_bar: I80F48,
    p_floor: I80F48,
    params: &PremiumParams,
) -> Result<PremiumBreakdown, MathError> {
    premium_inner(cover, p_bar, p_floor, params)
}

fn premium_inner(cover: u64, p_bar: I80F48, p_floor: I80F48, params: &PremiumParams) -> Result<PremiumBreakdown, MathError> {
    params.validate()?;
    if p_bar <= I80F48::ZERO || p_bar > I80F48::ONE {
        return Err(MathError::InvalidInput);
    }
    if p_floor < I80F48::ZERO || p_floor > I80F48::ONE {
        return Err(MathError::InvalidInput);
    }
    let ov = MathError::Overflow;
    let x = Fx::checked_from_num(cover).ok_or(ov)?;
    let two_p = fx(p_bar) * Fx::from_num(2);
    let pool = x.checked_mul(two_p).ok_or(ov)?; // exact: X is an integer
    // the loading base: the real fill, or the floor when the fill is below it
    let base = if p_floor > p_bar {
        x.checked_mul(fx(p_floor) * Fx::from_num(2)).ok_or(ov)?
    } else {
        pool
    };
    let pool_m = base.checked_mul(fx(params.path_multiplier)).ok_or(ov)?;
    let path = pool_m - pool;
    let margin = pool_m.checked_mul(fx(params.margin)).ok_or(ov)?;
    let fee = pool.checked_mul(fx(params.fee_rate)).ok_or(ov)?;
    let event = x.checked_mul(fx(params.event_addon)).ok_or(ov)?;
    let exact = pool_m
        .checked_add(margin)
        .and_then(|t| t.checked_add(fee))
        .and_then(|t| t.checked_add(event))
        .ok_or(ov)?;
    let total = to_u64_ceil(exact)?.checked_add(params.gas).ok_or(ov)?;
    Ok(PremiumBreakdown {
        pool_cost: to_u64_round(pool)?,
        path_loading: to_u64_round(path)?,
        margin: to_u64_round(margin)?,
        fee: to_u64_round(fee)?,
        event: to_u64_round(event)?,
        gas: params.gas,
        total,
    })
}

/// A priced claim on a rung, from the exact pm-AMM state at `now`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClaimQuote {
    /// Cover `X` (base units).
    pub cover: u64,
    /// YES the claim escrows: `2X`.
    pub tokens: u64,
    /// `UsdcToYes` input to send (fee included); pass `min_output = tokens`.
    pub amount_in: u64,
    /// The pm-AMM fee on that input (`fee_of(amount_in)`).
    pub fee_in: u64,
    /// Curve input (`amount_in − fee_in`).
    pub swap_in: u64,
    /// YES the swap mints (≥ `tokens`; the surplus is dust that stays with the buyer).
    pub tokens_out: u64,
    /// `p̄ = swap_in / tokens` (`tokens = 2X`), rounded up at 2⁻⁴⁸: the curve cost per
    /// escrowed YES, so that `X·2p̄ ≥ swap_in`. The buyer pays for the whole swap,
    /// including the dust above `2X` that they keep. (The average fill of the swap itself,
    /// `swap_in / tokens_out`, is at most this.)
    pub p_bar: I80F48,
    /// LUT spot price before the buy.
    pub price_before: I80F48,
    /// LUT spot price after the buy.
    pub price_after: I80F48,
    /// The premium.
    pub premium: PremiumBreakdown,
    /// `premium.total − amount_in`: what the buyer's premium leaves for the reserve after
    /// paying for the swap. Never negative when `params.fee_rate ≥ 1/49` (the default of
    /// [`PremiumParams::new`]); with the nominal 2 % it can be.
    pub reserve_contribution: i128,
}

/// Why [`claim_quote`] failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimQuoteError {
    /// Sizing the buy failed (see [`QuoteError`]).
    Quote(QuoteError),
    /// The premium formula rejected its inputs.
    Math(MathError),
}

impl From<QuoteError> for ClaimQuoteError {
    fn from(e: QuoteError) -> Self {
        ClaimQuoteError::Quote(e)
    }
}
impl From<MathError> for ClaimQuoteError {
    fn from(e: MathError) -> Self {
        ClaimQuoteError::Math(e)
    }
}

/// Price a claim of cover `X` on a rung at `now`: size the exact `UsdcToYes` buy of
/// `2X` YES on the pm-AMM replica (accrual replayed to `now`), take `p̄ = ⌈swap_in/2X⌉`
/// from it and apply [`claim_premium`]. `guards` (YES/NO supplies and vault) make the
/// quote fail exactly where the program's solvency guard would; `max_in` caps the input.
///
/// Fails with `Math(InvalidInput)` when `p̄ > 1`, which only happens for claims of a few
/// hundred base units on some pools (REVIEW.md P5; pm-AMM depth bound, reported
/// privately; see the seed cap).
pub fn claim_quote(
    market: &MarketState,
    now: i64,
    cover: u64,
    params: &PremiumParams,
    guards: Option<&Guards>,
    max_in: u64,
) -> Result<ClaimQuote, ClaimQuoteError> {
    quote_inner(market, now, cover, params, I80F48::ZERO, guards, max_in)
}

/// [`claim_quote`] with the loading floored at `p_floor` ([`claim_premium_floored`]):
/// the off-chain twin of an on-chain premium that floors `p̄` at the oracle anchor.
/// `reserve_contribution ≥ 0` holds as for [`claim_quote`] (the floor only raises the
/// loading). With `p_floor = 0` it is [`claim_quote`].
pub fn claim_quote_floored(
    market: &MarketState,
    now: i64,
    cover: u64,
    params: &PremiumParams,
    p_floor: I80F48,
    guards: Option<&Guards>,
    max_in: u64,
) -> Result<ClaimQuote, ClaimQuoteError> {
    quote_inner(market, now, cover, params, p_floor, guards, max_in)
}

fn quote_inner(
    market: &MarketState,
    now: i64,
    cover: u64,
    params: &PremiumParams,
    p_floor: I80F48,
    guards: Option<&Guards>,
    max_in: u64,
) -> Result<ClaimQuote, ClaimQuoteError> {
    let tokens = cover.checked_mul(2).ok_or(MathError::Overflow)?;
    let q = quote::quote_exact_out(market, now, Direction::UsdcToYes, tokens, guards, max_in)?;
    // p̄ = ⌈swap_in · 2^48 / 2X⌉ / 2^48 (exact integer ceiling): X·2p̄ ≥ swap_in, so the pool
    // term charges the whole curve input, dust included. (swap_in < 2^64, so the shifted
    // numerator fits u128; tokens ≥ 2.)
    let den = tokens as u128;
    let p_bits = ((q.swap.swap_in as u128) << 48).div_ceil(den);
    let p_bar = I80F48::from_bits(p_bits as i128);
    let premium = premium_inner(cover, p_bar, p_floor, params)?;
    Ok(ClaimQuote {
        cover,
        tokens,
        amount_in: q.amount_in,
        fee_in: q.swap.fee_in,
        swap_in: q.swap.swap_in,
        tokens_out: q.swap.output,
        p_bar,
        price_before: q.price_before,
        price_after: q.swap.price_new,
        premium,
        reserve_contribution: premium.total as i128 - q.amount_in as i128,
    })
}
