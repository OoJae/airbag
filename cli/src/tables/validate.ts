/**
 * `airbag tables validate`: the generated format-v2 table (docs/TABLES.md "Format v2")
 * against the calibration, through the REAL quote engine (the WASM build of airbag_math /
 * airbag_guard, bit-exact with buy_claim, seed_rung and reanchor).
 *
 * 1. On-chain validity: `validate_tables` (V2.6 and V2.12–V2.16: every bound, the k
 *    sentinel, the anchor grid and its nodes, the m step), the [4][2][2][4][8] shapes, the
 *    u16 ranges, the 3,264-byte Borsh length `stage_write` uploads, and its sha256 against
 *    the file's provenance (the `update_tables` params hash).
 * 2. The golden vectors (tables/launch-v2.golden.json, V2.8) through the engine: class (with
 *    the 8 d window), k keys, horizon and k ranges, the premium entry, σ_eff, D*, the anchor
 *    smile, the anchor D* and z, and the up-smile refusal.
 * 3. The validation's points (research/calibration/c8.py `evaluate`, the same set the
 *    generator priced with its float model): every launch rung (`launch.products`, the
 *    Recoverable-first grid) at creation at σ̂ p10 / p50 / p90, placed as the rung factory
 *    does, and across its sellable life (every k bin × τ group of its window family, at the
 *    bin's mean k, τ and σ̂; the ladders' last 66 h from the weekday rows, as class "other"
 *    prices them); then a sweep of every asset, direction and family the classes price.
 *    Each point is priced twice: by the engine (the program's k keys `tableKeys`, the SDK
 *    lookup `tableEntry` at the family's class, gate D*, the floored premium; a point the
 *    gate's up-smile refusal (V2.15) refuses is unsellable) and by the float
 *    model (float k, the same lookup rule, driftless-GBM D*).
 * Model = 2·D*·m per unit of cover (pool cost + path loading, before λ); ratio = model ÷ the
 * bin's empirical touch rate (the asset's own when reliable, else BTC+SOL+ETH pooled).
 *
 * Fails (exit 1) on: an invalid table or a hash mismatch; a golden-vector mismatch; a launch
 * point priced below a reliable empirical rate before λ; an engine/model D* disagreement
 * (same entry) above 1e-6. Sweep points below their rate are flagged, not failed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { type AirbagEngine, bucketRange, fxToNumber, gateEntry, kBucket, loadAirbagEngine, rungs as rungsGen, tableEntry } from '@airbag/sdk';

import { repo } from '../util/paths.js';
import { type KgridRow, type TablesFile, type ValidationSummary, LAUNCH_GOLDEN, LAUNCH_TABLES, TABLES_PARAMS_LEN, readTablesFile, tablesBytes, toTablesParams, validateTables } from './tables.js';

const YEAR_S = 31_536_000; // airbag_math SECONDS_PER_YEAR
const ASSET_INDEX: Record<string, number> = { SOL: 0, BTC: 1, ETH: 2 };
/** Reference prints (1e-8 USD): only ln(B/S) matters to the keys and D*. */
const SPOT_E8: Record<string, bigint> = { BTC: 9_000_000_000_000n, SOL: 14_000_000_000n, ETH: 300_000_000_000n };
const COVER = 100_000_000n; // $100: integer rounding of the premium below 1e-8 of cover
const BAND = { lo: 100n, hi: 3_500n }; // PolicyParams::DEFAULT min/max_dstar_bps

export interface Point {
  kind: 'create' | 'life' | 'sweep';
  product?: string;
  asset: string;
  direction: 'down' | 'up';
  family: string;
  /** Tables class the family prices from (0 other, 1 to-Monday). */
  cls: 0 | 1;
  bin: string;
  k: number;
  tauH: number;
  sigma: number;
  /** The engine's k keys and ranges (program fixed point). */
  kE4: number;
  hRange: [number, number];
  kRange: [number, number];
  pathMultE4: number;
  smileE4: number;
  dstar: number;
  sellable: boolean;
  /** 2·D*·m per unit of cover (engine; creation points: at the reference bin's mean k and τ, as the generator compares). */
  model: number;
  /** Creation points: the model at the placed rung itself. */
  modelAtRung?: number;
  /** Including λ: pool cost + path loading + margin per unit of cover (engine). */
  modelAfterMargin: number;
  /** The generator's float model at the same point (float k, its own entry). */
  floatModel: number;
  floatSellable: boolean;
  /** The float model's entry differs from the engine's (a key within float error of a boundary). */
  entryDiffers: boolean;
  empirical: number | null;
  reference: 'own' | 'pooled' | 'thin' | 'none';
  ratio: number | null;
  floatRatio: number | null;
  marginAfterLambda: number | null;
  mcV2: number | null;
  /** thin-low: below a thin (unreliable) empirical point estimate: listed, not failed. */
  status: 'ok' | 'flag' | 'FAIL' | 'thin' | 'thin-low' | 'unsellable';
}

export interface ValidationReport {
  ok: boolean;
  file: string;
  sha256: string;
  /** The table's k margin (bps of log-price), for the report text. */
  kMarginLpBps: number;
  onchain: { errors: string[]; bytes: number; hashMatchesProvenance: boolean };
  golden: { cases: number; matched: number; mismatches: string[] };
  failures: string[];
  /** Launch points below a thin (unreliable) empirical estimate: covered by the thin-cell loading, listed for review. */
  warnings: string[];
  /** Engine summary, the same summary from the float model here, and the generator's (tables file `validation`). */
  summary: {
    launch: { engine: ValidationSummary; float: ValidationSummary; generator: ValidationSummary };
    sweep: { engine: ValidationSummary; float: ValidationSummary; generator: ValidationSummary };
    byProduct: Record<string, { n: number; median: number; min: number; generatorMedian?: number; generatorMin?: number }>;
  };
  engineAgreement: { maxAbsDstarDiff: number; points: number; entryDifferences: number; maxAbsRatioDiff: number; maxAbsMedianDiff: number };
  launch: Point[];
  sweep: { points: number; sellable: number; flagged: Point[]; worst: Point[] };
  cells: { below: number; worst: Record<string, unknown>[] };
  events: TablesFile['events'];
}

/** Standard normal CDF via erfc (Numerical Recipes `erfcc`, fractional error < 1.2e-7: ample for the 1e-6 agreement check). */
function phi(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/** The generator's float model: driftless-GBM close-beyond (airbag_math digital_below/above). */
export function dClose(direction: 'down' | 'up', x: number, v: number): number {
  return direction === 'down' ? phi(-x / v + 0.5 * v) : phi(-x / v - 0.5 * v);
}

/** σ (annual) → `VolState.var_bits` (I80F48 bits of σ²), exact to the f64 rounding of σ². */
function varBitsOf(sigma: number): bigint {
  return BigInt(Math.round(sigma * sigma * 2 ** 48));
}

const classOf = (family: string): 0 | 1 => (family === 'to_monday' ? 1 : 0);

function binOf(tf: TablesFile, tauH: number): { hb: number; tg: number } | undefined {
  const g = tf.reference.tau_groups_h;
  for (let hb = 0; hb < g.length; hb++) for (let tg = 0; tg < g[hb].length; tg++) if (tauH > g[hb][tg][0] && tauH <= g[hb][tg][1]) return { hb, tg };
  return undefined;
}
/** c8.k_bin: the last k edge ≤ k. */
function kbOf(tf: TablesFile, k: number): number {
  const e = tf.reference.k_edges;
  let b = 0;
  for (let i = 0; i < e.length - 1; i++) if (e[i] !== null && k >= (e[i] as number)) b = i;
  return b;
}

function reference(tf: TablesFile, asset: string, family: string, direction: string, hb: number, tg: number, kb: number): { row?: KgridRow; ref: Point['reference'] } {
  const own = tf.reference.kgrid[`${asset}/${family}/${direction}/${hb}/${tg}/${kb}`];
  const pooled = tf.reference.kgrid[`ALL/${family}/${direction}/${hb}/${tg}/${kb}`];
  if (own?.reliable) return { row: own, ref: 'own' };
  if (pooled?.reliable) return { row: pooled, ref: 'pooled' };
  if (own || pooled) return { row: own ?? pooled, ref: 'thin' };
  return { ref: 'none' };
}

/** The float model's lookup (c8 `Format.entry`): float k ± the log-price margin, the same buckets. */
function floatEntry(params: rungsGen.TablesParams, a: number, cls: number, d: number, tauS: bigint, x: number, v: number): { m: number; s: number } {
  const [h0, h1] = bucketRange(tauS, params.horizonBoundsS, params.bucketMarginBps);
  const delta = params.kMarginLpBps / 10_000;
  const bucket = (k: number) => {
    const i = params.kBoundsE4.findIndex((b) => k <= b / 10_000);
    return i >= 0 ? i : params.kBoundsE4.length - 1;
  };
  const ends = [bucket(Math.max(x - delta, 1e-12) / v), bucket((x + delta) / v)];
  let m = 0;
  let s = 0;
  for (let h = h0; h <= h1; h++)
    for (let b = Math.min(...ends); b <= Math.max(...ends); b++) {
      m = Math.max(m, params.pathMultE4[a][cls][d][h][b]);
      s = Math.max(s, params.smileE4[a][cls][d][h][b]);
    }
  return { m, s };
}

interface Priced {
  kE4: number;
  hRange: [number, number];
  kRange: [number, number];
  pathMultE4: number;
  smileE4: number;
  dstar: number;
  sellable: boolean;
  model: number;
  modelAfterMargin: number;
  floatModel: number;
  floatSellable: boolean;
  entryDiffers: boolean;
  /** |D*_engine − the float D* at the engine's s and the rounded barrier|. */
  dstarDiff: number;
}

function price(engine: AirbagEngine, params: rungsGen.TablesParams, a: { asset: string; direction: 'down' | 'up'; cls: 0 | 1; k: number; tauH: number; sigma: number }): Priced | undefined {
  const tau = BigInt(Math.round(a.tauH * 3_600));
  const v = a.sigma * Math.sqrt(Number(tau) / YEAR_S);
  const x = a.k * v;
  const spot = SPOT_E8[a.asset];
  const barrier = BigInt(Math.round(Number(spot) * Math.exp(a.direction === 'down' ? -x : x)));
  if (barrier <= 0n || barrier === spot) return undefined;
  const dir = a.direction === 'down' ? 0 : 1;
  const ai = ASSET_INDEX[a.asset];
  const varBits = varBitsOf(a.sigma);
  const keys = engine.tableKeys(spot, -8, barrier, varBits, tau, params.kMarginLpBps);
  const e = tableEntry(params, ai, a.cls, dir, tau, keys.kLoE4, keys.kHiE4);
  if (!e) return undefined;
  const g = engine.gateDstar(dir, spot, -8, barrier, varBits, e.smileE4, tau);
  const refused = engine.upSmileRefused(dir, spot, -8, barrier, varBits, tau, params.kMarginLpBps, e.smileE4);
  const f = floatEntry(params, ai, a.cls, dir, tau, x, v);
  const fd = dClose(a.direction, x, (v * f.s) / 1e4);
  const base = {
    kE4: keys.kE4 >= BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(keys.kE4),
    hRange: bucketRange(tau, params.horizonBoundsS, params.bucketMarginBps),
    kRange: [kBucket(keys.kLoE4, params.kBoundsE4), kBucket(keys.kHiE4, params.kBoundsE4)] as [number, number],
    pathMultE4: e.pathMultE4,
    smileE4: e.smileE4,
    floatModel: (2 * fd * f.m) / 1e4,
    floatSellable: Math.floor(fd * 1e4) >= 100 && Math.floor(fd * 1e4) <= 3_500,
    entryDiffers: f.m !== e.pathMultE4 || f.s !== e.smileE4,
  };
  // the engine's D* against the float model at the same entry and the rounded barrier
  const xr = Math.abs(Math.log(Number(barrier) / Number(spot)));
  const dstarDiff = Math.abs(fxToNumber(g.dstar) - dClose(a.direction, xr, (v * e.smileE4) / 1e4));
  if (g.dstar <= 0n) return { ...base, dstar: 0, sellable: false, model: 0, modelAfterMargin: 0, dstarDiff };
  const noMargin = engine.premiumParams(e.pathMultE4, 0, 0, 0n);
  const withMargin = engine.premiumParams(e.pathMultE4, params.marginBps, 0, 0n);
  const p0 = engine.claimPremiumFloored(COVER, g.dstar, g.dstar, noMargin);
  const p1 = engine.claimPremiumFloored(COVER, g.dstar, g.dstar, withMargin);
  return {
    ...base,
    dstar: fxToNumber(g.dstar),
    sellable: g.dstarBps >= BAND.lo && g.dstarBps <= BAND.hi && !refused,
    model: Number(p0.poolCost + p0.pathLoading) / Number(COVER),
    modelAfterMargin: Number(p1.poolCost + p1.pathLoading + p1.margin) / Number(COVER),
    dstarDiff,
  };
}

type Draft = Omit<Point, 'status' | 'ratio' | 'floatRatio' | 'marginAfterLambda'>;

function judge(p: Draft, lambda: number, failIfBelow: boolean): Point {
  const ratio = p.empirical && p.empirical > 0 ? p.model / p.empirical : null;
  const floatRatio = p.empirical && p.empirical > 0 ? p.floatModel / p.empirical : null;
  const marginAfterLambda = ratio === null ? null : ratio * (1 + lambda) - 1;
  let status: Point['status'];
  if (!p.sellable) status = 'unsellable';
  else if (p.reference === 'thin' || p.reference === 'none' || ratio === null) status = ratio !== null && ratio < 1 ? 'thin-low' : 'thin';
  else if (ratio < 1) status = failIfBelow ? 'FAIL' : 'flag';
  else status = 'ok';
  return { ...p, ratio, floatRatio, marginAfterLambda, status };
}

/** numpy.percentile (linear interpolation). */
function percentile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = ((s.length - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** c8.summarise over the engine's (or the float model's) ratios. */
function summarise(points: Point[], lambda: number, useFloat = false): ValidationSummary {
  const sellable = (p: Point) => (useFloat ? p.floatSellable : p.sellable);
  const ratio = (p: Point) => (useFloat ? p.floatRatio : p.ratio);
  const sel = points.filter((p) => sellable(p) && ratio(p) !== null);
  const rel = sel.filter((p) => p.reference === 'own' || p.reference === 'pooled');
  const thin = sel.filter((p) => p.reference === 'thin');
  const r = rel.map((p) => ratio(p) as number);
  const all = sel.map((p) => ratio(p) as number);
  return {
    sellable_points: points.filter(sellable).length,
    with_reliable_ref: rel.length,
    with_thin_ref: thin.length,
    median: r6(percentile(r, 50)),
    p25: r6(percentile(r, 25)),
    p75: r6(percentile(r, 75)),
    p90: r6(percentile(r, 90)),
    median_all_refs: r6(percentile(all, 50)),
    worst_margin_after_lambda: r6(Math.min(...r) * (1 + lambda) - 1),
    below_reliable: r.filter((x) => x < 1).length,
    below_thin: thin.filter((p) => (ratio(p) as number) < 1).length,
    below_thin_after_lambda: thin.filter((p) => (ratio(p) as number) * (1 + lambda) < 1).length,
  };
}

function rowPoints(tf: TablesFile, params: rungsGen.TablesParams, engine: AirbagEngine, o: { kind: Point['kind']; product?: string; asset: string; direction: 'down' | 'up'; family: string; tauRange?: [number, number]; failIfBelow: boolean }, agree: (q: Priced) => void): Point[] {
  const out: Point[] = [];
  const lambda = params.marginBps / 10_000;
  for (const [key, row] of Object.entries(tf.reference.kgrid)) {
    const [a, f, d, hbS, tgS, kbS] = key.split('/');
    if (a !== o.asset || f !== o.family || d !== o.direction) continue;
    if (o.tauRange && !(row.tau_h_mean > o.tauRange[0] && row.tau_h_mean <= o.tauRange[1])) continue;
    const cls = classOf(f);
    const sigma = row.v_mean / Math.sqrt((row.tau_h_mean * 3_600) / YEAR_S);
    const q = price(engine, params, { asset: o.asset, direction: o.direction, cls, k: row.k_mean, tauH: row.tau_h_mean, sigma });
    if (!q) continue;
    agree(q);
    const ref = reference(tf, o.asset, f, d, Number(hbS), Number(tgS), Number(kbS));
    const { dstarDiff: _d, ...priced } = q;
    out.push(
      judge(
        { kind: o.kind, product: o.product, asset: o.asset, direction: o.direction, family: f, cls, bin: `h${hbS} tg${tgS} k${tf.reference.k_edges[Number(kbS)]}`, k: row.k_mean, tauH: row.tau_h_mean, sigma, ...priced, empirical: ref.row?.p_touch ?? null, reference: ref.ref, mcV2: row.mc_v2_touch },
        lambda,
        o.failIfBelow,
      ),
    );
  }
  return out;
}

/** The golden vectors (V2.8) through the engine and the SDK lookup. */
export function checkGolden(engine: AirbagEngine, params: rungsGen.TablesParams, path = LAUNCH_GOLDEN): ValidationReport['golden'] {
  const doc = JSON.parse(readFileSync(path, 'utf8')) as { cases: { name: string; inputs: Record<string, number | string>; expected: Record<string, unknown> }[] };
  const mismatches: string[] = [];
  let matched = 0;
  for (const c of doc.cases) {
    const i = c.inputs;
    const e = c.expected;
    const rung = { asset: Number(i.asset), direction: Number(i.direction), barrierE8: BigInt(i.barrier_e8), endTs: BigInt(i.end_ts), createdAt: BigInt(i.created_at) };
    const now = BigInt(i.now);
    const varBits = BigInt(i.var_bits);
    const g = gateEntry(engine, params, rung, { price: BigInt(i.price), exponent: Number(i.exponent) }, varBits, now);
    const tau = rung.endTs - now;
    // the frozen class's entry (the premium may take the to-Monday m or floor, docs/TABLES.md V2.19 S1, V2.20)
    const f = g ? tableEntry(params, rung.asset, g.cls, rung.direction, tau, g.kLoE4, g.kHiE4) : null;
    const d = g && f ? engine.gateDstar(rung.direction as 0 | 1, BigInt(i.price), Number(i.exponent), rung.barrierE8, varBits, f.smileE4, tau) : undefined;
    const da = g ? engine.gateDstar(rung.direction as 0 | 1, BigInt(i.price), Number(i.exponent), rung.barrierE8, varBits, g.sAnchorE4, tau) : undefined;
    const got = g && f && d && da && {
      class: g.cls,
      k: [g.kE4, g.kLoE4, g.kHiE4].map(String),
      horizon_range: bucketRange(tau, params.horizonBoundsS, params.bucketMarginBps),
      k_range: [kBucket(g.kLoE4, params.kBoundsE4), kBucket(g.kHiE4, params.kBoundsE4)],
      m_e4: f.pathMultE4,
      s_e4: f.smileE4,
      sigma_eff_bits: engine.sigmaEff(varBits, f.smileE4).toString(),
      dstar_bits: d.dstar.toString(),
      dstar_bps: Number(d.dstarBps),
      s_anchor_e4: g.sAnchorE4,
      dstar_anchor_bits: da.dstar.toString(),
      dstar_anchor_bps: Number(da.dstarBps),
      anchor_z_bits: da.anchorZ.toString(),
      up_smile_refused: g.upRefused,
      alt: g.alt ? [g.alt.pathMultE4, g.alt.smileE4, g.alt.dstar.toString()] : null,
      premium: [g.premiumMCls, g.premiumFloorCls, g.pathMultE4, g.smileE4, g.dstar.toString()],
    };
    const want = {
      class: e.class,
      k: [e.k_e4, e.k_lo_e4, e.k_hi_e4].map(String),
      horizon_range: e.horizon_range,
      k_range: e.k_range,
      m_e4: e.m_e4,
      s_e4: e.s_e4,
      sigma_eff_bits: e.sigma_eff_bits,
      dstar_bits: e.dstar_bits,
      dstar_bps: e.dstar_bps,
      s_anchor_e4: e.s_anchor_e4,
      dstar_anchor_bits: e.dstar_anchor_bits,
      dstar_anchor_bps: e.dstar_anchor_bps,
      anchor_z_bits: e.anchor_z_bits,
      up_smile_refused: e.up_smile_refused,
      alt: e.alt_m_e4 === null || e.alt_m_e4 === undefined ? null : [e.alt_m_e4, e.alt_s_e4, e.dstar_alt_bits],
      premium: [e.premium_m_class, e.premium_floor_class, e.premium_m_e4, e.premium_s_e4, e.premium_dstar_bits],
    };
    if (got && JSON.stringify(got) === JSON.stringify(want)) matched++;
    else mismatches.push(`${c.name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  }
  return { cases: doc.cases.length, matched, mismatches };
}

export async function validateTablesFiles(o: { launch?: string; golden?: string; engine?: AirbagEngine } = {}): Promise<ValidationReport> {
  const engine = o.engine ?? (await loadAirbagEngine());
  const file = o.launch ?? LAUNCH_TABLES;
  const tf = readTablesFile(file);
  const params = toTablesParams(tf.params);
  const failures: string[] = [];
  const { bytes, sha256 } = tablesBytes(params);
  const onchain = { errors: validateTables(params), bytes: bytes.length, hashMatchesProvenance: sha256 === tf.provenance.params_borsh_sha256 };
  for (const e of onchain.errors) failures.push(`validate_tables: ${e}`);
  if (onchain.bytes !== TABLES_PARAMS_LEN) failures.push(`encoded length ${onchain.bytes} ≠ ${TABLES_PARAMS_LEN}`);
  if (!onchain.hashMatchesProvenance) failures.push(`Borsh sha256 ${sha256} ≠ provenance ${tf.provenance.params_borsh_sha256}`);
  const golden = o.golden === undefined && o.launch !== undefined ? { cases: 0, matched: 0, mismatches: [] } : checkGolden(engine, params, o.golden ?? LAUNCH_GOLDEN);
  for (const m of golden.mismatches) failures.push(`golden vector: ${m}`);
  const lam = params.marginBps / 10_000;
  let maxDiff = 0;
  let agreePoints = 0;
  const agree = (q: Priced) => {
    maxDiff = Math.max(maxDiff, q.dstarDiff);
    agreePoints++;
  };

  // launch rungs: creation (σ̂ p10/p50/p90, placed as the factory does) and life
  const L = tf.launch;
  const launchPoints: Point[] = [];
  const ladderTau = (Date.parse(L.ladder_end_utc) - Date.parse(L.launch_utc)) / 3_600_000;
  for (const p of L.products) {
    const w = L.windows[p.window];
    const sig = tf.sigma_hat[p.asset];
    const tauH = p.window === 'weekend' ? 52 : ladderTau;
    const b = binOf(tf, tauH);
    const cls = classOf(w.family);
    for (const k of p.k) {
      for (const [lvl, sigma] of Object.entries({ p10: sig.p10, p50: sig.p50, p90: sig.p90 })) {
        // the rung factory's placement (keepers/rung-factory plan.ts placeSellable): a barrier whose
        // D* is outside the sales band less 50 bps is stepped away from / toward spot until it fits
        let kk = k;
        let q = price(engine, params, { asset: p.asset, direction: p.direction, cls, k: kk, tauH, sigma });
        for (let i = 0; q && i < 400 && (q.dstar > 0.345 || q.dstar < 0.015); i++) {
          kk = Math.round((kk + (q.dstar > 0.345 ? 0.01 : -0.01)) * 100) / 100;
          if (kk < 0.05) break;
          q = price(engine, params, { asset: p.asset, direction: p.direction, cls, k: kk, tauH, sigma });
        }
        if (!q || !b) continue;
        agree(q);
        const kb = kbOf(tf, kk);
        const ref = reference(tf, p.asset, w.family, p.direction, b.hb, b.tg, kb);
        // the bin's mean point (the asset's own row when present, as the generator compares) at this σ̂ level
        const at = tf.reference.kgrid[`${p.asset}/${w.family}/${p.direction}/${b.hb}/${b.tg}/${kb}`] ?? ref.row;
        const qbar = at ? price(engine, params, { asset: p.asset, direction: p.direction, cls, k: at.k_mean, tauH: at.tau_h_mean, sigma }) : q;
        const { dstarDiff: _d, ...priced } = q;
        launchPoints.push(
          judge(
            {
              kind: 'create',
              product: `${p.id} k${k} ${lvl}${kk !== k ? ` (placed at k ${kk})` : ''}`,
              asset: p.asset,
              direction: p.direction,
              family: w.family,
              cls,
              bin: `h${b.hb} tg${b.tg} k${tf.reference.k_edges[kb]}`,
              k: kk,
              tauH,
              sigma,
              ...priced,
              model: (qbar ?? q).model,
              floatModel: (qbar ?? q).floatModel,
              modelAtRung: q.model,
              empirical: ref.row?.p_touch ?? null,
              reference: ref.ref,
              mcV2: ref.row?.mc_v2_touch ?? null,
            },
            lam,
            true,
          ),
        );
      }
    }
    launchPoints.push(...rowPoints(tf, params, engine, { kind: 'life', product: p.id, asset: p.asset, direction: p.direction, family: w.family, tauRange: w.tau_h, failIfBelow: true }, agree));
    if (p.window === 'year-end') {
      const yw = L.windows['year-end'];
      launchPoints.push(...rowPoints(tf, params, engine, { kind: 'life', product: `${p.id} endgame`, asset: p.asset, direction: p.direction, family: yw.endgame_family, tauRange: yw.endgame_tau_h, failIfBelow: true }, agree));
    }
  }
  for (const p of launchPoints) if (p.status === 'FAIL') failures.push(`launch rung ${p.product} ${p.bin}: model ${p.model.toFixed(4)} < empirical ${p.empirical?.toFixed(4)} (${p.reference})`);
  const warnings = launchPoints.filter((p) => p.status === 'thin-low').map((p) => `launch rung ${p.product} ${p.bin}: model ${p.model.toFixed(4)} < thin empirical ${p.empirical?.toFixed(4)}${(p.ratio ?? 0) * (1 + lam) >= 1 ? ' (covered after λ)' : ''}`);

  // sweep: every asset × direction × family the classes price at the row's horizon bucket
  const sweep: Point[] = [];
  for (const asset of ['BTC', 'SOL', 'ETH'])
    for (const direction of ['down', 'up'] as const) {
      const fams = [...new Set(Object.values(tf.reference.class_families).flatMap((x) => x.flat()))];
      for (const family of fams)
        sweep.push(
          ...rowPoints(tf, params, engine, { kind: 'sweep', asset, direction, family, failIfBelow: false }, agree).filter((pt) => {
            const hb = Number(pt.bin.slice(1, pt.bin.indexOf(' ')));
            return Object.values(tf.reference.class_families).some((x) => x[hb]?.includes(family));
          }),
        );
    }
  const sellable = sweep.filter((p) => p.sellable);
  const flagged = sellable.filter((p) => p.status === 'flag');
  const worst = [...sellable].filter((p) => p.ratio !== null && p.reference !== 'thin').sort((a, b) => (a.ratio ?? 0) - (b.ratio ?? 0)).slice(0, 15);
  if (!(maxDiff <= 1e-6)) failures.push(`engine vs float model (same entry): max |ΔD*| ${maxDiff.toExponential(2)} > 1e-6`);

  // summaries: engine, float model here, the generator's
  const all = [...launchPoints, ...sweep];
  const ratioDiffs = all.filter((p) => p.ratio !== null && p.floatRatio !== null && !p.entryDiffers).map((p) => Math.abs((p.ratio as number) - (p.floatRatio as number)));
  const summary = {
    launch: { engine: summarise(launchPoints, lam), float: summarise(launchPoints, lam, true), generator: tf.validation.launch },
    sweep: { engine: summarise(sweep, lam), float: summarise(sweep, lam, true), generator: tf.validation.sweep },
    byProduct: {} as ValidationReport['summary']['byProduct'],
  };
  const groups: Record<string, number[]> = {};
  for (const p of launchPoints) if (p.sellable && p.ratio !== null && (p.reference === 'own' || p.reference === 'pooled')) (groups[(p.product ?? '').split(' k')[0]] ??= []).push(p.ratio);
  for (const [k, v] of Object.entries(groups).sort()) {
    const g = tf.validation.by_product[k];
    summary.byProduct[k] = { n: v.length, median: r6(percentile(v, 50)), min: r6(Math.min(...v)), generatorMedian: g?.median, generatorMin: g?.min };
  }
  const medianDiff = Math.max(
    ...(['launch', 'sweep'] as const).flatMap((s) => (['median', 'p25', 'p75', 'p90'] as const).map((q) => Math.abs(summary[s].engine[q] - summary[s].generator[q]))),
  );

  // the generator's per-cell historical check
  const cellRows = tf.cells.filter((c) => c.ratio !== null && c.ratio !== undefined);
  const below = cellRows.filter((c) => (c.ratio as number) < 1).length;
  const worstCells = [...cellRows]
    .sort((a, b) => (a.ratio as number) - (b.ratio as number))
    .slice(0, 12)
    .map((c) => ({ cell: `${c.asset} ${c.class} ${c.direction} h${c.hb} k${c.kb}`, n: c.n, pTouch: c.p_touch, ratio: c.ratio, marginAfterLambda: (c.ratio as number) * (1 + lam) - 1, binding: c.binding }));

  return {
    ok: failures.length === 0,
    file,
    sha256,
    kMarginLpBps: params.kMarginLpBps,
    onchain,
    golden,
    failures,
    warnings,
    summary,
    engineAgreement: {
      maxAbsDstarDiff: maxDiff,
      points: agreePoints,
      entryDifferences: all.filter((p) => p.entryDiffers).length,
      maxAbsRatioDiff: ratioDiffs.length ? Math.max(...ratioDiffs) : 0,
      maxAbsMedianDiff: r6(medianDiff),
    },
    launch: launchPoints,
    sweep: { points: sweep.length, sellable: sellable.length, flagged, worst },
    cells: { below, worst: worstCells },
    events: tf.events,
  };
}

const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? '–' : `${(100 * x).toFixed(d)} %`);
const num = (x: number | null | undefined, d = 3) => (x === null || x === undefined ? '–' : x.toFixed(d));

/** The human-readable report (tables/launch-v2.validation.md). Deterministic: no clock. */
export function reportMarkdown(r: ValidationReport): string {
  const s = r.summary;
  const L: string[] = [
    '# Pricing tables launch-v2: validation (generated)',
    '',
    'Written by `airbag tables validate --write` (cli/src/tables/validate.ts) through the WASM quote engine. Do not edit by hand. Format: docs/TABLES.md "Format v2".',
    '',
    `- **Result:** ${r.ok ? 'PASS' : 'FAIL'}${r.failures.length ? ` (${r.failures.length} failure(s))` : ''}`,
    `- **On-chain checks:** validate_tables ${r.onchain.errors.length ? 'REFUSES' : 'accepts'} the table; Borsh length ${r.onchain.bytes} B; sha256 ${r.onchain.hashMatchesProvenance ? 'equals' : 'DIFFERS FROM'} the provenance.`,
    `- **Borsh sha256 (the update_tables params_hash):** \`${r.sha256}\`.`,
    `- **Golden vectors (V2.8) through the engine:** ${r.golden.matched}/${r.golden.cases} bit-exact (class, k keys, ranges, m, s, σ_eff, D*, anchor smile, anchor D* and z, up refusal).`,
    `- **Engine vs float model:** max |ΔD*| ${r.engineAgreement.maxAbsDstarDiff.toExponential(2)} at the same entry over ${r.engineAgreement.points} priced points; ${r.engineAgreement.entryDifferences} point(s) where the program's fixed-point k picks another entry than the float k; max |Δratio| ${r.engineAgreement.maxAbsRatioDiff.toExponential(2)} where the entries agree; largest summary difference from the generator ${r.engineAgreement.maxAbsMedianDiff}.`,
    '',
    `Model = 2·D*·m per unit of cover (pool cost + path loading, before λ), priced by the program's own k keys, table lookup (class from the window, dearer entry over the horizon margin and the ±${r.kMarginLpBps} bps log-price k margin), gate D* and premium. Empirical = the touch frequency of the k bin × τ group (2024-11 → 2026-11), the asset's own when reliable, else BTC+SOL+ETH pooled. Margin after λ = model × (1 + λ) ÷ empirical − 1. Percentiles are over points with a reliable reference.`,
    '',
  ];
  if (r.failures.length) L.push('## Failures', '', ...r.failures.map((f) => `- ${f}`), '');
  L.push('## Summary: engine against the generator', '', '| Set | source | median | p25 | p75 | p90 | worst after λ | below reliable | below thin (after λ) | sellable points |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const set of ['launch', 'sweep'] as const)
    for (const src of ['engine', 'float', 'generator'] as const) {
      const x = s[set][src];
      L.push(`| ${set} | ${src === 'engine' ? 'WASM engine' : src === 'float' ? 'float model (here)' : 'generator (file)'} | ${num(x.median)} | ${num(x.p25)} | ${num(x.p75)} | ${num(x.p90)} | ${pct(x.worst_margin_after_lambda)} | ${x.below_reliable} | ${x.below_thin} (${x.below_thin_after_lambda}) | ${x.sellable_points} |`);
    }
  L.push('', '## Per product (engine; reliable references)', '', '| Product | points | median | min | generator median (min) |', '|---|---|---|---|---|');
  for (const [k, v] of Object.entries(s.byProduct)) L.push(`| ${k} | ${v.n} | ${num(v.median)} | ${num(v.min)} | ${num(v.generatorMedian)} (${num(v.generatorMin)}) |`);
  if (r.warnings.length) L.push('', '## Launch points below a thin empirical estimate (not failures)', '', ...r.warnings.map((f) => `- ${f}`));
  L.push('', '## Launch rungs at creation', '', 'Placed as the rung factory does (D* inside the sales band less 50 bps). The model is at the bin\'s mean (k, τ), at this σ̂, against the bin\'s empirical rate (the generator\'s comparison); the rung\'s own model is in brackets.', '', '| Rung, σ̂ | class | k | k × 1e4 [range] | m / s | D* | model (at rung) | empirical (ref) | margin after λ | MC v2 | status |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const p of r.launch.filter((x) => x.kind === 'create'))
    L.push(`| ${p.product} | ${p.cls ? 'to-Monday' : 'other'} | ${p.k} | ${p.kE4} [${p.kRange.join('–')}] | ${(p.pathMultE4 / 1e4).toFixed(4)} / ${(p.smileE4 / 1e4).toFixed(4)} | ${pct(p.dstar, 2)} | ${pct(p.model, 2)} (${pct(p.modelAtRung, 2)}) | ${pct(p.empirical, 2)} (${p.reference}) | ${pct(p.marginAfterLambda)} | ${pct(p.mcV2, 2)} | ${p.status} |`);
  const life = r.launch.filter((x) => x.kind === 'life' && x.sellable);
  L.push('', '## Launch rungs over their sellable life', '', `${life.length} sellable bin points; status counts: ${Object.entries(life.reduce<Record<string, number>>((a, p) => ({ ...a, [p.status]: (a[p.status] ?? 0) + 1 }), {})).map(([k, v]) => `${k} ${v}`).join(', ')}. The 12 lowest margins with a reliable reference:`, '', '| Rung | bin | k | τ | m / s | model | empirical (ref) | margin after λ | MC v2 | status |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const p of life.filter((x) => x.ratio !== null && x.reference !== 'thin').sort((a, b) => (a.ratio ?? 0) - (b.ratio ?? 0)).slice(0, 12))
    L.push(`| ${p.product} | ${p.bin} | ${num(p.k, 2)} | ${p.tauH.toFixed(0)} h | ${(p.pathMultE4 / 1e4).toFixed(4)} / ${(p.smileE4 / 1e4).toFixed(4)} | ${pct(p.model, 2)} | ${pct(p.empirical, 2)} (${p.reference}) | ${pct(p.marginAfterLambda)} | ${pct(p.mcV2, 2)} | ${p.status} |`);
  L.push('', '## Sweep (every asset, direction and family the classes price)', '', `${r.sweep.points} bin points, ${r.sweep.sellable} sellable, ${r.sweep.flagged.length} flagged below a reliable empirical frequency. Lowest margins:`, '', '| Point | bin | model | empirical (ref) | margin after λ | MC v2 | status |', '|---|---|---|---|---|---|---|');
  for (const p of r.sweep.worst) L.push(`| ${p.asset} ${p.direction} ${p.family} | ${p.bin} | ${pct(p.model, 2)} | ${pct(p.empirical, 2)} (${p.reference}) | ${pct(p.marginAfterLambda)} | ${pct(p.mcV2, 2)} | ${p.status} |`);
  if (r.sweep.flagged.length) {
    L.push('', 'Flagged:', '');
    for (const p of r.sweep.flagged) L.push(`- ${p.asset} ${p.direction} ${p.family} ${p.bin}: model ${pct(p.model, 2)} vs ${pct(p.empirical, 2)} (${p.reference})`);
  }
  L.push('', '## Per cell: every historical pair the cell would have sold (generator)', '', '| Cell | n | touch rate | model ÷ empirical | margin after λ | binding |', '|---|---|---|---|---|---|');
  for (const c of r.cells.worst) L.push(`| ${c.cell} | ${c.n ?? '–'} | ${pct(c.pTouch as number, 2)} | ${num(c.ratio as number)} | ${pct(c.marginAfterLambda as number)} | ${c.binding} |`);
  L.push('', `Cells below 1.0: ${r.cells.below}.`, '', '## Events', '', '| Print | add-on (bps) | verified |', '|---|---|---|');
  for (const e of r.events) L.push(`| ${e.kind} ${e.utc} | ${e.addon_bps} | ${e.verified ? 'yes' : 'no'} |`);
  L.push('');
  return L.join('\n');
}

export function writeReport(r: ValidationReport, base = repo('tables', 'launch-v2.validation')): void {
  const rel = (p: string) => p.replace(repo('') + '/', '').replace(repo(''), '');
  const round = (_k: string, v: unknown) => (v === Infinity ? 'inf' : typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e8) / 1e8 : v);
  const portable = { ...r, file: rel(r.file) };
  writeFileSync(`${base}.json`, JSON.stringify(portable, round, 1) + '\n');
  writeFileSync(`${base}.md`, reportMarkdown(portable));
}
