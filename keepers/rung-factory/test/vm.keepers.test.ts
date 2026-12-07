// Both keepers against the VM suite's deployment (LiteSVM: our SBF programs + the
// mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs), through
// clients/ts/vm-bridge. Nothing but the users' buy and the oracle prints comes
// from the test: the rung-factory starts the volatility sampler, places, creates
// and seeds two rungs on its schedule, samples the next grid point, pulls residuals
// and re-anchors a pool the oracle has left behind, and final-locks; the
// archivist-prover proves the touch, records the fixing and settles; the factory
// then collects the vault's winnings into the reserve.
import { type Address, type KeyPairSigner, createKeyPairSignerFromBytes, generateKeyPairSigner } from '@solana/kit';
import { getTokenDecoder } from '@solana-program/token';
import {
  ASSET,
  type AirbagContext,
  type AirbagEngine,
  FEED_IDS,
  PYTH_RECEIVER_PRO,
  type RungKeys,
  airbagContext,
  buyClaimTx,
  claimPda,
  claims as claimsGen,
  decodeEvents,
  decodePriceUpdateV2,
  decodeRungState,
  loadAirbagEngine,
  rungKeys,
  rungs as rungsGen,
  signAndEncode,
  ticketQuote,
  vault as vaultGen,
} from '@airbag/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Archivist, ARCHIVIST_MIGRATIONS } from '../../archivist-prover/src/archivist/service.js';
import type { Runtime } from '../../archivist-prover/src/kit/runtime.js';
import { testRuntime } from '../../archivist-prover/test/support/runtime.js';
import { VmBridge, VmChain, bridgeAvailable } from '../../archivist-prover/test/support/vmChain.js';
import { factoryOptions } from '../src/config.js';
import { FACTORY_MIGRATIONS, RungFactory } from '../src/factory.js';

const P_BTC = 1_795_132_800n; // 2026-11-20T00:00:00Z
const USD = 1_000_000n;
const G1 = P_BTC - 7_200n; // a sampler grid point, 22:00 UTC

describe.skipIf(!bridgeAvailable())('rung-factory + archivist-prover on the VM deployment (LiteSVM, SBF)', () => {
  let vm: VmBridge;
  let chain: VmChain;
  let engine: AirbagEngine;
  let ctx: AirbagContext;
  let signer: Record<string, KeyPairSigner>;
  let frt: Runtime;
  let art: Runtime;
  let factory: RungFactory;
  let archivist: Archivist;
  let price = 6_290_000_000_000n;
  const summary: Record<string, unknown> = {};

  const data = async (a: Address) => {
    const [x] = await chain.getAccounts([a]);
    if (!x.exists) throw new Error(`${a} missing`);
    return x.data;
  };
  /** An on-chain Full print (as a push feed would hold), fed to both keepers' books as citable. */
  async function print(label: string, priceE8: bigint, publish: bigint, prev = publish - 1n, confBps?: number): Promise<Address> {
    const r = await vm.call('inject_print', { label, feed: FEED_IDS.BTC, price_e8: priceE8, publish_time: publish, prev_publish_time: prev, conf_bps: confBps });
    const addr = r.address as Address;
    const u = decodePriceUpdateV2(await data(addr));
    for (const rt of [frt, art]) rt.intake.book.add({ ...u.message, asset: 'BTC', source: 'inject', onchain: { address: addr, receiver: PYTH_RECEIVER_PRO, postedSlot: u.postedSlot, citable: true } });
    return addr;
  }
  const rungs = async () => [...(await factory.snapshot()).rungs.values()];

  beforeAll(async () => {
    vm = new VmBridge();
    chain = new VmChain(vm);
    engine = await loadAirbagEngine();
    const boot = await vm.call('boot', { start: P_BTC - 4n * 86_400n - 3_600n });
    signer = {};
    for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
    chain.remember(Object.values(boot.keys as Record<string, string>));
    ctx = await airbagContext();
    // the factory: Config.rung_factory signs and pays, VaultParams.keeper seeds and re-anchors
    frt = testRuntime(chain, signer.factory, FACTORY_MIGRATIONS, { assets: ['BTC'] }, 'rung-factory');
    const sched = factoryOptions({
      preset: 'recoverable-first',
      products: [
        { id: 'demo-btc-down', class: 'cover', window: 'rolling', durationS: 21_600, asset: 'BTC', direction: 'down', k: [1.0], seedUsd: 1_000, claimCapUsd: 100 },
        { id: 'demo-btc-up', class: 'ladder', window: 'rolling', durationS: 21_600, asset: 'BTC', direction: 'up', k: [1.0], seedUsd: 1_000, claimCapUsd: 100 },
      ],
      roundUsd: { BTC: 50 },
      freshPrintS: 3,
      sweep: { everyS: 1_000_000, minUsd: 1 },
    });
    factory = new RungFactory(frt, signer.keeper, engine, sched);
    // the archivist: the VM's prover key
    art = testRuntime(chain, signer.prover, ARCHIVIST_MIGRATIONS, { assets: ['BTC'] }, 'archivist-prover');
    archivist = new Archivist(art, { tickMs: 1_000, bounty: false, prewarmTables: true });
  }, 600_000);

  afterAll(() => {
    if (Object.keys(summary).length) console.log('keepers on the VM:', JSON.stringify(summary, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
    frt?.close();
    art?.close();
    vm?.close();
  });

  it('starts the sampler, then places, creates and seeds both schedule rungs (seed checked against the oracle anchor)', async () => {
    await chain.setTime(G1 + 2n);
    await print('vol/start', price, G1);
    const r = await factory.tick();
    expect(r.volSamples).toBe(1);
    const vol = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
    expect([vol.samples, vol.lastGridTs]).toEqual([1n, G1]);
    // the Start print was 2 s old: fresh enough to seed in the same pass
    expect(r.created).toHaveLength(2);
    const live = await rungs();
    expect(live).toHaveLength(2);
    for (const x of live) {
      expect([x.rung.status, x.rung.endTs, x.inventory?.status]).toEqual([1, P_BTC, 1]);
      expect(x.rung.direction === 0 ? x.rung.barrierE8 < price : x.rung.barrierE8 > price).toBe(true);
      expect(x.rung.barrierE8 % 5_000_000_000n).toBe(0n);
      expect(x.inventory!.seeded).toBe(1_000n * USD);
      // the program accepted the seed: the pool's initial price is the gate D* the factory computed
      expect(x.rung.seedPriceBps).toBeGreaterThanOrEqual(100);
      expect(x.rung.seedPriceBps).toBeLessThanOrEqual(3_500);
      // escrow initialised and the rung table published for buyers and provers
      expect(x.escrow).toBeDefined();
      expect(frt.alts.containing([x.rk.rung, x.rk.escrow])).toBeDefined();
    }
    summary.created = live.map((x) => ({ direction: x.rung.direction, barrierE8: x.rung.barrierE8, seedPriceBps: x.rung.seedPriceBps }));
    // a restart-safe second pass creates nothing new and samples the next grid point when it is due
    await chain.setTime(G1 + 62n);
    await print('vol/2', price + 1_500_000_000n, G1 + 60n);
    const r2 = await factory.tick();
    expect(r2.created).toHaveLength(0);
    expect(r2.volSamples).toBe(1);
    expect(rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC])).lastGridTs).toBe(G1 + 60n);
  });

  it('pulls residuals and re-anchors the down rung after the price falls 0.3 %', async () => {
    price = (price * 997n) / 1_000n;
    await chain.setTime(G1 + 70n);
    await print('drift', price, G1 + 69n);
    const down = (await rungs()).find((x) => x.rung.direction === 0)!;
    const before = engine.poolState(down.marketData!).poolZ;
    let reanchored = false;
    for (let i = 0; i < 3 && !reanchored; i++) {
      const r = await factory.tick();
      reanchored = r.reanchors.some((x) => x.rung === down.address && x.status === 'confirmed');
      await chain.setTime(G1 + 71n + BigInt(i));
      await print(`drift/${i}`, price, G1 + 70n + BigInt(i));
    }
    expect(reanchored).toBe(true);
    const after = (await rungs()).find((x) => x.address === down.address)!;
    expect(after.inventory!.reanchors).toBeGreaterThanOrEqual(1);
    expect(engine.poolState(after.marketData!).poolZ).toBeGreaterThan(before); // toward the higher anchor
    const ev = chain.results.filter((x) => x.ok).flatMap((x) => decodeEvents(x.logs ?? [], ctx.ids)).filter((e) => e.name === 'Reanchored');
    expect(ev.length).toBeGreaterThanOrEqual(1);
    summary.reanchor = { zBefore: before, zAfter: engine.poolState(after.marketData!).poolZ };
  });

  it('a user buys; the archivist proves the touch; the factory final-locks; the archivist settles; the factory collects', async () => {
    const down = (await rungs()).find((x) => x.rung.direction === 0)!;
    const rk: RungKeys = await rungKeys(ctx.ids, { asset: 1, direction: 0, barrierE8: down.rung.barrierE8, endTs: down.rung.endTs, marketId: down.rung.marketId });
    // the buyer prices with the SDK against the pool the factory keeps anchored
    const buyer = await generateKeyPairSigner();
    await vm.call('fund', { address: buyer.address, lamports: 10_000_000_000 });
    await vm.call('give_usdc', { owner: buyer.address, amount: 1_000n * USD });
    const t = await chain.now();
    const pu = await print('buy', price, t - 1n);
    const acc = await chain.getAccounts([ctx.keys.config, ctx.tables, ctx.vol[ASSET.BTC], rk.rung, ctx.keys.vault, rk.inventory, rk.escrow, rk.market, rk.yesMint, rk.noMint, rk.pmVault]);
    const s = decodeRungState(acc as never);
    const q = ticketQuote({ engine, market: s.marketData, guards: s.guards, rung: { ...rk, createdAt: s.rung.createdAt }, tables: s.tables.params, policy: s.config.params.policy, vol: s.vol, print: { price, exponent: -8, publishTime: t - 1n, conf: (price * 5n) / 10_000n /* the bridge's default 5 bps */ }, cover: 50n * USD, now: t });
    expect(q.sellable, JSON.stringify({ w: q.saleWindow, v: q.volFresh, p: q.printFresh, s: q.inSalesBand, b: q.inPoolBand })).toBe(true);
    const claim = await claimPda(ctx.ids, rk.rung, buyer.address, 1n);
    const alt = frt.alts.containing([rk.rung, rk.escrow])!;
    const w = await signAndEncode(await buyClaimTx({ ctx, buyer, rk, claim, args: { cover: 50n * USD, nonce: 1n, amountIn: q.quote.amountIn, maxPremium: q.maxPremium }, print: { priceUpdate: pu }, rungAlt: { [alt.address]: alt.addresses }, lifetime: await chain.latestBlockhash() }));
    const br = await chain.send(w);
    expect(br.ok, br.logs?.slice(-10).join('\n')).toBe(true);

    // a wick through the barrier 2 minutes later: the archivist pays the armed claim
    await chain.setTime(t + 121n);
    await print('wick', down.rung.barrierE8 - 100_000_000n, t + 120n);
    const ar = await archivist.tick();
    expect(ar.proofs.map((p) => p.paid)).toEqual([1]);
    expect(claimsGen.getClaimDecoder().decode(await data(claim)).status).toBe(1);

    // T − 5 min: the factory final-locks both rungs
    const policy = rungsGen.getConfigDecoder().decode(await data(ctx.keys.config)).params.policy;
    await chain.setTime(P_BTC - policy.finalLockS + 1n);
    const fl = await factory.tick();
    expect(fl.lifecycle.filter((x) => x.startsWith('final_lock') && x.endsWith('confirmed'))).toHaveLength(2);
    for (const x of await rungs()) expect(x.inventory!.status).toBe(2);

    // the fixing: the archivist records T + {0..60} s, then settles both rungs 10 minutes later
    for (const off of policy.checkpointOffsetsS) {
      await chain.setTime(P_BTC + off + 2n);
      await print(`ck/${off}`, price, P_BTC + off);
      await archivist.tick();
    }
    await chain.setTime(P_BTC + 62n + policy.challengeWindowS);
    await archivist.tick();
    const settled = await rungs();
    expect(settled.map((x) => x.rung.status)).toEqual([2, 2]);
    // YES wins iff the median (all five at `price`) is at or through the barrier
    for (const x of settled) expect(x.rung.outcome).toBe((x.rung.direction === 0 ? price <= x.rung.barrierE8 : price >= x.rung.barrierE8) ? 1 : 2);

    // the factory collects the vault's tokens into the reserve (claim_winnings after resolution)
    const reserveBefore = getTokenDecoder().decode(await data(ctx.keys.reserve)).amount;
    const col = await factory.tick();
    expect(col.lifecycle.filter((x) => x.startsWith('collect') && x.endsWith('confirmed')).length).toBeGreaterThanOrEqual(1);
    const reserveAfter = getTokenDecoder().decode(await data(ctx.keys.reserve)).amount;
    expect(reserveAfter).toBeGreaterThan(reserveBefore);
    const v = vaultGen.getVaultDecoder().decode(await data(ctx.keys.vault));
    expect(v.totalCollected).toBeGreaterThan(0n);
    summary.collected = reserveAfter - reserveBefore;
    // what each keeper transaction cost (bytes, CU) on SBF
    summary.txs = [...frt.sender.outcomes, ...art.sender.outcomes]
      .filter((o) => o.status === 'confirmed')
      .map((o) => `${o.label.replace(/ [1-9A-HJ-NP-Za-km-z]{32,44}/g, '').slice(0, 70)}: ${o.size} B, ${o.result?.cu} CU`);
  });
});
