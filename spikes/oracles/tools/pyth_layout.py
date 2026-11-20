"""Python reference decoder for Pyth Solana receiver data (independent of the Rust decoder).

Sources (pyth-network/pyth-crosschain @ de5612d4a7a9f86de1a84308578c204184e8b767):
  * PriceUpdateV2 / VerificationLevel:
      target_chains/solana/pyth_solana_receiver_sdk/src/price_update.rs
  * PriceFeedMessage field order:
      pythnet/pythnet_sdk/src/messages.rs
  * MerklePriceUpdate / PrefixedVec borsh encoding (u32 LE length prefix):
      pythnet/pythnet_sdk/src/wire.rs, pythnet/pythnet_sdk/src/wire/prefixed_vec.rs
  * Instruction params (PostUpdateAtomicParams, PostUpdateParams):
      target_chains/solana/pyth_solana_receiver_sdk/src/lib.rs
  * Push-oracle update_price_feed(params, shard_id, feed_id):
      target_chains/solana/programs/pyth-push-oracle/src/lib.rs
"""

from __future__ import annotations

import hashlib
import struct

from solana_rpc import b58encode

PRICE_UPDATE_V2_DISCRIMINATOR = hashlib.sha256(b"account:PriceUpdateV2").digest()[:8]
PRICE_UPDATE_V2_LEN = 134  # PriceUpdateV2::LEN (allocated size, Partial variant is 1 byte longer than Full)

RECEIVERS = {
    "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ": "pyth_receiver_core",
    "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp": "pyth_receiver_pro_compatible",
}

FEEDS = {
    # hermes_id values from https://pyth.dourolabs.app/v1/symbols (fetched 2026-11-19);
    # BTC also in apps/price_pusher/price-config.stable.sample.yaml, SOL also in
    # pyth_solana_receiver_sdk/src/price_update.rs doc comments (same commit as above).
    "BTC/USD": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    "ETH/USD": "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    "SOL/USD": "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
}
FEED_BY_ID = {v: k for k, v in FEEDS.items()}


def decode_price_update_v2(data: bytes) -> dict:
    if len(data) < 8 + 32 + 1 + 84 + 8:
        raise ValueError(f"account too short: {len(data)}")
    disc = data[:8]
    o = 8
    write_authority = data[o : o + 32]
    o += 32
    tag = data[o]
    o += 1
    if tag == 0:
        num_sigs = data[o]
        o += 1
        vl = {"kind": "Partial", "num_signatures": num_sigs}
    elif tag == 1:
        vl = {"kind": "Full"}
    else:
        raise ValueError(f"bad verification level tag {tag}")
    msg_off = o
    feed_id = data[o : o + 32]
    o += 32
    price, conf, exponent, publish_time, prev_publish_time, ema_price, ema_conf = struct.unpack_from("<qQiqqqQ", data, o)
    o += 8 + 8 + 4 + 8 + 8 + 8 + 8
    (posted_slot,) = struct.unpack_from("<Q", data, o)
    o += 8
    scale = 10.0**exponent
    return {
        "discriminator_hex": disc.hex(),
        "discriminator_ok": disc == PRICE_UPDATE_V2_DISCRIMINATOR,
        "write_authority": b58encode(write_authority),
        "verification_level": vl,
        "price_message_offset": msg_off,
        "feed_id": feed_id.hex(),
        "feed": FEED_BY_ID.get(feed_id.hex()),
        "price": price,
        "conf": conf,
        "exponent": exponent,
        "publish_time": publish_time,
        "prev_publish_time": prev_publish_time,
        "ema_price": ema_price,
        "ema_conf": ema_conf,
        "posted_slot": posted_slot,
        "bytes_used": o,
        "trailing_bytes_hex": data[o:].hex(),
        "price_float": price * scale,
        "conf_float": conf * scale,
        "conf_bps_of_price": (conf / price * 1e4) if price else None,
    }


def decode_wire_message(msg: bytes) -> dict:
    """Big-endian wire Message (inside a MerklePriceUpdate). Tag 0 = PriceFeedMessage."""
    tag = msg[0]
    if tag != 0:
        return {"type_tag": tag}
    feed_id = msg[1:33]
    price, conf, exponent, publish_time, prev_publish_time, ema_price, ema_conf = struct.unpack_from(">qQiqqqQ", msg, 33)
    return {
        "type_tag": 0,
        "feed_id": feed_id.hex(),
        "feed": FEED_BY_ID.get(feed_id.hex()),
        "price": price,
        "conf": conf,
        "exponent": exponent,
        "publish_time": publish_time,
        "prev_publish_time": prev_publish_time,
        "ema_price": ema_price,
        "ema_conf": ema_conf,
    }


def read_merkle_price_update(buf: bytes, o: int) -> tuple[dict, int]:
    (mlen,) = struct.unpack_from("<I", buf, o)
    o += 4
    message = buf[o : o + mlen]
    o += mlen
    (plen,) = struct.unpack_from("<I", buf, o)
    o += 4
    proof = [buf[o + 20 * i : o + 20 * (i + 1)].hex() for i in range(plen)]
    o += 20 * plen
    return {"message_hex": message.hex(), "message": decode_wire_message(message), "proof": proof}, o


def parse_vaa(vaa: bytes) -> dict:
    version = vaa[0]
    (gsi,) = struct.unpack_from(">I", vaa, 1)
    n = vaa[5]
    sigs = []
    for i in range(n):
        s = vaa[6 + 66 * i : 6 + 66 * (i + 1)]
        sigs.append({"guardian_index": s[0]})
    body = vaa[6 + 66 * n :]
    ts, nonce, chain = struct.unpack_from(">IIH", body, 0)
    emitter = body[10:42]
    (seq,) = struct.unpack_from(">Q", body, 42)
    consistency = body[50]
    payload = body[51:]
    out = {
        "version": version,
        "guardian_set_index": gsi,
        "num_signatures": n,
        "signer_indices": [s["guardian_index"] for s in sigs],
        "timestamp": ts,
        "nonce": nonce,
        "emitter_chain": chain,
        "emitter_hex": emitter.hex(),
        "sequence": seq,
        "consistency_level": consistency,
        "body_keccak_note": "digest = keccak256(keccak256(body))",
    }
    if payload[:4] == b"AUWV":
        ptype = payload[4]
        slot, ring = struct.unpack_from(">QI", payload, 5)
        root = payload[17:37]
        out["payload"] = {"magic": "AUWV", "type": ptype, "slot": slot, "ring_size": ring, "merkle_root": root.hex()}
    return out


def parse_post_update_atomic_ix(data: bytes) -> dict:
    o = 8
    (vlen,) = struct.unpack_from("<I", data, o)
    o += 4
    vaa = data[o : o + vlen]
    o += vlen
    mpu, o = read_merkle_price_update(data, o)
    treasury_id = data[o]
    return {"vaa_hex": vaa.hex(), "vaa": parse_vaa(vaa), "merkle_price_update": mpu, "treasury_id": treasury_id}


def parse_post_update_ix(data: bytes) -> dict:
    mpu, o = read_merkle_price_update(data, 8)
    return {"merkle_price_update": mpu, "treasury_id": data[o]}


def parse_update_price_feed_ix(data: bytes) -> dict:
    mpu, o = read_merkle_price_update(data, 8)
    treasury_id = data[o]
    o += 1
    (shard,) = struct.unpack_from("<H", data, o)
    o += 2
    feed_id = data[o : o + 32]
    return {"merkle_price_update": mpu, "treasury_id": treasury_id, "shard_id": shard, "feed_id": feed_id.hex()}


def parse_write_encoded_vaa_ix(data: bytes) -> dict:
    (index,) = struct.unpack_from("<I", data, 8)
    (dlen,) = struct.unpack_from("<I", data, 12)
    chunk = data[16 : 16 + dlen]
    return {"index": index, "data_hex": chunk.hex()}
