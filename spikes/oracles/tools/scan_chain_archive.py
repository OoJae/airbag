"""Measure how many *re-postable signed Pyth prints* for BTC/ETH/SOL are recoverable for free
from Solana transaction history (no Hermes key).

Every Pyth post on Solana carries the signed payload in instruction data:
  * receiver.post_update_atomic(params)   -> VAA + MerklePriceUpdate in the same ix
  * wormhole_receiver.write_encoded_vaa   -> VAA bytes; the following receiver.post_update /
    push_oracle.update_price_feed carries the MerklePriceUpdate
A VAA + MerklePriceUpdate pair is all a prover needs to re-post the print later
(guardian set 1 has no expiry and the receiver does not check VAA age).

This samples recent transactions of the given program ids, extracts every
(feed_id, publish_time, prev_publish_time, price, conf) carried in Merkle updates, and
reports, per feed, how dense the recoverable stream is. It also saves one complete
re-postable payload (VAA + Merkle update) per feed as a fixture.

Usage: python3 scan_chain_archive.py [sigs_per_program=120]
Writes ../fixtures/chain_archive_scan.json and ../fixtures/archived_payload.<feed>.json
"""

from __future__ import annotations

import collections
import datetime as dt
import json
import os
import statistics
import sys

from pyth_layout import (FEED_BY_ID, parse_post_update_atomic_ix, parse_post_update_ix,
                         parse_update_price_feed_ix, parse_vaa, parse_write_encoded_vaa_ix)
from solana_rpc import Rpc, anchor_ix_discriminator, b58decode

PROGRAMS = {
    "pyth_push_oracle_pro_compatible": "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou",
    "pyth_push_oracle_core": "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
    "pyth_receiver_core": "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
    "pyth_receiver_pro_compatible": "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp",
}
WH = {"HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ", "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL"}
D_ATOMIC = anchor_ix_discriminator("post_update_atomic")
D_POST = anchor_ix_discriminator("post_update")
D_UPF = anchor_ix_discriminator("update_price_feed")
D_WRITE = anchor_ix_discriminator("write_encoded_vaa")
HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "..", "fixtures")


def main() -> None:
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 120
    rpc = Rpc()
    seen_sigs: set[str] = set()
    prints: dict[tuple[str, int], dict] = {}
    payload_example: dict[str, dict] = {}
    by_source = collections.Counter()
    poster_programs = collections.Counter()
    all_msgs: list[dict] = []
    for label, pid in PROGRAMS.items():
        sigs = rpc.call("getSignaturesForAddress", [pid, {"limit": n, "commitment": "confirmed"}])
        for s in sigs:
            if s.get("err") is not None or s["signature"] in seen_sigs:
                continue
            seen_sigs.add(s["signature"])
            tx = rpc.call("getTransaction", [s["signature"], {"encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed"}])
            if not tx:
                continue
            msg = tx["transaction"]["message"]
            keys = list(msg["accountKeys"])
            la = tx["meta"].get("loadedAddresses") or {}
            keys += la.get("writable", []) + la.get("readonly", [])
            ixs = [(None, ix) for ix in msg["instructions"]]
            for inner in tx["meta"].get("innerInstructions") or []:
                ixs += [(inner["index"], ix) for ix in inner["instructions"]]
            vaa_hex = None
            for parent, ix in ixs:  # first pass: VAA written via write_encoded_vaa (single chunk at index 0)
                p = keys[ix["programIdIndex"]]
                data = b58decode(ix["data"])
                if p in WH and data[:8] == D_WRITE:
                    w = parse_write_encoded_vaa_ix(data)
                    if w["index"] == 0:
                        vaa_hex = w["data_hex"]
            for parent, ix in ixs:
                p = keys[ix["programIdIndex"]]
                data = b58decode(ix["data"])
                rec = None
                kind = None
                try:
                    if data[:8] == D_ATOMIC and p in (PROGRAMS["pyth_receiver_core"], PROGRAMS["pyth_receiver_pro_compatible"]):
                        rec = parse_post_update_atomic_ix(data)
                        kind = "post_update_atomic"
                    elif data[:8] == D_UPF and p in (PROGRAMS["pyth_push_oracle_core"], PROGRAMS["pyth_push_oracle_pro_compatible"]):
                        rec = parse_update_price_feed_ix(data)
                        kind = "push_update_price_feed"
                    elif data[:8] == D_POST and p in (PROGRAMS["pyth_receiver_core"], PROGRAMS["pyth_receiver_pro_compatible"]) and parent is not None:
                        parent_prog = keys[msg["instructions"][parent]["programIdIndex"]]
                        if parent_prog in (PROGRAMS["pyth_push_oracle_core"], PROGRAMS["pyth_push_oracle_pro_compatible"]):
                            continue  # already counted via update_price_feed
                        rec = parse_post_update_ix(data)
                        kind = "cpi_post_update"
                        poster_programs[parent_prog] += 1
                    elif data[:8] == D_POST and p in (PROGRAMS["pyth_receiver_core"], PROGRAMS["pyth_receiver_pro_compatible"]):
                        rec = parse_post_update_ix(data)
                        kind = "post_update"
                except Exception:
                    continue
                if rec is None:
                    continue
                m = rec["merkle_price_update"]["message"]
                if m.get("type_tag") != 0:
                    continue
                feed = FEED_BY_ID.get(m["feed_id"])
                if kind == "post_update_atomic":
                    # record which other (consumer) programs sit at top level in the same tx
                    for tix in msg["instructions"]:
                        tp = keys[tix["programIdIndex"]]
                        if tp not in PROGRAMS.values() and not tp.startswith("ComputeBudget") and tp != "11111111111111111111111111111111":
                            poster_programs["atomic-consumer:" + tp] += 1
                by_source[(feed or "other", kind)] += 1
                if feed is None:
                    continue
                vh = rec.get("vaa_hex") or vaa_hex
                vseq = None
                if vh:
                    try:
                        vseq = parse_vaa(bytes.fromhex(vh))["sequence"]
                    except Exception:
                        vseq = None
                all_msgs.append({"feed": feed, "publish_time": m["publish_time"], "prev_publish_time": m["prev_publish_time"],
                                 "price": m["price"], "conf": m["conf"], "ema_price": m["ema_price"], "vaa_sequence": vseq,
                                 "slot": tx["slot"], "kind": kind, "program": label, "signature": s["signature"]})
                key = (feed, m["publish_time"])
                if key not in prints:
                    prints[key] = {"feed": feed, "publish_time": m["publish_time"], "prev_publish_time": m["prev_publish_time"],
                                   "price": m["price"], "conf": m["conf"], "exponent": m["exponent"],
                                   "slot": tx["slot"], "signature": s["signature"], "kind": kind, "program": label}
                vhex = rec.get("vaa_hex") or vaa_hex
                if vhex and feed not in payload_example:
                    payload_example[feed] = {
                        "feed": feed, "source_signature": s["signature"], "source_slot": tx["slot"], "source_kind": kind,
                        "source_program_scanned": label,
                        "vaa_hex": vhex, "vaa": parse_vaa(bytes.fromhex(vhex)),
                        "merkle_price_update": rec["merkle_price_update"],
                        "note": "Re-postable: write VAA to an encoded-VAA account on HDwcJ.. (or HDw2E7..), verify_encoded_vaa_v1, then receiver.post_update with this merkle_price_update -> Full. Or post_update_atomic(vaa, update) -> Partial{3} on rec5EKMG.",
                    }
    summary = {}
    for feed in ("BTC/USD", "ETH/USD", "SOL/USD"):
        pts = sorted(p["publish_time"] for (f, _), p in prints.items() if f == feed)
        gaps = [b - a for a, b in zip(pts, pts[1:])]
        summary[feed] = {
            "distinct_prints": len(pts),
            "first_utc": dt.datetime.utcfromtimestamp(pts[0]).isoformat() + "Z" if pts else None,
            "last_utc": dt.datetime.utcfromtimestamp(pts[-1]).isoformat() + "Z" if pts else None,
            "median_gap_s": statistics.median(gaps) if gaps else None,
            "max_gap_s": max(gaps) if gaps else None,
            "kinds": dict(collections.Counter(p["kind"] + "@" + p["program"] for (f, _), p in prints.items() if f == feed)),
        }
    # Equivocation / multiplicity check: same (feed, publish_time) carried with different content
    groups: dict = collections.defaultdict(set)
    seqs: dict = collections.defaultdict(set)
    for mm in all_msgs:
        groups[(mm["feed"], mm["publish_time"])].add((mm["prev_publish_time"], mm["price"], mm["conf"], mm["ema_price"]))
        if mm["vaa_sequence"] is not None:
            seqs[(mm["feed"], mm["publish_time"])].add(mm["vaa_sequence"])
    conflicts = [{"feed": f, "publish_time": t, "variants": sorted(list(v)), "vaa_sequences": sorted(seqs.get((f, t), []))}
                 for (f, t), v in groups.items() if len(v) > 1]
    multi_seq_same_content = [{"feed": f, "publish_time": t, "vaa_sequences": sorted(q)} for (f, t), q in seqs.items()
                              if len(q) > 1 and len(groups[(f, t)]) == 1]
    out_conf = {"messages_seen": len(all_msgs), "distinct_keys": len(groups),
                "keys_seen_more_than_once": sum(1 for (f, t), v in groups.items() if sum(1 for mm in all_msgs if mm["feed"] == f and mm["publish_time"] == t) > 1),
                "conflicting_keys": conflicts[:50], "n_conflicting_keys": len(conflicts),
                "same_content_different_vaa_sequence": multi_seq_same_content[:50]}
    out = {
        "equivocation_check": out_conf,
        "generated_utc": dt.datetime.utcnow().isoformat() + "Z",
        "sigs_per_program": n,
        "transactions_scanned": len(seen_sigs),
        "summary": summary,
        "messages_by_feed_and_kind": {f"{a}|{b}": c for (a, b), c in by_source.items()},
        "cpi_poster_programs": dict(poster_programs),
        "caveat": "Sample of the most recent N signatures per program; windows differ per program. Density = lower bound for what an indexer that reads every block would recover.",
    }
    with open(os.path.join(FIX, "chain_archive_scan.json"), "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    for feed, ex in payload_example.items():
        with open(os.path.join(FIX, f"archived_payload.{feed.lower().replace('/', '_')}.json"), "w") as f:
            json.dump(ex, f, indent=2)
            f.write("\n")
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
