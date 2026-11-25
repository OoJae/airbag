/**
 * How `airbag mainnet` runs a step: one transaction of one role.
 *
 * - The role has a local key (the deployer; a local admin or guardian in the rehearsal):
 *   dry run → built, signed, sized and with `--simulate` simulated (read-only), never
 *   sent; send → sent with the priority fee and re-broadcast until confirmed.
 * - The role is an external address (the Squads admin vault): the instructions are
 *   built with that address as a non-signing placeholder and written, in order, as one
 *   proposal file each under `<out>/squads/` (the instructions as JSON, and an unsigned
 *   legacy transaction with the vault as fee payer, base58 and base64, for an importer).
 *   With `--simulate` the step is also simulated (signatures not verified, the deployer
 *   paying the fee). Nothing is sent for it; the owner proposes, approves and executes
 *   it in Squads, in the file order, then re-runs the command.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Address,
  type Instruction,
  type KeyPairSigner,
  type TransactionSigner,
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { signAndEncode, simpleTx } from '@airbag/sdk';
import type { RpcChain } from '@airbag/archivist-prover/kit';

import type { TxRecord } from '../localnet/bootstrap.js';

export type StepRole = 'deployer' | 'admin' | 'guardian';

export interface StepRecord extends TxRecord {
  role: StepRole;
  /** sent | planned (dry run) | squads (written for the Squads vault to propose). */
  mode: 'sent' | 'planned' | 'squads';
  /** The proposal file (Squads steps). */
  file?: string;
}

export interface SquadsProposal {
  n: number;
  label: string;
  vault: Address;
  instructions: { programId: Address; accounts: { pubkey: Address; isSigner: boolean; isWritable: boolean }[]; dataBase64: string }[];
  /** Unsigned legacy transaction, fee payer = the vault, for a Squads importer (blockhash is a placeholder the importer replaces). */
  transactionBase58: string;
  transactionBase64: string;
  size: number;
}

export interface RunnerOptions {
  chain: RpcChain;
  /** Send (true) or plan (false). */
  send: boolean;
  simulate: boolean;
  priorityFee: bigint;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  deployer: KeyPairSigner;
  /** Local keys of the admin / guardian, when they are keys and not external addresses. */
  local: Partial<Record<'admin' | 'guardian', KeyPairSigner>>;
  /** Addresses of the admin / guardian (external or local). */
  addresses: Partial<Record<'admin' | 'guardian', Address>>;
  /** Where Squads proposals go (`<dir>/squads`). */
  outDir: string;
}

const isWritable = (r: AccountRole) => r === AccountRole.WRITABLE || r === AccountRole.WRITABLE_SIGNER;
const isSigner = (r: AccountRole) => r === AccountRole.READONLY_SIGNER || r === AccountRole.WRITABLE_SIGNER;

export function proposalOf(n: number, label: string, vault: Address, ixs: Instruction[], blockhash: { blockhash: string; lastValidBlockHeight: bigint }): SquadsProposal {
  const msg = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(vault), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash as never, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
  return {
    n,
    label,
    vault,
    instructions: ixs.map((ix) => ({
      programId: ix.programAddress,
      accounts: (ix.accounts ?? []).map((a) => ({ pubkey: a.address, isSigner: isSigner(a.role), isWritable: isWritable(a.role) })),
      dataBase64: Buffer.from(ix.data ?? new Uint8Array()).toString('base64'),
    })),
    transactionBase58: getBase58Decoder().decode(bytes),
    transactionBase64: Buffer.from(bytes).toString('base64'),
    size: bytes.length,
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);

export class Runner {
  readonly records: StepRecord[] = [];
  readonly proposals: SquadsProposal[] = [];
  private squadsDir?: string;

  constructor(readonly o: RunnerOptions) {}

  /** The signer to build a role's instructions with: its key, or a placeholder for an external address. */
  signer(role: StepRole): TransactionSigner {
    if (role === 'deployer') return this.o.deployer;
    const k = this.o.local[role];
    if (k) return k;
    const a = this.o.addresses[role];
    if (!a) throw new Error(`no ${role} address: record it in the manifest roles (\`airbag mainnet keys --${role} ADDR\`)`);
    return createNoopSigner(a);
  }

  /** True when the role signs through Squads (its steps are written, not sent). */
  external(role: StepRole): boolean {
    return role !== 'deployer' && !this.o.local[role];
  }

  async run(role: StepRole, ixs: Instruction[], label: string, cu = 200_000): Promise<StepRecord> {
    const { chain, log } = this.o;
    const lifetime = await chain.latestBlockhash();
    if (this.external(role)) {
      const vault = this.o.addresses[role as 'admin' | 'guardian']!;
      const p = proposalOf(this.proposals.length + 1, label, vault, ixs, lifetime);
      this.proposals.push(p);
      const rec: StepRecord = { label, signature: '', ok: true, size: p.size, planned: true, role, mode: 'squads', signers: [vault] };
      if (this.o.simulate) {
        const wire = await partialWire(this.o.deployer, ixs, cu, lifetime);
        const r = await chain.simulate!(wire);
        rec.ok = r.ok;
        rec.cu = r.cu;
        rec.err = r.err;
      }
      if (this.o.send) rec.file = this.write(p);
      log(`squads #${p.n} ${label}`, { vault, size: p.size, ...(this.o.simulate ? { simulated: rec.ok ? 'ok' : rec.err, cu: rec.cu } : {}), ...(rec.file ? { file: rec.file } : {}) });
      this.records.push(rec);
      return rec;
    }
    const payer = this.signer(role) as KeyPairSigner;
    const wire = await signAndEncode(simpleTx(payer, ixs, cu, { lifetime, computeUnitPriceMicroLamports: this.o.priorityFee || undefined }));
    const signers = [...new Set([payer.address, ...ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => isSigner(a.role)).map((a) => a.address))])];
    if (!this.o.send) {
      const rec: StepRecord = { label, signature: wire.signature, ok: true, size: wire.size, planned: true, signers, role, mode: 'planned' };
      if (this.o.simulate) {
        const r = await chain.simulate!(wire);
        rec.ok = r.ok;
        rec.cu = r.cu;
        rec.err = r.err;
      }
      log(`plan ${label}`, { role, size: wire.size, cuLimit: cu, signers, ...(this.o.simulate ? { simulated: rec.ok ? 'ok' : rec.err, cu: rec.cu } : {}) });
      this.records.push(rec);
      return rec;
    }
    const r = await chain.send(wire, { lastValidBlockHeight: lifetime.lastValidBlockHeight });
    const rec: StepRecord = { label, signature: r.signature, ok: r.ok, cu: r.cu, size: wire.size, err: r.err, signers, role, mode: 'sent' };
    log(r.ok ? `ok  ${label}` : `FAILED ${label}`, { signature: r.signature, cu: r.cu, size: wire.size, ...(r.ok ? {} : { err: r.err, logs: r.logs?.slice(-8) }) });
    this.records.push(rec);
    if (!r.ok) throw new Error(`${label} failed: ${r.err}\n${(r.logs ?? []).slice(-12).join('\n')}`);
    return rec;
  }

  private write(p: SquadsProposal): string {
    if (!this.squadsDir) {
      this.squadsDir = join(this.o.outDir, 'squads', new Date().toISOString().replace(/[:.]/g, '-'));
      mkdirSync(this.squadsDir, { recursive: true });
    }
    const f = join(this.squadsDir, `${String(p.n).padStart(2, '0')}-${slug(p.label)}.json`);
    writeFileSync(f, JSON.stringify(p, null, 1) + '\n');
    return f;
  }
}

/** Signed by the deployer only (fee payer); the external signer's slot stays empty (simulation does not verify signatures). */
async function partialWire(feePayer: KeyPairSigner, ixs: Instruction[], cu: number, lifetime: { blockhash: string; lastValidBlockHeight: bigint }) {
  const msg = simpleTx(feePayer, ixs, cu, { lifetime: lifetime as never });
  const tx = await partiallySignTransactionMessageWithSigners(msg);
  const bytes = new Uint8Array(getTransactionEncoder().encode(tx));
  return { signature: getSignatureFromTransaction(tx), base64: getBase64EncodedWireTransaction(tx), bytes, size: bytes.length };
}
