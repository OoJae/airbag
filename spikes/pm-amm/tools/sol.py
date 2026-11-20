"""Minimal Solana helpers (pure Python): base58, PDA derivation, create_with_seed, RPC with backoff."""
import base64
import hashlib
import json
import time
import site
import sys
import warnings

warnings.filterwarnings("ignore")
if site.getusersitepackages() not in sys.path:
    sys.path.append(site.getusersitepackages())
import requests  # noqa: E402

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58decode(s: str) -> bytes:
    n = 0
    for c in s:
        n = n * 58 + B58.index(c)
    full = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\x00" * pad + full


def b58encode(b: bytes) -> str:
    n = int.from_bytes(b, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    pad = len(b) - len(b.lstrip(b"\x00"))
    return "1" * pad + out


# ---- ed25519 on-curve check (mirrors curve25519-dalek CompressedEdwardsY::decompress().is_some()) ----
P = 2**255 - 19
D = (-121665 * pow(121666, P - 2, P)) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def is_on_curve(pk: bytes) -> bool:
    y = int.from_bytes(pk, "little") & ((1 << 255) - 1)
    y %= P
    u = (y * y - 1) % P
    v = (D * y * y + 1) % P
    # x^2 = u / v ; check whether it has a square root
    if v == 0:
        return u == 0
    x2 = (u * pow(v, P - 2, P)) % P
    if x2 == 0:
        return True
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P == 0:
        return True
    x = (x * SQRT_M1) % P
    return (x * x - x2) % P == 0


def create_program_address(seeds, program_id: bytes):
    h = hashlib.sha256()
    for s in seeds:
        h.update(s)
    h.update(program_id)
    h.update(b"ProgramDerivedAddress")
    d = h.digest()
    if is_on_curve(d):
        return None
    return d


def find_program_address(seeds, program_id: bytes):
    for bump in range(255, -1, -1):
        a = create_program_address(list(seeds) + [bytes([bump])], program_id)
        if a is not None:
            return a, bump
    raise RuntimeError("no bump")


def create_with_seed(base: bytes, seed: str, owner: bytes) -> bytes:
    return hashlib.sha256(base + seed.encode() + owner).digest()


RPC = "https://api.mainnet-beta.solana.com"


def rpc(method, params, url=RPC, tries=8):
    delay = 1.5
    last = None
    for _ in range(tries):
        try:
            r = requests.post(
                url,
                json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
                headers={"Content-Type": "application/json", "User-Agent": "solana-spike-client/0.1"},
                timeout=60,
            )
            if r.status_code == 429 or r.status_code >= 500:
                last = f"HTTP {r.status_code}"
                time.sleep(delay)
                delay *= 2
                continue
            j = r.json()
            if "error" in j:
                last = j["error"]
                # rate-limit style errors
                if isinstance(j["error"], dict) and j["error"].get("code") in (-32429, 429, -32005):
                    time.sleep(delay)
                    delay *= 2
                    continue
                raise RuntimeError(f"RPC error: {j['error']}")
            return j["result"]
        except requests.RequestException as e:
            last = str(e)
            time.sleep(delay)
            delay *= 2
    raise RuntimeError(f"RPC failed after retries: {last}")


def get_account(pubkey: str, url=RPC):
    res = rpc("getAccountInfo", [pubkey, {"encoding": "base64", "commitment": "finalized"}], url=url)
    ctx = res["context"]
    v = res["value"]
    if v is None:
        return ctx, None
    data = base64.b64decode(v["data"][0])
    return ctx, {"owner": v["owner"], "lamports": v["lamports"], "executable": v["executable"], "data": data, "space": v.get("space")}
