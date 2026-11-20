"""Dump the mainnet bytecode and state needed to replay Pyth posts in LiteSVM.

Writes into ../replay/state/ (git-ignored; regenerate with this script):
  programs/<program_id>.so   ELF from the ProgramData account, trimmed to the ELF's end
  accounts/<pubkey>.json     {pubkey, owner, lamports, executable, data_base64, context_slot}
  manifest.json              what was dumped, from which ProgramData, at which slot, sha256

Read-only RPC (getAccountInfo). Nothing is signed or sent.
Usage: python3 dump_for_replay.py
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import struct

from solana_rpc import Rpc, b58encode

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "replay", "state")

PROGRAMS = {
    "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ": "pyth_receiver_core",
    "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp": "pyth_receiver_pro_compatible",
    "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ": "pyth_wormhole_receiver_core",
    "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL": "pyth_wormhole_receiver_pro_compatible",
    "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c": "chainlink_data_streams_verifier",
}
ACCOUNTS = {
    "DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b": "receiver_core Config PDA [\"config\"]",
    "H3R4M45f2gyqp6geVUruapzZdyxpgGZ96UnWkDM3ndye": "receiver_pro_compatible Config PDA [\"config\"]",
    "8d9szTd157GKCLcxBqiLUgB7mek3v65rbsy2ErRyjwQ5": "wormhole_receiver_core GuardianSet 1",
    "59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY": "wormhole_receiver_pro_compatible GuardianSet 1",
    "7iUNa1go9BPLC4Y8KM1RJErtbv2qcVQ62UruXA3yokPF": "wormhole_receiver_core Bridge config",
    "GPhDjebMkciFeemuNGaUn5RsmxauQL7UZArqRDjCSZSW": "wormhole_receiver_pro_compatible Bridge config",
    "HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC": "chainlink verifier account PDA [\"verifier\"]",
    "7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF": "chainlink access controller (mainnet, used by Jupiter Forecast)",
}


def elf_end(elf: bytes) -> int:
    assert elf[:4] == b"\x7fELF" and elf[4] == 2, "expected ELF64"
    (phoff, shoff) = struct.unpack_from("<QQ", elf, 0x20)
    (phentsize, phnum, shentsize, shnum) = struct.unpack_from("<HHHH", elf, 0x36)
    end = max(shoff + shentsize * shnum, phoff + phentsize * phnum)
    for i in range(phnum):
        p = phoff + i * phentsize
        (p_offset,) = struct.unpack_from("<Q", elf, p + 8)
        (p_filesz,) = struct.unpack_from("<Q", elf, p + 32)
        end = max(end, p_offset + p_filesz)
    for i in range(shnum):
        s = shoff + i * shentsize
        (sh_type,) = struct.unpack_from("<I", elf, s + 4)
        (sh_offset, sh_size) = struct.unpack_from("<QQ", elf, s + 24)
        if sh_type != 8:  # SHT_NOBITS
            end = max(end, sh_offset + sh_size)
    return end


def main() -> None:
    rpc = Rpc()
    os.makedirs(os.path.join(OUT, "programs"), exist_ok=True)
    os.makedirs(os.path.join(OUT, "accounts"), exist_ok=True)
    manifest = {"generated_utc": dt.datetime.utcnow().isoformat() + "Z", "rpc": rpc.url, "programs": {}, "accounts": {}}
    for pid, label in PROGRAMS.items():
        prog = rpc.get_account(pid)
        pd = b58encode(prog["data"][4:36])
        pda = rpc.get_account(pd)
        tag, slot = struct.unpack_from("<IQ", pda["data"], 0)
        elf = pda["data"][45:]
        elf = elf[: elf_end(elf)]
        path = os.path.join(OUT, "programs", f"{pid}.so")
        with open(path, "wb") as f:
            f.write(elf)
        manifest["programs"][pid] = {"label": label, "programdata": pd, "last_deploy_slot": slot,
                                     "context_slot": pda["context_slot"], "elf_bytes": len(elf),
                                     "sha256": hashlib.sha256(elf).hexdigest()}
        print(label, pid, "elf", len(elf), "deploy_slot", slot)
    for pk, label in ACCOUNTS.items():
        a = rpc.get_account(pk)
        rec = {"pubkey": pk, "label": label, "owner": a["owner"], "lamports": a["lamports"], "executable": a["executable"],
               "data_base64": base64.b64encode(a["data"]).decode(), "context_slot": a["context_slot"]}
        with open(os.path.join(OUT, "accounts", f"{pk}.json"), "w") as f:
            json.dump(rec, f, indent=1)
        manifest["accounts"][pk] = {"label": label, "owner": a["owner"], "len": len(a["data"]), "context_slot": a["context_slot"]}
        print(label, pk, "len", len(a["data"]))
    with open(os.path.join(OUT, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)


if __name__ == "__main__":
    main()
