// The REST API and /metrics over the replayed VM lifecycle, through a real
// node:http server on an ephemeral port.
import type { AddressInfo } from 'node:net';

import { loadAirbagEngine } from '@airbag/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type App, createApp, loadConfig } from '../src/index.js';
import { FixtureChain, loadFixture } from './fixtureChain.js';

const f = loadFixture();
let app: App;
let base: string;

const get = async (path: string, init?: RequestInit) => {
  const r = await fetch(base + path, init);
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: () => JSON.parse(text) };
};

beforeAll(async () => {
  const chain = FixtureChain.fromFixture(f, 0);
  app = await createApp(
    loadConfig({}, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, teamWallets: f.team, accountsIntervalMs: 0, api: { host: '127.0.0.1', port: 0, corsOrigin: '*' } }),
    { rpc: chain, engine: await loadAirbagEngine(), now: () => f.head.time },
  );
  for (const h of [f.transactions[0].tx.slot, f.transactions[10].tx.slot, f.head.slot]) {
    chain.head = h;
    await app.indexer.cycle({ forceAccounts: true });
  }
  await new Promise<void>((r) => app.api.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.api.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => app.api.server.close(() => r()));
  app.close();
});

describe('REST API', () => {
  it('/health and /v1/status', async () => {
    const h = await get('/health');
    expect(h.status).toBe(200);
    expect(h.headers.get('access-control-allow-origin')).toBe('*');
    expect(h.json()).toMatchObject({ ok: true, lastProcessedSlot: f.head.slot, queue: { due: 0, parked: 0 } });
    const s = (await get('/v1/status')).json();
    expect(s.rawTransactions).toBe(f.transactions.length);
    expect(s.cursors).toHaveLength(4);
  });

  it('/v1/dashboard', async () => {
    const d = (await get('/v1/dashboard')).json();
    expect(d.claims).toMatchObject({ total: 5, outsideBuyers: 4 });
    expect(d.vault.reconcile.unexplained).toBe(0);
    expect(d.latency.seconds.p50).toBe(3);
    expect(d.pmAmm.fees.pm_dao).toBeGreaterThan(0);
  });

  it('/v1/hitboard, /v1/rungs, /v1/rungs/:rung', async () => {
    const hb = (await get('/v1/hitboard?asset=BTC')).json();
    expect(hb.boards[0].rungs).toHaveLength(1);
    expect(hb.boards[0].rungs[0]).toMatchObject({ class: 'ladder', symbol: 'BTC', direction: 'down', barrier: 61_850 });
    const all = (await get('/v1/hitboard?class=cover')).json();
    expect(all.boards[0].rungs[0].class).toBe('cover');
    const list = (await get('/v1/rungs?status=settled')).json();
    expect(list.total).toBe(2);
    const r = (await get(`/v1/rungs/${f.rungs[0].rung}`)).json();
    expect(r.claims).toHaveLength(4);
    expect(r.checkpoints).toHaveLength(5);
    expect(r.swaps.length).toBe(6);
    expect((await get(`/v1/rungs/${'1'.repeat(32)}`)).status).toBe(404);
    expect((await get('/v1/rungs?asset=DOGE')).status).toBe(400);
  });

  it('/v1/claims, /v1/claims/:claim, /v1/wallets/:address (the cover page)', async () => {
    const c = f.claims[0];
    const byOwner = (await get(`/v1/claims?owner=${c.owner}`)).json();
    expect(byOwner.total).toBe(1);
    expect(byOwner.claims[0]).toMatchObject({ claim: c.claim, status: 'paid', closed: true, mode: 'wallet' });
    const one = (await get(`/v1/claims/${c.claim}`)).json();
    expect(one.payout.latency_s).toBe(3);
    const paid = (await get('/v1/claims?status=paid')).json();
    expect(paid.total).toBe(2);
    const w = (await get(`/v1/wallets/${c.owner}`)).json();
    expect(w).toMatchObject({ address: c.owner, walletClass: 'outside', paid: 100_000_000 });
    expect(w.swaps).toHaveLength(1);
    expect((await get('/v1/claims/not-an-address')).status).toBe(400);
    expect((await get('/v1/claims?limit=-1')).status).toBe(400);
  });

  it('/v1/verify/:claim carries the signed print and passing checks', async () => {
    const v = (await get(`/v1/verify/${f.claims[0].claim}`)).json();
    expect(v.verdict).toBe(true);
    expect(v.print.vaaHex).toMatch(/^01/); // VAA version 1
    expect(v.rung).toMatchObject({ symbol: 'BTC', direction: 'down', armDelayS: 30 });
  });

  it('/v1/payouts, /v1/latency, /v1/calibration, /v1/volume, /v1/fees, /v1/vault, /v1/flight, /v1/tx', async () => {
    expect((await get('/v1/payouts')).json().payouts).toHaveLength(2);
    expect((await get('/v1/latency')).json().histogram.find((b: { le: number }) => b.le === 3).count).toBe(2);
    const cal = (await get('/v1/calibration')).json();
    expect(cal).toMatchObject({ claims: 5, resolved: 5, touched: 3 });
    const vol = (await get('/v1/volume?by=day')).json();
    expect(vol.rows.every((r: { day: string }) => /^\d{4}-\d\d-\d\d$/.test(r.day))).toBe(true);
    expect((await get('/v1/fees')).json().byKind.map((k: { kind: string }) => k.kind)).toContain('pm_creator');
    const vault = (await get('/v1/vault')).json();
    expect(Object.values(vault.books).every((b: any) => b.match)).toBe(true);
    expect((await get('/v1/flight')).json().orders).toEqual([]);
    const sig = f.transactions.find((t) => t.label.startsWith('post_update_atomic'))!.tx.transaction.signatures[0];
    const tx = (await get(`/v1/tx/${sig}`)).json();
    expect(tx.events.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(['ClaimPaid', 'TouchProven', 'ClaimPaidOut']));
    expect(tx.prints).toHaveLength(1);
  });

  it('/metrics is Prometheus text with the payout-latency histogram', async () => {
    const m = await get('/metrics');
    expect(m.status).toBe(200);
    expect(m.headers.get('content-type')).toMatch(/^text\/plain; version=0.0.4/);
    expect(m.text).toMatch(/^airbag_indexer_up 1$/m);
    expect(m.text).toMatch(/^airbag_claims\{status="paid"\} 2$/m);
    expect(m.text).toMatch(/^# TYPE airbag_payout_latency_seconds histogram$/m);
    expect(m.text).toMatch(/^airbag_payout_latency_seconds_bucket\{le="3"\} 2$/m);
    expect(m.text).toMatch(/^airbag_payout_latency_seconds_bucket\{le="\+Inf"\} 2$/m);
    expect(m.text).toMatch(/^airbag_payout_latency_seconds_count 2$/m);
    expect(m.text).toMatch(/^airbag_reserve_coverage_alarm 0$/m);
    expect(m.text).toMatch(/^airbag_pm_amm_outside_wallets 4$/m);
    expect(m.text).toMatch(/^airbag_pm_amm_swaps\{fee="fee_free",wallet="protocol",context="reanchor",airbag_market="1"\} 1$/m);
    // every sample line parses as `name{labels} value`
    for (const line of m.text.trim().split('\n')) if (!line.startsWith('#')) expect(line).toMatch(/^[a-z_:][a-z0-9_:]*(\{[^}]*\})? -?[0-9.e+Inf-]+$/);
  });

  it('read-only: other methods are refused, OPTIONS answers CORS, unknown paths 404', async () => {
    expect((await get('/v1/dashboard', { method: 'POST' })).status).toBe(405);
    expect((await get('/v1/dashboard', { method: 'OPTIONS' })).status).toBe(204);
    expect((await get('/nope')).status).toBe(404);
  });
});
