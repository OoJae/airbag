/**
 * Phoenix, Flight, Ember and Hawkeye instructions the SDK builds itself (no
 * write CPI into Phoenix from our programs: Open + Airbag is a sibling Flight
 * instruction, docs/ARCHITECTURE.md §2).
 *
 * Sources (spikes/phoenix/NOTES.md, rise-public @ f67e8b45 = crates.io
 * phoenix-rise-ix 0.10.2):
 * - Flight `proxy_instruction` (§3.1; `flight/proxy_instruction.rs`): data = disc + inner data;
 *   accounts = [global_state, phoenix, builder_authority, builder_trader_account (w),
 *   builder_state, trader_wallet, ...inner accounts].
 * - Phoenix `place_market_order` (`market_order.rs`, `order_packet.rs`): data = disc + Borsh
 *   `OrderPacketKind::ImmediateOrCancel`; accounts = [phoenix, log_authority, global_config (w),
 *   trader (s), trader_account (w), perp_asset_map (w), gti.. (w), atb.. (w), orderbook (w),
 *   spline_collection (w)].
 * - `create_permission` / `set_permission` (§5.3; harness tests/fixture_flows.rs, from rise
 *   `ts/src/core/permissionInstructions.ts`): the user grants `DEPOSIT_PERMISSION` (1 << 12).
 * - Ember `deposit` + Phoenix `deposit_funds` (§4.4; `ember_deposit.rs`, `deposit_funds.rs`).
 * - Hawkeye views (§2.1–2.2): all accounts read-only, return data with magic + version 1.
 */
import { AccountRole, type AccountMeta, type Address, type Instruction, type TransactionSigner, getAddressEncoder } from '@solana/kit';

import { EMBER_PROGRAM, FLIGHT_PROGRAM, HAWKEYE_PROGRAM, PHOENIX_PROGRAM, PHOENIX_USDC_MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM, USDC_MINT } from '../constants.js';
import { pda } from '../pda.js';
import { hexToBytes } from '../wasm/codec.js';

/** Mainnet keys (api `/v1/view/exchange/keys`, NOTES §2.1). GTI/ATB can grow: read them from the API. */
export const PHOENIX_LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS' as Address;
export const PHOENIX_GLOBAL_CONFIG = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ' as Address;
export const PHOENIX_PERP_ASSET_MAP = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC' as Address;
export const PHOENIX_DEFAULT_GTI = ['HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK' as Address];
export const PHOENIX_DEFAULT_ATB = ['2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok' as Address];
/** Flight global state on mainnet (NOTES §3.1); equals `flightGlobalStatePda()`. */
export const FLIGHT_GLOBAL_STATE = '8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5' as Address;

/** Permission bits (rise `ts/src/core/permissionInstructions.ts`, NOTES §4.3). */
export const PERMISSION = {
  TRADER_ONBOARDING: 1n << 4n,
  TRADER_MANAGEMENT: 1n << 7n,
  ALLOW_ESCROW_REQUEST: 1n << 8n,
  DEPOSIT: 1n << 12n,
  POSITION_AUTHORITY: 1n << 13n,
} as const;

/** sha256("global:<name>")[..8], as listed in NOTES §2.1, §3.1, §4.4, §5.3 (re-hashed in test/phoenix.test.ts). */
export const PHOENIX_DISC = {
  placeMarketOrder: hexToBytes('5a76c0fcc0632791'),
  proxyInstruction: hexToBytes('189a38686a082307'),
  proxyInstructionWithFeeOverride: hexToBytes('e1ed657f8611a744'),
  depositFunds: hexToBytes('ca2734d33514fa58'),
  emberDeposit: hexToBytes('f223c68952e1f2b6'),
  createPermission: hexToBytes('beb61aa49cdd0800'),
  setPermission: hexToBytes('467e29c2f5bd8008'),
  viewMargin: hexToBytes('b20a7cadecd27506'),
  viewMarginForAsset: hexToBytes('2012affea1ed4d9b'),
  viewLiquidationPrice: hexToBytes('f9c9bc602c684414'),
  viewFunding: hexToBytes('c2138e49fa58a7bf'),
} as const;

const addr = getAddressEncoder();
const a = (x: Address) => addr.encode(x) as Uint8Array;
const W = (address: Address): AccountMeta => ({ address, role: AccountRole.WRITABLE });
const R = (address: Address): AccountMeta => ({ address, role: AccountRole.READONLY });

function signerMeta(s: TransactionSigner | Address, writable = false): AccountMeta {
  if (typeof s === 'string') return { address: s, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER };
  return { address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s } as AccountMeta;
}

// ------------------------------------------------------------------ PDAs

/** Trader account PDA `["trader", authority, [pda_index, subaccount_index]]` (NOTES §4.1). */
export function traderPda(authority: Address, subaccountIndex = 0, pdaIndex = 0): Promise<Address> {
  return pda(PHOENIX_PROGRAM, ['trader', a(authority), Uint8Array.of(pdaIndex, subaccountIndex)]);
}
/** Permission PDA `["permission", authority, delegate]` (NOTES §4.1). */
export function permissionPda(authority: Address, delegate: Address): Promise<Address> {
  return pda(PHOENIX_PROGRAM, ['permission', a(authority), a(delegate)]);
}
export function flightGlobalStatePda(): Promise<Address> {
  return pda(FLIGHT_PROGRAM, [a(PHOENIX_PROGRAM), 'global_state']);
}
export function flightBuilderStatePda(builderAuthority: Address): Promise<Address> {
  return pda(FLIGHT_PROGRAM, [a(PHOENIX_PROGRAM), a(builderAuthority), 'builder_state']);
}
export function emberStatePda(): Promise<Address> {
  return pda(EMBER_PROGRAM, [a(PHOENIX_PROGRAM), 'state']);
}
export function emberVaultPda(): Promise<Address> {
  return pda(EMBER_PROGRAM, [a(PHOENIX_PROGRAM), 'vault']);
}
/** Phoenix global vault of a collateral mint `["vault", mint]` (PhUSD: csZXgw2G…, NOTES §4.4). */
export function phoenixGlobalVaultPda(mint: Address = PHOENIX_USDC_MINT): Promise<Address> {
  return pda(PHOENIX_PROGRAM, ['vault', a(mint)]);
}

export interface PhoenixExchangeKeys {
  globalConfig: Address;
  perpAssetMap: Address;
  globalTraderIndex: Address[];
  activeTraderBuffer: Address[];
}

export const MAINNET_EXCHANGE_KEYS: PhoenixExchangeKeys = {
  globalConfig: PHOENIX_GLOBAL_CONFIG,
  perpAssetMap: PHOENIX_PERP_ASSET_MAP,
  globalTraderIndex: PHOENIX_DEFAULT_GTI,
  activeTraderBuffer: PHOENIX_DEFAULT_ATB,
};

// ------------------------------------------------------------------ orders

export type Side = 'bid' | 'ask';
export type SelfTradeBehavior = 'abort' | 'cancelProvide' | 'decrementTake';

export interface MarketOrder {
  trader: TransactionSigner | Address;
  traderAccount: Address;
  orderbook: Address;
  splineCollection: Address;
  side: Side;
  numBaseLots: bigint;
  priceInTicks?: bigint;
  numQuoteLots?: bigint;
  minBaseLotsToFill?: bigint;
  minQuoteLotsToFill?: bigint;
  selfTradeBehavior?: SelfTradeBehavior;
  matchLimit?: bigint;
  clientOrderId?: bigint;
  lastValidSlot?: bigint;
  reduceOnly?: boolean;
  cancelExisting?: boolean;
}

class Borsh {
  private parts: number[] = [];
  u8(v: number) {
    this.parts.push(v & 0xff);
    return this;
  }
  u64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    this.parts.push(...b);
    return this;
  }
  optU64(v?: bigint) {
    return v === undefined ? this.u8(0) : this.u8(1).u64(v);
  }
  u128(v: bigint) {
    return this.u64(v & 0xffff_ffff_ffff_ffffn).u64(v >> 64n);
  }
  i64Opt(v?: bigint) {
    if (v === undefined) return this.u8(0);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    this.parts.push(1, ...b);
    return this;
  }
  bytes(b: Uint8Array) {
    this.parts.push(...b);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

/** Borsh `OrderPacketKind::ImmediateOrCancel` (variant 2), rise `order_packet.rs`. */
export function encodeImmediateOrCancel(o: MarketOrder): Uint8Array {
  const stb = { abort: 0, cancelProvide: 1, decrementTake: 2 }[o.selfTradeBehavior ?? 'abort'];
  return new Borsh()
    .u8(2)
    .u8(o.side === 'bid' ? 0 : 1)
    .optU64(o.priceInTicks)
    .u64(o.numBaseLots)
    .optU64(o.numQuoteLots)
    .u64(o.minBaseLotsToFill ?? 0n)
    .u64(o.minQuoteLotsToFill ?? 0n)
    .u8(stb)
    .optU64(o.matchLimit)
    .u128(o.clientOrderId ?? 0n)
    .optU64(o.lastValidSlot)
    .u8(o.reduceOnly ? 128 : 0)
    .u8(o.cancelExisting ? 1 : 0)
    .done();
}

/** Phoenix `place_market_order` (the inner instruction Flight proxies). */
export function placeMarketOrderIx(o: MarketOrder, ex: PhoenixExchangeKeys = MAINNET_EXCHANGE_KEYS): Instruction {
  const data = new Uint8Array([...PHOENIX_DISC.placeMarketOrder, ...encodeImmediateOrCancel(o)]);
  return {
    programAddress: PHOENIX_PROGRAM,
    accounts: [
      R(PHOENIX_PROGRAM),
      R(PHOENIX_LOG_AUTHORITY),
      W(ex.globalConfig),
      signerMeta(o.trader),
      W(o.traderAccount),
      W(ex.perpAssetMap),
      ...ex.globalTraderIndex.map(W),
      ...ex.activeTraderBuffer.map(W),
      W(o.orderbook),
      W(o.splineCollection),
    ],
    data,
  };
}

export interface FlightBuilder {
  /** Airbag's registered builder authority and its Phoenix trader account (fees accrue there). */
  authority: Address;
  traderAccount: Address;
  /** Optional per-order fee (≤ the 10 bps mainnet cap, NOTES §3.2). */
  feeBpsOverride?: bigint;
}

/**
 * Flight `proxy_instruction` wrapping a Phoenix instruction signed by the trader
 * wallet (owner-signed orders; the position-authority tail is not built here).
 */
export async function flightProxyIx(inner: Instruction, builder: FlightBuilder, traderWallet: Address): Promise<Instruction> {
  if (inner.programAddress !== PHOENIX_PROGRAM) throw new Error('Flight proxies Phoenix instructions only');
  const head =
    builder.feeBpsOverride === undefined
      ? PHOENIX_DISC.proxyInstruction
      : new Borsh().bytes(PHOENIX_DISC.proxyInstructionWithFeeOverride).u8(1).u64(builder.feeBpsOverride).done();
  return {
    programAddress: FLIGHT_PROGRAM,
    accounts: [
      R(await flightGlobalStatePda()),
      R(PHOENIX_PROGRAM),
      R(builder.authority),
      W(builder.traderAccount),
      R(await flightBuilderStatePda(builder.authority)),
      R(traderWallet),
      ...(inner.accounts ?? []),
    ],
    data: new Uint8Array([...head, ...(inner.data ?? [])]),
  };
}

// ------------------------------------------------------------------ Catch (deposit permission)

/** `create_permission` (payer pays rent for PDA["permission", authority, delegate]). */
export async function createPermissionIx(payer: TransactionSigner, authority: Address, delegate: Address): Promise<Instruction> {
  return {
    programAddress: PHOENIX_PROGRAM,
    accounts: [
      R(PHOENIX_PROGRAM),
      R(PHOENIX_LOG_AUTHORITY),
      signerMeta(payer, true),
      W(await permissionPda(authority, delegate)),
      R(authority),
      R(delegate),
      R(SYSTEM_PROGRAM),
    ],
    data: PHOENIX_DISC.createPermission,
  };
}

/** `set_permission(bits, expires_at?, allowed_signer_actions?)`, signed by the user (the authority). */
export async function setPermissionIx(
  authority: TransactionSigner,
  delegate: Address,
  bits: bigint,
  opts: { expiresAt?: bigint; allowedSignerActions?: bigint } = {},
): Promise<Instruction> {
  const data = new Borsh().bytes(PHOENIX_DISC.setPermission).u64(bits).i64Opt(opts.expiresAt).i64Opt(opts.allowedSignerActions).done();
  return {
    programAddress: PHOENIX_PROGRAM,
    accounts: [R(PHOENIX_PROGRAM), R(PHOENIX_LOG_AUTHORITY), W(await permissionPda(authority.address, delegate)), signerMeta(authority), R(delegate)],
    data,
  };
}

/**
 * The one-time native-Catch grant: the user lets `delegate` (Airbag's catcher PDA)
 * deposit into their own Phoenix accounts and nothing else (NOTES §5.3, §9.5a).
 * Time-box it with `expiresAt` (latest claim expiry) and cap it with `allowedSignerActions`.
 */
export async function grantDepositPermissionIxs(
  user: TransactionSigner,
  delegate: Address,
  opts: { payer?: TransactionSigner; expiresAt?: bigint; allowedSignerActions?: bigint } = {},
): Promise<Instruction[]> {
  return [await createPermissionIx(opts.payer ?? user, user.address, delegate), await setPermissionIx(user, delegate, PERMISSION.DEPOSIT, opts)];
}

/** Revocation: bits = 0 (NOTES §8.2: the delegate is locked out afterwards). */
export function revokeDepositPermissionIx(user: TransactionSigner, delegate: Address): Promise<Instruction> {
  return setPermissionIx(user, delegate, 0n);
}

/**
 * Ember `deposit`: wrap wallet USDC 1:1 into Phoenix USDC (PhUSD). Ember wraps mainnet
 * USDC only (Phoenix is mainnet-only), so `usdcMint` must be `USDC_MINT`; it is a
 * parameter so callers pass their deployment's mint and fail loudly elsewhere.
 */
export async function emberDepositIx(owner: TransactionSigner, ownerUsdc: Address, ownerPhoenixUsdc: Address, amount: bigint, usdcMint: Address = USDC_MINT): Promise<Instruction> {
  if (usdcMint !== USDC_MINT) throw new Error(`Ember wraps mainnet USDC only; ${usdcMint} is not ${USDC_MINT}`);
  return {
    programAddress: EMBER_PROGRAM,
    accounts: [
      signerMeta(owner),
      R(await emberStatePda()),
      R(usdcMint),
      W(PHOENIX_USDC_MINT),
      W(ownerUsdc),
      W(ownerPhoenixUsdc),
      W(await emberVaultPda()),
      R(TOKEN_PROGRAM),
    ],
    data: new Borsh().bytes(PHOENIX_DISC.emberDeposit).u64(amount).done(),
  };
}

/**
 * Phoenix `deposit_funds` of `amount` PhUSD from `signer`'s token account into
 * `traderAccount`. Catch v1: the user signs for their own account. With a
 * `permission` account a delegate deposits into someone else's account.
 */
export async function depositFundsIx(
  signer: TransactionSigner,
  signerPhoenixUsdc: Address,
  traderAccount: Address,
  amount: bigint,
  opts: { permission?: Address; exchange?: PhoenixExchangeKeys } = {},
): Promise<Instruction> {
  const ex = opts.exchange ?? MAINNET_EXCHANGE_KEYS;
  return {
    programAddress: PHOENIX_PROGRAM,
    accounts: [
      R(PHOENIX_PROGRAM),
      R(PHOENIX_LOG_AUTHORITY),
      W(ex.globalConfig),
      signerMeta(signer),
      W(signerPhoenixUsdc),
      W(traderAccount),
      W(await phoenixGlobalVaultPda()),
      R(TOKEN_PROGRAM),
      ...ex.globalTraderIndex.map(W),
      ...ex.activeTraderBuffer.map(W),
      ...(opts.permission ? [W(opts.permission)] : []),
    ],
    data: new Borsh().bytes(PHOENIX_DISC.depositFunds).u64(amount).done(),
  };
}

// ------------------------------------------------------------------ Hawkeye views

export type HawkeyeView = 'viewMargin' | 'viewMarginForAsset' | 'viewLiquidationPrice' | 'viewFunding';

/** A Hawkeye view instruction (read-only, no signer): `[phoenix, global_config, gti.., atb.., perp_asset_map, trader]`. */
export function hawkeyeViewIx(view: HawkeyeView, traderAccount: Address, assetId?: number, ex: PhoenixExchangeKeys = MAINNET_EXCHANGE_KEYS): Instruction {
  const disc = PHOENIX_DISC[view];
  const tail = new Uint8Array(8); // asset_id u32 LE + 4 bytes of padding
  new DataView(tail.buffer).setUint32(0, assetId ?? 0, true);
  const data = view === 'viewMargin' ? disc : new Uint8Array([...disc, ...tail]);
  return {
    programAddress: HAWKEYE_PROGRAM,
    accounts: [R(PHOENIX_PROGRAM), R(ex.globalConfig), ...ex.globalTraderIndex.map(R), ...ex.activeTraderBuffer.map(R), R(ex.perpAssetMap), R(traderAccount)],
    data,
  };
}
