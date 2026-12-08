import type { Metadata } from "next";
import { DashboardSource } from "@/components/dashboard/DashboardSource";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Dashboard" };

/**
 * Public, ungated (geofence-policy.md §4: blocked visitors may still see the dashboard).
 * Mock builds render the Monte Carlo projection; live builds read the indexer's dashboard, or the
 * Vault's on-chain books when no indexer is configured.
 */
export default function DashboardPage() {
  return (
    <>
      <PageHeader eyebrow="Public dashboard" title="Every number, reported apart">
        Outside, team and promo-funded wallets; fee-paying and fee-free pm-AMM volume; payouts and how long they took;
        reserve coverage; and how well the prices matched what happened.
      </PageHeader>
      <DashboardSource />
    </>
  );
}
