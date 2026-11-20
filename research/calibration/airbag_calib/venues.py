"""Cross-venue wick check: how conservative are Binance spot lows?

Airbag settles on Pyth.  Pyth's free 1-minute history is closed (see
pyth_probe.py), so this module measures the single-venue wick premium with
free public candles from two USD venues and a consensus rule:

  Binance  (USDT)  data.binance.vision bulk files (already cached)
  Coinbase (USD)   GET https://api.exchange.coinbase.com/products/<P>/candles?granularity=60
                   rows [time, low, high, open, close, volume], <= 300 per call
  Bitstamp (USD)   GET https://www.bitstamp.net/api/v2/ohlc/<pair>/?step=60&limit=1000&start=<unix>

Consensus touch = at least 2 of the 3 venues touch the barrier (each relative
to its own window-start price).  Pyth's aggregate is a (confidence-weighted)
median of publisher prices, and for any median-type aggregate
    min_t median_v p_v(t) >= median_v min_t p_v(t),
so "2 of 3 venue lows reached B" is an UPPER bound on touches of an
instantaneous 3-venue median price: Binance-vs-consensus is a conservative
(lower) estimate of how much Binance overstates median-price touches.

If PYTH_PRO_TOKEN is set, Pyth Pro 1-minute history (bearer token,
https://pyth.dourolabs.app/v1/real_time/history) is fetched for the same days
and reported as a fourth series.  Without a token this path is skipped.
"""

import datetime as dt
import json
import os
import time

import numpy as np

from . import binance, common
from .windows import HourlyAgg

VDIR = os.path.join(common.DATA, "venues")
HORIZONS = [("1h", 1), ("4h", 4), ("24h", 24)]
Z_SHOW = [0.005, 0.01, 0.02, 0.03, 0.05, 0.065, 0.08, 0.10, 0.15]


def _days(months):
    out = []
    for ym in months:
        y, m = [int(x) for x in ym.split("-")]
        d = dt.date(y, m, 1)
        while d.month == m:
            out.append(d)
            d += dt.timedelta(days=1)
    return out


def _cache_path(venue, sym, day):
    return os.path.join(VDIR, venue, sym, day.isoformat() + ".json")


def _fetch_coinbase_day(product, day):
    t = int(dt.datetime(day.year, day.month, day.day, tzinfo=common.UTC).timestamp())
    rows = []
    for c in range(6):                                   # 6 x 4h = 1 day, 240 candles each
        a = t + c * 4 * 3600
        b = a + 4 * 3600 - 60
        url = ("https://api.exchange.coinbase.com/products/%s/candles?granularity=60&start=%s&end=%s"
               % (product, dt.datetime.fromtimestamp(a, tz=common.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                  dt.datetime.fromtimestamp(b, tz=common.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")))
        _st, body = common.http_get(url, timeout=30)
        for r in json.loads(body):
            # [time, low, high, open, close, volume]
            rows.append([int(r[0]), float(r[3]), float(r[2]), float(r[1]), float(r[4])])
        time.sleep(0.25)
    return rows


def _fetch_bitstamp_day(pair, day):
    t = int(dt.datetime(day.year, day.month, day.day, tzinfo=common.UTC).timestamp())
    rows = []
    for a in (t, t + 1000 * 60):
        lim = 1000 if a == t else 440
        url = "https://www.bitstamp.net/api/v2/ohlc/%s/?step=60&limit=%d&start=%d" % (pair, lim, a)
        _st, body = common.http_get(url, timeout=30)
        for r in json.loads(body)["data"]["ohlc"]:
            ts = int(r["timestamp"])
            if t <= ts < t + 86400:
                rows.append([ts, float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"])])
        time.sleep(0.25)
    return rows


def _fetch_pyth_day(symbol, day, token):
    t = int(dt.datetime(day.year, day.month, day.day, tzinfo=common.UTC).timestamp())
    url = ("https://pyth.dourolabs.app/v1/real_time/history?symbol=%s&resolution=1&from=%d&to=%d"
           % (symbol, t, t + 86400 - 60))
    _st, body = common.http_get(url, headers={"Authorization": "Bearer " + token}, timeout=60)
    j = json.loads(body)
    if j.get("s") != "ok":
        return []
    return [[int(a), float(o), float(h), float(l), float(c)]
            for a, o, h, l, c in zip(j["t"], j["o"], j["h"], j["l"], j["c"])]


def fetch(venue, sym, days, log, token=None):
    fn = {"coinbase": _fetch_coinbase_day, "bitstamp": _fetch_bitstamp_day}.get(venue)
    out = []
    for day in days:
        p = _cache_path(venue, sym, day)
        if os.path.exists(p):
            out.extend(json.load(open(p)))
            continue
        if venue == "pyth":
            rows = _fetch_pyth_day(sym, day, token)
        else:
            rows = fn(sym, day)
        common.ensure_dir(os.path.dirname(p))
        with open(p + ".part", "w") as f:
            json.dump(rows, f)
        os.replace(p + ".part", p)
        out.extend(rows)
        if day.day == 1:
            log("    %s %s %s: %d rows" % (venue, sym, day.isoformat(), len(rows)))
    return out


def _dense(rows, m_start, n):
    o, h, l, c = (np.full(n, np.nan) for _ in range(4))
    if rows:
        a = np.array(rows, dtype=np.float64)
        idx = (a[:, 0] // 60).astype(np.int64) - m_start
        ok = (idx >= 0) & (idx < n)
        o[idx[ok]], h[idx[ok]], l[idx[ok]], c[idx[ok]] = a[ok, 1], a[ok, 2], a[ok, 3], a[ok, 4]
    return o, h, l, c


def _window_flags(agg, k, H):
    w = agg.windows(k, H)
    S0, minL, maxH, CT = w["S0"], w["minL"], w["maxH"], w["CT"]
    z = np.array(Z_SHOW)
    with np.errstate(invalid="ignore"):
        td = minL[:, None] <= S0[:, None] * (1 - z)
        tu = maxH[:, None] >= S0[:, None] * (1 + z)
        mae = 1.0 - minL / S0
        mfe = maxH / S0 - 1.0
    valid = np.isfinite(S0) & np.isfinite(CT) & np.isfinite(minL) & np.isfinite(maxH)
    return td, tu, mae, mfe, valid, w["miss"]


def run(months="2025-10,2026-10", log=print):
    months = [m.strip() for m in months.split(",") if m.strip()]
    days = _days(months)
    token = os.environ.get("PYTH_PRO_TOKEN")
    venues = ["binance", "coinbase", "bitstamp"] + (["pyth"] if token else [])
    result = {"months": months, "venues": venues,
              "pyth_included": bool(token),
              "consensus_rule": "touch counted when >= 2 of {binance, coinbase, bitstamp} touch",
              "sources": {
                  "binance": "https://data.binance.vision/data/spot/ (cached bulk files)",
                  "coinbase": "https://api.exchange.coinbase.com/products/<P>/candles?granularity=60",
                  "bitstamp": "https://www.bitstamp.net/api/v2/ohlc/<pair>/?step=60",
                  "pyth": "https://pyth.dourolabs.app/v1/real_time/history (bearer token; skipped without PYTH_PRO_TOKEN)"},
              "rows": [], "minute_wicks": [], "excursions": []}
    # fetch every (venue, symbol) concurrently (I/O bound; each stream stays sequential and polite)
    from concurrent.futures import ThreadPoolExecutor
    jobs = []
    for asset, ids in common.ASSETS.items():
        jobs.append(("coinbase", ids["coinbase"], None))
        jobs.append(("bitstamp", ids["bitstamp"], None))
        if token:
            jobs.append(("pyth", ids["pyth"], token))
    with ThreadPoolExecutor(max_workers=len(jobs)) as ex:
        futs = [ex.submit(fetch, v, s, days, log, t) for (v, s, t) in jobs]
        for f in futs:
            f.result()
    for asset, ids in common.ASSETS.items():
        bn = binance.load_cache(ids["binance"])
        m_start = common.utc_minute(dt.datetime(days[0].year, days[0].month, days[0].day, tzinfo=common.UTC))
        series = {}
        # Binance from cache, sliced to the requested days (may be non-contiguous months)
        n_total = (common.utc_minute(dt.datetime(days[-1].year, days[-1].month, days[-1].day, tzinfo=common.UTC))
                   + 1440 - m_start)
        off = m_start - bn["m0"]
        sl = slice(off, off + n_total)
        series["binance"] = (bn["o"][sl].copy(), bn["h"][sl].copy(), bn["l"][sl].copy(), bn["c"][sl].copy())
        log("  %s: fetching coinbase/bitstamp%s for %d days" % (asset, "/pyth" if token else "", len(days)))
        series["coinbase"] = _dense(fetch("coinbase", ids["coinbase"], days, log), m_start, n_total)
        series["bitstamp"] = _dense(fetch("bitstamp", ids["bitstamp"], days, log), m_start, n_total)
        if token:
            series["pyth"] = _dense(fetch("pyth", ids["pyth"], days, log, token=token), m_start, n_total)
        # keep only minutes that belong to the requested days
        in_days = np.zeros(n_total, dtype=bool)
        for day in days:
            a = common.utc_minute(dt.datetime(day.year, day.month, day.day, tzinfo=common.UTC)) - m_start
            in_days[a: a + 1440] = True
        for v in series:
            for arr in series[v]:
                arr[~in_days] = np.nan
        # per-minute wick depth (open-to-low, high-to-open), all venues present
        allp = np.ones(n_total, dtype=bool)
        for v in series:
            allp &= np.isfinite(series[v][0]) & np.isfinite(series[v][2])
        for v in series:
            o, h, l, c = series[v]
            wd = (1 - l / o)[allp]
            wu = (h / o - 1)[allp]
            result["minute_wicks"].append({
                "asset": asset, "venue": v, "minutes": int(allp.sum()),
                "down_wick_pct_q50_q90_q99_q999": [float(100 * np.quantile(wd, q)) for q in (0.5, 0.9, 0.99, 0.999)],
                "up_wick_pct_q50_q90_q99_q999": [float(100 * np.quantile(wu, q)) for q in (0.5, 0.9, 0.99, 0.999)],
                "max_down_wick_pct": float(100 * wd.max()), "max_up_wick_pct": float(100 * wu.max())})
        aggs = {v: HourlyAgg(*series[v], m0=m_start) for v in series}
        for (hname, H) in HORIZONS:
            nh = aggs["binance"].nh
            k = np.arange(0, nh - H + 1)
            flags = {v: _window_flags(aggs[v], k, H) for v in series}
            # windows fully inside the requested days, all venues valid, <=5% missing minutes
            in_h = np.array([in_days[kk * 60: (kk + H) * 60].all() for kk in k])
            valid = in_h.copy()
            for v in series:
                valid &= flags[v][4] & (flags[v][5] <= 0.05 * 60 * H)
            n = int(valid.sum())
            trio = ["binance", "coinbase", "bitstamp"]
            for di, dname in ((0, "down"), (1, "up")):
                cons = sum(flags[v][di].astype(int) for v in trio) >= 2
                for zi, z in enumerate(Z_SHOW):
                    row = {"asset": asset, "horizon": hname, "direction": dname, "z_pct": round(100 * z, 2),
                           "n_windows": n}
                    for v in series:
                        row["p_" + v] = float(flags[v][di][valid, zi].mean())
                    row["p_consensus2of3"] = float(cons[valid, zi].mean())
                    b = flags["binance"][di][valid, zi]
                    row["binance_touches"] = int(b.sum())
                    row["binance_unconfirmed_share"] = (float((b & ~cons[valid, zi]).sum() / b.sum())
                                                        if b.sum() else None)
                    row["ratio_binance_over_consensus"] = (row["p_binance"] / row["p_consensus2of3"]
                                                           if row["p_consensus2of3"] > 0 else None)
                    if "pyth" in series:
                        row["ratio_binance_over_pyth"] = (row["p_binance"] / row["p_pyth"]
                                                          if row["p_pyth"] > 0 else None)
                    result["rows"].append(row)
            for v in series:
                mae, mfe = flags[v][2][valid], flags[v][3][valid]
                result["excursions"].append({
                    "asset": asset, "horizon": hname, "venue": v, "n_windows": n,
                    "mae_pct_q50_q90_q99": [float(100 * np.quantile(mae, q)) for q in (0.5, 0.9, 0.99)],
                    "mfe_pct_q50_q90_q99": [float(100 * np.quantile(mfe, q)) for q in (0.5, 0.9, 0.99)],
                    "mean_mae_minus_binance_bp": float(1e4 * np.mean(mae - flags["binance"][2][valid])),
                    "mean_mfe_minus_binance_bp": float(1e4 * np.mean(mfe - flags["binance"][3][valid])),
                })
        log("  %s cross-venue comparison done" % asset)
    return _round(result)


def _round(o):
    if isinstance(o, dict):
        return {k: _round(v) for k, v in o.items()}
    if isinstance(o, list):
        return [_round(v) for v in o]
    if isinstance(o, float):
        return common.clean_float(o)
    return o
