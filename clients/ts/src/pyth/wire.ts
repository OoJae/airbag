/**
 * Pyth wire formats.
 *
 * - `PriceUpdateV2` account (receiver, Borsh LE): pyth-crosschain @ de5612d4
 *   `pyth_solana_receiver_sdk/src/price_update.rs`; layout proven on 12 mainnet
 *   accounts in spikes/oracles/NOTES.md §1.2 (discriminator sha256("account:PriceUpdateV2")[..8]).
 * - Hermes "binary" updates = `AccumulatorUpdateData` (big-endian, pythnet-sdk 3.0.0
 *   `wire.rs` v1 + `wire/ser.rs`): b"PNAU", major u8, minor u8, trailing (u8 len),
 *   proof tag u8 (0 = WormholeMerkle), vaa (u16 len), updates (u8 count) of
 *   { message (u16 len), proof (u8 count × 20 B) }.
 * - `PriceFeedMessage` inside a message (big-endian, type 0): spikes/oracles/decoder/src/wire.rs
 *   `parse_wire_message`.
 * - Receiver instruction data (Borsh LE, u32 lengths): `post_update_atomic` = disc + vaa +
 *   MerklePriceUpdate + treasury_id (tests/litesvm/src/pyth.rs, tools/pyth_layout.py).
 */
import { bytesToHex } from '../wasm/codec.js';

export const PRICE_UPDATE_V2_DISCRIMINATOR = Uint8Array.from([0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd]);
/** Anchor instruction discriminators, sha256("global:<name>")[..8]. */
export const DISC = {
  postUpdateAtomic: Uint8Array.from([0x31, 0xac, 0x54, 0xc0, 0xaf, 0xb4, 0x34, 0xea]),
  postUpdate: Uint8Array.from([0x85, 0x5f, 0xcf, 0xaf, 0x0b, 0x4f, 0x76, 0x2c]),
  updatePriceFeed: Uint8Array.from([0x1c, 0x09, 0x5d, 0x96, 0x56, 0x99, 0xbc, 0x73]),
  writeEncodedVaa: Uint8Array.from([0xc7, 0xd0, 0x6e, 0xb1, 0x96, 0x4c, 0x76, 0x2a]),
};

export interface PriceFeedMessage {
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
}

export type VerificationLevel = { kind: 'Full' } | { kind: 'Partial'; numSignatures: number };

export interface PriceUpdateV2 {
  writeAuthority: Uint8Array;
  verificationLevel: VerificationLevel;
  message: PriceFeedMessage;
  postedSlot: bigint;
}

function eq(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Decodes a receiver `PriceUpdateV2` account (Full or Partial). */
export function decodePriceUpdateV2(d: Uint8Array): PriceUpdateV2 {
  if (d.length < 8 + 32 + 1 + 84 + 8 || !eq(d.subarray(0, 8), PRICE_UPDATE_V2_DISCRIMINATOR)) throw new Error('not a PriceUpdateV2 account');
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let o = 40;
  const tag = d[o++];
  let level: VerificationLevel;
  if (tag === 1) level = { kind: 'Full' };
  else if (tag === 0) level = { kind: 'Partial', numSignatures: d[o++] };
  else throw new Error(`unknown verification level ${tag}`);
  const feedId = bytesToHex(d.subarray(o, o + 32));
  o += 32;
  const message: PriceFeedMessage = {
    feedId,
    price: v.getBigInt64(o, true),
    conf: v.getBigUint64(o + 8, true),
    exponent: v.getInt32(o + 16, true),
    publishTime: v.getBigInt64(o + 20, true),
    prevPublishTime: v.getBigInt64(o + 28, true),
    emaPrice: v.getBigInt64(o + 36, true),
    emaConf: v.getBigUint64(o + 44, true),
  };
  o += 52;
  return { writeAuthority: d.slice(8, 40), verificationLevel: level, message, postedSlot: v.getBigUint64(o, true) };
}

/** Builds a `PriceUpdateV2` image (tests, simulations). */
export function encodePriceUpdateV2(u: PriceUpdateV2): Uint8Array {
  const d = new Uint8Array(134);
  const v = new DataView(d.buffer);
  d.set(PRICE_UPDATE_V2_DISCRIMINATOR, 0);
  d.set(u.writeAuthority, 8);
  let o = 40;
  if (u.verificationLevel.kind === 'Full') d[o++] = 1;
  else {
    d[o++] = 0;
    d[o++] = u.verificationLevel.numSignatures;
  }
  const m = u.message;
  for (let i = 0; i < 32; i++) d[o + i] = parseInt(m.feedId.slice(2 * i, 2 * i + 2), 16);
  o += 32;
  v.setBigInt64(o, m.price, true);
  v.setBigUint64(o + 8, m.conf, true);
  v.setInt32(o + 16, m.exponent, true);
  v.setBigInt64(o + 20, m.publishTime, true);
  v.setBigInt64(o + 28, m.prevPublishTime, true);
  v.setBigInt64(o + 36, m.emaPrice, true);
  v.setBigUint64(o + 44, m.emaConf, true);
  v.setBigUint64(o + 52, u.postedSlot, true);
  return d;
}

/** Parses a type-0 (price feed) wire message (big-endian). */
export function parsePriceFeedMessage(m: Uint8Array): PriceFeedMessage {
  if (m.length < 85 || m[0] !== 0) throw new Error('not a price feed message');
  const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
  return {
    feedId: bytesToHex(m.subarray(1, 33)),
    price: v.getBigInt64(33, false),
    conf: v.getBigUint64(41, false),
    exponent: v.getInt32(49, false),
    publishTime: v.getBigInt64(53, false),
    prevPublishTime: v.getBigInt64(61, false),
    emaPrice: v.getBigInt64(69, false),
    emaConf: v.getBigUint64(77, false),
  };
}

/** A signed print as the receiver takes it: the VAA (Merkle root) and one Merkle price update. */
export interface SignedPrint {
  vaa: Uint8Array;
  message: Uint8Array;
  proof: Uint8Array[];
  parsed: PriceFeedMessage;
}

/** Splits a Hermes binary update (`PNAU…`) into one SignedPrint per feed. */
export function parseAccumulatorUpdate(data: Uint8Array): SignedPrint[] {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (String.fromCharCode(...data.subarray(0, 4)) !== 'PNAU') throw new Error('not an accumulator update (magic PNAU)');
  if (data[4] !== 1) throw new Error(`unsupported accumulator major version ${data[4]}`);
  let o = 6;
  o += 1 + data[o]; // trailing
  if (data[o++] !== 0) throw new Error('unsupported proof type (expected WormholeMerkle)');
  const vaaLen = v.getUint16(o, false);
  o += 2;
  const vaa = data.slice(o, o + vaaLen);
  o += vaaLen;
  const n = data[o++];
  const out: SignedPrint[] = [];
  for (let i = 0; i < n; i++) {
    const ml = v.getUint16(o, false);
    o += 2;
    const message = data.slice(o, o + ml);
    o += ml;
    const np = data[o++];
    const proof: Uint8Array[] = [];
    for (let j = 0; j < np; j++) {
      proof.push(data.slice(o, o + 20));
      o += 20;
    }
    out.push({ vaa, message, proof, parsed: parsePriceFeedMessage(message) });
  }
  return out;
}

/** Guardian-set index of a VAA (big-endian u32 at bytes 1..5). */
export function vaaGuardianSetIndex(vaa: Uint8Array): number {
  return new DataView(vaa.buffer, vaa.byteOffset, vaa.byteLength).getUint32(1, false);
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Borsh MerklePriceUpdate: message (u32 len) + proof (u32 count × 20 B). */
export function encodeMerklePriceUpdate(p: Pick<SignedPrint, 'message' | 'proof'>): Uint8Array {
  return concat([u32le(p.message.length), p.message, u32le(p.proof.length), ...p.proof]);
}

/** `post_update_atomic` instruction data: disc + vaa (u32 len) + MerklePriceUpdate + treasury id. */
export function encodePostUpdateAtomicData(p: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>, treasuryId = 0): Uint8Array {
  return concat([DISC.postUpdateAtomic, u32le(p.vaa.length), p.vaa, encodeMerklePriceUpdate(p), Uint8Array.of(treasuryId)]);
}

function readMerkle(d: Uint8Array, v: DataView, o: number): { message: Uint8Array; proof: Uint8Array[]; o: number } {
  const ml = v.getUint32(o, true);
  o += 4;
  const message = d.slice(o, o + ml);
  o += ml;
  const n = v.getUint32(o, true);
  o += 4;
  const proof: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    proof.push(d.slice(o, o + 20));
    o += 20;
  }
  return { message, proof, o };
}

/** Decodes the receiver/push-oracle instruction data the ledger scrape reads (tools/pyth_layout.py). */
export function decodePythInstruction(data: Uint8Array):
  | { kind: 'post_update_atomic'; vaa: Uint8Array; message: Uint8Array; proof: Uint8Array[] }
  | { kind: 'post_update' | 'update_price_feed'; message: Uint8Array; proof: Uint8Array[] }
  | { kind: 'write_encoded_vaa'; index: number; chunk: Uint8Array }
  | null {
  if (data.length < 8) return null;
  const head = data.subarray(0, 8);
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (eq(head, DISC.postUpdateAtomic)) {
    const vl = v.getUint32(8, true);
    const vaa = data.slice(12, 12 + vl);
    const m = readMerkle(data, v, 12 + vl);
    return { kind: 'post_update_atomic', vaa, message: m.message, proof: m.proof };
  }
  if (eq(head, DISC.postUpdate) || eq(head, DISC.updatePriceFeed)) {
    const m = readMerkle(data, v, 8);
    return { kind: eq(head, DISC.postUpdate) ? 'post_update' : 'update_price_feed', message: m.message, proof: m.proof };
  }
  if (eq(head, DISC.writeEncodedVaa)) {
    const index = v.getUint32(8, true);
    const len = v.getUint32(12, true);
    return { kind: 'write_encoded_vaa', index, chunk: data.slice(16, 16 + len) };
  }
  return null;
}

/** Re-assembles a full Hermes-style accumulator update from one signed print (for archives and tests). */
export function encodeAccumulatorUpdate(prints: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>[]): Uint8Array {
  if (!prints.length) throw new Error('no prints');
  const vaa = prints[0].vaa;
  const parts: Uint8Array[] = [new TextEncoder().encode('PNAU'), Uint8Array.of(1, 0, 0, 0)];
  const l = new Uint8Array(2);
  new DataView(l.buffer).setUint16(0, vaa.length, false);
  parts.push(l, vaa, Uint8Array.of(prints.length));
  for (const p of prints) {
    const ml = new Uint8Array(2);
    new DataView(ml.buffer).setUint16(0, p.message.length, false);
    parts.push(ml, p.message, Uint8Array.of(p.proof.length), ...p.proof);
  }
  return concat(parts);
}
