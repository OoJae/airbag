// @vitest-environment node
//
// The app's live data layer against the VM suite's deployment (clients/ts/vm-bridge = tests/litesvm
// World: our SBF programs + mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs), through
// a Kit RPC whose transport is the bridge (tests/vm/bridge.ts). A keeper (here: the SDK, as the
// rung-factory keeper would) creates and seeds a rung and publishes its lookup table; then
// everything the browser does runs unchanged: manifest → deployment and rung discovery → the
// print-account price feed → exact WASM quotes → buy (wallet-signed, Kora-sponsored too) →
// the wallet's claims → sell-back → a stranger's proof → the Verify record with the signed payload
// checked by the WASM verifier → the on-chain dashboard.
import { readFileSync } from "node:fs";
import {
  ASSET,
  type AirbagContext,
  type AirbagEngine,
  type AirbagTransactionMessage,
  FEED_IDS,
  PACKET_DATA_SIZE,
  PLACEHOLDER_IDS,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  type RungKeys,
  type SignedPrint,
  USDC_MINT,
  airbagContext,
  ata,
  claims as claimsGen,
  createAndSeedRungTx,
  deploymentAltAddresses,
  fxToNumber,
  gateEntry,
  hexToBytes,
  initRungEscrowIx,
  loadAirbagEngine,
  parsePriceFeedMessage,
  proofAltAddresses,
  postUpdateAtomicIx,
  proveTouchIx,
  randomMarketId,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  signAndEncode,
  simpleTx,
  spotForAnchorZ,
  volSampleIx,
  CU,
} from "@airbag/sdk";
import {
  type Address,
  type KeyPairSigner,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
} from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseChainEnv } from "@/lib/chain/env";
import type { DeploymentManifest } from "@/lib/chain/manifest";
import { type ExactQuote, exactQuote, liveLevelQuote } from "@/lib/chain/quote";
import { buyClaim, sellBack } from "@/lib/chain/trade";
import type { TxSigner } from "@/lib/chain/tx";
import { proofFromChain } from "@/lib/chain/proofs";
import { createLiveSources, chainMetrics, type LiveHub } from "@/lib/data/live";
import type { DataSources } from "@/lib/data";
import { checkPrint, toE8 } from "@/lib/pyth";
import { loadVerifierFromBytes } from "@/lib/verifier";
import { VmBridge, VmRpc, bridgeAvailable } from "./vm/bridge";

const P_BTC = 1_795_132_800n; // the archived BTC/USD print, 2026-11-20T00:00:00Z
const USD = 1_000_000n;
const B = 6_200_000_000_000n; // "S_T ≤ 62,000"
const T_END = P_BTC + 1_800n;

/** A Kit keypair as the "wallet": signs serialized transactions like Wallet Standard does. */
function walletOf(kp: KeyPairSigner, label = "test wallet"): TxSigner {
  const dec = getTransactionDecoder();
  const enc = getTransactionEncoder();
  return {
    address: kp.address,
    label,
    async signTransactions(txs) {
      return Promise.all(txs.map(async (b) => new Uint8Array(enc.encode(await partiallySignTransaction([kp.keyPair], dec.decode(b))))));
    },
  };
}

describe.skipIf(!bridgeAvailable())("live data layer on the VM suite deployment (LiteSVM, SBF)", () => {
  let vm: VmBridge;
  let net: VmRpc;
  let engine: AirbagEngine;
  let ctx: AirbagContext;
  let signer: Record<string, KeyPairSigner>;
  let rk: RungKeys;
  let alt: Address;
  let push: Address;
  let data: DataSources;
  let hub: LiveHub;
  let buyer: KeyPairSigner;
  const bought: { claim: Address; q: ExactQuote }[] = [];

  const clock = async () => (await vm.call("clock")) as unknown as { now: number; slot: number; blockhash: string };
  const lifetime = async () => ({ blockhash: (await clock()).blockhash as never, lastValidBlockHeight: 1n << 62n });
  async function send(label: string, msg: AirbagTransactionMessage) {
    const w = await signAndEncode(msg);
    expect(w.size, `${label}: packet`).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    const r = await vm.call("send", { tx: w.base64 });
    if (!r.success) throw new Error(`${label}: ${r.error}\n${(r.logs as string[]).slice(-20).join("\n")}`);
    return r;
  }
  async function print(label: string, priceE8: bigint, publish: bigint, prev?: bigint): Promise<Address> {
    const r = await vm.call("inject_print", { label, feed: FEED_IDS.BTC, price_e8: priceE8, publish_time: publish, prev_publish_time: prev });
    return r.address as Address;
  }
  async function account(a: Address): Promise<Uint8Array> {
    const r = await vm.call("accounts", { addresses: [a] });
    return Uint8Array.from(Buffer.from((r.accounts as { data: string }[])[0]!.data, "base64"));
  }
  /** The keeper's job between buys: re-post the push account at the price the pool is anchored to. */
  async function push_(now: bigint) {
    const s = await hub.state!;
    const market = await account(rk.market);
    const vol = rungsGen.getVolStateDecoder().decode(await account(ctx.vol[ASSET.BTC]!));
    const createdAt = rungsGen.getRungDecoder().decode(await account(rk.rung)).createdAt;
    const spot = spotForAnchorZ(engine, s.tables.params, { ...rk, createdAt }, vol.varBits, now, engine.poolState(market).poolZ);
    await print("app/push/BTC", spot, now - 2n);
    return spot;
  }

  beforeAll(async () => {
    vm = new VmBridge();
    net = new VmRpc(vm);
    engine = await loadAirbagEngine();
    const boot = await vm.call("boot", { start: P_BTC - 4n * 86_400n - 3_600n });
    signer = {};
    for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) {
      signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
    }
    ctx = await airbagContext();
    for (const a of [...deploymentAltAddresses(ctx), ctx.keys.vault, ctx.keys.reserve]) net.known.add(a);

    // ---- the keeper: vol sampler (Start + one grid sample), then create + seed a cover rung
    const g1 = P_BTC - 7_200n;
    await vm.call("set_time", { ts: g1 + 2n });
    let pu = await print("keeper/vol/1", 6_290_000_000_000n, g1, g1 - 1n);
    await send("vol_sample", simpleTx(signer.cranker!, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    await vm.call("set_time", { ts: g1 + 62n });
    pu = await print("keeper/vol/2", 6_291_500_000_000n, g1 + 60n, g1 + 59n);
    await send("vol_sample", simpleTx(signer.cranker!, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
    const t0 = g1 + 62n;
    rk = await rungKeys(ctx.ids, { asset: ASSET.BTC, direction: 0, barrierE8: B, endTs: T_END, marketId: randomMarketId() });
    const tables = rungsGen.getTablesDecoder().decode(await account(ctx.tables)).params;
    const vol = rungsGen.getVolStateDecoder().decode(await account(ctx.vol[ASSET.BTC]!));
    const seedSpot = 6_290_000_000_000n;
    const entry = gateEntry(engine, tables, { asset: ASSET.BTC, direction: 0, barrierE8: B, endTs: T_END, createdAt: t0 }, { price: seedSpot, exponent: -8 }, vol.varBits, t0)!;
    // seed_rung band-checks the seed against the anchor D* (anchor smile, docs/TABLES.md V2.12)
    const g = engine.gateDstar(0, seedSpot, -8, B, vol.varBits, entry.sAnchorE4, T_END - t0);
    const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
    const seedPrint = await print("keeper/seed", seedSpot, t0 - 1n);
    await send(
      "create_rung + seed_rung",
      createAndSeedRungTx({
        ctx,
        factory: signer.factory!,
        keeper: signer.keeper!,
        rk,
        seedPriceBps: seedBps,
        seedAmount: 20_000n * USD,
        name: "AIRBAG APP RUNG",
        productClass: PRODUCT_CLASS.COVER,
        print: { priceUpdate: seedPrint, receiver: PYTH_RECEIVER_PRO },
        deploymentAlt: { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) },
        lifetime: await lifetime(),
      }),
    );
    await send("init_rung_escrow", simpleTx(signer.cranker!, [initRungEscrowIx(ctx, signer.cranker!, rk)], 200_000, { lifetime: await lifetime() }));
    alt = (await vm.call("create_alt", { label: "app/rung", addresses: rungAltAddresses(ctx, rk) })).address as Address;
    for (const a of [rk.rung, rk.market, alt]) net.known.add(a);
    push = await print("app/push/BTC", seedSpot, t0 - 2n);

    // ---- the published manifest, as the keeper would write it
    const manifest: DeploymentManifest = {
      schema: 1,
      cluster: "localnet",
      status: "deployed",
      programs: PLACEHOLDER_IDS,
      usdcMint: USDC_MINT,
      printAccounts: { BTC: push },
      rungs: [{ address: rk.rung, alt }],
      features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
      flightBuilder: null,
    };
    const env = parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "localnet" });
    const noFetch = (async () => {
      throw new Error("no network in this test");
    }) as unknown as typeof fetch;
    data = createLiveSources(env, { rpc: net.rpc, phoenixRpc: null, manifest, engine, fetch: noFetch });
    hub = data.live!;
    await hub.whenReady();
    expect(hub.status, hub.status.message ?? "").toMatchObject({ phase: "ready", rungSource: "manifest" });

    buyer = await generateKeyPairSigner();
    await vm.call("fund", { address: buyer.address, lamports: 10_000_000_000 });
    await vm.call("give_usdc", { owner: buyer.address, amount: 5_000n * USD });
  }, 120_000);

  afterAll(() => vm?.close());

  it("discovers the deployment and the rung from chain state", async () => {
    const rungs = await data.market.listRungs();
    expect(rungs).toHaveLength(1);
    const r = rungs[0]!;
    expect(r).toMatchObject({ id: rk.rung, asset: "BTC", direction: "down", barrier: 62_000, window: "weekend", seeded: true, market: rk.market });
    expect(r.live!.alt?.address).toBe(alt);
    expect(r.live!.keys).toEqual(rk);
    expect(r.seedUsd).toBe(20_000);
    expect(r.sigma).toBeGreaterThan(0);
    // a hint that does not match its own PDA is dropped
    expect(await data.market.getRung(rk.market)).toBeNull();
  });

  it("finds rungs and their lookup tables on-chain when the manifest lists neither", async () => {
    const bare = { ...hub.manifest!, rungs: undefined };
    const env = parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "localnet" });
    const d2 = createLiveSources(env, { rpc: net.rpc, phoenixRpc: null, manifest: bare, engine, fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch });
    await d2.live!.whenReady();
    expect(d2.live!.status.rungSource).toBe("scan");
    const [r] = await d2.market.listRungs();
    expect(r!.id).toBe(rk.rung);
    expect(r!.live!.alt?.address).toBe(alt);
    expect(net.calls.filter((m) => m === "getProgramAccounts").length).toBeGreaterThanOrEqual(2);
  });

  it("streams the print account as live ticks", async () => {
    const tick = await new Promise<NonNullable<ReturnType<typeof data.priceFeed.latest>>>((resolve) => {
      const off = data.priceFeed.subscribe("BTC", (t) => {
        off();
        resolve(t);
      });
    });
    expect(tick.source).toBe("pyth-push");
    expect(tick.price).toBeCloseTo(62_900, 6);
    expect(tick.print).toMatchObject({ account: push, owner: PYTH_RECEIVER_PRO, full: true, exponent: -8, defect: null });
  });

  it("quotes exactly what the program charges, then buys through the wallet signer", async () => {
    const now = BigInt((await clock()).now);
    await push_(now);
    await hub.feed.refresh(["BTC"]);
    const p = hub.feed.latest("BTC")!.print!;
    const [rung] = await data.market.listRungs();
    const cover = 100n * USD;
    // the exact ticket (no band) equals the VM suite's own Rust gate + quote + buy_cost
    const zero = exactQuote(engine, rung!.live!, p, cover, now, { slippageBps: 0 });
    expect(zero.blockers).toEqual([]);
    const wq = await vm.call("world_quote", { rung: { asset: rk.asset, direction: rk.direction, barrier_e8: rk.barrierE8, end_ts: rk.endTs, market_id: rk.marketId }, spot_e8: p.price, cover });
    expect([BigInt(wq.amount_in), BigInt(wq.premium), BigInt(wq.loading), wq.m_e4]).toEqual([zero.amountIn, zero.maxPremium, zero.ticket.loading, zero.ticket.pathMultE4]);
    // the board row carries the same exact quote (50 bps band by default)
    const row = liveLevelQuote(engine, rung!, p, 100, Number(now));
    expect(row.saleState).toBe("open");
    expect(row.fillable).toBe(true);
    const q = row.exact!;
    expect(q.amountIn).toBe(zero.amountIn + (zero.amountIn * 50n + 9_999n) / 10_000n);
    expect(q.maxPremium).toBeGreaterThanOrEqual(q.premium);
    expect(row.premium.totalUsd).toBeCloseTo(Number(q.premium) / 1e6, 9);

    const stages: string[] = [];
    const res = await buyClaim(hub.trade()!, q, walletOf(buyer), { onStage: (s) => stages.push(s) });
    expect(stages).toEqual(["building", "signing", "waiting-for-print", "sending", "confirming", "confirmed"]);
    expect(res.sent.size).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    // the program charged exactly the quoted premium at the banded amount_in
    expect([res.account.premium, res.account.amountIn, res.account.tokensOut, res.account.escrowed, res.account.owner]).toEqual([
      q.premium,
      q.amountIn,
      q.tokensOut,
      2n * cover,
      buyer.address,
    ]);
    bought.push({ claim: res.claim, q });
  });

  it("lists the wallet's claims from Claim accounts", async () => {
    const list = await data.claims.listClaims(buyer.address);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: bought[0]!.claim, status: "open", asset: "BTC", barrier: 62_000, cover: 100, simulated: false });
    expect(list[0]!.premiumUsd).toBeCloseTo(Number(bought[0]!.q.premium) / 1e6, 9);
    expect(await data.claims.listClaims(signer.cranker!.address)).toEqual([]);
  });

  it("refuses to send when the signed bounds no longer cover the buy", async () => {
    const now = BigInt((await clock()).now);
    await push_(now);
    await hub.feed.refresh(["BTC"]);
    await hub.reload();
    const [rung] = await data.market.listRungs();
    const q = exactQuote(engine, rung!.live!, hub.feed.latest("BTC")!.print!, 50n * USD, now, { slippageBps: 0 });
    // another buyer moves the pool before ours lands
    const other = await generateKeyPairSigner();
    await vm.call("fund", { address: other.address, lamports: 10_000_000_000 });
    await vm.call("give_usdc", { owner: other.address, amount: 5_000n * USD });
    await buyClaim(hub.trade()!, exactQuote(engine, rung!.live!, q.print, 100n * USD, now), walletOf(other));
    const before = net.sent.length;
    const err = await buyClaim(hub.trade()!, q, walletOf(buyer)).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/slippage band/);
    expect(net.sent.length, "nothing sent").toBe(before);
  });

  it("buys with a Kora fee payer: Kora signs first, the wallet second", async () => {
    const kora = await generateKeyPairSigner();
    await vm.call("fund", { address: kora.address, lamports: 10_000_000_000 });
    const calls: string[] = [];
    const koraFetch = (async (_url: string, init: { body: string }) => {
      const req = JSON.parse(init.body) as { id: number; method: string; params?: { transaction: string } };
      calls.push(req.method);
      const result =
        req.method === "getPayerSigner"
          ? { signer_address: kora.address, payment_address: kora.address }
          : await (async () => {
              const tx = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(req.params!.transaction, "base64")));
              const signed = await partiallySignTransaction([kora.keyPair], tx);
              return { signed_transaction: getBase64EncodedWireTransaction(signed), signer_pubkey: kora.address, lighthouse_assertion_added: false };
            })();
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
    }) as unknown as typeof fetch;
    const { KoraClient } = await import("@/lib/chain/kora");
    const env = { ...hub.trade()!, kora: new KoraClient("http://kora.test", koraFetch) };
    const now = BigInt((await clock()).now);
    await push_(now);
    await hub.feed.refresh(["BTC"]);
    await hub.reload();
    const [rung] = await data.market.listRungs();
    const q = exactQuote(engine, rung!.live!, hub.feed.latest("BTC")!.print!, 25n * USD, now);
    const lamportsBefore = (await vm.call("accounts", { addresses: [buyer.address] })).accounts[0].lamports as number;
    const res = await buyClaim(env, q, walletOf(buyer));
    expect(calls).toEqual(["getPayerSigner", "signTransaction"]);
    expect(res.account.premium).toBe(q.premium);
    const lamportsAfter = (await vm.call("accounts", { addresses: [buyer.address] })).accounts[0].lamports as number;
    // the buyer paid rent for its claim and token accounts, but not the transaction fee: Kora did
    const tx = net.sent[net.sent.length - 1]!.tx;
    expect(tx.transaction.message.accountKeys[0]).toBe(kora.address);
    expect(lamportsAfter).toBeLessThan(lamportsBefore);
    bought.push({ claim: res.claim, q });
  });

  it("sells a claim back at the replica's proceeds", async () => {
    const now = BigInt((await clock()).now);
    await vm.call("set_time", { ts: now + 300n });
    await hub.reload();
    const [rung] = await data.market.listRungs();
    const c = bought[1]!;
    const r = await sellBack(hub.trade()!, rung!.live!, c.claim, c.q.cover, walletOf(buyer));
    expect(r.account.status).toBe(3);
    expect(r.account.soldFor).toBeGreaterThanOrEqual(r.minOut);
    const list = await data.claims.listClaims(buyer.address);
    expect(list.find((x) => x.id === c.claim)).toMatchObject({ status: "sold" });
  });

  it("rebuilds a stranger's proof for the Verify page and verifies its signed payload in WASM", async () => {
    // a third wallet posts the real archived BTC print Full through rec2HHDD and proves, in one tx
    await vm.call("set_time", { ts: P_BTC + 3n });
    const j = JSON.parse(readFileSync(new URL("../../spikes/oracles/fixtures/archived_payload.btc_usd.json", import.meta.url), "utf8"));
    const message = hexToBytes(j.merkle_price_update.message_hex);
    const signed: SignedPrint = { vaa: hexToBytes(j.vaa_hex), message, proof: (j.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
    const priceUpdate = await generateKeyPairSigner();
    const claim = bought[0]!.claim;
    const proofClaims = [{ claim, ownerUsdc: await ata(buyer.address, ctx.keys.usdcMint) }];
    const pAddrs = await proofAltAddresses(proofClaims, { vaa: signed.vaa });
    const pAlt = (await vm.call("create_alt", { label: "app/proof", addresses: pAddrs })).address as Address;
    // The SDK's proveTouchTxs sets 202K CU for a post + 1-claim proof; this transaction measured
    // 180.6K–198.6K across runs (PDA bump searches vary with the random keys) and failed once with
    // ProgramFailedToComplete (CU exhausted). Same instructions, built here with 300K CU.
    const post = await postUpdateAtomicIx({ payer: signer.prover!, priceUpdate, writeAuthority: signer.prover!, print: signed });
    const prove = proveTouchIx(ctx, signer.prover!, rk, { rule: 0, priceA: { priceUpdate: priceUpdate.address }, claims: proofClaims });
    const msg = simpleTx(signer.prover!, [post, prove], 300_000, { lifetime: await lifetime() }, { [alt]: rungAltAddresses(ctx, rk), [pAlt]: pAddrs });
    // sent through the app's RPC so it is indexed like any transaction the app can see
    const w = await signAndEncode(msg);
    await net.rpc.sendTransaction(w.base64 as never, { encoding: "base64" }).send();

    const list = await data.claims.listClaims(buyer.address);
    expect(list.find((x) => x.id === claim)).toMatchObject({ status: "paid", proofId: claim });

    const proof = (await proofFromChain(net.rpc, ctx, claim))!;
    expect(proof).toMatchObject({ outcome: "paid", rule: "a", demo: false, claim: { asset: "BTC", direction: "down", barrier: 62_000, cover: 100 } });
    expect(proof.prove.signature).toBe(w.signature);
    expect(proof.prove.prover).toBe(signer.prover!.address);
    expect(proof.payout!.latencySeconds).toBe(3);
    expect(proof.prints).toHaveLength(1);
    const pr = proof.prints[0]!;
    expect(pr.payload).toBeDefined();
    // every prove_touch check, recomputed from the account bytes
    const bytes = Uint8Array.from(Buffer.from(pr.bytesBase64, "base64"));
    const run = checkPrint(
      bytes,
      { feedIdHex: FEED_IDS.BTC, direction: "down", barrierE8: toE8(62_000), t0: BigInt(proof.claim.t0), tEnd: BigInt(proof.claim.endsAt) },
      { owner: pr.owner, proveTime: BigInt(proof.prove.clockTime), rule: "a" },
    );
    expect(run.checks.filter((c) => !c.pass)).toEqual([]);
    // the router signatures and the Merkle path, verified in WASM (the browser's verifier)
    const verifier = await loadVerifierFromBytes(readFileSync(new URL("../public/wasm/airbag_verify.wasm", import.meta.url)));
    const v = await verifier.verifyArchivedPayload({
      vaa: Uint8Array.from(Buffer.from(pr.payload!.vaaBase64, "base64")),
      merkleUpdate: Uint8Array.from(Buffer.from(pr.payload!.merkleBase64, "base64")),
    });
    expect(v).toMatchObject({ ok: true, quorum: "3 of 5" });
    expect(v.signers).toHaveLength(3);
    expect(v.message?.publishTime).toBe(Number(P_BTC));

    // the live proof source finds it without an indexer
    const recent = await data.proofs.listRecent(5);
    expect(recent.map((s) => s.id)).toContain(claim);
  });

  it("builds the dashboard from the Vault and the escrows", async () => {
    await hub.reload();
    const m = chainMetrics(hub);
    expect(m.provenance).toBe("live");
    expect(m.claims).toMatchObject({ total: 3, paid: 1, sold: 1, open: 1 });
    expect(m.payouts.totalUsd).toBe(100);
    expect(m.reserve.openCoverUsd).toBe(100);
    const metrics = await data.metrics.getDashboard();
    expect(metrics.claims.total).toBe(3);
    const owned = claimsGen.getClaimDecoder();
    expect(owned).toBeDefined();
  });
});
