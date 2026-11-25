"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useCompliance, useGeo, useWallet } from "@/components/providers";
import { Badge, Button, InfoNote, Sheet } from "@/components/ui";
import {
  attestationMessage,
  loadAttestation,
  saveAttestation,
  sha256Hex,
  type AttestationRecord,
} from "@/lib/attestation";
import { hexEncode } from "@/lib/base58";

/** Returns the stored attestation for the connected wallet and current documents, if any. */
export function useAttestation(): AttestationRecord | null {
  const w = useWallet();
  const c = useCompliance();
  return useMemo(() => (w.account ? loadAttestation(w.account.address, c) : null), [w.account, c]);
}

/**
 * L3: a signed off-chain message naming the hashes of the Terms and the Risk Disclosure
 * (geofence-policy.md §4). Required before the first (simulated) purchase and after any change.
 */
export function AttestationDialog({
  open,
  onClose,
  onSigned,
}: {
  open: boolean;
  onClose: () => void;
  onSigned: (r: AttestationRecord) => void;
}) {
  const w = useWallet();
  const c = useCompliance();
  const geo = useGeo();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [issuedAt] = useState(() => new Date().toISOString());
  const country = geo.country ?? "demo";
  const message = w.account
    ? attestationMessage({ wallet: w.account.address, country, issuedAt, compliance: c })
    : "";

  async function sign() {
    if (!w.account || !w.adapter) return;
    setBusy(true);
    setErr(null);
    try {
      const bytes = new TextEncoder().encode(message);
      const sig = await w.adapter.signMessage(w.account, bytes);
      const rec: AttestationRecord = {
        wallet: w.account.address,
        termsSha256: c.termsSha256,
        riskSha256: c.riskSha256,
        messageSha256: await sha256Hex(bytes),
        signatureHex: hexEncode(sig),
        country,
        issuedAt,
        simulated: w.adapter.simulated,
      };
      saveAttestation(rec);
      onSigned(rec);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Signing failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title="Sign the eligibility attestation" wide>
      <div className="space-y-4 text-sm">
        <p className="text-ink-2">
          This is an off-chain message. Signing it costs nothing and moves no funds. It records that you accept the{" "}
          <Link className="text-info underline" href="/terms/">Terms</Link> and the{" "}
          <Link className="text-info underline" href="/risk/">Risk Disclosure</Link> identified by the hashes below.
        </p>
        <pre className="num max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-line bg-surface-2 p-3 text-[11.5px] leading-relaxed text-ink">
          {message}
        </pre>
        {w.adapter?.simulated ? (
          <InfoNote tone="accent">
            <Badge tone="warn">Demo wallet</Badge> The demo wallet produces a simulated signature (a SHA-256 digest), not a
            real one.
          </InfoNote>
        ) : null}
        <InfoNote>
          The documents are drafts that still need review by counsel. In production the attestation is stored server-side
          with the country code at signing; this preview keeps it in your browser only.
        </InfoNote>
        {err ? <InfoNote tone="bad">{err}</InfoNote> : null}
        <div className="flex flex-wrap gap-3">
          <Button variant="primary" onClick={sign} disabled={busy || !w.account}>
            {busy ? "Waiting for wallet…" : "Sign attestation"}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Not now
          </Button>
        </div>
      </div>
    </Sheet>
  );
}
