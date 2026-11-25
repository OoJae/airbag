/**
 * Pricing-table files (`tables/*.json`, written by research/calibration/to_tables.py;
 * docs/TABLES.md) and the on-chain rules they must pass.
 *
 * Format v2 only (docs/TABLES.md "Format v2"): k-keyed, with the class axis. A file's
 * `params` object carries the `TablesParams` fields under the SDK encoder's names
 * (`rungs.getTablesParamsEncoder()`), with plain JSON numbers (every u64/i64 here is far
 * below 2^53). `toTablesParams` turns it into the decoded type (bigints) the SDK's
 * `tableEntry` / `gateEntry` and the bootstrap take.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rungs as rungsGen } from '@airbag/sdk';

import { suiteTables } from '../localnet/params.js';
import { repo } from '../util/paths.js';

/** The canonical launch table (docs/TABLES.md "Format v2"). */
export const LAUNCH_TABLES = repo('tables', 'launch-v2.json');
/** Its golden vectors (docs/TABLES.md V2.8). */
export const LAUNCH_GOLDEN = repo('tables', 'launch-v2.golden.json');

/** programs/airbag_rungs/src/state.rs NH, NK, NCLASS, NDIR, MAX_ASSETS, MAX_EVENTS; logic.rs bounds (V2.6, V2.12–V2.16). */
export const NH = 4;
export const NK = 8;
export const NCLASS = 2;
export const NDIR = 2;
export const MAX_ASSETS = 4;
export const MAX_EVENTS = 8;
export const MAX_BUCKET_MARGIN_BPS = 5_000;
export const MIN_K_MARGIN_LP_BPS = 25;
export const MAX_K_MARGIN_LP_BPS = 1_000;
export const MAX_SMILE_STEP_K_E4 = 12_500;
export const MAX_SMILE_STEP_H_E4 = 20_000;
export const MAX_M_STEP_K_E4 = 15_000;
/** `TablesParams::INIT_SPACE` (logic.rs `documented_account_sizes`): the Borsh length of a format-v2 table. */
export const TABLES_PARAMS_LEN = 3_264;

/** [asset][class][direction][horizon][k] */
export type Grid = number[][][][][];

export interface ParamsJson {
  ewmaHalfLifeS: number;
  horizonBoundsS: number[];
  kBoundsE4: number[];
  pathMultE4: Grid;
  smileE4: Grid;
  marginBps: number;
  gasUsdc: number;
  maxDzE4: number;
  events: { ts: number; assetMask: number; addonBps: number }[];
  bucketMarginBps: number;
  kMarginLpBps: number;
  /** The anchor grid's nodes (V2.12): one k node inside each k bucket, one horizon node inside each horizon bucket. */
  kNodesE4: number[];
  hNodesS: number[];
  anchorSmileE4: Grid;
}

/** One row of the validation's reference (`reference.kgrid`, key `asset/family/direction/hb/tg/kb`). */
export interface KgridRow {
  p_touch: number;
  reliable: boolean;
  k_mean: number;
  v_mean: number;
  tau_h_mean: number;
  n: number | null;
  mc_v2_touch: number | null;
}

export interface CellRow {
  asset: string;
  class: 'other' | 'to_monday';
  direction: 'down' | 'up';
  hb: number;
  kb: number;
  s_e4: number;
  m_e4: number;
  binding: string;
  n?: number;
  p_touch?: number;
  ratio?: number | null;
  anchor_bias?: number | null;
  [k: string]: unknown;
}

export interface LaunchProduct {
  id: string;
  asset: 'BTC' | 'SOL' | 'ETH';
  direction: 'down' | 'up';
  window: 'weekend' | 'year-end';
  k: number[];
}

export interface ValidationSummary {
  sellable_points: number;
  with_reliable_ref: number;
  with_thin_ref: number;
  median: number;
  p25: number;
  p75: number;
  p90: number;
  median_all_refs: number;
  worst_margin_after_lambda: number;
  below_reliable: number;
  below_thin: number;
  below_thin_after_lambda: number;
}

export interface TablesFile {
  provenance: {
    spec: string;
    format_version: number;
    generator: string;
    generator_version: string;
    /** sha256 of the Borsh bytes: the `params_hash` of `update_tables`. */
    params_borsh_sha256: string;
    params_borsh_len: number;
    sources: Record<string, string>;
    [k: string]: unknown;
  };
  valid_while: string;
  format: { version: number; classes: string[]; class_rule: string; [k: string]: unknown };
  params: ParamsJson;
  launch: {
    launch_utc: string;
    ladder_end_utc: string;
    products: LaunchProduct[];
    windows: { weekend: { family: string; tau_h: [number, number] }; 'year-end': { family: string; tau_h: [number, number]; endgame_family: string; endgame_tau_h: [number, number] } };
    ladder_cutoff_h: number;
  };
  sigma_hat: Record<string, { p10: number; p50: number; p90: number; last: number }>;
  events: { kind: string; utc: string; assets: string[]; addon_bps: number; verified: boolean; source: string }[];
  fallbacks: { asset: string; class: string; direction: string; hb: number; kb: number; m_e4: number; s_e4: number; rule: string }[];
  cells: CellRow[];
  reference: {
    kgrid: Record<string, KgridRow>;
    k_edges: (number | null)[];
    tau_groups_h: [number, number][][];
    /** Window families each class prices, per horizon bucket. */
    class_families: Record<'other' | 'to_monday', string[][]>;
  };
  /** The generator's float-model validation (research/calibration/c8.py `evaluate`). */
  validation: {
    launch: ValidationSummary;
    sweep: ValidationSummary;
    by_product: Record<string, { n: number; median: number; min: number }>;
    creation_p50: Record<string, unknown>[];
    method: string;
  };
}

export function readTablesFile(path: string): TablesFile {
  const f = JSON.parse(readFileSync(resolve(path), 'utf8')) as TablesFile;
  if (!f.params || !f.provenance) throw new Error(`${path} is not a generated tables file (no params / provenance): see docs/TABLES.md`);
  if (f.provenance.format_version !== 2 || !('kBoundsE4' in f.params)) throw new Error(`${path} is not a format-v2 table (docs/TABLES.md "Format v2"); v1 tables are retired`);
  return f;
}

/** JSON params → the decoded `TablesParams` (bigint u64/i64 fields). */
export function toTablesParams(p: ParamsJson): rungsGen.TablesParams {
  const grid = (g: Grid): Grid => g.map((a) => a.map((c) => c.map((d) => d.map((h) => [...h]))));
  return {
    ewmaHalfLifeS: BigInt(p.ewmaHalfLifeS),
    horizonBoundsS: p.horizonBoundsS.map(BigInt),
    kBoundsE4: [...p.kBoundsE4],
    pathMultE4: grid(p.pathMultE4),
    smileE4: grid(p.smileE4),
    marginBps: p.marginBps,
    gasUsdc: BigInt(p.gasUsdc),
    maxDzE4: p.maxDzE4,
    events: p.events.map((e) => ({ ts: BigInt(e.ts), assetMask: e.assetMask, addonBps: e.addonBps })),
    bucketMarginBps: p.bucketMarginBps,
    kMarginLpBps: p.kMarginLpBps,
    kNodesE4: [...p.kNodesE4],
    hNodesS: [...p.hNodesS],
    anchorSmileE4: grid(p.anchorSmileE4),
  };
}

const isU16 = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 65_535;

/**
 * `programs/airbag_rungs/src/logic.rs::validate_tables` (docs/TABLES.md V2.6 and V2.12–V2.16:
 * every bound, the k sentinel, the anchor grid, the nodes and the m step) plus the shape and
 * integer ranges the Borsh layout needs. Empty = `update_tables` accepts the table.
 */
export function validateTables(t: rungsGen.TablesParams | rungsGen.TablesParamsArgs): string[] {
  const errs: string[] = [];
  const big = (v: number | bigint) => BigInt(v);
  const incr = (b: (number | bigint)[]) => b.every((x, i) => i === 0 || big(b[i - 1]) < big(x));
  if (!(big(t.ewmaHalfLifeS) > 0n)) errs.push('ewma_half_life_s must be > 0');
  if (t.horizonBoundsS.length !== NH || !incr(t.horizonBoundsS) || !(big(t.horizonBoundsS[0]) > 0n)) errs.push('horizon_bounds_s: 4 strictly increasing values, the first > 0');
  if (t.kBoundsE4.length !== NK || !incr(t.kBoundsE4) || !(t.kBoundsE4[0] > 0) || !t.kBoundsE4.every(isU16)) errs.push('k_bounds_e4: 8 strictly increasing u16 values, the first > 0');
  else if (t.kBoundsE4[NK - 1] !== 65_535) errs.push('k_bounds_e4: the last bound must be the sentinel 65535 (V2.16)');
  // rules 12 and 13 (V2.12): each node strictly above its bucket's lower bound and at most its upper bound
  const inBuckets = (nodes: (number | bigint)[], bounds: (number | bigint)[]) =>
    nodes.length === bounds.length && nodes.every((x, j) => (j === 0 ? 0n : big(bounds[j - 1])) < big(x) && big(x) <= big(bounds[j]));
  if (!(t.kNodesE4.length === NK && t.kNodesE4.every(isU16) && inBuckets(t.kNodesE4, t.kBoundsE4))) errs.push('k_nodes_e4: 8 u16 values, each inside its own k bucket');
  const isU32 = (v: number | bigint) => big(v) >= 0n && big(v) <= 4_294_967_295n;
  if (!(t.hNodesS.length === NH && t.hNodesS.every(isU32) && inBuckets(t.hNodesS, t.horizonBoundsS))) errs.push('h_nodes_s: 4 u32 values, each inside its own horizon bucket');
  const shapeOf = (g: Grid) =>
    g.length === MAX_ASSETS && g.every((a) => a.length === NCLASS && a.every((c) => c.length === NDIR && c.every((d) => d.length === NH && d.every((h) => h.length === NK))));
  let shapes = true;
  for (const [name, grid, lo] of [
    ['path_mult_e4', t.pathMultE4, 10_000],
    ['smile_e4', t.smileE4, 1],
    ['anchor_smile_e4', t.anchorSmileE4, 1],
  ] as const) {
    if (!shapeOf(grid)) {
      errs.push(`${name} must be [${MAX_ASSETS}][${NCLASS}][${NDIR}][${NH}][${NK}]`);
      shapes = false;
      continue;
    }
    const bad = grid.flat(4).find((v) => !isU16(v) || v < lo);
    if (bad !== undefined) errs.push(`${name}: ${bad} outside [${lo}, 65535]`);
  }
  if (shapes) {
    // rules 6, 7 and 11: 10,000·max ≤ step·min between neighbouring smile cells (k: 1.25,
    // horizon: 2), on the premium grid and on the anchor grid
    const close = (a: number, b: number, step: number) => 10_000 * Math.max(a, b) <= step * Math.min(a, b);
    for (const [name, g] of [
      ['smile_e4', t.smileE4],
      ['anchor_smile_e4', t.anchorSmileE4],
    ] as const) {
      g.forEach((byC, a) =>
        byC.forEach((byD, c) =>
          byD.forEach((byH, d) => {
            byH.forEach((row, h) => row.forEach((s, k) => k + 1 < NK && !close(s, row[k + 1], MAX_SMILE_STEP_K_E4) && errs.push(`${name}[${a}][${c}][${d}][${h}][${k}..${k + 1}]: k step above 1.25`)));
            for (let h = 0; h + 1 < NH; h++) for (let k = 0; k < NK; k++) if (!close(byH[h][k], byH[h + 1][k], MAX_SMILE_STEP_H_E4)) errs.push(`${name}[${a}][${c}][${d}][${h}..${h + 1}][${k}]: horizon step above 2`);
          }),
        ),
      );
    }
    // rule 16 (V2.14): 10,000·max ≤ 15,000·min between neighbouring m cells along k
    t.pathMultE4.forEach((byC, a) =>
      byC.forEach((byD, c) =>
        byD.forEach((byH, d) =>
          byH.forEach((row, h) => row.forEach((m, k) => k + 1 < NK && !close(m, row[k + 1], MAX_M_STEP_K_E4) && errs.push(`path_mult_e4[${a}][${c}][${d}][${h}][${k}..${k + 1}]: k step above 1.5`))),
        ),
      ),
    );
  }
  if (!(isU16(t.maxDzE4) && t.maxDzE4 > 0)) errs.push('max_dz_e4 must be in (0, 65535]');
  if (!(isU16(t.bucketMarginBps) && t.bucketMarginBps <= MAX_BUCKET_MARGIN_BPS)) errs.push(`bucket_margin_bps above ${MAX_BUCKET_MARGIN_BPS}`);
  if (!(isU16(t.kMarginLpBps) && t.kMarginLpBps >= MIN_K_MARGIN_LP_BPS && t.kMarginLpBps <= MAX_K_MARGIN_LP_BPS)) errs.push(`k_margin_lp_bps outside [${MIN_K_MARGIN_LP_BPS}, ${MAX_K_MARGIN_LP_BPS}]`);
  if (!isU16(t.marginBps)) errs.push('margin_bps outside u16');
  if (t.events.length !== MAX_EVENTS) errs.push(`events: exactly ${MAX_EVENTS} slots`);
  for (const e of t.events) if (!isU16(e.addonBps) || !(e.assetMask >= 0 && e.assetMask <= 255)) errs.push(`event out of range: ${JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  return errs;
}

/** The Borsh bytes `stage_write` uploads and their sha256 (the `params_hash` of `update_tables`). */
export function tablesBytes(t: rungsGen.TablesParamsArgs): { bytes: Uint8Array; sha256: string } {
  const bytes = rungsGen.getTablesParamsEncoder().encode(t) as Uint8Array;
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export interface ResolvedTables {
  params: rungsGen.TablesParams;
  /** 'suite' or the file path. */
  source: string;
  sha256: string;
  file?: TablesFile;
}

/**
 * `--tables` for the bootstrap commands: `suite` (the VM suite's flat m = 1.25 tables),
 * `calibrated` / `launch` (tables/launch-v2.json) or a path to a generated format-v2 file.
 * Refuses a table `validate_tables` would refuse.
 */
export function resolveTables(spec: string | undefined, dflt: 'calibrated' | 'suite'): ResolvedTables {
  const s = (spec ?? dflt).trim();
  let params: rungsGen.TablesParams;
  let source: string;
  let file: TablesFile | undefined;
  if (s === 'suite') {
    const st = suiteTables();
    params = { ...st, events: st.events.map((e) => ({ ...e })) } as rungsGen.TablesParams;
    source = 'suite';
  } else {
    const path = s === 'calibrated' || s === 'launch' ? LAUNCH_TABLES : resolve(s);
    file = readTablesFile(path);
    params = toTablesParams(file.params);
    source = path;
  }
  const errs = validateTables(params);
  if (errs.length) throw new Error(`tables ${source} would be refused by update_tables: ${errs.join('; ')}`);
  const { bytes, sha256 } = tablesBytes(params);
  if (bytes.length !== TABLES_PARAMS_LEN) throw new Error(`tables ${source} encode to ${bytes.length} B, not ${TABLES_PARAMS_LEN}`);
  return { params, source, sha256, file };
}
