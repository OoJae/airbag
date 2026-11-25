"use client";

import { forwardRef } from "react";
import type { PositionView } from "@/components/cover/positionMath";
import { pct, price as fmtPrice, shortAddr } from "@/lib/format";

/**
 * 1200×630 share card drawn as SVG with literal colours (it is exported to PNG, so it must not
 * depend on page CSS variables).
 * Wording follows docs/compliance: "Pyth-touch odds", never liquidation odds.
 */
export const ShareCard = forwardRef<SVGSVGElement, { wallet: string; views: PositionView[]; windowLabel: string; live?: boolean }>(
  function ShareCard({ wallet, views, windowLabel, live }, ref) {
    const top = views.slice(0, 3);
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 1200 630"
        width="1200"
        height="630"
        role="img"
        aria-label={`Liquidation Radar card for wallet ${shortAddr(wallet)}`}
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
          <text x="66" y="34" fontSize="30" fontWeight="700" fill="#edebe5">Airbag Radar</text>
        </g>
        <text x="1136" y="98" fontSize="22" fill="#8f949d" textAnchor="end" fontFamily="'JetBrains Mono Variable', monospace">
          {shortAddr(wallet, 6)}
        </text>
        <text x="64" y="190" fontSize="44" fontWeight="700" fill="#edebe5">
          How close is the line?
        </text>
        <text x="64" y="232" fontSize="24" fill="#8f949d">
          Pyth-touch odds to each liquidation line, {windowLabel}
        </text>
        {top.map((v, i) => {
          const y = 290 + i * 92;
          const long = v.p.side === "long";
          return (
            <g key={v.p.id} transform={`translate(64 ${y})`}>
              <rect width="1072" height="76" rx="16" fill="#151920" stroke="#262b33" />
              <text x="28" y="47" fontSize="28" fontWeight="700" fill="#edebe5">
                {v.p.market} {long ? "long" : "short"}
              </text>
              <text x="250" y="47" fontSize="24" fill="#c1c3c8" fontFamily="'JetBrains Mono Variable', monospace">
                liq {fmtPrice(v.p.market, v.p.liquidationPrice)} ({(v.liqDistance * 100).toFixed(1)}%)
              </text>
              <text x="1044" y="49" fontSize="34" fontWeight="700" fill={v.touchOdds > 0.2 ? "#ff8095" : "#ffbe2e"} textAnchor="end" fontFamily="'JetBrains Mono Variable', monospace">
                {pct(v.touchOdds)}
              </text>
            </g>
          );
        })}
        <path d="M64 572H1136" stroke="#f2a900" strokeWidth="3" strokeDasharray="14 8" />
        <text x="64" y="608" fontSize="17" fill="#8f949d">
          Pyth-touch odds are not liquidation odds. {live ? "Phoenix positions read from perp-api." : "Mock preview data."} Not available in the US, CA,
          UK, EEA, AU, KR or sanctioned regions. 18+.
        </text>
      </svg>
    );
  },
);
