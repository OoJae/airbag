/**
 * The rung-factory keeper. Each tick, capital-safety steps first:
 *  1. breakers (pm-AMM redeploy halt/clear, 4σ move, wide-conf pair, drawdown);
 *  2. the in-order volatility sampler on every grid point (P6/O1, P1-M1);
 *  3. final locks at T − 5 min, `collect` after the lock / resolution / expiries,
 *     creator-fee forwarding and `sweep_fees`, redemption of dry-powder positions;
 *  4. re-anchoring from the vault's residual inventory, crashed rungs first;
 *  5. new rungs from the grid schedule (create + seed in one transaction, the seed
 *     price checked against the oracle anchor off-chain first, then by the program);
 *  6. optional `accrue` ahead of user flow on busy rungs.
 * Everything is re-derived from chain state each tick; the store remembers which
 * schedule slot became which rung (so a restart never creates a twin).
 */
import type { Address, Instruction, KeyPairSigner } from '@solana/kit';
import { getCreateAssociatedTokenIdempotentInstruction, getTokenDecoder } from '@solana-program/token';
import {
  type AirbagEngine,
  type AssetSymbol,
  CU,
  type Fx,
  PYTH_RECEIVER_PRO,
  type PrintRef,
  type RungKeys,
  SwapDirection,
  accrueIx,
  ata,
  claimResidualsIx,
  clearPmAmmHaltIx,
  collectIx,
  createAndSeedRungTx,
  deploymentAltAddresses,
  finalLockIx,
  forwardCreatorFeesIx,
  buyFutureSkewS,
  buyMaxStalenessS,
  gateEntry,
  initRungEscrowIx,
  pmAmm as pmGen,
  randomMarketId,
  reanchorIx,
  rungAltAddresses,
  rungKeys,
  simpleTx,
  sweepFeesIx,
  tripBreakerIx,
  volSampleIx,
  type rungs as rungsGen,
} from '@airbag/sdk';
import {
  type CloseoutReport,
  LAMPORTS_PER_SIGNATURE,
  type Migration,
  type Print,
  type RungInfo,
  type Runtime,
  type SendOutcome,
  type Snapshot,
  type TxDescription,
  INV_LOCKED,
  INV_SEEDED,
  RUNG_LIVE,
  errorMessage,
  fitBatches,
  loadSnapshot,
  outageActive,
  sleep,
} from '@airbag/archivist-prover/kit';

import { confBreakerPair, drawdownBreached, pmAmmBreaker, programDataSlot, sigmaBreakerPair } from './breakers.js';
import { BUDGET_MIGRATIONS, DEFAULT_REANCHOR_BUDGET, ReanchorBudget, type ReanchorBudgetPolicy, type SpendEstimate } from './budget.js';
import { DEFAULT_ROUND_E8, type SeedPlan, type Slot, desiredSlots, eventLocked, eventPhase, placeSellable, rungName, sigmaOf } from './plan.js';
import type { Preset } from './presets.js';
import { DEFAULT_REANCHOR, type ReanchorPlan, type ReanchorPolicy, planReanchor } from './reanchor.js';

export const FACTORY_MIGRATIONS: Migration[] = [
  {
    id: 'factory-001',
    sql: `
      CREATE TABLE IF NOT EXISTS slots (
        key TEXT PRIMARY KEY,
        rung TEXT,
        market_id TEXT,
        barrier_e8 TEXT,
        end_ts INTEGER NOT NULL,
        asset INTEGER NOT NULL,
        direction INTEGER NOT NULL,
        class INTEGER NOT NULL,
        k REAL NOT NULL,
        seed TEXT,
        status TEXT NOT NULL,
        note TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dry_powder (
        market TEXT PRIMARY KEY,
        rung TEXT NOT NULL,
        spent TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  ...BUDGET_MIGRATIONS,
];

export const ASSET_SYMBOL: Record<number, AssetSymbol> = { 0: 'SOL', 1: 'BTC', 2: 'ETH' };
const USD = 1_000_000n;

/** `create_rung` attempts per slot and tick (a squatted market id or a fixing on other feeds retries). */
export const CREATE_ATTEMPTS = 3;
/**
 * The largest end shift `FixingFeedMismatch` (6038, P1-L7) may cause: each retry moves the
 * end 1 s later so the rung opens its own fixing, so a slot's rung ends in
 * [window end, window end + MAX_END_SHIFT_S] (`adopt` accepts that range).
 */
export const MAX_END_SHIFT_S = BigInt(CREATE_ATTEMPTS - 1);
const RUNGS_FIXING_FEED_MISMATCH = 6038;
const RUNGS_MARKET_ID_IN_USE = 6009;
/** The slot status of a slot the factory will not retry on its own (an operator clears it). */
export const SLOT_BLOCKED = 'blocked';

/**
 * Monday 00:00 UTC (rungs `logic::rung_class`, docs/TABLES.md V2.3/V2.16): a rung ending
 * then is to-Monday when created ≤ 8 d before its end, OTHER otherwise. Shifting such an
 * end by a second changes its class, so the factory never does (V2.19 C1).
 */
export function isMondayMidnight(endTs: bigint): boolean {
  const w = 604_800n;
  return ((endTs % w) + w) % w === 345_600n;
}

/** May a rung of a slot ending at `windowEnd` end at `endTs` (an exact end, or a 6038 shift that keeps the class)? */
export function endMatchesSlot(windowEnd: bigint, endTs: bigint): boolean {
  if (endTs === windowEnd) return true;
  if (endTs < windowEnd || endTs > windowEnd + MAX_END_SHIFT_S) return false;
  return !isMondayMidnight(windowEnd) && !isMondayMidnight(endTs);
}

/** A rung plan for one end time: the barrier and the seed price (createRungs' `placeSellable`). */
export type EndPlan = (endTs: bigint) => { barrierE8: bigint; plan: SeedPlan; steps: number } | undefined;

export interface FactoryOptions {
  preset: Preset;
  roundE8: Record<AssetSymbol, bigint>;
  /** Annualised σ̂ to place barriers with, instead of the on-chain EWMA (fractions, e.g. 0.5). */
  sigmaOverride: Partial<Record<AssetSymbol, number>>;
  /** Do not create a rung with less than this left (also ≥ the policy's min rung duration). */
  minRemainingS: bigint;
  /** Off-chain seed check: |Φ⁻¹(seed) − z_anchor| ≤ bandFrac · max_dz. */
  seedBandFrac: number;
  /** A print used for seed/re-anchor must be at most this old when we send (the program allows `buy_max_staleness_s`, ≤ 8 s). */
  freshPrintS: bigint;
  reanchor: ReanchorPolicy;
  /** Per-rung caps on re-anchoring transactions, CU and fees per window (budget.ts). */
  reanchorBudget: ReanchorBudgetPolicy;
  /**
   * Keeper USDC that re-prices a rung the vault inventory cannot (FINDINGS_v2 §1.4). `minUrgency`
   * (default 3: crashed rungs only) at 2 also re-prices an out-of-band rung whose sales are blocked,
   * when no inventory step was possible (devnet, where the USDC is a test token).
   */
  dryPowder: { enabled: boolean; usd: number; perRungUsd: number; minUrgency?: 2 | 3 };
  accrue: { enabled: boolean; everyS: number; activeWithinS: number };
  /** Scheduled events not (yet) in the on-chain tables (FOMC/CPI): no creation or re-anchoring within ±event_lock_s. */
  events: { ts: bigint; assets: AssetSymbol[]; label: string }[];
  sweep: { everyS: number; minUsd: number };
  breakers: boolean;
  vol: { enabled: boolean; maxPerTick: number; /** D1 (docs/DEVNET.md §8.2): a devnet-feature build takes a print ≤ this many s after its grid point as the sample; 0 = exact crossings (mainnet) */ gridToleranceS?: bigint; /** D2: a devnet-feature build re-bases after a stall of at most this many s (the half-life otherwise) */ rebaseStallS?: bigint };
  create: boolean;
  tickMs: number;
}

export function defaultFactoryOptions(preset: Preset): FactoryOptions {
  return {
    preset,
    roundE8: { ...DEFAULT_ROUND_E8 },
    sigmaOverride: {},
    minRemainingS: 3_600n,
    seedBandFrac: 0.5,
    freshPrintS: 3n,
    reanchor: { ...DEFAULT_REANCHOR },
    reanchorBudget: { ...DEFAULT_REANCHOR_BUDGET },
    dryPowder: { enabled: false, usd: 0, perRungUsd: 0 },
    accrue: { enabled: false, everyS: 2, activeWithinS: 600 },
    events: [],
    sweep: { everyS: 86_400, minUsd: 1 },
    breakers: true,
    vol: { enabled: true, maxPerTick: 10 },
    create: true,
    tickMs: 2_000,
  };
}

interface SlotRow {
  key: string;
  rung: string | null;
  status: string;
  note: string | null;
  end_ts: number;
  updated_at: number;
}

export interface FactoryReport {
  now: bigint;
  created: string[];
  deferred: { key: string; reason: string }[];
  volSamples: number;
  reanchors: { rung: Address; urgency: number; dz: number; amountIn: bigint; status: string }[];
  lifecycle: string[];
  breakers: string[];
  closeout?: CloseoutReport;
}

export class RungFactory {
  private last?: Snapshot;
  private lastTickMs = 0;
  private lastSweepMs = 0;
  private lastAccrue = new Map<string, number>();
  private warned = new Set<string>();
  private readonly m;
  readonly budget: ReanchorBudget;
  /** Rungs whose budget alarm already logged in the current window. */
  private budgetAlarmed = new Map<string, number>();
  /** When each rung last pulled residuals for a short re-anchor (`reanchor.residualsEveryS`). */
  private residualsAt = new Map<string, number>();
  /** The tables version whose Tables account every live rung table already holds. */
  private tablesVersionSeen?: number;

  constructor(
    readonly rt: Runtime,
    /** The vault keeper (VaultParams.keeper): seeds, re-anchors, pulls residuals. `rt.payer` is the rung factory (Config.rung_factory). */
    readonly keeper: KeyPairSigner,
    readonly engine: AirbagEngine,
    readonly o: FactoryOptions,
  ) {
    const r = rt.reg;
    this.m = {
      rungs: r.gauge('airbag_factory_rungs', 'Rungs by asset, class and status'),
      created: r.counter('airbag_factory_rungs_created_total', 'Rungs created and seeded by this keeper'),
      seeded: r.counter('airbag_factory_seeded_usdc_total', 'USDC seeded into pools by this keeper'),
      dz: r.gauge('airbag_factory_pool_dz', '|z_pool − z_anchor| in units of max_dz, per live rung'),
      reanchors: r.counter('airbag_factory_reanchors_total', 'Re-anchors, by urgency and result'),
      volLag: r.gauge('airbag_factory_vol_lag_seconds', 'Cluster time minus the sampler grid point last sampled'),
      alarm: r.gauge('airbag_alarm', 'Active alarms (1 = firing), by kind and asset'),
      breakers: r.counter('airbag_factory_breakers_total', 'Breakers tripped (or the pm-AMM halt cleared) by kind'),
      free: r.gauge('airbag_factory_free_reserve_usdc', 'Reserve minus locked cover (what seeds may use)'),
      locked: r.gauge('airbag_factory_locked_usdc', 'Locked cover by product class'),
      dry: r.counter('airbag_factory_dry_powder_usdc_total', 'Keeper USDC spent re-pricing crashed rungs'),
      lastTick: r.gauge('airbag_keeper_last_tick_seconds', 'Unix time of the last completed tick'),
      spendCu: r.counter('airbag_factory_reanchor_cu_total', 'Compute units consumed by re-anchoring transactions, by kind (reanchor, post, residuals, drypowder)'),
      spendFee: r.counter('airbag_factory_reanchor_fee_lamports_total', 'Lamports of fees paid by re-anchoring transactions, by kind'),
      skipped: r.counter('airbag_factory_reanchor_skipped_total', 'Re-anchors held back by the per-rung budget, by reason and urgency'),
      budgetUsed: r.gauge('airbag_factory_reanchor_budget_used_ratio', 'Share of the per-rung re-anchor budget used in the window, by rung and cap (tx, cu, fee); above 1 = into the crashed-rung allowance'),
      windowFee: r.gauge('airbag_factory_reanchor_window_fee_lamports', 'Fees paid by all re-anchoring in the budget window'),
    };
    this.budget = new ReanchorBudget(rt.store, o.reanchorBudget);
  }

  /** What one re-anchoring transaction may cost: its CU limit and its fee if it lands. */
  spendEstimate(cu: number, signers: number): SpendEstimate {
    const price = Number(this.rt.cfg.priorityFeeMicroLamports);
    return { cu, fee: signers * LAMPORTS_PER_SIGNATURE + (price ? Math.ceil((cu * price) / 1e6) : 0) };
  }

  /** Books a re-anchoring send against its rung's budget (and the counters). */
  private spend(rung: string, kind: string, nowS: number, o: SendOutcome | undefined): void {
    if (!o || this.rt.sender.dryRun) return;
    const label = o.label.startsWith('post_update_atomic') ? 'post' : kind;
    const c = this.budget.record(rung, label, nowS, o);
    if (!c) return;
    this.m.spendCu.inc({ kind: label }, c.cu);
    this.m.spendFee.inc({ kind: label }, c.fee);
  }

  get assets(): AssetSymbol[] {
    return this.rt.cfg.assets;
  }

  async snapshot(): Promise<Snapshot> {
    const s = await loadSnapshot(this.rt.chain, { ids: this.rt.cfg.ids, usdcMint: this.rt.cfg.usdcMint, tablesVersion: this.rt.cfg.tablesVersion, markets: true, claims: this.o.accrue.enabled, assets: this.rt.assetIds });
    this.last = s;
    return s;
  }

  private common() {
    return this.rt.lifetime().then((lifetime) => ({ lifetime, computeUnitPriceMicroLamports: this.rt.cfg.priorityFeeMicroLamports }));
  }

  /** The freshest print of `asset` that can be cited or posted, if young enough for seed/re-anchor gates. */
  freshPrint(asset: AssetSymbol, now: bigint, policy: rungsGen.PolicyParams): Print | undefined {
    // Citing the deployment's own print accounts (AIRBAG_CITE_PRINT_ACCOUNTS, devnet): the relay copy of a
    // print reaches us before its on-chain copy is readable, so prefer the newest citable print when it is
    // fresh enough; posting the newer one and waiting for its confirmation is what misses the 8 s window.
    if (this.rt.cfg.prices.citePrintAccounts) {
      // a cited print needs no post: the transaction lands ~1–2 s after this choice, so it may be up to the
      // program's limit less 2 s old (8 − 2 = 6 s), where a posted copy needs `freshPrintS`
      const citedMax = buyMaxStalenessS(policy) - 2n > this.o.freshPrintS ? buyMaxStalenessS(policy) - 2n : this.o.freshPrintS;
      const citable = this.rt.intake.book
        .range(asset, now - citedMax, now + buyFutureSkewS(policy))
        .filter((x) => x.onchain?.citable && x.price > 0n && x.conf * 10_000n <= policy.buyMaxConfBps * x.price);
      if (citable.length) return citable[citable.length - 1];
    }
    const p = this.rt.intake.book.latest(asset);
    if (!p || !(p.signed || p.onchain?.citable)) return undefined;
    // docs/TABLES.md V2.13: seed and re-anchor accept a print at most 2 s ahead of the clock
    if (now - p.publishTime > this.o.freshPrintS || p.publishTime - now > buyFutureSkewS(policy)) return undefined;
    if (p.price <= 0n || p.conf * 10_000n > policy.buyMaxConfBps * p.price) return undefined;
    return p;
  }

  /** Where `p` lives on-chain: cite it, or post it into our account for `purpose` (returns the post ix). */
  private async place(p: Print, purpose: string): Promise<{ ref: PrintRef; post?: Instruction; account: Address }> {
    // The deployment's own print accounts (AIRBAG_CITE_PRINT_ACCOUNTS, devnet) are rewritten by the pusher every
    // ~5 s, possibly before our transaction runs: fine for a seed or a re-anchor (any fresh print passes), not for
    // the sampler and the breaker, which need these exact prints, so those still post their own copy.
    const exact = purpose.startsWith('vol-') || purpose.startsWith('breaker-');
    if (p.onchain?.citable && exact && p.signed && this.rt.cfg.prices.citePrintAccounts) {
      const acct = await this.rt.postbox.account(purpose);
      return { ref: { priceUpdate: acct.address, receiver: PYTH_RECEIVER_PRO }, post: await this.rt.postbox.postIx(acct, p.signed), account: acct.address };
    }
    if (p.onchain?.citable) return { ref: { priceUpdate: p.onchain.address, receiver: p.onchain.receiver }, account: p.onchain.address };
    if (!p.signed) throw new Error('print is neither citable nor signed');
    const acct = await this.rt.postbox.account(purpose);
    return { ref: { priceUpdate: acct.address, receiver: PYTH_RECEIVER_PRO }, post: await this.rt.postbox.postIx(acct, p.signed), account: acct.address };
  }

  /** Posts `p` (unless citable) then sends `build(ref)`; one transaction when both fit a packet. */
  private async withPrint(purpose: string, p: Print, ref: string, label: string, kind: string, cu: number, build: (r: PrintRef) => Instruction[], tableKeys: Address[]): Promise<{ ok: boolean; outcomes: import('@airbag/archivist-prover/kit').SendOutcome[] }> {
    return this.rt.postbox.with(purpose, async () => {
      const w = await this.place(p, purpose);
      const alts = this.rt.alts.covering(tableKeys);
      const c = await this.common();
      const ixs = build(w.ref);
      const outcomes = [];
      if (w.post) {
        const together = simpleTx(this.rt.payer, [w.post, ...ixs], cu + CU.pythPost, c, alts);
        if ((await fitBatches([0], 1, () => together).catch(() => [])).length) {
          const o = await this.rt.sender.send({ ref, kind, label: `post + ${label}`, msg: together });
          this.recordPost(p, w.account, o, purpose, ref);
          return { ok: o.status === 'confirmed' || o.status === 'dry', outcomes: [o] };
        }
        const po = await this.rt.sender.send({ ref: `post:${ref}`, kind: 'post', label: `post_update_atomic ${p.asset} @${p.publishTime}`, msg: simpleTx(this.rt.payer, [w.post], CU.pythPost, c) });
        this.recordPost(p, w.account, po, purpose, ref);
        outcomes.push(po);
        if (po.status === 'failed') return { ok: false, outcomes };
      }
      const o = await this.rt.sender.send({ ref, kind, label, msg: simpleTx(this.rt.payer, ixs, cu, await this.common(), alts) });
      outcomes.push(o);
      return { ok: o.status === 'confirmed' || o.status === 'dry', outcomes };
    });
  }

  private recordPost(p: Print, account: Address, o: import('@airbag/archivist-prover/kit').SendOutcome, purpose: string, ref: string): void {
    if (o.status !== 'confirmed') return;
    this.rt.store.insertPost({ asset: p.asset, feed: p.feedId, publish_time: Number(p.publishTime), price: p.price.toString(), conf: p.conf.toString(), exponent: p.exponent, account, signature: o.signature ?? null, slot: o.result?.slot === undefined ? null : Number(o.result.slot), purpose, source: p.sources.join('+'), ref });
  }

  // ------------------------------------------------------------ checks
  private warnOnce(key: string, msg: string, f: Record<string, unknown>): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.rt.log.warn(msg, f);
  }

  /** Roles and on-chain parameters against the preset (timelocked admin state: warn, never act). */
  checkSetup(s: Snapshot): void {
    if (s.config.params.rungFactory !== this.rt.payer.address) this.warnOnce('role-factory', 'the configured factory key is not Config.rung_factory: create_rung will fail (NotRungFactory)', { onchain: s.config.params.rungFactory, ours: this.rt.payer.address });
    if (s.vault.params.keeper !== this.keeper.address) this.warnOnce('role-keeper', 'the configured keeper key is not VaultParams.keeper: seeds and re-anchors will fail (NotKeeper)', { onchain: s.vault.params.keeper, ours: this.keeper.address });
    const p = this.o.preset;
    if (s.tables.params.marginBps !== p.marginBps) this.warnOnce('lambda', 'on-chain λ differs from the preset', { tablesMarginBps: s.tables.params.marginBps, preset: p.marginBps });
    const cls = s.vault.params.classCapBps.map(Number);
    if (cls[0] !== p.classCapBps.cover || cls[1] !== p.classCapBps.ladder) this.warnOnce('split', 'on-chain reserve split differs from the preset', { onchain: cls, preset: p.classCapBps });
    if (s.vault.params.maxSeedPerRung < BigInt(p.maxSeedPerRungUsd) * USD) this.warnOnce('maxseed', 'on-chain max seed per rung is below the preset', { onchain: s.vault.params.maxSeedPerRung, preset: p.maxSeedPerRungUsd });
    if (s.vault.params.rungCapPoolMultiple !== 0n) this.warnOnce('poolcap', 'the 5 × pool-value cap is on (FINDINGS_v2 recommends it off)', { multiple: s.vault.params.rungCapPoolMultiple });
    const tables = s.tables.params.events.filter((e) => e.ts !== 0n);
    for (const e of this.o.events) {
      if (!tables.some((t) => t.ts === e.ts)) this.warnOnce(`event-${e.ts}`, 'a configured event is not in the active tables: sales will not lock around it until update_tables', { event: e.label, ts: e.ts });
    }
  }

  private eventsFor(s: Snapshot, assetId: number): { ts: bigint; assetMask: number }[] {
    const asset = ASSET_SYMBOL[assetId];
    const extra = this.o.events.filter((e) => e.assets.includes(asset)).map((e) => ({ ts: e.ts, assetMask: 1 << assetId }));
    return [...s.tables.params.events, ...extra];
  }

  private locked(s: Snapshot, assetId: number): boolean {
    return eventLocked(this.eventsFor(s, assetId), assetId, s.now, s.config.params.policy.eventLockS);
  }

  /** The rung's place around a scheduled print (`reanchor.eventHoldS` / `eventAfterS`). */
  private eventPhaseOf(s: Snapshot, assetId: number) {
    const holdS = BigInt(this.o.reanchor.eventHoldS ?? DEFAULT_REANCHOR.eventHoldS!);
    const afterS = BigInt(this.o.reanchor.eventAfterS ?? DEFAULT_REANCHOR.eventAfterS!);
    return eventPhase(this.eventsFor(s, assetId), assetId, s.now, s.config.params.policy.eventLockS, holdS, afterS);
  }

  // ------------------------------------------------------------ 1. breakers
  async breakers(s: Snapshot): Promise<string[]> {
    if (!this.o.breakers) return [];
    const out: string[] = [];
    const p = s.config.params.policy;
    const c = await this.common();
    const [pd] = await this.rt.chain.getAccounts([s.ctx.keys.pmAmmProgramData]);
    const act = pmAmmBreaker(pd.exists ? programDataSlot(pd.data) : undefined, s.config.params.pmAmmSlot, s.vault.pmAmmHalted);
    if (act) {
      const ix = act === 'trip' ? tripBreakerIx(s.ctx, { kind: 0 }) : clearPmAmmHaltIx(s.ctx);
      const o = await this.rt.sender.send({ ref: `breaker:0:${act}:${pd.exists ? programDataSlot(pd.data) : ''}`, kind: 'breaker', label: act === 'trip' ? 'trip_breaker(0): pm-AMM redeployed' : 'clear_pm_amm_halt', msg: simpleTx(this.rt.payer, [ix], CU.tripBreaker, c) });
      if (o.status === 'confirmed') this.m.breakers.inc({ kind: act === 'trip' ? '0' : 'clear' });
      out.push(`${act} pm-AMM: ${o.status}`);
    }
    if (drawdownBreached(s.vault, s.now)) {
      const o = await this.rt.sender.send({ ref: `breaker:3:${s.vault.ddStart}`, kind: 'breaker', label: 'trip_breaker(3): 24 h drawdown', msg: simpleTx(this.rt.payer, [tripBreakerIx(s.ctx, { kind: 3 })], CU.tripBreaker, c) });
      if (o.status === 'confirmed') this.m.breakers.inc({ kind: '3' });
      out.push(`drawdown: ${o.status}`);
    }
    for (const asset of this.assets) {
      const id = Number({ SOL: 0, BTC: 1, ETH: 2 }[asset]);
      if (s.vault.assetHaltedUntil[id] !== undefined && s.vault.assetHaltedUntil[id] > s.now) continue;
      const vol = s.vol[id];
      const pairs: { kind: 1 | 2; earlier: Print; later: Print; why: string }[] = [];
      const wide = confBreakerPair(this.rt.intake.book, asset, s.now, p);
      if (wide) pairs.push({ kind: 2, ...wide, why: `two prints ${wide.later.publishTime - wide.earlier.publishTime} s apart with conf > ${p.confBreakerBps} bps` });
      const move = vol ? sigmaBreakerPair(this.engine, this.rt.intake.book, asset, s.now, p, vol) : undefined;
      if (move) pairs.push({ kind: 1, ...move, why: `${move.sigmas.toFixed(2)}σ move over ${move.later.publishTime - move.earlier.publishTime} s` });
      const pick = pairs.find((x) => x.earlier.signed || x.earlier.onchain?.citable) ?? pairs[0];
      if (!pick) continue;
      this.rt.log.warn('breaker condition holds', { asset, kind: pick.kind, why: pick.why });
      const r = await this.rt.postbox.with(`breaker-${asset}-a`, () =>
        this.rt.postbox.with(`breaker-${asset}-b`, async () => {
          const a = await this.place(pick.earlier, `breaker-${asset}-a`);
          const b = await this.place(pick.later, `breaker-${asset}-b`);
          for (const [i, post] of [a.post, b.post].entries()) {
            if (!post) continue;
            const po = await this.rt.sender.send({ ref: `post:breaker:${asset}:${pick.kind}:${i}:${(i ? pick.later : pick.earlier).publishTime}`, kind: 'post', label: `post ${asset} (breaker proof ${i ? 'b' : 'a'})`, msg: simpleTx(this.rt.payer, [post], CU.pythPost, await this.common()) });
            if (po.status === 'failed') return po.status;
          }
          const ix = tripBreakerIx(s.ctx, { kind: pick.kind, asset: id, earlier: a.ref, later: b.ref });
          const o = await this.rt.sender.send({ ref: `breaker:${pick.kind}:${asset}:${pick.later.publishTime}`, kind: 'breaker', label: `trip_breaker(${pick.kind}) ${asset}: ${pick.why}`, msg: simpleTx(this.rt.payer, [ix], CU.tripBreaker, await this.common()) });
          if (o.status === 'confirmed') this.m.breakers.inc({ kind: String(pick.kind) });
          return o.status;
        }),
      );
      out.push(`${asset} kind ${pick.kind}: ${r}`);
    }
    return out;
  }

  // ------------------------------------------------------------ 2. the volatility sampler
  /** Feeds every due grid point, in order, with the print that crosses it (Hermes `at(g)` or the book). */
  async sampleVol(s: Snapshot): Promise<number> {
    if (!this.o.vol.enabled || outageActive(s.config)) return 0;
    const p = s.config.params.policy;
    const iv = p.volMinIntervalS;
    const halfLife = s.tables.params.ewmaHalfLifeS;
    let n = 0;
    for (const asset of this.assets) {
      const id = Number({ SOL: 0, BTC: 1, ETH: 2 }[asset]);
      const vol = s.vol[id];
      if (!vol) {
        this.warnOnce(`novol-${asset}`, 'no VolState for the asset: the admin must init_vol before anything can be sampled or sold', { asset });
        continue;
      }
      const latestGrid = (s.now / iv) * iv;
      const tol = this.o.vol.gridToleranceS ?? 0n;
      let lastGrid = vol.lastGridTs;
      let samples = vol.samples;
      this.m.volLag.set({ asset }, Number(s.now - (samples ? lastGrid : 0n)));
      for (let k = 0; k < this.o.vol.maxPerTick; k++) {
        let pick: Print | undefined;
        let why = '';
        if (samples === 0n) {
          // Start: a fresh crossing of the latest grid point (≤ max lag late, ≤ vol_max_age old)
          await this.rt.intake.atOrAfter(asset, latestGrid, p.checkpointMaxLagS);
          const c = this.rt.intake.book.crossing(asset, latestGrid, tol);
          if (c && c.publishTime - latestGrid <= p.checkpointMaxLagS && c.publishTime >= s.now - p.volMaxAgeS) pick = c;
          why = 'start';
        } else {
          const next = (lastGrid / iv + 1n) * iv;
          if (next > s.now) break;
          await this.rt.intake.atOrAfter(asset, next, tol);
          pick = this.rt.intake.book.crossing(asset, next, tol);
          why = 'sample';
          const stall = this.o.vol.rebaseStallS !== undefined && this.o.vol.rebaseStallS < halfLife ? this.o.vol.rebaseStallS : halfLife;
          if (!pick && s.now - next > stall) {
            // Rebase after a stall longer than the half-life: a fresh crossing of the latest grid point
            await this.rt.intake.atOrAfter(asset, latestGrid, p.checkpointMaxLagS);
            const c = this.rt.intake.book.crossing(asset, latestGrid, tol);
            if (c && c.publishTime - latestGrid <= p.checkpointMaxLagS && c.publishTime >= s.now - p.volMaxAgeS) {
              pick = c;
              why = 'rebase';
            }
          }
          if (!pick) {
            const behind = s.now - next;
            const firing = behind > 2n * iv;
            this.m.alarm.set({ kind: 'vol_blocked', asset }, firing ? 1 : 0);
            if (behind > p.volMaxStalenessS / 2n) this.warnOnce(`volblocked-${asset}-${next}`, 'sampler blocked: no print crosses the next grid point (sales stop once σ̂ is 30 min old; exact-second prints need Hermes)', { asset, gridPoint: next, behindS: behind, hermes: this.rt.intake.hermesActive });
            break;
          }
        }
        if (!pick || !(pick.signed || pick.onchain?.citable)) break;
        this.m.alarm.set({ kind: 'vol_blocked', asset }, 0);
        const r = await this.withPrint(`vol-${asset}`, pick, `vol:${asset}:${pick.publishTime}`, `vol_sample ${asset} (${why}) @${pick.publishTime}`, 'vol', CU.volSample, (ref) => [volSampleIx(s.ctx, id, ref)], [s.ctx.keys.config, s.ctx.vol[id]]);
        if (!r.ok) break;
        n++;
        samples += 1n;
        lastGrid = (pick.publishTime / iv) * iv;
        if (this.rt.sender.dryRun) break;
      }
    }
    return n;
  }

  // ------------------------------------------------------------ 3. lifecycle
  private async balances(addrs: Address[]): Promise<bigint[]> {
    const accs = await this.rt.chain.getAccounts(addrs);
    return accs.map((a) => (a.exists && a.data.length >= 72 ? getTokenDecoder().decode(a.data).amount : 0n));
  }

  async lifecycle(s: Snapshot): Promise<string[]> {
    const out: string[] = [];
    const p = s.config.params.policy;
    for (const r of s.rungs.values()) {
      const inv = r.inventory;
      if (!inv) continue;
      try {
        if (inv.status === INV_SEEDED && s.now >= r.rung.endTs - p.finalLockS) {
          const o = await this.rt.sender.send({ ref: `final_lock:${r.address}`, kind: 'final_lock', label: `final_lock ${r.address}`, msg: simpleTx(this.rt.payer, [finalLockIx(s.ctx, this.rt.payer, r.rk)], CU.finalLock, await this.common(), this.rt.alts.covering([r.rk.rung, r.rk.market])) });
          out.push(`final_lock ${r.address}: ${o.status}`);
          continue;
        }
        if (inv.status !== INV_LOCKED) continue;
        const [yes, no] = await this.balances([r.rk.vaultYes, r.rk.vaultNo]);
        const resolved = r.rung.status !== RUNG_LIVE;
        const due = resolved ? yes > 0n || no > 0n : yes > 0n && no > 0n;
        if (!due) continue;
        // `collect` is repeatable: after the lock (redeem pairs), after resolution (claim_winnings), after expiries
        const o = await this.rt.sender.send({ ref: `collect:${r.address}:${resolved ? 'r' : 'p'}:${yes}:${no}`, kind: 'collect', label: `collect ${r.address} (${resolved ? 'claim_winnings' : 'redeem_pair'})`, msg: simpleTx(this.rt.payer, [collectIx(s.ctx, this.rt.payer, r.rk)], CU.collect, await this.common(), this.rt.alts.covering([r.rk.rung, r.rk.market])) });
        out.push(`collect ${r.address}: ${o.status}`);
      } catch (e) {
        this.rt.log.error('lifecycle step failed', { rung: r.address, error: errorMessage(e) });
      }
    }
    out.push(...(await this.redeemDryPowder(s)));
    if (Date.now() - this.lastSweepMs >= this.o.sweep.everyS * 1000) {
      this.lastSweepMs = Date.now();
      out.push(...(await this.sweep(s)));
    }
    return out;
  }

  /** `forward_creator_fees` (MarketAuthority USDC → fee pool) then `sweep_fees` (40/25/15/20). */
  async sweep(s: Snapshot): Promise<string[]> {
    const out: string[] = [];
    const min = BigInt(Math.round(this.o.sweep.minUsd * 1e6));
    const [creator, pool] = await this.balances([s.ctx.keys.creatorUsdc, s.ctx.keys.feePool]);
    const c = await this.common();
    if (creator >= min && creator > 0n) {
      const o = await this.rt.sender.send({ ref: `fees:forward:${creator}:${s.now / 3_600n}`, kind: 'fees', label: `forward_creator_fees (${creator})`, msg: simpleTx(this.rt.payer, [forwardCreatorFeesIx(s.ctx)], 60_000, c) });
      out.push(`forward ${o.status}`);
    }
    const poolNow = creator >= min ? pool + creator : pool;
    if (poolNow >= min && poolNow > 0n && s.vault.params.treasury) {
      const o = await this.rt.sender.send({ ref: `fees:sweep:${poolNow}:${s.now / 3_600n}`, kind: 'fees', label: `sweep_fees (${poolNow})`, msg: simpleTx(this.rt.payer, [sweepFeesIx(s.ctx, s.vault.params.treasury)], 60_000, await this.common()) });
      out.push(`sweep ${o.status}`);
    }
    return out;
  }

  // ------------------------------------------------------------ 4. re-anchoring
  async reanchorAll(s: Snapshot): Promise<FactoryReport['reanchors']> {
    const out: FactoryReport['reanchors'] = [];
    if (s.config.reanchorPaused || outageActive(s.config)) return out;
    const p = s.config.params.policy;
    const plans: { r: RungInfo; plan: ReanchorPlan; print: Print; anchorZ: Fx; after: boolean }[] = [];
    for (const r of s.rungs.values()) {
      if (r.rung.status !== RUNG_LIVE || r.inventory?.status !== INV_SEEDED || !r.marketData || r.rung.endTs - s.now <= p.finalLockS) continue;
      const asset = ASSET_SYMBOL[r.rung.asset];
      const vol = s.vol[r.rung.asset];
      if (!asset || !vol || vol.samples === 0n || s.now - vol.lastPublishTime > p.volMaxStalenessS) continue;
      const phase = this.eventPhaseOf(s, r.rung.asset);
      if (phase === 'lock') continue;
      const print = this.freshPrint(asset, s.now, p);
      if (!print) continue;
      const tau = r.rung.endTs - s.now;
      // reanchor's own lookup: the rung's class and the anchor smile at the print's own k
      // (format v2, docs/TABLES.md V2.12); a re-anchor runs in the refused up regime too
      const e = gateEntry(this.engine, s.tables.params, r.rung, print, vol.varBits, s.now);
      if (!e) continue;
      const anchorZ = this.engine.gateDstar(r.rung.direction as 0 | 1, print.price, print.exponent, r.rung.barrierE8, vol.varBits, e.sAnchorE4, tau).anchorZ;
      const [yes, no] = await this.balances([r.rk.vaultYes, r.rk.vaultNo]);
      const plan = planReanchor({ engine: this.engine, market: r.marketData, guards: r.guards, now: s.now, anchorZ, maxDzE4: s.tables.params.maxDzE4, inventory: { yes, no }, policy: this.o.reanchor });
      this.m.dz.set({ rung: r.address }, Math.abs(plan.dz) / (s.tables.params.maxDzE4 / 10_000));
      // before a scheduled print, opportunistic steps wait: the budget is for the print
      if (phase === 'hold' && plan.urgency === 1) {
        this.m.skipped.inc({ reason: 'event_hold', urgency: '1' });
        out.push({ rung: r.address, urgency: plan.urgency, dz: plan.dz, amountIn: 0n, status: 'event: hold before the print' });
        continue;
      }
      if (plan.urgency > 0) plans.push({ r, plan, print, anchorZ, after: phase === 'after' });
    }
    // just after a print first, then crashed, out-of-band and the rest; the largest drift first within each
    plans.sort((a, b) => Number(b.after) - Number(a.after) || b.plan.urgency - a.plan.urgency || Math.abs(b.plan.dz) - Math.abs(a.plan.dz));
    const nowS = Number(s.now);
    const keeperSigners = this.keeper.address === this.rt.payer.address ? 1 : 2;
    const estReanchor = this.spendEstimate(CU.reanchor + CU.pythPost, keeperSigners);
    const estResiduals = this.spendEstimate(700_000, 1);
    const alarmed = new Set<string>();
    const residualsEveryS = this.o.reanchor.residualsEveryS ?? DEFAULT_REANCHOR.residualsEveryS!;
    for (const { r, plan: planned, print, anchorZ, after } of plans) {
      const asset = ASSET_SYMBOL[r.rung.asset];
      let plan = planned;
      let market = r.marketData!;
      try {
        // residuals accrue with the pool's liquidity decay: pull them for a short rung at most every `residualsEveryS`
        const claimDue = plan.shortfall && nowS - (this.residualsAt.get(r.address) ?? -Infinity) >= residualsEveryS;
        // the per-rung budget: a volatile rung must not drain the wallet or keep losing re-pricing races
        // just after a scheduled print the step is budgeted as a crash: re-price before an outsider does
        const gate = this.budget.check(r.address, nowS, after ? 3 : plan.urgency, claimDue ? { cu: estReanchor.cu + estResiduals.cu, fee: estReanchor.fee + estResiduals.fee } : estReanchor);
        if (!gate.ok) {
          this.m.skipped.inc({ reason: gate.reason, urgency: String(plan.urgency) });
          out.push({ rung: r.address, urgency: plan.urgency, dz: plan.dz, amountIn: 0n, status: `budget: ${gate.reason}` });
          const capped = gate.reason !== 'interval' && gate.reason !== 'backoff';
          if (capped) alarmed.add(asset);
          // a rung out of band (sales blocked) that its budget cannot re-price: page someone, once per window
          if (capped && plan.urgency >= 2 && (this.budgetAlarmed.get(r.address) ?? -Infinity) <= nowS - this.o.reanchorBudget.windowS) {
            this.budgetAlarmed.set(r.address, nowS);
            this.rt.log.alarm('reanchor_budget', 're-anchor budget exhausted on a rung whose sales are blocked', { rung: r.address, asset, urgency: plan.urgency, dz: plan.dz, reason: gate.reason, detail: gate.detail });
          } else this.rt.log.debug('re-anchor held back by the budget', { rung: r.address, urgency: plan.urgency, reason: gate.reason, detail: gate.detail });
          continue;
        }
        if (claimDue) {
          this.residualsAt.set(r.address, nowS);
          const claimed = await this.claimResiduals(s, r);
          this.spend(r.address, 'residuals', nowS, claimed);
          // the tokens just pulled may fund the step: plan again on the new balances and the market as it is now
          if (claimed?.status === 'confirmed') {
            const [[yes, no], [m]] = await Promise.all([this.balances([r.rk.vaultYes, r.rk.vaultNo]), this.rt.chain.getAccounts([r.rk.market])]);
            if (m.exists) {
              market = m.data;
              plan = planReanchor({ engine: this.engine, market, guards: r.guards, now: s.now, anchorZ, maxDzE4: s.tables.params.maxDzE4, inventory: { yes, no }, policy: this.o.reanchor });
            }
          }
        }
        if (plan.amountIn > 0n && plan.direction !== undefined) {
          const res = await this.withPrint(`reanchor-${asset}`, print, `reanchor:${r.address}:${print.publishTime}:${plan.amountIn}`, `reanchor ${r.address} (${plan.direction === SwapDirection.YesToNo ? 'YesToNo' : 'NoToYes'} ${plan.amountIn})`, 'reanchor', CU.reanchor, (ref) => [reanchorIx(s.ctx, this.keeper, r.rk, ref, plan.direction!, plan.amountIn, plan.minOutput)], [r.rk.rung, r.rk.market, s.ctx.keys.config]);
          for (const o of res.outcomes) this.spend(r.address, 'reanchor', nowS, o);
          this.m.reanchors.inc({ urgency: String(plan.urgency), result: res.ok ? 'ok' : 'error' });
          out.push({ rung: r.address, urgency: plan.urgency, dz: plan.dz, amountIn: plan.amountIn, status: res.outcomes.at(-1)?.status ?? 'none' });
        } else out.push({ rung: r.address, urgency: plan.urgency, dz: plan.dz, amountIn: 0n, status: plan.reason ?? 'no step' });
        // dry powder: a crashed rung tops up its step; at `dryPowder.minUrgency` 2 an out-of-band rung with no step at all
        const minDry = this.o.dryPowder.minUrgency ?? 3;
        if (plan.shortfall && (plan.urgency === 3 || (plan.urgency >= minDry && plan.amountIn === 0n))) this.spend(r.address, 'drypowder', nowS, await this.dryPowder(s, r, plan, market));
      } catch (e) {
        this.rt.log.error('re-anchor failed', { rung: r.address, error: errorMessage(e) });
      }
    }
    // usage of every rung that spent in the window (not only those planned this tick), so the
    // gauges decay as the window rolls and the alarm holds while a rung stays near a cap
    for (const u of this.budget.report(nowS).rungs) {
      const used = this.budget.ratios(u);
      for (const [cap, v] of Object.entries(used)) this.m.budgetUsed.set({ rung: u.rung, cap }, v);
      const info = s.rungs.get(u.rung as Address);
      if (info && Math.max(...Object.values(used)) >= this.o.reanchorBudget.alarmFrac) alarmed.add(ASSET_SYMBOL[info.rung.asset]);
    }
    const total = this.budget.totalFee(nowS);
    this.m.windowFee.set({}, total);
    for (const a of this.assets) this.m.alarm.set({ kind: 'reanchor_budget', asset: a }, alarmed.has(a) ? 1 : 0);
    this.m.alarm.set({ kind: 'reanchor_budget', asset: 'all' }, total >= this.o.reanchorBudget.alarmFrac * this.o.reanchorBudget.maxFeeLamportsTotal ? 1 : 0);
    this.budget.prune(nowS);
    return out;
  }

  /** `claim_residuals` (keeper): released residuals and excess into the vault's inventory. */
  private async claimResiduals(s: Snapshot, r: RungInfo): Promise<SendOutcome | undefined> {
    const [lp] = await this.rt.chain.getAccounts([r.rk.lpPosition]);
    if (!lp.exists || !r.marketData) return undefined;
    try {
      const c = this.engine.claimLpResiduals(r.marketData, lp.data, s.now);
      if (c.yes === 0n && c.no === 0n) return undefined;
    } catch {
      return undefined; // nothing claimable (pm-AMM 6011) or the replica refused
    }
    return this.rt.sender.send({ ref: `residuals:${r.address}:${s.now / 60n}`, kind: 'residuals', label: `claim_residuals ${r.address}`, msg: simpleTx(this.keeper, [claimResidualsIx(s.ctx, this.keeper, r.rk)], 700_000, await this.common(), this.rt.alts.covering([r.rk.rung, r.rk.market])) });
  }

  /**
   * Dry powder (FINDINGS_v2 §1.4): when a crashed rung needs more than the vault's
   * inventory, the keeper buys the cheap side directly with its own USDC (a user-level
   * pm-AMM swap, fee paid) before outsiders take the seed. Bounded per rung and in
   * total; the tokens are redeemed after resolution (`redeemDryPowder`).
   */
  private async dryPowder(s: Snapshot, r: RungInfo, plan: ReanchorPlan, market: Uint8Array | undefined = r.marketData): Promise<SendOutcome | undefined> {
    if (!this.o.dryPowder.enabled || !market) return undefined;
    const spentRow = this.rt.store.all<{ spent: string }>('SELECT spent FROM dry_powder');
    const total = spentRow.reduce((a, x) => a + BigInt(x.spent), 0n);
    const mine = BigInt(this.rt.store.get<{ spent: string }>('SELECT spent FROM dry_powder WHERE market = ?', r.rk.market)?.spent ?? '0');
    const budget = [BigInt(Math.round(this.o.dryPowder.usd * 1e6)) - total, BigInt(Math.round(this.o.dryPowder.perRungUsd * 1e6)) - mine].reduce((a, b) => (a < b ? a : b));
    if (budget <= 0n) return undefined;
    const usdcAta = await ata(this.rt.payer.address, s.ctx.keys.usdcMint);
    const [bal] = await this.balances([usdcAta]);
    const cap = bal < budget ? bal : budget;
    if (cap <= 0n) return undefined;
    // pool below the anchor → YES too cheap → buy YES; above → buy NO
    const dir = plan.dz < 0 ? SwapDirection.UsdcToYes : SwapDirection.UsdcToNo;
    // aim `aimFrac` of the way back to the anchor, never past it
    const zAim = plan.zBefore - BigInt(Math.round(plan.dz * this.o.reanchor.aimFrac * 2 ** 48));
    let lo = 0n;
    let hi = cap;
    const towardAnchor = (amount: bigint) => {
      const z = this.engine.poolState(this.engine.swap(market, s.now, dir, amount, 0n, r.guards).market).poolZ;
      return dir === SwapDirection.UsdcToYes ? z <= zAim : z >= zAim;
    };
    for (let i = 0; i < 48 && hi - lo > 1n; i++) {
      const mid = (lo + hi) / 2n;
      try {
        if (towardAnchor(mid)) lo = mid;
        else hi = mid;
      } catch {
        hi = mid;
      }
    }
    if (lo < USD) return undefined;
    const q = this.engine.swap(market, s.now, dir, lo, 0n, r.guards);
    const [yesAta, noAta] = await Promise.all([ata(this.rt.payer.address, r.rk.yesMint), ata(this.rt.payer.address, r.rk.noMint)]);
    const ixs: Instruction[] = [
      getCreateAssociatedTokenIdempotentInstruction({ payer: this.rt.payer, ata: yesAta, owner: this.rt.payer.address, mint: r.rk.yesMint }),
      getCreateAssociatedTokenIdempotentInstruction({ payer: this.rt.payer, ata: noAta, owner: this.rt.payer.address, mint: r.rk.noMint }),
      pmGen.getSwapInstruction({
        signer: this.rt.payer,
        market: r.rk.market,
        collateralMint: s.ctx.keys.usdcMint,
        yesMint: r.rk.yesMint,
        noMint: r.rk.noMint,
        vault: r.rk.pmVault,
        userCollateral: usdcAta,
        userYes: yesAta,
        userNo: noAta,
        daoUsdc: s.ctx.keys.daoUsdc,
        creatorUsdc: s.ctx.keys.creatorUsdc,
        direction: dir as never,
        amountIn: lo,
        minOutput: (q.swap.userReceives * BigInt(10_000 - this.o.reanchor.slippageBps)) / 10_000n,
      }),
    ];
    this.rt.log.warn(plan.urgency >= 3 ? 'dry powder: re-pricing a crashed rung with keeper USDC' : 'dry powder: re-pricing an out-of-band rung with keeper USDC', { rung: r.address, urgency: plan.urgency, amountIn: lo, direction: dir, dz: plan.dz });
    const o = await this.rt.sender.send({ ref: `drypowder:${r.address}:${s.now / 10n}`, kind: 'drypowder', label: `dry powder ${dir === SwapDirection.UsdcToYes ? 'UsdcToYes' : 'UsdcToNo'} ${lo} on ${r.address}`, msg: simpleTx(this.rt.payer, ixs, 900_000, await this.common(), this.rt.alts.covering([r.rk.market, r.rk.rung])) });
    if (o.status === 'confirmed') {
      this.rt.store.run('INSERT INTO dry_powder (market, rung, spent, updated_at) VALUES (?,?,?,?) ON CONFLICT(market) DO UPDATE SET spent = CAST(CAST(spent AS INTEGER) + ? AS TEXT), updated_at = excluded.updated_at', r.rk.market, r.address, lo.toString(), Date.now(), lo.toString());
      this.m.dry.inc({ asset: ASSET_SYMBOL[r.rung.asset] }, Number(lo) / 1e6);
    }
    return o;
  }

  /** pm-AMM `claim_winnings` on markets where the keeper wallet holds dry-powder tokens, after resolution. */
  private async redeemDryPowder(s: Snapshot): Promise<string[]> {
    const out: string[] = [];
    for (const row of this.rt.store.all<{ market: string; rung: string }>('SELECT market, rung FROM dry_powder')) {
      const r = s.rungs.get(row.rung as Address);
      if (!r || r.rung.status === RUNG_LIVE) continue;
      const [yesAta, noAta, usdcAta] = await Promise.all([ata(this.rt.payer.address, r.rk.yesMint), ata(this.rt.payer.address, r.rk.noMint), ata(this.rt.payer.address, s.ctx.keys.usdcMint)]);
      const [yes, no] = await this.balances([yesAta, noAta]);
      if (yes === 0n && no === 0n) continue;
      const ix = pmGen.getClaimWinningsInstruction({ signer: this.rt.payer, market: r.rk.market, collateralMint: s.ctx.keys.usdcMint, yesMint: r.rk.yesMint, noMint: r.rk.noMint, vault: r.rk.pmVault, userYes: yesAta, userNo: noAta, userCollateral: usdcAta, amount: 0n } as never);
      const o = await this.rt.sender.send({ ref: `drypowder:redeem:${row.market}`, kind: 'drypowder', label: `claim_winnings (dry powder) ${row.market}`, msg: simpleTx(this.rt.payer, [ix], 200_000, await this.common()) });
      out.push(`redeem ${row.market}: ${o.status}`);
    }
    return out;
  }

  // ------------------------------------------------------------ 5. new rungs
  private slotRow(key: string): SlotRow | undefined {
    return this.rt.store.get<SlotRow>('SELECT key, rung, status, note, end_ts, updated_at FROM slots WHERE key = ?', key);
  }

  private putSlot(sl: Slot, f: { rung?: string; marketId?: bigint; barrierE8?: bigint; seed?: bigint; status: string; note?: string }): void {
    this.rt.store.run(
      `INSERT INTO slots (key, rung, market_id, barrier_e8, end_ts, asset, direction, class, k, seed, status, note, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET rung = COALESCE(excluded.rung, rung), market_id = COALESCE(excluded.market_id, market_id), barrier_e8 = COALESCE(excluded.barrier_e8, barrier_e8),
         seed = COALESCE(excluded.seed, seed), status = excluded.status, note = excluded.note, updated_at = excluded.updated_at`,
      sl.key,
      f.rung ?? null,
      f.marketId?.toString() ?? null,
      f.barrierE8?.toString() ?? null,
      Number(sl.window.endTs),
      sl.assetId,
      sl.direction,
      sl.productClass,
      sl.k,
      f.seed?.toString() ?? null,
      f.status,
      f.note ?? null,
      Date.now(),
    );
  }

  /**
   * A live rung on chain that already fills this slot (restart without the store, or another
   * factory instance): its end is the window's or, after `FixingFeedMismatch`, up to
   * `MAX_END_SHIFT_S` later (never across or onto Monday 00:00, `endMatchesSlot`).
   */
  private adopt(s: Snapshot, sl: Slot, taken: Set<string>): RungInfo | undefined {
    const same = [...s.rungs.values()]
      .filter((r) => r.rung.asset === sl.assetId && r.rung.direction === sl.direction && endMatchesSlot(sl.window.endTs, r.rung.endTs) && r.rung.class === sl.productClass && !taken.has(r.address))
      .sort((a, b) => (sl.direction === 0 ? Number(b.rung.barrierE8 - a.rung.barrierE8) : Number(a.rung.barrierE8 - b.rung.barrierE8)));
    // nearest barrier = smallest k
    const sorted = [...sl.product.k].sort((a, b) => a - b);
    return same[sorted.indexOf(sl.k)];
  }

  async createRungs(s: Snapshot): Promise<{ created: string[]; deferred: { key: string; reason: string }[] }> {
    const created: string[] = [];
    const deferred: { key: string; reason: string }[] = [];
    if (!this.o.create) return { created, deferred };
    const p = s.config.params.policy;
    if (outageActive(s.config)) return { created, deferred: [{ key: '*', reason: 'oracle outage' }] };
    const minRemaining = this.o.minRemainingS > p.minRungDurationS ? this.o.minRemainingS : p.minRungDurationS;
    const slots = desiredSlots(this.o.preset, s.now, minRemaining, this.assets);
    const taken = new Set<string>(this.rt.store.all<{ rung: string }>("SELECT rung FROM slots WHERE rung IS NOT NULL AND status = 'created'").map((r) => r.rung));
    let free = (s.reserveBalance ?? 0n) - s.vault.lockedTotal;
    const blockedAssets = new Set<AssetSymbol>();
    for (const sl of slots) {
      const row = this.slotRow(sl.key);
      // a slot the factory must not retry on its own (FixingFeedMismatch on a Monday 00:00 end):
      // the alarm holds until an operator resolves it (docs/TABLES.md V2.19 C1)
      if (row?.status === SLOT_BLOCKED) {
        deferred.push({ key: sl.key, reason: row.note ?? 'blocked' });
        blockedAssets.add(sl.asset);
        continue;
      }
      // a slot that became a rung is never re-created (an RPC that lags behind must not cause a twin)
      if (row?.status === 'created') {
        if (row.rung && !s.rungs.has(row.rung as Address) && !this.rt.sender.dryRun && Date.now() - row.updated_at > 300_000) this.warnOnce(`missing-${row.rung}`, 'a created rung is not visible on chain', { key: sl.key, rung: row.rung });
        continue;
      }
      // a creation in flight (crash or restart mid-way): adopt it if it landed, else wait out its blockhash
      if (row?.status === 'creating' && row.rung) {
        if (s.rungs.has(row.rung as Address)) {
          this.putSlot(sl, { rung: row.rung, status: 'created', note: 'landed before a restart' });
          taken.add(row.rung);
          continue;
        }
        if (Date.now() - row.updated_at < 120_000) continue;
      }
      const adopted = this.adopt(s, sl, taken);
      if (adopted) {
        taken.add(adopted.address);
        this.putSlot(sl, { rung: adopted.address, marketId: adopted.rung.marketId, barrierE8: adopted.rung.barrierE8, status: 'created', note: 'adopted from chain' });
        continue;
      }
      const defer = (reason: string) => {
        deferred.push({ key: sl.key, reason });
        this.putSlot(sl, { status: 'deferred', note: reason });
      };
      if (this.locked(s, sl.assetId)) {
        defer('event lock');
        continue;
      }
      const vol = s.vol[sl.assetId];
      if (!vol || vol.samples === 0n || s.now - vol.lastPublishTime > p.volMaxStalenessS) {
        defer('sampler stale (seed_rung needs a fresh EWMA)');
        continue;
      }
      const print = this.freshPrint(sl.asset, s.now, p);
      if (!print) {
        defer(`no print ≤ ${this.o.freshPrintS} s old (seed_rung needs ≤ ${p.buyMaxStalenessS} s)`);
        continue;
      }
      const seed = BigInt(Math.round(sl.seedUsd * 1e6));
      const maxSeed = s.vault.params.maxSeedPerRung;
      if (maxSeed > 0n && seed > maxSeed) {
        defer(`seed ${seed} above the vault max ${maxSeed}`);
        continue;
      }
      if (free < seed) {
        defer(`free reserve ${free} < seed ${seed}`);
        continue;
      }
      const sigma = this.o.sigmaOverride[sl.asset] ?? sigmaOf(vol.varBits);
      if (!(sigma > 0)) {
        defer('σ̂ is zero');
        continue;
      }
      // the plan at an end time: the window's, or a shifted one after FixingFeedMismatch (createOne)
      const planAt: EndPlan = (endTs) => placeSellable(this.engine, s.tables.params, p, { asset: sl.assetId, direction: sl.direction, endTs }, print, vol.varBits, s.now, sl.k, sigma, this.o.roundE8[sl.asset], this.o.seedBandFrac);
      const placed = planAt(sl.window.endTs);
      if (!placed) {
        defer('no barrier near k σ̂ prices inside the sales band');
        continue;
      }
      const { barrierE8, plan } = placed;
      if (placed.steps) this.rt.log.info('barrier moved into the sales band', { key: sl.key, steps: placed.steps, barrierE8, dstarBps: plan.dstarBps });
      const depAddrs = deploymentAltAddresses(s.ctx, this.rt.assetIds);
      const depAlt = this.rt.alts.containing(depAddrs) ?? (await this.rt.alts.ensure('deployment', depAddrs, () => this.rt.lifetime()));
      if (!depAlt) {
        defer('deployment lookup table warming up');
        continue;
      }
      const r = await this.createOne(s, sl, barrierE8, plan.seedPriceBps, seed, print, { [depAlt.address]: depAlt.addresses }, planAt);
      if (r.rung) {
        created.push(`${sl.key} → ${r.rung}`);
        taken.add(r.rung);
        free -= seed;
      } else {
        deferred.push({ key: sl.key, reason: r.reason });
        if (r.blocked) blockedAssets.add(sl.asset);
      }
    }
    for (const a of this.assets) this.m.alarm.set({ kind: 'fixing_feed_mismatch', asset: a }, blockedAssets.has(a) ? 1 : 0);
    return { created, deferred };
  }

  /**
   * `create_rung` + `seed_rung` for a slot, at most `CREATE_ATTEMPTS` sends. A squatted market
   * id (6009) retries with a fresh one. `FixingFeedMismatch` (6038: the asset's feeds changed
   * since the (asset, end) fixing was opened, P1-L7) retries 1 s later, which opens a new
   * fixing, with the barrier and seed re-planned at that end (`planAt`), unless the end (or the
   * shifted one) is Monday 00:00 UTC: there a shift changes the tables class (V2.3/V2.16), so
   * the slot is blocked with an alarm instead (docs/TABLES.md V2.19 C1).
   */
  private async createOne(
    s: Snapshot,
    sl: Slot,
    barrierE8: bigint,
    seedPriceBps: number,
    seed: bigint,
    print: Print,
    deploymentAlt: Record<Address, Address[]>,
    planAt: EndPlan,
  ): Promise<{ rung?: Address; reason: string; blocked?: boolean }> {
    let endTs = sl.window.endTs;
    let last = 'create + seed failed';
    for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
      const rk: RungKeys = await rungKeys(s.ctx.ids, { asset: sl.assetId, direction: sl.direction, barrierE8, endTs, marketId: randomMarketId() }, s.ctx.keys.usdcMint);
      const name = rungName(sl.asset, sl.direction, barrierE8, sl.window.tag);
      this.putSlot(sl, { rung: rk.rung, marketId: rk.marketId, barrierE8, seed, status: 'creating' });
      const r = await this.rt.postbox.with(`seed-${sl.asset}`, async () => {
        const w = await this.place(print, `seed-${sl.asset}`);
        if (w.post) {
          const po = await this.rt.sender.send({ ref: `post:seed:${sl.key}:${print.publishTime}`, kind: 'post', label: `post ${sl.asset} @${print.publishTime} (seed print)`, msg: simpleTx(this.rt.payer, [w.post], CU.pythPost, await this.common()) });
          this.recordPost(print, w.account, po, `seed-${sl.asset}`, sl.key);
          if (po.status === 'failed') return po;
        }
        const msg = createAndSeedRungTx({ ctx: s.ctx, factory: this.rt.payer, keeper: this.keeper, rk, seedPriceBps, seedAmount: seed, name, productClass: sl.productClass, print: w.ref, deploymentAlt, ...(await this.common()) });
        return this.rt.sender.send({ ref: `create:${sl.key}:${rk.marketId}`, kind: 'create', label: `create_rung + seed_rung ${name} (seed ${Number(seed) / 1e6} USDC @ ${seedPriceBps} bps)`, msg, retryAfterS: 0 });
      });
      if (r.status === 'confirmed' || r.status === 'dry') {
        this.putSlot(sl, { rung: rk.rung, status: 'created', note: r.status === 'dry' ? 'dry run' : endTs !== sl.window.endTs ? `end shifted to ${endTs} (FixingFeedMismatch at the window end)` : undefined });
        if (r.status === 'confirmed') {
          this.m.created.inc({ asset: sl.asset, class: sl.product.class });
          this.m.seeded.inc({ asset: sl.asset }, Number(seed) / 1e6);
        }
        this.rt.log.info('rung created', { key: sl.key, rung: rk.rung, barrierE8, endTs, seedPriceBps, seed, k: sl.k });
        await this.afterCreate(s, rk);
        return { rung: rk.rung, reason: 'created' };
      }
      const code = r.result?.customCode;
      last = r.result?.err ?? r.reason ?? 'failed';
      if (code === RUNGS_MARKET_ID_IN_USE) continue; // a squatted id, retry with a fresh one (ARCHITECTURE §4.1)
      if (code === RUNGS_FIXING_FEED_MISMATCH) {
        // another end time gives the rung its own fixing on the current feeds (P1-L7), but never
        // from or onto Monday 00:00: that would change the rung's tables class
        const next = endTs + 1n;
        if (isMondayMidnight(endTs) || isMondayMidnight(next)) {
          const note = `FixingFeedMismatch (6038) at end ${endTs}${isMondayMidnight(endTs) ? ' (Monday 00:00 UTC)' : ''}: the (asset, end) fixing froze other feeds, and shifting the end ${isMondayMidnight(endTs) ? 'off' : 'onto'} Monday 00:00 would change the rung's tables class; not retried until an operator clears the slot`;
          this.putSlot(sl, { status: SLOT_BLOCKED, note });
          this.rt.log.alarm('fixing_feed_mismatch', 'a Monday 00:00 slot cannot be created on its fixing and is not shifted (docs/TABLES.md V2.19 C1)', { key: sl.key, asset: sl.asset, endTs });
          this.m.alarm.set({ kind: 'fixing_feed_mismatch', asset: sl.asset }, 1);
          return { reason: note, blocked: true };
        }
        const re = planAt(next);
        if (!re) {
          const note = `FixingFeedMismatch at end ${endTs}; no barrier near k σ̂ prices inside the sales band at the shifted end ${next}`;
          this.putSlot(sl, { status: 'deferred', note });
          return { reason: note };
        }
        this.rt.log.warn('FixingFeedMismatch: end shifted by 1 s, barrier and seed re-planned', { key: sl.key, from: endTs, to: next, barrierE8: re.barrierE8, seedPriceBps: re.plan.seedPriceBps, was: { barrierE8, seedPriceBps } });
        endTs = next;
        barrierE8 = re.barrierE8;
        seedPriceBps = re.plan.seedPriceBps;
        continue;
      }
      this.putSlot(sl, { status: 'failed', note: last });
      return { reason: 'create + seed failed' };
    }
    this.putSlot(sl, { status: 'failed', note: `${CREATE_ATTEMPTS} attempts: ${last}` });
    return { reason: 'create + seed failed' };
  }

  /** The rung's escrow (anyone) and the rung lookup table buyers and provers use. */
  private async afterCreate(s: Snapshot, rk: RungKeys): Promise<void> {
    await this.rt.sender.send({ ref: `escrow:${rk.rung}`, kind: 'escrow', label: `init_rung_escrow ${rk.rung}`, msg: simpleTx(this.rt.payer, [initRungEscrowIx(s.ctx, this.rt.payer, rk)], 200_000, await this.common()) });
    await this.rt.alts.ensure(`rung:${rk.rung}`, rungAltAddresses(s.ctx, rk), () => this.rt.lifetime());
  }

  /**
   * A live, seeded rung whose lookup table no keeper offers gets one here (at most `max` per tick).
   * `afterCreate` tries once, right after the rung; if that try fails (devnet, 2026-12-07: "N is not a
   * recent slot" from a load-balanced RPC), buyers and provers would otherwise wait for a table forever.
   */
  async ensureRungTables(s: Snapshot, max = 2): Promise<number> {
    let made = 0;
    for (const r of s.rungs.values()) {
      if (made >= max) break;
      if (r.rung.status !== RUNG_LIVE || r.inventory?.status !== INV_SEEDED) continue;
      const want = rungAltAddresses(s.ctx, r.rk);
      if (this.rt.alts.byKey(`rung:${r.address}`, null) || this.rt.alts.containing(want, null)) continue;
      this.rt.log.info('rung lookup table missing; creating it', { rung: r.address });
      await this.rt.alts.ensure(`rung:${r.address}`, want, () => this.rt.lifetime());
      made++;
    }
    return made;
  }

  /**
   * After a tables roll (`update_tables` v(n+1) + `activate_tables`) every buy cites the new
   * Tables account, which no existing rung table holds: the app's table check and `airbag buy`
   * then refuse the rung until its table has it. Extend this keeper's live rung tables once per
   * version (they warm up for ≈ 32 slots, which the app shows as "warming up").
   */
  async extendRungTables(s: Snapshot): Promise<number> {
    if (this.tablesVersionSeen === s.ctx.tablesVersion) return 0;
    let extended = 0;
    let pending = false;
    for (const r of s.rungs.values()) {
      if (r.rung.status !== RUNG_LIVE || r.inventory?.status !== INV_SEEDED) continue;
      const key = `rung:${r.address}`;
      const have = this.rt.alts.byKey(key, null);
      if (!have) continue; // not ours, or not made yet (afterCreate makes it complete)
      const want = rungAltAddresses(s.ctx, r.rk);
      if (want.every((a) => have.addresses.includes(a))) continue;
      try {
        await this.rt.alts.ensure(key, want, () => this.rt.lifetime());
        const now = this.rt.alts.byKey(key, null);
        if (this.rt.sender.dryRun || (now && want.every((a) => now.addresses.includes(a)))) {
          extended++;
          this.rt.log.info('rung lookup table extended for the active tables version', { rung: r.address, table: have.address, tablesVersion: s.ctx.tablesVersion });
        } else pending = true;
      } catch (e) {
        pending = true;
        this.rt.log.warn('could not extend a rung lookup table after a tables roll', { rung: r.address, error: errorMessage(e) });
      }
    }
    if (!pending) this.tablesVersionSeen = s.ctx.tablesVersion;
    return extended;
  }

  // ------------------------------------------------------------ 6. accrue ahead of user flow
  async accrue(s: Snapshot): Promise<number> {
    if (!this.o.accrue.enabled) return 0;
    const active = new Set(s.openClaims.filter((c) => s.now - c.claim.t0 <= BigInt(this.o.accrue.activeWithinS)).map((c) => c.claim.rung as string));
    let n = 0;
    for (const r of s.rungs.values()) {
      if (r.rung.status !== RUNG_LIVE || !r.market || !active.has(r.address) || r.market.lastAccrualTs >= s.now) continue;
      const last = this.lastAccrue.get(r.address) ?? 0;
      if (Date.now() - last < this.o.accrue.everyS * 1000) continue;
      this.lastAccrue.set(r.address, Date.now());
      const o = await this.rt.sender.send({ ref: `accrue:${r.rk.market}:${s.now}`, kind: 'accrue', label: `accrue ${r.rk.market}`, msg: simpleTx(this.rt.payer, [accrueIx(r.rk.market)], 600_000, await this.common()) });
      if (o.status === 'confirmed' || o.status === 'dry') n++;
    }
    return n;
  }

  // ------------------------------------------------------------ tick
  private gauges(s: Snapshot): void {
    const counts = new Map<string, number>();
    for (const r of s.rungs.values()) {
      const k = `${ASSET_SYMBOL[r.rung.asset]}|${r.rung.class === 0 ? 'cover' : 'ladder'}|${r.rung.status === RUNG_LIVE ? (r.inventory?.status === INV_SEEDED ? 'live' : 'locked') : 'settled'}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [k, v] of counts) {
      const [asset, cls, status] = k.split('|');
      this.m.rungs.set({ asset, class: cls, status }, v);
    }
    if (s.reserveBalance !== undefined) this.m.free.set({}, Number(s.reserveBalance - s.vault.lockedTotal) / 1e6);
    s.vault.lockedByClass.forEach((v, i) => this.m.locked.set({ class: i === 0 ? 'cover' : 'ladder' }, Number(v) / 1e6));
  }

  /**
   * The factory's own reason to keep a finished rung's tables (kit/closeout.ts adds:
   * settled, past the proof deadline, no open claims): `final_lock` and every `collect`
   * use the rung table, so it stays until the vault's YES/NO are fully collected.
   */
  async tablesStillNeeded(r: RungInfo): Promise<string | undefined> {
    const inv = r.inventory;
    if (!inv) return undefined;
    if (inv.status === INV_SEEDED) return 'not final-locked';
    const [yes, no] = await this.balances([r.rk.vaultYes, r.rk.vaultNo]);
    if (yes > 0n || no > 0n) return 'outcome tokens left to collect';
    return undefined;
  }

  async tick(): Promise<FactoryReport> {
    await this.rt.alts.refreshRoot().catch(() => undefined); // lookup tables count as ready once rooted (kit/alts.ts)
    // drop tables a close-out deactivated (ours or the prover's): never used during the cool-down
    await this.rt.alts.refreshKnown().catch((e) => this.rt.log.warn('lookup table refresh failed', { error: errorMessage(e) }));
    const s = await this.snapshot();
    this.checkSetup(s);
    this.gauges(s);
    await this.rt.intake.checkAlarms();
    const breakers = await this.breakers(s);
    const volSamples = await this.sampleVol(s);
    const s2 = volSamples && !this.rt.sender.dryRun ? await this.snapshot() : s;
    const lifecycle = await this.lifecycle(s2);
    const reanchors = await this.reanchorAll(s2);
    const { created, deferred } = await this.createRungs(s2);
    await this.extendRungTables(s2).catch((e) => this.rt.log.warn('rung table refresh failed', { error: errorMessage(e) }));
    await this.ensureRungTables(s2).catch((e) => this.rt.log.warn('rung table repair failed', { error: errorMessage(e) }));
    await this.accrue(s2);
    // rung lookup tables of finished rungs: deactivate, then close after the cool-down (rent back to the factory wallet)
    const closeout = await this.rt.closeout.run(s2, (r) => this.tablesStillNeeded(r)).catch((e) => {
      this.rt.log.warn('lookup-table close-out failed', { error: errorMessage(e) });
      return undefined;
    });
    this.lastTickMs = Date.now();
    this.m.lastTick.set({}, Math.floor(this.lastTickMs / 1000));
    for (const d of deferred) this.rt.log.debug('slot deferred', d);
    return { now: s.now, created, deferred, volSamples, reanchors, lifecycle, breakers, closeout };
  }

  healthy(): boolean {
    return Date.now() - this.lastTickMs < Math.max(30_000, this.o.tickMs * 10);
  }

  async run(signal: AbortSignal): Promise<void> {
    const intake = this.rt.intake.run(signal).catch((e) => this.rt.log.error('intake stopped', { error: errorMessage(e) }));
    while (!signal.aborted) {
      try {
        await this.tick();
      } catch (e) {
        this.rt.log.error('tick failed', { error: errorMessage(e) });
      }
      await sleep(this.o.tickMs, signal);
    }
    await intake;
  }

  status(): Record<string, unknown> {
    return {
      lastTick: this.lastTickMs ? new Date(this.lastTickMs).toISOString() : null,
      preset: this.o.preset.name,
      slots: this.rt.store.all('SELECT key, rung, status, note, end_ts, updated_at FROM slots ORDER BY end_ts, key'),
      rungs: this.last ? [...this.last.rungs.values()].map((r) => ({ rung: r.address, asset: ASSET_SYMBOL[r.rung.asset], direction: r.rung.direction, barrierE8: r.rung.barrierE8, endTs: r.rung.endTs, status: r.rung.status, inventory: r.inventory?.status })) : [],
      planned: (this.rt.sender.planned as TxDescription[]).length,
      closeout: this.rt.closeout.status(),
      reanchorBudget: { policy: this.o.reanchorBudget, ...this.budget.report(this.last ? Number(this.last.now) : Math.floor(Date.now() / 1000)) },
    };
  }
}
