/**
 * Simulated claims. Nothing is signed or sent; records live in this browser only (localStorage,
 * wrapped in try/catch so private windows still work) and are always flagged `simulated`.
 */
import type { ClaimsSource } from "../sources";
import type { BuyRequest, ClaimRecord } from "../types";
import { MockMarketData } from "./rungs";

const KEY = "airbag.sim.claims.v1";

function load(): ClaimRecord[] {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    return raw ? (JSON.parse(raw) as ClaimRecord[]) : [];
  } catch {
    return [];
  }
}

function save(all: ClaimRecord[]) {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(all.slice(-50)));
  } catch {
    /* storage unavailable: keep in memory only */
  }
}

export class MockClaimsSource implements ClaimsSource {
  private memory: ClaimRecord[] | null = null;
  private market = new MockMarketData();

  private all(): ClaimRecord[] {
    if (!this.memory) this.memory = load();
    return this.memory;
  }

  async listClaims(owner: string): Promise<ClaimRecord[]> {
    return this.all()
      .filter((c) => c.owner === owner)
      .sort((a, b) => b.boughtAt - a.boughtAt);
  }

  async simulateBuy(req: BuyRequest, premiumUsd: number): Promise<ClaimRecord> {
    const rung = await this.market.getRung(req.rungId);
    if (!rung) throw new Error("Unknown rung");
    if (premiumUsd > req.maxPremiumUsd) throw new Error("Premium above your limit");
    const now = Math.floor(Date.now() / 1000);
    const rec: ClaimRecord = {
      id: `sim-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      owner: req.owner,
      rungId: rung.id,
      asset: rung.asset,
      direction: rung.direction,
      barrier: rung.barrier,
      cover: req.cover,
      premiumUsd,
      boughtAt: now,
      endsAt: rung.endsAt,
      status: "open",
      payoutMode: req.payoutMode,
      attachedPositionId: req.attachedPositionId,
      simulated: true,
    };
    const all = [...this.all(), rec];
    this.memory = all;
    save(all);
    return rec;
  }

  async simulateSellBack(claimId: string): Promise<ClaimRecord | null> {
    const all = this.all();
    const c = all.find((x) => x.id === claimId);
    if (!c || c.status !== "open") return null;
    c.status = "sold";
    save(all);
    return { ...c };
  }
}
