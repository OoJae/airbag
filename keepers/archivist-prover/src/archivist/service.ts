/**
 * The archivist-prover: one loop that (1) keeps the price intake running, (2)
 * re-reads chain state, (3) proves touches as soon as a print reaches a barrier,
 * (4) records and defends the 5 checkpoints, settles, and (5) expires claims after
 * the proof window. Every step is idempotent: a restart re-derives everything from
 * the chain and the store's in-flight transaction refs.
 */
import type { Address } from '@solana/kit';

import type { CloseoutReport } from '../kit/closeout.js';
import { errorMessage } from '../kit/log.js';
import type { Migration } from '../kit/store.js';
import type { Runtime } from '../kit/runtime.js';
import { type Snapshot, loadSnapshot } from '../kit/state.js';
import { sleep } from '../kit/prints.js';
import { Fixer } from './fixing.js';
import { ASSET_SYMBOL, type ProofResult, Prover } from './prover.js';
import { isThrough, termsOf } from './touch.js';

export const ARCHIVIST_MIGRATIONS: Migration[] = [
  {
    id: 'archivist-001',
    sql: `
      CREATE TABLE IF NOT EXISTS proofs (
        claim TEXT PRIMARY KEY,
        rung TEXT NOT NULL,
        rule INTEGER NOT NULL,
        publish_time INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
];

export interface ArchivistOptions {
  /** Main tick (state refresh, checkpoints, settlement) in ms. */
  tickMs: number;
  /** Pay the prover bounty to the keeper's USDC account when it exists. */
  bounty: boolean;
  /** Keep per-rung lookup tables of claim pairs (20 claims and a post per transaction). */
  prewarmTables: boolean;
}

export const DEFAULT_ARCHIVIST: ArchivistOptions = { tickMs: 2_000, bounty: true, prewarmTables: true };

export interface TickReport {
  now: bigint;
  rungs: number;
  openClaims: number;
  fixings: number;
  proofs: ProofResult[];
  expired: number;
  alarms: { asset: string; ageS: number | undefined; firing: boolean }[];
  closeout?: CloseoutReport;
}

export class Archivist {
  readonly prover: Prover;
  readonly fixer: Fixer;
  private last?: Snapshot;
  private lastTickMs = 0;
  private proveSoon = false;
  private readonly g;

  constructor(
    readonly rt: Runtime,
    readonly o: ArchivistOptions = DEFAULT_ARCHIVIST,
  ) {
    const r = rt.reg;
    this.prover = new Prover(
      rt,
      {
        touches: r.counter('airbag_touches_total', 'Touch proofs attempted, by asset and rule'),
        paid: r.counter('airbag_claims_paid_total', 'Claims paid by this prover, by asset and rule'),
        latency: r.histogram('airbag_payout_latency_seconds', 'Seconds from the touching print publish time to the confirmed payout', [2, 4, 6, 8, 10, 15, 20, 30, 60, 120]),
      },
      { bounty: o.bounty },
    );
    this.fixer = new Fixer(rt, {
      checkpoints: r.counter('airbag_checkpoints_total', 'Checkpoint records and challenges sent by this keeper'),
      settlements: r.counter('airbag_rungs_settled_total', 'Rungs settled by this keeper, by mode'),
      expired: r.counter('airbag_claims_expired_total', 'Claims expired by this keeper'),
    });
    this.g = {
      open: r.gauge('airbag_open_claims', 'Open claims, by asset'),
      cover: r.gauge('airbag_open_cover_usdc', 'Open cover in USDC, by asset'),
      coverage: r.gauge('airbag_reserve_coverage_ratio', 'Reserve balance / locked cover (I1: must stay >= 1)'),
      alarm: r.gauge('airbag_alarm', 'Active alarms (1 = firing), by kind and asset'),
      lastTick: r.gauge('airbag_keeper_last_tick_seconds', 'Unix time of the last completed tick'),
      sol: r.gauge('airbag_keeper_sol_lamports', 'Lamports of the keeper key'),
    };
    // a print that reaches a barrier wakes the prover immediately
    rt.intake.book.onPrint((p, isNew) => {
      if (!isNew || !this.last) return;
      for (const c of this.last.openClaims) {
        const info = this.last.rungs.get(c.claim.rung);
        if (!info || ASSET_SYMBOL[info.rung.asset] !== p.asset) continue;
        if (isThrough(p, termsOf(info.rung, this.last.config))) {
          this.proveSoon = true;
          return;
        }
      }
    });
  }

  async snapshot(): Promise<Snapshot> {
    const s = await loadSnapshot(this.rt.chain, { ids: this.rt.cfg.ids, usdcMint: this.rt.cfg.usdcMint, tablesVersion: this.rt.cfg.tablesVersion, claims: true, assets: this.rt.assetIds });
    this.last = s;
    return s;
  }

  private gauges(s: Snapshot): void {
    const per = new Map<string, { n: number; cover: bigint }>();
    for (const c of s.openClaims) {
      const info = s.rungs.get(c.claim.rung);
      const a = info ? (ASSET_SYMBOL[info.rung.asset] ?? '?') : '?';
      const e = per.get(a) ?? { n: 0, cover: 0n };
      e.n++;
      e.cover += c.claim.cover;
      per.set(a, e);
    }
    for (const a of this.rt.cfg.assets) {
      const e = per.get(a) ?? { n: 0, cover: 0n };
      this.g.open.set({ asset: a }, e.n);
      this.g.cover.set({ asset: a }, Number(e.cover) / 1e6);
    }
    if (s.reserveBalance !== undefined) {
      const locked = s.vault.lockedTotal;
      const ratio = locked === 0n ? Infinity : Number(s.reserveBalance) / Number(locked);
      this.g.coverage.set({}, ratio);
      const firing = ratio < 1;
      if (firing && this.g.alarm.get({ kind: 'reserve_coverage', asset: 'all' }) !== 1) this.rt.log.alarm('reserve_coverage', 'reserve below open cover (I1)', { reserve: s.reserveBalance, locked });
      this.g.alarm.set({ kind: 'reserve_coverage', asset: 'all' }, firing ? 1 : 0);
    }
  }

  private lastDiscoverMs = 0;

  /**
   * Finds the lookup tables of the rung factory (rung tables buyers use too), the vault keeper and
   * our own: every 5 minutes, or every 10 s while a rung with open claims has no known rung table
   * (the factory's table of a rung younger than the last scan: without this the prover made its
   * own copy of it, rent and all — seen on the localnet, 2026-11-25).
   */
  async discoverTables(s: Snapshot, force = false): Promise<void> {
    if (Date.now() - this.lastDiscoverMs < (force ? 10_000 : 300_000)) return;
    this.lastDiscoverMs = Date.now();
    try {
      const n = await this.rt.alts.discover([s.config.params.rungFactory, s.vault.params.keeper, this.rt.payer.address]);
      this.rt.log.debug('lookup tables discovered', { tables: n });
    } catch (e) {
      this.rt.log.warn('lookup table discovery failed', { error: errorMessage(e) });
    }
  }

  /** One full pass. */
  async tick(): Promise<TickReport> {
    await this.rt.alts.refreshRoot().catch(() => undefined);
    // drop tables their owner deactivated (the factory's close-out): never used during the cool-down
    await this.rt.alts.refreshKnown().catch((e) => this.rt.log.warn('lookup table refresh failed', { error: errorMessage(e) }));
    const s = await this.snapshot();
    this.gauges(s);
    const uncovered = [...this.prover.claimsByRung(s).values()].some(({ info }) => !this.rt.alts.containing([info.rk.rung, info.rk.escrow], null));
    await this.discoverTables(s, uncovered);
    const alarms = await this.rt.intake.checkAlarms();
    if (this.o.prewarmTables && !this.rt.sender.dryRun) await this.prover.prewarm(s);
    const proofs = await this.prover.proveAll(s);
    // proofs change claims: refresh before the fixing/expiry steps
    const s2 = proofs.length ? await this.snapshot() : s;
    await this.fixer.run(s2);
    const expired = await this.fixer.expire(s2);
    // this keeper's own tables (claims tables, a rung table it had to make) once their rung has finished
    const closeout = await this.rt.closeout.run(expired ? await this.snapshot() : s2).catch((e) => {
      this.rt.log.warn('lookup-table close-out failed', { error: errorMessage(e) });
      return undefined;
    });
    this.lastTickMs = Date.now();
    this.g.lastTick.set({}, Math.floor(this.lastTickMs / 1000));
    try {
      this.g.sol.set({}, Number(await this.rt.chain.balance(this.rt.payer.address)));
    } catch {
      /* balance is telemetry only */
    }
    return { now: s.now, rungs: s.rungs.size, openClaims: s.openClaims.length, fixings: s.fixings.size, proofs, expired, alarms, closeout };
  }

  healthy(): boolean {
    return Date.now() - this.lastTickMs < Math.max(30_000, this.o.tickMs * 10);
  }

  /** Runs until `signal` aborts: the intake loops plus ticks (a touching print triggers an early proof pass). */
  async run(signal: AbortSignal): Promise<void> {
    const intake = this.rt.intake.run(signal).catch((e) => this.rt.log.error('intake stopped', { error: errorMessage(e) }));
    let next = 0;
    while (!signal.aborted) {
      const due = Date.now() >= next;
      if (due || this.proveSoon) {
        const early = !due;
        this.proveSoon = false;
        try {
          if (early && this.last) {
            const s = await this.snapshot();
            await this.prover.proveAll(s);
          } else {
            await this.tick();
            next = Date.now() + this.o.tickMs;
          }
        } catch (e) {
          this.rt.log.error('tick failed', { error: errorMessage(e) });
          next = Date.now() + this.o.tickMs;
        }
      }
      await sleep(200, signal);
    }
    await intake;
  }

  /** A JSON status for `/status.json` and the `status` command. */
  status(): Record<string, unknown> {
    const s = this.last;
    return {
      lastTick: this.lastTickMs ? new Date(this.lastTickMs).toISOString() : null,
      hermes: this.rt.intake.hermesActive,
      prints: Object.fromEntries(this.rt.cfg.assets.map((a) => [a, { latest: this.rt.intake.book.latest(a)?.publishTime ?? null, held: this.rt.intake.book.size(a) }])),
      rungs: s ? [...s.rungs.values()].map((r) => ({ rung: r.address, asset: ASSET_SYMBOL[r.rung.asset], direction: r.rung.direction, barrierE8: r.rung.barrierE8, endTs: r.rung.endTs, status: r.rung.status })) : [],
      openClaims: s?.openClaims.length ?? null,
      fixings: s ? [...s.fixings.entries()].map(([a, f]) => ({ fixing: a as Address, endTs: f.endTs, settled: f.settled, slots: f.checkpoints.map((c) => c.status) })) : [],
      closeout: this.rt.closeout.status(),
    };
  }
}
