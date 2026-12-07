#!/usr/bin/env node
// Builds crates/airbag_wasm for wasm32-unknown-unknown (installed with the host
// toolchain; no wasm-bindgen, no wasm-opt) and copies the module to
// clients/ts/wasm/airbag_wasm.wasm with a manifest (sha256, size, ABI, exports).
//
//   node scripts/build-wasm.mjs              always rebuild
//   node scripts/build-wasm.mjs --if-missing skip when the module is present
//                                            (so `pnpm build` works without Rust)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const repo = resolve(pkg, '..', '..');
const out = join(pkg, 'wasm', 'airbag_wasm.wasm');

if (process.argv.includes('--if-missing') && existsSync(out)) {
  console.log('wasm/airbag_wasm.wasm present; not rebuilding (run `pnpm build:wasm` to rebuild)');
  process.exit(0);
}

const args = ['build', '-p', 'airbag_wasm', '--release', '--target', 'wasm32-unknown-unknown'];
if (process.argv.includes('--offline')) args.push('--offline');
// Panic-location strings embed source paths: map the checkout and the cargo registry to
// neutral prefixes so the published module carries no local path (only strings change).
const remap = `--remap-path-prefix=${join(homedir(), '.cargo', 'registry', 'src')}=/cargo --remap-path-prefix=${repo}=/airbag`;
const rustflags = [process.env.RUSTFLAGS, remap].filter(Boolean).join(' ');
execFileSync('cargo', args, { cwd: repo, stdio: 'inherit', env: { ...process.env, RUSTFLAGS: rustflags } });

const built = join(repo, 'target', 'wasm32-unknown-unknown', 'release', 'airbag_wasm.wasm');
mkdirSync(dirname(out), { recursive: true });
copyFileSync(built, out);
const bytes = readFileSync(out);
const mod = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(mod);
if (imports.length) throw new Error(`unexpected imports: ${JSON.stringify(imports)}`);
const exports = WebAssembly.Module.exports(mod).map((e) => e.name).filter((n) => n.startsWith('ab_'));
const rustc = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim();
const manifest = {
  file: 'airbag_wasm.wasm',
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length,
  abi_version: new WebAssembly.Instance(mod, {}).exports.ab_abi_version(),
  target: 'wasm32-unknown-unknown',
  profile: 'release (workspace profile: lto = "fat", codegen-units = 1)',
  rustflags: '--remap-path-prefix <cargo registry>=/cargo --remap-path-prefix <checkout>=/airbag',
  rustc,
  source: 'crates/airbag_wasm (airbag_math + airbag_guard without the onchain feature)',
  exports,
};
writeFileSync(join(pkg, 'wasm', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`wasm/airbag_wasm.wasm ${bytes.length} B sha256 ${manifest.sha256}`);
