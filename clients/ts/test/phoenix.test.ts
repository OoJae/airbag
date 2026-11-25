// Phoenix, Flight, Ember and Hawkeye builders and decoders against real data:
// the instructions of mainnet transactions cited by spikes/phoenix/NOTES.md
// (5ggEfTnj… Flight market order, 593gbMQA… Flame deposit_funds with a
// DEPOSIT_PERMISSION), and Hawkeye return data from mainnet bytecode.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Address, AccountRole, createNoopSigner, getBase58Encoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import {
  FLIGHT_GLOBAL_STATE,
  FLIGHT_PROGRAM,
  PERMISSION,
  PHOENIX_DISC,
  PHOENIX_PROGRAM,
  PhoenixPerpApi,
  createPermissionIx,
  decodeTraderHeader,
  decodeViewLiquidationPrice,
  decodeViewMargin,
  depositFundsIx,
  emberDepositIx,
  encodeImmediateOrCancel,
  flightGlobalStatePda,
  flightProxyIx,
  grantDepositPermissionIxs,
  hawkeyeViewIx,
  hexToBytes,
  permissionPda,
  phoenixGlobalVaultPda,
  placeMarketOrderIx,
  setPermissionIx,
  traderPda,
} from '../src/index.js';

const fx = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const b58 = getBase58Encoder();
const disc = (n: string) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);

function txView(tx: any) {
  const keys: string[] = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const ix = (i: any) => ({ program: keys[i.programIdIndex], accounts: i.accounts.map((k: number) => keys[k]), data: new Uint8Array(b58.encode(i.data)) });
  return {
    top: tx.transaction.message.instructions.map(ix),
    inner: (tx.meta.innerInstructions as any[]).flatMap((g) => g.instructions.map(ix)),
  };
}

describe('Phoenix discriminators and PDAs', () => {
  it('re-hashes every discriminator cited in NOTES', () => {
    const names: [keyof typeof PHOENIX_DISC, string][] = [
      ['placeMarketOrder', 'place_market_order'],
      ['proxyInstruction', 'proxy_instruction'],
      ['proxyInstructionWithFeeOverride', 'proxy_instruction_with_fee_override'],
      ['depositFunds', 'deposit_funds'],
      ['emberDeposit', 'deposit'],
      ['createPermission', 'create_permission'],
      ['setPermission', 'set_permission'],
      ['viewMargin', 'view_margin'],
      ['viewMarginForAsset', 'view_margin_for_asset'],
      ['viewLiquidationPrice', 'view_liquidation_price'],
      ['viewFunding', 'view_funding'],
    ];
    for (const [k, n] of names) expect(Buffer.from(PHOENIX_DISC[k]).toString('hex'), n).toBe(disc(n).toString('hex'));
  });

  it('derives the mainnet Flight global state and the PhUSD global vault', async () => {
    expect(await flightGlobalStatePda()).toBe(FLIGHT_GLOBAL_STATE);
    expect(await phoenixGlobalVaultPda()).toBe('csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu');
  });
});

describe('Flight proxy market order = mainnet tx 5ggEfTnj…', () => {
  const tx = fx('./fixtures/mainnet/flight_market_order_5ggEfTnj.json');
  const v = txView(tx);
  const flight = v.top.find((i: any) => i.program === FLIGHT_PROGRAM);

  it('re-encodes the order packet and rebuilds the instruction byte for byte', async () => {
    expect(flight.accounts).toHaveLength(16);
    expect(Buffer.from(flight.data.subarray(0, 8)).toString('hex')).toBe('189a38686a082307');
    const inner = flight.data.subarray(8);
    expect(Buffer.from(inner.subarray(0, 8)).toString('hex')).toBe('5a76c0fcc0632791');
    // decode ImmediateOrCancel (variant 2) by the rise layout, then re-encode with the SDK
    const p = inner.subarray(8);
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    let o = 0;
    expect(p[o++]).toBe(2);
    const side = p[o++] === 0 ? 'bid' : 'ask';
    const opt = () => (p[o++] ? ((o += 8), dv.getBigUint64(o - 8, true)) : undefined);
    const u64 = () => ((o += 8), dv.getBigUint64(o - 8, true));
    const priceInTicks = opt();
    const numBaseLots = u64();
    const numQuoteLots = opt();
    const minBaseLotsToFill = u64();
    const minQuoteLotsToFill = u64();
    const stb = (['abort', 'cancelProvide', 'decrementTake'] as const)[p[o++]];
    const matchLimit = opt();
    const cid = dv.getBigUint64(o, true) | (dv.getBigUint64(o + 8, true) << 64n);
    o += 16;
    const lastValidSlot = opt();
    const reduceOnly = p[o++] === 128;
    const cancelExisting = p[o++] === 1;
    expect(o).toBe(p.length);
    const [globalState, phoenix, builderAuthority, builderTrader, , traderWallet, ...innerAccounts] = flight.accounts as Address[];
    expect([globalState, phoenix]).toEqual([FLIGHT_GLOBAL_STATE, PHOENIX_PROGRAM]);
    const [, , globalConfig, trader, traderAccount, perpAssetMap, gti, atb, orderbook, spline] = innerAccounts;
    const order = {
      trader: createNoopSigner(trader),
      traderAccount,
      orderbook,
      splineCollection: spline,
      side,
      numBaseLots,
      priceInTicks,
      numQuoteLots,
      minBaseLotsToFill,
      minQuoteLotsToFill,
      selfTradeBehavior: stb,
      matchLimit,
      clientOrderId: cid,
      lastValidSlot,
      reduceOnly,
      cancelExisting,
    } as const;
    expect(encodeImmediateOrCancel(order)).toEqual(new Uint8Array(p));
    const ex = { globalConfig, perpAssetMap, globalTraderIndex: [gti], activeTraderBuffer: [atb] };
    const rebuilt = await flightProxyIx(placeMarketOrderIx(order, ex), { authority: builderAuthority, traderAccount: builderTrader }, traderWallet);
    expect(rebuilt.programAddress).toBe(FLIGHT_PROGRAM);
    expect(rebuilt.accounts!.map((a) => a.address)).toEqual(flight.accounts);
    expect(new Uint8Array(rebuilt.data!)).toEqual(flight.data);
    expect(rebuilt.accounts![3].role).toBe(AccountRole.WRITABLE); // builder trader account (fees)
  });
});

describe('Catch: DEPOSIT_PERMISSION, Ember and deposit_funds = Flame tx 593gbMQA…', () => {
  const v = txView(fx('./fixtures/mainnet/flame_deposit_permission_593gbMQA.json'));
  const dep = v.inner.find((i: any) => i.program === PHOENIX_PROGRAM && Buffer.from(i.data.subarray(0, 8)).toString('hex') === 'ca2734d33514fa58');
  const ember = v.inner.find((i: any) => i.program === 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy');

  it('rebuilds the delegate deposit_funds (permission last) and the Ember wrap', async () => {
    const [, , globalConfig, signer, signerPhusd, traderAccount, , , gti, atb, permission] = dep.accounts as Address[];
    const amount = new DataView(dep.data.buffer, dep.data.byteOffset + 8, 8).getBigUint64(0, true);
    const ix = await depositFundsIx(createNoopSigner(signer), signerPhusd, traderAccount, amount, {
      permission,
      exchange: { globalConfig, perpAssetMap: 'unused' as Address, globalTraderIndex: [gti], activeTraderBuffer: [atb] },
    });
    expect(ix.accounts!.map((a) => a.address)).toEqual(dep.accounts);
    expect(new Uint8Array(ix.data!)).toEqual(dep.data);
    const [owner, , , , ownerUsdc, ownerPhusd] = ember.accounts as Address[];
    const eAmount = new DataView(ember.data.buffer, ember.data.byteOffset + 8, 8).getBigUint64(0, true);
    const e = await emberDepositIx(createNoopSigner(owner), ownerUsdc, ownerPhusd, eAmount);
    expect(e.accounts!.map((a) => a.address)).toEqual(ember.accounts);
    expect(new Uint8Array(e.data!)).toEqual(ember.data);
  });

  it('derives the permission PDA the mainnet deposit used, and builds the grant', async () => {
    // permission = PDA["permission", user, delegate]: find the user among the tx keys
    const [, , , delegate, , , , , , , permission] = dep.accounts as Address[];
    const keys: Address[] = fx('./fixtures/mainnet/flame_deposit_permission_593gbMQA.json').transaction.message.accountKeys;
    const users = [];
    for (const k of keys) if ((await permissionPda(k, delegate)) === permission) users.push(k);
    expect(users).toHaveLength(1);
    const user = createNoopSigner(users[0]);
    const catcher = delegate;
    const [create, set] = await grantDepositPermissionIxs(user, catcher, { expiresAt: 1_800_000_000n });
    const perm = await permissionPda(user.address, catcher);
    expect(create.accounts!.map((a) => a.address)).toEqual([PHOENIX_PROGRAM, 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS', user.address, perm, user.address, catcher, '11111111111111111111111111111111']);
    expect(set.accounts!.map((a) => a.address)).toEqual([PHOENIX_PROGRAM, 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS', perm, user.address, catcher]);
    expect(set.accounts![3].role).toBe(AccountRole.READONLY_SIGNER);
    // disc + u64 bits + Some(i64 expires_at) + None (fixture_flows.rs set_permission_ix layout)
    const d = new Uint8Array(set.data!);
    expect(d.length).toBe(8 + 8 + 9 + 1);
    expect(new DataView(d.buffer).getBigUint64(8, true)).toBe(PERMISSION.DEPOSIT);
    expect([d[16], d[25]]).toEqual([1, 0]);
    expect(new Uint8Array((await setPermissionIx(user, catcher, 0n)).data!).subarray(8)).toEqual(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    expect((await createPermissionIx(user, user.address, catcher)).accounts![2].role).toBe(AccountRole.WRITABLE_SIGNER);
  });
});

describe('Phoenix trader account and Hawkeye views (mainnet snapshot, slot 471,531,826)', () => {
  const snap = fx('./fixtures/phoenix_trader_snapshot.json');

  it('decodes the trader header and re-derives its PDA', async () => {
    const data = Uint8Array.from(Buffer.from(snap.account.data_base64, 'base64'));
    expect(createHash('sha256').update(data).digest('hex')).toBe(snap.account.sha256);
    const h = decodeTraderHeader(data, snap.account.owner);
    expect([h.authority, h.pdaIndex, h.subaccountIndex, h.maxPositions]).toEqual([snap.trader.authority, 0, 1, 1]);
    expect(h.quoteLotCollateral).toBe(BigInt(snap.hawkeye_views.view_margin.decoded.collateral_quote_lots));
    expect(await traderPda(h.authority, 1)).toBe(snap.account.pubkey);
  });

  it('decodes view_liquidation_price and view_margin return data', () => {
    const lp = decodeViewLiquidationPrice(hexToBytes(snap.hawkeye_views.view_liquidation_price.return_hex));
    const d = snap.hawkeye_views.view_liquidation_price.decoded;
    expect([lp.assetId, lp.status, lp.side, lp.liquidationPriceTicks, lp.markPriceTicks]).toEqual([1, 1, 1, BigInt(d.liquidation_price_ticks), BigInt(d.mark_price_ticks)]);
    expect([lp.effectiveCollateral, lp.maintenanceMargin]).toEqual([BigInt(d.effective_collateral_quote_lots), BigInt(d.maintenance_margin_quote_lots)]);
    const vm = snap.hawkeye_views.view_margin;
    if (vm.return_hex) {
      const m = decodeViewMargin(hexToBytes(vm.return_hex));
      expect([m.collateral, m.initialMargin, m.unsettledFunding]).toEqual([
        BigInt(vm.decoded.collateral_quote_lots),
        BigInt(vm.decoded.initial_margin_quote_lots),
        BigInt(vm.decoded.unsettled_funding_quote_lots),
      ]);
    }
    // a flipped magic or a wrong length is refused
    const bad = hexToBytes(snap.hawkeye_views.view_liquidation_price.return_hex);
    bad[0] ^= 1;
    expect(() => decodeViewLiquidationPrice(bad)).toThrow(/magic/);
    expect(() => decodeViewLiquidationPrice(bad.subarray(0, 55))).toThrow(/56/);
  });

  it('builds read-only Hawkeye view instructions', () => {
    const ix = hawkeyeViewIx('viewLiquidationPrice', snap.account.pubkey, 1);
    expect(ix.accounts!.every((a) => a.role === AccountRole.READONLY)).toBe(true);
    expect(Array.from(new Uint8Array(ix.data!).subarray(8))).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('perp-api client', () => {
  it('builds the documented GETs and retries on 429', async () => {
    const calls: string[] = [];
    let n = 0;
    const fake = (async (url: string) => {
      calls.push(url);
      if (n++ === 0) return new Response('slow down', { status: 429 });
      return new Response(JSON.stringify({ assetId: 1, marketPubkey: 'm', splinePubkey: 's', tickSize: 100, baseLotsDecimals: 4 }), { status: 200 });
    }) as typeof fetch;
    const api = new PhoenixPerpApi({ fetch: fake });
    const m = await api.market('BTC');
    expect(m.tickSize).toBe(100);
    expect(calls).toEqual(['https://perp-api.phoenix.trade/v1/view/exchange/market/BTC', 'https://perp-api.phoenix.trade/v1/view/exchange/market/BTC']);
  });
});
