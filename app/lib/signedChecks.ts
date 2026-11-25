/**
 * Check rows from the WASM verifier (lib/verifier.ts) for the Verify page:
 * - the signed payload verifies (router signatures, 3-of-5 quorum, emitter, Merkle path);
 * - the signed message equals the message in the account the program read (so the account is
 *   exactly what the signers attested to);
 * - a second, independent decoder (the oracle spike's Rust parser, in WASM) reads the account bytes
 *   the same way as lib/pyth.ts.
 */
import type { SignatureVerification, WasmDecodedPrint } from "./data/adapters";
import type { CheckResult, PriceUpdateV2 } from "./pyth";

const SRC_WIRE = "spikes/oracles/decoder/src/wire.rs (verify_archived_print), compiled to WASM";

export function signedPayloadChecks(v: SignatureVerification, account: PriceUpdateV2 | null): CheckResult[] {
  const out: CheckResult[] = [
    {
      id: "sig-quorum",
      label: "Router signatures recover to the on-chain router set (guardian set 1) with quorum",
      source: SRC_WIRE,
      expected: "≥ 3 of 5 valid signatures, strictly increasing signer index, Pythnet emitter (chain 26)",
      actual: v.ok ? `${v.validSignatures ?? v.signers.length} valid · ${v.quorum}` : v.detail,
      pass: v.ok,
    },
    {
      id: "sig-merkle",
      label: "The price message is in the signed Merkle root",
      source: SRC_WIRE,
      expected: "keccak160 path from the message to the VAA's AUWV root",
      actual: v.ok ? `root ${v.merkleRoot ?? "?"} · ${v.proofLevels ?? "?"} levels` : v.detail,
      pass: v.ok,
    },
  ];
  if (v.ok && v.message && account) {
    const m = v.message;
    const same =
      m.feedId === account.feedIdHex &&
      m.price === account.price.toString() &&
      m.conf === account.conf.toString() &&
      m.exponent === account.exponent &&
      BigInt(m.publishTime) === account.publishTime &&
      BigInt(m.prevPublishTime) === account.prevPublishTime;
    out.push({
      id: "sig-matches-account",
      label: "The signed message equals the message stored in the account the program read",
      source: "feed, price, conf, exponent, publish_time, prev_publish_time compared field by field",
      expected: `${account.feedIdHex.slice(0, 8)}… ${account.price} e${account.exponent} @ ${account.publishTime}`,
      actual: `${m.feedId.slice(0, 8)}… ${m.price} e${m.exponent} @ ${m.publishTime}`,
      pass: same,
    });
  }
  return out;
}

export function secondDecoderCheck(d: WasmDecodedPrint, ts: PriceUpdateV2 | null): CheckResult {
  const agree =
    d.ok &&
    ts !== null &&
    d.message !== undefined &&
    d.message.feedId === ts.feedIdHex &&
    d.message.price === ts.price.toString() &&
    d.message.conf === ts.conf.toString() &&
    d.message.publishTime === Number(ts.publishTime) &&
    (d.verificationLevel === "Full") === (ts.verification.kind === "Full") &&
    d.postedSlot === ts.postedSlot.toString();
  return {
    id: "second-decoder",
    label: "A second decoder (the spike's Rust parser, in WASM) reads the same fields",
    source: "spikes/oracles/decoder/src/price_update.rs vs lib/pyth.ts",
    expected: ts ? `${ts.verification.kind} · ${ts.price} @ ${ts.publishTime} · slot ${ts.postedSlot}` : "a parsable account",
    actual: d.ok && d.message ? `${d.verificationLevel} · ${d.message.price} @ ${d.message.publishTime} · slot ${d.postedSlot}` : d.detail,
    pass: agree,
  };
}
