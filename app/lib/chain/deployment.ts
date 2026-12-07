/**
 * Reads one Airbag deployment from the chain: the global accounts every quote needs (Config,
 * active Tables, VolState per asset, Vault, reserve balance) and every rung with its pm-AMM market,
 * mints, inventory, escrow and address lookup table.
 *
 * Rung discovery, in order: the indexer (`/v1/rungs`), the manifest's `rungs`, else
 * `getProgramAccounts(airbag_rungs, Rung discriminator)`. Each rung's keys are re-derived with
 * @airbag/sdk `rungKeys` from the account's own fields and must reproduce the rung address and its
 * stored market, so a wrong hint cannot redirect a buy.
 *
 * Lookup tables: a buy is a v0 transaction that needs the rung's ALT (503 B with it vs 1,242 B
 * without, CU_TABLE §4). The ALT comes from the indexer or manifest, else from a
 * `getProgramAccounts` on the ALT program filtered on `addresses[0] = config` and
 * `addresses[3] = rung` (the @airbag/sdk `rungAltAddresses` order). Whatever the source, a table is
 * used only if it is active and contains every address of `rungAltAddresses`.
 *
 * Warm-up: the leader resolves lookup tables against its ROOT bank, so a v0 transaction whose table
 * was created or last extended at slot S is dropped without an error until S is rooted, although
 * its preflight simulation (on the confirmed bank) passes (docs/QA-p1.md §6.1). A rung whose
 * table's `last_extended_slot + 1` is above the finalized slot is therefore "warming up": shown,
 * but not offered for sale (`LiveRung.warmup`, `altWarmup`); the hub re-reads the finalized slot
 * until it clears (lib/data/live/hub.ts).
 */
import {
  type AirbagContext,
  type MarketState,
  type RungKeys,
  type SwapGuards,
  airbagContext,
  claims as claimsGen,
  decodeMarketState,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  vault as vaultGen,
} from "@airbag/sdk";
import { type Address, type Base58EncodedBytes, address, getAddressDecoder, getBase58Decoder } from "@solana/kit";
import { getMintDecoder, getTokenDecoder } from "@solana-program/token";
import type { ChainRpc } from "./rpc";
import type { DeploymentManifest } from "./manifest";
import type { IndexerClient } from "./indexer";
import { ASSET_BY_INDEX, base64ToBytes } from "./units";

export const ALT_PROGRAM = address("AddressLookupTab1e1111111111111111111111111");
/** `LOOKUP_TABLE_META_SIZE`: addresses start at byte 56 of an ALT account. */
const ALT_META = 56;
const U64_MAX = (1n << 64n) - 1n;

export interface DeploymentState {
  ctx: AirbagContext;
  config: rungsGen.Config;
  tables: rungsGen.Tables;
  vol: Record<number, rungsGen.VolState | null>;
  vault: vaultGen.Vault;
  /** USDC in the reserve ATA (the vault's caps are bps of this). */
  reserveAmount: bigint;
  /** The finalized (rooted) slot when this state was read; null if the RPC did not answer. */
  rootSlot: bigint | null;
  fetchedAt: number;
}

/** A rung lookup table still warming up: usable once `lastExtendedSlot + 1 ≤ rooted slot`. */
export interface AltWarmup {
  lastExtendedSlot: bigint;
  /** The rooted slot it was last judged against. */
  rootSlot: bigint | null;
  ready: boolean;
  /** Slots until it is rooted (0 when ready). */
  slotsLeft: number;
}

/** Mean slot time used to turn slots into seconds for the warm-up label. */
export const SLOT_SECONDS = 0.4;

/** Readiness of a table last extended at `lastExtendedSlot`, judged at `rootSlot` (unknown root: ready). */
export function altWarmup(lastExtendedSlot: bigint, rootSlot: bigint | null): AltWarmup {
  if (rootSlot === null) return { lastExtendedSlot, rootSlot, ready: true, slotsLeft: 0 };
  const left = lastExtendedSlot + 1n - rootSlot;
  return { lastExtendedSlot, rootSlot, ready: left <= 0n, slotsLeft: left > 0n ? Number(left) : 0 };
}

/** The finalized slot (what the leader's root bank has at least reached). */
export async function rootedSlot(rpc: ChainRpc): Promise<bigint | null> {
  try {
    return BigInt(await rpc.getSlot({ commitment: "finalized" }).send());
  } catch {
    return null;
  }
}

export interface LiveRung {
  address: Address;
  keys: RungKeys;
  rung: rungsGen.Rung;
  inventory: vaultGen.RungInventory | null;
  escrow: claimsGen.RungEscrow | null;
  marketData: Uint8Array;
  market: MarketState;
  guards: SwapGuards;
  alt: { address: Address; addresses: Address[] } | null;
  /** Why there is no usable lookup table (buys need one). */
  altNote: string | null;
  /** The rung table's warm-up (null without a table). Not ready = shown but not offered for sale. */
  warmup: AltWarmup | null;
  deployment: DeploymentState;
  fetchedAt: number;
}

type Acc = { owner: Address; data: Uint8Array } | null;

async function getAccounts(rpc: ChainRpc, addrs: Address[]): Promise<Acc[]> {
  const out: Acc[] = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const part = addrs.slice(i, i + 100);
    const r = await rpc.getMultipleAccounts(part, { encoding: "base64", commitment: "confirmed" }).send();
    for (const a of r.value) out.push(a ? { owner: a.owner, data: base64ToBytes(a.data[0]) } : null);
  }
  return out;
}

function need(a: Acc | undefined, what: string): Uint8Array {
  if (!a) throw new Error(`${what} does not exist on this cluster`);
  return a.data;
}

/** Context for a manifest (program ids, mint) at the chain's active tables version. */
export async function contextFor(rpc: ChainRpc, m: DeploymentManifest): Promise<AirbagContext> {
  if (!m.programs || !m.usdcMint) throw new Error("Airbag is not deployed on this cluster");
  const probe = await airbagContext({ ids: m.programs, usdcMint: m.usdcMint });
  const [cfg] = await getAccounts(rpc, [probe.keys.config]);
  const config = rungsGen.getConfigDecoder().decode(need(cfg, "airbag_rungs Config"));
  return config.activeTablesVersion === probe.tablesVersion
    ? probe
    : airbagContext({ ids: m.programs, usdcMint: m.usdcMint, tablesVersion: config.activeTablesVersion });
}

export async function loadDeploymentState(rpc: ChainRpc, ctx: AirbagContext): Promise<DeploymentState> {
  const assets = Object.keys(ASSET_BY_INDEX).map(Number);
  const addrs = [ctx.keys.config, ctx.tables, ctx.keys.vault, ctx.keys.reserve, ...assets.map((a) => ctx.vol[a]!)];
  // the root first: a table extended after this read is then judged warming, never ready too early
  const rootSlot = await rootedSlot(rpc);
  const [cfg, tab, vlt, res, ...vols] = await getAccounts(rpc, addrs);
  const vol: Record<number, rungsGen.VolState | null> = {};
  assets.forEach((a, i) => (vol[a] = vols[i] ? rungsGen.getVolStateDecoder().decode(vols[i]!.data) : null));
  return {
    ctx,
    config: rungsGen.getConfigDecoder().decode(need(cfg, "Config")),
    tables: rungsGen.getTablesDecoder().decode(need(tab, `Tables v${ctx.tablesVersion}`)),
    vol,
    vault: vaultGen.getVaultDecoder().decode(need(vlt, "Vault")),
    reserveAmount: res ? getTokenDecoder().decode(res.data).amount : 0n,
    rootSlot,
    fetchedAt: Date.now(),
  };
}

const b58 = getBase58Decoder();

/** Every Rung account of the program (getProgramAccounts with the Anchor discriminator). */
export async function scanRungAddresses(rpc: ChainRpc, ctx: AirbagContext): Promise<Address[]> {
  const r = await rpc
    .getProgramAccounts(ctx.ids.rungs, {
      encoding: "base64",
      commitment: "confirmed",
      dataSlice: { offset: 0, length: 0 },
      filters: [{ memcmp: { offset: 0n, bytes: b58.decode(rungsGen.RUNG_DISCRIMINATOR) as Base58EncodedBytes, encoding: "base58" } }],
    })
    .send();
  return (r as unknown as { pubkey: Address }[]).map((x) => x.pubkey);
}

/** ALT account: u32 kind, u64 deactivation slot, u64 last extended slot, u8 start index, Option<authority>, u16 padding, addresses. */
export function decodeAlt(data: Uint8Array): { authority: Address | null; active: boolean; lastExtendedSlot: bigint; addresses: Address[] } {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const dec = getAddressDecoder();
  const deactivation = v.getBigUint64(4, true);
  const lastExtendedSlot = v.getBigUint64(12, true);
  const authority = data[21] === 1 ? dec.decode(data.subarray(22, 54)) : null;
  const addresses: Address[] = [];
  for (let o = ALT_META; o + 32 <= data.length; o += 32) addresses.push(dec.decode(data.subarray(o, o + 32)));
  return { authority, active: deactivation === U64_MAX, lastExtendedSlot, addresses };
}

/** Accepts a table only if it is active and holds every address the rung's transactions need. */
export function checkAlt(table: { active: boolean; addresses: Address[] }, need: Address[]): string | null {
  if (!table.active) return "the rung's lookup table is deactivated";
  const have = new Set(table.addresses);
  const missing = need.filter((a) => !have.has(a));
  return missing.length ? `the lookup table is missing ${missing.length} of the rung's addresses` : null;
}

/**
 * Finds a rung's lookup tables on-chain (filtered getProgramAccounts on the ALT program). No
 * authority filter: the keepers create tables with their own payer key (keepers/archivist-prover
 * kit/alts.ts), which need not be `Config.rung_factory`; every candidate is validated instead.
 */
export async function scanRungAlt(rpc: ChainRpc, ctx: AirbagContext, rung: Address): Promise<Address[]> {
  const r = await rpc
    .getProgramAccounts(ALT_PROGRAM, {
      encoding: "base64",
      commitment: "confirmed",
      dataSlice: { offset: 0, length: 0 },
      filters: [
        { memcmp: { offset: BigInt(ALT_META), bytes: ctx.keys.config as unknown as Base58EncodedBytes, encoding: "base58" } },
        { memcmp: { offset: BigInt(ALT_META + 3 * 32), bytes: rung as unknown as Base58EncodedBytes, encoding: "base58" } },
      ],
    })
    .send();
  return (r as unknown as { pubkey: Address }[]).map((x) => x.pubkey);
}

/**
 * Every lookup table whose first address is this deployment's Config (the @airbag/sdk
 * `rungAltAddresses` order), with its data: ONE getProgramAccounts for all rungs. The public devnet
 * RPC allows each IP 10 getProgramAccounts per 10 s (2026-12-07), so a page with a dozen rungs
 * must not scan once per rung (`scanRungAlt`).
 */
export async function scanConfigAlts(rpc: ChainRpc, ctx: AirbagContext): Promise<{ address: Address; data: Uint8Array }[]> {
  const r = await rpc
    .getProgramAccounts(ALT_PROGRAM, {
      encoding: "base64",
      commitment: "confirmed",
      filters: [{ memcmp: { offset: BigInt(ALT_META), bytes: ctx.keys.config as unknown as Base58EncodedBytes, encoding: "base58" } }],
    })
    .send();
  return (r as unknown as { pubkey: Address; account: { data: [string, string] } }[]).map((x) => ({
    address: x.pubkey,
    data: Uint8Array.from(atob(x.account.data[0]), (c) => c.charCodeAt(0)),
  }));
}

export interface RungHint {
  address: Address;
  alt?: Address | null;
}

/** Rung addresses and ALT hints: indexer, then manifest, then a program scan. */
export async function discoverRungs(
  rpc: ChainRpc,
  ctx: AirbagContext,
  m: DeploymentManifest,
  indexer: IndexerClient | null,
): Promise<{ hints: RungHint[]; source: "indexer" | "manifest" | "scan" }> {
  const alts = new Map((m.rungs ?? []).map((r) => [r.address as string, r.alt ?? null]));
  if (indexer) {
    try {
      const r = await indexer.rungs();
      // the indexer knows rungs, not their lookup tables: those come from the manifest or a scan
      return { hints: r.map((a) => ({ address: address(a), alt: alts.get(a) ?? null })), source: "indexer" };
    } catch {
      /* fall through */
    }
  }
  if (m.rungs && m.rungs.length) return { hints: m.rungs, source: "manifest" };
  return { hints: (await scanRungAddresses(rpc, ctx)).map((a) => ({ address: a })), source: "scan" };
}

/**
 * Loads rungs (two batched reads: rung accounts, then everything they reference). Table warm-up is
 * judged against `opts.rootSlot`, else the state's root.
 */
export async function loadRungs(rpc: ChainRpc, d: DeploymentState, hints: RungHint[], opts: { scanAlts?: boolean; rootSlot?: bigint | null } = {}): Promise<LiveRung[]> {
  const ctx = d.ctx;
  const root = opts.rootSlot !== undefined ? opts.rootSlot : d.rootSlot;
  const raw = await getAccounts(rpc, hints.map((h) => h.address));
  const decoded: { hint: RungHint; rung: rungsGen.Rung; keys: RungKeys }[] = [];
  for (const [i, acc] of raw.entries()) {
    const hint = hints[i]!;
    if (!acc || acc.owner !== ctx.ids.rungs) continue;
    let rung: rungsGen.Rung;
    try {
      rung = rungsGen.getRungDecoder().decode(acc.data);
    } catch {
      continue;
    }
    const keys = await rungKeys(ctx.ids, { asset: rung.asset, direction: rung.direction, barrierE8: rung.barrierE8, endTs: rung.endTs, marketId: rung.marketId }, ctx.keys.usdcMint);
    // the account must be the PDA of its own terms, and point at the market the keys derive
    if (keys.rung !== hint.address || keys.market !== rung.market) continue;
    decoded.push({ hint, rung, keys });
  }
  const per = (k: RungKeys) => [k.inventory, k.escrow, k.market, k.yesMint, k.noMint, k.pmVault];
  const altHints = decoded.map((x) => x.hint.alt ?? null);
  const refs = await getAccounts(rpc, [...decoded.flatMap((x) => per(x.keys)), ...altHints.filter((a): a is Address => Boolean(a))]);
  const altAccounts = new Map<Address, Acc>();
  altHints.filter((a): a is Address => Boolean(a)).forEach((a, i) => altAccounts.set(a, refs[decoded.length * 6 + i] ?? null));
  // rungs without a usable hinted table: one scan for all of them (addresses[3] = the rung, matched here)
  let scanned: Map<string, { address: Address; data: Uint8Array }[]> | null = null;
  const candidates = async (rung: Address): Promise<{ address: Address; data: Uint8Array }[]> => {
    if (!scanned) {
      scanned = new Map();
      try {
        for (const t of await scanConfigAlts(rpc, ctx)) {
          if (t.data.length < ALT_META + 4 * 32) continue;
          const r = getAddressDecoder().decode(t.data.subarray(ALT_META + 3 * 32, ALT_META + 4 * 32));
          scanned.set(r, [...(scanned.get(r) ?? []), t]);
        }
      } catch {
        /* public RPCs may refuse or rate-limit getProgramAccounts: the rungs stay without a table until the next reload */
      }
    }
    return scanned.get(rung) ?? [];
  };
  const out: LiveRung[] = [];
  for (const [i, x] of decoded.entries()) {
    const [inv, esc, mkt, yes, no, pmv] = refs.slice(i * 6, i * 6 + 6);
    if (!mkt || !yes || !no || !pmv) continue;
    const marketData = mkt.data;
    const needAddrs = rungAltAddresses(ctx, x.keys);
    let alt: LiveRung["alt"] = null;
    let warmup: AltWarmup | null = null;
    let altNote: string | null = "no lookup table is published for this rung yet";
    const tryAlt = (a: Address, acc: Acc) => {
      if (!acc || acc.owner !== ALT_PROGRAM) return "the rung's lookup table does not exist";
      const t = decodeAlt(acc.data);
      const why = checkAlt(t, needAddrs);
      if (!why) {
        alt = { address: a, addresses: t.addresses };
        warmup = altWarmup(t.lastExtendedSlot, root);
      }
      return why;
    };
    if (x.hint.alt) altNote = tryAlt(x.hint.alt, altAccounts.get(x.hint.alt) ?? null);
    if (!alt && opts.scanAlts) {
      for (const c of await candidates(x.keys.rung)) {
        altNote = tryAlt(c.address, { owner: ALT_PROGRAM, data: c.data });
        if (alt) break;
      }
    }
    out.push({
      address: x.keys.rung,
      keys: x.keys,
      rung: x.rung,
      inventory: inv ? vaultGen.getRungInventoryDecoder().decode(inv.data) : null,
      escrow: esc ? claimsGen.getRungEscrowDecoder().decode(esc.data) : null,
      marketData,
      market: decodeMarketState(marketData),
      guards: {
        yesSupply: getMintDecoder().decode(yes.data).supply,
        noSupply: getMintDecoder().decode(no.data).supply,
        vaultAmount: getTokenDecoder().decode(pmv.data).amount,
      },
      alt,
      altNote: alt ? null : altNote,
      warmup,
      deployment: d,
      fetchedAt: Date.now(),
    });
  }
  return out;
}
