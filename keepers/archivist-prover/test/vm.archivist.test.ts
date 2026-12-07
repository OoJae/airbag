// The archivist-prover against the VM suite's deployment (LiteSVM: our SBF
// programs + mainnet-dumped pm-AMM, SPL, Metaplex, Pyth receiver and Wormhole
// ELFs) through clients/ts/vm-bridge. The test harness plays the users and the
// rung factory with @airbag/sdk; the keeper does its own job unaided: it finds the
// open claims from chain state, posts the REAL archived BTC payload Full through
// rec2HHDD and proves (the claims get paid), records the five checkpoints by
// citing on-chain prints, settles the rung, and expires the claim nobody could prove.
import { readFileSync } from 'node:fs';
import { type Address, type KeyPairSigner, createKeyPairSignerFromBytes, generateKeyPairSigner } from '@solana/kit';
import {
  ASSET,
  type AirbagContext,
  type AirbagEngine,
  type AirbagTransactionMessage,
  CU,
  FEED_IDS,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  type RungKeys,
  type SignedPrint,
  airbagContext,
  buyClaimTx,
  claimPda,
  claims as claimsGen,
  createAndSeedRungTx,
  decodeEvents,
  decodePriceUpdateV2,
  decodeRungState,
  deploymentAltAddresses,
  finalLockIx,
  fxToNumber,
  gateEntry,
  hexToBytes,
  initRungEscrowIx,
  loadAirbagEngine,
  parsePriceFeedMessage,
  randomMarketId,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  signAndEncode,
  simpleTx,
  spotForAnchorZ,
  ticketQuote,
  volSampleIx,
} from '@airbag/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Archivist, ARCHIVIST_MIGRATIONS } from '../src/archivist/service.js';
import type { Runtime } from '../src/kit/runtime.js';
import { testRuntime } from './support/runtime.js';
import { VmBridge, VmChain, bridgeAvailable } from './support/vmChain.js';

const P_BTC = 1_795_132_800n; // the archived BTC/USD print, 61,916.38 at 2026-11-20T00:00:00Z
const USD = 1_000_000n;
const B_A = 6_200_000_000_000n; // "S_T ≤ 62,000"
const T_END = P_BTC + 1_800n;

describe.skipIf(!bridgeAvailable())('archivist-prover on the VM deployment (LiteSVM, SBF, real Pyth receiver)', () => {
  let vm: VmBridge;
  let chain: VmChain;
  let engine: AirbagEngine;
  let ctx: AirbagContext;
  let signer: Record<string, KeyPairSigner>;
  let rk: RungKeys;
  let rungAlt: Record<Address, Address[]>;
  let rt: Runtime;
  let keeper: Archivist;
  const claims: { claim: Address; owner: KeyPairSigner }[] = [];

  async function send(label: string, msg: AirbagTransactionMessage) {
    const w = await signAndEncode(msg);
    const r = await chain.send(w);
    if (!r.ok) throw new Error(`${label}: ${r.err}\n${(r.logs ?? []).slice(-20).join('\n')}`);
    return r;
  }
  const lifetime = () => chain.latestBlockhash();
  async function data(a: Address) {
    const [x] = await chain.getAccounts([a]);
    if (!x.exists) throw new Error(`${a} missing`);
    return x.data;
  }
  async function inject(label: string, priceE8: bigint, publish: bigint, prev = publish - 1n): Promise<Address> {
    const r = await vm.call('inject_print', { label, feed: FEED_IDS.BTC, price_e8: priceE8, publish_time: publish, prev_publish_time: prev });
    return r.address as Address;
  }
  async function buy(owner: KeyPairSigner, cover: bigint, accrue = false) {
    const t = await chain.now();
    const acc = await chain.getAccounts([ctx.keys.config, ctx.tables, ctx.vol[ASSET.BTC], rk.rung, ctx.keys.vault, rk.inventory, rk.escrow, rk.market, rk.yesMint, rk.noMint, rk.pmVault]);
    const s = decodeRungState(acc as never);
    const spot = spotForAnchorZ(engine, s.tables.params, { ...rk, createdAt: s.rung.createdAt }, s.vol.varBits, t, engine.poolState(s.marketData).poolZ);
    const pu = await inject(`keeper/buy/${claims.length}`, spot, t - 2n);
    const q = ticketQuote({ engine, market: s.marketData, guards: s.guards, rung: { ...rk, createdAt: s.rung.createdAt }, tables: s.tables.params, policy: s.config.params.policy, vol: s.vol, print: { price: spot, exponent: -8, publishTime: t - 2n, conf: (spot * 5n) / 10_000n /* the bridge's default 5 bps */ }, cover, now: t });
    expect(q.sellable).toBe(true);
    const nonce = BigInt(claims.length + 1);
    const claim = await claimPda(ctx.ids, rk.rung, owner.address, nonce);
    await send('buy', await buyClaimTx({ ctx, buyer: owner, rk, claim, args: { cover, nonce, amountIn: q.quote.amountIn, maxPremium: q.maxPremium }, print: { priceUpdate: pu }, rungAlt, accrue, lifetime: await lifetime() }));
    claims.push({ claim, owner });
    return claim;
  }
  async function newBuyer(): Promise<KeyPairSigner> {
    const b = await generateKeyPairSigner();
    await vm.call('fund', { address: b.address, lamports: 10_000_000_000 });
    await vm.call('give_usdc', { owner: b.address, amount: 5_000n * USD });
    return b;
  }
  const claimOf = async (a: Address) => claimsGen.getClaimDecoder().decode(await data(a));

  beforeAll(async () => {
    vm = new VmBridge();
    chain = new VmChain(vm);
    engine = await loadAirbagEngine();
    const boot = await vm.call('boot', { start: P_BTC - 4n * 86_400n - 3_600n });
    signer = {};
    for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
    chain.remember(Object.values(boot.keys as Record<string, string>));
    ctx = await airbagContext();

    // the users' world (harness): sampler, a rung created + seeded, its escrow and table, two buys
    const g1 = P_BTC - 7_200n;
    await chain.setTime(g1 + 2n);
    await send('vol start', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: await inject('vol/1', 6_290_000_000_000n, g1) })], CU.volSample, { lifetime: await lifetime() }));
    await chain.setTime(g1 + 62n);
    await send('vol sample', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: await inject('vol/2', 6_291_500_000_000n, g1 + 60n) })], CU.volSample, { lifetime: await lifetime() }));
    const t0 = g1 + 62n;
    rk = await rungKeys(ctx.ids, { asset: ASSET.BTC, direction: 0, barrierE8: B_A, endTs: T_END, marketId: randomMarketId() });
    const tables = rungsGen.getTablesDecoder().decode(await data(ctx.tables)).params;
    const vol = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
    const seedSpot = 6_290_000_000_000n;
    const entry = gateEntry(engine, tables, { asset: ASSET.BTC, direction: 0, barrierE8: B_A, endTs: T_END, createdAt: t0 }, { price: seedSpot, exponent: -8 }, vol.varBits, t0)!;
    // seed_rung band-checks the seed against the anchor D* (anchor smile, docs/TABLES.md V2.12)
    const g = engine.gateDstar(0, seedSpot, -8, B_A, vol.varBits, entry.sAnchorE4, T_END - t0);
    const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
    const depAlt = { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) };
    await send(
      'create + seed',
      createAndSeedRungTx({ ctx, factory: signer.factory, keeper: signer.keeper, rk, seedPriceBps: seedBps, seedAmount: 20_000n * USD, name: 'AIRBAG KEEPER TEST', productClass: PRODUCT_CLASS.COVER, print: { priceUpdate: await inject('seed', seedSpot, t0 - 1n), receiver: PYTH_RECEIVER_PRO }, deploymentAlt: depAlt, lifetime: await lifetime() }),
    );
    await send('init escrow', simpleTx(signer.cranker, [initRungEscrowIx(ctx, signer.cranker, rk)], 200_000, { lifetime: await lifetime() }));
    const altAddrs = rungAltAddresses(ctx, rk);
    rungAlt = { [await chain.createAltDirect('harness/rung', altAddrs)]: altAddrs };
    await buy(await newBuyer(), 100n * USD);
    await chain.setTime(t0 + 7n);
    await buy(await newBuyer(), 50n * USD, true);

    // the keeper: its own runtime on the same chain, the VM's prover key as payer
    rt = testRuntime(chain, signer.prover, ARCHIVIST_MIGRATIONS, { assets: ['BTC'] }, 'archivist-prover');
    keeper = new Archivist(rt, { tickMs: 1_000, bounty: false, prewarmTables: true });
  }, 600_000);

  afterAll(() => {
    // what each keeper transaction cost on SBF (bytes, CU)
    if (rt) console.log('archivist on the VM:\n' + rt.sender.outcomes.filter((o) => o.status === 'confirmed').map((o) => `  ${o.label.replace(/ [1-9A-HJ-NP-Za-km-z]{32,44}/g, '')}: ${o.size} B, ${o.result?.cu} CU`).join('\n'));
    rt?.close();
    vm?.close();
  });

  it('proves the touch with the real archived print: post Full through rec2HHDD + prove_touch, both claims paid', async () => {
    await chain.setTime(P_BTC + 3n);
    const j = JSON.parse(readFileSync(new URL('../../../spikes/oracles/fixtures/archived_payload.btc_usd.json', import.meta.url), 'utf8'));
    const message = hexToBytes(j.merkle_price_update.message_hex);
    const signed: SignedPrint = { vaa: hexToBytes(j.vaa_hex), message, proof: (j.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
    rt.intake.addSigned('BTC', signed, 'ledger', { signature: j.source_signature, slot: BigInt(j.source_slot) });

    const r = await keeper.tick();
    expect(r.openClaims).toBe(2);
    expect(r.proofs).toHaveLength(1);
    expect(r.proofs[0]).toMatchObject({ rule: 0, claims: 2, paid: 2 });
    for (const c of claims) expect((await claimOf(c.claim)).status).toBe(1);
    // the keeper's own price account now holds the print, verified Full by the real receiver
    const acct = await rt.postbox.account('touch-BTC-a');
    const posted = decodePriceUpdateV2(await data(acct.address));
    expect([posted.verificationLevel.kind, posted.message.publishTime]).toEqual(['Full', P_BTC]);
    const proof = chain.results.find((x) => x.ok && decodeEvents(x.logs ?? [], ctx.ids).some((e) => e.name === 'TouchProven'));
    expect(decodeEvents(proof!.logs ?? [], ctx.ids).filter((e) => e.name === 'ClaimPaid')).toHaveLength(2);
    expect(rt.reg.render()).toMatch(/airbag_claims_paid_total\{asset="BTC",rule="a"\} 2/);
    // a second pass finds nothing left to prove and sends nothing
    const n = chain.results.length;
    const again = await keeper.tick();
    expect(again.openClaims).toBe(0);
    expect(chain.results.length).toBe(n);
  });

  it('records the five checkpoints by citing on-chain prints, settles the rung, and expires the claim nobody could prove', async () => {
    // a post-touch claim (armed after the only touching print): it can only expire
    {
      const v = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
      const gp = v.lastGridTs + 60n * ((P_BTC + 8n - v.lastGridTs) / 60n);
      await chain.setTime(gp + 2n);
      await send('vol catch-up', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: await inject('vol/catch', 6_191_000_000_000n, gp, v.lastGridTs + 1n) })], CU.volSample, { lifetime: await lifetime() }));
      await chain.setTime(P_BTC + 10n);
    }
    const late = await buy(await newBuyer(), 20n * USD);
    const policy = rungsGen.getConfigDecoder().decode(await data(ctx.keys.config)).params.policy;
    await chain.setTime(T_END - policy.finalLockS + 1n);
    await send('final_lock', simpleTx(signer.cranker, [finalLockIx(ctx, signer.cranker, rk)], CU.finalLock, { lifetime: await lifetime() }, rungAlt));

    for (const [slot, off] of policy.checkpointOffsetsS.entries()) {
      const tk = T_END + off;
      await chain.setTime(tk + 2n);
      // a push-style on-chain print (already Full): the keeper cites it, no post
      const addr = await inject(`ck/${slot}`, 6_210_000_000_000n + BigInt(slot) * 1_000_000n, tk);
      const u = decodePriceUpdateV2(await data(addr));
      rt.intake.book.add({ ...u.message, asset: 'BTC', source: 'inject', onchain: { address: addr, receiver: PYTH_RECEIVER_PRO, postedSlot: u.postedSlot, citable: true } });
      await keeper.tick();
      const f = rungsGen.getFixingDecoder().decode(await data(rk.fixing));
      expect(f.checkpoints[slot]).toMatchObject({ status: 1, publishTime: tk, source: addr });
    }
    expect(rt.reg.render()).toMatch(/airbag_checkpoints_total\{action="record",asset="BTC"\} 5/);
    await chain.setTime(T_END + 60n + 2n + policy.challengeWindowS);
    await keeper.tick();
    const settled = rungsGen.getRungDecoder().decode(await data(rk.rung));
    expect([settled.status, settled.outcome]).toEqual([2, 2]); // NO wins: median 62,102 > 62,000

    const rung = rungsGen.getRungDecoder().decode(await data(rk.rung));
    await chain.setTime(T_END + rung.terms.proofGraceS + 1n);
    const r = await keeper.tick();
    expect(r.expired).toBe(1);
    expect((await claimOf(late)).status).toBe(2);
  });
});
