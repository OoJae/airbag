/**
 * Runtime configuration from NEXT_PUBLIC_* variables (inlined at build time, so each one is read
 * with a literal `process.env.NEXT_PUBLIC_…` expression). Everything is optional:
 *
 * | variable | default | meaning |
 * |---|---|---|
 * | NEXT_PUBLIC_DATA | `mock` | `mock` (demo data, nothing signed) or `live` (chain + APIs) |
 * | NEXT_PUBLIC_CLUSTER | `localnet` | `localnet`, `devnet` or `mainnet` |
 * | NEXT_PUBLIC_RPC_URL | per cluster | JSON-RPC endpoint |
 * | NEXT_PUBLIC_AIRBAG_MANIFEST_URL | `/deployments/<cluster>.json` | deployment manifest (program ids, print accounts, rungs, ALTs) |
 * | NEXT_PUBLIC_INDEXER_URL | none | indexer API (lib/chain/indexer.ts); without it the app reads the chain directly |
 * | NEXT_PUBLIC_PERP_API_URL | `https://perp-api.phoenix.trade` | Phoenix public API (mainnet) |
 * | NEXT_PUBLIC_GEO_URL | none | edge geolocation endpoint (geofence L1); mainnet fails closed without it; devnet is advisory (banner, never blocks: lib/geofence.ts `geoModeFor`); localnet uses the demo region |
 * | NEXT_PUBLIC_PRIVY_APP_ID | none | Privy embedded wallets (lib/wallets.ts) |
 * | NEXT_PUBLIC_KORA_URL | none | Kora fee payer (lib/chain/kora.ts) |
 * | NEXT_PUBLIC_PRICE_POLL_MS | 1000 localnet / 2000 otherwise | print-account polling interval |
 *
 * NEXT_PUBLIC_AIRBAG_DATA is accepted as an older alias of NEXT_PUBLIC_DATA. Never put a secret in a
 * NEXT_PUBLIC_* variable: it ships in the browser bundle (HERMES_API_KEY stays with the keepers).
 */

export type Cluster = "localnet" | "devnet" | "mainnet";
export type DataKind = "mock" | "live";

export interface ChainEnv {
  data: DataKind;
  cluster: Cluster;
  rpcUrl: string;
  manifestUrl: string;
  indexerUrl: string | null;
  perpApiUrl: string;
  geoUrl: string | null;
  privyAppId: string | null;
  koraUrl: string | null;
  pricePollMs: number;
  /** Wallet Standard chain id for signing requests. */
  walletChain: `solana:${string}`;
}

export const DEFAULT_RPC: Record<Cluster, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

/** Phoenix public API (spikes/phoenix/NOTES.md §4.2; @airbag/sdk PERP_API). */
export const DEFAULT_PERP_API = "https://perp-api.phoenix.trade";

export type RawEnv = Partial<Record<string, string | undefined>>;

const clean = (v: string | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};

/** Parses raw variables; throws on values that would silently mislead (unknown mode or cluster). */
export function parseChainEnv(raw: RawEnv): ChainEnv {
  const dataRaw = clean(raw.NEXT_PUBLIC_DATA) ?? clean(raw.NEXT_PUBLIC_AIRBAG_DATA) ?? "mock";
  if (dataRaw !== "mock" && dataRaw !== "live") {
    throw new Error(`NEXT_PUBLIC_DATA=${dataRaw} is not supported; use "mock" or "live".`);
  }
  const clusterRaw = (clean(raw.NEXT_PUBLIC_CLUSTER) ?? "localnet").toLowerCase();
  const cluster = (clusterRaw === "mainnet-beta" ? "mainnet" : clusterRaw) as Cluster;
  if (!(cluster in DEFAULT_RPC)) {
    throw new Error(`NEXT_PUBLIC_CLUSTER=${clusterRaw} is not supported; use localnet, devnet or mainnet.`);
  }
  const poll = Number(clean(raw.NEXT_PUBLIC_PRICE_POLL_MS) ?? (cluster === "localnet" ? 1000 : 2000));
  return {
    data: dataRaw,
    cluster,
    rpcUrl: clean(raw.NEXT_PUBLIC_RPC_URL) ?? DEFAULT_RPC[cluster],
    manifestUrl: clean(raw.NEXT_PUBLIC_AIRBAG_MANIFEST_URL) ?? `/deployments/${cluster}.json`,
    indexerUrl: clean(raw.NEXT_PUBLIC_INDEXER_URL)?.replace(/\/$/, "") ?? null,
    perpApiUrl: (clean(raw.NEXT_PUBLIC_PERP_API_URL) ?? DEFAULT_PERP_API).replace(/\/$/, ""),
    geoUrl: clean(raw.NEXT_PUBLIC_GEO_URL),
    privyAppId: clean(raw.NEXT_PUBLIC_PRIVY_APP_ID),
    koraUrl: clean(raw.NEXT_PUBLIC_KORA_URL),
    pricePollMs: Number.isFinite(poll) && poll >= 250 ? poll : 2000,
    walletChain: `solana:${cluster}`,
  };
}

/** The build's configuration. Each variable is referenced literally so Next can inline it. */
export function readChainEnv(): ChainEnv {
  return parseChainEnv({
    NEXT_PUBLIC_DATA: process.env.NEXT_PUBLIC_DATA,
    NEXT_PUBLIC_AIRBAG_DATA: process.env.NEXT_PUBLIC_AIRBAG_DATA,
    NEXT_PUBLIC_CLUSTER: process.env.NEXT_PUBLIC_CLUSTER,
    NEXT_PUBLIC_RPC_URL: process.env.NEXT_PUBLIC_RPC_URL,
    NEXT_PUBLIC_AIRBAG_MANIFEST_URL: process.env.NEXT_PUBLIC_AIRBAG_MANIFEST_URL,
    NEXT_PUBLIC_INDEXER_URL: process.env.NEXT_PUBLIC_INDEXER_URL,
    NEXT_PUBLIC_PERP_API_URL: process.env.NEXT_PUBLIC_PERP_API_URL,
    NEXT_PUBLIC_GEO_URL: process.env.NEXT_PUBLIC_GEO_URL,
    NEXT_PUBLIC_PRIVY_APP_ID: process.env.NEXT_PUBLIC_PRIVY_APP_ID,
    NEXT_PUBLIC_KORA_URL: process.env.NEXT_PUBLIC_KORA_URL,
    NEXT_PUBLIC_PRICE_POLL_MS: process.env.NEXT_PUBLIC_PRICE_POLL_MS,
  });
}

export const CLUSTER_LABEL: Record<Cluster, string> = {
  localnet: "Localnet",
  devnet: "Devnet",
  mainnet: "Mainnet",
};

/** Explorer link for a transaction or address on the configured cluster. */
export function explorerUrl(env: Pick<ChainEnv, "cluster" | "rpcUrl">, kind: "tx" | "address", id: string): string {
  const base = `https://explorer.solana.com/${kind}/${id}`;
  if (env.cluster === "mainnet") return base;
  if (env.cluster === "devnet") return `${base}?cluster=devnet`;
  return `${base}?cluster=custom&customUrl=${encodeURIComponent(env.rpcUrl)}`;
}
