/**
 * Decoders for what the chain reports back:
 * - Anchor events of the three programs from transaction logs (`Program data:` lines,
 *   discriminator sha256("event:<Name>")[..8] + Borsh), attributed to the emitting
 *   program by following the invoke stack in the logs. `prove_touch` logs `ClaimPaid`
 *   from a stack buffer with the identical bytes (CU_TABLE §6.2), so it decodes the same.
 * - pm-AMM swaps, top-level or inner (our users' swaps are CPIs from `buy_claim`,
 *   `sell_back`, `reanchor`; the pm-AMM emits no events, INTERFACE.md §13.6.5), with the
 *   instruction stack that made them, from a `getTransaction` JSON result.
 */
import type { Address } from '@solana/kit';
import { getBase58Encoder } from '@solana/kit';

import { PM_AMM_PROGRAM, PLACEHOLDER_IDS, type AirbagIds } from './constants.js';
import * as claimsEvents from './generated/claims/events/index.js';
import * as pmGen from './generated/pmAmm/index.js';
import * as rungsEvents from './generated/rungs/events/index.js';
import * as vaultEvents from './generated/vault/events/index.js';

type EventModule = Record<string, unknown>;

interface EventDef {
  name: string;
  disc: Uint8Array;
  parse: (d: Uint8Array) => unknown;
}

function registry(mod: EventModule): EventDef[] {
  const out: EventDef[] = [];
  for (const [k, v] of Object.entries(mod)) {
    const m = /^([A-Z0-9_]+)_EVENT_DISCRIMINATOR$/.exec(k);
    if (!m) continue;
    const pascal = m[1]
      .toLowerCase()
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join('');
    const parse = mod[`parse${pascal}Event`] as ((d: Uint8Array) => unknown) | undefined;
    if (parse) out.push({ name: pascal, disc: v as Uint8Array, parse });
  }
  return out;
}

const EVENTS = {
  rungs: registry(rungsEvents as EventModule),
  vault: registry(vaultEvents as EventModule),
  claims: registry(claimsEvents as EventModule),
};

export interface DecodedEvent {
  program: 'rungs' | 'vault' | 'claims';
  programAddress: Address;
  name: string;
  data: Record<string, unknown>;
}

function b64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/** Decodes every Airbag event in a transaction's log messages, in emission order. */
export function decodeEvents(logs: readonly string[], ids: AirbagIds = PLACEHOLDER_IDS): DecodedEvent[] {
  const byAddr: Record<string, 'rungs' | 'vault' | 'claims'> = { [ids.rungs]: 'rungs', [ids.vault]: 'vault', [ids.claims]: 'claims' };
  const stack: string[] = [];
  const out: DecodedEvent[] = [];
  for (const line of logs) {
    let m = /^Program (\S+) invoke \[\d+\]$/.exec(line);
    if (m) {
      stack.push(m[1]);
      continue;
    }
    m = /^Program (\S+) (success|failed)/.exec(line);
    if (m) {
      stack.pop();
      continue;
    }
    if (!line.startsWith('Program data: ')) continue;
    const top = stack[stack.length - 1];
    const prog = byAddr[top];
    if (!prog) continue;
    let bytes: Uint8Array;
    try {
      bytes = b64(line.slice('Program data: '.length).trim());
    } catch {
      continue;
    }
    const def = EVENTS[prog].find((e) => e.disc.every((b, i) => bytes[i] === b));
    if (def) out.push({ program: prog, programAddress: top as Address, name: def.name, data: def.parse(bytes) as Record<string, unknown> });
  }
  return out;
}

/** The subset of a `getTransaction(…, { encoding: 'json' })` result the swap decoder reads. */
export interface JsonTx {
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number | null }[] }[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
  } | null;
}

export interface DecodedSwap {
  /** Index of the top-level instruction that contains the swap. */
  outerIndex: number;
  /** Position among that instruction's inner instructions (null = the swap is top-level). */
  innerIndex: number | null;
  stackHeight: number;
  /** The program that called the pm-AMM (null when top-level). */
  caller: Address | null;
  /** Top-level program of the instruction (e.g. airbag_claims for a buy). */
  outerProgram: Address;
  signer: Address;
  market: Address;
  direction: number;
  amountIn: bigint;
  minOutput: bigint;
}

const b58 = getBase58Encoder();

/** Every pm-AMM `swap` in a transaction, top-level and inner. */
export function decodePmAmmSwaps(tx: JsonTx, pmAmm: Address = PM_AMM_PROGRAM): DecodedSwap[] {
  if (!tx.meta) return [];
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const outer = tx.transaction.message.instructions;
  const out: DecodedSwap[] = [];
  const consider = (ix: { programIdIndex: number; accounts: number[]; data: string }, outerIndex: number, innerIndex: number | null, stackHeight: number, caller: Address | null) => {
    if (keys[ix.programIdIndex] !== pmAmm) return;
    const data = new Uint8Array(b58.encode(ix.data));
    let kind: pmGen.PmAmmInstruction;
    try {
      kind = pmGen.identifyPmAmmInstruction(data);
    } catch {
      return;
    }
    if (kind !== pmGen.PmAmmInstruction.Swap) return;
    const args = pmGen.getSwapInstructionDataDecoder().decode(data);
    out.push({
      outerIndex,
      innerIndex,
      stackHeight,
      caller,
      outerProgram: keys[outer[outerIndex].programIdIndex] as Address,
      signer: keys[ix.accounts[0]] as Address,
      market: keys[ix.accounts[1]] as Address,
      direction: args.direction as unknown as number,
      amountIn: args.amountIn,
      minOutput: args.minOutput,
    });
  };
  outer.forEach((ix, i) => consider(ix, i, null, 1, null));
  for (const group of tx.meta.innerInstructions ?? []) {
    const callers: (Address | null)[] = [keys[outer[group.index].programIdIndex] as Address];
    group.instructions.forEach((ix, j) => {
      const h = ix.stackHeight ?? 2;
      callers.length = Math.max(h - 1, 1);
      consider(ix, group.index, j, h, callers[h - 2] ?? null);
      callers[h - 1] = keys[ix.programIdIndex] as Address;
    });
  }
  return out;
}
