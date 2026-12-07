// @vitest-environment node
// Unit tests of the live data layer that need no VM: configuration, the deployment manifests,
// Kora's JSON-RPC client, Phoenix reads (recorded perp-api responses + Hawkeye return data from
// mainnet bytecode), the Wallet Standard signer, the transaction checks, and the WASM verifier.
import { readFileSync } from "node:fs";
import { HAWKEYE_PROGRAM, PLACEHOLDER_IDS, PYTH_RECEIVER_PRO, USDC_MINT } from "@airbag/sdk";
import {
  type Address,
  type Transaction,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { DEFAULT_RPC, explorerUrl, parseChainEnv } from "@/lib/chain/env";
import { KoraClient } from "@/lib/chain/kora";
import { ManifestError, isDeployed, parseManifest } from "@/lib/chain/manifest";
import { PhoenixReader, apiNumber, positionsFromView } from "@/lib/chain/phoenix";
import { checkAlt } from "@/lib/chain/deployment";
import { claimStatusOffset } from "@/lib/chain/proofs";
import { decodePrintAccount } from "@/lib/chain/prints";
import type { ChainRpc } from "@/lib/chain/rpc";
import { signAndSend, TxError, describeTxError } from "@/lib/chain/tx";
import { usdToUsdc } from "@/lib/chain/units";
import { ARCHIVED_BTC, ARCHIVED_SOL } from "@/lib/data/fixtures/archived-payloads";
import { windowLabel } from "@/lib/data/live";
import { parsePriceUpdateV2 } from "@/lib/pyth";
import { secondDecoderCheck, signedPayloadChecks } from "@/lib/signedChecks";
import { loadVerifierFromBytes } from "@/lib/verifier";
import { StandardWalletAdapter } from "@/lib/wallets";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));

describe("configuration", () => {
  it("defaults to mock data on localnet and reads the alias", () => {
    const e = parseChainEnv({});
    expect(e).toMatchObject({ data: "mock", cluster: "localnet", rpcUrl: DEFAULT_RPC.localnet, manifestUrl: "/deployments/localnet.json", walletChain: "solana:localnet", koraUrl: null });
    expect(parseChainEnv({ NEXT_PUBLIC_AIRBAG_DATA: "live" }).data).toBe("live");
    expect(parseChainEnv({ NEXT_PUBLIC_DATA: "mock", NEXT_PUBLIC_AIRBAG_DATA: "live" }).data).toBe("mock");
  });

  it("switches cluster by env and refuses values that would mislead", () => {
    const m = parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "mainnet-beta", NEXT_PUBLIC_INDEXER_URL: "https://idx.example/" });
    expect(m).toMatchObject({ cluster: "mainnet", rpcUrl: DEFAULT_RPC.mainnet, indexerUrl: "https://idx.example", walletChain: "solana:mainnet" });
    expect(parseChainEnv({ NEXT_PUBLIC_CLUSTER: "devnet" }).rpcUrl).toBe(DEFAULT_RPC.devnet);
    expect(() => parseChainEnv({ NEXT_PUBLIC_DATA: "sdk" })).toThrow(/not supported/);
    expect(() => parseChainEnv({ NEXT_PUBLIC_CLUSTER: "testnet" })).toThrow(/not supported/);
    expect(explorerUrl(m, "tx", "abc")).toBe("https://explorer.solana.com/tx/abc");
    expect(explorerUrl(parseChainEnv({}), "tx", "abc")).toContain("cluster=custom");
  });
});

describe("deployment manifests", () => {
  const shipped = (c: string) => parseManifest(JSON.parse(read(`../public/deployments/${c}.json`)), c as never);

  it("ships one valid manifest per cluster", () => {
    const local = shipped("localnet");
    expect(local).toMatchObject({ status: "deployed", programs: PLACEHOLDER_IDS, usdcMint: USDC_MINT });
    // devnet: deployed and bootstrapped on 2026-12-07 at the real program ids; collateral is the team's test mint (never USDC)
    const dev = shipped("devnet");
    expect(dev).toMatchObject({
      status: "deployed",
      programs: { rungs: "AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2", vault: "AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6", claims: "AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe" },
      collateral: { symbol: "dUSDC", decimals: 6, test: true },
    });
    expect(dev.usdcMint).not.toBe(USDC_MINT);
    expect(isDeployed(dev)).toBe(true);
    expect(isDeployed(local)).toBe(true);
    const main = shipped("mainnet");
    expect(main.status).toBe("not-deployed");
    // the Pro-compatible push accounts of spikes/oracles/NOTES.md §1.2
    expect(main.printAccounts).toEqual({
      BTC: "APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5",
      SOL: "7AviUf9nL62mcxNbQGKm4nKDQnPjswo6c5MX4D57HmyE",
      ETH: "7odryi4WfoMFHtv2eubdMgP1pqQMmdiXSK1N2tqZ2nRH",
    });
    for (const m of [local, main]) expect(m.features).toEqual({ attachedCover: false, nativeCatch: false, openAndAirbag: false });
  });

  it("rejects malformed or mismatched manifests", () => {
    const ok = JSON.parse(read("../public/deployments/localnet.json"));
    expect(() => parseManifest({ ...ok, schema: 2 })).toThrow(ManifestError);
    expect(() => parseManifest(ok, "mainnet")).toThrow(/for localnet/);
    expect(() => parseManifest({ ...ok, programs: { ...ok.programs, claims: "not-an-address" } })).toThrow(/programs.claims/);
    expect(() => parseManifest({ ...ok, printAccounts: { DOGE: ok.usdcMint } })).toThrow(/unknown asset/);
    expect(() => parseManifest({ ...ok, usdcMint: null })).toThrow(/usdcMint/);
  });

  it("accepts a rung lookup table only if it holds every address the rung needs", () => {
    const need = [PLACEHOLDER_IDS.rungs, PLACEHOLDER_IDS.vault] as Address[];
    expect(checkAlt({ active: true, addresses: [...need, USDC_MINT] }, need)).toBeNull();
    expect(checkAlt({ active: true, addresses: [need[0]!] }, need)).toMatch(/missing 1/);
    expect(checkAlt({ active: false, addresses: need }, need)).toMatch(/deactivated/);
  });

  it("labels windows from T and the product class", () => {
    expect(windowLabel(Date.UTC(2027, 0, 1) / 1000, 1)).toBe("Year-end");
    expect(windowLabel(Date.UTC(2026, 10, 30) / 1000, 0)).toBe("Weekend");
    expect(windowLabel(Date.UTC(2026, 10, 25, 18) / 1000, 1)).toMatch(/^Ends 2026-11-25 18:00 UTC$/);
  });

  it("locates Claim.status with the generated encoder (the paid-claims scan filter)", () => {
    // owner 32 + rung 32 + 8×u64 + i128 + 3×u64 + u16 + u8 + pubkey + u8 + i64 after the 8-byte discriminator
    expect(claimStatusOffset()).toBe(212);
  });
});

describe("print accounts", () => {
  it("decodes a mainnet Pro-compatible push account and flags what a buy may not cite", () => {
    const bytes = b64(read("../../spikes/oracles/fixtures/btc_usd.pro_compatible.snap1.b64").trim());
    const p = decodePrintAccount("BTC", "APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5" as Address, PYTH_RECEIVER_PRO, bytes);
    const ref = JSON.parse(read("../../spikes/oracles/fixtures/btc_usd.pro_compatible.snap1.json"));
    expect(p.defect).toBeNull();
    expect(p.full).toBe(true);
    expect([p.price, p.publishTime, p.writeAuthority]).toEqual([BigInt(ref.decoded.price), BigInt(ref.decoded.publish_time), ref.decoded.write_authority]);
    expect(decodePrintAccount("SOL", p.account, PYTH_RECEIVER_PRO, bytes).defect).toMatch(/not SOL\/USD/);
    expect(decodePrintAccount("BTC", p.account, "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou" as Address, bytes).defect).toMatch(/not a Pyth receiver/);
  });

  it("converts USD to USDC base units without float drift", () => {
    expect(usdToUsdc(25)).toBe(25_000_000n);
    expect(usdToUsdc(0.1 + 0.2)).toBe(300_000n);
    expect(() => usdToUsdc(-1)).toThrow();
  });
});

describe("Kora fee payer (JSON-RPC 2.0, solana-foundation/kora sdks/ts)", () => {
  it("asks for the payer signer and has a base64 transaction signed", async () => {
    const seen: { method: string; params: unknown }[] = [];
    const f = (async (_url: string, init: { body: string }) => {
      const r = JSON.parse(init.body);
      seen.push({ method: r.method, params: r.params });
      expect(r.jsonrpc).toBe("2.0");
      const result = r.method === "getPayerSigner" ? { signer_address: USDC_MINT, payment_address: USDC_MINT } : { signed_transaction: "AAA=", signer_pubkey: USDC_MINT, lighthouse_assertion_added: true };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }));
    }) as unknown as typeof fetch;
    const k = new KoraClient("http://kora.local", f);
    expect(await k.feePayer()).toBe(USDC_MINT);
    expect(await k.feePayer()).toBe(USDC_MINT); // cached
    expect(await k.signTransaction("BBB=")).toEqual({ signedTransaction: "AAA=", signer: USDC_MINT, modified: true });
    expect(seen).toEqual([
      { method: "getPayerSigner", params: undefined },
      { method: "signTransaction", params: { transaction: "BBB=" } },
    ]);
  });

  it("surfaces JSON-RPC and HTTP errors", async () => {
    const err = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "program not allowed" } }))) as unknown as typeof fetch;
    await expect(new KoraClient("x", err).signTransaction("A")).rejects.toThrow(/program not allowed \(-32000\)/);
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(new KoraClient("x", down).feePayer()).rejects.toThrow(/HTTP 503/);
  });
});

describe("Phoenix positions (perp-api + Hawkeye)", () => {
  const view = JSON.parse(read("./fixtures/perp-api/view_trader.json")).response;
  const snapshot = JSON.parse(read("../../clients/ts/test/fixtures/phoenix_trader_snapshot.json"));

  it("maps a recorded /v1/view/trader response to positions", () => {
    const [p] = positionsFromView(view, "x", 9);
    expect(p).toMatchObject({
      traderAccount: "DnVTGSiJRV85q4d4PvVFFwCHwnM3mD9pUMSn7hLQGm4T",
      subaccountIndex: 1,
      accountKind: "isolated",
      market: "BTC",
      side: "long",
      sizeBase: 0.0076,
      entryPrice: 64_329,
      liquidationPrice: 55_251,
      collateralUsd: 74.245642,
    });
    expect(p!.markPrice).toBeCloseTo(471.58 / 0.0076, 6);
    expect(p!.maintenance).toBeCloseTo(5.89475 / 471.58, 9);
    expect(apiNumber({ value: 5525100, decimals: 2 })).toBe(55_251);
  });

  it("enumerates subaccounts with positions, then replaces the API line with Hawkeye's", async () => {
    const state = JSON.parse(read("./fixtures/perp-api/trader_state.json")).response;
    const authority = state.authority as Address;
    // give subaccount 1 an open position (the recorded state had none that day)
    state.snapshot.subaccounts.push({ subaccountIndex: 1, margin: { positions: { BTC: {} } } });
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      const body = url.includes("/v1/trader/state/") ? state : url.includes("/v1/view/trader/") ? view : url.includes("/exchange/keys") ? { globalConfig: USDC_MINT, perpAssetMap: USDC_MINT, globalTraderIndex: [USDC_MINT], activeTraderBuffer: [USDC_MINT] } : null;
      return body ? new Response(JSON.stringify(body)) : new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const ret = Buffer.from(snapshot.hawkeye_views.view_liquidation_price.return_hex, "hex").toString("base64");
    const rpc = createSolanaRpcFromTransport(async ({ payload }) => {
      const { id, method } = payload as { id: number; method: string };
      expect(method).toBe("simulateTransaction");
      return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: { err: null, logs: [], accounts: null, unitsConsumed: 27601, returnData: { programId: HAWKEYE_PROGRAM, data: [ret, "base64"] } } } } as never;
    }) as unknown as ChainRpc;
    const r = await new PhoenixReader("https://perp-api.test", rpc, f).read(authority);
    // subaccount 0 has an empty positions map and is skipped; subaccount 1 is read
    expect(urls.filter((u) => u.includes("/v1/view/trader/"))).toHaveLength(1);
    expect(r.positions).toHaveLength(1);
    expect(r.checks[0]).toMatchObject({ asset: "BTC", status: 1, hawkeyeLiquidation: 55_251, hawkeyeMark: 62_040, error: null });
    expect(r.positions[0]!.markPrice).toBe(62_040);
    expect(r.provenance).toBe("live");
    expect(r.note).toMatch(/1 of 1 liquidation line re-checked on-chain/);
  });
});

describe("Wallet Standard signing and the send checks", () => {
  async function fakeWallet(opts: { tamper?: boolean } = {}) {
    const kp = await generateKeyPairSigner();
    const account = { address: kp.address, publicKey: new Uint8Array(32), chains: ["solana:mainnet"] as const, features: [] as const };
    const chainsSeen: (string | undefined)[] = [];
    const wallet = {
      version: "1.0.0" as const,
      name: "Test Wallet",
      icon: "data:image/svg+xml;base64,AA==" as const,
      chains: ["solana:mainnet"] as const,
      accounts: [account],
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
        "solana:signTransaction": {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs: { transaction: Uint8Array; chain?: string }[]) =>
            Promise.all(
              inputs.map(async (i) => {
                chainsSeen.push(i.chain);
                let tx = getTransactionDecoder().decode(i.transaction) as Transaction;
                if (opts.tamper) tx = { ...tx, messageBytes: new Uint8Array([...tx.messageBytes].map((b, k) => (k === tx.messageBytes.length - 1 ? b ^ 1 : b))) as never };
                return { signedTransaction: new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], tx))) };
              }),
            ),
        },
      },
    };
    return { kp, adapter: new StandardWalletAdapter(wallet as never), chainsSeen };
  }

  function msgFor(payer: Address) {
    return pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(createNoopSigner(payer), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 10n }, m),
      (m) => appendTransactionMessageInstructions([], m),
    );
  }

  it("signs serialized v0 transactions and passes the chain only when the account supports it", async () => {
    const { kp, adapter, chainsSeen } = await fakeWallet();
    const acct = await adapter.connect();
    expect(acct.address).toBe(kp.address);
    const unsigned = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msgFor(kp.address))));
    const [signed] = await adapter.signTransactions(acct, [unsigned], "solana:mainnet");
    expect(getTransactionDecoder().decode(signed!).signatures[kp.address]).toBeTruthy();
    await adapter.signTransactions(acct, [unsigned], "solana:localnet");
    expect(chainsSeen).toEqual(["solana:mainnet", undefined]);
  });

  it("refuses to send what the wallet changed, before any RPC call", async () => {
    const { kp, adapter } = await fakeWallet({ tamper: true });
    const acct = await adapter.connect();
    const rpc = new Proxy({}, { get: () => () => ({ send: () => Promise.reject(new Error("must not be called")) }) }) as unknown as ChainRpc;
    const user = { address: kp.address, label: "t", signTransactions: (t: Uint8Array[]) => adapter.signTransactions(acct, t, "solana:mainnet") };
    await expect(signAndSend([msgFor(kp.address) as never], user, { rpc })).rejects.toThrow(/changed the transaction/);
  });

  it("reads the program's error message from Anchor logs", () => {
    const e = describeTxError({ message: "Transaction simulation failed", context: { logs: ["Program log: AnchorError occurred. Error Code: PremiumAboveMax. Error Number: 6011. Error Message: premium above the buyer's maximum."] } });
    expect(e).toBeInstanceOf(TxError);
    expect(e.message).toBe("premium above the buyer's maximum");
  });
});

describe("WASM print verifier (app/verifier = spikes/oracles/decoder)", () => {
  const wasm = readFileSync(new URL("../public/wasm/airbag_verify.wasm", import.meta.url));

  it("verifies both archived mainnet payloads and rejects a tampered one", async () => {
    const v = await loadVerifierFromBytes(wasm);
    for (const [p, feed] of [[ARCHIVED_BTC, "BTC/USD"], [ARCHIVED_SOL, "SOL/USD"]] as const) {
      const r = await v.verifyArchivedPayload({ vaa: b64(p.vaaBase64), merkleUpdate: b64(p.merkleBase64) });
      expect(r).toMatchObject({ ok: true, quorum: "3 of 5", validSignatures: 3, guardianSetIndex: 1, emitterChain: 26 });
      expect(r.message?.feed).toBe(feed);
    }
    const bad = b64(ARCHIVED_BTC.merkleBase64);
    bad[44] = bad[44]! ^ 1;
    expect((await v.verifyArchivedPayload({ vaa: b64(ARCHIVED_BTC.vaaBase64), merkleUpdate: bad })).ok).toBe(false);
  });

  it("decodes accounts like lib/pyth.ts and ties the signed message to the account", async () => {
    const v = await loadVerifierFromBytes(wasm);
    const bytes = b64(read("../../spikes/oracles/fixtures/btc_usd.core.snap1.b64").trim());
    const ts = parsePriceUpdateV2(bytes);
    if (!ts.ok) throw new Error("fixture does not parse");
    expect(secondDecoderCheck(await v.decodePriceUpdate(bytes), ts.value).pass).toBe(true);
    // the archived BTC print against an account image of the same message: every row passes
    const sig = await v.verifyArchivedPayload({ vaa: b64(ARCHIVED_BTC.vaaBase64), merkleUpdate: b64(ARCHIVED_BTC.merkleBase64) });
    const { encodePriceUpdateV2 } = await import("@/lib/pyth");
    const m = sig.message!;
    const image = encodePriceUpdateV2({
      writeAuthority: new Uint8Array(32),
      verification: { kind: "Full" },
      feedIdHex: m.feedId,
      price: BigInt(m.price),
      conf: BigInt(m.conf),
      exponent: m.exponent,
      publishTime: BigInt(m.publishTime),
      prevPublishTime: BigInt(m.prevPublishTime),
      emaPrice: 0n,
      emaConf: 0n,
      postedSlot: 1n,
    });
    const acc = parsePriceUpdateV2(image);
    if (!acc.ok) throw new Error("image");
    expect(signedPayloadChecks(sig, acc.value).every((c) => c.pass)).toBe(true);
    // a different account (the Core snapshot) does not match the signed message
    expect(signedPayloadChecks(sig, ts.value).find((c) => c.id === "sig-matches-account")?.pass).toBe(false);
  });
});

describe("indexer client (routes and shapes of indexer/src/api.ts, queries.ts)", () => {
  function fakeIndexer(routes: Record<string, unknown>) {
    const seen: string[] = [];
    const f = (async (url: string) => {
      const path = url.replace("https://idx.test", "");
      seen.push(path);
      const body = routes[path];
      return body === undefined ? new Response("", { status: 404 }) : new Response(JSON.stringify(body));
    }) as unknown as typeof fetch;
    return { seen, f };
  }

  it("reads rung and claim addresses, payouts and signed prints", async () => {
    const { IndexerClient } = await import("@/lib/chain/indexer");
    const { seen, f } = fakeIndexer({
      "/v1/rungs?limit=1000": { total: 1, rungs: [{ rung: PLACEHOLDER_IDS.rungs, market: USDC_MINT }] },
      [`/v1/claims?owner=${USDC_MINT}&limit=500`]: { total: 1, claims: [{ claim: PLACEHOLDER_IDS.claims, owner: USDC_MINT }] },
      "/v1/payouts?limit=5": { payouts: [{ claim: "C1", signature: "S1", slot: 9, block_time: 100, latency_s: 4, rung: "R", owner: "O", prover: "P" }, { claim: 3 }] },
      "/v1/verify/C1": { print: { vaaHex: "01", messageHex: "00", merkleProof: ["ab"], publishTime: 7, signature: "S0" } },
    });
    const ix = new IndexerClient("https://idx.test", f);
    expect(await ix.rungs()).toEqual([PLACEHOLDER_IDS.rungs]);
    expect(await ix.claimsOf(USDC_MINT)).toEqual([PLACEHOLDER_IDS.claims]);
    expect(await ix.proofs(5)).toEqual([{ claim: "C1", signature: "S1", slot: 9, blockTime: 100, rung: "R", owner: "O", prover: "P", latencySeconds: 4 }]);
    expect(await ix.signedPrint("C1")).toEqual({ vaaHex: "01", messageHex: "00", merkleProof: ["ab"], publishTime: 7, signature: "S0" });
    await expect(ix.signedPrint("nope")).rejects.toThrow(/HTTP 404/);
    expect(seen).toHaveLength(5);
  });

  it("maps the indexer dashboard, cumulative latency buckets included", async () => {
    const { dashboardFromIndexer, latencyBins } = await import("@/lib/chain/indexer");
    expect(latencyBins([{ le: 1, count: 0 }, { le: 2, count: 1 }, { le: 5, count: 3 }], 4).map((b) => [b.label, b.count])).toEqual([
      ["0–1 s", 0],
      ["1–2 s", 1],
      ["2–5 s", 2],
      ["5 s +", 1],
    ]);
    const m = dashboardFromIndexer(
      {
        claims: { total: 4, byStatus: { open: 1, paid: 1, expired: 1, sold: 1 }, coverSold: 200_000_000, paidCover: 50_000_000, outsideBuyers: 3, teamBuyers: 1 },
        vault: { reserveUsdc: 3_000_000_000, lockedTotal: 50_000_000 },
        pmAmm: { fee_paying_usdc: 120_000_000, fee_free_tokens: 7_000_000, fees: { pm_dao: 1_200_000, pm_creator: 1_200_000 } },
        latency: { n: 1, seconds: { p50: 4, p90: 4 }, histogram: [{ le: 5, count: 1 }] },
        calibration: { resolved: 0, meanPredicted: null, realizedRate: null },
      },
      null,
    );
    expect(m).toMatchObject({
      provenance: "live",
      wallets: { outside: 3, team: 1 },
      claims: { total: 4, open: 1, paid: 1, expired: 1, sold: 1, avgCoverUsd: 50 },
      payouts: { count: 1, totalUsd: 50, medianSeconds: 4, p95Seconds: 4, tailLabel: "p90" },
      reserve: { reserveUsd: 3000, openCoverUsd: 50 },
      volume: { feePayingUsd: 120, feeFreeUsd: 7 },
      fees: { daoUsd: 1.2, creatorUsd: 1.2 },
      reliability: [],
    });
    expect(m.tables).toBeUndefined();
    // after a tables roll: the active version (and a staged one) from the indexer's /v1/dashboard
    const rolled = dashboardFromIndexer(
      {
        claims: { total: 0, byStatus: { open: 0, paid: 0, expired: 0, sold: 0 }, coverSold: 0, paidCover: 0, outsideBuyers: 0, teamBuyers: 0 },
        vault: { reserveUsdc: 0, lockedTotal: 0 },
        pmAmm: { fee_paying_usdc: 0, fee_free_tokens: 0, fees: {} },
        latency: { n: 0, seconds: { p50: null, p90: null }, histogram: [] },
        calibration: { resolved: 0, meanPredicted: null, realizedRate: null },
        tables: { activeVersion: 2, activeAddress: USDC_MINT, pendingVersion: 3, pendingActivatesAt: 1_800_000_000 },
      } as never,
      null,
    );
    expect(rolled.tables).toEqual({ activeVersion: 2, pendingVersion: 3, pendingActivatesAt: 1_800_000_000 });
    // an indexer with the effective ETA (docs/TABLES.md V2.19 S4): the dashboard shows that one, not the stored activates_at
    const effective = dashboardFromIndexer(
      {
        claims: { total: 0, byStatus: { open: 0, paid: 0, expired: 0, sold: 0 }, coverSold: 0, paidCover: 0, outsideBuyers: 0, teamBuyers: 0 },
        vault: { reserveUsdc: 0, lockedTotal: 0 },
        pmAmm: { fee_paying_usdc: 0, fee_free_tokens: 0, fees: {} },
        latency: { n: 0, seconds: { p50: null, p90: null }, histogram: [] },
        calibration: { resolved: 0, meanPredicted: null, realizedRate: null },
        tables: { activeVersion: 1, activeAddress: USDC_MINT, pendingVersion: 2, pendingActivatesAt: 1_800_003_600, pendingEffectiveActivatesAt: 1_800_259_200 },
      } as never,
      null,
    );
    expect(effective.tables).toEqual({ activeVersion: 1, pendingVersion: 2, pendingActivatesAt: 1_800_259_200 });
  });

  it("takes rung addresses from the indexer and lookup tables from the manifest", async () => {
    const { IndexerClient } = await import("@/lib/chain/indexer");
    const { discoverRungs } = await import("@/lib/chain/deployment");
    const manifest = parseManifest({ ...JSON.parse(read("../public/deployments/localnet.json")), rungs: [{ address: PLACEHOLDER_IDS.rungs, alt: USDC_MINT }] });
    const { f } = fakeIndexer({ "/v1/rungs?limit=1000": { rungs: [{ rung: PLACEHOLDER_IDS.rungs }, { rung: PLACEHOLDER_IDS.vault }] } });
    const r = await discoverRungs(null as never, null as never, manifest, new IndexerClient("https://idx.test", f));
    expect(r).toEqual({ source: "indexer", hints: [{ address: PLACEHOLDER_IDS.rungs, alt: USDC_MINT }, { address: PLACEHOLDER_IDS.vault, alt: null }] });
  });
});

describe("live hub on a cluster where Airbag is not deployed", () => {
  it("reports not-deployed, still watches the manifest's print accounts, and never scans", async () => {
    const { createLiveSources } = await import("@/lib/data/live");
    const methods: string[] = [];
    const rpc = createSolanaRpcFromTransport(async ({ payload }) => {
      const { id, method } = payload as { id: number; method: string };
      methods.push(method);
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "offline test" } } as never;
    }) as unknown as ChainRpc;
    const env = parseChainEnv({ NEXT_PUBLIC_DATA: "live", NEXT_PUBLIC_CLUSTER: "mainnet" });
    const manifest = parseManifest(JSON.parse(read("../public/deployments/mainnet.json")), "mainnet");
    const d = createLiveSources(env, { rpc, phoenixRpc: null, manifest });
    await d.live!.whenReady();
    expect(d.live!.status.phase).toBe("not-deployed");
    expect(d.live!.feed.accountOf("BTC")).toBe("APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5");
    expect(await d.market.listRungs()).toEqual([]);
    expect(await d.claims.listClaims(USDC_MINT)).toEqual([]);
    expect(methods).not.toContain("getProgramAccounts");
    await expect(d.metrics.getDashboard()).rejects.toThrow(/not deployed/);
  });
});
