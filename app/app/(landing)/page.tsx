import Link from "next/link";

/** Placeholder until the landing (components/landing) lands; the stage is full-bleed, outside the site chrome. */
export default function LandingPage() {
  return (
    <main id="main" className="grid min-h-dvh place-items-center bg-[var(--cabin)] px-4 text-[var(--nylon)]">
      <div className="text-center">
        <h1 className="font-display text-[clamp(3.5rem,13vw,13rem)] leading-[0.9] font-extrabold tracking-[-0.03em] [font-stretch:62%]">AIRBAG</h1>
        <Link href="/board/" className="mt-8 inline-block rounded-full bg-[var(--crash)] px-6 py-3 font-semibold text-[var(--cabin)]">
          Open the Hit Board
        </Link>
      </div>
    </main>
  );
}
