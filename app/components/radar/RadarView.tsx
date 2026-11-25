"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePrices, useNow } from "@/components/hooks";
import { useData } from "@/components/providers";
import { Badge, Button, Card, InfoNote, Skeleton, cx } from "@/components/ui";
import { isSolanaAddress } from "@/lib/base58";
import type { WalletPositions } from "@/lib/data";
import { pct, price as fmtPrice, shortAddr, usd, utc } from "@/lib/format";
import { SECONDS_PER_YEAR, closeBeyondProb } from "@/lib/pricing";
import { nextMondayUtc } from "@/lib/time";
import { viewPosition, type PositionView } from "@/components/cover/positionMath";
import { ShareCard } from "./ShareCard";

function readWalletParam(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("wallet")?.trim() ?? "";
}

export function RadarView() {
  const { phoenix } = useData();
  const [input, setInput] = useState(() => readWalletParam());
  const [wallet, setWallet] = useState<string | null>(() => {
    const w = readWalletParam();
    return w && isSolanaAddress(w) ? w : null;
  });
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ wallet: string; data: WalletPositions } | null>(null);
  const [loadError, setLoadError] = useState<{ wallet: string; message: string } | null>(null);
  const prices = usePrices(["BTC", "SOL", "ETH"]);
  const now = useNow(1000);
  const samples = phoenix.sampleWallets();

  useEffect(() => {
    if (!wallet) return;
    let alive = true;
    phoenix.getPositions(wallet).then(
      (d) => {
        if (alive) setLoaded({ wallet, data: d });
      },
      (e: unknown) => {
        if (alive) setLoadError({ wallet, message: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [wallet, phoenix]);
  const data = loaded && loaded.wallet === wallet ? loaded.data : null;

  function submit(addr: string) {
    const a = addr.trim();
    if (!isSolanaAddress(a)) {
      setError("That is not a Solana address (base58, 32 bytes).");
      return;
    }
    setError(null);
    setInput(a);
    setWallet(a);
    const url = new URL(window.location.href);
    url.searchParams.set("wallet", a);
    window.history.replaceState(null, "", url.toString());
  }

  const endsAt = now ? nextMondayUtc(now) : 0;
  const views = useMemo(
    () =>
      data && now
        ? data.positions.map((p) => viewPosition(p, prices[p.market]?.price ?? p.markPrice, endsAt, now))
        : [],
    [data, prices, endsAt, now],
  );

  return (
    <div className="space-y-5">
      <Card className="p-4 sm:p-5">
        <form
          className="flex flex-col gap-3 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            submit(input);
          }}
        >
          <label htmlFor="wallet" className="sr-only">
            Phoenix wallet address
          </label>
          <input
            id="wallet"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Paste any Phoenix wallet address"
            spellCheck={false}
            autoComplete="off"
            className="num h-12 min-w-0 flex-1 rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink placeholder:text-muted"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "wallet-error" : undefined}
          />
          <Button variant="primary" size="lg" type="submit">
            Scan
          </Button>
        </form>
        {error ? (
          <p id="wallet-error" className="mt-2 text-sm text-bad">
            {error}
          </p>
        ) : null}
        {samples.length ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
          <span>Try:</span>
          {samples.map((s) => (
            <button
              key={s.address}
              type="button"
              onClick={() => submit(s.address)}
              className="rounded-full border border-line px-2.5 py-1 font-semibold text-ink-2 hover:bg-surface-2"
            >
              {s.label}
            </button>
          ))}
        </div>
        ) : (
          <p className="mt-3 text-xs text-muted">Reads Phoenix mainnet through its public API, then re-checks each liquidation line on-chain with Hawkeye.</p>
        )}
      </Card>

      {wallet && loadError?.wallet === wallet ? <InfoNote tone="bad">Could not read this wallet: {loadError.message}</InfoNote> : null}
      {wallet && !data && loadError?.wallet !== wallet ? <Skeleton className="h-48" /> : null}
      {wallet && data ? <Results wallet={wallet} data={data} views={views} endsAt={endsAt} now={now ?? 0} /> : null}
    </div>
  );
}

function Results({
  wallet,
  data,
  views,
  endsAt,
  now,
}: {
  wallet: string;
  data: WalletPositions;
  views: PositionView[];
  endsAt: number;
  now: number;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [copied, setCopied] = useState(false);
  const shareUrl = typeof window !== "undefined" ? window.location.href : "";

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
      a.download = `airbag-radar-${shortAddr(wallet, 4).replace("…", "-")}.png`;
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
      .share({ title: "Airbag Radar", text: "Pyth-touch odds to each liquidation line", url: shareUrl })
      .catch(() => undefined);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">
          Wallet <span className="num text-ink">{shortAddr(wallet, 6)}</span>
        </span>
        {data.provenance === "live" ? <Badge tone="good">Phoenix mainnet · perp-api + Hawkeye</Badge> : <Badge tone="warn">Mock positions</Badge>}
        <span className="text-muted">· window ends {utc(endsAt)}</span>
      </div>
      {data.note ? <InfoNote tone="accent">{data.note}</InfoNote> : null}

      {views.length === 0 ? (
        <Card className="p-6 text-ink-2">No open Phoenix positions on this wallet.</Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="hidden grid-cols-[1.2fr_1fr_1fr_1fr_1fr] gap-3 border-b border-line bg-surface-2 px-5 py-2 text-[11px] font-semibold uppercase tracking-wide text-muted md:grid">
            <span>Position</span>
            <span>Liquidation line</span>
            <span>Distance</span>
            <span>Next 24 h</span>
            <span>Until Monday</span>
          </div>
          <ul className="divide-y divide-line">
            {views.map((v) => {
              const tau24 = 86400 / SECONDS_PER_YEAR;
              const w = v.p.market === "BTC" ? { s: 0.5, m: 1.22 } : v.p.market === "SOL" ? { s: 0.74, m: 1.27 } : { s: 0.68, m: 1.25 };
              const d24 = closeBeyondProb({
                spot: v.mark,
                barrier: v.p.liquidationPrice,
                sigma: w.s,
                tauYears: Math.min(tau24, Math.max(0, endsAt - now) / SECONDS_PER_YEAR),
                direction: v.p.side === "long" ? "down" : "up",
              });
              const odds24 = Math.min(0.99, 2 * d24 * w.m);
              return (
                <li key={v.p.id} className="grid grid-cols-2 gap-3 px-4 py-3 text-sm sm:px-5 md:grid-cols-[1.2fr_1fr_1fr_1fr_1fr] md:items-center">
                  <div className="col-span-2 md:col-span-1">
                    <span className="font-semibold">
                      {v.p.market} {v.p.side}
                    </span>{" "}
                    <span className="num text-muted">
                      {usd(v.notional, { decimals: 0 })} · {Number.isFinite(v.leverage) ? `${v.leverage.toFixed(1)}×` : "—"}
                    </span>
                    <div className="text-xs text-muted">
                      {v.p.accountKind === "isolated" ? `Isolated #${v.p.subaccountIndex}` : "Cross"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted md:hidden">Liquidation line</div>
                    <span className="num font-semibold">{fmtPrice(v.p.market, v.p.liquidationPrice)}</span>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted md:hidden">Distance</div>
                    <span className={cx("num font-semibold", Math.abs(v.liqDistance) < 0.04 && "text-down")}>
                      {(v.liqDistance * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted md:hidden">Next 24 h</div>
                    <span className="num font-semibold">{pct(odds24)}</span>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted md:hidden">Until Monday</div>
                    <span className="num font-semibold">{pct(v.touchOdds)}</span>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="border-t border-line px-5 py-3 text-xs text-muted">
            Pyth-touch odds: how often a verified print reaches the line in a comparable window. Phoenix liquidates on its own
            mark price, so these are not liquidation odds.
          </p>
        </Card>
      )}

      {views.length > 0 ? (
        <Card className="p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">Share card</h2>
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
          <ShareCard ref={svgRef} wallet={wallet} views={views} windowLabel={`until ${utc(endsAt)}`} live={data.provenance === "live"} />
          <p className="mt-3 text-xs text-muted">
            Want a claim near your own line?{" "}
            <Link href="/cover/" className="font-semibold text-info underline-offset-2 hover:underline">
              Open Cover
            </Link>
            .
          </p>
        </Card>
      ) : null}
    </div>
  );
}
