// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  claimPremium,
  closeBeyondProb,
  liqAfterDeposit,
  marginToMoveLiq,
  maxFillUsd,
  normCdf,
  touchProb,
} from "@/lib/pricing";
import { quoteLevel } from "@/lib/quote";
import type { Rung } from "@/lib/data";

describe("normCdf", () => {
  it("matches reference values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 12);
    expect(normCdf(1.96)).toBeCloseTo(0.9750021048517795, 10);
    expect(normCdf(-3)).toBeCloseTo(0.0013498980316301, 12);
    expect(normCdf(8)).toBeCloseTo(1, 12);
  });
});

describe("reflection principle", () => {
  const base = { spot: 100, sigma: 0.6, tauYears: 7 / 365 };

  it("touch probability equals 2·D − Put(B)/B for a down barrier", () => {
    const B = 92;
    const i = { ...base, barrier: B, direction: "down" as const };
    const D = closeBeyondProb(i);
    const v = base.sigma * Math.sqrt(base.tauYears);
    const d1 = (Math.log(base.spot / B) + (v * v) / 2) / v;
    const put = B * normCdf(-(d1 - v)) - base.spot * normCdf(-d1);
    expect(touchProb(i)).toBeCloseTo(2 * D - put / B, 12);
  });

  it("down: D ≤ P(touch) ≤ 2·D; up: P(touch) = 2·D + Call(H)/H ≥ 2·D", () => {
    for (const barrier of [90, 80]) {
      const i = { ...base, barrier, direction: "down" as const };
      const D = closeBeyondProb(i);
      const t = touchProb(i);
      expect(t).toBeGreaterThanOrEqual(D);
      expect(t).toBeLessThanOrEqual(2 * D + 1e-12);
    }
    for (const H of [110, 130]) {
      const i = { ...base, barrier: H, direction: "up" as const };
      const D = closeBeyondProb(i);
      const v = base.sigma * Math.sqrt(base.tauYears);
      const d1 = (Math.log(base.spot / H) + (v * v) / 2) / v;
      const call = base.spot * normCdf(d1) - H * normCdf(d1 - v);
      expect(touchProb(i)).toBeCloseTo(2 * D + call / H, 12);
    }
  });

  it("a barrier already crossed is touched", () => {
    expect(touchProb({ ...base, barrier: 101, direction: "down" })).toBe(1);
    expect(touchProb({ ...base, barrier: 99, direction: "up" })).toBe(1);
  });
});

describe("premium", () => {
  it("is the sum of its parts and floors the loading at D* (F7)", () => {
    const p = claimPremium({ cover: 25, poolPrice: 0.1, impact: 0.05, dStar: 0.12, pathMultiplier: 1.1, lambda: 0.3 });
    expect(p.curveUsd + p.feeUsd + p.loadingUsd + p.eventUsd + p.gasUsd).toBeCloseTo(p.totalUsd, 10);
    // p̄ = 0.105 < D* = 0.12, so the loaded part uses D*.
    expect(p.curveUsd + p.loadingUsd).toBeCloseTo(2 * 25 * 0.12 * 1.1 * 1.3, 10);
    expect(p.feeUsd).toBeCloseTo((2 * 25 * 0.105) / 49, 10);
  });

  it("depth follows the FINDINGS_v2 table (X = $10 at 10 % impact)", () => {
    expect(maxFillUsd(244, 0.1)).toBeCloseTo(10, 6);
    expect(maxFillUsd(1000, 0.05)).toBeCloseTo((10 * 1000) / 361, 6);
  });
});

describe("margin comparison", () => {
  it("liqAfterDeposit inverts marginToMoveLiq", () => {
    for (const side of ["long", "short"] as const) {
      const args = { side, sizeBase: 0.12, liq: side === "long" ? 56000 : 70000, maintenance: 0.0125 };
      const target = side === "long" ? 54000 : 72000;
      const dep = marginToMoveLiq({ ...args, target });
      expect(liqAfterDeposit({ ...args, deposit: dep })).toBeCloseTo(target, 6);
    }
  });
});

describe("quoteLevel", () => {
  const rung: Rung = {
    id: "t",
    asset: "BTC",
    direction: "down",
    barrier: 55000,
    window: "year-end",
    windowLabel: "Year-end",
    createdAt: 0,
    endsAt: 1_000_000 + 42 * 86400,
    seeded: true,
    seedUsd: 250,
    sigma: 0.45,
    pathMultiplier: 1.06,
    poolSkew: 1,
    eventAddOn: 0,
    openCoverUsd: 0,
    market: null,
  };

  it("sells inside the 1–35 % gate and refuses outside it", () => {
    expect(quoteLevel(rung, 62034, 10, 1_000_000).saleState).toBe("open");
    expect(quoteLevel({ ...rung, barrier: 61000 }, 62034, 10, 1_000_000).saleState).toBe("gate-high");
    expect(quoteLevel({ ...rung, barrier: 30000 }, 62034, 10, 1_000_000).saleState).toBe("gate-low");
    expect(quoteLevel({ ...rung, seeded: false }, 62034, 10, 1_000_000).saleState).toBe("not-seeded");
    expect(quoteLevel(rung, 62034, 10, rung.endsAt - 60).saleState).toBe("final-lock");
  });

  it("market odds are twice the pool price; historical odds apply m", () => {
    const q = quoteLevel(rung, 62034, 10, 1_000_000);
    expect(q.marketOdds).toBeCloseTo(2 * q.poolPrice, 12);
    expect(q.historicalOdds).toBeCloseTo(2 * q.dStar * 1.06, 12);
  });

  it("refuses sizes the pool cannot fill within 10 % impact", () => {
    const q = quoteLevel(rung, 62034, 100, 1_000_000);
    expect(q.maxFillUsd).toBeLessThan(100);
    expect(q.fillable).toBe(false);
  });
});
