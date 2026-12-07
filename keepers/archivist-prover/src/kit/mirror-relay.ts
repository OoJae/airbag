/**
 * The mirror's local relay: one process reads mainnet (the devnet pusher, `airbag devnet
 * pusher --source mirror`, serves it on 127.0.0.1:8789 by default) and the keepers on the
 * same machine subscribe to it (`AIRBAG_MIRROR_URL=http://127.0.0.1:8789`) instead of each
 * polling the public mainnet RPC themselves (three readers would triple the load the RPC
 * rate-limits).
 *
 *   GET /v1/mirror/stream   Server-Sent Events: the latest print per asset, then every new one
 *   GET /v1/mirror/latest   the latest print per asset (JSON)
 *   GET /v1/mirror/stats    the mirror's request and latency counters (JSON)
 *
 * The payloads are the signed bytes (hex); a subscriber trusts nothing else: the receiver
 * verifies the VAA when the print is posted, `printConsistent` re-checks the Merkle path on
 * arrival, and the signed message's feed id must be the labelled asset's (`FEED_IDS`), as the
 * direct mirror requires of the push account it reads.
 */
import { type Server, createServer } from 'node:http';
import type { Address } from '@solana/kit';
import { type AssetSymbol, FEED_IDS, bytesToHex, hexToBytes, parsePriceFeedMessage } from '@airbag/sdk';

import { type Clock, type MirrorLog, type MirrorSource, type MirrorStats, type MirroredPrint, printConsistent, realClock, summarize } from './mirror.js';

export interface WirePrint {
  asset: AssetSymbol;
  vaa: string;
  message: string;
  proof: string[];
  signature: string;
  slot: string;
  account: string;
  detectedMs: number;
  postableMs: number;
  initial?: boolean;
}

export function toWire(p: MirroredPrint): WirePrint {
  return { asset: p.asset, vaa: bytesToHex(p.vaa), message: bytesToHex(p.message), proof: p.proof.map(bytesToHex), signature: p.signature, slot: String(p.slot), account: p.account, detectedMs: p.detectedMs, postableMs: p.postableMs, initial: p.initial };
}

export function fromWire(w: WirePrint): MirroredPrint {
  const message = hexToBytes(w.message);
  return { asset: w.asset, vaa: hexToBytes(w.vaa), message, proof: w.proof.map(hexToBytes), parsed: parsePriceFeedMessage(message), signature: w.signature, slot: BigInt(w.slot), account: w.account as Address, detectedMs: w.detectedMs, postableMs: w.postableMs, initial: w.initial };
}

/** Serves `source` on host:port until the returned server is closed. */
export function serveMirror(source: MirrorSource, o: { host: string; port: number; assets: AssetSymbol[] }, log: MirrorLog = () => undefined): Promise<Server> {
  const clients = new Set<import('node:http').ServerResponse>();
  source.onPrint((p) => {
    const line = `data: ${JSON.stringify(toWire(p))}\n\n`;
    for (const c of clients) c.write(line);
  });
  const latest = () => o.assets.map((a) => source.latest(a)).filter((p): p is MirroredPrint => Boolean(p));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://relay');
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === '/v1/mirror/latest') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(latest().map(toWire)));
      return;
    }
    if (url.pathname === '/v1/mirror/stats') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(source.stats()));
      return;
    }
    if (url.pathname === '/v1/mirror/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const p of latest()) res.write(`data: ${JSON.stringify(toWire(p))}\n\n`);
      clients.add(res);
      const hb = setInterval(() => res.write(': hb\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(hb);
        clients.delete(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => {
      log('info', 'mirror relay listening', { url: `http://${o.host}:${o.port}/v1/mirror/stream` });
      resolve(server);
    });
  });
}

/** A `MirrorSource` that subscribes to a relay (`AIRBAG_MIRROR_URL`). */
export class RelayMirror implements MirrorSource {
  private readonly listeners = new Set<(p: MirroredPrint) => void>();
  private readonly latestBy = new Map<AssetSymbol, MirroredPrint>();
  private readonly seen = new Set<string>();
  private readonly counts = { prints: {} as Partial<Record<AssetSymbol, number>>, failed: 0, latency: [] as number[], detect: [] as number[], requests: 0 };
  private readonly sinceMs: number;
  private connected = false;

  constructor(
    private readonly baseUrl: string,
    private readonly assets: AssetSymbol[],
    private readonly log: MirrorLog = () => undefined,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly clock: Clock = realClock,
  ) {
    this.sinceMs = clock.now();
  }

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
      source: 'relay',
      requests: { relay: this.counts.requests },
      totalRequests: this.counts.requests,
      requestsPerMin: Math.round((this.counts.requests / mins) * 10) / 10,
      rateLimited: 0,
      rpcErrors: 0,
      prints: { ...this.counts.prints },
      failed: this.counts.failed,
      latencyMs: summarize(this.counts.latency),
      detectMs: summarize(this.counts.detect),
      websocket: this.connected,
    };
  }

  /** Takes one wire print: checked (Merkle path, feed id of its asset), de-duplicated by (asset, publish_time), emitted. */
  accept(w: WirePrint): MirroredPrint | undefined {
    if (!this.assets.includes(w.asset)) return undefined;
    let p: MirroredPrint;
    try {
      p = fromWire(w);
    } catch {
      this.counts.failed++;
      return undefined;
    }
    if (!printConsistent(p)) {
      this.counts.failed++;
      this.log('warn', 'mirror relay: a print does not hash to its VAA root; dropped', { asset: w.asset, signature: w.signature });
      return undefined;
    }
    // the label is the relay's word; the signed message's feed id is not (mirror.ts takes only FEED_IDS[asset] too)
    if (p.parsed.feedId !== FEED_IDS[p.asset]) {
      this.counts.failed++;
      this.log('warn', 'mirror relay: a print whose feed id is not its asset’s; dropped', { asset: w.asset, feedId: p.parsed.feedId, signature: w.signature });
      return undefined;
    }
    const key = `${p.asset}:${p.parsed.publishTime}`;
    if (this.seen.has(key)) return undefined;
    this.seen.add(key);
    if (this.seen.size > 4_096) this.seen.delete(this.seen.values().next().value as string);
    this.counts.prints[p.asset] = (this.counts.prints[p.asset] ?? 0) + 1;
    if (!w.initial) {
      this.counts.latency.push(p.postableMs - Number(p.parsed.publishTime) * 1000);
      this.counts.detect.push(p.detectedMs - Number(p.parsed.publishTime) * 1000);
    }
    for (const a of [this.counts.latency, this.counts.detect]) if (a.length > 20_000) a.shift();
    const cur = this.latestBy.get(p.asset);
    if (!cur || p.parsed.publishTime > cur.parsed.publishTime) this.latestBy.set(p.asset, p);
    for (const l of this.listeners) {
      try {
        l(p);
      } catch (e) {
        this.log('warn', 'mirror relay: a listener failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
    return p;
  }

  async pollOnce(): Promise<MirroredPrint[]> {
    this.counts.requests++;
    const r = await this.fetchFn(`${this.baseUrl}/v1/mirror/latest`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`mirror relay: HTTP ${r.status}`);
    return ((await r.json()) as WirePrint[]).map((w) => this.accept(w)).filter((p): p is MirroredPrint => Boolean(p));
  }

  async run(signal: AbortSignal): Promise<void> {
    let backoff = 1_000;
    while (!signal.aborted) {
      try {
        this.counts.requests++;
        const r = await this.fetchFn(`${this.baseUrl}/v1/mirror/stream`, { signal });
        if (!r.ok || !r.body) throw new Error(`mirror relay: HTTP ${r.status}`);
        this.connected = true;
        backoff = 1_000;
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const ev = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = ev
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('');
            if (!data) continue;
            try {
              this.accept(JSON.parse(data) as WirePrint);
            } catch {
              this.counts.failed++;
            }
          }
        }
      } catch (e) {
        if (signal.aborted) break;
        this.log('warn', 'mirror relay: stream failed', { url: this.baseUrl, error: e instanceof Error ? e.message : String(e) });
      }
      this.connected = false;
      if (signal.aborted) break;
      await this.clock.sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}
