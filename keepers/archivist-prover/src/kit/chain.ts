/**
 * The keepers' view of a cluster. Everything a keeper reads or sends goes through
 * `Chain`, so the same keeper code runs on an RPC node (`RpcChain`: localnet,
 * devnet, mainnet), on the VM suite's LiteSVM deployment (test/support/vmChain.ts)
 * and on an in-memory mock (unit tests).
 */
import {
  type Address,
  type Base58EncodedBytes,
  type Base64EncodedWireTransaction,
  type Signature,
  address,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  getBase58Decoder,
} from '@solana/kit';
import type { Lifetime, SignedWire } from '@airbag/sdk';
import { budgetedTransport, rpcBudgetFromEnv } from './rpcbudget.js';

/** Clock sysvar (solana-clock `Clock`; @solana/sysvars 8.6 `getSysvarClockDecoder`: slot, epoch_start_timestamp, epoch, leader_schedule_epoch, unix_timestamp). */
export const SYSVAR_CLOCK = address('SysvarC1ock11111111111111111111111111111111');
export const CLOCK_UNIX_TIMESTAMP_OFFSET = 32;
/**
 * SlotHashes sysvar: u64 count, then (u64 slot, [u8; 32] hash) newest first, at most
 * 512 entries (`MAX_ENTRIES`). A deactivated lookup table can be closed only once its
 * deactivation slot has left this list (kit/closeout.ts).
 */
export const SYSVAR_SLOT_HASHES = address('SysvarS1otHashes111111111111111111111111111');
export const SLOT_HASHES_MAX_ENTRIES = 512;

/** The slots listed in a SlotHashes sysvar image, newest first. */
export function decodeSlotHashes(data: Uint8Array): bigint[] {
  if (data.length < 8) return [];
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = Number(v.getBigUint64(0, true));
  const out: bigint[] = [];
  for (let i = 0; i < n && 8 + i * 40 + 8 <= data.length; i++) out.push(v.getBigUint64(8 + i * 40, true));
  return out;
}

/** A SlotHashes image for `slots` (newest first); tests and mocks. */
export function encodeSlotHashes(slots: bigint[]): Uint8Array {
  const out = new Uint8Array(8 + slots.length * 40);
  const v = new DataView(out.buffer);
  v.setBigUint64(0, BigInt(slots.length), true);
  slots.forEach((s, i) => v.setBigUint64(8 + i * 40, s, true));
  return out;
}

export interface AccountInfo {
  address: Address;
  exists: boolean;
  data: Uint8Array;
  owner?: Address;
  lamports?: bigint;
}

export interface GpaFilter {
  memcmp?: { offset: number; bytes: Uint8Array };
  dataSize?: number;
}

export interface SendOptions {
  /** Skip the RPC's preflight simulation (never by default: a failed preflight costs no fee). */
  skipPreflight?: boolean;
  /** Give up confirming after this many ms (default: until the blockhash expires). */
  timeoutMs?: number;
  /** The message lifetime's last valid block height (confirmation stops after it). */
  lastValidBlockHeight?: bigint;
}

export interface SendResult {
  signature: string;
  ok: boolean;
  /** Transaction error as text. */
  err?: string;
  /** Anchor/program custom error code of the failing instruction (from the logs). */
  customCode?: number;
  /** The program that failed (from the logs). */
  failedProgram?: string;
  logs?: string[];
  cu?: number;
  /** Lamports charged (`meta.fee`), when the backend reports it. */
  fee?: bigint;
  slot?: bigint;
  /** `getTransaction(json)`-shaped record, when the backend has it (VM, simulation). */
  tx?: unknown;
}

export interface Chain {
  readonly kind: 'rpc' | 'vm' | 'mock';
  getAccounts(addrs: Address[]): Promise<AccountInfo[]>;
  getProgramAccounts(program: Address, filters: GpaFilter[]): Promise<AccountInfo[]>;
  /** The cluster clock (Clock sysvar `unix_timestamp`): every on-chain gate uses it. */
  now(): Promise<bigint>;
  slot(): Promise<bigint>;
  /**
   * A slot already in the SlotHashes sysvar of the bank that will run the
   * transaction (lookup-table creation). The confirmed tip is refused by preflight
   * ("N is not a recent slot", seen on solana-test-validator); finalized is safe.
   */
  recentSlot?(): Promise<bigint>;
  /**
   * The slot a new lookup table is derived from (`CreateLookupTable.recent_slot`): it must be in the
   * SlotHashes of whichever node simulates and runs the transaction. Defaults to `recentSlot`.
   */
  altSlot?(): Promise<bigint>;
  latestBlockhash(): Promise<Lifetime>;
  /** Sends a signed transaction and waits for confirmation (or failure). */
  send(wire: SignedWire, opts?: SendOptions): Promise<SendResult>;
  simulate?(wire: SignedWire): Promise<SendResult>;
  genesisHash?(): Promise<string>;
  balance(addr: Address): Promise<bigint>;
  /** Backends that can install a lookup table directly (the VM bridge); RPC backends create it with transactions. */
  createAltDirect?(label: string, addresses: Address[]): Promise<Address>;
}

/** Last "custom program error: 0x…" in the logs, and the program that failed. */
export function parseFailure(logs: readonly string[] | undefined): { customCode?: number; failedProgram?: string } {
  if (!logs) return {};
  let customCode: number | undefined;
  let failedProgram: string | undefined;
  for (const l of logs) {
    const m = /^Program (\S+) failed: custom program error: 0x([0-9a-fA-F]+)/.exec(l);
    if (m) {
      failedProgram = m[1];
      customCode = parseInt(m[2], 16);
      continue;
    }
    const a = /Error Number: (\d+)/.exec(l);
    if (a && customCode === undefined) customCode = Number(a[1]);
    const f = /^Program (\S+) failed/.exec(l);
    if (f && !failedProgram) failedProgram = f[1];
  }
  return { customCode, failedProgram };
}

function b64(s: string): Uint8Array {
  return Uint8Array.from(Buffer.from(s, 'base64'));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resend an unconfirmed transaction this often until its blockhash expires. */
export const REBROADCAST_MS = 2_000;

function jsonish(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
}

/** True when `data` passes every filter (the RPC's own getProgramAccounts semantics). */
export function matchesGpaFilters(data: Uint8Array, filters: GpaFilter[]): boolean {
  for (const f of filters) {
    if (f.memcmp) {
      const { offset, bytes } = f.memcmp;
      if (data.length < offset + bytes.length) return false;
      for (let i = 0; i < bytes.length; i++) if (data[offset + i] !== bytes[i]) return false;
    } else if (f.dataSize !== undefined && data.length !== f.dataSize) return false;
  }
  return true;
}

/** Positive integer from the environment, else `dflt`. */
function envMs(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

/**
 * A JSON-RPC node (Kit 8.6 `createSolanaRpc`).
 *
 * For a shared public RPC (docs/DEVNET.md §9.1, 2026-12-07), all optional and unset by default:
 * - `AIRBAG_RPC_LIMITS` / `AIRBAG_RPC_WINDOW_MS`: per-method call budgets (kit/rpcbudget.ts);
 * - `AIRBAG_GPA_REFRESH_MS`: a getProgramAccounts result is re-scanned at most this often; in
 *   between, the same accounts are re-read with getMultipleAccounts and re-filtered locally (an
 *   account created since the last scan appears at the next one);
 * - `AIRBAG_CONFIRM_POLL_MS` (default 400): the getSignatureStatuses poll while confirming;
 * - `AIRBAG_TX_META=0`: no getTransaction after a successful send (logs, CU and fee then fall
 *   back to the sender's estimates); a failed one is still read for its logs.
 */
export class RpcChain implements Chain {
  readonly kind = 'rpc' as const;
  readonly rpc: ReturnType<typeof createSolanaRpc>;
  private readonly gpaRefreshMs = envMs('AIRBAG_GPA_REFRESH_MS', 0);
  private readonly confirmPollMs = envMs('AIRBAG_CONFIRM_POLL_MS', 400);
  private readonly txMetaOnSuccess = process.env.AIRBAG_TX_META !== '0';
  private readonly gpaCache = new Map<string, { at: number; addresses: Address[] }>();

  constructor(
    readonly url: string,
    private readonly commitment: 'processed' | 'confirmed' | 'finalized' = 'confirmed',
  ) {
    const budget = rpcBudgetFromEnv();
    this.rpc = budget ? (createSolanaRpcFromTransport(budgetedTransport(url, budget)) as unknown as ReturnType<typeof createSolanaRpc>) : createSolanaRpc(url);
  }

  async getAccounts(addrs: Address[]): Promise<AccountInfo[]> {
    const out: AccountInfo[] = [];
    for (let i = 0; i < addrs.length; i += 100) {
      const part = addrs.slice(i, i + 100);
      const r = await this.rpc.getMultipleAccounts(part, { encoding: 'base64', commitment: this.commitment }).send();
      r.value.forEach((a, j) => {
        out.push(
          a
            ? { address: part[j], exists: true, data: b64(a.data[0]), owner: a.owner, lamports: BigInt(a.lamports) }
            : { address: part[j], exists: false, data: new Uint8Array() },
        );
      });
    }
    return out;
  }

  async getProgramAccounts(program: Address, filters: GpaFilter[]): Promise<AccountInfo[]> {
    if (this.gpaRefreshMs > 0) {
      const key = program + JSON.stringify(filters.map((x) => (x.memcmp ? [x.memcmp.offset, Buffer.from(x.memcmp.bytes).toString('hex')] : [x.dataSize])));
      const c = this.gpaCache.get(key);
      if (c && Date.now() - c.at < this.gpaRefreshMs) {
        const accs = c.addresses.length ? await this.getAccounts(c.addresses) : [];
        return accs.filter((a) => a.exists && a.owner === program && matchesGpaFilters(a.data, filters));
      }
      const fresh = await this.scanProgramAccounts(program, filters);
      this.gpaCache.set(key, { at: Date.now(), addresses: fresh.map((a) => a.address) });
      return fresh;
    }
    return this.scanProgramAccounts(program, filters);
  }

  private async scanProgramAccounts(program: Address, filters: GpaFilter[]): Promise<AccountInfo[]> {
    const b58 = getBase58Decoder();
    const f = filters.map((x) =>
      x.memcmp
        ? { memcmp: { offset: BigInt(x.memcmp.offset), bytes: b58.decode(x.memcmp.bytes) as Base58EncodedBytes, encoding: 'base58' as const } }
        : { dataSize: BigInt(x.dataSize ?? 0) },
    );
    const r = (await this.rpc
      .getProgramAccounts(program, { encoding: 'base64', commitment: this.commitment, filters: f as never })
      .send()) as unknown as { pubkey: Address; account: { data: [string, string]; owner: Address; lamports: bigint } }[];
    return r.map((x) => ({ address: x.pubkey, exists: true, data: b64(x.account.data[0]), owner: x.account.owner, lamports: BigInt(x.account.lamports) }));
  }

  async now(): Promise<bigint> {
    const [c] = await this.getAccounts([SYSVAR_CLOCK]);
    if (!c.exists) throw new Error('clock sysvar missing');
    return new DataView(c.data.buffer, c.data.byteOffset).getBigInt64(CLOCK_UNIX_TIMESTAMP_OFFSET, true);
  }

  async slot(): Promise<bigint> {
    return BigInt(await this.rpc.getSlot({ commitment: this.commitment }).send());
  }

  /**
   * A rooted block 16–48 slots behind the finalized tip. A load-balanced public RPC can answer
   * getSlot from one node and simulate on another a few slots behind, which refuses the tip as
   * "N is not a recent slot" (devnet, 2026-12-07); SlotHashes holds 512 slots, so this is safe.
   * A skipped slot is never in SlotHashes, hence getBlocks rather than plain arithmetic.
   */
  async altSlot(): Promise<bigint> {
    const tip = await this.recentSlot();
    if (tip < 64n) return tip;
    try {
      const blocks = await this.rpc.getBlocks(tip - 48n, tip - 16n, { commitment: 'finalized' }).send();
      if (blocks.length) return BigInt(blocks[blocks.length - 1]);
    } catch {
      /* fall back to the tip */
    }
    return tip;
  }

  async recentSlot(): Promise<bigint> {
    return BigInt(await this.rpc.getSlot({ commitment: 'finalized' }).send());
  }

  async latestBlockhash(): Promise<Lifetime> {
    const { value } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    return { blockhash: value.blockhash, lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
  }

  async genesisHash(): Promise<string> {
    return String(await this.rpc.getGenesisHash().send());
  }

  async balance(addr: Address): Promise<bigint> {
    return BigInt((await this.rpc.getBalance(addr, { commitment: this.commitment }).send()).value);
  }

  async simulate(wire: SignedWire): Promise<SendResult> {
    const r = await this.rpc
      .simulateTransaction(wire.base64 as Base64EncodedWireTransaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: this.commitment })
      .send();
    const logs = (r.value.logs ?? []) as string[];
    return { signature: wire.signature, ok: !r.value.err, err: r.value.err ? jsonish(r.value.err) : undefined, logs, cu: r.value.unitsConsumed === undefined ? undefined : Number(r.value.unitsConsumed), ...parseFailure(logs) };
  }

  async send(wire: SignedWire, opts: SendOptions = {}): Promise<SendResult> {
    const signature = wire.signature;
    try {
      await this.rpc
        .sendTransaction(wire.base64 as Base64EncodedWireTransaction, { encoding: 'base64', skipPreflight: opts.skipPreflight ?? false, preflightCommitment: this.commitment, maxRetries: 3n })
        .send();
    } catch (e) {
      // Preflight failure: SolanaError with the simulation (logs, unitsConsumed) as context.
      const ctx = (e as { context?: { logs?: string[]; unitsConsumed?: bigint } }).context;
      const logs = ctx?.logs ?? [];
      // the transaction error (blockhash not found, already processed, …) is the cause; preflight logs are empty then
      const cause = (e as { cause?: unknown }).cause;
      const why = cause instanceof Error ? `: ${cause.message}` : '';
      return { signature, ok: false, err: (e instanceof Error ? e.message : String(e)) + why, logs, cu: ctx?.unitsConsumed === undefined ? undefined : Number(ctx.unitsConsumed), ...parseFailure(logs) };
    }
    const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
    // Rebroadcast until it lands or the blockhash expires: the RPC's own retries
    // (maxRetries 3, ~2 s apart) can all miss, and the transaction is then simply
    // gone. Seen on solana-test-validator (docs/QA-p1.md: a create_rung + seed_rung
    // and a claim_residuals each waited out the 90 s deadline); public mainnet RPC
    // drops far more. Same signed bytes, so a resend can never double-execute.
    let lastSend = Date.now();
    for (;;) {
      const st = await this.rpc.getSignatureStatuses([signature as Signature]).send();
      const s = st.value[0];
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
        const meta = s.err || this.txMetaOnSuccess ? await this.txMeta(signature) : {};
        if (s.err) return { signature, ok: false, err: jsonish(s.err), slot: BigInt(s.slot), ...meta, ...parseFailure(meta.logs) };
        return { signature, ok: true, slot: BigInt(s.slot), ...meta };
      }
      const height = BigInt(await this.rpc.getBlockHeight({ commitment: this.commitment }).send());
      if ((opts.lastValidBlockHeight !== undefined && height > opts.lastValidBlockHeight) || Date.now() > deadline) return { signature, ok: false, err: 'blockhash expired before confirmation' };
      if (!s && Date.now() - lastSend >= REBROADCAST_MS) {
        lastSend = Date.now();
        await this.rpc
          .sendTransaction(wire.base64 as Base64EncodedWireTransaction, { encoding: 'base64', skipPreflight: true, maxRetries: 0n })
          .send()
          .catch(() => undefined);
      }
      await sleep(this.confirmPollMs);
    }
  }

  /**
   * One `sendTransaction` (no preflight, the RPC's own retries), without waiting for the outcome: for a
   * sender that does not need it, like the devnet pusher, whose next print replaces this one ~5 s later.
   * It spares a shared public RPC the confirmation poll (getSignatureStatuses: 10 per 10 s per IP).
   */
  async sendNoConfirm(wire: SignedWire): Promise<SendResult> {
    try {
      await this.rpc.sendTransaction(wire.base64 as Base64EncodedWireTransaction, { encoding: 'base64', skipPreflight: true, maxRetries: 2n }).send();
      return { signature: wire.signature, ok: true };
    } catch (e) {
      return { signature: wire.signature, ok: false, err: e instanceof Error ? e.message : String(e) };
    }
  }

  private async txMeta(signature: string): Promise<{ logs?: string[]; cu?: number; fee?: bigint }> {
    try {
      const t = await this.rpc
        .getTransaction(signature as Signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' })
        .send();
      return {
        logs: (t?.meta?.logMessages ?? undefined) as string[] | undefined,
        cu: t?.meta?.computeUnitsConsumed === undefined ? undefined : Number(t.meta.computeUnitsConsumed),
        fee: t?.meta?.fee === undefined ? undefined : BigInt(t.meta.fee),
      };
    } catch {
      return {};
    }
  }
}
