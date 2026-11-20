//! Pinned dependency builds.
//!
//! An upgradeable program's code lives in its ProgramData account, whose header
//! is `UpgradeableLoaderState::ProgramData { slot, upgrade_authority_address }`
//! serialized with bincode: a 4-byte enum tag (3), the 8-byte last-deploy slot,
//! a 1-byte `Option` tag and 32 bytes of authority = 45 bytes
//! (`solana-loader-v3-interface` `state.rs`, `size_of_programdata_metadata() == 45`;
//! the pm-AMM spike read tag 3 and slot 457,158,853 back from mainnet,
//! INTERFACE.md §1.1).
//!
//! A redeploy always changes the slot, so comparing it with a pinned value
//! detects any upgrade. Airbag pins the pm-AMM (every CPI into it is refused on
//! a mismatch), the Pyth receivers and Wormhole receivers, the Chainlink
//! verifier and Hawkeye.

use crate::error::{GuardError, GuardResult};
use crate::ids::{self, Key};

/// Bincode size of the ProgramData header.
pub const PROGRAM_DATA_METADATA_LEN: usize = 45;
/// `UpgradeableLoaderState::ProgramData` variant index.
pub const PROGRAM_DATA_TAG: u32 = 3;

/// Parsed ProgramData header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProgramDataHeader {
    pub slot: u64,
    pub upgrade_authority: Option<Key>,
}

/// Parse the 45-byte header.
pub fn parse_header(data: &[u8]) -> GuardResult<ProgramDataHeader> {
    if data.len() < PROGRAM_DATA_METADATA_LEN {
        return Err(GuardError::ProgramDataBadLayout);
    }
    let tag = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    if tag != PROGRAM_DATA_TAG {
        return Err(GuardError::ProgramDataBadLayout);
    }
    let mut s = [0u8; 8];
    s.copy_from_slice(&data[4..12]);
    let slot = u64::from_le_bytes(s);
    let upgrade_authority = match data[12] {
        0 => None,
        1 => {
            let mut k = [0u8; 32];
            k.copy_from_slice(&data[13..45]);
            Some(k)
        }
        _ => return Err(GuardError::ProgramDataBadLayout),
    };
    Ok(ProgramDataHeader { slot, upgrade_authority })
}

/// A pinned build: the ProgramData address and the last-deploy slot we audited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProgramPin {
    pub program: Key,
    pub program_data: Key,
    pub slot: u64,
}

impl ProgramPin {
    pub const PM_AMM: ProgramPin = ProgramPin {
        program: ids::PM_AMM_PROGRAM_ID,
        program_data: ids::PM_AMM_PROGRAM_DATA,
        slot: ids::PM_AMM_DEPLOY_SLOT,
    };
    pub const PYTH_RECEIVER_CORE: ProgramPin = ProgramPin {
        program: ids::PYTH_RECEIVER_CORE,
        program_data: ids::PYTH_RECEIVER_CORE_PROGRAM_DATA,
        slot: ids::PYTH_RECEIVER_CORE_DEPLOY_SLOT,
    };
    pub const PYTH_RECEIVER_PRO: ProgramPin = ProgramPin {
        program: ids::PYTH_RECEIVER_PRO,
        program_data: ids::PYTH_RECEIVER_PRO_PROGRAM_DATA,
        slot: ids::PYTH_RECEIVER_PRO_DEPLOY_SLOT,
    };
    pub const PYTH_WORMHOLE_CORE: ProgramPin = ProgramPin {
        program: ids::PYTH_WORMHOLE_CORE,
        program_data: ids::PYTH_WORMHOLE_CORE_PROGRAM_DATA,
        slot: ids::PYTH_WORMHOLE_CORE_DEPLOY_SLOT,
    };
    pub const PYTH_WORMHOLE_PRO: ProgramPin = ProgramPin {
        program: ids::PYTH_WORMHOLE_PRO,
        program_data: ids::PYTH_WORMHOLE_PRO_PROGRAM_DATA,
        slot: ids::PYTH_WORMHOLE_PRO_DEPLOY_SLOT,
    };
    pub const CHAINLINK_VERIFIER: ProgramPin = ProgramPin {
        program: ids::CHAINLINK_VERIFIER,
        program_data: ids::CHAINLINK_VERIFIER_PROGRAM_DATA,
        slot: ids::CHAINLINK_VERIFIER_DEPLOY_SLOT,
    };
    pub const HAWKEYE: ProgramPin = ProgramPin {
        program: ids::HAWKEYE_PROGRAM_ID,
        program_data: ids::HAWKEYE_PROGRAM_DATA,
        slot: ids::HAWKEYE_DEPLOY_SLOT,
    };
}

/// Check a ProgramData account against a pin: owner is the upgradeable loader,
/// the address is the pinned one, and the deploy slot is unchanged.
pub fn check_pinned(owner: &Key, address: &Key, data: &[u8], pin: &ProgramPin) -> GuardResult<ProgramDataHeader> {
    if owner != &ids::BPF_LOADER_UPGRADEABLE_ID {
        return Err(GuardError::ProgramDataWrongOwner);
    }
    if address != &pin.program_data {
        return Err(GuardError::ProgramDataWrongAddress);
    }
    let h = parse_header(data)?;
    if h.slot != pin.slot {
        return Err(GuardError::ProgramUpgraded { found_slot: h.slot, pinned_slot: pin.slot });
    }
    Ok(h)
}

/// Serialize a header (tests and fixtures).
pub fn encode_header(h: &ProgramDataHeader) -> [u8; PROGRAM_DATA_METADATA_LEN] {
    let mut out = [0u8; PROGRAM_DATA_METADATA_LEN];
    out[0..4].copy_from_slice(&PROGRAM_DATA_TAG.to_le_bytes());
    out[4..12].copy_from_slice(&h.slot.to_le_bytes());
    if let Some(a) = h.upgrade_authority {
        out[12] = 1;
        out[13..45].copy_from_slice(&a);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pm_amm_header_as_read_on_mainnet() {
        // INTERFACE.md §1.1: tag 3, slot 457,158,853, authority 2TBg1fas… (Some).
        let h = ProgramDataHeader { slot: 457_158_853, upgrade_authority: Some(ids::PM_AMM_UPGRADE_AUTHORITY) };
        let mut data = encode_header(&h).to_vec();
        data.extend_from_slice(&[0x7f, b'E', b'L', b'F']); // the ELF follows the header
        let got = check_pinned(&ids::BPF_LOADER_UPGRADEABLE_ID, &ids::PM_AMM_PROGRAM_DATA, &data, &ProgramPin::PM_AMM).unwrap();
        assert_eq!(got, h);
    }

    #[test]
    fn detects_upgrades_and_forgeries() {
        let pin = ProgramPin::PM_AMM;
        let upgraded = encode_header(&ProgramDataHeader { slot: 471_000_000, upgrade_authority: None });
        assert_eq!(
            check_pinned(&ids::BPF_LOADER_UPGRADEABLE_ID, &pin.program_data, &upgraded, &pin),
            Err(GuardError::ProgramUpgraded { found_slot: 471_000_000, pinned_slot: 457_158_853 })
        );
        let good = encode_header(&ProgramDataHeader { slot: pin.slot, upgrade_authority: None });
        // forged account with the right bytes but a different owner
        assert_eq!(check_pinned(&[9; 32], &pin.program_data, &good, &pin), Err(GuardError::ProgramDataWrongOwner));
        // another program's ProgramData
        assert_eq!(
            check_pinned(&ids::BPF_LOADER_UPGRADEABLE_ID, &ids::PYTH_RECEIVER_CORE_PROGRAM_DATA, &good, &pin),
            Err(GuardError::ProgramDataWrongAddress)
        );
        // a Buffer (tag 1) or a truncated header
        let mut buf = good;
        buf[0] = 1;
        assert_eq!(parse_header(&buf), Err(GuardError::ProgramDataBadLayout));
        assert_eq!(parse_header(&good[..44]), Err(GuardError::ProgramDataBadLayout));
        let mut bad_opt = good;
        bad_opt[12] = 2;
        assert_eq!(parse_header(&bad_opt), Err(GuardError::ProgramDataBadLayout));
    }
}
