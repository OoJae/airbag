#!/usr/bin/env python3
"""Randomised differential test of the format-v2 gate (docs/TABLES.md V2.17, V2.19 S1 and C5): the
on-chain path (the SDK's gateEntry + the WASM engine, bit-exact with buy_claim) against an independent
float model (c8.py's generator-side lookup: k from |ln(B/S)| / (sigma_hat sqrt(tau/yr)), the class with
its 8 d window, bucket_range on the horizon, the +-k_margin bracket on k, the largest m and s; the S1
to-Monday alternative and the premium's M and loading floor (V2.20; c8.premium_alt_class / c8.premium_entry); the
driftless-GBM D*; anchor_v2.py's anchor smile at k_e4 and the anchor D*; the up-smile refusal
v_hat s^2 >= k_lo at the larger s; the sales band on every entry considered).

    python3 -I research/calibration/diff_v2.py [--n 100000] [--seed 1] [--tables tables/launch-v2.json]

The table's k_margin_lp_bps and bucket_margin_bps are read from --tables at run time.  On top of the
--n random points, --n/10 S1 points exercise V2.19 S1: rungs ending Monday 00:00 created more than
8 d before their end (frozen class OTHER), with tau around 8 d and on both sides of W' = 8 d + the
horizon margin (and at W' - 1, W', W' + 1).

For every point it requires the same class, horizon and k bucket ranges, keys, frozen entry, S1
alternative entry, the classes that set the premium's M and floor, (M, s), the floor bits exactly
(c8.premium_floor_bits on the engine's own D* bits), |D*_engine - D*_model| <= 2e-7 for the premium D*, both
entries' D* and the anchor D* (the LUT and the I80F48 inputs; the model uses the engine's own rounded
inputs), the same anchor smile, the same up refusal and the same sales-band verdict. Nothing is skipped:
  - a key whose float value lies within 0.01 (x 1e4 units, + 1e-12 relative; the old exclusion guard) of
    an integer is recomputed exactly
    (c8.exact_keys: 60-digit ln of the program's I80F48 inputs, its I32F96 v_hat) and compared exactly;
    one within 1e-9 of an integer even then is counted `keys_ambiguous` (expected 0);
  - an up refusal within 1e-9 relative of its boundary (or with k_lo near an integer) is decided by
    c8.exact_up_refused (the program's I32F96 comparison, emulated in integers);
  - a floor-loading comparison the float model cannot resolve (c8.premium_entry `near_tie`: relative gap
    of m D* below 1e-9, or within the LUT error) is decided exactly on the engine's D* bits
    (m_bits(m_a) x bits_a > m_bits(m_f) x bits_f, each bits already checked against the model);
  - a sales-band verdict with a D* within 2e-7 of a band edge is decided exactly on the engine's bits.
Each count is reported. Exit 1 on any mismatch. Needs node and clients/ts/dist (pnpm --filter @airbag/sdk build).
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
DAY = 86_400
REF_E8 = {0: 14_000_000_000, 1: 9_000_000_000_000, 2: 300_000_000_000}     # SOL, BTC, ETH
TOL_D = 2e-7
# C5: a float key within this (x 1e4 units, + 1e-12 relative) of an integer is recomputed exactly (the old
# exclusion guard, 1e-6 in k; the float model's measured error is far below it: "max_float_key_error_e4")
KEY_GUARD_E4 = 1e-2
BAND_BPS = (100, 3_500)                                                     # PolicyParams::DEFAULT (T.SALES_BAND)
U64MAX = 2 ** 64 - 1
TWO48 = 2 ** 48
BASE = 1_796_256_000                                                        # 2026-12-01 00:00 UTC
MONDAY0 = BASE + (T.MONDAY_OFFSET_S - BASE) % T.WEEK_S                      # the first Monday 00:00 UTC from BASE


def w_prime(p):
    """V2.19 S1: W' = 8 d + the horizon axis's margin of 8 d (ceil)."""
    return T.CLASS_WINDOW_MAX_S + -(-T.CLASS_WINDOW_MAX_S * p["bucketMarginBps"] // 10_000)


def barrier_of(rng, price, d, sigma, tau, k):
    v = sigma * math.sqrt(tau / YEAR)
    x = k * v
    barrier = int(round(price * (math.exp(-x) if d == 0 else math.exp(x))))
    if barrier <= 0 or barrier == price:
        barrier = price - 1 if d == 0 else price + 1
    return barrier


def points(n, seed):
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(n):
        a = int(rng.integers(0, 3))
        d = int(rng.integers(0, 2))
        cls = int(rng.integers(0, 2))
        if cls == 1:
            tau = int(math.exp(rng.uniform(math.log(600), math.log(8 * 86_400))))
            end = MONDAY0 + int(rng.integers(0, 52)) * T.WEEK_S
        else:
            tau = int(math.exp(rng.uniform(math.log(600), math.log(400 * 86_400))))
            end = BASE + int(rng.integers(0, 400 * 86_400))
            if end % T.WEEK_S == T.MONDAY_OFFSET_S:
                end += 1
        now = end - tau
        # created up to 10 d before now: Monday ends with windows on both sides of 8 d
        created = now - int(rng.integers(0, 10 * 86_400))
        price = int(REF_E8[a] * math.exp(rng.uniform(-0.2, 0.2)))
        sigma = rng.uniform(0.15, 1.6)
        var_bits = int(sigma * sigma * 2 ** 48)
        k = rng.uniform(0.0, 3.2)
        out.append([a, d, price, barrier_of(rng, price, d, sigma, tau, k), var_bits, now, end, created])
    return out


def s1_points(n, seed, wp):
    """V2.19 S1: Monday-00:00 ends created more than 8 d before the end (frozen OTHER), tau around 8 d and W'."""
    rng = np.random.default_rng(seed + 1_000_003)
    fixed = [wp - 1, wp, wp + 1, T.CLASS_WINDOW_MAX_S - 1, T.CLASS_WINDOW_MAX_S, T.CLASS_WINDOW_MAX_S + 1]
    out = []
    for i in range(n):
        a = int(rng.integers(0, 3))
        d = int(rng.integers(0, 2))
        r = rng.uniform()
        if r < 0.5:
            tau = int(rng.integers(wp - 2 * DAY, wp + DAY))
        elif r < 0.8:
            tau = int(math.exp(rng.uniform(math.log(600), math.log(wp))))
        else:
            tau = fixed[i % len(fixed)]
        end = MONDAY0 + int(rng.integers(0, 52)) * T.WEEK_S
        now = end - tau
        created = min(now, end - T.CLASS_WINDOW_MAX_S - 1 - int(rng.integers(0, 60 * DAY)))
        price = int(REF_E8[a] * math.exp(rng.uniform(-0.2, 0.2)))
        sigma = rng.uniform(0.15, 1.6)
        out.append([a, d, price, barrier_of(rng, price, d, sigma, tau, rng.uniform(0.0, 3.2)), int(sigma * sigma * 2 ** 48), now, end, created])
    return out


def lookup(p, a, cls, d, h0, h1, b0, b1):
    m = s = 0
    for h in range(h0, h1 + 1):
        for b in range(b0, b1 + 1):
            m = max(m, p["pathMultE4"][a][cls][d][h][b])
            s = max(s, p["smileE4"][a][cls][d][h][b])
    return m, s


def model(p, pt, stats):
    """The float model of one point; keys near an integer are resolved exactly (C5)."""
    a, d, price, barrier, var_bits, now, end, created = pt
    tau = end - now
    s_fx = (price * (1 << 48) // 10 ** 8) / 2 ** 48         # price_to_fixed truncation
    b_fx = (barrier * (1 << 48) // 10 ** 8) / 2 ** 48
    lnr = abs(math.log(s_fx / b_fx))
    sigma_hat = math.sqrt(var_bits / 2 ** 48)
    vhat = sigma_hat * math.sqrt(tau / YEAR)
    delta = p["kMarginLpBps"] / 1e4
    fk = {"k": lnr * 1e4 / vhat, "lo": max(lnr - delta, 0.0) * 1e4 / vhat, "hi": (lnr + delta) * 1e4 / vhat} if vhat > 0 else None
    keys, exact, amb = {}, None, []
    for name in ("k", "lo", "hi"):
        if fk is None:
            keys[name] = U64MAX
            continue
        x = fk[name]
        g = KEY_GUARD_E4 + 1e-12 * x
        if x >= 2 ** 31 + g:
            keys[name] = U64MAX
        elif x < 2 ** 31 - g and (x == 0.0 or abs(x - round(x)) >= g):
            keys[name] = math.floor(x)
        else:
            if exact is None:
                exact = C.exact_keys(price, -8, barrier, var_bits, tau, p["kMarginLpBps"])
            keys[name] = exact[0][name]
            if name in exact[1]:
                amb.append(name)
    if exact is not None:
        stats["points_keys_verified_exactly"] += 1
    elif stats["_i"] % 25 == 0 and fk is not None:          # the float model's real key error, on a sample
        exact = C.exact_keys(price, -8, barrier, var_bits, tau, p["kMarginLpBps"])
    if exact is not None and fk is not None:
        for name, q in exact[2].items():
            if q < 2 ** 31:
                stats["max_float_key_error_e4"] = max(stats["max_float_key_error_e4"], abs(fk[name] - q))
                stats["max_float_key_rel_error"] = max(stats["max_float_key_rel_error"], abs(fk[name] - q) / max(q, 1.0))
    cls = T.rung_class(end, created)
    h0, h1 = C.bucket_range_int(max(tau, 0), p["horizonBoundsS"], p["bucketMarginBps"])
    b0, b1 = C.bucket_index_int(keys["lo"], p["kBoundsE4"]), C.bucket_index_int(keys["hi"], p["kBoundsE4"])
    frozen = lookup(p, a, cls, d, h0, h1, b0, b1)
    alt_cls = C.premium_alt_class(cls, end, tau, p["bucketMarginBps"])
    alt = lookup(p, a, alt_cls, d, h0, h1, b0, b1) if alt_cls is not None else None
    at_or_beyond = (s_fx <= b_fx) if d == 0 else (s_fx >= b_fx)
    band = (BAND_BPS[0] / 1e4, BAND_BPS[1] / 1e4)
    pe = C.premium_entry("down" if d == 0 else "up", lnr, vhat, keys["lo"], frozen, alt, at_or_beyond, band)
    # the up refusal: float, unless within 1e-9 relative of its boundary (then exact, I32F96 emulated)
    up_exact = False
    if d == 1 and vhat > 0 and keys["lo"] < 2 ** 31:
        lhs = vhat * (pe["s_ref"] / 1e4) ** 2 * 1e4
        if abs(lhs - keys["lo"]) <= 1e-9 * max(1.0, keys["lo"]):
            pe["refused"] = C.exact_up_refused(var_bits, tau, pe["s_ref"], keys["lo"])
            up_exact = True
    # the anchor smile (the generator's integer port) at the frozen class
    sa = A.interp_s_e4(p["anchorSmileE4"][a][cls][d], max(tau, 0), keys["k"], p["kNodesE4"], p["hNodesS"])
    return {"cls": cls, "keys": keys, "amb": amb, "range": (h0, h1, b0, b1), "frozen": frozen, "alt": alt, "pe": pe,
            "s_anchor": sa, "up_exact": up_exact, "lnr": lnr, "vhat": vhat, "at_or_beyond": at_or_beyond, "band": band}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--n", type=int, default=100_000)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--tables", default=os.path.join(REPO, "tables", "launch-v2.json"))
    a = ap.parse_args()
    p = C.read_json(a.tables)["params"]
    wp = w_prime(p)
    pts = points(a.n, a.seed)
    n_random = len(pts)
    pts += s1_points(a.n // 10, a.seed, wp)
    res = []
    for i in range(0, len(pts), 20_000):
        r = subprocess.run(["node", os.path.join(HERE, "diff_v2_engine.mjs")],
                           input=json.dumps({"tables": p, "band": list(BAND_BPS), "points": pts[i:i + 20_000]}),
                           capture_output=True, text=True, check=True)
        res += json.loads(r.stdout)
    bad, worst = [], {"dstar": 0.0, "dstar_lo_hi": 0.0, "dstar_alt": 0.0, "dstar_anchor": 0.0}
    stats = {"_i": 0, "points_keys_verified_exactly": 0, "keys_ambiguous": 0, "max_float_key_error_e4": 0.0, "max_float_key_rel_error": 0.0}
    counts = {"to_monday": 0, "monday_end_window_over_8d": 0, "s1_points": len(pts) - n_random, "s1_alt_considered": 0,
              "s1_alt_considered_tau_over_8d": 0, "s1_alt_not_considered_tau_over_w_prime": 0, "s1_alt_m": 0, "s1_alt_floor": 0,
              "s1_mixed_m_and_floor": 0,
              "s1_near_ties_verified_exactly": 0, "s1_band_fails_only_on_the_other_entry": 0, "s1_refusal_only_from_the_alt_s": 0,
              "up_refused": 0, "up_refusal_verified_exactly": 0, "band_verified_exactly": 0}
    for idx, (pt, e) in enumerate(zip(pts, res)):
        stats["_i"] = idx
        mo = model(p, pt, stats)
        (cls, (pm_cls, pf_cls), k_e4, k_lo, k_hi, h0, h1, b0, b1, m_f, s_f, m_a, s_a, m, s, dstar_bits, dlo_bits, dhi_bits, dalt_bits,
         band_ok, s_anchor, dstar_anchor_bits, up) = e
        pe = mo["pe"]
        tau = pt[6] - pt[5]
        is_monday = pt[6] % T.WEEK_S == T.MONDAY_OFFSET_S
        stats["keys_ambiguous"] += len(mo["amb"])
        got_keys = {"k": int(k_e4), "lo": int(k_lo), "hi": int(k_hi)}
        keys_ok = all(got_keys[nm] == mo["keys"][nm] for nm in ("k", "lo", "hi") if nm not in mo["amb"])
        # the D*s: the engine's bits against the float model
        dalt = int(dalt_bits) if dalt_bits != "" else None
        dlo, dhi = int(dlo_bits), int(dhi_bits)
        dfz = dlo if dalt is None else (dhi if dalt == dlo else dlo)    # the frozen entry's D* (the other end of the range)
        diffs = {"dstar": abs(int(dstar_bits) / TWO48 - pe["dstar"]),
                 "dstar_lo_hi": max(abs(dlo / TWO48 - pe["dstar_lo"]), abs(dhi / TWO48 - pe["dstar_hi"])),
                 "dstar_alt": abs(dalt / TWO48 - pe["dstar_alt"]) if (dalt is not None and pe["dstar_alt"] is not None) else 0.0}
        va = mo["vhat"] * s_anchor / 1e4
        da_model = C.d_close("down" if pt[1] == 0 else "up", mo["lnr"], va) if va > 0 else float(mo["at_or_beyond"])
        diffs["dstar_anchor"] = abs(int(dstar_anchor_bits) / TWO48 - da_model)
        for k_, v_ in diffs.items():
            worst[k_] = max(worst[k_], v_)
        # V2.20: M (exact integers) and the class with the larger floor; a near tie is decided exactly on the engine's bits
        alt_floor = pe["alt_floor"]
        if mo["alt"] is not None and pe["near_tie"] and dalt is not None:
            alt_floor = C.m_bits(mo["alt"][0]) * dalt > C.m_bits(mo["frozen"][0]) * dfz
            counts["s1_near_ties_verified_exactly"] += 1
        want_pcls = (1 if pe["alt_m"] else mo["cls"], 1 if alt_floor else mo["cls"])
        want_ms = (pe["m"], mo["alt"][1] if alt_floor else mo["frozen"][1])
        # the floor bits, exactly, from the engine's own D* bits of each entry (each checked against the model)
        want_floor = C.premium_floor_bits(mo["frozen"][0], dfz, *((mo["alt"][0], dalt) if (mo["alt"] is not None and dalt is not None) else ()))
        # the band: exact on the engine's bits when a D* is within TOL_D of an edge
        band_model = pe["in_band"]
        ds_model = [pe["dstar_frozen"]] + ([pe["dstar_alt"]] if pe["dstar_alt"] is not None else [])
        if any(abs(x - edge) <= TOL_D for x in ds_model for edge in mo["band"]):
            band_model = all(BAND_BPS[0] * TWO48 <= x * 10_000 <= BAND_BPS[1] * TWO48 for x in ([dfz] + ([dalt] if dalt is not None else [])))
            counts["band_verified_exactly"] += 1
        same = {
            "cls": cls == mo["cls"],
            "keys": keys_ok,
            "range": (h0, h1, b0, b1) == mo["range"],
            "frozen": (m_f, s_f) == mo["frozen"],
            "alt": (m_a, s_a) == (mo["alt"] if mo["alt"] is not None else (-1, -1)) and (dalt is None) == (mo["alt"] is None),
            "premium_cls": (pm_cls, pf_cls) == want_pcls,
            "premium_ms": (m, s) == tuple(want_ms),
            "premium_floor_exact": (m, int(dstar_bits)) == want_floor,
            "dstar": all(v_ <= TOL_D for v_ in diffs.values()),
            "s_anchor": s_anchor == mo["s_anchor"],
            "up_refused": bool(up) == bool(pe["refused"]),
            "band": bool(band_ok) == bool(band_model),
        }
        counts["to_monday"] += int(cls == 1)
        counts["monday_end_window_over_8d"] += int(is_monday and pt[6] - pt[7] > T.CLASS_WINDOW_MAX_S)
        counts["s1_alt_considered"] += int(mo["alt"] is not None)
        counts["s1_alt_considered_tau_over_8d"] += int(mo["alt"] is not None and tau > T.CLASS_WINDOW_MAX_S)
        counts["s1_alt_not_considered_tau_over_w_prime"] += int(is_monday and mo["cls"] == 0 and tau > wp)
        counts["s1_alt_m"] += int(pm_cls == 1 and cls == 0)
        counts["s1_alt_floor"] += int(pf_cls == 1 and cls == 0)
        counts["s1_mixed_m_and_floor"] += int(cls == 0 and pm_cls != pf_cls)
        if mo["alt"] is not None:
            chosen_d = int(dstar_bits)
            chosen_in = BAND_BPS[0] * TWO48 <= chosen_d * 10_000 <= BAND_BPS[1] * TWO48
            counts["s1_band_fails_only_on_the_other_entry"] += int(chosen_in and not band_ok)
            if pt[1] == 1 and up and mo["frozen"][1] < mo["alt"][1]:
                counts["s1_refusal_only_from_the_alt_s"] += int(not C.exact_up_refused(pt[4], tau, mo["frozen"][1], int(k_lo)))
        counts["up_refused"] += int(bool(up))
        counts["up_refusal_verified_exactly"] += int(mo["up_exact"])
        if not all(same.values()):
            bad.append({"point": pt, "failed": [k_ for k_, v_ in same.items() if not v_], "engine": e,
                        "model": {"cls": mo["cls"], "keys": mo["keys"], "range": mo["range"], "frozen": mo["frozen"], "alt": mo["alt"],
                                  "s_anchor": mo["s_anchor"], "premium": {k_: v_ for k_, v_ in pe.items()}}, "dstar_diffs": diffs})
    stats.pop("_i")
    report = {"points": len(pts), "random_points": n_random, "checked": len(pts), "skipped": 0, "mismatches": len(bad),
              "k_margin_lp_bps": p["kMarginLpBps"], "bucket_margin_bps": p["bucketMarginBps"], "w_prime_s": wp,
              "max_abs_dstar_diff": worst, "c5": stats, "counts": counts,
              "first_mismatches": bad[:5], "tables": os.path.relpath(a.tables, REPO), "seed": a.seed}
    print(json.dumps(report, indent=1, default=str))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
