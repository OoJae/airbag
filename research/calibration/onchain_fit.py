#!/usr/bin/env python3
"""Sufficient statistics of the calibration's s / m estimators at the format-v2 table's keys.

    python3 -I onchain_fit.py              # writes out/onchain_fit.json (about 75 s from the cached data)
    python3 -I onchain_fit.py --check      # re-run and compare with the committed file

Format v2 (docs/TABLES.md "Format v2") keys TablesParams by asset x class x direction x
horizon bucket x k bucket, k = |ln(B/S)| / (sigma_hat sqrt(tau / year)), with ONE EWMA
half-life.  The calibration's estimators are re-run here on the same Binance 1-minute caches
(data/cache, SHA-256 verified by run.py) with:

  sigma_hat  the calibration's EWMA of 5-minute returns (airbag_calib.vol) at the table's
             half-life (tablespec.HALF_LIFE_H) for every horizon;
  windows    hour-aligned, S0 = open of the first minute, touch over minutes t0+1 .. T-1
             (the 30 s wait), close = the price at T (calibration windows.HourlyAgg), in three
             families (tablespec.FAMILY_TAUS_H): to_monday, weekday, all (the classes are
             unions of families, tablespec.CLASS_FAMILIES);
  barriers   a log-distance grid (tablespec.X_GRID), keyed by horizon bucket, tau group and
             the calibration's k bin (k buckets are unions of k bins);
  sellable   at each s of tablespec.S_GRID_E4, only the pairs whose anchor D(sigma_hat s)
             lies in the 1 %-35 % sales band.

For every key (asset, family, direction, horizon bucket, tau group, k bin) and every s it
records n, touches, closes, sum D(sigma_hat s) and (up) the GBM touch sum: everything
to_tables.py needs for the point s (sum D = closes), m (touches / 2 sum D, the calibration's
m_anchor) and the coverage of any sub-bin at any s, without the raw data.  Also: calendar
coverage per k-bucket cell (the thin-cell rule), per-k-bin empirical rates over every pair
(the validation's reference), sigma_hat quantiles per asset, and a cross-check that the same
code reproduces out/k_tables.json for the "all" 24 h / 52 h rows (computed at their own 48 h
half-life).

Deterministic: no randomness; `meta.generated_utc` / `meta.seconds` are the only clock
fields (ignored by --check).
"""

import argparse
import datetime as dt
import hashlib
import json
import os
import site
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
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
from airbag_calib import binance, cells, common, gbm, ktables, vol, windows  # noqa: E402

OUT_PATH = os.path.join(common.OUT, "onchain_fit.json")
K_EDGES = np.array(T.K_EDGES)
NKB = len(K_EDGES) - 1
X = np.array(T.X_GRID)
FAMILIES = ["to_monday", "weekday", "all"]


def log(msg):
    print("[%s] %s" % (time.strftime("%H:%M:%S"), msg), flush=True)


def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def bucket_index(value, bounds):
    """airbag_guard::pricing::bucket_index: first bound >= value, else the last bucket."""
    b = np.asarray(bounds)
    i = np.searchsorted(b, value, side="left")
    return np.minimum(i, len(b) - 1)


def hb_of_tau(tau_h):
    return int(bucket_index(np.array([tau_h * T.HOUR]), T.HORIZON_BOUNDS_S)[0])


def tg_of_tau(hb, tau_h):
    for i, (lo, hi) in enumerate(T.TAU_GROUPS_H[hb]):
        if lo < tau_h <= hi:
            return i
    raise ValueError("tau %s outside horizon bucket %d groups" % (tau_h, hb))


def d_close(direction, x, v):
    """Driftless-GBM close-beyond: down Phi(-x/v + v/2), up Phi(-x/v - v/2) (airbag_math digital_below/above)."""
    with np.errstate(divide="ignore", invalid="ignore"):
        if direction == "down":
            return gbm.norm_cdf(-x / v + 0.5 * v)
        return gbm.norm_cdf(-x / v - 0.5 * v)


# ----------------------------------------------------------------------------- data
class Asset(object):
    def __init__(self, name, half_life_h):
        sym = common.ASSETS[name]["binance"]
        d = binance.load_cache(sym)
        self.name = name
        self.m0 = d["m0"]
        self.agg = windows.HourlyAgg(d["o"], d["h"], d["l"], d["c"], d["m0"])
        r5 = vol.five_minute_returns(d["c"])
        self.v = vol.ewma_var_per_minute(r5, half_life_h, cells.EWMA_WARMUP_DAYS * 288)
        # the cross-check reproduces the calibration's 24 h / 52 h rows, whose half-life is 48 h
        self.v48 = self.v if half_life_h == 48 else vol.ewma_var_per_minute(r5, 48, cells.EWMA_WARMUP_DAYS * 288)
        self.cache_path = os.path.join(binance.CACHE_DIR, "%s_1m.npz" % sym)


def calendar(m0, nh):
    abs_hour = m0 // 60 + np.arange(nh)
    how = (((abs_hour // 24) + 3) % 7) * 24 + abs_hour % 24        # Mon 00:00 = 0 (1970-01-01 was a Thursday)
    weekend = (how >= cells.WEEKEND_START_HOW).astype(np.int64)
    cw = np.concatenate([[0], np.cumsum(weekend)])
    return how, cw


def window_starts(family, tau, kA, nh, how, cw):
    if family == "to_monday":
        k = np.flatnonzero(how == (168 - tau) % 168)
        return k[(k >= kA) & (k + tau <= nh)]
    k = np.arange(kA, nh - tau + 1, T.family_stride_h(family, tau))
    if family == "weekday":
        k = k[(cw[k + tau] - cw[k]) == 0]
    return k


def observations(A, family, kA, nh, how, cw):
    """Every (window, barrier, direction) pair of one family with k in the prefilter range."""
    cols = {c: [] for c in ("dir", "hb", "tg", "kb", "tau", "start", "vv", "x", "touch", "close")}
    lo_k, hi_k = T.K_PREFILTER
    for tau in T.FAMILY_TAUS_H[family]:
        hb = hb_of_tau(tau)
        tg = tg_of_tau(hb, tau)
        k = window_starts(family, tau, kA, nh, how, cw)
        if len(k) == 0:
            continue
        w = A.agg.windows(k, tau)
        vpm = A.v[k * 12 - 1]                                       # calibration vol.sigma_at (no look-ahead)
        vv = np.sqrt(vpm * tau * 60.0)
        valid = w["valid"] & np.isfinite(vv) & (vv > 0)
        k, vv = k[valid], vv[valid]
        S0, minL, maxH, CT = w["S0"][valid], w["minL"][valid], w["maxH"][valid], w["CT"][valid]
        kk = X[None, :] / vv[:, None]
        keep = (kk >= lo_k) & (kk <= hi_k)
        ii, jj = np.nonzero(keep)
        if len(ii) == 0:
            continue
        xs = X[jj]
        for di, d in enumerate(T.DIRS):
            if d == "down":
                thr = S0[ii] * np.exp(-xs)
                touch = minL[ii] <= thr
                close = CT[ii] <= thr
            else:
                thr = S0[ii] * np.exp(xs)
                touch = maxH[ii] >= thr
                close = CT[ii] >= thr
            cols["dir"].append(np.full(len(ii), di, np.int8))
            cols["hb"].append(np.full(len(ii), hb, np.int8))
            cols["tg"].append(np.full(len(ii), tg, np.int8))
            cols["kb"].append(np.clip(np.searchsorted(K_EDGES, kk[ii, jj], side="right") - 1, 0, NKB - 1).astype(np.int8))
            cols["tau"].append(np.full(len(ii), tau, np.int16))
            cols["start"].append(k[ii].astype(np.int32))
            cols["vv"].append(vv[ii])
            cols["x"].append(xs)
            cols["touch"].append(touch.astype(np.int8))
            cols["close"].append(close.astype(np.int8))
    return {c: (np.concatenate(v) if v else np.zeros(0)) for c, v in cols.items()}


def take(o, mask):
    return {c: v[mask] for c, v in o.items()}


# ----------------------------------------------------------------------------- statistics
def coverage_indep(starts, taus):
    """Calendar hours covered by the windows / their mean length (calibration n_indep)."""
    if len(starts) == 0:
        return 0.0
    pairs = np.unique(np.stack([starts.astype(np.int64), taus.astype(np.int64)], axis=1), axis=0)
    s, t = pairs[:, 0], pairs[:, 1]
    k0 = int(s.min())
    span = int((s + t).max()) - k0 + 1
    diff = np.zeros(span + 1)
    np.add.at(diff, s - k0, 1)
    np.add.at(diff, s - k0 + t, -1)
    cover = float(np.sum(np.cumsum(diff)[:span] > 0))
    return cover / float(np.mean(t))


S_GRID = np.array(T.S_GRID_E4, dtype=np.float64) / 10_000.0


def grid_sums(direction, o):
    """Sums over the pairs sellable at each grid s: n, touches, closes, sum D(sigma_hat s), sum GBM touch (up only)."""
    lo, hi = T.SALES_BAND
    vs = o["vv"][:, None] * S_GRID[None, :]
    x = o["x"][:, None]
    D = d_close(direction, x, vs)
    sel = (D >= lo) & (D <= hi)
    selF = sel.astype(np.float64)
    out = {
        "n": sel.sum(axis=0).astype(np.int64),
        "t": (o["touch"][:, None] * selF).sum(axis=0),
        "c": (o["close"][:, None] * selF).sum(axis=0),
        "d": (D * selF).sum(axis=0),
    }
    if direction == "up":
        z = np.expm1(o["x"])[:, None] * np.ones((1, len(S_GRID)))
        _, Tg = gbm.probs("up", z, vs)
        out["g"] = (Tg * selF).sum(axis=0)
    return out


def pack(g):
    """Only the s range where something is sellable: {"i0": first index, arrays...}."""
    nz = np.flatnonzero(g["n"] > 0)
    if len(nz) == 0:
        return None
    i0, i1 = int(nz[0]), int(nz[-1]) + 1
    r = {"i0": i0, "n": [int(v) for v in g["n"][i0:i1]], "t": [int(round(v)) for v in g["t"][i0:i1]],
         "c": [int(round(v)) for v in g["c"][i0:i1]], "d": [float("%.6g" % v) for v in g["d"][i0:i1]]}
    if "g" in g:
        r["g"] = [float("%.6g" % v) for v in g["g"][i0:i1]]
    return r


def run_asset(name, A, kA, nh, how, cw, log):
    t0 = time.time()
    stats, cellstats, kgrid = {}, {}, {}
    kmap = np.array([T.k_bucket_of_bin(i) for i in range(NKB)])
    lo_kb, hi_kb = T.K_STATS_BINS
    for f in FAMILIES:
        o = observations(A, f, kA, nh, how, cw)
        if len(o["x"]) == 0:
            continue
        # group by (dir, hb, tg, kb)
        gkey = (((o["dir"].astype(np.int64) * T.NH + o["hb"]) * 8 + o["tg"]) * NKB + o["kb"])
        order = np.argsort(gkey, kind="stable")
        gs = gkey[order]
        bounds = np.flatnonzero(np.diff(gs)) + 1
        for i0, i1 in zip(np.concatenate([[0], bounds]), np.concatenate([bounds, [len(gs)]])):
            idx = order[i0:i1]
            q = take(o, idx)
            di, hb, tg, kb = int(q["dir"][0]), int(q["hb"][0]), int(q["tg"][0]), int(q["kb"][0])
            if not (lo_kb <= kb <= hi_kb):
                continue
            d = T.DIRS[di]
            g = pack(grid_sums(d, q))
            if g is None:
                continue
            g["all"] = {"n": int(len(idx)), "t": int(q["touch"].sum()), "c": int(q["close"].sum()),
                        "ni": float("%.6g" % coverage_indep(q["start"], q["tau"]))}
            stats["%s/%s/%s/%d/%d/%d" % (name, f, d, hb, tg, kb)] = g
        # k-bucket cells (s-independent): pairs and calendar coverage, for the thin-cell rule
        kbk = kmap[o["kb"].astype(np.int64)]
        ckey = ((o["dir"].astype(np.int64) * T.NH + o["hb"]) * T.NK + kbk)
        for ck in np.unique(ckey):
            m = ckey == ck
            di, rest = divmod(int(ck), T.NH * T.NK)
            hb, b = divmod(rest, T.NK)
            cellstats["%s/%s/%s/%d/%d" % (name, f, T.DIRS[di], hb, b)] = {
                "n": int(m.sum()), "ni": float("%.6g" % coverage_indep(o["start"][m], o["tau"][m]))}
        # per-k-bin empirical over every pair: the validation's reference
        kkey = (((o["dir"].astype(np.int64) * T.NH + o["hb"]) * 8 + o["tg"]) * NKB + o["kb"])
        for kk in np.unique(kkey):
            m = kkey == kk
            rest, kb = divmod(int(kk), NKB)
            rest, tg = divmod(rest, 8)
            di, hb = divmod(rest, T.NH)
            kgrid["%s/%s/%s/%d/%d/%d" % (name, f, T.DIRS[di], hb, tg, kb)] = {
                "n": int(m.sum()), "t": int(o["touch"][m].sum()), "c": int(o["close"][m].sum()),
                "ni": float("%.6g" % coverage_indep(o["start"][m], o["tau"][m])),
                "sk": float("%.6g" % float((o["x"][m] / o["vv"][m]).sum())), "sv": float("%.6g" % float(o["vv"][m].sum())),
                "st": int(o["tau"][m].astype(np.int64).sum())}
        log("  %s %s: %d pairs (%.0f s)" % (name, f, len(o["x"]), time.time() - t0))
    return stats, cellstats, kgrid


def sigma_levels(A, kA, nh):
    """Annualised sigma_hat (365-day year, as airbag_math) at every hour of the analysis: p10/p50/p90 and the last."""
    k = np.arange(kA, nh)
    sig = np.sqrt(A.v[k * 12 - 1] * 525_600.0)
    return {"p10": float("%.4g" % np.percentile(sig, 10)), "p50": float("%.4g" % np.percentile(sig, 50)),
            "p90": float("%.4g" % np.percentile(sig, 90)), "last": float("%.4g" % sig[-1])}


def crosscheck(assets, kA, nh, log):
    """The calibration's own pooled k rows for 'all' 24 h / 52 h (half-life 48 h = the table's).

    Same windows (stride 2 h), same z grid, same slot sums and s solver as
    research/montecarlo/airbag_mc/tables.py, which reproduces out/k_tables.json."""
    kt = json.load(open(os.path.join(common.OUT, "k_tables.json")))
    ref = {(r["horizon"], r["direction"], r["k_bucket"]): r for r in kt["rows"] if r["asset"] == "ALL" and r["window_type"] == "all"}
    Z = cells.Z
    NZ = len(Z)
    rows = []
    for H in (24, 52):
        acc = {}
        for name, A in assets.items():
            k = np.arange(kA, nh - H + 1, 2)
            w = A.agg.windows(k, H)
            maxH_incl = np.maximum(A.agg.maxH_full[k], w["maxH"])
            vv = np.sqrt(A.v48[k * 12 - 1] * H * 60)
            valid = w["valid"] & np.isfinite(vv) & (vv > 0)
            ind = cells._indicators(w["S0"], w["minL"], w["maxH"], w["CT"], w["minL_incl"], maxH_incl)
            ind[~valid] = 0.0
            vv_fill = np.where(valid, vv, np.nanmedian(vv[valid]))
            wt = valid.astype(np.float64)
            for d in ("down", "up"):
                ks, b_mat, kmat = ktables.slot_sums(ind, vv_fill, wt, d, Z)
                jc = ktables._cols(d)[1]
                close = ind[:, jc * NZ:(jc + 1) * NZ]
                node = acc.setdefault(d, {"t": 0, "c": 0, "n": 0, "pairs": {}})
                node["t"] = node["t"] + ks["touch"].sum(axis=0)
                node["c"] = node["c"] + ks["close"].sum(axis=0)
                node["n"] = node["n"] + ks["n"].sum(axis=0)
                for b in range(ktables.NKB):
                    v_, z_, c_ = ktables.pairs_for_bucket(b_mat, kmat, vv_fill, wt, close, Z, b)
                    if len(v_):
                        node["pairs"].setdefault(b, []).append((z_, v_, c_))
        for d, node in acc.items():
            for b in range(ktables.NKB):
                r = ref.get(("%dh" % H, d, ktables.k_label(b)))
                if r is None or node["n"][b] < 1:
                    continue
                lst = node["pairs"].get(b, [])
                s = ktables.solve_pairs(d, np.concatenate([p[0] for p in lst]), np.concatenate([p[1] for p in lst]),
                                        float(sum(np.sum(p[2]) for p in lst))) if lst else float("nan")
                p_t = float(node["t"][b] / node["n"][b])
                m = float(node["t"][b] / (2 * node["c"][b])) if node["c"][b] > 0 else float("inf")
                rows.append({"horizon": "%dh" % H, "direction": d, "k_bucket": ktables.k_label(b),
                             "p_touch": p_t, "p_touch_ref": r["p_touch"], "m": m, "m_ref": r["m"][0],
                             "s": s, "s_ref": r["s"]})
    worst = {
        "p_touch": max(abs(r["p_touch"] - r["p_touch_ref"]) for r in rows),
        "m": max((abs(r["m"] - r["m_ref"]) for r in rows if np.isfinite(r["m"]) and r["m_ref"] is not None and np.isfinite(r["m_ref"])), default=0.0),
        "s": max((abs(r["s"] - r["s_ref"]) for r in rows if r["s_ref"] is not None and np.isfinite(r["s"]) and np.isfinite(r["s_ref"])), default=0.0),
    }
    log("  cross-check vs k_tables.json: max |dp_touch| %.2e, |dm| %.2e, |ds| %.2e over %d rows" % (worst["p_touch"], worst["m"], worst["s"], len(rows)))
    return {"rows": rows, "max_abs_diff": worst}


def _clean(o):
    if isinstance(o, dict):
        return {str(k): _clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_clean(v) for v in o]
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (float, np.floating)):
        f = float(o)
        if not np.isfinite(f):
            return None if np.isnan(f) else ("inf" if f > 0 else "-inf")
        return float("%.9g" % f)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def build(half_life_h=T.HALF_LIFE_H, log=log):
    t0 = time.time()
    assets = {a: Asset(a, half_life_h) for a in T.ASSETS}
    m0s = {A.m0 for A in assets.values()}
    if len(m0s) != 1:
        raise RuntimeError("asset caches start on different minutes")
    m0 = m0s.pop()
    nh = min(A.agg.nh for A in assets.values())
    kA = (common.utc_minute(cells.ANALYSIS_START) - m0) // 60
    how, cw = calendar(m0, nh)
    stats, cellstats, kgrid, sig = {}, {}, {}, {}
    for name, A in assets.items():
        st, cs, kg = run_asset(name, A, kA, nh, how, cw, log)
        stats.update(st)
        cellstats.update(cs)
        kgrid.update(kg)
        sig[name] = sigma_levels(A, kA, nh)
    xc = crosscheck(assets, kA, nh, log)
    here_files = ["onchain_fit.py", "tablespec.py", "airbag_calib/windows.py", "airbag_calib/vol.py", "airbag_calib/gbm.py",
                  "airbag_calib/ktables.py", "airbag_calib/cells.py", "airbag_calib/binance.py"]
    meta = {
        "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "what": "sufficient statistics of the calibration's s and m estimators at the on-chain TablesParams keys "
                "(asset x direction x horizon bucket x distance bucket), per family, tau group and k bin, on a grid of s; "
                "sigma_hat at the table's single EWMA half-life; see the module docstring and docs/TABLES.md",
        "half_life_h": half_life_h,
        "format_version": T.FORMAT_VERSION,
        "horizon_bounds_h": T.HORIZON_BOUNDS_H,
        "tau_groups_h": T.TAU_GROUPS_H,
        "k_bounds_e4": T.K_BOUNDS_E4,
        "k_stats_bins": T.K_STATS_BINS,
        "families": T.FAMILY_TAUS_H,
        "class_families": T.CLASS_FAMILIES,
        "x_grid": T.X_GRID,
        "s_grid_e4": T.S_GRID_E4,
        "k_edges": [None if not np.isfinite(k) else k for k in T.K_EDGES],
        "sales_band": T.SALES_BAND,
        "analysis": {"start": common.minute_to_iso(m0 + kA * 60), "end": common.minute_to_iso(m0 + nh * 60), "hours": int(nh - kA)},
        "sigma_hat": sig,
        "keys": {"stats": "asset/family/direction/hb/tau_group/k_bin -> {i0, n[], t[], c[], d[], g[] (up)} over s_grid_e4[i0:], "
                          "pairs sellable (1-35 %) at each s; all = every pair {n, t, c, ni (n_indep)}",
                 "cells": "asset/family/direction/hb/k_bucket -> {n, ni}: every pair of the k-bucket cell and its calendar coverage",
                 "kgrid": "asset/family/direction/hb/tau_group/k_bin -> every pair at any distance {n, t, c, ni, sk, sv, st}"},
        "inputs": {
            "caches": {os.path.basename(A.cache_path): sha256_file(A.cache_path) for A in assets.values()},
            "code": {f: sha256_file(os.path.join(HERE, f)) for f in here_files},
            "k_tables.json": sha256_file(os.path.join(common.OUT, "k_tables.json")),
        },
        "seconds": None,
    }
    meta["seconds"] = round(time.time() - t0)
    return _clean({"meta": meta, "stats": stats, "cells": cellstats, "kgrid": kgrid, "crosscheck": xc})


def dumps(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=OUT_PATH)
    ap.add_argument("--check", action="store_true", help="re-run and compare with --out (ignoring meta.generated_utc/seconds)")
    ap.add_argument("--half-life", type=int, default=T.HALF_LIFE_H, help="EWMA half-life in hours (exploration; the table uses tablespec.HALF_LIFE_H)")
    a = ap.parse_args()
    res = build(a.half_life)
    if a.check:
        old = json.load(open(a.out))
        for o in (old, res):
            o["meta"].pop("generated_utc", None)
            o["meta"].pop("seconds", None)
        same = dumps(old) == dumps(res)
        log("check: %s" % ("identical" if same else "DIFFERENT"))
        sys.exit(0 if same else 1)
    tmp = a.out + ".tmp"
    with open(tmp, "w") as f:
        f.write(dumps(res))
        f.write("\n")
    os.replace(tmp, a.out)
    log("wrote %s (%d stats keys, %d cells, %d k-grid rows, %d s)" % (a.out, len(res["stats"]), len(res["cells"]), len(res["kgrid"]), res["meta"]["seconds"]))


if __name__ == "__main__":
    main()
