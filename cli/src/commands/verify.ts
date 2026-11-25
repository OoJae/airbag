/**
 * `airbag verify <signature> [--rpc URL] [--json]` — re-check a payout's proof
 * without trusting the prover, the keepers or this repository's programs:
 *
 *  1. read the transaction; find `prove_touch` and the claims it paid (ClaimPaid);
 *  2. find the signed print it used: a `post_update_atomic` in the same
 *     transaction, else the post into the cited price account at the claim's
 *     recorded `proof_posted_slot` (the account's own history);
 *  3. signatures: keccak256(keccak256(VAA body)), secp256k1-recover every
 *     signature, compare with the guardian set the VAA names (read from chain),
 *     quorum n/2 + 1 (spikes/oracles/NOTES.md §1.1);
 *  4. the same payload through the WASM verifier (app/public/wasm/airbag_verify.wasm =
 *     the oracle spike's decoder, which accepts only the Pyth Pro router set);
 *  5. Merkle path: the message hashes to the VAA's root;
 *  6. prove_touch rules: feed = the rung's frozen feed, price at or through the
 *     barrier (equality counts), conf within the frozen single-print cap,
 *     claim.t0 + arm delay ≤ publish_time ≤ T, rule (a) Full only;
 *  7. the payout: the owner's USDC account grew by exactly the cover.
 * Read-only: nothing is sent.
 */
import { type Address, type Signature, getBase58Encoder } from '@solana/kit';
import {
  DISC,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_PRO,
  PYTH_WORMHOLE_CORE,
  PYTH_WORMHOLE_PRO,
  bytesToHex,
  claims as claimsGen,
  decodeEvents,
  decodePythInstruction,
  encodeMerklePriceUpdate,
  parsePriceFeedMessage,
  rungs as rungsGen,
} from '@airbag/sdk';
import type { CliArgs } from '@airbag/archivist-prover/kit';

import { decodeGuardianSet, guardianSetAddress } from '../localnet/genesis.js';
import { ethAddress, recover } from '../oracle/secp256k1.js';
import { merkleRoot, splitVaa, vaaDigest } from '../oracle/vaa.js';
import { stringify } from '../util/json.js';
import { cliEnv } from './common.js';
import { verifyWasm } from './wasmVerify.js';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

interface JsonTx {
  slot: number;
  blockTime: number | null;
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] }; signatures: string[] };
  meta: {
    err: unknown;
    logMessages: string[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] };
    innerInstructions?: unknown[];
    preTokenBalances?: { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }[];
    computeUnitsConsumed?: number;
  } | null;
}

async function getTx(env: Awaited<ReturnType<typeof cliEnv>>, sig: string): Promise<JsonTx | null> {
  return (await env.chain.rpc.getTransaction(sig as Signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }).send()) as unknown as JsonTx | null;
}

function keysOf(t: JsonTx): string[] {
  return [...t.transaction.message.accountKeys, ...(t.meta?.loadedAddresses?.writable ?? []), ...(t.meta?.loadedAddresses?.readonly ?? [])];
}

const b58 = getBase58Encoder();

/** Signed-print pieces of the first `post_update_atomic` in a transaction (receiver, price account). */
function findPost(t: JsonTx): { vaa: Uint8Array; message: Uint8Array; proof: Uint8Array[]; receiver: string; priceUpdate: string } | undefined {
  const keys = keysOf(t);
  for (const ix of t.transaction.message.instructions) {
    const prog = keys[Number(ix.programIdIndex)];
    if (prog !== PYTH_RECEIVER_PRO && prog !== PYTH_RECEIVER_CORE) continue;
    const data = Uint8Array.from(b58.encode(ix.data));
    if (!eq(data.subarray(0, 8), DISC.postUpdateAtomic)) continue;
    const d = decodePythInstruction(data);
    if (d?.kind !== 'post_update_atomic') continue;
    // PostUpdateAtomic accounts: payer, guardian_set, config, treasury, price_update_account, system, write_authority
    return { vaa: d.vaa, message: d.message, proof: d.proof, receiver: prog, priceUpdate: keys[Number(ix.accounts[4])] };
  }
  return undefined;
}

export async function verify(args: CliArgs): Promise<number> {
  const sig = args.positional[0];
  if (!sig) throw new Error('usage: airbag verify <signature>');
  const env = await cliEnv(args, { acts: false });
  const r = await verifyPayout(env, sig);
  if (args.flags.json) process.stdout.write(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? bytesToHex(v) : v)) + '\n');
  else {
    process.stdout.write(`verify ${sig}\n`);
    for (const c of r.checks) process.stdout.write(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}\n`);
    process.stdout.write(`${r.ok ? 'OK' : 'NOT OK'}: ${stringify(r.summary, 0)}\n`);
  }
  return r.ok ? 0 : 1;
}

export async function verifyPayout(env: Awaited<ReturnType<typeof cliEnv>>, sig: string) {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const t = await getTx(env, sig);
  if (!t || !t.meta) throw new Error(`transaction ${sig} not found (confirmed)`);
  add('transaction succeeded', t.meta.err === null, t.meta.err === null ? `slot ${t.slot}` : stringify(t.meta.err, 0));
  const keys = keysOf(t);
  const events = decodeEvents(t.meta.logMessages ?? [], env.ids);
  const paid = events.filter((e) => e.name === 'ClaimPaid').map((e) => e.data as { claim: Address; owner: Address; destination: Address; cover: bigint; rule: number; publishTime: bigint });
  const proven = events.find((e) => e.name === 'TouchProven')?.data as { rung: Address; prover: Address; rule: number; publishTime: bigint; postedSlot: bigint; source: Address } | undefined;
  add('prove_touch paid claims', paid.length > 0 && Boolean(proven), `${paid.length} ClaimPaid event(s), prover ${proven?.prover ?? '?'}`);
  if (!proven || !paid.length) return { ok: false, checks, summary: { signature: sig } };

  // the cited price account (prove_touch account #5) and where its signed print came from
  const prove = t.transaction.message.instructions.find((ix) => keys[Number(ix.programIdIndex)] === env.ids.claims);
  const priceA = prove ? keys[Number(prove.accounts[5])] : proven.source;
  let post = findPost(t);
  let postSig = post ? sig : undefined;
  if (!post || post.priceUpdate !== priceA) {
    post = undefined;
    const hist = await env.chain.rpc.getSignaturesForAddress(priceA as Address, { before: sig as Signature, limit: 50 }).send();
    for (const h of hist) {
      if (BigInt(h.slot) !== proven.postedSlot) continue;
      const pt = await getTx(env, h.signature);
      const p = pt && findPost(pt);
      if (p && p.priceUpdate === priceA) {
        post = p;
        postSig = h.signature;
        break;
      }
    }
  }
  add('signed print found', Boolean(post), post ? (postSig === sig ? 'post_update_atomic in the payout transaction' : `post ${postSig} at slot ${proven.postedSlot} into ${priceA}`) : `no post into ${priceA} at slot ${proven.postedSlot} (a cited push account?)`);
  if (!post) return { ok: false, checks, summary: { signature: sig } };

  const msg = parsePriceFeedMessage(post.message);
  const parts = splitVaa(post.vaa);
  // signatures against the guardian set the VAA names, read from chain
  const wormhole = post.receiver === PYTH_RECEIVER_CORE ? PYTH_WORMHOLE_CORE : PYTH_WORMHOLE_PRO;
  const gsAddr = await guardianSetAddress(wormhole, parts.guardianSetIndex);
  const [gsAcc] = await env.chain.getAccounts([gsAddr]);
  const gs = gsAcc.exists ? decodeGuardianSet(gsAcc.data) : undefined;
  const digest = vaaDigest(parts.body);
  let valid = 0;
  const signers: string[] = [];
  for (const s of parts.signatures) {
    const pub = recover(digest, s.sig);
    const k = gs?.keys[s.index];
    if (pub && k && eq(ethAddress(pub), k)) {
      valid++;
      signers.push(bytesToHex(k));
    }
  }
  const quorum = gs ? Math.floor(gs.keys.length / 2) + 1 : Infinity;
  const routerSet = parts.guardianSetIndex === 1;
  add(
    'guardian signatures',
    valid >= quorum && valid === parts.signatures.length,
    `${valid}/${parts.signatures.length} recovered against guardian set ${parts.guardianSetIndex} (${gs?.keys.length ?? '?'} keys, quorum ${quorum}) at ${gsAddr} — ${routerSet ? 'the Pyth Pro router set' : 'NOT the Pyth routers: the localnet oracle’s own guardian set'}`,
  );
  const res = await verifyWasm(post.vaa, encodeMerklePriceUpdate({ message: post.message, proof: post.proof }));
  if (res) {
    const ok = Boolean(res.ok);
    add('WASM verifier (spike decoder, Pyth router set only)', routerSet ? ok : !ok, routerSet ? `${ok ? 'accepts' : 'REJECTS'}: ${String(res.detail ?? '')}`.slice(0, 200) : `rejects a non-router signer set, as it must: ${String(res.detail ?? '')}`.slice(0, 200));
  }
  const root = parts.body.slice(51 + 17, 51 + 37);
  add('Merkle path', eq(merkleRoot(post.message, post.proof), root), `${post.proof.length} levels to root ${bytesToHex(root)}`);
  add('print as proven', msg.publishTime === proven.publishTime, `publish_time ${msg.publishTime}, price ${Number(msg.price) * 10 ** msg.exponent}, conf ${Number(msg.conf) * 10 ** msg.exponent}`);

  // the rung's frozen terms and each paid claim
  const [rungAcc] = await env.chain.getAccounts([proven.rung]);
  const rung = rungsGen.getRungDecoder().decode(rungAcc.data);
  add('feed', bytesToHex(Uint8Array.from(rung.terms.pythFeedId)) === msg.feedId, `message feed ${msg.feedId.slice(0, 16)}… = rung's frozen feed`);
  // exact: price·10^(e+8) against barrier_e8 (airbag_guard::pyth::is_through with conf_k = 0; equality counts)
  const sh = msg.exponent + 8;
  const [lhs, rhs] = sh >= 0 ? [msg.price * 10n ** BigInt(sh), rung.barrierE8] : [msg.price, rung.barrierE8 * 10n ** BigInt(-sh)];
  const spotE8 = sh >= 0 ? lhs : msg.price / 10n ** BigInt(-sh);
  const through = rung.direction === 0 ? lhs <= rhs : lhs >= rhs;
  add('touch', through, `${rung.direction === 0 ? 'down' : 'up'} barrier ${Number(rung.barrierE8) / 1e8}, print ${Number(spotE8) / 1e8}`);
  if (proven.rule === 0) add('confidence (rule a)', msg.conf * 10_000n <= rung.terms.maxConfBpsSingle * msg.price, `conf ${((Number(msg.conf) / Number(msg.price)) * 10_000).toFixed(2)} bps ≤ ${rung.terms.maxConfBpsSingle} bps`);
  add('inside the window', msg.publishTime <= rung.endTs, `publish ${msg.publishTime} ≤ T ${rung.endTs}`);
  const claimAccs = await env.chain.getAccounts(paid.map((p) => p.claim));
  const pre = new Map((t.meta.preTokenBalances ?? []).map((b) => [Number(b.accountIndex), BigInt(b.uiTokenAmount.amount)]));
  for (const [i, p] of paid.entries()) {
    const c = claimsGen.getClaimDecoder().decode(claimAccs[i].data);
    add(`claim ${p.claim.slice(0, 8)}… armed`, c.t0 + rung.terms.armDelayS <= msg.publishTime, `t0 ${c.t0} + ${rung.terms.armDelayS} s ≤ ${msg.publishTime}`);
    const di = keys.indexOf(p.destination);
    const post_ = (t.meta.postTokenBalances ?? []).find((b) => Number(b.accountIndex) === di);
    const delta = post_ ? BigInt(post_.uiTokenAmount.amount) - (pre.get(di) ?? 0n) : undefined;
    add(`claim ${p.claim.slice(0, 8)}… paid to its owner`, delta === p.cover && c.owner === p.owner, `${p.destination} +${delta === undefined ? '?' : Number(delta) / 1e6} USDC (cover ${Number(p.cover) / 1e6}), owner ${p.owner}`);
  }
  const ok = checks.every((c) => c.ok);
  return {
    ok,
    checks,
    summary: {
      signature: sig,
      rung: proven.rung,
      rule: proven.rule === 0 ? 'a' : proven.rule === 1 ? 'b' : 'c',
      paid: paid.map((p) => ({ claim: p.claim, owner: p.owner, cover: p.cover })),
      print: { publishTime: msg.publishTime, price: Number(msg.price) * 10 ** msg.exponent, guardianSet: parts.guardianSetIndex, signers: valid, signerSet: routerSet ? 'pyth-pro-routers' : 'localnet-oracle' },
      // Kit returns u64/i64 JSON numbers as bigint
      blockTime: t.blockTime === null ? null : Number(t.blockTime),
      printToBlockS: t.blockTime === null ? null : Number(t.blockTime) - Number(msg.publishTime),
      cu: t.meta.computeUnitsConsumed === undefined ? undefined : Number(t.meta.computeUnitsConsumed),
    },
  };
}
