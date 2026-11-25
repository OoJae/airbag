import type { Metadata } from "next";
import { CoverView } from "@/components/cover/CoverView";
import { GeoGate } from "@/components/geo/GeoGate";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Cover" };

export default function CoverPage() {
  return (
    <>
      <PageHeader eyebrow="Cover · for Phoenix positions" title="The market never closes. Neither do liquidations.">
        Attach a touch claim to a Phoenix position for the weekend. It pays a fixed amount once a verified Pyth print reaches
        a level near your liquidation line: to your wallet, or straight into your own Phoenix account.
      </PageHeader>
      <GeoGate feature="Cover">
        <CoverView />
      </GeoGate>
    </>
  );
}
