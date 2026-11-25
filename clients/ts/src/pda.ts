/**
 * Every address the builders need, derived exactly like the programs and the VM
 * suite (crates/airbag_guard/src/ids.rs `seeds`, tests/litesvm/src/airbag.rs
 * `Keys`/`RungKeys`, docs/ARCHITECTURE.md §3). test/vm/*.test.ts compares each one
 * with the address the VM deployment uses.
 */
import { type Address, getAddressEncoder, getProgramDerivedAddress, getU16Encoder, getU64Encoder, getI64Encoder } from '@solana/kit';

import {
  ASSOCIATED_TOKEN_PROGRAM,
  BPF_LOADER_UPGRADEABLE,
  PLACEHOLDER_IDS,
  PM_AMM_PROGRAM,
  PM_AMM_PROTOCOL_DAO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_CORE_PROGRAM_DATA,
  PYTH_RECEIVER_PRO_PROGRAM_DATA,
  PYTH_WORMHOLE_CORE_PROGRAM_DATA,
  PYTH_WORMHOLE_PRO_PROGRAM_DATA,
  STAGE_KIND_CONFIG,
  STAGE_KIND_TABLES,
  TOKEN_METADATA_PROGRAM,
  TOKEN_PROGRAM,
  USDC_MINT,
  type AirbagIds,
} from './constants.js';

const enc = new TextEncoder();
const addr = getAddressEncoder();
const u64 = getU64Encoder();
const i64 = getI64Encoder();
const u16 = getU16Encoder();
const s = (x: string) => enc.encode(x);

export async function pda(program: Address, seeds: (Uint8Array | string)[]): Promise<Address> {
  const [a] = await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map((x) => (typeof x === 'string' ? s(x) : x)) });
  return a;
}

/** Associated token account (owner, mint) under the SPL Token program. */
export function ata(owner: Address, mint: Address): Promise<Address> {
  return pda(ASSOCIATED_TOKEN_PROGRAM, [addr.encode(owner) as Uint8Array, addr.encode(TOKEN_PROGRAM) as Uint8Array, addr.encode(mint) as Uint8Array]);
}

/** ProgramData of an upgradeable program (loader-v3 PDA `[program]`). */
export function programDataOf(program: Address): Promise<Address> {
  return pda(BPF_LOADER_UPGRADEABLE, [addr.encode(program) as Uint8Array]);
}

/** Metaplex metadata PDA of a mint. */
export function metadataPda(mint: Address): Promise<Address> {
  return pda(TOKEN_METADATA_PROGRAM, ['metadata', addr.encode(TOKEN_METADATA_PROGRAM) as Uint8Array, addr.encode(mint) as Uint8Array]);
}

/** The ProgramData pair a print owned by `receiver` is pin-checked against (receiver, its Wormhole receiver; review R1). */
export function printPinAccounts(receiver: Address): { receiverProgramData: Address; wormholeProgramData: Address } {
  return receiver === PYTH_RECEIVER_CORE
    ? { receiverProgramData: PYTH_RECEIVER_CORE_PROGRAM_DATA, wormholeProgramData: PYTH_WORMHOLE_CORE_PROGRAM_DATA }
    : { receiverProgramData: PYTH_RECEIVER_PRO_PROGRAM_DATA, wormholeProgramData: PYTH_WORMHOLE_PRO_PROGRAM_DATA };
}

export interface DeploymentKeys {
  ids: AirbagIds;
  usdcMint: Address;
  config: Address;
  pendingConfig: Address;
  stageConfig: Address;
  stageTables: Address;
  pendingRepin: Address;
  marketAuthority: Address;
  creatorUsdc: Address;
  vault: Address;
  vaultAuthority: Address;
  reserve: Address;
  feePool: Address;
  bountyPool: Address;
  captainsPool: Address;
  claimsAuthority: Address;
  daoUsdc: Address;
  clUserClaims: Address;
  clUserRungs: Address;
  rungsProgramData: Address;
  vaultProgramData: Address;
  pmAmmProgramData: Address;
}

/** The static PDAs of one deployment (tests/litesvm/src/airbag.rs `Keys::new`). */
export async function deploymentKeys(ids: AirbagIds = PLACEHOLDER_IDS, usdcMint: Address = USDC_MINT): Promise<DeploymentKeys> {
  const marketAuthority = await pda(ids.rungs, ['authority']);
  const vaultAuthority = await pda(ids.vault, ['vault_authority']);
  return {
    ids,
    usdcMint,
    config: await pda(ids.rungs, ['config']),
    pendingConfig: await pda(ids.rungs, ['pending_config']),
    stageConfig: await pda(ids.rungs, ['stage', Uint8Array.of(STAGE_KIND_CONFIG)]),
    stageTables: await pda(ids.rungs, ['stage', Uint8Array.of(STAGE_KIND_TABLES)]),
    pendingRepin: await pda(ids.rungs, ['pending_repin']),
    marketAuthority,
    creatorUsdc: await ata(marketAuthority, usdcMint),
    vault: await pda(ids.vault, ['vault']),
    vaultAuthority,
    reserve: await ata(vaultAuthority, usdcMint),
    feePool: await pda(ids.vault, ['fee_pool']),
    bountyPool: await pda(ids.vault, ['bounty_pool']),
    captainsPool: await pda(ids.vault, ['captains_pool']),
    claimsAuthority: await pda(ids.claims, ['claims_authority']),
    daoUsdc: await ata(PM_AMM_PROTOCOL_DAO, usdcMint),
    clUserClaims: await pda(ids.claims, ['cl_user']),
    clUserRungs: await pda(ids.rungs, ['cl_user']),
    rungsProgramData: await programDataOf(ids.rungs),
    vaultProgramData: await programDataOf(ids.vault),
    pmAmmProgramData: await programDataOf(PM_AMM_PROGRAM),
  };
}

export function tablesPda(ids: AirbagIds, version: number): Promise<Address> {
  return pda(ids.rungs, ['tables', u16.encode(version) as Uint8Array]);
}

export function volPda(ids: AirbagIds, asset: number): Promise<Address> {
  return pda(ids.rungs, ['vol', Uint8Array.of(asset)]);
}

export function fixingPda(ids: AirbagIds, asset: number, endTs: bigint): Promise<Address> {
  return pda(ids.rungs, ['fixing', Uint8Array.of(asset), i64.encode(endTs) as Uint8Array]);
}

export function rungPda(ids: AirbagIds, asset: number, direction: number, barrierE8: bigint, endTs: bigint): Promise<Address> {
  return pda(ids.rungs, ['rung', Uint8Array.of(asset), Uint8Array.of(direction), i64.encode(barrierE8) as Uint8Array, i64.encode(endTs) as Uint8Array]);
}

/** pm-AMM market PDA `["market", id u64 LE]` (INTERFACE.md §2.1). */
export function pmMarketPda(marketId: bigint): Promise<Address> {
  return pda(PM_AMM_PROGRAM, ['market', u64.encode(marketId) as Uint8Array]);
}

export function claimPda(ids: AirbagIds, rung: Address, owner: Address, nonce: bigint): Promise<Address> {
  return pda(ids.claims, ['claim', addr.encode(rung) as Uint8Array, addr.encode(owner) as Uint8Array, u64.encode(nonce) as Uint8Array]);
}

export interface RungParams {
  asset: number;
  direction: number;
  barrierE8: bigint;
  endTs: bigint;
  marketId: bigint;
}

export interface RungKeys extends RungParams {
  rung: Address;
  fixing: Address;
  market: Address;
  yesMint: Address;
  noMint: Address;
  pmVault: Address;
  yesMetadata: Address;
  noMetadata: Address;
  inventory: Address;
  lpPosition: Address;
  escrow: Address;
  escrowYes: Address;
  escrowNo: Address;
  escrowUsdc: Address;
  vaultYes: Address;
  vaultNo: Address;
}

/** Every address of one rung (tests/litesvm/src/airbag.rs `RungKeys::new`). */
export async function rungKeys(ids: AirbagIds, p: RungParams, usdcMint: Address = USDC_MINT): Promise<RungKeys> {
  const rung = await rungPda(ids, p.asset, p.direction, p.barrierE8, p.endTs);
  const market = await pmMarketPda(p.marketId);
  const m = addr.encode(market) as Uint8Array;
  const yesMint = await pda(PM_AMM_PROGRAM, ['yes_mint', m]);
  const noMint = await pda(PM_AMM_PROGRAM, ['no_mint', m]);
  const vaultAuthority = await pda(ids.vault, ['vault_authority']);
  const escrow = await pda(ids.claims, ['escrow', addr.encode(rung) as Uint8Array]);
  return {
    ...p,
    rung,
    fixing: await fixingPda(ids, p.asset, p.endTs),
    market,
    yesMint,
    noMint,
    pmVault: await pda(PM_AMM_PROGRAM, ['vault', m]),
    yesMetadata: await metadataPda(yesMint),
    noMetadata: await metadataPda(noMint),
    inventory: await pda(ids.vault, ['inventory', addr.encode(rung) as Uint8Array]),
    lpPosition: await pda(PM_AMM_PROGRAM, ['lp', m, addr.encode(vaultAuthority) as Uint8Array]),
    escrow,
    escrowYes: await ata(escrow, yesMint),
    escrowNo: await ata(escrow, noMint),
    escrowUsdc: await ata(escrow, usdcMint),
    vaultYes: await ata(vaultAuthority, yesMint),
    vaultNo: await ata(vaultAuthority, noMint),
  };
}

/** A fresh nonzero 48-bit market id (create_rung refuses 0 and ≥ 2^48: `InvalidMarketId`). */
export function randomMarketId(): bigint {
  const b = new Uint8Array(6);
  globalThis.crypto.getRandomValues(b);
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v === 0n ? 1n : v;
}
