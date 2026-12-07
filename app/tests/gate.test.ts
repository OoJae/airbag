// @vitest-environment node
// The app's agreement with the buy gate (docs/TABLES.md V2.19): the board's "gate-low" /
// "gate-high" follow `check_sales_band` exactly (unfloored D*, on every entry the premium
// considers: C6, S1), and the buy preflight refuses a print the program would refuse
// (stale, more than 2 s ahead of the clock, or its confidence too wide: C2) with a readable
// reason, so nothing is sent.
import type { Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import type { LiveRung } from "@/lib/chain/deployment";
import { type ExactQuote, saleStateOf } from "@/lib/chain/quote";
import { printRefusal } from "@/lib/chain/trade";

const FX = 1n << 48n;
/** D* `bps` (may be fractional, as a rational num/den) in I80F48 bits, rounded down, plus `extraBits`. */
const fxOfBps = (num: bigint, den = 1n, extraBits = 0n) => (num * FX) / (10_000n * den) + extraBits;

const policy = { minDstarBps: 100n, maxDstarBps: 3_500n, buyMaxStalenessS: 8n, buyMaxConfBps: 25n, maxFutureSkewS: 10n };

const rung = {
  address: "11111111111111111111111111111111" as Address,
  rung: { status: 1, endTs: 4_000_000_000n } as never,
  inventory: { status: 1 } as never,
  alt: { address: "11111111111111111111111111111111" as Address, addresses: [] },
  altNote: null,
  warmup: null,
  deployment: { config: { params: { policy } } } as never,
} as unknown as LiveRung;

function quote(dstarLo: bigint, dstarHi: bigint, o: { upRefused?: boolean } = {}): ExactQuote {
  return {
    ticket: { saleWindow: "open", dstar: dstarHi, dstarBps: (dstarHi * 10_000n) >> 48n, dstarLo, dstarHi, upRefused: o.upRefused ?? false },
    blockers: [],
  } as unknown as ExactQuote;
}

describe("sale state = check_sales_band (unfloored, every considered entry)", () => {
  it("a D* that floors to 3,500 bps but is above 35 % is gate-high (C6)", () => {
    const edge = fxOfBps(3_500n); // exactly 35 %: in band
    expect(saleStateOf(rung, quote(edge, edge), 1_000n, false)).toBe("open");
    const above = edge + 1n; // floors to 3,500 bps
    expect((above * 10_000n) >> 48n).toBe(3_500n);
    expect(saleStateOf(rung, quote(above, above), 1_000n, false)).toBe("gate-high");
  });

  it("a D* just below 1 % is gate-low, even though it rounds to 100 bps", () => {
    const below = fxOfBps(100n) - 1n; // 0.01 · 2^48 is not an integer: its floor is below 1 %
    expect(saleStateOf(rung, quote(below, below), 1_000n, false)).toBe("gate-low");
    const atMin = fxOfBps(100n) + 1n; // the smallest D* ≥ 1 %
    expect(saleStateOf(rung, quote(atMin, atMin), 1_000n, false)).toBe("open");
  });

  it("the band holds on both entries of a Monday end in its last 8.8 d (S1)", () => {
    // the frozen-class entry in band, the to-Monday entry above it: not sellable
    expect(saleStateOf(rung, quote(fxOfBps(3_000n), fxOfBps(3_600n)), 1_000n, false)).toBe("gate-high");
    // one entry below the band: low
    expect(saleStateOf(rung, quote(fxOfBps(50n), fxOfBps(500n)), 1_000n, false)).toBe("gate-low");
    expect(saleStateOf(rung, quote(fxOfBps(500n), fxOfBps(900n)), 1_000n, false)).toBe("open");
    // the up refusal still reads "too close"
    expect(saleStateOf(rung, quote(fxOfBps(500n), fxOfBps(900n), { upRefused: true }), 1_000n, false)).toBe("gate-high");
  });
});

describe("preflight print refusal (C2)", () => {
  const at = 1_000_000n;
  const price = 6_000_000_000_000n;
  const re = (publishTime: bigint, conf: bigint, t: { printTimeOk: boolean; printConfOk: boolean }) =>
    ({ print: { price, conf, publishTime }, ticket: { ...t, printFresh: t.printTimeOk && t.printConfOk } }) as unknown as Pick<ExactQuote, "ticket" | "print">;

  it("a fresh print passes", () => {
    expect(printRefusal(re(at - 3n, price / 10_000n, { printTimeOk: true, printConfOk: true }), policy, at)).toBeNull();
  });

  it("a print more than 2 s ahead of the landing clock is refused (FuturePrint), with the skew", () => {
    const m = printRefusal(re(at + 3n, price / 10_000n, { printTimeOk: false, printConfOk: true }), policy, at);
    expect(m).toMatch(/3 s ahead of the network clock \(a buy accepts at most 2 s\)/);
    expect(m).toMatch(/Nothing was sent/);
  });

  it("a stale print is refused with its age", () => {
    expect(printRefusal(re(at - 9n, price / 10_000n, { printTimeOk: false, printConfOk: true }), policy, at)).toMatch(/at most 8 s old, the latest is 9 s old/);
  });

  it("a print whose confidence is wider than buy_max_conf_bps is refused (ConfTooWide)", () => {
    const m = printRefusal(re(at - 1n, (price * 30n) / 10_000n, { printTimeOk: true, printConfOk: false }), policy, at);
    expect(m).toMatch(/confidence band is too wide.*±0\.3% of the price, the limit is 0\.25%/);
  });
});
