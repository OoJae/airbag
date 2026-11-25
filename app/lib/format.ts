import type { Asset } from "./data/types";

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const usdCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
});

export function usd(n: number, opts: { decimals?: 0 | 2; compact?: boolean; sign?: boolean } = {}): string {
  if (!Number.isFinite(n)) return "—";
  const f = opts.compact ? usdCompact : opts.decimals === 0 ? usd0 : usd2;
  const s = f.format(Math.abs(n));
  if (n < 0) return `−${s}`;
  return opts.sign && n > 0 ? `+${s}` : s;
}

/** Asset price with venue-appropriate precision. */
export function price(asset: Asset, n: number): string {
  if (!Number.isFinite(n)) return "—";
  const digits = asset === "BTC" ? 0 : asset === "ETH" ? 1 : 2;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Barrier levels: no trailing zeros for round numbers. */
export function level(asset: Asset, n: number): string {
  const digits = asset === "BTC" ? 0 : Number.isInteger(n) ? 0 : 2;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Probability as a percentage. Small values keep a significant digit. */
export function pct(p: number, digits?: number): string {
  if (!Number.isFinite(p)) return "—";
  const v = p * 100;
  if (v > 0 && v < 0.1) return "<0.1%";
  if (v > 99.9 && v < 100) return ">99.9%";
  const d = digits ?? (v < 10 ? 1 : 0);
  return `${v.toFixed(d)}%`;
}

export function signedPct(p: number, digits = 1): string {
  if (!Number.isFinite(p)) return "—";
  const v = p * 100;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}%`;
}

export function num(n: number, digits = 0): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function shortAddr(a: string, n = 4): string {
  return a.length <= n * 2 + 1 ? a : `${a.slice(0, n)}…${a.slice(-n)}`;
}

/** "2d 4h", "3h 12m", "45s". */
export function duration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/** UTC timestamp, e.g. "Mon 23 Nov, 00:00 UTC". */
export function utc(unixSeconds: number, withYear = false): string {
  const d = new Date(unixSeconds * 1000);
  const wd = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  const day = d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    ...(withYear ? { year: "numeric" } : {}),
  });
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC", hour12: false });
  return `${wd} ${day}, ${t} UTC`;
}

export function isoSeconds(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace(".000Z", "Z");
}
