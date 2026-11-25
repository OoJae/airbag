//! `AccountInfo` adapters and Anchor error codes (feature `onchain`).
//!
//! Programs call these from handlers; every function re-validates from raw
//! account bytes and owners, never from caller-supplied values.

use crate::error::GuardError;
use crate::ids::{self, Key};
use crate::program_data::{self, ProgramDataHeader, ProgramPin};
use crate::pyth::{self, AccountView, PriceUpdateV2};
use airbag_math::pm_amm::{LpPosition, MarketState};
use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

/// `Pubkey` from a guard key.
pub fn pk(k: &Key) -> Pubkey {
    Pubkey::new_from_array(*k)
}

/// Anchor error codes for [`GuardError`] (offset 7000 so they never collide
/// with a program's own 6000-range codes).
#[error_code(offset = 7000)]
pub enum GuardCode {
    #[msg("price account owner is not an allowlisted Pyth receiver")]
    WrongOwner,
    #[msg("account data does not parse")]
    BadAccountData,
    #[msg("print is not Full-verified")]
    NotFullyVerified,
    #[msg("print is for another feed")]
    WrongFeed,
    #[msg("print predates the claim arming time")]
    BeforeWindow,
    #[msg("print is after the window end")]
    AfterWindow,
    #[msg("proof window closed")]
    ProofWindowClosed,
    #[msg("print is from the future")]
    FuturePrint,
    #[msg("print is stale")]
    StalePrint,
    #[msg("non-positive price")]
    NonPositivePrice,
    #[msg("arithmetic range")]
    ArithmeticRange,
    #[msg("confidence interval too wide")]
    ConfTooWide,
    #[msg("confidence interval not wide")]
    ConfNotWide,
    #[msg("print is not through the barrier")]
    NotThroughBarrier,
    #[msg("rule (b) needs two different prints")]
    PairSamePrint,
    #[msg("rule (b) prints too close")]
    PairTooClose,
    #[msg("rule (b) prints too far apart")]
    PairTooFar,
    #[msg("prints have different exponents")]
    ExponentMismatch,
    #[msg("checkpoint rule failed")]
    CrossingRuleFailed,
    #[msg("checkpoint print too late")]
    CrossingTooLate,
    #[msg("checkpoint not due")]
    CheckpointNotDue,
    #[msg("challenge window open")]
    ChallengeWindowOpen,
    #[msg("not a valid challenge")]
    NotAValidChallenge,
    #[msg("checkpoints incomplete")]
    CheckpointsIncomplete,
    #[msg("no settlement data")]
    NoSettlementData,
    #[msg("fallback not due")]
    FallbackNotDue,
    #[msg("ProgramData owner is not the upgradeable loader")]
    ProgramDataWrongOwner,
    #[msg("ProgramData address mismatch")]
    ProgramDataWrongAddress,
    #[msg("ProgramData header does not parse")]
    ProgramDataBadLayout,
    #[msg("dependency program was upgraded since it was pinned")]
    ProgramUpgraded,
    #[msg("admin instruction in a durable-nonce transaction")]
    DurableNonceRejected,
    #[msg("required companion instruction missing")]
    MissingCompanionInstruction,
    #[msg("zero amount")]
    ZeroAmount,
    #[msg("cover above the tier cap")]
    CoverAboveTierCap,
    #[msg("reserve would not cover open claims")]
    ReserveInsufficient,
    #[msg("per-rung cap exceeded")]
    RungCapExceeded,
    #[msg("per asset-direction cap exceeded")]
    AssetDirectionCapExceeded,
    #[msg("insufficient free reserve")]
    InsufficientFreeReserve,
    #[msg("timelock not elapsed")]
    TimelockNotElapsed,
    #[msg("market id must be a nonzero 48-bit number")]
    InvalidMarketId,
    #[msg("math overflow")]
    MathOverflow,
    #[msg("D* outside the sales band")]
    DStarOutOfBand,
    #[msg("pool price outside the band around the anchor")]
    PoolOutOfBand,
    #[msg("re-anchor did not move toward the anchor")]
    ReanchorNotToward,
    #[msg("math input rejected")]
    Math,
    #[msg("average fill outside (0, 1]")]
    BadFill,
    #[msg("claim is not open")]
    ClaimNotOpen,
    #[msg("escrow accounting mismatch")]
    EscrowMismatch,
    #[msg("Chainlink report rejected")]
    ChainlinkBadReport,
    #[msg("Hawkeye return data rejected")]
    HawkeyeBadReturn,
    #[msg("Phoenix trader account mismatch")]
    TraderAccountMismatch,
    // Appended (never inserted) so every earlier code keeps its number.
    #[msg("checkpoint recording closed: the fallback is due; challenge instead")]
    CheckpointRecordingClosed,
    #[msg("a pm-AMM CPI moved the reserve by an unexpected amount")]
    ReserveDelta,
    #[msg("premium below the swap input")]
    PremiumTooLow,
    #[msg("premium fee rate below the exact 1/49")]
    FeeRateTooLow,
    #[msg("print is not the crossing print of the required grid point")]
    NotGridCrossing,
    // appended by the deployment-hardening pass
    #[msg("product-class cap exceeded (share of the reserve)")]
    ClassCapExceeded,
}

impl From<GuardError> for GuardCode {
    fn from(e: GuardError) -> Self {
        use GuardError as E;
        match e {
            E::WrongOwner => GuardCode::WrongOwner,
            E::BadAccountData => GuardCode::BadAccountData,
            E::NotFullyVerified { .. } => GuardCode::NotFullyVerified,
            E::WrongFeed => GuardCode::WrongFeed,
            E::BeforeWindow { .. } => GuardCode::BeforeWindow,
            E::AfterWindow { .. } => GuardCode::AfterWindow,
            E::ProofWindowClosed { .. } => GuardCode::ProofWindowClosed,
            E::FuturePrint { .. } => GuardCode::FuturePrint,
            E::StalePrint { .. } => GuardCode::StalePrint,
            E::NonPositivePrice => GuardCode::NonPositivePrice,
            E::ArithmeticRange => GuardCode::ArithmeticRange,
            E::ConfTooWide { .. } => GuardCode::ConfTooWide,
            E::ConfNotWide => GuardCode::ConfNotWide,
            E::NotThroughBarrier => GuardCode::NotThroughBarrier,
            E::PairSamePrint => GuardCode::PairSamePrint,
            E::PairTooClose { .. } => GuardCode::PairTooClose,
            E::PairTooFar { .. } => GuardCode::PairTooFar,
            E::ExponentMismatch => GuardCode::ExponentMismatch,
            E::CrossingRuleFailed { .. } => GuardCode::CrossingRuleFailed,
            E::CrossingTooLate { .. } => GuardCode::CrossingTooLate,
            E::CheckpointNotDue { .. } => GuardCode::CheckpointNotDue,
            E::ChallengeWindowOpen { .. } => GuardCode::ChallengeWindowOpen,
            E::NotAValidChallenge => GuardCode::NotAValidChallenge,
            E::CheckpointsIncomplete => GuardCode::CheckpointsIncomplete,
            E::NoSettlementData => GuardCode::NoSettlementData,
            E::FallbackNotDue { .. } => GuardCode::FallbackNotDue,
            E::ProgramDataWrongOwner => GuardCode::ProgramDataWrongOwner,
            E::ProgramDataWrongAddress => GuardCode::ProgramDataWrongAddress,
            E::ProgramDataBadLayout => GuardCode::ProgramDataBadLayout,
            E::ProgramUpgraded { .. } => GuardCode::ProgramUpgraded,
            E::DurableNonceRejected => GuardCode::DurableNonceRejected,
            E::MissingCompanionInstruction => GuardCode::MissingCompanionInstruction,
            E::ZeroAmount => GuardCode::ZeroAmount,
            E::CoverAboveTierCap { .. } => GuardCode::CoverAboveTierCap,
            E::ReserveInsufficient { .. } => GuardCode::ReserveInsufficient,
            E::RungCapExceeded { .. } => GuardCode::RungCapExceeded,
            E::AssetDirectionCapExceeded { .. } => GuardCode::AssetDirectionCapExceeded,
            E::InsufficientFreeReserve { .. } => GuardCode::InsufficientFreeReserve,
            E::TimelockNotElapsed { .. } => GuardCode::TimelockNotElapsed,
            E::InvalidMarketId => GuardCode::InvalidMarketId,
            E::MathOverflow => GuardCode::MathOverflow,
            E::DStarOutOfBand { .. } => GuardCode::DStarOutOfBand,
            E::PoolOutOfBand => GuardCode::PoolOutOfBand,
            E::ReanchorNotToward => GuardCode::ReanchorNotToward,
            E::Math => GuardCode::Math,
            E::BadFill => GuardCode::BadFill,
            E::ClaimNotOpen => GuardCode::ClaimNotOpen,
            E::EscrowMismatch => GuardCode::EscrowMismatch,
            E::ChainlinkBadReport => GuardCode::ChainlinkBadReport,
            E::HawkeyeBadReturn => GuardCode::HawkeyeBadReturn,
            E::TraderAccountMismatch => GuardCode::TraderAccountMismatch,
            E::CheckpointRecordingClosed { .. } => GuardCode::CheckpointRecordingClosed,
            E::ReserveDelta { .. } => GuardCode::ReserveDelta,
            E::PremiumTooLow { .. } => GuardCode::PremiumTooLow,
            E::FeeRateTooLow => GuardCode::FeeRateTooLow,
            E::NotGridCrossing { .. } => GuardCode::NotGridCrossing,
            E::ClassCapExceeded { .. } => GuardCode::ClassCapExceeded,
        }
    }
}

impl From<GuardError> for anchor_lang::error::Error {
    fn from(e: GuardError) -> Self {
        msg!("airbag_guard: {:?}", e);
        GuardCode::from(e).into()
    }
}

/// Validate a Pyth price account (owner allowlist, discriminator, Full).
pub fn read_print(ai: &AccountInfo, receivers: &[Key]) -> Result<PriceUpdateV2> {
    let owner = ai.owner.to_bytes();
    let data = ai.try_borrow_data()?;
    Ok(pyth::accept_print(AccountView { owner: &owner, data: &data }, receivers)?)
}

/// Run `f` over the account as an [`AccountView`].
pub fn with_view<T>(ai: &AccountInfo, f: impl FnOnce(AccountView<'_>) -> core::result::Result<T, GuardError>) -> Result<T> {
    let owner = ai.owner.to_bytes();
    let data = ai.try_borrow_data()?;
    Ok(f(AccountView { owner: &owner, data: &data })?)
}

/// Check a ProgramData account against a pin (owner, address, deploy slot).
pub fn check_pin(program_data: &AccountInfo, pin: &ProgramPin) -> Result<ProgramDataHeader> {
    let owner = program_data.owner.to_bytes();
    let key = program_data.key.to_bytes();
    let data = program_data.try_borrow_data()?;
    Ok(program_data::check_pinned(&owner, &key, &data, pin)?)
}

/// The pm-AMM slot guard: refuse every CPI into a pm-AMM build we have not pinned.
pub fn check_pm_amm_pin(program_data: &AccountInfo, pinned_slot: u64) -> Result<()> {
    let pin = ProgramPin { slot: pinned_slot, ..ProgramPin::PM_AMM };
    check_pin(program_data, &pin)?;
    Ok(())
}

fn require_ix_sysvar(ix_sysvar: &AccountInfo) -> Result<()> {
    if ix_sysvar.key.to_bytes() != ids::SYSVAR_INSTRUCTIONS_ID {
        return Err(GuardError::BadAccountData.into());
    }
    Ok(())
}

/// Admin hardening: reject when instruction 0 is AdvanceNonceAccount.
pub fn reject_durable_nonce(ix_sysvar: &AccountInfo) -> Result<()> {
    require_ix_sysvar(ix_sysvar)?;
    let first = load_instruction_at_checked(0, ix_sysvar)?;
    crate::nonce::reject_if_durable_nonce(&first.program_id.to_bytes(), &first.data)?;
    Ok(())
}

/// Require that some instruction AFTER the current one in this transaction
/// calls `program` with an 8-byte discriminator `disc` and lists `account`.
/// Used by `create_rung` to make the pm-AMM init and the vault's first deposit
/// atomic (INTERFACE.md §13.2.2).
pub fn require_following_instruction(ix_sysvar: &AccountInfo, program: &Key, disc: &[u8; 8], account: &Pubkey) -> Result<()> {
    require_ix_sysvar(ix_sysvar)?;
    let current = load_current_index_checked(ix_sysvar)? as usize;
    // A transaction carries at most 64 top-level instructions.
    for i in current + 1..current + 64 {
        let ix = match load_instruction_at_checked(i, ix_sysvar) {
            Ok(ix) => ix,
            Err(_) => break,
        };
        if ix.program_id.to_bytes() == *program
            && ix.data.len() >= 8
            && ix.data[..8] == disc[..]
            && ix.accounts.iter().any(|m| m.pubkey == *account)
        {
            return Ok(());
        }
    }
    Err(GuardError::MissingCompanionInstruction.into())
}

/// Decode a pm-AMM `Market` account (owner and discriminator checked).
pub fn read_market(ai: &AccountInfo) -> Result<MarketState> {
    if ai.owner.to_bytes() != ids::PM_AMM_PROGRAM_ID {
        return Err(GuardError::WrongOwner.into());
    }
    let data = ai.try_borrow_data()?;
    MarketState::decode(&data).map_err(|_| GuardError::BadAccountData.into())
}

/// Decode a pm-AMM `LpPosition` account (owner and discriminator checked).
pub fn read_lp_position(ai: &AccountInfo) -> Result<LpPosition> {
    if ai.owner.to_bytes() != ids::PM_AMM_PROGRAM_ID {
        return Err(GuardError::WrongOwner.into());
    }
    let data = ai.try_borrow_data()?;
    LpPosition::decode(&data).map_err(|_| GuardError::BadAccountData.into())
}

/// SPL token amount at offset 64 (owner must be the token program).
pub fn token_amount(ai: &AccountInfo) -> Result<u64> {
    if ai.owner.to_bytes() != ids::TOKEN_PROGRAM_ID {
        return Err(GuardError::WrongOwner.into());
    }
    let d = ai.try_borrow_data()?;
    if d.len() < 72 {
        return Err(GuardError::BadAccountData.into());
    }
    let mut a = [0u8; 8];
    a.copy_from_slice(&d[64..72]);
    Ok(u64::from_le_bytes(a))
}

#[cfg(test)]
mod tests {
    use super::*;
    use solana_instructions_sysvar::construct_instructions_data;
    use anchor_lang::solana_program::instruction::{BorrowedAccountMeta, BorrowedInstruction};

    fn sysvar_image(ixs: &[(Pubkey, Vec<Pubkey>, Vec<u8>)], current: u16) -> Vec<u8> {
        let borrowed: Vec<BorrowedInstruction> = ixs
            .iter()
            .map(|(p, accs, data)| BorrowedInstruction {
                program_id: p,
                accounts: accs.iter().map(|k| BorrowedAccountMeta { pubkey: k, is_signer: false, is_writable: false }).collect(),
                data,
            })
            .collect();
        let mut d = construct_instructions_data(&borrowed);
        let n = d.len();
        d[n - 2..].copy_from_slice(&current.to_le_bytes());
        d
    }

    fn with_sysvar<R>(data: &mut [u8], f: impl FnOnce(&AccountInfo) -> R) -> R {
        let key = pk(&ids::SYSVAR_INSTRUCTIONS_ID);
        let owner = Pubkey::new_from_array(ids::b58("Sysvar1111111111111111111111111111111111111"));
        let mut lamports = 0u64;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, data, &owner, false);
        f(&ai)
    }

    #[test]
    fn durable_nonce_transactions_are_rejected() {
        let system = pk(&ids::SYSTEM_PROGRAM_ID);
        let me = pk(&ids::AIRBAG_RUNGS_ID);
        let mut nonce_tx = sysvar_image(&[(system, vec![], vec![4, 0, 0, 0]), (me, vec![], vec![1; 8])], 1);
        let err = with_sysvar(&mut nonce_tx, reject_durable_nonce).unwrap_err();
        assert!(format!("{err:?}").contains("DurableNonceRejected"), "{err:?}");
        let budget = Pubkey::new_from_array(ids::b58("ComputeBudget111111111111111111111111111111"));
        let mut normal_tx = sysvar_image(&[(budget, vec![], vec![2, 0, 0, 0, 0]), (me, vec![], vec![1; 8])], 1);
        assert!(with_sysvar(&mut normal_tx, reject_durable_nonce).is_ok());
    }

    #[test]
    fn companion_instruction_must_follow() {
        let rungs = pk(&ids::AIRBAG_RUNGS_ID);
        let vault = pk(&ids::AIRBAG_VAULT_ID);
        let rung = Pubkey::new_from_array([5; 32]);
        let disc = [9u8; 8];
        let mut seed_data = disc.to_vec();
        seed_data.extend_from_slice(&7u64.to_le_bytes());
        // create_rung at index 0, seed_rung at index 1 listing the rung: accepted
        let mut ok = sysvar_image(&[(rungs, vec![rung], vec![1; 8]), (vault, vec![rung], seed_data.clone())], 0);
        assert!(with_sysvar(&mut ok, |ai| require_following_instruction(ai, &ids::AIRBAG_VAULT_ID, &disc, &rung)).is_ok());
        // seed before create: rejected (must FOLLOW)
        let mut before = sysvar_image(&[(vault, vec![rung], seed_data.clone()), (rungs, vec![rung], vec![1; 8])], 1);
        assert!(with_sysvar(&mut before, |ai| require_following_instruction(ai, &ids::AIRBAG_VAULT_ID, &disc, &rung)).is_err());
        // seed for another rung: rejected
        let other = Pubkey::new_from_array([6; 32]);
        let mut wrong = sysvar_image(&[(rungs, vec![rung], vec![1; 8]), (vault, vec![other], seed_data)], 0);
        assert!(with_sysvar(&mut wrong, |ai| require_following_instruction(ai, &ids::AIRBAG_VAULT_ID, &disc, &rung)).is_err());
    }

    #[test]
    fn guard_errors_map_to_offset_codes() {
        let e: anchor_lang::error::Error = GuardError::DurableNonceRejected.into();
        match e {
            anchor_lang::error::Error::AnchorError(a) => {
                assert_eq!(a.error_code_number, 7000 + GuardCode::DurableNonceRejected as u32);
                assert!(a.error_code_number >= 7000);
            }
            other => panic!("{other:?}"),
        }
        // Codes added by the 2026-11-20 review are appended, so every earlier
        // code keeps its number (docs/REVIEW-programs.md §4).
        assert_eq!(GuardCode::TraderAccountMismatch as u32, 50);
        assert_eq!(GuardCode::CheckpointRecordingClosed as u32, 51);
        assert_eq!(GuardCode::ReserveDelta as u32, 52);
        // P1 correctness pass: appended after ReserveDelta
        assert_eq!(GuardCode::PremiumTooLow as u32, 53);
        assert_eq!(GuardCode::FeeRateTooLow as u32, 54);
        assert_eq!(GuardCode::NotGridCrossing as u32, 55);
        assert_eq!(GuardCode::ClassCapExceeded as u32, 56);
    }

    #[test]
    fn real_pyth_fixture_through_account_info() {
        // spikes/oracles/fixtures/sol_usd.core.snap1.b64: a mainnet Core push account.
        use base64::Engine;
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spikes/oracles/fixtures");
        let Ok(b64) = std::fs::read_to_string(dir.join("sol_usd.core.snap1.b64")) else {
            eprintln!("oracle fixtures not present; skipping");
            return;
        };
        let mut data = base64::engine::general_purpose::STANDARD.decode(b64.trim()).unwrap();
        let key = Pubkey::new_from_array([1; 32]);
        let owner = pk(&ids::PYTH_RECEIVER_CORE);
        let mut lamports = 0u64;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false);
        let u = read_print(&ai, &ids::DEFAULT_PYTH_RECEIVERS).unwrap();
        assert_eq!(u.price_message.feed_id, ids::FEED_SOL_USD);
        assert_eq!(u.price_message.exponent, -8);
        let wrong = pk(&ids::PYTH_PUSH_ORACLE_CORE);
        let mut data2 = data.clone();
        let mut l2 = 0u64;
        let ai2 = AccountInfo::new(&key, false, false, &mut l2, &mut data2, &wrong, false);
        assert!(read_print(&ai2, &ids::DEFAULT_PYTH_RECEIVERS).is_err());
    }
}
