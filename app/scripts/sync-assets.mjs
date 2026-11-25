// Copies the SDK's bit-exact quote engine (clients/ts/wasm/airbag_wasm.wasm) into public/wasm so
// the static export serves it, and checks both browser WASM modules against their manifests
// (sha256). Runs before dev, build and test; it never compiles anything.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pub = fileURLToPath(new URL('../public/wasm/', import.meta.url));
const sdkWasm = fileURLToPath(new URL('../../clients/ts/wasm/', import.meta.url));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

const engine = JSON.parse(readFileSync(`${sdkWasm}manifest.json`, 'utf8'));
const src = `${sdkWasm}${engine.file}`;
if (sha(src) !== engine.sha256) throw new Error(`clients/ts/wasm/${engine.file} does not match its manifest`);
const dst = `${pub}airbag_wasm.wasm`;
if (!existsSync(dst) || sha(dst) !== engine.sha256) copyFileSync(src, dst);
// The browser loader (lib/chain/engine.ts) checks the module it fetched against this sha256.
const engineJson = `${pub}engine.json`;
const want = JSON.stringify({ file: 'airbag_wasm.wasm', sha256: engine.sha256, bytes: engine.bytes, abi_version: engine.abi_version, source: 'clients/ts/wasm (crates/airbag_wasm)' }, null, 2) + '\n';
if (!existsSync(engineJson) || readFileSync(engineJson, 'utf8') !== want) writeFileSync(engineJson, want);

const verifier = JSON.parse(readFileSync(`${pub}verifier.json`, 'utf8'));
if (verifier.available) {
  const v = `${pub}airbag_verify.wasm`;
  if (!existsSync(v) || sha(v) !== verifier.sha256) throw new Error('public/wasm/airbag_verify.wasm is missing or does not match verifier.json (run pnpm build:verifier)');
}
console.log(`wasm assets ok: quote engine ${engine.sha256.slice(0, 12)}…, verifier ${verifier.available ? verifier.sha256.slice(0, 12) + '…' : 'not bundled'}`);
