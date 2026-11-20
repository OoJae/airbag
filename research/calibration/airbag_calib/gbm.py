"""Normal CDF (numpy only) and driftless-GBM barrier formulas.

Model (zero rates, S a martingale): ln S_T = ln S_0 - v^2/2 + v Z, v = sigma*sqrt(tau).

Down barrier B = S0 (1 - z):
    D_B      = P(S_T <= B)          = Phi(-d2),   d2 = ln(S0/B)/v - v/2
    P_touch  = P(min S <= B)        = Phi(-d2) + (S0/B) Phi(-d1),  d1 = d2 + v
             = 2 D_B - Put(B)/B     (reflection, as in champion.md 4.2)
Up barrier H = S0 (1 + z):
    D_H      = P(S_T >= H)          = Phi(d2'),   d2' = ln(S0/H)/v - v/2
    P_touch  = P(max S >= H)        = Phi(d2') + (S0/H) Phi(d1'), d1' = d2' + v
             = 2 D_H + Call(H)/H
Continuous monitoring; 1-minute OHLC lows/highs are the continuous extrema of
traded prices, so the continuous formula is the right comparison.
"""

import numpy as np

_SQRT_2PI = 2.5066282746310002


def norm_cdf(x):
    """Standard normal CDF, vectorised, double precision.

    Phi(-|x|) is computed directly (no 1 - p cancellation):
      |x| < 3   Hart's (1968) rational approximation as given by West (2005),
                relative error < 2e-14;
      |x| >= 3  40-term continued fraction for the Mills ratio,
                Phi(-x) = phi(x) / (x + 1/(x + 2/(x + 3/(x + ...)))),
                relative error < 1e-14 down to x = -38 (Phi ~ 1e-316).
    tests/test_calib.py checks |error| < 1e-14 and relative error < 1e-12 on
    -37 < x < 0 against math.erfc.
    """
    x = np.asarray(x, dtype=np.float64)
    shape = x.shape
    x = x.ravel()
    ax = np.abs(x)
    p = np.zeros_like(ax)
    lo = ax < 3.0
    a = ax[lo]
    num = 3.52624965998911e-02 * a + 0.700383064443688
    num = num * a + 6.37396220353165
    num = num * a + 33.912866078383
    num = num * a + 112.079291497871
    num = num * a + 221.213596169931
    num = num * a + 220.206867912376
    den = 8.83883476483184e-02 * a + 1.75566716318264
    den = den * a + 16.064177579207
    den = den * a + 86.7807322029461
    den = den * a + 296.564248779674
    den = den * a + 637.333633378831
    den = den * a + 793.826512519948
    den = den * a + 440.413735824752
    p[lo] = np.exp(-0.5 * a * a) * num / den
    hi = (~lo) & (ax < 38.5)
    a = ax[hi]
    b = a.copy()
    for n in range(40, 0, -1):
        b = a + n / b
    p[hi] = np.exp(-0.5 * a * a) / b / _SQRT_2PI
    p[np.isnan(x)] = np.nan
    out = np.where(x > 0, 1.0 - p, p)
    return out.reshape(shape)


def down_probs(z, v):
    """(D_B, P_touch) for a down barrier at distance z (fraction), v = sigma*sqrt(tau)."""
    v = np.asarray(v, dtype=np.float64)
    k = -np.log1p(-z)
    with np.errstate(divide="ignore", invalid="ignore"):
        d2 = k / v - 0.5 * v
    d1 = d2 + v
    d = norm_cdf(-d2)
    t = d + norm_cdf(-d1) / (1.0 - z)
    return d, np.minimum(t, 1.0)


def up_probs(z, v):
    """(D_H, P_touch) for an up barrier at distance z (fraction)."""
    v = np.asarray(v, dtype=np.float64)
    k = np.log1p(z)
    with np.errstate(divide="ignore", invalid="ignore"):
        d2 = -k / v - 0.5 * v
    d1 = d2 + v
    d = norm_cdf(d2)
    t = d + norm_cdf(d1) / (1.0 + z)
    return d, np.minimum(t, 1.0)


def probs(direction, z, v):
    if direction == "down":
        return down_probs(z, v)
    if direction == "up":
        return up_probs(z, v)
    if direction == "pooled":
        dd, td = down_probs(z, v)
        du, tu = up_probs(z, v)
        return 0.5 * (dd + du), 0.5 * (td + tu)
    raise ValueError(direction)


def d_only(direction, z, v):
    """Close-beyond probability only (cheaper than ``probs``)."""
    v = np.asarray(v, dtype=np.float64)
    with np.errstate(divide="ignore", invalid="ignore"):
        if direction == "down":
            return norm_cdf(-(-np.log1p(-z) / v - 0.5 * v))
        if direction == "up":
            return norm_cdf(-np.log1p(z) / v - 0.5 * v)
        if direction == "pooled":
            return 0.5 * (d_only("down", z, v) + d_only("up", z, v))
    raise ValueError(direction)


def mean_d(direction, z, v, s):
    return float(np.mean(d_only(direction, z, v * s)))


def solve_s(direction, z, v, target, s_lo=0.05, s_hi=60.0, iters=80):
    """Smallest s with mean_i D(v_i * s) = target on the increasing branch.

    Returns (s, status) with status in {"ok", "below_range", "unattainable",
    "no_events"}.  D is increasing in s for down barriers; for up barriers it
    rises then falls (the -v^2/2 log drift), so we search below the maximiser.
    """
    v = np.asarray(v, dtype=np.float64)
    if not np.isfinite(target) or target <= 0.0:
        return float("nan"), "no_events"
    grid = np.exp(np.linspace(np.log(s_lo), np.log(s_hi), 241))
    vals = np.array([mean_d(direction, z, v, s) for s in grid])
    kmax = int(np.argmax(vals))
    if target > vals[kmax]:
        return float("nan"), "unattainable"
    if target <= vals[0]:
        return float("nan"), "below_range"
    j = int(np.searchsorted(vals[: kmax + 1], target))   # vals[j-1] < target <= vals[j]
    lo, hi = np.log(grid[j - 1]), np.log(grid[j])
    for _ in range(iters):
        mid = 0.5 * (lo + hi)
        if mean_d(direction, z, v, np.exp(mid)) < target:
            lo = mid
        else:
            hi = mid
    return float(np.exp(0.5 * (lo + hi))), "ok"
