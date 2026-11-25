// The shared keeper runtime: the real-funds guard, config precedence, account
// layouts used by the getProgramAccounts filters, the store's restart safety and
// the sender's dry-run / idempotence / packet rules.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { getAddressLookupTableEncoder } from '@solana-program/address-lookup-table';
import { PLACEHOLDER_IDS, claims as claimsGen, rungs as rungsGen, simpleTx } from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { ALT_ADDRESSES_OFFSET, ALT_AUTHORITY_OFFSET } from '../src/kit/alts.js';
import { fitBatches } from '../src/kit/batch.js';
import { GENESIS_HASH, RealFundsRefused, assertGenesisMatches, assertMayAct } from '../src/kit/cluster.js';
import { loadConfig, parseArgs } from '../src/kit/config.js';
import { persistentKeypair } from '../src/kit/keys.js';
import { Logger, MemorySink } from '../src/kit/log.js';
import { Registry } from '../src/kit/metrics.js';
import { Sender } from '../src/kit/sender.js';
import { LAYOUT } from '../src/kit/state.js';
import { Store } from '../src/kit/store.js';
import { MockChain } from './support/mockChain.js';

const guard = (o: Partial<Parameters<typeof assertMayAct>[0]>) => ({ cluster: 'localnet' as const, envCluster: undefined, realFundsFlag: false, dryRun: false, ...o });

describe('real-funds guard', () => {
  it('acts on mainnet only with AIRBAG_CLUSTER=mainnet in the environment AND the flag', () => {
    expect(() => assertMayAct(guard({ cluster: 'mainnet' }))).toThrow(RealFundsRefused);
    expect(() => assertMayAct(guard({ cluster: 'mainnet', envCluster: 'mainnet' }))).toThrow(/--i-understand-real-funds/);
    expect(() => assertMayAct(guard({ cluster: 'mainnet', realFundsFlag: true }))).toThrow(/AIRBAG_CLUSTER=mainnet/);
    expect(() => assertMayAct(guard({ cluster: 'mainnet', envCluster: 'devnet', realFundsFlag: true }))).toThrow(RealFundsRefused);
    expect(() => assertMayAct(guard({ cluster: 'mainnet', envCluster: 'mainnet', realFundsFlag: true }))).not.toThrow();
    expect(() => assertMayAct(guard({ cluster: 'mainnet', envCluster: 'mainnet-beta', realFundsFlag: true }))).not.toThrow();
    // dry runs only read
    expect(() => assertMayAct(guard({ cluster: 'mainnet', dryRun: true }))).not.toThrow();
    expect(() => assertMayAct(guard({ cluster: 'devnet' }))).not.toThrow();
    expect(() => assertMayAct(guard({ cluster: 'localnet' }))).not.toThrow();
  });

  it('refuses a mainnet RPC behind a localnet/devnet config, and a wrong genesis behind a mainnet config', () => {
    expect(() => assertGenesisMatches('localnet', GENESIS_HASH.mainnet, guard({}))).toThrow(/RPC is mainnet/);
    expect(() => assertGenesisMatches('devnet', GENESIS_HASH.mainnet, guard({ cluster: 'devnet' }))).toThrow(/RPC is mainnet/);
    expect(() => assertGenesisMatches('mainnet', GENESIS_HASH.devnet, guard({ cluster: 'mainnet', envCluster: 'mainnet', realFundsFlag: true }))).toThrow(/genesis/);
    expect(() => assertGenesisMatches('devnet', 'SomethingElse', guard({ cluster: 'devnet' }))).toThrow(/devnet/);
    expect(() => assertGenesisMatches('localnet', 'AnyLocalGenesis', guard({}))).not.toThrow();
    expect(() => assertGenesisMatches('mainnet', GENESIS_HASH.mainnet, guard({ cluster: 'mainnet', envCluster: 'mainnet', realFundsFlag: true }))).not.toThrow();
  });

  it('a Sender for mainnet without both conditions cannot even be constructed', async () => {
    const store = new Store(':memory:');
    const log = new Logger('t', 'error', new MemorySink());
    expect(() => new Sender(new MockChain(), store, log, { dryRun: false, guard: guard({ cluster: 'mainnet', envCluster: 'mainnet' }), keeper: 't' })).toThrow(RealFundsRefused);
    expect(() => new Sender(new MockChain(), store, log, { dryRun: true, guard: guard({ cluster: 'mainnet', dryRun: true }), keeper: 't' })).not.toThrow();
  });

  it('checks the RPC genesis before the first live send', async () => {
    const chain = new MockChain();
    chain.genesis = GENESIS_HASH.mainnet;
    const s = new Sender(chain, new Store(':memory:'), new Logger('t', 'error', new MemorySink()), { dryRun: false, guard: guard({}), keeper: 't' });
    const payer = await generateKeyPairSigner();
    const msg = simpleTx(payer, [], 1_000, { lifetime: await chain.latestBlockhash() });
    await expect(s.send({ ref: 'x', kind: 'k', label: 'l', msg })).rejects.toThrow(/RPC is mainnet/);
    expect(chain.sent).toHaveLength(0);
  });
});

describe('config', () => {
  it('layers defaults < JSON < env < CLI and parses program ids, assets and keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'airbag-cfg-'));
    const file = join(dir, 'c.json');
    const ids = { rungs: PLACEHOLDER_IDS.rungs, vault: PLACEHOLDER_IDS.vault, claims: PLACEHOLDER_IDS.claims };
    writeFileSync(join(dir, 'ids.json'), JSON.stringify(ids));
    writeFileSync(file, JSON.stringify({ cluster: 'devnet', rpcUrl: 'http://json:1', assets: ['BTC'], programIds: 'ids.json', keys: { payer: 'k.json' }, archivist: { tickMs: 500 }, prices: { scrape: { everyS: 7 } } }));
    const a = loadConfig({ section: 'archivist', defaultStateDir: dir, argv: ['run', '--config', file], env: {} }).cfg;
    expect([a.cluster, a.rpcUrl, a.assets, a.section, a.prices.scrape.everyS, a.keys.payer, a.ids.rungs]).toEqual(['devnet', 'http://json:1', ['BTC'], { tickMs: 500 }, 7, join(dir, 'k.json'), PLACEHOLDER_IDS.rungs]);
    const b = loadConfig({ section: 'archivist', defaultStateDir: dir, argv: ['run', '--config', file], env: { AIRBAG_CLUSTER: 'localnet', AIRBAG_RPC_URL: 'http://env:2', AIRBAG_ASSETS: 'sol,eth' } }).cfg;
    expect([b.cluster, b.rpcUrl, b.assets]).toEqual(['localnet', 'http://env:2', ['SOL', 'ETH']]);
    const c = loadConfig({ section: 'archivist', defaultStateDir: dir, argv: ['once', '--rpc', 'http://cli:3', '--cluster', 'mainnet', '--dry-run'], env: { AIRBAG_CLUSTER: 'localnet' } });
    expect([c.cfg.cluster, c.cfg.rpcUrl, c.cfg.dryRun, c.cfg.once, c.cfg.envCluster, c.cfg.realFundsFlag]).toEqual(['mainnet', 'http://cli:3', true, true, 'localnet', false]);
    // the flag parses as a boolean and the default RPC follows the cluster
    const d = loadConfig({ section: 'x', defaultStateDir: dir, argv: ['run', '--i-understand-real-funds'], env: { AIRBAG_CLUSTER: 'mainnet' } }).cfg;
    expect([d.realFundsFlag, d.rpcUrl, d.prices.printRpcUrl]).toEqual([true, 'https://api.mainnet-beta.solana.com', 'https://api.mainnet-beta.solana.com']);
    expect(() => loadConfig({ section: 'x', defaultStateDir: dir, argv: [], env: { AIRBAG_CLUSTER: 'moonnet' } })).toThrow(/unknown cluster/);
    expect(loadConfig({ section: 'x', defaultStateDir: dir, argv: [], env: {} }).cfg.prices.hermesApiKey).toBeUndefined();
  });

  it('parses flags', () => {
    expect(parseArgs(['archive', '--since', '2026-11-20', '--json', 'x'])).toEqual({ command: 'archive', flags: { since: '2026-11-20', json: true }, positional: ['x'] });
  });
});

describe('account layouts behind the getProgramAccounts filters', () => {
  it('derives the Claim and Rung offsets from the generated codecs (= docs/ARCHITECTURE.md §3 sizes)', () => {
    // owner 32 · rung 32 · nonce, cover, t0, escrowed, amount_in, fee_in, tokens_out · p̄ (I80F48) · premium, loading,
    // D* · m (u16) · mode · phoenix trader · subaccount · liq price → status at 212
    expect([LAYOUT.claim.size, LAYOUT.claim.rung, LAYOUT.claim.status]).toEqual([295, 40, 212]);
    expect(LAYOUT.rung.size).toBe(385);
    expect(LAYOUT.claim.disc).toEqual(Uint8Array.from(claimsGen.CLAIM_DISCRIMINATOR));
    expect(LAYOUT.rung.disc).toEqual(Uint8Array.from(rungsGen.RUNG_DISCRIMINATOR));
  });

  it('finds lookup tables by authority at byte 22, addresses from byte 56', async () => {
    const auth = await generateKeyPairSigner();
    const other = await generateKeyPairSigner();
    const img = new Uint8Array(getAddressLookupTableEncoder().encode({ deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 5n, lastExtendedSlotStartIndex: 0, authority: { __option: 'Some', value: auth.address }, addresses: [other.address] }));
    expect(img.subarray(ALT_AUTHORITY_OFFSET, ALT_AUTHORITY_OFFSET + 32)).toEqual(new Uint8Array(getAddressEncoder().encode(auth.address)));
    expect(img.subarray(ALT_ADDRESSES_OFFSET, ALT_ADDRESSES_OFFSET + 32)).toEqual(new Uint8Array(getAddressEncoder().encode(other.address)));
    expect(img.length).toBe(ALT_ADDRESSES_OFFSET + 32);
  });
});

describe('store and sender', () => {
  async function setup(dryRun = false) {
    const chain = new MockChain();
    const store = new Store(':memory:');
    const sink = new MemorySink();
    const reg = new Registry();
    const sender = new Sender(chain, store, new Logger('t', 'debug', sink), { dryRun, guard: guard({ dryRun }), keeper: 't', txCounter: reg.counter('airbag_keeper_tx_total', 'x') });
    const payer = await generateKeyPairSigner();
    const msg = simpleTx(payer, [], 1_000, { lifetime: await chain.latestBlockhash() });
    return { chain, store, sink, reg, sender, payer, msg };
  }

  it('dry run signs and sizes every plan but sends nothing', async () => {
    const { chain, sender, msg, reg } = await setup(true);
    const o = await sender.send({ ref: 'r1', kind: 'k', label: 'plan', msg });
    expect(o.status).toBe('dry');
    expect(chain.sent).toHaveLength(0);
    expect(sender.planned[0]).toMatchObject({ label: 'plan', kind: 'k', fitsPacket: true, computeUnitLimit: 1_000 });
    expect(reg.render()).toContain('airbag_keeper_tx_total{keeper="t",kind="k",result="dry"} 1');
  });

  it('never re-sends a confirmed or in-flight ref, retries a failed one after the back-off (restart-safe)', async () => {
    const { chain, store, sender, msg } = await setup();
    expect((await sender.send({ ref: 'r1', kind: 'k', label: 'a', msg })).status).toBe('confirmed');
    expect((await sender.send({ ref: 'r1', kind: 'k', label: 'a', msg })).status).toBe('skipped');
    chain.onSend = () => ({ ok: false, err: 'boom', logs: ['Program AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2 failed: custom program error: 0x1779'] });
    const f = await sender.send({ ref: 'r2', kind: 'k', label: 'b', msg, retryAfterS: 30 });
    expect(f.status).toBe('failed');
    expect(store.lastTx('r2')).toMatchObject({ status: 'failed', err: 'boom' });
    expect((await sender.send({ ref: 'r2', kind: 'k', label: 'b', msg, retryAfterS: 30 })).status).toBe('skipped');
    expect(sender.blocked('r2', Date.now() + 31_000, 30)).toBeUndefined();
    // a restart sees the same store: an in-flight ref stays blocked
    store.insertTx({ ref: 'r3', kind: 'k', label: 'c', signature: 'sig', status: 'sent' });
    const again = new Sender(chain, store, new Logger('t', 'error', new MemorySink()), { dryRun: false, guard: guard({}), keeper: 't' });
    expect(again.blocked('r3')).toBe('in flight');
    expect(chain.sent).toHaveLength(2);
  });

  it('refuses a transaction above the 1,232-byte packet limit', async () => {
    const { sender, payer, chain } = await setup();
    const big = { programAddress: PLACEHOLDER_IDS.rungs, accounts: [], data: new Uint8Array(1_300) };
    const o = await sender.send({ ref: 'big', kind: 'k', label: 'big', msg: simpleTx(payer, [big], 1_000, { lifetime: await chain.latestBlockhash() }) });
    expect(o.status).toBe('failed');
    expect(o.reason).toMatch(/1232/);
  });

  it('splits batches until each transaction fits a packet', async () => {
    const { payer, chain } = await setup();
    const lifetime = await chain.latestBlockhash();
    const items = Array.from({ length: 30 }, (_, i) => i);
    const batches = await fitBatches(items, 20, (part) => simpleTx(payer, [{ programAddress: PLACEHOLDER_IDS.rungs, accounts: [], data: new Uint8Array(60 * part.length) }], 1_000, { lifetime }));
    expect(batches.flatMap((b) => b.items)).toEqual(items);
    expect(batches.every((b) => b.size <= 1_232 && b.items.length <= 20)).toBe(true);
    expect(batches.length).toBeGreaterThan(1);
  });

  it('keeps throwaway keypairs on disk (0600) and re-loads the same key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airbag-keys-'));
    const a = await persistentKeypair(dir, 'price-x');
    const b = await persistentKeypair(dir, 'price-x');
    expect(a.address).toBe(b.address);
    const { statSync } = await import('node:fs');
    expect(statSync(join(dir, 'price-x.json')).mode & 0o777).toBe(0o600);
  });

  it('records the public post index (no raw payloads)', () => {
    const store = new Store(':memory:');
    store.insertPost({ asset: 'BTC', feed: 'e62d', publish_time: 1, price: '1', conf: '1', exponent: -8, account: 'A', signature: 'S', slot: 9, purpose: 'touch-BTC-a', source: 'ledger', ref: 'r' });
    const [p] = store.posts();
    expect(Object.keys(p).sort()).toEqual(['account', 'asset', 'conf', 'created_at', 'exponent', 'feed', 'price', 'publish_time', 'purpose', 'ref', 'signature', 'slot', 'source']);
  });
});

describe('metrics', () => {
  it('renders Prometheus text', () => {
    const r = new Registry();
    r.counter('a_total', 'help a').inc({ x: 'y' }, 2);
    r.gauge('b', 'help b').set({}, Infinity);
    const h = r.histogram('c_seconds', 'help c', [1, 5]);
    h.observe({ asset: 'BTC' }, 3);
    const t = r.render();
    expect(t).toContain('# TYPE a_total counter\na_total{x="y"} 2');
    expect(t).toContain('b +Inf');
    expect(t).toContain('c_seconds_bucket{asset="BTC",le="1"} 0');
    expect(t).toContain('c_seconds_bucket{asset="BTC",le="5"} 1');
    expect(t).toContain('c_seconds_count{asset="BTC"} 1');
  });
});
