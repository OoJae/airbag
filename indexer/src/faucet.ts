/**
 * The devnet test-token faucet behind `POST /v1/devnet/faucet` (api.ts): creates the
 * wallet's dUSDC account (idempotent) and mints a fixed grant to it, signed by the
 * mint authority (the devnet admin key, `AIRBAG_FAUCET_KEYPAIR`). Served only when the
 * indexer runs with AIRBAG_CLUSTER=devnet and a faucet key; the RPC's genesis must be
 * devnet (or, for the local rehearsal, not a public cluster) and the key must be the
 * mint's authority, else the route answers 503.
 *
 * Limits (persisted in the indexer's SQLite `meta`, so a restart keeps them): one grant
 * per wallet per 24 h, `perIpMax` per IP per 24 h, `globalPerHour` in all (each grant to
 * a new wallet costs the admin 0.00204 SOL of ATA rent).
 *
 * The public devnet RPC limits each IP (10 getSignatureStatuses per 10 s, shared with the
 * keepers on the same host), so a 429 or a 5xx is waited out, never a failed grant: calls
 * retry with back-off, the confirmation is polled every 2 s, and a transaction that was
 * sent but not yet seen confirmed after ~20 s (the proxy in front answers within 30 s)
 * returns its signature with `confirmed: false` and keeps the wallet's slot. Devnet,
 * 7 Dec 2026: polling every 0.5 s through a 429 turned every browser grant into a 502.
 */
import { readFileSync } from 'node:fs';
import { AccountRole, type Address, type Instruction, createKeyPairSignerFromBytes, createSolanaRpc, getAddressEncoder, isAddress, type KeyPairSigner } from '@solana/kit';
import { ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, USDC_MINT, ata, signAndEncode, simpleTx } from '@airbag/sdk';

import type { Store } from './db.js';

export const GENESIS = { mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' } as const;

export interface FaucetConfig {
  /** Path of the mint authority's Solana CLI keypair (keys/devnet/admin.json). */
  keypair?: string;
  /** Grant per request, whole dUSDC (≤ 1,000). */
  amountUsd: number;
  perWalletS: number;
  perIpMax: number;
  perIpWindowS: number;
  globalPerHour: number;
  /** Take the client IP from X-Forwarded-For (only behind a proxy you run). */
  trustProxy: boolean;
}

export const DEFAULT_FAUCET: FaucetConfig = { amountUsd: 250, perWalletS: 86_400, perIpMax: 5, perIpWindowS: 86_400, globalPerHour: 60, trustProxy: false };

/** A transient RPC answer worth waiting out: HTTP 429 (the per-IP limit) or a 5xx. */
export function transientRpcError(e: unknown): boolean {
  const status = (e as { context?: { statusCode?: unknown } } | null)?.context?.statusCode;
  return typeof status === 'number' && (status === 429 || (status >= 500 && status <= 504));
}

/** `f()`, retried with exponential back-off while it fails transiently. */
export async function patiently<T>(f: () => Promise<T>, sleep: (ms: number) => Promise<void>, tries = 4, baseMs = 1_500): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i + 1 >= tries || !transientRpcError(e)) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
}

export class FaucetError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Ledger {
  wallets: Record<string, number>;
  ips: Record<string, number[]>;
  recent: number[];
}

/** The rate-limit decision alone (pure; `now` in seconds). */
export function checkLimits(l: Ledger, c: FaucetConfig, wallet: string, ip: string, now: number): string | null {
  const w = l.wallets[wallet];
  if (w !== undefined && now - w < c.perWalletS) return `this wallet got test tokens ${Math.round((now - w) / 60)} min ago; one grant per ${c.perWalletS / 3_600} h`;
  if ((l.ips[ip] ?? []).filter((t) => now - t < c.perIpWindowS).length >= c.perIpMax) return `at most ${c.perIpMax} grants per address per ${c.perIpWindowS / 3_600} h`;
  if (l.recent.filter((t) => now - t < 3_600).length >= c.globalPerHour) return 'the faucet is busy; try again within the hour';
  return null;
}

/** Associated Token Account `CreateIdempotent` (instruction 1). */
async function createAtaIx(payer: KeyPairSigner, owner: Address, mint: Address): Promise<Instruction> {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer } as never,
      { address: await ata(owner, mint), role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(1),
  };
}

/** SPL Token `MintTo` (instruction 7). */
async function mintToIx(mint: Address, owner: Address, authority: KeyPairSigner, amount: bigint): Promise<Instruction> {
  const data = new Uint8Array(9);
  data[0] = 7;
  new DataView(data.buffer).setBigUint64(1, amount, true);
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [
      { address: mint, role: AccountRole.WRITABLE },
      { address: await ata(owner, mint), role: AccountRole.WRITABLE },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority } as never,
    ],
    data,
  };
}

export class DevnetFaucet {
  private signer?: KeyPairSigner;
  private ready?: Promise<void>;
  private readonly rpc;

  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly o: {
      rpcUrl: string;
      mint: Address;
      store: Store;
      cfg: FaucetConfig;
      now?: () => number;
      /** Tests: a stand-in RPC and clock. */
      rpc?: ReturnType<typeof createSolanaRpc>;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    if (!o.cfg.keypair) throw new Error('faucet: no keypair');
    if (o.mint === USDC_MINT) throw new Error('faucet: the collateral is mainnet USDC; the faucet mints the devnet test token only');
    if (!(o.cfg.amountUsd > 0 && o.cfg.amountUsd <= 1_000)) throw new Error('faucet: amount must be in (0, 1000]');
    this.rpc = o.rpc ?? createSolanaRpc(o.rpcUrl);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private now(): number {
    return this.o.now?.() ?? Math.floor(Date.now() / 1000);
  }

  /** Loads the key, then checks the cluster and that the key is the mint authority (once). */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      const raw = JSON.parse(readFileSync(this.o.cfg.keypair!, 'utf8')) as number[];
      this.signer = await createKeyPairSignerFromBytes(Uint8Array.from(raw));
      const g = String(await patiently(() => this.rpc.getGenesisHash().send(), this.sleep));
      if (g === GENESIS.mainnet || g === GENESIS.testnet) throw new FaucetError(503, 'faucet disabled: the RPC is not devnet');
      const acc = await patiently(() => this.rpc.getAccountInfo(this.o.mint, { encoding: 'base64' }).send(), this.sleep);
      if (!acc.value) throw new FaucetError(503, 'faucet disabled: the test mint does not exist');
      const d = Buffer.from(acc.value.data[0], 'base64');
      const authority = d.readUInt32LE(0) === 1 ? (d.subarray(4, 36) as unknown as Uint8Array) : null;
      const mine = getAddressEncoder().encode(this.signer.address) as Uint8Array;
      if (!authority || Buffer.compare(Buffer.from(authority), Buffer.from(mine)) !== 0) throw new FaucetError(503, 'faucet disabled: the faucet key is not the mint authority');
    })();
    this.ready.catch(() => (this.ready = undefined));
    return this.ready;
  }

  private ledger(): Ledger {
    try {
      return { wallets: {}, ips: {}, recent: [], ...(JSON.parse(this.o.store.meta('faucet_ledger') ?? '{}') as Partial<Ledger>) };
    } catch {
      return { wallets: {}, ips: {}, recent: [] };
    }
  }

  private save(l: Ledger, now: number) {
    const keep = Math.max(this.o.cfg.perWalletS, this.o.cfg.perIpWindowS, 3_600);
    for (const [w, t] of Object.entries(l.wallets)) if (now - t >= keep) delete l.wallets[w];
    for (const [ip, ts] of Object.entries(l.ips)) {
      l.ips[ip] = ts.filter((t) => now - t < keep);
      if (!l.ips[ip].length) delete l.ips[ip];
    }
    l.recent = l.recent.filter((t) => now - t < 3_600);
    this.o.store.setMeta('faucet_ledger', JSON.stringify(l));
  }

  async grant(wallet: string, ip: string): Promise<{ wallet: string; account: string; amount: string; signature: string; mint: string; confirmed: boolean }> {
    if (!isAddress(wallet)) throw new FaucetError(400, 'wallet must be a base58 public key');
    const now = this.now();
    const l = this.ledger();
    const refused = checkLimits(l, this.o.cfg, wallet, ip, now);
    if (refused) throw new FaucetError(429, refused);
    await this.init();
    // reserve the slot before sending, so concurrent requests cannot double-spend the limits
    l.wallets[wallet] = now;
    (l.ips[ip] ??= []).push(now);
    l.recent.push(now);
    this.save(l, now);
    const amount = BigInt(Math.round(this.o.cfg.amountUsd * 1e6));
    try {
      const s = this.signer!;
      const ixs = [await createAtaIx(s, wallet as Address, this.o.mint), await mintToIx(this.o.mint, wallet as Address, s, amount)];
      const { value: bh } = await patiently(() => this.rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(), this.sleep);
      const wire = await signAndEncode(simpleTx(s, ixs, 60_000, { lifetime: bh }));
      // a resend after a 429 is the same transaction (same signature): it cannot mint twice
      await patiently(() => this.rpc.sendTransaction(wire.base64 as never, { encoding: 'base64', preflightCommitment: 'confirmed' }).send(), this.sleep);
      const account = await ata(wallet as Address, this.o.mint);
      for (let i = 0; i < 10; i++) {
        await this.sleep(2_000);
        let st;
        try {
          st = (await this.rpc.getSignatureStatuses([wire.signature as never]).send()).value[0];
        } catch (e) {
          if (transientRpcError(e)) continue; // rate-limited: not yet known, not failed
          throw e;
        }
        if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
          return { wallet, account, amount: String(amount), signature: wire.signature, mint: this.o.mint, confirmed: true };
        }
      }
      // sent and not refused, but not seen confirmed yet (the RPC may be rate-limiting us): the
      // tokens almost surely land; keep the slot and give the wallet the signature to follow
      return { wallet, account, amount: String(amount), signature: wire.signature, mint: this.o.mint, confirmed: false };
    } catch (e) {
      // release the reservation: the wallet did not get its tokens
      const back = this.ledger();
      delete back.wallets[wallet];
      back.ips[ip] = (back.ips[ip] ?? []).filter((t) => t !== now);
      back.recent = back.recent.filter((t) => t !== now);
      this.save(back, now);
      if (e instanceof FaucetError) throw e;
      throw new FaucetError(502, `faucet transaction failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
