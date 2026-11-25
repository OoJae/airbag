"use client";

import { Fragment } from "react";
import { hexEncode } from "@/lib/base58";
import type { PriceUpdateV2 } from "@/lib/pyth";

interface Field {
  name: string;
  from: number;
  to: number;
  color: string;
}

/** Field map of a PriceUpdateV2 account (spikes/oracles/NOTES.md §1.2). Offsets shift by one for Partial. */
function fieldsFor(p: PriceUpdateV2 | null, len: number): Field[] {
  const off = p?.messageOffset ?? 41;
  const f: Field[] = [
    { name: "discriminator", from: 0, to: 8, color: "var(--series-1)" },
    { name: "write_authority", from: 8, to: 40, color: "var(--line-strong)" },
    { name: "verification_level", from: 40, to: off === 42 ? 42 : 41, color: "var(--accent)" },
    { name: "feed_id", from: off, to: off + 32, color: "var(--series-3)" },
    { name: "price", from: off + 32, to: off + 40, color: "var(--series-2)" },
    { name: "conf", from: off + 40, to: off + 48, color: "var(--down-fill)" },
    { name: "exponent", from: off + 48, to: off + 52, color: "var(--muted)" },
    { name: "publish_time", from: off + 52, to: off + 60, color: "var(--info)" },
    { name: "prev_publish_time", from: off + 60, to: off + 68, color: "var(--line-strong)" },
    { name: "ema_price / ema_conf", from: off + 68, to: off + 84, color: "var(--surface-3)" },
    { name: "posted_slot", from: off + 84, to: off + 92, color: "var(--line-strong)" },
  ];
  if (len > off + 92) f.push({ name: "unused", from: off + 92, to: len, color: "transparent" });
  return f;
}

export function BytesView({ bytes, parsed }: { bytes: Uint8Array; parsed: PriceUpdateV2 | null }) {
  const fields = fieldsFor(parsed, bytes.length);
  return (
    <div>
      <div className="num grid grid-cols-8 gap-x-1.5 gap-y-1 text-[11px] sm:grid-cols-16" aria-label="Account bytes (hex)">
        {Array.from(bytes).map((b, i) => {
          const f = fields.find((x) => i >= x.from && i < x.to);
          return (
            <span
              key={i}
              title={`${i}: ${f?.name ?? "?"}`}
              className="rounded px-0.5 text-center text-ink-2"
              style={{ boxShadow: f && f.color !== "transparent" ? `inset 0 -2px 0 ${f.color}` : undefined }}
            >
              {b.toString(16).padStart(2, "0")}
            </span>
          );
        })}
      </div>
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
        {fields
          .filter((f) => f.color !== "transparent")
          .map((f) => (
            <li key={f.name} className="flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-sm" style={{ background: f.color }} aria-hidden />
              {f.name} <span className="num">[{f.from}–{f.to - 1}]</span>
            </li>
          ))}
      </ul>
    </div>
  );
}

export function DecodedFields({ p }: { p: PriceUpdateV2 }) {
  const scale = (v: bigint) => (Number(v) * Math.pow(10, p.exponent)).toLocaleString("en-US", { maximumFractionDigits: 8 });
  const rows: [string, string][] = [
    ["verification_level", p.verification.kind === "Full" ? "Full" : `Partial{${p.verification.numSignatures}}`],
    ["feed_id", p.feedIdHex],
    ["price", `${p.price} → ${scale(p.price)}`],
    ["conf", `${p.conf} → ${scale(p.conf)}`],
    ["exponent", String(p.exponent)],
    ["publish_time", `${p.publishTime} → ${new Date(Number(p.publishTime) * 1000).toISOString()}`],
    ["prev_publish_time", String(p.prevPublishTime)],
    ["posted_slot", String(p.postedSlot)],
    ["write_authority", p.writeAuthority],
  ];
  return (
    <dl className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[9rem_1fr]">
      {rows.map(([k, v]) => (
        <Fragment key={k}>
          <dt className="num text-muted">{k}</dt>
          <dd className="num break-all text-ink">{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function hexDump(bytes: Uint8Array): string {
  return hexEncode(bytes);
}
