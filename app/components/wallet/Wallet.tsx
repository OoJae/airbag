"use client";

import { useState } from "react";
import { address, lamports } from "@solana/kit";
import { useData, useGeo, useLive, useWallet } from "@/components/providers";
import { Badge, Button, InfoNote, Sheet, cx } from "@/components/ui";
import { shortAddr } from "@/lib/format";
import { kora, privy } from "@/lib/wallets";

export function ConnectDialog() {
  const w = useWallet();
  const { kind, env } = useData();
  const standard = w.adapters.filter((a) => a.info.kind === "wallet-standard" || a.info.kind === "embedded");
  const demo = w.adapters.find((a) => a.info.id === "demo");
  const burner = w.adapters.find((a) => a.info.id === "localnet-burner");
  return (
    <Sheet open={w.dialogOpen} onClose={w.closeDialog} title="Connect a wallet">
      <div className="space-y-4">
        <p className="text-sm text-ink-2">
          Connecting shares your public address. Nothing is signed or sent until you confirm a specific action.
        </p>
        <div>
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Solana wallets on this device</div>
          {standard.length === 0 ? (
            <InfoNote>
              No Wallet Standard wallet was found. Install one (Phantom, Solflare, Backpack and others register
              automatically){kind === "mock" ? ", or use the demo wallet below" : burner ? ", or use the localnet burner below" : ""}.
            </InfoNote>
          ) : (
            <ul className="space-y-2">
              {standard.map((a) => (
                <li key={a.info.id}>
                  <button
                    type="button"
                    disabled={w.connecting}
                    onClick={() => w.connect(a)}
                    className="flex w-full items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2.5 text-left hover:bg-surface-2 disabled:opacity-60"
                  >
                    {a.info.icon ? (
                      // eslint-disable-next-line @next/next/no-img-element -- data: URI supplied by the wallet
                      <img src={a.info.icon} alt="" width={28} height={28} className="rounded-md" />
                    ) : (
                      <span className="h-7 w-7 rounded-md bg-surface-3" aria-hidden />
                    )}
                    <span>
                      <span className="block font-semibold">{a.info.name}</span>
                      {kind === "live" && a.info.unavailableReason ? <span className="block text-xs text-warn">{a.info.unavailableReason}</span> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {burner ? (
          <div>
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Localnet</div>
            <button
              type="button"
              disabled={w.connecting}
              onClick={() => w.connect(burner)}
              className="flex w-full items-center justify-between gap-3 rounded-xl border border-dashed border-line-strong px-3 py-2.5 text-left hover:bg-surface-2"
            >
              <span>
                <span className="block font-semibold">Localnet burner</span>
                <span className="block text-xs text-muted">A throwaway key kept in this browser. Real signatures, local validator only.</span>
              </span>
              <Badge tone="warn">Localnet</Badge>
            </button>
          </div>
        ) : null}
        {demo ? (
        <div>
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Preview</div>
          {demo ? (
            <button
              type="button"
              disabled={w.connecting}
              onClick={() => w.connect(demo)}
              className="flex w-full items-center justify-between gap-3 rounded-xl border border-dashed border-line-strong px-3 py-2.5 text-left hover:bg-surface-2"
            >
              <span>
                <span className="block font-semibold">Demo wallet</span>
                <span className="block text-xs text-muted">No keys. Mock Phoenix positions. Signatures are simulated.</span>
              </span>
              <Badge tone="warn">Mock</Badge>
            </button>
          ) : null}
        </div>
        ) : null}
        <div className="rounded-xl border border-line px-3 py-2.5 text-sm">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Email or social login</span>
            <Badge>{privy.configured ? "Configured" : "Not configured"}</Badge>
          </div>
          <p className="mt-1 text-xs text-muted">
            Privy’s embedded wallet registers as a Wallet Standard wallet named “Privy” and then appears in the list above. It
            needs NEXT_PUBLIC_PRIVY_APP_ID and the Privy SDK mounted (not bundled in this build).
          </p>
        </div>
        <div className="rounded-xl border border-line px-3 py-2.5 text-sm">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Network fees</span>
            <Badge>{kora.configured ? "Sponsored (Kora)" : "Paid in SOL"}</Badge>
          </div>
          <p className="mt-1 text-xs text-muted">
            {kora.configured
              ? "A Kora fee payer co-signs each transaction first, then your wallet signs."
              : `Your wallet pays the ${env.cluster} network fee. A Kora fee payer can sponsor it (NEXT_PUBLIC_KORA_URL).`}
          </p>
        </div>
        {w.error ? <InfoNote tone="bad">{w.error}</InfoNote> : null}
      </div>
    </Sheet>
  );
}

export function WalletButton({ className }: { className?: string }) {
  const w = useWallet();
  const geo = useGeo();
  const [menu, setMenu] = useState(false);
  // Geofence policy §4: blocked visitors get no wallet connection.
  if (geo.decision && !geo.decision.allowed) return null;
  if (!w.account) {
    return (
      <Button variant="primary" size="sm" className={className} onClick={w.openDialog}>
        Connect
      </Button>
    );
  }
  return (
    <div className={cx("relative", className)}>
      <Button
        size="sm"
        onClick={() => setMenu((m) => !m)}
        aria-expanded={menu}
        aria-haspopup="menu"
        className="num whitespace-nowrap"
      >
        {w.adapter?.simulated ? <span className="h-2 w-2 rounded-full bg-warn" aria-hidden /> : <span className="h-2 w-2 rounded-full bg-good" aria-hidden />}
        {shortAddr(w.account.address)}
      </Button>
      {menu ? (
        <div role="menu" className="absolute right-0 z-50 mt-2 w-60 rounded-xl border border-line bg-surface p-2 shadow-card">
          <div className="px-2 py-1.5 text-xs text-muted">
            {w.adapter?.info.name}
            {w.adapter?.simulated ? " · simulated signatures" : ""}
          </div>
          <div className="num break-all px-2 pb-2 text-xs text-ink-2">{w.account.address}</div>
          {w.adapter?.info.id === "localnet-burner" ? <Airdrop to={w.account.address} /> : null}
          {!w.adapter?.simulated ? <DevnetFaucet to={w.account.address} /> : null}
          <button
            role="menuitem"
            type="button"
            className="w-full rounded-lg px-2 py-1.5 text-left text-sm font-semibold hover:bg-surface-2"
            onClick={() => {
              setMenu(false);
              void w.disconnect();
            }}
          >
            Disconnect
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Localnet burner only: request 2 SOL from the local validator's faucet. */
function Airdrop({ to }: { to: string }) {
  const { hub } = useLive();
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="px-2 pb-2">
      <button
        type="button"
        className="w-full rounded-lg px-2 py-1.5 text-left text-sm font-semibold hover:bg-surface-2"
        onClick={() => {
          if (!hub) return;
          setMsg("Requesting…");
          hub.rpc
            .requestAirdrop(address(to), lamports(2_000_000_000n))
            .send()
            .then(
              () => setMsg("Airdrop requested (2 SOL)."),
              (e: unknown) => setMsg(e instanceof Error ? e.message : String(e)),
            );
        }}
      >
        Airdrop 2 SOL (localnet)
      </button>
      {msg ? <p className="px-2 text-xs text-muted">{msg}</p> : null}
    </div>
  );
}

/**
 * Devnet only (NEXT_PUBLIC_CLUSTER=devnet, live data, NEXT_PUBLIC_INDEXER_URL set): ask the indexer's faucet for the
 * deployment's test collateral. On devnet Airbag runs on the team's test token (dUSDC), never on USDC.
 */
function DevnetFaucet({ to }: { to: string }) {
  const { kind, env } = useData();
  const { hub } = useLive();
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (kind !== "live" || env.cluster !== "devnet" || !hub?.indexer) return null;
  const symbol = hub.manifest?.collateral?.symbol ?? "dUSDC";
  return (
    <div className="px-2 pb-2">
      <button
        type="button"
        disabled={busy}
        className="w-full rounded-lg px-2 py-1.5 text-left text-sm font-semibold hover:bg-surface-2 disabled:opacity-60"
        onClick={() => {
          setBusy(true);
          setMsg("Requesting…");
          hub
            .indexer!.devnetFaucet(to)
            .then(
              (r) => setMsg(`Sent ${(Number(r.amount) / 1e6).toLocaleString("en-US")} ${symbol} (devnet test token, no value).`),
              (e: unknown) => setMsg(e instanceof Error ? e.message : String(e)),
            )
            .finally(() => setBusy(false));
        }}
      >
        Get test {symbol} (devnet)
      </button>
      {msg ? <p className={`px-2 text-xs text-muted ${msg.startsWith("Sent") ? "deployed rounded-md" : ""}`}>{msg}</p> : null}
    </div>
  );
}
