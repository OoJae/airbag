"use client";

import type { ReactNode } from "react";
import { Badge, Card, ProvenanceBadge } from "@/components/ui";
import type { DashboardMetrics, Provenance } from "@/lib/data";
import { usd } from "@/lib/format";
import { CoverageMeter, ForestPlot, Histogram, Reliability, SplitBar, TableToggle, Waterfall } from "./Charts";

function Panel({
  title,
  provenance,
  children,
  note,
  className,
}: {
  title: string;
  provenance: Provenance;
  children: ReactNode;
  note?: ReactNode;
  className?: string;
}) {
  return (
    <Card className={`p-4 sm:p-5 ${className ?? ""}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        <ProvenanceBadge p={provenance} />
      </div>
      {children}
      {note ? <p className="mt-3 text-xs leading-relaxed text-muted">{note}</p> : null}
    </Card>
  );
}

function Tile({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className="num mt-1 text-2xl font-semibold text-ink">{value}</div>
      {sub ? <div className="mt-1 text-xs text-muted">{sub}</div> : null}
    </div>
  );
}

export function Dashboard({ m }: { m: DashboardMetrics }) {
  const coverage = m.reserve.openCoverUsd > 0 ? m.reserve.reserveUsd / m.reserve.openCoverUsd : Infinity;
  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-accent/40 bg-accent-soft px-4 py-3 text-sm text-ink">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <ProvenanceBadge p={m.provenance} />
          <span className="font-semibold">{m.periodLabel}</span>
        </div>
        {m.provenanceNote}
        {m.tables ? (
          <div className="mt-1 text-xs text-ink-2">
            Pricing tables: <span className="num font-semibold">v{m.tables.activeVersion}</span> active
            {m.tables.pendingVersion !== null
              ? ` · v${m.tables.pendingVersion} staged${m.tables.pendingActivatesAt ? `, can be activated from ${new Date(m.tables.pendingActivatesAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC (timelock)` : ""}`
              : ""}
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Outside wallets" value={m.wallets.outside} sub={`team ${m.wallets.team} · promo-funded ${m.wallets.promo}, reported apart`} />
        <Tile label="Claims sold" value={m.claims.total} sub={`average cover ${usd(m.claims.avgCoverUsd, { decimals: 0 })}`} />
        <Tile label="Payouts" value={m.payouts.count} sub={`${usd(m.payouts.totalUsd, { decimals: 0 })} paid · median ${m.payouts.medianSeconds} s`} />
        <Tile
          label="Reserve coverage"
          value={Number.isFinite(coverage) ? `${Math.round(coverage * 100)}%` : "∞"}
          sub="reserve ÷ open cover, must stay ≥ 100%"
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel
          title="Who is using it"
          provenance={m.provenance}
          note="Team wallets (re-anchoring keeper, rung factory, canary) and promo-funded wallets are never blended into outside traction."
        >
          <SplitBar
            format={(v) => String(v)}
            parts={[
              { label: "Outside wallets", value: m.wallets.outside, color: "var(--series-1)" },
              { label: "Team wallets", value: m.wallets.team, color: "var(--series-2)" },
              { label: "Promo-funded wallets", value: m.wallets.promo, color: "var(--series-3)" },
            ]}
          />
          <div className="mt-5">
            <div className="mb-2 text-sm font-semibold">Claim outcomes</div>
            <SplitBar
              format={(v) => String(v)}
              parts={[
                { label: "Paid", value: m.claims.paid, color: "var(--series-1)" },
                { label: "Expired", value: m.claims.expired, color: "var(--series-2)" },
                { label: "Sold back", value: m.claims.sold, color: "var(--series-3)" },
                { label: "Open", value: m.claims.open, color: "var(--line-strong)" },
              ]}
            />
          </div>
        </Panel>

        <Panel
          title="Payout latency"
          provenance={m.provenance}
          note={
            <>
              Seconds from the print’s publish time to the payout’s block time. Pyth prints reach Solana 2–4 s after publish
              today, then a prover submits. Median <span className="num">{m.payouts.medianSeconds} s</span>, {m.payouts.tailLabel ?? "p95"}{" "}
              <span className="num">{m.payouts.p95Seconds} s</span>.
            </>
          }
        >
          <Histogram bins={m.payouts.latency} />
        </Panel>

        <Panel
          title="Reserve coverage"
          provenance={m.provenance}
          note="Every open claim is backed by the reserve in full; the vault does not hedge. Payouts and expiries never call the pm-AMM."
        >
          <CoverageMeter reserve={m.reserve.reserveUsd} open={m.reserve.openCoverUsd} />
          <div className="mt-5 space-y-3">
            {m.reserve.byBucket.map((b) => (
              <div key={b.label}>
                <div className="flex justify-between text-sm">
                  <span className="text-ink-2">{b.label}</span>
                  <span className="num">
                    {usd(b.openCoverUsd, { decimals: 0 })} <span className="text-muted">of {usd(b.capUsd, { decimals: 0 })} cap</span>
                  </span>
                </div>
                <div className="mt-1 h-2 rounded-full bg-surface-3" aria-hidden>
                  <div className="h-2 rounded-full bg-[var(--series-1)]" style={{ width: `${Math.min(100, (b.openCoverUsd / b.capUsd) * 100)}%` }} />
                </div>
              </div>
            ))}
          </div>
          <TableToggle
            head={["Bucket", "Open cover", "Cap"]}
            rows={m.reserve.byBucket.map((b) => [b.label, usd(b.openCoverUsd, { decimals: 0 }), usd(b.capUsd, { decimals: 0 })])}
          />
        </Panel>

        <Panel
          title="pm-AMM volume and fees"
          provenance={m.provenance}
          note="Fee-free volume is our keeper re-anchoring pools (YES↔NO swaps). It earns no fees and is reported apart from fee-paying user volume."
        >
          <SplitBar
            parts={[
              { label: "Fee-paying (user buys and sell-backs)", value: m.volume.feePayingUsd, color: "var(--series-1)" },
              { label: "Fee-free (keeper re-anchoring)", value: m.volume.feeFreeUsd, color: "var(--series-2)" },
            ]}
          />
          <div className="mt-5 grid grid-cols-2 gap-3">
            <Tile label="PREDICT DAO fees (1%)" value={usd(m.fees.daoUsd, { decimals: m.fees.daoUsd < 100 ? 2 : 0 })} />
            <Tile label="Creator fees to Airbag (1%)" value={usd(m.fees.creatorUsd, { decimals: m.fees.creatorUsd < 100 ? 2 : 0 })} />
          </div>
        </Panel>

        <Panel
          title="Calibration: predicted vs realised"
          provenance={m.provenance}
          note="Live buckets fill in as claims settle. Illustrative until launch."
        >
          <Reliability buckets={m.reliability} />
        </Panel>

        <Panel title="Calibration backtest: payout ÷ premium" provenance="backtest" note={m.backtestNote}>
          <p className="mb-2 text-sm text-ink-2">
            Out of sample, at λ = 0. Left of 1.00, premiums exceeded payouts; right of it, payouts exceeded premiums.
          </p>
          <ForestPlot points={m.backtest} />
        </Panel>

        <Panel
          title="Vault P&L attribution"
          provenance={m.provenance}
          className="lg:col-span-2"
          note={
            <>
              Line items are illustrative and sum to the model’s expected vault result. Pool seeds (peak{" "}
              {usd(m.seedsRecoverableUsd, { decimals: 0 })}) are recoverable at each final lock, less leakage; they sit in the
              unaudited, single-key pm-AMM meanwhile.
            </>
          }
        >
          <div className="grid gap-6 lg:grid-cols-2">
            <div>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                Vault <Badge>expected</Badge>
              </div>
              <Waterfall items={m.pnl.items} total={m.pnl.vaultUsd} totalLabel="Vault result" />
            </div>
            <div>
              <div className="mb-2 text-sm font-semibold">After sunk costs</div>
              <Waterfall
                items={[{ label: "Vault result", usd: m.pnl.vaultUsd }, ...m.pnl.sunk]}
                total={m.pnl.allInUsd}
                totalLabel="All-in result"
              />
            </div>
          </div>
          <TableToggle
            head={["Line", "USD"]}
            rows={[...m.pnl.items, { label: "Vault result", usd: m.pnl.vaultUsd }, ...m.pnl.sunk, { label: "All-in", usd: m.pnl.allInUsd }].map((r) => [
              r.label,
              usd(r.usd, { decimals: 0, sign: true }),
            ])}
          />
        </Panel>
      </div>
    </div>
  );
}
