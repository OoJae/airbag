"use client";

import { forwardRef } from "react";
import { latencyText, type SavedRow, type SavedTotals } from "@/lib/payouts";
import { isoSeconds, level, price as fmtPrice, shortAddr, usd, utc } from "@/lib/format";

/** "13:14:23 UTC" and "Mon 7 Dec" (seconds matter: the card is about the gap between two times). */
const clockOf = (t: number) => `${isoSeconds(t).slice(11, 19)} UTC`;
const dayOf = (t: number) => utc(t).split(",")[0];

/**
 * 1200×630 share card for one payout on the Saved wall, drawn as SVG with literal colours (it is
 * exported to PNG, so it must not depend on page CSS variables). Same frame as the Radar card.
 */
export const SavedCard = forwardRef<SVGSVGElement, { row: SavedRow; totals: SavedTotals; cluster: string; verifyUrl: string }>(
  function SavedCard({ row, totals, cluster, verifyUrl }, ref) {
    const asset = row.asset ?? "BTC";
    const up = row.direction === "up";
    const testMoney = cluster !== "mainnet";
    const levelText = row.level !== null ? level(asset, row.level) : "its level";
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 1200 630"
        width="1200"
        height="630"
        role="img"
        aria-label={`Share card: ${usd(row.coverUsd)} paid ${latencyText(row.latencySeconds)} after a print touched ${row.asset ?? ""} ${levelText}`}
        className="h-auto w-full rounded-2xl"
        style={{ fontFamily: "'Schibsted Grotesk Variable', system-ui, sans-serif" }}
      >
        <rect width="1200" height="630" fill="#0d0f13" />
        <g opacity="0.5">
          {Array.from({ length: 22 }, (_, i) => (
            <line key={i} x1={i * 56} y1="0" x2={i * 56} y2="630" stroke="#1a1e25" />
          ))}
        </g>
        <g transform="translate(64 64)">
          <rect width="48" height="48" rx="12" fill="#15171b" stroke="#2a2f38" />
          <path d="M6 32H42" stroke="#f2a900" strokeWidth="3" strokeDasharray="5 3" />
          <path d="M7 13 L14 17.5 L19 14.5 L25 22.5 L29 20 L33 32" fill="none" stroke="#fbfaf6" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="33" cy="32" r="4" fill="#f2a900" />
          <text x="66" y="34" fontSize="30" fontWeight="700" fill="#edebe5">Saved by Airbag</text>
        </g>
        <g transform="translate(1136 72)">
          <rect x="-250" width="250" height="40" rx="20" fill={testMoney ? "#2b2310" : "#12261a"} />
          <text x="-125" y="27" fontSize="18" fontWeight="700" fill={testMoney ? "#ffbe2e" : "#7ee2a8"} textAnchor="middle" letterSpacing="1.5">
            {testMoney ? `${cluster.toUpperCase()} · TEST dUSDC` : cluster.toUpperCase()}
          </text>
        </g>

        <text x="64" y="212" fontSize="52" fontWeight="700" fill="#edebe5">
          {usd(row.coverUsd)} paid {latencyText(row.latencySeconds)} after the print
        </text>
        <text x="64" y="268" fontSize="28" fill="#c1c3c8">
          <tspan fill={up ? "#7ee2a8" : "#ff8095"} fontWeight="700">
            {up ? "▲" : "▼"} {row.asset ?? "?"} {levelText}
          </tspan>
          <tspan> {row.product === "ladder" ? "ladder claim" : "touch claim"}, paid to its owner {row.owner ? shortAddr(row.owner, 4) : ""}</tspan>
        </text>

        <g transform="translate(64 318)">
          <rect width="1072" height="150" rx="18" fill="#151920" stroke="#262b33" />
          <text x="32" y="48" fontSize="20" fill="#8f949d">Touching Pyth print</text>
          <text x="32" y="100" fontSize="40" fontWeight="700" fill="#edebe5" fontFamily="'JetBrains Mono Variable', monospace">
            {row.printPrice !== null ? fmtPrice(asset, row.printPrice) : "—"}
          </text>
          <text x="32" y="132" fontSize="18" fill="#8f949d" fontFamily="'JetBrains Mono Variable', monospace">
            {row.publishTime !== null ? `published ${dayOf(row.publishTime)} ${clockOf(row.publishTime)}` : ""}
          </text>
          <text x="560" y="48" fontSize="20" fill="#8f949d">Payout</text>
          <text x="560" y="100" fontSize="40" fontWeight="700" fill="#ffbe2e" fontFamily="'JetBrains Mono Variable', monospace">
            +{latencyText(row.latencySeconds)}
          </text>
          <text x="560" y="132" fontSize="18" fill="#8f949d" fontFamily="'JetBrains Mono Variable', monospace">
            {row.paidAt !== null ? `landed ${clockOf(row.paidAt)}` : ""}
            {row.prover ? ` · proof by ${shortAddr(row.prover, 4)}` : ""}
          </text>
        </g>

        <text x="64" y="522" fontSize="22" fill="#c1c3c8">
          {totals.count} {totals.count === 1 ? "payout" : "payouts"} so far · {usd(totals.paidUsd)} paid · median {latencyText(totals.medianLatency)} from
          print to payout
        </text>
        <path d="M64 552H1136" stroke="#f2a900" strokeWidth="3" strokeDasharray="14 8" />
        <text x="64" y="582" fontSize="16" fill="#c1c3c8" fontFamily="'JetBrains Mono Variable', monospace">
          Re-check it: {verifyUrl}
        </text>
        <text x="64" y="610" fontSize="16" fill="#8f949d">
          {testMoney ? "Devnet test deployment: test dUSDC, no real money. " : ""}Past payouts say nothing about future ones. Not advice.
        </text>
      </svg>
    );
  },
);
