"""Tests of the format-v2 pricing-table generator (to_tables.py) and its golden vectors:
determinism, shape, bounds, validate_tables (v2), the class rule, the integer lookup, the
coverage thresholds, provenance and the golden vectors (without node: the D* bits are checked
against the float model).

    python3 -I -m unittest discover -s research/calibration/tests -p 'test_to_tables.py'
"""

import datetime as dt
import hashlib
import json
import math
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
CALIB = os.path.dirname(HERE)
REPO = os.path.normpath(os.path.join(CALIB, "..", ".."))
if CALIB not in sys.path:
    sys.path.insert(0, CALIB)

import tablespec as T  # noqa: E402
import to_tables as G  # noqa: E402
import c8 as C  # noqa: E402
import golden_v2 as GV  # noqa: E402
from c8 import read_json  # noqa: E402

_OUT = None


def built():
    global _OUT
    if _OUT is None:
        _OUT = G.build_all()
    return _OUT


def ts(iso):
    return int(dt.datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())


class Determinism(unittest.TestCase):
    def test_two_builds_are_byte_identical(self):
        a, b = G.build_all(), G.build_all()
        self.assertEqual(G.dump(a), G.dump(b))
        self.assertEqual(G.markdown(a), G.markdown(b))

    def test_committed_outputs_are_current(self):
        out = built()
        with open(os.path.join(G.OUT_DIR, G.JSON_OUT)) as f:
            self.assertEqual(f.read(), G.dump(out), "%s is stale: run research/calibration/to_tables.py" % G.JSON_OUT)
        with open(os.path.join(G.OUT_DIR, G.MD_OUT)) as f:
            self.assertEqual(f.read(), G.markdown(out))

    def test_no_clock_and_no_absolute_paths(self):
        text = G.dump(built()) + G.markdown(built())
        self.assertNotIn("/Users/", text)
        self.assertNotIn("generated_utc", text)


class ShapeAndBounds(unittest.TestCase):
    def test_validate_tables_accepts(self):
        self.assertEqual(G.validate_params(built()["params"]), [])

    def test_layout_and_scalars(self):
        p = built()["params"]
        self.assertEqual(p["ewmaHalfLifeS"], 168 * 3_600)
        self.assertEqual(p["horizonBoundsS"], [86_400, 216_000, 691_200, 34_560_000])
        self.assertEqual(p["kBoundsE4"], [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535])
        self.assertEqual((p["marginBps"], p["gasUsdc"], p["maxDzE4"], p["bucketMarginBps"], p["kMarginLpBps"]), (3_000, 100_000, 1_000, 1_000, 25))
        self.assertEqual((p["kNodesE4"], p["hNodesS"]), (T.K_NODES_E4, T.H_NODES_S))
        for name in ("pathMultE4", "smileE4", "anchorSmileE4"):
            g = p[name]
            self.assertEqual((len(g), len(g[0]), len(g[0][0]), len(g[0][0][0]), len(g[0][0][0][0])), (4, 2, 2, 4, 8))
        for v in (v for a in p["smileE4"][:3] for c in a for d in c for h in d for v in h):
            self.assertIn(v, T.S_GRID_E4)
        self.assertEqual(len(G.borsh_tables(p)), 3_264)
        self.assertEqual(G.TABLES_PARAMS_LEN, 3_264)
        self.assertEqual(built()["provenance"]["params_borsh_sha256"], hashlib.sha256(G.borsh_tables(p)).hexdigest())

    def test_borsh_field_order(self):
        p = built()["params"]
        b = G.borsh_tables(p)
        self.assertEqual(int.from_bytes(b[0:8], "little"), p["ewmaHalfLifeS"])
        self.assertEqual(int.from_bytes(b[8:16], "little"), p["horizonBoundsS"][0])
        self.assertEqual(int.from_bytes(b[40:42], "little"), p["kBoundsE4"][0])
        self.assertEqual(int.from_bytes(b[56:58], "little"), p["pathMultE4"][0][0][0][0][0])
        # [asset][class][dir][h][k] row-major: [0][0][0][0][1] is the next u16, [1][0][0][0][0] 128 later
        self.assertEqual(int.from_bytes(b[58:60], "little"), p["pathMultE4"][0][0][0][0][1])
        self.assertEqual(int.from_bytes(b[56 + 2 * 128: 58 + 2 * 128], "little"), p["pathMultE4"][1][0][0][0][0])
        self.assertEqual(int.from_bytes(b[56 + 1024: 58 + 1024], "little"), p["smileE4"][0][0][0][0][0])
        self.assertEqual(int.from_bytes(b[2_206:2_208], "little"), p["kMarginLpBps"])
        self.assertEqual(int.from_bytes(b[2_204:2_206], "little"), p["bucketMarginBps"])
        # V2.12: the anchor fields appended
        self.assertEqual(int.from_bytes(b[2_208:2_210], "little"), p["kNodesE4"][0])
        self.assertEqual(int.from_bytes(b[2_224:2_228], "little"), p["hNodesS"][0])
        self.assertEqual(int.from_bytes(b[2_240:2_242], "little"), p["anchorSmileE4"][0][0][0][0][0])
        self.assertEqual(int.from_bytes(b[-2:], "little"), p["anchorSmileE4"][3][1][1][3][7])

    def test_unused_asset_slot_is_the_elementwise_maximum(self):
        p = built()["params"]
        for name in ("pathMultE4", "smileE4"):
            for c in range(2):
                for d in range(2):
                    for h in range(4):
                        for k in range(8):
                            self.assertEqual(p[name][3][c][d][h][k], max(p[name][i][c][d][h][k] for i in (0, 1, 2)))

    def test_events(self):
        ev = built()["params"]["events"]
        self.assertEqual(len(ev), T.MAX_EVENTS)
        used = [e for e in ev if e["ts"]]
        self.assertEqual([e["ts"] for e in used], sorted(e["ts"] for e in used))
        for e in used:
            self.assertEqual(e["assetMask"], 0b111)
            self.assertTrue(0 < e["addonBps"] < 1_000)

    def test_validate_tables_refuses_what_the_program_must_refuse(self):
        p = built()["params"]

        def bad(f):
            q = json.loads(json.dumps(p))
            f(q)
            return G.validate_params(q)

        self.assertTrue(bad(lambda q: q["pathMultE4"][1][0][0][0].__setitem__(0, 9_999)))
        self.assertTrue(bad(lambda q: q["smileE4"][0][1][1][2].__setitem__(3, 0)))
        self.assertTrue(bad(lambda q: q["kBoundsE4"].__setitem__(3, q["kBoundsE4"][2])))
        self.assertTrue(bad(lambda q: q["kBoundsE4"].__setitem__(0, 0)))
        self.assertTrue(bad(lambda q: q["horizonBoundsS"].__setitem__(2, q["horizonBoundsS"][1])))
        self.assertTrue(bad(lambda q: q.__setitem__("bucketMarginBps", 5_001)))
        self.assertTrue(bad(lambda q: q.__setitem__("kMarginLpBps", T.MIN_K_MARGIN_LP_BPS - 1)))
        self.assertTrue(bad(lambda q: q.__setitem__("kMarginLpBps", T.MAX_K_MARGIN_LP_BPS + 1)))
        self.assertTrue(bad(lambda q: q.__setitem__("events", q["events"][:7])))
        # V2.12-V2.16
        self.assertTrue(bad(lambda q: q["kBoundsE4"].__setitem__(7, 65_534)))                     # the sentinel
        self.assertTrue(bad(lambda q: q["anchorSmileE4"][0][0][0][0].__setitem__(0, 0)))
        self.assertTrue(bad(lambda q: q["kNodesE4"].__setitem__(1, 5_000)))                      # node 1 outside bucket 1
        self.assertTrue(bad(lambda q: q["hNodesS"].__setitem__(2, 216_000)))                     # node 2 outside horizon bucket 2
        m0 = p["pathMultE4"][1][0][0][1][3]
        self.assertTrue(any("m step" in e for e in bad(lambda q: q["pathMultE4"][1][0][0][1].__setitem__(4, int(m0 * 1.5) + 2))))
        a0 = p["anchorSmileE4"][1][0][0][1][3]
        self.assertTrue(any("anchorSmileE4" in e for e in bad(lambda q: q["anchorSmileE4"][1][0][0][1].__setitem__(4, int(a0 * 1.3) + 1))))
        # smoothness: a k neighbour 30 % apart, a horizon neighbour 2.1x apart
        s0 = p["smileE4"][1][0][0][1][3]
        self.assertTrue(bad(lambda q: q["smileE4"][1][0][0][1].__setitem__(4, int(s0 * 1.3) + 1)))
        self.assertTrue(any("horizons" in e for e in bad(lambda q: q["smileE4"][1][0][0][2].__setitem__(3, int(s0 * 2.1) + 1))))
        # exactly at the bound is accepted (integer rule: 10,000 x max <= R x min)
        q = json.loads(json.dumps(p))
        edge = [10_000, 12_500, 15_625, 19_531, 24_413, 30_516, 38_145, 47_681]   # every step <= 1.25 exactly
        for h in range(4):
            q["smileE4"][2][0][1][h] = list(edge)
        self.assertEqual([e for e in G.validate_params(q) if "[2][0][1]" in e], [])
        q["smileE4"][2][0][1][0][7] = 47_682                                        # one unit over
        self.assertTrue([e for e in G.validate_params(q) if "[2][0][1][0]" in e])

    def test_smoothness_is_enforced_by_construction(self):
        moved = [c for c in built()["cells"] if "smoothed_from_s_e4" in c]
        for c in moved:
            self.assertGreater(c["s_e4"], c["smoothed_from_s_e4"])
        self.assertLessEqual(len(moved), 8)


class ClassRule(unittest.TestCase):
    def test_the_window_rule(self):
        monday = ts("2029-01-01T00:00:00Z")
        self.assertEqual(T.rung_class(monday, monday - 691_200), T.CLASS_TO_MONDAY)
        self.assertEqual(T.rung_class(monday, monday - 691_201), T.CLASS_OTHER)
        self.assertEqual(T.rung_class(monday, ts("2028-11-22T00:00:00Z")), T.CLASS_OTHER)

    def test_monday_midnight_utc_and_nothing_else(self):
        for iso in ("1970-01-05T00:00:00Z", "2026-11-30T00:00:00Z", "2026-12-28T00:00:00Z", "2027-01-04T00:00:00Z", "2030-06-03T00:00:00Z"):
            self.assertEqual(T.rung_class(ts(iso)), T.CLASS_TO_MONDAY, iso)
        for iso in ("2026-11-30T00:00:01Z", "2026-11-29T23:59:59Z", "2027-01-01T00:00:00Z", "2026-12-08T00:00:00Z", "2026-11-30T12:00:00Z"):
            self.assertEqual(T.rung_class(ts(iso)), T.CLASS_OTHER, iso)
        self.assertEqual((T.WEEK_S, T.MONDAY_OFFSET_S), (604_800, 345_600))


class Lookup(unittest.TestCase):
    def test_horizon_bucket_range_matches_the_program(self):
        # programs/airbag_rungs/src/logic.rs `table_and_event_lookups`
        self.assertEqual(C.bucket_range_int(5, [10, 20, 30], 0), (0, 0))
        self.assertEqual(C.bucket_range_int(11, [10, 20, 30], 1_000), (0, 1))
        self.assertEqual(C.bucket_range_int(18, [10, 20, 30], 1_000), (1, 2))
        self.assertEqual(C.bucket_range_int(99, [10, 20, 30], 5_000), (2, 2))

    def test_k_buckets(self):
        b = T.K_BOUNDS_E4
        self.assertEqual(C.bucket_index_int(5_000, b), 0)
        self.assertEqual(C.bucket_index_int(5_001, b), 1)
        self.assertEqual(C.bucket_index_int(20_000, b), 6)
        self.assertEqual(C.bucket_index_int(20_001, b), 7)
        self.assertEqual(C.bucket_index_int(10 ** 9, b), 7)
        self.assertEqual([T.k_bucket_of_bin(i) for i in range(14)], [0, 0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7])

    def test_a_fresh_weekend_rung_is_priced_from_its_own_horizon_bucket(self):
        p = built()["params"]
        self.assertEqual(C.bucket_range_int(52 * 3_600, p["horizonBoundsS"], p["bucketMarginBps"]), (1, 1))


class Thresholds(unittest.TestCase):
    def test_no_validation_point_below_a_reliable_rate(self):
        v = built()["validation"]
        for name in ("launch", "sweep"):
            self.assertEqual(v[name]["below_reliable"], 0, name)
            self.assertGreaterEqual(v[name]["worst_margin_after_lambda"], 0.30 - 1e-9, name)
            self.assertLess(v[name]["median"], 1.25, name)
        self.assertEqual(set(v["by_product"]), {p["id"] + s for p in C.LAUNCH["products"] for s in ("",) + ((" endgame",) if p["window"] == "year-end" else ())})

    def test_reliable_bin_points_through_the_integer_lookup(self):
        """Independent of c8.Format.entry: each reliable k bin's mean point, priced with the spec's
        integer lookup (k_lo / k_hi ends, the table's class) and the float D*, is >= its rate."""
        p = built()["params"]
        fit = read_json(os.path.join(REPO, G.SOURCES["onchain_fit"]))
        panel = G.panel_from_fit(fit)
        rows = C.reference_rows(panel)
        checked = 0
        for (a, f, d, hb, tg, kb), r in rows.items():
            if a == "ALL":
                continue
            ref, how = C.ref_for(rows, a, f, d, hb, tg, kb)
            if how not in ("own", "pooled"):
                continue
            cls = T.CLASS_TO_MONDAY if f == "to_monday" else T.CLASS_OTHER
            v, x = r["v"], r["k"] * r["v"]
            delta = T.K_MARGIN_LP_BPS / 1e4
            lo, hi = int(max(x - delta, 0) * 1e4 / v), int((x + delta) * 1e4 / v)
            _, _, m_e4, s_e4 = G.table_entry(p, T.ASSET_INDEX[a], cls, T.DIRS.index(d), int(round(r["tau"] * 3_600)), lo, hi)
            dv = C.d_close(d, x, v * s_e4 / 1e4)
            if not (0.01 <= dv <= 0.35):
                continue
            checked += 1
            self.assertGreaterEqual(2 * dv * m_e4 / 1e4, ref["p"] * (1 - 1e-6), "%s %s %s hb%d tg%d kb%d" % (a, f, d, hb, tg, kb))
        self.assertGreater(checked, 300)

    def test_up_barriers_never_price_below_gbm(self):
        """REVIEW P3: m_up >= GBM touch / (2 D) over the cell's own sellable pairs, at its s."""
        fit = read_json(os.path.join(REPO, G.SOURCES["onchain_fit"]))
        panel = G.panel_from_fit(fit)
        n = 0
        for c in built()["cells"]:
            if c["source"] != "fit" or c["direction"] != "up":
                continue
            j = T.S_GRID_E4.index(c["s_e4"])
            gs = ds = 0.0
            for f in T.CLASS_FAMILIES[c["class"]][c["hb"]]:
                for (a, ff, d, hb, tg, kb, _), g in panel["stats"].items():
                    if (a, ff, d, hb) == (c["asset"], f, "up", c["hb"]) and T.k_bucket_of_bin(kb) == c["kb"]:
                        gs += g["g"][j]
                        ds += g["d"][j]
            if ds > 0:
                n += 1
                self.assertGreaterEqual(c["m_e4"] / 1e4 * (1 + 1e-6), gs / (2 * ds), c)
        self.assertGreater(n, 50)

    def test_fallbacks_are_only_the_to_monday_class_beyond_8_days(self):
        out = built()
        p = out["params"]
        self.assertEqual(len(out["fallbacks"]), 3 * 2 * 8)
        for f in out["fallbacks"]:
            self.assertEqual((f["class"], f["hb"]), ("to_monday", 3))
            ai, ci, di = T.ASSET_INDEX[f["asset"]], T.CLASSES.index(f["class"]), T.DIRS.index(f["direction"])
            nbs = [p["pathMultE4"][ai][ci][di][h][k] for h, k in ((2, f["kb"]), (3, f["kb"] - 1), (3, f["kb"] + 1)) if 0 <= k < 8]
            self.assertLessEqual(p["pathMultE4"][ai][ci][di][3][f["kb"]], math.ceil(max(nbs) * T.FALLBACK_BUFFER))
            self.assertGreaterEqual(p["pathMultE4"][ai][ci][di][3][f["kb"]], p["pathMultE4"][ai][ci][di][2][f["kb"]])


class Provenance(unittest.TestCase):
    def test_source_hashes(self):
        prov = built()["provenance"]
        self.assertEqual(prov["generator_version"], T.GENERATOR_VERSION)
        self.assertEqual(prov["format_version"], 2)
        for rel, h in prov["sources"].items():
            with open(os.path.join(REPO, rel), "rb") as f:
                self.assertEqual(hashlib.sha256(f.read()).hexdigest(), h, rel)
        self.assertEqual(set(prov["fit_inputs"]["caches"]), {"BTCUSDT_1m.npz", "SOLUSDT_1m.npz", "ETHUSDT_1m.npz"})

    def test_refit_reproduces_the_calibration(self):
        xc = built()["provenance"]["crosscheck_vs_k_tables"]
        self.assertLess(xc["p_touch"], 1e-5)
        self.assertLess(xc["m"], 1e-4)
        self.assertLess(xc["s"], 1e-4)

    def test_launch_grid_is_the_rung_factory_preset(self):
        with open(os.path.join(REPO, "keepers", "rung-factory", "src", "presets.ts")) as f:
            src = f.read()
        block = src[src.index("'recoverable-first': {"): src.index("balanced: {")]
        found = [("weekend-%s-down" % m.group(1).lower(), [float(x) for x in m.group(2).split(",")]) for m in re.finditer(r"weekend\('(\w+)', \[([^\]]*)\]", block)]
        found += [("hitboard-%s-%s" % (m.group(1).lower(), m.group(2)), [float(x) for x in m.group(3).split(",")]) for m in re.finditer(r"ladder\('(\w+)', '(\w+)', \[([^\]]*)\]", block)]
        self.assertEqual(sorted(found), sorted((p["id"], p["k"]) for p in C.LAUNCH["products"]))
        self.assertIn("marginBps: 3_000", block)

    def test_format_study_measured_this_format(self):
        import format_study as FS
        c8 = FS.FORMATS["C8"]
        self.assertTrue(c8["class"])
        self.assertEqual([int(round(b * 1e4)) for b in c8["bounds"][:-1]], T.K_BOUNDS_E4[:-1])
        self.assertAlmostEqual(C.MARGIN_LP, T.K_MARGIN_LP_BPS / 1e4)


class Golden(unittest.TestCase):
    def test_golden_vectors_match_the_spec_and_this_table(self):
        g = read_json(GV.OUT)
        p = built()["params"]
        self.assertEqual(g["tables_params_borsh_sha256"], built()["provenance"]["params_borsh_sha256"], "golden vectors are stale: run golden_v2.py")
        self.assertGreaterEqual(len(g["cases"]), 10)
        seen = set()
        for c in g["cases"]:
            i, e = c["inputs"], c["expected"]
            self.assertEqual(e["class"], T.rung_class(i["end_ts"], i["created_at"]), c["name"])
            self.assertEqual(e["tau_s"], i["end_ts"] - i["now"])
            ks, close, _ = GV.spec_k(int(i["price"]), int(i["barrier_e8"]), int(i["var_bits"]), e["tau_s"], p["kMarginLpBps"])
            self.assertGreater(close, GV.GUARD)
            self.assertEqual((ks["k"], ks["lo"], ks["hi"]), (e["k_e4"], e["k_lo_e4"], e["k_hi_e4"]), c["name"])
            hr, kr, m_e4, s_e4 = G.table_entry(p, i["asset"], e["class"], i["direction"], e["tau_s"], e["k_lo_e4"], e["k_hi_e4"])
            self.assertEqual((list(hr), list(kr), m_e4, s_e4), (e["horizon_range"], e["k_range"], e["m_e4"], e["s_e4"]), c["name"])
            # D* bits (the engine) against the float model on the same inputs
            s_fx, b_fx = GV.fx_from_e8(int(i["price"])), GV.fx_from_e8(int(i["barrier_e8"]))
            x = float(abs((s_fx / b_fx).ln()))
            v = int(e["sigma_eff_bits"]) / 2 ** 48 * math.sqrt(e["tau_s"] / 31_536_000)
            self.assertAlmostEqual(int(e["dstar_bits"]) / 2 ** 48, C.d_close(T.DIRS[i["direction"]], x, v), delta=1e-8)
            self.assertAlmostEqual(int(e["sigma_eff_bits"]) / 2 ** 48, math.sqrt(int(i["var_bits"]) / 2 ** 48) * e["s_e4"] / 1e4, delta=1e-9)
            # the anchor smile (V2.12) and its D*
            self.assertEqual(e["s_anchor_e4"], GV.anchor_s(p, i["asset"], e["class"], i["direction"], e["tau_s"], e["k_e4"]), c["name"])
            va = int(e["sigma_anchor_bits"]) / 2 ** 48 * math.sqrt(e["tau_s"] / 31_536_000)
            self.assertAlmostEqual(int(e["dstar_anchor_bits"]) / 2 ** 48, C.d_close(T.DIRS[i["direction"]], x, va), delta=1e-8)
            seen.add((e["class"], tuple(e["horizon_range"]), tuple(e["k_range"])))
        classes = {s[0] for s in seen}
        self.assertEqual(classes, {0, 1})
        self.assertTrue(any(s[1][0] != s[1][1] for s in seen), "a case across a horizon boundary")
        self.assertTrue(any(s[2][0] != s[2][1] for s in seen), "a case across a k boundary")
        self.assertTrue(any(s[2] == (7, 7) for s in seen), "a case in the last k bucket")
        self.assertTrue(any(c["expected"]["up_smile_refused"] for c in g["cases"]), "an up rung in the smile regime (V2.15)")
        self.assertTrue(any(c["inputs"]["end_ts"] % T.WEEK_S == T.MONDAY_OFFSET_S and c["expected"]["class"] == 0 for c in g["cases"]), "a Monday end with a > 8 d window (V2.16)")


if __name__ == "__main__":
    unittest.main()
