/**
 * Shared plumbing of `airbag devnet …`: options, the cluster guard and the manifest
 * file.
 *
 * Cluster guard. Every devnet command checks the RPC's genesis hash before it reads
 * a key or sends anything:
 * - devnet genesis: allowed;
 * - mainnet or testnet genesis: always refused (exit 3);
 * - any other genesis (a local validator): refused unless `--allow-local`, which the
 *   rehearsal (`airbag devnet rehearse`) passes to run the same commands against a
 *   devnet-shaped solana-test-validator.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type DeploymentManifest, PLACEHOLDER_IDS, parseDeploymentManifest, serializeDeploymentManifest } from '@airbag/sdk';
import { type CliArgs, GENESIS_HASH, RealFundsRefused, RpcChain } from '@airbag/archivist-prover/kit';

import { DEVNET_KEYS, DEVNET_MANIFEST } from '../util/paths.js';

export const DEVNET_RPC = 'https://api.devnet.solana.com';

export interface DevnetOptions {
  rpcUrl: string;
  keysDir: string;
  manifestPath: string;
  /** Allow a non-devnet, non-public genesis (the rehearsal's local validator). */
  allowLocal: boolean;
  dryRun: boolean;
  simulate: boolean;
  json: boolean;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export function devnetOptions(args: CliArgs): DevnetOptions {
  const f = args.flags;
  const json = f.json === true;
  return {
    rpcUrl: (f.rpc as string | undefined) ?? process.env.AIRBAG_DEVNET_RPC_URL ?? DEVNET_RPC,
    keysDir: (f['keys-dir'] as string | undefined) ?? process.env.AIRBAG_DEVNET_KEYS ?? DEVNET_KEYS,
    manifestPath: (f.manifest as string | undefined) ?? process.env.AIRBAG_DEPLOYMENT ?? DEVNET_MANIFEST,
    allowLocal: f['allow-local'] === true,
    dryRun: f['dry-run'] === true,
    simulate: f.simulate === true,
    json,
    log: (msg, extra) => (json ? process.stderr : process.stdout).write(`[devnet] ${msg}${extra ? ' ' + JSON.stringify(extra, big) : ''}\n`),
  };
}

/** Refuses anything but devnet (or, with `allowLocal`, a local validator). Returns the chain and its genesis. */
export async function devnetChain(o: Pick<DevnetOptions, 'rpcUrl' | 'allowLocal'>): Promise<{ chain: RpcChain; genesis: string; local: boolean }> {
  const chain = new RpcChain(o.rpcUrl, 'confirmed');
  const genesis = await chain.genesisHash();
  if (genesis === GENESIS_HASH.mainnet) throw new RealFundsRefused(`${o.rpcUrl} is MAINNET (genesis ${genesis}): \`airbag devnet\` never touches mainnet`);
  if (genesis === GENESIS_HASH.testnet) throw new RealFundsRefused(`${o.rpcUrl} is testnet (genesis ${genesis}); \`airbag devnet\` targets devnet only`);
  if (genesis === GENESIS_HASH.devnet) return { chain, genesis, local: false };
  if (!o.allowLocal) throw new RealFundsRefused(`${o.rpcUrl} is not devnet (genesis ${genesis}); pass --allow-local only for a local rehearsal`);
  return { chain, genesis, local: true };
}

/**
 * What may be written about an RPC in a shared file: the public devnet endpoint or a
 * loopback URL as is; any other endpoint only as "custom" (provider URLs often carry
 * an API key in the path or query).
 */
export function rpcLabel(url: string): string {
  try {
    const u = new URL(url);
    if (url.replace(/\/$/, '') === DEVNET_RPC) return DEVNET_RPC;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password && !u.search) return `${u.protocol}//${u.host}`;
  } catch {
    /* not a URL */
  }
  return 'custom';
}

/** The manifest written before anything is deployed (what `devnet keys`/`devnet pins` start from). */
export function emptyDevnetManifest(): DeploymentManifest {
  return {
    schema: 1,
    cluster: 'devnet',
    status: 'not-deployed',
    note: 'Airbag is not deployed on devnet yet: docs/DEVNET.md is the runbook. Phoenix is mainnet-only (spikes/phoenix/NOTES.md), so attached cover and Open + Airbag never run on devnet.',
    programs: null,
    usdcMint: null,
    printAccounts: {},
    features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
    flightBuilder: null,
  };
}

export function readManifestFile(path: string): DeploymentManifest {
  if (!existsSync(path)) return emptyDevnetManifest();
  const m = parseDeploymentManifest(JSON.parse(readFileSync(path, 'utf8')));
  if (m.cluster !== 'devnet') throw new Error(`${path} is the ${m.cluster} manifest, not devnet's`);
  return m;
}

/** Applies `patch` to the manifest at `path` (never secrets: addresses, slots, status). */
export function updateManifestFile(path: string, patch: Partial<DeploymentManifest>, rpcUrl?: string): DeploymentManifest {
  const m: DeploymentManifest = { ...readManifestFile(path), ...patch, updatedAt: new Date().toISOString() };
  if (rpcUrl) m.rpcUrl = rpcLabel(rpcUrl);
  // round-trip through the parser: never write a document the readers would refuse
  const text = serializeDeploymentManifest(m);
  parseDeploymentManifest(JSON.parse(text));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return m;
}

export const AIRBAG_IDS = PLACEHOLDER_IDS;

export function print(o: DevnetOptions, v: unknown): void {
  process.stdout.write(JSON.stringify(v, big, o.json ? 0 : 1) + '\n');
}
