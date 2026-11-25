"""The format-v2 anchor grid and the m-step bound (docs/TABLES.md V2.12, V2.14), shared by the
generator (to_tables.py), the golden vectors (golden_v2.py) and the hardening study
(hardening_v2.py).

- `interp_s_e4`: the program's anchor smile, bilinear in (tau, k_e4) between the node points,
  integer arithmetic (round half up), flat beyond the end nodes.
- `fit_all_nodes`: per (asset, class, direction) row, the 32 node smiles fitted (least squares on
  log s) so that every fitted cell's sum D(sigma_hat s_anchor) equals its closes; then the smile
  smoothness rules on the anchor grid.
- `m_steps`: raise the smaller m of a neighbouring k pair above the bound (prices only go up).
"""

import math

import numpy as np
from scipy.optimize import least_squares

import tablespec as T
import c8 as C
from c8 import HOUR

K_NODES_E4 = T.K_NODES_E4
H_NODES_S = T.H_NODES_S
LOG_S = np.log(C.S_GRID)


def interp_s_e4(nodes, tau_s, k_e4, k_nodes=K_NODES_E4, h_nodes=H_NODES_S):
    """The proposed anchor smile (V2.12): bilinear in (tau, k) between the node points, flat beyond
    the first and last, integer arithmetic exactly as the program (round half up).
    nodes[h][b] are the row's smile_e4 values."""
    def axis(x, pts):
        if x <= pts[0]:
            return 0, 0, 1
        if x >= pts[-1]:
            return len(pts) - 1, 0, 1
        j = max(i for i in range(len(pts)) if pts[i] <= x)
        return j, x - pts[j], pts[j + 1] - pts[j]
    hj, hn, hd = axis(int(tau_s), h_nodes)
    kj, kn, kd = axis(int(k_e4), k_nodes)
    h1 = min(hj + 1, len(h_nodes) - 1)
    k1 = min(kj + 1, len(k_nodes) - 1)
    s00, s01, s10, s11 = nodes[hj][kj], nodes[hj][k1], nodes[h1][kj], nodes[h1][k1]
    num = s00 * (kd - kn) * (hd - hn) + s01 * kn * (hd - hn) + s10 * (kd - kn) * hn + s11 * kn * hn
    den = kd * hd
    return (num + den // 2) // den


def interp_s_f(nodes, tau_s, k, k_nodes=K_NODES_E4, h_nodes=H_NODES_S):
    """interp_s_e4 in floating point (for the fit's derivatives); k in k units, result in e4."""
    def axis(x, pts):
        if x <= pts[0]:
            return 0, 0.0
        if x >= pts[-1]:
            return len(pts) - 1, 0.0
        j = max(i for i in range(len(pts)) if pts[i] <= x)
        return j, (x - pts[j]) / (pts[j + 1] - pts[j])
    hj, wh = axis(float(tau_s), h_nodes)
    kj, wk = axis(k * 1e4, k_nodes)
    h1 = min(hj + 1, len(h_nodes) - 1)
    k1 = min(kj + 1, len(k_nodes) - 1)
    return (nodes[hj][kj] * (1 - wk) * (1 - wh) + nodes[hj][k1] * wk * (1 - wh)
            + nodes[h1][kj] * (1 - wk) * wh + nodes[h1][k1] * wk * wh)


def cell_members(panel, a, fams, d, hb, b):
    st, kg = panel["stats"], panel["kgrid"]
    out = []
    for f in fams:
        for (a2, f2, d2, h2, tg, kb, _), g in st.items():
            if a2 != a or f2 != f or d2 != d or h2 != hb or T.k_bucket_of_bin(kb) != b:
                continue
            r = kg.get((a, f, d, hb, tg, kb))
            if not r or r["n"] <= 0 or g["c"].max() <= 0:
                continue
            out.append({"k": r["sk"] / r["n"], "tau": r["st"] / r["n"] * HOUR, "d": g["d"], "c": g["c"], "n": g["n"]})
    return out


def at_s(arr, s):
    return float(np.interp(math.log(s), LOG_S, arr))


def cell_ratio(members, s_of):
    """sum D(sigma_hat s_i) / closes over a cell's sub-bins, each at its own anchor smile."""
    dd = cc = 0.0
    for m in members:
        s = s_of(m)
        dd += at_s(m["d"], s)
        cc += at_s(m["c"], s)
    return dd / cc if cc > 0 else None


def fit_nodes(fmt, panel, a, cls, d, step_rule=True):
    """Least squares on log node values so each fitted cell's interpolated anchor is unbiased
    (sum D = closes), regularised lightly toward the point s; fallback cells stay; then the
    smoothness rules 6-7 by raising the smaller node.  Returns nodes[h][b] (e4) and per-cell bias."""
    fams = T.CLASS_FAMILIES[cls]
    base = row_nodes(fmt, a, cls, d)
    fitted = [(h, b) for h in range(T.NH) for b in range(T.NK) if not fmt.table[(a, cls, d, h, b)].get("fallback")]
    members = {(h, b): cell_members(panel, a, fams[h], d, h, b) for (h, b) in fitted}
    fitted = [hb for hb in fitted if members[hb]]
    idx = {hb: i for i, hb in enumerate(fitted)}

    def nodes_from(x):
        n = [row[:] for row in base]
        for (h, b), i in idx.items():
            n[h][b] = math.exp(x[i]) * 1e4
        return n

    def resid(x):
        n = nodes_from(x)
        r = []
        for (h, b) in fitted:
            ms = members[(h, b)]
            rt = cell_ratio(ms, lambda m: max(0.3, min(3.0, interp_s_f(n, m["tau"], m["k"]) / 1e4)))
            r.append(math.log(rt) if rt else 0.0)
        for (h, b), i in idx.items():
            r.append(0.02 * (x[i] - math.log(base[h][b] / 1e4)))
        return np.array(r)

    x0 = np.array([math.log(base[h][b] / 1e4) for (h, b) in fitted])
    sol = least_squares(resid, x0, bounds=(math.log(0.3), math.log(3.0)), xtol=1e-10, ftol=1e-10, max_nfev=400)
    nodes = [[int(round(v)) for v in row] for row in nodes_from(sol.x)]
    if step_rule:
        nodes = smooth_nodes(nodes)
    bias = {}
    for (h, b) in fitted:
        rt = cell_ratio(members[(h, b)], lambda m: interp_s_e4(nodes, m["tau"], int(m["k"] * 1e4)) / 1e4)
        bias[(h, b)] = rt
    return nodes, bias, members


def smooth_nodes(nodes):
    """validate_tables rules 6-7 on the node grid: raise the smaller of a too-steep pair."""
    n = [row[:] for row in nodes]
    for _ in range(100):
        ch = False
        for h in range(T.NH):
            for b in range(T.NK):
                need = 0
                for (h2, b2, r) in ((h, b - 1, T.MAX_S_STEP_K_E4), (h, b + 1, T.MAX_S_STEP_K_E4), (h - 1, b, T.MAX_S_STEP_H_E4), (h + 1, b, T.MAX_S_STEP_H_E4)):
                    if 0 <= h2 < T.NH and 0 <= b2 < T.NK:
                        need = max(need, -(-n[h2][b2] * 10_000 // r))
                if n[h][b] < need:
                    n[h][b] = need
                    ch = True
        if not ch:
            return n
    raise RuntimeError("node smoothing did not converge")


def fit_all_nodes(fmt, panel):
    """The anchor grid (V2.12): per (asset, class, direction) row, node smiles fitted so the
    interpolated anchor is unbiased per cell; to-Monday's > 8 d row flat (unreachable, V2.16)."""
    nodes_all, bias_all = {}, {}
    for a in T.ASSETS:
        for cls in T.CLASSES:
            for d in T.DIRS:
                nodes, bias, _ = fit_nodes(fmt, panel, a, cls, d)
                if cls == "to_monday":
                    nodes[3] = nodes[2][:]
                nodes_all[(a, cls, d)] = nodes
                bias_all[(a, cls, d)] = bias
    return nodes_all, bias_all


def m_steps(table, max_step_e4):
    """Raise the smaller m of any neighbouring k pair above max_step (prices only go up)."""
    raised = {}
    for _ in range(100):
        ch = False
        for (a, cls, d, h, b), e in sorted(table.items()):
            need = 0
            for b2 in (b - 1, b + 1):
                o = table.get((a, cls, d, h, b2))
                if o is not None:
                    need = max(need, -(-o["m_e4"] * 10_000 // max_step_e4))
            if e["m_e4"] < need:
                raised.setdefault((a, cls, d, h, b), e["m_e4"])
                table[(a, cls, d, h, b)] = dict(e, m_e4=int(need))
                ch = True
        if not ch:
            return raised
    raise RuntimeError("m-step did not converge")


def max_m_step(table):
    worst = (0, None)
    for (a, cls, d, h, b), e in table.items():
        o = table.get((a, cls, d, h, b + 1))
        if o:
            r = max(e["m_e4"], o["m_e4"]) / min(e["m_e4"], o["m_e4"])
            if r > worst[0]:
                worst = (r, (a, cls, d, h, b))
    return worst


def row_nodes(fmt, a, cls, d):
    return [[fmt.table[(a, cls, d, h, b)]["s_e4"] for b in range(T.NK)] for h in range(T.NH)]
