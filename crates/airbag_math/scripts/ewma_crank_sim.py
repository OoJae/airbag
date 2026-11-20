# EWMA vol-crank bias by keeper cadence (REVIEW.md P6). f64 mirror of
# airbag_math::vol::ewma_variance_update:
#   var' = var + (1 - 2^(-dt/h)) * (r^2 * year / dt - var),  r = ln(S_now / S_prev).
# Driftless GBM, sigma = 70 %, one print per second, h = 6 h, min interval 60 s, max print
# age 30 s (airbag_rungs Policy defaults vol_min_interval_s / vol_max_age_s).
# The honest keeper cranks on a fixed grid with the newest print. The attacker cranks just
# before the keeper's next valid slot (or at last + 60 + 30) with the print of the last
# 30 s that lowers the variance most. Prints the time-weighted sigma_est / sigma_true.
# Usage: python3 scripts/ewma_crank_sim.py   (numpy)
import numpy as np
YEAR = 31_536_000.0
def run(seed, sigma=0.7, days=8, h=6*3600, min_int=60, max_age=30, keeper_every=300, attacker=True, burn_days=2):
    rng = np.random.default_rng(seed)
    n = days * 86400
    lnS = np.concatenate([[0.0], np.cumsum(rng.standard_normal(n) * sigma / np.sqrt(YEAR))])
    var = sigma ** 2
    last_t, last = 0, 0.0
    hist_t, hist_v = [], []
    while True:
        slot = ((last_t + min_int + keeper_every - 1) // keeper_every) * keeper_every  # keeper's next valid slot
        if attacker:
            t = min(last_t + min_int + max_age, slot - 1) if slot - 1 >= last_t + min_int else None
            if t is not None and t <= n:
                lo = max(t - max_age, last_t + min_int)
                w = lnS[lo:t + 1] - last
                dts = (np.arange(lo, t + 1) - last_t).astype(float)
                post = var + (1.0 - 2.0 ** (-dts / h)) * (w * w * YEAR / dts - var)
                k = int(np.argmin(post))
                new_t, new_var = lo + k, post[k]
                hist_t.append(t); hist_v.append(var)
                var, last_t, last = new_var, new_t, lnS[new_t]
                continue
        t = slot
        if t > n: break
        r = lnS[t] - last; dt = t - last_t
        hist_t.append(t); hist_v.append(var)
        var = var + (1.0 - 2.0 ** (-dt / h)) * (r * r * YEAR / dt - var)
        last_t, last = t, lnS[t]
        if last_t > n - 200: break
    ht = np.array(hist_t); hv = np.array(hist_v)
    # time-weighted mean variance after burn-in
    m = ht > burn_days * 86400
    dt = np.diff(ht[m], append=n)
    return np.sqrt(np.sum(hv[m] * dt) / np.sum(dt)) / sigma

for ke in [60, 120, 300, 1800]:
    hon = np.mean([run(s, keeper_every=ke, attacker=False) for s in range(3)])
    att = [run(s, keeper_every=ke, attacker=True) for s in range(3)]
    print("keeper every %5ds: honest %.3f, hindsight attacker %.3f (%s)" % (ke, hon, np.mean(att), ", ".join("%.3f" % a for a in att)))
