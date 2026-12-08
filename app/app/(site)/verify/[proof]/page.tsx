import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { ProofView } from "@/components/verify/ProofView";
import { getMockProofSync, listMockProofsSync } from "@/lib/data/mock/proofs";

/**
 * Static export: one page per known proof. When the indexer exists, a server deployment can drop
 * `dynamicParams = false` and fetch proofs on demand; a static host can keep generating them at build.
 */
export const dynamicParams = false;

export function generateStaticParams() {
  return listMockProofsSync().map((p) => ({ proof: p.id }));
}

export async function generateMetadata({ params }: { params: Promise<{ proof: string }> }): Promise<Metadata> {
  const { proof } = await params;
  const p = getMockProofSync(proof);
  return { title: p ? `Proof: ${p.title}` : "Proof not found" };
}

export default async function ProofPage({ params }: { params: Promise<{ proof: string }> }) {
  const { proof } = await params;
  const p = getMockProofSync(proof);
  if (!p) notFound();
  return (
    <>
      <div className="pt-6">
        <Link href="/verify/" className="text-sm font-semibold text-info underline-offset-2 hover:underline">
          ← All proofs
        </Link>
      </div>
      <PageHeader eyebrow={`Proof · ${p.id}`} title={p.title} />
      <ProofView proof={p} />
    </>
  );
}
