import type { Metadata } from "next";
import { GeoGate } from "@/components/geo/GeoGate";
import { RadarView } from "@/components/radar/RadarView";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Liquidation Radar" };

export default function RadarPage() {
  return (
    <>
      <PageHeader eyebrow="Liquidation Radar" title="Paste any Phoenix wallet. See how close each line is.">
        Every position, its liquidation line, and the Pyth-touch odds of reaching it in the next day and before Monday. Make
        a card and share it.
      </PageHeader>
      <GeoGate feature="The Radar">
        <RadarView />
      </GeoGate>
    </>
  );
}
