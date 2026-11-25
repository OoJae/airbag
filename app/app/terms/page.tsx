import type { Metadata } from "next";
import { Badge, Card } from "@/components/ui";
import { readDoc, renderDoc } from "@/lib/compliance.server";

export const metadata: Metadata = { title: "Terms of use" };

/** Rendered at build time from docs/compliance (the single source of truth). */
export default function TermsPage() {
  const terms = readDoc("terms-of-use");
  const geo = readDoc("geofence-policy");
  return (
    <div className="mx-auto max-w-3xl py-8">
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone="warn">Draft · requires review by counsel</Badge>
        <span className="num">sha256 {terms.sha256.slice(0, 16)}…</span>
      </div>
      <Card className="p-5 sm:p-8">
        <article className="prose-doc" dangerouslySetInnerHTML={{ __html: renderDoc(terms.markdown) }} />
      </Card>
      <Card className="mt-8 p-5 sm:p-8" id="geofence-policy">
        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted">
          <Badge tone="warn">Draft</Badge>
          <span className="num">sha256 {geo.sha256.slice(0, 16)}…</span>
        </div>
        <article className="prose-doc" dangerouslySetInnerHTML={{ __html: renderDoc(geo.markdown) }} />
      </Card>
    </div>
  );
}
