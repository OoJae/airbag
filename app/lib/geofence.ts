/**
 * Geofence policy as data. Mirrors docs/compliance/geofence-policy.md §2–§3 (v0.1, 2026-11-19).
 * DRAFT, not legal advice: the compliance owner changes this list by pull request (policy §8).
 * A unit test (tests/geofence.test.ts) checks the policy document still names every entry here.
 *
 * This is layer L1's decision table only. In production L1 runs at the edge and on the
 * transaction-building API; the browser gate is a convenience, never the enforcement point.
 */

export type GeoReason =
  | "ALLOWED"
  | "DEMO_REGION"
  | "GEO_UNKNOWN"
  | "ANONYMIZER"
  | "BLOCKED_COUNTRY"
  | "BLOCKED_REGION"
  | "REVIEW_PENDING"
  | "DEVNET_ADVISORY";

export interface GeoInput {
  /** ISO 3166-1 alpha-2, upper case. */
  country?: string | null;
  /** ISO 3166-2 subdivision, e.g. "UA-43". */
  region?: string | null;
  /** VPN, proxy, Tor exit or hosting/datacenter ASN, as reported by the edge. */
  anonymizer?: boolean;
  /** Mock geolocation in a preview build ("demo region"). Never true in production. */
  demo?: boolean;
}

export interface GeoDecision {
  allowed: boolean;
  reason: GeoReason;
  label: string;
  /** Advisory mode (devnet): what the mainnet geofence would have decided; never enforced. */
  advisory?: { allowed: boolean; reason: GeoReason; label: string };
}

/**
 * `enforce` everywhere real money can move (mainnet, and localnet/mock builds, unchanged);
 * `advisory` on devnet: a test deployment with a test token moves no real money, so the
 * geofence never blocks there. It shows `DEVNET_GEO_BANNER` instead (with what the mainnet
 * geofence would decide), so testers and reviewers in restricted regions can try the flow.
 */
export type GeoMode = "enforce" | "advisory";

export function geoModeFor(cluster: string | null | undefined): GeoMode {
  return cluster === "devnet" ? "advisory" : "enforce";
}

/** The devnet banner (advisory mode), with the mainnet restricted list. */
export const DEVNET_GEO_BANNER =
  "Devnet test deployment: no real money. The mainnet app is geofenced (not available in the US, Canada, the UK, the EEA, Australia, South Korea, sanctioned regions, or, until counsel clears them, the review list).";

/** `evaluateGeo` under the cluster's mode: on devnet the decision is always allowed, the real one kept as `advisory`. */
export function evaluateGeoForCluster(input: GeoInput, cluster: string | null | undefined): GeoDecision {
  const d = evaluateGeo(input);
  if (geoModeFor(cluster) === "enforce") return d;
  return { allowed: true, reason: "DEVNET_ADVISORY", label: "Devnet test deployment (geofence advisory)", advisory: { allowed: d.allowed, reason: d.reason, label: d.label } };
}

/** EU-27 plus Iceland, Liechtenstein and Norway (policy §2 row 4). */
export const EEA: Record<string, string> = {
  AT: "Austria",
  BE: "Belgium",
  BG: "Bulgaria",
  HR: "Croatia",
  CY: "Cyprus",
  CZ: "Czechia",
  DK: "Denmark",
  EE: "Estonia",
  FI: "Finland",
  FR: "France",
  DE: "Germany",
  GR: "Greece",
  HU: "Hungary",
  IE: "Ireland",
  IT: "Italy",
  LV: "Latvia",
  LT: "Lithuania",
  LU: "Luxembourg",
  MT: "Malta",
  NL: "Netherlands",
  PL: "Poland",
  PT: "Portugal",
  RO: "Romania",
  SK: "Slovakia",
  SI: "Slovenia",
  ES: "Spain",
  SE: "Sweden",
  IS: "Iceland",
  LI: "Liechtenstein",
  NO: "Norway",
};

/** Policy §2 rows 1–3 and 5–7 (the named countries), plus the EEA (row 4). */
export const BLOCKED_COUNTRIES: Record<string, { name: string; why: string }> = {
  US: { name: "United States", why: "Phoenix Terms §2.2(a); US derivatives and state-law issues" },
  CA: { name: "Canada", why: "Phoenix Terms §2.2(a); CSA MI 91-102 prohibits binary options under 30 days" },
  GB: { name: "United Kingdom", why: "Phoenix Terms §2.2(a); FCA permanent retail binary-options ban" },
  AU: { name: "Australia", why: "ASIC binary-options product intervention order, extended to 2031" },
  KR: { name: "South Korea", why: "Criminal Act gambling prohibition" },
  CU: { name: "Cuba", why: "Comprehensive sanctions" },
  IR: { name: "Iran", why: "Comprehensive sanctions" },
  KP: { name: "North Korea", why: "Comprehensive sanctions" },
  SY: { name: "Syria", why: "Comprehensive sanctions" },
  RU: { name: "Russia", why: "Comprehensive sanctions" },
  BY: { name: "Belarus", why: "Comprehensive sanctions" },
  ...Object.fromEntries(
    Object.entries(EEA).map(([code, name]) => [code, { name, why: "ESMA retail binary-options prohibition (EEA)" }]),
  ),
};

/**
 * Policy §2 row 7: Crimea and the non-government-controlled areas of the Donetsk, Luhansk, Kherson
 * and Zaporizhzhia regions. IP geolocation cannot resolve control lines, so this table blocks the
 * whole subdivision (fail closed). The compliance owner should confirm this reading.
 */
export const BLOCKED_REGIONS: Record<string, string> = {
  "UA-43": "Crimea",
  "UA-40": "Crimea", // Sevastopol, on the Crimean peninsula
  "UA-14": "Donetsk",
  "UA-09": "Luhansk",
  "UA-65": "Kherson",
  "UA-23": "Zaporizhzhia",
};

/** Policy §3: blocked by default until counsel clears each one. */
export const REVIEW_COUNTRIES: Record<string, { name: string; why: string }> = {
  IN: { name: "India", why: "Promotion and Regulation of Online Gaming Act, 2025" },
  SG: { name: "Singapore", why: "Ordered ISPs to block Polymarket (January 2025)" },
  TW: { name: "Taiwan", why: "Reported arrests over prediction-market bets" },
  NG: { name: "Nigeria", why: "Not yet researched; held until the legal memo" },
  VN: { name: "Vietnam", why: "Not yet researched; held until the legal memo" },
  BR: { name: "Brazil", why: "Not yet researched; held until the legal memo" },
};

/** The marketing disclaimer from policy §6, used verbatim in the footer. */
export const DISCLAIMER =
  "Not available to persons in the US, Canada, the UK, the EEA, Australia, South Korea or sanctioned regions. 18+. Touch claims are not insurance; you can lose the full premium.";

export function evaluateGeo(input: GeoInput): GeoDecision {
  if (input.anonymizer) {
    return { allowed: false, reason: "ANONYMIZER", label: "VPN, proxy, Tor or datacenter network" };
  }
  const region = input.region?.toUpperCase() ?? null;
  if (region && BLOCKED_REGIONS[region]) {
    return { allowed: false, reason: "BLOCKED_REGION", label: BLOCKED_REGIONS[region] };
  }
  const country = input.country?.toUpperCase() ?? null;
  if (!country) {
    if (input.demo) return { allowed: true, reason: "DEMO_REGION", label: "Demo region (mock geolocation)" };
    return { allowed: false, reason: "GEO_UNKNOWN", label: "Location could not be determined" };
  }
  const blocked = BLOCKED_COUNTRIES[country];
  if (blocked) return { allowed: false, reason: "BLOCKED_COUNTRY", label: blocked.name };
  const review = REVIEW_COUNTRIES[country];
  if (review) return { allowed: false, reason: "REVIEW_PENDING", label: `${review.name} (pending legal review)` };
  if (!/^[A-Z]{2}$/.test(country)) return { allowed: false, reason: "GEO_UNKNOWN", label: "Unrecognised location" };
  return { allowed: true, reason: "ALLOWED", label: country };
}
