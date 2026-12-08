import type { Metadata } from "next";
import { Suspense } from "react";
import { SavedWall } from "@/components/saved/SavedWall";
import { PageHeader, Skeleton } from "@/components/ui";

export const metadata: Metadata = { title: "Saved by Airbag" };

/**
 * Public and ungated, like the dashboard: past payouts, read from the indexer in the browser.
 * Static export: the share card's payout comes from `?claim=<address>`.
 */
export default function SavedPage() {
  return (
    <>
      <PageHeader eyebrow="Saved by Airbag" title="Every claim Airbag has paid">
        Each payout with the Pyth print that touched its level, how many seconds the payout took after that print, and who sent
        the proof. Open any of them on the Verify page to re-run the checks yourself.
      </PageHeader>
      <Suspense fallback={<Skeleton className="h-64" />}>
        <SavedWall />
      </Suspense>
    </>
  );
}
