// The JSON-RPC client with a stub fetch: rate-limited retries on 429/5xx, lossless
// big integers, the maxSupportedTransactionVersion fallback, getMultipleAccounts chunking.
import { describe, expect, it } from 'vitest';

import { HttpRpc, parseLossless } from '../src/index.js';

type Call = { method: string; params: any[] };

function stub(responder: (c: Call, n: number) => { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const f = (async (_url: string, init: { body: string }) => {
    const c = JSON.parse(init.body) as Call & { id: number };
    calls.push(c);
    const r = responder(c, calls.length);
    const text = r.raw ?? JSON.stringify({ jsonrpc: '2.0', id: c.id, ...(r.body as object) });
    return new Response(text, { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('HttpRpc', () => {
  it('retries 429 and 5xx, then succeeds; counts requests and retries', async () => {
    const { f, calls } = stub((_, n) => (n < 3 ? { status: n === 1 ? 429 : 503, body: {} } : { body: { result: 471_000_000 } }));
    const rpc = new HttpRpc({ url: 'http://rpc.invalid', rps: 1000, fetch: f });
    expect(await rpc.getSlot()).toBe(471_000_000);
    expect(calls).toHaveLength(3);
    expect(rpc.stats.retries).toBe(2);
    expect(rpc.stats.requests.getSlot).toBe(3);
  });

  it('does not retry a JSON-RPC error that is not transient', async () => {
    const { f, calls } = stub(() => ({ body: { error: { code: -32600, message: 'bad request' } } }));
    const rpc = new HttpRpc({ url: 'http://rpc.invalid', rps: 1000, fetch: f });
    await expect(rpc.getSlot()).rejects.toThrow('bad request');
    expect(calls).toHaveLength(1);
    expect(rpc.stats.errors.getSlot).toBe(1);
  });

  it('keeps integers beyond 2^53 exact', () => {
    const v = parseLossless('{"a": 18446744073709551615, "b": 12, "c": 1.5, "d": [9007199254740993]}') as Record<string, unknown>;
    expect(v).toEqual({ a: '18446744073709551615', b: 12, c: 1.5, d: ['9007199254740993'] });
  });

  it('asks for v1 transactions and falls back to 0 once when the node refuses', async () => {
    const tx = { slot: 5, blockTime: 1, transaction: { signatures: ['s'], message: { accountKeys: [], instructions: [] } }, meta: { err: null } };
    const { f, calls } = stub((c) =>
      c.params[1].maxSupportedTransactionVersion === 1 ? { body: { error: { code: -32602, message: 'Invalid params: maxSupportedTransactionVersion' } } } : { body: { result: tx } },
    );
    const rpc = new HttpRpc({ url: 'http://rpc.invalid', rps: 1000, fetch: f, maxSupportedTransactionVersion: 1 });
    expect(await rpc.getTransaction('s')).toEqual(tx);
    expect(await rpc.getTransaction('s')).toEqual(tx);
    expect(calls.map((c) => c.params[1].maxSupportedTransactionVersion)).toEqual([1, 0, 0]);
    expect(calls[0].params[1]).toMatchObject({ encoding: 'json', commitment: 'confirmed' });
  });

  it('pages getSignaturesForAddress parameters through and chunks getMultipleAccounts by 100', async () => {
    const { f, calls } = stub((c) => {
      if (c.method === 'getSignaturesForAddress') return { body: { result: [{ signature: 'x', slot: 7, err: null }] } };
      return { body: { result: { context: { slot: 9 }, value: c.params[0].map((_: string, i: number) => (i % 2 ? null : { owner: 'o', lamports: 1, data: ['AQID', 'base64'], executable: false })) } } };
    });
    const rpc = new HttpRpc({ url: 'http://rpc.invalid', rps: 1000, fetch: f, commitment: 'finalized' });
    expect(await rpc.getSignaturesForAddress('addr', { before: 'b', until: 'u', limit: 3 })).toEqual([{ signature: 'x', slot: 7, err: null }]);
    expect(calls[0].params).toEqual(['addr', { commitment: 'finalized', limit: 3, before: 'b', until: 'u' }]);
    const r = await rpc.getMultipleAccounts(Array.from({ length: 150 }, (_, i) => `a${i}`));
    expect(calls.slice(1).map((c) => c.params[0].length)).toEqual([100, 50]);
    expect(r.slot).toBe(9);
    expect(r.accounts).toHaveLength(150);
    expect(Array.from(r.accounts[0]!.data)).toEqual([1, 2, 3]);
    expect(r.accounts[1]).toBeNull();
  });
});
