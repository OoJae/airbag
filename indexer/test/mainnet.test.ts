// Decoders and ingestion against real mainnet transactions recorded by the SDK
// (clients/ts/test/fixtures/mainnet, cited in spikes/phoenix/NOTES.md §3.1 and
// spikes/oracles/NOTES.md): the Flight-proxied BTC market order 5ggEfTnj… and the
// Pyth post_update_atomic t1LDvJFt… that carries the archived BTC print.
import { readFileSync } from 'node:fs';

import { FLIGHT_PROGRAM, PYTH_RECEIVER_CORE, encodeImmediateOrCancel, loadAirbagEngine } from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { createApp, flightOrders, loadConfig, pythPosts, txView } from '../src/index.js';
import * as Q from '../src/queries.js';
import type { RpcTransaction } from '../src/types.js';
import { FixtureChain, loadFixture, loadMainnetTx } from './fixtureChain.js';

const FLIGHT = 'flight_market_order_5ggEfTnj.json';
const PYTH = 'pyth_post_update_atomic_t1LDvJFt.json';
const BUILDER = 'ALsag6ZEbdv1i7jKjWfB1qVRVCVS9QqXT6phjCSLuw1Z'; // the builder in 5ggEfTnj (NOTES §3.2), standing in for ours
const f = loadFixture();

describe('Flight orders (mainnet tx 5ggEfTnj…)', () => {
  const tx = loadMainnetTx(FLIGHT);
  const v = txView(tx);

  it('resolves the v0 account keys and signers', () => {
    expect(v.keys).toHaveLength(tx.transaction.message.accountKeys.length + tx.meta!.loadedAddresses!.writable.length + tx.meta!.loadedAddresses!.readonly.length);
    expect(v.signers).toHaveLength(2);
    expect(v.feePayer).toBe('H9xURRqqPLc7QNaRZPC4onpKbUdpXexEPcxkCQxFsYr7'); // the builder's onboarding key sponsors gas (NOTES §3.1)
    expect(v.failed).toBe(false);
    expect(v.tokenDeltas).toEqual([]);
  });

  it('decodes the proxied place_market_order and re-encodes it byte for byte with the SDK', () => {
    const orders = flightOrders(v);
    expect(orders).toHaveLength(1);
    const o = orders[0];
    expect(o).toMatchObject({ builderAuthority: BUILDER, innerKind: 'place_market_order', feeBpsOverride: null });
    expect(v.signers).toContain(o.traderWallet);
    const ix = v.top.find((i) => i.program === FLIGHT_PROGRAM)!;
    const packet = ix.data.subarray(16);
    const again = encodeImmediateOrCancel({
      trader: o.traderWallet as never,
      traderAccount: o.traderAccount as never,
      orderbook: o.orderbook as never,
      splineCollection: ix.accounts.at(-1) as never,
      side: o.side!,
      priceInTicks: o.priceInTicks ?? undefined,
      numBaseLots: o.numBaseLots!,
      numQuoteLots: o.numQuoteLots ?? undefined,
      minBaseLotsToFill: o.minBaseLotsToFill,
      minQuoteLotsToFill: o.minQuoteLotsToFill,
      selfTradeBehavior: o.selfTradeBehavior,
      matchLimit: o.matchLimit ?? undefined,
      clientOrderId: o.clientOrderId,
      lastValidSlot: o.lastValidSlot ?? undefined,
      reduceOnly: o.reduceOnly,
      cancelExisting: o.cancelExisting,
    });
    expect(Buffer.from(again).equals(Buffer.from(packet))).toBe(true);
  });

  it('is indexed through the builder address as one of ours (no buy_claim in it)', async () => {
    const chain = new FixtureChain([tx]);
    const app = await createApp(loadConfig({}, { dbPath: ':memory:', builderAuthorities: [BUILDER], accountsIntervalMs: 0 }), { rpc: chain, engine: null, now: () => tx.blockTime! });
    const st = await app.indexer.cycle();
    expect(st.errors).toEqual([]);
    const fl = Q.flight(app.q, { ours: true });
    expect(fl.orders).toHaveLength(1);
    expect(fl.orders[0]).toMatchObject({ ours: 1, with_buy_claim: 0, failed: 0, builder_authority: BUILDER, inner_kind: 'place_market_order' });
    expect((fl.orders[0] as { phoenix_return_b64: string }).phoenix_return_b64).toMatch(/^[A-Za-z0-9+/=]+$/);
    // nothing of ours in it: no events, swaps or claims
    expect(Q.dashboard(app.q).claims.total).toBe(0);
    expect(JSON.parse(app.store.get<{ instructions: string }>('SELECT instructions FROM txs')!.instructions)).toEqual(['flight.proxy']);
    app.close();
  });
});

describe('Pyth posts (mainnet tx t1LDvJFt…, the archived BTC print)', () => {
  const tx = loadMainnetTx(PYTH);
  const archived = JSON.parse(readFileSync(new URL('../../spikes/oracles/fixtures/archived_payload.btc_usd.json', import.meta.url), 'utf8'));

  it('extracts the signed print: VAA, Merkle message and proof, price account', () => {
    const posts = pythPosts(txView(tx));
    expect(posts).toHaveLength(1);
    const p = posts[0];
    expect(p).toMatchObject({ kind: 'post_update_atomic', program: PYTH_RECEIVER_CORE, feedId: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43', publishTime: 1_795_132_800n, price: 6_191_638_091_926n, exponent: -8 });
    expect(Buffer.from(p.vaa!).toString('hex')).toBe(archived.vaa_hex);
    expect(Buffer.from(p.message).toString('hex')).toBe(archived.merkle_price_update.message_hex);
    expect(p.proof.map((x) => Buffer.from(x).toString('hex'))).toEqual(archived.merkle_price_update.proof);
    expect(p.priceAccount).toBe(txView(tx).top.find((i) => i.program === PYTH_RECEIVER_CORE)!.accounts[4]);
  });

  it('links a proof to a post made in an earlier, separate transaction (enrichment)', async () => {
    const post = loadMainnetTx(PYTH);
    const source = pythPosts(txView(post))[0].priceAccount!;
    // a later transaction (standing in for the prove_touch) that reads the price account
    const proveLike: RpcTransaction = JSON.parse(JSON.stringify(post));
    proveLike.transaction.signatures = ['5'.repeat(87)];
    proveLike.slot = post.slot + 10;
    proveLike.transaction.message.instructions = [];
    proveLike.meta!.innerInstructions = [];
    const chain = new FixtureChain([post, proveLike]);
    const app = await createApp(loadConfig({}, { dbPath: ':memory:', ids: f.ids as never, accountsIntervalMs: 0 }), { rpc: chain, engine: null, now: () => post.blockTime! });
    app.store.insert('proofs', { signature: proveLike.transaction.signatures[0], seq: 0, rung: 'r', prover: 'p', rule: 0, publish_time: 1_795_132_800, price_e18: '0', posted_slot: post.slot, source, claims_paid: 1, cover_paid: 1, single_rule_paid: 1, slot: proveLike.slot, block_time: post.blockTime });
    expect(await app.indexer.enrichProofs()).toBe(1);
    app.processor.processPending();
    const pr = app.store.get<{ origin: string; price_account: string; signature: string; vaa_hex: string }>('SELECT * FROM pyth_prints WHERE price_account = ?', source)!;
    expect(pr).toMatchObject({ origin: 'aux', price_account: source, signature: post.transaction.signatures[0] });
    // found: not looked up again
    expect(await app.indexer.enrichProofs()).toBe(0);
    app.close();
  });
});

describe('pm-AMM upgrade watch (mainnet tx 38tQQzzj…, the deploy Airbag pins)', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/mainnet_pm_amm_upgrade.json', import.meta.url), 'utf8')) as { signature: string; tx: RpcTransaction };

  it('records the loader Upgrade of GV1FMG… at slot 457,158,853', async () => {
    const chain = new FixtureChain([fx.tx]);
    const app = await createApp(loadConfig({}, { dbPath: ':memory:', accountsIntervalMs: 0 }), { rpc: chain, engine: null, now: () => fx.tx.blockTime! });
    const st = await app.indexer.cycle();
    expect(st.errors).toEqual([]);
    const up = Q.upgrades(app.q) as { program: string; label: string; kind: string; authority: string; slot: number }[];
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({ program: 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y', label: 'pm-AMM', kind: 'Upgrade', slot: 457_158_853 });
    expect(up[0].authority).toBe(txView(fx.tx).top[0].accounts[6]);
    expect(JSON.parse(app.store.get<{ instructions: string }>('SELECT instructions FROM txs')!.instructions)).toEqual(['loader.Upgrade']);
    expect(Q.dashboard(app.q).programUpgrades).toHaveLength(1);
    app.close();
  });
});

describe('engine-free operation', () => {
  it('runs without the WASM engine (pool prices omitted)', async () => {
    const chain = FixtureChain.fromFixture(f);
    const app = await createApp(loadConfig({}, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint, accountsIntervalMs: 0 }), { rpc: chain, engine: null, now: () => f.head.time });
    await app.indexer.cycle({ forceAccounts: true });
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM market_snapshots WHERE pool_price IS NULL')!.n).toBeGreaterThan(0);
    expect(Q.claims(app.q).total).toBe(5);
    app.close();
    // and with it, prices are present
    const app2 = await createApp(loadConfig({}, { dbPath: ':memory:', ids: f.ids as never, usdcMint: f.usdcMint }), { rpc: FixtureChain.fromFixture(f, f.transactions[8].tx.slot), engine: await loadAirbagEngine(), now: () => f.head.time });
    await app2.indexer.cycle({ forceAccounts: true });
    expect(app2.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM market_snapshots WHERE pool_price > 0')!.n).toBe(2);
    app2.close();
  });
});

describe('the polled addresses (AIRBAG_INDEXER_FOLLOW_PM_AMM, 2026-12-07)', () => {
  it('polls the pm-AMM by default and drops it when told to', async () => {
    const { pollAddresses } = await import('../src/config.js');
    const pm = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
    const on = loadConfig({}, { dbPath: ':memory:' });
    expect(on.followPmAmm).toBe(true);
    expect(pollAddresses(on)).toContain(pm);
    const off = loadConfig({ AIRBAG_INDEXER_FOLLOW_PM_AMM: '0' }, { dbPath: ':memory:' });
    expect(off.followPmAmm).toBe(false);
    expect(pollAddresses(off)).not.toContain(pm);
    expect(pollAddresses(off)).toHaveLength(3);
    expect(loadConfig({ AIRBAG_INDEXER_FOLLOW_PM_AMM: 'true' }, { dbPath: ':memory:' }).followPmAmm).toBe(true);
  });
});
