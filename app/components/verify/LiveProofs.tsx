"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useData, useLive } from "@/components/providers";
import { Badge, Button, Card, DirectionTag, InfoNote, Skeleton } from "@/components/ui";
import { isSolanaAddress } from "@/lib/base58";
import type { ProofRecord, ProofSummary } from "@/lib/data";
import { isoSeconds, level, usd } from "@/lib/format";
import { ProofView } from "./ProofView";

/** One live proof, rebuilt in the browser from the claim account and its prove transaction. */
export function LiveProof() {
  const { proofs, kind } = useData();
  const claim = useSearchParams().get("claim")?.trim() ?? "";
  const [state, setState] = useState<{ claim: string; proof: ProofRecord | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!claim || !isSolanaAddress(claim)) return;
    let alive = true;
    proofs.getProof(claim).then(
      (p) => alive && setState({ claim, proof: p, error: null }),
      (e: unknown) => alive && setState({ claim, proof: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      alive = false;
    };
  }, [claim, proofs]);
  if (kind !== "live") return <InfoNote>Live proofs need live data (NEXT_PUBLIC_DATA=live). The demo proofs are on the Verify page.</InfoNote>;
  if (!claim || !isSolanaAddress(claim)) return <ClaimLookup />;
  if (!state || state.claim !== claim) return <Skeleton className="h-64" />;
  if (state.error) return <InfoNote tone="bad">{state.error}</InfoNote>;
  if (!state.proof) return <InfoNote>No paid claim at {claim} on this cluster (open, expired and sold claims have no proof).</InfoNote>;
  return <ProofView proof={state.proof} />;
}

export function ClaimLookup() {
  const [v, setV] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const router = useRouter();
  return (
    <form
      className="flex flex-col gap-2 sm:flex-row"
      onSubmit={(e) => {
        e.preventDefault();
        if (!isSolanaAddress(v.trim())) return setErr("Paste a claim account address (base58).");
        setErr(null);
        router.push(`/verify/live/?claim=${encodeURIComponent(v.trim())}`);
      }}
    >
      <input
        value={v}
        onChange={(e) => setV(e.target.value)}
        placeholder="Claim account address"
        aria-label="Claim account address"
        className="num h-10 min-w-0 flex-1 rounded-xl border border-line-strong bg-surface px-3 text-sm"
      />
      <Button type="submit">Verify a claim</Button>
      {err ? <p className="text-sm text-bad">{err}</p> : null}
    </form>
  );
}

/** Recent live payouts (indexer, or a filtered scan of paid Claim accounts). */
export function LiveProofList() {
  const { proofs, kind, env } = useData();
  const { status } = useLive();
  const [list, setList] = useState<ProofSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (kind !== "live") return;
    let alive = true;
    proofs.listRecent(10).then(
      (l) => alive && setList(l),
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [kind, proofs]);
  if (kind !== "live") return null;
  return (
    <Card className="mb-6 overflow-hidden">
      <div className="flex items-center justify-between border-b border-line px-4 py-3 sm:px-5">
        <h2 className="font-semibold">Live payouts</h2>
        <Badge tone="good">Live · {env.cluster}</Badge>
      </div>
      <div className="px-4 py-3 sm:px-5">
        <ClaimLookup />
      </div>
      {status.phase === "not-deployed" || status.phase === "error" ? (
        <p className="border-t border-line px-4 py-3 text-sm text-muted sm:px-5">{status.message}</p>
      ) : error ? (
        <p className="border-t border-line px-4 py-3 text-sm text-muted sm:px-5">
          Could not list payouts ({error}). Public RPCs often refuse account scans; an indexer (NEXT_PUBLIC_INDEXER_URL) lists them.
        </p>
      ) : !list ? (
        <div className="p-4">
          <Skeleton className="h-16" />
        </div>
      ) : list.length === 0 ? (
        <p className="border-t border-line px-4 py-3 text-sm text-muted sm:px-5">No payouts yet on this deployment.</p>
      ) : (
        <ul className="divide-y divide-line border-t border-line">
          {list.map((p) => (
            <li key={p.id}>
              <Link href={`/verify/live/?claim=${p.id}`} className="grid grid-cols-[1fr_auto] items-center gap-x-4 px-4 py-3 hover:bg-surface-2 sm:px-5">
                <span className="min-w-0">
                  <span className="block truncate font-semibold">{p.title}</span>
                  <span className="text-xs text-muted">
                    <DirectionTag direction={p.direction} compact /> {p.asset} {level(p.asset, p.barrier)} · {usd(p.cover, { decimals: 0 })} cover · rule ({p.rule}) ·{" "}
                    {isoSeconds(p.clockTime)}
                    {p.latencySeconds !== null ? ` · ${p.latencySeconds} s after the print` : ""}
                  </span>
                </span>
                <span className="text-sm font-semibold text-info">Verify →</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
