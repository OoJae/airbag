/**
 * Chain state the keepers act on, read fresh every tick (restart safety: the chain
 * is the source of truth). Program accounts are found with `getProgramAccounts`
 * filtered by the Anchor discriminator (and, for claims, `status == Open`); the
 * field offsets for those filters are derived from the generated Codama codecs,
 * never hand-counted (`fieldOffset`).
 */
import type { Address } from '@solana/kit';
import {
  type AirbagContext,
  type AirbagIds,
  type MarketState,
  type RungKeys,
  airbagContext,
  claims as claimsGen,
  decodeMarketState,
  rungKeys,
  rungs as rungsGen,
  vault as vaultGen,
} from '@airbag/sdk';
import { getMintDecoder, getTokenDecoder } from '@solana-program/token';

import type { AccountInfo, Chain } from './chain.js';

type ReadonlyUint8ArrayLike = { readonly length: number; readonly [i: number]: number };

/**
 * Byte offset of `field` in an account image: decode an all-zero image (with the
 * discriminator), re-encode it with `field` set to `probe`, and find the first
 * differing byte (`probe`'s first encoded byte must be non-zero: 1 for integers,
 * an address whose first byte is non-zero for keys).
 */
export function fieldOffset<T extends object>(enc: { encode(v: T): ReadonlyUint8ArrayLike }, dec: { decode(b: Uint8Array): T }, size: number, disc: ReadonlyUint8ArrayLike, field: keyof T, probe: unknown): number {
  const zero = new Uint8Array(size);
  for (let i = 0; i < disc.length; i++) zero[i] = disc[i];
  const base = dec.decode(zero);
  const a = enc.encode(base);
  const b = enc.encode({ ...base, [field]: probe } as T);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  throw new Error(`fieldOffset: ${String(field)} did not change the encoding`);
}

const u8 = (x: ReadonlyUint8ArrayLike) => Uint8Array.from({ length: x.length }, (_, i) => x[i]);

/** Discriminators and filter offsets (from the generated codecs). */
export const LAYOUT = (() => {
  const claimEnc = claimsGen.getClaimEncoder() as unknown as { encode(v: claimsGen.ClaimArgs): ReadonlyUint8ArrayLike };
  const claimDec = claimsGen.getClaimDecoder() as unknown as { decode(b: Uint8Array): claimsGen.ClaimArgs };
  const rungEnc = rungsGen.getRungEncoder() as unknown as { encode(v: rungsGen.RungArgs): ReadonlyUint8ArrayLike };
  const rungDec = rungsGen.getRungDecoder() as unknown as { decode(b: Uint8Array): rungsGen.RungArgs };
  return {
    claim: {
      disc: u8(claimsGen.CLAIM_DISCRIMINATOR),
      size: claimsGen.getClaimSize(),
      status: fieldOffset(claimEnc, claimDec, claimsGen.getClaimSize(), claimsGen.CLAIM_DISCRIMINATOR, 'status', 1),
      rung: fieldOffset(claimEnc, claimDec, claimsGen.getClaimSize(), claimsGen.CLAIM_DISCRIMINATOR, 'rung', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    },
    rung: {
      disc: u8(rungsGen.RUNG_DISCRIMINATOR),
      size: rungsGen.getRungSize(),
      status: fieldOffset(rungEnc, rungDec, rungsGen.getRungSize(), rungsGen.RUNG_DISCRIMINATOR, 'status', 1),
    },
    fixing: { disc: u8(rungsGen.FIXING_DISCRIMINATOR) },
    escrow: { disc: u8(claimsGen.RUNG_ESCROW_DISCRIMINATOR) },
    inventory: { disc: u8(vaultGen.RUNG_INVENTORY_DISCRIMINATOR) },
  };
})();

/** Rung status (programs/airbag_rungs/src/state.rs). */
export const RUNG_LIVE = 1;
export const RUNG_SETTLED = 2;
/** Inventory status (programs/airbag_vault/src/state.rs). */
export const INV_SEEDED = 1;
export const INV_LOCKED = 2;
/** ClaimStatus (crates/airbag_guard/src/claim.rs). */
export const CLAIM_OPEN = 0;
export const CLAIM_PAID = 1;
export const CLAIM_EXPIRED = 2;
export const CLAIM_SOLD = 3;
/** CheckpointStatus (crates/airbag_guard/src/fixing.rs). */
export const CK_EMPTY = 0;
export const CK_RECORDED = 1;
export const CK_VOIDED = 2;
export const CK_CHAINLINK = 3;

export interface RungInfo {
  address: Address;
  rung: rungsGen.Rung;
  rk: RungKeys;
  inventory?: vaultGen.RungInventory;
  escrow?: claimsGen.RungEscrow;
  marketData?: Uint8Array;
  market?: MarketState;
  guards?: { yesSupply: bigint; noSupply: bigint; vaultAmount: bigint };
}

export interface ClaimInfo {
  address: Address;
  claim: claimsGen.Claim;
}

export interface Snapshot {
  now: bigint;
  ctx: AirbagContext;
  config: rungsGen.Config;
  tables: rungsGen.Tables;
  vault: vaultGen.Vault;
  vol: Record<number, rungsGen.VolState | undefined>;
  rungs: Map<Address, RungInfo>;
  fixings: Map<Address, rungsGen.Fixing>;
  openClaims: ClaimInfo[];
  reserveBalance?: bigint;
}

const keyCache = new Map<string, RungKeys>();

/** Every address of a rung from its account (cached: PDA derivation is async SHA-256). */
export async function keysOfRung(ids: AirbagIds, r: rungsGen.Rung, usdcMint: Address): Promise<RungKeys> {
  const k = `${ids.rungs}:${r.asset}:${r.direction}:${r.barrierE8}:${r.endTs}:${r.marketId}:${usdcMint}`;
  let v = keyCache.get(k);
  if (!v) {
    v = await rungKeys(ids, { asset: r.asset, direction: r.direction, barrierE8: r.barrierE8, endTs: r.endTs, marketId: r.marketId }, usdcMint);
    keyCache.set(k, v);
  }
  return v;
}

function must(a: AccountInfo, what: string): Uint8Array {
  if (!a.exists) throw new Error(`${what} (${a.address}) does not exist: is the deployment initialised and are the program ids right?`);
  return a.data;
}

let ctxCache: AirbagContext | undefined;

/** The deployment context at the config's active tables version. */
export async function contextFor(chain: Chain, ids: AirbagIds, usdcMint: Address, tablesVersion?: number): Promise<{ ctx: AirbagContext; config: rungsGen.Config }> {
  const probe = ctxCache && ctxCache.ids.rungs === ids.rungs && ctxCache.keys.usdcMint === usdcMint ? ctxCache : await airbagContext({ ids, usdcMint });
  const [cfgAcc] = await chain.getAccounts([probe.keys.config]);
  const config = rungsGen.getConfigDecoder().decode(must(cfgAcc, 'rungs Config'));
  const version = tablesVersion ?? config.activeTablesVersion;
  const ctx = probe.tablesVersion === version ? probe : await airbagContext({ ids, usdcMint, tablesVersion: version });
  ctxCache = ctx;
  return { ctx, config };
}

export interface SnapshotOptions {
  ids: AirbagIds;
  usdcMint: Address;
  tablesVersion?: number;
  /** Also read markets, mints and pm vaults of live rungs (the factory needs them; the prover does not). */
  markets?: boolean;
  /** Read open claims (the prover). */
  claims?: boolean;
  assets?: number[];
}

/** Reads everything the keepers act on in a handful of RPC calls. */
export async function loadSnapshot(chain: Chain, o: SnapshotOptions): Promise<Snapshot> {
  const { ctx, config } = await contextFor(chain, o.ids, o.usdcMint, o.tablesVersion);
  const assets = o.assets ?? [0, 1, 2];
  const [now, base, rungAccs, fixAccs, escAccs, invAccs, claimAccs] = await Promise.all([
    chain.now(),
    chain.getAccounts([ctx.tables, ctx.keys.vault, ctx.keys.reserve, ...assets.map((a) => ctx.vol[a])]),
    chain.getProgramAccounts(o.ids.rungs, [{ memcmp: { offset: 0, bytes: LAYOUT.rung.disc } }]),
    chain.getProgramAccounts(o.ids.rungs, [{ memcmp: { offset: 0, bytes: LAYOUT.fixing.disc } }]),
    chain.getProgramAccounts(o.ids.claims, [{ memcmp: { offset: 0, bytes: LAYOUT.escrow.disc } }]),
    chain.getProgramAccounts(o.ids.vault, [{ memcmp: { offset: 0, bytes: LAYOUT.inventory.disc } }]),
    o.claims
      ? chain.getProgramAccounts(o.ids.claims, [{ memcmp: { offset: 0, bytes: LAYOUT.claim.disc } }, { memcmp: { offset: LAYOUT.claim.status, bytes: Uint8Array.of(CLAIM_OPEN) } }])
      : Promise.resolve([] as AccountInfo[]),
  ]);
  const [tablesAcc, vaultAcc, reserveAcc, ...volAccs] = base;
  const vol: Record<number, rungsGen.VolState | undefined> = {};
  assets.forEach((a, i) => (vol[a] = volAccs[i].exists ? rungsGen.getVolStateDecoder().decode(volAccs[i].data) : undefined));

  const escrows = new Map<string, claimsGen.RungEscrow>();
  for (const a of escAccs) {
    const e = claimsGen.getRungEscrowDecoder().decode(a.data);
    escrows.set(e.rung, e);
  }
  const invs = new Map<string, vaultGen.RungInventory>();
  for (const a of invAccs) {
    const v = vaultGen.getRungInventoryDecoder().decode(a.data);
    invs.set(v.rung, v);
  }
  const rungs = new Map<Address, RungInfo>();
  for (const a of rungAccs) {
    const rung = rungsGen.getRungDecoder().decode(a.data);
    rungs.set(a.address, { address: a.address, rung, rk: await keysOfRung(o.ids, rung, o.usdcMint), inventory: invs.get(a.address), escrow: escrows.get(a.address) });
  }
  if (o.markets) {
    const live = [...rungs.values()].filter((r) => r.rung.status === RUNG_LIVE || (r.inventory && r.inventory.status !== INV_LOCKED));
    const addrs = live.flatMap((r) => [r.rk.market, r.rk.yesMint, r.rk.noMint, r.rk.pmVault]);
    const accs = addrs.length ? await chain.getAccounts(addrs) : [];
    live.forEach((r, i) => {
      const [m, y, n, v] = accs.slice(4 * i, 4 * i + 4);
      if (!m?.exists) return;
      r.marketData = m.data;
      r.market = decodeMarketState(m.data);
      if (y.exists && n.exists && v.exists) {
        r.guards = { yesSupply: getMintDecoder().decode(y.data).supply, noSupply: getMintDecoder().decode(n.data).supply, vaultAmount: getTokenDecoder().decode(v.data).amount };
      }
    });
  }
  const fixings = new Map<Address, rungsGen.Fixing>();
  for (const a of fixAccs) fixings.set(a.address, rungsGen.getFixingDecoder().decode(a.data));
  const openClaims = claimAccs.map((a) => ({ address: a.address, claim: claimsGen.getClaimDecoder().decode(a.data) })).filter((c) => c.claim.status === CLAIM_OPEN);
  return {
    now,
    ctx,
    config,
    tables: rungsGen.getTablesDecoder().decode(must(tablesAcc, 'rungs Tables')),
    vault: vaultGen.getVaultDecoder().decode(must(vaultAcc, 'vault Vault')),
    vol,
    rungs,
    fixings,
    openClaims,
    reserveBalance: reserveAcc.exists ? getTokenDecoder().decode(reserveAcc.data).amount : undefined,
  };
}

/** Proof deadline of a rung: T + its frozen grace + the outage time accrued since it was created (O4). */
export function proofDeadline(r: rungsGen.Rung, config: rungsGen.Config): bigint {
  const ext = config.proofExtensionS > r.extensionAtCreate ? config.proofExtensionS - r.extensionAtCreate : 0n;
  return r.endTs + r.terms.proofGraceS + ext;
}

export function outageActive(config: rungsGen.Config): boolean {
  return config.oracleOutageSince !== 0n;
}

export function hexOf(b: ReadonlyUint8ArrayLike): string {
  return Buffer.from(u8(b)).toString('hex');
}
