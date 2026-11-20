//! LiteSVM harness for the deployed PREDICT pm-AMM bytecode
//! (GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y, mainnet ProgramData slot 457,158,853).
//!
//! * `env`      — LiteSVM setup with mainnet-dumped program ELFs, token helpers, tx helpers.
//! * `pm_ix`    — pm-AMM instruction builders (Anchor discriminators + Borsh args, per idls/pm_amm.json).
//! * `vendored` — host copy of the program's I80F48 math, used to check bit-exact reproduction.
//! * `scenario` — the full spike (lifecycle, edge cases, PDA-signer simulation, golden vectors).

pub mod env;
pub mod pm_ix;
pub mod scenario;
pub mod vendored;
