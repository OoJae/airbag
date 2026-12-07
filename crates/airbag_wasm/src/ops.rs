//! The exported operations. Each reads its arguments from the input buffer in
//! the order documented on it and writes its results to the output buffer;
//! `clients/ts/src/wasm/engine.ts` is the matching TS encoder/decoder.
//!
//! Notation: `u64`, `i64`, … little-endian; `fx` = I80F48 raw bits (`i128`);
//! `market` = `u32` length + Market account image; `lp?` = flag + `u32` length +
//! LpPosition image; `guards?` = flag + `yes_supply, no_supply, vault_amount`
//! (`u64` each); `params` = `m fx, λ fx, f fx, e fx, gas u64`
//! ([`airbag_math::PremiumParams`]).

use airbag_guard::{pricing as gp, pyth as gpyth, BarrierDirection};
use airbag_math::pm_amm::{self, quote as pq, Direction, GuardInfo, SwapOut};
use airbag_math::premium::{self, PremiumBreakdown, PremiumParams};
use airbag_math::{normal, pool, pricing as mp, vol, I80F48};

use crate::codec::{encode_lp, encode_market, Reader, Writer};
use crate::err;

pub type OpResult = Result<(), u32>;

/// An operation: reads its arguments, writes its results.
pub type OpFn = fn(&mut Reader, &mut Writer) -> OpResult;

fn dir(tag: u8) -> Result<Direction, u32> {
    Direction::from_tag(tag).ok_or(err::BAD_TAG)
}

fn barrier_dir(tag: u8) -> Result<BarrierDirection, u32> {
    BarrierDirection::from_u8(tag).ok_or(err::BAD_TAG)
}

fn read_params(r: &mut Reader) -> Result<PremiumParams, u32> {
    Ok(PremiumParams {
        path_multiplier: r.fx()?,
        margin: r.fx()?,
        fee_rate: r.fx()?,
        event_addon: r.fx()?,
        gas: r.u64()?,
    })
}

fn w_guard(w: &mut Writer, g: Option<GuardInfo>) {
    match g {
        Some(g) => {
            w.bool(true);
            w.u64(g.owed_yes);
            w.u64(g.owed_no);
            w.u64(g.post_vault);
        }
        None => w.bool(false),
    }
}

/// SwapOut: `fee_in, swap_in, output, fee_out, user_receives, dao_cut, creator_cut`
/// (`u64`), `x_new, y_new, price_new` (`fx`), `guard?` (flag + `owed_yes, owed_no,
/// post_vault`).
fn w_swap(w: &mut Writer, s: &SwapOut) {
    w.u64(s.fee_in);
    w.u64(s.swap_in);
    w.u64(s.output);
    w.u64(s.fee_out);
    w.u64(s.user_receives);
    w.u64(s.dao_cut);
    w.u64(s.creator_cut);
    w.fx(s.x_new);
    w.fx(s.y_new);
    w.fx(s.price_new);
    w_guard(w, s.guard);
}

/// PremiumBreakdown: `pool_cost, path_loading, margin, fee, event, gas, total` (`u64`).
fn w_premium(w: &mut Writer, p: &PremiumBreakdown) {
    for v in [p.pool_cost, p.path_loading, p.margin, p.fee, p.event, p.gas, p.total] {
        w.u64(v);
    }
}

// ------------------------------------------------------------------ pm-AMM replica

/// `market, now i64, dir u8, amount_in u64, min_output u64, guards?` →
/// `SwapOut, market'` (the program's `swap`, `airbag_math::pm_amm::swap`).
pub fn swap(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let (now, d, amount_in, min_out, g) = (r.i64()?, dir(r.u8()?)?, r.u64()?, r.u64()?, r.guards_opt()?);
    let s = pm_amm::swap(&mut m, now, d, amount_in, min_out, g.as_ref()).map_err(err::pm)?;
    w_swap(w, &s);
    w.blob(&encode_market(&m, img));
    Ok(())
}

/// `market, now` → `yes_released fx, no_released fx, is_noop u8, market'`.
pub fn accrue(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let now = r.i64()?;
    let a = pm_amm::accrue(&mut m, now).map_err(err::pm)?;
    w.fx(a.yes_released);
    w.fx(a.no_released);
    w.bool(a.is_noop);
    w.blob(&encode_market(&m, img));
    Ok(())
}

/// `market, lp?, now, amount u64` → `new_shares fx, excess_yes u64, excess_no u64,
/// market', lp'`.
pub fn deposit(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let lp_in = r.lp_opt()?;
    let (now, amount) = (r.i64()?, r.u64()?);
    let mut lp = lp_in.as_ref().map(|(l, _)| l.clone()).unwrap_or_default();
    let out = pm_amm::deposit(&mut m, &mut lp, now, amount).map_err(err::pm)?;
    w.fx(out.new_shares);
    w.u64(out.excess_yes);
    w.u64(out.excess_no);
    w.blob(&encode_market(&m, img));
    w.blob(&encode_lp(&lp, lp_in.map(|(_, i)| i)));
    Ok(())
}

/// `market, lp (flag must be 1), now, shares_bits u128` → `yes_minted u64,
/// no_minted u64, pending_yes fx, pending_no fx, closes u8, market', lp'`.
pub fn withdraw(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let (mut lp, lp_img) = r.lp_opt()?.ok_or(err::BAD_TAG)?;
    let (now, shares) = (r.i64()?, r.u128()?);
    let out = pm_amm::withdraw(&mut m, &mut lp, now, shares).map_err(err::pm)?;
    w.u64(out.yes_minted);
    w.u64(out.no_minted);
    w.fx(out.pending_yes);
    w.fx(out.pending_no);
    w.bool(out.closes_position);
    w.blob(&encode_market(&m, img));
    w.blob(&encode_lp(&lp, Some(lp_img)));
    Ok(())
}

/// `market, lp (flag 1), now` → `yes u64, no u64, market', lp'`.
pub fn claim_lp_residuals(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let (mut lp, lp_img) = r.lp_opt()?.ok_or(err::BAD_TAG)?;
    let now = r.i64()?;
    let (y, n) = pm_amm::claim_lp_residuals(&mut m, &mut lp, now).map_err(err::pm)?;
    w.u64(y);
    w.u64(n);
    w.blob(&encode_market(&m, img));
    w.blob(&encode_lp(&lp, Some(lp_img)));
    Ok(())
}

/// `market, now, yes_wins u8` → `market'`.
pub fn resolve(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (mut m, img) = r.market()?;
    let (now, yes) = (r.i64()?, r.bool()?);
    pm_amm::resolve(&mut m, now, yes).map_err(err::pm)?;
    w.blob(&encode_market(&m, img));
    Ok(())
}

/// `market, user_yes u64, user_no u64, vault u64` → `payout u64`.
pub fn claim_winnings_payout(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    let p = pm_amm::claim_winnings_payout(&m, r.u64()?, r.u64()?, r.u64()?).map_err(err::pm)?;
    w.u64(p);
    Ok(())
}

/// `amount u64` → `fee u64` (`swap.rs` `fee_of`).
pub fn fee_of(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.u64(pm_amm::fee_of(r.u64()?));
    Ok(())
}

// ------------------------------------------------------------------ fresh quotes

/// `market, now` → `price fx` (LUT spot at `now`, accrual replayed).
pub fn spot_price_lut(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    w.fx(pq::spot_price_lut(&m, r.i64()?).map_err(err::pm)?);
    Ok(())
}

/// `market, now, dir u8, want u64, guards?, max_in u64` → `amount_in u64, SwapOut,
/// avg_fill fx, price_before fx`.
pub fn quote_exact_out(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    let (now, d, want, g, max_in) = (r.i64()?, dir(r.u8()?)?, r.u64()?, r.guards_opt()?, r.u64()?);
    let q = pq::quote_exact_out(&m, now, d, want, g.as_ref(), max_in).map_err(err::quote)?;
    w.u64(q.amount_in);
    w_swap(w, &q.swap);
    w.fx(q.avg_fill);
    w.fx(q.price_before);
    Ok(())
}

/// `market, now, target fx, guards?, max_in u64` → `dir u8 (255 = no trade),
/// amount_in u64, swap? (flag + SwapOut), price_before fx, price_after fx`.
pub fn reanchor_exact(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    let (now, target, g, max_in) = (r.i64()?, r.fx()?, r.guards_opt()?, r.u64()?);
    let q = pq::reanchor_exact(&m, now, target, g.as_ref(), max_in).map_err(err::quote)?;
    w.u8(q.direction.map(|d| d as u8).unwrap_or(255));
    w.u64(q.amount_in);
    match &q.swap {
        Some(s) => {
            w.bool(true);
            w_swap(w, s);
        }
        None => w.bool(false),
    }
    w.fx(q.price_before);
    w.fx(q.price_after);
    Ok(())
}

/// `market, now, cover u64, params, p_floor fx, guards?, max_in u64` → ClaimQuote:
/// `cover, tokens, amount_in, fee_in, swap_in, tokens_out` (`u64`), `p_bar,
/// price_before, price_after` (`fx`), PremiumBreakdown, `reserve_contribution i128`.
/// `p_floor = 0` is [`airbag_math::claim_quote`].
pub fn claim_quote_floored(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    let (now, cover, params, floor, g, max_in) = (r.i64()?, r.u64()?, read_params(r)?, r.fx()?, r.guards_opt()?, r.u64()?);
    let q = premium::claim_quote_floored(&m, now, cover, &params, floor, g.as_ref(), max_in).map_err(err::claim_quote)?;
    w_claim_quote(w, &q);
    Ok(())
}

fn w_claim_quote(w: &mut Writer, q: &premium::ClaimQuote) {
    for v in [q.cover, q.tokens, q.amount_in, q.fee_in, q.swap_in, q.tokens_out] {
        w.u64(v);
    }
    w.fx(q.p_bar);
    w.fx(q.price_before);
    w.fx(q.price_after);
    w_premium(w, &q.premium);
    w.i128(q.reserve_contribution);
}

/// `cover u64, p_bar fx, p_floor fx, params` → PremiumBreakdown.
pub fn claim_premium_floored(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (cover, p, floor, params) = (r.u64()?, r.fx()?, r.fx()?, read_params(r)?);
    w_premium(w, &premium::claim_premium_floored(cover, p, floor, &params).map_err(err::math)?);
    Ok(())
}

/// `m_e4 u16, margin_bps u16, event_bps u16, gas u64` → params (the on-chain
/// `premium_params`, fee rate 1/49 rounded up).
pub fn premium_params(r: &mut Reader, w: &mut Writer) -> OpResult {
    let p = gp::premium_params(r.u16()?, r.u16()?, r.u16()?, r.u64()?).map_err(err::guard)?;
    w.fx(p.path_multiplier);
    w.fx(p.margin);
    w.fx(p.fee_rate);
    w.fx(p.event_addon);
    w.u64(p.gas);
    Ok(())
}

/// `cover, amount_in, tokens_out` (`u64`), `dstar fx`, `params` → the on-chain
/// `buy_cost`: `fee_in, swap_in` (`u64`), `p_bar, p_floor` (`fx`), PremiumBreakdown,
/// `total, loading` (`u64`).
pub fn buy_cost(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (cover, amount_in, tokens_out, dstar, params) = (r.u64()?, r.u64()?, r.u64()?, r.fx()?, read_params(r)?);
    let c = gp::buy_cost(cover, amount_in, tokens_out, dstar, &params).map_err(err::guard)?;
    w.u64(c.fee_in);
    w.u64(c.swap_in);
    w.fx(c.p_bar);
    w.fx(c.p_floor);
    w_premium(w, &c.premium);
    w.u64(c.total);
    w.u64(c.loading);
    Ok(())
}

// ------------------------------------------------------------------ pool helpers

/// `l_zero fx, tau i64` → `l_eff fx`.
pub fn l_eff(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(pool::l_eff(r.fx()?, r.i64()?).map_err(err::math)?);
    Ok(())
}

/// `p fx, l fx` → `x fx, y fx`.
pub fn reserves_from_price(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (x, y) = pool::reserves_from_price(r.fx()?, r.fx()?).map_err(err::math)?;
    w.fx(x);
    w.fx(y);
    Ok(())
}

/// `x fx, y fx, l fx` → `p fx`.
pub fn price_from_reserves(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(pool::price_from_reserves(r.fx()?, r.fx()?, r.fx()?).map_err(err::math)?);
    Ok(())
}

/// `p fx, l fx` → `V fx` (`V = L·φ(Φ⁻¹(P))`).
pub fn pool_value(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(pool::pool_value(r.fx()?, r.fx()?).map_err(err::math)?);
    Ok(())
}

/// `market, now` → `value u64` (the vault's on-chain pool-value estimate,
/// `airbag_guard::pricing::pool_value_now`).
pub fn pool_value_now(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    w.u64(gp::pool_value_now(&m, r.i64()?).map_err(err::guard)?);
    Ok(())
}

/// `value u64, shares_bits u128, total_bits u128` → `u64` (`own_pool_value`).
pub fn own_pool_value(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.u64(gp::own_pool_value(r.u64()?, r.u128()?, r.u128()?).map_err(err::guard)?);
    Ok(())
}

/// `market` → `pool_z fx, pool_price fx` (stored reserves; the buy gate's view).
pub fn pool_state(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    w.fx(gp::pool_z(&m).map_err(err::guard)?);
    w.fx(gp::pool_price(&m).map_err(err::guard)?);
    Ok(())
}

/// `p_from fx, p_to fx, l fx` → `cost fx` (manipulation cost of moving the pool).
pub fn manipulation_cost(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(pool::manipulation_cost(r.fx()?, r.fx()?, r.fx()?).map_err(err::math)?);
    Ok(())
}

// ------------------------------------------------------------------ prices

/// `kind u8, s fx, b fx, sigma fx, tau i64` → `p fx`. kind: 0 digital_below,
/// 1 digital_above, 2 digital_below_lut, 3 digital_above_lut, 4 touch_down,
/// 5 touch_up, 6 touch_down_lut, 7 touch_up_lut (`airbag_math::pricing`; the
/// digitals take σ_eff, the touches σ).
pub fn price(r: &mut Reader, w: &mut Writer) -> OpResult {
    let kind = r.u8()?;
    let (s, b, sigma, tau) = (r.fx()?, r.fx()?, r.fx()?, r.i64()?);
    let p = match kind {
        0 => mp::digital_below(s, b, sigma, tau),
        1 => mp::digital_above(s, b, sigma, tau),
        2 => mp::digital_below_lut(s, b, sigma, tau),
        3 => mp::digital_above_lut(s, b, sigma, tau),
        4 => mp::touch_down(s, b, sigma, tau),
        5 => mp::touch_up(s, b, sigma, tau),
        6 => mp::touch_down_lut(s, b, sigma, tau),
        7 => mp::touch_up_lut(s, b, sigma, tau),
        _ => return Err(err::BAD_TAG),
    }
    .map_err(err::math)?;
    w.fx(p);
    Ok(())
}

/// `p_pool fx, m fx` → `odds fx` (`min(1, 2·m·p)`).
pub fn market_touch_odds(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(mp::market_touch_odds(r.fx()?, r.fx()?).map_err(err::math)?);
    Ok(())
}

/// `kind u8, x fx` → `fx`. kind: 0 Φ, 1 φ, 2 Φ⁻¹, 3 the pm-AMM LUT Φ, 4 LUT φ,
/// 5 the clamped anchor score `anchor_z`.
pub fn normal_fn(r: &mut Reader, w: &mut Writer) -> OpResult {
    let kind = r.u8()?;
    let x = r.fx()?;
    let y = match kind {
        0 => normal::norm_cdf(x),
        1 => normal::norm_pdf(x),
        2 => normal::norm_inv_cdf(x).map_err(err::math)?,
        3 => pm_amm::cdf_lut(x),
        4 => pm_amm::phi_lut(x),
        5 => gp::anchor_z(x).map_err(err::guard)?,
        _ => return Err(err::BAD_TAG),
    };
    w.fx(y);
    Ok(())
}

/// The buy gate's D* exactly as `buy_claim` computes it:
/// `direction u8, price i64, exponent i32, barrier_e8 i64, var_bits u128,
/// smile_e4 u16, tau i64` → `dstar fx, dstar_bps u64, anchor_z fx, spot_e8 i128,
/// distance_bps u64`.
pub fn gate_dstar(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (d, price, expo, barrier_e8, var_bits, smile, tau) = (barrier_dir(r.u8()?)?, r.i64()?, r.i32()?, r.i64()?, r.u128()?, r.u16()?, r.i64()?);
    let sigma = gp::sigma_eff(var_bits, smile).map_err(err::guard)?;
    let spot = gp::price_to_fixed(price, expo).map_err(err::guard)?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(err::guard)?;
    let dstar = gp::dstar(d, spot, barrier, sigma, tau).map_err(err::guard)?;
    let spot_e8 = gpyth::price_e8(price, expo).map_err(err::guard)?;
    w.fx(dstar);
    w.u64(gp::to_bps(dstar));
    w.fx(gp::anchor_z(dstar).map_err(err::guard)?);
    w.i128(spot_e8);
    w.u64(gp::distance_bps(spot_e8, barrier_e8).map_err(err::guard)?);
    Ok(())
}

/// The format-v2 table keys of `buy_claim` / `seed_rung` / `reanchor` (docs/TABLES.md
/// V2.4): `k_e4`, `k_lo_e4`, `k_hi_e4` from a print, the barrier, `VolState.var_bits`,
/// τ and the table's `k_margin_lp_bps` (`airbag_guard::pricing::table_keys`).
pub fn table_keys(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (price, expo, barrier_e8, var_bits, tau, margin) = (r.i64()?, r.i32()?, r.i64()?, r.u128()?, r.i64()?, r.u16()?);
    let spot = gp::price_to_fixed(price, expo).map_err(err::guard)?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(err::guard)?;
    let (_, keys, _) = gp::table_keys(spot, barrier, var_bits, tau, margin).map_err(err::guard)?;
    w.u64(keys.k_e4);
    w.u64(keys.k_lo_e4);
    w.u64(keys.k_hi_e4);
    Ok(())
}

/// The buy gate's up-smile refusal (docs/TABLES.md V2.15, `SmileNotMonotone`):
/// `direction u8, price i64, exponent i32, barrier_e8 i64, var_bits u128, tau i64,
/// k_margin_lp_bps u16, s_max_e4 u16` → `refused u8` (always 0 for a down rung), from the
/// same keys and σ̂ as [`table_keys`] (`airbag_guard::pricing::up_smile_refused`).
pub fn up_smile_refused(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (d, price, expo, barrier_e8, var_bits, tau, margin, s_max) = (barrier_dir(r.u8()?)?, r.i64()?, r.i32()?, r.i64()?, r.u128()?, r.i64()?, r.u16()?, r.u16()?);
    let spot = gp::price_to_fixed(price, expo).map_err(err::guard)?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(err::guard)?;
    let (parts, keys, sigma_hat) = gp::table_keys(spot, barrier, var_bits, tau, margin).map_err(err::guard)?;
    w.bool(gp::up_smile_refused(d, &parts, sigma_hat, s_max, keys.k_lo_e4).map_err(err::guard)?);
    Ok(())
}
/// The buy gate's premium entry (docs/TABLES.md V2.19 S1, V2.20, `airbag_guard::pricing::premium_entry`):
/// `direction u8, price i64, exponent i32, barrier_e8 i64, var_bits u128, tau i64,
/// k_margin_lp_bps u16, m_e4 u16, smile_e4 u16, has_alt u8, alt_m_e4 u16, alt_smile_e4 u16`
/// (the frozen class's `table_entry` and, when `premium_alt_class` applies, the to-Monday one)
/// → `alt_m u8, alt_floor u8, m_e4 u16, smile_e4 u16, refused u8, dstar fx, dstar_bps u64,
/// dstar_frozen fx, dstar_alt fx` (`dstar_alt` 0 without an alternative): `m_e4` is the
/// premium's M and `dstar` its loading floor (V2.20: `⌈max m·D* / M⌉` with two entries),
/// `smile_e4` the smile of the entry with the larger floor loading. `buy_claim` refuses when
/// `refused`, and requires the sales band on `dstar_frozen` and `dstar_alt`.
pub fn premium_entry(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (d, price, expo, barrier_e8, var_bits, tau, margin) = (barrier_dir(r.u8()?)?, r.i64()?, r.i32()?, r.i64()?, r.u128()?, r.i64()?, r.u16()?);
    let frozen = (r.u16()?, r.u16()?);
    let (has_alt, am, as_) = (r.bool()?, r.u16()?, r.u16()?);
    let spot = gp::price_to_fixed(price, expo).map_err(err::guard)?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(err::guard)?;
    let (parts, keys, sigma_hat) = gp::table_keys(spot, barrier, var_bits, tau, margin).map_err(err::guard)?;
    let e = gp::premium_entry(d, &parts, var_bits, sigma_hat, keys.k_lo_e4, frozen, has_alt.then_some((am, as_))).map_err(err::guard)?;
    w.bool(e.alt_m);
    w.bool(e.alt_floor);
    w.u16(e.path_mult_e4);
    w.u16(e.smile_e4);
    w.bool(e.refused);
    w.fx(e.dstar);
    w.u64(gp::to_bps(e.dstar));
    w.fx(e.dstar_frozen);
    w.fx(e.dstar_alt.unwrap_or(I80F48::ZERO));
    Ok(())
}

/// `price i64, exponent i32, barrier_e8 i64` → `spot_e8 i128, distance_bps u64`
/// (|B/S − 1| for display; format v2 keys the tables by k, `table_keys`).
pub fn distance(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (price, expo, barrier_e8) = (r.i64()?, r.i32()?, r.i64()?);
    let spot_e8 = gpyth::price_e8(price, expo).map_err(err::guard)?;
    w.i128(spot_e8);
    w.u64(gp::distance_bps(spot_e8, barrier_e8).map_err(err::guard)?);
    Ok(())
}

/// The whole `buy_claim` pricing path, as the VM suite prices a buy
/// (`tests/litesvm/src/world.rs::quote` + `flows.rs::buy_with_print`):
///
/// `market, guards?, now i64, end_ts i64, cover u64, direction u8, barrier_e8 i64,
/// price i64, exponent i32, var_bits u128, m_e4 u16, dstar fx, anchor_smile_e4 u16,
/// margin_bps u16, event_bps u16, gas u64, max_dz_e4 u16, min_dstar_bps u64,
/// max_dstar_bps u64, max_in u64`
///
/// `m_e4` and `dstar` are the premium entry's ([`premium_entry`]: the bracket's largest m and
/// the D* at its largest s, or with the V2.19 S1 alternative the V2.20 M and floor
/// `⌈max m·D* / M⌉`): the loading's multiplier and floor. `anchor_smile_e4` is the anchor
/// grid's at the print's own k (`anchor_smile`, docs/TABLES.md V2.12) and prices the pool
/// band's anchor.
///
/// → `dstar fx, dstar_bps u64, anchor_z fx, pool_z fx, in_sales_band u8,
/// in_pool_band u8` (`in_sales_band` on `dstar` alone: `buy_claim` requires it on every
/// entry's D*, which [`premium_entry`] returns), ClaimQuote (as [`claim_quote_floored`]), then the replica
/// swap at `amount_in` (`SwapOut`) and the on-chain `buy_cost` of that fill:
/// `max_premium u64, loading u64`. Pass `max_premium` as the buy's argument; the
/// program refuses anything above it.
pub fn buy_quote(r: &mut Reader, w: &mut Writer) -> OpResult {
    let (m, _) = r.market()?;
    let g = r.guards_opt()?;
    let (now, end_ts, cover) = (r.i64()?, r.i64()?, r.u64()?);
    let (d, barrier_e8, price, expo) = (barrier_dir(r.u8()?)?, r.i64()?, r.i64()?, r.i32()?);
    let (var_bits, m_e4, dstar, anchor_smile_e4) = (r.u128()?, r.u16()?, r.fx()?, r.u16()?);
    let (margin_bps, event_bps, gas) = (r.u16()?, r.u16()?, r.u64()?);
    let (max_dz_e4, min_bps, max_bps, max_in) = (r.u16()?, r.u64()?, r.u64()?, r.u64()?);

    let tau = end_ts - now;
    let spot = gp::price_to_fixed(price, expo).map_err(err::guard)?;
    let barrier = gp::barrier_to_fixed(barrier_e8).map_err(err::guard)?;
    let sigma_anchor = gp::sigma_eff(var_bits, anchor_smile_e4).map_err(err::guard)?;
    let dstar_anchor = gp::dstar(d, spot, barrier, sigma_anchor, tau).map_err(err::guard)?;
    let az = gp::anchor_z(dstar_anchor).map_err(err::guard)?;
    let pz = gp::pool_z(&m).map_err(err::guard)?;
    let max_dz = gp::e4_to_fixed(max_dz_e4 as u64).map_err(err::guard)?;
    let params = gp::premium_params(m_e4, margin_bps, event_bps, gas).map_err(err::guard)?;
    w.fx(dstar);
    w.u64(gp::to_bps(dstar));
    w.fx(az);
    w.fx(pz);
    w.bool(gp::check_sales_band(dstar, min_bps, max_bps).is_ok());
    w.bool(gp::check_pool_band(pz, az, max_dz).is_ok());

    let q = premium::claim_quote_floored(&m, now, cover, &params, dstar, g.as_ref(), max_in).map_err(err::claim_quote)?;
    w_claim_quote(w, &q);
    let mut m2 = m.clone();
    let s = pm_amm::swap(&mut m2, now, Direction::UsdcToYes, q.amount_in, 2 * cover, g.as_ref()).map_err(err::pm)?;
    w_swap(w, &s);
    let c = gp::buy_cost(cover, q.amount_in, s.output, dstar, &params).map_err(err::guard)?;
    w.u64(c.total);
    w.u64(c.loading);
    Ok(())
}

// ------------------------------------------------------------------ volatility

/// `var_bits u128, s_prev i64, s_now i64, dt i64, half_life i64` → `var_bits u128`
/// (the sampler's on-chain EWMA step, `airbag_guard::pricing::ewma_update`).
pub fn ewma_update(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.u128(gp::ewma_update(r.u128()?, r.i64()?, r.i64()?, r.i64()?, r.i64()?).map_err(err::guard)?);
    Ok(())
}

/// `var fx, s_prev fx, s_now fx, dt i64, half_life i64` → `var fx`
/// (`airbag_math::vol::ewma_variance_update`).
pub fn ewma_variance_update(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(vol::ewma_variance_update(r.fx()?, r.fx()?, r.fx()?, r.i64()?, r.i64()?).map_err(err::math)?);
    Ok(())
}

/// `s_prev i64, s_now i64, dt i64, var_bits u128` → `|r|/σ√dt fx` (the 4σ breaker).
pub fn return_sigmas(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(gp::return_sigmas(r.i64()?, r.i64()?, r.i64()?, r.u128()?).map_err(err::guard)?);
    Ok(())
}

/// `var_bits u128, smile_e4 u16` → `σ_eff fx`.
pub fn sigma_eff(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.fx(gp::sigma_eff(r.u128()?, r.u16()?).map_err(err::guard)?);
    Ok(())
}

/// `sigma_bps u64` → `var_bits u128` (`init_vol`'s seed variance).
pub fn var_bits_from_sigma_bps(r: &mut Reader, w: &mut Writer) -> OpResult {
    w.u128(gp::var_bits_from_sigma_bps(r.u64()?).map_err(err::guard)?);
    Ok(())
}

/// `x fx` → `x fx` (identity; the TS wrapper's self-test of the fx codec).
pub fn echo_fx(r: &mut Reader, w: &mut Writer) -> OpResult {
    let x: I80F48 = r.fx()?;
    w.fx(x);
    Ok(())
}

/// Every op by export name (without the `ab_` prefix), for host tests and the
/// fixture generator.
pub const OPS: &[(&str, OpFn)] = &[
    ("swap", swap),
    ("accrue", accrue),
    ("deposit", deposit),
    ("withdraw", withdraw),
    ("claim_lp_residuals", claim_lp_residuals),
    ("resolve", resolve),
    ("claim_winnings_payout", claim_winnings_payout),
    ("fee_of", fee_of),
    ("spot_price_lut", spot_price_lut),
    ("quote_exact_out", quote_exact_out),
    ("reanchor_exact", reanchor_exact),
    ("claim_quote_floored", claim_quote_floored),
    ("claim_premium_floored", claim_premium_floored),
    ("premium_params", premium_params),
    ("buy_cost", buy_cost),
    ("l_eff", l_eff),
    ("reserves_from_price", reserves_from_price),
    ("price_from_reserves", price_from_reserves),
    ("pool_value", pool_value),
    ("pool_value_now", pool_value_now),
    ("own_pool_value", own_pool_value),
    ("pool_state", pool_state),
    ("manipulation_cost", manipulation_cost),
    ("price", price),
    ("market_touch_odds", market_touch_odds),
    ("normal", normal_fn),
    ("gate_dstar", gate_dstar),
    ("distance", distance),
    ("table_keys", table_keys),
    ("up_smile_refused", up_smile_refused),
    ("premium_entry", premium_entry),
    ("buy_quote", buy_quote),
    ("ewma_update", ewma_update),
    ("ewma_variance_update", ewma_variance_update),
    ("return_sigmas", return_sigmas),
    ("sigma_eff", sigma_eff),
    ("var_bits_from_sigma_bps", var_bits_from_sigma_bps),
    ("echo_fx", echo_fx),
];

