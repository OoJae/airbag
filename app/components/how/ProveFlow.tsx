import Link from "next/link";

const STEPS = [
  {
    n: "1",
    title: "Pyth signs a print",
    body: "Every second, Pyth’s routers sign a price message for BTC/USD and SOL/USD (3 of 5 signatures).",
  },
  {
    n: "2",
    title: "Anyone posts it",
    body: "The signed print is posted to Solana through Pyth’s receiver in one transaction (about 99K compute units).",
  },
  {
    n: "3",
    title: "Anyone proves the touch",
    body: "prove_touch re-checks the owner, Full verification, feed, time window, price against the barrier and confidence. It takes no price or outcome argument.",
  },
  {
    n: "4",
    title: "The owner is paid",
    body: "USDC goes to the claim owner’s wallet, or into their own Phoenix account. Usually seconds after the print. The prover earns a $0.10 bounty.",
  },
] as const;

export function ProveFlow() {
  return (
    <div>
      <ol className="grid gap-3 md:grid-cols-4">
        {STEPS.map((s, i) => (
          <li key={s.n} className="relative rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-center gap-2">
              <span className="num flex h-7 w-7 items-center justify-center rounded-full bg-ink text-sm font-bold text-bg">
                {s.n}
              </span>
              <h3 className="font-semibold">{s.title}</h3>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-ink-2">{s.body}</p>
            {i < STEPS.length - 1 ? (
              <span aria-hidden className="absolute -right-2.5 top-1/2 hidden h-px w-3 bg-line-strong md:block" />
            ) : null}
          </li>
        ))}
      </ol>
      <p className="mt-3 text-sm text-ink-2">
        No resolver key decides a payout: the program reads a print that Pyth’s receiver has already verified and applies
        fixed rules to it. You still trust Pyth’s signers (or Chainlink’s, for rule c), Solana, and the programs’ timelocked
        upgrade path.{" "}
        <Link href="/verify/" className="font-semibold text-info underline-offset-2 hover:underline">
          Re-check a payout in your browser
        </Link>
        .
      </p>
    </div>
  );
}
