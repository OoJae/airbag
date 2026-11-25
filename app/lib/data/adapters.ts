/**
 * Adapter interfaces for things the shell must not hard-wire yet: wallets, the Privy embedded
 * wallet, the Kora fee payer, the WASM print verifier and geolocation. Each has a typed stub or
 * mock; none pulls in a vendor SDK.
 */

export interface WalletAccount {
  address: string;
  label?: string;
}

export interface WalletInfo {
  id: string;
  name: string;
  /** data: URI icon supplied by the wallet (Wallet Standard) or a local glyph. */
  icon?: string;
  kind: "wallet-standard" | "demo" | "embedded";
  available: boolean;
  /** Why the wallet cannot be used (shown in the connect dialog). */
  unavailableReason?: string;
}

export interface WalletAdapter {
  info: WalletInfo;
  connect(): Promise<WalletAccount>;
  disconnect(): Promise<void>;
  /** Off-chain message signing (attestation). Returns the raw signature bytes. */
  signMessage(account: WalletAccount, message: Uint8Array): Promise<Uint8Array>;
  /**
   * Signs serialized transactions (Wallet Standard `solana:signTransaction`) and returns them,
   * still serialized. Absent on wallets that cannot sign transactions (the demo wallet).
   */
  signTransactions?(account: WalletAccount, txs: Uint8Array[], chain: `solana:${string}`): Promise<Uint8Array[]>;
  /** True when signatures are not real wallet signatures (demo wallet). */
  readonly simulated: boolean;
}

/**
 * Privy embedded wallets (PLAN.md "Wallets"), configured by NEXT_PUBLIC_PRIVY_APP_ID. Privy
 * registers its embedded wallet as a Wallet Standard wallet named "Privy" with `privy:` features
 * (docs.privy.io/recipes/solana/standard-wallets), so the app signs with it through the same
 * Wallet Standard path as Phantom, Solflare or Backpack (lib/wallets.ts).
 */
export interface EmbeddedWalletProvider {
  configured: boolean;
  appId: string | null;
  /** True when a Wallet Standard wallet registered by Privy is present in this page. */
  isPrivyWallet(name: string, features: readonly string[]): boolean;
}

/**
 * Kora fee payer (lib/chain/kora.ts), configured by NEXT_PUBLIC_KORA_URL: Kora signs as fee payer
 * before the wallet signs. Kora co-signs only transactions its operator's validation allows
 * (geofence policy §5.5: only for users who passed L1–L3).
 */
export interface FeePayerAdapter {
  configured: boolean;
  endpoint: string | null;
}

export interface ArchivedPayload {
  /** Wormhole/router VAA bytes. */
  vaa: Uint8Array;
  /** Borsh MerklePriceUpdate: u32 LE message length, the 85-byte message, u32 LE count, 20 B per level. */
  merkleUpdate: Uint8Array;
}

/** The signed price message as the WASM verifier parsed it (big integers as decimal strings). */
export interface VerifiedMessage {
  feedId: string;
  feed: string | null;
  price: string;
  conf: string;
  exponent: number;
  publishTime: number;
  prevPublishTime: number;
}

export interface SignatureVerification {
  ok: boolean;
  /** Router keys (20-byte Ethereum-style addresses, hex) whose signatures recovered. */
  signers: string[];
  quorum: string;
  detail: string;
  validSignatures?: number;
  guardianSetIndex?: number | null;
  emitterChain?: number;
  sequence?: string;
  merkleRoot?: string;
  proofLevels?: number;
  message?: VerifiedMessage;
}

export interface WasmDecodedPrint {
  ok: boolean;
  detail: string;
  writeAuthority?: string;
  verificationLevel?: "Full" | "Partial";
  numSignatures?: number | null;
  message?: VerifiedMessage;
  postedSlot?: string;
  length?: number;
}

/**
 * Print verifier. The TypeScript path (lib/pyth.ts) re-checks a posted account's bytes. The WASM
 * module (app/verifier = spikes/oracles/decoder `wire.rs` + `price_update.rs`) verifies signed
 * payloads (router signatures, quorum, emitter, Merkle path) and decodes account images.
 */
export interface PrintVerifier {
  readonly wasmAvailable: boolean;
  verifyArchivedPayload(payload: ArchivedPayload): Promise<SignatureVerification>;
  decodePriceUpdate(bytes: Uint8Array): Promise<WasmDecodedPrint>;
}

export interface GeoResult {
  country: string | null;
  region: string | null;
  anonymizer: boolean;
  /** "mock" in the shell; "edge" when the edge middleware supplies it. */
  source: "mock" | "edge";
}

export interface GeoLocator {
  locate(): Promise<GeoResult>;
}
