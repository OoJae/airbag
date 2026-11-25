/**
 * Phoenix positions for Cover and Radar (read-only; Phoenix is mainnet-only).
 *
 * Sources, as the Phoenix spike documents them (spikes/phoenix/NOTES.md §4.2):
 * 1. `GET /v1/trader/state/{authority}` lists every subaccount of a wallet
 *    (`snapshot.subaccounts[].subaccountIndex`, `.margin.positions`; shape recorded from a live
 *    response in app/tests/fixtures/perp-api/trader_state.json).
 * 2. `GET /v1/view/trader/{trader_pda}` for each subaccount with positions: per-position
 *    `symbol`, `positionSize`, `entryPrice`, `liquidationPrice`, `positionValue`,
 *    `maintenanceMargin` and the account's `collateralBalance` (field names from the response the
 *    spike recorded, spikes/phoenix/harness/fixtures/manifest.json `api_cross_check`).
 * 3. Hawkeye `view_liquidation_price` by `simulateTransaction` on mainnet, the authoritative
 *    on-chain number (NOTES §2.2, §9.1): when it answers, its liquidation and mark prices replace
 *    the API's, and the difference is reported.
 */
import { ASSET, type MarketOrder, type PhoenixExchangeKeys, MAINNET_EXCHANGE_KEYS, PhoenixPerpApi, decodeViewLiquidationPrice, simulateHawkeyeView, traderPda } from "@airbag/sdk";
import { type Address, address } from "@solana/kit";
import type { Asset, PhoenixPosition, WalletPositions } from "../data/types";
import type { ChainRpc } from "./rpc";

/** USD per Phoenix price tick (NOTES §2.2; @airbag/sdk `ticksToE8`): SOL $0.01, BTC $1, ETH $0.10. */
export const TICK_USD: Record<Asset, number> = { SOL: 0.01, BTC: 1, ETH: 0.1 };

type Num = { value?: number | string; decimals?: number; ui?: string } | null | undefined;

/** A perp-api decimal `{ value, decimals, ui }` as a number (ui first, then value / 10^decimals). */
export function apiNumber(n: Num): number | null {
  if (!n) return null;
  if (typeof n.ui === "string" && n.ui.trim() !== "" && Number.isFinite(Number(n.ui))) return Number(n.ui);
  if (n.value !== undefined && typeof n.decimals === "number") return Number(n.value) / 10 ** n.decimals;
  return null;
}

export interface HawkeyeCheck {
  traderAccount: string;
  asset: Asset;
  apiLiquidation: number | null;
  hawkeyeLiquidation: number | null;
  hawkeyeMark: number | null;
  /** 0 no_position, 1 found, 2 already_liquidatable, 3 no_price_in_bounds. */
  status: number | null;
  error: string | null;
}

export interface PhoenixReadResult extends WalletPositions {
  checks: HawkeyeCheck[];
}

interface TraderView {
  traderKey?: string;
  traderSubaccountIndex?: number;
  collateralBalance?: Num;
  positions?: {
    symbol?: string;
    positionSize?: Num;
    entryPrice?: Num;
    liquidationPrice?: Num;
    positionValue?: Num;
    maintenanceMargin?: Num;
  }[];
}

/** Positions of one trader account from a `/v1/view/trader` response. */
export function positionsFromView(view: TraderView, fallbackTrader: string, fallbackSub: number): PhoenixPosition[] {
  const trader = view.traderKey ?? fallbackTrader;
  const sub = view.traderSubaccountIndex ?? fallbackSub;
  const collateral = apiNumber(view.collateralBalance) ?? 0;
  const out: PhoenixPosition[] = [];
  for (const p of view.positions ?? []) {
    const sym = p.symbol as Asset;
    if (!(sym in ASSET)) continue;
    const size = apiNumber(p.positionSize);
    const entry = apiNumber(p.entryPrice);
    const liq = apiNumber(p.liquidationPrice);
    if (!size || entry === null || liq === null) continue;
    const value = apiNumber(p.positionValue);
    const mm = apiNumber(p.maintenanceMargin);
    const mark = value !== null && size !== 0 ? Math.abs(value / size) : entry;
    out.push({
      id: `${trader}:${sym}`,
      traderAccount: trader,
      subaccountIndex: sub,
      accountKind: sub === 0 ? "cross" : "isolated",
      market: sym,
      side: size > 0 ? "long" : "short",
      sizeBase: size,
      entryPrice: entry,
      markPrice: mark,
      liquidationPrice: liq,
      collateralUsd: collateral,
      maintenance: mm !== null && value ? mm / Math.abs(value) : 0,
    });
  }
  return out;
}

export class PhoenixReader {
  readonly api: PhoenixPerpApi;
  private keys: Promise<PhoenixExchangeKeys> | null = null;

  constructor(
    baseUrl: string,
    /** A mainnet RPC for Hawkeye simulations; null skips the on-chain cross-check. */
    private readonly mainnetRpc: ChainRpc | null,
    f?: typeof fetch,
  ) {
    this.api = new PhoenixPerpApi({ baseUrl, fetch: f, retries: 2 });
  }

  /** Exchange keys (GTI/ATB can grow, NOTES §2.1), from the API, else the SDK's mainnet set. */
  exchangeKeys(): Promise<PhoenixExchangeKeys> {
    if (!this.keys) {
      this.keys = this.api
        .exchangeKeys()
        .then((k) => ({
          globalConfig: address(String(k.globalConfig)),
          perpAssetMap: address(String(k.perpAssetMap)),
          globalTraderIndex: (k.globalTraderIndex as string[]).map((x) => address(x)),
          activeTraderBuffer: (k.activeTraderBuffer as string[]).map((x) => address(x)),
        }))
        .catch(() => MAINNET_EXCHANGE_KEYS);
    }
    return this.keys;
  }

  async read(authority: Address): Promise<PhoenixReadResult> {
    const state = (await this.api.traderState(authority)) as {
      traderPdaIndex?: number;
      snapshot?: { subaccounts?: { subaccountIndex?: number; margin?: { positions?: unknown } }[] };
    };
    const pdaIndex = state.traderPdaIndex ?? 0;
    const subs = (state.snapshot?.subaccounts ?? []).filter((s) => {
      const p = s.margin?.positions;
      return Array.isArray(p) ? p.length > 0 : p && typeof p === "object" ? Object.keys(p).length > 0 : true;
    });
    const positions: PhoenixPosition[] = [];
    for (const s of subs) {
      const idx = s.subaccountIndex ?? 0;
      const pdaAddr = await traderPda(authority, idx, pdaIndex);
      const view = (await this.api.viewTrader(pdaAddr)) as TraderView;
      positions.push(...positionsFromView(view, pdaAddr, idx));
    }
    const checks: HawkeyeCheck[] = [];
    if (this.mainnetRpc && positions.length) {
      const ex = await this.exchangeKeys();
      for (const p of positions) {
        const c: HawkeyeCheck = { traderAccount: p.traderAccount, asset: p.market, apiLiquidation: p.liquidationPrice, hawkeyeLiquidation: null, hawkeyeMark: null, status: null, error: null };
        try {
          const { data } = await simulateHawkeyeView(this.mainnetRpc, "viewLiquidationPrice", address(p.traderAccount), {
            assetId: ASSET[p.market],
            feePayer: authority,
            exchange: ex,
          });
          const v = decodeViewLiquidationPrice(data);
          c.status = v.status;
          if (v.status === 1) {
            c.hawkeyeLiquidation = Number(v.liquidationPriceTicks) * TICK_USD[p.market];
            c.hawkeyeMark = Number(v.markPriceTicks) * TICK_USD[p.market];
            p.liquidationPrice = c.hawkeyeLiquidation;
            p.markPrice = c.hawkeyeMark;
          }
        } catch (e) {
          c.error = e instanceof Error ? e.message : String(e);
        }
        checks.push(c);
      }
    }
    const verified = checks.filter((c) => c.hawkeyeLiquidation !== null).length;
    return {
      authority,
      positions,
      fetchedAt: Date.now(),
      provenance: "live",
      note: positions.length
        ? `Phoenix perp-api, ${verified} of ${positions.length} liquidation line${positions.length === 1 ? "" : "s"} re-checked on-chain with Hawkeye.`
        : undefined,
      checks,
    };
  }
}

/**
 * A Phoenix market order (IOC with a price limit) for one-tap Open + Airbag, from the
 * perp-api market config: `marketPubkey`, `splinePubkey`, `tickSize`, `baseLotsDecimals`
 * (spikes/phoenix/harness/scripts/dump_fixtures.py reads the same fields). Price ↔ ticks use the
 * SDK's `ticksToUsd` identity: usd = ticks × tickSize × 10^baseLotsDecimals / 10^6.
 */
export async function marketOrderFor(
  reader: PhoenixReader,
  o: { trader: Address; symbol: Asset; side: "long" | "short"; sizeBase: number; markUsd: number; slippageBps: number },
): Promise<{ order: MarketOrder; exchange: PhoenixExchangeKeys; notionalUsd: number }> {
  const m = await reader.api.market(o.symbol);
  const lots = BigInt(Math.round(o.sizeBase * 10 ** m.baseLotsDecimals));
  if (lots <= 0n) throw new Error("Size is below one base lot");
  const usdPerTick = (m.tickSize * 10 ** m.baseLotsDecimals) / 1e6;
  const limit = o.side === "long" ? o.markUsd * (1 + o.slippageBps / 10_000) : o.markUsd * (1 - o.slippageBps / 10_000);
  const ticks = BigInt(Math.max(1, Math.round(limit / usdPerTick)));
  return {
    order: {
      trader: o.trader,
      traderAccount: await traderPda(o.trader, 0),
      orderbook: address(m.marketPubkey),
      splineCollection: address(m.splinePubkey),
      side: o.side === "long" ? "bid" : "ask",
      numBaseLots: lots,
      priceInTicks: ticks,
    },
    exchange: await reader.exchangeKeys(),
    notionalUsd: Math.abs(o.sizeBase) * o.markUsd,
  };
}
