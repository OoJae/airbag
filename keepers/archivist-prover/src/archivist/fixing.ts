/**
 * The 5-checkpoint fixing, settlement and expiry.
 *
 * Rules (docs/ARCHITECTURE.md §4.5; crates/airbag_guard/src/fixing.rs, pyth.rs
 * `check_checkpoint_at_or_after`, `supersedes`, `equivocates`):
 * - slot k ∈ 0..4 fixes t_k = T + offset_k (0, 15, 30, 45, 60 s) with the EARLIEST
 *   valid Full print in [t_k, t_k + max_lag] (10 s): prev_publish_time < publish_time,
 *   conf ≤ checkpoint_max_conf_bps (1 %), price > 0. Slot 5 (fallback) is the earliest
 *   print at or after T + 60 s, recordable only from T + 72 h. A regular slot takes
 *   no FIRST record from T + 72 h on (R5);
 * - for 10 minutes after a record (restarted at the end of an oracle outage, M2)
 *   anyone may replace it with a strictly earlier valid print, or void it with a
 *   different valid message of the same publish time;
 * - `settle_rungs` once all five slots count and are final; `fallback_settle` from
 *   T + 72 h with ≥ 3 final slots (else the fallback slot);
 * - claims expire after T + grace + extension, never during an outage.
 * The keeper records each slot as soon as it holds the print that cannot be beaten
 * (publish_time == t_k) or, failing that, once the slot's window has closed and
 * every source has been heard; it then watches the window and challenges with a
 * strictly earlier print if someone recorded a later one.
 */
import type { Address } from '@solana/kit';
import {
  type AirbagContext,
  CU,
  MAX_EXPIRE_CLAIMS_PER_TX,
  MAX_SETTLE_RUNGS_PER_TX,
  PYTH_RECEIVER_PRO,
  type PrintRef,
  expireBatchIx,
  recordCheckpointIx,
  settleRungsIx,
  simpleTx,
  type rungs as rungsGen,
} from '@airbag/sdk';

import { fitBatches } from '../kit/batch.js';
import { errorMessage } from '../kit/log.js';
import type { Print } from '../kit/prints.js';
import type { Runtime } from '../kit/runtime.js';
import type { SendOutcome } from '../kit/sender.js';
import { CK_CHAINLINK, CK_EMPTY, CK_RECORDED, RUNG_LIVE, type RungInfo, type Snapshot, outageActive, proofDeadline } from '../kit/state.js';
import { ASSET_SYMBOL, receiverPdas } from './prover.js';

export const NUM_CHECKPOINTS = 5;
export const FALLBACK_SLOT = 5;

export interface FixingPolicy {
  offsets: bigint[];
  maxLagS: bigint;
  maxConfBps: bigint;
  challengeWindowS: bigint;
  fallbackAfterS: bigint;
  minFallback: number;
}

export function fixingPolicy(p: rungsGen.PolicyParams): FixingPolicy {
  return {
    offsets: p.checkpointOffsetsS,
    maxLagS: p.checkpointMaxLagS,
    maxConfBps: p.checkpointMaxConfBps,
    challengeWindowS: p.challengeWindowS,
    fallbackAfterS: p.fallbackAfterS,
    minFallback: p.minFallbackCheckpoints,
  };
}

export function checkpointTime(endTs: bigint, p: FixingPolicy, slot: number): bigint {
  return endTs + (slot < NUM_CHECKPOINTS ? p.offsets[slot] : p.offsets[NUM_CHECKPOINTS - 1]);
}

export function slotMaxLag(p: FixingPolicy, slot: number): bigint {
  return slot === FALLBACK_SLOT ? 1n << 60n : p.maxLagS;
}

/** May slot `slot` get its FIRST record at `now`? (fixing.rs `fresh_record_allowed`) */
export function freshRecordAllowed(slot: number, now: bigint, endTs: bigint, p: FixingPolicy): boolean {
  if (now < checkpointTime(endTs, p, slot)) return false;
  const due = endTs + p.fallbackAfterS;
  if (slot === FALLBACK_SLOT) return now >= due;
  return now < due;
}

/** A print a slot accepts (pyth.rs `check_checkpoint_at_or_after`). */
export function validForSlot(pr: Pick<Print, 'publishTime' | 'prevPublishTime' | 'price' | 'conf'>, tk: bigint, maxLag: bigint, maxConfBps: bigint): boolean {
  return pr.publishTime >= tk && pr.prevPublishTime < pr.publishTime && pr.publishTime - tk <= maxLag && pr.price > 0n && pr.conf * 10_000n <= maxConfBps * pr.price;
}

/** The earliest valid print for the slot among `prints`. */
export function bestForSlot(prints: Print[], tk: bigint, maxLag: bigint, maxConfBps: bigint, usable: (p: Print) => boolean = (p) => Boolean(p.signed || p.onchain?.citable)): Print | undefined {
  let best: Print | undefined;
  for (const p of prints) if (usable(p) && validForSlot(p, tk, maxLag, maxConfBps) && (!best || p.publishTime < best.publishTime)) best = p;
  return best;
}

/** When a record's challenge window closes (restarted at the last outage end, M2). */
export function windowClosesAt(rec: rungsGen.CheckpointRecord, lastOutageEnd: bigint, p: FixingPolicy): bigint {
  return (rec.recordedAt > lastOutageEnd ? rec.recordedAt : lastOutageEnd) + p.challengeWindowS;
}

export type Challenge = { kind: 'replace' | 'void'; print: Print };

/** Would `ours` change a recorded slot? Strictly earlier → replace; same second, other content → void. */
export function challengeFor(rec: rungsGen.CheckpointRecord, ours: Print | undefined, conflicts: Print[]): Challenge | undefined {
  if (rec.status !== CK_RECORDED) return undefined;
  if (ours && ours.publishTime < rec.publishTime) return { kind: 'replace', print: ours };
  const differ = (c: Print) => c.publishTime === rec.publishTime && (c.prevPublishTime !== rec.prevPublishTime || c.price !== rec.price || c.conf !== rec.conf || c.exponent !== rec.exponent);
  const v = [ours, ...conflicts].find((c): c is Print => Boolean(c && differ(c)));
  return v ? { kind: 'void', print: v } : undefined;
}

/** Are all five slots counted and final? (fixing.rs `settle_normal`) */
export function settleReady(f: rungsGen.Fixing, now: bigint, lastOutageEnd: bigint, p: FixingPolicy): boolean {
  for (let k = 0; k < NUM_CHECKPOINTS; k++) {
    const c = f.checkpoints[k];
    if (c.status !== CK_RECORDED && c.status !== CK_CHAINLINK) return false;
    if (now < windowClosesAt(c, lastOutageEnd, p)) return false;
  }
  return true;
}

/** Fallback settlement possible? (fixing.rs `settle_fallback`) */
export function fallbackReady(f: rungsGen.Fixing, now: bigint, lastOutageEnd: bigint, p: FixingPolicy): boolean {
  if (now < f.endTs + p.fallbackAfterS) return false;
  let n = 0;
  for (let k = 0; k < NUM_CHECKPOINTS; k++) {
    const c = f.checkpoints[k];
    const counts = c.status === CK_RECORDED || c.status === CK_CHAINLINK;
    if (!counts) continue;
    if (now < windowClosesAt(c, lastOutageEnd, p)) return false;
    n++;
  }
  if (n >= p.minFallback) return true;
  const fb = f.checkpoints[FALLBACK_SLOT];
  return (fb.status === CK_RECORDED || fb.status === CK_CHAINLINK) && now >= windowClosesAt(fb, lastOutageEnd, p);
}

export interface FixingMetrics {
  checkpoints: import('../kit/metrics.js').Counter;
  settlements: import('../kit/metrics.js').Counter;
  expired: import('../kit/metrics.js').Counter;
}

export class Fixer {
  constructor(
    private readonly rt: Runtime,
    private readonly m: FixingMetrics,
    private readonly o: { recordMarginS: bigint } = { recordMarginS: 5n },
  ) {}

  private rungsOf(snap: Snapshot, fixing: Address): RungInfo[] {
    return [...snap.rungs.values()].filter((r) => r.rung.fixing === fixing);
  }

  /** Where a print lives on-chain for an instruction: a citable account, or a post into our account first. */
  private async placed(p: Print, purpose: string): Promise<{ ref: PrintRef; post?: import('@solana/kit').Instruction; account: Address }> {
    if (p.onchain?.citable) return { ref: { priceUpdate: p.onchain.address, receiver: p.onchain.receiver }, account: p.onchain.address };
    if (!p.signed) throw new Error('print is neither citable nor signed');
    const acct = await this.rt.postbox.account(purpose);
    return { ref: { priceUpdate: acct.address, receiver: PYTH_RECEIVER_PRO }, post: await this.rt.postbox.postIx(acct, p.signed), account: acct.address };
  }

  /** Post (when needed) + record/challenge, in one transaction when it fits. */
  private async recordSlot(ctx: AirbagContext, fixingAddr: Address, asset: string, slot: number, p: Print, challenge: false | 'replace' | 'void'): Promise<SendOutcome[]> {
    const purpose = `ck-${asset}`;
    return this.rt.postbox.with(purpose, async () => {
      const where = await this.placed(p, purpose);
      const ix = recordCheckpointIx(ctx, this.rt.payer, fixingAddr, slot, where.ref, challenge !== false);
      const verb = challenge === false ? 'record_checkpoint' : `challenge_checkpoint (${challenge})`;
      const ref = `ck:${fixingAddr}:${slot}:${challenge || 'record'}:${p.publishTime}`;
      const alts = this.rt.alts.covering([ctx.keys.config, ...(await receiverPdas())]);
      const common = { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports };
      const out: SendOutcome[] = [];
      if (where.post) {
        const together = simpleTx(this.rt.payer, [where.post, ix], CU.pythPost + CU.checkpoint, common, alts);
        const fits = (await fitBatches([0], 1, () => together).catch(() => [])).length === 1;
        if (fits) {
          const o = await this.rt.sender.send({ ref, kind: 'checkpoint', label: `post + ${verb} slot ${slot} @${p.publishTime}`, msg: together });
          this.recordPost(asset, p, where.account, o, purpose, ref);
          return [o];
        }
        const po = await this.rt.sender.send({ ref: `post:${ref}`, kind: 'post', label: `post_update_atomic ${asset} @${p.publishTime} (checkpoint)`, msg: simpleTx(this.rt.payer, [where.post], CU.pythPost, common) });
        this.recordPost(asset, p, where.account, po, purpose, ref);
        out.push(po);
        if (po.status === 'failed') return out;
      }
      out.push(await this.rt.sender.send({ ref, kind: 'checkpoint', label: `${verb} slot ${slot} @${p.publishTime}`, msg: simpleTx(this.rt.payer, [ix], CU.checkpoint, common, alts) }));
      return out;
    });
  }

  private recordPost(asset: string, p: Print, account: Address, o: SendOutcome, purpose: string, ref: string): void {
    if (o.status !== 'confirmed') return;
    this.rt.store.insertPost({ asset, feed: p.feedId, publish_time: Number(p.publishTime), price: p.price.toString(), conf: p.conf.toString(), exponent: p.exponent, account, signature: o.signature ?? null, slot: o.result?.slot === undefined ? null : Number(o.result.slot), purpose, source: p.sources.join('+'), ref });
  }

  /** Records due slots, challenges later records, settles, falls back. */
  async run(snap: Snapshot): Promise<void> {
    const p = fixingPolicy(snap.config.params.policy);
    const outage = outageActive(snap.config);
    for (const [addr, f] of snap.fixings) {
      if (snap.now < f.endTs) continue;
      const rungs = this.rungsOf(snap, addr);
      const asset = ASSET_SYMBOL[f.asset];
      if (!asset) continue;
      try {
        if (!f.settled && !outage) {
          for (let slot = 0; slot <= FALLBACK_SLOT; slot++) await this.slot(snap, addr, f, asset, slot, p);
        }
        await this.settle(snap, addr, f, rungs, p, outage);
      } catch (e) {
        this.rt.log.error('fixing step failed', { fixing: addr, error: errorMessage(e) });
      }
    }
  }

  private async slot(snap: Snapshot, addr: Address, f: rungsGen.Fixing, asset: 'BTC' | 'SOL' | 'ETH', slot: number, p: FixingPolicy): Promise<void> {
    const tk = checkpointTime(f.endTs, p, slot);
    const lag = slotMaxLag(p, slot);
    const rec = f.checkpoints[slot];
    if (snap.now < tk) return;
    if (rec.status === CK_EMPTY) {
      if (!freshRecordAllowed(slot, snap.now, f.endTs, p)) return;
      // regular slots before 72 h only need a fallback when something is missing; the fallback slot only then
      if (slot === FALLBACK_SLOT && f.checkpoints.slice(0, NUM_CHECKPOINTS).filter((c) => c.status === CK_RECORDED || c.status === CK_CHAINLINK).length >= p.minFallback) return;
      const hi = slot === FALLBACK_SLOT ? snap.now : tk + lag;
      await this.rt.intake.atOrAfter(asset, tk, hi - tk); // Hermes: the first print at or after t_k
      const best = bestForSlot(this.rt.intake.book.range(asset, tk, hi), tk, lag, p.maxConfBps);
      if (!best) {
        if (slot < NUM_CHECKPOINTS && snap.now > tk + lag + this.o.recordMarginS) this.rt.log.warn('no valid print for a due checkpoint yet', { fixing: addr, slot, tk });
        return;
      }
      // record now only if nothing earlier can still appear
      const final = best.publishTime === tk || snap.now >= tk + lag + this.o.recordMarginS || slot === FALLBACK_SLOT;
      if (!final) return;
      const out = await this.recordSlot(snap.ctx, addr, asset, slot, best, false);
      if (out.at(-1)?.status === 'confirmed') this.m.checkpoints.inc({ asset, action: 'record' });
      return;
    }
    // recorded by someone: challenge it if we hold a strictly earlier print, or an equivocating one
    if (rec.status !== CK_RECORDED) return;
    if (snap.now >= windowClosesAt(rec, snap.config.lastOutageEnd, p)) return;
    const ours = bestForSlot(this.rt.intake.book.range(asset, tk, slot === FALLBACK_SLOT ? snap.now : tk + lag), tk, lag, p.maxConfBps);
    const ch = challengeFor(rec, ours, this.rt.intake.book.conflictsAt(asset, rec.publishTime).filter((c) => validForSlot(c, tk, lag, p.maxConfBps) && (c.signed || c.onchain?.citable)));
    if (!ch) return;
    this.rt.log.warn('challenging a checkpoint', { fixing: addr, slot, kind: ch.kind, recorded: rec.publishTime, ours: ch.print.publishTime });
    const out = await this.recordSlot(snap.ctx, addr, asset, slot, ch.print, ch.kind);
    if (out.at(-1)?.status === 'confirmed') this.m.checkpoints.inc({ asset, action: ch.kind });
  }

  private async settle(snap: Snapshot, addr: Address, f: rungsGen.Fixing, rungs: RungInfo[], p: FixingPolicy, outage: boolean): Promise<void> {
    const live = rungs.filter((r) => r.rung.status === RUNG_LIVE);
    if (f.settled && !live.length) return;
    if (outage) return;
    const normal = !f.settled && settleReady(f, snap.now, snap.config.lastOutageEnd, p);
    const fallback = !f.settled && !normal && fallbackReady(f, snap.now, snap.config.lastOutageEnd, p);
    if (!f.settled && !normal && !fallback) return;
    const isFallback = !f.settled && fallback;
    const pairs = live.map((r) => ({ rung: r.address, market: r.rk.market }));
    const tables = this.rt.alts.covering(pairs.flatMap((x) => [x.rung, x.market]));
    const common = { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports };
    const batches = pairs.length
      ? await fitBatches(pairs, MAX_SETTLE_RUNGS_PER_TX, (part) => simpleTx(this.rt.payer, [settleRungsIx(snap.ctx, addr, part, isFallback)], CU.settleBase + CU.settlePerRung * part.length, common, tables))
      : [{ items: [], msg: simpleTx(this.rt.payer, [settleRungsIx(snap.ctx, addr, [], isFallback)], CU.settleBase, common), size: 0 }];
    for (const b of batches) {
      const o = await this.rt.sender.send({ ref: `settle:${addr}:${b.items.map((x) => x.rung).join(',')}`, kind: 'settle', label: `${isFallback ? 'fallback_settle' : 'settle_rungs'} (${b.items.length} rungs)`, msg: b.msg });
      if (o.status === 'confirmed') this.m.settlements.inc({ asset: ASSET_SYMBOL[f.asset], mode: isFallback ? 'fallback' : 'median' }, Math.max(b.items.length, 1));
    }
  }

  /** Expires every open claim past its rung's proof deadline (after the prover had its chance). */
  async expire(snap: Snapshot): Promise<number> {
    if (outageActive(snap.config)) return 0;
    const byRung = new Map<Address, Address[]>();
    for (const c of snap.openClaims) {
      const info = snap.rungs.get(c.claim.rung);
      if (!info || snap.now <= proofDeadline(info.rung, snap.config)) continue;
      const l = byRung.get(c.claim.rung) ?? [];
      l.push(c.address);
      byRung.set(c.claim.rung, l);
    }
    let n = 0;
    for (const [rung, claims] of byRung) {
      const info = snap.rungs.get(rung)!;
      const tables = this.rt.alts.covering([info.rk.rung, info.rk.escrow, ...claims]);
      const common = { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports };
      for (const b of await fitBatches(claims, Math.min(40, MAX_EXPIRE_CLAIMS_PER_TX), (part) => simpleTx(this.rt.payer, [expireBatchIx(snap.ctx, this.rt.payer, info.rk, part)], CU.expireBase + CU.expirePerClaim * part.length, common, tables))) {
        const o = await this.rt.sender.send({ ref: `expire:${rung}:${b.items[0]}:${b.items.length}`, kind: 'expire', label: `expire_batch (${b.items.length} claims)`, msg: b.msg });
        if (o.status === 'confirmed') {
          n += b.items.length;
          this.m.expired.inc({ asset: ASSET_SYMBOL[info.rung.asset] }, b.items.length);
        }
      }
    }
    return n;
  }
}
