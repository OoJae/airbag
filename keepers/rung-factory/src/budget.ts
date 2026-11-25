/**
 * The per-rung re-anchor budget (docs/QA-p1.md §6.4, §7, §8 item 3).
 *
 * On the localnet a short rung re-anchored about once every 4–10 s, each a
 * post + `reanchor` of 0.38–0.92M CU, and `claim_residuals` (0.5–0.6M CU) restarted
 * the cycle every minute. A volatile rung can therefore spend the factory wallet's SOL
 * without bound, and when another trader moves the pool first the keeper keeps paying
 * for re-pricing attempts that fail. The budget caps, per rung and rolling window:
 * - re-anchoring transactions (post + `reanchor`, a separate post, `claim_residuals`),
 *   failures included;
 * - compute units consumed;
 * - lamports of fees paid (5,000 per signature + the priority fee on the CU limit);
 * and across all rungs, the fees paid in the window (the wallet's guard). On top:
 * - opportunistic steps (pool inside the band, urgency 1) at most every `minIntervalS`;
 * - after consecutive failed re-anchors (lost re-pricing races, slippage), an
 *   exponential back-off before the next attempt.
 * Crashed rungs (urgency 3) get `crashMult` × the per-rung caps, never more of the
 * total: FINDINGS_v2 §1.4 says re-price them first, but not at any price.
 *
 * The ledger is SQLite (`reanchor_spend`), so a restart (or a crash loop) does not
 * reset the window. Fees and CU are what the chain reported for the transaction
 * (`meta.fee`, `computeUnitsConsumed`), else the planned limit and fee if it landed;
 * a refused preflight costs nothing but still counts as an attempt.
 */
import type { Migration, SendOutcome, Store } from '@airbag/archivist-prover/kit';

export interface ReanchorBudgetPolicy {
  enabled: boolean;
  /** Rolling window, seconds of cluster time. */
  windowS: number;
  /** Re-anchoring transactions per rung per window (sent, landed or not). */
  maxTxPerRung: number;
  /** Compute units consumed per rung per window. */
  maxCuPerRung: number;
  /** Fees paid per rung per window (lamports). */
  maxFeeLamportsPerRung: number;
  /** Fees paid by all re-anchoring per window (lamports): the keeper wallet's guard. */
  maxFeeLamportsTotal: number;
  /** Crashed rungs (urgency 3) may use this multiple of the per-rung caps (never of the total). */
  crashMult: number;
  /** Opportunistic steps (pool still inside the band) at most this often per rung. */
  minIntervalS: number;
  /** Back-off after consecutive failed re-anchors: base × 2^(n−1), capped. */
  backoffBaseS: number;
  backoffMaxS: number;
  /** Raise `airbag_alarm{kind="reanchor_budget"}` when a rung has used this share of a cap. */
  alarmFrac: number;
}

/**
 * Defaults. A launch rung (52 h to year-end) re-anchors a few times an hour; 30
 * transactions or 30M CU (about 30 re-anchors) per rung per hour is ample there and
 * stops the localnet's 360–900 per hour. 0.001 SOL per rung and 0.005 SOL in all per
 * hour are 100 and 500 base-fee transactions with two signatures; with priority fees
 * they bind first (at 100,000 µlamports/CU a 1.1M-CU re-anchor pays ≈ 0.00012 SOL).
 * 0.005 SOL/h is at most 0.12 SOL a day, inside the factory's devnet funding (DEVNET.md §1).
 */
export const DEFAULT_REANCHOR_BUDGET: ReanchorBudgetPolicy = {
  enabled: true,
  windowS: 3_600,
  maxTxPerRung: 30,
  maxCuPerRung: 30_000_000,
  maxFeeLamportsPerRung: 1_000_000,
  maxFeeLamportsTotal: 5_000_000,
  crashMult: 2,
  minIntervalS: 20,
  backoffBaseS: 10,
  backoffMaxS: 600,
  alarmFrac: 0.8,
};

export const BUDGET_MIGRATIONS: Migration[] = [
  {
    id: 'factory-002',
    sql: `
      CREATE TABLE IF NOT EXISTS reanchor_spend (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rung TEXT NOT NULL,
        kind TEXT NOT NULL,
        ts INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        landed INTEGER NOT NULL,
        cu INTEGER NOT NULL,
        fee INTEGER NOT NULL,
        signature TEXT
      );
      CREATE INDEX IF NOT EXISTS reanchor_spend_rung_ts ON reanchor_spend(rung, ts);
      CREATE INDEX IF NOT EXISTS reanchor_spend_ts ON reanchor_spend(ts);
    `,
  },
];

export interface RungSpend {
  tx: number;
  cu: number;
  fee: number;
  failures: number;
  /** Failed re-anchors since the last success (newest first). */
  consecutiveFailures: number;
  lastTs: number | null;
  lastFailTs: number | null;
}

export type BudgetDenial = 'tx' | 'cu' | 'fee' | 'total' | 'interval' | 'backoff';

export type BudgetVerdict = { ok: true; used: Record<'tx' | 'cu' | 'fee', number> } | { ok: false; reason: BudgetDenial; detail: string; used: Record<'tx' | 'cu' | 'fee', number> };

/** What the next transaction would cost (its CU limit and its fee if it lands). */
export interface SpendEstimate {
  cu: number;
  fee: number;
}

export class ReanchorBudget {
  constructor(
    private readonly store: Store,
    readonly policy: ReanchorBudgetPolicy = DEFAULT_REANCHOR_BUDGET,
  ) {}

  usage(rung: string, nowS: number): RungSpend {
    const since = nowS - this.policy.windowS;
    const a = this.store.get<{ tx: number; cu: number | null; fee: number | null; failures: number | null; last: number | null; lastFail: number | null }>(
      `SELECT COUNT(*) AS tx, SUM(cu) AS cu, SUM(fee) AS fee, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures,
              MAX(ts) AS last, MAX(CASE WHEN ok = 0 THEN ts END) AS lastFail
         FROM reanchor_spend WHERE rung = ? AND ts > ?`,
      rung,
      since,
    )!;
    let consecutive = 0;
    for (const r of this.store.all<{ ok: number }>("SELECT ok FROM reanchor_spend WHERE rung = ? AND kind = 'reanchor' AND ts > ? ORDER BY id DESC LIMIT 16", rung, since)) {
      if (r.ok) break;
      consecutive++;
    }
    return { tx: a.tx, cu: a.cu ?? 0, fee: a.fee ?? 0, failures: a.failures ?? 0, consecutiveFailures: consecutive, lastTs: a.last, lastFailTs: a.lastFail };
  }

  totalFee(nowS: number): number {
    return this.store.get<{ fee: number | null }>('SELECT SUM(fee) AS fee FROM reanchor_spend WHERE ts > ?', nowS - this.policy.windowS)?.fee ?? 0;
  }

  /** Shares of the per-rung caps used in the window (the crash multiple applies at urgency 3). */
  ratios(u: RungSpend, urgency = 0): Record<'tx' | 'cu' | 'fee', number> {
    const p = this.policy;
    const k = urgency >= 3 ? p.crashMult : 1;
    return { tx: u.tx / (p.maxTxPerRung * k), cu: u.cu / (p.maxCuPerRung * k), fee: u.fee / (p.maxFeeLamportsPerRung * k) };
  }

  /** May `rung` spend `est` more at `urgency` (1 opportunistic, 2 out of band, 3 crashed)? */
  check(rung: string, nowS: number, urgency: number, est: SpendEstimate): BudgetVerdict {
    const p = this.policy;
    const u = this.usage(rung, nowS);
    const used = this.ratios(u, urgency);
    if (!p.enabled) return { ok: true, used };
    const k = urgency >= 3 ? p.crashMult : 1;
    if (u.tx + 1 > p.maxTxPerRung * k) return { ok: false, reason: 'tx', detail: `${u.tx} transactions in the last ${p.windowS} s (cap ${p.maxTxPerRung * k})`, used };
    if (u.cu + est.cu > p.maxCuPerRung * k) return { ok: false, reason: 'cu', detail: `${u.cu} CU used + ${est.cu} > cap ${p.maxCuPerRung * k}`, used };
    if (u.fee + est.fee > p.maxFeeLamportsPerRung * k) return { ok: false, reason: 'fee', detail: `${u.fee} lamports paid + ${est.fee} > cap ${p.maxFeeLamportsPerRung * k}`, used };
    const total = this.totalFee(nowS);
    if (total + est.fee > p.maxFeeLamportsTotal) return { ok: false, reason: 'total', detail: `all rungs paid ${total} lamports + ${est.fee} > cap ${p.maxFeeLamportsTotal}`, used };
    if (u.consecutiveFailures > 0 && u.lastFailTs !== null) {
      const wait = Math.min(p.backoffMaxS, p.backoffBaseS * 2 ** (u.consecutiveFailures - 1));
      if (nowS - u.lastFailTs < wait) return { ok: false, reason: 'backoff', detail: `${u.consecutiveFailures} failed re-anchor(s) in a row: next attempt in ${wait - (nowS - u.lastFailTs)} s`, used };
    }
    if (urgency <= 1 && u.lastTs !== null && nowS - u.lastTs < p.minIntervalS) return { ok: false, reason: 'interval', detail: `last re-anchoring transaction ${nowS - u.lastTs} s ago (opportunistic steps every ${p.minIntervalS} s)`, used };
    return { ok: true, used };
  }

  /** Records what a send cost (dry runs and skipped sends cost nothing and are not recorded). */
  record(rung: string, kind: string, nowS: number, o: SendOutcome): { cu: number; fee: number } | undefined {
    if (o.status !== 'confirmed' && o.status !== 'failed') return undefined;
    // the planned limit stands in for CU only when the backend did not report it; a refused preflight costs nothing
    const landed = o.landed ?? o.status === 'confirmed';
    const cu = o.result?.cu ?? (landed ? (o.cuLimit ?? 0) : 0);
    const fee = o.result?.fee !== undefined ? Number(o.result.fee) : landed ? (o.feeEstimate ?? 0) : 0;
    this.store.run(
      'INSERT INTO reanchor_spend (rung, kind, ts, ok, landed, cu, fee, signature) VALUES (?,?,?,?,?,?,?,?)',
      rung,
      kind,
      nowS,
      o.status === 'confirmed' ? 1 : 0,
      landed ? 1 : 0,
      landed ? cu : 0,
      fee,
      o.signature ?? null,
    );
    return { cu: landed ? cu : 0, fee };
  }

  /** Drops ledger rows older than a few windows. */
  prune(nowS: number): void {
    this.store.run('DELETE FROM reanchor_spend WHERE ts < ?', nowS - 4 * this.policy.windowS);
  }

  /** Per-rung usage in the window, for `/status.json`. */
  report(nowS: number): { totalFeeLamports: number; rungs: (RungSpend & { rung: string })[] } {
    const rungs = this.store.all<{ rung: string }>('SELECT DISTINCT rung FROM reanchor_spend WHERE ts > ?', nowS - this.policy.windowS).map((r) => ({ rung: r.rung, ...this.usage(r.rung, nowS) }));
    return { totalFeeLamports: this.totalFee(nowS), rungs };
  }
}
