//! Re-implementation of the arithmetic of each pm-AMM instruction handler, in the
//! same operation order as the deployed source (github.com/sparkfun-labs/pm-amm @
//! d5b407b, anchor/programs/pm_amm/src/instructions/*.rs and state.rs helpers).
//! Token CPIs and account checks are omitted; only state transitions and the
//! amounts minted/burned/transferred are computed.

use fixed::types::I80F48;

use super::accrual;
use super::market::{LpPosition, Market};
use super::pm_math::{self, SwapSide};
use super::{PmAmmError, Result};

/// swap.rs: SWAP_FEE_BPS
pub const SWAP_FEE_BPS: u64 = 200;
/// deposit_liquidity.rs: MIN_DEPOSIT
pub const MIN_DEPOSIT: u64 = 1_000;

/// swap.rs `fee_of`: amount * 200 / 10_000 in u128 (floor).
pub fn fee_of(amount: u64) -> u64 {
    ((amount as u128) * (SWAP_FEE_BPS as u128) / 10_000u128) as u64
}

/// state.rs `deposit_excess`
pub fn deposit_excess(amount: u64, dx: I80F48, dy: I80F48) -> (u64, u64) {
    let a = I80F48::from_num(amount);
    let side = |d: I80F48| (a - d).max(I80F48::ZERO).to_num::<u64>();
    (side(dx), side(dy))
}

/// state.rs `shares_for_l_zero_increment`
pub fn shares_for_l_zero_increment(
    total_shares: I80F48,
    old_l_zero: I80F48,
    l_zero_increment: I80F48,
) -> Result<I80F48> {
    if !(old_l_zero > I80F48::ZERO) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let shares = match total_shares.checked_mul(l_zero_increment) {
        Some(p) => p / old_l_zero,
        None => total_shares
            .checked_mul(l_zero_increment / old_l_zero)
            .ok_or(PmAmmError::MathOverflow)?,
    };
    if !(shares > I80F48::ZERO) {
        return Err(PmAmmError::InvalidBudget);
    }
    Ok(shares)
}

fn credit_excess(lp: &mut LpPosition, market: &mut Market, yes: u64, no: u64) {
    lp.excess_yes = lp.excess_yes.saturating_add(yes);
    lp.excess_no = lp.excess_no.saturating_add(no);
    market.unclaimed_excess_yes = market.unclaimed_excess_yes.saturating_add(yes);
    market.unclaimed_excess_no = market.unclaimed_excess_no.saturating_add(no);
}

fn take_excess(lp: &mut LpPosition, market: &mut Market) -> (u64, u64) {
    let (yes, no) = (lp.excess_yes, lp.excess_no);
    lp.excess_yes = 0;
    lp.excess_no = 0;
    market.unclaimed_excess_yes = market.unclaimed_excess_yes.saturating_sub(yes);
    market.unclaimed_excess_no = market.unclaimed_excess_no.saturating_sub(no);
    (yes, no)
}

/// Fresh (current-time) market state: what every mutative instruction sees after
/// `accrual::accrue_first(market, now)`. This is the "rescaled quote" state.
pub fn accrue(market: &mut Market, now: i64) -> Result<accrual::AccrualResult> {
    let r = accrual::compute_accrual(market, now)?;
    accrual::apply_accrual(market, &r);
    Ok(r)
}

#[derive(Debug, Clone)]
pub struct DepositOut {
    pub new_shares_bits: i128,
    pub excess_yes: u64,
    pub excess_no: u64,
}

/// deposit_liquidity.rs handler (state part). `lp` is the (possibly freshly
/// initialised, all-zero) LpPosition of the signer.
pub fn deposit(market: &mut Market, lp: &mut LpPosition, now: i64, amount: u64) -> Result<DepositOut> {
    if amount < MIN_DEPOSIT {
        return Err(PmAmmError::InvalidBudget);
    }
    if market.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if !(now < market.end_ts) {
        return Err(PmAmmError::MarketExpired);
    }
    accrual::accrue_first(market, now)?;
    let amount_fixed = I80F48::from_num(amount);
    let time_remaining = market.end_ts - now;
    let new_shares: I80F48;
    let (excess_yes, excess_no);
    if market.total_lp_shares == 0 {
        let target_price = market.initial_price_fixed();
        let l_zero = pm_math::suggest_l_zero_for_max_reserve(amount, time_remaining, target_price)?;
        let l_eff = pm_math::l_effective(l_zero, time_remaining)?;
        let (x, y) = pm_math::reserves_from_price(target_price, l_eff)?;
        new_shares = amount_fixed;
        (excess_yes, excess_no) = deposit_excess(amount, x, y);
        market.set_l_zero_fixed(l_zero);
        market.set_reserve_yes_fixed(x);
        market.set_reserve_no_fixed(y);
        market.set_total_lp_shares_fixed(amount_fixed);
    } else {
        let l_eff = market.l_effective(now)?;
        let price = pm_math::price_from_reserves(market.reserve_yes_fixed(), market.reserve_no_fixed(), l_eff)?;
        let total_shares = market.total_lp_shares_fixed();
        let l_zero_increment = pm_math::suggest_l_zero_for_max_reserve(amount, time_remaining, price)?;
        let new_l_zero = market.l_zero_fixed() + l_zero_increment;
        let new_l_eff = pm_math::l_effective(new_l_zero, time_remaining)?;
        let (x, y) = pm_math::reserves_from_price(price, new_l_eff)?;
        new_shares = shares_for_l_zero_increment(total_shares, market.l_zero_fixed(), l_zero_increment)?;
        let new_total = total_shares + new_shares;
        (excess_yes, excess_no) =
            deposit_excess(amount, x - market.reserve_yes_fixed(), y - market.reserve_no_fixed());
        market.set_l_zero_fixed(new_l_zero);
        market.set_reserve_yes_fixed(x);
        market.set_reserve_no_fixed(y);
        market.set_total_lp_shares_fixed(new_total);
    }
    // Phase 3: LP position
    let is_new = lp.shares == 0 && lp.collateral_deposited == 0;
    let old_shares = I80F48::from_bits(lp.shares as i128);
    let cum_yes = market.cum_yes_per_share_fixed();
    let cum_no = market.cum_no_per_share_fixed();
    if !is_new {
        let total = old_shares + new_shares;
        let old_cp_yes = I80F48::from_bits(lp.yes_per_share_checkpoint as i128);
        let old_cp_no = I80F48::from_bits(lp.no_per_share_checkpoint as i128);
        let new_cp_yes = (old_cp_yes * old_shares + cum_yes * new_shares) / total;
        let new_cp_no = (old_cp_no * old_shares + cum_no * new_shares) / total;
        lp.yes_per_share_checkpoint = new_cp_yes.to_bits() as u128;
        lp.no_per_share_checkpoint = new_cp_no.to_bits() as u128;
    } else {
        lp.yes_per_share_checkpoint = market.cum_yes_per_share;
        lp.no_per_share_checkpoint = market.cum_no_per_share;
    }
    lp.shares = (old_shares + new_shares).to_bits() as u128;
    lp.collateral_deposited = lp.collateral_deposited.saturating_add(amount);
    credit_excess(lp, market, excess_yes, excess_no);
    Ok(DepositOut { new_shares_bits: new_shares.to_bits(), excess_yes, excess_no })
}

/// The six `SwapDirection` variants, in IDL order (Borsh tag = index).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    UsdcToYes = 0,
    UsdcToNo = 1,
    YesToUsdc = 2,
    NoToUsdc = 3,
    YesToNo = 4,
    NoToYes = 5,
}

impl Direction {
    pub const ALL: [Direction; 6] = [
        Direction::UsdcToYes,
        Direction::UsdcToNo,
        Direction::YesToUsdc,
        Direction::NoToUsdc,
        Direction::YesToNo,
        Direction::NoToYes,
    ];
    pub fn sides(self) -> (SwapSide, SwapSide) {
        match self {
            Direction::UsdcToYes => (SwapSide::Usdc, SwapSide::Yes),
            Direction::UsdcToNo => (SwapSide::Usdc, SwapSide::No),
            Direction::YesToUsdc => (SwapSide::Yes, SwapSide::Usdc),
            Direction::NoToUsdc => (SwapSide::No, SwapSide::Usdc),
            Direction::YesToNo => (SwapSide::Yes, SwapSide::No),
            Direction::NoToYes => (SwapSide::No, SwapSide::Yes),
        }
    }
    pub fn is_usdc_in(self) -> bool {
        matches!(self, Direction::UsdcToYes | Direction::UsdcToNo)
    }
    pub fn is_usdc_out(self) -> bool {
        matches!(self, Direction::YesToUsdc | Direction::NoToUsdc)
    }
    pub fn name(self) -> &'static str {
        match self {
            Direction::UsdcToYes => "UsdcToYes",
            Direction::UsdcToNo => "UsdcToNo",
            Direction::YesToUsdc => "YesToUsdc",
            Direction::NoToUsdc => "NoToUsdc",
            Direction::YesToNo => "YesToNo",
            Direction::NoToYes => "NoToYes",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SwapOut {
    pub fee_in: u64,
    pub swap_in: u64,
    /// floor(curve output) — tokens minted (USDC-in / YES<->NO) or gross USDC out.
    pub output_u64: u64,
    pub fee_out: u64,
    /// What the user receives when `creator_usdc` is passed (net of fee).
    pub user_receives: u64,
    pub dao_cut: u64,
    pub creator_cut: u64,
    pub x_new_bits: i128,
    pub y_new_bits: i128,
    /// LUT price after the swap (I80F48 bits), as computed inside compute_swap_output.
    pub price_new_bits: i128,
}

/// Token balances the swap guards read (mint supplies and the market vault).
#[derive(Debug, Clone, Copy)]
pub struct Guards {
    pub yes_supply: u64,
    pub no_supply: u64,
    pub vault_amount: u64,
}

/// Values of the swap.rs solvency guard (fix #1), for diagnostics.
#[derive(Debug, Clone, Copy, Default)]
pub struct GuardInfo {
    pub owed_yes: u64,
    pub owed_no: u64,
    pub post_vault: u64,
}

/// swap.rs solvency guard, verbatim order: post-trade vault must cover
/// max over YES/NO of (supply + floor(reserve) + unclaimed excess).
pub fn solvency(market_after: &Market, dir: Direction, amount_in: u64, swap_in: u64, output_u64: u64, g: &Guards) -> GuardInfo {
    let (ys, ns, v) = (g.yes_supply, g.no_supply, g.vault_amount);
    let rx = market_after.reserve_yes_fixed().max(I80F48::ZERO).to_num::<u64>();
    let ry = market_after.reserve_no_fixed().max(I80F48::ZERO).to_num::<u64>();
    let (post_ys, post_ns, post_vault) = match dir {
        Direction::UsdcToYes => (ys.saturating_add(output_u64), ns, v.saturating_add(swap_in)),
        Direction::UsdcToNo => (ys, ns.saturating_add(output_u64), v.saturating_add(swap_in)),
        Direction::YesToUsdc => (ys.saturating_sub(amount_in), ns, v.saturating_sub(output_u64)),
        Direction::NoToUsdc => (ys, ns.saturating_sub(amount_in), v.saturating_sub(output_u64)),
        Direction::YesToNo => (ys.saturating_sub(amount_in), ns.saturating_add(output_u64), v),
        Direction::NoToYes => (ys.saturating_add(output_u64), ns.saturating_sub(amount_in), v),
    };
    GuardInfo {
        owed_yes: post_ys.saturating_add(rx).saturating_add(market_after.unclaimed_excess_yes),
        owed_no: post_ns.saturating_add(ry).saturating_add(market_after.unclaimed_excess_no),
        post_vault,
    }
}

/// swap.rs handler. When `guards` is given, the vault-balance and solvency
/// guards are evaluated exactly like the program (InsufficientVault = 6015).
pub fn swap(market: &mut Market, now: i64, dir: Direction, amount_in: u64, min_output: u64) -> Result<SwapOut> {
    swap_guarded(market, now, dir, amount_in, min_output, None).map(|(o, _)| o)
}

pub fn swap_guarded(
    market: &mut Market,
    now: i64,
    dir: Direction,
    amount_in: u64,
    min_output: u64,
    guards: Option<&Guards>,
) -> Result<(SwapOut, Option<GuardInfo>)> {
    if amount_in == 0 {
        return Err(PmAmmError::InvalidBudget);
    }
    let fee_in = if dir.is_usdc_in() { fee_of(amount_in) } else { 0 };
    let swap_in = amount_in.saturating_sub(fee_in);
    if swap_in == 0 {
        return Err(PmAmmError::InvalidBudget);
    }
    if market.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    if market.l_zero == 0 {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    accrual::accrue_first(market, now)?;
    let time_remaining = market.end_ts - now;
    if !(time_remaining > 0) {
        return Err(PmAmmError::MarketExpired);
    }
    let l_eff = market.l_effective(now)?;
    let (side_in, side_out) = dir.sides();
    let result = pm_math::compute_swap_output(
        market.reserve_yes_fixed(),
        market.reserve_no_fixed(),
        l_eff,
        I80F48::from_num(swap_in),
        side_in,
        side_out,
    )?;
    let output_u64 = result.output.max(I80F48::ZERO).to_num::<u64>();
    if output_u64 == 0 {
        return Err(PmAmmError::InsufficientOutput);
    }
    let fee_out = if dir.is_usdc_out() { fee_of(output_u64) } else { 0 };
    let user_receives = output_u64.saturating_sub(fee_out);
    if user_receives < min_output {
        return Err(PmAmmError::SlippageExceeded);
    }
    let mut info = None;
    if let Some(g) = guards {
        if dir.is_usdc_out() && g.vault_amount < output_u64 {
            return Err(PmAmmError::InsufficientVault);
        }
        let mut after = market.clone();
        after.set_reserve_yes_fixed(result.x_new);
        after.set_reserve_no_fixed(result.y_new);
        let gi = solvency(&after, dir, amount_in, swap_in, output_u64, g);
        if gi.post_vault < gi.owed_yes.max(gi.owed_no) {
            return Err(PmAmmError::InsufficientVault);
        }
        info = Some(gi);
    }
    market.set_reserve_yes_fixed(result.x_new);
    market.set_reserve_no_fixed(result.y_new);
    let total_fee = fee_in + fee_out;
    let dao_cut = total_fee / 2;
    let creator_cut = total_fee - dao_cut;
    Ok((SwapOut {
        fee_in,
        swap_in,
        output_u64,
        fee_out,
        user_receives,
        dao_cut,
        creator_cut,
        x_new_bits: result.x_new.to_bits(),
        y_new_bits: result.y_new.to_bits(),
        price_new_bits: result.price_new.to_bits(),
    }, info))
}

#[derive(Debug, Clone)]
pub struct WithdrawOut {
    pub yes_minted: u64,
    pub no_minted: u64,
    pub pending_yes_bits: i128,
    pub pending_no_bits: i128,
    pub closes_position: bool,
}

/// withdraw_liquidity.rs handler. NOTE: `shares_to_burn_bits` is the raw I80F48
/// bit pattern (the instruction arg is `u128` reinterpreted with from_bits).
pub fn withdraw(market: &mut Market, lp: &mut LpPosition, now: i64, shares_to_burn_bits: u128) -> Result<WithdrawOut> {
    if market.resolved {
        return Err(PmAmmError::MarketAlreadyResolved);
    }
    accrual::accrue_first(market, now)?;
    let lp_shares = I80F48::from_bits(lp.shares as i128);
    let burn_shares = I80F48::from_bits(shares_to_burn_bits as i128);
    if !(burn_shares > I80F48::ZERO) {
        return Err(PmAmmError::InvalidBudget);
    }
    if !(burn_shares <= lp_shares) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let total_shares = market.total_lp_shares_fixed();
    if !(total_shares > I80F48::ZERO) {
        return Err(PmAmmError::InsufficientLiquidity);
    }
    let (pending_yes, pending_no) = accrual::compute_lp_pending(
        lp_shares,
        I80F48::from_bits(lp.yes_per_share_checkpoint as i128),
        I80F48::from_bits(lp.no_per_share_checkpoint as i128),
        market.cum_yes_per_share_fixed(),
        market.cum_no_per_share_fixed(),
    );
    let fraction = burn_shares / total_shares;
    let x = market.reserve_yes_fixed();
    let y = market.reserve_no_fixed();
    let yes_from_pool = x * fraction;
    let no_from_pool = y * fraction;
    let total_yes = pending_yes + yes_from_pool;
    let total_no = pending_no + no_from_pool;
    let (excess_yes, excess_no) = take_excess(lp, market);
    let yes_u64 = total_yes.max(I80F48::ZERO).to_num::<u64>().saturating_add(excess_yes);
    let no_u64 = total_no.max(I80F48::ZERO).to_num::<u64>().saturating_add(excess_no);
    market.set_reserve_yes_fixed(x - yes_from_pool);
    market.set_reserve_no_fixed(y - no_from_pool);
    market.set_total_lp_shares_fixed(total_shares - burn_shares);
    let old_l_zero = market.l_zero_fixed();
    let remaining_fraction = (total_shares - burn_shares) / total_shares;
    market.set_l_zero_fixed(old_l_zero * remaining_fraction);
    lp.shares = (lp_shares - burn_shares).to_bits() as u128;
    lp.yes_per_share_checkpoint = market.cum_yes_per_share;
    lp.no_per_share_checkpoint = market.cum_no_per_share;
    Ok(WithdrawOut {
        yes_minted: yes_u64,
        no_minted: no_u64,
        pending_yes_bits: pending_yes.to_bits(),
        pending_no_bits: pending_no.to_bits(),
        closes_position: lp.shares == 0,
    })
}

/// claim_lp_residuals.rs handler.
pub fn claim_lp_residuals(market: &mut Market, lp: &mut LpPosition, now: i64) -> Result<(u64, u64)> {
    accrual::accrue_first(market, now)?;
    let shares = I80F48::from_bits(lp.shares as i128);
    let (pending_yes, pending_no) = accrual::compute_lp_pending(
        shares,
        I80F48::from_bits(lp.yes_per_share_checkpoint as i128),
        I80F48::from_bits(lp.no_per_share_checkpoint as i128),
        market.cum_yes_per_share_fixed(),
        market.cum_no_per_share_fixed(),
    );
    let (excess_yes, excess_no) = take_excess(lp, market);
    let yes_u64 = pending_yes.max(I80F48::ZERO).to_num::<u64>().saturating_add(excess_yes);
    let no_u64 = pending_no.max(I80F48::ZERO).to_num::<u64>().saturating_add(excess_no);
    if !(yes_u64 > 0 || no_u64 > 0) {
        return Err(PmAmmError::NoResidualsToClaim);
    }
    lp.yes_per_share_checkpoint = market.cum_yes_per_share;
    lp.no_per_share_checkpoint = market.cum_no_per_share;
    Ok((yes_u64, no_u64))
}

/// resolve_market.rs handler (state part; authority/expiry/group checks omitted).
pub fn resolve(market: &mut Market, now: i64, yes_wins: bool) -> Result<()> {
    accrual::accrue_first(market, now)?;
    market.resolved = true;
    market.winning_side = if yes_wins { 1 } else { 2 };
    Ok(())
}

/// Spot YES price the way swap.rs reports it after a trade (LUT CDF of (y-x)/L_eff),
/// evaluated on a freshly accrued copy of the market at `now`.
pub fn fresh_price_lut(market: &Market, now: i64) -> Result<I80F48> {
    let mut m = market.clone();
    accrual::accrue_first(&mut m, now)?;
    let l_eff = m.l_effective(now)?;
    Ok(super::lut::cdf_lut((m.reserve_no_fixed() - m.reserve_yes_fixed()) / l_eff))
}
