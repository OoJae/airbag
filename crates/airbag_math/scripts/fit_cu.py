#!/usr/bin/env python3
"""Fit the CU proxy weights (src/opcount.rs CU_WEIGHTS) on measured pm-AMM compute units.

Input: the JSON lines printed by
    cargo run --release --features opcount --example opcount -- calib
one per golden-vector instruction: the operation counts of the replica (same `fixed`
1.28.0 arithmetic) and the compute units the deployed program consumed for that
instruction in LiteSVM (spikes/pm-amm/golden.json `cu.pm_amm_ix`).

Model:  CU = intercept[instruction class] + sum_k w_k * count_k,  w_k >= 0  (NNLS).
The intercepts absorb what the replica does not model (Anchor deserialisation, account
checks, token CPIs, logs); the weights estimate the math. Soft-float add/mul/convert are
pooled into one feature because they always occur in fixed proportions (one LUT call).
`fx_sqrt` and `wide_div` never occur in the pm-AMM, so they cannot be fitted (README).

Usage:  python3 scripts/fit_cu.py calib.jsonl     (needs numpy + scipy)
"""
import json
import sys

import numpy as np
from scipy.optimize import nnls

FEATURES = ["fx_mul", "fx_div", "fx_add", "wide_mul", "sf"]


def main():
    rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
    classes = sorted({r["class"] for r in rows})
    X, y = [], []
    for r in rows:
        c = r["counts"]
        feats = [c["fx_mul"], c["fx_div"], c["fx_add"], c["wide_mul"], c["sf_add"] + c["sf_mul"] + c["sf_cvt"]]
        onehot = [1.0 if r["class"] == k else 0.0 for k in classes]
        X.append(onehot + feats)
        y.append(r["cu"])
    X = np.array(X, dtype=float)
    y = np.array(y, dtype=float)
    # Apple Accelerate BLAS raises spurious floating-point flags in matmul on some
    # numpy builds; silence them and re-check the residuals in pure Python below.
    with np.errstate(all="ignore"):
        coef, _ = nnls(X, y)
    pred = np.array([sum(a * b for a, b in zip(row, coef)) for row in X.tolist()])
    resid = y - pred
    ss_res = float((resid ** 2).sum())
    ss_tot = float(((y - y.mean()) ** 2).sum())
    print("rows: %d, classes: %s" % (len(rows), ", ".join(classes)))
    print("R^2 = %.4f, max |residual| = %.0f CU, median |residual| = %.0f CU" % (
        1 - ss_res / ss_tot, np.abs(resid).max(), np.median(np.abs(resid))))
    print("relative residual: max %.2f %%, median %.2f %%" % (
        100 * (np.abs(resid) / y).max(), 100 * np.median(np.abs(resid) / y)))
    for k, w in zip(classes, coef[: len(classes)]):
        print("  intercept %-20s %10.0f" % (k, w))
    w = dict(zip(FEATURES, coef[len(classes):]))
    for k in FEATURES:
        print("  weight    %-20s %10.1f CU/op" % (k, w[k]))
    # per-class residuals
    for k in classes:
        m = np.array([r["class"] == k for r in rows])
        print("  class %-20s n=%3d  max |res| %8.0f  (%.2f %%)" % (
            k, m.sum(), np.abs(resid[m]).max(), 100 * (np.abs(resid[m]) / y[m]).max()))
    print("\nCU_WEIGHTS (fx_mul, fx_div, fx_add, fx_sqrt*, wide_mul, wide_div*, sf_add, sf_mul, sf_cvt):")
    print("  [%d, %d, %d, -, %d, -, %d, %d, %d]" % (
        round(w["fx_mul"]), round(w["fx_div"]), round(w["fx_add"]), round(w["wide_mul"]),
        round(w["sf"]), round(w["sf"]), round(w["sf"])))


if __name__ == "__main__":
    main()
