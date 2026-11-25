//! One error type for every guard. Variants carry the values that failed so
//! host callers (keepers, tests) can explain a rejection; the `onchain` module
//! maps each variant to a unit Anchor error code (offset 7000) and logs the
//! payload.

/// Why a guard refused its input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardError {
    // ----- oracle accounts (pyth) -----
    /// The price account is not owned by an allowlisted Pyth receiver.
    WrongOwner,
    /// Too short, wrong discriminator or unknown verification tag.
    BadAccountData,
    /// `Partial{n}`: only `Full` prints are accepted.
    NotFullyVerified { num_signatures: u8 },
    /// The print is for another feed.
    WrongFeed,
    /// Published before the claim's arming time (t0 + arm delay).
    BeforeWindow { publish_time: i64, opens_at: i64 },
    /// Published after the window end T.
    AfterWindow { publish_time: i64, t_end: i64 },
    /// Submitted after T + grace (+ any outage extension).
    ProofWindowClosed { now: i64, deadline: i64 },
    /// Publish time is ahead of the Solana clock by more than the allowed skew.
    FuturePrint { publish_time: i64, now: i64 },
    /// Older than the freshness bound (buys, samples, breakers).
    StalePrint { publish_time: i64, now: i64, max_age: i64 },
    /// Price <= 0.
    NonPositivePrice,
    /// A conversion or comparison overflowed i128.
    ArithmeticRange,
    /// conf exceeds the cap (basis points of price).
    ConfTooWide { conf: u64, price: i64, max_bps: u64 },
    /// conf is within the cap (a breaker needs it wide).
    ConfNotWide,
    /// The print is not at or through the barrier.
    NotThroughBarrier,
    /// Rule (b) was given the same print twice.
    PairSamePrint,
    /// Rule (b) prints closer than the minimum separation.
    PairTooClose { sep: i64 },
    /// Rule (b) prints farther apart than the maximum separation.
    PairTooFar { sep: i64 },
    /// Rule (b) / breakers: prints must share one exponent.
    ExponentMismatch,
    /// The print does not satisfy the checkpoint rule for t_k.
    CrossingRuleFailed { prev_publish_time: i64, t_k: i64, publish_time: i64 },
    /// The print is a valid crossing but more than `max_lag` after t_k.
    CrossingTooLate { lag: i64, max_lag: i64 },

    // ----- fixing / settlement -----
    /// The checkpoint time has not been reached yet.
    CheckpointNotDue { t_k: i64, now: i64 },
    /// A recorded checkpoint is still inside its challenge window.
    ChallengeWindowOpen { closes_at: i64 },
    /// A challenge print neither equivocates nor precedes the recorded one.
    NotAValidChallenge,
    /// Normal settlement needs all five checkpoints final.
    CheckpointsIncomplete,
    /// The 72-hour fallback found neither 3 checkpoints nor a fallback print.
    NoSettlementData,
    /// Fallback settlement before T + fallback delay.
    FallbackNotDue { due_at: i64 },

    // ----- pinned programs / transactions -----
    /// The ProgramData account is not owned by the upgradeable loader.
    ProgramDataWrongOwner,
    /// The ProgramData account is not the one derived for the program.
    ProgramDataWrongAddress,
    /// The ProgramData header does not parse.
    ProgramDataBadLayout,
    /// The program was redeployed since it was pinned.
    ProgramUpgraded { found_slot: u64, pinned_slot: u64 },
    /// Admin instruction inside a durable-nonce transaction.
    DurableNonceRejected,
    /// A required companion instruction is missing from the transaction.
    MissingCompanionInstruction,

    // ----- reserve, caps, timelocks -----
    /// Zero amount.
    ZeroAmount,
    /// Cover above the per-claim tier cap.
    CoverAboveTierCap { cover: u64, cap: u64 },
    /// I1 would break: reserve < open cover.
    ReserveInsufficient { needed: u64, reserve: u64 },
    /// Per-rung cap min(25 % reserve, 5 x pool value).
    RungCapExceeded { would_be: u64, cap: u64 },
    /// Per asset-direction cap (60 % of reserve).
    AssetDirectionCapExceeded { would_be: u64, cap: u64 },
    /// Withdrawal or seed larger than the free reserve.
    InsufficientFreeReserve { requested: u64, free: u64 },
    /// Timelocked action before its ETA.
    TimelockNotElapsed { eta: i64, now: i64 },
    /// Market id must be a nonzero 48-bit number.
    InvalidMarketId,
    /// Integer overflow in accounting.
    MathOverflow,

    // ----- pricing gates -----
    /// D* outside the sales band.
    DStarOutOfBand { dstar_bps: u64, min_bps: u64, max_bps: u64 },
    /// The pool price is too far from the anchor (stale pool).
    PoolOutOfBand,
    /// A re-anchor moved the pool away from the anchor or out of the band.
    ReanchorNotToward,
    /// airbag_math rejected an input.
    Math,
    /// Average fill outside (0, 1].
    BadFill,

    // ----- claims -----
    /// Terminal transition attempted on a claim that is not open (I3).
    ClaimNotOpen,
    /// Escrow accounting broke I2.
    EscrowMismatch,

    // ----- optional integrations -----
    /// Chainlink report malformed or failing a check.
    ChainlinkBadReport,
    /// Hawkeye return data malformed or failing a check.
    HawkeyeBadReturn,
    /// Phoenix trader account does not belong to the signer.
    TraderAccountMismatch,

    // ----- appended after the 2026-11-20 review (codes keep their numbers) -----
    /// A regular checkpoint's first record after the fallback became due (R5).
    CheckpointRecordingClosed { closed_at: i64 },
    /// A pm-AMM CPI moved the vault reserve by other than the expected amount (R6).
    ReserveDelta { before: u64, after: u64 },

    // ----- appended by the P1 correctness pass (codes keep their numbers) -----
    /// The premium would not cover the swap's gross input (F7: refused, never
    /// repaired with a zero loading).
    PremiumTooLow { premium: u64, amount_in: u64 },
    /// The premium's fee rate is below the exact `1/49` of the curve input.
    FeeRateTooLow,
    /// A volatility sample or breaker print is not the crossing print of a
    /// grid point (`prev_publish_time < g <= publish_time`, `g` on the grid),
    /// or its grid point is not the one the rule requires (P6/O1, O10).
    NotGridCrossing { prev_publish_time: i64, grid_ts: i64, publish_time: i64 },

    // ----- appended by the deployment-hardening pass (codes keep their numbers) -----
    ClassCapExceeded { would_be: u64, cap: u64 },
}

impl From<airbag_math::MathError> for GuardError {
    fn from(_: airbag_math::MathError) -> Self {
        GuardError::Math
    }
}

impl core::fmt::Display for GuardError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for GuardError {}

pub type GuardResult<T> = core::result::Result<T, GuardError>;
