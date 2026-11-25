/**
 * The WASM print verifier the Verify page runs in the browser
 * (app/public/wasm/airbag_verify.wasm, built from app/verifier = the oracle spike's
 * own decoder `wire.rs` + `price_update.rs`), loaded in Node after checking its
 * sha256 against app/public/wasm/verifier.json. It accepts only VAAs signed by
 * the Pyth Pro router set (guardian set 1, 3 of 5).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { repo } from '../util/paths.js';

export interface WasmVerification {
  ok: boolean;
  detail?: string;
  signers?: string[];
  quorum?: string;
  [k: string]: unknown;
}

let cache: ((vaa: Uint8Array, merkle: Uint8Array) => WasmVerification) | null | undefined;

async function load() {
  if (cache !== undefined) return cache;
  const path = repo('app/public/wasm/airbag_verify.wasm');
  const manifest = repo('app/public/wasm/verifier.json');
  if (!existsSync(path) || !existsSync(manifest)) return (cache = null);
  const bytes = readFileSync(path);
  const want = (JSON.parse(readFileSync(manifest, 'utf8')) as { sha256: string }).sha256;
  if (createHash('sha256').update(bytes).digest('hex') !== want) throw new Error('airbag_verify.wasm sha256 does not match app/public/wasm/verifier.json');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const x = instance.exports as unknown as { memory: WebAssembly.Memory; abi_version(): number; alloc(n: number): number; verify(a: number, b: number, c: number, d: number): number; result_len(): number };
  if (x.abi_version() !== 1) throw new Error(`verifier ABI ${x.abi_version()}, expected 1`);
  const put = (b: Uint8Array) => {
    const p = x.alloc(b.length);
    new Uint8Array(x.memory.buffer, p, b.length).set(b);
    return p;
  };
  return (cache = (vaa, merkle) => {
    const v = put(vaa);
    const m = put(merkle);
    const r = x.verify(v, vaa.length, m, merkle.length);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, r, x.result_len()))) as WasmVerification;
  });
}

/** Runs the WASM verifier on a VAA + Borsh MerklePriceUpdate; null when the .wasm is not built. */
export async function verifyWasm(vaa: Uint8Array, merkleUpdate: Uint8Array): Promise<WasmVerification | null> {
  const f = await load();
  return f ? f(vaa, merkleUpdate) : null;
}
