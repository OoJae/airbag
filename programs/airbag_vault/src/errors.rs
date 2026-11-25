use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("signer is not the keeper")]
    NotKeeper,
    #[msg("signer is not the guardian or admin")]
    NotGuardian,
    #[msg("new sales are halted by a breaker")]
    SalesHalted,
    #[msg("rung is not live")]
    RungNotLive,
    #[msg("market does not belong to this rung")]
    MarketMismatch,
    #[msg("market authority is not the Airbag MarketAuthority PDA")]
    MarketAuthorityMismatch,
    #[msg("the first deposit must land in the same second as initialize_market")]
    NotSameSecondAsInit,
    #[msg("market already has liquidity; rungs are never re-seeded")]
    AlreadySeeded,
    #[msg("seed above the per-rung maximum")]
    SeedTooLarge,
    #[msg("re-anchoring is paused")]
    ReanchorPaused,
    #[msg("direction must be YesToNo (4) or NoToYes (5)")]
    InvalidDirection,
    #[msg("too close to expiry")]
    TooLate,
    #[msg("final lock not reached")]
    FinalLockNotReached,
    #[msg("inventory already locked")]
    AlreadyLocked,
    #[msg("nothing to collect")]
    NothingToCollect,
    #[msg("breaker condition not met")]
    BreakerConditionNotMet,
    #[msg("missing account for this breaker kind")]
    MissingAccount,
    #[msg("no withdrawal queued")]
    NothingQueued,
    #[msg("destination does not match the queued withdrawal")]
    DestinationMismatch,
    #[msg("invalid parameters")]
    InvalidParams,
    #[msg("tables are not the active version")]
    TablesNotActive,
    #[msg("asset not enabled")]
    AssetNotEnabled,
    #[msg("math overflow")]
    MathOverflow,
    #[msg("oracle dependency changed; re-anchoring paused until re-pinned")]
    OracleOutage,
    #[msg("volatility sampler is stale")]
    VolStale,
    // Appended by the deployment-hardening pass.
    #[msg("seed price is outside the z-band of the oracle anchor D*")]
    SeedOutOfBand,
    #[msg("the pm-AMM halt is not set")]
    NotHalted,
    // Appended by the tables hardening (docs/TABLES.md V2.15).
    #[msg("up rung where a larger smile lowers D*; not seeded (fail closed)")]
    SmileNotMonotone,
}
