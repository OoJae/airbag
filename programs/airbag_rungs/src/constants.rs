use anchor_lang::prelude::*;

pub use airbag_guard::ids::seeds::*;

/// `sha256("global:seed_rung")[..8]`: the airbag_vault instruction that must
/// follow `create_rung` in the same transaction (the pm-AMM's first deposit must
/// land in the same clock second as `initialize_market`, INTERFACE.md §13.2.2).
/// The vault crate's tests assert it equals its generated discriminator.
pub const SEED_RUNG_DISC: [u8; 8] = [0x6c, 0xad, 0x03, 0xc6, 0x3a, 0xac, 0xce, 0x49];

/// The instructions sysvar.
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");
