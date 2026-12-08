import Link from "next/link";
import { DISCLAIMER } from "@/lib/geofence";
import { UseSystemTheme } from "./ThemeToggle";

export function Footer() {
  return (
    <footer className="mt-16 border-t border-line">
      <div className="mx-auto grid max-w-6xl gap-6 px-4 py-8 text-sm text-muted md:grid-cols-[2fr_1fr_1fr]">
        <div className="space-y-2">
          <p className="font-semibold text-ink-2">{DISCLAIMER}</p>
          <p>
            Prices and odds are estimates, not advice. “Odds” are Pyth-touch odds: how often a verified oracle print
            reaches a level. They are not the probability that a perp position is liquidated.
          </p>
          <p>
            Airbag is pre-launch. Its programs are unaudited. The PREDICT pm-AMM it uses is unaudited and a single key can
            upgrade it.
          </p>
        </div>
        <ul className="space-y-1.5">
          <li><Link className="hover:text-ink" href="/how-it-works/">How it works</Link></li>
          <li><Link className="hover:text-ink" href="/risk/">Risk disclosure</Link></li>
          <li><Link className="hover:text-ink" href="/risk/#non-claims">What we do not claim</Link></li>
          <li><Link className="hover:text-ink" href="/terms/">Terms of use</Link></li>
          <li><Link className="hover:text-ink" href="/terms/#geofence-policy">Geofence policy</Link></li>
        </ul>
        <ul className="space-y-1.5">
          <li><Link className="hover:text-ink" href="/verify/">Verify a payout</Link></li>
          <li><Link className="hover:text-ink" href="/saved/">Saved by Airbag</Link></li>
          <li><Link className="hover:text-ink" href="/dashboard/">Public dashboard</Link></li>
          <li><Link className="hover:text-ink" href="/api-docs/">Touch-odds API</Link></li>
          <li><Link className="hover:text-ink" href="/brand/">Brand</Link></li>
          <li><UseSystemTheme /></li>
        </ul>
      </div>
    </footer>
  );
}
