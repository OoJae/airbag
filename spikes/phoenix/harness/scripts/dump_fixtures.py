#!/usr/bin/env python3
"""Dump a consistent mainnet snapshot for the Hawkeye LiteSVM harness.

Read-only. It only calls JSON-RPC getters (getAccountInfo, getMultipleAccounts,
getTransaction, getBlockTime, getEpochInfo) and public perp-api GET endpoints.
It never signs or sends a transaction.

What it writes (under --out, default ../fixtures):
  programs/hawkeye.so, programs/phoenix.so   ELF bytes = ProgramData[45..]
  accounts/<name>.bin                         raw account data
  manifest.json                               pubkeys, owners, lamports, sha256,
                                              snapshot slot/time, API cross-check

The trader is chosen automatically from recent public fills (first trader
account with an open position and quote-only collateral), unless
--trader-account is given. Everything dumped is public on-chain data.

Usage:
  python3 scripts/dump_fixtures.py [--rpc URL] [--trader-account PUBKEY]
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request

PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"
HAWKEYE = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"
FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W"
LOADER_V3 = "BPFLoaderUpgradeab1e11111111111111111111111"
API = "https://perp-api.phoenix.trade"
UA = "airbag-spike-readonly/0.1"


def disc(name: str) -> bytes:
    return hashlib.sha256(name.encode()).digest()[:8]


PLACE_MARKET_ORDER = disc("global:place_market_order")
PROXY_INSTRUCTION = disc("global:proxy_instruction")
TRADER_ACCOUNT_DISC = disc("account:trader")

_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58decode(s: str) -> bytes:
    n = 0
    for c in s:
        n = n * 58 + _B58.index(c)
    full = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    return b"\0" * (len(s) - len(s.lstrip("1"))) + full


def b58encode(b: bytes) -> str:
    n = int.from_bytes(b, "big")
    s = ""
    while n > 0:
        n, r = divmod(n, 58)
        s = _B58[r] + s
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + s


def http_json(url, body=None, tries=30):
    delay = 1.0
    for _ in range(tries):
        try:
            data = json.dumps(body).encode() if body is not None else None
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=300) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(delay)
                delay = min(delay * 2, 20)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, http.client.IncompleteRead, ConnectionError, OSError) as e:
            print(f"  retry after {type(e).__name__}", file=sys.stderr)
            time.sleep(delay)
            delay = min(delay * 2, 30)
    raise RuntimeError("request failed: " + url)


class Rpc:
    def __init__(self, url):
        self.url = url

    def __call__(self, method, params):
        delay = 1.0
        for _ in range(8):
            j = http_json(self.url, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
            if "error" in j:
                if j["error"].get("code") in (-32429, 429, -32005, -32004, -32007, -32014):
                    time.sleep(delay)
                    delay = min(delay * 2, 20)
                    continue
                raise RuntimeError(json.dumps(j["error"]))
            return j["result"]
        raise RuntimeError("rpc retries exhausted: " + method)


def api(path):
    return http_json(API + path)


def find_trader_accounts_in_tx(tx):
    """Yield Phoenix trader accounts used by place_market_order in a tx (direct or via Flight)."""
    msg = tx["transaction"]["message"]
    keys = list(msg["accountKeys"])
    la = tx["meta"].get("loadedAddresses") or {}
    keys += la.get("writable", []) + la.get("readonly", [])
    ixs = list(msg["instructions"])
    for inner in tx["meta"].get("innerInstructions") or []:
        ixs += inner["instructions"]
    for ix in ixs:
        pid = keys[ix["programIdIndex"]]
        data = b58decode(ix["data"])
        accts = [keys[i] for i in ix["accounts"]]
        if pid == PHOENIX and data[:8] == PLACE_MARKET_ORDER and len(accts) > 4:
            yield accts[4]
        elif pid == FLIGHT and data[:8] == PROXY_INSTRUCTION and len(accts) > 10:
            # Flight prefix (6 accounts) + Phoenix place_market_order accounts.
            if disc("global:place_market_order") == data[8:16]:
                yield accts[6 + 4]


def discover_trader(rpc):
    for sym in ("BTC", "SOL", "ETH"):
        fills = api(f"/v1/trades/{sym}/fills?limit=60").get("data", [])
        seen = set()
        for f in fills:
            if f.get("instructionType") != "PlaceMarketOrder":
                continue
            sig = f["transactionSignature"]
            if sig in seen:
                continue
            seen.add(sig)
            tx = rpc("getTransaction", [sig, {"encoding": "json", "maxSupportedTransactionVersion": 1}])
            if not tx or tx["meta"]["err"]:
                continue
            for trader_account in find_trader_accounts_in_tx(tx):
                view = api(f"/v1/view/trader/{trader_account}")
                positions = view.get("positions") or []
                if not positions:
                    continue
                # Prefer quote-only collateral so the API liquidation price is comparable.
                if view.get("numMarketsWithSplines", 0) != 0:
                    continue
                return trader_account, view
            time.sleep(0.2)
    raise RuntimeError("no trader with an open position found in recent fills")


def programdata_header(rpc, programdata):
    r = rpc("getAccountInfo", [programdata, {"encoding": "base64", "dataSlice": {"offset": 0, "length": 45}}])
    raw = base64.b64decode(r["value"]["data"][0])
    tag, last_deploy_slot = struct.unpack_from("<IQ", raw, 0)
    assert tag == 3, "not a ProgramData account"
    authority = b58encode(raw[13:45]) if raw[12] else None
    return last_deploy_slot, authority, r["value"]["space"]


def fetch_program(rpc, program_id, out_dir, name, chunk=96 * 1024):
    """ProgramData is fetched in dataSlice chunks; the deploy slot is checked
    before and after. A previous dump is reused if its deploy slot still matches."""
    prog = rpc("getAccountInfo", [program_id, {"encoding": "jsonParsed"}])["value"]
    assert prog["owner"] == LOADER_V3, prog["owner"]
    programdata = prog["data"]["parsed"]["info"]["programData"]
    last_deploy_slot, authority, space = programdata_header(rpc, programdata)
    so_path = os.path.join(out_dir, "programs", f"{name}.so")
    meta_path = os.path.join(out_dir, "programs", f"{name}.json")
    if os.path.exists(so_path) and os.path.exists(meta_path):
        cached = json.load(open(meta_path))
        elf = open(so_path, "rb").read()
        if cached.get("last_deploy_slot") == last_deploy_slot and cached.get("sha256") == hashlib.sha256(elf).hexdigest():
            print(f"  {name}: reusing dump for deploy slot {last_deploy_slot}", file=sys.stderr)
            return cached, elf
    buf = bytearray()
    off = 0
    while off < space:
        n = min(chunk, space - off)
        r = rpc("getAccountInfo", [programdata, {"encoding": "base64", "dataSlice": {"offset": off, "length": n}}])
        part = base64.b64decode(r["value"]["data"][0])
        assert len(part) == n, (len(part), n)
        buf += part
        off += n
        print(f"  {name}: {off}/{space} bytes", file=sys.stderr)
        time.sleep(0.3)
    again, _, _ = programdata_header(rpc, programdata)
    assert again == last_deploy_slot, "program redeployed during dump; rerun"
    elf = bytes(buf[45:])
    assert elf[:4] == b"\x7fELF", "ProgramData payload is not an ELF"
    meta = {
        "program_id": program_id,
        "programdata": programdata,
        "last_deploy_slot": last_deploy_slot,
        "upgrade_authority": authority,
        "programdata_space": space,
        "elf_len": len(elf),
        "sha256": hashlib.sha256(elf).hexdigest(),
        "file": f"programs/{name}.so",
    }
    with open(so_path, "wb") as fh:
        fh.write(elf)
    with open(meta_path, "w") as fh:
        json.dump(meta, fh, indent=1)
    return meta, elf


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--rpc", default=os.environ.get("RPC_URL", "https://api.mainnet-beta.solana.com"))
    ap.add_argument("--trader-account", default=None)
    ap.add_argument("--out", default=os.path.join(here, "..", "fixtures"))
    args = ap.parse_args()
    rpc = Rpc(args.rpc)
    out = os.path.abspath(args.out)
    os.makedirs(os.path.join(out, "programs"), exist_ok=True)
    os.makedirs(os.path.join(out, "accounts"), exist_ok=True)

    # Programs first (slow, cached across runs); then the account snapshot and
    # the API views back-to-back so the cross-check is as close in time as possible.
    programs = {}
    for name, pid in (("hawkeye", HAWKEYE), ("phoenix", PHOENIX)):
        meta, _elf = fetch_program(rpc, pid, out, name)
        programs[name] = meta

    keys = api("/v1/view/exchange/keys")
    if args.trader_account:
        trader_account = args.trader_account
        view_before = api(f"/v1/view/trader/{trader_account}")
    else:
        trader_account, view_before = discover_trader(rpc)
    positions = view_before.get("positions") or []
    symbol = positions[0]["symbol"] if positions else "BTC"
    market = api(f"/v1/view/exchange/market/{symbol}")
    print(f"trader account {trader_account}: {len(positions)} position(s), market {symbol}", file=sys.stderr)

    named = [("global_config", keys["globalConfig"]), ("perp_asset_map", keys["perpAssetMap"])]
    named += [(f"global_trader_index_{i}", k) for i, k in enumerate(keys["globalTraderIndex"])]
    named += [(f"active_trader_buffer_{i}", k) for i, k in enumerate(keys["activeTraderBuffer"])]
    named += [("trader", trader_account), ("orderbook", market["marketPubkey"]), ("spline_collection", market["splinePubkey"])]

    # One getMultipleAccounts call => every account is read at the same bank slot.
    res = rpc("getMultipleAccounts", [[k for _, k in named], {"encoding": "base64", "commitment": "finalized"}])
    slot = res["context"]["slot"]
    accounts = {}
    for (name, key), acc in zip(named, res["value"]):
        assert acc is not None, f"missing account {name} {key}"
        data = base64.b64decode(acc["data"][0])
        fname = f"accounts/{name}.bin"
        with open(os.path.join(out, fname), "wb") as fh:
            fh.write(data)
        accounts[name] = {
            "pubkey": key,
            "owner": acc["owner"],
            "lamports": acc["lamports"],
            "executable": acc["executable"],
            "rent_epoch": acc.get("rentEpoch", 0) if acc.get("rentEpoch", 0) < 2**64 else 0,
            "data_len": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "file": fname,
        }
    tdata = open(os.path.join(out, "accounts/trader.bin"), "rb").read()
    assert tdata[:8] == TRADER_ACCOUNT_DISC, "trader account discriminant mismatch"
    block_time = rpc("getBlockTime", [slot])
    for name, meta in programs.items():
        assert meta["last_deploy_slot"] <= slot, f"{name} was redeployed after the snapshot; rerun"
    epoch_info = rpc("getEpochInfo", [{"commitment": "finalized"}])

    view_after = api(f"/v1/view/trader/{trader_account}")
    mark = api(f"/v1/market/{symbol}/mark-price")
    manifest = {
        "about": "Mainnet snapshot for the Hawkeye LiteSVM harness. Public on-chain data, read-only dump.",
        "dumped_at_unix": int(time.time()),
        "rpc": args.rpc,
        "snapshot": {
            "slot": slot,
            "block_time": block_time,
            "epoch": epoch_info["epoch"],
            "note": "all accounts come from one getMultipleAccounts call at this slot (commitment finalized)",
        },
        "programs": programs,
        "accounts": accounts,
        "trader": {
            "trader_account": trader_account,
            "authority": view_after.get("authority"),
            "trader_pda_index": view_after.get("traderPdaIndex"),
            "trader_subaccount_index": view_after.get("traderSubaccountIndex"),
            "symbol": symbol,
            "asset_id": market["assetId"],
        },
        "market": {
            "symbol": symbol,
            "asset_id": market["assetId"],
            "tick_size": market["tickSize"],
            "base_lots_decimals": market["baseLotsDecimals"],
            "quote_lot_decimals": 6,
            "risk_factors": market["riskFactors"],
            "leverage_tiers": market["leverageTiers"],
        },
        "api_cross_check": {
            "trader_view_before": view_before,
            "trader_view_after": view_after,
            "mark_price": mark,
            "sources": [
                f"{API}/v1/view/trader/{trader_account}",
                f"{API}/v1/market/{symbol}/mark-price",
                f"{API}/v1/view/exchange/keys",
                f"{API}/v1/view/exchange/market/{symbol}",
            ],
        },
    }
    with open(os.path.join(out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    print(f"snapshot slot {slot} block_time {block_time}; wrote {out}/manifest.json", file=sys.stderr)


if __name__ == "__main__":
    main()
