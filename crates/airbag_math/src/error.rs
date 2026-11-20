//! Error type of the Airbag math (the pm-AMM replica has its own, [`crate::pm_amm::PmAmmError`]).

/// Why a math function refused its input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MathError {
    /// The input is outside the function's mathematical domain
    /// (e.g. `ln(x ≤ 0)`, `Φ⁻¹(p ∉ (0, 1))`, a non-positive price).
    Domain,
    /// The result (or an intermediate) does not fit the fixed-point format.
    Overflow,
    /// A parameter violates a documented precondition
    /// (e.g. negative volatility or time, `m < 1`, a fee rate ≥ 1).
    InvalidInput,
}

impl core::fmt::Display for MathError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            MathError::Domain => "input outside the function's domain",
            MathError::Overflow => "fixed-point overflow",
            MathError::InvalidInput => "invalid parameter",
        })
    }
}
