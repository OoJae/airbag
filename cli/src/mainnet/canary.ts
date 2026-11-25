/**
 * `airbag mainnet canary checklist|report` (docs/MAINNET.md "Canary"): the team-only full
 * cycle on mainnet with $50 seeds before public sales open. Read-only: these commands
 * never send; the canary's transactions are the keepers', `airbag buy` and `airbag prove`.
 *
 * The cycle, in order (each item is checked against the chain by `report`):
 *  1. buy: team wallets buy small claims on the canary rungs (seed ≤ `--max-seed`, $50);
 *  2. touch or no touch: the rung runs to its end;
 *  3. prove_touch by a DIFFERENT wallet: at least one claim is Paid by a transaction
 *     whose fee payer is not the claim's owner (a stranger's proof);
 *  4. settle by fixing: every canary rung is settled by the 5-checkpoint median
 *     (settle mode 1), not by the 72 h fallback;
 *  5. collect: the vault holds no YES/NO of a canary rung and its inventory shows USDC
 *     collected;
 *  6. reconcile: the reserve equals deposits − withdrawals − seeds + collected + loadings
 *     − payouts + the reserve's share of swept fees, to the cent; the canary's P&L per rung;
 *  7. a DAO fee receipt: a canary buy whose transaction credited the pm-AMM DAO's USDC
 *     account.
 * Every canary claim must be terminal (Paid, Expired or Sold). An Expired claim (the
 * no-touch path) is recommended, not required.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Address } from '@solana/kit';
import { PM_AMM_PROTOCOL_DAO, USDC_MINT, type AirbagContext, ata, claims as claimsGen, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import { type RpcChain, LAYOUT } from '@airbag/archivist-prover/kit';

import { REPO } from '../util/paths.js';

export const CANARY_MAX_SEED_USD = 100;
export const CENT = 10_000n; // base units of USDC in one cent
const STATUS = ['Open', 'Paid', 'Expired', 'Sold'] as const;

/** `caps::fee_split`: the reserve keeps what the bounty (25 %), captains (15 %) and treasury (20 %) floors leave. */
export function feeReserveShare(amount: bigint): bigint {
  const bps = (a: bigint, b: bigint) => (a * b) / 10_000n;
  return amount - bps(amount, 2_500n) - bps(amount, 1_500n) - bps(amount, 2_000n);
}

export interface ReserveBooks {
  teamDeposits: bigint;
  teamWithdrawals: bigint;
  totalSeeded: bigint;
  totalCollected: bigint;
  totalPremiums: bigint;
  totalPaid: bigint;
  feesSwept: bigint;
}

/** The reserve the vault's lifetime books imply, and how far the token balance is from it. */
export function reconcileReserve(b: ReserveBooks, reserveBalance: bigint) {
  const feesToReserve = feeReserveShare(b.feesSwept);
  const expected = b.teamDeposits - b.teamWithdrawals - b.totalSeeded + b.totalCollected + b.totalPremiums - b.totalPaid + feesToReserve;
  const diff = reserveBalance - expected;
  const pnl = reserveBalance - (b.teamDeposits - b.teamWithdrawals);
  // fee_split floors per sweep, so the share of the summed sweeps can differ by ≤ 3 base units per sweep
  return { expected, actual: reserveBalance, diff, withinCent: diff >= -CENT && diff <= CENT, feesToReserve, pnlVsDeposits: pnl };
}

export interface CanaryItem {
  id: string;
  step: string;
  ok: boolean | null;
  detail: string;
  how?: string;
}

const usd = (b: bigint) => `$${(Number(b) / 1e6).toFixed(2)}`;

interface TxView {
  feePayer: string;
  logs: string[];
  daoDelta: bigint;
}

async function txView(chain: RpcChain, signature: string): Promise<TxView | undefined> {
  const t = (await chain.rpc.getTransaction(signature as never, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }).send()) as unknown as {
    transaction: { message: { accountKeys: string[] } };
    meta: { logMessages?: string[]; preTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[]; postTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[] } | null;
  } | null;
  if (!t || !t.meta) return undefined;
  const bal = (xs: typeof t.meta.preTokenBalances) => (xs ?? []).filter((x) => x.owner === PM_AMM_PROTOCOL_DAO && x.mint === USDC_MINT).reduce((a, x) => a + BigInt(x.uiTokenAmount.amount), 0n);
  return { feePayer: t.transaction.message.accountKeys[0], logs: t.meta.logMessages ?? [], daoDelta: bal(t.meta.postTokenBalances) - bal(t.meta.preTokenBalances) };
}

/** Signatures that touched `addr`, oldest first (a claim has a handful). */
async function signaturesOf(chain: RpcChain, addr: Address): Promise<string[]> {
  const r = (await chain.rpc.getSignaturesForAddress(addr, { limit: 50, commitment: 'confirmed' }).send()) as unknown as { signature: string; err: unknown }[];
  return r.filter((x) => !x.err).map((x) => x.signature).reverse();
}

export interface CanaryReportOptions {
  chain: RpcChain;
  ctx: AirbagContext;
  maxSeed: bigint;
  /** Only rungs created at or after this time (unix s). */
  since?: bigint;
  /** Look up the proving and buying transactions (getSignaturesForAddress + getTransaction). */
  transactions: boolean;
}

export async function canaryReport(o: CanaryReportOptions) {
  const { chain, ctx } = o;
  const k = ctx.keys;
  const [cfgI, vaultI, reserveI] = await chain.getAccounts([k.config, k.vault, k.reserve]);
  if (!cfgI.exists || !vaultI.exists) throw new Error('the deployment is not bootstrapped (no Config or Vault): `airbag mainnet bootstrap` first');
  const cfg = rungsGen.getConfigDecoder().decode(cfgI.data);
  const v = vaultGen.getVaultDecoder().decode(vaultI.data);
  const reserve = reserveI.exists ? new DataView(reserveI.data.buffer, reserveI.data.byteOffset).getBigUint64(64, true) : 0n;

  const [rungAccs, invAccs, claimAccs] = await Promise.all([
    chain.getProgramAccounts(ctx.ids.rungs, [{ memcmp: { offset: 0, bytes: LAYOUT.rung.disc } }]),
    chain.getProgramAccounts(ctx.ids.vault, [{ memcmp: { offset: 0, bytes: LAYOUT.inventory.disc } }]),
    chain.getProgramAccounts(ctx.ids.claims, [{ memcmp: { offset: 0, bytes: LAYOUT.claim.disc } }]),
  ]);
  const invByRung = new Map(invAccs.map((a) => {
    const inv = vaultGen.getRungInventoryDecoder().decode(a.data);
    return [inv.rung as string, inv];
  }));
  const rungs = rungAccs
    .map((a) => ({ address: a.address, r: rungsGen.getRungDecoder().decode(a.data), inv: invByRung.get(a.address) }))
    .filter((x) => x.inv && x.inv.seeded > 0n && x.inv.seeded <= o.maxSeed && (o.since === undefined || x.r.createdAt >= o.since));
  const canarySet = new Set<string>(rungs.map((x) => x.address));
  const claims = claimAccs.map((a) => ({ address: a.address, c: claimsGen.getClaimDecoder().decode(a.data) })).filter((x) => canarySet.has(x.c.rung));

  // vault YES/NO left per rung (collect done when both are empty or closed)
  const leftovers = await chain.getAccounts((await Promise.all(rungs.flatMap((x) => [ata(k.vaultAuthority, x.r.yesMint), ata(k.vaultAuthority, x.r.noMint)]))) as Address[]);
  const tokenAmount = (a: { exists: boolean; data: Uint8Array }) => (a.exists && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n);

  const rungRows = rungs.map((x, i) => {
    const cs = claims.filter((c) => c.c.rung === x.address);
    const loading = cs.reduce((a, c) => a + c.c.loading, 0n);
    const paid = cs.filter((c) => c.c.status === 1).reduce((a, c) => a + c.c.cover, 0n);
    const yesLeft = tokenAmount(leftovers[2 * i]);
    const noLeft = tokenAmount(leftovers[2 * i + 1]);
    const collected = x.inv!.usdcCollected;
    return {
      rung: x.address,
      asset: ['SOL', 'BTC', 'ETH', '?'][x.r.asset],
      direction: x.r.direction === 0 ? 'down' : 'up',
      end: new Date(Number(x.r.endTs) * 1000).toISOString(),
      settled: x.r.status === 2,
      outcome: ['none', 'YES (touched at the fixing)', 'NO'][x.r.outcome] ?? String(x.r.outcome),
      settleMode: ['none', 'median of 5 checkpoints', 'fallback median', 'fallback first print'][x.r.settleMode] ?? String(x.r.settleMode),
      seeded: usd(x.inv!.seeded),
      collected: usd(collected),
      vaultYesLeft: yesLeft,
      vaultNoLeft: noLeft,
      collectDone: x.r.status === 2 && yesLeft === 0n && noLeft === 0n && collected > 0n,
      claims: cs.length,
      loadings: usd(loading),
      payouts: usd(paid),
      pnl: usd(collected - x.inv!.seeded + loading - paid),
      pnlBase: collected - x.inv!.seeded + loading - paid,
    };
  });

  // the proving and buying transactions
  const claimRows: { claim: Address; owner: Address; rung: Address; cover: string; premium: string; status: string; prover?: string; proverIsStranger?: boolean; buySignature?: string; proveSignature?: string; daoFee?: string }[] = [];
  let daoReceipt: { signature: string; amount: string } | undefined;
  for (const x of claims) {
    const row: (typeof claimRows)[number] = { claim: x.address, owner: x.c.owner, rung: x.c.rung, cover: usd(x.c.cover), premium: usd(x.c.premium), status: STATUS[x.c.status] ?? String(x.c.status) };
    if (o.transactions) {
      for (const s of await signaturesOf(chain, x.address)) {
        const t = await txView(chain, s);
        if (!t) continue;
        if (t.logs.some((l) => /Instruction: BuyClaim/.test(l))) {
          row.buySignature = s;
          if (t.daoDelta > 0n) {
            row.daoFee = usd(t.daoDelta);
            daoReceipt ??= { signature: s, amount: `${t.daoDelta} base units (${usd(t.daoDelta)})` };
          }
        }
        if (t.logs.some((l) => /Instruction: ProveTouch/.test(l)) && x.c.status === 1) {
          row.proveSignature = s;
          row.prover = t.feePayer;
          row.proverIsStranger = t.feePayer !== x.c.owner;
        }
      }
    }
    claimRows.push(row);
  }

  const rec = reconcileReserve(
    { teamDeposits: v.teamDeposits, teamWithdrawals: v.teamWithdrawals, totalSeeded: v.totalSeeded, totalCollected: v.totalCollected, totalPremiums: v.totalPremiums, totalPaid: v.totalPaid, feesSwept: v.feesSwept },
    reserve,
  );
  const open = claims.filter((c) => c.c.status === 0);
  const strangerProof = claimRows.find((c) => c.proverIsStranger);
  const items: CanaryItem[] = [
    { id: 'rungs', step: 'canary rungs exist (seed ≤ max-seed)', ok: rungs.length > 0, detail: `${rungs.length} rung(s)`, how: 'factory with keepers/rung-factory/config/mainnet-canary.json, sales opened for the canary window (`airbag mainnet sales open --canary`)' },
    { id: 'buy', step: '1. team buys', ok: claims.length > 0, detail: `${claims.length} claim(s) on canary rungs`, how: 'AIRBAG_CLUSTER=mainnet node cli/dist/main.js buy --rung <R> --cover 5 --keypair <team wallet> --i-understand-real-funds' },
    { id: 'terminal', step: '2. every canary claim is terminal (touch → Paid, no touch → Expired)', ok: claims.length > 0 && open.length === 0, detail: `${open.length} still open; ${claims.filter((c) => c.c.status === 2).length} expired; ${claims.filter((c) => c.c.status === 1).length} paid; ${claims.filter((c) => c.c.status === 3).length} sold` },
    { id: 'stranger-proof', step: '3. prove_touch by a different wallet', ok: o.transactions ? Boolean(strangerProof) : null, detail: strangerProof ? `claim ${strangerProof.claim} paid by ${strangerProof.proveSignature} (fee payer ${strangerProof.prover} ≠ owner ${strangerProof.owner})` : o.transactions ? 'no Paid claim proven by a non-owner yet (no touch this round? run another round)' : 'not checked (--no-tx)', how: 'a non-owner wallet: AIRBAG_CLUSTER=mainnet node cli/dist/main.js prove --keypair <other wallet> --i-understand-real-funds (or the archivist-prover); then `airbag verify <signature>`' },
    { id: 'settled', step: '4. settled by the fixing (median of 5 checkpoints)', ok: rungs.length > 0 && rungRows.every((r) => r.settled && r.settleMode === 'median of 5 checkpoints'), detail: rungRows.map((r) => `${r.asset} ${r.direction}: ${r.settled ? r.settleMode : 'not settled'}`).join('; ') },
    { id: 'collected', step: '5. collected (no YES/NO left in the vault, USDC back in the reserve)', ok: rungs.length > 0 && rungRows.every((r) => r.collectDone), detail: rungRows.map((r) => `${r.asset} ${r.direction}: ${r.collectDone ? `collected ${r.collected}` : `YES ${r.vaultYesLeft} / NO ${r.vaultNoLeft} left`}`).join('; ') },
    { id: 'reconcile', step: '6. vault P&L reconciles to the cent', ok: rec.withinCent, detail: `reserve ${usd(rec.actual)} vs books ${usd(rec.expected)} (diff ${rec.diff} base units); P&L vs deposits ${usd(rec.pnlVsDeposits)}; canary rungs ${usd(rungRows.reduce((a, r) => a + r.pnlBase, 0n))}` },
    { id: 'dao-fee', step: '7. a DAO fee receipt is visible', ok: o.transactions ? Boolean(daoReceipt) : null, detail: daoReceipt ? `${daoReceipt.signature}: the pm-AMM DAO USDC account received ${daoReceipt.amount}` : o.transactions ? 'no canary buy credited the DAO account' : 'not checked (--no-tx)' },
    { id: 'expired-path', step: '(recommended) a no-touch claim expired', ok: claims.some((c) => c.c.status === 2) ? true : null, detail: claims.some((c) => c.c.status === 2) ? 'yes' : 'none yet (expire_batch runs at T + 1 h grace)' },
    { id: 'paused-after', step: 'sales paused again after the canary', ok: cfg.salesPaused ? true : null, detail: cfg.salesPaused ? 'Config.sales_paused = true' : 'sales are OPEN: close them (`airbag mainnet sales close`) unless the canary is still running' },
  ];
  const required = items.filter((x) => !['expired-path', 'paused-after'].includes(x.id));
  const passed = required.every((x) => x.ok === true);
  return {
    passed,
    items,
    rungs: rungRows.map(({ pnlBase: _p, ...r }) => r),
    claims: claimRows,
    vault: {
      reserve: usd(reserve),
      books: { teamDeposits: usd(v.teamDeposits), teamWithdrawals: usd(v.teamWithdrawals), seeded: usd(v.totalSeeded), collected: usd(v.totalCollected), loadings: usd(v.totalPremiums), payouts: usd(v.totalPaid), feesSwept: usd(v.feesSwept), feesToReserve: usd(rec.feesToReserve), lockedTotal: usd(v.lockedTotal), openClaims: Number(v.openClaims) },
      reconcile: { expected: rec.expected, actual: rec.actual, diffBaseUnits: rec.diff, withinCent: rec.withinCent, pnlVsDeposits: usd(rec.pnlVsDeposits) },
    },
    config: { salesPaused: cfg.salesPaused, activeTablesVersion: cfg.activeTablesVersion },
  };
}

/** The checklist: the steps in order, each with its live state where the chain can tell. */
export function canaryChecklist(state: { tablesActive: boolean; volFresh: Record<string, boolean>; deposit: bigint; salesPaused?: boolean; upgradeAuthorityMoved: boolean; approvalCanary: boolean }) {
  const s = (b: boolean) => (b ? 'done' : 'todo');
  return [
    { n: 0, step: 'Owner approval with scope "canary" in the manifest (docs/MAINNET.md "Owner gates")', state: s(state.approvalCanary) },
    { n: 1, step: 'Upgrade authority of all three programs moved to the Squads upgrade vault', state: s(state.upgradeAuthorityMoved) },
    { n: 2, step: 'Tables v1 active and the sampler fresh for BTC and SOL (`airbag mainnet status`)', state: s(state.tablesActive && Object.values(state.volFresh).every(Boolean)) },
    { n: 3, step: `Team deposit in the reserve (≥ $500 for the canary)`, state: s(state.deposit >= 500_000_000n) },
    { n: 4, step: 'Keepers up on mainnet: archivist-prover run, rung-factory run --schedule keepers/rung-factory/config/mainnet-canary.json (AIRBAG_CLUSTER=mainnet, --i-understand-real-funds, HERMES_API_KEY)', state: 'operator' },
    { n: 5, step: 'Indexer up (team wallets in AIRBAG_TEAM_WALLETS); dashboards and alarms watching (docs/MAINNET.md "Go-live")', state: 'operator' },
    { n: 6, step: 'Open sales for the canary window: `airbag mainnet sales open --canary` (the public app still says not deployed)', state: state.salesPaused === false ? 'open' : 'todo' },
    { n: 7, step: 'Team wallet A buys $5 claims on the canary rungs: `airbag buy --rung R --cover 5` (AIRBAG_CLUSTER=mainnet, --i-understand-real-funds)', state: 'operator' },
    { n: 8, step: 'Touch: wallet B (not A) proves it: `airbag prove --keypair B` (or the archivist); then `airbag verify <signature>` passes. No touch: wait for T + 1 h, the archivist expires it', state: 'operator' },
    { n: 9, step: 'Settlement by the fixing at T + ~11 min (5 checkpoints + 10-minute challenge), then the factory collects', state: 'operator' },
    { n: 10, step: 'Close sales: `airbag mainnet sales close` (guardian); stop the canary schedule once its rungs are collected', state: state.salesPaused === true ? 'closed' : 'todo' },
    { n: 11, step: '`airbag mainnet canary report --write`: every required item ok (reconcile to the cent, DAO fee receipt, stranger proof)', state: 'operator' },
    { n: 12, step: 'Go/no-go with the owner; then deposit the rest (`airbag mainnet deposit --usd 7500`) and start the launch schedule', state: 'operator' },
  ];
}

export function writeCanaryReport(dir: string, report: unknown): string {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(f, JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1) + '\n');
  return relative(REPO, f);
}
