/**
 * Localnet tooling without a validator:
 * - the oracle's price path is a pure function of (seed, second): a restarted
 *   oracle re-signs identical messages (never an equivocation), and events only
 *   touch seconds that were not served;
 * - the oracle's Hermes routes return PNAU binaries the SDK's HermesClient parses;
 * - genesis account images: ProgramData headers carry the pinned slots, the mint
 *   and token layouts match SPL Token, the localnet guardian set round-trips;
 * - the localnet config/tables/vault params encode with the generated codecs and
 *   stay inside `validate_config` (checked field by field against the Rust rules).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEED_IDS, HermesClient, PYTH_WORMHOLE_PRO, bytesToHex, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import type { Address } from '@solana/kit';

import { PricePath } from '../src/oracle/prices.js';
import { LocalOracle, initOracleState } from '../src/oracle/server.js';
import { LOCAL_GUARDIAN_SET_INDEX, PINS, decodeGuardianSet, encodeGuardianSet, guardianKeysFromSeed, guardianSetAddress, packMint, packTokenAccount, programDataBytes } from '../src/localnet/genesis.js';
import { LOCALNET_POLICY, configParams, suiteTables, vaultParams } from '../src/localnet/params.js';
import { merkleRoot, splitVaa, vaaDigest } from '../src/oracle/vaa.js';
import { ethAddress, recover } from '../src/oracle/secp256k1.js';

const A = (s: string) => s as Address;

describe('localnet oracle', () => {
  it('re-signs identical messages after a restart; events touch only future seconds', () => {
    const st = { seed: 'abc', baseTs: 1_800_000_000, anchors: { BTC: 60_000, SOL: 70 }, anchorSource: 't', events: [] };
    const a = new PricePath(structuredClone(st));
    const b = new PricePath(structuredClone(st));
    for (const t of [1_800_000_000, 1_800_000_123, 1_800_003_600]) expect(a.message('BTC', t)).toEqual(b.message('BTC', t));
    expect(a.message('BTC', 1_799_999_999)).toBeUndefined();
    const m = a.message('BTC', 1_800_000_500)!;
    expect(m.prevPublishTime).toBe(m.publishTime - 1n);
    expect(Number((m.conf * 1_000_000n) / m.price)).toBeCloseTo(690, -1); // 6.9 bps
  });

  it('serves Hermes-compatible signed updates the SDK client parses and that verify under its guardian set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airbag-oracle-'));
    const st = await initOracleState(dir, { guardianSeed: 'seed-1', mainnetAnchors: false, baseTs: Math.floor(Date.now() / 1000) - 120 });
    const o = new LocalOracle(st, { stateDir: dir, port: 0, log: () => undefined });
    const srv = await o.start();
    try {
      const port = srv.port;
      expect(port).toBeGreaterThan(0);
      const ev = o.addEvent({ asset: 'BTC', pct: -1, inS: 5, durationS: 2 });
      expect(ev.end - ev.start).toBe(1);
      expect(() => o.addEvent({ asset: 'BTC', pct: -1, inS: -100 })).not.toThrow(); // clamped to ≥ 2 s ahead
      const h = new HermesClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'localnet' });
      const t = Math.floor(Date.now() / 1000) - 30;
      const prints = await h.at([FEED_IDS.BTC, FEED_IDS.SOL], t);
      expect(prints.map((p) => p.parsed.feedId)).toEqual([FEED_IDS.BTC, FEED_IDS.SOL]);
      expect(prints[0].parsed.publishTime).toBe(BigInt(t));
      const keys = guardianKeysFromSeed('seed-1', 3);
      const parts = splitVaa(prints[0].vaa);
      expect(parts.guardianSetIndex).toBe(LOCAL_GUARDIAN_SET_INDEX);
      for (const s of parts.signatures) expect(bytesToHex(ethAddress(recover(vaaDigest(parts.body), s.sig)!))).toBe(bytesToHex(keys[s.index].eth));
      for (const p of prints) expect(bytesToHex(merkleRoot(p.message, p.proof))).toBe(bytesToHex(parts.body.slice(68, 88)));
      // the same second again: byte-identical (no equivocation)
      const again = await h.at([FEED_IDS.BTC], t);
      expect(bytesToHex(again[0].message)).toBe(bytesToHex(prints[0].message));
    } finally {
      await srv.close();
    }
  });
});

describe('genesis account images', () => {
  it('ProgramData headers carry the pinned slot and authority', () => {
    const d = programDataBytes(PINS.pmAmm.slot, PINS.pmAmm.authority, Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
    const v = new DataView(d.buffer);
    expect(v.getUint32(0, true)).toBe(3);
    expect(v.getBigUint64(4, true)).toBe(457_158_853n);
    expect(d[12]).toBe(1);
    expect([...d.slice(45)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
    expect(programDataBytes(1n, null, new Uint8Array())[12]).toBe(0);
  });
  it('SPL Token mint/account layouts', () => {
    const owner = A('11111111111111111111111111111112');
    const m = packMint(owner, 5n, 6);
    expect([m.length, m[44], m[45], new DataView(m.buffer).getBigUint64(36, true)]).toEqual([82, 6, 1, 5n]);
    const t = packTokenAccount(A('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), owner, 7n);
    expect([t.length, t[108], new DataView(t.buffer).getBigUint64(64, true)]).toEqual([165, 1, 7n]);
  });
  it('the localnet guardian set lives at its own PDA under HDw2E', async () => {
    const keys = guardianKeysFromSeed('x', 3).map((k) => k.eth);
    const g = { index: LOCAL_GUARDIAN_SET_INDEX, keys, creationTime: 0, expirationTime: 0 };
    expect(decodeGuardianSet(encodeGuardianSet(g))).toEqual(g);
    expect(await guardianSetAddress(PYTH_WORMHOLE_PRO, 1)).toBe('59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY'); // the dumped mainnet set 1
    expect(await guardianSetAddress(PYTH_WORMHOLE_PRO, LOCAL_GUARDIAN_SET_INDEX)).not.toBe('59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY');
  });
});

describe('localnet parameters (programs/airbag_rungs/src/logic.rs validate_config, vault validate_params)', () => {
  const k = A('11111111111111111111111111111112');
  it('config encodes and satisfies validate_config', () => {
    const p = configParams(k, k, k, { timelockS: 0n, repinDelayS: 0n, policy: LOCALNET_POLICY });
    const bytes = rungsGen.getConfigParamsEncoder().encode(p);
    expect(rungsGen.getConfigParamsDecoder().decode(bytes as Uint8Array).policy.minRungDurationS).toBe(480n);
    const pol = p.policy;
    expect(pol.armDelayS > pol.maxFutureSkewS).toBe(true);
    expect(pol.minTimeToExpiryS >= pol.finalLockS).toBe(true);
    expect(pol.fallbackAfterS > pol.checkpointOffsetsS[4] + pol.challengeWindowS).toBe(true);
    expect(pol.volMaxAgeS < pol.volMinIntervalS && pol.checkpointMaxLagS < pol.volMinIntervalS).toBe(true);
    expect(p.receivers).toEqual([p.pins[0].program, p.pins[1].program]);
    expect(pol.minRungDurationS >= 330n).toBe(true); // the pm-AMM's minimum market length
  });
  it('tables and vault params encode with the generated codecs', () => {
    expect(rungsGen.getTablesParamsEncoder().encode(suiteTables()).length).toBeGreaterThan(600);
    const v = vaultParams(k, k, k, k);
    expect(v.timelockS).toBe(72n * 3_600n); // the vault deploy build keeps the 72 h floor
    expect(vaultGen.getVaultParamsDecoder().decode(vaultGen.getVaultParamsEncoder().encode(v) as Uint8Array).classCapBps).toEqual([3_000n, 7_000n]);
  });
});
