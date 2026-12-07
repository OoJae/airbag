// A pricing-tables roll (`update_tables(v + 1)` + `activate_tables`) seen through the real
// ingestion path: the VM lifecycle fixture (Tables v1 active), then Tables v2 staged, then
// Config.active_tables_version = 2. The account poller must follow the version Config names (and
// the staged ones above it), never a fixed v1 PDA; /v1/tables, /v1/status, /v1/dashboard and
// /metrics must report the active version. Account images are the fixture's own Config and
// Tables bytes, re-encoded with the generated codecs and only the roll's fields changed.
import type { AddressInfo } from 'node:net';

import { airbagContext, rungs as rungsGen, tablesPda } from '@airbag/sdk';
import { generateKeyPairSigner, getBase58Decoder } from '@solana/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type App, TABLES_META, createApp, loadConfig, tablesCandidates } from '../src/index.js';
import * as Q from '../src/queries.js';
import type { RpcTransaction } from '../src/types.js';
import { FixtureChain, type VmFixture, loadFixture } from './fixtureChain.js';

const f: VmFixture = loadFixture();
const b58 = getBase58Decoder();
const H = f.head.slot;
const T = f.head.time;

let app: App;
let chain: FixtureChain;
let cfgAddr: string;
const pda: Record<number, string> = {};
let admin: string;
let config1: rungsGen.Config;
let tables1: rungsGen.Tables;

const lastImage = (addr: string) => f.accountDeltas.filter((d) => addr in d.changed).at(-1)!.changed[addr]!;
const img = (bytes: Uint8Array) => ({ owner: f.ids.rungs, lamports: 10_000_000, data: Buffer.from(bytes).toString('base64') });
const tablesImage = (version: number, status: number, marginBps: number) =>
  img(
    new Uint8Array(
      rungsGen.getTablesEncoder().encode({ ...tables1, version, status, stagedAt: BigInt(T + 5), activatesAt: BigInt(T + 3_605), params: { ...tables1.params, marginBps } }),
    ),
  );
const configImage = (activeTablesVersion: number) => img(new Uint8Array(rungsGen.getConfigEncoder().encode({ ...config1, activeTablesVersion })));

/** A transaction of the rungs program whose logs carry one Anchor event (what update/activate/cancel_tables emit). */
function eventTx(slot: number, ixDisc: Uint8Array, event: Uint8Array): RpcTransaction {
  const sig = b58.decode(crypto.getRandomValues(new Uint8Array(64)));
  return {
    slot,
    blockTime: T + (slot - H),
    version: 'legacy',
    transactionIndex: 0,
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [admin, cfgAddr, f.ids.rungs],
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        instructions: [{ programIdIndex: 2, accounts: [0, 1], data: b58.decode(ixDisc) }],
      },
    },
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [1_000_000_000, 0, 1],
      postBalances: [999_995_000, 0, 1],
      innerInstructions: [],
      logMessages: [`Program ${f.ids.rungs} invoke [1]`, `Program data: ${Buffer.from(event).toString('base64')}`, `Program ${f.ids.rungs} success`],
      preTokenBalances: [],
      postTokenBalances: [],
      loadedAddresses: { writable: [], readonly: [] },
      computeUnitsConsumed: 30_000,
    },
  };
}

const staged = (version: number) =>
  new Uint8Array(rungsGen.getTablesStagedEventEncoder().encode({ version, activatesAt: BigInt(T + 3_605), paramsHash: new Uint8Array(32).fill(7) }));
const activated = (version: number) => new Uint8Array(rungsGen.getTablesActivatedEventEncoder().encode({ version }));
const cancelled = (version: number) => new Uint8Array(rungsGen.getTablesCancelledEventEncoder().encode({ version }));
const UPDATE = new Uint8Array(rungsGen.UPDATE_TABLES_DISCRIMINATOR);
const ACTIVATE = new Uint8Array(rungsGen.ACTIVATE_TABLES_DISCRIMINATOR);
const CANCEL = new Uint8Array(rungsGen.CANCEL_TABLES_DISCRIMINATOR);

/** Moves the chain to `slot` with these account images and transactions, then runs one indexer cycle. */
async function step(slot: number, accounts: Record<string, ReturnType<typeof img>>, txs: RpcTransaction[] = []) {
  chain.deltas.push({ slot, changed: accounts });
  for (const t of txs) chain.add(t);
  chain.head = slot;
  const st = await app.indexer.cycle({ forceAccounts: true });
  expect(st.errors).toEqual([]);
  return st;
}

beforeAll(async () => {
  const ctx = await airbagContext({ ids: f.ids as never, usdcMint: f.usdcMint as never });
  cfgAddr = ctx.keys.config;
  for (const v of [1, 2, 3, 4, 5]) pda[v] = await tablesPda(f.ids as never, v);
  expect(ctx.tables).toBe(pda[1]);
  admin = (await generateKeyPairSigner()).address;
  config1 = rungsGen.getConfigDecoder().decode(Buffer.from(lastImage(cfgAddr).data, 'base64'));
  tables1 = rungsGen.getTablesDecoder().decode(Buffer.from(lastImage(pda[1]).data, 'base64'));
  expect(config1.activeTablesVersion).toBe(1);
  expect(tables1.status).toBe(1);
  chain = FixtureChain.fromFixture(f, H);
  app = await createApp(
    loadConfig({}, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, teamWallets: f.team, accountsIntervalMs: 0, api: { host: '127.0.0.1', port: 0, corsOrigin: '*' } }),
    { rpc: chain, engine: null, now: () => T },
  );
});

afterAll(() => app.close());

describe('pricing tables follow Config.active_tables_version', () => {
  it('candidates: the active version, the next one, and staged versions above the active one', () => {
    expect(tablesCandidates(1, [])).toEqual([1, 2]);
    expect(tablesCandidates(0, [])).toEqual([1]); // after initialize_config, before the first activate_tables
    expect(tablesCandidates(2, [1, 2, 4])).toEqual([2, 3, 4]);
  });

  it('first sweep: no stored version yet, the version Config names is read in a follow-up call', async () => {
    expect([...(await app.poller.targets(T)).values()].filter((k) => k === 'tables')).toHaveLength(0);
    const st = await app.indexer.cycle({ forceAccounts: true });
    expect(st.errors).toEqual([]);
    expect(app.store.meta(TABLES_META.active)).toBe('1');
    const r = Q.tablesReport(app.q);
    expect(r.activeVersion).toBe(1);
    expect(r.active).toMatchObject({ version: 1, address: pda[1], status: 'active' });
    expect(r.active!.params).toMatchObject({ marginBps: tables1.params.marginBps });
    expect(r.pending).toEqual([]);
    expect(r.versions.map((v) => v.version)).toEqual([1]); // the v2 probe does not exist
    const targets = await app.poller.targets(T);
    expect(targets.get(pda[1])).toBe('tables');
    expect(targets.get(pda[2])).toBe('tables'); // the active + 1 probe
  });

  it('a staged v2 shows as pending; the active version stays 1', async () => {
    await step(H + 10, { [pda[2]]: tablesImage(2, 0, tables1.params.marginBps + 500) }, [eventTx(H + 10, UPDATE, staged(2))]);
    const r = Q.tablesReport(app.q);
    expect(r.activeVersion).toBe(1);
    expect(r.active?.address).toBe(pda[1]);
    expect(r.pending).toHaveLength(1);
    expect(r.pending[0]).toMatchObject({ version: 2, address: pda[2], status: 'staged', activatesAt: T + 3_605, stagedAt: T + 5 });
    expect(r.history).toEqual([expect.objectContaining({ event: 'TablesStaged', version: 2, activatesAt: T + 3_605, slot: H + 10 })]);
    // the effective ETA (V2.19 S4): v1 is active, so at least staged_at + the Config's timelock
    const tl = Number(config1.params.timelockS);
    const eff = Math.max(T + 3_605, T + 5 + tl);
    expect(r.timelockS).toBe(String(tl));
    expect(r.pending[0].effectiveActivatesAt).toBe(eff);
    expect(Q.status(app.q).tables).toEqual({ activeVersion: 1, activeAddress: pda[1], pendingVersion: 2, pendingActivatesAt: T + 3_605, pendingEffectiveActivatesAt: eff });
  });

  it('a version staged before the first activation shows its effective ETA, not the stored one (V2.19 S4)', async () => {
    // a 72 h timelock (the deploy build's floor): v2 stored activates_at = staged_at + 1 h (staged while none was active)
    const H72 = 72 * 3_600;
    const cfg72 = img(new Uint8Array(rungsGen.getConfigEncoder().encode({ ...config1, activeTablesVersion: 1, params: { ...config1.params, timelockS: BigInt(H72) } })));
    await step(H + 15, { [cfgAddr]: cfg72 });
    const r = Q.tablesReport(app.q);
    expect(r.timelockS).toBe(String(H72));
    expect(r.pending[0]).toMatchObject({ version: 2, activatesAt: T + 3_605, stagedAt: T + 5, effectiveActivatesAt: T + 5 + H72 });
    expect(r.versions.find((v) => v.version === 1)?.effectiveActivatesAt).toBeNull(); // active: no ETA
    expect(Q.status(app.q).tables).toMatchObject({ pendingActivatesAt: T + 3_605, pendingEffectiveActivatesAt: T + 5 + H72 });
    expect(Q.effectiveActivatesAt(0, T + 5, T + 3_605, BigInt(H72))).toBe(T + 3_605); // none active: the stored ETA
    expect(Q.effectiveActivatesAt(1, null, T + 3_605, BigInt(H72))).toBeNull();
    // back to the fixture's Config for the rest of the roll
    await step(H + 16, { [cfgAddr]: configImage(1) });
  });

  it('after activate_tables the poller reads v2 (and probes v3), not v1', async () => {
    await step(H + 20, { [cfgAddr]: configImage(2), [pda[2]]: tablesImage(2, 1, tables1.params.marginBps + 500) }, [eventTx(H + 20, ACTIVATE, activated(2))]);
    const r = Q.tablesReport(app.q);
    expect(r.activeVersion).toBe(2);
    expect(r.active).toMatchObject({ version: 2, address: pda[2], status: 'active', slot: H + 20 });
    expect(r.active!.params).toMatchObject({ marginBps: tables1.params.marginBps + 500 });
    expect(r.pending).toEqual([]);
    expect(r.versions.map((v) => [v.version, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'active'],
    ]);
    expect(r.history.map((h) => [h.event, h.version])).toEqual([
      ['TablesStaged', 2],
      ['TablesActivated', 2],
    ]);
    expect(Q.status(app.q).tables).toMatchObject({ activeVersion: 2, activeAddress: pda[2], pendingVersion: null });
    const d = Q.dashboard(app.q);
    expect(d.tables).toMatchObject({ activeVersion: 2, pendingVersion: null });
    expect(d.asOf.tables.activeVersion).toBe(2);
    const targets = await app.poller.targets(T);
    expect(targets.has(pda[1])).toBe(false);
    expect(targets.get(pda[2])).toBe('tables');
    expect(targets.get(pda[3])).toBe('tables');
  });

  it('a version announced only by an event is read too; an undecodable format is listed, not fatal; a cancel clears it', async () => {
    // v4 staged directly (update_tables only needs version > active); its bytes in a format this build cannot decode
    const garbage = img(Uint8Array.from([...rungsGen.TABLES_DISCRIMINATOR, 4, 0, 9, 9, 9]));
    await step(H + 30, { [pda[4]]: garbage }, [eventTx(H + 30, UPDATE, staged(4))]);
    expect((await app.poller.targets(T)).get(pda[4])).toBe('tables');
    let r = Q.tablesReport(app.q);
    expect(r.activeVersion).toBe(2);
    // status falls back to the last tables event (staged) when the account does not decode
    expect(r.pending).toEqual([expect.objectContaining({ version: 4, address: pda[4], status: 'staged', params: null })]);
    expect(r.pending[0].decodeError).toBeTruthy();
    expect(Q.status(app.q).tables).toMatchObject({ activeVersion: 2, pendingVersion: 4, pendingActivatesAt: null });
    // cancel_tables(4)
    await step(H + 40, { [pda[4]]: tablesImage(4, 2, 1) }, [eventTx(H + 40, CANCEL, cancelled(4))]);
    r = Q.tablesReport(app.q);
    expect(r.pending).toEqual([]);
    expect(r.versions.find((v) => v.version === 4)?.status).toBe('cancelled'); // read from the account, not inferred
    expect(Q.status(app.q).tables).toMatchObject({ activeVersion: 2, pendingVersion: null });
    expect(r.history.map((h) => h.event)).toEqual(['TablesStaged', 'TablesActivated', 'TablesStaged', 'TablesCancelled']);
  });

  it('serves /v1/tables, /v1/status, /v1/dashboard and /metrics over HTTP', async () => {
    await new Promise<void>((res) => app.api.server.listen(0, '127.0.0.1', res));
    const base = `http://127.0.0.1:${(app.api.server.address() as AddressInfo).port}`;
    try {
      const t = (await (await fetch(`${base}/v1/tables`)).json()) as ReturnType<typeof Q.tablesReport>;
      expect(t).toMatchObject({ activeVersion: 2, active: { version: 2, address: pda[2], status: 'active' }, pending: [] });
      expect((await (await fetch(`${base}/v1/status`)).json()).tables).toMatchObject({ activeVersion: 2, pendingVersion: null });
      expect((await (await fetch(`${base}/v1/dashboard`)).json()).tables).toMatchObject({ activeVersion: 2 });
      const m = await (await fetch(`${base}/metrics`)).text();
      expect(m).toMatch(/^airbag_tables_active_version 2$/m);
      expect(m).toMatch(/^airbag_tables_pending_version 0$/m);
    } finally {
      await new Promise<void>((res) => app.api.server.close(() => res()));
    }
  });
});
