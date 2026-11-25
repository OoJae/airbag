/**
 * Wallet adapters.
 *
 * - Wallet Standard wallets (Phantom, Solflare, Backpack and any other that registers, including
 *   Privy's embedded wallet when the Privy SDK is mounted) discovered with `@wallet-standard/app`.
 *   Transactions are signed with `solana:signTransaction` (the app sends them itself, so Kora can
 *   sponsor and the buy flow can wait for a fresh print); messages with `solana:signMessage`.
 * - The demo wallet (mock mode only): no keys, simulated signatures.
 * - The localnet burner (live mode on localnet only): a throwaway Ed25519 key kept in this
 *   browser's localStorage, for demos against a local validator. Never offered on devnet or mainnet.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount as StdAccount } from "@wallet-standard/base";
import type { StandardConnectFeature, StandardDisconnectFeature } from "@wallet-standard/features";
import type { SolanaSignMessageFeature, SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import {
  type KeyPairSigner,
  createKeyPairSignerFromPrivateKeyBytes,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  signBytes,
} from "@solana/kit";
import type { EmbeddedWalletProvider, FeePayerAdapter, WalletAccount, WalletAdapter, WalletInfo } from "./data/adapters";
import { DEMO_WALLET } from "./data/mock/phoenix";

function isSolanaWallet(w: Wallet): boolean {
  return w.chains.some((c) => c.startsWith("solana:")) && "standard:connect" in w.features;
}

export const privy: EmbeddedWalletProvider = {
  configured: Boolean(process.env.NEXT_PUBLIC_PRIVY_APP_ID),
  appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID || null,
  isPrivyWallet: (name, features) => name === "Privy" && features.some((f) => f.startsWith("privy:")),
};

export const kora: FeePayerAdapter = {
  configured: Boolean(process.env.NEXT_PUBLIC_KORA_URL),
  endpoint: process.env.NEXT_PUBLIC_KORA_URL || null,
};

export class StandardWalletAdapter implements WalletAdapter {
  readonly simulated = false;
  readonly info: WalletInfo;
  private accounts: readonly StdAccount[] = [];

  constructor(private wallet: Wallet) {
    const isPrivy = privy.isPrivyWallet(wallet.name, Object.keys(wallet.features));
    const canSign = "solana:signTransaction" in wallet.features;
    this.info = {
      id: `std:${wallet.name}`,
      name: isPrivy ? "Email or social login (Privy)" : wallet.name,
      icon: wallet.icon,
      kind: isPrivy ? "embedded" : "wallet-standard",
      available: true,
      unavailableReason: canSign ? undefined : `${wallet.name} cannot sign transactions for this app (no solana:signTransaction)`,
    };
  }

  private account(a: WalletAccount): StdAccount {
    const acct = this.accounts.find((x) => x.address === a.address);
    if (!acct) throw new Error("Account is not connected");
    return acct;
  }

  async connect(): Promise<WalletAccount> {
    const f = this.wallet.features as Partial<StandardConnectFeature>;
    const connect = f["standard:connect"];
    if (!connect) throw new Error(`${this.wallet.name} does not support connect`);
    const { accounts } = await connect.connect();
    this.accounts = accounts;
    const first = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
    if (!first) throw new Error("The wallet returned no accounts");
    return { address: first.address, label: first.label };
  }

  async disconnect(): Promise<void> {
    const f = this.wallet.features as Partial<StandardDisconnectFeature>;
    await f["standard:disconnect"]?.disconnect();
    this.accounts = [];
  }

  async signMessage(account: WalletAccount, message: Uint8Array): Promise<Uint8Array> {
    const f = this.wallet.features as Partial<SolanaSignMessageFeature>;
    const sign = f["solana:signMessage"];
    if (!sign) throw new Error(`${this.wallet.name} cannot sign messages`);
    const [out] = await sign.signMessage({ account: this.account(account), message });
    if (!out) throw new Error("No signature returned");
    return out.signature;
  }

  async signTransactions(account: WalletAccount, txs: Uint8Array[], chain: `solana:${string}`): Promise<Uint8Array[]> {
    const f = this.wallet.features as Partial<SolanaSignTransactionFeature>;
    const feature = f["solana:signTransaction"];
    if (!feature) throw new Error(`${this.wallet.name} cannot sign transactions`);
    if (!feature.supportedTransactionVersions.includes(0)) throw new Error(`${this.wallet.name} does not sign v0 transactions`);
    const acct = this.account(account);
    // Pass the chain only when the account says it supports it (wallets refuse unknown chains, e.g. localnet).
    const useChain = acct.chains.includes(chain) ? chain : undefined;
    const out = await feature.signTransaction(...txs.map((transaction) => ({ account: acct, transaction, chain: useChain })));
    return out.map((o) => o.signedTransaction);
  }
}

/** A keyless wallet for mock mode. Its "signatures" are SHA-256 digests, flagged simulated. */
export class DemoWalletAdapter implements WalletAdapter {
  readonly simulated = true;
  readonly info: WalletInfo = {
    id: "demo",
    name: "Demo wallet",
    kind: "demo",
    available: true,
  };

  async connect(): Promise<WalletAccount> {
    return { address: DEMO_WALLET, label: "Demo" };
  }

  async disconnect(): Promise<void> {}

  async signMessage(_account: WalletAccount, message: Uint8Array): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return new Uint8Array(64);
    const msg = new Uint8Array(message);
    const h = new Uint8Array(await subtle.digest("SHA-256", msg));
    const out = new Uint8Array(64);
    out.set(h, 0);
    out.set(h, 32);
    return out;
  }
}

const BURNER_KEY = "airbag.localnet.burner.v1";

/** Localnet only: a throwaway key in localStorage (real signatures, worthless key). */
export class LocalnetBurnerAdapter implements WalletAdapter {
  readonly simulated = false;
  readonly info: WalletInfo = { id: "localnet-burner", name: "Localnet burner", kind: "demo", available: true };
  private signer: KeyPairSigner | null = null;

  private async load(): Promise<KeyPairSigner> {
    if (this.signer) return this.signer;
    let seed: Uint8Array | null = null;
    try {
      const raw = localStorage.getItem(BURNER_KEY);
      if (raw) seed = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    } catch {
      seed = null;
    }
    if (!seed || seed.length !== 32) {
      seed = crypto.getRandomValues(new Uint8Array(32));
      try {
        localStorage.setItem(BURNER_KEY, btoa(String.fromCharCode(...seed)));
      } catch {
        /* session-only burner */
      }
    }
    this.signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
    return this.signer;
  }

  async connect(): Promise<WalletAccount> {
    const s = await this.load();
    return { address: s.address, label: "Localnet burner" };
  }

  async disconnect(): Promise<void> {}

  async signMessage(_account: WalletAccount, message: Uint8Array): Promise<Uint8Array> {
    const s = await this.load();
    return new Uint8Array(await signBytes(s.keyPair.privateKey, message));
  }

  async signTransactions(_account: WalletAccount, txs: Uint8Array[]): Promise<Uint8Array[]> {
    const s = await this.load();
    const dec = getTransactionDecoder();
    const enc = getTransactionEncoder();
    return Promise.all(txs.map(async (b) => new Uint8Array(enc.encode(await partiallySignTransaction([s.keyPair], dec.decode(b))))));
  }
}

/** Discovers Wallet Standard wallets in the browser and keeps the list current. */
export function watchStandardWallets(onChange: (adapters: WalletAdapter[]) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const api = getWallets();
  const emit = () => onChange(api.get().filter(isSolanaWallet).map((w) => new StandardWalletAdapter(w)));
  emit();
  const offRegister = api.on("register", emit);
  const offUnregister = api.on("unregister", emit);
  return () => {
    offRegister();
    offUnregister();
  };
}
