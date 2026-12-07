/* eslint-disable @typescript-eslint/no-explicit-any -- the bridge and JSON-RPC speak untyped JSON; this file only relays it */
// A Solana JSON-RPC transport over clients/ts/vm-bridge, the child process that holds the VM
// suite's LiteSVM deployment (tests/litesvm World: our SBF programs at the real program ids next
// to the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs). The app's live data layer
// talks to it through an ordinary Kit RPC (`createSolanaRpcFromTransport`), so the code under
// test is the code the browser runs; only the network hop is replaced.
//
// Supported methods: getMultipleAccounts, getAccountInfo, getProgramAccounts (over the addresses
// the test registered: LiteSVM cannot enumerate accounts), getLatestBlockhash, getSlot,
// getBlockTime, getBlockHeight, sendTransaction (preflight = the VM's own execution; failures come
// back as JSON-RPC -32002 with logs), getSignatureStatuses, getSignaturesForAddress, getTransaction.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createSolanaRpcFromTransport, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import type { ChainRpc } from "@/lib/chain/rpc";

export const BRIDGE_BIN = fileURLToPath(new URL("../../../clients/ts/vm-bridge/target/debug/airbag-vm-bridge", import.meta.url));
/**
 * Whether the bridge binary is built (the VM suites skip without it). scripts/qa.sh sets
 * AIRBAG_REQUIRE_VM=1: a missing bridge is then an error, never a silent skip.
 */
export const bridgeAvailable = (): boolean => {
  if (existsSync(BRIDGE_BIN)) return true;
  if (process.env.AIRBAG_REQUIRE_VM === "1") throw new Error(`AIRBAG_REQUIRE_VM=1 but the VM bridge is not built: ${BRIDGE_BIN} (node clients/ts/scripts/build-vm-bridge.mjs --offline)`);
  return false;
};

type Reply = Record<string, any> & { ok: boolean; error?: string };

export class VmBridge {
  private proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (r: Reply) => void>();
  private next = 1;
  stderr = "";

  constructor() {
    this.proc = spawn(BRIDGE_BIN, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString()));
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const r = JSON.parse(line) as Reply;
      const cb = this.pending.get(r.id);
      if (cb) {
        this.pending.delete(r.id);
        cb(r);
      }
    });
  }

  call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.next++;
    const body = JSON.stringify({ id, cmd, ...args }, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    return new Promise((resolve, reject) => {
      this.pending.set(id, (r) => (r.ok ? resolve(r) : reject(new Error(`${cmd}: ${r.error}\n${this.stderr.slice(-2000)}`))));
      this.proc.stdin.write(body + "\n");
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

interface Recorded {
  signature: string;
  slot: number;
  blockTime: number;
  tx: any;
  keys: Set<string>;
  cu: number;
}

const b58enc = getBase58Encoder();
const b58dec = getBase58Decoder();

function b64ToBytes(s: string): Uint8Array {
  return Uint8Array.from(Buffer.from(s, "base64"));
}

/** First signature of a wire transaction (compact-u16 count, then 64-byte signatures). */
function firstSignature(wire: Uint8Array): string {
  let o = 0;
  let n = 0;
  let shift = 0;
  for (;;) {
    const b = wire[o++]!;
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  if (n < 1) throw new Error("unsigned transaction");
  return b58dec.decode(wire.subarray(o, o + 64));
}

export class VmRpc {
  /** Addresses getProgramAccounts may return (LiteSVM has no account index). */
  readonly known = new Set<string>();
  readonly sent: Recorded[] = [];
  readonly rpc: ChainRpc;
  /** Every RPC method the app called, for assertions. */
  readonly calls: string[] = [];
  /** The last transaction the VM refused (error, logs, CU), for diagnostics. */
  lastFailure: { error: string; logs: string[]; cu: number } | null = null;

  readonly vm: VmBridge;

  constructor(vm: VmBridge) {
    this.vm = vm;
    this.rpc = createSolanaRpcFromTransport(async ({ payload }) => {
      const { id, method, params } = payload as { id: number; method: string; params: unknown[] };
      this.calls.push(method);
      try {
        return { jsonrpc: "2.0", id, result: await this.handle(method, params ?? []) } as never;
      } catch (e) {
        const err = e as { code?: number; message: string; data?: unknown };
        return { jsonrpc: "2.0", id, error: { code: err.code ?? -32603, message: err.message, data: err.data } } as never;
      }
    }) as unknown as ChainRpc;
  }

  private async accounts(addrs: string[]) {
    const r = await this.vm.call("accounts", { addresses: addrs });
    return r.accounts as ({ owner: string; lamports: number; data: string } | null)[];
  }

  private shape(a: { owner: string; lamports: number; data: string } | null, cfg?: { dataSlice?: { offset: number; length: number } }) {
    if (!a) return null;
    let data = a.data;
    if (cfg?.dataSlice) data = Buffer.from(b64ToBytes(a.data).subarray(cfg.dataSlice.offset, cfg.dataSlice.offset + cfg.dataSlice.length)).toString("base64");
    return { data: [data, "base64"], executable: false, lamports: a.lamports, owner: a.owner, rentEpoch: 0, space: b64ToBytes(a.data).length };
  }

  private async clock() {
    return (await this.vm.call("clock")) as unknown as { now: number; slot: number; blockhash: string };
  }

  /** One JSON-RPC method against the VM (also served over HTTP by scripts/vm-localnet.ts). */
  async handle(method: string, params: any[]): Promise<unknown> {
    switch (method) {
      case "getMultipleAccounts": {
        const c = await this.clock();
        const accs = await this.accounts(params[0]);
        return { context: { slot: c.slot }, value: accs.map((a) => this.shape(a, params[1])) };
      }
      case "getAccountInfo": {
        const c = await this.clock();
        const [a] = await this.accounts([params[0]]);
        return { context: { slot: c.slot }, value: this.shape(a ?? null, params[1]) };
      }
      case "getProgramAccounts": {
        const [program, cfg] = params as [string, { filters?: any[]; dataSlice?: { offset: number; length: number } }];
        const addrs = [...this.known];
        const accs = await this.accounts(addrs);
        const out: unknown[] = [];
        accs.forEach((a, i) => {
          if (!a || a.owner !== program) return;
          const data = b64ToBytes(a.data);
          for (const f of cfg?.filters ?? []) {
            if (f.dataSize !== undefined && data.length !== Number(f.dataSize)) return;
            if (f.memcmp) {
              const want = f.memcmp.encoding === "base64" ? b64ToBytes(f.memcmp.bytes) : new Uint8Array(b58enc.encode(f.memcmp.bytes));
              const off = Number(f.memcmp.offset);
              if (!want.every((b, k) => data[off + k] === b)) return;
            }
          }
          out.push({ pubkey: addrs[i], account: this.shape(a, cfg) });
        });
        return out;
      }
      case "getLatestBlockhash": {
        const c = await this.clock();
        return { context: { slot: c.slot }, value: { blockhash: c.blockhash, lastValidBlockHeight: c.slot + 150 } };
      }
      case "getSlot":
        return (await this.clock()).slot;
      case "getBlockHeight":
        return (await this.clock()).slot;
      case "getBlockTime":
        return (await this.clock()).now;
      case "sendTransaction": {
        const wire = b64ToBytes(params[0]);
        const r = await this.vm.call("send", { tx: params[0] });
        if (!r.success) {
          this.lastFailure = { error: String(r.error), logs: r.logs, cu: r.cu };
          throw { code: -32002, message: `Transaction simulation failed: ${r.error}`, data: { err: r.error, logs: r.logs, unitsConsumed: r.cu, accounts: null, returnData: null } };
        }
        const signature = firstSignature(wire);
        const keys = new Set<string>([...r.tx.transaction.message.accountKeys, ...r.tx.meta.loadedAddresses.writable, ...r.tx.meta.loadedAddresses.readonly]);
        keys.forEach((k) => this.known.add(k));
        this.sent.push({ signature, slot: r.clock.slot, blockTime: r.clock.now, tx: r.tx, keys, cu: r.cu });
        return signature;
      }
      case "getSignatureStatuses":
        return {
          context: { slot: (await this.clock()).slot },
          value: (params[0] as string[]).map((s) => {
            const t = this.sent.find((x) => x.signature === s);
            return t ? { slot: t.slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null;
          }),
        };
      case "getSignaturesForAddress": {
        const [addr, cfg] = params as [string, { limit?: number }];
        return this.sent
          .filter((t) => t.keys.has(addr))
          .reverse()
          .slice(0, cfg?.limit ?? 1000)
          .map((t) => ({ signature: t.signature, slot: t.slot, err: null, memo: null, blockTime: t.blockTime, confirmationStatus: "confirmed" }));
      }
      case "getTransaction": {
        const t = this.sent.find((x) => x.signature === params[0]);
        if (!t) return null;
        return {
          slot: t.slot,
          blockTime: t.blockTime,
          version: 0,
          transaction: { signatures: [t.signature], message: { ...t.tx.transaction.message, header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 }, recentBlockhash: "11111111111111111111111111111111" } },
          meta: { ...t.tx.meta, err: null, fee: 5000, preBalances: [], postBalances: [], status: { Ok: null } },
        };
      }
      default:
        throw { code: -32601, message: `VmRpc: ${method} is not implemented` };
    }
  }
}
