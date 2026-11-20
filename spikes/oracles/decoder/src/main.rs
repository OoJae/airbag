//! CLI.
//!
//!   pyth-decode <account.b64> [...]          decode PriceUpdateV2 account dumps (base64)
//!   pyth-decode verify-payload <payload.json> verify an archived VAA + Merkle update offline
//!
//! For `x.snapN.b64` the sibling `x.snapN.json` (written by tools/fetch_push_feeds.py) is read
//! for the account owner, so the owner allowlist check is shown too.

use base64::Engine;
use oracle_spike_decoder::{ids, price_update, wire};
use std::path::Path;

fn decode_account(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let b64 = std::fs::read_to_string(path)?;
    let data = base64::engine::general_purpose::STANDARD.decode(b64.trim())?;
    let u = price_update::parse(&data)?;
    let m = u.price_message;
    let owner = path
        .with_extension("json")
        .exists()
        .then(|| std::fs::read_to_string(path.with_extension("json")).ok())
        .flatten()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("owner").and_then(|o| o.as_str()).map(str::to_string));
    let owner_ok = owner
        .as_deref()
        .map(|o| o == ids::RECEIVER_CORE || o == ids::RECEIVER_PRO_COMPATIBLE);
    let scale = 10f64.powi(m.exponent);
    println!(
        "{file}\n  feed={feed} ({fid})\n  price={p} conf={c} exponent={e}  => {pf:.6} +/- {cf:.6} ({bps:.2} bps)\n  publish_time={pt} prev_publish_time={ppt} (gap {gap}s)\n  verification_level={vl:?}\n  ema_price={ep} ema_conf={ec} posted_slot={slot}\n  write_authority={wa}\n  owner={owner} allowlisted={owner_ok:?} len={len}",
        file = path.display(),
        feed = ids::feed_name(&m.feed_id).unwrap_or("?"),
        fid = hex::encode(m.feed_id),
        p = m.price,
        c = m.conf,
        e = m.exponent,
        pf = m.price as f64 * scale,
        cf = m.conf as f64 * scale,
        bps = m.conf as f64 / m.price as f64 * 1e4,
        pt = m.publish_time,
        ppt = m.prev_publish_time,
        gap = m.publish_time - m.prev_publish_time,
        vl = u.verification_level,
        ep = m.ema_price,
        ec = m.ema_conf,
        slot = u.posted_slot,
        wa = bs58::encode(u.write_authority).into_string(),
        owner = owner.as_deref().unwrap_or("(unknown)"),
        len = data.len(),
    );
    Ok(())
}

fn verify_payload(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path)?)?;
    let vaa = hex::decode(v["vaa_hex"].as_str().ok_or("vaa_hex")?)?;
    let mpu = &v["merkle_price_update"];
    let msg = hex::decode(mpu["message_hex"].as_str().ok_or("message_hex")?)?;
    let proof: Vec<[u8; 20]> = mpu["proof"]
        .as_array()
        .ok_or("proof")?
        .iter()
        .map(|h| hex::decode(h.as_str().unwrap()).unwrap().try_into().unwrap())
        .collect();
    let emitter: [u8; 32] = hex::decode(ids::EMITTER_ADDRESS_HEX)?.try_into().unwrap();
    let (vaa, check, m) = wire::verify_archived_print(
        &vaa,
        &msg,
        &proof,
        ids::ROUTER_SET_INDEX,
        &ids::router_keys_set1(),
        ids::EMITTER_CHAIN,
        &emitter,
    )?;
    println!("{}", path.display());
    println!("  vaa: set={} sigs={:?} seq={} ts={} root={}", vaa.guardian_set_index,
        vaa.signatures.iter().map(|s| s.guardian_index).collect::<Vec<_>>(), vaa.sequence, vaa.timestamp, hex::encode(vaa.merkle_root));
    println!("  signatures: {} valid of {} keys; majority quorum {} -> Full via encoded VAA: {}; legacy quorum {} -> Full via post_update_atomic on rec5EKMG: {}",
        check.valid_signatures, ids::ROUTER_KEYS_SET1.len(), check.quorum_majority, check.full_via_encoded_vaa, check.quorum_legacy, check.full_via_atomic_on_core_receiver);
    println!("  merkle proof: OK ({} levels)", proof.len());
    println!("  message: feed={} price={} conf={} exp={} publish_time={} prev={}",
        ids::feed_name(&m.feed_id).unwrap_or("?"), m.price, m.conf, m.exponent, m.publish_time, m.prev_publish_time);
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: pyth-decode <account.b64>... | verify-payload <payload.json>...");
        std::process::exit(2);
    }
    let mut failed = false;
    if args[0] == "verify-payload" {
        for a in &args[1..] {
            if let Err(e) = verify_payload(Path::new(a)) {
                eprintln!("{a}: {e}");
                failed = true;
            }
        }
    } else {
        for a in &args {
            if let Err(e) = decode_account(Path::new(a)) {
                eprintln!("{a}: {e}");
                failed = true;
            }
        }
    }
    std::process::exit(if failed { 1 } else { 0 });
}
