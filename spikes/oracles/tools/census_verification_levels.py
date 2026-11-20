"""Census of Partially-verified PriceUpdateV2 accounts per receiver, split by whether they were
posted after the Pyth Pro router migration (Wormhole-receiver HDwcJ.. redeploy slot 441,901,675,
2026-08-26T16:00:49Z, see fixtures/program_probe.json).

Partial accounts can only come from post_update_atomic (post_update always writes Full).
After the migration every router VAA carries 3 signatures; the deployed Core receiver
(rec5EKMG.., last deploy 2025-03-16) still uses quorum 2n/3+1 = 4 for n = 5, so atomic posts
there are recorded as Partial{3}.

Usage: python3 census_verification_levels.py > ../fixtures/verification_level_census.json
"""

from __future__ import annotations

import base64
import collections
import datetime as dt
import json
import struct
import sys

from solana_rpc import Rpc

MIGRATION_SLOT = 441_901_675
RECEIVERS = {
    "pyth_receiver_core": "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
    "pyth_receiver_pro_compatible": "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp",
}


def main() -> None:
    rpc = Rpc()
    out: dict = {"generated_utc": dt.datetime.utcnow().isoformat() + "Z", "migration_slot": MIGRATION_SLOT, "receivers": {}}
    for label, prog in RECEIVERS.items():
        # dataSize 134 + tag byte 0 (base58 "1") at offset 40 => Partial variant; slice 40..134
        res = rpc.call("getProgramAccounts", [prog, {
            "encoding": "base64", "commitment": "confirmed", "dataSlice": {"offset": 40, "length": 94},
            "filters": [{"dataSize": 134}, {"memcmp": {"offset": 40, "bytes": "1"}}]}])
        counts: collections.Counter = collections.Counter()
        newest: dict = {}
        for r in res:
            d = base64.b64decode(r["account"]["data"][0])
            n = d[1]
            posted_slot = struct.unpack_from("<Q", d, 86)[0]  # account offset 126 (Partial) - 40
            period = "after_migration" if posted_slot > MIGRATION_SLOT else "before_migration"
            counts[f"Partial{{{n}}}|{period}"] += 1
            key = f"Partial{{{n}}}"
            if posted_slot > newest.get(key, {}).get("posted_slot", 0):
                newest[key] = {"posted_slot": posted_slot, "account": r["pubkey"]}
        out["receivers"][label] = {"program": prog, "partial_accounts": len(res), "counts": dict(counts), "newest": newest}
    json.dump(out, sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
