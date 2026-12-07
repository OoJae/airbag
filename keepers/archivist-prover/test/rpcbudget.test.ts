import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { MethodBudget, budgetedTransport, matchesGpaFilters, parseRpcLimits, rpcBudgetFromEnv } from '../src/kit/index.js';

describe('rpc budgets (shared public RPC, docs/DEVNET.md §9.1)', () => {
  it('parses method=calls lists and refuses bad entries', () => {
    expect(parseRpcLimits(undefined)).toBeUndefined();
    expect(parseRpcLimits(' ')).toBeUndefined();
    expect(parseRpcLimits('getProgramAccounts=4, getSignatureStatuses=3,*=20')).toEqual({ getProgramAccounts: 4, getSignatureStatuses: 3, '*': 20 });
    expect(() => parseRpcLimits('getProgramAccounts=0')).toThrow(/bad entry/);
    expect(() => parseRpcLimits('getProgramAccounts')).toThrow(/bad entry/);
    expect(() => parseRpcLimits('a=1=2')).toThrow(/bad entry/);
    expect(rpcBudgetFromEnv({})).toBeUndefined();
    expect(rpcBudgetFromEnv({ AIRBAG_RPC_LIMITS: '*=5', AIRBAG_RPC_WINDOW_MS: '5000' })?.windowMs).toBe(5000);
    expect(() => rpcBudgetFromEnv({ AIRBAG_RPC_LIMITS: '*=5', AIRBAG_RPC_WINDOW_MS: '10' })).toThrow(/WINDOW/);
  });

  it('holds each method to its calls per window, queueing the excess', async () => {
    let t = 0;
    const waits: number[] = [];
    const b = new MethodBudget(
      { limits: { getProgramAccounts: 2, '*': 3 }, windowMs: 1000, retries429: 0, backoffMs: 0, maxBackoffMs: 0 },
      () => t,
      async (ms) => {
        waits.push(ms);
        t += ms;
      },
    );
    await b.take('getProgramAccounts');
    t += 100;
    await b.take('getProgramAccounts');
    expect(b.delay('getProgramAccounts')).toBe(901); // the first call leaves the window at t = 1000
    await b.take('getProgramAccounts');
    expect(t).toBe(1001);
    expect(waits).toEqual([901]);
    // other methods have their own counters ('*' applies per method)
    expect(b.delay('getMultipleAccounts')).toBe(0);
    for (let i = 0; i < 3; i++) await b.take('getMultipleAccounts');
    expect(b.delay('getMultipleAccounts')).toBeGreaterThan(0);
    expect(b.inWindow()).toEqual({ getProgramAccounts: 2, getMultipleAccounts: 3 });
  });

  it('a method with no entry and no "*" is unlimited; a pause holds every method', async () => {
    let t = 0;
    const b = new MethodBudget({ limits: { getProgramAccounts: 1 }, windowMs: 1000, retries429: 0, backoffMs: 0, maxBackoffMs: 0 }, () => t, async (ms) => void (t += ms));
    for (let i = 0; i < 50; i++) await b.take('getSlot');
    expect(t).toBe(0);
    b.pause(2500);
    expect(b.delay('getSlot')).toBe(2500);
    await b.take('getSlot');
    expect(t).toBe(2500);
  });

  it('filters cached accounts locally like the RPC (memcmp, dataSize)', () => {
    const d = Uint8Array.from([1, 2, 3, 4, 5]);
    expect(matchesGpaFilters(d, [{ memcmp: { offset: 0, bytes: Uint8Array.of(1, 2) } }])).toBe(true);
    expect(matchesGpaFilters(d, [{ memcmp: { offset: 3, bytes: Uint8Array.of(4, 5) } }, { dataSize: 5 }])).toBe(true);
    expect(matchesGpaFilters(d, [{ memcmp: { offset: 3, bytes: Uint8Array.of(4, 6) } }])).toBe(false);
    expect(matchesGpaFilters(d, [{ memcmp: { offset: 4, bytes: Uint8Array.of(5, 6) } }])).toBe(false); // past the end
    expect(matchesGpaFilters(d, [{ dataSize: 4 }])).toBe(false);
  });

  it('retries a call answered 429 after pausing, over real HTTP', async () => {
    let n = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        n++;
        const id = (JSON.parse(body) as { id: unknown }).id;
        if (n === 1) {
          res.writeHead(429, { 'retry-after': '1' }).end('');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: 42 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const tr = budgetedTransport(url, { limits: { '*': 100 }, windowMs: 1000, retries429: 2, backoffMs: 20, maxBackoffMs: 40 });
      const t0 = Date.now();
      const r = (await tr({ payload: { jsonrpc: '2.0', id: 1, method: 'getSlot', params: [] } })) as { result: bigint };
      expect(r.result).toBe(42n); // Kit parses integers as bigint
      expect(n).toBe(2);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
      // past its retries the 429 is thrown
      n = 0;
      const once = budgetedTransport(url + '/', { limits: { '*': 100 }, windowMs: 1000, retries429: 0, backoffMs: 1, maxBackoffMs: 1 });
      await expect(once({ payload: { jsonrpc: '2.0', id: 2, method: 'getSlot', params: [] } })).rejects.toThrow();
    } finally {
      server.close();
    }
  });
});
