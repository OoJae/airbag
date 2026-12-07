// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ClaimRecord, Rung } from "@/lib/data";
import { rollTarget } from "@/lib/windows";

const D = 86_400;
const TUE = 1796688000; // Tue 8 Dec 2026 00:00 UTC
const WED = TUE + D;
const NOW = TUE + 600;

const rung = (id: string, o: Partial<Rung>): Rung => ({ id, asset: "BTC", direction: "down", barrier: 47_000, endsAt: WED, createdAt: TUE + 300, seeded: true, ...o }) as Rung;
const claim = (o: Partial<ClaimRecord>): ClaimRecord =>
  ({ id: "c1", rungId: "old", asset: "BTC", direction: "down", barrier: 47_250, cover: 25, status: "expired", endsAt: TUE, ...o }) as ClaimRecord;

const RUNGS = [
  rung("old", { barrier: 47_250, endsAt: TUE, createdAt: TUE - D + 300 }),
  rung("next-far", { barrier: 45_000 }),
  rung("next-near", { barrier: 47_500 }),
  rung("next-up", { barrier: 49_000, direction: "up" }),
  rung("next-unseeded", { barrier: 47_250, seeded: false }),
  rung("sol", { asset: "SOL", barrier: 55 }),
  rung("year-end", { barrier: 47_250, endsAt: 1798761600, createdAt: TUE - 20 * D }),
];

describe("roll into the next window", () => {
  it("picks the same asset and direction in the next daily window, closest level in percent, seeded only", () => {
    expect(rollTarget(claim({}), RUNGS, NOW)?.id).toBe("next-near");
    expect(rollTarget(claim({ direction: "up", barrier: 48_750 }), RUNGS, NOW)?.id).toBe("next-up");
  });

  it("offers it only once the old window is over and unpaid", () => {
    expect(rollTarget(claim({ status: "paid" }), RUNGS, NOW)).toBeNull();
    expect(rollTarget(claim({ status: "sold" }), RUNGS, NOW)).toBeNull();
    expect(rollTarget(claim({ status: "open" }), RUNGS, TUE - 60)).toBeNull();
    expect(rollTarget(claim({ status: "open" }), RUNGS, NOW)?.id).toBe("next-near");
  });

  it("never rolls a year-end claim, and finds nothing without a next window of the same kind", () => {
    expect(rollTarget(claim({ rungId: "year-end", endsAt: 1798761600 }), RUNGS, 1798761600 + 60)).toBeNull();
    expect(rollTarget(claim({}), RUNGS.filter((r) => !r.id.startsWith("next")), NOW)).toBeNull();
  });
});
