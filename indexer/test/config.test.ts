// AIRBAG_PROGRAM_IDS in every form the workspace writes: the indexer's own
// `rungs=…,vault=…,claims=…`, inline JSON, and the keepers' path to a JSON file
// (scripts/localnet/.env.localnet; keepers/README.md "Localnet").
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER_IDS } from '@airbag/sdk';

import { loadConfig, parseIds } from '../src/config.js';

describe('AIRBAG_PROGRAM_IDS', () => {
  const ids = { rungs: PLACEHOLDER_IDS.rungs, vault: PLACEHOLDER_IDS.vault, claims: PLACEHOLDER_IDS.claims };
  it('accepts k=v pairs, inline JSON and a JSON file path', () => {
    expect(parseIds(`rungs=${ids.rungs},vault=${ids.vault},claims=${ids.claims}`)).toEqual(ids);
    expect(parseIds(JSON.stringify(ids))).toEqual(ids);
    const f = join(mkdtempSync(join(tmpdir(), 'airbag-ids-')), 'program-ids.json');
    writeFileSync(f, JSON.stringify(ids));
    expect(parseIds(f)).toEqual(ids);
    expect(loadConfig({ AIRBAG_PROGRAM_IDS: f }).ids).toEqual(ids);
  });
  it('still refuses malformed values', () => {
    expect(() => parseIds('/no/such/file.json')).toThrow(/expected rungs=/);
    expect(() => parseIds(`rungs=${ids.rungs}`)).toThrow(/missing vault/);
  });
});

describe('AIRBAG_DEPLOYMENT (the shared deployment manifest)', () => {
  const TEST_MINT = '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj';
  const dir = mkdtempSync(join(tmpdir(), 'airbag-dep-'));
  const f = join(dir, 'devnet.json');
  writeFileSync(f, JSON.stringify({ schema: 1, cluster: 'devnet', status: 'deployed', programs: PLACEHOLDER_IDS, usdcMint: TEST_MINT, printAccounts: {}, features: {} }));
  it('supplies program ids, the collateral mint and the cluster', () => {
    const c = loadConfig({ AIRBAG_DEPLOYMENT: f });
    expect([c.cluster, c.usdcMint, c.ids, c.deploymentPath]).toEqual(['devnet', TEST_MINT, PLACEHOLDER_IDS, f]);
    expect(loadConfig({}).cluster).toBe('localnet');
    expect(loadConfig({}).usdcMint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  });
  it('refuses contradictions', () => {
    expect(() => loadConfig({ AIRBAG_DEPLOYMENT: f, AIRBAG_CLUSTER: 'mainnet' })).toThrow(/devnet manifest/);
    expect(() => loadConfig({ AIRBAG_DEPLOYMENT: f, AIRBAG_USDC_MINT: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' })).toThrow(/contradicts/);
    expect(() => loadConfig({ AIRBAG_CLUSTER: 'moonnet' })).toThrow(/AIRBAG_CLUSTER/);
  });
});

describe('the backfill floor (default: never the whole pm-AMM history)', () => {
  const TEST_MINT = '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj';
  const dir = mkdtempSync(join(tmpdir(), 'airbag-floor-'));
  const plain = join(dir, 'devnet.json');
  const withSlot = join(dir, 'devnet-slot.json');
  const base = { schema: 1, cluster: 'devnet', status: 'deployed', programs: PLACEHOLDER_IDS, usdcMint: TEST_MINT, printAccounts: {}, features: {} };
  writeFileSync(plain, JSON.stringify(base));
  writeFileSync(withSlot, JSON.stringify({ ...base, bootstrapSlot: 431_000_123 }));

  it('AIRBAG_INDEXER_BACKFILL_MIN_SLOT, else the manifest deploy/bootstrap slot, else null (the recent window)', () => {
    expect(loadConfig({}).backfill).toMatchObject({ enabled: true, minSlot: null, recentSlots: 216_000 });
    expect(loadConfig({ AIRBAG_DEPLOYMENT: plain }).backfill.minSlot).toBeNull();
    expect(loadConfig({ AIRBAG_DEPLOYMENT: withSlot }).backfill.minSlot).toBe(431_000_123);
    expect(loadConfig({ AIRBAG_DEPLOYMENT: withSlot, AIRBAG_INDEXER_BACKFILL_MIN_SLOT: '0' }).backfill.minSlot).toBe(0); // all history, on purpose
    expect(loadConfig({ AIRBAG_INDEXER_BACKFILL_MIN_SLOT: '400000000', AIRBAG_INDEXER_BACKFILL_RECENT_SLOTS: '9000' }).backfill).toMatchObject({ minSlot: 400_000_000, recentSlots: 9_000 });
  });

  it('with no floor configured, the first cycle fixes chain slot − recentSlots and keeps it across restarts', async () => {
    const { Store } = await import('../src/db.js');
    const { Indexer } = await import('../src/ingest.js');
    const store = new Store(':memory:');
    const cfg = loadConfig({}, { backfill: { enabled: true, maxPagesPerCycle: 2, minSlot: null, recentSlots: 1_000 } });
    const mk = () => new Indexer({ store, rpc: {} as never, cfg, processor: {} as never });
    expect(mk().backfillFloor(null)).toBeNull(); // no chain slot yet: nothing is listed
    expect(mk().backfillFloor(50_000)).toBe(49_000);
    expect(mk().backfillFloor(90_000)).toBe(49_000); // fixed: a restart later does not move it
    expect(store.meta('backfill_min_slot')).toBe('49000');
    const pinned = new Indexer({ store, rpc: {} as never, cfg: loadConfig({ AIRBAG_INDEXER_BACKFILL_MIN_SLOT: '7' }), processor: {} as never });
    expect(pinned.backfillFloor(90_000)).toBe(7); // the env wins over the stored floor
    store.close();
  });
});
