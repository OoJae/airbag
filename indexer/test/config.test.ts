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
