/**
 * The localnet oracle: a Hermes-compatible signed-price service for a local
 * solana-test-validator, plus a "pusher" that keeps one Full PriceUpdateV2
 * account per asset fresh on the localnet (what the mainnet Pro-compatible push
 * accounts do every ~5 s).
 *
 * Why it exists: every Airbag gate runs on the cluster clock, and on a local
 * validator that clock is wall time. Free mainnet sources cannot drive it: the
 * volatility sampler needs the print published exactly on each 60 s grid point,
 * buys and seeds need prints ≤ 8 s old, and the fixing needs prints inside
 * [T + 15k, T + 15k + 10 s] (keepers/README.md "Findings"). Hermes would, but needs
 * a key. So the localnet signs its own prints with a localnet guardian set
 * (genesis.ts) and the REAL rec2HHDD bytecode verifies them, Full, exactly as it
 * verifies the Pyth Pro routers' VAAs (same wire format: vaa.ts; same quorum).
 *
 * Routes (the subset of Hermes the SDK's HermesClient uses; open-source Hermes
 * `apps/hermes/server/src/api.rs`):
 *   GET /v2/updates/price/latest?ids[]=…        latest second
 *   GET /v2/updates/price/{t}?ids[]=…           the print at second t (404 if t is in the future)
 *   GET /v2/updates/price/stream?ids[]=…        SSE, one update per second
 * Local extras:
 *   GET  /health, GET /state.json, GET /manifest.json (the app's deployment manifest)
 *   POST /admin/wick {asset, pct, inS?, durationS?}   schedule a price event (future seconds only)
 * Any `Authorization` header is accepted (the keepers send `Bearer $HERMES_API_KEY`).
 * It binds to 127.0.0.1 only.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type Address, type KeyPairSigner, createSolanaRpc } from '@solana/kit';
import { type AssetSymbol, FEED_IDS, PLACEHOLDER_IDS, PYTH_PUSH_ORACLE_PRO, USDC_MINT, bytesToHex, decodePriceUpdateV2, postUpdateAtomicIx, signAndEncode, simpleTx } from '@airbag/sdk';
import { RpcChain, persistentKeypair, pushFeedAddress } from '@airbag/archivist-prover/kit';

import { LOCAL_GUARDIANS, LOCAL_GUARDIAN_SET_INDEX, guardianKeysFromSeed } from '../localnet/genesis.js';
import { DEFAULT_ANCHORS, type PathState, type PriceEvent, PricePath } from './prices.js';
import { type FeedMessage, signedUpdate } from './vaa.js';

export const ORACLE_PORT = 8788; // 8787 is the indexer API default (indexer/src/config.ts)
const ASSETS: AssetSymbol[] = ['BTC', 'SOL', 'ETH'];

export interface OracleOptions {
  stateDir: string;
  port?: number;
  /** Localnet RPC for the pusher; omit to only serve signed prints. */
  rpcUrl?: string;
  /** Seconds between pushes (default 2). */
  pushEveryS?: number;
  pushAssets?: AssetSymbol[];
  /** Read anchors from mainnet on first start (default true; false = fixed defaults). */
  mainnetAnchors?: boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface OracleStateFile extends PathState {
  guardianSeed: string;
  guardianSetIndex: number;
  printAccounts: Partial<Record<AssetSymbol, Address>>;
}

const nowS = () => Math.floor(Date.now() / 1000);

/** Reads the anchors from the mainnet Pro-compatible push accounts (one getMultipleAccounts). */
export async function mainnetAnchors(assets: AssetSymbol[], url = 'https://api.mainnet-beta.solana.com'): Promise<Partial<Record<AssetSymbol, number>> | undefined> {
  try {
    const addrs = await Promise.all(assets.map((a) => pushFeedAddress(PYTH_PUSH_ORACLE_PRO, FEED_IDS[a])));
    const rpc = createSolanaRpc(url);
    const r = await rpc.getMultipleAccounts(addrs, { encoding: 'base64' }).send();
    const out: Partial<Record<AssetSymbol, number>> = {};
    r.value.forEach((acc, i) => {
      if (!acc) return;
      const u = decodePriceUpdateV2(Uint8Array.from(Buffer.from(acc.data[0], 'base64')));
      out[assets[i]] = Number(u.message.price) * 10 ** u.message.exponent;
    });
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

export function stateFile(stateDir: string): string {
  return join(stateDir, 'oracle.json');
}

export function readOracleState(stateDir: string): OracleStateFile {
  return JSON.parse(readFileSync(stateFile(stateDir), 'utf8')) as OracleStateFile;
}

/** Creates the oracle state on first use (seed, guardian seed, anchors); idempotent. */
export async function initOracleState(stateDir: string, o: { guardianSeed: string; mainnetAnchors?: boolean; baseTs?: number }): Promise<OracleStateFile> {
  const f = stateFile(stateDir);
  if (existsSync(f)) return readOracleState(stateDir);
  const live = o.mainnetAnchors === false ? undefined : await mainnetAnchors(['BTC', 'SOL', 'ETH']);
  const st: OracleStateFile = {
    seed: bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16))),
    baseTs: o.baseTs ?? nowS() - 600,
    anchors: { ...DEFAULT_ANCHORS, ...(live ?? {}) },
    anchorSource: live ? 'mainnet Pro-compatible push accounts (one read at first start)' : 'fixed defaults (Phoenix snapshot marks, spikes/phoenix/NOTES.md §7)',
    events: [],
    guardianSeed: o.guardianSeed,
    guardianSetIndex: LOCAL_GUARDIAN_SET_INDEX,
    printAccounts: {},
  };
  writeFileSync(f, JSON.stringify(st, null, 1));
  return st;
}

export class LocalOracle {
  readonly path: PricePath;
  private readonly signers;
  private readonly cache = new Map<number, ReturnType<typeof signedUpdate>>();
  private readonly order: number[] = [];
  private readonly sse = new Set<{ res: ServerResponse; feeds: Set<string> }>();
  private payer?: KeyPairSigner;
  private chain?: RpcChain;
  readonly pushes: { asset: AssetSymbol; publishTime: number; signature: string; ok: boolean; ms: number }[] = [];
  private stopped = false;

  constructor(
    readonly st: OracleStateFile,
    private readonly o: OracleOptions,
  ) {
    this.path = new PricePath(st);
    this.signers = guardianKeysFromSeed(st.guardianSeed, LOCAL_GUARDIANS).map((k, index) => ({ index, secret: k.secret }));
  }

  private log(msg: string, extra?: Record<string, unknown>) {
    (this.o.log ?? ((m, e) => process.stdout.write(JSON.stringify({ t: new Date().toISOString(), svc: 'localnet-oracle', msg: m, ...e }) + '\n')))(msg, extra);
  }

  private save() {
    writeFileSync(stateFile(this.o.stateDir), JSON.stringify(this.st, null, 1));
  }

  /** The signed update of second t (all assets), cached. */
  update(t: number): ReturnType<typeof signedUpdate> | undefined {
    const c = this.cache.get(t);
    if (c) return c;
    const msgs = ASSETS.map((a) => this.path.message(a, t)).filter((m): m is FeedMessage => Boolean(m));
    if (!msgs.length) return undefined;
    const u = signedUpdate(msgs, { guardianSetIndex: this.st.guardianSetIndex, signers: this.signers, slot: BigInt(t) });
    this.cache.set(t, u);
    this.order.push(t);
    while (this.order.length > 4 * 3600) this.cache.delete(this.order.shift()!);
    return u;
  }

  /** Hermes JSON body for second t restricted to `feeds` (hex, no 0x). */
  hermesBody(t: number, feeds: Set<string>): unknown | undefined {
    const u = this.update(t);
    if (!u) return undefined;
    const prints = u.prints.filter((p) => !feeds.size || feeds.has(p.parsed.feedId));
    if (!prints.length) return undefined;
    // one VAA, the requested messages with their proofs (Hermes `binary.data` is one PNAU blob)
    const vaa = prints[0].vaa;
    const parts: number[] = [...new TextEncoder().encode('PNAU'), 1, 0, 0, 0, vaa.length >> 8, vaa.length & 255, ...vaa, prints.length];
    for (const p of prints) parts.push(p.message.length >> 8, p.message.length & 255, ...p.message, p.proof.length, ...p.proof.flatMap((x) => [...x]));
    return {
      binary: { encoding: 'base64', data: [Buffer.from(Uint8Array.from(parts)).toString('base64')] },
      parsed: prints.map((p) => ({
        id: p.parsed.feedId,
        price: { price: String(p.parsed.price), conf: String(p.parsed.conf), expo: p.parsed.exponent, publish_time: Number(p.parsed.publishTime) },
        ema_price: { price: String(p.parsed.emaPrice), conf: String(p.parsed.emaConf), expo: p.parsed.exponent, publish_time: Number(p.parsed.publishTime) },
        metadata: { prev_publish_time: Number(p.parsed.prevPublishTime), source: 'airbag-localnet-oracle' },
      })),
    };
  }

  /** Schedules a price event on future seconds only (never re-signs a served second). */
  addEvent(e: { asset: AssetSymbol; pct: number; inS?: number; durationS?: number; label?: string }): PriceEvent {
    if (!ASSETS.includes(e.asset)) throw new Error(`unknown asset ${e.asset}`);
    if (!(e.pct > -50 && e.pct < 100 && e.pct !== 0)) throw new Error('pct must be in (-50, 100), non-zero');
    const start = nowS() + Math.max(2, Math.round(e.inS ?? 3));
    const ev: PriceEvent = { id: `ev${this.st.events.length + 1}`, asset: e.asset, start, end: start + Math.max(1, Math.round(e.durationS ?? 3)) - 1, factor: 1 + e.pct / 100, label: e.label, createdAt: Date.now() };
    for (let t = ev.start; t <= ev.end; t++) if (this.cache.has(t)) throw new Error(`second ${t} was already signed`);
    this.st.events.push(ev);
    this.save();
    this.log('event scheduled', { ...ev });
    return ev;
  }

  private async pushLoop() {
    if (!this.o.rpcUrl) return;
    this.chain = new RpcChain(this.o.rpcUrl, 'confirmed');
    this.payer = await persistentKeypair(join(this.o.stateDir, 'keys'), 'oracle');
    const assets = this.o.pushAssets ?? ['BTC', 'SOL'];
    const accounts: Record<string, KeyPairSigner> = {};
    for (const a of assets) {
      accounts[a] = await persistentKeypair(join(this.o.stateDir, 'keys'), `oracle-print-${a}`);
      this.st.printAccounts[a] = accounts[a].address;
    }
    this.save();
    let lifetime: { at: number; l: Awaited<ReturnType<RpcChain['latestBlockhash']>> } | undefined;
    const every = (this.o.pushEveryS ?? 2) * 1000;
    while (!this.stopped) {
      const t0 = Date.now();
      try {
        if (!lifetime || Date.now() - lifetime.at > 20_000) lifetime = { at: Date.now(), l: await this.chain.latestBlockhash() };
        const t = nowS() - 1;
        const u = this.update(t);
        await Promise.all(
          assets.map(async (a) => {
            const p = u?.prints.find((x) => x.parsed.feedId === FEED_IDS[a]);
            if (!p) return;
            const ix = await postUpdateAtomicIx({ payer: this.payer!, priceUpdate: accounts[a], writeAuthority: this.payer!, print: p });
            const wire = await signAndEncode(simpleTx(this.payer!, [ix], 120_000, { lifetime: lifetime!.l }));
            const s = Date.now();
            const r = await this.chain!.send(wire, { timeoutMs: 15_000 });
            this.pushes.push({ asset: a, publishTime: t, signature: r.signature, ok: r.ok, ms: Date.now() - s });
            if (this.pushes.length > 500) this.pushes.shift();
            if (!r.ok) this.log('push failed', { asset: a, err: r.err, logs: r.logs?.slice(-4) });
          }),
        );
      } catch (e) {
        this.log('push round failed', { error: String(e) });
        lifetime = undefined;
      }
      await new Promise((r) => setTimeout(r, Math.max(100, every - (Date.now() - t0))));
    }
  }

  private tick() {
    const t = nowS() - 1;
    if (!this.sse.size) return;
    for (const c of this.sse) {
      const body = this.hermesBody(t, c.feeds);
      if (body) c.res.write(`data: ${JSON.stringify(body)}\n\n`);
    }
  }

  manifest(): unknown {
    // program ids and collateral mint of the running localnet deployment (deployment.json), else the defaults
    let dep: { programIds?: unknown; usdcMint?: string } = {};
    try {
      dep = JSON.parse(readFileSync(join(this.o.stateDir, 'deployment.json'), 'utf8')) as typeof dep;
    } catch {
      /* not bootstrapped yet */
    }
    return {
      schema: 1,
      cluster: 'localnet',
      status: 'deployed',
      note: 'solana-test-validator deployment written by `airbag localnet up` (scripts/localnet). Prints are signed by the localnet oracle (a local guardian set), verified Full by the real rec2HHDD bytecode.',
      programs: dep.programIds ?? PLACEHOLDER_IDS,
      usdcMint: dep.usdcMint ?? USDC_MINT,
      printAccounts: this.st.printAccounts,
      rungs: readRungs(this.o.stateDir),
      features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
      flightBuilder: null,
    };
  }

  async start(): Promise<{ close: () => Promise<void>; port: number }> {
    const port = this.o.port ?? ORACLE_PORT;
    const server = createServer((req, res) => void this.handle(req, res).catch((e) => json(res, 500, { error: String(e) })));
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    const bound = (server.address() as { port: number }).port;
    const timer = setInterval(() => this.tick(), 1000);
    void this.pushLoop();
    this.log('localnet oracle listening', { port: bound, guardianSetIndex: this.st.guardianSetIndex, anchors: this.st.anchors, anchorSource: this.st.anchorSource, push: Boolean(this.o.rpcUrl) });
    return {
      port: bound,
      close: async () => {
        this.stopped = true;
        clearInterval(timer);
        for (const c of this.sse) c.res.end();
        await new Promise<void>((r) => server.close(() => r()));
      },
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const feeds = new Set(url.searchParams.getAll('ids[]').map((s) => s.replace(/^0x/, '').toLowerCase()));
    if (req.method === 'OPTIONS') return void res.writeHead(204, CORS).end();
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, now: nowS() });
    if (req.method === 'GET' && url.pathname === '/state.json')
      return json(res, 200, { ...this.st, guardianSeed: undefined, latest: Object.fromEntries(ASSETS.map((a) => [a, this.path.priceUsd(a, nowS() - 1)])), pushes: this.pushes.slice(-10) });
    if (req.method === 'GET' && url.pathname === '/manifest.json') return json(res, 200, this.manifest());
    if (req.method === 'POST' && url.pathname === '/admin/wick') {
      const body = JSON.parse(await readBody(req)) as { asset: AssetSymbol; pct: number; inS?: number; durationS?: number; label?: string };
      try {
        return json(res, 200, this.addEvent(body));
      } catch (e) {
        return json(res, 400, { error: String(e) });
      }
    }
    if (req.method === 'GET' && url.pathname === '/v2/updates/price/stream') {
      res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const c = { res, feeds };
      this.sse.add(c);
      req.on('close', () => this.sse.delete(c));
      return;
    }
    const m = /^\/v2\/updates\/price\/(latest|\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const t = m[1] === 'latest' ? nowS() - 1 : Number(m[1]);
      if (t > nowS()) return json(res, 404, { error: 'publish time in the future' });
      const body = this.hermesBody(Math.max(t, this.st.baseTs), feeds);
      return body ? json(res, 200, body) : json(res, 404, { error: 'no print for that time' });
    }
    json(res, 404, { error: 'not found' });
  }
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS' };

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { ...CORS, 'content-type': 'application/json' });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((r, j) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => r(b || '{}'));
    req.on('error', j);
  });
}

/** Rungs (with their lookup tables) the bootstrap/demo recorded, for the app manifest. */
export function readRungs(stateDir: string): { address: string; alt: string | null }[] {
  const f = join(stateDir, 'rungs.json');
  if (!existsSync(f)) return [];
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as { address: string; alt: string | null }[];
  } catch {
    return [];
  }
}
