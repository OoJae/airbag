"use client";

import { useEffect, useState } from "react";
import { address } from "@solana/kit";
import type { AttachedAccounts } from "@airbag/sdk";
import { TicketBody } from "@/components/board/ClaimTicket";
import { useNow, usePrice, useQuoter } from "@/components/hooks";
import { useData, useLive, useTxSigner, useWallet } from "@/components/providers";
import { Badge, Button, InfoNote, Segmented, Sheet, cx } from "@/components/ui";
import { attachedAccounts, permissionAccountExists, setDepositPermission } from "@/lib/chain/trade";
import { describeTxError } from "@/lib/chain/tx";
import { PHOENIX } from "@/lib/constants";
import type { LevelQuote, PayoutMode, Rung } from "@/lib/data";
import { level, pct, price as fmtPrice, usd } from "@/lib/format";
import { liqAfterDeposit } from "@/lib/pricing";
import { saleStateText } from "@/lib/quote";
import { coverCap, fitsAttached, suggestRung, type PositionView } from "./positionMath";

const BUFFERS = ["1", "2", "3"] as const;
const PERM_KEY = "airbag.sim.depositPermission.v1";

function readPerm(owner: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(PERM_KEY) ?? "[]") as string[]).includes(owner);
  } catch {
    return false;
  }
}
function writePerm(owner: string, on: boolean) {
  try {
    const all = new Set(JSON.parse(localStorage.getItem(PERM_KEY) ?? "[]") as string[]);
    if (on) all.add(owner);
    else all.delete(owner);
    localStorage.setItem(PERM_KEY, JSON.stringify([...all]));
  } catch {
    /* ignore */
  }
}

export function AddAirbag({
  view,
  rungs,
  onClose,
  onBought,
}: {
  view: PositionView | null;
  rungs: Rung[];
  onClose: () => void;
  onBought: () => void;
}) {
  return (
    <Sheet
      open={view !== null}
      onClose={onClose}
      wide
      title={view ? `Add Airbag to your ${view.p.market} ${view.p.side}` : ""}
    >
      {view ? <Flow key={view.p.id} view={view} rungs={rungs} onBought={onBought} /> : null}
    </Sheet>
  );
}

/** Live: the user's DEPOSIT_PERMISSION to Airbag's catcher, read from Phoenix and set with one signature. */
function useLivePermission(owner: string) {
  const data = useData();
  const { hub } = useLive();
  const signer = useTxSigner();
  const [state, setState] = useState<{ exists: boolean | null; busy: boolean; error: string | null; last: "granted" | "revoked" | null }>({
    exists: null,
    busy: false,
    error: null,
    last: null,
  });
  const env = hub?.trade() ?? null;
  const mainnet = data.env.cluster === "mainnet";
  useEffect(() => {
    if (!env || !owner || !mainnet) return;
    let alive = true;
    permissionAccountExists(env, address(owner)).then(
      (r) => alive && setState((s) => ({ ...s, exists: r.exists })),
      (e: unknown) => alive && setState((s) => ({ ...s, error: e instanceof Error ? e.message : String(e) })),
    );
    return () => {
      alive = false;
    };
  }, [env, owner, mainnet]);
  async function set(grant: boolean, expiresAt?: bigint) {
    if (!env || !signer) return;
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      await setDepositPermission(env, signer, grant, { expiresAt });
      setState({ exists: true, busy: false, error: null, last: grant ? "granted" : "revoked" });
    } catch (e) {
      setState((s) => ({ ...s, busy: false, error: describeTxError(e).message }));
    }
  }
  return { ...state, set, available: mainnet && Boolean(env && signer), mainnet };
}

function Flow({ view, rungs, onBought }: { view: PositionView; rungs: Rung[]; onBought: () => void }) {
  const w = useWallet();
  const data = useData();
  const { hub } = useLive();
  const live = data.kind === "live";
  const quoter = useQuoter();
  const tick = usePrice(view.p.market);
  const now = useNow(1000);
  const [buffer, setBuffer] = useState<(typeof BUFFERS)[number]>("2");
  const candidates = rungs
    .filter((r) => r.asset === view.p.market && fitsAttached(view, r))
    .sort((a, b) => b.barrier - a.barrier);
  const suggested = suggestRung(view, candidates, Number(buffer));
  const [picked, setPicked] = useState<string | null>(null);
  const rung = candidates.find((r) => r.id === picked) ?? suggested;
  const [mode, setMode] = useState<PayoutMode>("wallet");
  const owner = w.account?.address ?? "";
  const [permSet, setPermSet] = useState<Record<string, boolean>>({});
  const perm = owner ? (permSet[owner] ?? readPerm(owner)) : false;
  const setPerm = (on: boolean) => setPermSet((m) => ({ ...m, [owner]: on }));
  const lp = useLivePermission(live ? owner : "");
  const features = hub?.manifest?.features;
  const [attached, setAttached] = useState<AttachedAccounts | undefined>(undefined);
  useEffect(() => {
    if (!live || !hub || !features?.attachedCover || data.env.cluster !== "mainnet") return;
    let alive = true;
    hub.phoenix.exchangeKeys().then((ex) => alive && setAttached(attachedAccounts(ex, address(view.p.traderAccount))));
    return () => {
      alive = false;
    };
  }, [live, hub, features?.attachedCover, data.env.cluster, view.p.traderAccount]);
  const livePermGranted = lp.last === "granted" || (lp.last === null && lp.exists === true);
  const liveMode: 0 | 1 | 2 = mode === "phoenix" ? (features?.nativeCatch && livePermGranted ? 2 : 1) : 0;

  const subaccount =
    view.p.accountKind === "isolated" ? `isolated subaccount #${view.p.subaccountIndex}` : "cross account";

  return (
    <div className="space-y-6 text-sm">
      <section aria-labelledby="pick-level">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id="pick-level" className="font-semibold">
            1 · Pick the level
          </h3>
          <div className="flex items-center gap-2 text-xs text-muted">
            Buffer from your line
            <Segmented
              size="sm"
              label="Buffer from the liquidation line"
              value={buffer}
              onChange={(b) => {
                setBuffer(b);
                setPicked(null);
              }}
              options={BUFFERS.map((b) => ({ value: b, label: `${b}%` }))}
            />
          </div>
        </div>
        <p className="mt-1 text-ink-2">
          Your liquidation line is <span className="num font-semibold text-ink">{fmtPrice(view.p.market, view.p.liquidationPrice)}</span>.
          A level between the line and the price pays before the line is reached, if a print gets there.
        </p>
        <ul className="mt-3 space-y-2" role="radiogroup" aria-label="Weekend levels">
          {candidates.map((r) => {
            const q = now && tick ? quoter(r, tick, 10, now) : null;
            const on = rung?.id === r.id;
            const isSuggested = suggested?.id === r.id;
            const st = q ? saleStateText(q) : null;
            const gapToLiq = r.barrier / view.p.liquidationPrice - 1;
            return (
              <li key={r.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setPicked(r.id)}
                  className={cx(
                    "grid w-full grid-cols-[1fr_auto] items-center gap-2 rounded-xl border px-3 py-2.5 text-left",
                    on ? "border-accent bg-accent-soft" : "border-line hover:bg-surface-2",
                  )}
                >
                  <span>
                    <span className="num text-base font-semibold">{level(r.asset, r.barrier)}</span>{" "}
                    {isSuggested ? <Badge tone="accent">Suggested</Badge> : null}{" "}
                    {q && q.saleState !== "open" ? <Badge>{st?.short}</Badge> : null}
                    <span className="block text-xs text-muted">
                      {q ? `${(Math.abs(q.distance) * 100).toFixed(1)}% from price` : ""} ·{" "}
                      {(Math.abs(gapToLiq) * 100).toFixed(1)}% {view.p.side === "long" ? "above" : "below"} your line
                    </span>
                  </span>
                  <span className="text-right">
                    <span className="block text-xs text-muted">Pyth-touch odds</span>
                    <span className="num font-semibold">{q ? pct(q.historicalOdds) : "—"}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {candidates.every((r) => !r.seeded) ? (
          <InfoNote>Every level here is queued for a later capital tier. You can still preview the ticket.</InfoNote>
        ) : null}
      </section>

      <section aria-labelledby="payout-mode">
        <h3 id="payout-mode" className="font-semibold">
          2 · Where the payout goes
        </h3>
        <div className="mt-2 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Payout destination">
          <ModeOption
            on={mode === "wallet"}
            onClick={() => setMode("wallet")}
            title="To my wallet"
            body="USDC lands in your wallet. You decide what to do with it."
          />
          <ModeOption
            on={mode === "phoenix"}
            onClick={() => setMode("phoenix")}
            title="Straight into my Phoenix account"
            body={`Deposited into your own ${subaccount}, where this position lives.`}
          />
        </div>
        {mode === "phoenix" && live ? (
          <div className="mt-3 rounded-2xl border border-line p-4">
            <div className="flex items-center justify-between gap-3">
              <span className="font-semibold">One-time deposit permission</span>
              <Badge tone={livePermGranted ? "good" : "neutral"}>
                {!lp.mainnet ? "Mainnet only" : lp.exists === null ? "Checking…" : livePermGranted ? "Permission account set" : lp.last === "revoked" ? "Revoked" : "Not granted"}
              </Badge>
            </div>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-2">
              <li>You sign once to let Airbag’s program add funds to your own Phoenix account.</li>
              <li>It can only deposit. It cannot withdraw, trade, close positions or send funds anywhere else.</li>
              <li>You can revoke it at any time, and this grant expires when the window’s proof period ends.</li>
              <li>
                {features?.nativeCatch
                  ? "With it, the payout is deposited in the same transaction as the proof."
                  : "In-transaction deposit is not enabled in this deployment yet, so the payout lands in your wallet first and the app offers a one-tap deposit into this account (you sign it). The permission is what lets it happen without you once it is enabled."}
              </li>
              <li>A deposit can arrive too late to change a liquidation, or fail. If it fails, the USDC stays in your wallet.</li>
            </ul>
            <p className="mt-2 text-xs text-muted">
              Technical: Phoenix permission bit 1&lt;&lt;{Math.log2(PHOENIX.depositPermissionBit)} (DEPOSIT_PERMISSION) to Airbag’s catcher PDA
              <code className="num"> [&quot;catcher&quot;]</code> under the claims program; the permission account’s bit layout is not
              published, so the app shows whether the account exists and what this browser last set.
            </p>
            {lp.error ? <InfoNote tone="bad">{lp.error}</InfoNote> : null}
            <div className="mt-3 flex gap-2">
              {livePermGranted ? (
                <Button size="sm" variant="ghost" disabled={!lp.available || lp.busy} onClick={() => void lp.set(false)}>
                  {lp.busy ? "Signing…" : "Revoke"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={!lp.available || lp.busy}
                  onClick={() => void lp.set(true, rung?.live ? rung.live.rung.endTs + rung.live.rung.terms.proofGraceS : undefined)}
                >
                  {lp.busy ? "Signing…" : "Grant permission"}
                </Button>
              )}
              {!lp.mainnet ? <span className="text-xs text-muted">Phoenix runs on mainnet only; on {data.env.cluster} the payout goes to your wallet.</span> : null}
            </div>
          </div>
        ) : null}
        {mode === "phoenix" && !live ? (
          <div className="mt-3 rounded-2xl border border-line p-4">
            <div className="flex items-center justify-between gap-3">
              <span className="font-semibold">One-time deposit permission</span>
              <Badge tone={perm ? "good" : "neutral"}>{perm ? "Granted (simulated)" : "Not granted"}</Badge>
            </div>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-2">
              <li>You sign once to let Airbag’s program add funds to your own Phoenix account.</li>
              <li>It can only deposit. It cannot withdraw, trade, close positions or send funds anywhere else.</li>
              <li>You can revoke it at any time in Phoenix, and you can give it an expiry date.</li>
              <li>
                The deposit is a separate step right after the payout. It can arrive too late to change a liquidation, or
                fail. If it fails, the USDC stays in your wallet.
              </li>
            </ul>
            <p className="mt-2 text-xs text-muted">
              Technical: Phoenix permission bit 1&lt;&lt;{Math.log2(PHOENIX.depositPermissionBit)} (DEPOSIT_PERMISSION),
              granted to Airbag’s deposit PDA. Phoenix’s own Flame program uses the same permission on mainnet
              (spikes/phoenix/NOTES.md §5.3).
            </p>
            <div className="mt-3 flex gap-2">
              {perm ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    writePerm(owner, false);
                    setPerm(false);
                  }}
                >
                  Revoke (simulated)
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={!owner}
                  onClick={() => {
                    writePerm(owner, true);
                    setPerm(true);
                  }}
                >
                  Grant permission (simulated)
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </section>

      <section aria-labelledby="ticket">
        <h3 id="ticket" className="mb-2 font-semibold">
          3 · Size and cost
        </h3>
        {rung ? (
          <TicketBody
            key={rung.id}
            rung={rung}
            initialCover={25}
            onBought={() => onBought()}
            extras={{
              payoutMode: mode,
              attachedPositionId: view.p.id,
              coverCap: coverCap(view),
              mode: liveMode,
              attached,
              buyLabel: attached ? "Add Airbag" : "Buy cover",
              blocker: live
                ? null
                : mode === "phoenix" && !perm
                  ? "Grant the deposit permission first, or pay to your wallet."
                  : null,
              footer: ({ cover, quote }) => <MarginCompare view={view} cover={cover} quote={quote} mode={mode} />,
            }}
          />
        ) : (
          <InfoNote>No level fits between your liquidation line and the price.</InfoNote>
        )}
      </section>
    </div>
  );
}

function ModeOption({ on, onClick, title, body }: { on: boolean; onClick: () => void; title: string; body: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={cx("rounded-xl border px-3 py-2.5 text-left", on ? "border-accent bg-accent-soft" : "border-line hover:bg-surface-2")}
    >
      <span className="block font-semibold">{title}</span>
      <span className="block text-xs text-ink-2">{body}</span>
    </button>
  );
}

/** "Add Airbag" vs simply posting more margin (PLAN.md "Price"; terms §12: a calculation, not advice). */
function MarginCompare({
  view,
  cover,
  quote,
  mode,
}: {
  view: PositionView;
  cover: number;
  quote: LevelQuote;
  mode: PayoutMode;
}) {
  const p = view.p;
  const newLiq = liqAfterDeposit({
    side: p.side,
    sizeBase: p.sizeBase,
    liq: p.liquidationPrice,
    deposit: cover,
    maintenance: p.maintenance,
  });
  const premium = quote.premium.totalUsd;
  return (
    <div className="rounded-2xl border border-line">
      <div className="border-b border-line px-4 py-2.5 font-semibold">Compared with posting {usd(cover, { decimals: 0 })} more margin</div>
      <div className="grid grid-cols-[1fr_1fr_1fr] text-sm">
        <div className="border-b border-line px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted" />
        <div className="border-b border-l border-line px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted">Post margin now</div>
        <div className="border-b border-l border-line px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted">Airbag</div>

        <div className="border-b border-line px-4 py-2 text-ink-2">Cash today</div>
        <div className="num border-b border-l border-line px-3 py-2">{usd(cover, { decimals: 0 })} locked</div>
        <div className="num border-b border-l border-line px-3 py-2">{usd(premium)} spent</div>

        <div className="border-b border-line px-4 py-2 text-ink-2">Liquidation line</div>
        <div className="num border-b border-l border-line px-3 py-2">
          {fmtPrice(p.market, p.liquidationPrice)} → {fmtPrice(p.market, newLiq)} now
        </div>
        <div className="border-b border-l border-line px-3 py-2">
          <span className="num">→ {fmtPrice(p.market, newLiq)}</span>{" "}
          <span className="text-xs text-muted">
            {mode === "phoenix" ? "only after a touch and a successful deposit" : "only if you deposit the payout yourself"}
          </span>
        </div>

        <div className="border-b border-line px-4 py-2 text-ink-2">If no print touches</div>
        <div className="border-b border-l border-line px-3 py-2">You keep the {usd(cover, { decimals: 0 })}</div>
        <div className="border-b border-l border-line px-3 py-2">You lose {usd(premium)}</div>

        <div className="px-4 py-2 text-ink-2">If a print touches</div>
        <div className="border-l border-line px-3 py-2">Already in place</div>
        <div className="border-l border-line px-3 py-2">{usd(cover, { decimals: 0 })} arrives seconds after the proof</div>
      </div>
      <p className="border-t border-line px-4 py-2.5 text-xs text-muted">
        If you have the capital, posting margin costs nothing when you are right. Airbag costs the premium but keeps the{" "}
        {usd(cover, { decimals: 0 })} free unless a print touches. This is a calculation, not advice.
      </p>
    </div>
  );
}
