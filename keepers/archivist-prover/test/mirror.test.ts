// The Hermes-free mirror (kit/mirror.ts, kit/mirror-relay.ts): the parser on one real
// mainnet push round (2026-12-06, publish_time 1796584160: the BTC post, the SOL post that
// carries the VAA, the EncodedVaa creation that writes its byte 0), keccak/Merkle, the VAA
// re-assembly, dedupe, fan-out, the RPC back-off, the relay, the intake wiring, config and
// the devnet Hermes waiver.
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, address } from '@solana/kit';
import { FEED_IDS, PYTH_PUSH_ORACLE_PRO, PYTH_RECEIVER_PRO, decodePriceUpdateV2 } from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { HermesKeyRequired, assertHermesKey } from '../src/kit/cluster.js';
import { loadConfig } from '../src/kit/config.js';
import { Logger, MemorySink } from '../src/kit/log.js';
import { Registry } from '../src/kit/metrics.js';
import {
  type Clock,
  GentleRpc,
  type JsonPostTransaction,
  type MirrorSource,
  type MirroredPrint,
  PrintMirror,
  assembleVaa,
  keccak256,
  merkleRoot,
  mirrorFeedAccount,
  parsePostTransaction,
  printConsistent,
  summarize,
  vaaMerkleRoot,
} from '../src/kit/mirror.js';
import { RelayMirror, fromWire, serveMirror, toWire } from '../src/kit/mirror-relay.js';
import { PrintIntake } from '../src/kit/prints.js';

const FX = new URL('./fixtures/mirror/', import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, FX), 'utf8'));
const TXS: Record<string, JsonPostTransaction> = Object.fromEntries(
  readdirSync(FX)
    .filter((f) => f.startsWith('tx_'))
    .map((f) => [f.slice(3, -5), json(f)]),
);
const sigOf = (prefix: string) => Object.keys(TXS).find((s) => s.startsWith(prefix))!;
const BTC_TX = sigOf('QToTkbEB'); // update_price_feed BTC (+ another feed), citing the round's EncodedVaa
const SOL_TX = sigOf('mGEgUXV8'); // write_encoded_vaa(offset 1, 291 B) + verify + update_price_feed SOL
const INIT_TX = sigOf('Sj9ivUnQ'); // EncodedVaa creation + write_encoded_vaa(offset 0, 1 B)
const ACCOUNTS = json('push_accounts_1796584160.json');
const SLOT = 478_294_291;
const PUB = 1_796_584_160n;
const BTC_PUSH = address('APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5');
const SOL_PUSH = address('7AviUf9nL62mcxNbQGKm4nKDQnPjswo6c5MX4D57HmyE');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function fakeClock(start = Number(PUB) * 1000 + 2_000): Clock & { t: number } {
  const c = {
    t: start,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += Math.max(0, ms);
    },
  };
  return c;
}

/** A fetch that answers JSON-RPC from `handler` (or a Response for HTTP errors) and logs every call. */
function fakeFetch(handler: (method: string, params: unknown[]) => unknown | Response) {
  const calls: { method: string; params: unknown[] }[] = [];
  const f = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ method: body.method, params: body.params });
    const r = handler(body.method, body.params);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: r }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

/** Mainnet as it looked for the round: the two push accounts, their signatures, the EncodedVaa's history. */
function mainnet(o: { btcSigs?: string[]; solSigs?: string[]; evSigs?: string[] } = {}) {
  const ev = parsePostTransaction(TXS[BTC_TX], BTC_TX).updates[0].encodedVaa!;
  const sigs = (list: string[]) => list.map((signature) => ({ signature, slot: SLOT, err: null }));
  return fakeFetch((method, params) => {
    if (method === 'getMultipleAccounts') {
      const want = params[0] as string[];
      return { context: ACCOUNTS.context, value: want.map((a) => ACCOUNTS.value[a === BTC_PUSH ? 0 : 1]) };
    }
    if (method === 'getSignaturesForAddress') {
      if (params[0] === BTC_PUSH) return sigs(o.btcSigs ?? [BTC_TX]);
      if (params[0] === SOL_PUSH) return sigs(o.solSigs ?? [SOL_TX, INIT_TX]);
      if (params[0] === ev) return sigs(o.evSigs ?? [BTC_TX, SOL_TX, INIT_TX]);
      return [];
    }
    if (method === 'getTransaction') return TXS[params[0] as string] ?? null;
    throw new Error(`unexpected ${method}`);
  });
}

function roundPrints(): Record<'BTC' | 'SOL', MirroredPrint> {
  const chunks = new Map<number, Uint8Array>();
  for (const s of [SOL_TX, INIT_TX]) for (const m of parsePostTransaction(TXS[s], s).chunks.values()) for (const [k, v] of m) chunks.set(k, v);
  const vaa = assembleVaa(chunks)!;
  const pick = (sig: string, feed: string) => parsePostTransaction(TXS[sig], sig).updates.find((u) => u.parsed.feedId === feed)!;
  const mk = (asset: 'BTC' | 'SOL', sig: string, account: Address): MirroredPrint => {
    const u = pick(sig, FEED_IDS[asset]);
    return { vaa, message: u.message, proof: u.proof, parsed: u.parsed, asset, signature: sig, slot: BigInt(SLOT), account, detectedMs: 1, postableMs: 2 };
  };
  return { BTC: mk('BTC', BTC_TX, BTC_PUSH), SOL: mk('SOL', SOL_TX, SOL_PUSH) };
}

describe('keccak-256 and the Merkle path', () => {
  it('matches the reference vectors (empty, "abc", one and more than one 136 B block)', () => {
    expect(hex(keccak256(new Uint8Array(0)))).toBe('c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
    expect(hex(keccak256(new TextEncoder().encode('abc')))).toBe('4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
    expect(hex(keccak256(new Uint8Array(136).fill(0x61)))).toBe('a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e');
    const m = new Uint8Array(200).map((_, i) => (i * 31 + 7) & 255);
    expect(hex(keccak256(m))).toBe('af34d36e1e9eb18df4a79a5a8304300700d164014a5d6400438116dfc1d9db28');
    // parts hash like their concatenation
    expect(hex(keccak256(m.slice(0, 77), m.slice(77)))).toBe(hex(keccak256(m)));
  });
});

describe('parsing a real mainnet push round', () => {
  it('reads both push accounts as Full PriceUpdateV2 at the posting slot', async () => {
    expect(await mirrorFeedAccount(FEED_IDS.BTC)).toBe(BTC_PUSH);
    expect(await mirrorFeedAccount(FEED_IDS.SOL)).toBe(SOL_PUSH);
    for (const [i, feed] of [FEED_IDS.BTC, FEED_IDS.SOL].entries()) {
      const d = new Uint8Array(Buffer.from(ACCOUNTS.value[i].data[0], 'base64'));
      expect(d[40]).toBe(1); // verification level byte: 1 = Full, message at 41
      const u = decodePriceUpdateV2(d);
      expect(u.verificationLevel.kind).toBe('Full');
      expect(u.message.feedId).toBe(feed);
      expect(u.message.publishTime).toBe(PUB);
      expect(u.message.prevPublishTime).toBe(PUB - 1n); // the router cadence: never a 60 s grid crossing at ≡ 4 (mod 5)
      expect(u.postedSlot).toBe(BigInt(SLOT));
      expect(ACCOUNTS.value[i].owner).toBe(PYTH_RECEIVER_PRO);
    }
  });

  it('takes the BTC update, its proof, the EncodedVaa it cites and the account it writes', () => {
    const p = parsePostTransaction(TXS[BTC_TX], BTC_TX);
    expect(p.slot).toBe(BigInt(SLOT));
    expect(p.chunks.size).toBe(0); // the VAA is not in this transaction
    const outer = p.updates.filter((u) => u.kind === 'update_price_feed');
    expect(outer).toHaveLength(2);
    const btc = outer.find((u) => u.parsed.feedId === FEED_IDS.BTC)!;
    expect(btc.program).toBe(PYTH_PUSH_ORACLE_PRO);
    expect(btc.priceAccount).toBe(BTC_PUSH);
    expect(btc.parsed.publishTime).toBe(PUB);
    expect(btc.proof.length).toBeGreaterThan(0);
    // the receiver CPI (post_update) carries the same message and EncodedVaa
    const inner = p.updates.find((u) => u.kind === 'post_update' && u.parsed.feedId === FEED_IDS.BTC)!;
    expect(hex(inner.message)).toBe(hex(btc.message));
    expect(inner.encodedVaa).toBe(btc.encodedVaa);
  });

  it('re-assembles the VAA from its two writes (byte 0 at creation, the rest with the SOL post)', () => {
    const sol = parsePostTransaction(TXS[SOL_TX], SOL_TX);
    const init = parsePostTransaction(TXS[INIT_TX], INIT_TX);
    const ev = parsePostTransaction(TXS[BTC_TX], BTC_TX).updates[0].encodedVaa!;
    expect([...sol.chunks.keys()]).toEqual([ev]);
    expect([...sol.chunks.get(ev)!.keys()]).toEqual([1]);
    expect(sol.chunks.get(ev)!.get(1)!.length).toBe(291);
    expect(init.chunks.get(ev)!.get(0)).toEqual(Uint8Array.of(1));
    const both = new Map([...init.chunks.get(ev)!, ...sol.chunks.get(ev)!]);
    const vaa = assembleVaa(both)!;
    expect(vaa.length).toBe(292); // 6 + 3 signatures · 66 + 51 + 37
    expect(vaa[5]).toBe(3);
    expect(vaaMerkleRoot(vaa)).toHaveLength(20);
    // without the creation transaction, byte 0 is the VAA version
    expect(hex(assembleVaa(sol.chunks.get(ev)!)!)).toBe(hex(vaa));
    // incomplete or foreign bytes are not a VAA
    expect(assembleVaa(init.chunks.get(ev)!)).toBeUndefined();
    expect(assembleVaa(new Map([[1, sol.chunks.get(ev)!.get(1)!.slice(0, 200)]]))).toBeUndefined();
    expect(vaaMerkleRoot(vaa.slice(0, 291))).toBeUndefined();
  });

  it('BTC and SOL hash to the VAA root; a changed proof or message does not', () => {
    const { BTC, SOL } = roundPrints();
    for (const p of [BTC, SOL]) {
      expect(printConsistent(p)).toBe(true);
      expect(hex(merkleRoot(p.message, p.proof))).toBe(hex(vaaMerkleRoot(p.vaa)!));
    }
    const proof = BTC.proof.map((x) => x.slice());
    proof[0][0] ^= 1;
    expect(printConsistent({ ...BTC, proof })).toBe(false);
    const message = BTC.message.slice();
    message[40] ^= 1;
    expect(printConsistent({ ...BTC, message })).toBe(false);
    expect(printConsistent({ ...BTC, proof: SOL.proof })).toBe(false);
  });

  it('ignores failed transactions', () => {
    const t = structuredClone(TXS[SOL_TX]);
    t.meta!.err = { InstructionError: [1, { Custom: 1 }] };
    const p = parsePostTransaction(t, SOL_TX);
    expect(p.updates).toHaveLength(0);
    expect(p.chunks.size).toBe(0);
  });
});

describe('PrintMirror', () => {
  it('resolves a new publish time to a re-postable print per asset with 5 requests, once', async () => {
    const { f, calls } = mainnet();
    const clock = fakeClock();
    const m = new PrintMirror({ assets: ['BTC', 'SOL'], rpcUrl: 'http://mainnet' }, undefined, { fetch: f, clock });
    const got: MirroredPrint[] = [];
    m.onPrint((p) => got.push(p));
    const ps = await m.pollOnce();
    expect(ps.map((p) => p.asset).sort()).toEqual(['BTC', 'SOL']);
    expect(got).toHaveLength(2);
    for (const p of ps) {
      expect(p.parsed.publishTime).toBe(PUB);
      expect(p.slot).toBe(BigInt(SLOT));
      expect(printConsistent(p)).toBe(true);
      expect(p.initial).toBe(true); // already on the account at start: out of the latency stats
    }
    expect(ps.find((p) => p.asset === 'BTC')!.signature).toBe(BTC_TX);
    expect(ps.find((p) => p.asset === 'SOL')!.signature).toBe(SOL_TX);
    // the VAA came from the SOL post fetched for SOL: no EncodedVaa history lookup
    expect(calls.map((c) => c.method).sort()).toEqual(['getMultipleAccounts', 'getSignaturesForAddress', 'getSignaturesForAddress', 'getTransaction', 'getTransaction']);
    // the same account content again: nothing new, one request
    expect(await m.pollOnce()).toEqual([]);
    expect(calls).toHaveLength(6);
    expect(got).toHaveLength(2);
    expect(m.latest('BTC')!.parsed.publishTime).toBe(PUB);
    const st = m.stats();
    expect(st.prints).toEqual({ BTC: 1, SOL: 1 });
    expect(st.totalRequests).toBe(6);
    expect(st.latencyMs.n).toBe(0);
  });

  it('dedupes across the poll and the websocket, and fans out to every listener even if one throws', async () => {
    const { f } = mainnet();
    const m = new PrintMirror({ assets: ['BTC', 'SOL'], rpcUrl: 'http://mainnet' }, undefined, { fetch: f, clock: fakeClock() });
    const a: string[] = [];
    const b: string[] = [];
    m.onPrint(() => {
      throw new Error('a broken listener');
    });
    m.onPrint((p) => a.push(p.asset));
    const off = m.onPrint((p) => b.push(p.asset));
    await m.pollOnce();
    expect(a.sort()).toEqual(['BTC', 'SOL']);
    expect(b.sort()).toEqual(['BTC', 'SOL']);
    const data = new Uint8Array(Buffer.from(ACCOUNTS.value[0].data[0], 'base64'));
    expect(m.ingest('BTC', BTC_PUSH, data, 'ws')).toBeUndefined(); // same publish time from the websocket
    off();
  });

  it('finds the VAA through the EncodedVaa account when the asset’s own post does not carry it', async () => {
    const { f, calls } = mainnet();
    const m = new PrintMirror({ assets: ['BTC'], rpcUrl: 'http://mainnet' }, undefined, { fetch: f, clock: fakeClock() });
    const [p] = await m.pollOnce();
    expect(p.asset).toBe('BTC');
    expect(printConsistent(p)).toBe(true);
    const ev = parsePostTransaction(TXS[BTC_TX], BTC_TX).updates[0].encodedVaa!;
    expect(calls.filter((c) => c.method === 'getSignaturesForAddress').map((c) => c.params[0])).toEqual([BTC_PUSH, ev]);
    // oldest first: the creation (byte 0), then the SOL post (the rest): complete, the BTC post is never re-read
    expect(calls.filter((c) => c.method === 'getTransaction').map((c) => c.params[0])).toEqual([BTC_TX, INIT_TX, SOL_TX]);
  });

  it('gives up on a print whose posting transaction cannot be found, without emitting', async () => {
    const { f } = mainnet({ btcSigs: [], solSigs: [SOL_TX, INIT_TX] });
    const lines: string[] = [];
    const m = new PrintMirror({ assets: ['BTC', 'SOL'], rpcUrl: 'http://mainnet' }, (_l, msg) => lines.push(msg), { fetch: f, clock: fakeClock() });
    const ps = await m.pollOnce();
    expect(ps.map((p) => p.asset)).toEqual(['SOL']);
    expect(m.stats().failed).toBe(1);
    expect(lines).toContain('mirror: could not resolve a print');
  });

  it('times latency from the publish time, leaving out the first print', async () => {
    expect(summarize([5, 1, 3, 2, 4, 6, 7, 8, 9, 10])).toEqual({ n: 10, p50: 5, p90: 9, max: 10 });
    expect(summarize([])).toEqual({ n: 0, p50: null, p90: null, max: null });
  });
});

describe('GentleRpc', () => {
  it('backs off on HTTP 429 and retries, then resets', async () => {
    let n = 0;
    const { f, calls } = fakeFetch(() => (n++ < 2 ? new Response('slow down', { status: 429 }) : 7));
    const clock = fakeClock(0);
    const rpc = new GentleRpc({ url: 'http://x', backoffMs: [1_000, 8_000] }, f, clock);
    expect(await rpc.call<number>('getSlot', [])).toBe(7);
    expect(calls).toHaveLength(3);
    expect(rpc.counts.rateLimited).toBe(2);
    expect(clock.t).toBeGreaterThanOrEqual(3_000); // 1 s, then 2 s
  });

  it('gives up after maxRetries 429s with a clear error', async () => {
    const { f } = fakeFetch(() => new Response('', { status: 429 }));
    const rpc = new GentleRpc({ url: 'http://x', maxRetries: 1 }, f, fakeClock(0));
    await expect(rpc.call('getSlot', [])).rejects.toThrow(/429/);
  });

  it('keeps to the token bucket: 9 requests at 3/s with a burst of 3 take ≥ 2 s', async () => {
    const { f } = fakeFetch(() => 1);
    const clock = fakeClock(0);
    const rpc = new GentleRpc({ url: 'http://x', maxRps: 3, burst: 3 }, f, clock);
    await Promise.all(Array.from({ length: 9 }, () => rpc.call('getSlot', [])));
    expect(clock.t).toBeGreaterThanOrEqual(1_990);
    expect(rpc.counts.total).toBe(9);
  });

  it('hedges a slow request once: the first answer wins, the slow one is cancelled', async () => {
    let n = 0;
    const aborted: boolean[] = [];
    const f = (async (_u: unknown, init?: { signal?: AbortSignal; body?: unknown }) => {
      const i = n++;
      const body = JSON.parse(String(init?.body));
      if (i === 0) {
        // the first never answers until aborted
        return new Promise<Response>((_r, rej) => init?.signal?.addEventListener('abort', () => (aborted.push(true), rej(new Error('aborted')))));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'second' }), { status: 200 });
    }) as unknown as typeof fetch;
    const rpc = new GentleRpc({ url: 'http://x', hedgeMs: 20 }, f, fakeClock(0));
    expect(await rpc.call<string>('getTransaction', [])).toBe('second');
    expect(n).toBe(2);
    expect(rpc.counts.requests.getTransaction).toBe(2);
    expect(aborted).toEqual([true]);
    // a fast answer is never hedged
    n = 1;
    expect(await new GentleRpc({ url: 'http://x', hedgeMs: 20 }, f, fakeClock(0)).call<string>('getSlot', [])).toBe('second');
    expect(n).toBe(2);
  });

  it('surfaces JSON-RPC errors', async () => {
    const { f } = fakeFetch(() => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } }), { status: 200 }));
    await expect(new GentleRpc({ url: 'http://x' }, f, fakeClock(0)).call('getSlot', [])).rejects.toThrow(/bad params/);
  });
});

/** A MirrorSource the tests drive by hand. */
function manualSource(assets: ('BTC' | 'SOL')[] = ['BTC', 'SOL']) {
  const ls = new Set<(p: MirroredPrint) => void>();
  const latest = new Map<string, MirroredPrint>();
  let polls = 0;
  const src: MirrorSource & { emit(p: MirroredPrint): void; polls(): number } = {
    onPrint: (cb) => (ls.add(cb), () => ls.delete(cb)),
    pollOnce: async () => {
      polls++;
      return [];
    },
    run: async (signal) => {
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
    },
    latest: (a) => latest.get(a),
    stats: () => new PrintMirror({ assets, rpcUrl: 'http://unused' }).stats(),
    emit(p) {
      latest.set(p.asset, p);
      for (const l of ls) l(p);
    },
    polls: () => polls,
  };
  return src;
}

describe('the local relay', () => {
  it('round-trips a print through the wire format', () => {
    const { BTC } = roundPrints();
    const back = fromWire(JSON.parse(JSON.stringify(toWire(BTC))));
    expect(hex(back.vaa)).toBe(hex(BTC.vaa));
    expect(back.parsed).toEqual(BTC.parsed);
    expect(back.slot).toBe(BTC.slot);
    expect(printConsistent(back)).toBe(true);
  });

  it('serves the latest prints and streams new ones; subscribers drop tampered prints and duplicates', async () => {
    const { BTC, SOL } = roundPrints();
    const src = manualSource();
    src.emit(BTC);
    const server = await serveMirror(src, { host: '127.0.0.1', port: 0, assets: ['BTC', 'SOL'] });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const client = new RelayMirror(url, ['BTC', 'SOL']);
      const got: MirroredPrint[] = [];
      client.onPrint((p) => got.push(p));
      expect((await client.pollOnce()).map((p) => p.asset)).toEqual(['BTC']);
      const ac = new AbortController();
      const running = client.run(ac.signal);
      // the stream first replays the latest (a duplicate here), then carries new prints
      await new Promise((r) => setTimeout(r, 100));
      const bad = { ...SOL, proof: SOL.proof.map((x, i) => (i === 0 ? Uint8Array.from(x, (b, j) => (j === 0 ? b ^ 1 : b)) : x)) };
      src.emit(bad);
      src.emit(SOL);
      for (let i = 0; i < 50 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      expect(got.map((p) => p.asset)).toEqual(['BTC', 'SOL']);
      expect(client.stats().failed).toBe(1);
      expect(client.latest('SOL')!.signature).toBe(SOL_TX);
      ac.abort();
      await running;
      const stats = await (await fetch(`${url}/v1/mirror/stats`)).json();
      expect(stats.source).toBe('mainnet');
    } finally {
      server.close();
    }
  });
});

describe('the relay client’s feed check', () => {
  it('drops a print whose signed feed id is not its labelled asset’s (a SOL message labelled BTC), as the direct mirror does', () => {
    const { BTC, SOL } = roundPrints();
    const logs: string[] = [];
    const client = new RelayMirror('http://unused', ['BTC', 'SOL'], (_lvl, msg) => logs.push(msg));
    const got: MirroredPrint[] = [];
    client.onPrint((p) => got.push(p));
    // the Merkle path still verifies: only the label is wrong
    const relabelled = { ...SOL, asset: 'BTC' as const };
    expect(printConsistent(relabelled)).toBe(true);
    expect(client.accept(toWire(relabelled))).toBeUndefined();
    expect(client.accept(toWire({ ...BTC, asset: 'SOL' as const }))).toBeUndefined();
    expect(client.stats().failed).toBe(2);
    expect(client.latest('BTC')).toBeUndefined();
    expect(logs.some((m) => m.includes('feed id'))).toBe(true);
    // the same prints under their own labels are taken
    expect(client.accept(toWire(SOL))?.asset).toBe('SOL');
    expect(client.accept(toWire(BTC))?.asset).toBe('BTC');
    expect(got.map((p) => [p.asset, p.parsed.feedId])).toEqual([
      ['SOL', FEED_IDS.SOL],
      ['BTC', FEED_IDS.BTC],
    ]);
  });
});

describe('the keepers’ intake', () => {
  it('books every mirrored print as a signed print with source "mirror", and polls it in a one-off round', async () => {
    const src = manualSource();
    const reg = new Registry();
    const i = new PrintIntake(
      { assets: ['BTC', 'SOL'], hermesStream: false, scrape: { enabled: false, everyS: 20, limitPerProgram: 8, delayMs: 0 }, pushCitable: false, push: { enabled: false, everyS: 3 }, alarmGapS: 15, mirror: src },
      new Logger('t', 'debug', new MemorySink()),
      reg,
      async () => PUB + 3n,
    );
    const { BTC, SOL } = roundPrints();
    src.emit({ ...BTC, postableMs: Number(PUB) * 1000 + 2_900 });
    src.emit(SOL);
    const b = i.book.latest('BTC')!;
    expect(b.sources).toEqual(['mirror']);
    expect(b.signed && printConsistent(b.signed)).toBe(true);
    expect(b.ledger).toEqual({ signature: BTC_TX, slot: BigInt(SLOT) });
    expect(i.book.size()).toBe(2);
    expect(reg.render()).toMatch(/airbag_mirror_latency_seconds\{asset="BTC"\} 2\.9/);
    await i.poll(true);
    expect(src.polls()).toBe(1);
    const alarms = await i.checkAlarms();
    expect(alarms.every((a) => !a.firing)).toBe(true);
  });
});

describe('the mirror with a Hermes key as well', () => {
  it('asks Hermes only for exact seconds (at): no latest polling, no stream', async () => {
    const src = manualSource();
    const asked: string[] = [];
    const { BTC } = roundPrints();
    const hermes = {
      hasKey: true,
      latest: async () => (asked.push('latest'), []),
      at: async (_ids: string[], t: bigint) => (asked.push(`at:${t}`), [{ vaa: BTC.vaa, message: BTC.message, proof: BTC.proof, parsed: BTC.parsed }]),
      stream: async () => void asked.push('stream'),
    } as unknown as import('@airbag/sdk').HermesClient;
    const i = new PrintIntake(
      { assets: ['BTC', 'SOL'], hermes, hermesStream: true, scrape: { enabled: false, everyS: 20, limitPerProgram: 8, delayMs: 0 }, pushCitable: false, push: { enabled: false, everyS: 3 }, alarmGapS: 15, mirror: src },
      new Logger('t', 'debug', new MemorySink()),
      new Registry(),
      async () => PUB + 3n,
    );
    await i.poll(true);
    const ac = new AbortController();
    const running = i.run(ac.signal, 5);
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await running;
    expect(asked).toEqual([]);
    const p = await i.atOrAfter('BTC', PUB, 0n);
    expect(asked).toEqual([`at:${PUB}`]);
    expect(p?.sources).toEqual(['hermes']);
  });
});

describe('config and the devnet Hermes waiver', () => {
  const dir = mkdtempSync(join(tmpdir(), 'airbag-mirror-'));
  const load = (env: Record<string, string | undefined>) => loadConfig({ section: 'archivist', defaultStateDir: dir, argv: ['run'], env }).cfg;

  it('AIRBAG_PRINT_SOURCE=mirror selects the mirror, turns the scrape off unless asked, reads MAINNET_*', () => {
    const d = load({ AIRBAG_CLUSTER: 'devnet' });
    expect(d.prices.source).toBe('hermes');
    expect(d.prices.scrape.enabled).toBe(true);
    const m = load({ AIRBAG_CLUSTER: 'devnet', AIRBAG_PRINT_SOURCE: 'mirror', MAINNET_WS_URL: 'wss://m', AIRBAG_MIRROR_POLL_MS: '2000' });
    expect(m.prices.source).toBe('mirror');
    expect(m.prices.scrape.enabled).toBe(false);
    expect(m.prices.mirror).toEqual({ rpcUrl: 'https://api.mainnet-beta.solana.com', wsUrl: 'wss://m', relayUrl: undefined, pollMs: 2000, maxRps: 3 });
    expect(load({ AIRBAG_CLUSTER: 'devnet', AIRBAG_PRINT_SOURCE: 'mirror', AIRBAG_SCRAPE: 'true', MAINNET_RPC_URL: 'https://helius.example/?k=1', AIRBAG_MIRROR_URL: 'http://127.0.0.1:8789' }).prices).toMatchObject({
      scrape: { enabled: true },
      mirror: { rpcUrl: 'https://helius.example/?k=1', relayUrl: 'http://127.0.0.1:8789' },
    });
    expect(() => load({ AIRBAG_CLUSTER: 'devnet', AIRBAG_PRINT_SOURCE: 'pigeon' })).toThrow(/AIRBAG_PRINT_SOURCE/);
  });

  it('refuses the mirror on mainnet (mainnet keeps Hermes and the push accounts)', () => {
    expect(() => load({ AIRBAG_CLUSTER: 'mainnet', AIRBAG_PRINT_SOURCE: 'mirror' })).toThrow(/devnet only/);
  });

  it('starts on devnet without a key on the mirror; mainnet still refuses; the refusal names the mirror', () => {
    for (const cmd of ['run', 'once']) {
      expect(() => assertHermesKey('devnet', undefined, cmd, 'mirror')).not.toThrow();
      expect(() => assertHermesKey('mainnet', undefined, cmd, 'mirror')).toThrow(HermesKeyRequired);
      expect(() => assertHermesKey('devnet', undefined, cmd, 'hermes')).toThrow(/AIRBAG_PRINT_SOURCE=mirror/);
      expect(() => assertHermesKey('devnet', undefined, cmd)).toThrow(HermesKeyRequired);
    }
    let msg = '';
    try {
      assertHermesKey('mainnet', undefined, 'run');
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/without HERMES_API_KEY/);
    expect(msg).not.toMatch(/mirror/);
  });
});
