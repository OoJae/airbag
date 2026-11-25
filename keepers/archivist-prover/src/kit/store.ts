/**
 * Restart-safe keeper state in SQLite (node:sqlite, built into Node ≥ 22.13).
 *
 * The chain is the source of truth: every tick re-reads it. The store only
 * remembers what the chain cannot tell us cheaply: transactions in flight (so a
 * restart does not double-send), the lookup tables we created, the on-chain posts
 * we used (the public archive index), and per-keeper plans. Amounts and other
 * u64/i128 values are stored as decimal TEXT; times and slots as INTEGER.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface Migration {
  id: string;
  sql: string;
}

const KIT_MIGRATIONS: Migration[] = [
  {
    id: 'kit-001',
    sql: `
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS txs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ref TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        signature TEXT,
        status TEXT NOT NULL,
        err TEXT,
        custom_code INTEGER,
        cu INTEGER,
        size INTEGER,
        slot INTEGER,
        last_valid INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS txs_ref ON txs(ref);
      CREATE INDEX IF NOT EXISTS txs_status ON txs(status);
      CREATE TABLE IF NOT EXISTS alts (
        k TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        authority TEXT NOT NULL,
        addresses TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        ready_slot INTEGER NOT NULL DEFAULT 0,
        retired INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset TEXT NOT NULL,
        feed TEXT NOT NULL,
        publish_time INTEGER NOT NULL,
        price TEXT NOT NULL,
        conf TEXT NOT NULL,
        exponent INTEGER NOT NULL,
        account TEXT NOT NULL,
        signature TEXT,
        slot INTEGER,
        purpose TEXT NOT NULL,
        source TEXT NOT NULL,
        ref TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS posts_feed_time ON posts(feed, publish_time);
    `,
  },
  {
    // the lookup tables each transaction used (close-out never closes a table a
    // transaction in flight may still use), the fee it paid, and the close-out ledger
    id: 'kit-002',
    sql: `
      ALTER TABLE txs ADD COLUMN alts TEXT;
      ALTER TABLE txs ADD COLUMN fee INTEGER;
      CREATE TABLE IF NOT EXISTS alt_closeout (
        address TEXT PRIMARY KEY,
        role TEXT,
        rung TEXT,
        state TEXT NOT NULL,
        done_since INTEGER,
        lamports INTEGER,
        deactivation_slot INTEGER,
        deactivate_sig TEXT,
        close_sig TEXT,
        note TEXT,
        updated_at INTEGER NOT NULL
      );
    `,
  },
];

export type TxStatus = 'sent' | 'confirmed' | 'failed' | 'dry';

export interface TxRow {
  id: number;
  ref: string;
  kind: string;
  label: string;
  signature: string | null;
  status: TxStatus;
  err: string | null;
  custom_code: number | null;
  cu: number | null;
  size: number | null;
  slot: number | null;
  last_valid: number | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  /** JSON list of the lookup tables the transaction used. */
  alts: string | null;
  fee: number | null;
}

/** One lookup table in the close-out ledger (kit/closeout.ts). */
export interface CloseoutRow {
  address: string;
  role: string | null;
  rung: string | null;
  state: string;
  done_since: number | null;
  lamports: number | null;
  deactivation_slot: number | null;
  deactivate_sig: string | null;
  close_sig: string | null;
  note: string | null;
  updated_at: number;
}

export interface PostRow {
  asset: string;
  feed: string;
  publish_time: number;
  price: string;
  conf: string;
  exponent: number;
  account: string;
  signature: string | null;
  slot: number | null;
  purpose: string;
  source: string;
  ref: string | null;
  created_at: number;
}

export interface AltRow {
  k: string;
  address: string;
  authority: string;
  addresses: string[];
  created_at: number;
  ready_slot: number;
  retired: number;
}

export class Store {
  readonly db: DatabaseSync;

  /** `path` ':memory:' for tests. */
  constructor(path: string, migrations: Migration[] = []) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.migrate([...KIT_MIGRATIONS, ...migrations]);
  }

  private migrate(list: Migration[]): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const done = new Set((this.db.prepare('SELECT id FROM migrations').all() as { id: string }[]).map((r) => r.id));
    for (const m of list) {
      if (done.has(m.id)) continue;
      this.db.exec('BEGIN');
      try {
        this.db.exec(m.sql);
        this.db.prepare('INSERT INTO migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now());
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  // ------------------------------------------------------------ key/value
  kv(k: string): string | undefined {
    return this.get<{ v: string }>('SELECT v FROM meta WHERE k = ?', k)?.v;
  }
  setKv(k: string, v: string): void {
    this.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  // ------------------------------------------------------------ transactions
  insertTx(t: { ref: string; kind: string; label: string; signature: string | null; status: TxStatus; size?: number; lastValid?: bigint; err?: string; alts?: string[] }): number {
    const now = Date.now();
    const prev = this.lastTx(t.ref);
    const attempts = prev ? prev.attempts + 1 : 1;
    this.run(
      'INSERT INTO txs (ref, kind, label, signature, status, err, size, last_valid, attempts, created_at, updated_at, alts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      t.ref,
      t.kind,
      t.label,
      t.signature,
      t.status,
      t.err ?? null,
      t.size ?? null,
      t.lastValid === undefined ? null : Number(t.lastValid > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : t.lastValid),
      attempts,
      now,
      now,
      t.alts?.length ? JSON.stringify(t.alts) : null,
    );
    return Number((this.get<{ id: number }>('SELECT last_insert_rowid() AS id') ?? { id: 0 }).id);
  }

  updateTx(id: number, u: { status: TxStatus; err?: string | null; customCode?: number | null; cu?: number | null; slot?: bigint | null; fee?: bigint | null }): void {
    this.run(
      'UPDATE txs SET status = ?, err = ?, custom_code = ?, cu = ?, slot = ?, fee = ?, updated_at = ? WHERE id = ?',
      u.status,
      u.err ?? null,
      u.customCode ?? null,
      u.cu ?? null,
      u.slot === undefined || u.slot === null ? null : Number(u.slot),
      u.fee === undefined || u.fee === null ? null : Number(u.fee),
      Date.now(),
      id,
    );
  }

  /**
   * Transactions still in flight (sent, not yet confirmed or failed, younger than
   * `withinMs`) that use the lookup table `table`. A 'sent' row older than a
   * blockhash lifetime can no longer land (a crash mid-send leaves such rows).
   */
  inFlightUsing(table: string, withinMs = 120_000, nowMs = Date.now()): TxRow[] {
    return this.all<TxRow>("SELECT * FROM txs WHERE status = 'sent' AND updated_at >= ? AND alts LIKE ?", nowMs - withinMs, `%"${table}"%`);
  }

  // ------------------------------------------------------------ lookup-table close-out
  closeout(address: string): CloseoutRow | undefined {
    return this.get<CloseoutRow>('SELECT * FROM alt_closeout WHERE address = ?', address);
  }
  closeouts(): CloseoutRow[] {
    return this.all<CloseoutRow>('SELECT * FROM alt_closeout ORDER BY updated_at');
  }
  putCloseout(r: Partial<CloseoutRow> & { address: string; state: string }): void {
    const prev = this.closeout(r.address);
    const m = { role: null, rung: null, done_since: null, lamports: null, deactivation_slot: null, deactivate_sig: null, close_sig: null, note: null, ...(prev ?? {}), ...r, updated_at: Date.now() };
    this.run(
      `INSERT INTO alt_closeout (address, role, rung, state, done_since, lamports, deactivation_slot, deactivate_sig, close_sig, note, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(address) DO UPDATE SET role = excluded.role, rung = excluded.rung, state = excluded.state, done_since = excluded.done_since, lamports = excluded.lamports,
         deactivation_slot = excluded.deactivation_slot, deactivate_sig = excluded.deactivate_sig, close_sig = excluded.close_sig, note = excluded.note, updated_at = excluded.updated_at`,
      m.address,
      m.role,
      m.rung,
      m.state,
      m.done_since,
      m.lamports,
      m.deactivation_slot,
      m.deactivate_sig,
      m.close_sig,
      m.note,
      m.updated_at,
    );
  }

  lastTx(ref: string): TxRow | undefined {
    return this.get<TxRow>('SELECT * FROM txs WHERE ref = ? ORDER BY id DESC LIMIT 1', ref);
  }

  txsByStatus(status: TxStatus): TxRow[] {
    return this.all<TxRow>('SELECT * FROM txs WHERE status = ? ORDER BY id', status);
  }

  // ------------------------------------------------------------ lookup tables
  putAlt(a: Omit<AltRow, 'retired'> & { retired?: number }): void {
    this.run(
      `INSERT INTO alts (k, address, authority, addresses, created_at, ready_slot, retired) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(k) DO UPDATE SET address = excluded.address, authority = excluded.authority, addresses = excluded.addresses,
         ready_slot = excluded.ready_slot, retired = excluded.retired`,
      a.k,
      a.address,
      a.authority,
      JSON.stringify(a.addresses),
      a.created_at,
      a.ready_slot,
      a.retired ?? 0,
    );
  }
  alt(k: string): AltRow | undefined {
    const r = this.get<Omit<AltRow, 'addresses'> & { addresses: string }>('SELECT * FROM alts WHERE k = ?', k);
    return r ? { ...r, addresses: JSON.parse(r.addresses) as string[] } : undefined;
  }
  alts(): AltRow[] {
    return this.all<Omit<AltRow, 'addresses'> & { addresses: string }>('SELECT * FROM alts').map((r) => ({ ...r, addresses: JSON.parse(r.addresses) as string[] }));
  }

  // ------------------------------------------------------------ the public post index
  insertPost(p: Omit<PostRow, 'created_at'>): void {
    this.run(
      'INSERT INTO posts (asset, feed, publish_time, price, conf, exponent, account, signature, slot, purpose, source, ref, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      p.asset,
      p.feed,
      p.publish_time,
      p.price,
      p.conf,
      p.exponent,
      p.account,
      p.signature,
      p.slot,
      p.purpose,
      p.source,
      p.ref,
      Date.now(),
    );
  }
  posts(sinceMs = 0): PostRow[] {
    return this.all<PostRow>('SELECT asset, feed, publish_time, price, conf, exponent, account, signature, slot, purpose, source, ref, created_at FROM posts WHERE created_at >= ? ORDER BY id', sinceMs);
  }

  close(): void {
    this.db.close();
  }
}
