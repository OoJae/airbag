// @vitest-environment node
// The board's rung reload after a buy (ClaimTicket, MyClaims: `void market.refresh()`) and on its poll:
// a public devnet RPC answering HTTP 429 must not surface as an uncaught page error, must keep the rungs
// already shown, and must back off before the next attempt.
import { describe, expect, it } from "vitest";
import { LiveMarketData, REFRESH_MAX_BACKOFF_MS } from "@/lib/data/live";

/** What @solana/kit throws for an HTTP 429 (SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, #8100002). */
const http429 = () => Object.assign(new Error("Solana error #8100002; Decode this error by running `npx @solana/errors decode -- 8100002`"), { context: { statusCode: 429 } });

function fakeHub(fail: () => boolean) {
  let reloads = 0;
  const hub = {
    rungs: [{ address: "kept" }] as never[],
    rung: () => null,
    whenReady: async () => undefined,
    reload: async () => {
      reloads++;
      await Promise.resolve();
      if (fail()) throw http429();
    },
  };
  return { hub, reloads: () => reloads };
}

describe("LiveMarketData.refresh", () => {
  it("never rejects on a 429, keeps the rungs, and backs off 15 s, 30 s, 60 s… up to 2 min", async () => {
    let t = 1_000_000;
    let failing = true;
    const { hub, reloads } = fakeHub(() => failing);
    const m = new LiveMarketData(hub as never, () => t);
    let unhandled = 0;
    const onUnhandled = () => unhandled++;
    process.on("unhandledRejection", onUnhandled);
    try {
      void m.refresh(); // fire and forget, as ClaimTicket does after a buy
      await m.refresh(); // shares the reload in flight
      expect(reloads()).toBe(1);
      expect(m.lastError).toMatch(/#8100002/);
      expect(hub.rungs).toEqual([{ address: "kept" }]);
      // inside the backoff: no RPC traffic at all
      t += 14_999;
      await m.refresh();
      expect(reloads()).toBe(1);
      t += 1;
      await m.refresh();
      expect(reloads()).toBe(2);
      t += 29_999;
      await m.refresh();
      expect(reloads()).toBe(2);
      t += 1;
      await m.refresh();
      expect(reloads()).toBe(3);
      for (let i = 0; i < 6; i++) {
        t += REFRESH_MAX_BACKOFF_MS;
        await m.refresh();
      }
      expect(reloads()).toBe(9);
      // capped at 2 min, and the first success clears the backoff and the error
      failing = false;
      t += REFRESH_MAX_BACKOFF_MS;
      await m.refresh();
      expect(m.lastError).toBeNull();
      await m.refresh();
      expect(reloads()).toBe(11);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
