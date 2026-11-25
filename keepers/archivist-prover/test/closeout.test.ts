// Lookup-table close-out (kit/closeout.ts): the slot-hashes rule, when a rung's tables
// are no longer needed, and a full pass against a mock chain that enforces the ALT
// program's rules (a close before the deactivation slot has left SlotHashes is refused
// in preflight). Deactivation waits for the idle period and for in-flight transactions;
// the table leaves every lookup first; the close returns the rent to the owner wallet;
// a restart with an empty store resumes from the chain.
import { type Address, address, generateKeyPairSigner, getAddressDecoder, some } from '@solana/kit';
import { getAddressLookupTableEncoder } from '@solana-program/address-lookup-table';
import { describe, expect, it } from 'vitest';

import { ALT_PROGRAM, AltManager, RETIRED_CLOSED_OUT, U64_MAX } from '../src/kit/alts.js';
import { SYSVAR_SLOT_HASHES, decodeSlotHashes, encodeSlotHashes } from '../src/kit/chain.js';
import { AltCloseout, altStatus, rungStillNeeded } from '../src/kit/closeout.js';
import { Logger, MemorySink } from '../src/kit/log.js';
import { Registry } from '../src/kit/metrics.js';
import { Sender } from '../src/kit/sender.js';
import { loadSnapshot } from '../src/kit/state.js';
import { Store } from '../src/kit/store.js';
import { MockChain } from './support/mockChain.js';
import { USD, mockDeployment } from './support/world.js';

/** A chain that keeps SlotHashes in step with its slot and applies deactivate / close like the ALT program. */
class AltChain extends MockChain {
  /** Slots with no block (left out of SlotHashes). */
  skipped = new Set<bigint>();
  lamports = new Map<string, bigint>();
  /** The ref of the transaction being sent (set by the test from the sender's history). */
  currentRef?: () => string | undefined;

  slotHashes(): bigint[] {
    const out: bigint[] = [];
    for (let s = this.slotN - 1n; s >= 0n && out.length < 512; s--) if (!this.skipped.has(s)) out.push(s);
    return out;
  }

  async getAccounts(addrs: Address[]) {
    this.set(SYSVAR_SLOT_HASHES, address('Sysvar1111111111111111111111111111111111111'), encodeSlotHashes(this.slotHashes()));
    return super.getAccounts(addrs);
  }

  async balance(a: Address): Promise<bigint> {
    return this.lamports.get(a) ?? 0n;
  }

  putTable(table: Address, authority: Address, addresses: Address[], o: { deactivationSlot?: bigint; lastExtendedSlot?: bigint; lamports?: bigint } = {}) {
    const data = new Uint8Array(
      getAddressLookupTableEncoder().encode({
        deactivationSlot: o.deactivationSlot ?? U64_MAX,
        lastExtendedSlot: o.lastExtendedSlot ?? 10n,
        lastExtendedSlotStartIndex: 0,
        authority: some(authority),
        addresses,
      }),
    );
    this.set(table, ALT_PROGRAM, data, o.lamports ?? BigInt(56 + 32 * addresses.length + 128) * 6_960n);
  }

  async send(w: Parameters<MockChain['send']>[0], o?: Parameters<MockChain['send']>[1]) {
    const ref = this.currentRef?.() ?? '';
    const m = /^alt:(deactivate|close):(.+)$/.exec(ref);
    if (m) {
      const table = m[2] as Address;
      const acc = this.accounts.get(table);
      if (!acc) return { signature: w.signature, ok: false, err: 'table missing' };
      const view = new DataView(acc.data.buffer, acc.data.byteOffset);
      if (m[1] === 'deactivate') {
        if (view.getBigUint64(4, true) !== U64_MAX) return { signature: w.signature, ok: false, err: 'Lookup table is already deactivated' };
        view.setBigUint64(4, this.slotN, true);
      } else {
        const st = altStatus(view.getBigUint64(4, true), this.slotN, this.slotHashes());
        // the program refuses a premature close; preflight catches it, so no fee and no slot
        if (st.state !== 'deactivated') return { signature: w.signature, ok: false, err: `Table cannot be closed until it's fully deactivated (${st.state})` };
        // the recipient is the authority in these tests (the keeper wallet)
        const recipient = getAddressDecoder().decode(acc.data.subarray(22, 54));
        this.lamports.set(recipient, (this.lamports.get(recipient) ?? 0n) + (acc.lamports ?? 0n));
        this.accounts.delete(table);
      }
    }
    return super.send(w, o);
  }
}

const lifetime = async () => ({ blockhash: '11111111111111111111111111111111' as never, lastValidBlockHeight: 1n << 40n });
const randomAddrs = (n: number) => Promise.all(Array.from({ length: n }, async () => (await generateKeyPairSigner()).address));

async function setup(policy = { enabled: true, idleS: 600, everyS: 0, maxPerPass: 8 }, store = new Store(':memory:')) {
  const chain = new AltChain();
  chain.slotN = 2_000n;
  const dep = await mockDeployment(chain);
  const authority = await generateKeyPairSigner();
  const log = new Logger('t', 'error', new MemorySink());
  const reg = new Registry();
  const sender = new Sender(chain, store, log, { dryRun: false, guard: { cluster: 'localnet', envCluster: undefined, realFundsFlag: false, dryRun: false }, keeper: 't' });
  chain.currentRef = () => sender.history.at(-1)?.ref;
  const alts = new AltManager(chain, store, sender, log, authority);
  const closeout = new AltCloseout({ chain, store, sender, log, reg, alts, authority, keeper: 't', lifetime }, policy);
  const snap = () => loadSnapshot(chain, { ids: dep.ctx.ids, usdcMint: dep.ctx.keys.usdcMint, claims: true, assets: [0, 1] });
  return { chain, dep, authority, store, sender, alts, closeout, reg, snap, log };
}

describe('the slot-hashes rule (LookupTableMeta::status)', () => {
  it('active, deactivating while listed in SlotHashes, deactivated once it has left', () => {
    const list = (top: bigint, skipped: (s: bigint) => boolean = () => false) => {
      const out: bigint[] = [];
      for (let s = top - 1n; out.length < 512; s--) if (!skipped(s)) out.push(s);
      return out;
    };
    expect(altStatus(U64_MAX, 100n)).toEqual({ state: 'active' });
    expect(altStatus(1_000n, 1_000n, list(1_000n))).toEqual({ state: 'deactivating', remainingBlocks: 513 });
    expect(altStatus(1_000n, 1_001n, list(1_001n))).toEqual({ state: 'deactivating', remainingBlocks: 512 });
    expect(altStatus(1_000n, 1_512n, list(1_512n))).toEqual({ state: 'deactivating', remainingBlocks: 1 });
    expect(altStatus(1_000n, 1_513n, list(1_513n))).toEqual({ state: 'deactivated' });
    // skipped slots stretch the list: 513 slots later the deactivation slot is still listed
    const odd = (s: bigint) => s % 2n === 1n;
    expect(altStatus(1_000n, 1_513n, list(1_513n, odd)).state).toBe('deactivating');
    expect(altStatus(1_000n, 2_025n, list(2_025n, odd)).state).toBe('deactivated');
    // without a SlotHashes read: the 513-slot floor
    expect(altStatus(1_000n, 1_512n)).toEqual({ state: 'deactivating', remainingBlocks: 1 });
    expect(altStatus(1_000n, 1_513n)).toEqual({ state: 'deactivated' });
    expect(decodeSlotHashes(encodeSlotHashes([5n, 4n, 2n]))).toEqual([5n, 4n, 2n]);
  });
});

describe('when a rung no longer needs its tables', () => {
  it('settled, past the proof deadline, no open claims, no outage', async () => {
    const { chain, dep, snap } = await setup();
    const now = chain.nowTs;
    const live = await dep.addRung({ asset: 1, direction: 0, barrierE8: 60_000n * 10n ** 8n, endTs: now + 3_600n });
    const recent = await dep.addRung({ asset: 1, direction: 0, barrierE8: 59_000n * 10n ** 8n, endTs: now - 600n, status: 2 });
    const old = await dep.addRung({ asset: 1, direction: 0, barrierE8: 58_000n * 10n ** 8n, endTs: now - 7_200n, status: 2 });
    const withClaim = await dep.addRung({ asset: 1, direction: 0, barrierE8: 57_000n * 10n ** 8n, endTs: now - 7_200n, status: 2 });
    await dep.addClaim(withClaim.rk, { cover: 25n * USD, t0: now - 9_000n });
    let s = await snap();
    expect(rungStillNeeded(s.rungs.get(live.rk.rung)!, s)).toBe('not settled');
    expect(rungStillNeeded(s.rungs.get(recent.rk.rung)!, s)).toMatch(/proof window open/);
    expect(rungStillNeeded(s.rungs.get(withClaim.rk.rung)!, s)).toBe('open claims to expire');
    expect(rungStillNeeded(s.rungs.get(old.rk.rung)!, s)).toBeUndefined();
    dep.writeConfig({ ...dep.config, oracleOutageSince: now - 60n });
    s = await snap();
    expect(rungStillNeeded(s.rungs.get(old.rk.rung)!, s)).toMatch(/outage/);
  });
});

describe('close-out pass', () => {
  it('deactivates after the idle period, never with a transaction in flight, closes after the cool-down, returns the rent', async () => {
    const t = await setup();
    const { chain, dep, authority, store, alts, closeout, snap } = t;
    const now = chain.nowTs;
    const done = await dep.addRung({ asset: 1, direction: 0, barrierE8: 58_000n * 10n ** 8n, endTs: now - 7_200n, status: 2 });
    const live = await dep.addRung({ asset: 1, direction: 1, barrierE8: 70_000n * 10n ** 8n, endTs: now + 7_200n });
    const claim = await dep.addClaim(done.rk, { cover: 25n * USD, t0: now - 9_000n, status: 1 }); // paid
    const [rungAlt, claimsAlt, liveAlt, depAlt, stray] = await randomAddrs(5);
    chain.putTable(rungAlt, authority.address, [dep.ctx.keys.config, dep.ctx.tables, done.rk.rung, done.rk.escrow, done.rk.market]);
    chain.putTable(claimsAlt, authority.address, [...(await randomAddrs(3)), claim.address, (await randomAddrs(1))[0]]); // found by content: the Claim names its rung
    chain.putTable(liveAlt, authority.address, [dep.ctx.keys.config, live.rk.rung, live.rk.escrow]);
    chain.putTable(depAlt, authority.address, [dep.ctx.keys.config, dep.ctx.keys.vault, dep.ctx.keys.reserve]);
    chain.putTable(stray, authority.address, await randomAddrs(4));
    store.putAlt({ k: `rung:${done.rk.rung}`, address: rungAlt, authority: authority.address, addresses: [dep.ctx.keys.config, done.rk.rung], created_at: 0, ready_slot: 11 });
    store.putAlt({ k: 'deployment', address: depAlt, authority: authority.address, addresses: [dep.ctx.keys.config], created_at: 0, ready_slot: 11 });
    await alts.discover([authority.address]);
    await alts.refreshRoot();
    expect(Object.keys(alts.covering([done.rk.rung]))).toEqual([rungAlt]);
    const rent = (await chain.getAccounts([rungAlt, claimsAlt])).reduce((a, x) => a + (x.lamports ?? 0n), 0n);

    // 1. finished just now: idle, nothing sent
    let r = await closeout.run(await snap());
    const by = (a: Address) => r.tables.find((x) => x.table === a)!;
    expect(by(rungAlt)).toMatchObject({ role: 'rung', rung: done.rk.rung, state: 'idle' });
    expect(by(claimsAlt)).toMatchObject({ role: 'claims', rung: done.rk.rung, state: 'idle' });
    expect(by(liveAlt)).toMatchObject({ role: 'rung', state: 'serving', why: 'not settled' });
    expect(by(depAlt)).toMatchObject({ role: 'deployment', state: 'kept' });
    expect(by(stray)).toMatchObject({ role: 'unattributed', state: 'kept' });
    expect(chain.sent).toHaveLength(0);

    // 2. idle period over, but a transaction using the rung table is still in flight: only the claims table goes
    chain.nowTs = now + 601n;
    const inflight = store.insertTx({ ref: 'collect:x', kind: 'collect', label: 'collect', signature: 'sig', status: 'sent', alts: [rungAlt] });
    r = await closeout.run(await snap());
    expect(by(rungAlt)).toMatchObject({ state: 'idle', why: '1 transaction(s) in flight use it' });
    expect(r.deactivated).toEqual([claimsAlt]);
    store.updateTx(inflight, { status: 'confirmed' });

    // 3. now the rung table: it leaves every lookup before the deactivation is sent
    r = await closeout.run(await snap());
    expect(r.deactivated).toEqual([rungAlt]);
    expect(Object.keys(alts.covering([done.rk.rung], null))).toEqual([]);
    expect(store.alt(`rung:${done.rk.rung}`)?.retired).toBe(RETIRED_CLOSED_OUT);
    expect(await alts.ensure(`rung:${done.rk.rung}`, [done.rk.rung], lifetime)).toBeUndefined(); // never re-created
    expect(chain.sent).toHaveLength(2);
    // another keeper's manager that knew the table drops it on its next refresh
    const other = new AltManager(chain, new Store(':memory:'), t.sender, t.log, await generateKeyPairSigner());
    other.register({ address: rungAlt, addresses: [done.rk.rung], readySlot: 0n });
    await other.refreshKnown(0);
    expect(other.all()).toHaveLength(0);

    // 4. cool-down: no close is sent, even 512 slots later when skipped slots keep it listed
    chain.slotN += 100n;
    r = await closeout.run(await snap());
    expect(by(rungAlt)).toMatchObject({ state: 'deactivating' });
    expect(by(rungAlt).why).toMatch(/block\(s\) of cool-down left/);
    for (let s = chain.slotN; s < chain.slotN + 600n; s += 2n) chain.skipped.add(s);
    chain.slotN += 450n;
    r = await closeout.run(await snap());
    expect(r.closed).toHaveLength(0);
    expect(chain.sent).toHaveLength(2);

    // 5. once the deactivation slots have left SlotHashes: closed, rent back to the owner
    chain.skipped.clear();
    chain.slotN += 600n;
    r = await closeout.run(await snap());
    expect(r.closed.map((c) => c.table).sort()).toEqual([rungAlt, claimsAlt].sort());
    expect(BigInt(r.reclaimedLamports)).toBe(rent);
    expect(await chain.balance(authority.address)).toBe(rent);
    expect(chain.accounts.has(rungAlt)).toBe(false);
    expect(chain.accounts.has(liveAlt) && chain.accounts.has(depAlt) && chain.accounts.has(stray)).toBe(true);
    expect(t.reg.render()).toMatch(new RegExp(`airbag_alt_reclaimed_lamports_total\\{keeper="t"\\} ${rent}`));
    expect(store.closeout(rungAlt)).toMatchObject({ state: 'closed', role: 'rung', rung: done.rk.rung });

    // 6. idempotent: another pass sends nothing
    const sent = chain.sent.length;
    r = await closeout.run(await snap());
    expect(chain.sent).toHaveLength(sent);
    expect(r.closed).toHaveLength(0);
  });

  it('resumes from the chain after a crash with an empty store, and honours the keeper’s own check', async () => {
    const t = await setup({ enabled: true, idleS: 0, everyS: 0, maxPerPass: 8 });
    const { chain, dep, authority } = t;
    const now = chain.nowTs;
    const done = await dep.addRung({ asset: 0, direction: 0, barrierE8: 100n * 10n ** 8n, endTs: now - 7_200n, status: 2 });
    const [a, b] = await randomAddrs(2);
    chain.putTable(a, authority.address, [dep.ctx.keys.config, done.rk.rung]);
    // b was deactivated by a previous run that crashed before recording anything
    chain.putTable(b, authority.address, [dep.ctx.keys.config, done.rk.rung], { deactivationSlot: chain.slotN - 10n });

    // the factory keeps the table while it still has outcome tokens to collect
    let r = await t.closeout.run(await t.snap(), () => 'outcome tokens left to collect');
    expect(r.tables.find((x) => x.table === a)).toMatchObject({ state: 'serving', why: 'outcome tokens left to collect' });
    expect(r.tables.find((x) => x.table === b)).toMatchObject({ state: 'deactivating' });

    // a fresh process with an empty store: everything comes from the chain
    const sender = new Sender(chain, new Store(':memory:'), t.log, { dryRun: false, guard: { cluster: 'localnet', envCluster: undefined, realFundsFlag: false, dryRun: false }, keeper: 't' });
    chain.currentRef = () => sender.history.at(-1)?.ref;
    const store2 = new Store(':memory:');
    const closeout2 = new AltCloseout({ chain, store: store2, sender, log: t.log, reg: new Registry(), alts: new AltManager(chain, store2, sender, t.log, authority), authority, keeper: 't', lifetime }, { enabled: true, idleS: 0, everyS: 0, maxPerPass: 8 });
    r = await closeout2.run(await t.snap());
    expect(r.deactivated).toEqual([a]);
    chain.slotN += 600n;
    r = await closeout2.run(await t.snap());
    expect(r.closed.map((x) => x.table).sort()).toEqual([a, b].sort());
    expect(await chain.balance(authority.address)).toBeGreaterThan(0n);
  });

  it('disabled or dry-run: plans only, changes nothing', async () => {
    const t = await setup({ enabled: false, idleS: 0, everyS: 0, maxPerPass: 8 });
    const r = await t.closeout.run(await t.snap());
    expect(r.ran).toBe(false);
    const store = new Store(':memory:');
    const log = new Logger('t', 'error', new MemorySink());
    const sender = new Sender(t.chain, store, log, { dryRun: true, guard: { cluster: 'localnet', envCluster: undefined, realFundsFlag: false, dryRun: true }, keeper: 't' });
    const now = t.chain.nowTs;
    const done = await t.dep.addRung({ asset: 0, direction: 0, barrierE8: 100n * 10n ** 8n, endTs: now - 7_200n, status: 2 });
    const [a] = await randomAddrs(1);
    t.chain.putTable(a, t.authority.address, [done.rk.rung]);
    const dry = new AltCloseout({ chain: t.chain, store, sender, log, reg: new Registry(), alts: new AltManager(t.chain, store, sender, log, t.authority), authority: t.authority, keeper: 't', lifetime }, { enabled: true, idleS: 0, everyS: 0, maxPerPass: 8 });
    const d = await dry.run(await t.snap());
    expect(d.deactivated).toEqual([a]);
    expect(sender.planned.map((p) => p.label)).toEqual([expect.stringMatching(/^deactivate lookup table/)]);
    expect(t.chain.sent).toHaveLength(0);
    expect(store.closeouts()).toHaveLength(0);
  });
});

describe('the store remembers which tables each transaction used', () => {
  it('in-flight lookups match the exact table and expire with the blockhash', () => {
    const s = new Store(':memory:');
    const id = s.insertTx({ ref: 'r', kind: 'k', label: 'l', signature: 'x', status: 'sent', alts: ['TableA', 'TableB'] });
    expect(s.inFlightUsing('TableA')).toHaveLength(1);
    expect(s.inFlightUsing('Table')).toHaveLength(0);
    expect(s.inFlightUsing('TableB', 120_000, Date.now() + 200_000)).toHaveLength(0);
    s.updateTx(id, { status: 'confirmed', fee: 5_000n });
    expect(s.inFlightUsing('TableA')).toHaveLength(0);
    expect(s.lastTx('r')?.fee).toBe(5_000);
  });
});
