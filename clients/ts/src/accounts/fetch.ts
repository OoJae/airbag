/**
 * Fetchers that read, in one `getMultipleAccounts`, everything a quote, a proof or
 * a keeper step needs. Account decoding is the Codama clients' (generated from the
 * IDLs); the pm-AMM Market is kept as raw bytes for the WASM engine and decoded
 * with ./pmAmm.ts for display.
 */
import {
  type Address,
  type GetMultipleAccountsApi,
  type Rpc,
  fetchEncodedAccounts,
  type MaybeEncodedAccount,
} from '@solana/kit';
import { getMintDecoder, getTokenDecoder } from '@solana-program/token';

import * as claimsGen from '../generated/claims/index.js';
import * as rungsGen from '../generated/rungs/index.js';
import * as vaultGen from '../generated/vault/index.js';
import type { RungKeys } from '../pda.js';
import type { AirbagContext } from '../tx/context.js';
import type { SwapGuards } from '../wasm/engine.js';
import { decodeMarketState, type MarketState } from './pmAmm.js';

function data(a: MaybeEncodedAccount): Uint8Array {
  if (!a.exists) throw new Error(`account ${a.address} does not exist`);
  return a.data as Uint8Array;
}

export interface RungState {
  config: rungsGen.Config;
  tables: rungsGen.Tables;
  vol: rungsGen.VolState;
  rung: rungsGen.Rung;
  vault: vaultGen.Vault;
  inventory: vaultGen.RungInventory | null;
  escrow: claimsGen.RungEscrow | null;
  /** Raw pm-AMM Market bytes (engine input). */
  marketData: Uint8Array;
  market: MarketState;
  /** YES/NO supplies and the market vault balance: the pm-AMM swap guards. */
  guards: SwapGuards;
}

/** Reads the rung, its market and the global accounts a buy/quote needs (one RPC call). */
export async function loadRungState(rpc: Rpc<GetMultipleAccountsApi>, ctx: AirbagContext, rk: RungKeys): Promise<RungState> {
  const addrs: Address[] = [
    ctx.keys.config,
    ctx.tables,
    ctx.vol[rk.asset],
    rk.rung,
    ctx.keys.vault,
    rk.inventory,
    rk.escrow,
    rk.market,
    rk.yesMint,
    rk.noMint,
    rk.pmVault,
  ];
  const acc = await fetchEncodedAccounts(rpc, addrs);
  return decodeRungState(acc);
}

/** Decodes the accounts `loadRungState` reads (in that order); exported for tests and indexers. */
export function decodeRungState(acc: MaybeEncodedAccount[]): RungState {
  const [cfg, tab, vol, rung, vault, inv, esc, market, yes, no, pmVault] = acc;
  const marketData = data(market);
  return {
    config: rungsGen.getConfigDecoder().decode(data(cfg)),
    tables: rungsGen.getTablesDecoder().decode(data(tab)),
    vol: rungsGen.getVolStateDecoder().decode(data(vol)),
    rung: rungsGen.getRungDecoder().decode(data(rung)),
    vault: vaultGen.getVaultDecoder().decode(data(vault)),
    inventory: inv.exists ? vaultGen.getRungInventoryDecoder().decode(inv.data) : null,
    escrow: esc.exists ? claimsGen.getRungEscrowDecoder().decode(esc.data) : null,
    marketData,
    market: decodeMarketState(marketData),
    guards: {
      yesSupply: getMintDecoder().decode(data(yes)).supply,
      noSupply: getMintDecoder().decode(data(no)).supply,
      vaultAmount: getTokenDecoder().decode(data(pmVault)).amount,
    },
  };
}

/** Claims of a rung by owner (memcmp on the `Claim` account's rung and owner fields is left to the indexer; this reads known addresses). */
export async function loadClaims(rpc: Rpc<GetMultipleAccountsApi>, claims: Address[]): Promise<(claimsGen.Claim | null)[]> {
  const acc = await fetchEncodedAccounts(rpc, claims);
  return acc.map((a) => (a.exists ? claimsGen.getClaimDecoder().decode(a.data) : null));
}
