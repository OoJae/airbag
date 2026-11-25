/** JSON helpers: bigint-safe output and lossless parsing of RPC responses. */

/** Converts decoded values (bigint, byte arrays, nested objects) into plain JSON values. */
export function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (Array.isArray(v)) {
    // fixed-size byte arrays decode as number[] in some codecs: keep them as arrays
    return v.map(plain);
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = plain(x);
    return out;
  }
  return v;
}

export function stringify(v: unknown, space?: number): string {
  return JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x), space);
}

/**
 * JSON.parse that keeps integers beyond 2^53 exact (as decimal strings). Uses the
 * reviver's `context.source` (ES2025 JSON.parse source text access, Node ≥ 21).
 */
export function parseLossless(text: string): unknown {
  return JSON.parse(text, function (this: unknown, _k: string, v: unknown, ctx?: { source?: string }) {
    if (typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source)) return ctx.source;
    return v;
  } as (this: unknown, k: string, v: unknown) => unknown);
}

/** bigint | number | string → number (amounts in USDC base units fit 2^53 by many orders of magnitude). */
export function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v !== '') return Number(v);
  return 0;
}

/** bigint | number | string → decimal string (i128 values, fixed-point bits). */
export function dec(v: unknown): string {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Math.trunc(v).toString();
  return String(v ?? '0');
}
