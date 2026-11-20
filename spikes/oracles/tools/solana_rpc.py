"""Minimal, dependency-free Solana helpers for the oracle spike.

Only the Python standard library plus `requests` (already installed) is used:
- base58 encode/decode
- ed25519 "is on curve" check (same semantics as curve25519-dalek decompress)
- find_program_address (PDA derivation)
- a JSON-RPC client with retry/backoff for the public mainnet endpoint

Nothing here signs or sends transactions. All calls are read-only.
"""

from __future__ import annotations

import base64
import hashlib
import json
import time
from typing import Any, Iterable

import requests

MAINNET_RPC = "https://api.mainnet-beta.solana.com"

_B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_INDEX = {c: i for i, c in enumerate(_B58_ALPHABET)}


def b58encode(data: bytes) -> str:
    n = int.from_bytes(data, "big")
    out = ""
    while n > 0:
        n, r = divmod(n, 58)
        out = _B58_ALPHABET[r] + out
    pad = len(data) - len(data.lstrip(b"\0"))
    return "1" * pad + out


def b58decode(s: str) -> bytes:
    n = 0
    for c in s:
        n = n * 58 + _B58_INDEX[c]
    full = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\0" * pad + full


# --- ed25519 on-curve check -------------------------------------------------
_P = 2**255 - 19
_D = (-121665 * pow(121666, _P - 2, _P)) % _P


def is_on_curve(pk: bytes) -> bool:
    """True if the 32 bytes decompress to an ed25519 point.

    Mirrors curve25519-dalek CompressedEdwardsY::decompress (used by
    solana_program::Pubkey::is_on_curve): y is taken from the low 255 bits
    (not required to be canonical), and the point is valid iff
    (y^2 - 1) / (d*y^2 + 1) is a square mod p.
    """
    assert len(pk) == 32
    y = int.from_bytes(pk, "little") & ((1 << 255) - 1)
    y %= _P
    u = (y * y - 1) % _P
    v = (_D * y * y + 1) % _P
    x2 = (u * pow(v, _P - 2, _P)) % _P
    if x2 == 0:
        return True
    return pow(x2, (_P - 1) // 2, _P) == 1


def create_program_address(seeds: Iterable[bytes], program_id: bytes) -> bytes | None:
    h = hashlib.sha256()
    for s in seeds:
        assert len(s) <= 32
        h.update(s)
    h.update(program_id)
    h.update(b"ProgramDerivedAddress")
    out = h.digest()
    return None if is_on_curve(out) else out


def find_program_address(seeds: list[bytes], program_id: str) -> tuple[str, int]:
    pid = b58decode(program_id)
    for bump in range(255, -1, -1):
        addr = create_program_address(seeds + [bytes([bump])], pid)
        if addr is not None:
            return b58encode(addr), bump
    raise ValueError("no viable bump")


# --- JSON-RPC -----------------------------------------------------------------
class Rpc:
    def __init__(self, url: str = MAINNET_RPC, max_tries: int = 8, min_interval_s: float = 0.35):
        self.url = url
        self.max_tries = max_tries
        self.min_interval_s = min_interval_s
        self._last = 0.0
        self.session = requests.Session()
        self.session.headers.update({"Content-Type": "application/json", "User-Agent": "oracle-spike/0.1"})

    def call(self, method: str, params: list[Any]) -> Any:
        body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        delay = 1.0
        last_err: Exception | None = None
        for _ in range(self.max_tries):
            wait = self.min_interval_s - (time.time() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.time()
            try:
                r = self.session.post(self.url, data=json.dumps(body), timeout=30)
                if r.status_code == 429 or r.status_code >= 500:
                    raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
                j = r.json()
                if "error" in j:
                    err = j["error"]
                    # -32005 / -32429 style rate limits: retry. Anything else: raise.
                    if isinstance(err, dict) and err.get("code") in (-32005, -32429, 429):
                        raise RuntimeError(f"RPC rate limited: {err}")
                    raise RpcError(err)
                return j["result"]
            except RpcError:
                raise
            except Exception as e:  # network / rate limit
                last_err = e
                time.sleep(delay)
                delay = min(delay * 2, 16)
        raise RuntimeError(f"RPC {method} failed after retries: {last_err}")

    def get_account(self, pubkey: str, commitment: str = "confirmed", data_slice: dict | None = None) -> dict | None:
        cfg: dict[str, Any] = {"encoding": "base64", "commitment": commitment}
        if data_slice:
            cfg["dataSlice"] = data_slice
        res = self.call("getAccountInfo", [pubkey, cfg])
        v = res["value"]
        if v is None:
            return None
        data = base64.b64decode(v["data"][0])
        return {
            "pubkey": pubkey,
            "context_slot": res["context"]["slot"],
            "owner": v["owner"],
            "lamports": v["lamports"],
            "executable": v["executable"],
            "space": v.get("space", len(data)),
            "data": data,
            "data_b64": v["data"][0],
        }

    def get_multiple(self, pubkeys: list[str], commitment: str = "confirmed") -> tuple[int, list[dict | None]]:
        res = self.call("getMultipleAccounts", [pubkeys, {"encoding": "base64", "commitment": commitment}])
        out: list[dict | None] = []
        for pk, v in zip(pubkeys, res["value"]):
            if v is None:
                out.append(None)
                continue
            data = base64.b64decode(v["data"][0])
            out.append(
                {
                    "pubkey": pk,
                    "context_slot": res["context"]["slot"],
                    "owner": v["owner"],
                    "lamports": v["lamports"],
                    "executable": v["executable"],
                    "space": v.get("space", len(data)),
                    "data": data,
                    "data_b64": v["data"][0],
                }
            )
        return res["context"]["slot"], out


class RpcError(Exception):
    pass


def anchor_account_discriminator(name: str) -> bytes:
    return hashlib.sha256(f"account:{name}".encode()).digest()[:8]


def anchor_ix_discriminator(name: str) -> bytes:
    return hashlib.sha256(f"global:{name}".encode()).digest()[:8]
