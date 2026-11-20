"""Window extraction from dense 1-minute OHLC arrays.

A window [t0, t0 + h) has:
  S0   open of minute t0 (the price when the claim is bought)
  minL min of 1-minute lows over minutes t0+1 .. t0+h-1  (first minute excluded:
       mimics the 30 s waiting period; the 1-minute bar cannot be split, so
       the whole first minute is dropped - see `minL_incl` for sensitivity)
  maxH max of 1-minute highs over the same minutes
  CT   close of minute t0+h-1, i.e. the price at T = t0 + h
Missing minutes are ignored for extrema; windows with too many missing
minutes, or no S0 / CT, are invalid.
"""

import numpy as np

INF = np.inf


class HourlyAgg(object):
    """Per-hour aggregates + sparse tables for O(1) range min/max over hours."""

    def __init__(self, o, h, l, c, m0):
        if m0 % 60 != 0:
            raise ValueError("minute grid must start on an hour boundary")
        self.m0 = m0
        n = len(c)
        nh = n // 60                      # complete hours only
        self.nh = nh
        O = o[: nh * 60].reshape(nh, 60)
        H = h[: nh * 60].reshape(nh, 60)
        L = l[: nh * 60].reshape(nh, 60)
        C = c[: nh * 60].reshape(nh, 60)
        Lf = np.where(np.isnan(L), INF, L)
        Hf = np.where(np.isnan(H), -INF, H)
        self.minL_full = Lf.min(axis=1)
        self.minL_ex1 = Lf[:, 1:].min(axis=1)
        self.maxH_full = Hf.max(axis=1)
        self.maxH_ex1 = Hf[:, 1:].max(axis=1)
        self.open_first = O[:, 0].copy()
        last = C[:, 59].copy()
        for j in (58, 57, 56, 55):        # tolerate up to 4 trailing missing minutes
            last = np.where(np.isnan(last), C[:, j], last)
        self.close_last = last
        self.nmiss_cum = np.concatenate([[0], np.cumsum(np.isnan(C).sum(axis=1))])
        self._smin = _sparse(self.minL_full, np.minimum)
        self._smax = _sparse(self.maxH_full, np.maximum)

    def hour_index(self, minute_abs):
        return (np.asarray(minute_abs) - self.m0) // 60

    def windows(self, k, H):
        """Hour-aligned windows starting at hour indices ``k`` lasting H hours."""
        k = np.asarray(k, dtype=np.int64)
        S0 = self.open_first[k]
        CT = self.close_last[k + H - 1]
        if H == 1:
            minL = self.minL_ex1[k].copy()
            maxH = self.maxH_ex1[k].copy()
            minL_incl = self.minL_full[k].copy()
        else:
            rest_min = _query(self._smin, np.minimum, k + 1, k + H)
            rest_max = _query(self._smax, np.maximum, k + 1, k + H)
            minL = np.minimum(self.minL_ex1[k], rest_min)
            maxH = np.maximum(self.maxH_ex1[k], rest_max)
            minL_incl = np.minimum(self.minL_full[k], rest_min)
        miss = self.nmiss_cum[k + H] - self.nmiss_cum[k]
        valid = (np.isfinite(S0) & np.isfinite(CT) & np.isfinite(minL) & np.isfinite(maxH)
                 & (miss <= np.maximum(2, 0.01 * 60 * H)))
        return {"S0": S0, "minL": minL, "maxH": maxH, "CT": CT, "valid": valid,
                "minL_incl": minL_incl, "miss": miss}


def minute_windows(o, h, l, c, m0, starts_abs, h_minutes):
    """Arbitrary minute-aligned windows (events and their controls)."""
    starts = np.asarray(starts_abs, dtype=np.int64) - m0
    n = len(starts)
    out = {k: np.full(n, np.nan) for k in ("S0", "minL", "maxH", "CT", "minL_incl")}
    out["miss"] = np.zeros(n, dtype=np.int64)
    for i, t in enumerate(starts):
        if t < 0 or t + h_minutes > len(c):
            continue
        Lw = l[t: t + h_minutes]
        Hw = h[t: t + h_minutes]
        Cw = c[t: t + h_minutes]
        out["S0"][i] = o[t]
        tailc = Cw[-5:][~np.isnan(Cw[-5:])]
        out["CT"][i] = tailc[-1] if len(tailc) else np.nan
        if np.all(np.isnan(Lw[1:])):
            continue
        out["minL"][i] = np.nanmin(Lw[1:])
        out["maxH"][i] = np.nanmax(Hw[1:])
        out["minL_incl"][i] = np.nanmin(Lw)
        out["miss"][i] = int(np.isnan(Cw).sum())
    out["valid"] = (np.isfinite(out["S0"]) & np.isfinite(out["CT"]) & np.isfinite(out["minL"])
                    & (out["miss"] <= max(2, 0.01 * h_minutes)))
    return out


def _sparse(arr, op):
    levels = [arr]
    j = 1
    while (1 << j) <= len(arr):
        prev = levels[-1]
        half = 1 << (j - 1)
        levels.append(op(prev[:-half], prev[half:]))
        j += 1
    return levels


def _query(levels, op, lo, hi):
    """op over arr[lo:hi] for vectors lo < hi."""
    length = hi - lo
    if np.any(length <= 0):
        raise ValueError("empty range in sparse-table query")
    j = np.floor(np.log2(length.astype(np.float64)) + 1e-9).astype(np.int64)
    out = np.empty(len(lo), dtype=np.float64)
    for jj in np.unique(j):
        sel = j == jj
        lev = levels[jj]
        out[sel] = op(lev[lo[sel]], lev[hi[sel] - (1 << jj)])
    return out
