"""Inspect the pm-AMM IDL stored through the Program Metadata Program (Anchor 1.x).

Usage: python3 -I pmp_decode.py <out_dir> [repo_idl_json]

Canonical metadata PDA = find_program_address([program_id, seed16("idl")], ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S)
(github.com/solana-program/program-metadata: clients/js/src/generated/pdas/canonical.ts).
Account layouts (program/src/state/{buffer,header}.rs):
  Buffer   (disc 1): disc u8 | program [32] | authority [32] | canonical u8 | seed [16] | padding [14] | data...
  Metadata (disc 2): disc u8 | program [32] | authority [32] | mutable u8 | canonical u8 | seed [16] |
                     encoding u8 | compression u8 | format u8 | data_source u8 | data_length u32 | padding [5] | data...
"""
import json
import os
import struct
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sol  # noqa: E402

PMP = "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S"
PROGRAM = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"

out = sys.argv[1]
repo_idl = sys.argv[2] if len(sys.argv) > 2 else None
os.makedirs(out, exist_ok=True)

pda, bump = sol.find_program_address([sol.b58decode(PROGRAM), b"idl".ljust(16, b"\0")], sol.b58decode(PMP))
addr = sol.b58encode(pda)
ctx, acc = sol.get_account(addr)
meta = {"canonical_idl_pda": addr, "bump": bump, "context_slot": ctx["slot"], "exists": acc is not None}
if acc:
    d = acc["data"]
    meta.update({"owner": acc["owner"], "lamports": acc["lamports"], "account_len": len(d), "discriminator": d[0]})
    if d[0] == 1:  # Buffer
        meta.update({
            "kind": "Buffer (never initialized into a Metadata account)",
            "program": sol.b58encode(d[1:33]),
            "authority": sol.b58encode(d[33:65]),
            "canonical": d[65],
            "seed": d[66:82].rstrip(b"\0").decode(),
        })
        body = d[96:]
    elif d[0] == 2:  # Metadata
        meta.update({
            "kind": "Metadata",
            "program": sol.b58encode(d[1:33]),
            "authority": sol.b58encode(d[33:65]),
            "mutable": d[65],
            "canonical": d[66],
            "seed": d[67:83].rstrip(b"\0").decode(),
            "encoding": d[83], "compression": d[84], "format": d[85], "data_source": d[86],
            "data_length": struct.unpack_from("<I", d, 87)[0],
        })
        body = d[96:96 + meta["data_length"]]
    else:
        body = b""
    meta["body_len"] = len(body)
    # stream-decode zlib until it breaks
    dec = zlib.decompressobj()
    text = b""
    err = None
    for i in range(len(body)):
        try:
            text += dec.decompress(body[i:i + 1])
        except zlib.error as e:
            err = f"zlib error at compressed byte {i}: {e}"
            break
    meta["zlib_decoded_bytes"] = len(text)
    meta["zlib_complete"] = dec.eof
    meta["zlib_error"] = err
    zero_runs = []
    run = 0
    for i, b in enumerate(body):
        if b == 0:
            run += 1
        else:
            if run >= 16:
                zero_runs.append([i - run, run])
            run = 0
    meta["zero_runs_ge16_in_body"] = zero_runs
    meta["decoded_head"] = text[:160].decode("utf8", "replace")
    with open(os.path.join(out, "pmp_idl_partial_decoded.txt"), "wb") as f:
        f.write(text)
    if repo_idl:
        r = open(repo_idl, "rb").read()
        n = 0
        while n < min(len(r), len(text)) and r[n] == text[n]:
            n += 1
        meta["matches_repo_idl_prefix_bytes"] = n
        meta["onchain_next_ix_after_divergence"] = text[n:n + 120].decode("utf8", "replace")
        meta["repo_next_ix_after_divergence"] = r[n:n + 120].decode("utf8", "replace")
with open(os.path.join(out, "pmp_idl_meta.json"), "w") as f:
    json.dump(meta, f, indent=2)
print(json.dumps(meta, indent=2))
