// Lookup-table readiness against the ROOTED slot (docs/QA-p1.md §6.1): the leader
// resolves tables on the root bank, so a table extended at slot S is usable only once
// S is finalized. A table still warming up must neither be offered to a transaction
// nor be created a second time.
import { generateKeyPairSigner } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import { AltManager } from '../src/kit/alts.js';
import { Logger, MemorySink } from '../src/kit/log.js';
import { Sender } from '../src/kit/sender.js';
import { Store } from '../src/kit/store.js';
import { MockChain } from './support/mockChain.js';

class LaggingChain extends MockChain {
  rootLag = 31n;
  async recentSlot(): Promise<bigint> {
    return this.slotN - this.rootLag;
  }
}

describe('AltManager readiness', () => {
  it('waits for the root, then reuses the same table (never a duplicate)', async () => {
    const chain = new LaggingChain();
    const store = new Store(':memory:');
    const log = new Logger('t', 'error', new MemorySink());
    const sender = new Sender(chain, store, log, { dryRun: false, guard: { cluster: 'localnet', envCluster: undefined, realFundsFlag: false, dryRun: false }, keeper: 't' });
    const authority = await generateKeyPairSigner();
    const alts = new AltManager(chain, store, sender, log, authority);
    const addrs = await Promise.all(Array.from({ length: 5 }, async () => (await generateKeyPairSigner()).address));
    const lifetime = async () => ({ blockhash: '11111111111111111111111111111111' as never, lastValidBlockHeight: 1n << 40n });

    expect(await alts.ensure('rung:x', addrs, lifetime)).toBeUndefined(); // created, not usable yet
    const created = chain.sent.length;
    expect(created).toBeGreaterThan(0);
    // ticks while the extension is not rooted: not offered, and not created again
    for (let i = 0; i < 5; i++) {
      await alts.refreshRoot();
      expect(Object.keys(alts.covering(addrs))).toHaveLength(0);
      expect(await alts.ensure('rung:x', addrs, lifetime)).toBeUndefined();
    }
    expect(chain.sent.length).toBe(created);
    // once the root passes the extension slot the table is offered
    chain.slotN += 40n;
    await alts.refreshRoot();
    const t = await alts.ensure('rung:x', addrs, lifetime);
    expect(t?.addresses).toEqual(addrs);
    expect(Object.keys(alts.covering(addrs))).toEqual([t!.address]);
    expect(chain.sent.length).toBe(created);
    // `null` ignores readiness, an explicit slot overrides the root
    expect(alts.containing(addrs, null)?.address).toBe(t!.address);
    expect(alts.containing(addrs, 0n)).toBeUndefined();
  });
});
