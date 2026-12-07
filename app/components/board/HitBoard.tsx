"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { type Quoter, usePrices, useNow, useQuoter, useRungs } from "@/components/hooks";
import { useData, useLive } from "@/components/providers";
import { Badge, Card, InfoNote, Segmented, Skeleton, cx } from "@/components/ui";
import { POLICY } from "@/lib/constants";
import type { Asset, LevelQuote, PriceTick, Rung } from "@/lib/data";
import { duration, level, pct, price as fmtPrice, usd, utc } from "@/lib/format";
import { ASSET_INDEX } from "@/lib/chain/units";
import { eventNote, eventsInWindow } from "@/lib/events";
import { saleStateText } from "@/lib/quote";
import { ClaimTicket } from "./ClaimTicket";
import { MyClaims } from "./MyClaims";

type AssetFilter = "BTC" | "SOL";
type DirFilter = "both" | "up" | "down";

const SIZES = [10, 25, 50, 100] as const;

export function HitBoard() {
  const [asset, setAsset] = useState<AssetFilter>("BTC");
  const [dir, setDir] = useState<DirFilter>("both");
  const [size, setSize] = useState<(typeof SIZES)[number]>(10);
  const [sellableOnly, setSellableOnly] = useState(false);
  const [ticket, setTicket] = useState<Rung | null>(null);
  const [bought, setBought] = useState(0);
  const rungs = useRungs({ window: "year-end" });
  const prices = usePrices(["BTC", "SOL"]);
  const now = useNow(1000);
  const quoter = useQuoter();
  const { kind } = useData();
  const { status } = useLive();

  return (
    <div className="space-y-5">
      <Card className="p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label="Asset"
            value={asset}
            onChange={setAsset}
            options={[
              { value: "BTC", label: "BTC" },
              { value: "SOL", label: "SOL" },
            ]}
          />
          <Segmented
            label="Direction"
            value={dir}
            onChange={setDir}
            options={[
              { value: "both", label: "Both" },
              { value: "up", label: "▲ Up" },
              { value: "down", label: "▼ Down" },
            ]}
          />
          <Segmented
            label="Claim size"
            value={String(size) as `${(typeof SIZES)[number]}`}
            onChange={(v) => setSize(Number(v) as (typeof SIZES)[number])}
            options={SIZES.map((s) => ({ value: String(s) as `${(typeof SIZES)[number]}`, label: `$${s}` }))}
          />
          <label className="ml-auto flex items-center gap-2 text-sm font-medium text-ink-2">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={sellableOnly}
              onChange={(e) => setSellableOnly(e.target.checked)}
            />
            Selling now only
          </label>
        </div>
      </Card>

      {kind === "live" && status.phase !== "ready" && status.phase !== "loading" ? (
        <InfoNote tone={status.phase === "error" ? "bad" : "neutral"}>{status.message}</InfoNote>
      ) : kind === "live" && rungs && rungs.filter((r) => r.asset === asset).length === 0 ? (
        <InfoNote>No {asset} ladder levels are live on this deployment yet.</InfoNote>
      ) : !rungs || now === null || !prices[asset] ? (
        <div className="space-y-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-64" />
        </div>
      ) : (
        boardsOf(rungs.filter((r) => r.asset === asset), now).map((b) => (
          <Ladder
            key={b.endsAt}
            asset={asset}
            rungs={b.rungs}
            tick={prices[asset]!}
            now={now}
            cover={size}
            dir={dir}
            sellableOnly={sellableOnly}
            onPick={setTicket}
            quoter={quoter}
          />
        ))
      )}

      <Legend />
      <MyClaims refreshKey={bought} />
      <ClaimTicket rung={ticket} initialCover={size} onClose={() => setTicket(null)} onBought={() => setBought((b) => b + 1)} />
    </div>
  );
}

/**
 * One board per window end (the factory lists event-window rungs beside the year-end ladder), earliest
 * end first. Boards whose window has ended are left out unless nothing else is listed.
 */
export function boardsOf(rungs: Rung[], now: number): { endsAt: number; rungs: Rung[] }[] {
  const by = new Map<number, Rung[]>();
  for (const r of rungs) by.set(r.endsAt, [...(by.get(r.endsAt) ?? []), r]);
  const all = [...by.entries()].map(([endsAt, l]) => ({ endsAt, rungs: l })).sort((a, b) => a.endsAt - b.endsAt);
  const open = all.filter((b) => b.endsAt > now);
  return open.length ? open : all.slice(-1);
}

function Ladder({
  asset,
  rungs,
  tick,
  now,
  cover,
  dir,
  sellableOnly,
  onPick,
  quoter,
}: {
  asset: Asset;
  rungs: Rung[];
  tick: PriceTick;
  now: number;
  cover: number;
  dir: DirFilter;
  sellableOnly: boolean;
  onPick: (r: Rung) => void;
  quoter: Quoter;
}) {
  const spot = tick.price;
  const quotes = useMemo(
    () => rungs.map((r) => quoter(r, tick, cover, now)).filter((q): q is LevelQuote => q !== null),
    [rungs, tick, cover, now, quoter],
  );
  const keep = (q: LevelQuote) => (!sellableOnly || q.saleState === "open") && (dir === "both" || q.rung.direction === dir);
  const ups = quotes.filter((q) => q.rung.direction === "up" && keep(q)).sort((a, b) => b.rung.barrier - a.rung.barrier);
  const downs = quotes.filter((q) => q.rung.direction === "down" && keep(q)).sort((a, b) => b.rung.barrier - a.rung.barrier);
  const endsAt = rungs[0]?.endsAt ?? now;
  const live = quotes.filter((q) => q.saleState === "open").length;
  // scheduled events (FOMC, CPI…) from the deployment's on-chain tables, as the quotes price them
  const d = rungs[0]?.live?.deployment;
  const events = d ? eventsInWindow(d.tables.params.events, ASSET_INDEX[asset], now, endsAt) : [];
  const note = eventNote(events, endsAt, d ? Number(d.config.params.policy.eventLockS) : null, now);

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
        <div>
          <h2 className="text-xl font-bold tracking-tight">
            What will {asset} touch {byWhen(endsAt)}?
          </h2>
          <p className="mt-1 text-sm text-muted">
            Window ends <span className="num">{utc(endsAt, true)}</span> · <span className="num">{duration(endsAt - now)}</span>{" "}
            left · {live} of {quotes.length} levels selling now
          </p>
          {note ? <EventLine note={note} /> : null}
        </div>
        <div className="text-right">
          <div className="text-xs text-muted">{asset}/USD now</div>
          <div className="num text-2xl font-semibold">{fmtPrice(asset, spot)}</div>
        </div>
      </div>

      <div
        className="hidden grid-cols-[minmax(7rem,1.1fr)_1fr_1fr_minmax(9.5rem,1.2fr)_minmax(8rem,1fr)] gap-3 border-b border-line bg-surface-2 px-5 py-2 text-[11px] font-semibold uppercase tracking-wide text-muted md:grid"
        aria-hidden
      >
        <span>Level</span>
        <span>Market odds</span>
        <span>Historical odds</span>
        <span>${cover} claim</span>
        <span className="text-right">Sell back now</span>
      </div>

      <ul aria-label={`${asset} up levels`}>
        {ups.map((q) => (
          <LevelRow key={q.rung.id} q={q} onPick={onPick} />
        ))}
      </ul>
      <div className="relative flex items-center gap-3 bg-surface-2 px-4 py-2 sm:px-5" aria-label="Current price">
        <span className="h-2.5 w-2.5 rounded-full bg-ink" aria-hidden />
        <span className="text-xs font-semibold uppercase tracking-wide text-muted">Now</span>
        <span className="num text-sm font-semibold">{fmtPrice(asset, spot)}</span>
        <span className="h-px flex-1 bg-line-strong" aria-hidden />
      </div>
      <ul aria-label={`${asset} down levels`}>
        {downs.map((q) => (
          <LevelRow key={q.rung.id} q={q} onPick={onPick} />
        ))}
      </ul>
      {ups.length + downs.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-muted">No levels match these filters.</p>
      ) : null}
    </Card>
  );
}

function EventLine({ note }: { note: NonNullable<ReturnType<typeof eventNote>> }) {
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-2" role="note" aria-label="Scheduled events in this window">
      <Badge tone="accent">{note.gameDay ? "Game day" : "Event"}</Badge>
      <span>
        {note.title}
        {note.detail.length ? ` · ${note.detail.join(" · ")}` : ""}
        {note.pausedNow ? ` · sales are paused now around ${note.pausedNow.kind}` : ""}
      </span>
    </p>
  );
}

/** "by 1 January" for a year-end window, else the window's end date. */
function byWhen(endsAt: number): string {
  const d = new Date(endsAt * 1000);
  if (d.getUTCMonth() === 0 && d.getUTCDate() === 1 && d.getUTCHours() === 0) return "by 1 January";
  return `by ${utc(endsAt)}`;
}

function OddsBar({ market, historical }: { market: number; historical: number }) {
  return (
    <div className="mt-1 hidden h-1.5 w-full max-w-[9rem] rounded-full bg-surface-3 md:block" aria-hidden>
      <div className="h-1.5 rounded-full bg-accent" style={{ width: `${Math.min(100, market * 100)}%` }} />
      <div className="relative -mt-1.5 h-1.5">
        <span
          className="absolute top-[-2px] h-2.5 w-0.5 rounded bg-ink"
          style={{ left: `calc(${Math.min(100, historical * 100)}% - 1px)` }}
        />
      </div>
    </div>
  );
}

function LevelRow({ q, onPick }: { q: LevelQuote; onPick: (r: Rung) => void }) {
  const r = q.rung;
  const state = saleStateText(q);
  const open = q.saleState === "open";
  const dim = !open;
  return (
    <li className={cx("border-b border-line last:border-b-0", dim && "bg-surface")}>
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5 md:grid-cols-[minmax(7rem,1.1fr)_1fr_1fr_minmax(9.5rem,1.2fr)_minmax(8rem,1fr)]">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className={cx("text-[11px] font-bold", r.direction === "up" ? "text-up" : "text-down")}
              aria-label={r.direction === "up" ? "Up level" : "Down level"}
            >
              {r.direction === "up" ? "▲" : "▼"}
            </span>
            <span className={cx("num text-lg font-semibold", dim && "text-ink-2")}>{level(r.asset, r.barrier)}</span>
          </div>
          <div className="num text-xs text-muted">
            {q.distance > 0 ? "+" : "−"}
            {Math.abs(q.distance * 100).toFixed(1)}% from now
          </div>
        </div>

        <div className="text-right md:text-left">
          <div className="text-[11px] text-muted md:hidden">Market · Historical</div>
          <div className={cx("num font-semibold", dim ? "text-ink-2" : "text-ink")}>
            {pct(q.marketOdds)}
            <span className="text-muted md:hidden"> · {pct(q.historicalOdds)}</span>
          </div>
          <OddsBar market={q.marketOdds} historical={q.historicalOdds} />
        </div>
        <div className="num hidden font-semibold text-ink-2 md:block">{pct(q.historicalOdds)}</div>

        <div className="col-span-2 md:col-span-1">
          {open ? (
            <button
              type="button"
              onClick={() => onPick(r)}
              className={cx(
                "flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors",
                q.fillable
                  ? "border-accent/60 bg-accent-soft hover:border-accent"
                  : "border-line bg-surface-2 hover:border-line-strong",
              )}
              aria-label={`${r.asset} touches ${level(r.asset, r.barrier)}: pays ${usd(q.cover, { decimals: 0 })}, costs ${usd(q.premium.totalUsd)}`}
            >
              <span className="text-xs leading-tight text-ink-2">
                Pays <span className="num font-semibold text-ink">{usd(q.cover, { decimals: 0 })}</span>
                <span className="block text-[11px] text-muted">when {r.asset} touches {level(r.asset, r.barrier)}</span>
              </span>
              <span className="num text-sm font-bold text-ink">
                {q.fillable ? usd(q.premium.totalUsd) : `max ${usd(Math.floor(q.maxFillUsd), { decimals: 0 })}`}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-line px-3 py-2" title={state.long}>
              <Badge tone={q.saleState === "not-seeded" || q.saleState === "warming-up" ? "neutral" : "warn"}>{state.short}</Badge>
              <span className="truncate text-xs text-muted">{state.brief}</span>
            </div>
          )}
        </div>

        <div
          className={cx(
            "col-span-2 items-center justify-between text-xs text-muted md:col-span-1 md:block md:text-right",
            open ? "flex" : "hidden",
          )}
        >
          <span className="md:hidden">Sell back right after buying</span>
          <span className="num text-sm text-ink-2">{open ? `≈ ${usd(q.sellBackUsd)}` : "—"}</span>
        </div>
      </div>
    </li>
  );
}

function Legend() {
  const live = useData().kind === "live";
  return (
    <Card className="p-4 text-sm text-ink-2 sm:p-5">
      <h2 className="mb-2 font-semibold text-ink">Reading the board</h2>
      <dl className="grid gap-3 md:grid-cols-2">
        <div>
          <dt className="font-semibold text-ink">Market odds</dt>
          <dd>
            Twice the pm-AMM price of the level’s “close below” (or “close above”) rung. By the reflection principle, two of
            those digitals are worth about one touch claim.
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-ink">Historical odds</dt>
          <dd>
            How often prints touched comparable levels in two years of data: twice the oracle-anchored digital times the
            published path multiplier m. {live ? "Read from the deployment’s timelocked tables." : "Illustrative tables in this preview."}
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-ink">Claim price</dt>
          <dd>
            The premium, which is the most you can lose: the pm-AMM purchase and its 2% fee, a loading with the published
            margin λ = {Math.round(POLICY.lambda * 100)}%, and {usd(POLICY.proverGasUsd)} of prover gas.
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-ink">Not every level sells</dt>
          <dd>
            Sales run only while the anchored odds are between 1% and 35% and the pool can fill your size within 10% price
            impact. {live ? "The vault’s caps bound each claim, level and asset." : "Launch seeds 8 year-end levels; queued levels open at the next capital tier."}
          </dd>
        </div>
      </dl>
      <Link href="/how-it-works/" className="mt-3 inline-block font-semibold text-info underline-offset-2 hover:underline">
        How a touch claim works
      </Link>
    </Card>
  );
}
