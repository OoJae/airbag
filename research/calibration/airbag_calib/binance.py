"""Binance spot 1-minute klines from data.binance.vision (public bulk archive).

Source layout (checked 2026-11-19 with curl; see REPORT.md):
  https://data.binance.vision/data/spot/monthly/klines/<SYM>/1m/<SYM>-1m-<YYYY>-<MM>.zip
  https://data.binance.vision/data/spot/daily/klines/<SYM>/1m/<SYM>-1m-<YYYY>-<MM>-<DD>.zip
each with a sibling ``.CHECKSUM`` file holding the SHA-256 of the zip.

CSV columns: open_time, open, high, low, close, volume, close_time, ...
Spot timestamps are milliseconds before 2025-01-01 and microseconds from
2025-01-01 onward; both are handled.

Zips are read in memory with ``zipfile`` (never extracted to disk).
"""

import datetime as dt
import hashlib
import io
import os
import zipfile

import numpy as np

from .common import DATA, UTC, ensure_dir, http_get, utc_minute

BASE = "https://data.binance.vision/data/spot"
RAW_DIR = os.path.join(DATA, "binance", "spot_1m")
CACHE_DIR = os.path.join(DATA, "cache")


def _month_iter(start_ym, end_ym):
    y, m = start_ym
    while (y, m) <= end_ym:
        yield y, m
        m += 1
        if m == 13:
            y, m = y + 1, 1


def _download_verified(url, dest, log):
    """Download ``url`` to ``dest`` if missing; verify against its .CHECKSUM.

    Returns the hex sha256, or None if the file does not exist upstream (404).
    """
    ck_path = dest + ".CHECKSUM"
    if os.path.exists(dest) and os.path.exists(ck_path):
        expected = open(ck_path).read().split()[0]
        got = hashlib.sha256(open(dest, "rb").read()).hexdigest()
        if got == expected:
            return got
    status, body = http_get(url + ".CHECKSUM", allow_status=(404,))
    if status == 404:
        return None
    expected = body.decode().split()[0]
    status, blob = http_get(url, timeout=120)
    got = hashlib.sha256(blob).hexdigest()
    if got != expected:
        raise RuntimeError("checksum mismatch for %s: %s != %s" % (url, got, expected))
    ensure_dir(os.path.dirname(dest))
    with open(dest + ".part", "wb") as f:
        f.write(blob)
    os.replace(dest + ".part", dest)
    with open(ck_path, "w") as f:
        f.write(expected + "\n")
    log("  downloaded %s (%.1f MB)" % (os.path.basename(dest), len(blob) / 1e6))
    return got


def download(symbol, start_ym=(2024, 8), today=None, log=print):
    """Fetch monthly zips from ``start_ym`` through the last published month,
    then daily zips for the remaining days up to yesterday (UTC).

    Returns a list of (relative_path, sha256) actually present locally.
    """
    today = today or dt.datetime.now(tz=UTC).date()
    sym_dir = os.path.join(RAW_DIR, symbol)
    got = []
    # Monthly archives: try every month up to the previous calendar month.
    prev_month = (today.replace(day=1) - dt.timedelta(days=1))
    last_month_done = None
    for (y, m) in _month_iter(start_ym, (prev_month.year, prev_month.month)):
        name = "%s-1m-%04d-%02d.zip" % (symbol, y, m)
        url = "%s/monthly/klines/%s/1m/%s" % (BASE, symbol, name)
        sha = _download_verified(url, os.path.join(sym_dir, name), log)
        if sha is None:
            log("  monthly %s not published yet; using daily files" % name)
            break
        got.append((name, sha))
        last_month_done = (y, m)
    # Daily archives for everything after the last monthly file.
    if last_month_done is None:
        day = dt.date(start_ym[0], start_ym[1], 1)
    else:
        y, m = last_month_done
        day = dt.date(y + (m // 12), (m % 12) + 1, 1)
    while day < today:
        name = "%s-1m-%s.zip" % (symbol, day.isoformat())
        url = "%s/daily/klines/%s/1m/%s" % (BASE, symbol, name)
        sha = _download_verified(url, os.path.join(sym_dir, name), log)
        if sha is not None:
            got.append((name, sha))
        day += dt.timedelta(days=1)
    return got


def _parse_zip(path):
    with zipfile.ZipFile(path) as zf:
        names = [n for n in zf.namelist() if n.lower().endswith(".csv")]
        if len(names) != 1:
            raise RuntimeError("unexpected zip content in %s: %r" % (path, zf.namelist()))
        raw = zf.read(names[0]).decode("ascii", errors="strict")
    lines = [ln for ln in raw.splitlines() if ln and ln[0].isdigit()]   # drops any header
    if not lines:
        return np.zeros((0, 5))
    arr = np.loadtxt(io.StringIO("\n".join(lines)), delimiter=",", usecols=(0, 1, 2, 3, 4),
                     dtype=np.float64, ndmin=2)
    return arr


def build_cache(symbol, files, grid_start_minute, log=print):
    """Parse zips into dense minute arrays (NaN where Binance has no kline)."""
    sym_dir = os.path.join(RAW_DIR, symbol)
    chunks = []
    for name, _sha in files:
        a = _parse_zip(os.path.join(sym_dir, name))
        if len(a) == 0:
            continue
        t = a[:, 0]
        # ms (1.7e12) vs us (1.7e15): Binance switched spot files to microseconds in 2025.
        minute = np.where(t > 1e14, np.floor(t / 60_000_000.0), np.floor(t / 60_000.0)).astype(np.int64)
        chunks.append(np.column_stack([minute.astype(np.float64), a[:, 1:5]]))
    allk = np.concatenate(chunks, axis=0)
    order = np.argsort(allk[:, 0], kind="stable")
    allk = allk[order]
    minute = allk[:, 0].astype(np.int64)
    n_dup = int(np.sum(np.diff(minute) == 0))
    m0 = int(grid_start_minute)
    keep = minute >= m0
    minute, allk = minute[keep], allk[keep]
    n = int(minute[-1] - m0 + 1)
    o = np.full(n, np.nan)
    h = np.full(n, np.nan)
    lo = np.full(n, np.nan)
    c = np.full(n, np.nan)
    idx = minute - m0
    o[idx], h[idx], lo[idx], c[idx] = allk[:, 1], allk[:, 2], allk[:, 3], allk[:, 4]
    bad = (lo > np.minimum(o, c) + 1e-12) | (h < np.maximum(o, c) - 1e-12) | (lo <= 0)
    n_bad = int(np.nansum(bad))
    ensure_dir(CACHE_DIR)
    np.savez_compressed(os.path.join(CACHE_DIR, "%s_1m.npz" % symbol), o=o, h=h, l=lo, c=c,
                        m0=np.int64(m0))
    log("  %s: %d minutes, %d missing, %d duplicate rows, %d inconsistent bars"
        % (symbol, n, int(np.isnan(c).sum()), n_dup, n_bad))
    return {"minutes": n, "missing": int(np.isnan(c).sum()), "duplicates": n_dup,
            "inconsistent_bars": n_bad}


def load_cache(symbol):
    z = np.load(os.path.join(CACHE_DIR, "%s_1m.npz" % symbol))
    return {"o": z["o"], "h": z["h"], "l": z["l"], "c": z["c"], "m0": int(z["m0"])}


def gap_report(c, m0, min_gap=30):
    """List gaps (consecutive missing minutes) of at least ``min_gap`` minutes."""
    miss = np.isnan(c).astype(np.int8)
    d = np.diff(np.concatenate([[0], miss, [0]]))
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1)
    out = []
    for s, e in zip(starts, ends):
        if e - s >= min_gap:
            out.append({"start_minute": int(m0 + s), "minutes": int(e - s)})
    return out


def grid_start():
    return utc_minute(dt.datetime(2024, 8, 1, tzinfo=UTC))
