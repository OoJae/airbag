// The public touch-odds API (/v1/odds, /v1/odds/quote) over the replayed VM lifecycle, stopped while
// both rungs are open (after the last buy, before the touch). Every number is checked against the SDK's
// buy-gate code run directly on the raw account bytes: the same `ticketQuote` path the Hit Board runs
// (app/lib/chain/quote.ts `liveLevelQuote`), so the API and the board agree.
import type { AddressInfo } from 'node:net';

import { type AirbagEngine, airbagContext, fxToNumber, gateEntry, loadAirbagEngine, rungs as rungsGen, ticketQuote } from '@airbag/sdk';
import type { Address } from '@solana/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type App, TtlCache, createApi, createApp, loadConfig } from '../src/index.js';
import { FixtureChain, loadFixture } from './fixtureChain.js';

const f = loadFixture();
const at = f.transactions.findIndex((t) => t.label === 'team_deposit');
const SLOT = f.transactions[at]!.tx.slot;
const NOW = f.transactions[at]!.tx.blockTime! + 3;
let app: App;
let chain: FixtureChain;
let engine: AirbagEngine;
let base: string;

const get = async (path: string) => {
  const r = await fetch(base + path);
  const text = await r.text();
  return { status: r.status, headers: r.headers, json: () => JSON.parse(text) };
};
const account = async (a: string) => (await chain.getMultipleAccounts([a])).accounts[0]!.data;

beforeAll(async () => {
  engine = await loadAirbagEngine();
  chain = FixtureChain.fromFixture(f, SLOT);
  app = await createApp(
    loadConfig({ AIRBAG_CLUSTER: 'devnet' }, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, teamWallets: f.team, accountsIntervalMs: 0, api: { host: '127.0.0.1', port: 0, corsOrigin: '*' } }),
    { rpc: chain, engine, now: () => NOW },
  );
  await app.indexer.cycle({ forceAccounts: true });
  await new Promise<void>((r) => app.api.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.api.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => app.api.server.close(() => r()));
  app.close();
});

/** What the Hit Board computes for a rung: the SDK ticket from raw account bytes, the print the sampler holds. */
async function boardView(rungAddr: string) {
  const ctx = await airbagContext({ ids: f.ids as never, usdcMint: f.usdcMint as Address });
  const rung = rungsGen.getRungDecoder().decode(await account(rungAddr));
  const tables = rungsGen.getTablesDecoder().decode(await account(ctx.tables)).params;
  const cfg = rungsGen.getConfigDecoder().decode(await account(ctx.keys.config));
  const vol = rungsGen.getVolStateDecoder().decode(await account(ctx.vol[rung.asset]!));
  const market = await account(rung.market);
  const print = { price: vol.lastPrice, exponent: vol.lastExponent, publishTime: vol.lastPublishTime, conf: 0n };
  const ticket = ticketQuote({ engine, market, rung, tables, policy: cfg.params.policy, vol, print, cover: 10_000_000n, now: BigInt(NOW) });
  const entry = gateEntry(engine, tables, rung, print, vol.varBits, BigInt(NOW))!;
  const pool = fxToNumber(engine.poolState(market).poolPrice);
  const dStar = Number(ticket.dstarBps) / 10_000;
  const m = ticket.pathMultE4 / 10_000;
  return {
    rung,
    vol,
    ticket,
    entry,
    // app/lib/chain/quote.ts liveLevelQuote: marketOdds and historicalOdds
    marketOdds: Math.min(1, 2 * pool),
    historicalOdds: Math.min(0.99, 2 * dStar * Math.max(1, m)),
  };
}

describe('GET /v1/odds', () => {
  it('lists both open rungs with pool, anchor and historical odds equal to the Hit Board’s', async () => {
    const r = await get('/v1/odds');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=5');
    const body = r.json();
    expect(body).toMatchObject({ cluster: 'devnet', asOf: NOW, tablesVersion: 1 });
    expect(body.disclaimer).toMatch(/^devnet: test money \(dUSDC\), not a live market\. .*not advice/);
    expect(body.spot.BTC).toMatchObject({ source: 'vol-sampler' });
    expect(body.vol.BTC.sigmaAnnual).toBeGreaterThan(0);
    expect(body.rungs.map((x: { rung: string }) => x.rung).sort()).toEqual(f.rungs.map((x) => x.rung).sort());
    for (const fr of f.rungs) {
      const o = body.rungs.find((x: { rung: string }) => x.rung === fr.rung);
      const b = await boardView(fr.rung);
      expect(o).toMatchObject({ asset: 'BTC', direction: 'down', level: Number(fr.barrierE8) / 1e8, windowEnd: Number(fr.endTs), touched: false });
      expect(o.product).toBe(fr.class);
      expect(o.poolOdds.touchOdds).toBeCloseTo(b.marketOdds, 6);
      expect(o.historical.touchOdds).toBeCloseTo(b.historicalOdds, 6);
      expect(o.historical.dstar).toBe(Number(b.ticket.dstarBps) / 10_000);
      expect(o.historical.pathMult).toBe(b.ticket.pathMultE4 / 10_000);
      expect(o.anchor.z).toBeCloseTo(fxToNumber(b.ticket.anchorZ), 6);
      expect(o.anchor.smile).toBe(b.entry.sAnchorE4 / 10_000);
      expect(o.anchor.touchOdds).toBeCloseTo(Math.min(1, 2 * fxToNumber(engine.gateDstar(0, b.vol.lastPrice, b.vol.lastExponent, b.rung.barrierE8, b.vol.varBits, b.entry.sAnchorE4, b.rung.endTs - BigInt(NOW)).dstar)), 6);
      // the gate verdicts the ticket reaches (the print freshness aside: the API reports the print's age instead)
      const codes = o.reasons.map((x: { code: string }) => x.code);
      expect(codes.includes('below-band') || codes.includes('above-band')).toBe(!b.ticket.inSalesBand);
      expect(codes.includes('pool-off-anchor')).toBe(!b.ticket.inPoolBand);
      expect(codes.includes('up-refused')).toBe(b.ticket.upRefused);
      expect(o.sellable).toBe(codes.length === 0);
    }
  });

  it('drops rungs once their window ends, and answers 503 without the engine', async () => {
    const later = createApi({ q: { ...app.q, now: () => Number(f.rungs[0]!.endTs) + 1 }, engine, cluster: 'devnet' });
    const late = await callHandler(later.handle, '/v1/odds');
    expect(late.status).toBe(200);
    expect(late.body.rungs).toEqual([]);
    const noEngine = createApi({ q: app.q, engine: null });
    expect((await callHandler(noEngine.handle, '/v1/odds')).status).toBe(503);
  });
});

describe('GET /v1/odds/quote', () => {
  it('prices any level and window exactly as a rung at those terms', async () => {
    const fr = f.rungs[0]!;
    const q = (await get(`/v1/odds/quote?asset=btc&level=${Number(fr.barrierE8) / 1e8}&direction=down&end=${fr.endTs}`)).json();
    const o = (await get('/v1/odds')).json().rungs.find((x: { rung: string }) => x.rung === fr.rung);
    // same terms, same window: same table class (neither ends Monday 00:00), same odds
    expect(q).toMatchObject({ asset: 'BTC', direction: 'down', windowEnd: Number(fr.endTs), secondsLeft: Number(fr.endTs) - NOW, tableClass: 'other' });
    expect(q.anchor).toEqual(o.anchor);
    expect(q.historical).toEqual(o.historical);
    expect(q.disclaimer).toMatch(/not advice/);
    // ISO end and an inferred direction give the same answer
    const iso = new Date(Number(fr.endTs) * 1000).toISOString();
    const q2 = (await get(`/v1/odds/quote?asset=BTC&level=${Number(fr.barrierE8) / 1e8}&end=${iso}`)).json();
    expect(q2.historical).toEqual(q.historical);
    // further away and shorter: lower odds
    const far = (await get(`/v1/odds/quote?asset=BTC&level=${Number(fr.barrierE8) / 1e8 - 2_000}&direction=down&end=${fr.endTs}`)).json();
    expect(far.anchor.touchOdds).toBeLessThan(q.anchor.touchOdds);
    const up = (await get(`/v1/odds/quote?asset=BTC&level=70000&end=${NOW + 7 * 86_400}`)).json();
    expect(up.direction).toBe('up');
    expect(up.anchor.touchOdds).toBeGreaterThan(0);
  });

  it('validates and bounds every input', async () => {
    const spot = (await get('/v1/odds')).json().spot.BTC.price as number;
    const end = NOW + 86_400;
    const bad: [string, RegExp][] = [
      [`level=60000&end=${end}`, /asset is required/],
      [`asset=DOGE&level=60000&end=${end}`, /unknown asset/],
      [`asset=BTC&level=-5&end=${end}`, /level must be a positive decimal/],
      [`asset=BTC&level=6e4&end=${end}`, /level must be a positive decimal/],
      [`asset=BTC&level=${Math.round(spot * 10)}&end=${end}`, /between 0.2× and 5×/],
      [`asset=BTC&level=${Math.round(spot * 1.1)}&direction=down&end=${end}`, /already reached/],
      [`asset=BTC&level=60000&direction=sideways&end=${end}`, /direction must be up or down/],
      [`asset=BTC&level=60000&end=tomorrow`, /end must be unix seconds or an ISO 8601/],
      [`asset=BTC&level=60000&end=2026-11-21T00:00:00`, /ISO 8601 time with a zone/],
      [`asset=BTC&level=60000&end=${NOW + 30}`, /at least 60 s/],
      [`asset=BTC&level=60000&end=${NOW + 401 * 86_400}`, /at most 400 days/],
    ];
    for (const [qs, re] of bad) {
      const r = await get(`/v1/odds/quote?${qs}`);
      expect(r.status, qs).toBe(400);
      expect(r.json().error, qs).toMatch(re);
    }
    // an asset with no stored print or sample yet
    const eth = await get(`/v1/odds/quote?asset=ETH&level=3000&end=${end}`);
    expect(eth.status).toBe(404);
  });
});

describe('TtlCache', () => {
  it('reuses an answer within the TTL and evicts the oldest past its size', () => {
    let t = 0;
    let made = 0;
    const c = new TtlCache<number>(5_000, 2, () => t);
    const make = () => ++made;
    expect(c.get('a', make)).toBe(1);
    expect(c.get('a', make)).toBe(1);
    t = 5_000;
    expect(c.get('a', make)).toBe(2);
    c.get('b', make);
    c.get('c', make);
    expect(c.size).toBe(2);
  });
});

/** Runs a handler without a socket (a second API instance over the same store). */
function callHandler(handle: ReturnType<typeof createApi>['handle'], url: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      writeHead: (s: number) => {
        status = s;
        return res;
      },
      end: (b?: string) => resolve({ status, body: b ? JSON.parse(b) : null }),
    };
    handle({ method: 'GET', url, headers: {}, socket: {} } as never, res as never);
  });
}

describe('GET /v1/odds after a proven touch', () => {
  it('reports the touch without closing sales; "touched" means the newest stored print is through the level', async () => {
    const i = f.transactions.findIndex((t) => t.label.startsWith('buy_claim A (outside, post-touch)'));
    const tx = f.transactions[i]!.tx;
    const c = FixtureChain.fromFixture(f, tx.slot);
    const later = await createApp(
      loadConfig({ AIRBAG_CLUSTER: 'devnet' }, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, teamWallets: f.team, accountsIntervalMs: 0 }),
      { rpc: c, engine, now: () => tx.blockTime! + 1 },
    );
    try {
      await later.indexer.cycle({ forceAccounts: true });
      const res = await callHandler(later.api.handle, '/v1/odds');
      const proof = later.store.get<{ t: number }>('SELECT MAX(publish_time) AS t FROM proofs WHERE rung = ?', f.rungs[0]!.rung)!.t;
      expect(proof).toBeGreaterThan(0);
      expect(res.body.rungs.length).toBe(2);
      for (const o of res.body.rungs as { rung: string; level: number; touched: boolean; lastProvenTouchAt: number | null; reasons: { code: string }[] }[]) {
        const through = res.body.spot.BTC.price <= o.level;
        expect(o.touched).toBe(through);
        expect(o.reasons.some((x) => x.code === 'touched')).toBe(through);
        if (o.rung === f.rungs[0]!.rung) expect(o.lastProvenTouchAt).toBe(proof);
      }
    } finally {
      later.close();
    }
  });
});
