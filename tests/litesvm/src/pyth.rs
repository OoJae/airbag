//! Pyth prints in the VM, two ways:
//!
//! - **Real**: an archived mainnet payload (VAA signed by 3 of the 5 router
//!   guardians + Merkle proof, `spikes/oracles/fixtures/archived_payload.*.json`)
//!   re-posted through the mainnet bytecode of the Pro-compatible receiver
//!   `rec2HHDD` (`post_update_atomic`), which records it as `Full`
//!   (spikes/oracles/NOTES.md §0.2–0.3, §5e). Builders copied from
//!   `spikes/oracles/replay/src/lib.rs`.
//! - **Injected**: a `PriceUpdateV2` image written with `set_account`, owned
//!   by a receiver, for the many prints a scenario needs at chosen times
//!   (sampler grid, checkpoints, the second print of rule (b)). Our programs
//!   cannot tell them from posted prints, which is the point: these test our
//!   rules, not Pyth's signatures. Every injected print is labelled as such
//!   in the CU table.

use airbag_guard::pyth::{serialize, PriceFeedMessage, PriceUpdateV2, VerificationLevel};
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_signer::Signer;

use crate::env::*;

pub const FEED_BTC: [u8; 32] = airbag_guard::ids::FEED_BTC_USD;
pub const FEED_SOL: [u8; 32] = airbag_guard::ids::FEED_SOL_USD;

#[derive(Clone)]
pub struct Payload {
    pub vaa: Vec<u8>,
    pub message: Vec<u8>,
    pub proof: Vec<[u8; 20]>,
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub feed_id: [u8; 32],
}

pub fn load_payload(name: &str) -> Payload {
    let p = repo_dir().join("spikes/oracles/fixtures").join(name);
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
    let msg = &v["merkle_price_update"]["message"];
    Payload {
        vaa: hex::decode(v["vaa_hex"].as_str().unwrap()).unwrap(),
        message: hex::decode(v["merkle_price_update"]["message_hex"].as_str().unwrap()).unwrap(),
        proof: v["merkle_price_update"]["proof"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| hex::decode(h.as_str().unwrap()).unwrap().try_into().unwrap())
            .collect(),
        price: msg["price"].as_i64().unwrap(),
        conf: msg["conf"].as_u64().unwrap(),
        exponent: msg["exponent"].as_i64().unwrap() as i32,
        publish_time: msg["publish_time"].as_i64().unwrap(),
        prev_publish_time: msg["prev_publish_time"].as_i64().unwrap(),
        feed_id: hex::decode(msg["feed_id"].as_str().unwrap()).unwrap().try_into().unwrap(),
    }
}

fn disc(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

fn merkle_update_borsh(p: &Payload) -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(&(p.message.len() as u32).to_le_bytes());
    v.extend_from_slice(&p.message);
    v.extend_from_slice(&(p.proof.len() as u32).to_le_bytes());
    for h in &p.proof {
        v.extend_from_slice(h);
    }
    v
}

/// Receiver `post_update_atomic` (pyth-crosschain @ de5612d4,
/// `pyth-solana-receiver/src/lib.rs`, struct PostUpdateAtomic): payer, guardian
/// set, config, treasury, price update (signer), system, write authority.
pub fn post_update_atomic_ix(receiver: &Address, wormhole: &Address, payer: &Address, price_update: &Address, write_authority: &Address, p: &Payload) -> Instruction {
    let mut data = disc("post_update_atomic").to_vec();
    data.extend_from_slice(&(p.vaa.len() as u32).to_le_bytes());
    data.extend_from_slice(&p.vaa);
    data.extend_from_slice(&merkle_update_borsh(p));
    data.push(0); // treasury id
    let gsi = u32::from_be_bytes(p.vaa[1..5].try_into().unwrap());
    Instruction {
        program_id: *receiver,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(pda(&[b"GuardianSet", &gsi.to_be_bytes()], wormhole), false),
            AccountMeta::new_readonly(pda(&[b"config"], receiver), false),
            AccountMeta::new(pda(&[b"treasury", &[0u8]], receiver), false),
            AccountMeta::new(*price_update, true),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(*write_authority, true),
        ],
        data,
    }
}

/// A `PriceUpdateV2` image (134 B) as a receiver would write it.
#[allow(clippy::too_many_arguments)]
pub fn print_image(feed_id: [u8; 32], price: i64, conf: u64, exponent: i32, publish_time: i64, prev_publish_time: i64, posted_slot: u64, write_authority: &Address, level: VerificationLevel) -> Vec<u8> {
    serialize(&PriceUpdateV2 {
        write_authority: write_authority.to_bytes(),
        verification_level: level,
        price_message: PriceFeedMessage { feed_id, price, conf, exponent, publish_time, prev_publish_time, ema_price: price, ema_conf: conf },
        posted_slot,
    })
}

/// Specification of an injected print.
#[derive(Clone, Copy, Debug)]
pub struct Print {
    pub feed_id: [u8; 32],
    /// 1e-8 USD (exponent −8, as every Pyth crypto feed).
    pub price_e8: i64,
    /// Confidence in bps of the price.
    pub conf_bps: u64,
    pub publish_time: i64,
    /// Default `publish_time − 1` (Pythnet's 1 Hz aggregate).
    pub prev_publish_time: Option<i64>,
    pub receiver: Address,
    pub level: VerificationLevel,
}

impl Print {
    pub fn new(feed_id: [u8; 32], price_e8: i64, publish_time: i64) -> Print {
        Print { feed_id, price_e8, conf_bps: 5, publish_time, prev_publish_time: None, receiver: REC_PRO, level: VerificationLevel::Full }
    }
}

impl Env {
    /// Write an injected print at a fresh address (or `at`) and return it.
    pub fn inject_print(&mut self, label: &str, p: Print) -> Address {
        let key = kp(&format!("print/{label}")).pubkey();
        self.inject_print_at(&key, p);
        key
    }

    pub fn inject_print_at(&mut self, key: &Address, p: Print) {
        let conf = (p.price_e8.unsigned_abs() as u128 * p.conf_bps as u128 / 10_000) as u64;
        let data = print_image(
            p.feed_id,
            p.price_e8,
            conf,
            -8,
            p.publish_time,
            p.prev_publish_time.unwrap_or(p.publish_time - 1),
            self.slot(),
            &kp("pyth-poster").pubkey(),
            p.level,
        );
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(*key, Account { lamports, data, owner: p.receiver, executable: false, rent_epoch: 0 }).unwrap();
    }
}
