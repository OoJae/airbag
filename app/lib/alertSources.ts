/**
 * Where the alert watcher reads its observations. Live builds ask the indexer (no RPC call from the
 * browser for alerts): `/v1/odds` (pool and historical touch odds, touched, the stored spot), else
 * `/v1/rungs` on an indexer that predates it (pool odds and touched only); `/v1/payouts` for "paid";
 * `/v1/odds/quote` for the odds of a price level that is not listed. Mock builds price the demo board.
 */
import type { AlertTarget, Observation, OddsAlert } from "./alerts";
import { reached } from "./alerts";
import type { Asset } from "./data/types";

type Fetch = typeof fetch;

interface RungObs {
  marketOdds: number | null;
  historicalOdds: number | null;
  throughNow: boolean | null;
  touchedAt: number | null;
}

async function getJson(f: Fetch, url: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const r = await f(url, { headers: { accept: "application/json" } });
  let body: Record<string, unknown> = {};
  try {
    body = (await r.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { ok: r.ok, status: r.status, body };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One poll of the indexer for these alerts: an `observe(target)` for `applyPoll`. */
export async function observeFromIndexer(
  base: string,
  alerts: OddsAlert[],
  o: { fetch?: Fetch; spot?: (asset: Asset) => number | null } = {},
): Promise<(t: AlertTarget) => Observation | null> {
  const f: Fetch = o.fetch ?? ((...a: Parameters<Fetch>) => globalThis.fetch(...a));
  const rungs = new Map<string, RungObs>();
  const spots = new Map<string, number>();
  const odds = await getJson(f, `${base}/v1/odds`).catch(() => null);
  if (odds?.ok && Array.isArray(odds.body.rungs)) {
    for (const r of odds.body.rungs as Record<string, unknown>[]) {
      const pool = r.poolOdds as Record<string, unknown> | null;
      const hist = r.historical as Record<string, unknown> | null;
      const touched = r.touched === true;
      if (typeof r.rung === "string")
        rungs.set(r.rung, {
          marketOdds: touched ? 1 : num(pool?.touchOdds),
          historicalOdds: touched ? 1 : num(hist?.touchOdds),
          throughNow: typeof r.touched === "boolean" ? r.touched : null,
          touchedAt: num(r.lastProvenTouchAt),
        });
    }
    for (const [sym, s] of Object.entries((odds.body.spot ?? {}) as Record<string, Record<string, unknown> | null>)) {
      const p = num(s?.price);
      if (p !== null) spots.set(sym, p);
    }
  } else {
    // an indexer without the odds API: pool odds and touches from /v1/rungs
    const r = await getJson(f, `${base}/v1/rungs?limit=1000`).catch(() => null);
    if (r?.ok && Array.isArray(r.body.rungs)) {
      for (const x of r.body.rungs as Record<string, unknown>[]) {
        const pool = x.pool as Record<string, unknown> | null;
        // `touchedAt` here is the first proven touch: only a newer alert can miss it, never misfire on it
        if (typeof x.rung === "string") rungs.set(x.rung, { marketOdds: num(pool?.touchOddsReflection), historicalOdds: null, throughNow: null, touchedAt: num(x.touchedAt) });
      }
    }
  }
  // the newest payout per rung (block time)
  let paidAt: Map<string, number> | null = null;
  if (alerts.some((a) => a.when.kind === "paid")) {
    const p = await getJson(f, `${base}/v1/payouts?limit=500`).catch(() => null);
    if (p?.ok && Array.isArray(p.body.payouts)) {
      paidAt = new Map();
      for (const x of p.body.payouts as Record<string, unknown>[]) {
        const t = num(x.block_time);
        if (typeof x.rung === "string" && t !== null) paidAt.set(x.rung, Math.max(t, paidAt.get(x.rung) ?? 0));
      }
    }
  }
  // price levels with an odds condition: one quote each
  const quotes = new Map<string, { odds: number | null; reached: boolean }>();
  for (const a of alerts) {
    if (a.target.type !== "level" || a.when.kind !== "odds") continue;
    const t = a.target;
    const key = levelKey(t);
    if (quotes.has(key)) continue;
    const qs = new URLSearchParams({ asset: t.asset, level: String(t.level), direction: t.direction, end: String(t.endsAt) });
    const q = await getJson(f, `${base}/v1/odds/quote?${qs}`).catch(() => null);
    if (!q) continue;
    if (q.ok) quotes.set(key, { odds: num((q.body.historical as Record<string, unknown> | undefined)?.touchOdds), reached: false });
    else if (q.status === 400 && typeof q.body.error === "string" && /already reached/.test(q.body.error)) quotes.set(key, { odds: 1, reached: true });
  }
  return (t) => {
    if (t.type === "rung") {
      const r = t.rung ? rungs.get(t.rung) : undefined;
      if (!r && !paidAt) return null;
      // a rung missing from the answer has ended (or the read failed): unknown, not "untouched"
      return {
        marketOdds: r?.marketOdds ?? null,
        historicalOdds: r?.historicalOdds ?? null,
        throughNow: r?.throughNow ?? null,
        touchedAt: r?.touchedAt ?? null,
        paidAt: paidAt && t.rung ? (paidAt.get(t.rung) ?? null) : null,
      };
    }
    const spot = spots.get(t.asset) ?? o.spot?.(t.asset) ?? null;
    const q = quotes.get(levelKey(t));
    const through = q?.reached ? true : spot === null ? null : reached(t.direction, t.level, spot);
    return { marketOdds: null, historicalOdds: q?.odds ?? null, throughNow: through, touchedAt: null, paidAt: null };
  };
}

function levelKey(t: AlertTarget): string {
  return `${t.asset}|${t.direction}|${t.level}|${t.endsAt}`;
}
