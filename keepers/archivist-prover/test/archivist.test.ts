// The archivist-prover end to end on a mocked chain (accounts built with the
// generated codecs): it finds open claims from chain state, posts the touching
// print Full through rec2HHDD and proves in batches, falls back to rule (b) past
// the rung's rule-(a) budget, records and defends the five checkpoints, settles,
// expires, and never re-sends a confirmed action.
import { readFileSync } from 'node:fs';
import { type Instruction, generateKeyPairSigner } from '@solana/kit';
import {
  FEED_IDS,
  PYTH_RECEIVER_PRO,
  type SignedPrint,
  ata,
  claims as claimsGen,
  hexToBytes,
  parsePriceFeedMessage,
  rungs as rungsGen,
} from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { ALT_PROGRAM } from '../src/kit/alts.js';
import { Archivist, ARCHIVIST_MIGRATIONS } from '../src/archivist/service.js';
import type { PlannedTx } from '../src/kit/sender.js';
import { CK_EMPTY, CK_RECORDED } from '../src/kit/state.js';
import { MockChain } from './support/mockChain.js';
import { testRuntime } from './support/runtime.js';
import { USD, mockDeployment } from './support/world.js';

const archived = JSON.parse(readFileSync(new URL('../../../spikes/oracles/fixtures/archived_payload.btc_usd.json', import.meta.url), 'utf8'));
function archivedPrint(): SignedPrint {
  const message = hexToBytes(archived.merkle_price_update.message_hex);
  return { vaa: hexToBytes(archived.vaa_hex), message, proof: (archived.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
}
const P_BTC = 1_795_132_800n; // 61,916.38 (CU_TABLE §0)
const B = 6_200_000_000_000n;

/** A fake signed print (the mock chain does not verify VAAs; the VM test does). */
function fakeSigned(publishTime: bigint, price: bigint, confBps = 1n): SignedPrint {
  const parsed = { feedId: FEED_IDS.BTC, price, conf: (price * confBps) / 10_000n, exponent: -8, publishTime, prevPublishTime: publishTime - 1n, emaPrice: price, emaConf: 0n };
  return { vaa: Uint8Array.of(1, 0, 0, 0, 1, ...new Array(287).fill(7)), message: new Uint8Array(85).fill(Number(publishTime % 200n)), proof: Array.from({ length: 12 }, () => new Uint8Array(20)), parsed };
}

const disc = (ix: Instruction) => Array.from(ix.data?.slice(0, 8) ?? []);
const is = (ix: Instruction, d: { readonly length: number; readonly [i: number]: number }) => disc(ix).every((b, i) => b === d[i]);
const ixsOf = (p: PlannedTx) => (p.msg as unknown as { instructions: Instruction[] }).instructions;
/** Distinct actions of a kind (the history also lists later attempts the store skipped as already done). */
const sentOfKind = (h: PlannedTx[], kind: string) => [...new Map(h.filter((p) => p.kind === kind).map((p) => [p.ref, p])).values()];

async function setup(o: { now: bigint; endTs: bigint; sizeThreshold?: bigint; dryRun?: boolean }) {
  const chain = new MockChain(o.now);
  const dep = await mockDeployment(chain);
  const { rk } = await dep.addRung({ asset: 1, direction: 0, barrierE8: B, endTs: o.endTs, sizeThreshold: o.sizeThreshold });
  const payer = await generateKeyPairSigner();
  const rt = testRuntime(chain, payer, ARCHIVIST_MIGRATIONS, { dryRun: o.dryRun ?? false }, 'archivist-prover');
  const a = new Archivist(rt, { tickMs: 1_000, bounty: false, prewarmTables: true });
  return { chain, dep, rk, rt, a, payer };
}

describe('touch proofs', () => {
  it('posts the archived BTC print Full and proves only the armed claims, in one transaction once the tables are warm', async () => {
    const { chain, dep, rk, rt, a } = await setup({ now: P_BTC + 3n, endTs: P_BTC + 1_800n });
    const armed = await dep.addClaim(rk, { cover: 100n * USD, t0: P_BTC - 100n });
    const late = await dep.addClaim(rk, { cover: 100n * USD, t0: P_BTC - 10n }); // armed only at P_BTC + 20
    rt.intake.addSigned('BTC', archivedPrint(), 'ledger', { signature: archived.source_signature, slot: BigInt(archived.source_slot) });

    const r1 = await a.tick();
    expect(r1.openClaims).toBe(2);
    // first pass: the rung and claims lookup tables are created (usable from the next slot)
    const alts = sentOfKind(rt.sender.history, 'alt');
    expect(alts.length).toBeGreaterThanOrEqual(2);
    expect(alts.every((p) => ixsOf(p).some((ix) => ix.programAddress === ALT_PROGRAM))).toBe(true);

    chain.slotN += 5n;
    const r2 = await a.tick();
    const prove = sentOfKind(rt.sender.history, 'prove');
    expect(prove).toHaveLength(1);
    const ixs = ixsOf(prove[0]);
    // post (rec2HHDD post_update_atomic) + prove_touch in the same transaction
    expect(ixs.some((ix) => ix.programAddress === PYTH_RECEIVER_PRO)).toBe(true);
    const pt = ixs.find((ix) => ix.programAddress === dep.ctx.ids.claims && is(ix, claimsGen.PROVE_TOUCH_DISCRIMINATOR))!;
    expect(pt).toBeTruthy();
    expect(pt.data![8]).toBe(0); // rule (a)
    const accs = (pt.accounts ?? []).map((x) => x.address);
    expect(accs).toContain(armed.address);
    expect(accs).toContain(await ata(armed.owner, dep.ctx.keys.usdcMint));
    expect(accs).not.toContain(late.address);
    // the payout USDC account did not exist: it was created first
    expect(sentOfKind(rt.sender.history, 'ata')).toHaveLength(1);
    expect(r2.proofs).toHaveLength(1);
    // the public index records the post (signature + slot), never the payload
    const [post] = rt.store.posts();
    expect(post).toMatchObject({ asset: 'BTC', publish_time: Number(P_BTC), purpose: 'touch-BTC-a', source: 'ledger' });
    expect(post.signature).toBeTruthy();

    // idempotent: the same plan again is not re-sent
    const before = chain.sent.length;
    await a.tick();
    expect(sentOfKind(rt.sender.history, 'prove').at(-1)).toBeDefined();
    expect(chain.sent.length).toBe(before);
  });

  it('past the rung rule-(a) budget it proves with a rule-(b) pair of two posted prints', async () => {
    const { chain, dep, rk, rt, a } = await setup({ now: P_BTC + 20n, endTs: P_BTC + 1_800n, sizeThreshold: 50n * USD });
    const c = await dep.addClaim(rk, { cover: 100n * USD, t0: P_BTC - 100n });
    rt.intake.addSigned('BTC', fakeSigned(P_BTC + 1n, B - 1_000_000n, 50n), 'ledger');
    rt.intake.addSigned('BTC', fakeSigned(P_BTC + 5n, B - 2_000_000n, 80n), 'ledger');
    await a.tick();
    chain.slotN += 5n;
    await a.tick();
    const posts = sentOfKind(rt.sender.history, 'post');
    expect(posts).toHaveLength(2);
    const [prove] = sentOfKind(rt.sender.history, 'prove');
    const pt = ixsOf(prove).find((ix) => is(ix, claimsGen.PROVE_TOUCH_DISCRIMINATOR))!;
    expect(pt.data![8]).toBe(1); // rule (b)
    const accs = (pt.accounts ?? []).map((x) => x.address);
    expect(accs).toContain(c.address);
    const pa = await rt.postbox.account('touch-BTC-a');
    const pb = await rt.postbox.account('touch-BTC-b');
    expect(accs).toContain(pa.address);
    expect(accs).toContain(pb.address);
  });

  it('dry run prints the plan and sends nothing', async () => {
    const { chain, dep, rk, rt, a } = await setup({ now: P_BTC + 3n, endTs: P_BTC + 1_800n, dryRun: true });
    await dep.addClaim(rk, { cover: 100n * USD, t0: P_BTC - 100n });
    rt.intake.addSigned('BTC', archivedPrint(), 'ledger');
    await a.tick();
    expect(chain.sent).toHaveLength(0);
    expect(rt.sender.planned.some((d) => d.kind === 'prove' && d.fitsPacket)).toBe(true);
  });
});

describe('fixing, settlement and expiry', () => {
  it('records each checkpoint with the earliest valid print, then settles when every window has closed', async () => {
    const T = P_BTC;
    const { chain, dep, rk, rt, a } = await setup({ now: T + 75n, endTs: T });
    for (const k of [0n, 15n, 30n, 45n, 60n]) {
      rt.intake.addSigned('BTC', fakeSigned(T + k + 2n, B + 10_000_000n), 'ledger'); // later
      rt.intake.addSigned('BTC', fakeSigned(T + k, B + 20_000_000n), 'ledger'); // the exact second: earliest
    }
    await a.tick();
    const records = sentOfKind(rt.sender.history, 'checkpoint');
    expect(records).toHaveLength(5);
    records.forEach((p, k) => {
      const ix = ixsOf(p).find((x) => is(x, rungsGen.RECORD_CHECKPOINT_DISCRIMINATOR))!;
      expect(ix.data![8]).toBe(k);
      expect(p.ref).toBe(`ck:${rk.fixing}:${k}:record:${T + [0n, 15n, 30n, 45n, 60n][k]}`);
    });
    // the chain now shows all five recorded at T + 75: settle 600 s later
    const f = dep.fixing(1, T)!;
    f.checkpoints = f.checkpoints.map((c, k) => (k < 5 ? { ...c, status: CK_RECORDED, publishTime: T + BigInt(15 * k), prevPublishTime: T + BigInt(15 * k) - 1n, price: B, conf: 1n, exponent: -8, recordedAt: T + 75n } : c));
    await dep.writeFixing(1, T, f);
    chain.nowTs = T + 674n;
    await a.tick();
    expect(sentOfKind(rt.sender.history, 'settle')).toHaveLength(0);
    chain.nowTs = T + 675n;
    await a.tick();
    const [settle] = sentOfKind(rt.sender.history, 'settle');
    const ix = ixsOf(settle).find((x) => is(x, rungsGen.SETTLE_RUNGS_DISCRIMINATOR))!;
    expect((ix.accounts ?? []).map((x) => x.address).slice(-2)).toEqual([rk.rung, rk.market]);
  });

  it('challenges a later record with the earlier print it holds', async () => {
    const T = P_BTC;
    const { dep, rk, rt, a } = await setup({ now: T + 30n, endTs: T });
    const f = dep.fixing(1, T)!;
    f.checkpoints[0] = { ...f.checkpoints[0], status: CK_RECORDED, publishTime: T + 4n, prevPublishTime: T + 3n, price: B, conf: 1n, exponent: -8, recordedAt: T + 10n };
    await dep.writeFixing(1, T, f);
    rt.intake.addSigned('BTC', fakeSigned(T, B + 5n), 'ledger');
    await a.tick();
    const ch = sentOfKind(rt.sender.history, 'checkpoint').find((p) => ixsOf(p).some((x) => is(x, rungsGen.CHALLENGE_CHECKPOINT_DISCRIMINATOR)));
    expect(ch?.ref).toBe(`ck:${rk.fixing}:0:replace:${T}`);
    expect(ch?.label).toMatch(/challenge_checkpoint \(replace\) slot 0/);
    expect(dep.fixing(1, T)!.checkpoints[1].status).toBe(CK_EMPTY);
  });

  it('expires open claims after T + grace, in one batch', async () => {
    const T = P_BTC;
    const { chain, dep, rk, rt, a } = await setup({ now: T + 3_600n, endTs: T });
    const c1 = await dep.addClaim(rk, { cover: 10n * USD, t0: T - 1_000n });
    const c2 = await dep.addClaim(rk, { cover: 10n * USD, t0: T - 900n });
    await a.tick();
    expect(sentOfKind(rt.sender.history, 'expire')).toHaveLength(0); // now == deadline: not yet
    chain.nowTs = T + 3_601n;
    await a.tick();
    const [ex] = sentOfKind(rt.sender.history, 'expire');
    const ix = ixsOf(ex).find((x) => is(x, claimsGen.EXPIRE_BATCH_DISCRIMINATOR))!;
    const accs = (ix.accounts ?? []).map((x) => x.address);
    expect(accs).toContain(c1.address);
    expect(accs).toContain(c2.address);
  });

  it('reports reserve coverage (I1) and alarms below 100 %', async () => {
    const { dep, rt, a } = await setup({ now: P_BTC, endTs: P_BTC + 1_800n });
    const v = { ...dep.vault, lockedTotal: 4_000n * USD };
    dep.writeVault(v);
    await a.tick();
    expect(rt.reg.render()).toContain('airbag_alarm{asset="all",kind="reserve_coverage"} 1');
    expect(rt.sink.lines.some((l) => l.alarm === 'reserve_coverage')).toBe(true);
  });
});

describe('lookup tables of a fresh rung', () => {
  it('re-scans for the factory’s rung table instead of paying for a copy of it', async () => {
    const { getAddressLookupTableEncoder } = await import('@solana-program/address-lookup-table');
    const { rungAltAddresses } = await import('@airbag/sdk');
    const { some } = await import('@solana/kit');
    const now = P_BTC;
    const { chain, dep, rk, rt, a } = await setup({ now, endTs: now + 3_600n });
    const factory = await generateKeyPairSigner();
    dep.writeConfig({ ...dep.config, params: { ...dep.config.params, rungFactory: factory.address } });
    await a.tick(); // the table scan runs (nothing yet)
    // the factory makes the rung's table; a buyer uses it right away
    const table = (await generateKeyPairSigner()).address;
    const addrs = rungAltAddresses(dep.ctx, rk);
    chain.set(table, ALT_PROGRAM, new Uint8Array(getAddressLookupTableEncoder().encode({ deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 5n, lastExtendedSlotStartIndex: 0, authority: some(factory.address), addresses: addrs })));
    await dep.addClaim(rk, { cover: 25n * USD, t0: now });
    const rungCreates = () => rt.sender.history.filter((p) => p.kind === 'alt' && p.label.includes(`rung:${rk.rung}`));
    await a.tick(); // within 10 s of the last scan: no copy (the claim arms in 30 s)
    expect(rungCreates()).toHaveLength(0);
    (a as unknown as { lastDiscoverMs: number }).lastDiscoverMs -= 11_000;
    await a.tick(); // a rung with claims and no known table: re-scan, find the factory's
    expect(rt.alts.containing([rk.rung, rk.escrow], null)?.address).toBe(table);
    chain.nowTs = now + 20n; // even close to arming
    await a.tick();
    expect(rungCreates()).toHaveLength(0);
    expect(rt.sender.history.some((p) => p.kind === 'alt' && p.label.includes(`claims:${rk.rung}`))).toBe(true);
  });

  it('makes its own rung table only when none exists shortly before the claims arm', async () => {
    const now = P_BTC;
    const { chain, dep, rk, rt, a } = await setup({ now, endTs: now + 3_600n });
    await dep.addClaim(rk, { cover: 25n * USD, t0: now });
    const rungCreates = () => rt.sender.history.filter((p) => p.kind === 'alt' && p.label.includes(`rung:${rk.rung}`));
    await a.tick();
    expect(rungCreates()).toHaveLength(0);
    chain.nowTs = now + 16n; // 14 s before arming
    await a.tick();
    expect(rungCreates().length).toBeGreaterThan(0);
  });
});
