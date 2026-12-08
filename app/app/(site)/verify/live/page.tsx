import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { PageHeader, Skeleton } from "@/components/ui";
import { LiveProof } from "@/components/verify/LiveProofs";

export const metadata: Metadata = { title: "Verify a live payout" };

/** Static export: the claim comes from `?claim=<address>` and everything is read in the browser. */
export default function LiveProofPage() {
  return (
    <>
      <div className="pt-6">
        <Link href="/verify/" className="text-sm font-semibold text-info underline-offset-2 hover:underline">
          ← All proofs
        </Link>
      </div>
      <PageHeader eyebrow="Proof · live" title="Re-check a payout from the chain" />
      <Suspense fallback={<Skeleton className="h-64" />}>
        <LiveProof />
      </Suspense>
    </>
  );
}
