/**
 * Live prices from on-chain Pyth `PriceUpdateV2` accounts.
 *
 * The app reads the deployment's print accounts (manifest `printAccounts`: on mainnet the
 * Pro-compatible push accounts owned by rec2HHDD, updated about every 5 s, spikes/oracles/NOTES.md
 * §0.4, §1.2) with one `getMultipleAccounts` per poll. The same account is what a buy cites: the
 * program reads whatever print is in it when the transaction executes, so the buy flow waits for
 * a fresh update before it sends (lib/chain/trade.ts). Only accounts owned by an accepted receiver
 * and verified Full are reported as `live`; anything else is shown with its defect.
 */
import { type Address, type Rpc, type GetMultipleAccountsApi, getAddressDecoder } from "@solana/kit";
import { FEED_IDS, PYTH_RECEIVER_CORE, PYTH_RECEIVER_PRO, decodePriceUpdateV2 } from "@airbag/sdk";
import type { PriceFeed } from "../data/sources";
import type { Asset, PriceTick } from "../data/types";
import { base64ToBytes, pythToNumber } from "./units";

export const ACCEPTED_RECEIVERS: readonly string[] = [PYTH_RECEIVER_PRO, PYTH_RECEIVER_CORE];

/** A decoded print account, with every integer as the program sees it. */
export interface LivePrint {
  account: Address;
  owner: Address;
  full: boolean;
  numSignatures: number | null;
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  postedSlot: bigint;
  writeAuthority: Address;
  /** Why a buy may not cite it (wrong owner, Partial, wrong feed); null when usable. */
  defect: string | null;
}

const addrDec = getAddressDecoder();

export function decodePrintAccount(asset: Asset, account: Address, owner: Address, data: Uint8Array): LivePrint {
  const u = decodePriceUpdateV2(data);
  const m = u.message;
  let defect: string | null = null;
  if (!ACCEPTED_RECEIVERS.includes(owner)) defect = `owned by ${owner}, not a Pyth receiver`;
  else if (u.verificationLevel.kind !== "Full") defect = `Partial{${u.verificationLevel.numSignatures}} verification, buys need Full`;
  else if (m.feedId !== FEED_IDS[asset]) defect = `feed ${m.feedId.slice(0, 8)}… is not ${asset}/USD`;
  return {
    account,
    owner,
    full: u.verificationLevel.kind === "Full",
    numSignatures: u.verificationLevel.kind === "Partial" ? u.verificationLevel.numSignatures : null,
    feedId: m.feedId,
    price: m.price,
    conf: m.conf,
    exponent: m.exponent,
    publishTime: m.publishTime,
    prevPublishTime: m.prevPublishTime,
    postedSlot: u.postedSlot,
    writeAuthority: addrDec.decode(u.writeAuthority),
    defect,
  };
}

export function tickFromPrint(asset: Asset, p: LivePrint, receivedAt: number): PriceTick {
  return {
    asset,
    price: pythToNumber(p.price, p.exponent),
    conf: pythToNumber(p.conf, p.exponent),
    publishTime: Number(p.publishTime),
    receivedAt,
    source: "pyth-push",
    print: p,
  };
}

type Listener = (t: PriceTick) => void;

/** Polls the print accounts of every subscribed asset with one RPC call per interval. */
export class AccountPriceFeed implements PriceFeed {
  private last = new Map<Asset, PriceTick>();
  private subs = new Map<Asset, Set<Listener>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  /** Last RPC error, shown by the ticker. */
  error: string | null = null;

  constructor(
    private readonly rpc: Rpc<GetMultipleAccountsApi>,
    private accounts: Partial<Record<Asset, Address>>,
    private readonly pollMs: number,
  ) {}

  /** Sets the print accounts once the deployment manifest is known. */
  setAccounts(accounts: Partial<Record<Asset, Address>>): void {
    this.accounts = accounts;
    void this.refresh();
  }

  has(asset: Asset): boolean {
    return Boolean(this.accounts[asset]);
  }

  accountOf(asset: Asset): Address | null {
    return this.accounts[asset] ?? null;
  }

  /** One read of every subscribed (or requested) asset. Concurrent callers share the request. */
  refresh(assets?: Asset[]): Promise<void> {
    if (this.inflight) return this.inflight;
    const want = (assets ?? [...this.subs.keys()]).filter((a) => this.accounts[a]);
    if (!want.length) return Promise.resolve();
    this.inflight = (async () => {
      try {
        const addrs = want.map((a) => this.accounts[a]!);
        const res = await this.rpc.getMultipleAccounts(addrs, { encoding: "base64", commitment: "confirmed" }).send();
        const now = Date.now();
        res.value.forEach((acc, i) => {
          const asset = want[i]!;
          if (!acc) return;
          try {
            const p = decodePrintAccount(asset, addrs[i]!, acc.owner, base64ToBytes(acc.data[0]));
            const prev = this.last.get(asset);
            if (prev?.print && prev.print.publishTime === p.publishTime && prev.print.postedSlot === p.postedSlot) return;
            const t = tickFromPrint(asset, p, now);
            this.last.set(asset, t);
            this.subs.get(asset)?.forEach((cb) => cb(t));
          } catch (e) {
            this.error = `${asset} print account: ${e instanceof Error ? e.message : String(e)}`;
          }
        });
        this.error = null;
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private ensureTimer() {
    if (this.timer || typeof window === "undefined") return;
    this.timer = setInterval(() => void this.refresh(), this.pollMs);
  }

  subscribe(asset: Asset, cb: Listener): () => void {
    let set = this.subs.get(asset);
    if (!set) {
      set = new Set();
      this.subs.set(asset, set);
    }
    set.add(cb);
    const last = this.last.get(asset);
    if (last) cb(last);
    // a read already in flight may not include this asset: read again right after it
    void this.refresh().then(() => (this.last.has(asset) ? undefined : this.refresh([asset])));
    this.ensureTimer();
    return () => {
      set?.delete(cb);
      if (![...this.subs.values()].some((s) => s.size > 0) && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  latest(asset: Asset): PriceTick | null {
    return this.last.get(asset) ?? null;
  }

  /**
   * Resolves with the first print of `asset` published at or after `minPublishTime`, polling at
   * `everyMs`; rejects after `timeoutMs`. Buys use it to send right after a push lands.
   */
  async waitForPrint(asset: Asset, minPublishTime: bigint, timeoutMs = 12_000, everyMs = 400): Promise<LivePrint> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.refresh([asset]);
      const p = this.last.get(asset)?.print;
      if (p && p.publishTime >= minPublishTime) return p;
      if (Date.now() > deadline) throw new Error(`no ${asset} print published after ${minPublishTime} within ${timeoutMs / 1000} s`);
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }
}
