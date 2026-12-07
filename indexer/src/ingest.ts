/**
 * Ingestion: getSignaturesForAddress → sig_queue → getTransaction → raw_txs →
 * Processor, for every polled address (the three programs, the pm-AMM, our Flight
 * builders), plus proof enrichment and the account poller.
 *
 * Per address the cursor keeps two ends:
 * - **tail** (`newest_signature`): each cycle lists everything newer (`until`), pages
 *   back with `before`, enqueues it, and only then moves the head, in one SQLite
 *   transaction — a crash before that re-lists the same range (enqueueing is idempotent);
 * - **backfill** (`oldest_signature`): up to `maxPagesPerCycle` older pages per cycle,
 *   each page and the frontier move committed together, until the history (or
 *   `backfill.minSlot`) is exhausted.
 * The fetch queue is drained oldest slot first; a null or failed getTransaction is
 * retried with exponential backoff and parked after `maxAttempts`.
 *
 * Shutdown: `run(signal)` passes the signal down, and every loop checks it between RPC
 * calls (between addresses, tail and backfill pages, fetches, enrichments), so SIGTERM
 * stops the work within one RPC call even deep in a fetch backlog. Nothing is lost: every
 * fetched transaction and every backfill page is committed on its own, and an interrupted
 * tail listing commits nothing (its cursor head does not move, so the range is re-listed).
 */
import type { IndexerConfig } from './config.js';
import { pollAddresses } from './config.js';
import type { Store } from './db.js';
import type { AccountPoller } from './accounts.js';
import { pythPosts, txView } from './decode.js';
import type { Processor } from './process.js';
import type { ChainSource, RpcTransaction, SignatureInfo } from './types.js';

export interface CycleStats {
  listed: number;
  fetched: number;
  processed: number;
  enriched: number;
  accounts: number;
  errors: string[];
  chainSlot: number | null;
}

export type Logger = (msg: string, extra?: Record<string, unknown>) => void;

const nowS = () => Math.floor(Date.now() / 1000);

export class Indexer {
  readonly store: Store;
  readonly rpc: ChainSource;
  readonly cfg: IndexerConfig;
  readonly processor: Processor;
  readonly poller: AccountPoller | null;
  readonly log: Logger;
  /** Wall clock used for retry scheduling and the account sweep (tests inject one). */
  clock: () => number = nowS;
  private lastAccountsAt = 0;
  cycles = 0;
  lastCycle: CycleStats | null = null;

  constructor(o: { store: Store; rpc: ChainSource; cfg: IndexerConfig; processor: Processor; poller?: AccountPoller | null; log?: Logger }) {
    this.store = o.store;
    this.rpc = o.rpc;
    this.cfg = o.cfg;
    this.processor = o.processor;
    this.poller = o.poller ?? null;
    this.log = o.log ?? (() => undefined);
  }

  /**
   * The lowest slot the backfill reaches (config.ts `backfill`): the configured floor, else the
   * one fixed at the first cycle (chain slot − `recentSlots`, kept in meta `backfill_min_slot`
   * so restarts do not move it); null until a chain slot is known.
   */
  backfillFloor(chainSlot?: number | null): number | null {
    if (this.cfg.backfill.minSlot !== null) return this.cfg.backfill.minSlot;
    const m = this.store.meta('backfill_min_slot');
    if (m !== undefined && m !== '') return Number(m);
    if (chainSlot === null || chainSlot === undefined) return null;
    const floor = Math.max(0, chainSlot - this.cfg.backfill.recentSlots);
    this.store.setMeta('backfill_min_slot', String(floor));
    this.log('backfill floor fixed', { minSlot: floor, chainSlot, recentSlots: this.cfg.backfill.recentSlots, override: 'AIRBAG_INDEXER_BACKFILL_MIN_SLOT' });
    return floor;
  }

  private enqueue(sigs: SignatureInfo[], source: string): number {
    let n = 0;
    for (const s of sigs) {
      if (this.store.get('SELECT 1 FROM raw_txs WHERE signature = ?', s.signature)) continue;
      const r = this.store.db
        .prepare('INSERT OR IGNORE INTO sig_queue(signature, slot, block_time, source_address) VALUES (?, ?, ?, ?)')
        .run(s.signature, s.slot, s.blockTime ?? null, source);
      n += Number(r.changes);
    }
    return n;
  }

  /** Lists new signatures of one address (tail), then backfill pages. Returns how many were enqueued. */
  async listAddress(address: string, signal?: AbortSignal): Promise<number> {
    const limit = this.cfg.pageLimit;
    type Cursor = { newest_signature: string | null; newest_slot: number | null; oldest_signature: string | null; backfill_done: number; pages: number };
    const read = () =>
      this.store.get<Cursor>('SELECT newest_signature, newest_slot, oldest_signature, backfill_done, pages FROM cursors WHERE address = ?', address);
    let c = read();
    let n = 0;
    const minSlot = this.backfillFloor();
    if (minSlot === null) throw new Error('the backfill floor is not fixed yet (no chain slot read)');
    if (!c || !c.newest_signature) {
      // first contact: the newest page is both the tail head and the first backfill page
      const page = await this.rpc.getSignaturesForAddress(address, { limit });
      const keep = page.filter((s) => s.slot >= minSlot);
      this.store.tx(() => {
        n += this.enqueue(keep, address);
        this.store.insert('cursors', {
          address,
          newest_signature: page[0]?.signature ?? null,
          newest_slot: page[0]?.slot ?? null,
          oldest_signature: page.at(-1)?.signature ?? null,
          oldest_slot: page.at(-1)?.slot ?? null,
          backfill_done: !this.cfg.backfill.enabled || page.length < limit || keep.length < page.length ? 1 : 0,
          pages: 1,
          updated_at: this.clock(),
        });
      });
      c = read()!;
    } else {
      // tail
      const fresh: SignatureInfo[] = [];
      let before: string | undefined;
      for (;;) {
        // aborted mid-tail: commit nothing, so the head stays and the whole range is re-listed next run
        if (signal?.aborted) return n;
        const page = await this.rpc.getSignaturesForAddress(address, { limit, until: c.newest_signature, before });
        // a head dropped by a fork never matches `until`: stop once the pages are older than the head's slot
        const headSlot = c.newest_slot;
        const newer = headSlot === null ? page : page.filter((x) => x.slot >= headSlot);
        fresh.push(...newer);
        if (page.length < limit || newer.length < page.length || fresh.length >= 100_000) break;
        before = page.at(-1)!.signature;
      }
      if (fresh.length) {
        this.store.tx(() => {
          n += this.enqueue(fresh, address);
          this.store.run('UPDATE cursors SET newest_signature = ?, newest_slot = ?, updated_at = ? WHERE address = ?', fresh[0].signature, fresh[0].slot, this.clock(), address);
        });
      }
    }
    // backfill
    if (this.cfg.backfill.enabled && !c.backfill_done) {
      let oldest = c.oldest_signature;
      for (let p = 0; p < this.cfg.backfill.maxPagesPerCycle && oldest && !signal?.aborted; p++) {
        const page = await this.rpc.getSignaturesForAddress(address, { limit, before: oldest });
        const keep = page.filter((s) => s.slot >= minSlot);
        const done = page.length < limit || keep.length < page.length;
        this.store.tx(() => {
          n += this.enqueue(keep, address);
          this.store.run(
            'UPDATE cursors SET oldest_signature = COALESCE(?, oldest_signature), oldest_slot = COALESCE(?, oldest_slot), backfill_done = ?, pages = pages + 1, updated_at = ? WHERE address = ?',
            page.at(-1)?.signature ?? null,
            page.at(-1)?.slot ?? null,
            done ? 1 : 0,
            this.clock(),
            address,
          );
        });
        if (done) break;
        oldest = page.at(-1)!.signature;
      }
    }
    return n;
  }

  /** Fetches due queued signatures (oldest slot first). */
  async fetchQueued(max = this.cfg.fetchBatch, signal?: AbortSignal): Promise<number> {
    const due = this.store.all<{ signature: string; attempts: number }>(
      'SELECT signature, attempts FROM sig_queue WHERE gave_up = 0 AND next_try_at <= ? ORDER BY slot, signature LIMIT ?',
      this.clock(),
      max,
    );
    let n = 0;
    for (const q of due) {
      if (signal?.aborted) break; // each fetched transaction is already committed
      let tx: RpcTransaction | null = null;
      let error: string | null = null;
      try {
        tx = await this.rpc.getTransaction(q.signature);
        if (!tx) error = 'getTransaction returned null';
      } catch (e) {
        error = (e as Error).message;
      }
      if (tx) {
        const t = tx;
        this.store.tx(() => {
          this.store.insert(
            'raw_txs',
            {
              signature: q.signature,
              slot: Number(t.slot),
              tx_index: t.transactionIndex ?? null,
              block_time: t.blockTime === null || t.blockTime === undefined ? null : Number(t.blockTime),
              failed: !t.meta || t.meta.err !== null ? 1 : 0,
              json: JSON.stringify(t),
              fetched_at: this.clock(),
              processed_version: 0,
            },
            'IGNORE',
          );
          this.store.run('DELETE FROM sig_queue WHERE signature = ?', q.signature);
        });
        n++;
      } else {
        const attempts = q.attempts + 1;
        this.store.run(
          'UPDATE sig_queue SET attempts = ?, next_try_at = ?, gave_up = ?, last_error = ? WHERE signature = ?',
          attempts,
          this.clock() + Math.min(600, 2 ** attempts),
          attempts >= this.cfg.maxAttempts ? 1 : 0,
          error,
          q.signature,
        );
        this.log('fetch retry', { signature: q.signature, attempts, error });
      }
    }
    return n;
  }

  /**
   * Links proofs to their signed print when the post was a separate transaction:
   * lists the price account's history just before the proof and fetches posts until
   * one carries the proven publish time (stored in aux_txs, then processed).
   */
  async enrichProofs(max = this.cfg.enrichBatch, signal?: AbortSignal): Promise<number> {
    const rows = this.store.all<{ source: string; publish_time: number; signature: string }>(
      `SELECT p.source, p.publish_time, p.signature FROM proofs p
        WHERE p.source IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pyth_prints x WHERE x.price_account = p.source AND x.publish_time = p.publish_time)
          AND NOT EXISTS (SELECT 1 FROM pyth_prints x WHERE x.signature = p.signature AND x.publish_time = p.publish_time)
          AND NOT EXISTS (SELECT 1 FROM enrich_done e WHERE e.address = p.source AND (e.found = 1 OR e.attempts >= 3))
        GROUP BY p.source LIMIT ?`,
      max,
    );
    let found = 0;
    for (const r of rows) {
      if (signal?.aborted) break;
      let ok = false;
      try {
        const sigs = await this.rpc.getSignaturesForAddress(r.source, { before: r.signature, limit: 10 });
        for (const s of sigs) {
          if (s.err) continue;
          if (this.store.get('SELECT 1 FROM aux_txs WHERE signature = ? UNION SELECT 1 FROM raw_txs WHERE signature = ?', s.signature, s.signature)) continue;
          const tx = await this.rpc.getTransaction(s.signature);
          if (!tx) continue;
          const posts = pythPosts(txView(tx, s.signature));
          if (!posts.some((p) => Number(p.publishTime) === r.publish_time)) continue;
          this.store.insert('aux_txs', {
            signature: s.signature,
            slot: Number(tx.slot),
            block_time: tx.blockTime ?? null,
            purpose: 'pyth_post',
            json: JSON.stringify(tx),
            fetched_at: this.clock(),
            processed_version: 0,
          });
          ok = true;
          break;
        }
      } catch (e) {
        this.log('enrich error', { source: r.source, error: (e as Error).message });
      }
      this.store.run(
        `INSERT INTO enrich_done(address, found, attempts, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(address) DO UPDATE SET found = MAX(found, excluded.found), attempts = attempts + 1, updated_at = excluded.updated_at`,
        r.source,
        ok ? 1 : 0,
        this.clock(),
      );
      if (ok) found++;
    }
    return found;
  }

  /**
   * One full pass. Errors in one stage are recorded and the next stages still run. With
   * `signal` aborted the pass stops between RPC calls (see the header) and returns.
   */
  async cycle(o: { forceAccounts?: boolean; signal?: AbortSignal } = {}): Promise<CycleStats> {
    const st: CycleStats = { listed: 0, fetched: 0, processed: 0, enriched: 0, accounts: 0, errors: [], chainSlot: null };
    const signal = o.signal;
    try {
      st.chainSlot = await this.rpc.getSlot();
      this.store.setMeta('chain_slot', String(st.chainSlot));
    } catch (e) {
      st.errors.push(`getSlot: ${(e as Error).message}`);
    }
    this.backfillFloor(st.chainSlot);
    for (const a of pollAddresses(this.cfg)) {
      if (signal?.aborted) break;
      try {
        st.listed += await this.listAddress(a, signal);
      } catch (e) {
        st.errors.push(`list ${a}: ${(e as Error).message}`);
      }
    }
    // drain what is due, processing as we go so the API sees progress
    for (let i = 0; i < 1_000 && !signal?.aborted; i++) {
      let k = 0;
      try {
        k = await this.fetchQueued(undefined, signal);
      } catch (e) {
        st.errors.push(`fetch: ${(e as Error).message}`);
      }
      st.fetched += k;
      try {
        st.processed += this.processor.processPending();
      } catch (e) {
        st.errors.push(`process: ${(e as Error).message}`);
      }
      if (k < this.cfg.fetchBatch) break;
    }
    try {
      st.enriched = signal?.aborted ? 0 : await this.enrichProofs(undefined, signal);
      if (st.enriched) st.processed += this.processor.processPending();
    } catch (e) {
      st.errors.push(`enrich: ${(e as Error).message}`);
    }
    const now = this.clock();
    if (this.poller && !signal?.aborted && (o.forceAccounts || now * 1000 - this.lastAccountsAt >= this.cfg.accountsIntervalMs)) {
      try {
        st.accounts = (await this.poller.poll(now)).changed;
        this.lastAccountsAt = now * 1000;
      } catch (e) {
        st.errors.push(`accounts: ${(e as Error).message}`);
      }
    }
    this.cycles++;
    this.lastCycle = st;
    this.store.setMeta('last_cycle_at', String(now));
    this.store.setMeta('last_cycle', JSON.stringify(st));
    if (st.errors.length) this.log('cycle errors', { errors: st.errors });
    return st;
  }

  /** Polls until `signal` aborts; one cycle at a time. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const t0 = Date.now();
      try {
        const st = await this.cycle({ signal });
        if (st.listed || st.fetched || st.accounts) this.log('cycle', { ...st });
      } catch (e) {
        this.log('cycle failed', { error: (e as Error).message });
      }
      // an abort during the cycle has already fired: a listener added now would never run
      if (signal.aborted) break;
      const wait = Math.max(0, this.cfg.pollIntervalMs - (Date.now() - t0));
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      });
    }
  }
}
