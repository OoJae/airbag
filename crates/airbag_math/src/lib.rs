//! # airbag_math
//!
//! Deterministic fixed-point math for Airbag (pay-on-touch claims built on the PREDICT
//! pm-AMM). `no_std`, no floating point outside tests, no `unsafe`.
//!
//! Every real-valued argument and result is an [`I80F48`] (`fixed` 1.28.0, the pm-AMM's
//! own number format); token amounts are `u64` base units; times are `i64` seconds.
//!
//! | module | what |
//! |---|---|
//! | [`elem`] | `exp`, `ln`, `sqrt` (≤ 1 ulp) |
//! | [`normal`] | `norm_pdf`, `norm_cdf` (Hart 5666), `norm_inv_cdf` (AS 241) |
//! | [`pricing`] | total vol, `d1`/`d2`, the close-below digital D*, reflection touch prices |
//! | [`premium`] | the claim premium `π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g`, exact claim quotes, the anchor-floored variants |
//! | [`pool`] | reserves ↔ price, pool value, price impact, rescale, manipulation cost, re-anchor, bands |
//! | [`vol`] | EWMA variance sampler, return-in-sigmas breaker |
//! | [`pm_amm`] | bit-exact replica of the deployed pm-AMM math: primitives, LUT, accrual, swap, deposit, withdraw, fresh quotes |
//! | [`sf64`] | integer IEEE-754 binary64 (the pm-AMM's LUT runs in `f64`) |
//! | [`opcount`] | operation counters and a CU proxy (feature `opcount`) |
//!
//! Accuracy, CU notes and the evidence for bit-exactness are in the crate README.

#![no_std]
#![forbid(unsafe_code)]
#![warn(missing_docs)]
#![cfg_attr(not(test), deny(clippy::float_arithmetic, clippy::float_cmp))]

#[cfg(any(test, feature = "opcount"))]
extern crate std;

pub mod elem;
pub mod error;
mod fx;
pub mod normal;
pub mod opcount;
pub mod pm_amm;
pub mod pool;
pub mod premium;
pub mod pricing;
pub mod sf64;
pub mod vol;

pub use elem::{exp, ln, sqrt};
pub use error::MathError;
pub use fixed::types::I80F48;
pub use normal::{norm_cdf, norm_inv_cdf, norm_pdf};
pub use premium::{
    claim_premium, claim_premium_floored, claim_quote, claim_quote_floored, ClaimQuote, PremiumBreakdown, PremiumParams,
};
pub use pricing::{d1_d2, digital_above, digital_below, total_vol, touch_down, touch_up};

#[cfg(test)]
mod tests_internal;
