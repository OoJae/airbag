/**
 * User transactions, built with @airbag/sdk and sent through lib/chain/tx.ts:
 *
 * - `buyClaim`: `buy_claim` (wallet or attached mode; claim mode 0 wallet, 1 Catch v1, 2 native
 *   Catch) as a v0 transaction over the rung's lookup table, optionally after `accrue` and after a
 *   Flight-proxied Phoenix market order (one-tap Open + Airbag). The transaction cites the
 *   deployment's print account; after the wallet signs, the app waits for a print fresh enough for
 *   the program's staleness gate, re-prices against it, and refuses to send if the signed
 *   `amount_in` / `max_premium` would no longer cover the buy (nothing is charged then).
 * - `sellBack`: `sell_back(min_usdc_out)` at the replica's proceeds minus the slippage band.
 * - `setDepositPermission`: Phoenix `create_permission` + `set_permission(DEPOSIT_PERMISSION)` to
 *   Airbag's catcher PDA (`["catcher"]` under airbag_claims, crates/airbag_guard/src/ids.rs), or
 *   bits 0 to revoke (spikes/phoenix/NOTES.md §5.3, §8.2).
 * - `depositToPhoenix` (Catch v1): the user's own Ember wrap + `deposit_funds` after a payout.
 */
import {
  type AirbagContext,
  type AirbagEngine,
  type AttachedAccounts,
  type BuyInput,
  CU,
  HAWKEYE_PROGRAM,
  HAWKEYE_PROGRAM_DATA,
  PERMISSION,
  PHOENIX_PROGRAM,
  PHOENIX_USDC_MINT,
  type PhoenixExchangeKeys,
  SwapDirection,
  USDC_MINT,
  ata,
  buyClaimTx,
  claimPda,
  claims as claimsGen,
  depositFundsIx,
  emberDepositIx,
  grantDepositPermissionIxs,
  pda,
  permissionPda,
  sellBackIx,
  setPermissionIx,
  simpleTx,
} from "@airbag/sdk";
import { type Address, type Instruction, type TransactionSigner, createNoopSigner } from "@solana/kit";
import { getCreateAssociatedTokenIdempotentInstructionAsync } from "@solana-program/token";
import type { DeploymentManifest } from "./manifest";
import { type LiveRung, loadRungs, rootedSlot } from "./deployment";
import type { AccountPriceFeed, LivePrint } from "./prints";
import { type ExactQuote, exactQuote, warmupText } from "./quote";
import type { ChainClock } from "./clock";
import type { KoraClient } from "./kora";
import type { ChainRpc } from "./rpc";
import { type SentTx, type TxSigner, type TxStage, TxError, signAndSend } from "./tx";
import { ASSET_BY_INDEX, base64ToBytes, randomNonce } from "./units";

export interface TradeEnv {
  rpc: ChainRpc;
  engine: AirbagEngine;
  ctx: AirbagContext;
  feed: AccountPriceFeed;
  clock: ChainClock;
  kora: KoraClient | null;
  manifest: DeploymentManifest;
  /** Seconds between sending and execution assumed when checking print freshness (default 2). */
  landingSeconds?: number;
  /** How long to wait for a fresh print after signing (default 15 s). */
  printWaitMs?: number;
}

async function lifetime(rpc: ChainRpc) {
  const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
}

async function feePayer(env: TradeEnv): Promise<TransactionSigner | undefined> {
  return env.kora ? createNoopSigner(await env.kora.feePayer()) : undefined;
}

/** Airbag's native-Catch delegate (`["catcher"]` under airbag_claims). */
export function catcherPda(ctx: AirbagContext): Promise<Address> {
  return pda(ctx.ids.claims, ["catcher"]);
}

/** Hawkeye/Phoenix accounts `buy_claim(attached)` reads (programs/airbag_claims buy.rs order). */
export function attachedAccounts(ex: PhoenixExchangeKeys, traderAccount: Address): AttachedAccounts {
  return {
    hawkeye: HAWKEYE_PROGRAM,
    hawkeyeProgramData: HAWKEYE_PROGRAM_DATA,
    phoenix: PHOENIX_PROGRAM,
    globalConfig: ex.globalConfig,
    globalTraderIndex: ex.globalTraderIndex,
    activeTraderBuffer: ex.activeTraderBuffer,
    perpAssetMap: ex.perpAssetMap,
    traderAccount,
  };
}

/** Re-reads one rung (market, mints, inventory, escrow, its table's warm-up) right before a send. */
export async function refreshRung(rpc: ChainRpc, r: LiveRung): Promise<LiveRung> {
  const [fresh] = await loadRungs(rpc, r.deployment, [{ address: r.address, alt: r.alt?.address ?? null }], { rootSlot: await rootedSlot(rpc) });
  if (!fresh) throw new TxError("The level could not be re-read from the chain");
  return fresh;
}

/**
 * Checks, against a fresh print and the latest pool, that the signed bounds still cover the buy.
 * Returns the print the transaction will meet, or throws (nothing sent).
 */
export async function preflightBuy(env: TradeEnv, q: ExactQuote, signed: { amountIn: bigint; maxPremium: bigint }): Promise<LivePrint> {
  const asset = ASSET_BY_INDEX[q.rung.rung.asset]!;
  const pol = q.rung.deployment.config.params.policy;
  const landing = BigInt(env.landingSeconds ?? 2);
  let p = env.feed.latest(asset)?.print ?? q.print;
  let now = BigInt(Math.floor(await env.clock.fresh()));
  if (now + landing - p.publishTime > pol.buyMaxStalenessS) {
    p = await env.feed.waitForPrint(asset, p.publishTime + 1n, env.printWaitMs ?? 15_000);
    now = BigInt(Math.floor(env.clock.now()));
  }
  const at = now + landing;
  const rung = await refreshRung(env.rpc, q.rung);
  const re = exactQuote(env.engine, rung, p, q.cover, at, { slippageBps: 0, depthCap: q.cover });
  if (re.blockers.length) throw new TxError(re.blockers[0]!);
  if (re.ticket.quote.amountIn > signed.amountIn) {
    throw new TxError("The pool moved beyond your slippage band since you signed. Nothing was sent; re-quote and try again.");
  }
  const params = env.engine.premiumParams(re.ticket.pathMultE4, rung.deployment.tables.params.marginBps, re.ticket.eventBps, rung.deployment.tables.params.gasUsdc);
  const out = env.engine.swap(rung.marketData, at, SwapDirection.UsdcToYes, signed.amountIn, 2n * q.cover, rung.guards).swap.output;
  const cost = env.engine.buyCost(q.cover, signed.amountIn, out, re.ticket.dstar, params);
  if (cost.total > signed.maxPremium) {
    throw new TxError("The price moved above the max premium you signed. Nothing was sent; re-quote and try again.");
  }
  return p;
}

export interface BuyOptions {
  /** 0 wallet, 1 Catch v1 (the app deposits after the payout), 2 native Catch (needs the program feature). */
  mode?: 0 | 1 | 2;
  attached?: AttachedAccounts;
  open?: BuyInput["open"];
  onStage?: (s: TxStage) => void;
  nonce?: bigint;
  /** Skip the fresh-print wait and re-price (tests that control the clock). */
  skipPreflight?: boolean;
}

export interface BuyResult {
  claim: Address;
  account: claimsGen.Claim;
  sent: SentTx;
  /** The print the buy met (after the freshness wait). */
  print: LivePrint;
}

export async function buyClaim(env: TradeEnv, q: ExactQuote, user: TxSigner, o: BuyOptions = {}): Promise<BuyResult> {
  if (!q.rung.alt) throw new TxError(q.rung.altNote ?? "No lookup table for this level");
  // a v0 transaction over a table that is not rooted yet is dropped without an error: never sign one
  if (q.rung.warmup && !q.rung.warmup.ready) throw new TxError(warmupText(q.rung.warmup.slotsLeft));
  if (q.blockers.length) throw new TxError(q.blockers[0]!);
  if (o.mode === 2 && !env.manifest.features.nativeCatch) throw new TxError("Native Catch is not enabled in this deployment");
  const nonce = o.nonce ?? randomNonce();
  const claim = await claimPda(env.ctx.ids, q.rung.address, user.address, nonce);
  const msg = await buyClaimTx({
    ctx: env.ctx,
    buyer: createNoopSigner(user.address),
    rk: q.rung.keys,
    claim,
    args: { cover: q.cover, nonce, amountIn: q.amountIn, maxPremium: q.maxPremium, mode: o.mode ?? 0 },
    print: { priceUpdate: q.print.account, receiver: q.print.owner },
    rungAlt: { [q.rung.alt.address]: q.rung.alt.addresses },
    accrue: q.rung.market.lastAccrualTs < q.now,
    attached: o.attached,
    open: o.open,
    lifetime: await lifetime(env.rpc),
    extraFeePayer: await feePayer(env),
  });
  let met = q.print;
  const [sent] = await signAndSend([msg], user, {
    rpc: env.rpc,
    kora: env.kora,
    onStage: o.onStage,
    beforeSend: o.skipPreflight ? undefined : async () => void (met = await preflightBuy(env, q, { amountIn: q.amountIn, maxPremium: q.maxPremium })),
  });
  const acc = await env.rpc.getAccountInfo(claim, { encoding: "base64", commitment: "confirmed" }).send();
  if (!acc.value) throw new TxError("The buy confirmed but the claim account is missing", [], sent!.signature);
  return { claim, account: claimsGen.getClaimDecoder().decode(base64ToBytes(acc.value.data[0])), sent: sent!, print: met };
}

/** USDC a sell-back returns now (replica of the escrow's 2X YES → USDC swap). */
export function sellBackQuote(engine: AirbagEngine, r: LiveRung, cover: bigint, now: bigint): bigint {
  return engine.swap(r.marketData, now, SwapDirection.YesToUsdc, 2n * cover, 0n, r.guards).swap.userReceives;
}

export async function sellBack(
  env: TradeEnv,
  r: LiveRung,
  claim: Address,
  cover: bigint,
  user: TxSigner,
  o: { slippageBps?: number; onStage?: (s: TxStage) => void } = {},
): Promise<{ sent: SentTx; minOut: bigint; account: claimsGen.Claim }> {
  if (!r.alt) throw new TxError(r.altNote ?? "No lookup table for this level");
  const fresh = await refreshRung(env.rpc, r);
  if (fresh.warmup && !fresh.warmup.ready) throw new TxError(warmupText(fresh.warmup.slotsLeft));
  const now = BigInt(Math.floor(await env.clock.fresh())) + BigInt(env.landingSeconds ?? 2);
  const out = sellBackQuote(env.engine, fresh, cover, now);
  const minOut = out - (out * BigInt(o.slippageBps ?? 100)) / 10_000n;
  const ix = await sellBackIx(env.ctx, createNoopSigner(user.address), fresh.keys, claim, minOut);
  const payer = (await feePayer(env)) ?? createNoopSigner(user.address);
  const msg = simpleTx(payer, [ix], CU.sellBack, { lifetime: await lifetime(env.rpc) }, { [r.alt.address]: r.alt.addresses });
  const [sent] = await signAndSend([msg], user, { rpc: env.rpc, kora: env.kora, onStage: o.onStage });
  const acc = await env.rpc.getAccountInfo(claim, { encoding: "base64", commitment: "confirmed" }).send();
  return { sent: sent!, minOut, account: claimsGen.getClaimDecoder().decode(base64ToBytes(acc.value!.data[0])) };
}

/** Whether the permission account exists (its bit layout is not published, so bits are not decoded). */
export async function permissionAccountExists(env: Pick<TradeEnv, "rpc" | "ctx">, user: Address): Promise<{ address: Address; exists: boolean }> {
  const a = await permissionPda(user, await catcherPda(env.ctx));
  const r = await env.rpc.getAccountInfo(a, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }).send();
  return { address: a, exists: Boolean(r.value && r.value.owner === PHOENIX_PROGRAM) };
}

/** Grants (DEPOSIT_PERMISSION, optionally time-boxed) or revokes (bits 0) Airbag's catcher. */
export async function setDepositPermission(
  env: TradeEnv,
  user: TxSigner,
  grant: boolean,
  o: { expiresAt?: bigint; onStage?: (s: TxStage) => void } = {},
): Promise<SentTx> {
  const delegate = await catcherPda(env.ctx);
  const me = createNoopSigner(user.address);
  const { exists } = await permissionAccountExists(env, user.address);
  let ixs: Instruction[];
  if (!grant) {
    if (!exists) throw new TxError("There is no permission to revoke");
    ixs = [await setPermissionIx(me, delegate, 0n)];
  } else {
    ixs = exists
      ? [await setPermissionIx(me, delegate, PERMISSION.DEPOSIT, { expiresAt: o.expiresAt })]
      : await grantDepositPermissionIxs(me, delegate, { expiresAt: o.expiresAt });
  }
  const payer = (await feePayer(env)) ?? me;
  const msg = simpleTx(payer, ixs, 100_000, { lifetime: await lifetime(env.rpc) });
  const [sent] = await signAndSend([msg], user, { rpc: env.rpc, kora: env.kora, onStage: o.onStage });
  return sent!;
}

/** Catch v1: wrap `amount` wallet USDC into PhUSD (Ember) and deposit it into the user's own trader account. */
export async function depositToPhoenix(
  env: TradeEnv,
  user: TxSigner,
  traderAccount: Address,
  amount: bigint,
  exchange: PhoenixExchangeKeys,
  o: { onStage?: (s: TxStage) => void } = {},
): Promise<SentTx> {
  const me = createNoopSigner(user.address);
  // the payout arrives in the deployment's collateral; Ember wraps mainnet USDC only (Phoenix is mainnet-only)
  const usdcMint = env.ctx.usdcMint;
  if (usdcMint !== USDC_MINT) throw new Error(`Phoenix deposits need mainnet USDC; this deployment's collateral is ${usdcMint} (${env.manifest.cluster})`);
  const ownerUsdc = await ata(user.address, usdcMint);
  const ownerPh = await ata(user.address, PHOENIX_USDC_MINT);
  const create = await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: me, owner: user.address, mint: PHOENIX_USDC_MINT, ata: ownerPh });
  const ixs: Instruction[] = [
    create,
    await emberDepositIx(me, ownerUsdc, ownerPh, amount, usdcMint),
    await depositFundsIx(me, ownerPh, traderAccount, amount, { exchange }),
  ];
  const payer = (await feePayer(env)) ?? me;
  const msg = simpleTx(payer, ixs, 120_000, { lifetime: await lifetime(env.rpc) });
  const [sent] = await signAndSend([msg], user, { rpc: env.rpc, kora: env.kora, onStage: o.onStage });
  return sent!;
}
