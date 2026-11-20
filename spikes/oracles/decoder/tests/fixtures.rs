//! Tests against real mainnet fixtures captured by ../tools/*.py into ../fixtures/.
//!
//! 1. The Rust parser and the independent Python decoder (tools/pyth_layout.py) agree on every
//!    field of every captured PriceUpdateV2 account (12 snapshots: 3 feeds x 2 programs x 2 times).
//! 2. Owners, write authorities and verification levels match what the receiver guarantees.
//! 3. The prove_touch / checkpoint guard accepts real prints and rejects adversarial variants.
//! 4. Archived payloads (VAA + Merkle update recovered from mainnet transactions) verify offline
//!    against the on-chain router set, and tampering is detected.

use base64::Engine;
use oracle_spike_decoder::guard::{self, AccountView, Direction, GuardError, Policy, Terms};
use oracle_spike_decoder::ids;
use oracle_spike_decoder::price_update::{self, PriceUpdateV2, VerificationLevel};
use oracle_spike_decoder::wire;
use std::path::PathBuf;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("fixtures")
}

struct Snap {
    name: String,
    data: Vec<u8>,
    meta: serde_json::Value,
}

fn snapshots() -> Vec<Snap> {
    let mut out = vec![];
    for entry in std::fs::read_dir(fixtures_dir()).unwrap() {
        let p = entry.unwrap().path();
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        if name.ends_with(".b64") && name.contains(".snap") {
            let b64 = std::fs::read_to_string(&p).unwrap();
            let data = base64::engine::general_purpose::STANDARD.decode(b64.trim()).unwrap();
            let meta: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(p.with_extension("json")).unwrap()).unwrap();
            out.push(Snap { name, data, meta });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    assert_eq!(out.len(), 12, "expected 3 feeds x 2 push programs x 2 snapshots");
    out
}

fn receivers() -> Vec<[u8; 32]> {
    vec![ids::pubkey(ids::RECEIVER_CORE), ids::pubkey(ids::RECEIVER_PRO_COMPATIBLE)]
}

#[test]
fn rust_and_python_decoders_agree_on_every_field() {
    for s in snapshots() {
        let u = price_update::parse(&s.data).unwrap_or_else(|e| panic!("{}: {e}", s.name));
        let d = &s.meta["decoded"];
        let m = u.price_message;
        assert_eq!(hex::encode(m.feed_id), d["feed_id"].as_str().unwrap(), "{}", s.name);
        assert_eq!(m.price, d["price"].as_i64().unwrap(), "{}", s.name);
        assert_eq!(m.conf, d["conf"].as_u64().unwrap(), "{}", s.name);
        assert_eq!(m.exponent as i64, d["exponent"].as_i64().unwrap(), "{}", s.name);
        assert_eq!(m.publish_time, d["publish_time"].as_i64().unwrap(), "{}", s.name);
        assert_eq!(m.prev_publish_time, d["prev_publish_time"].as_i64().unwrap(), "{}", s.name);
        assert_eq!(m.ema_price, d["ema_price"].as_i64().unwrap(), "{}", s.name);
        assert_eq!(m.ema_conf, d["ema_conf"].as_u64().unwrap(), "{}", s.name);
        assert_eq!(u.posted_slot, d["posted_slot"].as_u64().unwrap(), "{}", s.name);
        assert_eq!(bs58::encode(u.write_authority).into_string(), d["write_authority"].as_str().unwrap());
        assert_eq!(d["verification_level"]["kind"].as_str().unwrap(), "Full", "{}", s.name);
        assert_eq!(u.verification_level, VerificationLevel::Full, "{}", s.name);
        // Byte-exact round trip.
        assert_eq!(price_update::serialize(&u), s.data, "{}: serialize(parse(x)) != x", s.name);
    }
}

#[test]
fn accounts_have_the_properties_the_receiver_guarantees() {
    for s in snapshots() {
        let owner = s.meta["owner"].as_str().unwrap();
        let label = s.meta["push_program_label"].as_str().unwrap();
        let expected_owner = if label == "core" { ids::RECEIVER_CORE } else { ids::RECEIVER_PRO_COMPATIBLE };
        assert_eq!(owner, expected_owner, "{}: push feeds are owned by the receiver, not the push oracle", s.name);
        assert_eq!(s.data.len(), price_update::PRICE_UPDATE_V2_LEN, "{}", s.name);
        assert_eq!(s.data[133], 0, "{}: Full variant leaves a trailing zero byte", s.name);
        let u = price_update::parse(&s.data).unwrap();
        // write_authority of a push feed account is the push-feed PDA itself
        assert_eq!(bs58::encode(u.write_authority).into_string(), s.meta["address"].as_str().unwrap(), "{}", s.name);
        assert_eq!(hex::encode(u.price_message.feed_id), s.meta["feed_id"].as_str().unwrap());
        // Pyth Core router stream: prev_publish_time is the previous second
        assert!(u.price_message.prev_publish_time < u.price_message.publish_time, "{}", s.name);
        assert_eq!(u.price_message.exponent, -8, "{}", s.name);
        assert!(u.price_message.price > 0);
    }
}

fn sol_core_snap1() -> (Vec<u8>, PriceUpdateV2) {
    let s = snapshots().into_iter().find(|s| s.name == "sol_usd.core.snap1.b64").unwrap();
    let u = price_update::parse(&s.data).unwrap();
    (s.data, u)
}

fn terms_for(u: &PriceUpdateV2, direction: Direction, barrier_e8: i64) -> Terms {
    Terms {
        feed_id: u.price_message.feed_id,
        direction,
        barrier_e8,
        t0: u.price_message.publish_time - 3600,
        t_end: u.price_message.publish_time + 3600,
    }
}

#[test]
fn guard_rule_a_on_real_print() {
    let (data, u) = sol_core_snap1();
    let rec = receivers();
    let owner = ids::pubkey(ids::RECEIVER_CORE);
    let now = u.price_message.publish_time + 5;
    let p = Policy::PLAN_DEFAULT;
    let acc = AccountView { owner: &owner, data: &data };
    let px = u.price_message.price; // exponent -8 -> already e8

    // Down barrier exactly at the print: touch (equality counts).
    let ev = guard::check_touch_single(acc, &terms_for(&u, Direction::Down, px), &p, &rec, now).unwrap();
    assert_eq!(ev.publish_times, vec![u.price_message.publish_time]);
    // Down barrier one tick below the print: no touch.
    assert_eq!(
        guard::check_touch_single(acc, &terms_for(&u, Direction::Down, px - 1), &p, &rec, now),
        Err(GuardError::NotThroughBarrier)
    );
    // Up barrier at the print: touch; one tick above: none.
    assert!(guard::check_touch_single(acc, &terms_for(&u, Direction::Up, px), &p, &rec, now).is_ok());
    assert_eq!(
        guard::check_touch_single(acc, &terms_for(&u, Direction::Up, px + 1), &p, &rec, now),
        Err(GuardError::NotThroughBarrier)
    );
    // Conservative variant price + 2*conf <= B: the same barrier no longer triggers.
    let p2 = Policy { conf_k_num: 2, conf_k_den: 1, ..p };
    assert_eq!(
        guard::check_touch_single(acc, &terms_for(&u, Direction::Down, px), &p2, &rec, now),
        Err(GuardError::NotThroughBarrier)
    );
}

#[test]
fn guard_rejects_adversarial_variants() {
    let (data, u) = sol_core_snap1();
    let rec = receivers();
    let core = ids::pubkey(ids::RECEIVER_CORE);
    let now = u.price_message.publish_time + 5;
    let p = Policy::PLAN_DEFAULT;
    let t = terms_for(&u, Direction::Down, u.price_message.price);

    // Forged account owned by an attacker program with identical bytes.
    let evil = [0x42u8; 32];
    assert_eq!(
        guard::check_touch_single(AccountView { owner: &evil, data: &data }, &t, &p, &rec, now),
        Err(GuardError::WrongOwner)
    );
    // Push-oracle program as owner (a common integration mistake) is also rejected.
    let push = ids::pubkey(ids::PUSH_ORACLE_CORE);
    assert_eq!(
        guard::check_touch_single(AccountView { owner: &push, data: &data }, &t, &p, &rec, now),
        Err(GuardError::WrongOwner)
    );
    // Partially verified (what post_update_atomic yields on rec5EKMG with 3 router signatures).
    let partial = price_update::serialize(&PriceUpdateV2 { verification_level: VerificationLevel::Partial { num_signatures: 3 }, ..u });
    assert_eq!(
        guard::check_touch_single(AccountView { owner: &core, data: &partial }, &t, &p, &rec, now),
        Err(GuardError::NotFullyVerified(VerificationLevel::Partial { num_signatures: 3 }))
    );
    // Wrong discriminator (e.g. a TwapUpdate or any other account type).
    let mut bad = data.clone();
    bad[0] ^= 0xff;
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &bad }, &t, &p, &rec, now),
        Err(GuardError::Parse(_))
    ));
    // Wrong feed (ETH print offered for a SOL claim).
    let t_eth = Terms { feed_id: ids::feed_id(ids::FEED_ETH_USD), ..t };
    assert_eq!(guard::check_touch_single(AccountView { owner: &core, data: &data }, &t_eth, &p, &rec, now), Err(GuardError::WrongFeed));
    // Before t0 + 30 s (buy-after-touch protection).
    let t_late = Terms { t0: u.price_message.publish_time - 10, ..t };
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &data }, &t_late, &p, &rec, now),
        Err(GuardError::BeforeWindow { .. })
    ));
    // After T.
    let t_ended = Terms { t_end: u.price_message.publish_time - 1, ..t };
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &data }, &t_ended, &p, &rec, now),
        Err(GuardError::AfterWindow { .. })
    ));
    // Proof submitted after T + 1 h.
    let t_short = Terms { t_end: u.price_message.publish_time, ..t };
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &data }, &t_short, &p, &rec, u.price_message.publish_time + 3601),
        Err(GuardError::ProofWindowClosed { .. })
    ));
    // Confidence wider than 0.25 % of price.
    let wide = price_update::serialize(&PriceUpdateV2 {
        price_message: price_update::PriceFeedMessage { conf: (u.price_message.price as u64) / 400 + 1, ..u.price_message },
        ..u
    });
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &wide }, &t, &p, &rec, now),
        Err(GuardError::ConfTooWide { .. })
    ));
    // A print from the future (router clock skew / bug).
    assert!(matches!(
        guard::check_touch_single(AccountView { owner: &core, data: &data }, &t, &p, &rec, u.price_message.publish_time - 60),
        Err(GuardError::FuturePrint { .. })
    ));
}

#[test]
fn guard_rule_b_two_prints() {
    let (_, u) = sol_core_snap1();
    let rec = receivers();
    let core = ids::pubkey(ids::RECEIVER_CORE);
    let p = Policy::PLAN_DEFAULT;
    let mk = |dt: i64, conf_bps: u64| {
        let m = &u.price_message;
        price_update::serialize(&PriceUpdateV2 {
            price_message: price_update::PriceFeedMessage {
                publish_time: m.publish_time + dt,
                prev_publish_time: m.publish_time + dt - 1,
                conf: (m.price as u64) * conf_bps / 10_000,
                ..*m
            },
            ..u
        })
    };
    let t = terms_for(&u, Direction::Down, u.price_message.price);
    let now = u.price_message.publish_time + 20;
    let a = mk(0, 150); // 1.5 % conf: too wide for rule (a), fine for rule (b)
    let b = mk(3, 150);
    let va = AccountView { owner: &core, data: &a };
    let vb = AccountView { owner: &core, data: &b };
    assert!(matches!(guard::check_touch_single(va, &t, &p, &rec, now), Err(GuardError::ConfTooWide { .. })));
    assert_eq!(guard::check_touch_pair(va, vb, &t, &p, &rec, now).unwrap().publish_times.len(), 2);
    assert_eq!(guard::check_touch_pair(va, va, &t, &p, &rec, now), Err(GuardError::PairSamePrint));
    let far = mk(11, 150);
    assert_eq!(
        guard::check_touch_pair(va, AccountView { owner: &core, data: &far }, &t, &p, &rec, now),
        Err(GuardError::PairTooFar { sep: 11 })
    );
    let wide = mk(2, 250);
    assert!(matches!(
        guard::check_touch_pair(va, AccountView { owner: &core, data: &wide }, &t, &p, &rec, now),
        Err(GuardError::ConfTooWide { .. })
    ));
}

#[test]
fn checkpoint_crossing_rule_and_equivocation() {
    let (data, u) = sol_core_snap1();
    let rec = receivers();
    let core = ids::pubkey(ids::RECEIVER_CORE);
    let m = u.price_message;
    let fid = m.feed_id;
    let acc = AccountView { owner: &core, data: &data };
    // Real print: prev = publish - 1, so it is the fixing for t_k = publish_time only.
    let cp = guard::check_checkpoint(acc, &fid, m.publish_time, 100, 60, &rec).unwrap();
    assert_eq!(cp.publish_time, m.publish_time);
    assert!(matches!(guard::check_checkpoint(acc, &fid, m.publish_time + 1, 100, 60, &rec), Err(GuardError::CrossingRuleFailed { .. })));
    assert!(matches!(guard::check_checkpoint(acc, &fid, m.prev_publish_time, 100, 60, &rec), Err(GuardError::CrossingRuleFailed { .. })));
    // prev == publish (same-second / failed-aggregation message) can never fix anything.
    let same = price_update::serialize(&PriceUpdateV2 { price_message: price_update::PriceFeedMessage { prev_publish_time: m.publish_time, ..m }, ..u });
    assert!(matches!(
        guard::check_checkpoint(AccountView { owner: &core, data: &same }, &fid, m.publish_time, 100, 60, &rec),
        Err(GuardError::CrossingRuleFailed { .. })
    ));
    // A stale feed whose next update arrives 2 minutes after t_k: valid crossing but too late.
    let gap = price_update::serialize(&PriceUpdateV2 {
        price_message: price_update::PriceFeedMessage { prev_publish_time: m.publish_time - 300, ..m },
        ..u
    });
    assert!(matches!(
        guard::check_checkpoint(AccountView { owner: &core, data: &gap }, &fid, m.publish_time - 120, 100, 60, &rec),
        Err(GuardError::CrossingTooLate { lag: 120, max_lag: 60 })
    ));
    // Equivocation: a second valid crossing update for the same t_k with another price.
    let alt = price_update::serialize(&PriceUpdateV2 { price_message: price_update::PriceFeedMessage { price: m.price + 1, ..m }, ..u });
    let cp2 = guard::check_checkpoint(AccountView { owner: &core, data: &alt }, &fid, m.publish_time, 100, 60, &rec).unwrap();
    assert!(guard::equivocates(&cp, &cp2));
    assert!(!guard::equivocates(&cp, &cp));
    // Fallback rule: earliest print at or after t_k (free 5 s pusher data), challengeable.
    let later = price_update::serialize(&PriceUpdateV2 {
        price_message: price_update::PriceFeedMessage { publish_time: m.publish_time + 4, prev_publish_time: m.publish_time + 3, ..m },
        ..u
    });
    let t_k = m.publish_time;
    let rec_late = guard::check_checkpoint_at_or_after(AccountView { owner: &core, data: &later }, &fid, t_k, 100, 10, &rec).unwrap();
    // strict crossing rule would reject the later print (prev = t_k + 3 is not < t_k):
    assert!(matches!(guard::check_checkpoint(AccountView { owner: &core, data: &later }, &fid, t_k, 100, 10, &rec), Err(GuardError::CrossingRuleFailed { .. })));
    let rec_exact = guard::check_checkpoint_at_or_after(acc, &fid, t_k, 100, 10, &rec).unwrap();
    assert!(guard::supersedes(&rec_exact, &rec_late));
    assert!(!guard::supersedes(&rec_late, &rec_exact));
    assert!(matches!(
        guard::check_checkpoint_at_or_after(acc, &fid, t_k + 1, 100, 10, &rec),
        Err(GuardError::CrossingRuleFailed { .. })
    ));
    assert!(matches!(
        guard::check_checkpoint_at_or_after(AccountView { owner: &core, data: &later }, &fid, t_k - 7, 100, 10, &rec),
        Err(GuardError::CrossingTooLate { lag: 11, max_lag: 10 })
    ));
    // Median settlement: equality counts as "<= B"; lower median for even counts.
    let mkcp = |px: i64| guard::Checkpoint { price: px, ..cp };
    let cps: Vec<_> = [100, 300, 200, 500, 400].iter().map(|&x| mkcp(x)).collect();
    assert_eq!(guard::settle_below(&cps, 300).unwrap(), Some(true));
    assert_eq!(guard::settle_below(&cps, 299).unwrap(), Some(false));
    assert_eq!(guard::settle_below(&cps[..4], 200).unwrap(), Some(true)); // {100,200,300,500} -> 200
    assert_eq!(guard::settle_below(&[], 1).unwrap(), None);
}

fn load_payload(name: &str) -> (Vec<u8>, Vec<u8>, Vec<[u8; 20]>, serde_json::Value) {
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixtures_dir().join(name)).unwrap()).unwrap();
    let vaa = hex::decode(v["vaa_hex"].as_str().unwrap()).unwrap();
    let msg = hex::decode(v["merkle_price_update"]["message_hex"].as_str().unwrap()).unwrap();
    let proof = v["merkle_price_update"]["proof"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| hex::decode(h.as_str().unwrap()).unwrap().try_into().unwrap())
        .collect();
    (vaa, msg, proof, v)
}

#[test]
fn archived_payloads_verify_offline_against_router_set() {
    let emitter: [u8; 32] = hex::decode(ids::EMITTER_ADDRESS_HEX).unwrap().try_into().unwrap();
    let keys = ids::router_keys_set1();
    for name in ["archived_payload.btc_usd.json", "archived_payload.sol_usd.json"] {
        let (vaa, msg, proof, v) = load_payload(name);
        let (parsed, check, m) =
            wire::verify_archived_print(&vaa, &msg, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &emitter)
                .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(parsed.signatures.len(), 3, "{name}: router VAAs carry 3 signatures");
        assert_eq!(check.valid_signatures, 3);
        assert_eq!(check.quorum_majority, 3);
        assert_eq!(check.quorum_legacy, 4);
        assert!(check.full_via_encoded_vaa, "{name}: 3-of-5 meets the bridge's majority quorum");
        assert!(!check.full_via_atomic_on_core_receiver, "{name}: 3 < 4 -> Partial via post_update_atomic on rec5EKMG");
        let jm = &v["merkle_price_update"]["message"];
        assert_eq!(m.price, jm["price"].as_i64().unwrap());
        assert_eq!(m.publish_time, jm["publish_time"].as_i64().unwrap());
        assert_eq!(m.prev_publish_time, jm["prev_publish_time"].as_i64().unwrap());
        assert_eq!(hex::encode(m.feed_id), jm["feed_id"].as_str().unwrap());
        assert_eq!(parsed.timestamp as i64, m.publish_time, "{name}: VAA timestamp equals publish_time");

        // Tamper: change the price inside the message -> Merkle proof fails.
        let mut msg2 = msg.clone();
        msg2[40] ^= 1;
        assert_eq!(
            wire::verify_archived_print(&vaa, &msg2, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &emitter).unwrap_err(),
            wire::WireError::BadMerkleProof
        );
        // Tamper: change the Merkle root in the signed body -> signatures no longer match.
        let mut vaa2 = vaa.clone();
        let last = vaa2.len() - 1;
        vaa2[last] ^= 1;
        assert!(matches!(
            wire::verify_archived_print(&vaa2, &msg, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &emitter),
            Err(wire::WireError::WrongSigner(_)) | Err(wire::WireError::BadSignature(_))
        ));
        // Drop to 2 signatures -> below the 3-of-5 quorum.
        let mut vaa3 = vaa[..6 + 66 * 2].to_vec();
        vaa3[5] = 2;
        vaa3.extend_from_slice(&vaa[6 + 66 * 3..]);
        assert_eq!(
            wire::verify_archived_print(&vaa3, &msg, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &emitter).unwrap_err(),
            wire::WireError::BelowQuorum { valid: 2, quorum: 3 }
        );
        // Wrong emitter (e.g. the pre-migration Pythnet emitter) is rejected.
        let other = [0u8; 32];
        assert_eq!(
            wire::verify_archived_print(&vaa, &msg, &proof, ids::ROUTER_SET_INDEX, &keys, ids::EMITTER_CHAIN, &other).unwrap_err(),
            wire::WireError::WrongEmitter
        );
    }
}

#[cfg(feature = "official-sdk")]
#[test]
fn matches_official_pyth_solana_receiver_sdk() {
    use anchor_lang::AccountDeserialize;
    use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2 as Official, VerificationLevel as OV};
    for s in snapshots() {
        let ours = price_update::parse(&s.data).unwrap();
        let theirs = Official::try_deserialize(&mut &s.data[..]).unwrap();
        assert_eq!(theirs.write_authority.to_bytes(), ours.write_authority, "{}", s.name);
        assert_eq!(theirs.posted_slot, ours.posted_slot);
        assert!(matches!(theirs.verification_level, OV::Full));
        let (a, b) = (&theirs.price_message, &ours.price_message);
        assert_eq!(
            (a.feed_id, a.price, a.conf, a.exponent, a.publish_time, a.prev_publish_time, a.ema_price, a.ema_conf),
            (b.feed_id, b.price, b.conf, b.exponent, b.publish_time, b.prev_publish_time, b.ema_price, b.ema_conf),
            "{}", s.name
        );
        assert_eq!(Official::LEN, price_update::PRICE_UPDATE_V2_LEN);
    }
    // And a Partial account built by our serializer deserializes identically.
    let (_, u) = sol_core_snap1();
    let partial = price_update::serialize(&PriceUpdateV2 { verification_level: VerificationLevel::Partial { num_signatures: 3 }, ..u });
    let theirs = Official::try_deserialize(&mut &partial[..]).unwrap();
    assert!(matches!(theirs.verification_level, OV::Partial { num_signatures: 3 }));
    assert_eq!(theirs.price_message.price, u.price_message.price);
}
