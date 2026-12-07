// `airbag devnet pusher --source mirror` (src/devnet/pusher.ts runMirrorPusher) and the
// measurement's arithmetic (src/devnet/mirror-measure.ts), on the real mainnet round the
// keepers' mirror tests use (keepers/archivist-prover/test/fixtures/mirror).
import { readFileSync, readdirSync } from 'node:fs';
import { generateKeyPairSigner } from '@solana/kit';
import { FEED_IDS } from '@airbag/sdk';
import { type MirrorSource, type MirroredPrint, PrintMirror, assembleVaa, parsePostTransaction } from '@airbag/archivist-prover/kit';
import { describe, expect, it } from 'vitest';

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDotenv, writeDevnetEnv } from '../src/devnet/envfile.js';
import { gapCount, timeOver } from '../src/devnet/mirror-measure.js';
import { type MirrorPushRecord, mirrorEnv, runMirrorPusher } from '../src/devnet/pusher.js';

const FX = new URL('../../keepers/archivist-prover/test/fixtures/mirror/', import.meta.url);
const TXS = Object.fromEntries(
  readdirSync(FX)
    .filter((f) => f.startsWith('tx_'))
    .map((f) => [f.slice(3, -5), JSON.parse(readFileSync(new URL(f, FX), 'utf8'))]),
);
const sig = (p: string) => Object.keys(TXS).find((s) => s.startsWith(p))!;
const PUB = 1_796_584_160n;

function prints(): Record<'BTC' | 'SOL', MirroredPrint> {
  const chunks = new Map<number, Uint8Array>();
  for (const s of [sig('mGEgUXV8'), sig('Sj9ivUnQ')]) for (const m of parsePostTransaction(TXS[s], s).chunks.values()) for (const [k, v] of m) chunks.set(k, v);
  const vaa = assembleVaa(chunks)!;
  const one = (asset: 'BTC' | 'SOL', s: string): MirroredPrint => {
    const u = parsePostTransaction(TXS[s], s).updates.find((x) => x.parsed.feedId === FEED_IDS[asset])!;
    return { vaa, message: u.message, proof: u.proof, parsed: u.parsed, asset, signature: s, slot: 478_294_291n, account: u.priceAccount!, detectedMs: Number(PUB) * 1000 + 1_800, postableMs: Number(PUB) * 1000 + 2_600 };
  };
  return { BTC: one('BTC', sig('QToTkbEB')), SOL: one('SOL', sig('mGEgUXV8')) };
}
/** The same signed print presented as a later publish time (ordering tests only). */
const later = (p: MirroredPrint, dt: bigint): MirroredPrint => ({ ...p, parsed: { ...p.parsed, publishTime: p.parsed.publishTime + dt } });

function source() {
  const ls = new Set<(p: MirroredPrint) => void>();
  const s: MirrorSource & { emit(p: MirroredPrint): void } = {
    onPrint: (cb) => (ls.add(cb), () => ls.delete(cb)),
    pollOnce: async () => [],
    run: (signal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true }))),
    latest: () => undefined,
    stats: () => new PrintMirror({ assets: ['BTC'], rpcUrl: 'http://unused' }).stats(),
    emit: (p) => ls.forEach((l) => l(p)),
  };
  return s;
}

function chain(o: { hold?: Promise<void> } = {}) {
  const sent: { base64: string; signature: string }[] = [];
  return {
    sent,
    chain: {
      latestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111' as never, lastValidBlockHeight: 1_000n }),
      send: async (wire: { base64: string; signature: string }) => {
        sent.push(wire);
        await o.hold;
        return { signature: wire.signature, ok: true };
      },
    } as never,
  };
}

const contains = (hay: Uint8Array, needle: Uint8Array) => Buffer.from(hay).indexOf(Buffer.from(needle)) >= 0;

describe('runMirrorPusher', () => {
  it('with noConfirm, sends each post once without the confirmation poll (AIRBAG_PUSHER_NO_CONFIRM, 2026-12-07)', async () => {
    const { BTC, SOL } = prints();
    const src = source();
    const confirmed: string[] = [];
    const fired: string[] = [];
    const c = {
      latestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111' as never, lastValidBlockHeight: 1_000n }),
      send: async (w: { signature: string }) => (confirmed.push(w.signature), { signature: w.signature, ok: true }),
      sendNoConfirm: async (w: { signature: string }) => (fired.push(w.signature), { signature: w.signature, ok: true }),
    } as never;
    const payer = await generateKeyPairSigner();
    const accounts = { BTC: await generateKeyPairSigner(), SOL: await generateKeyPairSigner() };
    const run = runMirrorPusher({ chain: c, mirror: src, payer, accounts, dryRun: false, posts: 1, log: () => undefined, noConfirm: true });
    src.emit(BTC);
    src.emit(SOL);
    const out = await run;
    expect(fired).toHaveLength(2);
    expect(confirmed).toHaveLength(0);
    expect(out.every((r) => r.ok && r.ageAtLandMs === undefined)).toBe(true);
    // without the flag the same chain confirms each post
    const src2 = source();
    const run2 = runMirrorPusher({ chain: c, mirror: src2, payer, accounts, dryRun: false, posts: 1, log: () => undefined });
    src2.emit(BTC);
    src2.emit(SOL);
    await run2;
    expect(confirmed).toHaveLength(2);
    expect(fired).toHaveLength(2);
  });

  it('posts each mirrored print once per asset as post_update_atomic carrying its signed payload, timed from the publish time', async () => {
    const { BTC, SOL } = prints();
    const src = source();
    const { chain: c, sent } = chain();
    const payer = await generateKeyPairSigner();
    const accounts = { BTC: await generateKeyPairSigner(), SOL: await generateKeyPairSigner() };
    let t = Number(PUB) * 1000 + 2_700;
    const recs: MirrorPushRecord[] = [];
    const run = runMirrorPusher({ chain: c, mirror: src, payer, accounts, dryRun: false, posts: 1, log: () => undefined, onRecord: (r) => recs.push(r), now: () => (t += 100) });
    src.emit(BTC);
    src.emit(BTC); // a duplicate: never posted twice
    src.emit(SOL);
    const out = await run;
    expect(out.map((r) => r.asset).sort()).toEqual(['BTC', 'SOL']);
    expect(sent).toHaveLength(2);
    for (const [i, r] of out.entries()) {
      const p = r.asset === 'BTC' ? BTC : SOL;
      expect(r.ok).toBe(true);
      expect(r.publishTime).toBe(PUB);
      expect(r.mainnetSignature).toBe(p.signature);
      expect(r.latencyMs).toBe(2_600);
      expect(r.detectMs).toBe(1_800);
      expect(r.ageAtSendMs).toBeGreaterThan(2_700);
      expect(r.ageAtLandMs!).toBeGreaterThan(r.ageAtSendMs);
      expect(r.account).toBe(accounts[r.asset as 'BTC' | 'SOL'].address);
      const wire = new Uint8Array(Buffer.from(sent[i].base64, 'base64'));
      const q = r.asset === 'BTC' ? BTC : SOL;
      expect(contains(wire, q.vaa) && contains(wire, q.message)).toBe(true);
    }
    expect(recs).toHaveLength(2);
  });

  it('keeps one post in flight per asset: the newest waiting print goes next, an older one never overwrites a newer', async () => {
    const { BTC } = prints();
    const src = source();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { chain: c, sent } = chain({ hold });
    const ac = new AbortController();
    const recs: MirrorPushRecord[] = [];
    const run = runMirrorPusher({ chain: c, mirror: src, payer: await generateKeyPairSigner(), accounts: { BTC: await generateKeyPairSigner() }, dryRun: false, signal: ac.signal, log: () => undefined, onRecord: (r) => recs.push(r) });
    src.emit(BTC); // in flight (held)
    await new Promise((r) => setTimeout(r, 20));
    src.emit(later(BTC, 5n));
    src.emit(later(BTC, 10n)); // replaces +5 s while waiting
    src.emit(later(BTC, 5n)); // older than the waiting one: ignored
    expect(sent).toHaveLength(1);
    release();
    for (let i = 0; i < 50 && recs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    src.emit(later(BTC, 5n)); // older than what landed: never posted
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await run;
    expect(recs.map((r) => r.publishTime)).toEqual([PUB, PUB + 10n]);
  });

  it('dry run plans without sending', async () => {
    const { SOL } = prints();
    const src = source();
    const { chain: c, sent } = chain();
    const lines: string[] = [];
    const run = runMirrorPusher({ chain: c, mirror: src, payer: await generateKeyPairSigner(), accounts: { SOL: await generateKeyPairSigner() }, dryRun: true, posts: 1, log: (m) => lines.push(m) });
    src.emit(SOL);
    const out = await run;
    expect(sent).toHaveLength(0);
    expect(out).toHaveLength(1);
    expect(lines).toContain('plan post_update_atomic');
  });

  it('reads MAINNET_RPC_URL, MAINNET_WS_URL and the poll settings like the keepers', () => {
    expect(mirrorEnv({})).toEqual({ rpcUrl: 'https://api.mainnet-beta.solana.com', wsUrl: undefined, pollMs: 1_000, maxRps: 3 });
    expect(mirrorEnv({ MAINNET_RPC_URL: 'https://x', MAINNET_WS_URL: 'wss://x', AIRBAG_MIRROR_POLL_MS: '500', AIRBAG_MIRROR_MAX_RPS: '2' })).toEqual({ rpcUrl: 'https://x', wsUrl: 'wss://x', pollMs: 500, maxRps: 2 });
  });
});

describe('the devnet env file', () => {
  it('offers the mirror settings commented out, and keeps values an operator set', () => {
    const d = mkdtempSync(join(tmpdir(), 'airbag-mirror-env-'));
    const f = join(d, '.env.devnet');
    const o = { keysDir: join(d, 'keys'), manifestPath: join(d, 'devnet.json'), rpcUrl: 'https://api.devnet.solana.com' };
    writeDevnetEnv(f, o);
    expect(readDotenv(f).AIRBAG_PRINT_SOURCE).toBeUndefined();
    expect(readFileSync(f, 'utf8')).toMatch(/^# AIRBAG_PRINT_SOURCE=mirror$/m);
    writeFileSync(f, readFileSync(f, 'utf8') + 'AIRBAG_PRINT_SOURCE=mirror\nAIRBAG_MIRROR_URL=http://127.0.0.1:8789\n');
    writeDevnetEnv(f, o);
    const env = readDotenv(f);
    expect(env.AIRBAG_PRINT_SOURCE).toBe('mirror');
    expect(env.AIRBAG_MIRROR_URL).toBe('http://127.0.0.1:8789');
    expect(readFileSync(f, 'utf8').match(/^AIRBAG_PRINT_SOURCE=/gm)).toHaveLength(1);
  });
});

describe('mirror-measure arithmetic', () => {
  const rec = (pub: number, landAge: number, ok = true): MirrorPushRecord =>
    ({ asset: 'BTC', account: 'x', publishTime: BigInt(pub), signature: 's', ok, size: 0, ms: 0, mainnetSignature: 'm', latencyMs: 0, ageAtSendMs: 0, detectMs: 0, ageAtLandMs: ok ? landAge : undefined }) as MirrorPushRecord;

  it('share of the time the account held a print older than the bound', () => {
    // prints every 5 s landing 3.5 s after publish: the account ages 3.5 → 8.5 s, over 8 s for 0.5 of every 5 s
    const rs = [0, 5, 10, 15, 20].map((p) => rec(1_000 + p, 3_500));
    expect(timeOver(rs, 8).over).toBe(0.1);
    expect(timeOver(rs, 6).over).toBe(0.5);
    // a missed update doubles the wait: 10 s between landings, over 8 s for 5.5 of them
    const gap = [0, 5, 15, 20].map((p) => rec(1_000 + p, 3_500));
    expect(timeOver(gap, 8).over).toBeCloseTo((0.5 + 5.5 + 0.5) / 20, 4);
    expect(gapCount(gap)).toBe(1);
    expect(gapCount(rs)).toBe(0);
    expect(timeOver([rec(1_000, 3_000, false)], 8)).toEqual({ over: 0, totalMs: 0 });
  });
});
