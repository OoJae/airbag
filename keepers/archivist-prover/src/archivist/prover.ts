/**
 * Proves touches: for every rung with open claims, plan the proofs from the
 * prints held (touch.ts), post the print Full through rec2HHDD unless a citable
 * account already holds it, and call `prove_touch` in batches that respect the
 * 64-account lock limit (≤ 20 claims, docs/CU_TABLE.md §1) and the packet limit
 * (the claims' lookup table decides how many fit). A post and the first batch
 * share one transaction when it fits (1,189–1,205 B with a proof table, CU_TABLE §4).
 *
 * Idempotent: a claim already paid (by us or anyone) is skipped by the program
 * and filtered here from fresh chain state; every send carries a ref
 * `prove:<rung>:<rule>:<publish_time>:<first claim>`.
 */
import type { Address, AddressesByLookupTableAddress, Instruction } from '@solana/kit';
import { getCreateAssociatedTokenIdempotentInstruction } from '@solana-program/token';
import {
  type AirbagContext,
  type AssetSymbol,
  CU,
  MAX_PROVE_CLAIMS_PER_TX,
  PACKET_DATA_SIZE,
  PYTH_RECEIVER_PRO,
  type PrintRef,
  type ProveClaimRef,
  ata,
  decodeEvents,
  proofAltAddresses,
  proveTouchIx,
  rungAltAddresses,
  simpleTx,
  transactionSize,
} from '@airbag/sdk';

import { fitBatches } from '../kit/batch.js';
import { errorMessage } from '../kit/log.js';
import type { Print } from '../kit/prints.js';
import type { Runtime } from '../kit/runtime.js';
import type { SendOutcome } from '../kit/sender.js';
import { type RungInfo, type Snapshot, outageActive } from '../kit/state.js';
import { type ClaimRef, type ProofPlan, planProofs, termsOf } from './touch.js';

export const ASSET_SYMBOL: Record<number, AssetSymbol> = { 0: 'SOL', 1: 'BTC', 2: 'ETH' };

export interface ProverMetrics {
  touches: import('../kit/metrics.js').Counter;
  paid: import('../kit/metrics.js').Counter;
  latency: import('../kit/metrics.js').Histogram;
}

export interface ProofResult {
  rung: Address;
  rule: 0 | 1;
  publishTime: bigint;
  claims: number;
  paid: number;
  outcomes: SendOutcome[];
}

export class Prover {
  private bountyAta?: Address | null;

  constructor(
    private readonly rt: Runtime,
    private readonly m: ProverMetrics,
    private readonly o: { bounty: boolean } = { bounty: true },
  ) {}

  /** Open claims grouped by rung (only rungs still inside their proof window, outside an outage). */
  claimsByRung(snap: Snapshot): Map<Address, { info: RungInfo; claims: ClaimRef[] }> {
    const out = new Map<Address, { info: RungInfo; claims: ClaimRef[] }>();
    if (outageActive(snap.config)) return out;
    for (const c of snap.openClaims) {
      const info = snap.rungs.get(c.claim.rung);
      if (!info) continue;
      const t = termsOf(info.rung, snap.config);
      if (snap.now > t.deadline) continue;
      let e = out.get(c.claim.rung);
      if (!e) out.set(c.claim.rung, (e = { info, claims: [] }));
      e.claims.push({ address: c.address, claim: c.claim });
    }
    return out;
  }

  /** Plans proofs for every rung from the book (no sends). */
  plan(snap: Snapshot): { info: RungInfo; plans: ProofPlan[] }[] {
    const out = [];
    for (const { info, claims } of this.claimsByRung(snap).values()) {
      const asset = ASSET_SYMBOL[info.rung.asset];
      if (!asset) continue;
      const t = termsOf(info.rung, snap.config);
      const minT0 = claims.reduce((m, c) => (c.claim.t0 < m ? c.claim.t0 : m), claims[0].claim.t0);
      const prints = this.rt.intake.book.range(asset, minT0 + t.armDelayS, t.endTs);
      const plans = planProofs(prints, claims, t, info.escrow?.singleRulePaid ?? 0n, snap.now);
      if (plans.length) out.push({ info, plans });
    }
    return out;
  }

  /** Lookup tables a proof on this rung can use (the rung table and the rung's claims table). */
  async tablesFor(ctx: AirbagContext, info: RungInfo, slot: bigint): Promise<AddressesByLookupTableAddress> {
    const want = rungAltAddresses(ctx, info.rk);
    const out: AddressesByLookupTableAddress = {};
    const rungAlt = this.rt.alts.containing([info.rk.rung, info.rk.escrow, ctx.keys.config], slot);
    if (rungAlt) out[rungAlt.address] = rungAlt.addresses;
    else {
      const t = await this.rt.alts.ensure(`rung:${info.address}`, want, () => this.rt.lifetime());
      if (t) out[t.address] = t.addresses;
    }
    const claimsAlt = this.rt.alts.byKey(`claims:${info.address}`, slot);
    if (claimsAlt) out[claimsAlt.address] = claimsAlt.addresses;
    return out;
  }

  /**
   * Keeps a per-rung table of (claim, owner USDC) pairs + the receiver PDAs, so proofs fit 20 claims
   * and a post. The rung table itself is the factory's; one is made here only if none is known
   * (the service re-scans for tables first while a rung with claims has none).
   */
  async prewarm(snap: Snapshot): Promise<void> {
    for (const { info, claims } of this.claimsByRung(snap).values()) {
      try {
        const pairs = await this.pairs(snap.ctx, claims);
        // the guardian-set PDA of the prints actually arriving (set 1 for the Pyth routers; the localnet oracle uses its own)
        const vaa = this.rt.intake.book.latest(ASSET_SYMBOL[info.rung.asset])?.signed?.vaa;
        await this.rt.alts.ensure(`claims:${info.address}`, [...(await receiverPdas(vaa)), ...pairs.flatMap((p) => [p.claim, p.ownerUsdc])], () => this.rt.lifetime());
        // the factory's rung table normally exists (the buy used it); give the table scan until 15 s
        // before the first claim arms to find it, and only then make our own
        const armAt = claims.reduce((m, c) => (c.claim.t0 < m ? c.claim.t0 : m), claims[0].claim.t0) + termsOf(info.rung, snap.config).armDelayS;
        if (!this.rt.alts.containing([info.rk.rung, info.rk.escrow], null) && snap.now >= armAt - 15n) await this.rt.alts.ensure(`rung:${info.address}`, rungAltAddresses(snap.ctx, info.rk), () => this.rt.lifetime());
      } catch (e) {
        this.rt.log.warn('prewarm lookup tables failed', { rung: info.address, error: errorMessage(e) });
      }
    }
  }

  private async pairs(ctx: AirbagContext, claims: ClaimRef[]): Promise<ProveClaimRef[]> {
    return Promise.all(claims.map(async (c) => ({ claim: c.address, ownerUsdc: await ata(c.claim.owner, ctx.keys.usdcMint) })));
  }

  private async bountyDestination(ctx: AirbagContext): Promise<Address | undefined> {
    if (!this.o.bounty) return undefined;
    if (this.bountyAta === undefined) {
      const a = await ata(this.rt.payer.address, ctx.keys.usdcMint);
      const [acc] = await this.rt.chain.getAccounts([a]);
      this.bountyAta = acc.exists ? a : null;
      if (!acc.exists) this.rt.log.info('no USDC account for the prover bounty; proving without it', { ata: a });
    }
    return this.bountyAta ?? undefined;
  }

  /** Creates any missing owner USDC account (the payout destination must exist, I7). */
  private async ensureDestinations(ctx: AirbagContext, pairs: ProveClaimRef[], owners: Address[]): Promise<void> {
    const accs = await this.rt.chain.getAccounts(pairs.map((p) => p.ownerUsdc));
    const missing = accs.map((a, i) => (a.exists ? -1 : i)).filter((i) => i >= 0);
    if (!missing.length) return;
    const ixs = missing.map((i) =>
      getCreateAssociatedTokenIdempotentInstruction({ payer: this.rt.payer, ata: pairs[i].ownerUsdc, owner: owners[i], mint: ctx.keys.usdcMint }),
    );
    for (let k = 0; k < ixs.length; k += 6) {
      await this.rt.sender.send({
        ref: `ata:${pairs[missing[k]].ownerUsdc}`,
        kind: 'ata',
        label: `create ${Math.min(6, ixs.length - k)} payout USDC account(s)`,
        msg: simpleTx(this.rt.payer, ixs.slice(k, k + 6), 200_000, { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports }),
      });
    }
  }

  /** Executes every plan; returns what landed. */
  async proveAll(snap: Snapshot): Promise<ProofResult[]> {
    const out: ProofResult[] = [];
    for (const { info, plans } of this.plan(snap)) {
      for (const plan of plans) {
        try {
          out.push(await this.execute(snap, info, plan));
        } catch (e) {
          this.rt.log.error('proof failed', { rung: info.address, rule: plan.rule, publishTime: plan.a.publishTime, error: errorMessage(e) });
        }
      }
    }
    return out;
  }

  async execute(snap: Snapshot, info: RungInfo, plan: ProofPlan): Promise<ProofResult> {
    const ctx = snap.ctx;
    const asset = ASSET_SYMBOL[info.rung.asset];
    this.m.touches.inc({ asset, rule: plan.rule === 0 ? 'a' : 'b' });
    const pairs = await this.pairs(ctx, plan.claims);
    await this.ensureDestinations(ctx, pairs, plan.claims.map((c) => c.claim.owner));
    const bountyDestination = await this.bountyDestination(ctx);
    const slot = await this.rt.alts.refreshRoot(); // tables must be rooted to be usable (kit/alts.ts)
    const alts = await this.tablesFor(ctx, info, slot);
    const refBase = `prove:${info.address}:${plan.rule}:${plan.a.publishTime}${plan.b ? ':' + plan.b.publishTime : ''}`;
    this.rt.log.info('touch: proving', { rung: info.address, asset, rule: plan.rule, publishTime: plan.a.publishTime, price: plan.a.price, claims: plan.claims.length, cover: plan.cover });

    const legs: Print[] = plan.b ? [plan.a, plan.b] : [plan.a];
    const purposes = legs.map((_, i) => `touch-${asset}-${i ? 'b' : 'a'}`);
    const run = async (): Promise<SendOutcome[]> => {
      // where each leg lives on-chain: a citable account, or our price account after a post
      const refs: PrintRef[] = [];
      const posts: { ix: Instruction; leg: Print; account: Address; purpose: string }[] = [];
      for (const [i, leg] of legs.entries()) {
        if (leg.onchain?.citable) {
          refs.push({ priceUpdate: leg.onchain.address, receiver: leg.onchain.receiver });
          continue;
        }
        if (!leg.signed) throw new Error('print is neither citable nor signed');
        const acct = await this.rt.postbox.account(purposes[i]);
        posts.push({ ix: await this.rt.postbox.postIx(acct, leg.signed), leg, account: acct.address, purpose: purposes[i] });
        refs.push({ priceUpdate: acct.address, receiver: PYTH_RECEIVER_PRO });
      }
      const build = (part: ProveClaimRef[], withPost: Instruction[]) => async () =>
        simpleTx(
          this.rt.payer,
          [...withPost, proveTouchIx(ctx, this.rt.payer, info.rk, { rule: plan.rule, priceA: refs[0], priceB: refs[1], bountyDestination, claims: part })],
          CU.proveBase + CU.provePerClaim * part.length + (withPost.length ? CU.pythPost * withPost.length : 0),
          { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports },
          alts,
        );
      const outcomes: SendOutcome[] = [];
      // never post a print the proof could not use: the proof alone must fit for one claim
      if (transactionSize(await build(pairs.slice(0, 1), [])()) > PACKET_DATA_SIZE) {
        this.rt.log.warn('touch: proof does not fit a packet yet (lookup tables warming up); not posting', { rung: info.address });
        return outcomes;
      }
      let first = pairs;
      // one post in the same transaction as the first batch when it fits
      if (posts.length === 1) {
        try {
          const [b] = await fitBatches(pairs, MAX_PROVE_CLAIMS_PER_TX, (part) => build(part, [posts[0].ix])());
          const o = await this.rt.sender.send({ ref: `${refBase}:${pairs[0].claim}`, kind: 'prove', label: `post + prove_touch (${b.items.length} claims)`, msg: b.msg });
          outcomes.push(o);
          this.recordPost(posts[0], o, asset, `${refBase}`);
          first = pairs.slice(b.items.length);
          posts.length = 0;
          if (o.status === 'failed') return outcomes;
        } catch {
          /* the post does not fit beside even one claim: post alone first */
        }
      }
      for (const p of posts) {
        const o = await this.rt.sender.send({
          ref: `post:${p.purpose}:${p.leg.publishTime}:${refBase}`,
          kind: 'post',
          label: `post_update_atomic ${asset} @${p.leg.publishTime} (rec2HHDD, Full)`,
          msg: simpleTx(this.rt.payer, [p.ix], CU.pythPost, { lifetime: await this.rt.lifetime(), computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports }),
        });
        outcomes.push(o);
        this.recordPost(p, o, asset, refBase);
        if (o.status === 'failed') return outcomes;
      }
      for (const b of await fitBatches(first, MAX_PROVE_CLAIMS_PER_TX, (part) => build(part, [])())) {
        outcomes.push(await this.rt.sender.send({ ref: `${refBase}:${b.items[0].claim}`, kind: 'prove', label: `prove_touch rule ${plan.rule === 0 ? 'a' : 'b'} (${b.items.length} claims)`, msg: b.msg }));
      }
      return outcomes;
    };
    const outcomes = await this.withPurposes(purposes.slice(0, legs.length), run);
    let paid = 0;
    for (const o of outcomes) {
      if (o.status !== 'confirmed' || !o.result?.logs) continue;
      const ev = decodeEvents(o.result.logs, ctx.ids);
      paid += ev.filter((e) => e.name === 'ClaimPaid').length;
    }
    if (paid) {
      this.m.paid.inc({ asset, rule: plan.rule === 0 ? 'a' : 'b' }, paid);
      this.m.latency.observe({ asset }, Math.max(0, Date.now() / 1000 - Number(plan.a.publishTime)));
      for (const c of plan.claims) this.rt.store.run('INSERT OR IGNORE INTO proofs (claim, rung, rule, publish_time, created_at) VALUES (?,?,?,?,?)', c.address, info.address, plan.rule, Number(plan.a.publishTime), Date.now());
    }
    this.rt.log.info('touch: proof done', { rung: info.address, rule: plan.rule, claims: plan.claims.length, paid, txs: outcomes.map((o) => `${o.label}: ${o.status}`) });
    return { rung: info.address, rule: plan.rule, publishTime: plan.a.publishTime, claims: plan.claims.length, paid, outcomes };
  }

  private async withPurposes<T>(purposes: string[], fn: () => Promise<T>): Promise<T> {
    const [p, ...rest] = purposes;
    if (!p) return fn();
    return this.rt.postbox.with(p, () => this.withPurposes(rest, fn));
  }

  private recordPost(p: { leg: Print; account: Address; purpose: string }, o: SendOutcome, asset: AssetSymbol, ref: string): void {
    if (o.status !== 'confirmed') return;
    this.rt.store.insertPost({
      asset,
      feed: p.leg.feedId,
      publish_time: Number(p.leg.publishTime),
      price: p.leg.price.toString(),
      conf: p.leg.conf.toString(),
      exponent: p.leg.exponent,
      account: p.account,
      signature: o.signature ?? null,
      slot: o.result?.slot === undefined ? null : Number(o.result.slot),
      purpose: p.purpose,
      source: p.leg.sources.join('+'),
      ref,
    });
  }
}

/**
 * The receiver PDAs a post needs (config, treasury 0, guardian set) depend only on
 * the VAA's guardian-set index; every router VAA today uses set 1 (NOTES.md §1.1).
 * This 5-byte header (version 1, index 1) is all `proofAltAddresses` reads.
 */
const SAMPLE_VAA_HEADER = Uint8Array.of(1, 0, 0, 0, 1);

let receiverPdaCache: Promise<Address[]> | undefined;
/**
 * rec2HHDD config, treasury 0 and the Pro-compatible Wormhole receiver's guardian set
 * (what a post adds): set 1 by default, or the set a given VAA names.
 */
export function receiverPdas(vaa?: Uint8Array): Promise<Address[]> {
  if (vaa && vaa.length >= 5 && new DataView(vaa.buffer, vaa.byteOffset, vaa.byteLength).getUint32(1, false) !== 1) return proofAltAddresses([], { vaa });
  return (receiverPdaCache ??= proofAltAddresses([], { vaa: SAMPLE_VAA_HEADER }));
}
