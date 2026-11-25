// A local JSON-RPC endpoint backed by the VM suite's deployment, for running the live app in a
// browser without a validator: `node scripts/vm-localnet.mts` (Node ≥ 23 runs .ts directly), then
// build or run the app with
//   NEXT_PUBLIC_DATA=live NEXT_PUBLIC_CLUSTER=localnet NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8899 \
//   NEXT_PUBLIC_AIRBAG_MANIFEST_URL=http://127.0.0.1:8899/manifest.json
//
// What it runs: clients/ts/vm-bridge (tests/litesvm World: our SBF programs at the real program ids,
// the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs). Acting as the keepers, it
// starts the volatility samplers, creates and seeds four rungs (a BTC weekend cover level and BTC
// and SOL year-end ladder levels), initialises their escrows, publishes their lookup tables and a
// manifest, and keeps two Pyth print accounts fresh (one per asset, re-posted every 2 s at the
// price the pools were seeded at, like the mainnet push accounts). `requestAirdrop` also credits
// 1,000 test USDC so a localnet burner wallet can buy. Nothing leaves this machine.
//
// Requires the bridge binary: `pnpm --filter @airbag/sdk test:vm` builds it once (~3 min).
import { createServer } from "node:http";
import {
  ASSET,
  CU,
  FEED_IDS,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  PLACEHOLDER_IDS,
  USDC_MINT,
  airbagContext,
  createAndSeedRungTx,
  deploymentAltAddresses,
  fxToNumber,
  gateEntry,
  initRungEscrowIx,
  loadAirbagEngine,
  randomMarketId,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  signAndEncode,
  simpleTx,
  volSampleIx,
  type RungKeys,
} from "@airbag/sdk";
import { type Address, type KeyPairSigner, createKeyPairSignerFromBytes } from "@solana/kit";
import { VmBridge, VmRpc, bridgeAvailable } from "../tests/vm/bridge.ts";

const PORT = Number(process.env.PORT ?? 8899);
const USD = 1_000_000n;

if (!bridgeAvailable()) {
  console.error("clients/ts/vm-bridge is not built: run `pnpm --filter @airbag/sdk test:vm` once.");
  process.exit(1);
}

const vm = new VmBridge();
const net = new VmRpc(vm);
const engine = await loadAirbagEngine();
const wall = () => BigInt(Math.floor(Date.now() / 1000));
const start = wall() - 4n * 86_400n - 3_600n;
const boot = await vm.call("boot", { start });
const signer: Record<string, KeyPairSigner> = {};
for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) {
  signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
}
const ctx = await airbagContext();
for (const a of [...deploymentAltAddresses(ctx), ctx.keys.vault, ctx.keys.reserve]) net.known.add(a);

const clock = async () => (await vm.call("clock")) as unknown as { now: number; blockhash: string };
const lifetime = async () => ({ blockhash: (await clock()).blockhash as never, lastValidBlockHeight: 1n << 62n });
async function send(label: string, msg: Parameters<typeof signAndEncode>[0]) {
  const w = await signAndEncode(msg);
  const r = await vm.call("send", { tx: w.base64 });
  if (!r.success) throw new Error(`${label}: ${r.error}\n${(r.logs as string[]).slice(-15).join("\n")}`);
}
const feed = (asset: number) => (asset === ASSET.BTC ? FEED_IDS.BTC : FEED_IDS.SOL);
async function inject(label: string, asset: number, priceE8: bigint, publish: bigint, prev?: bigint): Promise<Address> {
  const r = await vm.call("inject_print", { label, feed: feed(asset), price_e8: priceE8, publish_time: publish, prev_publish_time: prev });
  return r.address as Address;
}
async function account(a: Address): Promise<Uint8Array> {
  const r = await vm.call("accounts", { addresses: [a] });
  return Uint8Array.from(Buffer.from((r.accounts as { data: string }[])[0]!.data, "base64"));
}

// ---- spot prices: the Phoenix snapshot marks of spikes/phoenix/NOTES.md §7 (BTC 62,034, SOL 73.19)
const SPOT: Record<number, bigint> = { [ASSET.BTC]: 6_203_400_000_000n, [ASSET.SOL]: 7_319_000_000n };

// ---- volatility samplers: Start, then one in-order grid sample per minute (vol_max_staleness 30 min)
const lastGrid: Record<number, bigint> = {};
async function sample(asset: number, grid: bigint, prev: bigint) {
  const pu = await inject(`keeper/vol/${asset}/${grid}`, asset, SPOT[asset]!, grid, prev);
  await send(`vol_sample ${asset}`, simpleTx(signer.cranker!, [volSampleIx(ctx, asset, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
  lastGrid[asset] = grid;
}
let now = wall();
const g0 = (now / 60n) * 60n - 120n;
await vm.call("set_time", { ts: g0 + 2n });
for (const a of [ASSET.BTC, ASSET.SOL]) await sample(a, g0, g0 - 1n);
await vm.call("set_time", { ts: g0 + 62n });
for (const a of [ASSET.BTC, ASSET.SOL]) await sample(a, g0 + 60n, g0 + 59n);
now = g0 + 62n;

// ---- rungs: BTC weekend cover (−6%, next Monday 00:00 UTC), year-end ladder levels
function nextMonday(t: bigint): bigint {
  const d = new Date(Number(t) * 1000);
  const days = (8 - d.getUTCDay()) % 7 || 7;
  return BigInt(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days) / 1000);
}
const yearEnd = BigInt(Date.UTC(new Date().getUTCFullYear() + 1, 0, 1) / 1000);
const specs: { asset: number; direction: 0 | 1; move: number; endTs: bigint; cls: number; name: string }[] = [
  { asset: ASSET.BTC, direction: 0, move: -0.06, endTs: nextMonday(now), cls: PRODUCT_CLASS.COVER, name: "BTC WEEKEND DOWN" },
  { asset: ASSET.BTC, direction: 0, move: -0.12, endTs: yearEnd, cls: PRODUCT_CLASS.LADDER, name: "BTC YEAR-END DOWN" },
  { asset: ASSET.BTC, direction: 1, move: 0.12, endTs: yearEnd, cls: PRODUCT_CLASS.LADDER, name: "BTC YEAR-END UP" },
  { asset: ASSET.SOL, direction: 0, move: -0.15, endTs: yearEnd, cls: PRODUCT_CLASS.LADDER, name: "SOL YEAR-END DOWN" },
];
const tables = rungsGen.getTablesDecoder().decode(await account(ctx.tables)).params;
const rungs: { rk: RungKeys; alt: Address }[] = [];
for (const s of specs) {
  const spot = SPOT[s.asset]!;
  const unit = s.asset === ASSET.BTC ? 100_000_000_000n : 100_000_000n; // round barriers to $1,000 / $1
  const barrierE8 = (BigInt(Math.round(Number(spot) * (1 + s.move))) / unit) * unit;
  const rk = await rungKeys(ctx.ids, { asset: s.asset, direction: s.direction, barrierE8, endTs: s.endTs, marketId: randomMarketId() });
  const vol = rungsGen.getVolStateDecoder().decode(await account(ctx.vol[s.asset]!));
  const entry = gateEntry(engine, tables, { asset: s.asset, direction: s.direction, barrierE8, endTs: s.endTs }, { price: spot, exponent: -8 }, vol.varBits, now)!;
  const g = engine.gateDstar(s.direction, spot, -8, barrierE8, vol.varBits, entry.smileE4, s.endTs - now);
  const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
  const seedPrint = await inject(`keeper/seed/${s.name}`, s.asset, spot, now - 1n);
  await send(
    `create + seed ${s.name}`,
    createAndSeedRungTx({
      ctx,
      factory: signer.factory!,
      keeper: signer.keeper!,
      rk,
      seedPriceBps: seedBps,
      seedAmount: 5_000n * USD,
      name: s.name,
      productClass: s.cls,
      print: { priceUpdate: seedPrint, receiver: PYTH_RECEIVER_PRO },
      deploymentAlt: { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) },
      lifetime: await lifetime(),
    }),
  );
  await send(`init escrow ${s.name}`, simpleTx(signer.cranker!, [initRungEscrowIx(ctx, signer.cranker!, rk)], 200_000, { lifetime: await lifetime() }));
  const alt = (await vm.call("create_alt", { label: `rung/${s.name}`, addresses: rungAltAddresses(ctx, rk) })).address as Address;
  for (const a of [rk.rung, rk.market, alt]) net.known.add(a);
  rungs.push({ rk, alt });
  console.log(`${s.name}: barrier ${Number(barrierE8) / 1e8}, D* ${(seedBps / 100).toFixed(2)}%, rung ${rk.rung}`);
}

// ---- push accounts (fresh every 2 s) and the clock: the VM follows wall time
const push: Record<number, Address> = {};
async function keeperTick() {
  const t = wall();
  const c = await clock();
  if (BigInt(c.now) < t) await vm.call("set_time", { ts: t });
  for (const a of [ASSET.BTC, ASSET.SOL]) {
    push[a] = await inject(`push/${a}`, a, SPOT[a]!, t - 1n);
    // one crossing print per due grid point; after a pause it spans every missed point (prev = last + 1)
    const last = lastGrid[a]!;
    const grid = last + 60n * ((t - 2n - last) / 60n);
    if (grid > last) await sample(a, grid, last + 1n).catch((e) => console.error(String(e).split("\n")[0]));
  }
}
await keeperTick();

const manifest = {
  schema: 1,
  cluster: "localnet",
  status: "deployed",
  note: "LiteSVM deployment served by app/scripts/vm-localnet.mts (the VM suite's World).",
  programs: PLACEHOLDER_IDS,
  usdcMint: USDC_MINT,
  printAccounts: { BTC: push[ASSET.BTC], SOL: push[ASSET.SOL] },
  rungs: rungs.map((r) => ({ address: r.rk.rung, alt: r.alt })),
  features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
  flightBuilder: null,
};

// Requests are handled one at a time so the clock never moves between a blockhash and its send.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
  const p = queue.then(f, f);
  queue = p.catch(() => undefined);
  return p;
};
let lastTx = 0;
setInterval(() => {
  // keep prints fresh, but leave the clock alone for 20 s after a blockhash was handed out
  if (Date.now() - lastTx > 20_000) void serial(keeperTick).catch((e) => console.error(String(e).split("\n")[0]));
  else void serial(async () => {
    for (const a of [ASSET.BTC, ASSET.SOL]) push[a] = await inject(`push/${a}`, a, SPOT[a]!, BigInt((await clock()).now) - 1n);
  });
}, 2_000);

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, solana-client", "access-control-allow-methods": "GET, POST, OPTIONS" };
createServer((req, res) => {
  if (req.method === "OPTIONS") return void res.writeHead(204, cors).end();
  if (req.method === "GET" && req.url?.startsWith("/manifest.json")) {
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    return void res.end(JSON.stringify(manifest));
  }
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const reqs = JSON.parse(body || "{}");
    const one = async (r: { id: number; method: string; params?: unknown[] }) => {
      try {
        const result = await serial(async () => {
          if (r.method === "getLatestBlockhash") lastTx = Date.now();
          if (r.method === "requestAirdrop") {
            const [to, lamports] = r.params as [string, number];
            await vm.call("fund", { address: to, lamports });
            await vm.call("give_usdc", { owner: to, amount: 1_000n * USD });
            net.known.add(to);
            return "1111111111111111111111111111111111111111111111111111111111111111";
          }
          return net.handle(r.method, (r.params ?? []) as never[]);
        });
        return { jsonrpc: "2.0", id: r.id, result };
      } catch (e) {
        const err = e as { code?: number; message?: string; data?: unknown };
        return { jsonrpc: "2.0", id: r.id, error: { code: err.code ?? -32603, message: err.message ?? String(e), data: err.data } };
      }
    };
    const out = Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs);
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    res.end(JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  });
}).listen(PORT, "127.0.0.1", () => console.log(`VM JSON-RPC on http://127.0.0.1:${PORT} · manifest at /manifest.json`));
