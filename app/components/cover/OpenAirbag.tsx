"use client";

import { useState } from "react";
import { address } from "@solana/kit";
import type { BuyInput } from "@airbag/sdk";
import { TicketBody } from "@/components/board/ClaimTicket";
import { usePrice } from "@/components/hooks";
import { useData, useLive, useWallet } from "@/components/providers";
import { Badge, Button, Card, InfoNote, Segmented } from "@/components/ui";
import { marketOrderFor } from "@/lib/chain/phoenix";
import type { Rung } from "@/lib/data";
import { level, price as fmtPrice, usd } from "@/lib/format";

/**
 * One-tap Open + Airbag: a Phoenix market order proxied through Flight with Airbag's builder code,
 * then `buy_claim`, in one v0 transaction the user signs once (@airbag/sdk `buyClaimTx({ open })`;
 * ~1.06–1.10M CU, PLAN "Updates: Phoenix"). Enabled only on a mainnet deployment whose manifest
 * names a registered Flight builder and turns the feature on.
 */
export function OpenAirbag({ rungs }: { rungs: Rung[] }) {
  const data = useData();
  const { hub } = useLive();
  const w = useWallet();
  const [asset, setAsset] = useState<"BTC" | "SOL">("BTC");
  const [side, setSide] = useState<"long" | "short">("long");
  const [size, setSize] = useState("0.01");
  const [prepared, setPrepared] = useState<{ open: NonNullable<BuyInput["open"]>; rung: Rung; notional: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const tick = usePrice(asset);
  const m = hub?.manifest;
  const builder = m?.flightBuilder ?? null;
  const enabled = data.kind === "live" && data.env.cluster === "mainnet" && Boolean(m?.features.openAndAirbag && builder);
  const reason =
    data.kind !== "live"
      ? "Live mode only (NEXT_PUBLIC_DATA=live)."
      : data.env.cluster !== "mainnet"
        ? "Phoenix runs on mainnet only."
        : !builder
          ? "Airbag’s Flight builder is not registered yet (owner action), so orders cannot carry its builder code."
          : "Not enabled in this deployment’s manifest.";
  const want = side === "long" ? "down" : "up";
  const candidates = rungs.filter((r) => r.asset === asset && r.direction === want && r.seeded);
  const rung = candidates.find((r) => r.id === picked) ?? candidates[0] ?? null;

  async function prepare() {
    if (!hub || !w.account || !rung || !builder || !tick) return;
    setErr(null);
    try {
      const mark = await hub.phoenix.api.markPrice(asset).then((r) => r.markPrice.price).catch(() => tick.price);
      const { order, exchange, notionalUsd } = await marketOrderFor(hub.phoenix, {
        trader: address(w.account.address),
        symbol: asset,
        side,
        sizeBase: Number(size),
        markUsd: mark,
        slippageBps: 50,
      });
      setPrepared({ open: { order, builder, exchange }, rung, notional: notionalUsd });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Open + Airbag</h2>
        <Badge tone={enabled ? "good" : "neutral"}>{enabled ? "One transaction" : "Not available"}</Badge>
      </div>
      <p className="mt-1 text-sm text-ink-2">
        Open a Phoenix position and buy a touch claim under it with one signature: your market order goes through Phoenix’s
        Flight program with Airbag’s builder code, and the claim buy follows in the same transaction.
      </p>
      {!enabled ? <p className="mt-2 text-xs text-muted">{reason}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Segmented size="sm" label="Market" value={asset} onChange={(v) => { setAsset(v); setPrepared(null); }} options={[{ value: "BTC", label: "BTC" }, { value: "SOL", label: "SOL" }]} />
        <Segmented size="sm" label="Side" value={side} onChange={(v) => { setSide(v); setPrepared(null); }} options={[{ value: "long", label: "Long" }, { value: "short", label: "Short" }]} />
        <label className="flex items-center gap-2 text-sm">
          Size
          <input
            value={size}
            onChange={(e) => {
              setSize(e.target.value);
              setPrepared(null);
            }}
            inputMode="decimal"
            className="num h-8 w-24 rounded-lg border border-line-strong bg-surface px-2"
            aria-label={`Size in ${asset}`}
          />
          {asset}
        </label>
        {tick ? <span className="num text-xs text-muted">≈ {usd(Number(size) * tick.price, { decimals: 0 })} at {fmtPrice(asset, tick.price)}</span> : null}
      </div>
      {candidates.length ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-2">Claim level</span>
          {candidates.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => {
                setPicked(r.id);
                setPrepared(null);
              }}
              className={`num rounded-full border px-2.5 py-1 text-xs font-semibold ${rung?.id === r.id ? "border-accent bg-accent-soft" : "border-line"}`}
            >
              {level(r.asset, r.barrier)}
            </button>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted">No live {want}-barrier cover level for {asset} right now.</p>
      )}
      <div className="mt-3">
        <Button variant="primary" disabled={!enabled || !w.account || !rung} onClick={() => void prepare()}>
          Prepare order and quote
        </Button>
      </div>
      {err ? <div className="mt-3"><InfoNote tone="bad">{err}</InfoNote></div> : null}
      {prepared ? (
        <div className="mt-4 border-t border-line pt-4">
          <p className="mb-3 text-sm text-ink-2">
            Market order: {side} {size} {asset} (≈ {usd(prepared.notional, { decimals: 0 })}), limit 0.5% from the Phoenix mark, into your cross
            account. Then the claim below.
          </p>
          <TicketBody rung={prepared.rung} initialCover={25} extras={{ open: prepared.open, buyLabel: "Open + Airbag" }} />
        </div>
      ) : null}
    </Card>
  );
}
