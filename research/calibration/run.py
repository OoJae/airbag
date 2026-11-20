#!/usr/bin/env python3
"""Airbag calibration: one reproducible entry point.

    python3 -I run.py                 # everything (downloads are cached in data/)
    python3 -I run.py --steps calibrate,report   # recompute from cached data
    python3 -I run.py --selftest      # unit + synthetic-GBM pipeline tests

Steps (comma-separated, in this order):
  download   Binance spot 1m klines (monthly + daily zips, SHA-256 verified)
  cache      parse zips -> dense minute arrays in data/cache/*.npz
  probe      record whether Pyth serves free 1m OHLC history (HTTP status log)
  venues     Coinbase + Bitstamp 1m candles for the cross-venue wick check
             (and Pyth Pro history if PYTH_PRO_TOKEN is set in the environment)
  calibrate  touch / close-beyond tables, EWMA half-lives, smile, backtest
  report     out/summary.md from the JSON outputs

Requires only the Python 3.9 standard library and numpy (no pandas/scipy).
``-I`` (isolated mode) keeps the downloaded data directory off sys.path; the
lines below add back only this script's own package and the user's
site-packages (where numpy lives on this machine).
"""

import argparse
import os
import site
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
try:
    import numpy  # noqa: F401
except ImportError:  # isolated mode hides user site-packages
    _usp = site.getusersitepackages()
    if os.path.isdir(_usp) and _usp not in sys.path:
        sys.path.append(_usp)
    import numpy  # noqa: F401

from airbag_calib import common  # noqa: E402

ALL_STEPS = ["download", "cache", "probe", "venues", "calibrate", "report"]


def log(msg):
    print("[%s] %s" % (time.strftime("%H:%M:%S"), msg), flush=True)


def step_download(args):
    from airbag_calib import binance
    manifest = {}
    for asset, ids in common.ASSETS.items():
        sym = ids["binance"]
        log("download %s" % sym)
        manifest[sym] = binance.download(sym, start_ym=(2024, 8), log=log)
    common.write_json(os.path.join(common.DATA, "cache", "binance_manifest.json"), manifest)


def step_cache(args):
    import json
    from airbag_calib import binance
    man_path = os.path.join(common.DATA, "cache", "binance_manifest.json")
    manifest = json.load(open(man_path))
    quality = {}
    for sym, files in manifest.items():
        log("cache %s (%d files)" % (sym, len(files)))
        q = binance.build_cache(sym, files, binance.grid_start(), log=log)
        d = binance.load_cache(sym)
        q["gaps_ge_30min"] = binance.gap_report(d["c"], d["m0"])
        q["first_minute"] = common.minute_to_iso(d["m0"])
        q["last_minute"] = common.minute_to_iso(d["m0"] + len(d["c"]) - 1)
        q["files"] = [{"name": n, "sha256": s} for n, s in files]
        quality[sym] = q
    common.write_json(os.path.join(common.OUT, "data_quality.json"), quality)


def step_probe(args):
    from airbag_calib import pyth_probe
    res = pyth_probe.probe(log=log)
    common.write_json(os.path.join(common.OUT, "pyth_access.json"), res)


def step_venues(args):
    from airbag_calib import venues
    res = venues.run(months=args.venue_months, log=log)
    common.write_json(os.path.join(common.OUT, "venue_wicks.json"), res)


def step_calibrate(args):
    from airbag_calib import cells
    cells.run(n_boot=args.n_boot, seed=args.seed, log=log)


def step_report(args):
    from airbag_calib import report
    report.write_summary(log=log)
    report.write_key_tables(log=log)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--steps", default=",".join(ALL_STEPS))
    ap.add_argument("--n-boot", type=int, default=2000)
    ap.add_argument("--seed", type=int, default=20261119)
    ap.add_argument("--venue-months", default="2025-10,2026-10",
                    help="months (YYYY-MM) for the cross-venue wick comparison")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        import unittest
        suite = unittest.defaultTestLoader.discover(os.path.join(HERE, "tests"), top_level_dir=HERE)
        res = unittest.TextTestRunner(verbosity=2).run(suite)
        sys.exit(0 if res.wasSuccessful() else 1)
    steps = [s.strip() for s in args.steps.split(",") if s.strip()]
    for s in steps:
        if s not in ALL_STEPS:
            ap.error("unknown step %r" % s)
    common.ensure_dir(common.OUT)
    t0 = time.time()
    for s in ALL_STEPS:
        if s in steps:
            log("=== step %s" % s)
            globals()["step_" + s](args)
    log("done in %.1f s" % (time.time() - t0))


if __name__ == "__main__":
    main()
