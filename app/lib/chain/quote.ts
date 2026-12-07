/**
 * Exact quotes for live rungs.
 *
 * `ticketQuote` (@airbag/sdk) runs the `buy_claim` pricing path in the WASM engine: table entry at
 * the cited print's k and τ (dearer bucket near boundaries), gate D*, the sales band, the pool
 * z-band around the anchor smile's D* (docs/TABLES.md V2.12), the up-rung refusal (V2.15), the floored quote for exactly 2X YES, the replica pm-AMM swap and the program's
 * `buy_cost`. With no slippage band, its `maxPremium` is what the program charges, base unit for
 * base unit, if the pool, the print and the clock are as quoted (verified in the SDK's VM test and
 * again in app/tests/live.vm.test.ts).
 *
 * Slippage band: `amount_in` is raised by `slippageBps` so the swap still mints at least 2X YES if
 * another buyer moves the pool first (any YES above 2X stays in the buyer's wallet), and
 * `max_premium` is the program's `buy_cost` at that amount, raised by the same band to absorb a
 * newer print or a later second (D* and the table bucket can move). The program refuses the buy if
 * either bound is crossed; nothing is charged beyond `max_premium`.
 */
import {
  type AirbagEngine,
  type PremiumBreakdown as ChainPremium,
  SwapDirection,
  type Ticket,
  WasmError,
  entryInSalesBand,
  inSalesBandFx,
  ticketQuote,
} from "@airbag/sdk";
import { POLICY } from "../constants";
import type { LevelQuote, Rung, SaleState } from "../data/types";
import type { PremiumBreakdown } from "../pricing";
import { reflectionApprox, touchProb, SECONDS_PER_YEAR } from "../pricing";
import { type LiveRung, SLOT_SECONDS } from "./deployment";
import type { LivePrint } from "./prints";
import { fx, pythToNumber, usdcToNumber } from "./units";

export const MIN_COVER = 1_000_000n; // programs/airbag_claims/src/constants.rs MIN_COVER
export const DEFAULT_SLIPPAGE_BPS = 50;
const INV_SEEDED = 1; // programs/airbag_vault/src/state.rs
const RUNG_LIVE = 1; // programs/airbag_rungs/src/state.rs

export interface Capacity {
  tierCap: bigint;
  /** Largest cover the vault's caps admit right now (min of every cap's headroom). */
  available: bigint;
  /** Which cap binds, in words. */
  binding: string;
}

export interface ExactQuote {
  rung: LiveRung;
  print: LivePrint;
  /** The chain clock the quote assumes. */
  now: bigint;
  cover: bigint;
  slippageBps: number;
  ticket: Ticket;
  /** Signed `amount_in` (the ticket's exact amount plus the band). */
  amountIn: bigint;
  /** Signed `max_premium`. */
  maxPremium: bigint;
  /** The premium the program computes at `amountIn` if nothing moves. */
  premium: bigint;
  breakdown: ChainPremium;
  /** Inner swap `min_output` = 2X (exactly what is escrowed). */
  minOutput: bigint;
  tokensOut: bigint;
  /** YES above 2X that stays with the buyer at `amountIn`. */
  extraYes: bigint;
  /** USDC a sell-back of the 2X YES would return right after this buy (replica, before fees move). */
  sellBack: bigint;
  capacity: Capacity;
  /** Largest cover filling within the 10% average-impact rule (FINDINGS_v2 §1.2), base units. */
  depthCap: bigint;
  /** Off-chain-checkable reasons the program would refuse this buy now. */
  blockers: string[];
  /**
   * The cited print would not pass the buy gate at `now` (older than the staleness limit, more
   * than 2 s ahead of the clock, or its confidence too wide): the buy flow waits for the next
   * one, and the preflight refuses to send on it (docs/TABLES.md V2.19 C2).
   */
  printStale: boolean;
}

const bps = (a: bigint, b: bigint | number) => (a * BigInt(b)) / 10_000n;
const ceilBps = (a: bigint, b: number) => a + (a * BigInt(b) + 9_999n) / 10_000n;

export function capacityOf(engine: AirbagEngine, r: LiveRung, now: bigint): Capacity {
  const d = r.deployment;
  const p = d.vault.params;
  const v = d.vault;
  const reserve = d.reserveAmount;
  const tierCap = p.tierCaps[p.tier] ?? 0n;
  const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  let rungCap = bps(reserve, p.rungCapBpsOfReserve);
  if (p.rungCapPoolMultiple > 0n && r.inventory) {
    const value = engine.poolValueNow(r.marketData, now);
    const own = engine.ownPoolValue(value, r.inventory.lpShares, r.market.totalLpShares);
    rungCap = rungCap < own * p.rungCapPoolMultiple ? rungCap : own * p.rungCapPoolMultiple;
  }
  const ad = Math.min(r.rung.asset, 3) * 2 + (r.rung.direction & 1);
  const cls = r.rung.class;
  const caps: [string, bigint][] = [
    [`the ${usdcToNumber(tierCap)} USDC per-claim tier cap`, tierCap],
    ["the reserve's free balance", sub(reserve, v.lockedTotal)],
    ["this level's share of the reserve", sub(rungCap, r.inventory?.lockedCover ?? 0n)],
    ["the asset-direction cap", sub(bps(reserve, p.assetDirCapBps), v.lockedByAssetDir[ad] ?? 0n)],
    [cls === 0 ? "the cover class cap" : "the ladder class cap", sub(bps(reserve, p.classCapBps[cls] ?? 0n), v.lockedByClass[cls] ?? 0n)],
  ];
  let best = caps[0]!;
  for (const c of caps) if (c[1] < best[1]) best = c;
  return { tierCap, available: best[1], binding: best[0] };
}

/** Largest whole-dollar cover whose average fill is within `maxImpact` of the pool price. */
export function depthCapOf(engine: AirbagEngine, r: LiveRung, now: bigint, upper: bigint, maxImpact = POLICY.maxAvgImpact): bigint {
  const ok = (cover: bigint) => {
    try {
      const q = engine.quoteExactOut(r.marketData, now, SwapDirection.UsdcToYes, 2n * cover, r.guards);
      return fx(q.avgFill) <= fx(q.priceBefore) * (1 + maxImpact);
    } catch {
      return false;
    }
  };
  const step = 1_000_000n;
  let lo = 0n;
  let hi = upper / step;
  if (hi <= 0n) return 0n;
  if (ok(hi * step)) return hi * step;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (ok(mid * step)) lo = mid;
    else hi = mid;
  }
  return lo * step;
}

export function vaultHalted(r: LiveRung, now: bigint): boolean {
  const v = r.deployment.vault;
  return v.pmAmmHalted || now < v.globalHaltedUntil || now < (v.assetHaltedUntil[r.rung.asset] ?? 0n);
}

/** The exact quote for `cover` at `now` against the print the buy will cite. */
export function exactQuote(
  engine: AirbagEngine,
  r: LiveRung,
  print: LivePrint,
  cover: bigint,
  now: bigint,
  opts: { slippageBps?: number; depthCap?: bigint } = {},
): ExactQuote {
  const d = r.deployment;
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const vol = d.vol[r.rung.asset];
  if (!vol) throw new Error("the volatility sampler for this asset has not started");
  const ticket = ticketQuote({
    engine,
    market: r.marketData,
    guards: r.guards,
    rung: r.rung,
    tables: d.tables.params,
    policy: d.config.params.policy,
    vol,
    print: { price: print.price, exponent: print.exponent, publishTime: print.publishTime, conf: print.conf },
    cover,
    now,
  });
  const exactIn = ticket.quote.amountIn;
  const amountIn = slippageBps > 0 ? ceilBps(exactIn, slippageBps) : exactIn;
  const swapped = engine.swap(r.marketData, now, SwapDirection.UsdcToYes, amountIn, 2n * cover, r.guards);
  const params = engine.premiumParams(ticket.pathMultE4, d.tables.params.marginBps, ticket.eventBps, d.tables.params.gasUsdc);
  const cost = engine.buyCost(cover, amountIn, swapped.swap.output, ticket.dstar, params);
  const maxPremium = slippageBps > 0 ? ceilBps(cost.total, slippageBps) : cost.total;
  let sellBack = 0n;
  try {
    sellBack = engine.swap(swapped.market, now, SwapDirection.YesToUsdc, 2n * cover, 0n).swap.userReceives;
  } catch {
    sellBack = 0n;
  }
  const capacity = capacityOf(engine, r, now);
  const depthCap = opts.depthCap ?? depthCapOf(engine, r, now, capacity.available < capacity.tierCap ? capacity.available : capacity.tierCap);
  const blockers: string[] = [];
  const cfg = d.config;
    if (cfg.salesPaused) blockers.push("Sales are paused by the guardian.");
  if (cfg.oracleOutageSince !== 0n) blockers.push("A pinned oracle program changed; sales wait for the re-pin.");
  if (vaultHalted(r, now)) blockers.push("A breaker paused sales on this asset.");
  if (r.rung.status !== RUNG_LIVE) blockers.push("This level has settled.");
  if (!r.inventory || r.inventory.status !== INV_SEEDED) blockers.push("This level is not seeded (or its liquidity was withdrawn at the final lock).");
  if (!r.escrow) blockers.push("The level's claim escrow is not initialised yet.");
  if (!r.alt) blockers.push(r.altNote ?? "No lookup table for this level.");
  else if (r.warmup && !r.warmup.ready) blockers.push(warmupText(r.warmup.slotsLeft));
  if (print.defect) blockers.push(`The price account cannot be cited: ${print.defect}.`);
  if (ticket.saleWindow === "too-late") blockers.push("Sales close 10 minutes before the window ends.");
  if (ticket.saleWindow === "event-lock") blockers.push("Sales pause around a scheduled event.");
  if (!ticket.volFresh) blockers.push("The volatility sampler is stale; sales resume after the next sample.");
  if (ticket.upRefused) blockers.push("This up level is too close to spot for its horizon: the gate refuses it while a larger volatility smile could lower its odds.");
  // the band on every entry the premium considers (docs/TABLES.md V2.19 S1), unfloored (C6)
  if (!ticket.inSalesBand || !entryInSalesBand(ticket, cfg.params.policy)) blockers.push("Anchored odds are outside the 1–35% sales band.");
  if (!ticket.inPoolBand) blockers.push("The pool is away from the oracle anchor; sales resume after the keeper re-anchors.");
  if (cover < MIN_COVER) blockers.push("The minimum cover is 1 USDC.");
  if (cover > capacity.available) blockers.push(`Above ${capacity.binding}: at most ${usdcToNumber(capacity.available).toFixed(2)} USDC now.`);
  return {
    rung: r,
    print,
    now,
    cover,
    slippageBps,
    ticket,
    amountIn,
    maxPremium,
    premium: cost.total,
    breakdown: cost.premium,
    minOutput: 2n * cover,
    tokensOut: swapped.swap.output,
    extraYes: swapped.swap.output - 2n * cover,
    sellBack,
    capacity,
    depthCap,
    blockers,
    printStale: !ticket.printFresh,
  };
}

/** Why a warming level is not offered, with the wait in seconds (about 0.4 s per slot). */
export function warmupText(slotsLeft: number): string {
  const s = Math.max(1, Math.ceil(slotsLeft * SLOT_SECONDS));
  return `This level's lookup table is warming up (about ${s} s): until the network has rooted it, a buy would be dropped without an error.`;
}

/** Sale state for the board from an exact quote (or from chain state when the quote failed). */
export function saleStateOf(r: LiveRung, q: ExactQuote | null, now: bigint, touched: boolean): SaleState {
  if (r.rung.status !== RUNG_LIVE || now >= r.rung.endTs) return "ended";
  if (touched) return "touched";
  if (!r.inventory || r.inventory.status !== INV_SEEDED) return "not-seeded";
  if (r.warmup && !r.warmup.ready) return "warming-up";
  if (!q) return "final-lock";
  if (q.ticket.saleWindow !== "open") return "final-lock";
  const pol = r.deployment.config.params.policy;
  // the sales band exactly as `check_sales_band` (unfloored), on every entry the premium
  // considers (docs/TABLES.md V2.19 S1, C6); above the band on any entry reads "high"
  if (!entryInSalesBand(q.ticket, pol)) return inSalesBandFx(q.ticket.dstarHi, 0n, pol.maxDstarBps) ? "gate-low" : "gate-high";
  // an up level the gate refuses for the smile regime (docs/TABLES.md V2.15) is too close to
  // spot for its horizon: shown as "Too close"; sales resume if the price moves away
  if (q.ticket.upRefused) return "gate-high";
  return "open";
}

export function premiumToDisplay(b: ChainPremium, pBar: number, cover: bigint): PremiumBreakdown {
  const totalUsd = usdcToNumber(b.total);
  return {
    avgPrice: pBar,
    curveUsd: usdcToNumber(b.poolCost),
    feeUsd: usdcToNumber(b.fee),
    loadingUsd: usdcToNumber(b.pathLoading + b.margin),
    eventUsd: usdcToNumber(b.event),
    gasUsd: usdcToNumber(b.gas),
    totalUsd,
    ratePerDollar: cover > 0n ? totalUsd / usdcToNumber(cover) : 0,
  };
}

/** A board/ticket row for a live rung, priced by the engine at `nowS` against `print`. */
export function liveLevelQuote(
  engine: AirbagEngine,
  rung: Rung,
  print: LivePrint,
  coverUsd: number,
  nowS: number,
  opts: { slippageBps?: number } = {},
): LevelQuote {
  const r = rung.live!;
  const now = BigInt(Math.floor(nowS));
  const spot = pythToNumber(print.price, print.exponent);
  const touched = rung.direction === "down" ? spot <= rung.barrier : spot >= rung.barrier;
  const cover = BigInt(Math.max(1, Math.round(coverUsd * 100))) * 10_000n;
  let q: ExactQuote | null = null;
  let err: string | null = null;
  try {
    q = exactQuote(engine, r, print, cover, now, opts);
  } catch (e) {
    err = e instanceof WasmError ? `The engine refused this quote (${e.message}).` : e instanceof Error ? e.message : String(e);
  }
  const pool = (() => {
    try {
      return fx(engine.poolState(r.marketData).poolPrice);
    } catch {
      return 0;
    }
  })();
  const saleState = saleStateOf(r, q, now, touched);
  const dStar = q ? Number(q.ticket.dstarBps) / 10_000 : 0;
  const m = q ? q.ticket.pathMultE4 / 10_000 : rung.pathMultiplier;
  const sigma = q ? fx(engine.sigmaEff(r.deployment.vol[r.rung.asset]!.varBits, q.ticket.smileE4)) : rung.sigma;
  const secondsLeft = Number(r.rung.endTs - now);
  const tauYears = Math.max(secondsLeft, 0) / SECONDS_PER_YEAR;
  const maxFill = q ? (q.depthCap < q.capacity.available ? q.depthCap : q.capacity.available) : 0n;
  const blockers = q ? q.blockers : [err ?? "No quote."];
  const premium = q
    ? premiumToDisplay(q.breakdown, fx(q.ticket.quote.pBar), cover)
    : { avgPrice: 0, curveUsd: 0, feeUsd: 0, loadingUsd: 0, eventUsd: 0, gasUsd: 0, totalUsd: 0, ratePerDollar: 0 };
  return {
    rung,
    spot,
    distance: rung.barrier / spot - 1,
    dStar,
    poolPrice: pool,
    marketOdds: touched ? 1 : reflectionApprox(pool),
    historicalOdds: touched ? 1 : Math.min(0.99, 2 * dStar * Math.max(1, m)),
    modelTouch: touchProb({ spot, barrier: rung.barrier, sigma, tauYears, direction: rung.direction }),
    cover: coverUsd,
    premium,
    maxFillUsd: usdcToNumber(maxFill),
    fillable: saleState === "open" && blockers.length === 0,
    sellBackUsd: q ? usdcToNumber(q.sellBack) : 0,
    saleState,
    secondsLeft,
    exact: q ?? undefined,
    blockers,
  };
}
