//! Status codes returned by every export (0 = ok).
//!
//! | range | source |
//! |---|---|
//! | 1001–1003 | `airbag_math::MathError` (Domain, Overflow, InvalidInput) |
//! | 6000–6015 | `airbag_math::pm_amm::PmAmmError`: the pm-AMM's own Anchor codes |
//! | 7000–7056 | `airbag_guard::GuardError`: `7000 + index`, the same numbers the programs return (`airbag_guard::onchain::GuardCode`) |
//! | 9001–9002 | quote search: unreachable target, zero target |
//! | 9101–9102 | account image: too short, bad discriminator |
//! | 9201–9203 | ABI: short input, bad enum tag, unknown op |

use airbag_guard::GuardError;
use airbag_math::pm_amm::quote::QuoteError;
use airbag_math::pm_amm::{DecodeError, PmAmmError};
use airbag_math::premium::ClaimQuoteError;
use airbag_math::MathError;

pub const UNREACHABLE: u32 = 9001;
pub const ZERO_TARGET: u32 = 9002;
pub const IMAGE_TOO_SHORT: u32 = 9101;
pub const IMAGE_BAD_DISCRIMINATOR: u32 = 9102;
pub const SHORT_INPUT: u32 = 9201;
pub const BAD_TAG: u32 = 9202;
pub const UNKNOWN_OP: u32 = 9203;

pub fn math(e: MathError) -> u32 {
    match e {
        MathError::Domain => 1001,
        MathError::Overflow => 1002,
        MathError::InvalidInput => 1003,
    }
}

pub fn pm(e: PmAmmError) -> u32 {
    e.code()
}

pub fn quote(e: QuoteError) -> u32 {
    match e {
        QuoteError::PmAmm(p) => p.code(),
        QuoteError::Unreachable => UNREACHABLE,
        QuoteError::ZeroTarget => ZERO_TARGET,
    }
}

pub fn claim_quote(e: ClaimQuoteError) -> u32 {
    match e {
        ClaimQuoteError::Quote(q) => quote(q),
        ClaimQuoteError::Math(m) => math(m),
    }
}

pub fn decode(e: DecodeError) -> u32 {
    match e {
        DecodeError::TooShort => IMAGE_TOO_SHORT,
        DecodeError::BadDiscriminator => IMAGE_BAD_DISCRIMINATOR,
    }
}

/// `7000 + index` in `GuardError` declaration order, which is the order of
/// `airbag_guard::onchain::GuardCode` (pinned by its `guard_errors_map_to_offset_codes`
/// test; checked against `GuardCode::from` in this crate's tests).
pub fn guard(e: GuardError) -> u32 {
    use GuardError as E;
    7000 + match e {
        E::WrongOwner => 0,
        E::BadAccountData => 1,
        E::NotFullyVerified { .. } => 2,
        E::WrongFeed => 3,
        E::BeforeWindow { .. } => 4,
        E::AfterWindow { .. } => 5,
        E::ProofWindowClosed { .. } => 6,
        E::FuturePrint { .. } => 7,
        E::StalePrint { .. } => 8,
        E::NonPositivePrice => 9,
        E::ArithmeticRange => 10,
        E::ConfTooWide { .. } => 11,
        E::ConfNotWide => 12,
        E::NotThroughBarrier => 13,
        E::PairSamePrint => 14,
        E::PairTooClose { .. } => 15,
        E::PairTooFar { .. } => 16,
        E::ExponentMismatch => 17,
        E::CrossingRuleFailed { .. } => 18,
        E::CrossingTooLate { .. } => 19,
        E::CheckpointNotDue { .. } => 20,
        E::ChallengeWindowOpen { .. } => 21,
        E::NotAValidChallenge => 22,
        E::CheckpointsIncomplete => 23,
        E::NoSettlementData => 24,
        E::FallbackNotDue { .. } => 25,
        E::ProgramDataWrongOwner => 26,
        E::ProgramDataWrongAddress => 27,
        E::ProgramDataBadLayout => 28,
        E::ProgramUpgraded { .. } => 29,
        E::DurableNonceRejected => 30,
        E::MissingCompanionInstruction => 31,
        E::ZeroAmount => 32,
        E::CoverAboveTierCap { .. } => 33,
        E::ReserveInsufficient { .. } => 34,
        E::RungCapExceeded { .. } => 35,
        E::AssetDirectionCapExceeded { .. } => 36,
        E::InsufficientFreeReserve { .. } => 37,
        E::TimelockNotElapsed { .. } => 38,
        E::InvalidMarketId => 39,
        E::MathOverflow => 40,
        E::DStarOutOfBand { .. } => 41,
        E::PoolOutOfBand => 42,
        E::ReanchorNotToward => 43,
        E::Math => 44,
        E::BadFill => 45,
        E::ClaimNotOpen => 46,
        E::EscrowMismatch => 47,
        E::ChainlinkBadReport => 48,
        E::HawkeyeBadReturn => 49,
        E::TraderAccountMismatch => 50,
        E::CheckpointRecordingClosed { .. } => 51,
        E::ReserveDelta { .. } => 52,
        E::PremiumTooLow { .. } => 53,
        E::FeeRateTooLow => 54,
        E::NotGridCrossing { .. } => 55,
        E::ClassCapExceeded { .. } => 56,
    }
}
