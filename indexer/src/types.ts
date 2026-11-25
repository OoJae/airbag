/**
 * The JSON-RPC shapes the indexer reads (`getSignaturesForAddress`,
 * `getTransaction(sig, { encoding: 'json' })`, `getMultipleAccounts(base64)`), as
 * returned by Agave RPC. The recorded mainnet fixtures in
 * clients/ts/test/fixtures/mainnet/*.json and the VM fixtures written by
 * scripts/record-fixtures.ts have exactly this shape.
 */

export interface RpcInstruction {
  programIdIndex: number;
  accounts: number[];
  /** base58 */
  data: string;
  stackHeight?: number | null;
}

export interface RpcTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  programId?: string;
  uiTokenAmount: { amount: string; decimals: number; uiAmount?: number | null; uiAmountString?: string };
}

export interface RpcTransaction {
  slot: number;
  blockTime: number | null;
  version?: number | 'legacy';
  transactionIndex?: number;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
      header?: { numRequiredSignatures: number; numReadonlySignedAccounts: number; numReadonlyUnsignedAccounts: number };
      instructions: RpcInstruction[];
      recentBlockhash?: string;
      addressTableLookups?: { accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }[] | null;
    };
  };
  meta: {
    err: unknown;
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    innerInstructions?: { index: number; instructions: RpcInstruction[] }[] | null;
    logMessages?: string[] | null;
    preTokenBalances?: RpcTokenBalance[] | null;
    postTokenBalances?: RpcTokenBalance[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
    computeUnitsConsumed?: number;
    returnData?: { programId: string; data: [string, string] } | null;
  } | null;
}

export interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown;
  blockTime?: number | null;
  memo?: string | null;
  confirmationStatus?: string | null;
}

export interface AccountInfo {
  owner: string;
  lamports: number;
  data: Uint8Array;
  executable?: boolean;
}

/** Everything the indexer needs from a Solana RPC node. */
export interface ChainSource {
  getSlot(): Promise<number>;
  /** Newest first; `before`/`until` exclusive, like the RPC method. */
  getSignaturesForAddress(address: string, o: { before?: string; until?: string; limit?: number }): Promise<SignatureInfo[]>;
  getTransaction(signature: string): Promise<RpcTransaction | null>;
  getMultipleAccounts(addresses: string[]): Promise<{ slot: number; accounts: (AccountInfo | null)[] }>;
}
