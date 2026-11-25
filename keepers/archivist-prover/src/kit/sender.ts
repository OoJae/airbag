/**
 * Plans, signs and sends keeper transactions.
 *
 * - Dry run: every planned transaction is signed (with the real or a throwaway
 *   key, so the size is exact), checked against the 1,232-byte packet limit and
 *   printed; nothing is sent.
 * - Live: the real-funds guard runs once (genesis hash vs configured cluster),
 *   then each transaction is sent with preflight, confirmed, and recorded in the
 *   store under its `ref`. A `ref` already confirmed is never re-sent; one still
 *   in flight is not re-sent until its blockhash has expired; a failed one is
 *   retried only after a back-off.
 */
import { type Address, type Instruction, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit';
import { type AirbagTransactionMessage, type Lifetime, PACKET_DATA_SIZE, signAndEncode, transactionSize } from '@airbag/sdk';

import type { Chain, SendResult } from './chain.js';
import { type ActGuardInput, assertGenesisMatches, assertMayAct } from './cluster.js';
import { type Logger, errorMessage } from './log.js';
import type { Counter } from './metrics.js';
import type { Store } from './store.js';

export interface PlannedTx {
  /** Idempotency key: one logical action (e.g. `prove:<claim>:<publish_time>`). */
  ref: string;
  kind: string;
  label: string;
  msg: AirbagTransactionMessage;
  /** Re-send a failed `ref` only after this many seconds (default 20). */
  retryAfterS?: number;
}

export interface SendOutcome {
  ref: string;
  label: string;
  status: 'confirmed' | 'failed' | 'dry' | 'skipped';
  signature?: string;
  size: number;
  result?: SendResult;
  reason?: string;
  /** The SetComputeUnitLimit of the transaction (priority fees are charged on it). */
  cuLimit?: number;
  /** Lamports the transaction pays if it lands: 5,000 per signature + the priority fee. */
  feeEstimate?: number;
  /** Did it reach a block (a landed failure still pays its fee; a refused preflight pays nothing)? */
  landed?: boolean;
}

export interface TxDescription {
  label: string;
  kind: string;
  ref: string;
  size: number;
  fitsPacket: boolean;
  feePayer: string;
  computeUnitLimit?: number;
  /** SetComputeUnitPrice, micro-lamports per CU. */
  computeUnitPrice?: number;
  signers: number;
  /** 5,000 lamports per signature + ⌈limit × price / 10⁶⌉ (the fee if it lands). */
  feeEstimate: number;
  lookupTables: number;
  lookupTableAddresses: string[];
  instructions: { program: string; accounts: number; dataBytes: number }[];
}

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

function cuLimit(ixs: readonly Instruction[]): number | undefined {
  for (const ix of ixs) {
    if (ix.programAddress === COMPUTE_BUDGET && ix.data && ix.data[0] === 2) {
      return new DataView(ix.data.buffer, ix.data.byteOffset).getUint32(1, true);
    }
  }
  return undefined;
}

function cuPrice(ixs: readonly Instruction[]): number | undefined {
  for (const ix of ixs) {
    if (ix.programAddress === COMPUTE_BUDGET && ix.data && ix.data[0] === 3) {
      return Number(new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(1, true));
    }
  }
  return undefined;
}

/** Lamports per signature (the base fee). */
export const LAMPORTS_PER_SIGNATURE = 5_000;

/** A printable summary of a planned transaction (dry runs, logs). */
export function describeTx(p: PlannedTx): TxDescription {
  const m = p.msg as unknown as { instructions: Instruction[]; feePayer: { address: Address }; addressTableLookups?: unknown[] };
  const size = transactionSize(p.msg);
  const ixs = m.instructions;
  const alts = new Set<string>();
  const signers = new Set<string>([m.feePayer.address]);
  for (const ix of ixs) {
    for (const a of ix.accounts ?? []) {
      if ('lookupTableAddress' in a) alts.add(String((a as { lookupTableAddress: string }).lookupTableAddress));
      // AccountRole: 2 = readonly signer, 3 = writable signer (signers are never looked up)
      else if ((a as { role: number }).role >= 2) signers.add(String((a as { address: string }).address));
    }
  }
  const limit = cuLimit(ixs);
  const price = cuPrice(ixs);
  const priority = price && limit ? Math.ceil((limit * price) / 1e6) : 0;
  return {
    label: p.label,
    kind: p.kind,
    ref: p.ref,
    size,
    fitsPacket: size <= PACKET_DATA_SIZE,
    feePayer: m.feePayer.address,
    computeUnitLimit: limit,
    computeUnitPrice: price,
    signers: signers.size,
    feeEstimate: signers.size * LAMPORTS_PER_SIGNATURE + priority,
    lookupTables: alts.size,
    lookupTableAddresses: [...alts],
    instructions: ixs.filter((ix) => ix.programAddress !== COMPUTE_BUDGET).map((ix) => ({ program: ix.programAddress, accounts: ix.accounts?.length ?? 0, dataBytes: ix.data?.length ?? 0 })),
  };
}

export interface SenderOptions {
  dryRun: boolean;
  guard: ActGuardInput & { cluster: ActGuardInput['cluster'] };
  /** Print dry-run plans to stdout as readable blocks (CLI); tests turn it off. */
  printPlans?: boolean;
  txCounter?: Counter;
  keeper: string;
  /** A fresh blockhash is stamped on every message right before it is signed (plans may be built well before). */
  lifetime?: () => Promise<Lifetime>;
}

export class Sender {
  private genesisChecked = false;
  readonly planned: TxDescription[] = [];
  /** Every transaction handed to `send` (dry or live), for status pages and tests. */
  readonly history: PlannedTx[] = [];
  /** The outcome of every live send (bounded), for status pages and tests. */
  readonly outcomes: SendOutcome[] = [];

  constructor(
    private readonly chain: Chain,
    private readonly store: Store,
    private readonly log: Logger,
    private readonly o: SenderOptions,
  ) {
    assertMayAct(o.guard);
  }

  get dryRun(): boolean {
    return this.o.dryRun;
  }

  private async guardOnce(): Promise<void> {
    if (this.genesisChecked || this.o.dryRun) return;
    if (this.chain.genesisHash) assertGenesisMatches(this.o.guard.cluster, await this.chain.genesisHash(), this.o.guard);
    this.genesisChecked = true;
  }

  /** Is `ref` done or in flight (so it must not be sent again now)? */
  blocked(ref: string, nowMs = Date.now(), retryAfterS = 20): string | undefined {
    const t = this.store.lastTx(ref);
    if (!t) return undefined;
    if (t.status === 'confirmed') return 'already confirmed';
    if (t.status === 'sent' && nowMs - t.updated_at < 90_000) return 'in flight';
    if (t.status === 'failed' && nowMs - t.updated_at < retryAfterS * 1000) return `failed ${Math.round((nowMs - t.updated_at) / 1000)} s ago`;
    return undefined;
  }

  async send(p: PlannedTx): Promise<SendOutcome> {
    this.history.push(p);
    if (this.history.length > 500) this.history.splice(0, this.history.length - 500);
    const desc = describeTx(p);
    if (!desc.fitsPacket) {
      this.log.error('transaction too large', { ...desc });
      return { ref: p.ref, label: p.label, status: 'failed', size: desc.size, reason: `size ${desc.size} > ${PACKET_DATA_SIZE}` };
    }
    if (this.o.dryRun) {
      this.planned.push(desc);
      this.log.info('dry-run: planned transaction', { ...desc });
      if (this.o.printPlans) printPlan(desc);
      this.o.txCounter?.inc({ keeper: this.o.keeper, kind: p.kind, result: 'dry' });
      return { ref: p.ref, label: p.label, status: 'dry', size: desc.size, cuLimit: desc.computeUnitLimit, feeEstimate: desc.feeEstimate };
    }
    const why = this.blocked(p.ref, Date.now(), p.retryAfterS);
    if (why) {
      this.log.debug('skip: ' + why, { ref: p.ref, label: p.label });
      return { ref: p.ref, label: p.label, status: 'skipped', size: desc.size, reason: why };
    }
    await this.guardOnce();
    const msg = this.o.lifetime ? (setTransactionMessageLifetimeUsingBlockhash(await this.o.lifetime(), p.msg) as AirbagTransactionMessage) : p.msg;
    const lastValid = (msg as unknown as { lifetimeConstraint?: { lastValidBlockHeight?: bigint } }).lifetimeConstraint?.lastValidBlockHeight;
    let wire;
    try {
      wire = await signAndEncode(msg);
    } catch (e) {
      this.log.error('sign failed', { ref: p.ref, label: p.label, error: errorMessage(e) });
      return { ref: p.ref, label: p.label, status: 'failed', size: desc.size, reason: errorMessage(e) };
    }
    const id = this.store.insertTx({ ref: p.ref, kind: p.kind, label: p.label, signature: wire.signature, status: 'sent', size: wire.size, lastValid, alts: desc.lookupTableAddresses });
    let r: SendResult;
    try {
      r = await this.chain.send(wire, { lastValidBlockHeight: lastValid });
    } catch (e) {
      r = { signature: wire.signature, ok: false, err: errorMessage(e) };
    }
    // a transaction that reached a block pays its fee even when it failed; a refused preflight pays nothing
    const landed = r.ok || r.slot !== undefined;
    const fee = r.fee ?? (landed ? BigInt(desc.feeEstimate) : 0n);
    this.store.updateTx(id, { status: r.ok ? 'confirmed' : 'failed', err: r.err ?? null, customCode: r.customCode ?? null, cu: r.cu ?? null, slot: r.slot ?? null, fee });
    this.o.txCounter?.inc({ keeper: this.o.keeper, kind: p.kind, result: r.ok ? 'ok' : 'error' });
    const outcome: SendOutcome = { ref: p.ref, label: p.label, status: r.ok ? 'confirmed' : 'failed', signature: r.signature, size: wire.size, result: r, cuLimit: desc.computeUnitLimit, feeEstimate: desc.feeEstimate, landed };
    this.outcomes.push(outcome);
    if (this.outcomes.length > 500) this.outcomes.splice(0, this.outcomes.length - 500);
    if (r.ok) this.log.info('tx confirmed', { ref: p.ref, label: p.label, signature: r.signature, slot: r.slot, cu: r.cu, size: wire.size });
    else this.log.warn('tx failed', { ref: p.ref, label: p.label, signature: r.signature, err: r.err, customCode: r.customCode, failedProgram: r.failedProgram, logs: r.logs?.slice(-12) });
    return outcome;
  }

  /** Sends in order; stops at the first failure when `stopOnFailure`. */
  async sendAll(ps: PlannedTx[], stopOnFailure = true): Promise<SendOutcome[]> {
    const out: SendOutcome[] = [];
    for (const p of ps) {
      const o = await this.send(p);
      out.push(o);
      if (stopOnFailure && o.status === 'failed') break;
    }
    return out;
  }
}

function printPlan(d: TxDescription): void {
  const lines = [
    `── planned: ${d.label}  [${d.kind}]  ref=${d.ref}`,
    `   size ${d.size} B (limit ${PACKET_DATA_SIZE})  CU limit ${d.computeUnitLimit ?? 'default'}  lookup tables ${d.lookupTables}  fee payer ${d.feePayer}`,
    ...d.instructions.map((ix, i) => `   ${i + 1}. ${ix.program}  accounts ${ix.accounts}  data ${ix.dataBytes} B`),
  ];
  process.stdout.write(lines.join('\n') + '\n');
}
