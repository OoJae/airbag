// @vitest-environment node
/**
 * Copy lint: user-facing source must follow docs/compliance/non-claims.md ("Words we never use") and
 * geofence-policy.md §6. Sanctioned negations ("not insurance", "not liquidation odds") are allowed.
 * Rendered compliance documents are read from docs/ at build time and are not scanned here.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const DIRS = ["app", "components", "lib"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|css)$/.test(f) ? [p] : [];
  });
}

const BANNED: { re: RegExp; allow?: RegExp[]; why: string }[] = [
  { re: /\binsur(ance|ed)\b/gi, allow: [/\bnot\s+insurance\b/i], why: "say “touch claim”" },
  { re: /\bprotect(s|ed|ion|ing)?\b/gi, why: "nothing about the outcome is protected" },
  { re: /\bguarantee(s|d)?\b/gi, why: "no guarantees" },
  { re: /\brisk[- ]free\b/gi, why: "never risk-free" },
  { re: /\bsame[- ](slot|block)\b/gi, why: "say “seconds”" },
  { re: /\binstant(ly|aneous)?\b/gi, allow: [/WebAssembly\.instantiate/], why: "say “seconds”" },
  { re: /\breal[- ]time payout/gi, why: "say “seconds”" },
  { re: /\bthe moment\b/gi, why: "say “seconds after the print”" },
  { re: /\bliquidation odds\b/gi, allow: [/\b(not|never)\s+liquidation odds\b/i], why: "say “Pyth-touch odds”" },
  { re: /\btrustless\b/gi, why: "name what is still trusted" },
  { re: /\bnon-custodial\b/gi, why: "qualify custody precisely" },
  { re: /\bhedged\b/gi, why: "the vault is fully reserved, unhedged" },
  { re: /(?<!un)\baudited\b/gi, why: "nothing is audited" },
];

describe("copy follows docs/compliance wording", () => {
  const all = DIRS.flatMap((d) => files(path.join(ROOT, d)));

  it("scans the source", () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it("uses no banned words", () => {
    const hits: string[] = [];
    for (const f of all) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        for (const b of BANNED) {
          for (const m of line.matchAll(b.re)) {
            // Context includes the end of the previous line, so wrapped negations ("not\n liquidation odds") count.
            const prev = (lines[i - 1] ?? "").trim().slice(-40);
            const ctx = `${prev} ${line.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + m[0].length + 40)}`;
            if (b.allow?.some((a) => a.test(ctx))) continue;
            hits.push(`${path.relative(ROOT, f)}:${i + 1} “${m[0]}” (${b.why})`);
          }
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
