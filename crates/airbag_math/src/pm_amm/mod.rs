//! Bit-exact replica of the deployed PREDICT pm-AMM math.
//!
//! Program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, ELF sha256
//! `cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457` (mainnet
//! ProgramData, last deploy slot 457,158,853), source
//! github.com/sparkfun-labs/pm-amm @ d5b407b6dbb83272e7dcd5b767270d5fd64786f1
//! (`anchor/programs/pm_amm/src`, MIT). Provenance: `spikes/pm-amm/INTERFACE.md` §1.
//!
//! * [`math`](self) primitives (`pm_math.rs`): `exp_fixed`, `sqrt_fixed`, `ln_fixed`,
//!   `erf_fixed` (Abramowitz–Stegun 7.1.26), `phi_fixed`, `capital_phi_fixed`,
//!   `capital_phi_inv_fixed` (Acklam + 2 Newton steps), the LUT φ/Φ, the pool
//!   functions and the swap curve. Vendored with the arithmetic unchanged.
//! * The LUT (`lut.rs`) evaluates cubic Hermite interpolation in `f64` upstream; here
//!   it runs on [`crate::sf64`], an integer port of IEEE-754 binary64 that rounds every
//!   operation exactly like the program's soft-float.
//! * [`accrue`], [`swap`], [`deposit`], [`withdraw`], [`claim_lp_residuals`],
//!   [`resolve`]: the handlers' arithmetic in source order (fees, floors, the
//!   solvency guard), checked against the upstream handlers at the commit above.
//! * [`quote`]: fresh (accrued-to-now) exact quotes, exact-output search and an exact
//!   re-anchor search.
//!
//! `tests/golden.rs` replays all 109 golden vectors recorded from the deployed
//! bytecode in LiteSVM (and the 180 first-deposit-gap outcomes) and requires every
//! state field, amount and price to match bit for bit.

#![allow(clippy::module_inception)]

/// Stand-in for Anchor's `err!` in the vendored files.
macro_rules! err {
    ($e:expr) => {
        Err($e)
    };
}

pub(crate) mod accrual;
mod ix;
pub(crate) mod lut;
mod lut_tables;
pub(crate) mod math;
pub mod quote;
mod state;

// Path shims so the vendored `accrual.rs` compiles verbatim (`super::pm_math`,
// `super::market::Market`).
use self::math as pm_math;
mod market {
    pub(crate) use super::state::MarketState as Market;
}

pub use ix::{
    accrue, claim_lp_residuals, claim_winnings_payout, deposit, fee_of, resolve, solvency,
    swap, withdraw, AccrualOut, DepositOut, GuardInfo, Guards, SwapOut, WithdrawOut,
    MIN_DEPOSIT, SWAP_FEE_BPS,
};
pub use state::{lp_offsets, market_offsets, DecodeError, Direction, LpPosition, MarketState};

use crate::fx::{fx, raw};
use fixed::types::I80F48;

/// Errors of the pm-AMM program that its math can raise (Anchor custom codes,
/// `6000 + index` in `errors.rs`; `spikes/pm-amm/INTERFACE.md` Appendix B).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum PmAmmError {
    /// 6000
    MarketAlreadyResolved = 6000,
    /// 6001
    MarketNotResolved = 6001,
    /// 6002
    MarketExpired = 6002,
    /// 6003
    MarketNotExpired = 6003,
    /// 6004
    InsufficientLiquidity = 6004,
    /// 6005
    InsufficientOutput = 6005,
    /// 6006
    InsufficientBalance = 6006,
    /// 6007
    SlippageExceeded = 6007,
    /// 6009
    InvalidPrice = 6009,
    /// 6010
    MathOverflow = 6010,
    /// 6011
    NoResidualsToClaim = 6011,
    /// 6012
    InvalidDuration = 6012,
    /// 6013
    InvalidBudget = 6013,
    /// 6015
    InsufficientVault = 6015,
}

impl PmAmmError {
    /// The Anchor custom error code.
    pub const fn code(self) -> u32 {
        self as u32
    }
}

/// Result alias of the replica.
pub type Result<T> = core::result::Result<T, PmAmmError>;

// ---------------------------------------------------------------------------
// Public wrappers of the vendored primitives (I80F48 in, I80F48 out).
// ---------------------------------------------------------------------------

/// `exp_fixed` (Taylor with range halving; 0 below −20, error above 20).
pub fn exp_fixed(x: I80F48) -> Result<I80F48> {
    math::exp_fixed(fx(x)).map(raw)
}
/// `sqrt_fixed` (Newton, stops at |Δ| < 10⁻¹³).
pub fn sqrt_fixed(x: I80F48) -> Result<I80F48> {
    math::sqrt_fixed(fx(x)).map(raw)
}
/// `ln_fixed` (atanh series after scaling into [0.5, 2]).
pub fn ln_fixed(x: I80F48) -> Result<I80F48> {
    math::ln_fixed(fx(x)).map(raw)
}
/// `erf_fixed` (Abramowitz–Stegun 7.1.26, max error 1.5·10⁻⁷).
pub fn erf_fixed(x: I80F48) -> Result<I80F48> {
    math::erf_fixed(fx(x)).map(raw)
}
/// `phi_fixed`: φ(z), 0 for |z| > 8.
pub fn phi_fixed(z: I80F48) -> Result<I80F48> {
    math::phi_fixed(fx(z)).map(raw)
}
/// `capital_phi_fixed`: Φ(z) via `erf_fixed`.
pub fn capital_phi_fixed(z: I80F48) -> Result<I80F48> {
    math::capital_phi_fixed(fx(z)).map(raw)
}
/// `capital_phi_inv_fixed`: Acklam + 2 Newton steps; `InvalidPrice` outside [0.0001, 0.9999].
pub fn capital_phi_inv_fixed(p: I80F48) -> Result<I80F48> {
    math::capital_phi_inv_fixed(fx(p)).map(raw)
}
/// The LUT tables as binary64 bit patterns `(PHI_LUT, CDF_LUT)` (for tests and tools).
#[doc(hidden)]
pub fn lut_table_bits() -> (&'static [u64; 2049], &'static [u64; 2049]) {
    (&lut_tables::PHI_LUT_BITS, &lut_tables::CDF_LUT_BITS)
}

/// LUT φ(z) (cubic Hermite on 2,049 points, bit-exact with the program's f64 path).
pub fn phi_lut(z: I80F48) -> I80F48 {
    raw(lut::phi_lut(fx(z)))
}
/// LUT Φ(z) (cubic Hermite; exactly 0 at z ≤ −6 and 1 at z ≥ 6).
pub fn cdf_lut(z: I80F48) -> I80F48 {
    raw(lut::cdf_lut(fx(z)))
}
/// `L_eff = L_0 · sqrt_fixed(T − t)`; `InvalidDuration` when `T − t ≤ 0`.
pub fn l_effective(l_zero: I80F48, time_remaining_secs: i64) -> Result<I80F48> {
    math::l_effective(fx(l_zero), time_remaining_secs).map(raw)
}
/// `(x, y) = L·(uP + φ(u) − u, uP + φ(u))`, `u = Φ⁻¹(P)` (program functions).
pub fn reserves_from_price(price: I80F48, l_eff: I80F48) -> Result<(I80F48, I80F48)> {
    math::reserves_from_price(fx(price), fx(l_eff)).map(|(x, y)| (raw(x), raw(y)))
}
/// `P = Φ_erf((y − x)/L)`.
pub fn price_from_reserves(x: I80F48, y: I80F48, l_eff: I80F48) -> Result<I80F48> {
    math::price_from_reserves(fx(x), fx(y), fx(l_eff)).map(raw)
}
/// `V = L · φ(Φ⁻¹(P))`.
pub fn pool_value(price: I80F48, l_eff: I80F48) -> Result<I80F48> {
    math::pool_value(fx(price), fx(l_eff)).map(raw)
}
/// `L_0 = budget / (max(c_x, c_y) · sqrt(T))`, the first-deposit calibration.
pub fn suggest_l_zero_for_max_reserve(
    budget: u64,
    duration_secs: i64,
    target_price: I80F48,
) -> Result<I80F48> {
    math::suggest_l_zero_for_max_reserve(budget, duration_secs, fx(target_price)).map(raw)
}

/// Raw curve result of [`compute_swap_output`] (before floors, fees and guards).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CurveResult {
    /// Gross output (tokens, or USDC for USDC-out directions).
    pub output: I80F48,
    /// New YES reserve.
    pub x_new: I80F48,
    /// New NO reserve.
    pub y_new: I80F48,
    /// LUT price after the trade.
    pub price_new: I80F48,
}

/// `compute_swap_output` on explicit reserves (`x`, `y` must already be accrued to the
/// clock that `l_eff` belongs to).
pub fn compute_swap_output(
    x: I80F48,
    y: I80F48,
    l_eff: I80F48,
    delta_in: I80F48,
    dir: Direction,
) -> Result<CurveResult> {
    let (si, so) = dir.sides();
    let r = math::compute_swap_output(fx(x), fx(y), fx(l_eff), fx(delta_in), si, so)?;
    Ok(CurveResult {
        output: raw(r.output),
        x_new: raw(r.x_new),
        y_new: raw(r.y_new),
        price_new: raw(r.price_new),
    })
}
