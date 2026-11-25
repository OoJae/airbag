/**
 * The browser print verifier: app/verifier (the oracle spike's own `wire.rs` and
 * `price_update.rs`, included by path) compiled to wasm32 with a raw byte ABI, published as
 * /wasm/airbag_verify.wasm with its sha256 in /wasm/verifier.json (scripts/build-verifier.mjs).
 *
 * `verifyArchivedPayload` re-checks a signed print without trusting anyone: keccak256(keccak256
 * (VAA body)), secp256k1 recovery of every router signature in increasing index order against the
 * 5-key router set (guardian set 1), the 3-of-5 quorum, the Pythnet emitter, and the keccak160
 * Merkle path from the price message to the VAA's root (spikes/oracles/NOTES.md §1.1, §5c).
 * `decodePriceUpdate` parses a PriceUpdateV2 image with the spike's parser, a second
 * implementation the Verify page compares with lib/pyth.ts.
 */
import type { ArchivedPayload, PrintVerifier, SignatureVerification, WasmDecodedPrint } from "./data/adapters";

export const WASM_VERIFIER_PATH = "/wasm/airbag_verify.wasm";
/** Always present; says whether the .wasm is bundled and its sha256. */
export const WASM_MANIFEST_PATH = "/wasm/verifier.json";

interface WasmExports {
  memory: WebAssembly.Memory;
  abi_version(): number;
  alloc(len: number): number;
  verify(vaaPtr: number, vaaLen: number, mPtr: number, mLen: number): number;
  decode_price_update(ptr: number, len: number): number;
  result_len(): number;
}

const UNAVAILABLE: PrintVerifier = {
  wasmAvailable: false,
  async verifyArchivedPayload() {
    return { ok: false, signers: [], quorum: "n/a", detail: "WASM verifier not bundled in this build" };
  },
  async decodePriceUpdate() {
    return { ok: false, detail: "WASM verifier not bundled in this build" };
  },
};

function bind(x: WasmExports): PrintVerifier {
  if (x.abi_version() !== 1) throw new Error(`verifier ABI ${x.abi_version()}, expected 1`);
  const put = (bytes: Uint8Array) => {
    const ptr = x.alloc(bytes.length);
    new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const read = (ptr: number) => JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, ptr, x.result_len())));
  return {
    wasmAvailable: true,
    async verifyArchivedPayload(p: ArchivedPayload): Promise<SignatureVerification> {
      const v = put(p.vaa);
      const m = put(p.merkleUpdate);
      return read(x.verify(v, p.vaa.length, m, p.merkleUpdate.length)) as SignatureVerification;
    },
    async decodePriceUpdate(bytes: Uint8Array): Promise<WasmDecodedPrint> {
      const ptr = put(bytes);
      return read(x.decode_price_update(ptr, bytes.length)) as WasmDecodedPrint;
    },
  };
}

/** Instantiates the verifier from bytes (Node tests, or a caller that fetched it). */
export async function loadVerifierFromBytes(bytes: BufferSource): Promise<PrintVerifier> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return bind(instance.exports as unknown as WasmExports);
}

function hex(b: ArrayBuffer): string {
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

let cached: Promise<PrintVerifier> | null = null;

/** Fetches, integrity-checks (sha256 from the manifest) and instantiates the verifier once. */
export function loadPrintVerifier(): Promise<PrintVerifier> {
  if (!cached) {
    cached = (async () => {
      try {
        const manifest = (await fetch(WASM_MANIFEST_PATH, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))) as {
          available?: boolean;
          sha256?: string;
        } | null;
        if (!manifest?.available) return UNAVAILABLE;
        const res = await fetch(WASM_VERIFIER_PATH);
        if (!res.ok) return UNAVAILABLE;
        const bytes = await res.arrayBuffer();
        if (manifest.sha256 && hex(await crypto.subtle.digest("SHA-256", bytes)) !== manifest.sha256) return UNAVAILABLE;
        return await loadVerifierFromBytes(bytes);
      } catch {
        return UNAVAILABLE;
      }
    })();
  }
  return cached;
}
