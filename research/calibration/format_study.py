#!/usr/bin/env python3
"""Format study: how much each candidate on-chain TablesParams format over-prices.

    python3 -I format_study.py                 # all formats -> out/format_study.json (~6-10 min)
    python3 -I format_study.py --formats A,B6  # a subset (exploration; not written unless --out)

Measurement only (research/calibration/FORMAT_STUDY.md).  It does not touch the program,
the SDK or the v1 tables (now archive/launch-v1/).  For each candidate format it

  1. builds the table the generator would build (to_tables.py's policy, generalised to the
     format's keys): m covers every reliable sub-bin (own, else pooled) and every reliable
     k-bin point at sigma_bar and the asset's sigma_hat p10/p50/p90, the thin-cell loading
     1.40/1.30, the GBM floor for up barriers and the format's m floor; s minimises the
     cell's price / empirical ratio among the s that keep >= 50 % of its best volume;
     empty cells take the dearer neighbour x 1.25;
  2. prices the validation's own points (cli/src/tables/validate.ts: every Recoverable-first
     rung at creation and over its sellable life, the ladders' last 66 h on the endgame
     table, and a sweep of every k bin x tau group) with the driftless-GBM D* and the
     format's lookup, dearer neighbour within 10 % of every boundary included, and compares
     model = 2 D* m (before lambda) with the bin's empirical touch rate.

Formats:
  A    the retired launch-v1 / launch-v1-universal (read from archive/launch-v1/, not rebuilt);
  Bn   distance axis keyed by k = |ln B/S| / (sigma_hat sqrt tau), n buckets;
  Cn   Bn plus a class axis {to-Monday, other} (no endgame table roll);
  Dn   distance axis keyed by D0 = D*(s = 1), the gate's anchor before the smile;
  E    the best of B-D with m allowed down to 1/(1 + lambda) (the self-sandwich floor);
  F    the best of B-D with a sigma_hat half-life per horizon bucket.
"""

import argparse
import json
import math
import os
import site
import sys
import time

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
import onchain_fit as OF  # noqa: E402
import c8 as C  # noqa: E402
from c8 import (BAND, HOUR, K_EDGES, LAM, NJ, NKB, S_GRID, YEAR_S, Format, by_product, bucket_of, cls_for, creation_rows,  # noqa: E402,F401
                evaluate, k_bin, price, ref_for, reference_rows, reliable, summarise, tau_bin)
from airbag_calib import binance, cells, common, gbm, vol, windows  # noqa: E402

OUT_PATH = os.path.join(common.OUT, "format_study.json")
STUDY_VERSION = "1.0.0"
# D0 = D(sigma_hat, s = 1) fine bins (D formats are unions of these)
D0_EDGES = [0.0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.075, 0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.45, 1.0001]
ND0 = len(D0_EDGES) - 1
M_FLOOR_E = 1.0 / (1.0 + LAM)           # pi >= amount_in needs m (1 + lambda) >= 1 when p_bar >= D*

FORMATS = {
    "B4": {"axis": "k", "bounds": [0.75, 1.25, 1.75, 99.0]},
    "B6": {"axis": "k", "bounds": [0.5, 0.75, 1.0, 1.5, 2.0, 99.0]},
    "B8": {"axis": "k", "bounds": [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 99.0]},
    "C6": {"axis": "k", "bounds": [0.5, 0.75, 1.0, 1.5, 2.0, 99.0], "class": True},
    "C8": {"axis": "k", "bounds": [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 99.0], "class": True},
    "D6": {"axis": "d0", "bounds": [0.02, 0.05, 0.10, 0.20, 0.35, 1.0001]},
    "D8": {"axis": "d0", "bounds": [0.02, 0.03, 0.05, 0.075, 0.10, 0.15, 0.25, 1.0001]},
    # B8 with the program's current dearer-entry rule (10 % of the boundary value) on the k axis
    "B8r": {"axis": "k", "bounds": [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 99.0], "margin": "relative", "map": "B8"},
}
# Format v1 (the retired launch-v1*, the baseline A): distance buckets and the two family variants that
# shared them.  Kept here so the study stays reproducible after v1 is retired.
V1_DISTANCE_BOUNDS_BPS = [300, 700, 1_400, 10_000]
V1_VARIANTS = {
    "launch": [["to_monday"], ["to_monday"], ["all", "weekday"], ["all"]],
    "universal": [["to_monday", "weekday"], ["to_monday", "weekday"], ["all", "weekday", "to_monday"], ["all"]],
}
# Dearer entry on a k / D0 axis: c8.MARGIN_LP (+-10 bps of log-price).  The class formats use
# tablespec.CLASS_FAMILIES.


def families_for(spec):
    return None if spec.get("class") else V1_VARIANTS


# F: the calibration's QLIKE map (out/halflife.json) per horizon bucket
F_HL = [24, 48, 1080, 1080]


def log(msg):
    print("[%s] %s" % (time.strftime("%H:%M:%S"), msg), flush=True)


def d0_bin(d0):
    return np.clip(np.searchsorted(np.array(D0_EDGES), d0, side="right") - 1, 0, ND0 - 1)


# ----------------------------------------------------------------------------- panel
def build_panel(hl_by_hb, log=log):
    """Sufficient statistics keyed (asset, family, dir, hb, tg, kb, d0b) on the s grid, the
    k-bin empirical reference, cell coverage for every k / D0 format, sigma_hat levels."""
    t0 = time.time()
    hls = sorted(set(hl_by_hb))
    assets = {}
    for a in T.ASSETS:
        A = OF.Asset(a, hls[0])
        r5 = vol.five_minute_returns(binance.load_cache(common.ASSETS[a]["binance"])["c"])
        A.vs = {hl: (A.v if hl == hls[0] else vol.ewma_var_per_minute(r5, hl, cells.EWMA_WARMUP_DAYS * 288)) for hl in hls}
        assets[a] = A
    m0 = next(iter(assets.values())).m0
    nh = min(A.agg.nh for A in assets.values())
    kA = (common.utc_minute(cells.ANALYSIS_START) - m0) // 60
    how, cw = OF.calendar(m0, nh)
    stats, kgrid, cover, sig = {}, {}, {}, {}
    fmt_maps = {}
    for name, f in FORMATS.items():
        if "map" in f:
            continue
        b = f["bounds"]
        if f["axis"] == "k":
            # stats bins k in [K_EDGES[kb], K_EDGES[kb+1]); a k bucket is a union of whole bins
            fmt_maps[name] = ("kb", np.array([bucket_of(0.5 * (K_EDGES[i] + min(K_EDGES[i + 1], 99.0)), b) for i in range(NKB)]))
        else:
            fmt_maps[name] = ("d0b", np.array([bucket_of(0.5 * (D0_EDGES[i] + D0_EDGES[i + 1]), b) for i in range(ND0)]))
    for a, A in assets.items():
        for fam in OF.FAMILIES:
            o = observations(A, fam, kA, nh, how, cw, hl_by_hb)
            if len(o["x"]) == 0:
                continue
            key = ((((((o["dir"].astype(np.int64) * T.NH + o["hb"]) * 8 + o["tg"]) * NKB + o["kb"]) * ND0) + o["d0b"]))
            order = np.argsort(key, kind="stable")
            ks = key[order]
            bnd = np.flatnonzero(np.diff(ks)) + 1
            for i0, i1 in zip(np.concatenate([[0], bnd]), np.concatenate([bnd, [len(ks)]])):
                idx = order[i0:i1]
                q = OF.take(o, idx)
                di, hb, tg, kb, d0b = int(q["dir"][0]), int(q["hb"][0]), int(q["tg"][0]), int(q["kb"][0]), int(q["d0b"][0])
                if not (1 <= kb <= 10):
                    continue
                g = OF.grid_sums(T.DIRS[di], q)
                if g["n"].sum() == 0:
                    continue
                g = {k_: np.asarray(v_, dtype=np.float64) for k_, v_ in g.items()}
                g["all_n"] = float(len(idx))
                g["all_ni"] = OF.coverage_indep(q["start"], q["tau"])
                stats[(a, fam, T.DIRS[di], hb, tg, kb, d0b)] = g
            # k-bin reference over every pair (any distance)
            kk = (((o["dir"].astype(np.int64) * T.NH + o["hb"]) * 8 + o["tg"]) * NKB + o["kb"])
            for v_ in np.unique(kk):
                m = kk == v_
                rest, kb = divmod(int(v_), NKB)
                rest, tg = divmod(rest, 8)
                di, hb = divmod(rest, T.NH)
                kgrid[(a, fam, T.DIRS[di], hb, tg, kb)] = {
                    "n": int(m.sum()), "t": int(o["touch"][m].sum()), "c": int(o["close"][m].sum()),
                    "ni": OF.coverage_indep(o["start"][m], o["tau"][m]),
                    "sk": float((o["x"][m] / o["vv"][m]).sum()), "sv": float(o["vv"][m].sum()), "st": float(o["tau"][m].astype(np.float64).sum())}
            # cell coverage (n_indep over the cell's windows) per format and per the distance key
            for fname, (field, mp) in list(fmt_maps.items()) + [("dist", ("db", None))]:
                b = o[field] if mp is None else mp[o[field]]
                ck = (o["dir"].astype(np.int64) * T.NH + o["hb"]) * 16 + b
                for v_ in np.unique(ck):
                    m = ck == v_
                    rest, bb = divmod(int(v_), 16)
                    di, hb = divmod(rest, T.NH)
                    cover[(fname, a, fam, T.DIRS[di], hb, bb)] = (float(m.sum()), OF.coverage_indep(o["start"][m], o["tau"][m]))
            log("  panel %s %s: %d pairs (%.0f s)" % (a, fam, len(o["x"]), time.time() - t0))
        k = np.arange(kA, nh)
        sig[a] = {"p10": float(np.percentile(np.sqrt(A.vs[hl_by_hb[1]][k * 12 - 1] * 525_600.0), 10)),
                  "p50": float(np.percentile(np.sqrt(A.vs[hl_by_hb[1]][k * 12 - 1] * 525_600.0), 50)),
                  "p90": float(np.percentile(np.sqrt(A.vs[hl_by_hb[1]][k * 12 - 1] * 525_600.0), 90))}
        sig[a]["by_hb"] = [{q: float(np.percentile(np.sqrt(A.vs[hl][k * 12 - 1] * 525_600.0), p)) for q, p in (("p10", 10), ("p50", 50), ("p90", 90))} for hl in hl_by_hb]
    return {"stats": stats, "kgrid": kgrid, "cover": cover, "sig": sig, "fmt_maps": fmt_maps, "hl_by_hb": hl_by_hb}


def cached_panel(hl_by_hb, path):
    import pickle
    if path and os.path.exists(path):
        with open(path, "rb") as f:
            p = pickle.load(f)
        if p.get("hl_by_hb") == list(hl_by_hb):
            return p
    p = build_panel(list(hl_by_hb))
    if path:
        with open(path, "wb") as f:
            pickle.dump(p, f)
    return p


def observations(A, family, kA, nh, how, cw, hl_by_hb):
    """onchain_fit.observations with sigma_hat chosen per horizon bucket and a D0 bin."""
    cols = {c: [] for c in ("dir", "hb", "db", "tg", "kb", "d0b", "tau", "start", "vv", "x", "touch", "close")}
    lo_k, hi_k = T.K_PREFILTER
    for tau in T.FAMILY_TAUS_H[family]:
        hb = OF.hb_of_tau(tau)
        tg = OF.tg_of_tau(hb, tau)
        k = OF.window_starts(family, tau, kA, nh, how, cw)
        if len(k) == 0:
            continue
        w = A.agg.windows(k, tau)
        vv = np.sqrt(A.vs[hl_by_hb[hb]][k * 12 - 1] * tau * 60.0)
        valid = w["valid"] & np.isfinite(vv) & (vv > 0)
        k, vv = k[valid], vv[valid]
        S0, minL, maxH, CT = w["S0"][valid], w["minL"][valid], w["maxH"][valid], w["CT"][valid]
        kk = OF.X[None, :] / vv[:, None]
        ii, jj = np.nonzero((kk >= lo_k) & (kk <= hi_k))
        if len(ii) == 0:
            continue
        xs = OF.X[jj]
        for di, d in enumerate(T.DIRS):
            if d == "down":
                thr = S0[ii] * np.exp(-xs)
                touch, close, z = minL[ii] <= thr, CT[ii] <= thr, -np.expm1(-xs)
            else:
                thr = S0[ii] * np.exp(xs)
                touch, close, z = maxH[ii] >= thr, CT[ii] >= thr, np.expm1(xs)
            d0 = OF.d_close(d, xs, vv[ii])
            cols["dir"].append(np.full(len(ii), di, np.int8))
            cols["hb"].append(np.full(len(ii), hb, np.int8))
            cols["db"].append(OF.bucket_index(np.floor(z * 10_000.0 + 1e-9), V1_DISTANCE_BOUNDS_BPS).astype(np.int8))
            cols["tg"].append(np.full(len(ii), tg, np.int8))
            cols["kb"].append(np.clip(np.searchsorted(K_EDGES, kk[ii, jj], side="right") - 1, 0, NKB - 1).astype(np.int8))
            cols["d0b"].append(d0_bin(d0).astype(np.int8))
            cols["tau"].append(np.full(len(ii), tau, np.int16))
            cols["start"].append(k[ii].astype(np.int32))
            cols["vv"].append(vv[ii])
            cols["x"].append(xs)
            cols["touch"].append(touch.astype(np.int8))
            cols["close"].append(close.astype(np.int8))
    return {c: (np.concatenate(v) if v else np.zeros(0)) for c, v in cols.items()}


# ----------------------------------------------------------------------------- empirical reference
# ----------------------------------------------------------------------------- table fitting (k / D0 formats)
# The retired v1 tables (format v1 was retired in phase 2: no product code reads them). They were
# never committed under tables/, so they are kept, byte-identical and gzipped, in
# research/calibration/archive/launch-v1/ for this baseline only (FORMAT_STUDY.md, "Reproduce").
V1_ARCHIVE = os.path.join(REPO, "research", "calibration", "archive", "launch-v1")


def read_v1(name):
    import gzip
    with gzip.open(os.path.join(V1_ARCHIVE, name + ".gz"), "rt") as f:
        return json.load(f)


class Baseline(object):
    """Format A: the retired launch-v1{,-universal}.json (archive/launch-v1/), priced with the v1 lookup."""
    name = "A"

    def __init__(self):
        self.params = {"launch": read_v1("launch-v1.json")["params"],
                       "universal": read_v1("launch-v1-universal.json")["params"]}
        self.classes = ["launch", "universal"]
        self.families = V1_VARIANTS
        self.class_axis = False
        self.m_floor = 1.0

    def entry(self, cls, a, d, tau_s, k, v, dist_bps):
        p = self.params[cls]
        h0, h1 = C.bucket_range_int(max(tau_s, 0), p["horizonBoundsS"], p["bucketMarginBps"])
        d0, d1 = C.bucket_range_int(dist_bps, p["distanceBoundsBps"], p["bucketMarginBps"])
        m = s = 0
        for h in range(h0, h1 + 1):
            for q in range(d0, d1 + 1):
                m = max(m, p["pathMultE4"][T.ASSET_INDEX[a]][T.DIRS.index(d)][h][q])
                s = max(s, p["smileE4"][T.ASSET_INDEX[a]][T.DIRS.index(d)][h][q])
        return m, s


# ----------------------------------------------------------------------------- the validation's points
def run_format(fmt, rows, sig):
    pts, sweep = evaluate(fmt, rows, sig)
    return {"launch": summarise(pts), "sweep": summarise(sweep), "by_product": by_product(pts), "creation_p50": creation_rows(pts),
            "launch_points": pts, "m_below_1_cells": sum(1 for e in getattr(fmt, "table", {}).values() if e["m_e4"] < 10_000),
            "cells": len(getattr(fmt, "table", {})) or None}


def crosscheck_baseline(res_a):
    """Format A's launch points against the v1 WASM validation report (archive/launch-v1/launch-v1.validation.json)."""
    rep = read_v1("launch-v1.validation.json")
    wasm = {}
    for p in rep["launch"]:
        if p["kind"] == "launch-life" and p["sellable"] and p["ratio"] is not None:
            wasm[(p["product"].replace(" (endgame)", " endgame"), p["bin"])] = p["ratio"]
    diffs = []
    for p in res_a["launch_points"]:
        if p["kind"] != "life" or not p["sellable"] or p["ratio"] is None:
            continue
        hb, tg, kb = p["bin"]
        key = (p["product"], "h%d tg%d k%s" % (hb, tg, T.K_EDGES[kb] if T.K_EDGES[kb] != int(T.K_EDGES[kb]) else int(T.K_EDGES[kb])))
        if key in wasm:
            diffs.append(abs(wasm[key] - p["ratio"]))
    return {"matched_points": len(diffs), "wasm_points": len(wasm), "max_abs_ratio_diff": max(diffs) if diffs else None}


def strip(res):
    return {k: v for k, v in res.items() if k != "launch_points"}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--formats", default="A,B4,B6,B8,B8r,C6,C8,D6,D8,E,F")
    ap.add_argument("--out", default=None)
    ap.add_argument("--panel-cache", default=None, help="pickle the panels here (exploration speed-up)")
    a = ap.parse_args()
    want = a.formats.split(",")
    t0 = time.time()
    out = {"meta": {"version": STUDY_VERSION, "lambda": LAM, "half_life_h": T.HALF_LIFE_H, "horizon_bounds_h": T.HORIZON_BOUNDS_H,
                    "formats": FORMATS, "d0_edges": D0_EDGES, "m_floor_E": M_FLOOR_E, "f_half_life_h": F_HL,
                    "definitions": {"ratio": "model (2 D* m, before lambda) / empirical touch rate of the point's k bin x tau group",
                                    "points": "cli/src/tables/validate.ts: launch rungs at creation (sigma_hat p10/p50/p90, factory placement, bin-mean basis) and over their sellable life (incl. the ladders' last 66 h), and a sweep of every k bin of every asset/direction/family, each once",
                                    "reliable": ">= 30 independent windows and >= 10 effective touches and closes; else thin"}},
           "results": {}}
    panel = cached_panel([T.HALF_LIFE_H] * T.NH, a.panel_cache)
    rows = reference_rows(panel)
    sig = panel["sig"]
    out["meta"]["sigma_hat"] = sig
    results = {}
    if "A" in want:
        res = run_format(Baseline(), rows, sig)
        out["meta"]["baseline_vs_wasm_validation"] = crosscheck_baseline(res)
        results["A"] = res
        log("A: launch median %.3f sweep median %.3f; vs WASM %s" % (res["launch"]["median"], res["sweep"]["median"], out["meta"]["baseline_vs_wasm_validation"]))
    for name in [n for n in FORMATS if n in want]:
        fmt = Format(name, FORMATS[name], panel, families=families_for(FORMATS[name]))
        fmt.fit(rows)
        results[name] = run_format(fmt, rows, sig)
        log("%s: launch median %.3f p90 %.3f | sweep median %.3f | below reliable %d/%d | worst after lambda %+.3f" % (
            name, results[name]["launch"]["median"], results[name]["launch"]["p90"], results[name]["sweep"]["median"],
            results[name]["launch"]["below_reliable"], results[name]["sweep"]["below_reliable"], results[name]["launch"]["worst_margin_after_lambda"]))
    cands = [n for n in FORMATS if n in results and n != "B8r"]
    best = min(cands, key=lambda n: (results[n]["launch"]["below_reliable"] + results[n]["sweep"]["below_reliable"], results[n]["launch"]["median"])) if cands else None
    out["meta"]["best_of_B_D"] = best
    if best and "E" in want:
        fmt = Format("E", dict(FORMATS[best], map=best), panel, m_floor=M_FLOOR_E, families=families_for(FORMATS[best]))
        fmt.fit(rows)
        results["E"] = run_format(fmt, rows, sig)
        results["E"]["based_on"] = best
        results["E"]["m_floor"] = M_FLOOR_E
        log("E (%s, m >= %.4f): launch median %.3f sweep median %.3f" % (best, M_FLOOR_E, results["E"]["launch"]["median"], results["E"]["sweep"]["median"]))
    if best and "F" in want:
        panel_f = cached_panel(F_HL, a.panel_cache and a.panel_cache + ".f")
        rows_f = reference_rows(panel_f)
        fmt = Format(best, FORMATS[best], panel_f, families=families_for(FORMATS[best]))
        fmt.fit(rows_f)
        results["F"] = run_format(fmt, rows_f, panel_f["sig"])
        results["F"]["based_on"] = best
        results["F"]["half_life_h_by_hb"] = F_HL
        log("F (%s, HL %s): launch median %.3f sweep median %.3f" % (best, F_HL, results["F"]["launch"]["median"], results["F"]["sweep"]["median"]))
    out["results"] = {k: strip(v) for k, v in results.items()}
    out["meta"]["seconds"] = round(time.time() - t0)
    path = a.out or (OUT_PATH if a.formats == ap.get_default("formats") else None)
    if path:
        with open(path + ".tmp", "w") as f:
            json.dump(out, f, sort_keys=True, indent=1, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o))
            f.write("\n")
        os.replace(path + ".tmp", path)
        log("wrote %s" % path)
    print(json.dumps({k: {"launch": v["launch"], "sweep": v["sweep"]} for k, v in out["results"].items()}, indent=1))


if __name__ == "__main__":
    main()
