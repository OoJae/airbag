/**
 * Shared CLI plumbing: the cluster guard, the RPC chain, the deployment context,
 * lookup-table discovery, print accounts and a send helper with timings.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, type AddressesByLookupTableAddress, type KeyPairSigner, address, getAddressDecoder, getAddressEncoder } from '@solana/kit';
import { getAddressLookupTableDecoder } from '@solana-program/address-lookup-table';
import {
  type AirbagIds,
  type DeploymentManifest,
  PLACEHOLDER_IDS,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  USDC_MINT,
  type AirbagTransactionMessage,
  decodeEvents,
  decodePriceUpdateV2,
  parseDeploymentManifest,
  signAndEncode,
} from '@airbag/sdk';
import { ALT_PROGRAM, type CliArgs, RpcChain, assertMayAct, loadKeypair, parseCluster, parseIds } from '@airbag/archivist-prover/kit';

import { readDeployment } from '../localnet/up.js';
import { DEFAULT_STATE, DEVNET_MANIFEST } from '../util/paths.js';

export const GENESIS = { mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' } as const;

export interface CliEnv {
  rpcUrl: string;
  chain: RpcChain;
  ids: AirbagIds;
  usdcMint: Address;
  cluster: 'localnet' | 'devnet' | 'mainnet';
  stateDir: string;
  /** The localnet deployment file, when this is the scripts/localnet cluster. */
  deployment?: ReturnType<typeof readDeployment>;
  /** The cluster's deployment manifest (devnet: app/public/deployments/devnet.json, or AIRBAG_DEPLOYMENT). */
  manifest?: DeploymentManifest;
}

/**
 * Resolves the RPC (flag > env > the localnet deployment > 127.0.0.1:8899) and
 * applies the keepers' real-funds guard: acting on a mainnet genesis needs
 * AIRBAG_CLUSTER=mainnet AND --i-understand-real-funds (exit 3 otherwise).
 */
export async function cliEnv(args: CliArgs, o: { acts: boolean }): Promise<CliEnv> {
  const f = args.flags;
  const stateDir = (f.state as string | undefined) ?? process.env.AIRBAG_LOCALNET_STATE ?? DEFAULT_STATE;
  const dep = existsSync(join(stateDir, 'deployment.json')) ? readDeployment(stateDir) : undefined;
  const rpcUrl = (f.rpc as string | undefined) ?? process.env.AIRBAG_RPC_URL ?? dep?.rpcUrl ?? 'http://127.0.0.1:8899';
  const chain = new RpcChain(rpcUrl, 'confirmed');
  const genesis = await chain.genesisHash();
  const cluster = genesis === GENESIS.mainnet ? 'mainnet' : genesis === GENESIS.devnet || genesis === GENESIS.testnet ? 'devnet' : 'localnet';
  const declared = parseCluster(process.env.AIRBAG_CLUSTER) ?? cluster;
  if (cluster !== 'localnet' || declared !== 'localnet') {
    assertMayAct({ cluster, envCluster: process.env.AIRBAG_CLUSTER, realFundsFlag: f['i-understand-real-funds'] === true, dryRun: !o.acts || f['dry-run'] === true });
  }
  // the deployment manifest: AIRBAG_DEPLOYMENT, else devnet's when the RPC is devnet (program ids + the dUSDC mint)
  const manifestPath = (f.deployment as string | undefined) ?? process.env.AIRBAG_DEPLOYMENT ?? (cluster === 'devnet' ? DEVNET_MANIFEST : undefined);
  const manifest = manifestPath && existsSync(manifestPath) ? parseDeploymentManifest(readJson(manifestPath)) : undefined;
  if (manifest && manifest.cluster !== cluster) throw new Error(`${manifestPath} is the ${manifest.cluster} manifest but the RPC is ${cluster}`);
  const localDep = dep && dep.rpcUrl === rpcUrl && dep.genesisHash === genesis ? dep : undefined;
  const ids = process.env.AIRBAG_PROGRAM_IDS ? parseIds(process.env.AIRBAG_PROGRAM_IDS) : (manifest?.programs ?? localDep?.programIds ?? dep?.programIds ?? PLACEHOLDER_IDS);
  const usdcMint = address(process.env.AIRBAG_USDC_MINT ?? manifest?.usdcMint ?? localDep?.usdcMint ?? dep?.usdcMint ?? USDC_MINT);
  return { rpcUrl, chain, ids, usdcMint, cluster, stateDir, deployment: localDep, manifest };
}

export async function signerFrom(args: CliArgs, env: CliEnv, fallbackRole?: string): Promise<KeyPairSigner> {
  const path = (args.flags.keypair as string | undefined) ?? process.env.AIRBAG_KEYPAIR ?? (fallbackRole && env.deployment ? (env.deployment.keyFiles as Record<string, string>)[fallbackRole] : undefined);
  if (!path) throw new Error('no keypair: pass --keypair FILE (a Solana CLI keypair JSON)');
  return loadKeypair(path);
}

/** Every active lookup table owned by `authorities`, by address (Kit compression input). */
export async function tablesOf(chain: RpcChain, authorities: Address[]): Promise<AddressesByLookupTableAddress> {
  const enc = getAddressEncoder();
  const dec = getAddressLookupTableDecoder();
  const out: AddressesByLookupTableAddress = {};
  for (const a of new Set(authorities)) {
    const accs = await chain.getProgramAccounts(ALT_PROGRAM, [{ memcmp: { offset: 22, bytes: enc.encode(a) as Uint8Array } }]);
    for (const acc of accs) {
      try {
        const t = dec.decode(acc.data);
        if (t.deactivationSlot !== (1n << 64n) - 1n) continue;
        out[acc.address] = [...t.addresses];
      } catch {
        /* not a table */
      }
    }
  }
  return out;
}

/**
 * Waits until a lookup table's last extension is rooted: the leader resolves tables
 * against the root bank and silently drops v0 transactions whose table is not active
 * there, while preflight (confirmed bank) passes (docs/QA-p1.md; keepers kit/alts.ts).
 */
export async function waitTableRooted(chain: RpcChain, table: Address, timeoutMs = 45_000): Promise<{ waitedMs: number; lastExtendedSlot: bigint }> {
  const t0 = Date.now();
  const [acc] = await chain.getAccounts([table]);
  if (!acc.exists) throw new Error(`lookup table ${table} does not exist`);
  const lastExtendedSlot = getAddressLookupTableDecoder().decode(acc.data).lastExtendedSlot;
  while ((await chain.recentSlot()) <= lastExtendedSlot) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`lookup table ${table} not rooted after ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
  return { waitedMs: Date.now() - t0, lastExtendedSlot };
}

/** The table holding every address of `want`, if any. */
export function tableContaining(tables: AddressesByLookupTableAddress, want: Address[]): AddressesByLookupTableAddress | undefined {
  for (const [k, v] of Object.entries(tables)) {
    const s = new Set<string>(v);
    if (want.every((a) => s.has(a))) return { [k as Address]: v };
  }
  return undefined;
}

/** A Full PriceUpdateV2 account, checked like the program does (owner allowlist, Full). */
export async function readPrintAccount(chain: RpcChain, a: Address) {
  const [acc] = await chain.getAccounts([a]);
  if (!acc.exists) throw new Error(`price account ${a} does not exist`);
  if (acc.owner !== PYTH_RECEIVER_PRO && acc.owner !== PYTH_RECEIVER_CORE) throw new Error(`price account ${a} is owned by ${acc.owner}, not a Pyth receiver`);
  const u = decodePriceUpdateV2(acc.data);
  if (u.verificationLevel.kind !== 'Full') throw new Error(`price account ${a} is ${u.verificationLevel.kind}, not Full`);
  return { address: a, receiver: acc.owner as Address, update: u };
}

export interface Sent {
  label: string;
  signature: string;
  ok: boolean;
  size: number;
  cu?: number;
  slot?: bigint;
  ms: number;
  err?: string;
  logs?: string[];
  events: ReturnType<typeof decodeEvents>;
}

export async function sendMsg(env: CliEnv, msg: AirbagTransactionMessage, label: string, lastValidBlockHeight?: bigint): Promise<Sent> {
  const wire = await signAndEncode(msg);
  const t0 = Date.now();
  const r = await env.chain.send(wire, { lastValidBlockHeight });
  const out: Sent = { label, signature: r.signature, ok: r.ok, size: wire.size, cu: r.cu, slot: r.slot, ms: Date.now() - t0, err: r.err, logs: r.logs, events: r.logs ? decodeEvents(r.logs, env.ids) : [] };
  return out;
}

export function fmtUsd(base: bigint): string {
  return `$${(Number(base) / 1e6).toFixed(2)}`;
}

export function readJson<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

export const addrDecoder = getAddressDecoder();
