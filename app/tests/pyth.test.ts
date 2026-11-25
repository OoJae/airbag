// @vitest-environment node
/**
 * The browser parser and checks against REAL mainnet account bytes from the oracle spike
 * (spikes/oracles/fixtures/*.snap*.b64, decoded independently by tools/pyth_layout.py into *.json).
 * The fixtures are read at test time and never bundled into the app.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { base64Decode } from "@/lib/base58";
import { PYTH_FEED_IDS, PYTH_PUSH_ORACLES, PYTH_RECEIVERS } from "@/lib/constants";
import { getMockProofSync, listMockProofsSync } from "@/lib/data/mock/proofs";
import {
  checkPair,
  checkPrint,
  comparePriceToBarrier,
  encodePriceUpdateV2,
  parsePriceUpdateV2,
  sha256Prefix8,
  toE8,
  PRICE_UPDATE_V2_DISCRIMINATOR,
} from "@/lib/pyth";

const FIX = path.resolve(__dirname, "..", "..", "spikes", "oracles", "fixtures");

interface FixtureJson {
  owner: string;
  decoded: {
    verification_level: { kind: string };
    feed_id: string;
    price: number;
    conf: number;
    exponent: number;
    publish_time: number;
    prev_publish_time: number;
    posted_slot: number;
    write_authority: string;
    price_message_offset: number;
  };
}

const snaps = readdirSync(FIX).filter((f) => /\.snap\d\.b64$/.test(f));

describe("PriceUpdateV2 parser on real mainnet bytes", () => {
  it("finds the fixtures", () => {
    expect(snaps.length).toBeGreaterThanOrEqual(12);
  });

  for (const f of snaps) {
    it(`decodes ${f} field for field`, () => {
      const bytes = base64Decode(readFileSync(path.join(FIX, f), "utf8"))!;
      const ref = JSON.parse(readFileSync(path.join(FIX, f.replace(/\.b64$/, ".json")), "utf8")) as FixtureJson;
      const r = parsePriceUpdateV2(bytes);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const p = r.value;
      expect(p.verification.kind).toBe(ref.decoded.verification_level.kind);
      expect(p.feedIdHex).toBe(ref.decoded.feed_id);
      expect(p.price).toBe(BigInt(ref.decoded.price));
      expect(p.conf).toBe(BigInt(ref.decoded.conf));
      expect(p.exponent).toBe(ref.decoded.exponent);
      expect(p.publishTime).toBe(BigInt(ref.decoded.publish_time));
      expect(p.prevPublishTime).toBe(BigInt(ref.decoded.prev_publish_time));
      expect(p.postedSlot).toBe(BigInt(ref.decoded.posted_slot));
      expect(p.writeAuthority).toBe(ref.decoded.write_authority);
      expect(p.messageOffset).toBe(ref.decoded.price_message_offset);
    });
  }
});

describe("prove_touch checks", () => {
  const bytes = base64Decode(readFileSync(path.join(FIX, "btc_usd.pro_compatible.snap1.b64"), "utf8"))!;
  const parsed = parsePriceUpdateV2(bytes);
  if (!parsed.ok) throw new Error("fixture");
  const pt = parsed.value.publishTime;
  const terms = {
    feedIdHex: PYTH_FEED_IDS.BTC,
    direction: "down" as const,
    barrierE8: toE8(62000),
    t0: pt - 3600n,
    tEnd: pt + 600n,
  };
  const ctx = { owner: PYTH_RECEIVERS.proCompatible, proveTime: pt + 3n, rule: "a" as const };
  const failing = (c: ReturnType<typeof checkPrint>) => c.checks.filter((x) => !x.pass).map((x) => x.id);

  it("a real Full print under the barrier passes every check", () => {
    expect(failing(checkPrint(bytes, terms, ctx))).toEqual([]);
  });

  it("rejects a push-oracle owner, a wrong feed, an early print and a price above the barrier", () => {
    expect(failing(checkPrint(bytes, terms, { ...ctx, owner: PYTH_PUSH_ORACLES.proCompatible }))).toEqual(["owner"]);
    expect(failing(checkPrint(bytes, { ...terms, feedIdHex: PYTH_FEED_IDS.SOL }, ctx))).toEqual(["feed"]);
    expect(failing(checkPrint(bytes, { ...terms, t0: pt - 10n }, ctx))).toEqual(["window"]);
    expect(failing(checkPrint(bytes, { ...terms, barrierE8: toE8(61000) }, ctx))).toEqual(["price"]);
    expect(failing(checkPrint(bytes, terms, { ...ctx, proveTime: terms.tEnd + 3601n }))).toEqual(["deadline"]);
    expect(failing(checkPrint(bytes, terms, { ...ctx, proveTime: pt - 31n }))).toEqual(["future"]);
  });

  it("rejects Partial and a tampered discriminator", () => {
    const p = parsed.value;
    const partial = encodePriceUpdateV2({
      writeAuthority: new Uint8Array(32),
      verification: { kind: "Partial", numSignatures: 3 },
      feedIdHex: p.feedIdHex,
      price: p.price,
      conf: p.conf,
      exponent: p.exponent,
      publishTime: p.publishTime,
      postedSlot: p.postedSlot,
    });
    const pp = parsePriceUpdateV2(partial);
    expect(pp.ok && pp.value.messageOffset).toBe(42);
    expect(failing(checkPrint(partial, terms, ctx))).toEqual(["full"]);
    const bad = bytes.slice();
    bad[0] = (bad[0] ?? 0) ^ 0xff;
    expect(failing(checkPrint(bad, terms, ctx))).toContain("layout");
  });

  it("price comparison is exact at the barrier (equality counts)", () => {
    expect(comparePriceToBarrier(6_200_000_000_000n, -8, toE8(62000))).toBe(0);
    expect(comparePriceToBarrier(620_000n, -1, toE8(62000))).toBe(0);
    expect(comparePriceToBarrier(6_200_000_000_001n, -8, toE8(62000))).toBe(1);
  });

  it("the discriminator constant is sha256('account:PriceUpdateV2')[..8]", async () => {
    const h = await sha256Prefix8("account:PriceUpdateV2");
    expect(Array.from(h!)).toEqual(Array.from(PRICE_UPDATE_V2_DISCRIMINATOR));
  });

  it("rule (b) needs two prints 1–10 s apart", () => {
    expect(checkPair(parsed.value, { ...parsed.value, publishTime: pt + 3n }).pass).toBe(true);
    expect(checkPair(parsed.value, parsed.value).pass).toBe(false);
    expect(checkPair(parsed.value, { ...parsed.value, publishTime: pt + 70n }).pass).toBe(false);
  });
});

describe("demo proofs", () => {
  for (const s of listMockProofsSync()) {
    it(`${s.id}: checks agree with the recorded outcome`, () => {
      const p = getMockProofSync(s.id)!;
      const terms = {
        feedIdHex: PYTH_FEED_IDS[p.claim.asset],
        direction: p.claim.direction,
        barrierE8: toE8(p.claim.barrier),
        t0: BigInt(p.claim.t0),
        tEnd: BigInt(p.claim.endsAt),
      };
      const results = p.prints.map((pr) =>
        checkPrint(base64Decode(pr.bytesBase64)!, terms, {
          owner: pr.owner,
          proveTime: BigInt(p.prove.clockTime),
          rule: p.rule === "b" ? "b" : "a",
        }),
      );
      const allPass = results.every((r) => r.checks.every((c) => c.pass));
      const pairOk = p.rule === "b" ? checkPair(results[0]!.parsed, results[1]!.parsed).pass : true;
      expect(allPass && pairOk).toBe(p.outcome === "paid");
      if (p.outcome === "rejected") {
        expect(results[0]!.checks.filter((c) => !c.pass).map((c) => c.id)).toEqual(["full"]);
      }
    });
  }

  it("the synthetic rule (b) print would fail rule (a)'s 0.25 % cap", () => {
    const p = getMockProofSync("synthetic-sol-66-rule-b")!;
    const r = checkPrint(
      base64Decode(p.prints[0]!.bytesBase64)!,
      {
        feedIdHex: PYTH_FEED_IDS.SOL,
        direction: "down",
        barrierE8: toE8(66),
        t0: BigInt(p.claim.t0),
        tEnd: BigInt(p.claim.endsAt),
      },
      { owner: p.prints[0]!.owner, proveTime: BigInt(p.prove.clockTime), rule: "a" },
    );
    expect(r.checks.filter((c) => !c.pass).map((c) => c.id)).toEqual(["conf"]);
  });

  it("real archived messages are reproduced exactly (archived_payload.*.json)", () => {
    for (const [file, id] of [
      ["archived_payload.btc_usd.json", "replay-btc-62000"],
      ["archived_payload.sol_usd.json", "replay-sol-73-catch"],
    ] as const) {
      const msg = (JSON.parse(readFileSync(path.join(FIX, file), "utf8")) as {
        merkle_price_update: { message: { price: number; conf: number; publish_time: number; feed_id: string } };
      }).merkle_price_update.message;
      const r = parsePriceUpdateV2(base64Decode(getMockProofSync(id)!.prints[0]!.bytesBase64)!);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.value.price).toBe(BigInt(msg.price));
      expect(r.value.conf).toBe(BigInt(msg.conf));
      expect(r.value.publishTime).toBe(BigInt(msg.publish_time));
      expect(r.value.feedIdHex).toBe(msg.feed_id);
    }
  });
});
