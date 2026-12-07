/**
 * Read-only REST API on node:http for the dashboard, the Hit Board, the cover and
 * verify pages, plus Prometheus /metrics. JSON everywhere (bigints as strings), CORS
 * open by default (public on-chain data), GET/HEAD/OPTIONS only.
 *
 *   GET /health                    liveness + ingestion lag
 *   GET /metrics                   Prometheus text
 *   GET /v1/status                 cursors, queue, last cycle
 *   GET /v1/dashboard              totals: claims, rungs, vault, pm-AMM traction, latency, calibration
 *   GET /v1/hitboard?asset=&class= rungs grouped by asset and expiry, with pool odds
 *   GET /v1/rungs?asset=&class=&status=&limit=&offset=
 *   GET /v1/rungs/:rung            rung + claims + proofs + fixing + Market diffs + swaps
 *   GET /v1/claims?owner=&rung=&status=&limit=&offset=
 *   GET /v1/claims/:claim
 *   GET /v1/wallets/:address       the cover page: a wallet's claims, swaps, Flight orders
 *   GET /v1/payouts?limit=&offset= recent payouts with latency
 *   GET /v1/verify/:claim          proof + signed print + checks for in-browser re-verification
 *   GET /v1/latency                payout latency distribution
 *   GET /v1/calibration            predicted vs realized touch rates
 *   GET /v1/volume?by=day          pm-AMM volume: fee-paying vs fee-free, outside vs team
 *   GET /v1/fees                   fee flows
 *   GET /v1/vault                  vault books, flows, reserve coverage, reconciliation
 *   GET /v1/tables                 pricing tables: the active version (Config.active_tables_version), staged ones (with
 *                                  `effectiveActivatesAt`, the ETA activate_tables checks), roll events
 *   GET /v1/flight?ours=1          Flight orders (our builder code)
 *   GET /v1/upgrades               loader instructions on the pm-AMM and our programs (upgrade watch)
 *   GET /v1/tx/:signature          one indexed transaction, decoded
 *   GET /v1/odds                   public touch-odds API: every open rung's pool, anchor and historical odds,
 *                                  and whether it sells now (and why not); from stored state only (odds.ts)
 *   GET /v1/metrics/weekly?end=&days=
 *                                  one period's traction (default the 7 days to now): claims, cover, premiums, DAO fee
 *                                  receipts, payouts and latency, settlements, wallets (team vs outside), re-anchors
 *   GET /v1/odds/quote?asset=&level=&direction=&end=
 *                                  touch odds for any level and window, from the stored σ̂, print and tables
 *
 * Devnet only (AIRBAG_CLUSTER=devnet and AIRBAG_FAUCET_KEYPAIR set; faucet.ts):
 *   POST /v1/devnet/faucet {"wallet"}   the wallet's dUSDC account + a fixed grant of the test token,
 *                                       rate-limited per wallet and per IP; 404 on any other cluster
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

import type { AirbagEngine } from '@airbag/sdk';

import { calibrationReport } from './calibration.js';
import { type DevnetFaucet, FaucetError } from './faucet.js';
import { stringify } from './json.js';
import { renderMetrics } from './metrics.js';
import { OddsError, type OddsState, TtlCache, loadOddsState, oddsBoard, oddsQuote, parseQuote } from './odds.js';
import * as Q from './queries.js';
import { WEEKLY_MAX_DAYS, weeklyMetrics } from './weekly.js';
import type { RpcStats } from './rpc.js';

export interface ApiOptions {
  q: Q.QueryContext;
  corsOrigin?: string;
  rpcStats?: () => RpcStats | null;
  cycles?: () => number;
  /** The devnet faucet (only on devnet, with a faucet key). */
  faucet?: Pick<DevnetFaucet, 'grant'> | null;
  /** Take the client IP from the proxy's headers (faucet limits behind your own proxy): `clientIp`. */
  trustProxy?: boolean;
  /** The WASM quote engine (the odds routes answer 503 without it). */
  engine?: AirbagEngine | null;
  /** Cluster name for the odds routes' labels (`devnet`: test money). */
  cluster?: string;
  /** How long the odds routes reuse an answer (ms); also their `cache-control: max-age`. Default 5 s. */
  oddsTtlMs?: number;
}

const headerValues = (v: string | string[] | undefined): string[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]).flatMap((x) => x.split(','));

/**
 * The faucet's client IP. Behind a proxy we run (`trustProxy`): `X-Real-IP` (Railway sets it
 * to the address it saw), else the LAST `X-Forwarded-For` hop (the one our proxy appended; the
 * first entries come from the client and can be spoofed), else the socket address. Without
 * `trustProxy` the headers are ignored: any client could send them.
 */
export function clientIp(headers: IncomingMessage['headers'], remoteAddress: string | undefined, trustProxy: boolean): string {
  if (trustProxy) {
    const real = headerValues(headers['x-real-ip']).map((x) => x.trim()).filter(Boolean).at(-1);
    if (real) return real;
    const hop = headerValues(headers['x-forwarded-for']).map((x) => x.trim()).filter(Boolean).at(-1);
    if (hop) return hop;
  }
  return remoteAddress || 'unknown';
}

function readSmallBody(req: IncomingMessage, max = 1_024): Promise<string> {
  return new Promise((resolve, reject) => {
    let b = '';
    let over = false;
    req.on('data', (d: Buffer) => {
      if (over) return; // drain without keeping it
      b += d;
      if (b.length > max) {
        over = true;
        reject(new HttpError(413, 'body too large'));
      }
    });
    req.on('end', () => (over ? undefined : resolve(b)));
    req.on('error', reject);
  });
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

function addr(s: string): string {
  if (!B58.test(s)) throw new HttpError(400, 'invalid address');
  return s;
}
function intParam(u: URL, k: string, def: number | undefined, max = 10_000): number | undefined {
  const v = u.searchParams.get(k);
  if (v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${k} must be a non-negative integer`);
  return Math.min(n, max);
}
function assetParam(u: URL): number | undefined {
  const v = u.searchParams.get('asset');
  if (v === null || v === '') return undefined;
  const sym = v.toUpperCase();
  for (const [i, s] of Object.entries(Q.ASSET_SYMBOL)) if (s === sym) return Number(i);
  const n = Number(v);
  if (Number.isInteger(n) && Q.ASSET_SYMBOL[n]) return n;
  throw new HttpError(400, 'unknown asset');
}

type Handler = (u: URL, m: RegExpExecArray) => unknown;

/** Routes answered from a short cache: their `cache-control` max-age (s). */
const CACHED = /^\/v1\/odds(\/quote)?$/;

export function createApi(o: ApiOptions): { server: Server; handle: (req: IncomingMessage, res: ServerResponse) => void } {
  const q = o.q;
  const oddsTtl = o.oddsTtlMs ?? 5_000;
  const meta = { cluster: o.cluster ?? 'unknown' };
  // one state read per TTL for every odds request; answers cached by their normalized inputs
  const stateCache = new TtlCache<OddsState>(oddsTtl, 1);
  const answers = new TtlCache<unknown>(oddsTtl, 2_000);
  const engine = () => {
    if (!o.engine) throw new HttpError(503, 'the quote engine is not loaded');
    return o.engine;
  };
  const routes: [RegExp, Handler][] = [
    [
      /^\/health$/,
      () => {
        const s = Q.status(q);
        return { ok: true, chainSlot: s.chainSlot, lastProcessedSlot: s.lastProcessedSlot, lastCycleAt: s.lastCycleAt, queue: s.queue };
      },
    ],
    [/^\/v1\/status$/, () => Q.status(q)],
    [/^\/v1\/dashboard$/, () => Q.dashboard(q)],
    [/^\/v1\/hitboard$/, (u) => Q.hitBoard(q, { asset: assetParam(u), class: u.searchParams.get('class') ?? undefined })],
    [
      /^\/v1\/rungs$/,
      (u) =>
        Q.rungs(q, {
          asset: assetParam(u),
          class: u.searchParams.get('class') ?? undefined,
          status: u.searchParams.get('status') ?? undefined,
          limit: intParam(u, 'limit', 100, 1000),
          offset: intParam(u, 'offset', 0),
        }),
    ],
    [/^\/v1\/rungs\/([^/]+)$/, (_, m) => Q.rungDetail(q, addr(m[1])) ?? notFound()],
    [
      /^\/v1\/claims$/,
      (u) =>
        Q.claims(q, {
          owner: u.searchParams.get('owner') ? addr(u.searchParams.get('owner')!) : undefined,
          rung: u.searchParams.get('rung') ? addr(u.searchParams.get('rung')!) : undefined,
          status: u.searchParams.get('status') ?? undefined,
          limit: intParam(u, 'limit', 50, 500),
          offset: intParam(u, 'offset', 0),
        }),
    ],
    [/^\/v1\/claims\/([^/]+)$/, (_, m) => Q.claimDetail(q, addr(m[1])) ?? notFound()],
    [/^\/v1\/wallets\/([^/]+)$/, (_, m) => Q.wallet(q, addr(m[1]))],
    [/^\/v1\/payouts$/, (u) => ({ payouts: Q.payouts(q, { limit: intParam(u, 'limit', 50, 500), offset: intParam(u, 'offset', 0) }) })],
    [/^\/v1\/verify\/([^/]+)$/, (_, m) => Q.verify(q, addr(m[1])) ?? notFound()],
    [/^\/v1\/latency$/, () => Q.latency(q)],
    [/^\/v1\/calibration$/, () => calibrationReport(q.store, q.now())],
    [/^\/v1\/volume$/, (u) => Q.volume(q, { byDay: u.searchParams.get('by') === 'day' })],
    [/^\/v1\/fees$/, () => Q.fees(q)],
    [/^\/v1\/upgrades$/, (u) => ({ upgrades: Q.upgrades(q, intParam(u, 'limit', 50, 1000)) })],
    [/^\/v1\/vault$/, () => Q.vault(q)],
    [/^\/v1\/tables$/, () => Q.tablesReport(q)],
    [/^\/v1\/flight$/, (u) => Q.flight(q, { ours: u.searchParams.get('ours') === '1', limit: intParam(u, 'limit', 100, 1000) })],
    [
      /^\/v1\/metrics\/weekly$/,
      (u) => {
        const days = intParam(u, 'days', 7, WEEKLY_MAX_DAYS)!;
        if (days < 1) throw new HttpError(400, 'days must be 1 to 31');
        const e = u.searchParams.get('end');
        let end = q.now();
        if (e) {
          if (/^\d{9,11}$/.test(e)) end = Number(e);
          else if (/^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d)?(\.\d+)?(Z|[+-]\d\d:\d\d))?$/.test(e) && Number.isFinite(Date.parse(e))) end = Math.floor(Date.parse(e) / 1000);
          else throw new HttpError(400, 'end must be unix seconds, an ISO 8601 date (00:00 UTC) or an ISO 8601 time with a zone');
        }
        return weeklyMetrics(q, { end, days, cluster: meta.cluster });
      },
    ],
    [
      /^\/v1\/odds$/,
      () => {
        const e = engine();
        return answers.get('board', () => oddsBoard(e, q.store, stateCache.get('s', () => loadOddsState(q.store, q.now())), meta));
      },
    ],
    [
      /^\/v1\/odds\/quote$/,
      (u) => {
        const e = engine();
        const s = stateCache.get('s', () => loadOddsState(q.store, q.now()));
        const p = parseQuote(u.searchParams, s);
        return answers.get(`q|${p.asset}|${p.levelE8}|${p.direction}|${p.endTs}`, () => oddsQuote(e, s, p, meta));
      },
    ],
    [
      /^\/v1\/tx\/([^/]+)$/,
      (_, m) => {
        if (!SIG.test(m[1])) throw new HttpError(400, 'invalid signature');
        return Q.txDetail(q, m[1]) ?? notFound();
      },
    ],
  ];

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const cors = o.corsOrigin ?? '*';
    const send = (code: number, body: string, type = 'application/json; charset=utf-8', maxAgeS = 0) => {
      res.writeHead(code, {
        'content-type': type,
        'access-control-allow-origin': cors,
        'access-control-allow-methods': o.faucet ? 'GET, HEAD, OPTIONS, POST' : 'GET, HEAD, OPTIONS',
        ...(o.faucet ? { 'access-control-allow-headers': 'content-type' } : {}),
        'cache-control': maxAgeS > 0 ? `public, max-age=${maxAgeS}` : 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    try {
      if (req.method === 'OPTIONS') return send(204, '');
      const u = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'POST' && u.pathname === '/v1/devnet/faucet') {
        if (!o.faucet) throw new HttpError(404, 'not found');
        const ip = clientIp(req.headers, req.socket.remoteAddress, o.trustProxy ?? false);
        readSmallBody(req)
          .then((b) => {
            const wallet = (JSON.parse(b || '{}') as { wallet?: unknown }).wallet;
            if (typeof wallet !== 'string') throw new HttpError(400, 'body: {"wallet": "<base58 public key>"}');
            return o.faucet!.grant(wallet, ip);
          })
          .then((r) => send(200, stringify(r)))
          .catch((e: unknown) => {
            const status = e instanceof HttpError || e instanceof FaucetError ? e.status : e instanceof SyntaxError ? 400 : 500;
            send(status, stringify({ error: status === 500 ? 'internal error' : (e as Error).message }));
            if (status === 500) console.error(e);
          });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
      if (u.pathname === '/metrics') {
        return send(200, renderMetrics(q, { rpc: o.rpcStats?.() ?? null, cycles: o.cycles?.() }), 'text/plain; version=0.0.4; charset=utf-8');
      }
      for (const [re, h] of routes) {
        const m = re.exec(u.pathname);
        if (m) return send(200, stringify(h(u, m)), undefined, CACHED.test(u.pathname) ? Math.max(1, Math.round(oddsTtl / 1000)) : 0);
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      const status = e instanceof HttpError || e instanceof OddsError ? e.status : 500;
      send(status, stringify({ error: status === 500 ? 'internal error' : (e as Error).message }));
      if (status === 500) console.error(e);
    }
  };
  return { server: createServer(handle), handle };
}

function notFound(): never {
  throw new HttpError(404, 'not found');
}
