import Link from "next/link";
import { HitBoard } from "@/components/board/HitBoard";
import { GeoGate } from "@/components/geo/GeoGate";
import { ReflectionDiagram } from "@/components/how/ReflectionDiagram";
import { Card, PageHeader } from "@/components/ui";

export default function HitBoardPage() {
  return (
    <>
      <PageHeader eyebrow="Hit Board · BTC and SOL, one board per window" title={<>Call the level. The claim pays seconds after a print touches it.</>}>
        A touch claim pays its cover once a verified Pyth print reaches your level before the window ends. Anyone can submit
        the proof and payment always goes to the claim’s owner. The most you can lose is the premium.
      </PageHeader>

      <GeoGate feature="The Hit Board">
        <HitBoard />
      </GeoGate>

      <section aria-labelledby="how-teaser" className="mt-10">
        <Card className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[1.2fr_1fr] lg:items-center">
          <div>
            <h2 id="how-teaser" className="text-xl font-bold tracking-tight">
              Why a claim can pay before its window ends
            </h2>
            <p className="mt-2 text-ink-2">
              Each $1 of cover is backed by two pm-AMM digitals that pay if the price closes beyond the level, plus a fully
              reserved vault. At a touch, those two digitals are worth about $1 together, so the vault can pay as soon as
              the touch is proven instead of waiting for expiry.
            </p>
            <Link href="/how-it-works/" className="mt-3 inline-block font-semibold text-info underline-offset-2 hover:underline">
              How it works, step by step
            </Link>
          </div>
          <ReflectionDiagram compact />
        </Card>
      </section>
    </>
  );
}
