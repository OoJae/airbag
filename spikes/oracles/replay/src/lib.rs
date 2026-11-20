//! Replay archived Pyth Core payloads (VAA + Merkle update recovered from mainnet transactions)
//! through the *real* mainnet bytecode of the Pyth receiver and Pyth's Wormhole receiver, inside
//! LiteSVM on the host. State is dumped by `../tools/dump_for_replay.py` into `state/`.
//!
//! Instruction layouts (pyth-network/pyth-crosschain @ de5612d4a7a9f86de1a84308578c204184e8b767):
//! - receiver `post_update_atomic(PostUpdateAtomicParams { vaa: Vec<u8>, merkle_price_update, treasury_id: u8 })`
//!   accounts: payer(w,s), guardian_set, config, treasury(w), price_update_account(w,s), system_program, write_authority(s)
//!   (`target_chains/solana/programs/pyth-solana-receiver/src/lib.rs`, struct PostUpdateAtomic)
//! - receiver `post_update(PostUpdateParams { merkle_price_update, treasury_id })`
//!   accounts: payer(w,s), encoded_vaa, config, treasury(w), price_update_account(w,s), system_program, write_authority(s)
//! - wormhole receiver `init_encoded_vaa` [write_authority(s), encoded_vaa(w)],
//!   `write_encoded_vaa(index u32, data Vec<u8>)` [write_authority(s), draft_vaa(w)],
//!   `verify_encoded_vaa_v1` [write_authority(s), draft_vaa(w), guardian_set],
//!   `close_encoded_vaa` [write_authority(w,s), encoded_vaa(w)]
//!   (`target_chains/solana/programs/core-bridge/src/processor/parse_and_verify_vaa/*.rs`);
//!   EncodedVaa::VAA_START = 8 + 34 + 4 = 46 (`state/encoded_vaa.rs`).

use base64::Engine;
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use std::path::PathBuf;
use std::str::FromStr;

pub const REC_CORE: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
pub const REC_PRO: &str = "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp";
pub const WH_CORE: &str = "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ";
pub const WH_PRO: &str = "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL";
pub const SYSTEM: &str = "11111111111111111111111111111111";
pub const CHAINLINK_VERIFIER: &str = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";
pub const CHAINLINK_VERIFIER_ACCOUNT: &str = "HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC";
pub const CHAINLINK_ACCESS_CONTROLLER: &str = "7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF";
pub const VAA_START: usize = 46;

pub fn addr(s: &str) -> Address {
    Address::from_str(s).expect("base58 address")
}

pub fn disc(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

pub fn state_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("state")
}
pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("fixtures")
}

/// LiteSVM with the four Pyth programs (mainnet ELF) and their config / guardian-set accounts.
pub fn load_svm() -> LiteSVM {
    let mut svm = LiteSVM::new();
    for pid in [REC_CORE, REC_PRO, WH_CORE, WH_PRO, CHAINLINK_VERIFIER] {
        let path = state_dir().join("programs").join(format!("{pid}.so"));
        let bytes = std::fs::read(&path)
            .unwrap_or_else(|e| panic!("{}: {e} (run tools/dump_for_replay.py first)", path.display()));
        svm.add_program(addr(pid), &bytes).expect("load program");
    }
    for entry in std::fs::read_dir(state_dir().join("accounts")).unwrap() {
        let p = entry.unwrap().path();
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let data = base64::engine::general_purpose::STANDARD.decode(v["data_base64"].as_str().unwrap()).unwrap();
        svm.set_account(
            addr(v["pubkey"].as_str().unwrap()),
            Account {
                lamports: v["lamports"].as_u64().unwrap(),
                data,
                owner: addr(v["owner"].as_str().unwrap()),
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    }
    svm
}

#[derive(Clone)]
pub struct Payload {
    pub vaa: Vec<u8>,
    pub message: Vec<u8>,
    pub proof: Vec<[u8; 20]>,
}

pub fn load_payload(name: &str) -> Payload {
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixtures_dir().join(name)).unwrap()).unwrap();
    Payload {
        vaa: hex::decode(v["vaa_hex"].as_str().unwrap()).unwrap(),
        message: hex::decode(v["merkle_price_update"]["message_hex"].as_str().unwrap()).unwrap(),
        proof: v["merkle_price_update"]["proof"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| hex::decode(h.as_str().unwrap()).unwrap().try_into().unwrap())
            .collect(),
    }
}

/// Borsh MerklePriceUpdate { message: PrefixedVec<u16,u8> (u32 LE len), proof: Vec<[u8;20]> }.
pub fn merkle_update_borsh(p: &Payload) -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(&(p.message.len() as u32).to_le_bytes());
    v.extend_from_slice(&p.message);
    v.extend_from_slice(&(p.proof.len() as u32).to_le_bytes());
    for h in &p.proof {
        v.extend_from_slice(h);
    }
    v
}

pub fn pda(seeds: &[&[u8]], program: &str) -> Address {
    Address::find_program_address(seeds, &addr(program)).0
}
pub fn config_pda(receiver: &str) -> Address {
    pda(&[b"config"], receiver)
}
pub fn treasury_pda(receiver: &str, id: u8) -> Address {
    pda(&[b"treasury", &[id]], receiver)
}
pub fn guardian_set_pda(wormhole: &str, index: u32) -> Address {
    pda(&[b"GuardianSet", &index.to_be_bytes()], wormhole)
}

pub fn post_update_atomic_ix(
    receiver: &str,
    wormhole: &str,
    payer: Address,
    price_update: Address,
    write_authority: Address,
    p: &Payload,
    treasury_id: u8,
) -> Instruction {
    let mut data = disc("post_update_atomic").to_vec();
    data.extend_from_slice(&(p.vaa.len() as u32).to_le_bytes());
    data.extend_from_slice(&p.vaa);
    data.extend_from_slice(&merkle_update_borsh(p));
    data.push(treasury_id);
    let gsi = u32::from_be_bytes(p.vaa[1..5].try_into().unwrap());
    Instruction {
        program_id: addr(receiver),
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new_readonly(guardian_set_pda(wormhole, gsi), false),
            AccountMeta::new_readonly(config_pda(receiver), false),
            AccountMeta::new(treasury_pda(receiver, treasury_id), false),
            AccountMeta::new(price_update, true),
            AccountMeta::new_readonly(addr(SYSTEM), false),
            AccountMeta::new_readonly(write_authority, true),
        ],
        data,
    }
}

pub fn post_update_ix(
    receiver: &str,
    payer: Address,
    encoded_vaa: Address,
    price_update: Address,
    price_update_is_signer: bool,
    write_authority: Address,
    p: &Payload,
    treasury_id: u8,
) -> Instruction {
    let mut data = disc("post_update").to_vec();
    data.extend_from_slice(&merkle_update_borsh(p));
    data.push(treasury_id);
    Instruction {
        program_id: addr(receiver),
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new_readonly(encoded_vaa, false),
            AccountMeta::new_readonly(config_pda(receiver), false),
            AccountMeta::new(treasury_pda(receiver, treasury_id), false),
            AccountMeta::new(price_update, price_update_is_signer),
            AccountMeta::new_readonly(addr(SYSTEM), false),
            AccountMeta::new_readonly(write_authority, true),
        ],
        data,
    }
}

/// create_account + init + write (one chunk) + verify for an encoded VAA account.
pub fn encoded_vaa_ixs(
    wormhole: &str,
    payer: Address,
    encoded_vaa: Address,
    rent_lamports: u64,
    p: &Payload,
) -> Vec<Instruction> {
    let space = (VAA_START + p.vaa.len()) as u64;
    let create = solana_system_interface::instruction::create_account(&payer, &encoded_vaa, rent_lamports, space, &addr(wormhole));
    let init = Instruction {
        program_id: addr(wormhole),
        accounts: vec![AccountMeta::new_readonly(payer, true), AccountMeta::new(encoded_vaa, false)],
        data: disc("init_encoded_vaa").to_vec(),
    };
    let mut wdata = disc("write_encoded_vaa").to_vec();
    wdata.extend_from_slice(&0u32.to_le_bytes());
    wdata.extend_from_slice(&(p.vaa.len() as u32).to_le_bytes());
    wdata.extend_from_slice(&p.vaa);
    let write = Instruction {
        program_id: addr(wormhole),
        accounts: vec![AccountMeta::new_readonly(payer, true), AccountMeta::new(encoded_vaa, false)],
        data: wdata,
    };
    let gsi = u32::from_be_bytes(p.vaa[1..5].try_into().unwrap());
    let verify = Instruction {
        program_id: addr(wormhole),
        accounts: vec![
            AccountMeta::new_readonly(payer, true),
            AccountMeta::new(encoded_vaa, false),
            AccountMeta::new_readonly(guardian_set_pda(wormhole, gsi), false),
        ],
        data: disc("verify_encoded_vaa_v1").to_vec(),
    };
    vec![create, init, write, verify]
}

pub fn close_encoded_vaa_ix(wormhole: &str, payer: Address, encoded_vaa: Address) -> Instruction {
    Instruction {
        program_id: addr(wormhole),
        accounts: vec![AccountMeta::new(payer, true), AccountMeta::new(encoded_vaa, false)],
        data: disc("close_encoded_vaa").to_vec(),
    }
}

/// Per-top-level-instruction CU from runtime logs ("Program X consumed N of M compute units", depth 1).
pub fn top_level_cu(logs: &[String]) -> Vec<(String, u64)> {
    let mut out = vec![];
    let mut depth = 0usize;
    for l in logs {
        if let Some(rest) = l.strip_prefix("Program ") {
            if let Some(i) = rest.find(" invoke [") {
                depth = rest[i + 9..rest.len() - 1].parse().unwrap_or(depth);
                continue;
            }
            if let Some(i) = rest.find(" consumed ") {
                if depth == 1 {
                    let pid = rest[..i].to_string();
                    let n: u64 = rest[i + 10..].split(' ').next().unwrap().parse().unwrap();
                    out.push((pid, n));
                }
            }
            if rest.ends_with(" success") || rest.contains(" failed") {
                depth = depth.saturating_sub(1);
            }
        }
    }
    out
}
