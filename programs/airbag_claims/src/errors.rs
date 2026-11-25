use anchor_lang::prelude::*;

#[error_code]
pub enum ClaimsError {
    #[msg("new sales are paused")]
    SalesPaused,
    #[msg("rung is not live")]
    RungNotLive,
    #[msg("too close to expiry for this action")]
    TooLate,
    #[msg("sales are locked around a scheduled event")]
    EventLock,
    #[msg("invalid mode")]
    InvalidMode,
    #[msg("invalid trigger rule")]
    InvalidRule,
    #[msg("premium above the buyer's maximum")]
    PremiumAboveMax,
    #[msg("the swap minted fewer than 2X YES")]
    SwapOutputShort,
    #[msg("claim belongs to another rung")]
    ClaimRungMismatch,
    #[msg("destination is not the claim owner's USDC account")]
    DestinationNotOwner,
    #[msg("oracle dependency changed; proofs paused until re-pinned")]
    OracleOutage,
    #[msg("claims cannot expire yet")]
    ExpiryNotDue,
    #[msg("remaining accounts malformed")]
    RemainingAccountsMalformed,
    #[msg("feature not compiled into this build")]
    FeatureDisabled,
    #[msg("asset not enabled")]
    AssetNotEnabled,
    #[msg("tables are not the active version")]
    TablesNotActive,
    #[msg("missing account for this rule")]
    MissingAccount,
    #[msg("bounty destination is not owned by the bounty recipient")]
    BountyRecipientMismatch,
    #[msg("claim is still open")]
    ClaimStillOpen,
    #[msg("math overflow")]
    MathOverflow,
    #[msg("creator_usdc is not ATA(MarketAuthority, USDC)")]
    CreatorFeeAccountMismatch,
    #[msg("cover below the 1 USDC minimum")]
    CoverTooSmall,
    #[msg("volatility sampler is stale")]
    VolStale,
    // Appended by the P1 correctness pass.
    #[msg("no Pyth receiver stack is fully pinned; claims cannot expire while proofs are impossible")]
    NoPinnedOracleStack,
    // Appended by the deployment-hardening pass.
    #[msg("too many claims in one prove_touch batch")]
    BatchTooLarge,
    // Appended by the tables hardening (docs/TABLES.md V2.15).
    #[msg("up rung where a larger smile lowers D*; refused (fail closed)")]
    SmileNotMonotone,
}
