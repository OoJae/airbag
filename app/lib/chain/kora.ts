/**
 * Kora fee payer (Solana Foundation paymaster), enabled by NEXT_PUBLIC_KORA_URL.
 *
 * Interface source: github.com/solana-foundation/kora, sdks/ts/src/client.ts and
 * sdks/ts/src/types/index.ts (main, read 2026-11-24): JSON-RPC 2.0 over POST
 * (`{ id, jsonrpc: "2.0", method, params }`);
 * - `getPayerSigner` → `{ signer_address, payment_address }`;
 * - `signTransaction({ transaction })` with a base64 wire transaction → `{ signed_transaction,
 *   signer_pubkey, lighthouse_assertion_added }`. Kora may change the message (a fresh blockhash
 *   for an unsigned request, an appended fee-payer assertion), so its docs say to sign the
 *   transaction it returns. The app therefore asks Kora first and has the wallet sign second.
 *
 * Kora co-signs only what its operator's validation config allows (programs, fee token). This
 * client adds no fee-payment instruction: a node that charges fees in a token must price that
 * itself (`estimateTransactionFee`) before Airbag transactions can be sponsored.
 */
import { type Address, address } from "@solana/kit";

export class KoraError extends Error {}

export class KoraClient {
  private id = 1;
  constructor(
    readonly url: string,
    private readonly f: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  private async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const res = await this.f(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: this.id++, jsonrpc: "2.0", method, params }),
    });
    if (!res.ok) throw new KoraError(`Kora ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) throw new KoraError(`Kora ${method}: ${body.error.message ?? "error"}${body.error.code !== undefined ? ` (${body.error.code})` : ""}`);
    if (body.result === undefined) throw new KoraError(`Kora ${method}: empty result`);
    return body.result;
  }

  private payer: Promise<Address> | null = null;

  /** The fee payer Kora signs with (cached). */
  feePayer(): Promise<Address> {
    if (!this.payer) {
      this.payer = this.call<{ signer_address: string }>("getPayerSigner").then((r) => address(r.signer_address));
      this.payer.catch(() => (this.payer = null));
    }
    return this.payer;
  }

  /** Kora signs as fee payer and returns the transaction to sign next (base64 wire format both ways). */
  async signTransaction(base64Tx: string): Promise<{ signedTransaction: string; signer: string; modified: boolean }> {
    const r = await this.call<{ signed_transaction: string; signer_pubkey: string; lighthouse_assertion_added?: boolean }>("signTransaction", {
      transaction: base64Tx,
    });
    return { signedTransaction: r.signed_transaction, signer: r.signer_pubkey, modified: Boolean(r.lighthouse_assertion_added) };
  }
}
