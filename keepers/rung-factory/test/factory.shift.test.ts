// FixingFeedMismatch (6038) at creation (docs/TABLES.md V2.19 C1): the factory shifts a
// non-Monday end by 1 s and RE-PLANS the barrier and the seed at the shifted end; it never
// shifts a Monday 00:00 end (that would change the rung's tables class, V2.3/V2.16): the slot
// is blocked with an alarm and not retried. `adopt()` accepts a live rung at a shifted end
// (window end .. +2 s), never across Monday 00:00.
import { generateKeyPairSigner, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { type AirbagEngine, FEED_IDS, type SignedPrint, type SignedWire, loadAirbagEngine, rungs as rungsGen } from '@airbag/sdk';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { MockChain } from '../../archivist-prover/test/support/mockChain.js';
import { testRuntime } from '../../archivist-prover/test/support/runtime.js';
import { USD, mockDeployment } from '../../archivist-prover/test/support/world.js';
import { factoryOptions } from '../src/config.js';
import { FACTORY_MIGRATIONS, MAX_END_SHIFT_S, RungFactory, SLOT_BLOCKED, endMatchesSlot, isMondayMidnight } from '../src/factory.js';
import type { ProductSpec } from '../src/presets.js';

// every placeSellable call the factory makes (a pass-through spy: the plan is the real one)
const placed = vi.hoisted(() => ({ calls: [] as { endTs: bigint; result: { barrierE8: bigint; plan: { seedPriceBps: number } } | undefined }[] }));
vi.mock('../src/plan.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/plan.js')>();
  return {
    ...orig,
    placeSellable: (...a: Parameters<typeof orig.placeSellable>) => {
      const result = orig.placeSellable(...a);
      placed.calls.push({ endTs: a[3].endTs, result });
      return result;
    },
  };
});

const SAT = BigInt(Date.parse('2026-11-28T12:00:00Z') / 1000);
const BTC = 6_000_000_000_000n;
const YEAR_END = BigInt(Date.parse('2027-01-01T00:00:00Z') / 1000); // a Friday
const MONDAY = BigInt(Date.parse('2026-11-30T00:00:00Z') / 1000);

let engine: AirbagEngine;
beforeAll(async () => {
  engine = await loadAirbagEngine();
});

function signed(publishTime: bigint, price: bigint): SignedPrint {
  return {
    vaa: Uint8Array.of(1, 0, 0, 0, 1, ...new Array(287).fill(3)),
    message: new Uint8Array(85),
    proof: Array.from({ length: 12 }, () => new Uint8Array(20)),
    parsed: { feedId: FEED_IDS.BTC, price, conf: price / 10_000n, exponent: -8, publishTime, prevPublishTime: publishTime - 1n, emaPrice: price, emaConf: 0n },
  };
}

/** The `create_rung` args of a wire, if it carries one. */
function createArgs(w: SignedWire): rungsGen.CreateRungInstructionData | undefined {
  const tx = getTransactionDecoder().decode(w.bytes);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { instructions: { data?: Uint8Array }[] };
  const d = rungsGen.CREATE_RUNG_DISCRIMINATOR;
  for (const ix of msg.instructions) {
    const data = ix.data;
    if (data && data.length >= 8 && Array.from(data.slice(0, 8)).every((b, i) => b === d[i])) return rungsGen.getCreateRungInstructionDataDecoder().decode(data);
  }
  return undefined;
}

const ladder: ProductSpec = { id: 'ye-btc-down', class: 'ladder', window: 'year-end', asset: 'BTC', direction: 'down', k: [0.9], seedUsd: 250, claimCapUsd: 25 };
const weekend: ProductSpec = { id: 'we-btc-down', class: 'cover', window: 'weekend', asset: 'BTC', direction: 'down', k: [1.6], seedUsd: 1_000, claimCapUsd: 25 };

/** A live factory (sends through the mock chain) whose `create_rung` fails with 6038 while `mismatch(endTs)` holds. */
async function setup(product: ProductSpec, mismatch: (endTs: bigint) => boolean) {
  const chain = new MockChain(SAT);
  const dep = await mockDeployment(chain);
  const factory = await generateKeyPairSigner();
  const keeper = await generateKeyPairSigner();
  dep.config.params.rungFactory = factory.address;
  dep.writeConfig(dep.config);
  dep.vault.params = { ...dep.vault.params, keeper: keeper.address, treasury: keeper.address };
  dep.writeVault(dep.vault);
  dep.setTokenBalance(dep.ctx.keys.reserve, dep.ctx.keys.vaultAuthority, dep.ctx.keys.usdcMint, 3_000n * USD);
  const varBits = engine.varBitsFromSigmaBps(5_000n);
  dep.setVol(1, { samples: 50n, varBits, lastPublishTime: SAT - 20n, lastGridTs: SAT - 20n - ((SAT - 20n) % 60n), lastPrice: BTC, lastExponent: -8 });
  const rt = testRuntime(chain, factory, FACTORY_MIGRATIONS, { dryRun: false, assets: ['BTC'], cluster: 'localnet' }, 'rung-factory');
  rt.intake.addSigned('BTC', signed(SAT - 1n, BTC), 'hermes');
  const f = new RungFactory(rt, keeper, engine, factoryOptions({ preset: 'recoverable-first', products: [product] }));
  const creates: rungsGen.CreateRungInstructionData[] = [];
  chain.onSend = (w) => {
    const a = createArgs(w);
    if (!a) return undefined;
    creates.push(a);
    return mismatch(a.endTs) ? { ok: false, err: 'custom program error: 0x1796', customCode: 6038, logs: ['Program log: AnchorError: FixingFeedMismatch. Error Number: 6038.'] } : undefined;
  };
  // the deployment lookup table is made on the first tick and usable a slot later
  await f.tick();
  chain.slotN += 3n;
  placed.calls.length = 0;
  creates.length = 0;
  return { chain, dep, rt, f, creates };
}

describe('end-time helpers', () => {
  it('Monday 00:00 UTC and the slot end range adopt() accepts', () => {
    expect(isMondayMidnight(MONDAY)).toBe(true);
    expect(isMondayMidnight(MONDAY + 1n)).toBe(false);
    expect(isMondayMidnight(MONDAY - 604_800n)).toBe(true);
    expect(isMondayMidnight(YEAR_END)).toBe(false);
    expect(MAX_END_SHIFT_S).toBe(2n);
    expect([0n, 1n, 2n, 3n].map((d) => endMatchesSlot(YEAR_END, YEAR_END + d))).toEqual([true, true, true, false]);
    expect(endMatchesSlot(YEAR_END, YEAR_END - 1n)).toBe(false);
    // a Monday end only matches exactly; a shift never lands on Monday 00:00 either
    expect([0n, 1n, 2n].map((d) => endMatchesSlot(MONDAY, MONDAY + d))).toEqual([true, false, false]);
    expect(endMatchesSlot(MONDAY - 1n, MONDAY)).toBe(false);
    expect(endMatchesSlot(MONDAY - 2n, MONDAY - 1n)).toBe(true);
  });
});

describe('FixingFeedMismatch (6038) at creation', () => {
  it('a non-Monday end: shifted by 1 s, the barrier and seed re-planned at the shifted end', async () => {
    const { rt, f, creates } = await setup(ladder, (end) => end === YEAR_END);
    const r = await f.tick();
    expect(creates.map((a) => a.endTs)).toEqual([YEAR_END, YEAR_END + 1n]);
    // the factory planned at the window end, then again at the shifted end, and sent that plan
    expect(placed.calls.map((c) => c.endTs)).toEqual([YEAR_END, YEAR_END + 1n]);
    const replan = placed.calls[1].result!;
    expect(creates[1].barrierE8).toBe(replan.barrierE8);
    expect(creates[1].seedPriceBps).toBe(replan.plan.seedPriceBps);
    expect(creates[1].class).toBe(1); // the product class (ladder) is unchanged
    expect(r.created).toHaveLength(1);
    const row = rt.store.get<{ status: string; note: string | null; end_ts: number }>('SELECT status, note, end_ts FROM slots');
    expect(row).toMatchObject({ status: 'created', end_ts: Number(YEAR_END) });
    expect(row?.note).toMatch(/end shifted to/);
  });

  it('a Monday 00:00 end: never shifted; the slot is blocked with an alarm and not retried', async () => {
    const { rt, f, creates } = await setup(weekend, () => true);
    const r = await f.tick();
    expect(creates.map((a) => a.endTs)).toEqual([MONDAY]); // one attempt, no shift
    expect(placed.calls.map((c) => c.endTs)).toEqual([MONDAY]); // no re-plan at a shifted end
    expect(r.created).toHaveLength(0);
    expect(r.deferred).toEqual([expect.objectContaining({ reason: expect.stringMatching(/FixingFeedMismatch.*Monday 00:00/) })]);
    const row = rt.store.get<{ status: string; note: string }>('SELECT status, note FROM slots');
    expect(row?.status).toBe(SLOT_BLOCKED);
    expect(rt.sink.lines.some((l) => l.alarm === 'fixing_feed_mismatch')).toBe(true);
    expect(rt.reg.render()).toMatch(/airbag_alarm\{asset="BTC",kind="fixing_feed_mismatch"\} 1/);
    // the next ticks send nothing for it and keep the alarm up
    const r2 = await f.tick();
    expect(creates).toHaveLength(1);
    expect(r2.deferred.map((d) => d.reason)).toEqual([row!.note]);
    expect(rt.reg.render()).toMatch(/airbag_alarm\{asset="BTC",kind="fixing_feed_mismatch"\} 1/);
  });

  it('adopt(): a live rung at a shifted end fills a non-Monday slot, never a Monday one', async () => {
    const a = await setup(ladder, () => false);
    await a.dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs: YEAR_END + 1n, class: 1 });
    const ra = await a.f.tick();
    expect(a.creates).toHaveLength(0);
    expect(ra.created).toHaveLength(0);
    expect(a.rt.store.get<{ status: string; note: string }>('SELECT status, note FROM slots')).toMatchObject({ status: 'created', note: 'adopted from chain' });

    const b = await setup(weekend, () => false);
    await b.dep.addRung({ asset: 1, direction: 0, barrierE8: 5_500_000_000_000n, endTs: MONDAY + 1n, class: 0 });
    const rb = await b.f.tick();
    expect(b.creates.map((x) => x.endTs)).toEqual([MONDAY]); // created its own rung at the Monday end
    expect(rb.created).toHaveLength(1);
  });
});
