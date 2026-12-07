import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { OddsTry } from "@/components/developers/OddsTry";
import { Badge, Card, InfoNote, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Touch-odds API" };

/** The devnet deployment's public API (the app rewrites /api/* to the indexer). */
const BASE = "https://airbag-beta.vercel.app/api";

function Code({ children }: { children: ReactNode }) {
  return <pre className="num overflow-x-auto rounded-xl border border-line bg-surface-2 p-3 text-xs leading-relaxed text-ink">{children}</pre>;
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-t border-line py-2 sm:grid-cols-[12rem_1fr] sm:gap-4">
      <dt className="num text-sm font-semibold text-ink">{name}</dt>
      <dd className="text-sm text-ink-2">{children}</dd>
    </div>
  );
}

const ODDS_EXAMPLE = `{
  "cluster": "devnet",
  "disclaimer": "devnet: test money (dUSDC), not a live market. Indicative Pyth-touch odds …; not advice and not an offer. …",
  "asOf": 1796680000,
  "tablesVersion": 1,
  "spot": { "BTC": { "price": 47912.5, "publishTime": 1796679940, "ageS": 60, "source": "vol-sampler" } },
  "vol":  { "BTC": { "sigmaAnnual": 0.4996, "samples": 812, "lastPublishTime": 1796679940, "fresh": true } },
  "rungs": [
    {
      "rung": "5G8QqWPS…", "market": "ApnBNa8R…",
      "asset": "BTC", "direction": "down", "product": "ladder",
      "level": 40000, "windowEnd": 1798761600, "secondsLeft": 2081600,
      "poolOdds":   { "yesPrice": 0.0805, "touchOdds": 0.161, "z": -1.4012, "slot": 530578891 },
      "anchor":     { "dstar": 0.0791, "touchOdds": 0.1582, "z": -1.4115, "smile": 1, "sigmaEff": 0.4996 },
      "historical": { "touchOdds": 0.1949, "dstar": 0.0812, "pathMult": 1.2 },
      "eventAddonBps": 34,
      "touched": false,
      "lastProvenTouchAt": null,
      "sellable": true,
      "reasons": []
    }
  ]
}`;

export default function ApiDocsPage() {
  return (
    <>
      <PageHeader eyebrow="Developers · devnet" title="Touch-odds API">
        Read-only JSON over HTTPS: the odds that a verified Pyth print touches a level before a window ends, for every
        level Airbag lists and for any level you ask about. No key, open CORS, cached for 5 seconds.
      </PageHeader>

      <div className="space-y-6">
        <InfoNote tone="accent">
          <strong>Devnet, test money, not advice.</strong> This API serves Airbag’s devnet deployment, which runs on a test
          token (dUSDC) with no real money and no real users claimed. The odds are model and market estimates computed from
          on-chain state; they are not a forecast, an offer or advice, and they are not liquidation odds. Shapes may change
          before mainnet.
        </InfoNote>

        <Card className="p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="info">GET</Badge>
            <h2 className="num text-lg font-semibold">/v1/odds</h2>
          </div>
          <p className="mt-2 text-sm text-ink-2">
            Every level whose window is still open: three odds side by side, and whether it sells right now (and why not).
          </p>
          <div className="mt-3">
            <Code>{`curl -s ${BASE}/v1/odds | jq '.rungs[] | {asset, direction, level, pool: .poolOdds.touchOdds, anchor: .anchor.touchOdds, historical: .historical.touchOdds, sellable}'`}</Code>
          </div>
          <dl className="mt-4">
            <Field name="poolOdds.touchOdds">
              The market’s view: twice the pm-AMM price of the level’s close-beyond digital (the reflection principle). The
              Hit Board’s “Market odds”.
            </Field>
            <Field name="anchor.touchOdds">
              The oracle anchor: twice D*, the close-beyond probability at the on-chain volatility estimate σ times the anchor smile.
              The keeper anchors each pool to this; <span className="num">anchor.z</span> is its normal score.
            </Field>
            <Field name="historical.touchOdds">
              Calibrated on two years of prints: min(0.99, 2 · D* · m) with the timelocked tables’ path multiplier m. The Hit
              Board’s “Historical odds”.
            </Field>
            <Field name="sellable, reasons[]">
              Whether a buy would pass the gates the indexer can check (touched, seeding, pauses, breakers, final and event
              locks, a stale volatility sample, the 1–35% sales band, the up-level refusal, the pool against its anchor). The chain still
              checks the vault’s caps and the print at buy time.
            </Field>
            <Field name="spot, vol">
              The print the odds use (the newest the indexer stored: the volatility sampler’s or a posted Pyth print) and its{" "}
              <span className="num">ageS</span>, and the volatility estimate σ from the on-chain sampler.
            </Field>
            <Field name="touched, lastProvenTouchAt">
              <span className="num">touched</span>: the newest stored print is through the level now (the board shows it as
              touched). <span className="num">lastProvenTouchAt</span>: the print time of the newest accepted proof. A level
              stays on sale after a touch, because a claim bought later needs a print after its own arming.
            </Field>
            <Field name="eventAddonBps">
              The largest scheduled-event add-on (FOMC, CPI…) inside the window, in bps of cover.
            </Field>
          </dl>
          <details className="mt-3">
            <summary className="cursor-pointer text-sm font-semibold text-info">Example answer (shape; values illustrative)</summary>
            <div className="mt-2">
              <Code>{ODDS_EXAMPLE}</Code>
            </div>
          </details>
        </Card>

        <Card className="p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="info">GET</Badge>
            <h2 className="num text-lg font-semibold">/v1/odds/quote?asset=&amp;level=&amp;direction=&amp;end=</h2>
          </div>
          <p className="mt-2 text-sm text-ink-2">
            Touch odds for any level and window, priced exactly as a level created now with those terms would be gated: the
            same volatility estimate, anchor smile and tables as the listed levels.
          </p>
          <div className="mt-3 space-y-2">
            <Code>{`curl -s "${BASE}/v1/odds/quote?asset=BTC&level=45000&direction=down&end=2027-01-01T00:00:00Z"`}</Code>
            <Code>{`curl -s "${BASE}/v1/odds/quote?asset=SOL&level=150&end=1798761600" | jq '{anchor: .anchor.touchOdds, historical: .historical.touchOdds, spot: .spot}'`}</Code>
          </div>
          <dl className="mt-4">
            <Field name="asset">BTC or SOL.</Field>
            <Field name="level">A decimal USD price, at most 8 decimals, between 0.2× and 5× the spot.</Field>
            <Field name="direction">
              <span className="num">up</span> or <span className="num">down</span>. Optional: inferred from the spot. A level
              the spot has already reached is refused (its touch odds are 1).
            </Field>
            <Field name="end">Unix seconds, or ISO 8601 with a zone; from 60 seconds to 400 days ahead.</Field>
            <Field name="errors">
              400 with <span className="num">{`{"error": "…"}`}</span> for any bad input; 404 for an asset with no stored
              print yet; 503 while the quote engine or the tables are not loaded.
            </Field>
          </dl>
          <h3 className="mt-5 text-sm font-semibold">Try it</h3>
          <div className="mt-2">
            <OddsTry />
          </div>
        </Card>

        <Card className="p-4 text-sm text-ink-2 sm:p-5">
          <h2 className="mb-2 text-lg font-semibold text-ink">How fresh, and how it is computed</h2>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              The indexer computes the odds from what it already stores (the active tables, Config, the vault, each asset’s
              volatility sampler, pool snapshots and indexed prints). It sends no extra RPC request to answer you.
            </li>
            <li>
              The math is the programs’ own fixed point, compiled to WebAssembly and shared with the app, so the numbers
              match the Hit Board for the same print. The board prices against a print seconds old; the API uses the newest
              print the indexer stored, and says how old it is in <span className="num">spot.ageS</span>.
            </li>
            <li>Answers are cached for 5 seconds (<span className="num">cache-control: public, max-age=5</span>).</li>
            <li>
              The rest of the indexer is public too: <span className="num">/v1/hitboard</span>,{" "}
              <span className="num">/v1/payouts</span> (the{" "}
              <Link href="/saved/" className="font-semibold text-info underline-offset-2 hover:underline">
                Saved wall
              </Link>
              ), <span className="num">/v1/calibration</span>, <span className="num">/v1/dashboard</span> and{" "}
              <span className="num">/v1/tables</span>.
            </li>
          </ul>
        </Card>
      </div>
    </>
  );
}
