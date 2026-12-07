// The devnet faucet route: absent unless a faucet is configured (any non-devnet
// indexer answers 404), the body and wallet are validated, the limits answer 429, and
// the rate-limit decision itself (per wallet, per IP, global).
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import { createApi } from '../src/api.js';
import { Store } from '../src/db.js';
import { DEFAULT_FAUCET, DevnetFaucet, FaucetError, GENESIS, checkLimits, transientRpcError } from '../src/faucet.js';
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
        return { wallet, account: 'acc', amount: '250000000', signature: 'sig', mint: 'mint', confirmed: true };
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

describe('the faucet client IP (spoof-resistant behind the proxy)', () => {
  it('trusts X-Real-IP first, then the last X-Forwarded-For hop, then the socket; ignores headers without trustProxy', async () => {
    const { clientIp } = await import('../src/api.js');
    // behind Railway's edge: X-Real-IP is the address the edge saw, a client-set XFF prefix is ignored
    expect(clientIp({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '10.0.0.2', true)).toBe('203.0.113.7');
    // no X-Real-IP: the last hop (appended by our proxy), never the client-supplied first entry
    expect(clientIp({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 198.51.100.9' }, '10.0.0.2', true)).toBe('198.51.100.9');
    expect(clientIp({ 'x-forwarded-for': ['1.1.1.1', '198.51.100.9 '] }, '10.0.0.2', true)).toBe('198.51.100.9');
    expect(clientIp({ 'x-forwarded-for': ' , ' }, '10.0.0.2', true)).toBe('10.0.0.2');
    expect(clientIp({}, '10.0.0.2', true)).toBe('10.0.0.2');
    // without trustProxy any header is client-controlled: the socket address only
    expect(clientIp({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1' }, '10.0.0.2', false)).toBe('10.0.0.2');
    expect(clientIp({}, undefined, false)).toBe('unknown');
  });

  it('a client-set X-Forwarded-For prefix does not change the IP the faucet limits by', async () => {
    const store = new Store(':memory:');
    const ips: string[] = [];
    const api = createApi({ q: { store, keys: {} as never, now: () => 0 } as unknown as QueryContext, faucet: { grant: async (_w: string, ip: string) => (ips.push(ip), { ok: true }) as never }, trustProxy: true });
    await new Promise<void>((r) => api.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    try {
      const body = JSON.stringify({ wallet: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' });
      for (const spoof of ['1.1.1.1', '2.2.2.2']) {
        const r = await fetch(`${base}/v1/devnet/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `${spoof}, 198.51.100.9` }, body });
        expect(r.status).toBe(200);
      }
      const r = await fetch(`${base}/v1/devnet/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.1.1.1, 198.51.100.9', 'x-real-ip': '203.0.113.7' }, body });
      expect(r.status).toBe(200);
      expect(ips).toEqual(['198.51.100.9', '198.51.100.9', '203.0.113.7']);
    } finally {
      await new Promise<void>((r) => api.server.close(() => (store.close(), r())));
    }
  });
});

describe('the faucet under the public RPC limits (devnet, 7 Dec 2026: every browser grant was a 502)', () => {
  const rateLimited = () => Object.assign(new Error('Solana error #8100002'), { context: { statusCode: 429 } });
  async function faucet(statuses: (() => unknown)[]) {
    const { generateKeyPairSync } = await import('node:crypto');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { getAddressDecoder } = await import('@solana/kit');
    const k = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as { d: string; x: string };
    const pub = Buffer.from(k.x, 'base64url');
    const file = join(mkdtempSync(join(tmpdir(), 'faucet-')), 'key.json');
    writeFileSync(file, JSON.stringify([...Buffer.from(k.d, 'base64url'), ...pub]));
    const mint = Buffer.alloc(82);
    mint.writeUInt32LE(1, 0);
    pub.copy(mint, 4);
    const calls: Record<string, number> = {};
    const call = (name: string, f: () => unknown) => ({
      send: async () => {
        calls[name] = (calls[name] ?? 0) + 1;
        return f();
      },
    });
    let bh = 0;
    let st = 0;
    const rpc = {
      getGenesisHash: () => call('genesis', () => GENESIS.devnet),
      getAccountInfo: () => call('account', () => ({ value: { data: [mint.toString('base64'), 'base64'] } })),
      getLatestBlockhash: () =>
        call('blockhash', () => {
          if (bh++ === 0) throw rateLimited();
          return { value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100n } };
        }),
      sendTransaction: () => call('send', () => 'sig'),
      getSignatureStatuses: () => call('statuses', () => statuses[Math.min(st++, statuses.length - 1)]()),
    };
    const slept: number[] = [];
    const store = new Store(':memory:');
    const f = new DevnetFaucet({
      rpcUrl: 'http://unused',
      mint: getAddressDecoder().decode(Buffer.alloc(32, 7)),
      store,
      cfg: { ...DEFAULT_FAUCET, keypair: file },
      now: () => 1_000,
      rpc: rpc as never,
      sleep: async (ms) => void slept.push(ms),
    });
    return { f, calls, slept };
  }
  const wallet = '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7';

  it('waits out 429s on the blockhash and on the confirmation polls, then reports the grant confirmed', async () => {
    const { f, calls, slept } = await faucet([
      () => {
        throw rateLimited();
      },
      () => {
        throw rateLimited();
      },
      () => ({ value: [{ confirmationStatus: 'confirmed', err: null }] }),
    ]);
    const r = await f.grant(wallet, '203.0.113.7');
    expect(r).toMatchObject({ wallet, amount: '250000000', confirmed: true });
    expect(calls).toMatchObject({ blockhash: 2, send: 1, statuses: 3 });
    expect(slept).toEqual([1_500, 2_000, 2_000, 2_000]);
  });

  it('a sent grant the RPC never shows confirmed returns its signature unconfirmed and keeps the slot', async () => {
    const { f } = await faucet([
      () => {
        throw rateLimited();
      },
    ]);
    const r = await f.grant(wallet, '203.0.113.7');
    expect(r).toMatchObject({ signature: expect.any(String), confirmed: false });
    await expect(f.grant(wallet, '203.0.113.8')).rejects.toMatchObject({ status: 429 });
  });

  it('a refused transaction still fails, and frees the slot', async () => {
    const { f } = await faucet([() => ({ value: [{ confirmationStatus: 'processed', err: { InstructionError: [1, 'Custom'] } }] })]);
    await expect(f.grant(wallet, '203.0.113.7')).rejects.toMatchObject({ status: 502 });
    await expect(f.grant(wallet, '203.0.113.7')).rejects.toMatchObject({ status: 502 }); // not a 429: the slot was freed
  });

  it('treats only 429 and 5xx transport errors as transient', () => {
    expect(transientRpcError(rateLimited())).toBe(true);
    expect(transientRpcError({ context: { statusCode: 503 } })).toBe(true);
    expect(transientRpcError({ context: { statusCode: 400 } })).toBe(false);
    expect(transientRpcError(new Error('x'))).toBe(false);
    expect(transientRpcError(null)).toBe(false);
  });
});
