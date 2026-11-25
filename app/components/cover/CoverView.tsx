"use client";

import { useEffect, useMemo, useState } from "react";
import { usePrices, useNow, useRungs } from "@/components/hooks";
import { useData, useWallet } from "@/components/providers";
import { Badge, Button, Card, InfoNote, Skeleton, cx } from "@/components/ui";
import type { WalletPositions } from "@/lib/data";
import { level, pct, price as fmtPrice, shortAddr, usd, utc } from "@/lib/format";
import { nextMondayUtc } from "@/lib/time";
import { MyClaims } from "@/components/board/MyClaims";
import { AddAirbag } from "./AddAirbag";
import { OpenAirbag } from "./OpenAirbag";
import { coverEligibility, viewPosition, type PositionView } from "./positionMath";

export function CoverView() {
  const w = useWallet();
  const { phoenix } = useData();
  const [loaded, setLoaded] = useState<{ address: string; data: WalletPositions } | null>(null);
  const [loadError, setLoadError] = useState<{ address: string; message: string } | null>(null);
  const { kind, env } = useData();
  const [active, setActive] = useState<PositionView | null>(null);
  const [bought, setBought] = useState(0);
  const prices = usePrices(["BTC", "SOL", "ETH"]);
  const now = useNow(1000);
  const rungs = useRungs({ window: "weekend" });

  const address = w.account?.address ?? null;
  useEffect(() => {
    if (!address) return;
    let alive = true;
    phoenix.getPositions(address).then(
      (d) => {
        if (alive) setLoaded({ address, data: d });
      },
      (e: unknown) => {
        if (alive) setLoadError({ address, message: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [address, phoenix]);
  const data = loaded && loaded.address === address ? loaded.data : null;

  const endsAt = now ? nextMondayUtc(now) : 0;
  const views = useMemo(
    () =>
      data && now
        ? data.positions.map((p) => viewPosition(p, prices[p.market]?.price ?? p.markPrice, endsAt, now))
        : [],
    [data, prices, endsAt, now],
  );

  if (!w.account) {
    return (
      <Card className="grid gap-6 p-6 md:grid-cols-[1.3fr_1fr] md:items-center">
        <div>
          <h2 className="text-xl font-bold tracking-tight">Connect to see your Phoenix positions</h2>
          <p className="mt-2 text-ink-2">
            Airbag reads your positions, their liquidation lines and the account each one lives in. It never trades or
            withdraws for you.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button variant="primary" size="lg" onClick={w.openDialog}>
              Connect wallet
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted">
            {kind === "mock"
              ? "No extension? Choose “Demo wallet” in the dialog to try it with mock positions."
              : "Positions are read from Phoenix mainnet (perp-api), with each liquidation line re-checked on-chain through Hawkeye."}
          </p>
        </div>
        <ul className="space-y-2 text-sm text-ink-2">
          <li className="rounded-xl border border-line p-3">
            <strong className="text-ink">Pyth-touch odds</strong> to your liquidation line before Monday 00:00 UTC.
          </li>
          <li className="rounded-xl border border-line p-3">
            <strong className="text-ink">Add Airbag</strong>: pick a level near your line, see the cost next to simply posting
            more margin.
          </li>
          <li className="rounded-xl border border-line p-3">
            <strong className="text-ink">Payout</strong> to your wallet, or straight into your own Phoenix account.
          </li>
        </ul>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        <span>
          Positions for <span className="num text-ink">{shortAddr(w.account.address, 6)}</span>
        </span>
        {data ? data.provenance === "live" ? <Badge tone="good">Phoenix mainnet · perp-api + Hawkeye</Badge> : <Badge tone="warn">Mock positions</Badge> : null}
        {now ? <span>· weekend window ends {utc(endsAt)}</span> : null}
      </div>
      {data?.note ? <InfoNote tone="accent">{data.note}</InfoNote> : null}
      {kind === "live" && env.cluster !== "mainnet" ? (
        <InfoNote>
          Phoenix runs on mainnet only. These positions are read from mainnet; cover bought on {env.cluster} pays to your wallet
          and is not bound to the position.
        </InfoNote>
      ) : null}
      {address && loadError?.address === address ? <InfoNote tone="bad">Could not read Phoenix positions: {loadError.message}</InfoNote> : null}
      {loadError?.address === address ? null : !data || !rungs || !now ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Skeleton className="h-56" />
          <Skeleton className="h-56" />
        </div>
      ) : data.positions.length === 0 ? (
        <Card className="p-6 text-ink-2">No open Phoenix positions on this wallet.</Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {views.map((v) => (
            <PositionCard key={v.p.id} v={v} onAdd={() => setActive(v)} eligible={coverEligibility(v, rungs)} />
          ))}
        </div>
      )}
      <MyClaims refreshKey={bought} />
      {kind === "live" && rungs ? <OpenAirbag rungs={rungs} /> : null}
      {rungs ? (
        <AddAirbag
          view={active}
          rungs={rungs}
          onClose={() => setActive(null)}
          onBought={() => setBought((b) => b + 1)}
        />
      ) : null}
    </div>
  );
}

function PositionCard({
  v,
  onAdd,
  eligible,
}: {
  v: PositionView;
  onAdd: () => void;
  eligible: ReturnType<typeof coverEligibility>;
}) {
  const p = v.p;
  const long = p.side === "long";
  const near = Math.abs(v.liqDistance) < 0.04;
  const markLabel = useData().kind === "mock" ? "Mark (mock)" : "Mark";
  return (
    <Card className="flex flex-col p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-lg font-bold">{p.market}-PERP</span>
            <Badge tone={long ? "up" : "down"}>{long ? "Long" : "Short"}</Badge>
          </div>
          <div className="mt-0.5 text-xs text-muted">
            {p.accountKind === "isolated" ? `Isolated subaccount #${p.subaccountIndex}` : "Cross account"} ·{" "}
            <span className="num">{shortAddr(p.traderAccount)}</span>
          </div>
        </div>
        <div className="text-right">
          <div className="text-xs text-muted">Effective leverage</div>
          <div className={cx("num text-lg font-semibold", v.leverage > 15 && "text-down")}>
            {Number.isFinite(v.leverage) ? `${v.leverage.toFixed(1)}×` : "—"}
          </div>
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
        <div>
          <dt className="text-xs text-muted">Size</dt>
          <dd className="num font-semibold">
            {Math.abs(p.sizeBase).toLocaleString("en-US", { maximumFractionDigits: 4 })} {p.market}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Entry</dt>
          <dd className="num font-semibold">{fmtPrice(p.market, p.entryPrice)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{markLabel}</dt>
          <dd className="num font-semibold">{fmtPrice(p.market, v.mark)}</dd>
        </div>
      </dl>

      <LiqGauge v={v} />

      <div className="mt-4 rounded-xl border border-line bg-surface-2 p-3">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm text-ink-2">Pyth-touch odds to your liquidation line before Monday 00:00 UTC</span>
          <span className={cx("num text-xl font-bold", v.touchOdds > 0.2 ? "text-down" : "text-ink")}>{pct(v.touchOdds)}</span>
        </div>
        <p className="mt-1 text-xs text-muted">
          How often a verified print reaches {level(p.market, p.liquidationPrice)} in a window like this one. Not the chance
          you are liquidated: Phoenix uses its own mark price.
        </p>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {eligible.ok ? (
          <Button variant="primary" onClick={onAdd}>
            Add Airbag
          </Button>
        ) : (
          <p className="text-sm text-muted">{eligible.reason}</p>
        )}
        {near && eligible.ok ? (
          <span className="text-xs text-warn">
            Close to the line: cover near it is expensive. Posting margin may suit you better.
          </span>
        ) : null}
      </div>
    </Card>
  );
}

function LiqGauge({ v }: { v: PositionView }) {
  const p = v.p;
  const dist = Math.abs(v.liqDistance);
  const span = Math.max(0.15, dist * 1.4);
  const pos = Math.min(1, dist / span);
  const long = p.side === "long";
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between text-sm">
        <span className="text-ink-2">Liquidation line</span>
        <span className="num font-semibold">
          {fmtPrice(p.market, p.liquidationPrice)}{" "}
          <span className={cx("text-xs", dist < 0.05 ? "text-down" : "text-muted")}>
            ({long ? "−" : "+"}
            {(dist * 100).toFixed(1)}%)
          </span>
        </span>
      </div>
      <div className="relative mt-2 h-8" aria-hidden>
        <div className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
        <div
          className="absolute top-1 h-6 w-0.5 bg-down-fill"
          style={long ? { left: `${(1 - pos) * 100}%` } : { left: `${pos * 100}%` }}
        />
        <div
          className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-ink"
          style={long ? { left: "100%" } : { left: "0%" }}
        />
      </div>
      <div className="flex justify-between text-[11px] text-muted">
        <span>{long ? "liquidation" : "mark"}</span>
        <span>{long ? "mark" : "liquidation"}</span>
      </div>
      <div className="mt-1 text-xs text-muted">
        Notional <span className="num">{usd(v.notional, { decimals: 0 })}</span> · equity{" "}
        <span className="num">{usd(v.equity, { decimals: 0 })}</span>
      </div>
    </div>
  );
}
