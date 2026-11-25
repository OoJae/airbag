// Golden-vector helper for research/calibration/golden_v2.py: the CURRENT quote engine (the WASM
// build of airbag_math / airbag_guard, clients/ts/dist; read-only) computes var_bits from a sigma and
// the gate's D* bits.  D* in format v2 is computed exactly as today, so these bits are what the
// phase-2 Rust, WASM and TS implementations must reproduce.
// stdin: {"op": "var", "sigmaBps": ["4200", ...]} | {"op": "dstar", "cases": [{direction, price, exponent, barrierE8, varBits, smileE4, tau}]}
// stdout: JSON with every bigint as a decimal string.
import { readFileSync } from 'node:fs';

const sdk = await import(new URL('../../clients/ts/dist/index.js', import.meta.url).href);
const engine = await sdk.loadAirbagEngine();
const req = JSON.parse(readFileSync(0, 'utf8'));
let out;
if (req.op === 'var') {
  out = req.sigmaBps.map((s) => engine.varBitsFromSigmaBps(BigInt(s)).toString());
} else if (req.op === 'dstar') {
  out = req.cases.map((c) => {
    const g = engine.gateDstar(c.direction, BigInt(c.price), c.exponent, BigInt(c.barrierE8), BigInt(c.varBits), c.smileE4, BigInt(c.tau));
    const sig = engine.sigmaEff(BigInt(c.varBits), c.smileE4);
    return { dstarBits: g.dstar.toString(), dstarBps: g.dstarBps.toString(), anchorZBits: g.anchorZ.toString(), sigmaEffBits: sig.toString() };
  });
} else throw new Error(`unknown op ${req.op}`);
process.stdout.write(JSON.stringify(out) + '\n');
