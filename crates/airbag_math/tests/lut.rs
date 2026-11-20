//! The integer LUT against the upstream f64 LUT code (`tests/reference/upstream_lut.rs`,
//! a copy of sparkfun-labs/pm-amm@d5b407b `lut.rs` with a provenance header).

#[allow(dead_code, clippy::all)]
#[path = "reference/upstream_lut.rs"]
mod upstream;

mod common;

use airbag_math::{pm_amm, I80F48};
use common::Rng;

#[test]
fn tables_equal_rustc_parse_of_upstream_literals() {
    let (phi, cdf) = pm_amm::lut_table_bits();
    for i in 0..2049 {
        assert_eq!(phi[i], upstream::PHI_LUT[i].to_bits(), "PHI_LUT[{i}]");
        assert_eq!(cdf[i], upstream::CDF_LUT[i].to_bits(), "CDF_LUT[{i}]");
    }
}

fn check(z: I80F48) {
    assert_eq!(pm_amm::phi_lut(z), upstream::phi_lut(z), "phi_lut({z})");
    assert_eq!(pm_amm::cdf_lut(z), upstream::cdf_lut(z), "cdf_lut({z})");
}

#[test]
fn lut_bit_exact_on_grid_nodes_and_neighbours() {
    // every node z_i = −6 + i·3/512 is a dyadic rational, exact in I80F48
    for i in -4i64..=2052 {
        let node = I80F48::from_num(-6) + I80F48::from_num(3 * i) / I80F48::from_num(512);
        for d in [-2i128, -1, 0, 1, 2] {
            check(I80F48::from_bits(node.to_bits() + d));
        }
    }
}

#[test]
fn lut_bit_exact_on_3_million_random_inputs() {
    let mut r = Rng::new(0x1017);
    for i in 0..3_000_000u64 {
        let bits: i128 = match i % 3 {
            // uniform over [−7, 7]
            0 => ((r.uniform() * 14.0 - 7.0) * 281_474_976_710_656.0) as i128,
            // random fraction bits around a random node
            1 => ((r.next_u64() % 2049) as i128 * 3 - 3072) * (1i128 << 39) + (r.next_u64() as i128 % (1 << 40)),
            // full-range random bit patterns
            _ => ((r.next_u64() as u128) << 64 | r.next_u64() as u128) as i128 >> (r.next_u64() % 128),
        };
        check(I80F48::from_bits(bits));
    }
}
