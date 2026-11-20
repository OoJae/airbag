"""Fetch pm-AMM program account, ProgramData (dump .so) and the Anchor IDL account from mainnet.

Usage: python3 -I fetch_chain.py <out_dir>
Writes: <out_dir>/programdata_full.bin, <out_dir>/idl_account.bin, <out_dir>/chain_meta.json
"""
import hashlib
import json
import os
import struct
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sol  # noqa: E402

PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
BPF_UPGRADEABLE = "BPFLoaderUpgradeab1e11111111111111111111111"

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
meta = {}

pid = sol.b58decode(PROGRAM_ID)
assert len(pid) == 32

# 1. program account
ctx, acc = sol.get_account(PROGRAM_ID)
meta["program_account"] = {
    "context_slot": ctx["slot"],
    "owner": acc["owner"],
    "executable": acc["executable"],
    "lamports": acc["lamports"],
    "data_len": len(acc["data"]),
}
tag = struct.unpack_from("<I", acc["data"], 0)[0]
assert tag == 2, f"unexpected UpgradeableLoaderState tag {tag}"
programdata_addr = sol.b58encode(acc["data"][4:36])
meta["program_account"]["programdata_address"] = programdata_addr
# cross-check our PDA derivation against the loader's own derivation
derived_pd, pd_bump = sol.find_program_address([pid], sol.b58decode(BPF_UPGRADEABLE))
meta["program_account"]["programdata_address_derived"] = sol.b58encode(derived_pd)
meta["program_account"]["programdata_derivation_matches"] = sol.b58encode(derived_pd) == programdata_addr

# 2. programdata
ctx2, pd = sol.get_account(programdata_addr)
data = pd["data"]
with open(os.path.join(out, "programdata_full.bin"), "wb") as f:
    f.write(data)
tag2 = struct.unpack_from("<I", data, 0)[0]
slot = struct.unpack_from("<Q", data, 4)[0]
opt = data[12]
auth = sol.b58encode(data[13:45]) if opt == 1 else None
elf = data[45:]
meta["programdata"] = {
    "context_slot": ctx2["slot"],
    "owner": pd["owner"],
    "lamports": pd["lamports"],
    "account_data_len": len(data),
    "tag": tag2,
    "last_deploy_slot": slot,
    "upgrade_authority_option": opt,
    "upgrade_authority": auth,
    "elf_region_len": len(elf),
    "sha256_elf_region_untrimmed": hashlib.sha256(elf).hexdigest(),
}
# ELF size from the header (64-bit LE ELF): e_shoff @0x28 (u64), e_shentsize @0x3A (u16), e_shnum @0x3C (u16)
assert elf[:4] == b"\x7fELF", "not an ELF"
e_phoff = struct.unpack_from("<Q", elf, 0x20)[0]
e_shoff = struct.unpack_from("<Q", elf, 0x28)[0]
e_phentsize, e_phnum, e_shentsize, e_shnum = struct.unpack_from("<HHHH", elf, 0x36)
end_sh = e_shoff + e_shentsize * e_shnum
end_ph = e_phoff + e_phentsize * e_phnum
# also the max end of any section's file range
max_sec_end = 0
for i in range(e_shnum):
    off = e_shoff + i * e_shentsize
    sh_type = struct.unpack_from("<I", elf, off + 4)[0]
    sh_offset = struct.unpack_from("<Q", elf, off + 0x18)[0]
    sh_size = struct.unpack_from("<Q", elf, off + 0x20)[0]
    if sh_type != 8:  # SHT_NOBITS
        max_sec_end = max(max_sec_end, sh_offset + sh_size)
elf_len = max(end_sh, end_ph, max_sec_end)
exact = elf[:elf_len]
trimmed = elf.rstrip(b"\x00")
meta["programdata"].update(
    {
        "elf_header": {"e_phoff": e_phoff, "e_shoff": e_shoff, "e_shentsize": e_shentsize, "e_shnum": e_shnum, "e_phnum": e_phnum},
        "elf_len_from_headers": elf_len,
        "padding_after_elf": len(elf) - elf_len,
        "padding_all_zero": all(b == 0 for b in elf[elf_len:]),
        "sha256_exact_elf": hashlib.sha256(exact).hexdigest(),
        "trailing_zero_trimmed_len": len(trimmed),
        "sha256_trailing_zero_trimmed": hashlib.sha256(trimmed).hexdigest(),
    }
)
with open(os.path.join(out, "pm_amm_exact.so"), "wb") as f:
    f.write(exact)

# 3. Anchor IDL account
base, bump = sol.find_program_address([], pid)
idl_addr = sol.create_with_seed(base, "anchor:idl", pid)
idl_addr_s = sol.b58encode(idl_addr)
meta["idl"] = {"base": sol.b58encode(base), "base_bump": bump, "idl_address": idl_addr_s}
ctx3, idl = sol.get_account(idl_addr_s)
meta["idl"]["context_slot"] = ctx3["slot"]
if idl is None:
    meta["idl"]["exists"] = False
else:
    d = idl["data"]
    with open(os.path.join(out, "idl_account.bin"), "wb") as f:
        f.write(d)
    meta["idl"].update(
        {
            "exists": True,
            "owner": idl["owner"],
            "lamports": idl["lamports"],
            "account_len": len(d),
            "discriminator_hex": d[:8].hex(),
            "authority": sol.b58encode(d[8:40]),
            "data_len": struct.unpack_from("<I", d, 40)[0],
        }
    )
    n = meta["idl"]["data_len"]
    comp = d[44 : 44 + n]
    try:
        raw = zlib.decompress(comp)
        with open(os.path.join(out, "idl_onchain.json"), "wb") as f:
            f.write(raw)
        j = json.loads(raw)
        meta["idl"]["decompressed_len"] = len(raw)
        meta["idl"]["sha256_decompressed"] = hashlib.sha256(raw).hexdigest()
        meta["idl"]["top_keys"] = list(j.keys())
        meta["idl"]["metadata"] = j.get("metadata")
        meta["idl"]["version_field"] = j.get("version")
        meta["idl"]["address_field"] = j.get("address")
        meta["idl"]["n_instructions"] = len(j.get("instructions", []))
    except Exception as e:  # noqa: BLE001
        meta["idl"]["decompress_error"] = repr(e)

with open(os.path.join(out, "chain_meta.json"), "w") as f:
    json.dump(meta, f, indent=2)
print(json.dumps(meta, indent=2))
