"""The on-chain pricing-table spec (format v2, "C8"), shared by `onchain_fit.py` (the refit),
`to_tables.py` (the generator), `golden_v2.py` (the golden vectors) and `format_study.py`.
docs/TABLES.md "Format v2" is the normative description; FORMAT_STUDY.md is why.

Format v2 `TablesParams` (programs/airbag_rungs/src/state.rs, phase 2) is keyed
[asset][class][direction][horizon bucket][k bucket]:

  asset      0 SOL, 1 BTC, 2 ETH, 3 unused           (ConfigParams.assets order)
  class      0 other, 1 to-Monday (end_ts rem_euclid 604,800 == 345,600)
  direction  0 down, 1 up
  horizon    seconds to expiry, upper bounds `horizon_bounds_s`
  k          |ln(B/S)| / (sigma_hat sqrt(tau / year)) x 1e4, upper bounds `k_bounds_e4`

sigma_hat is the VolState EWMA at `ewma_half_life_s` (one half-life).  s and m are fitted
with the calibration's own estimators (s: sum D(sigma_hat s) = closes; m: touches /
(2 sum D)) at these keys.
"""

GENERATOR_VERSION = "2.2.0"
SPEC_ID = "launch-v2"
FORMAT_VERSION = 2

# ---------------------------------------------------------------- on-chain layout
ASSETS = ["BTC", "SOL", "ETH"]
ASSET_INDEX = {"SOL": 0, "BTC": 1, "ETH": 2}       # clients/ts constants.ts ASSET; default_config_params order
MAX_ASSETS = 4
CLASSES = ["other", "to_monday"]                    # class index 0 other, 1 to-Monday
CLASS_OTHER = 0
CLASS_TO_MONDAY = 1
WEEK_S = 604_800
MONDAY_OFFSET_S = 345_600                           # 1970-01-01 was a Thursday: Monday 00:00 = day 4
DIRS = ["down", "up"]                               # 0 down, 1 up
NCLASS = 2
NDIR = 2
NH = 4
NK = 8
MAX_EVENTS = 8
U16_MAX = 65_535
E4 = 10_000


CLASS_WINDOW_MAX_S = 691_200                        # V2.16: to-Monday only for a window (end_ts - created_at) <= 8 d


def rung_class(end_ts, created_at=None):
    """Format v2 class rule (docs/TABLES.md V2.16): to-Monday iff the rung expires Monday 00:00 UTC
    and its window end_ts - created_at is at most 8 d (created_at None: the window is not checked)."""
    monday = end_ts % WEEK_S == MONDAY_OFFSET_S    # Python % is rem_euclid for WEEK_S > 0
    short = created_at is None or end_ts - created_at <= CLASS_WINDOW_MAX_S
    return CLASS_TO_MONDAY if monday and short else CLASS_OTHER


# One EWMA half-life for the whole table (TablesParams.ewma_half_life_s; the sampler and every
# horizon share it).  168 h (docs/TABLES.md "Half-life"; FORMAT_STUDY.md F: a half-life per
# horizon moved the median by 0.00).
HALF_LIFE_H = 168
HOUR = 3_600
HORIZON_BOUNDS_H = [24, 60, 192, 9_600]             # 9,600 h = 400 d
HORIZON_BOUNDS_S = [h * HOUR for h in HORIZON_BOUNDS_H]
# Sub-groups inside each horizon bucket: m covers the dearest reliable (tau group x k bin).
TAU_GROUPS_H = [
    [(0, 4), (4, 12), (12, 24)],
    [(24, 36), (36, 48), (48, 52), (52, 60)],      # 48-52 h: a fresh weekend window; 52-60 h: weekly only
    [(60, 96), (96, 144), (144, 192)],
    [(192, 384), (384, 600), (600, 9_600)],
]
# k buckets (k x 1e4, upper bounds; the last is a sentinel: values above it fall in the last bucket).
K_BOUNDS_E4 = [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, U16_MAX]

BUCKET_MARGIN_BPS = 1_000                           # horizon axis: 10 % of each boundary (review P1-L4)
K_MARGIN_LP_BPS = 27                                # k axis: every bucket reachable by moving the print +-27 bps of log-price (V2.13, V2.19 S2)
MARGIN_BPS = 3_000                                  # lambda = 0.30 (kept for launch; the MC capital gate was sized on it)
GAS_USDC = 100_000                                  # g = $0.10
MAX_DZ_E4 = 1_000                                   # stale-pool band 0.10 z
SALES_BAND = (0.01, 0.35)                           # PolicyParams::DEFAULT min/max_dstar_bps
LAMBDA = MARGIN_BPS / 10_000.0

# validate_tables bounds added by format v2 (docs/TABLES.md "Format v2", validate_tables)
MIN_K_MARGIN_LP_BPS = 27                            # V2.19 S2: the buy window is 11 s (whole-second publish times in [now-8, now+2]): P(range > 27 bps) = 0.51 % at sigma 1.5
MAX_K_MARGIN_LP_BPS = 1_000
MAX_S_STEP_K_E4 = 12_500                            # neighbouring k buckets: max(s) <= 1.25 x min(s)
MAX_S_STEP_H_E4 = 20_000                            # neighbouring horizon buckets: max(s) <= 2.00 x min(s)
MAX_M_STEP_K_E4 = 15_000                            # V2.14: neighbouring k buckets: max(m) <= 1.5 x min(m)

# the anchor grid (V2.12): node points = the sellable-mass centres of each k and horizon bucket
K_NODES_E4 = [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670]
H_NODES_S = [30_600, 154_800, 388_800, 1_533_600]   # 8.5 h, 43 h, 108 h, 426 h

# ---------------------------------------------------------------- window families per class
# to_monday : every window that ends Monday 00:00 UTC (weekend and weekly cover), one per week per hour left.
# weekday   : windows with no weekend hour (Fri 20:00 -> Mon 00:00): the dearer short window of "other".
# all       : windows starting at any hour.
FAMILY_TAUS_H = {
    "to_monday": list(range(1, 169)),
    "weekday": [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 18, 21, 24, 30, 36, 42, 48, 54, 60, 72, 84, 96, 108],
    "all": [66, 72, 84, 96, 120, 144, 168, 192, 216, 264, 312, 384, 456, 552, 648, 744, 840, 912],
}


def family_stride_h(family, tau_h):
    if family == "to_monday":
        return None                                 # one window per week
    if tau_h <= 6:
        return 2
    if tau_h <= 24:
        return 3
    if tau_h <= 96:
        return 4
    return max(4, tau_h // 24)


# Families each class is fitted on, per horizon bucket.  A cell over several families covers each.
CLASS_FAMILIES = {
    "other": [["weekday"], ["weekday"], ["all", "weekday"], ["all"]],
    "to_monday": [["to_monday"], ["to_monday"], ["to_monday"], ["to_monday"]],   # no to-Monday window is > 168 h: hb3 is filled from hb2
}

# ---------------------------------------------------------------- estimator settings
X_GRID = [0.0025 * 1.15 ** i for i in range(51)]   # log-distance grid x = |ln(B/S)|
K_EDGES = [0.0, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.33, 2.75, 3.25, 4.0, 5.0, float("inf")]  # calibration k bins
K_STATS_BINS = (0, 12)                              # k bins kept in the statistics (k < 5; >= 5 never reaches 1 % at s <= 3)
K_REF_BINS = (1, 9)                                 # k 0.25-2.33: the calibration's sales-gate bins (validation reference)
K_PREFILTER = (0.05, 8.0)
S_GRID_E4 = [int(round(10_000 * 0.3 * 10 ** (i / 48.0))) for i in range(49)]   # 0.30 .. 3.00
MIN_INDEP = 30.0
MIN_EFF_EVENTS = 10.0
MAX_SOLVE_PAIRS = 20_000

# ---------------------------------------------------------------- generator policy
THIN_LOADING = 1.40 / 1.30                          # calibration REPORT 3.3: lambda 0.30-0.40 on thin cells
POINT_SLACK = 1e-6
M_FLOOR = 1.0                                       # m >= 1 (FORMAT_STUDY.md E: m < 1 gained nothing)
FALLBACK_BUFFER = 1.25                              # empty cell: dearer neighbour x 1.25
EVENT_SIGMA_MULT = 1.7
EVENT_WINDOW_H = 2.0


def k_bucket_of_bin(kb):
    """The k bucket of a calibration k bin (the bounds are bin edges, so buckets are unions of bins)."""
    lo, hi = K_EDGES[kb], min(K_EDGES[kb + 1], 99.0)
    v = int((lo + hi) / 2.0 * E4)
    for i, b in enumerate(K_BOUNDS_E4):
        if v <= b:
            return i
    return NK - 1
