#!/usr/bin/env python3
"""Public Phoenix market stats for SOL, BTC and ETH -> ../market-snapshot.json.

Read-only: only GETs against https://perp-api.phoenix.trade (documented in the
OpenAPI spec at https://docs.phoenix.trade/openapi/phoenix-public-api.json).

Per market it records: config (leverage tiers, risk factors, fees, funding
caps, OI cap, max liquidation size), mark price, open interest (now and the
last 24 hourly points), 24h volume from hourly candles and from raw fills,
fills by instruction type over the last 24h (liquidations are fills whose
instructionType contains "Liquidat"), top of book and depth, and the last 24
hourly funding rates.

Usage: python3 scripts/market_snapshot.py [--hours 24]
"""
import argparse
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://perp-api.phoenix.trade"
UA = "airbag-spike-readonly/0.1"
SYMBOLS = ("SOL", "BTC", "ETH")


def get(path, params=None, tries=8):
    url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
    delay = 1.0
    for _ in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read()), url
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(delay)
                delay = min(delay * 2, 30)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            time.sleep(delay)
            delay = min(delay * 2, 30)
    raise RuntimeError("GET failed: " + url)


def iso(ms):
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def all_fills(sym, start_ms, end_ms):
    fills, cursor, pages = [], None, 0
    while True:
        params = {"limit": 10000, "startTime": start_ms, "endTime": end_ms}
        if cursor:
            params["cursor"] = cursor
        page, _ = get(f"/v1/trades/{sym}/fills", params)
        fills += page.get("data", [])
        pages += 1
        cursor = page.get("nextCursor")
        if not page.get("hasMore") or not cursor or pages > 50:
            break
        time.sleep(0.3)
    return fills, pages


def book_metrics(book, mark):
    bids, asks = book.get("bids", []), book.get("asks", [])
    best_bid = bids[0][0] if bids else None
    best_ask = asks[0][0] if asks else None
    out = {"best_bid": best_bid, "best_ask": best_ask, "slot": book.get("slot")}
    if best_bid and best_ask:
        mid = (best_bid + best_ask) / 2
        out["spread_bps"] = round((best_ask - best_bid) / mid * 1e4, 3)
        for pct in (0.1, 0.5, 1.0):
            lo, hi = mid * (1 - pct / 100), mid * (1 + pct / 100)
            out[f"bid_depth_usd_within_{pct}pct"] = round(sum(p * q for p, q in bids if p >= lo), 2)
            out[f"ask_depth_usd_within_{pct}pct"] = round(sum(p * q for p, q in asks if p <= hi), 2)
    return out


def market_snapshot(sym, start_ms, end_ms, sources):
    cfg, u = get(f"/v1/view/exchange/market/{sym}")
    sources.append(u)
    mark, u = get(f"/v1/market/{sym}/mark-price")
    sources.append(u)
    mark_px = mark["markPrice"]["price"]
    stats, u = get(f"/v1/market/{sym}/stats", {"timeframe": "1h", "start_time": iso(start_ms), "end_time": iso(end_ms), "limit": 100})
    sources.append(u)
    candles, u = get(f"/v1/candles/{sym}", {"timeframe": "1h", "startTime": start_ms, "endTime": end_ms})
    sources.append(u)
    book, u = get(f"/v1/view/orderbook/{sym}")
    sources.append(u)
    funding, u = get(f"/v1/funding/{sym}/rates", {"startTime": start_ms, "endTime": end_ms, "limit": 100})
    sources.append(u)
    fills, pages = all_fills(sym, start_ms, end_ms)
    sources.append(f"{API}/v1/trades/{sym}/fills?startTime={start_ms}&endTime={end_ms}&limit=10000 (+{pages - 1} cursor pages)")

    base_dec = cfg["baseLotsDecimals"]
    oi_base = int(cfg["statsSnapshot"]["openInterestBaseLots"]) / 10 ** base_dec
    by_type = {}
    for f in fills:
        t = f.get("instructionType", "?")
        rec = by_type.setdefault(t, {"fills": 0, "base_qty": 0.0, "notional_usd": 0.0, "txs": set()})
        rec["fills"] += 1
        rec["base_qty"] += abs(float(f["baseQty"]))
        rec["notional_usd"] += abs(float(f["quoteQty"]))
        rec["txs"].add(f["transactionSignature"])
    fills_by_type = {
        t: {"fills": r["fills"], "transactions": len(r["txs"]), "base_qty": round(r["base_qty"], 6), "notional_usd": round(r["notional_usd"], 2)}
        for t, r in sorted(by_type.items(), key=lambda kv: -kv[1]["notional_usd"])
    }
    liq = {t: v for t, v in fills_by_type.items() if "iquidat" in t}
    liq_fills = sorted((f for f in fills if "iquidat" in f.get("instructionType", "")), key=lambda f: f["timestamp"])
    candle_rows = [c for c in candles if start_ms <= c["time"] < end_ms]
    lev = cfg["leverageTiers"][0]["maxLeverage"]
    rf = cfg["riskFactors"]
    return {
        "symbol": sym,
        "asset_id": cfg["assetId"],
        "market_pubkey": cfg["marketPubkey"],
        "spline_pubkey": cfg["splinePubkey"],
        "status": cfg["marketStatus"],
        "isolated_only": cfg["isolatedOnly"],
        "tick_size_quote_lots_per_base_lot": cfg["tickSize"],
        "base_lots_decimals": base_dec,
        "taker_fee": cfg["takerFee"],
        "maker_fee": cfg["makerFee"],
        "leverage_tiers": cfg["leverageTiers"],
        "risk_factors": rf,
        "first_tier_margins_pct_of_notional": {
            "initial": round(100 / lev, 4),
            "cancel": round(100 / lev * rf["cancelOrderBps"] / 1e4, 4),
            "maintenance": round(100 / lev * rf["maintenanceBps"] / 1e4, 4),
            "backstop": round(100 / lev * rf["backstopBps"] / 1e4, 4),
            "high_risk": round(100 / lev * rf["highRiskBps"] / 1e4, 4),
        },
        "funding_interval_seconds": cfg["fundingIntervalSeconds"],
        "funding_period_seconds": cfg["fundingPeriodSeconds"],
        "max_funding_rate_per_interval_pct": cfg["maxFundingRatePerIntervalPercentage"],
        "open_interest_cap_base_lots": cfg["openInterestCapBaseLots"],
        "max_liquidation_size_base_lots": cfg["maxLiquidationSizeBaseLots"],
        "mark_price": mark_px,
        "mark_price_slot": mark["markPrice"].get("slot"),
        "open_interest_base": oi_base,
        "open_interest_usd_at_mark": round(oi_base * mark_px, 2),
        "open_interest_slot": cfg["statsSnapshot"]["slot"],
        "open_interest_note": "openInterestBaseLots / 10^baseLotsDecimals; one side of the book (long OI = short OI)",
        "hourly_stats_last_24h": [
            {k: s.get(k) for k in ("timestamp", "open_interest", "mark_price", "spot_price")} for s in stats.get("stats", [])
        ],
        "volume_24h_from_candles": {
            "quote_usd": round(sum(c["volumeQuote"] for c in candle_rows), 2),
            "base": round(sum(c["volume"] for c in candle_rows), 6),
            "trade_count": sum(c["tradeCount"] for c in candle_rows),
            "hours": len(candle_rows),
            "high": max((c["high"] for c in candle_rows), default=None),
            "low": min((c["low"] for c in candle_rows), default=None),
        },
        "volume_24h_from_fills": {
            "notional_usd": round(sum(abs(float(f["quoteQty"])) for f in fills), 2),
            "fills": len(fills),
            "transactions": len({f["transactionSignature"] for f in fills}),
        },
        "fills_by_instruction_type_24h": fills_by_type,
        "liquidations_24h": {
            "by_type": liq,
            "fills": sum(v["fills"] for v in liq.values()),
            "transactions": len({f["transactionSignature"] for f in liq_fills}),
            "notional_usd": round(sum(v["notional_usd"] for v in liq.values()), 2),
            "largest_fill_notional_usd": round(max((abs(float(f["quoteQty"])) for f in liq_fills), default=0.0), 2),
            "first": liq_fills[0]["timestamp"] if liq_fills else None,
            "last": liq_fills[-1]["timestamp"] if liq_fills else None,
            "note": "fills emitted by liquidation instructions (instructionType contains 'Liquidat'); backstop transfers and ADL that do not emit fills are not counted",
        },
        "orderbook": book_metrics(book, mark_px),
        "funding_rates_last_24h": funding.get("rates", []),
    }


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=24)
    ap.add_argument("--out", default=os.path.join(here, "..", "market-snapshot.json"))
    args = ap.parse_args()
    end_ms = int(time.time() * 1000)
    start_ms = end_ms - args.hours * 3600 * 1000
    sources = []
    status, u = get("/v1/view/exchange/status")
    sources.append(u)
    markets = {}
    for sym in SYMBOLS:
        print(f"fetching {sym} ...", file=sys.stderr)
        markets[sym] = market_snapshot(sym, start_ms, end_ms, sources)
    totals = {
        "open_interest_usd_at_mark": round(sum(m["open_interest_usd_at_mark"] for m in markets.values()), 2),
        "volume_24h_usd_from_candles": round(sum(m["volume_24h_from_candles"]["quote_usd"] for m in markets.values()), 2),
        "volume_24h_usd_from_fills": round(sum(m["volume_24h_from_fills"]["notional_usd"] for m in markets.values()), 2),
        "liquidation_fills_24h": sum(m["liquidations_24h"]["fills"] for m in markets.values()),
        "liquidation_transactions_24h": sum(m["liquidations_24h"]["transactions"] for m in markets.values()),
        "liquidation_notional_usd_24h": round(sum(m["liquidations_24h"]["notional_usd"] for m in markets.values()), 2),
    }
    out = {
        "about": "Public Phoenix perps stats for SOL, BTC, ETH. Read-only pull from perp-api.phoenix.trade.",
        "generated_at": iso(end_ms),
        "window": {"start": iso(start_ms), "end": iso(end_ms), "hours": args.hours},
        "exchange_status": status,
        "totals_sol_btc_eth": totals,
        "markets": markets,
        "sources": sources,
        "caveats": [
            "OI is one side, valued at the current mark.",
            "Candle volume and fill volume should agree; fill volume counts each maker-taker match once.",
            "Liquidations = fills whose instructionType contains 'Liquidat'. Backstop transfers / ADL without fills are not counted.",
        ],
    }
    with open(args.out, "w") as fh:
        json.dump(out, fh, indent=1)
    print(json.dumps(totals, indent=1), file=sys.stderr)


if __name__ == "__main__":
    main()
