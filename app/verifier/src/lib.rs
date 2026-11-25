//! Airbag browser print verifier (wasm32-unknown-unknown, no wasm-bindgen, no imports).
//!
//! It runs, in the viewer's browser, the same checks the oracle spike runs against mainnet
//! fixtures (spikes/oracles/decoder, `cargo test`): the source files are included by path, not
//! copied, so there is one implementation.
//!
//! - `wire.rs`: VAA v1 parse, keccak256(keccak256(body)) digest, secp256k1 recovery of every
//!   router signature in strictly increasing index order against guardian set 1 (5 Pyth Pro
//!   router keys, read from mainnet `8d9szTd1…`), majority quorum 3 of 5, emitter chain 26 /
//!   "PythnetPythnet…", and the keccak160 Merkle path from the message to the VAA's AUWV root
//!   (spikes/oracles/NOTES.md §1.1, §5c).
//! - `price_update.rs`: the byte-exact `PriceUpdateV2` parser (Full = 133 B, Partial = 134 B).
//!
//! ABI v1 (raw exports over linear memory, used by app/lib/verifier.ts):
//! - `abi_version() -> u32`
//! - `alloc(len) -> ptr`: an input buffer, valid until the next `verify`/`decode_price_update`
//! - `verify(vaa_ptr, vaa_len, merkle_ptr, merkle_len) -> ptr` with `merkle` = Borsh
//!   `MerklePriceUpdate` (u32 LE message length, message, u32 LE proof count, 20 B per level),
//!   the encoding of `@airbag/sdk` `encodeMerklePriceUpdate` and of `post_update_atomic` data
//! - `decode_price_update(ptr, len) -> ptr`
//! - `result_len() -> u32`: length of the JSON the last call returned at `ptr`
//!
//! Every result is a UTF-8 JSON object with `ok` (bool) and `detail`.

#[path = "../../../spikes/oracles/decoder/src/ids.rs"]
pub mod ids;
#[path = "../../../spikes/oracles/decoder/src/price_update.rs"]
pub mod price_update;
#[path = "../../../spikes/oracles/decoder/src/wire.rs"]
pub mod wire;

use std::cell::RefCell;

use serde_json::{json, Value};

pub const ABI_VERSION: u32 = 1;

thread_local! {
    static INPUTS: RefCell<Vec<Box<[u8]>>> = const { RefCell::new(Vec::new()) };
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

/// Allocates an input buffer of `len` bytes. Buffers live until the next verify/decode call.
#[no_mangle]
pub extern "C" fn alloc(len: u32) -> *mut u8 {
    let mut b = vec![0u8; len as usize].into_boxed_slice();
    let p = b.as_mut_ptr();
    INPUTS.with(|i| i.borrow_mut().push(b));
    p
}

#[no_mangle]
pub extern "C" fn result_len() -> u32 {
    OUT.with(|o| o.borrow().len() as u32)
}

fn input(ptr: *const u8, len: u32) -> Vec<u8> {
    // The pointer was returned by `alloc` with at least `len` bytes; copy so the arena can be freed.
    INPUTS.with(|i| {
        let i = i.borrow();
        i.iter()
            .find(|b| b.as_ptr() == ptr && b.len() >= len as usize)
            .map(|b| b[..len as usize].to_vec())
            .unwrap_or_default()
    })
}

fn finish(v: Value) -> *const u8 {
    INPUTS.with(|i| i.borrow_mut().clear());
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = serde_json::to_vec(&v).unwrap_or_else(|_| br#"{"ok":false,"detail":"serialization"}"#.to_vec());
        o.as_ptr()
    })
}

/// Borsh `MerklePriceUpdate`: (message, proof levels).
pub fn parse_merkle_update(b: &[u8]) -> Result<(Vec<u8>, Vec<[u8; 20]>), String> {
    let rd_u32 = |o: usize| -> Result<usize, String> {
        b.get(o..o + 4).map(|s| u32::from_le_bytes(s.try_into().unwrap()) as usize).ok_or_else(|| "merkle update truncated".to_string())
    };
    let ml = rd_u32(0)?;
    let message = b.get(4..4 + ml).ok_or("merkle message truncated")?.to_vec();
    let n = rd_u32(4 + ml)?;
    let mut o = 8 + ml;
    let mut proof = Vec::with_capacity(n);
    for _ in 0..n {
        let lvl: [u8; 20] = b.get(o..o + 20).ok_or("merkle proof truncated")?.try_into().unwrap();
        proof.push(lvl);
        o += 20;
    }
    if o != b.len() {
        return Err(format!("{} trailing bytes after the Merkle proof", b.len() - o));
    }
    Ok((message, proof))
}

/// Full verification of an archived signed print against the mainnet router set.
pub fn verify_json(vaa: &[u8], merkle: &[u8]) -> Value {
    let (message, proof) = match parse_merkle_update(merkle) {
        Ok(x) => x,
        Err(e) => return json!({ "ok": false, "detail": e }),
    };
    let keys = ids::router_keys_set1();
    let emitter: [u8; 32] = hex::decode(ids::EMITTER_ADDRESS_HEX).unwrap().try_into().unwrap();
    let parsed = wire::parse_vaa(vaa);
    match wire::verify_archived_print(vaa, &message, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &emitter) {
        Ok((v, check, msg)) => {
            let signers: Vec<String> = v.signatures.iter().map(|s| ids::ROUTER_KEYS_SET1[s.guardian_index as usize].to_string()).collect();
            json!({
                "ok": true,
                "detail": format!(
                    "{} of {} router signatures recovered to guardian set {}; Merkle path to the AUWV root checks out",
                    check.valid_signatures, keys.len(), ids::ROUTER_SET_INDEX
                ),
                "signers": signers,
                "quorum": format!("{} of {}", check.quorum_majority, keys.len()),
                "validSignatures": check.valid_signatures,
                "fullViaEncodedVaa": check.full_via_encoded_vaa,
                "fullViaAtomicOnCoreReceiver": check.full_via_atomic_on_core_receiver,
                "guardianSetIndex": v.guardian_set_index,
                "emitterChain": v.emitter_chain,
                "sequence": v.sequence.to_string(),
                "vaaTimestamp": v.timestamp,
                "rootSlot": v.root_slot.to_string(),
                "merkleRoot": hex::encode(v.merkle_root),
                "proofLevels": proof.len(),
                "message": message_json(&msg),
            })
        }
        Err(e) => json!({
            "ok": false,
            "detail": format!("{e}"),
            "signers": [],
            "quorum": format!("{} of {}", wire::quorum_majority(keys.len()), keys.len()),
            "guardianSetIndex": parsed.as_ref().map(|v| v.guardian_set_index).ok(),
        }),
    }
}

fn message_json(m: &price_update::PriceFeedMessage) -> Value {
    json!({
        "feedId": hex::encode(m.feed_id),
        "feed": ids::feed_name(&m.feed_id),
        "price": m.price.to_string(),
        "conf": m.conf.to_string(),
        "exponent": m.exponent,
        "publishTime": m.publish_time,
        "prevPublishTime": m.prev_publish_time,
        "emaPrice": m.ema_price.to_string(),
        "emaConf": m.ema_conf.to_string(),
    })
}

/// Decodes a `PriceUpdateV2` account image.
pub fn decode_json(data: &[u8]) -> Value {
    match price_update::parse(data) {
        Ok(u) => {
            let (level, sigs) = match u.verification_level {
                price_update::VerificationLevel::Full => ("Full", Value::Null),
                price_update::VerificationLevel::Partial { num_signatures } => ("Partial", json!(num_signatures)),
            };
            json!({
                "ok": true,
                "detail": "parsed",
                "writeAuthority": bs58::encode(u.write_authority).into_string(),
                "verificationLevel": level,
                "numSignatures": sigs,
                "message": message_json(&u.price_message),
                "postedSlot": u.posted_slot.to_string(),
                "length": data.len(),
            })
        }
        Err(e) => json!({ "ok": false, "detail": format!("{e}") }),
    }
}

#[no_mangle]
pub extern "C" fn verify(vaa_ptr: *const u8, vaa_len: u32, merkle_ptr: *const u8, merkle_len: u32) -> *const u8 {
    let vaa = input(vaa_ptr, vaa_len);
    let merkle = input(merkle_ptr, merkle_len);
    finish(verify_json(&vaa, &merkle))
}

#[no_mangle]
pub extern "C" fn decode_price_update(ptr: *const u8, len: u32) -> *const u8 {
    let data = input(ptr, len);
    finish(decode_json(&data))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        let s = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/oracles/fixtures/archived_payload.btc_usd.json")).unwrap();
        serde_json::from_str(&s).unwrap()
    }

    fn merkle_bytes(j: &Value) -> Vec<u8> {
        let m = hex::decode(j["merkle_price_update"]["message_hex"].as_str().unwrap()).unwrap();
        let proof: Vec<Vec<u8>> = j["merkle_price_update"]["proof"].as_array().unwrap().iter().map(|p| hex::decode(p.as_str().unwrap()).unwrap()).collect();
        let mut out = (m.len() as u32).to_le_bytes().to_vec();
        out.extend(&m);
        out.extend((proof.len() as u32).to_le_bytes());
        for p in proof {
            out.extend(p);
        }
        out
    }

    #[test]
    fn verifies_the_archived_mainnet_btc_print() {
        let j = fixture();
        let vaa = hex::decode(j["vaa_hex"].as_str().unwrap()).unwrap();
        let r = verify_json(&vaa, &merkle_bytes(&j));
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["validSignatures"], 3);
        assert_eq!(r["quorum"], "3 of 5");
        assert_eq!(r["message"]["feed"], "BTC/USD");
        assert_eq!(r["message"]["publishTime"], 1_795_132_800i64);
    }

    #[test]
    fn rejects_a_tampered_message_and_a_tampered_signature() {
        let j = fixture();
        let vaa = hex::decode(j["vaa_hex"].as_str().unwrap()).unwrap();
        let mut m = merkle_bytes(&j);
        m[4 + 40] ^= 1; // a price byte of the message
        assert_eq!(verify_json(&vaa, &m)["ok"], false);
        let mut bad = vaa.clone();
        bad[6 + 10] ^= 1; // r of the first signature
        let r = verify_json(&bad, &merkle_bytes(&j));
        assert_eq!(r["ok"], false, "{r}");
    }

    #[test]
    fn decodes_a_mainnet_push_account() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/oracles/fixtures");
        let mut n = 0;
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let name = p.file_name().unwrap().to_string_lossy().to_string();
            if !name.ends_with(".b64") {
                continue;
            }
            use base64_lite::decode;
            let bytes = decode(std::fs::read_to_string(&p).unwrap().trim());
            let r = decode_json(&bytes);
            assert_eq!(r["ok"], true, "{name}: {r}");
            n += 1;
        }
        assert!(n >= 12, "{n} fixtures");
    }

    /// Minimal base64 decoder for the test fixtures (keeps the crate dependency-light).
    mod base64_lite {
        pub fn decode(s: &str) -> Vec<u8> {
            let val = |c: u8| -> u32 {
                match c {
                    b'A'..=b'Z' => (c - b'A') as u32,
                    b'a'..=b'z' => (c - b'a' + 26) as u32,
                    b'0'..=b'9' => (c - b'0' + 52) as u32,
                    b'+' => 62,
                    b'/' => 63,
                    _ => 0,
                }
            };
            let clean: Vec<u8> = s.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
            let mut out = Vec::new();
            for chunk in clean.chunks(4) {
                let pad = chunk.iter().filter(|&&c| c == b'=').count();
                let mut n = 0u32;
                for (i, &c) in chunk.iter().enumerate() {
                    n |= val(c) << (18 - 6 * i);
                }
                let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
                out.extend_from_slice(&bytes[..3 - pad]);
            }
            out
        }
    }
}
