// @vitest-environment node
// A pricing-tables roll (`update_tables` v(n+1) + `activate_tables`, docs/TABLES.md §7) moves every
// gate to another Tables account. The live hub must follow Config.active_tables_version on each
// reload — before this, it kept the context it was opened with, so quotes read the superseded
// tables and buys cited an account the program no longer accepts until the page was reloaded.
import { readFileSync } from "node:fs";
import { airbagContext, rungs as rungsGen, vault as vaultGen } from "@airbag/sdk";
import { type Address, createSolanaRpcFromTransport } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { parseChainEnv } from "@/lib/chain/env";
import { parseManifest } from "@/lib/chain/manifest";
import type { ChainRpc } from "@/lib/chain/rpc";
import { LiveHub } from "@/lib/data/live/hub";

type RO = { readonly length: number; readonly [i: number]: number };
function blank<T>(dec: { decode(b: Uint8Array): T }, size: number, disc: RO): T {
  const z = new Uint8Array(size);
  for (let i = 0; i < disc.length; i++) z[i] = disc[i]!;
  return dec.decode(z);
}

describe("the live hub follows the active tables version", () => {
  it("re-derives its context after activate_tables, without a page reload", async () => {
    const manifest = parseManifest(JSON.parse(readFileSync(new URL("../public/deployments/localnet.json", import.meta.url), "utf8")), "localnet");
    const base = await airbagContext({ ids: manifest.programs!, usdcMint: manifest.usdcMint! });
    const accounts = new Map<string, { owner: Address; data: Uint8Array }>();
    const config = blank(rungsGen.getConfigDecoder(), rungsGen.getConfigSize(), rungsGen.CONFIG_DISCRIMINATOR);
    const setVersion = (v: number) => accounts.set(base.keys.config, { owner: base.ids.rungs, data: new Uint8Array(rungsGen.getConfigEncoder().encode({ ...config, activeTablesVersion: v })) });
    const putTables = async (v: number, status: number, marginBps: number) => {
      const t = blank(rungsGen.getTablesDecoder(), rungsGen.getTablesSize(), rungsGen.TABLES_DISCRIMINATOR);
      const ctx = await airbagContext({ ids: base.ids, usdcMint: base.keys.usdcMint, tablesVersion: v });
      accounts.set(ctx.tables, { owner: base.ids.rungs, data: new Uint8Array(rungsGen.getTablesEncoder().encode({ ...t, version: v, status, params: { ...t.params, marginBps } })) });
    };
    const vault = blank(vaultGen.getVaultDecoder(), vaultGen.getVaultSize(), vaultGen.VAULT_DISCRIMINATOR);
    accounts.set(base.keys.vault, { owner: base.ids.vault, data: new Uint8Array(vaultGen.getVaultEncoder().encode(vault)) });
    setVersion(1);
    await putTables(1, 1, 3_000);
    let rungScans = 0;
    const rpc = createSolanaRpcFromTransport(async ({ payload }) => {
      const { id, method, params } = payload as { id: number; method: string; params: unknown[] };
      if (method === "getSlot") return { jsonrpc: "2.0", id, result: 1_000 } as never;
      if (method === "getProgramAccounts") {
        if (params[0] === base.ids.rungs) rungScans++;
        return { jsonrpc: "2.0", id, result: [] } as never;
      }
      if (method === "getMultipleAccounts") {
        const value = (params[0] as string[]).map((a) => {
          const x = accounts.get(a);
          return x ? { owner: x.owner, lamports: 1, executable: false, rentEpoch: 0, space: x.data.length, data: [Buffer.from(x.data).toString("base64"), "base64"] } : null;
        });
        return { jsonrpc: "2.0", id, result: { context: { slot: 1_000 }, value } } as never;
      }
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `offline test: ${method}` } } as never;
    }) as unknown as ChainRpc;
    const hub = new LiveHub({ env: parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "localnet" }), rpc, phoenixRpc: null, manifest, engine: {} as never });
    await hub.whenReady();
    expect(hub.status).toMatchObject({ phase: "ready" });
    expect(hub.ctx!.tablesVersion).toBe(1);
    expect(hub.state!.tables.params.marginBps).toBe(3_000);

    // the admin stages v2 (v1 stays active) ...
    await putTables(2, 0, 2_500);
    const scans = rungScans;
    await hub.reload();
    expect(hub.ctx!.tablesVersion).toBe(1);
    // every reload also looks for rungs created since the page opened (they first show as warming up)
    expect(rungScans).toBe(scans + 1);
    // ... then anyone activates it after the timelock
    setVersion(2);
    await hub.reload();
    expect(hub.ctx!.tablesVersion).toBe(2);
    expect(hub.ctx!.tables).toBe((await airbagContext({ ids: base.ids, usdcMint: base.keys.usdcMint, tablesVersion: 2 })).tables);
    expect(hub.state!.tables.params.marginBps).toBe(2_500);
    expect(hub.trade()!.ctx.tablesVersion).toBe(2); // what the buy flow cites
  });
});
