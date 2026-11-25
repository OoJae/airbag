/**
 * Minimal secp256k1 ECDSA (sign with recovery id, recover, Ethereum-style
 * addresses) for the localnet oracle's throwaway guardian keys and for checking
 * real router signatures offline.
 *
 * - Curve: SEC 2 v2 §2.4.1 parameters.
 * - Nonces: RFC 6979 deterministic k (HMAC-SHA256), low-s normalised, as
 *   Wormhole guardians and Ethereum sign (the recovery id flips with s).
 * - Wormhole VAA signatures are `r ‖ s ‖ v` with v ∈ {0, 1} over
 *   keccak256(keccak256(body)) (pythnet-sdk 3.0.0 wire / wormhole-sdk vaa.rs; the
 *   receiver recovers with the `secp256k1_recover` syscall and compares the
 *   20-byte guardian key = keccak256(x ‖ y)[12..]).
 *
 * Checked in test/oracle.test.ts against the real archived router VAA
 * (spikes/oracles/fixtures/archived_payload.btc_usd.json): recovering its three
 * signatures yields guardian-set-1 keys 1, 2 and 4.
 *
 * This is test tooling. Keys signed with here are localnet throwaways and never
 * hold value.
 */
import { createHmac } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3.js';

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

type Jac = [bigint, bigint, bigint];
type Aff = { x: bigint; y: bigint } | null;

const mod = (a: bigint, m = P): bigint => {
  const r = a % m;
  return r < 0n ? r + m : r;
};

function inv(a: bigint, m = P): bigint {
  let [lo, hi, x0, x1] = [mod(a, m), m, 1n, 0n];
  while (lo > 1n) {
    const q = hi / lo;
    [hi, lo] = [lo, hi - q * lo];
    [x1, x0] = [x0, x1 - q * x0];
  }
  if (lo !== 1n) throw new Error('not invertible');
  return mod(x0, m);
}

function dbl([x, y, z]: Jac): Jac {
  if (y === 0n || z === 0n) return [0n, 1n, 0n];
  const ys = mod(y * y);
  const s = mod(4n * x * ys);
  const m = mod(3n * x * x);
  const x3 = mod(m * m - 2n * s);
  const y3 = mod(m * (s - x3) - 8n * ys * ys);
  const z3 = mod(2n * y * z);
  return [x3, y3, z3];
}

function add(p: Jac, q: Jac): Jac {
  if (p[2] === 0n) return q;
  if (q[2] === 0n) return p;
  const z1z1 = mod(p[2] * p[2]);
  const z2z2 = mod(q[2] * q[2]);
  const u1 = mod(p[0] * z2z2);
  const u2 = mod(q[0] * z1z1);
  const s1 = mod(p[1] * q[2] * z2z2);
  const s2 = mod(q[1] * p[2] * z1z1);
  if (u1 === u2) return s1 === s2 ? dbl(p) : [0n, 1n, 0n];
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const v = mod(u1 * hh);
  const x3 = mod(r * r - hhh - 2n * v);
  const y3 = mod(r * (v - x3) - s1 * hhh);
  const z3 = mod(h * p[2] * q[2]);
  return [x3, y3, z3];
}

function mul(k: bigint, pt: Jac): Jac {
  let r: Jac = [0n, 1n, 0n];
  let d = pt;
  let e = mod(k, N);
  while (e > 0n) {
    if (e & 1n) r = add(r, d);
    d = dbl(d);
    e >>= 1n;
  }
  return r;
}

function affine([x, y, z]: Jac): Aff {
  if (z === 0n) return null;
  const zi = inv(z);
  const zi2 = mod(zi * zi);
  return { x: mod(x * zi2), y: mod(y * zi2 * zi) };
}

const G: Jac = [GX, GY, 1n];

export const bytesToBig = (b: Uint8Array): bigint => (b.length ? BigInt('0x' + Buffer.from(b).toString('hex')) : 0n);
export function bigToBytes(v: bigint, len = 32): Uint8Array {
  const h = v.toString(16).padStart(len * 2, '0');
  if (h.length > len * 2) throw new Error('value too large');
  return Uint8Array.from(Buffer.from(h, 'hex'));
}

export const keccak256 = (...parts: Uint8Array[]): Uint8Array => {
  const h = keccak_256.create();
  for (const p of parts) h.update(p);
  return h.digest();
};

/** Uncompressed public key x ‖ y (64 bytes) of a 32-byte secret. */
export function publicKey(secret: Uint8Array): Uint8Array {
  const d = bytesToBig(secret);
  if (d <= 0n || d >= N) throw new Error('secret out of range');
  const q = affine(mul(d, G))!;
  const out = new Uint8Array(64);
  out.set(bigToBytes(q.x), 0);
  out.set(bigToBytes(q.y), 32);
  return out;
}

/** The 20-byte Ethereum-style address Wormhole guardian sets store. */
export function ethAddress(pub64: Uint8Array): Uint8Array {
  return keccak256(pub64).slice(12);
}

function rfc6979(secret: Uint8Array, hash: Uint8Array): Generator<bigint> {
  const x = bigToBytes(bytesToBig(secret), 32);
  const h1 = bigToBytes(mod(bytesToBig(hash), N), 32);
  let v = new Uint8Array(32).fill(1);
  let k = new Uint8Array(32).fill(0);
  const hmac = (key: Uint8Array, ...d: Uint8Array[]) => {
    const m = createHmac('sha256', key);
    for (const p of d) m.update(p);
    return new Uint8Array(m.digest());
  };
  k = hmac(k, v, Uint8Array.of(0), x, h1);
  v = hmac(k, v);
  k = hmac(k, v, Uint8Array.of(1), x, h1);
  v = hmac(k, v);
  return (function* () {
    for (;;) {
      v = hmac(k, v);
      const t = bytesToBig(v);
      if (t > 0n && t < N) yield t;
      k = hmac(k, v, Uint8Array.of(0));
      v = hmac(k, v);
    }
  })();
}

/** ECDSA over a 32-byte digest: `r ‖ s ‖ v` (65 bytes), low-s, v ∈ {0, 1}. */
export function sign(digest: Uint8Array, secret: Uint8Array): Uint8Array {
  if (digest.length !== 32) throw new Error('digest must be 32 bytes');
  const d = bytesToBig(secret);
  const z = mod(bytesToBig(digest), N);
  for (const k of rfc6979(secret, digest)) {
    const R = affine(mul(k, G));
    if (!R) continue;
    const r = mod(R.x, N);
    if (r === 0n) continue;
    let s = mod(inv(k, N) * (z + r * d), N);
    if (s === 0n) continue;
    let rec = Number(R.y & 1n) | (R.x >= N ? 2 : 0);
    if (s > N / 2n) {
      s = N - s;
      rec ^= 1;
    }
    if (rec > 1) continue; // never produced for real keys (R.x ≥ n has probability ~2^-128)
    const out = new Uint8Array(65);
    out.set(bigToBytes(r), 0);
    out.set(bigToBytes(s), 32);
    out[64] = rec;
    return out;
  }
  throw new Error('unreachable');
}

/** Public key (x ‖ y) that produced `sig65` over `digest`, or null. */
export function recover(digest: Uint8Array, sig65: Uint8Array): Uint8Array | null {
  const r = bytesToBig(sig65.slice(0, 32));
  const s = bytesToBig(sig65.slice(32, 64));
  const v = sig65[64];
  if (r <= 0n || r >= N || s <= 0n || s >= N || v > 3) return null;
  const x = v & 2 ? r + N : r;
  if (x >= P) return null;
  const alpha = mod(x * x * x + 7n);
  let y = modPow(alpha, (P + 1n) / 4n);
  if (mod(y * y) !== alpha) return null;
  if ((y & 1n) !== BigInt(v & 1)) y = P - y;
  const R: Jac = [x, y, 1n];
  const z = mod(bytesToBig(digest), N);
  const ri = inv(r, N);
  const u1 = mod(-z * ri, N);
  const u2 = mod(s * ri, N);
  const Q = affine(add(mul(u1, G), mul(u2, R)));
  if (!Q) return null;
  const out = new Uint8Array(64);
  out.set(bigToBytes(Q.x), 0);
  out.set(bigToBytes(Q.y), 32);
  return out;
}

function modPow(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  let x = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = mod(r * x, m);
    x = mod(x * x, m);
    e >>= 1n;
  }
  return r;
}
