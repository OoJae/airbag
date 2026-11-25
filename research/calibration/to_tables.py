#!/usr/bin/env python3
"""Generate the on-chain pricing tables (format v2, airbag_rungs `TablesParams`) from the calibration.

    python3 -I to_tables.py                  # writes tables/launch-v2.json + tables/launch-v2.md
    python3 -I to_tables.py --check          # regenerate in memory and compare with the committed files
    python3 -I to_tables.py --snapshot-mc    # refresh tables/sources/mc_v2_tables_full.json from the MC cache

Format v2 ("C8", docs/TABLES.md "Format v2", research/calibration/FORMAT_STUDY.md):
[asset][class][direction][horizon bucket][k bucket], k = |ln(B/S)| / (sigma_hat sqrt(tau/yr)),
class = to-Monday iff end_ts rem 604,800 == 345,600.  The cells are fitted by `c8.Format` (the
same code the format study measured): s = the calibration's point s of the cell (the pool
anchor is unbiased); m covers every reliable sub-bin and k-bin point (own rate, else
BTC+SOL+ETH pooled), the thin-cell loading 1.40/1.30, the GBM up floor and m >= 1; empty
cells take the dearer neighbour x 1.25; asset 3 (unused) takes the element-wise maximum.

Inputs (committed; their sha256 go into the provenance):
  research/calibration/out/onchain_fit.json   sufficient statistics at the v2 keys (onchain_fit.py)
  research/calibration/out/k_tables.json      the calibration's k tables (provenance)
  research/calibration/out/tables.json        the calibration's z tables (provenance)
  tables/events.json                          scheduled prints (FOMC / CPI)
  tables/sources/mc_v2_tables_full.json       the Monte Carlo v2 pricing tables (reference column)
  research/calibration/{tablespec,c8,to_tables}.py
Output is deterministic: no clock, sorted keys.  The generation refuses a table that
`validate_tables` (v2) would refuse or that prices any validation point below a reliable
empirical touch rate.
"""

import argparse
import hashlib
import json
import math
import os
import site
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
try:
    import numpy as np
except ImportError:  # isolated mode hides user site-packages
    _usp = site.getusersitepackages()
    if os.path.isdir(_usp) and _usp not in sys.path:
        sys.path.append(_usp)
    import numpy as np

import tablespec as T  # noqa: E402
import c8 as C  # noqa: E402
import anchor_v2 as A  # noqa: E402
from c8 import LAUNCH, YEAR_S, d_close, iso_to_ts, read_json  # noqa: E402,F401

SOURCES = {
    "onchain_fit": "research/calibration/out/onchain_fit.json",
    "k_tables": "research/calibration/out/k_tables.json",
    "z_tables": "research/calibration/out/tables.json",
    "events": "tables/events.json",
    "mc_v2": "tables/sources/mc_v2_tables_full.json",
    "spec": "research/calibration/tablespec.py",
    "core": "research/calibration/c8.py",
    "anchor": "research/calibration/anchor_v2.py",
    "generator": "research/calibration/to_tables.py",
}
OUT_DIR = os.path.join(REPO, "tables")
JSON_OUT = T.SPEC_ID + ".json"
MD_OUT = T.SPEC_ID + ".md"
HOUR = 3_600
FORMAT_SPEC = {"axis": "k", "bounds": [b / 1e4 for b in T.K_BOUNDS_E4], "class": True, "s_rule": "point",
               "margin_lp": T.K_MARGIN_LP_BPS / 1e4, "map": "C8"}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def rnd(x, nd=6):
    if x is None or isinstance(x, str):
        return x
    if isinstance(x, float) and not math.isfinite(x):
        return None
    return float("%.*g" % (nd, x))


# ----------------------------------------------------------------------------- the committed fit as a c8 panel
def panel_from_fit(fit):
    m = fit["meta"]
    if m.get("format_version") != T.FORMAT_VERSION:
        raise SystemExit("onchain_fit.json is not a format-v%d fit: re-run onchain_fit.py" % T.FORMAT_VERSION)
    for k, spec in (("s_grid_e4", T.S_GRID_E4), ("horizon_bounds_h", T.HORIZON_BOUNDS_H), ("k_bounds_e4", T.K_BOUNDS_E4),
                    ("tau_groups_h", [[list(g) for g in hb] for hb in T.TAU_GROUPS_H]), ("half_life_h", T.HALF_LIFE_H),
                    ("class_families", T.CLASS_FAMILIES)):
        if json.loads(json.dumps(m[k])) != json.loads(json.dumps(spec)):
            raise SystemExit("onchain_fit.json %s differs from tablespec: re-run onchain_fit.py" % k)
    nj = len(T.S_GRID_E4)
    stats = {}
    for key, g in fit["stats"].items():
        a, f, d, hb, tg, kb = key.split("/")
        arr = {}
        for q in ("n", "t", "c", "d", "g"):
            if q in g:
                v = np.zeros(nj)
                v[g["i0"]: g["i0"] + len(g[q])] = g[q]
                arr[q] = v
        arr["all_n"] = float(g["all"]["n"])
        arr["all_ni"] = float(g["all"]["ni"])
        stats[(a, f, d, int(hb), int(tg), int(kb), 0)] = arr
    cover = {}
    for key, c in fit["cells"].items():
        a, f, d, hb, b = key.split("/")
        cover[("C8", a, f, d, int(hb), int(b))] = (float(c["n"]), float(c["ni"]))
    kgrid = {}
    for key, g in fit["kgrid"].items():
        a, f, d, hb, tg, kb = key.split("/")
        kgrid[(a, f, d, int(hb), int(tg), int(kb))] = {q: g[q] for q in ("n", "t", "c", "ni", "sk", "sv", "st")}
    sig = {a: dict(v, by_hb=[{q: v[q] for q in ("p10", "p50", "p90")}] * T.NH) for a, v in m["sigma_hat"].items()}
    fmt_maps = {"C8": ("kb", np.array([T.k_bucket_of_bin(i) for i in range(C.NKB)]))}
    return {"stats": stats, "cover": cover, "kgrid": kgrid, "sig": sig, "fmt_maps": fmt_maps, "hl_by_hb": [T.HALF_LIFE_H] * T.NH}


# ----------------------------------------------------------------------------- events
def event_addon(fmt, ev, sig):
    """(1 + lambda) x the largest extra touch probability a x1.7 sigma over 2 h adds to a claim of the
    launch grid whose window contains the print.  The launch grid's only such claims are the
    year-end ladders (class other): weekend windows never contain these weekday prints.  A
    preset that sells weekly cover (to-Monday windows spanning weekdays) must add its spans here."""
    ts = iso_to_ts(ev["utc"])
    mult2 = T.EVENT_SIGMA_MULT ** 2 - 1.0
    end = iso_to_ts(LAUNCH["ladder_end_utc"])
    spans = []
    if end > ts:
        spans.append(("other", max(end - ts, LAUNCH["ladder_cutoff_h"] * HOUR), min(end - iso_to_ts(LAUNCH["launch_utc"]), 912 * HOUR)))
    best = 0.0
    for cls, lo, hi in spans:
        for i in range(9):
            tau = lo + (hi - lo) * i / 8.0
            for a in ev["assets"]:
                for d in T.DIRS:
                    for sigma in (sig[a]["p10"], sig[a]["p50"], sig[a]["p90"]):
                        v = sigma * math.sqrt(tau / YEAR_S)
                        for kk in range(4, 60):
                            k = kk * 0.05
                            x = k * v
                            m_e4, s_e4 = fmt.entry(cls, a, d, int(tau), k, v, None)
                            s = s_e4 / 1e4
                            d0 = d_close(d, x, v * s)
                            if not (T.SALES_BAND[0] <= d0 <= T.SALES_BAND[1]):
                                continue
                            v_ev = v * math.sqrt(1.0 + mult2 * T.EVENT_WINDOW_H * HOUR / tau)
                            best = max(best, 2.0 * (m_e4 / 1e4) * (d_close(d, x, v_ev * s) - d0))
    return int(math.ceil((1.0 + T.LAMBDA) * best * 1e4 - 1e-9)), best


# ----------------------------------------------------------------------------- the table
def build_table(fit_blob, events_in, revision="2.1"):
    """The launch table.  revision "2.1" (docs/TABLES.md V2.12-V2.14): the m-step bound along k and the
    separate anchor grid; "2.0": the first format-v2 table (k margin 10 bps), for hardening_v2.py's
    before/after record only."""
    panel = panel_from_fit(fit_blob)
    rows = C.reference_rows(panel)
    spec = dict(FORMAT_SPEC, margin_lp=(10 if revision == "2.0" else T.K_MARGIN_LP_BPS) / 1e4)
    fmt = C.Format("C8", spec, panel, m_floor=T.M_FLOOR, families=dict(T.CLASS_FAMILIES))
    fmt.fit(rows)
    smoothed = fmt.smooth(T.MAX_S_STEP_K_E4, T.MAX_S_STEP_H_E4)
    raised, nodes_all, bias_all = {}, {}, {}
    if revision != "2.0":
        raised = A.m_steps(fmt.table, T.MAX_M_STEP_K_E4)
        nodes_all, bias_all = A.fit_all_nodes(fmt, panel)
    grid = lambda: [[[[[None] * T.NK for _ in range(T.NH)] for _ in range(T.NDIR)] for _ in range(T.NCLASS)] for _ in range(T.MAX_ASSETS)]  # noqa: E731
    m_tab, s_tab = grid(), grid()
    cells, fallbacks = [], []
    for (a, cls, d, hb, b), e in sorted(fmt.table.items()):
        ai, ci, di = T.ASSET_INDEX[a], T.CLASSES.index(cls), T.DIRS.index(d)
        m_tab[ai][ci][di][hb][b] = e["m_e4"]
        s_tab[ai][ci][di][hb][b] = e["s_e4"]
        row = {"asset": a, "class": cls, "direction": d, "hb": hb, "kb": b, "m_e4": e["m_e4"], "s_e4": e["s_e4"],
               "source": "fallback" if e.get("fallback") else "fit"}
        if "smoothed_from_s_e4" in e:
            row["smoothed_from_s_e4"] = e["smoothed_from_s_e4"]
        if (a, cls, d, hb, b) in raised:
            row["m_step_from_m_e4"] = raised[(a, cls, d, hb, b)]
        if nodes_all:
            row["anchor_s_e4"] = nodes_all[(a, cls, d)][hb][b]
            bias = bias_all[(a, cls, d)].get((hb, b))
            if bias is not None:
                row["anchor_interp_bias"] = rnd(bias)
        if not e.get("fallback"):
            row.update({"ratio": rnd(e["ratio"]), "binding": e["binding"], "n": int(e["n"]), "p_touch": rnd(e["t"] / e["n"]) if e["n"] else None,
                        "anchor_bias": rnd(e["anchor_bias"])})
        else:
            fallbacks.append({"asset": a, "class": cls, "direction": d, "hb": hb, "kb": b, "m_e4": e["m_e4"], "s_e4": e["s_e4"],
                              "rule": "dearer neighbour x %.2f on m, its s" % T.FALLBACK_BUFFER})
        cells.append(row)
    for ci in range(T.NCLASS):
        for di in range(T.NDIR):
            for hb in range(T.NH):
                for b in range(T.NK):
                    for tab in (m_tab, s_tab):
                        vals = [tab[T.ASSET_INDEX[a]][ci][di][hb][b] for a in T.ASSETS]
                        if None in vals:
                            raise SystemExit("cell without a value: class %d dir %d hb %d k %d" % (ci, di, hb, b))
                        tab[3][ci][di][hb][b] = max(vals)
    a_tab = grid()
    if nodes_all:
        for (a, cls, d), nodes in nodes_all.items():
            for hb in range(T.NH):
                for b in range(T.NK):
                    a_tab[T.ASSET_INDEX[a]][T.CLASSES.index(cls)][T.DIRS.index(d)][hb][b] = nodes[hb][b]
        for ci in range(T.NCLASS):
            for di in range(T.NDIR):
                for hb in range(T.NH):
                    for b in range(T.NK):
                        a_tab[3][ci][di][hb][b] = max(a_tab[T.ASSET_INDEX[a]][ci][di][hb][b] for a in T.ASSETS)
    params = {
        "ewmaHalfLifeS": T.HALF_LIFE_H * HOUR,
        "horizonBoundsS": list(T.HORIZON_BOUNDS_S),
        "kBoundsE4": list(T.K_BOUNDS_E4),
        "pathMultE4": m_tab,
        "smileE4": s_tab,
        "marginBps": T.MARGIN_BPS,
        "gasUsdc": T.GAS_USDC,
        "maxDzE4": T.MAX_DZ_E4,
        "events": [],
        "bucketMarginBps": T.BUCKET_MARGIN_BPS,
        "kMarginLpBps": int(round(fmt.margin_lp * 1e4)),
    }
    if nodes_all:
        params.update({"kNodesE4": list(T.K_NODES_E4), "hNodesS": list(T.H_NODES_S), "anchorSmileE4": a_tab})
    sig = fit_blob["meta"]["sigma_hat"]
    ev_rows = []
    for ev in sorted(events_in, key=lambda e: e["utc"])[: T.MAX_EVENTS]:
        bps, raw = event_addon(fmt, ev, sig)
        mask = 0
        for a in ev["assets"]:
            mask |= 1 << T.ASSET_INDEX[a]
        params["events"].append({"ts": iso_to_ts(ev["utc"]), "assetMask": mask, "addonBps": bps})
        ev_rows.append({"kind": ev["kind"], "utc": ev["utc"], "assets": ev["assets"], "asset_mask": mask, "addon_bps": bps,
                        "extra_touch_max": rnd(raw), "verified": ev.get("verified", False), "source": ev.get("source")})
    while len(params["events"]) < T.MAX_EVENTS:
        params["events"].append({"ts": 0, "assetMask": 0, "addonBps": 0})
    return params, cells, fallbacks, ev_rows, fmt, rows, panel


# ----------------------------------------------------------------------------- on-chain rules
def borsh_tables(p):
    """The Borsh bytes of format-v2 TablesParams (docs/TABLES.md "Format v2" field order):
    what stage_write uploads; sha256 of it is update_tables' params_hash."""
    out = bytearray()
    out += struct.pack("<q", p["ewmaHalfLifeS"])
    out += struct.pack("<4Q", *p["horizonBoundsS"])
    out += struct.pack("<%dH" % T.NK, *p["kBoundsE4"])
    n = T.MAX_ASSETS * T.NCLASS * T.NDIR * T.NH * T.NK
    for name in ("pathMultE4", "smileE4"):
        out += struct.pack("<%dH" % n, *[v for a in p[name] for c in a for d in c for h in d for v in h])
    out += struct.pack("<H", p["marginBps"])
    out += struct.pack("<Q", p["gasUsdc"])
    out += struct.pack("<H", p["maxDzE4"])
    for e in p["events"]:
        out += struct.pack("<qBH", e["ts"], e["assetMask"], e["addonBps"])
    out += struct.pack("<H", p["bucketMarginBps"])
    out += struct.pack("<H", p["kMarginLpBps"])
    # V2.12: the anchor node points and the anchor grid, appended
    out += struct.pack("<%dH" % T.NK, *p["kNodesE4"])
    out += struct.pack("<%dI" % T.NH, *p["hNodesS"])
    out += struct.pack("<%dH" % n, *[v for a in p["anchorSmileE4"] for c in a for d in c for h in d for v in h])
    if len(out) != TABLES_PARAMS_LEN:
        raise AssertionError("TablesParams v2 Borsh length %d != %d" % (len(out), TABLES_PARAMS_LEN))
    return bytes(out)


TABLES_PARAMS_LEN = (8 + 8 * T.NH + 2 * T.NK + 2 * 2 * T.MAX_ASSETS * T.NCLASS * T.NDIR * T.NH * T.NK + 2 + 8 + 2 + 11 * T.MAX_EVENTS + 2 + 2
                     + 2 * T.NK + 4 * T.NH + 2 * T.MAX_ASSETS * T.NCLASS * T.NDIR * T.NH * T.NK)


def validate_params(p):
    """docs/TABLES.md "Format v2" validate_tables, every bound (phase 2 ports it to logic.rs)."""
    errs = []
    incr = lambda b: all(b[i] < b[i + 1] for i in range(len(b) - 1))  # noqa: E731
    if not p["ewmaHalfLifeS"] > 0:
        errs.append("ewma_half_life_s must be > 0")
    if not (len(p["horizonBoundsS"]) == T.NH and incr(p["horizonBoundsS"]) and p["horizonBoundsS"][0] > 0):
        errs.append("horizon_bounds_s: 4 strictly increasing values > 0")
    kb = p["kBoundsE4"]
    if not (len(kb) == T.NK and incr(kb) and kb[0] > 0 and kb[-1] == T.U16_MAX):
        errs.append("k_bounds_e4: 8 strictly increasing values > 0, the last 65,535 (the sentinel)")
    shape = (T.MAX_ASSETS, T.NCLASS, T.NDIR, T.NH, T.NK)
    for name, lo in (("pathMultE4", 10_000), ("smileE4", 1), ("anchorSmileE4", 1)):
        g = p[name]
        ok = (len(g) == shape[0] and all(len(a) == shape[1] and all(len(c) == shape[2] and all(len(d) == shape[3] and all(len(h) == shape[4] for h in d) for d in c) for c in a) for a in g))
        if not ok:
            errs.append("%s must be [%d][%d][%d][%d][%d]" % ((name,) + shape))
            continue
        bad = [v for a in g for c in a for d in c for h in d for v in h if not (isinstance(v, int) and lo <= v <= T.U16_MAX)]
        if bad:
            errs.append("%s value %r outside [%d, 65535]" % (name, bad[0], lo))
    kn, hn = p["kNodesE4"], p["hNodesS"]
    if not (len(kn) == T.NK and incr(kn) and all((kb[j - 1] if j else 0) < kn[j] <= kb[j] for j in range(T.NK))):
        errs.append("k_nodes_e4: 8 strictly increasing values, node j inside k bucket j")
    hbd = p["horizonBoundsS"]
    if not (len(hn) == T.NH and incr(hn) and all((hbd[j - 1] if j else 0) < hn[j] <= hbd[j] for j in range(T.NH)) and hn[-1] < 2 ** 32):
        errs.append("h_nodes_s: 4 strictly increasing u32 values, node j inside horizon bucket j")
    if not errs:
        m = p["pathMultE4"]
        for a in range(T.MAX_ASSETS):
            for c in range(T.NCLASS):
                for d in range(T.NDIR):
                    for h in range(T.NH):
                        for b in range(T.NK - 1):
                            x, y = m[a][c][d][h][b], m[a][c][d][h][b + 1]
                            if max(x, y) * 10_000 > T.MAX_M_STEP_K_E4 * min(x, y):
                                errs.append("m step between k buckets %d/%d of [%d][%d][%d][%d]: %d vs %d" % (b, b + 1, a, c, d, h, x, y))
    for sname in ("smileE4", "anchorSmileE4"):
        if errs:
            break
        s = p[sname]
        for a in range(T.MAX_ASSETS):
            for c in range(T.NCLASS):
                for d in range(T.NDIR):
                    for h in range(T.NH):
                        for b in range(T.NK):
                            x = s[a][c][d][h][b]
                            if b + 1 < T.NK:
                                y = s[a][c][d][h][b + 1]
                                if max(x, y) * 10_000 > T.MAX_S_STEP_K_E4 * min(x, y):
                                    errs.append("%s step between k buckets %d/%d of [%d][%d][%d][%d]: %d vs %d" % (sname, b, b + 1, a, c, d, h, x, y))
                            if h + 1 < T.NH:
                                y = s[a][c][d][h + 1][b]
                                if max(x, y) * 10_000 > T.MAX_S_STEP_H_E4 * min(x, y):
                                    errs.append("%s step between horizons %d/%d of [%d][%d][%d][..][%d]: %d vs %d" % (sname, h, h + 1, a, c, d, b, x, y))
    if not (0 < p["maxDzE4"] <= T.U16_MAX):
        errs.append("max_dz_e4 must be in (0, 65535]")
    if not (0 <= p["bucketMarginBps"] <= 5_000):
        errs.append("bucket_margin_bps above 5,000")
    if not (T.MIN_K_MARGIN_LP_BPS <= p["kMarginLpBps"] <= T.MAX_K_MARGIN_LP_BPS):
        errs.append("k_margin_lp_bps outside [%d, %d]" % (T.MIN_K_MARGIN_LP_BPS, T.MAX_K_MARGIN_LP_BPS))
    if not (0 <= p["marginBps"] <= T.U16_MAX):
        errs.append("margin_bps outside u16")
    if len(p["events"]) != T.MAX_EVENTS:
        errs.append("events must have 8 slots")
    for e in p["events"]:
        if not (0 <= e["addonBps"] <= T.U16_MAX and 0 <= e["assetMask"] <= 255):
            errs.append("event out of range: %r" % e)
    return errs


def table_entry(p, asset_idx, cls_idx, dir_idx, tau_s, k_lo_e4, k_hi_e4):
    """Format v2 logic::table_entry on integer keys: the horizon range (10 % of the boundary), the k
    range = [bucket(k_lo_e4), bucket(k_hi_e4)]; the largest m and the largest s over both ranges."""
    h0, h1 = C.bucket_range_int(max(tau_s, 0), p["horizonBoundsS"], p["bucketMarginBps"])
    b0, b1 = C.bucket_index_int(k_lo_e4, p["kBoundsE4"]), C.bucket_index_int(k_hi_e4, p["kBoundsE4"])
    m = s = 0
    for h in range(h0, h1 + 1):
        for b in range(b0, b1 + 1):
            m = max(m, p["pathMultE4"][asset_idx][cls_idx][dir_idx][h][b])
            s = max(s, p["smileE4"][asset_idx][cls_idx][dir_idx][h][b])
    return (h0, h1), (b0, b1), m, s


# ----------------------------------------------------------------------------- reference (MC v2 column)
def mc_reference(mc, family, d, tau_h, k, v):
    """The touch price the Monte Carlo v2 charged before lambda: 2 D(sigma s) max(1, m), its table rules."""
    edges = mc["k_edges"]
    kb = max(i for i in range(len(edges) - 1) if (edges[i] is not None and k >= edges[i]))
    if not (mc["k_sell"][0] <= k < mc["k_sell"][1]):
        return None
    if family == "to_monday":
        bk = next((str(i) for i, (lo, hi) in enumerate(mc["to_monday"]["buckets_h"]) if lo < tau_h <= hi), None)
        if bk is None:
            return None
        r = mc["to_monday"]["buckets"][bk][d]
        if not r["ok"][kb]:
            return None
        return 2.0 * d_close(d, k * v, v * r["s"][kb]) * max(1.0, r["m"][kb])
    hours = mc["horizon_hours"]
    names = sorted(mc["all"].keys(), key=lambda n: hours[n])
    lt = math.log(tau_h)
    order = sorted(names, key=lambda n: (abs(math.log(hours[n]) - lt), hours[n]))
    h1, h2 = order[0], order[1]
    r1, r2 = mc["all"][h1][d], mc["all"][h2][d]
    if not r1["ok"][kb]:
        return None
    p1 = 2.0 * d_close(d, k * v, v * r1["s"][kb]) * max(1.0, r1["m"][kb])
    l1, l2 = math.log(hours[h1]), math.log(hours[h2])
    if (lt - l1) * (lt - l2) < 0 and r2["ok"][kb]:
        p2 = 2.0 * d_close(d, k * v, v * r2["s"][kb]) * max(1.0, r2["m"][kb])
        w1 = abs(l2 - lt) / abs(l2 - l1)
        return w1 * p1 + (1.0 - w1) * p2
    return p1


def kgrid_reference(rows, panel, mc):
    out = {}
    for (a, f, d, hb, tg, kb), r in sorted(rows.items(), key=lambda kv: str(kv[0])):
        ref = mc_reference(mc, f if f == "to_monday" else "all", d, r["tau"], r["k"], r["v"])
        g = panel["kgrid"].get((a, f, d, hb, tg, kb))
        out["%s/%s/%s/%d/%d/%d" % (a, f, d, hb, tg, kb)] = {
            "p_touch": rnd(r["p"]), "reliable": r["rel"], "k_mean": rnd(r["k"]), "v_mean": rnd(r["v"]), "tau_h_mean": rnd(r["tau"]),
            "n": g["n"] if g else None, "mc_v2_touch": rnd(ref) if ref is not None else None}
    return out


# ----------------------------------------------------------------------------- outputs
def build_all(src_root=REPO):
    def path(rel):
        return os.path.join(src_root, rel)

    fit_blob = read_json(path(SOURCES["onchain_fit"]))
    events_in = read_json(path(SOURCES["events"]))["events"]
    mc = read_json(path(SOURCES["mc_v2"]))
    src_hashes = {rel: sha256_file(path(rel)) for rel in SOURCES.values()}
    params, cells, fallbacks, ev_rows, fmt, rows, panel = build_table(fit_blob, events_in)
    errs = validate_params(params)
    if errs:
        raise SystemExit("generated tables fail validate_tables (v2): %s" % "; ".join(errs[:5]))
    pts, sweep = C.evaluate(fmt, rows, panel["sig"])
    val = {"launch": C.summarise(pts), "sweep": C.summarise(sweep), "by_product": C.by_product(pts), "creation_p50": C.creation_rows(pts),
           "method": "c8.evaluate: the validation's points (cli/src/tables/validate.ts) priced with the float model and this table's v2 "
                     "lookup; ratio = 2 D* m (before lambda) / the bin's empirical touch rate; percentiles over reliable references"}
    if val["launch"]["below_reliable"] or val["sweep"]["below_reliable"]:
        raise SystemExit("a validation point prices below a reliable empirical touch rate")
    val = json.loads(json.dumps(val), parse_float=lambda x: rnd(float(x)))
    prov = {
        "spec": T.SPEC_ID, "format_version": T.FORMAT_VERSION, "generator": SOURCES["generator"], "generator_version": T.GENERATOR_VERSION,
        "sources": src_hashes, "fit_inputs": fit_blob["meta"]["inputs"], "fit_analysis": fit_blob["meta"]["analysis"],
        "fit_half_life_h": fit_blob["meta"]["half_life_h"], "crosscheck_vs_k_tables": fit_blob["crosscheck"]["max_abs_diff"],
        "params_borsh_len": TABLES_PARAMS_LEN, "params_borsh_sha256": hashlib.sha256(borsh_tables(params)).hexdigest(),
        "regenerate": "python3 -I research/calibration/onchain_fit.py && python3 -I research/calibration/to_tables.py",
    }
    return {
        "provenance": prov,
        "format": {"version": T.FORMAT_VERSION, "index_order": ["asset", "class", "direction", "horizon", "k"],
                   "assets": T.ASSET_INDEX, "classes": T.CLASSES, "directions": T.DIRS,
                   "class_rule": "to_monday iff end_ts rem_euclid %d == %d and end_ts - created_at <= %d" % (T.WEEK_S, T.MONDAY_OFFSET_S, T.CLASS_WINDOW_MAX_S),
                   "anchor": "s_anchor bilinear in (tau, k_e4) between kNodesE4 x hNodesS over anchorSmileE4, flat beyond the end nodes (docs/TABLES.md V2.12)",
                   "k": "floor(|ln(B/S)| x 1e4 / (sigma_hat sqrt(tau / 31,536,000)))", "spec": "docs/TABLES.md \"Format v2\""},
        "params": params,
        "launch": LAUNCH,
        "sigma_hat": fit_blob["meta"]["sigma_hat"],
        "events": ev_rows,
        "fallbacks": fallbacks,
        "cells": cells,
        "validation": val,
        "reference": {"kgrid": kgrid_reference(rows, panel, mc), "k_edges": [None if not math.isfinite(k) else k for k in T.K_EDGES],
                      "tau_groups_h": T.TAU_GROUPS_H, "class_families": T.CLASS_FAMILIES},
    }


def dump(obj):
    return json.dumps(obj, sort_keys=True, indent=1) + "\n"


def markdown(out):
    p = out["params"]
    hb_names = ["≤ 24 h", "24–60 h", "60 h–8 d", "> 8 d"]
    kb_names = ["≤ 0.5", "0.5–0.75", "0.75–1", "1–1.25", "1.25–1.5", "1.5–1.75", "1.75–2", "> 2"]
    v = out["validation"]
    L = ["# Pricing tables %s (format v2, generated)" % T.SPEC_ID, "",
         "Generated by `research/calibration/to_tables.py` v%s. Do not edit by hand: regenerate (docs/TABLES.md \"Format v2\")." % T.GENERATOR_VERSION, "",
         "- **Format v2 (revision 2.1):** `[asset][class][direction][horizon][k]`, k = |ln(B/S)| ÷ (σ̂·√(τ/yr)); class 1 = to-Monday (end_ts rem 604,800 = 345,600 and a window ≤ 8 d), 0 = other.",
         "- **Premium:** the dearer entry (m, s) over the horizon margin and the ±%d bps log-price k bracket; m steps along k ≤ %.1f×. **Anchor:** the anchor grid interpolated in (τ, k) between the nodes k = %s and τ = %s h (docs/TABLES.md V2.12–V2.14)." % (
             p["kMarginLpBps"], T.MAX_M_STEP_K_E4 / 1e4, " / ".join("%.3f" % (x / 1e4) for x in p["kNodesE4"]), " / ".join("%.1f" % (x / HOUR) for x in p["hNodesS"])),
         "- **update_tables params_hash (sha256 of the %d-byte Borsh):** `%s`." % (out["provenance"]["params_borsh_len"], out["provenance"]["params_borsh_sha256"]),
         "- **Golden vectors:** `tables/launch-v2.golden.json` (`research/calibration/golden_v2.py`).", "",
         "## Scalars", "", "| Field | Value |", "|---|---|",
         "| ewma_half_life_s | %d (%d h) |" % (p["ewmaHalfLifeS"], p["ewmaHalfLifeS"] // HOUR),
         "| horizon_bounds_s | %s |" % ", ".join(str(x) for x in p["horizonBoundsS"]),
         "| k_bounds_e4 | %s |" % ", ".join(str(x) for x in p["kBoundsE4"]),
         "| margin_bps (λ) | %d |" % p["marginBps"], "| gas_usdc | %d |" % p["gasUsdc"], "| max_dz_e4 | %d |" % p["maxDzE4"],
         "| bucket_margin_bps (horizon) | %d |" % p["bucketMarginBps"], "| k_margin_lp_bps (k) | %d |" % p["kMarginLpBps"], "",
         "## Events", "", "| Print (UTC) | Kind | Assets | add-on (bps of cover) | Verified |", "|---|---|---|---|---|"]
    for e in out["events"]:
        L.append("| %s | %s | %s | %d | %s |" % (e["utc"], e["kind"], ", ".join(e["assets"]), e["addon_bps"], "yes" if e["verified"] else "**no**"))
    L += ["", "## Validation (float model, the validation's points)", "",
          "Ratio = 2·D*·m (before λ) ÷ the bin's empirical touch rate; percentiles over sellable points with a reliable reference.", "",
          "| Set | median | p25 | p75 | p90 | worst margin after λ | below reliable | below thin (after λ) |", "|---|---|---|---|---|---|---|---|"]
    for name in ("launch", "sweep"):
        s = v[name]
        L.append("| %s | %.3f | %.3f | %.3f | %.3f | %+.1f %% | %d | %d (%d) |" % (name, s["median"], s["p25"], s["p75"], s["p90"], 100 * s["worst_margin_after_lambda"], s["below_reliable"], s["below_thin"], s["below_thin_after_lambda"]))
    L += ["", "| Launch product | median ratio | min |", "|---|---|---|"]
    for k_, s in sorted(v["by_product"].items()):
        L.append("| %s | %.3f | %.3f |" % (k_, s["median"], s["min"]))
    L += ["", "## m / s by horizon (rows) and k (columns)", "",
          "Cell: path multiplier m / premium smile s / anchor node smile a; ‡ empty cell (dearer neighbour × %.2f); ↑ m raised by the m-step bound. Asset 3 (unused) is the element-wise maximum." % T.FALLBACK_BUFFER, ""]
    up = {(c["asset"], c["class"], c["direction"], c["hb"], c["kb"]) for c in out["cells"] if "m_step_from_m_e4" in c}
    fb = {(f["asset"], f["class"], f["direction"], f["hb"], f["kb"]) for f in out["fallbacks"]}
    for a in T.ASSETS:
        for ci, c in enumerate(T.CLASSES):
            for di, d in enumerate(T.DIRS):
                L += ["**%s %s %s** (`[%d][%d][%d]`)" % (a, c, d, T.ASSET_INDEX[a], ci, di), "", "| horizon \\ k | %s |" % " | ".join(kb_names), "|---|" + "---|" * T.NK]
                for hb in range(T.NH):
                    ai = T.ASSET_INDEX[a]
                    cellsx = ["%.3f / %.3f / %.3f%s%s" % (p["pathMultE4"][ai][ci][di][hb][b] / 1e4, p["smileE4"][ai][ci][di][hb][b] / 1e4, p["anchorSmileE4"][ai][ci][di][hb][b] / 1e4,
                                                       " ‡" if (a, c, d, hb, b) in fb else "", " ↑" if (a, c, d, hb, b) in up else "") for b in range(T.NK)]
                    L.append("| %s | %s |" % (hb_names[hb], " | ".join(cellsx)))
                L.append("")
    rows = sorted([c for c in out["cells"] if c["source"] == "fit" and c.get("ratio")], key=lambda c: c["ratio"])
    L += ["## Historical check per cell (lowest 12)", "", "Every historical pair the cell would have sold at its own entry: Σ 2·D*·m ÷ Σ touches.", "",
          "| Cell | n | touch rate | ratio | anchor ΣD ÷ closes | binding |", "|---|---|---|---|---|---|"]
    for c in rows[:12]:
        L.append("| %s %s %s h%d k%d | %d | %.2f %% | %.3f | %s | %s |" % (c["asset"], c["class"], c["direction"], c["hb"], c["kb"], c["n"], 100 * (c["p_touch"] or 0), c["ratio"], c["anchor_bias"], c["binding"]))
    L += ["", "%d cells fitted, %d filled from a neighbour (the to-Monday class beyond 8 days, which no to-Monday window reaches)." % (len(out["cells"]) - len(out["fallbacks"]), len(out["fallbacks"])), "",
          "## Provenance", "", "| Source | sha256 |", "|---|---|"]
    for rel, h in sorted(out["provenance"]["sources"].items()):
        L.append("| `%s` | `%s` |" % (rel, h))
    xc = out["provenance"]["crosscheck_vs_k_tables"]
    L += ["", "Refit inputs (Binance caches, git-ignored): " + ", ".join("`%s` %s…" % (k, v_[:16]) for k, v_ in sorted(out["provenance"]["fit_inputs"]["caches"].items())),
          "", "Refit vs `k_tables.json` (all 24 h / 52 h, pooled): max |Δp_touch| %.1e, |Δm| %.1e, |Δs| %.1e." % (xc["p_touch"], xc["m"], xc["s"]), ""]
    return "\n".join(L)


def snapshot_mc():
    src = os.path.join(REPO, "research/montecarlo/data/cache/fitted_tables.json")
    with open(src, "rb") as f:
        raw = f.read()
    blob = json.loads(raw)
    t = blob["tables"]

    def keep(r):
        return {k: r[k] for k in ("s", "m", "ok", "touch_raw", "close_raw")}

    full = t["folds"]["full"]
    out = {
        "$comment": "Snapshot of the Monte Carlo v2 pricing tables (research/montecarlo/airbag_mc/tables.py, 'full' fold: every week of the sample), the 'Monte Carlo v2 assumptions' the table validation compares against. The source cache is git-ignored (research/**/data/); regenerate it with research/montecarlo/run_v2.py, then re-snapshot with research/calibration/to_tables.py --snapshot-mc. The MC prices with s and max(1, m) per class x horizon x direction x k bucket, sigma_hat at the calibration's per-horizon half-life (tables.py HL_FOR_HORIZON / TM_HL).",
        "source": "research/montecarlo/data/cache/fitted_tables.json",
        "source_sha256": hashlib.sha256(raw).hexdigest(),
        "cache_key": blob["key"],
        "k_edges": t["k_edges"],
        "rule": t["rule"],
        "half_life_h": {"1h": 2, "2h": 4, "4h": 8, "24h": 48, "52h": 48, "7d": 1080, "30d": 1080},
        "horizon_hours": {"1h": 1, "2h": 2, "4h": 4, "24h": 24, "52h": 52, "7d": 168, "30d": 720},
        "k_sell": [0.25, 2.33],
        "all": {h: {d: keep(full["all"][h][d]) for d in ("down", "up")} for h in full["all"]},
        "weekend": {h: {d: keep(full["weekend"][h][d]) for d in ("down", "up")} for h in full["weekend"]},
        "to_monday": {"buckets_h": t["to_monday"]["buckets_h"], "half_life_h": t["to_monday"]["half_life_h"],
                      "buckets": {b: {d: keep(t["to_monday"]["folds"]["full"][b][d]) for d in ("down", "up")} for b in t["to_monday"]["folds"]["full"]}},
    }
    with open(os.path.join(REPO, SOURCES["mc_v2"]), "w") as f:
        f.write(json.dumps(out, sort_keys=True, indent=1) + "\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="regenerate in memory and compare with the committed outputs")
    ap.add_argument("--out-dir", default=OUT_DIR)
    ap.add_argument("--snapshot-mc", action="store_true")
    a = ap.parse_args()
    if a.snapshot_mc:
        snapshot_mc()
        return 0
    out = build_all()
    files = {JSON_OUT: dump(out), MD_OUT: markdown(out)}
    if a.check:
        bad = []
        for n, body in files.items():
            p = os.path.join(a.out_dir, n)
            if not os.path.exists(p):
                bad.append(n)
                continue
            with open(p) as f:
                if f.read() != body:
                    bad.append(n)
        print("check: %s" % ("identical" if not bad else "DIFFERENT: " + ", ".join(bad)))
        return 1 if bad else 0
    os.makedirs(a.out_dir, exist_ok=True)
    for n, body in files.items():
        with open(os.path.join(a.out_dir, n + ".tmp"), "w") as f:
            f.write(body)
        os.replace(os.path.join(a.out_dir, n + ".tmp"), os.path.join(a.out_dir, n))
    v = out["validation"]
    print("%s: %d cells, %d fallbacks, %d B Borsh (sha256 %s…); launch median %.3f p90 %.3f, sweep median %.3f; below reliable %d / %d" % (
        JSON_OUT, len(out["cells"]), len(out["fallbacks"]), out["provenance"]["params_borsh_len"], out["provenance"]["params_borsh_sha256"][:16],
        v["launch"]["median"], v["launch"]["p90"], v["sweep"]["median"], v["launch"]["below_reliable"], v["sweep"]["below_reliable"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
