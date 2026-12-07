// Records the indexer's test fixtures from the VM suite's own deployment.
//
// clients/ts/vm-bridge (built by `pnpm --filter @airbag/sdk test:vm`) boots
// tests/litesvm's World: our SBF programs at the real program ids next to the
// mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs. Every transaction
// below is built and signed by @airbag/sdk and executed by LiteSVM; nothing is
// sent to any cluster. Each one is written out in the exact shape of a JSON-RPC
// `getTransaction(sig, { encoding: 'json', maxSupportedTransactionVersion: 0 })`
// result (signatures, header, ALT lookups, inner instructions with stack heights,
// logs, lamport and SPL token balances before/after, CU), and the accounts the
// indexer reads are captured after every transaction as deltas, so the tests can
// replay the chain through getSignaturesForAddress / getTransaction /
// getMultipleAccounts at any slot.
//
// Usage: node scripts/record-fixtures.ts [out.json]   (default test/fixtures/vm_lifecycle.json)
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  type Address,
  type KeyPairSigner,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from '@solana/kit';
import {
  ASSET,
  type AirbagContext,
  type AirbagEngine,
  type AirbagTransactionMessage,
  CU,
  FEED_IDS,
  PLACEHOLDER_IDS,
  PRODUCT_CLASS,
  PYTH_RECEIVER_PRO,
  type RungKeys,
  type SignedPrint,
  SwapDirection,
  accrueIx,
  airbagContext,
  ata,
  buyClaimTx,
  claimPda,
  claimResidualsIx,
  closeClaimIx,
  collectIx,
  createAndSeedRungTx,
  decodeRungState,
  deploymentAltAddresses,
  expireBatchTxs,
  finalLockIx,
  forwardCreatorFeesIx,
  fxFromNumber,
  fxToNumber,
  gateEntry,
  hexToBytes,
  initRungEscrowIx,
  loadAirbagEngine,
  parsePriceFeedMessage,
  proofAltAddresses,
  proveTouchTxs,
  randomMarketId,
  reanchorIx,
  recordCheckpointIx,
  rungAltAddresses,
  rungKeys,
  rungs as rungsGen,
  sellBackIx,
  settleRungsTxs,
  signAndEncode,
  simpleTx,
  spotForAnchorZ,
  sweepFeesIx,
  ticketQuote,
  tripBreakerIx,
  USDC_MINT,
  vault as vaultGen,
  volSampleIx,
} from '@airbag/sdk';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BRIDGE_BIN = `${ROOT}clients/ts/vm-bridge/target/debug/airbag-vm-bridge`;
const OUT = process.argv[2] ?? fileURLToPath(new URL('../test/fixtures/vm_lifecycle.json', import.meta.url));

const P_BTC = 1_795_132_800n; // the archived BTC/USD print (61,916.38), 2026-11-20T00:00:00Z
const USD = 1_000_000n;
const B_A = 6_200_000_000_000n; // cover rung "BTC ≤ 62,000"   (touched by the archived print)
const B_B = 6_185_000_000_000n; // ladder rung "BTC ≤ 61,850"  (not touched)
const T_END = P_BTC + 1_800n;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

type Reply = Record<string, any> & { ok: boolean; error?: string };

class VmBridge {
  private proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (r: Reply) => void>();
  private next = 1;
  stderr = '';
  constructor() {
    this.proc = spawn(BRIDGE_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (d) => (this.stderr += d.toString()));
    createInterface({ input: this.proc.stdout }).on('line', (line) => {
      const r = JSON.parse(line) as Reply;
      const cb = this.pending.get(r.id);
      if (cb) {
        this.pending.delete(r.id);
        cb(r);
      }
    });
  }
  call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.next++;
    const body = JSON.stringify({ id, cmd, ...args }, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    return new Promise((resolve, reject) => {
      this.pending.set(id, (r) => (r.ok ? resolve(r) : reject(new Error(`${cmd}: ${r.error}\n${this.stderr.slice(-2000)}`))));
      this.proc.stdin.write(body + '\n');
    });
  }
  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

interface RawAccount {
  owner: string;
  lamports: number;
  data: string;
}

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));
const bs58 = getBase58Decoder();

/** SPL token account image → (mint, owner, amount), or null. */
function tokenAccount(a: RawAccount | null): { mint: string; owner: string; amount: bigint } | null {
  if (!a || a.owner !== TOKEN_PROGRAM) return null;
  const d = b64(a.data);
  if (d.length !== 165) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { mint: bs58.decode(d.subarray(0, 32)), owner: bs58.decode(d.subarray(32, 64)), amount: v.getBigUint64(64, true) };
}

async function main() {
  if (!existsSync(BRIDGE_BIN)) {
    throw new Error(`VM bridge not built: ${BRIDGE_BIN}\nRun: pnpm --filter @airbag/sdk test:vm (builds clients/ts/vm-bridge)`);
  }
  const vm = new VmBridge();
  const engine: AirbagEngine = await loadAirbagEngine();
  const ctx: AirbagContext = await airbagContext({ usdcMint: USDC_MINT }); // the VM deployment's collateral (tests/litesvm env.rs)
  const boot = await vm.call('boot', { start: P_BTC - 4n * 86_400n - 3_600n });
  const signer: Record<string, KeyPairSigner> = {};
  for (const [name, a] of Object.entries(boot.actors as Record<string, { secret: number[] }>)) {
    signer[name] = await createKeyPairSignerFromBytes(Uint8Array.from(a.secret));
  }

  // every ALT the scenario creates, for resolving lookups when recording
  const alts = new Map<string, string[]>();
  alts.set(boot.deployment_alt.address, boot.deployment_alt.addresses);
  const createAlt = async (label: string, addrs: Address[]) => {
    const a = (await vm.call('create_alt', { label, addresses: addrs })).address as Address;
    alts.set(a, addrs);
    return a;
  };

  const transactions: { label: string; tx: unknown }[] = [];
  const accountDeltas: { slot: number; changed: Record<string, RawAccount | null> }[] = [];
  const watched = new Set<string>();
  const lastImage = new Map<string, string>();
  const decimals = new Map<string, number>();
  let lastSlot = -1;
  let indexInSlot = 0;

  const watch = (...a: Address[]) => a.forEach((x) => watched.add(x));
  watch(
    ctx.keys.config,
    ctx.keys.vault,
    ctx.keys.reserve,
    ctx.keys.feePool,
    ctx.keys.bountyPool,
    ctx.keys.captainsPool,
    ctx.keys.creatorUsdc,
    ctx.keys.daoUsdc,
    ctx.tables,
    ctx.vol[ASSET.BTC],
  );

  async function rawAccounts(addrs: string[]): Promise<(RawAccount | null)[]> {
    if (!addrs.length) return [];
    return (await vm.call('accounts', { addresses: addrs })).accounts as (RawAccount | null)[];
  }
  async function snapshotWatched(slot: number) {
    const list = [...watched];
    const acc = await rawAccounts(list);
    const changed: Record<string, RawAccount | null> = {};
    list.forEach((a, i) => {
      const img = JSON.stringify(acc[i]);
      if (lastImage.get(a) !== img) {
        changed[a] = acc[i];
        lastImage.set(a, img);
      }
    });
    if (Object.keys(changed).length) accountDeltas.push({ slot, changed });
  }
  async function mintDecimals(mint: string): Promise<number> {
    if (!decimals.has(mint)) {
      const [m] = await rawAccounts([mint]);
      decimals.set(mint, m ? b64(m.data)[44] : 6);
    }
    return decimals.get(mint)!;
  }
  async function tokenBalances(keys: string[], acc: (RawAccount | null)[]) {
    const out: unknown[] = [];
    for (const [i, a] of acc.entries()) {
      const t = tokenAccount(a);
      if (!t) continue;
      const dec = await mintDecimals(t.mint);
      const ui = Number(t.amount) / 10 ** dec;
      out.push({
        accountIndex: i,
        mint: t.mint,
        owner: t.owner,
        programId: TOKEN_PROGRAM,
        uiTokenAmount: { amount: t.amount.toString(), decimals: dec, uiAmount: t.amount === 0n ? null : ui, uiAmountString: ui.toString() },
      });
    }
    void keys;
    return out;
  }

  const now = async () => BigInt((await vm.call('clock')).now);
  const setTime = (ts: bigint) => vm.call('set_time', { ts });
  async function lifetime() {
    const c = await vm.call('clock');
    return { blockhash: c.blockhash, lastValidBlockHeight: 1n << 62n };
  }

  /** Signs, executes and records one transaction in getTransaction(json) shape. */
  async function send(label: string, msg: AirbagTransactionMessage, opts: { expectOk?: boolean } = {}) {
    const w = await signAndEncode(msg);
    const decoded = getTransactionDecoder().decode(w.bytes);
    const m = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes) as any;
    const statics: string[] = m.staticAccounts;
    const lookups: { lookupTableAddress: string; writableIndexes: number[]; readonlyIndexes: number[] }[] = m.addressTableLookups ?? [];
    const loadedW: string[] = [];
    const loadedR: string[] = [];
    for (const l of lookups) {
      const table = alts.get(l.lookupTableAddress);
      if (!table) throw new Error(`${label}: unknown ALT ${l.lookupTableAddress}`);
      loadedW.push(...l.writableIndexes.map((i) => table[i]));
      loadedR.push(...l.readonlyIndexes.map((i) => table[i]));
    }
    const keys = [...statics, ...loadedW, ...loadedR];
    const pre = await rawAccounts(keys);
    const r = await vm.call('send', { tx: w.base64 });
    if ((opts.expectOk ?? true) && !r.success) throw new Error(`${label}: ${r.error}\n${(r.logs as string[]).slice(-25).join('\n')}`);
    const post = await rawAccounts(keys);
    const slot = Number(r.clock.slot);
    if (slot !== lastSlot) {
      lastSlot = slot;
      indexInSlot = 0;
    }
    const sigs = Object.values(decoded.signatures as Record<string, Uint8Array | null>).map((s) => (s ? bs58.decode(s) : '1'.repeat(64)));
    const numSigs = m.header.numSignerAccounts as number;
    const ixs = (m.instructions as { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[]).map((ix) => ({
      accounts: ix.accountIndices ?? [],
      data: bs58.decode(ix.data ?? new Uint8Array()),
      programIdIndex: ix.programAddressIndex,
      stackHeight: 1,
    }));
    const err = r.success
      ? null
      : r.custom_code !== null && r.custom_code !== undefined
        ? { InstructionError: [r.failed_ix, { Custom: r.custom_code }] }
        : { InstructionError: [r.failed_ix ?? 0, String(r.error)] };
    const tx = {
      blockTime: Number(r.clock.now),
      meta: {
        computeUnitsConsumed: Number(r.cu),
        err,
        fee: 5000 * numSigs,
        innerInstructions: r.success
          ? (r.tx.meta.innerInstructions as { index: number; instructions: any[] }[]).map((g) => ({
              index: g.index,
              instructions: g.instructions.map((i) => ({ accounts: i.accounts, data: i.data, programIdIndex: i.programIdIndex, stackHeight: i.stackHeight })),
            }))
          : [],
        loadedAddresses: { readonly: loadedR, writable: loadedW },
        logMessages: r.logs,
        postBalances: post.map((a) => (a ? a.lamports : 0)),
        postTokenBalances: await tokenBalances(keys, post),
        preBalances: pre.map((a) => (a ? a.lamports : 0)),
        preTokenBalances: await tokenBalances(keys, pre),
        rewards: [],
        status: err ? { Err: err } : { Ok: null },
      },
      slot,
      transaction: {
        message: {
          accountKeys: statics,
          addressTableLookups: lookups.map((l) => ({ accountKey: l.lookupTableAddress, readonlyIndexes: l.readonlyIndexes, writableIndexes: l.writableIndexes })),
          header: {
            numReadonlySignedAccounts: m.header.numReadonlySignerAccounts,
            numReadonlyUnsignedAccounts: m.header.numReadonlyNonSignerAccounts,
            numRequiredSignatures: numSigs,
          },
          instructions: ixs,
          recentBlockhash: m.lifetimeToken,
        },
        signatures: sigs,
      },
      transactionIndex: indexInSlot++,
      version: 0,
    };
    if (sigs[0] !== w.signature) throw new Error(`${label}: signature mismatch`);
    transactions.push({ label, tx });
    await snapshotWatched(slot);
    process.stdout.write(`${r.success ? 'ok  ' : 'ERR '} ${label}  (${w.size} B, ${r.cu} CU)\n`);
    return r;
  }

  async function print(label: string, priceE8: bigint, publish: bigint, o: { prev?: bigint; confBps?: number } = {}): Promise<Address> {
    const r = await vm.call('inject_print', { label, feed: FEED_IDS.BTC, price_e8: priceE8, publish_time: publish, prev_publish_time: o.prev, conf_bps: o.confBps });
    return r.address as Address;
  }
  async function state(rk: RungKeys) {
    const addrs = [ctx.keys.config, ctx.tables, ctx.vol[ASSET.BTC], rk.rung, ctx.keys.vault, rk.inventory, rk.escrow, rk.market, rk.yesMint, rk.noMint, rk.pmVault];
    const acc = await rawAccounts(addrs);
    return decodeRungState(acc.map((a, i) => (a ? { exists: true, address: addrs[i], data: b64(a.data), owner: a.owner } : { exists: false, address: addrs[i] })) as never);
  }
  async function newBuyer(usd: bigint): Promise<KeyPairSigner> {
    const b = await generateKeyPairSigner();
    await vm.call('fund', { address: b.address, lamports: 10_000_000_000 });
    await vm.call('give_usdc', { owner: b.address, amount: usd * USD });
    return b;
  }

  const rungAlts = new Map<string, Record<Address, Address[]>>();
  const claims: { claim: Address; owner: KeyPairSigner; cover: bigint; rk: RungKeys; label: string }[] = [];

  async function buy(label: string, rk: RungKeys, owner: KeyPairSigner, cover: bigint, o: { accrue?: boolean; underpay?: boolean } = {}) {
    const t = await now();
    const s = await state(rk);
    const { poolZ } = engine.poolState(s.marketData);
    const spot = spotForAnchorZ(engine, s.tables.params, { ...rk, createdAt: s.rung.createdAt }, s.vol.varBits, t, poolZ);
    const pu = await print(`idx/buy/${label}`, spot, t - 2n);
    const ticket = ticketQuote({
      engine,
      market: s.marketData,
      guards: s.guards,
      rung: { ...rk, createdAt: s.rung.createdAt },
      tables: s.tables.params,
      policy: s.config.params.policy,
      vol: s.vol,
      print: { price: spot, exponent: -8, publishTime: t - 2n, conf: (spot * 5n) / 10_000n /* the bridge's default 5 bps */ },
      cover,
      now: t,
    });
    if (!ticket.sellable) throw new Error(`${label}: not sellable ${JSON.stringify({ w: ticket.saleWindow, v: ticket.volFresh, p: ticket.printFresh, s: ticket.inSalesBand, pool: ticket.inPoolBand, d: fxToNumber(ticket.dstar) })}`);
    const nonce = BigInt(claims.length + 1);
    const claim = await claimPda(ctx.ids, rk.rung, owner.address, nonce);
    const msg = await buyClaimTx({
      ctx,
      buyer: owner,
      rk,
      claim,
      args: { cover, nonce, amountIn: ticket.quote.amountIn, maxPremium: o.underpay ? ticket.maxPremium - 1n : ticket.maxPremium },
      print: { priceUpdate: pu },
      rungAlt: rungAlts.get(rk.rung)!,
      accrue: o.accrue,
      lifetime: await lifetime(),
    });
    const r = await send(label, msg, { expectOk: !o.underpay });
    if (!o.underpay) {
      claims.push({ claim, owner, cover, rk, label });
      watch(claim);
      await snapshotWatched(Number((await vm.call('clock')).slot));
    }
    return r;
  }

  async function createRung(label: string, barrierE8: bigint, seedUsd: bigint, productClass: number, name: string) {
    const t0 = await now();
    const rk = await rungKeys(ctx.ids, { asset: ASSET.BTC, direction: 0, barrierE8, endTs: T_END, marketId: randomMarketId() }, ctx.usdcMint);
    const tables = rungsGen.getTablesDecoder().decode(b64((await rawAccounts([ctx.tables]))[0]!.data)).params;
    const vol = rungsGen.getVolStateDecoder().decode(b64((await rawAccounts([ctx.vol[ASSET.BTC]]))[0]!.data));
    const seedSpot = 6_290_000_000_000n;
    // seed_rung band-checks the seed against the anchor D* (anchor smile, docs/TABLES.md V2.12)
    const entry = gateEntry(engine, tables, { asset: ASSET.BTC, direction: 0, barrierE8, endTs: T_END, createdAt: t0 }, { price: seedSpot, exponent: -8 }, vol.varBits, t0)!;
    const g = engine.gateDstar(0, seedSpot, -8, barrierE8, vol.varBits, entry.sAnchorE4, T_END - t0);
    const seedBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(g.dstar) * 10_000)));
    const seedPrint = await print(`idx/seed/${label}`, seedSpot, t0 - 1n);
    await send(
      `create_rung + seed_rung (${label})`,
      createAndSeedRungTx({
        ctx,
        factory: signer.factory,
        keeper: signer.keeper,
        rk,
        seedPriceBps: seedBps,
        seedAmount: seedUsd * USD,
        name,
        productClass,
        print: { priceUpdate: seedPrint, receiver: PYTH_RECEIVER_PRO },
        deploymentAlt: { [boot.deployment_alt.address as Address]: deploymentAltAddresses(ctx) },
        lifetime: await lifetime(),
      }),
    );
    watch(rk.rung, rk.market, rk.inventory, rk.escrow, rk.fixing, rk.yesMint, rk.noMint, rk.pmVault, rk.vaultYes, rk.vaultNo, rk.lpPosition);
    await send(`init_rung_escrow (${label})`, simpleTx(signer.cranker, [initRungEscrowIx(ctx, signer.cranker, rk)], 200_000, { lifetime: await lifetime() }));
    const altAddrs = rungAltAddresses(ctx, rk);
    rungAlts.set(rk.rung, { [await createAlt(`idx/${label}`, altAddrs)]: altAddrs });
    return { rk, seedBps };
  }

  // ---- 1. volatility sampler: Start, then the in-order grid sample
  const g1 = P_BTC - 7_200n;
  await setTime(g1 + 2n);
  let pu = await print('idx/vol/1', 6_290_000_000_000n, g1, { prev: g1 - 1n });
  await send('vol_sample (Start)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));
  await setTime(g1 + 62n);
  pu = await print('idx/vol/2', 6_291_500_000_000n, g1 + 60n, { prev: g1 + 59n });
  await send('vol_sample (Sample)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: pu })], CU.volSample, { lifetime: await lifetime() }));

  // ---- 2. two rungs on one fixing: a weekend-style cover rung and a Hit Board (ladder) rung
  const t0 = g1 + 62n;
  const A = await createRung('A', B_A, 20_000n, PRODUCT_CLASS.COVER, 'AIRBAG BTC 62000 COVER');
  const B = await createRung('B', B_B, 5_000n, PRODUCT_CLASS.LADDER, 'AIRBAG BTC 61850 HIT');

  // ---- 3. buys: outside wallets, one team wallet, one refused (max_premium one unit short)
  const b1 = await newBuyer(5_000n);
  await buy('buy_claim A (outside, same second as seed)', A.rk, b1, 100n * USD);
  await setTime(t0 + 7n);
  const team1 = await newBuyer(5_000n);
  await buy('accrue + buy_claim A (team wallet)', A.rk, team1, 100n * USD, { accrue: true });
  await setTime(t0 + 14n);
  const b3 = await newBuyer(5_000n);
  await buy('buy_claim A (outside, pending accrual)', A.rk, b3, 50n * USD);
  await setTime(t0 + 20n);
  const b5 = await newBuyer(5_000n);
  await buy('buy_claim B (outside, ladder)', B.rk, b5, 40n * USD, { accrue: true });
  await setTime(t0 + 25n);
  await buy('buy_claim B (refused: max_premium short)', B.rk, b5, 40n * USD, { underpay: true });

  // ---- 4. team capital in
  {
    const ix = vaultGen.getTeamDepositInstruction(
      { admin: signer.admin, vault: ctx.keys.vault, source: boot.team_wallet as Address, reserve: ctx.keys.reserve, amount: 1_000n * USD },
      { programAddress: ctx.ids.vault },
    );
    await send('team_deposit', simpleTx(signer.admin, [ix], 100_000, { lifetime: await lifetime() }));
  }

  // ---- 5. keeper: claim_residuals, then a fee-free YES→NO re-anchoring step toward a lower anchor
  await setTime(t0 + 200n);
  await send('claim_residuals (A)', simpleTx(signer.keeper, [claimResidualsIx(ctx, signer.keeper, A.rk)], CU.finalLock, { lifetime: await lifetime() }, rungAlts.get(A.rk.rung)));
  {
    const t = await now();
    const s = await state(A.rk);
    const accrued = engine.accrue(s.marketData, t).market;
    const { poolZ } = engine.poolState(accrued);
    const spot = spotForAnchorZ(engine, s.tables.params, { ...A.rk, createdAt: s.rung.createdAt }, s.vol.varBits, t, poolZ - fxFromNumber(0.15));
    const rp = await print('idx/reanchor', spot, t - 1n);
    const vy = tokenAccount((await rawAccounts([A.rk.vaultYes]))[0])?.amount ?? 0n;
    // the largest step that stays on the pool's side of the anchor: a partial step that
    // ends strictly closer is always accepted (docs/ARCHITECTURE.md §4.1 "Re-anchoring")
    const zAnchor = poolZ - fxFromNumber(0.15);
    let step: { amount: bigint; output: bigint } | undefined;
    for (const div of [2n, 4n, 8n, 16n, 32n, 64n]) {
      const amount = vy / div;
      if (amount <= 0n) break;
      const sim = engine.swap(accrued, t, SwapDirection.YesToNo, amount, 0n, s.guards);
      if (engine.poolState(sim.market).poolZ > zAnchor + fxFromNumber(0.01)) {
        step = { amount, output: sim.swap.output };
        break;
      }
    }
    if (!step) throw new Error(`no re-anchoring step fits (vault YES ${vy})`);
    const ixs = [accrueIx(A.rk.market), reanchorIx(ctx, signer.keeper, A.rk, { priceUpdate: rp }, SwapDirection.YesToNo, step.amount, step.output)];
    await send('accrue + reanchor YesToNo (A, keeper, fee-free)', simpleTx(signer.keeper, ixs, CU.reanchor, { lifetime: await lifetime() }, rungAlts.get(A.rk.rung)));
  }

  // ---- 6. sell-back of the third claim at the replica's exact proceeds
  await setTime(t0 + 314n);
  {
    const s = await state(A.rk);
    const c = claims[2];
    const q = engine.swap(s.marketData, await now(), SwapDirection.YesToUsdc, 2n * c.cover, 0n, s.guards);
    const ix = await sellBackIx(ctx, c.owner, A.rk, c.claim, q.swap.userReceives);
    await send('sell_back (A, outside)', simpleTx(c.owner, [ix], CU.sellBack, { lifetime: await lifetime() }, rungAlts.get(A.rk.rung)));
  }

  // ---- 7. the touch: the real archived BTC print, posted Full and proven in ONE transaction
  await setTime(P_BTC + 3n);
  const j = JSON.parse(readFileSync(`${ROOT}spikes/oracles/fixtures/archived_payload.btc_usd.json`, 'utf8'));
  const message = hexToBytes(j.merkle_price_update.message_hex);
  const signed: SignedPrint = { vaa: hexToBytes(j.vaa_hex), message, proof: (j.merkle_price_update.proof as string[]).map(hexToBytes), parsed: parsePriceFeedMessage(message) };
  const priceUpdate = await generateKeyPairSigner();
  const aClaims = claims.filter((c) => c.rk.rung === A.rk.rung);
  const proofClaims = await Promise.all(aClaims.map(async (c) => ({ claim: c.claim, ownerUsdc: await ata(c.owner.address, ctx.keys.usdcMint) })));
  const pAddrs = await proofAltAddresses(proofClaims, { vaa: signed.vaa });
  const pAlt = await createAlt('idx/proof', pAddrs);
  const [prove] = await proveTouchTxs({
    ctx,
    prover: signer.prover,
    rk: A.rk,
    proof: { rule: 0 },
    claims: proofClaims,
    rungAlt: rungAlts.get(A.rk.rung)!,
    extraAlts: { [pAlt]: pAddrs },
    post: { print: signed, priceUpdate },
    lifetime: await lifetime(),
  });
  await send('post_update_atomic (rec2HHDD) + prove_touch (A)', prove);

  // ---- 8. sampler catch-up over the gap, then a post-touch buy (armed after the print)
  {
    const v = rungsGen.getVolStateDecoder().decode(b64((await rawAccounts([ctx.vol[ASSET.BTC]]))[0]!.data));
    const gp = v.lastGridTs + 60n * ((P_BTC + 8n - v.lastGridTs) / 60n);
    await setTime(gp + 2n);
    const cu = await print('idx/vol/catch-up', 6_191_000_000_000n, gp, { prev: v.lastGridTs + 1n });
    await send('vol_sample (gap catch-up)', simpleTx(signer.cranker, [volSampleIx(ctx, ASSET.BTC, { priceUpdate: cu })], CU.volSample, { lifetime: await lifetime() }));
  }
  await setTime(P_BTC + 10n);
  const b4 = await newBuyer(5_000n);
  await buy('buy_claim A (outside, post-touch)', A.rk, b4, 20n * USD);

  // ---- 9. conf breaker: two wide prints ≥ 30 s apart trip BTC sales
  {
    const t = await now();
    const a = await print('idx/breaker/a', 6_190_000_000_000n, t - 35n, { confBps: 50 });
    const b = await print('idx/breaker/b', 6_190_000_000_000n, t - 2n, { confBps: 50 });
    await send(
      'trip_breaker (kind 2, conf)',
      simpleTx(signer.cranker, [tripBreakerIx(ctx, { kind: 2, asset: ASSET.BTC, earlier: { priceUpdate: a }, later: { priceUpdate: b } })], CU.tripBreaker, { lifetime: await lifetime() }),
    );
  }

  // ---- 10. final locks, the 5-checkpoint fixing, one settle for both rungs
  const policy = rungsGen.getConfigDecoder().decode(b64((await rawAccounts([ctx.keys.config]))[0]!.data)).params.policy;
  await setTime(T_END - policy.finalLockS + 1n);
  for (const [l, r] of [['A', A], ['B', B]] as const) {
    await send(`final_lock (${l})`, simpleTx(signer.cranker, [finalLockIx(ctx, signer.cranker, r.rk)], CU.finalLock, { lifetime: await lifetime() }, rungAlts.get(r.rk.rung)));
  }
  let lastRecord = 0n;
  for (const [slot, off] of policy.checkpointOffsetsS.entries()) {
    const tk = T_END + off;
    await setTime(tk + 2n);
    const p = await print(`idx/ck/${slot}`, 6_210_000_000_000n + BigInt(slot) * 1_000_000n, tk, { prev: tk - 1n });
    await send(`record_checkpoint (${slot})`, simpleTx(signer.cranker, [recordCheckpointIx(ctx, signer.cranker, A.rk.fixing, slot, { priceUpdate: p })], CU.checkpoint, { lifetime: await lifetime() }));
    lastRecord = tk + 2n;
  }
  await setTime(lastRecord + policy.challengeWindowS + 1n);
  const [settle] = settleRungsTxs({ ctx, payer: signer.cranker, fixing: A.rk.fixing, rungs: [A.rk, B.rk], lifetime: await lifetime() });
  await send('settle_rungs (A, B)', settle);

  // ---- 11. collect, creator fees forwarded, fee pool swept
  for (const [l, r] of [['A', A], ['B', B]] as const) {
    await send(`collect (${l})`, simpleTx(signer.cranker, [collectIx(ctx, signer.cranker, r.rk)], CU.collect, { lifetime: await lifetime() }, rungAlts.get(r.rk.rung)));
  }
  await send('forward_creator_fees', simpleTx(signer.cranker, [forwardCreatorFeesIx(ctx)], 60_000, { lifetime: await lifetime() }));
  await send('sweep_fees', simpleTx(signer.cranker, [sweepFeesIx(ctx, boot.keys.treasury_usdc as Address)], 80_000, { lifetime: await lifetime() }));

  // ---- 12. expiries after T + grace, then a paid claim's owner closes it
  const rungA = rungsGen.getRungDecoder().decode(b64((await rawAccounts([A.rk.rung]))[0]!.data));
  await setTime(T_END + rungA.terms.proofGraceS + 1n);
  const post = claims.find((c) => c.label.includes('post-touch'))!;
  const [expA] = expireBatchTxs({ ctx, cranker: signer.cranker, rk: A.rk, claims: [post.claim], rungAlt: rungAlts.get(A.rk.rung), lifetime: await lifetime() });
  await send('expire_batch (A)', expA);
  const bClaims = claims.filter((c) => c.rk.rung === B.rk.rung).map((c) => c.claim);
  const [expB] = expireBatchTxs({ ctx, cranker: signer.cranker, rk: B.rk, claims: bClaims, rungAlt: rungAlts.get(B.rk.rung), lifetime: await lifetime() });
  await send('expire_batch (B)', expB);
  await send('close_claim (paid claim, owner)', simpleTx(claims[0].owner, [closeClaimIx(ctx, claims[0].owner, claims[0].claim)], 50_000, { lifetime: await lifetime() }));

  // ---- ground truth: the on-chain accounts at the end, for reconciliation tests
  const claimAccts = await rawAccounts(claims.map((c) => c.claim));
  const finalAcc = await rawAccounts([ctx.keys.vault, A.rk.rung, B.rk.rung, A.rk.escrow, B.rk.escrow, A.rk.inventory, B.rk.inventory, A.rk.fixing]);
  const clock = await vm.call('clock');
  const out = {
    about:
      'Airbag indexer fixture: SDK-built transactions executed by clients/ts/vm-bridge (tests/litesvm World: SBF programs at the real program ids + mainnet-dumped pm-AMM/SPL/Metaplex/Pyth/Wormhole ELFs), recorded in getTransaction(json) shape by indexer/scripts/record-fixtures.ts. LiteSVM only; nothing was sent to a cluster. Keypairs are throwaway.',
    ids: PLACEHOLDER_IDS,
    usdcMint: ctx.keys.usdcMint,
    head: { slot: Number(clock.slot), time: Number(clock.now) },
    team: [team1.address, signer.admin.address, signer.keeper.address, signer.factory.address],
    actors: Object.fromEntries(Object.entries(signer).map(([k, v]) => [k, v.address])),
    rungs: [
      { label: 'A', class: 'cover', ...pick(A.rk), seedPriceBps: A.seedBps },
      { label: 'B', class: 'ladder', ...pick(B.rk), seedPriceBps: B.seedBps },
    ],
    claims: claims.map((c, i) => ({ label: c.label, claim: c.claim, owner: c.owner.address, rung: c.rk.rung, cover: c.cover.toString(), finalAccount: claimAccts[i] })),
    finalAccounts: {
      vault: finalAcc[0],
      rungA: finalAcc[1],
      rungB: finalAcc[2],
      escrowA: finalAcc[3],
      escrowB: finalAcc[4],
      inventoryA: finalAcc[5],
      inventoryB: finalAcc[6],
      fixing: finalAcc[7],
    },
    transactions,
    accountDeltas,
  };
  writeFileSync(OUT, JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1) + '\n');
  console.log(`wrote ${OUT}: ${transactions.length} transactions, ${accountDeltas.length} account deltas`);
  vm.close();
}

function pick(rk: RungKeys) {
  return {
    asset: rk.asset,
    direction: rk.direction,
    barrierE8: rk.barrierE8.toString(),
    endTs: rk.endTs.toString(),
    marketId: rk.marketId.toString(),
    rung: rk.rung,
    market: rk.market,
    fixing: rk.fixing,
    escrow: rk.escrow,
    inventory: rk.inventory,
  };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
