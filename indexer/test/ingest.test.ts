// Restart safety and idempotency of the ingestion path: tiny pages + many cycles
// equal one shot; a crash mid-fetch or mid-processing loses and duplicates nothing;
// null/failed getTransaction is retried with backoff and parked after maxAttempts;
// reindex and out-of-order processing reproduce the same derived tables.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type AirbagEngine, loadAirbagEngine } from '@airbag/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type App, type IndexerConfig, Store, createApp, loadConfig } from '../src/index.js';
import * as Q from '../src/queries.js';
import { FixtureChain, type VmFixture, loadFixture } from './fixtureChain.js';

const f: VmFixture = loadFixture();
const DERIVED = ['txs', 'events', 'rungs', 'claims', 'payouts', 'proofs', 'pyth_prints', 'fixings', 'checkpoints', 'vault_flows', 'fee_flows', 'swaps', 'flight_orders', 'vol_samples', 'breakers'];
const dirs: string[] = [];
let engine: AirbagEngine;

function cfgFor(db: string, over: Partial<IndexerConfig> = {}): IndexerConfig {
  return loadConfig(
    {},
    {
      dbPath: db,
      ids: f.ids as never,
      usdcMint: f.usdcMint,
      teamWallets: f.team,
      accountsIntervalMs: 0,
      backfill: { enabled: true, maxPagesPerCycle: 1, minSlot: 0, recentSlots: 216_000 },
      ...over,
    },
  );
}

/** Every derived row, order-insensitive. */
function derived(store: Store): Record<string, string[]> {
  return Object.fromEntries(DERIVED.map((t) => [t, store.all(`SELECT * FROM ${t}`).map((r) => JSON.stringify(r)).sort()]));
}

async function drain(app: App, chain: FixtureChain, head: number, maxCycles = 200) {
  chain.head = head;
  for (let i = 0; i < maxCycles; i++) {
    await app.indexer.cycle({ forceAccounts: true });
    const st = Q.status(app.q);
    const listedAll = app.store.all<{ backfill_done: number }>('SELECT backfill_done FROM cursors').every((c) => c.backfill_done === 1);
    if (st.queue.due === 0 && st.pendingProcessing === 0 && listedAll) return i + 1;
  }
  throw new Error('did not converge');
}

let oneShot: Record<string, string[]>;

beforeAll(async () => {
  engine = await loadAirbagEngine();
  const chain = FixtureChain.fromFixture(f);
  const app = await createApp(cfgFor(':memory:', { pageLimit: 1000 }), { rpc: chain, engine, now: () => f.head.time });
  await drain(app, chain, f.head.slot);
  oneShot = derived(app.store);
  expect(oneShot.claims).toHaveLength(5);
  app.close();
});

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const tmpDb = () => {
  const d = mkdtempSync(join(tmpdir(), 'airbag-indexer-'));
  dirs.push(d);
  return join(d, 'indexer.sqlite');
};

describe('ingestion is restart-safe and idempotent', () => {
  it('two-signature pages, one cycle per slot (tail + backfill), equal one shot', async () => {
    const chain = FixtureChain.fromFixture(f, 0);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 2, fetchBatch: 3 }), { rpc: chain, engine, now: () => f.head.time });
    const slots = [...new Set(f.transactions.map((t) => t.tx.slot))];
    for (const s of slots) {
      chain.head = s;
      await app.indexer.cycle();
    }
    await drain(app, chain, f.head.slot);
    expect(derived(app.store)).toEqual(oneShot);
    // every transaction fetched exactly once
    expect(chain.calls.getTransaction).toBe(f.transactions.length);
    app.close();
  });

  it('backfills history that predates the first poll, page by page', async () => {
    const chain = FixtureChain.fromFixture(f, f.head.slot);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 3 }), { rpc: chain, engine, now: () => f.head.time });
    await app.indexer.cycle();
    const c = app.store.get<{ pages: number; backfill_done: number }>('SELECT pages, backfill_done FROM cursors WHERE address = ?', f.ids.claims)!;
    expect([c.pages, c.backfill_done]).toEqual([2, 0]); // first page + one backfill page per cycle
    const cycles = await drain(app, chain, f.head.slot);
    expect(cycles).toBeGreaterThan(3);
    expect(derived(app.store)).toEqual(oneShot);
    app.close();
  });

  it('a crash mid-fetch, then a restart on the same database, loses and duplicates nothing', async () => {
    const db = tmpDb();
    const chain = FixtureChain.fromFixture(f, 0);
    let app = await createApp(cfgFor(db, { pageLimit: 4, fetchBatch: 5 }), { rpc: chain, engine, now: () => f.head.time });
    const mid = f.transactions[17].tx.slot;
    chain.head = mid;
    await app.indexer.cycle();
    // the node starts failing: the cycle records the errors and stops early
    chain.failNext.getTransaction = 1_000;
    chain.failNext.getSignaturesForAddress = 2;
    chain.head = f.head.slot;
    const st = await app.indexer.cycle();
    expect(st.errors.length).toBeGreaterThan(0);
    app.close(); // the process dies
    chain.failNext = {};
    app = await createApp(cfgFor(db, { pageLimit: 4, fetchBatch: 5 }), { rpc: chain, engine, now: () => f.head.time + 10_000 });
    app.indexer.clock = () => f.head.time + 100_000; // past every retry backoff
    await drain(app, chain, f.head.slot);
    expect(derived(app.store)).toEqual(oneShot);
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM raw_txs')!.n).toBe(f.transactions.length);
    app.close();
  });

  it('an exception inside processing rolls that transaction back, parks it without stalling the rest, and a restart retries it', async () => {
    const db = tmpDb();
    const chain = FixtureChain.fromFixture(f);
    let app = await createApp(cfgFor(db, { pageLimit: 1000 }), { rpc: chain, engine, now: () => f.head.time });
    const victim = f.transactions.find((t) => t.label.startsWith('post_update_atomic'))!.tx.transaction.signatures[0];
    const real = app.processor.processRaw.bind(app.processor);
    app.processor.processRaw = (sig, tx) => {
      if (sig === victim) {
        // half-written rows inside processRaw's SQLite transaction must roll back
        app.store.tx(() => {
          app.store.deleteBySignature(sig);
          app.store.insert('txs', { signature: sig, slot: 0, failed: 0 });
          throw new Error('decoder bug');
        });
      }
      real(sig, tx);
    };
    const st = await app.indexer.cycle();
    expect(st.errors).toEqual([]);
    expect(app.store.get('SELECT 1 FROM txs WHERE signature = ?', victim)).toBeUndefined();
    const s = Q.status(app.q);
    expect(s.processErrors).toEqual([expect.objectContaining({ signature: victim, process_error: 'decoder bug' })]);
    expect(s.pendingProcessing).toBe(0);
    // everything after it was still processed
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM txs')!.n).toBe(f.transactions.length - 1);
    app.close();
    // the fixed code restarts: the parked transaction is retried
    app = await createApp(cfgFor(db, { pageLimit: 1000 }), { rpc: chain, engine, now: () => f.head.time });
    await drain(app, chain, f.head.slot);
    expect(Q.status(app.q).processErrors).toEqual([]);
    expect(derived(app.store)).toEqual(oneShot);
    app.close();
  });

  it('null getTransaction results are retried with backoff, then parked after maxAttempts', async () => {
    const chain = FixtureChain.fromFixture(f);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 1000, maxAttempts: 3 }), { rpc: chain, engine, now: () => f.head.time });
    let t = 1_000_000;
    app.indexer.clock = () => t;
    const late = f.transactions[5].tx.transaction.signatures[0];
    const lost = f.transactions[33].tx.transaction.signatures[0];
    chain.nullTimes.set(late, 2);
    chain.nullTimes.set(lost, 99);
    await app.indexer.cycle();
    let q = app.store.get<{ attempts: number; next_try_at: number }>('SELECT attempts, next_try_at FROM sig_queue WHERE signature = ?', late)!;
    expect(q.attempts).toBe(1);
    expect(q.next_try_at).toBe(t + 2);
    await app.indexer.cycle(); // not due yet
    expect(app.store.get<{ attempts: number }>('SELECT attempts FROM sig_queue WHERE signature = ?', late)!.attempts).toBe(1);
    for (let i = 0; i < 5; i++) {
      t += 1_000;
      await app.indexer.cycle();
    }
    expect(app.store.get('SELECT 1 FROM raw_txs WHERE signature = ?', late)).toBeDefined();
    q = app.store.get<{ attempts: number; next_try_at: number; gave_up: number }>('SELECT * FROM sig_queue WHERE signature = ?', lost) as never;
    expect((q as unknown as { gave_up: number }).gave_up).toBe(1);
    expect(Q.status(app.q).queue).toEqual({ due: 0, parked: 1 });
    app.close();
  });

  it('reindex, double processing and reverse-order processing reproduce the same rows', async () => {
    const chain = FixtureChain.fromFixture(f);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 1000 }), { rpc: chain, engine, now: () => f.head.time });
    await drain(app, chain, f.head.slot);
    expect(app.processor.reindex()).toBe(f.transactions.length);
    expect(derived(app.store)).toEqual(oneShot);
    for (const t of f.transactions) app.processor.processRaw(t.tx.transaction.signatures[0], t.tx);
    expect(derived(app.store)).toEqual(oneShot);
    app.store.resetDerived();
    for (const t of [...f.transactions].reverse()) app.processor.processRaw(t.tx.transaction.signatures[0], t.tx);
    expect(derived(app.store)).toEqual(oneShot);
    app.close();
  });

  it('a changed deployment fingerprint (e.g. a new builder code) re-derives on open', async () => {
    const db = tmpDb();
    const chain = FixtureChain.fromFixture(f);
    let app = await createApp(cfgFor(db, { pageLimit: 1000 }), { rpc: chain, engine, now: () => f.head.time });
    await drain(app, chain, f.head.slot);
    const fp = app.store.meta('derived_fingerprint');
    app.close();
    app = await createApp(cfgFor(db, { pageLimit: 1000, builderAuthorities: ['ALsag6ZEbdv1i7jKjWfB1qVRVCVS9QqXT6phjCSLuw1Z'] }), { rpc: chain, engine, now: () => f.head.time });
    expect(app.store.meta('derived_fingerprint')).not.toBe(fp);
    expect(derived(app.store)).toEqual(oneShot);
    app.close();
  });
});

describe('tail when the stored head was dropped by a fork', () => {
  it('stops at the head slot instead of paging through history', async () => {
    const chain = FixtureChain.fromFixture(f, f.transactions[20].tx.slot);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 2 }), { rpc: chain, engine, now: () => f.head.time });
    await drain(app, chain, f.transactions[20].tx.slot);
    // forge a head signature the node does not know, at the real head's slot
    app.store.run("UPDATE cursors SET newest_signature = 'forked' || address");
    const before = chain.calls.getSignaturesForAddress ?? 0;
    await drain(app, chain, f.head.slot);
    const pages = (chain.calls.getSignaturesForAddress ?? 0) - before;
    expect(pages).toBeLessThan(60);
    expect(derived(app.store)).toEqual(oneShot);
    app.close();
  });
});

describe('shutdown (SIGTERM) inside a fetch backlog', () => {
  it('an aborted cycle stops between RPC calls, keeps what it fetched, and a restart completes with nothing lost', async () => {
    const db = tmpDb();
    const chain = FixtureChain.fromFixture(f);
    let app = await createApp(cfgFor(db, { pageLimit: 1000, fetchBatch: 5 }), { rpc: chain, engine, now: () => f.head.time });
    const ac = new AbortController();
    const real = chain.getTransaction.bind(chain);
    let calls = 0;
    chain.getTransaction = async (sig: string) => {
      calls++;
      if (calls === 7) ac.abort(); // SIGTERM arrives while the 7th fetch is in flight
      return real(sig);
    };
    const t0 = Date.now();
    const st = await app.indexer.cycle({ signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls).toBe(7); // no fetch after the abort
    expect(st.fetched).toBe(7);
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM raw_txs')!.n).toBe(7); // the in-flight one is committed too
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM sig_queue')!.n).toBe(f.transactions.length - 7);
    expect(st.accounts).toBe(0); // the account sweep was skipped
    // an abort mid-listing commits nothing for that address: its head does not move
    const ac2 = new AbortController();
    ac2.abort();
    expect(await app.indexer.listAddress(f.ids.rungs, ac2.signal)).toBe(0);
    app.close();
    chain.getTransaction = real;
    app = await createApp(cfgFor(db, { pageLimit: 1000, fetchBatch: 5 }), { rpc: chain, engine, now: () => f.head.time });
    await drain(app, chain, f.head.slot);
    expect(derived(app.store)).toEqual(oneShot);
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM raw_txs')!.n).toBe(f.transactions.length);
    app.close();
  });

  it('run(signal) returns promptly when aborted during the backlog', async () => {
    const chain = FixtureChain.fromFixture(f);
    const app = await createApp(cfgFor(':memory:', { pageLimit: 1000, fetchBatch: 2, pollIntervalMs: 60_000 }), { rpc: chain, engine, now: () => f.head.time });
    const ac = new AbortController();
    const real = chain.getTransaction.bind(chain);
    chain.getTransaction = async (sig: string) => {
      await new Promise((r) => setTimeout(r, 20)); // a slow node
      return real(sig);
    };
    const t0 = Date.now();
    const done = app.indexer.run(ac.signal);
    setTimeout(() => ac.abort(), 100);
    await done;
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM sig_queue')!.n).toBeGreaterThan(0); // stopped inside the backlog
    app.close();
  });
});
