/**
 * Demo proofs for the Verify page. None is a mainnet payout.
 *
 * Three of them reuse REAL signed Pyth messages archived from public mainnet transactions
 * (spikes/oracles/fixtures/archived_payload.{btc,sol}_usd.json) and mirror the LiteSVM suite,
 * which re-posts the BTC print through rec2HHDD and pays claims on a $62,000 down barrier
 * (tests/litesvm/tests/cu.rs `pyth_post_and_proof_in_one_transaction`; tests/litesvm/src/world.rs P_BTC).
 * The PriceUpdateV2 account images are reconstructed from those message fields; the write
 * authority, account address and claim are test fixtures.
 *
 * The fourth is SYNTHETIC: invented prints that show rule (b).
 */
import { base58Encode, base64Encode } from "../../base58";
import { PYTH_FEED_IDS, PYTH_RECEIVERS } from "../../constants";
import { encodePriceUpdateV2 } from "../../pyth";
import type { ProofSource } from "../sources";
import type { PrintEvidence, ProofRecord, ProofSummary } from "../types";
import { bytesFor } from "./prng";
import { ARCHIVED_BTC, ARCHIVED_SOL } from "../fixtures/archived-payloads";

const addr = (label: string) => base58Encode(bytesFor(label));
const P_BTC = 1_795_132_800; // 2026-11-20T00:00:00Z, archived BTC/USD print
const P_SOL = 1_795_132_428; // 2026-11-19T23:53:48Z, archived SOL/USD print

const PROVER = bytesFor("demo-prover");
const PROVER_B58 = base58Encode(PROVER);

function print(
  label: string,
  owner: string,
  args: Parameters<typeof encodePriceUpdateV2>[0],
  synthetic: boolean,
): PrintEvidence {
  // Real prints carry their signed payload, so the Verify page can check the router signatures too.
  const archived = synthetic ? null : args.feedIdHex === PYTH_FEED_IDS.BTC ? ARCHIVED_BTC : args.feedIdHex === PYTH_FEED_IDS.SOL ? ARCHIVED_SOL : null;
  return {
    account: addr(`print:${label}`),
    owner,
    bytesBase64: base64Encode(encodePriceUpdateV2(args)),
    postTx: archived?.sourceSignature ?? null,
    synthetic,
    payload: archived ? { vaaBase64: archived.vaaBase64, merkleBase64: archived.merkleBase64 } : undefined,
  };
}

/** Real BTC/USD message fields (archived_payload.btc_usd.json → merkle_price_update.message). */
const BTC_MSG = {
  feedIdHex: PYTH_FEED_IDS.BTC,
  price: 6_191_638_091_926n,
  conf: 4_286_908_074n,
  exponent: -8,
  publishTime: BigInt(P_BTC),
  prevPublishTime: BigInt(P_BTC - 1),
  emaPrice: 6_192_400_210_000n,
  emaConf: 3_576_241_579n,
};

/** Real SOL/USD message fields (archived_payload.sol_usd.json). */
const SOL_MSG = {
  feedIdHex: PYTH_FEED_IDS.SOL,
  price: 7_309_191_271n,
  conf: 2_052_269n,
  exponent: -8,
  publishTime: BigInt(P_SOL),
  prevPublishTime: BigInt(P_SOL - 1),
  emaPrice: 7_296_667_230n,
  emaConf: 3_141_233n,
};

const OWNER_A = addr("claim-owner-a");
const OWNER_B = addr("claim-owner-b");
const OWNER_C = addr("claim-owner-c");

const SYN_T = 1_794_714_077; // 2026-11-15T03:41:17Z (synthetic scenario)

const PROOFS: ProofRecord[] = [
  {
    id: "replay-btc-62000",
    title: "BTC touches $62,000: paid by a real archived print",
    demo: true,
    outcome: "paid",
    rule: "a",
    claim: {
      id: addr("claim:replay-btc-62000"),
      owner: OWNER_A,
      asset: "BTC",
      direction: "down",
      barrier: 62000,
      cover: 100,
      t0: P_BTC - 7_195,
      endsAt: P_BTC + 1_800,
      window: "event",
      payoutMode: "wallet",
    },
    prints: [
      print(
        "btc-full",
        PYTH_RECEIVERS.proCompatible,
        { writeAuthority: PROVER, verification: { kind: "Full" }, postedSlot: 471_528_499n, ...BTC_MSG },
        false,
      ),
    ],
    prove: { signature: null, slot: 471_528_499, clockTime: P_BTC + 3, prover: PROVER_B58, bountyUsd: 0.1 },
    payout: { toAccount: addr("usdc-ata:a"), amountUsd: 100, latencySeconds: 3 },
    note:
      "LiteSVM replay on mainnet bytecode: the archived print was re-posted through rec2HHDD (which records Full) and prove_touch paid in the same v0 transaction (202,760 CU for one claim; docs/CU_TABLE.md). No network transaction was sent.",
  },
  {
    id: "replay-btc-62000-partial",
    title: "Same print, wrong path: Partial{3} is rejected",
    demo: true,
    outcome: "rejected",
    rule: "a",
    claim: {
      id: addr("claim:replay-btc-62000"),
      owner: OWNER_A,
      asset: "BTC",
      direction: "down",
      barrier: 62000,
      cover: 100,
      t0: P_BTC - 7_195,
      endsAt: P_BTC + 1_800,
      window: "event",
      payoutMode: "wallet",
    },
    prints: [
      print(
        "btc-partial",
        PYTH_RECEIVERS.core,
        {
          writeAuthority: bytesFor("demo-other-poster"),
          verification: { kind: "Partial", numSignatures: 3 },
          postedSlot: 471_528_491n,
          ...BTC_MSG,
        },
        false,
      ),
    ],
    prove: { signature: null, slot: 471_528_495, clockTime: P_BTC + 2, prover: addr("demo-other-prover"), bountyUsd: 0 },
    payout: null,
    note:
      "This exact signed message was posted on mainnet through rec5EKMG's atomic path (slot 471,528,491), which records Partial{3} under today's 3-of-5 router quorum (spikes/oracles/NOTES.md §0.2). prove_touch accepts Full only. A prover re-posts the same signed print through rec2HHDD, which records Full, and the claim pays (previous proof).",
  },
  {
    id: "replay-sol-73-catch",
    title: "SOL touches $73.10: paid into the owner's Phoenix account",
    demo: true,
    outcome: "paid",
    rule: "a",
    claim: {
      id: addr("claim:replay-sol-73"),
      owner: OWNER_B,
      asset: "SOL",
      direction: "down",
      barrier: 73.1,
      cover: 25,
      t0: P_SOL - 5_400,
      endsAt: P_SOL + 3_600,
      window: "event",
      payoutMode: "phoenix",
    },
    prints: [
      print(
        "sol-full",
        PYTH_RECEIVERS.proCompatible,
        { writeAuthority: PROVER, verification: { kind: "Full" }, postedSlot: 471_526_753n, ...SOL_MSG },
        false,
      ),
    ],
    prove: { signature: null, slot: 471_526_755, clockTime: P_SOL + 4, prover: PROVER_B58, bountyUsd: 0.1 },
    payout: { toAccount: addr("phoenix-trader:b:2"), amountUsd: 25, latencySeconds: 5 },
    note:
      "Delivery into the owner's own isolated Phoenix subaccount uses a deposit permission the owner granted once (bit 1<<12): it can add funds, never withdraw (spikes/phoenix/NOTES.md §5.3). Illustrative claim; the SOL print is a real archived message.",
  },
  {
    id: "synthetic-sol-66-rule-b",
    title: "Synthetic wick: two prints satisfy rule (b)",
    demo: true,
    outcome: "paid",
    rule: "b",
    claim: {
      id: addr("claim:synthetic-sol-66"),
      owner: OWNER_C,
      asset: "SOL",
      direction: "down",
      barrier: 66,
      cover: 20,
      t0: SYN_T - 40_000,
      endsAt: SYN_T + 70_000,
      window: "weekend",
      payoutMode: "wallet",
    },
    prints: [
      print(
        "syn-1",
        PYTH_RECEIVERS.proCompatible,
        {
          writeAuthority: PROVER,
          verification: { kind: "Full" },
          feedIdHex: PYTH_FEED_IDS.SOL,
          price: 6_597_120_000n,
          conf: 27_050_000n,
          exponent: -8,
          publishTime: BigInt(SYN_T),
          postedSlot: 470_000_100n,
        },
        true,
      ),
      print(
        "syn-2",
        PYTH_RECEIVERS.proCompatible,
        {
          writeAuthority: PROVER,
          verification: { kind: "Full" },
          feedIdHex: PYTH_FEED_IDS.SOL,
          price: 6_588_400_000n,
          conf: 59_300_000n,
          exponent: -8,
          publishTime: BigInt(SYN_T + 2),
          postedSlot: 470_000_106n,
        },
        true,
      ),
    ],
    prove: { signature: null, slot: 470_000_112, clockTime: SYN_T + 7, prover: PROVER_B58, bountyUsd: 0.1 },
    payout: { toAccount: addr("usdc-ata:c"), amountUsd: 20, latencySeconds: 8 },
    note:
      "SYNTHETIC: prices and times are invented to illustrate rule (b). The first print's confidence (0.41%) is too wide for rule (a)'s 0.25% cap, so the prover submits two Full prints 2 s apart, each within rule (b)'s 2% cap. Both come from the same Pyth signer set: rule (b) filters a one-tick outlier, it does not add independent signers (non-claims.md item 8).",
  },
];

function summary(p: ProofRecord): ProofSummary {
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

export class MockProofSource implements ProofSource {
  async listRecent(limit = 20): Promise<ProofSummary[]> {
    return PROOFS.slice(0, limit).map(summary);
  }

  async getProof(id: string): Promise<ProofRecord | null> {
    return PROOFS.find((p) => p.id === id) ?? null;
  }

  staticIds(): string[] {
    return PROOFS.map((p) => p.id);
  }
}

/** Synchronous access for server components during static export. */
export function getMockProofSync(id: string): ProofRecord | null {
  return PROOFS.find((p) => p.id === id) ?? null;
}

export function listMockProofsSync(): ProofSummary[] {
  return PROOFS.map(summary);
}
