import type { Metadata } from "next";
import Link from "next/link";
import { LogoMark } from "@/components/shell/Logo";
import { Card, PageHeader } from "@/components/ui";

export const metadata: Metadata = {
  title: "Brand",
  description: "Airbag's brand system: the crash-target mark, the inflating wordmark, nylon, cabin and crash yellow, the type scale and the motion rules.",
};

/** WCAG relative luminance and contrast ratio, computed here so the numbers below are measured, not claimed. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const COLORS = [
  { name: "Nylon", hex: "#F1EFE8", role: "The light background: the airbag's fabric.", on: "#121315" },
  { name: "Cabin", hex: "#0B0C0E", role: "The dark background and the landing's stage: the car's interior.", on: "#F1EFE8" },
  { name: "Ink", hex: "#121315", role: "Text on nylon.", on: "#F1EFE8" },
  { name: "Crash yellow", hex: "#FFC21A", role: "The one accent: the barrier, the touch, the primary action. A fill, never text on nylon.", on: "#121315" },
  { name: "Crash ink", hex: "#6E5200", role: "Yellow-family text on nylon (labels, eyebrows).", on: "#F1EFE8" },
  { name: "Seam", hex: "#CFC9BA", role: "Hairlines and stitching. Never text.", on: "#121315" },
] as const;

const PAIRS = [
  { fg: "#121315", bg: "#F1EFE8", label: "Ink on nylon", min: 4.5 },
  { fg: "#F1EFE8", bg: "#0B0C0E", label: "Nylon on cabin", min: 4.5 },
  { fg: "#121315", bg: "#FFC21A", label: "Ink on crash yellow (buttons)", min: 4.5 },
  { fg: "#6E5200", bg: "#F1EFE8", label: "Crash ink on nylon", min: 4.5 },
  { fg: "#FFC21A", bg: "#0B0C0E", label: "Crash yellow on cabin (HUD, barrier label)", min: 4.5 },
  { fg: "#FFC21A", bg: "#F1EFE8", label: "Crash yellow on nylon (don't: fills only)", min: 4.5 },
] as const;

const WIDTHS = [
  { label: "Folded", pct: 62, note: "before the touch" },
  { label: "Standard", pct: 100, note: "headings" },
  { label: "Wide", pct: 112, note: "the logo lockup" },
  { label: "Inflated", pct: 125, note: "after the touch" },
] as const;

const FILES = [
  ["mark.svg", "The mark, full colour"],
  ["mark-mono-ink.svg", "The mark, one colour on light"],
  ["mark-mono-nylon.svg", "The mark, one colour on dark"],
  ["og.png", "Social card, 1200 × 630"],
  ["brand-tokens.json", "Tokens (JSON)"],
  ["brand-tokens.css", "Tokens (CSS custom properties)"],
] as const;

function Section({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`brand-${n}`} className="border-t border-line py-10">
      <div className="label mb-2 text-accent-ink">{n}</div>
      <h2 id={`brand-${n}`} className="font-display stretch-standard text-[clamp(1.6rem,3vw,2.4rem)] font-[750] leading-none tracking-[-0.02em]">
        {title}
      </h2>
      <div className="mt-6">{children}</div>
    </section>
  );
}

export default function BrandPage() {
  return (
    <>
      <PageHeader eyebrow="Brand system · 8 Dec 2026" title="An airbag, a crash-test target and a barrier.">
        Airbag pays out seconds after a price touches a level, so the brand comes from impact: white airbag nylon, the yellow and black
        targets crash labs paint where they film the hit, and the dashed barrier line the price touches. One accent, one loud scene per
        page.
      </PageHeader>

      <Section n="Mark" title="The crash target, crossed by the barrier">
        <div className="grid gap-4 md:grid-cols-3">
          <Card className="grid place-items-center gap-3 p-8">
            <div className="rounded-2xl bg-nylon p-8 ring-1 ring-seam">
              <LogoMark size={112} title="Airbag mark on nylon" />
            </div>
            <span className="label text-muted">On nylon</span>
          </Card>
          <Card className="grid place-items-center gap-3 p-8">
            <div className="rounded-2xl bg-cabin p-8">
              <LogoMark size={112} title="Airbag mark on cabin" />
            </div>
            <span className="label text-muted">On cabin</span>
          </Card>
          <Card className="grid content-center gap-3 p-6 text-sm leading-relaxed text-ink-2">
            <p>
              <strong className="text-ink">Clear space:</strong> a quarter of the mark’s width on every side.{" "}
              <strong className="text-ink">Minimum size:</strong> 16 px on screen.
            </p>
            <p>
              <strong className="text-ink">Don’t</strong> recolour the quadrants, rotate the target (the filled quadrants stay top-left and
              bottom-right), or drop the barrier line.
            </p>
          </Card>
        </div>
      </Section>

      <Section n="Wordmark" title="The name inflates">
        <p className="max-w-2xl text-ink-2">
          The wordmark is Anybody, a variable face with a width axis. On the landing it starts folded and widens in step with the 3D airbag,
          so the name behaves like the product. Set it in capitals, weight 800.
        </p>
        <ol className="mt-6 grid gap-3">
          {WIDTHS.map((w) => (
            <li key={w.pct} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 rounded-2xl bg-cabin px-5 py-4 text-nylon">
              <span className="font-display text-[clamp(2.4rem,7vw,5rem)] font-extrabold uppercase leading-none tracking-[-0.03em]" style={{ fontStretch: `${w.pct}%` }}>
                Airbag
              </span>
              <span className="label text-[#c4c3bd]">
                {w.label} · wdth {w.pct} · {w.note}
              </span>
            </li>
          ))}
        </ol>
      </Section>

      <Section n="Colour" title="Nylon, cabin and one yellow">
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {COLORS.map((c) => (
            <li key={c.hex} className="overflow-hidden rounded-2xl ring-1 ring-line">
              <div className="flex h-24 items-end p-3" style={{ background: c.hex, color: c.on }}>
                <span className="label">{c.hex}</span>
              </div>
              <div className="bg-surface p-3">
                <div className="font-semibold text-ink">{c.name}</div>
                <p className="mt-1 text-sm text-ink-2">{c.role}</p>
              </div>
            </li>
          ))}
        </ul>
        <table className="mt-8 w-full max-w-2xl border-collapse text-sm">
          <caption className="label mb-2 text-left text-muted">Contrast, measured (WCAG 2)</caption>
          <thead>
            <tr className="text-left text-muted">
              <th scope="col" className="label py-2 font-normal">Pair</th>
              <th scope="col" className="label py-2 font-normal">Ratio</th>
              <th scope="col" className="label py-2 font-normal">Text (≥ 4.5)</th>
            </tr>
          </thead>
          <tbody>
            {PAIRS.map((p) => {
              const r = contrast(p.fg, p.bg);
              return (
                <tr key={p.label} className="border-t border-line">
                  <th scope="row" className="py-2.5 pr-3 text-left font-medium">
                    <span className="mr-2 inline-block rounded px-1.5 py-0.5 text-xs font-bold" style={{ color: p.fg, background: p.bg }} aria-hidden>
                      Aa
                    </span>
                    {p.label}
                  </th>
                  <td className="num py-2.5">{r.toFixed(2)} : 1</td>
                  <td className="py-2.5 font-semibold">{r >= p.min ? "Pass" : "Fail"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>

      <Section n="Type" title="Three faces, each with one job">
        <dl className="grid gap-6 md:grid-cols-3">
          <div>
            <dt className="label text-muted">Display · Anybody</dt>
            <dd className="font-display stretch-standard mt-2 text-[clamp(2rem,4.5vw,3.4rem)] font-[750] leading-none tracking-[-0.025em]">Call a level.</dd>
          </div>
          <div>
            <dt className="label text-muted">Body · Schibsted Grotesk</dt>
            <dd className="mt-2 text-lg leading-relaxed">When the price touches it, your claim pays out seconds later.</dd>
          </div>
          <div>
            <dt className="label text-muted">Utility · JetBrains Mono</dt>
            <dd className="num mt-2 text-lg">BTC 47,249.12 · conf 3.8 bps · +8 s</dd>
          </div>
        </dl>
        <p className="mt-6 max-w-2xl text-sm text-ink-2">
          Scale: hero clamp(3.5rem, 13vw, 13rem) at line-height 0.9; sections clamp(2rem, 4.5vw, 4.5rem) at 1.0; body clamp(1rem, 1.05vw,
          1.2rem) at 1.55; labels 0.75rem mono, +0.08em, capitals.
        </p>
      </Section>

      <Section n="Motion" title="One deployment per page">
        <ul className="grid max-w-3xl gap-3 text-ink-2">
          <li>
            <strong className="text-ink">The loud moment</strong> is the landing’s deployment: the bag inflates, the name widens, the nylon
            fills the frame. Nothing else competes with it.
          </li>
          <li>
            <strong className="text-ink">Reveals</strong> run once, 0.6–1.0 s, on <code className="num">cubic-bezier(0.16, 1, 0.3, 1)</code>
            ; toggles use <code className="num">cubic-bezier(0.65, 0, 0.35, 1)</code>.
          </li>
          <li>
            <strong className="text-ink">A press deploys:</strong> the button compresses, springs back a touch past full size and a yellow
            ring expands from it. Success notes inflate once. Page changes sweep a dashed barrier across the top.
          </li>
          <li>
            <strong className="text-ink">Reduced motion</strong> turns all of it off: no pin, no scrub, the deployed state shown still.
          </li>
        </ul>
      </Section>

      <Section n="Files" title="Download">
        <ul className="grid gap-2 sm:grid-cols-2">
          {FILES.map(([f, what]) => (
            <li key={f}>
              <a href={`/brand/${f}`} download className="flex items-center justify-between rounded-xl px-4 py-3 ring-1 ring-line hover:bg-surface-2">
                <span className="font-medium">{what}</span>
                <span className="label text-muted">{f}</span>
              </a>
            </li>
          ))}
        </ul>
        <p className="mt-6 text-sm text-ink-2">
          Fonts are open source (SIL OFL): Anybody, Schibsted Grotesk and JetBrains Mono. See the live system on the{" "}
          <Link href="/" className="font-semibold underline underline-offset-2">
            landing
          </Link>
          .
        </p>
      </Section>
    </>
  );
}
