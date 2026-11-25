// The devnet faucet route: absent unless a faucet is configured (any non-devnet
// indexer answers 404), the body and wallet are validated, the limits answer 429, and
// the rate-limit decision itself (per wallet, per IP, global).
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import { createApi } from '../src/api.js';
import { Store } from '../src/db.js';
import { DEFAULT_FAUCET, FaucetError, checkLimits } from '../src/faucet.js';
import type { QueryContext } from '../src/queries.js';

async function serve(faucet: Parameters<typeof createApi>[0]['faucet']) {
  const store = new Store(':memory:');
  const api = createApi({ q: { store, keys: {} as never, now: () => 0 } as unknown as QueryContext, faucet });
  await new Promise<void>((r) => api.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  const post = async (body: string) => {
    const r = await fetch(`${base}/v1/devnet/faucet`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return { status: r.status, json: (await r.json()) as Record<string, unknown>, methods: r.headers.get('access-control-allow-methods') };
  };
  return { post, base, close: () => new Promise<void>((r) => api.server.close(() => (store.close(), r()))) };
}

describe('POST /v1/devnet/faucet', () => {
  it('is 404 without a faucet (every cluster but devnet) and the API stays read-only', async () => {
    const s = await serve(null);
    try {
      const r = await s.post(JSON.stringify({ wallet: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' }));
      expect(r.status).toBe(404);
      expect(r.methods).toBe('GET, HEAD, OPTIONS');
      expect((await fetch(`${s.base}/v1/status`, { method: 'POST' })).status).toBe(405);
    } finally {
      await s.close();
    }
  });
  it('validates the body and passes the client IP; limits surface as 429', async () => {
    const calls: [string, string][] = [];
    const s = await serve({
      async grant(wallet: string, ip: string) {
        calls.push([wallet, ip]);
        if (calls.length > 1) throw new FaucetError(429, 'one grant per 24 h');
        return { wallet, account: 'acc', amount: '250000000', signature: 'sig', mint: 'mint' };
      },
    });
    try {
      expect((await s.post('not json')).status).toBe(400);
      expect((await s.post('{}')).status).toBe(400);
      expect((await s.post('x'.repeat(2_000))).status).toBe(413);
      const ok = await s.post(JSON.stringify({ wallet: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' }));
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ amount: '250000000', signature: 'sig' });
      expect(ok.methods).toContain('POST');
      expect(calls[0][1]).toMatch(/127\.0\.0\.1/);
      const again = await s.post(JSON.stringify({ wallet: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' }));
      expect([again.status, again.json.error]).toEqual([429, 'one grant per 24 h']);
    } finally {
      await s.close();
    }
  });
});

describe('faucet limits', () => {
  const c = { ...DEFAULT_FAUCET, perIpMax: 2, globalPerHour: 3 };
  const empty = () => ({ wallets: {} as Record<string, number>, ips: {} as Record<string, number[]>, recent: [] as number[] });
  it('one grant per wallet per day, per-IP and global caps', () => {
    const l = empty();
    expect(checkLimits(l, c, 'w1', 'ip1', 1_000)).toBeNull();
    l.wallets = { w1: 1_000 };
    l.ips = { ip1: [1_000] };
    l.recent = [1_000];
    expect(checkLimits(l, c, 'w1', 'ip9', 2_000)).toMatch(/one grant per 24 h/);
    expect(checkLimits(l, c, 'w1', 'ip9', 1_000 + 86_400)).toBeNull();
    l.ips.ip1.push(1_500);
    expect(checkLimits(l, c, 'w2', 'ip1', 2_000)).toMatch(/per address/);
    l.recent = [1_000, 1_500, 1_900];
    expect(checkLimits(l, c, 'w3', 'ip3', 2_000)).toMatch(/busy/);
    expect(checkLimits(l, c, 'w3', 'ip3', 1_000 + 3_600 + 1_000)).toBeNull();
  });
});
