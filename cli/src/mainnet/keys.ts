/**
 * Mainnet keys (docs/MAINNET.md "Keys and custody").
 *
 * Hot keys live in `keys/mainnet/` (git-ignored by the root `keys/` rule), are created
 * with mode 0600 and never printed:
 * - `deployer.json`: made BY HAND (`solana-keygen new`), fresh, used only to deploy the
 *   three programs, `initialize_config` / `initialize_vault` and the set-up transfers;
 *   the upgrade authority moves to the Squads upgrade vault right after.
 * - `factory.json`, `keeper.json`, `prover.json`: the keepers' hot keys, created by
 *   `airbag mainnet keys`.
 * - optional `admin.json` / `guardian.json`: only for a local-key admin or guardian
 *   (the rehearsal; not recommended on mainnet, where the admin is a Squads vault and
 *   the guardian a hardware wallet).
 *
 * Cold roles are ADDRESSES recorded in the manifest's `roles`: `admin` (Squads vault),
 * `upgrade-authority` (Squads vault with a time lock), `guardian`, `treasury` (owner of
 * the USDC account fee sweeps pay). No mainnet key may equal a devnet key.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, type KeyPairSigner, isAddress } from '@solana/kit';
import { loadKeypair, persistentKeypair } from '@airbag/archivist-prover/kit';

import { readMainnetManifest } from './env.js';
import { repo } from '../util/paths.js';

export const HOT_ROLES = {
  deployer: 'made by hand; deploys the programs, initialize_config, initialize_vault, set-up transfers; emptied after the upgrade authority moves to Squads',
  factory: 'Config.rung_factory: create_rung, the sampler, lookup tables (AIRBAG_FACTORY_KEYPAIR)',
  keeper: 'VaultParams.keeper: seed_rung, reanchor, claim_residuals (AIRBAG_KEEPER_KEYPAIR)',
  prover: 'the archivist-prover: posts prints, proves touches, checkpoints, settles, expires (AIRBAG_KEYPAIR)',
} as const;
export type HotRole = keyof typeof HOT_ROLES;
export const CREATABLE_HOT: HotRole[] = ['factory', 'keeper', 'prover'];

export const COLD_ROLES = {
  admin: 'Config.admin and Vault.admin: the Squads admin vault (tables, samplers, team deposit, unpause, withdrawals)',
  'upgrade-authority': 'upgrade authority of the three programs after deploy: the Squads upgrade vault (72 h time lock)',
  guardian: 'Config.guardian and Vault.guardian: pause-only; a hardware wallet',
  treasury: 'owner of VaultParams.treasury (the USDC account that receives 20 % of swept fees)',
} as const;
export type ColdRole = keyof typeof COLD_ROLES;

export const keyFile = (dir: string, role: string): string => join(dir, `${role}.json`);

/** Public keys of every devnet key file and of the devnet manifest's roles (the throwaways mainnet must never reuse). */
export async function devnetAddresses(): Promise<Set<string>> {
  const out = new Set<string>();
  const dir = repo('keys', 'devnet');
  if (existsSync(dir)) for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) out.add((await loadKeypair(join(dir, f))).address);
  try {
    const { parseDeploymentManifest } = await import('@airbag/sdk');
    const { readFileSync } = await import('node:fs');
    const m = parseDeploymentManifest(JSON.parse(readFileSync(repo('app/public/deployments/devnet.json'), 'utf8')));
    for (const a of Object.values(m.roles ?? {})) out.add(a);
  } catch {
    /* no devnet manifest */
  }
  return out;
}

export interface MainnetKeysReport {
  dir: string;
  created: HotRole[];
  existing: string[];
  missing: HotRole[];
  addresses: Record<string, Address>;
  /** Roles whose key or address is also a devnet key. */
  reusedDevnet: string[];
}

/** Creates the missing keeper keys (never the deployer); reports public keys only; flags any devnet reuse. */
export async function ensureMainnetKeys(dir: string, o: { create: boolean }): Promise<MainnetKeysReport> {
  const r: MainnetKeysReport = { dir, created: [], existing: [], missing: [], addresses: {}, reusedDevnet: [] };
  for (const role of Object.keys(HOT_ROLES) as HotRole[]) {
    const f = keyFile(dir, role);
    if (existsSync(f)) {
      r.existing.push(role);
      r.addresses[role] = (await loadKeypair(f)).address;
    } else if (o.create && CREATABLE_HOT.includes(role)) {
      r.created.push(role);
      r.addresses[role] = (await persistentKeypair(dir, role)).address;
    } else r.missing.push(role);
  }
  for (const role of ['admin', 'guardian'] as const) if (existsSync(keyFile(dir, role))) {
    r.existing.push(`${role} (local key)`);
    r.addresses[role] = (await loadKeypair(keyFile(dir, role))).address;
  }
  const dev = await devnetAddresses();
  r.reusedDevnet = Object.entries(r.addresses).filter(([, a]) => dev.has(a)).map(([k]) => k);
  return r;
}

/** Validates the cold-role addresses: base58, distinct where it matters, never a devnet key or a hot key. */
export function checkColdRoles(roles: Partial<Record<ColdRole, string>>, hot: Record<string, string>, devnet: Set<string>): string[] {
  const out: string[] = [];
  for (const [r, a] of Object.entries(roles)) {
    if (!a) continue;
    if (!isAddress(a)) out.push(`${r}: "${a}" is not a base58 address`);
    else if (devnet.has(a)) out.push(`${r}: ${a} is a devnet key (mainnet keys must be fresh)`);
    for (const [h, b] of Object.entries(hot)) if (a === b && !(r === h)) out.push(`${r}: ${a} is the hot ${h} key`);
  }
  if (roles.admin && roles.guardian && roles.admin === roles.guardian) out.push('admin and guardian must differ (the guardian only pauses; the admin lifts pauses)');
  if (roles.admin && roles['upgrade-authority'] && roles.admin === roles['upgrade-authority']) out.push('admin and upgrade-authority must be different Squads multisigs: the upgrade multisig carries a 72 h Squads time lock, the admin multisig must not (the programs time-lock admin changes themselves, and a Squads time lock applies to every vault of a multisig)');
  return out;
}

export interface MainnetSigners {
  deployer: KeyPairSigner;
  factory?: KeyPairSigner;
  keeper?: KeyPairSigner;
  prover?: KeyPairSigner;
  /** Local-key admin / guardian (rehearsal); absent when the role is an external address (Squads, hardware wallet). */
  admin?: KeyPairSigner;
  guardian?: KeyPairSigner;
}

export async function loadMainnetSigners(dir: string, need: (keyof MainnetSigners)[] = ['deployer']): Promise<MainnetSigners> {
  const missing = need.filter((r) => !existsSync(keyFile(dir, r)));
  if (missing.length) throw new Error(`missing mainnet keys in ${dir}: ${missing.join(', ')}. ${missing.includes('deployer') ? `${keyFile(dir, 'deployer')} is made by hand (docs/MAINNET.md "Keys and custody"); ` : ''}Run \`airbag mainnet keys\` for the keepers' keys.`);
  const out: Partial<MainnetSigners> = {};
  for (const r of ['deployer', 'factory', 'keeper', 'prover', 'admin', 'guardian'] as const) if (existsSync(keyFile(dir, r))) out[r] = await loadKeypair(keyFile(dir, r));
  const dev = await devnetAddresses();
  const reused = Object.entries(out).filter(([, s]) => dev.has(s!.address)).map(([k]) => k);
  if (reused.length) throw new Error(`mainnet key(s) ${reused.join(', ')} are devnet keys: create fresh mainnet keys (docs/MAINNET.md "Keys and custody")`);
  return out as MainnetSigners;
}

/** The role addresses a bootstrap writes into Config and Vault, from the manifest and the local keys. */
export function roleAddresses(manifestPath: string, s: MainnetSigners): { admin?: Address; guardian?: Address; treasury?: Address; upgradeAuthority?: Address; factory?: Address; keeper?: Address; prover?: Address; deployer: Address } {
  const roles = readMainnetManifest(manifestPath).roles ?? {};
  return {
    deployer: s.deployer.address,
    admin: s.admin?.address ?? roles.admin,
    guardian: s.guardian?.address ?? roles.guardian,
    treasury: roles.treasury,
    upgradeAuthority: roles['upgrade-authority'],
    factory: s.factory?.address ?? roles.factory,
    keeper: s.keeper?.address ?? roles.keeper,
    prover: s.prover?.address ?? roles.prover,
  };
}
