/**
 * The few System, SPL Token and Metaplex instructions the devnet set-up needs, built
 * by hand where no client package is in the workspace (the CLI depends only on Kit and
 * @solana-program/token). Every encoder is checked in test/devnet.test.ts and every
 * one runs in the rehearsal (`airbag devnet rehearse`) against the real programs.
 */
import { AccountRole, type Address, type Instruction, type TransactionSigner, getAddressEncoder } from '@solana/kit';
import { getCreateAssociatedTokenIdempotentInstructionAsync, getInitializeMint2Instruction, getMintSize, getMintToInstruction } from '@solana-program/token';
import { SYSTEM_PROGRAM, TOKEN_METADATA_PROGRAM, TOKEN_PROGRAM, ata, metadataPda } from '@airbag/sdk';

/** Rent-exempt minimum on Solana today (`(len + 128) × 6,960` lamports). */
export const rentExemptLamports = (len: number): bigint => BigInt(len + 128) * 6_960n;

const signerMeta = (s: TransactionSigner, writable = true) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s });

/** System `Transfer` (index 2). */
export function transferSolIx(from: TransactionSigner, to: Address, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const v = new DataView(data.buffer);
  v.setUint32(0, 2, true);
  v.setBigUint64(4, lamports, true);
  return { programAddress: SYSTEM_PROGRAM, accounts: [signerMeta(from), { address: to, role: AccountRole.WRITABLE }], data };
}

/** System `CreateAccount` (index 0). */
export function createAccountIx(payer: TransactionSigner, account: TransactionSigner, lamports: bigint, space: number, owner: Address): Instruction {
  const data = new Uint8Array(52);
  const v = new DataView(data.buffer);
  v.setUint32(0, 0, true);
  v.setBigUint64(4, lamports, true);
  v.setBigUint64(12, BigInt(space), true);
  data.set(getAddressEncoder().encode(owner) as Uint8Array, 20);
  return { programAddress: SYSTEM_PROGRAM, accounts: [signerMeta(payer), signerMeta(account)], data };
}

/** createAccount + InitializeMint2 (no freeze authority). */
export function createMintIxs(payer: TransactionSigner, mint: TransactionSigner, mintAuthority: Address, decimals: number): Instruction[] {
  const space = getMintSize();
  return [createAccountIx(payer, mint, rentExemptLamports(space), space, TOKEN_PROGRAM), getInitializeMint2Instruction({ mint: mint.address, decimals, mintAuthority, freezeAuthority: null })];
}

export async function createAtaIx(payer: TransactionSigner, owner: Address, mint: Address): Promise<Instruction> {
  return getCreateAssociatedTokenIdempotentInstructionAsync({ payer, owner, mint, ata: await ata(owner, mint) });
}

export async function mintToIx(mint: Address, owner: Address, authority: TransactionSigner, amount: bigint): Promise<Instruction> {
  return getMintToInstruction({ mint, token: await ata(owner, mint), mintAuthority: authority, amount });
}

function borshString(s: string): number[] {
  const b = new TextEncoder().encode(s);
  return [b.length & 255, (b.length >> 8) & 255, 0, 0, ...b];
}

/**
 * Metaplex Token Metadata `CreateMetadataAccountV3` (discriminator 33) so wallets show
 * the test token's name and symbol: DataV2 { name, symbol, uri, seller_fee_basis_points,
 * creators: None, collection: None, uses: None }, is_mutable, collection_details: None.
 * Accounts: metadata (w), mint, mint authority (s), payer (s, w), update authority (s),
 * system program, rent (optional, omitted).
 */
export async function createMetadataIx(payer: TransactionSigner, mint: Address, mintAuthority: TransactionSigner, meta: { name: string; symbol: string; uri?: string }): Promise<Instruction> {
  if (new TextEncoder().encode(meta.name).length > 32 || new TextEncoder().encode(meta.symbol).length > 10) throw new Error('metadata name ≤ 32 B, symbol ≤ 10 B');
  const data = Uint8Array.from([33, ...borshString(meta.name), ...borshString(meta.symbol), ...borshString(meta.uri ?? ''), 0, 0, 0, 0, 0, 1, 0]);
  return {
    programAddress: TOKEN_METADATA_PROGRAM,
    accounts: [
      { address: await metadataPda(mint), role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      signerMeta(mintAuthority, false),
      signerMeta(payer),
      signerMeta(mintAuthority, false),
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ],
    data,
  };
}
