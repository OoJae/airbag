"""Dump the mainnet Squads v4 program and its ProgramConfig for tests/litesvm/tests/squads.rs.

Writes into ../squads/ (the ELF and the account are git-ignored; regenerate with this script):
  squads_v4.so                ELF from the ProgramData account, trimmed to the ELF's end
  accounts/program_config.json {pubkey, owner, lamports, data_base64, context_slot}
  manifest.json               program id checks, ProgramData, deploy slot, security.txt, sha256 (committed)

Read-only RPC (getAccountInfo, rate-limited by spikes/oracles/tools/solana_rpc.py). Nothing is
signed or sent. Usage: python3 tests/litesvm/scripts/dump_squads.py
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", "spikes", "oracles", "tools"))
from solana_rpc import Rpc, anchor_account_discriminator, b58decode, b58encode, find_program_address  # noqa: E402
from dump_for_replay import elf_end  # noqa: E402

OUT = os.path.join(HERE, "..", "squads")
SQUADS_V4 = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"
LOADER_V3 = "BPFLoaderUpgradeab1e11111111111111111111111"


def security_txt(elf: bytes) -> dict:
    """The `solana-security-txt` fields embedded in the ELF (name, project_url, source_code...)."""
    a = elf.find(b"=======BEGIN SECURITY.TXT V1=======\0")
    b = elf.find(b"=======END SECURITY.TXT V1=======\0")
    if a < 0 or b < 0:
        return {}
    parts = elf[a + 36 : b].split(b"\0")
    return {parts[i].decode(): parts[i + 1].decode(errors="replace") for i in range(0, len(parts) - 1, 2) if parts[i]}


def main() -> None:
    rpc = Rpc(min_interval_s=1.5)
    os.makedirs(os.path.join(OUT, "accounts"), exist_ok=True)
    prog = rpc.get_account(SQUADS_V4)
    assert prog is not None, "no account at the Squads v4 program id"
    assert prog["executable"] and prog["owner"] == LOADER_V3, f"not an upgradeable program: {prog['owner']}"
    pd = b58encode(prog["data"][4:36])
    assert pd == find_program_address([b58decode(SQUADS_V4)], LOADER_V3)[0], "ProgramData is not the loader PDA"
    pda = rpc.get_account(pd)
    _tag, slot = struct.unpack_from("<IQ", pda["data"], 0)
    has_auth = pda["data"][12] == 1
    authority = b58encode(pda["data"][13:45]) if has_auth else None
    elf = pda["data"][45:]
    elf = elf[: elf_end(elf)]
    sec = security_txt(elf)
    assert "squads" in json.dumps(sec).lower(), f"security.txt does not name Squads: {sec}"
    with open(os.path.join(OUT, "squads_v4.so"), "wb") as f:
        f.write(elf)
    cfg_key, _ = find_program_address([b"multisig", b"program_config"], SQUADS_V4)
    cfg = rpc.get_account(cfg_key)
    assert cfg is not None and cfg["owner"] == SQUADS_V4, "ProgramConfig missing"
    assert cfg["data"][:8] == anchor_account_discriminator("ProgramConfig"), "ProgramConfig discriminator"
    treasury = b58encode(cfg["data"][48:80])
    fee = struct.unpack_from("<Q", cfg["data"], 40)[0]
    rec = {"pubkey": cfg_key, "label": "Squads v4 ProgramConfig PDA [\"multisig\", \"program_config\"]", "owner": cfg["owner"],
           "lamports": cfg["lamports"], "executable": False, "data_base64": base64.b64encode(cfg["data"]).decode(),
           "context_slot": cfg["context_slot"]}
    with open(os.path.join(OUT, "accounts", "program_config.json"), "w") as f:
        json.dump(rec, f, indent=1)
    manifest = {
        "generated_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "rpc": rpc.url,
        "program_id": SQUADS_V4,
        "checks": ["executable, owned by BPFLoaderUpgradeable", "ProgramData is the loader PDA of the id",
                   "security.txt names Squads", "ProgramConfig PDA exists, owned by the id, Anchor discriminator matches"],
        "programdata": pd,
        "last_deploy_slot": slot,
        "upgrade_authority": authority,
        "context_slot": pda["context_slot"],
        "elf_bytes": len(elf),
        "sha256": hashlib.sha256(elf).hexdigest(),
        "security_txt": sec,
        "program_config": {"pubkey": cfg_key, "len": len(cfg["data"]), "multisig_creation_fee_lamports": fee, "treasury": treasury,
                           "sha256": hashlib.sha256(cfg["data"]).hexdigest(), "context_slot": cfg["context_slot"]},
    }
    with open(os.path.join(OUT, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print(json.dumps({k: v for k, v in manifest.items() if k != "security_txt"}, indent=2))
    print("security.txt:", {k: sec[k] for k in sec if k in ("name", "project_url", "source_code", "source_release", "auditors")})


if __name__ == "__main__":
    main()
