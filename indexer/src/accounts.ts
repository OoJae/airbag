/**
 * Account poller: one `getMultipleAccounts` sweep (chunks of 100) over the
 * deployment's static accounts, every tracked rung's accounts and every open claim.
 * The pricing tables follow `Config.active_tables_version` as read in the sweep (plus the
 * staged versions above it), so a roll (`update_tables(v + 1)` + `activate_tables`) is
 * picked up without a restart; see `recordTables`.
 * Each account is decoded with the SDK's Codama decoders (or the pm-AMM Market
 * layout, INTERFACE.md §2.3) and written only when its bytes change:
 * - `accounts_latest`: the decoded image (vault books, rung terms, fixings, escrows…);
 * - `market_snapshots`: one row per pm-AMM Market change (the "Market diffs": pool
 *   price and z from the WASM engine, reserves, L₀, LP shares, collateral, supplies);
 * - `vault_snapshots`: one row per Vault change, with the reserve balance.
 */
import { createHash } from 'node:crypto';

import {
  type AirbagEngine,
  type AirbagIds,
  type DeploymentKeys,
  type RungKeys,
  claims as claimsGen,
  decodeMarketState,
  fxToNumber,
  isMarketAccount,
  rungKeys,
  rungs as rungsGen,
  tablesPda,
  vault as vaultGen,
} from '@airbag/sdk';
import type { Address } from '@solana/kit';
import { getBase58Decoder } from '@solana/kit';

import type { Store } from './db.js';
import { plain, stringify } from './json.js';
import type { AccountInfo, ChainSource } from './types.js';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const bs58 = getBase58Decoder();

export type AccountKind =
  | 'config'
  | 'vault'
  | 'tables'
  | 'vol'
  | 'rung'
  | 'fixing'
  | 'inventory'
  | 'escrow'
  | 'claim'
  | 'market'
  | 'mint'
  | 'token';

/** SPL token account → mint, owner, amount (classic Token, 165 bytes). */
export function decodeTokenAccount(d: Uint8Array): { mint: string; owner: string; amount: bigint } | null {
  if (d.length !== 165) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { mint: bs58.decode(d.subarray(0, 32)), owner: bs58.decode(d.subarray(32, 64)), amount: v.getBigUint64(64, true) };
}

/** SPL mint → supply (offset 36) and decimals (offset 44). */
export function decodeMint(d: Uint8Array): { supply: bigint; decimals: number } | null {
  if (d.length !== 82) return null;
  return { supply: new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(36, true), decimals: d[44] };
}

export function decodeAccount(kind: AccountKind, a: AccountInfo): unknown {
  const d = a.data;
  switch (kind) {
    case 'config':
      return rungsGen.getConfigDecoder().decode(d);
    case 'tables':
      return rungsGen.getTablesDecoder().decode(d);
    case 'vol':
      return rungsGen.getVolStateDecoder().decode(d);
    case 'rung':
      return rungsGen.getRungDecoder().decode(d);
    case 'fixing':
      return rungsGen.getFixingDecoder().decode(d);
    case 'vault':
      return vaultGen.getVaultDecoder().decode(d);
    case 'inventory':
      return vaultGen.getRungInventoryDecoder().decode(d);
    case 'escrow':
      return claimsGen.getRungEscrowDecoder().decode(d);
    case 'claim':
      return claimsGen.getClaimDecoder().decode(d);
    case 'market': {
      const m = decodeMarketState(d);
      return { ...m, authority: bs58.decode(m.authority), collateralMint: bs58.decode(m.collateralMint), yesMint: bs58.decode(m.yesMint), noMint: bs58.decode(m.noMint), vault: bs58.decode(m.vault), group: bs58.decode(m.group) };
    }
    case 'mint':
      return decodeMint(d);
    case 'token':
      return a.owner === TOKEN_PROGRAM ? decodeTokenAccount(d) : null;
  }
}

export interface PollStats {
  accounts: number;
  changed: number;
  marketSnapshots: number;
  slot: number;
  /** `Config.active_tables_version` read in this sweep (null: no Config, or it did not decode). */
  tablesActiveVersion: number | null;
}

/** `Tables.status` (programs/airbag_rungs/src/state.rs `TABLES_STAGED` / `TABLES_ACTIVE` / `TABLES_CANCELLED`). */
export const TABLES_STATUS: Record<number, 'staged' | 'active' | 'cancelled'> = { 0: 'staged', 1: 'active', 2: 'cancelled' };

/** Meta keys the poller writes for the tables roll (read by queries.ts `tablesSummary` / `tablesReport`). */
export const TABLES_META = {
  active: 'tables_active_version',
  activeAddress: 'tables_active_address',
  /** JSON `{ "<version>": "<Tables PDA>" }` of every version seen on chain. */
  versions: 'tables_versions',
  /** JSON `[{ version, address, status, stagedAt, activatesAt }]`: versions above the active one, still staged. */
  pending: 'tables_pending',
} as const;

export interface PendingTables {
  version: number;
  address: string;
  /** null when the account did not decode (a changed tables format must not stop the sweep). */
  status: 'staged' | null;
  stagedAt: number | null;
  activatesAt: number | null;
}

/**
 * The Tables versions a sweep reads for `active`: the active version, `active + 1` (a staged roll
 * whose `TablesStaged` event the indexer has not seen yet), and every `known` version above the
 * active one (named by a tables event, or seen by an earlier sweep).
 */
export function tablesCandidates(active: number, known: number[]): number[] {
  const out = new Set<number>();
  if (active > 0) out.add(active);
  if (active < 0xffff) out.add(active + 1);
  for (const v of known) if (v > active && v <= 0xffff) out.add(v);
  return [...out].sort((a, b) => a - b);
}

export class AccountPoller {
  private readonly rungCache = new Map<string, RungKeys>();
  private readonly tablesPdaCache = new Map<number, string>();
  readonly store: Store;
  readonly rpc: ChainSource;
  readonly ids: AirbagIds;
  readonly keys: DeploymentKeys;
  readonly extra: { vol: Record<number, string> };
  readonly engine: AirbagEngine | null;
  /** Keep polling a rung this long after its end (collect / expiry / late proofs). */
  readonly trailingS: number;

  constructor(store: Store, rpc: ChainSource, o: { ids: AirbagIds; keys: DeploymentKeys; vol: Record<number, string>; engine?: AirbagEngine | null; trailingS?: number }) {
    this.store = store;
    this.rpc = rpc;
    this.ids = o.ids;
    this.keys = o.keys;
    this.extra = { vol: o.vol };
    this.engine = o.engine ?? null;
    this.trailingS = o.trailingS ?? 7 * 86_400;
  }

  /** The Tables PDA of `version` (`["tables", version u16 LE]` under airbag_rungs). */
  async tablesAddress(version: number): Promise<string> {
    let a = this.tablesPdaCache.get(version);
    if (!a) {
      a = await tablesPda(this.ids, version);
      this.tablesPdaCache.set(version, a);
    }
    return a;
  }

  /**
   * The roll as the indexed events tell it: every version a `TablesStaged` / `TablesActivated` /
   * `TablesCancelled` event named, and how the last such event left it.
   */
  tablesEvents(): Map<number, 'staged' | 'activated' | 'cancelled'> {
    const out = new Map<number, 'staged' | 'activated' | 'cancelled'>();
    for (const e of this.store.all<{ name: string; data: string }>(
      "SELECT name, data FROM events WHERE program = 'rungs' AND name IN ('TablesStaged', 'TablesActivated', 'TablesCancelled') ORDER BY slot, seq",
    )) {
      let v: number;
      try {
        v = Number((JSON.parse(e.data) as { version?: unknown }).version);
      } catch {
        continue;
      }
      if (!Number.isInteger(v)) continue;
      out.set(v, e.name === 'TablesStaged' ? 'staged' : e.name === 'TablesActivated' ? 'activated' : 'cancelled');
    }
    return out;
  }

  /** The active version the last sweep read from Config (the guess for this sweep's batch). */
  lastActiveVersion(): number | null {
    const v = this.store.meta(TABLES_META.active);
    return v === undefined || v === '' ? null : Number(v);
  }

  private async tablesTargets(active: number): Promise<{ version: number; address: string }[]> {
    // every version an event named, and every version already seen above the active one, so a later
    // cancel or a re-stage is read from the account itself (a handful of accounts at most)
    const known = [...this.tablesEvents().keys(), ...Object.keys(this.knownTables()).map(Number)];
    return Promise.all(tablesCandidates(active, known).map(async (version) => ({ version, address: await this.tablesAddress(version) })));
  }

  /** `{ "<version>": "<Tables PDA>" }` of every version a sweep found on chain. */
  knownTables(): Record<string, string> {
    try {
      return JSON.parse(this.store.meta(TABLES_META.versions) ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  }

  private async rungKeysOf(r: { rung: string; asset: number; direction: number; barrier_e8: number; end_ts: number; market_id: string }): Promise<RungKeys> {
    let k = this.rungCache.get(r.rung);
    if (!k) {
      k = await rungKeys(this.ids, { asset: r.asset, direction: r.direction, barrierE8: BigInt(r.barrier_e8), endTs: BigInt(r.end_ts), marketId: BigInt(r.market_id) }, this.keys.usdcMint);
      if (k.rung !== r.rung) throw new Error(`rung ${r.rung}: derived ${k.rung}`);
      this.rungCache.set(r.rung, k);
    }
    return k;
  }

  /**
   * What to read this sweep, and how to decode each. The Tables accounts are those of the active
   * version the previous sweep read from Config (plus the pending candidates); `poll` reads the
   * versions the fresh Config names in a follow-up call when they differ (first sweep, a roll).
   */
  async targets(nowTs: number): Promise<Map<string, AccountKind>> {
    const t = new Map<string, AccountKind>();
    const k = this.keys;
    t.set(k.config, 'config');
    t.set(k.vault, 'vault');
    const guess = this.lastActiveVersion();
    if (guess !== null) for (const x of await this.tablesTargets(guess)) t.set(x.address, 'tables');
    for (const a of Object.values(this.extra.vol)) t.set(a, 'vol');
    for (const a of [k.reserve, k.feePool, k.bountyPool, k.captainsPool, k.creatorUsdc, k.daoUsdc]) t.set(a, 'token');
    const rungs = this.store.all<{ rung: string; asset: number; direction: number; barrier_e8: number; end_ts: number; market_id: string }>(
      `SELECT rung, asset, direction, barrier_e8, end_ts, market_id FROM rungs
        WHERE market_id IS NOT NULL AND (end_ts + ? > ? OR settled_sig IS NULL OR rung NOT IN (SELECT address FROM accounts_latest))`,
      this.trailingS,
      nowTs,
    );
    for (const r of rungs) {
      const rk = await this.rungKeysOf(r);
      t.set(rk.rung, 'rung');
      t.set(rk.fixing, 'fixing');
      t.set(rk.market, 'market');
      t.set(rk.inventory, 'inventory');
      t.set(rk.escrow, 'escrow');
      t.set(rk.yesMint, 'mint');
      t.set(rk.noMint, 'mint');
      t.set(rk.pmVault, 'token');
    }
    for (const c of this.store.all<{ claim: string }>(
      `SELECT claim FROM claims_v WHERE status = 'open' OR (closed = 0 AND claim NOT IN (SELECT address FROM accounts_latest WHERE kind = 'claim'))`,
    )) {
      t.set(c.claim, 'claim');
    }
    return t;
  }

  async poll(nowTs = Math.floor(Date.now() / 1000)): Promise<PollStats> {
    const targets = await this.targets(nowTs);
    const addrs = [...targets.keys()];
    const { slot, accounts } = await this.rpc.getMultipleAccounts(addrs);
    const slotOf = new Map<string, number>();
    // The active tables version comes from the Config account just read, never from a constant: after
    // `update_tables(v + 1)` + `activate_tables` the gates read Tables v + 1, and so does the indexer.
    let active: number | null = null;
    const cfg = accounts[addrs.indexOf(this.keys.config)];
    if (cfg) {
      try {
        active = rungsGen.getConfigDecoder().decode(cfg.data).activeTablesVersion;
      } catch {
        active = null; // a Config that does not decode: keep the previous sweep's tables rows as they are
      }
    }
    const wanted = active === null ? [] : await this.tablesTargets(active);
    const missing = wanted.filter((w) => !targets.has(w.address));
    if (missing.length) {
      // first sweep, or the active version moved since the last one: read the new versions now
      const more = await this.rpc.getMultipleAccounts(missing.map((w) => w.address));
      missing.forEach((w, i) => {
        targets.set(w.address, 'tables');
        addrs.push(w.address);
        accounts.push(more.accounts[i]);
        slotOf.set(w.address, more.slot);
      });
    }
    let changed = 0;
    let marketSnapshots = 0;
    const tokenAmount = (a: AccountInfo | null) => (a && a.owner === TOKEN_PROGRAM ? (decodeTokenAccount(a.data)?.amount ?? null) : null);
    const byAddr = new Map(addrs.map((a, i) => [a, accounts[i]]));
    let vaultChanged = false;
    this.store.tx(() => {
      for (const [i, addr] of addrs.entries()) {
        const kind = targets.get(addr)!;
        const a = accounts[i];
        const hash = a ? createHash('sha256').update(a.data).update(a.owner).digest('hex') : 'closed';
        const prev = this.store.get<{ data_hash: string }>('SELECT data_hash FROM accounts_latest WHERE address = ?', addr);
        if (prev?.data_hash === hash) continue;
        if (!a && !prev) continue;
        let decoded: unknown = null;
        try {
          decoded = a ? decodeAccount(kind, a) : null;
        } catch (e) {
          decoded = { error: (e as Error).message };
        }
        changed++;
        this.store.insert('accounts_latest', {
          address: addr,
          kind,
          slot: slotOf.get(addr) ?? slot,
          owner: a?.owner ?? null,
          lamports: a?.lamports ?? 0,
          data_hash: hash,
          decoded: decoded === null ? null : stringify(plain(decoded)),
        });
        if (kind === 'market' && a && isMarketAccount(a.data)) {
          const m = decodeMarketState(a.data);
          let price: number | null = null;
          let z: number | null = null;
          if (this.engine && m.lZero > 0n) {
            try {
              const s = this.engine.poolState(a.data);
              price = fxToNumber(s.poolPrice);
              z = fxToNumber(s.poolZ);
            } catch {
              /* resolved or empty pool */
            }
          }
          const vault = tokenAmount(byAddr.get(bs58.decode(m.vault)) ?? null);
          const ys = byAddr.get(bs58.decode(m.yesMint));
          const ns = byAddr.get(bs58.decode(m.noMint));
          this.store.insert('market_snapshots', {
            market: addr,
            slot,
            observed_at: nowTs,
            pool_price: price,
            pool_z: z,
            reserve_yes_bits: m.reserveYes.toString(),
            reserve_no_bits: m.reserveNo.toString(),
            l_zero_bits: m.lZero.toString(),
            total_lp_shares_bits: m.totalLpShares.toString(),
            last_accrual_ts: Number(m.lastAccrualTs),
            resolved: m.resolved ? 1 : 0,
            winning_side: m.winningSide,
            vault_usdc: vault === null ? null : Number(vault),
            yes_supply: ys ? Number(decodeMint(ys.data)?.supply ?? 0n) : null,
            no_supply: ns ? Number(decodeMint(ns.data)?.supply ?? 0n) : null,
            data_hash: hash,
          });
          marketSnapshots++;
        }
        if (kind === 'vault' || addr === this.keys.reserve) vaultChanged = true;
      }
      const va = byAddr.get(this.keys.vault);
      if (vaultChanged && va) {
        let v: { lockedTotal?: bigint; openClaims?: bigint } | null = null;
        try {
          v = vaultGen.getVaultDecoder().decode(va.data);
        } catch {
          v = null;
        }
        const reserve = tokenAmount(byAddr.get(this.keys.reserve) ?? null);
        this.store.insert('vault_snapshots', {
          slot,
          observed_at: nowTs,
          reserve_usdc: reserve === null ? null : Number(reserve),
          locked_total: v?.lockedTotal === undefined ? null : Number(v.lockedTotal),
          open_claims: v?.openClaims === undefined ? null : Number(v.openClaims),
          data_hash: createHash('sha256').update(va.data).update(String(reserve)).digest('hex'),
          decoded: stringify(plain(v)),
        });
      }
      if (active !== null) this.recordTables(active, wanted, byAddr);
      this.store.setMeta('accounts_polled_slot', String(slot));
      this.store.setMeta('accounts_polled_at', String(nowTs));
    });
    return { accounts: addrs.length, changed, marketSnapshots, slot, tablesActiveVersion: active };
  }

  /** The tables roll as read in this sweep: the active version and address, every version seen, the staged ones above it. */
  private recordTables(active: number, wanted: { version: number; address: string }[], byAddr: Map<string, AccountInfo | null | undefined>): void {
    const versions = this.knownTables();
    const events = this.tablesEvents();
    const pending: PendingTables[] = [];
    for (const w of wanted) {
      const a = byAddr.get(w.address);
      if (!a) continue;
      versions[String(w.version)] = w.address;
      if (w.version <= active) continue;
      let t: { status: number; stagedAt: bigint; activatesAt: bigint } | null = null;
      try {
        t = rungsGen.getTablesDecoder().decode(a.data);
      } catch {
        t = null; // a tables format this build cannot decode: still listed, status unknown
      }
      if (t && t.status !== 0) continue; // cancelled (or activated, until Config catches up)
      if (!t && (events.get(w.version) === 'cancelled' || events.get(w.version) === 'activated')) continue;
      pending.push({ version: w.version, address: w.address, status: t ? 'staged' : null, stagedAt: t ? Number(t.stagedAt) : null, activatesAt: t ? Number(t.activatesAt) : null });
    }
    this.store.setMeta(TABLES_META.active, String(active));
    this.store.setMeta(TABLES_META.activeAddress, versions[String(active)] ?? '');
    this.store.setMeta(TABLES_META.versions, JSON.stringify(versions));
    this.store.setMeta(TABLES_META.pending, JSON.stringify(pending));
  }
}

export type { Address };
