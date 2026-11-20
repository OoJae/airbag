//! Internal fixed-point types.
//!
//! * [`Fx`]: `I80F48` (signed, 48 fractional bits), the pm-AMM's number format and the
//!   format of every public real-valued argument and result of this crate.
//! * [`Fx96`]: `I32F96` (signed, 96 fractional bits, |x| < 2^31), the working
//!   precision of the high-accuracy kernels (exp/ln cores, the Φ and Φ⁻¹ rational
//!   functions, d1/d2). Both use the same `fixed` 1.28.0 wide multiply and divide.
//!
//! Without the `opcount` feature both are plain type aliases of the `fixed` types, so
//! the arithmetic is exactly the `fixed` crate's. With `opcount` they are transparent
//! newtypes whose operators delegate to the same `fixed` operations (bit-identical
//! results) and bump the counters in [`crate::opcount`].

#![allow(dead_code)]

#[cfg(not(feature = "opcount"))]
mod plain {
    use fixed::types::{I32F96, I80F48};

    pub(crate) type Fx = I80F48;
    pub(crate) type Fx96 = I32F96;

    #[inline(always)]
    pub(crate) const fn fx(x: I80F48) -> Fx {
        x
    }
    #[inline(always)]
    pub(crate) const fn raw(x: Fx) -> I80F48 {
        x
    }
}

#[cfg(not(feature = "opcount"))]
pub(crate) use plain::{fx, raw, Fx, Fx96};

#[cfg(feature = "opcount")]
mod counted {
    use crate::opcount::{bump, Op};
    use core::ops::{Add, Div, Mul, Neg, Sub};
    use fixed::traits::{FromFixed, ToFixed};
    use fixed::types::{I32F96, I80F48};

    macro_rules! counted_fixed {
        ($Name:ident, $Inner:ty) => {
            /// Counted transparent wrapper (feature `opcount`).
            #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
            #[repr(transparent)]
            pub(crate) struct $Name(pub(crate) $Inner);

            #[allow(dead_code)]
            impl $Name {
                pub const ZERO: $Name = $Name(<$Inner>::ZERO);
                pub const ONE: $Name = $Name(<$Inner>::ONE);
                pub const MAX: $Name = $Name(<$Inner>::MAX);
                pub const MIN: $Name = $Name(<$Inner>::MIN);
                pub const DELTA: $Name = $Name(<$Inner>::DELTA);

                #[inline(always)]
                pub const fn lit(s: &str) -> $Name {
                    $Name(<$Inner>::lit(s))
                }
                #[inline(always)]
                pub const fn from_bits(b: i128) -> $Name {
                    $Name(<$Inner>::from_bits(b))
                }
                #[inline(always)]
                pub const fn to_bits(self) -> i128 {
                    self.0.to_bits()
                }
                #[inline(always)]
                pub fn from_num<Src: ToFixed>(src: Src) -> $Name {
                    $Name(<$Inner>::from_num(src))
                }
                #[inline(always)]
                pub fn to_num<Dst: FromFixed>(self) -> Dst {
                    self.0.to_num()
                }
                #[inline(always)]
                pub fn checked_mul(self, r: $Name) -> Option<$Name> {
                    bump(Op::FxMul);
                    self.0.checked_mul(r.0).map($Name)
                }
                #[inline(always)]
                pub fn checked_div(self, r: $Name) -> Option<$Name> {
                    bump(Op::FxDiv);
                    self.0.checked_div(r.0).map($Name)
                }
                #[inline(always)]
                pub fn checked_add(self, r: $Name) -> Option<$Name> {
                    bump(Op::FxAdd);
                    self.0.checked_add(r.0).map($Name)
                }
                #[inline(always)]
                pub fn checked_sub(self, r: $Name) -> Option<$Name> {
                    bump(Op::FxAdd);
                    self.0.checked_sub(r.0).map($Name)
                }
                #[inline(always)]
                pub fn sqrt(self) -> $Name {
                    bump(Op::FxSqrt);
                    $Name(self.0.sqrt())
                }
                #[inline(always)]
                pub fn checked_sqrt(self) -> Option<$Name> {
                    bump(Op::FxSqrt);
                    self.0.checked_sqrt().map($Name)
                }
                #[inline(always)]
                pub fn abs(self) -> $Name {
                    bump(Op::FxAdd);
                    $Name(self.0.abs())
                }
                #[inline(always)]
                pub fn checked_abs(self) -> Option<$Name> {
                    bump(Op::FxAdd);
                    self.0.checked_abs().map($Name)
                }
                #[inline(always)]
                pub fn checked_round(self) -> Option<$Name> {
                    bump(Op::FxAdd);
                    self.0.checked_round().map($Name)
                }
                #[inline(always)]
                pub fn checked_ceil(self) -> Option<$Name> {
                    bump(Op::FxAdd);
                    self.0.checked_ceil().map($Name)
                }
                #[inline(always)]
                pub fn checked_floor(self) -> Option<$Name> {
                    self.0.checked_floor().map($Name)
                }
                #[inline(always)]
                pub fn checked_to_num<Dst: FromFixed>(self) -> Option<Dst> {
                    self.0.checked_to_num()
                }
                #[inline(always)]
                pub fn checked_from_num<Src: ToFixed>(src: Src) -> Option<$Name> {
                    <$Inner>::checked_from_num(src).map($Name)
                }
                #[inline(always)]
                pub const fn is_negative(self) -> bool {
                    self.0.is_negative()
                }
                #[inline(always)]
                pub const fn is_positive(self) -> bool {
                    self.0.is_positive()
                }
                #[inline(always)]
                pub const fn is_zero(self) -> bool {
                    self.0.is_zero()
                }
            }

            impl Add for $Name {
                type Output = $Name;
                #[inline(always)]
                fn add(self, r: $Name) -> $Name {
                    bump(Op::FxAdd);
                    $Name(self.0 + r.0)
                }
            }
            impl Sub for $Name {
                type Output = $Name;
                #[inline(always)]
                fn sub(self, r: $Name) -> $Name {
                    bump(Op::FxAdd);
                    $Name(self.0 - r.0)
                }
            }
            impl Mul for $Name {
                type Output = $Name;
                #[inline(always)]
                fn mul(self, r: $Name) -> $Name {
                    bump(Op::FxMul);
                    $Name(self.0 * r.0)
                }
            }
            impl Div for $Name {
                type Output = $Name;
                #[inline(always)]
                fn div(self, r: $Name) -> $Name {
                    bump(Op::FxDiv);
                    $Name(self.0 / r.0)
                }
            }
            impl Neg for $Name {
                type Output = $Name;
                #[inline(always)]
                fn neg(self) -> $Name {
                    bump(Op::FxAdd);
                    $Name(-self.0)
                }
            }
        };
    }

    counted_fixed!(Fx, I80F48);
    counted_fixed!(Fx96, I32F96);

    #[inline(always)]
    pub(crate) const fn fx(x: I80F48) -> Fx {
        Fx(x)
    }
    #[inline(always)]
    pub(crate) const fn raw(x: Fx) -> I80F48 {
        x.0
    }
}

#[cfg(feature = "opcount")]
pub(crate) use counted::{fx, raw, Fx, Fx96};

/// Widen an I80F48 value to I32F96 (exact). `None` when |x| ≥ 2^31.
///
/// The range is symmetric on purpose: `x = −2^31` would widen to `I32F96::MIN`, whose
/// `abs()` and negation overflow (a panic in debug builds; in release builds
/// `norm_cdf(−2^31)` returned −1.11 and `norm_pdf(−2^31)` returned φ(0)).
#[inline]
pub(crate) fn widen(x: Fx) -> Option<Fx96> {
    let b = x.to_bits();
    // |x| < 2^31  <=>  |bits| < 2^79
    if b <= -(1i128 << 79) || b >= (1i128 << 79) {
        return None;
    }
    Some(Fx96::from_bits(b << 48))
}

/// Widen a non-negative integer (≤ 2^31 − 1) to I32F96.
#[inline]
pub(crate) fn widen_int(n: i64) -> Option<Fx96> {
    if n >= (1i64 << 31) || n <= -(1i64 << 31) {
        return None;
    }
    Some(Fx96::from_bits((n as i128) << 96))
}

/// Round an I32F96 value to I80F48, to nearest with ties to even.
#[inline]
pub(crate) fn narrow(x: Fx96) -> Fx {
    Fx::from_bits(shr_round_even(x.to_bits(), 48))
}

/// Round an I32F96 value down (toward −∞) to I80F48.
#[inline]
pub(crate) fn narrow_floor(x: Fx96) -> Fx {
    Fx::from_bits(x.to_bits() >> 48)
}

/// `round(v / 2^sh)` to nearest, ties to even, for `0 < sh < 127`.
#[inline]
pub(crate) const fn shr_round_even(v: i128, sh: u32) -> i128 {
    let q = v >> sh; // floor
    let rem = v - (q << sh); // 0 <= rem < 2^sh
    let half = 1i128 << (sh - 1);
    if rem > half || (rem == half && (q & 1) == 1) {
        q + 1
    } else {
        q
    }
}

/// `round(v / 2^sh)` to nearest, ties to even, for unsigned `v` and `0 < sh < 128`.
#[inline]
pub(crate) const fn shr_round_even_u(v: u128, sh: u32) -> u128 {
    let q = v >> sh;
    let rem = v - (q << sh);
    let half = 1u128 << (sh - 1);
    if rem > half || (rem == half && (q & 1) == 1) {
        q + 1
    } else {
        q
    }
}
