// WASM golden parity: the compiled engine replays all 109 vectors of
// spikes/pm-amm/golden.json (recorded from the deployed pm-AMM bytecode, ELF
// sha256 cd12a8a7…a457, in LiteSVM) bit for bit — every market field, LP field,
// predicted output and token delta — exactly as crates/airbag_math/tests/golden.rs
// does natively.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  type LpPositionState,
  type MarketState,
  decodeLpPosition,
  decodeMarketState,
  encodeLpPosition,
  encodeMarketState,
  marketAfterInitialize,
} from '../src/accounts/pmAmm.js';
import { type AirbagEngine, SwapDirection, loadAirbagEngine } from '../src/wasm/engine.js';

type J = Record<string, any>;
const golden = JSON.parse(readFileSync(new URL('../../../spikes/pm-amm/golden.json', import.meta.url), 'utf8')) as J;
const big = (v: unknown) => BigInt(v as string);

function marketFromJson(j: J): MarketState {
  const m = marketAfterInitialize(big(j.market_id), big(j.start_ts), big(j.end_ts), Number(j.initial_price_bps));
  return {
    ...m,
    lZero: big(j.l_zero_bits),
    reserveYes: big(j.reserve_yes_bits),
    reserveNo: big(j.reserve_no_bits),
    lastAccrualTs: big(j.last_accrual_ts),
    cumYesPerShare: big(j.cum_yes_per_share_bits),
    cumNoPerShare: big(j.cum_no_per_share_bits),
    totalYesDistributed: big(j.total_yes_distributed),
    totalNoDistributed: big(j.total_no_distributed),
    totalLpShares: big(j.total_lp_shares_bits),
    resolved: Boolean(j.resolved),
    winningSide: Number(j.winning_side),
    unclaimedExcessYes: big(j.unclaimed_excess_yes),
    unclaimedExcessNo: big(j.unclaimed_excess_no),
  };
}

function lpFromJson(j: J): LpPositionState {
  return {
    owner: new Uint8Array(32),
    market: new Uint8Array(32),
    shares: big(j.shares_bits),
    collateralDeposited: big(j.collateral_deposited),
    yesPerShareCheckpoint: big(j.yes_per_share_checkpoint_bits),
    noPerShareCheckpoint: big(j.no_per_share_checkpoint_bits),
    bump: 0,
    excessYes: big(j.excess_yes),
    excessNo: big(j.excess_no),
  };
}

const img = (m: MarketState) => encodeMarketState(m);
const lpImg = (l: LpPositionState) => encodeLpPosition(l);

interface Deltas {
  user_usdc: bigint;
  user_yes: bigint;
  user_no: bigint;
  vault_usdc: bigint;
  dao_usdc: bigint;
  creator_usdc: bigint | null;
  yes_supply: bigint;
  no_supply: bigint;
}
const zero = (): Deltas => ({
  user_usdc: 0n,
  user_yes: 0n,
  user_no: 0n,
  vault_usdc: 0n,
  dao_usdc: 0n,
  creator_usdc: null,
  yes_supply: 0n,
  no_supply: 0n,
});

/** One vector through the engine: returns the post states and token deltas, or throws. */
function replay(e: AirbagEngine, v: J): { market?: MarketState; lp?: LpPositionState; d: Deltas } {
  const ins: string = v.instruction;
  const now = big(v.clock.unix_timestamp);
  const { args, pre, host_prediction: hp } = v;
  const d = zero();
  const lpOut = (b: Uint8Array) => ({ ...decodeLpPosition(b), owner: new Uint8Array(32), market: new Uint8Array(32), bump: 0 });
  switch (ins) {
    case 'initialize_market+deposit_liquidity':
    case 'deposit_liquidity': {
      const key = ins === 'deposit_liquidity' ? 'market' : 'market_after_initialize_reconstructed';
      const lp = ins === 'deposit_liquidity' && pre.lp ? lpImg(lpFromJson(pre.lp)) : null;
      const amount = big(args.amount);
      const r = e.deposit(img(marketFromJson(pre[key])), lp, now, amount);
      expect(r.newShares).toBe(big(hp.new_shares_bits));
      expect(r.excessNo).toBe(big(hp.excess_no));
      if (ins !== 'deposit_liquidity') expect(r.excessYes).toBe(big(hp.excess_yes));
      d.user_usdc = -amount;
      d.vault_usdc = amount;
      return { market: decodeMarketState(r.market), lp: lpOut(r.lp), d };
    }
    case 'swap':
    case 'swap (simulated, not committed)': {
      const dir = SwapDirection[args.direction as keyof typeof SwapDirection];
      const amount = big(args.amount_in);
      const creatorPresent = typeof args.creator_usdc === 'string' ? !args.creator_usdc.startsWith('None') : true;
      const r = e.swap(img(marketFromJson(pre.market)), now, dir, amount, big(args.min_output));
      const s = r.swap;
      expect([s.feeIn, s.swapIn, s.output, s.feeOut, s.userReceives, s.daoCut, s.creatorCut]).toEqual(
        ['fee_in', 'swap_in', 'output_floor', 'fee_out', 'user_receives_net', 'dao_cut', 'creator_cut'].map((k) => big(hp[k])),
      );
      expect([s.xNew, s.yNew, s.priceNew]).toEqual(['x_new_bits', 'y_new_bits', 'price_after_lut_bits'].map((k) => big(hp[k])));
      const cre = creatorPresent ? s.creatorCut : 0n;
      if (dir === SwapDirection.UsdcToYes || dir === SwapDirection.UsdcToNo) {
        d.user_usdc = -(s.swapIn + s.daoCut + cre);
        if (dir === SwapDirection.UsdcToYes) d.user_yes = d.yes_supply = s.output;
        else d.user_no = d.no_supply = s.output;
        d.vault_usdc = s.swapIn;
      } else if (dir === SwapDirection.YesToUsdc || dir === SwapDirection.NoToUsdc) {
        const toUser = s.output - s.feeOut + (creatorPresent ? 0n : s.creatorCut);
        d.user_usdc = toUser;
        if (dir === SwapDirection.YesToUsdc) d.user_yes = d.yes_supply = -amount;
        else d.user_no = d.no_supply = -amount;
        d.vault_usdc = -(toUser + s.daoCut + cre);
      } else if (dir === SwapDirection.YesToNo) {
        d.user_yes = d.yes_supply = -amount;
        d.user_no = d.no_supply = s.output;
      } else {
        d.user_no = d.no_supply = -amount;
        d.user_yes = d.yes_supply = s.output;
      }
      d.dao_usdc = s.daoCut;
      d.creator_usdc = creatorPresent ? s.creatorCut : d.user_usdc;
      return { market: decodeMarketState(r.market), d };
    }
    case 'accrue': {
      const r = e.accrue(img(marketFromJson(pre.market)), now);
      expect(r.yesReleased).toBe(big(hp.yes_released_bits));
      expect(r.noReleased).toBe(big(hp.no_released_bits));
      return { market: decodeMarketState(r.market), d };
    }
    case 'deposit_liquidity+withdraw_liquidity': {
      const amount = big(args.amount);
      const dep = e.deposit(img(marketFromJson(pre.market)), null, now, amount);
      expect(dep.newShares).toBe(big(args.shares_to_burn_bits));
      const w = e.withdraw(dep.market, dep.lp, now, dep.newShares);
      expect([w.yesMinted, w.noMinted, w.closesPosition]).toEqual([big(hp.yes_out), big(hp.no_out), true]);
      d.user_usdc = -amount;
      d.vault_usdc = amount;
      d.user_yes = d.yes_supply = w.yesMinted;
      d.user_no = d.no_supply = w.noMinted;
      return { market: decodeMarketState(w.market), d };
    }
    case 'withdraw_liquidity': {
      const w = e.withdraw(img(marketFromJson(pre.market)), lpImg(lpFromJson(pre.lp)), now, big(args.shares_to_burn_bits));
      d.user_yes = d.yes_supply = w.yesMinted;
      d.user_no = d.no_supply = w.noMinted;
      expect(w.closesPosition).toBe(v.post.lp === null);
      return { market: decodeMarketState(w.market), lp: v.post.lp === null ? undefined : lpOut(w.lp), d };
    }
    case 'claim_lp_residuals': {
      const r = e.claimLpResiduals(img(marketFromJson(pre.market)), lpImg(lpFromJson(pre.lp)), now);
      d.user_yes = d.yes_supply = r.yes;
      d.user_no = d.no_supply = r.no;
      return { market: decodeMarketState(r.market), lp: lpOut(r.lp), d };
    }
    case 'resolve_market': {
      const m = e.resolve(img(marketFromJson(pre.market)), now, args.winning_side === 'Yes');
      return { market: decodeMarketState(m), d };
    }
    case 'redeem_pair': {
      const a = big(args.amount);
      d.user_yes = d.user_no = d.yes_supply = d.no_supply = -a;
      d.user_usdc = a;
      d.vault_usdc = -a;
      return { market: marketFromJson(pre.market), d };
    }
    case 'claim_winnings': {
      const m = { ...marketAfterInitialize(0n, 0n, 1n, 1000), resolved: true, winningSide: 1 };
      const [uy, un, vault] = [big(pre.user_yes), big(pre.user_no), big(pre.vault)];
      const pay = e.claimWinningsPayout(img(m), uy, un, vault);
      d.user_usdc = pay;
      d.vault_usdc = -pay;
      d.user_yes = d.yes_supply = -uy;
      d.user_no = d.no_supply = -un;
      return { d };
    }
    default:
      throw new Error(`unknown instruction ${ins}`);
  }
}

describe('WASM golden parity (spikes/pm-amm/golden.json)', () => {
  let engine: AirbagEngine;
  beforeAll(async () => {
    engine = await loadAirbagEngine();
  });

  it('pins the recorded program', () => {
    expect(golden.format.program.sha256_elf).toBe('cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457');
    expect(golden.vectors.length).toBe(109);
  });

  it('replays every vector bit for bit (state, outputs and token deltas)', () => {
    let swaps = 0;
    for (const v of golden.vectors as J[]) {
      if (String(v.instruction).startsWith('swap')) swaps++;
      const got = replay(engine, v);
      if (got.market) expect(got.market, `${v.id}: market`).toEqual(marketFromJson(v.post.market));
      if (got.lp) expect(got.lp, `${v.id}: lp`).toEqual(lpFromJson(v.post.lp));
      const want = zero();
      for (const k of Object.keys(want) as (keyof Deltas)[]) want[k] = big(v.token_deltas[k]) as never;
      if (got.d.creator_usdc === null) want.creator_usdc = null;
      expect(got.d, `${v.id}: token deltas`).toEqual(want);
    }
    expect(swaps).toBe(98);
  });
});
