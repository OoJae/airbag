"""Does Pyth serve free 1-minute OHLC history?  Record the evidence.

Endpoints probed (all GET, no credentials):
  benchmarks.pyth.network/v1/shims/tradingview/history   historical TradingView shim
  benchmarks.pyth.network/v1/updates/price/<ts>          historical signed updates
  benchmarks.pyth.network/v1/price_feeds/?query=BTC      feed metadata (control)
  pyth.dourolabs.app/v1/real_time/history                Pyth Pro history (OpenAPI marks it
                                                          security: bearer access_token)
  pyth.dourolabs.app/v1/real_time/config                 TradingView config (control, no key)
  hermes.pyth.network/v2/updates/price/<ts>              Hermes historical update
Docs: https://docs.pyth.network/price-feeds/use-historic-price-data and the
OpenAPI document https://pyth.dourolabs.app/docs/v1/openapi.json.
"""

import datetime as dt

from .common import UTC, http_get

BTC_FEED = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43"   # from /v1/price_feeds


def probe(log=print):
    now = dt.datetime.now(tz=UTC)
    t1 = int((now - dt.timedelta(days=3)).replace(minute=0, second=0, microsecond=0).timestamp())
    t0 = t1 - 3600
    urls = [
        ("benchmarks_tradingview_history_1m",
         "https://benchmarks.pyth.network/v1/shims/tradingview/history?symbol=Crypto.BTC/USD&resolution=1&from=%d&to=%d" % (t0, t1)),
        ("benchmarks_updates_price_historical",
         "https://benchmarks.pyth.network/v1/updates/price/%d?ids=%s" % (t0, BTC_FEED)),
        ("benchmarks_price_feeds_metadata",
         "https://benchmarks.pyth.network/v1/price_feeds/?query=BTC&asset_type=crypto"),
        ("pyth_pro_history_1m",
         "https://pyth.dourolabs.app/v1/real_time/history?symbol=Crypto.BTC/USD&resolution=1&from=%d&to=%d" % (t0, t1)),
        ("pyth_pro_tradingview_config",
         "https://pyth.dourolabs.app/v1/real_time/config"),
        ("hermes_updates_price_historical",
         "https://hermes.pyth.network/v2/updates/price/%d?ids%%5B%%5D=%s" % (t0, BTC_FEED)),
    ]
    rows = []
    for name, url in urls:
        try:
            status, body = http_get(url, timeout=30, retries=2, backoff=1.0,
                                    allow_status=(400, 401, 402, 403, 404, 429, 500, 502, 503))
            snippet = body[:160].decode("utf-8", errors="replace")
        except Exception as e:  # network failure is evidence too
            status, snippet = None, "error: %s" % (type(e).__name__,)
        log("  %-38s %s" % (name, status))
        rows.append({"name": name, "url": url, "http_status": status, "body_head": snippet})
    free_ohlc = any(r["name"] in ("benchmarks_tradingview_history_1m", "pyth_pro_history_1m")
                    and r["http_status"] == 200 for r in rows)
    return {"checked_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "free_1m_ohlc_history_available": free_ohlc,
            "probes": rows,
            "docs": ["https://docs.pyth.network/price-feeds/use-historic-price-data",
                     "https://pyth.dourolabs.app/docs/v1/openapi.json"]}
