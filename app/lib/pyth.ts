/**
 * In-browser recomputation of the checks `prove_touch` runs on a Pyth `PriceUpdateV2` account.
 *
 * Ported from the oracle spike's tested reference (spikes/oracles/decoder/src/price_update.rs and
 * guard.rs; NOTES.md §1.2, §5a) so anyone can re-run them from raw account bytes. Exact integer
 * arithmetic (BigInt) is used wherever the program uses integers.
 *
 * What this does NOT check: the router signatures and Merkle path behind the account. The receiver
 * program checked those when the account was posted; re-checking them offline from an archived VAA is
 * the job of the WASM verifier hook (lib/verifier.ts), compiled from spikes/oracles/decoder/src/wire.rs.
 */
import { base58Encode, hexEncode } from "./base58";
import { ACCEPTED_RECEIVERS, POLICY, PYTH_PUSH_ORACLES } from "./constants";

/** sha256("account:PriceUpdateV2")[..8] (NOTES.md §1.2). */
export const PRICE_UPDATE_V2_DISCRIMINATOR = Uint8Array.of(0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd);
export const PRICE_UPDATE_V2_LEN = 134;
export const PRICE_FEED_MESSAGE_LEN = 84;
export const MIN_LEN_FULL = 8 + 32 + 1 + PRICE_FEED_MESSAGE_LEN + 8; // 133

export type VerificationLevel = { kind: "Full" } | { kind: "Partial"; numSignatures: number };

export interface PriceUpdateV2 {
  writeAuthority: string;
  verification: VerificationLevel;
  feedIdHex: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
  postedSlot: bigint;
  /** Where the PriceFeedMessage starts: 41 for Full, 42 for Partial (never read at fixed offsets). */
  messageOffset: number;
  bytesUsed: number;
}

export type ParseResult =
  | { ok: true; value: PriceUpdateV2 }
  | { ok: false; error: "TooShort" | "BadDiscriminator" | "BadVerificationTag"; detail: string };

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function parsePriceUpdateV2(bytes: Uint8Array): ParseResult {
  if (bytes.length < 41) return { ok: false, error: "TooShort", detail: `${bytes.length} bytes` };
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PRICE_UPDATE_V2_DISCRIMINATOR[i]) {
      return { ok: false, error: "BadDiscriminator", detail: hexEncode(bytes.slice(0, 8)) };
    }
  }
  const tag = bytes[40];
  let verification: VerificationLevel;
  let off: number;
  if (tag === 1) {
    verification = { kind: "Full" };
    off = 41;
  } else if (tag === 0) {
    if (bytes.length < 42) return { ok: false, error: "TooShort", detail: `${bytes.length} bytes` };
    verification = { kind: "Partial", numSignatures: bytes[41] ?? 0 };
    off = 42;
  } else {
    return { ok: false, error: "BadVerificationTag", detail: String(tag) };
  }
  const need = off + PRICE_FEED_MESSAGE_LEN + 8;
  if (bytes.length < need) return { ok: false, error: "TooShort", detail: `${bytes.length} < ${need}` };
  const dv = view(bytes);
  const m = off;
  return {
    ok: true,
    value: {
      writeAuthority: base58Encode(bytes.slice(8, 40)),
      verification,
      feedIdHex: hexEncode(bytes.slice(m, m + 32)),
      price: dv.getBigInt64(m + 32, true),
      conf: dv.getBigUint64(m + 40, true),
      exponent: dv.getInt32(m + 48, true),
      publishTime: dv.getBigInt64(m + 52, true),
      prevPublishTime: dv.getBigInt64(m + 60, true),
      emaPrice: dv.getBigInt64(m + 68, true),
      emaConf: dv.getBigUint64(m + 76, true),
      postedSlot: dv.getBigUint64(m + 84, true),
      messageOffset: off,
      bytesUsed: need,
    },
  };
}

export interface EncodeArgs {
  writeAuthority: Uint8Array;
  verification: VerificationLevel;
  feedIdHex: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime?: bigint;
  emaPrice?: bigint;
  emaConf?: bigint;
  postedSlot: bigint;
}

/** Writes a 134-byte PriceUpdateV2 image (used by mocks and tests; the receiver writes real ones). */
export function encodePriceUpdateV2(a: EncodeArgs): Uint8Array {
  const out = new Uint8Array(PRICE_UPDATE_V2_LEN);
  out.set(PRICE_UPDATE_V2_DISCRIMINATOR, 0);
  out.set(a.writeAuthority.slice(0, 32), 8);
  let off = 41;
  if (a.verification.kind === "Full") {
    out[40] = 1;
  } else {
    out[40] = 0;
    out[41] = a.verification.numSignatures;
    off = 42;
  }
  const dv = view(out);
  const feed = a.feedIdHex.match(/.{2}/g) ?? [];
  feed.forEach((h, i) => (out[off + i] = parseInt(h, 16)));
  dv.setBigInt64(off + 32, a.price, true);
  dv.setBigUint64(off + 40, a.conf, true);
  dv.setInt32(off + 48, a.exponent, true);
  dv.setBigInt64(off + 52, a.publishTime, true);
  dv.setBigInt64(off + 60, a.prevPublishTime ?? a.publishTime - 1n, true);
  dv.setBigInt64(off + 68, a.emaPrice ?? a.price, true);
  dv.setBigUint64(off + 76, a.emaConf ?? a.conf, true);
  dv.setBigUint64(off + 84, a.postedSlot, true);
  return out;
}

/** Human price from integer mantissa and exponent. */
export function toFloat(mantissa: bigint, exponent: number): number {
  return Number(mantissa) * Math.pow(10, exponent);
}

/** Converts a USD price to the rung's `barrier_e8` integer (1e-8 USD units). */
export function toE8(usd: number): bigint {
  return BigInt(Math.round(usd * 1e8));
}

/**
 * Exact comparison of `price × 10^(exp+8)` against `barrier_e8` (NOTES.md §5a check 7).
 * Returns −1, 0 or 1 like a comparator.
 */
export function comparePriceToBarrier(price: bigint, exponent: number, barrierE8: bigint): -1 | 0 | 1 {
  const shift = exponent + 8;
  let lhs = price;
  let rhs = barrierE8;
  if (shift >= 0) lhs = price * 10n ** BigInt(shift);
  else rhs = barrierE8 * 10n ** BigInt(-shift);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export interface TouchTerms {
  feedIdHex: string;
  direction: "down" | "up";
  barrierE8: bigint;
  /** Purchase time (unix s). Prints count from t0 + 30 s. */
  t0: bigint;
  /** Window end T (unix s, inclusive). */
  tEnd: bigint;
}

export interface ProofContext {
  /** Owner program of the price account, base58. */
  owner: string;
  /** Unix time of the `prove_touch` transaction's clock. */
  proveTime: bigint;
  /** Outage extension, seconds (usually 0). */
  extensionSeconds?: bigint;
  rule: "a" | "b";
}

export interface CheckResult {
  id: string;
  label: string;
  /** Where the rule comes from. */
  source: string;
  expected: string;
  actual: string;
  pass: boolean;
}

export async function sha256Prefix8(text: string): Promise<Uint8Array | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const h = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return h.slice(0, 8);
}

function fmtTime(t: bigint): string {
  const n = Number(t);
  return Number.isFinite(n) ? `${new Date(n * 1000).toISOString().replace(".000Z", "Z")} (${t})` : String(t);
}

/**
 * Every per-print check for rule (a), or one print's share of rule (b).
 * Mirrors `accept_print` + `check_touch_single` (spikes/oracles/decoder/src/guard.rs) and
 * ARCHITECTURE.md §4.3.
 */
export function checkPrint(bytes: Uint8Array, terms: TouchTerms, ctx: ProofContext): {
  parsed: PriceUpdateV2 | null;
  checks: CheckResult[];
} {
  const checks: CheckResult[] = [];
  const ownerOk = ACCEPTED_RECEIVERS.includes(ctx.owner);
  const ownerIsPush = (Object.values(PYTH_PUSH_ORACLES) as string[]).includes(ctx.owner);
  checks.push({
    id: "owner",
    label: "Owner is an allowlisted Pyth receiver",
    source: "NOTES.md §5a check 1",
    expected: "rec5EKMG… (Core) or rec2HHDD… (Pro-compatible)",
    actual: ownerIsPush ? `${ctx.owner} (a push-oracle program: never an owner)` : ctx.owner,
    pass: ownerOk,
  });
  const lenOk = bytes.length >= MIN_LEN_FULL;
  const discOk = PRICE_UPDATE_V2_DISCRIMINATOR.every((b, i) => bytes[i] === b);
  checks.push({
    id: "layout",
    label: "PriceUpdateV2 account layout",
    source: "NOTES.md §1.2",
    expected: `≥ ${MIN_LEN_FULL} bytes, discriminator 22f123639d7ef4cd`,
    actual: `${bytes.length} bytes, discriminator ${hexEncode(bytes.slice(0, 8))}`,
    pass: lenOk && discOk,
  });
  const parsed = parsePriceUpdateV2(bytes);
  if (!parsed.ok) {
    checks.push({
      id: "parse",
      label: "Account decodes",
      source: "NOTES.md §1.2",
      expected: "a valid PriceUpdateV2",
      actual: `${parsed.error}: ${parsed.detail}`,
      pass: false,
    });
    return { parsed: null, checks };
  }
  const p = parsed.value;
  checks.push({
    id: "full",
    label: "Verification level is Full",
    source: "NOTES.md §5a check 3",
    expected: "Full (tag byte 1)",
    actual: p.verification.kind === "Full" ? "Full" : `Partial{${p.verification.numSignatures}}`,
    pass: p.verification.kind === "Full",
  });
  checks.push({
    id: "feed",
    label: "Feed is the claim's asset feed",
    source: "NOTES.md §5a check 4",
    expected: terms.feedIdHex,
    actual: p.feedIdHex,
    pass: p.feedIdHex === terms.feedIdHex.toLowerCase(),
  });
  const armed = terms.t0 + BigInt(POLICY.armDelaySeconds);
  checks.push({
    id: "window",
    label: "Publish time inside the claim window",
    source: "NOTES.md §5a check 5",
    expected: `${fmtTime(armed)} ≤ t ≤ ${fmtTime(terms.tEnd)}`,
    actual: fmtTime(p.publishTime),
    pass: p.publishTime >= armed && p.publishTime <= terms.tEnd,
  });
  const deadline = terms.tEnd + BigInt(POLICY.proofGraceSeconds) + (ctx.extensionSeconds ?? 0n);
  checks.push({
    id: "deadline",
    label: "Proof submitted before the proof deadline",
    source: "ARCHITECTURE.md §4.3",
    expected: `prove_touch clock ≤ ${fmtTime(deadline)}`,
    actual: fmtTime(ctx.proveTime),
    pass: ctx.proveTime <= deadline,
  });
  checks.push({
    id: "future",
    label: "Print is not from the future",
    source: "NOTES.md §5a check 6",
    expected: `publish time ≤ clock + ${POLICY.maxFutureSkewSeconds} s`,
    actual: `${p.publishTime - ctx.proveTime} s relative to the clock`,
    pass: p.publishTime <= ctx.proveTime + BigInt(POLICY.maxFutureSkewSeconds),
  });
  const cmp = comparePriceToBarrier(p.price, p.exponent, terms.barrierE8);
  const through = terms.direction === "down" ? cmp <= 0 : cmp >= 0;
  checks.push({
    id: "price",
    label: terms.direction === "down" ? "Price at or below the barrier" : "Price at or above the barrier",
    source: "NOTES.md §5a check 7 (exact integer compare; equality counts)",
    expected: `price × 10^(exp+8) ${terms.direction === "down" ? "≤" : "≥"} ${terms.barrierE8} (barrier_e8)`,
    actual: `${p.price} × 10^(${p.exponent}+8) ${cmp < 0 ? "<" : cmp > 0 ? ">" : "="} barrier`,
    pass: p.price > 0n && through,
  });
  const capBps = BigInt(ctx.rule === "a" ? POLICY.ruleA.maxConfBps : POLICY.ruleB.maxConfBps);
  const confOk = p.price > 0n && p.conf * 10_000n <= capBps * p.price;
  const confBps = p.price > 0n ? Number((p.conf * 1_000_000n) / p.price) / 100 : NaN;
  checks.push({
    id: "conf",
    label: `Confidence within the rule (${ctx.rule}) cap`,
    source: "NOTES.md §5a check 8",
    expected: `conf ≤ ${Number(capBps) / 100}% of price`,
    actual: `${confBps.toFixed(2)} bps of price`,
    pass: confOk,
  });
  return { parsed: p, checks };
}

/** Rule (b): two prints that each pass, 1–10 s apart (a single account passed twice fails: Δ = 0). */
export function checkPair(a: PriceUpdateV2 | null, b: PriceUpdateV2 | null): CheckResult {
  const dt = a && b ? Number(b.publishTime - a.publishTime) : NaN;
  const sep = Math.abs(dt);
  return {
    id: "pair",
    label: "Two prints, 1–10 s apart",
    source: "NOTES.md §5a check 10",
    expected: `${POLICY.ruleB.minSepSeconds} s ≤ |Δt| ≤ ${POLICY.ruleB.maxSepSeconds} s`,
    actual: Number.isFinite(sep) ? `|Δt| = ${sep} s` : "missing print",
    pass: sep >= POLICY.ruleB.minSepSeconds && sep <= POLICY.ruleB.maxSepSeconds,
  };
}
