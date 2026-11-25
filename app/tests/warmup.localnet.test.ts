// @vitest-environment node
// Opt-in, against a running local validator (`airbag localnet up`): watches the live hub until a
// rung's lookup table is fresh, then records the "warming up" state the board shows and how it
// clears by itself as the finalized slot passes the table's last extension. Skipped unless
// AIRBAG_LOCALNET_RPC is set (scripts/qa.sh does not set it). Environment:
//   AIRBAG_LOCALNET_RPC   the validator's RPC URL
//   AIRBAG_PROGRAM_IDS    path to {"rungs","vault","claims"} (scripts/localnet/.state/program-ids.json)
//   AIRBAG_USDC_MINT      the localnet USDC mint
//   AIRBAG_WARMUP_OUT     where to write the observations (JSON)
//   AIRBAG_WARMUP_WAIT_S  how long to wait for a fresh table (default 600)
//   AIRBAG_WARMUP_ANY     1 = also a known rung whose table was just extended (a tables roll)
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseManifest } from "@/lib/chain/manifest";
import { createChainRpc } from "@/lib/chain/rpc";
import { saleStateOf } from "@/lib/chain/quote";
import { parseChainEnv } from "@/lib/chain/env";
import { LiveHub } from "@/lib/data/live/hub";

const RPC = process.env.AIRBAG_LOCALNET_RPC;

describe.skipIf(!RPC)("warm-up on a local validator (opt-in)", () => {
  it("shows a fresh rung as warming up and clears it once the table is rooted", async () => {
    const ids = JSON.parse(readFileSync(process.env.AIRBAG_PROGRAM_IDS!, "utf8")) as Record<string, string>;
    const manifest = parseManifest({ schema: 1, cluster: "localnet", status: "deployed", programs: { rungs: ids.rungs ?? ids.airbag_rungs, vault: ids.vault ?? ids.airbag_vault, claims: ids.claims ?? ids.airbag_claims }, usdcMint: process.env.AIRBAG_USDC_MINT, printAccounts: {}, rungs: [], features: { attachedCover: false, nativeCatch: false, openAndAirbag: false }, flightBuilder: null }, "localnet");
    const rpc = createChainRpc(RPC!);
    const hub = new LiveHub({ env: parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "localnet", NEXT_PUBLIC_RPC_URL: RPC }), rpc, phoenixRpc: null, manifest, engine: {} as never });
    await hub.whenReady();
    expect(hub.status.phase).toBe("ready");
    const seen = new Set(hub.rungs.map((r) => r.address));
    const deadline = Date.now() + Number(process.env.AIRBAG_WARMUP_WAIT_S ?? 600) * 1000;
    const obs: Record<string, unknown>[] = [];
    let target: string | null = null;
    // 1. wait for a rung we have not seen whose table is still warming
    while (!target && Date.now() < deadline) {
      await hub.reload();
      // AIRBAG_WARMUP_ANY=1: also a known rung whose table warms up again (extended after a tables roll)
      const fresh = hub.rungs.find((r) => (process.env.AIRBAG_WARMUP_ANY === "1" || !seen.has(r.address)) && r.warmup && !r.warmup.ready);
      if (fresh) target = fresh.address;
      else {
        for (const r of hub.rungs) if (r.warmup?.ready) seen.add(r.address);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    expect(target, "no fresh rung table appeared in time").not.toBeNull();
    const t0 = Date.now();
    // 2. follow it until it clears by itself (one getSlot per re-check, like the page)
    for (;;) {
      const r = hub.rung(target!)!;
      const confirmed = BigInt(await rpc.getSlot({ commitment: "confirmed" }).send());
      obs.push({ ms: Date.now() - t0, lastExtendedSlot: r.warmup!.lastExtendedSlot.toString(), rootSlot: r.warmup!.rootSlot?.toString(), confirmedSlot: confirmed.toString(), slotsLeft: r.warmup!.slotsLeft, ready: r.warmup!.ready, saleState: saleStateOf(r, null, 0n, false) });
      if (r.warmup!.ready || Date.now() - t0 > 120_000) break;
      await new Promise((res) => setTimeout(res, 400));
      await hub.refreshWarmup();
    }
    const first = obs[0]!;
    const last = obs[obs.length - 1]!;
    const report = { rung: target, alt: hub.rung(target!)!.alt?.address, warmingMs: last.ms, first, last, preflightWouldPassAt: obs.find((o) => BigInt(o.confirmedSlot as string) > BigInt(o.lastExtendedSlot as string)) ?? null, observations: obs };
    if (process.env.AIRBAG_WARMUP_OUT) writeFileSync(process.env.AIRBAG_WARMUP_OUT, JSON.stringify(report, null, 1));
    expect(first.ready).toBe(false);
    expect(first.saleState).toBe("warming-up");
    expect(last.ready).toBe(true);
    expect(last.saleState).not.toBe("warming-up");
  }, 900_000);
});
