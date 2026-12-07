"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useData, useLive } from "@/components/providers";
import { Badge, Button, Card, DirectionTag, InfoNote, Skeleton, Stat, cx } from "@/components/ui";
import { explorerUrl } from "@/lib/chain/env";
import { isoSeconds, level, price as fmtPrice, shortAddr, usd } from "@/lib/format";
import { latencyText, savedRow, savedTotals, type SavedRow } from "@/lib/payouts";
import { SavedCard } from "./SavedCard";

/** How often the wall re-reads the indexer while the page is open. */
const POLL_MS = 30_000;

/** Every payout the indexer has seen, with a share card. Live data only (the indexer's `/v1/payouts`). */
export function SavedWall() {
  const { kind, env } = useData();
  const { hub } = useLive();
  const indexer = hub?.indexer ?? null;
  const [state, setState] = useState<{ rows: SavedRow[] | null; error: string | null }>({ rows: null, error: null });

  useEffect(() => {
    if (!indexer) return;
    let alive = true;
    const read = () =>
      indexer.payouts(500).then(
        (l) => alive && setState({ rows: l.map(savedRow), error: null }),
        (e: unknown) => alive && setState((s) => ({ rows: s.rows, error: e instanceof Error ? e.message : String(e) })),
      );
    void read();
    const t = setInterval(() => void read(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [indexer]);

  if (kind !== "live") {
    return (
      <InfoNote>
        The wall lists real payouts read from the indexer. This build runs on demo data (NEXT_PUBLIC_DATA=mock), so there is
        nothing to list; the demo proofs are on the{" "}
        <Link href="/verify/" className="font-semibold text-info underline-offset-2 hover:underline">
          Verify page
        </Link>
        .
      </InfoNote>
    );
  }
  if (!indexer) {
    return <InfoNote>The wall needs an indexer (NEXT_PUBLIC_INDEXER_URL): payouts are listed from its /v1/payouts route.</InfoNote>;
  }
  return (
    <SavedWallView
      rows={state.rows}
      error={state.error}
      cluster={env.cluster}
      explorer={(sig) => explorerUrl(env, "tx", sig)}
    />
  );
}

/** The wall itself, from rows already read (tests render it directly). */
export function SavedWallView({
  rows,
  error,
  cluster,
  explorer,
}: {
  rows: SavedRow[] | null;
  error: string | null;
  cluster: string;
  explorer: (signature: string) => string;
}) {
  const params = useSearchParams();
  const [pick, setPick] = useState<string | null>(null);
  const wanted = pick ?? params?.get("claim") ?? null;
  const totals = useMemo(() => savedTotals(rows ?? []), [rows]);
  const selected = rows?.find((r) => r.claim === wanted) ?? rows?.[0] ?? null;
  const choose = (claim: string) => {
    setPick(claim);
    try {
      window.history.replaceState(null, "", `/saved/?claim=${encodeURIComponent(claim)}`);
    } catch {
      /* the card still switches; only the shareable URL is not updated */
    }
  };
  const testMoney = cluster !== "mainnet";

  if (!rows) {
    return error ? (
      <InfoNote tone="bad">Could not read payouts from the indexer ({error}). The wall retries every 30 s.</InfoNote>
    ) : (
      <div className="space-y-3" aria-busy="true" aria-label="Loading payouts">
        <Skeleton className="h-20" />
        <Skeleton className="h-48" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Card className="grid grid-cols-2 gap-4 p-4 sm:grid-cols-5 sm:p-5">
        <Stat label="Payouts" value={totals.count} />
        <Stat label="Cover paid" value={usd(totals.paidUsd)} sub={testMoney ? "test dUSDC" : undefined} />
        <Stat label="Median print → payout" value={latencyText(totals.medianLatency)} />
        <Stat label="Fastest" value={latencyText(totals.fastestLatency)} />
        <Stat label="Provers" value={totals.provers} sub="wallets that sent proofs" />
      </Card>

      {error ? <InfoNote tone="bad">The last refresh failed ({error}); showing the payouts read before it.</InfoNote> : null}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 sm:px-5">
          <h2 className="font-semibold">Every payout</h2>
          <Badge tone={testMoney ? "warn" : "good"}>{testMoney ? `${cluster} · test dUSDC` : cluster}</Badge>
        </div>
        {rows.length === 0 ? (
          <div className="px-4 py-10 text-center sm:px-5">
            <p className="font-semibold">No payouts yet on this deployment.</p>
            <p className="mt-1 text-sm text-muted">
              A claim is paid when a verified Pyth print reaches its level and someone submits the proof. Each one shows up here
              with its print and how long the payout took.
            </p>
          </div>
        ) : (
          <>
            <div
              className="hidden grid-cols-[minmax(10rem,1.3fr)_minmax(6rem,0.7fr)_minmax(12rem,1.4fr)_minmax(6rem,0.7fr)_minmax(10rem,1fr)] gap-3 border-b border-line bg-surface-2 px-5 py-2 text-[11px] font-semibold uppercase tracking-wide text-muted lg:grid"
              aria-hidden
            >
              <span>Level</span>
              <span>Cover paid</span>
              <span>Touching print</span>
              <span>Print → payout</span>
              <span className="text-right">Proof</span>
            </div>
            <ul className="divide-y divide-line">
              {rows.map((r) => (
                <PayoutRow
                  key={r.claim}
                  r={r}
                  explorer={explorer}
                  selected={selected?.claim === r.claim}
                  onCard={() => choose(r.claim)}
                />
              ))}
            </ul>
          </>
        )}
        <p className="border-t border-line px-4 py-3 text-xs text-muted sm:px-5">
          From the indexer: each payout’s prove transaction, the signed Pyth print it cited and the claim’s terms. Latency runs
          from the print’s publish time to the block that paid. Every row links to the Verify page, which re-runs the
          program’s checks in your browser from chain data, and to the transaction on the Solana explorer.
          {testMoney ? " Devnet: test dUSDC, no real money, and no real users are claimed." : ""}
        </p>
      </Card>

      {selected ? <ShareSection row={selected} totals={totals} cluster={cluster} /> : null}
    </div>
  );
}

function PayoutRow({ r, explorer, selected, onCard }: { r: SavedRow; explorer: (sig: string) => string; selected: boolean; onCard: () => void }) {
  const asset = r.asset ?? "BTC";
  return (
    <li className={cx("px-4 py-3 sm:px-5", selected && "bg-surface-2")}>
      <div className="grid grid-cols-[1fr_auto] items-start gap-x-4 gap-y-2 lg:grid-cols-[minmax(10rem,1.3fr)_minmax(6rem,0.7fr)_minmax(12rem,1.4fr)_minmax(6rem,0.7fr)_minmax(10rem,1fr)] lg:items-center">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {r.direction ? <DirectionTag direction={r.direction} compact /> : null}
            <span className="num font-semibold">
              {r.asset ?? "?"} {r.level !== null ? level(asset, r.level) : "—"}
            </span>
            {r.product ? <Badge>{r.product}</Badge> : null}
          </div>
          <div className="num mt-0.5 text-xs text-muted">
            paid {r.paidAt !== null ? isoSeconds(r.paidAt) : "—"} · rule ({r.rule ?? "?"})
          </div>
        </div>
        <div className="text-right lg:text-left">
          <div className="num font-semibold">{usd(r.coverUsd)}</div>
          <div className="text-xs text-muted lg:hidden">{latencyText(r.latencySeconds)} after the print</div>
        </div>
        <div className="col-span-2 min-w-0 lg:col-span-1">
          <div className="num text-sm">
            <span className="text-muted lg:hidden">Print </span>
            {r.printPrice !== null ? fmtPrice(asset, r.printPrice) : "—"}
          </div>
          <div className="num text-xs text-muted">published {r.publishTime !== null ? isoSeconds(r.publishTime) : "—"}</div>
        </div>
        <div className="num hidden font-semibold lg:block">{latencyText(r.latencySeconds)}</div>
        <div className="col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm lg:col-span-1 lg:justify-end">
          <span className="num text-xs text-muted" title={r.prover ?? undefined}>
            prover {r.prover ? shortAddr(r.prover, 4) : "—"}
          </span>
          <Link href={`/verify/live/?claim=${r.claim}`} className="font-semibold text-info underline-offset-2 hover:underline">
            Verify
          </Link>
          <a href={explorer(r.signature)} target="_blank" rel="noreferrer" className="font-semibold text-info underline-offset-2 hover:underline">
            Explorer ↗
          </a>
          <button type="button" onClick={onCard} className="font-semibold text-info underline-offset-2 hover:underline" aria-pressed={selected}>
            Card
          </button>
        </div>
      </div>
    </li>
  );
}

function ShareSection({ row, totals, cluster }: { row: SavedRow; totals: ReturnType<typeof savedTotals>; cluster: string }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [copied, setCopied] = useState(false);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const shareUrl = `${origin}/saved/?claim=${row.claim}`;
  const verifyUrl = `${origin}/verify/live/?claim=${row.claim}`;

  async function downloadPng() {
    const svg = svgRef.current;
    if (!svg) return;
    const xml = new XMLSerializer().serializeToString(svg);
    const img = new Image();
    img.decoding = "async";
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    await img.decode().catch(() => undefined);
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, 1200, 630);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `airbag-saved-${shortAddr(row.claim, 4).replace("…", "-")}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }, "image/png");
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  async function nativeShare() {
    if (!navigator.share) return copyLink();
    await navigator
      .share({ title: "Saved by Airbag", text: `${usd(row.coverUsd)} paid ${latencyText(row.latencySeconds)} after the print`, url: shareUrl })
      .catch(() => undefined);
  }

  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Share card</h2>
          <p className="text-sm text-muted">Pick “Card” on any row to draw it here.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={copyLink}>
            {copied ? "Link copied" : "Copy link"}
          </Button>
          <Button size="sm" onClick={downloadPng}>
            Download PNG
          </Button>
          <Button size="sm" variant="primary" onClick={nativeShare}>
            Share
          </Button>
        </div>
      </div>
      <SavedCard ref={svgRef} row={row} totals={totals} cluster={cluster} verifyUrl={verifyUrl} />
    </Card>
  );
}
