/**
 * The calibrated pricing tables (tables/launch-v2.json, docs/TABLES.md "Format v2"):
 * - the file decodes into the SDK's TablesParams and passes `validate_tables` (port), with the
 *   3,264-byte Borsh length and the params hash the generator recorded;
 * - the port refuses what the program refuses (every V2.6 bound and the V2.12–V2.16 rules);
 * - the bootstrap defaults: devnet takes the calibrated launch table, the localnet the suite's;
 *   v1 files are refused;
 * - the WASM validation passes (golden vectors bit-exact, no launch point below a reliable
 *   rate, agreement with the generator's float model), and its report is current.
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rungClass, rungs as rungsGen, tableEntry } from '@airbag/sdk';

import { suiteTables } from '../src/localnet/params.js';
import { LAUNCH_TABLES, TABLES_PARAMS_LEN, readTablesFile, resolveTables, tablesBytes, toTablesParams, validateTables } from '../src/tables/tables.js';
import { validateTablesFiles } from '../src/tables/validate.js';
import { DEVNET_HELP } from '../src/devnet/commands.js';
import { repo } from '../src/util/paths.js';

const clone = <T>(x: T): T => structuredClone(x);

describe('tables file (format v2)', () => {
  it('decodes into TablesParams, passes validate_tables and hashes to the recorded params hash', () => {
    const f = readTablesFile(LAUNCH_TABLES);
    const t = toTablesParams(f.params);
    expect(validateTables(t)).toEqual([]);
    const { bytes, sha256 } = tablesBytes(t);
    expect(bytes.length).toBe(TABLES_PARAMS_LEN);
    expect(TABLES_PARAMS_LEN).toBe(3_264);
    expect(sha256).toBe(f.provenance.params_borsh_sha256);
    expect(sha256).toBe('18498b7ada74ff7aa85d582a27ee74f9eb073eca4c62ae6445ba9f82bf6336f1');
    // the JSON params use exactly the encoder's field names
    expect(Object.keys(f.params).sort()).toEqual(Object.keys(rungsGen.getTablesParamsDecoder().decode(bytes)).sort());
    expect(rungsGen.getTablesParamsDecoder().decode(bytes)).toEqual(t);
    // V2.2: [0][0][0][0][1] is the u16 at offset 58; [1][0][0][0][0] at 56 + 256
    const u16 = (o: number) => bytes[o] | (bytes[o + 1] << 8);
    expect([u16(58), u16(312), u16(2_206)]).toEqual([t.pathMultE4[0][0][0][0][1], t.pathMultE4[1][0][0][0][0], t.kMarginLpBps]);
    // V2.12: the k nodes at 2,208, the horizon nodes at 2,224, the anchor grid at 2,240
    expect([u16(2_208), u16(2_240), u16(3_262)]).toEqual([t.kNodesE4[0], t.anchorSmileE4[0][0][0][0][0], t.anchorSmileE4[3][1][1][3][7]]);
    expect(bytes[2_224] | (bytes[2_225] << 8) | (bytes[2_226] << 16)).toBe(t.hNodesS[0]);
    expect(t.kMarginLpBps).toBe(25);
    // the calibrated table is not the suite table
    expect(t.ewmaHalfLifeS).toBe(168n * 3_600n);
    expect(new Set(t.pathMultE4.flat(4)).size).toBeGreaterThan(10);
  });

  it('a weekend rung is priced from the to-Monday class, the same rung ending a second later or created 9 d before from "other"', () => {
    const t = toTablesParams(readTablesFile(LAUNCH_TABLES).params);
    const monday = 1_795_996_800n; // 2026-11-30 00:00 UTC
    const friday = monday - 52n * 3_600n; // the weekend open
    expect([rungClass(monday, friday), rungClass(monday + 1n, friday)]).toEqual([1, 0]);
    // V2.16: the window end − creation is at most 8 d
    expect([rungClass(monday, monday - 691_200n), rungClass(monday, monday - 691_201n)]).toEqual([1, 0]);
    const k = 15_851n; // the golden BTC weekend case (k 1.6, 52 h; k margin 25 bps: ±773)
    const e1 = tableEntry(t, 1, rungClass(monday, friday), 0, 52n * 3_600n, k - 773n, k + 772n)!;
    const e0 = tableEntry(t, 1, rungClass(monday + 1n, friday), 0, 52n * 3_600n, k - 773n, k + 772n)!;
    expect(e1).toEqual({ pathMultE4: t.pathMultE4[1][1][0][1][5], smileE4: t.smileE4[1][1][0][1][5] });
    expect(e0).toEqual({ pathMultE4: t.pathMultE4[1][0][0][1][5], smileE4: t.smileE4[1][0][0][1][5] });
    expect(e1).toEqual({ pathMultE4: 22_688, smileE4: 7_830 });
  });

  it('the validate_tables port refuses what the program refuses (V2.6, V2.12–V2.16)', () => {
    const t = toTablesParams(readTablesFile(LAUNCH_TABLES).params);
    const refuses = (edit: (x: rungsGen.TablesParams) => void, re: RegExp) => {
      const b = clone(t);
      edit(b);
      expect(validateTables(b).join()).toMatch(re);
    };
    refuses((b) => (b.ewmaHalfLifeS = 0n), /ewma_half_life/);
    refuses((b) => (b.horizonBoundsS[0] = 0n), /horizon_bounds/);
    refuses((b) => (b.kBoundsE4[1] = b.kBoundsE4[0]), /k_bounds/);
    refuses((b) => (b.kBoundsE4[0] = 0), /k_bounds/);
    refuses((b) => (b.pathMultE4[3][1][1][3][7] = 9_999), /path_mult_e4/);
    refuses((b) => (b.smileE4[2][1][1][3][3] = 0), /smile_e4/);
    refuses((b) => (b.smileE4[0][0][0][0][0] = Math.ceil(b.smileE4[0][0][0][0][1] * 1.26)), /k step/);
    refuses((b) => (b.smileE4[0][0][0][0] = b.smileE4[0][0][0][0].map((s) => s * 3)), /horizon step/);
    refuses((b) => (b.maxDzE4 = 0), /max_dz/);
    refuses((b) => (b.bucketMarginBps = 5_001), /bucket_margin/);
    refuses((b) => (b.kMarginLpBps = 24), /k_margin_lp/);
    refuses((b) => (b.kMarginLpBps = 1_001), /k_margin_lp/);
    refuses((b) => (b.kBoundsE4[7] = 40_000), /sentinel/);
    refuses((b) => (b.kNodesE4[2] = b.kBoundsE4[2] + 1), /k_nodes_e4/);
    refuses((b) => (b.kNodesE4[0] = 0), /k_nodes_e4/);
    refuses((b) => (b.hNodesS[1] = Number(b.horizonBoundsS[0])), /h_nodes_s/);
    refuses((b) => (b.anchorSmileE4[1][0][0][1][3] = 0), /anchor_smile_e4/);
    refuses((b) => (b.anchorSmileE4[1][0][0][1][3] = Math.ceil(b.anchorSmileE4[1][0][0][1][4] * 1.26)), /anchor_smile_e4.*k step/);
    refuses((b) => (b.pathMultE4[1][0][0][1][3] = Math.ceil(b.pathMultE4[1][0][0][1][4] * 1.51)), /path_mult_e4.*k step above 1\.5/);
    expect(validateTables(suiteTables())).toEqual([]);
  });
});

describe('bootstrap defaults', () => {
  it('devnet takes the calibrated launch table; the localnet keeps the suite tables; v1 files are refused', () => {
    expect(LAUNCH_TABLES).toMatch(/launch-v2\.json$/);
    expect(resolveTables(undefined, 'calibrated').source).toBe(LAUNCH_TABLES);
    expect(resolveTables(undefined, 'suite').source).toBe('suite');
    expect(resolveTables('launch', 'suite').sha256).toBe(readTablesFile(LAUNCH_TABLES).provenance.params_borsh_sha256);
    expect(resolveTables('suite', 'calibrated').params.pathMultE4.flat(4).every((m) => m === 12_500)).toBe(true);
    expect(() => resolveTables('/nonexistent/tables.json', 'suite')).toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'airbag-tables-'));
    const v1 = join(dir, 'v1.json');
    const f = JSON.parse(readFileSync(LAUNCH_TABLES, 'utf8'));
    f.provenance.format_version = 1;
    writeFileSync(v1, JSON.stringify(f));
    expect(() => resolveTables(v1, 'suite')).toThrow(/format-v2/);
    expect(DEVNET_HELP).toMatch(/tables v1 = the calibrated tables\/launch-v2\.json/);
    expect(DEVNET_HELP).toMatch(/^ {2}tables \[--tables/m);
  });
});

describe('WASM validation (format v2)', () => {
  it('passes: golden vectors bit-exact, every launch rung priced, agreement with the generator, report current', async () => {
    const r = await validateTablesFiles();
    expect(r.failures).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.onchain).toEqual({ errors: [], bytes: TABLES_PARAMS_LEN, hashMatchesProvenance: true });
    expect(r.golden).toEqual({ cases: 15, matched: 15, mismatches: [] });
    expect(r.engineAgreement.maxAbsDstarDiff).toBeLessThan(1e-6);
    const products = readTablesFile(LAUNCH_TABLES).launch.products;
    for (const p of products) {
      for (const k of p.k) expect(r.launch.filter((x) => x.kind === 'create' && x.product?.startsWith(`${p.id} k${k} `)).length).toBe(3); // σ̂ p10 / p50 / p90
      expect(r.launch.filter((x) => x.kind === 'life' && x.product?.startsWith(p.id) && x.sellable && x.status === 'ok').length).toBeGreaterThan(3);
    }
    // no launch-rung point is below a reliable empirical frequency (the fail rule)
    expect(r.launch.filter((x) => x.status === 'FAIL')).toEqual([]);
    expect(r.summary.launch.engine.below_reliable).toBe(0);
    // the engine reproduces the generator's float-model summary
    expect(Math.abs(r.summary.launch.engine.median - r.summary.launch.generator.median)).toBeLessThan(0.01);
    expect(Math.abs(r.summary.sweep.engine.median - r.summary.sweep.generator.median)).toBeLessThan(0.01);
    expect(r.sweep.sellable).toBeGreaterThan(1_000);
    const committed = JSON.parse(readFileSync(repo('tables', 'launch-v2.validation.json'), 'utf8')) as { ok: boolean; sha256: unknown; failures: string[] };
    expect(committed.ok).toBe(true);
    expect(committed.sha256).toEqual(r.sha256);
  });
});
