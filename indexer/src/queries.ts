/**
 * Read models for the API and /metrics. Amounts are USDC (or outcome-token) base
 * units, 6 decimals; i128 values and fixed-point bits are decimal strings.
 */
import { ASSET, type DeploymentKeys, FEED_IDS, tablesActivationEta } from '@airbag/sdk';

import { type PendingTables, TABLES_META, TABLES_STATUS } from './accounts.js';
import { calibrationReport } from './calibration.js';
import { DERIVED_VERSION, type Store } from './db.js';

export const ASSET_SYMBOL: Record<number, string> = Object.fromEntries(Object.entries(ASSET).map(([k, v]) => [v, k]));
export const feedForAsset = (asset: number): string | null => (FEED_IDS as Record<string, string>)[ASSET_SYMBOL[asset]] ?? null;

export interface QueryContext {
  store: Store;
  keys: DeploymentKeys;
  now: () => number;
}

const LATENCY_BUCKETS = [1, 2, 3, 5, 10, 15, 20, 30, 60, 120, 300, 600, 1800, 3600];

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

/** SQL for the wallet class of `col`: team (configured), protocol (our PDAs, escrows), or outside. */
export function walletClassSql(q: QueryContext, col: string): string {
  const k = q.keys;
  const pdas = [k.vaultAuthority, k.marketAuthority, k.claimsAuthority].map((a) => `'${a}'`).join(', ');
  return `CASE WHEN ${col} IN (SELECT address FROM team_wallets) THEN 'team'
               WHEN ${col} IN (${pdas}) OR ${col} IN (SELECT escrow FROM rungs WHERE escrow IS NOT NULL) THEN 'protocol'
               ELSE 'outside' END`;
}

export function status(q: QueryContext) {
  const s = q.store;
  const chainSlot = Number(s.meta('chain_slot') ?? 0) || null;
  const lastProcessed = s.get<{ slot: number | null }>('SELECT MAX(slot) AS slot FROM raw_txs WHERE processed_version = ?', DERIVED_VERSION)?.slot ?? null;
  const counts = s.get<{ raw: number; failed: number; pending: number }>(
    'SELECT COUNT(*) AS raw, COALESCE(SUM(failed), 0) AS failed, COALESCE(SUM(CASE WHEN processed_version < ? AND process_error IS NULL THEN 1 ELSE 0 END), 0) AS pending FROM raw_txs',
    DERIVED_VERSION,
  )!;
  const queue = s.get<{ due: number; parked: number }>('SELECT COALESCE(SUM(1 - gave_up), 0) AS due, COALESCE(SUM(gave_up), 0) AS parked FROM sig_queue')!;
  return {
    chainSlot,
    lastProcessedSlot: lastProcessed,
    lagSlots: chainSlot !== null && lastProcessed !== null ? Math.max(0, chainSlot - lastProcessed) : null,
    lastCycleAt: Number(s.meta('last_cycle_at') ?? 0) || null,
    lastCycle: s.meta('last_cycle') ? JSON.parse(s.meta('last_cycle')!) : null,
    accountsPolledSlot: Number(s.meta('accounts_polled_slot') ?? 0) || null,
    rawTransactions: counts.raw,
    failedTransactions: counts.failed,
    pendingProcessing: counts.pending,
    queue: { due: queue.due, parked: queue.parked },
    logsTruncated: s.get<{ n: number }>('SELECT COUNT(*) AS n FROM txs WHERE logs_truncated = 1')!.n,
    processErrors: s.all<{ signature: string; slot: number; process_error: string }>('SELECT signature, slot, process_error FROM raw_txs WHERE process_error IS NOT NULL ORDER BY slot LIMIT 20'),
    cursors: s.all('SELECT address, newest_slot, oldest_slot, backfill_done, pages FROM cursors ORDER BY address'),
    derivedVersion: DERIVED_VERSION,
    tables: tablesSummary(q),
  };
}

function metaJson<T>(q: QueryContext, key: string, fallback: T): T {
  const v = q.store.meta(key);
  if (!v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/** `Config.params.timelock_s` as the account poller last decoded it, or null (no Config read yet, or undecodable). */
export function configTimelockS(q: QueryContext): bigint | null {
  const row = q.store.get<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE kind = 'config' ORDER BY slot DESC LIMIT 1");
  try {
    const d = row?.decoded ? (JSON.parse(row.decoded) as { params?: { timelockS?: unknown } }) : null;
    const t = d?.params?.timelockS;
    return typeof t === 'string' || typeof t === 'number' || typeof t === 'bigint' ? BigInt(t) : null;
  } catch {
    return null;
  }
}

/**
 * The ETA `activate_tables` checks for a staged version (SDK `tablesActivationEta`, docs/TABLES.md
 * V2.19 S4): its stored `activates_at` while no version is active, else at least `staged_at +
 * timelock_s` (a version staged before the first activation stores an ETA below that). Null when
 * an input is unknown.
 */
export function effectiveActivatesAt(activeVersion: number | null, stagedAt: number | null, activatesAt: number | null, timelockS: bigint | null): number | null {
  if (activeVersion === null || stagedAt === null || activatesAt === null || timelockS === null) return null;
  return Number(tablesActivationEta(activeVersion, BigInt(activatesAt), BigInt(stagedAt), timelockS));
}

/** The pricing-tables roll in one line (status, dashboard, metrics): what the account poller read from Config. */
export function tablesSummary(q: QueryContext): {
  activeVersion: number | null;
  activeAddress: string | null;
  pendingVersion: number | null;
  /** The staged version's stored `activates_at`. */
  pendingActivatesAt: number | null;
  /** When `activate_tables` will accept it (`effectiveActivatesAt`); what displays show. */
  pendingEffectiveActivatesAt: number | null;
} {
  const a = q.store.meta(TABLES_META.active);
  const pending = metaJson<PendingTables[]>(q, TABLES_META.pending, []);
  const activeVersion = a === undefined || a === '' ? null : Number(a);
  const p = pending[0];
  return {
    activeVersion,
    activeAddress: q.store.meta(TABLES_META.activeAddress) || null,
    pendingVersion: p?.version ?? null,
    pendingActivatesAt: p?.activatesAt ?? null,
    pendingEffectiveActivatesAt: p ? effectiveActivatesAt(activeVersion, p.stagedAt, p.activatesAt, configTimelockS(q)) : null,
  };
}

export interface TablesVersionView {
  version: number;
  address: string;
  /** From the account; `superseded` = an active version below `Config.active_tables_version`; null = did not decode. */
  status: 'staged' | 'active' | 'superseded' | 'cancelled' | null;
  stagedAt: number | null;
  /** The stored `Tables.activates_at`. */
  activatesAt: number | null;
  /**
   * For a staged version, when `activate_tables` will accept it given the current Config (active
   * version, timelock): `tablesActivationEta` (docs/TABLES.md V2.19 S4). Displays show this, not
   * `activatesAt`. Null for other statuses or when an input is unknown.
   */
  effectiveActivatesAt: number | null;
  /** Slot of the account sweep that last saw it change. */
  slot: number | null;
  /** The decoded `TablesParams` as stored (decimal strings for wide integers), or null. */
  params: Record<string, unknown> | null;
  decodeError?: string;
}

/** `/v1/tables`: the active version (what every gate reads now), the staged ones above it, and the roll's events. */
export function tablesReport(q: QueryContext) {
  const s = q.store;
  const sum = tablesSummary(q);
  const versions = metaJson<Record<string, string>>(q, TABLES_META.versions, {});
  const history = s
    .all<{ signature: string; slot: number; block_time: number | null; name: string; data: string }>(
      "SELECT signature, slot, block_time, name, data FROM events WHERE program = 'rungs' AND name IN ('TablesStaged', 'TablesActivated', 'TablesCancelled') ORDER BY slot, seq",
    )
    .map((e) => {
      const d = JSON.parse(e.data) as { version?: unknown; activatesAt?: unknown; paramsHash?: unknown };
      return {
        event: e.name,
        version: Number(d.version),
        ...(d.activatesAt !== undefined ? { activatesAt: Number(d.activatesAt) } : {}),
        ...(d.paramsHash !== undefined ? { paramsHash: d.paramsHash } : {}),
        slot: e.slot,
        blockTime: e.block_time,
        signature: e.signature,
      };
    });
  // what the last tables event said of each version: the status when the account itself does not decode
  const byEvent = new Map<number, TablesVersionView['status']>();
  for (const h of history) byEvent.set(h.version, h.event === 'TablesStaged' ? 'staged' : h.event === 'TablesCancelled' ? 'cancelled' : 'active');
  const timelockS = configTimelockS(q);
  const view = (version: number, address: string): TablesVersionView => {
    const row = s.get<{ decoded: string | null; slot: number }>("SELECT decoded, slot FROM accounts_latest WHERE address = ? AND kind = 'tables'", address);
    let d: Record<string, unknown> | null = null;
    try {
      d = row?.decoded ? (JSON.parse(row.decoded) as Record<string, unknown>) : null;
    } catch {
      d = null;
    }
    const ok = d !== null && d.error === undefined && typeof d.status === 'number';
    let status: TablesVersionView['status'] = ok ? (TABLES_STATUS[d!.status as number] ?? null) : (byEvent.get(version) ?? null);
    if (status === 'active' && sum.activeVersion !== null && version < sum.activeVersion) status = 'superseded';
    const n = (k: string) => (ok && d![k] !== undefined ? Number(d![k]) : null);
    return {
      version,
      address,
      status,
      stagedAt: n('stagedAt'),
      activatesAt: n('activatesAt'),
      effectiveActivatesAt: status === 'staged' ? effectiveActivatesAt(sum.activeVersion, n('stagedAt'), n('activatesAt'), timelockS) : null,
      slot: row?.slot ?? null,
      params: ok ? ((d!.params as Record<string, unknown>) ?? null) : null,
      ...(d && typeof d.error === 'string' ? { decodeError: d.error } : {}),
    };
  };
  const all = Object.entries(versions)
    .map(([v, a]) => view(Number(v), a))
    .sort((a, b) => a.version - b.version);
  const pendingVersions = new Set(metaJson<PendingTables[]>(q, TABLES_META.pending, []).map((p) => p.version));
  return {
    activeVersion: sum.activeVersion,
    /** Config.params.timelock_s (decimal string) the effective ETAs use; null before the first Config read. */
    timelockS: timelockS === null ? null : timelockS.toString(),
    active: sum.activeVersion === null ? null : (all.find((x) => x.version === sum.activeVersion) ?? null),
    pending: all.filter((x) => pendingVersions.has(x.version)),
    versions: all.map(({ params: _p, ...rest }) => rest),
    history,
    accountsPolledSlot: Number(s.meta('accounts_polled_slot') ?? 0) || null,
  };
}

export function latency(q: QueryContext) {
  const rows = q.store.all<{ latency_s: number | null; latency_slots: number | null }>('SELECT latency_s, latency_slots FROM payouts WHERE latency_s IS NOT NULL');
  const secs = rows.map((r) => r.latency_s as number).sort((a, b) => a - b);
  const slots = rows.map((r) => r.latency_slots).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const hist = LATENCY_BUCKETS.map((le) => ({ le, count: secs.filter((x) => x <= le).length }));
  return {
    n: secs.length,
    seconds: { p50: quantile(secs, 0.5), p90: quantile(secs, 0.9), max: secs.at(-1) ?? null, mean: secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null },
    slotsAfterPost: { p50: quantile(slots, 0.5), p90: quantile(slots, 0.9), max: slots.at(-1) ?? null },
    histogram: hist,
    sum: secs.reduce((a, b) => a + b, 0),
  };
}

export function volume(q: QueryContext, o: { byDay?: boolean } = {}) {
  const wc = walletClassSql(q, 's.wallet');
  const rows = q.store.all(
    `SELECT CASE WHEN s.fee_paying = 1 THEN 'fee_paying' ELSE 'fee_free' END AS fee_class,
            ${wc} AS wallet_class, s.context,
            CASE WHEN s.market IN (SELECT market FROM rungs) THEN 1 ELSE 0 END AS airbag_market,
            ${o.byDay ? "date(s.block_time, 'unixepoch') AS day," : ''}
            COUNT(*) AS swaps, SUM(s.amount_in) AS amount_in, SUM(COALESCE(s.usdc_volume, 0)) AS usdc_volume,
            SUM(COALESCE(s.dao_fee, 0)) AS dao_fee, SUM(COALESCE(s.creator_fee, 0)) AS creator_fee,
            COUNT(DISTINCT s.wallet) AS wallets
       FROM swaps s
      GROUP BY fee_class, wallet_class, s.context, airbag_market${o.byDay ? ', day' : ''}
      ORDER BY ${o.byDay ? 'day, ' : ''}fee_class, wallet_class, s.context`,
  );
  const totals = q.store.get<{ fee_paying_usdc: number; fee_free_tokens: number; outside_wallets: number; swaps: number }>(
    `SELECT COALESCE(SUM(CASE WHEN fee_paying = 1 THEN COALESCE(usdc_volume, 0) END), 0) AS fee_paying_usdc,
            COALESCE(SUM(CASE WHEN fee_paying = 0 THEN amount_in END), 0) AS fee_free_tokens,
            COUNT(DISTINCT CASE WHEN ${walletClassSql(q, 'wallet')} = 'outside' AND fee_paying = 1 THEN wallet END) AS outside_wallets,
            COUNT(*) AS swaps
       FROM swaps`,
  )!;
  return { totals, rows };
}

export function fees(q: QueryContext) {
  const byKind = q.store.all<{ kind: string; amount: number; n: number }>('SELECT kind, SUM(amount) AS amount, COUNT(*) AS n FROM fee_flows GROUP BY kind ORDER BY kind');
  const byMarket = q.store.all(
    `SELECT f.market, r.rung, r.asset, r.class, SUM(CASE WHEN f.kind = 'pm_dao' THEN f.amount ELSE 0 END) AS dao,
            SUM(CASE WHEN f.kind = 'pm_creator' THEN f.amount ELSE 0 END) AS creator
       FROM fee_flows f LEFT JOIN rungs r ON r.market = f.market WHERE f.kind IN ('pm_dao', 'pm_creator') GROUP BY f.market ORDER BY dao DESC`,
  );
  return { byKind, byMarket };
}

export function vault(q: QueryContext) {
  const s = q.store;
  const latest = s.get<{ slot: number; reserve_usdc: number | null; locked_total: number | null; open_claims: number | null; decoded: string; observed_at: number }>(
    'SELECT * FROM vault_snapshots ORDER BY slot DESC LIMIT 1',
  );
  const first = s.get<{ slot: number; reserve_usdc: number | null; decoded: string }>('SELECT * FROM vault_snapshots ORDER BY slot ASC LIMIT 1');
  const flows = s.all<{ kind: string; amount: number; reserve_delta: number; n: number }>(
    'SELECT kind, SUM(amount) AS amount, SUM(reserve_delta) AS reserve_delta, COUNT(*) AS n FROM vault_flows GROUP BY kind ORDER BY kind',
  );
  const sumKind = (k: string) => flows.find((f) => f.kind === k)?.amount ?? 0;
  let reconcile: Record<string, unknown> | null = null;
  if (latest && first && latest.reserve_usdc !== null && first.reserve_usdc !== null) {
    const between = s.get<{ d: number | null }>('SELECT SUM(reserve_delta) AS d FROM vault_flows WHERE slot > ? AND slot <= ?', first.slot, latest.slot)!.d ?? 0;
    const onchain = latest.reserve_usdc - first.reserve_usdc;
    reconcile = { fromSlot: first.slot, toSlot: latest.slot, reserveChangeOnChain: onchain, reserveChangeFromEvents: between, unexplained: onchain - between };
  }
  let books: Record<string, unknown> | null = null;
  if (latest && first) {
    const a = JSON.parse(latest.decoded) as Record<string, string>;
    const b = JSON.parse(first.decoded) as Record<string, string>;
    const pairs: [string, string][] = [
      ['totalPremiums', 'loading'],
      ['totalPaid', 'payout'],
      ['totalReleased', 'release'],
      ['totalSeeded', 'seed'],
      ['totalCollected', 'collect'],
      ['teamDeposits', 'team_deposit'],
      ['teamWithdrawals', 'team_withdrawal'],
    ];
    books = Object.fromEntries(
      pairs.map(([field, kind]) => {
        const sinceFirst = Number(a?.[field] ?? 0) - Number(b?.[field] ?? 0);
        const ev = s.get<{ x: number | null }>('SELECT SUM(amount) AS x FROM vault_flows WHERE kind = ? AND slot > ? AND slot <= ?', kind, first.slot, latest.slot)!.x ?? 0;
        return [field, { onChain: Number(a?.[field] ?? 0), sinceFirstSnapshot: sinceFirst, fromEvents: ev, match: sinceFirst === ev }];
      }),
    );
  }
  const reserve = latest?.reserve_usdc ?? null;
  const locked = latest?.locked_total ?? null;
  return {
    snapshotSlot: latest?.slot ?? null,
    reserveUsdc: reserve,
    lockedTotal: locked,
    openClaims: latest?.open_claims ?? null,
    coverage: reserve !== null && locked ? reserve / locked : null,
    coverageAlarm: reserve !== null && locked !== null && reserve < locked,
    vault: latest ? JSON.parse(latest.decoded) : null,
    flows,
    lifetimeFromEvents: {
      seeded: sumKind('seed'),
      loadings: sumKind('loading'),
      payouts: sumKind('payout'),
      collected: sumKind('collect'),
      teamDeposits: sumKind('team_deposit'),
      teamWithdrawals: sumKind('team_withdrawal'),
      feesToReserve: sumKind('fees_to_reserve'),
      netReserveDelta: flows.reduce((a, f) => a + f.reserve_delta, 0),
    },
    reconcile,
    books,
  };
}

function rungStatus(r: { settled_sig: string | null; final_lock_sig: string | null; end_ts: number; touched_at: number | null }, now: number): string {
  if (r.settled_sig) return 'settled';
  if (r.touched_at !== null) return now < r.end_ts ? 'touched' : 'touched-expired';
  if (r.final_lock_sig) return 'locked';
  return now < r.end_ts ? 'live' : 'expired';
}

const RUNG_SELECT = `
  SELECT r.*, (SELECT MIN(p.publish_time) FROM proofs p WHERE p.rung = r.rung) AS touched_at,
         (SELECT COUNT(*) FROM claims c WHERE c.rung = r.rung AND c.buy_sig IS NOT NULL) AS claims,
         (SELECT COALESCE(SUM(c.cover), 0) FROM claims c WHERE c.rung = r.rung AND c.buy_sig IS NOT NULL) AS cover_sold,
         (SELECT COALESCE(SUM(c.premium), 0) FROM claims c WHERE c.rung = r.rung AND c.buy_sig IS NOT NULL) AS premiums,
         (SELECT COALESCE(SUM(c.cover), 0) FROM claims_v c WHERE c.rung = r.rung AND c.status = 'open') AS open_cover,
         (SELECT COALESCE(SUM(c.cover), 0) FROM claims_v c WHERE c.rung = r.rung AND c.status = 'paid') AS paid_cover,
         (SELECT COALESCE(SUM(v.amount), 0) FROM vault_flows v WHERE v.rung = r.rung AND v.kind = 'collect') AS collected,
         m.pool_price, m.pool_z, m.slot AS market_slot, m.resolved AS market_resolved
    FROM rungs r
    LEFT JOIN market_snapshots m ON m.market = r.market AND m.slot = (SELECT MAX(slot) FROM market_snapshots WHERE market = r.market)`;

function shapeRung(r: Record<string, any>, now: number) {
  const price = r.pool_price as number | null;
  return {
    rung: r.rung,
    market: r.market,
    marketId: r.market_id,
    fixing: r.fixing,
    asset: r.asset,
    symbol: ASSET_SYMBOL[r.asset] ?? null,
    direction: r.direction === 0 ? 'down' : 'up',
    class: r.class === 1 ? 'ladder' : 'cover',
    barrierE8: r.barrier_e8,
    barrier: r.barrier_e8 / 1e8,
    endTs: r.end_ts,
    seedPriceBps: r.seed_price_bps,
    seedAmount: r.seed_amount,
    createdAt: r.created_at,
    createdSignature: r.created_sig,
    status: rungStatus(r as never, now),
    touchedAt: r.touched_at,
    finalLockAt: r.final_lock_at,
    settledAt: r.settled_at,
    yesWon: r.yes_won === null ? null : r.yes_won === 1,
    settleValueE18: r.settle_value_e18,
    claims: r.claims,
    coverSold: r.cover_sold,
    openCover: r.open_cover,
    paidCover: r.paid_cover,
    premiums: r.premiums,
    collected: r.collected,
    pool: price === null || price === undefined ? null : { price, z: r.pool_z, slot: r.market_slot, resolved: r.market_resolved === 1, touchOddsReflection: Math.min(1, 2 * price) },
  };
}

export function rungs(q: QueryContext, f: { asset?: number; class?: string; status?: string; limit?: number; offset?: number } = {}) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (f.asset !== undefined) {
    where.push('r.asset = ?');
    params.push(f.asset);
  }
  if (f.class) {
    where.push('r.class = ?');
    params.push(f.class === 'ladder' ? 1 : 0);
  }
  const rows = q.store.all<Record<string, any>>(`${RUNG_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.end_ts DESC, r.barrier_e8 DESC`, ...params);
  const now = q.now();
  let out = rows.map((r) => shapeRung(r, now));
  if (f.status && f.status !== 'all') out = out.filter((r) => r.status === f.status || (f.status === 'open' && ['live', 'touched'].includes(r.status)));
  const offset = f.offset ?? 0;
  return { total: out.length, rungs: out.slice(offset, offset + (f.limit ?? 100)) };
}

export function rungDetail(q: QueryContext, rung: string) {
  const r = q.store.get<Record<string, any>>(`${RUNG_SELECT} WHERE r.rung = ?`, rung);
  if (!r) return null;
  const s = q.store;
  const decoded = (addr: string | null) => {
    if (!addr) return null;
    const a = s.get<{ decoded: string | null; slot: number }>('SELECT decoded, slot FROM accounts_latest WHERE address = ?', addr);
    return a?.decoded ? { slot: a.slot, ...JSON.parse(a.decoded) } : null;
  };
  const inv = s.get<{ address: string }>("SELECT address FROM accounts_latest WHERE kind = 'inventory' AND decoded LIKE ?", `%"rung":"${rung}"%`)?.address ?? null;
  return {
    ...shapeRung(r, q.now()),
    account: decoded(rung),
    inventory: decoded(inv),
    escrow: decoded(r.escrow),
    fixingAccount: decoded(r.fixing),
    claims: claims(q, { rung, limit: 500 }).claims,
    proofs: s.all('SELECT * FROM proofs WHERE rung = ? ORDER BY slot', rung),
    checkpoints: r.fixing ? s.all('SELECT * FROM checkpoints WHERE fixing = ? ORDER BY slot_index, slot', r.fixing) : [],
    fixingSettlement: r.fixing ? (s.get('SELECT * FROM fixings WHERE fixing = ?', r.fixing) ?? null) : null,
    marketHistory: s.all('SELECT slot, observed_at, pool_price, pool_z, vault_usdc, resolved, winning_side FROM market_snapshots WHERE market = ? ORDER BY slot DESC LIMIT 500', r.market),
    swaps: s.all(`SELECT signature, slot, block_time, direction, amount_in, usdc_volume, wallet, context, fee_paying, dao_fee, creator_fee FROM swaps WHERE market = ? ORDER BY slot`, r.market),
  };
}

/** The Hit Board: rungs grouped per asset and expiry, highest barrier first. */
export function hitBoard(q: QueryContext, f: { asset?: number; class?: string } = {}) {
  const { rungs: list } = rungs(q, { asset: f.asset, class: f.class ?? 'ladder', limit: 10_000 });
  const groups = new Map<string, typeof list>();
  for (const r of list) {
    const k = `${r.symbol}|${r.endTs}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return {
    boards: [...groups.entries()].map(([k, l]) => {
      const [symbol, endTs] = k.split('|');
      return { symbol, endTs: Number(endTs), rungs: l.sort((a, b) => b.barrierE8 - a.barrierE8) };
    }),
  };
}

function shapeClaim(c: Record<string, any>) {
  return {
    claim: c.claim,
    owner: c.owner,
    walletClass: c.wallet_class,
    rung: c.rung,
    status: c.status,
    closed: c.closed === 1,
    mode: c.mode === 1 ? 'attached' : c.mode === 0 ? 'wallet' : c.mode,
    cover: c.cover,
    premium: c.premium,
    loading: c.loading,
    amountIn: c.amount_in,
    feeIn: c.fee_in,
    tokensOut: c.tokens_out,
    dstarBps: c.dstar_bps,
    pathMultE4: c.path_mult_e4,
    historicalOdds: c.dstar_bps === null ? null : Math.min(1, (2 * c.dstar_bps * c.path_mult_e4) / 1e8),
    t0: c.t0,
    bought: c.buy_sig ? { signature: c.buy_sig, slot: c.buy_slot, time: c.buy_time } : null,
    paid: c.paid_sig ? { signature: c.paid_sig, slot: c.paid_slot, time: c.paid_time, rule: c.paid_rule, publishTime: c.paid_publish_time, destination: c.paid_destination } : null,
    sold: c.sold_sig ? { signature: c.sold_sig, time: c.sold_time, usdcOut: c.sold_for } : null,
    expired: c.expired_sig ? { signature: c.expired_sig, time: c.expired_time } : null,
    closedAt: c.closed_sig ? { signature: c.closed_sig, time: c.closed_time } : null,
    barrierE8: c.barrier_e8 ?? null,
    direction: c.direction === undefined || c.direction === null ? null : c.direction === 0 ? 'down' : 'up',
    asset: c.asset ?? null,
    endTs: c.end_ts ?? null,
  };
}

export function claims(q: QueryContext, f: { owner?: string; rung?: string; status?: string; limit?: number; offset?: number } = {}) {
  const where: string[] = ['c.buy_sig IS NOT NULL OR c.paid_sig IS NOT NULL'];
  const params: (string | number)[] = [];
  if (f.owner) {
    where.push('c.owner = ?');
    params.push(f.owner);
  }
  if (f.rung) {
    where.push('c.rung = ?');
    params.push(f.rung);
  }
  if (f.status) {
    where.push('c.status = ?');
    params.push(f.status);
  }
  const w = where.map((x) => `(${x})`).join(' AND ');
  const total = q.store.get<{ n: number }>(`SELECT COUNT(*) AS n FROM claims_v c WHERE ${w}`, ...params)!.n;
  const rows = q.store.all<Record<string, any>>(
    `SELECT c.*, r.barrier_e8, r.direction, r.asset, r.end_ts FROM claims_v c LEFT JOIN rungs r ON r.rung = c.rung WHERE ${w}
      ORDER BY COALESCE(c.buy_slot, c.paid_slot) DESC LIMIT ? OFFSET ?`,
    ...params,
    f.limit ?? 50,
    f.offset ?? 0,
  );
  return { total, claims: rows.map(shapeClaim) };
}

export function claimDetail(q: QueryContext, claim: string) {
  const c = q.store.get<Record<string, any>>('SELECT c.*, r.barrier_e8, r.direction, r.asset, r.end_ts FROM claims_v c LEFT JOIN rungs r ON r.rung = c.rung WHERE c.claim = ?', claim);
  if (!c) return null;
  const acct = q.store.get<{ decoded: string | null; slot: number }>("SELECT decoded, slot FROM accounts_latest WHERE address = ? AND kind = 'claim'", claim);
  return {
    ...shapeClaim(c),
    payout: q.store.get('SELECT * FROM payouts WHERE claim = ?', claim) ?? null,
    account: acct?.decoded ? { slot: acct.slot, ...JSON.parse(acct.decoded) } : null,
  };
}

export function wallet(q: QueryContext, address: string) {
  const cl = claims(q, { owner: address, limit: 500 });
  const swaps = q.store.all('SELECT signature, slot, block_time, market, direction, amount_in, usdc_volume, context FROM swaps WHERE wallet = ? ORDER BY slot DESC LIMIT 500', address);
  const team = !!q.store.get('SELECT 1 FROM team_wallets WHERE address = ?', address);
  const sums = cl.claims.reduce(
    (a, c) => ({ cover: a.cover + (c.cover ?? 0), premium: a.premium + (c.premium ?? 0), paid: a.paid + (c.status === 'paid' ? c.cover : 0) }),
    { cover: 0, premium: 0, paid: 0 },
  );
  return { address, walletClass: team ? 'team' : 'outside', ...sums, claims: cl.claims, swaps, flight: q.store.all('SELECT * FROM flight_orders WHERE trader_wallet = ? ORDER BY slot DESC', address) };
}

export function payouts(q: QueryContext, f: { limit?: number; offset?: number } = {}) {
  return q.store.all(
    `SELECT p.*, r.asset, r.direction, r.barrier_e8, r.class FROM payouts p LEFT JOIN rungs r ON r.rung = p.rung ORDER BY p.slot DESC LIMIT ? OFFSET ?`,
    f.limit ?? 50,
    f.offset ?? 0,
  );
}

/**
 * Everything the Verify page needs to re-check a payout in the browser: the claim's
 * window and barrier, the proof the program accepted, and the signed print (VAA +
 * Merkle proof + message) it was posted from, with the server-side checks.
 */
export function verify(q: QueryContext, claim: string) {
  const s = q.store;
  const c = claimDetail(q, claim);
  if (!c) return null;
  const r = c.rung ? s.get<Record<string, any>>('SELECT * FROM rungs WHERE rung = ?', c.rung) : undefined;
  const pay = c.payout as Record<string, any> | null;
  const proof = pay ? s.get<Record<string, any>>('SELECT * FROM proofs WHERE signature = ? AND rung = ? ORDER BY seq LIMIT 1', pay.signature, pay.rung ?? c.rung) : undefined;
  const feed = r ? feedForAsset(r.asset) : null;
  let print: Record<string, any> | undefined;
  if (proof) {
    print =
      s.get<Record<string, any>>('SELECT * FROM pyth_prints WHERE price_account = ? AND publish_time = ? ORDER BY origin DESC LIMIT 1', proof.source, proof.publish_time) ??
      s.get<Record<string, any>>('SELECT * FROM pyth_prints WHERE signature = ? AND publish_time = ? LIMIT 1', proof.signature, proof.publish_time) ??
      (feed ? s.get<Record<string, any>>('SELECT * FROM pyth_prints WHERE feed_id = ? AND publish_time = ? LIMIT 1', feed, proof.publish_time) : undefined);
  }
  const terms = (() => {
    const a = r ? s.get<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE address = ? AND kind = 'rung'", r.rung) : undefined;
    try {
      return a?.decoded ? (JSON.parse(a.decoded).terms as Record<string, string>) : null;
    } catch {
      return null;
    }
  })();
  const arm = terms ? Number(terms.armDelayS) : 30;
  const checks: Record<string, boolean | null> = {};
  if (proof && r) {
    const priceE18 = BigInt(proof.price_e18);
    const barrierE18 = BigInt(r.barrier_e8) * 10n ** 10n;
    checks.armedBeforePrint = proof.publish_time >= c.t0 + arm;
    checks.printBeforeExpiry = proof.publish_time <= r.end_ts;
    checks.throughBarrier = r.direction === 0 ? priceE18 <= barrierE18 : priceE18 >= barrierE18;
    if (print) {
      const e = 18 + Number(print.exponent);
      const scaled = e >= 0 ? BigInt(print.price) * 10n ** BigInt(e) : BigInt(print.price) / 10n ** BigInt(-e);
      checks.printPriceMatchesProof = scaled === priceE18;
      checks.feedMatchesAsset = feed === null ? null : print.feed_id === feed && (!terms?.pythFeedId || terms.pythFeedId === print.feed_id);
      checks.signedPayloadPresent = !!print.vaa_hex && !!print.message_hex;
      if (proof.rule === 0) {
        const cap = terms ? Number(terms.maxConfBpsSingle) : 25;
        checks.confWithinRuleA = BigInt(print.conf) * 10_000n <= BigInt(cap) * (BigInt(print.price) < 0n ? -BigInt(print.price) : BigInt(print.price));
      }
    }
  }
  return {
    claim: c,
    rung: r
      ? { rung: r.rung, asset: r.asset, symbol: ASSET_SYMBOL[r.asset], direction: r.direction === 0 ? 'down' : 'up', barrierE8: r.barrier_e8, endTs: r.end_ts, fixing: r.fixing, armDelayS: arm, feedId: feed }
      : null,
    proof: proof ?? null,
    print: print
      ? {
          signature: print.signature,
          origin: print.origin,
          program: print.program,
          kind: print.kind,
          priceAccount: print.price_account,
          feedId: print.feed_id,
          price: print.price,
          conf: print.conf,
          exponent: print.exponent,
          publishTime: print.publish_time,
          prevPublishTime: print.prev_publish_time,
          vaaHex: print.vaa_hex,
          messageHex: print.message_hex,
          merkleProof: JSON.parse(print.proof_json ?? '[]'),
        }
      : null,
    checks,
    verdict: Object.values(checks).length ? Object.values(checks).every((x) => x !== false) : null,
  };
}

export function flight(q: QueryContext, f: { ours?: boolean; limit?: number } = {}) {
  const rows = q.store.all(`SELECT * FROM flight_orders ${f.ours ? 'WHERE ours = 1' : ''} ORDER BY slot DESC LIMIT ?`, f.limit ?? 100);
  const t = q.store.get('SELECT COUNT(*) AS orders, COALESCE(SUM(ours), 0) AS ours, COALESCE(SUM(with_buy_claim), 0) AS with_buy_claim, COALESCE(SUM(failed), 0) AS failed FROM flight_orders');
  return { totals: t, orders: rows };
}

export function txDetail(q: QueryContext, signature: string) {
  const t = q.store.get<Record<string, any>>('SELECT * FROM txs WHERE signature = ?', signature);
  if (!t) return null;
  return {
    ...t,
    signers: JSON.parse(t.signers ?? '[]'),
    instructions: JSON.parse(t.instructions ?? '[]'),
    events: q.store.all<{ seq: number; program: string; name: string; data: string }>('SELECT seq, program, name, data FROM events WHERE signature = ? ORDER BY seq', signature).map((e) => ({ ...e, data: JSON.parse(e.data) })),
    swaps: q.store.all('SELECT * FROM swaps WHERE signature = ?', signature),
    prints: q.store.all('SELECT seq, program, kind, price_account, feed_id, publish_time, price, conf, exponent FROM pyth_prints WHERE signature = ?', signature),
    flight: q.store.all('SELECT * FROM flight_orders WHERE signature = ?', signature),
  };
}

/** Loader instructions on the pm-AMM or our programs: a pm-AMM upgrade halts sales until re-pinned (vault breaker 0). */
export function upgrades(q: QueryContext, limit = 50) {
  return q.store.all('SELECT * FROM program_upgrades ORDER BY slot DESC, ix_index LIMIT ?', limit);
}

export function dashboard(q: QueryContext) {
  const s = q.store;
  const c = s.get<Record<string, number>>(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(status = 'open'), 0) AS open, COALESCE(SUM(status = 'paid'), 0) AS paid,
            COALESCE(SUM(status = 'expired'), 0) AS expired, COALESCE(SUM(status = 'sold'), 0) AS sold, COALESCE(SUM(closed), 0) AS closed,
            COALESCE(SUM(cover), 0) AS cover_sold, COALESCE(SUM(CASE WHEN status = 'open' THEN cover END), 0) AS open_cover,
            COALESCE(SUM(premium), 0) AS premiums, COALESCE(SUM(loading), 0) AS loadings,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN cover END), 0) AS paid_cover,
            COALESCE(SUM(CASE WHEN status = 'sold' THEN sold_for END), 0) AS sold_for,
            COUNT(DISTINCT CASE WHEN wallet_class = 'outside' THEN owner END) AS outside_buyers,
            COUNT(DISTINCT CASE WHEN wallet_class = 'team' THEN owner END) AS team_buyers,
            COALESCE(SUM(wallet_class = 'outside'), 0) AS outside_claims
       FROM claims_v WHERE buy_sig IS NOT NULL`,
  )!;
  const rl = rungs(q, { limit: 100_000 }).rungs;
  const byStatus: Record<string, number> = {};
  for (const r of rl) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  const v = vault(q);
  const vol = volume(q);
  const fee = fees(q);
  const cal = calibrationReport(s, q.now());
  return {
    asOf: status(q),
    claims: {
      total: c.total,
      byStatus: { open: c.open, paid: c.paid, expired: c.expired, sold: c.sold },
      closed: c.closed,
      coverSold: c.cover_sold,
      openCover: c.open_cover,
      premiums: c.premiums,
      loadings: c.loadings,
      paidCover: c.paid_cover,
      soldFor: c.sold_for,
      outsideBuyers: c.outside_buyers,
      teamBuyers: c.team_buyers,
      outsideClaims: c.outside_claims,
    },
    rungs: { total: rl.length, byStatus, cover: rl.filter((r) => r.class === 'cover').length, ladder: rl.filter((r) => r.class === 'ladder').length, touched: rl.filter((r) => r.touchedAt !== null).length },
    vault: { reserveUsdc: v.reserveUsdc, lockedTotal: v.lockedTotal, coverage: v.coverage, coverageAlarm: v.coverageAlarm, lifetimeFromEvents: v.lifetimeFromEvents, reconcile: v.reconcile },
    pmAmm: { ...vol.totals, fees: Object.fromEntries(fee.byKind.map((f) => [f.kind, f.amount])) },
    latency: latency(q),
    calibration: { claims: cal.claims, resolved: cal.resolved, touched: cal.touched, meanPredicted: cal.meanPredicted, realizedRate: cal.realizedRate, brier: cal.brier, lossRatio: cal.lossRatio },
    breakers: s.all('SELECT kind, asset, halted_until, slot, block_time, signature FROM breakers ORDER BY slot DESC LIMIT 20'),
    programUpgrades: upgrades(q, 10),
    tables: tablesSummary(q),
  };
}

export { LATENCY_BUCKETS };
