// The per-rung re-anchor budget (src/budget.ts): transaction, CU and fee caps per rung
// per rolling window, the wallet-wide fee cap, the opportunistic interval, back-off
// after lost re-pricing races, the crash multiple, restart safety, and the factory
// holding a volatile rung back (with the alarm) on a mocked chain.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner } from '@solana/kit';
import { type AirbagEngine, FEED_IDS, PM_AMM_PROGRAM, type SignedPrint, encodeMarketState, loadAirbagEngine, marketAfterInitialize } from '@airbag/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { type SendOutcome, Store } from '@airbag/archivist-prover/kit';
import { MockChain } from '../../archivist-prover/test/support/mockChain.js';
import { testRuntime } from '../../archivist-prover/test/support/runtime.js';
import { USD, mockDeployment } from '../../archivist-prover/test/support/world.js';
import { DEFAULT_REANCHOR_BUDGET, ReanchorBudget } from '../src/budget.js';
import { factoryOptions } from '../src/config.js';
import { FACTORY_MIGRATIONS, RungFactory } from '../src/factory.js';

const T0 = 1_800_000_000;
const ok = (o: Partial<SendOutcome> = {}): SendOutcome => ({ ref: 'r', label: 'reanchor', status: 'confirmed', size: 500, landed: true, cuLimit: 1_000_000, feeEstimate: 10_000, signature: 's', ...o });
const lost = (o: Partial<SendOutcome> = {}): SendOutcome => ok({ status: 'failed', ...o });

function ledger(path = ':memory:') {
  return new Store(path, FACTORY_MIGRATIONS);
}

describe('ReanchorBudget', () => {
  it('caps transactions per rung per window (failures count), lets crashed rungs use the multiple, and rolls over', () => {
    const b = new ReanchorBudget(ledger(), { ...DEFAULT_REANCHOR_BUDGET, maxTxPerRung: 3, minIntervalS: 0, backoffBaseS: 0 });
    const est = { cu: 1_000_000, fee: 10_000 };
    for (let i = 0; i < 3; i++) {
      expect(b.check('R', T0 + i, 2, est).ok).toBe(true);
      b.record('R', 'reanchor', T0 + i, i === 1 ? lost({ landed: false, result: { signature: 's', ok: false } }) : ok());
    }
    const v = b.check('R', T0 + 10, 2, est);
    expect(v).toMatchObject({ ok: false, reason: 'tx' });
    expect(v.used.tx).toBe(1);
    expect(b.check('R', T0 + 10, 3, est).ok).toBe(true); // crashed: 2 × the cap
    expect(b.check('other', T0 + 10, 2, est).ok).toBe(true); // per rung
    expect(b.check('R', T0 + 3_600 + 3, 2, est).ok).toBe(true); // the window rolled
    // a refused preflight costs nothing
    expect(b.usage('R', T0 + 10)).toMatchObject({ tx: 3, fee: 20_000, cu: 2_000_000, failures: 1 });
  });

  it('caps CU and fees per rung, and fees across all rungs (the wallet guard)', () => {
    const p = { ...DEFAULT_REANCHOR_BUDGET, maxCuPerRung: 2_500_000, maxFeeLamportsPerRung: 1_000_000, maxFeeLamportsTotal: 1_500_000, minIntervalS: 0 };
    const b = new ReanchorBudget(ledger(), p);
    b.record('A', 'reanchor', T0, ok({ result: { signature: 's', ok: true, cu: 1_200_000, fee: 600_000n } }));
    b.record('A', 'residuals', T0, ok({ result: { signature: 's', ok: true, cu: 600_000, fee: 5_000n } }));
    expect(b.check('A', T0 + 1, 2, { cu: 900_000, fee: 5_000 })).toMatchObject({ ok: false, reason: 'cu' });
    expect(b.check('A', T0 + 1, 2, { cu: 500_000, fee: 500_000 })).toMatchObject({ ok: false, reason: 'fee' });
    b.record('B', 'reanchor', T0, ok({ result: { signature: 's', ok: true, cu: 100_000, fee: 800_000n } }));
    // rung C has spent nothing, but all rungs together have paid 1.405M lamports
    expect(b.check('C', T0 + 1, 3, { cu: 1_000_000, fee: 100_000 })).toMatchObject({ ok: false, reason: 'total' });
    expect(b.totalFee(T0 + 1)).toBe(1_405_000);
    expect(b.report(T0 + 1).rungs.map((r) => r.rung).sort()).toEqual(['A', 'B']);
  });

  it('spaces opportunistic steps and backs off after lost re-pricing races', () => {
    const b = new ReanchorBudget(ledger(), { ...DEFAULT_REANCHOR_BUDGET, minIntervalS: 20, backoffBaseS: 10, backoffMaxS: 600 });
    const est = { cu: 1, fee: 1 };
    b.record('R', 'reanchor', T0, ok());
    expect(b.check('R', T0 + 5, 1, est)).toMatchObject({ ok: false, reason: 'interval' });
    expect(b.check('R', T0 + 5, 2, est).ok).toBe(true); // out of band: no interval
    expect(b.check('R', T0 + 21, 1, est).ok).toBe(true);
    // three lost races in a row: 10, 20, then 40 s
    b.record('R', 'reanchor', T0 + 30, lost());
    expect(b.check('R', T0 + 35, 2, est)).toMatchObject({ ok: false, reason: 'backoff' });
    b.record('R', 'reanchor', T0 + 41, lost());
    b.record('R', 'reanchor', T0 + 62, lost());
    expect(b.usage('R', T0 + 62).consecutiveFailures).toBe(3);
    expect(b.check('R', T0 + 100, 2, est)).toMatchObject({ ok: false, reason: 'backoff' });
    expect(b.check('R', T0 + 103, 2, est).ok).toBe(true);
    b.record('R', 'reanchor', T0 + 103, ok());
    expect(b.usage('R', T0 + 104).consecutiveFailures).toBe(0);
  });

  it('survives a restart: the window is read from SQLite', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'airbag-budget-')), 'f.sqlite');
    const p = { ...DEFAULT_REANCHOR_BUDGET, maxTxPerRung: 2, minIntervalS: 0 };
    const s1 = ledger(path);
    const b1 = new ReanchorBudget(s1, p);
    b1.record('R', 'reanchor', T0, ok());
    b1.record('R', 'reanchor', T0 + 1, ok());
    s1.close();
    const b2 = new ReanchorBudget(ledger(path), p);
    expect(b2.check('R', T0 + 2, 2, { cu: 1, fee: 1 })).toMatchObject({ ok: false, reason: 'tx' });
  });

  it('is configured from the schedule and refuses nonsense', () => {
    const o = factoryOptions({ preset: 'recoverable-first', reanchorBudget: { maxTxPerRung: 12, windowS: 1_800 } });
    expect(o.reanchorBudget).toMatchObject({ ...DEFAULT_REANCHOR_BUDGET, maxTxPerRung: 12, windowS: 1_800 });
    expect(() => factoryOptions({ reanchorBudget: { maxFeeLamportsTotal: 0 } })).toThrow(/maxFeeLamportsTotal must be positive/);
  });
});

// ------------------------------------------------------------------ the factory on a mocked chain
const SAT = BigInt(Date.parse('2026-11-28T12:00:00Z') / 1000);
const BTC = 6_000_000_000_000n;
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

/** A BTC rung whose pool the oracle has left behind (out of band); the mock chain never moves it back. */
async function volatileRung(budget: Record<string, number>, onReanchor?: () => Record<string, unknown> | undefined, o: { seedBps?: number; events?: { iso: string; assets: 'BTC'[]; label: string }[] } = {}) {
  const chain = new MockChain(SAT);
  const dep = await mockDeployment(chain);
  const factory = await generateKeyPairSigner();
  const keeper = await generateKeyPairSigner();
  dep.config.params.rungFactory = factory.address;
  dep.writeConfig(dep.config);
  dep.vault.params = { ...dep.vault.params, keeper: keeper.address, treasury: keeper.address };
  dep.writeVault(dep.vault);
  const varBits = engine.varBitsFromSigmaBps(5_000n);
  for (const a of [0, 1]) dep.setVol(a, { samples: 50n, varBits, lastPublishTime: SAT - 20n, lastGridTs: SAT - 20n - ((SAT - 20n) % 60n), lastPrice: BTC, lastExponent: -8 });
  const endTs = SAT + 30n * 86_400n;
  const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: 5_000_000_000_000n, endTs });
  const seeded = engine.deposit(encodeMarketState(marketAfterInitialize(rk.marketId, SAT - 600n, endTs, o.seedBps ?? 200)), null, SAT - 600n, 1_000n * USD);
  dep.chain.set(rk.market, PM_AMM_PROGRAM, seeded.market);
  dep.setTokenBalance(rk.vaultNo, dep.ctx.keys.vaultAuthority, rk.noMint, seeded.excessNo);
  const rt = testRuntime(chain, factory, FACTORY_MIGRATIONS, { dryRun: false, assets: ['BTC'], cluster: 'localnet' }, 'rung-factory');
  const f = new RungFactory(rt, keeper, engine, factoryOptions({ preset: 'recoverable-first', products: [], vol: { enabled: false }, breakers: false, reanchorBudget: budget, events: o.events }));
  chain.onSend = () => (rt.sender.history.at(-1)?.kind === 'reanchor' ? (onReanchor?.() as never) : undefined);
  const step = async (dt: bigint) => {
    chain.nowTs += dt;
    rt.intake.addSigned('BTC', signed(chain.nowTs - 1n, BTC), 'hermes');
    return f.tick();
  };
  return { chain, rt, f, rk, step };
}

describe('the factory under the budget', () => {
  it('re-anchors a volatile rung until its per-rung cap, then holds it back and raises the alarm', async () => {
    const { rt, rk, step } = await volatileRung({ maxTxPerRung: 2, minIntervalS: 0 });
    const statuses: string[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await step(30n)).reanchors.map((x) => x.status).join(','));
    expect(statuses).toEqual(['confirmed', 'confirmed', 'budget: tx', 'budget: tx']);
    const reanchorTxs = new Set(rt.sender.history.filter((p) => p.kind === 'reanchor').map((p) => p.ref));
    expect(reanchorTxs.size).toBe(2);
    const m = rt.reg.render();
    expect(m).toMatch(/airbag_factory_reanchor_skipped_total\{reason="tx",urgency="[23]"\} 2/);
    // a crashed rung: 2 posts + 2 re-anchors against the base cap of 2 (it may use 2 × as crashed)
    expect(m).toMatch(new RegExp(`airbag_factory_reanchor_budget_used_ratio\\{cap="tx",rung="${rk.rung}"\\} 2`));
    expect(m).toMatch(/airbag_alarm\{asset="BTC",kind="reanchor_budget"\} 1/);
    expect(m).toMatch(/airbag_factory_reanchor_fee_lamports_total\{kind="reanchor"\} \d+/);
    expect(m).toMatch(/airbag_factory_reanchor_cu_total\{kind="reanchor"\} \d+/);
    // one page per window, not one per tick
    expect(rt.sink.lines.filter((l) => l.alarm === 'reanchor_budget')).toHaveLength(1);
  });

  it('event-aware: opportunistic steps wait before a scheduled print, nothing moves in the lock, and just after it the step is budgeted as a crash', async () => {
    const at = (dt: bigint) => new Date(Number(SAT + dt) * 1000).toISOString();
    const run = async (seedBps: number, events?: { iso: string; assets: 'BTC'[]; label: string }[]) => {
      const { step, rt } = await volatileRung({ maxTxPerRung: 2, minIntervalS: 0 }, undefined, { seedBps, events });
      const out: string[] = [];
      for (let i = 0; i < 3; i++) out.push((await step(30n)).reanchors.map((x) => `${x.urgency}:${x.status}`).join(','));
      return { out, m: rt.reg.render() };
    };
    // out of band (urgency 2): a post + a re-anchor fill the cap of 2
    expect((await run(800)).out).toEqual(['2:confirmed', '2:budget: tx', '2:budget: tx']);
    // the print was 400 s ago: the ±300 s lock has closed, so the rung re-prices on the crash allowance (2 × the cap)
    expect((await run(800, [{ iso: at(-400n), assets: ['BTC'], label: 'FOMC' }])).out).toEqual(['2:confirmed', '2:confirmed', '2:budget: tx']);
    // inside the lock: no re-anchoring at all
    expect((await run(800, [{ iso: at(60n), assets: ['BTC'], label: 'FOMC' }])).out).toEqual(['', '', '']);
    // a drift inside the band (urgency 1) 800 s before the print: held, so the budget is whole when it lands
    expect((await run(1_000)).out[0]).toBe('1:confirmed');
    const held = await run(1_000, [{ iso: at(830n), assets: ['BTC'], label: 'FOMC' }]);
    expect(held.out).toEqual(['1:event: hold before the print', '1:event: hold before the print', '1:event: hold before the print']);
    expect(held.m).toMatch(/airbag_factory_reanchor_skipped_total\{reason="event_hold",urgency="1"\} 3/);
    // an urgency-2 rung is still re-priced in the hold: its sales are blocked until it is
    expect((await run(800, [{ iso: at(830n), assets: ['BTC'], label: 'FOMC' }])).out[0]).toBe('2:confirmed');
  });

  it('backs off after lost re-pricing races (landed failures pay their fee)', async () => {
    const { step, f, rk } = await volatileRung({ minIntervalS: 0, backoffBaseS: 60, backoffMaxS: 600 }, () => ({ ok: false, err: 'slippage: min output', customCode: 6003 }));
    expect((await step(30n)).reanchors[0].status).toBe('failed');
    expect((await step(30n)).reanchors[0].status).toBe('budget: backoff');
    expect((await step(31n)).reanchors[0].status).toBe('failed'); // 61 s later
    expect((await step(60n)).reanchors[0].status).toBe('budget: backoff'); // now 120 s
    const u = f.budget.usage(rk.rung, Number(SAT) + 151);
    // without the rung's lookup table the post goes alone: each attempt is a post + a failed re-anchor
    expect(u).toMatchObject({ tx: 4, failures: 2, consecutiveFailures: 2 });
    expect(u.fee).toBeGreaterThan(0);
  });
});
