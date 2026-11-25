/**
 * Whole transactions for every user, keeper and prover flow, sized as measured in
 * the VM suite (docs/CU_TABLE.md): compute-unit limits with headroom, v0 + ALT
 * where the legacy form does not fit a packet, batches split at the measured
 * account-lock and heap limits.
 */
import type { AddressesByLookupTableAddress, Address, Instruction, TransactionSigner } from '@solana/kit';

import { MAX_EXPIRE_CLAIMS_PER_TX, MAX_PROVE_CLAIMS_PER_TX, MAX_SETTLE_RUNGS_PER_TX } from '../constants.js';
import { type FlightBuilder, type MarketOrder, flightProxyIx, placeMarketOrderIx, type PhoenixExchangeKeys } from '../phoenix/instructions.js';
import { postUpdateAtomicIx } from '../pyth/post.js';
import type { SignedPrint } from '../pyth/wire.js';
import type { RungKeys } from '../pda.js';
import type { AirbagContext } from './context.js';
import {
  type AttachedAccounts,
  type BuyClaimArgs,
  type PrintRef,
  type ProveTouchArgs,
  accrueIx,
  buyClaimIx,
  createRungIx,
  expireBatchIx,
  proveTouchIx,
  seedRungIx,
  settleRungsIx,
} from './instructions.js';
import { type AirbagTransactionMessage, type Lifetime, buildV0Message, transactionSize } from './transaction.js';
import { PACKET_DATA_SIZE } from '../constants.js';

/** Measured CU (CU_TABLE §1) with ~15 % headroom, capped at the 1.4M transaction limit. */
export const CU = {
  createAndSeed: 1_400_000, // 0.75–1.21M (format v2 with the tables hardening)
  buy: 600_000, // 0.39–0.48M with no pending accrual (format v2 with the tables hardening)
  buyPayingAccrual: 1_100_000, // 0.84–0.95M
  buyWithFlight: 1_400_000, // composed 0.81–1.28M
  provePerClaim: 32_000, // 51K + 29.9K per paid claim
  // 51K base measured (CU_TABLE §1), but the first payout on a rung also creates the
  // vault's YES ATA (+19.5K, ATA CreateIdempotent) and PDA bump searches vary with the
  // keys: a standalone 1-claim prove used 92K+ in `airbag prove --replay`, a post + 1-claim
  // proof up to 198.6K (app VM test). docs/QA-p1.md.
  proveBase: 120_000,
  pythPost: 110_000, // 99,274
  sellBack: 750_000, // 0.153M after accrue, 0.628M paying it
  expireBase: 100_000, // 48K + ~2.9K per claim, + the vault YES ATA (13.5K) when collect closed it (O11)
  expirePerClaim: 4_000,
  settleBase: 40_000,
  settlePerRung: 16_000,
  finalLock: 650_000,
  // 57–62K measured (CU_TABLE §1), but `claim_winnings` closes the vault's YES/NO ATAs and an expiry
  // re-creates the YES one, so the collect after expiries re-creates the NO ATA (`init_if_needed`,
  // review O11) too: on the localnet it used all of a 90K limit and failed (docs/QA-p1.md §8.1)
  collect: 150_000,
  volSample: 90_000, // 23–75K (format v2)
  checkpoint: 30_000,
  tripBreaker: 70_000,
  // `reanchor` own CU, format v2 (docs/CU_TABLE.md §1): 0.32M with no accrual, 0.73–0.80M with a
  // pending accrual; on a crashed rung (tests/litesvm cu.rs `reanchor_on_a_crashed_rung`, the
  // largest legal step) up to 0.783M, + 0.099–0.115M for the post in the same transaction. On the
  // localnet a crashed 12-minute rung used all of a 0.916M remainder under the old 0.9M limit
  // (docs/QA-p1.md §8.1), and 116 format-v2 post + reanchor transactions used 0.41–1.009M
  // (median 0.89M; docs/QA-p1.md §9). With the post the transaction asks 1.21M: 20 % over the
  // largest measured, under the 1.4M cap.
  reanchor: 1_100_000,
} as const;

export interface TxCommon {
  lifetime: Lifetime;
  computeUnitPriceMicroLamports?: bigint;
}

function msg(feePayer: TransactionSigner, ixs: Instruction[], cu: number, c: TxCommon, alts?: AddressesByLookupTableAddress): AirbagTransactionMessage {
  return buildV0Message({
    feePayer,
    lifetime: c.lifetime,
    instructions: ixs,
    computeUnitLimit: Math.min(cu, 1_400_000),
    computeUnitPriceMicroLamports: c.computeUnitPriceMicroLamports,
    lookupTables: alts,
  });
}

/** Any single-purpose transaction (keeper cranks, admin). */
export function simpleTx(feePayer: TransactionSigner, ixs: Instruction[], cu: number, c: TxCommon, alts?: AddressesByLookupTableAddress): AirbagTransactionMessage {
  return msg(feePayer, ixs, cu, c, alts);
}

export interface CreateAndSeedInput extends TxCommon {
  ctx: AirbagContext;
  factory: TransactionSigner;
  keeper: TransactionSigner;
  rk: RungKeys;
  seedPriceBps: number;
  seedAmount: bigint;
  name: string;
  productClass: number;
  /** The fresh Full print the seed is band-checked against (P1-M2). */
  print: PrintRef;
  /** The deployment ALT (tx/alt.ts `deploymentAltAddresses`): 857 B v0 vs 1,408 B legacy. */
  deploymentAlt: AddressesByLookupTableAddress;
}

/** `create_rung` + `seed_rung` in one v0 transaction (the pm-AMM needs init and first deposit together, P0 risk 3). */
export function createAndSeedRungTx(i: CreateAndSeedInput): AirbagTransactionMessage {
  const ixs = [
    createRungIx(i.ctx, i.factory, i.rk, { seedPriceBps: i.seedPriceBps, name: i.name, productClass: i.productClass }),
    seedRungIx(i.ctx, i.keeper, i.rk, i.seedAmount, i.print),
  ];
  return msg(i.factory, ixs, CU.createAndSeed, i, i.deploymentAlt);
}

export interface BuyInput extends TxCommon {
  ctx: AirbagContext;
  buyer: TransactionSigner;
  rk: RungKeys;
  claim: Address;
  args: BuyClaimArgs;
  print: PrintRef;
  /** The rung ALT (tx/alt.ts `rungAltAddresses`): 503 B v0 vs 1,242 B legacy. */
  rungAlt: AddressesByLookupTableAddress;
  /** Prepend the pm-AMM `accrue` (moves the accrual cost out of the buy, CU_TABLE §6.6). */
  accrue?: boolean;
  /** Attached cover: the buyer's Phoenix position, read through Hawkeye inside `buy_claim`. */
  attached?: AttachedAccounts;
  /** One-tap Open + Airbag: a Flight-proxied Phoenix market order before the buy. */
  open?: { order: MarketOrder; builder: FlightBuilder; exchange?: PhoenixExchangeKeys; lookupTables?: AddressesByLookupTableAddress };
  /** Override the CU limit. */
  computeUnitLimit?: number;
  extraFeePayer?: TransactionSigner;
}

/** `buy_claim` in wallet or attached mode, optionally after `accrue` and/or a Flight order, as one v0 transaction. */
export async function buyClaimTx(i: BuyInput): Promise<AirbagTransactionMessage> {
  const ixs: Instruction[] = [];
  if (i.open) ixs.push(await flightProxyIx(placeMarketOrderIx(i.open.order, i.open.exchange), i.open.builder, i.buyer.address));
  if (i.accrue) ixs.push(accrueIx(i.rk.market));
  ixs.push(await buyClaimIx(i.ctx, i.buyer, i.rk, i.claim, i.args, i.print, i.attached));
  const cu = i.computeUnitLimit ?? (i.open ? CU.buyWithFlight : i.accrue ? CU.buyPayingAccrual : CU.buyPayingAccrual);
  return msg(i.extraFeePayer ?? i.buyer, ixs, cu, i, { ...i.rungAlt, ...(i.open?.lookupTables ?? {}) });
}

export interface ProveInput extends TxCommon {
  ctx: AirbagContext;
  prover: TransactionSigner;
  rk: RungKeys;
  proof: Omit<ProveTouchArgs, 'claims' | 'priceA'> & { priceA?: PrintRef };
  claims: ProveTouchArgs['claims'];
  rungAlt: AddressesByLookupTableAddress;
  /** More tables, e.g. one from `proofAltAddresses` so a post + prove fits one packet. */
  extraAlts?: AddressesByLookupTableAddress;
  /**
   * Post a signed print first (rec2HHDD `post_update_atomic`, Full) and prove with it:
   * in the same transaction when it fits the packet, else as two transactions
   * (post, then prove). `priceUpdate` is a fresh keypair.
   */
  post?: { print: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>; priceUpdate: TransactionSigner; writeAuthority?: TransactionSigner };
}

/**
 * `prove_touch` for any number of claims: batches of ≤ 20 (the 64-account lock
 * limit, CU_TABLE §1), the optional Pyth post folded into the first one when it fits.
 */
export async function proveTouchTxs(i: ProveInput): Promise<AirbagTransactionMessage[]> {
  const priceA: PrintRef = i.post ? { priceUpdate: i.post.priceUpdate.address } : (i.proof.priceA as PrintRef);
  if (!priceA && i.proof.rule !== 2) throw new Error('priceA or post is required');
  const postIx = i.post
    ? await postUpdateAtomicIx({ payer: i.prover, priceUpdate: i.post.priceUpdate, writeAuthority: i.post.writeAuthority ?? i.prover, print: i.post.print })
    : undefined;
  const batches: ProveTouchArgs['claims'][] = [];
  for (let k = 0; k < Math.max(i.claims.length, 1); k += MAX_PROVE_CLAIMS_PER_TX) batches.push(i.claims.slice(k, k + MAX_PROVE_CLAIMS_PER_TX));
  const out: AirbagTransactionMessage[] = [];
  const alts = { ...i.rungAlt, ...(i.extraAlts ?? {}) };
  for (const [n, claims] of batches.entries()) {
    const prove = proveTouchIx(i.ctx, i.prover, i.rk, { ...i.proof, priceA, claims } as ProveTouchArgs);
    const cu = CU.proveBase + CU.provePerClaim * claims.length;
    if (n === 0 && postIx) {
      const together = msg(i.prover, [postIx, prove], cu + CU.pythPost, i, alts);
      if (transactionSize(together) <= PACKET_DATA_SIZE) {
        out.push(together);
        continue;
      }
      out.push(msg(i.prover, [postIx], CU.pythPost, i));
    }
    out.push(msg(i.prover, [prove], cu, i, alts));
  }
  return out;
}

/** `expire_batch` over any number of claims (≤ 40 per transaction, measured 164K CU at 40). */
export function expireBatchTxs(
  i: TxCommon & { ctx: AirbagContext; cranker: TransactionSigner; rk: RungKeys; claims: Address[]; rungAlt?: AddressesByLookupTableAddress; claimsAlt?: AddressesByLookupTableAddress; perTx?: number },
): AirbagTransactionMessage[] {
  const per = Math.min(i.perTx ?? (i.claimsAlt ? 40 : 10), MAX_EXPIRE_CLAIMS_PER_TX);
  const out: AirbagTransactionMessage[] = [];
  for (let k = 0; k < i.claims.length; k += per) {
    const part = i.claims.slice(k, k + per);
    out.push(msg(i.cranker, [expireBatchIx(i.ctx, i.cranker, i.rk, part)], CU.expireBase + CU.expirePerClaim * part.length, i, { ...(i.rungAlt ?? {}), ...(i.claimsAlt ?? {}) }));
  }
  return out;
}

/** `settle_rungs` for every rung of a fixing (≤ 25 per transaction, the heap bound). */
export function settleRungsTxs(
  i: TxCommon & { ctx: AirbagContext; payer: TransactionSigner; fixing: Address; rungs: Pick<RungKeys, 'rung' | 'market'>[]; fallback?: boolean; alt?: AddressesByLookupTableAddress },
): AirbagTransactionMessage[] {
  const out: AirbagTransactionMessage[] = [];
  const parts = i.rungs.length ? i.rungs : [];
  if (!parts.length) return [msg(i.payer, [settleRungsIx(i.ctx, i.fixing, [], i.fallback)], CU.settleBase, i, i.alt)];
  for (let k = 0; k < parts.length; k += MAX_SETTLE_RUNGS_PER_TX) {
    const part = parts.slice(k, k + MAX_SETTLE_RUNGS_PER_TX);
    out.push(msg(i.payer, [settleRungsIx(i.ctx, i.fixing, part, i.fallback)], CU.settleBase + CU.settlePerRung * part.length, i, i.alt));
  }
  return out;
}
