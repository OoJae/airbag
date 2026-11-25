"use client";

import { useState, type ReactNode } from "react";
import type { CalibrationPoint, HistogramBin, PnlItem, ReliabilityBucket } from "@/lib/data";
import { usd } from "@/lib/format";
import { cx } from "@/components/ui";

/* Shared chart chrome: hairline grid, muted axis text, text never wears the series colour. */
const AXIS = "var(--axis)";
const GRID = "var(--grid)";
const MUTED = "var(--muted)";

function Tooltip({ left, top, children }: { left: string; top: number; children: ReactNode }) {
  return (
    <div
      role="status"
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs shadow-card"
      style={{ left, top: top - 8 }}
    >
      {children}
    </div>
  );
}

export function TableToggle({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-xs font-semibold text-muted">Show as table</summary>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h} className="border-b border-line py-1.5 pr-3 font-semibold text-ink">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j} className="num border-b border-line py-1.5 pr-3 text-ink-2">
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Column histogram: payout latency (print publish time → payout block time). */
export function Histogram({ bins }: { bins: HistogramBin[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 560;
  const H = 200;
  const pad = { l: 34, r: 8, t: 12, b: 28 };
  const max = Math.max(1, ...bins.map((b) => b.count));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] ?? max;
  const bw = (W - pad.l - pad.r) / bins.length;
  const barW = Math.min(24, bw * 0.6);
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const total = bins.reduce((s, b) => s + b.count, 0);
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Payout latency histogram">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke={GRID} strokeWidth="1" />
            <text x={pad.l - 6} y={y(t) + 4} fontSize="10.5" fill={MUTED} textAnchor="end" className="num">
              {t}
            </text>
          </g>
        ))}
        <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke={AXIS} strokeWidth="1" />
        {bins.map((b, i) => {
          const cx0 = pad.l + bw * i + bw / 2;
          const h = y(0) - y(b.count);
          return (
            <g key={b.label} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={pad.l + bw * i} y={pad.t} width={bw} height={H - pad.t - pad.b} fill="transparent" />
              {b.count > 0 ? (
                <path
                  d={roundedTop(cx0 - barW / 2, y(b.count), barW, h, 4)}
                  fill="var(--series-1)"
                  opacity={hover === null || hover === i ? 1 : 0.45}
                />
              ) : null}
              <text x={cx0} y={H - 10} fontSize="10.5" fill={MUTED} textAnchor="middle">
                {b.label}
              </text>
            </g>
          );
        })}
      </svg>
      {hover !== null && bins[hover] ? (
        <Tooltip left={`${((pad.l + bw * (hover + 0.5)) / W) * 100}%`} top={20}>
          <span className="font-semibold text-ink">{bins[hover].label}</span>{" "}
          <span className="num text-ink-2">
            {bins[hover].count} payouts ({total ? Math.round((bins[hover].count / total) * 100) : 0}%)
          </span>
        </Tooltip>
      ) : null}
      <TableToggle head={["Latency", "Payouts"]} rows={bins.map((b) => [b.label, b.count])} />
    </div>
  );
}

function roundedTop(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

function niceTicks(max: number): number[] {
  const step = max <= 5 ? 1 : max <= 10 ? 2 : max <= 25 ? 5 : max <= 50 ? 10 : Math.pow(10, Math.floor(Math.log10(max)));
  const out: number[] = [];
  for (let v = 0; v <= max + step - 1e-9; v += step) out.push(v);
  return out;
}

/** Coverage meter: reserve ÷ open cover, with the ≥ 100 % invariant marked. */
export function CoverageMeter({ reserve, open }: { reserve: number; open: number }) {
  const ratio = open > 0 ? reserve / open : Infinity;
  const scaleMax = Math.max(4, Math.ceil(Number.isFinite(ratio) ? ratio : 4));
  const fill = Math.min(1, (Number.isFinite(ratio) ? ratio : scaleMax) / scaleMax);
  const ok = ratio >= 1;
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="num text-3xl font-semibold">{Number.isFinite(ratio) ? `${Math.round(ratio * 100)}%` : "∞"}</span>
        <span className={cx("flex items-center gap-1.5 text-sm font-semibold", ok ? "text-good" : "text-bad")}>
          <span aria-hidden>{ok ? "●" : "▲"}</span>
          {ok ? "Invariant holds (≥ 100%)" : "Below 100%: sales halt"}
        </span>
      </div>
      <div className="relative mt-3 h-3 rounded-full bg-surface-3" aria-hidden>
        <div className="h-3 rounded-full" style={{ width: `${fill * 100}%`, background: ok ? "var(--good)" : "var(--bad)" }} />
        <div className="absolute -top-1 h-5 w-0.5 bg-ink" style={{ left: `${(1 / scaleMax) * 100}%` }} />
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-muted">
        <span>0%</span>
        <span style={{ marginLeft: `${(1 / scaleMax) * 100 - 8}%` }}>100% line</span>
        <span>{scaleMax * 100}%</span>
      </div>
      <p className="mt-2 text-sm text-ink-2">
        Reserve <span className="num">{usd(reserve, { decimals: 0 })}</span> against{" "}
        <span className="num">{usd(open, { decimals: 0 })}</span> of open cover.
      </p>
    </div>
  );
}

/** Two-part horizontal split with a legend and direct labels. */
export function SplitBar({
  parts,
  format = (v) => usd(v, { decimals: 0 }),
}: {
  parts: { label: string; value: number; color: string; note?: string }[];
  format?: (v: number) => string;
}) {
  const total = parts.reduce((s, p) => s + p.value, 0) || 1;
  return (
    <div>
      <div className="flex h-4 w-full gap-[2px] overflow-hidden rounded-[4px]" role="img" aria-label={parts.map((p) => `${p.label} ${format(p.value)}`).join(", ")}>
        {parts.map((p) => (
          <div key={p.label} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} title={`${p.label}: ${format(p.value)}`} />
        ))}
      </div>
      <ul className="mt-3 space-y-1.5 text-sm">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: p.color }} aria-hidden />
            <span className="text-ink-2">{p.label}</span>
            <span className="num ml-auto font-semibold text-ink">{format(p.value)}</span>
            <span className="num w-12 text-right text-xs text-muted">{Math.round((p.value / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Reliability diagram: predicted vs realised touch rate per bucket, with the diagonal. */
export function Reliability({ buckets }: { buckets: ReliabilityBucket[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const S = 240;
  const p = 30;
  const max = 0.7;
  const sx = (v: number) => p + (S - p - 10) * (v / max);
  const sy = (v: number) => S - p - (S - p - 10) * (v / max);
  const ticks = [0, 0.2, 0.4, 0.6];
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${S} ${S}`} className="mx-auto h-auto w-full max-w-[320px]" role="img" aria-label="Predicted versus realised touch rate">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={sx(0)} x2={sx(max)} y1={sy(t)} y2={sy(t)} stroke={GRID} />
            <line x1={sx(t)} x2={sx(t)} y1={sy(0)} y2={sy(max)} stroke={GRID} />
            <text x={sx(0) - 5} y={sy(t) + 3.5} fontSize="9.5" fill={MUTED} textAnchor="end" className="num">
              {t * 100}%
            </text>
            <text x={sx(t)} y={S - p + 13} fontSize="9.5" fill={MUTED} textAnchor="middle" className="num">
              {t * 100}%
            </text>
          </g>
        ))}
        <line x1={sx(0)} y1={sy(0)} x2={sx(max)} y2={sy(max)} stroke={AXIS} strokeDasharray="4 4" />
        {buckets.map((b, i) => (
          <circle
            key={i}
            cx={sx(b.predicted)}
            cy={sy(b.realized)}
            r={Math.max(4, Math.sqrt(b.n) * 0.9)}
            fill="var(--series-1)"
            stroke="var(--surface)"
            strokeWidth="2"
            opacity={hover === null || hover === i ? 0.95 : 0.4}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
        <text x={S / 2} y={S - 2} fontSize="10" fill={MUTED} textAnchor="middle">
          predicted touch rate
        </text>
        <text x={9} y={S / 2} fontSize="10" fill={MUTED} textAnchor="middle" transform={`rotate(-90 9 ${S / 2})`}>
          realised
        </text>
      </svg>
      {hover !== null && buckets[hover] ? (
        <p className="text-center text-xs text-ink-2" role="status">
          Predicted <span className="num">{Math.round(buckets[hover].predicted * 100)}%</span>, realised{" "}
          <span className="num">{Math.round(buckets[hover].realized * 100)}%</span>, n ={" "}
          <span className="num">{buckets[hover].n}</span>
        </p>
      ) : (
        <p className="text-center text-xs text-muted">On the dashed line = calibrated. Dot size = number of claims.</p>
      )}
      <TableToggle
        head={["Predicted", "Realised", "Claims"]}
        rows={buckets.map((b) => [`${Math.round(b.predicted * 100)}%`, `${Math.round(b.realized * 100)}%`, b.n])}
      />
    </div>
  );
}

/** Forest plot of out-of-sample payout ÷ premium with 90 % CIs; 1.00 = calibrated. */
export function ForestPlot({ points }: { points: CalibrationPoint[] }) {
  const groups = Array.from(new Set(points.map((p) => p.label)));
  const lo = 0.8;
  const hi = 1.15;
  const W = 560;
  const rowH = 26;
  const pad = { l: 120, r: 16, t: 10, b: 26 };
  const H = pad.t + pad.b + groups.length * rowH;
  const x = (v: number) => pad.l + ((W - pad.l - pad.r) * (Math.min(hi, Math.max(lo, v)) - lo)) / (hi - lo);
  const [hover, setHover] = useState<string | null>(null);
  const ticks = [0.8, 0.9, 1.0, 1.1];
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Backtest calibration by window and horizon">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={pad.t} y2={H - pad.b} stroke={t === 1 ? AXIS : GRID} strokeWidth={t === 1 ? 1.5 : 1} />
            <text x={x(t)} y={H - 8} fontSize="10.5" fill={MUTED} textAnchor="middle" className="num">
              {t.toFixed(2)}
            </text>
          </g>
        ))}
        {groups.map((g, i) => {
          const yy = pad.t + rowH * i + rowH / 2;
          const rows = points.filter((p) => p.label === g);
          return (
            <g key={g}>
              <text x={pad.l - 10} y={yy + 4} fontSize="11" fill="var(--ink-2)" textAnchor="end">
                {g}
              </text>
              {rows.map((r) => {
                const dy = r.fold === "A->B" ? -4 : 4;
                const color = r.fold === "A->B" ? "var(--series-1)" : "var(--series-2)";
                const key = `${g}-${r.fold}`;
                return (
                  <g key={key} onMouseEnter={() => setHover(key)} onMouseLeave={() => setHover(null)} opacity={hover === null || hover === key ? 1 : 0.4}>
                    <line x1={x(r.lo)} x2={x(r.hi)} y1={yy + dy} y2={yy + dy} stroke={color} strokeWidth="2" strokeLinecap="round" />
                    <circle cx={x(r.ratio)} cy={yy + dy} r="4" fill={color} stroke="var(--surface)" strokeWidth="2" />
                    <title>{`${g}, fold ${r.fold}: ${r.ratio.toFixed(3)} (90% CI ${r.lo.toFixed(3)}–${r.hi.toFixed(3)}), n = ${r.nSold.toLocaleString("en-US")}`}</title>
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex flex-wrap gap-4 text-xs text-ink-2">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--series-1)" }} aria-hidden /> Fit on first half, tested on second
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--series-2)" }} aria-hidden /> Fit on second half, tested on first
        </span>
      </div>
      <TableToggle
        head={["Window", "Fold", "Payout ÷ premium", "90% CI", "Claims sold"]}
        rows={points.map((p) => [p.label, p.fold, p.ratio.toFixed(3), `${p.lo.toFixed(3)}–${p.hi.toFixed(3)}`, p.nSold.toLocaleString("en-US")])}
      />
    </div>
  );
}

/** Horizontal waterfall: each line moves the running total; ends at the vault result. */
export function Waterfall({ items, total, totalLabel }: { items: PnlItem[]; total: number; totalLabel: string }) {
  const steps = items.reduce<Array<PnlItem & { start: number; end: number }>>((acc, it) => {
    const start = acc.length ? acc[acc.length - 1]!.end : 0;
    return [...acc, { ...it, start, end: start + it.usd }];
  }, []);
  const values = steps.flatMap((s) => [s.start, s.end]).concat([0, total]);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pos = (v: number) => ((v - min) / span) * 100;
  return (
    <div>
      <ul className="space-y-2">
        {steps.map((s) => {
          const left = pos(Math.min(s.start, s.end));
          const width = Math.max(0.6, Math.abs(pos(s.end) - pos(s.start)));
          const gain = s.usd >= 0;
          return (
            <li key={s.label} className="grid grid-cols-[minmax(8rem,11rem)_1fr_5.5rem] items-center gap-3 text-sm">
              <span className="truncate text-ink-2" title={s.note ?? s.label}>
                {s.label}
              </span>
              <span className="relative h-3.5" aria-hidden>
                <span className="absolute inset-y-0 w-px bg-axis" style={{ left: `${pos(0)}%`, background: "var(--axis)" }} />
                <span
                  className="absolute inset-y-0 rounded-[4px]"
                  style={{ left: `${left}%`, width: `${width}%`, background: gain ? "var(--up-fill)" : "var(--down-fill)" }}
                />
              </span>
              <span className={cx("num text-right font-semibold", gain ? "text-up" : "text-down")}>
                {usd(s.usd, { decimals: 0, sign: true })}
              </span>
            </li>
          );
        })}
        <li className="grid grid-cols-[minmax(8rem,11rem)_1fr_5.5rem] items-center gap-3 border-t border-line pt-2 text-sm">
          <span className="font-semibold text-ink">{totalLabel}</span>
          <span className="relative h-3.5" aria-hidden>
            <span
              className="absolute inset-y-0 rounded-[4px]"
              style={{
                left: `${pos(Math.min(0, total))}%`,
                width: `${Math.abs(pos(total) - pos(0))}%`,
                background: "var(--ink)",
              }}
            />
          </span>
          <span className="num text-right font-bold text-ink">{usd(total, { decimals: 0, sign: true })}</span>
        </li>
      </ul>
    </div>
  );
}
