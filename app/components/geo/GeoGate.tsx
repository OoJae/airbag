"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useClientValue } from "@/components/useClientValue";
import { useGeo } from "@/components/providers";
import { Badge, Button, Card, Skeleton } from "@/components/ui";
import { ATTESTATION_STATEMENTS } from "@/lib/attestation";
import { BLOCKED_COUNTRIES, DEVNET_GEO_BANNER, type GeoDecision, REVIEW_COUNTRIES } from "@/lib/geofence";

const ENTRY_KEY = "airbag.entry.v1";

function readEntry(): boolean {
  try {
    return localStorage.getItem(ENTRY_KEY) === "yes";
  } catch {
    return false;
  }
}

/**
 * Wraps every surface the geofence policy restricts (§4 "What blocked visitors see": no wallet
 * connection, quotes, odds tickers, Hit Board or Radar). Gated content renders only on the client,
 * after the decision, so the static HTML carries no odds or quotes.
 *
 * In production this mirrors, and never replaces, the edge and API checks (L1–L2).
 */
export function GeoGate({ children, feature }: { children: ReactNode; feature: string }) {
  const geo = useGeo();
  const stored = useClientValue<boolean | null>(readEntry, null);
  const [justEntered, setJustEntered] = useState(false);
  const entered = justEntered ? true : stored;

  if (geo.status === "checking" || entered === null) {
    return (
      <div className="space-y-3 py-8" aria-busy="true" aria-label="Checking availability">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
    );
  }
  // devnet: advisory only (no real money), never blocks; the banner says what mainnet enforces
  if (geo.decision?.reason === "DEVNET_ADVISORY")
    return (
      <>
        <DevnetGeoBanner decision={geo.decision} />
        {children}
      </>
    );
  if (!geo.decision?.allowed) return <BlockedNotice label={geo.decision?.label ?? "Unknown"} reason={geo.decision?.reason ?? "GEO_UNKNOWN"} />;
  if (!entered) return <EntryCheck feature={feature} onDone={() => setJustEntered(true)} demo={geo.decision.reason === "DEMO_REGION"} />;
  return <>{children}</>;
}

/** The devnet advisory banner (lib/geofence.ts `geoModeFor`): shown, never blocking. */
export function DevnetGeoBanner({ decision }: { decision: GeoDecision }) {
  const a = decision.advisory;
  return (
    <div role="note" className="mb-4 rounded-xl border border-line bg-surface-2 px-4 py-3 text-sm text-ink-2">
      <Badge tone="warn">Devnet</Badge> <span className="font-semibold text-ink">{DEVNET_GEO_BANNER}</span>{" "}
      <Link className="text-info underline" href="/terms/#geofence-policy">
        Geofence policy
      </Link>
      {a && !a.allowed ? <span className="mt-1 block text-xs text-muted">On mainnet this location would be blocked: {a.label} ({a.reason}).</span> : null}
    </div>
  );
}

function EntryCheck({ feature, onDone, demo }: { feature: string; onDone: () => void; demo: boolean }) {
  const [age, setAge] = useState(false);
  const [place, setPlace] = useState(false);
  const [understand, setUnderstand] = useState(false);
  const ok = age && place && understand;
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="p-6">
        <div className="mb-3 flex items-center gap-2">
          <Badge tone="accent">Before you continue</Badge>
          {demo ? <Badge tone="warn">Demo region · mock geolocation</Badge> : null}
        </div>
        <h1 className="text-2xl font-bold tracking-tight">{feature} is for adults outside restricted regions</h1>
        <p className="mt-2 text-sm text-ink-2">
          Touch claims resemble binary options, which several regulators restrict. Confirm the following to see quotes. You
          will sign a full attestation with your wallet before any purchase.
        </p>
        <fieldset className="mt-5 space-y-3">
          <legend className="sr-only">Eligibility</legend>
          <label className="flex gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--accent)]" checked={age} onChange={(e) => setAge(e.target.checked)} />
            <span>{ATTESTATION_STATEMENTS[0]}</span>
          </label>
          <label className="flex gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--accent)]" checked={place} onChange={(e) => setPlace(e.target.checked)} />
            <span>
              {ATTESTATION_STATEMENTS[1]} I am not using a VPN or proxy to hide my location.
            </span>
          </label>
          <label className="flex gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--accent)]" checked={understand} onChange={(e) => setUnderstand(e.target.checked)} />
            <span>{ATTESTATION_STATEMENTS[4]}</span>
          </label>
        </fieldset>
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            disabled={!ok}
            onClick={() => {
              try {
                localStorage.setItem(ENTRY_KEY, "yes");
              } catch {
                /* ignore */
              }
              onDone();
            }}
          >
            Continue
          </Button>
          <Link href="/risk/" className="text-sm font-semibold text-info underline-offset-2 hover:underline">
            Read the risk disclosure
          </Link>
        </div>
      </Card>
    </div>
  );
}

export function BlockedNotice({ label, reason }: { label: string; reason: string }) {
  const named = [
    ...Object.values(BLOCKED_COUNTRIES)
      .filter((c) => !c.why.includes("EEA"))
      .map((c) => c.name),
    "the EEA",
  ];
  return (
    <div className="mx-auto max-w-2xl py-10">
      <Card className="p-6">
        <Badge tone="bad">Not available in your region</Badge>
        <h1 className="mt-3 text-2xl font-bold tracking-tight">Airbag is not available here</h1>
        <p className="mt-2 text-sm text-ink-2">
          We detected: <strong className="text-ink">{label}</strong> <span className="num text-xs text-muted">({reason})</span>.
          Quotes, odds, the Hit Board, the Radar and wallet connection are switched off for restricted regions, anonymised
          networks and locations we cannot determine.
        </p>
        <p className="mt-3 text-sm text-ink-2">
          Restricted: {named.join(", ")}, sanctioned regions, and, until counsel clears them,{" "}
          {Object.values(REVIEW_COUNTRIES)
            .map((c) => c.name)
            .join(", ")}
          . Please do not use a VPN to get around this.
        </p>
        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          <Link className="rounded-xl border border-line px-3 py-2.5 text-sm font-semibold hover:bg-surface-2" href="/how-it-works/">
            How it works
          </Link>
          <Link className="rounded-xl border border-line px-3 py-2.5 text-sm font-semibold hover:bg-surface-2" href="/verify/">
            Verify pages (re-check any payout)
          </Link>
          <Link className="rounded-xl border border-line px-3 py-2.5 text-sm font-semibold hover:bg-surface-2" href="/dashboard/">
            Public dashboard
          </Link>
          <Link className="rounded-xl border border-line px-3 py-2.5 text-sm font-semibold hover:bg-surface-2" href="/terms/#geofence-policy">
            Geofence policy
          </Link>
        </div>
        <p className="mt-4 text-xs text-muted">
          Reviewers can run the mainnet-fork replay instead (see JUDGES.md in the repository).
        </p>
      </Card>
    </div>
  );
}
