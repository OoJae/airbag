/**
 * `airbag prove --replay [--fixture FILE] [--keypair FILE] [--json]`
 *
 * For judges who cannot reach a Phoenix-eligible mainnet: the archived real BTC
 * wick replayed on the mainnet bytecode, with YOU as the stranger who proves it.
 *
 *  - The VM is the VM suite's deployment (clients/ts/vm-bridge → tests/litesvm
 *    World): our SBF programs (target/deploy, docs/SBF_BUILD.md §3) next to the
 *    mainnet-dumped pm-AMM, SPL, Metaplex, Pyth receiver and Wormhole receiver ELFs
 *    and their mainnet config/guardian-set accounts, pinned ProgramData slots, and
 *    a clock we can set. Its clock is set to the archived print's time: a real
 *    validator's clock is wall time, so no archived print can ever prove a claim
 *    bought today (the claim's window is [t0 + 30 s, T]).
 *  - Setup, as the keepers would do it (the volatility sampler's grid prints and
 *    the seed print are INJECTED account images, exactly as in the VM suite: no
 *    archive of exact-grid signed prints exists): a "BTC ≤ 62,000" rung ending
 *    30 min after the wick, seeded; a trader buys $25 of cover two hours before.
 *  - The proof uses the REAL signed print: spikes/oracles/fixtures/archived_payload
 *    .btc_usd.json (BTC 61,916.38 published 2026-11-20T00:00:00Z, recovered from
 *    mainnet tx t1LDvJFt…). Your key posts it through the real rec2HHDD bytecode,
 *    which verifies the 3-of-5 Pyth Pro router signatures against the mainnet
 *    guardian set 1 and writes a Full PriceUpdateV2, and calls `prove_touch`.
 *  - Then the payload is re-verified offline: secp256k1 recovery against the
 *    dumped guardian set, the WASM verifier (the oracle spike's decoder), and the
 *    Merkle path.
 * Nothing touches any network.
 */
import { readFileSync } from 'node:fs';
import { type Address, type KeyPairSigner, createKeyPairSignerFromBytes, generateKeyPairSigner, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit';
import {
  ASSET,
  CU,
  FEED_IDS,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  type AirbagTransactionMessage,
  type SignedPrint,
  airbagContext,
  ata,
  buyClaimTx,
  claimPda,
  claims as claimsGen,
  createAndSeedRungTx,
  decodeEvents,
  decodePriceUpdateV2,
  decodeRungState,
  deploymentAltAddresses,
  encodeMerklePriceUpdate,
  fxToNumber,
  gateEntry,
  hexToBytes,
  initRungEscrowIx,
  loadAirbagEngine,
  parsePriceFeedMessage,
  proveTouchTxs,
  randomMarketId,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  signAndEncode,
  simpleTx,
  spotForAnchorZ,
  ticketQuote,
  USDC_MINT,
  volSampleIx,
} from '@airbag/sdk';
import { type CliArgs, loadKeypair } from '@airbag/archivist-prover/kit';

import { decodeGuardianSet } from '../localnet/genesis.js';
import { ethAddress, recover } from '../oracle/secp256k1.js';
import { merkleRoot, splitVaa, vaaDigest } from '../oracle/vaa.js';
import { repo } from '../util/paths.js';
import { stringify } from '../util/json.js';
import { VmBridge, bridgeAvailable } from '../vm/bridge.js';

const USD = 1_000_000n;
const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));

export async function replay(args: CliArgs): Promise<number> {
  const f = args.flags;
  if (!bridgeAvailable()) {
    process.stderr.write('The replay runs in the VM suite\'s deployment: build its bridge once (cargo, ~3 min, ~1.3 GB):\n  node clients/ts/scripts/build-vm-bridge.mjs\n(it also needs the SBF programs in target/deploy: docs/SBF_BUILD.md §2)\n');
    return 2;
  }
  const fixturePath = (f.fixture as string | undefined) ?? repo('spikes/oracles/fixtures/archived_payload.btc_usd.json');
  const j = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const message = hexToBytes(j.merkle_price_update.message_hex);
  const signed: SignedPrint = { vaa: hexToBytes(j.vaa_hex), message, proof: (j.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
  if (signed.parsed.feedId !== FEED_IDS.BTC) throw new Error('the replay script is written for a BTC/USD archived print');
  const P = signed.parsed.publishTime;
  const printUsd = Number(signed.parsed.price) * 10 ** signed.parsed.exponent;
  // a barrier the archived print reaches: the next $500 level above it ("BTC ≤ 62,000" for the 61,916 print)
  const barrierE8 = BigInt(Math.ceil(printUsd / 500) * 500) * 100_000_000n;
  const T = P + 1_800n;
  const log = (m: string) => !f.json && process.stderr.write(`[replay] ${m}\n`);

  const vm = new VmBridge();
  const out: Record<string, unknown> = { fixture: fixturePath, sourceTx: j.source_signature, print: { publishTime: P, iso: new Date(Number(P) * 1000).toISOString(), price: printUsd } };
  try {
    const engine = await loadAirbagEngine();
    const boot = await vm.call('boot', { start: P - 4n * 86_400n - 3_600n });
    const signer: Record<string, KeyPairSigner> = {};
    for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
    // the VM deployment's collateral is USDC at its mainnet address (tests/litesvm env.rs)
    const ctx = await airbagContext({ usdcMint: USDC_MINT });
    const lifetime = async () => ({ blockhash: (await vm.call('clock')).blockhash, lastValidBlockHeight: 1n << 62n });
    const data = async (a: Address) => b64(((await vm.call('accounts', { addresses: [a] })).accounts as { data: string }[])[0].data);
    const txs: { label: string; size: number; cu: number; ok: boolean }[] = [];
    const send = async (label: string, msg: AirbagTransactionMessage) => {
      const w = await signAndEncode(msg);
      const r = await vm.call('send', { tx: w.base64 });
      txs.push({ label, size: w.size, cu: r.cu, ok: r.success });
      if (!r.success) throw new Error(`${label}: ${r.error}\n${(r.logs as string[]).slice(-15).join('\n')}`);
      return r;
    };
    const inject = async (label: string, priceE8: bigint, publish: bigint, prev?: bigint) =>
      (await vm.call('inject_print', { label, feed: FEED_IDS.BTC, price_e8: priceE8, publish_time: publish, prev_publish_time: prev })).address as Address;
    log(`VM booted (our SBF programs + mainnet pm-AMM/Pyth/Wormhole ELFs); clock ${new Date(Number(P - 4n * 86_400n - 3_600n) * 1000).toISOString()}`);

    // keeper setup (injected prints, as in the VM suite)
    const g1 = P - 7_200n;
    await vm.call('set_time', { ts: g1 + 2n });
    let pu = await inject('replay/vol/1', 6_290_000_000_000n, g1, g1 - 1n);
    await send('vol_sample (start)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    await vm.call('set_time', { ts: g1 + 62n });
    pu = await inject('replay/vol/2', 6_291_500_000_000n, g1 + 60n, g1 + 59n);
    await send('vol_sample', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    const vol = rungsGen.getVolStateDecoder().decode(await data(ctx.vol[ASSET.BTC]));
    const t0 = g1 + 62n;
    const rk = await rungKeys(ctx.ids, { asset: ASSET.BTC, direction: 0, barrierE8, endTs: T, marketId: randomMarketId() }, ctx.usdcMint);
    const tables = rungsGen.getTablesDecoder().decode(await data(ctx.tables)).params;
    const seedSpot = 6_290_000_000_000n;
    // seed_rung band-checks the seed against the anchor D* (anchor smile, docs/TABLES.md V2.12)
    const entry = gateEntry(engine, tables, { asset: ASSET.BTC, direction: 0, barrierE8, endTs: T, createdAt: t0 }, { price: seedSpot, exponent: -8 }, vol.varBits, t0)!;
    const g = engine.gateDstar(0, seedSpot, -8, barrierE8, vol.varBits, entry.sAnchorE4, T - t0);
    const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
    const seedPrint = await inject('replay/seed', seedSpot, t0 - 1n);
    await send(
      'create_rung + seed_rung',
      createAndSeedRungTx({
        ctx,
        factory: signer.factory,
        keeper: signer.keeper,
        rk,
        seedPriceBps: seedBps,
        seedAmount: 1_000n * USD,
        name: 'AIRBAG REPLAY BTC',
        productClass: PRODUCT_CLASS.COVER,
        print: { priceUpdate: seedPrint, receiver: PYTH_RECEIVER_PRO },
        deploymentAlt: { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) },
        lifetime: await lifetime(),
      }),
    );
    await send('init_rung_escrow', simpleTx(signer.cranker, [initRungEscrowIx(ctx, signer.cranker, rk)], 200_000, { lifetime: await lifetime() }));
    const altAddrs = rungAltAddresses(ctx, rk);
    const rungAlt = { [(await vm.call('create_alt', { label: 'replay/rung', addresses: altAddrs })).address as Address]: altAddrs };
    log(`rung "BTC ≤ ${Number(barrierE8) / 1e8}" ending ${new Date(Number(T) * 1000).toISOString()}, seeded $1,000 at ${seedBps / 100}% odds`);

    // a trader buys $25 of cover right after the rung opens, two hours before the wick (at the exact program price)
    await vm.call('set_time', { ts: t0 + 10n });
    const trader = await generateKeyPairSigner();
    await vm.call('fund', { address: trader.address, lamports: 10_000_000_000 });
    await vm.call('give_usdc', { owner: trader.address, amount: 100n * USD });
    const now = BigInt((await vm.call('clock')).now);
    const accs = (await vm.call('accounts', { addresses: [ctx.keys.config, ctx.tables, ctx.vol[ASSET.BTC], rk.rung, ctx.keys.vault, rk.inventory, rk.escrow, rk.market, rk.yesMint, rk.noMint, rk.pmVault] })).accounts as ({ data: string } | null)[];
    const st = decodeRungState(accs.map((a, i) => (a ? { exists: true, address: '' as Address, data: b64(a.data) } : { exists: false, address: '' as Address })) as never);
    const spot = spotForAnchorZ(engine, st.tables.params, { ...rk, createdAt: st.rung.createdAt }, st.vol.varBits, now, engine.poolState(st.marketData).poolZ);
    const buyPrint = await inject('replay/buy', spot, now - 2n);
    const cover = 25n * USD;
    const ticket = ticketQuote({ engine, market: st.marketData, guards: st.guards, rung: { ...rk, createdAt: st.rung.createdAt }, tables: st.tables.params, policy: st.config.params.policy, vol: st.vol, print: { price: spot, exponent: -8, publishTime: now - 2n, conf: (spot * 5n) / 10_000n /* the bridge's default 5 bps */ }, cover, now });
    if (!ticket.sellable) throw new Error(`the replay buy is not sellable: ${stringify({ window: ticket.saleWindow, vol: ticket.volFresh, print: ticket.printFresh, band: ticket.inSalesBand, pool: ticket.inPoolBand }, 0)}`);
    const claim = await claimPda(ctx.ids, rk.rung, trader.address, 1n);
    await send('buy_claim ($25 cover)', await buyClaimTx({ ctx, buyer: trader, rk, claim, args: { cover, nonce: 1n, amountIn: ticket.quote.amountIn, maxPremium: ticket.maxPremium }, print: { priceUpdate: buyPrint }, rungAlt, lifetime: await lifetime() }));
    const traderUsdc = await ata(trader.address, ctx.keys.usdcMint);
    const bal = async (a: Address) => new DataView((await data(a)).buffer).getBigUint64(64, true);
    const before = await bal(traderUsdc);
    log(`trader ${trader.address.slice(0, 8)}… bought $25 of cover for $${(Number(ticket.maxPremium) / 1e6).toFixed(2)} (odds ${(fxToNumber(ticket.dstar) * 100).toFixed(2)}%)`);

    // YOU: the stranger, three seconds after the print was published
    await vm.call('set_time', { ts: P + 3n });
    const you = f.keypair ? await loadKeypair(String(f.keypair)) : await generateKeyPairSigner();
    await vm.call('fund', { address: you.address, lamports: 1_000_000_000 });
    const priceUpdate = await generateKeyPairSigner();
    const msgs = await proveTouchTxs({ ctx, prover: you, rk, proof: { rule: 0 }, claims: [{ claim, ownerUsdc: traderUsdc }], rungAlt, post: { print: signed, priceUpdate }, lifetime: await lifetime() });
    let paidEv: { claim: Address; owner: Address; cover: bigint } | undefined;
    for (const [i, m0] of msgs.entries()) {
      // the VM expires its blockhash after every transaction: stamp a fresh one on each
      const m = setTransactionMessageLifetimeUsingBlockhash((await lifetime()) as never, m0) as unknown as AirbagTransactionMessage;
      const r = await send(msgs.length === 1 ? 'post_update_atomic (rec2HHDD) + prove_touch' : i === 0 ? 'post_update_atomic (rec2HHDD, the archived signed print)' : 'prove_touch', m);
      const ev = decodeEvents(r.logs as string[]);
      const p = ev.find((e) => e.name === 'ClaimPaid');
      if (p) paidEv = p.data as typeof paidEv;
    }
    const posted = decodePriceUpdateV2(await data(priceUpdate.address));
    const after = await bal(traderUsdc);
    const c = claimsGen.getClaimDecoder().decode(await data(claim));
    log(`you (${you.address.slice(0, 8)}…) posted the archived print Full through rec2HHDD (${posted.verificationLevel.kind}) and proved: trader +$${(Number(after - before) / 1e6).toFixed(2)}`);

    // offline re-verification of the signed payload
    const parts = splitVaa(signed.vaa);
    const gs = decodeGuardianSet(Buffer.from(JSON.parse(readFileSync(repo('spikes/oracles/replay/state/accounts/59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY.json'), 'utf8')).data_base64, 'base64'));
    const digest = vaaDigest(parts.body);
    const signers = parts.signatures.filter((s) => {
      const pub = recover(digest, s.sig);
      return pub && Buffer.from(ethAddress(pub)).equals(Buffer.from(gs.keys[s.index]));
    });
    const root = parts.body.slice(51 + 17, 51 + 37);
    const { verifyWasm } = await import('./wasmVerify.js');
    const wasm = await verifyWasm(signed.vaa, encodeMerklePriceUpdate(signed));
    const checks = {
      postedFull: posted.verificationLevel.kind === 'Full',
      routerSignatures: `${signers.length}/${parts.signatures.length} of guardian set ${parts.guardianSetIndex} (the 5 Pyth Pro routers, mainnet account 59LY6jV5…), quorum 3`,
      merkle: Buffer.from(merkleRoot(signed.message, signed.proof)).equals(Buffer.from(root)),
      wasmVerifier: wasm ? { ok: wasm.ok, detail: wasm.detail } : 'app/public/wasm/airbag_verify.wasm not found',
      touch: `${printUsd} ≤ ${Number(barrierE8) / 1e8}`,
      claimStatus: c.status === 1 ? 'Paid' : String(c.status),
      paid: after - before === cover && paidEv?.claim === claim,
    };
    Object.assign(out, { rung: { barrier: Number(barrierE8) / 1e8, end: new Date(Number(T) * 1000).toISOString(), seedOddsBps: seedBps }, claim, trader: trader.address, you: you.address, premium: ticket.maxPremium, payout: after - before, txs, checks });
    const ok = checks.postedFull && checks.merkle && signers.length >= 3 && checks.paid && (!wasm || wasm.ok);
    out.ok = ok;
    process.stdout.write(stringify(out) + '\n');
    return ok ? 0 : 1;
  } finally {
    vm.close();
  }
}
