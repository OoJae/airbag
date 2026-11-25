use anchor_lang::prelude::*;

pub use airbag_guard::ids::seeds::*;

/// The claims program, whose `["claims_authority"]` PDA is the only signer
/// allowed to lock, release and pay reserve (a unit test checks it against
/// airbag_guard::ids; the claims crate depends on this one, not the reverse).
pub const CLAIMS_PROGRAM_ID: Pubkey = pubkey!("AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe");

pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

/// pm-AMM `SwapDirection` tags allowed for re-anchoring (fee-free YES↔NO).
pub const DIR_YES_TO_NO: u8 = 4;
pub const DIR_NO_TO_YES: u8 = 5;
