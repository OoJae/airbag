//! LiteSVM CPI suites for Airbag (P0_STATUS.md §6 step 5).
//!
//! Our three programs run as SBF bytecode (`target/deploy`, built with
//! `anchor build --ignore-keys --tools-version v1.54 --arch v0`,
//! docs/SBF_BUILD.md) next to the mainnet-dumped ELFs of every dependency.
//! The host links the program crates only for their instruction/account
//! builders, state types and pure logic (the replicas the suites compare
//! against). See tests/README.md §4 and docs/CU_TABLE.md.

pub mod airbag;
pub mod env;
pub mod flows;
pub mod phoenix;
pub mod pyth;
pub mod report;
pub mod squads;
pub mod world;
