"""Read-only mainnet probe of the oracle programs Airbag depends on.

For each program: owner loader, ProgramData address, last-deploy slot (+ block time),
upgrade authority. Then decodes:
  * the Pyth receiver Config PDA (["config"]) -> wormhole address, data sources,
    fee, minimum_signatures
  * the Pyth Wormhole-receiver Bridge config (["Bridge"]) and the active GuardianSet
    (["GuardianSet", u32 BE]) -> number of signer keys and the keys themselves

Usage:  python3 probe_programs.py > ../fixtures/program_probe.json
"""

from __future__ import annotations

import datetime as dt
import json
import struct
import sys

from solana_rpc import Rpc, anchor_account_discriminator, b58encode, find_program_address

PROGRAMS = {
    "pyth_receiver_core": "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
    "pyth_receiver_pro_compatible": "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp",
    "pyth_push_oracle_core": "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
    "pyth_push_oracle_pro_compatible": "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou",
    "pyth_wormhole_receiver_core": "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ",
    "pyth_wormhole_receiver_pro_compatible": "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL",
    "pyth_pro_lazer_verifier": "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt",
    "chainlink_data_streams_verifier": "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c",
}

# Pyth Pro router multisig (prod) as hard-coded in the migration build of the
# Wormhole receiver: pyth-crosschain@8b187ddf65cfe64c64feee4f45e15a9036bf1e3b
# target_chains/solana/programs/core-bridge/src/legacy/processor/initialize.rs
PYTH_INITIAL_MULTISIG_SET_PROD = [
    "41534bb176e461a3fb30479400f210549ecce638",
    "6502987b62f21cab7eb5ccd8f0173084b60d5b41",
    "44a3e8f6a382412cf6bb90a3f8106e68977476c9",
    "d9d7d45295778643 52c9a6539a48238fcd447052".replace(" ", ""),
    "1663a5a822336ece48559b1dfb1e93a017a7dac3",
]

BPF_UPGRADEABLE = "BPFLoaderUpgradeab1e11111111111111111111111"


def program_meta(rpc: Rpc, pid: str) -> dict:
    acct = rpc.get_account(pid)
    if acct is None:
        return {"program_id": pid, "exists": False}
    out = {"program_id": pid, "exists": True, "owner": acct["owner"], "executable": acct["executable"]}
    if acct["owner"] != BPF_UPGRADEABLE:
        return out
    tag = struct.unpack_from("<I", acct["data"], 0)[0]
    if tag != 2:
        out["note"] = f"unexpected program account tag {tag}"
        return out
    pd = b58encode(acct["data"][4:36])
    out["programdata"] = pd
    pda = rpc.get_account(pd, data_slice={"offset": 0, "length": 45})
    tag2, slot = struct.unpack_from("<IQ", pda["data"], 0)
    has_auth = pda["data"][12]
    out["last_deploy_slot"] = slot
    out["upgrade_authority"] = b58encode(pda["data"][13:45]) if has_auth == 1 else None
    out["programdata_space"] = pda["space"]
    try:
        bt = rpc.call("getBlockTime", [slot])
        out["last_deploy_time_utc"] = dt.datetime.utcfromtimestamp(bt).isoformat() + "Z" if bt else None
    except Exception as e:  # old slots may be unavailable on public RPC
        out["last_deploy_time_utc"] = f"unavailable: {e}"
    return out


def decode_receiver_config(data: bytes) -> dict:
    disc = data[:8]
    o = 8
    gov = b58encode(data[o : o + 32]); o += 32
    has_target = data[o]; o += 1
    target = None
    if has_target == 1:
        target = b58encode(data[o : o + 32]); o += 32
    wormhole = b58encode(data[o : o + 32]); o += 32
    (n,) = struct.unpack_from("<I", data, o); o += 4
    sources = []
    for _ in range(n):
        (chain,) = struct.unpack_from("<H", data, o); o += 2
        emitter = data[o : o + 32]; o += 32
        sources.append({"chain": chain, "emitter_b58": b58encode(emitter), "emitter_hex": emitter.hex()})
    (fee,) = struct.unpack_from("<Q", data, o); o += 8
    min_sigs = data[o]
    return {
        "discriminator_hex": disc.hex(),
        "discriminator_matches_anchor_Config": disc == anchor_account_discriminator("Config"),
        "governance_authority": gov,
        "target_governance_authority": target,
        "wormhole": wormhole,
        "valid_data_sources": sources,
        "single_update_fee_in_lamports": fee,
        "minimum_signatures": min_sigs,
    }


def decode_guardian_set(data: bytes) -> dict:
    # Legacy guardian sets have no discriminator; Anchor-era ones have 8 bytes.
    # Try both: pick the one whose decoded key count fits the account length.
    for off, label in ((0, "legacy(no discriminator)"), (8, "anchor(8-byte discriminator)")):
        try:
            index, n = struct.unpack_from("<II", data, off)
            keys_end = off + 8 + 20 * n
            if n == 0 or n > 64 or keys_end + 8 > len(data):
                continue
            keys = [data[off + 8 + 20 * i : off + 8 + 20 * (i + 1)].hex() for i in range(n)]
            creation, expiration = struct.unpack_from("<II", data, keys_end)
            return {
                "layout": label,
                "discriminator_hex": data[:8].hex() if off == 8 else None,
                "index": index,
                "num_keys": n,
                "keys": keys,
                "creation_time": creation,
                "creation_time_utc": dt.datetime.utcfromtimestamp(creation).isoformat() + "Z",
                "expiration_time": expiration,
                "quorum_majority_n_div_2_plus_1": n // 2 + 1,
                "quorum_legacy_2n_div_3_plus_1": (2 * n) // 3 + 1,
                "keys_equal_PYTH_INITIAL_MULTISIG_SET_PROD": keys == PYTH_INITIAL_MULTISIG_SET_PROD,
            }
        except struct.error:
            continue
    return {"error": "could not decode", "len": len(data), "head_hex": data[:64].hex()}


def main() -> None:
    rpc = Rpc()
    report: dict = {"rpc": rpc.url, "programs": {}}
    report["probe_slot"] = rpc.call("getSlot", [{"commitment": "confirmed"}])
    report["probe_time_utc"] = dt.datetime.utcnow().isoformat() + "Z"
    for name, pid in PROGRAMS.items():
        report["programs"][name] = program_meta(rpc, pid)

    for label, rec in (("core", PROGRAMS["pyth_receiver_core"]), ("pro_compatible", PROGRAMS["pyth_receiver_pro_compatible"])):
        cfg_addr, bump = find_program_address([b"config"], rec)
        acct = rpc.get_account(cfg_addr)
        entry: dict = {"address": cfg_addr, "bump": bump}
        if acct:
            entry["owner"] = acct["owner"]
            entry["decoded"] = decode_receiver_config(acct["data"])
            entry["raw_base64"] = acct["data_b64"]
        report[f"receiver_config_{label}"] = entry

    for label, wh in (("core", PROGRAMS["pyth_wormhole_receiver_core"]), ("pro_compatible", PROGRAMS["pyth_wormhole_receiver_pro_compatible"])):
        bridge_addr, _ = find_program_address([b"Bridge"], wh)
        acct = rpc.get_account(bridge_addr)
        entry = {"bridge_config_address": bridge_addr}
        if acct:
            d = acct["data"]
            # LegacyAnchorized<Config>: no discriminator; guardian_set_index u32, guardian_set_ttl u32 (Duration), fee_lamports u64
            entry["bridge_config_raw_hex"] = d.hex()
            entry["guardian_set_index"] = struct.unpack_from("<I", d, 0)[0]
            idx = entry["guardian_set_index"]
            gs_addr, _ = find_program_address([b"GuardianSet", struct.pack(">I", idx)], wh)
            gs = rpc.get_account(gs_addr)
            entry["guardian_set_address"] = gs_addr
            if gs:
                entry["guardian_set_owner"] = gs["owner"]
                entry["guardian_set"] = decode_guardian_set(gs["data"])
                entry["guardian_set_raw_base64"] = gs["data_b64"]
        report[f"wormhole_receiver_{label}"] = entry

    json.dump(report, sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
