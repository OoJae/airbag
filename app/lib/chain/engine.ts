/**
 * The bit-exact quote engine (@airbag/sdk `loadAirbagEngine`, crates/airbag_wasm compiled to
 * wasm32): the same Rust the programs run for D*, the pm-AMM replica swap and `buy_cost`.
 *
 * Browser: fetched from /wasm/airbag_wasm.wasm (copied from clients/ts/wasm by
 * scripts/sync-assets.mjs) and checked against the sha256 in /wasm/engine.json before it is
 * compiled. Node (tests): the SDK's own copy.
 */
import { type AirbagEngine, loadAirbagEngine } from "@airbag/sdk";

export const ENGINE_WASM_PATH = "/wasm/airbag_wasm.wasm";
export const ENGINE_MANIFEST_PATH = "/wasm/engine.json";

let engine: Promise<AirbagEngine> | null = null;

function hex(b: ArrayBuffer): string {
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function loadInBrowser(): Promise<AirbagEngine> {
  const [manifest, wasm] = await Promise.all([
    fetch(ENGINE_MANIFEST_PATH, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error(`${ENGINE_MANIFEST_PATH}: HTTP ${r.status}`);
      return r.json() as Promise<{ sha256: string }>;
    }),
    fetch(ENGINE_WASM_PATH).then((r) => {
      if (!r.ok) throw new Error(`${ENGINE_WASM_PATH}: HTTP ${r.status}`);
      return r.arrayBuffer();
    }),
  ]);
  const digest = hex(await crypto.subtle.digest("SHA-256", wasm));
  if (digest !== manifest.sha256) throw new Error(`quote engine sha256 ${digest} does not match ${manifest.sha256}`);
  return loadAirbagEngine({ bytes: wasm });
}

/** The process-wide engine (loaded once). */
export function getEngine(): Promise<AirbagEngine> {
  if (!engine) {
    engine = (typeof window === "undefined" ? loadAirbagEngine() : loadInBrowser()).catch((e) => {
      engine = null;
      throw e;
    });
  }
  return engine;
}

/** Tests inject an engine they loaded themselves. */
export function setEngineForTests(e: AirbagEngine | null): void {
  engine = e ? Promise.resolve(e) : null;
}
