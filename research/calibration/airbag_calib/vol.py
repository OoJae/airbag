"""Trailing realised volatility: EWMA of 5-minute log returns.

v_j = (1 - a) v_{j-1} + a * r_j^2 / 5     (variance per minute)
a   = 1 - 2^(-5 / HL_minutes)            (half-life HL)

v_j uses returns up to the END of 5-minute block j, i.e. information through
minute 5(j+1).  A window starting at minute t uses v_{t//5 - 1}: no look-ahead.
This is exactly what a permissionless on-chain sampler can maintain (one
squared log return per crank, decayed by elapsed time), so the published
smile table s is defined relative to a reproducible sigma-hat.

Half-life per horizon is chosen by minimising the QLIKE loss of the forecast
v * h against the realised 5-minute variance over the window (Patton 2011,
J. Econometrics 160: QLIKE is robust to noise in the variance proxy).
"""

import numpy as np

HALF_LIFE_CANDIDATES_H = [1, 2, 4, 8, 12, 24, 48, 72, 120, 168, 240, 336, 504, 720, 1080, 1440]


def five_minute_prices(c):
    """Price at the end of each 5-minute block (last available close, ffilled)."""
    n5 = len(c) // 5
    cc = c[: n5 * 5].reshape(n5, 5)
    last = cc[:, 4].copy()
    for j in (3, 2, 1, 0):
        last = np.where(np.isnan(last), cc[:, j], last)
    good = ~np.isnan(last)
    idx = np.where(good, np.arange(n5), 0)
    np.maximum.accumulate(idx, out=idx)
    out = last[idx]
    first_good = int(np.argmax(good))
    out[:first_good] = last[first_good]
    return out


def five_minute_returns(c):
    p = five_minute_prices(c)
    r = np.zeros_like(p)
    r[1:] = np.diff(np.log(p))
    return r


def ewma(x, half_life_steps, v0):
    """Exact EWMA recursion v_j = (1-a) v_{j-1} + a x_j, evaluated in chunks."""
    a = 1.0 - 2.0 ** (-1.0 / half_life_steps)
    q = 1.0 - a
    out = np.empty_like(x, dtype=np.float64)
    chunk = 512
    pw_full = q ** np.arange(1, chunk + 1, dtype=np.float64)
    prev = float(v0)
    for s in range(0, len(x), chunk):
        xs = x[s: s + chunk]
        n = len(xs)
        pw = pw_full[:n]
        acc = np.cumsum(a * xs / pw)
        vals = pw * (prev + acc)
        out[s: s + n] = vals
        prev = float(vals[-1])
    return out


def ewma_var_per_minute(r5, half_life_hours, warmup_blocks):
    """EWMA variance per minute after each 5-minute block."""
    x = r5 * r5 / 5.0
    v0 = float(np.mean(x[1:warmup_blocks]))
    return ewma(x, half_life_hours * 12.0, v0)


def sigma_at(v, start_minutes_rel):
    """Variance-per-minute forecast available at each window start (relative minute)."""
    j = np.asarray(start_minutes_rel) // 5 - 1
    return v[j]


def realized_var(r5, start_minutes_rel, h_minutes):
    """Sum of squared 5-minute returns over [t, t+h) (t, h multiples of 5)."""
    cs = np.concatenate([[0.0], np.cumsum(r5 * r5)])
    j0 = np.asarray(start_minutes_rel) // 5
    j1 = j0 + h_minutes // 5
    return cs[j1] - cs[j0]


def qlike(rv, f):
    rv = np.maximum(rv, 1e-14)
    f = np.maximum(f, 1e-14)
    x = rv / f
    return float(np.mean(x - np.log(x) - 1.0))
