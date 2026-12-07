"""The format-v2 ("C8") table core shared by to_tables.py (the generator) and
format_study.py (the study that chose it): the cell fitter `Format` and the validation
harness that prices the validation's own points with the float model.

`Format` builds a table keyed (asset, class, direction, horizon bucket, k or D0 bucket) from
sufficient statistics keyed (asset, family, direction, hb, tau group, k bin, D0 bin) on the
s grid (onchain_fit.py / format_study.build_panel).  Policy (docs/TABLES.md "Format v2"):
s = the calibration's point s of the cell (sum D(sigma_hat s) = closes: the pool anchor is
unbiased); m >= max(m floor, every reliable sub-bin and k-bin point covered at that s (own
rate, else BTC+SOL+ETH pooled), the cell point x 1.40/1.30 when thin, the GBM touch / 2D
for up barriers); empty cells take the dearer neighbour x 1.25.
"""

import datetime as dt
import json
import math

import numpy as np

import tablespec as T

YEAR_S = 31_536_000                                  # airbag_math SECONDS_PER_YEAR (365 d)
HOUR = 3_600
K_EDGES = np.array(T.K_EDGES)
NKB = len(K_EDGES) - 1
S_GRID = np.array(T.S_GRID_E4, dtype=np.float64) / 1e4
NJ = len(S_GRID)
LAM = T.LAMBDA
BAND = T.SALES_BAND
MARGIN_LP = T.K_MARGIN_LP_BPS / 10_000.0            # k axis: +-10 bps of log-price

# The Recoverable-first launch grid (keepers/rung-factory/src/presets.ts 'recoverable-first';
# research/montecarlo/FINDINGS_v2.md "Recommendation"): what the validation prices.
LAUNCH = {
    "launch_utc": "2026-11-27T20:00:00Z",
    "ladder_end_utc": "2027-01-01T00:00:00Z",
    "products": [
        {"id": "weekend-btc-down", "asset": "BTC", "direction": "down", "window": "weekend", "k": [1.6]},
        {"id": "weekend-sol-down", "asset": "SOL", "direction": "down", "window": "weekend", "k": [1.6]},
        {"id": "hitboard-btc-down", "asset": "BTC", "direction": "down", "window": "year-end", "k": [0.45, 0.9]},
        {"id": "hitboard-btc-up", "asset": "BTC", "direction": "up", "window": "year-end", "k": [0.45, 0.9]},
        {"id": "hitboard-sol-down", "asset": "SOL", "direction": "down", "window": "year-end", "k": [0.45, 0.9]},
        {"id": "hitboard-sol-up", "asset": "SOL", "direction": "up", "window": "year-end", "k": [0.45, 0.9]},
    ],
    "windows": {"weekend": {"family": "to_monday", "tau_h": [1, 52]},
                "year-end": {"family": "all", "tau_h": [66, 820], "endgame_family": "weekday", "endgame_tau_h": [1, 66]}},
    "ladder_cutoff_h": 66,
}


def phi_cdf(x):
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def d_close(direction, x, v):
    """Driftless-GBM close-beyond at log distance x > 0 (airbag_math digital_below / digital_above)."""
    if direction == "down":
        return phi_cdf(-x / v + 0.5 * v)
    return phi_cdf(-x / v - 0.5 * v)


def premium_alt_class(cls, end_ts, tau_s, bucket_margin_bps):
    """logic::premium_alt_class (docs/TABLES.md V2.19 S1): the to-Monday class when the frozen class is
    OTHER, the rung ends Monday 00:00 UTC and tau <= W' = 8 d + ceil(8 d x bucket_margin_bps / 1e4); else None."""
    if cls != T.CLASS_OTHER or end_ts % T.WEEK_S != T.MONDAY_OFFSET_S:
        return None
    w = T.CLASS_WINDOW_MAX_S + -(-T.CLASS_WINDOW_MAX_S * bucket_margin_bps // 10_000)
    return T.CLASS_TO_MONDAY if tau_s <= w else None


def dstar_f(direction, lnr_abs, vhat, s_e4, at_or_beyond):
    """The float model's D* at smile s_e4: driftless GBM at v = vhat * s (the degenerate v = 0 case is
    whether the spot is already at or beyond the barrier)."""
    v = vhat * s_e4 / 1e4
    if v > 0:
        return d_close(direction, lnr_abs, v)
    return float(at_or_beyond)


def premium_entry(direction, lnr_abs, vhat, k_lo_e4, frozen, alt, at_or_beyond=False, band=BAND, tie_abs=2e-11, tie_rel=1e-9):
    """airbag_guard::pricing::premium_entry in the float model (docs/TABLES.md V2.19 S1, V2.20).

    frozen = (m_e4, s_e4) of the frozen class, alt = the to-Monday (m_e4, s_e4) when premium_alt_class
    applies, else None.  V2.20: the premium's multiplier is M = max(m_f, m_a) and its loading floor
    D*_eff = F / M with F = max(m_f D*(s_f), m_a D*(s_a)), so the loading M max(p, D*_eff) = max(p M, F) is
    the dearer of the two entries' loadings at any fill p (the program rounds the floor up, in its fixed
    point).  `alt_m` / `alt_floor`: the to-Monday entry has the strictly larger m / floor loading (a tie keeps
    frozen); `s` is the smile of the entry with the larger floor loading.  The up refusal (V2.15) is at the
    larger s (vhat s^2 x 1e4 >= k_lo_e4); the sales band must hold for the D* of every entry considered.

    `near_tie` flags a floor comparison the float model cannot resolve: |m_a D_a - m_f D_f| within tie_rel of
    the larger loading plus tie_abs x (m_a + m_f) (the LUT D* agrees with the float D* to ~2e-11); the
    caller decides those exactly (the program compares D* bits x the I80F48 bits of m)."""
    m_f, s_f = frozen
    d_f = dstar_f(direction, lnr_abs, vhat, s_f, at_or_beyond)
    out = {"m": m_f, "s": s_f, "dstar": d_f, "alt_m": False, "alt_floor": False, "dstar_frozen": d_f, "dstar_alt": None, "near_tie": False}
    s_ref = s_f
    ds = [d_f]
    if alt is not None:
        m_a, s_a = alt
        d_a = dstar_f(direction, lnr_abs, vhat, s_a, at_or_beyond)
        out["dstar_alt"] = d_a
        ds.append(d_a)
        s_ref = max(s_f, s_a)
        la, lf = m_a * d_a, m_f * d_f
        out["near_tie"] = abs(la - lf) <= tie_rel * max(la, lf) + tie_abs * (m_a + m_f)
        m = max(m_f, m_a)
        out.update(m=m, dstar=max(la, lf) / m, alt_m=m_a > m_f, alt_floor=la > lf, s=s_a if la > lf else s_f)
    out["s_ref"] = s_ref
    out["refused"] = direction == "up" and vhat > 0 and k_lo_e4 < 2 ** 31 and vhat * (s_ref / 1e4) ** 2 * 1e4 >= k_lo_e4
    out["in_band"] = all(band[0] <= d <= band[1] for d in ds)
    out["dstar_lo"], out["dstar_hi"] = min(ds), max(ds)
    return out


def m_bits(m_e4):
    """airbag_guard pricing::path_mult_bits: the I80F48 bits of m = m_e4 / 1e4 as premium_params builds it (truncated)."""
    return (m_e4 << 48) // 10_000


def premium_floor_bits(frozen_m_e4, dstar_frozen_bits, alt_m_e4=None, dstar_alt_bits=None):
    """airbag_guard pricing::dearer_entry, exactly (docs/TABLES.md V2.20): (M, D*_eff bits) with
    D*_eff = ceil(max(D*_f bits x m_bits(m_f), D*_a bits x m_bits(m_a)) / m_bits(M)), at most 2^48."""
    if alt_m_e4 is None:
        return frozen_m_e4, dstar_frozen_bits
    m = max(frozen_m_e4, alt_m_e4)
    f = max(dstar_frozen_bits * m_bits(frozen_m_e4), dstar_alt_bits * m_bits(alt_m_e4))
    return m, min(-(-f // m_bits(m)), 1 << 48)


# ----------------------------------------------------------------------------- exact keys (V2.4) on the program's inputs
# The program's own arithmetic, reproduced in integers where it is exact (I80F48 / I32F96 truncation,
# fixed's floor sqrt) and in 60-digit Decimal where it is not (ln): docs/TABLES.md V2.4, V2.15.
def fx_bits(price, exponent):
    """airbag_guard price_to_fixed(price, exponent) as I80F48 bits (truncating division by 10^-exponent)."""
    if exponent >= 0:
        return price * 10 ** exponent << 48
    return (price << 48) // 10 ** (-exponent)


def isqrt_floor(n):
    return math.isqrt(n) if n > 0 else 0


def sigma_hat_bits(var_bits):
    """vol::sigma_eff(var, 1) = sqrt(var) in I80F48, rounded down (fixed's sqrt)."""
    return isqrt_floor(var_bits << 48)


def vhat96(var_bits, tau_s):
    """v_hat = widen(sigma_hat) x sqrt(tau / year) in I32F96 bits (each step truncated)."""
    t96 = (tau_s << 96) // YEAR_S
    rt96 = isqrt_floor(t96 << 96)
    return ((sigma_hat_bits(var_bits) << 48) * rt96) >> 96


def exact_keys(price, exponent, barrier_e8, var_bits, tau_s, margin_lp_bps, guard=1e-9):
    """k_e4, k_lo_e4, k_hi_e4 from the exact |ln(S/B)| (60 digits) of the program's I80F48 inputs, its
    I32F96 v_hat and delta (truncated); a quotient >= 2^31 or v_hat = 0 is u64::MAX.  Returns
    (keys, ambiguous, raw): `ambiguous` names the keys within `guard` (x 1e4 units) of an integer (or of
    2^31), whose floor the program's fixed-point ln could move; `raw` the exact quotients (float)."""
    import decimal
    u64max = 2 ** 64 - 1
    v = vhat96(var_bits, tau_s)
    if v <= 0:
        return {"k": u64max, "lo": u64max, "hi": u64max}, [], {}
    with decimal.localcontext() as lc:
        lc.prec = 60
        D = decimal.Decimal
        two96 = D(2) ** 96
        lnr = abs((D(fx_bits(price, exponent)) / D(fx_bits(barrier_e8, -8))).ln())
        vh = D(v) / two96
        delta = D((margin_lp_bps << 96) // 10_000) / two96
        raw = {"k": lnr, "lo": max(lnr - delta, D(0)), "hi": lnr + delta}
        keys, amb, qs = {}, [], {}
        g = D(guard)
        for name, x in raw.items():
            if x == 0:                  # ln = 0 or the clamp max(|ln| - delta, 0): exactly 0 on chain too
                keys[name], qs[name] = 0, 0.0
                continue
            q = x * 10_000 / vh
            qs[name] = float(q)
            if q >= 2 ** 31:
                keys[name] = u64max
                if q - 2 ** 31 < g:
                    amb.append(name)
                continue
            f = int(q.to_integral_value(rounding=decimal.ROUND_FLOOR))
            keys[name] = f
            if (q - f) < g or (f + 1 - q) < g:
                amb.append(name)
    return keys, amb, qs


def exact_up_refused(var_bits, tau_s, s_e4, k_lo_e4):
    """DigitalParts::up_smile_refused exactly (I32F96): v_hat * s * s * 1e4 >= k_lo_e4, s = s_e4 / 1e4
    truncated; k_lo_e4 >= 2^31 never refuses; a product beyond I32F96 refuses."""
    if k_lo_e4 >= 1 << 31:
        return False
    lim = 1 << (31 + 96)
    s96 = (s_e4 << 96) // 10_000
    x = (vhat96(var_bits, tau_s) * s96) >> 96
    if x >= lim:
        return True
    x = (x * s96) >> 96
    if x >= lim:
        return True
    x *= 10_000
    if x >= lim:
        return True
    return x >= k_lo_e4 << 96


def iso_to_ts(iso):
    return int(dt.datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())


def read_json(path):
    with open(path) as f:
        return json.load(f)


def bucket_index_int(value, bounds):
    """airbag_guard::pricing::bucket_index: first bound >= value, else the last bucket."""
    for i, b in enumerate(bounds):
        if value <= b:
            return i
    return len(bounds) - 1


def bucket_range_int(value, bounds, margin_bps):
    """programs/airbag_rungs logic::bucket_range (the horizon axis): the neighbour within margin_bps of a boundary."""
    i = bucket_index_int(value, bounds)
    margin = lambda b: -(-(b * margin_bps) // 10_000)  # noqa: E731  (div_ceil)
    lo = i - 1 if i > 0 and max(value - bounds[i - 1], 0) <= margin(bounds[i - 1]) else i
    hi = i + 1 if i + 1 < len(bounds) and max(bounds[i] - value, 0) <= margin(bounds[i]) else i
    return lo, hi


def bucket_of(value, bounds):
    """airbag_guard bucket_index: first bound >= value (last bucket above)."""
    for i, b in enumerate(bounds):
        if value <= b:
            return i
    return len(bounds) - 1


def bucket_range_f(value, bounds, margin_frac=T.BUCKET_MARGIN_BPS / 10_000.0):
    """logic::bucket_range for real-valued keys (k, D0): the neighbour within 10 % of a boundary."""
    i = bucket_of(value, bounds)
    lo = i - 1 if i > 0 and value - bounds[i - 1] <= bounds[i - 1] * margin_frac else i
    hi = i + 1 if i + 1 < len(bounds) and bounds[i] - value <= bounds[i] * margin_frac else i
    return lo, hi


def reliable(ni, et, ec):
    return ni >= T.MIN_INDEP and et >= T.MIN_EFF_EVENTS and ec >= T.MIN_EFF_EVENTS


def reference_rows(panel):
    """The validation's k-bin reference (to_tables.kgrid_reference without the MC column)."""
    rows, pooled = {}, {}
    for (a, f, d, hb, tg, kb), g in panel["kgrid"].items():
        p = pooled.setdefault((f, d, hb, tg, kb), {"n": 0, "t": 0, "c": 0, "ni": 0.0, "sk": 0.0, "sv": 0.0, "st": 0.0, "et": 0.0, "ec": 0.0})
        for q in ("n", "t", "c", "sk", "sv", "st"):
            p[q] += g[q]
        p["ni"] = max(p["ni"], g["ni"])
        p["et"] += g["t"] / g["n"] * g["ni"]
        p["ec"] += g["c"] / g["n"] * g["ni"]
    for key, g in list(panel["kgrid"].items()) + [(("ALL",) + k, v) for k, v in pooled.items()]:
        a, f, d, hb, tg, kb = key
        if not (1 <= kb <= 9):
            continue
        n = g["n"]
        et = g.get("et", g["t"] / n * g["ni"])
        ec = g.get("ec", g["c"] / n * g["ni"])
        rows[key] = {"p": g["t"] / n, "rel": reliable(g["ni"], et, ec), "k": g["sk"] / n, "v": g["sv"] / n, "tau": g["st"] / n}
    return rows


def ref_for(rows, a, f, d, hb, tg, kb):
    own, pool = rows.get((a, f, d, hb, tg, kb)), rows.get(("ALL", f, d, hb, tg, kb))
    if own and own["rel"]:
        return own, "own"
    if pool and pool["rel"]:
        return pool, "pooled"
    if own or pool:
        return own or pool, "thin"
    return None, "none"


# ----------------------------------------------------------------------------- the cell fitter
class Format(object):
    """One candidate format's table: cells (asset, cls, dir, hb, b) -> (m, s)."""

    def __init__(self, name, spec, panel, m_floor=1.0, families=None):
        self.name, self.spec, self.panel, self.m_floor = name, spec, panel, m_floor
        self.axis, self.bounds = spec["axis"], spec["bounds"]
        self.field, self.map = panel["fmt_maps"][spec.get("map", name)]
        self.cover_name = spec.get("map", name)
        self.margin_lp = spec.get("margin_lp", MARGIN_LP)
        self.class_axis = bool(spec.get("class"))
        self.s_rule = spec.get("s_rule", "point")
        # class axis: {"other": ..., "to_monday": ...} (tablespec.CLASS_FAMILIES); without one, the
        # caller passes the variants that share the table's buckets ({"launch": ..., "universal": ...})
        self.families = families if families is not None else dict(T.CLASS_FAMILIES)
        self.classes = list(self.families)
        self.table = {}

    def bucket_of_key(self, key):
        a, f, d, hb, tg, kb, d0b = key
        return int(self.map[kb if self.field == "kb" else d0b])

    def point_key(self, d, k, v):
        """The lookup value of a point: k, or D0 = D(sigma_hat, s = 1)."""
        return k if self.axis == "k" else d_close(d, k * v, v)

    def fit(self, rows):
        st = self.panel["stats"]
        by_cell = {}
        pooled = {}
        for key, g in st.items():
            a, f, d, hb, tg, kb, d0b = key
            by_cell.setdefault((a, f, d, hb, self.bucket_of_key(key)), []).append((tg, kb, g))
            p = pooled.setdefault((f, d, hb, tg, kb), {"n": np.zeros(NJ), "t": np.zeros(NJ), "c": np.zeros(NJ), "d": np.zeros(NJ), "ne": np.zeros(NJ), "te": np.zeros(NJ), "ce": np.zeros(NJ)})
            phi = g["all_ni"] / g["all_n"]
            for q in ("n", "t", "c", "d"):
                p[q] += g[q]
            p["ne"] += g["n"] * phi
            p["te"] += g["t"] * phi
            p["ce"] += g["c"] * phi
        # reliable k-bin points and their cell (s-independent)
        pts = {}
        for (a, f, d, hb, tg, kb), r in rows.items():
            if a == "ALL":
                continue
            ref, how = ref_for(rows, a, f, d, hb, tg, kb)
            if how not in ("own", "pooled"):
                continue
            sig = self.panel["sig"][a]["by_hb"][hb]
            for v in [r["v"]] + [sig[q] * math.sqrt(r["tau"] * HOUR / YEAR_S) for q in ("p10", "p50", "p90")]:
                b = bucket_of(self.point_key(d, r["k"], v), self.bounds)
                pts.setdefault((a, f, d, hb, b), []).append((r["k"] * v, v, ref["p"]))
        self._ctx = (by_cell, pooled, pts)
        for cls in self.classes:
            fams_by_hb = self.families[cls]
            for a in T.ASSETS:
                for d in T.DIRS:
                    for hb in range(T.NH):
                        for b in range(len(self.bounds)):
                            r = self._fit_cell(a, d, hb, b, fams_by_hb[hb], by_cell, pooled, pts)
                            if r is not None:
                                self.table[(a, cls, d, hb, b)] = r
        self._fallbacks()

    def smooth(self, max_step_k_e4, max_step_h_e4):
        """Enforce validate_tables' neighbour bound on s (docs/TABLES.md "Format v2"): where
        max(s) > R x min(s) between neighbouring k (or horizon) buckets, raise the smaller s to the
        first grid value >= max(s) / R and re-derive that cell's m at the new s (its coverage
        constraints still hold).  Only raises s, so it terminates; returns the cells it moved."""
        nb, moved = len(self.bounds), []
        for _ in range(200):
            changed = False
            for (a, cls, d, hb, b), e in sorted(self.table.items()):
                need = 0
                for (h2, b2, r) in ((hb, b - 1, max_step_k_e4), (hb, b + 1, max_step_k_e4), (hb - 1, b, max_step_h_e4), (hb + 1, b, max_step_h_e4)):
                    o = self.table.get((a, cls, d, h2, b2))
                    if o is not None and 0 <= b2 < nb:
                        need = max(need, -(-o["s_e4"] * 10_000 // r))
                if e["s_e4"] >= need:
                    continue
                j_min = next(j for j, v in enumerate(T.S_GRID_E4) if v >= need)
                r_new = None
                if not e.get("fallback"):
                    r_new = self._fit_cell(a, d, hb, b, self.families[cls][hb], *self._ctx, j_min=j_min)
                if r_new is None:      # a fallback (or no feasible m): keep its m, take the raised s
                    r_new = dict(e, s_e4=T.S_GRID_E4[j_min])
                r_new["smoothed_from_s_e4"] = e.get("smoothed_from_s_e4", e["s_e4"])
                self.table[(a, cls, d, hb, b)] = r_new
                moved.append((a, cls, d, hb, b))
                changed = True
            if not changed:
                return sorted(set(moved))
        raise RuntimeError("smoothing did not converge")

    def _fit_cell(self, a, d, hb, b, fams, by_cell, pooled, pts, j_min=0):
        S = S_GRID
        cons = [np.full(NJ, self.m_floor)]
        labels = ["floor m >= %.4f" % self.m_floor]
        price_d = np.zeros(NJ)
        emp_t = np.zeros(NJ)
        emp_c = np.zeros(NJ)
        n_tot = np.zeros(NJ)
        any_ = False
        for f in fams:
            members = by_cell.get((a, f, d, hb, b), [])
            if not members:
                continue
            any_ = True
            n = np.zeros(NJ); t = np.zeros(NJ); c = np.zeros(NJ); dd = np.zeros(NJ); gg = np.zeros(NJ)
            subs = {}
            for tg, kb, g in members:
                s_ = subs.setdefault((tg, kb), {"n": np.zeros(NJ), "t": np.zeros(NJ), "c": np.zeros(NJ), "d": np.zeros(NJ), "ne": np.zeros(NJ), "te": np.zeros(NJ), "ce": np.zeros(NJ)})
                phi = g["all_ni"] / g["all_n"]
                for q in ("n", "t", "c", "d"):
                    s_[q] += g[q]
                s_["ne"] += g["n"] * phi
                s_["te"] += g["t"] * phi
                s_["ce"] += g["c"] * phi
                n += g["n"]; t += g["t"]; c += g["c"]; dd += g["d"]
                if d == "up":
                    gg += g["g"]
            with np.errstate(divide="ignore", invalid="ignore"):
                for (tg, kb), s_ in subs.items():
                    own_rel = (s_["ne"] >= T.MIN_INDEP) & (s_["te"] >= T.MIN_EFF_EVENTS) & (s_["ce"] >= T.MIN_EFF_EVENTS)
                    p = pooled[(f, d, hb, tg, kb)]
                    pool_rel = (p["ne"] >= T.MIN_INDEP) & (p["te"] >= T.MIN_EFF_EVENTS) & (p["ce"] >= T.MIN_EFF_EVENTS)
                    have = (s_["n"] > 0) & (s_["d"] > 0)
                    need_own = np.where(have, s_["t"] / (2 * s_["d"]), 0.0)
                    rate_p = np.where(p["n"] > 0, p["t"] / np.maximum(p["n"], 1), 0.0)
                    need_pool = np.maximum(np.where(have, rate_p * s_["n"] / (2 * s_["d"]), 0.0), np.where(p["d"] > 0, p["t"] / (2 * p["d"]), 0.0))
                    cons.append(np.where(have & own_rel, need_own, np.where(have & pool_rel, need_pool, 0.0)))
                    labels.append("%s tg%d k%s sub-bin" % (f, tg, T.K_EDGES[kb]))
                cov = self.panel["cover"].get((self.cover_name, a, f, d, hb, b))
                phi_c = cov[1] / cov[0] if cov and cov[0] > 0 else 0.0
                rel = (n * phi_c >= T.MIN_INDEP) & (t * phi_c >= T.MIN_EFF_EVENTS) & (c * phi_c >= T.MIN_EFF_EVENTS)
                point = np.where(dd > 0, t / (2 * dd), 0.0)
                cons.append(np.where(rel, point, point * T.THIN_LOADING))
                labels.append("%s cell point (x 1.40/1.30 if thin)" % f)
                if d == "up":
                    cons.append(np.where(dd > 0, gg / (2 * dd), 0.0))
                    labels.append("%s GBM up floor (P3)" % f)
                for (x, v, rate) in pts.get((a, f, d, hb, b), []):
                    dv = np.array([d_close(d, x, v * s) for s in S])
                    ok = (dv >= BAND[0]) & (dv <= BAND[1])
                    cons.append(np.where(ok, rate / (2 * np.maximum(dv, 1e-12)) * (1 + T.POINT_SLACK), 0.0))
                    labels.append("%s k-bin point" % f)
            price_d += dd
            emp_t += t
            emp_c += c
            n_tot += n
        if not any_ or n_tot.max() <= 0:
            return None
        m = np.max(np.vstack(cons), axis=0)
        m_e4 = np.ceil(m * 1e4 - 1e-9)
        feasible = (m_e4 <= T.U16_MAX) & (n_tot >= 0.5 * n_tot.max()) & (n_tot > 0) & (np.arange(NJ) >= j_min)
        with np.errstate(divide="ignore", invalid="ignore"):
            ratio = np.where(emp_t > 0, m_e4 / 1e4 * 2 * price_d / emp_t, np.inf)
        if not feasible.any():
            return None
        j = None
        if self.s_rule == "point":
            # the calibration's anchor: s with sum D(sigma_hat s) = closes on the pairs sellable at s
            # (narrow k / D0 cells: m and s are otherwise degenerate, and the program's independent
            # max of m and s at a boundary multiplies two different trade-offs)
            ok = (m_e4 <= T.U16_MAX) & (emp_c > 0) & (n_tot > 0) & (np.arange(NJ) >= j_min)
            if ok.any():
                cand = np.flatnonzero(ok)
                j = int(cand[np.argmin(np.abs(price_d[cand] - emp_c[cand]) / emp_c[cand])])
        if j is None:
            if np.isfinite(ratio[feasible]).any():
                j = int(np.flatnonzero(feasible)[np.argmin(ratio[feasible])])
            else:
                j = int(np.flatnonzero(feasible)[np.argmax(n_tot[feasible])])
        stack = np.vstack(cons)
        return {"m_e4": int(m_e4[j]), "s_e4": int(T.S_GRID_E4[j]), "ratio": float(ratio[j]) if np.isfinite(ratio[j]) else None,
                "binding": labels[int(np.argmax(stack[:, j]))], "n": float(n_tot[j]), "t": float(emp_t[j]), "c": float(emp_c[j]),
                "anchor_bias": float(price_d[j] / emp_c[j]) if emp_c[j] > 0 else None}

    def _fallbacks(self):
        nb = len(self.bounds)
        for cls in self.classes:
            for a in T.ASSETS:
                for d in T.DIRS:
                    for _ in range(T.NH * nb):
                        todo = [(hb, b) for hb in range(T.NH) for b in range(nb) if (a, cls, d, hb, b) not in self.table]
                        if not todo:
                            break
                        for hb, b in todo:
                            nbs = [self.table[(a, cls, d, h, q)] for h, q in ((hb, b - 1), (hb, b + 1), (hb - 1, b), (hb + 1, b)) if (a, cls, d, h, q) in self.table and not self.table[(a, cls, d, h, q)].get("fallback")]
                            if nbs:
                                self.table[(a, cls, d, hb, b)] = {"m_e4": min(T.U16_MAX, int(math.ceil(max(x["m_e4"] for x in nbs) * T.FALLBACK_BUFFER - 1e-9))), "s_e4": max(x["s_e4"] for x in nbs), "fallback": True}
                        for hb, b in todo:   # second pass: neighbours that are themselves fallbacks
                            if (a, cls, d, hb, b) not in self.table:
                                nbs = [self.table[(a, cls, d, h, q)] for h, q in ((hb, b - 1), (hb, b + 1), (hb - 1, b), (hb + 1, b)) if (a, cls, d, h, q) in self.table]
                                if nbs:
                                    self.table[(a, cls, d, hb, b)] = {"m_e4": min(T.U16_MAX, int(math.ceil(max(x["m_e4"] for x in nbs) * T.FALLBACK_BUFFER - 1e-9))), "s_e4": max(x["s_e4"] for x in nbs), "fallback": True}

    def entry(self, cls, a, d, tau_s, k, v, dist_bps):
        """logic::table_entry generalised: the horizon axis as now (10 % of the boundary); the
        k / D0 axis: every bucket reachable by a +-MARGIN_LP move of the print (or 10 % of the
        boundary for the "relative" variant)."""
        h0, h1 = bucket_range_int(max(tau_s, 0), T.HORIZON_BOUNDS_S, T.BUCKET_MARGIN_BPS)
        if self.spec.get("margin") == "relative":
            b0, b1 = bucket_range_f(self.point_key(d, k, v), self.bounds)
        else:
            x = k * v
            ends = [bucket_of(self.point_key(d, max(x + e, 1e-12) / v, v), self.bounds) for e in (-self.margin_lp, self.margin_lp)]
            b0, b1 = min(ends), max(ends)
        m = s = 0
        for h in range(h0, h1 + 1):
            for b in range(b0, b1 + 1):
                e = self.table[(a, cls, d, h, b)]
                m, s = max(m, e["m_e4"]), max(s, e["s_e4"])
        return m, s


# ----------------------------------------------------------------------------- the validation's points
def price(fmt, cls, a, d, k, tau_h, sigma):
    tau_s = int(round(tau_h * HOUR))
    v = sigma * math.sqrt(tau_s / YEAR_S)
    x = k * v
    z = (-math.expm1(-x)) if d == "down" else math.expm1(x)
    dist = int(math.floor(z * 10_000 + 1e-9))
    m_e4, s_e4 = fmt.entry(cls, a, d, tau_s, k, v, dist)
    dstar = d_close(d, x, v * s_e4 / 1e4)
    sellable = 100 <= math.floor(dstar * 1e4) <= 3_500
    return {"m_e4": m_e4, "s_e4": s_e4, "dstar": dstar, "sellable": sellable, "model": 2 * dstar * m_e4 / 1e4}


def cls_for(fmt, family, hb, prefer="launch"):
    """Which table/class prices a window family at a horizon bucket."""
    if fmt.class_axis:
        return "to_monday" if family == "to_monday" else "other"
    return prefer if family in fmt.families[prefer][hb] else "universal"


def tau_bin(tau_h):
    for hb, groups in enumerate(T.TAU_GROUPS_H):
        for tg, (lo, hi) in enumerate(groups):
            if lo < tau_h <= hi:
                return hb, tg
    return None


def k_bin(k):
    return int(np.clip(np.searchsorted(K_EDGES, k, side="right") - 1, 0, NKB - 1))


def evaluate(fmt, rows, sig_levels):
    pts = []
    L = LAUNCH
    ladder_tau = (iso_to_ts(L["ladder_end_utc"]) - iso_to_ts(L["launch_utc"])) / 3600.0
    win = L["windows"]

    def judge(p, ref, how):
        p["empirical"] = ref["p"] if ref else None
        p["ref"] = how
        p["ratio"] = (p["model"] / ref["p"]) if (ref and ref["p"] > 0) else None
        return p

    for prod in L["products"]:
        a, d = prod["asset"], prod["direction"]
        fam = win[prod["window"]]["family"]
        lo, hi = win[prod["window"]]["tau_h"]
        tau_c = 52.0 if prod["window"] == "weekend" else ladder_tau
        for k0 in prod["k"]:
            for lvl in ("p10", "p50", "p90"):
                hb, tg = tau_bin(tau_c)
                sg = sig_levels[a]["by_hb"][hb][lvl]
                cls = cls_for(fmt, fam, hb)
                kk = k0
                q = price(fmt, cls, a, d, kk, tau_c, sg)
                for _ in range(400):
                    if not (q["dstar"] > 0.345 or q["dstar"] < 0.015):
                        break
                    kk = round(kk + (0.01 if q["dstar"] > 0.345 else -0.01), 2)
                    if kk < 0.05:
                        break
                    q = price(fmt, cls, a, d, kk, tau_c, sg)
                kb = k_bin(kk)
                ref, how = ref_for(rows, a, fam, d, hb, tg, kb)
                at = rows.get((a, fam, d, hb, tg, kb)) or ref
                qb = price(fmt, cls, a, d, at["k"], at["tau"], sg) if at else q
                p = {"kind": "create", "product": "%s k%s %s" % (prod["id"], k0, lvl), "asset": a, "dir": d, "family": fam, "bin": (hb, tg, kb),
                     "k": kk, "sellable": q["sellable"], "model": qb["model"], "m_e4": q["m_e4"], "s_e4": q["s_e4"]}
                pts.append(judge(p, ref, how))
        spans = [(fam, lo, hi, None)]
        if prod["window"] == "year-end":
            spans.append((win["year-end"]["endgame_family"],) + tuple(win["year-end"]["endgame_tau_h"]) + ("universal",))
        for f, lo_, hi_, force in spans:
            for (ra, rf, rd, hb, tg, kb), r in rows.items():
                if ra != a or rf != f or rd != d or not (lo_ < r["tau"] <= hi_):
                    continue
                cls = cls_for(fmt, f, hb, prefer=force or "launch")
                sigma = r["v"] / math.sqrt(r["tau"] * HOUR / YEAR_S)
                q = price(fmt, cls, a, d, r["k"], r["tau"], sigma)
                ref, how = ref_for(rows, a, f, d, hb, tg, kb)
                p = {"kind": "life", "product": prod["id"] + (" endgame" if force else ""), "asset": a, "dir": d, "family": f, "bin": (hb, tg, kb),
                     "sellable": q["sellable"], "model": q["model"]}
                pts.append(judge(p, ref, how))
    sweep = []
    for (a, f, d, hb, tg, kb), r in rows.items():
        if a == "ALL":
            continue
        fams = set().union(*[set(x[hb]) for x in fmt.families.values()])
        if f not in fams:
            continue
        cls = cls_for(fmt, f, hb)
        sigma = r["v"] / math.sqrt(r["tau"] * HOUR / YEAR_S)
        q = price(fmt, cls, a, d, r["k"], r["tau"], sigma)
        ref, how = ref_for(rows, a, f, d, hb, tg, kb)
        sweep.append(judge({"kind": "sweep", "asset": a, "dir": d, "family": f, "bin": (hb, tg, kb), "sellable": q["sellable"], "model": q["model"]}, ref, how))
    return pts, sweep


def summarise(points):
    sel = [p for p in points if p["sellable"] and p["ratio"] is not None]
    relp = [p for p in sel if p["ref"] in ("own", "pooled")]
    thin = [p for p in sel if p["ref"] == "thin"]
    r = np.array([p["ratio"] for p in relp]) if relp else np.array([np.nan])
    ra = np.array([p["ratio"] for p in sel]) if sel else np.array([np.nan])
    return {
        "sellable_points": len([p for p in points if p["sellable"]]),
        "with_reliable_ref": len(relp),
        "with_thin_ref": len(thin),
        "median": float(np.median(r)), "p25": float(np.percentile(r, 25)), "p75": float(np.percentile(r, 75)), "p90": float(np.percentile(r, 90)),
        "median_all_refs": float(np.median(ra)),
        "worst_margin_after_lambda": float(np.min(r) * (1 + LAM) - 1),
        "below_reliable": int(sum(1 for p in relp if p["ratio"] < 1)),
        "below_thin": int(sum(1 for p in thin if p["ratio"] < 1)),
        "below_thin_after_lambda": int(sum(1 for p in thin if p["ratio"] * (1 + LAM) < 1)),
    }


def by_product(points):
    out = {}
    for p in points:
        if p["sellable"] and p["ratio"] is not None and p["ref"] in ("own", "pooled"):
            out.setdefault(p["product"].split(" k")[0], []).append(p["ratio"])
    return {k: {"n": len(v), "median": float(np.median(v)), "min": float(np.min(v))} for k, v in sorted(out.items())}


def creation_rows(points):
    return [{"rung": p["product"], "model": round(p["model"], 5), "empirical": p["empirical"] and round(p["empirical"], 5), "ref": p["ref"],
             "ratio": p["ratio"] and round(p["ratio"], 4), "m_e4": p["m_e4"], "s_e4": p["s_e4"], "k_placed": p["k"], "sellable": p["sellable"]}
            for p in points if p["kind"] == "create" and p["product"].endswith("p50")]


