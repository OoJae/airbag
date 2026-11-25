"use client";

import { useState } from "react";
import { Button, Card, Segmented } from "@/components/ui";
import { base64Decode, hexDecode } from "@/lib/base58";
import { PYTH_FEED_IDS, PYTH_RECEIVERS } from "@/lib/constants";
import { checkPrint, toE8, type CheckResult } from "@/lib/pyth";
import { ChecksTable } from "./ChecksTable";

type AssetKey = keyof typeof PYTH_FEED_IDS;

function toUnix(local: string): number {
  return Math.floor(new Date(`${local}Z`).getTime() / 1000);
}

/** Paste any PriceUpdateV2 account (base64 or hex) and claim terms; get the same checks prove_touch runs. */
export function PrintChecker() {
  const [raw, setRaw] = useState("");
  const [owner, setOwner] = useState<string>(PYTH_RECEIVERS.proCompatible);
  const [asset, setAsset] = useState<AssetKey>("BTC");
  const [direction, setDirection] = useState<"down" | "up">("down");
  const [barrier, setBarrier] = useState("62000");
  const [start, setStart] = useState("2026-11-19T22:00:05");
  const [end, setEnd] = useState("2026-11-20T00:30:00");
  const [prove, setProve] = useState("2026-11-20T00:00:03");
  const [result, setResult] = useState<CheckResult[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  function run() {
    setErr(null);
    const t = raw.trim();
    const bytes = /^[0-9a-fA-Fx\s]+$/.test(t) && t.replace(/\s|0x/g, "").length % 2 === 0 ? hexDecode(t.replace(/\s/g, "")) : base64Decode(t);
    if (!bytes || bytes.length === 0) {
      setErr("Could not decode the bytes. Paste base64 (as returned by getAccountInfo) or hex.");
      setResult(null);
      return;
    }
    const b = Number(barrier);
    if (!Number.isFinite(b) || b <= 0) {
      setErr("Enter a positive barrier.");
      return;
    }
    const r = checkPrint(
      bytes,
      {
        feedIdHex: PYTH_FEED_IDS[asset],
        direction,
        barrierE8: toE8(b),
        t0: BigInt(toUnix(start)),
        tEnd: BigInt(toUnix(end)),
      },
      { owner: owner.trim(), proveTime: BigInt(toUnix(prove)), rule: "a" },
    );
    setResult(r.checks);
  }

  const input = "h-10 w-full rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink";
  return (
    <Card className="p-4 sm:p-5" id="check-bytes">
      <h2 className="text-lg font-semibold">Check any PriceUpdateV2 account</h2>
      <p className="mt-1 text-sm text-ink-2">
        Fetch an account with <code className="num text-xs">getAccountInfo(…, {"{"} encoding: &quot;base64&quot; {"}"})</code>, paste
        its data and owner, and set the claim terms. Times are UTC. Nothing leaves your browser.
      </p>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <label className="block text-sm md:col-span-2">
          <span className="font-semibold">Account data (base64 or hex)</span>
          <textarea
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            spellCheck={false}
            className="num mt-1 h-24 w-full rounded-xl border border-line-strong bg-surface p-2 text-xs text-ink"
            placeholder="IvEjY51+9M2…"
          />
        </label>
        <label className="block text-sm md:col-span-2">
          <span className="font-semibold">Owner program</span>
          <input className={`num ${input}`} value={owner} onChange={(e) => setOwner(e.target.value)} spellCheck={false} />
        </label>
        <div className="flex flex-wrap items-center gap-3 md:col-span-2">
          <Segmented
            label="Asset"
            value={asset}
            onChange={setAsset}
            size="sm"
            options={(Object.keys(PYTH_FEED_IDS) as AssetKey[]).map((a) => ({ value: a, label: a }))}
          />
          <Segmented
            label="Direction"
            value={direction}
            onChange={setDirection}
            size="sm"
            options={[
              { value: "down", label: "Down" },
              { value: "up", label: "Up" },
            ]}
          />
        </div>
        <label className="block text-sm">
          <span className="font-semibold">Barrier (USD)</span>
          <input className={`num ${input}`} value={barrier} onChange={(e) => setBarrier(e.target.value)} inputMode="decimal" />
        </label>
        <label className="block text-sm">
          <span className="font-semibold">Bought at (t0)</span>
          <input type="datetime-local" step={1} className={`num ${input}`} value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="block text-sm">
          <span className="font-semibold">Window ends (T)</span>
          <input type="datetime-local" step={1} className={`num ${input}`} value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <label className="block text-sm">
          <span className="font-semibold">Proof submitted at</span>
          <input type="datetime-local" step={1} className={`num ${input}`} value={prove} onChange={(e) => setProve(e.target.value)} />
        </label>
      </div>
      <div className="mt-4">
        <Button variant="primary" onClick={run} disabled={!raw.trim()}>
          Run the checks
        </Button>
      </div>
      {err ? <p className="mt-3 text-sm text-bad">{err}</p> : null}
      {result ? (
        <div className="mt-4">
          <ChecksTable checks={result} caption="Rule (a) checks" />
        </div>
      ) : null}
    </Card>
  );
}
