"""Break a mainnet transaction down per top-level instruction (program, Anchor name, CU).

Usage: python3 inspect_tx.py <signature> [<signature> ...]
Prints JSON with: wire size in bytes, version, total CU, and for each top-level
instruction its program id, decoded Anchor instruction name (if known), data length,
and the CU it consumed (from the depth-1 "consumed" log lines).
"""

from __future__ import annotations

import base64
import json
import re
import sys

from solana_rpc import Rpc, anchor_ix_discriminator, b58decode

NAMES = [
    "post_update_atomic", "post_update", "post_twap_update", "reclaim_rent", "update_price_feed",
    "init_encoded_vaa", "write_encoded_vaa", "verify_encoded_vaa_v1", "close_encoded_vaa", "verify",
]
DISC = {anchor_ix_discriminator(n): n for n in NAMES}
KNOWN = {
    "11111111111111111111111111111111": "system",
    "ComputeBudget111111111111111111111111111111": "compute_budget",
    "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ": "pyth_receiver_core",
    "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp": "pyth_receiver_pro_compatible",
    "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ": "pyth_wormhole_receiver_core",
    "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL": "pyth_wormhole_receiver_pro_compatible",
    "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT": "pyth_push_oracle_core",
    "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou": "pyth_push_oracle_pro_compatible",
    "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c": "chainlink_verifier",
}

RE_INVOKE = re.compile(r"^Program (\w+) invoke \[(\d+)\]$")
RE_CONSUMED = re.compile(r"^Program (\w+) consumed (\d+) of (\d+) compute units$")


def per_top_level_cu(logs: list[str]) -> list[tuple[str, int]]:
    out = []
    depth = 0
    for line in logs:
        m = RE_INVOKE.match(line)
        if m:
            depth = int(m.group(2))
            continue
        m = RE_CONSUMED.match(line)
        if m and depth == 1:
            out.append((m.group(1), int(m.group(2))))
        if line.startswith("Program ") and (line.endswith(" success") or " failed" in line):
            depth = max(depth - 1, 0)
    return out


def inspect(rpc: Rpc, sig: str) -> dict:
    tx_json = rpc.call("getTransaction", [sig, {"encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "confirmed"}])
    tx_b64 = rpc.call("getTransaction", [sig, {"encoding": "base64", "maxSupportedTransactionVersion": 1, "commitment": "confirmed"}])
    raw = base64.b64decode(tx_b64["transaction"][0])
    msg = tx_json["transaction"]["message"]
    keys = list(msg["accountKeys"])
    la = tx_json["meta"].get("loadedAddresses") or {}
    keys += la.get("writable", []) + la.get("readonly", [])
    cu_list = per_top_level_cu(tx_json["meta"].get("logMessages") or [])
    cu_iter = iter(cu_list)
    ixs = []
    for ix in msg["instructions"]:
        pid = keys[ix["programIdIndex"]]
        data = b58decode(ix["data"])
        name = DISC.get(data[:8], None)
        if pid == "ComputeBudget111111111111111111111111111111" and data:
            name = {2: "set_compute_unit_limit", 3: "set_compute_unit_price"}.get(data[0], f"cb:{data[0]}")
        if pid == "11111111111111111111111111111111" and len(data) >= 4:
            name = {0: "create_account", 2: "transfer"}.get(int.from_bytes(data[:4], "little"), "system")
        cu = None
        # builtin programs (system, compute budget) do not always log "consumed"
        if pid not in ("ComputeBudget111111111111111111111111111111", "11111111111111111111111111111111"):
            try:
                p, cu = next(cu_iter)
                if p != pid:
                    cu = f"log-mismatch({p}:{cu})"
            except StopIteration:
                cu = None
        ixs.append({"program": KNOWN.get(pid, pid), "name": name, "data_len": len(data), "n_accounts": len(ix["accounts"]), "cu": cu})
    return {
        "signature": sig,
        "slot": tx_json["slot"],
        "block_time": tx_json.get("blockTime"),
        "version": tx_json.get("version"),
        "wire_size_bytes": len(raw),
        "total_cu": tx_json["meta"].get("computeUnitsConsumed"),
        "fee_lamports": tx_json["meta"].get("fee"),
        "err": tx_json["meta"].get("err"),
        "instructions": ixs,
    }


def main() -> None:
    rpc = Rpc()
    out = [inspect(rpc, s) for s in sys.argv[1:]]
    json.dump(out, sys.stdout, indent=1)
    print()


if __name__ == "__main__":
    main()
