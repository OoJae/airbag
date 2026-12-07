//! Pricing gates used on-chain, built on `airbag_math` (crates/airbag_math/README.md).
//!
//! Compute budget (CU proxy fitted on the deployed pm-AMM, README "CU notes"):
//! the LUT D* (`digital_below_lut`) is about 37K, one `norm_inv_cdf` about 24K,
//! the pool's own Gaussian score `(y − x)/L` a few K. The exact accrual replay
//! (321–563K) and exact quotes (~9M) are never run on-chain: the pm-AMM itself
//! enforces `min_output`, and the program derives the average fill from balance
//! deltas.
//!
//! Conventions (pinned in the rungs `Tables`, README "Findings" 7): σ is
//! annualised with a 365-day year; bands are in z-space (`|Δz| <= max_dz`),
//! which costs the same fraction of pool value to breach on every rung
//! (`C ≈ V·Δz²/2`, README finding 1).

use crate::error::{GuardError, GuardResult};
use crate::BarrierDirection;
use airbag_math::pm_amm::{self, MarketState};
use airbag_math::premium::{self, PremiumBreakdown, PremiumParams};
use airbag_math::{normal, pool, pricing as mp, vol, I80F48};

const E4: i64 = 10_000;

fn pow10_fixed(e: u32) -> GuardResult<I80F48> {
    let mut v = I80F48::ONE;
    for _ in 0..e {
        v = v.checked_mul(I80F48::from_num(10)).ok_or(GuardError::MathOverflow)?;
    }
    Ok(v)
}

/// `price·10^exponent` as I80F48 (USD). Price must be positive.
pub fn price_to_fixed(price: i64, exponent: i32) -> GuardResult<I80F48> {
    if price <= 0 {
        return Err(GuardError::NonPositivePrice);
    }
    if !(-18..=18).contains(&exponent) {
        return Err(GuardError::ArithmeticRange);
    }
    let p = I80F48::checked_from_num(price).ok_or(GuardError::MathOverflow)?;
    if exponent >= 0 {
        p.checked_mul(pow10_fixed(exponent as u32)?).ok_or(GuardError::MathOverflow)
    } else {
        p.checked_div(pow10_fixed((-exponent) as u32)?).ok_or(GuardError::MathOverflow)
    }
}

/// A barrier in 1e-8 USD as I80F48 USD.
pub fn barrier_to_fixed(barrier_e8: i64) -> GuardResult<I80F48> {
    price_to_fixed(barrier_e8, -8)
}

/// A ratio given in units of 1e-4 (m, s tables) or bps (λ, e).
pub fn e4_to_fixed(v: u64) -> GuardResult<I80F48> {
    I80F48::checked_from_num(v)
        .and_then(|x| x.checked_div(I80F48::from_num(E4)))
        .ok_or(GuardError::MathOverflow)
}

/// `p · 10_000`, floored (for logging and event fields).
pub fn to_bps(p: I80F48) -> u64 {
    p.checked_mul(I80F48::from_num(E4))
        .and_then(|x| x.checked_floor())
        .and_then(|x| x.checked_to_num::<u64>())
        .unwrap_or(0)
}

/// `σ_eff = √var · s` from the EWMA variance (I80F48 bits) and a smile entry (1e-4 units).
pub fn sigma_eff(var_bits: u128, smile_e4: u16) -> GuardResult<I80F48> {
    let var = I80F48::from_bits(var_bits as i128);
    Ok(vol::sigma_eff(var, e4_to_fixed(smile_e4 as u64)?)?)
}

/// D* for the rung: `P(S_T <= B)` (Down) or `P(S_T >= H)` (Up), with the
/// pm-AMM's LUT Φ (error <= 2e-11 for |d| < 6; README).
pub fn dstar(direction: BarrierDirection, spot: I80F48, barrier: I80F48, sigma_eff: I80F48, tau_secs: i64) -> GuardResult<I80F48> {
    Ok(match direction {
        BarrierDirection::Down => mp::digital_below_lut(spot, barrier, sigma_eff, tau_secs)?,
        BarrierDirection::Up => mp::digital_above_lut(spot, barrier, sigma_eff, tau_secs)?,
    })
}

pub use airbag_math::pricing::{DigitalParts, TableKeys};

/// The format-v2 table keys of a rung (docs/TABLES.md "Format v2", V2.4) and the digital
/// parts they share with D*: `ln(S/B)` and `√(τ/year)` are computed once here, then
/// [`dstar_parts`] prices D* from the same parts (bit-identical to [`dstar`]).
///
/// σ̂ is the EWMA sigma before the smile, `√var` (= [`sigma_eff`] with s = 1).
pub fn table_keys(
    spot: I80F48,
    barrier: I80F48,
    var_bits: u128,
    tau_secs: i64,
    k_margin_lp_bps: u16,
) -> GuardResult<(DigitalParts, TableKeys, I80F48)> {
    let parts = mp::digital_parts(spot, barrier, tau_secs)?;
    let sigma_hat = vol::sigma_eff(I80F48::from_bits(var_bits as i128), I80F48::ONE)?;
    let keys = parts.table_keys(sigma_hat, k_margin_lp_bps)?;
    Ok((parts, keys, sigma_hat))
}

/// docs/TABLES.md V2.15: refuse an **up** rung whose bracket smile `s_max_e4` puts it where a
/// larger smile lowers D* (`v̂·s_max² ≥ k_lo`, safety factor 2); down rungs never refuse.
pub fn up_smile_refused(direction: BarrierDirection, parts: &DigitalParts, sigma_hat: I80F48, s_max_e4: u16, k_lo_e4: u64) -> GuardResult<bool> {
    match direction {
        BarrierDirection::Down => Ok(false),
        BarrierDirection::Up => Ok(parts.up_smile_refused(sigma_hat, s_max_e4, k_lo_e4)?),
    }
}

/// [`dstar`] from the parts of [`table_keys`] (the same bits as `dstar` on the same
/// spot, barrier and τ).
pub fn dstar_parts(direction: BarrierDirection, parts: &DigitalParts, sigma_eff: I80F48) -> GuardResult<I80F48> {
    Ok(match direction {
        BarrierDirection::Down => parts.below_lut(sigma_eff)?,
        BarrierDirection::Up => parts.above_lut(sigma_eff)?,
    })
}

/// Sales only while `min_bps <= D* <= max_bps` (PLAN.md: 1 %–35 %).
pub fn check_sales_band(dstar: I80F48, min_bps: u64, max_bps: u64) -> GuardResult<()> {
    let scaled = dstar.checked_mul(I80F48::from_num(E4)).ok_or(GuardError::MathOverflow)?;
    let lo = I80F48::checked_from_num(min_bps).ok_or(GuardError::MathOverflow)?;
    let hi = I80F48::checked_from_num(max_bps).ok_or(GuardError::MathOverflow)?;
    if scaled < lo || scaled > hi {
        return Err(GuardError::DStarOutOfBand { dstar_bps: to_bps(dstar), min_bps, max_bps });
    }
    Ok(())
}

/// The premium entry of a buy (docs/TABLES.md V2.5, V2.15, V2.19 S1, V2.20): the path
/// multiplier and the loading floor `buy_cost` prices with, `π = X·[2·max(p̄, D*)·m·(1+λ) + …]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PremiumEntry {
    /// The premium's path multiplier `M`: the frozen class's m; with an alternative entry the
    /// larger m of the two (V2.20).
    pub path_mult_e4: u16,
    /// The smile of the entry whose floor loading `m·D*` is the larger (a tie keeps the frozen
    /// class). Display only: the loading's floor is `dstar`.
    pub smile_e4: u16,
    /// The loading's floor `D*_eff`: the frozen class's D*; with an alternative entry
    /// `⌈F / M⌉`, `F` the larger floor loading `m·D*` of the two (V2.20), so that
    /// `M·max(p̄, D*_eff) = max(p̄·M, F)`, the dearer of the two entries' full loadings.
    pub dstar: I80F48,
    /// V2.20: the alternative (to-Monday) entry set `M` (its m is strictly larger) and set `F`
    /// (its floor loading is strictly larger). Both false without an alternative.
    pub alt_m: bool,
    pub alt_floor: bool,
    /// V2.15 refusal, at the larger smile of the entries considered.
    pub refused: bool,
    /// D* of the frozen class's entry and of the alternative entry, if any: the sales band
    /// must hold for each ([`check_sales_band_entry`]).
    pub dstar_frozen: I80F48,
    pub dstar_alt: Option<I80F48>,
}

/// The premium entry from the frozen class's `(m, s)` and, for a Monday-00:00 rung of class
/// OTHER in its last 8 d (`airbag_rungs::logic::premium_alt_class`), the to-Monday `(m, s)`.
///
/// Without the alternative this is exactly the V2.5 path: refusal at s, D*(s), the frozen m.
/// With it (V2.20, which replaces V2.19 S1's "dearer by floor loading" choice of one entry):
/// `M = max(m_f, m_a)`, `F = max(D*_f·m_f, D*_a·m_a)` and the floor `D*_eff = ⌈F / M⌉`
/// (at most 1), so the loading `M·max(p̄, D*_eff) = max(p̄·M, F)` is the larger of the two
/// entries' own loadings `max(p̄, D*_c)·m_c` at any fill p̄. The products are exact integers
/// in the premium's own fixed point (the D* bits times the I80F48 bits of `m = m_e4/10⁴` as
/// `premium_params` builds it), and the division rounds up, so the charged premium is never
/// below either entry's premium, bit for bit. The up refusal takes the larger s (it refuses
/// if either entry would).
pub fn premium_entry(
    direction: BarrierDirection,
    parts: &DigitalParts,
    var_bits: u128,
    sigma_hat: I80F48,
    k_lo_e4: u64,
    frozen: (u16, u16),
    alt: Option<(u16, u16)>,
) -> GuardResult<PremiumEntry> {
    let s_ref = alt.map_or(frozen.1, |a| a.1.max(frozen.1));
    let refused = up_smile_refused(direction, parts, sigma_hat, s_ref, k_lo_e4)?;
    let d_f = dstar_parts(direction, parts, sigma_eff(var_bits, frozen.1)?)?;
    let mut e = PremiumEntry {
        path_mult_e4: frozen.0,
        smile_e4: frozen.1,
        dstar: d_f,
        alt_m: false,
        alt_floor: false,
        refused,
        dstar_frozen: d_f,
        dstar_alt: None,
    };
    if let Some((m_a, s_a)) = alt {
        let d_a = dstar_parts(direction, parts, sigma_eff(var_bits, s_a)?)?;
        e.dstar_alt = Some(d_a);
        let (m, dstar, alt_m, alt_floor) = dearer_entry((frozen.0, d_f), (m_a, d_a))?;
        (e.path_mult_e4, e.dstar, e.alt_m, e.alt_floor) = (m, dstar, alt_m, alt_floor);
        if alt_floor {
            e.smile_e4 = s_a;
        }
    }
    Ok(e)
}

/// V2.20: `(M, D*_eff, alt set M, alt set F)` from the frozen and the alternative `(m_e4, D*)`.
/// `D*_eff = ⌈F / M⌉` in I80F48 bits (`F` in 2⁻⁹⁶ units, `M` in 2⁻⁴⁸), clamped to 1.
pub fn dearer_entry(frozen: (u16, I80F48), alt: (u16, I80F48)) -> GuardResult<(u16, I80F48, bool, bool)> {
    let (f_f, f_a) = (floor_loading_bits(frozen.0, frozen.1)?, floor_loading_bits(alt.0, alt.1)?);
    let m = frozen.0.max(alt.0);
    let mb = path_mult_bits(m);
    let f = f_f.max(f_a);
    if mb <= 0 || f < 0 {
        return Err(GuardError::Math);
    }
    // ⌈f / mb⌉ for f ≥ 0, mb > 0 (f < 2^100, so f + mb − 1 cannot overflow)
    let d = (f + mb - 1) / mb;
    Ok((m, I80F48::from_bits(d.min(I80F48::ONE.to_bits())), alt.0 > frozen.0, f_a > f_f))
}

/// The I80F48 bits of `m = m_e4 / 10⁴` exactly as [`premium_params`] builds it
/// ([`e4_to_fixed`], truncated): `⌊m_e4 · 2⁴⁸ / 10⁴⌋`.
pub fn path_mult_bits(m_e4: u16) -> i128 {
    ((m_e4 as i128) << 48) / E4 as i128
}

/// The floor loading `m · D*` in 2⁻⁹⁶ units: the D* bits times [`path_mult_bits`] (exact:
/// D* ≤ 1 is at most 2⁴⁸ bits, m < 6.6 at most 2⁵¹).
fn floor_loading_bits(m_e4: u16, dstar: I80F48) -> GuardResult<i128> {
    dstar.to_bits().checked_mul(path_mult_bits(m_e4)).ok_or(GuardError::MathOverflow)
}

/// The sales band (V2.19 S1) on every entry the premium considered: the frozen class's D* and
/// the alternative's. Each class's m covers only the points its D* put in the band.
pub fn check_sales_band_entry(e: &PremiumEntry, min_bps: u64, max_bps: u64) -> GuardResult<()> {
    check_sales_band(e.dstar_frozen, min_bps, max_bps)?;
    if let Some(d) = e.dstar_alt {
        check_sales_band(d, min_bps, max_bps)?;
    }
    Ok(())
}

/// The pool's Gaussian score `z = (y − x)/L_eff(last_accrual_ts)` from stored
/// reserves. Accrual rescales reserves and `L_eff` together, so no replay is
/// needed (README finding 6: within 1.5e-12 of the exact replay on 104 states).
pub fn pool_z(m: &MarketState) -> GuardResult<I80F48> {
    if m.l_zero == 0 {
        return Err(GuardError::Math);
    }
    let tau = m.end_ts.checked_sub(m.last_accrual_ts).ok_or(GuardError::MathOverflow)?;
    let l = pool::l_eff(m.l_zero(), tau)?;
    m.reserve_no()
        .checked_sub(m.reserve_yes())
        .and_then(|d| d.checked_div(l))
        .ok_or(GuardError::MathOverflow)
}

/// The pool's spot price with the program's own LUT Φ (within 1 ulp of the
/// program's price on all golden states).
pub fn pool_price(m: &MarketState) -> GuardResult<I80F48> {
    Ok(pool::spot_price_from_state_lut(m)?)
}

/// Smallest anchor passed to `Φ⁻¹`: the pm-AMM's own price floor
/// (`PRICE_LOWER_BOUND = 0.0001`, `pm_math.rs`; vendored in
/// `airbag_math::pm_amm::math`), so the anchor never leaves the range the pool
/// itself can quote.
pub const ANCHOR_MIN: I80F48 = I80F48::lit("0.0001");
/// Largest anchor passed to `Φ⁻¹`: the pm-AMM's `PRICE_UPPER_BOUND = 0.9999`.
pub const ANCHOR_MAX: I80F48 = I80F48::lit("0.9999");

/// `Φ⁻¹(p)` of an anchor price, with the anchor clamped to
/// [`ANCHOR_MIN`]`..=`[`ANCHOR_MAX`] first.
///
/// The LUT D* is exactly 0 or 1 once `|d₂| >= 6` (the LUT clamps), and
/// `Φ⁻¹(0)`/`Φ⁻¹(1)` is a domain error, so before the clamp `reanchor`
/// reverted on every rung whose anchor was decided (crates/airbag_math
/// REVIEW.md I6). The clamp maps those anchors to `Φ⁻¹(1e-4) ≈ −3.719` and
/// `+3.719`, the pool's own extremes. `buy_claim` is unaffected in practice:
/// its 1–35 % sales band rejects such anchors before the z-band check.
pub fn anchor_z(anchor: I80F48) -> GuardResult<I80F48> {
    let p = anchor.clamp(ANCHOR_MIN, ANCHOR_MAX);
    Ok(normal::norm_inv_cdf(p)?)
}

/// Stale-pool guard for buys: the pool's score must be within `max_dz` of the
/// anchor's. A buy against a pool that lags the oracle would underprice the
/// claim the vault underwrites.
pub fn check_pool_band(pool_z: I80F48, anchor_z: I80F48, max_dz: I80F48) -> GuardResult<()> {
    let gap = pool_z.checked_sub(anchor_z).ok_or(GuardError::MathOverflow)?.abs();
    if gap > max_dz {
        return Err(GuardError::PoolOutOfBand);
    }
    Ok(())
}

/// A re-anchoring swap is accepted when either
/// - it ends inside the band and no farther from the anchor than it started, or
/// - it is a partial move: it stays on the same side of the anchor and ends
///   strictly closer to it.
///
/// Every other result is rejected: a move away from the anchor, a swap that
/// makes no progress outside the band, and a swap that crosses the anchor and
/// lands outside the band (an overshoot that would only flip the mispricing).
/// The partial case lets a keeper with limited YES/NO inventory walk an
/// out-of-band pool back over several transactions; each step can only shrink
/// `|z − z_anchor|`, so it never creates a mispricing the vault could farm.
pub fn check_reanchor(z_before: I80F48, z_after: I80F48, anchor_z: I80F48, max_dz: I80F48) -> GuardResult<()> {
    let before = z_before.checked_sub(anchor_z).ok_or(GuardError::MathOverflow)?;
    let after = z_after.checked_sub(anchor_z).ok_or(GuardError::MathOverflow)?;
    let inside = after.abs() <= max_dz && after.abs() <= before.abs();
    let same_side = after == I80F48::ZERO || (after > I80F48::ZERO) == (before > I80F48::ZERO);
    let partial = same_side && after.abs() < before.abs();
    if !(inside || partial) {
        return Err(GuardError::ReanchorNotToward);
    }
    Ok(())
}

/// Current pool value `V = L_eff(now)·φ(z)` in base units (floored), for the
/// per-rung cap `5 × V`. Uses the program's LUT φ and exact square roots.
pub fn pool_value_now(m: &MarketState, now: i64) -> GuardResult<u64> {
    if m.l_zero == 0 || now >= m.end_ts {
        return Ok(0);
    }
    let z = pool_z(m)?;
    let t_now = now.max(m.last_accrual_ts);
    let l_now = pool::l_eff(m.l_zero(), m.end_ts - t_now)?;
    let v = l_now.checked_mul(pm_amm::phi_lut(z)).ok_or(GuardError::MathOverflow)?;
    v.checked_floor()
        .and_then(|x| x.checked_to_num::<u64>())
        .ok_or(GuardError::MathOverflow)
}

/// The vault's own share of a pool value: `value · shares / total_shares`
/// (floored; LP shares are I80F48 bits as the pm-AMM stores them). The
/// per-rung cap counts only this share, so a third party's
/// `deposit_liquidity` (open to anyone, INTERFACE.md §0 item 4, §13.3.5)
/// cannot lift it (review P1-L3). Zero when the vault holds no shares.
pub fn own_pool_value(value: u64, shares_bits: u128, total_shares_bits: u128) -> GuardResult<u64> {
    if shares_bits == 0 || total_shares_bits == 0 {
        return Ok(0);
    }
    if shares_bits >= total_shares_bits {
        return Ok(value);
    }
    let ratio = I80F48::from_bits(shares_bits as i128)
        .checked_div(I80F48::from_bits(total_shares_bits as i128))
        .ok_or(GuardError::MathOverflow)?;
    I80F48::checked_from_num(value)
        .and_then(|v| v.checked_mul(ratio))
        .and_then(|x| x.checked_floor())
        .and_then(|x| x.checked_to_num::<u64>())
        .ok_or(GuardError::MathOverflow)
}

/// Premium parameters from table entries. The fee term uses the exact rate
/// `f/(1 − f)` on the curve amount (README finding 3), so the reserve is never
/// short the real pm-AMM fee.
pub fn premium_params(m_e4: u16, margin_bps: u16, event_bps: u16, gas: u64) -> GuardResult<PremiumParams> {
    Ok(PremiumParams {
        path_multiplier: e4_to_fixed(m_e4 as u64)?,
        margin: e4_to_fixed(margin_bps as u64)?,
        fee_rate: PremiumParams::fee_rate_on_net(),
        event_addon: e4_to_fixed(event_bps as u64)?,
        gas,
    })
}

/// Average fill `p̄ = swap_in / tokens_out` from the balance deltas of the swap.
/// Display and analytics only: the premium must NOT be priced on it (see
/// [`p_bar_escrowed`]).
pub fn p_bar(swap_in: u64, tokens_out: u64) -> GuardResult<I80F48> {
    if tokens_out == 0 || swap_in == 0 {
        return Err(GuardError::BadFill);
    }
    let p = I80F48::checked_from_num(swap_in)
        .and_then(|a| a.checked_div(I80F48::checked_from_num(tokens_out)?))
        .ok_or(GuardError::MathOverflow)?;
    if p <= I80F48::ZERO || p > I80F48::ONE {
        return Err(GuardError::BadFill);
    }
    Ok(p)
}

/// The premium's `p̄`: the curve input per ESCROWED token, rounded up,
/// `p̄ = ⌈swap_in · 2^48 / tokens⌉ / 2^48` with `tokens = 2X`. This is exactly
/// `airbag_math::claim_quote` (crates/airbag_math README finding 4, REVIEW.md F2),
/// so the on-chain premium equals the off-chain quote bit for bit, and
/// `X·2p̄ >= swap_in`: the buyer pays the loading on the whole swap, including
/// any YES above 2X they keep. Pricing on `swap_in / tokens_out` instead lets a
/// buyer overbuy until `π <= amount_in` and pay no loading at all
/// (hardening log H1, docs/ARCHITECTURE.md §11).
pub fn p_bar_escrowed(swap_in: u64, tokens: u64) -> GuardResult<I80F48> {
    if tokens == 0 || swap_in == 0 {
        return Err(GuardError::BadFill);
    }
    // swap_in < 2^64, so the shifted numerator fits u128 and the quotient fits i128.
    let bits = ((swap_in as u128) << 48).div_ceil(tokens as u128);
    let p = I80F48::from_bits(bits as i128);
    if p > I80F48::ONE {
        return Err(GuardError::BadFill);
    }
    Ok(p)
}

/// What a buyer pays for a claim, from the executed swap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuyCost {
    pub fee_in: u64,
    pub swap_in: u64,
    /// `⌈swap_in / 2X⌉` ([`p_bar_escrowed`]).
    pub p_bar: I80F48,
    /// The loading's floor: the buy gate's oracle anchor D*.
    pub p_floor: I80F48,
    pub premium: PremiumBreakdown,
    /// Total charged: `premium.total`, which [`buy_cost`] requires to be at
    /// least the swap's gross input `amount_in` (it refuses the buy otherwise).
    pub total: u64,
    /// `total − amount_in`, paid into the reserve.
    pub loading: u64,
}

/// Price a claim from its executed `UsdcToYes` swap (`amount_in` gross,
/// `tokens_out` measured, which must be at least the escrowed `2X`). The
/// pm-AMM fee is `floor(amount_in·2 %)` (`swap.rs` `fee_of`, INTERFACE.md §5).
///
/// The premium is `airbag_math::claim_premium_floored` with the buy gate's D*
/// as the floor (crates/airbag_math REVIEW.md F7):
///
/// ```text
/// π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f + e] + g,   p̄ = ⌈swap_in / 2X⌉,   f = 1/49
/// ```
///
/// Before this, the loading was priced on `p̄` alone, the buyer's own fill,
/// which a fee-free `YesToNo` before the buy and `NoToYes` after it (inside the
/// stale-pool z-band) lowers: the reserve lost 10–24 % of its take at a 0.1 z
/// move and 19–42 % at 0.2 (REVIEW.md F7 table). With the floor the loading is
/// never below `X·2·D*·m·(1+λ)`, and the sandwich loses money.
///
/// Refused (never silently repaired):
/// - a fee rate below the exact `1/49` (`PremiumParams::fee_rate_on_net`): the
///   program's fee is `floor(A·2 %)` of the gross input, up to `1/49` of the
///   curve input, so the nominal 2 % under-collects (`PremiumTooLow`);
/// - a premium below `amount_in` (`PremiumTooLow`). With `p̄` per escrowed
///   token, `f = 1/49`, `m >= 1` and `λ, e, g >= 0` it cannot happen
///   (airbag_math README finding 4), so a violation means broken inputs, and
///   the buy must not proceed with a zero loading.
pub fn buy_cost(cover: u64, amount_in: u64, tokens_out: u64, dstar: I80F48, params: &PremiumParams) -> GuardResult<BuyCost> {
    if params.fee_rate < PremiumParams::fee_rate_on_net() {
        return Err(GuardError::FeeRateTooLow);
    }
    let tokens = cover.checked_mul(2).ok_or(GuardError::MathOverflow)?;
    if tokens_out < tokens {
        return Err(GuardError::BadFill);
    }
    let fee_in = pm_amm::fee_of(amount_in);
    let swap_in = amount_in.checked_sub(fee_in).ok_or(GuardError::MathOverflow)?;
    let p = p_bar_escrowed(swap_in, tokens)?;
    let prem = premium::claim_premium_floored(cover, p, dstar, params)?;
    if prem.total < amount_in {
        return Err(GuardError::PremiumTooLow { premium: prem.total, amount_in });
    }
    Ok(BuyCost { fee_in, swap_in, p_bar: p, p_floor: dstar, premium: prem, total: prem.total, loading: prem.total - amount_in })
}

/// `|B/S − 1|` in bps from 1e-8 prices (table bucket key).
pub fn distance_bps(spot_e8: i128, barrier_e8: i64) -> GuardResult<u64> {
    if spot_e8 <= 0 {
        return Err(GuardError::NonPositivePrice);
    }
    let diff = (barrier_e8 as i128 - spot_e8).abs();
    let bps = diff.checked_mul(E4 as i128).ok_or(GuardError::ArithmeticRange)? / spot_e8;
    Ok(u64::try_from(bps).unwrap_or(u64::MAX))
}

/// Index of the first bucket whose upper bound is >= `value` (the last bucket
/// takes everything above).
pub fn bucket_index(value: u64, upper_bounds: &[u64]) -> usize {
    upper_bounds.iter().position(|&b| value <= b).unwrap_or(upper_bounds.len().saturating_sub(1))
}

/// One EWMA step on raw prices of one exponent (scale-invariant log return).
pub fn ewma_update(var_bits: u128, s_prev: i64, s_now: i64, dt_s: i64, half_life_s: i64) -> GuardResult<u128> {
    let var = I80F48::from_bits(var_bits as i128);
    let a = I80F48::checked_from_num(s_prev).ok_or(GuardError::MathOverflow)?;
    let b = I80F48::checked_from_num(s_now).ok_or(GuardError::MathOverflow)?;
    let out = vol::ewma_variance_update(var, a, b, dt_s, half_life_s)?;
    Ok(out.to_bits() as u128)
}

/// `|ln(S_now/S_prev)| / (σ·√(Δt/year))` with σ from the EWMA variance.
pub fn return_sigmas(s_prev: i64, s_now: i64, dt_s: i64, var_bits: u128) -> GuardResult<I80F48> {
    let sigma = vol::sigma_eff(I80F48::from_bits(var_bits as i128), I80F48::ONE)?;
    let a = I80F48::checked_from_num(s_prev).ok_or(GuardError::MathOverflow)?;
    let b = I80F48::checked_from_num(s_now).ok_or(GuardError::MathOverflow)?;
    Ok(vol::log_return_sigmas(a, b, dt_s, sigma)?)
}

/// Annualised variance (I80F48 bits) for an annual σ given in bps.
pub fn var_bits_from_sigma_bps(sigma_bps: u64) -> GuardResult<u128> {
    let s = e4_to_fixed(sigma_bps)?;
    let v = s.checked_mul(s).ok_or(GuardError::MathOverflow)?;
    Ok(v.to_bits() as u128)
}

#[cfg(test)]
mod tests {
    use super::*;
    use airbag_math::pm_amm::MarketState;

    fn fx(v: f64) -> I80F48 {
        I80F48::from_num(v)
    }

    /// P1-L3: only the vault's own LP share of the pool counts for the cap.
    #[test]
    fn own_pool_value_is_the_vault_share() {
        let one = I80F48::ONE.to_bits() as u128;
        assert_eq!(own_pool_value(1_000, one, one).unwrap(), 1_000, "sole LP");
        assert_eq!(own_pool_value(1_000, one, 2 * one).unwrap(), 500, "an outsider doubled the pool");
        assert_eq!(own_pool_value(1_000, one, 3 * one).unwrap(), 333, "floored");
        assert_eq!(own_pool_value(1_000, 0, one).unwrap(), 0);
        assert_eq!(own_pool_value(1_000, one, 0).unwrap(), 0);
        assert_eq!(own_pool_value(u64::MAX / 4, one, 2 * one).unwrap(), u64::MAX / 8);
    }

    #[test]
    fn price_conversions() {
        assert_eq!(price_to_fixed(7_000_000_000, -8).unwrap(), I80F48::from_num(70));
        assert_eq!(barrier_to_fixed(6_200_000_000_000).unwrap(), I80F48::from_num(62_000));
        assert!(price_to_fixed(0, -8).is_err());
        assert_eq!(to_bps(fx(0.5)), 5_000);
        assert_eq!(to_bps(fx(0.015625)), 156); // 1/64 is exact in binary; 156.25 floors
        assert_eq!(to_bps(I80F48::from_num(123) / I80F48::from_num(10_000)), 122, "0.0123 is inexact and floors");
        assert_eq!(distance_bps(7_000_000_000, 6_440_000_000).unwrap(), 800); // -8 %
        assert_eq!(bucket_index(800, &[300, 700, 1_500, 10_000]), 2);
        assert_eq!(bucket_index(20_000, &[300, 700, 1_500, 10_000]), 3);
        assert_eq!(bucket_index(0, &[300, 700, 1_500, 10_000]), 0);
    }

    /// tables/launch-v2.golden.json (docs/TABLES.md V2.8): the k keys, σ_eff, D* and the
    /// anchor z of every case, bit for bit. The table lookup half (class, ranges, m, s)
    /// is checked in `airbag_rungs` (`logic::tests::golden_v2_lookup`).
    #[test]
    fn golden_v2_keys_and_dstar() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tables/launch-v2.golden.json");
        let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let tables_path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tables/launch-v2.json");
        let tables: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(tables_path).unwrap()).unwrap();
        let margin = tables["params"]["kMarginLpBps"].as_u64().unwrap() as u16;
        let num = |v: &serde_json::Value| -> i128 {
            match v {
                serde_json::Value::String(s) => s.parse().unwrap(),
                other => other.as_i64().unwrap() as i128,
            }
        };
        let cases = doc["cases"].as_array().unwrap();
        assert_eq!(cases.len(), GOLDEN_CASES);
        for c in cases {
            let (i, e) = (&c["inputs"], &c["expected"]);
            let name = c["name"].as_str().unwrap();
            let spot = price_to_fixed(num(&i["price"]) as i64, num(&i["exponent"]) as i32).unwrap();
            let barrier = barrier_to_fixed(num(&i["barrier_e8"]) as i64).unwrap();
            let var_bits = num(&i["var_bits"]) as u128;
            let tau = num(&i["end_ts"]) as i64 - num(&i["now"]) as i64;
            assert_eq!(tau as i128, num(&e["tau_s"]), "{name}: tau");
            let (parts, keys, sigma_hat) = table_keys(spot, barrier, var_bits, tau, margin).unwrap();
            assert_eq!(keys.k_e4 as i128, num(&e["k_e4"]), "{name}: k_e4");
            assert_eq!(keys.k_lo_e4 as i128, num(&e["k_lo_e4"]), "{name}: k_lo_e4");
            assert_eq!(keys.k_hi_e4 as i128, num(&e["k_hi_e4"]), "{name}: k_hi_e4");
            let s_e4 = num(&e["s_e4"]) as u16;
            let sig = sigma_eff(var_bits, s_e4).unwrap();
            assert_eq!(sig.to_bits(), num(&e["sigma_eff_bits"]), "{name}: sigma_eff");
            let dir = BarrierDirection::from_u8(num(&i["direction"]) as u8).unwrap();
            let d = dstar_parts(dir, &parts, sig).unwrap();
            assert_eq!(d, dstar(dir, spot, barrier, sig, tau).unwrap(), "{name}: parts == direct");
            assert_eq!(d.to_bits(), num(&e["dstar_bits"]), "{name}: dstar");
            assert_eq!(to_bps(d) as i128, num(&e["dstar_bps"]), "{name}: dstar_bps");
            // V2.12: the anchor D* at the anchor smile (the interpolation itself is checked in
            // airbag_rungs), and its z; V2.15: the up-rung refusal
            let sa = num(&e["s_anchor_e4"]) as u16;
            let siga = sigma_eff(var_bits, sa).unwrap();
            assert_eq!(siga.to_bits(), num(&e["sigma_anchor_bits"]), "{name}: sigma anchor");
            let da = dstar_parts(dir, &parts, siga).unwrap();
            assert_eq!(da.to_bits(), num(&e["dstar_anchor_bits"]), "{name}: anchor dstar");
            assert_eq!(anchor_z(da).unwrap().to_bits(), num(&e["anchor_z_bits"]), "{name}: anchor z");
            // V2.19 S1: the premium entry (the dearer of the frozen and the to-Monday entries),
            // the refusal at the larger s, and the band on both D*s
            let m_e4 = num(&e["m_e4"]) as u16;
            let alt = e["alt_m_e4"].as_i64().map(|m| (m as u16, num(&e["alt_s_e4"]) as u16));
            let p = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (m_e4, s_e4), alt).unwrap();
            assert_eq!(p.refused, e["up_smile_refused"].as_bool().unwrap(), "{name}: up smile");
            if alt.is_none() {
                assert_eq!(up_smile_refused(dir, &parts, sigma_hat, s_e4, keys.k_lo_e4).unwrap(), p.refused, "{name}: refusal unchanged without S1");
            }
            assert_eq!(p.dstar_frozen, d, "{name}: frozen D*");
            assert_eq!(p.dstar_alt.map(|x| x.to_bits()), e["dstar_alt_bits"].as_str().map(|x| x.parse::<i128>().unwrap()), "{name}: alt D*");
            // V2.20: M (the larger m), the floor D*_eff = ⌈max m·D* / M⌉, and which class set each
            assert_eq!((p.path_mult_e4 as i128, p.smile_e4 as i128), (num(&e["premium_m_e4"]), num(&e["premium_s_e4"])), "{name}: premium entry");
            assert_eq!(p.alt_m, num(&e["premium_m_class"]) != num(&e["class"]), "{name}: premium m class");
            assert_eq!(p.alt_floor, num(&e["premium_floor_class"]) != num(&e["class"]), "{name}: premium floor class");
            assert_eq!(p.dstar.to_bits(), num(&e["premium_dstar_bits"]), "{name}: premium D*");
            assert_eq!(to_bps(p.dstar) as i128, num(&e["premium_dstar_bps"]), "{name}: premium D* bps");
            let sellable = !p.refused && check_sales_band_entry(&p, 100, 3_500).is_ok();
            assert_eq!(sellable, e["sellable"].as_bool().unwrap(), "{name}: sellable");
        }
    }

    /// The golden vectors in tables/launch-v2.golden.json (research/calibration/golden_v2.py).
    const GOLDEN_CASES: usize = 19;

    /// V2.20 (amends V2.19 S1): M = the larger m, the floor ⌈max m·D* / M⌉ (each entry's own
    /// pair when one entry has both), the refusal at the larger s, and the band on each entry.
    #[test]
    fn premium_entry_takes_the_dearer_class() {
        let (spot, barrier) = (I80F48::from_num(100), I80F48::from_num(96));
        let var_bits = (fx(0.6) * fx(0.6)).to_bits() as u128;
        let (parts, keys, sigma_hat) = table_keys(spot, barrier, var_bits, 20 * 3_600, 27).unwrap();
        let dir = BarrierDirection::Down;
        let base = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (11_000, 10_000), None).unwrap();
        assert!(!base.alt_m && !base.alt_floor && base.dstar_alt.is_none() && base.dstar == base.dstar_frozen);
        assert_eq!((base.path_mult_e4, base.smile_e4), (11_000, 10_000));
        // a larger m at a smaller s: M is the alternative's m, the floor the larger m·D* over M
        let d_lo = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (11_000, 10_000), Some((20_000, 8_000))).unwrap();
        let d8 = d_lo.dstar_alt.unwrap();
        assert!(d_lo.alt_m && d_lo.path_mult_e4 == 20_000);
        let f = (d8.to_bits() * path_mult_bits(20_000)).max(base.dstar.to_bits() * path_mult_bits(11_000));
        assert_eq!(d_lo.dstar.to_bits(), (f + path_mult_bits(20_000) - 1) / path_mult_bits(20_000));
        assert_eq!(d_lo.alt_floor, d8.to_bits() * path_mult_bits(20_000) > base.dstar.to_bits() * path_mult_bits(11_000));
        // the same entry twice: the frozen entry, bit for bit
        let tie = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (11_000, 10_000), Some((11_000, 10_000))).unwrap();
        assert!(!tie.alt_m && !tie.alt_floor);
        assert_eq!((tie.path_mult_e4, tie.smile_e4, tie.dstar), (11_000, 10_000, base.dstar));
        // an alternative with both the larger m and the larger floor is its own entry
        let dear = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (11_000, 10_000), Some((20_000, 10_000))).unwrap();
        assert!(dear.alt_m && dear.alt_floor && dear.path_mult_e4 == 20_000 && dear.dstar == base.dstar);
        // a smaller s and the same m: the frozen entry, and the band covers both entries
        let wide = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (11_000, 10_000), Some((11_000, 3_000))).unwrap();
        assert!(!wide.alt_m && !wide.alt_floor && wide.dstar == base.dstar);
        let (lo, hi) = (to_bps(wide.dstar_alt.unwrap()), to_bps(wide.dstar_frozen));
        assert!(lo < hi);
        assert!(check_sales_band_entry(&wide, lo + 1, 5_000).is_err(), "the alternative's D* is below the band");
        assert!(check_sales_band_entry(&wide, lo, 5_000).is_ok());
        // the reviewer's case (F1): the alternative has the larger floor but the smaller m
        let mixed = premium_entry(dir, &parts, var_bits, sigma_hat, keys.k_lo_e4, (12_500, 10_000), Some((10_000, 11_500))).unwrap();
        let (df, da) = (mixed.dstar_frozen, mixed.dstar_alt.unwrap());
        assert!(da.to_bits() * path_mult_bits(10_000) > df.to_bits() * path_mult_bits(12_500), "the to-Monday floor is the larger");
        assert!(!mixed.alt_m && mixed.alt_floor && mixed.path_mult_e4 == 12_500 && mixed.smile_e4 == 11_500);
        assert!(mixed.dstar > df && mixed.dstar < da);
        // an up rung: the refusal at the larger s of the two
        let (pu, ku, su) = table_keys(spot, I80F48::from_num(120), var_bits, 300 * 86_400, 27).unwrap();
        let up = BarrierDirection::Up;
        assert!(!premium_entry(up, &pu, var_bits, su, ku.k_lo_e4, (11_000, 2_000), None).unwrap().refused);
        assert!(premium_entry(up, &pu, var_bits, su, ku.k_lo_e4, (11_000, 2_000), Some((11_000, 20_000))).unwrap().refused);
        assert_eq!(
            premium_entry(up, &pu, var_bits, su, ku.k_lo_e4, (11_000, 20_000), None).unwrap().refused,
            up_smile_refused(up, &pu, su, 20_000, ku.k_lo_e4).unwrap()
        );
    }

    /// `path_mult_bits` is `premium_params`' own m, for every m_e4.
    #[test]
    fn path_mult_bits_is_premium_params_m() {
        for m in 0..=u16::MAX {
            assert_eq!(path_mult_bits(m), e4_to_fixed(m as u64).unwrap().to_bits(), "{m}");
        }
    }

    /// A small deterministic generator for the property tests (splitmix64).
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn range(&mut self, lo: u64, hi: u64) -> u64 {
            lo + self.next() % (hi - lo + 1)
        }
    }

    /// V2.20 invariants (F1 of the phase-3b review), across the input space and on the
    /// charged amounts (`claim_premium_floored`, the function `buy_cost` calls), not only in
    /// real arithmetic. With M and D*_eff from `dearer_entry`, at any fill p̄:
    /// (a) the premium is ≥ the pre-S1 premium (frozen entry: max(p̄, D*_f)·m_f);
    /// (b) ≥ the V2.19 S1 premium (the one entry with the larger m·D*);
    /// (c) the loading ≥ both floors m_c·D*_c (and ≥ each entry's own full loading);
    /// and it is at most one base unit above the dearer of the two entries' premiums (the
    /// rounding of the floor up). Also exact in 2⁻⁹⁶ units: M·max(p̄, D*_eff) ≥ max_c
    /// m_c·max(p̄, D*_c), with equality up to M·2⁻⁴⁸.
    #[test]
    fn dearer_entry_premium_is_never_cheaper() {
        let mut rng = Rng(0x5EED_F1F1);
        let one = I80F48::ONE.to_bits() as u64;
        let mut n_mixed = 0;
        for i in 0..200_000 {
            // D*s anywhere in [0, 1] (half the cases near each other), m in [1, 6.5535]
            let d_f = rng.range(0, one);
            let d_a = if i % 2 == 0 { rng.range(0, one) } else { (d_f as i64 + rng.range(0, 2 * (one >> 6)) as i64 - (one >> 6) as i64).clamp(0, one as i64) as u64 };
            let (m_f, m_a) = (rng.range(10_000, 65_535) as u16, rng.range(10_000, 65_535) as u16);
            let (m_f, m_a) = if i % 3 == 0 { (m_f.min(20_000), m_a.min(20_000)) } else { (m_f, m_a) };
            let (df, da) = (I80F48::from_bits(d_f as i128), I80F48::from_bits(d_a as i128));
            let (m, d_eff, alt_m, alt_floor) = dearer_entry((m_f, df), (m_a, da)).unwrap();
            assert!(d_eff <= I80F48::ONE && d_eff >= df.min(da) && d_eff <= df.max(da), "{i}: D*_eff between the two D*s");
            assert_eq!(m, m_f.max(m_a));
            n_mixed += (alt_m != alt_floor) as u32;
            // the V2.19 S1 choice (by D* bits × m_e4) and the pre-S1 entry
            let s1 = if d_a as i128 * m_a as i128 > d_f as i128 * m_f as i128 { (m_a, da) } else { (m_f, df) };
            // a fill p̄ in (0, 1]: anywhere, or near the D*s
            let p = match i % 4 {
                0 => rng.range(1, one),
                1 => (d_f.max(d_a) as i64 + rng.range(0, one >> 5) as i64 - (one >> 6) as i64).clamp(1, one as i64) as u64,
                2 => (d_f.min(d_a) as i64 + rng.range(0, one >> 5) as i64 - (one >> 6) as i64).clamp(1, one as i64) as u64,
                _ => rng.range(1, one >> 3),
            };
            let pb = I80F48::from_bits(p as i128);
            // exact, 2^-96 units
            let l = |mm: u16, d: I80F48| p.max(d.to_bits() as u64) as i128 * path_mult_bits(mm);
            let (l_new, l_f, l_a, l_s1) = (l(m, d_eff), l(m_f, df), l(m_a, da), l(s1.0, s1.1));
            assert!(l_new >= l_f && l_new >= l_a && l_new >= l_s1, "{i}: exact loading");
            assert!(l_new - l_f.max(l_a) < path_mult_bits(m), "{i}: at most one floor bit dearer");
            assert!(l_new >= d_f as i128 * path_mult_bits(m_f) && l_new >= d_a as i128 * path_mult_bits(m_a), "{i}: (c) both floors");
            // the charged premium (cover up to $10M, λ, e and g as the tables allow)
            let cover = match i % 3 {
                0 => rng.range(1, 1_000_000_000),
                1 => rng.range(1_000_000, 10_000_000_000_000),
                _ => rng.range(1_000_000, 1_000_000_000_000),
            };
            let (lam, ev, gas) = (rng.range(0, 10_000) as u16, rng.range(0, 1_000) as u16, rng.range(0, 1_000_000));
            let prem = |mm: u16, d: I80F48| premium::claim_premium_floored(cover, pb, d, &premium_params(mm, lam, ev, gas).unwrap()).unwrap();
            let (new, pre, alt, v219) = (prem(m, d_eff), prem(m_f, df), prem(m_a, da), prem(s1.0, s1.1));
            assert!(new.total >= pre.total, "{i}: (a) {} < pre-S1 {}", new.total, pre.total);
            assert!(new.total >= v219.total, "{i}: (b) {} < V2.19 S1 {}", new.total, v219.total);
            assert!(new.total >= alt.total, "{i}: (c) {} < the to-Monday entry's {}", new.total, alt.total);
            assert!(new.total <= pre.total.max(alt.total) + 1, "{i}: {} more than a unit above the dearer {}", new.total, pre.total.max(alt.total));
            // (c) on the loading itself: X·2·max(p̄, D*_eff)·M ≥ X·2·D*_c·m_c
            let floor_only = |mm: u16, d: I80F48| premium::claim_premium_floored(cover, I80F48::from_bits(1), d, &premium_params(mm, lam, ev, gas).unwrap()).unwrap();
            let pool_m = |b: PremiumBreakdown| b.pool_cost as i128 + b.path_loading as i128;
            assert!(pool_m(new) + 1 >= pool_m(floor_only(m_f, df)).max(pool_m(floor_only(m_a, da))), "{i}: (c) floors");
        }
        println!("dearer_entry: 200,000 cases, {n_mixed} mixed (one entry has the larger m, the other the larger floor)");
        assert!(n_mixed > 10_000, "the mixed cases (F1) are covered: {n_mixed}");
    }

    /// F1 of the phase-3b review on numbers: the to-Monday entry (m 1.0, larger s) has the
    /// larger floor but the smaller m, and the fill is above both D*s. V2.19 S1 charged
    /// p̄·1.0; V2.20 charges p̄·1.25 (the frozen entry's premium), and the floor still covers
    /// the to-Monday floor.
    #[test]
    fn f1_dearer_floor_with_the_smaller_m() {
        let (df, da) = (fx(0.0694), fx(0.0903));
        let (m, d_eff, alt_m, alt_floor) = dearer_entry((12_500, df), (10_000, da)).unwrap();
        assert_eq!((m, alt_m, alt_floor), (12_500, false, true));
        assert!(d_eff * fx(1.25) >= da && d_eff < da);
        let params = |mm| premium_params(mm, 3_000, 0, 0).unwrap();
        let cover = 100_000_000;
        let pb = fx(0.11);
        let v219 = premium::claim_premium_floored(cover, pb, da, &params(10_000)).unwrap().total;
        let pre = premium::claim_premium_floored(cover, pb, df, &params(12_500)).unwrap().total;
        let new = premium::claim_premium_floored(cover, pb, d_eff, &params(m)).unwrap().total;
        assert!(v219 < pre, "V2.19 S1 undercharged: {v219} < {pre}");
        assert_eq!(new, pre, "V2.20 charges the frozen entry's premium here");
        // at a fill below both floors the to-Monday floor prices it, as in V2.19
        let low = fx(0.05);
        let v219 = premium::claim_premium_floored(cover, low, da, &params(10_000)).unwrap().total;
        let new = premium::claim_premium_floored(cover, low, d_eff, &params(m)).unwrap().total;
        assert!(new >= v219 && new <= v219 + 1);
    }

    #[test]
    fn dstar_gate_on_the_champion_example() {
        // champion.md §4.2: SOL 24 h −8 % at σ 70 % → touch 2.38 %; the rung D* is
        // about half of that, inside the 1 %–35 % sales band.
        let s = I80F48::from_num(100);
        let b = I80F48::from_num(92);
        let d = dstar(BarrierDirection::Down, s, b, fx(0.70), 86_400).unwrap();
        let bps = to_bps(d);
        assert!((100..=200).contains(&bps), "D* = {bps} bps");
        assert!(check_sales_band(d, 100, 3_500).is_ok());
        assert!(matches!(check_sales_band(d, 200, 3_500), Err(GuardError::DStarOutOfBand { .. })));
        // An up rung at the same distance is the mirror.
        let du = dstar(BarrierDirection::Up, s, I80F48::from_num(108), fx(0.70), 86_400).unwrap();
        assert!(to_bps(du) > 0 && to_bps(du) < 3_500);
    }

    #[test]
    fn premium_from_executed_swap() {
        // m = 1.25, λ = 10 %, e = 0.5 %, g = $0.10 (airbag_math claims.rs example).
        let params = premium_params(12_500, 1_000, 50, 100_000).unwrap();
        // $100 cover: 200 YES bought for $24.76 gross.
        let c = buy_cost(100_000_000, 24_760_000, 200_000_000, I80F48::ZERO, &params).unwrap();
        assert_eq!(c.fee_in, 495_200);
        assert_eq!(c.swap_in, 24_264_800);
        assert!(c.total >= 24_760_000 && c.loading == c.total - 24_760_000);
        assert!(c.loading > 0);
        // A fill above 1 is impossible and rejected.
        assert_eq!(p_bar(10, 5), Err(GuardError::BadFill));
        assert_eq!(p_bar(0, 5), Err(GuardError::BadFill));
        assert_eq!(p_bar_escrowed(10, 5), Err(GuardError::BadFill));
        // p̄ per escrowed token is rounded up: 1/3 → the next 2^-48.
        assert!(p_bar_escrowed(1, 3).unwrap() * I80F48::from_num(3) >= I80F48::ONE);
    }

    /// Review finding H1: pricing on `swap_in / tokens_out` let a buyer overbuy
    /// (keep the surplus YES) until `π <= amount_in`, so the loading (m, λ, e, g)
    /// dropped to zero. With `p̄ = ⌈swap_in / 2X⌉` overbuying only raises it.
    #[test]
    fn overbuying_does_not_dodge_the_loading() {
        let params = premium_params(12_500, 1_000, 50, 100_000).unwrap();
        let cover = 100_000_000u64;
        // honest buy: 2X YES for 24.76 USDC gross
        let honest = buy_cost(cover, 24_760_000, 200_000_000, I80F48::ZERO, &params).unwrap();
        // overbuy: 4X YES for twice the input at the same average fill
        let over = buy_cost(cover, 49_520_000, 400_000_000, I80F48::ZERO, &params).unwrap();
        assert!(honest.loading > 9_000_000, "honest loading {}", honest.loading);
        assert!(over.loading >= honest.loading, "{} < {}", over.loading, honest.loading);
        // The pre-review formula (average fill over every token) charged nothing:
        let p_old = p_bar(over.swap_in, 400_000_000).unwrap();
        let pi_old = premium::claim_premium(cover, p_old, &params).unwrap().total;
        assert!(pi_old < 49_520_000, "old π {pi_old} <= amount_in, so the old loading was 0");
        // A swap that minted less than the escrow is refused.
        assert_eq!(buy_cost(cover, 24_760_000, 199_999_999, I80F48::ZERO, &params), Err(GuardError::BadFill));
    }

    /// The on-chain cost of a buy equals the off-chain `claim_quote` it was sized
    /// from (same p̄, same premium), so `max_premium` from the app never trips on
    /// an honest quote and the reserve gets exactly the quoted contribution.
    #[test]
    fn buy_cost_matches_claim_quote() {
        let now = 1_795_046_400i64;
        let end = now + 187_200;
        let params = premium_params(12_500, 1_000, 50, 100_000).unwrap();
        for (seed_bps, seed, cover) in [(1_000u16, 10_000_000_000u64, 100_000_000u64), (500, 25_000_000_000, 250_000_000), (2_000, 3_000_000_000, 10_000_000)] {
            let mut m = MarketState::after_initialize(1, now, end, seed_bps);
            let mut lp = pm_amm::LpPosition::default();
            pm_amm::deposit(&mut m, &mut lp, now, seed).unwrap();
            // the gate's anchor at, above and below the pool price
            let p0 = pool_price(&m).unwrap();
            for floor in [I80F48::ZERO, p0, p0 * fx(1.2), p0 * fx(0.8)] {
                let q = airbag_math::claim_quote_floored(&m, now + 60, cover, &params, floor, None, u64::MAX).unwrap();
                let c = buy_cost(cover, q.amount_in, q.tokens_out, floor, &params).unwrap();
                assert_eq!((c.p_bar, c.premium, c.fee_in, c.swap_in), (q.p_bar, q.premium, q.fee_in, q.swap_in));
                assert!(q.reserve_contribution >= 0);
                assert_eq!(c.loading as i128, q.reserve_contribution);
                assert_eq!(c.total, q.premium.total);
            }
        }
    }

    /// F7 (crates/airbag_math REVIEW.md): a fee-free `YesToNo` before the buy
    /// and `NoToYes` after it lower the buyer's own fill `p̄`. Priced on `p̄`
    /// alone, the reserve's take shrinks; floored at the gate's D*, it never
    /// falls below `(m(1+λ) − 1)·2X·D*` and exceeds the honest buy's.
    /// Bit-exact replica, 3–25 % rungs, $10K seed, X = $100.
    #[test]
    fn self_sandwich_cannot_shrink_the_floored_loading() {
        use airbag_math::pm_amm::{quote, Direction};
        let now = 1_795_046_400i64;
        let end = now + 52 * 3_600;
        let params = premium_params(12_500, 1_000, 0, 0).unwrap();
        let cover = 100_000_000u64;
        for (bps, dz) in [(1_000u16, 0.10f64), (1_000, 0.20), (300, 0.10), (2_500, 0.10)] {
            let mut m = MarketState::after_initialize(1, now - 3_600, end, bps);
            let mut lp = pm_amm::LpPosition::default();
            pm_amm::deposit(&mut m, &mut lp, now - 3_600, 10_000_000_000).unwrap();
            let base = quote::fresh(&m, now).unwrap();
            // the gate's anchor: the pool sits at fair value
            let dstar = quote::spot_price_lut(&base, now).unwrap();
            let honest_q = airbag_math::claim_quote_floored(&base, now, cover, &params, dstar, None, u64::MAX).unwrap();
            let honest = buy_cost(cover, honest_q.amount_in, honest_q.tokens_out, dstar, &params).unwrap();
            assert!(honest.p_bar >= dstar, "an honest buy fills above the anchor (price impact)");
            // step 1: push the pool down by dz in z (fee-free YesToNo), staying in the band
            let target = pm_amm::cdf_lut(pool_z(&base).unwrap() - fx(dz));
            let r = quote::reanchor_exact(&base, now, target, None, u64::MAX >> 8).unwrap();
            let mut moved = base.clone();
            pm_amm::swap(&mut moved, now, Direction::YesToNo, r.amount_in, 0, None).unwrap();
            // step 2: the buy fills cheaply
            let q = airbag_math::claim_quote(&moved, now, cover, &params, None, u64::MAX).unwrap();
            assert!(q.p_bar < dstar, "the sandwiched fill is below the anchor");
            let unfloored = buy_cost(cover, q.amount_in, q.tokens_out, I80F48::ZERO, &params).unwrap();
            let floored = buy_cost(cover, q.amount_in, q.tokens_out, dstar, &params).unwrap();
            // the attack works on p̄ alone ...
            assert!(unfloored.loading < honest.loading, "bps {bps} dz {dz}: {} !< {}", unfloored.loading, honest.loading);
            // ... and the floor removes it: never below (m(1+λ) − 1)·2X·D*
            let mf = fx(1.25) * fx(1.10) - I80F48::ONE;
            let plan_loading = (mf * fx(2.0) * I80F48::from_num(cover) * dstar).to_num::<u64>();
            assert!(floored.loading >= plan_loading, "bps {bps} dz {dz}: {} < {plan_loading}", floored.loading);
            assert!(floored.loading > unfloored.loading);
            // the reserve now takes more from the sandwiched buy than from the honest one
            // (REVIEW.md F7 table, "sandwiched, with the anchor floor" column)
            assert!(floored.loading > honest.loading, "bps {bps} dz {dz}: {} <= {}", floored.loading, honest.loading);
            assert_eq!(floored.p_floor, dstar);
        }
    }

    /// The exact fee rate `f = 1/49` and the premium >= swap input are enforced,
    /// not repaired: a nominal 2 % fee rate, or inputs that would leave a zero
    /// loading, refuse the buy.
    #[test]
    fn fee_rate_and_premium_floor_are_enforced() {
        let params = premium_params(10_000, 0, 0, 0).unwrap();
        // f = 1/49 exactly, rounded up to the next 2^-48
        assert_eq!(params.fee_rate, PremiumParams::fee_rate_on_net());
        assert_eq!(params.fee_rate.to_bits(), ((1i128 << 48) * 200 + 9_799) / 9_800);
        assert!(params.fee_rate * I80F48::from_num(49) >= I80F48::ONE);
        // the nominal 2 % under-collects by f²/(1 − f): refused
        let nominal = PremiumParams { fee_rate: PremiumParams::pm_amm_fee(), ..params };
        assert!(matches!(buy_cost(100_000_000, 24_760_000, 200_000_000, I80F48::ZERO, &nominal), Err(GuardError::FeeRateTooLow)));
        // p̄ = ⌈swap_in / 2X⌉ (not swap_in / tokens_out): the bits are the exact ceiling
        let c = buy_cost(100_000_000, 24_760_000, 200_000_001, I80F48::ZERO, &params).unwrap();
        assert_eq!(c.p_bar.to_bits() as u128, ((c.swap_in as u128) << 48).div_ceil(200_000_000));
        // m = 1, λ = e = g = 0: the premium still covers the whole swap with f = 1/49
        assert!(c.total >= 24_760_000 && c.loading == c.total - 24_760_000);
        // a gross input the premium cannot cover is refused rather than charged at cost:
        // 2X YES for X·2·1 = 200 USDC curve input is the most a fill can cost
        assert!(matches!(
            buy_cost(100_000_000, 205_000_000, 200_000_000, I80F48::ZERO, &params),
            Err(GuardError::PremiumTooLow { .. }) | Err(GuardError::BadFill)
        ));
    }

    /// I6 (crates/airbag_math REVIEW.md): a decided anchor (LUT D* exactly 0 or
    /// 1 once |d₂| >= 6) is clamped to the pm-AMM's own price range before Φ⁻¹,
    /// so `reanchor` keeps working on such rungs instead of reverting.
    #[test]
    fn decided_anchors_are_clamped_before_the_inverse_cdf() {
        assert!(normal::norm_inv_cdf(I80F48::ZERO).is_err(), "the unclamped call fails");
        assert!(normal::norm_inv_cdf(I80F48::ONE).is_err());
        let lo = anchor_z(I80F48::ZERO).unwrap();
        let hi = anchor_z(I80F48::ONE).unwrap();
        assert_eq!(lo, normal::norm_inv_cdf(ANCHOR_MIN).unwrap());
        assert_eq!(hi, normal::norm_inv_cdf(ANCHOR_MAX).unwrap());
        assert!(lo < fx(-3.71) && lo > fx(-3.73), "Φ⁻¹(1e-4) = {lo}");
        assert!((lo + hi).abs() < fx(1e-6), "symmetric");
        // inside the range nothing changes
        assert_eq!(anchor_z(fx(0.10)).unwrap(), normal::norm_inv_cdf(fx(0.10)).unwrap());
        assert_eq!(anchor_z(ANCHOR_MIN).unwrap(), lo);
        // a rung whose anchor is decided far below the barrier: D* = 0 from the LUT
        let d = dstar(BarrierDirection::Down, I80F48::from_num(100), I80F48::from_num(50), fx(0.30), 3_600).unwrap();
        assert_eq!(d, I80F48::ZERO);
        assert_eq!(anchor_z(d).unwrap(), lo);
        // and a re-anchor toward it is judged normally
        assert!(check_reanchor(lo + fx(0.5), lo + fx(0.05), lo, fx(0.1)).is_ok());
    }

    #[test]
    fn bands_and_reanchor_direction() {
        let a = anchor_z(fx(0.10)).unwrap();
        let near = a + fx(0.05);
        let far = a + fx(0.30);
        let dz = fx(0.10);
        assert!(check_pool_band(near, a, dz).is_ok());
        assert_eq!(check_pool_band(far, a, dz), Err(GuardError::PoolOutOfBand));
        assert!(check_reanchor(far, near, a, dz).is_ok());
        assert_eq!(check_reanchor(near, far, a, dz), Err(GuardError::ReanchorNotToward));
        // overshooting to the other side but closer and inside the band is fine
        assert!(check_reanchor(a + fx(0.09), a - fx(0.05), a, dz).is_ok());
        assert_eq!(check_reanchor(a + fx(0.05), a - fx(0.06), a, dz), Err(GuardError::ReanchorNotToward));
        // partial moves from far outside the band: same side and strictly closer
        assert!(check_reanchor(a + fx(0.50), a + fx(0.30), a, dz).is_ok());
        assert!(check_reanchor(a - fx(0.50), a - fx(0.11), a, dz).is_ok());
        // ... but not a crossing that lands outside the band, nor a no-op, nor a step away
        assert_eq!(check_reanchor(a + fx(0.50), a - fx(0.30), a, dz), Err(GuardError::ReanchorNotToward));
        assert_eq!(check_reanchor(a + fx(0.50), a + fx(0.50), a, dz), Err(GuardError::ReanchorNotToward));
        assert_eq!(check_reanchor(a - fx(0.30), a - fx(0.31), a, dz), Err(GuardError::ReanchorNotToward));
        // landing exactly on the anchor is always fine
        assert!(check_reanchor(a + fx(0.50), a, a, dz).is_ok());
    }

    #[test]
    fn pool_score_value_and_price_agree() {
        // A market seeded at 10 % with 1,000 USDC over 52 h, from the replica.
        let now = 1_795_046_400i64;
        let end = now + 187_200;
        let mut m = MarketState::after_initialize(1, now, end, 1_000);
        let mut lp = pm_amm::LpPosition::default();
        pm_amm::deposit(&mut m, &mut lp, now, 1_000_000_000).unwrap();
        let z = pool_z(&m).unwrap();
        let p = pool_price(&m).unwrap();
        assert!((p - fx(0.10)).abs() < fx(1e-6), "seed price {p}");
        assert!((pm_amm::cdf_lut(z) - p).abs() < fx(1e-9));
        // INTERFACE.md depth table: V/D = 0.1321 at 1,000 bps.
        let v = pool_value_now(&m, now).unwrap();
        assert!((131_000_000..133_000_000).contains(&v), "V = {v}");
        // Value shrinks with √(time left) and is 0 at expiry.
        let v_half = pool_value_now(&m, now + 187_200 * 3 / 4).unwrap();
        assert!(v_half < v / 2 + 1_000_000 && v_half > v / 2 - 1_000_000, "{v_half} vs {v}");
        assert_eq!(pool_value_now(&m, end).unwrap(), 0);
    }

    #[test]
    fn ewma_and_breaker_inputs() {
        let var = var_bits_from_sigma_bps(7_000).unwrap(); // σ = 70 %
        let s = sigma_eff(var, 10_000).unwrap();
        assert!((s - fx(0.70)).abs() < fx(1e-9));
        // A 5-minute 4 % drop at σ 70 %: |ln 0.96| / (0.7·√(300/31,536,000)) = 18.9 σ.
        let z = return_sigmas(10_000, 9_600, 300, var).unwrap();
        assert!(z > fx(18.85) && z < fx(18.95), "{z}");
        // A 0.5 % move in 5 minutes is about 2.3 σ: below the 4 σ breaker.
        let z_small = return_sigmas(10_000, 9_950, 300, var).unwrap();
        assert!(z_small > fx(2.2) && z_small < fx(2.4), "{z_small}");
        // 0.05 % in 60 s annualises to σ ≈ 36 % (< 70 %): variance falls;
        // 0.2 % in 60 s annualises to σ ≈ 145 %: variance rises.
        let v2 = ewma_update(var, 10_000, 10_005, 60, 3_600).unwrap();
        assert!(v2 < var, "a small move lowers the variance");
        let v3 = ewma_update(var, 10_000, 10_020, 60, 3_600).unwrap();
        assert!(v3 > var, "a large move raises the variance");
    }
}
