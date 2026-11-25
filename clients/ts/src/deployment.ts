/**
 * The deployment manifest: one JSON document per cluster that says where Airbag is
 * deployed and on what (program ids, collateral mint, the dependency pins written into
 * `Config`, the print accounts buyers cite, rungs and their lookup tables). It is the
 * same document for every reader:
 * - the app serves it as `public/deployments/<cluster>.json` (NEXT_PUBLIC_CLUSTER);
 * - the keepers read it from `AIRBAG_DEPLOYMENT` (keepers/README.md);
 * - the indexer reads it from `AIRBAG_DEPLOYMENT` (indexer/README.md);
 * - the CLI reads and writes it (`airbag devnet …`, docs/DEVNET.md).
 *
 * The document is data, never code: everything is validated here, addresses are
 * checked as base58 public keys and every pin as a loader-v3 ProgramData PDA. Fields a
 * reader does not know are ignored. This module has no Node dependency (the app
 * bundles it), so reading the file is the caller's job.
 */
import { type Address, isAddress } from '@solana/kit';

import { PLACEHOLDER_IDS, USDC_MINT, type AirbagIds } from './constants.js';
import { programDataOf } from './pda.js';
import { type AirbagContext, airbagContext } from './tx/context.js';

export type ManifestCluster = 'localnet' | 'devnet' | 'mainnet';
export type ManifestStatus = 'not-deployed' | 'placeholder-ids' | 'deployed';
export type ManifestAsset = 'BTC' | 'SOL' | 'ETH';

/** Index order of `ConfigParams.pins` (programs/airbag_rungs/src/state.rs PIN_*). */
export const PIN_NAMES = ['pythReceiverCore', 'pythReceiverPro', 'wormholeCore', 'wormholePro', 'chainlinkVerifier', 'hawkeye'] as const;
export type PinName = (typeof PIN_NAMES)[number];

export interface ManifestPin {
  name: PinName;
  program: Address;
  programData: Address;
  /** Last-deploy slot written in the ProgramData header (`airbag_guard::program_data::check_pinned`). */
  slot: bigint;
  /** Free text: where the slot was read, or why it is not checked on this cluster. */
  note?: string;
}

/** What `initialize_config` pins: `Config.params.pm_amm_slot`, `receivers` and the six `pins`. */
export interface ManifestPins {
  pmAmmSlot: bigint;
  /** sha256 of the pm-AMM ELF the slot was checked against (`airbag devnet pins`). */
  pmAmmElfSha256?: string;
  /** In `PIN_NAMES` order. */
  pins: ManifestPin[];
  /** When and against which RPC the slots were read. */
  checkedAt?: string;
  checkedRpc?: string;
}

export interface ManifestCollateral {
  symbol: string;
  decimals: number;
  /** A team-minted test token (devnet), not USDC. */
  test: boolean;
}

/** What an owner approval may cover (`airbag mainnet …`, docs/MAINNET.md). */
export const APPROVAL_SCOPES = ['bootstrap', 'canary', 'open-sales', 'wind-down'] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];

/**
 * The owner's go-ahead, edited by hand in the committed manifest (a reviewable diff).
 * `airbag mainnet` refuses to send anything unless `ownerApproved` is true, `by` and
 * `at` are filled in and `scope` covers the command (docs/MAINNET.md "Owner gates").
 */
export interface ManifestApproval {
  ownerApproved: boolean;
  /** Who approved: a role or a public key, never a secret. */
  by?: string;
  /** ISO-8601 time of the approval. */
  at?: string;
  scope: ApprovalScope[];
  /** The owner confirmed the SOL and USDC of docs/MAINNET.md "Budget" are funded. */
  fundingConfirmed: boolean;
  note?: string;
}

export type CanaryStatus = 'not-run' | 'running' | 'passed' | 'failed';

/** The team-only canary's outcome (`airbag mainnet canary report --write`). */
export interface ManifestCanary {
  status: CanaryStatus;
  at?: string;
  /** Repo path of the full report. */
  report?: string;
  summary?: string;
}

export interface DeploymentManifest {
  schema: 1;
  cluster: ManifestCluster;
  status: ManifestStatus;
  note?: string;
  programs: AirbagIds | null;
  /** The collateral mint (`Config.usdc_mint`); null while nothing is decided. */
  usdcMint: Address | null;
  collateral?: ManifestCollateral;
  pins?: ManifestPins;
  /** Full PriceUpdateV2 accounts the app shows and buys cite. */
  printAccounts: Partial<Record<ManifestAsset, Address>>;
  rungs?: { address: Address; alt: Address | null }[];
  features: { attachedCover: boolean; nativeCatch: boolean; openAndAirbag: boolean };
  flightBuilder?: { authority: Address; traderAccount: Address } | null;
  /** Public keys of the deployment's roles (admin, guardian, factory, keeper, …). Never secrets. */
  roles?: Record<string, Address>;
  /** Mainnet: the owner's approval the CLI requires before it sends (docs/MAINNET.md). */
  approval?: ManifestApproval;
  /** Mainnet: the team-only canary's outcome; public sales open only after `passed`. */
  canary?: ManifestCanary;
  /** The RPC the CLI used when it last wrote this file (informational). */
  rpcUrl?: string;
  updatedAt?: string;
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

const CLUSTERS: readonly string[] = ['localnet', 'devnet', 'mainnet'];
const STATUSES: readonly string[] = ['not-deployed', 'placeholder-ids', 'deployed'];
const ASSETS: readonly string[] = ['BTC', 'SOL', 'ETH'];

function addr(v: unknown, path: string): Address {
  if (typeof v !== 'string' || !isAddress(v)) throw new ManifestError(`manifest ${path}: not a base58 address`);
  return v;
}

function slotOf(v: unknown, path: string): bigint {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  if (typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v)) return BigInt(v);
  throw new ManifestError(`manifest ${path}: not a positive slot`);
}

function parsePins(p: unknown): ManifestPins {
  if (!p || typeof p !== 'object') throw new ManifestError('manifest pins: not an object');
  const o = p as Record<string, unknown>;
  if (!Array.isArray(o.pins) || o.pins.length !== PIN_NAMES.length) throw new ManifestError(`manifest pins.pins: expected ${PIN_NAMES.length} entries (${PIN_NAMES.join(', ')})`);
  const pins = (o.pins as Record<string, unknown>[]).map((x, i): ManifestPin => {
    if (!x || typeof x !== 'object') throw new ManifestError(`manifest pins.pins[${i}]: not an object`);
    if (x.name !== PIN_NAMES[i]) throw new ManifestError(`manifest pins.pins[${i}]: expected "${PIN_NAMES[i]}", got "${String(x.name)}"`);
    return {
      name: PIN_NAMES[i],
      program: addr(x.program, `pins.pins[${i}].program`),
      programData: addr(x.programData, `pins.pins[${i}].programData`),
      slot: slotOf(x.slot, `pins.pins[${i}].slot`),
      note: typeof x.note === 'string' ? x.note : undefined,
    };
  });
  const sha = o.pmAmmElfSha256;
  if (sha !== undefined && (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha))) throw new ManifestError('manifest pins.pmAmmElfSha256: not a sha256 hex');
  return {
    pmAmmSlot: slotOf(o.pmAmmSlot, 'pins.pmAmmSlot'),
    pmAmmElfSha256: sha as string | undefined,
    pins,
    checkedAt: typeof o.checkedAt === 'string' ? o.checkedAt : undefined,
    checkedRpc: typeof o.checkedRpc === 'string' ? o.checkedRpc : undefined,
  };
}

/**
 * Validates an untrusted manifest document. Throws `ManifestError` on anything
 * malformed, and when `expectCluster` is given and differs.
 */
export function parseDeploymentManifest(doc: unknown, expectCluster?: ManifestCluster): DeploymentManifest {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new ManifestError('manifest: not an object');
  const d = doc as Record<string, unknown>;
  if (d.schema !== 1) throw new ManifestError(`manifest: unsupported schema ${String(d.schema)}`);
  const cluster = d.cluster as ManifestCluster;
  if (!CLUSTERS.includes(cluster)) throw new ManifestError('manifest: bad cluster');
  if (expectCluster && cluster !== expectCluster) throw new ManifestError(`manifest is for ${cluster}, expected ${expectCluster}`);
  const status = d.status as ManifestStatus;
  if (!STATUSES.includes(status)) throw new ManifestError('manifest: bad status');
  const p = d.programs as Record<string, unknown> | null | undefined;
  const programs = p ? { rungs: addr(p.rungs, 'programs.rungs'), vault: addr(p.vault, 'programs.vault'), claims: addr(p.claims, 'programs.claims') } : null;
  if (status !== 'not-deployed' && !programs) throw new ManifestError('manifest: programs required unless not-deployed');
  const usdcMint = d.usdcMint === null || d.usdcMint === undefined ? null : addr(d.usdcMint, 'usdcMint');
  if (status !== 'not-deployed' && !usdcMint) throw new ManifestError('manifest: usdcMint required unless not-deployed');
  const printAccounts: Partial<Record<ManifestAsset, Address>> = {};
  for (const [k, v] of Object.entries((d.printAccounts as Record<string, unknown>) ?? {})) {
    if (!ASSETS.includes(k)) throw new ManifestError(`manifest printAccounts.${k}: unknown asset`);
    if (v !== null && v !== undefined) printAccounts[k as ManifestAsset] = addr(v, `printAccounts.${k}`);
  }
  const rungs = Array.isArray(d.rungs)
    ? (d.rungs as Record<string, unknown>[]).map((r, i) => ({ address: addr(r?.address, `rungs[${i}].address`), alt: r?.alt ? addr(r.alt, `rungs[${i}].alt`) : null }))
    : undefined;
  let collateral: ManifestCollateral | undefined;
  if (d.collateral !== undefined && d.collateral !== null) {
    const c = d.collateral as Record<string, unknown>;
    if (typeof c.symbol !== 'string' || !/^[A-Za-z0-9.$-]{1,12}$/.test(c.symbol)) throw new ManifestError('manifest collateral.symbol: 1-12 characters');
    if (!Number.isInteger(c.decimals) || (c.decimals as number) < 0 || (c.decimals as number) > 18) throw new ManifestError('manifest collateral.decimals: 0-18');
    collateral = { symbol: c.symbol, decimals: c.decimals as number, test: c.test === true };
  }
  let roles: Record<string, Address> | undefined;
  if (d.roles !== undefined && d.roles !== null) {
    if (typeof d.roles !== 'object' || Array.isArray(d.roles)) throw new ManifestError('manifest roles: not an object');
    roles = {};
    for (const [k, v] of Object.entries(d.roles as Record<string, unknown>)) {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(k)) throw new ManifestError(`manifest roles.${k}: bad role name`);
      roles[k] = addr(v, `roles.${k}`);
    }
  }
  const f = (d.features as Record<string, unknown>) ?? {};
  const fb = d.flightBuilder as Record<string, unknown> | null | undefined;
  const approval = d.approval === undefined || d.approval === null ? undefined : parseApproval(d.approval);
  const canary = d.canary === undefined || d.canary === null ? undefined : parseCanary(d.canary);
  return {
    schema: 1,
    cluster,
    status,
    note: typeof d.note === 'string' ? d.note : undefined,
    programs,
    usdcMint,
    collateral,
    pins: d.pins === undefined || d.pins === null ? undefined : parsePins(d.pins),
    printAccounts,
    rungs,
    features: { attachedCover: f.attachedCover === true, nativeCatch: f.nativeCatch === true, openAndAirbag: f.openAndAirbag === true },
    flightBuilder: fb ? { authority: addr(fb.authority, 'flightBuilder.authority'), traderAccount: addr(fb.traderAccount, 'flightBuilder.traderAccount') } : null,
    roles,
    ...(approval ? { approval } : {}),
    ...(canary ? { canary } : {}),
    rpcUrl: typeof d.rpcUrl === 'string' ? d.rpcUrl : undefined,
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : undefined,
  };
}

const optString = (v: unknown, path: string, max = 200): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new ManifestError(`manifest ${path}: a string of at most ${max} characters`);
  return v;
};

const isoTime = (v: unknown, path: string): string | undefined => {
  const s = optString(v, path, 40);
  if (s !== undefined && (!/^\d{4}-\d{2}-\d{2}T/.test(s) || Number.isNaN(Date.parse(s)))) throw new ManifestError(`manifest ${path}: not an ISO-8601 time`);
  return s;
};

function parseApproval(v: unknown): ManifestApproval {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ManifestError('manifest approval: not an object');
  const a = v as Record<string, unknown>;
  if (typeof a.ownerApproved !== 'boolean') throw new ManifestError('manifest approval.ownerApproved: true or false');
  const scope = a.scope ?? [];
  if (!Array.isArray(scope) || scope.some((s) => !(APPROVAL_SCOPES as readonly unknown[]).includes(s))) throw new ManifestError(`manifest approval.scope: a list of ${APPROVAL_SCOPES.join(', ')}`);
  return {
    ownerApproved: a.ownerApproved,
    by: optString(a.by, 'approval.by', 80),
    at: isoTime(a.at, 'approval.at'),
    scope: [...new Set(scope as ApprovalScope[])],
    fundingConfirmed: a.fundingConfirmed === true,
    note: optString(a.note, 'approval.note', 500),
  };
}

const CANARY_STATUSES: readonly string[] = ['not-run', 'running', 'passed', 'failed'];

function parseCanary(v: unknown): ManifestCanary {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ManifestError('manifest canary: not an object');
  const c = v as Record<string, unknown>;
  if (!CANARY_STATUSES.includes(c.status as string)) throw new ManifestError(`manifest canary.status: one of ${CANARY_STATUSES.join(', ')}`);
  return { status: c.status as CanaryStatus, at: isoTime(c.at, 'canary.at'), report: optString(c.report, 'canary.report'), summary: optString(c.summary, 'canary.summary', 500) };
}

/** Checks every pin's ProgramData is the loader PDA of its program (the program's `pin_well_formed`). */
export async function checkManifestPins(p: ManifestPins): Promise<void> {
  for (const pin of p.pins) {
    if ((await programDataOf(pin.program)) !== pin.programData) throw new ManifestError(`manifest pin ${pin.name}: ${pin.programData} is not the ProgramData of ${pin.program}`);
  }
}

/** JSON form (bigints as numbers: slots stay far below 2^53). */
export function serializeDeploymentManifest(m: DeploymentManifest): string {
  return JSON.stringify(m, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 2) + '\n';
}

/** Program ids and collateral mint a manifest implies (defaults: the Airbag ids and mainnet USDC). */
export function manifestDeployment(m: Pick<DeploymentManifest, 'programs' | 'usdcMint'> | undefined): { ids: AirbagIds; usdcMint: Address } {
  return { ids: m?.programs ?? PLACEHOLDER_IDS, usdcMint: m?.usdcMint ?? USDC_MINT };
}

/** The deployment context of a manifest (its program ids and collateral mint). */
export function contextFromManifest(m: Pick<DeploymentManifest, 'programs' | 'usdcMint'>, tablesVersion?: number): Promise<AirbagContext> {
  return airbagContext({ ...manifestDeployment(m), tablesVersion });
}
