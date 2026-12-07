// GET /v1/metrics/weekly over the replayed VM lifecycle (every transaction lands inside one 7-day
// window), and the markdown post scripts/weekly-post.ts renders from it.
import type { AddressInfo } from 'node:net';

import { loadAirbagEngine } from '@airbag/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { renderWeeklyPost } from '../scripts/weekly-post.js';
import { type App, type WeeklyMetrics, createApp, loadConfig } from '../src/index.js';
import { FixtureChain, loadFixture } from './fixtureChain.js';

const f = loadFixture();
const END = f.head.time + 1;
let app: App;
let base: string;

const get = async (path: string) => {
  const r = await fetch(base + path);
  const text = await r.text();
  return { status: r.status, json: () => JSON.parse(text) };
};

beforeAll(async () => {
  const chain = FixtureChain.fromFixture(f, 0);
  app = await createApp(
    loadConfig({ AIRBAG_CLUSTER: 'devnet' }, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, teamWallets: f.team, accountsIntervalMs: 0, api: { host: '127.0.0.1', port: 0, corsOrigin: '*' } }),
    { rpc: chain, engine: await loadAirbagEngine(), now: () => END },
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

describe('GET /v1/metrics/weekly', () => {
  it('reports the period: claims by wallet class, payouts and latency, DAO fee receipts, settlements, re-anchors', async () => {
    const r = await get('/v1/metrics/weekly');
    expect(r.status).toBe(200);
    const m = r.json() as WeeklyMetrics;
    const dash = (await get('/v1/dashboard')).json();
    expect(m.period).toEqual({ from: END - 7 * 86_400, to: END, days: 7 });
    expect(m.cluster).toBe('devnet');
    expect(m.labels.collateral).toMatch(/dUSDC .*no real money/);
    expect(m.labels.users).toMatch(/no real users are claimed/);
    expect(m.teamWalletsConfigured).toBe(f.team.length);
    // the whole lifecycle is inside the window: the totals equal the dashboard's lifetime numbers
    expect(m.claims.claims).toBe(dash.claims.total);
    expect(m.claims.cover).toBe(dash.claims.coverSold);
    expect(m.claims.premiums).toBe(dash.claims.premiums);
    expect(m.claims.outside.wallets).toBe(dash.claims.outsideBuyers);
    expect(m.claims.team.wallets).toBe(dash.claims.teamBuyers);
    expect(m.claims.team.claims + m.claims.outside.claims).toBe(m.claims.claims);
    expect(m.payouts).toMatchObject({ count: 2, latencyS: { p50: 3, n: 2 } });
    expect(m.payouts.cover).toBe(dash.claims.paidCover);
    expect(m.resolved.paid).toBe(2);
    expect(m.fees.daoReceipts).toBe(dash.pmAmm.fees.pm_dao);
    expect(m.fees.daoReceipts).toBeGreaterThan(0);
    expect(m.settlements).toMatchObject({ rungsSettled: 2, fixingsSettled: 1 });
    expect(m.rungs).toEqual({ created: 2, ladder: 1, cover: 1 });
    expect(m.reanchors.count).toBe(1);
    expect(m.reanchors.swaps).toBe(1);
    expect(m.wallets.outside).toBeGreaterThanOrEqual(m.claims.outside.wallets);
    expect(m.vault.reserveEnd).toBe(dash.vault.reserveUsdc);
  });

  it('takes an end and a length, and an empty period reads zero', async () => {
    const before = (await get(`/v1/metrics/weekly?end=${f.transactions[0].tx.blockTime! - 1}&days=1`)).json() as WeeklyMetrics;
    expect(before.claims.claims).toBe(0);
    expect(before.payouts).toMatchObject({ count: 0, latencyS: { p50: null } });
    const iso = (await get(`/v1/metrics/weekly?end=${new Date(END * 1000).toISOString()}`)).json() as WeeklyMetrics;
    expect(iso.period.to).toBe(END);
    const day = (await get('/v1/metrics/weekly?end=2026-11-21')).json() as WeeklyMetrics;
    expect(day.period.to).toBe(Date.parse('2026-11-21T00:00:00Z') / 1000);
    for (const bad of ['days=0', 'days=-1', 'days=x', 'end=yesterday', 'end=2026-11-21T00:00:00']) expect((await get(`/v1/metrics/weekly?${bad}`)).status, bad).toBe(400);
    expect((await get('/v1/metrics/weekly?days=365')).json().period.days).toBe(31);
  });
});

describe('scripts/weekly-post.ts', () => {
  it('renders a short markdown post with the devnet labels', async () => {
    const m = (await get('/v1/metrics/weekly')).json() as WeeklyMetrics;
    const md = renderWeeklyPost(m);
    expect(md).toMatch(/^# Airbag weekly: \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d \(devnet\)\n/);
    expect(md).toMatch(/> Devnet test deployment\. Amounts are dUSDC, a test token: no real money\. No real users are claimed\./);
    expect(md).toContain(`- **Claims:** ${m.claims.claims} bought (outside ${m.claims.outside.claims}, team ${m.claims.team.claims})`);
    expect(md).toContain('Print to payout: p50 3 s');
    expect(md).toMatch(/- \*\*Fees:\*\* DAO receipts \$\d+\.\d\d/);
    expect(md).toContain('1 re-anchor.');
    expect(md.split('\n').length).toBeLessThan(25);
    expect(md).not.toMatch(/insurance|same slot|\bfirst\b/i);
  });
});
