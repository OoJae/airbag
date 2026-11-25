/**
 * Signing and sending: every user transaction the app sends goes through here.
 *
 * 1. The message is built by @airbag/sdk with the user as a no-op signer (v0, compute budget,
 *    lookup tables) and compiled.
 * 2. With Kora configured, Kora signs first as fee payer (it may refresh the blockhash or append an
 *    assertion, so it must see the message before anyone else signs).
 * 3. The wallet signs the serialized bytes (Wallet Standard `solana:signTransaction`), and the
 *    result is checked: same message, the user's signature present, at most 1,232 bytes.
 * 4. `beforeSend` runs (the buy flow waits there for a fresh print), then the transaction is sent
 *    with preflight and confirmed by polling signature statuses until its blockhash expires,
 *    rebroadcasting the same signed bytes every 2 s while the cluster has not seen it
 *    (docs/QA-p1.md §6.1). A Kora-sponsored transaction goes through exactly the same loop: the
 *    bytes rebroadcast carry Kora's and the wallet's signatures. Kora may have replaced the
 *    blockhash; then its expiry is detected with `isBlockhashValid` instead of the block height
 *    the app's own blockhash came with.
 */
import {
  type Address,
  type Blockhash,
  type Signature,
  type Transaction,
  compileTransaction,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
} from "@solana/kit";
import { type AirbagTransactionMessage, PACKET_DATA_SIZE } from "@airbag/sdk";
import type { ChainRpc } from "./rpc";
import type { KoraClient } from "./kora";
import { base64ToBytes } from "./units";

/** A wallet that can sign serialized transactions. */
export interface TxSigner {
  address: Address;
  label: string;
  signTransactions(txs: Uint8Array[]): Promise<Uint8Array[]>;
}

export type TxStage = "building" | "sponsoring" | "signing" | "waiting-for-print" | "sending" | "confirming" | "confirmed";

export interface SentTx {
  signature: Signature;
  size: number;
  slot: bigint | null;
}

export class TxError extends Error {
  constructor(
    message: string,
    readonly logs: string[] = [],
    readonly signature: string | null = null,
  ) {
    super(message);
  }
}

const enc = getTransactionEncoder();
const dec = getTransactionDecoder();

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Program error text from Anchor logs ("Error Message: …"), else the RPC message. */
export function describeTxError(e: unknown): TxError {
  if (e instanceof TxError) return e;
  const logs: string[] = [];
  const visit = (x: unknown, depth = 0) => {
    if (!x || typeof x !== "object" || depth > 4) return;
    const o = x as Record<string, unknown>;
    if (Array.isArray(o.logs)) logs.push(...(o.logs as unknown[]).filter((l): l is string => typeof l === "string"));
    visit(o.context, depth + 1);
    visit(o.cause, depth + 1);
  };
  visit(e);
  const anchor = [...logs].reverse().find((l) => l.includes("Error Message:"));
  const msg = anchor
    ? anchor.replace(/^.*Error Message:\s*/, "").replace(/\.$/, "")
    : e instanceof Error
      ? e.message
      : String(e);
  return new TxError(msg, logs);
}

export interface SendOptions {
  rpc: ChainRpc;
  kora?: KoraClient | null;
  onStage?: (s: TxStage) => void;
  /** Runs after signing, right before sending (e.g. wait for a fresh print). */
  beforeSend?: () => Promise<void>;
  /** Confirmation timeout (ms) if the blockhash has not expired first. */
  timeoutMs?: number;
  /** Status poll interval (ms, default 500); the transaction is rebroadcast every 4 polls while unseen. */
  pollMs?: number;
}

/**
 * How long a signed transaction can land: the blockhash it carries and, when it is the one the app
 * fetched, the last block height it is valid for. A blockhash Kora put in has no known height.
 */
export interface TxLifetime {
  blockhash: string;
  lastValidBlockHeight: bigint | null;
}

/** The blockhash inside a signed transaction's message. */
export function blockhashOf(t: Transaction): string {
  return getCompiledTransactionMessageDecoder().decode(t.messageBytes).lifetimeToken;
}

/** Signs `messages` with the user's wallet (one prompt) and sends them in order. */
export async function signAndSend(messages: AirbagTransactionMessage[], user: TxSigner, o: SendOptions): Promise<SentTx[]> {
  o.onStage?.("building");
  let txs: Transaction[] = messages.map((m) => compileTransaction(m));
  // the lifetime the app gave each message (decoding signed bytes loses it, so keep it here)
  const ours = messages.map((m) => (m as unknown as { lifetimeConstraint?: { blockhash?: string; lastValidBlockHeight?: bigint } }).lifetimeConstraint);
  if (o.kora) {
    o.onStage?.("sponsoring");
    txs = await Promise.all(
      txs.map(async (t) => {
        const r = await o.kora!.signTransaction(getBase64EncodedWireTransaction(t));
        return dec.decode(base64ToBytes(r.signedTransaction));
      }),
    );
  }
  o.onStage?.("signing");
  const unsigned = txs.map((t) => new Uint8Array(enc.encode(t)));
  const signed = await user.signTransactions(unsigned);
  if (signed.length !== txs.length) throw new TxError("The wallet returned a different number of transactions");
  const checked = signed.map((bytes, i) => {
    const t = dec.decode(bytes);
    if (!same(new Uint8Array(t.messageBytes), new Uint8Array(txs[i]!.messageBytes))) {
      throw new TxError("The wallet changed the transaction; nothing was sent");
    }
    if (!t.signatures[user.address]) throw new TxError("The wallet did not sign; nothing was sent");
    if (bytes.length > PACKET_DATA_SIZE) throw new TxError(`Transaction is ${bytes.length} B, above the ${PACKET_DATA_SIZE} B packet limit`);
    return t;
  });
  if (o.beforeSend) {
    o.onStage?.("waiting-for-print");
    await o.beforeSend();
  }
  const out: SentTx[] = [];
  for (const [i, t] of checked.entries()) {
    o.onStage?.("sending");
    const wire = getBase64EncodedWireTransaction(t);
    const sig = getSignatureFromTransaction(t);
    try {
      await o.rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
    } catch (e) {
      throw describeTxError(e);
    }
    o.onStage?.("confirming");
    // the blockhash actually signed: ours (known last valid height) or one Kora put in (height unknown)
    const blockhash = blockhashOf(t);
    const lifetime: TxLifetime = { blockhash, lastValidBlockHeight: ours[i]?.blockhash === blockhash ? (ours[i]?.lastValidBlockHeight ?? null) : null };
    // resend the same signed bytes while unconfirmed: a v0 transaction whose lookup table is not yet
    // rooted is dropped by the leader without an error (docs/QA-p1.md §6.1), and RPC retries can miss.
    // Sponsored or not, these bytes carry every signature, so a resend can never double-execute.
    const resend = () => o.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 0n }).send().then(() => undefined);
    out.push({ signature: sig, size: enc.encode(t).length, slot: await confirm(o.rpc, sig, lifetime, o.timeoutMs ?? 90_000, resend, o.pollMs) });
  }
  o.onStage?.("confirmed");
  return out;
}

/**
 * Polls until the signature is confirmed, failed, or its blockhash can no longer land; with
 * `resend`, rebroadcasts every 4 polls (2 s) while the cluster has not seen the transaction.
 * Expiry: past `lastValidBlockHeight` when it is known, else once `isBlockhashValid` says no (a
 * blockhash Kora chose), confirmed by one more status read so a last-moment landing is not missed.
 */
export async function confirm(
  rpc: ChainRpc,
  sig: Signature,
  lifetime: TxLifetime | bigint | null,
  timeoutMs: number,
  resend?: () => Promise<void>,
  pollMs = 500,
): Promise<bigint | null> {
  const lt: TxLifetime | null = lifetime === null || typeof lifetime === "bigint" ? (lifetime === null ? null : { blockhash: "", lastValidBlockHeight: lifetime }) : lifetime;
  const deadline = Date.now() + timeoutMs;
  let expired = false;
  for (let i = 0; ; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    const s = value[0];
    if (s?.err) {
      const tx = await rpc.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send().catch(() => null);
      throw describeTxError({ message: `Transaction failed: ${JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`, logs: tx?.meta?.logMessages ?? [] });
    }
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return s.slot;
    if (expired && !s) throw new TxError("The transaction expired before it landed; nothing was charged", [], sig);
    if (lt && i % 4 === 3) {
      if (lt.lastValidBlockHeight !== null) {
        const h = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
        expired = h > lt.lastValidBlockHeight;
      } else if (lt.blockhash) {
        const v = await rpc.isBlockhashValid(lt.blockhash as Blockhash, { commitment: "confirmed" }).send().catch(() => null);
        expired = v !== null && v.value === false;
      }
      if (expired) {
        // one more status read before giving up: it may have landed at the last valid block
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }
    }
    if (Date.now() > deadline) throw new TxError("Not confirmed in time; check the explorer before retrying", [], sig);
    if (!s && resend && i % 4 === 3) await resend().catch(() => undefined);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
