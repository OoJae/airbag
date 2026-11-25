/**
 * The keeper's own PriceUpdateV2 accounts.
 *
 * A signed print becomes usable on-chain when it is posted Full through the
 * Pro-compatible receiver rec2HHDD `post_update_atomic` (99,274 CU; NOTES.md §5e;
 * never rec5EKMG atomic, which records Partial{3}). The receiver uses
 * `init_if_needed` on a keypair account that must sign every post, and the write
 * authority must stay the same (NOTES.md §1.3 gotchas), so the keeper keeps one
 * throwaway keypair per purpose (`touch-BTC`, `ck-SOL`, `vol-BTC`, …), pays its rent
 * once (~0.0018 SOL) and re-uses it. A purpose is locked from the post until the
 * instruction that cites it has landed, so two flows never overwrite each other.
 */
import type { Instruction, KeyPairSigner, TransactionSigner } from '@solana/kit';
import { type SignedPrint, postUpdateAtomicIx } from '@airbag/sdk';

import { persistentKeypair } from './keys.js';

export class PostBox {
  private readonly keys = new Map<string, Promise<KeyPairSigner>>();
  private readonly locks = new Map<string, Promise<unknown>>();

  /**
   * `keysDir`: where the throwaway keypairs live (git-ignored). `owner` prefixes
   * the names so a new payer key never inherits accounts it cannot write
   * (`WrongWriteAuthority`, receiver error 6012).
   */
  constructor(
    private readonly keysDir: string,
    private readonly owner: TransactionSigner,
  ) {}

  account(purpose: string): Promise<KeyPairSigner> {
    const name = `price-${this.owner.address.slice(0, 8)}-${purpose}`.replace(/[^a-z0-9._-]/gi, '_');
    let k = this.keys.get(name);
    if (!k) this.keys.set(name, (k = persistentKeypair(this.keysDir, name)));
    return k;
  }

  /** Runs `fn` with the purpose's account, never concurrently with another user of it. */
  async with<T>(purpose: string, fn: (priceUpdate: KeyPairSigner) => Promise<T>): Promise<T> {
    const prev = this.locks.get(purpose) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.locks.set(purpose, prev.then(() => mine));
    await prev.catch(() => undefined);
    try {
      return await fn(await this.account(purpose));
    } finally {
      release();
    }
  }

  /** `post_update_atomic` of `print` into `priceUpdate`, written by the owner. */
  postIx(priceUpdate: TransactionSigner, print: Pick<SignedPrint, 'vaa' | 'message' | 'proof'>): Promise<Instruction> {
    return postUpdateAtomicIx({ payer: this.owner, priceUpdate, writeAuthority: this.owner, print });
  }
}
