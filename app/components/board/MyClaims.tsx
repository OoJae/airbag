"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { address } from "@solana/kit";
import { traderPda } from "@airbag/sdk";
import { usePrices, useNow, useQuoter, useRungs } from "@/components/hooks";
import { useData, useLive, useTxSigner, useWallet } from "@/components/providers";
import { Badge, Button, Card, DirectionTag, InfoNote } from "@/components/ui";
import { explorerUrl } from "@/lib/chain/env";
import { depositToPhoenix, sellBack, sellBackQuote } from "@/lib/chain/trade";
import { describeTxError } from "@/lib/chain/tx";
import { usdToUsdc, usdcToNumber } from "@/lib/chain/units";
import type { ClaimRecord } from "@/lib/data";
import { duration, level, usd } from "@/lib/format";
import { rollTarget } from "@/lib/windows";
import type { Rung } from "@/lib/data";

/** The wallet's claims (simulated in mock mode, Claim accounts in live mode) with sell-back. */
export function MyClaims({ refreshKey, onRoll }: { refreshKey: number; onRoll?: (rung: Rung, cover: number) => void }) {
  const w = useWallet();
  const data = useData();
  const { hub } = useLive();
  const signer = useTxSigner();
  const rungs = useRungs();
  const prices = usePrices(["BTC", "SOL"]);
  const quoter = useQuoter();
  const now = useNow(5000);
  const [owned, setOwned] = useState<{ owner: string; list: ClaimRecord[] } | null>(null);
  const list = owned && owned.owner === w.account?.address ? owned.list : [];
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "bad" | "accent"; text: string; sig?: string } | null>(null);
  const live = data.kind === "live";

  const load = useCallback(() => {
    if (!w.account) return;
    const owner = w.account.address;
    // a failed read (an RPC 429) keeps the claims already shown for this wallet
    data.claims.listClaims(owner).then(
      (l) => setOwned({ owner, list: l }),
      () => undefined,
    );
  }, [data.claims, w.account]);
  useEffect(load, [load, refreshKey]);

  if (!w.account || list.length === 0) return null;

  async function liveSell(c: ClaimRecord) {
    const env = hub?.trade();
    const r = hub?.rung(c.rungId);
    if (!env || !r || !signer) return;
    setBusy(c.id);
    setMsg(null);
    try {
      const res = await sellBack(env, r, address(c.id), usdToUsdc(c.cover), signer);
      setMsg({ tone: "accent", text: `Sold back for ${usd(usdcToNumber(res.account.soldFor))}.`, sig: res.sent.signature });
      void data.market.refresh?.();
      load();
    } catch (e) {
      setMsg({ tone: "bad", text: describeTxError(e).message });
    } finally {
      setBusy(null);
    }
  }

  /** Catch v1: the owner deposits a wallet payout into their own Phoenix account (Ember wrap + deposit_funds). */
  async function catchV1(c: ClaimRecord) {
    const env = hub?.trade();
    if (!env || !signer) return;
    setBusy(c.id);
    setMsg(null);
    try {
      const trader = c.chain?.phoenixTrader ? address(c.chain.phoenixTrader) : await traderPda(signer.address, 0);
      const sent = await depositToPhoenix(env, signer, trader, usdToUsdc(c.cover), await hub!.phoenix.exchangeKeys());
      setMsg({ tone: "accent", text: `Deposited ${usd(c.cover, { decimals: 0 })} into your Phoenix account.`, sig: sent.signature });
    } catch (e) {
      setMsg({ tone: "bad", text: describeTxError(e).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-lg font-semibold">Your claims</h2>
        {live ? <Badge tone="good">On-chain · {data.env.cluster}</Badge> : <Badge tone="warn">Simulated</Badge>}
      </div>
      <ul className="divide-y divide-line">
        {list.map((c) => {
          const rung = rungs?.find((r) => r.id === c.rungId);
          const tick = prices[c.asset];
          let sellUsd: number | null = null;
          if (c.status === "open" && rung && tick && now) {
            if (live && hub?.engine && rung.live) {
              try {
                sellUsd = usdcToNumber(sellBackQuote(hub.engine, rung.live, usdToUsdc(c.cover), BigInt(Math.floor(hub.clock.now()))));
              } catch {
                sellUsd = null;
              }
            } else if (!live) sellUsd = quoter(rung, tick, c.cover, now)?.sellBackUsd ?? null;
          }
          const roll = onRoll && rungs && now ? rollTarget(c, rungs, now) : null;
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
              <DirectionTag direction={c.direction} compact />
              <span className="font-semibold">
                {c.asset} {level(c.asset, c.barrier)}
              </span>
              <span className="num text-ink-2">
                {usd(c.cover, { decimals: 0 })} cover · paid {usd(c.premiumUsd)}
              </span>
              <span className="text-xs text-muted">
                {c.payoutMode === "phoenix" ? "Pays into Phoenix" : "Pays to wallet"}
                {now && c.status === "open" ? ` · ends in ${duration(c.endsAt - now)}` : ""}
                {c.chain?.soldForUsd != null ? ` · sold for ${usd(c.chain.soldForUsd)}` : ""}
              </span>
              <span className="ml-auto flex items-center gap-2">
                <Badge tone={c.status === "open" ? "info" : c.status === "paid" ? "good" : "neutral"}>{c.status}</Badge>
                {c.status === "paid" && live ? (
                  <Link href={`/verify/live/?claim=${c.id}`} className="text-xs font-semibold text-info underline-offset-2 hover:underline">
                    Verify →
                  </Link>
                ) : null}
                {c.status === "paid" && live && c.payoutMode === "phoenix" && data.env.cluster === "mainnet" ? (
                  <Button size="sm" disabled={busy !== null || !signer} onClick={() => void catchV1(c)}>
                    Deposit into Phoenix
                  </Button>
                ) : null}
                {roll ? (
                  <Button
                    size="sm"
                    onClick={() => onRoll!(roll, c.cover)}
                    title={`Opens the ticket for ${roll.asset} ${level(roll.asset, roll.barrier)} in the next window with the same ${usd(c.cover, { decimals: 0 })} cover. Nothing is bought until you sign.`}
                  >
                    Roll into the next window: {level(roll.asset, roll.barrier)}
                  </Button>
                ) : null}
                {c.status === "open" && sellUsd !== null ? (
                  <Button
                    size="sm"
                    disabled={busy !== null || (live && !signer)}
                    onClick={async () => {
                      if (live) return liveSell(c);
                      await data.claims.simulateSellBack(c.id);
                      load();
                    }}
                    title="Market proceeds of the escrowed tokens, less fees. The loading is not refunded."
                  >
                    {busy === c.id ? "Selling…" : `Sell back ≈ ${usd(sellUsd)}`}
                  </Button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {msg ? (
        <div className="mt-3">
          <InfoNote tone={msg.tone}>
            {msg.text}{" "}
            {msg.sig ? (
              <a className="font-semibold text-info underline-offset-2 hover:underline" href={explorerUrl(data.env, "tx", msg.sig)} target="_blank" rel="noreferrer">
                View transaction
              </a>
            ) : null}
          </InfoNote>
        </div>
      ) : null}
      <p className="mt-2 text-xs text-muted">
        {live
          ? `Read from your Claim accounts on ${data.env.cluster}. Selling back uses the pm-AMM, so it pauses during a pm-AMM upgrade and after the final lock.`
          : "Stored in this browser only. Selling back uses the pm-AMM, so it pauses during a pm-AMM upgrade and after the final lock."}
      </p>
    </Card>
  );
}
