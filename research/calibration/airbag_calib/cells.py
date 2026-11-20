"""Touch vs close-beyond calibration tables (the core of the study).

For every asset x window type x horizon x direction x distance z ("cell"):
  p_touch   share of windows whose 1-minute lows (highs) reach B = S0(1-z)
            (H = S0(1+z)) after the first minute
  p_close   share of windows that close at or beyond the barrier at T
  m         p_touch / (2 p_close)  -- empirical path multiplier (2 D_B = touch
            under driftless GBM by the reflection principle)
  s         sigma multiplier so that mean_i D(sigma_hat_i * s) = p_close, with
            sigma_hat the trailing EWMA (half-life chosen per horizon by QLIKE)
  gbm_*     the same quantities under GBM with sigma_hat (s = 1)
  m_anchor  p_touch / (2 mean_i D(sigma_hat_i * s_point)): the loading a
            point-anchored pool needs; its upper CI is the recommended
            conservative multiplier (see REPORT.md)
with 90% circular-block-bootstrap CIs, sample sizes and flags.
"""

import datetime as dt
import os
import time
import zlib

import numpy as np

from . import binance, common, gbm, vol
from . import events as ev
from .boot import BlockBootstrap, pct
from .windows import HourlyAgg, minute_windows

HORIZONS = [
    # name, hours, stride (h), bootstrap block (days), window types
    ("1h", 1, 1, 30, ("all", "ordinary", "weekend")),
    ("2h", 2, 1, 30, ("all", "ordinary")),
    ("4h", 4, 1, 30, ("all", "ordinary", "weekend")),
    ("24h", 24, 2, 30, ("all", "ordinary", "weekend")),
    ("52h", 52, 2, 30, ("all", "ordinary", "weekend")),
    ("7d", 168, 6, 30, ("all",)),
    ("30d", 720, 24, 60, ("all",)),
]
EVENT_HORIZONS = [("2h", 2), ("4h", 4), ("24h", 24)]
DIRS = ("down", "up", "pooled")
Z = np.array(common.Z_GRID)
NZ = len(Z)
ANALYSIS_START = dt.datetime(2024, 11, 1, tzinfo=common.UTC)
WEEKEND_START_HOW = 4 * 24 + 20       # Fri 20:00 UTC as hour-of-week, Mon 00:00 = 0
S_GRID = np.exp(np.linspace(np.log(0.2), np.log(20.0), 121))
N_BINS = 256
SALES_GATE = (0.01, 0.35)             # PLAN.md: sell only while 1% <= D* <= 35%
EWMA_WARMUP_DAYS = 14
CONTROL_WEEKS = (-4, -3, -2, -1, 1, 2, 3, 4)
MIN_EVENTS = 10                       # effective events below this -> flagged


def _seed(base, *parts):
    return (base * 1000003 + zlib.crc32("|".join(parts).encode())) % (2 ** 32)


# ----------------------------------------------------------------------------- vol stage

def half_life_selection(assets_data, log):
    """QLIKE loss of EWMA(HL) * h vs realised 5-min variance, per horizon."""
    horizons = [(n, hrs, st) for (n, hrs, st, _b, _t) in HORIZONS]
    res = {"candidates_h": vol.HALF_LIFE_CANDIDATES_H, "loss": {}, "chosen_h": {}, "per_asset_best_h": {}}
    for name, hrs, stride in horizons:
        res["loss"][name] = {}
        pooled = np.zeros(len(vol.HALF_LIFE_CANDIDATES_H))
        for asset, A in assets_data.items():
            k = np.arange(A["kA"], A["nh"] - hrs + 1, stride)
            t_rel = k * 60
            rv = vol.realized_var(A["r5"], t_rel, hrs * 60)
            losses = []
            for hl in vol.HALF_LIFE_CANDIDATES_H:
                f = vol.sigma_at(A["v"][hl], t_rel) * hrs * 60
                losses.append(vol.qlike(rv, f))
            res["loss"][name][asset] = losses
            res["per_asset_best_h"].setdefault(name, {})[asset] = \
                vol.HALF_LIFE_CANDIDATES_H[int(np.argmin(losses))]
            pooled += np.array(losses)
        best = vol.HALF_LIFE_CANDIDATES_H[int(np.argmin(pooled))]
        res["chosen_h"][name] = best
        res["loss"][name]["pooled_mean"] = list(pooled / len(assets_data))
        log("  half-life for %s windows: %dh (per asset %s)" % (name, best, res["per_asset_best_h"][name]))
    return res


# ----------------------------------------------------------------------------- helpers

def _indicators(S0, minL, maxH, CT, minL_incl, maxH_incl):
    thr_d = S0[:, None] * (1.0 - Z[None, :])
    thr_u = S0[:, None] * (1.0 + Z[None, :])
    with np.errstate(invalid="ignore"):
        td = (minL[:, None] <= thr_d)
        tu = (maxH[:, None] >= thr_u)
        cd = (CT[:, None] <= thr_d)
        cu = (CT[:, None] >= thr_u)
        tdi = (minL_incl[:, None] <= thr_d)
        tui = (maxH_incl[:, None] >= thr_u)
    # column blocks: 0 touch_d, 1 touch_u, 2 close_d, 3 close_u, 4 touch_d_incl, 5 touch_u_incl
    return np.concatenate([td, tu, cd, cu, tdi, tui], axis=1).astype(np.float64)


def _block(ind, j, zi):
    return ind[..., j * NZ + zi]


def _dir_freq(arr, d, zi, kind):
    """Pick touch/close frequency for direction d from an indicator-sum array."""
    base = 0 if kind == "touch" else (2 if kind == "close" else 4)
    if d == "down":
        return _block(arr, base, zi)
    if d == "up":
        return _block(arr, base + 1, zi)
    return 0.5 * (_block(arr, base, zi) + _block(arr, base + 1, zi))


def _bins(vv_all):
    lv = np.log(vv_all[np.isfinite(vv_all) & (vv_all > 0)])
    lo, hi = lv.min() - 1e-9, lv.max() + 1e-9
    edges = np.linspace(lo, hi, N_BINS + 1)
    return edges


def _bin_index(vv, edges):
    with np.errstate(divide="ignore", invalid="ignore"):
        idx = np.searchsorted(edges, np.log(vv), side="right") - 1
    return np.clip(idx, 0, N_BINS - 1)


def _bin_means(vv, idx, w):
    cnt = np.bincount(idx, weights=w, minlength=N_BINS)
    tot = np.bincount(idx, weights=w * vv, minlength=N_BINS)
    return cnt, tot


def _solve_curve(curves, target):
    """Vectorised s from mean-D curves (R x K) on S_GRID (increasing branch)."""
    curves = np.atleast_2d(curves)
    target = np.atleast_1d(target).astype(np.float64)
    R, K = curves.shape
    kmax = np.argmax(curves, axis=1)
    after = np.arange(K)[None, :] > kmax[:, None]
    cm = np.where(after, np.inf, curves)
    j = (cm < target[:, None]).sum(axis=1)
    out = np.full(R, np.nan)
    ok = (j >= 1) & (j <= kmax) & (target > 0)
    if np.any(ok):
        r = np.flatnonzero(ok)
        jj = j[ok]
        c0 = np.maximum(curves[r, jj - 1], 1e-300)
        c1 = np.maximum(curves[r, jj], 1e-300)
        t = target[ok]
        frac = (np.log(t) - np.log(c0)) / np.maximum(np.log(c1) - np.log(c0), 1e-300)
        frac = np.clip(frac, 0.0, 1.0)
        ls = np.log(S_GRID[jj - 1]) + frac * (np.log(S_GRID[jj]) - np.log(S_GRID[jj - 1]))
        out[ok] = np.exp(ls)
    out[(target <= 0)] = 0.0                          # no close events: any small s fits
    out[(j > kmax) & (target > 0)] = np.inf           # beyond the model's reach
    out[(j == 0) & (target > 0)] = S_GRID[0]          # at/below the grid floor
    return out


def _solve_point(d, z, vbar, cnt, n, target):
    """Point estimate of s by bisection on the binned mean-D curve."""
    if not (target > 0):
        return float("nan"), "no_close_events"
    w = cnt / n

    def f(s):
        with np.errstate(all="ignore"):
            return float(np.dot(w, gbm.d_only(d, z, vbar * s)))

    curve = np.array([f(s) for s in S_GRID])
    kmax = int(np.argmax(curve))
    if target > curve[kmax]:
        return float("nan"), "unattainable"
    if target <= curve[0]:
        return float(S_GRID[0]), "at_grid_floor"
    j = int(np.searchsorted(curve[: kmax + 1], target))
    lo, hi = np.log(S_GRID[j - 1]), np.log(S_GRID[j])
    for _ in range(50):
        mid = 0.5 * (lo + hi)
        if f(np.exp(mid)) < target:
            lo = mid
        else:
            hi = mid
    return float(np.exp(0.5 * (lo + hi))), "ok"


def _ci(x):
    return pct(x, 5.0), pct(x, 95.0)


def _coverage_hours(k_starts, H):
    if len(k_starts) == 0:
        return 0
    k0 = int(np.min(k_starts))
    span = int(np.max(k_starts)) - k0 + H + 1
    diff = np.zeros(span + 1)
    np.add.at(diff, np.asarray(k_starts) - k0, 1)
    np.add.at(diff, np.asarray(k_starts) - k0 + H, -1)
    return int(np.sum(np.cumsum(diff)[:span] > 0))


# ----------------------------------------------------------------------------- cell maths

class Group(object):
    """Slot-level sums for one (asset, window type, horizon) + bootstrap reps."""

    def __init__(self, slot_w, slot_ind, slot_cnt, slot_vsum, boot, vv_windows, gbm_means,
                 n_indep, sigma_med, vv_med):
        self.n = float(slot_w.sum())
        self.point = slot_ind.sum(axis=0) / self.n
        self.rep_n = boot.sums(slot_w)
        with np.errstate(invalid="ignore", divide="ignore"):
            self.rep = boot.sums(slot_ind) / self.rep_n[:, None]
        self.cnt = slot_cnt.sum(axis=0)
        vs = slot_vsum.sum(axis=0)
        self.rep_cnt = boot.sums(slot_cnt)
        self.vbar = np.where(self.cnt > 0, vs / np.maximum(self.cnt, 1e-300), np.nan)
        self.vv_windows = vv_windows
        self.gbm = gbm_means
        self.n_indep = n_indep
        self.sigma_med = sigma_med
        self.vv_med = vv_med
        # fill empty bins with geometric centres so D(vbar*s) is defined (weight 0 anyway)
        empty = ~np.isfinite(self.vbar)
        if np.any(empty):
            self.vbar[empty] = np.nanmedian(self.vbar)


def cell(G, d, zi):
    z = float(Z[zi])
    pt = float(_dir_freq(G.point, d, zi, "touch"))
    pc = float(_dir_freq(G.point, d, zi, "close"))
    pti = float(_dir_freq(G.point, d, zi, "incl"))
    rt = _dir_freq(G.rep, d, zi, "touch")
    rc = _dir_freq(G.rep, d, zi, "close")
    with np.errstate(divide="ignore", invalid="ignore"):
        m = pt / (2.0 * pc) if pc > 0 else (np.inf if pt > 0 else np.nan)
        m_rep = np.where(rc > 0, rt / (2.0 * np.where(rc > 0, rc, 1.0)), np.where(rt > 0, np.inf, np.nan))
    # smile multiplier
    s_pt, s_status = _solve_point(d, z, G.vbar, G.cnt, G.n, pc)
    dgrid = gbm.d_only(d, z, G.vbar[:, None] * S_GRID[None, :])              # bins x K
    with np.errstate(all="ignore"):     # Accelerate BLAS on macOS raises spurious matmul FP flags
        curves = (G.rep_cnt @ dgrid) / G.rep_n[:, None]
    s_rep = _solve_curve(curves, rc)
    s_lo, s_hi = _ci(s_rep)
    # conservative s: the CI end that gives the higher D (more premium) at median sigma
    s_cons, s_side = None, None
    cand = [(x, side) for x, side in ((s_lo, "lower"), (s_hi, "upper")) if np.isfinite(x) and x > 0]
    if cand:
        vals = [float(gbm.d_only(d, z, np.array([G.vv_med * x]))[0]) for x, _ in cand]
        s_cons, s_side = cand[int(np.argmax(vals))]
        if len(cand) == 2 and abs(vals[0] - vals[1]) < 1e-15:
            s_cons, s_side = s_hi, "upper"
    # anchor-relative multiplier
    if np.isfinite(s_pt):
        d_anchor = gbm.d_only(d, z, G.vbar * s_pt)
        with np.errstate(all="ignore"):
            anchor_rep = (G.rep_cnt @ d_anchor) / G.rep_n
            ma_rep = rt / (2.0 * anchor_rep)
            anchor_pt = float(np.dot(G.cnt, d_anchor) / G.n)
        ma_pt = pt / (2.0 * anchor_pt) if anchor_pt > 0 else np.nan
        gate = (d_anchor >= SALES_GATE[0]) & (d_anchor <= SALES_GATE[1])
        with np.errstate(all="ignore"):
            sellable = float(np.dot(G.cnt, gate) / G.n)
    else:
        ma_rep = np.full_like(rt, np.nan)
        ma_pt, sellable = np.nan, 0.0
    gd, gt = G.gbm[d][0][zi], G.gbm[d][1][zi]
    te = pt * G.n_indep
    ce = pc * G.n_indep
    flags = []
    if G.n_indep < 30:
        flags.append("small_sample")
    if te < MIN_EVENTS:
        flags.append("few_touch_events")
    if ce < MIN_EVENTS:
        flags.append("few_close_events")
    if pc == 0:
        flags.append("no_close_events")
    mlo, mhi = _ci(m_rep)
    if not np.isfinite(mhi):
        flags.append("m_upper_unbounded")
    if s_status != "ok":
        flags.append("s_" + s_status)
    if pc > SALES_GATE[1]:
        flags.append("above_sales_cap")
    if pc < SALES_GATE[0]:
        flags.append("below_sales_floor")
    reliable = (G.n_indep >= 30 and te >= MIN_EVENTS and ce >= MIN_EVENTS and np.isfinite(mhi)
                and s_status == "ok")
    tlo, thi = _ci(rt)
    clo, chi = _ci(rc)
    malo, mahi = _ci(ma_rep)
    return {
        "direction": d, "z_pct": round(100 * z, 2),
        "n_windows": int(round(G.n)), "n_indep": round(float(G.n_indep), 1),
        "touch_events_eff": round(te, 1), "close_events_eff": round(ce, 1),
        "p_touch": [pt, tlo, thi], "p_close": [pc, clo, chi],
        "p_touch_incl_first_min": pti,
        "m": [m, mlo, mhi], "m_cons": mhi,
        "s": [s_pt, s_lo, s_hi], "s_cons": s_cons, "s_cons_side": s_side, "s_status": s_status,
        "m_anchor": [ma_pt, malo, mahi], "m_anchor_cons": mahi,
        "gbm_p_touch": gt, "gbm_p_close": gd,
        "gbm_m": (gt / (2 * gd)) if gd > 0 else None,
        "touch_over_gbm": (pt / gt) if gt > 0 else None,
        "close_over_gbm": (pc / gd) if gd > 0 else None,
        "sellable_frac": sellable,
        "sigma_ann_median": G.sigma_med,
        "flags": flags, "reliable": bool(reliable),
    }


def _gbm_means(vv, w):
    out = {}
    n = w.sum()
    for d in DIRS:
        D = np.zeros(NZ)
        T = np.zeros(NZ)
        for zi, z in enumerate(Z):
            dd, tt = gbm.probs(d, float(z), vv)
            with np.errstate(all="ignore"):
                D[zi] = np.dot(w, dd) / n
                T[zi] = np.dot(w, tt) / n
        out[d] = (D, T)
    return out


# ----------------------------------------------------------------------------- main

def load_assets(log):
    assets = {}
    for asset, ids in common.ASSETS.items():
        d = binance.load_cache(ids["binance"])
        agg = HourlyAgg(d["o"], d["h"], d["l"], d["c"], d["m0"])
        r5 = vol.five_minute_returns(d["c"])
        kA = (common.utc_minute(ANALYSIS_START) - d["m0"]) // 60
        v = {}
        for hl in vol.HALF_LIFE_CANDIDATES_H:
            v[hl] = vol.ewma_var_per_minute(r5, hl, EWMA_WARMUP_DAYS * 288)
        assets[asset] = {"d": d, "agg": agg, "r5": r5, "kA": int(kA), "v": v}
        log("  loaded %s: %d hours, analysis from hour %d" % (asset, agg.nh, kA))
    # common end (all assets on the same calendar grid)
    nh = min(A["agg"].nh for A in assets.values())
    for A in assets.values():
        A["nh"] = nh
    return assets


def _hour_flags(m0, nh, events_list):
    abs_hour = m0 // 60 + np.arange(nh)
    day = abs_hour // 24
    how = ((day + 3) % 7) * 24 + abs_hour % 24          # 1970-01-01 was a Thursday
    weekend = (how >= WEEKEND_START_HOW).astype(np.int64)
    event = np.zeros(nh, dtype=np.int64)
    for (_k, _d, _iso, pm) in events_list:
        h0 = (pm - 60 - m0) // 60
        h1 = (pm + 59 - m0) // 60
        if h1 >= 0 and h0 < nh:
            event[max(h0, 0): min(h1, nh - 1) + 1] = 1
    return weekend, event


def run_grid(assets, hl_choice, n_boot, seed, events_list, log, backtest_sink, k_out):
    from . import backtest as bt
    from . import ktables as kt
    out = []
    any_asset = next(iter(assets.values()))
    m0 = any_asset["d"]["m0"]
    nh = any_asset["nh"]
    weekend, event = _hour_flags(m0, nh, events_list)
    cw = np.concatenate([[0], np.cumsum(weekend)])
    ce = np.concatenate([[0], np.cumsum(event)])
    split_minute = None
    for (name, H, stride, block_days, wtypes) in HORIZONS:
        t0 = time.time()
        k_all = {}
        kA = any_asset["kA"]
        k = np.arange(kA, nh - H + 1, stride)
        G = len(k)
        rng = np.random.default_rng(_seed(seed, "grid", name))
        boot = BlockBootstrap(G, block_days * 24 // stride, n_boot, rng)
        n_we = cw[k + H] - cw[k]
        n_ev = ce[k + H] - ce[k]
        hl = hl_choice[name]
        start_min = m0 + k * 60
        if split_minute is None:
            split_minute = int(m0 + (kA + (nh - kA) // 2) * 60)
        for asset, A in assets.items():
            agg = A["agg"]
            win = agg.windows(k, H)
            maxH_incl = np.maximum(agg.maxH_full[k], win["maxH"]) if H > 1 else agg.maxH_full[k]
            vpm = vol.sigma_at(A["v"][hl], k * 60)
            vv = np.sqrt(vpm * H * 60)
            sigma_ann = np.sqrt(vpm * common.MIN_PER_YEAR)
            valid = win["valid"] & np.isfinite(vv) & (vv > 0)
            ind = _indicators(win["S0"], win["minL"], win["maxH"], win["CT"], win["minL_incl"], maxH_incl)
            ind[~valid] = 0.0
            edges = _bins(vv[valid])
            bidx = _bin_index(np.where(valid, vv, np.exp(edges[0])), edges)
            masks = {"all": valid.astype(np.float64)}
            if "ordinary" in wtypes:
                masks["ordinary"] = (valid & (n_we == 0) & (n_ev == 0)).astype(np.float64)
            if "weekend" in wtypes:
                masks["weekend"] = (valid & (n_we == H)).astype(np.float64)
            vv_safe = np.where(valid, vv, np.nan)
            for wt, w in masks.items():
                if w.sum() < 5:
                    continue
                cnt = np.zeros((G, N_BINS))
                cnt[np.arange(G), bidx] = w
                vsum = cnt * np.nan_to_num(vv_safe)[:, None]
                sel = w > 0
                grp = Group(w, ind * w[:, None], cnt, vsum, boot, vv[sel],
                            _gbm_means(vv[sel], np.ones(int(sel.sum()))),
                            _coverage_hours(k[sel], H) / float(H),
                            float(np.median(sigma_ann[sel])), float(np.median(vv[sel])))
                for d in DIRS:
                    for zi in range(NZ):
                        c = cell(grp, d, zi)
                        c.update({"asset": asset, "window_type": wt, "horizon": name,
                                  "horizon_hours": H, "half_life_h": hl, "stride_h": stride,
                                  "block_days": block_days})
                        out.append(c)
                bt.two_fold(asset, wt, name, H, w, ind, vv, start_min, split_minute, boot, cnt,
                            vsum, edges, backtest_sink)
                # k-indexed tables (standardised distance) + k-indexed backtest rule
                vv_fill = np.where(valid, vv, np.nanmedian(vv[valid]))
                overlap = grp.n_indep / max(grp.n, 1.0)
                for d in ("down", "up"):
                    ks, b_mat, kmat = kt.slot_sums(ind, vv_fill, w, d, Z)
                    jc = kt._cols(d)[1]
                    close = ind[:, jc * NZ:(jc + 1) * NZ]
                    pairs = {}
                    for b in range(kt.NKB):
                        v_, z_, c_ = kt.pairs_for_bucket(b_mat, kmat, vv_fill, w, close, Z, b)
                        if len(v_):
                            pairs[b] = (z_, v_, c_)
                    for r in kt.k_rows(ks, boot, d, pairs, overlap):
                        r.update({"asset": asset, "window_type": wt, "horizon": name, "direction": d,
                                  "half_life_h": hl})
                        k_out.append(r)
                    acc = k_all.setdefault((wt, d), {"ks": None, "pairs": {}, "n": 0.0, "n_indep": 0.0})
                    acc["ks"] = ks if acc["ks"] is None else {kk: acc["ks"][kk] + ks[kk] for kk in ks}
                    for b, (z_, v_, c_) in pairs.items():
                        acc["pairs"].setdefault(b, []).append((z_, v_, c_))
                    acc["n"] += grp.n
                    acc["n_indep"] += grp.n_indep
                kt.two_fold_k(asset, wt, name, H, w, ind, vv_fill, start_min, split_minute, boot,
                              backtest_sink, Z)
            log("  %s %s: %d windows/asset grid, %.1fs" % (asset, name, G, time.time() - t0))
        for (wt, d), acc in k_all.items():
            pairs = {b: tuple(np.concatenate([p[i] for p in lst]) for i in range(3))
                     for b, lst in acc["pairs"].items()}
            for r in kt.k_rows(acc["ks"], boot, d, pairs, acc["n_indep"] / max(acc["n"], 1.0)):
                r.update({"asset": "ALL", "window_type": wt, "horizon": name, "direction": d,
                          "half_life_h": hl})
                k_out.append(r)
    return out, split_minute


def run_events(assets, hl_choice, n_boot, seed, events_list, log):
    out = []
    uplift = []
    any_asset = next(iter(assets.values()))
    m0 = any_asset["d"]["m0"]
    end_min = m0 + any_asset["nh"] * 60
    ev_windows = [(pm - 60, pm + 60) for (_k, _d, _i, pm) in events_list]

    def hits_event(s, h):
        return any((a < s + h) and (b > s) for (a, b) in ev_windows)

    for (name, H) in EVENT_HORIZONS:
        h = H * 60
        evs = [e for e in events_list if e[3] - 60 >= common.utc_minute(ANALYSIS_START)
               and e[3] - 60 + h <= end_min]
        starts = np.array([e[3] - 60 for e in evs], dtype=np.int64)
        controls = []
        for s in starts:
            cs = []
            for wk in CONTROL_WEEKS:
                c0 = int(s + wk * 7 * 1440)
                if c0 < common.utc_minute(ANALYSIS_START) or c0 + h > end_min:
                    continue
                if hits_event(c0, h):
                    continue
                cs.append(c0)
            controls.append(cs)
        rng = np.random.default_rng(_seed(seed, "event", name))
        boot = BlockBootstrap(len(starts), 1, n_boot, rng)
        hl = hl_choice[name]
        for asset, A in assets.items():
            d = A["d"]
            v = A["v"][hl]

            def window_set(st):
                win = minute_windows(d["o"], d["h"], d["l"], d["c"], d["m0"], st, h)
                maxH_incl = np.full(len(st), np.nan)
                for i, t in enumerate(np.asarray(st) - d["m0"]):
                    if 0 <= t < len(d["h"]) and np.isfinite(d["h"][t]):
                        maxH_incl[i] = max(d["h"][t], win["maxH"][i]) if np.isfinite(win["maxH"][i]) else d["h"][t]
                    else:
                        maxH_incl[i] = win["maxH"][i]
                rel = np.asarray(st) - d["m0"]
                vpm = v[rel // 5 - 1]
                vv = np.sqrt(vpm * h)
                valid = win["valid"] & np.isfinite(vv) & (vv > 0)
                ind = _indicators(win["S0"], win["minL"], win["maxH"], win["CT"], win["minL_incl"], maxH_incl)
                ind[~valid] = 0.0
                return valid, ind, vv, np.sqrt(vpm * common.MIN_PER_YEAR)

            ev_valid, ev_ind, ev_vv, ev_sig = window_set(starts)
            flat_c = [c for cs in controls for c in cs]
            owner = np.array([i for i, cs in enumerate(controls) for _c in cs], dtype=np.int64)
            c_valid, c_ind, c_vv, c_sig = window_set(np.array(flat_c, dtype=np.int64))
            allvv = np.concatenate([ev_vv[ev_valid], c_vv[c_valid]])
            edges = _bins(allvv)
            G = len(starts)
            groups = {}
            for wt, (valid, ind, vv, sig, own) in {
                    "event": (ev_valid, ev_ind, ev_vv, ev_sig, np.arange(G)),
                    "event_control": (c_valid, c_ind, c_vv, c_sig, owner)}.items():
                w = valid.astype(np.float64)
                slot_w = np.bincount(own, weights=w, minlength=G)
                slot_ind = np.zeros((G, ind.shape[1]))
                np.add.at(slot_ind, own, ind * w[:, None])
                bidx = _bin_index(np.where(valid, vv, np.exp(edges[0])), edges)
                slot_cnt = np.zeros((G, N_BINS))
                np.add.at(slot_cnt, (own, bidx), w)
                slot_vsum = np.zeros((G, N_BINS))
                np.add.at(slot_vsum, (own, bidx), w * np.nan_to_num(vv))
                sel = valid
                if wt == "event":
                    n_indep = float(sel.sum())
                else:
                    n_indep = float(len(np.unique(np.array(flat_c)[sel]))) if sel.any() else 0.0
                grp = Group(slot_w, slot_ind, slot_cnt, slot_vsum, boot, vv[sel],
                            _gbm_means(vv[sel], np.ones(int(sel.sum()))), n_indep,
                            float(np.median(sig[sel])), float(np.median(vv[sel])))
                groups[wt] = grp
                for dd in DIRS:
                    for zi in range(NZ):
                        c = cell(grp, dd, zi)
                        c.update({"asset": asset, "window_type": wt, "horizon": name,
                                  "horizon_hours": H, "half_life_h": hl, "stride_h": None,
                                  "block_days": None})
                        out.append(c)
            # event vs matched-control uplift (paired cluster bootstrap)
            ge, gc = groups["event"], groups["event_control"]
            for dd in DIRS:
                for zi in range(NZ):
                    for kind in ("touch", "close"):
                        pe = float(_dir_freq(ge.point, dd, zi, kind))
                        pc_ = float(_dir_freq(gc.point, dd, zi, kind))
                        re_ = _dir_freq(ge.rep, dd, zi, kind)
                        rc_ = _dir_freq(gc.rep, dd, zi, kind)
                        with np.errstate(divide="ignore", invalid="ignore"):
                            ratio = pe / pc_ if pc_ > 0 else (np.inf if pe > 0 else np.nan)
                            r_rep = np.where(rc_ > 0, re_ / np.where(rc_ > 0, rc_, 1), np.where(re_ > 0, np.inf, np.nan))
                        diff_rep = re_ - rc_
                        uplift.append({
                            "asset": asset, "horizon": name, "direction": dd,
                            "z_pct": round(100 * float(Z[zi]), 2), "kind": kind,
                            "event": pe, "control": pc_,
                            "ratio": [ratio] + list(_ci(r_rep)),
                            "addon": [pe - pc_] + list(_ci(diff_rep)),
                            "n_events": int(ev_valid.sum()), "n_controls": int(c_valid.sum()),
                        })
        log("  events %s: %d prints, %d controls/asset" % (name, len(starts), sum(len(c) for c in controls)))
    return out, uplift


# (label, asset, horizon hours, stride h, window type, direction, z, quoted value, quoted source)
SPOT_CHECKS = [
    ("SOL 24h -8% touch", "SOL", 24, 1, "all", "down", 0.08, "6.24% (red team, hourly lows); GBM pitch 2.38% at sigma 70%", "redteam.txt economics_check; champion.md 4.2"),
    ("SOL 24h -6.5% touch", "SOL", 24, 1, "all", "down", 0.065, "10.71%, ratio 1.26", "redteam.txt"),
    ("SOL 24h -11.5% touch", "SOL", 24, 1, "all", "down", 0.115, "1.83%, ratio 1.31", "redteam.txt"),
    ("SOL 24h -15% touch", "SOL", 24, 1, "all", "down", 0.15, "ratio 1.64", "redteam.txt"),
    ("SOL 24h -5% touch", "SOL", 24, 1, "all", "down", 0.05, "18.84%, ratio 1.13", "redteam.txt"),
    ("SOL 52h -11.5% touch", "SOL", 52, 1, "all", "down", 0.115, "6.72% (pitch ~2.5%)", "redteam.txt"),
    ("SOL 7d -8% touch", "SOL", 168, 1, "all", "down", 0.08, "42.1%, ratio 0.99", "redteam.txt"),
    ("SOL 7d -15% touch", "SOL", 168, 1, "all", "down", 0.15, "15.1% (pitch 10.1%)", "redteam.txt"),
    ("BTC 24h -5% touch", "BTC", 24, 1, "all", "down", 0.05, "5.47%, ratio 1.27; GBM 2.70%", "redteam.txt"),
    ("BTC 24h -6.5% touch", "BTC", 24, 1, "all", "down", 0.065, "ratio 1.57", "redteam.txt"),
    ("BTC 24h -8% touch", "BTC", 24, 1, "all", "down", 0.08, "1.30%, ratio 2.03", "redteam.txt"),
    ("BTC 7d -8% touch", "BTC", 168, 1, "all", "down", 0.08, "16.5%, ratio 1.14", "redteam.txt"),
    ("BTC weekend -7% touch", "BTC", 52, 1, "weekend", "down", 0.07, "GBM 3.35%; ~5-7% after calibration", "champion.md 4.2"),
    ("BTC 30d -13% touch", "BTC", 720, 24, "all", "down", 0.13, "GBM 37% (Hit Board month-end)", "champion.md 4.2"),
    ("SOL 1h -1% touch", "SOL", 1, 1, "all", "down", 0.01, "12.6% per hour (demo plan; last 30 days)", "champion.md 4.7; redteam.txt"),
    ("SOL 1h -0.6% touch", "SOL", 1, 1, "all", "down", 0.006, "28.7% (last 30 days); pitch GBM 42.2%", "redteam.txt; champion.md 4.2"),
    ("BTC 1h -1% touch", "BTC", 1, 1, "all", "down", 0.01, "6.0% (last 30 days)", "redteam.txt"),
    ("BTC 1h -0.6% touch", "BTC", 1, 1, "all", "down", 0.006, "15.2% (last 30 days)", "redteam.txt"),
    ("SOL 24h -1% touch", "SOL", 24, 1, "all", "down", 0.01, "83% (last 30 days)", "redteam.txt"),
    ("BTC 24h -1% touch", "BTC", 24, 1, "all", "down", 0.01, "69% (last 30 days)", "redteam.txt"),
]


def spot_checks(assets, hl_choice, events_list, log):
    """Re-measure every touch number quoted in PLAN.md / champion.md / redteam.txt."""
    any_asset = next(iter(assets.values()))
    m0, nh, kA = any_asset["d"]["m0"], any_asset["nh"], any_asset["kA"]
    weekend, _event = _hour_flags(m0, nh, events_list)
    cw = np.concatenate([[0], np.cumsum(weekend)])
    hz = {24: "24h", 52: "52h", 168: "7d", 720: "30d", 1: "1h"}
    rows = []
    for (label, asset, H, stride, wt, d, z, quoted, src) in SPOT_CHECKS:
        A = assets[asset]
        k = np.arange(kA, nh - H + 1, stride)
        win = A["agg"].windows(k, H)
        vpm = vol.sigma_at(A["v"][hl_choice[hz[H]]], k * 60)
        vv = np.sqrt(vpm * H * 60)
        ok = win["valid"] & np.isfinite(vv)
        if wt == "weekend":
            ok &= (cw[k + H] - cw[k]) == H
        res = {"label": label, "quoted": quoted, "quoted_source": src}
        for period, sel in (("full", ok), ("last30d", ok & (k >= nh - 30 * 24 - H))):
            S0, mn, mx, CT = win["S0"][sel], win["minL"][sel], win["maxH"][sel], win["CT"][sel]
            if d == "down":
                tch = mn <= S0 * (1 - z)
                cl = CT <= S0 * (1 - z)
            else:
                tch = mx >= S0 * (1 + z)
                cl = CT >= S0 * (1 + z)
            D, T = gbm.probs(d, z, vv[sel])
            pt, pc = float(tch.mean()), float(cl.mean())
            res[period] = {"n_windows": int(sel.sum()), "p_touch": pt, "p_close": pc,
                           "m": pt / (2 * pc) if pc > 0 else None,
                           "gbm_ewma_p_touch": float(T.mean()),
                           "sigma_ann_median": float(np.median(np.sqrt(vpm[sel] * common.MIN_PER_YEAR)))}
        rows.append(res)
    # realised drift over the analysis period (context for down vs up asymmetry)
    drift = {}
    for asset, A in assets.items():
        c = A["d"]["c"]
        a = c[kA * 60]
        b = c[nh * 60 - 1]
        drift[asset] = {"start_price": float(a), "end_price": float(b), "return_pct": float(100 * (b / a - 1))}
    log("  spot checks: %d" % len(rows))
    return {"rows": rows, "period_return": drift}


PRIOR_EDGES = np.array([-np.inf, -3.0, -2.0, -1.0, 1.0, 2.0, 3.0, np.inf])


def adverse_selection(assets, hl_choice, n_boot, seed, log):
    """Touch vs GBM-model touch, split by the standardised return of the hour
    BEFORE the window starts (a buyer who waits for a first leg).

    prior = ln(S0 / S(t0 - 60 min)) / (sigma_hat_1h * sqrt(60 min)).  Only
    (window, z) pairs whose model D (s = 1) lies in the 1%..35% sales gate are
    counted.  Ratio = sum(touch) / sum(GBM touch); 'lift' = ratio in the bucket
    / ratio over all buckets.  Pooled over BTC/SOL/ETH (shared calendar
    bootstrap, 30-day blocks).
    """
    any_asset = next(iter(assets.values()))
    m0, nh, kA = any_asset["d"]["m0"], any_asset["nh"], any_asset["kA"]
    out = []
    nb = len(PRIOR_EDGES) - 1
    for (name, H, stride) in (("1h", 1, 1), ("4h", 4, 1), ("24h", 24, 2), ("52h", 52, 2)):
        k = np.arange(kA, nh - H + 1, stride)
        G = len(k)
        boot = BlockBootstrap(G, 30 * 24 // stride, n_boot, np.random.default_rng(_seed(seed, "adverse", name)))
        acc = {d: {"t": np.zeros((G, nb)), "T": np.zeros((G, nb)), "n": np.zeros((G, nb))} for d in ("down", "up")}
        for asset, A in assets.items():
            d_ = A["d"]
            win = A["agg"].windows(k, H)
            vv = np.sqrt(vol.sigma_at(A["v"][hl_choice[name]], k * 60) * H * 60)
            v1 = np.sqrt(vol.sigma_at(A["v"][hl_choice["1h"]], k * 60) * 60)
            prev = d_["o"][k * 60 - 60]
            prior = np.log(win["S0"] / prev) / v1
            ok = win["valid"] & np.isfinite(vv) & np.isfinite(prior)
            pb = np.clip(np.searchsorted(PRIOR_EDGES, prior, side="right") - 1, 0, nb - 1)
            ind = _indicators(win["S0"], win["minL"], win["maxH"], win["CT"], win["minL_incl"], win["maxH"])
            for d, jt in (("down", 0), ("up", 1)):
                for zi, z in enumerate(Z):
                    Dg, Tg = gbm.probs(d, float(z), np.where(ok, vv, 1.0))
                    g = ok & (Dg >= SALES_GATE[0]) & (Dg <= SALES_GATE[1])
                    rows = np.flatnonzero(g)
                    np.add.at(acc[d]["t"], (rows, pb[rows]), ind[rows, jt * NZ + zi])
                    np.add.at(acc[d]["T"], (rows, pb[rows]), Tg[rows])
                    np.add.at(acc[d]["n"], (rows, pb[rows]), 1.0)
        for d in ("down", "up"):
            t, T, n = acc[d]["t"], acc[d]["T"], acc[d]["n"]
            rt, rT = boot.sums(t), boot.sums(T)
            base = t.sum() / T.sum()
            with np.errstate(divide="ignore", invalid="ignore"):
                base_rep = rt.sum(axis=1) / rT.sum(axis=1)
            for b in range(nb):
                if n[:, b].sum() < 1:
                    continue
                with np.errstate(divide="ignore", invalid="ignore"):
                    r_rep = rt[:, b] / rT[:, b]
                    lift_rep = r_rep / base_rep
                lo_e, hi_e = PRIOR_EDGES[b], PRIOR_EDGES[b + 1]
                out.append({"horizon": name, "direction": d,
                            "prior_bucket_sigma": "%s..%s" % (("-inf" if not np.isfinite(lo_e) else "%g" % lo_e),
                                                             ("inf" if not np.isfinite(hi_e) else "%g" % hi_e)),
                            "n_pairs": int(n[:, b].sum()), "touches": float(t[:, b].sum()),
                            "touch_over_gbm": [float(t[:, b].sum() / T[:, b].sum()), pct(r_rep, 5.0), pct(r_rep, 95.0)],
                            "lift_vs_all": [float(t[:, b].sum() / T[:, b].sum() / base), pct(lift_rep, 5.0), pct(lift_rep, 95.0)]})
        log("  adverse selection %s done" % name)
    return {"definition": adverse_selection.__doc__.strip(), "rows": out}


def run(n_boot=2000, seed=20261119, log=print):
    from . import backtest as bt
    t0 = time.time()
    log("loading caches and EWMA candidates")
    assets = load_assets(log)
    any_asset = next(iter(assets.values()))
    m0 = any_asset["d"]["m0"]
    end_min = m0 + any_asset["nh"] * 60
    events_list = ev.event_list(common.utc_minute(ANALYSIS_START), end_min)
    log("selecting EWMA half-lives (QLIKE)")
    hl = half_life_selection(assets, log)
    hl_choice = dict(hl["chosen_h"])
    for (name, _H) in EVENT_HORIZONS:
        hl_choice.setdefault(name, hl_choice.get(name))
    common.write_json(os.path.join(common.OUT, "spot_checks.json"),
                      _clean(spot_checks(assets, hl_choice, events_list, log)))
    common.write_json(os.path.join(common.OUT, "adverse_selection.json"),
                      _clean(adverse_selection(assets, hl_choice, n_boot, seed, log)))
    log("grid windows")
    sink = bt.Sink()
    k_rows = []
    cells, split_minute = run_grid(assets, hl_choice, n_boot, seed, events_list, log, sink, k_rows)
    log("event windows")
    ev_cells, uplift = run_events(assets, hl_choice, n_boot, seed, events_list, log)
    cells.extend(ev_cells)
    meta = {
        "generated_utc": dt.datetime.now(tz=common.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "data": {
            "source": "Binance spot 1m klines, https://data.binance.vision/data/spot/{monthly,daily}/klines/<SYM>/1m/",
            "symbols": {a: ids["binance"] for a, ids in common.ASSETS.items()},
            "analysis_start": common.minute_to_iso(common.utc_minute(ANALYSIS_START)),
            "analysis_end": common.minute_to_iso(end_min),
            "ewma_warmup_from": common.minute_to_iso(m0),
            "split_minute_for_backtest": common.minute_to_iso(split_minute),
        },
        "definitions": {
            "touch": "min 1m low over minutes t0+1..T-1 <= S0(1-z) (down) / max 1m high >= S0(1+z) (up); first minute excluded (30 s wait)",
            "close_beyond": "close of the last minute (price at T) <= S0(1-z) / >= S0(1+z)",
            "m": "p_touch / (2 p_close)",
            "s": "sigma multiplier with mean_i D(sigma_hat_i*s*sqrt(tau)) = p_close (driftless GBM, increasing branch)",
            "m_anchor": "p_touch / (2 mean_i D(sigma_hat_i*s_point*sqrt(tau)))",
            "pooled": "average of down and up indicators (first-order drift cancels)",
            "ci": "90% percentile interval, circular block bootstrap (blocks of block_days calendar days; events: cluster bootstrap over prints)",
            "m_cons": "upper 90% CI of m (vault is short the touch, so higher m = more premium)",
            "s_cons": "the 90% CI end that gives the higher D* (more premium) at the cell's median sigma; side recorded in s_cons_side",
            "m_anchor_cons": "upper 90% CI of m_anchor: recommended single loading on a pool anchored at s_point",
            "reliable": "n_indep>=30, >=10 effective touch and close events, finite m upper CI, s solvable",
            "sellable_frac": "share of windows whose anchored D* lies inside the 1%..35% sales gate",
            "n_indep": "calendar time covered by the windows / window length (non-overlapping equivalent)",
        },
        "z_pct": [round(100 * z, 2) for z in common.Z_GRID],
        "horizons": [{"name": n, "hours": h, "stride_h": s, "block_days": b, "window_types": list(t)}
                     for (n, h, s, b, t) in HORIZONS],
        "event_horizons": [{"name": n, "hours": h, "start": "print - 1h"} for (n, h) in EVENT_HORIZONS],
        "events": [{"kind": k, "date": d, "utc": iso} for (k, d, iso, _m) in events_list],
        "event_sources": {"FOMC": ev.FOMC_SOURCE, "CPI": ev.CPI_SOURCE},
        "control_weeks": list(CONTROL_WEEKS),
        "half_life_h": hl_choice,
        "n_boot": n_boot, "seed": seed, "sales_gate": list(SALES_GATE),
    }
    common.write_json(os.path.join(common.OUT, "halflife.json"), hl)
    _write_tables(meta, cells)
    _write_csv(cells)
    common.write_json(os.path.join(common.OUT, "event_uplift.json"),
                      {"meta": {"events": meta["events"], "event_sources": meta["event_sources"]},
                       "rows": _clean(uplift)})
    from . import ktables as kt
    common.write_json(os.path.join(common.OUT, "k_tables.json"),
                      {"meta": {"definition": "k = |ln(B/S0)| / (sigma_hat*sqrt(tau)); every (window, z) pair is an observation",
                                "k_edges": [None if not np.isfinite(x) else float(x) for x in kt.K_EDGES],
                                "sales_gate_k": list(kt.SELL_K), "half_life_h": hl_choice,
                                "n_boot": n_boot, "seed": seed},
                       "rows": _clean(k_rows)})
    bt_summary = bt.summarise(sink, n_boot)
    common.write_json(os.path.join(common.OUT, "backtest.json"),
                      {"meta": {"split": meta["data"]["split_minute_for_backtest"],
                                "rule": bt.RULE,
                                "rule_mk": "MK: s and m looked up by k bucket fitted on the other half (buckets need >= 10 train touches and closes)"},
                       "summary": _clean(bt_summary), "summary_k": _clean(kt.summarise_k(sink)),
                       "k_fits": _clean(sink.k_fits), "cells": _clean(sink.rows)})
    log("calibration finished in %.1fs" % (time.time() - t0))


# ----------------------------------------------------------------------------- writers

def _clean(obj):
    if isinstance(obj, dict):
        return {k: _clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_clean(v) for v in obj]
    if isinstance(obj, (float, np.floating)):
        return common.clean_float(obj)
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.bool_):
        return bool(obj)
    return obj


def _trip(x):
    return {"est": x[0], "lo90": x[1], "hi90": x[2]}


def _write_tables(meta, cells):
    lookup = {}
    for c in cells:
        node = lookup.setdefault(c["asset"], {}).setdefault(c["window_type"], {}) \
            .setdefault(c["horizon"], {}).setdefault(c["direction"], {})
        node["%g" % c["z_pct"]] = {
            "m": _trip(c["m"]), "m_cons": c["m_cons"],
            "s": _trip(c["s"]), "s_cons": c["s_cons"], "s_cons_side": c["s_cons_side"],
            "m_anchor": _trip(c["m_anchor"]), "m_anchor_cons": c["m_anchor_cons"],
            "p_touch": _trip(c["p_touch"]), "p_close": _trip(c["p_close"]),
            "gbm_p_touch": c["gbm_p_touch"], "gbm_p_close": c["gbm_p_close"],
            "n_windows": c["n_windows"], "n_indep": c["n_indep"],
            "touch_events_eff": c["touch_events_eff"], "close_events_eff": c["close_events_eff"],
            "sellable_frac": c["sellable_frac"], "reliable": c["reliable"], "flags": c["flags"],
        }
    common.write_json(os.path.join(common.OUT, "tables.json"), _clean({"meta": meta, "tables": lookup}))


CSV_COLS = ["asset", "window_type", "horizon", "horizon_hours", "direction", "z_pct",
            "n_windows", "n_indep", "touch_events_eff", "close_events_eff",
            "p_touch", "p_touch_lo90", "p_touch_hi90", "p_close", "p_close_lo90", "p_close_hi90",
            "m", "m_lo90", "m_hi90", "m_cons",
            "s", "s_lo90", "s_hi90", "s_cons", "s_cons_side", "s_status",
            "m_anchor", "m_anchor_lo90", "m_anchor_hi90",
            "gbm_p_touch", "gbm_p_close", "gbm_m", "touch_over_gbm", "close_over_gbm",
            "p_touch_incl_first_min", "sellable_frac", "sigma_ann_median", "half_life_h",
            "reliable", "flags"]


def _fmt(x):
    if x is None:
        return ""
    if isinstance(x, (bool, np.bool_)):
        return "1" if x else "0"
    if isinstance(x, (float, np.floating)):
        v = common.clean_float(x)
        return "" if v is None else repr(v)
    return str(x)


def _write_csv(cells):
    path = os.path.join(common.OUT, "touch_freq.csv")
    with open(path, "w") as f:
        f.write(",".join(CSV_COLS) + "\n")
        for c in cells:
            row = dict(c)
            for key in ("p_touch", "p_close", "m", "s", "m_anchor"):
                row[key], row[key + "_lo90"], row[key + "_hi90"] = c[key]
            row["flags"] = "|".join(c["flags"])
            f.write(",".join(_fmt(row.get(k)) for k in CSV_COLS) + "\n")
