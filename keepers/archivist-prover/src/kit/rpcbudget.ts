/**
 * Client-side request budgets for a shared public RPC (2026-12-07).
 *
 * The public devnet RPC limits each IP per 10 s window and per method. Its `x-ratelimit-*`
 * headers on 2026-12-07: getProgramAccounts, getSignaturesForAddress, getSignatureStatuses and
 * getTransaction 10; getAccountInfo and getMultipleAccounts 50; getLatestBlockhash 100; 250 calls
 * in all. Past a budget it answers HTTP 429 and keeps refusing that IP for ~10 s. The devnet
 * backend runs four services behind one IP (pusher, archivist, factory, indexer), which at the
 * keepers' default pace (a snapshot of 4–5 getProgramAccounts every 2 s, confirmations polled
 * every 400 ms) asked for ~45 getProgramAccounts per 10 s and kept the IP refused.
 *
 * Each process therefore takes a slice of every budget (`AIRBAG_RPC_LIMITS`), waits instead of
 * sending a call that would exceed its slice, and on a 429 pauses all its calls to that URL
 * before retrying. Unset, nothing changes: `RpcChain` uses Kit's default transport.
 *
 *   AIRBAG_RPC_LIMITS="getProgramAccounts=4,getSignatureStatuses=3,*=20"   calls per window, per method
 *   AIRBAG_RPC_WINDOW_MS=10000                                             the window (default 10 s)
 */
import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, createDefaultRpcTransport, isSolanaError } from '@solana/kit';

export interface RpcBudget {
  /** Calls per window, per method; `*` applies to every method not listed. A method with no entry and no `*` is unlimited. */
  limits: Record<string, number>;
  windowMs: number;
  /** Retries of a call answered 429 (each after a pause of every call to the URL). */
  retries429: number;
  /** First pause after a 429; doubles per retry, capped at `maxBackoffMs`. */
  backoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_RPC_WINDOW_MS = 10_000;

/** `method=n,method=n,*=n` → limits (calls per window). Empty or unset → undefined (no budget). */
export function parseRpcLimits(s: string | undefined): Record<string, number> | undefined {
  if (!s || !s.trim()) return undefined;
  const out: Record<string, number> = {};
  for (const part of s.split(',')) {
    if (!part.trim()) continue;
    const [k, v, extra] = part.split('=').map((x) => x.trim());
    const n = Number(v);
    if (!k || extra !== undefined || !Number.isInteger(n) || n <= 0) throw new Error(`AIRBAG_RPC_LIMITS: bad entry "${part.trim()}" (expected method=calls, calls a positive integer)`);
    out[k] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The budget from the environment, or undefined when `AIRBAG_RPC_LIMITS` is unset. */
export function rpcBudgetFromEnv(env: Record<string, string | undefined> = process.env): RpcBudget | undefined {
  const limits = parseRpcLimits(env.AIRBAG_RPC_LIMITS);
  if (!limits) return undefined;
  const windowMs = env.AIRBAG_RPC_WINDOW_MS ? Number(env.AIRBAG_RPC_WINDOW_MS) : DEFAULT_RPC_WINDOW_MS;
  if (!(windowMs >= 1000)) throw new Error('AIRBAG_RPC_WINDOW_MS must be at least 1000');
  return { limits, windowMs, retries429: 4, backoffMs: 2_000, maxBackoffMs: 12_000 };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Sliding-window counters per method, plus a pause every call waits out after a 429.
 * `take` is safe under concurrency: the check and the record run in one synchronous step.
 */
export class MethodBudget {
  private readonly calls = new Map<string, number[]>();
  private pausedUntil = 0;

  constructor(
    readonly budget: RpcBudget,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {}

  limitOf(method: string): number | undefined {
    return this.budget.limits[method] ?? this.budget.limits['*'];
  }

  /** Milliseconds until one more `method` call fits (0: it fits now). Records nothing. */
  delay(method: string): number {
    const t = this.now();
    if (t < this.pausedUntil) return this.pausedUntil - t;
    const limit = this.limitOf(method);
    if (limit === undefined) return 0;
    const q = this.calls.get(method) ?? [];
    while (q.length && t - q[0] >= this.budget.windowMs) q.shift();
    this.calls.set(method, q);
    return q.length < limit ? 0 : q[0] + this.budget.windowMs - t + 1;
  }

  /** Waits until a `method` call fits, then records it. */
  async take(method: string): Promise<void> {
    for (;;) {
      const d = this.delay(method);
      if (d <= 0) {
        if (this.limitOf(method) !== undefined) this.calls.get(method)!.push(this.now());
        return;
      }
      await this.wait(d);
    }
  }

  /** After a 429: every call to this URL waits `ms`. */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
  }

  /** Calls recorded in the current window, per method (metrics, tests). */
  inWindow(): Record<string, number> {
    const t = this.now();
    const out: Record<string, number> = {};
    for (const [m, q] of this.calls) out[m] = q.filter((x) => t - x < this.budget.windowMs).length;
    return out;
  }
}

/** One budget per URL per process: every `RpcChain` on the same URL shares it. */
const shared = new Map<string, MethodBudget>();

export function budgetFor(url: string, budget: RpcBudget): MethodBudget {
  let b = shared.get(url);
  if (!b) {
    b = new MethodBudget(budget);
    shared.set(url, b);
  }
  return b;
}

function is429(e: unknown): boolean {
  return isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) && e.context.statusCode === 429;
}

function methodOf(payload: unknown): string {
  if (Array.isArray(payload)) return 'batch';
  const m = (payload as { method?: unknown } | null)?.method;
  return typeof m === 'string' ? m : 'unknown';
}

/** 429s seen per method since the last warning; one stderr line at most every 30 s (a budget set too loose shows up here). */
const seen429 = new Map<string, number>();
let lastWarn = 0;
function note429(method: string): void {
  seen429.set(method, (seen429.get(method) ?? 0) + 1);
  if (Date.now() - lastWarn < 30_000) return;
  lastWarn = Date.now();
  process.stderr.write(`[rpc-budget] HTTP 429 (paused and retried): ${[...seen429].map(([m, n]) => `${m}×${n}`).join(', ')}\n`);
  seen429.clear();
}

/** Requests sent per method; one stderr line a minute when `AIRBAG_RPC_STATS=1` (what a budget actually spends). */
const sentPerMin = new Map<string, number>();
let statsAt = Date.now();
function noteSent(method: string): void {
  if (process.env.AIRBAG_RPC_STATS !== '1') return;
  sentPerMin.set(method, (sentPerMin.get(method) ?? 0) + 1);
  if (Date.now() - statsAt < 60_000) return;
  const total = [...sentPerMin.values()].reduce((a, b) => a + b, 0);
  process.stderr.write(`[rpc-budget] sent in ${Math.round((Date.now() - statsAt) / 1000)} s: ${total} (${[...sentPerMin].sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m}×${n}`).join(', ')})\n`);
  sentPerMin.clear();
  statsAt = Date.now();
}

/** Kit's default HTTP transport behind the URL's budget, with pause-and-retry on 429. */
export function budgetedTransport(url: string, budget: RpcBudget): ReturnType<typeof createDefaultRpcTransport> {
  const base = createDefaultRpcTransport({ url });
  const b = budgetFor(url, budget);
  const transport = async (config: Parameters<typeof base>[0]) => {
    const method = methodOf(config.payload);
    for (let attempt = 0; ; attempt++) {
      await b.take(method);
      noteSent(method);
      try {
        return await base(config);
      } catch (e) {
        if (!is429(e) || attempt >= budget.retries429) throw e;
        note429(method);
        b.pause(Math.min(budget.maxBackoffMs, budget.backoffMs * 2 ** attempt));
      }
    }
  };
  return transport as ReturnType<typeof createDefaultRpcTransport>;
}
