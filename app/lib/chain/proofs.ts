/**
 * Live proof records for the Verify page, rebuilt from the chain.
 *
 * A paid `Claim` stores its proof evidence (rule, publish time, price, posted slot, source account;
 * programs/airbag_claims/src/state.rs). The prove transaction is found among the claim's
 * signatures by its `ClaimPaid` event; when the prover posted the print in the same transaction
 * (rec2HHDD `post_update_atomic`, the SDK's default), the signed VAA and Merkle proof are recovered
 * from its instruction data (@airbag/sdk `extractPrints`), so the browser can verify the router
 * signatures and the Merkle path itself (WASM verifier). The PriceUpdateV2 bytes are read from the
 * source account if it still holds the proven print; otherwise (prover keypairs and push accounts
 * are re-used) the image is rebuilt from the signed message and the claim's posted slot, and the
 * page says so.
 */
import {
  type AirbagContext,
  type JsonTransaction,
  claims as claimsGen,
  decodeEvents,
  decodePriceUpdateV2,
  encodeMerklePriceUpdate,
  encodePriceUpdateV2,
  extractPrints,
  hexToBytes,
  parsePriceFeedMessage,
  rungs as rungsGen,
  type SignedPrint,
} from "@airbag/sdk";
import { type Address, type Base58EncodedBytes, type Signature, getBase58Decoder } from "@solana/kit";
import type { PrintEvidence, ProofRecord, ProofSummary, WindowKind } from "../data/types";
import type { IndexerClient } from "./indexer";
import type { ChainRpc } from "./rpc";
import { ASSET_BY_INDEX, base64ToBytes, bytesToBase64, directionOf, e8ToNumber, usdcToNumber } from "./units";

const STATUS_PAID = 1;
const RULE = ["a", "b", "c"] as const;

/** Byte offset of `Claim.status`, measured with the generated encoder (not hand-counted). */
export function claimStatusOffset(): number {
  const enc = claimsGen.getClaimEncoder();
  const base = {
    owner: "11111111111111111111111111111111" as Address,
    rung: "11111111111111111111111111111111" as Address,
    nonce: 0n, cover: 0n, t0: 0n, escrowed: 0n, amountIn: 0n, feeIn: 0n, tokensOut: 0n, pBarBits: 0n,
    premium: 0n, loading: 0n, dstarBps: 0n, pathMultE4: 0, mode: 0,
    phoenixTrader: "11111111111111111111111111111111" as Address, phoenixSubaccount: 0, liqPriceE8: 0n,
    status: 0, terminalAt: 0n, proofRule: 0, proofPublishTime: 0n, proofPriceE18: 0n, proofPostedSlot: 0n,
    proofSource: "11111111111111111111111111111111" as Address, soldFor: 0n, bump: 0,
  };
  const a = new Uint8Array(enc.encode(base));
  const b = new Uint8Array(enc.encode({ ...base, status: 0xab }));
  const i = a.findIndex((x, k) => x !== b[k]);
  if (i < 0) throw new Error("could not locate Claim.status");
  return i;
}

function windowOf(cls: number): WindowKind {
  return cls === 1 ? "year-end" : "weekend";
}

function payoutModeOf(mode: number) {
  return mode === 0 ? ("wallet" as const) : ("phoenix" as const);
}

async function getJsonTx(rpc: ChainRpc, sig: string) {
  return (await rpc
    .getTransaction(sig as Signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" })
    .send()) as unknown as (JsonTransaction & { blockTime: bigint | number | null; meta: { logMessages?: string[] } | null }) | null;
}

/** The prove transaction of a paid claim: the newest signature whose logs carry its ClaimPaid. */
export async function findProveTx(rpc: ChainRpc, ctx: AirbagContext, claim: Address) {
  const sigs = await rpc.getSignaturesForAddress(claim, { limit: 25, commitment: "confirmed" }).send();
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await getJsonTx(rpc, s.signature);
    if (!tx?.meta) continue;
    const ev = decodeEvents(tx.meta.logMessages ?? [], ctx.ids);
    const paid = ev.find((e) => e.name === "ClaimPaid" && (e.data as { claim?: string }).claim === claim);
    if (paid) return { signature: s.signature as string, tx, events: ev, paid: paid.data as { destination: Address; cover: bigint } };
  }
  return null;
}

/** A full ProofRecord for one paid claim, from chain data only. */
export async function proofFromChain(rpc: ChainRpc, ctx: AirbagContext, claimAddr: Address, indexer: IndexerClient | null = null): Promise<ProofRecord | null> {
  const acc = await rpc.getAccountInfo(claimAddr, { encoding: "base64", commitment: "confirmed" }).send();
  if (!acc.value || acc.value.owner !== ctx.ids.claims) return null;
  const c = claimsGen.getClaimDecoder().decode(base64ToBytes(acc.value.data[0]));
  if (c.status !== STATUS_PAID) return null;
  const ra = await rpc.getAccountInfo(c.rung, { encoding: "base64" }).send();
  if (!ra.value) return null;
  const rung = rungsGen.getRungDecoder().decode(base64ToBytes(ra.value.data[0]));
  const asset = ASSET_BY_INDEX[rung.asset]!;
  const found = await findProveTx(rpc, ctx, claimAddr);
  const prints: PrintEvidence[] = [];
  let note: string | undefined;
  const src = await rpc.getAccountInfo(c.proofSource, { encoding: "base64", commitment: "confirmed" }).send();
  let signed: Pick<SignedPrint, "vaa" | "message" | "proof" | "parsed"> | undefined = found
    ? extractPrints(found.tx, found.signature).find((p) => p.parsed.publishTime === c.proofPublishTime)
    : undefined;
  if (!signed && indexer) {
    // the print was posted in another transaction: the indexer keeps its signed payload (a hint,
    // verified in WASM and tied to the account on the Verify page)
    const p = await indexer.signedPrint(claimAddr).catch(() => null);
    if (p && BigInt(p.publishTime) === c.proofPublishTime) {
      const message = hexToBytes(p.messageHex);
      signed = { vaa: hexToBytes(p.vaaHex), message, proof: p.merkleProof.map(hexToBytes), parsed: parsePriceFeedMessage(message) };
    }
  }
  const payload = signed ? { vaaBase64: bytesToBase64(signed.vaa), merkleBase64: bytesToBase64(encodeMerklePriceUpdate(signed)) } : undefined;
  if (src.value) {
    const bytes = base64ToBytes(src.value.data[0]);
    let holds = false;
    let writeAuthority: Uint8Array = new Uint8Array(32);
    try {
      const u = decodePriceUpdateV2(bytes);
      writeAuthority = u.writeAuthority;
      holds = u.message.publishTime === c.proofPublishTime && u.postedSlot === c.proofPostedSlot;
    } catch {
      holds = false;
    }
    if (holds) {
      prints.push({ account: c.proofSource, owner: src.value.owner, bytesBase64: src.value.data[0], postTx: found?.signature ?? null, synthetic: false, payload });
    } else if (signed) {
      const image = encodePriceUpdateV2({ writeAuthority, verificationLevel: { kind: "Full" }, message: signed.parsed, postedSlot: c.proofPostedSlot });
      prints.push({ account: c.proofSource, owner: src.value.owner, bytesBase64: bytesToBase64(image), postTx: found?.signature ?? null, synthetic: false, payload, reconstructed: true });
      note = "The price account has been re-used since the proof, so its image at proof time is rebuilt from the signed message posted in the prove transaction and the slot the claim recorded.";
    } else {
      note = "The price account no longer holds the proven print and the prove transaction did not post it, so only the claim's recorded evidence is shown.";
    }
  }
  const blockTime = found?.tx.blockTime !== undefined && found?.tx.blockTime !== null ? Number(found.tx.blockTime) : Number(c.terminalAt);
  const keys = found?.tx.transaction.message.accountKeys ?? [];
  return {
    id: claimAddr,
    title: `${asset} ${directionOf(rung.direction) === "down" ? "≤" : "≥"} ${e8ToNumber(rung.barrierE8).toLocaleString("en-US")} paid`,
    demo: false,
    outcome: "paid",
    rule: RULE[c.proofRule] ?? "a",
    claim: {
      id: claimAddr,
      owner: c.owner,
      asset,
      direction: directionOf(rung.direction),
      barrier: e8ToNumber(rung.barrierE8),
      cover: usdcToNumber(c.cover),
      t0: Number(c.t0),
      endsAt: Number(rung.endTs),
      window: windowOf(rung.class),
      payoutMode: payoutModeOf(c.mode),
    },
    prints,
    prove: {
      signature: found?.signature ?? null,
      slot: found ? Number(found.tx.slot) : 0,
      clockTime: Number(c.terminalAt),
      prover: keys[0] ?? "",
      // the bounty is paid only to the price account's write authority (NOTES §2 prove_touch accounts); not shown
      bountyUsd: 0,
    },
    payout: {
      toAccount: found?.paid.destination ?? "",
      amountUsd: usdcToNumber(c.cover),
      latencySeconds: Math.max(0, blockTime - Number(c.proofPublishTime)),
    },
    note,
  };
}

const b58 = getBase58Decoder();

/** Paid claims, newest first: the indexer when configured, else a filtered getProgramAccounts. */
export async function recentPaidClaims(rpc: ChainRpc, ctx: AirbagContext, indexer: IndexerClient | null, limit = 20): Promise<{ claim: Address; terminalAt: number; latency: number | null }[]> {
  if (indexer) {
    try {
      const r = await indexer.proofs(limit);
      return r.map((p) => ({ claim: p.claim as Address, terminalAt: p.blockTime, latency: p.latencySeconds }));
    } catch {
      /* fall back to the scan */
    }
  }
  const res = await rpc
    .getProgramAccounts(ctx.ids.claims, {
      encoding: "base64",
      commitment: "confirmed",
      filters: [
        { memcmp: { offset: 0n, bytes: b58.decode(claimsGen.CLAIM_DISCRIMINATOR) as Base58EncodedBytes, encoding: "base58" } },
        { memcmp: { offset: BigInt(claimStatusOffset()), bytes: b58.decode(Uint8Array.of(STATUS_PAID)) as Base58EncodedBytes, encoding: "base58" } },
      ],
    })
    .send();
  return (res as unknown as { pubkey: Address; account: { data: [string, string] } }[])
    .map((x) => {
      const c = claimsGen.getClaimDecoder().decode(base64ToBytes(x.account.data[0]));
      return { claim: x.pubkey, terminalAt: Number(c.terminalAt), latency: null as number | null };
    })
    .sort((a, b) => b.terminalAt - a.terminalAt)
    .slice(0, limit);
}

export function summaryOf(p: ProofRecord): ProofSummary {
  return {
    id: p.id,
    title: p.title,
    asset: p.claim.asset,
    direction: p.claim.direction,
    barrier: p.claim.barrier,
    cover: p.claim.cover,
    outcome: p.outcome,
    rule: p.rule,
    latencySeconds: p.payout?.latencySeconds ?? null,
    clockTime: p.prove.clockTime,
    demo: p.demo,
  };
}

