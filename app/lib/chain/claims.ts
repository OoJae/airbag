/**
 * A wallet's claims, read from the chain: `getProgramAccounts(airbag_claims)` filtered on the
 * Claim discriminator and the owner (byte 8, the first field), or the indexer's address list
 * re-read with `getMultipleAccounts`. Either way the records shown are decoded from the accounts
 * themselves and kept only if their owner field is the wallet.
 */
import { type AirbagContext, claims as claimsGen, rungs as rungsGen } from "@airbag/sdk";
import { type Address, type Base58EncodedBytes, getBase58Decoder } from "@solana/kit";
import type { ClaimRecord, ClaimStatus } from "../data/types";
import type { IndexerClient } from "./indexer";
import type { ChainRpc } from "./rpc";
import { ASSET_BY_INDEX, base64ToBytes, directionOf, e8ToNumber, usdcToNumber } from "./units";

const STATUS: Record<number, ClaimStatus> = { 0: "open", 1: "paid", 2: "expired", 3: "sold" };
const DEFAULT = "11111111111111111111111111111111";
const b58 = getBase58Decoder();

export interface OwnedClaim {
  address: Address;
  claim: claimsGen.Claim;
}

export async function claimsOfOwner(rpc: ChainRpc, ctx: AirbagContext, owner: Address, indexer: IndexerClient | null): Promise<OwnedClaim[]> {
  const decode = (address: Address, data: Uint8Array): OwnedClaim | null => {
    try {
      const claim = claimsGen.getClaimDecoder().decode(data);
      return claim.owner === owner ? { address, claim } : null;
    } catch {
      return null;
    }
  };
  if (indexer) {
    try {
      const addrs = (await indexer.claimsOf(owner)) as Address[];
      const out: OwnedClaim[] = [];
      for (let i = 0; i < addrs.length; i += 100) {
        const part = addrs.slice(i, i + 100);
        const r = await rpc.getMultipleAccounts(part, { encoding: "base64", commitment: "confirmed" }).send();
        r.value.forEach((a, k) => {
          if (a && a.owner === ctx.ids.claims) {
            const c = decode(part[k]!, base64ToBytes(a.data[0]));
            if (c) out.push(c);
          }
        });
      }
      return out;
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
        { memcmp: { offset: 8n, bytes: owner as unknown as Base58EncodedBytes, encoding: "base58" } },
      ],
    })
    .send();
  return (res as unknown as { pubkey: Address; account: { data: [string, string] } }[])
    .map((x) => decode(x.pubkey, base64ToBytes(x.account.data[0])))
    .filter((x): x is OwnedClaim => x !== null);
}

/** Rung terms for claims whose rung is not in the board's list (settled or delisted). */
export async function rungTerms(rpc: ChainRpc, addrs: Address[]): Promise<Map<Address, rungsGen.Rung>> {
  const out = new Map<Address, rungsGen.Rung>();
  for (let i = 0; i < addrs.length; i += 100) {
    const part = addrs.slice(i, i + 100);
    const r = await rpc.getMultipleAccounts(part, { encoding: "base64" }).send();
    r.value.forEach((a, k) => {
      if (!a) return;
      try {
        out.set(part[k]!, rungsGen.getRungDecoder().decode(base64ToBytes(a.data[0])));
      } catch {
        /* not a rung */
      }
    });
  }
  return out;
}

export function claimRecord(o: OwnedClaim, rung: rungsGen.Rung): ClaimRecord {
  const c = o.claim;
  const terminal = c.status !== 0;
  return {
    id: o.address,
    owner: c.owner,
    rungId: c.rung,
    asset: ASSET_BY_INDEX[rung.asset] ?? "BTC",
    direction: directionOf(rung.direction),
    barrier: e8ToNumber(rung.barrierE8),
    cover: usdcToNumber(c.cover),
    premiumUsd: usdcToNumber(c.premium),
    boughtAt: Number(c.t0),
    endsAt: Number(rung.endTs),
    status: STATUS[c.status] ?? "open",
    payoutMode: c.mode === 0 ? "wallet" : "phoenix",
    attachedPositionId: c.phoenixTrader !== DEFAULT ? c.phoenixTrader : undefined,
    proofId: c.status === 1 ? o.address : undefined,
    simulated: false,
    chain: {
      claim: o.address,
      rung: c.rung,
      nonce: c.nonce.toString(),
      amountInUsd: usdcToNumber(c.amountIn),
      tokensOut: c.tokensOut.toString(),
      dstarBps: Number(c.dstarBps),
      soldForUsd: c.status === 3 ? usdcToNumber(c.soldFor) : null,
      terminalAt: terminal ? Number(c.terminalAt) : null,
      proof:
        c.status === 1
          ? { rule: c.proofRule, publishTime: Number(c.proofPublishTime), source: c.proofSource, postedSlot: c.proofPostedSlot.toString() }
          : null,
      phoenixTrader: c.phoenixTrader !== DEFAULT ? c.phoenixTrader : null,
    },
  };
}
