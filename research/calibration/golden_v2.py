#!/usr/bin/env python3
"""Golden vectors for format v2 (docs/TABLES.md "Format v2"): inputs -> class, k, table index,
entry and D*, which the Rust program, the WASM engine and the TS SDK must all reproduce bit-exactly.

    python3 -I golden_v2.py            # writes tables/launch-v2.golden.json (needs node + clients/ts/dist built)
    python3 -I golden_v2.py --check    # recompute and compare

The spec quantities (class, tau, k_e4 / k_lo_e4 / k_hi_e4, the bucket ranges, the entry, the anchor smile, the up-rung refusal) are
computed here in exact arithmetic (60-digit decimal) from the I80F48 inputs the program sees;
every case is chosen so that k x 1e4 (and its margin ends) lies at least 1e-6 from an integer,
far beyond any fixed-point error (< 1e-9), so `floor` is unambiguous.  var_bits and D* (bits,
bps, anchor z) come from the CURRENT quote engine (clients/ts/dist, the WASM build): D* is
computed exactly as today in format v2, so a correct implementation reproduces these bits.
"""

import argparse
import datetime as dt
import decimal
import hashlib
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import tablespec as T  # noqa: E402
import to_tables as G  # noqa: E402

OUT = os.path.join(REPO, "tables", T.SPEC_ID + ".golden.json")
D = decimal.Decimal
decimal.getcontext().prec = 60
TWO48 = D(2) ** 48
YEAR = D(31_536_000)
GUARD = D("1e-6")


def ts(iso):
    return int(dt.datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())


def fx_from_e8(v_e8):
    """airbag_guard price_to_fixed(v, -8): I80F48 of v / 10^8, truncated (I80F48 checked_div)."""
    return D((v_e8 * (1 << 48)) // 10 ** 8) / TWO48


def engine(req):
    p = subprocess.run(["node", os.path.join(HERE, "golden_v2_engine.mjs")], input=json.dumps(req), capture_output=True, text=True, check=True)
    return json.loads(p.stdout)


def spec_k(price_e8, barrier_e8, var_bits, tau, margin_bps):
    """k_e4, k_lo_e4, k_hi_e4 per the spec, in exact arithmetic on the program's I80F48 inputs."""
    s_fx, b_fx = fx_from_e8(price_e8), fx_from_e8(barrier_e8)
    lnr = abs((s_fx / b_fx).ln())
    sigma_hat = (D(var_bits) / TWO48).sqrt()
    vhat = sigma_hat * (D(tau) / YEAR).sqrt()
    delta = D(margin_bps) / D(10_000)
    raw = {"k": lnr * 10_000 / vhat, "lo": max(lnr - delta, D(0)) * 10_000 / vhat, "hi": (lnr + delta) * 10_000 / vhat}
    close = min(abs(x - x.to_integral_value(rounding=decimal.ROUND_HALF_EVEN)) for x in raw.values())
    return {k: int(v.to_integral_value(rounding=decimal.ROUND_FLOOR)) for k, v in raw.items()}, close, raw


# (name, asset, direction, price_e8, sigma_bps, now, end_ts, target k, barrier rounding e8)
CASES = [
    ("BTC weekend cover at open (to-Monday, 52 h, k 1.6)", "BTC", "down", 9_000_000_000_000, 4_200, "2026-11-27T20:00:00Z", "2026-11-30T00:00:00Z", 1.6, 25_000_000_000),
    ("SOL weekend cover at open (to-Monday, 52 h, k 1.6)", "SOL", "down", 14_000_000_000, 7_400, "2026-11-27T20:00:00Z", "2026-11-30T00:00:00Z", 1.6, 25_000_000),
    ("Same BTC rung expiring one second after Monday 00:00: class other", "BTC", "down", 9_000_000_000_000, 4_200, "2026-11-27T20:00:00Z", "2026-11-30T00:00:01Z", 1.6, 25_000_000_000),
    ("BTC year-end ladder down at launch (820 h, k 0.45)", "BTC", "down", 9_000_000_000_000, 4_200, "2026-11-27T20:00:00Z", "2027-01-01T00:00:00Z", 0.45, 25_000_000_000),
    ("BTC year-end ladder up at launch (820 h, k 0.9)", "BTC", "up", 9_000_000_000_000, 4_200, "2026-11-27T20:00:00Z", "2027-01-01T00:00:00Z", 0.9, 25_000_000_000),
    ("SOL ladder down, k just above 1.0: the k margin spans two k buckets", "SOL", "down", 14_000_000_000, 7_400, "2026-12-10T00:00:00Z", "2027-01-01T00:00:00Z", 1.0005, 1),
    ("ETH up, 58 h left: inside the 60 h horizon margin (two horizon buckets)", "ETH", "up", 300_000_000_000, 6_500, "2026-12-01T14:00:00Z", "2026-12-04T00:00:00Z", 1.2, 1_000_000),
    ("BTC to-Monday down, 2 h left: v small, the k margin spans two k buckets", "BTC", "down", 9_000_000_000_000, 4_200, "2026-11-29T22:00:00Z", "2026-11-30T00:00:00Z", 1.2, 1_000_000),
    ("SOL ladder endgame down near the money (30 h, k 0.55, class other)", "SOL", "down", 14_000_000_000, 7_400, "2026-12-30T18:00:00Z", "2027-01-01T00:00:00Z", 0.55, 1_000_000),
    ("ETH down, 10 days, k 2.6: the last k bucket", "ETH", "down", 300_000_000_000, 6_500, "2026-12-22T00:00:00Z", "2027-01-01T00:00:00Z", 2.6, 1_000_000),
    ("BTC weekly up (to-Monday, 100 h, k 1.4)", "BTC", "up", 9_000_000_000_000, 4_200, "2026-12-02T20:00:00Z", "2026-12-07T00:00:00Z", 1.4, 1_000_000),
    ("BTC down 1 h, 20 % away: k above the sentinel (last bucket, D* = 0)", "BTC", "down", 9_000_000_000_000, 4_200, "2026-12-07T23:00:00Z", "2026-12-08T00:00:00Z", None, None),
]


# V2.12-V2.16 cases: (name, asset, direction, price_e8, sigma_bps, now, end_ts, target k, rounding, created_at)
EXTRA = [
    ("Year-end 2028 BTC ladder down ending Monday 2029-01-01 00:00, a 40-day window: class other", "BTC", "down", 9_000_000_000_000, 4_200,
     "2028-11-22T00:00:00Z", "2029-01-01T00:00:00Z", 0.9, 25_000_000_000, "2028-11-22T00:00:00Z"),
    ("SOL up, 300 days, k 0.5: the smile regime where a larger s lowers D* (buy and seed refuse)", "SOL", "up", 14_000_000_000, 9_000,
     "2026-12-01T00:00:00Z", "2027-09-28T00:00:00Z", 0.5, 1_000_000, "2026-12-01T00:00:00Z"),
    ("BTC down 30 h, k between the anchor nodes in both axes (k 1.25, tau between 8.5 h and 43 h)", "BTC", "down", 9_000_000_000_000, 4_200,
     "2026-12-01T18:00:00Z", "2026-12-03T00:00:00Z", 1.25, 1_000_000, "2026-12-01T18:00:00Z"),
]
# created_at of the CASES (default: now): the 2 h-left to-Monday rung was created at the weekend open
CREATED = {CASES[7][0]: "2026-11-27T20:00:00Z"}
UP_SAFETY = 2


def anchor_s(p, ai, ci, di, tau, k_e4):
    """docs/TABLES.md V2.12: the anchor smile, bilinear in (tau, k_e4), integer, round half up."""
    import anchor_v2 as A
    return A.interp_s_e4(p["anchorSmileE4"][ai][ci][di], tau, min(k_e4, 2 ** 63), p["kNodesE4"], p["hNodesS"])


def build():
    import math
    tables = G.read_json(os.path.join(REPO, "tables", G.JSON_OUT))
    p = tables["params"]
    cases = [c + (CREATED.get(c[0], c[5]),) for c in CASES] + EXTRA
    var_rows = sorted({c[4] for c in cases})
    var = dict(zip(var_rows, engine({"op": "var", "sigmaBps": [str(s) for s in var_rows]})))
    rows = []
    for name, a, d, price, sbps, now_iso, end_iso, k_target, round_e8, created_iso in cases:
        now, end, created_at = ts(now_iso), ts(end_iso), ts(created_iso)
        tau = end - now
        var_bits = int(var[sbps])
        sigma = sbps / 10_000.0
        v = sigma * math.sqrt(tau / 31_536_000)
        if k_target is None:
            barrier = int(price * 0.8)
        else:
            x = k_target * v
            raw = price * (math.exp(-x) if d == "down" else math.exp(x))
            barrier = int(round(raw / round_e8)) * round_e8
        for _ in range(2000):     # nudge until k x 1e4 and its margin ends are clear of integers
            ks, close, exact = spec_k(price, barrier, var_bits, tau, p["kMarginLpBps"])
            if close > GUARD:
                break
            barrier += round_e8 if d == "up" else -round_e8
        else:
            raise SystemExit("case %r: cannot clear the rounding guard" % name)
        cls = T.rung_class(end, created_at)
        ai, di = T.ASSET_INDEX[a], T.DIRS.index(d)
        hr, kr, m_e4, s_e4 = G.table_entry(p, ai, cls, di, tau, ks["lo"], ks["hi"])
        sa = anchor_s(p, ai, cls, di, tau, ks["k"])
        # V2.15: refuse an up rung when v_hat s_max^2 x F >= 2 k_lo (F = 2), exact arithmetic on the inputs
        vhat = (D(var_bits) / TWO48).sqrt() * (D(tau) / YEAR).sqrt()
        smax = D(s_e4) / 10_000
        refused = d == "up" and vhat * smax * smax * UP_SAFETY >= 2 * D(ks["lo"]) / 10_000
        rows.append({"name": name,
                     "inputs": {"asset": ai, "direction": di, "price": str(price), "exponent": -8, "barrier_e8": str(barrier),
                                "var_bits": str(var_bits), "sigma_bps": sbps, "now": now, "end_ts": end, "created_at": created_at},
                     "expected": {"class": cls, "tau_s": tau, "k_e4": ks["k"], "k_lo_e4": ks["lo"], "k_hi_e4": ks["hi"],
                                  "horizon_range": list(hr), "k_range": list(kr), "m_e4": m_e4, "s_e4": s_e4, "s_anchor_e4": sa,
                                  "up_smile_refused": bool(refused)},
                     "exact": {"k_x1e4": "%.12f" % exact["k"], "min_distance_to_integer": "%.3e" % close}})
    req = []
    for r in rows:
        for s in (r["expected"]["s_e4"], r["expected"]["s_anchor_e4"]):
            req.append({"direction": r["inputs"]["direction"], "price": r["inputs"]["price"], "exponent": -8, "barrierE8": r["inputs"]["barrier_e8"],
                        "varBits": r["inputs"]["var_bits"], "smileE4": s, "tau": r["expected"]["tau_s"]})
    dst = engine({"op": "dstar", "cases": req})
    for i, r in enumerate(rows):
        g, ga = dst[2 * i], dst[2 * i + 1]
        r["expected"].update({"sigma_eff_bits": g["sigmaEffBits"], "dstar_bits": g["dstarBits"], "dstar_bps": int(g["dstarBps"]),
                              "sigma_anchor_bits": ga["sigmaEffBits"], "dstar_anchor_bits": ga["dstarBits"], "dstar_anchor_bps": int(ga["dstarBps"]),
                              "anchor_z_bits": ga["anchorZBits"],
                              "sellable": 100 <= int(g["dstarBps"]) <= 3_500 and not r["expected"]["up_smile_refused"]})
    return {"$comment": "Format-v2 golden vectors (docs/TABLES.md \"Format v2\", revision V2.12-V2.16). Inputs are what buy_claim / seed_rung / reanchor see: the rung (asset, direction, barrier_e8, end_ts, created_at), the clock, the cited print (price, exponent) and VolState.var_bits. Expected: the class (Monday 00:00 and a window <= 8 d), tau, k_e4 = floor(|ln(B/S)| x 1e4 / v_hat) and the +-k_margin_lp_bps ends, the horizon and k bucket ranges, the premium entry (largest m, largest s over both ranges), the anchor smile interpolated in (tau, k_e4), D* at the premium smile (dstar_*: floor and sales band) and at the anchor smile (dstar_anchor_*), the anchor z from the anchor D*, and the up-rung refusal; *_bits are I80F48 bits. Regenerate with research/calibration/golden_v2.py.",
            "tables": G.JSON_OUT, "tables_params_borsh_sha256": tables["provenance"]["params_borsh_sha256"],
            "generator": "research/calibration/golden_v2.py", "engine": "clients/ts/dist (the WASM quote engine: gateDstar with a given smile)",
            "cases": rows}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    body = json.dumps(build(), sort_keys=True, indent=1) + "\n"
    if a.check:
        same = os.path.exists(OUT) and open(OUT).read() == body
        print("check: %s" % ("identical" if same else "DIFFERENT"))
        return 0 if same else 1
    with open(OUT + ".tmp", "w") as f:
        f.write(body)
    os.replace(OUT + ".tmp", OUT)
    print("wrote %s" % os.path.relpath(OUT, REPO))
    return 0


if __name__ == "__main__":
    sys.exit(main())
