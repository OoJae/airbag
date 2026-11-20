//! Off-chain verification of an archived Pyth Core payload (VAA + MerklePriceUpdate), with
//! the same rules the Solana receiver applies. This is what a public archive / "Verify" page
//! needs to prove a print without trusting anyone.
//!
//! Formats (pyth-crosschain @ de5612d4):
//! - VAA v1: version u8 | guardian_set_index u32 BE | n u8 | n x (guardian_index u8, r 32, s 32, v 1)
//!   | body = timestamp u32 BE, nonce u32 BE, emitter_chain u16 BE, emitter[32], sequence u64 BE,
//!   consistency u8, payload.  Signed digest = keccak256(keccak256(body))
//!   (`programs/pyth-solana-receiver/src/lib.rs`, post_update_atomic).
//! - Payload = WormholeMessage: b"AUWV" | type u8 (0 = Merkle) | slot u64 BE | ring_size u32 BE | root[20]
//!   (`pythnet/pythnet_sdk/src/wire.rs`).
//! - Merkle: leaf = keccak160(0x00 || message); node = keccak160(0x01 || min(a,b) || max(a,b));
//!   keccak160 = first 20 bytes of keccak256 (`pythnet/pythnet_sdk/src/accumulators/merkle.rs`).
//! - Message (big-endian wire): tag u8 (0 = PriceFeedMessage) | feed_id[32] | price i64 | conf u64 |
//!   exponent i32 | publish_time i64 | prev_publish_time i64 | ema_price i64 | ema_conf u64.
//! - Quorum: the deployed Wormhole receiver HDwcJ... (last deploy 2026-08-26) uses
//!   `num_guardians / 2 + 1` (= 3 of 5), commit 2b8acc8feb (2026-08-24). The deployed Core
//!   receiver rec5EKMG... (last deploy 2025-03-16) still compiles the old `2n/3 + 1` (= 4 of 5)
//!   into post_update_atomic; see NOTES.md.

use crate::price_update::PriceFeedMessage;
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
use sha3::{Digest, Keccak256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    Truncated(&'static str),
    BadVersion(u8),
    BadPayloadMagic,
    UnsupportedMessageType(u8),
    GuardianSetMismatch { vaa: u32, expected: u32 },
    SignatureIndexOrder,
    UnknownGuardianIndex(u8),
    BadSignature(u8),
    WrongSigner(u8),
    BelowQuorum { valid: usize, quorum: usize },
    WrongEmitter,
    BadMerkleProof,
}

impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for WireError {}

pub fn keccak256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Keccak256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

fn keccak160(parts: &[&[u8]]) -> [u8; 20] {
    keccak256(parts)[..20].try_into().unwrap()
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Vaa {
    pub version: u8,
    pub guardian_set_index: u32,
    pub signatures: Vec<GuardianSig>,
    pub timestamp: u32,
    pub nonce: u32,
    pub emitter_chain: u16,
    #[serde(serialize_with = "ser_hex")]
    pub emitter: [u8; 32],
    pub sequence: u64,
    pub consistency_level: u8,
    #[serde(skip)]
    pub body: Vec<u8>,
    pub root_slot: u64,
    pub ring_size: u32,
    #[serde(serialize_with = "ser_hex")]
    pub merkle_root: [u8; 20],
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct GuardianSig {
    pub guardian_index: u8,
    #[serde(skip)]
    pub rs: [u8; 64],
    pub recovery_id: u8,
}

fn ser_hex<S: serde::Serializer, T: AsRef<[u8]>>(v: &T, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&hex::encode(v.as_ref()))
}

pub fn parse_vaa(b: &[u8]) -> Result<Vaa, WireError> {
    if b.len() < 6 {
        return Err(WireError::Truncated("vaa header"));
    }
    if b[0] != 1 {
        return Err(WireError::BadVersion(b[0]));
    }
    let gsi = u32::from_be_bytes(b[1..5].try_into().unwrap());
    let n = b[5] as usize;
    let sig_end = 6 + 66 * n;
    if b.len() < sig_end + 51 {
        return Err(WireError::Truncated("vaa signatures/body"));
    }
    let signatures = (0..n)
        .map(|i| {
            let s = &b[6 + 66 * i..6 + 66 * (i + 1)];
            GuardianSig { guardian_index: s[0], rs: s[1..65].try_into().unwrap(), recovery_id: s[65] }
        })
        .collect();
    let body = b[sig_end..].to_vec();
    let timestamp = u32::from_be_bytes(body[0..4].try_into().unwrap());
    let nonce = u32::from_be_bytes(body[4..8].try_into().unwrap());
    let emitter_chain = u16::from_be_bytes(body[8..10].try_into().unwrap());
    let emitter: [u8; 32] = body[10..42].try_into().unwrap();
    let sequence = u64::from_be_bytes(body[42..50].try_into().unwrap());
    let consistency_level = body[50];
    let payload = &body[51..];
    if payload.len() < 37 || &payload[..4] != b"AUWV" || payload[4] != 0 {
        return Err(WireError::BadPayloadMagic);
    }
    let root_slot = u64::from_be_bytes(payload[5..13].try_into().unwrap());
    let ring_size = u32::from_be_bytes(payload[13..17].try_into().unwrap());
    let merkle_root: [u8; 20] = payload[17..37].try_into().unwrap();
    Ok(Vaa {
        version: b[0],
        guardian_set_index: gsi,
        signatures,
        timestamp,
        nonce,
        emitter_chain,
        emitter,
        sequence,
        consistency_level,
        body,
        root_slot,
        ring_size,
        merkle_root,
    })
}

/// Majority quorum used by the deployed Wormhole receiver since 2026-08-26.
pub fn quorum_majority(n: usize) -> usize {
    n / 2 + 1
}
/// Legacy Wormhole quorum, still compiled into the deployed Core receiver's post_update_atomic.
pub fn quorum_legacy(n: usize) -> usize {
    (2 * n) / 3 + 1
}

/// Recover the 20-byte Ethereum-style address that produced `sig` over `digest`.
pub fn recover_eth_address(digest: &[u8; 32], sig: &GuardianSig) -> Result<[u8; 20], WireError> {
    let mut signature = Signature::from_slice(&sig.rs).map_err(|_| WireError::BadSignature(sig.guardian_index))?;
    let mut recid = sig.recovery_id;
    if recid >= 27 {
        recid -= 27;
    }
    // Normalize high-S signatures (flip parity) so k256 accepts them, matching libsecp256k1 recover.
    if let Some(normalized) = signature.normalize_s() {
        signature = normalized;
        recid ^= 1;
    }
    let rid = RecoveryId::from_byte(recid).ok_or(WireError::BadSignature(sig.guardian_index))?;
    let vk = VerifyingKey::recover_from_prehash(digest, &signature, rid)
        .map_err(|_| WireError::BadSignature(sig.guardian_index))?;
    let point = vk.to_encoded_point(false);
    let h = keccak256(&[&point.as_bytes()[1..]]);
    Ok(h[12..].try_into().unwrap())
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct VaaCheck {
    pub valid_signatures: usize,
    pub quorum_majority: usize,
    pub quorum_legacy: usize,
    /// What `post_update` (encoded-VAA path, majority quorum) would record.
    pub full_via_encoded_vaa: bool,
    /// What the deployed Core receiver's `post_update_atomic` would record (legacy quorum).
    pub full_via_atomic_on_core_receiver: bool,
}

/// Verify every signature in the VAA against `keys` (strictly increasing guardian indices,
/// as the receiver requires) and the emitter against the receiver's data source.
pub fn verify_vaa(
    vaa: &Vaa,
    expected_set_index: u32,
    keys: &[[u8; 20]],
    emitter_chain: u16,
    emitter: &[u8; 32],
) -> Result<VaaCheck, WireError> {
    if vaa.guardian_set_index != expected_set_index {
        return Err(WireError::GuardianSetMismatch { vaa: vaa.guardian_set_index, expected: expected_set_index });
    }
    if vaa.emitter_chain != emitter_chain || &vaa.emitter != emitter {
        return Err(WireError::WrongEmitter);
    }
    let digest = keccak256(&[&keccak256(&[&vaa.body])]);
    let mut last: Option<u8> = None;
    let mut valid = 0usize;
    for s in &vaa.signatures {
        if let Some(l) = last {
            if s.guardian_index <= l {
                return Err(WireError::SignatureIndexOrder);
            }
        }
        let key = keys.get(s.guardian_index as usize).ok_or(WireError::UnknownGuardianIndex(s.guardian_index))?;
        let addr = recover_eth_address(&digest, s)?;
        if &addr != key {
            return Err(WireError::WrongSigner(s.guardian_index));
        }
        valid += 1;
        last = Some(s.guardian_index);
    }
    let qm = quorum_majority(keys.len());
    let ql = quorum_legacy(keys.len());
    if valid < qm {
        return Err(WireError::BelowQuorum { valid, quorum: qm });
    }
    Ok(VaaCheck {
        valid_signatures: valid,
        quorum_majority: qm,
        quorum_legacy: ql,
        full_via_encoded_vaa: valid >= qm,
        full_via_atomic_on_core_receiver: valid >= ql,
    })
}

pub fn merkle_check(root: &[u8; 20], message: &[u8], proof: &[[u8; 20]]) -> bool {
    let mut cur = keccak160(&[&[0u8], message]);
    for p in proof {
        let (a, b) = if cur <= *p { (cur, *p) } else { (*p, cur) };
        cur = keccak160(&[&[1u8], &a, &b]);
    }
    &cur == root
}

pub fn parse_wire_message(m: &[u8]) -> Result<PriceFeedMessage, WireError> {
    if m.is_empty() {
        return Err(WireError::Truncated("message"));
    }
    if m[0] != 0 {
        return Err(WireError::UnsupportedMessageType(m[0]));
    }
    if m.len() < 1 + 84 {
        return Err(WireError::Truncated("price feed message"));
    }
    let be8 = |o: usize| -> [u8; 8] { m[o..o + 8].try_into().unwrap() };
    Ok(PriceFeedMessage {
        feed_id: m[1..33].try_into().unwrap(),
        price: i64::from_be_bytes(be8(33)),
        conf: u64::from_be_bytes(be8(41)),
        exponent: i32::from_be_bytes(m[49..53].try_into().unwrap()),
        publish_time: i64::from_be_bytes(be8(53)),
        prev_publish_time: i64::from_be_bytes(be8(61)),
        ema_price: i64::from_be_bytes(be8(69)),
        ema_conf: u64::from_be_bytes(be8(77)),
    })
}

/// Full off-chain verification of an archived print: signatures + quorum + emitter + Merkle.
pub fn verify_archived_print(
    vaa_bytes: &[u8],
    message: &[u8],
    proof: &[[u8; 20]],
    expected_set_index: u32,
    keys: &[[u8; 20]],
    emitter_chain: u16,
    emitter: &[u8; 32],
) -> Result<(Vaa, VaaCheck, PriceFeedMessage), WireError> {
    let vaa = parse_vaa(vaa_bytes)?;
    let check = verify_vaa(&vaa, expected_set_index, keys, emitter_chain, emitter)?;
    if !merkle_check(&vaa.merkle_root, message, proof) {
        return Err(WireError::BadMerkleProof);
    }
    let msg = parse_wire_message(message)?;
    Ok((vaa, check, msg))
}
