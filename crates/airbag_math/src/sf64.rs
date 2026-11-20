//! Integer-only IEEE-754 binary64 arithmetic (round to nearest, ties to even).
//!
//! The deployed pm-AMM evaluates its φ/Φ lookup tables in `f64` (`lut.rs`); on SBF the
//! compiler lowers that to soft-float (compiler-builtins), on a host it is IEEE
//! hardware, and both round every operation correctly. To reproduce those results
//! bit-for-bit without floating point, this module implements, on raw `u64` bit
//! patterns, exactly the operations the LUT needs:
//!
//! * `add`, `sub`, `mul`, `neg` (IEEE-754 round-to-nearest-even, subnormals included);
//! * comparisons, `clamp` and `max(x, 0.0)` with Rust `f64` semantics;
//! * `x as usize` (truncation, saturating) and small-integer `as f64`;
//! * the two `fixed` 1.28.0 conversions the LUT uses, `I80F48::to_num::<f64>()` and
//!   `I80F48::from_num(f64)`, both round-to-nearest-even (`fixed`'s `float_helper.rs`).
//!
//! NaN results are canonical (`0x7ff8_0000_0000_0000`); payloads are not propagated.
//! The LUT never produces NaN or infinity. `tests/sf64.rs` checks every operation
//! against hardware `f64` on millions of random and edge-case operands.

use crate::opcount::{bump, Op};
use fixed::types::I80F48;

const SIGN: u64 = 0x8000_0000_0000_0000;
const EXP_MASK: u64 = 0x7ff0_0000_0000_0000;
const FRAC_MASK: u64 = 0x000f_ffff_ffff_ffff;
const IMPLICIT: u64 = 1 << 52;
const QNAN: u64 = 0x7ff8_0000_0000_0000;
/// Exponent of the integer significand of subnormals and of the smallest normals.
const E_MIN: i32 = -1074;

/// A binary64 value held as its bit pattern. `==` is bitwise equality.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(transparent)]
pub struct Sf64(u64);

/// Unpack a finite, non-zero value into `(exponent, significand)` with
/// `|value| = significand · 2^exponent`.
#[inline]
fn unpack(x: u64) -> (i32, u64) {
    let biased = ((x >> 52) & 0x7ff) as i32;
    let frac = x & FRAC_MASK;
    if biased == 0 {
        (E_MIN, frac)
    } else {
        (biased - 1075, frac | IMPLICIT)
    }
}

/// Round `s · 2^e` (s > 0) to binary64 with ties to even and attach `sign`.
fn round_pack(sign: bool, s: u128, e: i32) -> u64 {
    let sign_bit = if sign { SIGN } else { 0 };
    let p = 127 - s.leading_zeros() as i32; // index of the leading one
    let mut shift = p - 52; // right shift that leaves a 53-bit significand
    let mut q = e + shift; // exponent of that significand
    if q < E_MIN {
        // subnormal (or underflow): denormalise before rounding
        shift += E_MIN - q;
        q = E_MIN;
    }
    let mut m: u128 = if shift <= 0 {
        s << ((-shift) as u32)
    } else if shift >= 129 {
        0
    } else if shift == 128 {
        // only the rounding decision is left: s / 2^128 < 1, half = 2^127
        if s > (1u128 << 127) {
            1
        } else {
            0
        }
    } else {
        let sh = shift as u32;
        let mut m = s >> sh;
        let rem = s & ((1u128 << sh) - 1);
        let half = 1u128 << (sh - 1);
        if rem > half || (rem == half && (m & 1) == 1) {
            m += 1;
        }
        m
    };
    if m == (1u128 << 53) {
        m >>= 1;
        q += 1;
    }
    if m >= (1u128 << 52) {
        let biased = q + 1075;
        if biased >= 0x7ff {
            return sign_bit | EXP_MASK; // overflow to infinity
        }
        sign_bit | ((biased as u64) << 52) | ((m as u64) & FRAC_MASK)
    } else {
        // subnormal (q == E_MIN) or zero
        sign_bit | (m as u64)
    }
}

/// Total-order key for non-NaN values (−0 and +0 map to the same key).
#[inline]
fn key(x: u64) -> i64 {
    if x & SIGN != 0 {
        -((x & !SIGN) as i64)
    } else {
        x as i64
    }
}

// `add`/`sub`/`mul` are named methods (not operator traits) so the LUT port reads as a
// one-for-one transcription of the upstream f64 expressions.
#[allow(clippy::should_implement_trait)]
impl Sf64 {
    /// +0.0
    pub const ZERO: Sf64 = Sf64(0);
    /// 1.0
    pub const ONE: Sf64 = Sf64(0x3ff0_0000_0000_0000);
    /// 2.0
    pub const TWO: Sf64 = Sf64(0x4000_0000_0000_0000);
    /// 3.0
    pub const THREE: Sf64 = Sf64(0x4008_0000_0000_0000);
    /// −2.0
    pub const NEG_TWO: Sf64 = Sf64(0xc000_0000_0000_0000);

    /// From a raw bit pattern.
    #[inline(always)]
    pub const fn from_bits(b: u64) -> Sf64 {
        Sf64(b)
    }

    /// The raw bit pattern.
    #[inline(always)]
    pub const fn to_bits(self) -> u64 {
        self.0
    }

    /// `true` for any NaN.
    #[inline(always)]
    pub const fn is_nan(self) -> bool {
        (self.0 & !SIGN) > EXP_MASK
    }

    /// `-x` (flips the sign bit, like Rust's `f64` negation).
    #[inline(always)]
    pub const fn neg(self) -> Sf64 {
        Sf64(self.0 ^ SIGN)
    }

    /// `x + y`, correctly rounded (ties to even).
    pub fn add(self, o: Sf64) -> Sf64 {
        bump(Op::SfAdd);
        let (a, b) = (self.0, o.0);
        let (a_abs, b_abs) = (a & !SIGN, b & !SIGN);
        if a_abs > EXP_MASK || b_abs > EXP_MASK {
            return Sf64(QNAN);
        }
        if a_abs == EXP_MASK {
            if b_abs == EXP_MASK && (a ^ b) & SIGN != 0 {
                return Sf64(QNAN); // inf − inf
            }
            return Sf64(a);
        }
        if b_abs == EXP_MASK {
            return Sf64(b);
        }
        if a_abs == 0 {
            if b_abs == 0 {
                return Sf64(a & b); // −0 only if both are −0
            }
            return Sf64(b);
        }
        if b_abs == 0 {
            return Sf64(a);
        }
        let (big, small) = if a_abs >= b_abs { (a, b) } else { (b, a) };
        let (eb, mb) = unpack(big);
        let (es, ms) = unpack(small);
        let d = (eb - es) as u32;
        // 64 guard bits below each significand; the smaller one is shifted with a
        // sticky ("jam") bit, which keeps the final rounding exact.
        let big_w = (mb as u128) << 64;
        let small_w = (ms as u128) << 64;
        let small_al = if d == 0 {
            small_w
        } else if d < 128 {
            let lost = small_w & ((1u128 << d) - 1);
            (small_w >> d) | ((lost != 0) as u128)
        } else {
            1
        };
        let e = eb - 64;
        let sign = big & SIGN != 0;
        if (a ^ b) & SIGN == 0 {
            Sf64(round_pack(sign, big_w + small_al, e))
        } else {
            let s = big_w - small_al;
            if s == 0 {
                return Sf64(0); // exact cancellation gives +0
            }
            Sf64(round_pack(sign, s, e))
        }
    }

    /// `x − y`, correctly rounded (`x + (−y)`).
    #[inline]
    pub fn sub(self, o: Sf64) -> Sf64 {
        self.add(o.neg())
    }

    /// `x · y`, correctly rounded (ties to even).
    pub fn mul(self, o: Sf64) -> Sf64 {
        bump(Op::SfMul);
        let (a, b) = (self.0, o.0);
        let sign = (a ^ b) & SIGN;
        let (a_abs, b_abs) = (a & !SIGN, b & !SIGN);
        if a_abs > EXP_MASK || b_abs > EXP_MASK {
            return Sf64(QNAN);
        }
        if a_abs == EXP_MASK {
            return Sf64(if b_abs == 0 { QNAN } else { sign | EXP_MASK });
        }
        if b_abs == EXP_MASK {
            return Sf64(if a_abs == 0 { QNAN } else { sign | EXP_MASK });
        }
        if a_abs == 0 || b_abs == 0 {
            return Sf64(sign);
        }
        let (ea, ma) = unpack(a);
        let (eb, mb) = unpack(b);
        Sf64(round_pack(sign != 0, (ma as u128) * (mb as u128), ea + eb))
    }

    /// `x < y` (false if either is NaN).
    #[inline]
    pub fn lt(self, o: Sf64) -> bool {
        !self.is_nan() && !o.is_nan() && key(self.0) < key(o.0)
    }

    /// `x <= y` (false if either is NaN).
    #[inline]
    pub fn le(self, o: Sf64) -> bool {
        !self.is_nan() && !o.is_nan() && key(self.0) <= key(o.0)
    }

    /// `x > y` (false if either is NaN).
    #[inline]
    pub fn gt(self, o: Sf64) -> bool {
        o.lt(self)
    }

    /// `x >= y` (false if either is NaN).
    #[inline]
    pub fn ge(self, o: Sf64) -> bool {
        o.le(self)
    }

    /// `f64::clamp`: `if x < min { min }`, then `if x > max { max }`.
    #[inline]
    pub fn clamp(self, min: Sf64, max: Sf64) -> Sf64 {
        let mut x = self;
        if x.lt(min) {
            x = min;
        }
        if x.gt(max) {
            x = max;
        }
        x
    }

    /// `x.max(0.0)` (NaN gives +0; for −0 the sign is irrelevant to every caller,
    /// because both zeros convert to fixed-point 0).
    #[inline]
    pub fn max0(self) -> Sf64 {
        if self.is_nan() || self.lt(Sf64::ZERO) {
            Sf64::ZERO
        } else {
            self
        }
    }

    /// `x as usize`: truncation toward zero, saturating, NaN → 0.
    pub fn trunc_to_usize(self) -> usize {
        let x = self.0;
        if self.is_nan() || x & SIGN != 0 {
            return 0;
        }
        let biased = ((x >> 52) & 0x7ff) as i32;
        if biased < 1023 {
            return 0;
        }
        let e = biased - 1023;
        if e >= usize::BITS as i32 {
            return usize::MAX;
        }
        let m = (x & FRAC_MASK) | IMPLICIT;
        let v = if e >= 52 { m << (e - 52) } else { m >> (52 - e) };
        v as usize
    }

    /// `n as f64` (exact for every `u32`).
    pub const fn from_u32(n: u32) -> Sf64 {
        if n == 0 {
            return Sf64(0);
        }
        let msb = 31 - n.leading_zeros();
        let m = (n as u64) << (52 - msb);
        Sf64((((msb + 1023) as u64) << 52) | (m & FRAC_MASK))
    }

    /// `I80F48::to_num::<f64>()`: round to nearest, ties to even.
    pub fn from_i80f48(x: I80F48) -> Sf64 {
        bump(Op::SfCvt);
        let bits = x.to_bits();
        if bits == 0 {
            return Sf64(0);
        }
        Sf64(round_pack(bits < 0, bits.unsigned_abs(), -48))
    }

    /// `I80F48::from_num(f64)`: round to nearest, ties to even.
    ///
    /// `fixed` panics on NaN or infinity and on overflow (with debug assertions);
    /// this function instead returns 0 for NaN and saturates. Neither case can occur
    /// in the LUT, whose results lie in [0, 1].
    pub fn to_i80f48(self) -> I80F48 {
        bump(Op::SfCvt);
        let x = self.0;
        let neg = x & SIGN != 0;
        if self.is_nan() {
            return I80F48::ZERO;
        }
        if x & !SIGN == EXP_MASK {
            return if neg { I80F48::MIN } else { I80F48::MAX };
        }
        if x & !SIGN == 0 {
            return I80F48::ZERO;
        }
        let (e, m) = unpack(x);
        let sh = e + 48; // bits = m · 2^sh
        let mag: u128 = if sh >= 0 {
            if sh as u32 + (64 - m.leading_zeros()) > 127 {
                return if neg { I80F48::MIN } else { I80F48::MAX };
            }
            (m as u128) << sh
        } else {
            let r = (-sh) as u32;
            if r > 64 {
                0
            } else if r == 64 {
                // m < 2^53 < half = 2^63: rounds to 0
                0
            } else {
                let q = m >> r;
                let rem = m & ((1u64 << r) - 1);
                let half = 1u64 << (r - 1);
                (if rem > half || (rem == half && (q & 1) == 1) { q + 1 } else { q }) as u128
            }
        };
        let b = mag as i128;
        I80F48::from_bits(if neg { -b } else { b })
    }
}
