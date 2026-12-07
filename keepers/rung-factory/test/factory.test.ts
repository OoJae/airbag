// The rung-factory service on a mocked chain (accounts from the generated codecs,
// pools from the bit-exact replica): the Recoverable-first plan at a weekend,
// create + seed transactions that fit a packet, reserve-aware deferral, restart
// safety, final lock and collect, re-anchoring, breakers, event locks, and the
// mainnet refusal.
import { type Address, type Instruction, generateKeyPairSigner } from '@solana/kit';
import {
  type AirbagEngine,
  BPF_LOADER_UPGRADEABLE,
  FEED_IDS,
  PM_AMM_PROGRAM,
  type SignedPrint,
  encodeMarketState,
  loadAirbagEngine,
  marketAfterInitialize,
  pmAmm,
  rungs as rungsGen,
  vault as vaultGen,
} from '@airbag/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { RealFundsRefused, type PlannedTx } from '@airbag/archivist-prover/kit';
import { MockChain } from '../../archivist-prover/test/support/mockChain.js';
import { testRuntime } from '../../archivist-prover/test/support/runtime.js';
import { USD, mockDeployment } from '../../archivist-prover/test/support/world.js';
import { factoryOptions } from '../src/config.js';
import { FACTORY_MIGRATIONS, RungFactory } from '../src/factory.js';

const SAT = BigInt(Date.parse('2026-11-28T12:00:00Z') / 1000);
const BTC = 6_000_000_000_000n;
const SOL = 7_400_000_000n;

let engine: AirbagEngine;
beforeAll(async () => {
  engine = await loadAirbagEngine();
});

const disc = (ix: Instruction, d: { readonly length: number; readonly [i: number]: number }) => Array.from(ix.data?.slice(0, 8) ?? []).every((b, i) => b === d[i]);
const ixsOf = (p: PlannedTx) => (p.msg as unknown as { instructions: Instruction[] }).instructions;
const distinct = (h: PlannedTx[], kind: string) => [...new Map(h.filter((p) => p.kind === kind).map((p) => [p.ref, p])).values()];

function signed(feedId: string, publishTime: bigint, price: bigint): SignedPrint {
  return {
    vaa: Uint8Array.of(1, 0, 0, 0, 1, ...new Array(287).fill(3)),
    message: new Uint8Array(85),
    proof: Array.from({ length: 12 }, () => new Uint8Array(20)),
    parsed: { feedId, price, conf: price / 10_000n, exponent: -8, publishTime, prevPublishTime: publishTime - 1n, emaPrice: price, emaConf: 0n },
  };
}

async function setup(o: { now?: bigint; dryRun?: boolean; reserveUsd?: bigint; schedule?: Parameters<typeof factoryOptions>[0]; cluster?: 'localnet' | 'mainnet' } = {}) {
  const now = o.now ?? SAT;
  const chain = new MockChain(now);
  const dep = await mockDeployment(chain);
  const factory = await generateKeyPairSigner();
  const keeper = await generateKeyPairSigner();
  dep.config.params.rungFactory = factory.address;
  dep.writeConfig(dep.config);
  dep.vault.params = { ...dep.vault.params, keeper: keeper.address, treasury: keeper.address };
  dep.writeVault(dep.vault);
  dep.setTokenBalance(dep.ctx.keys.reserve, dep.ctx.keys.vaultAuthority, dep.ctx.keys.usdcMint, (o.reserveUsd ?? 3_000n) * USD);
  const varBits = engine.varBitsFromSigmaBps(5_000n);
  for (const a of [0, 1]) dep.setVol(a, { samples: 50n, varBits, lastPublishTime: now - 20n, lastGridTs: now - 20n - ((now - 20n) % 60n), lastPrice: a ? BTC : SOL, lastExponent: -8 });
  const rt = testRuntime(chain, factory, FACTORY_MIGRATIONS, { dryRun: o.dryRun ?? true, assets: ['BTC', 'SOL'], cluster: o.cluster ?? 'localnet' }, 'rung-factory');
  rt.intake.addSigned('BTC', signed(FEED_IDS.BTC, now - 1n, BTC), 'hermes');
  rt.intake.addSigned('SOL', signed(FEED_IDS.SOL, now - 1n, SOL), 'hermes');
  const f = new RungFactory(rt, keeper, engine, factoryOptions(o.schedule ?? { preset: 'recoverable-first' }));
  return { chain, dep, rt, f, factory, keeper };
}

describe('schedule → create + seed', () => {
  it('dry run on a Saturday: plans the Recoverable-first rungs the free reserve allows, every transaction within a packet', async () => {
    const { rt, f, chain } = await setup();
    const r = await f.tick();
    expect(chain.sent).toHaveLength(0);
    const creates = distinct(rt.sender.history, 'create');
    // $3,000 free: both $1,000 weekend rungs, then four $250 ladder rungs; the other four wait for reserve
    expect(creates).toHaveLength(6);
    expect(r.deferred.filter((d) => d.reason.startsWith('free reserve'))).toHaveLength(4);
    expect(rt.sender.planned.filter((d) => d.kind === 'create').every((d) => d.fitsPacket && d.size <= 1_232)).toBe(true);
    const args = creates.map((p) => {
      const ixs = ixsOf(p);
      expect(ixs.some((ix) => disc(ix, vaultGen.SEED_RUNG_DISCRIMINATOR))).toBe(true);
      return rungsGen.getCreateRungInstructionDataDecoder().decode(ixs.find((ix) => disc(ix, rungsGen.CREATE_RUNG_DISCRIMINATOR))!.data!);
    });
    const weekend = args.filter((a) => a.class === 0);
    expect(weekend.map((a) => [a.asset, a.direction, a.endTs])).toEqual([
      [1, 0, BigInt(Date.parse('2026-11-30T00:00:00Z') / 1000)],
      [0, 0, BigInt(Date.parse('2026-11-30T00:00:00Z') / 1000)],
    ]);
    expect(weekend[0].barrierE8 < BTC && weekend[1].barrierE8 < SOL).toBe(true);
    const ladder = args.filter((a) => a.class === 1);
    expect(ladder.every((a) => a.endTs === BigInt(Date.parse('2027-01-01T00:00:00Z') / 1000))).toBe(true);
    expect(ladder.some((a) => a.direction === 1 && a.barrierE8 > BTC)).toBe(true);
    for (const a of args) {
      expect(a.seedPriceBps).toBeGreaterThanOrEqual(100);
      expect(a.seedPriceBps).toBeLessThanOrEqual(3_500);
      expect(a.name).toMatch(/^AIRBAG (BTC|SOL)(<=|>=)[\d.]+ (WE1130|YE26)$/);
    }
    // weekend cover sits near 4.5 % odds (FINDINGS_v2: k 1.6 ≈ 4.5 %), the ladder at 13–35 %
    expect(weekend.every((a) => a.seedPriceBps > 200 && a.seedPriceBps < 900)).toBe(true);
    expect(ladder.every((a) => a.seedPriceBps > 900)).toBe(true);
    // the seed prints are posted Full first, the deployment table is planned once
    expect(distinct(rt.sender.history, 'post').length).toBeGreaterThanOrEqual(1);
    expect(distinct(rt.sender.history, 'alt').length).toBeGreaterThanOrEqual(1);
  });

  it('live: a created slot is never created again, even while the RPC does not show the rung yet', async () => {
    const { rt, f, chain } = await setup({ dryRun: false, reserveUsd: 1_200n, schedule: { preset: 'recoverable-first', products: [{ id: 'weekend-btc-down', class: 'cover', window: 'weekend', asset: 'BTC', direction: 'down', k: [1.6], seedUsd: 1_000, claimCapUsd: 25 }] } });
    await f.tick(); // deployment table created (usable next slot)
    chain.slotN += 3n;
    const r1 = await f.tick();
    expect(r1.created).toHaveLength(1);
    const sent = chain.sent.length;
    const row = rt.store.get<{ status: string; rung: string }>("SELECT status, rung FROM slots WHERE key LIKE 'weekend-btc-down:%'");
    expect(row?.status).toBe('created');
    const r2 = await f.tick();
    expect(r2.created).toHaveLength(0);
    expect(distinct(rt.sender.history, 'create')).toHaveLength(1);
    expect(chain.sent.length - sent).toBeLessThanOrEqual(1); // at most the escrow/table retries, never a second create
    // the escrow and the rung lookup table follow the creation
    expect(distinct(rt.sender.history, 'escrow')).toHaveLength(1);
  });

  it('defers creation inside an event lock and warns when the event is missing from the on-chain tables', async () => {
    const { rt, f } = await setup({ schedule: { preset: 'recoverable-first', events: [{ iso: new Date(Number(SAT + 120n) * 1000).toISOString(), assets: ['BTC'], label: 'FOMC' }] } });
    const r = await f.tick();
    const btc = r.deferred.filter((d) => d.key.includes('-btc-') && d.reason === 'event lock');
    expect(btc.length).toBe(5);
    expect(rt.sink.lines.some((l) => String(l.msg).includes('not in the active tables'))).toBe(true);
  });

  it('refuses to construct on mainnet without AIRBAG_CLUSTER=mainnet and --i-understand-real-funds', async () => {
    await expect(setup({ dryRun: false, cluster: 'mainnet' })).rejects.toThrow(RealFundsRefused);
    await expect(setup({ dryRun: true, cluster: 'mainnet' })).resolves.toBeDefined();
  });
});

describe('lifecycle, re-anchoring and breakers', () => {
  it('final_lock at T − 5 min, then collect (redeem pairs) once the vault holds both sides', async () => {
    const { dep, rt, f } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_800_000_000_000n, endTs: SAT + 200n });
    const { rk: rk2 } = await dep.addRung({ asset: 0, direction: 0, barrierE8: 7_000_000_000n, endTs: SAT + 10_000n });
    const inv = vaultGen.getRungInventoryDecoder().decode((await dep.chain.getAccounts([rk2.inventory]))[0].data);
    dep.chain.set(rk2.inventory, dep.ctx.ids.vault, new Uint8Array(vaultGen.getRungInventoryEncoder().encode({ ...inv, status: 2 })));
    dep.setTokenBalance(rk2.vaultYes, dep.ctx.keys.vaultAuthority, rk2.yesMint, 5_000_000n);
    dep.setTokenBalance(rk2.vaultNo, dep.ctx.keys.vaultAuthority, rk2.noMint, 7_000_000n);
    const r = await f.tick();
    expect(r.lifecycle.some((x) => x.startsWith(`final_lock ${rk.rung}`))).toBe(true);
    expect(r.lifecycle.some((x) => x.startsWith(`collect ${rk2.rung}`))).toBe(true);
    const fl = distinct(rt.sender.history, 'final_lock')[0];
    expect(ixsOf(fl).some((ix) => disc(ix, vaultGen.FINAL_LOCK_DISCRIMINATOR))).toBe(true);
  });

  it('re-anchors a pool the oracle has left behind, with the vault inventory, keeper-signed', async () => {
    const { dep, rt, f, keeper } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const endTs = SAT + 30n * 86_400n;
    const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs });
    // a pool seeded at 2 % a while ago; with σ̂ 50 % over 30 days the 50,000 barrier is a ≈ 10 % digital now
    const seeded = engine.deposit(encodeMarketState(marketAfterInitialize(rk.marketId, SAT - 600n, endTs, 200)), null, SAT - 600n, 1_000n * USD);
    dep.chain.set(rk.market, PM_AMM_PROGRAM, seeded.market);
    // (no pm vault account in the mock: the replica sizes the swap without the token-balance guards)
    dep.setTokenBalance(rk.vaultNo, dep.ctx.keys.vaultAuthority, rk.noMint, seeded.excessNo);
    const r = await f.tick();
    expect(r.reanchors).toHaveLength(1);
    expect(r.reanchors[0].urgency).toBeGreaterThanOrEqual(2);
    expect(r.reanchors[0].amountIn, JSON.stringify(r.reanchors, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBeGreaterThan(0n);
    const tx = distinct(rt.sender.history, 'reanchor')[0];
    const ix = ixsOf(tx).find((x) => disc(x, vaultGen.REANCHOR_DISCRIMINATOR))!;
    expect(ix.data![8]).toBe(5); // NoToYes: the pool is below the anchor
    expect((ix.accounts ?? []).some((a) => a.address === keeper.address)).toBe(true);
    expect(rt.reg.render()).toMatch(/airbag_factory_pool_dz\{rung="[^"]+"\} \d/);
  });

  it('after a tables roll, extends its live rung tables with the new Tables account (once per version)', async () => {
    const { dep, rt, f, factory } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const { airbagContext, rungAltAddresses } = await import('@airbag/sdk');
    const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs: SAT + 30n * 86_400n });
    const table = (await generateKeyPairSigner()).address;
    const v1 = rungAltAddresses(dep.ctx, rk);
    rt.store.putAlt({ k: `rung:${rk.rung}`, address: table, authority: factory.address, addresses: v1, created_at: 0, ready_slot: 1 });
    await f.tick();
    expect(rt.sender.history.filter((p) => p.kind === 'alt')).toHaveLength(0); // complete for v1: nothing to do
    // activate_tables(2): the gates now read Tables v2
    const ctx2 = await airbagContext({ ids: dep.ctx.ids, usdcMint: dep.ctx.keys.usdcMint, tablesVersion: 2 });
    dep.chain.set(ctx2.tables, dep.ctx.ids.rungs, new Uint8Array(rungsGen.getTablesEncoder().encode({ ...dep.tables, version: 2 })));
    dep.writeConfig({ ...dep.config, activeTablesVersion: 2 });
    await f.tick();
    const ext = rt.sender.history.filter((p) => p.kind === 'alt');
    expect(ext.map((p) => p.label)).toEqual([`extend lookup table rung:${rk.rung} (1 addresses)`]);
    expect(rungAltAddresses(ctx2, rk).filter((a) => !v1.includes(a))).toEqual([ctx2.tables]);
    await f.tick();
    expect(rt.sender.history.filter((p) => p.kind === 'alt')).toHaveLength(1); // once per version
  });

  it('dryPowder.minUrgency 2 also re-prices an out-of-band rung with no inventory step (devnet); the default waits for a crash', async () => {
    const run = async (minUrgency?: 2 | 3) => {
      const { dep, rt, f, factory } = await setup({ schedule: { preset: 'recoverable-first', products: [], dryPowder: { enabled: true, usd: 2_400, perRungUsd: 600, minUrgency } } });
      const endTs = SAT + 30n * 86_400n;
      const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs });
      // seeded at 8 % a while ago; the anchor is ≈ 10 % now: out of band (urgency 2), not crashed
      const seeded = engine.deposit(encodeMarketState(marketAfterInitialize(rk.marketId, SAT - 600n, endTs, 800)), null, SAT - 600n, 1_000n * USD);
      dep.chain.set(rk.market, PM_AMM_PROGRAM, seeded.market);
      dep.setTokenBalance(rk.vaultYes, dep.ctx.keys.vaultAuthority, rk.yesMint, 0n);
      dep.setTokenBalance(rk.vaultNo, dep.ctx.keys.vaultAuthority, rk.noMint, 0n); // no inventory: no step at all
      const { ata } = await import('@airbag/sdk');
      dep.setTokenBalance(await ata(factory.address, dep.ctx.keys.usdcMint), factory.address, dep.ctx.keys.usdcMint, 5_000n * USD);
      const r = await f.tick();
      return { r, dp: distinct(rt.sender.history, 'drypowder'), seeded };
    };
    const off = await run();
    expect(off.r.reanchors[0].urgency).toBe(2);
    expect(off.dp).toHaveLength(0);
    const on = await run(2);
    expect(on.r.reanchors[0].urgency).toBe(2);
    expect(on.dp).toHaveLength(1);
    const swap = ixsOf(on.dp[0]).find((ix) => ix.programAddress === PM_AMM_PROGRAM)!;
    const args = pmAmm.getSwapInstructionDataDecoder().decode(swap.data!);
    expect(Number(args.direction)).toBe(0); // UsdcToYes: the pool is below the anchor
    expect(args.amountIn).toBeGreaterThan(USD);
    expect(args.amountIn).toBeLessThanOrEqual(600n * USD);
    // the buy moves the pool toward the anchor and stops short of it (aimFrac)
    const zBefore = engine.poolState(on.seeded.market).poolZ;
    const zAfter = engine.poolState(engine.swap(on.seeded.market, SAT, 0 as never, args.amountIn, 0n).market).poolZ;
    const dz = on.r.reanchors[0].dz;
    expect(zAfter > zBefore).toBe(true);
    expect(Number(zAfter - zBefore) / 2 ** 48).toBeLessThan(-dz);
  });

  it('re-prices a crashed rung with dry powder (keeper USDC, budgeted) when the vault inventory falls short', async () => {
    const { dep, rt, f, factory } = await setup({ schedule: { preset: 'recoverable-first', products: [], dryPowder: { enabled: true, usd: 2_400, perRungUsd: 1_200 } } });
    const endTs = SAT + 30n * 86_400n;
    const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs });
    const seeded = engine.deposit(encodeMarketState(marketAfterInitialize(rk.marketId, SAT - 600n, endTs, 200)), null, SAT - 600n, 1_000n * USD);
    dep.chain.set(rk.market, PM_AMM_PROGRAM, seeded.market);
    dep.setTokenBalance(rk.vaultNo, dep.ctx.keys.vaultAuthority, rk.noMint, 1_000_000n); // $1 of NO: far short of the move
    const { ata } = await import('@airbag/sdk');
    dep.setTokenBalance(await ata(factory.address, dep.ctx.keys.usdcMint), factory.address, dep.ctx.keys.usdcMint, 5_000n * USD);
    const r = await f.tick();
    expect(r.reanchors[0].urgency).toBe(3);
    const dp = distinct(rt.sender.history, 'drypowder');
    expect(dp).toHaveLength(1);
    const swap = ixsOf(dp[0]).find((ix) => ix.programAddress === PM_AMM_PROGRAM)!;
    const args = pmAmm.getSwapInstructionDataDecoder().decode(swap.data!);
    expect(Number(args.direction)).toBe(0); // UsdcToYes: the pool is below the anchor
    expect(args.amountIn).toBeGreaterThan(USD);
    expect(args.amountIn).toBeLessThanOrEqual(1_200n * USD); // the per-rung budget
    expect(args.minOutput).toBeGreaterThan(0n);
    expect((swap.accounts ?? []).map((a) => a.address)).toContain(dep.ctx.keys.creatorUsdc); // the creator fee comes back to us
  });

  it('pulls residuals for a short rung at most every residualsEveryS (devnet, 7 Dec: one claim a minute spent the budget)', async () => {
    const { chain, dep, rt, f } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const endTs = SAT + 30n * 86_400n;
    const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs });
    const seeded = engine.deposit(encodeMarketState(marketAfterInitialize(rk.marketId, SAT - 3_600n, endTs, 200)), null, SAT - 3_600n, 1_000n * USD);
    dep.chain.set(rk.market, PM_AMM_PROGRAM, seeded.market);
    dep.chain.set(rk.lpPosition, PM_AMM_PROGRAM, seeded.lp); // an hour of liquidity decay: residuals to claim
    dep.setTokenBalance(rk.vaultNo, dep.ctx.keys.vaultAuthority, rk.noMint, 0n); // no NO: the move is short
    const claims = () => distinct(rt.sender.history, 'residuals').length;
    const tickAt = async (t: bigint) => {
      chain.nowTs = t;
      rt.intake.addSigned('BTC', signed(FEED_IDS.BTC, t - 1n, BTC), 'hermes');
      return f.tick();
    };
    const r = await tickAt(SAT);
    expect(r.reanchors[0]?.urgency).toBeGreaterThanOrEqual(2);
    expect(claims()).toBe(1);
    for (const dt of [60n, 120n, 540n]) await tickAt(SAT + dt); // still short, inside the 600 s gap: no claim
    expect(claims()).toBe(1);
    await tickAt(SAT + 600n);
    expect(claims()).toBe(2);
  });

  it('trips the pm-AMM breaker on a redeploy and clears the halt when the pin matches again', async () => {
    const { dep, rt, f } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const pd = new Uint8Array(45);
    new DataView(pd.buffer).setUint32(0, 3, true);
    new DataView(pd.buffer).setBigUint64(4, 470_000_000n, true);
    dep.chain.set(dep.ctx.keys.pmAmmProgramData, BPF_LOADER_UPGRADEABLE, pd);
    let r = await f.tick();
    expect(r.breakers).toEqual(['trip pm-AMM: dry']);
    const trip = distinct(rt.sender.history, 'breaker')[0];
    expect(ixsOf(trip).some((ix) => disc(ix, vaultGen.TRIP_BREAKER_DISCRIMINATOR) && ix.data![8] === 0)).toBe(true);
    new DataView(pd.buffer).setBigUint64(4, 457_158_853n, true);
    dep.chain.set(dep.ctx.keys.pmAmmProgramData, BPF_LOADER_UPGRADEABLE, pd);
    dep.writeVault({ ...dep.vault, pmAmmHalted: true });
    r = await f.tick();
    expect(r.breakers).toEqual(['clear pm-AMM: dry']);
  });

  it('trips the conf breaker with two wide prints 30 s apart (posting both)', async () => {
    const { rt, f } = await setup({ schedule: { preset: 'recoverable-first', products: [] } });
    const wide = (t: bigint) => {
      const s = signed(FEED_IDS.BTC, t, BTC);
      s.parsed = { ...s.parsed, conf: (BTC * 40n) / 10_000n };
      return s;
    };
    rt.intake.addSigned('BTC', wide(SAT - 35n), 'hermes');
    rt.intake.addSigned('BTC', wide(SAT - 2n), 'hermes');
    const r = await f.tick();
    expect(r.breakers).toEqual(['BTC kind 2: dry']);
    const trip = distinct(rt.sender.history, 'breaker')[0];
    const ix = ixsOf(trip).find((x) => disc(x, vaultGen.TRIP_BREAKER_DISCRIMINATOR))!;
    expect(ix.data![8]).toBe(2);
    expect(distinct(rt.sender.history, 'post').length).toBeGreaterThanOrEqual(2);
    void (null as unknown as Address);
  });
});
