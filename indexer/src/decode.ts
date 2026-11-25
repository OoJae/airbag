/**
 * Transaction decoding on top of @airbag/sdk:
 * - `txView`: one getTransaction(json) result → resolved account keys (static + ALT),
 *   signers, top-level and inner instructions with their callers, logs, SPL token
 *   balance deltas.
 * - `instructionName`: our three programs' and the pm-AMM's instructions by Anchor
 *   discriminator (the Codama clients generated from idls/*.json).
 * - `pythPosts`: signed Pyth prints carried by receiver / push-oracle instructions
 *   (the SDK's wire decoders; spikes/oracles/NOTES.md §5c–5e).
 * - `flightOrders`: Flight `proxy_instruction` wrapping Phoenix `place_market_order`
 *   (accounts and data per spikes/phoenix/NOTES.md §3.1 and rise-public @ f67e8b45,
 *   the layout the SDK rebuilds byte for byte from mainnet tx 5ggEfTnj…).
 */
import {
  type AirbagIds,
  BPF_LOADER_UPGRADEABLE,
  EMBER_PROGRAM,
  FLIGHT_PROGRAM,
  PHOENIX_DISC,
  PHOENIX_PROGRAM,
  PYTH_PUSH_ORACLE_CORE,
  PYTH_PUSH_ORACLE_PRO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  PYTH_WORMHOLE_CORE,
  PYTH_WORMHOLE_PRO,
  bytesToHex,
  claims as claimsGen,
  decodePythInstruction,
  parsePriceFeedMessage,
  pmAmm as pmGen,
  rungs as rungsGen,
  vault as vaultGen,
} from '@airbag/sdk';
import { getBase58Encoder } from '@solana/kit';

import type { RpcTransaction } from './types.js';

const b58 = getBase58Encoder();
export const base58ToBytes = (s: string): Uint8Array => new Uint8Array(b58.encode(s));

export interface IxView {
  /** Position among top-level instructions. */
  outerIndex: number;
  /** Position among that instruction's inner instructions; -1 for the top-level instruction itself. */
  innerIndex: number;
  stackHeight: number;
  program: string;
  /** The program that invoked this one (null at top level). */
  caller: string | null;
  accounts: string[];
  data: Uint8Array;
}

export interface TokenDelta {
  account: string;
  mint: string;
  owner: string;
  pre: bigint;
  post: bigint;
  delta: bigint;
}

export interface TxView {
  signature: string;
  slot: number;
  txIndex: number | null;
  blockTime: number | null;
  failed: boolean;
  err: unknown;
  errorCode: number | null;
  keys: string[];
  signers: string[];
  feePayer: string;
  top: IxView[];
  /** Every instruction, top-level and inner, in execution order. */
  all: IxView[];
  logs: string[];
  logsTruncated: boolean;
  fee: number | null;
  cu: number | null;
  /** null when the node returned no token balances. */
  tokenDeltas: TokenDelta[] | null;
}

export function txView(tx: RpcTransaction, signature = tx.transaction.signatures[0]): TxView {
  const msg = tx.transaction.message;
  const meta = tx.meta;
  const keys = [...msg.accountKeys, ...(meta?.loadedAddresses?.writable ?? []), ...(meta?.loadedAddresses?.readonly ?? [])];
  const nSigners = msg.header?.numRequiredSignatures ?? tx.transaction.signatures.length;
  const top: IxView[] = msg.instructions.map((ix, i) => ({
    outerIndex: i,
    innerIndex: -1,
    stackHeight: 1,
    program: keys[ix.programIdIndex],
    caller: null,
    accounts: ix.accounts.map((a) => keys[a]),
    data: base58ToBytes(ix.data),
  }));
  const inner = new Map<number, IxView[]>();
  for (const g of meta?.innerInstructions ?? []) {
    const stack: string[] = [top[g.index]?.program];
    inner.set(
      g.index,
      g.instructions.map((ix, j) => {
        const h = ix.stackHeight ?? 2;
        stack.length = Math.max(h - 1, 1);
        const v: IxView = {
          outerIndex: g.index,
          innerIndex: j,
          stackHeight: h,
          program: keys[ix.programIdIndex],
          caller: stack[h - 2] ?? null,
          accounts: ix.accounts.map((a) => keys[a]),
          data: base58ToBytes(ix.data),
        };
        stack[h - 1] = v.program;
        return v;
      }),
    );
  }
  const all: IxView[] = [];
  for (const t of top) all.push(t, ...(inner.get(t.outerIndex) ?? []));
  const err = meta ? meta.err : 'no meta';
  let errorCode: number | null = null;
  const ie = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError;
  if (ie && typeof ie[1] === 'object' && ie[1] && 'Custom' in (ie[1] as object)) errorCode = Number((ie[1] as { Custom: number }).Custom);
  const logs = meta?.logMessages ?? [];
  let tokenDeltas: TokenDelta[] | null = null;
  if (meta && (meta.preTokenBalances || meta.postTokenBalances)) {
    const m = new Map<number, TokenDelta>();
    const add = (b: NonNullable<typeof meta.preTokenBalances>[number], which: 'pre' | 'post') => {
      const cur = m.get(b.accountIndex) ?? { account: keys[b.accountIndex], mint: b.mint, owner: b.owner ?? '', pre: 0n, post: 0n, delta: 0n };
      cur[which] = BigInt(b.uiTokenAmount.amount);
      if (b.owner) cur.owner = b.owner;
      m.set(b.accountIndex, cur);
    };
    for (const b of meta.preTokenBalances ?? []) add(b, 'pre');
    for (const b of meta.postTokenBalances ?? []) add(b, 'post');
    tokenDeltas = [...m.values()].map((d) => ({ ...d, delta: d.post - d.pre }));
  }
  return {
    signature,
    slot: Number(tx.slot),
    txIndex: tx.transactionIndex ?? null,
    blockTime: tx.blockTime === null || tx.blockTime === undefined ? null : Number(tx.blockTime),
    failed: !meta || meta.err !== null,
    err,
    errorCode,
    keys,
    signers: keys.slice(0, nSigners),
    feePayer: keys[0],
    top,
    all,
    logs,
    logsTruncated: logs.some((l) => l === 'Log truncated' || l.startsWith('Log truncated')),
    fee: meta?.fee === undefined ? null : Number(meta.fee),
    cu: meta?.computeUnitsConsumed === undefined ? null : Number(meta.computeUnitsConsumed),
    tokenDeltas,
  };
}

/** `"<program>.<Instruction>"` for our programs and the pm-AMM; null for anything else. */
export function instructionName(ids: AirbagIds, pmAmm: string, program: string, data: Uint8Array): string | null {
  const id = <T extends Record<number | string, string | number>>(prefix: string, en: T, f: (d: Uint8Array) => unknown) => {
    try {
      return `${prefix}.${en[f(data) as number]}`;
    } catch {
      return `${prefix}.unknown`;
    }
  };
  if (program === ids.claims) return id('claims', claimsGen.AirbagClaimsInstruction, claimsGen.identifyAirbagClaimsInstruction);
  if (program === ids.vault) return id('vault', vaultGen.AirbagVaultInstruction, vaultGen.identifyAirbagVaultInstruction);
  if (program === ids.rungs) return id('rungs', rungsGen.AirbagRungsInstruction, rungsGen.identifyAirbagRungsInstruction);
  if (program === pmAmm) return id('pmAmm', pmGen.PmAmmInstruction, pmGen.identifyPmAmmInstruction);
  if (program === BPF_LOADER_UPGRADEABLE) {
    const tag = loaderTag(data);
    return `loader.${tag === null ? 'unknown' : (LOADER_INSTRUCTIONS[tag] ?? 'unknown')}`;
  }
  if (program === FLIGHT_PROGRAM) return 'flight.proxy';
  if (program === PHOENIX_PROGRAM) return 'phoenix';
  if (program === EMBER_PROGRAM) return 'ember';
  if (program === PYTH_RECEIVER_PRO || program === PYTH_RECEIVER_CORE) {
    const d = safePyth(data);
    return d ? `pythReceiver.${d.kind}` : 'pythReceiver';
  }
  return null;
}

/**
 * BPF Upgradeable Loader instructions (bincode u32 LE tag; solana-loader-v3-interface
 * `UpgradeableLoaderInstruction` order). Upgrade = [programdata, program, buffer, spill,
 * rent, clock, authority] — what mainnet shows for the pm-AMM deploy at slot 457,158,853.
 */
export const LOADER_INSTRUCTIONS = [
  'InitializeBuffer',
  'Write',
  'DeployWithMaxDataLen',
  'Upgrade',
  'SetAuthority',
  'Close',
  'ExtendProgram',
  'SetAuthorityChecked',
  'Migrate',
  'ExtendProgramChecked',
] as const;

export function loaderTag(data: Uint8Array): number | null {
  if (data.length < 4) return null;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
}

function safePyth(data: Uint8Array) {
  try {
    return decodePythInstruction(data);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ Pyth posts

const RECEIVERS = new Set<string>([PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO]);
const PUSH = new Set<string>([PYTH_PUSH_ORACLE_CORE, PYTH_PUSH_ORACLE_PRO]);
const WORMHOLE = new Set<string>([PYTH_WORMHOLE_CORE, PYTH_WORMHOLE_PRO]);

export interface PythPost {
  seq: number;
  program: string;
  kind: 'post_update_atomic' | 'post_update' | 'update_price_feed';
  /** The new PriceUpdateV2 account (post_update_atomic: account 4 of rec2HHDD/rec5EKMG `PostUpdateAtomic`, SDK pyth/post.ts). */
  priceAccount: string | null;
  feedId: string;
  publishTime: bigint;
  prevPublishTime: bigint;
  price: bigint;
  conf: bigint;
  exponent: number;
  emaPrice: bigint;
  vaa: Uint8Array | null;
  message: Uint8Array;
  proof: Uint8Array[];
}

/**
 * Every signed price-feed message posted in a transaction, top-level or inner
 * (the SDK's `extractPrints` rules: a `post_update` / `update_price_feed` takes the
 * VAA from a `write_encoded_vaa` chunk 0 in the same transaction).
 */
export function pythPosts(v: TxView): PythPost[] {
  let vaa: Uint8Array | null = null;
  for (const ix of v.all) {
    if (!WORMHOLE.has(ix.program)) continue;
    const d = safePyth(ix.data);
    if (d?.kind === 'write_encoded_vaa' && d.index === 0) vaa = d.chunk;
  }
  const out: PythPost[] = [];
  for (const ix of v.all) {
    if (!RECEIVERS.has(ix.program) && !PUSH.has(ix.program)) continue;
    const d = safePyth(ix.data);
    if (!d || d.kind === 'write_encoded_vaa') continue;
    if (d.kind === 'update_price_feed' && !PUSH.has(ix.program)) continue;
    if (d.kind !== 'update_price_feed' && !RECEIVERS.has(ix.program)) continue;
    if (d.message[0] !== 0) continue; // not a price feed message
    let p;
    try {
      p = parsePriceFeedMessage(d.message);
    } catch {
      continue;
    }
    out.push({
      seq: out.length,
      program: ix.program,
      kind: d.kind,
      priceAccount: d.kind === 'post_update_atomic' ? (ix.accounts[4] ?? null) : null,
      feedId: p.feedId,
      publishTime: p.publishTime,
      prevPublishTime: p.prevPublishTime,
      price: p.price,
      conf: p.conf,
      exponent: p.exponent,
      emaPrice: p.emaPrice,
      vaa: d.kind === 'post_update_atomic' ? d.vaa : vaa,
      message: d.message,
      proof: d.proof,
    });
  }
  return out;
}

// ------------------------------------------------------------------ Flight

export interface FlightOrder {
  ixIndex: number;
  builderAuthority: string;
  builderTraderAccount: string;
  traderWallet: string;
  traderAccount: string | null;
  orderbook: string | null;
  innerKind: 'place_market_order' | 'other';
  feeBpsOverride: bigint | null;
  side?: 'bid' | 'ask';
  priceInTicks?: bigint | null;
  numBaseLots?: bigint;
  numQuoteLots?: bigint | null;
  minBaseLotsToFill?: bigint;
  minQuoteLotsToFill?: bigint;
  selfTradeBehavior?: 'abort' | 'cancelProvide' | 'decrementTake';
  matchLimit?: bigint | null;
  clientOrderId?: bigint;
  lastValidSlot?: bigint | null;
  reduceOnly?: boolean;
  cancelExisting?: boolean;
}

const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Decodes the ImmediateOrCancel order packet (variant 2) by the rise `order_packet.rs` layout, as `encodeImmediateOrCancel` writes it. */
export function decodeImmediateOrCancel(p: Uint8Array): Omit<FlightOrder, 'ixIndex' | 'builderAuthority' | 'builderTraderAccount' | 'traderWallet' | 'traderAccount' | 'orderbook' | 'innerKind' | 'feeBpsOverride'> | null {
  if (p[0] !== 2) return null;
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  let o = 1;
  const u64 = () => ((o += 8), dv.getBigUint64(o - 8, true));
  const opt = () => (p[o++] ? u64() : null);
  const side = p[o++] === 0 ? 'bid' : 'ask';
  const priceInTicks = opt();
  const numBaseLots = u64();
  const numQuoteLots = opt();
  const minBaseLotsToFill = u64();
  const minQuoteLotsToFill = u64();
  const stb = (['abort', 'cancelProvide', 'decrementTake'] as const)[p[o++]];
  const matchLimit = opt();
  const clientOrderId = dv.getBigUint64(o, true) | (dv.getBigUint64(o + 8, true) << 64n);
  o += 16;
  const lastValidSlot = opt();
  const reduceOnly = p[o++] === 128;
  const cancelExisting = p[o++] === 1;
  if (o !== p.length) return null;
  return { side, priceInTicks, numBaseLots, numQuoteLots, minBaseLotsToFill, minQuoteLotsToFill, selfTradeBehavior: stb, matchLimit, clientOrderId, lastValidSlot, reduceOnly, cancelExisting };
}

/**
 * Flight `proxy_instruction` / `proxy_instruction_with_fee_override` at top level:
 * accounts = [global_state, phoenix, builder_authority, builder_trader_account (w),
 * builder_state, trader_wallet, ...inner Phoenix accounts]; data = disc [+ Option<u64>
 * fee] + inner Phoenix instruction data. Inner `place_market_order` accounts:
 * [phoenix, log_authority, global_config, trader (s), trader_account, perp_asset_map,
 * gti.., atb.., orderbook, spline_collection].
 */
export function flightOrders(v: TxView): FlightOrder[] {
  const out: FlightOrder[] = [];
  for (const ix of v.top) {
    if (ix.program !== FLIGHT_PROGRAM || ix.data.length < 8 || ix.accounts.length < 6) continue;
    const head = ix.data.subarray(0, 8);
    let rest: Uint8Array;
    let fee: bigint | null = null;
    if (eqBytes(head, PHOENIX_DISC.proxyInstruction)) rest = ix.data.subarray(8);
    else if (eqBytes(head, PHOENIX_DISC.proxyInstructionWithFeeOverride)) {
      let o = 8;
      if (ix.data[o++] === 1) {
        fee = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getBigUint64(o, true);
        o += 8;
      }
      rest = ix.data.subarray(o);
    } else continue;
    const [, , builderAuthority, builderTraderAccount, , traderWallet, ...innerAccounts] = ix.accounts;
    const base: FlightOrder = {
      ixIndex: ix.outerIndex,
      builderAuthority,
      builderTraderAccount,
      traderWallet,
      traderAccount: null,
      orderbook: null,
      innerKind: 'other',
      feeBpsOverride: fee,
    };
    if (rest.length >= 8 && eqBytes(rest.subarray(0, 8), PHOENIX_DISC.placeMarketOrder)) {
      const pkt = decodeImmediateOrCancel(rest.subarray(8));
      if (pkt) {
        Object.assign(base, pkt, {
          innerKind: 'place_market_order',
          traderAccount: innerAccounts[4] ?? null,
          orderbook: innerAccounts[innerAccounts.length - 2] ?? null,
        });
      }
    }
    out.push(base);
  }
  return out;
}

/** The return data Phoenix logged for a program (`Program return: <id> <base64>`), last one wins. */
export function returnDataFromLogs(logs: string[], program: string): string | null {
  let out: string | null = null;
  for (const l of logs) {
    const m = /^Program return: (\S+) (\S+)$/.exec(l);
    if (m && m[1] === program) out = m[2];
  }
  return out;
}

export const hex = (b: Uint8Array | null) => (b ? bytesToHex(b) : null);
