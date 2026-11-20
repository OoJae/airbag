//! Host-side copy of the deployed pm-AMM math, used to prove that an off-chain or
//! on-chain math crate can reproduce the program's outputs bit-for-bit.
//!
//! `pm_math.rs`, `lut.rs` and `accrual.rs` are vendored from
//! github.com/sparkfun-labs/pm-amm @ d5b407b6dbb83272e7dcd5b767270d5fd64786f1
//! (MIT). The program source did not change between e15f0f3 (the commit deployed
//! at mainnet slot 457,158,853) and d5b407b.
//!
//! `market.rs` mirrors the `Market` fields/helpers the math reads (state.rs), and
//! `ix_math.rs` re-implements the arithmetic of each instruction handler in the
//! same operation order (deposit_liquidity.rs, swap.rs, withdraw_liquidity.rs,
//! claim_lp_residuals.rs, state.rs helpers).

/// Error type standing in for `PmAmmError` (codes = Anchor 6000 + index).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PmAmmError {
    MarketAlreadyResolved = 6000,
    MarketExpired = 6002,
    InsufficientLiquidity = 6004,
    InsufficientOutput = 6005,
    SlippageExceeded = 6007,
    InvalidPrice = 6009,
    MathOverflow = 6010,
    NoResidualsToClaim = 6011,
    InvalidDuration = 6012,
    InvalidBudget = 6013,
    InsufficientVault = 6015,
}

pub type Result<T> = core::result::Result<T, PmAmmError>;

/// Stand-in for Anchor's `err!` used by the vendored files.
macro_rules! err {
    ($e:expr) => {
        Err($e)
    };
}

pub mod lut;
pub mod pm_math;
pub mod market;
pub mod accrual;
pub mod ix_math;
