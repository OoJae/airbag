import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Card } from "@/components/ui";
import { readDoc, renderDoc } from "@/lib/compliance.server";
import { BLOCKED_COUNTRIES, BLOCKED_REGIONS, EEA, REVIEW_COUNTRIES } from "@/lib/geofence";

export const metadata: Metadata = { title: "Risk disclosure" };

export default function RiskPage() {
  const risk = readDoc("risk-disclosure");
  const non = readDoc("non-claims");
  const named = Object.entries(BLOCKED_COUNTRIES).filter(([code]) => !EEA[code]);
  return (
    <div className="mx-auto max-w-3xl py-8">
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone="warn">Draft · requires review by counsel</Badge>
        <span className="num">sha256 {risk.sha256.slice(0, 16)}…</span>
      </div>
      <Card className="p-5 sm:p-8">
        <article className="prose-doc" dangerouslySetInnerHTML={{ __html: renderDoc(risk.markdown) }} />
      </Card>

      <Card className="mt-8 p-5 sm:p-8" id="who">
        <h2 className="text-xl font-bold tracking-tight">Who cannot use Airbag</h2>
        <p className="mt-2 text-sm text-ink-2">
          From the{" "}
          <Link className="text-info underline" href="/terms/#geofence-policy">
            geofence policy
          </Link>
          . Anyone under 18 is also excluded.
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-muted">
                <th className="border-b border-line py-2 pr-3">Where</th>
                <th className="border-b border-line py-2">Why</th>
              </tr>
            </thead>
            <tbody>
              {named.map(([code, c]) => (
                <tr key={code}>
                  <td className="border-b border-line py-2 pr-3 font-semibold">{c.name}</td>
                  <td className="border-b border-line py-2 text-ink-2">{c.why}</td>
                </tr>
              ))}
              <tr>
                <td className="border-b border-line py-2 pr-3 font-semibold">EEA ({Object.keys(EEA).length} countries)</td>
                <td className="border-b border-line py-2 text-ink-2">ESMA retail binary-options prohibition</td>
              </tr>
              <tr>
                <td className="border-b border-line py-2 pr-3 font-semibold">{Object.values(BLOCKED_REGIONS).join(", ")}</td>
                <td className="border-b border-line py-2 text-ink-2">Sanctioned regions</td>
              </tr>
              {Object.entries(REVIEW_COUNTRIES).map(([code, c]) => (
                <tr key={code}>
                  <td className="border-b border-line py-2 pr-3 font-semibold">{c.name}</td>
                  <td className="border-b border-line py-2 text-ink-2">Held until counsel clears it: {c.why}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="mt-8 p-5 sm:p-8" id="non-claims">
        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted">
          <Badge tone="warn">Draft</Badge>
          <span className="num">sha256 {non.sha256.slice(0, 16)}…</span>
        </div>
        <article className="prose-doc" dangerouslySetInnerHTML={{ __html: renderDoc(non.markdown) }} />
      </Card>
    </div>
  );
}
