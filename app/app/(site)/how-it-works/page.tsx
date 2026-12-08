import type { Metadata } from "next";
import Link from "next/link";
import { ProveFlow } from "@/components/how/ProveFlow";
import { ReflectionDiagram } from "@/components/how/ReflectionDiagram";
import { TouchExplorer } from "@/components/how/TouchExplorer";
import { Card, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "How it works" };

function Section({ id, n, title, children }: { id: string; n: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid gap-4 border-t border-line py-8 md:grid-cols-[14rem_1fr]">
      <div>
        <div className="num text-sm font-semibold text-accent-ink">{n}</div>
        <h2 id={id} className="mt-1 text-xl font-bold tracking-tight">
          {title}
        </h2>
      </div>
      <div className="min-w-0 space-y-4 text-ink-2">{children}</div>
    </section>
  );
}

export default function HowItWorksPage() {
  return (
    <>
      <PageHeader eyebrow="How it works" title="A claim on a price level that anyone can prove">
        An Airbag touch claim pays a fixed amount once a verified oracle print reaches a level you choose before a deadline.
        It does not wait for expiry, and no one has to decide that it happened.
      </PageHeader>

      <Section id="what" n="01" title="The claim">
        <p>
          A claim is defined by an asset, a direction, a barrier B, a window and a cover amount X. Example: “SOL touches $66
          before Monday 00:00 UTC, $25 cover”. The window opens 30 seconds after you buy and ends at T.
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>It pays X once, to the claim owner, when a qualifying print at or through B is proven.</li>
          <li>If no qualifying print is proven by T + 1 hour, it expires and the premium is lost.</li>
          <li>A touch is permanent once it happens, so which print counts is never ambiguous.</li>
          <li>You can sell it back before expiry for the market value of its backing, less fees. The loading is not refunded.</li>
        </ul>
      </Section>

      <Section id="reflection" n="02" title="Two digitals ≈ one touch claim">
        <p>
          PREDICT’s pm-AMM prices “will the price close below B at T” digitals. Airbag buys two of them for every $1 of cover
          and escrows them with the claim. The reflection principle says why that is the right backing:
        </p>
        <Card className="p-4 sm:p-5">
          <ReflectionDiagram />
        </Card>
        <p>
          So when a touch happens the escrowed digitals are worth about half each, and the vault keeps a USDC
          reserve at least as large as all open cover. Payouts come from the reserve and never call the pm-AMM, so they keep
          working even if sales are paused.
        </p>
        <Card className="p-4 sm:p-5">
          <h3 className="mb-3 font-semibold text-ink">Try it</h3>
          <TouchExplorer />
        </Card>
      </Section>

      <Section id="prove" n="03" title="Anyone can prove a touch">
        <ProveFlow />
      </Section>

      <Section id="price" n="04" title="What you pay">
        <p>
          Premium π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f′ + e] + g, where p̄ is the average pool price paid for the 2X
          digitals, D* the oracle-anchored fair price, m ≥ 1 a measured path multiplier, λ = 30% a published margin, f′ the
          pm-AMM fee (2%, half to the PREDICT DAO), e any event add-on and g = $0.10 of prover gas.
        </p>
        <p>
          The ticket shows market odds (from the pool) next to historical odds (from two years of data). On the Cover page,
          “Add Airbag” also shows what simply posting more margin would cost.
        </p>
      </Section>

      <Section id="limits" n="05" title="What it is not">
        <ul className="list-disc space-y-1 pl-5">
          <li>Not insurance: it pays on an oracle event whether or not you lose money, and may not pay when you do.</li>
          <li>
            Pyth-touch odds, not liquidation odds. Phoenix liquidates on its own mark price, which differs from Pyth prints.
          </li>
          <li>Payouts take seconds: someone has to notice the print and submit the proof.</li>
          <li>The software is new and unaudited, and the pm-AMM it uses has a single upgrade key.</li>
        </ul>
        <p>
          <Link href="/risk/" className="font-semibold text-info underline-offset-2 hover:underline">
            Read the full risk disclosure and the list of things we do not claim
          </Link>
          .
        </p>
      </Section>
    </>
  );
}
