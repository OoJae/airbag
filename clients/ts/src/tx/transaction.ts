/**
 * v0 transaction assembly: compute-budget instructions, address lookup tables,
 * signing, wire encoding and the 1,232-byte packet check (LiteSVM does not
 * enforce it, so the VM suite checks every transaction it sends, CU_TABLE §0;
 * these helpers do the same before anything is sent).
 */
import {
  type AddressesByLookupTableAddress,
  type Blockhash,
  type Instruction,
  type TransactionSigner,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit';
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget';

import { PACKET_DATA_SIZE } from '../constants.js';

export interface Lifetime {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

export interface BuildTxOptions {
  feePayer: TransactionSigner;
  lifetime: Lifetime;
  instructions: Instruction[];
  /** SetComputeUnitLimit; omitted = none (the runtime default of 200K per instruction). */
  computeUnitLimit?: number;
  /** SetComputeUnitPrice in micro-lamports per CU. */
  computeUnitPriceMicroLamports?: bigint;
  /** ALT address → its addresses (as fetched or as just created). */
  lookupTables?: AddressesByLookupTableAddress;
}

/** Compute-budget instructions to put first in a transaction. */
export function computeBudgetIxs(limit?: number, priceMicroLamports?: bigint): Instruction[] {
  const out: Instruction[] = [];
  if (limit !== undefined) out.push(getSetComputeUnitLimitInstruction({ units: limit }));
  if (priceMicroLamports !== undefined && priceMicroLamports > 0n) out.push(getSetComputeUnitPriceInstruction({ microLamports: priceMicroLamports }));
  return out;
}

/** A v0 transaction message, compressed with the given lookup tables. */
export function buildV0Message(o: BuildTxOptions) {
  const ixs = [...computeBudgetIxs(o.computeUnitLimit, o.computeUnitPriceMicroLamports), ...o.instructions];
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(o.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(o.lifetime, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  return o.lookupTables && Object.keys(o.lookupTables).length
    ? compressTransactionMessageUsingAddressLookupTables(msg, o.lookupTables)
    : msg;
}

export type AirbagTransactionMessage = ReturnType<typeof buildV0Message>;

/** Wire size of the message once signed (signatures counted as 64 zero bytes each). */
export function transactionSize(msg: AirbagTransactionMessage): number {
  return getTransactionEncoder().encode(compileTransaction(msg)).length;
}

export function fitsPacket(msg: AirbagTransactionMessage): boolean {
  return transactionSize(msg) <= PACKET_DATA_SIZE;
}

export interface SignedWire {
  signature: string;
  base64: string;
  bytes: Uint8Array;
  size: number;
}

/** Signs with every signer attached to the message and encodes it for `sendTransaction`. */
export async function signAndEncode(msg: AirbagTransactionMessage, opts: { allowOversize?: boolean } = {}): Promise<SignedWire> {
  const tx = await signTransactionMessageWithSigners(msg);
  const bytes = new Uint8Array(getTransactionEncoder().encode(tx));
  if (!opts.allowOversize && bytes.length > PACKET_DATA_SIZE) {
    throw new Error(`transaction is ${bytes.length} B, above the ${PACKET_DATA_SIZE} B packet limit`);
  }
  return {
    signature: getSignatureFromTransaction(tx),
    base64: getBase64EncodedWireTransaction(tx),
    bytes,
    size: bytes.length,
  };
}
