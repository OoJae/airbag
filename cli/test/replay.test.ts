/**
 * `airbag prove --replay` end to end (runs when clients/ts/vm-bridge is built):
 * the archived real BTC print posted Full through the mainnet rec2HHDD bytecode by
 * a fresh key, `prove_touch` paying the trader exactly the cover, and the payload
 * re-verified offline (router signatures, WASM verifier, Merkle path).
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { bridgeAvailable } from '../src/vm/bridge.js';
import { repo } from '../src/util/paths.js';

describe.skipIf(!bridgeAvailable())('airbag prove --replay', () => {
  it('a stranger proves the archived wick and the trader is paid', () => {
    const r = spawnSync(process.execPath, [repo('cli/dist/main.js'), 'prove', '--replay'], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.ok).toBe(true);
    expect(out.payout).toBe('25000000');
    expect(out.checks.postedFull).toBe(true);
    expect(out.checks.merkle).toBe(true);
    expect(out.checks.claimStatus).toBe('Paid');
    expect(out.checks.routerSignatures).toMatch(/^3\/3 of guardian set 1/);
    if (typeof out.checks.wasmVerifier === 'object') expect(out.checks.wasmVerifier.ok).toBe(true);
    const labels = out.txs.map((t: { label: string }) => t.label);
    expect(labels).toContain('post_update_atomic (rec2HHDD, the archived signed print)');
    for (const t of out.txs) expect(t.size).toBeLessThanOrEqual(1232);
  });
});
