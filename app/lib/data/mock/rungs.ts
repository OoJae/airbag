/**
 * Mock rungs shaped like the launch setup "Recoverable-first" (research/montecarlo/FINDINGS_v2.md,
 * Recommendation): 8 year-end Hit Board rungs (BTC and SOL, both directions, $250 seed each) and
 * one weekend cover rung per asset (BTC and SOL down, $1,000 seed). Other levels are listed as
 * "queued" (they open at the Balanced tier) or fall outside the 1–35 % sales gate, so the ladder
 * shows what is and is not sold. Volatilities and path multipliers are illustrative, not the
 * calibrated tables (research/calibration/out/tables.json supplies those at launch).
 */
import type { MarketData, RungFilter } from "../sources";
import type { Asset, Direction, Rung } from "../types";
import { nextMondayUtc, nextYearEnd, nowSeconds, weekendOpenedAt } from "../../time";
import { rngFor } from "./prng";

const QUEUED_LADDER = "Opens at the Balanced tier, after one live weekend lands inside calibration with vault P&L ≥ 0.";
const QUEUED_WEEKEND = "Launch sells one weekend rung per asset; more levels open at the Balanced tier.";
const QUEUED_UP_WEEKEND = "Launch sells down-barrier weekend cover only. Up barriers open at the Balanced tier.";

interface RungSpec {
  asset: Asset;
  direction: Direction;
  barrier: number;
  seeded: boolean;
  openCoverUsd?: number;
  note?: string;
}

const LADDER: RungSpec[] = [
  { asset: "BTC", direction: "down", barrier: 58000, seeded: false },
  { asset: "BTC", direction: "down", barrier: 55000, seeded: true, openCoverUsd: 212 },
  { asset: "BTC", direction: "down", barrier: 52500, seeded: true, openCoverUsd: 148 },
  { asset: "BTC", direction: "down", barrier: 50000, seeded: false },
  { asset: "BTC", direction: "down", barrier: 45000, seeded: false },
  { asset: "BTC", direction: "down", barrier: 40000, seeded: false },
  { asset: "BTC", direction: "up", barrier: 65000, seeded: false },
  { asset: "BTC", direction: "up", barrier: 67500, seeded: true, openCoverUsd: 236 },
  { asset: "BTC", direction: "up", barrier: 70000, seeded: true, openCoverUsd: 190 },
  { asset: "BTC", direction: "up", barrier: 75000, seeded: false },
  { asset: "BTC", direction: "up", barrier: 80000, seeded: false },
  { asset: "BTC", direction: "up", barrier: 100000, seeded: false },
  { asset: "SOL", direction: "down", barrier: 70, seeded: false },
  { asset: "SOL", direction: "down", barrier: 65, seeded: true, openCoverUsd: 174 },
  { asset: "SOL", direction: "down", barrier: 60, seeded: true, openCoverUsd: 121 },
  { asset: "SOL", direction: "down", barrier: 55, seeded: false },
  { asset: "SOL", direction: "down", barrier: 50, seeded: false },
  { asset: "SOL", direction: "down", barrier: 40, seeded: false },
  { asset: "SOL", direction: "up", barrier: 80, seeded: true, openCoverUsd: 203 },
  { asset: "SOL", direction: "up", barrier: 90, seeded: true, openCoverUsd: 97 },
  { asset: "SOL", direction: "up", barrier: 100, seeded: false },
  { asset: "SOL", direction: "up", barrier: 110, seeded: false },
  { asset: "SOL", direction: "up", barrier: 120, seeded: false },
];

const WEEKEND: RungSpec[] = [
  { asset: "BTC", direction: "down", barrier: 59500, seeded: false, note: QUEUED_WEEKEND },
  { asset: "BTC", direction: "down", barrier: 58500, seeded: true, openCoverUsd: 75 },
  { asset: "BTC", direction: "down", barrier: 57000, seeded: false, note: QUEUED_WEEKEND },
  { asset: "SOL", direction: "down", barrier: 69, seeded: false, note: QUEUED_WEEKEND },
  { asset: "SOL", direction: "down", barrier: 67, seeded: true, openCoverUsd: 50 },
  { asset: "SOL", direction: "down", barrier: 64, seeded: false, note: QUEUED_WEEKEND },
  { asset: "SOL", direction: "up", barrier: 78, seeded: false, note: QUEUED_UP_WEEKEND },
  { asset: "SOL", direction: "up", barrier: 82, seeded: false, note: QUEUED_UP_WEEKEND },
  { asset: "BTC", direction: "up", barrier: 65000, seeded: false, note: QUEUED_UP_WEEKEND },
];

/** Illustrative annualised vols (EWMA × smile) and path multipliers per window. */
const SIGMA: Record<Asset, { yearEnd: number; weekend: number }> = {
  BTC: { yearEnd: 0.45, weekend: 0.5 },
  SOL: { yearEnd: 0.65, weekend: 0.74 },
  ETH: { yearEnd: 0.6, weekend: 0.68 },
};
const PATH_M: Record<Asset, { yearEnd: number; weekend: number }> = {
  BTC: { yearEnd: 1.06, weekend: 1.22 },
  SOL: { yearEnd: 1.09, weekend: 1.27 },
  ETH: { yearEnd: 1.08, weekend: 1.25 },
};

function build(now: number): Rung[] {
  const yearEnd = nextYearEnd(now);
  const monday = nextMondayUtc(now);
  const opened = weekendOpenedAt(now);
  const ladderCreated = Math.min(now - 86400, yearEnd - 35 * 86400);
  const r = rngFor("rungs-v1");
  const make = (s: RungSpec, window: "year-end" | "weekend"): Rung => {
    const yearly = window === "year-end";
    return {
      id: `${s.asset.toLowerCase()}-${window}-${s.direction}-${s.barrier}`,
      asset: s.asset,
      direction: s.direction,
      barrier: s.barrier,
      window,
      windowLabel: yearly ? "Year-end" : "This weekend",
      createdAt: yearly ? ladderCreated : opened,
      endsAt: yearly ? yearEnd : monday,
      seeded: s.seeded,
      queuedNote: s.seeded ? undefined : s.note ?? QUEUED_LADDER,
      seedUsd: yearly ? 250 : 1000,
      sigma: yearly ? SIGMA[s.asset].yearEnd : SIGMA[s.asset].weekend,
      pathMultiplier: yearly ? PATH_M[s.asset].yearEnd : PATH_M[s.asset].weekend,
      poolSkew: 0.97 + r() * 0.06,
      eventAddOn: 0,
      openCoverUsd: s.openCoverUsd ?? 0,
      market: null,
    };
  };
  return [...LADDER.map((s) => make(s, "year-end")), ...WEEKEND.map((s) => make(s, "weekend"))];
}

export class MockMarketData implements MarketData {
  async listRungs(filter: RungFilter = {}): Promise<Rung[]> {
    return build(nowSeconds()).filter(
      (r) => (!filter.asset || r.asset === filter.asset) && (!filter.window || r.window === filter.window),
    );
  }

  async getRung(id: string): Promise<Rung | null> {
    return build(nowSeconds()).find((r) => r.id === id) ?? null;
  }
}
