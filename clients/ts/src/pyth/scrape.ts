/**
 * The free fallback when Hermes is unavailable: recover re-postable signed Pyth
 * prints from public mainnet transactions of the known posters.
 *
 * Every Pyth post on Solana carries the signed payload in instruction data
 * (spikes/oracles/NOTES.md §5c–5d, tools/scan_chain_archive.py):
 * - receiver `post_update_atomic(params)`: VAA + MerklePriceUpdate in one instruction;
 * - Wormhole receiver `write_encoded_vaa` (VAA bytes, chunk 0) followed in the same
 *   transaction by receiver `post_update` / push-oracle `update_price_feed` (MerklePriceUpdate).
 * A VAA + Merkle update pair is all a prover needs to re-post the print as Full
 * through rec2HHDD (guardian set 1 has no expiry; the VM suite re-posts such a
 * payload, tests/litesvm `lifecycle.rs`). BTC and SOL land every ~5 s this way;
 * ETH is sparse (NOTES §5d). Be gentle with public RPC: one request at a time, with
 * a delay between transactions.
 */
import { type Address, type Rpc, type GetSignaturesForAddressApi, type GetTransactionApi, type Signature, getBase58Encoder } from '@solana/kit';

import { PYTH_PUSH_ORACLE_CORE, PYTH_PUSH_ORACLE_PRO, PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO, PYTH_WORMHOLE_CORE, PYTH_WORMHOLE_PRO } from '../constants.js';
import { type SignedPrint, decodePythInstruction, parsePriceFeedMessage } from './wire.js';

export const SCRAPE_PROGRAMS: Address[] = [PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO, PYTH_PUSH_ORACLE_CORE, PYTH_PUSH_ORACLE_PRO];
const RECEIVERS = new Set<string>([PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO]);
const PUSH = new Set<string>([PYTH_PUSH_ORACLE_CORE, PYTH_PUSH_ORACLE_PRO]);
const WORMHOLE = new Set<string>([PYTH_WORMHOLE_CORE, PYTH_WORMHOLE_PRO]);

export interface ScrapedPrint extends SignedPrint {
  signature: string;
  slot: bigint;
  kind: 'post_update_atomic' | 'post_update' | 'update_price_feed';
  program: Address;
}

/** The subset of a `getTransaction(..., { encoding: 'json' })` result the scrape reads. */
export interface JsonTransaction {
  slot: bigint | number;
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; data: string }[] } };
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: { programIdIndex: number; data: string }[] }[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
  } | null;
}

const b58 = getBase58Encoder();

/** Extracts every re-postable signed print from one transaction. */
export function extractPrints(tx: JsonTransaction, signature: string): ScrapedPrint[] {
  if (!tx.meta || tx.meta.err) return [];
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const ixs = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((i) => i.instructions)];
  let vaa: Uint8Array | undefined;
  for (const ix of ixs) {
    if (!WORMHOLE.has(keys[ix.programIdIndex])) continue;
    const d = decodePythInstruction(new Uint8Array(b58.encode(ix.data)));
    if (d?.kind === 'write_encoded_vaa' && d.index === 0) vaa = d.chunk;
  }
  const out: ScrapedPrint[] = [];
  for (const ix of ixs) {
    const program = keys[ix.programIdIndex] as Address;
    if (!RECEIVERS.has(program) && !PUSH.has(program)) continue;
    let d: ReturnType<typeof decodePythInstruction>;
    try {
      d = decodePythInstruction(new Uint8Array(b58.encode(ix.data)));
    } catch {
      continue;
    }
    if (!d || d.kind === 'write_encoded_vaa') continue;
    if (d.kind === 'update_price_feed' && !PUSH.has(program)) continue;
    if (d.kind !== 'update_price_feed' && !RECEIVERS.has(program)) continue;
    const v = d.kind === 'post_update_atomic' ? d.vaa : vaa;
    if (!v || d.message[0] !== 0) continue;
    try {
      out.push({ vaa: v, message: d.message, proof: d.proof, parsed: parsePriceFeedMessage(d.message), signature, slot: BigInt(tx.slot), kind: d.kind, program });
    } catch {
      /* not a price feed message */
    }
  }
  return out;
}

export interface ScrapeOptions {
  /** Feed ids (hex) to keep; all when omitted. */
  feedIds?: string[];
  /** Signatures read per program (default 25). */
  limitPerProgram?: number;
  /** Delay between RPC calls in ms (default 250; public RPC is rate-limited). */
  delayMs?: number;
  programs?: Address[];
  /** Stop scanning once this many distinct prints were found. */
  maxPrints?: number;
}

/**
 * Scans the latest transactions of the Pyth posters and returns the distinct
 * signed prints (newest first), deduplicated by (feed, publish time).
 */
export async function scrapeRecentPrints(rpc: Rpc<GetSignaturesForAddressApi & GetTransactionApi>, o: ScrapeOptions = {}): Promise<ScrapedPrint[]> {
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const want = o.feedIds ? new Set(o.feedIds.map((f) => f.replace(/^0x/, '').toLowerCase())) : undefined;
  const seen = new Set<string>();
  const sigsSeen = new Set<string>();
  const out: ScrapedPrint[] = [];
  for (const program of o.programs ?? SCRAPE_PROGRAMS) {
    const sigs = await rpc.getSignaturesForAddress(program, { limit: o.limitPerProgram ?? 25, commitment: 'confirmed' }).send();
    for (const s of sigs) {
      if (s.err || sigsSeen.has(s.signature)) continue;
      sigsSeen.add(s.signature);
      await delay(o.delayMs ?? 250);
      const tx = await rpc
        .getTransaction(s.signature as Signature, {
          encoding: 'json',
          // Pyth posters already send v1 (4 KB) transactions; the spike's scanner asks for v1 too
          maxSupportedTransactionVersion: 1 as unknown as 0,
          commitment: 'confirmed',
        })
        .send();
      if (!tx) continue;
      for (const p of extractPrints(tx as unknown as JsonTransaction, s.signature)) {
        if (want && !want.has(p.parsed.feedId)) continue;
        const key = `${p.parsed.feedId}:${p.parsed.publishTime}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(p);
      }
      if (o.maxPrints && out.length >= o.maxPrints) break;
    }
    if (o.maxPrints && out.length >= o.maxPrints) break;
  }
  return out.sort((a, b) => Number(b.parsed.publishTime - a.parsed.publishTime));
}

/**
 * Hermes first, ledger scrape second: the archivist's source chain (NOTES §5d,
 * P0_STATUS §4 risk 7). Returns the newest print per requested feed.
 */
export async function latestSignedPrints(
  feedIds: string[],
  sources: { hermes?: { latest(ids: string[]): Promise<SignedPrint[]>; hasKey: boolean }; rpc?: Rpc<GetSignaturesForAddressApi & GetTransactionApi>; scrape?: ScrapeOptions },
): Promise<{ source: 'hermes' | 'ledger'; prints: SignedPrint[] }> {
  if (sources.hermes?.hasKey) {
    try {
      return { source: 'hermes', prints: await sources.hermes.latest(feedIds) };
    } catch {
      /* fall through to the ledger */
    }
  }
  if (!sources.rpc) throw new Error('no Hermes key and no RPC for the ledger scrape');
  const all = await scrapeRecentPrints(sources.rpc, { ...sources.scrape, feedIds });
  const best = new Map<string, SignedPrint>();
  for (const p of all) if (!best.has(p.parsed.feedId)) best.set(p.parsed.feedId, p);
  return { source: 'ledger', prints: [...best.values()] };
}
