"""Circular block bootstrap (Politis & Romano 1992) on a regular time grid.

Windows live on a calendar grid of G slots (one slot = one stride).  Excluded
windows stay in the grid with weight 0, so a block always spans the same
calendar length whatever the filter.  A replicate is ceil(G/b) blocks of b
consecutive slots with uniformly random (circular) starts.  Every statistic is
a ratio of slot sums, so a replicate's sums are gathered from precomputed
block sums: O(R * G/b) per quantity instead of O(R * G).

Block length b covers >= 30 calendar days (>= 2x the window for long
windows), so dependence from overlapping windows and from volatility
clustering inside a month is preserved inside blocks.  Clusters (event +
its controls) use b = 1 over clusters.
"""

import numpy as np


class BlockBootstrap(object):
    def __init__(self, n_slots, block_len, n_boot, rng):
        self.G = int(n_slots)
        self.b = int(max(1, min(block_len, self.G)))
        self.nb = int(np.ceil(self.G / float(self.b)))
        self.R = int(n_boot)
        self.starts = rng.integers(0, self.G, size=(self.R, self.nb))

    def sums(self, X, chunk=48):
        """Replicate sums of slot quantities.  X: (G,) or (G, q) -> (R,) or (R, q)."""
        X = np.asarray(X, dtype=np.float64)
        squeeze = X.ndim == 1
        X2 = X.reshape(self.G, -1)
        out = np.empty((self.R, X2.shape[1]))
        for c0 in range(0, X2.shape[1], chunk):
            Xc = X2[:, c0: c0 + chunk]
            if self.b > 1:
                Xe = np.concatenate([Xc, Xc[: self.b - 1]], axis=0)
            else:
                Xe = Xc
            cs = np.concatenate([np.zeros((1, Xc.shape[1])), np.cumsum(Xe, axis=0)], axis=0)
            bs = cs[self.b:] - cs[: -self.b]          # (G, qc): sum of block starting at i
            out[:, c0: c0 + Xc.shape[1]] = bs[self.starts].sum(axis=1)
        return out[:, 0] if squeeze else out


def pct(x, q):
    """Percentile that tolerates +inf/nan (nan dropped; inf kept)."""
    x = np.asarray(x, dtype=np.float64)
    x = x[~np.isnan(x)]
    if len(x) == 0:
        return float("nan")
    method = "lower" if q < 50 else "higher"
    return float(np.percentile(x, q, method=method))
