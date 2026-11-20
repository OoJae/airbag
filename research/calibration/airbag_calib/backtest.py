"""Two-fold out-of-sample underwriting backtest (sets the margin lambda).

Split the sample at its calendar midpoint.  Fit s and m on one half, then on
the other half "sell" a $1 touch claim at every window start whose anchored
D* lies in the 1%..35% sales gate, and compare payouts with premiums:

  rule GBM      premium = 2 D(sigma_hat)            (the original pitch: 2 D_B, s = 1)
  rule ANCHOR   premium = 2 D(sigma_hat * s_train)  (calibrated pool, no path multiplier)
  rule M        premium = 2 D(sigma_hat * s_train) * m_train
  rule M_CONS   premium = 2 D(sigma_hat * s_train) * m_train_upper90

Loss ratio LR = sum(payout) / sum(premium); the break-even margin is
lambda* = LR - 1 (premium * (1 + lambda) = payout).  CIs: the same calendar
block bootstrap as the tables, applied to the test half (replicates are shared
across assets, so cross-asset aggregates keep their joint dependence).
Fees (2% pm-AMM), pool impact and the event add-on are excluded on purpose:
lambda here is the pure underwriting margin over the fair touch probability.
"""

import numpy as np

from . import gbm
from .boot import pct

RULE = ("two-fold split at the calendar midpoint; fit s (bins) and m on one half; on the other half "
        "sell $1 cover at every window whose anchored D* is inside 1%..35%; LR = payout/premium; "
        "lambda* = LR - 1; 90% CI from the calendar block bootstrap on the test half")
DIRS = ("down", "up")
COLS = ["prem_gbm", "pay_gbm", "n_gbm", "prem_anchor", "prem_m", "prem_mcons", "pay", "n"]
MIN_TRAIN_EVENTS = 10


class Sink(object):
    def __init__(self):
        self.rows = []
        self.acc = {}
        self.acc_k = {}          # k-indexed rule (ktables.two_fold_k)
        self.k_fits = []

    def add(self, key, reps, point):
        a = self.acc.get(key)
        if a is None:
            self.acc[key] = [reps.copy(), point.copy()]
        else:
            a[0] += reps
            a[1] += point


def _solve_bins(d, z, vbar, cnt, target):
    from .cells import _solve_point
    n = cnt.sum()
    return _solve_point(d, z, vbar, cnt, n, target)


def two_fold(asset, wt, hname, H, w, ind, vv, start_min, split_minute, boot, cnt, vsum, edges, sink):
    from .cells import Z, NZ, _dir_freq, _coverage_hours
    h_min = H * 60
    sel = w > 0
    first = sel & (start_min + h_min <= split_minute)
    second = sel & (start_min >= split_minute)
    for fold, tr, te in (("A->B", first, second), ("B->A", second, first)):
        if tr.sum() < 20 or te.sum() < 20:
            continue
        trf = tr.astype(np.float64)
        n_tr = trf.sum()
        n_indep_tr = _coverage_hours((start_min[tr] // 60), H) / float(H)
        pt_all = (ind * trf[:, None]).sum(axis=0) / n_tr
        rep_n = boot.sums(trf)
        with np.errstate(invalid="ignore", divide="ignore"):
            rep_f = boot.sums(ind * trf[:, None]) / rep_n[:, None]
        cnt_tr = cnt[tr].sum(axis=0)
        vs_tr = vsum[tr].sum(axis=0)
        vbar = np.where(cnt_tr > 0, vs_tr / np.maximum(cnt_tr, 1e-300), np.exp(0.5 * (edges[:-1] + edges[1:])))
        vv_te = vv[te]
        tef = te.astype(np.float64)
        for d in DIRS:
            for zi in range(NZ):
                z = float(Z[zi])
                pt = float(_dir_freq(pt_all, d, zi, "touch"))
                pc = float(_dir_freq(pt_all, d, zi, "close"))
                if pt * n_indep_tr < MIN_TRAIN_EVENTS or pc * n_indep_tr < MIN_TRAIN_EVENTS:
                    continue
                s_tr, status = _solve_bins(d, z, vbar, cnt_tr, pc)
                if status != "ok":
                    continue
                m_tr = pt / (2.0 * pc)
                rt = _dir_freq(rep_f, d, zi, "touch")
                rc = _dir_freq(rep_f, d, zi, "close")
                with np.errstate(invalid="ignore", divide="ignore"):
                    m_rep = np.where(rc > 0, rt / (2.0 * np.where(rc > 0, rc, 1.0)), np.inf)
                m_cons = pct(m_rep, 95.0)
                if not np.isfinite(m_cons):
                    continue
                touch_te = _dir_freq(ind[te], d, zi, "touch")
                d_gbm = gbm.d_only(d, z, vv_te)
                d_anc = gbm.d_only(d, z, vv_te * s_tr)
                g_gbm = ((d_gbm >= 0.01) & (d_gbm <= 0.35)).astype(np.float64)
                g = ((d_anc >= 0.01) & (d_anc <= 0.35)).astype(np.float64)
                cols = np.zeros((len(w), len(COLS)))
                cols[te, 0] = 2 * d_gbm * g_gbm
                cols[te, 1] = touch_te * g_gbm
                cols[te, 2] = g_gbm
                cols[te, 3] = 2 * d_anc * g
                cols[te, 4] = 2 * d_anc * m_tr * g
                cols[te, 5] = 2 * d_anc * m_cons * g
                cols[te, 6] = touch_te * g
                cols[te, 7] = g
                point = cols.sum(axis=0)
                reps = boot.sums(cols)
                row = {"asset": asset, "window_type": wt, "horizon": hname, "direction": d,
                       "z_pct": round(100 * z, 2), "fold": fold,
                       "s_train": s_tr, "m_train": m_tr, "m_train_cons": m_cons,
                       "n_test_windows": int(tef.sum()), "n_sold": int(point[7]),
                       "test_touch_rate_sold": point[6] / point[7] if point[7] > 0 else None}
                row.update(_lrs(point, reps))
                sink.rows.append(row)
                for key in ((asset, wt, hname, d, fold), ("ALL", wt, hname, d, fold),
                            ("ALL", wt, hname, "both", fold), (asset, wt, hname, "both", fold)):
                    sink.add(key, reps, point)


def _ratio_ci(num_rep, den_rep):
    with np.errstate(invalid="ignore", divide="ignore"):
        r = np.where(den_rep > 0, num_rep / np.where(den_rep > 0, den_rep, 1.0), np.nan)
    return pct(r, 5.0), pct(r, 95.0)


def _lrs(point, reps):
    out = {}
    pairs = {"gbm": (1, 0), "anchor": (6, 3), "m": (6, 4), "mcons": (6, 5)}
    for name, (ip, iq) in pairs.items():
        lr = point[ip] / point[iq] if point[iq] > 0 else None
        lo, hi = _ratio_ci(reps[:, ip], reps[:, iq])
        out["LR_" + name] = [lr, lo, hi]
    return out


def summarise(sink, n_boot):
    out = []
    for key, (reps, point) in sorted(sink.acc.items(), key=lambda kv: tuple(str(x) for x in kv[0])):
        asset, wt, hname, d, fold = key
        row = {"asset": asset, "window_type": wt, "horizon": hname, "direction": d, "fold": fold,
               "n_sold": int(point[7]), "premium_m": point[4], "payout": point[6]}
        row.update(_lrs(point, reps))
        out.append(row)
    return out


def strip_reps(rows):
    return rows
