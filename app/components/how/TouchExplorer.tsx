"use client";

import { useState } from "react";
import { Segmented } from "@/components/ui";
import { pct } from "@/lib/format";
import { closeBeyondProb, reflectionApprox, touchProb } from "@/lib/pricing";

const VOLS = { BTC: 0.45, SOL: 0.65 } as const;

function Bar({ label, value, tone }: { label: string; value: number; tone: "accent" | "ink" | "muted" }) {
  const color = tone === "accent" ? "var(--accent)" : tone === "ink" ? "var(--ink)" : "var(--line-strong)";
  return (
    <div className="grid grid-cols-[9.5rem_1fr_4rem] items-center gap-3 text-sm sm:grid-cols-[12rem_1fr_4.5rem]">
      <span className="text-ink-2">{label}</span>
      <span className="h-2.5 rounded-full bg-surface-3" aria-hidden>
        <span className="block h-2.5 rounded-full" style={{ width: `${Math.min(100, value * 100)}%`, background: color }} />
      </span>
      <span className="num text-right font-semibold">{pct(value)}</span>
    </div>
  );
}

/** Try the replication: model touch odds vs 2 × the close-below digital, for any distance and horizon. */
export function TouchExplorer() {
  const [asset, setAsset] = useState<keyof typeof VOLS>("BTC");
  const [dist, setDist] = useState(8);
  const [days, setDays] = useState(7);
  const inputs = {
    spot: 100,
    barrier: 100 * (1 - dist / 100),
    sigma: VOLS[asset],
    tauYears: days / 365,
    direction: "down" as const,
  };
  const d = closeBeyondProb(inputs);
  const touch = touchProb(inputs);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Volatility"
          value={asset}
          onChange={setAsset}
          options={[
            { value: "BTC", label: "BTC-like · 45%" },
            { value: "SOL", label: "SOL-like · 65%" },
          ]}
          size="sm"
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="flex justify-between font-semibold">
            Barrier below spot <span className="num">{dist}%</span>
          </span>
          <input type="range" min={1} max={30} value={dist} onChange={(e) => setDist(Number(e.target.value))} className="mt-2 w-full accent-[var(--accent)]" />
        </label>
        <label className="block text-sm">
          <span className="flex justify-between font-semibold">
            Window <span className="num">{days} days</span>
          </span>
          <input type="range" min={1} max={60} value={days} onChange={(e) => setDays(Number(e.target.value))} className="mt-2 w-full accent-[var(--accent)]" />
        </label>
      </div>
      <div className="space-y-2.5">
        <Bar label="Close-below digital D" value={d} tone="muted" />
        <Bar label="2 × D (replication)" value={reflectionApprox(d)} tone="ink" />
        <Bar label="Touch probability (model)" value={touch} tone="accent" />
      </div>
      <p className="text-xs text-muted">
        Driftless log-normal model, for intuition only. Real prices touch more often than this model says over 1–2 days; Airbag
        applies a measured path multiplier and sells only where its calibration holds.
      </p>
    </div>
  );
}
