"""Write-history of the push-feed accounts (getSignaturesForAddress), to measure cadence
over a longer window than a 70 s snapshot, and to identify who pays for the pushes.

For each push-feed PDA: up to N recent signatures (successful only), their block times,
the distribution of gaps between consecutive transactions, and (for a small sample) the
fee payer of the transaction.

Note: a transaction appears here even if update_price_feed was a no-op (stale price),
because the account is still passed as writable. Redundant pushers therefore show up as
near-duplicate timestamps; gaps < 2 s are reported separately.

Usage: python3 push_history.py [N=1000] [payer_sample=8] > ../fixtures/push_history.json
"""

from __future__ import annotations

import collections
import datetime as dt
import json
import statistics
import sys

from fetch_push_feeds import derive
from solana_rpc import Rpc

N = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
PAYER_SAMPLE = int(sys.argv[2]) if len(sys.argv) > 2 else 8


def pct(xs: list[float], q: float) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    k = min(len(xs) - 1, max(0, int(round(q * (len(xs) - 1)))))
    return xs[k]


def main() -> None:
    rpc = Rpc()
    out = {"generated_utc": dt.datetime.utcnow().isoformat() + "Z", "limit": N, "feeds": []}
    for t in derive():
        sigs = rpc.call("getSignaturesForAddress", [t["address"], {"limit": N, "commitment": "confirmed"}])
        ok = [s for s in sigs if s.get("err") is None and s.get("blockTime")]
        times = sorted(s["blockTime"] for s in ok)
        gaps = [b - a for a, b in zip(times, times[1:])]
        big = [g for g in gaps if g >= 2]
        payers = collections.Counter()
        for s in ok[:PAYER_SAMPLE]:
            tx = rpc.call("getTransaction", [s["signature"], {"encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed"}])
            if tx:
                payers[tx["transaction"]["message"]["accountKeys"][0]] += 1
        out["feeds"].append({
            "feed": t["feed"], "push_program_label": t["push_program_label"], "address": t["address"],
            "n_signatures": len(sigs), "n_successful": len(ok),
            "oldest_utc": dt.datetime.utcfromtimestamp(times[0]).isoformat() + "Z" if times else None,
            "newest_utc": dt.datetime.utcfromtimestamp(times[-1]).isoformat() + "Z" if times else None,
            "span_hours": round((times[-1] - times[0]) / 3600, 3) if len(times) > 1 else None,
            "tx_per_hour": round(len(times) / ((times[-1] - times[0]) / 3600), 2) if len(times) > 1 and times[-1] > times[0] else None,
            "gap_s_ge2": {"n": len(big), "median": statistics.median(big) if big else None,
                           "p90": pct(big, 0.9), "max": max(big) if big else None},
            "n_gaps_lt2_s(redundant pushers)": len(gaps) - len(big),
            "fee_payers_sample": dict(payers),
        })
    json.dump(out, sys.stdout, indent=1)
    print()


if __name__ == "__main__":
    main()
