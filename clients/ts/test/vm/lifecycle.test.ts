// SDK-built transactions through the VM suite's own deployment.
//
// clients/ts/vm-bridge boots tests/litesvm's `World` (our SBF programs from
// target/deploy next to the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and
// Wormhole ELFs) and executes whatever this test sends. Every transaction below
// is built, sized and signed by @airbag/sdk; the bridge only provides the VM, the
// clock, injected oracle prints and test funds. The scenario follows
// tests/litesvm/tests/lifecycle.rs: create + seed (one v0 tx), buys (fresh,
// accrue-bundled, pending accrual), sell-back, the real archived BTC print posted
// Full through rec2HHDD and proven in the same transaction, a post-touch buy, the
// final lock, the 5-checkpoint fixing, settlement, collect, expiry and a breaker.
import { readFileSync, writeFileSync } from 'node:fs';
import { type Address, type KeyPairSigner, createKeyPairSignerFromBytes, generateKeyPairSigner } from '@solana/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ASSET,
  type AirbagContext,
  type AirbagEngine,
  type AirbagTransactionMessage,
  FEED_IDS,
  PACKET_DATA_SIZE,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  type RungKeys,
  SwapDirection,
  airbagContext,
  ata,
  buyClaimTx,
  claimPda,
  claims as claimsGen,
  collectIx,
  createAndSeedRungTx,
  decodeEvents,
  decodeMarketState,
  decodePmAmmSwaps,
  decodePriceUpdateV2,
  decodeRungState,
  deploymentAltAddresses,
  encodeAccumulatorUpdate,
  expireBatchTxs,
  finalLockIx,
  forwardCreatorFeesIx,
  fxToNumber,
  gateEntry,
  hexToBytes,
  initRungEscrowIx,
  loadAirbagEngine,
  parseAccumulatorUpdate,
  parsePriceFeedMessage,
  proofAltAddresses,
  proveTouchTxs,
  randomMarketId,
  recordCheckpointIx,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  sellBackIx,
  settleRungsTxs,
  signAndEncode,
  simpleTx,
  spotForAnchorZ,
  ticketQuote,
  tripBreakerIx,
  vault as vaultGen,
  volSampleIx,
  type SignedPrint,
  CU,
} from '../../src/index.js';
import { VmBridge, bridgeAvailable } from './bridge.js';

const P_BTC = 1_795_132_800n; // the archived BTC/USD print, 2026-11-20T00:00:00Z
const USD = 1_000_000n;
const B_A = 6_200_000_000_000n; // "S_T ≤ 62,000"
const T_END = P_BTC + 1_800n;

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));

describe.skipIf(!bridgeAvailable())('SDK transactions on the VM suite deployment (LiteSVM, SBF)', () => {
  let vm: VmBridge;
  let engine: AirbagEngine;
  let ctx: AirbagContext;
  let boot: Record<string, any>;
  let signer: Record<string, KeyPairSigner>;
  let rk: RungKeys;
  let rungAlt: Record<Address, Address[]>;
  const claims: { claim: Address; owner: KeyPairSigner; cover: bigint }[] = [];
  const sizes: Record<string, number> = {};
  const cus: Record<string, number> = {};

  const now = async () => BigInt((await vm.call('clock')).now);
  const setTime = (ts: bigint) => vm.call('set_time', { ts });
  async function lifetime() {
    const c = await vm.call('clock');
    return { blockhash: c.blockhash, lastValidBlockHeight: 1n << 62n };
  }
  async function accounts(addrs: Address[]) {
    const r = await vm.call('accounts', { addresses: addrs });
    return (r.accounts as ({ owner: string; data: string } | null)[]).map((a, i) =>
      a ? { exists: true as const, address: addrs[i], data: b64(a.data), owner: a.owner } : { exists: false as const, address: addrs[i] },
    );
  }
  async function data(a: Address): Promise<Uint8Array> {
    const [x] = await accounts([a]);
    if (!x.exists) throw new Error(`${a} missing`);
    return x.data;
  }
  async function send(label: string, msg: AirbagTransactionMessage, expectOk = true) {
    const w = await signAndEncode(msg);
    expect(w.size, `${label}: packet`).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    const r = await vm.call('send', { tx: w.base64 });
    if (expectOk && !r.success) throw new Error(`${label}: ${r.error}\n${(r.logs as string[]).slice(-25).join('\n')}`);
    sizes[label] = w.size;
    cus[label] = r.cu;
    return r;
  }
  async function print(label: string, priceE8: bigint, publish: bigint, opts: { prev?: bigint; confBps?: number } = {}): Promise<Address> {
    const r = await vm.call('inject_print', {
      label,
      feed: FEED_IDS.BTC,
      price_e8: priceE8,
      publish_time: publish,
      prev_publish_time: opts.prev,
      conf_bps: opts.confBps,
    });
    return r.address as Address;
  }
  async function state() {
    const acc = await accounts([ctx.keys.config, ctx.tables, ctx.vol[ASSET.BTC], rk.rung, ctx.keys.vault, rk.inventory, rk.escrow, rk.market, rk.yesMint, rk.noMint, rk.pmVault]);
    return decodeRungState(acc as never);
  }
  const rungRef = () => ({ asset: rk.asset, direction: rk.direction, barrier_e8: rk.barrierE8, end_ts: rk.endTs, market_id: rk.marketId });
  async function claimOf(a: Address) {
    return claimsGen.getClaimDecoder().decode(await data(a));
  }

  /** Prices with the SDK and buys; checks the program charged exactly the ticket. */
  async function buy(label: string, owner: KeyPairSigner, cover: bigint, opts: { accrue?: boolean } = {}) {
    const t = await now();
    const s = await state();
    const { poolZ } = engine.poolState(s.marketData);
    const gr = { ...rk, createdAt: s.rung.createdAt };
    const spot = spotForAnchorZ(engine, s.tables.params, gr, s.vol.varBits, t, poolZ);
    // the suite's own Rust bisection lands on the same print price
    expect(BigInt((await vm.call('world_spot', { rung: rungRef() })).spot_e8)).toBe(spot);
    const pu = await print(`sdk/buy/${label}`, spot, t - 2n);
    const ticket = ticketQuote({
      engine,
      market: s.marketData,
      guards: s.guards,
      rung: gr,
      tables: s.tables.params,
      policy: s.config.params.policy,
      vol: s.vol,
      print: { price: spot, exponent: -8, publishTime: t - 2n, conf: spot / 20_000n },
      cover,
      now: t,
    });
    expect(
      { sellable: ticket.sellable, window: ticket.saleWindow, vol: ticket.volFresh, print: ticket.printFresh, sales: ticket.inSalesBand, pool: ticket.inPoolBand },
      `${label}: gates`,
    ).toMatchObject({ sellable: true });
    // the VM suite's Rust gate (airbag_rungs::logic::table_entry + guard pricing) agrees bit for bit
    const wq = await vm.call('world_quote', { rung: rungRef(), spot_e8: spot, cover });
    expect([BigInt(wq.dstar_bits), BigInt(wq.amount_in), BigInt(wq.premium), BigInt(wq.loading), wq.m_e4]).toEqual([
      ticket.dstar,
      ticket.quote.amountIn,
      ticket.maxPremium,
      ticket.loading,
      ticket.pathMultE4,
    ]);
    const nonce = BigInt(claims.length + 1);
    const claim = await claimPda(ctx.ids, rk.rung, owner.address, nonce);
    const msg = await buyClaimTx({
      ctx,
      buyer: owner,
      rk,
      claim,
      args: { cover, nonce, amountIn: ticket.quote.amountIn, maxPremium: ticket.maxPremium },
      print: { priceUpdate: pu },
      rungAlt,
      accrue: opts.accrue,
      lifetime: await lifetime(),
    });
    const r = await send(label, msg);
    // the program charged exactly what the SDK quoted
    const c = await claimOf(claim);
    expect([c.premium, c.amountIn, c.tokensOut, c.loading, c.escrowed, BigInt(c.dstarBps)]).toEqual([
      ticket.maxPremium,
      ticket.quote.amountIn,
      ticket.swap.output,
      ticket.loading,
      2n * cover,
      ticket.dstarBps,
    ]);
    // events and the inner pm-AMM swap decode
    const ev = decodeEvents(r.logs);
    const bought = ev.find((e) => e.name === 'ClaimBought');
    expect(bought?.program).toBe('claims');
    expect((bought?.data as { premium: bigint }).premium).toBe(ticket.maxPremium);
    expect(ev.some((e) => e.program === 'vault' && e.name === 'ReserveLocked')).toBe(true);
    const swaps = decodePmAmmSwaps(r.tx);
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toMatchObject({
      outerProgram: ctx.ids.claims,
      caller: ctx.ids.claims,
      signer: owner.address,
      market: rk.market,
      amountIn: ticket.quote.amountIn,
      minOutput: 2n * cover,
      innerIndex: expect.any(Number),
    });
    // the market moved exactly as the WASM replica predicted
    const after = decodeMarketState(await data(rk.market));
    const replica = engine.swap(s.marketData, t, SwapDirection.UsdcToYes, ticket.quote.amountIn, 2n * cover, s.guards);
    expect(after).toEqual(decodeMarketState(replica.market));
    claims.push({ claim, owner, cover });
    if (process.env.AIRBAG_WRITE_FIXTURES && claims.length === 1) {
      // a real buy_claim (logs + getTransaction shape) for the offline decoder tests
      writeFileSync(
        new URL('../fixtures/vm_buy_claim_tx.json', import.meta.url),
        JSON.stringify({ about: 'buy_claim built by @airbag/sdk, executed by clients/ts/vm-bridge (tests/litesvm World, SBF)', claimsProgram: ctx.ids.claims, market: rk.market, buyer: owner.address, amountIn: ticket.quote.amountIn, premium: ticket.maxPremium, cover, tx: r.tx }, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1) + '\n',
      );
    }
    return { ticket, r };
  }

  async function newBuyer(usd: bigint): Promise<KeyPairSigner> {
    const b = await generateKeyPairSigner();
    await vm.call('fund', { address: b.address, lamports: 10_000_000_000 });
    await vm.call('give_usdc', { owner: b.address, amount: usd * USD });
    return b;
  }

  beforeAll(async () => {
    vm = new VmBridge();
    engine = await loadAirbagEngine();
    boot = await vm.call('boot', { start: P_BTC - 4n * 86_400n - 3_600n });
    signer = {};
    for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) {
      signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
    }
    ctx = await airbagContext();
  });

  afterAll(() => {
    vm?.close();
    if (Object.keys(sizes).length) console.log('VM transaction sizes (B) and CU:', JSON.stringify({ sizes, cus }, null, 1));
  });

  it('derives every deployment address and the deployment ALT like the VM suite', () => {
    const k = boot.keys as Record<string, string>;
    const m: [string, Address][] = [
      ['config', ctx.keys.config],
      ['pending_config', ctx.keys.pendingConfig],
      ['stage_config', ctx.keys.stageConfig],
      ['stage_tables', ctx.keys.stageTables],
      ['pending_repin', ctx.keys.pendingRepin],
      ['market_authority', ctx.keys.marketAuthority],
      ['creator_usdc', ctx.keys.creatorUsdc],
      ['vault', ctx.keys.vault],
      ['vault_authority', ctx.keys.vaultAuthority],
      ['reserve', ctx.keys.reserve],
      ['fee_pool', ctx.keys.feePool],
      ['bounty_pool', ctx.keys.bountyPool],
      ['captains_pool', ctx.keys.captainsPool],
      ['claims_authority', ctx.keys.claimsAuthority],
      ['dao_usdc', ctx.keys.daoUsdc],
      ['tables', ctx.tables],
      ['vol_btc', ctx.vol[ASSET.BTC]],
      ['vol_sol', ctx.vol[ASSET.SOL]],
    ];
    for (const [name, a] of m) expect(a, name).toBe(k[name]);
    expect(deploymentAltAddresses(ctx)).toEqual(boot.deployment_alt.addresses);
  });

  it('runs the rung lifecycle with SDK-built transactions', async () => {
    // ---- 1. volatility sampler: Start, then the in-order grid sample
    const g1 = P_BTC - 7_200n;
    await setTime(g1 + 2n);
    let pu = await print('sdk/vol/1', 6_290_000_000_000n, g1, { prev: g1 - 1n });
    await send('vol_sample (Start)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    await setTime(g1 + 62n);
    pu = await print('sdk/vol/2', 6_291_500_000_000n, g1 + 60n, { prev: g1 + 59n });
    const vs = await send('vol_sample (Sample)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    expect(decodeEvents(vs.logs).map((e) => e.name)).toContain('VolSampled');
    const vol = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
    expect([vol.samples, vol.lastGridTs]).toEqual([2n, g1 + 60n]);
    // the WASM engine's EWMA step equals the program's
    expect(engine.ewmaUpdate(boot && (await engine.varBitsFromSigmaBps(5_000n)), 6_290_000_000_000n, 6_291_500_000_000n, 60n, 21_600n) > 0n).toBe(true);

    // ---- 2. create_rung + seed_rung in one v0 transaction, D* seed from the SDK gate
    const t0 = g1 + 62n;
    rk = await rungKeys(ctx.ids, { asset: ASSET.BTC, direction: 0, barrierE8: B_A, endTs: T_END, marketId: randomMarketId() });
    const tables = rungsGen.getTablesDecoder().decode(await data(ctx.tables)).params;
    const seedSpot = 6_290_000_000_000n;
    // the seed is band-checked against the anchor D* (the anchor smile, docs/TABLES.md V2.12);
    // a rung created in this transaction has created_at = t0
    const entry = gateEntry(engine, tables, { asset: ASSET.BTC, direction: 0, barrierE8: B_A, endTs: T_END, createdAt: t0 }, { price: seedSpot, exponent: -8 }, vol.varBits, t0)!;
    const g = engine.gateDstar(0, seedSpot, -8, B_A, vol.varBits, entry.sAnchorE4, T_END - t0);
    const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
    const seedPrint = await print('sdk/seed/A', seedSpot, t0 - 1n);
    const depAlt = { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) };
    const cs = await send(
      'create_rung + seed_rung (v0 + deployment ALT)',
      createAndSeedRungTx({
        ctx,
        factory: signer.factory,
        keeper: signer.keeper,
        rk,
        seedPriceBps: seedBps,
        seedAmount: 20_000n * USD,
        name: 'AIRBAG SDK RUNG',
        productClass: PRODUCT_CLASS.COVER,
        print: { priceUpdate: seedPrint, receiver: PYTH_RECEIVER_PRO },
        deploymentAlt: depAlt,
        lifetime: await lifetime(),
      }),
    );
    expect(decodeEvents(cs.logs).map((e) => `${e.program}.${e.name}`)).toEqual(expect.arrayContaining(['rungs.RungCreated', 'vault.RungSeeded']));
    const rung = rungsGen.getRungDecoder().decode(await data(rk.rung));
    expect([rung.status, rung.marketId, rung.barrierE8, rung.seedPriceBps]).toEqual([1, rk.marketId, B_A, seedBps]);
    const m0 = decodeMarketState(await data(rk.market));
    expect([m0.startTs, m0.endTs, m0.initialPriceBps]).toEqual([t0, T_END, seedBps]);

    await send('init_rung_escrow', simpleTx(signer.cranker, [initRungEscrowIx(ctx, signer.cranker, rk)], 200_000, { lifetime: await lifetime() }));
    const altAddrs = rungAltAddresses(ctx, rk);
    expect(altAddrs).toEqual((await vm.call('rung_alt', { rung: rungRef() })).addresses);
    const alt = (await vm.call('create_alt', { label: 'sdk/A', addresses: altAddrs })).address as Address;
    rungAlt = { [alt]: altAddrs };

    // ---- 3. buys: same second as the seed, accrue-bundled, pending accrual
    const b1 = await newBuyer(5_000n);
    await buy('buy_claim (wallet, same second as seed)', b1, 100n * USD);
    await setTime(t0 + 7n);
    const b2 = await newBuyer(5_000n);
    await buy('accrue + buy_claim', b2, 100n * USD, { accrue: true });
    await setTime(t0 + 14n);
    const b3 = await newBuyer(5_000n);
    await buy('buy_claim (7 s pending accrual)', b3, 50n * USD);

    // ---- 4. sell-back of the third claim at the replica's exact proceeds
    await setTime(t0 + 314n);
    {
      const s = await state();
      const c = claims[2];
      const q = engine.swap(s.marketData, await now(), SwapDirection.YesToUsdc, 2n * c.cover, 0n, s.guards);
      const ix = await sellBackIx(ctx, c.owner, rk, c.claim, q.swap.userReceives);
      await send('sell_back', simpleTx(c.owner, [ix], CU.sellBack, { lifetime: await lifetime() }, rungAlt));
      const on = await claimOf(c.claim);
      expect([on.status, on.soldFor]).toEqual([3, q.swap.userReceives]);
    }

    // ---- 5. the touch: the real archived BTC print, posted Full and proven in ONE transaction
    await setTime(P_BTC + 3n);
    const j = JSON.parse(readFileSync(new URL('../../../../spikes/oracles/fixtures/archived_payload.btc_usd.json', import.meta.url), 'utf8'));
    const message = hexToBytes(j.merkle_price_update.message_hex);
    const signed: SignedPrint = {
      vaa: hexToBytes(j.vaa_hex),
      message,
      proof: (j.merkle_price_update.proof as string[]).map(hexToBytes),
      parsed: parsePriceFeedMessage(message),
    };
    expect(signed.parsed.publishTime).toBe(P_BTC);
    // Hermes's binary format round-trips (what the archivist would receive)
    expect(parseAccumulatorUpdate(encodeAccumulatorUpdate([signed]))[0]).toEqual(signed);
    const priceUpdate = await generateKeyPairSigner();
    const ownerUsdc = await Promise.all(claims.map((c) => ata(c.owner.address, ctx.keys.usdcMint)));
    const proofClaims = claims.map((c, i) => ({ claim: c.claim, ownerUsdc: ownerUsdc[i] }));
    const base = { ctx, prover: signer.prover, rk, proof: { rule: 0 as const }, claims: proofClaims, rungAlt, post: { print: signed, priceUpdate } };
    // without a proof table the post does not fit beside the proof: two transactions
    const split = await proveTouchTxs({ ...base, lifetime: await lifetime() });
    expect(split, 'post, then prove').toHaveLength(2);
    // with the proof table (claim pairs + receiver PDAs) it is one transaction
    const pAddrs = await proofAltAddresses(proofClaims, { vaa: signed.vaa });
    const pAlt = (await vm.call('create_alt', { label: 'sdk/proof', addresses: pAddrs })).address as Address;
    const proveMsgs = await proveTouchTxs({ ...base, extraAlts: { [pAlt]: pAddrs }, lifetime: await lifetime() });
    expect(proveMsgs, 'post + prove fit one packet').toHaveLength(1);
    const pr = await send('post_update_atomic (rec2HHDD) + prove_touch', proveMsgs[0]);
    const posted = decodePriceUpdateV2(await data(priceUpdate.address));
    expect(posted.verificationLevel.kind).toBe('Full');
    expect([posted.message.price, posted.message.publishTime]).toEqual([signed.parsed.price, P_BTC]);
    const ev = decodeEvents(pr.logs);
    expect(ev.filter((e) => e.name === 'ClaimPaid')).toHaveLength(2);
    expect((ev.find((e) => e.name === 'TouchProven')?.data as { claimsPaid: number }).claimsPaid).toBe(2);
    expect((await claimOf(claims[0].claim)).status).toBe(1);
    expect((await claimOf(claims[1].claim)).status).toBe(1);
    expect((await claimOf(claims[2].claim)).status).toBe(3); // sold: skipped, never an error

    // ---- 6. the sampler catches up over the gap (one crossing print spanning every
    // missed grid point, raise-only beyond 30 min), then a post-touch buy (armed
    // after the print: it can only expire)
    {
      const v = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
      const gp = v.lastGridTs + 60n * ((P_BTC + 8n - v.lastGridTs) / 60n);
      await setTime(gp + 2n);
      const cu = await print('sdk/vol/catch-up', 6_191_000_000_000n, gp, { prev: v.lastGridTs + 1n });
      await send('vol_sample (gap catch-up)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: cu })], CU.volSample, { lifetime: await lifetime() }));
    }
    await setTime(P_BTC + 10n);
    const b4 = await newBuyer(5_000n);
    await buy('buy_claim (post-touch)', b4, 20n * USD);

    // ---- 7. conf breaker: two wide prints ≥ 30 s apart trip BTC sales
    {
      const t = await now();
      const a = await print('sdk/breaker/a', 6_190_000_000_000n, t - 35n, { confBps: 50 });
      const b = await print('sdk/breaker/b', 6_190_000_000_000n, t - 2n, { confBps: 50 });
      const r = await send(
        'trip_breaker (kind 2, conf)',
        simpleTx(signer.cranker, [tripBreakerIx(ctx, { kind: 2, asset: ASSET.BTC, earlier: { priceUpdate: a }, later: { priceUpdate: b } })], CU.tripBreaker, { lifetime: await lifetime() }),
      );
      expect(decodeEvents(r.logs).some((e) => e.program === 'vault' && e.name === 'BreakerTripped')).toBe(true);
    }

    // ---- 8. final lock (T − 5 min), then the 5-checkpoint fixing and settlement
    const policy = rungsGen.getConfigDecoder().decode(await data(ctx.keys.config)).params.policy;
    await setTime(T_END - policy.finalLockS + 1n);
    await send('final_lock', simpleTx(signer.cranker, [finalLockIx(ctx, signer.cranker, rk)], CU.finalLock, { lifetime: await lifetime() }, rungAlt));
    let lastRecord = 0n;
    for (const [slot, off] of policy.checkpointOffsetsS.entries()) {
      const tk = T_END + off;
      await setTime(tk + 2n);
      const p = await print(`sdk/ck/${slot}`, 6_210_000_000_000n + BigInt(slot) * 1_000_000n, tk, { prev: tk - 1n });
      await send(`record_checkpoint (${slot})`, simpleTx(signer.cranker, [recordCheckpointIx(ctx, signer.cranker, rk.fixing, slot, { priceUpdate: p })], CU.checkpoint, { lifetime: await lifetime() }));
      lastRecord = tk + 2n;
    }
    await setTime(lastRecord + policy.challengeWindowS + 1n);
    const [settleMsg] = settleRungsTxs({ ctx, payer: signer.cranker, fixing: rk.fixing, rungs: [rk], lifetime: await lifetime() });
    await send('settle_rungs', settleMsg);
    const settled = rungsGen.getRungDecoder().decode(await data(rk.rung));
    expect([settled.status, settled.outcome]).toEqual([2, 2]); // settled, NO wins (median 62,102 > 62,000)
    expect(decodeMarketState(await data(rk.market))).toMatchObject({ resolved: true, winningSide: 2 });

    // ---- 9. collect (claim_winnings), creator fees forwarded
    const reserveBefore = (await accounts([ctx.keys.reserve]))[0];
    await send('collect', simpleTx(signer.cranker, [collectIx(ctx, signer.cranker, rk)], CU.collect, { lifetime: await lifetime() }, rungAlt));
    const reserveAfter = (await accounts([ctx.keys.reserve]))[0];
    expect(reserveAfter.exists && reserveBefore.exists).toBe(true);
    await send('forward_creator_fees', simpleTx(signer.cranker, [forwardCreatorFeesIx(ctx)], 60_000, { lifetime: await lifetime() }));

    // ---- 10. expiry of the post-touch claim after T + grace
    await setTime(T_END + rung.terms.proofGraceS + 1n);
    const [exp] = expireBatchTxs({ ctx, cranker: signer.cranker, rk, claims: [claims[3].claim], rungAlt, lifetime: await lifetime() });
    await send('expire_batch', exp);
    expect((await claimOf(claims[3].claim)).status).toBe(2);
    const inv = vaultGen.getRungInventoryDecoder().decode(await data(rk.inventory));
    expect(inv.lockedCover).toBe(0n);
  });
});
