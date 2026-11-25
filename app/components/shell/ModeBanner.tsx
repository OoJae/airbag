"use client";

import { useData, useLive } from "@/components/providers";
import { CLUSTER_LABEL } from "@/lib/chain/env";

/** One line under the header saying what this page is connected to (mock data, or which cluster and deployment). */
export function PreviewBanner() {
  const { kind, env } = useData();
  const { status, hub } = useLive();
  let text: string;
  if (kind === "mock") {
    text = "Pre-launch preview. Mock data, no transactions. Programs are not deployed and nothing here is a live market.";
  } else {
    const cluster = CLUSTER_LABEL[env.cluster];
    const ids = hub?.manifest?.status === "placeholder-ids" ? " at the repository’s placeholder program ids" : "";
    text =
      status.phase === "loading"
        ? `${cluster}: connecting to ${env.rpcUrl}…`
        : status.phase === "not-deployed"
          ? `${cluster}: ${status.message} Prices and Phoenix reads are live; nothing can be bought here.`
          : status.phase === "error"
            ? `${cluster}: could not load the deployment (${status.message}).`
            : `Live on ${cluster}${ids}. Transactions are real on this cluster; your wallet asks before anything is signed.`;
  }
  return (
    <div className={`border-b ${kind === "mock" || status.phase !== "ready" ? "border-accent/40 bg-accent-soft" : "border-line bg-surface-2"}`}>
      <p className="mx-auto max-w-6xl px-4 py-1.5 text-center text-xs font-medium text-ink">{text}</p>
    </div>
  );
}
