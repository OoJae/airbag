"""Sample recent mainnet transactions that touch the Pyth receiver and classify them.

For every instruction (top-level or inner/CPI) whose program is the receiver, decode the
Anchor discriminator. For post_update_atomic, parse the VAA header to count signatures
and the guardian set index. Record compute units consumed per transaction and the
number of signatures in the VAA, and try to read the resulting PriceUpdateV2 account
(if it still exists) to observe its verification level.

Usage: python3 sample_receiver_txs.py [receiver_program_id] [n_signatures]
Output: JSON on stdout.
"""

from __future__ import annotations

import base64
import collections
import json
import struct
import sys

from solana_rpc import Rpc, anchor_ix_discriminator, b58decode, b58encode

RECEIVER = sys.argv[1] if len(sys.argv) > 1 else "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ"
N = int(sys.argv[2]) if len(sys.argv) > 2 else 60

IX_NAMES = [
    "post_update_atomic",
    "post_update",
    "post_twap_update",
    "reclaim_rent",
    "reclaim_twap_rent",
    "initialize",
    "set_data_sources",
    "set_fee",
    "set_minimum_signatures",
    "set_wormhole_address",
    "request_governance_authority_transfer",
    "accept_governance_authority_transfer",
    "cancel_governance_authority_transfer",
    # push oracle / wormhole receiver instruction names (for CPI parents)
    "update_price_feed",
    "init_encoded_vaa",
    "write_encoded_vaa",
    "verify_encoded_vaa_v1",
    "close_encoded_vaa",
]
DISC = {anchor_ix_discriminator(n): n for n in IX_NAMES}


def decode_ix_name(data: bytes) -> str:
    return DISC.get(data[:8], "unknown:" + data[:8].hex())


def parse_atomic(data: bytes) -> dict:
    o = 8
    (vlen,) = struct.unpack_from("<I", data, o)
    o += 4
    vaa = data[o : o + vlen]
    version = vaa[0]
    gsi = struct.unpack_from(">I", vaa, 1)[0]
    nsig = vaa[5]
    sig_indices = [vaa[6 + 66 * i] for i in range(nsig)]
    return {"vaa_len": vlen, "vaa_version": version, "guardian_set_index": gsi, "num_signatures": nsig, "signer_indices": sig_indices}


def main() -> None:
    rpc = Rpc()
    sigs = rpc.call("getSignaturesForAddress", [RECEIVER, {"limit": N, "commitment": "confirmed"}])
    out = {"receiver": RECEIVER, "sampled": 0, "txs": [], "counts": {}}
    counts: collections.Counter = collections.Counter()
    for s in sigs:
        if s.get("err") is not None:
            counts["failed_tx"] += 1
            continue
        tx = rpc.call(
            "getTransaction",
            [s["signature"], {"encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed"}],
        )
        if tx is None:
            continue
        msg = tx["transaction"]["message"]
        keys = list(msg["accountKeys"])
        la = tx["meta"].get("loadedAddresses") or {}
        keys += la.get("writable", []) + la.get("readonly", [])
        entry = {
            "signature": s["signature"],
            "slot": tx["slot"],
            "block_time": tx.get("blockTime"),
            "cu_consumed": tx["meta"].get("computeUnitsConsumed"),
            "fee_lamports": tx["meta"].get("fee"),
            "receiver_ixs": [],
            "top_level_programs": [keys[ix["programIdIndex"]] for ix in msg["instructions"]],
        }
        all_ixs = [("top", None, ix) for ix in msg["instructions"]]
        for inner in tx["meta"].get("innerInstructions") or []:
            for ix in inner["instructions"]:
                all_ixs.append(("inner", inner["index"], ix))
        for where, parent, ix in all_ixs:
            pid = keys[ix["programIdIndex"]]
            if pid != RECEIVER:
                continue
            data = b58decode(ix["data"])
            name = decode_ix_name(data)
            rec = {"where": where, "parent_top_index": parent, "name": name}
            if name == "post_update_atomic":
                try:
                    rec.update(parse_atomic(data))
                except Exception as e:
                    rec["parse_error"] = str(e)
                acc = [keys[i] for i in ix["accounts"]]
                rec["price_update_account"] = acc[4] if len(acc) > 4 else None
                rec["write_authority"] = acc[6] if len(acc) > 6 else None
                rec["guardian_set_account"] = acc[1] if len(acc) > 1 else None
            elif name == "post_update":
                acc = [keys[i] for i in ix["accounts"]]
                rec["price_update_account"] = acc[4] if len(acc) > 4 else None
                rec["write_authority"] = acc[6] if len(acc) > 6 else None
            if where == "inner":
                rec["parent_program"] = keys[msg["instructions"][parent]["programIdIndex"]]
            entry["receiver_ixs"].append(rec)
            counts[f"{where}:{name}"] += 1
        # log lines mentioning compute for the receiver
        logs = tx["meta"].get("logMessages") or []
        entry["receiver_cu_log_lines"] = [l for l in logs if RECEIVER in l and "consumed" in l]
        out["txs"].append(entry)
        out["sampled"] += 1
    out["counts"] = dict(counts)
    json.dump(out, sys.stdout, indent=1)
    print()


if __name__ == "__main__":
    main()
