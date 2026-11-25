/**
 * Pyth Hermes client (REST + SSE) with an optional API key.
 *
 * Routes (spikes/oracles/NOTES.md §3; open-source Hermes `apps/hermes/server/src/api.rs`):
 * `/v2/updates/price/latest`, `/v2/updates/price/{publish_time}` (first update at or after t),
 * `/v2/updates/price/stream` (server-sent events). Since the 2026 router migration Hermes
 * needs a key, sent as `Authorization: Bearer <key>` (NOTES §3); without one it answers 401
 * (fixtures/hermes_unauthenticated_probe.txt) and callers should fall back to the ledger
 * scrape (./scrape.ts). The key comes from `HERMES_API_KEY` when not passed; keep it
 * server-side (never ship it in a browser bundle).
 *
 * Only the signed `binary` part of a response is trusted: it is parsed into
 * VAA + Merkle updates that the receiver verifies on-chain.
 */
import { type SignedPrint, parseAccumulatorUpdate } from './wire.js';

export const HERMES_URL = 'https://hermes.pyth.network';

export class HermesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface HermesOptions {
  baseUrl?: string;
  /** Defaults to `process.env.HERMES_API_KEY` (Node); optional. */
  apiKey?: string;
  fetch?: typeof fetch;
}

interface HermesUpdate {
  binary: { encoding: 'base64' | 'hex'; data: string[] };
}

function decodeBinary(b: HermesUpdate['binary']): Uint8Array[] {
  return b.data.map((s) =>
    b.encoding === 'hex' ? Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16)) : Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
  );
}

function envKey(): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return p?.env?.HERMES_API_KEY || undefined;
}

export class HermesClient {
  private readonly base: string;
  private readonly key?: string;
  private readonly f: typeof fetch;

  constructor(o: HermesOptions = {}) {
    this.base = (o.baseUrl ?? HERMES_URL).replace(/\/$/, '');
    this.key = o.apiKey ?? envKey();
    this.f = o.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get hasKey(): boolean {
    return Boolean(this.key);
  }

  private url(path: string, ids: string[], extra: Record<string, string> = {}): string {
    const q = ids.map((id) => `ids[]=${encodeURIComponent(id.replace(/^0x/, ''))}`);
    for (const [k, v] of Object.entries({ encoding: 'base64', parsed: 'false', ...extra })) q.push(`${k}=${encodeURIComponent(v)}`);
    return `${this.base}${path}?${q.join('&')}`;
  }

  private headers(accept = 'application/json'): Record<string, string> {
    return this.key ? { accept, authorization: `Bearer ${this.key}` } : { accept };
  }

  private async getUpdate(url: string): Promise<SignedPrint[]> {
    const res = await this.f(url, { headers: this.headers() });
    if (!res.ok) throw new HermesError(res.status, `Hermes ${res.status}${res.status === 401 ? ' (API key required: set HERMES_API_KEY, or use the ledger scrape fallback)' : ''}`);
    const body = (await res.json()) as HermesUpdate;
    return decodeBinary(body.binary).flatMap(parseAccumulatorUpdate);
  }

  /** The latest signed prints for `feedIds` (hex). */
  latest(feedIds: string[]): Promise<SignedPrint[]> {
    return this.getUpdate(this.url('/v2/updates/price/latest', feedIds));
  }

  /** The first signed prints at or after `publishTime` (checkpoints, vol-sampler grid points). */
  at(feedIds: string[], publishTime: bigint | number): Promise<SignedPrint[]> {
    return this.getUpdate(this.url(`/v2/updates/price/${publishTime}`, feedIds));
  }

  /**
   * Streams signed prints over SSE until `signal` aborts. Uses fetch streaming
   * (not EventSource) so the Authorization header can be sent.
   */
  async stream(feedIds: string[], onPrints: (p: SignedPrint[]) => void, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const res = await this.f(this.url('/v2/updates/price/stream', feedIds), { headers: this.headers('text/event-stream'), signal: opts.signal });
    if (!res.ok || !res.body) throw new HermesError(res.status, `Hermes stream ${res.status}`);
    await readSse(res.body, (data) => {
      const u = JSON.parse(data) as HermesUpdate;
      onPrints(decodeBinary(u.binary).flatMap(parseAccumulatorUpdate));
    });
  }
}

/** Minimal SSE reader: calls `onData` with each event's joined `data:` lines. */
export async function readSse(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data) onData(data);
    }
  }
}
