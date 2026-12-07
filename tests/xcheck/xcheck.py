#!/usr/bin/env python3
"""docs/TABLES.md V2.19 C4: the format-v2 lookups cross-checked three ways.

    python3 -I tests/xcheck/xcheck.py [--n 100000] [--seed 7] [--tables tables/launch-v2.json] [--no-build]

1. Generates cases (random, plus edges: Monday ends on both sides of the 8 d class window and of the
   S1 window W' = 8 d + the horizon margin, the horizon and k bucket boundaries, the k sentinel,
   saturated keys, sigma_hat = 0, spot = barrier, the up-smile regime, other price exponents).
2. Runs them through the on-chain Rust (tests/xcheck/src/main.rs: airbag_rungs::logic and
   airbag_guard::pricing, TablesParams decoded from the table's Borsh bytes, which this script builds
   with to_tables.borsh_tables) and through the dist SDK (tests/xcheck/xcheck_sdk.mjs: gateEntry and
   friends, the same Borsh bytes through the SDK's codec), in parallel.
3. Requires Rust == SDK bit for bit on every output (class, tau, the three keys, the horizon and k
   ranges, the frozen entry, the S1 alternative class and entry, the chosen entry, the up refusal, the
   premium D* and bps, the D* range, the sales band on both entries, the anchor smile, the anchor D* and
   z; seed_rung's own refusal path must agree with buy_claim's), and Rust == the Python model where the model is exact: tablespec.rung_class,
   to_tables.table_entry and c8.bucket_range_int / bucket_index_int on the program's keys,
   c8.premium_alt_class, the S1 choice m_a D*_a > m_f D*_f on the program's D* bits, the sales band
   on the bits, to_bps, anchor_v2.interp_s_e4, sigma_hat (floor sqrt), the up refusal
   (c8.exact_up_refused, I32F96 emulated), and the keys (c8.exact_keys: 60-digit ln on the I80F48
   inputs; a key within 1e-9 of an integer is counted ambiguous, not compared). The D*s (premium,
   both entries, anchor) are also checked against the driftless-GBM float model within 2e-7, and the
   anchor z against Phi^-1 within 1e-6.
Exit 1 on any mismatch. Needs node, clients/ts/dist (pnpm -r build) and cargo (offline).
"""

import argparse
import json
import math
import os
import random
import statistics
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
CAL = os.path.join(REPO, "research", "calibration")
if CAL not in sys.path:
    sys.path.insert(0, CAL)
try:
    import numpy  # noqa: F401  (c8 / to_tables need it)
except ImportError:
    import site
    _usp = site.getusersitepackages()
    if os.path.isdir(_usp) and _usp not in sys.path:
        sys.path.append(_usp)

import tablespec as T  # noqa: E402
import c8 as C  # noqa: E402
import to_tables as G  # noqa: E402
import anchor_v2 as A  # noqa: E402

YEAR = 31_536_000
DAY = 86_400
U64MAX = 2 ** 64 - 1
TWO48 = 2 ** 48
REF_E8 = {0: 14_000_000_000, 1: 9_000_000_000_000, 2: 300_000_000_000, 3: 100_000_000}
BAND_BPS = (100, 3_500)                               # PolicyParams::DEFAULT min/max_dstar_bps (the 1-35 % band)
TOL_D = 2e-7
TOL_Z = 1e-6
BASE = 1_796_256_000                                  # 2026-12-01 00:00 UTC
MONDAY0 = BASE + (T.MONDAY_OFFSET_S - BASE) % T.WEEK_S
FIELDS = ["cls", "tau", "k_e4", "k_lo_e4", "k_hi_e4", "h0", "h1", "b0", "b1", "m_frozen", "s_frozen", "alt_cls", "m_alt", "s_alt",
          "alt_m", "alt_floor", "m", "s", "refused", "dstar", "dstar_bps", "dstar_lo", "dstar_hi", "dstar_alt", "band_ok",
          "s_anchor", "dstar_anchor", "anchor_z"]


# ----------------------------------------------------------------------------- cases
def barrier_for(price_e8, d, k, sigma, tau, rnd=1):
    """A barrier at about k sigma-hat-sigmas from the spot (price in 1e-8 units), rounded to `rnd`."""
    x = k * sigma * math.sqrt(max(tau, 1) / YEAR)
    raw = price_e8 * (math.exp(-x) if d == 0 else math.exp(x))
    b = max(1, int(round(raw / rnd)) * rnd)
    return min(b, 2 ** 62)


def var_of(sigma, rng):
    return int(sigma * sigma * TWO48) + rng.randrange(0, 1 << 16)


def mk(a, d, price_e8, expo, barrier_e8, var_bits, now, end, created):
    """A case; price is given in 1e-8 units and re-expressed at exponent `expo` (truncated)."""
    price = price_e8 // 10 ** (expo + 8) if expo >= -8 else price_e8 * 10 ** (-8 - expo)
    price = max(1, int(price))
    return [a, d, str(price), expo, str(int(barrier_e8)), str(int(var_bits)), int(now), int(end), int(created)]


def random_cases(n, rng):
    out = []
    for _ in range(n):
        a = rng.choice([0, 1, 2, 0, 1, 2, 0, 1, 2, 3])
        d = rng.randrange(2)
        expo = rng.choice([-8] * 8 + [-5, -6, -10, -12])
        price_e8 = int(REF_E8[a] * math.exp(rng.uniform(-0.5, 0.5)))
        sigma = math.exp(rng.uniform(math.log(0.1), math.log(2.0)))
        tau = int(math.exp(rng.uniform(math.log(1), math.log(400 * DAY))))
        if rng.random() < 0.35:
            end = MONDAY0 + rng.randrange(0, 60) * T.WEEK_S
        else:
            end = BASE + rng.randrange(0, 420 * DAY)
        now = end - tau
        created = now - int(rng.choice([0, rng.uniform(0, DAY), rng.uniform(0, 12 * DAY), rng.uniform(0, 400 * DAY)]))
        k = rng.uniform(0, 4.0) if rng.random() < 0.9 else rng.uniform(4.0, 40.0)
        b = barrier_for(price_e8, d, k, sigma, tau, rng.choice([1, 1, 1000, 1_000_000]))
        if rng.random() < 0.02:          # the barrier on the wrong side of the spot (a breached rung)
            b = barrier_for(price_e8, 1 - d, rng.uniform(0, 1), sigma, tau)
        out.append(mk(a, d, price_e8, expo, b, var_of(sigma, rng), now, end, created))
    return out


def edge_cases(p, rng):
    """Named edge families: {name: [case, ...]}."""
    bm = p["bucketMarginBps"]
    w_prime = T.CLASS_WINDOW_MAX_S + -(-T.CLASS_WINDOW_MAX_S * bm // 10_000)
    hb = p["horizonBoundsS"]
    delta = p["kMarginLpBps"] / 1e4
    fam = {}

    def rnd_rung(a=None, d=None):
        a = rng.randrange(3) if a is None else a
        d = rng.randrange(2) if d is None else d
        return a, d, int(REF_E8[a] * math.exp(rng.uniform(-0.2, 0.2))), math.exp(rng.uniform(math.log(0.15), math.log(1.6)))

    # S1: Monday ends, frozen OTHER (created > 8 d before the end), tau around 8 d and W', both sides
    s1 = []
    taus_fixed = [w_prime - 1, w_prime, w_prime + 1, T.CLASS_WINDOW_MAX_S - 1, T.CLASS_WINDOW_MAX_S, T.CLASS_WINDOW_MAX_S + 1,
                  hb[2] - -(-hb[2] * bm // 10_000), hb[2] - -(-hb[2] * bm // 10_000) - 1]
    for i in range(12_000):
        a, d, px, sg = rnd_rung()
        end = MONDAY0 + rng.randrange(0, 60) * T.WEEK_S
        r = rng.random()
        if r < 0.5:
            tau = rng.randrange(w_prime - 2 * DAY, w_prime + DAY)
        elif r < 0.8:
            tau = int(math.exp(rng.uniform(math.log(60), math.log(w_prime))))
        else:
            tau = rng.choice(taus_fixed)
        created = end - rng.choice([T.CLASS_WINDOW_MAX_S + 1, T.CLASS_WINDOW_MAX_S + rng.randrange(1, 60 * DAY), max(tau, T.CLASS_WINDOW_MAX_S + 1)])
        created = min(created, end - tau)     # created no later than now
        k = rng.uniform(0.0, 3.0)
        s1.append(mk(a, d, px, -8, barrier_for(px, d, k, sg, tau, rng.choice([1, 1000])), var_of(sg, rng), end - tau, end, created))
    fam["s1_monday_other_near_w_prime"] = s1

    # the class window: Monday ends created exactly 8 d -1/0/+1 s before the end, and the same rung one second off Monday
    cw = []
    for i in range(3_000):
        a, d, px, sg = rnd_rung()
        end = MONDAY0 + rng.randrange(0, 60) * T.WEEK_S + rng.choice([0, 0, 0, -1, 1])
        created = end - T.CLASS_WINDOW_MAX_S + rng.choice([-1, 0, 1])
        tau = rng.randrange(60, end - created + 1)
        cw.append(mk(a, d, px, -8, barrier_for(px, d, rng.uniform(0, 3), sg, tau), var_of(sg, rng), end - tau, end, created))
    fam["class_window_8d"] = cw

    # horizon bucket boundaries and their margins (+-1 s)
    hz = []
    for b in hb:
        mg = -(-b * bm // 10_000)
        for tau0 in (b, b - mg, b + mg):
            for dt in (-1, 0, 1):
                for _ in range(60):
                    a, d, px, sg = rnd_rung()
                    tau = tau0 + dt
                    end = rng.choice([MONDAY0 + rng.randrange(0, 60) * T.WEEK_S, BASE + rng.randrange(0, 420 * DAY)])
                    created = end - tau - rng.randrange(0, 20 * DAY)
                    hz.append(mk(a, d, px, -8, barrier_for(px, d, rng.uniform(0, 3), sg, tau), var_of(sg, rng), end - tau, end, created))
    # the anchor's horizon nodes
    for hn in p["hNodesS"]:
        for dt in (-1, 0, 1):
            for _ in range(60):
                a, d, px, sg = rnd_rung()
                end = BASE + rng.randrange(0, 420 * DAY)
                hz.append(mk(a, d, px, -8, barrier_for(px, d, rng.uniform(0, 3), sg, hn + dt), var_of(sg, rng), end - hn - dt, end, end - hn - dt))
    fam["horizon_bounds"] = hz

    # k bucket boundaries: k, k_lo or k_hi aimed at bound + 1 (where the bucket changes), and the anchor k nodes
    kb = []
    for bd in p["kBoundsE4"][:-1] + list(p["kNodesE4"]):
        for which in ("k", "lo", "hi"):
            for eps in (-2e-3, -1e-4, -2e-6, 2e-6, 1e-4, 2e-3):
                for _ in range(12):
                    a, d, px, sg = rnd_rung()
                    tau = int(math.exp(rng.uniform(math.log(600), math.log(300 * DAY))))
                    vh = sg * math.sqrt(tau / YEAR)
                    x = (bd + 1 + eps) / 1e4 * vh + {"k": 0.0, "lo": delta, "hi": -delta}[which]
                    if x <= 0:
                        continue
                    b = int(round(px * (math.exp(-x) if d == 0 else math.exp(x))))
                    end = BASE + rng.randrange(0, 420 * DAY)
                    kb.append(mk(a, d, px, -8, b, int(sg * sg * TWO48), end - tau, end, end - tau))
    fam["k_bounds_and_nodes"] = kb

    # the sentinel, large and saturated keys, sigma_hat = 0, tau = 0 or 1 s, spot = barrier, negative tau
    sat = []
    for i in range(1_500):
        a, d, px, sg = rnd_rung()
        end = BASE + rng.randrange(0, 420 * DAY)
        kind = i % 6
        if kind == 0:                     # k_hi just above the sentinel 65,535 / k far above it
            tau = rng.randrange(600, 30 * DAY)
            b = barrier_for(px, d, rng.uniform(6.0, 8.0), sg, tau)
            var = var_of(sg, rng)
        elif kind == 1:                   # quotient >= 2^31: tau 1 s, far barrier
            tau = rng.choice([1, 2, 5])
            b = barrier_for(px, d, 1.0, 2.0, 400 * DAY)
            var = var_of(sg, rng)
        elif kind == 2:                   # sigma_hat = 0 (or nearly): v_hat = 0 saturates every key
            tau = rng.randrange(600, 30 * DAY)
            b = barrier_for(px, d, rng.uniform(0, 3), sg, tau)
            var = rng.choice([0, 1, 1 << 20])
        elif kind == 3:                   # tau = 0 (rt = 0)
            tau = 0
            b = barrier_for(px, d, rng.uniform(0, 3), sg, 3_600)
            var = var_of(sg, rng)
        elif kind == 4:                   # spot = barrier (ln = 0: k = 0, k_lo = 0)
            tau = rng.randrange(600, 300 * DAY)
            b = px
            var = var_of(sg, rng)
        else:                             # negative tau: both sides must refuse (InvalidInput)
            tau = -rng.randrange(1, 1_000)
            b = barrier_for(px, d, 1.0, sg, 3_600)
            var = var_of(sg, rng)
        sat.append(mk(a, d, px, -8, b, var, end - tau, end, end - max(tau, 0)))
    fam["sentinel_saturation_degenerate"] = sat

    # the up regime (V2.15): long, near-the-money up rungs, high sigma, around v_hat s^2 = k_lo; with S1 on Monday ends
    up = []
    for i in range(4_000):
        a, _, px, _ = rnd_rung(d=1)
        sg = rng.uniform(0.4, 2.0)
        tau = rng.randrange(30 * DAY, 400 * DAY) if i % 4 else rng.randrange(DAY, w_prime + 1)
        vh = sg * math.sqrt(tau / YEAR)
        k = max(0.0, vh * rng.uniform(0.3, 2.5) + rng.uniform(-0.05, 0.05))
        end = MONDAY0 + rng.randrange(0, 60) * T.WEEK_S if i % 2 else BASE + rng.randrange(0, 420 * DAY)
        created = end - tau - rng.choice([0, 10 * DAY])
        up.append(mk(a, 1, px, -8, barrier_for(px, 1, k, sg, tau), var_of(sg, rng), end - tau, end, created))
    fam["up_regime"] = up

    # S1 x V2.15: Monday-ending OTHER up rungs in their last W' whose refusal comes only from the
    # to-Monday entry's larger s (v_hat s_f^2 < k_lo <= v_hat s_alt^2 in the float model; rejection sampling)
    only_alt, tries = [], 0
    while len(only_alt) < 400 and tries < 200_000:
        tries += 1
        a, _, px, _ = rnd_rung(d=1)
        sg = rng.uniform(0.5, 3.0)
        tau = int(math.exp(rng.uniform(math.log(600), math.log(w_prime))))
        vh = sg * math.sqrt(tau / YEAR)
        k = rng.uniform(0.0, 1.5) * vh
        b = barrier_for(px, 1, k, sg, tau)
        lnr = abs(math.log(px / b))
        lo = max(lnr - delta, 0.0) * 1e4 / vh
        hi = (lnr + delta) * 1e4 / vh
        if lo >= 2 ** 31:
            continue
        _, _, _, s_f = G.table_entry(p, a, 0, 1, tau, int(lo), int(hi))
        _, _, _, s_a = G.table_entry(p, a, 1, 1, tau, int(lo), int(hi))
        if not (vh * (s_f / 1e4) ** 2 * 1e4 < int(lo) <= vh * (s_a / 1e4) ** 2 * 1e4):
            continue
        end = MONDAY0 + rng.randrange(0, 60) * T.WEEK_S
        only_alt.append(mk(a, 1, px, -8, b, int(sg * sg * TWO48), end - tau, end, end - T.CLASS_WINDOW_MAX_S - 1 - rng.randrange(0, 30 * DAY)))
    fam["s1_up_refusal_from_the_alt_s"] = only_alt

    # other price exponents and extreme prices (price_to_fixed truncation)
    ex = []
    for i in range(2_000):
        a, d, px, sg = rnd_rung()
        expo = rng.choice([-18, -12, -10, -6, -4, -2, 0, 2])
        tau = int(math.exp(rng.uniform(math.log(600), math.log(300 * DAY))))
        end = BASE + rng.randrange(0, 420 * DAY)
        # price p at exponent e, barrier in e8 near p 10^(e + 8)
        p_int = rng.choice([1, 7, 999, 123_456, 9_000_000_000_000, 2 ** 40 + 17]) if expo in (-18, 0, 2) else int(px * 10 ** (-8 - expo)) if expo < -8 else max(1, px // 10 ** (expo + 8))
        spot_e8 = p_int * 10 ** (expo + 8) if expo >= -8 else p_int / 10 ** (-8 - expo)
        if spot_e8 < 1_000 or spot_e8 > 2 ** 60:     # at least 1e-5 USD (the WASM gate_dstar's display spot_e8 needs > 0)
            continue
        b = barrier_for(spot_e8, d, rng.uniform(0, 3), sg, tau)
        ex.append([a, d, str(p_int), expo, str(b), str(var_of(sg, rng)), end - tau, end, end - tau])
    fam["price_exponents"] = ex
    return fam


# ----------------------------------------------------------------------------- the model checks (exact where the model is exact)
def phi(x):
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def dstar_model(d, s_bits, b_bits, vhat, s_e4):
    """Driftless GBM, signed log-moneyness (a breached barrier included); v = 0: at or beyond."""
    v = vhat * s_e4 / 1e4
    if v <= 0:
        return float(s_bits <= b_bits) if d == 0 else float(s_bits >= b_bits)
    if d == 0:
        return phi(math.log(b_bits / s_bits) / v + 0.5 * v)
    return phi(math.log(s_bits / b_bits) / v - 0.5 * v)


def float_keys(s_bits, b_bits, vhat, margin_bps):
    if vhat <= 0:
        return None
    lnr = abs(math.log(s_bits / b_bits))
    dl = margin_bps / 1e4
    return {"k": lnr * 1e4 / vhat, "lo": max(lnr - dl, 0.0) * 1e4 / vhat, "hi": (lnr + dl) * 1e4 / vhat}


def model_check(p, case, rust, extra, stats):
    """The exact model's disagreements with the Rust outputs (a list of strings)."""
    a, d, price, expo, barrier, var_bits, now, end, created = case
    price, barrier, var_bits = int(price), int(barrier), int(var_bits)
    r = dict(zip(FIELDS, rust))
    sig_bits, dfz_bits, refused_frozen, refused_seed = int(extra[0]), int(extra[1]), extra[2], extra[3]
    bad = []
    tau = end - now
    bm, hb, kbd = p["bucketMarginBps"], p["horizonBoundsS"], p["kBoundsE4"]
    cls = T.rung_class(end, created)
    if r["cls"] != cls:
        bad.append("cls")
    if r["tau"] != tau:
        bad.append("tau")
    if sig_bits != C.sigma_hat_bits(var_bits):
        bad.append("sigma_hat")
    # keys: the float value where it is clear of an integer by 1e-6 (+ 1e-12 relative), else 60-digit exact
    s_bits, b_bits = C.fx_bits(price, expo), C.fx_bits(barrier, -8)
    v96 = C.vhat96(var_bits, tau)
    vhat = v96 / 2 ** 96
    fk = float_keys(s_bits, b_bits, vhat, p["kMarginLpBps"])
    got = {"k": int(r["k_e4"]), "lo": int(r["k_lo_e4"]), "hi": int(r["k_hi_e4"])}
    exact = None
    for name in ("k", "lo", "hi"):
        if fk is None:
            want = U64MAX
        else:
            x = fk[name]
            g = 1e-6 + 1e-12 * x
            if x >= 2 ** 31 + g:
                want = U64MAX
            elif x < 2 ** 31 - g and (x == 0.0 or abs(x - round(x)) >= g):
                want = math.floor(x)
            else:
                if exact is None:
                    exact = C.exact_keys(price, expo, barrier, var_bits, tau, p["kMarginLpBps"])
                    stats["keys_verified_exactly"] += 1
                if name in exact[1]:
                    stats["keys_ambiguous"] += 1
                    continue
                want = exact[0][name]
        if got[name] != want:
            bad.append("key_" + name)
    # the lookups, on the program's keys (integer: exact)
    if (r["h0"], r["h1"]) != C.bucket_range_int(max(tau, 0), hb, bm):
        bad.append("h_range")
    if (r["b0"], r["b1"]) != (C.bucket_index_int(got["lo"], kbd), C.bucket_index_int(got["hi"], kbd)):
        bad.append("k_range")
    _, _, m_f, s_f = G.table_entry(p, a, cls, d, tau, got["lo"], got["hi"])
    if (r["m_frozen"], r["s_frozen"]) != (m_f, s_f):
        bad.append("frozen_entry")
    alt_cls = C.premium_alt_class(cls, end, tau, bm)
    if r["alt_cls"] != (-1 if alt_cls is None else alt_cls):
        bad.append("alt_cls")
    alt = None
    if alt_cls is not None:
        _, _, m_a, s_a = G.table_entry(p, a, alt_cls, d, tau, got["lo"], got["hi"])
        alt = (m_a, s_a)
        stats["s1_alt_considered"] += 1
    if (r["m_alt"], r["s_alt"]) != ((-1, -1) if alt is None else alt):
        bad.append("alt_entry")
    # S1 / V2.20 on the program's D* bits, exact integers: M = the larger m, F = the larger floor loading
    # D* bits x m_bits(m), the floor ceil(F / m_bits(M)) (at most 2^48), s the smile of the larger floor
    da_bits = int(r["dstar_alt"]) if r["dstar_alt"] != "" else None
    if (alt is None) != (da_bits is None):
        bad.append("dstar_alt_presence")
    has_alt = alt is not None and da_bits is not None
    alt_m = has_alt and alt[0] > m_f
    alt_floor = has_alt and C.m_bits(alt[0]) * da_bits > C.m_bits(m_f) * dfz_bits
    if has_alt:
        stats["s1_alt_m"] += int(alt_m)
        stats["s1_alt_floor"] += int(alt_floor)
        stats["s1_mixed_m_and_floor"] += int(alt_m != alt_floor)
        stats["s1_exact_ties"] += int(C.m_bits(alt[0]) * da_bits == C.m_bits(m_f) * dfz_bits)
    if (bool(r["alt_m"]), bool(r["alt_floor"])) != (alt_m, alt_floor):
        bad.append("alt_m_floor")
    m_c, d_c = C.premium_floor_bits(m_f, dfz_bits, *((alt[0], da_bits) if has_alt else ()))
    s_c = alt[1] if alt_floor else s_f
    if (r["m"], r["s"], int(r["dstar"])) != (m_c, s_c, d_c):
        bad.append("premium_entry")
    if int(r["dstar_bps"]) != (int(r["dstar"]) * 10_000) >> 48:
        bad.append("dstar_bps")
    ds = [dfz_bits] + ([da_bits] if da_bits is not None else [])
    if (int(r["dstar_lo"]), int(r["dstar_hi"])) != (min(ds), max(ds)):
        bad.append("dstar_range")
    band = all(BAND_BPS[0] * TWO48 <= x * 10_000 <= BAND_BPS[1] * TWO48 for x in ds)
    if bool(r["band_ok"]) != band:
        bad.append("band")
    if alt is not None:
        chosen_only = BAND_BPS[0] * TWO48 <= d_c * 10_000 <= BAND_BPS[1] * TWO48
        stats["s1_band_fails_only_on_the_other_entry"] += int(chosen_only and not band)
    # the up refusal (V2.15 at the larger s, S1): I32F96 emulated exactly
    s_ref = max(s_f, alt[1]) if alt is not None else s_f
    ref = d == 1 and C.exact_up_refused(var_bits, tau, s_ref, got["lo"])
    if bool(r["refused"]) != ref:
        bad.append("refused")
    if bool(refused_seed) != ref:
        bad.append("refused_seed_rung")
    if bool(refused_frozen) != (d == 1 and C.exact_up_refused(var_bits, tau, s_f, got["lo"])):
        bad.append("refused_frozen")
    stats["up_refused"] += int(ref)
    stats["s1_refusal_only_from_the_alt_s"] += int(ref and alt is not None and not refused_frozen)
    # the anchor smile (frozen class, the program's k_e4)
    sa = A.interp_s_e4(p["anchorSmileE4"][a][cls][d], max(tau, 0), got["k"], p["kNodesE4"], p["hNodesS"])
    if r["s_anchor"] != sa:
        bad.append("s_anchor")
    # the D*s against the float model (LUT error), the anchor z against Phi^-1
    for name, bits_, s_e4 in (("dstar_frozen", dfz_bits, s_f), ("dstar_alt", da_bits, alt[1] if alt else None), ("dstar_anchor", int(r["dstar_anchor"]), sa)):
        if bits_ is None or s_e4 is None:       # (an alternative on one side only is already a mismatch)
            continue
        diff = abs(bits_ / TWO48 - dstar_model(d, s_bits, b_bits, vhat, s_e4))
        stats["max_abs_dstar_diff"] = max(stats["max_abs_dstar_diff"], diff)
        if diff > TOL_D:
            bad.append(name + "_model")
    da = min(max(int(r["dstar_anchor"]) / TWO48, 0.0001), 0.9999)
    dz = abs(int(r["anchor_z"]) / TWO48 - statistics.NormalDist().inv_cdf(da))
    stats["max_abs_anchor_z_diff"] = max(stats["max_abs_anchor_z_diff"], dz)
    if dz > TOL_Z:
        bad.append("anchor_z_model")
    return bad


# ----------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--n", type=int, default=100_000, help="random cases (the edge families come on top)")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--tables", default=os.path.join(REPO, "tables", "launch-v2.json"))
    ap.add_argument("--no-build", action="store_true", help="skip cargo build --offline")
    a = ap.parse_args()
    t0 = time.time()
    p = C.read_json(a.tables)["params"]
    borsh = G.borsh_tables(p)
    rng = random.Random(a.seed)
    fams = edge_cases(p, rng)
    cases, family = [], []
    for name, cs in fams.items():
        cases += cs
        family += [name] * len(cs)
    rnd = random_cases(a.n, rng)
    cases += rnd
    family += ["random"] * len(rnd)

    binp = os.path.join(HERE, "target", "debug", "airbag-xcheck")
    if not a.no_build:
        subprocess.run(["cargo", "build", "--offline", "--quiet", "--manifest-path", os.path.join(HERE, "Cargo.toml")], check=True)
    with tempfile.TemporaryDirectory(prefix="airbag-xcheck-") as tmp:
        inp = os.path.join(tmp, "cases.json")
        with open(inp, "w") as f:
            json.dump({"tables_borsh_hex": borsh.hex(), "min_dstar_bps": BAND_BPS[0], "max_dstar_bps": BAND_BPS[1], "cases": cases}, f)
        t1 = time.time()
        pr = subprocess.Popen([binp, inp], stdout=subprocess.PIPE, text=True)
        pn = subprocess.Popen(["node", os.path.join(HERE, "xcheck_sdk.mjs"), inp], stdout=subprocess.PIPE, text=True)
        out_r, _ = pr.communicate()
        t_rust = time.time() - t1
        out_n, _ = pn.communicate()
        t_sdk = time.time() - t1
        if pr.returncode != 0 or pn.returncode != 0:
            raise SystemExit("engine failed: rust %s, node %s" % (pr.returncode, pn.returncode))
    rust, sdk = json.loads(out_r), json.loads(out_n)["results"]
    t2 = time.time()
    stats = {"keys_verified_exactly": 0, "keys_ambiguous": 0, "s1_alt_considered": 0, "s1_alt_m": 0, "s1_alt_floor": 0, "s1_mixed_m_and_floor": 0, "s1_exact_ties": 0,
             "s1_band_fails_only_on_the_other_entry": 0, "s1_refusal_only_from_the_alt_s": 0, "up_refused": 0,
             "max_abs_dstar_diff": 0.0, "max_abs_anchor_z_diff": 0.0}
    rs_mis, model_mis, errs = [], [], {}
    per_family = {}
    for i, (c, rr, sr) in enumerate(zip(cases, rust["results"], sdk)):
        common, extra = rr
        fam = per_family.setdefault(family[i], {"cases": 0, "errors": 0})
        fam["cases"] += 1
        if common and common[0] == "err":
            fam["errors"] += 1
            key = common[1].split(":")[0]
            errs[key] = errs.get(key, 0) + 1
            if not (sr and sr[0] == "err"):
                rs_mis.append({"case": c, "family": family[i], "rust": common, "sdk": sr})
            continue
        if common != sr:
            rs_mis.append({"case": c, "family": family[i], "diff": {FIELDS[j]: [x, y] for j, (x, y) in enumerate(zip(common, sr)) if x != y} if len(sr) == len(common) else sr})
            continue
        bad = model_check(p, c, common, extra, stats)
        if bad:
            model_mis.append({"case": c, "family": family[i], "fields": bad, "rust": dict(zip(FIELDS, common))})
    if len(rust["results"]) != len(cases) or len(sdk) != len(cases):
        rs_mis.append({"error": "result counts %d / %d for %d cases" % (len(rust["results"]), len(sdk), len(cases))})
    report = {"tables": os.path.relpath(a.tables, REPO), "k_margin_lp_bps": p["kMarginLpBps"], "bucket_margin_bps": p["bucketMarginBps"],
              "validate_tables": rust["validate_tables"], "cases": len(cases), "families": per_family,
              "errors_both_sides": errs, "rust_vs_sdk_mismatches": len(rs_mis), "rust_vs_model_mismatches": len(model_mis),
              "stats": stats, "seconds": {"rust": round(t_rust, 1), "sdk": round(t_sdk, 1), "model": round(time.time() - t2, 1), "total": round(time.time() - t0, 1)},
              "first_rust_vs_sdk": rs_mis[:5], "first_rust_vs_model": model_mis[:5], "seed": a.seed}
    print(json.dumps(report, indent=1, default=str))
    ok = not rs_mis and not model_mis and rust["validate_tables"] == "ok" and rust["k_margin_lp_bps"] == p["kMarginLpBps"]
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
