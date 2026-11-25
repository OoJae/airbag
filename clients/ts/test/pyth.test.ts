// Pyth: PriceUpdateV2 decoding on 12 mainnet accounts, the post_update_atomic
// builder against the mainnet transaction the archived BTC payload came from
// (t1LDvJFt…), the ledger-scrape fallback on that same transaction, and the
// Hermes client (REST + SSE, optional key) on a mocked transport.
import { readFileSync, readdirSync } from 'node:fs';
import { type Address, createNoopSigner, getBase58Encoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import {
  FEED_IDS,
  HermesClient,
  HermesError,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  type SignedPrint,
  decodePriceUpdateV2,
  encodeAccumulatorUpdate,
  encodePostUpdateAtomicData,
  encodePriceUpdateV2,
  extractPrints,
  hexToBytes,
  latestSignedPrints,
  parseAccumulatorUpdate,
  parsePriceFeedMessage,
  postUpdateAtomicIx,
  readSse,
  scrapeRecentPrints,
} from '../src/index.js';

const ORACLES = new URL('../../../spikes/oracles/fixtures/', import.meta.url);
const json = (u: URL) => JSON.parse(readFileSync(u, 'utf8'));
const archived = json(new URL('archived_payload.btc_usd.json', ORACLES));
const postTx = json(new URL('./fixtures/mainnet/pyth_post_update_atomic_t1LDvJFt.json', import.meta.url));
const b58 = getBase58Encoder();

function archivedPrint(): SignedPrint {
  const message = hexToBytes(archived.merkle_price_update.message_hex);
  return { vaa: hexToBytes(archived.vaa_hex), message, proof: archived.merkle_price_update.proof.map(hexToBytes), parsed: parsePriceFeedMessage(message) };
}

describe('PriceUpdateV2', () => {
  const snaps = readdirSync(ORACLES).filter((f) => /\.snap\d\.b64$/.test(f));

  it(`decodes all ${12} mainnet push-feed snapshots like the oracle spike`, () => {
    expect(snaps).toHaveLength(12);
    for (const f of snaps) {
      const data = Uint8Array.from(Buffer.from(readFileSync(new URL(f, ORACLES), 'utf8').trim(), 'base64'));
      const want = json(new URL(f.replace('.b64', '.json'), ORACLES)).decoded;
      const u = decodePriceUpdateV2(data);
      expect(u.verificationLevel.kind, f).toBe(want.verification_level.kind);
      expect([u.message.feedId, u.message.price, u.message.conf, u.message.exponent, u.message.publishTime, u.message.prevPublishTime], f).toEqual([
        want.feed_id,
        BigInt(want.price),
        BigInt(want.conf),
        want.exponent,
        BigInt(want.publish_time),
        BigInt(want.prev_publish_time),
      ]);
      expect(u.postedSlot, f).toBe(BigInt(want.posted_slot));
      expect(encodePriceUpdateV2(u).subarray(0, 133), f).toEqual(data.subarray(0, 133));
    }
  });
});

describe('post_update_atomic', () => {
  const keys: string[] = postTx.transaction.message.accountKeys;
  const ix = postTx.transaction.message.instructions[0];
  const data = new Uint8Array(b58.encode(ix.data));

  it('encodes the instruction data of mainnet tx t1LDvJFt… byte for byte', () => {
    expect(keys[ix.programIdIndex]).toBe(PYTH_RECEIVER_CORE);
    // that poster used treasury id 144 (the last byte); the VM suite posts with 0
    const treasuryId = data[data.length - 1];
    expect(treasuryId).toBe(144);
    expect(encodePostUpdateAtomicData(archivedPrint(), treasuryId)).toEqual(data);
  });

  it('derives the guardian-set, config and treasury accounts that transaction used', async () => {
    const acc = ix.accounts.map((i: number) => keys[i] as Address);
    const built = await postUpdateAtomicIx({
      payer: createNoopSigner(acc[0]),
      priceUpdate: createNoopSigner(acc[4]),
      writeAuthority: createNoopSigner(acc[6]),
      print: archivedPrint(),
      receiver: PYTH_RECEIVER_CORE,
      allowPartial: true,
      treasuryId: data[data.length - 1],
    });
    expect(built.accounts!.map((a) => a.address)).toEqual(acc);
    expect(new Uint8Array(built.data!)).toEqual(data);
  });

  it('refuses the Core receiver unless Partial is acknowledged, and defaults to rec2HHDD', async () => {
    const s = createNoopSigner('11111111111111111111111111111111' as Address);
    await expect(postUpdateAtomicIx({ payer: s, priceUpdate: s, writeAuthority: s, print: archivedPrint(), receiver: PYTH_RECEIVER_CORE })).rejects.toThrow(/Partial/);
    expect((await postUpdateAtomicIx({ payer: s, priceUpdate: s, writeAuthority: s, print: archivedPrint() })).programAddress).toBe(PYTH_RECEIVER_PRO);
  });
});

describe('ledger-scrape fallback (no Hermes key)', () => {
  it('recovers the archived payload from its source transaction', () => {
    const prints = extractPrints(postTx, archived.source_signature);
    expect(prints).toHaveLength(1);
    const p = prints[0];
    expect(Buffer.from(p.vaa).toString('hex')).toBe(archived.vaa_hex);
    expect(Buffer.from(p.message).toString('hex')).toBe(archived.merkle_price_update.message_hex);
    expect(p.proof.map((h) => Buffer.from(h).toString('hex'))).toEqual(archived.merkle_price_update.proof);
    expect([p.parsed.feedId, p.parsed.publishTime, p.kind, p.slot]).toEqual([FEED_IDS.BTC, 1_795_132_800n, 'post_update_atomic', BigInt(archived.source_slot)]);
  });

  it('scans signatures gently and dedupes by (feed, publish time)', async () => {
    let txCalls = 0;
    const rpc = {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: archived.source_signature, err: null }] }),
      getTransaction: () => ({
        send: async () => {
          txCalls++;
          return postTx;
        },
      }),
    } as never;
    const out = await scrapeRecentPrints(rpc, { delayMs: 0, programs: [PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO] });
    expect(out).toHaveLength(1);
    expect(txCalls).toBe(1); // the same signature under two programs is fetched once
    const r = await latestSignedPrints([FEED_IDS.BTC], { rpc, scrape: { delayMs: 0, programs: [PYTH_RECEIVER_CORE] } });
    expect(r.source).toBe('ledger');
    expect(r.prints[0].parsed.price).toBe(BigInt(archived.merkle_price_update.message.price));
  });
});

describe('Hermes client', () => {
  const update = encodeAccumulatorUpdate([archivedPrint()]);
  const body = JSON.stringify({ binary: { encoding: 'base64', data: [Buffer.from(update).toString('base64')] } });

  it('parses accumulator updates (PNAU, big-endian) back into the signed print', () => {
    const [p] = parseAccumulatorUpdate(update);
    expect(p).toEqual(archivedPrint());
    expect(() => parseAccumulatorUpdate(new Uint8Array([1, 2, 3, 4]))).toThrow(/PNAU/);
  });

  it('sends the optional key as a Bearer token and builds the documented routes', async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const keyed = new HermesClient({ apiKey: 'k', fetch: fake });
    expect((await keyed.latest([FEED_IDS.BTC]))[0].parsed.publishTime).toBe(1_795_132_800n);
    await keyed.at(['0x' + FEED_IDS.SOL], 1_795_132_800n);
    expect(seen[0]).toEqual({ url: `https://hermes.pyth.network/v2/updates/price/latest?ids[]=${FEED_IDS.BTC}&encoding=base64&parsed=false`, auth: 'Bearer k' });
    expect(seen[1].url).toContain(`/v2/updates/price/1795132800?ids[]=${FEED_IDS.SOL}`);
    const anon = new HermesClient({ apiKey: '', fetch: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch });
    expect(anon.hasKey).toBe(false);
    await expect(anon.latest([FEED_IDS.BTC])).rejects.toBeInstanceOf(HermesError);
  });

  it('streams server-sent events split across chunks', async () => {
    const enc = new TextEncoder();
    const evt = `data: ${body}\n\n`;
    const chunks = [evt.slice(0, 17), evt.slice(17, 300), evt.slice(300) + `: keepalive\r\n\r\n` + evt];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(enc.encode(x));
        c.close();
      },
    });
    const got: string[] = [];
    await readSse(stream, (d) => got.push(d));
    expect(got).toEqual([body, body]);
    const client = new HermesClient({
      apiKey: 'k',
      fetch: (async () =>
        new Response(new ReadableStream({ start: (c) => (c.enqueue(enc.encode(evt)), c.close()) }), { status: 200 })) as unknown as typeof fetch,
    });
    const prints: SignedPrint[] = [];
    await client.stream([FEED_IDS.BTC], (p) => prints.push(...p));
    expect(prints).toHaveLength(1);
  });
});
