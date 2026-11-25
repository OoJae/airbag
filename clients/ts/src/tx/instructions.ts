/**
 * Instruction builders over the Codama clients. Every account is passed
 * explicitly (never the IDL's placeholder defaults), with the program address
 * taken from the context, so the same builders work for the default ids and
 * any others passed in. Account order and data come from the generated clients
 * (= the IDLs); test/instructions.test.ts compares every builder with the
 * instruction the Rust VM suite builds through Anchor's own client.
 */
import { AccountRole, type AccountMeta, type Address, type Instruction, type TransactionSigner } from '@solana/kit';

import {
  ASSOCIATED_TOKEN_PROGRAM,
  CHAINLINK_ACCESS_CONTROLLER,
  CHAINLINK_VERIFIER,
  CHAINLINK_VERIFIER_ACCOUNT,
  CHAINLINK_VERIFIER_PROGRAM_DATA,
  PM_AMM_PROGRAM,
  PYTH_RECEIVER_CORE_PROGRAM_DATA,
  PYTH_RECEIVER_PRO,
  PYTH_RECEIVER_PRO_PROGRAM_DATA,
  PYTH_WORMHOLE_CORE_PROGRAM_DATA,
  PYTH_WORMHOLE_PRO_PROGRAM_DATA,
  STAGE_CHUNK_MAX,
  STAGE_KIND_CONFIG,
  SYSTEM_PROGRAM,
  SYSVAR_INSTRUCTIONS,
  SYSVAR_RENT,
  TOKEN_METADATA_PROGRAM,
  TOKEN_PROGRAM,
} from '../constants.js';
import * as claimsGen from '../generated/claims/index.js';
import * as pmGen from '../generated/pmAmm/index.js';
import * as rungsGen from '../generated/rungs/index.js';
import * as vaultGen from '../generated/vault/index.js';
import { type RungKeys, ata, printPinAccounts } from '../pda.js';
import type { AirbagContext } from './context.js';

/** A print account and the receiver program that owns it. */
export interface PrintRef {
  priceUpdate: Address;
  /** Owner of the PriceUpdateV2 account: rec2HHDD (Pro-compatible, default) or rec5EKMG (Core). */
  receiver?: Address;
}

function pins(p: PrintRef) {
  return printPinAccounts(p.receiver ?? PYTH_RECEIVER_PRO);
}

function withRemaining(ix: Instruction, extra: AccountMeta[]): Instruction {
  return { ...ix, accounts: [...(ix.accounts ?? []), ...extra] };
}

const W = (address: Address): AccountMeta => ({ address, role: AccountRole.WRITABLE });
const R = (address: Address): AccountMeta => ({ address, role: AccountRole.READONLY });

// ------------------------------------------------------------------ rungs

export interface CreateRungArgs {
  seedPriceBps: number;
  name: string;
  /** 0 cover, 1 ladder. */
  productClass: number;
}

/** `create_rung` (rung factory). Must be followed by `seed_rung` in the same transaction. */
export function createRungIx(ctx: AirbagContext, factory: TransactionSigner, rk: RungKeys, a: CreateRungArgs): Instruction {
  const k = ctx.keys;
  return rungsGen.getCreateRungInstruction(
    {
      factory,
      config: k.config,
      marketAuthority: k.marketAuthority,
      rung: rk.rung,
      fixing: rk.fixing,
      market: rk.market,
      collateralMint: k.usdcMint,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      pmVault: rk.pmVault,
      yesMetadata: rk.yesMetadata,
      noMetadata: rk.noMetadata,
      tokenMetadataProgram: TOKEN_METADATA_PROGRAM,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      instructions: SYSVAR_INSTRUCTIONS,
      systemProgram: SYSTEM_PROGRAM,
      tokenProgram: TOKEN_PROGRAM,
      rent: SYSVAR_RENT,
      asset: rk.asset,
      direction: rk.direction,
      barrierE8: rk.barrierE8,
      endTs: rk.endTs,
      marketId: rk.marketId,
      seedPriceBps: a.seedPriceBps,
      name: a.name,
      class: a.productClass,
    },
    { programAddress: ctx.ids.rungs },
  );
}

/** `vol_sample` (anyone): the crossing print of the sampler's next grid point. */
export function volSampleIx(ctx: AirbagContext, asset: number, print: PrintRef): Instruction {
  const p = pins(print);
  return rungsGen.getVolSampleInstruction(
    {
      config: ctx.keys.config,
      tables: ctx.tables,
      vol: ctx.vol[asset],
      priceUpdate: print.priceUpdate,
      receiverProgramData: p.receiverProgramData,
      wormholeProgramData: p.wormholeProgramData,
    },
    { programAddress: ctx.ids.rungs },
  );
}

/** `record_checkpoint(slot)`, or `challenge_checkpoint(slot)` with `challenge` (anyone). */
export function recordCheckpointIx(ctx: AirbagContext, recorder: TransactionSigner, fixing: Address, slot: number, print: PrintRef, challenge = false): Instruction {
  const p = pins(print);
  const accounts = {
    recorder,
    config: ctx.keys.config,
    fixing,
    priceUpdate: print.priceUpdate,
    receiverProgramData: p.receiverProgramData,
    wormholeProgramData: p.wormholeProgramData,
    slot,
  };
  return challenge
    ? rungsGen.getChallengeCheckpointInstruction(accounts, { programAddress: ctx.ids.rungs })
    : rungsGen.getRecordCheckpointInstruction(accounts, { programAddress: ctx.ids.rungs });
}

/** `settle_rungs` (anyone) or, with `fallback`, `fallback_settle`; remaining accounts are (rung, market) pairs. */
export function settleRungsIx(ctx: AirbagContext, fixing: Address, rungs: Pick<RungKeys, 'rung' | 'market'>[], fallback = false): Instruction {
  const accounts = {
    config: ctx.keys.config,
    fixing,
    marketAuthority: ctx.keys.marketAuthority,
    pmAmmProgram: PM_AMM_PROGRAM,
    pmAmmProgramData: ctx.keys.pmAmmProgramData,
  };
  const ix = fallback
    ? rungsGen.getFallbackSettleInstruction(accounts, { programAddress: ctx.ids.rungs })
    : rungsGen.getSettleRungsInstruction(accounts, { programAddress: ctx.ids.rungs });
  return withRemaining(ix, rungs.flatMap((r) => [W(r.rung), W(r.market)]));
}

export function forwardCreatorFeesIx(ctx: AirbagContext): Instruction {
  const k = ctx.keys;
  return rungsGen.getForwardCreatorFeesInstruction(
    { config: k.config, marketAuthority: k.marketAuthority, feeAccount: k.creatorUsdc, vaultFeePool: k.feePool, tokenProgram: TOKEN_PROGRAM },
    { programAddress: ctx.ids.rungs },
  );
}

/** `flag_dependency_change(pin_index)` (anyone): shows a redeployed pinned dependency. */
export function flagDependencyChangeIx(ctx: AirbagContext, pinIndex: number, programData: Address): Instruction {
  return rungsGen.getFlagDependencyChangeInstruction({ config: ctx.keys.config, programData, pinIndex }, { programAddress: ctx.ids.rungs });
}

/** The `stage_write` chunks (≤ 620 B each, P1-H1) of a Borsh-encoded ConfigParams/TablesParams. */
export function stageWriteIxs(ctx: AirbagContext, writer: TransactionSigner, kind: number, bytes: Uint8Array): Instruction[] {
  const out: Instruction[] = [];
  for (let off = 0; off < bytes.length; off += STAGE_CHUNK_MAX) {
    out.push(
      rungsGen.getStageWriteInstruction(
        {
          writer,
          stage: kind === STAGE_KIND_CONFIG ? ctx.keys.stageConfig : ctx.keys.stageTables,
          config: ctx.keys.config,
          programData: ctx.keys.rungsProgramData,
          instructions: SYSVAR_INSTRUCTIONS,
          systemProgram: SYSTEM_PROGRAM,
          kind,
          offset: off,
          data: bytes.subarray(off, off + STAGE_CHUNK_MAX),
        },
        { programAddress: ctx.ids.rungs },
      ),
    );
  }
  return out;
}

// ------------------------------------------------------------------ vault

/** `seed_rung(amount)` (keeper): the fresh print its oracle-anchor check reads (P1-M2). */
export function seedRungIx(ctx: AirbagContext, keeper: TransactionSigner, rk: RungKeys, amount: bigint, print: PrintRef): Instruction {
  const k = ctx.keys;
  const p = pins(print);
  return vaultGen.getSeedRungInstruction(
    {
      keeper,
      vault: k.vault,
      vaultAuthority: k.vaultAuthority,
      reserve: k.reserve,
      config: k.config,
      tables: ctx.tables,
      vol: ctx.vol[rk.asset],
      rung: rk.rung,
      inventory: rk.inventory,
      priceUpdate: print.priceUpdate,
      receiverProgramData: p.receiverProgramData,
      wormholeProgramData: p.wormholeProgramData,
      market: rk.market,
      collateralMint: k.usdcMint,
      pmVault: rk.pmVault,
      lpPosition: rk.lpPosition,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      systemProgram: SYSTEM_PROGRAM,
      tokenProgram: TOKEN_PROGRAM,
      amount,
    },
    { programAddress: ctx.ids.vault },
  );
}

/** `reanchor(direction, amount_in, min_output)` (keeper): direction 4 YesToNo or 5 NoToYes. */
export function reanchorIx(ctx: AirbagContext, keeper: TransactionSigner, rk: RungKeys, print: PrintRef, direction: number, amountIn: bigint, minOutput: bigint): Instruction {
  const k = ctx.keys;
  const p = pins(print);
  return vaultGen.getReanchorInstruction(
    {
      keeper,
      vault: k.vault,
      vaultAuthority: k.vaultAuthority,
      config: k.config,
      tables: ctx.tables,
      vol: ctx.vol[rk.asset],
      rung: rk.rung,
      inventory: rk.inventory,
      priceUpdate: print.priceUpdate,
      receiverProgramData: p.receiverProgramData,
      wormholeProgramData: p.wormholeProgramData,
      market: rk.market,
      collateralMint: k.usdcMint,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      pmVault: rk.pmVault,
      reserve: k.reserve,
      vaultYes: rk.vaultYes,
      vaultNo: rk.vaultNo,
      daoUsdc: k.daoUsdc,
      creatorUsdc: k.creatorUsdc,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      tokenProgram: TOKEN_PROGRAM,
      direction,
      amountIn,
      minOutput,
    },
    { programAddress: ctx.ids.vault },
  );
}

function lpExit(ctx: AirbagContext, payer: TransactionSigner, rk: RungKeys) {
  const k = ctx.keys;
  return {
    payer,
    vault: k.vault,
    vaultAuthority: k.vaultAuthority,
    config: k.config,
    rung: rk.rung,
    inventory: rk.inventory,
    market: rk.market,
    collateralMint: k.usdcMint,
    yesMint: rk.yesMint,
    noMint: rk.noMint,
    lpPosition: rk.lpPosition,
    vaultYes: rk.vaultYes,
    vaultNo: rk.vaultNo,
    pmAmmProgram: PM_AMM_PROGRAM,
    pmAmmProgramData: k.pmAmmProgramData,
    tokenProgram: TOKEN_PROGRAM,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
    systemProgram: SYSTEM_PROGRAM,
  };
}

/** `final_lock` (anyone, T − 5 min): withdraws all the vault's liquidity. */
export function finalLockIx(ctx: AirbagContext, payer: TransactionSigner, rk: RungKeys): Instruction {
  return vaultGen.getFinalLockInstruction(lpExit(ctx, payer, rk), { programAddress: ctx.ids.vault });
}

/** `claim_residuals` (keeper): released residuals into inventory (re-anchoring stock). */
export function claimResidualsIx(ctx: AirbagContext, payer: TransactionSigner, rk: RungKeys): Instruction {
  return vaultGen.getClaimResidualsInstruction(lpExit(ctx, payer, rk), { programAddress: ctx.ids.vault });
}

/** `collect` (anyone, after the final lock): redeem_pair before resolution, claim_winnings after. */
export function collectIx(ctx: AirbagContext, payer: TransactionSigner, rk: RungKeys): Instruction {
  const k = ctx.keys;
  return vaultGen.getCollectInstruction(
    {
      payer,
      vault: k.vault,
      vaultAuthority: k.vaultAuthority,
      config: k.config,
      rung: rk.rung,
      inventory: rk.inventory,
      market: rk.market,
      collateralMint: k.usdcMint,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      pmVault: rk.pmVault,
      vaultYes: rk.vaultYes,
      vaultNo: rk.vaultNo,
      reserve: k.reserve,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
      systemProgram: SYSTEM_PROGRAM,
    },
    { programAddress: ctx.ids.vault },
  );
}

export type BreakerProof =
  /** kind 0: the pm-AMM ProgramData no longer carries the pinned deploy slot. */
  | { kind: 0 }
  /** kind 1 (4σ move, prints = grid crossings `breaker_grid_lag` apart) or 2 (two wide-conf prints ≥ 30 s apart). */
  | { kind: 1 | 2; asset: number; earlier: PrintRef; later: PrintRef }
  /** kind 3: 24 h drawdown. */
  | { kind: 3 };

/** `trip_breaker(kind)` (anyone, with on-chain proof); stops new sales only. */
export function tripBreakerIx(ctx: AirbagContext, proof: BreakerProof): Instruction {
  const base = { vault: ctx.keys.vault, config: ctx.keys.config, kind: proof.kind };
  if (proof.kind === 1 || proof.kind === 2) {
    const a = pins(proof.earlier);
    const b = pins(proof.later);
    return vaultGen.getTripBreakerInstruction(
      {
        ...base,
        vol: ctx.vol[proof.asset],
        priceA: proof.earlier.priceUpdate,
        priceB: proof.later.priceUpdate,
        receiverProgramDataA: a.receiverProgramData,
        receiverProgramDataB: b.receiverProgramData,
        wormholeProgramDataA: a.wormholeProgramData,
        wormholeProgramDataB: b.wormholeProgramData,
      },
      { programAddress: ctx.ids.vault },
    );
  }
  return vaultGen.getTripBreakerInstruction(
    { ...base, ...(proof.kind === 0 ? { pmAmmProgramData: ctx.keys.pmAmmProgramData } : {}) },
    { programAddress: ctx.ids.vault },
  );
}

export function clearPmAmmHaltIx(ctx: AirbagContext): Instruction {
  return vaultGen.getClearPmAmmHaltInstruction(
    { vault: ctx.keys.vault, config: ctx.keys.config, pmAmmProgramData: ctx.keys.pmAmmProgramData },
    { programAddress: ctx.ids.vault },
  );
}

/** `sweep_fees` (anyone): fee pool → 40 % reserve, 25 % bounty, 15 % captains, 20 % treasury. */
export function sweepFeesIx(ctx: AirbagContext, treasuryUsdc: Address): Instruction {
  const k = ctx.keys;
  return vaultGen.getSweepFeesInstruction(
    {
      vault: k.vault,
      vaultAuthority: k.vaultAuthority,
      feePool: k.feePool,
      reserve: k.reserve,
      bountyPool: k.bountyPool,
      captainsPool: k.captainsPool,
      treasury: treasuryUsdc,
      tokenProgram: TOKEN_PROGRAM,
    },
    { programAddress: ctx.ids.vault },
  );
}

// ------------------------------------------------------------------ claims

/** `init_rung_escrow` (anyone, after creation): escrow PDA + its YES/NO/USDC ATAs. */
export function initRungEscrowIx(ctx: AirbagContext, payer: TransactionSigner, rk: RungKeys): Instruction {
  return claimsGen.getInitRungEscrowInstruction(
    {
      payer,
      config: ctx.keys.config,
      rung: rk.rung,
      escrow: rk.escrow,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      usdcMint: ctx.keys.usdcMint,
      escrowYes: rk.escrowYes,
      escrowNo: rk.escrowNo,
      escrowUsdc: rk.escrowUsdc,
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
      systemProgram: SYSTEM_PROGRAM,
    },
    { programAddress: ctx.ids.claims },
  );
}

export interface BuyClaimArgs {
  cover: bigint;
  nonce: bigint;
  /** `quote.amountIn` of the ticket (UsdcToYes input, fee included). */
  amountIn: bigint;
  /** The ticket's `maxPremium` (the program refuses a higher premium). */
  maxPremium: bigint;
  /** 0 wallet payout (1 CatchDeposit is refused until native Catch ships). */
  mode?: number;
}

/** The buyer's three token accounts (USDC, rung YES, rung NO). */
export async function buyerAccounts(ctx: AirbagContext, buyer: Address, rk: RungKeys) {
  return {
    buyerUsdc: await ata(buyer, ctx.keys.usdcMint),
    buyerYes: await ata(buyer, rk.yesMint),
    buyerNo: await ata(buyer, rk.noMint),
  };
}

/**
 * Hawkeye/Phoenix accounts of an attached buy, in the order `buy_claim` reads its
 * remaining accounts: `[hawkeye, hawkeye_program_data, phoenix, global_config,
 * gti.., atb.., perp_asset_map, trader]` (programs/airbag_claims/src/instructions/buy.rs).
 */
export interface AttachedAccounts {
  hawkeye: Address;
  hawkeyeProgramData: Address;
  phoenix: Address;
  globalConfig: Address;
  globalTraderIndex: Address[];
  activeTraderBuffer: Address[];
  perpAssetMap: Address;
  traderAccount: Address;
}

/** `buy_claim` (buyer-signed). `attached` adds the Hawkeye read of the buyer's Phoenix position. */
export async function buyClaimIx(
  ctx: AirbagContext,
  buyer: TransactionSigner,
  rk: RungKeys,
  claim: Address,
  args: BuyClaimArgs,
  print: PrintRef,
  attached?: AttachedAccounts,
): Promise<Instruction> {
  const k = ctx.keys;
  const p = pins(print);
  const t = await buyerAccounts(ctx, buyer.address, rk);
  const ix = claimsGen.getBuyClaimInstruction(
    {
      buyer,
      config: k.config,
      tables: ctx.tables,
      vol: ctx.vol[rk.asset],
      rung: rk.rung,
      escrow: rk.escrow,
      claim,
      priceUpdate: print.priceUpdate,
      receiverProgramData: p.receiverProgramData,
      wormholeProgramData: p.wormholeProgramData,
      market: rk.market,
      collateralMint: k.usdcMint,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      pmVault: rk.pmVault,
      buyerUsdc: t.buyerUsdc,
      buyerYes: t.buyerYes,
      buyerNo: t.buyerNo,
      daoUsdc: k.daoUsdc,
      creatorUsdc: k.creatorUsdc,
      escrowYes: rk.escrowYes,
      vault: k.vault,
      reserve: k.reserve,
      inventory: rk.inventory,
      claimsAuthority: k.claimsAuthority,
      vaultProgram: ctx.ids.vault,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
      systemProgram: SYSTEM_PROGRAM,
      cover: args.cover,
      nonce: args.nonce,
      amountIn: args.amountIn,
      maxPremium: args.maxPremium,
      mode: args.mode ?? 0,
      attached: attached !== undefined,
    },
    { programAddress: ctx.ids.claims },
  );
  if (!attached) return ix;
  return withRemaining(ix, [
    R(attached.hawkeye),
    R(attached.hawkeyeProgramData),
    R(attached.phoenix),
    R(attached.globalConfig),
    ...attached.globalTraderIndex.map(R),
    ...attached.activeTraderBuffer.map(R),
    R(attached.perpAssetMap),
    R(attached.traderAccount),
  ]);
}

/** One claim of a proof batch: the claim and its owner's USDC account (the payout destination, I7). */
export interface ProveClaimRef {
  claim: Address;
  ownerUsdc: Address;
}

export interface ProveTouchArgs {
  /** 0 single Full print (rule a), 1 two prints 1–10 s apart (rule b), 2 Chainlink (rule c, feature build). */
  rule: 0 | 1 | 2;
  priceA: PrintRef;
  priceB?: PrintRef;
  /** Receives the prover bounty (g per paid claim); must be the price account's write authority to earn it. */
  bountyDestination?: Address;
  chainlink?: { report: Uint8Array; configAccount: Address };
  claims: ProveClaimRef[];
}

/** `prove_touch` (anyone): pays every eligible claim of the batch; ineligible ones are skipped. */
export function proveTouchIx(ctx: AirbagContext, prover: TransactionSigner, rk: RungKeys, a: ProveTouchArgs): Instruction {
  const k = ctx.keys;
  const pa = a.rule === 2 ? printPinAccounts(PYTH_RECEIVER_PRO) : pins(a.priceA);
  const pb = a.priceB ? pins(a.priceB) : undefined;
  const cl = a.chainlink;
  const ix = claimsGen.getProveTouchInstruction(
    {
      prover,
      config: k.config,
      tables: ctx.tables,
      rung: rk.rung,
      escrow: rk.escrow,
      priceA: a.rule === 2 ? SYSTEM_PROGRAM : a.priceA.priceUpdate,
      receiverProgramDataA: pa.receiverProgramData,
      wormholeProgramDataA: pa.wormholeProgramData,
      priceB: a.priceB?.priceUpdate,
      receiverProgramDataB: pb?.receiverProgramData,
      wormholeProgramDataB: pb?.wormholeProgramData,
      escrowYes: rk.escrowYes,
      yesMint: rk.yesMint,
      vaultAuthority: k.vaultAuthority,
      vaultYes: rk.vaultYes,
      vault: k.vault,
      reserve: k.reserve,
      inventory: rk.inventory,
      bountyPool: k.bountyPool,
      bountyDestination: a.bountyDestination,
      claimsAuthority: k.claimsAuthority,
      vaultProgram: ctx.ids.vault,
      clVerifierProgram: cl ? CHAINLINK_VERIFIER : undefined,
      clVerifierProgramData: cl ? CHAINLINK_VERIFIER_PROGRAM_DATA : undefined,
      clVerifierAccount: cl ? CHAINLINK_VERIFIER_ACCOUNT : undefined,
      clAccessController: cl ? CHAINLINK_ACCESS_CONTROLLER : undefined,
      clConfigAccount: cl?.configAccount,
      clUser: cl ? k.clUserClaims : undefined,
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
      systemProgram: SYSTEM_PROGRAM,
      rule: a.rule,
      chainlinkReport: cl?.report ?? new Uint8Array(),
    },
    { programAddress: ctx.ids.claims },
  );
  return withRemaining(ix, a.claims.flatMap((c) => [W(c.claim), W(c.ownerUsdc)]));
}

/** `sell_back(min_usdc_out)` (owner): the escrow sells 2X YES and forwards the USDC. */
export async function sellBackIx(ctx: AirbagContext, owner: TransactionSigner, rk: RungKeys, claim: Address, minUsdcOut: bigint): Promise<Instruction> {
  const k = ctx.keys;
  return claimsGen.getSellBackInstruction(
    {
      owner,
      config: k.config,
      rung: rk.rung,
      escrow: rk.escrow,
      claim,
      market: rk.market,
      collateralMint: k.usdcMint,
      yesMint: rk.yesMint,
      noMint: rk.noMint,
      pmVault: rk.pmVault,
      escrowYes: rk.escrowYes,
      escrowNo: rk.escrowNo,
      escrowUsdc: rk.escrowUsdc,
      ownerUsdc: await ata(owner.address, k.usdcMint),
      daoUsdc: k.daoUsdc,
      creatorUsdc: k.creatorUsdc,
      vault: k.vault,
      inventory: rk.inventory,
      claimsAuthority: k.claimsAuthority,
      vaultProgram: ctx.ids.vault,
      pmAmmProgram: PM_AMM_PROGRAM,
      pmAmmProgramData: k.pmAmmProgramData,
      tokenProgram: TOKEN_PROGRAM,
      minUsdcOut,
    },
    { programAddress: ctx.ids.claims },
  );
}

/** `expire_batch` (anyone, after T + grace + extension); remaining accounts are the claims. */
export function expireBatchIx(ctx: AirbagContext, cranker: TransactionSigner, rk: RungKeys, claims: Address[]): Instruction {
  const k = ctx.keys;
  const ix = claimsGen.getExpireBatchInstruction(
    {
      cranker,
      config: k.config,
      rung: rk.rung,
      escrow: rk.escrow,
      escrowYes: rk.escrowYes,
      yesMint: rk.yesMint,
      vaultAuthority: k.vaultAuthority,
      vaultYes: rk.vaultYes,
      vault: k.vault,
      inventory: rk.inventory,
      claimsAuthority: k.claimsAuthority,
      pythCoreProgramData: PYTH_RECEIVER_CORE_PROGRAM_DATA,
      pythProProgramData: PYTH_RECEIVER_PRO_PROGRAM_DATA,
      wormholeCoreProgramData: PYTH_WORMHOLE_CORE_PROGRAM_DATA,
      wormholeProProgramData: PYTH_WORMHOLE_PRO_PROGRAM_DATA,
      vaultProgram: ctx.ids.vault,
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
      systemProgram: SYSTEM_PROGRAM,
    },
    { programAddress: ctx.ids.claims },
  );
  return withRemaining(ix, claims.map(W));
}

/** `close_claim` (owner, terminal claims): rent back to the owner. */
export function closeClaimIx(ctx: AirbagContext, owner: TransactionSigner, claim: Address): Instruction {
  return claimsGen.getCloseClaimInstruction({ owner, claim }, { programAddress: ctx.ids.claims });
}

// ------------------------------------------------------------------ pm-AMM

/** pm-AMM `accrue` (permissionless): bundle it ahead of a buy so the buy itself stays ~0.4M CU (CU_TABLE §6.6). */
export function accrueIx(market: Address): Instruction {
  return pmGen.getAccrueInstruction({ market });
}
