"""Shared constants, paths and a polite HTTP helper (stdlib only)."""

import datetime as _dt
import json
import os
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # research/calibration
DATA = os.path.join(ROOT, "data")                 # gitignored raw data
OUT = os.path.join(ROOT, "out")                   # published outputs

MIN_PER_HOUR = 60
MIN_PER_DAY = 1440
MIN_PER_YEAR = 525960.0                           # 365.25 days (annualisation only)

UTC = _dt.timezone.utc
USER_AGENT = "airbag-calibration/0.1 (research script; python-urllib)"

ASSETS = {
    # asset: Binance spot symbol, Coinbase product, Bitstamp pair, Pyth symbol
    "BTC": {"binance": "BTCUSDT", "coinbase": "BTC-USD", "bitstamp": "btcusd", "pyth": "Crypto.BTC/USD"},
    "SOL": {"binance": "SOLUSDT", "coinbase": "SOL-USD", "bitstamp": "solusd", "pyth": "Crypto.SOL/USD"},
    "ETH": {"binance": "ETHUSDT", "coinbase": "ETH-USD", "bitstamp": "ethusd", "pyth": "Crypto.ETH/USD"},
}

# Barrier distances (fractions) required by the task.
Z_GRID = [0.005, 0.01, 0.02, 0.03, 0.05, 0.065, 0.08, 0.10, 0.115, 0.15, 0.20, 0.25]


def ensure_dir(path):
    os.makedirs(path, exist_ok=True)
    return path


def utc_minute(dt):
    """datetime (aware or naive-UTC) -> integer minutes since the Unix epoch."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return int(dt.timestamp()) // 60


def minute_to_dt(m):
    return _dt.datetime.fromtimestamp(int(m) * 60, tz=UTC)


def minute_to_iso(m):
    return minute_to_dt(m).strftime("%Y-%m-%dT%H:%MZ")


def http_get(url, headers=None, timeout=60, retries=5, backoff=2.0, allow_status=()):
    """GET with retries and exponential backoff.

    Returns (status, body_bytes).  Statuses listed in ``allow_status`` are
    returned instead of raised (used by the access probe to record 401/404).
    """
    hdrs = {"User-Agent": USER_AGENT}
    if headers:
        hdrs.update(headers)
    last_err = None
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=hdrs)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            if e.code in allow_status:
                try:
                    body = e.read()
                except Exception:  # pragma: no cover - network edge case
                    body = b""
                return e.code, body
            last_err = e
            if e.code in (400, 401, 403, 404):
                raise
        except Exception as e:  # timeouts, resets
            last_err = e
        time.sleep(backoff * (2 ** attempt))
    raise last_err


def write_json(path, obj):
    ensure_dir(os.path.dirname(path))
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1, sort_keys=False, allow_nan=False, default=_json_default)
    os.replace(tmp, path)


def _json_default(o):
    import numpy as np
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return clean_float(float(o))
    if isinstance(o, np.ndarray):
        return [clean_float(float(x)) if np.issubdtype(o.dtype, np.floating) else x for x in o.tolist()]
    raise TypeError("not JSON serialisable: %r" % (type(o),))


def clean_float(x, nd=6):
    """Round for publication; NaN/inf -> None (JSON null)."""
    if x is None:
        return None
    x = float(x)
    if x != x or x in (float("inf"), float("-inf")):
        return None
    if x == 0.0:
        return 0.0
    return float("%.*g" % (nd, x))
