/**
 * `airbag devnet pusher`: keeps one Full PriceUpdateV2 account per asset fresh on
 * devnet, from Pyth Hermes, for the app.
 *
 * Why: the app shows the price of, and buys cite, the manifest's `printAccounts`; a
 * buy needs a print ≤ 8 s old when it executes (PolicyParams.buy_max_staleness_s, default
 * and cap 8 s: MAX_BUY_STALENESS_S) and at most 2 s ahead of the cluster clock. On
 * mainnet the Pro-compatible push accounts do that every ~5 s; on devnet Pyth's
 * sponsored push feeds are hours to days stale. So the pusher posts the latest Hermes
 * print of each asset Full through rec2HHDD (`post_update_atomic`, ~99K CU) into the
 * keypair accounts keys/devnet/print-<ASSET>.json, written by the `pusher` key. Guardian
 * set 1 is byte-identical on devnet, so mainnet Hermes prints verify Full there
 * (`airbag devnet pins` checks it).
 *
 * Cost: one ~5,000-lamport fee per asset per round: BTC + SOL every 3 s ≈ 0.29 SOL/day,
 * every 5 s ≈ 0.17 SOL/day (docs/DEVNET.md §1). Each account's rent (~0.0018 SOL) is
 * paid once by the first post.
 *
 * Without a Hermes key, `--source mirror` (`runMirrorPusher`) posts the signed payload of
 * each ~5 s mainnet Pro push update as soon as the mirror has it (kit/mirror.ts), one post
 * per asset per update (BTC + SOL ≈ 0.17 SOL/day), and serves the mirrored prints to the
 * keepers on the same machine (kit/mirror-relay.ts).
 */
import type { Address, KeyPairSigner } from '@solana/kit';
import { type AssetSymbol, FEED_IDS, HermesClient, type SignedPrint, postUpdateAtomicIx, signAndEncode, simpleTx } from '@airbag/sdk';
import { DEFAULT_RPC, type MirrorSource, type MirroredPrint, type RpcChain } from '@airbag/archivist-prover/kit';

export interface PusherOptions {
  chain: RpcChain;
  hermes: HermesClient;
  payer: KeyPairSigner;
  accounts: Partial<Record<AssetSymbol, KeyPairSigner>>;
  everyS: number;
  dryRun: boolean;
  /** Stop after this many rounds (0 = until the signal aborts). */
  rounds?: number;
  signal?: AbortSignal;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface PushRecord {
  asset: AssetSymbol;
  account: Address;
  publishTime: bigint;
  signature: string;
  ok: boolean;
  size: number;
  ms: number;
  err?: string;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
  });

export async function runPusher(o: PusherOptions): Promise<PushRecord[]> {
  const assets = Object.keys(o.accounts) as AssetSymbol[];
  const feeds = assets.map((a) => FEED_IDS[a]);
  const last = new Map<AssetSymbol, bigint>();
  const out: PushRecord[] = [];
  let lifetime: { at: number; l: Awaited<ReturnType<RpcChain['latestBlockhash']>> } | undefined;
  for (let round = 0; !o.signal?.aborted && (!o.rounds || round < o.rounds); round++) {
    const t0 = Date.now();
    try {
      if (!lifetime || Date.now() - lifetime.at > 20_000) lifetime = { at: Date.now(), l: await o.chain.latestBlockhash() };
      const prints: SignedPrint[] = await o.hermes.latest(feeds);
      await Promise.all(
        assets.map(async (a) => {
          const p = prints.find((x) => x.parsed.feedId === FEED_IDS[a]);
          if (!p || p.parsed.publishTime <= (last.get(a) ?? 0n)) return;
          const ix = await postUpdateAtomicIx({ payer: o.payer, priceUpdate: o.accounts[a]!, writeAuthority: o.payer, print: p });
          const wire = await signAndEncode(simpleTx(o.payer, [ix], 120_000, { lifetime: lifetime!.l }));
          const s = Date.now();
          const rec: PushRecord = { asset: a, account: o.accounts[a]!.address, publishTime: p.parsed.publishTime, signature: wire.signature, ok: true, size: wire.size, ms: 0 };
          if (o.dryRun) {
            o.log('plan post_update_atomic', { asset: a, account: rec.account, publishTime: rec.publishTime, size: wire.size });
          } else {
            const r = await o.chain.send(wire, { timeoutMs: 20_000 });
            rec.ok = r.ok;
            rec.err = r.err;
            rec.ms = Date.now() - s;
            if (r.ok) last.set(a, p.parsed.publishTime);
            else o.log('post failed', { asset: a, err: r.err, logs: r.logs?.slice(-4) });
          }
          out.push(rec);
          if (out.length > 1_000) out.shift();
        }),
      );
      if (round % 20 === 0) o.log('pushing', { round, last: Object.fromEntries([...last].map(([a, t]) => [a, Number(t)])) });
    } catch (e) {
      o.log('round failed', { error: e instanceof Error ? e.message : String(e) });
      lifetime = undefined;
    }
    if (o.rounds && round + 1 >= o.rounds) break;
    await sleep(Math.max(200, o.everyS * 1000 - (Date.now() - t0)), o.signal);
  }
  return out;
}

/** The mirror's settings from the environment (the keepers read the same variables, kit/config.ts). */
export function mirrorEnv(env: NodeJS.ProcessEnv = process.env): { rpcUrl: string; wsUrl?: string; pollMs: number; maxRps: number } {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return { rpcUrl: env.MAINNET_RPC_URL || DEFAULT_RPC.mainnet, wsUrl: env.MAINNET_WS_URL || undefined, pollMs: n(env.AIRBAG_MIRROR_POLL_MS, 1_000), maxRps: n(env.AIRBAG_MIRROR_MAX_RPS, 3) };
}

export interface MirrorPusherOptions {
  chain: Pick<RpcChain, 'latestBlockhash' | 'send'> & Partial<Pick<RpcChain, 'sendNoConfirm'>>;
  /**
   * Send each post without waiting for its confirmation (`AIRBAG_PUSHER_NO_CONFIRM=1`): on a shared public
   * RPC the confirmation poll is the scarcest budget (docs/DEVNET.md §9.1); the next print replaces this one
   * ~5 s later, and the account read shows whether posts land. The record's `ageAtLandMs` is then unset.
   */
  noConfirm?: boolean;
  mirror: MirrorSource;
  payer: KeyPairSigner;
  accounts: Partial<Record<AssetSymbol, KeyPairSigner>>;
  dryRun: boolean;
  /** Stop once this many posts were made per asset (0 / undefined = until the signal aborts). */
  posts?: number;
  /** Run the mirror's own loop here (default true; false when something else runs it). */
  runMirror?: boolean;
  signal?: AbortSignal;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  /** Called with each post's record once it is known (measurement). */
  onRecord?: (r: MirrorPushRecord) => void;
  now?: () => number;
}

export interface MirrorPushRecord extends PushRecord {
  /** The mainnet transaction the signed payload came from. */
  mainnetSignature: string;
  /** mainnet publish_time → postable (the mirror's latency), ms. */
  latencyMs: number;
  /** Age of the print when the post was sent, ms. */
  ageAtSendMs: number;
  /** Age of the print when the post confirmed (what a buy citing the account meets first), ms. */
  ageAtLandMs?: number;
  /** mainnet publish_time → the mirror saw the new value, ms. */
  detectMs: number;
  /** The print was already on the account when the mirror started (not a latency sample). */
  initial?: boolean;
}

/**
 * Posts every mirrored print as it arrives: per asset one post in flight, a newer print
 * waiting behind it (latest wins), never an older publish time over a newer one (the
 * receiver would overwrite the account with it).
 */
export async function runMirrorPusher(o: MirrorPusherOptions): Promise<MirrorPushRecord[]> {
  const now = o.now ?? (() => Date.now());
  const assets = (Object.keys(o.accounts) as AssetSymbol[]).filter((a) => o.accounts[a]);
  const out: MirrorPushRecord[] = [];
  const last = new Map<AssetSymbol, bigint>();
  const posted = new Map<AssetSymbol, number>();
  const busy = new Set<AssetSymbol>();
  const waiting = new Map<AssetSymbol, MirroredPrint>();
  const inflight = new Set<Promise<void>>();
  const ac = new AbortController();
  const stop = () => ac.abort();
  o.signal?.addEventListener('abort', stop, { once: true });
  if (o.signal?.aborted) stop();
  let lifetime: { at: number; l: Awaited<ReturnType<RpcChain['latestBlockhash']>> } | undefined;

  const done = () => Boolean(o.posts) && assets.every((a) => (posted.get(a) ?? 0) >= o.posts!);
  const post = async (p: MirroredPrint): Promise<void> => {
    const a = p.asset;
    const publishMs = Number(p.parsed.publishTime) * 1000;
    try {
      if (!lifetime || now() - lifetime.at > 20_000) lifetime = { at: now(), l: await o.chain.latestBlockhash() };
      const ix = await postUpdateAtomicIx({ payer: o.payer, priceUpdate: o.accounts[a]!, writeAuthority: o.payer, print: p });
      const wire = await signAndEncode(simpleTx(o.payer, [ix], 120_000, { lifetime: lifetime.l }));
      const sentMs = now();
      const rec: MirrorPushRecord = {
        asset: a,
        account: o.accounts[a]!.address,
        publishTime: p.parsed.publishTime,
        signature: wire.signature,
        ok: true,
        size: wire.size,
        ms: 0,
        mainnetSignature: p.signature,
        latencyMs: p.postableMs - publishMs,
        ageAtSendMs: sentMs - publishMs,
        detectMs: p.detectedMs - publishMs,
        initial: p.initial,
      };
      if (o.dryRun) {
        o.log('plan post_update_atomic', { asset: a, account: rec.account, publishTime: rec.publishTime, size: wire.size, ageAtSendMs: rec.ageAtSendMs });
        last.set(a, p.parsed.publishTime);
      } else {
        if (o.noConfirm && o.chain.sendNoConfirm) {
          const r = await o.chain.sendNoConfirm(wire);
          rec.ok = r.ok;
          rec.err = r.err;
          rec.ms = now() - sentMs;
          if (r.ok) last.set(a, p.parsed.publishTime);
          else o.log('post failed', { asset: a, err: r.err });
          posted.set(a, (posted.get(a) ?? 0) + 1);
          out.push(rec);
          if (out.length > 5_000) out.shift();
          o.onRecord?.(rec);
          return;
        }
        let r = await o.chain.send(wire, { timeoutMs: 20_000 });
        // solana-test-validator only (the rehearsal, mirror-measure): its program cache refuses a few
        // transactions while it warms up; the same bytes go through a moment later
        if (!r.ok && /ProgramCacheHitMaxLimit/.test(r.err ?? '')) r = await o.chain.send(wire, { timeoutMs: 20_000 });
        rec.ok = r.ok;
        rec.err = r.err;
        rec.ms = now() - sentMs;
        if (r.ok) {
          rec.ageAtLandMs = now() - publishMs;
          last.set(a, p.parsed.publishTime);
        } else {
          o.log('post failed', { asset: a, err: r.err, logs: r.logs?.slice(-4) });
          if (/blockhash/i.test(r.err ?? '')) lifetime = undefined;
        }
      }
      posted.set(a, (posted.get(a) ?? 0) + 1);
      out.push(rec);
      if (out.length > 5_000) out.shift();
      o.onRecord?.(rec);
    } catch (e) {
      o.log('post failed', { asset: a, error: e instanceof Error ? e.message : String(e) });
      lifetime = undefined;
    }
  };
  const drain = (a: AssetSymbol): void => {
    const p = waiting.get(a);
    if (!p || busy.has(a) || ac.signal.aborted) return;
    waiting.delete(a);
    if (p.parsed.publishTime <= (last.get(a) ?? 0n)) return;
    busy.add(a);
    const t = post(p).finally(() => {
      busy.delete(a);
      inflight.delete(t);
      if (done()) stop();
      else drain(a);
    });
    inflight.add(t);
  };
  const off = o.mirror.onPrint((p) => {
    if (!o.accounts[p.asset]) return;
    const w = waiting.get(p.asset);
    if (!w || p.parsed.publishTime > w.parsed.publishTime) waiting.set(p.asset, p);
    drain(p.asset);
  });
  let rounds = 0;
  const report = setInterval(() => {
    const st = o.mirror.stats();
    o.log('mirror pushing', { round: ++rounds, last: Object.fromEntries([...last].map(([a, t]) => [a, Number(t)])), latencyMs: st.latencyMs, requestsPerMin: st.requestsPerMin, rateLimited: st.rateLimited });
  }, 60_000);
  try {
    if (o.runMirror ?? true) await o.mirror.run(ac.signal);
    else await new Promise<void>((r) => (ac.signal.aborted ? r() : ac.signal.addEventListener('abort', () => r(), { once: true })));
    await Promise.allSettled([...inflight]);
  } finally {
    clearInterval(report);
    off();
    o.signal?.removeEventListener('abort', stop);
  }
  return out;
}
