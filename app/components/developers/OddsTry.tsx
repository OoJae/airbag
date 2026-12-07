"use client";

import { useState } from "react";
import { useData } from "@/components/providers";
import { Button, InfoNote, Segmented } from "@/components/ui";

/** Runs `/v1/odds/quote` against the configured indexer and prints the answer (live builds only). */
export function OddsTry() {
  const { kind, env } = useData();
  const [asset, setAsset] = useState<"BTC" | "SOL">("BTC");
  const [dir, setDir] = useState<"up" | "down">("down");
  const [lvl, setLvl] = useState("");
  const [end, setEnd] = useState("2027-01-01T00:00:00Z");
  const [out, setOut] = useState<{ status: number; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (kind !== "live" || !env.indexerUrl) {
    return <InfoNote>This build has no indexer configured, so the form is off. The curl examples above work against the devnet deployment.</InfoNote>;
  }
  const base = env.indexerUrl;

  async function run() {
    setBusy(true);
    try {
      const qs = new URLSearchParams({ asset, level: lvl.trim(), direction: dir, end: end.trim() });
      const r = await fetch(`${base}/v1/odds/quote?${qs}`, { headers: { accept: "application/json" } });
      const text = await r.text();
      let body = text;
      try {
        body = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* not JSON: show as is */
      }
      setOut({ status: r.status, body });
    } catch (e) {
      setOut({ status: 0, body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <Segmented label="Asset" value={asset} onChange={setAsset} options={[{ value: "BTC", label: "BTC" }, { value: "SOL", label: "SOL" }]} />
        <Segmented label="Direction" value={dir} onChange={setDir} options={[{ value: "down", label: "▼ Down" }, { value: "up", label: "▲ Up" }]} />
        <label className="text-xs font-medium text-muted">
          Level (USD)
          <input
            value={lvl}
            onChange={(e) => setLvl(e.target.value)}
            inputMode="decimal"
            placeholder={asset === "BTC" ? "45000" : "120"}
            className="num mt-1 block h-10 w-32 rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink"
          />
        </label>
        <label className="text-xs font-medium text-muted">
          Window end (unix s or ISO 8601, UTC)
          <input
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            className="num mt-1 block h-10 w-64 rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink"
          />
        </label>
        <Button type="submit" variant="primary" disabled={busy || !lvl.trim()}>
          {busy ? "Asking…" : "Get touch odds"}
        </Button>
      </form>
      {out ? (
        <pre className="num max-h-96 overflow-auto rounded-xl border border-line bg-surface-2 p-3 text-xs leading-relaxed" aria-label="Answer">
          HTTP {out.status || "error"}
          {"\n"}
          {out.body}
        </pre>
      ) : null}
    </div>
  );
}
