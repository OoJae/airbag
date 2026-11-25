// Engine side of research/calibration/diff_v2.py: the format-v2 lookup through the SDK and the WASM
// quote engine (clients/ts/dist, read-only), exactly as buy_claim computes it: keys (engine.tableKeys),
// class (rungClass with the 8 d window), entry (tableEntry over [k_lo, k_hi] and the horizon margin),
// premium D* (gateDstar at the entry's s), the anchor smile (anchorSmile at k_e4) and its D*, and the
// up-smile refusal (engine.upSmileRefused).
// stdin: {"tables": <params JSON>, "points": [[asset, dir, price_e8, barrier_e8, var_bits, now, end_ts, created_at], ...]}
// stdout: one JSON array, per point [cls, k_e4, k_lo_e4, k_hi_e4, h0, h1, b0, b1, m_e4, s_e4, dstar_bits,
//   s_anchor_e4, dstar_anchor_bits, up_refused] (bigints as strings)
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
const out = [];
for (const [asset, dir, price, barrier, varBits, now, endTs, createdAt] of req.points) {
  const tau = BigInt(endTs) - BigInt(now);
  const k = engine.tableKeys(BigInt(price), -8, BigInt(barrier), BigInt(varBits), tau, t.kMarginLpBps);
  const cls = sdk.rungClass(BigInt(endTs), BigInt(createdAt));
  const [h0, h1] = sdk.bucketRange(tau, t.horizonBoundsS, t.bucketMarginBps);
  const b0 = sdk.kBucket(k.kLoE4, t.kBoundsE4);
  const b1 = sdk.kBucket(k.kHiE4, t.kBoundsE4);
  const e = sdk.tableEntry(t, asset, cls, dir, tau, k.kLoE4, k.kHiE4);
  const g = engine.gateDstar(dir, BigInt(price), -8, BigInt(barrier), BigInt(varBits), e.smileE4, tau);
  const sa = sdk.anchorSmile(t, asset, cls, dir, tau, k.kE4);
  const ga = engine.gateDstar(dir, BigInt(price), -8, BigInt(barrier), BigInt(varBits), sa, tau);
  const up = engine.upSmileRefused(dir, BigInt(price), -8, BigInt(barrier), BigInt(varBits), tau, t.kMarginLpBps, e.smileE4);
  out.push([cls, k.kE4.toString(), k.kLoE4.toString(), k.kHiE4.toString(), h0, h1, b0, b1, e.pathMultE4, e.smileE4, g.dstar.toString(), sa, ga.dstar.toString(), up]);
}
process.stdout.write(JSON.stringify(out) + '\n');
