// Builds app/verifier (the oracle spike's PriceUpdateV2 parser and archived-payload verifier,
// included by path) for wasm32-unknown-unknown and publishes it as public/wasm/airbag_verify.wasm
// with a manifest (sha256, size, exports). Needs the host Rust toolchain with the
// wasm32-unknown-unknown target; no wasm-bindgen, no wasm-opt.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../verifier/', import.meta.url));
const out = fileURLToPath(new URL('../public/wasm/', import.meta.url));
execFileSync('cargo', ['test', '--release', '--quiet'], { cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: `${root}target` } });
// Panic-location strings embed source paths: map the checkout and the cargo registry to
// neutral prefixes so the published module carries no local path (only strings change).
const repo = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const remap = `--remap-path-prefix=${homedir()}/.cargo/registry/src=/cargo --remap-path-prefix=${repo}=/airbag`;
execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: `${root}target`, RUSTFLAGS: [process.env.RUSTFLAGS, remap].filter(Boolean).join(' ') },
});
const built = `${root}target/wasm32-unknown-unknown/release/airbag_print_verifier.wasm`;
const bytes = readFileSync(built);
const mod = await WebAssembly.compile(bytes);
const imports = WebAssembly.Module.imports(mod);
if (imports.length) throw new Error(`verifier must have no imports, has ${JSON.stringify(imports)}`);
copyFileSync(built, `${out}airbag_verify.wasm`);
const rustc = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim();
writeFileSync(
  `${out}verifier.json`,
  JSON.stringify(
    {
      available: true,
      wasm: '/wasm/airbag_verify.wasm',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      abi_version: 1,
      exports: WebAssembly.Module.exports(mod).map((e) => e.name),
      source: 'app/verifier = spikes/oracles/decoder/src/{wire,price_update,ids}.rs (included by path)',
      rustc,
      target: 'wasm32-unknown-unknown',
    },
    null,
    2,
  ) + '\n',
);
console.log(`airbag_verify.wasm ${bytes.length} B`);
