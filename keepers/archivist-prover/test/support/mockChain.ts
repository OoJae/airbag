/**
 * In-memory `Chain` for unit tests: accounts in a map, getProgramAccounts with
 * owner + memcmp/dataSize filters, a settable clock, and a `send` that records the
 * transaction (and optionally applies a test-defined effect).
 */
import type { Address, Blockhash } from '@solana/kit';
import type { Lifetime, SignedWire } from '@airbag/sdk';

import type { AccountInfo, Chain, GpaFilter, SendOptions, SendResult } from '../../src/kit/chain.js';

export interface MockAccount {
  owner: Address;
  data: Uint8Array;
  lamports?: bigint;
}

export class MockChain implements Chain {
  readonly kind = 'mock' as const;
  readonly accounts = new Map<string, MockAccount>();
  readonly sent: SignedWire[] = [];
  nowTs: bigint;
  slotN = 1_000n;
  genesis = 'LocalGenesis1111111111111111111111111111111';
  gpaCalls = 0;
  /** Return a failure for a send (test hook). */
  onSend?: (w: SignedWire) => Partial<SendResult> | undefined;

  constructor(now = 1_800_000_000n) {
    this.nowTs = now;
  }

  set(addr: Address, owner: Address, data: Uint8Array, lamports = 1_000_000n): void {
    this.accounts.set(addr, { owner, data, lamports });
  }

  async getAccounts(addrs: Address[]): Promise<AccountInfo[]> {
    return addrs.map((a) => {
      const x = this.accounts.get(a);
      return x ? { address: a, exists: true, data: x.data, owner: x.owner, lamports: x.lamports } : { address: a, exists: false, data: new Uint8Array() };
    });
  }

  async getProgramAccounts(program: Address, filters: GpaFilter[]): Promise<AccountInfo[]> {
    this.gpaCalls++;
    const out: AccountInfo[] = [];
    for (const [a, x] of this.accounts) {
      if (x.owner !== program) continue;
      const ok = filters.every((f) => {
        if (f.dataSize !== undefined) return x.data.length === f.dataSize;
        if (f.memcmp) return f.memcmp.bytes.every((b, i) => x.data[f.memcmp!.offset + i] === b);
        return true;
      });
      if (ok) out.push({ address: a as Address, exists: true, data: x.data, owner: x.owner, lamports: x.lamports });
    }
    return out;
  }

  async now(): Promise<bigint> {
    return this.nowTs;
  }
  async slot(): Promise<bigint> {
    return this.slotN;
  }
  async latestBlockhash(): Promise<Lifetime> {
    return { blockhash: '11111111111111111111111111111111' as Blockhash, lastValidBlockHeight: 1n << 40n };
  }
  async genesisHash(): Promise<string> {
    return this.genesis;
  }
  async balance(_addr?: Address): Promise<bigint> {
    return 5_000_000_000n;
  }
  async send(w: SignedWire, _o?: SendOptions): Promise<SendResult> {
    this.sent.push(w);
    this.slotN += 1n;
    const r = this.onSend?.(w);
    return { signature: w.signature, ok: true, slot: this.slotN, logs: [], ...(r ?? {}) };
  }
}
