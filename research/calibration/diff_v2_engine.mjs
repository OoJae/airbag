// Engine side of research/calibration/diff_v2.py: the format-v2 gate through the SDK and the WASM
// quote engine (clients/ts/dist, read-only), exactly as buy_claim computes it: sdk.gateEntry (keys
// through engine.tableKeys, the class with its 8 d window, the frozen class's tableEntry, the V2.19 S1
// to-Monday alternative and the premium's M and floor (V2.20) through engine.premiumEntry, the up refusal at the larger
// s, the D* of each entry considered, the anchor smile at k_e4), the bucket ranges (bucketRange,
// kBucket), the frozen entry (tableEntry), the sales band on both entries (entryInSalesBand), and the
// anchor D* (gateDstar at the anchor smile).
// stdin: {"tables": <params JSON>, "band": [min_bps, max_bps], "points": [[asset, dir, price_e8, barrier_e8, var_bits, now, end_ts, created_at], ...]}
// stdout: one JSON array, per point [cls, [premium_m_cls, premium_floor_cls], k_e4, k_lo_e4, k_hi_e4, h0, h1, b0, b1, m_frozen, s_frozen,
//   m_alt, s_alt, m, s, dstar_bits, dstar_lo_bits, dstar_hi_bits, dstar_alt_bits, band_ok, s_anchor_e4,
//   dstar_anchor_bits, up_refused] (bigints as strings; -1 / "" without an S1 alternative)
import { readFileSync } from 'node:fs';

const sdk = await import(new URL('../../clients/ts/dist/index.js', import.meta.url).href);
const engine = await sdk.loadAirbagEngine();
const req = JSON.parse(readFileSync(0, 'utf8'));
const p = req.tables;
const t = {
  ...p,
  ewmaHalfLifeS: BigInt(p.ewmaHalfLifeS),
  horizonBoundsS: p.horizonBoundsS.map(BigInt),
  gasUsdc: BigInt(p.gasUsdc),
  events: p.events.map((e) => ({ ...e, ts: BigInt(e.ts) })),
};
const policy = { minDstarBps: BigInt(req.band[0]), maxDstarBps: BigInt(req.band[1]) };
const out = [];
for (const [asset, dir, price, barrier, varBits, now, endTs, createdAt] of req.points) {
  const tau = BigInt(endTs) - BigInt(now);
  const rung = { asset, direction: dir, barrierE8: BigInt(barrier), endTs: BigInt(endTs), createdAt: BigInt(createdAt) };
  const g = sdk.gateEntry(engine, t, rung, { price: BigInt(price), exponent: -8 }, BigInt(varBits), BigInt(now));
  const [h0, h1] = sdk.bucketRange(tau, t.horizonBoundsS, t.bucketMarginBps);
  const b0 = sdk.kBucket(g.kLoE4, t.kBoundsE4);
  const b1 = sdk.kBucket(g.kHiE4, t.kBoundsE4);
  const f = sdk.tableEntry(t, asset, g.cls, dir, tau, g.kLoE4, g.kHiE4);
  const ga = engine.gateDstar(dir, BigInt(price), -8, BigInt(barrier), BigInt(varBits), g.sAnchorE4, tau);
  out.push([
    g.cls, [g.premiumMCls, g.premiumFloorCls], g.kE4.toString(), g.kLoE4.toString(), g.kHiE4.toString(), h0, h1, b0, b1, f.pathMultE4, f.smileE4,
    g.alt ? g.alt.pathMultE4 : -1, g.alt ? g.alt.smileE4 : -1, g.pathMultE4, g.smileE4, g.dstar.toString(), g.dstarLo.toString(),
    g.dstarHi.toString(), g.alt ? g.alt.dstar.toString() : '', sdk.entryInSalesBand(g, policy), g.sAnchorE4, ga.dstar.toString(), g.upRefused,
  ]);
}
process.stdout.write(JSON.stringify(out) + '\n');
