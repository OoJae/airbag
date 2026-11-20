"""Tables indexed by standardised distance k instead of raw percentage z.

    k = |ln(B / S0)| / (sigma_hat * sqrt(tau))      (EWMA sigmas to the barrier)

Why: Airbag only sells while the anchored D* is inside 1%..35%, i.e. while the
barrier is roughly 0.4..2.3 sigma away.  A -8% barrier on BTC/24h is a 4-5
sigma event in calm weeks (never sold) and a 1.5-2 sigma event in a storm
(sold).  The unconditional m by z mixes both regimes; m and s by k measure the
regime the vault actually sells into.  Every (window, z) pair is one
observation; pairs from the same window share the window's bootstrap slot, so
CIs keep the within-window dependence.
"""

import numpy as np

from . import gbm
from .boot import pct

K_EDGES = np.array([0.0, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.33, 2.75, 3.25, 4.0, 5.0, np.inf])
NKB = len(K_EDGES) - 1
SELL_K = (0.39, 2.33)            # D* = 35% .. 1% when sigma*sqrt(tau) is small
MAX_PAIRS_FOR_S = 20000


def k_label(b):
    lo, hi = K_EDGES[b], K_EDGES[b + 1]
    return "%.2f-%s" % (lo, "inf" if not np.isfinite(hi) else "%.2f" % hi)


def _cols(d):
    # touch block 0/1, close block 2/3 (see cells._indicators)
    return (0, 2) if d == "down" else (1, 3)


def slot_sums(ind, vv, w, d, Z):
    """Per-window sums into k buckets: n, touch, close, D_gbm, T_gbm (each G x NKB)."""
    G, NZ = len(vv), len(Z)
    lk = (-np.log1p(-Z)) if d == "down" else np.log1p(Z)
    kmat = lk[None, :] / vv[:, None]
    b = np.clip(np.searchsorted(K_EDGES, kmat, side="right") - 1, 0, NKB - 1)
    jt, jc = _cols(d)
    touch = ind[:, jt * NZ:(jt + 1) * NZ]
    close = ind[:, jc * NZ:(jc + 1) * NZ]
    Dg = np.empty((G, NZ))
    Tg = np.empty((G, NZ))
    for zi in range(NZ):
        Dg[:, zi], Tg[:, zi] = gbm.probs(d, float(Z[zi]), vv)
    flat = (np.arange(G)[:, None] * NKB + b).ravel()

    def acc(vals):
        return np.bincount(flat, weights=(vals * w[:, None]).ravel(), minlength=G * NKB).reshape(G, NKB)

    return {"n": acc(np.ones((G, NZ))), "touch": acc(touch), "close": acc(close),
            "D": acc(Dg), "T": acc(Tg)}, b, kmat


def pairs_for_bucket(b_mat, kmat, vv, w, close, Z, bucket):
    sel = (b_mat == bucket) & (w[:, None] > 0)
    ii, jj = np.nonzero(sel)
    return vv[ii], Z[jj], close[ii, jj]


def solve_pairs(d, zarr, varr, target_sum):
    """s with sum_p D(v_p s; z_p) = target_sum (increasing branch); deterministic subsample."""
    n = len(varr)
    if n == 0 or not (target_sum > 0):
        return float("nan")
    if n > MAX_PAIRS_FOR_S:
        idx = np.linspace(0, n - 1, MAX_PAIRS_FOR_S).astype(np.int64)
        scale = MAX_PAIRS_FOR_S / float(n)
        zarr, varr, target_sum = zarr[idx], varr[idx], target_sum * scale
    grid = np.exp(np.linspace(np.log(0.2), np.log(20.0), 49))
    vals = np.array([float(np.sum(gbm.d_only(d, zarr, varr * s))) for s in grid])
    kmax = int(np.argmax(vals))
    if target_sum > vals[kmax] or target_sum <= vals[0]:
        return float("nan")
    j = int(np.searchsorted(vals[: kmax + 1], target_sum))
    lo, hi = np.log(grid[j - 1]), np.log(grid[j])
    for _ in range(40):
        mid = 0.5 * (lo + hi)
        if float(np.sum(gbm.d_only(d, zarr, varr * np.exp(mid)))) < target_sum:
            lo = mid
        else:
            hi = mid
    return float(np.exp(0.5 * (lo + hi)))


def k_rows(ks, boot, d, pairs_by_bucket, overlap_factor):
    """Rows of the k table from slot sums (point + 90% CI for m and touch/GBM)."""
    n = ks["n"].sum(axis=0)
    t = ks["touch"].sum(axis=0)
    c = ks["close"].sum(axis=0)
    D = ks["D"].sum(axis=0)
    T = ks["T"].sum(axis=0)
    rt = boot.sums(ks["touch"])
    rc = boot.sums(ks["close"])
    rT = boot.sums(ks["T"])
    rows = []
    for b in range(NKB):
        if n[b] < 1:
            continue
        with np.errstate(divide="ignore", invalid="ignore"):
            m = t[b] / (2 * c[b]) if c[b] > 0 else float("inf")
            m_rep = np.where(rc[:, b] > 0, rt[:, b] / (2 * np.where(rc[:, b] > 0, rc[:, b], 1)), np.inf)
            tg_rep = np.where(rT[:, b] > 0, rt[:, b] / np.where(rT[:, b] > 0, rT[:, b], 1), np.nan)
        zarr, varr, cl = pairs_by_bucket.get(b, (np.zeros(0), np.zeros(0), np.zeros(0)))
        s = solve_pairs(d, zarr, varr, float(np.sum(cl))) if len(varr) else float("nan")
        te, ce = t[b] * overlap_factor, c[b] * overlap_factor
        rows.append({
            "k_bucket": k_label(b), "k_lo": float(K_EDGES[b]),
            "k_hi": float(K_EDGES[b + 1]) if np.isfinite(K_EDGES[b + 1]) else None,
            "in_sales_gate": bool(K_EDGES[b + 1] > SELL_K[0] and K_EDGES[b] < SELL_K[1]),
            "n_pairs": int(n[b]), "touch_events_eff": round(float(te), 1), "close_events_eff": round(float(ce), 1),
            "p_touch": float(t[b] / n[b]), "p_close": float(c[b] / n[b]),
            "gbm_p_touch": float(T[b] / n[b]), "gbm_p_close": float(D[b] / n[b]),
            "m": [m, pct(m_rep, 5.0), pct(m_rep, 95.0)],
            "touch_over_gbm": [float(t[b] / T[b]) if T[b] > 0 else None, pct(tg_rep, 5.0), pct(tg_rep, 95.0)],
            "close_over_gbm": float(c[b] / D[b]) if D[b] > 0 else None,
            "s": s,
            "reliable": bool(te >= 10 and ce >= 10 and np.isfinite(pct(m_rep, 95.0))),
        })
    return rows


def fit_k(ks_train, pairs_train, d):
    """m_b, s_b on a training subset (point estimates) -> arrays over buckets."""
    t = ks_train["touch"].sum(axis=0)
    c = ks_train["close"].sum(axis=0)
    m_b = np.full(NKB, np.nan)
    s_b = np.full(NKB, np.nan)
    for b in range(NKB):
        if c[b] >= 10 and t[b] >= 10:
            m_b[b] = t[b] / (2 * c[b])
            zarr, varr, cl = pairs_train.get(b, (np.zeros(0), np.zeros(0), np.zeros(0)))
            s_b[b] = solve_pairs(d, zarr, varr, float(np.sum(cl)))
    return m_b, s_b


def two_fold_k(asset, wt, hname, H, w, ind, vv, start_min, split_minute, boot, sink, Z):
    """Backtest rule MK: s and m looked up by k bucket (fit on the other half)."""
    sel = w > 0
    first = sel & (start_min + H * 60 <= split_minute)
    second = sel & (start_min >= split_minute)
    NZ = len(Z)
    for fold, tr, te in (("A->B", first, second), ("B->A", second, first)):
        if tr.sum() < 20 or te.sum() < 20:
            continue
        for d in ("down", "up"):
            ks_tr, b_mat, kmat = slot_sums(ind, vv, tr.astype(np.float64), d, Z)
            jt, jc = _cols(d)
            close = ind[:, jc * NZ:(jc + 1) * NZ]
            touch = ind[:, jt * NZ:(jt + 1) * NZ]
            pairs = {}
            for b in range(NKB):
                v_, z_, c_ = pairs_for_bucket(b_mat, kmat, vv, tr.astype(np.float64), close, Z, b)
                if len(v_):
                    pairs[b] = (z_, v_, c_)
            m_b, s_b = fit_k(ks_tr, pairs, d)
            # conservative m_b: upper 90% CI from the train-half bootstrap
            rt = boot.sums(ks_tr["touch"])
            rc = boot.sums(ks_tr["close"])
            with np.errstate(divide="ignore", invalid="ignore"):
                m_rep = np.where(rc > 0, rt / (2 * np.where(rc > 0, rc, 1)), np.inf)
            m_b_cons = np.array([pct(m_rep[:, b], 95.0) for b in range(NKB)])
            ok_b = np.isfinite(m_b) & np.isfinite(s_b) & np.isfinite(m_b_cons)
            idx = np.flatnonzero(te)
            bb = b_mat[idx]
            ok = ok_b[bb]
            s_use = np.where(ok, s_b[bb], 1.0)
            dstar = np.zeros_like(s_use)
            for zi in range(NZ):
                dstar[:, zi] = gbm.d_only(d, float(Z[zi]), vv[idx] * s_use[:, zi])
            g = ok & (dstar >= 0.01) & (dstar <= 0.35)
            prem = np.where(g, 2 * dstar * np.where(ok, m_b[bb], 0), 0.0)
            prem_c = np.where(g, 2 * dstar * np.where(ok, m_b_cons[bb], 0), 0.0)
            pay = np.where(g, touch[idx], 0.0)
            cols = np.zeros((len(w), 4))
            cols[idx, 0] = prem.sum(axis=1)
            cols[idx, 1] = prem_c.sum(axis=1)
            cols[idx, 2] = pay.sum(axis=1)
            cols[idx, 3] = g.sum(axis=1)
            point = cols.sum(axis=0)
            reps = boot.sums(cols)
            for key in ((asset, wt, hname, d, fold), ("ALL", wt, hname, d, fold),
                        (asset, wt, hname, "both", fold), ("ALL", wt, hname, "both", fold)):
                a = sink.acc_k.get(key)
                if a is None:
                    sink.acc_k[key] = [reps.copy(), point.copy()]
                else:
                    a[0] += reps
                    a[1] += point
            sink.k_fits.append({"asset": asset, "window_type": wt, "horizon": hname, "direction": d,
                                "fold": fold, "m_b": [None if not np.isfinite(x) else float(x) for x in m_b],
                                "s_b": [None if not np.isfinite(x) else float(x) for x in s_b]})


def summarise_k(sink):
    out = []
    for key, (reps, point) in sorted(sink.acc_k.items(), key=lambda kv: tuple(str(x) for x in kv[0])):
        asset, wt, hname, d, fold = key
        with np.errstate(divide="ignore", invalid="ignore"):
            r1 = np.where(reps[:, 0] > 0, reps[:, 2] / reps[:, 0], np.nan)
            r2 = np.where(reps[:, 1] > 0, reps[:, 2] / reps[:, 1], np.nan)
        out.append({"asset": asset, "window_type": wt, "horizon": hname, "direction": d, "fold": fold,
                    "n_sold": int(point[3]),
                    "LR_mk": [point[2] / point[0] if point[0] > 0 else None, pct(r1, 5.0), pct(r1, 95.0)],
                    "LR_mk_cons": [point[2] / point[1] if point[1] > 0 else None, pct(r2, 5.0), pct(r2, 95.0)]})
    return out
