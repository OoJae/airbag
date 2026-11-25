// @vitest-environment node
// Sending and confirming (lib/chain/tx.ts), direct and Kora-sponsored, against a scripted RPC that
// drops the first broadcasts the way a leader drops a v0 transaction whose lookup table is not yet
// rooted (docs/QA-p1.md §6.1): both paths must rebroadcast the same fully signed bytes until the
// cluster sees them, and both must notice when the blockhash has expired — Kora's own blockhash
// included, whose last valid block height the app never learns.
import {
  AccountRole,
  type Address,
  type KeyPairSigner,
  type Transaction,
  address,
  appendTransactionMessageInstructions,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { KoraClient } from "@/lib/chain/kora";
import type { ChainRpc } from "@/lib/chain/rpc";
import { blockhashOf, signAndSend } from "@/lib/chain/tx";

const OURS = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM" as const;
const KORAS = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR" as const;
const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/**
 * A JSON-RPC stand-in: the first `drop` broadcasts are lost (status stays null), the next one is
 * seen and confirmed at the following status read. Records every broadcast.
 */
function scriptedRpc(o: { drop: number; blockHeight?: bigint; blockhashValid?: (bh: string) => boolean; neverLands?: boolean }) {
  const sends: { wire: string; skipPreflight: boolean }[] = [];
  let landed = false;
  const checked: string[] = [];
  const rpc = {
    sendTransaction: (wire: string, cfg: { skipPreflight?: boolean }) => ({
      send: async () => {
        sends.push({ wire, skipPreflight: Boolean(cfg.skipPreflight) });
        if (!o.neverLands && sends.length > o.drop) landed = true;
        return "sig";
      },
    }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [landed ? { slot: 77n, confirmationStatus: "confirmed", err: null } : null] }) }),
    getBlockHeight: () => ({ send: async () => o.blockHeight ?? 0n }),
    isBlockhashValid: (bh: string) => ({
      send: async () => {
        checked.push(bh);
        return { value: o.blockhashValid ? o.blockhashValid(bh) : true };
      },
    }),
    getTransaction: () => ({ send: async () => null }),
  } as unknown as ChainRpc;
  return { rpc, sends, checked };
}

function message(payer: Address, user: Address, blockhash: string, lastValidBlockHeight: bigint) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as never, lastValidBlockHeight }, m),
    // a memo the user signs (the wallet's signature is required, like a buy)
    (m) => appendTransactionMessageInstructions([{ programAddress: MEMO, accounts: [{ address: user, role: AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode("airbag") }], m),
  );
}

function walletOf(kp: KeyPairSigner) {
  return {
    address: kp.address,
    label: "test wallet",
    signTransactions: async (txs: Uint8Array[]) =>
      Promise.all(txs.map(async (b) => new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], getTransactionDecoder().decode(b) as Transaction))))),
  };
}

/** A Kora node: signs as fee payer, optionally after putting in its own blockhash (Kora may change the message). */
function koraNode(kora: KeyPairSigner, o: { replaceBlockhash?: string } = {}) {
  const f = (async (_url: string, init: { body: string }) => {
    const r = JSON.parse(init.body);
    let result: unknown;
    if (r.method === "getPayerSigner") result = { signer_address: kora.address, payment_address: kora.address };
    else {
      let tx = getTransactionDecoder().decode(b64(r.params.transaction)) as Transaction;
      if (o.replaceBlockhash) {
        // v0 message: version byte, 3 header bytes, compact key count (< 128), keys, then the blockhash
        const m = new Uint8Array(tx.messageBytes);
        m.set(getBase58Encoder().encode(o.replaceBlockhash), 5 + 32 * m[4]!);
        tx = { ...tx, messageBytes: m as never, signatures: Object.fromEntries(Object.keys(tx.signatures).map((k) => [k, null])) as never };
      }
      const signed = await partiallySignTransaction([kora.keyPair], tx);
      result = { signed_transaction: getBase64EncodedWireTransaction(signed), signer_pubkey: kora.address, lighthouse_assertion_added: Boolean(o.replaceBlockhash) };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }));
  }) as unknown as typeof fetch;
  return new KoraClient("http://kora.test", f);
}

describe("send and confirm: rebroadcast while unseen, direct and Kora-sponsored alike", () => {
  it("direct: the same signed bytes are rebroadcast every 4 polls until the cluster sees them", async () => {
    const user = await generateKeyPairSigner();
    const { rpc, sends } = scriptedRpc({ drop: 3 });
    const [sent] = await signAndSend([message(user.address, user.address, OURS, 1_000n) as never], walletOf(user), { rpc, pollMs: 1 });
    expect(sent!.slot).toBe(77n);
    expect(sends).toHaveLength(4); // the first send (with preflight) and three rebroadcasts
    expect(sends[0]!.skipPreflight).toBe(false);
    expect(sends.slice(1).every((x) => x.skipPreflight)).toBe(true);
    expect(new Set(sends.map((x) => x.wire)).size).toBe(1);
  });

  it("Kora-sponsored: rebroadcast the same way, every copy carrying Kora's and the wallet's signatures", async () => {
    const user = await generateKeyPairSigner();
    const kora = await generateKeyPairSigner();
    const { rpc, sends } = scriptedRpc({ drop: 3 });
    const [sent] = await signAndSend([message(kora.address, user.address, OURS, 1_000n) as never], walletOf(user), { rpc, kora: koraNode(kora), pollMs: 1 });
    expect(sent!.slot).toBe(77n);
    expect(sends).toHaveLength(4);
    expect(new Set(sends.map((x) => x.wire)).size).toBe(1);
    const tx = getTransactionDecoder().decode(b64(sends[3]!.wire));
    expect(tx.signatures[kora.address]).toBeTruthy();
    expect(tx.signatures[user.address]).toBeTruthy();
  });

  it("direct: stops at the blockhash's last valid block height instead of waiting out the timeout", async () => {
    const user = await generateKeyPairSigner();
    const { rpc, sends } = scriptedRpc({ drop: 0, neverLands: true, blockHeight: 1_001n });
    const t0 = Date.now();
    await expect(signAndSend([message(user.address, user.address, OURS, 1_000n) as never], walletOf(user), { rpc, pollMs: 1, timeoutMs: 60_000 })).rejects.toThrow(/expired before it landed/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(sends.length).toBeGreaterThanOrEqual(1);
  });

  it("Kora put in its own blockhash: expiry is read with isBlockhashValid on Kora's blockhash", async () => {
    const user = await generateKeyPairSigner();
    const kora = await generateKeyPairSigner();
    const { rpc, sends, checked } = scriptedRpc({ drop: 0, neverLands: true, blockHeight: 0n, blockhashValid: (bh) => bh !== KORAS });
    await expect(signAndSend([message(kora.address, user.address, OURS, 1_000n) as never], walletOf(user), { rpc, kora: koraNode(kora, { replaceBlockhash: KORAS }), pollMs: 1, timeoutMs: 60_000 })).rejects.toThrow(/expired before it landed/);
    expect(checked).toContain(KORAS);
    const tx = getTransactionDecoder().decode(b64(sends[0]!.wire)) as Transaction;
    expect(blockhashOf(tx)).toBe(KORAS);
    // and while Kora's blockhash is valid it keeps rebroadcasting the same bytes until seen
    const live = scriptedRpc({ drop: 2, blockhashValid: () => true });
    const [sent] = await signAndSend([message(kora.address, user.address, OURS, 1_000n) as never], walletOf(user), { rpc: live.rpc, kora: koraNode(kora, { replaceBlockhash: KORAS }), pollMs: 1 });
    expect(sent!.slot).toBe(77n);
    expect(live.sends).toHaveLength(3);
    expect(new Set(live.sends.map((x) => x.wire)).size).toBe(1);
  });
});
