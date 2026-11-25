/**
 * Batching under the measured limits: a batch may not exceed its account-lock or
 * heap limit (`max`), and its signed transaction must fit the 1,232-byte packet.
 * The number that fits depends on which addresses the lookup tables cover, so the
 * batch is built, measured, and halved until it fits.
 */
import { type AirbagTransactionMessage, PACKET_DATA_SIZE, transactionSize } from '@airbag/sdk';

export interface Batch<T> {
  items: T[];
  msg: AirbagTransactionMessage;
  size: number;
}

/** Splits `items` into consecutive batches of ≤ `max` whose transactions fit a packet. */
export async function fitBatches<T>(items: T[], max: number, build: (part: T[]) => Promise<AirbagTransactionMessage> | AirbagTransactionMessage): Promise<Batch<T>[]> {
  const out: Batch<T>[] = [];
  let i = 0;
  while (i < items.length) {
    let n = Math.min(max, items.length - i);
    for (;;) {
      const part = items.slice(i, i + n);
      const msg = await build(part);
      const size = transactionSize(msg);
      if (size <= PACKET_DATA_SIZE) {
        out.push({ items: part, msg, size });
        i += n;
        break;
      }
      if (n === 1) throw new Error(`a single item does not fit a packet (${size} B > ${PACKET_DATA_SIZE} B)`);
      n = Math.max(1, Math.floor(n / 2) + (n > 3 ? Math.floor(n / 4) : 0));
    }
  }
  return out;
}
