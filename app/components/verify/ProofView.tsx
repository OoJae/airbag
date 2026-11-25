"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, DirectionTag, InfoNote, cx } from "@/components/ui";
import { base64Decode, hexEncode } from "@/lib/base58";
import { PYTH_FEED_IDS, PYTH_RECEIVERS } from "@/lib/constants";
import type { ProofRecord } from "@/lib/data";
import { isoSeconds, level, shortAddr, usd } from "@/lib/format";
import {
  PRICE_UPDATE_V2_DISCRIMINATOR,
  checkPair,
  checkPrint,
  sha256Prefix8,
  toE8,
  type CheckResult,
  type PriceUpdateV2,
} from "@/lib/pyth";
import { loadPrintVerifier, WASM_VERIFIER_PATH } from "@/lib/verifier";
import { secondDecoderCheck, signedPayloadChecks } from "@/lib/signedChecks";
import type { SignatureVerification } from "@/lib/data/adapters";
import { useData } from "@/components/providers";
import { explorerUrl } from "@/lib/chain/env";
import { BytesView, DecodedFields } from "./BytesView";
import { ChecksTable } from "./ChecksTable";

interface Run {
  perPrint: { checks: CheckResult[]; parsed: PriceUpdateV2 | null; bytes: Uint8Array }[];
  pair: CheckResult | null;
  claim: CheckResult[];
  discriminator: CheckResult | null;
  ms: number;
  at: string;
}

function receiverLabel(owner: string): string {
  if (owner === PYTH_RECEIVERS.core) return "Pyth receiver, Core (rec5EKMG…)";
  if (owner === PYTH_RECEIVERS.proCompatible) return "Pyth receiver, Pro-compatible (rec2HHDD…)";
  return owner;
}

/** Pure (apart from timing and WebCrypto): every check, from the proof's raw bytes. */
async function computeRun(proof: ProofRecord): Promise<Run> {
  const t0 = performance.now();
  const terms = {
    feedIdHex: PYTH_FEED_IDS[proof.claim.asset],
    direction: proof.claim.direction,
    barrierE8: toE8(proof.claim.barrier),
    t0: BigInt(proof.claim.t0),
    tEnd: BigInt(proof.claim.endsAt),
  };
  const ctx = { owner: "", proveTime: BigInt(proof.prove.clockTime), rule: proof.rule === "b" ? ("b" as const) : ("a" as const) };
  const perPrint = proof.prints.map((pr) => {
    const bytes = base64Decode(pr.bytesBase64) ?? new Uint8Array();
    const r = checkPrint(bytes, terms, { ...ctx, owner: pr.owner });
    return { ...r, bytes };
  });
  const pair = proof.rule === "b" ? checkPair(perPrint[0]?.parsed ?? null, perPrint[1]?.parsed ?? null) : null;
  const prefix = await sha256Prefix8("account:PriceUpdateV2");
  const discriminator: CheckResult | null = prefix
    ? {
        id: "disc-derivation",
        label: "Discriminator constant equals sha256(\"account:PriceUpdateV2\")[0..8]",
        source: "Anchor account discriminator, recomputed with WebCrypto",
        expected: hexEncode(PRICE_UPDATE_V2_DISCRIMINATOR),
        actual: hexEncode(prefix),
        pass: hexEncode(prefix) === hexEncode(PRICE_UPDATE_V2_DISCRIMINATOR),
      }
    : null;
  const armed = proof.claim.t0 + 30;
  const earliest = Math.min(...perPrint.map((p) => Number(p.parsed?.publishTime ?? Infinity)));
  const claim: CheckResult[] = [
    {
      id: "armed",
      label: "Claim was armed before the print",
      source: "ARCHITECTURE.md §4.3 (claim_payable)",
      expected: `t0 + 30 s = ${isoSeconds(armed)} ≤ earliest print`,
      actual: Number.isFinite(earliest) ? isoSeconds(earliest) : "no print",
      pass: Number.isFinite(earliest) && armed <= earliest,
    },
  ];
  return {
    perPrint,
    pair,
    claim,
    discriminator,
    ms: performance.now() - t0,
    at: new Date().toISOString(),
  };
}

/** Re-runs every check `prove_touch` applies, from the raw account bytes, in this browser. */
interface WasmRun {
  sigs: (SignatureVerification | null)[];
  checks: CheckResult[][];
  ms: number;
}

/** Signature, Merkle and second-decoder checks in the WASM verifier, for every print. */
async function computeWasm(proof: ProofRecord, run: Run): Promise<WasmRun | null> {
  const v = await loadPrintVerifier();
  if (!v.wasmAvailable) return null;
  const t0 = performance.now();
  const sigs: (SignatureVerification | null)[] = [];
  const checks: CheckResult[][] = [];
  for (const [i, pr] of proof.prints.entries()) {
    const parsed = run.perPrint[i]?.parsed ?? null;
    const rows: CheckResult[] = [secondDecoderCheck(await v.decodePriceUpdate(run.perPrint[i]?.bytes ?? new Uint8Array()), parsed)];
    let sig: SignatureVerification | null = null;
    if (pr.payload) {
      const vaa = base64Decode(pr.payload.vaaBase64);
      const merkle = base64Decode(pr.payload.merkleBase64);
      if (vaa && merkle) {
        sig = await v.verifyArchivedPayload({ vaa, merkleUpdate: merkle });
        rows.push(...signedPayloadChecks(sig, parsed));
      }
    }
    sigs.push(sig);
    checks.push(rows);
  }
  return { sigs, checks, ms: performance.now() - t0 };
}

export function ProofView({ proof }: { proof: ProofRecord }) {
  const [run, setRun] = useState<Run | null>(null);
  const [wasmRun, setWasmRun] = useState<WasmRun | null>(null);
  const [wasm, setWasm] = useState<"checking" | "available" | "missing">("checking");
  const { env } = useData();

  const recompute = useCallback(
    () =>
      computeRun(proof).then(async (r) => {
        setRun(r);
        setWasmRun(await computeWasm(proof, r));
      }),
    [proof],
  );

  useEffect(() => {
    let alive = true;
    computeRun(proof).then(async (r) => {
      if (!alive) return;
      setRun(r);
      const w = await computeWasm(proof, r);
      if (alive) setWasmRun(w);
    });
    loadPrintVerifier().then((v) => {
      if (alive) setWasm(v.wasmAvailable ? "available" : "missing");
    });
    return () => {
      alive = false;
    };
  }, [proof]);

  const all = run
    ? [
        ...run.perPrint.flatMap((p) => p.checks),
        ...(run.pair ? [run.pair] : []),
        ...run.claim,
        ...(wasmRun ? wasmRun.checks.flat() : []),
      ]
    : [];
  const allPass = run ? all.every((c) => c.pass) : null;
  const c = proof.claim;
  const synthetic = proof.prints.some((p) => p.synthetic);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={proof.outcome === "paid" ? "good" : "bad"}>{proof.outcome === "paid" ? "Paid" : "Rejected"}</Badge>
        <Badge>Rule ({proof.rule})</Badge>
        {proof.demo ? <Badge tone="warn">Demo · not a mainnet payout</Badge> : null}
        {synthetic ? <Badge tone="warn">Synthetic prints</Badge> : <Badge tone="info">Real archived Pyth message</Badge>}
      </div>

      {proof.note ? <InfoNote tone={proof.outcome === "rejected" ? "bad" : "neutral"}>{proof.note}</InfoNote> : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="p-4 sm:p-5 lg:col-span-1">
          <h2 className="mb-3 font-semibold">The claim</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Terms</dt>
              <dd className="text-right">
                <DirectionTag direction={c.direction} compact /> {c.asset} {level(c.asset, c.barrier)}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Cover</dt>
              <dd className="num">{usd(c.cover, { decimals: 0 })}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Bought (t0)</dt>
              <dd className="num text-right">{isoSeconds(c.t0)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Window ends (T)</dt>
              <dd className="num text-right">{isoSeconds(c.endsAt)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Owner</dt>
              <dd className="num">{shortAddr(c.owner, 6)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Pays to</dt>
              <dd>{c.payoutMode === "phoenix" ? "Owner’s Phoenix account" : "Owner’s wallet"}</dd>
            </div>
          </dl>
        </Card>

        <Card className="p-4 sm:p-5 lg:col-span-2">
          <h2 className="mb-3 font-semibold">Proof and payout</h2>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div className="flex justify-between gap-3">
              <dt className="text-muted">prove_touch clock</dt>
              <dd className="num">{isoSeconds(proof.prove.clockTime)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Slot</dt>
              <dd className="num">{proof.prove.slot.toLocaleString("en-US")}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Prover</dt>
              <dd className="num">{shortAddr(proof.prove.prover, 6)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Transaction</dt>
              <dd className="num">
                {proof.prove.signature && !proof.demo ? (
                  <a className="text-info underline-offset-2 hover:underline" href={explorerUrl(env, "tx", proof.prove.signature)} target="_blank" rel="noreferrer">
                    {shortAddr(proof.prove.signature, 8)}
                  </a>
                ) : proof.prove.signature ? (
                  shortAddr(proof.prove.signature, 8)
                ) : (
                  "none (demo)"
                )}
              </dd>
            </div>
            {proof.payout ? (
              <>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Paid</dt>
                  <dd className="num font-semibold">{usd(proof.payout.amountUsd, { decimals: 0 })}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Print → payout</dt>
                  <dd className="num font-semibold">{proof.payout.latencySeconds} s</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">To account</dt>
                  <dd className="num">{shortAddr(proof.payout.toAccount, 6)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Prover bounty</dt>
                  <dd className="num">{usd(proof.prove.bountyUsd)}</dd>
                </div>
              </>
            ) : (
              <div className="text-bad sm:col-span-2">No payout: the proof was rejected.</div>
            )}
          </dl>
        </Card>
      </div>

      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold">Every check, recomputed in this browser</h2>
            <p className="text-sm text-muted">
              {run
                ? `Ran ${all.length} checks from raw bytes in ${run.ms.toFixed(1)} ms at ${run.at}. Exact integer arithmetic, no server.`
                : "Running…"}
            </p>
          </div>
          <div className="flex items-center gap-3">
            {allPass !== null ? (
              <span className={cx("text-sm font-semibold", allPass ? "text-good" : "text-bad")}>
                {allPass ? "All checks pass" : "At least one check fails"}
              </span>
            ) : null}
            <Button size="sm" onClick={() => void recompute()}>
              Recompute
            </Button>
          </div>
        </div>
        {run ? (
          <div className="mt-4 space-y-4">
            {run.perPrint.map((p, i) => (
              <ChecksTable
                key={i}
                checks={p.checks}
                caption={run.perPrint.length > 1 ? `Print ${i + 1} of ${run.perPrint.length}` : "The print"}
              />
            ))}
            {run.pair || run.claim.length ? (
              <ChecksTable checks={[...(run.pair ? [run.pair] : []), ...run.claim]} caption="Claim-level checks" />
            ) : null}
            {wasmRun
              ? wasmRun.checks.map((rows, i) => (
                  <ChecksTable
                    key={`wasm-${i}`}
                    checks={rows}
                    caption={`Signed payload and second decoder (WASM, ${wasmRun.ms.toFixed(1)} ms)${proof.prints.length > 1 ? ` · print ${i + 1}` : ""}`}
                  />
                ))
              : null}
            {run.discriminator ? <ChecksTable checks={[run.discriminator]} caption="Constants" /> : null}
          </div>
        ) : null}
      </Card>

      {proof.prints.map((pr, i) => {
        const r = run?.perPrint[i];
        return (
          <Card key={pr.account} className="p-4 sm:p-5">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold">
                Signed print{proof.prints.length > 1 ? ` ${i + 1}` : ""}: PriceUpdateV2 account
              </h2>
              <span className="num text-xs text-muted">{shortAddr(pr.account, 8)}</span>
            </div>
            <p className="mb-3 text-sm text-ink-2">
              Owner: <span className="num">{receiverLabel(pr.owner)}</span>.{" "}
              {pr.synthetic
                ? "Synthetic bytes in the real account layout."
                : proof.demo
                  ? "Account image reconstructed from a real signed Pyth message (fields byte-for-byte); write authority and address are test fixtures."
                  : pr.reconstructed
                    ? "The account has been re-used since the proof; this image is rebuilt from the signed message posted in the prove transaction and the slot the claim recorded."
                    : "The account’s bytes as read from the chain now (it still holds the proven print)."}
            </p>
            {r?.parsed ? <DecodedFields p={r.parsed} /> : null}
            <details className="mt-4">
              <summary className="cursor-pointer text-sm font-semibold">Raw bytes ({r?.bytes.length ?? 0})</summary>
              <div className="mt-3">{r ? <BytesView bytes={r.bytes} parsed={r.parsed} /> : null}</div>
              <textarea
                readOnly
                aria-label="Account bytes, base64"
                className="num mt-3 h-20 w-full rounded-xl border border-line bg-surface-2 p-2 text-[11px] text-ink-2"
                value={pr.bytesBase64}
              />
            </details>
          </Card>
        );
      })}

      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Signatures and Merkle path</h2>
          <Badge tone={wasm === "available" ? "good" : "neutral"}>
            {wasm === "checking" ? "Checking…" : wasm === "available" ? "WASM verifier loaded" : "WASM verifier not bundled"}
          </Badge>
        </div>
        <p className="mt-2 text-sm text-ink-2">
          The checks above trust that the Pyth receiver verified the router signatures when the account was posted (that is
          what “Full” records). To re-check the signatures themselves, verify the archived payload: keccak256 of the VAA body,
          recovery of 3 secp256k1 signers in the active 5-key router set, the Pythnet emitter, and the Merkle path to the
          signed root.
        </p>
        {wasmRun?.sigs.some((x) => x) ? (
          <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {wasmRun.sigs.map((sg, i) =>
              sg ? (
                <div key={i} className="sm:col-span-2">
                  <div className={cx("font-semibold", sg.ok ? "text-good" : "text-bad")}>
                    {sg.ok ? "Verified in this browser" : "Verification failed"}: {sg.detail}
                  </div>
                  {sg.ok ? (
                    <div className="num mt-1 break-all text-xs text-ink-2">
                      signers {sg.signers.join(", ")} · guardian set {sg.guardianSetIndex} · sequence {sg.sequence} · root {sg.merkleRoot}
                    </div>
                  ) : null}
                </div>
              ) : null,
            )}
          </dl>
        ) : null}
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-2">
          <li>
            In this browser: <code className="num text-xs">{WASM_VERIFIER_PATH}</code> (app/verifier: the oracle spike’s{" "}
            <code className="num text-xs">wire.rs</code> and <code className="num text-xs">price_update.rs</code> compiled to WASM,
            sha256-checked on load).
            {proof.prints.some((p) => p.payload) ? "" : " This proof has no signed payload attached, so only the account checks run."}
          </li>
          <li>
            Today, from the repository:{" "}
            <code className="num break-all text-xs">
              cd spikes/oracles/decoder &amp;&amp; cargo run -- verify-payload ../fixtures/archived_payload.{c.asset.toLowerCase()}_usd.json
            </code>
            {synthetic ? " (real payloads only; synthetic prints have no signatures)." : "."}
          </li>
        </ul>
      </Card>

      <p className="text-sm text-muted">
        Want to check bytes from somewhere else?{" "}
        <Link href="/verify/#check-bytes" className="font-semibold text-info underline-offset-2 hover:underline">
          Paste any PriceUpdateV2 account
        </Link>
        .
      </p>
    </div>
  );
}
