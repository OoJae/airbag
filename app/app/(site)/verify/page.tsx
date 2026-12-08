import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Card, DirectionTag, PageHeader } from "@/components/ui";
import { PrintChecker } from "@/components/verify/PrintChecker";
import { LiveProofList } from "@/components/verify/LiveProofs";
import { listMockProofsSync } from "@/lib/data/mock/proofs";
import { level, usd } from "@/lib/format";

export const metadata: Metadata = { title: "Verify a payout" };

export default function VerifyIndexPage() {
  const proofs = listMockProofsSync();
  return (
    <>
      <PageHeader eyebrow="Verify" title="Don’t trust the payout. Re-check it.">
        Every payout cites the signed print that triggered it. Open one and your browser re-runs every check the program ran:
        owner, Full verification, feed, time window, price against the barrier and confidence.
      </PageHeader>

      <LiveProofList />

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-3 sm:px-5">
          <h2 className="font-semibold">Demo proofs</h2>
          <Badge tone="warn">Demo proofs</Badge>
        </div>
        <ul className="divide-y divide-line">
          {proofs.map((p) => (
            <li key={p.id}>
              <Link
                href={`/verify/${p.id}/`}
                className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-surface-2 sm:px-5 md:grid-cols-[1fr_auto_auto_auto]"
              >
                <span className="min-w-0">
                  <span className="block truncate font-semibold">{p.title}</span>
                  <span className="text-xs text-muted">
                    <DirectionTag direction={p.direction} compact /> {p.asset} {level(p.asset, p.barrier)} ·{" "}
                    {usd(p.cover, { decimals: 0 })} cover · rule ({p.rule})
                  </span>
                </span>
                <Badge tone={p.outcome === "paid" ? "good" : "bad"}>{p.outcome}</Badge>
                <span className="num hidden text-sm text-ink-2 md:block">
                  {p.latencySeconds !== null ? `${p.latencySeconds} s` : "—"}
                </span>
                <span className="hidden text-sm font-semibold text-info md:block">Verify →</span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="border-t border-line px-4 py-3 text-xs text-muted sm:px-5">
          Three demos use real signed Pyth messages archived from public mainnet transactions, replayed in the LiteSVM suite;
          one uses synthetic prints. None is a mainnet payout. The real ones carry their signed payload, which your browser verifies
          in WASM. Live payouts are listed above when the app runs on live data.
        </p>
      </Card>

      <div className="mt-6">
        <PrintChecker />
      </div>
    </>
  );
}
