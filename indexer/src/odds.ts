/**
 * The public touch-odds API (B2B): `GET /v1/odds` (every live rung) and `GET /v1/odds/quote` (any
 * level and window). Read-only and computed from what the indexer already stores, with no RPC call:
 *
 * - the active pricing tables, Config's policy and the Vault's halts (`accounts_latest`, decoded by the
 *   account poller; the JSON images are re-encoded through the generated codecs to get exact integers);
 * - each asset's on-chain volatility sampler (`VolState`: σ̂ as `var_bits`, and its last sampled print);
 * - the latest indexed Pyth print of the asset's feed (`pyth_prints`), when newer than the sampler's;
 * - pool prices and z from the last pm-AMM Market snapshot (`market_snapshots`).
 *
 * The odds use the SDK's buy-gate code on the bit-exact WASM engine, exactly what the Hit Board runs
 * (app/lib/chain/quote.ts `liveLevelQuote` → SDK `ticketQuote` → `gateEntry`):
 * - pool odds: the reflection of the pool's YES price, min(1, 2·p) (the board's "Market odds");
 * - anchor odds: D* at the anchor smile (`gateDstar` with `sAnchorE4`), the digital the keeper anchors
 *   each pool to, and its reflection min(1, 2·D*);
 * - historical odds: min(0.99, 2·D*·max(1, m)) with the premium entry's D* and path multiplier m (the
 *   board's "Historical odds", calibrated on two years of prints).
 * The one difference from the board is the print: the board prices against a print seconds old; here
 * it is the newest print the indexer has stored (`spot.publishTime`, `spot.ageS` say how old).
 */
import {
  ASSET,
  type AirbagEngine,
  FEED_IDS,
  type GateRung,
  entryInSalesBand,
  eventAddonBps,
  eventLockActive,
  fxToNumber,
  gateEntry,
  inSalesBandFx,
  rungs as rungsGen,
  saleWindow,
  volFresh,
} from '@airbag/sdk';

import type { Store } from './db.js';

export class OddsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** JSON image → generated codec input: decimal strings back to bigint (the codecs take number | bigint). */
function bigify(v: unknown): unknown {
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  if (Array.isArray(v)) return v.map(bigify);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, bigify(x)]));
  return v;
}

function decoded<T>(store: Store, sql: string, ...params: (string | number)[]): (T & { slot: number }) | null {
  const row = store.get<{ decoded: string | null; slot: number }>(sql, ...params);
  if (!row?.decoded) return null;
  try {
    const d = JSON.parse(row.decoded) as T & { error?: unknown };
    return d && typeof d === 'object' && d.error === undefined ? { ...d, slot: row.slot } : null;
  } catch {
    return null;
  }
}

type TablesParams = rungsGen.TablesParams;
type PolicyParams = rungsGen.PolicyParams;

export interface Spot {
  price: bigint;
  exponent: number;
  publishTime: number;
  /** `vol-sampler`: the VolState's last sampled print; `pyth-print`: the newest indexed print of the feed. */
  source: 'vol-sampler' | 'pyth-print';
}

export interface VolView {
  varBits: bigint;
  samples: bigint;
  lastPublishTime: bigint;
}

/** Everything the odds read, loaded once per request (and cached with the answer). */
export interface OddsState {
  now: number;
  tablesVersion: number | null;
  tables: TablesParams | null;
  policy: PolicyParams | null;
  salesPaused: boolean;
  oracleOutage: boolean;
  vault: { pmAmmHalted: boolean; globalHaltedUntil: bigint; assetHaltedUntil: bigint[] } | null;
  vol: Map<number, VolView>;
  spot: Map<number, Spot>;
}

export function loadOddsState(store: Store, now: number): OddsState {
  const activeAddress = store.meta('tables_active_address') || null;
  const activeVersion = store.meta('tables_active_version');
  let tables: TablesParams | null = null;
  const t = activeAddress ? decoded<{ params?: unknown }>(store, "SELECT decoded, slot FROM accounts_latest WHERE address = ? AND kind = 'tables'", activeAddress) : null;
  if (t?.params) {
    try {
      tables = rungsGen.getTablesParamsDecoder().decode(rungsGen.getTablesParamsEncoder().encode(bigify(t.params) as rungsGen.TablesParamsArgs));
    } catch {
      tables = null;
    }
  }
  const cfg = decoded<{ params?: { policy?: unknown }; salesPaused?: boolean; oracleOutageSince?: string }>(
    store,
    "SELECT decoded, slot FROM accounts_latest WHERE kind = 'config' ORDER BY slot DESC LIMIT 1",
  );
  let policy: PolicyParams | null = null;
  if (cfg?.params?.policy) {
    try {
      policy = rungsGen.getPolicyParamsDecoder().decode(rungsGen.getPolicyParamsEncoder().encode(bigify(cfg.params.policy) as rungsGen.PolicyParamsArgs));
    } catch {
      policy = null;
    }
  }
  const v = decoded<{ pmAmmHalted?: boolean; globalHaltedUntil?: string; assetHaltedUntil?: string[] }>(
    store,
    "SELECT decoded, slot FROM accounts_latest WHERE kind = 'vault' ORDER BY slot DESC LIMIT 1",
  );
  const vol = new Map<number, VolView>();
  const spot = new Map<number, Spot>();
  for (const row of store.all<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE kind = 'vol'")) {
    try {
      const d = JSON.parse(row.decoded ?? 'null') as { asset?: number; varBits?: string; samples?: string; lastPublishTime?: string; lastPrice?: string; lastExponent?: number } | null;
      if (!d || typeof d.asset !== 'number' || d.varBits === undefined) continue;
      vol.set(d.asset, { varBits: BigInt(d.varBits), samples: BigInt(d.samples ?? 0), lastPublishTime: BigInt(d.lastPublishTime ?? 0) });
      if (d.lastPrice !== undefined && BigInt(d.lastPrice) > 0n && typeof d.lastExponent === 'number')
        spot.set(d.asset, { price: BigInt(d.lastPrice), exponent: d.lastExponent, publishTime: Number(d.lastPublishTime ?? 0), source: 'vol-sampler' });
    } catch {
      continue;
    }
  }
  for (const [sym, idx] of Object.entries(ASSET)) {
    const feed = (FEED_IDS as Record<string, string>)[sym];
    if (!feed) continue;
    const p = store.get<{ price: string | null; exponent: number | null; publish_time: number | null }>(
      'SELECT price, exponent, publish_time FROM pyth_prints WHERE feed_id = ? AND price IS NOT NULL ORDER BY publish_time DESC LIMIT 1',
      feed,
    );
    if (!p || p.price === null || p.exponent === null || p.publish_time === null || !/^\d+$/.test(p.price)) continue;
    const cur = spot.get(idx);
    if (!cur || p.publish_time > cur.publishTime) spot.set(idx, { price: BigInt(p.price), exponent: p.exponent, publishTime: p.publish_time, source: 'pyth-print' });
  }
  return {
    now,
    tablesVersion: activeVersion === undefined || activeVersion === '' ? null : Number(activeVersion),
    tables,
    policy,
    salesPaused: cfg?.salesPaused === true,
    oracleOutage: cfg?.oracleOutageSince !== undefined && cfg.oracleOutageSince !== '0',
    vault: v
      ? { pmAmmHalted: v.pmAmmHalted === true, globalHaltedUntil: BigInt(v.globalHaltedUntil ?? 0), assetHaltedUntil: (v.assetHaltedUntil ?? []).map((x) => BigInt(x)) }
      : null,
    vol,
    spot,
  };
}

const SYMBOL: Record<number, string> = Object.fromEntries(Object.entries(ASSET).map(([k, v]) => [v, k]));
const round = (x: number, d = 6) => Number(x.toFixed(d));
const pythNumber = (price: bigint, exponent: number) => Number(price) * 10 ** exponent;

export interface TouchOdds {
  /** The anchor: D* at the anchor smile (the close-beyond digital the pool is anchored to) and its reflection. */
  anchor: { dstar: number; touchOdds: number; z: number; smile: number; sigmaEff: number };
  /** The board's "Historical odds": min(0.99, 2·D*·max(1, m)) at the premium entry (D*, m). */
  historical: { touchOdds: number; dstar: number; pathMult: number };
  /** Tables class of the window (0 other, 1 to-Monday) and the format-v2 k key (×1e4). */
  tableClass: 0 | 1;
  kE4: string;
  /** Sales gate on the premium entries (1–35% by default), and the up-smile refusal (V2.15). */
  inSalesBand: boolean;
  belowBand: boolean;
  upRefused: boolean;
  /** The largest event add-on inside [now, end], bps of cover (scheduled prints in the tables). */
  eventAddonBps: number;
}

/** Touch odds for a level and window at `now` from the stored print and σ̂: what the buy gate computes. */
export function touchOdds(engine: AirbagEngine, s: OddsState, rung: GateRung): TouchOdds | null {
  const vol = s.vol.get(rung.asset);
  const spot = s.spot.get(rung.asset);
  if (!s.tables || !s.policy || !vol || !spot) return null;
  const now = BigInt(s.now);
  const entry = gateEntry(engine, s.tables, rung, spot, vol.varBits, now);
  if (!entry) return null;
  const tau = rung.endTs - now;
  const a = engine.gateDstar(rung.direction as 0 | 1, spot.price, spot.exponent, rung.barrierE8, vol.varBits, entry.sAnchorE4, tau);
  const dstarAnchor = fxToNumber(a.dstar);
  const dstar = Number(entry.dstarBps) / 10_000;
  const m = entry.pathMultE4 / 10_000;
  const inBand = entryInSalesBand(entry, s.policy);
  return {
    anchor: {
      dstar: round(dstarAnchor, 8),
      touchOdds: round(Math.min(1, 2 * dstarAnchor)),
      z: round(fxToNumber(a.anchorZ)),
      smile: entry.sAnchorE4 / 10_000,
      sigmaEff: round(fxToNumber(engine.sigmaEff(vol.varBits, entry.sAnchorE4))),
    },
    historical: { touchOdds: round(Math.min(0.99, 2 * dstar * Math.max(1, m))), dstar, pathMult: m },
    tableClass: entry.cls,
    kE4: entry.kE4.toString(),
    inSalesBand: inBand,
    // above the band on any entry reads "too close" (as the board's sale state), else below it
    belowBand: !inBand && inSalesBandFx(entry.dstarHi, 0n, s.policy.maxDstarBps),
    upRefused: entry.upRefused,
    eventAddonBps: eventAddonBps(s.tables, rung.asset, now, rung.endTs),
  };
}

export interface Reason {
  code: string;
  message: string;
}

function spotView(s: OddsState, asset: number) {
  const p = s.spot.get(asset);
  if (!p) return null;
  return { price: pythNumber(p.price, p.exponent), publishTime: p.publishTime, ageS: s.now - p.publishTime, source: p.source };
}

function volView(s: OddsState, asset: number) {
  const v = s.vol.get(asset);
  if (!v) return null;
  return {
    sigmaAnnual: round(Math.sqrt(Math.max(0, fxToNumber(v.varBits)))),
    samples: Number(v.samples),
    lastPublishTime: Number(v.lastPublishTime),
    fresh: s.policy ? volFresh(v, BigInt(s.now), s.policy.volMaxStalenessS) : null,
  };
}

interface RungRow {
  rung: string;
  market: string | null;
  asset: number;
  direction: number;
  barrier_e8: number;
  end_ts: number;
  class: number | null;
  created_at: number | null;
  escrow: string | null;
  settled_sig: string | null;
  last_touch: number | null;
  pool_price: number | null;
  pool_z: number | null;
  market_slot: number | null;
}

/** `GET /v1/odds`: every rung whose window is open, with pool, anchor and historical odds and whether it sells now. */
export function oddsBoard(engine: AirbagEngine, store: Store, s: OddsState, meta: { cluster: string }) {
  const rows = store.all<RungRow>(
    `SELECT r.rung, r.market, r.asset, r.direction, r.barrier_e8, r.end_ts, r.class, r.created_at, r.escrow, r.settled_sig,
            (SELECT MAX(p.publish_time) FROM proofs p WHERE p.rung = r.rung) AS last_touch,
            m.pool_price, m.pool_z, m.slot AS market_slot
       FROM rungs r
       LEFT JOIN market_snapshots m ON m.market = r.market AND m.slot = (SELECT MAX(slot) FROM market_snapshots WHERE market = r.market)
      WHERE r.end_ts > ? AND r.settled_sig IS NULL AND r.barrier_e8 IS NOT NULL
      ORDER BY r.asset, r.end_ts, r.barrier_e8 DESC`,
    s.now,
  );
  const now = BigInt(s.now);
  const out = rows.map((r) => {
    const acct = decodedRung(store, r.rung);
    const inv = store.get<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE kind = 'inventory' AND decoded LIKE ?", `%"rung":"${r.rung}"%`);
    const invStatus = (() => {
      try {
        return inv?.decoded ? (JSON.parse(inv.decoded) as { status?: number }).status ?? null : null;
      } catch {
        return null;
      }
    })();
    const g: GateRung = {
      asset: r.asset,
      direction: r.direction,
      barrierE8: BigInt(r.barrier_e8),
      endTs: BigInt(r.end_ts),
      createdAt: acct?.createdAt !== undefined ? BigInt(acct.createdAt) : BigInt(r.created_at ?? s.now),
    };
    let odds: TouchOdds | null = null;
    let oddsError: string | null = null;
    try {
      odds = touchOdds(engine, s, g);
    } catch (e) {
      oddsError = (e as Error).message;
    }
    const reasons: Reason[] = [];
    const add = (code: string, message: string) => reasons.push({ code, message });
    // "touched" as the board shows it: the newest stored print is through the level. A proven touch in the
    // past does not stop sales (a claim bought now needs a print after its own arming), so it is only reported.
    const spot = s.spot.get(r.asset);
    const spotE8 = spot ? (spot.exponent <= -8 ? spot.price / 10n ** BigInt(-8 - spot.exponent) : spot.price * 10n ** BigInt(spot.exponent + 8)) : null;
    const touched = spotE8 !== null && (r.direction === 1 ? spotE8 >= BigInt(r.barrier_e8) : spotE8 <= BigInt(r.barrier_e8));
    if (touched) add('touched', 'The newest stored print is through this level; open claims are paid once the proof lands.');
    if (acct && acct.status !== 1) add('settled', 'The rung has settled.');
    if (invStatus !== 1) add('not-seeded', 'The level is not seeded, or its liquidity was withdrawn at the final lock.');
    if (!r.escrow) add('no-escrow', 'The claim escrow is not initialised yet.');
    if (s.salesPaused) add('sales-paused', 'Sales are paused by the guardian.');
    if (s.oracleOutage) add('oracle-outage', 'A pinned oracle program changed; sales wait for the re-pin.');
    if (s.vault && (s.vault.pmAmmHalted || now < s.vault.globalHaltedUntil || now < (s.vault.assetHaltedUntil[r.asset] ?? 0n)))
      add('breaker', 'A breaker paused sales on this asset.');
    if (s.policy && s.tables) {
      const w = saleWindow(now, g.endTs, s.policy, eventLockActive(s.tables, r.asset, now, s.policy.eventLockS));
      if (w === 'too-late') add('final-lock', 'Sales close before the window ends (the final lock).');
      if (w === 'event-lock') add('event-lock', 'Sales pause around a scheduled event.');
      const v = s.vol.get(r.asset);
      if (!v || !volFresh(v, now, s.policy.volMaxStalenessS)) add('vol-stale', 'The volatility sampler is stale; sales resume after the next sample.');
    }
    if (odds && !touched) {
      if (!odds.inSalesBand)
        add(odds.belowBand ? 'below-band' : 'above-band', `Anchored odds are outside the ${bandText(s.policy)} sales band${odds.belowBand ? ' (too far)' : ' (too close)'}.`);
      if (odds.upRefused) add('up-refused', 'This up level is too close to spot for its horizon (the gate refuses it while a larger smile could lower its odds).');
      if (r.pool_z !== null && s.tables) {
        const maxDz = s.tables.maxDzE4 / 10_000;
        if (Math.abs(r.pool_z - odds.anchor.z) > maxDz) add('pool-off-anchor', 'The pool is away from the oracle anchor; sales resume after the keeper re-anchors.');
      }
    } else if (!odds && !touched) add('no-quote', oddsError ?? 'No stored print, volatility sample or table entry for this asset yet.');
    return {
      rung: r.rung,
      market: r.market,
      asset: SYMBOL[r.asset] ?? String(r.asset),
      direction: r.direction === 1 ? 'up' : 'down',
      product: r.class === 1 ? 'ladder' : 'cover',
      level: r.barrier_e8 / 1e8,
      windowEnd: r.end_ts,
      secondsLeft: r.end_ts - s.now,
      poolOdds:
        r.pool_price === null
          ? null
          : { yesPrice: round(r.pool_price), touchOdds: touched ? 1 : round(Math.min(1, 2 * r.pool_price)), z: r.pool_z === null ? null : round(r.pool_z), slot: r.market_slot },
      anchor: odds && !touched ? odds.anchor : null,
      historical: odds && !touched ? odds.historical : null,
      eventAddonBps: odds?.eventAddonBps ?? null,
      touched,
      /** The newest proven touch (the proof's print publish time); claims bought after it need a new touch. */
      lastProvenTouchAt: r.last_touch,
      sellable: reasons.length === 0,
      reasons,
    };
  });
  return {
    ...header(s, meta),
    rungs: out,
  };
}

function bandText(p: PolicyParams | null): string {
  if (!p) return 'sales';
  return `${Number(p.minDstarBps) / 100}–${Number(p.maxDstarBps) / 100}%`;
}

function decodedRung(store: Store, rung: string): { createdAt?: string; status?: number } | null {
  const row = store.get<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE address = ? AND kind = 'rung'", rung);
  try {
    return row?.decoded ? (JSON.parse(row.decoded) as { createdAt?: string; status?: number }) : null;
  } catch {
    return null;
  }
}

function header(s: OddsState, meta: { cluster: string }) {
  const assets = [...new Set([...s.vol.keys(), ...s.spot.keys()])].sort();
  return {
    cluster: meta.cluster,
    disclaimer:
      (meta.cluster === 'mainnet' ? '' : `${meta.cluster}: test money (dUSDC), not a live market. `) +
      'Indicative Pyth-touch odds from on-chain state the indexer stores; not advice and not an offer. The chain re-prices every buy at its own print.',
    asOf: s.now,
    tablesVersion: s.tablesVersion,
    spot: Object.fromEntries(assets.map((a) => [SYMBOL[a] ?? String(a), spotView(s, a)])),
    vol: Object.fromEntries(assets.map((a) => [SYMBOL[a] ?? String(a), volView(s, a)])),
  };
}

/** Longest window a quote accepts: the tables' last horizon bound (400 d at launch), at most 400 d. */
const MAX_WINDOW_S = 400 * 86_400;
const MIN_WINDOW_S = 60;
/** Levels between a fifth and five times the spot. */
const LEVEL_RANGE = [0.2, 5] as const;

export interface QuoteParams {
  asset: number;
  levelE8: bigint;
  direction: 0 | 1;
  endTs: number;
}

/** Validates `/v1/odds/quote` inputs against the stored spot and the tables' horizons. */
export function parseQuote(u: URLSearchParams, s: OddsState): QuoteParams {
  const sym = (u.get('asset') ?? '').toUpperCase();
  if (!sym) throw new OddsError(400, 'asset is required (BTC or SOL)');
  const asset = (ASSET as Record<string, number>)[sym];
  if (asset === undefined) throw new OddsError(400, 'unknown asset');
  const spot = s.spot.get(asset);
  if (!spot || !s.vol.has(asset)) throw new OddsError(404, `no stored print or volatility sample for ${sym} yet`);
  const lv = u.get('level') ?? '';
  if (!/^\d{1,9}(\.\d{1,8})?$/.test(lv)) throw new OddsError(400, 'level must be a positive decimal price, at most 8 decimals');
  const levelE8 = BigInt(lv.split('.')[0]!) * 100_000_000n + BigInt((lv.split('.')[1] ?? '').padEnd(8, '0'));
  const spotNum = pythNumber(spot.price, spot.exponent);
  const level = Number(levelE8) / 1e8;
  if (!(level >= spotNum * LEVEL_RANGE[0] && level <= spotNum * LEVEL_RANGE[1]))
    throw new OddsError(400, `level must be between ${LEVEL_RANGE[0]}× and ${LEVEL_RANGE[1]}× the spot (${spotNum})`);
  const d = (u.get('direction') ?? '').toLowerCase();
  if (d && d !== 'up' && d !== 'down') throw new OddsError(400, 'direction must be up or down');
  const direction: 0 | 1 = d ? (d === 'up' ? 1 : 0) : level > spotNum ? 1 : 0;
  if (direction === 1 ? level <= spotNum : level >= spotNum)
    throw new OddsError(400, `an ${direction === 1 ? 'up' : 'down'} level must be ${direction === 1 ? 'above' : 'below'} the spot (${spotNum}): this one is already reached`);
  const e = u.get('end') ?? '';
  let endTs: number;
  if (/^\d{9,11}$/.test(e)) endTs = Number(e);
  else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(e) && Number.isFinite(Date.parse(e))) endTs = Math.floor(Date.parse(e) / 1000);
  else throw new OddsError(400, 'end must be unix seconds or an ISO 8601 time with a zone (e.g. 2027-01-01T00:00:00Z)');
  const maxS = Math.min(MAX_WINDOW_S, s.tables ? Number(s.tables.horizonBoundsS.at(-1) ?? BigInt(MAX_WINDOW_S)) : MAX_WINDOW_S);
  if (endTs - s.now < MIN_WINDOW_S) throw new OddsError(400, `end must be at least ${MIN_WINDOW_S} s from now`);
  if (endTs - s.now > maxS) throw new OddsError(400, `end must be at most ${Math.floor(maxS / 86_400)} days from now`);
  return { asset, levelE8, direction, endTs };
}

/** `GET /v1/odds/quote`: touch odds for any level and window, as a rung created now would be gated. */
export function oddsQuote(engine: AirbagEngine, s: OddsState, p: QuoteParams, meta: { cluster: string }) {
  const g: GateRung = { asset: p.asset, direction: p.direction, barrierE8: p.levelE8, endTs: BigInt(p.endTs), createdAt: BigInt(s.now) };
  const odds = touchOdds(engine, s, g);
  if (!odds) throw new OddsError(503, 'the tables, policy or volatility sample are not indexed yet');
  const { spot, vol, ...h } = header(s, meta);
  const sym = SYMBOL[p.asset] ?? String(p.asset);
  return {
    ...h,
    spot: spot[sym],
    vol: vol[sym],
    asset: sym,
    level: Number(p.levelE8) / 1e8,
    direction: p.direction === 1 ? 'up' : 'down',
    windowEnd: p.endTs,
    secondsLeft: p.endTs - s.now,
    tableClass: odds.tableClass === 1 ? 'to-monday' : 'other',
    kE4: odds.kE4,
    anchor: odds.anchor,
    historical: odds.historical,
    eventAddonBps: odds.eventAddonBps,
    // whether a rung at these terms would pass the odds gates (the chain also checks the pool, caps and pauses)
    inSalesBand: odds.inSalesBand,
    upRefused: odds.upRefused,
  };
}

/** A small TTL cache (insertion-ordered; the oldest entry goes first when full). */
export class TtlCache<V> {
  private readonly m = new Map<string, { at: number; v: V }>();
  constructor(
    private readonly ttlMs: number,
    private readonly max = 1_000,
    private readonly clock: () => number = Date.now,
  ) {}
  get(key: string, make: () => V): V {
    const t = this.clock();
    const hit = this.m.get(key);
    if (hit && t - hit.at < this.ttlMs) return hit.v;
    const v = make();
    this.m.delete(key);
    this.m.set(key, { at: t, v });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
    return v;
  }
  get size(): number {
    return this.m.size;
  }
}
