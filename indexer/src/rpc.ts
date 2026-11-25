/**
 * A small JSON-RPC client over fetch: one request at a time at a configured rate,
 * retries with exponential backoff on 429/5xx/network errors (honouring
 * Retry-After), and lossless parsing (integers beyond 2^53 stay exact strings).
 * Only read methods are implemented; the indexer never sends a transaction.
 */
import { parseLossless } from './json.js';
import type { AccountInfo, ChainSource, RpcTransaction, SignatureInfo } from './types.js';

export interface RpcStats {
  requests: Record<string, number>;
  errors: Record<string, number>;
  retries: number;
  lastError?: string;
}

export class RpcError extends Error {
  readonly method: string;
  readonly code: number | undefined;
  constructor(method: string, code: number | undefined, message: string) {
    super(`${method}: ${message}`);
    this.method = method;
    this.code = code;
  }
}

export interface HttpRpcOptions {
  url: string;
  commitment?: 'confirmed' | 'finalized';
  rps?: number;
  maxRetries?: number;
  maxSupportedTransactionVersion?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpRpc implements ChainSource {
  readonly stats: RpcStats = { requests: {}, errors: {}, retries: 0 };
  private nextAt = 0;
  private id = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private maxTxVersion: number;
  private readonly o: Required<Omit<HttpRpcOptions, 'fetch'>> & { fetch: typeof fetch };

  constructor(o: HttpRpcOptions) {
    this.o = {
      url: o.url,
      commitment: o.commitment ?? 'confirmed',
      rps: o.rps ?? 4,
      maxRetries: o.maxRetries ?? 6,
      maxSupportedTransactionVersion: o.maxSupportedTransactionVersion ?? 1,
      timeoutMs: o.timeoutMs ?? 30_000,
      fetch: o.fetch ?? fetch,
    };
    this.maxTxVersion = this.o.maxSupportedTransactionVersion;
  }

  /** Serialises calls so the rate limit holds across concurrent callers. */
  call<T>(method: string, params: unknown[]): Promise<T> {
    const run = this.queue.then(() => this.callNow<T>(method, params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async callNow<T>(method: string, params: unknown[]): Promise<T> {
    let attempt = 0;
    for (;;) {
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      this.nextAt = Date.now() + 1000 / this.o.rps;
      this.stats.requests[method] = (this.stats.requests[method] ?? 0) + 1;
      let retryAfterMs = 0;
      try {
        const res = await this.o.fetch(this.o.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
        if (res.status === 429 || res.status >= 500) {
          retryAfterMs = Number(res.headers.get('retry-after') ?? 0) * 1000;
          throw new RpcError(method, res.status, `HTTP ${res.status}`);
        }
        const body = parseLossless(await res.text()) as { result?: T; error?: { code: number; message: string } };
        if (body.error) {
          // -32005 node behind, -32004 block not available, -32007 slot skipped: transient
          const transient = [-32005, -32004, -32014, -32016].includes(body.error.code);
          const e = new RpcError(method, body.error.code, body.error.message);
          if (!transient) {
            this.stats.errors[method] = (this.stats.errors[method] ?? 0) + 1;
            this.stats.lastError = e.message;
            throw Object.assign(e, { fatal: true });
          }
          throw e;
        }
        return body.result as T;
      } catch (e) {
        if ((e as { fatal?: boolean }).fatal || attempt >= this.o.maxRetries) {
          if (!(e as { fatal?: boolean }).fatal) {
            this.stats.errors[method] = (this.stats.errors[method] ?? 0) + 1;
            this.stats.lastError = (e as Error).message;
          }
          throw e;
        }
        attempt++;
        this.stats.retries++;
        await sleep(Math.max(retryAfterMs, Math.min(30_000, 250 * 2 ** attempt)));
      }
    }
  }

  getSlot(): Promise<number> {
    return this.call<number>('getSlot', [{ commitment: this.o.commitment }]).then(Number);
  }

  async getSignaturesForAddress(address: string, o: { before?: string; until?: string; limit?: number }): Promise<SignatureInfo[]> {
    const cfg: Record<string, unknown> = { commitment: this.o.commitment, limit: o.limit ?? 100 };
    if (o.before) cfg.before = o.before;
    if (o.until) cfg.until = o.until;
    const r = await this.call<SignatureInfo[]>('getSignaturesForAddress', [address, cfg]);
    return r.map((s) => ({ ...s, slot: Number(s.slot) }));
  }

  async getTransaction(signature: string): Promise<RpcTransaction | null> {
    const req = (v: number) =>
      this.call<RpcTransaction | null>('getTransaction', [signature, { encoding: 'json', commitment: this.o.commitment, maxSupportedTransactionVersion: v }]);
    try {
      return await req(this.maxTxVersion);
    } catch (e) {
      // a node that predates v1 messages rejects maxSupportedTransactionVersion 1: fall back once and remember
      if (this.maxTxVersion > 0 && e instanceof RpcError && e.code === -32602) {
        this.maxTxVersion = 0;
        return req(0);
      }
      throw e;
    }
  }

  async getMultipleAccounts(addresses: string[]): Promise<{ slot: number; accounts: (AccountInfo | null)[] }> {
    const out: (AccountInfo | null)[] = [];
    let slot = 0;
    for (let i = 0; i < addresses.length; i += 100) {
      const part = addresses.slice(i, i + 100);
      const r = await this.call<{ context: { slot: number }; value: ({ owner: string; lamports: number; data: [string, string]; executable: boolean } | null)[] }>(
        'getMultipleAccounts',
        [part, { encoding: 'base64', commitment: this.o.commitment }],
      );
      slot = Math.max(slot, Number(r.context.slot));
      for (const a of r.value) out.push(a ? { owner: a.owner, lamports: Number(a.lamports), executable: a.executable, data: Uint8Array.from(Buffer.from(a.data[0], 'base64')) } : null);
    }
    return { slot, accounts: out };
  }
}
