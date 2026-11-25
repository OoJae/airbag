/**
 * pm-AMM `Market` and `LpPosition` account images.
 *
 * Layout: spikes/pm-amm/INTERFACE.md §2.3 (sparkfun-labs/pm-amm @ d5b407b, deployed
 * ELF cd12a8a7…a457), the same offsets as `airbag_math::pm_amm::{market_offsets,
 * lp_offsets}`. The WASM engine reads and writes these images; the Codama client
 * (`pmAmm.getMarketDecoder()`) decodes the same bytes (test/decoders.test.ts).
 */

export const MARKET_DISCRIMINATOR = Uint8Array.from([0xdb, 0xbe, 0xd5, 0x37, 0x00, 0xe3, 0xc6, 0x9a]);
export const LP_POSITION_DISCRIMINATOR = Uint8Array.from([0x69, 0xf1, 0x25, 0xc8, 0xe0, 0x02, 0xfc, 0x5a]);

export const MARKET_OFFSETS = {
  authority: 8,
  marketId: 40,
  collateralMint: 48,
  yesMint: 80,
  noMint: 112,
  vault: 144,
  startTs: 176,
  endTs: 184,
  lZero: 192,
  reserveYes: 208,
  reserveNo: 224,
  lastAccrualTs: 240,
  cumYesPerShare: 248,
  cumNoPerShare: 264,
  totalYesDistributed: 280,
  totalNoDistributed: 288,
  totalLpShares: 296,
  resolved: 312,
  winningSide: 313,
  bump: 314,
  name: 315,
  initialPriceBps: 379,
  group: 381,
  unclaimedExcessYes: 413,
  unclaimedExcessNo: 421,
  serializedEnd: 429,
  accountLen: 443,
} as const;

export const LP_OFFSETS = {
  owner: 8,
  market: 40,
  shares: 72,
  collateralDeposited: 88,
  yesPerShareCheckpoint: 96,
  noPerShareCheckpoint: 112,
  bump: 128,
  excessYes: 129,
  excessNo: 137,
  accountLen: 145,
} as const;

/** Fixed-point fields are I80F48 raw bits (u128 on the wire). */
export interface MarketState {
  authority: Uint8Array;
  marketId: bigint;
  collateralMint: Uint8Array;
  yesMint: Uint8Array;
  noMint: Uint8Array;
  vault: Uint8Array;
  startTs: bigint;
  endTs: bigint;
  lZero: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  lastAccrualTs: bigint;
  cumYesPerShare: bigint;
  cumNoPerShare: bigint;
  totalYesDistributed: bigint;
  totalNoDistributed: bigint;
  totalLpShares: bigint;
  resolved: boolean;
  /** 0 unresolved, 1 YES, 2 NO. */
  winningSide: number;
  bump: number;
  name: string;
  initialPriceBps: number;
  group: Uint8Array;
  unclaimedExcessYes: bigint;
  unclaimedExcessNo: bigint;
}

export interface LpPositionState {
  owner: Uint8Array;
  market: Uint8Array;
  shares: bigint;
  collateralDeposited: bigint;
  yesPerShareCheckpoint: bigint;
  noPerShareCheckpoint: bigint;
  bump: number;
  excessYes: bigint;
  excessNo: bigint;
}

function dv(d: Uint8Array): DataView {
  return new DataView(d.buffer, d.byteOffset, d.byteLength);
}
function u128(v: DataView, o: number): bigint {
  return (v.getBigUint64(o + 8, true) << 64n) | v.getBigUint64(o, true);
}
function setU128(v: DataView, o: number, x: bigint): void {
  const y = BigInt.asUintN(128, x);
  v.setBigUint64(o, y & 0xffff_ffff_ffff_ffffn, true);
  v.setBigUint64(o + 8, y >> 64n, true);
}
function eq(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function isMarketAccount(d: Uint8Array): boolean {
  return d.length >= MARKET_OFFSETS.serializedEnd && eq(d.subarray(0, 8), MARKET_DISCRIMINATOR);
}

export function decodeMarketState(d: Uint8Array): MarketState {
  const O = MARKET_OFFSETS;
  if (!isMarketAccount(d)) throw new Error('not a pm-AMM Market account');
  const v = dv(d);
  const name = new TextDecoder().decode(d.subarray(O.name, O.name + 64)).replace(/\0+$/, '');
  return {
    authority: d.slice(O.authority, O.authority + 32),
    marketId: v.getBigUint64(O.marketId, true),
    collateralMint: d.slice(O.collateralMint, O.collateralMint + 32),
    yesMint: d.slice(O.yesMint, O.yesMint + 32),
    noMint: d.slice(O.noMint, O.noMint + 32),
    vault: d.slice(O.vault, O.vault + 32),
    startTs: v.getBigInt64(O.startTs, true),
    endTs: v.getBigInt64(O.endTs, true),
    lZero: u128(v, O.lZero),
    reserveYes: u128(v, O.reserveYes),
    reserveNo: u128(v, O.reserveNo),
    lastAccrualTs: v.getBigInt64(O.lastAccrualTs, true),
    cumYesPerShare: u128(v, O.cumYesPerShare),
    cumNoPerShare: u128(v, O.cumNoPerShare),
    totalYesDistributed: v.getBigUint64(O.totalYesDistributed, true),
    totalNoDistributed: v.getBigUint64(O.totalNoDistributed, true),
    totalLpShares: u128(v, O.totalLpShares),
    resolved: d[O.resolved] !== 0,
    winningSide: d[O.winningSide],
    bump: d[O.bump],
    name,
    initialPriceBps: v.getUint16(O.initialPriceBps, true),
    group: d.slice(O.group, O.group + 32),
    unclaimedExcessYes: v.getBigUint64(O.unclaimedExcessYes, true),
    unclaimedExcessNo: v.getBigUint64(O.unclaimedExcessNo, true),
  };
}

/** Writes `m` over a copy of `base` (or a zeroed 443-byte account). */
export function encodeMarketState(m: MarketState, base?: Uint8Array): Uint8Array {
  const O = MARKET_OFFSETS;
  const d = new Uint8Array(Math.max(base?.length ?? 0, O.accountLen));
  if (base) d.set(base);
  const v = dv(d);
  d.set(MARKET_DISCRIMINATOR, 0);
  d.set(m.authority, O.authority);
  v.setBigUint64(O.marketId, m.marketId, true);
  d.set(m.collateralMint, O.collateralMint);
  d.set(m.yesMint, O.yesMint);
  d.set(m.noMint, O.noMint);
  d.set(m.vault, O.vault);
  v.setBigInt64(O.startTs, m.startTs, true);
  v.setBigInt64(O.endTs, m.endTs, true);
  setU128(v, O.lZero, m.lZero);
  setU128(v, O.reserveYes, m.reserveYes);
  setU128(v, O.reserveNo, m.reserveNo);
  v.setBigInt64(O.lastAccrualTs, m.lastAccrualTs, true);
  setU128(v, O.cumYesPerShare, m.cumYesPerShare);
  setU128(v, O.cumNoPerShare, m.cumNoPerShare);
  v.setBigUint64(O.totalYesDistributed, m.totalYesDistributed, true);
  v.setBigUint64(O.totalNoDistributed, m.totalNoDistributed, true);
  setU128(v, O.totalLpShares, m.totalLpShares);
  d[O.resolved] = m.resolved ? 1 : 0;
  d[O.winningSide] = m.winningSide;
  d[O.bump] = m.bump;
  const nm = new Uint8Array(64);
  nm.set(new TextEncoder().encode(m.name).subarray(0, 64));
  d.set(nm, O.name);
  v.setUint16(O.initialPriceBps, m.initialPriceBps, true);
  d.set(m.group, O.group);
  v.setBigUint64(O.unclaimedExcessYes, m.unclaimedExcessYes, true);
  v.setBigUint64(O.unclaimedExcessNo, m.unclaimedExcessNo, true);
  return d;
}

/** The state `initialize_market` writes, keys zeroed (host-side modelling). */
export function marketAfterInitialize(marketId: bigint, now: bigint, endTs: bigint, initialPriceBps: number): MarketState {
  const z = () => new Uint8Array(32);
  return {
    authority: z(),
    marketId,
    collateralMint: z(),
    yesMint: z(),
    noMint: z(),
    vault: z(),
    startTs: now,
    endTs,
    lZero: 0n,
    reserveYes: 0n,
    reserveNo: 0n,
    lastAccrualTs: now,
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
    totalYesDistributed: 0n,
    totalNoDistributed: 0n,
    totalLpShares: 0n,
    resolved: false,
    winningSide: 0,
    bump: 0,
    name: '',
    initialPriceBps,
    group: z(),
    unclaimedExcessYes: 0n,
    unclaimedExcessNo: 0n,
  };
}

export function decodeLpPosition(d: Uint8Array): LpPositionState {
  const O = LP_OFFSETS;
  if (d.length < O.accountLen || !eq(d.subarray(0, 8), LP_POSITION_DISCRIMINATOR)) throw new Error('not a pm-AMM LpPosition');
  const v = dv(d);
  return {
    owner: d.slice(O.owner, O.owner + 32),
    market: d.slice(O.market, O.market + 32),
    shares: u128(v, O.shares),
    collateralDeposited: v.getBigUint64(O.collateralDeposited, true),
    yesPerShareCheckpoint: u128(v, O.yesPerShareCheckpoint),
    noPerShareCheckpoint: u128(v, O.noPerShareCheckpoint),
    bump: d[O.bump],
    excessYes: v.getBigUint64(O.excessYes, true),
    excessNo: v.getBigUint64(O.excessNo, true),
  };
}

export function encodeLpPosition(lp: LpPositionState, base?: Uint8Array): Uint8Array {
  const O = LP_OFFSETS;
  const d = new Uint8Array(Math.max(base?.length ?? 0, O.accountLen));
  if (base) d.set(base);
  const v = dv(d);
  d.set(LP_POSITION_DISCRIMINATOR, 0);
  d.set(lp.owner, O.owner);
  d.set(lp.market, O.market);
  setU128(v, O.shares, lp.shares);
  v.setBigUint64(O.collateralDeposited, lp.collateralDeposited, true);
  setU128(v, O.yesPerShareCheckpoint, lp.yesPerShareCheckpoint);
  setU128(v, O.noPerShareCheckpoint, lp.noPerShareCheckpoint);
  d[O.bump] = lp.bump;
  v.setBigUint64(O.excessYes, lp.excessYes, true);
  v.setBigUint64(O.excessNo, lp.excessNo, true);
  return d;
}
