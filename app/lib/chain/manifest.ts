/**
 * The deployment manifest: what the app needs to know about one cluster's Airbag deployment that
 * cannot be derived from program ids alone. Served as static JSON (public/deployments/<cluster>.json
 * by default, or NEXT_PUBLIC_AIRBAG_MANIFEST_URL), written by whoever deploys (`airbag devnet …`
 * writes devnet's; the rung-factory keeper publishes rung lookup tables).
 *
 * The parser is @airbag/sdk `parseDeploymentManifest`, the one the keepers, the indexer and the
 * CLI use, so every reader agrees on program ids and on the collateral mint (`usdcMint`: mainnet
 * USDC on mainnet and localnet, the team's test mint on devnet).
 *
 * Everything optional falls back to reading the chain: rungs are discovered with
 * getProgramAccounts on airbag_rungs, and each rung's address lookup table with a filtered
 * getProgramAccounts on the ALT program (lib/chain/deployment.ts). A manifest that lists them saves
 * those scans (public RPCs often refuse getProgramAccounts).
 */
import { type DeploymentManifest as SdkManifest, ManifestError, parseDeploymentManifest } from "@airbag/sdk";
import type { Address } from "@solana/kit";
import type { Cluster } from "./env";

export { ManifestError };

export type DeploymentStatus = SdkManifest["status"];

export interface ManifestRung {
  address: Address;
  /** The rung's address lookup table (@airbag/sdk `rungAltAddresses`). */
  alt?: Address | null;
}

/**
 * The SDK manifest. Notable fields: `usdcMint` (collateral of the deployment's pm-AMM markets; null
 * while not deployed), `collateral` (symbol/decimals; `test` on devnet), `printAccounts`
 * (PriceUpdateV2 accounts, owned by an accepted Pyth receiver and Full, that the app shows as the
 * price and that buys cite: on mainnet the Pro-compatible push accounts updated every ~5 s,
 * spikes/oracles/NOTES.md §0.4, §1.2; on devnet the accounts `airbag devnet pusher` keeps fresh),
 * `features` (attachedCover needs the programs' `phoenix` feature and Phoenix on the cluster;
 * nativeCatch is refused by today's programs; openAndAirbag needs a registered Flight builder).
 */
export type DeploymentManifest = SdkManifest & { cluster: Cluster };

/** Validates an untrusted manifest document (fetched JSON is data, never code). */
export function parseManifest(doc: unknown, expectCluster?: Cluster): DeploymentManifest {
  const m = parseDeploymentManifest(doc);
  if (expectCluster && m.cluster !== expectCluster) {
    throw new ManifestError(`manifest is for ${m.cluster}, the app is configured for ${expectCluster}`);
  }
  return m;
}

/** Whether the manifest describes a deployment the app can read (programs and mint, status not `not-deployed`). */
export function isDeployed(m: DeploymentManifest): boolean {
  return m.status !== "not-deployed" && Boolean(m.programs) && Boolean(m.usdcMint);
}

export async function fetchManifest(url: string, cluster: Cluster, f: typeof fetch = globalThis.fetch): Promise<DeploymentManifest> {
  const res = await f(url, { cache: "no-store" });
  if (!res.ok) throw new ManifestError(`deployment manifest ${url}: HTTP ${res.status}`);
  return parseManifest(await res.json(), cluster);
}
