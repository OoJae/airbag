/**
 * `airbag devnet pusher`: keeps one Full PriceUpdateV2 account per asset fresh on
 * devnet, from Pyth Hermes, for the app.
 *
 * Why: the app shows the price of, and buys cite, the manifest's `printAccounts`; a
 * buy needs a print ≤ 5 s old when it executes (PolicyParams.buy_max_staleness_s). On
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
 */
import type { Address, KeyPairSigner } from '@solana/kit';
import { type AssetSymbol, FEED_IDS, HermesClient, type SignedPrint, postUpdateAtomicIx, signAndEncode, simpleTx } from '@airbag/sdk';
import type { RpcChain } from '@airbag/archivist-prover/kit';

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
