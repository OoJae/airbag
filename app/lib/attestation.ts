/**
 * Layer L3 of the geofence (docs/compliance/geofence-policy.md §4): before the first transaction,
 * and whenever the terms change, the user signs an off-chain message that names the hashes of the
 * Terms of Use and the Risk Disclosure and attests (i)–(v). The shell stores the record in this
 * browser only; production stores it server-side (wallet, signature, message hash, country, time).
 */
import { hexEncode } from "./base58";

export interface ComplianceVersion {
  version: string;
  termsSha256: string;
  riskSha256: string;
}

export const ATTESTATION_STATEMENTS = [
  "I am 18 or older.",
  "I am not located in, resident in or a citizen of a blocked jurisdiction (the US, Canada, the UK, the EEA, Australia, South Korea, sanctioned regions, or any place in the Geofence Policy).",
  "I am not a sanctioned person and I am not acting for one.",
  "I am not using a VPN, proxy or Tor to hide my location.",
  "I understand a touch claim is not insurance and that I can lose the full premium.",
] as const;

export function attestationMessage(args: {
  wallet: string;
  country: string;
  issuedAt: string;
  compliance: ComplianceVersion;
}): string {
  const lines = [
    "Airbag attestation",
    `Wallet: ${args.wallet}`,
    `Terms of Use sha256: ${args.compliance.termsSha256}`,
    `Risk Disclosure sha256: ${args.compliance.riskSha256}`,
    `Document version: ${args.compliance.version}`,
    `Country at signing: ${args.country}`,
    `Issued at: ${args.issuedAt}`,
    "",
    "I confirm:",
    ...ATTESTATION_STATEMENTS.map((s, i) => `(${["i", "ii", "iii", "iv", "v"][i]}) ${s}`),
  ];
  return lines.join("\n");
}

export interface AttestationRecord {
  wallet: string;
  termsSha256: string;
  riskSha256: string;
  messageSha256: string;
  signatureHex: string;
  country: string;
  issuedAt: string;
  simulated: boolean;
}

const KEY = "airbag.attestations.v1";

export function loadAttestation(wallet: string, c: ComplianceVersion): AttestationRecord | null {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]") as AttestationRecord[];
    return all.find((a) => a.wallet === wallet && a.termsSha256 === c.termsSha256 && a.riskSha256 === c.riskSha256) ?? null;
  } catch {
    return null;
  }
}

export function saveAttestation(rec: AttestationRecord) {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]") as AttestationRecord[];
    const rest = all.filter((a) => a.wallet !== rec.wallet);
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...rest, rec].slice(-20)));
  } catch {
    /* storage unavailable */
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return "";
  return hexEncode(new Uint8Array(await subtle.digest("SHA-256", new Uint8Array(bytes))));
}
