#!/usr/bin/env python3
"""Dump mainnet ELF bytes for the Phoenix programs used by the fixture tests.

Read-only (getAccountInfo with dataSlice). Writes fixtures/programs/<name>.so
and <name>.json (program id, ProgramData address, deploy slot, upgrade
authority, sha256). A dump is reused while the on-chain deploy slot is unchanged.

Usage: python3 scripts/dump_programs.py [names...]   (default: all four)
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dump_fixtures import FLIGHT, HAWKEYE, PHOENIX, Rpc, fetch_program  # noqa: E402

EMBER = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"
PROGRAMS = {"phoenix": PHOENIX, "hawkeye": HAWKEYE, "ember": EMBER, "flight": FLIGHT}


def main():
    names = sys.argv[1:] or list(PROGRAMS)
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fixtures")
    os.makedirs(os.path.join(out, "programs"), exist_ok=True)
    rpc = Rpc(os.environ.get("RPC_URL", "https://api.mainnet-beta.solana.com"))
    for name in names:
        meta, _ = fetch_program(rpc, PROGRAMS[name], out, name)
        print(f"{name}: deploy slot {meta['last_deploy_slot']} authority {meta['upgrade_authority']} sha256 {meta['sha256']}", file=sys.stderr)


if __name__ == "__main__":
    main()
