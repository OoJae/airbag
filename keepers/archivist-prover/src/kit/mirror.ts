/**
 * The Hermes-free "mirror" price source (`AIRBAG_PRINT_SOURCE=mirror`, devnet).
 *
 * Pyth's sponsored Pro push feeds on mainnet (`pyt2F414…`, accounts `[shard 0 u16 LE,
 * feed_id]`) are Full-verified and updated every ~5 s for BTC and SOL (publish_time ≡ 4
 * mod 5, prev_publish_time = publish_time − 1; read 2026-12-06). Each update is posted
 * by public mainnet transactions that carry the signed payload:
 *
 * - the round's VAA (the Pro router set's signed Merkle root, 292 B with 3 signatures) is
 *   written into a fresh Wormhole `EncodedVaa` account: byte 0 in the account-creation
 *   transaction, bytes 1.. in the transaction that also verifies it and posts one feed;
 * - every feed is posted by push-oracle `update_price_feed(MerklePriceUpdate)` citing that
 *   `EncodedVaa` account (index 2), in one of several transactions of the same slot.
 *
 * The mirror watches the push accounts (`getMultipleAccounts` every second, or a
 * websocket `accountSubscribe` when `MAINNET_WS_URL` is set), and on each new
 * publish_time finds the posting transaction (`getSignaturesForAddress(feed account)` at
 * the account's `posted_slot` → `getTransaction`), takes the message and its Merkle
 * proof, recovers the VAA from the same round's transactions, and checks that the
 * message hashes to the VAA's Merkle root (keccak160). The result is an ordinary
 * `SignedPrint`: re-postable Full through rec2HHDD `post_update_atomic` on any cluster
 * that holds the router guardian set (devnet, the localnet and the rehearsal validator).
 *
 * Each print is emitted once per (feed, publish_time) to every listener: the devnet
 * pusher (cli/src/devnet/pusher.ts), the keepers' print book (prints.ts) and, through the
 * local relay (mirror-relay.ts), other processes on the same machine.
 *
 * What it cannot do: the volatility sampler needs the print published at exactly each
 * 60 s grid point (`pyth::grid_crossing`, prev < g ≤ publish with prev = publish − 1), and
 * the push feeds publish at ≡ 4 (mod 5) only, so a mirrored print never crosses a grid
 * point (keepers/README.md "Findings").
 *
 * Mainnet is only read. The public RPC answers HTTP 429 to bursts, so every request goes
 * through one gentle token bucket (default 3/s, burst 3) with exponential back-off on 429.
 */
import { type Address, getBase58Encoder, getProgramDerivedAddress } from '@solana/kit';
import {
  type AssetSymbol,
  FEED_IDS,
  PYTH_PUSH_ORACLE_CORE,
  PYTH_PUSH_ORACLE_PRO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  PYTH_WORMHOLE_CORE,
  PYTH_WORMHOLE_PRO,
  type SignedPrint,
  decodePriceUpdateV2,
  decodePythInstruction,
  hexToBytes,
  parsePriceFeedMessage,
} from '@airbag/sdk';

// ---------------------------------------------------------------- keccak-256 / Merkle

const MASK64 = (1n << 64n) - 1n;
const RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
/** ρ offsets, lane index x + 5y. */
const ROT: readonly number[] = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rotl = (v: bigint, n: number): bigint => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK64);

function keccakF(s: bigint[]): void {
  const c = new Array<bigint>(5);
  const b = new Array<bigint>(25);
  for (let r = 0; r < 24; r++) {
    for (let x = 0; x < 5; x++) c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) s[x + y] = b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK64 & b[((x + 2) % 5) + y]);
    s[0] ^= RC[r];
  }
}

/** Keccak-256 (the original padding, as Ethereum, Wormhole and Pyth use it). */
export function keccak256(...parts: Uint8Array[]): Uint8Array {
  const rate = 136;
  const len = parts.reduce((n, p) => n + p.length, 0);
  const padded = new Uint8Array(Math.floor(len / rate) * rate + rate);
  let o = 0;
  for (const p of parts) {
    padded.set(p, o);
    o += p.length;
  }
  padded[len] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array<bigint>(25).fill(0n);
  const v = new DataView(padded.buffer);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] ^= v.getBigUint64(off + 8 * i, true);
    keccakF(s);
  }
  const out = new Uint8Array(32);
  const w = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) w.setBigUint64(8 * i, s[i], true);
  return out;
}

const k160 = (...parts: Uint8Array[]): Uint8Array => keccak256(...parts).slice(0, 20);
function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
function eqBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && cmpBytes(a, b) === 0;
}

/** The root a price message and its proof commit to (pythnet-sdk keccak160 tree: leaf 0x00 ‖ m, node 0x01 ‖ min ‖ max). */
export function merkleRoot(message: Uint8Array, proof: Uint8Array[]): Uint8Array {
  let h = k160(Uint8Array.of(0), message);
  for (const s of proof) h = cmpBytes(h, s) <= 0 ? k160(Uint8Array.of(1), h, s) : k160(Uint8Array.of(1), s, h);
  return h;
}

/**
 * The Merkle root an accumulator VAA signs, or undefined when `vaa` is not exactly one:
 * version 1, guardian set u32, n signatures of 66 B, a 51 B body header, then the 37 B
 * payload "AUWV" ‖ 0 (Merkle root) ‖ slot u64 ‖ ring size u32 ‖ root[20].
 */
export function vaaMerkleRoot(vaa: Uint8Array): Uint8Array | undefined {
  if (vaa.length < 6 || vaa[0] !== 1) return undefined;
  const p = 6 + 66 * vaa[5] + 51;
  if (vaa.length !== p + 37) return undefined;
  if (vaa[p] !== 0x41 || vaa[p + 1] !== 0x55 || vaa[p + 2] !== 0x57 || vaa[p + 3] !== 0x56 || vaa[p + 4] !== 0) return undefined;
  return vaa.slice(p + 17, p + 37);
}

/** Does the message hash to the VAA's signed root? (Signatures are checked by the receiver at post.) */
export function printConsistent(p: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>): boolean {
  const root = vaaMerkleRoot(p.vaa);
  return Boolean(root && eqBytes(merkleRoot(p.message, p.proof), root));
}

/**
 * Re-assembles a VAA from `write_encoded_vaa` chunks (byte offset → bytes). The Pro poster
 * writes byte 0 in the account-creation transaction and the rest with the verification, so
 * a missing byte 0 next to a chunk at offset 1 is filled with the VAA version, 1. Returns
 * the VAA once its length is complete and its payload is a Merkle root.
 */
export function assembleVaa(chunks: Map<number, Uint8Array>): Uint8Array | undefined {
  const parts = new Map(chunks);
  if (!parts.has(0) && parts.has(1)) parts.set(0, Uint8Array.of(1));
  const buf: number[] = [];
  for (let c = parts.get(0); c && c.length; c = parts.get(buf.length)) for (const x of c) buf.push(x);
  if (buf.length < 6 || buf[0] !== 1) return undefined;
  const want = 6 + 66 * buf[5] + 51 + 37;
  if (buf.length < want) return undefined;
  const vaa = Uint8Array.from(buf.slice(0, want));
  return vaaMerkleRoot(vaa) ? vaa : undefined;
}

// ---------------------------------------------------------------- transaction parsing

/** The `getTransaction(…, { encoding: 'json' })` fields the parser reads. */
export interface JsonPostTransaction {
  slot: number | bigint;
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: { programIdIndex: number; accounts: number[]; data: string }[] }[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
  } | null;
}

export interface PostedUpdate {
  kind: 'update_price_feed' | 'post_update' | 'post_update_atomic';
  program: Address;
  message: Uint8Array;
  proof: Uint8Array[];
  parsed: SignedPrint['parsed'];
  /** The EncodedVaa account the update was verified against (`update_price_feed` index 2, `post_update` index 1). */
  encodedVaa?: Address;
  /** The PriceUpdateV2 account it wrote. */
  priceAccount?: Address;
  /** `post_update_atomic` carries its VAA inline. */
  vaa?: Uint8Array;
}

export interface ParsedPostTx {
  signature: string;
  slot: bigint;
  updates: PostedUpdate[];
  /** `write_encoded_vaa` chunks by EncodedVaa account: byte offset → bytes. */
  chunks: Map<string, Map<number, Uint8Array>>;
}

const RECEIVERS = new Set<string>([PYTH_RECEIVER_PRO, PYTH_RECEIVER_CORE]);
const PUSH_PROGRAMS = new Set<string>([PYTH_PUSH_ORACLE_PRO, PYTH_PUSH_ORACLE_CORE]);
const WORMHOLE = new Set<string>([PYTH_WORMHOLE_PRO, PYTH_WORMHOLE_CORE]);
const b58 = getBase58Encoder();

/**
 * Every Pyth post and VAA write of one successful transaction (outer and inner
 * instructions; account indices resolved through the loaded lookup-table addresses).
 */
export function parsePostTransaction(tx: JsonPostTransaction, signature: string): ParsedPostTx {
  const out: ParsedPostTx = { signature, slot: BigInt(tx.slot), updates: [], chunks: new Map() };
  if (!tx.meta || tx.meta.err) return out;
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const ixs = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions)];
  for (const ix of ixs) {
    const program = keys[ix.programIdIndex];
    if (!program || !(RECEIVERS.has(program) || PUSH_PROGRAMS.has(program) || WORMHOLE.has(program))) continue;
    let d: ReturnType<typeof decodePythInstruction>;
    try {
      d = decodePythInstruction(new Uint8Array(b58.encode(ix.data)));
    } catch {
      continue;
    }
    if (!d) continue;
    const acc = (i: number) => (ix.accounts[i] === undefined ? undefined : (keys[ix.accounts[i]] as Address | undefined));
    if (d.kind === 'write_encoded_vaa') {
      if (!WORMHOLE.has(program)) continue;
      const draft = acc(1);
      if (!draft) continue;
      let m = out.chunks.get(draft);
      if (!m) out.chunks.set(draft, (m = new Map()));
      m.set(d.index, d.chunk);
      continue;
    }
    if (d.kind === 'update_price_feed' ? !PUSH_PROGRAMS.has(program) : !RECEIVERS.has(program)) continue;
    if (d.message[0] !== 0) continue;
    let parsed: SignedPrint['parsed'];
    try {
      parsed = parsePriceFeedMessage(d.message);
    } catch {
      continue;
    }
    const u: PostedUpdate = { kind: d.kind, program: program as Address, message: d.message, proof: d.proof, parsed };
    if (d.kind === 'update_price_feed') {
      u.encodedVaa = acc(2);
      u.priceAccount = acc(5);
    } else if (d.kind === 'post_update') {
      u.encodedVaa = acc(1);
      u.priceAccount = acc(4);
    } else if (d.kind === 'post_update_atomic') {
      u.vaa = d.vaa;
      u.priceAccount = acc(3);
    }
    out.updates.push(u);
  }
  return out;
}

// ---------------------------------------------------------------- gentle JSON-RPC

export class RpcHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RpcHttpError';
  }
}

export interface RpcHooks {
  request?(method: string): void;
  rateLimited?(): void;
  error?(method: string): void;
}

export interface GentleRpcOptions {
  url: string;
  /** Average requests per second (token bucket refill; default 3). */
  maxRps?: number;
  /** Bucket size (default 3). */
  burst?: number;
  timeoutMs?: number;
  /** Retries after a 429, a 5xx or a network error (default 3). */
  maxRetries?: number;
  /** Back-off after a 429: first and maximum pause (default 1 s, 10 s: the public RPC counts in 10 s windows). */
  backoffMs?: [number, number];
  /**
   * Hedge: a request unanswered after this long is sent once more and the first answer wins
   * (default 1,500 ms; 0 = never). On a lossy link this cuts the tail far more than it costs:
   * only the slow requests are doubled.
   */
  hedgeMs?: number;
  hooks?: RpcHooks;
}

/** Per-call overrides of the client's timeout, retries and hedge. */
export interface CallOptions {
  timeoutMs?: number;
  maxRetries?: number;
  hedgeMs?: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(resolve, Math.max(0, ms));
      signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    }),
};

/**
 * One JSON-RPC endpoint behind a token bucket: requests start one at a time, at most
 * `maxRps` per second on average, and every caller pauses after an HTTP 429 (the public
 * mainnet RPC's answer to bursts), doubling the pause up to the maximum.
 */
export class GentleRpc {
  private tokens: number;
  private refilledAt: number;
  private gate: Promise<void> = Promise.resolve();
  private pausedUntil = 0;
  private backoff: number;
  private id = 0;
  readonly counts = { requests: {} as Record<string, number>, total: 0, rateLimited: 0, errors: 0, sinceMs: 0 };
  private readonly rps: number;
  private readonly burst: number;

  constructor(
    private readonly o: GentleRpcOptions,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly clock: Clock = realClock,
  ) {
    this.rps = o.maxRps ?? 3;
    this.burst = o.burst ?? 3;
    this.tokens = this.burst;
    this.refilledAt = clock.now();
    this.backoff = (o.backoffMs ?? [1_000, 10_000])[0];
    this.counts.sinceMs = clock.now();
  }

  /** Waits for a token (and for any 429 pause), one caller at a time. */
  private async take(): Promise<void> {
    const prev = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>((r) => (release = r));
    await prev;
    try {
      for (;;) {
        const now = this.clock.now();
        if (now < this.pausedUntil) {
          await this.clock.sleep(this.pausedUntil - now);
          continue;
        }
        this.tokens = Math.min(this.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.rps);
        this.refilledAt = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await this.clock.sleep(Math.ceil(((1 - this.tokens) / this.rps) * 1000));
      }
    } finally {
      release();
    }
  }

  /** One counted request, through the bucket. */
  private async fetchOne(method: string, body: string, signal: AbortSignal, timeoutMs: number): Promise<Response> {
    await this.take();
    this.counts.requests[method] = (this.counts.requests[method] ?? 0) + 1;
    this.counts.total++;
    this.o.hooks?.request?.(method);
    // a hung request is retried rather than waited for: every second of it is print age
    return this.fetchFn(this.o.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
  }

  /** The request, hedged once after `hedgeMs` (real time): the first answer wins and the other is cancelled. */
  private async send(method: string, body: string, o: CallOptions): Promise<Response> {
    const hedgeMs = o.hedgeMs ?? this.o.hedgeMs ?? 1_500;
    const timeoutMs = o.timeoutMs ?? this.o.timeoutMs ?? 5_000;
    const a = new AbortController();
    const first = this.fetchOne(method, body, a.signal, timeoutMs);
    if (!(hedgeMs > 0)) return first;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), hedgeMs)));
    const early = await Promise.race([first.then((r) => r, () => 'failed' as const), late]);
    clearTimeout(timer);
    if (early !== 'late') return early === 'failed' ? first : early;
    const b = new AbortController();
    const second = this.fetchOne(method, body, b.signal, timeoutMs);
    const tagged = [first.then((r) => ({ r, loser: b })), second.then((r) => ({ r, loser: a }))];
    const win = await Promise.any(tagged).catch(() => undefined);
    if (!win) return first;
    win.loser.abort();
    // a loser that had already answered: free its body
    void Promise.allSettled(tagged).then((xs) => xs.forEach((x) => x.status === 'fulfilled' && x.value.r !== win.r && x.value.r.body?.cancel().catch(() => undefined)));
    return win.r;
  }

  async call<T>(method: string, params: unknown[], o: CallOptions = {}): Promise<T> {
    const [minB, maxB] = this.o.backoffMs ?? [1_000, 10_000];
    const maxRetries = o.maxRetries ?? this.o.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.send(method, JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }), o);
      } catch (e) {
        this.counts.errors++;
        this.o.hooks?.error?.(method);
        if (attempt >= maxRetries) throw e;
        await this.clock.sleep(250 * (attempt + 1));
        continue;
      }
      if (res.status === 429) {
        this.counts.rateLimited++;
        this.o.hooks?.rateLimited?.();
        const retryAfter = Number(res.headers.get('retry-after'));
        this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + Math.max(this.backoff, retryAfter > 0 ? retryAfter * 1000 : 0));
        this.backoff = Math.min(this.backoff * 2, maxB);
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= maxRetries) throw new RpcHttpError(429, `${method}: HTTP 429 (rate limited)`);
        continue;
      }
      if (!res.ok) {
        this.counts.errors++;
        this.o.hooks?.error?.(method);
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= maxRetries || res.status < 500) throw new RpcHttpError(res.status, `${method}: HTTP ${res.status}`);
        await this.clock.sleep(250 * (attempt + 1));
        continue;
      }
      const j = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      this.backoff = minB;
      if (j.error) {
        this.counts.errors++;
        this.o.hooks?.error?.(method);
        throw new Error(`${method}: ${j.error.message} (${j.error.code})`);
      }
      return j.result as T;
    }
  }
}

// ---------------------------------------------------------------- the mirror

/** A mirrored mainnet print: re-postable Full, with where it came from and when it was ready. */
export interface MirroredPrint extends SignedPrint {
  asset: AssetSymbol;
  /** The mainnet transaction that posted this update to the push account. */
  signature: string;
  slot: bigint;
  /** The mainnet push account. */
  account: Address;
  /** When the account's new publish_time was first seen (ms). */
  detectedMs: number;
  /** When the signed payload was assembled and its Merkle path checked: postable from then (ms). */
  postableMs: number;
  /** The first print seen of this asset (already on the account at start): left out of the latency stats. */
  initial?: boolean;
}

/** The interface the pusher and the keepers take: the mirror itself, or the local relay's client. */
export interface MirrorSource {
  onPrint(cb: (p: MirroredPrint) => void): () => void;
  /** One read now (the `once` commands): the newly mirrored prints. */
  pollOnce(): Promise<MirroredPrint[]>;
  /** Watches until `signal` aborts. */
  run(signal: AbortSignal): Promise<void>;
  latest(asset: AssetSymbol): MirroredPrint | undefined;
  stats(): MirrorStats;
}

export type MirrorLog = (level: 'debug' | 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;

export interface MirrorOptions {
  assets: AssetSymbol[];
  /** Mainnet RPC (`MAINNET_RPC_URL`, default the public endpoint). */
  rpcUrl: string;
  /** Mainnet websocket (`MAINNET_WS_URL`): push-account changes arrive ~0.5 s sooner and polls drop to `wsPollMs`. */
  wsUrl?: string;
  /** Account poll interval without a healthy websocket (default 1,000 ms). */
  pollMs?: number;
  /** Safety poll interval while the websocket delivers (default 5,000 ms). */
  wsPollMs?: number;
  maxRps?: number;
  burst?: number;
  hooks?: RpcHooks;
  /** Push program and shard (default the Pro push oracle, shard 0). */
  pushProgram?: Address;
  shard?: number;
}

export interface Summary {
  n: number;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

export function summarize(xs: readonly number[]): Summary {
  if (!xs.length) return { n: 0, p50: null, p90: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(f * s.length) - 1))];
  return { n: s.length, p50: q(0.5), p90: q(0.9), max: s[s.length - 1] };
}

export interface MirrorStats {
  sinceMs: number;
  source: 'mainnet' | 'relay';
  requests: Record<string, number>;
  totalRequests: number;
  requestsPerMin: number;
  rateLimited: number;
  rpcErrors: number;
  prints: Partial<Record<AssetSymbol, number>>;
  failed: number;
  /** mainnet publish_time → postable, ms. */
  latencyMs: Summary;
  /** mainnet publish_time → change seen, ms. */
  detectMs: Summary;
  websocket: boolean;
}

/** Derives a push-feed account `[shard u16 LE, feed_id]` (NOTES.md §1.2). */
export async function mirrorFeedAccount(feedIdHex: string, pushProgram: Address = PYTH_PUSH_ORACLE_PRO, shard = 0): Promise<Address> {
  const s = new Uint8Array(2);
  new DataView(s.buffer).setUint16(0, shard, true);
  const [a] = await getProgramDerivedAddress({ programAddress: pushProgram, seeds: [s, hexToBytes(feedIdHex)] });
  return a;
}

/** A Map that forgets its oldest entries beyond `cap`. */
class Bounded<K, V> extends Map<K, V> {
  constructor(private readonly cap: number) {
    super();
  }
  override set(k: K, v: V): this {
    if (!this.has(k) && this.size >= this.cap) this.delete(this.keys().next().value as K);
    return super.set(k, v);
  }
}

interface AccountChange {
  asset: AssetSymbol;
  address: Address;
  publishTime: bigint;
  postedSlot: bigint;
  detectedMs: number;
  via: 'poll' | 'ws';
  initial: boolean;
}

interface SigInfo {
  signature: string;
  slot: number;
  err: unknown;
}

type WsLike = { send(d: string): void; close(): void; onopen: unknown; onmessage: unknown; onclose: unknown; onerror: unknown };

/** The mainnet watcher (see the file header). */
export class PrintMirror implements MirrorSource {
  readonly rpc: GentleRpc;
  private addrs?: { asset: AssetSymbol; address: Address }[];
  private readonly seen = new Map<AssetSymbol, bigint>();
  private readonly done = new Bounded<string, true>(2_048);
  private readonly txs = new Bounded<string, Promise<ParsedPostTx | undefined>>(128);
  private readonly chunks = new Bounded<string, Map<number, Uint8Array>>(128);
  private readonly vaas = new Bounded<string, Uint8Array>(128);
  private readonly vaaLookups = new Map<string, Promise<Uint8Array | undefined>>();
  /** Posting-transaction searches in flight, by posted slot (another asset's post of the same round may carry the VAA). */
  private readonly finding = new Map<Promise<unknown>, bigint>();
  private readonly listeners = new Set<(p: MirroredPrint) => void>();
  private readonly latestBy = new Map<AssetSymbol, MirroredPrint>();
  private readonly counts = { prints: {} as Partial<Record<AssetSymbol, number>>, failed: 0, latency: [] as number[], detect: [] as number[] };
  private wsOpen = false;
  private lastWsMs = 0;
  private readonly sinceMs: number;

  constructor(
    private readonly o: MirrorOptions,
    private readonly log: MirrorLog = () => undefined,
    deps: { fetch?: typeof fetch; clock?: Clock; WebSocket?: new (url: string) => WsLike } = {},
  ) {
    this.clock = deps.clock ?? realClock;
    this.WS = deps.WebSocket ?? (globalThis as unknown as { WebSocket?: new (url: string) => WsLike }).WebSocket;
    // a round is ~5 requests (a poll, then a signature list and a transaction per asset): let it start at once
    this.rpc = new GentleRpc({ url: o.rpcUrl, maxRps: o.maxRps, burst: o.burst ?? 5, hooks: o.hooks }, deps.fetch, this.clock);
    this.sinceMs = this.clock.now();
  }
  private readonly clock: Clock;
  private readonly WS?: new (url: string) => WsLike;

  onPrint(cb: (p: MirroredPrint) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  latest(asset: AssetSymbol): MirroredPrint | undefined {
    return this.latestBy.get(asset);
  }

  stats(): MirrorStats {
    const mins = Math.max(1 / 60, (this.clock.now() - this.sinceMs) / 60_000);
    return {
      sinceMs: this.sinceMs,
      source: 'mainnet',
      requests: { ...this.rpc.counts.requests },
      totalRequests: this.rpc.counts.total,
      requestsPerMin: Math.round((this.rpc.counts.total / mins) * 10) / 10,
      rateLimited: this.rpc.counts.rateLimited,
      rpcErrors: this.rpc.counts.errors,
      prints: { ...this.counts.prints },
      failed: this.counts.failed,
      latencyMs: summarize(this.counts.latency),
      detectMs: summarize(this.counts.detect),
      websocket: this.wsHealthy(),
    };
  }

  async accounts(): Promise<{ asset: AssetSymbol; address: Address }[]> {
    if (!this.addrs) {
      const out = [];
      for (const asset of this.o.assets) out.push({ asset, address: await mirrorFeedAccount(FEED_IDS[asset], this.o.pushProgram, this.o.shard) });
      this.addrs = out;
    }
    return this.addrs;
  }

  /** A push account's content: a new publish_time becomes a change to resolve. */
  ingest(asset: AssetSymbol, address: Address, data: Uint8Array, via: 'poll' | 'ws'): AccountChange | undefined {
    let u: ReturnType<typeof decodePriceUpdateV2>;
    try {
      u = decodePriceUpdateV2(data);
    } catch {
      return undefined;
    }
    if (u.verificationLevel.kind !== 'Full' || u.message.feedId !== FEED_IDS[asset]) return undefined;
    const prev = this.seen.get(asset);
    if (prev !== undefined && u.message.publishTime <= prev) return undefined;
    this.seen.set(asset, u.message.publishTime);
    return { asset, address, publishTime: u.message.publishTime, postedSlot: u.postedSlot, detectedMs: this.clock.now(), via, initial: prev === undefined };
  }

  async pollOnce(): Promise<MirroredPrint[]> {
    return this.resolveAll(await this.readAccounts());
  }

  /** One `getMultipleAccounts` of the push accounts: the new publish times. */
  private async readAccounts(): Promise<AccountChange[]> {
    const list = await this.accounts();
    // a poll is cheap and the next is a second away: never wait long on one (a round missed while a poll hangs is a gap)
    const r = await this.rpc.call<{ value: ({ data: [string, string] } | null)[] }>('getMultipleAccounts', [list.map((x) => x.address), { encoding: 'base64', commitment: 'confirmed' }], { timeoutMs: 2_500, maxRetries: 0, hedgeMs: 1_000 });
    const changes: AccountChange[] = [];
    r.value.forEach((v, i) => {
      if (!v) return;
      const c = this.ingest(list[i].asset, list[i].address, new Uint8Array(Buffer.from(v.data[0], 'base64')), 'poll');
      if (c) changes.push(c);
    });
    return changes;
  }

  private async resolveAll(changes: AccountChange[]): Promise<MirroredPrint[]> {
    const out = await Promise.all(
      changes.map((c) =>
        this.resolve(c).catch((e) => {
          this.counts.failed++;
          this.log('warn', 'mirror: could not resolve a print', { asset: c.asset, publishTime: Number(c.publishTime), error: e instanceof Error ? e.message : String(e) });
          return undefined;
        }),
      ),
    );
    return out.filter((p): p is MirroredPrint => Boolean(p));
  }

  /** The parsed transaction (cached; a fresh confirmed transaction can read back null for a moment). */
  private tx(signature: string): Promise<ParsedPostTx | undefined> {
    let p = this.txs.get(signature);
    if (!p) {
      p = (async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await this.clock.sleep(400);
          const t = await this.rpc.call<JsonPostTransaction | null>('getTransaction', [signature, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
          if (!t) continue;
          const parsed = parsePostTransaction(t, signature);
          for (const [acc, m] of parsed.chunks) {
            let all = this.chunks.get(acc);
            if (!all) this.chunks.set(acc, (all = new Map()));
            for (const [off, c] of m) all.set(off, c);
            const vaa = assembleVaa(all);
            if (vaa) this.vaas.set(acc, vaa);
          }
          return parsed;
        }
        return undefined;
      })();
      this.txs.set(signature, p);
      p.then((r) => r ?? this.txs.delete(signature)).catch(() => this.txs.delete(signature));
    }
    return p;
  }

  /** The VAA an EncodedVaa account held: from transactions already read, else from the account's own history. */
  private async vaaFor(encodedVaa: Address, slot: bigint): Promise<Uint8Array | undefined> {
    if (this.vaas.has(encodedVaa)) return this.vaas.get(encodedVaa);
    // the same round's other posts (searched in parallel for the other assets) usually carry it; never wait on another round
    await Promise.allSettled([...this.finding].filter(([, s]) => s === slot).map(([p]) => p));
    if (this.vaas.has(encodedVaa)) return this.vaas.get(encodedVaa);
    let p = this.vaaLookups.get(encodedVaa);
    if (!p) {
      p = (async () => {
        const sigs = await this.rpc.call<SigInfo[]>('getSignaturesForAddress', [encodedVaa, { limit: 10, commitment: 'confirmed' }]);
        // oldest first: the account's creation and the verifying write come before the posts
        for (const s of [...sigs].reverse()) {
          if (s.err) continue;
          await this.tx(s.signature);
          if (this.vaas.has(encodedVaa)) return this.vaas.get(encodedVaa);
        }
        return undefined;
      })().finally(() => this.vaaLookups.delete(encodedVaa));
      this.vaaLookups.set(encodedVaa, p);
    }
    return p;
  }

  /** The transaction that posted this change to the push account (a signature list at its posted slot, then the transaction). */
  private async findPost(c: AccountChange): Promise<{ u: PostedUpdate; tx: ParsedPostTx } | undefined> {
    const feed = FEED_IDS[c.asset];
    let found: { u: PostedUpdate; tx: ParsedPostTx } | undefined;
    for (let attempt = 0; attempt < 3 && !found; attempt++) {
      if (attempt) await this.clock.sleep(500);
      // SOL's push account is read by many swaps: its post can sit below a dozen newer readers
      const sigs = await this.rpc.call<SigInfo[]>('getSignaturesForAddress', [c.address, { limit: 20, commitment: 'confirmed' }]);
      const at = sigs.filter((s) => !s.err && BigInt(s.slot) === c.postedSlot);
      for (const s of at) {
        const t = await this.tx(s.signature);
        const u = t?.updates.find((x) => x.parsed.feedId === feed && x.parsed.publishTime === c.publishTime);
        if (t && u) {
          found = { u, tx: t };
          break;
        }
      }
      // the account already moved on and its post fell out of the window: a newer print supersedes this one
      if (!found && !at.length && sigs.length && sigs.every((s) => BigInt(s.slot) > c.postedSlot)) break;
    }
    return found;
  }

  /** Finds the signed payload of one account change and emits it. */
  async resolve(c: AccountChange): Promise<MirroredPrint | undefined> {
    const key = `${c.asset}:${c.publishTime}`;
    if (this.done.has(key)) return undefined;
    this.done.set(key, true);
    const search = this.findPost(c);
    this.finding.set(search, c.postedSlot);
    const found = await search.finally(() => this.finding.delete(search));
    if (!found) throw new Error(`no posting transaction found at slot ${c.postedSlot}`);
    const { u, tx } = found;
    const vaa = u.vaa ?? (u.encodedVaa ? await this.vaaFor(u.encodedVaa, c.postedSlot) : undefined);
    if (!vaa) throw new Error(`no VAA for EncodedVaa ${u.encodedVaa ?? '?'} (tx ${tx.signature})`);
    const print: MirroredPrint = { vaa, message: u.message, proof: u.proof, parsed: u.parsed, asset: c.asset, signature: tx.signature, slot: tx.slot, account: c.address, detectedMs: c.detectedMs, postableMs: 0, initial: c.initial || undefined };
    if (!printConsistent(print)) throw new Error(`the message does not hash to the VAA's Merkle root (tx ${tx.signature})`);
    print.postableMs = this.clock.now();
    this.emit(print);
    return print;
  }

  private emit(p: MirroredPrint): void {
    const publishMs = Number(p.parsed.publishTime) * 1000;
    this.counts.prints[p.asset] = (this.counts.prints[p.asset] ?? 0) + 1;
    if (!p.initial) {
      for (const [arr, v] of [
        [this.counts.latency, p.postableMs - publishMs],
        [this.counts.detect, p.detectedMs - publishMs],
      ] as const) {
        arr.push(v);
        if (arr.length > 20_000) arr.shift();
      }
    }
    const cur = this.latestBy.get(p.asset);
    if (!cur || p.parsed.publishTime > cur.parsed.publishTime) this.latestBy.set(p.asset, p);
    this.log('debug', 'mirror: print', { asset: p.asset, publishTime: Number(p.parsed.publishTime), latencyMs: p.postableMs - publishMs, signature: p.signature });
    for (const l of this.listeners) {
      try {
        l(p);
      } catch (e) {
        this.log('warn', 'mirror: a listener failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  private wsHealthy(): boolean {
    return this.wsOpen && this.clock.now() - this.lastWsMs < 15_000;
  }

  /** Polls (every `pollMs`, or `wsPollMs` while the websocket delivers) and listens, until `signal` aborts. */
  async run(signal: AbortSignal): Promise<void> {
    const loops = [this.pollLoop(signal)];
    if (this.o.wsUrl) loops.push(this.wsLoop(signal));
    await Promise.all(loops);
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.clock.now();
      try {
        // detection keeps its own pace: a slow resolution (a slow RPC answer) must not delay the next read
        const changes = await this.readAccounts();
        if (changes.length) void this.resolveAll(changes);
      } catch (e) {
        this.log('warn', 'mirror: poll failed', { error: e instanceof Error ? e.message : String(e) });
      }
      const every = this.wsHealthy() ? (this.o.wsPollMs ?? 5_000) : (this.o.pollMs ?? 1_000);
      await this.clock.sleep(Math.max(50, every - (this.clock.now() - t0)), signal);
    }
  }

  private async wsLoop(signal: AbortSignal): Promise<void> {
    let backoff = 1_000;
    while (!signal.aborted) {
      const t0 = this.clock.now();
      try {
        await this.wsSession(signal);
      } catch (e) {
        this.log('warn', 'mirror: websocket failed', { error: e instanceof Error ? e.message : String(e) });
      }
      this.wsOpen = false;
      if (signal.aborted) return;
      if (this.clock.now() - t0 > 60_000) backoff = 1_000;
      await this.clock.sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private async wsSession(signal: AbortSignal): Promise<void> {
    if (!this.WS) throw new Error('no WebSocket in this runtime');
    const list = await this.accounts();
    const ws = new this.WS(this.o.wsUrl!);
    const subs = new Map<number, { asset: AssetSymbol; address: Address }>();
    await new Promise<void>((resolve) => {
      let watchdog: ReturnType<typeof setInterval> | undefined;
      const finish = () => {
        if (watchdog) clearInterval(watchdog);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => ws.close();
      signal.addEventListener('abort', onAbort, { once: true });
      ws.onopen = () => {
        this.lastWsMs = this.clock.now();
        list.forEach((x, i) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'accountSubscribe', params: [x.address, { encoding: 'base64', commitment: 'confirmed' }] })));
        // the feeds update every ~5 s: a silent socket is a dead one
        watchdog = setInterval(() => {
          if (this.clock.now() - this.lastWsMs > 20_000) ws.close();
        }, 5_000);
      };
      ws.onmessage = (ev: { data: unknown }) => {
        let j: { id?: number; result?: unknown; method?: string; params?: { subscription: number; result: { value: { data: [string, string] } | null } } };
        try {
          j = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (typeof j.id === 'number' && typeof j.result === 'number') {
          const x = list[j.id - 1];
          if (x) subs.set(j.result, x);
          this.wsOpen = subs.size === list.length;
          if (this.wsOpen) this.log('info', 'mirror: websocket subscribed', { accounts: list.length });
          return;
        }
        if (j.method !== 'accountNotification' || !j.params) return;
        const x = subs.get(j.params.subscription);
        const v = j.params.result?.value;
        if (!x || !v) return;
        this.lastWsMs = this.clock.now();
        const c = this.ingest(x.asset, x.address, new Uint8Array(Buffer.from(v.data[0], 'base64')), 'ws');
        if (c) void this.resolveAll([c]);
      };
      ws.onerror = () => undefined;
      ws.onclose = (ev: { code?: number; reason?: string }) => {
        this.log('info', 'mirror: websocket closed', { code: ev?.code, reason: ev?.reason || undefined, silentS: Math.round((this.clock.now() - this.lastWsMs) / 1000) });
        finish();
      };
    });
  }
}
