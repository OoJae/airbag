//! Operation counters and the compute-unit (CU) proxy.
//!
//! With the `opcount` feature (host analysis only; it pulls in `std` for a
//! thread-local), every arithmetic operation inside this crate bumps a counter.
//! Without the feature, the counters compile to nothing and [`snapshot`] returns zeros.
//!
//! The counters feed [`Counts::cu_proxy`], a linear model whose weights were fitted
//! (non-negative least squares, `scripts/fit_cu.py`) on the deployed pm-AMM's
//! **measured** compute units for the golden vectors in `tests/data/pm_amm_golden.json`
//! (same `fixed` 1.28.0 arithmetic, executed as SBF bytecode in LiteSVM). The program's
//! fixed overhead (account deserialisation, token CPIs, logs) is an intercept of the
//! fit and is *not* part of the proxy, which estimates only the math. Treat it as a
//! rough guide (README, "CU notes"), not a measurement.

/// Operation classes that are counted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    /// Fixed-point multiply (I80F48 or I32F96): 256-bit product and shift inside `fixed`.
    FxMul,
    /// Fixed-point divide (I80F48 or I32F96): 256-by-128-bit division inside `fixed`.
    FxDiv,
    /// Fixed-point add, subtract or negate (128-bit).
    FxAdd,
    /// Bit-exact square root (`fixed`'s `sqrt`, digit by digit).
    FxSqrt,
    /// Raw 128-bit integer multiply (the pm-AMM's `mul_q48` does four per call).
    WideMul,
    /// Raw 128-bit integer divide.
    WideDiv,
    /// Soft-float binary64 add or subtract.
    SfAdd,
    /// Soft-float binary64 multiply.
    SfMul,
    /// Soft-float conversion between I80F48 and binary64.
    SfCvt,
}

/// A snapshot of the counters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    /// [`Op::FxMul`]
    pub fx_mul: u64,
    /// [`Op::FxDiv`]
    pub fx_div: u64,
    /// [`Op::FxAdd`]
    pub fx_add: u64,
    /// [`Op::FxSqrt`]
    pub fx_sqrt: u64,
    /// [`Op::WideMul`]
    pub wide_mul: u64,
    /// [`Op::WideDiv`]
    pub wide_div: u64,
    /// [`Op::SfAdd`]
    pub sf_add: u64,
    /// [`Op::SfMul`]
    pub sf_mul: u64,
    /// [`Op::SfCvt`]
    pub sf_cvt: u64,
}

/// CU weights of the proxy, per operation class. Order: fx_mul, fx_div, fx_add, fx_sqrt,
/// wide_mul, wide_div, sf_add, sf_mul, sf_cvt.
///
/// Fitted by `scripts/fit_cu.py` (non-negative least squares with one intercept per
/// instruction class) on 106 instructions of `tests/data/pm_amm_golden.json`: R² = 1.0000,
/// median relative residual 0.15 %, max 2.72 %. `fx_add` and `wide_mul` came out at 0
/// (negligible next to multiplies and divides; collinear in the data). `fx_sqrt` and
/// `wide_div` never occur in the pm-AMM, so they are **not calibrated** and count 0 here;
/// the per-function table lists their counts separately. The soft-float weight is the
/// pm-AMM's compiler-builtins soft-float, not this crate's [`crate::sf64`].
pub const CU_WEIGHTS: [u64; 9] = [1387, 2172, 0, 0, 0, 0, 135, 135, 135];

impl Counts {
    /// All zeros.
    pub const ZERO: Counts = Counts {
        fx_mul: 0,
        fx_div: 0,
        fx_add: 0,
        fx_sqrt: 0,
        wide_mul: 0,
        wide_div: 0,
        sf_add: 0,
        sf_mul: 0,
        sf_cvt: 0,
    };

    /// The counters as an array in [`CU_WEIGHTS`] order.
    pub const fn as_array(&self) -> [u64; 9] {
        [
            self.fx_mul,
            self.fx_div,
            self.fx_add,
            self.fx_sqrt,
            self.wide_mul,
            self.wide_div,
            self.sf_add,
            self.sf_mul,
            self.sf_cvt,
        ]
    }

    /// Total number of counted operations.
    pub fn total(&self) -> u64 {
        self.as_array().iter().sum()
    }

    /// Rough compute-unit estimate of the counted math: `Σ weight × count`.
    pub fn cu_proxy(&self) -> u64 {
        self.as_array()
            .iter()
            .zip(CU_WEIGHTS.iter())
            .map(|(c, w)| c.saturating_mul(*w))
            .fold(0u64, |a, b| a.saturating_add(b))
    }

    /// Element-wise difference `self − earlier` (saturating).
    pub fn since(&self, earlier: &Counts) -> Counts {
        Counts {
            fx_mul: self.fx_mul.saturating_sub(earlier.fx_mul),
            fx_div: self.fx_div.saturating_sub(earlier.fx_div),
            fx_add: self.fx_add.saturating_sub(earlier.fx_add),
            fx_sqrt: self.fx_sqrt.saturating_sub(earlier.fx_sqrt),
            wide_mul: self.wide_mul.saturating_sub(earlier.wide_mul),
            wide_div: self.wide_div.saturating_sub(earlier.wide_div),
            sf_add: self.sf_add.saturating_sub(earlier.sf_add),
            sf_mul: self.sf_mul.saturating_sub(earlier.sf_mul),
            sf_cvt: self.sf_cvt.saturating_sub(earlier.sf_cvt),
        }
    }

    #[cfg_attr(not(feature = "opcount"), allow(dead_code))]
    fn bumped(mut self, op: Op) -> Counts {
        let c = match op {
            Op::FxMul => &mut self.fx_mul,
            Op::FxDiv => &mut self.fx_div,
            Op::FxAdd => &mut self.fx_add,
            Op::FxSqrt => &mut self.fx_sqrt,
            Op::WideMul => &mut self.wide_mul,
            Op::WideDiv => &mut self.wide_div,
            Op::SfAdd => &mut self.sf_add,
            Op::SfMul => &mut self.sf_mul,
            Op::SfCvt => &mut self.sf_cvt,
        };
        *c = c.saturating_add(1);
        self
    }
}

/// `true` when the crate was built with the `opcount` feature.
pub const fn enabled() -> bool {
    cfg!(feature = "opcount")
}

#[cfg(feature = "opcount")]
mod imp {
    use super::{Counts, Op};
    use core::cell::Cell;

    std::thread_local! {
        static COUNTS: Cell<Counts> = const { Cell::new(Counts::ZERO) };
    }

    #[inline]
    pub(crate) fn bump(op: Op) {
        COUNTS.with(|c| c.set(c.get().bumped(op)));
    }

    /// Current counters of this thread.
    pub fn snapshot() -> Counts {
        COUNTS.with(|c| c.get())
    }

    /// Reset this thread's counters to zero.
    pub fn reset() {
        COUNTS.with(|c| c.set(Counts::ZERO));
    }
}

#[cfg(not(feature = "opcount"))]
mod imp {
    use super::{Counts, Op};

    #[inline(always)]
    pub(crate) fn bump(_op: Op) {}

    /// Current counters (always zero without the `opcount` feature).
    pub fn snapshot() -> Counts {
        Counts::ZERO
    }

    /// No-op without the `opcount` feature.
    pub fn reset() {}
}

pub(crate) use imp::bump;
pub use imp::{reset, snapshot};

/// Run `f` and return its result together with the operations it performed.
pub fn measure<R>(f: impl FnOnce() -> R) -> (R, Counts) {
    let before = snapshot();
    let r = f();
    (r, snapshot().since(&before))
}
