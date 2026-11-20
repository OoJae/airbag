//! Airbag oracle spike: decode and validate Pyth Core data on Solana.
//!
//! - `price_update`: byte-exact PriceUpdateV2 parser (no Anchor dependency).
//! - `wire`: VAA / Merkle / wire-message parsing and full off-chain signature verification
//!   of archived payloads against the on-chain router set.
//! - `guard`: reference implementation of the prove_touch and checkpoint checks.
//! - `ids`: program ids, feed ids, router keys (each with its source).

pub mod guard;
pub mod ids;
pub mod price_update;
pub mod wire;
