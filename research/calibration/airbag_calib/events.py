"""Scheduled US macro prints used for the event windows.

FOMC: policy statements of scheduled meetings (second day of each meeting),
released at 2:00 p.m. Eastern.
  Dates: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
         (read 2026-11-19).  The unscheduled 2025-08-22 notation vote is not a
         rate-decision print and is excluded.
  Time:  statement pages, e.g.
         https://www.federalreserve.gov/newsevents/pressreleases/monetary20250129a.htm
         ("For release at 2:00 p.m. EST") and .../monetary20261028a.htm
         ("For release at 2:00 p.m. EDT").

CPI: BLS Consumer Price Index news releases at 8:30 a.m. Eastern.
  Dates: https://www.bls.gov/bls/news-release/cpi.htm (archive; each date is
         the release file name /news.release/archives/cpi_MMDDYYYY.htm).
         The October 2025 CPI was not published (2025 lapse in appropriations);
         the September 2025 CPI was released late, on Friday 2025-10-24.
  Time:  embargo line of each release, e.g. cpi_10242025.htm and cpi_02132026.htm:
         "embargoed until 8:30 a.m. (ET)"; upcoming schedule
         https://www.bls.gov/schedule/news_release/cpi.htm lists 08:30 AM.
"""

import datetime as dt

from .common import UTC, utc_minute

FOMC_SOURCE = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"
CPI_SOURCE = "https://www.bls.gov/bls/news-release/cpi.htm"

FOMC_STATEMENT_DATES = [
    "2024-11-07", "2024-12-18",
    "2025-01-29", "2025-03-19", "2025-05-07", "2025-06-18", "2025-07-30",
    "2025-09-17", "2025-10-29", "2025-12-10",
    "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29",
    "2026-09-16", "2026-10-28",
]

CPI_RELEASE_DATES = [
    "2024-11-13", "2024-12-11",
    "2025-01-15", "2025-02-12", "2025-03-12", "2025-04-10", "2025-05-13", "2025-06-11",
    "2025-07-15", "2025-08-12", "2025-09-11", "2025-10-24", "2025-12-18",
    "2026-01-13", "2026-02-13", "2026-03-11", "2026-04-10", "2026-05-12", "2026-06-10",
    "2026-07-14", "2026-08-12", "2026-09-11", "2026-10-14", "2026-11-10",
]


def _us_eastern_offset_hours(d):
    """UTC offset of US Eastern time on date ``d`` (handles DST).

    Uses zoneinfo when available; otherwise the post-2007 US rule (DST from the
    second Sunday of March to the first Sunday of November).
    """
    try:
        from zoneinfo import ZoneInfo
        z = ZoneInfo("America/New_York")
        off = dt.datetime(d.year, d.month, d.day, 12, 0, tzinfo=z).utcoffset()
        return off.total_seconds() / 3600.0
    except Exception:  # pragma: no cover - fallback path
        def nth_sunday(year, month, n):
            first = dt.date(year, month, 1)
            shift = (6 - first.weekday()) % 7
            return first + dt.timedelta(days=shift + 7 * (n - 1))
        start = nth_sunday(d.year, 3, 2)
        end = nth_sunday(d.year, 11, 1)
        return -4.0 if start <= d < end else -5.0


def _et_to_utc(date_str, hh, mm):
    d = dt.date.fromisoformat(date_str)
    off = _us_eastern_offset_hours(d)
    local = dt.datetime(d.year, d.month, d.day, hh, mm, tzinfo=UTC)
    return local - dt.timedelta(hours=off)


def event_list(start_minute=None, end_minute=None):
    """[(kind, date, utc_iso, utc_minute)] sorted by time."""
    out = []
    for d in FOMC_STATEMENT_DATES:
        t = _et_to_utc(d, 14, 0)
        out.append(("FOMC", d, t.strftime("%Y-%m-%dT%H:%MZ"), utc_minute(t)))
    for d in CPI_RELEASE_DATES:
        t = _et_to_utc(d, 8, 30)
        out.append(("CPI", d, t.strftime("%Y-%m-%dT%H:%MZ"), utc_minute(t)))
    out.sort(key=lambda r: r[3])
    if start_minute is not None:
        out = [r for r in out if r[3] >= start_minute]
    if end_minute is not None:
        out = [r for r in out if r[3] <= end_minute]
    return out
