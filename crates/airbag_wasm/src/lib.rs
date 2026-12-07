//! # airbag_wasm
//!
//! Airbag's bit-exact quote engine for WebAssembly, without wasm-bindgen.
//!
//! It wraps `airbag_math` (the bit-exact replica of the deployed pm-AMM, the
//! claim premium and quotes, pool helpers, D*/touch prices, the EWMA sampler)
//! and the plain-Rust pricing gates of `airbag_guard` (the D* gate, z-band,
//! pool value and `buy_cost` exactly as the programs run them), so an app,
//! keeper or indexer computes what the chain will compute, base unit for base
//! unit.
//!
//! ## ABI
//!
//! Every operation `X` in [`ops::OPS`] is exported as `ab_X(len: u32) -> u32`:
//! 1. the caller asks for an input buffer of `len` bytes with
//!    `ab_in_reserve(len) -> ptr`, and writes the arguments there (the
//!    little-endian layout documented on each function in [`ops`]);
//! 2. it calls `ab_X(len)`; the return value is a status code (0 = ok, else
//!    [`err`]'s numbering, which reuses the pm-AMM's and the programs' codes);
//! 3. on success it reads `ab_out_len()` bytes at `ab_out_ptr()`.
//!
//! The buffers are owned by the module and reused across calls; nothing else
//! is shared. `ab_abi_version()` identifies this layout. The safe entry point
//! [`dispatch`] runs the same code on the host (the tests use it).

pub mod codec;
pub mod err;
pub mod ops;

use std::cell::RefCell;

/// Layout version of the byte ABI (bump on any incompatible change).
pub const ABI_VERSION: u32 = 1;

/// Runs operation `name` (an entry of [`ops::OPS`]) on `input`; returns the
/// output bytes or the status code.
pub fn dispatch(name: &str, input: &[u8]) -> Result<Vec<u8>, u32> {
    let f = ops::OPS.iter().find(|(n, _)| *n == name).map(|(_, f)| *f).ok_or(err::UNKNOWN_OP)?;
    run(f, input)
}

fn run(f: ops::OpFn, input: &[u8]) -> Result<Vec<u8>, u32> {
    let mut r = codec::Reader::new(input);
    let mut w = codec::Writer::default();
    f(&mut r, &mut w)?;
    Ok(w.out)
}

thread_local! {
    static IN: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Runs `f` on the first `len` bytes of the input buffer and stores its output.
fn call(f: ops::OpFn, len: u32) -> u32 {
    let res = IN.with(|i| {
        let i = i.borrow();
        match i.get(..len as usize) {
            Some(input) => run(f, input),
            None => Err(err::SHORT_INPUT),
        }
    });
    match res {
        Ok(out) => {
            OUT.with(|o| *o.borrow_mut() = out);
            0
        }
        Err(code) => {
            OUT.with(|o| o.borrow_mut().clear());
            code
        }
    }
}

// ---------------------------------------------------------------- raw exports
//
// `#[no_mangle]` is the only reason this crate is not `forbid(unsafe_code)`: no
// export dereferences a pointer. The caller writes into the buffer whose
// address `ab_in_reserve` returned, between calls, while no Rust borrow of it
// is live.

/// The ABI layout version.
#[no_mangle]
pub extern "C" fn ab_abi_version() -> u32 {
    ABI_VERSION
}

/// Resizes the input buffer to `len` bytes (zero-filled) and returns its address.
#[no_mangle]
pub extern "C" fn ab_in_reserve(len: u32) -> *mut u8 {
    IN.with(|i| {
        let mut i = i.borrow_mut();
        i.clear();
        i.resize(len as usize, 0);
        i.as_mut_ptr()
    })
}

/// Address of the last successful output.
#[no_mangle]
pub extern "C" fn ab_out_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

/// Length of the last successful output (0 after an error).
#[no_mangle]
pub extern "C" fn ab_out_len() -> u32 {
    OUT.with(|o| o.borrow().len() as u32)
}

macro_rules! exports {
    ($($export:ident => $op:path),* $(,)?) => {
        $(
            #[doc = concat!("Raw export of [`", stringify!($op), "`]: input length in, status out.")]
            #[no_mangle]
            pub extern "C" fn $export(len: u32) -> u32 {
                call($op, len)
            }
        )*
        /// Export name → op, for the export-table test.
        pub const EXPORTS: &[&str] = &[$(stringify!($export)),*];
    };
}

exports! {
    ab_swap => ops::swap,
    ab_accrue => ops::accrue,
    ab_deposit => ops::deposit,
    ab_withdraw => ops::withdraw,
    ab_claim_lp_residuals => ops::claim_lp_residuals,
    ab_resolve => ops::resolve,
    ab_claim_winnings_payout => ops::claim_winnings_payout,
    ab_fee_of => ops::fee_of,
    ab_spot_price_lut => ops::spot_price_lut,
    ab_quote_exact_out => ops::quote_exact_out,
    ab_reanchor_exact => ops::reanchor_exact,
    ab_claim_quote_floored => ops::claim_quote_floored,
    ab_claim_premium_floored => ops::claim_premium_floored,
    ab_premium_params => ops::premium_params,
    ab_buy_cost => ops::buy_cost,
    ab_l_eff => ops::l_eff,
    ab_reserves_from_price => ops::reserves_from_price,
    ab_price_from_reserves => ops::price_from_reserves,
    ab_pool_value => ops::pool_value,
    ab_pool_value_now => ops::pool_value_now,
    ab_own_pool_value => ops::own_pool_value,
    ab_pool_state => ops::pool_state,
    ab_manipulation_cost => ops::manipulation_cost,
    ab_price => ops::price,
    ab_market_touch_odds => ops::market_touch_odds,
    ab_normal => ops::normal_fn,
    ab_gate_dstar => ops::gate_dstar,
    ab_distance => ops::distance,
    ab_table_keys => ops::table_keys,
    ab_up_smile_refused => ops::up_smile_refused,
    ab_premium_entry => ops::premium_entry,
    ab_buy_quote => ops::buy_quote,
    ab_ewma_update => ops::ewma_update,
    ab_ewma_variance_update => ops::ewma_variance_update,
    ab_return_sigmas => ops::return_sigmas,
    ab_sigma_eff => ops::sigma_eff,
    ab_var_bits_from_sigma_bps => ops::var_bits_from_sigma_bps,
    ab_echo_fx => ops::echo_fx,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_op_is_exported_once() {
        assert_eq!(EXPORTS.len(), ops::OPS.len());
        for (name, _) in ops::OPS {
            assert!(EXPORTS.contains(&format!("ab_{name}").as_str()), "{name} has no export");
        }
    }

    #[test]
    fn the_buffer_path_matches_dispatch() {
        let input = 12_345_678_901_234_567i128.to_le_bytes();
        let p = ab_in_reserve(16);
        assert!(!p.is_null());
        IN.with(|i| i.borrow_mut().copy_from_slice(&input));
        assert_eq!(ab_echo_fx(16), 0);
        assert_eq!(ab_out_len(), 16);
        assert_eq!(OUT.with(|o| o.borrow().clone()), dispatch("echo_fx", &input).unwrap());
        // a short input is an error and clears the output
        assert_eq!(ab_echo_fx(8), err::SHORT_INPUT);
        assert_eq!(ab_out_len(), 0);
        assert_eq!(dispatch("nope", &[]), Err(err::UNKNOWN_OP));
    }

    #[test]
    fn guard_codes_match_the_programs() {
        use airbag_guard::onchain::GuardCode;
        use airbag_guard::GuardError as E;
        for e in [
            E::WrongOwner,
            E::NonPositivePrice,
            E::DStarOutOfBand { dstar_bps: 1, min_bps: 2, max_bps: 3 },
            E::PoolOutOfBand,
            E::Math,
            E::BadFill,
            E::MathOverflow,
            E::PremiumTooLow { premium: 1, amount_in: 2 },
            E::FeeRateTooLow,
            E::NotGridCrossing { prev_publish_time: 0, grid_ts: 0, publish_time: 0 },
            E::ClassCapExceeded { would_be: 0, cap: 0 },
            E::TraderAccountMismatch,
            E::ReserveDelta { before: 0, after: 0 },
        ] {
            assert_eq!(err::guard(e), 7000 + GuardCode::from(e) as u32);
        }
    }
}
