//! # airbag_guard
//!
//! The checks every Airbag program shares. Each module is plain Rust over byte
//! slices and integers, so it runs and is tested on the host; the `onchain`
//! feature (default) adds thin `AccountInfo` adapters and Anchor error codes.
//!
//! | module | what | source of the interface facts |
//! |---|---|---|
//! | [`ids`] | every external program id, pinned ProgramData slot and our placeholder ids | spikes/*/NOTES.md, INTERFACE.md (RPC reads cited per constant) |
//! | [`pyth`] | `PriceUpdateV2` parser and the touch / freshness / checkpoint rules | spikes/oracles/NOTES.md §1.2, §5a, §5b |
//! | [`fixing`] | 5-checkpoint median, fallback selection, settlement outcome | PLAN.md "Rung settlement"; NOTES.md §5b |
//! | [`program_data`] | upgradeable-loader ProgramData header and the slot pin | solana-loader-v3-interface `UpgradeableLoaderState` |
//! | [`nonce`] | durable-nonce (AdvanceNonceAccount) detection | solana-system-interface `SystemInstruction` |
//! | [`caps`] | reserve invariant, caps, fee split, timelocks, market ids, drawdown window | PLAN.md "Vault", champion.md §4.4–4.5 |
//! | [`pricing`] | D* sales gate, pool price, z-band, pool value, premium (via `airbag_math`) | crates/airbag_math/README.md |
//! | [`claim`] | claim lifecycle state machine and escrow accounting | champion.md §4.5 invariants I2, I3 |
//! | `chainlink` (feature) | Data Streams v3 report decoding and checks; verifier CPI | NOTES.md §4 (partly unconfirmed) |
//! | `phoenix` (feature) | Hawkeye return data and trader-account binding | spikes/phoenix/NOTES.md §2, §4 (partly unconfirmed) |
//!
//! Nothing in this crate takes an outcome as input: every decision is derived
//! from signed oracle data, account bytes and the clock.

#![forbid(unsafe_code)]
#![cfg_attr(not(test), deny(clippy::float_arithmetic))]

pub mod caps;
pub mod claim;
pub mod error;
pub mod fixing;
pub mod ids;
pub mod nonce;
pub mod pricing;
pub mod program_data;
pub mod pyth;

#[cfg(feature = "chainlink")]
pub mod chainlink;
#[cfg(feature = "phoenix")]
pub mod phoenix;

#[cfg(feature = "onchain")]
pub mod onchain;

pub use airbag_math::I80F48;
pub use error::GuardError;
pub use ids::Key;

/// Which side of the barrier a rung or claim is about.
///
/// `Down`: the rung is "S_T <= B" and a claim pays when a print is at or below B.
/// `Up`: the mirror rung "S_T >= H" and a claim pays when a print is at or above H.
/// Equality always counts as a touch (PLAN.md: "at or through B").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarrierDirection {
    Down = 0,
    Up = 1,
}

impl BarrierDirection {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Down),
            1 => Some(Self::Up),
            _ => None,
        }
    }

    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}
