/**
 * `airbag mainnet sigma`: the current realised σ̂ for `init_vol`, with the calibration's
 * estimator (research/calibration/airbag_calib/vol.py `ewma_var_per_minute`, the one the
 * launch tables were fitted with): 5-minute log returns r, x = r² / 5 (variance per
 * minute), v₀ = mean of x over a 14-day warm-up, v ← (1 − a)·v + a·x with
 * a = 1 − 2^(−1 / (half-life × 12)), half-life 168 h (the table's `ewma_half_life_s`),
 * σ̂ = √(v × 525,600) (365-day year, as airbag_math).
 *
 * Candles: Binance spot BTCUSDT / SOLUSDT 5-minute closes from the public market-data
 * API, read-only HTTP: the same source the calibration was fitted on (the Pyth
 * Benchmarks TradingView history answered 404 on 2026-11-25). Never sends.
 */
/** Binance's public market-data mirror (the calibration's source: research/calibration/airbag_calib/binance.py). */
export const KLINES = 'https://data-api.binance.vision/api/v3/klines';
export const HALF_LIFE_H = 168;
export const WARMUP_DAYS = 14;
const MIN_PER_YEAR = 525_600;

/** σ̂ (annualised, as a fraction) after the last close; `closes` are 5-minute closes, oldest first. */
export function ewmaSigma(closes: number[], halfLifeH = HALF_LIFE_H, warmupBlocks = WARMUP_DAYS * 288): { sigma: number; blocks: number } {
  if (closes.length < warmupBlocks + 2) throw new Error(`need at least ${warmupBlocks + 2} five-minute closes, got ${closes.length}`);
  const x: number[] = [];
  for (let j = 1; j < closes.length; j++) {
    if (!(closes[j] > 0) || !(closes[j - 1] > 0)) throw new Error(`non-positive close at ${j}`);
    const r = Math.log(closes[j] / closes[j - 1]);
    x.push((r * r) / 5);
  }
  // the calibration's warm-up mean skips the first block (r5[0] is 0 there)
  const warm = x.slice(0, warmupBlocks - 1);
  let v = warm.reduce((a, b) => a + b, 0) / warm.length;
  const a = 1 - 2 ** (-1 / (halfLifeH * 12));
  for (const xi of x) v = (1 - a) * v + a * xi;
  return { sigma: Math.sqrt(v * MIN_PER_YEAR), blocks: x.length };
}

/** 5-minute closes from Binance's public market-data API, oldest first, de-duplicated by open time; gaps are kept (no fill). */
export async function fetchCloses(asset: 'BTC' | 'SOL', fromS: number, toS: number, f: typeof fetch = globalThis.fetch): Promise<{ t: number[]; c: number[] }> {
  const byT = new Map<number, number>();
  const symbol = `${asset}USDT`;
  for (let a = fromS; a < toS; ) {
    const url = `${KLINES}?symbol=${symbol}&interval=5m&startTime=${a * 1000}&endTime=${toS * 1000 - 1}&limit=1000`;
    const r = await f(url, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const rows = (await r.json()) as [number, string, string, string, string][];
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const k of rows) byT.set(Math.floor(k[0] / 1000), Number(k[4]));
    const last = Math.floor(rows[rows.length - 1][0] / 1000);
    if (last + 300 <= a) break;
    a = last + 300;
  }
  const t = [...byT.keys()].sort((x, y) => x - y);
  return { t, c: t.map((x) => byT.get(x)!) };
}

export async function realisedSigma(asset: 'BTC' | 'SOL', o: { nowS?: number; days?: number; fetch?: typeof fetch } = {}) {
  const now = o.nowS ?? Math.floor(Date.now() / 1000);
  const days = o.days ?? 42;
  const to = now - (now % 300);
  const { t, c } = await fetchCloses(asset, to - days * 86_400, to, o.fetch);
  const gaps = t.slice(1).filter((x, i) => x - t[i] !== 300).length;
  const r = ewmaSigma(c);
  return { asset, sigmaPct: Math.round(r.sigma * 1e4) / 100, sigmaBps: Math.round(r.sigma * 1e4), closes: c.length, gaps, from: new Date(t[0] * 1000).toISOString(), to: new Date(t[t.length - 1] * 1000).toISOString(), source: 'Binance spot 5-minute closes (data-api.binance.vision), the calibration source', halfLifeH: HALF_LIFE_H, warmupDays: WARMUP_DAYS };
}
