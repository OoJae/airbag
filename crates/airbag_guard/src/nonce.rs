//! Durable-nonce rejection for admin instructions (PLAN.md "Safety": the Drift
//! vector — a pre-signed durable-nonce transaction executed long after the
//! signers approved it).
//!
//! The runtime requires a durable-nonce transaction to start with
//! `SystemInstruction::AdvanceNonceAccount`, so it suffices to look at
//! instruction 0. That instruction is variant 4 of `SystemInstruction`
//! (CreateAccount 0, Assign 1, Transfer 2, CreateAccountWithSeed 3,
//! AdvanceNonceAccount 4; solana-system-interface `instruction.rs`), encoded by
//! bincode as a little-endian u32, so its data starts with `04 00 00 00`.

use crate::error::{GuardError, GuardResult};
use crate::ids::{Key, SYSTEM_PROGRAM_ID};

/// bincode tag of `SystemInstruction::AdvanceNonceAccount`.
pub const ADVANCE_NONCE_ACCOUNT_TAG: u32 = 4;

/// Is this instruction an AdvanceNonceAccount?
pub fn is_advance_nonce(program_id: &Key, data: &[u8]) -> bool {
    program_id == &SYSTEM_PROGRAM_ID
        && data.len() >= 4
        && u32::from_le_bytes([data[0], data[1], data[2], data[3]]) == ADVANCE_NONCE_ACCOUNT_TAG
}

/// Reject when the transaction's first instruction advances a nonce.
pub fn reject_if_durable_nonce(first_program_id: &Key, first_data: &[u8]) -> GuardResult<()> {
    if is_advance_nonce(first_program_id, first_data) {
        Err(GuardError::DurableNonceRejected)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_advance_nonce_only() {
        assert!(is_advance_nonce(&SYSTEM_PROGRAM_ID, &[4, 0, 0, 0]));
        assert_eq!(reject_if_durable_nonce(&SYSTEM_PROGRAM_ID, &[4, 0, 0, 0]), Err(GuardError::DurableNonceRejected));
        // a System transfer (tag 2) or compute-budget instruction first is fine
        assert!(reject_if_durable_nonce(&SYSTEM_PROGRAM_ID, &[2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]).is_ok());
        assert!(reject_if_durable_nonce(&crate::ids::b58("ComputeBudget111111111111111111111111111111"), &[4, 0, 0, 0]).is_ok());
        // WithdrawNonceAccount (5) is not the durable-nonce marker
        assert!(!is_advance_nonce(&SYSTEM_PROGRAM_ID, &[5, 0, 0, 0]));
        assert!(!is_advance_nonce(&SYSTEM_PROGRAM_ID, &[4, 0]));
    }
}
