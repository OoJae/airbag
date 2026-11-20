pub use airbag_guard::ids::seeds::*;

/// Smallest cover a claim may carry: 1 USDC. Below it `p̄` can exceed 1 on some pools (pm-AMM depth bound,
/// reported privately; see the seed cap; crates/airbag_math
/// REVIEW.md P5, "set a minimum cover of >= 1 USDC"), and dust claims only add
/// batch work to provers and expiry cranks.
pub const MIN_COVER: u64 = 1_000_000;
