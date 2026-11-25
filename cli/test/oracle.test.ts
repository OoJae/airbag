/**
 * The localnet oracle's wire format against the REAL archived router VAA
 * (spikes/oracles/fixtures/archived_payload.btc_usd.json, mainnet tx t1LDvJFt…):
 * - the Merkle rules reproduce the VAA's root from the real message + proof;
 * - secp256k1 recovery over keccak256(keccak256(body)) yields guardian-set-1
 *   keys (spikes/oracles/replay/state/accounts/59LY6jV5….json) for the three
 *   signer indices;
 * - our own signer/merkle tree round-trips through the SDK parser.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FEED_IDS, bytesToHex, hexToBytes, parseAccumulatorUpdate } from '@airbag/sdk';

import { encodePriceFeedMessage, merkleRoot, merkleTree, signedUpdate, splitVaa, vaaDigest, PYTHNET_EMITTER } from '../src/oracle/vaa.js';
import { ethAddress, publicKey, recover, sign } from '../src/oracle/secp256k1.js';
import { decodeGuardianSet, encodeGuardianSet, guardianKeysFromSeed } from '../src/localnet/genesis.js';
import { repo } from '../src/util/paths.js';

const archived = JSON.parse(readFileSync(repo('spikes/oracles/fixtures/archived_payload.btc_usd.json'), 'utf8'));
const gsJson = JSON.parse(readFileSync(repo('spikes/oracles/replay/state/accounts/59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY.json'), 'utf8'));

describe('localnet oracle wire format', () => {
  const vaa = hexToBytes(archived.vaa_hex);
  const parts = splitVaa(vaa);

  it('reproduces the archived VAA Merkle root and emitter', () => {
    const msg = hexToBytes(archived.merkle_price_update.message_hex);
    const proof = (archived.merkle_price_update.proof as string[]).map(hexToBytes);
    const root = parts.body.slice(51 + 17, 51 + 37);
    expect(bytesToHex(merkleRoot(msg, proof))).toBe(bytesToHex(root));
    expect(bytesToHex(parts.body.slice(10, 42))).toBe(bytesToHex(PYTHNET_EMITTER));
    // the message encoder is the inverse of the SDK parser on the real message
    const p = parseAccumulatorUpdate(
      Uint8Array.from([...new TextEncoder().encode('PNAU'), 1, 0, 0, 0, vaa.length >> 8, vaa.length & 255, ...vaa, 1, 0, 85, ...msg, proof.length, ...proof.flatMap((x) => [...x])]),
    )[0];
    expect(bytesToHex(encodePriceFeedMessage(p.parsed))).toBe(bytesToHex(msg));
  });

  it('recovers guardian-set-1 router keys from the real signatures', () => {
    const gs = decodeGuardianSet(Buffer.from(gsJson.data_base64, 'base64'));
    expect(gs.index).toBe(1);
    expect(gs.keys.length).toBe(5);
    const digest = vaaDigest(parts.body);
    expect(parts.signatures.map((s) => s.index)).toEqual([1, 2, 4]);
    for (const s of parts.signatures) {
      const pub = recover(digest, s.sig);
      expect(pub).not.toBeNull();
      expect(bytesToHex(ethAddress(pub!))).toBe(bytesToHex(gs.keys[s.index]));
    }
    // the account layout round-trips byte for byte
    expect(bytesToHex(encodeGuardianSet(gs))).toBe(bytesToHex(Buffer.from(gsJson.data_base64, 'base64')));
  });

  it('signs low-s, recoverable signatures', () => {
    const keys = guardianKeysFromSeed('test-seed', 3);
    const d = vaaDigest(Uint8Array.of(1, 2, 3));
    for (const k of keys) {
      const sig = sign(d, k.secret);
      expect(sig[64]).toBeLessThan(2);
      expect(BigInt('0x' + bytesToHex(sig.slice(32, 64)))).toBeLessThan(0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n + 1n);
      expect(bytesToHex(ethAddress(recover(d, sig)!))).toBe(bytesToHex(ethAddress(publicKey(k.secret))));
      expect(bytesToHex(k.eth)).toBe(bytesToHex(ethAddress(publicKey(k.secret))));
    }
  });

  it('builds a multi-feed update the SDK parses, with valid proofs', () => {
    const keys = guardianKeysFromSeed('test-seed', 3);
    const msgs = (['BTC', 'SOL', 'ETH'] as const).map((a, i) => ({
      feedId: FEED_IDS[a],
      price: 100n + BigInt(i),
      conf: 1n,
      exponent: -8,
      publishTime: 1_800_000_000n,
      prevPublishTime: 1_799_999_999n,
      emaPrice: 100n,
      emaConf: 1n,
    }));
    const u = signedUpdate(msgs, { guardianSetIndex: 77, signers: keys.map((k, index) => ({ index, secret: k.secret })) });
    const prints = parseAccumulatorUpdate(u.binary);
    expect(prints.length).toBe(3);
    const body = splitVaa(prints[0].vaa).body;
    const root = body.slice(51 + 17, 51 + 37);
    for (const p of prints) expect(bytesToHex(merkleRoot(p.message, p.proof))).toBe(bytesToHex(root));
    expect(prints.map((p) => p.parsed.price)).toEqual([100n, 101n, 102n]);
    const { root: r2 } = merkleTree(prints.map((p) => p.message));
    expect(bytesToHex(r2)).toBe(bytesToHex(root));
    for (const s of splitVaa(prints[0].vaa).signatures) expect(bytesToHex(ethAddress(recover(vaaDigest(body), s.sig)!))).toBe(bytesToHex(keys[s.index].eth));
  });
});
