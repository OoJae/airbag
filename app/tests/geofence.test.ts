// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCKED_COUNTRIES, BLOCKED_REGIONS, DEVNET_GEO_BANNER, DISCLAIMER, EEA, REVIEW_COUNTRIES, evaluateGeo, evaluateGeoForCluster, geoModeFor } from "@/lib/geofence";

const POLICY = readFileSync(
  path.resolve(__dirname, "..", "..", "docs", "compliance", "geofence-policy.md"),
  "utf8",
);

describe("evaluateGeo (policy §2–§4)", () => {
  it("blocks every named jurisdiction and the EEA", () => {
    for (const c of ["US", "CA", "GB", "AU", "KR", "CU", "IR", "KP", "SY", "RU", "BY", "DE", "FR", "NO", "IS", "LI"]) {
      expect(evaluateGeo({ country: c }).allowed, c).toBe(false);
    }
  });

  it("holds the review list until counsel clears it", () => {
    for (const c of Object.keys(REVIEW_COUNTRIES)) {
      expect(evaluateGeo({ country: c }).reason).toBe("REVIEW_PENDING");
    }
  });

  it("blocks sanctioned regions inside an otherwise allowed country", () => {
    expect(evaluateGeo({ country: "UA" }).allowed).toBe(true);
    expect(evaluateGeo({ country: "UA", region: "UA-43" }).reason).toBe("BLOCKED_REGION");
  });

  it("fails closed on unknown location and on anonymisers", () => {
    expect(evaluateGeo({ country: null }).reason).toBe("GEO_UNKNOWN");
    expect(evaluateGeo({ country: "AR", anonymizer: true }).reason).toBe("ANONYMIZER");
    expect(evaluateGeo({ country: "ZZZ" }).allowed).toBe(false);
  });

  it("allows the demo region only when explicitly in mock mode", () => {
    expect(evaluateGeo({ country: null, demo: true }).reason).toBe("DEMO_REGION");
    expect(evaluateGeo({ country: null, demo: false }).allowed).toBe(false);
  });

  it("has all 30 EEA states", () => {
    expect(Object.keys(EEA)).toHaveLength(30);
  });
});

describe("the table stays in sync with docs/compliance/geofence-policy.md", () => {
  it("every blocked country outside the EEA is named in the policy", () => {
    const named = Object.entries(BLOCKED_COUNTRIES).filter(([code]) => !EEA[code]);
    for (const [, c] of named) expect(POLICY, c.name).toContain(c.name);
  });

  it("every review-list country and sanctioned region is named in the policy", () => {
    for (const c of Object.values(REVIEW_COUNTRIES)) expect(POLICY).toContain(c.name);
    for (const r of Object.values(BLOCKED_REGIONS)) expect(POLICY).toContain(r);
  });

  it("the footer disclaimer is the policy's §6 text, verbatim", () => {
    expect(POLICY).toContain(DISCLAIMER);
  });
});

describe("geofence mode by cluster (devnet advisory, mainnet unchanged)", () => {
  const inputs = [{ country: "US" }, { country: "DE" }, { country: null }, { country: "AR", anonymizer: true }, { country: "UA", region: "UA-43" }, { country: "IN" }, { country: "AR" }];

  it("mainnet (and localnet, mock) enforce exactly as before", () => {
    expect(geoModeFor("mainnet")).toBe("enforce");
    expect(geoModeFor("localnet")).toBe("enforce");
    expect(geoModeFor(null)).toBe("enforce");
    for (const i of inputs) {
      expect(evaluateGeoForCluster(i, "mainnet")).toEqual(evaluateGeo(i));
      expect(evaluateGeoForCluster(i, null)).toEqual(evaluateGeo(i));
    }
    expect(evaluateGeoForCluster({ country: "US" }, "mainnet").allowed).toBe(false);
    expect(evaluateGeoForCluster({ country: null }, "mainnet").reason).toBe("GEO_UNKNOWN");
  });

  it("devnet never blocks (no real money) and keeps what mainnet would decide for the banner", () => {
    expect(geoModeFor("devnet")).toBe("advisory");
    for (const i of inputs) {
      const d = evaluateGeoForCluster(i, "devnet");
      expect(d.allowed, JSON.stringify(i)).toBe(true);
      expect(d.reason).toBe("DEVNET_ADVISORY");
      expect(d.advisory).toEqual({ allowed: evaluateGeo(i).allowed, reason: evaluateGeo(i).reason, label: evaluateGeo(i).label });
    }
    // NEXT_PUBLIC_GEO_URL unset: the location is unknown, still not blocked on devnet
    expect(evaluateGeoForCluster({ country: null }, "devnet").advisory?.reason).toBe("GEO_UNKNOWN");
    expect(DEVNET_GEO_BANNER).toMatch(/^Devnet test deployment: no real money\. The mainnet app is geofenced/);
    for (const name of ["the US", "Canada", "the UK", "the EEA"]) expect(DEVNET_GEO_BANNER).toContain(name);
  });
});
