/**
 * Raw transaction → derived rows. Pure with respect to its input: re-processing a
 * signature deletes what it wrote before and writes the same rows again, and every
 * entity column is owned by exactly one event, so the result does not depend on the
 * order in which transactions are processed (backfill may deliver older ones later).
 *
 * What is derived from one transaction:
 * - `txs`: summary (fee payer, signers, error code, instruction names, CU, truncated logs);
 * - `events`: every Anchor event of the three programs (SDK `decodeEvents`, attributed
 *   by invoke stack), and the entity tables they drive: rungs, claims, payouts (print
 *   publish_time → payout block time / slot latency), proofs, fixings + checkpoints,
 *   vault flows (every reserve movement), fee flows, vol samples, breakers;
 * - `swaps`: every pm-AMM swap, top-level or inner (SDK `decodePmAmmSwaps`), attributed
 *   to a wallet (a user's buy_claim CPI → the buyer who signed; sell_back through the
 *   escrow PDA → the claim owner; keeper re-anchoring → the vault authority), split
 *   fee-paying (USDC in/out, 2 %) vs fee-free (YES↔NO), with the DAO / creator fee
 *   from token balance deltas (or the program's fee formula for USDC-in swaps when the
 *   node gave no token balances);
 * - `pyth_prints`: signed prints posted in the transaction (proofs, checkpoints);
 * - `flight_orders`: Flight-proxied Phoenix market orders (ours = our builder code).
 */
import { type AirbagIds, BPF_LOADER_UPGRADEABLE, type DeploymentKeys, PHOENIX_PROGRAM, decodeEvents, decodePmAmmSwaps, type JsonTx } from '@airbag/sdk';
import type { Address } from '@solana/kit';

import { type Store } from './db.js';
import { DERIVED_VERSION } from './db.js';
import { LOADER_INSTRUCTIONS, type TxView, flightOrders, hex, instructionName, loaderTag, pythPosts, returnDataFromLogs, txView } from './decode.js';
import { dec, num, plain, stringify } from './json.js';
import type { RpcTransaction } from './types.js';

export interface ProcessContext {
  ids: AirbagIds;
  pmAmm: string;
  usdcMint: string;
  keys: DeploymentKeys;
  builders: Set<string>;
  /** Programs (and their ProgramData accounts) whose loader instructions are recorded: address → label. */
  watchedPrograms?: Map<string, string>;
}

type Ev = { seq: number; program: string; name: string; data: Record<string, any> };

/** pm-AMM `fee_of`: floor(a · 200 / 10 000) (INTERFACE.md §5, swap.rs:23-30). */
export const pmFeeOf = (a: bigint) => (a * 200n) / 10_000n;

export class Processor {
  readonly store: Store;
  readonly ctx: ProcessContext;
  /** Transactions parked by a processing error since start. */
  errors = 0;
  constructor(store: Store, ctx: ProcessContext) {
    this.store = store;
    this.ctx = ctx;
  }

  /** Processes raw transactions not yet at DERIVED_VERSION, in chain order. Returns how many. */
  processPending(limit = 500): number {
    const rows = this.store.all<{ signature: string; json: string }>(
      'SELECT signature, json FROM raw_txs WHERE processed_version < ? AND process_error IS NULL ORDER BY slot, COALESCE(tx_index, 0), signature LIMIT ?',
      DERIVED_VERSION,
      limit,
    );
    for (const r of rows) {
      try {
        this.processRaw(r.signature, JSON.parse(r.json) as RpcTransaction);
      } catch (e) {
        // its SQLite transaction rolled back; park it so it cannot stall the others (retried on restart or reindex)
        this.store.run('UPDATE raw_txs SET process_error = ? WHERE signature = ?', String((e as Error).message ?? e).slice(0, 500), r.signature);
        this.errors++;
      }
    }
    const aux = this.store.all<{ signature: string; json: string }>('SELECT signature, json FROM aux_txs WHERE processed_version < ? ORDER BY slot LIMIT ?', DERIVED_VERSION, limit);
    for (const r of aux) {
      try {
        this.processAux(r.signature, JSON.parse(r.json) as RpcTransaction);
      } catch {
        this.store.run('UPDATE aux_txs SET processed_version = ? WHERE signature = ?', DERIVED_VERSION, r.signature);
        this.errors++;
      }
    }
    return rows.length + aux.length;
  }

  /** Rebuilds every derived table from the stored raw transactions. */
  reindex(): number {
    this.store.resetDerived();
    let n = 0;
    for (;;) {
      const k = this.processPending(1_000);
      n += k;
      if (!k) return n;
    }
  }

  processRaw(signature: string, tx: RpcTransaction): void {
    const v = txView(tx, signature);
    this.store.tx(() => {
      this.store.deleteBySignature(signature);
      this.write(v, tx);
      this.store.run('UPDATE raw_txs SET processed_version = ? WHERE signature = ?', DERIVED_VERSION, signature);
    });
  }

  /** A prover's Pyth post fetched only to link a proof to its signed print. */
  processAux(signature: string, tx: RpcTransaction): void {
    const v = txView(tx, signature);
    this.store.tx(() => {
      this.store.run('DELETE FROM pyth_prints WHERE signature = ?', signature);
      if (!v.failed) this.writePrints(v, 'aux');
      this.store.run('UPDATE aux_txs SET processed_version = ? WHERE signature = ?', DERIVED_VERSION, signature);
    });
  }

  private write(v: TxView, tx: RpcTransaction): void {
    const s = this.store;
    const w = this.ctx.watchedPrograms;
    const names = v.top
      .map((ix) => {
        const n = instructionName(this.ctx.ids, this.ctx.pmAmm, ix.program, ix.data);
        if (!n || n === 'phoenix') return null;
        // loader instructions are named only when they touch a watched program
        if (n.startsWith('loader.') && !(w && ix.accounts.some((a) => w.has(a)))) return null;
        return n;
      })
      .filter((x): x is string => x !== null);
    s.insert('txs', {
      signature: v.signature,
      slot: v.slot,
      tx_index: v.txIndex,
      block_time: v.blockTime,
      fee_payer: v.feePayer,
      signers: JSON.stringify(v.signers),
      failed: v.failed ? 1 : 0,
      err: v.failed ? stringify(v.err) : null,
      error_code: v.errorCode,
      fee: v.fee,
      cu: v.cu,
      instructions: JSON.stringify(names),
      logs_truncated: v.logsTruncated ? 1 : 0,
    });
    // Flight orders are recorded even when the transaction failed (funnel analytics)
    const hasBuy = names.includes('claims.BuyClaim');
    const ret = returnDataFromLogs(v.logs, PHOENIX_PROGRAM);
    for (const o of flightOrders(v)) {
      s.insert('flight_orders', {
        signature: v.signature,
        ix_index: o.ixIndex,
        builder_authority: o.builderAuthority,
        builder_trader_account: o.builderTraderAccount,
        trader_wallet: o.traderWallet,
        trader_account: o.traderAccount,
        orderbook: o.orderbook,
        inner_kind: o.innerKind,
        side: o.side ?? null,
        price_in_ticks: o.priceInTicks?.toString() ?? null,
        num_base_lots: o.numBaseLots?.toString() ?? null,
        num_quote_lots: o.numQuoteLots?.toString() ?? null,
        min_base_lots_to_fill: o.minBaseLotsToFill?.toString() ?? null,
        min_quote_lots_to_fill: o.minQuoteLotsToFill?.toString() ?? null,
        self_trade_behavior: o.selfTradeBehavior ?? null,
        match_limit: o.matchLimit?.toString() ?? null,
        client_order_id: o.clientOrderId?.toString() ?? null,
        last_valid_slot: o.lastValidSlot?.toString() ?? null,
        reduce_only: o.reduceOnly === undefined ? null : o.reduceOnly ? 1 : 0,
        cancel_existing: o.cancelExisting === undefined ? null : o.cancelExisting ? 1 : 0,
        fee_bps_override: o.feeBpsOverride?.toString() ?? null,
        ours: this.ctx.builders.has(o.builderAuthority) ? 1 : 0,
        with_buy_claim: hasBuy ? 1 : 0,
        failed: v.failed ? 1 : 0,
        phoenix_return_b64: v.failed ? null : ret,
        slot: v.slot,
        block_time: v.blockTime,
      });
    }
    if (v.failed) return;
    this.writeUpgrades(v);
    const events: Ev[] = decodeEvents(v.logs, this.ctx.ids).map((e, seq) => ({ seq, program: e.program, name: e.name, data: e.data as Record<string, any> }));
    for (const e of events) {
      s.insert('events', { signature: v.signature, seq: e.seq, program: e.program, name: e.name, data: stringify(plain(e.data)), slot: v.slot, block_time: v.blockTime });
      this.onEvent(v, e, events);
    }
    this.writeSwaps(v, tx, events);
    this.writePrints(v, 'tx');
  }

  private onEvent(v: TxView, e: Ev, all: Ev[]): void {
    const s = this.store;
    const d = e.data;
    const at = { slot: v.slot, block_time: v.blockTime };
    const flow = (kind: string, rung: string | null, amount: unknown, reserveDelta: bigint | number) =>
      s.insert('vault_flows', { signature: v.signature, seq: e.seq, kind, rung, amount: num(amount), reserve_delta: Number(reserveDelta), ...at });
    const fee = (kind: string, amount: unknown, market: string | null = null) => s.insert('fee_flows', { signature: v.signature, seq: e.seq, kind, market, amount: num(amount), ...at });
    switch (`${e.program}.${e.name}`) {
      case 'rungs.RungCreated':
        s.upsert('rungs', ['rung'], {
          rung: d.rung,
          market: d.market,
          market_id: dec(d.marketId),
          fixing: d.fixing,
          asset: d.asset,
          direction: d.direction,
          barrier_e8: num(d.barrierE8),
          end_ts: num(d.endTs),
          seed_price_bps: d.seedPriceBps,
          class: d.class,
          created_sig: v.signature,
          created_slot: v.slot,
          created_at: v.blockTime,
        });
        s.upsert('fixings', ['fixing'], { fixing: d.fixing, asset: d.asset, end_ts: num(d.endTs) });
        break;
      case 'vault.RungSeeded':
        s.upsert('rungs', ['rung'], {
          rung: d.rung,
          market: d.market,
          seed_amount: num(d.amount),
          seed_lp_shares_bits: dec(d.lpSharesBits),
          seed_z_pool_bits: dec(d.zPoolBits),
          seed_z_anchor_bits: dec(d.zAnchorBits),
          seed_sig: v.signature,
        });
        flow('seed', d.rung, d.amount, -BigInt(d.amount));
        break;
      case 'claims.EscrowInitialized':
        s.upsert('rungs', ['rung'], { rung: d.rung, escrow: d.escrow, escrow_sig: v.signature });
        break;
      case 'claims.ClaimBought':
        s.upsert('claims', ['claim'], {
          claim: d.claim,
          owner: d.owner,
          rung: d.rung,
          cover: num(d.cover),
          t0: num(d.t0),
          amount_in: num(d.amountIn),
          fee_in: num(d.feeIn),
          tokens_out: num(d.tokensOut),
          p_bar_bits: dec(d.pBarBits),
          premium: num(d.premium),
          loading: num(d.loading),
          dstar_bps: num(d.dstarBps),
          path_mult_e4: num(d.pathMultE4),
          mode: d.mode,
          buy_sig: v.signature,
          buy_slot: v.slot,
          buy_time: v.blockTime,
        });
        break;
      case 'vault.ReserveLocked':
        flow('loading', d.rung, d.loading, BigInt(d.loading));
        s.insert('vault_flows', { signature: v.signature, seq: e.seq, kind: 'lock', rung: d.rung, amount: num(d.cover), reserve_delta: 0, ...at });
        break;
      case 'vault.ReserveReleased':
        flow('release', d.rung, d.cover, 0);
        break;
      case 'vault.ClaimPaidOut':
        flow('payout', d.rung, d.amount, -BigInt(d.amount));
        break;
      case 'claims.ClaimPaid': {
        // the TouchProven of this claim's batch follows its ClaimPaid events
        const proof = all.find((x) => x.seq > e.seq && x.name === 'TouchProven' && x.program === 'claims');
        const pd = proof?.data;
        s.upsert('claims', ['claim'], {
          claim: d.claim,
          owner: d.owner,
          rung: pd?.rung ?? null,
          paid_sig: v.signature,
          paid_slot: v.slot,
          paid_time: v.blockTime,
          paid_rule: d.rule,
          paid_publish_time: num(d.publishTime),
          paid_destination: d.destination,
        });
        const postedSlot = pd ? num(pd.postedSlot) : null;
        s.insert('payouts', {
          claim: d.claim,
          signature: v.signature,
          slot: v.slot,
          block_time: v.blockTime,
          owner: d.owner,
          destination: d.destination,
          cover: num(d.cover),
          rule: d.rule,
          publish_time: num(d.publishTime),
          rung: pd?.rung ?? null,
          prover: pd?.prover ?? null,
          posted_slot: postedSlot,
          price_e18: pd ? dec(pd.priceE18) : null,
          source: pd?.source ?? null,
          latency_s: v.blockTime === null ? null : v.blockTime - num(d.publishTime),
          latency_slots: postedSlot === null ? null : v.slot - postedSlot,
        });
        break;
      }
      case 'claims.TouchProven':
        s.insert('proofs', {
          signature: v.signature,
          seq: e.seq,
          rung: d.rung,
          prover: d.prover,
          rule: d.rule,
          publish_time: num(d.publishTime),
          price_e18: dec(d.priceE18),
          posted_slot: num(d.postedSlot),
          source: d.source,
          claims_paid: num(d.claimsPaid),
          cover_paid: num(d.coverPaid),
          single_rule_paid: num(d.singleRulePaid),
          ...at,
        });
        break;
      case 'claims.ClaimSold':
        s.upsert('claims', ['claim'], { claim: d.claim, owner: d.owner, sold_sig: v.signature, sold_time: v.blockTime, sold_for: num(d.usdcOut) });
        break;
      case 'claims.ClaimExpired':
        s.upsert('claims', ['claim'], { claim: d.claim, owner: d.owner, expired_sig: v.signature, expired_time: v.blockTime });
        break;
      case 'claims.ClaimClosed':
        s.upsert('claims', ['claim'], { claim: d.claim, owner: d.owner, closed_sig: v.signature, closed_time: v.blockTime, closed_status: d.status });
        break;
      case 'vault.Collected':
        flow('collect', d.rung, d.usdc, BigInt(d.usdc));
        break;
      case 'vault.ResidualsClaimed':
        if (d.finalLock) s.upsert('rungs', ['rung'], { rung: d.rung, final_lock_sig: v.signature, final_lock_at: v.blockTime });
        break;
      case 'vault.TeamDeposited':
        flow('team_deposit', null, d.amount, BigInt(d.amount));
        break;
      case 'vault.WithdrawalExecuted':
        flow('team_withdrawal', null, d.amount, -BigInt(d.amount));
        break;
      case 'vault.FeesSwept':
        flow('fees_to_reserve', null, d.reserve, BigInt(d.reserve));
        fee('swept_total', d.total);
        fee('swept_reserve', d.reserve);
        fee('swept_bounty', d.bounty);
        fee('swept_captains', d.captains);
        fee('swept_treasury', d.treasury);
        break;
      case 'vault.BountyPaid':
        fee('bounty_paid', d.amount);
        break;
      case 'rungs.CreatorFeesForwarded':
        fee('creator_forwarded', d.amount);
        break;
      case 'rungs.CheckpointRecorded':
        s.insert('checkpoints', {
          signature: v.signature,
          seq: e.seq,
          fixing: d.fixing,
          slot_index: d.slot,
          kind: 'recorded',
          publish_time: num(d.publishTime),
          price: dec(d.price),
          exponent: d.exponent,
          value_e18: dec(d.valueE18),
          source: d.source,
          chainlink: d.chainlink ? 1 : 0,
          outcome: null,
          ...at,
        });
        break;
      case 'rungs.CheckpointChallenged':
        s.insert('checkpoints', {
          signature: v.signature,
          seq: e.seq,
          fixing: d.fixing,
          slot_index: d.slot,
          kind: 'challenged',
          publish_time: num(d.publishTime),
          price: null,
          exponent: null,
          value_e18: null,
          source: d.source,
          chainlink: 0,
          outcome: d.outcome,
          ...at,
        });
        break;
      case 'rungs.FixingSettled':
        s.upsert('fixings', ['fixing'], { fixing: d.fixing, settled_sig: v.signature, settled_at: v.blockTime, mode: d.mode, value_e18: dec(d.valueE18) });
        break;
      case 'rungs.RungSettled':
        s.upsert('rungs', ['rung'], { rung: d.rung, market: d.market, settled_sig: v.signature, settled_at: v.blockTime, yes_won: d.yesWon ? 1 : 0, settle_value_e18: dec(d.valueE18) });
        break;
      case 'rungs.VolSampled':
        s.insert('vol_samples', {
          signature: v.signature,
          seq: e.seq,
          asset: d.asset,
          grid_ts: num(d.gridTs),
          publish_time: num(d.publishTime),
          price: dec(d.price),
          var_bits: dec(d.varBits),
          return_sigmas_e4: num(d.returnSigmasE4),
          rebased: d.rebased ? 1 : 0,
          step: d.step,
          span_s: num(d.spanS),
          ...at,
        });
        break;
      case 'vault.BreakerTripped':
        s.insert('breakers', { signature: v.signature, seq: e.seq, kind: d.kind, asset: d.asset, halted_until: num(d.haltedUntil), detail: dec(d.detail), ...at });
        break;
      default:
        break;
    }
  }

  private writeSwaps(v: TxView, tx: RpcTransaction, events: Ev[]): void {
    const swaps = decodePmAmmSwaps(tx as unknown as JsonTx, this.ctx.pmAmm as Address);
    if (!swaps.length) return;
    const k = this.ctx.keys;
    const usdc = this.ctx.usdcMint;
    const signers = new Set(v.signers);
    const sold = events.find((e) => e.name === 'ClaimSold');
    const byPos = new Map(v.all.map((ix) => [`${ix.outerIndex}:${ix.innerIndex}`, ix]));
    const rows = swaps.map((sw, i) => {
      const ix = byPos.get(`${sw.outerIndex}:${sw.innerIndex ?? -1}`)!;
      const outerName = instructionName(this.ctx.ids, this.ctx.pmAmm, v.top[sw.outerIndex].program, v.top[sw.outerIndex].data);
      const context =
        sw.caller === null
          ? 'direct'
          : outerName === 'claims.BuyClaim'
            ? 'buy_claim'
            : outerName === 'claims.SellBack'
              ? 'sell_back'
              : outerName === 'vault.Reanchor'
                ? 'reanchor'
                : `cpi:${outerName ?? sw.caller}`;
      let wallet: string = sw.signer;
      if (!signers.has(sw.signer)) {
        // a PDA signed the swap: the escrow for a sell-back (→ the claim owner), the vault authority for re-anchoring
        wallet = context === 'sell_back' && sold ? sold.data.owner : sw.signer === k.vaultAuthority ? k.vaultAuthority : v.feePayer;
      }
      const dir = Number(sw.direction);
      return { sw, i, ix, context, wallet, dir, feePaying: dir <= 3 };
    });
    // fees: token deltas of each swap's dao_usdc (account 9) and creator_usdc (account 10)
    const delta = (acct: string | undefined) => {
      if (!acct || !v.tokenDeltas) return null;
      const d = v.tokenDeltas.find((t) => t.account === acct && t.mint === usdc);
      return d ? d.delta : 0n;
    };
    const feeOf = new Map<number, { dao: bigint | null; creator: bigint | null }>();
    const groups = new Map<string, typeof rows>();
    for (const r of rows.filter((r) => r.feePaying)) {
      const key = `${r.ix.accounts[9]}|${r.ix.accounts[10]}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    for (const [key, list] of groups) {
      const [daoAcct, creatorAcct] = key.split('|');
      const creatorPresent = creatorAcct !== this.ctx.pmAmm;
      // the program's split: dao = floor(total/2), creator = total − dao (INTERFACE.md §5)
      const formula = (r: (typeof rows)[number]) => {
        if (r.dir > 1) return null; // USDC-out: fee depends on the curve output
        const total = pmFeeOf(BigInt(r.sw.amountIn));
        const dao = total / 2n;
        return { dao, creator: creatorPresent ? total - dao : 0n };
      };
      const dDao = delta(daoAcct);
      const dCreator = creatorPresent ? delta(creatorAcct) : 0n;
      if (list.length === 1 && dDao !== null) {
        feeOf.set(list[0].i, { dao: dDao, creator: dCreator });
        continue;
      }
      let restDao = dDao;
      let restCreator = dCreator;
      const outs: typeof rows = [];
      for (const r of list) {
        const f = formula(r);
        if (!f) {
          outs.push(r);
          continue;
        }
        feeOf.set(r.i, f);
        if (restDao !== null) restDao -= f.dao;
        if (restCreator !== null) restCreator -= f.creator;
      }
      for (const r of outs) feeOf.set(r.i, outs.length === 1 ? { dao: restDao, creator: restCreator } : { dao: null, creator: null });
    }
    for (const r of rows) {
      const f = r.feePaying ? feeOf.get(r.i) : { dao: 0n, creator: 0n };
      // USDC volume: gross USDC in, or the USDC the pool paid out (its vault's delta, when this is the market's only swap here)
      let usdcVolume: number | null = null;
      if (r.dir <= 1) usdcVolume = num(r.sw.amountIn);
      else if (r.dir <= 3) {
        const sameMarket = rows.filter((x) => x.sw.market === r.sw.market).length === 1;
        const pv = sameMarket ? delta(r.ix.accounts[5]) : null;
        usdcVolume = pv === null ? null : Number(-pv);
      }
      this.store.insert('swaps', {
        signature: v.signature,
        outer_index: r.sw.outerIndex,
        inner_index: r.sw.innerIndex ?? -1,
        market: r.sw.market,
        direction: r.dir,
        amount_in: num(r.sw.amountIn),
        min_output: num(r.sw.minOutput),
        signer: r.sw.signer,
        wallet: r.wallet,
        caller: r.sw.caller,
        outer_program: r.sw.outerProgram,
        context: r.context,
        fee_paying: r.feePaying ? 1 : 0,
        usdc_volume: usdcVolume,
        dao_fee: f?.dao === null || f?.dao === undefined ? null : Number(f.dao),
        creator_fee: f?.creator === null || f?.creator === undefined ? null : Number(f.creator),
        slot: v.slot,
        block_time: v.blockTime,
      });
      if (f?.dao !== null && f?.dao !== undefined && f.dao > 0n) {
        this.store.insert('fee_flows', { signature: v.signature, seq: 1000 + r.i, kind: 'pm_dao', market: r.sw.market, amount: Number(f.dao), slot: v.slot, block_time: v.blockTime });
      }
      if (f?.creator !== null && f?.creator !== undefined && f.creator > 0n) {
        this.store.insert('fee_flows', { signature: v.signature, seq: 1000 + r.i, kind: 'pm_creator', market: r.sw.market, amount: Number(f.creator), slot: v.slot, block_time: v.blockTime });
      }
    }
  }

  /** Loader instructions on the pm-AMM or our programs (upgrade, extend, authority change, close). */
  private writeUpgrades(v: TxView): void {
    const w = this.ctx.watchedPrograms;
    if (!w) return;
    for (const ix of v.top) {
      if (ix.program !== BPF_LOADER_UPGRADEABLE) continue;
      const hits = ix.accounts.filter((a) => w.has(a));
      if (!hits.length) continue;
      // name the program itself when it is listed (Upgrade, Extend), else its ProgramData (SetAuthority)
      const hit = hits.find((a) => !w.get(a)!.endsWith('ProgramData')) ?? hits[0];
      const tag = loaderTag(ix.data);
      const kind = tag === null ? 'unknown' : (LOADER_INSTRUCTIONS[tag] ?? 'unknown');
      // Upgrade: authority is account 6; SetAuthority(Checked): current authority is account 1
      const authority = kind === 'Upgrade' ? ix.accounts[6] : kind.startsWith('SetAuthority') ? ix.accounts[1] : null;
      this.store.insert('program_upgrades', {
        signature: v.signature,
        ix_index: ix.outerIndex,
        program: hit,
        label: w.get(hit)!.replace(/ ProgramData$/, ''),
        kind,
        authority: authority ?? null,
        slot: v.slot,
        block_time: v.blockTime,
      });
    }
  }

  private writePrints(v: TxView, origin: 'tx' | 'aux'): void {
    for (const p of pythPosts(v)) {
      this.store.insert('pyth_prints', {
        signature: v.signature,
        seq: p.seq,
        origin,
        program: p.program,
        kind: p.kind,
        price_account: p.priceAccount,
        feed_id: p.feedId,
        publish_time: Number(p.publishTime),
        prev_publish_time: Number(p.prevPublishTime),
        price: p.price.toString(),
        conf: p.conf.toString(),
        exponent: p.exponent,
        ema_price: p.emaPrice.toString(),
        slot: v.slot,
        block_time: v.blockTime,
        vaa_hex: hex(p.vaa),
        message_hex: hex(p.message),
        proof_json: JSON.stringify(p.proof.map((x) => hex(x))),
      });
    }
  }
}
