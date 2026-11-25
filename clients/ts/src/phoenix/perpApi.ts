/**
 * Phoenix public perp-api client (read-only GETs, no auth; NOTES §4.2, §7 and
 * spikes/phoenix/scripts/market_snapshot.py). Field names typed here are the ones
 * the spike read from live responses; everything else is passed through as JSON.
 * Back off on HTTP 429 (NOTES §9.1, §10).
 */
import type { Address } from '@solana/kit';

import { pda } from '../pda.js';
import { PHOENIX_PROGRAM } from '../constants.js';
import { getAddressEncoder } from '@solana/kit';

export const PERP_API = 'https://perp-api.phoenix.trade';

export interface PerpMarketConfig {
  symbol?: string;
  assetId: number;
  /** The market (orderbook) account. */
  marketPubkey: string;
  splinePubkey: string;
  marketStatus?: string;
  isolatedOnly?: boolean;
  /** Tick size in quote lots per base lot. */
  tickSize: number;
  baseLotsDecimals: number;
  takerFee?: number;
  makerFee?: number;
  leverageTiers?: { maxLeverage: number; maxSizeBaseLots: number }[];
  riskFactors?: Record<string, number>;
  [k: string]: unknown;
}

export interface PerpApiOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Retries on 429/5xx with exponential backoff (default 3). */
  retries?: number;
}

export class PhoenixPerpApi {
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly retries: number;

  constructor(o: PerpApiOptions = {}) {
    this.base = (o.baseUrl ?? PERP_API).replace(/\/$/, '');
    this.f = o.fetch ?? globalThis.fetch.bind(globalThis);
    this.retries = o.retries ?? 3;
  }

  async get<T = unknown>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const q = Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const url = `${this.base}${path}${q ? `?${q}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.f(url, { headers: { accept: 'application/json' } });
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < this.retries) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      throw new Error(`perp-api ${path}: HTTP ${res.status}`);
    }
  }

  /** Every subaccount of a wallet: collateral, positions, margins, escrow requests, capabilities. */
  traderState(authority: Address) {
    return this.get<Record<string, unknown>>(`/v1/trader/state/${authority}`);
  }
  /** One trader account with per-position `liquidationPrice`, entry, size, margins, riskTier. */
  viewTrader(traderAccount: Address) {
    return this.get<Record<string, unknown>>(`/v1/view/trader/${traderAccount}`);
  }
  liquidationHistory(authority: Address) {
    return this.get<unknown>(`/v1/users/${authority}/liquidation-history`);
  }
  /** Market config: `assetId`, `marketPubkey`, `splinePubkey`, `tickSize`, `baseLotsDecimals`, risk factors. */
  market(symbol: string) {
    return this.get<PerpMarketConfig>(`/v1/view/exchange/market/${symbol}`);
  }
  markets() {
    return this.get<unknown>(`/v1/view/exchange/market`);
  }
  /** `{ globalConfig, perpAssetMap, globalTraderIndex[], activeTraderBuffer[] }` and the rest of the exchange keys. */
  exchangeKeys() {
    return this.get<Record<string, unknown>>(`/v1/view/exchange/keys`);
  }
  exchangeStatus() {
    return this.get<Record<string, unknown>>(`/v1/view/exchange/status`);
  }
  markPrice(symbol: string) {
    return this.get<{ markPrice: { price: number; slot?: number } }>(`/v1/market/${symbol}/mark-price`);
  }
  orderbook(symbol: string) {
    return this.get<{ bids: unknown[]; asks: unknown[]; slot?: number }>(`/v1/view/orderbook/${symbol}`);
  }
  fundingRates(symbol: string, startTime?: number, endTime?: number, limit = 100) {
    return this.get<unknown>(`/v1/funding/${symbol}/rates`, { startTime, endTime, limit });
  }
  /** One page of fills; `instructionType` includes `LiquidateViaMarketOrder`. */
  fills(symbol: string, q: { startTime?: number; endTime?: number; limit?: number; cursor?: string } = {}) {
    return this.get<{ data: Record<string, unknown>[]; nextCursor?: string; hasMore?: boolean }>(`/v1/trades/${symbol}/fills`, q);
  }
  candles(symbol: string, timeframe: string, startTime: number, endTime: number) {
    return this.get<unknown[]>(`/v1/candles/${symbol}`, { timeframe, startTime, endTime });
  }
}

/** Phoenix price in USD from ticks: `ticks × tickSize × 10^baseLotsDecimals / 10^6` (rise `market_math.rs::ticks_to_price`). */
export function ticksToUsd(ticks: bigint, tickSize: number, baseLotsDecimals: number): number {
  return (Number(ticks) * tickSize * 10 ** baseLotsDecimals) / 1e6;
}

/** Spline collection PDA `["spline", market]` (rise `constants.rs::get_spline_collection_address`). */
export function splineCollectionPda(market: Address): Promise<Address> {
  return pda(PHOENIX_PROGRAM, ['spline', getAddressEncoder().encode(market) as Uint8Array]);
}
