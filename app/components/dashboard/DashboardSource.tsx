"use client";

import { useEffect, useState } from "react";
import { useData } from "@/components/providers";
import { InfoNote, Skeleton } from "@/components/ui";
import type { DashboardMetrics } from "@/lib/data";
import { PROJECTION } from "@/lib/data/mock/metrics";
import { Dashboard } from "./Dashboard";

/** Mock: the Monte Carlo projection (static). Live: the indexer's dashboard, else the Vault's on-chain books. */
export function DashboardSource() {
  const { kind, metrics } = useData();
  const [m, setM] = useState<{ data: DashboardMetrics | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    if (kind !== "live") return;
    let alive = true;
    const read = () =>
      metrics.getDashboard().then(
        (d) => alive && setM({ data: d, error: null }),
        (e: unknown) => alive && setM({ data: null, error: e instanceof Error ? e.message : String(e) }),
      );
    void read();
    const t = setInterval(() => void read(), 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [kind, metrics]);
  if (kind === "mock") return <Dashboard m={PROJECTION} />;
  if (m.error) return <InfoNote tone="bad">Live dashboard unavailable: {m.error}</InfoNote>;
  if (!m.data) return <Skeleton className="h-96" />;
  return <Dashboard m={m.data} />;
}
