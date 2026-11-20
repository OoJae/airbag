"""Snapshot the Pyth sponsored push-feed PriceUpdateV2 accounts for BTC/ETH/SOL on mainnet.

* Derives the push-feed PDAs: seeds = [shard_id u16 LE, feed_id[32]] under the push-oracle
  program (pyth-push-oracle/src/lib.rs, UpdatePriceFeed accounts struct), shard 0, for both
  the Core push oracle (pythWSn...) and the Pro-compatible one (pyt2F4...).
* Snapshot 1 (getMultipleAccounts, one call), then polls every ~3 s, then Snapshot 2
  ~70 s after Snapshot 1. Every distinct (account, publish_time) observed is logged.
* Writes raw base64 + decoded JSON per account per snapshot into ../fixtures/.

Usage: python3 fetch_push_feeds.py [seconds_between_snapshots=72] [poll_interval=3]
"""

from __future__ import annotations

import datetime as dt
import json
import os
import struct
import sys
import time

from pyth_layout import FEEDS, PRICE_UPDATE_V2_LEN, RECEIVERS, decode_price_update_v2
from solana_rpc import Rpc, find_program_address

PUSH_PROGRAMS = {
    "core": "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
    "pro_compatible": "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou",
}
EXPECTED_OWNER = {
    "core": "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
    "pro_compatible": "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp",
}
SHARD = 0
HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "..", "fixtures")


def tag(feed: str) -> str:
    return feed.lower().replace("/", "_")


def derive() -> list[dict]:
    out = []
    for prog_label, prog in PUSH_PROGRAMS.items():
        for feed, fid in FEEDS.items():
            addr, bump = find_program_address([struct.pack("<H", SHARD), bytes.fromhex(fid)], prog)
            out.append({"feed": feed, "feed_id": fid, "push_program_label": prog_label, "push_program": prog,
                        "shard_id": SHARD, "address": addr, "bump": bump,
                        "expected_owner": EXPECTED_OWNER[prog_label]})
    return out


def snapshot(rpc: Rpc, targets: list[dict]) -> tuple[int, float, list[dict]]:
    t_wall = time.time()
    slot, accts = rpc.get_multiple([t["address"] for t in targets])
    rows = []
    for t, a in zip(targets, accts):
        row = dict(t)
        row["context_slot"] = slot
        row["fetched_at_unix"] = round(t_wall, 3)
        if a is None:
            row["exists"] = False
        else:
            row.update({
                "exists": True,
                "owner": a["owner"],
                "owner_ok": a["owner"] == t["expected_owner"],
                "owner_label": RECEIVERS.get(a["owner"]),
                "lamports": a["lamports"],
                "data_len": len(a["data"]),
                "data_len_ok": len(a["data"]) == PRICE_UPDATE_V2_LEN,
                "raw_base64": a["data_b64"],
                "decoded": decode_price_update_v2(a["data"]),
            })
            d = row["decoded"]
            row["write_authority_is_feed_pda"] = d["write_authority"] == t["address"]
            row["feed_id_ok"] = d["feed_id"] == t["feed_id"]
            row["age_s_at_fetch"] = round(t_wall - d["publish_time"], 3)
        rows.append(row)
    return slot, t_wall, rows


def write_snapshot(rows: list[dict], label: str) -> None:
    for r in rows:
        if not r.get("exists"):
            continue
        base = f"{tag(r['feed'])}.{r['push_program_label']}.{label}"
        with open(os.path.join(FIX, base + ".b64"), "w") as f:
            f.write(r["raw_base64"] + "\n")
        meta = {k: v for k, v in r.items() if k != "raw_base64"}
        meta["raw_base64_file"] = base + ".b64"
        meta["source"] = "Solana mainnet-beta getMultipleAccounts (encoding=base64, commitment=confirmed) via https://api.mainnet-beta.solana.com"
        with open(os.path.join(FIX, base + ".json"), "w") as f:
            json.dump(meta, f, indent=2)
            f.write("\n")


def main() -> None:
    gap = float(sys.argv[1]) if len(sys.argv) > 1 else 72.0
    poll = float(sys.argv[2]) if len(sys.argv) > 2 else 3.0
    os.makedirs(FIX, exist_ok=True)
    rpc = Rpc()
    targets = derive()
    with open(os.path.join(FIX, "push_feed_addresses.json"), "w") as f:
        json.dump({"derivation": "find_program_address([shard_id.to_le_bytes() (u16), feed_id (32 bytes)], push_program)",
                   "source": "pyth-crosschain@de5612d4a7a9f86de1a84308578c204184e8b767 target_chains/solana/programs/pyth-push-oracle/src/{lib.rs,sdk.rs}",
                   "targets": targets}, f, indent=2)
        f.write("\n")

    slot1, t1, snap1 = snapshot(rpc, targets)
    write_snapshot(snap1, "snap1")
    log: list[dict] = []
    seen: dict[str, int] = {}

    def record(rows: list[dict], slot: int, t_wall: float) -> None:
        for r in rows:
            if not r.get("exists"):
                continue
            d = r["decoded"]
            key = r["address"]
            if seen.get(key) != d["publish_time"]:
                seen[key] = d["publish_time"]
                log.append({
                    "observed_at_unix": round(t_wall, 3), "observed_context_slot": slot,
                    "feed": r["feed"], "push_program_label": r["push_program_label"], "address": key,
                    "publish_time": d["publish_time"], "prev_publish_time": d["prev_publish_time"],
                    "price": d["price"], "conf": d["conf"], "exponent": d["exponent"],
                    "posted_slot": d["posted_slot"], "verification_level": d["verification_level"],
                })

    record(snap1, slot1, t1)
    while time.time() < t1 + gap - poll:
        time.sleep(poll)
        s, tw, rows = snapshot(rpc, targets)
        record(rows, s, tw)
    while time.time() < t1 + gap:
        time.sleep(0.2)
    slot2, t2, snap2 = snapshot(rpc, targets)
    write_snapshot(snap2, "snap2")
    record(snap2, slot2, t2)

    summary = []
    for t in targets:
        entries = [e for e in log if e["address"] == t["address"]]
        pts = [e["publish_time"] for e in entries]
        gaps = [b - a for a, b in zip(pts, pts[1:])]
        s1 = next(r for r in snap1 if r["address"] == t["address"])
        s2 = next(r for r in snap2 if r["address"] == t["address"])
        summary.append({
            "feed": t["feed"], "push_program_label": t["push_program_label"], "address": t["address"],
            "snap1": {"context_slot": slot1, "publish_time": s1.get("decoded", {}).get("publish_time"), "age_s": s1.get("age_s_at_fetch")},
            "snap2": {"context_slot": slot2, "publish_time": s2.get("decoded", {}).get("publish_time"), "age_s": s2.get("age_s_at_fetch")},
            "distinct_updates_observed": len(entries),
            "publish_time_gaps_s": gaps,
            "prev_publish_time_minus_previous_observed_publish_time": [
                b["prev_publish_time"] - a["publish_time"] for a, b in zip(entries, entries[1:])
            ],
        })
    out = {
        "window": {"snap1_unix": round(t1, 3), "snap2_unix": round(t2, 3), "seconds_apart": round(t2 - t1, 3),
                   "snap1_utc": dt.datetime.utcfromtimestamp(t1).isoformat() + "Z",
                   "snap2_utc": dt.datetime.utcfromtimestamp(t2).isoformat() + "Z",
                   "poll_interval_s": poll},
        "summary": summary,
        "log": log,
    }
    with open(os.path.join(FIX, "push_cadence.json"), "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    json.dump(out["window"], sys.stdout, indent=1)
    print()
    for s in summary:
        print(s["feed"], s["push_program_label"], "updates:", s["distinct_updates_observed"], "gaps:", s["publish_time_gaps_s"],
              "prev-vs-last-seen:", s["prev_publish_time_minus_previous_observed_publish_time"], "ages:", s["snap1"]["age_s"], s["snap2"]["age_s"])


if __name__ == "__main__":
    main()
