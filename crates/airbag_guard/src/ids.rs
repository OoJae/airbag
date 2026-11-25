//! Program ids, fixed addresses and pinned deploy slots.
//!
//! Every external value here was read from mainnet or from pinned source code
//! by the P0 spikes; the source is cited next to each group. The three Airbag
//! program ids are the real program ids (2026-11-25; keypairs in the git-ignored
//! `keys/programs/`, not yet deployed). They must change together with
//! `Anchor.toml`, each `declare_id!` and `airbag_vault::constants::CLAIMS_PROGRAM_ID`
//! (a unit test in each program checks that `crate::ID` equals the constant here).
//!
//! Keys are decoded from base58 at compile time by [`b58`]; an invalid string
//! or one that does not encode exactly 32 bytes fails the build.

/// A 32-byte account address.
pub type Key = [u8; 32];

const B58_ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Compile-time base58 decoder for 32-byte addresses (panics at compile time on
/// bad input).
pub const fn b58(s: &str) -> Key {
    let bytes = s.as_bytes();
    let mut out = [0u8; 32];
    let mut leading = 0;
    while leading < bytes.len() && bytes[leading] == b'1' {
        leading += 1;
    }
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        let mut d = 0usize;
        let mut found = false;
        while d < 58 {
            if B58_ALPHABET[d] == c {
                found = true;
                break;
            }
            d += 1;
        }
        if !found {
            panic!("invalid base58 character");
        }
        let mut carry = d as u32;
        let mut j = 32;
        while j > 0 {
            j -= 1;
            let v = (out[j] as u32) * 58 + carry;
            out[j] = (v & 0xff) as u8;
            carry = v >> 8;
        }
        if carry != 0 {
            panic!("base58 value does not fit 32 bytes");
        }
        i += 1;
    }
    let mut zeros = 0;
    while zeros < 32 && out[zeros] == 0 {
        zeros += 1;
    }
    if zeros != leading && !(zeros == 32 && leading >= 32) {
        panic!("base58 string does not encode exactly 32 bytes");
    }
    out
}

/// Compile-time hex decoder for 32-byte ids (feed ids, stream ids).
pub const fn hex32(s: &str) -> [u8; 32] {
    let b = s.as_bytes();
    if b.len() != 64 {
        panic!("hex32 needs 64 hex digits");
    }
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        out[i] = (nibble(b[2 * i]) << 4) | nibble(b[2 * i + 1]);
        i += 1;
    }
    out
}

const fn nibble(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        b'a'..=b'f' => c - b'a' + 10,
        b'A'..=b'F' => c - b'A' + 10,
        _ => panic!("invalid hex digit"),
    }
}

// ---------------------------------------------------------------------------
// Airbag programs (real ids, see module docs)
// ---------------------------------------------------------------------------
pub const AIRBAG_RUNGS_ID_STR: &str = "AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2";
pub const AIRBAG_VAULT_ID_STR: &str = "AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6";
pub const AIRBAG_CLAIMS_ID_STR: &str = "AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe";
pub const AIRBAG_RUNGS_ID: Key = b58(AIRBAG_RUNGS_ID_STR);
pub const AIRBAG_VAULT_ID: Key = b58(AIRBAG_VAULT_ID_STR);
pub const AIRBAG_CLAIMS_ID: Key = b58(AIRBAG_CLAIMS_ID_STR);

/// PDA seeds shared across programs (each program also uses them for its own
/// PDAs; the other programs need them to derive and check addresses).
pub mod seeds {
    /// airbag_rungs: the pm-AMM `market.authority` and rent payer (System-owned, no data).
    pub const MARKET_AUTHORITY: &[u8] = b"authority";
    pub const CONFIG: &[u8] = b"config";
    /// airbag_rungs: the queued (timelocked) config, kept apart so `Config` stays small.
    pub const PENDING_CONFIG: &[u8] = b"pending_config";
    /// airbag_rungs: the pin-only re-allowlist queue (24 h, review O2).
    pub const PENDING_REPIN: &[u8] = b"pending_repin";
    /// airbag_rungs: the staging buffer of a config or tables write too large
    /// for one packet (`["stage", kind]`, review P1-H1).
    pub const STAGE: &[u8] = b"stage";
    pub const RUNG: &[u8] = b"rung";
    pub const FIXING: &[u8] = b"fixing";
    pub const VOL: &[u8] = b"vol";
    pub const TABLES: &[u8] = b"tables";
    /// airbag_vault: state, the signing authority (owns the reserve and LP), inventory.
    pub const VAULT: &[u8] = b"vault";
    pub const VAULT_AUTHORITY: &[u8] = b"vault_authority";
    pub const INVENTORY: &[u8] = b"inventory";
    pub const FEE_POOL: &[u8] = b"fee_pool";
    pub const BOUNTY_POOL: &[u8] = b"bounty_pool";
    pub const CAPTAINS_POOL: &[u8] = b"captains_pool";
    /// airbag_claims: the CPI signer the vault trusts, escrows, claims.
    pub const CLAIMS_AUTHORITY: &[u8] = b"claims_authority";
    pub const ESCROW: &[u8] = b"escrow";
    pub const CLAIM: &[u8] = b"claim";
    /// airbag_claims: Chainlink `user` signer (rule c), so Chainlink can allowlist one address.
    pub const CHAINLINK_USER: &[u8] = b"cl_user";
    /// airbag_claims: the Phoenix DEPOSIT_PERMISSION delegate for native Catch (feature `phoenix`).
    pub const CATCHER: &[u8] = b"catcher";
}

// ---------------------------------------------------------------------------
// System, SPL, sysvars
// ---------------------------------------------------------------------------
pub const SYSTEM_PROGRAM_ID: Key = [0u8; 32];
pub const TOKEN_PROGRAM_ID: Key = b58("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Key = b58("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const BPF_LOADER_UPGRADEABLE_ID: Key = b58("BPFLoaderUpgradeab1e11111111111111111111111");
pub const SYSVAR_INSTRUCTIONS_ID: Key = b58("Sysvar1nstructions1111111111111111111111111");
/// Metaplex Token Metadata; pm-AMM `initialize_market` CPIs it twice
/// (spikes/pm-amm/INTERFACE.md §2.2, deps table §1.4).
pub const TOKEN_METADATA_PROGRAM_ID: Key = b58("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// Mainnet USDC (classic SPL Token; INTERFACE.md §2.2, Phoenix NOTES.md §4.4).
pub const USDC_MINT_MAINNET: Key = b58("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

// ---------------------------------------------------------------------------
// PREDICT pm-AMM. Source: spikes/pm-amm/INTERFACE.md §1.1 (getAccountInfo on the
// program and ProgramData, ctx slots 471,514,870 / 471,514,879) and §2.2.
// ---------------------------------------------------------------------------
pub const PM_AMM_PROGRAM_ID: Key = b58("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/// `find_program_address([program_id], BPFLoaderUpgradeable)`; matches the RPC read.
pub const PM_AMM_PROGRAM_DATA: Key = b58("4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF");
/// Last deploy slot of the audited-by-us bytecode (ELF sha256 below).
pub const PM_AMM_DEPLOY_SLOT: u64 = 457_158_853;
/// Single-key upgrade authority (the reason for the slot pin).
pub const PM_AMM_UPGRADE_AUTHORITY: Key = b58("2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7");
/// sha256 of the exact 1,513,032-byte ELF; pin it off-chain in keepers and CI.
pub const PM_AMM_ELF_SHA256_HEX: &str =
    "cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457";
/// `dao_usdc` must be owned by this key (`swap.rs:26,99-104`).
pub const PM_AMM_PROTOCOL_DAO: Key = b58("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
/// The DAO's mainnet USDC ATA (derived and read back, ctx slot 471,518,607).
pub const PM_AMM_DAO_USDC_ATA_MAINNET: Key = b58("HdLPMNJ9M65hzrDbzAyeBZAuLz95fq61C9xUCRv65QN6");

// ---------------------------------------------------------------------------
// Pyth. Source: spikes/oracles/NOTES.md §1.1 and fixtures/program_probe.json
// (getAccountInfo at probe slot 471,516,139). All seven programs share upgrade
// authority 6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT.
// ---------------------------------------------------------------------------
pub const PYTH_RECEIVER_CORE: Key = b58("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
pub const PYTH_RECEIVER_CORE_PROGRAM_DATA: Key = b58("96QrNCjmh32H9quY9DX4NEH81nECVsbkATBDZeoVbvLV");
pub const PYTH_RECEIVER_CORE_DEPLOY_SLOT: u64 = 327_047_637;
pub const PYTH_RECEIVER_PRO: Key = b58("rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp");
pub const PYTH_RECEIVER_PRO_PROGRAM_DATA: Key = b58("3UV7w2yTaqVcUAbWm1KUXdcE1Ziw8CfyyCpZvhKFkPfX");
pub const PYTH_RECEIVER_PRO_DEPLOY_SLOT: u64 = 417_825_260;
pub const PYTH_WORMHOLE_CORE: Key = b58("HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ");
pub const PYTH_WORMHOLE_CORE_PROGRAM_DATA: Key = b58("CmumsQAU6TvqW2VLFVySBjQYKqKDeUPMBVdrxJ2YoK1");
pub const PYTH_WORMHOLE_CORE_DEPLOY_SLOT: u64 = 441_901_675;
pub const PYTH_WORMHOLE_PRO: Key = b58("HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL");
pub const PYTH_WORMHOLE_PRO_PROGRAM_DATA: Key = b58("9hLWdeVhSG9ufuQFA5d6zUoZ6qXoMRWrS8i4HGFHnR1x");
pub const PYTH_WORMHOLE_PRO_DEPLOY_SLOT: u64 = 417_825_233;
/// Push-oracle programs. They do NOT own price accounts (the receivers do); a
/// guard that accepted them as owners would be wrong (NOTES.md §5a check 1).
pub const PYTH_PUSH_ORACLE_CORE: Key = b58("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
pub const PYTH_PUSH_ORACLE_PRO: Key = b58("pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou");

/// Feed ids (`hermes_id`, https://pyth.dourolabs.app/v1/symbols, NOTES.md §1.2).
pub const FEED_BTC_USD: [u8; 32] =
    hex32("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43");
pub const FEED_ETH_USD: [u8; 32] =
    hex32("ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace");
pub const FEED_SOL_USD: [u8; 32] =
    hex32("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");

// ---------------------------------------------------------------------------
// Chainlink Data Streams (rule c). Source: NOTES.md §4, program_probe.json,
// fixtures/chainlink_verify_example.json (mainnet tx F7t8WvTL…).
// The verifier program, its accounts and the discriminator are confirmed on
// mainnet; whether verification stays open to any signer is NOT (open question).
// ---------------------------------------------------------------------------
pub const CHAINLINK_VERIFIER: Key = b58("Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c");
pub const CHAINLINK_VERIFIER_PROGRAM_DATA: Key = b58("ARpB7g1R3hsySq5rYg4ApH5r9UMCpgAUdeWGcv9XSNwd");
pub const CHAINLINK_VERIFIER_DEPLOY_SLOT: u64 = 306_675_177;
/// PDA `["verifier"]` under the verifier.
pub const CHAINLINK_VERIFIER_ACCOUNT: Key = b58("HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC");
pub const CHAINLINK_ACCESS_CONTROLLER: Key = b58("7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF");
/// v3 crypto streams (18 decimals).
pub const CL_STREAM_BTC_USD: [u8; 32] =
    hex32("00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8");
pub const CL_STREAM_ETH_USD: [u8; 32] =
    hex32("000362205e10b3a147d02792eccee483dca6c7b44ecce7012cb8c6e0b68b3ae9");
pub const CL_STREAM_SOL_USD: [u8; 32] =
    hex32("0003b778d3f6b2ac4991302b89cb313f99a42467d6c9c5f96f57c29c0d2bc24f");

// ---------------------------------------------------------------------------
// Phoenix (Ellipsis). Source: spikes/phoenix/NOTES.md §1 (getAccountInfo at slot
// 471,514,730) and rise-public @ f67e8b45 constants. Mainnet only.
// ---------------------------------------------------------------------------
pub const PHOENIX_PROGRAM_ID: Key = b58("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
pub const HAWKEYE_PROGRAM_ID: Key = b58("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
pub const HAWKEYE_PROGRAM_DATA: Key = b58("Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y");
/// Hawkeye redeploys about every 9 days behind a 1-of-9 Squads with no
/// timelock: attached mode must degrade when this pin no longer matches.
pub const HAWKEYE_DEPLOY_SLOT: u64 = 466_314_629;
pub const FLIGHT_PROGRAM_ID: Key = b58("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
pub const EMBER_PROGRAM_ID: Key = b58("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
pub const PHOENIX_USDC_MINT: Key = b58("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");

/// The Pyth receivers Airbag accepts price accounts from (NOTES.md §7 item 1).
pub const DEFAULT_PYTH_RECEIVERS: [Key; 2] = [PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO];

#[cfg(test)]
mod tests {
    use super::*;

    fn bs(s: &str) -> Key {
        bs58::decode(s).into_vec().unwrap().try_into().unwrap()
    }

    #[test]
    fn const_decoder_matches_bs58_for_every_id() {
        let all: &[(&str, Key)] = &[
            ("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_PROGRAM_ID),
            ("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", ASSOCIATED_TOKEN_PROGRAM_ID),
            ("BPFLoaderUpgradeab1e11111111111111111111111", BPF_LOADER_UPGRADEABLE_ID),
            ("Sysvar1nstructions1111111111111111111111111", SYSVAR_INSTRUCTIONS_ID),
            ("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", TOKEN_METADATA_PROGRAM_ID),
            ("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", USDC_MINT_MAINNET),
            ("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y", PM_AMM_PROGRAM_ID),
            ("4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF", PM_AMM_PROGRAM_DATA),
            ("2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7", PM_AMM_UPGRADE_AUTHORITY),
            ("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph", PM_AMM_PROTOCOL_DAO),
            ("HdLPMNJ9M65hzrDbzAyeBZAuLz95fq61C9xUCRv65QN6", PM_AMM_DAO_USDC_ATA_MAINNET),
            ("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ", PYTH_RECEIVER_CORE),
            ("96QrNCjmh32H9quY9DX4NEH81nECVsbkATBDZeoVbvLV", PYTH_RECEIVER_CORE_PROGRAM_DATA),
            ("rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp", PYTH_RECEIVER_PRO),
            ("3UV7w2yTaqVcUAbWm1KUXdcE1Ziw8CfyyCpZvhKFkPfX", PYTH_RECEIVER_PRO_PROGRAM_DATA),
            ("HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ", PYTH_WORMHOLE_CORE),
            ("CmumsQAU6TvqW2VLFVySBjQYKqKDeUPMBVdrxJ2YoK1", PYTH_WORMHOLE_CORE_PROGRAM_DATA),
            ("HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL", PYTH_WORMHOLE_PRO),
            ("9hLWdeVhSG9ufuQFA5d6zUoZ6qXoMRWrS8i4HGFHnR1x", PYTH_WORMHOLE_PRO_PROGRAM_DATA),
            ("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT", PYTH_PUSH_ORACLE_CORE),
            ("pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou", PYTH_PUSH_ORACLE_PRO),
            ("Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c", CHAINLINK_VERIFIER),
            ("ARpB7g1R3hsySq5rYg4ApH5r9UMCpgAUdeWGcv9XSNwd", CHAINLINK_VERIFIER_PROGRAM_DATA),
            ("HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC", CHAINLINK_VERIFIER_ACCOUNT),
            ("7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF", CHAINLINK_ACCESS_CONTROLLER),
            ("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih", PHOENIX_PROGRAM_ID),
            ("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj", HAWKEYE_PROGRAM_ID),
            ("Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y", HAWKEYE_PROGRAM_DATA),
            ("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W", FLIGHT_PROGRAM_ID),
            ("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy", EMBER_PROGRAM_ID),
            ("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A", PHOENIX_USDC_MINT),
            (AIRBAG_RUNGS_ID_STR, AIRBAG_RUNGS_ID),
            (AIRBAG_VAULT_ID_STR, AIRBAG_VAULT_ID),
            (AIRBAG_CLAIMS_ID_STR, AIRBAG_CLAIMS_ID),
        ];
        for (s, k) in all {
            assert_eq!(bs(s), *k, "{s}");
        }
        assert_eq!(b58("11111111111111111111111111111111"), SYSTEM_PROGRAM_ID);
    }

    #[test]
    fn feed_and_stream_ids_round_trip_through_hex() {
        assert_eq!(hex::encode(FEED_BTC_USD), "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43");
        assert_eq!(hex::encode(FEED_SOL_USD), "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
        assert_eq!(hex::encode(CL_STREAM_BTC_USD), "00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8");
    }

    #[test]
    fn program_ids_are_distinct() {
        assert_ne!(AIRBAG_RUNGS_ID, AIRBAG_VAULT_ID);
        assert_ne!(AIRBAG_VAULT_ID, AIRBAG_CLAIMS_ID);
        assert_ne!(AIRBAG_RUNGS_ID, AIRBAG_CLAIMS_ID);
    }
}
