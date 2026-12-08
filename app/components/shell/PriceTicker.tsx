"use client";

import { useEffect, useState } from "react";
import { useTickDirection } from "@/components/hooks";
import { useData } from "@/components/providers";
import { cx } from "@/components/ui";
import type { Asset, PriceTick } from "@/lib/data";
import { price as fmtPrice, signedPct } from "@/lib/format";

function Chip({ asset }: { asset: Asset }) {
  const { priceFeed } = useData();
  const [state, setState] = useState<{ tick: PriceTick | null; first: number | null }>({ tick: null, first: null });
  useEffect(
    () => priceFeed.subscribe(asset, (t) => setState((s) => ({ tick: t, first: s.first ?? t.price }))),
    [priceFeed, asset],
  );
  const { tick, first } = state;
  const dir = useTickDirection(tick?.price);
  const [age, setAge] = useState<number | null>(null);
  useEffect(() => {
    if (!tick) return;
    const read = () => setAge(Math.max(0, Math.round(Date.now() / 1000 - tick.publishTime)));
    read();
    const t = setInterval(read, 1000);
    return () => clearInterval(t);
  }, [tick]);
  const change = tick && first ? tick.price / first - 1 : 0;
  return (
    <div className="flex items-baseline gap-2 whitespace-nowrap">
      <span className="label text-nylon/55">{asset}</span>
      <span
        key={tick?.receivedAt}
        className={cx("num rounded px-1 text-sm font-semibold text-nylon", dir === "up" && "tick-up-dark", dir === "down" && "tick-down-dark")}
      >
        {tick ? fmtPrice(asset, tick.price) : "—"}
      </span>
      <span className={cx("num text-xs", change >= 0 ? "text-[#45d6c3]" : "text-[#ff8095]")}>{signedPct(change, 2)}</span>
      <span className="num hidden text-[11px] text-nylon/45 sm:inline">{age === null ? "" : `${age}s`}</span>
    </div>
  );
}

/** Thin live strip under the header. Mock: a 1 Hz random walk. Live: the deployment's Pyth print accounts. */
export function PriceTicker() {
  const { kind } = useData();
  return (
    <div className="border-y border-white/10">
      <div
        className="mx-auto flex max-w-6xl items-center gap-5 overflow-x-auto px-4 py-1.5"
        aria-live="off"
        aria-label={kind === "mock" ? "Live prices (mock feed)" : "Live prices (Pyth print accounts)"}
      >
        <Chip asset="BTC" />
        <Chip asset="SOL" />
        <span className="label ml-auto hidden whitespace-nowrap text-[10px] text-nylon/45 md:inline">
          {kind === "mock"
            ? "Mock 1 Hz feed · Pyth-style print age shown in seconds · change since this page opened"
            : "Pyth print accounts on-chain (Full) · print age in seconds · change since this page opened"}
        </span>
      </div>
    </div>
  );
}
