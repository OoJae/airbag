/**
 * Indexer configuration: defaults < JSON file (AIRBAG_INDEXER_CONFIG) < environment < CLI flags.
 *
 * Nothing is required. The defaults target a local validator with the Airbag
 * program ids; point AIRBAG_RPC_URL at another endpoint (and keep
 * AIRBAG_INDEXER_RPS low on public RPC) to index elsewhere.
 */
import { existsSync, readFileSync } from 'node:fs';

import { type DeploymentManifest, PLACEHOLDER_IDS, PM_AMM_PROGRAM, USDC_MINT, type AirbagIds, parseDeploymentManifest } from '@airbag/sdk';
import type { Address } from '@solana/kit';

import { DEFAULT_FAUCET, type FaucetConfig } from './faucet.js';

export interface IndexerConfig {
  /** `AIRBAG_CLUSTER` (or the manifest's): `localnet`, `devnet` or `mainnet`. Gates the devnet-only routes. */
  cluster: 'localnet' | 'devnet' | 'mainnet';
  rpcUrl: string;
  commitment: 'confirmed' | 'finalized';
  /** Highest transaction version requested from getTransaction (Pyth posters already send v1; falls back to 0 if the node refuses). */
  maxSupportedTransactionVersion: number;
  dbPath: string;
  ids: AirbagIds;
  /** The deployment's collateral mint (devnet: the team's test mint). */
  usdcMint: string;
  /** Path of the deployment manifest (`AIRBAG_DEPLOYMENT`), when one is configured. */
  deploymentPath?: string;
  pmAmmProgram: string;
  /**
   * Poll the pm-AMM program itself (default true): catches direct pm-AMM trades on our markets that
   * do not touch our programs (outside arbitrage, leakage). `AIRBAG_INDEXER_FOLLOW_PM_AMM=0` drops it:
   * on devnet the pm-AMM carries other teams' traffic, which a public RPC at 1 request/s cannot keep up
   * with (2026-12-07); our buys, re-anchors and settlements are still indexed through our programs.
   */
  followPmAmm: boolean;
  /** Wallets counted as team (keepers, factory, admin, team test buyers): their pm-AMM volume is not "outside". */
  teamWallets: string[];
  /** Flight builder authorities that are ours: their proxied orders are indexed as Airbag fills, and the address is polled. */
  builderAuthorities: string[];
  /** Any further addresses to poll for transactions. */
  extraAddresses: string[];
  pollIntervalMs: number;
  accountsIntervalMs: number;
  /** Requests per second to the RPC (public mainnet RPC: keep ≤ 4). */
  rps: number;
  /** Signatures per getSignaturesForAddress page (≤ 1000). */
  pageLimit: number;
  /**
   * History backfill. `minSlot` is the lowest slot it goes back to: `AIRBAG_INDEXER_BACKFILL_MIN_SLOT`,
   * else the deployment manifest's `deploySlot` / `bootstrapSlot` when it has one, else null = the
   * chain slot at the first cycle minus `recentSlots` (≈ 1 day), fixed in the database then
   * (`backfill_min_slot`). The pm-AMM's whole devnet history is ≈ 150 MB a day; 0 back-fills all of it.
   */
  backfill: { enabled: boolean; maxPagesPerCycle: number; minSlot: number | null; recentSlots: number };
  /** Transactions fetched per cycle. */
  fetchBatch: number;
  /** getTransaction attempts before a signature is parked as gave_up (null results, errors). */
  maxAttempts: number;
  /** Prover posts fetched per cycle to link a proof to its signed print (separate-transaction posts). */
  enrichBatch: number;
  api: { host: string; port: number; corsOrigin: string };
  /** Devnet faucet (POST /v1/devnet/faucet): served only with cluster devnet and a keypair. */
  faucet: FaucetConfig;
}

export const DEFAULT_CONFIG: IndexerConfig = {
  cluster: 'localnet',
  rpcUrl: 'http://127.0.0.1:8899',
  commitment: 'confirmed',
  maxSupportedTransactionVersion: 1,
  dbPath: './data/indexer.sqlite',
  ids: PLACEHOLDER_IDS,
  usdcMint: USDC_MINT,
  pmAmmProgram: PM_AMM_PROGRAM,
  followPmAmm: true,
  teamWallets: [],
  builderAuthorities: [],
  extraAddresses: [],
  pollIntervalMs: 5_000,
  accountsIntervalMs: 15_000,
  rps: 4,
  pageLimit: 100,
  backfill: { enabled: true, maxPagesPerCycle: 2, minSlot: null, recentSlots: 216_000 },
  fetchBatch: 40,
  maxAttempts: 8,
  enrichBatch: 4,
  api: { host: '127.0.0.1', port: 8787, corsOrigin: '*' },
  faucet: DEFAULT_FAUCET,
};

const list = (s: string | undefined) =>
  (s ?? '')
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * `AIRBAG_PROGRAM_IDS`: `rungs=…,vault=…,claims=…`, inline JSON, or a path to a JSON
 * file — the keepers' form (keepers/README.md "Localnet": scripts/localnet writes
 * `AIRBAG_PROGRAM_IDS=<path to {"rungs","vault","claims"}>`), so one dotenv file
 * configures the keepers and the indexer.
 */
export function parseIds(s: string): AirbagIds {
  const t = s.trim();
  if (t.startsWith('{')) return JSON.parse(t) as AirbagIds;
  if (!t.includes('=') && existsSync(t)) return parseIds(readFileSync(t, 'utf8'));
  const out: Record<string, string> = {};
  for (const part of list(t)) {
    const [k, v] = part.split('=');
    if (!k || !v) throw new Error(`AIRBAG_PROGRAM_IDS: expected rungs=…,vault=…,claims=…, got "${part}"`);
    out[k] = v;
  }
  for (const k of ['rungs', 'vault', 'claims']) if (!out[k]) throw new Error(`AIRBAG_PROGRAM_IDS: missing ${k}`);
  return out as unknown as AirbagIds;
}

function merge<T>(base: T, over: Partial<T> | undefined): T {
  if (!over) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && v && typeof v === 'object' && !Array.isArray(v) ? merge(b, v as never) : v;
  }
  return out as T;
}

/** The deployment manifest at `path` (@airbag/sdk `parseDeploymentManifest`). */
export function readDeployment(path: string): DeploymentManifest {
  if (!existsSync(path)) throw new Error(`AIRBAG_DEPLOYMENT: no such file ${path}`);
  return parseDeploymentManifest(JSON.parse(readFileSync(path, 'utf8')));
}

const CLUSTERS = ['localnet', 'devnet', 'mainnet'] as const;

/** The manifest's deploy or bootstrap slot (optional fields `deploySlot`, `bootstrapSlot`): the backfill floor. */
export function manifestStartSlot(raw: unknown): number | undefined {
  const o = (raw ?? {}) as Record<string, unknown>;
  const v = [o.deploySlot, o.bootstrapSlot].map((x) => (typeof x === 'number' || (typeof x === 'string' && /^\d+$/.test(x)) ? Number(x) : NaN)).find((x) => Number.isSafeInteger(x) && x > 0);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<IndexerConfig> = {}): IndexerConfig {
  let c = DEFAULT_CONFIG;
  if (env.AIRBAG_INDEXER_CONFIG) c = merge(c, JSON.parse(readFileSync(env.AIRBAG_INDEXER_CONFIG, 'utf8')) as Partial<IndexerConfig>);
  const n = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
  // the deployment manifest supplies program ids and the collateral mint; an env value that contradicts it is refused
  const dep = env.AIRBAG_DEPLOYMENT ? readDeployment(env.AIRBAG_DEPLOYMENT) : undefined;
  const depSlot = env.AIRBAG_DEPLOYMENT ? manifestStartSlot(JSON.parse(readFileSync(env.AIRBAG_DEPLOYMENT, 'utf8'))) : undefined;
  const envCluster = env.AIRBAG_CLUSTER ? (env.AIRBAG_CLUSTER.toLowerCase() === 'mainnet-beta' ? 'mainnet' : env.AIRBAG_CLUSTER.toLowerCase()) : undefined;
  if (envCluster && !(CLUSTERS as readonly string[]).includes(envCluster)) throw new Error(`AIRBAG_CLUSTER=${env.AIRBAG_CLUSTER}: expected localnet, devnet or mainnet`);
  if (dep && envCluster && dep.cluster !== envCluster) throw new Error(`AIRBAG_DEPLOYMENT is the ${dep.cluster} manifest but AIRBAG_CLUSTER=${envCluster}`);
  const envIds = env.AIRBAG_PROGRAM_IDS ? parseIds(env.AIRBAG_PROGRAM_IDS) : undefined;
  if (dep?.programs && envIds && (envIds.rungs !== dep.programs.rungs || envIds.vault !== dep.programs.vault || envIds.claims !== dep.programs.claims)) {
    throw new Error('AIRBAG_PROGRAM_IDS contradicts the deployment manifest (AIRBAG_DEPLOYMENT): unset one of them');
  }
  if (dep?.usdcMint && env.AIRBAG_USDC_MINT && env.AIRBAG_USDC_MINT !== dep.usdcMint) {
    throw new Error(`AIRBAG_USDC_MINT ${env.AIRBAG_USDC_MINT} contradicts the deployment manifest's usdcMint ${dep.usdcMint}: unset one of them`);
  }
  const e: Partial<IndexerConfig> = {
    cluster: (envCluster ?? dep?.cluster) as IndexerConfig['cluster'] | undefined,
    deploymentPath: env.AIRBAG_DEPLOYMENT || undefined,
    rpcUrl: env.AIRBAG_RPC_URL || undefined,
    commitment: (env.AIRBAG_COMMITMENT as IndexerConfig['commitment']) || undefined,
    maxSupportedTransactionVersion: n(env.AIRBAG_INDEXER_MAX_TX_VERSION),
    dbPath: env.AIRBAG_INDEXER_DB || undefined,
    ids: envIds ?? dep?.programs ?? undefined,
    usdcMint: env.AIRBAG_USDC_MINT || dep?.usdcMint || undefined,
    followPmAmm: env.AIRBAG_INDEXER_FOLLOW_PM_AMM !== undefined ? !['0', 'false', 'no', 'off'].includes(env.AIRBAG_INDEXER_FOLLOW_PM_AMM.trim().toLowerCase()) : undefined,
    teamWallets: env.AIRBAG_TEAM_WALLETS !== undefined ? list(env.AIRBAG_TEAM_WALLETS) : undefined,
    builderAuthorities: env.AIRBAG_FLIGHT_BUILDERS !== undefined ? list(env.AIRBAG_FLIGHT_BUILDERS) : undefined,
    extraAddresses: env.AIRBAG_INDEXER_EXTRA_ADDRESSES !== undefined ? list(env.AIRBAG_INDEXER_EXTRA_ADDRESSES) : undefined,
    pollIntervalMs: n(env.AIRBAG_INDEXER_POLL_MS),
    accountsIntervalMs: n(env.AIRBAG_INDEXER_ACCOUNTS_MS),
    rps: n(env.AIRBAG_INDEXER_RPS),
    pageLimit: n(env.AIRBAG_INDEXER_PAGE_LIMIT),
    fetchBatch: n(env.AIRBAG_INDEXER_FETCH_BATCH),
    backfill:
      env.AIRBAG_INDEXER_BACKFILL !== undefined || env.AIRBAG_INDEXER_BACKFILL_MIN_SLOT || env.AIRBAG_INDEXER_BACKFILL_PAGES || env.AIRBAG_INDEXER_BACKFILL_RECENT_SLOTS || depSlot !== undefined
        ? {
            enabled: env.AIRBAG_INDEXER_BACKFILL !== undefined ? env.AIRBAG_INDEXER_BACKFILL !== '0' : c.backfill.enabled,
            // the floor: the env, else the manifest's deploy/bootstrap slot, else the config's (null = recent window)
            minSlot: n(env.AIRBAG_INDEXER_BACKFILL_MIN_SLOT) ?? depSlot ?? c.backfill.minSlot,
            maxPagesPerCycle: n(env.AIRBAG_INDEXER_BACKFILL_PAGES) ?? c.backfill.maxPagesPerCycle,
            recentSlots: n(env.AIRBAG_INDEXER_BACKFILL_RECENT_SLOTS) ?? c.backfill.recentSlots,
          }
        : undefined,
    faucet:
      env.AIRBAG_FAUCET_KEYPAIR || env.AIRBAG_FAUCET_AMOUNT || env.AIRBAG_FAUCET_TRUST_PROXY
        ? {
            ...c.faucet,
            keypair: env.AIRBAG_FAUCET_KEYPAIR || c.faucet.keypair,
            amountUsd: n(env.AIRBAG_FAUCET_AMOUNT) ?? c.faucet.amountUsd,
            trustProxy: env.AIRBAG_FAUCET_TRUST_PROXY ? env.AIRBAG_FAUCET_TRUST_PROXY === '1' || env.AIRBAG_FAUCET_TRUST_PROXY === 'true' : c.faucet.trustProxy,
          }
        : undefined,
    api:
      env.AIRBAG_INDEXER_HOST || env.AIRBAG_INDEXER_PORT || env.AIRBAG_INDEXER_CORS
        ? {
            host: env.AIRBAG_INDEXER_HOST || c.api.host,
            port: n(env.AIRBAG_INDEXER_PORT) ?? c.api.port,
            corsOrigin: env.AIRBAG_INDEXER_CORS || c.api.corsOrigin,
          }
        : undefined,
  };
  c = merge(c, e);
  c = merge(c, overrides);
  if (c.pageLimit < 1 || c.pageLimit > 1000) throw new Error('pageLimit must be 1–1000');
  if (!(c.rps > 0)) throw new Error('rps must be > 0');
  return c;
}

/** The addresses whose transactions are listed: the three programs, the pm-AMM (unless `followPmAmm` is off), our Flight builders, extras. */
export function pollAddresses(c: IndexerConfig): string[] {
  return [...new Set([c.ids.rungs, c.ids.vault, c.ids.claims, ...(c.followPmAmm === false ? [] : [c.pmAmmProgram]), ...c.builderAuthorities, ...c.extraAddresses] as string[])];
}

export type { Address };
