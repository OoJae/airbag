/**
 * Shared plumbing of `airbag mainnet …` (docs/MAINNET.md): options, the cluster guard,
 * the send gate and the mainnet manifest file.
 *
 * Cluster guard. Every command reads the RPC's genesis hash first:
 * - mainnet genesis: allowed (read-only unless the send gate opens);
 * - devnet or testnet genesis: refused (exit 3), `airbag devnet` is the devnet path;
 * - any other genesis (a local validator): refused unless `--allow-local`, which only
 *   the mainnet-shaped rehearsal (`airbag mainnet rehearse`) passes.
 *
 * Send gate. Every command is a dry run by default: it builds, signs and sizes each
 * transaction (and with `--simulate` simulates it, read-only) and sends nothing. It
 * sends only when BOTH hold:
 * - `--yes-mainnet` is on the command line (and `--dry-run` is not), and
 * - on a mainnet genesis, the manifest's `approval` block says the owner approved:
 *   `ownerApproved: true`, `by` and `at` filled in, `scope` covering the command, and
 *   for `bootstrap` also `fundingConfirmed: true`.
 * The rehearsal's local validator needs only `--yes-mainnet`.
 *
 * Nothing here prints a secret: keys are reported by public key only, and a provider
 * RPC URL is never written to the manifest.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative } from 'node:path';
import { type ApprovalScope, type DeploymentManifest, USDC_MINT, parseDeploymentManifest, serializeDeploymentManifest } from '@airbag/sdk';
import { type CliArgs, GENESIS_HASH, RealFundsRefused, RpcChain } from '@airbag/archivist-prover/kit';

import { REPO, repo } from '../util/paths.js';

export const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
export const MAINNET_KEYS = repo('keys', 'mainnet');
export const MAINNET_MANIFEST = repo('app', 'public', 'deployments', 'mainnet.json');
export const MAINNET_DIR = repo('scripts', 'mainnet');
/** The send flag. Without it every command is a dry run. */
export const YES_MAINNET = '--yes-mainnet';

export interface MainnetOptions {
  rpcUrl: string;
  keysDir: string;
  manifestPath: string;
  /** Directory (repo-relative) holding the three ELFs that were (or will be) deployed. */
  buildsDir: string;
  allowLocal: boolean;
  /** `--yes-mainnet` without `--dry-run`: the command may send (still subject to the owner approval). */
  send: boolean;
  simulate: boolean;
  json: boolean;
  /** SetComputeUnitPrice for every transaction sent (µlamports per CU). */
  priorityFee: bigint;
  /** Where admin steps for a Squads admin are written (`squads/*.json`). */
  outDir: string;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export function mainnetOptions(args: CliArgs): MainnetOptions {
  const f = args.flags;
  const json = f.json === true;
  const builds = (f.builds as string | undefined) ?? process.env.AIRBAG_MAINNET_BUILDS ?? 'target/deploy';
  return {
    rpcUrl: (f.rpc as string | undefined) ?? process.env.AIRBAG_MAINNET_RPC_URL ?? MAINNET_RPC,
    keysDir: (f['keys-dir'] as string | undefined) ?? process.env.AIRBAG_MAINNET_KEYS ?? MAINNET_KEYS,
    manifestPath: (f.manifest as string | undefined) ?? MAINNET_MANIFEST,
    buildsDir: isAbsolute(builds) ? relative(REPO, builds) : builds,
    allowLocal: f['allow-local'] === true,
    send: f['yes-mainnet'] === true && f['dry-run'] !== true,
    simulate: f.simulate === true,
    json,
    priorityFee: BigInt(String(f['priority-fee'] ?? process.env.AIRBAG_PRIORITY_FEE_MICROLAMPORTS ?? '0')),
    outDir: (f.out as string | undefined) ?? MAINNET_DIR,
    log: (msg, extra) => (json ? process.stderr : process.stdout).write(`[mainnet] ${msg}${extra ? ' ' + JSON.stringify(extra, big) : ''}\n`),
  };
}

/** Refuses anything but mainnet (or, with `allowLocal`, a local validator). */
export async function mainnetChain(o: Pick<MainnetOptions, 'rpcUrl' | 'allowLocal'>): Promise<{ chain: RpcChain; genesis: string; local: boolean }> {
  const chain = new RpcChain(o.rpcUrl, 'confirmed');
  const genesis = await chain.genesisHash();
  if (genesis === GENESIS_HASH.mainnet) return { chain, genesis, local: false };
  if (genesis === GENESIS_HASH.devnet || genesis === GENESIS_HASH.testnet) {
    throw new RealFundsRefused(`${rpcLabel(o.rpcUrl)} is ${genesis === GENESIS_HASH.devnet ? 'devnet' : 'testnet'} (genesis ${genesis}): \`airbag mainnet\` targets mainnet only (devnet: \`airbag devnet\`)`);
  }
  if (!o.allowLocal) throw new RealFundsRefused(`${rpcLabel(o.rpcUrl)} is not mainnet (genesis ${genesis}); pass --allow-local only for the local rehearsal`);
  return { chain, genesis, local: true };
}

/** What may be written about an RPC in a shared file: the public endpoint or a loopback URL; anything else is "custom". */
export function rpcLabel(url: string): string {
  try {
    const u = new URL(url);
    if (url.replace(/\/$/, '') === MAINNET_RPC) return MAINNET_RPC;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password && !u.search) return `${u.protocol}//${u.host}`;
  } catch {
    /* not a URL */
  }
  return 'custom';
}

/** Why the send gate is closed (empty: open). */
export function approvalProblems(m: DeploymentManifest, scope: ApprovalScope): string[] {
  const a = m.approval;
  const out: string[] = [];
  if (!a) return [`the manifest has no "approval" block (docs/MAINNET.md "Owner gates")`];
  if (!a.ownerApproved) out.push('approval.ownerApproved is false');
  if (!a.by) out.push('approval.by is empty (who approved: a role or a public key)');
  if (!a.at) out.push('approval.at is empty (ISO time of the approval)');
  if (!a.scope.includes(scope)) out.push(`approval.scope does not include "${scope}" (has: ${a.scope.join(', ') || 'nothing'})`);
  if (scope === 'bootstrap' && !a.fundingConfirmed) out.push('approval.fundingConfirmed is false (docs/MAINNET.md "Budget")');
  return out;
}

/**
 * The send gate. Returns true when the command may send; false for a dry run. Throws
 * `RealFundsRefused` (exit 3) when `--yes-mainnet` was given on mainnet without the
 * owner's approval for `scope`.
 */
export function mayAct(o: Pick<MainnetOptions, 'send'>, m: DeploymentManifest, scope: ApprovalScope, local: boolean): boolean {
  if (!o.send) return false;
  if (local) return true;
  const p = approvalProblems(m, scope);
  if (p.length) throw new RealFundsRefused(`refusing to send on mainnet (${scope}): ${p.join('; ')}. Nothing was sent; drop ${YES_MAINNET} for a dry run`);
  return true;
}

/** The manifest before anything is deployed: real program ids are compiled in, the collateral is USDC. */
export function emptyMainnetManifest(): DeploymentManifest {
  return {
    schema: 1,
    cluster: 'mainnet',
    status: 'not-deployed',
    note: 'Airbag is not deployed on mainnet (owner decision pending; docs/MAINNET.md).',
    programs: null,
    usdcMint: USDC_MINT,
    printAccounts: {},
    features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
    flightBuilder: null,
    approval: { ownerApproved: false, scope: [], fundingConfirmed: false },
    canary: { status: 'not-run' },
  };
}

export function readMainnetManifest(path: string): DeploymentManifest {
  if (!existsSync(path)) return emptyMainnetManifest();
  const m = parseDeploymentManifest(JSON.parse(readFileSync(path, 'utf8')));
  if (m.cluster !== 'mainnet') throw new Error(`${path} is the ${m.cluster} manifest, not mainnet's`);
  if (m.usdcMint && m.usdcMint !== USDC_MINT) throw new Error(`${path}: usdcMint ${m.usdcMint} is not mainnet USDC ${USDC_MINT}`);
  return m;
}

/**
 * Applies `patch` to the manifest at `path` (addresses, slots, status; never secrets).
 * The owner's `approval` block is never changed here: only a hand edit changes it.
 */
export function updateMainnetManifest(path: string, patch: Partial<Omit<DeploymentManifest, 'approval'>>, rpcUrl?: string): DeploymentManifest {
  const cur = readMainnetManifest(path);
  const m: DeploymentManifest = { ...cur, ...patch, approval: cur.approval, updatedAt: new Date().toISOString() };
  if (rpcUrl) m.rpcUrl = rpcLabel(rpcUrl);
  const text = serializeDeploymentManifest(m);
  parseDeploymentManifest(JSON.parse(text)); // never write a document the readers would refuse
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return m;
}

export function print(o: Pick<MainnetOptions, 'json'>, v: unknown): void {
  process.stdout.write(JSON.stringify(v, big, o.json ? 0 : 1) + '\n');
}
