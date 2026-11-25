/** The JSON-RPC client (Kit 8.6). Tests replace it with a transport over the LiteSVM bridge. */
import { type Rpc, type SolanaRpcApi, createSolanaRpc } from "@solana/kit";

export type ChainRpc = Rpc<SolanaRpcApi>;

export function createChainRpc(url: string): ChainRpc {
  return createSolanaRpc(url) as unknown as ChainRpc;
}
