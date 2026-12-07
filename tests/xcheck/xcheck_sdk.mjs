// docs/TABLES.md V2.19 C4: the dist-SDK side of the format-v2 cross-check (tests/xcheck/xcheck.py).
// The same cases and the same Borsh TablesParams bytes as the Rust side (tests/xcheck/src/main.rs),
// decoded with the SDK's generated codec, through the SDK's gate exactly as the app, the factory and
// the CLI call it: gateEntry (keys and premium entry through the WASM engine, class, lookups and the
// anchor smile in TS), plus bucketRange / kBucket / tableEntry / premiumAltClass / entryInSalesBand and
// the anchor D* and z (engine.gateDstar at the anchor smile).
//   node tests/xcheck/xcheck_sdk.mjs <input.json>  ->  stdout: {"results": [common | ["err", msg], ...]}
// `common` has the layout of the Rust side's (see src/main.rs).
import { readFileSync } from 'node:fs';

const sdk = await import(new URL('../../clients/ts/dist/index.js', import.meta.url).href);
const engine = await sdk.loadAirbagEngine();
const req = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
const bytes = Uint8Array.from(Buffer.from(req.tables_borsh_hex, 'hex'));
const t = sdk.rungs.getTablesParamsDecoder().decode(bytes);
const policy = { minDstarBps: BigInt(req.min_dstar_bps), maxDstarBps: BigInt(req.max_dstar_bps) };

const out = [];
for (const [asset, direction, price, exponent, barrierE8, varBits, now, endTs, createdAt] of req.cases) {
  try {
    const rung = { asset, direction, barrierE8: BigInt(barrierE8), endTs: BigInt(endTs), createdAt: BigInt(createdAt) };
    const print = { price: BigInt(price), exponent };
    const tau = rung.endTs - BigInt(now);
    const g = sdk.gateEntry(engine, t, rung, print, BigInt(varBits), BigInt(now));
    if (!g) {
      out.push(['err', 'gateEntry: null']);
      continue;
    }
    const [h0, h1] = sdk.bucketRange(tau > 0n ? tau : 0n, t.horizonBoundsS, t.bucketMarginBps);
    const b0 = sdk.kBucket(g.kLoE4, t.kBoundsE4);
    const b1 = sdk.kBucket(g.kHiE4, t.kBoundsE4);
    const f = sdk.tableEntry(t, asset, g.cls, direction, tau, g.kLoE4, g.kHiE4);
    const altCls = sdk.premiumAltClass(g.cls, rung.endTs, tau, t.bucketMarginBps);
    const ga = engine.gateDstar(direction, print.price, exponent, rung.barrierE8, BigInt(varBits), g.sAnchorE4, tau);
    out.push([
      g.cls,
      Number(tau),
      g.kE4.toString(),
      g.kLoE4.toString(),
      g.kHiE4.toString(),
      h0,
      h1,
      b0,
      b1,
      f.pathMultE4,
      f.smileE4,
      altCls ?? -1,
      g.alt ? g.alt.pathMultE4 : -1,
      g.alt ? g.alt.smileE4 : -1,
      g.premiumMCls !== g.cls,
      g.premiumFloorCls !== g.cls,
      g.pathMultE4,
      g.smileE4,
      g.upRefused,
      g.dstar.toString(),
      g.dstarBps.toString(),
      g.dstarLo.toString(),
      g.dstarHi.toString(),
      g.alt ? g.alt.dstar.toString() : '',
      sdk.entryInSalesBand(g, policy),
      g.sAnchorE4,
      ga.dstar.toString(),
      ga.anchorZ.toString(),
    ]);
  } catch (e) {
    out.push(['err', String(e?.message ?? e).slice(0, 200)]);
  }
}
process.stdout.write(JSON.stringify({ results: out }) + '\n');
