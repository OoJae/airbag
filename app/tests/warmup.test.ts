// @vitest-environment node
// "Warming up" (docs/QA-p1.md §6.1, §8 item 4): a rung whose lookup table was created or extended
// at slot S is not offered for sale until S is rooted, because the leader resolves tables on its
// root bank and drops a v0 transaction over a younger table without an error (preflight passes).
// Readiness comes from the table's own `last_extended_slot` against the finalized slot; the hub
// re-reads that slot until the state clears by itself, and the buy path refuses to sign meanwhile.
import { type Address, createSolanaRpcFromTransport, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { type LiveRung, altWarmup, checkAlt, decodeAlt } from "@/lib/chain/deployment";
import { parseChainEnv } from "@/lib/chain/env";
import { type ExactQuote, saleStateOf, warmupText } from "@/lib/chain/quote";
import type { ChainRpc } from "@/lib/chain/rpc";
import { buyClaim } from "@/lib/chain/trade";
import { LiveHub } from "@/lib/data/live/hub";
import { saleStateText } from "@/lib/quote";
import type { LevelQuote } from "@/lib/data/types";

const U64_MAX = (1n << 64n) - 1n;

/** An ALT account image: u32 kind 1, deactivation slot, last extended slot, start index, Some(authority), padding, addresses. */
function altImage(o: { lastExtendedSlot: bigint; deactivationSlot?: bigint; authority: Address; addresses: Address[] }): Uint8Array {
  const d = new Uint8Array(56 + 32 * o.addresses.length);
  const v = new DataView(d.buffer);
  v.setUint32(0, 1, true);
  v.setBigUint64(4, o.deactivationSlot ?? U64_MAX, true);
  v.setBigUint64(12, o.lastExtendedSlot, true);
  d[20] = 0;
  d[21] = 1;
  d.set(getAddressEncoder().encode(o.authority), 22);
  o.addresses.forEach((a, i) => d.set(getAddressEncoder().encode(a), 56 + 32 * i));
  return d;
}

/** A rung as loadRungs returns it, with only what the sale state reads. */
function rungWith(warmup: LiveRung["warmup"]): LiveRung {
  return {
    address: "11111111111111111111111111111111" as Address,
    rung: { status: 1, endTs: 4_000_000_000n } as never,
    inventory: { status: 1 } as never,
    alt: { address: "11111111111111111111111111111111" as Address, addresses: [] },
    altNote: null,
    warmup,
    deployment: { config: { params: { policy: { minDstarBps: 100n, maxDstarBps: 3_500n } } } } as never,
  } as unknown as LiveRung;
}

const D5 = (5n << 48n) / 100n; // D* 5 % (I80F48 bits), inside the 1–35 % band
const openQuote = { ticket: { saleWindow: "open", dstarBps: 500n, dstar: D5, dstarLo: D5, dstarHi: D5, upRefused: false }, blockers: [] } as unknown as ExactQuote;

describe("lookup-table warm-up", () => {
  it("is ready once last_extended_slot + 1 is rooted; an unknown root does not block", () => {
    expect(altWarmup(1_000n, 990n)).toEqual({ lastExtendedSlot: 1_000n, rootSlot: 990n, ready: false, slotsLeft: 11 });
    expect(altWarmup(1_000n, 1_000n)).toMatchObject({ ready: false, slotsLeft: 1 });
    expect(altWarmup(1_000n, 1_001n)).toMatchObject({ ready: true, slotsLeft: 0 });
    expect(altWarmup(1_000n, null)).toMatchObject({ ready: true });
  });

  it("reads last_extended_slot from the account and still rejects deactivated tables", async () => {
    const a = (await generateKeyPairSigner()).address;
    const addrs = await Promise.all([1, 2, 3].map(async () => (await generateKeyPairSigner()).address));
    const t = decodeAlt(altImage({ lastExtendedSlot: 4_242n, authority: a, addresses: addrs }));
    expect(t).toMatchObject({ authority: a, active: true, lastExtendedSlot: 4_242n, addresses: addrs });
    expect(checkAlt(t, addrs)).toBeNull();
    const off = decodeAlt(altImage({ lastExtendedSlot: 4_242n, deactivationSlot: 5_000n, authority: a, addresses: addrs }));
    expect(checkAlt(off, addrs)).toMatch(/deactivated/);
  });

  it("a warming rung is shown as warming up, not open, with copy that says why and that it clears", () => {
    const warming = rungWith(altWarmup(1_000n, 990n));
    expect(saleStateOf(warming, openQuote, 1_000n, false)).toBe("warming-up");
    expect(saleStateOf(rungWith(altWarmup(1_000n, 1_001n)), openQuote, 1_000n, false)).toBe("open");
    // a touched or ended level says so first
    expect(saleStateOf(warming, openQuote, 1_000n, true)).toBe("touched");
    const text = saleStateText({ saleState: "warming-up", rung: { live: warming } } as unknown as LevelQuote);
    expect(text.short).toBe("Warming up");
    expect(text.brief).toBe("Opens in about 5 s");
    expect(text.long).toMatch(/clears by itself/);
    expect(warmupText(11)).toMatch(/warming up \(about 5 s\)/);
  });

  it("the buy refuses to sign while the table warms up (nothing reaches the wallet)", async () => {
    let signed = 0;
    const user = { address: "11111111111111111111111111111111" as Address, label: "t", signTransactions: async (t: Uint8Array[]) => (signed++, t) };
    const q = { ...openQuote, rung: rungWith(altWarmup(1_000n, 990n)) } as unknown as ExactQuote;
    await expect(buyClaim({} as never, q, user)).rejects.toThrow(/warming up/);
    expect(signed).toBe(0);
  });

  it("the hub re-reads the finalized slot until the state clears by itself, and notifies the page", async () => {
    let root = 990n;
    const calls: string[] = [];
    const rpc = createSolanaRpcFromTransport(async ({ payload }) => {
      const { id, method, params } = payload as { id: number; method: string; params: unknown[] };
      calls.push(`${method}:${JSON.stringify(params)}`);
      if (method === "getSlot") return { jsonrpc: "2.0", id, result: Number(root) } as never;
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "offline test" } } as never;
    }) as unknown as ChainRpc;
    const hub = new LiveHub({ env: parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "localnet" }), rpc, phoenixRpc: null });
    const ready = rungWith(altWarmup(500n, 990n));
    const warming = rungWith(altWarmup(1_000n, 990n));
    hub.rungs = [ready, warming];
    let notified = 0;
    hub.onChange(() => notified++);
    expect(hub.warming()).toEqual([warming]);
    root = 995n;
    expect(await hub.refreshWarmup()).toBe(true); // fewer slots left: the label updates
    expect(warming.warmup).toMatchObject({ ready: false, slotsLeft: 6 });
    root = 1_001n;
    expect(await hub.refreshWarmup()).toBe(true);
    expect(warming.warmup).toMatchObject({ ready: true, slotsLeft: 0 });
    expect(hub.warming()).toEqual([]);
    expect(await hub.refreshWarmup()).toBe(false); // nothing left to watch: no RPC call
    expect(notified).toBe(2);
    // finalized is the RPC's default commitment, which Kit leaves out of the request
    expect(calls.filter((c) => c.startsWith("getSlot")).every((c) => !/confirmed|processed/.test(c))).toBe(true);
    expect(calls.filter((c) => c.startsWith("getSlot"))).toHaveLength(2);
  });
});
