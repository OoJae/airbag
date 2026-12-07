// The weekly metrics post: GET /v1/metrics/weekly from an indexer, rendered as short markdown.
//
//   node scripts/weekly-post.ts                               the 7 days to now, devnet API
//   node scripts/weekly-post.ts --end 2026-12-08 --days 7     the week ending 8 Dec 00:00 UTC
//   node scripts/weekly-post.ts --base http://127.0.0.1:8787  a local indexer
//   node scripts/weekly-post.ts --file metrics.json           render a saved answer (no request)
//
// Read-only (one GET). The labels are part of the post on purpose: on devnet the amounts are the test
// token dUSDC and no real users are claimed.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { WeeklyMetrics } from '../src/weekly.js';

export const DEFAULT_BASE = 'https://airbag-beta.vercel.app/api';

const usd = (base: number | null | undefined) =>
  base === null || base === undefined ? '—' : `$${(base / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const secs = (s: number | null) => (s === null ? '—' : `${s} s`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function renderWeeklyPost(m: WeeklyMetrics): string {
  const testMoney = m.cluster !== 'mainnet';
  const unit = testMoney ? ' (dUSDC)' : '';
  const c = m.claims;
  const p = m.payouts;
  const lines = [
    `# Airbag weekly: ${day(m.period.from)} to ${day(m.period.to - 1)}${testMoney ? ` (${m.cluster})` : ''}`,
    '',
    testMoney
      ? `> ${m.cluster[0]!.toUpperCase()}${m.cluster.slice(1)} test deployment. Amounts are dUSDC, a test token: no real money. No real users are claimed. "Team" is the ${plural(m.teamWalletsConfigured, 'configured team wallet')}; "outside" is every other wallet, which on ${m.cluster} includes testers.`
      : `> "Team" is the ${plural(m.teamWalletsConfigured, 'configured team wallet')}; "outside" is every other wallet.`,
    '',
    `- **Claims:** ${c.claims} bought (outside ${c.outside.claims}, team ${c.team.claims}): ${usd(c.cover)} of cover for ${usd(c.premiums)} in premiums${unit}, of which ${usd(c.loadings)} in loadings to the reserve.`,
    `- **Payouts:** ${plural(p.count, 'claim')} paid, ${usd(p.cover)} of cover (outside ${p.toOutside}, team ${p.toTeam}). Print to payout: p50 ${secs(p.latencyS.p50)}, p90 ${secs(p.latencyS.p90)}, max ${secs(p.latencyS.max)}. ${plural(p.proofs, 'proof')} accepted.`,
    `- **Resolved:** ${m.resolved.paid} paid, ${m.resolved.expired} expired, ${m.resolved.sold} sold back (for ${usd(m.resolved.soldFor)}).`,
    `- **Fees:** DAO receipts ${usd(m.fees.daoReceipts)} (the pm-AMM's DAO cut on fee-paying swaps of our markets); creator fees ${usd(m.fees.creator)}.`,
    `- **pm-AMM:** ${plural(m.pmAmm.feePayingSwaps, 'fee-paying swap')}, ${usd(m.pmAmm.feePayingVolumeUsdc)} of volume (outside ${m.pmAmm.outside.swaps}, team ${m.pmAmm.team.swaps}).`,
    `- **Wallets:** ${m.wallets.outside} outside, ${m.wallets.team} team (bought a claim or swapped with a fee).`,
    `- **Settlements:** ${plural(m.settlements.rungsSettled, 'rung')} settled (${m.settlements.rungsClosedBeyond} closed beyond the level), ${plural(m.settlements.fixingsSettled, 'fixing')} settled.`,
    `- **Rungs and re-anchors:** ${m.rungs.created} rungs created (${m.rungs.ladder} ladder, ${m.rungs.cover} cover); ${plural(m.reanchors.count, 're-anchor')}.`,
    `- **Vault:** reserve ${usd(m.vault.reserveStart)} → ${usd(m.vault.reserveEnd)}; open cover ${usd(m.vault.openCoverEnd)} at the end.`,
    '',
    `Period ${stamp(m.period.from)} to ${stamp(m.period.to)}. Source: \`GET /v1/metrics/weekly\` on the Airbag indexer; every payout can be re-checked on the Verify page.`,
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: { base: { type: 'string', default: DEFAULT_BASE }, end: { type: 'string' }, days: { type: 'string', default: '7' }, file: { type: 'string' } },
  });
  let m: WeeklyMetrics;
  if (values.file) m = JSON.parse(readFileSync(values.file, 'utf8')) as WeeklyMetrics;
  else {
    const qs = new URLSearchParams({ days: values.days! });
    if (values.end) qs.set('end', values.end);
    const r = await fetch(`${values.base!.replace(/\/$/, '')}/v1/metrics/weekly?${qs}`, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`GET /v1/metrics/weekly: HTTP ${r.status} ${await r.text()}`);
    m = (await r.json()) as WeeklyMetrics;
  }
  process.stdout.write(renderWeeklyPost(m));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
