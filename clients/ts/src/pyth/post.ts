/**
 * Posting a signed print as a Full `PriceUpdateV2` in one instruction:
 * `post_update_atomic` on the Pro-compatible receiver rec2HHDD (99,274 CU,
 * spikes/oracles/NOTES.md §5e). Never post through rec5EKMG atomic: it records
 * Partial{3}, which our programs refuse (NOTES §0.2–0.3; PLAN "Oracles").
 *
 * Accounts (pyth-crosschain @ de5612d4 `pyth-solana-receiver/src/lib.rs`,
 * struct PostUpdateAtomic; tests/litesvm/src/pyth.rs): payer (w, s), guardian set
 * PDA `["GuardianSet", index BE]` of the receiver's Wormhole receiver, config PDA
 * `["config"]`, treasury PDA `["treasury", [id]]` (w), price update (w, s: a fresh
 * keypair), system program, write authority (s).
 */
import { AccountRole, type AccountMeta, type Address, type Instruction, type TransactionSigner } from '@solana/kit';

import { PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO, PYTH_WORMHOLE_CORE, PYTH_WORMHOLE_PRO, SYSTEM_PROGRAM } from '../constants.js';
import { pda } from '../pda.js';
import { type SignedPrint, encodePostUpdateAtomicData, vaaGuardianSetIndex } from './wire.js';

function signer(s: TransactionSigner, writable: boolean): AccountMeta {
  return { address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s } as AccountMeta;
}

export interface PostUpdateAtomicInput {
  payer: TransactionSigner;
  /** A fresh keypair: the new PriceUpdateV2 account. */
  priceUpdate: TransactionSigner;
  /** Can later reclaim the rent; for push-style proofs it is also the prover-bounty destination check. */
  writeAuthority: TransactionSigner;
  print: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>;
  /** Default rec2HHDD (records Full). rec5EKMG needs `allowPartial`. */
  receiver?: Address;
  allowPartial?: boolean;
  treasuryId?: number;
}

export async function postUpdateAtomicIx(i: PostUpdateAtomicInput): Promise<Instruction> {
  const receiver = i.receiver ?? PYTH_RECEIVER_PRO;
  if (receiver === PYTH_RECEIVER_CORE && !i.allowPartial) {
    throw new Error('rec5EKMG post_update_atomic records Partial{3}; post through rec2HHDD for a Full print');
  }
  const wormhole = receiver === PYTH_RECEIVER_CORE ? PYTH_WORMHOLE_CORE : PYTH_WORMHOLE_PRO;
  const gsi = new Uint8Array(4);
  new DataView(gsi.buffer).setUint32(0, vaaGuardianSetIndex(i.print.vaa), false);
  const treasuryId = i.treasuryId ?? 0;
  return {
    programAddress: receiver,
    accounts: [
      signer(i.payer, true),
      { address: await pda(wormhole, ['GuardianSet', gsi]), role: AccountRole.READONLY },
      { address: await pda(receiver, ['config']), role: AccountRole.READONLY },
      { address: await pda(receiver, ['treasury', Uint8Array.of(treasuryId)]), role: AccountRole.WRITABLE },
      signer(i.priceUpdate, true),
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      signer(i.writeAuthority, false),
    ],
    data: encodePostUpdateAtomicData(i.print, treasuryId),
  };
}
