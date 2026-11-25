use anchor_lang::prelude::*;

#[error_code]
pub enum RungsError {
    #[msg("signer is not the rung factory")]
    NotRungFactory,
    #[msg("signer is not the guardian or admin")]
    NotGuardian,
    #[msg("asset is not configured or disabled")]
    AssetNotEnabled,
    #[msg("direction must be 0 (down) or 1 (up)")]
    InvalidDirection,
    #[msg("barrier must be positive")]
    InvalidBarrier,
    #[msg("seed price must be 100..=9900 bps")]
    InvalidSeedPrice,
    #[msg("rung duration too short")]
    InvalidDuration,
    #[msg("name must be 1..=64 bytes")]
    InvalidName,
    #[msg("account is not the derived pm-AMM address")]
    MarketAddressMismatch,
    #[msg("market id already in use; retry with a fresh random id")]
    MarketIdInUse,
    #[msg("rung is not live")]
    RungNotLive,
    #[msg("rung does not belong to this fixing")]
    FixingMismatch,
    #[msg("fixing already settled")]
    FixingSettled,
    #[msg("checkpoint slot out of range")]
    CheckpointSlotInvalid,
    #[msg("checkpoint already recorded; challenge it instead")]
    CheckpointAlreadyRecorded,
    #[msg("checkpoint is not recorded")]
    CheckpointNotRecorded,
    #[msg("challenge window closed")]
    ChallengeWindowClosed,
    #[msg("oracle dependency changed; proofs paused until re-pinned")]
    OracleOutage,
    #[msg("price account owner is not a pinned receiver")]
    ReceiverNotPinned,
    #[msg("print exponent changed")]
    ExponentChanged,
    #[msg("sample too soon after the previous one")]
    SampleTooSoon,
    #[msg("invalid parameters")]
    InvalidParams,
    #[msg("tables not staged")]
    TablesNotStaged,
    #[msg("no queued change")]
    NothingQueued,
    #[msg("destination is not the vault fee pool")]
    VaultFeePoolMismatch,
    #[msg("pin index out of range")]
    PinIndexInvalid,
    #[msg("dependency ProgramData unchanged")]
    DependencyUnchanged,
    #[msg("feature not compiled into this build")]
    FeatureDisabled,
    #[msg("remaining accounts must be (rung, market) pairs")]
    RemainingAccountsMalformed,
    // Appended (not inserted) so every earlier error code keeps its number.
    #[msg("market id must be a random nonzero 48-bit number")]
    InvalidMarketId,
    #[msg("ProgramData account is not the one the applied config pins")]
    PinAccountMismatch,
    // Appended by the P1 correctness pass (review O2).
    #[msg("re-pin must move a pinned program to its live, newer deploy slot")]
    RepinInvalid,
    #[msg("queued re-pin is stale: the pin changed since it was proposed")]
    RepinStale,
    #[msg("volatility samples must take every grid point in order")]
    SampleOutOfOrder,
    // Appended by the deployment-hardening pass (review P1-H1, P1-L1).
    #[msg("stage write out of range, unknown kind, or session incomplete")]
    StageInvalid,
    #[msg("signer may not write or consume this stage")]
    StageNotAuthorized,
    #[msg("staged bytes do not match the expected sha256")]
    StageHashMismatch,
    #[msg("product class must be 0 (cover) or 1 (ladder)")]
    InvalidClass,
    // Appended by the hardening verification pass (P1-L7, a P1-L1 follow-up).
    #[msg("the fixing settles on other feeds than the asset's current config; use another end time")]
    FixingFeedMismatch,
}
