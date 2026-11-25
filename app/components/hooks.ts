"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Asset, LevelQuote, PriceTick, Rung } from "@/lib/data";
import type { RungFilter } from "@/lib/data/sources";
import { liveLevelQuote } from "@/lib/chain/quote";
import { quoteLevel } from "@/lib/quote";
import { useData, useLive } from "./providers";

/** Live price for one asset from the configured PriceFeed. */
export function usePrice(asset: Asset): PriceTick | null {
  const { priceFeed } = useData();
  const [tick, setTick] = useState<PriceTick | null>(null);
  useEffect(() => priceFeed.subscribe(asset, setTick), [priceFeed, asset]);
  return tick;
}

/** Live prices for several assets. */
export function usePrices(assets: readonly Asset[]): Partial<Record<Asset, PriceTick>> {
  const { priceFeed } = useData();
  const [ticks, setTicks] = useState<Partial<Record<Asset, PriceTick>>>({});
  const key = assets.join(",");
  useEffect(() => {
    const offs = key.split(",").map((a) =>
      priceFeed.subscribe(a as Asset, (t) => setTicks((prev) => ({ ...prev, [t.asset]: t }))),
    );
    return () => offs.forEach((off) => off());
  }, [priceFeed, key]);
  return ticks;
}

/** Wall clock in unix seconds, refreshed every `ms`. Null until mounted (avoids hydration drift). */
export function useNow(ms = 1000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const read = () => setNow(Math.floor(Date.now() / 1000));
    read();
    const t = setInterval(read, ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function useRungs(filter: RungFilter = {}): Rung[] | null {
  const { market } = useData();
  const { version } = useLive();
  const [rungs, setRungs] = useState<Rung[] | null>(null);
  const key = `${filter.asset ?? ""}|${filter.window ?? ""}`;
  useEffect(() => {
    let alive = true;
    const [asset, window] = key.split("|");
    const read = () =>
      market
        .listRungs({ asset: (asset || undefined) as Asset | undefined, window: (window || undefined) as Rung["window"] | undefined })
        .then((r) => alive && setRungs(r))
        .catch(() => alive && setRungs([]));
    void read();
    // live pools move with every buy: re-read on the market's poll
    const t = market.pollMs && market.refresh ? setInterval(() => void market.refresh!().catch(() => undefined), market.pollMs) : null;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [market, key, version]);
  return rungs;
}

export type Quoter = (rung: Rung, tick: PriceTick, cover: number, now: number, opts?: { slippageBps?: number }) => LevelQuote | null;

/**
 * The quote function for the current mode: mock rows use the display model (lib/quote.ts); live
 * rows use the WASM engine on chain state against the print the buy will cite, at the chain clock.
 */
export function useQuoter(): Quoter {
  const { kind } = useData();
  const { hub } = useLive();
  return useCallback<Quoter>(
    (rung, tick, cover, now, opts) => {
      if (kind === "mock") return quoteLevel(rung, tick.price, cover, now);
      if (!hub?.engine || !tick.print || !rung.live) return null;
      return liveLevelQuote(hub.engine, rung, tick.print, cover, Math.floor(hub.clock.now()), opts);
    },
    [kind, hub],
  );
}

/** Direction of the last change, for the tick flash. */
export function useTickDirection(value: number | undefined): "up" | "down" | null {
  const prev = useRef<number | undefined>(undefined);
  const [dir, setDir] = useState<{ d: "up" | "down" | null; v: number | undefined }>({ d: null, v: undefined });
  useEffect(() => {
    if (value === undefined) return;
    const p = prev.current;
    prev.current = value;
    if (p !== undefined && p !== value) setDir({ d: value > p ? "up" : "down", v: value });
  }, [value]);
  return dir.d;
}
