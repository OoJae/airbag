#!/usr/bin/env python3
"""Golden vectors for format v2 (docs/TABLES.md "Format v2"): inputs -> class, k, table index,
entry and D*, which the Rust program, the WASM engine and the TS SDK must all reproduce bit-exactly.

    python3 -I golden_v2.py            # writes tables/launch-v2.golden.json (needs node + clients/ts/dist built)
    python3 -I golden_v2.py --check    # recompute and compare, and check D*, sigma_eff and the anchor z
                                       # against an independent 60-digit reference (docs/TABLES.md V2.19 C3)

The spec quantities (class, tau, k_e4 / k_lo_e4 / k_hi_e4, the bucket ranges, the entry, the anchor smile, the up-rung refusal) are
computed here in exact arithmetic (60-digit decimal) from the I80F48 inputs the program sees;
every case is chosen so that k x 1e4 (and its margin ends) lies at least 1e-6 from an integer,
far beyond any fixed-point error (< 1e-9), so `floor` is unambiguous.  var_bits and D* (bits,
bps, anchor z) come from the CURRENT quote engine (clients/ts/dist, the WASM build): D* is
computed exactly as today in format v2, so a correct implementation reproduces these bits.

Because those bits come from the engine itself, every run also re-derives sigma_eff, D* (premium,
anchor and the V2.19 alternative) and the anchor z of every vector independently, in 60-digit
Decimal arithmetic from the program's I80F48 inputs (Phi by its everywhere-convergent series,
Phi^-1 by Newton on it), and asserts the documented bounds (crates/airbag_math README): sigma_eff
within 4 ulp (2^-48), each LUT D* within 2e-11 of Phi while |d| < 6 (Phi(-6) = 9.9e-10 beyond,
where the LUT clamps), the anchor z within 1e-12 of Phi^-1 of the clamped anchor D*.  A D*
regression in the engine therefore fails here instead of being re-recorded.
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
# V2.19 S1: Monday-00:00 rungs of class OTHER (created more than 8 d before their end) in their last
# 8 d (+ the horizon margin): the premium also prices the to-Monday entry and takes the dearer.
EXTRA += [
    ("BTC up ending Monday 2026-12-28 00:00, created 30 d before, 20 h left, k 1.85: class other, the to-Monday entry is dearer (S1)", "BTC", "up",
     9_000_000_000_000, 4_200, "2026-12-27T04:00:00Z", "2026-12-28T00:00:00Z", 1.85, 1_000_000, "2026-11-28T00:00:00Z"),
    ("SOL down ending Monday 2026-12-28 00:00, created 30 d before, 8.5 d left (inside the 8.8 d margin), k 0.9: class other, S1 considers both", "SOL", "down",
     14_000_000_000, 7_400, "2026-12-19T12:00:00Z", "2026-12-28T00:00:00Z", 0.9, 1_000_000, "2026-11-28T00:00:00Z"),
]
# V2.20 (F1 of the phase-3b review): one entry has the larger m, the other the larger floor m x D*; the
# premium takes M = the larger m and the floor ceil(max m x D* / M), the dearer of the two entries' premiums.
EXTRA += [
    ("SOL up ending Monday 2026-12-28 00:00, created 30 d before, 84 h left, k 1.95: the to-Monday floor with the OTHER m (V2.20)", "SOL", "up",
     14_000_000_000, 7_400, "2026-12-24T12:00:00Z", "2026-12-28T00:00:00Z", 1.95, 1_000_000, "2026-11-28T00:00:00Z"),
    ("BTC up ending Monday 2026-12-28 00:00, created 30 d before, 48 h left, k 1.45: the OTHER floor with the to-Monday m (V2.20)", "BTC", "up",
     9_000_000_000_000, 4_200, "2026-12-26T00:00:00Z", "2026-12-28T00:00:00Z", 1.45, 1_000_000, "2026-11-28T00:00:00Z"),
]
# created_at of the CASES (default: now): the 2 h-left to-Monday rung was created at the weekend open
CREATED = {CASES[7][0]: "2026-11-27T20:00:00Z"}
UP_SAFETY = 2


def m_bits(m_e4):
    """airbag_guard pricing::path_mult_bits: the I80F48 bits of m_e4 / 1e4 as premium_params builds it (truncated)."""
    return (m_e4 << 48) // 10_000


def premium_alt_class(cls, end_ts, tau, bucket_margin_bps):
    """docs/TABLES.md V2.19 S1 (programs/airbag_rungs logic::premium_alt_class)."""
    w = T.CLASS_WINDOW_MAX_S + -(-(T.CLASS_WINDOW_MAX_S * bucket_margin_bps) // 10_000)
    return T.CLASS_TO_MONDAY if cls == T.CLASS_OTHER and end_ts % T.WEEK_S == T.MONDAY_OFFSET_S and tau <= w else None


# ------------------------------------------------------------- the independent reference (C3)
def phi_dec(x):
    """Phi(x) in Decimal: 1/2 + phi(x) (x + x^3/3 + x^5/15 + ...), every term of one sign, converging for all x;
    the lower tail by 1 - Phi(-x) (60 digits leave > 40 significant digits at |x| <= 8)."""
    x = D(x)
    if x < 0:
        return 1 - phi_dec(-x)
    if x > 40:
        return D(1)
    pdf = (-(x * x) / 2).exp() / (2 * PI).sqrt()
    term, total, n = x, x, 1
    while term > D("1e-70"):
        term = term * x * x / (2 * n + 1)
        total += term
        n += 1
    return D("0.5") + pdf * total


def phi_inv_dec(p):
    import statistics
    z = D(repr(statistics.NormalDist().inv_cdf(float(p))))
    for _ in range(8):
        pdf = (-(z * z) / 2).exp() / (2 * PI).sqrt()
        z -= (phi_dec(z) - p) / pdf
    return z


PI = D("3.14159265358979323846264338327950288419716939937510582097494459")
ULP = D(1) / TWO48
ANCHOR_CLAMP = (D(1) / 10_000, D(9_999) / 10_000)


def ref_dstar(direction, price_e8, barrier_e8, var_bits, s_e4, tau):
    """sigma_eff = sqrt(var) s and D* = Phi(-x/v +- v/2) (down: +, up: -), x = |ln(S/B)| and v = sigma_eff sqrt(tau/year),
    from the program's I80F48 spot, barrier and variance; returns (sigma_eff, D*, |d|)."""
    s_fx, b_fx = fx_from_e8(price_e8), fx_from_e8(barrier_e8)
    x = abs((s_fx / b_fx).ln())
    sig = (D(var_bits) / TWO48).sqrt() * D(s_e4) / 10_000
    v = sig * (D(tau) / YEAR).sqrt()
    d = -x / v + (v / 2 if direction == 0 else -v / 2)
    return sig, phi_dec(d), abs(d)


def reference_check(rows):
    """Assert the documented error bounds on every vector; returns the worst errors seen."""
    worst = {"sigma_eff_ulp": D(0), "dstar": D(0), "dstar_clamped": D(0), "anchor_z": D(0)}
    bad = []
    for r in rows:
        i, e = r["inputs"], r["expected"]
        smiles = [("dstar_bits", "sigma_eff_bits", e["s_e4"]), ("dstar_anchor_bits", "sigma_anchor_bits", e["s_anchor_e4"])]
        if e.get("alt_s_e4") is not None:
            smiles.append(("dstar_alt_bits", None, e["alt_s_e4"]))
        for dk, sk, s_e4 in smiles:
            sig, dref, dabs = ref_dstar(i["direction"], int(i["price"]), int(i["barrier_e8"]), int(i["var_bits"]), s_e4, e["tau_s"])
            if sk:
                err_ulp = abs(D(int(e[sk])) / TWO48 - sig) / ULP
                worst["sigma_eff_ulp"] = max(worst["sigma_eff_ulp"], err_ulp)
                if err_ulp > 4:
                    bad.append("%s: %s off by %s ulp" % (r["name"], sk, err_ulp))
            err = abs(D(int(e[dk])) / TWO48 - dref)
            bound, key = (D("2e-11"), "dstar") if dabs < 6 else (D("9.9e-10") + D("2e-11"), "dstar_clamped")
            worst[key] = max(worst[key], err)
            if err > bound:
                bad.append("%s: %s off by %.3e (bound %.1e, |d| %.2f)" % (r["name"], dk, err, bound, dabs))
        da = min(max(D(int(e["dstar_anchor_bits"])) / TWO48, ANCHOR_CLAMP[0]), ANCHOR_CLAMP[1])
        zerr = abs(D(int(e["anchor_z_bits"])) / TWO48 - phi_inv_dec(da))
        worst["anchor_z"] = max(worst["anchor_z"], zerr)
        if zerr > D("1e-12"):
            bad.append("%s: anchor_z off by %.3e" % (r["name"], zerr))
    if bad:
        raise SystemExit("golden vectors fail the independent reference:\n  " + "\n  ".join(bad))
    return {k: "%.3e" % v for k, v in worst.items()}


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
        alt_cls = premium_alt_class(cls, end, tau, p["bucketMarginBps"])
        alt = G.table_entry(p, ai, alt_cls, di, tau, ks["lo"], ks["hi"])[2:] if alt_cls is not None else None
        # V2.15: refuse an up rung when v_hat s_max^2 x F >= 2 k_lo (F = 2), exact arithmetic on the inputs;
        # V2.19 S1: s_max is the larger smile of the entries the premium considers
        vhat = (D(var_bits) / TWO48).sqrt() * (D(tau) / YEAR).sqrt()
        smax = D(max(s_e4, alt[1]) if alt else s_e4) / 10_000
        refused = d == "up" and vhat * smax * smax * UP_SAFETY >= 2 * D(ks["lo"]) / 10_000
        rows.append({"name": name,
                     "inputs": {"asset": ai, "direction": di, "price": str(price), "exponent": -8, "barrier_e8": str(barrier),
                                "var_bits": str(var_bits), "sigma_bps": sbps, "now": now, "end_ts": end, "created_at": created_at},
                     "expected": {"class": cls, "tau_s": tau, "k_e4": ks["k"], "k_lo_e4": ks["lo"], "k_hi_e4": ks["hi"],
                                  "horizon_range": list(hr), "k_range": list(kr), "m_e4": m_e4, "s_e4": s_e4, "s_anchor_e4": sa,
                                  "premium_alt_class": alt_cls, "alt_m_e4": alt[0] if alt else None, "alt_s_e4": alt[1] if alt else None,
                                  "up_smile_refused": bool(refused)},
                     "exact": {"k_x1e4": "%.12f" % exact["k"], "min_distance_to_integer": "%.3e" % close}})
    req = []
    for r in rows:
        alt_s = r["expected"]["alt_s_e4"]
        for s in (r["expected"]["s_e4"], r["expected"]["s_anchor_e4"], alt_s if alt_s is not None else r["expected"]["s_e4"]):
            req.append({"direction": r["inputs"]["direction"], "price": r["inputs"]["price"], "exponent": -8, "barrierE8": r["inputs"]["barrier_e8"],
                        "varBits": r["inputs"]["var_bits"], "smileE4": s, "tau": r["expected"]["tau_s"]})
    dst = engine({"op": "dstar", "cases": req})

    def in_band(bits):   # pricing::check_sales_band, exact: D* x 1e4 against [100, 3,500] x 2^48
        return 100 * (1 << 48) <= int(bits) * 10_000 <= 3_500 * (1 << 48)

    for i, r in enumerate(rows):
        g, ga, gx = dst[3 * i], dst[3 * i + 1], dst[3 * i + 2]
        e = r["expected"]
        has_alt = e["alt_s_e4"] is not None
        # V2.20 (amends V2.19 S1): M = the larger m, F = the larger floor loading m x D*, both exact in the
        # premium's fixed point (D* bits x the I80F48 bits of m_e4 / 1e4, truncated), floor = ceil(F / M) <= 1
        f_f = int(g["dstarBits"]) * m_bits(e["m_e4"])
        if has_alt:
            f_a = int(gx["dstarBits"]) * m_bits(e["alt_m_e4"])
            alt_m, alt_floor = e["alt_m_e4"] > e["m_e4"], f_a > f_f
            m_prem = max(e["m_e4"], e["alt_m_e4"])
            d_prem = min(-(-max(f_f, f_a) // m_bits(m_prem)), 1 << 48)
        else:
            alt_m = alt_floor = False
            m_prem, d_prem = e["m_e4"], int(g["dstarBits"])
        e.update({"sigma_eff_bits": g["sigmaEffBits"], "dstar_bits": g["dstarBits"], "dstar_bps": int(g["dstarBps"]),
                  "sigma_anchor_bits": ga["sigmaEffBits"], "dstar_anchor_bits": ga["dstarBits"], "dstar_anchor_bps": int(ga["dstarBps"]),
                  "anchor_z_bits": ga["anchorZBits"],
                  "dstar_alt_bits": gx["dstarBits"] if has_alt else None,
                  "premium_m_class": e["premium_alt_class"] if alt_m else e["class"],
                  "premium_floor_class": e["premium_alt_class"] if alt_floor else e["class"],
                  "premium_m_e4": m_prem, "premium_s_e4": e["alt_s_e4"] if alt_floor else e["s_e4"],
                  "premium_dstar_bits": str(d_prem), "premium_dstar_bps": (d_prem * 10_000) >> 48,
                  "sellable": in_band(g["dstarBits"]) and (not has_alt or in_band(gx["dstarBits"])) and not e["up_smile_refused"]})
    ref = reference_check(rows)
    return {"$comment": "Format-v2 golden vectors (docs/TABLES.md \"Format v2\", revision V2.12-V2.16, V2.19). Inputs are what buy_claim / seed_rung / reanchor see: the rung (asset, direction, barrier_e8, end_ts, created_at), the clock, the cited print (price, exponent) and VolState.var_bits. Expected: the class (Monday 00:00 and a window <= 8 d), tau, k_e4 = floor(|ln(B/S)| x 1e4 / v_hat) and the +-k_margin_lp_bps ends, the horizon and k bucket ranges, the premium entry (largest m, largest s over both ranges), the anchor smile interpolated in (tau, k_e4), D* at the premium smile (dstar_*: floor and sales band) and at the anchor smile (dstar_anchor_*), the anchor z from the anchor D*, and the up-rung refusal; V2.19 S1: for a Monday-00:00 rung of class other in its last 8 d (+ margin), premium_alt_class (1), the to-Monday entry (alt_m_e4, alt_s_e4) and its D* (dstar_alt_bits), the refusal at the larger s and the band on both D*; V2.20: the premium's M (premium_m_e4, the larger m; premium_m_class the class it came from), its loading floor premium_dstar_bits = ceil(max(m_f D*_f, m_a D*_a) / M) in the premium's fixed point (premium_floor_class: the class with the larger m x D*, premium_s_e4 its smile); *_bits are I80F48 bits. Regenerate with research/calibration/golden_v2.py.",
            "reference": {"method": "60-digit Decimal from the I80F48 inputs (golden_v2.reference_check)", "bounds": {"sigma_eff_ulp": 4, "dstar": "2e-11 (|d| < 6)", "dstar_clamped": "9.9e-10 + 2e-11", "anchor_z": "1e-12"}, "worst": ref},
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
