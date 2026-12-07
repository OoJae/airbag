/**
 * `airbag buy --rung ADDR --cover USD [--keypair FILE] [--print ADDR] [--slippage-bps 50]`
 *
 * A wallet-mode `buy_claim` priced exactly as the program prices it: @airbag/sdk
 * `ticketQuote` (table entry, gate D*, z-band, floored quote, `buy_cost`) on the
 * WASM replica, against the Full print account the buy cites, with the app's
 * slippage band (app/lib/chain/quote.ts `exactQuote`: amount_in and max_premium
 * raised by the band; min_output is always 2X). v0 with the rung's lookup table.
 */
import type { Address } from '@solana/kit';
import { type CliArgs } from '@airbag/archivist-prover/kit';
import { SwapDirection, buyClaimTx, claimPda, loadAirbagEngine, rungAltAddresses, ticketQuote } from '@airbag/sdk';
import { loadSnapshot } from '@airbag/archivist-prover/kit';

import { stringify } from '../util/json.js';
import { cliEnv, fmtUsd, readPrintAccount, sendMsg, signerFrom, tableContaining, tablesOf, waitTableRooted } from './common.js';

const ceilBps = (v: bigint, bps: number) => (v * BigInt(10_000 + bps) + 9_999n) / 10_000n;

export interface BuyResult {
  claim: Address;
  rung: Address;
  owner: Address;
  cover: bigint;
  premium: bigint;
  maxPremium: bigint;
  amountIn: bigint;
  dstarBps: bigint;
  printPublishTime: bigint;
  printAgeAtQuote: bigint;
  /** Time spent waiting for the rung's lookup table to be rooted (0 for an old table). */
  tableRootWaitMs: number;
  signature: string;
  ok: boolean;
  size: number;
  cu?: number;
  ms: number;
  err?: string;
}

export async function buy(args: CliArgs): Promise<number> {
  const r = await buyOnce(args);
  process.stdout.write(stringify(r) + '\n');
  return r.ok ? 0 : 1;
}

export async function buyOnce(args: CliArgs): Promise<BuyResult> {
  const f = args.flags;
  const env = await cliEnv(args, { acts: true });
  const buyer = await signerFrom(args, env, 'alice');
  const rungAddr = String(f.rung ?? '') as Address;
  if (!rungAddr) throw new Error('--rung ADDR is required');
  const coverUsd = Number(f.cover ?? 10);
  if (!(coverUsd >= 1)) throw new Error('--cover must be at least 1 (USD)');
  const cover = BigInt(Math.round(coverUsd * 1e6));
  const slippageBps = Number(f['slippage-bps'] ?? 50);

  const snap = await loadSnapshot(env.chain, { ids: env.ids, usdcMint: env.usdcMint, markets: true, claims: false, assets: [0, 1] });
  const info = snap.rungs.get(rungAddr);
  if (!info?.marketData || !info.guards) throw new Error(`rung ${rungAddr} not found or not live`);
  const asset = info.rung.asset === 1 ? 'BTC' : info.rung.asset === 0 ? 'SOL' : 'ETH';
  const printAddr = (f.print as Address | undefined) ?? (env.deployment?.printAccounts as Record<string, Address> | undefined)?.[asset] ?? env.manifest?.printAccounts[asset];
  if (!printAddr) throw new Error(`no print account for ${asset}: pass --print ADDR (a Full PriceUpdateV2 account)`);
  const tables = await tablesOf(env.chain, [snap.config.params.rungFactory, snap.vault.params.keeper]);
  const alt = tableContaining(tables, rungAltAddresses(snap.ctx, info.rk));
  if (!alt) throw new Error(`no lookup table holds the rung's accounts yet (the rung factory creates it after the rung)`);
  const rooted = await waitTableRooted(env.chain, Object.keys(alt)[0] as Address);

  const engine = await loadAirbagEngine();
  const print = await readPrintAccount(env.chain, printAddr);
  const now = (await env.chain.now()) + 1n; // the next slot's clock
  const vol = snap.vol[info.rung.asset];
  if (!vol) throw new Error('the volatility sampler has not started');
  const t = ticketQuote({
    engine,
    market: info.marketData,
    guards: info.guards,
    rung: info.rung,
    tables: snap.tables.params,
    policy: snap.config.params.policy,
    vol,
    print: { price: print.update.message.price, exponent: print.update.message.exponent, publishTime: print.update.message.publishTime, conf: print.update.message.conf },
    cover,
    now,
  });
  if (!t.sellable) throw new Error(`not sellable now: ${stringify({ saleWindow: t.saleWindow, volFresh: t.volFresh, printFresh: t.printFresh, printTimeOk: t.printTimeOk, printConfOk: t.printConfOk, inSalesBand: t.inSalesBand, inPoolBand: t.inPoolBand, dstar: t.dstar })}`);
  const amountIn = slippageBps > 0 ? ceilBps(t.quote.amountIn, slippageBps) : t.quote.amountIn;
  const swapped = engine.swap(info.marketData, now, SwapDirection.UsdcToYes, amountIn, 2n * cover, info.guards);
  const params = engine.premiumParams(t.pathMultE4, snap.tables.params.marginBps, t.eventBps, snap.tables.params.gasUsdc);
  const cost = engine.buyCost(cover, amountIn, swapped.swap.output, t.dstar, params);
  const maxPremium = slippageBps > 0 ? ceilBps(cost.total, slippageBps) : cost.total;

  const nonce = BigInt(Date.now());
  const claim = await claimPda(env.ids, rungAddr, buyer.address, nonce);
  const lifetime = await env.chain.latestBlockhash();
  const msg = await buyClaimTx({ ctx: snap.ctx, buyer, rk: info.rk, claim, args: { cover, nonce, amountIn, maxPremium }, print: { priceUpdate: printAddr, receiver: print.receiver }, rungAlt: alt, lifetime });
  const s = await sendMsg(env, msg, `buy_claim ${fmtUsd(cover)} on ${rungAddr}`, lifetime.lastValidBlockHeight);
  const bought = s.events.find((e) => e.name === 'ClaimBought')?.data as { premium?: bigint; dstarBps?: bigint } | undefined;
  return {
    claim,
    rung: rungAddr,
    owner: buyer.address,
    cover,
    premium: bought?.premium ?? cost.total,
    maxPremium,
    amountIn,
    dstarBps: bought?.dstarBps ?? t.dstarBps,
    printPublishTime: print.update.message.publishTime,
    printAgeAtQuote: now - 1n - print.update.message.publishTime,
    tableRootWaitMs: rooted.waitedMs,
    signature: s.signature,
    ok: s.ok,
    size: s.size,
    cu: s.cu,
    ms: s.ms,
    err: s.ok ? undefined : `${s.err}\n${(s.logs ?? []).slice(-6).join('\n')}`,
  };
}
