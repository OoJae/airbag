/**
 * A deployment context: program ids, the collateral mint, the static PDAs and the
 * active tables version. Every builder takes one, so the same code targets the
 * Airbag program ids (LiteSVM, localnet, devnet, mainnet) or any other ids passed in.
 *
 * The collateral mint is part of the deployment, not a constant: mainnet and the
 * localnet use USDC at its mainnet address (`USDC_MINT`, the default), while devnet
 * runs on the team's own test mint (dUSDC), because the mainnet address is a plain
 * system account there. The programs read it from `Config.usdc_mint` /
 * `Vault.usdc_mint`, set once at `initialize_config` / `initialize_vault`. Read it from
 * `ctx.usdcMint` (or `ctx.keys.usdcMint`, the same value), never from `USDC_MINT`.
 */
import type { Address } from '@solana/kit';

import { ASSET, PLACEHOLDER_IDS, USDC_MINT, type AirbagIds } from '../constants.js';
import { type DeploymentKeys, deploymentKeys, tablesPda, volPda } from '../pda.js';

export interface AirbagContext {
  ids: AirbagIds;
  /** The deployment's collateral mint (= `Config.usdc_mint`; `keys.usdcMint` holds the same value). */
  usdcMint: Address;
  keys: DeploymentKeys;
  /** `Config.active_tables_version` (the tables account the gates read). */
  tablesVersion: number;
  tables: Address;
  /** VolState PDA per asset index. */
  vol: Record<number, Address>;
}

export interface AirbagContextOptions {
  ids?: AirbagIds;
  /** Collateral mint; default mainnet USDC (`USDC_MINT`). */
  usdcMint?: Address;
  tablesVersion?: number;
}

export async function airbagContext(opts: AirbagContextOptions = {}): Promise<AirbagContext> {
  const ids = opts.ids ?? PLACEHOLDER_IDS;
  const usdcMint = opts.usdcMint ?? USDC_MINT;
  const tablesVersion = opts.tablesVersion ?? 1;
  const vol: Record<number, Address> = {};
  for (const a of Object.values(ASSET)) vol[a] = await volPda(ids, a);
  return {
    ids,
    usdcMint,
    keys: await deploymentKeys(ids, usdcMint),
    tablesVersion,
    tables: await tablesPda(ids, tablesVersion),
    vol,
  };
}
