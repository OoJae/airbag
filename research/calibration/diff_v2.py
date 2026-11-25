#!/usr/bin/env python3
"""Randomised differential test of the format-v2 lookup (docs/TABLES.md V2.17): the on-chain path
(the SDK + WASM engine, bit-exact with buy_claim) against an independent float model (c8.py's
generator-side lookup: k from |ln(B/S)| / (sigma_hat sqrt(tau/yr)), the class with its 8 d window,
bucket_range on the horizon, the +-k_margin bracket on k, the largest m and s, the driftless-GBM D*;
anchor_v2.py's anchor smile at k_e4 and the anchor D*; the up-smile refusal v_hat*s^2 >= k_lo).

    python3 -I research/calibration/diff_v2.py [--n 100000] [--seed 1] [--tables tables/launch-v2.json]

For every random (asset, class, direction, tau, S, B, sigma_hat, creation time) point it requires the
same class, the same horizon and k bucket ranges, the same (m, s), |D*_engine - D*_model| <= 2e-7 (the
LUT and the I80F48 inputs; the model D* uses the engine's own rounded inputs), the same anchor smile
(within 1 e4 unit where k_e4 is within float error of an integer), the anchor D* within 2e-7, and the
same up refusal (away from its boundary). Points whose float k or margin end lies within 1e-6 (x 1e4
units) of a bucket bound are excluded (the float model cannot resolve them; the golden vectors cover
the integer rule there) and counted. Exit 1 on any mismatch. Needs node and clients/ts/dist
(pnpm --filter @airbag/sdk build).
"""

import argparse
import json
import math
import os
import site
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
try:
    import numpy as np
except ImportError:
    _usp = site.getusersitepackages()
    if os.path.isdir(_usp) and _usp not in sys.path:
        sys.path.append(_usp)
    import numpy as np

import tablespec as T  # noqa: E402
import c8 as C  # noqa: E402
import anchor_v2 as A  # noqa: E402

YEAR = 31_536_000
REF_E8 = {0: 14_000_000_000, 1: 9_000_000_000_000, 2: 300_000_000_000}     # SOL, BTC, ETH
TOL_D = 2e-7
BOUND_GUARD_E4 = 1e-6 * 1e4


def points(n, seed):
    rng = np.random.default_rng(seed)
    out = []
    base = 1_796_256_000                                   # 2026-12-01 00:00 UTC
    for _ in range(n):
        a = int(rng.integers(0, 3))
        d = int(rng.integers(0, 2))
        cls = int(rng.integers(0, 2))
        if cls == 1:
            tau = int(math.exp(rng.uniform(math.log(600), math.log(8 * 86_400))))
            monday = base + (T.MONDAY_OFFSET_S - base) % T.WEEK_S           # the first Monday 00:00 UTC from base
            end = monday + int(rng.integers(0, 52)) * T.WEEK_S
        else:
            tau = int(math.exp(rng.uniform(math.log(600), math.log(400 * 86_400))))
            end = base + int(rng.integers(0, 400 * 86_400))
            if end % T.WEEK_S == T.MONDAY_OFFSET_S:
                end += 1
        now = end - tau
        # created up to 10 d before now: Monday ends with windows on both sides of 8 d
        created = now - int(rng.integers(0, 10 * 86_400))
        price = int(REF_E8[a] * math.exp(rng.uniform(-0.2, 0.2)))
        sigma = rng.uniform(0.15, 1.6)
        var_bits = int(sigma * sigma * 2 ** 48)
        v = sigma * math.sqrt(tau / YEAR)
        k = rng.uniform(0.0, 3.2)
        x = k * v
        barrier = int(round(price * (math.exp(-x) if d == 0 else math.exp(x))))
        if barrier <= 0 or barrier == price:
            barrier = price - 1 if d == 0 else price + 1
        out.append([a, d, price, barrier, var_bits, now, end, created])
    return out


def model(p, pt):
    a, d, price, barrier, var_bits, now, end, created = pt
    tau = end - now
    s_fx = (price * (1 << 48) // 10 ** 8) / 2 ** 48         # price_to_fixed truncation
    b_fx = (barrier * (1 << 48) // 10 ** 8) / 2 ** 48
    lnr = abs(math.log(s_fx / b_fx))
    sigma_hat = math.sqrt(var_bits / 2 ** 48)
    vhat = sigma_hat * math.sqrt(tau / YEAR)
    delta = p["kMarginLpBps"] / 1e4
    k = lnr * 1e4 / vhat if vhat > 0 else float("inf")
    lo = max(lnr - delta, 0.0) * 1e4 / vhat if vhat > 0 else float("inf")
    hi = (lnr + delta) * 1e4 / vhat if vhat > 0 else float("inf")
    cls = T.rung_class(end, created)
    h0, h1 = C.bucket_range_int(max(tau, 0), p["horizonBoundsS"], p["bucketMarginBps"])

    def kb(x):
        for i, b in enumerate(p["kBoundsE4"]):
            if x <= b:
                return i
        return T.NK - 1
    # a margin end within the guard of a k bound (x 1e4 units): its bucket is ambiguous in floating
    # point; k_e4 itself is compared only when it is clear of an integer
    near = any(min(abs(x - (bd + 1)), abs(x - bd)) < 1 + BOUND_GUARD_E4 and abs(x - round(x)) < BOUND_GUARD_E4
               for x in (lo, hi) if math.isfinite(x) for bd in p["kBoundsE4"])
    k_clear = math.isfinite(k) and k < 2 ** 31 and abs(k - round(k)) >= BOUND_GUARD_E4
    b0, b1 = kb(math.floor(lo) if math.isfinite(lo) else float("inf")), kb(math.floor(hi) if math.isfinite(hi) else float("inf"))
    m = s = 0
    for h in range(h0, h1 + 1):
        for b in range(b0, b1 + 1):
            m = max(m, p["pathMultE4"][a][cls][d][h][b])
            s = max(s, p["smileE4"][a][cls][d][h][b])
    v = sigma_hat * (s / 1e4) * math.sqrt(tau / YEAR)
    dstar = C.d_close("down" if d == 0 else "up", lnr, v) if v > 0 else float((s_fx <= b_fx) if d == 0 else (s_fx >= b_fx))
    # the anchor smile at the print's own k (anchor_v2.interp_s_e4, the generator's integer port)
    nodes = p["anchorSmileE4"][a][cls][d]
    k_int = math.floor(k) if math.isfinite(k) and k < 2 ** 63 else 2 ** 64 - 1
    sa = A.interp_s_e4(nodes, max(tau, 0), k_int, p["kNodesE4"], p["hNodesS"])
    # the up refusal: v_hat * s^2 * 1e4 >= floor(k_lo); ambiguous within 1e-6 relative of its boundary
    up, up_clear = False, True
    if d == 1 and vhat > 0 and math.isfinite(lo) and lo < 2 ** 31:
        lhs = vhat * (s / 1e4) ** 2 * 1e4
        klo = math.floor(lo)
        up = lhs >= klo
        # the engine's k_lo and v_hat agree with the float ones to ~1e-12 relative: a floor or a
        # comparison closer than these guards is left to the golden vectors
        up_clear = abs(lhs - klo) > 1e-9 * max(1.0, klo) and (lo == 0.0 or abs(lo - round(lo)) >= 1e-6)
    return {"cls": cls, "k": math.floor(k) if k_clear else None, "range": (h0, h1, b0, b1), "m": m, "s": s, "dstar": dstar, "near": near,
            "s_anchor": sa, "k_clear": k_clear or not math.isfinite(k) or k >= 2 ** 31, "up": up, "up_clear": up_clear,
            "lnr": lnr, "sigma_hat": sigma_hat, "tau": tau, "s_fx": s_fx, "b_fx": b_fx}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--n", type=int, default=100_000)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--tables", default=os.path.join(REPO, "tables", "launch-v2.json"))
    a = ap.parse_args()
    p = C.read_json(a.tables)["params"]
    pts = points(a.n, a.seed)
    res = []
    for i in range(0, len(pts), 20_000):
        r = subprocess.run(["node", os.path.join(HERE, "diff_v2_engine.mjs")], input=json.dumps({"tables": p, "points": pts[i:i + 20_000]}),
                           capture_output=True, text=True, check=True)
        res += json.loads(r.stdout)
    bad, near, worst_d, worst_da, checked = [], 0, 0.0, 0.0, 0
    counts = {"to_monday": 0, "monday_end_window_over_8d": 0, "up_refused": 0, "up_refusal_ambiguous": 0, "anchor_smile_off_by_one": 0}
    for pt, e in zip(pts, res):
        mo = model(p, pt)
        if mo["near"]:
            near += 1
            continue
        checked += 1
        cls, k_e4, k_lo, k_hi, h0, h1, b0, b1, m, s, dstar_bits, s_anchor, dstar_anchor_bits, up = e
        got_d = int(dstar_bits) / 2 ** 48
        dd = abs(got_d - mo["dstar"])
        worst_d = max(worst_d, dd)
        # the anchor D* from the engine's own anchor smile (the model checks that smile separately)
        va = mo["sigma_hat"] * (s_anchor / 1e4) * math.sqrt(max(mo["tau"], 0) / YEAR)
        da_model = (C.d_close("down" if pt[1] == 0 else "up", mo["lnr"], va) if va > 0
                    else float((mo["s_fx"] <= mo["b_fx"]) if pt[1] == 0 else (mo["s_fx"] >= mo["b_fx"])))
        dda = abs(int(dstar_anchor_bits) / 2 ** 48 - da_model)
        worst_da = max(worst_da, dda)
        sa_ok = s_anchor == mo["s_anchor"] or (not mo["k_clear"] and abs(s_anchor - mo["s_anchor"]) <= 1)
        if s_anchor != mo["s_anchor"] and sa_ok:
            counts["anchor_smile_off_by_one"] += 1
        up_ok = (not mo["up_clear"]) or bool(up) == mo["up"]
        counts["up_refused"] += int(bool(up))
        counts["up_refusal_ambiguous"] += int(not mo["up_clear"])
        counts["to_monday"] += int(cls == 1)
        counts["monday_end_window_over_8d"] += int(pt[6] % T.WEEK_S == T.MONDAY_OFFSET_S and pt[6] - pt[7] > T.CLASS_WINDOW_MAX_S)
        same = (cls == mo["cls"] and (h0, h1, b0, b1) == mo["range"] and m == mo["m"] and s == mo["s"]
                and (mo["k"] is None or int(k_e4) == mo["k"]) and dd <= TOL_D and sa_ok and dda <= TOL_D and up_ok)
        if not same:
            bad.append({"point": pt, "engine": e, "model": {k: v for k, v in mo.items() if k in ("cls", "k", "range", "m", "s", "dstar", "s_anchor", "up")},
                        "dstar_anchor_model": da_model})
    report = {"points": len(pts), "checked": checked, "excluded_near_a_bound": near, "mismatches": len(bad), "max_abs_dstar_diff": worst_d,
              "max_abs_dstar_anchor_diff": worst_da, "counts": counts,
              "first_mismatches": bad[:5], "tables": os.path.relpath(a.tables, REPO), "seed": a.seed}
    print(json.dumps(report, indent=1, default=str))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
