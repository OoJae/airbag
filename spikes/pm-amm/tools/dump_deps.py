"""Dump dependency program ELFs from mainnet (read-only RPC). Usage: python3 -I dump_deps.py <out_dir>"""
import sys, os, struct, hashlib, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sol
out = sys.argv[1]
os.makedirs(out, exist_ok=True)

def elf_exact(elf):
    assert elf[:4] == b"\x7fELF"
    e_phoff = struct.unpack_from("<Q", elf, 0x20)[0]
    e_shoff = struct.unpack_from("<Q", elf, 0x28)[0]
    e_phentsize, e_phnum, e_shentsize, e_shnum = struct.unpack_from("<HHHH", elf, 0x36)
    m = max(e_shoff + e_shentsize * e_shnum, e_phoff + e_phentsize * e_phnum)
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        sh_type = struct.unpack_from("<I", elf, off + 4)[0]
        sh_offset, sh_size = struct.unpack_from("<QQ", elf, off + 0x18)
        if sh_type != 8:
            m = max(m, sh_offset + sh_size)
    return elf[:m], struct.unpack_from("<I", elf, 0x30)[0]

meta = {}
for name, pid in [("spl_token", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
                  ("spl_associated_token_account", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
                  ("mpl_token_metadata", "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s")]:
    ctx, acc = sol.get_account(pid)
    rec = {"program_id": pid, "owner": acc["owner"], "context_slot": ctx["slot"]}
    if acc["owner"] == "BPFLoaderUpgradeab1e11111111111111111111111":
        pd = sol.b58encode(acc["data"][4:36])
        ctx2, pacc = sol.get_account(pd)
        d = pacc["data"]
        rec.update({"programdata": pd, "last_deploy_slot": struct.unpack_from("<Q", d, 4)[0],
                    "upgrade_authority": sol.b58encode(d[13:45]) if d[12] == 1 else None,
                    "programdata_context_slot": ctx2["slot"]})
        elf = d[45:]
    else:
        elf = acc["data"]
    exact, flags = elf_exact(elf)
    rec.update({"elf_len": len(exact), "sbpf_e_flags": flags, "sha256": hashlib.sha256(exact).hexdigest(),
                "sha256_zero_trimmed": hashlib.sha256(elf.rstrip(b"\0")).hexdigest()})
    with open(os.path.join(out, name + ".so"), "wb") as f:
        f.write(exact)
    meta[name] = rec
    print(json.dumps(rec))

# ATA derivation check for the DAO fee account
ata_prog = sol.b58decode("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
tok = sol.b58decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
usdc = sol.b58decode("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
dao = sol.b58decode("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph")
ata, _ = sol.find_program_address([dao, tok, usdc], ata_prog)
ctx, a = sol.get_account(sol.b58encode(ata))
rec = {"dao": "4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph", "dao_usdc_ata": sol.b58encode(ata), "exists": a is not None, "context_slot": ctx["slot"]}
if a:
    d = a["data"]
    rec.update({"owner_program": a["owner"], "mint": sol.b58encode(d[0:32]), "token_owner": sol.b58encode(d[32:64]), "amount": struct.unpack_from("<Q", d, 64)[0]})
meta["dao_usdc_ata"] = rec
print(json.dumps(rec))
json.dump(meta, open(os.path.join(out, "deps_meta.json"), "w"), indent=2)
