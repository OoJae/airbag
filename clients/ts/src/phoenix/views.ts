/**
 * Phoenix trader accounts and Hawkeye view results.
 *
 * - Trader header (224 B; NOTES §4.1, rise `rust/accounts/src/trader/mod.rs`): discriminant
 *   `296149696ed67009`, authority @56, quote_lot_collateral @88, capability flags @96,
 *   max_positions @112, position_authority @120, pda_index @154, subaccount_index @155.
 * - Hawkeye return data (NOTES §2.2; rise `rust/ix/src/hawkeye.rs`): little-endian POD,
 *   magic = sha256("return:phoenix_hawkeye_<kind>")[..8] as u64, version 1, exact length.
 *   The same offsets as `crates/airbag_guard/src/phoenix.rs`, which `buy_claim` uses.
 */
import {
  type Address,
  type Rpc,
  type SimulateTransactionApi,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
} from '@solana/kit';

import { HAWKEYE_PROGRAM, PHOENIX_PROGRAM } from '../constants.js';
import { hexToBytes } from '../wasm/codec.js';
import { type HawkeyeView, type PhoenixExchangeKeys, MAINNET_EXCHANGE_KEYS, hawkeyeViewIx } from './instructions.js';

export const TRADER_DISCRIMINATOR = hexToBytes('296149696ed67009');
export const HAWKEYE_MAGIC = {
  margin: hexToBytes('3f25ff3d9d5b5f95'),
  liquidationPrice: hexToBytes('4168ef60b1343dd2'),
} as const;

const addrDec = getAddressDecoder();

export interface TraderHeader {
  authority: Address;
  quoteLotCollateral: bigint;
  capabilityFlags: number;
  maxPositions: number;
  preferenceBits: number;
  positionAuthority: Address;
  pdaIndex: number;
  subaccountIndex: number;
}

/** Decodes a Phoenix trader account header; `owner` must be the Phoenix program. */
export function decodeTraderHeader(data: Uint8Array, owner?: Address): TraderHeader {
  if (owner !== undefined && owner !== PHOENIX_PROGRAM) throw new Error('trader account not owned by Phoenix');
  if (data.length < 224 || !TRADER_DISCRIMINATOR.every((b, i) => data[i] === b)) throw new Error('not a Phoenix trader account');
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    authority: addrDec.decode(data.subarray(56, 88)),
    quoteLotCollateral: v.getBigInt64(88, true),
    capabilityFlags: v.getUint32(96, true),
    maxPositions: v.getUint32(112, true),
    preferenceBits: v.getUint32(116, true),
    positionAuthority: addrDec.decode(data.subarray(120, 152)),
    pdaIndex: data[154],
    subaccountIndex: data[155],
  };
}

export interface ViewMarginReturn {
  version: number;
  positionCount: number;
  /** 0 healthy, 1 unhealthy, 2 underwater, 3 zero_collateral_no_positions. */
  riskState: number;
  /** 0 safe … 3 liquidatable, 4 backstop_liquidatable, 5 high_risk. */
  riskTier: number;
  isLiquidatable: boolean;
  collateral: bigint;
  effectiveCollateral: bigint;
  freeCollateral: bigint;
  withdrawableCollateral: bigint;
  initialMargin: bigint;
  maintenanceMargin: bigint;
  cancelMargin: bigint;
  backstopMargin: bigint;
  highRiskMargin: bigint;
  unrealizedPnl: bigint;
  discountedUnrealizedPnl: bigint;
  unsettledFunding: bigint;
}

export interface ViewLiquidationPriceReturn {
  assetId: number;
  version: number;
  /** 0 no_position, 1 found, 2 already_liquidatable, 3 no_price_in_bounds. */
  status: number;
  /** 0 flat, 1 long, 2 short. */
  side: number;
  liquidationPriceTicks: bigint;
  markPriceTicks: bigint;
  entryPriceQuoteLotsPerBaseLot: bigint;
  effectiveCollateral: bigint;
  maintenanceMargin: bigint;
}

function check(d: Uint8Array, len: number, magic: Uint8Array): DataView {
  if (d.length !== len) throw new Error(`Hawkeye return data is ${d.length} B, expected ${len}`);
  if (!magic.every((b, i) => d[i] === b)) throw new Error('Hawkeye return magic mismatch');
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return v;
}

export function decodeViewMargin(d: Uint8Array): ViewMarginReturn {
  const v = check(d, 112, HAWKEYE_MAGIC.margin);
  const version = v.getUint16(8, true);
  if (version !== 1) throw new Error(`Hawkeye version ${version}`);
  return {
    version,
    positionCount: v.getUint16(10, true),
    riskState: d[12],
    riskTier: d[13],
    isLiquidatable: d[14] !== 0,
    collateral: v.getBigInt64(16, true),
    effectiveCollateral: v.getBigInt64(24, true),
    freeCollateral: v.getBigInt64(32, true),
    withdrawableCollateral: v.getBigUint64(40, true),
    initialMargin: v.getBigUint64(48, true),
    maintenanceMargin: v.getBigUint64(56, true),
    cancelMargin: v.getBigUint64(64, true),
    backstopMargin: v.getBigUint64(72, true),
    highRiskMargin: v.getBigUint64(80, true),
    unrealizedPnl: v.getBigInt64(88, true),
    discountedUnrealizedPnl: v.getBigInt64(96, true),
    unsettledFunding: v.getBigInt64(104, true),
  };
}

export function decodeViewLiquidationPrice(d: Uint8Array): ViewLiquidationPriceReturn {
  const v = check(d, 56, HAWKEYE_MAGIC.liquidationPrice);
  const version = v.getUint16(12, true);
  if (version !== 1) throw new Error(`Hawkeye version ${version}`);
  return {
    assetId: v.getUint32(8, true),
    version,
    status: d[14],
    side: d[15],
    liquidationPriceTicks: v.getBigUint64(16, true),
    markPriceTicks: v.getBigUint64(24, true),
    entryPriceQuoteLotsPerBaseLot: v.getBigUint64(32, true),
    effectiveCollateral: v.getBigInt64(40, true),
    maintenanceMargin: v.getBigUint64(48, true),
  };
}

/** Phoenix ticks → USD in 1e-8 units (`ticks × tick_e8`; SOL $0.01, BTC $1, ETH $0.10 per tick, NOTES §2.2). */
export function ticksToE8(ticks: bigint, tickE8: bigint): bigint {
  return ticks * tickE8;
}

/**
 * Runs a Hawkeye view with `simulateTransaction` (read-only, no signature; the
 * fee payer only needs to exist). This is the authoritative off-chain read the
 * Radar cross-checks the perp-api with (NOTES §4.2, §9.1).
 */
export async function simulateHawkeyeView(
  rpc: Rpc<SimulateTransactionApi>,
  view: HawkeyeView,
  traderAccount: Address,
  opts: { assetId?: number; feePayer: Address; exchange?: PhoenixExchangeKeys },
): Promise<{ data: Uint8Array; unitsConsumed?: bigint }> {
  const ix = hawkeyeViewIx(view, traderAccount, opts.assetId, opts.exchange ?? MAINNET_EXCHANGE_KEYS);
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(opts.feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111' as Blockhash, lastValidBlockHeight: 0n }, m),
    (m) => appendTransactionMessageInstructions([ix], m),
  );
  const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
  const res = await rpc.simulateTransaction(wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true }).send();
  const v = res.value;
  if (v.err) throw new Error(`Hawkeye simulation failed: ${JSON.stringify(v.err, (_, x) => (typeof x === 'bigint' ? x.toString() : x))}`);
  const rd = v.returnData;
  if (!rd || rd.programId !== HAWKEYE_PROGRAM) throw new Error('no Hawkeye return data');
  const data = Uint8Array.from(atob(rd.data[0]), (c) => c.charCodeAt(0));
  return { data, unitsConsumed: v.unitsConsumed ?? undefined };
}
