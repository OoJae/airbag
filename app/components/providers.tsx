"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ComplianceVersion } from "@/lib/attestation";
import type { TxSigner } from "@/lib/chain/tx";
import type { WalletAccount, WalletAdapter } from "@/lib/data/adapters";
import { getDataSources, type DataSources } from "@/lib/data";
import type { HubStatus, LiveHub } from "@/lib/data/live/hub";
import { evaluateGeoForCluster, type GeoDecision } from "@/lib/geofence";
import { DemoWalletAdapter, LocalnetBurnerAdapter, watchStandardWallets } from "@/lib/wallets";

/* ---------- data sources ---------- */

const DataCtx = createContext<DataSources | null>(null);

export function useData(): DataSources {
  const d = useContext(DataCtx);
  if (!d) throw new Error("useData outside <Providers>");
  return d;
}

const NO_HUB: HubStatus = { phase: "ready", message: null, rungSource: null };

/** Live mode: the deployment hub and its status (re-renders when the hub reloads). Null in mock mode. */
export function useLive(): { hub: LiveHub | null; status: HubStatus; version: number } {
  const { live } = useData();
  const version = useSyncExternalStore(
    (cb) => (live ? live.onChange(cb) : () => {}),
    () => (live ? live.version : 0),
    () => 0,
  );
  return { hub: live ?? null, status: live ? live.status : NO_HUB, version };
}

/* ---------- compliance version (hashes of the documents the attestation names) ---------- */

const ComplianceCtx = createContext<ComplianceVersion>({ version: "unknown", termsSha256: "", riskSha256: "" });

export function useCompliance(): ComplianceVersion {
  return useContext(ComplianceCtx);
}

/* ---------- geofence (client convenience; enforcement belongs at the edge and API) ---------- */

export interface GeoState {
  status: "checking" | "ready";
  decision: GeoDecision | null;
  country: string | null;
  source: "mock" | "edge";
}

const GeoCtx = createContext<GeoState>({ status: "checking", decision: null, country: null, source: "mock" });

export function useGeo(): GeoState {
  return useContext(GeoCtx);
}

/* ---------- wallet ---------- */

interface WalletState {
  adapters: WalletAdapter[];
  adapter: WalletAdapter | null;
  account: WalletAccount | null;
  connecting: boolean;
  error: string | null;
  dialogOpen: boolean;
  openDialog(): void;
  closeDialog(): void;
  connect(a: WalletAdapter): Promise<void>;
  disconnect(): Promise<void>;
}

const WalletCtx = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const w = useContext(WalletCtx);
  if (!w) throw new Error("useWallet outside <Providers>");
  return w;
}

const DEMO = new DemoWalletAdapter();
const BURNER = new LocalnetBurnerAdapter();
const WALLET_KEY = "airbag.wallet.last";

/** The connected wallet as a transaction signer for lib/chain (null when it cannot sign transactions). */
export function useTxSigner(): TxSigner | null {
  const w = useWallet();
  const { env } = useData();
  return useMemo(() => {
    const a = w.adapter;
    const acct = w.account;
    if (!a || !acct || !a.signTransactions || a.simulated) return null;
    return {
      address: acct.address as TxSigner["address"],
      label: a.info.name,
      signTransactions: (txs) => a.signTransactions!(acct, txs, env.walletChain),
    };
  }, [w.adapter, w.account, env.walletChain]);
}

export function Providers({ compliance, children }: { compliance: ComplianceVersion; children: ReactNode }) {
  const data = useMemo(() => getDataSources(), []);

  const [geo, setGeo] = useState<GeoState>({ status: "checking", decision: null, country: null, source: "mock" });
  useEffect(() => {
    let alive = true;
    data.geo.locate().then((g) => {
      if (!alive) return;
      // devnet (no real money): advisory, never blocks; mainnet and the rest enforce (lib/geofence.ts `geoModeFor`)
      const decision = evaluateGeoForCluster(
        {
          country: g.country,
          region: g.region,
          anonymizer: g.anonymizer,
          // the mock locator's "demo region" is allowed only for mock data or a local validator
          demo: g.source === "mock" && (data.kind === "mock" || data.env.cluster === "localnet"),
        },
        data.kind === "live" ? data.env.cluster : null,
      );
      setGeo({ status: "ready", decision, country: g.country, source: g.source });
    });
    return () => {
      alive = false;
    };
  }, [data]);

  const [standard, setStandard] = useState<WalletAdapter[]>([]);
  useEffect(() => watchStandardWallets(setStandard), []);
  const adapters = useMemo(
    () => [
      ...standard,
      ...(data.kind === "mock" ? [DEMO] : []),
      ...(data.kind === "live" && data.env.cluster === "localnet" ? [BURNER] : []),
    ],
    [standard, data.kind, data.env.cluster],
  );

  const [adapter, setAdapter] = useState<WalletAdapter | null>(null);
  const [account, setAccount] = useState<WalletAccount | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const connect = useCallback(async (a: WalletAdapter) => {
    setConnecting(true);
    setError(null);
    try {
      const acct = await a.connect();
      setAdapter(a);
      setAccount(acct);
      setDialogOpen(false);
      try {
        localStorage.setItem(WALLET_KEY, a.info.id);
      } catch {
        /* ignore */
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Connection failed");
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(async () => {
    await adapter?.disconnect().catch(() => undefined);
    setAdapter(null);
    setAccount(null);
    try {
      localStorage.removeItem(WALLET_KEY);
    } catch {
      /* ignore */
    }
  }, [adapter]);

  // Reconnect the demo wallet silently; real wallets reconnect only on a user gesture.
  useEffect(() => {
    let last: string | null = null;
    try {
      last = localStorage.getItem(WALLET_KEY);
    } catch {
      last = null;
    }
    const silent = data.kind === "mock" ? DEMO : data.env.cluster === "localnet" ? BURNER : null;
    if (silent && last === silent.info.id) {
      silent.connect().then((acct) => {
        setAdapter(silent);
        setAccount(acct);
      });
    }
  }, [data.kind, data.env.cluster]);

  const wallet: WalletState = {
    adapters,
    adapter,
    account,
    connecting,
    error,
    dialogOpen,
    openDialog: () => setDialogOpen(true),
    closeDialog: () => setDialogOpen(false),
    connect,
    disconnect,
  };

  return (
    <DataCtx.Provider value={data}>
      <ComplianceCtx.Provider value={compliance}>
        <GeoCtx.Provider value={geo}>
          <WalletCtx.Provider value={wallet}>{children}</WalletCtx.Provider>
        </GeoCtx.Provider>
      </ComplianceCtx.Provider>
    </DataCtx.Provider>
  );
}
