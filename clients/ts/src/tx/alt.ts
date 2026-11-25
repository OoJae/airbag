/**
 * Address lookup tables. `buy_claim` (33 keys), `create_rung + seed_rung`
 * (33 keys) and `prove_touch` with a post must be v0 + ALT to fit a packet
 * (CU_TABLE §4, §6.3–6.4). The address sets are the ones the VM suite measured:
 * tests/litesvm/src/world.rs `deployment_alt_addresses` and
 * tests/litesvm/src/flows.rs `rung_alt_addresses`.
 */
import type { Address, Instruction, TransactionSigner } from '@solana/kit';
import { findAddressLookupTablePda, getCreateLookupTableInstruction, getExtendLookupTableInstruction } from '@solana-program/address-lookup-table';

import {
  ASSOCIATED_TOKEN_PROGRAM,
  PM_AMM_PROGRAM,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  SYSTEM_PROGRAM,
  SYSVAR_INSTRUCTIONS,
  SYSVAR_RENT,
  TOKEN_METADATA_PROGRAM,
  TOKEN_PROGRAM,
  ASSET,
} from '../constants.js';
import { type RungKeys, pda, printPinAccounts } from '../pda.js';
import { vaaGuardianSetIndex } from '../pyth/wire.js';
import { PYTH_WORMHOLE_CORE, PYTH_WORMHOLE_PRO } from '../constants.js';
import type { AirbagContext } from './context.js';

function pinPairs(): Address[] {
  const pro = printPinAccounts(PYTH_RECEIVER_PRO);
  const core = printPinAccounts(PYTH_RECEIVER_CORE);
  return [pro.receiverProgramData, pro.wormholeProgramData, core.receiverProgramData, core.wormholeProgramData];
}

/** The deployment's static accounts, shared by every `create_rung + seed_rung` (program ids of top-level instructions stay static keys, as v0 requires). */
export function deploymentAltAddresses(ctx: AirbagContext, assets: number[] = [ASSET.BTC, ASSET.SOL]): Address[] {
  const k = ctx.keys;
  return [
    k.config,
    k.marketAuthority,
    k.usdcMint,
    TOKEN_METADATA_PROGRAM,
    PM_AMM_PROGRAM,
    k.pmAmmProgramData,
    SYSVAR_INSTRUCTIONS,
    SYSVAR_RENT,
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM,
    k.vault,
    k.vaultAuthority,
    k.reserve,
    ctx.tables,
    ...assets.map((a) => ctx.vol[a]),
    ...pinPairs(),
  ];
}

/** The static accounts of one rung (and the global ones) for buys, proofs, sells and expiries. */
export function rungAltAddresses(ctx: AirbagContext, rk: RungKeys): Address[] {
  const k = ctx.keys;
  return [
    k.config,
    ctx.tables,
    ctx.vol[rk.asset],
    rk.rung,
    rk.escrow,
    rk.market,
    k.usdcMint,
    rk.yesMint,
    rk.noMint,
    rk.pmVault,
    k.daoUsdc,
    k.creatorUsdc,
    rk.escrowYes,
    rk.escrowNo,
    rk.escrowUsdc,
    k.vault,
    k.reserve,
    rk.inventory,
    k.claimsAuthority,
    k.vaultAuthority,
    rk.vaultYes,
    k.bountyPool,
    ctx.ids.vault,
    ctx.ids.claims,
    PM_AMM_PROGRAM,
    k.pmAmmProgramData,
    TOKEN_PROGRAM,
    ASSOCIATED_TOKEN_PROGRAM,
    SYSTEM_PROGRAM,
    ...pinPairs(),
  ];
}

/**
 * The accounts a Pyth post + `prove_touch` transaction adds beyond the rung ALT:
 * the claim/destination pairs and the receiver's config, treasury and guardian-set
 * PDAs. With these in a second table, post + prove fits one packet (1,189 B for 1
 * claim, 1,205 B for 5; tests/litesvm/tests/cu.rs builds the same table).
 */
export async function proofAltAddresses(
  claims: { claim: Address; ownerUsdc: Address }[],
  post?: { vaa: Uint8Array; receiver?: Address },
): Promise<Address[]> {
  const out: Address[] = claims.flatMap((c) => [c.claim, c.ownerUsdc]);
  if (post) {
    const receiver = post.receiver ?? PYTH_RECEIVER_PRO;
    const wormhole = receiver === PYTH_RECEIVER_CORE ? PYTH_WORMHOLE_CORE : PYTH_WORMHOLE_PRO;
    const gsi = new Uint8Array(4);
    new DataView(gsi.buffer).setUint32(0, vaaGuardianSetIndex(post.vaa), false);
    out.push(await pda(receiver, ['config']), await pda(receiver, ['treasury', Uint8Array.of(0)]), await pda(wormhole, ['GuardianSet', gsi]));
  }
  return out;
}

/**
 * Instructions that create a lookup table at `recentSlot` and fill it (≤ 30
 * addresses per extend keeps each transaction under the packet limit). The
 * table becomes usable one slot after its last extension.
 */
export async function createLookupTableIxs(
  authority: TransactionSigner,
  payer: TransactionSigner,
  recentSlot: bigint,
  addresses: Address[],
): Promise<{ address: Address; create: Instruction; extend: Instruction[] }> {
  const [address, bump] = await findAddressLookupTablePda({ authority: authority.address, recentSlot });
  const create = getCreateLookupTableInstruction({ address: [address, bump], authority, payer, recentSlot });
  const extend: Instruction[] = [];
  for (let i = 0; i < addresses.length; i += 30) {
    extend.push(getExtendLookupTableInstruction({ address, authority, payer, addresses: addresses.slice(i, i + 30) }));
  }
  return { address, create, extend };
}
