/**
 * The cluster clock as seen by programs (`Clock::unix_timestamp`), estimated from the latest
 * confirmed block's time. Quotes and gates are computed at this clock, not the browser's: a
 * browser clock that is off by a minute would otherwise misprice τ and the sale window.
 */
import type { ChainRpc } from "./rpc";

export class ChainClock {
  /** Chain unix seconds minus browser unix seconds. */
  offset = 0;
  syncedAt = 0;

  constructor(private readonly rpc: ChainRpc) {}

  async sync(): Promise<void> {
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
    const t = await this.rpc.getBlockTime(slot).send();
    if (t !== null) {
      this.offset = Number(t) - Date.now() / 1000;
      this.syncedAt = Date.now();
    }
  }

  /** Chain seconds now (fractional). */
  now(): number {
    return Date.now() / 1000 + this.offset;
  }

  /** Re-syncs at most every `everyMs`. */
  async fresh(everyMs = 30_000): Promise<number> {
    if (Date.now() - this.syncedAt > everyMs) await this.sync().catch(() => undefined);
    return this.now();
  }
}
