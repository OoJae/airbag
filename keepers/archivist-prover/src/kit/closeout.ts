/**
 * Lookup-table close-out: once a rung has finished and nobody can still need its
 * tables, deactivate them, wait out the cool-down, close them and return the rent
 * to the keeper wallet that owns them.
 *
 * The rule (Address Lookup Table program, `LookupTableMeta::status`; the Agave native
 * program and its Core BPF port agree):
 * - `deactivate_lookup_table` stamps `deactivation_slot = Clock.slot`;
 * - the table stays "Deactivating" — and STILL USABLE by transactions — while that
 *   slot is the current slot or is listed in the SlotHashes sysvar (512 entries);
 * - `close_lookup_table` succeeds only once it is "Deactivated": the slot has left
 *   SlotHashes. Without skipped slots that is slot D + 513; skipped slots make it
 *   later, so this module reads SlotHashes instead of counting slots.
 * The cool-down exists so that a transaction signed before the deactivation can
 * still land: its blockhash lives ≤ 151 blocks, far under 512.
 *
 * Nothing is closed that a pending transaction may use:
 * - a table is deactivated only after its rung has been finished for `idleS`
 *   (settled, past its proof deadline, no open claims, and the keeper's own check:
 *   for the factory, final-locked and collected), and with no transaction of this
 *   keeper in flight that uses it (the store records each transaction's tables);
 * - at that moment it leaves this keeper's lookups (`AltManager.retire`), and the
 *   other keeper's within one `refreshKnown()`;
 * - it is closed only when the chain says it is deactivated, ≥ 512 blocks later.
 *
 * Idempotent and restart-safe. Each pass re-derives from the chain which tables this
 * keeper owns (getProgramAccounts on the ALT program by authority, plus every table
 * the store remembers, for RPCs that refuse getProgramAccounts), their state, which
 * rung each serves (the store key `rung:<R>` / `claims:<R>`, else its content: a Rung
 * address in it, or the rung of the Claim accounts it lists) and whether that rung is
 * finished. The store adds only the idle clock and the outcome of each send (by ref).
 * A crash after a deactivation or a close resumes from what the chain shows.
 */
import type { Address, TransactionSigner } from '@solana/kit';
import { getAddressEncoder } from '@solana/kit';
import { getAddressLookupTableDecoder, getCloseLookupTableInstruction, getDeactivateLookupTableInstruction } from '@solana-program/address-lookup-table';
import { claims as claimsGen, simpleTx } from '@airbag/sdk';

import { ALT_AUTHORITY_OFFSET, ALT_PROGRAM, type AltManager, U64_MAX } from './alts.js';
import { type Chain, SLOT_HASHES_MAX_ENTRIES, SYSVAR_SLOT_HASHES, decodeSlotHashes } from './chain.js';
import type { Logger } from './log.js';
import type { Registry } from './metrics.js';
import type { Sender } from './sender.js';
import { LAYOUT, RUNG_LIVE, type RungInfo, type Snapshot, outageActive, proofDeadline } from './state.js';
import type { Store } from './store.js';

export interface CloseoutPolicy {
  enabled: boolean;
  /** Seconds a rung must stay finished before its tables are deactivated (late collects, the other keeper, an operator). */
  idleS: number;
  /** Seconds between passes (each pass costs one getProgramAccounts on the ALT program plus one account read). */
  everyS: number;
  /** At most this many deactivations + closes per pass. */
  maxPerPass: number;
}

export const DEFAULT_CLOSEOUT: CloseoutPolicy = { enabled: true, idleS: 600, everyS: 60, maxPerPass: 4 };

/** Compute-unit limit of a deactivate or close (Core BPF program; measured ≈ 2–4K on solana-test-validator 4.1). */
export const CU_ALT_ADMIN = 30_000;

export type AltStatus = { state: 'active' } | { state: 'deactivating'; remainingBlocks: number } | { state: 'deactivated' };

/**
 * `LookupTableMeta::status` as seen from `currentSlot` with the SlotHashes slots
 * (newest first). With no SlotHashes read, a table counts as deactivating until
 * D + 513 (the program will refuse a premature close in preflight anyway, free).
 */
export function altStatus(deactivationSlot: bigint, currentSlot: bigint, slotHashes?: bigint[]): AltStatus {
  if (deactivationSlot === U64_MAX) return { state: 'active' };
  if (deactivationSlot >= currentSlot) return { state: 'deactivating', remainingBlocks: SLOT_HASHES_MAX_ENTRIES + 1 };
  if (slotHashes) {
    const pos = slotHashes.indexOf(deactivationSlot);
    if (pos >= 0) return { state: 'deactivating', remainingBlocks: SLOT_HASHES_MAX_ENTRIES - pos };
    // not listed: older than every entry of a full list, or the list is still short (a young chain)
    const oldest = slotHashes[slotHashes.length - 1];
    if (slotHashes.length < SLOT_HASHES_MAX_ENTRIES || oldest === undefined || deactivationSlot < oldest) return { state: 'deactivated' };
    return { state: 'deactivating', remainingBlocks: 1 };
  }
  const left = deactivationSlot + BigInt(SLOT_HASHES_MAX_ENTRIES) + 1n - currentSlot;
  return left > 0n ? { state: 'deactivating', remainingBlocks: Number(left) } : { state: 'deactivated' };
}

/**
 * Why `r`'s tables are still needed by anyone (undefined = finished): buys stop at the
 * sales close, but proofs run until the proof deadline (T + grace + outage extension,
 * which keeps growing during an outage), expiry needs the rung table afterwards, and
 * settlement and collect use it too.
 */
export function rungStillNeeded(r: RungInfo, s: Snapshot): string | undefined {
  if (r.rung.status === RUNG_LIVE) return 'not settled';
  if (outageActive(s.config)) return 'oracle outage (proof deadlines are extending)';
  const deadline = proofDeadline(r.rung, s.config);
  if (s.now <= deadline) return `proof window open until ${deadline}`;
  if (r.escrow && r.escrow.openClaims > 0) return `${r.escrow.openClaims} open claim(s) to expire`;
  if (s.openClaims.some((c) => c.claim.rung === r.address)) return 'open claims to expire';
  return undefined;
}

/** A keeper's own reason to keep a finished rung's tables a while longer (undefined = none). */
export type ExtraNeed = (r: RungInfo, s: Snapshot) => Promise<string | undefined> | string | undefined;

export type TableRole = 'rung' | 'claims' | 'deployment' | 'unattributed';

export interface TableView {
  address: Address;
  exists: boolean;
  lamports: bigint;
  authority?: Address;
  deactivationSlot: bigint;
  addresses: Address[];
}

export interface CloseoutEntry {
  table: Address;
  role: TableRole;
  rung?: string;
  state: 'serving' | 'idle' | 'deactivating' | 'closeable' | 'closed' | 'kept' | 'deactivated-now' | 'closed-now' | 'failed';
  lamports: number;
  why?: string;
  signature?: string;
}

/** What a pass did (in a dry run: what it would do). */
export interface CloseoutReport {
  ran: boolean;
  tables: CloseoutEntry[];
  deactivated: string[];
  closed: { table: string; lamports: number; signature?: string }[];
  reclaimedLamports: number;
}

export interface CloseoutDeps {
  chain: Chain;
  store: Store;
  sender: Sender;
  log: Logger;
  reg: Registry;
  alts: AltManager;
  /** The tables' authority (signs deactivate and close; its wallet gets the rent back). */
  authority: TransactionSigner;
  /** Pays the fees (default the authority). */
  payer?: TransactionSigner;
  keeper: string;
  lifetime: () => Promise<import('@airbag/sdk').Lifetime>;
  priorityFeeMicroLamports?: bigint;
}

export class AltCloseout {
  private lastRunMs = 0;
  private readonly warned = new Set<string>();
  private readonly m;

  constructor(
    private readonly d: CloseoutDeps,
    readonly policy: CloseoutPolicy = DEFAULT_CLOSEOUT,
  ) {
    this.m = {
      tables: d.reg.gauge('airbag_alt_tables', 'Lookup tables this keeper owns, by close-out state'),
      reclaimable: d.reg.gauge('airbag_alt_reclaimable_lamports', 'Rent held by this keeper’s tables of finished rungs (idle or deactivating)'),
      closed: d.reg.counter('airbag_alt_closed_total', 'Lookup tables closed by this keeper'),
      deactivated: d.reg.counter('airbag_alt_deactivated_total', 'Lookup tables deactivated by this keeper'),
      reclaimed: d.reg.counter('airbag_alt_reclaimed_lamports_total', 'Lamports of rent returned to this keeper wallet by closing lookup tables'),
    };
  }

  private get recipient(): Address {
    return this.d.authority.address;
  }

  /** This keeper's tables as the chain shows them, plus any the store remembers. */
  async ownedTables(): Promise<TableView[]> {
    const dec = getAddressLookupTableDecoder();
    const seen = new Map<Address, TableView>();
    const view = (address: Address, exists: boolean, data: Uint8Array, lamports: bigint | undefined): TableView | undefined => {
      if (!exists) return { address, exists: false, lamports: 0n, deactivationSlot: U64_MAX, addresses: [] };
      try {
        const t = dec.decode(data);
        return { address, exists: true, lamports: lamports ?? 0n, authority: t.authority.__option === 'Some' ? t.authority.value : undefined, deactivationSlot: t.deactivationSlot, addresses: [...t.addresses] };
      } catch {
        return undefined;
      }
    };
    try {
      const accs = await this.d.chain.getProgramAccounts(ALT_PROGRAM, [{ memcmp: { offset: ALT_AUTHORITY_OFFSET, bytes: getAddressEncoder().encode(this.d.authority.address) as Uint8Array } }]);
      for (const a of accs) {
        const v = view(a.address, true, a.data, a.lamports);
        if (v) seen.set(a.address, v);
      }
    } catch (e) {
      this.warnOnce('gpa', 'lookup-table scan by authority failed; using the tables the store remembers', { error: e instanceof Error ? e.message : String(e) });
    }
    const closed = new Set(this.d.store.closeouts().filter((r) => r.state === 'closed').map((r) => r.address));
    const remembered = new Set<string>([
      ...this.d.store.alts().filter((r) => r.authority === this.d.authority.address && !closed.has(r.address)).map((r) => r.address),
      ...this.d.store.closeouts().filter((r) => r.state !== 'closed').map((r) => r.address),
    ]);
    const missing = [...remembered].filter((a) => !seen.has(a as Address)) as Address[];
    if (missing.length) {
      for (const a of await this.d.chain.getAccounts(missing)) {
        if (a.exists && a.owner !== undefined && a.owner !== ALT_PROGRAM) continue;
        const v = view(a.address, a.exists, a.data, a.lamports);
        if (v && (!v.exists || v.authority === this.d.authority.address)) seen.set(a.address, v);
      }
    }
    return [...seen.values()];
  }

  /** Which rung a table serves: the store key, a cached attribution, else its content. */
  async attribute(t: TableView, s: Snapshot, keys: Map<string, string>): Promise<{ role: TableRole; rung?: string }> {
    const k = keys.get(t.address);
    if (k === 'deployment') return { role: 'deployment' };
    if (k?.startsWith('rung:')) return { role: 'rung', rung: k.slice('rung:'.length) };
    if (k?.startsWith('claims:')) return { role: 'claims', rung: k.slice('claims:'.length) };
    const row = this.d.store.closeout(t.address);
    if (row?.role && row.role !== 'unattributed') return { role: row.role as TableRole, rung: row.rung ?? undefined };
    const rung = t.addresses.find((a) => s.rungs.has(a));
    if (rung) return { role: 'rung', rung };
    if (t.addresses.includes(s.ctx.keys.config) && t.addresses.includes(s.ctx.keys.vault)) return { role: 'deployment' };
    // a claims table lists (claim, owner USDC) pairs: the Claim accounts name their rung
    const accs = t.addresses.length ? await this.d.chain.getAccounts(t.addresses) : [];
    for (const a of accs) {
      if (!a.exists || a.owner !== s.ctx.ids.claims || a.data.length !== LAYOUT.claim.size) continue;
      if (!LAYOUT.claim.disc.every((b, i) => a.data[i] === b)) continue;
      try {
        return { role: 'claims', rung: claimsGen.getClaimDecoder().decode(a.data).rung };
      } catch {
        /* not a claim */
      }
    }
    return { role: 'unattributed' };
  }

  private warnOnce(key: string, msg: string, f: Record<string, unknown>): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.d.log.warn(msg, f);
  }

  /** One pass (throttled to `everyS` unless `force`). */
  async run(s: Snapshot, extra?: ExtraNeed, force = false): Promise<CloseoutReport> {
    const report: CloseoutReport = { ran: false, tables: [], deactivated: [], closed: [], reclaimedLamports: 0 };
    if (!this.policy.enabled) return report;
    if (!force && Date.now() - this.lastRunMs < this.policy.everyS * 1000) return report;
    this.lastRunMs = Date.now();
    report.ran = true;
    const dry = this.d.sender.dryRun;
    const tables = await this.ownedTables();
    const keys = new Map(this.d.store.alts().map((r) => [r.address, r.k]));
    const slot = await this.d.chain.slot();
    let slotHashes: bigint[] | undefined;
    const readSlotHashes = async () => {
      if (slotHashes) return slotHashes;
      try {
        const [a] = await this.d.chain.getAccounts([SYSVAR_SLOT_HASHES]);
        slotHashes = a.exists ? decodeSlotHashes(a.data) : undefined;
      } catch {
        slotHashes = undefined;
      }
      return slotHashes;
    };
    let sends = 0;
    const counts: Record<string, number> = { serving: 0, idle: 0, deactivating: 0, closeable: 0, deployment: 0, unattributed: 0 };
    let reclaimable = 0;
    const nowS = Number(s.now);
    for (const t of tables) {
      const lamports = Number(t.lamports);
      const prev = this.d.store.closeout(t.address);
      if (!t.exists) {
        // gone: closed by an earlier run (a crash after the close landed) or by hand
        if (!prev || prev.state === 'closed') continue;
        if (!dry) this.d.store.putCloseout({ address: t.address, state: 'closed', note: prev.close_sig ? prev.note : 'gone (closed by an earlier run or by hand)' });
        this.d.log.info('lookup table is closed', { table: t.address, rung: prev.rung, lamports: prev.lamports, signature: prev.close_sig });
        report.tables.push({ table: t.address, role: (prev.role as TableRole) ?? 'unattributed', rung: prev.rung ?? undefined, state: 'closed', lamports: prev.lamports ?? 0 });
        continue;
      }
      const who = await this.attribute(t, s, keys);
      // a deactivated table: SlotHashes decides (skipped slots stretch the 513-slot rule)
      const st = t.deactivationSlot === U64_MAX ? altStatus(t.deactivationSlot, slot) : altStatus(t.deactivationSlot, slot, t.deactivationSlot < slot ? await readSlotHashes() : undefined);
      const entry: CloseoutEntry = { table: t.address, role: who.role, rung: who.rung, state: 'serving', lamports };
      report.tables.push(entry);
      const put = (f: Parameters<Store['putCloseout']>[0]) => {
        if (!dry) this.d.store.putCloseout({ role: who.role, rung: who.rung ?? null, lamports, ...f });
      };

      if (st.state !== 'active') {
        // deactivated by us earlier (or by hand): it must not be offered again, then it is closed
        if (!dry) this.d.alts.retire(t.address, who.role !== 'deployment' && who.role !== 'unattributed');
        if (st.state === 'deactivating') {
          entry.state = 'deactivating';
          entry.why = `${st.remainingBlocks} block(s) of cool-down left`;
          counts.deactivating++;
          reclaimable += lamports;
          if (prev?.state !== 'deactivating') put({ address: t.address, state: 'deactivating', deactivation_slot: Number(t.deactivationSlot) });
          continue;
        }
        entry.state = 'closeable';
        counts.closeable++;
        reclaimable += lamports;
        const busy = this.d.store.inFlightUsing(t.address);
        if (busy.length) {
          entry.why = `${busy.length} transaction(s) in flight use it`;
          continue;
        }
        if (sends >= this.policy.maxPerPass) {
          entry.why = 'per-pass limit';
          continue;
        }
        sends++;
        const o = await this.d.sender.send({
          ref: `alt:close:${t.address}`,
          kind: 'alt',
          label: `close lookup table ${t.address} (${who.role}${who.rung ? ' ' + who.rung : ''}, ${(lamports / 1e9).toFixed(6)} SOL)`,
          msg: simpleTx(this.d.payer ?? this.d.authority, [getCloseLookupTableInstruction({ address: t.address, authority: this.d.authority, recipient: this.recipient })], CU_ALT_ADMIN, { lifetime: await this.d.lifetime(), computeUnitPriceMicroLamports: this.d.priorityFeeMicroLamports }),
        });
        entry.signature = o.signature;
        if (o.status === 'confirmed') {
          entry.state = 'closed-now';
          counts.closeable--;
          reclaimable -= lamports;
          report.closed.push({ table: t.address, lamports, signature: o.signature });
          report.reclaimedLamports += lamports;
          this.m.closed.inc({ keeper: this.d.keeper, role: who.role });
          this.m.reclaimed.inc({ keeper: this.d.keeper }, lamports);
          put({ address: t.address, state: 'closed', close_sig: o.signature ?? null, deactivation_slot: Number(t.deactivationSlot) });
          this.d.log.info('lookup table closed: rent returned to the keeper wallet', {
            table: t.address,
            role: who.role,
            rung: who.rung,
            lamports,
            sol: lamports / 1e9,
            recipient: this.recipient,
            signature: o.signature,
            fee: o.result?.fee,
          });
        } else if (o.status === 'failed') {
          entry.state = 'failed';
          entry.why = o.result?.err ?? o.reason;
        } else if (o.status === 'dry') {
          // a dry run reports what it would do
          entry.state = 'closed-now';
          report.closed.push({ table: t.address, lamports });
          report.reclaimedLamports += lamports;
        } else entry.why = o.reason;
        continue;
      }

      // active
      if (who.role === 'deployment' || who.role === 'unattributed') {
        entry.state = 'kept';
        counts[who.role]++;
        if (who.role === 'unattributed') {
          entry.why = 'serves no rung this keeper can identify';
          this.warnOnce(`unattributed-${t.address}`, 'lookup table not attributed to a rung: kept', { table: t.address, addresses: t.addresses.length, lamports });
        }
        if (who.role === 'unattributed' && prev?.role !== 'unattributed') put({ address: t.address, state: 'kept' });
        continue;
      }
      const r = s.rungs.get(who.rung as Address);
      let why = r ? rungStillNeeded(r, s) : 'its rung is not on chain';
      if (!why && r && extra) why = await extra(r, s);
      if (why) {
        entry.state = 'serving';
        entry.why = why;
        counts.serving++;
        if (prev && (prev.done_since !== null || prev.state !== 'serving')) put({ address: t.address, state: 'serving', done_since: null });
        continue;
      }
      const since = prev?.done_since ?? nowS;
      if (prev?.done_since == null) put({ address: t.address, state: 'idle', done_since: since });
      reclaimable += lamports;
      if (nowS - since < this.policy.idleS) {
        entry.state = 'idle';
        entry.why = `finished; deactivates in ${this.policy.idleS - (nowS - since)} s`;
        counts.idle++;
        continue;
      }
      const busy = this.d.store.inFlightUsing(t.address);
      if (busy.length) {
        entry.state = 'idle';
        entry.why = `${busy.length} transaction(s) in flight use it`;
        counts.idle++;
        continue;
      }
      if (sends >= this.policy.maxPerPass) {
        entry.state = 'idle';
        entry.why = 'per-pass limit';
        counts.idle++;
        continue;
      }
      sends++;
      // stop offering it first: from here on no new transaction of this keeper picks it up
      if (!dry) this.d.alts.retire(t.address, true);
      const o = await this.d.sender.send({
        ref: `alt:deactivate:${t.address}`,
        kind: 'alt',
        label: `deactivate lookup table ${t.address} (${who.role} ${who.rung})`,
        msg: simpleTx(this.d.payer ?? this.d.authority, [getDeactivateLookupTableInstruction({ address: t.address, authority: this.d.authority })], CU_ALT_ADMIN, { lifetime: await this.d.lifetime(), computeUnitPriceMicroLamports: this.d.priorityFeeMicroLamports }),
      });
      entry.signature = o.signature;
      if (o.status === 'confirmed') {
        entry.state = 'deactivated-now';
        counts.deactivating++;
        report.deactivated.push(t.address);
        this.m.deactivated.inc({ keeper: this.d.keeper, role: who.role });
        put({ address: t.address, state: 'deactivating', done_since: since, deactivate_sig: o.signature ?? null, deactivation_slot: o.result?.slot === undefined ? null : Number(o.result.slot) });
        this.d.log.info('lookup table deactivated (closes after the cool-down)', { table: t.address, role: who.role, rung: who.rung, lamports, slot: o.result?.slot, signature: o.signature });
      } else if (o.status === 'failed') {
        entry.state = 'failed';
        entry.why = o.result?.err ?? o.reason;
        counts.idle++;
      } else if (o.status === 'dry') {
        entry.state = 'deactivated-now';
        report.deactivated.push(t.address);
      } else {
        entry.state = 'idle';
        entry.why = o.reason;
        counts.idle++;
      }
    }
    for (const [state, n] of Object.entries(counts)) this.m.tables.set({ keeper: this.d.keeper, state }, n);
    this.m.reclaimable.set({ keeper: this.d.keeper }, reclaimable);
    if (report.deactivated.length || report.closed.length) {
      this.d.log.info('lookup-table close-out pass', { deactivated: report.deactivated.length, closed: report.closed.length, reclaimedLamports: report.reclaimedLamports, reclaimedSol: report.reclaimedLamports / 1e9 });
    }
    return report;
  }

  /** The close-out ledger, for `/status.json`. */
  status(): Record<string, unknown> {
    const rows = this.d.store.closeouts();
    const closed = rows.filter((r) => r.state === 'closed');
    return {
      policy: this.policy,
      reclaimedLamports: closed.reduce((a, r) => a + (r.lamports ?? 0), 0),
      tables: rows,
    };
  }
}
