// End-to-end: the VM lifecycle fixture (34 SDK-built transactions executed on the
// SBF programs + mainnet-dumped pm-AMM/Pyth/Wormhole ELFs) replayed through the
// indexer's real ingestion path (getSignaturesForAddress → getTransaction →
// processing → account sweeps), then every derived number is checked against the
// chain's own accounts at the end of the run.
import { type AirbagContext, type AirbagEngine, airbagContext, claims as claimsGen, loadAirbagEngine, vault as vaultGen } from '@airbag/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { type App, createApp, decodeTokenAccount, loadConfig } from '../src/index.js';
import { calibrationReport } from '../src/calibration.js';
import * as Q from '../src/queries.js';
import { FixtureChain, type VmFixture, loadFixture } from './fixtureChain.js';

const f: VmFixture = loadFixture();
const label = (s: string) => f.claims.find((c) => c.label.startsWith(s))!;
const txOf = (s: string) => f.transactions.find((t) => t.label.startsWith(s))!.tx;
const imageAt = (addr: string, which: 'first' | 'last') => {
  const list = f.accountDeltas.filter((d) => addr in d.changed);
  const d = which === 'first' ? list[0] : list.at(-1);
  return d ? d.changed[addr] : null;
};
const tokenAmount = (img: { data: string } | null) => (img ? decodeTokenAccount(Uint8Array.from(Buffer.from(img.data, 'base64')))!.amount : 0n);

let engine: AirbagEngine;
let ctx: AirbagContext;
let app: App;
let chain: FixtureChain;

export async function replay(o: { db?: string; pageLimit?: number; heads?: number[] } = {}): Promise<{ app: App; chain: FixtureChain }> {
  const chain = FixtureChain.fromFixture(f, 0);
  const cfg = loadConfig(
    {},
    {
      dbPath: o.db ?? ':memory:',
      ids: f.ids as never,
      usdcMint: f.usdcMint,
      teamWallets: f.team,
      pageLimit: o.pageLimit ?? 100,
      accountsIntervalMs: 0,
      backfill: { enabled: true, maxPagesPerCycle: 50, minSlot: 0, recentSlots: 216_000 },
    },
  );
  const app = await createApp(cfg, { rpc: chain, engine, now: () => f.head.time });
  for (const h of o.heads ?? [f.transactions[0].tx.slot, f.transactions.find((t) => t.label.startsWith('team_deposit'))!.tx.slot, f.head.slot]) {
    chain.head = h;
    const st = await app.indexer.cycle({ forceAccounts: true });
    expect(st.errors).toEqual([]);
  }
  return { app, chain };
}

beforeAll(async () => {
  engine = await loadAirbagEngine();
  ctx = await airbagContext();
  ({ app, chain } = await replay());
});

describe('VM lifecycle replay', () => {
  it('ingests every transaction once, failed ones included, and decodes every event', () => {
    const s = app.store;
    expect(s.get<{ n: number }>('SELECT COUNT(*) AS n FROM raw_txs')!.n).toBe(f.transactions.length);
    expect(s.get<{ n: number }>('SELECT COUNT(*) AS n FROM txs WHERE failed = 1')!.n).toBe(1);
    const failed = s.get<{ error_code: number; instructions: string }>('SELECT error_code, instructions FROM txs WHERE failed = 1')!;
    expect(failed.error_code).toBe(6006); // PremiumAboveMax
    expect(JSON.parse(failed.instructions)).toContain('claims.BuyClaim');
    expect(s.get<{ n: number }>('SELECT COUNT(*) AS n FROM sig_queue')!.n).toBe(0);
    // instruction names line up with what the recorder sent
    const names = (sig: string) => JSON.parse(s.get<{ instructions: string }>('SELECT instructions FROM txs WHERE signature = ?', sig)!.instructions);
    expect(names(txOf('post_update_atomic').transaction.signatures[0])).toEqual(['pythReceiver.post_update_atomic', 'claims.ProveTouch']);
    expect(names(txOf('accrue + reanchor').transaction.signatures[0])).toEqual(['pmAmm.Accrue', 'vault.Reanchor']);
    expect(names(txOf('create_rung + seed_rung (A)').transaction.signatures[0])).toEqual(['rungs.CreateRung', 'vault.SeedRung']);
    const ev = s.all<{ name: string; n: number }>("SELECT program || '.' || name AS name, COUNT(*) AS n FROM events GROUP BY 1 ORDER BY 1");
    const m = Object.fromEntries(ev.map((e) => [e.name, e.n]));
    expect(m).toMatchObject({
      'claims.ClaimBought': 5,
      'claims.ClaimPaid': 2,
      'claims.TouchProven': 1,
      'claims.ClaimSold': 1,
      'claims.ClaimExpired': 2,
      'claims.ClaimClosed': 1,
      'rungs.RungCreated': 2,
      'vault.RungSeeded': 2,
      'rungs.CheckpointRecorded': 5,
      'rungs.FixingSettled': 1,
      'rungs.RungSettled': 2,
      'vault.Reanchored': 1,
      'vault.BreakerTripped': 1,
      'vault.TeamDeposited': 1,
      'vault.FeesSwept': 1,
      'rungs.CreatorFeesForwarded': 1,
      'rungs.VolSampled': 3,
    });
  });

  it('claims match the on-chain Claim accounts field for field', () => {
    const expected: Record<string, [string, boolean]> = {
      'buy_claim A (outside, same second as seed)': ['paid', true],
      'accrue + buy_claim A (team wallet)': ['paid', false],
      'buy_claim A (outside, pending accrual)': ['sold', false],
      'buy_claim B (outside, ladder)': ['expired', false],
      'buy_claim A (outside, post-touch)': ['expired', false],
    };
    for (const fc of f.claims) {
      const c = Q.claimDetail(app.q, fc.claim)!;
      expect([c.status, c.closed], fc.label).toEqual(expected[fc.label]);
      expect(c.owner).toBe(fc.owner);
      expect(c.rung).toBe(fc.rung);
      expect(c.walletClass).toBe(f.team.includes(fc.owner) ? 'team' : 'outside');
      if (!fc.finalAccount) {
        expect(c.closed).toBe(true);
        continue;
      }
      const a = claimsGen.getClaimDecoder().decode(Uint8Array.from(Buffer.from(fc.finalAccount.data, 'base64')));
      expect([c.cover, c.premium, c.loading, c.amountIn, c.feeIn, c.tokensOut, c.dstarBps, c.pathMultE4, c.t0].map(BigInt)).toEqual([
        a.cover,
        a.premium,
        a.loading,
        a.amountIn,
        a.feeIn,
        a.tokensOut,
        a.dstarBps,
        BigInt(a.pathMultE4),
        a.t0,
      ]);
      expect({ 1: 'paid', 2: 'expired', 3: 'sold' }[a.status]).toBe(c.status);
      if (c.status === 'sold') expect(BigInt(c.sold!.usdcOut)).toBe(a.soldFor);
      if (c.status === 'paid') expect(BigInt(c.paid!.publishTime)).toBe(a.proofPublishTime);
    }
    // the refused buy left no claim
    expect(Q.claims(app.q, {}).total).toBe(5);
  });

  it('payouts carry print publish_time → payout latency in seconds and slots', () => {
    const ps = Q.payouts(app.q) as { claim: string; latency_s: number; latency_slots: number; publish_time: number; block_time: number; slot: number; posted_slot: number; rule: number }[];
    expect(ps).toHaveLength(2);
    const prove = txOf('post_update_atomic');
    for (const p of ps) {
      expect(p.publish_time).toBe(1_795_132_800); // the archived BTC print
      expect(p.block_time).toBe(prove.blockTime);
      expect(p.latency_s).toBe(prove.blockTime! - 1_795_132_800);
      expect(p.posted_slot).toBe(prove.slot); // posted and proven in the same transaction
      expect(p.latency_slots).toBe(0);
      expect(p.rule).toBe(0);
    }
    const lat = Q.latency(app.q);
    expect(lat.n).toBe(2);
    expect(lat.seconds.p50).toBe(3);
  });

  it('links the proof to the signed print it was posted from and verifies it', () => {
    const paid = label('buy_claim A (outside, same second as seed)');
    const v = Q.verify(app.q, paid.claim)!;
    expect(v.proof).not.toBeNull();
    expect(v.print).toMatchObject({ kind: 'post_update_atomic', feedId: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43', publishTime: 1_795_132_800, price: '6191638091926', exponent: -8 });
    expect(v.print!.priceAccount).toBe(v.proof!.source);
    expect(v.print!.vaaHex!.length).toBeGreaterThan(200);
    expect(v.print!.merkleProof.length).toBeGreaterThan(0);
    expect(v.checks).toEqual({
      armedBeforePrint: true,
      printBeforeExpiry: true,
      throughBarrier: true,
      printPriceMatchesProof: true,
      feedMatchesAsset: true,
      signedPayloadPresent: true,
      confWithinRuleA: true,
    });
    expect(v.verdict).toBe(true);
    // a claim bought after the print cannot verify a payout: it has none
    expect(Q.verify(app.q, label('buy_claim A (outside, post-touch)').claim)!.proof).toBeNull();
  });

  it('rungs, fixing and settlement', () => {
    const { rungs } = Q.rungs(app.q, { limit: 10 });
    expect(rungs).toHaveLength(2);
    const A = rungs.find((r) => r.rung === f.rungs[0].rung)!;
    const B = rungs.find((r) => r.rung === f.rungs[1].rung)!;
    expect([A.class, B.class]).toEqual(['cover', 'ladder']);
    expect([A.status, B.status]).toEqual(['settled', 'settled']);
    expect([A.yesWon, B.yesWon]).toEqual([false, false]); // median 62,102 > both barriers
    expect(A.touchedAt).toBe(1_795_132_800);
    expect(B.touchedAt).toBeNull();
    expect([A.barrier, B.barrier]).toEqual([62_000, 61_850]);
    expect(A.seedAmount).toBe(20_000_000_000);
    expect(A.claims).toBe(4);
    expect(B.claims).toBe(1);
    const d = Q.rungDetail(app.q, A.rung)!;
    expect(d.checkpoints).toHaveLength(5);
    // checkpoints at 62,100.00 + 0.01·k: the median is slot 2, in 1e-18 USD
    expect((d.fixingSettlement as { value_e18: string }).value_e18).toBe('62100020000000000000000');
    expect(d.proofs).toHaveLength(1);
    expect(d.marketHistory.length).toBeGreaterThanOrEqual(2); // Market diffs at the sweeps
    expect(d.account).toMatchObject({ status: 2, outcome: 2 });
    const hb = Q.hitBoard(app.q, { class: 'ladder' });
    expect(hb.boards).toHaveLength(1);
    expect(hb.boards[0]).toMatchObject({ symbol: 'BTC', endTs: Number(f.rungs[1].endTs) });
  });

  it('Market diffs: pool price and z from the WASM engine while live, resolved at the end', () => {
    const rows = app.store.all<{ pool_price: number | null; pool_z: number | null; resolved: number; slot: number }>(
      'SELECT pool_price, pool_z, resolved, slot FROM market_snapshots WHERE market = ? ORDER BY slot',
      f.rungs[0].market,
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0].pool_price).toBeGreaterThan(0.01);
    expect(rows[0].pool_price).toBeLessThan(0.35);
    expect(rows.at(-1)!.resolved).toBe(1);
  });

  it('pm-AMM swaps: attributed to the user, split fee-paying vs fee-free and outside vs team', () => {
    const s = app.store;
    const sw = s.all<{ context: string; wallet: string; direction: number; fee_paying: number; usdc_volume: number | null; dao_fee: number; creator_fee: number; signer: string; caller: string | null }>(
      'SELECT * FROM swaps ORDER BY slot, outer_index',
    );
    expect(sw.map((x) => x.context)).toEqual(['buy_claim', 'buy_claim', 'buy_claim', 'buy_claim', 'reanchor', 'sell_back', 'buy_claim']);
    for (const x of sw.filter((y) => y.context === 'buy_claim')) {
      expect(x.caller).toBe(f.ids.claims); // an inner CPI from buy_claim…
      expect(x.wallet).toBe(x.signer); // …attributed to the buyer who signed it
      expect([x.direction, x.fee_paying]).toEqual([0, 1]);
    }
    const sell = sw.find((x) => x.context === 'sell_back')!;
    expect(sell.wallet).toBe(label('buy_claim A (outside, pending accrual)').owner);
    expect(sell.signer).toBe(f.rungs[0].escrow);
    expect(sell.direction).toBe(2);
    const sold = Q.claimDetail(app.q, label('buy_claim A (outside, pending accrual)').claim)!;
    expect(sell.usdc_volume).toBe(sold.sold!.usdcOut + sell.dao_fee + sell.creator_fee); // gross = net + 2 %
    const re = sw.find((x) => x.context === 'reanchor')!;
    expect([re.direction, re.fee_paying, re.dao_fee, re.creator_fee, re.wallet]).toEqual([4, 0, 0, 0, ctx.keys.vaultAuthority]);
    const vol = Q.volume(app.q);
    // b1, b3 (buy + sell), b5 and b4; the team wallet is not outside
    expect(vol.totals.outside_wallets).toBe(4);
    const rows = vol.rows as { fee_class: string; wallet_class: string; swaps: number }[];
    expect(rows.filter((r) => r.wallet_class === 'team').reduce((a, r) => a + r.swaps, 0)).toBe(1);
    expect(rows.filter((r) => r.fee_class === 'fee_free').map((r) => r.wallet_class)).toEqual(['protocol']);
  });

  it('fee flows reconcile with the DAO and creator token accounts', () => {
    const fees = Object.fromEntries(Q.fees(app.q).byKind.map((x) => [x.kind, BigInt(x.amount)]));
    const dao = tokenAmount(imageAt(ctx.keys.daoUsdc, 'last')) - tokenAmount(imageAt(ctx.keys.daoUsdc, 'first'));
    expect(fees.pm_dao).toBe(dao);
    const creator = tokenAmount(imageAt(ctx.keys.creatorUsdc, 'last')) - tokenAmount(imageAt(ctx.keys.creatorUsdc, 'first'));
    expect(fees.pm_creator - fees.creator_forwarded).toBe(creator);
    // the forwarded creator fees were swept 40/25/15/20 (I6)
    expect(fees.swept_total).toBe(fees.creator_forwarded);
    expect(fees.swept_reserve + fees.swept_bounty + fees.swept_captains + fees.swept_treasury).toBe(fees.swept_total);
  });

  it('vault books: event-derived flows reconcile with the reserve and the Vault account', () => {
    const v = Q.vault(app.q);
    expect(v.reconcile).not.toBeNull();
    expect(v.reconcile!.unexplained).toBe(0);
    expect(v.reconcile!.reserveChangeFromEvents).toBe(v.reconcile!.reserveChangeOnChain);
    for (const [k, b] of Object.entries(v.books!)) expect((b as { match: boolean }).match, k).toBe(true);
    // the end state equals the Vault account the recorder read last
    const onchain = vaultGen.getVaultDecoder().decode(Uint8Array.from(Buffer.from(f.finalAccounts.vault!.data, 'base64')));
    expect(BigInt(v.lockedTotal!)).toBe(onchain.lockedTotal);
    expect(v.lockedTotal).toBe(0);
    expect(v.coverageAlarm).toBe(false);
    expect(BigInt(v.reserveUsdc!)).toBe(tokenAmount(imageAt(ctx.keys.reserve, 'last')));
  });

  it('calibration: predicted 2·D*·m vs realized touches', () => {
    const cal = calibrationReport(app.store, f.head.time);
    expect(cal.claims).toBe(5);
    expect(cal.resolved).toBe(5);
    const byClaim = new Map(
      (
        app.store.all('SELECT claim FROM claims') as { claim: string }[]
      ).map((c) => [c.claim, c]),
    );
    expect(byClaim.size).toBe(5);
    // b1, team, b3 (sold, but the rung touched after it was armed) touched; b4 (armed after the print) and b5 (rung B) not
    expect(cal.touched).toBe(3);
    const n = cal.buckets.reduce((a, b) => a + b.n, 0);
    expect(n).toBe(5);
    for (const b of cal.buckets) if (b.n) expect(b.meanPredicted).toBeGreaterThan(0);
    const c1 = Q.claimDetail(app.q, label('buy_claim A (outside, same second as seed)').claim)!;
    expect(c1.historicalOdds).toBeCloseTo((2 * c1.dstarBps * c1.pathMultE4) / 1e8, 12);
    expect(cal.brier).toBeGreaterThan(0);
    expect(cal.lossRatio).toBeGreaterThan(1); // two $100 payouts on a few dollars of premium
  });

  it('volatility samples, the breaker, and the dashboard roll-up', () => {
    const d = Q.dashboard(app.q);
    expect(d.claims).toMatchObject({ total: 5, byStatus: { open: 0, paid: 2, expired: 2, sold: 1 }, closed: 1, outsideBuyers: 4, teamBuyers: 1, outsideClaims: 4 });
    expect(d.claims.paidCover).toBe(200_000_000);
    expect(d.rungs).toMatchObject({ total: 2, cover: 1, ladder: 1, touched: 1 });
    expect(d.breakers).toHaveLength(1);
    expect(d.pmAmm.outside_wallets).toBe(4);
    expect(d.latency.n).toBe(2);
    expect(app.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM vol_samples')!.n).toBe(3);
  });

  it('a chain with no Airbag activity yields empty read models, not errors', async () => {
    const empty = await createApp(loadConfig({}, { dbPath: ':memory:', ids: f.ids as never }), { rpc: new FixtureChain([]), engine, now: () => f.head.time });
    const st = await empty.indexer.cycle({ forceAccounts: true });
    expect(st.errors).toEqual([]);
    expect(Q.dashboard(empty.q).claims.total).toBe(0);
    expect(Q.vault(empty.q).reconcile).toBeNull();
    empty.close();
  });

  it('the fixture was recorded from the VM (sanity)', () => {
    expect(f.about).toMatch(/LiteSVM/);
    expect(chain.calls.getTransaction).toBe(f.transactions.length);
  });
});
