// A ChainSource over recorded transactions: serves getSignaturesForAddress /
// getTransaction / getMultipleAccounts exactly as an RPC node would at a chosen head
// slot, so the indexer can be replayed through history, interrupted, and restarted.
import { readFileSync } from 'node:fs';

import type { AccountInfo, ChainSource, RpcTransaction, SignatureInfo } from '../src/types.js';

export interface VmFixture {
  about: string;
  ids: { rungs: string; vault: string; claims: string };
  usdcMint: string;
  head: { slot: number; time: number };
  team: string[];
  actors: Record<string, string>;
  rungs: { label: string; class: string; rung: string; market: string; fixing: string; escrow: string; inventory: string; barrierE8: string; endTs: string; marketId: string; asset: number; direction: number; seedPriceBps: number }[];
  claims: { label: string; claim: string; owner: string; rung: string; cover: string; finalAccount: { owner: string; lamports: number; data: string } | null }[];
  finalAccounts: Record<string, { owner: string; lamports: number; data: string } | null>;
  transactions: { label: string; tx: RpcTransaction }[];
  accountDeltas: { slot: number; changed: Record<string, { owner: string; lamports: number; data: string } | null> }[];
}

export const FIXTURE = new URL('./fixtures/vm_lifecycle.json', import.meta.url);
export const MAINNET = (name: string) => new URL(`../../clients/ts/test/fixtures/mainnet/${name}`, import.meta.url);

export function loadFixture(): VmFixture {
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as VmFixture;
}

export function loadMainnetTx(name: string): RpcTransaction {
  return JSON.parse(readFileSync(MAINNET(name), 'utf8')) as RpcTransaction;
}

const keysOf = (t: RpcTransaction) => [
  ...t.transaction.message.accountKeys,
  ...(t.meta?.loadedAddresses?.writable ?? []),
  ...(t.meta?.loadedAddresses?.readonly ?? []),
];

export class FixtureChain implements ChainSource {
  readonly txs: { signature: string; slot: number; index: number; tx: RpcTransaction; keys: Set<string> }[] = [];
  readonly deltas: VmFixture['accountDeltas'];
  head: number;
  calls: Record<string, number> = {};
  /** Fault injection: throw on the next n calls of a method. */
  failNext: Record<string, number> = {};
  /** getTransaction returns null this many times for a signature (not yet available on the node). */
  nullTimes = new Map<string, number>();

  constructor(txs: RpcTransaction[], deltas: VmFixture['accountDeltas'] = [], head = Number.MAX_SAFE_INTEGER) {
    for (const tx of txs) this.add(tx);
    this.deltas = deltas;
    this.head = head;
  }

  static fromFixture(f: VmFixture, head = f.head.slot): FixtureChain {
    return new FixtureChain(
      f.transactions.map((t) => t.tx),
      f.accountDeltas,
      head,
    );
  }

  add(tx: RpcTransaction): void {
    this.txs.push({ signature: tx.transaction.signatures[0], slot: Number(tx.slot), index: tx.transactionIndex ?? 0, tx, keys: new Set(keysOf(tx)) });
    this.txs.sort((a, b) => a.slot - b.slot || a.index - b.index);
  }

  private hit(method: string) {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
    if ((this.failNext[method] ?? 0) > 0) {
      this.failNext[method]--;
      throw new Error(`injected ${method} failure`);
    }
  }

  async getSlot(): Promise<number> {
    this.hit('getSlot');
    return Math.min(this.head, Math.max(0, ...this.txs.map((t) => t.slot), ...this.deltas.map((d) => d.slot)));
  }

  async getSignaturesForAddress(address: string, o: { before?: string; until?: string; limit?: number }): Promise<SignatureInfo[]> {
    this.hit('getSignaturesForAddress');
    const newestFirst = this.txs.filter((t) => t.slot <= this.head && t.keys.has(address)).reverse();
    let start = 0;
    if (o.before) {
      const i = newestFirst.findIndex((t) => t.signature === o.before);
      start = i < 0 ? newestFirst.length : i + 1;
    }
    const out: SignatureInfo[] = [];
    for (let i = start; i < newestFirst.length && out.length < (o.limit ?? 1000); i++) {
      const t = newestFirst[i];
      if (o.until && t.signature === o.until) break;
      out.push({ signature: t.signature, slot: t.slot, err: t.tx.meta?.err ?? null, blockTime: t.tx.blockTime, confirmationStatus: 'confirmed' });
    }
    return out;
  }

  async getTransaction(signature: string): Promise<RpcTransaction | null> {
    this.hit('getTransaction');
    const n = this.nullTimes.get(signature) ?? 0;
    if (n > 0) {
      this.nullTimes.set(signature, n - 1);
      return null;
    }
    const t = this.txs.find((x) => x.signature === signature && x.slot <= this.head);
    return t ? (JSON.parse(JSON.stringify(t.tx)) as RpcTransaction) : null;
  }

  async getMultipleAccounts(addresses: string[]): Promise<{ slot: number; accounts: (AccountInfo | null)[] }> {
    this.hit('getMultipleAccounts');
    const state = new Map<string, { owner: string; lamports: number; data: string } | null>();
    let slot = 0;
    for (const d of this.deltas) {
      if (d.slot > this.head) break;
      slot = d.slot;
      for (const [a, v] of Object.entries(d.changed)) state.set(a, v);
    }
    return {
      slot: Math.max(slot, Math.min(this.head, this.txs.at(-1)?.slot ?? 0)),
      accounts: addresses.map((a) => {
        const v = state.get(a);
        return v ? { owner: v.owner, lamports: v.lamports, data: Uint8Array.from(Buffer.from(v.data, 'base64')) } : null;
      }),
    };
  }
}
