/**
 * Build-time access to docs/compliance (single source of truth for legal copy). Only server
 * components import this file. The app never keeps its own copy of the Terms or the Risk
 * Disclosure: if the docs move, the build fails instead of shipping stale text.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Marked, type Tokens } from "marked";
import type { ComplianceVersion } from "./attestation";

export type ComplianceDoc = "terms-of-use" | "risk-disclosure" | "non-claims" | "geofence-policy";

function complianceDir(): string {
  const candidates = [
    path.resolve(process.cwd(), "..", "docs", "compliance"),
    path.resolve(process.cwd(), "docs", "compliance"),
  ];
  for (const c of candidates) if (existsSync(path.join(c, "terms-of-use.md"))) return c;
  throw new Error(`docs/compliance not found (looked in ${candidates.join(", ")}). Build from the repo checkout.`);
}

export function readDoc(name: ComplianceDoc): { markdown: string; sha256: string; version: string } {
  const markdown = readFileSync(path.join(complianceDir(), `${name}.md`), "utf8");
  const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");
  const version = /Version\s+([0-9.]+),\s*([0-9-]+)/.exec(markdown);
  return { markdown, sha256, version: version ? `${version[1]} (${version[2]})` : "unversioned" };
}

export function complianceVersion(): ComplianceVersion {
  const t = readDoc("terms-of-use");
  const r = readDoc("risk-disclosure");
  return { version: `terms ${t.version}; risk ${r.version}`, termsSha256: t.sha256, riskSha256: r.sha256 };
}

const ROUTES: Record<string, string> = {
  "terms-of-use.md": "/terms/",
  "risk-disclosure.md": "/risk/",
  "non-claims.md": "/risk/#non-claims",
  "geofence-policy.md": "/terms/#geofence-policy",
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Markdown → HTML for trusted repo docs. Links to sibling docs become app routes; other repo paths become plain references. */
export function renderDoc(markdown: string): string {
  const marked = new Marked({
    gfm: true,
    renderer: {
      link(this: { parser: { parseInline(t: Tokens.Link["tokens"]): string } }, token: Tokens.Link) {
        const text = this.parser.parseInline(token.tokens);
        const href = token.href ?? "";
        if (/^https?:\/\//.test(href)) {
          return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
        }
        const base = href.split("#")[0]?.split("/").pop() ?? "";
        const route = ROUTES[base];
        if (route) return `<a href="${route}">${text}</a>`;
        return `<span class="doc-ref" title="${escapeHtml(href)} (in the repository)">${text}</span>`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
      },
    },
  });
  return marked.parse(markdown, { async: false }) as string;
}
