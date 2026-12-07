/**
 * Price intake shared by both keepers.
 *
 * Sources, in the order PLAN.md / P0_STATUS.md §4 risk 7 / oracles NOTES.md §5d give them:
 *  1. Hermes (REST + SSE) when `HERMES_API_KEY` is set: every 1 Hz signed print, and
 *     `at(t)` = the first print at or after t (exact grid points and checkpoints).
 *  2. The ledger scrape: signed payloads recovered from public mainnet Pyth posts
 *     (@airbag/sdk `scrapeRecentPrints`), re-postable as Full through rec2HHDD.
 *     BTC and SOL land every ~5 s this way, ETH is sparse (NOTES §5d).
 *  3. Push-account reads: the Core and Pro-compatible push feeds are already-posted
 *     Full PriceUpdateV2 accounts. On mainnet a prover can cite one directly
 *     (no post); elsewhere they only feed prices.
 *  4. Chainlink Data Streams, when configured (rule c and voided checkpoints; the
 *     programs' feature build only).
 *  5. The mirror (`AIRBAG_PRINT_SOURCE=mirror`, devnet without a Hermes key, kit/mirror.ts):
 *     the signed payload of every ~5 s mainnet Pro push update, ready to re-post Full
 *     ~3 s after its publish time; read from mainnet or from a local relay.
 * An alarm fires when no Full print of an asset is younger than `alarmGapS` (15 s).
 *
 * Only signed bytes are trusted: a print is usable on-chain only as a signed
 * payload the receiver verifies, or as an account the receiver already wrote.
 */
import { spawn } from 'node:child_process';
import {
  type Address,
  type GetSignaturesForAddressApi,
  type GetTransactionApi,
  type Rpc,
  createSolanaRpc,
  getProgramDerivedAddress,
} from '@solana/kit';
import {
  type AssetSymbol,
  FEED_IDS,
  HermesClient,
  HermesError,
  PYTH_PUSH_ORACLE_CORE,
  PYTH_PUSH_ORACLE_PRO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  type PriceFeedMessage,
  type SignedPrint,
  decodePriceUpdateV2,
  hexToBytes,
  scrapeRecentPrints,
} from '@airbag/sdk';

import type { Chain } from './chain.js';
import { type Logger, errorMessage } from './log.js';
import type { Registry } from './metrics.js';
import { type MirrorSource, PrintMirror } from './mirror.js';
import { RelayMirror } from './mirror-relay.js';

export type PrintSource = 'hermes' | 'ledger' | 'push' | 'post' | 'inject' | 'mirror';

export interface OnchainPrint {
  /** The PriceUpdateV2 account. */
  address: Address;
  /** Its owner (the receiver the pins are checked against). */
  receiver: Address;
  postedSlot: bigint;
  /** On the keeper's own cluster, so an instruction may cite it. */
  citable: boolean;
}

export interface Print extends PriceFeedMessage {
  asset: AssetSymbol;
  sources: PrintSource[];
  /** Re-postable signed payload (Hermes / ledger). */
  signed?: SignedPrint;
  /** An account that already holds this exact message (push feed or our own post). */
  onchain?: OnchainPrint;
  /** Where the ledger scrape found it. */
  ledger?: { signature: string; slot: bigint };
  firstSeenMs: number;
}

export function assetOfFeed(feedId: string): AssetSymbol | undefined {
  const f = feedId.replace(/^0x/, '').toLowerCase();
  return (Object.keys(FEED_IDS) as AssetSymbol[]).find((a) => FEED_IDS[a] === f);
}

function sameContent(a: PriceFeedMessage, b: PriceFeedMessage): boolean {
  return a.price === b.price && a.conf === b.conf && a.exponent === b.exponent && a.prevPublishTime === b.prevPublishTime;
}

/** `conf ≤ max_bps/10_000 · price` and `price > 0`, exact (airbag_guard::pyth::conf_within). */
export function confWithin(p: Pick<PriceFeedMessage, 'price' | 'conf'>, maxBps: bigint): boolean {
  return p.price > 0n && p.conf * 10_000n <= maxBps * p.price;
}

/**
 * Every print seen, by asset and publish time. A second, different message for
 * the same (feed, publish time) is kept apart as a conflict: that is the
 * equivocation a checkpoint challenge can void (pyth::equivocates).
 */
export class PrintBook {
  private readonly by = new Map<AssetSymbol, Map<bigint, Print>>();
  readonly conflicts: Print[] = [];
  private readonly listeners: ((p: Print, isNew: boolean) => void)[] = [];

  onPrint(cb: (p: Print, isNew: boolean) => void): void {
    this.listeners.push(cb);
  }

  add(p: Omit<Print, 'firstSeenMs' | 'sources'> & { source: PrintSource; firstSeenMs?: number }): Print {
    let m = this.by.get(p.asset);
    if (!m) this.by.set(p.asset, (m = new Map()));
    const cur = m.get(p.publishTime);
    if (cur && !sameContent(cur, p)) {
      const alt: Print = { ...p, sources: [p.source], firstSeenMs: p.firstSeenMs ?? Date.now() };
      this.conflicts.push(alt);
      for (const l of this.listeners) l(alt, false);
      return alt;
    }
    if (cur) {
      if (!cur.sources.includes(p.source)) cur.sources.push(p.source);
      if (!cur.signed && p.signed) cur.signed = p.signed;
      if (p.onchain && (!cur.onchain || (!cur.onchain.citable && p.onchain.citable))) cur.onchain = p.onchain;
      if (!cur.ledger && p.ledger) cur.ledger = p.ledger;
      for (const l of this.listeners) l(cur, false);
      return cur;
    }
    const { source, ...rest } = p;
    const n: Print = { ...rest, sources: [source], firstSeenMs: p.firstSeenMs ?? Date.now() };
    m.set(p.publishTime, n);
    for (const l of this.listeners) l(n, true);
    return n;
  }

  /** Prints of `asset` with `from ≤ publish_time ≤ to`, oldest first. */
  range(asset: AssetSymbol, from: bigint, to: bigint): Print[] {
    const m = this.by.get(asset);
    if (!m) return [];
    return [...m.values()].filter((p) => p.publishTime >= from && p.publishTime <= to).sort((a, b) => (a.publishTime < b.publishTime ? -1 : 1));
  }

  latest(asset: AssetSymbol): Print | undefined {
    const m = this.by.get(asset);
    if (!m || !m.size) return undefined;
    let best: Print | undefined;
    for (const p of m.values()) if (!best || p.publishTime > best.publishTime) best = p;
    return best;
  }

  get(asset: AssetSymbol, publishTime: bigint): Print | undefined {
    return this.by.get(asset)?.get(publishTime);
  }

  /**
   * The print that crosses grid point `g`: `prev_publish_time < g ≤ publish_time` (pyth::grid_crossing).
   * With `toleranceS` > 0 (the devnet-feature build's sampler, docs/DEVNET.md §8.2 "D1": mirrored
   * prints never cross a grid point) and no crossing print, the earliest print published in
   * `[g, g + toleranceS]`, which that build accepts as g's sample.
   */
  crossing(asset: AssetSymbol, g: bigint, toleranceS = 0n): Print | undefined {
    const m = this.by.get(asset);
    if (!m) return undefined;
    let best: Print | undefined;
    for (const p of m.values()) if (p.prevPublishTime < g && g <= p.publishTime && (!best || p.publishTime < best.publishTime)) best = p;
    if (best || toleranceS <= 0n) return best;
    for (const p of m.values()) if (g <= p.publishTime && p.publishTime - g <= toleranceS && (!best || p.publishTime < best.publishTime)) best = p;
    return best;
  }

  /** Same publish time, different content (an equivocation), if seen. */
  conflictsAt(asset: AssetSymbol, publishTime: bigint): Print[] {
    return this.conflicts.filter((c) => c.asset === asset && c.publishTime === publishTime);
  }

  size(asset?: AssetSymbol): number {
    if (asset) return this.by.get(asset)?.size ?? 0;
    let n = 0;
    for (const m of this.by.values()) n += m.size;
    return n;
  }

  /** Forget prints published before `minPublishTime` (memory bound; keep ≥ 2 h for proofs). */
  prune(minPublishTime: bigint): void {
    for (const m of this.by.values()) for (const k of [...m.keys()]) if (k < minPublishTime) m.delete(k);
    for (let i = this.conflicts.length - 1; i >= 0; i--) if (this.conflicts[i].publishTime < minPublishTime) this.conflicts.splice(i, 1);
  }
}

/** Push-feed account `[shard u16 LE, feed_id]` under a push program (NOTES.md §1.2; fixtures/push_feed_addresses.json). */
export async function pushFeedAddress(pushProgram: Address, feedIdHex: string, shard = 0): Promise<Address> {
  const s = new Uint8Array(2);
  new DataView(s.buffer).setUint16(0, shard, true);
  const [a] = await getProgramDerivedAddress({ programAddress: pushProgram, seeds: [s, hexToBytes(feedIdHex)] });
  return a;
}

export interface ChainlinkReport {
  /** Snappy-compressed signed report, as `verify` takes it (NOTES.md §4). */
  compressed: Uint8Array;
  observationsTimestamp: bigint;
  /** int192 with 18 decimals. */
  price: bigint;
  bid?: bigint;
  ask?: bigint;
  /** The verifier config PDA `[report_context[0]]` (NOTES.md §4). */
  configAccount: Address;
}

/** Rule (c) source. The Data Streams REST signing scheme is not documented in this repo, so the operator supplies a command. */
export interface ChainlinkSource {
  report(asset: AssetSymbol, streamIdHex: string, observationsTs?: bigint): Promise<ChainlinkReport | undefined>;
}

/**
 * Runs `cmd` with `AIRBAG_CL_ASSET`, `AIRBAG_CL_STREAM`, `AIRBAG_CL_TS` set; it must
 * print `{"compressedHex","observationsTimestamp","price","configAccount"[,"bid","ask"]}`.
 */
export class CommandChainlinkSource implements ChainlinkSource {
  constructor(private readonly cmd: string) {}
  report(asset: AssetSymbol, streamIdHex: string, ts?: bigint): Promise<ChainlinkReport | undefined> {
    return new Promise((resolve, reject) => {
      const p = spawn(this.cmd, { shell: true, env: { ...process.env, AIRBAG_CL_ASSET: asset, AIRBAG_CL_STREAM: streamIdHex, AIRBAG_CL_TS: ts === undefined ? '' : String(ts) } });
      let out = '';
      p.stdout.on('data', (d) => (out += d.toString()));
      p.on('error', reject);
      p.on('close', (code) => {
        if (code !== 0 || !out.trim()) return resolve(undefined);
        try {
          const j = JSON.parse(out) as Record<string, string>;
          resolve({
            compressed: hexToBytes(j.compressedHex),
            observationsTimestamp: BigInt(j.observationsTimestamp),
            price: BigInt(j.price),
            bid: j.bid === undefined ? undefined : BigInt(j.bid),
            ask: j.ask === undefined ? undefined : BigInt(j.ask),
            configAccount: j.configAccount as Address,
          });
        } catch (e) {
          reject(e);
        }
      });
    });
  }
}

export interface IntakeOptions {
  assets: AssetSymbol[];
  hermes?: HermesClient;
  hermesStream: boolean;
  /** RPC for the ledger scrape (mainnet). */
  scrapeRpc?: Rpc<GetSignaturesForAddressApi & GetTransactionApi>;
  scrape: { enabled: boolean; everyS: number; limitPerProgram: number; delayMs: number };
  /** Chain to read push accounts from, and whether they are citable on the keeper's cluster. */
  pushChain?: Chain;
  pushCitable: boolean;
  push: { enabled: boolean; everyS: number };
  /** Explicit accounts to read instead of Pyth's push-feed PDAs (devnet: the manifest's print accounts). */
  pushAccounts?: { asset: AssetSymbol; address: Address }[];
  chainlink?: ChainlinkSource;
  /** The Hermes-free mirror of mainnet's Pro push prints (kit/mirror.ts), or its local relay. */
  mirror?: MirrorSource;
  alarmGapS: number;
  /** Seconds of history to keep (default 3 h: proofs are accepted until T + 1 h). */
  keepS?: number;
}

/** Wires the sources into a PrintBook, with metrics and the 15 s alarm. */
export class PrintIntake {
  readonly book = new PrintBook();
  private pushAddrs: { asset: AssetSymbol; address: Address; program: Address }[] = [];
  private hermesDisabled = false;
  private readonly alarmed = new Set<AssetSymbol>();
  private readonly m;
  private lastScrapeMs = 0;
  private lastPushMs = 0;
  private mirrorRunning = false;

  constructor(
    private readonly o: IntakeOptions,
    private readonly log: Logger,
    reg: Registry,
    private readonly clock: () => Promise<bigint>,
  ) {
    this.m = {
      prints: reg.counter('airbag_prints_total', 'Signed or on-chain prints seen, by asset and source'),
      age: reg.gauge('airbag_print_age_seconds', 'Age of the newest print of each asset (cluster clock)'),
      alarm: reg.gauge('airbag_alarm', 'Active alarms (1 = firing), by kind and asset'),
      errors: reg.counter('airbag_intake_errors_total', 'Price-source errors, by source'),
      mirrorLatency: reg.gauge('airbag_mirror_latency_seconds', 'Mirror: mainnet publish_time to postable, newest print of each asset'),
    };
    this.book.onPrint((p, isNew) => {
      if (isNew) this.m.prints.inc({ asset: p.asset, source: p.sources[0] });
    });
    this.o.mirror?.onPrint((p) => {
      if (!this.o.assets.includes(p.asset)) return;
      this.addSigned(p.asset, { vaa: p.vaa, message: p.message, proof: p.proof, parsed: p.parsed }, 'mirror', { signature: p.signature, slot: p.slot });
      this.m.mirrorLatency.set({ asset: p.asset }, p.postableMs / 1000 - Number(p.parsed.publishTime));
    });
  }

  get hermesActive(): boolean {
    return Boolean(this.o.hermes?.hasKey) && !this.hermesDisabled;
  }

  private async pushAddresses() {
    if (!this.pushAddrs.length && this.o.pushAccounts?.length) {
      for (const x of this.o.pushAccounts) this.pushAddrs.push({ asset: x.asset, program: PYTH_RECEIVER_PRO, address: x.address });
    }
    if (!this.pushAddrs.length) {
      for (const asset of this.o.assets) {
        for (const program of [PYTH_PUSH_ORACLE_PRO, PYTH_PUSH_ORACLE_CORE]) {
          this.pushAddrs.push({ asset, program, address: await pushFeedAddress(program, FEED_IDS[asset]) });
        }
      }
    }
    return this.pushAddrs;
  }

  addSigned(asset: AssetSymbol, s: SignedPrint, source: PrintSource, ledger?: { signature: string; slot: bigint }): Print {
    return this.book.add({ ...s.parsed, asset, signed: s, source, ledger });
  }

  /** Reads the push accounts once. */
  async readPush(): Promise<number> {
    if (!this.o.push.enabled || !this.o.pushChain) return 0;
    const list = await this.pushAddresses();
    const accs = await this.o.pushChain.getAccounts(list.map((x) => x.address));
    let n = 0;
    accs.forEach((a, i) => {
      if (!a.exists || !a.owner) return;
      if (a.owner !== PYTH_RECEIVER_PRO && a.owner !== PYTH_RECEIVER_CORE) return;
      try {
        const u = decodePriceUpdateV2(a.data);
        if (u.verificationLevel.kind !== 'Full') return;
        this.book.add({ ...u.message, asset: list[i].asset, source: 'push', onchain: { address: a.address, receiver: a.owner, postedSlot: u.postedSlot, citable: this.o.pushCitable } });
        n++;
      } catch {
        /* not a PriceUpdateV2 */
      }
    });
    return n;
  }

  /** One gentle ledger-scrape round (public RPC: one request at a time). */
  async scrapeOnce(): Promise<number> {
    if (!this.o.scrape.enabled || !this.o.scrapeRpc) return 0;
    const feedIds = this.o.assets.map((a) => FEED_IDS[a]);
    const prints = await scrapeRecentPrints(this.o.scrapeRpc, { feedIds, limitPerProgram: this.o.scrape.limitPerProgram, delayMs: this.o.scrape.delayMs });
    let n = 0;
    for (const p of prints) {
      const asset = assetOfFeed(p.parsed.feedId);
      if (!asset) continue;
      this.addSigned(asset, p, 'ledger', { signature: p.signature, slot: p.slot });
      n++;
    }
    return n;
  }

  /** Hermes `latest` once (no-op without a key). */
  async hermesLatest(): Promise<number> {
    if (!this.hermesActive || !this.o.hermes) return 0;
    try {
      const ps = await this.o.hermes.latest(this.o.assets.map((a) => FEED_IDS[a]));
      for (const p of ps) {
        const a = assetOfFeed(p.parsed.feedId);
        if (a) this.addSigned(a, p, 'hermes');
      }
      return ps.length;
    } catch (e) {
      this.hermesFailure(e);
      return 0;
    }
  }

  private hermesFailure(e: unknown): void {
    this.m.errors.inc({ source: 'hermes' });
    if (e instanceof HermesError && (e.status === 401 || e.status === 403)) {
      if (!this.hermesDisabled) this.log.warn('Hermes refused the key; falling back to the ledger scrape', { status: e.status });
      this.hermesDisabled = true;
    } else this.log.warn('Hermes error', { error: errorMessage(e) });
  }

  /**
   * The first signed print of `asset` at or after `t` (Hermes `/v2/updates/price/{t}`),
   * else the earliest print the book holds in `[t, t + maxLag]`.
   */
  async atOrAfter(asset: AssetSymbol, t: bigint, maxLag: bigint): Promise<Print | undefined> {
    if (this.hermesActive && this.o.hermes) {
      try {
        for (const p of await this.o.hermes.at([FEED_IDS[asset]], t)) {
          const a = assetOfFeed(p.parsed.feedId);
          if (a) this.addSigned(a, p, 'hermes');
        }
      } catch (e) {
        this.hermesFailure(e);
      }
    }
    return this.book.range(asset, t, t + maxLag)[0];
  }

  /** One round of every polled source (the `once` command, tests, the main loop). */
  async poll(force = false): Promise<void> {
    const now = Date.now();
    const jobs: Promise<unknown>[] = [];
    // with the mirror, Hermes (if a key is set at all) serves only `at(t)`: the exact seconds the sampler
    // and the fixing need, ~2 requests a minute, while the mirror carries every other print
    if (this.hermesActive && !this.o.hermesStream && !this.o.mirror) jobs.push(this.hermesLatest());
    // the mirror watches on its own inside `run`; a one-off round (`once`, tests) reads it here
    if (this.o.mirror && (force || !this.mirrorRunning)) {
      jobs.push(
        this.o.mirror.pollOnce().catch((e) => {
          this.m.errors.inc({ source: 'mirror' });
          this.log.warn('mirror read failed', { error: errorMessage(e) });
        }),
      );
    }
    if (force || now - this.lastPushMs >= this.o.push.everyS * 1000) {
      this.lastPushMs = now;
      jobs.push(
        this.readPush().catch((e) => {
          this.m.errors.inc({ source: 'push' });
          this.log.warn('push read failed', { error: errorMessage(e) });
        }),
      );
    }
    // the scrape is the no-key fallback; with a working Hermes stream it is not needed
    if (!this.hermesActive && (force || now - this.lastScrapeMs >= this.o.scrape.everyS * 1000)) {
      this.lastScrapeMs = now;
      jobs.push(
        this.scrapeOnce().catch((e) => {
          this.m.errors.inc({ source: 'ledger' });
          this.log.warn('ledger scrape failed', { error: errorMessage(e) });
        }),
      );
    }
    await Promise.all(jobs);
    await this.checkAlarms();
  }

  /** Updates ages and the "no Full print for 15 s" alarm. */
  async checkAlarms(): Promise<{ asset: AssetSymbol; ageS: number | undefined; firing: boolean }[]> {
    const now = await this.clock();
    const out = [];
    for (const asset of this.o.assets) {
      const l = this.book.latest(asset);
      const age = l ? Number(now - l.publishTime) : undefined;
      if (age !== undefined) this.m.age.set({ asset }, age);
      const firing = age === undefined || age > this.o.alarmGapS;
      this.m.alarm.set({ kind: 'no_full_print', asset }, firing ? 1 : 0);
      if (firing && !this.alarmed.has(asset)) {
        this.alarmed.add(asset);
        this.log.alarm('no_full_print', `no Full ${asset} print for more than ${this.o.alarmGapS} s`, { asset, ageS: age, hermes: this.hermesActive });
      } else if (!firing && this.alarmed.delete(asset)) {
        this.log.info('print flow restored', { asset, ageS: age });
      }
      out.push({ asset, ageS: age, firing });
    }
    this.book.prune(now - BigInt(this.o.keepS ?? 3 * 3600));
    return out;
  }

  /** Long-running loops until `signal` aborts: Hermes SSE (with reconnects) and the polls. */
  async run(signal: AbortSignal, tickMs = 1000): Promise<void> {
    const loops: Promise<void>[] = [];
    if (this.hermesActive && this.o.hermesStream && this.o.hermes && !this.o.mirror) loops.push(this.streamLoop(signal));
    if (this.o.mirror) {
      this.mirrorRunning = true;
      loops.push(this.o.mirror.run(signal).finally(() => (this.mirrorRunning = false)));
    }
    loops.push(
      (async () => {
        while (!signal.aborted) {
          try {
            await this.poll();
          } catch (e) {
            this.log.warn('intake poll failed', { error: errorMessage(e) });
          }
          await sleep(tickMs, signal);
        }
      })(),
    );
    await Promise.all(loops);
  }

  private async streamLoop(signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    while (!signal.aborted && this.hermesActive && this.o.hermes) {
      try {
        await this.o.hermes.stream(
          this.o.assets.map((a) => FEED_IDS[a]),
          (ps) => {
            backoff = 1000;
            for (const p of ps) {
              const a = assetOfFeed(p.parsed.feedId);
              if (a) this.addSigned(a, p, 'hermes');
            }
          },
          { signal },
        );
      } catch (e) {
        if (signal.aborted) return;
        this.hermesFailure(e);
      }
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** Builds the intake from config: Hermes only with a key; scrape + push against the print RPC. */
/** The mirror from config: a local relay when `AIRBAG_MIRROR_URL` is set, else mainnet directly. */
export function makeMirror(assets: AssetSymbol[], m: import('./config.js').MirrorConfig, log: Logger): MirrorSource {
  const l = (level: 'debug' | 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => log[level](msg, extra);
  if (m.relayUrl) return new RelayMirror(m.relayUrl.replace(/\/+$/, ''), assets, l);
  return new PrintMirror({ assets, rpcUrl: m.rpcUrl, wsUrl: m.wsUrl, pollMs: m.pollMs, maxRps: m.maxRps }, l);
}

/** The manifest's print accounts as push accounts, when `citePrintAccounts` is on and the cluster is devnet. */
export function ownPrintAccounts(cfg: { assets: AssetSymbol[]; cluster: string; prices: { citePrintAccounts?: boolean }; deployment?: { printAccounts?: Partial<Record<string, string>> | null } }): { asset: AssetSymbol; address: Address }[] | undefined {
  if (!cfg.prices.citePrintAccounts || cfg.cluster !== 'devnet') return undefined;
  const pa = cfg.deployment?.printAccounts;
  const out = cfg.assets.flatMap((a) => (pa?.[a] ? [{ asset: a, address: pa[a] as Address }] : []));
  return out.length ? out : undefined;
}

export function makeIntake(
  cfg: { assets: AssetSymbol[]; cluster: string; prices: import('./config.js').PriceSourceConfig; deployment?: { printAccounts?: Partial<Record<string, string>> | null } },
  pushChain: Chain | undefined,
  log: Logger,
  reg: Registry,
  clock: () => Promise<bigint>,
): PrintIntake {
  const p = cfg.prices;
  const hermes = p.hermesApiKey ? new HermesClient({ apiKey: p.hermesApiKey, baseUrl: p.hermesUrl }) : undefined;
  const own = ownPrintAccounts(cfg);
  return new PrintIntake(
    {
      assets: cfg.assets,
      hermes,
      hermesStream: p.hermesStream,
      scrapeRpc: p.scrape.enabled ? (createSolanaRpc(p.printRpcUrl) as unknown as Rpc<GetSignaturesForAddressApi & GetTransactionApi>) : undefined,
      scrape: p.scrape,
      pushChain,
      // push accounts live on mainnet: citable only by a mainnet keeper; a devnet keeper may cite the
      // deployment's own print accounts (the pusher's, AIRBAG_CITE_PRINT_ACCOUNTS), read from its own cluster
      pushCitable: cfg.cluster === 'mainnet' || Boolean(own),
      push: own ? { ...p.push, enabled: true } : p.push,
      pushAccounts: own,
      chainlink: p.chainlink.enabled && p.chainlink.reportCmd ? new CommandChainlinkSource(p.chainlink.reportCmd) : undefined,
      mirror: p.source === 'mirror' ? makeMirror(cfg.assets, p.mirror, log) : undefined,
      alarmGapS: p.alarmGapS,
    },
    log,
    reg,
    clock,
  );
}
