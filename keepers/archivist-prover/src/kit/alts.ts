/**
 * Address lookup tables for keeper transactions.
 *
 * `buy_claim`, `create_rung + seed_rung`, a `prove_touch` batch beyond a few
 * claims and a Pyth post + proof in one packet all need v0 + ALT
 * (docs/CU_TABLE.md §4, §6.3–6.4). Tables are found on-chain (any table whose
 * authority is a known keeper key: the rung factory's rung tables are reused by
 * the prover) and created when missing. A table is usable once its last
 * extension is rooted (below). Tables a keeper deactivated (kit/closeout.ts) are
 * dropped from every lookup at once, and from the other keeper's within one
 * `refreshKnown()` (each tick), long before the 512-block cool-down ends.
 *
 * Layout (`@solana-program/address-lookup-table` 0.16.0 `getAddressLookupTableDecoder`):
 * u32 discriminator, u64 deactivation slot, u64 last extended slot, u8 start index,
 * Option<authority> (u8 tag + 32 B, "zeroes" when none), u16 padding, then the
 * addresses: the authority key is at byte 22 and the addresses start at byte 56.
 */
import { type Address, type AddressesByLookupTableAddress, type Instruction, type TransactionSigner, address, getAddressEncoder } from '@solana/kit';
import {
  findAddressLookupTablePda,
  getAddressLookupTableDecoder,
  getCreateLookupTableInstruction,
  getExtendLookupTableInstruction,
} from '@solana-program/address-lookup-table';
import { type Lifetime, simpleTx } from '@airbag/sdk';

import type { Chain } from './chain.js';
import type { Logger } from './log.js';
import type { PlannedTx, Sender } from './sender.js';
import type { Store } from './store.js';

export const ALT_PROGRAM = address('AddressLookupTab1e1111111111111111111111111');
export const ALT_AUTHORITY_OFFSET = 22;
export const ALT_ADDRESSES_OFFSET = 56;
export const ALT_MAX_ADDRESSES = 256;
export const ALT_DEACTIVATION_OFFSET = 4;
export const ALT_LAST_EXTENDED_OFFSET = 12;
export const U64_MAX = (1n << 64n) - 1n;
/** `alts.retired`: 1 = superseded (a fresh table may replace it), 2 = closed out with its rung (never re-created). */
export const RETIRED_SUPERSEDED = 1;
export const RETIRED_CLOSED_OUT = 2;
/** Addresses per extend so each extend transaction stays well under the packet limit. */
export const EXTEND_CHUNK = 24;

export interface KnownAlt {
  address: Address;
  addresses: Address[];
  /** Usable from this slot on (0 = unknown, assume ready). */
  readySlot: bigint;
  /** The table's authority, when known (who may deactivate and close it). */
  authority?: Address;
}

export class AltManager {
  private readonly tables = new Map<Address, KnownAlt>();
  /**
   * The newest rooted (finalized) slot seen. A table extended at slot S is usable by
   * the leader only once S is rooted: the banking stage resolves lookup tables
   * against the ROOT bank and silently drops a v0 transaction whose table is not
   * active there (`num_dropped_on_parsing_and_sanitization`), while preflight, which
   * simulates on the confirmed bank, passes. Measured on solana-test-validator
   * (docs/QA-p1.md): a buy on a 1-slot-old rung table landed only after ~14 s of
   * rebroadcasts, i.e. once the root (~31 slots behind) passed the extension.
   * `readySlot` (last extended slot + 1) is therefore compared with this slot.
   */
  private rootSlot?: bigint;
  private lastKnownRefreshMs = 0;

  constructor(
    private readonly chain: Chain,
    private readonly store: Store,
    private readonly sender: Sender,
    private readonly log: Logger,
    private readonly authority: TransactionSigner,
    private readonly payer: TransactionSigner = authority,
  ) {
    for (const r of store.alts()) {
      if (r.retired) continue;
      this.tables.set(r.address as Address, { address: r.address as Address, addresses: r.addresses as Address[], readySlot: BigInt(r.ready_slot), authority: r.authority as Address });
    }
  }

  /** The key that signs this manager's creates, extends, deactivations and closes. */
  get owner(): Address {
    return this.authority.address;
  }

  /** Refreshes the rooted slot that table readiness is judged against (call once per tick). */
  async refreshRoot(): Promise<bigint> {
    this.rootSlot = this.chain.recentSlot ? await this.chain.recentSlot() : await this.chain.slot();
    return this.rootSlot;
  }

  /** Loads every active table whose authority is one of `authorities`. */
  async discover(authorities: Address[]): Promise<number> {
    await this.refreshRoot();
    const enc = getAddressEncoder();
    const dec = getAddressLookupTableDecoder();
    let n = 0;
    for (const a of new Set(authorities)) {
      const accs = await this.chain.getProgramAccounts(ALT_PROGRAM, [{ memcmp: { offset: ALT_AUTHORITY_OFFSET, bytes: enc.encode(a) as Uint8Array } }]);
      for (const acc of accs) {
        try {
          const t = dec.decode(acc.data);
          if (t.deactivationSlot !== U64_MAX) {
            this.drop(acc.address, 'deactivated');
            continue;
          }
          const prev = this.tables.get(acc.address);
          const ready = t.lastExtendedSlot + 1n;
          this.tables.set(acc.address, { address: acc.address, addresses: [...t.addresses], readySlot: prev && prev.readySlot > ready ? prev.readySlot : ready, authority: a });
          n++;
        } catch {
          /* not a table */
        }
      }
    }
    return n;
  }

  /**
   * Re-reads every table this manager offers (one getMultipleAccounts per 100):
   * a table that was deactivated or closed — by its owner's close-out, possibly the
   * other keeper — is dropped at once, so no new transaction picks it up during its
   * cool-down. Throttled to `minIntervalMs`.
   */
  async refreshKnown(minIntervalMs = 5_000): Promise<number> {
    if (Date.now() - this.lastKnownRefreshMs < minIntervalMs) return 0;
    this.lastKnownRefreshMs = Date.now();
    const addrs = [...this.tables.keys()];
    if (!addrs.length) return 0;
    const dec = getAddressLookupTableDecoder();
    let dropped = 0;
    for (const a of await this.chain.getAccounts(addrs)) {
      if (!a.exists) {
        // a table this keeper just created may not be visible yet on a lagging RPC: keep tables with a pending readiness
        const known = this.tables.get(a.address);
        if (known && this.rootSlot !== undefined && known.readySlot > this.rootSlot) continue;
        if (this.drop(a.address, 'closed')) dropped++;
        // its store key must stop naming it too, or `byKey` keeps handing a missing table to new
        // transactions ("loads an address table account that doesn't exist") and `ensure` never makes
        // a fresh one. Seen on devnet 2026-12-07: a create recorded as done that never landed.
        for (const r of this.store.alts()) {
          if (r.address === a.address && !r.retired) this.store.putAlt({ ...r, retired: RETIRED_SUPERSEDED });
        }
        continue;
      }
      if (a.owner !== undefined && a.owner !== ALT_PROGRAM) continue;
      try {
        const t = dec.decode(a.data);
        if (t.deactivationSlot !== U64_MAX) {
          if (this.drop(a.address, 'deactivated')) dropped++;
          continue;
        }
        const prev = this.tables.get(a.address)!;
        const ready = t.lastExtendedSlot + 1n;
        if (t.addresses.length >= prev.addresses.length) prev.addresses = [...t.addresses];
        if (ready > prev.readySlot && prev.readySlot !== 0n) prev.readySlot = ready;
        if (t.authority.__option === 'Some') prev.authority = t.authority.value;
      } catch {
        /* not a table */
      }
    }
    return dropped;
  }

  /** Stops offering `table` to new transactions (deactivated, closed, or about to be). */
  private drop(table: Address, why: string): boolean {
    if (!this.tables.delete(table)) return false;
    this.log.info('lookup table no longer offered', { table, why });
    return true;
  }

  /**
   * Retires `table` (kit/closeout.ts, right before deactivating it): it leaves every
   * lookup now, and its store key is marked so `ensure` never re-creates a table for a
   * finished rung (`final`) — or may start a fresh one (`final` false).
   */
  retire(table: Address, final: boolean): void {
    this.drop(table, final ? 'closing out' : 'superseded');
    for (const r of this.store.alts()) {
      if (r.address !== table) continue;
      const retired = final ? RETIRED_CLOSED_OUT : Math.max(r.retired, RETIRED_SUPERSEDED);
      if (r.retired !== retired) this.store.putAlt({ ...r, retired });
    }
  }

  register(t: KnownAlt): void {
    this.tables.set(t.address, t);
  }

  all(): KnownAlt[] {
    return [...this.tables.values()];
  }

  /** The tables that hold any of `addrs` and are usable at `slot` (for Kit's ALT compression). */
  /**
   * Readiness filter of the lookups below: `slot` omitted = the rooted slot from the
   * last `refreshRoot()`; `null` = ignore readiness (the table's existence only).
   */
  private at(slot: bigint | null | undefined): bigint | undefined {
    return slot === null ? undefined : (slot ?? this.rootSlot);
  }

  covering(addrs: Address[], slot?: bigint | null): AddressesByLookupTableAddress {
    const want = new Set<string>(addrs);
    const out: AddressesByLookupTableAddress = {};
    const s = this.at(slot);
    for (const t of this.tables.values()) {
      if (s !== undefined && t.readySlot > s) continue;
      if (t.addresses.some((a) => want.has(a))) out[t.address] = t.addresses;
    }
    return out;
  }

  /** The table stored under `key`, if usable. */
  byKey(key: string, slot?: bigint | null): KnownAlt | undefined {
    const s = this.at(slot);
    const r = this.store.alt(key);
    if (!r || r.retired) return undefined;
    const t = this.tables.get(r.address as Address) ?? { address: r.address as Address, addresses: r.addresses as Address[], readySlot: BigInt(r.ready_slot) };
    if (s !== undefined && t.readySlot > s) return undefined;
    return t;
  }

  /** A table holding all of `want` (found by content). */
  containing(want: Address[], slot?: bigint | null): KnownAlt | undefined {
    const at = this.at(slot);
    for (const t of this.tables.values()) {
      if (at !== undefined && t.readySlot > at) continue;
      const s = new Set<string>(t.addresses);
      if (want.every((a) => s.has(a))) return t;
    }
    return undefined;
  }

  /**
   * Makes sure the table `key` holds `addresses` (creating it, or appending the
   * missing ones). Returns the table once usable; `undefined` while it warms up.
   * Dry runs plan the transactions and return a virtual table so the plan's sizes are exact.
   */
  async ensure(key: string, addresses: Address[], lifetime: () => Promise<Lifetime>): Promise<KnownAlt | undefined> {
    // a key whose table was closed out with its rung is finished: never pay rent for it again
    if (this.store.alt(key)?.retired === RETIRED_CLOSED_OUT) return undefined;
    const uniq = [...new Set(addresses)];
    const have = this.byKey(key, null);
    if (have) {
      const missing = uniq.filter((a) => !have.addresses.includes(a));
      if (!missing.length) {
        const slot = await this.refreshRoot();
        return have.readySlot <= slot ? have : undefined;
      }
      if (have.addresses.length + missing.length > ALT_MAX_ADDRESSES) {
        this.log.warn('lookup table full; starting a new one', { key, table: have.address });
        this.store.putAlt({ k: key, address: have.address, authority: this.authority.address, addresses: have.addresses, created_at: Date.now(), ready_slot: Number(have.readySlot), retired: 1 });
        return this.create(key, uniq, lifetime);
      }
      return this.extend(key, have, missing, lifetime);
    }
    const existing = this.containing(uniq, null);
    if (existing) {
      this.store.putAlt({ k: key, address: existing.address, authority: this.authority.address, addresses: existing.addresses, created_at: Date.now(), ready_slot: Number(existing.readySlot) });
      const slot = await this.refreshRoot();
      return existing.readySlot <= slot ? existing : undefined;
    }
    return this.create(key, uniq, lifetime);
  }

  private async create(key: string, addrs: Address[], lifetime: () => Promise<Lifetime>): Promise<KnownAlt | undefined> {
    if (this.chain.createAltDirect && !this.sender.dryRun) {
      const a = await this.chain.createAltDirect(key, addrs);
      const t = { address: a, addresses: addrs, readySlot: 0n, authority: this.authority.address };
      this.tables.set(a, t);
      this.store.putAlt({ k: key, address: a, authority: this.authority.address, addresses: addrs, created_at: Date.now(), ready_slot: 0 });
      return t;
    }
    const recentSlot = this.chain.altSlot ? await this.chain.altSlot() : this.chain.recentSlot ? await this.chain.recentSlot() : await this.chain.slot();
    const [table, bump] = await findAddressLookupTablePda({ authority: this.authority.address, recentSlot });
    const create = getCreateLookupTableInstruction({ address: [table, bump], authority: this.authority, payer: this.payer, recentSlot });
    const plans = await this.extendPlans(key, table, addrs, lifetime, [create]);
    const out = await this.sender.sendAll(plans);
    if (this.sender.dryRun) return { address: table, addresses: addrs, readySlot: 0n };
    if (out.some((o) => o.status === 'failed') || out.length < plans.length) return undefined;
    const last = out[out.length - 1].result?.slot ?? (await this.chain.slot());
    const t = { address: table, addresses: addrs, readySlot: last + 1n, authority: this.authority.address };
    this.tables.set(table, t);
    this.store.putAlt({ k: key, address: table, authority: this.authority.address, addresses: addrs, created_at: Date.now(), ready_slot: Number(t.readySlot) });
    this.log.info('lookup table created', { key, table, addresses: addrs.length });
    return undefined; // usable from the next slot
  }

  private async extend(key: string, have: KnownAlt, missing: Address[], lifetime: () => Promise<Lifetime>): Promise<KnownAlt | undefined> {
    if (this.chain.createAltDirect && !this.sender.dryRun) {
      // the VM bridge installs tables directly: replace with a fresh one holding everything
      const all = [...have.addresses, ...missing];
      const a = await this.chain.createAltDirect(`${key}+${all.length}`, all);
      const t = { address: a, addresses: all, readySlot: 0n, authority: this.authority.address };
      this.tables.set(a, t);
      this.store.putAlt({ k: key, address: a, authority: this.authority.address, addresses: all, created_at: Date.now(), ready_slot: 0 });
      return t;
    }
    const plans = await this.extendPlans(key, have.address, missing, lifetime, []);
    const out = await this.sender.sendAll(plans);
    if (this.sender.dryRun) return { ...have, addresses: [...have.addresses, ...missing] };
    if (out.some((o) => o.status === 'failed') || out.length < plans.length) return undefined;
    const last = out[out.length - 1].result?.slot ?? (await this.chain.slot());
    const t = { address: have.address, addresses: [...have.addresses, ...missing], readySlot: last + 1n, authority: this.authority.address };
    this.tables.set(have.address, t);
    this.store.putAlt({ k: key, address: have.address, authority: this.authority.address, addresses: t.addresses, created_at: Date.now(), ready_slot: Number(t.readySlot) });
    return undefined;
  }

  private async extendPlans(key: string, table: Address, addrs: Address[], lifetime: () => Promise<Lifetime>, first: Instruction[]): Promise<PlannedTx[]> {
    const plans: PlannedTx[] = [];
    const chunks: Address[][] = [];
    for (let i = 0; i < addrs.length; i += EXTEND_CHUNK) chunks.push(addrs.slice(i, i + EXTEND_CHUNK));
    if (!chunks.length) chunks.push([]);
    for (const [i, c] of chunks.entries()) {
      const ixs: Instruction[] = i === 0 ? [...first] : [];
      if (c.length) ixs.push(getExtendLookupTableInstruction({ address: table, authority: this.authority, payer: this.payer, addresses: c }));
      if (!ixs.length) continue;
      plans.push({ ref: `alt:${key}:${table}:${i}:${c.length}:${c[0] ?? ''}`, kind: 'alt', label: `${first.length && i === 0 ? 'create' : 'extend'} lookup table ${key} (${c.length} addresses)`, msg: simpleTx(this.payer, ixs, 60_000, { lifetime: await lifetime() }) });
    }
    return plans;
  }
}
