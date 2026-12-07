/** Prometheus text exposition (format 0.0.4) for /metrics. */
import { LATENCY_BUCKETS, type QueryContext, dashboard, latency, status, volume } from './queries.js';
import type { RpcStats } from './rpc.js';

type Labels = Record<string, string | number>;

class Out {
  private lines: string[] = [];
  private seen = new Set<string>();
  metric(name: string, type: 'gauge' | 'counter', help: string, samples: [Labels, number | null][]) {
    if (!this.seen.has(name)) {
      this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      this.seen.add(name);
    }
    for (const [labels, v] of samples) {
      if (v === null || v === undefined || Number.isNaN(v)) continue;
      const l = Object.entries(labels)
        .map(([k, x]) => `${k}="${String(x).replace(/["\\\n]/g, '_')}"`)
        .join(',');
      this.lines.push(`${name}${l ? `{${l}}` : ''} ${Number.isFinite(v) ? v : v > 0 ? '+Inf' : '-Inf'}`);
    }
  }
  histogram(name: string, help: string, buckets: [number, number][], count: number, sum: number) {
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`);
    for (const [le, n] of buckets) this.lines.push(`${name}_bucket{le="${le}"} ${n}`);
    this.lines.push(`${name}_bucket{le="+Inf"} ${count}`, `${name}_sum ${sum}`, `${name}_count ${count}`);
  }
  text() {
    return this.lines.join('\n') + '\n';
  }
}

export function renderMetrics(q: QueryContext, extra: { rpc?: RpcStats | null; cycles?: number; startedAt?: number } = {}): string {
  const o = new Out();
  const st = status(q);
  const d = dashboard(q);
  o.metric('airbag_indexer_up', 'gauge', 'The indexer process is serving.', [[{}, 1]]);
  o.metric('airbag_indexer_chain_slot', 'gauge', 'Last slot reported by the RPC node.', [[{}, st.chainSlot]]);
  o.metric('airbag_indexer_processed_slot', 'gauge', 'Highest slot among processed transactions.', [[{}, st.lastProcessedSlot]]);
  o.metric('airbag_indexer_lag_slots', 'gauge', 'chain_slot − processed_slot (0 when idle: it only moves when our programs transact).', [[{}, st.lagSlots]]);
  o.metric('airbag_indexer_last_cycle_timestamp_seconds', 'gauge', 'Wall time of the last completed ingestion cycle.', [[{}, st.lastCycleAt]]);
  o.metric('airbag_indexer_transactions', 'gauge', 'Raw transactions stored.', [
    [{ result: 'ok' }, st.rawTransactions - st.failedTransactions],
    [{ result: 'failed' }, st.failedTransactions],
  ]);
  o.metric('airbag_indexer_pending_processing', 'gauge', 'Raw transactions not yet derived.', [[{}, st.pendingProcessing]]);
  o.metric('airbag_indexer_fetch_queue', 'gauge', 'Signatures listed but not fetched.', [
    [{ state: 'due' }, st.queue.due],
    [{ state: 'parked' }, st.queue.parked],
  ]);
  o.metric('airbag_indexer_process_errors', 'gauge', 'Transactions parked by a processing error (retried on restart / reindex).', [[{}, st.processErrors.length]]);
  o.metric('airbag_indexer_logs_truncated', 'gauge', 'Transactions whose logs were truncated (events may be missing; the account poller reconciles claims).', [[{}, st.logsTruncated]]);
  if (extra.cycles !== undefined) o.metric('airbag_indexer_cycles_total', 'counter', 'Ingestion cycles since start.', [[{}, extra.cycles]]);
  if (extra.rpc) {
    o.metric('airbag_indexer_rpc_requests_total', 'counter', 'JSON-RPC requests by method.', Object.entries(extra.rpc.requests).map(([m, n]) => [{ method: m }, n]));
    o.metric('airbag_indexer_rpc_errors_total', 'counter', 'JSON-RPC requests that failed after retries, by method.', Object.entries(extra.rpc.errors).map(([m, n]) => [{ method: m }, n]));
    o.metric('airbag_indexer_rpc_retries_total', 'counter', 'JSON-RPC retries.', [[{}, extra.rpc.retries]]);
  }
  // product
  o.metric(
    'airbag_claims',
    'gauge',
    'Claims by status.',
    Object.entries(d.claims.byStatus).map(([s, n]) => [{ status: s }, n as number]),
  );
  o.metric('airbag_cover_sold_usdc_base_units', 'gauge', 'Cover sold, all claims.', [[{}, d.claims.coverSold]]);
  o.metric('airbag_cover_open_usdc_base_units', 'gauge', 'Cover of open claims.', [[{}, d.claims.openCover]]);
  o.metric('airbag_premiums_usdc_base_units', 'gauge', 'Premiums charged.', [[{}, d.claims.premiums]]);
  o.metric('airbag_payouts_usdc_base_units', 'gauge', 'Cover paid on proven touches.', [[{}, d.claims.paidCover]]);
  o.metric('airbag_buyers', 'gauge', 'Distinct buyer wallets.', [
    [{ class: 'outside' }, d.claims.outsideBuyers],
    [{ class: 'team' }, d.claims.teamBuyers],
  ]);
  o.metric('airbag_rungs', 'gauge', 'Rungs by status.', Object.entries(d.rungs.byStatus).map(([s, n]) => [{ status: s }, n]));
  o.metric('airbag_reserve_usdc_base_units', 'gauge', 'Vault reserve balance (last account sweep).', [[{}, d.vault.reserveUsdc]]);
  o.metric('airbag_reserve_locked_usdc_base_units', 'gauge', 'Cover locked against the reserve (Vault.locked_total).', [[{}, d.vault.lockedTotal]]);
  o.metric('airbag_reserve_coverage_ratio', 'gauge', 'reserve / locked_total; alarm below 1 (invariant I1).', [[{}, d.vault.coverage]]);
  o.metric('airbag_reserve_coverage_alarm', 'gauge', '1 when reserve < locked cover.', [[{}, d.vault.coverageAlarm ? 1 : 0]]);
  if (d.vault.reconcile) o.metric('airbag_reserve_unexplained_usdc_base_units', 'gauge', 'Reserve change on chain minus the change explained by indexed events.', [[{}, d.vault.reconcile.unexplained as number]]);
  // pm-AMM traction
  const vol = volume(q).rows as { fee_class: string; wallet_class: string; context: string; airbag_market: number; swaps: number; amount_in: number; usdc_volume: number }[];
  o.metric(
    'airbag_pm_amm_swaps',
    'gauge',
    'pm-AMM swaps by fee class, wallet class and context.',
    vol.map((r) => [{ fee: r.fee_class, wallet: r.wallet_class, context: r.context, airbag_market: r.airbag_market }, r.swaps]),
  );
  o.metric(
    'airbag_pm_amm_amount_in_base_units',
    'gauge',
    'pm-AMM swap input (USDC for USDC-in, outcome tokens otherwise).',
    vol.map((r) => [{ fee: r.fee_class, wallet: r.wallet_class, context: r.context, airbag_market: r.airbag_market }, r.amount_in]),
  );
  o.metric(
    'airbag_pm_amm_usdc_volume_base_units',
    'gauge',
    'pm-AMM USDC volume of fee-paying swaps.',
    vol.filter((r) => r.fee_class === 'fee_paying').map((r) => [{ wallet: r.wallet_class, context: r.context, airbag_market: r.airbag_market }, r.usdc_volume]),
  );
  o.metric('airbag_pm_amm_outside_wallets', 'gauge', 'Distinct outside wallets with a fee-paying pm-AMM swap.', [[{}, d.pmAmm.outside_wallets]]);
  o.metric(
    'airbag_fees_base_units',
    'gauge',
    'Fee flows by kind (pm_dao, pm_creator, creator_forwarded, swept_*, bounty_paid).',
    Object.entries(d.pmAmm.fees).map(([k, v]) => [{ kind: k }, v as number]),
  );
  // payout latency histogram (print publish_time → payout block time)
  const lat = latency(q);
  o.histogram(
    'airbag_payout_latency_seconds',
    'Print publish_time to payout block time.',
    LATENCY_BUCKETS.map((le, i): [number, number] => [le, lat.histogram[i].count]),
    lat.n,
    lat.sum,
  );
  const up = q.store.all<{ label: string; kind: string; n: number; last: number }>('SELECT COALESCE(label, program) AS label, kind, COUNT(*) AS n, MAX(slot) AS last FROM program_upgrades GROUP BY 1, 2');
  o.metric('airbag_program_loader_instructions', 'gauge', 'Loader instructions (Upgrade, ExtendProgram, SetAuthority…) seen on the pm-AMM or our programs.', up.map((u) => [{ program: u.label, kind: u.kind }, u.n]));
  o.metric('airbag_program_last_loader_slot', 'gauge', 'Slot of the latest such instruction.', up.map((u) => [{ program: u.label, kind: u.kind }, u.last]));
  // pricing tables: the version every gate reads now, and a staged roll (0 = none)
  o.metric('airbag_tables_active_version', 'gauge', 'Config.active_tables_version as read by the last account sweep.', [[{}, d.tables.activeVersion]]);
  o.metric('airbag_tables_pending_version', 'gauge', 'Lowest staged Tables version above the active one (0 when none).', [[{}, d.tables.activeVersion === null ? null : (d.tables.pendingVersion ?? 0)]]);
  // the effective ETA (docs/TABLES.md V2.19 S4): a version staged before the first activation stores an earlier one
  const eta = d.tables.pendingEffectiveActivatesAt ?? d.tables.pendingActivatesAt;
  if (eta !== null) o.metric('airbag_tables_pending_activates_at_seconds', 'gauge', 'Unix time the staged version may be activated: max(activates_at, staged_at + timelock_s) once a version is active (the effective ETA).', [[{}, eta]]);
  o.metric('airbag_calibration_brier', 'gauge', 'Brier score of 2·D*·m against realized touches (resolved claims).', [[{}, d.calibration.brier]]);
  o.metric('airbag_calibration_resolved_claims', 'gauge', 'Claims with a realized touch outcome.', [[{}, d.calibration.resolved]]);
  return o.text();
}
