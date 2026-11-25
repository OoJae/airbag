/**
 * `airbag localnet real-prints [--rounds 3] [--per-program 4]` — the free path
 * measured on the localnet: real signed Pyth prints scraped from public mainnet
 * posts (@airbag/sdk `scrapeRecentPrints`, the archivist's no-key fallback) are
 * re-posted through the real `rec2HHDD` bytecode on the local validator, where the
 * dumped mainnet guardian set 1 (the 5 Pyth Pro routers) verifies them. Reports
 * whether each lands Full and how old it is against the localnet clock when it
 * lands, next to the 5 s buy/seed freshness limit (PolicyParams::DEFAULT
 * buy_max_staleness_s) and the sampler's exact-grid requirement.
 *
 * Gentle on the public RPC: one round = 2 getSignaturesForAddress + at most
 * 2 × per-program getTransaction calls, 300 ms apart (`--rounds` rounds, 10 s apart).
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type GetSignaturesForAddressApi, type GetTransactionApi, type Rpc, createSolanaRpc } from '@solana/kit';
import { FEED_IDS, PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO, decodePriceUpdateV2, postUpdateAtomicIx, scrapeRecentPrints, signAndEncode, simpleTx, vaaGuardianSetIndex } from '@airbag/sdk';
import { type CliArgs, persistentKeypair } from '@airbag/archivist-prover/kit';

import { stringify } from '../util/json.js';
import { cliEnv } from './common.js';

export async function realPrints(args: CliArgs): Promise<number> {
  const f = args.flags;
  const env = await cliEnv(args, { acts: true });
  if (env.cluster !== 'localnet') throw new Error('real-prints posts to the localnet only');
  const mainnet = createSolanaRpc(String(f['print-rpc'] ?? 'https://api.mainnet-beta.solana.com')) as unknown as Rpc<GetSignaturesForAddressApi & GetTransactionApi>;
  const keys = join(env.stateDir, 'keys');
  mkdirSync(keys, { recursive: true });
  const payer = await persistentKeypair(keys, 'carol');
  const rounds = Number(f.rounds ?? 3);
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < rounds; r++) {
    if (r) await new Promise((x) => setTimeout(x, 10_000));
    const prints = await scrapeRecentPrints(mainnet, { feedIds: [FEED_IDS.BTC, FEED_IDS.SOL], limitPerProgram: Number(f['per-program'] ?? 4), delayMs: 300, programs: [PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO] });
    const scrapedAt = Math.floor(Date.now() / 1000);
    // the newest print per feed
    const best = new Map<string, (typeof prints)[number]>();
    for (const p of prints) if (!best.has(p.parsed.feedId) || best.get(p.parsed.feedId)!.parsed.publishTime < p.parsed.publishTime) best.set(p.parsed.feedId, p);
    for (const p of best.values()) {
      const acct = await persistentKeypair(keys, `real-print-${p.parsed.feedId.slice(0, 8)}`);
      const lifetime = await env.chain.latestBlockhash();
      const ix = await postUpdateAtomicIx({ payer, priceUpdate: acct, writeAuthority: payer, print: p });
      const wire = await signAndEncode(simpleTx(payer, [ix], 140_000, { lifetime }));
      const res = await env.chain.send(wire, { lastValidBlockHeight: lifetime.lastValidBlockHeight });
      const now = Number(await env.chain.now());
      let level = 'not posted';
      if (res.ok) level = decodePriceUpdateV2((await env.chain.getAccounts([acct.address]))[0].data).verificationLevel.kind;
      const age = now - Number(p.parsed.publishTime);
      rows.push({
        round: r + 1,
        feed: p.parsed.feedId === FEED_IDS.BTC ? 'BTC' : 'SOL',
        sourceTx: p.signature,
        publishTime: p.parsed.publishTime,
        price: Number(p.parsed.price) * 10 ** p.parsed.exponent,
        guardianSet: vaaGuardianSetIndex(p.vaa),
        ageWhenScrapedS: scrapedAt - Number(p.parsed.publishTime),
        posted: res.ok,
        level,
        ageWhenLandedS: age,
        buyFresh: age <= 5,
        onGrid: Number(p.parsed.publishTime) % 60 === 0,
        cu: res.cu,
        size: wire.size,
        err: res.ok ? undefined : res.err,
      });
    }
  }
  const landed = rows.filter((x) => x.posted);
  process.stdout.write(
    stringify({
      rows,
      summary: {
        posted: `${landed.length}/${rows.length}`,
        full: landed.filter((x) => x.level === 'Full').length,
        buyFresh: landed.filter((x) => x.buyFresh).length,
        onSamplerGrid: rows.filter((x) => x.onGrid).length,
        medianAgeWhenLandedS: median(landed.map((x) => Number(x.ageWhenLandedS))),
      },
    }) + '\n',
  );
  return 0;
}

function median(v: number[]): number | null {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
