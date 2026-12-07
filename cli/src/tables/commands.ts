/**
 * `airbag tables <validate|show>` and the roll-out path `airbag devnet tables` uses
 * (docs/TABLES.md):
 *
 *   tables validate [--launch FILE] [--golden FILE] [--write] [--json]
 *       the WASM validation of a format-v2 table (src/tables/validate.ts); --write refreshes
 *       tables/launch-v2.validation.{md,json}; exit 1 on a failure
 *   tables show [--tables calibrated|suite|FILE] [--json]
 *       provenance, the Borsh sha256 (= update_tables params_hash), scalars and events
 *
 * `stageTables` is the admin path for a deployment that already exists: stage the bytes
 * (`stage_write` chunks), queue them as version N (`update_tables(N, sha256)`), then
 * `activate_tables` once the config timelock has passed (0 on the devnet-feature build;
 * 72 h on a mainnet build, where the admin is the Squads vault and these instructions go
 * through a vault transaction instead of this key; the first version waits min(timelock,
 * 1 h), docs/TABLES.md V2.19 S3). The ETA it reports is the effective one `activate_tables`
 * checks (SDK `tablesActivationEta`, S4), not the stored `activates_at`.
 */
import { createHash } from 'node:crypto';
import type { Address, Instruction, KeyPairSigner } from '@solana/kit';
import { STAGE_KIND_TABLES, SYSVAR_INSTRUCTIONS, type AirbagContext, airbagContext, rungs as rungsGen, stageWriteIxs, tablesActivationEta, tablesEta } from '@airbag/sdk';
import type { CliArgs, RpcChain } from '@airbag/archivist-prover/kit';

import { type TxRecord, planIxs, sendIxs } from '../localnet/bootstrap.js';
import { stringify } from '../util/json.js';
import { type ResolvedTables, resolveTables, tablesBytes } from './tables.js';
import { validateTablesFiles, writeReport } from './validate.js';

export const TABLES_HELP = `airbag tables <command>   (docs/TABLES.md)
  validate [--launch FILE] [--golden FILE] [--write] [--json]
                     the format-v2 table (default tables/launch-v2.json): validate_tables, the golden vectors,
                     then every launch rung and a sweep of (asset, direction, k, horizon) bins priced through the
                     WASM quote engine (the program's k keys and lookup) against the calibration's empirical
                     touch rates and the generator's float model; exit 1 on a failure;
                     --write refreshes tables/launch-v2.validation.{md,json}
  show [--tables calibrated|suite|FILE] [--json]
                     provenance, the Borsh sha256 (the update_tables params_hash), scalars and events
Regenerate the files: python3 -I research/calibration/onchain_fit.py && python3 -I research/calibration/to_tables.py`;

export function tablesSummary(r: ResolvedTables) {
  const p = r.params;
  return {
    source: r.source,
    paramsSha256: r.sha256,
    provenance: r.file?.provenance ?? 'suite_tables() (tests/litesvm/src/world.rs): m = 1.25 and s = 1.0 everywhere',
    validWhile: r.file?.valid_while,
    ewmaHalfLifeS: p.ewmaHalfLifeS,
    horizonBoundsS: p.horizonBoundsS,
    kBoundsE4: p.kBoundsE4,
    marginBps: p.marginBps,
    gasUsdc: p.gasUsdc,
    maxDzE4: p.maxDzE4,
    bucketMarginBps: p.bucketMarginBps,
    kMarginLpBps: p.kMarginLpBps,
    events: p.events.filter((e) => e.ts !== 0n).map((e) => ({ ts: e.ts, utc: new Date(Number(e.ts) * 1000).toISOString(), assetMask: e.assetMask, addonBps: e.addonBps })),
  };
}

export async function tablesMain(args: CliArgs): Promise<number> {
  const sub = args.positional[0] ?? 'help';
  const f = args.flags;
  switch (sub) {
    case 'validate': {
      const r = await validateTablesFiles({ launch: f.launch as string | undefined, golden: f.golden as string | undefined });
      if (f.write === true) writeReport(r);
      if (f.json === true) process.stdout.write(stringify(r) + '\n');
      else {
        const create = r.launch.filter((p) => p.kind === 'create' && p.product?.includes(' p50'));
        const life = r.launch.filter((p) => p.kind === 'life' && p.sellable && p.ratio !== null && p.reference !== 'thin');
        const worstLife = [...life].sort((a, b) => (a.ratio ?? 0) - (b.ratio ?? 0)).slice(0, 5);
        const brief = (x: (typeof r.summary.launch)['engine']) => ({ median: x.median, p25: x.p25, p75: x.p75, p90: x.p90, worstAfterLambda: x.worst_margin_after_lambda, belowReliable: x.below_reliable, belowThin: x.below_thin, belowThinAfterLambda: x.below_thin_after_lambda });
        process.stdout.write(
          stringify({
            ok: r.ok,
            failures: r.failures,
            paramsSha256: r.sha256,
            onchain: r.onchain,
            golden: `${r.golden.matched}/${r.golden.cases}`,
            engineAgreement: r.engineAgreement,
            launch: { engine: brief(r.summary.launch.engine), generator: brief(r.summary.launch.generator) },
            sweep: { engine: brief(r.summary.sweep.engine), generator: brief(r.summary.sweep.generator), points: r.sweep.points, sellable: r.sweep.sellable, flagged: r.sweep.flagged.length },
            launchCreationP50: create.map((p) => ({ rung: p.product, cls: p.cls, kE4: p.kE4, m: p.pathMultE4, s: p.smileE4, model: +p.model.toFixed(5), empirical: p.empirical, ref: p.reference, marginAfterLambda: p.marginAfterLambda === null ? null : +p.marginAfterLambda.toFixed(3), status: p.status })),
            launchLifeWorst: worstLife.map((p) => ({ rung: p.product, bin: p.bin, model: +p.model.toFixed(5), empirical: p.empirical, ref: p.reference, marginAfterLambda: p.marginAfterLambda === null ? null : +p.marginAfterLambda.toFixed(3), status: p.status })),
            thinLow: r.warnings.length,
            report: f.write === true ? 'tables/launch-v2.validation.md' : 'add --write for tables/launch-v2.validation.md',
          }) + '\n',
        );
      }
      return r.ok ? 0 : 1;
    }
    case 'show': {
      const r = resolveTables(f.tables as string | undefined, 'calibrated');
      process.stdout.write(stringify(tablesSummary(r)) + '\n');
      return 0;
    }
    case 'help':
      process.stdout.write(TABLES_HELP + '\n');
      return 0;
  }
  process.stderr.write(TABLES_HELP + '\n');
  return 2;
}

const sha256 = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());

export interface StageTablesOptions {
  chain: RpcChain;
  /** Any context of the deployment (its tables version is ignored). */
  ctx: AirbagContext;
  admin: KeyPairSigner;
  /** Pays `activate_tables` (anyone may); default the admin. */
  cranker?: KeyPairSigner;
  tables: ResolvedTables;
  /** Default: one above the active version. */
  version?: number;
  /** Activate once the timelock allows (now on a timelock-0 deployment). */
  activate: boolean;
  dryRun?: boolean;
  simulate?: boolean;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface StageTablesResult {
  version: number;
  tables: Address;
  paramsSha256: string;
  activeBefore: number;
  activeAfter: number;
  /** The stored `Tables.activates_at`. */
  activatesAt?: bigint;
  /** When `activate_tables` accepts it under the current Config (`tablesActivationEta`, V2.19 S4). */
  effectiveActivatesAt?: bigint;
  status: 'staged' | 'active' | 'planned';
  txs: TxRecord[];
}

/** Stage + `update_tables(version)` (+ `activate_tables`) for an existing deployment. */
export async function stageTables(o: StageTablesOptions): Promise<StageTablesResult> {
  const { chain, admin } = o;
  const [cfgInfo] = await chain.getAccounts([o.ctx.keys.config]);
  if (!cfgInfo.exists) throw new Error('no Config account: bootstrap the deployment first (airbag devnet bootstrap)');
  const cfg = rungsGen.getConfigDecoder().decode(cfgInfo.data);
  if (cfg.admin !== admin.address) throw new Error(`the config admin is ${cfg.admin}, not the key given (${admin.address}); on mainnet the admin is the Squads vault: propose these instructions there`);
  const version = o.version ?? cfg.activeTablesVersion + 1;
  if (version <= cfg.activeTablesVersion) throw new Error(`version ${version} must be above the active version ${cfg.activeTablesVersion} (update_tables refuses it)`);
  const ctx = await airbagContext({ ids: o.ctx.ids, usdcMint: o.ctx.usdcMint, tablesVersion: version });
  const { bytes, sha256: hex } = tablesBytes(o.tables.params);
  const txs: TxRecord[] = [];
  const send = async (payer: KeyPairSigner, ixs: Instruction[], label: string) =>
    txs.push(o.dryRun ? await planIxs(chain, payer, ixs, label, undefined, { simulate: o.simulate, log: o.log }) : await sendIxs(chain, payer, ixs, label, undefined, o.log));

  const [existing] = await chain.getAccounts([ctx.tables]);
  let staged = existing.exists ? rungsGen.getTablesDecoder().decode(existing.data) : undefined;
  if (staged && staged.status !== 0) throw new Error(`tables v${version} already exist with status ${staged.status === 1 ? 'active' : 'cancelled'}: choose --version ${Math.max(version, cfg.activeTablesVersion) + 1}`);
  if (staged) {
    const onchainHash = createHash('sha256').update(rungsGen.getTablesParamsEncoder().encode(staged.params) as Uint8Array).digest('hex');
    if (onchainHash !== hex) throw new Error(`tables v${version} are already staged with other params (sha256 ${onchainHash}); cancel_tables them first or pick another --version`);
    o.log(`tables v${version} already staged with these params`, { activatesAt: staged.activatesAt });
  } else {
    for (const [i, ix] of stageWriteIxs(ctx, admin, STAGE_KIND_TABLES, bytes).entries()) await send(admin, [ix], `stage_write (tables chunk ${i}, ${bytes.length} B total)`);
    const ix = await rungsGen.getUpdateTablesInstructionAsync(
      { admin, config: ctx.keys.config, tables: ctx.tables, stage: ctx.keys.stageTables, instructions: SYSVAR_INSTRUCTIONS, version, paramsHash: sha256(bytes) },
      { programAddress: ctx.ids.rungs },
    );
    await send(admin, [ix], `update_tables (v${version}, sha256 ${hex.slice(0, 16)}…)`);
    if (!o.dryRun) {
      const [after] = await chain.getAccounts([ctx.tables]);
      staged = rungsGen.getTablesDecoder().decode(after.data);
    }
  }
  let activeAfter = cfg.activeTablesVersion;
  let status: StageTablesResult['status'] = o.dryRun ? 'planned' : 'staged';
  const now = await chain.now();
  // the ETA activate_tables checks: the effective one for a staged version (V2.19 S4), else what update_tables would set (S3)
  const eta = staged ? tablesActivationEta(cfg.activeTablesVersion, staged.activatesAt, staged.stagedAt, cfg.params.timelockS) : tablesEta(cfg.activeTablesVersion, now, cfg.params.timelockS);
  if (o.activate) {
    // timelock 0 (devnet-feature build): the ETA is the staging slot's own clock, activate at once
    if (o.dryRun || cfg.params.timelockS === 0n || eta <= now) {
      const ix = await rungsGen.getActivateTablesInstructionAsync({ config: ctx.keys.config, tables: ctx.tables }, { programAddress: ctx.ids.rungs });
      await send(o.cranker ?? admin, [ix], `activate_tables (v${version})`);
      if (!o.dryRun) {
        const [c2] = await chain.getAccounts([ctx.keys.config]);
        activeAfter = rungsGen.getConfigDecoder().decode(c2.data).activeTablesVersion;
        status = activeAfter === version ? 'active' : 'staged';
      }
    } else o.log(`tables v${version} can be activated from ${new Date(Number(eta) * 1000).toISOString()} (${cfg.activeTablesVersion === 0 ? `the first version waits min(timelock ${cfg.params.timelockS} s, 1 h)` : `timelock ${cfg.params.timelockS} s from its staging`}): re-run with --activate then`);
  }
  return { version, tables: ctx.tables, paramsSha256: hex, activeBefore: cfg.activeTablesVersion, activeAfter, activatesAt: staged?.activatesAt, effectiveActivatesAt: status === 'active' ? undefined : eta, status, txs };
}
