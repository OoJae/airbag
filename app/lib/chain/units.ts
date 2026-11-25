/** Unit conversions between on-chain integers and display numbers. Display only: every value that is
 * signed or compared on-chain stays a bigint. */
import { ASSET, type Fx, fxToNumber } from "@airbag/sdk";
import type { Asset, Direction } from "../data/types";

/** USDC has 6 decimals. */
export const USDC = 1_000_000n;

export const usdcToNumber = (v: bigint): number => Number(v) / 1e6;

/** Whole cents → base units, rounding down (a cover of $25.50 is 25_500_000). */
export function usdToUsdc(usd: number): bigint {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`bad USD amount ${usd}`);
  return BigInt(Math.round(usd * 100)) * 10_000n;
}

/** Price in 1e-8 USD (the programs' barrier and print unit). */
export const e8ToNumber = (v: bigint): number => Number(v) / 1e8;

/** A Pyth price with its exponent as a JS number (display only). */
export function pythToNumber(price: bigint, exponent: number): number {
  return Number(price) * 10 ** exponent;
}

export const fx = (v: Fx): number => fxToNumber(v);

export const ASSET_BY_INDEX: Record<number, Asset> = { [ASSET.SOL]: "SOL", [ASSET.BTC]: "BTC", [ASSET.ETH]: "ETH" };
export const ASSET_INDEX: Record<Asset, number> = { SOL: ASSET.SOL, BTC: ASSET.BTC, ETH: ASSET.ETH };

export const directionOf = (d: number): Direction => (d === 1 ? "up" : "down");
export const directionIndex = (d: Direction): 0 | 1 => (d === "up" ? 1 : 0);

/** A random nonzero u64 claim nonce (claims are PDAs `["claim", rung, owner, nonce]`). */
export function randomNonce(): bigint {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v === 0n ? 1n : v;
}

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/** JSON.stringify that writes bigints as strings. */
export const jsonBig = (v: unknown): string => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
