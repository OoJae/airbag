// Price intake with mocked RPC/HTTP: push accounts (real mainnet snapshots),
// the ledger scrape (a real mainnet post transaction), Hermes REST + SSE (a real
// signed payload re-wrapped as an accumulator update), the 15 s alarm.
import { readFileSync } from 'node:fs';
import { type Address, address } from '@solana/kit';
import {
  FEED_IDS,
  HermesClient,
  PYTH_PUSH_ORACLE_CORE,
  PYTH_PUSH_ORACLE_PRO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  type SignedPrint,
  encodeAccumulatorUpdate,
  hexToBytes,
  parsePriceFeedMessage,
} from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { Logger, MemorySink } from '../src/kit/log.js';
import { Registry } from '../src/kit/metrics.js';
import { type IntakeOptions, PrintBook, PrintIntake, ownPrintAccounts, pushFeedAddress } from '../src/kit/prints.js';
import { MockChain } from './support/mockChain.js';

const ORACLE_FIXTURES = new URL('../../../spikes/oracles/fixtures/', import.meta.url);
const json = (u: URL) => JSON.parse(readFileSync(u, 'utf8'));
const archived = json(new URL('archived_payload.btc_usd.json', ORACLE_FIXTURES));
const postTx = json(new URL('../../../clients/ts/test/fixtures/mainnet/pyth_post_update_atomic_t1LDvJFt.json', import.meta.url));

function archivedPrint(): SignedPrint {
  const message = hexToBytes(archived.merkle_price_update.message_hex);
  return { vaa: hexToBytes(archived.vaa_hex), message, proof: (archived.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
}
const P_BTC = 1_795_132_800n;

function intake(o: Partial<IntakeOptions>, now: () => bigint) {
  const sink = new MemorySink();
  const reg = new Registry();
  const i = new PrintIntake(
    { assets: ['BTC', 'SOL'], hermesStream: false, scrape: { enabled: false, everyS: 20, limitPerProgram: 8, delayMs: 0 }, pushCitable: false, push: { enabled: false, everyS: 3 }, alarmGapS: 15, ...o },
    new Logger('t', 'debug', sink),
    reg,
    async () => now(),
  );
  return { i, sink, reg };
}

describe('push accounts', () => {
  it('derives the six push-feed addresses of spikes/oracles/fixtures/push_feed_addresses.json', async () => {
    const f = json(new URL('push_feed_addresses.json', ORACLE_FIXTURES));
    for (const t of f.targets) {
      const program = t.push_program_label === 'core' ? PYTH_PUSH_ORACLE_CORE : PYTH_PUSH_ORACLE_PRO;
      expect(await pushFeedAddress(program, t.feed_id)).toBe(t.address);
    }
  });

  it('reads Full push accounts (mainnet snapshots) as citable on-chain prints on mainnet only', async () => {
    const chain = new MockChain(1_795_130_870n);
    for (const name of ['btc_usd.pro_compatible.snap1', 'btc_usd.core.snap1', 'sol_usd.pro_compatible.snap1']) {
      const meta = json(new URL(`${name}.json`, ORACLE_FIXTURES));
      chain.set(meta.address as Address, meta.owner as Address, Uint8Array.from(Buffer.from(readFileSync(new URL(`${name}.b64`, ORACLE_FIXTURES), 'utf8').trim(), 'base64')));
    }
    const { i } = intake({ pushChain: chain, push: { enabled: true, everyS: 3 }, pushCitable: true }, () => chain.nowTs);
    expect(await i.readPush()).toBe(3);
    const btc = i.book.latest('BTC')!;
    expect(btc.publishTime).toBe(1_795_130_867n); // the Pro-compatible snapshot is the newer one
    expect(btc.onchain).toMatchObject({ address: 'APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5', receiver: PYTH_RECEIVER_PRO, citable: true });
    expect(i.book.size('BTC')).toBe(2); // core snapshot: an older second
    expect(i.book.range('BTC', 0n, 1n << 62n).some((p) => p.onchain?.receiver === PYTH_RECEIVER_CORE)).toBe(true);
    const { i: local } = intake({ pushChain: chain, push: { enabled: true, everyS: 3 }, pushCitable: false }, () => chain.nowTs);
    await local.readPush();
    expect(local.book.latest('BTC')!.onchain?.citable).toBe(false);
  });
});

describe("the deployment's own print accounts (AIRBAG_CITE_PRINT_ACCOUNTS, devnet, 2026-12-07)", () => {
  it('reads explicit accounts instead of the push-feed PDAs, citable', async () => {
    const chain = new MockChain(1_795_130_870n);
    const meta = json(new URL('btc_usd.pro_compatible.snap1.json', ORACLE_FIXTURES));
    // the same PriceUpdateV2 bytes at a devnet print account address (what the pusher writes through rec2HHDD)
    const own = address('CEMxmjwwYGyXifFxL5m1UNhdxGfnvKpHkJrNSzHokyqk');
    chain.set(own, meta.owner as Address, Uint8Array.from(Buffer.from(readFileSync(new URL('btc_usd.pro_compatible.snap1.b64', ORACLE_FIXTURES), 'utf8').trim(), 'base64')));
    const { i } = intake({ pushChain: chain, push: { enabled: true, everyS: 3 }, pushCitable: true, pushAccounts: [{ asset: 'BTC', address: own }] }, () => chain.nowTs);
    expect(await i.readPush()).toBe(1);
    expect(i.book.latest('BTC')!.onchain).toMatchObject({ address: own, receiver: PYTH_RECEIVER_PRO, citable: true });
  });

  it('applies on devnet only, and only when asked', () => {
    const deployment = { printAccounts: { BTC: 'CEMxmjwwYGyXifFxL5m1UNhdxGfnvKpHkJrNSzHokyqk', SOL: '2NikF4DipQfVsttuCjL7nEd3DMYchBtNXUhUEEnnQ5jq' } };
    const base = { assets: ['BTC', 'SOL'] as ('BTC' | 'SOL')[], deployment };
    expect(ownPrintAccounts({ ...base, cluster: 'devnet', prices: { citePrintAccounts: true } })).toEqual([
      { asset: 'BTC', address: 'CEMxmjwwYGyXifFxL5m1UNhdxGfnvKpHkJrNSzHokyqk' },
      { asset: 'SOL', address: '2NikF4DipQfVsttuCjL7nEd3DMYchBtNXUhUEEnnQ5jq' },
    ]);
    expect(ownPrintAccounts({ ...base, cluster: 'devnet', prices: { citePrintAccounts: false } })).toBeUndefined();
    expect(ownPrintAccounts({ ...base, cluster: 'mainnet', prices: { citePrintAccounts: true } })).toBeUndefined();
    expect(ownPrintAccounts({ assets: ['BTC'], cluster: 'devnet', prices: { citePrintAccounts: true }, deployment: { printAccounts: {} } })).toBeUndefined();
  });
});

describe('ledger scrape (no Hermes key)', () => {
  it('turns a public mainnet post (t1LDvJFt…) into a re-postable signed print with its ledger reference', async () => {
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
    const { i } = intake({ scrapeRpc: rpc, scrape: { enabled: true, everyS: 20, limitPerProgram: 8, delayMs: 0 } }, () => P_BTC + 5n);
    expect(await i.scrapeOnce()).toBe(1);
    expect(txCalls).toBe(1);
    const p = i.book.get('BTC', P_BTC)!;
    expect(p.sources).toEqual(['ledger']);
    expect(p.ledger).toEqual({ signature: archived.source_signature, slot: BigInt(archived.source_slot) });
    expect(Buffer.from(p.signed!.vaa).toString('hex')).toBe(archived.vaa_hex);
    expect(p.price).toBe(BigInt(archived.merkle_price_update.message.price));
  });
});

describe('Hermes', () => {
  const body = JSON.stringify({ binary: { encoding: 'base64', data: [Buffer.from(encodeAccumulatorUpdate([archivedPrint()])).toString('base64')] } });

  it('REST at(t) feeds the book with the first print at or after t; the key goes in the Authorization header', async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
      return new Response(body, { status: 200 });
    }) as typeof globalThis.fetch;
    const { i } = intake({ hermes: new HermesClient({ apiKey: 'k', fetch }) }, () => P_BTC + 3n);
    const p = await i.atOrAfter('BTC', P_BTC - 1n, 10n);
    expect(p?.publishTime).toBe(P_BTC);
    expect(p?.sources).toEqual(['hermes']);
    expect(seen[0].url).toContain(`/v2/updates/price/${P_BTC - 1n}?ids[]=${FEED_IDS.BTC}`);
    expect(seen[0].auth).toBe('Bearer k');
  });

  it('SSE stream prints land in the book; a 401 disables Hermes and the scrape takes over', async () => {
    const enc = new TextEncoder();
    const sse = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`data: ${body}\n\n`));
            c.close();
          },
        }),
        { status: 200 },
      )) as typeof globalThis.fetch;
    const { i } = intake({ hermes: new HermesClient({ apiKey: 'k', fetch: sse }), hermesStream: true }, () => P_BTC + 3n);
    const ac = new AbortController();
    const run = i.run(ac.signal, 50);
    for (let k = 0; k < 50 && !i.book.get('BTC', P_BTC); k++) await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await run;
    expect(i.book.get('BTC', P_BTC)?.sources).toContain('hermes');

    let scraped = 0;
    const rpc = {
      getSignaturesForAddress: () => ({ send: async () => [{ signature: archived.source_signature, err: null }] }),
      getTransaction: () => ({ send: async () => (scraped++, postTx) }),
    } as never;
    const denied = (async () => new Response('unauthorized', { status: 401 })) as typeof globalThis.fetch;
    const { i: j, sink } = intake({ hermes: new HermesClient({ apiKey: 'bad', fetch: denied }), scrapeRpc: rpc, scrape: { enabled: true, everyS: 0, limitPerProgram: 1, delayMs: 0 } }, () => P_BTC + 3n);
    expect(j.hermesActive).toBe(true);
    await j.hermesLatest();
    expect(j.hermesActive).toBe(false);
    expect(sink.find('Hermes refused the key; falling back to the ledger scrape')).toBeTruthy();
    await j.poll(true);
    expect(scraped).toBeGreaterThan(0);
    expect(j.book.get('BTC', P_BTC)?.sources).toEqual(['ledger']);
  });
});

describe('print book and the 15 s alarm', () => {
  it('merges sources, keeps equivocations apart, finds grid crossings', () => {
    const b = new PrintBook();
    const base = { feedId: FEED_IDS.BTC, price: 100n, conf: 1n, exponent: -8, publishTime: 120n, prevPublishTime: 119n, emaPrice: 0n, emaConf: 0n, asset: 'BTC' as const };
    b.add({ ...base, source: 'ledger' });
    b.add({ ...base, source: 'push', onchain: { address: address('APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5'), receiver: PYTH_RECEIVER_PRO, postedSlot: 1n, citable: true } });
    expect(b.get('BTC', 120n)?.sources).toEqual(['ledger', 'push']);
    b.add({ ...base, price: 101n, source: 'hermes' });
    expect(b.conflictsAt('BTC', 120n).map((c) => c.price)).toEqual([101n]);
    expect(b.crossing('BTC', 120n)?.publishTime).toBe(120n);
    expect(b.crossing('BTC', 119n)).toBeUndefined(); // prev = 119 is not < 119
    b.add({ ...base, publishTime: 185n, prevPublishTime: 170n, source: 'ledger' }); // a feed gap spans 180
    expect(b.crossing('BTC', 180n)?.publishTime).toBe(185n);
    // D1 (docs/DEVNET.md §8.2): mirrored prints at t_k + 4 / t_k + 9 (prev = publish − 1) never
    // cross t_k; a devnet tolerance of 10 s takes the earliest of them, never one 11 s late
    b.add({ ...base, publishTime: 244n, prevPublishTime: 243n, source: 'push' });
    b.add({ ...base, publishTime: 249n, prevPublishTime: 248n, source: 'push' });
    expect(b.crossing('BTC', 240n)).toBeUndefined();
    expect(b.crossing('BTC', 240n, 10n)?.publishTime).toBe(244n);
    expect(b.crossing('BTC', 238n, 10n)?.publishTime).toBe(244n);
    expect(b.crossing('BTC', 233n, 10n)).toBeUndefined();
    expect(b.crossing('BTC', 180n, 10n)?.publishTime).toBe(185n); // an exact crossing first
    b.prune(150n);
    expect(b.size('BTC')).toBe(3);
  });

  it('fires once when no Full print is younger than 15 s and clears when prints resume', async () => {
    let now = 1_000n;
    const { i, sink, reg } = intake({}, () => now);
    i.book.add({ feedId: FEED_IDS.BTC, price: 1n, conf: 0n, exponent: -8, publishTime: 990n, prevPublishTime: 989n, emaPrice: 0n, emaConf: 0n, asset: 'BTC', source: 'push' });
    i.book.add({ feedId: FEED_IDS.SOL, price: 1n, conf: 0n, exponent: -8, publishTime: 999n, prevPublishTime: 998n, emaPrice: 0n, emaConf: 0n, asset: 'SOL', source: 'push' });
    let r = await i.checkAlarms();
    expect(r.map((x) => [x.asset, x.firing])).toEqual([['BTC', false], ['SOL', false]]);
    now = 1_006n;
    r = await i.checkAlarms();
    expect(r.find((x) => x.asset === 'BTC')?.firing).toBe(true);
    await i.checkAlarms();
    expect(sink.lines.filter((l) => l.alarm === 'no_full_print' && l.asset === 'BTC')).toHaveLength(1);
    expect(reg.render()).toContain('airbag_alarm{asset="BTC",kind="no_full_print"} 1');
    i.book.add({ feedId: FEED_IDS.BTC, price: 1n, conf: 0n, exponent: -8, publishTime: 1_005n, prevPublishTime: 1_004n, emaPrice: 0n, emaConf: 0n, asset: 'BTC', source: 'push' });
    await i.checkAlarms();
    expect(reg.render()).toContain('airbag_alarm{asset="BTC",kind="no_full_print"} 0');
    expect(sink.find('print flow restored')).toBeTruthy();
  });
});
