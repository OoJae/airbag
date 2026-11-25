/**
 * Devnet role keys: Solana-CLI keypair files under `keys/devnet/` (git-ignored by
 * the root `keys/` rule), created with mode 0600 and never printed. The deployer
 * (`keys/devnet/deployer.json`) is made by hand and must be the upgrade authority of
 * the three programs (docs/DEVNET.md); `airbag devnet keys` creates every other key
 * that is missing and never overwrites one.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, KeyPairSigner } from '@solana/kit';
import { loadKeypair, persistentKeypair } from '@airbag/archivist-prover/kit';

/** Role → what it signs (Config/Vault fields in parentheses). */
export const DEVNET_ROLES = {
  deployer: 'deploys the programs (upgrade authority), initialize_config, initialize_vault, pays devnet set-up',
  admin: 'Config.admin and Vault.admin: tables, samplers, team deposit, pauses; mint authority of the test collateral',
  guardian: 'Config.guardian and Vault.guardian: pause-only key',
  factory: 'Config.rung_factory: create_rung, owns the rung lookup tables (AIRBAG_FACTORY_KEYPAIR)',
  keeper: 'VaultParams.keeper: seed_rung, reanchor, claim_residuals (AIRBAG_KEEPER_KEYPAIR)',
  treasury: 'owner of VaultParams.treasury (the collateral ATA fee sweeps go to)',
  prover: 'the archivist-prover: posts prints, proves touches, settles (AIRBAG_KEYPAIR)',
  pusher: 'airbag devnet pusher: keeps the app print accounts fresh from Hermes',
  'usdc-mint': 'the test collateral mint account (dUSDC); its key only signs the mint creation',
  'print-BTC': 'PriceUpdateV2 account the pusher writes for BTC (the manifest printAccounts.BTC)',
  'print-SOL': 'PriceUpdateV2 account the pusher writes for SOL (the manifest printAccounts.SOL)',
} as const;

export type DevnetRole = keyof typeof DEVNET_ROLES;
export const ROLE_NAMES = Object.keys(DEVNET_ROLES) as DevnetRole[];
/** Roles `devnet keys` may create (everything but the hand-made deployer). */
export const CREATABLE: DevnetRole[] = ROLE_NAMES.filter((r) => r !== 'deployer');

export const keyFile = (dir: string, role: DevnetRole): string => join(dir, `${role}.json`);

export interface KeysReport {
  dir: string;
  created: DevnetRole[];
  existing: DevnetRole[];
  missing: DevnetRole[];
  addresses: Partial<Record<DevnetRole, Address>>;
}

/** Creates the missing role keys (never the deployer); reports public keys only. */
export async function ensureDevnetKeys(dir: string, o: { create: boolean }): Promise<KeysReport> {
  const r: KeysReport = { dir, created: [], existing: [], missing: [], addresses: {} };
  for (const role of ROLE_NAMES) {
    const f = keyFile(dir, role);
    if (existsSync(f)) {
      r.existing.push(role);
      r.addresses[role] = (await loadKeypair(f)).address;
    } else if (o.create && role !== 'deployer') {
      r.created.push(role);
      r.addresses[role] = (await persistentKeypair(dir, role)).address;
    } else r.missing.push(role);
  }
  return r;
}

export type DevnetSigners = Record<DevnetRole, KeyPairSigner>;

/** Loads every role key; throws naming the missing ones (run `airbag devnet keys`). */
export async function loadDevnetKeys(dir: string, need: readonly DevnetRole[] = ROLE_NAMES): Promise<DevnetSigners> {
  const missing = need.filter((r) => !existsSync(keyFile(dir, r)));
  if (missing.length) {
    const hint = missing.includes('deployer') ? `${keyFile(dir, 'deployer')} is made by hand (docs/DEVNET.md §2); ` : '';
    throw new Error(`missing devnet keys in ${dir}: ${missing.join(', ')}. ${hint}Run \`airbag devnet keys\` for the others.`);
  }
  const out = {} as DevnetSigners;
  for (const r of need) out[r] = await loadKeypair(keyFile(dir, r));
  return out;
}

/** Public keys only (what may be written to the manifest). */
export function roleAddresses(k: Partial<DevnetSigners>): Partial<Record<DevnetRole, Address>> {
  return Object.fromEntries(Object.entries(k).map(([r, s]) => [r, s!.address])) as Partial<Record<DevnetRole, Address>>;
}
