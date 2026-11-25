// The compiled module equals the native Rust crate bit for bit: every vector of
// test/fixtures/wasm_vectors.json was produced by crates/airbag_wasm/tests/vectors.rs
// (native, through the same byte ABI); here the same input bytes go through the
// .wasm export and must give the same status and the same output bytes.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { bytesToHex, hexToBytes } from '../src/wasm/codec.js';
import { loadAirbagEngine } from '../src/wasm/engine.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/wasm_vectors.json', import.meta.url), 'utf8')) as {
  abi_version: number;
  count: number;
  vectors: { op: string; input: string; status: number; output: string }[];
};
const manifest = JSON.parse(readFileSync(new URL('../wasm/manifest.json', import.meta.url), 'utf8'));

describe('airbag_wasm module', () => {
  it('has no imports and exports every op of the fixture', async () => {
    const bytes = readFileSync(new URL('../wasm/airbag_wasm.wasm', import.meta.url));
    const mod = new WebAssembly.Module(bytes);
    expect(WebAssembly.Module.imports(mod)).toEqual([]);
    const names = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
    for (const op of new Set(fixture.vectors.map((v) => v.op))) expect(names.has(`ab_${op}`)).toBe(true);
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest.sha256);
  });

  it(`reproduces all native vectors byte for byte`, async () => {
    const engine = await loadAirbagEngine();
    expect(fixture.abi_version).toBe(1);
    expect(fixture.vectors.length).toBe(fixture.count);
    const mismatches: string[] = [];
    for (const [i, v] of fixture.vectors.entries()) {
      const { status, output } = engine.tryCall(v.op, hexToBytes(v.input));
      if (status !== v.status || bytesToHex(output) !== v.output) {
        mismatches.push(`#${i} ${v.op}: status ${status} vs ${v.status}`);
      }
    }
    expect(mismatches).toEqual([]);
    expect(fixture.vectors.length).toBeGreaterThan(400);
  });
});
