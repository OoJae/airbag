"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { AttachedAccounts, BuyInput } from "@airbag/sdk";
import { AttestationDialog, useAttestation } from "@/components/geo/AttestationDialog";
import { useNow, usePrice, useQuoter } from "@/components/hooks";
import { useData, useGeo, useLive, useTxSigner, useWallet } from "@/components/providers";
import { Badge, Button, DirectionTag, InfoNote, Segmented, Sheet, cx } from "@/components/ui";
import { explorerUrl } from "@/lib/chain/env";
import { buyClaim, type BuyResult } from "@/lib/chain/trade";
import type { TxStage } from "@/lib/chain/tx";
import { describeTxError } from "@/lib/chain/tx";
import { usdcToNumber } from "@/lib/chain/units";
import { AIRBAG_PROGRAM_IDS, POLICY } from "@/lib/constants";
import type { ClaimRecord, LevelQuote, PayoutMode, Rung } from "@/lib/data";
import { duration, level, pct, shortAddr, usd, utc } from "@/lib/format";
import { saleStateText } from "@/lib/quote";

/** Mock tickets show a 1% premium limit; live tickets sign an exact band (below). */
const MOCK_SLIPPAGE = 0.01;
type Band = "0" | "50" | "100";

const STAGE_TEXT: Record<TxStage, string> = {
  building: "Building the transaction…",
  sponsoring: "Fee payer (Kora) is co-signing…",
  signing: "Confirm in your wallet…",
  "waiting-for-print": "Waiting for a fresh Pyth print, then re-checking the price…",
  sending: "Sending…",
  confirming: "Confirming…",
  confirmed: "Confirmed",
};

export function Row({ k, v, strong }: { k: ReactNode; v: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-ink-2">{k}</dt>
      <dd className={cx("num text-right", strong ? "font-semibold text-ink" : "text-ink")}>{v}</dd>
    </div>
  );
}

export interface TicketExtras {
  /** Payout mode picker and attached-position context come from the Cover page. */
  payoutMode?: PayoutMode;
  attachedPositionId?: string;
  footer?: (ctx: { cover: number; quote: LevelQuote }) => ReactNode;
  coverCap?: number;
  /** Extra condition the Cover page needs before buying (e.g. the deposit permission). */
  blocker?: string | null;
  /** Live: claim mode (0 wallet, 1 Catch v1, 2 native Catch). */
  mode?: 0 | 1 | 2;
  /** Live: attached cover (Hawkeye read inside buy_claim). */
  attached?: AttachedAccounts;
  /** Live: one-tap Open + Airbag (a Flight market order before the buy). */
  open?: BuyInput["open"];
  /** Live: what the buy button says. */
  buyLabel?: string;
}

export function ClaimTicket({
  rung,
  initialCover,
  onClose,
  onBought,
  extras,
}: {
  rung: Rung | null;
  initialCover: number;
  onClose: () => void;
  onBought?: (c: ClaimRecord | BuyResult) => void;
  extras?: TicketExtras;
}) {
  const open = rung !== null;
  return (
    <Sheet
      open={open}
      onClose={onClose}
      wide
      title={
        rung ? (
          <span>
            {rung.asset} touches {level(rung.asset, rung.barrier)}{" "}
            <span className="text-muted">{byEnd(rung.endsAt)}</span>
          </span>
        ) : (
          ""
        )
      }
    >
      {rung ? <TicketBody key={rung.id} rung={rung} initialCover={initialCover} onBought={onBought} extras={extras} /> : null}
    </Sheet>
  );
}

/** "by 1 Jan", "before Monday" (a weekend window ending Monday 00:00 UTC), else "by <end, UTC>". */
export function byEnd(endsAt: number): string {
  const d = new Date(endsAt * 1000);
  const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  if (midnight && d.getUTCMonth() === 0 && d.getUTCDate() === 1) return "by 1 Jan";
  if (midnight && d.getUTCDay() === 1 && endsAt - Date.now() / 1000 < 7 * 86_400) return "before Monday";
  return `by ${utc(endsAt)}`;
}

export function TicketBody({
  rung,
  initialCover,
  onBought,
  extras,
}: {
  rung: Rung;
  initialCover: number;
  onBought?: (c: ClaimRecord | BuyResult) => void;
  extras?: TicketExtras;
}) {
  const tick = usePrice(rung.asset);
  const now = useNow(1000);
  const w = useWallet();
  const data = useData();
  const { hub } = useLive();
  const quoter = useQuoter();
  const signer = useTxSigner();
  const stored = useAttestation();
  const geo = useGeo();
  const [signedNow, setSignedNow] = useState(false);
  // devnet (geofence advisory, no real money): the jurisdiction attestation is not asked for, never blocking
  const attested = stored !== null || signedNow || geo.decision?.reason === "DEVNET_ADVISORY";
  const [attestOpen, setAttestOpen] = useState(false);
  const [cover, setCover] = useState(() =>
    Math.max(POLICY.minFillUsd, Math.floor(Math.min(initialCover, extras?.coverCap ?? Infinity))),
  );
  const [band, setBand] = useState<Band>("50");
  const [bought, setBought] = useState<ClaimRecord | null>(null);
  const [result, setResult] = useState<BuyResult | null>(null);
  const [stage, setStage] = useState<TxStage | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const live = data.kind === "live";

  if (!tick || now === null) return <div className="h-40" aria-busy="true" />;
  const q = quoter(rung, tick, cover, now, { slippageBps: Number(band) });
  if (!q) return <InfoNote>Loading the quote engine and the level’s chain state…</InfoNote>;
  const tierCap = q.exact ? usdcToNumber(q.exact.capacity.tierCap) : POLICY.perClaimCapUsd;
  const cap = Math.max(POLICY.minFillUsd, Math.floor(Math.min(q.maxFillUsd, extras?.coverCap ?? Infinity)));
  const state = saleStateText(q);
  const p = q.premium;
  const ex = q.exact;
  const maxPremiumUsd = ex ? usdcToNumber(ex.maxPremium) : p.totalUsd * (1 + MOCK_SLIPPAGE);
  const amountInUsd = ex ? usdcToNumber(ex.amountIn) : p.curveUsd + p.feeUsd;
  const touchWord = rung.direction === "down" ? "at or below" : "at or above";
  const liveBlockers = q.blockers ?? [];
  const canBuy = q.fillable && cover <= cap && !extras?.blocker && (!live || liveBlockers.length === 0);
  const busy = stage !== null && stage !== "confirmed";
  const sliderMax = Math.max(POLICY.minFillUsd, Math.min(tierCap, extras?.coverCap ?? tierCap));

  async function simulate() {
    if (!w.account) return;
    setErr(null);
    try {
      const rec = await data.claims.simulateBuy(
        {
          owner: w.account.address,
          rungId: rung.id,
          cover,
          maxPremiumUsd: maxPremiumUsd,
          payoutMode: extras?.payoutMode ?? "wallet",
          attachedPositionId: extras?.attachedPositionId,
        },
        p.totalUsd,
      );
      setBought(rec);
      onBought?.(rec);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Simulation failed");
    }
  }

  async function buy() {
    const env = hub?.trade();
    if (!env || !signer || !ex) return;
    setErr(null);
    setResult(null);
    try {
      const r = await buyClaim(env, ex, signer, {
        mode: extras?.mode ?? (extras?.payoutMode === "phoenix" ? 1 : 0),
        attached: extras?.attached,
        open: extras?.open,
        onStage: setStage,
        // a stale/future print refusal is retried once (a second wallet approval): say why
        onRetry: setErr,
      });
      setErr(null);
      setResult(r);
      onBought?.(r);
      void data.market.refresh?.();
    } catch (e) {
      setErr(describeTxError(e).message);
      setStage(null);
    }
  }

  const footerNote = live
    ? liveBlockers[0] ?? extras?.blocker ?? (ex?.printStale ? "The buy waits for the next Pyth print (about every 5 s) before it sends." : "Exact quote from the program’s own math (WASM). Your wallet signs the bounds shown above.")
    : canBuy
      ? "Preview: buying opens at launch."
      : (extras?.blocker ?? state.long);

  return (
    <div className="space-y-5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <DirectionTag direction={rung.direction} />
        <Badge>{rung.windowLabel}</Badge>
        <Badge tone={q.saleState === "open" ? (q.fillable ? "good" : "warn") : "neutral"}>{state.short}</Badge>
        {live ? <Badge tone="good">Live · {data.env.cluster}</Badge> : null}
        <span className="ml-auto text-xs text-muted">Quote refreshes with every print</span>
      </div>

      <div className="rounded-2xl border border-line bg-surface-2 p-4">
        <p className="text-base leading-relaxed text-ink">
          Pays <strong className="num">{usd(cover, { decimals: 0 })}</strong> once a verified {rung.asset} print {touchWord}{" "}
          <strong className="num">{level(rung.asset, rung.barrier)}</strong> is proven, usually seconds after the print. Costs{" "}
          <strong className="num">{usd(p.totalUsd)}</strong>. If no print reaches the level by{" "}
          <span className="num">{utc(rung.endsAt)}</span>, the claim expires and you lose the premium.
        </p>
        <div className="mt-3 grid grid-cols-3 gap-3">
          <div>
            <div className="text-xs text-muted">Market odds</div>
            <div className="num text-lg font-semibold">{pct(q.marketOdds)}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Historical odds</div>
            <div className="num text-lg font-semibold">{pct(q.historicalOdds)}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Payout ÷ cost</div>
            <div className="num text-lg font-semibold">{p.totalUsd > 0 ? `${(cover / p.totalUsd).toFixed(2)}×` : "—"}</div>
          </div>
        </div>
      </div>

      <div>
        <label htmlFor="cover" className="flex items-baseline justify-between">
          <span className="font-semibold">Cover</span>
          <span className="num text-lg font-semibold">{usd(cover, { decimals: 0 })}</span>
        </label>
        <input
          id="cover"
          type="range"
          min={POLICY.minFillUsd}
          max={sliderMax}
          step={1}
          value={cover}
          disabled={busy}
          onChange={(e) => setCover(Number(e.target.value))}
          className="mt-2 w-full accent-[var(--accent)]"
          aria-describedby="cover-help"
        />
        <p id="cover-help" className="mt-1 text-xs text-muted">
          This pool fills up to <span className="num">{usd(q.maxFillUsd, { decimals: 0 })}</span> within the 10% price-impact
          rule (per-claim cap {usd(tierCap, { decimals: 0 })}
          {ex ? `; vault headroom ${usd(usdcToNumber(ex.capacity.available), { decimals: 0 })}, bound by ${ex.capacity.binding}` : " at launch"}).
          {cover > cap ? <span className="font-semibold text-warn"> Lower the cover to buy.</span> : null}
        </p>
      </div>

      {live ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-semibold">Slippage limit</span>
          <Segmented
            size="sm"
            label="Slippage band"
            value={band}
            onChange={setBand}
            options={[
              { value: "0", label: "Exact" },
              { value: "50", label: "0.5%" },
              { value: "100", label: "1%" },
            ]}
          />
          <span className="text-xs text-muted">
            {band === "0"
              ? "Fails (nothing charged) if anyone trades this pool first."
              : "Pays up to this much more if the pool moves; extra YES stays in your wallet."}
          </span>
        </div>
      ) : null}

      <dl className="divide-y divide-line rounded-2xl border border-line px-4">
        <Row k={<>pm-AMM purchase: 2 × {usd(cover, { decimals: 0 })} YES at <span className="num">{(p.avgPrice * 100).toFixed(2)}¢</span></>} v={usd(p.curveUsd)} />
        <Row k="pm-AMM fee (2%: 1% PREDICT DAO, 1% creator)" v={usd(p.feeUsd)} />
        <Row
          k={
            <>
              Airbag loading (path multiplier m {(ex ? ex.ticket.pathMultE4 / 10_000 : rung.pathMultiplier).toFixed(2)}, margin λ{" "}
              {ex ? (hub?.state ? `${hub.state.tables.params.marginBps / 100}%` : "") : `${Math.round(POLICY.lambda * 100)}%`})
            </>
          }
          v={usd(p.loadingUsd)}
        />
        {p.eventUsd > 0 ? <Row k="Event add-on" v={usd(p.eventUsd)} /> : null}
        <Row k="Prover gas" v={usd(p.gasUsd)} />
        <Row k="Premium (most you can lose)" v={usd(p.totalUsd)} strong />
        <Row k={live ? `Max premium you sign (${Number(band) / 100}% band)` : `Max premium you sign (${MOCK_SLIPPAGE * 100}% slippage)`} v={usd(maxPremiumUsd)} />
        <Row k="Sell back right after buying (loading not refunded)" v={`≈ ${usd(q.sellBackUsd)}`} />
      </dl>

      <dl className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
        <Row k="Window opens" v={`${rung.live ? Number(rung.live.rung.terms.armDelayS) : POLICY.armDelaySeconds} s after purchase`} />
        <Row k="Window ends (T)" v={utc(rung.endsAt)} />
        <Row k="Time left" v={duration(q.secondsLeft)} />
        <Row k="Proofs accepted until" v={rung.live ? `T + ${Number(rung.live.rung.terms.proofGraceS) / 3600} h` : "T + 1 h"} />
        <Row k="Spot now" v={level(rung.asset, q.spot)} />
        <Row k="Distance" v={`${(q.distance * 100).toFixed(1)}%`} />
        {ex ? <Row k="D* (oracle-anchored digital)" v={`${(Number(ex.ticket.dstarBps) / 100).toFixed(2)}%`} /> : null}
        {ex ? <Row k="Print cited" v={`${shortAddr(ex.print.account)} · ${Math.max(0, now - Number(ex.print.publishTime))} s old`} /> : null}
      </dl>

      <details className="rounded-2xl border border-line px-4 py-3">
        <summary className="cursor-pointer font-semibold">What counts as a touch</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-2">
          <li>(a) One Full-verified Pyth print for {rung.asset}/USD {touchWord} the level, confidence ≤ 0.25% of price; or</li>
          <li>(b) two Full prints 1–10 s apart, each ≤ 2% confidence; or</li>
          <li>(c) a Chainlink Data Streams report, verified on-chain.</li>
          <li>Anyone can submit the proof. Payment always goes to the claim owner. There is no resolver key.</li>
          <li>
            It tracks the oracle, not a venue. Phoenix liquidates on its own mark price, so these are Pyth-touch odds, not
            liquidation odds.
          </li>
        </ul>
        <Link href="/how-it-works/" className="mt-2 inline-block font-semibold text-info underline-offset-2 hover:underline">
          How it works
        </Link>
      </details>

      <details className="rounded-2xl border border-line px-4 py-3" open={live}>
        <summary className="cursor-pointer font-semibold">{live ? "What your wallet signs" : "What your wallet would sign"}</summary>
        <ul className="mt-2 space-y-1 text-ink-2">
          <li>
            <code className="num">
              buy_claim(cover {ex ? ex.cover.toString() : cover}, amount_in {ex ? ex.amountIn.toString() : amountInUsd.toFixed(2)}, max_premium{" "}
              {ex ? ex.maxPremium.toString() : maxPremiumUsd.toFixed(2)})
            </code>{" "}
            on the Airbag claims program
            {live && hub?.ctx ? ` ${shortAddr(hub.ctx.ids.claims)}` : AIRBAG_PROGRAM_IDS.placeholder ? " (program id not deployed yet)" : ""}
            {ex ? " (USDC base units)." : "."}
          </li>
          <li>
            Inside it, a pm-AMM swap you sign: <span className="num">{usd(amountInUsd)}</span> USDC for at least{" "}
            <span className="num">{2 * cover}</span> YES, escrowed for this claim
            {ex && ex.extraYes > 0n ? ` (about ${(Number(ex.extraYes) / 1e6).toFixed(2)} extra YES stay with you)` : ""}. The loading goes to the reserve.
          </li>
          <li>No instruction takes a price, odds or outcome argument. The program prices from the executed swap.</li>
          {extras?.open ? <li>Before it, a Phoenix market order through Flight, signed by you, in the same transaction.</li> : null}
          {extras?.attached ? <li>The program reads your Phoenix position through Hawkeye and refuses if the level is not between your liquidation line and the mark.</li> : null}
        </ul>
      </details>

      {extras?.footer?.({ cover, quote: q })}

      {err ? <InfoNote tone="bad">{err}</InfoNote> : null}
      {bought ? (
        <InfoNote tone="accent">
          <strong>Simulated.</strong> Nothing was signed or sent. Claim <span className="num">{bought.id}</span> appears under
          “Your claims (simulated)”.
        </InfoNote>
      ) : null}
      {result ? (
        <InfoNote tone="accent">
          <strong>Bought.</strong> Claim <span className="num">{shortAddr(result.claim, 6)}</span> charged{" "}
          <span className="num">{usd(usdcToNumber(result.account.premium))}</span> (quoted {usd(p.totalUsd)}, limit {usd(maxPremiumUsd)}).{" "}
          <a className="font-semibold text-info underline-offset-2 hover:underline" href={explorerUrl(data.env, "tx", result.sent.signature)} target="_blank" rel="noreferrer">
            View transaction
          </a>
        </InfoNote>
      ) : null}

      <div className="sticky bottom-0 -mx-5 flex flex-wrap items-center gap-3 border-t border-line bg-surface px-5 py-3">
        {!w.account ? (
          <Button variant="primary" size="lg" onClick={w.openDialog}>
            Connect wallet
          </Button>
        ) : !attested ? (
          <Button variant="primary" size="lg" onClick={() => setAttestOpen(true)}>
            Sign attestation to continue
          </Button>
        ) : live ? (
          <Button variant="primary" size="lg" disabled={!canBuy || !signer || busy || result !== null} onClick={() => void buy()}>
            {busy ? STAGE_TEXT[stage!] : `${extras?.buyLabel ?? "Buy"} · ${usd(p.totalUsd)}`}
          </Button>
        ) : (
          <Button variant="primary" size="lg" disabled={!canBuy || bought !== null} onClick={simulate}>
            Simulate buy · {usd(p.totalUsd)}
          </Button>
        )}
        <span className="text-xs text-muted">{live && !signer && w.account ? "This wallet cannot sign transactions here." : footerNote}</span>
      </div>
      <AttestationDialog
        open={attestOpen}
        onClose={() => setAttestOpen(false)}
        onSigned={() => {
          setSignedNow(true);
          setAttestOpen(false);
        }}
      />
    </div>
  );
}
