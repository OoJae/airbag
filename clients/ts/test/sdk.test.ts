// Offline checks of the SDK surface: constants against the Rust ids, generated
// clients against the IDLs, decoders against a real VM transaction, the table
// lookup (P1-L4), and the packet guard on built transactions.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Address, generateKeyPairSigner } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import * as C from '../src/constants.js';
import {
  CLASS_WINDOW_MAX_S,
  airbagContext,
  anchorSmile,
  bucketRange,
  buyFutureSkewS,
  buyClaimTx,
  claimPda,
  decodeEvents,
  decodeMarketState,
  decodePmAmmSwaps,
  encodeMarketState,
  eventAddonBps,
  eventLockActive,
  fxFromDecimal,
  fxFromE4,
  fxToDecimal,
  fxToNumber,
  entryInSalesBand,
  gateEntry,
  premiumAltClass,
  kBucket,
  loadAirbagEngine,
  marketAfterInitialize,
  pmAmm,
  rungAltAddresses,
  rungClass,
  rungKeys,
  saleWindow,
  signAndEncode,
  tableEntry,
  transactionSize,
} from '../src/index.js';
import type { TablesParams } from '../src/generated/rungs/types/index.js';

const repo = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, repo), 'utf8');

describe('constants', () => {
  it('equal crates/airbag_guard/src/ids.rs', () => {
    const ids = read('crates/airbag_guard/src/ids.rs');
    const rust = new Map<string, string>();
    for (const m of ids.matchAll(/pub const (\w+): Key = b58\("(\w+)"\)/g)) rust.set(m[1], m[2]);
    for (const m of ids.matchAll(/pub const (\w+_ID_STR): &str = "(\w+)"/g)) rust.set(m[1], m[2]);
    for (const m of ids.matchAll(/pub const (FEED_\w+): \[u8; 32\] =\s*hex32\("(\w+)"\)/g)) rust.set(m[1], m[2]);
    const pairs: [unknown, string][] = [
      [C.PLACEHOLDER_IDS.rungs, 'AIRBAG_RUNGS_ID_STR'],
      [C.PLACEHOLDER_IDS.vault, 'AIRBAG_VAULT_ID_STR'],
      [C.PLACEHOLDER_IDS.claims, 'AIRBAG_CLAIMS_ID_STR'],
      [C.TOKEN_PROGRAM, 'TOKEN_PROGRAM_ID'],
      [C.ASSOCIATED_TOKEN_PROGRAM, 'ASSOCIATED_TOKEN_PROGRAM_ID'],
      [C.BPF_LOADER_UPGRADEABLE, 'BPF_LOADER_UPGRADEABLE_ID'],
      [C.SYSVAR_INSTRUCTIONS, 'SYSVAR_INSTRUCTIONS_ID'],
      [C.TOKEN_METADATA_PROGRAM, 'TOKEN_METADATA_PROGRAM_ID'],
      [C.USDC_MINT, 'USDC_MINT_MAINNET'],
      [C.PM_AMM_PROGRAM, 'PM_AMM_PROGRAM_ID'],
      [C.PM_AMM_PROGRAM_DATA, 'PM_AMM_PROGRAM_DATA'],
      [C.PM_AMM_PROTOCOL_DAO, 'PM_AMM_PROTOCOL_DAO'],
      [C.PM_AMM_DAO_USDC_ATA, 'PM_AMM_DAO_USDC_ATA_MAINNET'],
      [C.PYTH_RECEIVER_CORE, 'PYTH_RECEIVER_CORE'],
      [C.PYTH_RECEIVER_CORE_PROGRAM_DATA, 'PYTH_RECEIVER_CORE_PROGRAM_DATA'],
      [C.PYTH_RECEIVER_PRO, 'PYTH_RECEIVER_PRO'],
      [C.PYTH_RECEIVER_PRO_PROGRAM_DATA, 'PYTH_RECEIVER_PRO_PROGRAM_DATA'],
      [C.PYTH_WORMHOLE_CORE, 'PYTH_WORMHOLE_CORE'],
      [C.PYTH_WORMHOLE_CORE_PROGRAM_DATA, 'PYTH_WORMHOLE_CORE_PROGRAM_DATA'],
      [C.PYTH_WORMHOLE_PRO, 'PYTH_WORMHOLE_PRO'],
      [C.PYTH_WORMHOLE_PRO_PROGRAM_DATA, 'PYTH_WORMHOLE_PRO_PROGRAM_DATA'],
      [C.PYTH_PUSH_ORACLE_CORE, 'PYTH_PUSH_ORACLE_CORE'],
      [C.PYTH_PUSH_ORACLE_PRO, 'PYTH_PUSH_ORACLE_PRO'],
      [C.FEED_IDS.BTC, 'FEED_BTC_USD'],
      [C.FEED_IDS.ETH, 'FEED_ETH_USD'],
      [C.FEED_IDS.SOL, 'FEED_SOL_USD'],
      [C.CHAINLINK_VERIFIER, 'CHAINLINK_VERIFIER'],
      [C.CHAINLINK_VERIFIER_PROGRAM_DATA, 'CHAINLINK_VERIFIER_PROGRAM_DATA'],
      [C.CHAINLINK_VERIFIER_ACCOUNT, 'CHAINLINK_VERIFIER_ACCOUNT'],
      [C.CHAINLINK_ACCESS_CONTROLLER, 'CHAINLINK_ACCESS_CONTROLLER'],
      [C.PHOENIX_PROGRAM, 'PHOENIX_PROGRAM_ID'],
      [C.HAWKEYE_PROGRAM, 'HAWKEYE_PROGRAM_ID'],
      [C.HAWKEYE_PROGRAM_DATA, 'HAWKEYE_PROGRAM_DATA'],
      [C.FLIGHT_PROGRAM, 'FLIGHT_PROGRAM_ID'],
      [C.EMBER_PROGRAM, 'EMBER_PROGRAM_ID'],
      [C.PHOENIX_USDC_MINT, 'PHOENIX_USDC_MINT'],
    ];
    for (const [ts, name] of pairs) expect(ts, name).toBe(rust.get(name));
    expect(C.PM_AMM_DEPLOY_SLOT).toBe(BigInt(/PM_AMM_DEPLOY_SLOT: u64 = ([\d_]+)/.exec(ids)![1].replace(/_/g, '')));
  });

  it('match the IDLs the generated clients came from', () => {
    const hashes = JSON.parse(read('clients/ts/src/generated/idl-hashes.json')) as Record<string, string>;
    for (const [f, h] of Object.entries(hashes)) expect(createHash('sha256').update(readFileSync(new URL(`idls/${f}`, repo))).digest('hex'), f).toBe(h);
    const rungsIdl = JSON.parse(read('idls/airbag_rungs.json'));
    expect(rungsIdl.address).toBe(C.PLACEHOLDER_IDS.rungs);
    expect(rungsIdl.errors.find((e: { code: number }) => e.code === 6038).name).toBe('FixingFeedMismatch');
  });
});

describe('decoders on a VM-executed buy_claim (test/fixtures/vm_buy_claim_tx.json)', () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/vm_buy_claim_tx.json', import.meta.url), 'utf8'));

  it('decodes the Anchor events of every program in emission order', () => {
    const ev = decodeEvents(f.tx.meta.logMessages);
    expect(ev.map((e) => `${e.program}.${e.name}`)).toEqual(['vault.ReserveLocked', 'claims.ClaimBought']);
    const bought = ev[1].data as { premium: bigint; cover: bigint; owner: Address };
    expect([bought.premium, bought.cover, bought.owner]).toEqual([BigInt(f.premium), BigInt(f.cover), f.buyer]);
  });

  it('finds the user-signed pm-AMM swap among the inner instructions', () => {
    const [s] = decodePmAmmSwaps(f.tx);
    expect(s).toMatchObject({ outerProgram: f.claimsProgram, caller: f.claimsProgram, signer: f.buyer, market: f.market, direction: 0, amountIn: BigInt(f.amountIn), stackHeight: 2 });
  });
});

describe('pm-AMM Market image', () => {
  it('hand decoder and Codama decoder agree; encode round-trips', () => {
    const m = { ...marketAfterInitialize(42n, 1_795_046_400n, 1_795_050_000n, 450), lZero: 123n << 48n, reserveYes: 7n << 60n, reserveNo: 9n << 60n, totalLpShares: 5n << 50n, name: 'rung', resolved: true, winningSide: 2 };
    const img = encodeMarketState(m);
    expect(img.length).toBe(443);
    expect(decodeMarketState(img)).toEqual(m);
    const c = pmAmm.getMarketDecoder().decode(img) as unknown as Record<string, unknown>;
    expect([c.marketId, c.startTs, c.endTs, c.initialPriceBps, c.resolved, c.winningSide]).toEqual([42n, m.startTs, m.endTs, 450, true, 2]);
  });
});

describe('fixed point', () => {
  it('converts like I80F48', () => {
    expect(fxFromDecimal('0.05')).toBe(14_073_748_835_533n);
    expect(fxToDecimal(fxFromDecimal('1.25'), 4)).toBe('1.2500');
    expect(fxFromE4(12_500)).toBe((12_500n << 48n) / 10_000n);
    expect(fxToNumber(fxFromDecimal('-3.5'))).toBe(-3.5);
  });
});

describe('table lookup (rungs logic::table_entry, format v2)', () => {
  const bounds = [3_600n, 86_400n, 604_800n, 34_560_000n];
  it('takes the neighbouring horizon bucket within the margin of a boundary', () => {
    expect(bucketRange(3_000n, bounds, 1_000)).toEqual([0, 0]); // 600 s below 3,600: outside the 360 s margin
    expect(bucketRange(3_500n, bounds, 1_000)).toEqual([0, 1]);
    expect(bucketRange(3_700n, bounds, 1_000)).toEqual([0, 1]);
    expect(bucketRange(50_000n, bounds, 1_000)).toEqual([1, 1]);
    expect(bucketRange(99_999_999n, bounds, 1_000)).toEqual([3, 3]);
  });

  it('derives the class from end_ts (Monday 00:00 UTC) and the window (≤ 8 d, V2.16), and buckets k', () => {
    for (const monday of [1_795_996_800n, 1_798_416_000n, 1_799_020_800n]) {
      const fri = monday - 52n * 3_600n;
      expect([rungClass(monday - 1n, fri), rungClass(monday, fri), rungClass(monday + 1n, fri)]).toEqual([0, 1, 0]);
      expect([rungClass(monday, monday - 691_200n), rungClass(monday, monday - 691_201n)]).toEqual([1, 0]);
    }
    expect(rungClass(1_798_761_600n, 1_798_761_600n - 86_400n)).toBe(0); // the year-end Friday
    expect(rungClass(345_600n - 604_800n, 345_600n - 2n * 604_800n)).toBe(1); // before the epoch too
    expect(CLASS_WINDOW_MAX_S).toBe(691_200n);
    expect([buyFutureSkewS({ maxFutureSkewS: 5n }), buyFutureSkewS({ maxFutureSkewS: 1n })]).toEqual([2n, 1n]);
    const kb = [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535];
    expect([kBucket(0n, kb), kBucket(5_000n, kb), kBucket(5_001n, kb), kBucket(65_536n, kb), kBucket(2n ** 64n - 1n, kb)]).toEqual([0, 0, 1, 7, 7]);
  });

  it('prices at the dearer entry over the k range and the class, and reads events', () => {
    const grid = (v: number) => [0, 1, 2, 3].map(() => [0, 1].map(() => [0, 1].map(() => bounds.map(() => Array<number>(8).fill(v)))));
    const t: TablesParams = {
      ewmaHalfLifeS: 21_600n,
      horizonBoundsS: bounds,
      kBoundsE4: [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535],
      pathMultE4: grid(10_000),
      smileE4: grid(10_000),
      marginBps: 3_000,
      gasUsdc: 100_000n,
      maxDzE4: 1_000,
      events: [{ ts: 1_000_000n, assetMask: 0b10, addonBps: 150 }],
      bucketMarginBps: 1_000,
      kMarginLpBps: 25,
      kNodesE4: [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670],
      hNodesS: [1_800, 43_200, 345_600, 2_592_000],
      anchorSmileE4: grid(10_000),
    };
    t.pathMultE4[1][0][0][1][1] = 13_000; // BTC other down, 1 h–1 d, k 0.5–0.75
    t.smileE4[1][0][0][0][2] = 12_000; // BTC other down, ≤ 1 h, k 0.75–1.0
    t.pathMultE4[1][1][0][1][1] = 19_000; // the to-Monday class, same cell
    // horizon margin (3,500 s: buckets 0–1) × k range across 7,500 (buckets 1–2)
    expect(tableEntry(t, 1, 0, 0, 3_500n, 7_450n, 7_550n)).toEqual({ pathMultE4: 13_000, smileE4: 12_000 });
    expect(tableEntry(t, 1, 1, 0, 3_500n, 7_450n, 7_550n)).toEqual({ pathMultE4: 19_000, smileE4: 10_000 });
    expect(tableEntry(t, 1, 0, 0, 3_000n, 7_501n, 7_600n)).toEqual({ pathMultE4: 10_000, smileE4: 12_000 });
    expect(tableEntry(t, 1, 0, 0, 3_000n, 7_600n, 7_450n)).toEqual(tableEntry(t, 1, 0, 0, 3_000n, 7_450n, 7_600n));
    expect(tableEntry(t, 1, 0, 0, 3_000n, 200n, 300n)).toEqual({ pathMultE4: 10_000, smileE4: 10_000 });
    expect(tableEntry(t, 9, 0, 0, 1n, 1n, 1n)).toBeNull();
    expect(tableEntry(t, 1, 2, 0, 1n, 1n, 1n)).toBeNull();
    expect([eventAddonBps(t, 1, 999_000n, 1_000_100n), eventAddonBps(t, 0, 999_000n, 1_000_100n)]).toEqual([150, 0]);
    expect([eventLockActive(t, 1, 1_000_299n, 300n), eventLockActive(t, 1, 1_000_301n, 300n)]).toEqual([true, false]);
    expect(saleWindow(100n, 700n, { minTimeToExpiryS: 600n, finalLockS: 300n }, false)).toBe('open');
    expect(saleWindow(101n, 700n, { minTimeToExpiryS: 600n, finalLockS: 300n }, false)).toBe('too-late');
    // the anchor smile (logic::anchor_smile, V2.12): exact at the nodes, bilinear between,
    // flat beyond, rounded half up
    t.anchorSmileE4[1][0][1] = [0, 1, 2, 3].map((h) => [0, 1, 2, 3, 4, 5, 6, 7].map((k) => 9_000 + 100 * k + 1_000 * h));
    const a = (tau: bigint, k: bigint) => anchorSmile(t, 1, 0, 1, tau, k);
    expect([a(1_800n, 3_600n), a(43_200n, 21_670n), a(0n, 0n), a(10n ** 12n, 2n ** 64n - 1n)]).toEqual([9_000, 10_700, 9_000, 12_700]);
    expect([a(1_800n, 4_885n), a(1_800n, 3_600n + 857n)]).toEqual([9_050, 9_033]);
    expect(a((43_200n + 345_600n) / 2n, 9_946n)).toBe(10_750);
    t.anchorSmileE4[1][0][1][0][1] = 9_001;
    expect([a(1_800n, 3_600n + 1_285n), a(1_800n, 3_600n + 1_284n)]).toEqual([9_001, 9_000]);
    expect(anchorSmile(t, 4, 0, 0, 1n, 1n)).toBeNull();
  });
});

/** tables/launch-v2.json `params` (JSON numbers) as the generated `TablesParams`. */
function launchV2(): TablesParams {
  const p = JSON.parse(read('tables/launch-v2.json')).params;
  return {
    ...p,
    ewmaHalfLifeS: BigInt(p.ewmaHalfLifeS),
    horizonBoundsS: p.horizonBoundsS.map(BigInt),
    gasUsdc: BigInt(p.gasUsdc),
    events: p.events.map((e: { ts: number; assetMask: number; addonBps: number }) => ({ ...e, ts: BigInt(e.ts) })),
  };
}

describe('format-v2 golden vectors (tables/launch-v2.golden.json, docs/TABLES.md V2.8)', () => {
  it('reproduces every case: class, k keys, ranges, entry, σ_eff, D*, anchor smile, anchor D* and z, up refusal', async () => {
    const engine = await loadAirbagEngine();
    const t = launchV2();
    const doc = JSON.parse(read('tables/launch-v2.golden.json'));
    expect(doc.cases).toHaveLength(19);
    for (const c of doc.cases) {
      const i = c.inputs;
      const e = c.expected;
      const rung = { asset: i.asset, direction: i.direction, barrierE8: BigInt(i.barrier_e8), endTs: BigInt(i.end_ts), createdAt: BigInt(i.created_at) };
      const print = { price: BigInt(i.price), exponent: i.exponent };
      const now = BigInt(i.now);
      const g = gateEntry(engine, t, rung, print, BigInt(i.var_bits), now)!;
      const tau = rung.endTs - now;
      expect(tau, c.name).toBe(BigInt(e.tau_s));
      // the frozen class's entry; V2.19 S1: the premium entry is the dearer of it and the to-Monday one
      const f = tableEntry(t, rung.asset, g.cls, rung.direction, rung.endTs - now, g.kLoE4, g.kHiE4)!;
      expect({ cls: g.cls, k: [g.kE4, g.kLoE4, g.kHiE4], m: f.pathMultE4, s: f.smileE4 }, c.name).toEqual({
        cls: e.class,
        k: [BigInt(e.k_e4), BigInt(e.k_lo_e4), BigInt(e.k_hi_e4)],
        m: e.m_e4,
        s: e.s_e4,
      });
      expect({ mCls: g.premiumMCls, floorCls: g.premiumFloorCls, m: g.pathMultE4, s: g.smileE4, dstar: g.dstar, bps: g.dstarBps }, c.name).toEqual({
        mCls: e.premium_m_class,
        floorCls: e.premium_floor_class,
        m: e.premium_m_e4,
        s: e.premium_s_e4,
        dstar: BigInt(e.premium_dstar_bits),
        bps: BigInt(e.premium_dstar_bps),
      });
      expect(g.alt && [g.alt.pathMultE4, g.alt.smileE4, g.alt.dstar], c.name).toEqual(e.alt_m_e4 === null ? null : [e.alt_m_e4, e.alt_s_e4, BigInt(e.dstar_alt_bits)]);
      expect(premiumAltClass(g.cls, rung.endTs, rung.endTs - now, t.bucketMarginBps), c.name).toBe(e.premium_alt_class);
      expect(!g.upRefused && entryInSalesBand(g, { minDstarBps: 100n, maxDstarBps: 3_500n }), c.name).toBe(e.sellable);
      expect(bucketRange(tau, t.horizonBoundsS, t.bucketMarginBps), c.name).toEqual(e.horizon_range);
      expect([kBucket(g.kLoE4, t.kBoundsE4), kBucket(g.kHiE4, t.kBoundsE4)], c.name).toEqual(e.k_range);
      expect(engine.sigmaEff(BigInt(i.var_bits), f.smileE4), c.name).toBe(BigInt(e.sigma_eff_bits));
      const d = engine.gateDstar(rung.direction, print.price, print.exponent, rung.barrierE8, BigInt(i.var_bits), f.smileE4, tau);
      expect({ dstar: d.dstar, bps: d.dstarBps }, c.name).toEqual({ dstar: BigInt(e.dstar_bits), bps: BigInt(e.dstar_bps) });
      // V2.12: the pool anchor prices at the anchor smile of the print's own k
      const da = engine.gateDstar(rung.direction, print.price, print.exponent, rung.barrierE8, BigInt(i.var_bits), g.sAnchorE4, tau);
      expect({ s: g.sAnchorE4, sigma: engine.sigmaEff(BigInt(i.var_bits), g.sAnchorE4), dstar: da.dstar, bps: da.dstarBps, z: da.anchorZ }, c.name).toEqual({
        s: e.s_anchor_e4,
        sigma: BigInt(e.sigma_anchor_bits),
        dstar: BigInt(e.dstar_anchor_bits),
        bps: BigInt(e.dstar_anchor_bps),
        z: BigInt(e.anchor_z_bits),
      });
      // V2.15
      expect(g.upRefused, c.name).toBe(e.up_smile_refused);
    }
  });
});

describe('transaction sizing', () => {
  it('a buy fits a packet only through the rung ALT (CU_TABLE §6.3)', async () => {
    const engine = await loadAirbagEngine();
    expect(engine).toBeDefined();
    const ctx = await airbagContext();
    const rk = await rungKeys(ctx.ids, { asset: C.ASSET.BTC, direction: 0, barrierE8: 6_200_000_000_000n, endTs: 1_795_134_600n, marketId: 77n });
    const buyer = await generateKeyPairSigner();
    const claim = await claimPda(ctx.ids, rk.rung, buyer.address, 1n);
    const alt = '11111111111111111111111111111112' as Address;
    const base = {
      ctx,
      buyer,
      rk,
      claim,
      args: { cover: 100_000_000n, nonce: 1n, amountIn: 1n, maxPremium: 2n },
      print: { priceUpdate: rk.fixing },
      lifetime: { blockhash: '11111111111111111111111111111111' as never, lastValidBlockHeight: 0n },
    };
    const withAlt = await buyClaimTx({ ...base, rungAlt: { [alt]: rungAltAddresses(ctx, rk) } });
    const noAlt = await buyClaimTx({ ...base, rungAlt: {} });
    expect(transactionSize(withAlt)).toBe(503); // the VM-measured size (CU_TABLE §4)
    expect(transactionSize(noAlt)).toBeGreaterThan(C.PACKET_DATA_SIZE);
    await expect(signAndEncode(noAlt)).rejects.toThrow(/packet limit/);
    expect((await signAndEncode(withAlt)).size).toBe(503);
  });
});
