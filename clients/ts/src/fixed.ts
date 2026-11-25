/**
 * I80F48 helpers. The programs and the pm-AMM store fixed-point values as the raw
 * i128 bits of a `fixed` 1.28 I80F48 (value = bits / 2^48); the SDK keeps them as
 * bigint bits and converts only for display.
 */
import type { Fx } from './wasm/engine.js';

export const FX_ONE = 1n << 48n;

/** bits → number (display only: f64 loses the low bits). */
export function fxToNumber(bits: Fx): number {
  const int = bits >> 48n;
  const frac = bits - (int << 48n);
  return Number(int) + Number(frac) / 2 ** 48;
}

/** number → bits, rounded to nearest (inputs and tests; exact for dyadic values). */
export function fxFromNumber(x: number): Fx {
  if (!Number.isFinite(x)) throw new RangeError('finite number expected');
  const int = Math.floor(x);
  const frac = Math.round((x - int) * 2 ** 48);
  return (BigInt(int) << 48n) + BigInt(frac);
}

/** Exact decimal string → bits, rounded to nearest like `I80F48::from_str`. */
export function fxFromDecimal(s: string): Fx {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) throw new SyntaxError(`not a decimal: ${s}`);
  const [, sign, ip, fp = ''] = m;
  const den = 10n ** BigInt(fp.length);
  const num = BigInt(ip + fp);
  const bits = (num * FX_ONE * 2n + den) / (2n * den);
  return sign ? -bits : bits;
}

/** bits → decimal string with `digits` fractional digits (truncated toward zero). */
export function fxToDecimal(bits: Fx, digits = 12): string {
  const neg = bits < 0n;
  const a = neg ? -bits : bits;
  const int = a >> 48n;
  const frac = ((a & (FX_ONE - 1n)) * 10n ** BigInt(digits)) >> 48n;
  const f = digits ? '.' + frac.toString().padStart(digits, '0') : '';
  return (neg ? '-' : '') + int.toString() + f;
}

/** A value in 1e-4 units (tables) or bps → bits, exactly as `airbag_guard::pricing::e4_to_fixed` (floor of v·2^48/10^4). */
export function fxFromE4(v: number | bigint): Fx {
  return (BigInt(v) * FX_ONE) / 10_000n;
}

/** USDC base units (6 decimals) → number of USDC (display). */
export function usdc(base: bigint): number {
  return Number(base) / 1e6;
}
