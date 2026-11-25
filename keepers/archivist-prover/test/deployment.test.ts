// AIRBAG_DEPLOYMENT (the shared deployment manifest) in the keeper config, and the
// Hermes requirement on devnet and mainnet (kit/cluster.ts assertHermesKey).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLACEHOLDER_IDS, USDC_MINT } from '@airbag/sdk';

import { HermesKeyRequired, assertHermesKey } from '../src/kit/cluster.js';
import { loadConfig } from '../src/kit/config.js';

const TEST_MINT = '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj';
const dir = mkdtempSync(join(tmpdir(), 'airbag-deployment-'));
const manifest = (cluster: string, usdcMint = TEST_MINT) => {
  const f = join(dir, `${cluster}-${usdcMint.slice(0, 4)}.json`);
  writeFileSync(f, JSON.stringify({ schema: 1, cluster, status: 'deployed', programs: PLACEHOLDER_IDS, usdcMint, printAccounts: {}, features: {} }));
  return f;
};
const load = (env: Record<string, string | undefined>, argv: string[] = ['run']) => loadConfig({ section: 'archivist', defaultStateDir: dir, argv, env }).cfg;

describe('AIRBAG_DEPLOYMENT', () => {
  it('supplies the program ids and the collateral mint, and the cluster when none is set', () => {
    const f = manifest('devnet');
    const c = load({ AIRBAG_DEPLOYMENT: f });
    expect([c.cluster, c.usdcMint, c.ids, c.deploymentPath, c.rpcUrl]).toEqual(['devnet', TEST_MINT, PLACEHOLDER_IDS, f, 'https://api.devnet.solana.com']);
    expect(c.deployment?.usdcMint).toBe(TEST_MINT);
    expect(load({ AIRBAG_DEPLOYMENT: f, AIRBAG_CLUSTER: 'devnet' }).usdcMint).toBe(TEST_MINT);
    // --deployment on the command line works too
    expect(load({}, ['run', '--deployment', f]).usdcMint).toBe(TEST_MINT);
  });
  it('without a manifest the defaults are unchanged (mainnet USDC, the Airbag ids, localnet)', () => {
    const c = load({});
    expect([c.cluster, c.usdcMint, c.ids, c.deployment]).toEqual(['localnet', USDC_MINT, PLACEHOLDER_IDS, undefined]);
    expect(load({ AIRBAG_USDC_MINT: TEST_MINT }).usdcMint).toBe(TEST_MINT);
  });
  it('refuses a manifest for another cluster, and env values that contradict it', () => {
    const f = manifest('devnet');
    expect(() => load({ AIRBAG_DEPLOYMENT: f, AIRBAG_CLUSTER: 'mainnet' })).toThrow(/devnet manifest but the cluster is mainnet/);
    expect(() => load({ AIRBAG_DEPLOYMENT: f, AIRBAG_USDC_MINT: USDC_MINT })).toThrow(/contradicts the deployment manifest/);
    expect(() => load({ AIRBAG_DEPLOYMENT: f, AIRBAG_PROGRAM_IDS: JSON.stringify({ ...PLACEHOLDER_IDS, claims: TEST_MINT }) })).toThrow(/AIRBAG_PROGRAM_IDS contradicts/);
    // agreeing values are fine
    expect(load({ AIRBAG_DEPLOYMENT: f, AIRBAG_USDC_MINT: TEST_MINT }).usdcMint).toBe(TEST_MINT);
    expect(() => load({ AIRBAG_DEPLOYMENT: join(dir, 'missing.json') })).toThrow(/no such file/);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ schema: 1, cluster: 'devnet', status: 'deployed', programs: PLACEHOLDER_IDS, usdcMint: 'nope' }));
    expect(() => load({ AIRBAG_DEPLOYMENT: bad })).toThrow(/usdcMint/);
  });
});

describe('Hermes is required on devnet and mainnet', () => {
  it('refuses run/once without a key on devnet and mainnet, with a clear message', () => {
    for (const cluster of ['devnet', 'mainnet'] as const) {
      for (const cmd of ['run', 'once']) {
        expect(() => assertHermesKey(cluster, undefined, cmd)).toThrow(HermesKeyRequired);
        expect(() => assertHermesKey(cluster, '  ', cmd)).toThrow(/without HERMES_API_KEY/);
        expect(() => assertHermesKey(cluster, 'localnet', cmd)).toThrow(/placeholder/);
        expect(() => assertHermesKey(cluster, 'k3y', cmd)).not.toThrow();
      }
      // read-only commands still work
      for (const cmd of ['status', 'plan', 'archive', 'help']) expect(() => assertHermesKey(cluster, undefined, cmd)).not.toThrow();
    }
    expect(() => assertHermesKey('devnet', undefined, 'run')).toThrow(/devnet's sponsored push feeds are hours to days stale/);
  });
  it('localnet needs no key (the localnet oracle)', () => {
    expect(() => assertHermesKey('localnet', undefined, 'run')).not.toThrow();
  });
});
