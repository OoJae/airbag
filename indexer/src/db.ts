/**
 * Storage on node:sqlite (WAL). Three layers:
 *
 * 1. Ingestion state — `cursors` (per polled address: tail head + backfill frontier),
 *    `sig_queue` (signatures listed but not yet fetched; retries with backoff),
 *    `raw_txs` / `aux_txs` (the getTransaction JSON exactly as received; aux = prover
 *    posts fetched to link a proof to its signed print). Listing a page and moving the
 *    cursor happen in one SQLite transaction, as do fetching a transaction and dequeuing
 *    it, so a crash at any point loses nothing and duplicates nothing.
 * 2. Derived tables — a pure function of raw_txs + aux_txs. Each transaction is
 *    processed in one SQLite transaction that first deletes that signature's rows, then
 *    writes them; entity rows (rungs, claims, fixings) are written column-by-column by
 *    the event that owns the column, so processing is idempotent and independent of
 *    the order in which transactions arrive. `reindex` drops and rebuilds them.
 * 3. Account snapshots — `accounts_latest`, `market_snapshots` (pm-AMM Market diffs),
 *    `vault_snapshots`, written by the account poller only when the data changes.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** Bump when the derived schema or the processing rules change: the store re-derives everything on open. */
export const DERIVED_VERSION = 1;
export const SCHEMA_VERSION = 1;

const INGEST_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cursors (
  address TEXT PRIMARY KEY,
  newest_signature TEXT, newest_slot INTEGER,
  oldest_signature TEXT, oldest_slot INTEGER,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  pages INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS sig_queue (
  signature TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  block_time INTEGER,
  source_address TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL DEFAULT 0,
  gave_up INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS sig_queue_due ON sig_queue(gave_up, next_try_at, slot);
CREATE TABLE IF NOT EXISTS raw_txs (
  signature TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  tx_index INTEGER,
  block_time INTEGER,
  failed INTEGER NOT NULL,
  json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  processed_version INTEGER NOT NULL DEFAULT 0,
  process_error TEXT
);
CREATE INDEX IF NOT EXISTS raw_txs_order ON raw_txs(slot, tx_index);
CREATE INDEX IF NOT EXISTS raw_txs_pending ON raw_txs(processed_version);
CREATE TABLE IF NOT EXISTS aux_txs (
  signature TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  block_time INTEGER,
  purpose TEXT NOT NULL,
  json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  processed_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS enrich_done (address TEXT PRIMARY KEY, found INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS team_wallets (address TEXT PRIMARY KEY, label TEXT);
CREATE TABLE IF NOT EXISTS accounts_latest (
  address TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  slot INTEGER NOT NULL,
  owner TEXT,
  lamports INTEGER,
  data_hash TEXT,
  decoded TEXT
);
CREATE TABLE IF NOT EXISTS market_snapshots (
  market TEXT NOT NULL,
  slot INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  pool_price REAL,
  pool_z REAL,
  reserve_yes_bits TEXT,
  reserve_no_bits TEXT,
  l_zero_bits TEXT,
  total_lp_shares_bits TEXT,
  last_accrual_ts INTEGER,
  resolved INTEGER,
  winning_side INTEGER,
  vault_usdc INTEGER,
  yes_supply INTEGER,
  no_supply INTEGER,
  data_hash TEXT NOT NULL,
  PRIMARY KEY (market, slot)
);
CREATE TABLE IF NOT EXISTS vault_snapshots (
  slot INTEGER PRIMARY KEY,
  observed_at INTEGER NOT NULL,
  reserve_usdc INTEGER,
  locked_total INTEGER,
  open_claims INTEGER,
  data_hash TEXT NOT NULL,
  decoded TEXT NOT NULL
);
`;

const DERIVED_TABLES = [
  'txs',
  'events',
  'rungs',
  'claims',
  'payouts',
  'proofs',
  'pyth_prints',
  'fixings',
  'checkpoints',
  'vault_flows',
  'fee_flows',
  'swaps',
  'flight_orders',
  'vol_samples',
  'breakers',
  'program_upgrades',
];

const DERIVED_SCHEMA = `
CREATE TABLE IF NOT EXISTS txs (
  signature TEXT PRIMARY KEY, slot INTEGER NOT NULL, tx_index INTEGER, block_time INTEGER,
  fee_payer TEXT, signers TEXT, failed INTEGER NOT NULL, err TEXT, error_code INTEGER,
  fee INTEGER, cu INTEGER, instructions TEXT, logs_truncated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS txs_slot ON txs(slot);
CREATE TABLE IF NOT EXISTS events (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, program TEXT NOT NULL, name TEXT NOT NULL,
  data TEXT NOT NULL, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, seq)
);
CREATE INDEX IF NOT EXISTS events_name ON events(name, slot);
CREATE TABLE IF NOT EXISTS rungs (
  rung TEXT PRIMARY KEY, market TEXT, market_id TEXT, fixing TEXT,
  asset INTEGER, direction INTEGER, barrier_e8 INTEGER, end_ts INTEGER, seed_price_bps INTEGER, class INTEGER,
  created_sig TEXT, created_slot INTEGER, created_at INTEGER,
  seed_amount INTEGER, seed_lp_shares_bits TEXT, seed_z_pool_bits TEXT, seed_z_anchor_bits TEXT, seed_sig TEXT,
  escrow TEXT, escrow_sig TEXT,
  final_lock_sig TEXT, final_lock_at INTEGER,
  settled_sig TEXT, settled_at INTEGER, yes_won INTEGER, settle_value_e18 TEXT
);
CREATE INDEX IF NOT EXISTS rungs_market ON rungs(market);
CREATE TABLE IF NOT EXISTS claims (
  claim TEXT PRIMARY KEY, owner TEXT, rung TEXT,
  cover INTEGER, t0 INTEGER, amount_in INTEGER, fee_in INTEGER, tokens_out INTEGER, p_bar_bits TEXT,
  premium INTEGER, loading INTEGER, dstar_bps INTEGER, path_mult_e4 INTEGER, mode INTEGER,
  buy_sig TEXT, buy_slot INTEGER, buy_time INTEGER,
  paid_sig TEXT, paid_slot INTEGER, paid_time INTEGER, paid_rule INTEGER, paid_publish_time INTEGER, paid_destination TEXT,
  sold_sig TEXT, sold_time INTEGER, sold_for INTEGER,
  expired_sig TEXT, expired_time INTEGER,
  closed_sig TEXT, closed_time INTEGER, closed_status INTEGER
);
CREATE INDEX IF NOT EXISTS claims_owner ON claims(owner);
CREATE INDEX IF NOT EXISTS claims_rung ON claims(rung);
CREATE TABLE IF NOT EXISTS payouts (
  claim TEXT PRIMARY KEY, signature TEXT NOT NULL, slot INTEGER NOT NULL, block_time INTEGER,
  owner TEXT, destination TEXT, cover INTEGER, rule INTEGER, publish_time INTEGER,
  rung TEXT, prover TEXT, posted_slot INTEGER, price_e18 TEXT, source TEXT,
  latency_s INTEGER, latency_slots INTEGER
);
CREATE INDEX IF NOT EXISTS payouts_sig ON payouts(signature);
CREATE TABLE IF NOT EXISTS proofs (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, rung TEXT, prover TEXT, rule INTEGER, publish_time INTEGER,
  price_e18 TEXT, posted_slot INTEGER, source TEXT, claims_paid INTEGER, cover_paid INTEGER, single_rule_paid INTEGER,
  slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, seq)
);
CREATE INDEX IF NOT EXISTS proofs_rung ON proofs(rung);
CREATE TABLE IF NOT EXISTS pyth_prints (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, origin TEXT NOT NULL, program TEXT, kind TEXT,
  price_account TEXT, feed_id TEXT, publish_time INTEGER, prev_publish_time INTEGER,
  price TEXT, conf TEXT, exponent INTEGER, ema_price TEXT,
  slot INTEGER, block_time INTEGER, vaa_hex TEXT, message_hex TEXT, proof_json TEXT,
  PRIMARY KEY (signature, seq)
);
CREATE INDEX IF NOT EXISTS pyth_prints_feed ON pyth_prints(feed_id, publish_time);
CREATE INDEX IF NOT EXISTS pyth_prints_account ON pyth_prints(price_account);
CREATE TABLE IF NOT EXISTS fixings (
  fixing TEXT PRIMARY KEY, asset INTEGER, end_ts INTEGER,
  settled_sig TEXT, settled_at INTEGER, mode INTEGER, value_e18 TEXT
);
CREATE TABLE IF NOT EXISTS checkpoints (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, fixing TEXT NOT NULL, slot_index INTEGER NOT NULL,
  kind TEXT NOT NULL, publish_time INTEGER, price TEXT, exponent INTEGER, value_e18 TEXT, source TEXT,
  chainlink INTEGER, outcome INTEGER, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, seq)
);
CREATE INDEX IF NOT EXISTS checkpoints_fixing ON checkpoints(fixing, slot_index);
CREATE TABLE IF NOT EXISTS vault_flows (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, rung TEXT,
  amount INTEGER NOT NULL, reserve_delta INTEGER NOT NULL, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, seq, kind)
);
CREATE TABLE IF NOT EXISTS fee_flows (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, market TEXT,
  amount INTEGER NOT NULL, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, seq, kind)
);
CREATE TABLE IF NOT EXISTS swaps (
  signature TEXT NOT NULL, outer_index INTEGER NOT NULL, inner_index INTEGER NOT NULL,
  market TEXT, rung TEXT, direction INTEGER, amount_in INTEGER, min_output INTEGER,
  signer TEXT, wallet TEXT, caller TEXT, outer_program TEXT, context TEXT,
  fee_paying INTEGER NOT NULL, usdc_volume INTEGER, dao_fee INTEGER, creator_fee INTEGER,
  slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, outer_index, inner_index)
);
CREATE INDEX IF NOT EXISTS swaps_wallet ON swaps(wallet);
CREATE INDEX IF NOT EXISTS swaps_market ON swaps(market);
CREATE TABLE IF NOT EXISTS flight_orders (
  signature TEXT NOT NULL, ix_index INTEGER NOT NULL, builder_authority TEXT, builder_trader_account TEXT,
  trader_wallet TEXT, trader_account TEXT, orderbook TEXT, inner_kind TEXT, side TEXT,
  price_in_ticks TEXT, num_base_lots TEXT, num_quote_lots TEXT, min_base_lots_to_fill TEXT, min_quote_lots_to_fill TEXT,
  self_trade_behavior TEXT, match_limit TEXT, client_order_id TEXT, last_valid_slot TEXT, reduce_only INTEGER, cancel_existing INTEGER,
  fee_bps_override TEXT, ours INTEGER NOT NULL, with_buy_claim INTEGER NOT NULL, failed INTEGER NOT NULL,
  phoenix_return_b64 TEXT, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, ix_index)
);
CREATE TABLE IF NOT EXISTS vol_samples (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, asset INTEGER, grid_ts INTEGER, publish_time INTEGER, price TEXT,
  var_bits TEXT, return_sigmas_e4 INTEGER, rebased INTEGER, step INTEGER, span_s INTEGER, slot INTEGER, block_time INTEGER,
  PRIMARY KEY (signature, seq)
);
CREATE TABLE IF NOT EXISTS breakers (
  signature TEXT NOT NULL, seq INTEGER NOT NULL, kind INTEGER, asset INTEGER, halted_until INTEGER, detail TEXT,
  slot INTEGER, block_time INTEGER,
  PRIMARY KEY (signature, seq)
);
CREATE TABLE IF NOT EXISTS program_upgrades (
  signature TEXT NOT NULL, ix_index INTEGER NOT NULL, program TEXT NOT NULL, label TEXT, kind TEXT NOT NULL,
  authority TEXT, slot INTEGER NOT NULL, block_time INTEGER,
  PRIMARY KEY (signature, ix_index)
);
CREATE VIEW IF NOT EXISTS claims_v AS
  SELECT c.*,
    CASE WHEN c.paid_sig IS NOT NULL THEN 'paid' WHEN c.sold_sig IS NOT NULL THEN 'sold'
         WHEN c.expired_sig IS NOT NULL THEN 'expired' WHEN c.buy_sig IS NOT NULL THEN 'open' ELSE 'unknown' END AS status,
    CASE WHEN c.closed_sig IS NOT NULL THEN 1 ELSE 0 END AS closed,
    CASE WHEN t.address IS NOT NULL THEN 'team' ELSE 'outside' END AS wallet_class
  FROM claims c LEFT JOIN team_wallets t ON t.address = c.owner;
`;

export type Row = Record<string, SQLInputValue>;

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;');
    this.db.exec(INGEST_SCHEMA);
    this.db.exec(DERIVED_SCHEMA);
    if (this.meta('schema_version') === undefined) this.setMeta('schema_version', String(SCHEMA_VERSION));
  }

  close(): void {
    this.db.close();
  }

  meta(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** Runs `f` in one SQLite transaction (all or nothing). */
  tx<T>(f: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = f();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  get<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** INSERT … ON CONFLICT(key) DO UPDATE of only the given columns (NULLs never overwrite). */
  upsert(table: string, key: string[], row: Row): void {
    const cols = Object.keys(row);
    const updates = cols.filter((c) => !key.includes(c)).map((c) => `${c} = COALESCE(excluded.${c}, ${table}.${c})`);
    const sql =
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ` +
      (updates.length ? `ON CONFLICT(${key.join(', ')}) DO UPDATE SET ${updates.join(', ')}` : `ON CONFLICT(${key.join(', ')}) DO NOTHING`);
    this.db.prepare(sql).run(...cols.map((c) => row[c]));
  }

  insert(table: string, row: Row, mode: 'REPLACE' | 'IGNORE' = 'REPLACE'): void {
    const cols = Object.keys(row);
    this.db.prepare(`INSERT OR ${mode} INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }

  /** Replaces the configured team list (queries join on it; no reindex needed). */
  setTeamWallets(addresses: string[]): void {
    this.tx(() => {
      this.run('DELETE FROM team_wallets');
      for (const a of addresses) this.insert('team_wallets', { address: a, label: 'config' }, 'IGNORE');
    });
  }

  /** Drops every derived row; raw transactions, cursors and account snapshots stay. */
  resetDerived(): void {
    this.tx(() => {
      for (const t of DERIVED_TABLES) this.run(`DELETE FROM ${t}`);
      this.run('UPDATE raw_txs SET processed_version = 0, process_error = NULL');
      this.run('UPDATE aux_txs SET processed_version = 0');
    });
  }

  /** Gives transactions parked by a processing error another chance (called on start: a code fix + restart retries them). */
  retryProcessErrors(): number {
    return Number(this.db.prepare('UPDATE raw_txs SET process_error = NULL WHERE process_error IS NOT NULL').run().changes);
  }

  /** Deletes the rows a signature produced, so re-processing it is idempotent. */
  deleteBySignature(signature: string): void {
    for (const t of ['txs', 'events', 'payouts', 'proofs', 'pyth_prints', 'checkpoints', 'vault_flows', 'fee_flows', 'swaps', 'flight_orders', 'vol_samples', 'breakers', 'program_upgrades']) {
      this.run(`DELETE FROM ${t} WHERE signature = ?`, signature);
    }
  }
}
