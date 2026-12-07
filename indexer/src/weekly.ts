/**
 * `GET /v1/metrics/weekly?end=&days=`: one period's traction, for the weekly post
 * (scripts/weekly-post.ts renders it as markdown). Everything comes from the derived tables; every
 * wallet count is split into team (the configured `team_wallets`) and outside, and amounts are USDC
 * base units (on devnet: the test token dUSDC, no real money).
 */
import type { QueryContext } from './queries.js';
import { walletClassSql } from './queries.js';

export const WEEKLY_MAX_DAYS = 31;

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

interface ClassSums {
  claims: number;
  cover: number;
  premiums: number;
  loadings: number;
  wallets: number;
}

const zero = (): ClassSums => ({ claims: 0, cover: 0, premiums: 0, loadings: 0, wallets: 0 });

/** The period's numbers; `to` is exclusive. */
export function weeklyMetrics(q: QueryContext, o: { end: number; days: number; cluster: string }) {
  const s = q.store;
  const to = o.end;
  const from = to - o.days * 86_400;
  const win = [from, to] as const;

  const bought = s.all<{ wallet_class: string; claims: number; cover: number; premiums: number; loadings: number; wallets: number }>(
    `SELECT wallet_class, COUNT(*) AS claims, COALESCE(SUM(cover), 0) AS cover, COALESCE(SUM(premium), 0) AS premiums,
            COALESCE(SUM(loading), 0) AS loadings, COUNT(DISTINCT owner) AS wallets
       FROM claims_v WHERE buy_sig IS NOT NULL AND buy_time >= ? AND buy_time < ? GROUP BY wallet_class`,
    ...win,
  );
  const byClass = { team: zero(), outside: zero() };
  for (const b of bought) byClass[b.wallet_class === 'team' ? 'team' : 'outside'] = { claims: b.claims, cover: b.cover, premiums: b.premiums, loadings: b.loadings, wallets: b.wallets };
  const total = {
    claims: byClass.team.claims + byClass.outside.claims,
    cover: byClass.team.cover + byClass.outside.cover,
    premiums: byClass.team.premiums + byClass.outside.premiums,
    loadings: byClass.team.loadings + byClass.outside.loadings,
    wallets: byClass.team.wallets + byClass.outside.wallets,
  };

  const resolved = s.get<{ paid: number; expired: number; sold: number; sold_for: number }>(
    `SELECT COALESCE(SUM(CASE WHEN paid_time >= ? AND paid_time < ? THEN 1 ELSE 0 END), 0) AS paid,
            COALESCE(SUM(CASE WHEN expired_time >= ? AND expired_time < ? THEN 1 ELSE 0 END), 0) AS expired,
            COALESCE(SUM(CASE WHEN sold_time >= ? AND sold_time < ? THEN 1 ELSE 0 END), 0) AS sold,
            COALESCE(SUM(CASE WHEN sold_time >= ? AND sold_time < ? THEN sold_for ELSE 0 END), 0) AS sold_for
       FROM claims`,
    ...win,
    ...win,
    ...win,
    ...win,
  )!;

  const pays = s.all<{ cover: number; latency_s: number | null; team: number }>(
    `SELECT p.cover, p.latency_s, CASE WHEN t.address IS NULL THEN 0 ELSE 1 END AS team
       FROM payouts p LEFT JOIN team_wallets t ON t.address = p.owner WHERE p.block_time >= ? AND p.block_time < ?`,
    ...win,
  );
  const lat = pays
    .map((p) => p.latency_s)
    .filter((x): x is number => x !== null)
    .sort((a, b) => a - b);

  const fees = Object.fromEntries(
    s
      .all<{ kind: string; amount: number; n: number }>('SELECT kind, COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM fee_flows WHERE block_time >= ? AND block_time < ? GROUP BY kind ORDER BY kind', ...win)
      .map((f) => [f.kind, { amount: f.amount, count: f.n }]),
  ) as Record<string, { amount: number; count: number }>;

  const rungs = s.get<{ created: number; created_ladder: number; settled: number; settled_beyond: number }>(
    `SELECT COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END), 0) AS created,
            COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? AND class = 1 THEN 1 ELSE 0 END), 0) AS created_ladder,
            COALESCE(SUM(CASE WHEN settled_at >= ? AND settled_at < ? THEN 1 ELSE 0 END), 0) AS settled,
            COALESCE(SUM(CASE WHEN settled_at >= ? AND settled_at < ? AND yes_won = 1 THEN 1 ELSE 0 END), 0) AS settled_beyond
       FROM rungs`,
    ...win,
    ...win,
    ...win,
    ...win,
  )!;
  const fixings = s.get<{ n: number }>('SELECT COUNT(*) AS n FROM fixings WHERE settled_at >= ? AND settled_at < ?', ...win)!.n;
  const proofs = s.get<{ n: number }>('SELECT COUNT(*) AS n FROM proofs WHERE block_time >= ? AND block_time < ?', ...win)!.n;
  const reanchors = s.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE program = 'vault' AND name = 'Reanchored' AND block_time >= ? AND block_time < ?", ...win)!.n;
  const reanchorSwaps = s.get<{ n: number }>("SELECT COUNT(*) AS n FROM swaps WHERE context = 'reanchor' AND block_time >= ? AND block_time < ?", ...win)!.n;

  const wc = walletClassSql(q, 'wallet');
  const swaps = s.all<{ wallet_class: string; swaps: number; wallets: number; usdc_volume: number }>(
    `SELECT ${wc} AS wallet_class, COUNT(*) AS swaps, COUNT(DISTINCT wallet) AS wallets, COALESCE(SUM(usdc_volume), 0) AS usdc_volume
       FROM swaps WHERE fee_paying = 1 AND block_time >= ? AND block_time < ? GROUP BY wallet_class`,
    ...win,
  );
  const swapClass = (c: string) => swaps.find((x) => x.wallet_class === c) ?? { swaps: 0, wallets: 0, usdc_volume: 0 };
  // every wallet that bought a claim or swapped with a fee in the period, by class
  const wallets = s.all<{ wallet_class: string; n: number }>(
    `SELECT wallet_class, COUNT(DISTINCT w) AS n FROM (
        SELECT owner AS w, ${walletClassSql(q, 'owner')} AS wallet_class FROM claims WHERE buy_sig IS NOT NULL AND buy_time >= ? AND buy_time < ?
        UNION SELECT wallet AS w, ${wc} AS wallet_class FROM swaps WHERE fee_paying = 1 AND block_time >= ? AND block_time < ?)
      GROUP BY wallet_class`,
    ...win,
    ...win,
  );
  const walletsOf = (c: string) => wallets.find((x) => x.wallet_class === c)?.n ?? 0;

  const reserveAt = (t: number) => s.get<{ reserve_usdc: number | null; locked_total: number | null }>('SELECT reserve_usdc, locked_total FROM vault_snapshots WHERE observed_at <= ? ORDER BY slot DESC LIMIT 1', t) ?? null;
  const vStart = reserveAt(from);
  const vEnd = reserveAt(to);
  const testMoney = o.cluster !== 'mainnet';
  return {
    cluster: o.cluster,
    labels: {
      collateral: testMoney ? 'dUSDC (devnet test token; no real money)' : 'USDC',
      users: testMoney
        ? 'Devnet test deployment: no real users are claimed. Team wallets are the configured team_wallets; "outside" means any other wallet, which on devnet includes testers and the team’s unconfigured keys.'
        : 'Team wallets are the configured team_wallets; every other wallet is counted as outside.',
      amounts: 'USDC base units (6 decimals)',
    },
    period: { from, to, days: o.days },
    teamWalletsConfigured: s.get<{ n: number }>('SELECT COUNT(*) AS n FROM team_wallets')!.n,
    claims: { ...total, team: byClass.team, outside: byClass.outside },
    resolved: { paid: resolved.paid, expired: resolved.expired, sold: resolved.sold, soldFor: resolved.sold_for },
    payouts: {
      count: pays.length,
      cover: pays.reduce((a, p) => a + p.cover, 0),
      toTeam: pays.filter((p) => p.team === 1).length,
      toOutside: pays.filter((p) => p.team === 0).length,
      latencyS: { p50: quantile(lat, 0.5), p90: quantile(lat, 0.9), max: lat.at(-1) ?? null, n: lat.length },
      proofs,
    },
    fees: {
      /** The pm-AMM's DAO cut on fee-paying swaps of our markets (the DAO's receipts). */
      daoReceipts: fees.pm_dao?.amount ?? 0,
      creator: fees.pm_creator?.amount ?? 0,
      byKind: fees,
    },
    pmAmm: {
      feePayingSwaps: swaps.reduce((a, x) => a + x.swaps, 0),
      feePayingVolumeUsdc: swaps.reduce((a, x) => a + x.usdc_volume, 0),
      outside: swapClass('outside'),
      team: swapClass('team'),
    },
    wallets: { outside: walletsOf('outside'), team: walletsOf('team'), protocol: walletsOf('protocol') },
    settlements: { rungsSettled: rungs.settled, rungsClosedBeyond: rungs.settled_beyond, fixingsSettled: fixings },
    rungs: { created: rungs.created, ladder: rungs.created_ladder, cover: rungs.created - rungs.created_ladder },
    reanchors: { count: reanchors, swaps: reanchorSwaps },
    vault: {
      reserveStart: vStart?.reserve_usdc ?? null,
      reserveEnd: vEnd?.reserve_usdc ?? null,
      openCoverEnd: vEnd?.locked_total ?? null,
    },
  };
}

export type WeeklyMetrics = ReturnType<typeof weeklyMetrics>;
