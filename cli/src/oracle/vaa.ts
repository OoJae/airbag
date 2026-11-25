/**
 * Builds signed Pyth accumulator updates (Hermes `PNAU` binaries) for the
 * localnet oracle, in exactly the wire format the mainnet receiver verifies:
 *
 * - price feed message (pythnet-sdk 3.0.0 `messages.rs`, big-endian):
 *   tag 0, feed_id[32], price i64, conf u64, exponent i32, publish_time i64,
 *   prev_publish_time i64, ema_price i64, ema_conf u64 (85 B);
 * - Merkle tree over the messages (pythnet-sdk `accumulators/merkle.rs`,
 *   Keccak160 = keccak256[..20]): leaf = H(0x00 ‖ msg), node = H(0x01 ‖ min ‖ max),
 *   padded with H(0x02) to a power of two;
 * - VAA v1 (wormhole vaa.rs): version 1, guardian_set_index u32 BE, n signatures
 *   (index u8, r, s, v), body = timestamp u32, nonce u32, emitter_chain u16,
 *   emitter_address[32], sequence u64, consistency u8, payload; the payload is
 *   `AUWV` + 0 (WormholeMerkleRoot) + slot u64 + ring_size u32 + root[20]
 *   (spikes/oracles/NOTES.md §1.3: a 51 B body + a 37 B payload);
 * - signatures over keccak256(keccak256(body)).
 *
 * The emitter (chain 26, "PythnetPythnet…") and the field conventions
 * (timestamp = publish_time, sequence = 20 × seconds, prev = publish − 1) are the
 * ones observed on mainnet (NOTES §0.7) and are copied from the archived real
 * VAA by test/oracle.test.ts. Only the signer set differs: a localnet guardian
 * set whose keys this machine holds (see localnet/genesis.ts).
 */
import { type SignedPrint, encodeAccumulatorUpdate, hexToBytes, parsePriceFeedMessage } from '@airbag/sdk';

import { keccak256, sign } from './secp256k1.js';

export const PYTHNET_CHAIN = 26;
/**
 * The router-era emitter: ASCII "PythnetPythnetPythnetPythnetPyth", the receiver
 * configs' only data source (NOTES §1.1) and the emitter of the archived real VAA
 * (spikes/oracles/fixtures/archived_payload.btc_usd.json, checked in test/oracle.test.ts).
 */
export const PYTHNET_EMITTER = new TextEncoder().encode('PythnetPythnetPythnetPythnetPyth');

export interface FeedMessage {
  feedId: string; // hex
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
}

export function encodePriceFeedMessage(m: FeedMessage): Uint8Array {
  const out = new Uint8Array(85);
  const v = new DataView(out.buffer);
  out[0] = 0;
  out.set(hexToBytes(m.feedId), 1);
  v.setBigInt64(33, m.price, false);
  v.setBigUint64(41, m.conf, false);
  v.setInt32(49, m.exponent, false);
  v.setBigInt64(53, m.publishTime, false);
  v.setBigInt64(61, m.prevPublishTime, false);
  v.setBigInt64(69, m.emaPrice, false);
  v.setBigUint64(77, m.emaConf, false);
  return out;
}

const k160 = (...parts: Uint8Array[]): Uint8Array => keccak256(...parts).slice(0, 20);
const cmp = (a: Uint8Array, b: Uint8Array): number => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
export const leafHash = (msg: Uint8Array): Uint8Array => k160(Uint8Array.of(0), msg);
export const nodeHash = (a: Uint8Array, b: Uint8Array): Uint8Array => (cmp(a, b) <= 0 ? k160(Uint8Array.of(1), a, b) : k160(Uint8Array.of(1), b, a));
const nullHash = (): Uint8Array => k160(Uint8Array.of(2));

/** The root a message and its proof commit to. */
export function merkleRoot(message: Uint8Array, proof: Uint8Array[]): Uint8Array {
  let h = leafHash(message);
  for (const s of proof) h = nodeHash(h, s);
  return h;
}

/** Root and per-leaf proofs of a tree over `messages`. */
export function merkleTree(messages: Uint8Array[]): { root: Uint8Array; proofs: Uint8Array[][] } {
  let size = 1;
  while (size < messages.length) size *= 2;
  let level = messages.map(leafHash);
  while (level.length < size) level.push(nullHash());
  const proofs: Uint8Array[][] = messages.map(() => []);
  const pos = messages.map((_, i) => i);
  while (level.length > 1) {
    for (let i = 0; i < messages.length; i++) proofs[i].push(level[pos[i] ^ 1]);
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(nodeHash(level[i], level[i + 1]));
    level = next;
    for (let i = 0; i < pos.length; i++) pos[i] >>= 1;
  }
  return { root: level[0], proofs };
}

export interface VaaBody {
  timestamp: number;
  nonce: number;
  emitterChain: number;
  emitterAddress: Uint8Array;
  sequence: bigint;
  consistency: number;
  payload: Uint8Array;
}

export function encodeVaaBody(b: VaaBody): Uint8Array {
  const out = new Uint8Array(51 + b.payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, b.timestamp >>> 0, false);
  v.setUint32(4, b.nonce >>> 0, false);
  v.setUint16(8, b.emitterChain, false);
  out.set(b.emitterAddress, 10);
  v.setBigUint64(42, b.sequence, false);
  out[50] = b.consistency;
  out.set(b.payload, 51);
  return out;
}

export function merkleRootPayload(slot: bigint, ringSize: number, root: Uint8Array): Uint8Array {
  const out = new Uint8Array(37);
  const v = new DataView(out.buffer);
  out.set([0x41, 0x55, 0x57, 0x56], 0); // "AUWV"
  out[4] = 0;
  v.setBigUint64(5, slot, false);
  v.setUint32(13, ringSize, false);
  out.set(root, 17);
  return out;
}

/** The digest guardians sign: keccak256(keccak256(body)). */
export const vaaDigest = (body: Uint8Array): Uint8Array => keccak256(keccak256(body));

/** VAA bytes from a body and `(guardianIndex, secret)` signers. */
export function signVaa(guardianSetIndex: number, body: Uint8Array, signers: { index: number; secret: Uint8Array }[]): Uint8Array {
  const digest = vaaDigest(body);
  const sigs = [...signers].sort((a, b) => a.index - b.index).map((s) => ({ index: s.index, sig: sign(digest, s.secret) }));
  const out = new Uint8Array(6 + 66 * sigs.length + body.length);
  const v = new DataView(out.buffer);
  out[0] = 1;
  v.setUint32(1, guardianSetIndex >>> 0, false);
  out[5] = sigs.length;
  sigs.forEach((s, i) => {
    out[6 + 66 * i] = s.index;
    out.set(s.sig, 7 + 66 * i);
  });
  out.set(body, 6 + 66 * sigs.length);
  return out;
}

/** VAA parts (for checks): signatures and body. */
export function splitVaa(vaa: Uint8Array): { guardianSetIndex: number; signatures: { index: number; sig: Uint8Array }[]; body: Uint8Array } {
  const v = new DataView(vaa.buffer, vaa.byteOffset, vaa.byteLength);
  if (vaa[0] !== 1) throw new Error(`VAA version ${vaa[0]}`);
  const n = vaa[5];
  const signatures = [];
  for (let i = 0; i < n; i++) signatures.push({ index: vaa[6 + 66 * i], sig: vaa.slice(7 + 66 * i, 7 + 66 * i + 65) });
  return { guardianSetIndex: v.getUint32(1, false), signatures, body: vaa.slice(6 + 66 * n) };
}

export interface SignOptions {
  guardianSetIndex: number;
  signers: { index: number; secret: Uint8Array }[];
  /** Pythnet slot stamped in the root payload (informational). */
  slot?: bigint;
}

/**
 * One second of Pythnet: every message in one Merkle root, one VAA, returned as
 * a Hermes `PNAU` binary and as SignedPrints (one per message).
 */
export function signedUpdate(messages: FeedMessage[], o: SignOptions): { binary: Uint8Array; prints: SignedPrint[] } {
  if (!messages.length) throw new Error('no messages');
  const t = messages[0].publishTime;
  const encoded = messages.map(encodePriceFeedMessage);
  const { root, proofs } = merkleTree(encoded);
  const body = encodeVaaBody({
    timestamp: Number(t),
    nonce: 0,
    emitterChain: PYTHNET_CHAIN,
    emitterAddress: PYTHNET_EMITTER,
    sequence: 20n * t,
    consistency: 0,
    payload: merkleRootPayload(o.slot ?? 0n, 0, root),
  });
  const vaa = signVaa(o.guardianSetIndex, body, o.signers);
  const prints: SignedPrint[] = encoded.map((m, i) => ({ vaa, message: m, proof: proofs[i], parsed: parsePriceFeedMessage(m) }));
  return { binary: encodeAccumulatorUpdate(prints), prints };
}
