//! Shared helpers for the integration tests (floating point is allowed here: these are
//! the f64 references the fixed-point code is measured against).
#![allow(dead_code)]

use airbag_math::pm_amm::{LpPosition, MarketState};
use airbag_math::I80F48;
use serde_json::Value;

pub const T0: i64 = 1_795_046_400; // spike harness clock origin (2026-11-19T00:00:00Z)
pub const USDC: u64 = 1_000_000;

pub fn data_path(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("data").join(name)
}

pub fn load_json(name: &str) -> Value {
    let s = std::fs::read_to_string(data_path(name)).expect("read test data");
    serde_json::from_str(&s).expect("parse test data")
}

pub fn su64(v: &Value) -> u64 {
    v.as_str().expect("string").parse().expect("u64")
}
pub fn si64(v: &Value) -> i64 {
    v.as_str().expect("string").parse().expect("i64")
}
pub fn su128(v: &Value) -> u128 {
    v.as_str().expect("string").parse().expect("u128")
}
pub fn si128(v: &Value) -> i128 {
    v.as_str().expect("string").parse().expect("i128")
}

/// Market fields as golden.json stores them (keys are zero).
pub fn market_from_json(j: &Value) -> MarketState {
    let mut m = MarketState::after_initialize(
        su64(&j["market_id"]),
        si64(&j["start_ts"]),
        si64(&j["end_ts"]),
        j["initial_price_bps"].as_u64().unwrap() as u16,
    );
    m.l_zero = su128(&j["l_zero_bits"]);
    m.reserve_yes = su128(&j["reserve_yes_bits"]);
    m.reserve_no = su128(&j["reserve_no_bits"]);
    m.last_accrual_ts = si64(&j["last_accrual_ts"]);
    m.cum_yes_per_share = su128(&j["cum_yes_per_share_bits"]);
    m.cum_no_per_share = su128(&j["cum_no_per_share_bits"]);
    m.total_yes_distributed = su64(&j["total_yes_distributed"]);
    m.total_no_distributed = su64(&j["total_no_distributed"]);
    m.total_lp_shares = su128(&j["total_lp_shares_bits"]);
    m.resolved = j["resolved"].as_bool().unwrap();
    m.winning_side = j["winning_side"].as_u64().unwrap() as u8;
    m.unclaimed_excess_yes = su64(&j["unclaimed_excess_yes"]);
    m.unclaimed_excess_no = su64(&j["unclaimed_excess_no"]);
    m
}

pub fn lp_from_json(j: &Value) -> LpPosition {
    LpPosition {
        shares: su128(&j["shares_bits"]),
        collateral_deposited: su64(&j["collateral_deposited"]),
        yes_per_share_checkpoint: su128(&j["yes_per_share_checkpoint_bits"]),
        no_per_share_checkpoint: su128(&j["no_per_share_checkpoint_bits"]),
        excess_yes: su64(&j["excess_yes"]),
        excess_no: su64(&j["excess_no"]),
        ..LpPosition::default()
    }
}

/// Property-test case count: the default, or `AIRBAG_PROPTEST_CASES` for long runs.
pub fn cases(default: u32) -> u32 {
    std::env::var("AIRBAG_PROPTEST_CASES").ok().and_then(|s| s.parse().ok()).unwrap_or(default)
}

pub fn fx(x: f64) -> I80F48 {
    I80F48::from_num(x)
}
pub fn f(x: I80F48) -> f64 {
    x.to_num::<f64>()
}
pub const ULP: f64 = 1.0 / 281_474_976_710_656.0; // 2^-48

// ---------------------------------------------------------------------------
// f64 references
// ---------------------------------------------------------------------------

/// Φ(z) = erfc(−z/√2)/2 (musl-derived `libm`).
pub fn ref_cdf(z: f64) -> f64 {
    0.5 * libm::erfc(-z / std::f64::consts::SQRT_2)
}

/// φ(z).
pub fn ref_pdf(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * std::f64::consts::PI).sqrt()
}

/// Φ⁻¹(p) by bisection on `ref_cdf` in the lower tail (independent of AS241), and
/// exact symmetry above 1/2 (for p = k·2⁻⁴⁸, `1 − p` is exact in f64).
pub fn ref_inv_cdf(p: f64) -> f64 {
    assert!(p > 0.0 && p < 1.0);
    if p > 0.5 {
        return -ref_inv_cdf(1.0 - p);
    }
    let (mut lo, mut hi) = (-40.0f64, 0.0f64);
    for _ in 0..300 {
        let mid = 0.5 * (lo + hi);
        if mid == lo || mid == hi {
            break;
        }
        if ref_cdf(mid) < p {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    0.5 * (lo + hi)
}

/// Driftless-GBM down-touch probability (reflection principle), f64.
pub fn ref_touch_down(s: f64, b: f64, v: f64) -> f64 {
    if s <= b {
        return 1.0;
    }
    let d1 = ((s / b).ln() + 0.5 * v * v) / v;
    let d2 = d1 - v;
    ref_cdf(-d2) + (s / b) * ref_cdf(-d1)
}

/// Driftless-GBM up-touch probability, f64.
pub fn ref_touch_up(s: f64, h: f64, v: f64) -> f64 {
    if s >= h {
        return 1.0;
    }
    let d1 = ((s / h).ln() + 0.5 * v * v) / v;
    let d2 = d1 - v;
    ref_cdf(d2) + (s / h) * ref_cdf(d1)
}

/// Deterministic xoshiro256** PRNG (tests only).
pub struct Rng([u64; 4]);
impl Rng {
    pub fn new(seed: u64) -> Rng {
        let mut z = seed;
        let mut s = [0u64; 4];
        for x in s.iter_mut() {
            z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut v = z;
            v = (v ^ (v >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            v = (v ^ (v >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            *x = v ^ (v >> 31);
        }
        Rng(s)
    }
    pub fn next_u64(&mut self) -> u64 {
        let s = &mut self.0;
        let r = s[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = s[1] << 17;
        s[2] ^= s[0];
        s[3] ^= s[1];
        s[1] ^= s[2];
        s[0] ^= s[3];
        s[2] ^= t;
        s[3] = s[3].rotate_left(45);
        r
    }
    /// Uniform in [0, 1).
    pub fn uniform(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / (1u64 << 53) as f64)
    }
    /// Standard normal (Box–Muller).
    pub fn normal(&mut self) -> f64 {
        loop {
            let u1 = self.uniform();
            if u1 > 0.0 {
                let u2 = self.uniform();
                return (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos();
            }
        }
    }
}
