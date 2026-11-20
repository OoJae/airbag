"""Tests: numerics, formulas, bootstrap plumbing, and an end-to-end synthetic check
that the estimator recovers m ~ GBM value and s ~ 1 on simulated GBM paths.

Run:  python3 -I run.py --selftest
"""

import datetime as dt
import math
import unittest

import numpy as np

from airbag_calib import boot as bootmod
from airbag_calib import cells, events, gbm, vol
from airbag_calib.windows import HourlyAgg, minute_windows


def phi_ref(x):
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


class TestNormalCdf(unittest.TestCase):
    def test_absolute_and_tail_accuracy(self):
        xs = np.arange(-38.0, 38.0, 0.0137)
        got = gbm.norm_cdf(xs)
        ref = np.array([phi_ref(x) for x in xs])
        self.assertLess(np.max(np.abs(got - ref)), 1e-14)
        tail = (xs < 0.0) & (xs > -37.0)
        rel = np.abs(got[tail] - ref[tail]) / ref[tail]
        self.assertLess(np.max(rel), 1e-12)

    def test_symmetry(self):
        xs = np.linspace(-8, 8, 1001)
        self.assertLess(np.max(np.abs(gbm.norm_cdf(xs) + gbm.norm_cdf(-xs) - 1.0)), 1e-15)


class TestGbmFormulas(unittest.TestCase):
    def test_reflection_identity_down(self):
        # P_touch = 2 D_B - Put(B)/B with S0 = 1, zero rates
        for z in (0.01, 0.05, 0.15):
            for v in (0.01, 0.05, 0.2):
                B = 1 - z
                D, T = gbm.down_probs(z, np.array([v]))
                d1 = (math.log(1 / B) + 0.5 * v * v) / v
                d2 = d1 - v
                put = B * phi_ref(-d2) - 1.0 * phi_ref(-d1)
                self.assertAlmostEqual(T[0], 2 * D[0] - put / B, places=12)

    def test_reflection_identity_up(self):
        for z in (0.01, 0.05, 0.15):
            for v in (0.01, 0.05, 0.2):
                H = 1 + z
                D, T = gbm.up_probs(z, np.array([v]))
                d1 = (math.log(1 / H) + 0.5 * v * v) / v
                d2 = d1 - v
                call = 1.0 * phi_ref(d1) - H * phi_ref(d2)
                self.assertAlmostEqual(T[0], 2 * D[0] + call / H, places=12)

    def test_touch_matches_brownian_bridge_monte_carlo(self):
        rng = np.random.default_rng(7)
        n_paths, n_steps, v = 200000, 40, 0.05
        dtv = v / math.sqrt(n_steps)
        for direction, z in (("down", 0.04), ("up", 0.04)):
            x = np.zeros(n_paths)
            hit = np.zeros(n_paths, dtype=bool)
            b = math.log(1 - z) if direction == "down" else math.log(1 + z)
            for _ in range(n_steps):
                xn = x + dtv * rng.standard_normal(n_paths) - 0.5 * dtv * dtv
                if direction == "down":
                    cross = xn <= b
                    p = np.exp(-2.0 * np.maximum(x - b, 0) * np.maximum(xn - b, 0) / (dtv * dtv))
                else:
                    cross = xn >= b
                    p = np.exp(-2.0 * np.maximum(b - x, 0) * np.maximum(b - xn, 0) / (dtv * dtv))
                hit |= cross | (rng.random(n_paths) < p)
                x = xn
            D, T = gbm.probs(direction, z, np.array([v]))
            close = np.mean(x <= b) if direction == "down" else np.mean(x >= b)
            se_t = math.sqrt(T[0] * (1 - T[0]) / n_paths)
            se_d = math.sqrt(D[0] * (1 - D[0]) / n_paths)
            self.assertLess(abs(hit.mean() - T[0]), 4 * se_t, direction)
            self.assertLess(abs(close - D[0]), 4 * se_d, direction)

    def test_solve_s_recovers_scale(self):
        v = np.full(500, 0.03)
        for d in ("down", "up", "pooled"):
            target = gbm.mean_d(d, 0.05, v, 1.3)
            s, st = gbm.solve_s(d, 0.05, v, target)
            self.assertEqual(st, "ok")
            self.assertAlmostEqual(s, 1.3, places=6)


class TestVolAndWindows(unittest.TestCase):
    def test_ewma_chunked_equals_loop(self):
        rng = np.random.default_rng(1)
        x = rng.random(3000)
        hl = 37.0
        got = vol.ewma(x, hl, 0.4)
        a = 1 - 2 ** (-1 / hl)
        v, ref = 0.4, []
        for xi in x:
            v = (1 - a) * v + a * xi
            ref.append(v)
        self.assertLess(np.max(np.abs(got - np.array(ref))), 1e-12)

    def test_hourly_windows_match_minute_windows(self):
        rng = np.random.default_rng(3)
        n = 60 * 24 * 10
        c = 100 * np.exp(np.cumsum(0.001 * rng.standard_normal(n)))
        o = np.concatenate([[100.0], c[:-1]])
        h = np.maximum(o, c) * (1 + 0.0005 * rng.random(n))
        l = np.minimum(o, c) * (1 - 0.0005 * rng.random(n))
        h[500:507] = np.nan
        l[500:507] = np.nan
        c[500:507] = np.nan
        o[500:507] = np.nan
        agg = HourlyAgg(o, h, l, c, 0)
        k = np.arange(0, 24 * 9, 3)
        for H in (1, 4, 24):
            w = agg.windows(k, H)
            mw = minute_windows(o, h, l, c, 0, k * 60, H * 60)
            ok = w["valid"] & mw["valid"]
            self.assertTrue(np.allclose(w["minL"][ok], mw["minL"][ok]))
            self.assertTrue(np.allclose(w["maxH"][ok], mw["maxH"][ok]))
            self.assertTrue(np.allclose(w["CT"][ok], mw["CT"][ok]))
            self.assertTrue(np.allclose(w["S0"][ok], mw["S0"][ok]))

    def test_event_times_utc(self):
        ev = {(k, d): iso for (k, d, iso, _m) in events.event_list()}
        self.assertEqual(ev[("CPI", "2024-11-13")], "2024-11-13T13:30Z")    # EST
        self.assertEqual(ev[("CPI", "2025-03-12")], "2025-03-12T12:30Z")    # EDT from 2025-03-09
        self.assertEqual(ev[("FOMC", "2025-01-29")], "2025-01-29T19:00Z")
        self.assertEqual(ev[("FOMC", "2026-10-28")], "2026-10-28T18:00Z")
        self.assertEqual(len(events.FOMC_STATEMENT_DATES), 17)
        self.assertEqual(len(events.CPI_RELEASE_DATES), 24)


class TestBootstrap(unittest.TestCase):
    def test_block_sums_match_explicit(self):
        rng = np.random.default_rng(5)
        G, b = 50, 7
        bb = bootmod.BlockBootstrap(G, b, 30, rng)
        X = rng.random((G, 3))
        got = bb.sums(X)
        for r in range(30):
            idx = np.concatenate([(s + np.arange(b)) % G for s in bb.starts[r]])
            self.assertTrue(np.allclose(got[r], X[idx].sum(axis=0)))

    def test_solve_curve_matches_point_solver(self):
        rng = np.random.default_rng(9)
        vv = 0.02 * np.exp(0.3 * rng.standard_normal(4000))
        edges = cells._bins(vv)
        idx = cells._bin_index(vv, edges)
        cnt = np.bincount(idx, minlength=cells.N_BINS).astype(float)
        vbar = np.bincount(idx, weights=vv, minlength=cells.N_BINS) / np.maximum(cnt, 1)
        vbar[cnt == 0] = np.median(vv)
        for d, z in (("down", 0.03), ("up", 0.02), ("pooled", 0.05)):
            target = gbm.mean_d(d, z, vv, 1.17)
            s_pt, st = cells._solve_point(d, z, vbar, cnt, cnt.sum(), target)
            self.assertEqual(st, "ok")
            self.assertLess(abs(s_pt / 1.17 - 1), 2e-3)
            with np.errstate(all="ignore"):
                curve = (cnt @ gbm.d_only(d, z, vbar[:, None] * cells.S_GRID[None, :])) / cnt.sum()
            s_c = cells._solve_curve(curve[None, :], np.array([target]))[0]
            self.assertLess(abs(s_c / s_pt - 1), 2e-3)


class TestSyntheticGbmPipeline(unittest.TestCase):
    """Constant-vol GBM sampled every 10 s -> 1m OHLC -> full estimator.

    Expect m close to the GBM value and s close to 1 wherever events are plentiful.
    """

    @classmethod
    def setUpClass(cls):
        rng = np.random.default_rng(20261119)
        sigma, days, sub = 0.6, 150, 6
        n = days * 1440
        dtv = sigma * math.sqrt(1.0 / (525960.0 * sub))
        steps = dtv * rng.standard_normal((n, sub)) - 0.5 * dtv * dtv
        x = np.cumsum(steps.ravel()).reshape(n, sub)
        start = np.concatenate([[0.0], x[:-1, -1]])
        path = np.concatenate([start[:, None], x], axis=1)
        p = 100 * np.exp(path)
        cls.o, cls.c = p[:, 0], p[:, -1]
        cls.h, cls.l = p.max(axis=1), p.min(axis=1)
        cls.sigma = sigma

    def _group(self, H, stride, hl_hours, wtype_mask=None):
        agg = HourlyAgg(self.o, self.h, self.l, self.c, 0)
        r5 = vol.five_minute_returns(self.c)
        v = vol.ewma_var_per_minute(r5, hl_hours, 14 * 288)
        k = np.arange(20 * 24, agg.nh - H + 1, stride)
        win = agg.windows(k, H)
        vv = np.sqrt(vol.sigma_at(v, k * 60) * H * 60)
        ind = cells._indicators(win["S0"], win["minL"], win["maxH"], win["CT"], win["minL_incl"], win["maxH"])
        w = win["valid"].astype(float)
        edges = cells._bins(vv)
        bidx = cells._bin_index(vv, edges)
        G = len(k)
        cnt = np.zeros((G, cells.N_BINS))
        cnt[np.arange(G), bidx] = w
        bb = bootmod.BlockBootstrap(G, max(1, 7 * 24 // stride), 300, np.random.default_rng(1))
        grp = cells.Group(w, ind * w[:, None], cnt, cnt * vv[:, None], bb, vv,
                          cells._gbm_means(vv, np.ones(G)), cells._coverage_hours(k, H) / H,
                          float(np.median(np.sqrt(vol.sigma_at(v, k * 60) * 525960))), float(np.median(vv)))
        return grp

    def test_recovers_m_and_s(self):
        grp = self._group(H=4, stride=1, hl_hours=24)
        checked = 0
        for d in ("down", "up"):
            for zi, z in enumerate(cells.Z):
                c = cells.cell(grp, d, zi)
                if c["close_events_eff"] < 40:
                    continue
                checked += 1
                # m within 15% of the GBM value (1-min discretisation shaves touches slightly)
                self.assertLess(abs(c["m"][0] / c["gbm_m"] - 1), 0.15, (d, z, c["m"], c["gbm_m"]))
                self.assertLess(abs(c["s"][0] - 1), 0.08, (d, z, c["s"]))
                self.assertLessEqual(c["m"][1], c["m"][0])
                self.assertGreaterEqual(c["m"][2], c["m"][0])
        self.assertGreaterEqual(checked, 6)


if __name__ == "__main__":
    unittest.main()
