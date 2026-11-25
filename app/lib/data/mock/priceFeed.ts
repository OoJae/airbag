/**
 * Mock price feed: a 1 Hz random walk starting at the Phoenix snapshot marks
 * (spikes/phoenix/NOTES.md §7). Pyth Core under the routers ticks once per second and reaches
 * Solana 2–4 s after publish (spikes/oracles/NOTES.md §0.7, §1.3), so publish time lags the clock by 2 s.
 */
import { SNAPSHOT_MARKS } from "../../constants";
import type { PriceFeed } from "../sources";
import type { Asset, PriceTick } from "../types";

const SIGMA: Record<Asset, number> = { BTC: 0.45, SOL: 0.65, ETH: 0.6 };
const SECONDS_PER_YEAR = 365 * 24 * 3600;

function gaussian(): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export class MockPriceFeed implements PriceFeed {
  private prices: Record<Asset, number> = { ...SNAPSHOT_MARKS };
  private last: Partial<Record<Asset, PriceTick>> = {};
  private subs = new Map<Asset, Set<(t: PriceTick) => void>>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    const now = Date.now();
    (Object.keys(this.prices) as Asset[]).forEach((a) => (this.last[a] = this.tick(a, now, false)));
  }

  private tick(asset: Asset, nowMs: number, move = true): PriceTick {
    if (move) {
      const sd = SIGMA[asset] * Math.sqrt(1 / SECONDS_PER_YEAR) * 1.6;
      this.prices[asset] *= Math.exp(sd * gaussian() - (sd * sd) / 2);
    }
    const price = this.prices[asset];
    const t: PriceTick = {
      asset,
      price,
      conf: price * (0.0005 + Math.random() * 0.0003),
      publishTime: Math.floor(nowMs / 1000) - 2,
      receivedAt: nowMs,
      source: "mock",
    };
    this.last[asset] = t;
    return t;
  }

  private ensureTimer() {
    if (this.timer || typeof window === "undefined") return;
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const [asset, set] of this.subs) {
        if (set.size === 0) continue;
        const t = this.tick(asset, now);
        set.forEach((cb) => cb(t));
      }
    }, 1000);
  }

  subscribe(asset: Asset, cb: (tick: PriceTick) => void): () => void {
    let set = this.subs.get(asset);
    if (!set) {
      set = new Set();
      this.subs.set(asset, set);
    }
    set.add(cb);
    const last = this.last[asset];
    if (last) cb(last);
    this.ensureTimer();
    return () => {
      set?.delete(cb);
      const any = [...this.subs.values()].some((s) => s.size > 0);
      if (!any && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  latest(asset: Asset): PriceTick | null {
    return this.last[asset] ?? null;
  }
}
